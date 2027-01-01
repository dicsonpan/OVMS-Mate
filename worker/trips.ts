/**
 * Drive and charging session state machine.
 *
 * This replaces the logic that used to live in `backend/ovms-logger.js`. The
 * bugs it fixes:
 *
 *  1. The old logger used a 15 minute "cooldown" before closing a drive, and
 *     while a drive was open `processChargeLogic()` returned early. Plugging in
 *     right after arriving therefore silently dropped the charging session and
 *     lost its start SoC.
 *  2. Drive energy was derived from `soc_delta * nominal_capacity`, which is
 *     wrong when the pack capacity has degraded. We integrate `v.b.power` and
 *     fall back to the SoC delta only when we have to, recording which source
 *     was used.
 *  3. Charge start/stop keyed off `pilot` / `plugstatus`, both of which go
 *     stale when the i3 falls asleep mid-charge, so sessions were cut short.
 *     Transitions are now only made on *live* samples; stale samples hold the
 *     current state and are recorded as a gap.
 *  4. The old code read `currentState.odometer` / `currentState.soc` at
 *     finalisation time, i.e. up to 15 minutes after the drive actually ended.
 */

import { isLive } from './metrics';
import type { Snapshot } from './types';

export const DRIVE_END_IDLE_MS = 90_000; // car off + stationary this long => drive over
export const DRIVE_STALE_ABORT_MS = 30 * 60_000; // no live data for this long => close out
export const CHARGE_END_GRACE_MS = 5 * 60_000; // tolerate brief charge interruptions
export const CHARGE_STALE_ABORT_MS = 6 * 60 * 60_000; // give up after this long without data
export const MIN_DRIVE_DISTANCE_KM = 0.2;
export const MIN_CHARGE_DURATION_S = 60;
export const POINT_MIN_INTERVAL_MS = 5_000;
export const POINT_MIN_DISTANCE_M = 10;
export const CHARGE_POINT_INTERVAL_MS = 60_000;

export interface ActiveDrive {
  id: string;
  startMs: number;
  startOdo: number | null;
  startSoc: number | null;
  lastMovingMs: number;
  lastLiveMs: number;
  energyKwh: number;
  regenKwh: number;
  maxSpeed: number;
  elevGain: number;
  elevLoss: number;
  lastElev: number | null;
  tempSum: number;
  tempN: number;
  startLat: number | null;
  startLng: number | null;
  endLat: number | null;
  endLng: number | null;
  startLocation: string | null;
  endLocation: string | null;
  lastPointMs: number;
  lastLat: number | null;
  lastLng: number | null;
  pointCount: number;
}

export interface ActiveCharge {
  id: string;
  startMs: number;
  startSoc: number | null;
  startOdo: number | null;
  lat: number | null;
  lng: number | null;
  location: string | null;
  energyBatteryKwh: number;
  energyGridKwh: number;
  maxPower: number;
  powerSum: number;
  powerN: number;
  maxPilotA: number;
  cableCapacityA: number | null;
  lastLiveMs: number;
  lastNotChargingMs: number | null;
  lastPointMs: number;
  pointCount: number;
  interruptionReasons: number | null;
  errorCodes: number | null;
  deratingReasons: number | null;
}

export interface TripState {
  phase: 'idle' | 'driving' | 'charging';
  drive: ActiveDrive | null;
  charge: ActiveCharge | null;
  lastLiveMs: number | null;
  lastSeq: number;
  packCapacityKwh: number | null;
}

/**
 * Running accumulator for one minute of telemetry. Held in the Durable Object
 * and flushed to `telemetry_1m` when the minute rolls over, so we do not do a
 * read-modify-write per sample.
 */
