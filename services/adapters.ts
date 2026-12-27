/**
 * Adapters: API rows -> the shapes the existing components already render.
 *
 * The components were written against `TelemetryData` / `DriveSession` /
 * `ChargeSession`, which came from the old Supabase tables. Keeping those
 * shapes and translating at the boundary means the UI does not have to be
 * rewritten just because the storage moved.
 *
 * The one deliberate change is `TelemetryData.freshness`: the old code guessed
 * whether the car was asleep from `xi3.s.age > 10`, which quietly presented
 * stale numbers as live. The server now computes that verdict from the poller
 * state and the OBD traffic flag, so the card renders what it is told.
 */

import type {
  DriveSession, ChargeSession, TelemetryData, DrivePathPoint, VehicleStatus,
} from '../types';
import type { Freshness } from './api';

// ---------------------------------------------------------------------------
//  Raw metric parsing
// ---------------------------------------------------------------------------

const TRUE_WORDS = new Set(['yes', 'true', 'on', 'connected', 'online', '1']);
const FALSE_WORDS = new Set(['no', 'false', 'off', 'not connected', 'offline', '0']);

/**
 * OVMS publishes values with their unit attached ("388.56", "-6.41kW", "12.3m",
 * "16A"). Only the leading number is meaningful here; the unit is already
 * known from the metric name.
 */
export function parseNum(raw: string | undefined | null): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const s = String(raw).trim();
  const m = /^[-+]?\d+(\.\d+)?([eE][-+]?\d+)?/.exec(s);
  if (!m) return undefined;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : undefined;
}

export function parseBool(raw: string | undefined | null): boolean | undefined {
  if (raw === undefined || raw === null) return undefined;
  const s = String(raw).trim().toLowerCase();
  if (TRUE_WORDS.has(s)) return true;
  if (FALSE_WORDS.has(s)) return false;
  return undefined;
}

const n = (m: Record<string, string>, key: string) => parseNum(m[key]);
const b = (m: Record<string, string>, key: string) => parseBool(m[key]);
const s = (m: Record<string, string>, key: string) => {
  const v = m[key];
  return v === undefined || v === '' ? undefined : v;
};

// ---------------------------------------------------------------------------
//  Telemetry
// ---------------------------------------------------------------------------

