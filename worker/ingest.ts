/**
 * Bridge channel.
 *
 * The bridge runs next to the MQTT broker, subscribes to `ovmsmate/#`, and
 * posts batches here. Requests are authenticated with an HMAC over the body so
 * the shared secret itself never travels, and replayed requests are rejected
 * twice over: a timestamp window here, and a strictly increasing per-vehicle
 * sequence number in the Durable Object.
 *
 * The same channel is used in reverse for broker provisioning: the bridge
 * polls for pending tenant create/delete jobs, applies them to the mosquitto
 * password file, and acknowledges. That means we never need to open an inbound
 * admin port on the broker host.
 */

import { decryptSecret, fail, fromHex, hmacSha256, nowIso, timingSafeEqual } from './lib';
import type { Env, IngestRequest } from './types';

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB per request
const MAX_BATCHES = 200;
const MAX_METRICS_PER_BATCH = 500;
const TIMESTAMP_WINDOW_S = 300;

/**
 * How stale `vehicle_credentials.last_seen_at` may get before it is refreshed.
 *
 * This used to be rewritten on every ingest request. The bridge flushes every
 * second and the module publishes every couple of seconds, so one vehicle cost
 * tens of thousands of D1 row writes a day -- most of the Free-plan 100k daily
 * budget, spent on a timestamp the vehicle panel renders at minute resolution.
 * A minute is well below what that panel can show.
 */
const LAST_SEEN_THROTTLE_MS = 60_000;

async function authenticateBridge(request: Request, env: Env, body: string): Promise<boolean> {
  const tsHeader = request.headers.get('X-OVMSMate-Timestamp');
  const sigHeader = request.headers.get('X-OVMSMate-Signature');
  if (!tsHeader || !sigHeader) return false;

  const ts = parseInt(tsHeader, 10);
  if (!Number.isFinite(ts)) return false;
  const skew = Math.abs(Math.floor(Date.now() / 1000) - ts);
  if (skew > TIMESTAMP_WINDOW_S) return false;

  let provided: Uint8Array;
  try {
    provided = fromHex(sigHeader);
  } catch {
    return false;
  }
  if (provided.length !== 32) return false;

  const expected = await hmacSha256(env.INGEST_HMAC_KEY, `${ts}.${body}`);
  return timingSafeEqual(expected, provided);
}

// ---------------------------------------------------------------------------
//  POST /api/ingest
// ---------------------------------------------------------------------------

export async function handleIngest(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return fail('method not allowed', 405);

  const len = Number(request.headers.get('Content-Length') || '0');
  if (len > MAX_BODY_BYTES) return fail('payload too large', 413);

  const body = await request.text();
  if (body.length > MAX_BODY_BYTES) return fail('payload too large', 413);
  if (!(await authenticateBridge(request, env, body))) return fail('unauthorised', 401);

  let parsed: IngestRequest;
  try {
    parsed = JSON.parse(body) as IngestRequest;
  } catch {
    return fail('invalid JSON', 400);
  }
  if (!parsed || !Array.isArray(parsed.batches)) return fail('invalid payload', 400);
  if (parsed.batches.length === 0) return json({ ok: true, accepted: 0 });
  if (parsed.batches.length > MAX_BATCHES) return fail('too many batches', 400);

  // Resolve every tenant in one query rather than N round trips.
  const tenants = [...new Set(parsed.batches.map((b) => b?.tenant).filter(isTenantId))];
  if (tenants.length === 0) return fail('no valid tenants', 400);

  const placeholders = tenants.map((_, i) => `?${i + 1}`).join(',');
  const creds = await env.DB.prepare(
    `SELECT c.tenant_id, c.vehicle_id, c.last_seen_at, v.user_id
       FROM vehicle_credentials c
       JOIN vehicles v ON v.id = c.vehicle_id
      WHERE c.tenant_id IN (${placeholders}) AND c.revoked_at IS NULL`,
  )
    .bind(...tenants)
    .all<{
      tenant_id: string;
      vehicle_id: string;
      last_seen_at: string | null;
      user_id: string;
    }>();

  const byTenant = new Map(creds.results.map((c) => [c.tenant_id, c]));

  let accepted = 0;
  let duplicates = 0;
  const rejected: Array<{ tenant: string; reason: string }> = [];

  for (const batch of parsed.batches) {
    if (!batch || !isTenantId(batch.tenant)) {
      rejected.push({ tenant: String(batch?.tenant ?? ''), reason: 'bad tenant' });
      continue;
    }
    const cred = byTenant.get(batch.tenant);
    if (!cred) {
      rejected.push({ tenant: batch.tenant, reason: 'unknown or revoked tenant' });
      continue;
    }
    if (!Number.isFinite(batch.ts) || !Number.isFinite(batch.seq)) {
      rejected.push({ tenant: batch.tenant, reason: 'bad ts/seq' });
      continue;
    }
    if (!Array.isArray(batch.metrics) || batch.metrics.length > MAX_METRICS_PER_BATCH) {
      rejected.push({ tenant: batch.tenant, reason: 'bad metrics' });
      continue;
    }

    const stub = env.VEHICLE_STATE.get(env.VEHICLE_STATE.idFromName(cred.vehicle_id));
    const res = await stub.fetch('https://do/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        vehicleId: cred.vehicle_id,
        userId: cred.user_id,
        batch: {
          tenant: batch.tenant,
          ts: batch.ts,
          seq: batch.seq,
          metrics: batch.metrics
            .filter((m) => m && typeof m.n === 'string' && typeof m.v === 'string')
            .slice(0, MAX_METRICS_PER_BATCH),
        },
      }),
    });

    if (res.ok) {
      // The DO reports a re-sent batch as a duplicate rather than an error, so
      // a retry after a timed-out attempt does not look like a rejection.
      const outcome = (await res.json().catch(() => ({}))) as { duplicate?: boolean };
      if (outcome.duplicate) duplicates += 1;
      else accepted += 1;
    } else {
      rejected.push({ tenant: batch.tenant, reason: `do ${res.status}` });
    }

    // Best-effort liveness bookkeeping; must not block ingest.
    //
    // Throttled per tenant (see LAST_SEEN_THROTTLE_MS). The throttle reads the
    // value already fetched above rather than keeping an in-memory map, so it
    // stays correct across isolates. The `accepted + duplicates === 1` guard is
    // pre-existing: in a request carrying several tenants only the first one
    // is ever refreshed.
    if (accepted + duplicates === 1) {
      const seenMs = cred.last_seen_at ? Date.parse(cred.last_seen_at) : NaN;
      if (!Number.isFinite(seenMs) || Date.now() - seenMs >= LAST_SEEN_THROTTLE_MS) {
        env.DB.prepare(
          `UPDATE vehicle_credentials SET last_seen_at = ?1, last_ip = ?2 WHERE tenant_id = ?3`,
        )
          .bind(nowIso(), request.headers.get('CF-Connecting-IP') ?? null, batch.tenant)
          .run()
          .catch(() => undefined);
      }
    }
  }

  return json({ ok: true, accepted, duplicates, rejected });
}