export interface MinuteBucket {
  bucketMs: number;
  n: number;
  socSum: number; socN: number; socMin: number | null; socMax: number | null;
  powerSum: number; powerN: number; powerMin: number | null; powerMax: number | null;
  speedSum: number; speedN: number; speedMax: number | null;
  tempBatterySum: number; tempBatteryN: number;
  tempAmbientSum: number; tempAmbientN: number;
  tempCabinSum: number; tempCabinN: number;
  v12Sum: number; v12N: number;
  chargePowerSum: number; chargePowerN: number;
  odometerMax: number | null;
  lat: number | null;
  lng: number | null;
  // --- second-tier readings (migration 0004) --------------------------------
  /** Only accumulated while the car is live: parked it reads 0, which would
   *  drag the average to zero and say nothing about consumption. */
  consumptionSum: number; consumptionN: number;
  tempMotorSum: number; tempMotorN: number;
  tempChargerSum: number; tempChargerN: number;
  tempInverterSum: number; tempInverterN: number;
  sohSum: number; sohN: number;
  current12vSum: number; current12vN: number;
  tripConsumptionSum: number; tripConsumptionN: number;
  gpsSqSum: number; gpsSqN: number;
  satCountSum: number; satCountN: number;
  elevationSum: number; elevationN: number;
  /** Monotonic trip counters: `max` within the minute, not an average. */
  tripMax: number | null;
  energyUsedMax: number | null;
  /** Last non-empty string seen in the minute; cannot be averaged. */
  cabinIntake: string | null;
}

export function emptyTripState(): TripState {
  return {
    phase: 'idle',
    drive: null,
    charge: null,
    lastLiveMs: null,
    lastSeq: -1,
    packCapacityKwh: null,
  };
}

export interface DrivePoint {
  tsMs: number;
  lat: number | null;
  lng: number | null;
  speedKmh: number | null;
  soc: number | null;
  elevationM: number | null;
  powerKw: number | null;
}

export interface ChargePoint {
  tsMs: number;
  powerKw: number | null;
  gridPowerKw: number | null;
  soc: number | null;
  voltageV: number | null;
  currentA: number | null;
  pilotA: number | null;
  tempBattery: number | null;
}

export interface StepResult {
  state: TripState;
  /** drive/charge rows to insert */
  finishedDrive: (ActiveDrive & { endMs: number; endOdo: number | null; endSoc: number | null }) | null;
  finishedCharge: (ActiveCharge & { endMs: number; endSoc: number | null; endOdo: number | null }) | null;
  /** new drive created this step (so the DO can pre-create the row) */
  startedDrive: ActiveDrive | null;
  startedCharge: ActiveCharge | null;
  drivePoint: DrivePoint | null;
  chargePoint: ChargePoint | null;
}

function newId(): string {
  return crypto.randomUUID();
}

function haversineM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6_371_000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/** Grid-side power from the i3's per-phase AC readings, in kW. */
export function gridPowerKw(raw: Record<string, string>): number | null {
  let total = 0;
  let seen = false;
  for (const phase of [1, 2, 3]) {
    const i = parseFloat(raw[`xi3.v.c.current.phase${phase}`] ?? '');
    const v = parseFloat(raw[`xi3.v.c.voltage.phase${phase}`] ?? '');
    if (Number.isFinite(i) && Number.isFinite(v)) {
      total += i * v;
      seen = true;
    }
  }
  return seen ? total / 1000 : null;
}

/**
 * Advances the state machine by one sample.
 *
 * `dtMs` is the wall-clock gap since the previous sample for this vehicle; it
 * is what makes power integration correct even though the module only reports
 * changed metrics.
 */
