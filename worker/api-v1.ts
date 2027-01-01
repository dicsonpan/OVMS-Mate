/**
 * /api/v1 -- read-only, token-authenticated API for agents.
 *
 * The browser SPA has a cookie session and its own /api/... endpoints; an agent
 * (WorkBuddy's `ovmsmate` skill, a notebook, a script) has a personal token.
 * Keeping the two apart means the agent surface can be deliberately narrow:
 * every handler resolves the user from the token first, then scopes every query
 * by that user's vehicles. A vehicle id in a path is never trusted on its own.
 *
 * All derived values (status, charging phase, locks, doors, freshness) come
 * from `worker/status.ts`, so an agent and the dashboard can never disagree.
 */

import { ownedVehicle } from './api';
import { enrichChargeCosts } from './cost';
import { buildSnapshot, freshness } from './metrics';
import { deriveStatus, parseMetricValue } from './status';
import { requireToken } from './tokens';
import { clampInt, fail, json } from './lib';
import type { Env } from './types';

const BASE = 'https://ovmsmate.com/api/v1';

const ENDPOINTS = [
  { method: 'GET', path: '/api/v1', description: 'This endpoint index' },
  { method: 'GET', path: '/api/v1/me', description: 'Token owner and scope' },
  { method: 'GET', path: '/api/v1/vehicles', description: 'Vehicles owned by the token owner, with last-known headline values' },
  { method: 'GET', path: '/api/v1/vehicles/:id', description: 'One vehicle and its MQTT connection state' },
  { method: 'GET', path: '/api/v1/vehicles/:id/status', description: 'Derived status: activity, freshness, lock, doors, charging signals' },
  { method: 'GET', path: '/api/v1/vehicles/:id/metrics', description: 'Full raw OVMS metric map with parsed values' },
  { method: 'GET', path: '/api/v1/vehicles/:id/telemetry', description: 'Time series (?from=&to=&resolution=1m|raw&limit=)' },
  { method: 'GET', path: '/api/v1/vehicles/:id/drives', description: 'Drive log (?from=YYYY-MM-DD&to=YYYY-MM-DD&limit=&offset=)' },
  { method: 'GET', path: '/api/v1/vehicles/:id/drives/:id/points', description: 'Drive trajectory (?max=)' },
  { method: 'GET', path: '/api/v1/vehicles/:id/charges', description: 'Charge sessions incl. cost and tariff breakdown' },
  { method: 'GET', path: '/api/v1/vehicles/:id/charges/:id/points', description: 'Charge power curve' },
  { method: 'GET', path: '/api/v1/vehicles/:id/summary', description: 'Lifetime aggregates for quick analysis' },
  { method: 'GET', path: '/api/v1/tariffs', description: 'Charging locations and peak/valley tariff segments' },
];

/** Reads the exact same snapshot the dashboard reads, from D1's hot row. */
async function statusFor(env: Env, vehicleId: string) {
  const row = await env.DB.prepare(
    `SELECT ts_ms, payload FROM telemetry_latest WHERE vehicle_id = ?1`,
  )
    .bind(vehicleId)
    .first<{ ts_ms: number; payload: string }>();
  if (!row) return null;
  let payload: Record<string, string> = {};
  try {
    payload = JSON.parse(row.payload);
  } catch {
    /* a malformed payload still yields a "no data" status */
  }
  // Try the Durable Object first: it holds the merged metric map before the
  // 1-minute write-elision heartbeat lands in D1.
  try {
    const stub = env.VEHICLE_STATE.get(env.VEHICLE_STATE.idFromName(vehicleId));
    const res = await stub.fetch('https://do/status');
    if (res.ok) {
      const body = (await res.json()) as { status?: unknown };
      if (body.status) return { status: body.status, metrics: payload };
    }
  } catch {
    /* D1 below is a complete fallback */
  }
  const snap = buildSnapshot([], Number(row.ts_ms), payload);
  const fresh = freshness(snap);
  return { status: deriveStatus(snap, fresh), metrics: payload };
}