function isTenantId(v: unknown): v is string {
  return typeof v === 'string' && /^veh[a-z0-9]{8,40}$/.test(v);
}

// ---------------------------------------------------------------------------
//  GET /api/bridge/jobs   --  pending broker provisioning work
// ---------------------------------------------------------------------------

export async function handleBridgeJobs(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return fail('method not allowed', 405);

  // Sign the query string so a captured URL cannot be replayed later.
  const url = new URL(request.url);
  const signed = `${url.pathname}${url.search}`;
  if (!(await authenticateBridge(request, env, signed))) return fail('unauthorised', 401);

  const limit = Math.min(50, Math.max(1, parseInt(url.searchParams.get('limit') || '20', 10) || 20));

  const rows = await env.DB.prepare(
    `SELECT id, action, tenant_id, password_enc, attempts
       FROM mqtt_jobs
      WHERE completed_at IS NULL AND attempts < 10
      ORDER BY created_at ASC
      LIMIT ?1`,
  )
    .bind(limit)
    .all<{
      id: string;
      action: 'create' | 'delete';
      tenant_id: string;
      password_enc: string | null;
      attempts: number;
    }>();

  const jobs = [];
  for (const row of rows.results) {
    let password: string | undefined;
    if (row.action === 'create') {
      if (!row.password_enc) continue;
      try {
        password = await decryptSecret(row.password_enc, env.DATA_KEY, `mqttjob:${row.id}`);
      } catch {
        // Cannot decrypt (wrong DATA_KEY, or the row was tampered with).
        // Count the attempt rather than poisoning the row, so a transient key
        // problem does not silently lose the job forever.
        await env.DB.prepare(
          `UPDATE mqtt_jobs SET attempts = attempts + 1, last_error = 'decrypt failed' WHERE id = ?1`,
        )
          .bind(row.id)
          .run();
        continue;
      }
    }
    jobs.push({ id: row.id, action: row.action, tenantId: row.tenant_id, password });
  }

  return json({ jobs });
}

// ---------------------------------------------------------------------------
//  POST /api/bridge/jobs/ack
// ---------------------------------------------------------------------------

export async function handleBridgeJobAck(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return fail('method not allowed', 405);

  const body = await request.text();
  if (!(await authenticateBridge(request, env, body))) return fail('unauthorised', 401);

  let parsed: { results?: unknown };
  try {
    parsed = JSON.parse(body);
  } catch {
    return fail('invalid JSON', 400);
  }
  if (!Array.isArray(parsed.results)) return fail('invalid payload', 400);

  const now = nowIso();
  const stmts: D1PreparedStatement[] = [];

  for (const raw of (parsed.results as unknown[]).slice(0, 100)) {
    const r = raw as { id?: unknown; ok?: unknown; error?: unknown };
    if (typeof r?.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(r.id)) continue;

    if (r.ok === true) {
      stmts.push(
        env.DB.prepare(
          `UPDATE mqtt_jobs SET completed_at = ?1, last_error = NULL WHERE id = ?2`,
        ).bind(now, r.id),
      );
      stmts.push(
        env.DB.prepare(
          `UPDATE vehicle_credentials SET provisioned_at = ?1
            WHERE tenant_id = (SELECT tenant_id FROM mqtt_jobs WHERE id = ?2)
              AND provisioned_at IS NULL`,
        ).bind(now, r.id),
      );
    } else {
      const err = typeof r.error === 'string' ? r.error.slice(0, 300) : 'unknown error';
      stmts.push(
        env.DB.prepare(
          `UPDATE mqtt_jobs SET attempts = attempts + 1, last_error = ?1 WHERE id = ?2`,
        ).bind(err, r.id),
      );
    }
  }

  if (stmts.length) await env.DB.batch(stmts);
  return json({ ok: true, processed: stmts.length / 2 });
}

function json(data: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(init.headers ?? {}),
    },
  });
}