export function step(state: TripState, snap: Snapshot, dtMs: number): StepResult {
  const s: TripState = {
    ...state,
    drive: state.drive ? { ...state.drive } : null,
    charge: state.charge ? { ...state.charge } : null,
  };
  const out: StepResult = {
    state: s,
    finishedDrive: null,
    finishedCharge: null,
    startedDrive: null,
    startedCharge: null,
    drivePoint: null,
    chargePoint: null,
  };

  const live = isLive(snap);
  const now = snap.ts;
  const dtH = Math.max(0, Math.min(dtMs, 60_000)) / 3_600_000; // clamp to 60s
  if (live) s.lastLiveMs = now;

  // Learn the real pack capacity when the module reports it.
  const cac = parseFloat(snap.raw['v.b.cac'] ?? '');
  if (Number.isFinite(cac) && cac > 20) {
    // i3 pack nominal voltage ~360 V
    s.packCapacityKwh = (cac * 360) / 1000;
  }

  const speed = snap.speedKmh ?? 0;
  const moving = speed > 0.5;
  const power = snap.powerKw;

  // -------------------------------------------------------------------------
  //  1. Close a drive that has finished
  // -------------------------------------------------------------------------
  if (s.phase === 'driving' && s.drive) {
    const d = s.drive;
    if (moving) d.lastMovingMs = now;

    const carOff = !snap.carOn && !moving;
    const idleLongEnough = carOff && now - d.lastMovingMs >= DRIVE_END_IDLE_MS;
    const staleTooLong = !live && s.lastLiveMs !== null && now - s.lastLiveMs >= DRIVE_STALE_ABORT_MS;
    // Plugging in ends the drive immediately: this is the case the old logger
    // got wrong by waiting out its 15 minute cooldown.
    const pluggedIn = snap.charging && !moving;

    if (idleLongEnough || staleTooLong || pluggedIn) {
      const endMs = pluggedIn ? d.lastMovingMs : idleLongEnough ? d.lastMovingMs : now;
      out.finishedDrive = {
        ...d,
        endMs,
        endOdo: snap.odometerKm,
        endSoc: snap.soc,
      };
      s.drive = null;
      s.phase = 'idle';
    }
  }

  // -------------------------------------------------------------------------
  //  2. Close a charging session that has finished
  // -------------------------------------------------------------------------
  if (s.phase === 'charging' && s.charge) {
    const c = s.charge;
    if (live) {
      if (snap.charging) {
        c.lastNotChargingMs = null;
      } else if (c.lastNotChargingMs === null) {
        c.lastNotChargingMs = now;
      }
      // Only trust a "stopped" reading; the car going to sleep is not a stop.
      if (c.lastNotChargingMs !== null && now - c.lastNotChargingMs >= CHARGE_END_GRACE_MS) {
        out.finishedCharge = { ...c, endMs: c.lastNotChargingMs, endSoc: snap.soc, endOdo: snap.odometerKm };
        s.charge = null;
        s.phase = 'idle';
      } else if (snap.carOn && moving) {
        // Drove away while still plugged in.
        out.finishedCharge = { ...c, endMs: now, endSoc: snap.soc, endOdo: snap.odometerKm };
        s.charge = null;
        s.phase = 'idle';
      }
    } else if (s.lastLiveMs !== null && now - s.lastLiveMs >= CHARGE_STALE_ABORT_MS) {
      out.finishedCharge = { ...c, endMs: s.lastLiveMs, endSoc: snap.soc, endOdo: snap.odometerKm };
      s.charge = null;
      s.phase = 'idle';
    }
  }

  // -------------------------------------------------------------------------
  //  3. Open a new session
  // -------------------------------------------------------------------------
  if (s.phase === 'idle' && live) {
    if (snap.charging && !moving && !snap.carOn) {
      s.charge = {
        id: newId(),
        startMs: now,
        startSoc: snap.soc,
        startOdo: snap.odometerKm,
        lat: snap.lat,
        lng: snap.lng,
        location: snap.raw['v.p.location'] ?? null,
        energyBatteryKwh: 0,
        energyGridKwh: 0,
        maxPower: 0,
        powerSum: 0,
        powerN: 0,
        maxPilotA: 0,
        cableCapacityA: null,
        lastLiveMs: now,
        lastNotChargingMs: null,
        lastPointMs: 0,
        pointCount: 0,
        interruptionReasons: null,
        errorCodes: null,
        deratingReasons: null,
      };
      s.phase = 'charging';
      out.startedCharge = s.charge;
    } else if (moving || (snap.carOn && (snap.odometerKm ?? 0) > 0 && speed > 0)) {
      s.drive = {
        id: newId(),
        startMs: now,
        startOdo: snap.odometerKm,
        startSoc: snap.soc,
        lastMovingMs: now,
        lastLiveMs: now,
        energyKwh: 0,
        regenKwh: 0,
        maxSpeed: 0,
        elevGain: 0,
        elevLoss: 0,
        lastElev: snap.elevationM,
        tempSum: 0,
        tempN: 0,
        startLat: snap.lat,
        startLng: snap.lng,
        endLat: null,
        endLng: null,
        startLocation: snap.raw['v.p.location'] ?? null,
        endLocation: null,
        lastPointMs: 0,
        lastLat: null,
        lastLng: null,
        pointCount: 0,
      };
      s.phase = 'driving';
      out.startedDrive = s.drive;
    }
  }

  // -------------------------------------------------------------------------
  //  4. Accumulate the open session
  // -------------------------------------------------------------------------
  if (s.phase === 'driving' && s.drive) {
    const d = s.drive;
    d.lastLiveMs = live ? now : d.lastLiveMs;
    d.maxSpeed = Math.max(d.maxSpeed, speed);
    if (snap.lat !== null && snap.lng !== null) {
      d.endLat = snap.lat;
      d.endLng = snap.lng;
    }
    if (snap.raw['v.p.location']) d.endLocation = snap.raw['v.p.location'];

    // Integrate battery power. Positive = discharge, negative = regen.
    if (power !== null && dtH > 0) {
      if (power > 0) d.energyKwh += power * dtH;
      else d.regenKwh += Math.abs(power) * dtH;
    }

    if (snap.elevationM !== null) {
      if (d.lastElev !== null) {
        const delta = snap.elevationM - d.lastElev;
        // Ignore GPS altitude noise.
        if (Math.abs(delta) > 2) {
          if (delta > 0) d.elevGain += delta;
          else d.elevLoss += Math.abs(delta);
          d.lastElev = snap.elevationM;
        }
      } else {
        d.lastElev = snap.elevationM;
      }
    }

    if (snap.tempAmbient !== null) {
      d.tempSum += snap.tempAmbient;
      d.tempN += 1;
    }

    if (snap.lat !== null && snap.lng !== null) {
      const due =
        d.pointCount === 0 ||
        now - d.lastPointMs >= POINT_MIN_INTERVAL_MS ||
        (d.lastLat !== null &&
          d.lastLng !== null &&
          haversineM({ lat: d.lastLat, lng: d.lastLng }, { lat: snap.lat, lng: snap.lng }) >=
            POINT_MIN_DISTANCE_M);
      if (due) {
        out.drivePoint = {
          tsMs: now,
          lat: snap.lat,
          lng: snap.lng,
          speedKmh: snap.speedKmh,
          soc: snap.soc,
          elevationM: snap.elevationM,
          powerKw: power,
        };
        d.lastPointMs = now;
        d.lastLat = snap.lat;
        d.lastLng = snap.lng;
        d.pointCount += 1;
      }
    }
  }

  if (s.phase === 'charging' && s.charge && live) {
    const c = s.charge;
    c.lastLiveMs = now;
    const absPower = power === null ? null : Math.abs(power);
    if (absPower !== null && snap.charging) {
      c.maxPower = Math.max(c.maxPower, absPower);
      c.powerSum += absPower;
      c.powerN += 1;
      c.energyBatteryKwh += absPower * dtH;
    }
    const grid = gridPowerKw(snap.raw);
    if (grid !== null && snap.charging) c.energyGridKwh += grid * dtH;

    const pilot = parseFloat(snap.raw['xi3.v.c.pilotsignal'] ?? '');
    if (Number.isFinite(pilot)) c.maxPilotA = Math.max(c.maxPilotA, pilot);
    const cable = parseFloat(snap.raw['xi3.v.c.chargecablecapacity'] ?? '');
    if (Number.isFinite(cable) && cable > 0) c.cableCapacityA = cable;

    const num = (k: string): number | null => {
      const v = parseFloat(snap.raw[k] ?? '');
      return Number.isFinite(v) ? v : null;
    };
    c.interruptionReasons = num('xi3.v.c.interruptionreasons') ?? c.interruptionReasons;
    c.errorCodes = num('xi3.v.c.error') ?? c.errorCodes;
    c.deratingReasons = num('xi3.v.c.deratingreasons') ?? c.deratingReasons;

    if (c.pointCount === 0 || now - c.lastPointMs >= CHARGE_POINT_INTERVAL_MS) {
      out.chargePoint = {
        tsMs: now,
        powerKw: absPower,
        gridPowerKw: grid,
        soc: snap.soc,
        voltageV: snap.voltageV,
        currentA: snap.currentA,
        pilotA: Number.isFinite(pilot) ? pilot : null,
        tempBattery: snap.tempBattery,
      };
      c.lastPointMs = now;
      c.pointCount += 1;
    }
  }

  return out;
}

