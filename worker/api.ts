/**
 * REST API.
 *
 * Every handler is scoped by the authenticated user's id. The vehicle id that
 * arrives in a path is only ever used as an *additional* filter after we have
 * confirmed ownership -- it is never trusted on its own.
 */

import {
  cleanString,
  clampInt,
  decryptSecret,
  encryptSecret,
  fail,
  hasCsrfHeader,
  json,
  nowIso,
  readJson,
  uuid,
} from './lib';
import { mintMqttTenant, requireVerifiedSession } from './auth';
import { betaStatusOf } from './beta';
import { freshness, IMMEDIATE_METRICS } from './metrics';
import type { Env, SessionUser } from './types';

// ---------------------------------------------------------------------------
//  Helpers
// ---------------------------------------------------------------------------

interface VehicleRow {
  id: string;
  user_id: string;
  name: string;
  vin: string | null;
  ovms_vehicle_id: string | null;
  ovms_type: string | null;
  timezone: string;
  odometer_km: number | null;
  pack_capacity_kwh: number | null;
  created_at: string;
}

async function ownedVehicle(
  env: Env,
  user: SessionUser,
  vehicleId: string,
): Promise<VehicleRow | null> {
  if (!/^[0-9a-f-]{36}$/i.test(vehicleId)) return null;
  return env.DB.prepare(
    `SELECT id, user_id, name, vin, ovms_vehicle_id, ovms_type, timezone,
            odometer_km, pack_capacity_kwh, created_at
       FROM vehicles WHERE id = ?1 AND user_id = ?2 LIMIT 1`,
  )
    .bind(vehicleId, user.id)
    .first<VehicleRow>();
}

function requireVehicle(
  env: Env,
  user: SessionUser,
  vehicleId: string,
): Promise<{ vehicle: VehicleRow } | { response: Response }> {
  return ownedVehicle(env, user, vehicleId).then((v) =>
    v ? { vehicle: v } : { response: fail('车辆不存在', 404) },
  );
}

// ---------------------------------------------------------------------------
//  Vehicles
// ---------------------------------------------------------------------------

export async function handleVehicles(request: Request, env: Env): Promise<Response> {
  const auth = await requireVerifiedSession(request, env);
  if ('response' in auth) return auth.response;
  const { user } = auth;

  if (request.method === 'GET') {
    const rows = await env.DB.prepare(
      `SELECT v.id, v.name, v.vin, v.ovms_vehicle_id, v.ovms_type, v.timezone,
              v.odometer_km, v.pack_capacity_kwh, v.created_at,
              c.tenant_id, c.topic_prefix, c.provisioned_at, c.last_seen_at, c.revoked_at,
              t.ts AS last_ts, t.soc, t.range_est_km, t.charging, t.car_awake,
              t.poller_mode, t.data_age_s, t.lat, t.lng, t.v3_connected
         FROM vehicles v
         LEFT JOIN vehicle_credentials c ON c.vehicle_id = v.id
         LEFT JOIN telemetry_latest t ON t.vehicle_id = v.id
        WHERE v.user_id = ?1
        ORDER BY v.created_at ASC`,
    )
      .bind(user.id)
      .all();

    return json({ vehicles: rows.results });
  }

  if (request.method === 'POST') {
    if (!hasCsrfHeader(request)) return fail('missing CSRF header', 403);

    // Closed beta: creating a vehicle is what mints MQTT credentials, and
    // those credentials reach a broker that is still served in clear text.
    // It is the one thing an account must not be able to do unaided.
    if ((await betaStatusOf(env, user.id)) !== 'approved') {
      return fail('内测审核通过后才能添加车辆', 403, { code: 'beta_not_approved' });
    }

    const body = await readJson<{ name?: unknown; ovmsVehicleId?: unknown; timezone?: unknown }>(
      request,
    );
    const name = cleanString(body?.name, 60);
    if (!name) return fail('请填写车辆名称', 400);
    const ovmsVehicleId = cleanString(body?.ovmsVehicleId, 40) ?? null;
    const timezone = cleanString(body?.timezone, 60) ?? 'Asia/Shanghai';

    const existing = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM vehicles WHERE user_id = ?1`,
    )
      .bind(user.id)
      .first<{ n: number }>();
    if ((existing?.n ?? 0) >= 10) return fail('每账号最多 10 台车', 400);

    const vehicleId = uuid();
    const minted = await mintMqttTenant(env, vehicleId);
    const now = nowIso();

    // The provisioning job carries its own copy of the password, encrypted
    // with an AAD bound to the job id. That way a job row cannot be swapped
    // for another, and the bridge never sees a value it could reuse elsewhere.
    const jobId = uuid();
    const jobPasswordEnc = await encryptSecret(
      minted.password,
      env.DATA_KEY,
      `mqttjob:${jobId}`,
    );

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO vehicles (id, user_id, name, ovms_vehicle_id, timezone, created_at, updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,?6)`,
      ).bind(vehicleId, user.id, name, ovmsVehicleId, timezone, now),
      env.DB.prepare(
        `INSERT INTO vehicle_credentials
           (vehicle_id, tenant_id, topic_prefix, mqtt_password_enc, created_at)
         VALUES (?1,?2,?3,?4,?5)`,
      ).bind(vehicleId, minted.tenantId, minted.topicPrefix, minted.enc, now),
      env.DB.prepare(
        `INSERT INTO mqtt_jobs (id, action, tenant_id, password_enc, created_at)
         VALUES (?1,'create',?2,?3,?4)`,
      ).bind(jobId, minted.tenantId, jobPasswordEnc, now),
    ]);

    return json(
      {
        vehicle: { id: vehicleId, name, ovms_vehicle_id: ovmsVehicleId, timezone },
        mqtt: {
          ...mqttEndpoint(env),
          username: minted.tenantId,
          password: minted.password,
          topicPrefix: minted.topicPrefix,
          // Shown once; we only keep an encrypted copy.
          note: '密码只显示这一次，请立即配置到 OVMS 模块并妥善保存',
        },
        ovmsConfig: buildOvmsInstructions(env, minted.topicPrefix),
      },
      { status: 201 },
    );
  }

  return fail('method not allowed', 405);
}

