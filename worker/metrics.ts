/**
 * Turning raw OVMS MQTT metric strings into a typed snapshot.
 *
 * OVMS publishes every metric as a human-readable string with its unit
 * attached ("96.30%", "0kW", "57913.1km", "yes", "5Min"). We parse the leading
 * number out of those and keep the original strings in `raw` so nothing is
 * lost and so the UI can show units.
 *
 * IMPORTANT -- freshness. On a BMW i3 the OBD-II gateway shuts down a few
 * seconds after the car is locked, and the OVMS i3 module then stops polling
 * entirely (POLLSTATE_SHUTDOWN). Metrics therefore stay *defined* but become
 * stale. We never present those as live: every snapshot carries pollerMode,
 * carAwake and dataAgeS, and the UI is expected to render them.
 */

import type { IngestMetric, Snapshot } from './types';

const TRUE_WORDS = new Set(['yes', 'true', 'on', 'connected', 'online', '1']);
const FALSE_WORDS = new Set(['no', 'false', 'off', 'not connected', 'offline', '0']);

export type ParsedValue = number | boolean | string | null;

/**
 * Parses one OVMS metric value.
 *   "96.30%"      -> 96.3
 *   "-7.2kW"      -> -7.2
 *   "yes"         -> true
 *   "Not connected" -> "Not connected"
 *   "Type 2"      -> "Type 2"   (leading-number extraction must not eat this)
 */
export function parseMetricValue(raw: string): ParsedValue {
  const s = raw.trim();
  if (s === '') return null;
  const lower = s.toLowerCase();
  if (TRUE_WORDS.has(lower)) return true;
  if (FALSE_WORDS.has(lower)) return false;

  // Only treat it as a number when the string *starts* with a number, so
  // values like "Type 2" or "0,1,2,3" stay strings.
  const m = /^[-+]?\d+(\.\d+)?([eE][-+]?\d+)?/.exec(s);
  if (!m) return s;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : s;
}

function num(v: ParsedValue | undefined): number | null {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return null;
}

function bool(v: ParsedValue | undefined): boolean | null {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') {
    const l = v.toLowerCase();
    if (TRUE_WORDS.has(l)) return true;
    if (FALSE_WORDS.has(l)) return false;
  }
  return null;
}

function str(v: ParsedValue | undefined): string | null {
  return typeof v === 'string' ? v : null;
}

/**
 * Builds a typed snapshot from a batch of metrics.
 *
 * `prev` is the previous snapshot's raw map; anything not present in this
 * batch is carried over, because OVMS only publishes *modified* metrics (plus
 * a full refresh every `updatetime.sendall` seconds).
 */
export function buildSnapshot(
  metrics: IngestMetric[],
  ts: number,
  prevRaw: Record<string, string> = {},
): Snapshot {
  const merged: Record<string, string> = { ...prevRaw };
  for (const m of metrics) {
    if (!m || typeof m.n !== 'string') continue;
    // Guard against a malformed or hostile topic segment.
    if (m.n.length > 128 || !/^[A-Za-z0-9._-]+$/.test(m.n)) continue;
    if (typeof m.v !== 'string' || m.v.length > 512) continue;
    merged[m.n] = m.v;
  }

  const p: Record<string, ParsedValue> = {};
  for (const k of Object.keys(merged)) p[k] = parseMetricValue(merged[k]);

  const pollerMode = num(p['xi3.s.pollermode']);
  const ageMin = num(p['xi3.s.age']);

  // The i3 module sets v.c.state / v.c.charging; fall back to the plug + pilot
  // + power combination when the standard metrics are not published.
  const stdCharging = bool(p['v.c.charging']);
  const stateStr = str(p['v.c.state']);
  const plugConnected = (() => {
    const v = str(p['xi3.v.c.chargeplugstatus']);
    if (v) return /connect/i.test(v) && !/not\s*connect/i.test(v);
    const b = bool(p['v.c.chargeplugstatus']);
    return b;
  })();
  const pilotA = num(p['xi3.v.c.pilotsignal']);
  const powerKw = num(p['v.b.power']);
  const charging =
    stdCharging === true ||
    (stateStr !== null && /charg/i.test(stateStr) && !/not\s*charg/i.test(stateStr)) ||
    (plugConnected === true && (pilotA ?? 0) > 0 && (powerKw ?? 0) < -0.1);

  // GPS.
  //
  // `v.p.gpslock` is the only honest signal for whether a position exists. The
  // latitude/longitude metrics are *not*: the module leaves its last value in
  // place after the receiver loses lock, and because OVMS only publishes
  // changed metrics, a carried-forward coordinate would otherwise be
  // rebroadcast indefinitely and drawn as the car's current location.
  //
  // An absent `v.p.gpslock` is treated as "no fix" rather than "unknown",
  // because the module omits the metric entirely when it cannot see any
  // satellites -- measured on this car: `location status` reports
  // "0.000000,0.000000 (without GPS lock)" while `v.p.latitude` still holds a
  // plausible-looking value.
  const gpsLock = bool(p['v.p.gpslock']);
  const hasFix = gpsLock === true;
  const satCount = num(p['v.p.satcount']);

  const raw: Record<string, string> = { ...merged };
  if (!hasFix) {
    // Drop the stale coordinates rather than letting them ride along in `raw`,
    // which the UI reads directly. Otherwise the map would still pin a
    // position the module cannot actually see.
    delete raw['v.p.latitude'];
    delete raw['v.p.longitude'];
    delete raw['v.p.altitude'];
    delete raw['v.p.location'];
    delete raw['v.p.gpsspeed'];
    delete raw['v.p.direction'];
  }

  return {
    ts,
    pollerMode,
    carAwake: bool(p['v.e.awake']) ?? false,
    carOn: bool(p['v.e.on']) ?? false,
    obdAlive: bool(p['xi3.v.e.obdtraffic']),
    // xi3.s.age is published in minutes; we keep seconds internally.
    dataAgeS: ageMin === null ? null : Math.round(ageMin * 60),
    v3Connected: bool(p['s.v3.connected']),

    soc: num(p['v.b.soc']),
    socActual: num(p['xi3.v.b.soc.actual']),
    rangeEstKm: num(p['xi3.v.b.range.bc']) ?? num(p['v.b.range.est']),
    odometerKm: num(p['v.p.odometer']),
    speedKmh: num(p['v.p.speed']),
    powerKw,
    voltageV: num(p['v.b.voltage']),
    currentA: num(p['v.b.current']),
    voltage12v: num(p['v.b.12v.voltage']),
    tempBattery: num(p['v.b.temp']),
    tempAmbient: num(p['v.e.temp']),
    tempCabin: num(p['v.e.cabintemp']),

    charging,
    chargePowerKw: charging ? (powerKw === null ? null : Math.abs(powerKw)) : null,

    gpsLock,
    satCount,
    lat: hasFix ? num(p['v.p.latitude']) : null,
    lng: hasFix ? num(p['v.p.longitude']) : null,
    elevationM: hasFix ? num(p['v.p.altitude']) : null,
    raw,
  };
}

