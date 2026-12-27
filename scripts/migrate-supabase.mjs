/**
 * One-off migration: legacy Supabase tables -> Cloudflare D1.
 *
 * The old deployment wrote three tables from a Node logger. The new one derives
 * drives and charges from the OVMS MQTT stream inside a Durable Object, so the
 * history has to be carried across by hand.
 *
 * What maps where, and why
 * ------------------------
 *  drives.path        -> drive_points, capped at MAX_PATH_POINTS per drive.
 *                        The read endpoint already downsamples to 2,000 points,
 *                        so keeping the 70k points some drives carry would cost
 *                        rows and buy nothing. The cap is applied by even
 *                        sampling so the shape of the route survives.
 *  charges.chart_data -> charge_points, kept whole (they are small).
 *  telemetry          -> telemetry_1m minute aggregates. The raw table
 *                        `telemetry_samples` has a 14-day retention policy, so
 *                        importing ten months into it would simply be deleted
 *                        by the next sweep; only the recent tail is worth it.
 *
 * D1's Workers Free plan allows 100,000 row writes per day and 500 MB per
 * database, which is the real budget here -- hence the caps, and hence
 * `--dry-run` printing the counts first.
 *
 * Usage
 *   SUPABASE_URL=... SUPABASE_ANON_KEY=... \
 *   D1_VEHICLE_ID=<uuid> node scripts/migrate-supabase.mjs --out=./migration-out
 *
 * Then apply the generated files with `wrangler d1 execute --file`.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v ?? 'true'];
  }),
);

const SUPABASE_URL = required('SUPABASE_URL');
const SUPABASE_KEY = required('SUPABASE_ANON_KEY');
const D1_VEHICLE_ID = required('D1_VEHICLE_ID');
const SUPABASE_VEHICLE_ID = process.env.SUPABASE_VEHICLE_ID || 'AmberBMWi3';

const OUT_DIR = args.out || './migration-out';
const DRY_RUN = args['dry-run'] === 'true';

const MAX_PATH_POINTS = Number(args['max-path-points'] ?? 400);
const RAW_SAMPLE_DAYS = Number(args['raw-sample-days'] ?? 14);
const SKIP_TELEMETRY = args['skip-telemetry'] === 'true';
const PAGE = 1000;

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`missing env ${name}`);
  return v;
}

// ---------------------------------------------------------------------------
//  Supabase
// ---------------------------------------------------------------------------

async function fetchAll(table, select, order) {
  const rows = [];
  for (let offset = 0; ; offset += PAGE) {
    const url = `${SUPABASE_URL}/rest/v1/${table}?select=${encodeURIComponent(select)}&order=${order}&limit=${PAGE}&offset=${offset}`;
    const res = await fetch(url, {
      headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` },
    });
    if (!res.ok) throw new Error(`${table}: ${res.status} ${await res.text()}`);
    const page = await res.json();
    rows.push(...page);
    if (page.length < PAGE) break;
    process.stderr.write(`  ${table}: ${rows.length} rows\n`);
  }
  return rows;
}

// ---------------------------------------------------------------------------
//  SQL helpers
// ---------------------------------------------------------------------------

function sql(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  return `'${String(v).replace(/'/g, "''")}'`;
}

const files = new Map();
let currentBase = null;
let currentFile = null;
let currentCount = 0;

/**
 * D1 caps a single query at 30 seconds and a statement at 100 KB, so the
 * output is split into files of a few thousand statements rather than one
 * enormous transaction.
 */
const STATEMENTS_PER_FILE = Number(args['statements-per-file'] ?? 1500);

function emit(stmt) {
  if (!currentBase) throw new Error('no open file');
  if (currentCount >= STATEMENTS_PER_FILE) rotate();
  files.get(currentFile).push(stmt);
  currentCount += 1;
}

function rotate() {
  const index = [...files.keys()].filter((k) => k.startsWith(`${currentBase}-`)).length + 1;
  currentFile = `${currentBase}-${String(index).padStart(3, '0')}.sql`;
  files.set(currentFile, []);
  currentCount = 0;
}

