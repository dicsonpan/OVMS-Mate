/**
 * Charging cost with peak/valley (time-of-use) tariffs.
 *
 * Shared by the Durable Object when a session closes (writes `charges.cost`)
 * and by the read APIs for legacy rows whose cost was never computed. Having
 * one implementation means a backfill never disagrees with a live session.
 *
 * Three things the original implementation got wrong, all of which made the
 * tariff effectively not participate in the result:
 *  1. It matched charging locations *only* by geofence. Every location in
 *     practice has NULL lat/lng (the settings UI has no coordinate field), so
 *     with two locations nothing matched and `cost` stayed NULL. The car does
 *     publish `v.p.location` ("Home"), so we now match that name too.
 *  2. It read `getUTCHours()` while tariff segments are entered in local
 *     time. A "22:00-06:00 valley" was applied from 22:00 to 06:00 UTC,
 *     i.e. 06:00-14:00 in Asia/Shanghai -- an eight-hour error.
 *  3. It spread the session's energy uniformly over time. A charge that
 *     tapers to zero at 100% does not draw at a constant rate, so the
 *     valley/peak split was wrong even in the right timezone. We now weight
 *     by the recorded `charge_points` power curve (grid side when available).
 */

import type { Env } from './types';

export interface CostInput {
  userId: string;
  vehicleId: string;
  chargeId: string;
  lat: number | null;
  lng: number | null;
  locationName: string | null;
  kwh: number;
  startMs: number;
  endMs: number;
}

export interface CostResult {
  cost: number;
  currency: string;
  locationId: string;
  breakdown: Array<{ rate: number; energyKwh: number; cost: number; minutes: number }>;
}

interface LocationRow {
  id: string;
  name: string;
  lat: number | null;
  lng: number | null;
  radius_m: number;
  is_flat_rate: number;
  flat_rate: number | null;
  currency: string;
}

interface SegmentRow { start_min: number; end_min: number; rate: number }

export interface TariffContext {
  locations: LocationRow[];
  segmentsByLocation: Map<string, SegmentRow[]>;
  timeZone: string;
}

/** Load once per request; the DO calls this for one session at a time. */
export async function loadTariffContext(
  env: Env,
  userId: string,
  vehicleId: string,
): Promise<TariffContext> {
  const [locations, segments, vehicle] = await Promise.all([
    env.DB.prepare(
      `SELECT id, name, lat, lng, radius_m, is_flat_rate, flat_rate, currency
         FROM charging_locations WHERE user_id = ?1`,
    ).bind(userId).all<LocationRow>(),
    env.DB.prepare(
      `SELECT s.location_id, s.start_min, s.end_min, s.rate
         FROM tariff_segments s JOIN charging_locations l ON l.id = s.location_id
        WHERE l.user_id = ?1`,
    ).bind(userId).all<SegmentRow & { location_id: string }>(),
    env.DB.prepare(`SELECT timezone FROM vehicles WHERE id = ?1`)
      .bind(vehicleId).first<{ timezone: string }>(),
  ]);
  const segmentsByLocation = new Map<string, SegmentRow[]>();
  for (const s of segments.results) {
    const list = segmentsByLocation.get(s.location_id) ?? [];
    list.push({ start_min: s.start_min, end_min: s.end_min, rate: s.rate });
    segmentsByLocation.set(s.location_id, list);
  }
  return {
    locations: locations.results,
    segmentsByLocation,
    timeZone: vehicle?.timezone || 'Asia/Shanghai',
  };
}

/**
 * `Intl.DateTimeFormat` construction is one of the most expensive things a
 * Worker can do -- far more than the `formatToParts` call it enables. The old
 * code built a new formatter inside `minuteOfDayLocal`, and `rateAt` calls that
 * once per slice, so a page of charges whose cost was never stored (the
 * backfill case) did thousands of constructions in a single request and blew
 * the Free plan's 10 ms CPU budget.
 *
 * Formatters are immutable and safe to reuse, so cache one per timezone. The
 * cache is capped because `timeZone` comes from `vehicles.timezone`, i.e. from
 * user input: a cap keeps a hostile value from growing a module-level map
 * without bound in a long-lived isolate.
 */
const FORMATTER_CACHE_MAX = 16;
const minuteFormatters = new Map<string, Intl.DateTimeFormat>();

function minuteFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = minuteFormatters.get(timeZone);
  if (cached) return cached;
  // Constructed before caching, so a rejected timezone is never stored and the
  // caller's catch still falls back to UTC on every call.
  const created = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  if (minuteFormatters.size >= FORMATTER_CACHE_MAX) minuteFormatters.clear();
  minuteFormatters.set(timeZone, created);
  return created;
}

/** Minute-of-day in the vehicle's own timezone (tariff segments are local). */
export function minuteOfDayLocal(ms: number, timeZone: string): number {
  try {
    const parts = minuteFormatter(timeZone).formatToParts(new Date(ms));
    const h = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
    const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
    return (h % 24) * 60 + m;
  } catch {
    const d = new Date(ms);
    return d.getUTCHours() * 60 + d.getUTCMinutes();
  }
}

const round = (v: number, digits: number): number => Number(v.toFixed(digits));

export async function computeChargeCost(
  env: Env,
  input: CostInput,
  ctx?: TariffContext,
): Promise<CostResult | null> {
  const { userId, vehicleId, chargeId, lat, lng, locationName, kwh, startMs, endMs } = input;
  if (!kwh || kwh <= 0) return null;
  const tariff = ctx ?? (await loadTariffContext(env, userId, vehicleId));

  let chosen: LocationRow | null = null;
  // Precedence: geofence (most specific) -> OVMS location name -> the only
  // configured location (unambiguous) -> nothing.
  if (lat !== null && lng !== null) {
    for (const loc of tariff.locations) {
      if (loc.lat === null || loc.lng === null) continue;
      const R = 6_371_000;
      const toRad = (d: number) => (d * Math.PI) / 180;
      const dLat = toRad(loc.lat - lat);
      const dLng = toRad(loc.lng - lng);
      const s =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat)) * Math.cos(toRad(loc.lat)) * Math.sin(dLng / 2) ** 2;
      if (2 * R * Math.asin(Math.sqrt(s)) <= loc.radius_m) { chosen = loc; break; }
    }
  }
  if (!chosen && locationName) {
    const target = locationName.trim().toLowerCase();
    chosen = tariff.locations.find((l) => l.name.trim().toLowerCase() === target) ?? null;
  }
  if (!chosen && tariff.locations.length === 1) chosen = tariff.locations[0];
  if (!chosen) return null;

  // A location created just to match `v.p.location` ("Home") often has no
  // segments and a zero flat rate. Silently billing ¥0 for it would defeat the
  // point of the tariff: prefer the configured peak/valley location instead.
  const segsOf = (id: string) => tariff.segmentsByLocation.get(id) ?? [];
  if (
    !chosen.is_flat_rate &&
    segsOf(chosen.id).length === 0 &&
    !(chosen.flat_rate && chosen.flat_rate > 0)
  ) {
    const configured = tariff.locations.find((l) => segsOf(l.id).length > 0);
    if (configured) chosen = configured;
  }

  const minutes = Math.round((endMs - startMs) / 60000);
  if (chosen.is_flat_rate && chosen.flat_rate !== null) {
    return {
      cost: kwh * chosen.flat_rate,
      currency: chosen.currency,
      locationId: chosen.id,
      breakdown: [{ rate: chosen.flat_rate, energyKwh: kwh, cost: kwh * chosen.flat_rate, minutes }],
    };
  }

  const segs = segsOf(chosen.id);
  if (!segs.length) {
    return chosen.flat_rate !== null
      ? {
          cost: kwh * chosen.flat_rate,
          currency: chosen.currency,
          locationId: chosen.id,
          breakdown: [{ rate: chosen.flat_rate, energyKwh: kwh, cost: kwh * chosen.flat_rate, minutes }],
        }
      : null;
  }

  const rateAt = (ms: number): number => {
    const minute = minuteOfDayLocal(ms, tariff.timeZone);
    const seg = segs.find((s) =>
      s.start_min <= s.end_min
        ? minute >= s.start_min && minute < s.end_min
        : minute >= s.start_min || minute < s.end_min,
    );
    return seg?.rate ?? segs[0].rate;
  };

  // Weight energy by the actual power curve. `charge_points` are stored at
  // ~1 minute intervals; grid power is what the bill measures, so prefer it.
  const points = await env.DB.prepare(
    `SELECT ts_ms, power_kw, grid_power_kw FROM charge_points
      WHERE charge_id = ?1 AND ts_ms BETWEEN ?2 AND ?3
      ORDER BY ts_ms ASC LIMIT 5000`,
  )
    .bind(chargeId, startMs, endMs)
    .all<{ ts_ms: number; power_kw: number | null; grid_power_kw: number | null }>();

  type Slice = { from: number; to: number; energy: number };
  const slices: Slice[] = [];
  const rows = points.results;
  if (rows.length >= 2) {
    if (rows[0].ts_ms > startMs) slices.push({ from: startMs, to: rows[0].ts_ms, energy: 0 });
    for (let i = 0; i < rows.length - 1; i++) {
      const a = rows[i];
      const b = rows[i + 1];
      const pa = a.grid_power_kw ?? a.power_kw ?? 0;
      const pb = b.grid_power_kw ?? b.power_kw ?? pa;
      const hours = Math.max(0, (b.ts_ms - a.ts_ms) / 3_600_000);
      slices.push({ from: a.ts_ms, to: b.ts_ms, energy: ((pa + pb) / 2) * hours });
    }
    if (rows[rows.length - 1].ts_ms < endMs) {
      slices.push({ from: rows[rows.length - 1].ts_ms, to: endMs, energy: 0 });
    }
  }

  const measured = slices.reduce((sum, s) => sum + s.energy, 0);
  // The session total (`kwh`) is authoritative -- it was integrated at full
  // sample rate by the state machine. Scale the coarse curve to it so the
  // tariff split reflects the shape without changing the total energy.
  const scale = measured > 0 ? kwh / measured : 0;
  if (scale > 0) for (const s of slices) s.energy *= scale;
  else if (endMs > startMs) {
    slices.length = 0;
    slices.push({ from: startMs, to: endMs, energy: kwh });
  }

  const byRate = new Map<number, { rate: number; energyKwh: number; cost: number; minutes: number }>();
  let cost = 0;
  for (const slice of slices) {
    const rate = rateAt((slice.from + slice.to) / 2);
    const sliceCost = slice.energy * rate;
    cost += sliceCost;
    const entry = byRate.get(rate) ?? { rate, energyKwh: 0, cost: 0, minutes: 0 };
    entry.energyKwh += slice.energy;
    entry.cost += sliceCost;
    entry.minutes += Math.max(0, (slice.to - slice.from) / 60000);
    byRate.set(rate, entry);
  }
  return {
    cost: round(cost, 4),
    currency: chosen.currency,
    locationId: chosen.id,
    breakdown: [...byRate.values()].map((e) => ({
      rate: e.rate,
      energyKwh: round(e.energyKwh, 4),
      cost: round(e.cost, 4),
      minutes: Math.round(e.minutes),
    })),
  };
}

