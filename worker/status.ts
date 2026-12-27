/**
 * Vehicle status derivation -- the single source of truth for "what is the car
 * doing right now?".
 *
 * Why this exists
 * ---------------
 * The old code answered that question in the browser with a handful of guesses:
 * `chargePilotA > 0 && chargePlugStatus === 'Connected'`, `soc === 100`, and
 * `driveTime > 1 || speed > 0`. Those are wrong on a BMW i3 because the module
 * publishes *retained* metrics: OVMS only sends changed values and the i3
 * stops answering on OBD-II when locked, so a metric can be defined and hours
 * old at the same time.
 *
 * Measured on the live car (2026-12-27), with the cable unplugged and the car
 * asleep for 55 minutes:
 *
 *   xi3.s.pollermode              0        (asleep)
 *   xi3.s.age                     55Min
 *   xi3.v.c.chargeplugstatus      Not connected
 *   xi3.v.c.pilotsignal           0A
 *   xi3.v.c.readytocharge         no
 *   v.b.power                     0kW
 *   v.c.charging                 <never cleared on this firmware>
 *
 * while the stored snapshot still said `v.c.charging=yes`, `v.c.state=charging`
 * and `charging=1` for six straight hours. That stale flag had opened a
 * charge session that never closed. The generic `v.c.*` charging metrics are
 * simply not maintained by the i3 module -- on firmware 3.3.006 `metrics list`
 * shows them empty -- so only the `xi3.v.c.*` family and the poller mode can
 * be trusted.
 *
 * Rules applied here:
 *   1. `xi3.s.pollermode` (0=asleep, 1=awake, 2=ready/driving, 3=charging)
 *      is authoritative for freshness; `v3.connected` overrides everything.
 *   2. Charging requires *live* data plus physical evidence (grid/battery
 *      power, pilot signal, cable, DC contactor). `v.c.charging` is ignored.
 *   3. Locks and doors are tri-state (true / false / never published) and are
 *      labelled "last known" whenever the car is not answering.
 *   4. Everything derived here is also put on the WebSocket frame and the
 *      REST response, so the dashboard, the /api/v1 agent API and the trip
 *      state machine cannot disagree with each other.
 */

import type { Snapshot } from './types';

// ---------------------------------------------------------------------------
//  Raw metric parsing (small, dependency-free, shared with buildSnapshot)
// ---------------------------------------------------------------------------

const TRUE_WORDS = new Set(['yes', 'true', 'on', 'connected', 'online', '1', 'closed']);
const FALSE_WORDS = new Set(['no', 'false', 'off', 'not connected', 'offline', '0', 'open']);

export type ParsedValue = number | boolean | string | null;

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

export function metricNum(raw: Record<string, string>, key: string): number | null {
  const v = parseMetricValue(raw[key] ?? '');
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return null;
}

export function metricBool(raw: Record<string, string>, key: string): boolean | null {
  const v = parseMetricValue(raw[key] ?? '');
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') {
    const l = v.toLowerCase();
    if (TRUE_WORDS.has(l)) return true;
    if (FALSE_WORDS.has(l)) return false;
  }
  return null;
}

export function metricStr(raw: Record<string, string>, key: string): string | null {
  const v = parseMetricValue(raw[key] ?? '');
  return typeof v === 'string' ? v : null;
}

// ---------------------------------------------------------------------------
//  Types
// ---------------------------------------------------------------------------

export interface DoorMap {
  fl: boolean | null;
  fr: boolean | null;
  rl: boolean | null;
  rr: boolean | null;
  hood: boolean | null;
  trunk: boolean | null;
  chargePort: boolean | null;
}

export const DOOR_METRICS: Record<keyof DoorMap, string> = {
  fl: 'v.d.fl',
  fr: 'v.d.fr',
  rl: 'v.d.rl',
  rr: 'v.d.rr',
  hood: 'v.d.hood',
  trunk: 'v.d.trunk',
  chargePort: 'v.d.cp',
};

export const DOOR_LABELS: Record<keyof DoorMap, string> = {
  fl: 'Door FL',
  fr: 'Door FR',
  rl: 'Door RL',
  rr: 'Door RR',
  hood: 'Hood',
  trunk: 'Trunk',
  chargePort: 'Charge Port',
};