export function toTelemetry(
  latest: Record<string, unknown> | null,
  metrics: Record<string, string>,
  freshness?: Freshness,
  status?: VehicleStatus,
): TelemetryData | null {
  if (!latest && Object.keys(metrics).length === 0) return null;

  const tsMs = typeof latest?.ts_ms === 'number' ? (latest.ts_ms as number) : Date.now();
  const fallbackNum = (key: string): number | undefined => {
    const v = latest?.[key];
    return typeof v === 'number' ? v : undefined;
  };

  return {
    vehicleId: typeof latest?.vehicle_id === 'string' ? (latest.vehicle_id as string) : undefined,
    timestamp: tsMs,

    soc: n(metrics, 'v.b.soc') ?? fallbackNum('soc') ?? 0,
    soh: n(metrics, 'v.b.soh'),
    capacityAh: n(metrics, 'v.b.cac'),
    rangeEst: n(metrics, 'xi3.v.b.range.bc') ?? n(metrics, 'v.b.range.est') ?? fallbackNum('range_est_km'),
    rangeIdeal: n(metrics, 'v.b.range.ideal'),
    rangeFull: n(metrics, 'v.b.range.full'),

    speed: n(metrics, 'v.p.speed') ?? fallbackNum('speed_kmh') ?? 0,
    odometer: n(metrics, 'v.p.odometer') ?? fallbackNum('odometer_km') ?? 0,
    tripDistance: n(metrics, 'v.p.trip') ?? 0,
    tripConsumptionAvg: n(metrics, 'xi3.v.p.tripconsumption') ?? 0,
    consumptionInst: n(metrics, 'v.b.consumption') ?? 0,
    motorRpm: n(metrics, 'v.m.rpm'),
    tripEnergyUsed: n(metrics, 'v.b.energy.used'),
    direction: n(metrics, 'v.p.direction'),

    power: n(metrics, 'v.b.power') ?? fallbackNum('power_kw') ?? 0,
    voltage: n(metrics, 'v.b.voltage') ?? fallbackNum('voltage_v') ?? 0,
    current: n(metrics, 'v.b.current') ?? fallbackNum('current_a') ?? 0,
    voltage12v: n(metrics, 'v.b.12v.voltage') ?? fallbackNum('voltage_12v'),
    current12v: n(metrics, 'v.b.12v.current'),

    chargeState: s(metrics, 'v.c.state') ?? (b(metrics, 'v.c.charging') ? 'charging' : 'stopped'),
    chargeKwh: n(metrics, 'v.c.kwh'),
    chargeTemp: n(metrics, 'v.c.temp'),
    chargePilotA: n(metrics, 'xi3.v.c.pilotsignal'),
    chargePlugStatus: s(metrics, 'xi3.v.c.chargeplugstatus'),
    readyToCharge: b(metrics, 'xi3.v.c.readytocharge'),

    tempBattery: n(metrics, 'v.b.temp') ?? fallbackNum('temp_battery') ?? 0,
    tempMotor: n(metrics, 'v.m.temp') ?? 0,
    tempAmbient: n(metrics, 'v.e.temp') ?? fallbackNum('temp_ambient') ?? 0,
    insideTemp: n(metrics, 'v.e.cabintemp') ?? fallbackNum('temp_cabin'),
    chargerTemp: n(metrics, 'v.c.temp'),
    ventMode: s(metrics, 'v.e.cabinintake'),
    acStatus: b(metrics, 'v.e.cooling'),

    latitude: n(metrics, 'v.p.latitude') ?? fallbackNum('lat') ?? 0,
    longitude: n(metrics, 'v.p.longitude') ?? fallbackNum('lng') ?? 0,
    elevation: n(metrics, 'v.p.altitude') ?? 0,
    locationName: s(metrics, 'v.p.location'),
    gpsSats: n(metrics, 'v.p.satcount') ?? freshness?.satCount ?? undefined,
    gpsQuality: n(metrics, 'v.p.gpssq'),
    // The server withholds the coordinates when there is no fix, so this is
    // what the UI keys off to decide between a map pin and a "no GPS" state.
    gpsFix: freshness?.gpsFix ?? (n(metrics, 'v.p.latitude') !== undefined),

    gear: s(metrics, 'v.e.gear'),
    locked: b(metrics, 'v.e.locked'),
    carOn: b(metrics, 'v.e.on'),
    parkTime: n(metrics, 'v.e.parktime') ?? 0,
    driveTime: n(metrics, 'v.e.drivetime') ?? 0,
    lastUpdateAge: n(metrics, 'xi3.s.age') ?? 0,

    doorFL: b(metrics, 'v.d.fl'),
    doorFR: b(metrics, 'v.d.fr'),
    doorRL: b(metrics, 'v.d.rl'),
    doorRR: b(metrics, 'v.d.rr'),
    doorHood: b(metrics, 'v.d.hood'),
    doorTrunk: b(metrics, 'v.d.trunk'),
    doorChargePort: b(metrics, 'v.d.cp'),

    rawMetrics: metrics,
    freshness,
    status,
  };
}

/**
 * Pulls a telemetry snapshot out of a WebSocket frame.
 *
 * The Durable Object broadcasts `{ type, snapshot, freshness }` where
 * `snapshot` is the typed view plus `raw`, the full metric map. `raw` is what
 * the adapter actually reads, so the stream and the REST endpoint produce the
 * same `TelemetryData`.
 */
export function toTelemetryFromStream(frame: unknown): TelemetryData | null {
  const f = frame as {
    type?: string;
    snapshot?: { ts?: number; raw?: Record<string, string> };
    freshness?: Freshness;
    status?: VehicleStatus;
  } | null;
  if (!f || f.type !== 'snapshot' || !f.snapshot) return null;

  const snap = f.snapshot;
  return toTelemetry({ ts_ms: snap.ts ?? Date.now() }, snap.raw ?? {}, f.freshness, f.status);
}