/**
 * The endpoint a module should be pointed at.
 *
 * Configurable because the internal test runs over clear text: the module's
 * TLS stack rejects every certificate chain we can issue (Let's Encrypt and
 * ZeroSSL were both tried), so until that is solved modules connect without
 * TLS. Restoring `18883`/`true` here is a config change, not a deploy.
 */
function mqttEndpoint(env: Env): { server: string; port: number; tls: boolean } {
  return {
    server: env.MQTT_PUBLIC_HOST || 'mqtt.ovmsmate.com',
    port: clampInt(env.MQTT_PUBLIC_PORT, 1, 65535, 18883),
    tls: (env.MQTT_PUBLIC_TLS || 'true').toLowerCase() !== 'false',
  };
}

function buildOvmsInstructions(
  env: Env,
  topicPrefix: string,
): { command: string; notes: string[] } {
  const endpoint = mqttEndpoint(env);
  const metrics = IMMEDIATE_METRICS.join(',');
  return {
    command: [
      `config set server.v3 server ${endpoint.server}`,
      `config set server.v3 port ${endpoint.port}`,
      `config set server.v3 tls ${endpoint.tls ? 'yes' : 'no'}`,
      `config set server.v3 user <上一步返回的 username>`,
      `config set server.v3 password <上一步返回的 password>`,
      `config set server.v3 topic.prefix ${topicPrefix}`,
      `config set server.v3 updatetime.on 3`,
      `config set server.v3 updatetime.charging 10`,
      `config set server.v3 updatetime.awake 30`,
      `config set server.v3 updatetime.idle 600`,
      `config set server.v3 updatetime.immediately yes`,
      `config set server.v3 metrics.immediately ${metrics}`,
      `server v3 start`,
    ].join('\n'),
    notes: [
      '在 OVMS 网页控制台或 SSH 里逐行执行上面的命令',
      '车辆 ID（vehicle id）保持你原来的值即可，它只是 MQTT client id',
      '执行 server v3 start 后，模块会开始向 OVMS Mate 推送数据',
      ...(endpoint.tls
        ? []
        : [
            '⚠️ 内测期间使用明文连接：MQTT 密码在公网上是明文传输的。不要复用你的其他密码，内测结束后我们会通知你轮换凭据。',
          ]),
    ],
  };
}