/** Derived values for a finished drive row. */
export function summariseDrive(
  d: ActiveDrive & { endMs: number; endOdo: number | null; endSoc: number | null },
  packCapacityKwh: number | null,
): {
  distanceKm: number | null;
  durationS: number;
  energyKwh: number;
  energySource: string;
  efficiencyWhKm: number | null;
  avgSpeedKmh: number | null;
  tempAmbientAvg: number | null;
  worthKeeping: boolean;
} {
  const distanceKm =
    d.startOdo !== null && d.endOdo !== null && d.endOdo >= d.startOdo
      ? d.endOdo - d.startOdo
      : null;
  const durationS = Math.max(0, (d.endMs - d.startMs) / 1000);

  let energyKwh = d.energyKwh - d.regenKwh;
  let energySource = 'integrated';
  if (!(energyKwh > 0.01) && d.startSoc !== null && d.endSoc !== null && packCapacityKwh) {
    energyKwh = ((d.startSoc - d.endSoc) / 100) * packCapacityKwh;
    energySource = 'soc_delta';
  }
  if (energyKwh < 0) energyKwh = 0;

  return {
    distanceKm,
    durationS,
    energyKwh,
    energySource,
    efficiencyWhKm: distanceKm && distanceKm > 0 ? (energyKwh * 1000) / distanceKm : null,
    avgSpeedKmh: durationS > 0 && distanceKm ? distanceKm / (durationS / 3600) : null,
    tempAmbientAvg: d.tempN > 0 ? d.tempSum / d.tempN : null,
    worthKeeping: (distanceKm ?? 0) >= MIN_DRIVE_DISTANCE_KM && durationS >= 30,
  };
}