/** Never treat "no cable" as "actively charging" just because a flag stuck. */
export type ChargePhase = 'charging' | 'connected' | 'charged' | 'disconnected' | 'unknown';

export interface ChargeSignals {
  phase: ChargePhase;
  /** Energy is flowing right now. Always false when the car is not live. */
  active: boolean;
  plugged: boolean | null;
  pilotA: number | null;
  cableCapacityA: number | null;
  readyToCharge: boolean | null;
  acCurrentA: number | null;
  gridPowerKw: number | null;
  batteryPowerKw: number | null;
  /** Best estimate of what the charger is drawing / delivering, in kW. */
  chargePowerKw: number | null;
  dc: boolean;
  /** Which metrics actually decided the verdict; useful for debugging/agents. */
  evidence: string[];
}

export interface FreshnessInfo {
  live: boolean;
  reason: string;
  ageSeconds: number | null;
  gpsFix: boolean;
  satCount: number | null;
}

export type VehicleActivity =
  | 'driving'
  | 'charging'
  | 'connected'
  | 'parked'
  | 'asleep'
  | 'offline';

export interface VehicleStatus {
  ts: number;
  /** Verified user id of the raw metrics: live | last-known | unknown. */
  confidence: 'live' | 'last-known' | 'unknown';
  freshness: FreshnessInfo;
  activity: VehicleActivity;
  /** How long the car has been in that activity, when the module says. */
  stateDurationS: number | null;
  pollerMode: number | null;
  carAwake: boolean;
  carOn: boolean;
  obdAlive: boolean | null;
  v3Connected: boolean | null;
  locked: boolean | null;
  doors: DoorMap;
  /** Names of the doors currently reporting open. */
  openDoors: string[];
  anyOpen: boolean;
  /** True when lock/door readings are retained values from before sleep. */
  bodyStale: boolean;
  charging: ChargeSignals;
  /** Raw values behind the verdict, so an agent can inspect them. */
  signals: Record<string, string | number | boolean | null>;
}

// ---------------------------------------------------------------------------
//  Charging
// ---------------------------------------------------------------------------

/**
 * The i3-specific charging decision.
 *
 * `xi3.v.c.chargeplugstatus` is the only cable signal that actually changes on
 * this car. `v.c.charging` / `v.c.state` are retained (and were observed stuck
 * at "yes"/"charging" for six hours with the cable out), so they are
 * deliberately ignored. `v.c.pilot` and `v.d.cp` are weaker fallbacks.
 */