export async function handleVehicle(
  request: Request,
  env: Env,
  vehicleId: string,
): Promise<Response> {
  const auth = await requireVerifiedSession(request, env);
  if ('response' in auth) return auth.response;
  const found = await requireVehicle(env, auth.user, vehicleId);
  if ('response' in found) return found.response;
  const { vehicle } = found;

  if (request.method === 'GET') {
    const creds = await env.DB.prepare(
      `SELECT tenant_id, topic_prefix, provisioned_at, last_seen_at, revoked_at, rotated_at
         FROM vehicle_credentials WHERE vehicle_id = ?1`,
    )
      .bind(vehicle.id)
      .first();
    return json({ vehicle, credentials: creds });
  }

  if (request.method === 'PATCH') {
    if (!hasCsrfHeader(request)) return fail('missing CSRF header', 403);
    const body = await readJson<{
      name?: unknown;
      ovmsVehicleId?: unknown;
      timezone?: unknown;
      vin?: unknown;
      packCapacityKwh?: unknown;
    }>(request);

    const name = body?.name === undefined ? vehicle.name : cleanString(body.name, 60);
    if (!name) return fail('车辆名称不能为空', 400);
    const ovmsVehicleId =
      body?.ovmsVehicleId === undefined
        ? vehicle.ovms_vehicle_id
        : cleanString(body.ovmsVehicleId, 40);
    const timezone =
      body?.timezone === undefined ? vehicle.timezone : cleanString(body.timezone, 60);
    const vin = body?.vin === undefined ? vehicle.vin : cleanString(body.vin, 32);
    let pack = vehicle.pack_capacity_kwh;
    if (body?.packCapacityKwh !== undefined) {
      const n = Number(body.packCapacityKwh);
      if (!Number.isFinite(n) || n <= 0 || n > 200) return fail('电池容量不合法', 400);
      pack = n;
    }

    await env.DB.prepare(
      `UPDATE vehicles SET name=?1, ovms_vehicle_id=?2, timezone=?3, vin=?4,
                           pack_capacity_kwh=?5, updated_at=?6
        WHERE id=?7 AND user_id=?8`,
    )
      .bind(name, ovmsVehicleId, timezone, vin, pack, nowIso(), vehicle.id, auth.user.id)
      .run();

    return json({ ok: true });
  }

  if (request.method === 'DELETE') {
    if (!hasCsrfHeader(request)) return fail('missing CSRF header', 403);
    const creds = await env.DB.prepare(
      `SELECT tenant_id FROM vehicle_credentials WHERE vehicle_id = ?1`,
    )
      .bind(vehicle.id)
      .first<{ tenant_id: string }>();

    const stmts: D1PreparedStatement[] = [
      env.DB.prepare(`DELETE FROM vehicles WHERE id = ?1 AND user_id = ?2`).bind(
        vehicle.id,
        auth.user.id,
      ),
    ];
    if (creds) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO mqtt_jobs (id, action, tenant_id, created_at) VALUES (?1,'delete',?2,?3)`,
        ).bind(uuid(), creds.tenant_id, nowIso()),
      );
    }
    await env.DB.batch(stmts);
    return json({ ok: true });
  }

  return fail('method not allowed', 405);
}

/**
 * Rotates the MQTT password. The old credential is revoked on the broker, so a
 * leaked password stops working immediately.
 */
export async function handleRotateCredentials(
  request: Request,
  env: Env,
  vehicleId: string,
): Promise<Response> {
  if (request.method !== 'POST') return fail('method not allowed', 405);
  if (!hasCsrfHeader(request)) return fail('missing CSRF header', 403);

  const auth = await requireVerifiedSession(request, env);
  if ('response' in auth) return auth.response;
  const found = await requireVehicle(env, auth.user, vehicleId);
  if ('response' in found) return found.response;

  const old = await env.DB.prepare(
    `SELECT tenant_id FROM vehicle_credentials WHERE vehicle_id = ?1`,
  )
    .bind(found.vehicle.id)
    .first<{ tenant_id: string }>();
  if (!old) return fail('车辆尚未配置 MQTT 凭据', 404);

  const minted = await mintMqttTenant(env, found.vehicle.id);
  const now = nowIso();

  const createJobId = uuid();
  const jobPasswordEnc = await encryptSecret(
    minted.password,
    env.DATA_KEY,
    `mqttjob:${createJobId}`,
  );

  await env.DB.batch([
    env.DB.prepare(
      `UPDATE vehicle_credentials
          SET tenant_id=?1, topic_prefix=?2, mqtt_password_enc=?3,
              provisioned_at=NULL, rotated_at=?4, revoked_at=NULL
        WHERE vehicle_id=?5`,
    ).bind(minted.tenantId, minted.topicPrefix, minted.enc, now, found.vehicle.id),
    env.DB.prepare(
      `INSERT INTO mqtt_jobs (id, action, tenant_id, created_at) VALUES (?1,'delete',?2,?3)`,
    ).bind(uuid(), old.tenant_id, now),
    env.DB.prepare(
      `INSERT INTO mqtt_jobs (id, action, tenant_id, password_enc, created_at)
       VALUES (?1,'create',?2,?3,?4)`,
    ).bind(createJobId, minted.tenantId, jobPasswordEnc, now),
  ]);

  return json({
    ok: true,
    mqtt: {
      ...mqttEndpoint(env),
      username: minted.tenantId,
      password: minted.password,
      topicPrefix: minted.topicPrefix,
      note: '旧凭据已作废，请立即在 OVMS 模块上更新配置',
    },
    ovmsConfig: buildOvmsInstructions(env, minted.topicPrefix),
  });
}

/**
 * Reveals the MQTT password again. Requires re-entering the account password,
 * so a hijacked session alone is not enough.
 */
export async function handleRevealCredentials(
  request: Request,
  env: Env,
  vehicleId: string,
): Promise<Response> {
  if (request.method !== 'POST') return fail('method not allowed', 405);
  if (!hasCsrfHeader(request)) return fail('missing CSRF header', 403);

  const auth = await requireVerifiedSession(request, env);
  if ('response' in auth) return auth.response;
  const found = await requireVehicle(env, auth.user, vehicleId);
  if ('response' in found) return found.response;

  const body = await readJson<{ password?: unknown }>(request);
  if (typeof body?.password !== 'string') return fail('请输入账号密码以确认身份', 400);

  const { verifyPassword } = await import('./lib');
  const user = await env.DB.prepare(`SELECT password_hash FROM users WHERE id = ?1`)
    .bind(auth.user.id)
    .first<{ password_hash: string }>();
  if (!user || !(await verifyPassword(body.password, user.password_hash, env.PASSWORD_PEPPER))) {
    return fail('密码不正确', 401);
  }

  const creds = await env.DB.prepare(
    `SELECT tenant_id, topic_prefix, mqtt_password_enc, provisioned_at
       FROM vehicle_credentials WHERE vehicle_id = ?1`,
  )
    .bind(found.vehicle.id)
    .first<{
      tenant_id: string;
      topic_prefix: string;
      mqtt_password_enc: string;
      provisioned_at: string | null;
    }>();
  if (!creds) return fail('车辆尚未配置 MQTT 凭据', 404);

  const password = await decryptSecret(
    creds.mqtt_password_enc,
    env.DATA_KEY,
    `mqtt:${found.vehicle.id}`,
  );

  return json({
    mqtt: {
      ...mqttEndpoint(env),
      username: creds.tenant_id,
      password,
      topicPrefix: creds.topic_prefix,
      provisioned: creds.provisioned_at !== null,
    },
    ovmsConfig: buildOvmsInstructions(env, creds.topic_prefix),
  });
}

// ---------------------------------------------------------------------------
//  Telemetry
// ---------------------------------------------------------------------------

export async function handleLatest(
  request: Request,
  env: Env,
  vehicleId: string,
): Promise<Response> {
  const auth = await requireVerifiedSession(request, env);
  if ('response' in auth) return auth.response;
  const found = await requireVehicle(env, auth.user, vehicleId);
  if ('response' in found) return found.response;

  const row = await env.DB.prepare(
    `SELECT * FROM telemetry_latest WHERE vehicle_id = ?1`,
  )
    .bind(found.vehicle.id)
    .first<Record<string, unknown>>();

  if (!row) return json({ latest: null });

  const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : {};
  // Read the fix state back out of the stored metric map. `v.p.gpslock` is what
  // `buildSnapshot` gates the position on, so reporting it here keeps the REST
  // endpoint and the WebSocket stream telling the same story.
  const lockRaw = typeof payload['v.p.gpslock'] === 'string' ? payload['v.p.gpslock'] : undefined;
  const gpsLock =
    lockRaw === undefined ? null : /^(yes|true|on|1)$/i.test(lockRaw.trim()) ? true : false;
  const sats = parseFloat(payload['v.p.satcount'] ?? '');
  return json({
    latest: row,
    metrics: payload,
    freshness: freshness({
      ts: Number(row.ts_ms),
      pollerMode: (row.poller_mode as number) ?? null,
      carAwake: Boolean(row.car_awake),
      carOn: Boolean(row.car_on),
      obdAlive: row.obd_alive === null ? null : Boolean(row.obd_alive),
      dataAgeS: (row.data_age_s as number) ?? null,
      v3Connected: row.v3_connected === null ? null : Boolean(row.v3_connected),
      soc: null, socActual: null, rangeEstKm: null, odometerKm: null, speedKmh: null,
      powerKw: null, voltageV: null, currentA: null, voltage12v: null,
      tempBattery: null, tempAmbient: null, tempCabin: null,
      charging: false, chargePowerKw: null,
      gpsLock, satCount: Number.isFinite(sats) ? sats : null,
      lat: null, lng: null, elevationM: null,
      raw: payload,
    }),
  });
}

export async function handleHistory(
  request: Request,
  env: Env,
  vehicleId: string,
): Promise<Response> {
  const auth = await requireVerifiedSession(request, env);
  if ('response' in auth) return auth.response;
  const found = await requireVehicle(env, auth.user, vehicleId);
  if ('response' in found) return found.response;

  const url = new URL(request.url);
  const fromMs = clampInt(url.searchParams.get('from'), 0, Number.MAX_SAFE_INTEGER, Date.now() - 86400_000);
  const toMs = clampInt(url.searchParams.get('to'), 0, Number.MAX_SAFE_INTEGER, Date.now());
  const resolution = url.searchParams.get('resolution') === 'raw' ? 'raw' : '1m';
  const limit = clampInt(url.searchParams.get('limit'), 1, 5000, 1440);

  if (resolution === 'raw') {
    const rows = await env.DB.prepare(
      `SELECT ts_ms, poller_mode, car_awake, data_age_s, soc, soc_actual, power_kw,
              voltage_v, current_a, speed_kmh, odometer_km, range_est_km,
              temp_battery, temp_ambient, temp_cabin, charging, charge_power_kw,
              lat, lng, elevation_m
         FROM telemetry_samples
        WHERE vehicle_id = ?1 AND ts_ms BETWEEN ?2 AND ?3
        ORDER BY ts_ms ASC LIMIT ?4`,
    )
      .bind(found.vehicle.id, fromMs, toMs, limit)
      .all();
    return json({ resolution, points: rows.results });
  }

  const rows = await env.DB.prepare(
    `SELECT bucket_ms, n, soc_avg, soc_min, soc_max, power_avg, power_min, power_max,
            speed_avg, speed_max, temp_battery_avg, temp_ambient_avg, temp_cabin_avg,
            voltage_12v_avg, charge_power_avg, odometer_max, lat, lng
       FROM telemetry_1m
      WHERE vehicle_id = ?1 AND bucket_ms BETWEEN ?2 AND ?3
      ORDER BY bucket_ms ASC LIMIT ?4`,
  )
    .bind(found.vehicle.id, fromMs, toMs, limit)
    .all();
  return json({ resolution, points: rows.results });
}

// ---------------------------------------------------------------------------
//  Drives and charges
// ---------------------------------------------------------------------------

export async function handleDrives(
  request: Request,
  env: Env,
  vehicleId: string,
): Promise<Response> {
  const auth = await requireVerifiedSession(request, env);
  if ('response' in auth) return auth.response;
  const found = await requireVehicle(env, auth.user, vehicleId);
  if ('response' in found) return found.response;

  const url = new URL(request.url);
  const limit = clampInt(url.searchParams.get('limit'), 1, 200, 50);
  const offset = clampInt(url.searchParams.get('offset'), 0, 100_000, 0);
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');

  const where: string[] = ['vehicle_id = ?1'];
  const args: unknown[] = [found.vehicle.id];
  if (from) {
    const ms = Date.parse(`${from}T00:00:00.000Z`);
    if (Number.isFinite(ms)) {
      where.push(`start_ms >= ?${args.length + 1}`);
      args.push(ms);
    }
  }
  if (to) {
    const ms = Date.parse(`${to}T23:59:59.999Z`);
    if (Number.isFinite(ms)) {
      where.push(`start_ms <= ?${args.length + 1}`);
      args.push(ms);
    }
  }

  const rows = await env.DB.prepare(
    `SELECT id, start_ts, end_ts, start_ms, end_ms, start_odo_km, end_odo_km,
            distance_km, duration_s, start_soc, end_soc, energy_kwh, energy_source,
            efficiency_wh_km, avg_speed_kmh, max_speed_kmh, elevation_gain_m,
            elevation_loss_m, temp_ambient_avg, start_lat, start_lng, end_lat,
            end_lng, start_location, end_location, regen_kwh
       FROM drives
      WHERE ${where.join(' AND ')}
      ORDER BY start_ms DESC
      LIMIT ?${args.length + 1} OFFSET ?${args.length + 2}`,
  )
    .bind(...args, limit, offset)
    .all();

  return json({ drives: rows.results });
}

export async function handleDrivePoints(
  request: Request,
  env: Env,
  vehicleId: string,
  driveId: string,
): Promise<Response> {
  const auth = await requireVerifiedSession(request, env);
  if ('response' in auth) return auth.response;
  const found = await requireVehicle(env, auth.user, vehicleId);
  if ('response' in found) return found.response;
  if (!/^[0-9a-f-]{36}$/i.test(driveId)) return fail('行程不存在', 404);

  // Ownership is enforced by joining through the vehicle we already verified.
  const owns = await env.DB.prepare(
    `SELECT id FROM drives WHERE id = ?1 AND vehicle_id = ?2 LIMIT 1`,
  )
    .bind(driveId, found.vehicle.id)
    .first<{ id: string }>();
  if (!owns) return fail('行程不存在', 404);

  const url = new URL(request.url);
  const maxPoints = clampInt(url.searchParams.get('max'), 50, 5000, 2000);

  // Downsample in SQL so a long drive does not ship tens of thousands of rows.
  const total = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM drive_points WHERE drive_id = ?1`,
  )
    .bind(driveId)
    .first<{ n: number }>();
  const n = total?.n ?? 0;
  const stride = Math.max(1, Math.ceil(n / maxPoints));

  const rows = await env.DB.prepare(
    `SELECT seq, ts_ms, lat, lng, speed_kmh, soc, elevation_m, power_kw
       FROM drive_points WHERE drive_id = ?1 AND (seq % ?2) = 0
      ORDER BY seq ASC`,
  )
    .bind(driveId, stride)
    .all();

  return json({ points: rows.results, total: n, stride });
}