export async function handleV1(request: Request, env: Env, path: string): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return fail('agent API is read-only', 405);
  }
  const auth = await requireToken(request, env, 'read');
  if ('response' in auth) return auth.response;
  const { user } = auth;

  if (path === '/api/v1' || path === '/api/v1/') {
    return json({
      service: 'ovmsmate-agent-api',
      version: 1,
      base: BASE,
      auth: 'Authorization: Bearer ovms_<token>',
      scopes: user.scopes,
      endpoints: ENDPOINTS,
      note: 'Timestamps are epoch millis unless suffixed _ts (ISO-8601 UTC). All reads are scoped to the token owner.',
      example: `curl -H "Authorization: Bearer $OVMSMATE_TOKEN" ${BASE}/vehicles`,
    });
  }

  if (path === '/api/v1/me') {
    return json({ user: { id: user.id, email: user.email }, scopes: user.scopes, tokenId: user.tokenId });
  }

  if (path === '/api/v1/tariffs') {
    const locs = await env.DB.prepare(
      `SELECT id, name, lat, lng, radius_m, is_flat_rate, flat_rate, currency
         FROM charging_locations WHERE user_id = ?1 ORDER BY created_at ASC`,
    )
      .bind(user.id)
      .all();
    const segs = await env.DB.prepare(
      `SELECT s.id, s.location_id, s.start_min, s.end_min, s.rate
         FROM tariff_segments s JOIN charging_locations l ON l.id = s.location_id
        WHERE l.user_id = ?1 ORDER BY s.start_min ASC`,
    )
      .bind(user.id)
      .all();
    const byLoc = new Map<string, unknown[]>();
    for (const s of segs.results as Array<{ location_id: string }>) {
      const list = byLoc.get(s.location_id) ?? [];
      list.push(s);
      byLoc.set(s.location_id, list);
    }
    return json({
      locations: (locs.results as Array<{ id: string }>).map((l) => ({
        ...l,
        segments: byLoc.get(l.id) ?? [],
      })),
      note: 'start_min/end_min are minutes from local midnight in the vehicle timezone.',
    });
  }

  if (path === '/api/v1/vehicles') {
    const rows = await env.DB.prepare(
      `SELECT v.id, v.name, v.vin, v.ovms_vehicle_id, v.ovms_type, v.timezone,
              v.odometer_km, v.pack_capacity_kwh, v.created_at,
              c.tenant_id, c.last_seen_at, c.revoked_at,
              t.ts, t.ts_ms, t.poller_mode, t.car_awake, t.car_on, t.v3_connected,
              t.soc, t.soc_actual, t.range_est_km, t.speed_kmh, t.charging,
              t.charge_power_kw, t.lat, t.lng, t.data_age_s
         FROM vehicles v
         LEFT JOIN vehicle_credentials c ON c.vehicle_id = v.id
         LEFT JOIN telemetry_latest t ON t.vehicle_id = v.id
        WHERE v.user_id = ?1 ORDER BY v.created_at ASC`,
    )
      .bind(user.id)
      .all();
    return json({ vehicles: rows.results });
  }

  const vm = /^\/api\/v1\/vehicles\/([0-9a-f-]{36})(?:\/(.*))?$/i.exec(path);
  if (!vm) return fail('not found', 404);
  const vehicleId = vm[1];
  const rest = vm[2] ?? '';
  const vehicle = await ownedVehicle(env, { id: user.id, email: user.email, emailVerifiedAt: null }, vehicleId);
  if (!vehicle) return fail('车辆不存在', 404);

  const url = new URL(request.url);
  const q = url.searchParams;
  const limit = (dflt: number, max = 5000) => clampInt(q.get('limit'), 1, max, dflt);

  if (rest === '') {
    const creds = await env.DB.prepare(
      `SELECT tenant_id, topic_prefix, provisioned_at, last_seen_at, revoked_at
         FROM vehicle_credentials WHERE vehicle_id = ?1`,
    )
      .bind(vehicleId)
      .first();
    return json({ vehicle, credentials: creds ?? null });
  }

  if (rest === 'status') {
    const s = await statusFor(env, vehicleId);
    return json({
      vehicle: { id: vehicle.id, name: vehicle.name, timezone: vehicle.timezone },
      status: s?.status ?? null,
      message: s ? undefined : '尚无遥测数据',
    });
  }

  if (rest === 'metrics') {
    const s = await statusFor(env, vehicleId);
    const raw = s?.metrics ?? {};
    const parse = q.get('parsed') !== '0';
    const prefix = q.get('prefix');
    const names = Object.keys(raw)
      .filter((n) => (prefix ? n.startsWith(prefix) : true))
      .sort();
    const metrics: Record<string, { raw: string; value: unknown }> = {};
    for (const n of names) metrics[n] = { raw: raw[n], value: parse ? parseMetricValue(raw[n]) : undefined };
    return json({
      vehicle: { id: vehicle.id, name: vehicle.name },
      count: names.length,
      prefix: prefix ?? null,
      status: s?.status ?? null,
      metrics,
    });
  }

  if (rest === 'telemetry') {
    const fromMs = clampInt(q.get('from'), 0, Number.MAX_SAFE_INTEGER, Date.now() - 86400_000);
    const toMs = clampInt(q.get('to'), 0, Number.MAX_SAFE_INTEGER, Date.now());
    const resolution = q.get('resolution') === 'raw' ? 'raw' : '1m';
    const lim = limit(1440);
    const rows = resolution === 'raw'
      ? await env.DB.prepare(
          `SELECT ts_ms, poller_mode, car_awake, data_age_s, soc, soc_actual, power_kw,
                  voltage_v, current_a, speed_kmh, odometer_km, range_est_km,
                  temp_battery, temp_ambient, temp_cabin, charging, charge_power_kw,
                  pilot_a, lat, lng, elevation_m,
                  consumption_wh_km, temp_motor, temp_charger, temp_inverter, soh,
                  voltage_12v, current_12v, trip_km, trip_consumption_wh_km,
                  energy_used_kwh, gps_sq, sat_count, cabin_intake
             FROM telemetry_samples WHERE vehicle_id = ?1 AND ts_ms BETWEEN ?2 AND ?3
            ORDER BY ts_ms ASC LIMIT ?4`,
        ).bind(vehicleId, fromMs, toMs, lim).all()
      : await env.DB.prepare(
          `SELECT bucket_ms AS ts_ms, n, soc_avg, soc_min, soc_max, power_avg, power_min, power_max,
                  speed_avg, speed_max, temp_battery_avg, temp_ambient_avg, temp_cabin_avg,
                  voltage_12v_avg, charge_power_avg, odometer_max, lat, lng,
                  consumption_avg, temp_motor_avg, temp_charger_avg, temp_inverter_avg,
                  soh_avg, current_12v_avg, trip_max, trip_consumption_avg,
                  energy_used_max, gps_sq_avg, sat_count_avg, elevation_avg, cabin_intake
             FROM telemetry_1m WHERE vehicle_id = ?1 AND bucket_ms BETWEEN ?2 AND ?3
            ORDER BY bucket_ms ASC LIMIT ?4`,
        ).bind(vehicleId, fromMs, toMs, lim).all();
    return json({ resolution, from: fromMs, to: toMs, count: rows.results.length, points: rows.results });
  }

  const dateFilter = (col: string): { clause: string; args: unknown[] } => {
    const from = q.get('from');
    const to = q.get('to');
    const args: unknown[] = [];
    let clause = '';
    if (from) {
      const ms = Date.parse(`${from}T00:00:00.000Z`);
      if (Number.isFinite(ms)) { clause += ` AND ${col} >= ?${args.length + 2}`; args.push(ms); }
    }
    if (to) {
      const ms = Date.parse(`${to}T23:59:59.999Z`);
      if (Number.isFinite(ms)) { clause += ` AND ${col} <= ?${args.length + 2}`; args.push(ms); }
    }
    return { clause, args };
  };

  if (rest === 'drives') {
    const f = dateFilter('start_ms');
    const lim = limit(50, 200);
    const offset = clampInt(q.get('offset'), 0, 100_000, 0);
    const rows = await env.DB.prepare(
      `SELECT * FROM drives WHERE vehicle_id = ?1${f.clause}
        ORDER BY start_ms DESC LIMIT ?${f.args.length + 2} OFFSET ?${f.args.length + 3}`,
    )
      .bind(vehicleId, ...f.args, lim, offset)
      .all();
    return json({ drives: rows.results, limit: lim, offset });
  }

  if (rest === 'charges') {
    const f = dateFilter('start_ms');
    const lim = limit(50, 200);
    const offset = clampInt(q.get('offset'), 0, 100_000, 0);
    const rows = await env.DB.prepare(
      `SELECT * FROM charges WHERE vehicle_id = ?1 AND complete = 1${f.clause}
        ORDER BY start_ms DESC LIMIT ?${f.args.length + 2} OFFSET ?${f.args.length + 3}`,
    )
      .bind(vehicleId, ...f.args, lim, offset)
      .all();
    const charges = await enrichChargeCosts(
      env,
      user.id,
      vehicleId,
      rows.results as Array<Record<string, unknown>>,
    );
    return json({
      charges,
      limit: lim,
      offset,
      note: 'cost is computed server-side from the tariff segments in the vehicle timezone; cost_breakdown splits energy by rate.',
    });
  }

  if (rest === 'summary') {
    const [drives, charges, telemetry, range] = await Promise.all([
      env.DB.prepare(
        `SELECT COUNT(*) n, SUM(distance_km) km, SUM(duration_s) s, SUM(energy_kwh) kwh,
                AVG(efficiency_wh_km) eff, MIN(start_ms) first_ms, MAX(start_ms) last_ms
           FROM drives WHERE vehicle_id = ?1 AND distance_km IS NOT NULL`,
      ).bind(vehicleId).first(),
      env.DB.prepare(
        `SELECT COUNT(*) n, SUM(added_kwh_grid) grid_kwh, SUM(added_kwh_battery) battery_kwh,
                SUM(cost) cost, AVG(charger_efficiency) eff, MIN(start_ms) first_ms,
                MAX(end_ms) last_ms
           FROM charges WHERE vehicle_id = ?1 AND complete = 1`,
      ).bind(vehicleId).first(),
      env.DB.prepare(
        `SELECT COUNT(*) n, MIN(bucket_ms) first_ms, MAX(bucket_ms) last_ms
           FROM telemetry_1m WHERE vehicle_id = ?1`,
      ).bind(vehicleId).first(),
      env.DB.prepare(
        `SELECT MIN(soc_min) soc_min, MAX(soc_max) soc_max, MAX(odometer_max) odo
           FROM telemetry_1m WHERE vehicle_id = ?1`,
      ).bind(vehicleId).first(),
    ]);
    return json({ vehicle: { id: vehicle.id, name: vehicle.name }, drives, charges, telemetry, range });
  }

  const dp = /^drives\/([0-9a-f-]{36})\/points$/i.exec(rest);
  if (dp) {
    const owns = await env.DB.prepare(`SELECT id FROM drives WHERE id = ?1 AND vehicle_id = ?2`)
      .bind(dp[1], vehicleId).first();
    if (!owns) return fail('行程不存在', 404);
    const maxPoints = clampInt(q.get('max'), 50, 5000, 2000);
    const total = await env.DB.prepare(`SELECT COUNT(*) n FROM drive_points WHERE drive_id = ?1`)
      .bind(dp[1]).first<{ n: number }>();
    const stride = Math.max(1, Math.ceil((total?.n ?? 0) / maxPoints));
    const rows = await env.DB.prepare(
      `SELECT seq, ts_ms, lat, lng, speed_kmh, soc, elevation_m, power_kw
         FROM drive_points WHERE drive_id = ?1 AND (seq % ?2) = 0 ORDER BY seq ASC`,
    ).bind(dp[1], stride).all();
    return json({ points: rows.results, total: total?.n ?? 0, stride });
  }

  const cp = /^charges\/([0-9a-f-]{36})\/points$/i.exec(rest);
  if (cp) {
    const owns = await env.DB.prepare(`SELECT id FROM charges WHERE id = ?1 AND vehicle_id = ?2`)
      .bind(cp[1], vehicleId).first();
    if (!owns) return fail('充电记录不存在', 404);
    const rows = await env.DB.prepare(
      `SELECT seq, ts_ms, power_kw, grid_power_kw, soc, voltage_v, current_a, pilot_a, temp_battery
         FROM charge_points WHERE charge_id = ?1 ORDER BY seq ASC LIMIT ?2`,
    ).bind(cp[1], limit(20000, 50000)).all();
    return json({ points: rows.results });
  }

  return fail('not found', 404);
}