function openFile(name) {
  currentBase = name.replace(/\.sql$/, '');
  const existing = [...files.keys()].filter((k) => k.startsWith(`${currentBase}-`));
  if (existing.length === 0) {
    rotate();
    return;
  }
  currentFile = existing[existing.length - 1];
  currentCount = files.get(currentFile).length;
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const ms = (iso) => {
  const n = Date.parse(iso ?? '');
  return Number.isFinite(n) ? n : null;
};
const iso = (msValue) => (msValue === null ? null : new Date(msValue).toISOString());

// ---------------------------------------------------------------------------
//  Drives
// ---------------------------------------------------------------------------

function evenSample(points, max) {
  if (points.length <= max) return points;
  const out = [];
  const stride = (points.length - 1) / (max - 1);
  for (let i = 0; i < max; i++) out.push(points[Math.round(i * stride)]);
  return out;
}

function migrateDrives(rows) {
  openFile('drives.sql');
  let points = 0;

  for (const d of rows) {
    const startMs = ms(d.start_date);
    const endMs = ms(d.end_date);
    if (startMs === null) continue;

    const path = Array.isArray(d.path) ? d.path.filter((p) => num(p?.lat) !== null && num(p?.lng) !== null) : [];
    const kept = evenSample(path, MAX_PATH_POINTS);

    const durationS = num(d.duration) === null ? null : d.duration * 60;
    const distanceKm = num(d.distance);
    const avgSpeed =
      distanceKm !== null && durationS !== null && durationS > 0 ? distanceKm / (durationS / 3600) : null;
    const maxSpeed = kept.length ? Math.max(...kept.map((p) => num(p.speed) ?? 0)) : null;

    // Elevation gain/loss from the sampled path. Summing every step of the
    // original would be more accurate, but the sampled route is what the map
    // draws, so the number should describe that.
    let gain = 0;
    let loss = 0;
    for (let i = 1; i < kept.length; i++) {
      const a = num(kept[i - 1].elevation);
      const b = num(kept[i].elevation);
      if (a === null || b === null) continue;
      if (b > a) gain += b - a;
      else loss += a - b;
    }

    const first = kept[0];
    const last = kept[kept.length - 1];

    emit(
      `INSERT INTO drives (
         id, vehicle_id, start_ts, end_ts, start_ms, end_ms,
         distance_km, duration_s, start_soc, end_soc, energy_kwh, energy_source,
         efficiency_wh_km, avg_speed_kmh, max_speed_kmh, elevation_gain_m, elevation_loss_m,
         start_lat, start_lng, end_lat, end_lng, created_at
       ) VALUES (${[
         d.id,
         D1_VEHICLE_ID,
         iso(startMs),
         endMs === null ? null : iso(endMs),
         startMs,
         endMs,
         distanceKm,
         durationS,
         num(d.start_soc),
         num(d.end_soc),
         num(d.consumption),
         'migrated',
         num(d.efficiency),
         avgSpeed,
         maxSpeed,
         kept.length > 1 ? gain : null,
         kept.length > 1 ? loss : null,
         first ? num(first.lat) : null,
         first ? num(first.lng) : null,
         last ? num(last.lat) : null,
         last ? num(last.lng) : null,
         new Date().toISOString(),
       ]
         .map(sql)
         .join(',')})
       ON CONFLICT(id) DO NOTHING;`,
    );

    kept.forEach((p, seq) => {
      emit(
        `INSERT INTO drive_points (drive_id, seq, ts_ms, lat, lng, speed_kmh, soc, elevation_m, power_kw)
         VALUES (${[d.id, seq, num(p.ts) ?? startMs, num(p.lat), num(p.lng), num(p.speed), num(p.soc), num(p.elevation), null]
           .map(sql)
           .join(',')})
         ON CONFLICT(drive_id, seq) DO NOTHING;`,
      );
      points += 1;
    });
  }

  return { drives: rows.length, drivePoints: points };
}

// ---------------------------------------------------------------------------
//  Charges
// ---------------------------------------------------------------------------

function migrateCharges(rows) {
  openFile('charges.sql');
  let points = 0;

  for (const c of rows) {
    const startMs = ms(c.date);
    const endMs = ms(c.end_date);
    if (startMs === null) continue;

    const chart = Array.isArray(c.chart_data) ? c.chart_data : [];
    const durationS = num(c.duration) === null ? null : c.duration * 60;

    emit(
      `INSERT INTO charges (
         id, vehicle_id, start_ts, end_ts, start_ms, end_ms, start_soc, end_soc,
         location, lat, lng, added_kwh_battery, avg_power_kw, max_power_kw,
         duration_s, complete, created_at
       ) VALUES (${[
         c.id,
         D1_VEHICLE_ID,
         iso(startMs),
         endMs === null ? null : iso(endMs),
         startMs,
         endMs,
         num(c.start_soc),
         num(c.end_soc),
         c.location ?? null,
         num(c.latitude),
         num(c.longitude),
         num(c.added_kwh),
         num(c.avg_power),
         num(c.max_power),
         durationS,
         1,
         new Date().toISOString(),
       ]
         .map(sql)
         .join(',')})
       ON CONFLICT(id) DO NOTHING;`,
    );

    chart.forEach((p, seq) => {
      emit(
        `INSERT INTO charge_points (charge_id, seq, ts_ms, power_kw, grid_power_kw, soc, voltage_v, current_a, pilot_a, temp_battery)
         VALUES (${[c.id, seq, num(p.timestamp) ?? startMs, num(p.power), null, num(p.soc), null, null, null, null]
           .map(sql)
           .join(',')})
         ON CONFLICT(charge_id, seq) DO NOTHING;`,
      );
      points += 1;
    });
  }

  return { charges: rows.length, chargePoints: points };
}

// ---------------------------------------------------------------------------
//  Telemetry
// ---------------------------------------------------------------------------

const RAW_WINDOW_MS = RAW_SAMPLE_DAYS * 86_400_000;

function migrateTelemetry(rows) {
  openFile('telemetry_samples.sql');
  const buckets = new Map();
  const rawCutoff = Date.now() - RAW_WINDOW_MS;
  let rawSamples = 0;

  for (const r of rows) {
    const ts = num(r.timestamp);
    if (ts === null) continue;

    const raw = r.raw_metrics && typeof r.raw_metrics === 'object' ? r.raw_metrics : {};
    const powerKw = num(r.power);
    const charging = deriveCharging(r, raw, powerKw);

    const bucketMs = Math.floor(ts / 60000) * 60000;
    let b = buckets.get(bucketMs);
    if (!b) {
      b = {
        n: 0,
        soc: [], power: [], speed: [],
        tempBattery: [], tempAmbient: [], tempCabin: [], v12: [], chargePower: [],
        odometerMax: null, lat: null, lng: null,
      };
      buckets.set(bucketMs, b);
    }
    b.n += 1;
    const push = (key, v) => {
      if (v !== null) b[key].push(v);
    };
    push('soc', num(r.soc));
    push('power', powerKw);
    push('speed', num(r.speed));
    push('tempBattery', num(r.temp_battery));
    push('tempAmbient', num(r.temp_ambient));
    push('tempCabin', num(r.inside_temp));
    push('v12', num(r.voltage_12v));
    if (charging && powerKw !== null) b.chargePower.push(Math.abs(powerKw));

    const odo = num(r.odometer);
    if (odo !== null) b.odometerMax = b.odometerMax === null ? odo : Math.max(b.odometerMax, odo);
    const lat = num(r.latitude);
    const lng = num(r.longitude);
    if (lat !== null && lng !== null) {
      b.lat = lat;
      b.lng = lng;
    }

    if (ts >= rawCutoff) {
      emit(
        `INSERT INTO telemetry_samples (
           vehicle_id, ts_ms, day, poller_mode, car_awake, data_age_s, soc, soc_actual,
           power_kw, voltage_v, current_a, speed_kmh, odometer_km, range_est_km,
           temp_battery, temp_ambient, temp_cabin, charging, charge_power_kw, pilot_a,
           lat, lng, elevation_m, payload
         ) VALUES (${[
           D1_VEHICLE_ID,
           ts,
           new Date(ts).toISOString().slice(0, 10),
           parseNum(raw['xi3.s.pollermode']),
           raw['v.e.awake'] === 'yes' ? 1 : 0,
           parseNum(raw['xi3.s.age']) === null ? null : parseNum(raw['xi3.s.age']) * 60,
           num(r.soc),
           parseNum(raw['xi3.v.b.soc.actual']),
           powerKw,
           num(r.voltage),
           num(r.current),
           num(r.speed),
           num(r.odometer),
           num(r.range_est),
           num(r.temp_battery),
           num(r.temp_ambient),
           num(r.inside_temp),
           charging ? 1 : 0,
           charging && powerKw !== null ? Math.abs(powerKw) : null,
           num(r.charge_pilot_a),
           lat,
           lng,
           num(r.elevation),
           JSON.stringify(raw),
         ]
           .map(sql)
           .join(',')})
         ON CONFLICT(vehicle_id, ts_ms) DO NOTHING;`,
      );
      rawSamples += 1;
    }
  }

  openFile('telemetry_1m.sql');
  const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  const min = (a) => (a.length ? Math.min(...a) : null);
  const max = (a) => (a.length ? Math.max(...a) : null);

  for (const [bucketMs, b] of [...buckets].sort((x, y) => x[0] - y[0])) {
    emit(
      `INSERT INTO telemetry_1m (
         vehicle_id, bucket_ms, n, soc_avg, soc_min, soc_max, power_avg, power_min, power_max,
         speed_avg, speed_max, temp_battery_avg, temp_ambient_avg, temp_cabin_avg,
         voltage_12v_avg, charge_power_avg, odometer_max, lat, lng
       ) VALUES (${[
         D1_VEHICLE_ID,
         bucketMs,
         b.n,
         avg(b.soc), min(b.soc), max(b.soc),
         avg(b.power), min(b.power), max(b.power),
         avg(b.speed), max(b.speed),
         avg(b.tempBattery), avg(b.tempAmbient), avg(b.tempCabin),
         avg(b.v12), avg(b.chargePower),
         b.odometerMax, b.lat, b.lng,
       ]
         .map(sql)
         .join(',')})
       ON CONFLICT(vehicle_id, bucket_ms) DO NOTHING;`,
    );
  }

  return { telemetryRows: rows.length, minuteBuckets: buckets.size, rawSamples };
}

function parseNum(v) {
  if (v === undefined || v === null) return null;
  const m = /^[-+]?\d+(\.\d+)?/.exec(String(v).trim());
  return m ? Number(m[0]) : null;
}

/** Mirrors the Worker's rule: prefer the standard metrics, fall back to plug+pilot+power. */
function deriveCharging(row, raw, powerKw) {
  const std = raw['v.c.charging'];
  if (std === 'yes' || std === 'true') return true;
  const state = raw['v.c.state'];
  if (typeof state === 'string' && /charg/i.test(state) && !/not\s*charg/i.test(state)) return true;
  const plug = row.charge_plug_status;
  const plugConnected = typeof plug === 'string' ? /connect/i.test(plug) && !/not\s*connect/i.test(plug) : false;
  return plugConnected && (num(row.charge_pilot_a) ?? 0) > 0 && (powerKw ?? 0) < -0.1;
}

// ---------------------------------------------------------------------------
//  Main
// ---------------------------------------------------------------------------

async function main() {
  const report = {};

  process.stderr.write('fetching drives…\n');
  const drives = await fetchAll(
    'drives',
    'id,vehicle_id,start_date,end_date,distance,duration,start_soc,end_soc,consumption,efficiency,path',
    'start_date.asc',
  );
  report.drives = migrateDrives(drives.filter((d) => d.vehicle_id === SUPABASE_VEHICLE_ID));

  process.stderr.write('fetching charges…\n');
  const charges = await fetchAll(
    'charges',
    'id,vehicle_id,date,end_date,location,latitude,longitude,start_soc,end_soc,added_kwh,duration,avg_power,max_power,chart_data',
    'date.asc',
  );
  report.charges = migrateCharges(charges.filter((c) => c.vehicle_id === SUPABASE_VEHICLE_ID));

  if (!SKIP_TELEMETRY) {
    process.stderr.write('fetching telemetry…\n');
    const telemetry = await fetchAll(
      'telemetry',
      'vehicle_id,timestamp,soc,voltage,current,power,range_est,voltage_12v,charge_pilot_a,charge_plug_status,speed,odometer,inside_temp,temp_battery,temp_ambient,latitude,longitude,elevation,raw_metrics',
      'timestamp.asc',
    );
    report.telemetry = migrateTelemetry(telemetry.filter((t) => t.vehicle_id === SUPABASE_VEHICLE_ID));
  }

  const rowWrites =
    (report.drives?.drives ?? 0) +
    (report.drives?.drivePoints ?? 0) +
    (report.charges?.charges ?? 0) +
    (report.charges?.chargePoints ?? 0) +
    (report.telemetry?.minuteBuckets ?? 0) +
    (report.telemetry?.rawSamples ?? 0);

  report.totalRowWrites = rowWrites;

  console.log(JSON.stringify(report, null, 2));
  // Workers Free: 100,000 rows written per day, 5 GB storage, 500 MB per
  // database. Indexes add a row each when the indexed column is written, so
  // the real figure is slightly above the row count reported here.
  console.log(
    `\nD1 Workers Free allows 100,000 row writes/day; this migration writes ${rowWrites} rows` +
      ` (plus index rows).` +
      (rowWrites > 100_000 ? ' Split it across days or lower the caps.' : ''),
  );

  if (DRY_RUN) {
    console.log('\n--dry-run: no files written.');
    return;
  }

  await mkdir(OUT_DIR, { recursive: true });
  for (const [name, stmts] of files) {
    const path = join(OUT_DIR, name);
    await writeFile(path, stmts.join('\n') + '\n', 'utf8');
    console.log(`wrote ${path} (${stmts.length} statements)`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