export async function handleCharges(
  request: Request,
  env: Env,
  vehicleId: string,
): Promise<Response> {
  const auth = await requireVerifiedSession(request, env);
  if ('response' in auth) return auth.response;
  const found = await requireVehicle(env, auth.user, vehicleId);
  if ('response' in found) return found.response;

  const url = new URL(request.url);
  const limit = clampInt(url.searchParams.get('limit'), 1, 200, 50);
  const offset = clampInt(url.searchParams.get('offset'), 0, 100_000, 0);
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');

  const where: string[] = ['vehicle_id = ?1', 'complete = 1'];
  const args: unknown[] = [found.vehicle.id];
  if (from) {
    const ms = Date.parse(`${from}T00:00:00.000Z`);
    if (Number.isFinite(ms)) {
      where.push(`start_ms >= ?${args.length + 1}`);
      args.push(ms);
    }
  }
  if (to) {
    const ms = Date.parse(`${to}T23:59:59.999Z`);
    if (Number.isFinite(ms)) {
      where.push(`start_ms <= ?${args.length + 1}`);
      args.push(ms);
    }
  }

  const rows = await env.DB.prepare(
    `SELECT id, start_ts, end_ts, start_ms, end_ms, start_soc, end_soc,
            start_odo_km, end_odo_km, location, lat, lng, charge_type,
            added_kwh_battery, added_kwh_grid, charger_efficiency, avg_power_kw,
            max_power_kw, max_pilot_a, cable_capacity_a, duration_s,
            interruption_reasons, error_codes, derating_reasons, cost, currency,
            complete
       FROM charges
      WHERE ${where.join(' AND ')}
      ORDER BY start_ms DESC
      LIMIT ?${args.length + 1} OFFSET ?${args.length + 2}`,
  )
    .bind(...args, limit, offset)
    .all();

  return json({ charges: rows.results });
}