/**
 * Enriches a page of charge rows that have no stored cost (legacy rows, or a
 * session that closed while the D1 write quota was exhausted). Read-only: the
 * API does not attempt a backfill write, so it works even at the quota ceiling.
 */
export async function enrichChargeCosts(
  env: Env,
  userId: string,
  vehicleId: string,
  rows: Array<Record<string, unknown>>,
): Promise<Array<Record<string, unknown>>> {
  const need = rows.filter(
    (r) => r.cost === null || r.cost === undefined,
  );
  if (!need.length) return rows;
  const ctx = await loadTariffContext(env, userId, vehicleId);
  if (!ctx.locations.length) return rows;

  const computed = new Map<string, CostResult & { computed: boolean }>();
  for (const r of need) {
    const kwh = Number(r.added_kwh_grid ?? r.added_kwh_battery ?? 0);
    const startMs = Number(r.start_ms);
    const endMs = Number(r.end_ms);
    if (!Number.isFinite(kwh) || kwh <= 0 || !Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
    const result = await computeChargeCost(env, {
      userId,
      vehicleId,
      chargeId: String(r.id),
      lat: typeof r.lat === 'number' ? r.lat : null,
      lng: typeof r.lng === 'number' ? r.lng : null,
      locationName: typeof r.location === 'string' ? r.location : null,
      kwh,
      startMs,
      endMs,
    }, ctx);
    if (result) computed.set(String(r.id), { ...result, computed: true });
  }
  return rows.map((r) => {
    const c = computed.get(String(r.id));
    if (!c) return r;
    return {
      ...r,
      cost: c.cost,
      currency: c.currency,
      tariff_location_id: c.locationId,
      cost_breakdown: c.breakdown,
      cost_computed_on_read: true,
    };
  });
}