export function deriveChargeSignals(raw: Record<string, string>, live: boolean): ChargeSignals {
  const pollerMode = metricNum(raw, 'xi3.s.pollermode');
  const plugStatus = metricStr(raw, 'xi3.v.c.chargeplugstatus');
  const pilotA = metricNum(raw, 'xi3.v.c.pilotsignal');
  const pilotPresent = metricBool(raw, 'v.c.pilot');
  const portOpen = metricBool(raw, 'v.d.cp');
  const ready = metricBool(raw, 'xi3.v.c.readytocharge');
  const cableCapacityA = metricNum(raw, 'xi3.v.c.chargecablecapacity');
  const batteryPowerKw = metricNum(raw, 'v.b.power');
  const soc = metricNum(raw, 'v.b.soc');
  const socActual = metricNum(raw, 'xi3.v.b.soc.actual');
  const socHighLimit = metricNum(raw, 'xi3.v.b.soc.actual.highlimit');
  const dcInProgress = metricBool(raw, 'xi3.v.c.dc.inprogress');
  const dcContactors = metricStr(raw, 'xi3.v.c.dc.contactorstatus');
  const speedKmh = metricNum(raw, 'v.p.speed');
  const carOn = metricBool(raw, 'v.e.on');

  let acCurrentA: number | null = null;
  let gridPowerKw: number | null = null;
  let phaseCount = 0;
  for (const phase of [1, 2, 3]) {
    const i = metricNum(raw, `xi3.v.c.current.phase${phase}`);
    const v = metricNum(raw, `xi3.v.c.voltage.phase${phase}`);
    if (i === null || v === null) continue;
    phaseCount += 1;
    acCurrentA = (acCurrentA ?? 0) + i;
    gridPowerKw = (gridPowerKw ?? 0) + (i * v) / 1000;
  }
  const dcCurrentA = metricNum(raw, 'xi3.v.c.current.dc');
  const dcVoltage = metricNum(raw, 'xi3.v.c.voltage.dc');
  const dcPowerKw =
    dcCurrentA !== null && dcVoltage !== null ? (dcCurrentA * dcVoltage) / 1000 : null;
  const dc = dcInProgress === true || (dcContactors !== null && /closed/i.test(dcContactors));

  const plugged =
    plugStatus !== null
      ? /connect/i.test(plugStatus) && !/not\s*connect/i.test(plugStatus)
      : pilotPresent !== null
        ? pilotPresent
        : portOpen !== null
          ? portOpen
          : null;

  const evidence: string[] = [];
  const add = (name: string, value: string | number | boolean | null) => {
    if (value !== null) evidence.push(`${name}=${value}`);
  };
  add('xi3.s.pollermode', pollerMode);
  add('xi3.v.c.chargeplugstatus', plugStatus);
  add('xi3.v.c.pilotsignal', pilotA);
  add('xi3.v.c.readytocharge', ready);
  add('v.b.power', batteryPowerKw);
  add('v.p.speed', speedKmh);
  add('v.e.on', carOn);
  add('gridPowerKw', gridPowerKw === null ? null : Number(gridPowerKw.toFixed(3)));

  // Physical evidence that energy is moving. On this car `v.b.power` goes
  // negative while charging and the three AC phase metrics give grid power.
  const batteryCharging = batteryPowerKw !== null && batteryPowerKw < -0.1;
  // The three AC phase metrics are retained too: on the live car they still
  // reported 15.8A / 228.5V (3.6 kW) long after the cable was removed. Only
  // believe them while the EVSE is advertising a pilot current.
  const gridCharging = gridPowerKw !== null && gridPowerKw > 0.1 && (pilotA ?? 0) > 0;
  const dcCharging = dcPowerKw !== null && dcPowerKw > 0.1;
  const energyFlowing = batteryCharging || gridCharging || dcCharging;

  // A cable + pilot + poller mode 3 is a charge even before the first power
  // sample arrives (the module publishes power on the next tick).
  const chargingIntent =
    (pollerMode === 3 && plugged !== false) ||
    (plugged === true && (pilotA ?? 0) > 0 && ready === true) ||
    (dcInProgress === true && plugged !== false);

  // Regenerative braking also makes `v.b.power` negative, and an i3 cannot
  // charge while the ignition is on. Without this guard a downhill stretch
  // would be reported as a charging session.
  const driving = (speedKmh ?? 0) > 0.5 || carOn === true;
  const active = live && !driving && (energyFlowing || chargingIntent) && plugged !== false;

  let phase: ChargePhase;
  if (active) phase = 'charging';
  else if (plugged === true) {
    const full = soc !== null && soc >= 99.5;
    const actualFull =
      socActual !== null && socHighLimit !== null && socActual >= socHighLimit - 0.5;
    phase = full || actualFull ? 'charged' : 'connected';
  } else if (plugged === false) phase = 'disconnected';
  else phase = 'unknown';

  // Prefer the grid side when available: it is what the electricity bill
  // measures. Battery-side power otherwise, then the DC charger input.
  const chargePowerKw = active
    ? gridCharging
      ? gridPowerKw
      : dcCharging
        ? dcPowerKw
        : batteryCharging
          ? Math.abs(batteryPowerKw as number)
          : null
    : null;

  return {
    phase,
    active,
    plugged,
    pilotA,
    cableCapacityA,
    readyToCharge: ready,
    acCurrentA: phaseCount > 0 ? acCurrentA : null,
    gridPowerKw,
    batteryPowerKw,
    chargePowerKw,
    dc,
    evidence,
  };
}

// ---------------------------------------------------------------------------
//  Full status
// ---------------------------------------------------------------------------

