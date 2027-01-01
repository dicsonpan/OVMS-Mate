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
 *
 * Charging / lock / door decisions are NOT made here; they come from
 * `worker/status.ts`, the single source of truth shared by the REST API, the
 * WebSocket stream and the agent API.
 */

import type { IngestMetric, Snapshot } from './types';
import {
  deriveChargeSignals,
  metricBool,
  metricNum,
  metricStr,
  parseMetricValue,
  DOOR_METRICS,
  type DoorMap,
  type ParsedValue,
} from './status';

export type { ParsedValue } from './status';

/** Re-exported for callers that only need the primitive parser. */
export { parseMetricValue } from './status';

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
    if (['yes', 'true', 'on', 'connected', 'online', '1', 'closed'].includes(l)) return true;
    if (['no', 'false', 'off', 'not connected', 'offline', '0', 'open'].includes(l)) return false;
  }
  return null;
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
  const dataAgeS = ageMin === null ? null : Math.round(ageMin * 60);

  // `xi3.s.pollermode` is the honest liveness signal on this car. `v.c.charging`
  // / `v.c.state` are retained metrics that the i3 module does not clear (and
  // on firmware 3.3.006 are not even published), so using them here once kept
  // a phantom charge session open for six hours with the cable unplugged.
  const carAwake = bool(p['v.e.awake']) ?? false;
  const carOn = bool(p['v.e.on']) ?? false;
  const obdAlive = metricBool(merged, 'xi3.v.e.obdtraffic') ?? metricBool(merged, 'xi3.v.e.obdisalive');
  const v3Connected = bool(p['s.v3.connected']);
  const live =
    v3Connected !== false &&
    (pollerMode !== null ? pollerMode > 0 : obdAlive !== null ? obdAlive : carAwake || carOn);
  const charge = deriveChargeSignals(merged, live);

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

  const doors = {} as DoorMap;
  for (const key of Object.keys(DOOR_METRICS) as Array<keyof DoorMap>) {
    doors[key] = metricBool(raw, DOOR_METRICS[key]);
  }

  return {
    ts,
    pollerMode,
    carAwake,
    carOn,
    // `xi3.v.e.obdisalive` is what firmware 3.3.006 publishes; older builds
    // used `xi3.v.e.obdtraffic`. Accept both -- reading only the latter left
    // this column NULL on the live car.
    obdAlive,
    // xi3.s.age is published in minutes; we keep seconds internally.
    dataAgeS,
    v3Connected,

    soc: num(p['v.b.soc']),
    socActual: num(p['xi3.v.b.soc.actual']),
    rangeEstKm: metricNum(raw, 'xi3.v.b.range.bc') ?? num(p['v.b.range.est']),
    odometerKm: num(p['v.p.odometer']),
    speedKmh: num(p['v.p.speed']),
    powerKw: num(p['v.b.power']),
    voltageV: num(p['v.b.voltage']),
    currentA: num(p['v.b.current']),
    voltage12v: num(p['v.b.12v.voltage']),
    tempBattery: num(p['v.b.temp']),
    tempAmbient: num(p['v.e.temp']),
    tempCabin: num(p['v.e.cabintemp']),

    // Second-tier readings. All of these are *retained* metrics on the i3: they
    // keep their last value after the OBD gateway goes quiet, so a stored row
    // can be hours old. `pollerMode` / `dataAgeS` are the honesty signals, and
    // a chart that ignores them will happily draw a flat "live" line.
    consumptionWhKm: num(p['v.b.consumption']),
    tempMotor: num(p['v.m.temp']),
    tempCharger: num(p['v.c.temp']),
    tempInverter: num(p['v.i.temp']),
    soh: num(p['v.b.soh']),
    current12v: num(p['v.b.12v.current']),
    tripKm: num(p['v.p.trip']),
    tripConsumptionWhKm: num(p['xi3.v.p.tripconsumption']),
    energyUsedKwh: num(p['v.b.energy.used']),
    gpsSq: num(p['v.p.gpssq']),
    cabinIntake: metricStr(raw, 'v.e.cabinintake'),

    charging: charge.active,
    chargePowerKw: charge.chargePowerKw,
    chargePhase: charge.phase,
    chargePlugged: charge.plugged,
    pilotA: charge.pilotA,
    gridPowerKw: charge.gridPowerKw,
    locked: metricBool(raw, 'v.e.locked'),
    doors,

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
 * Why each group matters:
 *  * `v.p.gpslock` / `v.p.satcount` gate the position in `buildSnapshot`.
 *    Without them a newly acquired fix waits for the next scheduled update.
 *  * `v.e.locked` and `v.d.*` are the lock/door badges. Sleeping cars do not
 *    republish them, so a missed change is a missed badge.
 *  * the `xi3.v.c.*` family is the *only* trustworthy charging evidence on
 *    this firmware; the generic `v.c.charging` / `v.c.state` are retained.
 *  * `s.v3.connected` and `xi3.s.age` let freshness react immediately.
 */
export const IMMEDIATE_METRICS = [
  'v.p.speed',
  'v.b.power',
  'v.b.soc',
  'v.b.voltage',
  'v.b.current',
  'v.e.on',
  'v.e.awake',
  'v.e.locked',
  'v.e.gear',
  'v.c.charging',
  'v.c.state',
  'v.c.pilot',
  'v.c.time',
  's.v3.connected',
  'xi3.s.pollermode',
  'xi3.s.age',
  'xi3.v.e.obdisalive',
  'xi3.v.e.obdtraffic',
  'xi3.v.c.chargeplugstatus',
  'xi3.v.c.pilotsignal',
  'xi3.v.c.readytocharge',
  'xi3.v.c.chargecablecapacity',
  'xi3.v.c.current.phase1',
  'xi3.v.c.current.phase2',
  'xi3.v.c.current.phase3',
  'xi3.v.c.voltage.phase1',
  'xi3.v.c.voltage.phase2',
  'xi3.v.c.voltage.phase3',
  'xi3.v.c.current.dc',
  'xi3.v.c.voltage.dc',
  'xi3.v.c.dc.inprogress',
  'xi3.v.b.soc.actual',
  'v.d.*',
  'v.p.latitude',
  'v.p.longitude',
  'v.p.gpslock',
  'v.p.satcount',
  'v.p.location',
];