// ---------------------------------------------------------------------------
//  Drives
// ---------------------------------------------------------------------------

const num = (row: Record<string, unknown>, key: string): number => {
  const v = row[key];
  return typeof v === 'number' ? v : Number(v ?? 0) || 0;
};

const str = (row: Record<string, unknown>, key: string): string | undefined => {
  const v = row[key];
  return typeof v === 'string' ? v : undefined;
};

export function toDriveSession(row: Record<string, unknown>, path: DrivePathPoint[] = []): DriveSession {
  return {
    id: String(row.id ?? ''),
    startDate: str(row, 'start_ts') ?? new Date(num(row, 'start_ms')).toISOString(),
    endDate: str(row, 'end_ts'),
    distance: Number(num(row, 'distance_km').toFixed(2)),
    // The API reports seconds; the UI works in minutes throughout.
    duration: Math.round(num(row, 'duration_s') / 60),
    consumption: Number(num(row, 'energy_kwh').toFixed(2)),
    efficiency: num(row, 'efficiency_wh_km'),
    startSoc: num(row, 'start_soc'),
    endSoc: row.end_soc === null || row.end_soc === undefined ? undefined : num(row, 'end_soc'),
    path,
  };
}

export function toDrivePath(points: Array<Record<string, number | null>>): DrivePathPoint[] {
  return points
    .filter((p) => typeof p.lat === 'number' && typeof p.lng === 'number')
    .map((p) => ({
      ts: Number(p.ts_ms ?? 0),
      lat: Number(p.lat),
      lng: Number(p.lng),
      speed: Number(p.speed_kmh ?? 0),
      soc: Number(p.soc ?? 0),
      elevation: Number(p.elevation_m ?? 0),
    }));
}

// ---------------------------------------------------------------------------
//  Charges
// ---------------------------------------------------------------------------

export interface ChargeChartPointLike {
  time: string;
  timestamp: number;
  power: number;
  soc: number;
}

export function toChargeSession(
  row: Record<string, unknown>,
  chartData: ChargeChartPointLike[] = [],
): ChargeSession {
  const startTs = str(row, 'start_ts') ?? new Date(num(row, 'start_ms')).toISOString();
  // Battery-side energy is what the car actually gained; fall back to the grid
  // side only when the battery figure is missing.
  const added = row.added_kwh_battery ?? row.added_kwh_grid;
  return {
    id: String(row.id ?? ''),
    date: startTs,
    endDate: str(row, 'end_ts'),
    location: str(row, 'location') ?? '',
    latitude: typeof row.lat === 'number' ? row.lat : undefined,
    longitude: typeof row.lng === 'number' ? row.lng : undefined,
    addedKwh: Number((typeof added === 'number' ? added : Number(added ?? 0)).toFixed(1)),
    startSoc: num(row, 'start_soc'),
    endSoc: num(row, 'end_soc'),
    duration: Math.round(num(row, 'duration_s') / 60),
    avgPower: Number(num(row, 'avg_power_kw').toFixed(1)),
    maxPower: Number(num(row, 'max_power_kw').toFixed(1)),
    chartData,
    serverCost: typeof row.cost === 'number' ? row.cost : null,
    currency: str(row, 'currency'),
    costBreakdown: Array.isArray(row.cost_breakdown)
      ? (row.cost_breakdown as ChargeSession['costBreakdown'])
      : undefined,
  };
}

export function toChargeChart(points: Array<Record<string, number | null>>): ChargeChartPointLike[] {
  return points.map((p) => {
    const ts = Number(p.ts_ms ?? 0);
    return {
      time: new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      timestamp: ts,
      power: Number(p.power_kw ?? p.grid_power_kw ?? 0),
      soc: Number(p.soc ?? 0),
    };
  });
}