export function deriveStatus(
  s: Snapshot,
  freshness: FreshnessInfo,
  nowMs = Date.now(),
): VehicleStatus {
  const raw = s.raw;
  const live = freshness.live;
  const charge = deriveChargeSignals(raw, live);

  const locked = metricBool(raw, 'v.e.locked');
  const doors: DoorMap = {
    fl: metricBool(raw, DOOR_METRICS.fl),
    fr: metricBool(raw, DOOR_METRICS.fr),
    rl: metricBool(raw, DOOR_METRICS.rl),
    rr: metricBool(raw, DOOR_METRICS.rr),
    hood: metricBool(raw, DOOR_METRICS.hood),
    trunk: metricBool(raw, DOOR_METRICS.trunk),
    chargePort: metricBool(raw, DOOR_METRICS.chargePort),
  };
  const openDoors = (Object.keys(doors) as Array<keyof DoorMap>).filter(
    (k) => doors[k] === true,
  );
  const bodyKnown = locked !== null || (Object.keys(doors) as Array<keyof DoorMap>).some(
    (k) => doors[k] !== null,
  );
  const confidence: VehicleStatus['confidence'] = live ? 'live' : bodyKnown ? 'last-known' : 'unknown';

  const speed = s.speedKmh ?? 0;
  const driveTimeS = metricNum(raw, 'v.e.drivetime');
  const parkTimeS = metricNum(raw, 'v.e.parktime');
  const chargeTimeS = metricNum(raw, 'v.c.time');
  const gear = metricStr(raw, 'v.e.gear');

  let activity: VehicleActivity;
  let stateDurationS: number | null;
  if (s.v3Connected === false) {
    activity = 'offline';
    stateDurationS = null;
  } else if (!live) {
    activity = s.pollerMode === 0 ? 'asleep' : 'offline';
    stateDurationS = freshness.ageSeconds;
  } else if (charge.active) {
    activity = 'charging';
    stateDurationS = chargeTimeS && chargeTimeS > 0 ? chargeTimeS : null;
  } else if (speed > 0.5 || (s.carOn && (driveTimeS ?? 0) > 1)) {
    activity = 'driving';
    stateDurationS = driveTimeS;
  } else if (charge.phase === 'connected' || charge.phase === 'charged') {
    activity = 'connected';
    stateDurationS = null;
  } else {
    activity = 'parked';
    stateDurationS = parkTimeS;
  }

  const signals: VehicleStatus['signals'] = {};
  for (const key of [
    'xi3.s.pollermode', 'xi3.s.age', 'xi3.v.e.obdtraffic', 'xi3.v.e.obdisalive',
    's.v3.connected', 'v.e.locked', 'v.e.awake', 'v.e.on', 'v.e.gear',
    'v.e.parktime', 'v.e.drivetime', 'v.d.fl', 'v.d.fr', 'v.d.rl', 'v.d.rr',
    'v.d.hood', 'v.d.trunk', 'v.d.cp', 'v.c.charging', 'v.c.state', 'v.c.pilot',
    'xi3.v.c.chargeplugstatus', 'xi3.v.c.pilotsignal', 'xi3.v.c.readytocharge',
    'xi3.v.c.chargecablecapacity', 'xi3.v.c.current.phase1',
    'xi3.v.c.current.phase2', 'xi3.v.c.current.phase3',
    'xi3.v.c.voltage.phase1', 'xi3.v.c.voltage.phase2', 'xi3.v.c.voltage.phase3',
    'xi3.v.c.dc.inprogress', 'xi3.v.c.current.dc', 'v.b.power', 'v.b.soc',
    'xi3.v.b.soc.actual', 'v.p.gpslock', 'v.p.satcount', 'v.p.location',
  ]) {
    signals[key] = raw[key] ?? null;
  }
  signals['freshness'] = freshness.reason;
  signals['dataAgeSeconds'] = freshness.ageSeconds;
  signals['ts'] = s.ts;
  signals['now'] = nowMs;
  signals['gear'] = gear;

  return {
    ts: s.ts,
    confidence,
    freshness,
    activity,
    stateDurationS,
    pollerMode: s.pollerMode,
    carAwake: s.carAwake,
    carOn: s.carOn,
    obdAlive: s.obdAlive,
    v3Connected: s.v3Connected,
    locked,
    doors,
    openDoors,
    anyOpen: openDoors.length > 0,
    bodyStale: !live,
    charging: charge,
    signals,
  };
}