export function summariseCharge(
  c: ActiveCharge & { endMs: number; endSoc: number | null; endOdo: number | null },
  packCapacityKwh: number | null,
): {
  durationS: number;
  addedKwhBattery: number;
  addedKwhGrid: number | null;
  chargerEfficiency: number | null;
  avgPowerKw: number | null;
  worthKeeping: boolean;
} {
  const durationS = Math.max(0, (c.endMs - c.startMs) / 1000);
  let addedKwhBattery = c.energyBatteryKwh;
  if (!(addedKwhBattery > 0.01) && c.startSoc !== null && c.endSoc !== null && packCapacityKwh) {
    addedKwhBattery = ((c.endSoc - c.startSoc) / 100) * packCapacityKwh;
  }
  if (addedKwhBattery < 0) addedKwhBattery = 0;

  const addedKwhGrid = c.energyGridKwh > 0.01 ? c.energyGridKwh : null;
  return {
    durationS,
    addedKwhBattery,
    addedKwhGrid,
    chargerEfficiency:
      addedKwhGrid && addedKwhGrid > 0 ? Math.min(1, addedKwhBattery / addedKwhGrid) : null,
    avgPowerKw: c.powerN > 0 ? c.powerSum / c.powerN : null,
    worthKeeping: durationS >= MIN_CHARGE_DURATION_S && addedKwhBattery > 0.05,
  };
}