export async function handleChargePoints(
  request: Request,
  env: Env,
  vehicleId: string,
  chargeId: string,
): Promise<Response> {
  const auth = await requireVerifiedSession(request, env);
  if ('response' in auth) return auth.response;
  const found = await requireVehicle(env, auth.user, vehicleId);
  if ('response' in found) return found.response;
  if (!/^[0-9a-f-]{36}$/i.test(chargeId)) return fail('充电记录不存在', 404);

  const owns = await env.DB.prepare(
    `SELECT id FROM charges WHERE id = ?1 AND vehicle_id = ?2 LIMIT 1`,
  )
    .bind(chargeId, found.vehicle.id)
    .first<{ id: string }>();
  if (!owns) return fail('充电记录不存在', 404);

  const rows = await env.DB.prepare(
    `SELECT seq, ts_ms, power_kw, grid_power_kw, soc, voltage_v, current_a, pilot_a, temp_battery
       FROM charge_points WHERE charge_id = ?1 ORDER BY seq ASC`,
  )
    .bind(chargeId)
    .all();

  return json({ points: rows.results });
}

// ---------------------------------------------------------------------------
//  Tariffs
// ---------------------------------------------------------------------------

export async function handleLocations(request: Request, env: Env): Promise<Response> {
  const auth = await requireVerifiedSession(request, env);
  if ('response' in auth) return auth.response;
  const { user } = auth;

  if (request.method === 'GET') {
    const locs = await env.DB.prepare(
      `SELECT id, name, lat, lng, radius_m, is_flat_rate, flat_rate, currency, created_at
         FROM charging_locations WHERE user_id = ?1 ORDER BY created_at ASC`,
    )
      .bind(user.id)
      .all<{ id: string }>();

    const segs = await env.DB.prepare(
      `SELECT s.id, s.location_id, s.start_min, s.end_min, s.rate
         FROM tariff_segments s
         JOIN charging_locations l ON l.id = s.location_id
        WHERE l.user_id = ?1
        ORDER BY s.start_min ASC`,
    )
      .bind(user.id)
      .all<{ location_id: string }>();

    const byLoc = new Map<string, unknown[]>();
    for (const s of segs.results) {
      const list = byLoc.get(s.location_id) ?? [];
      list.push(s);
      byLoc.set(s.location_id, list);
    }

    return json({
      locations: locs.results.map((l) => ({ ...l, segments: byLoc.get(l.id) ?? [] })),
    });
  }

  if (request.method === 'POST') {
    if (!hasCsrfHeader(request)) return fail('missing CSRF header', 403);
    const body = await readJson<{
      name?: unknown;
      lat?: unknown;
      lng?: unknown;
      radiusM?: unknown;
      isFlatRate?: unknown;
      flatRate?: unknown;
      currency?: unknown;
      segments?: unknown;
    }>(request);

    const name = cleanString(body?.name, 60);
    if (!name) return fail('请填写地点名称', 400);

    const count = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM charging_locations WHERE user_id = ?1`,
    )
      .bind(user.id)
      .first<{ n: number }>();
    if ((count?.n ?? 0) >= 20) return fail('最多 20 个充电地点', 400);

    const id = uuid();
    const now = nowIso();
    const lat = body?.lat === null || body?.lat === undefined ? null : Number(body.lat);
    const lng = body?.lng === null || body?.lng === undefined ? null : Number(body.lng);
    if (lat !== null && (!Number.isFinite(lat) || Math.abs(lat) > 90)) return fail('纬度不合法', 400);
    if (lng !== null && (!Number.isFinite(lng) || Math.abs(lng) > 180)) return fail('经度不合法', 400);
    const radius = clampInt(body?.radiusM, 20, 5000, 150);
    const currency = cleanString(body?.currency, 8) ?? 'CNY';
    const isFlat = body?.isFlatRate === false ? 0 : 1;
    const flatRate = body?.flatRate === undefined ? null : Number(body.flatRate);
    if (flatRate !== null && (!Number.isFinite(flatRate) || flatRate < 0 || flatRate > 100)) {
      return fail('电价不合法', 400);
    }

    const stmts: D1PreparedStatement[] = [
      env.DB.prepare(
        `INSERT INTO charging_locations
           (id, user_id, name, lat, lng, radius_m, is_flat_rate, flat_rate, currency, created_at, updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?10)`,
      ).bind(id, user.id, name, lat, lng, radius, isFlat, flatRate, currency, now),
    ];

    if (Array.isArray(body?.segments)) {
      for (const raw of body.segments.slice(0, 24)) {
        const s = raw as { startMin?: unknown; endMin?: unknown; rate?: unknown };
        const startMin = clampInt(s.startMin, 0, 1440, -1);
        const endMin = clampInt(s.endMin, 0, 1440, -1);
        const rate = Number(s.rate);
        if (startMin < 0 || endMin < 0 || !Number.isFinite(rate) || rate < 0 || rate > 100) {
          return fail('分时电价段不合法', 400);
        }
        stmts.push(
          env.DB.prepare(
            `INSERT INTO tariff_segments (id, location_id, start_min, end_min, rate)
             VALUES (?1,?2,?3,?4,?5)`,
          ).bind(uuid(), id, startMin, endMin, rate),
        );
      }
    }

    await env.DB.batch(stmts);
    return json({ ok: true, id }, { status: 201 });
  }

  return fail('method not allowed', 405);
}

export async function handleLocation(
  request: Request,
  env: Env,
  locationId: string,
): Promise<Response> {
  const auth = await requireVerifiedSession(request, env);
  if ('response' in auth) return auth.response;

  if (request.method !== 'DELETE') return fail('method not allowed', 405);
  if (!hasCsrfHeader(request)) return fail('missing CSRF header', 403);
  if (!/^[0-9a-f-]{36}$/i.test(locationId)) return fail('地点不存在', 404);

  const res = await env.DB.prepare(
    `DELETE FROM charging_locations WHERE id = ?1 AND user_id = ?2`,
  )
    .bind(locationId, auth.user.id)
    .run();

  if (!res.meta.changes) return fail('地点不存在', 404);
  return json({ ok: true });
}

// ---------------------------------------------------------------------------
//  AI configuration  --  keys are encrypted at rest and never sent back
// ---------------------------------------------------------------------------

export async function handleAiConfig(request: Request, env: Env): Promise<Response> {
  const auth = await requireVerifiedSession(request, env);
  if ('response' in auth) return auth.response;
  const { user } = auth;

  if (request.method === 'GET') {
    const row = await env.DB.prepare(
      `SELECT provider, base_url, model, api_key_enc, updated_at FROM ai_configs WHERE user_id = ?1`,
    )
      .bind(user.id)
      .first<{
        provider: string;
        base_url: string | null;
        model: string | null;
        api_key_enc: string | null;
        updated_at: string;
      }>();
    if (!row) return json({ config: null });
    // Never return the key itself, only whether one is set.
    return json({
      config: {
        provider: row.provider,
        baseUrl: row.base_url,
        model: row.model,
        hasApiKey: row.api_key_enc !== null,
        updatedAt: row.updated_at,
      },
    });
  }

  if (request.method === 'PUT') {
    if (!hasCsrfHeader(request)) return fail('missing CSRF header', 403);
    const body = await readJson<{
      provider?: unknown;
      baseUrl?: unknown;
      model?: unknown;
      apiKey?: unknown;
    }>(request);

    const provider = body?.provider === 'openai' ? 'openai' : body?.provider === 'gemini' ? 'gemini' : null;
    if (!provider) return fail('不支持的 AI 提供方', 400);
    const baseUrl = body?.baseUrl === undefined ? null : cleanString(body.baseUrl, 200);
    if (baseUrl !== null && !/^https:\/\//.test(baseUrl)) return fail('base URL 必须使用 https', 400);
    const model = body?.model === undefined ? null : cleanString(body.model, 100);

    let enc: string | null = null;
    if (typeof body?.apiKey === 'string' && body.apiKey.trim().length > 0) {
      if (body.apiKey.length > 512) return fail('API Key 过长', 400);
      enc = await encryptSecret(body.apiKey.trim(), env.DATA_KEY, `ai:${user.id}`);
    }

    const existing = await env.DB.prepare(
      `SELECT api_key_enc FROM ai_configs WHERE user_id = ?1`,
    )
      .bind(user.id)
      .first<{ api_key_enc: string | null }>();

    await env.DB.prepare(
      `INSERT INTO ai_configs (user_id, provider, base_url, model, api_key_enc, updated_at)
       VALUES (?1,?2,?3,?4,?5,?6)
       ON CONFLICT(user_id) DO UPDATE SET
         provider=excluded.provider, base_url=excluded.base_url, model=excluded.model,
         api_key_enc=COALESCE(excluded.api_key_enc, ai_configs.api_key_enc),
         updated_at=excluded.updated_at`,
    )
      .bind(user.id, provider, baseUrl, model, enc ?? existing?.api_key_enc ?? null, nowIso())
      .run();

    return json({ ok: true });
  }

  if (request.method === 'DELETE') {
    if (!hasCsrfHeader(request)) return fail('missing CSRF header', 403);
    await env.DB.prepare(`DELETE FROM ai_configs WHERE user_id = ?1`).bind(user.id).run();
    return json({ ok: true });
  }

  return fail('method not allowed', 405);
}