/**
 * True when the car is actually talking to the module right now.
 *
 * `xi3.s.pollermode` is authoritative and documented by the i3 module:
 *   0 = car asleep, no OBD-II traffic
 *   1 = OBD-II awake, traffic seen
 *   2 = ready to drive or driving
 *   3 = charging
 * so anything above 0 means we are receiving fresh car data.
 *
 * `obdAlive` is only a fallback. It comes from a retained metric, so it can
 * still read "yes" long after the gateway went quiet -- which is exactly why
 * it must not be allowed to override the poller state.
 */
export function isLive(s: Snapshot): boolean {
  if (s.pollerMode !== null) return s.pollerMode > 0;
  if (s.obdAlive !== null) return s.obdAlive;
  return s.carAwake || s.carOn;
}

/**
 * Human-readable freshness for the UI.
 *
 * `ageSeconds` is deliberately null when the car is not live. `xi3.s.age` is a
 * retained metric: the module publishes "0Min" and then stops updating it, so
 * a snapshot taken an hour after the car fell asleep still reports an age of
 * zero. Reporting that as "0 seconds ago" would be a lie precisely when the
 * number matters most, so an unknown age is reported as unknown.
 */
export function freshness(s: Snapshot, nowMs = Date.now()): {
  live: boolean;
  reason: string;
  ageSeconds: number | null;
  /** True only when the module reports a GNSS fix. */
  gpsFix: boolean;
  /** Satellites in view when the module reports it, else null. */
  satCount: number | null;
} {
  const gpsFix = s.gpsLock === true;
  const satCount = s.satCount ?? null;

  if (s.v3Connected === false) {
    return { live: false, reason: '模块未连接服务器', ageSeconds: null, gpsFix, satCount };
  }

  if (isLive(s)) {
    const ageSeconds =
      s.dataAgeS !== null
        ? s.dataAgeS
        : Math.max(0, Math.round((nowMs - s.ts) / 1000));
    return { live: true, reason: '车辆在线', ageSeconds, gpsFix, satCount };
  }

  if (s.pollerMode === 0) {
    return { live: false, reason: '车辆已休眠，OBD 无数据', ageSeconds: null, gpsFix, satCount };
  }
  return { live: false, reason: '车辆无响应', ageSeconds: null, gpsFix, satCount };
}

/**
 * The subset of metrics that should be pushed immediately by the module
 * (`server.v3 metrics.immediately`). Kept here so the onboarding instructions
 * and the code agree.
 *
 * `v.p.gpslock` and `v.p.satcount` matter here for a reason that is easy to
 * miss: the position gate in `buildSnapshot` depends on them. Without
 * `v.p.gpslock` in this list, a module that has just acquired a fix publishes
 * its coordinates on the next scheduled update rather than at once, and one
 * that has just lost the fix keeps the old coordinates in our merged metric
 * map until something else flushes it.
 */
export const IMMEDIATE_METRICS = [
  'v.p.speed',
  'v.b.power',
  'v.b.soc',
  'v.e.on',
  'v.e.awake',
  'v.e.locked',
  'v.c.charging',
  'v.c.state',
  'xi3.s.pollermode',
  'xi3.v.c.chargeplugstatus',
  'xi3.v.c.pilotsignal',
  'v.d.*',
  'v.p.latitude',
  'v.p.longitude',
  'v.p.gpslock',
  'v.p.satcount',
];
