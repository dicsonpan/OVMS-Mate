/**
 * VehicleState -- one Durable Object per vehicle.
 *
 * Why a DO: ingest must be processed strictly in order per vehicle (otherwise
 * the drive/charge state machine corrupts itself), and every browser watching
 * that vehicle wants the same fan-out. A DO gives us single-threaded
 * serialisation, co-located state, and cheap WebSocket broadcasting in one.
 *
 * It owns:
 *   * the merged raw metric map (OVMS only publishes *changed* metrics)
 *   * the drive / charge state machine
 *   * writes to D1 (latest snapshot, raw samples, minute aggregates, trips)
 *   * R2 archiving of full-resolution raw metrics
 *   * the WebSocket fan-out to browsers
 */

import { DurableObject } from 'cloudflare:workers';
import { buildSnapshot, freshness } from './metrics';
import {
  emptyTripState,
  step,
  summariseCharge,
  summariseDrive,
  type TripState,
  type MinuteBucket,
} from './trips';
import { dayOf, nowIso } from './lib';
import type { Env, IngestBatch, Snapshot } from './types';

interface Meta {
  vehicleId: string;
  userId: string;
  lastTs: number;
  archiveSeq: number;
}

/**
 * Bookkeeping for write elision. Persisted so a Durable Object restart does not
 * turn a throttled stream back into a full-rate one.
 */
interface WriteGate {
  lastSampleKey: string | null;
  lastSampleMs: number;
  lastLatestKey: string | null;
  lastLatestMs: number;
  lastOdoKm: number | null;
}

const ARCHIVE_FLUSH_ROWS = 2000;

/**
 * Write-elision thresholds.
 *
 * These exist because the module pushes a batch roughly every two seconds
 * whether or not anything changed: measured on the live car, 1,490 of today's
 * samples landed in a single hour while the car was asleep (`pollermode` 0) and
 * every one of them carried the same SoC, power and speed. At that rate one
 * vehicle costs ~86,000 D1 row writes a day against a 100,000 Free-plan
 * ceiling, so a fleet cannot fit even before storage is considered.
 *
 * The values below are deliberately conservative: anything genuinely moving is
 * still written at full rate, and only a parked car is thinned.
 */
const SAMPLE_HEARTBEAT_MS = 300_000; // a quiet car still leaves a trail every 5 min
const LATEST_HEARTBEAT_MS = 60_000; // the dashboard's hot row refreshes at least 1/min

/**
 * How coarsely each stored field is quantised when deciding "did this change?".
 *
 * Quantisation rather than exact comparison is the point: a parked i3 keeps
 * publishing a 12 V rail that wobbles between 12.67 and 12.75, so exact
 * equality would still produce a row every two seconds. The steps are chosen
 * to be below what any chart or badge can show.
 */
const QUANTUM: Record<string, number> = {
  soc: 0.5,
  socActual: 0.5,
  powerKw: 0.05,
  voltageV: 1,
  currentA: 0.2,
  speedKmh: 0.5,
  odometerKm: 0.05,
  rangeEstKm: 1,
  tempBattery: 0.5,
  tempAmbient: 0.5,
  tempCabin: 0.5,
  voltage12v: 0.2,
  chargePowerKw: 0.05,
  pilotA: 0.5,
  lat: 0.0001,
  lng: 0.0001,
  elevationM: 2,
};

/**
 * A compact fingerprint of everything `telemetry_samples` actually stores.
 *
 * Two snapshots with the same key would produce two rows that differ only in
 * `ts_ms`, so the second one is not worth a write. Note this is *not* the
 * state machine's input: `step()` still sees every batch, so drive and charge
 * detection, power integration and the minute aggregates are unaffected. Only
 * storage is thinned.
 */
function sampleKey(s: Snapshot, pilotA: number | null): string {
  const q = (v: number | null, field: string): string => {
    if (v === null) return '~';
    const step = QUANTUM[field];
    return step ? String(Math.round(v / step)) : String(v);
  };
  return [
    s.pollerMode ?? '~',
    s.carAwake ? 1 : 0,
    s.charging ? 1 : 0,
    q(s.soc, 'soc'),
    q(s.socActual, 'socActual'),
    q(s.powerKw, 'powerKw'),
    q(s.voltageV, 'voltageV'),
    q(s.currentA, 'currentA'),
    q(s.speedKmh, 'speedKmh'),
    q(s.odometerKm, 'odometerKm'),
    q(s.rangeEstKm, 'rangeEstKm'),
    q(s.tempBattery, 'tempBattery'),
    q(s.tempAmbient, 'tempAmbient'),
    q(s.tempCabin, 'tempCabin'),
    q(s.voltage12v, 'voltage12v'),
    q(s.chargePowerKw, 'chargePowerKw'),
    q(pilotA, 'pilotA'),
    q(s.lat, 'lat'),
    q(s.lng, 'lng'),
    q(s.elevationM, 'elevationM'),
  ].join('|');
}

/**
 * A fingerprint for the dashboard's hot row. Coarser than `sampleKey` on
 * purpose: `telemetry_latest` is a single upserted row read by the status card,
 * so it only needs to move when something a user could notice has moved.
 */
function latestKey(s: Snapshot): string {
  const r = (v: number | null, d: number): string => (v === null ? '~' : v.toFixed(d));
  return [
    s.pollerMode ?? '~',
    s.carAwake ? 1 : 0,
    s.carOn ? 1 : 0,
    s.obdAlive === null ? '~' : s.obdAlive ? 1 : 0,
    s.v3Connected === null ? '~' : s.v3Connected ? 1 : 0,
    s.charging ? 1 : 0,
    s.gpsLock === null ? '~' : s.gpsLock ? 1 : 0,
    r(s.soc, 0),
    r(s.powerKw, 1),
    r(s.speedKmh, 0),
    r(s.odometerKm, 1),
    r(s.rangeEstKm, 0),
    r(s.tempBattery, 0),
    r(s.tempAmbient, 0),
    r(s.tempCabin, 0),
    r(s.voltage12v, 1),
    r(s.chargePowerKw, 1),
    r(s.lat, 4),
    r(s.lng, 4),
  ].join('|');
}

export class VehicleState extends DurableObject<Env> {
  private meta: Meta | null = null;
  private gate: WriteGate = {
    lastSampleKey: null,
    lastSampleMs: 0,
    lastLatestKey: null,
    lastLatestMs: 0,
    lastOdoKm: null,
  };
  private raw: Record<string, string> = {};
  private trip: TripState = emptyTripState();
  private bucket: MinuteBucket | null = null;
  private archive: Array<{ ts: number; m: Record<string, string> }> = [];

  private async load(): Promise<void> {
    if (this.meta) return;
    const [meta, raw, trip, bucket, archive, gate] = await Promise.all([
      this.ctx.storage.get<Meta>('meta'),
      this.ctx.storage.get<Record<string, string>>('raw'),
      this.ctx.storage.get<TripState>('trip'),
      this.ctx.storage.get<MinuteBucket>('bucket'),
      this.ctx.storage.get<Array<{ ts: number; m: Record<string, string> }>>('archive'),
      this.ctx.storage.get<WriteGate>('gate'),
    ]);
    this.meta = meta ?? null;
    this.raw = raw ?? {};
    this.trip = trip ?? emptyTripState();
    this.bucket = bucket ?? null;
    this.archive = archive ?? [];
    // A DO deployed before write elision existed has no gate; the defaults
    // above are correct for that case (nothing suppressed yet).
    if (gate) this.gate = { ...this.gate, ...gate };
  }

  private async persist(): Promise<void> {
    await this.ctx.storage.put({
      meta: this.meta,
      raw: this.raw,
      trip: this.trip,
      bucket: this.bucket,
      archive: this.archive,
      gate: this.gate,
    });
  }

  // -------------------------------------------------------------------------
  //  HTTP / WebSocket entry point
  // -------------------------------------------------------------------------

  override async fetch(request: Request): Promise<Response> {
    await this.load();
    const url = new URL(request.url);

    if (url.pathname === '/ingest' && request.method === 'POST') {
      return this.handleIngest(request);
    }
    if (url.pathname === '/stream') {
      return this.handleStream(request);
    }
    if (url.pathname === '/latest') {
      const snap = await this.currentSnapshot();
      return Response.json(snap ? { snapshot: snap, freshness: freshness(snap) } : { snapshot: null });
    }
    return new Response('not found', { status: 404 });
  }

  // -------------------------------------------------------------------------
  //  Ingest
  // -------------------------------------------------------------------------

  private async handleIngest(request: Request): Promise<Response> {
    const body = (await request.json()) as {
      vehicleId: string;
      userId: string;
      batch: IngestBatch;
    };

    const meta: Meta = this.meta ?? {
      vehicleId: body.vehicleId,
      userId: body.userId,
      lastTs: 0,
      archiveSeq: 0,
    };
    if (meta.vehicleId !== body.vehicleId) {
      return new Response('vehicle mismatch', { status: 409 });
    }
    this.meta = meta;

    // Idempotency and replay protection.
    //
    // The bridge re-signs every attempt with a fresh timestamp, so when a
    // request dies on the long haul from the broker host to Cloudflare it
    // retries the *same* batch. The first attempt may well have been applied
    // already, which makes a repeated sequence number an expected event rather
    // than an error: answering 409 made the bridge log a rejection for work
    // that had in fact landed. Re-applying it would corrupt the trip state
    // machine, so we acknowledge it and do nothing.
    //
    // A repeated sequence whose timestamp is *newer* than anything seen so far
    // is a different situation: the bridge lost its persisted sequence file
    // and restarted from 1. Dropping those would silently lose real
    // telemetry, so we accept them and re-anchor the sequence instead.
    if (body.batch.seq <= this.trip.lastSeq) {
      if (body.batch.ts <= meta.lastTs) {
        return Response.json({ ok: true, duplicate: true });
      }
      console.warn('ingest sequence restarted, re-anchoring', {
        vehicleId: meta.vehicleId,
        lastSeq: this.trip.lastSeq,
        seq: body.batch.seq,
      });
    }
    this.trip.lastSeq = body.batch.seq;

    const dtMs = meta.lastTs > 0 ? Math.max(0, body.batch.ts - meta.lastTs) : 0;
    meta.lastTs = body.batch.ts;

    const snap = buildSnapshot(body.batch.metrics, body.batch.ts, this.raw);
    this.raw = snap.raw;

    const result = step(this.trip, snap, dtMs);
    this.trip = result.state;

    // Archive the delta before we mutate anything else.
    const delta: Record<string, string> = {};
    for (const m of body.batch.metrics) delta[m.n] = m.v;
    this.archive.push({ ts: body.batch.ts, m: delta });

    await this.writeToD1(snap, result);
    this.updateBucket(snap);
    this.broadcast(snap);

    if (this.archive.length >= ARCHIVE_FLUSH_ROWS) await this.flushArchive();
    await this.persist();

    return Response.json({ ok: true, live: snap.pollerMode === null ? null : snap.pollerMode > 0 });
  }

  private async currentSnapshot(): Promise<Snapshot | null> {
    if (!this.meta || this.meta.lastTs === 0) return null;
    return buildSnapshot([], this.meta.lastTs, this.raw);
  }

  // -------------------------------------------------------------------------
  //  D1 writes
  // -------------------------------------------------------------------------

  private async writeToD1(
    snap: Snapshot,
    result: ReturnType<typeof step>,
  ): Promise<void> {
    if (!this.meta) return;
    const { vehicleId, userId } = this.meta;
    const db = this.env.DB;
    const stmts: D1PreparedStatement[] = [];

    const tsIso = new Date(snap.ts).toISOString();
    const pilotA = parseFloat(snap.raw['xi3.v.c.pilotsignal'] ?? '') || null;
    const gate = this.gate;

    // --- write elision ---------------------------------------------------
    // Decide up front which of the two high-volume rows this batch earns. Both
    // are written at full rate whenever the car is actually doing something;
    // only a quiet car is thinned, and then only down to a heartbeat.
    const sKey = sampleKey(snap, pilotA);
    const lKey = latestKey(snap);
    const writeSample = sKey !== gate.lastSampleKey || snap.ts - gate.lastSampleMs >= SAMPLE_HEARTBEAT_MS;
    const writeLatest = lKey !== gate.lastLatestKey || snap.ts - gate.lastLatestMs >= LATEST_HEARTBEAT_MS;

    // --- latest snapshot (hot path) ---
    if (writeLatest) {
      gate.lastLatestKey = lKey;
      gate.lastLatestMs = snap.ts;
      stmts.push(
      db
        .prepare(
          `INSERT INTO telemetry_latest (
             vehicle_id, ts, ts_ms, poller_mode, car_awake, car_on, obd_alive, data_age_s,
             v3_connected, soc, soc_actual, range_est_km, odometer_km, speed_kmh, power_kw,
             voltage_v, current_a, voltage_12v, temp_battery, temp_ambient, temp_cabin,
             charging, charge_power_kw, lat, lng, payload, updated_at
           ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,
                     ?21,?22,?23,?24,?25,?26,?27)
           ON CONFLICT(vehicle_id) DO UPDATE SET
             ts=excluded.ts, ts_ms=excluded.ts_ms, poller_mode=excluded.poller_mode,
             car_awake=excluded.car_awake, car_on=excluded.car_on, obd_alive=excluded.obd_alive,
             data_age_s=excluded.data_age_s, v3_connected=excluded.v3_connected,
             soc=excluded.soc, soc_actual=excluded.soc_actual, range_est_km=excluded.range_est_km,
             odometer_km=excluded.odometer_km, speed_kmh=excluded.speed_kmh,
             power_kw=excluded.power_kw, voltage_v=excluded.voltage_v,
             current_a=excluded.current_a, voltage_12v=excluded.voltage_12v,
             temp_battery=excluded.temp_battery, temp_ambient=excluded.temp_ambient,
             temp_cabin=excluded.temp_cabin, charging=excluded.charging,
             charge_power_kw=excluded.charge_power_kw, lat=excluded.lat, lng=excluded.lng,
             payload=excluded.payload, updated_at=excluded.updated_at`,
        )
        .bind(
          vehicleId,
          tsIso,
          snap.ts,
          snap.pollerMode,
          snap.carAwake ? 1 : 0,
          snap.carOn ? 1 : 0,
          snap.obdAlive === null ? null : snap.obdAlive ? 1 : 0,
          snap.dataAgeS,
          snap.v3Connected === null ? null : snap.v3Connected ? 1 : 0,
          snap.soc,
          snap.socActual,
          snap.rangeEstKm,
          snap.odometerKm,
          snap.speedKmh,
          snap.powerKw,
          snap.voltageV,
          snap.currentA,
          snap.voltage12v,
          snap.tempBattery,
          snap.tempAmbient,
          snap.tempCabin,
          snap.charging ? 1 : 0,
          snap.chargePowerKw,
          snap.lat,
          snap.lng,
          JSON.stringify(snap.raw),
          nowIso(),
        ),
      );
    }

    // --- raw sample (short retention) ---
    //
    // The `payload` column used to carry the per-batch metric delta. It is
    // dropped here on purpose: no API reads it (the raw-resolution history
    // endpoint selects explicit columns), and the full-resolution record is
    // already archived to R2, so it was pure write volume -- about 146 bytes on
    // every one of today's samples.
    if (writeSample) {
      gate.lastSampleKey = sKey;
      gate.lastSampleMs = snap.ts;
      stmts.push(
        db
          .prepare(
            `INSERT OR REPLACE INTO telemetry_samples (
               vehicle_id, ts_ms, day, poller_mode, car_awake, data_age_s, soc, soc_actual,
               power_kw, voltage_v, current_a, speed_kmh, odometer_km, range_est_km,
               temp_battery, temp_ambient, temp_cabin, charging, charge_power_kw, pilot_a,
               lat, lng, elevation_m, payload
             ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,
                       ?21,?22,?23,?24)`,
          )
          .bind(
            vehicleId,
            snap.ts,
            dayOf(snap.ts),
            snap.pollerMode,
            snap.carAwake ? 1 : 0,
            snap.dataAgeS,
            snap.soc,
            snap.socActual,
            snap.powerKw,
            snap.voltageV,
            snap.currentA,
            snap.speedKmh,
            snap.odometerKm,
            snap.rangeEstKm,
            snap.tempBattery,
            snap.tempAmbient,
            snap.tempCabin,
            snap.charging ? 1 : 0,
            snap.chargePowerKw,
            pilotA,
            snap.lat,
            snap.lng,
            snap.elevationM,
            null,
          ),
      );
    }

    // --- keep the vehicle's odometer fresh ---
    // Guarded in memory as well as in SQL: the UPDATE below is a no-op when the
    // odometer has not moved, but it still costs a statement in the batch.
    if (snap.odometerKm !== null && snap.odometerKm !== gate.lastOdoKm) {
      gate.lastOdoKm = snap.odometerKm;
      stmts.push(
        db
          .prepare(
            `UPDATE vehicles SET odometer_km = ?1, updated_at = ?2
              WHERE id = ?3 AND (odometer_km IS NULL OR odometer_km < ?1)`,
          )
          .bind(snap.odometerKm, nowIso(), vehicleId),
      );
    }

    // --- trips ---
    if (result.startedDrive) {
      stmts.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO drives (
               id, vehicle_id, start_ts, start_ms, start_odo_km, start_soc,
               start_lat, start_lng, start_location, created_at
             ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)`,
          )
          .bind(
            result.startedDrive.id,
            vehicleId,
            new Date(result.startedDrive.startMs).toISOString(),
            result.startedDrive.startMs,
            result.startedDrive.startOdo,
            result.startedDrive.startSoc,
            result.startedDrive.startLat,
            result.startedDrive.startLng,
            result.startedDrive.startLocation,
            nowIso(),
          ),
      );
    }

    if (result.drivePoint && this.trip.drive) {
      stmts.push(
        db
          .prepare(
            `INSERT OR REPLACE INTO drive_points
               (drive_id, seq, ts_ms, lat, lng, speed_kmh, soc, elevation_m, power_kw)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)`,
          )
          .bind(
            this.trip.drive.id,
            this.trip.drive.pointCount - 1,
            result.drivePoint.tsMs,
            result.drivePoint.lat,
            result.drivePoint.lng,
            result.drivePoint.speedKmh,
            result.drivePoint.soc,
            result.drivePoint.elevationM,
            result.drivePoint.powerKw,
          ),
      );
    }

    if (result.finishedDrive) {
      const d = result.finishedDrive;
      const sum = summariseDrive(d, this.trip.packCapacityKwh);
      if (sum.worthKeeping) {
        stmts.push(
          db
            .prepare(
              `UPDATE drives SET
                 end_ts=?1, end_ms=?2, end_odo_km=?3, distance_km=?4, duration_s=?5,
                 end_soc=?6, energy_kwh=?7, energy_source=?8, efficiency_wh_km=?9,
                 avg_speed_kmh=?10, max_speed_kmh=?11, elevation_gain_m=?12,
                 elevation_loss_m=?13, temp_ambient_avg=?14, end_lat=?15, end_lng=?16,
                 end_location=?17, regen_kwh=?18
               WHERE id=?19`,
            )
            .bind(
              new Date(d.endMs).toISOString(),
              d.endMs,
              d.endOdo,
              sum.distanceKm,
              sum.durationS,
              d.endSoc,
              sum.energyKwh,
              sum.energySource,
              sum.efficiencyWhKm,
              sum.avgSpeedKmh,
              d.maxSpeed,
              d.elevGain,
              d.elevLoss,
              sum.tempAmbientAvg,
              d.endLat,
              d.endLng,
              d.endLocation,
              d.regenKwh,
              d.id,
            ),
        );
      } else {
        stmts.push(db.prepare(`DELETE FROM drives WHERE id = ?1`).bind(d.id));
      }
    }

    if (result.startedCharge) {
      const c = result.startedCharge;
      stmts.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO charges (
               id, vehicle_id, start_ts, start_ms, start_soc, start_odo_km,
               lat, lng, location, complete, created_at
             ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,0,?10)`,
          )
          .bind(
            c.id,
            vehicleId,
            new Date(c.startMs).toISOString(),
            c.startMs,
            c.startSoc,
            c.startOdo,
            c.lat,
            c.lng,
            c.location,
            nowIso(),
          ),
      );
    }

    if (result.chargePoint && this.trip.charge) {
      const p = result.chargePoint;
      stmts.push(
        db
          .prepare(
            `INSERT OR REPLACE INTO charge_points
               (charge_id, seq, ts_ms, power_kw, grid_power_kw, soc, voltage_v, current_a,
                pilot_a, temp_battery)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)`,
          )
          .bind(
            this.trip.charge.id,
            this.trip.charge.pointCount - 1,
            p.tsMs,
            p.powerKw,
            p.gridPowerKw,
            p.soc,
            p.voltageV,
            p.currentA,
            p.pilotA,
            p.tempBattery,
          ),
      );
    }

    if (result.finishedCharge) {
      const c = result.finishedCharge;
      const sum = summariseCharge(c, this.trip.packCapacityKwh);
      if (sum.worthKeeping) {
        const cost = await this.computeCost(userId, c.lat, c.lng, sum.addedKwhGrid ?? sum.addedKwhBattery, c.startMs, c.endMs);
        stmts.push(
          db
            .prepare(
              `UPDATE charges SET
                 end_ts=?1, end_ms=?2, end_soc=?3, end_odo_km=?4,
                 added_kwh_battery=?5, added_kwh_grid=?6, charger_efficiency=?7,
                 avg_power_kw=?8, max_power_kw=?9, max_pilot_a=?10, cable_capacity_a=?11,
                 duration_s=?12, interruption_reasons=?13, error_codes=?14,
                 derating_reasons=?15, cost=?16, currency=?17, tariff_location_id=?18,
                 complete=1
               WHERE id=?19`,
            )
            .bind(
              new Date(c.endMs).toISOString(),
              c.endMs,
              c.endSoc,
              c.endOdo,
              sum.addedKwhBattery,
              sum.addedKwhGrid,
              sum.chargerEfficiency,
              sum.avgPowerKw,
              c.maxPower,
              c.maxPilotA,
              c.cableCapacityA,
              sum.durationS,
              c.interruptionReasons,
              c.errorCodes,
              c.deratingReasons,
              cost?.cost ?? null,
              cost?.currency ?? null,
              cost?.locationId ?? null,
              c.id,
            ),
        );
      } else {
        stmts.push(db.prepare(`DELETE FROM charges WHERE id = ?1`).bind(c.id));
      }
    }

    await this.runBatch(stmts);
  }

  /** D1 caps batch size, so chunk rather than risk a silent truncation. */
  private async runBatch(stmts: D1PreparedStatement[]): Promise<void> {
    const CHUNK = 40;
    for (let i = 0; i < stmts.length; i += CHUNK) {
      await this.env.DB.batch(stmts.slice(i, i + CHUNK));
    }
  }

  /**
   * Works out what a charging session cost by finding the user's charging
   * location whose geofence contains the session, then walking the tariff
   * segments over the session's wall-clock span.
   */
  private async computeCost(
    userId: string,
    lat: number | null,
    lng: number | null,
    kwh: number,
    startMs: number,
    endMs: number,
  ): Promise<{ cost: number; currency: string; locationId: string } | null> {
    if (!kwh || kwh <= 0) return null;
    const locations = await this.env.DB.prepare(
      `SELECT id, lat, lng, radius_m, is_flat_rate, flat_rate, currency
         FROM charging_locations WHERE user_id = ?1`,
    )
      .bind(userId)
      .all<{
        id: string;
        lat: number | null;
        lng: number | null;
        radius_m: number;
        is_flat_rate: number;
        flat_rate: number | null;
        currency: string;
      }>();

    let chosen: (typeof locations.results)[number] | null = null;
    if (lat !== null && lng !== null) {
      for (const loc of locations.results) {
        if (loc.lat === null || loc.lng === null) continue;
        const R = 6_371_000;
        const toRad = (d: number) => (d * Math.PI) / 180;
        const dLat = toRad(loc.lat - lat);
        const dLng = toRad(loc.lng - lng);
        const s =
          Math.sin(dLat / 2) ** 2 +
          Math.cos(toRad(lat)) * Math.cos(toRad(loc.lat)) * Math.sin(dLng / 2) ** 2;
        if (2 * R * Math.asin(Math.sqrt(s)) <= loc.radius_m) {
          chosen = loc;
          break;
        }
      }
    }
    if (!chosen && locations.results.length === 1) chosen = locations.results[0];
    if (!chosen) return null;

    if (chosen.is_flat_rate && chosen.flat_rate !== null) {
      return { cost: kwh * chosen.flat_rate, currency: chosen.currency, locationId: chosen.id };
    }

    const segs = await this.env.DB.prepare(
      `SELECT start_min, end_min, rate FROM tariff_segments WHERE location_id = ?1`,
    )
      .bind(chosen.id)
      .all<{ start_min: number; end_min: number; rate: number }>();
    if (!segs.results.length) {
      return chosen.flat_rate !== null
        ? { cost: kwh * chosen.flat_rate, currency: chosen.currency, locationId: chosen.id }
        : null;
    }

    // Distribute the session energy across the tariff windows it spanned.
    const totalMs = Math.max(1, endMs - startMs);
    let cost = 0;
    let cursor = startMs;
    while (cursor < endMs) {
      const d = new Date(cursor);
      const minuteOfDay = d.getUTCHours() * 60 + d.getUTCMinutes();
      const seg =
        segs.results.find(
          (s) =>
            s.start_min <= s.end_min
              ? minuteOfDay >= s.start_min && minuteOfDay < s.end_min
              : minuteOfDay >= s.start_min || minuteOfDay < s.end_min,
        ) ?? segs.results[0];
      // Advance to the end of the current minute so we do not loop forever.
      const nextMinute = Math.floor(cursor / 60000) * 60000 + 60000;
      const sliceEnd = Math.min(endMs, nextMinute);
      cost += ((sliceEnd - cursor) / totalMs) * kwh * seg.rate;
      cursor = sliceEnd;
    }
    return { cost, currency: chosen.currency, locationId: chosen.id };
  }

  // -------------------------------------------------------------------------
  //  Minute aggregates
  // -------------------------------------------------------------------------

  private updateBucket(snap: Snapshot): void {
    const bucketMs = Math.floor(snap.ts / 60000) * 60000;
    const existing = this.bucket;
    if (!existing || existing.bucketMs !== bucketMs) {
      if (existing) void this.flushBucket(existing);
      this.bucket = {
        bucketMs,
        n: 0,
        socSum: 0, socN: 0, socMin: null, socMax: null,
        powerSum: 0, powerN: 0, powerMin: null, powerMax: null,
        speedSum: 0, speedN: 0, speedMax: null,
        tempBatterySum: 0, tempBatteryN: 0,
        tempAmbientSum: 0, tempAmbientN: 0,
        tempCabinSum: 0, tempCabinN: 0,
        v12Sum: 0, v12N: 0,
        chargePowerSum: 0, chargePowerN: 0,
        odometerMax: null,
        lat: null,
        lng: null,
      };
      return;
    }

    const cur = existing;
    cur.n += 1;
    const acc = (sumKey: keyof MinuteBucket, nKey: keyof MinuteBucket, v: number | null) => {
      if (v === null) return;
      (cur[sumKey] as number) += v;
      (cur[nKey] as number) += 1;
    };
    acc('socSum', 'socN', snap.soc);
    acc('powerSum', 'powerN', snap.powerKw);
    acc('speedSum', 'speedN', snap.speedKmh);
    acc('tempBatterySum', 'tempBatteryN', snap.tempBattery);
    acc('tempAmbientSum', 'tempAmbientN', snap.tempAmbient);
    acc('tempCabinSum', 'tempCabinN', snap.tempCabin);
    acc('v12Sum', 'v12N', snap.voltage12v);
    acc('chargePowerSum', 'chargePowerN', snap.chargePowerKw);

    if (snap.soc !== null) {
      cur.socMin = cur.socMin === null ? snap.soc : Math.min(cur.socMin, snap.soc);
      cur.socMax = cur.socMax === null ? snap.soc : Math.max(cur.socMax, snap.soc);
    }
    if (snap.powerKw !== null) {
      cur.powerMin = cur.powerMin === null ? snap.powerKw : Math.min(cur.powerMin, snap.powerKw);
      cur.powerMax = cur.powerMax === null ? snap.powerKw : Math.max(cur.powerMax, snap.powerKw);
    }
    if (snap.speedKmh !== null) {
      cur.speedMax = cur.speedMax === null ? snap.speedKmh : Math.max(cur.speedMax, snap.speedKmh);
    }
    if (snap.odometerKm !== null) {
      cur.odometerMax =
        cur.odometerMax === null ? snap.odometerKm : Math.max(cur.odometerMax, snap.odometerKm);
    }
    if (snap.lat !== null && snap.lng !== null) {
      cur.lat = snap.lat;
      cur.lng = snap.lng;
    }
  }

  private async flushBucket(b: MinuteBucket): Promise<void> {
    if (!this.meta || b.n === 0) return;
    const avg = (sum: number, n: number) => (n > 0 ? sum / n : null);
    await this.env.DB.prepare(
      `INSERT INTO telemetry_1m (
         vehicle_id, bucket_ms, n, soc_avg, soc_min, soc_max, power_avg, power_min, power_max,
         speed_avg, speed_max, temp_battery_avg, temp_ambient_avg, temp_cabin_avg,
         voltage_12v_avg, charge_power_avg, odometer_max, lat, lng
       ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19)
       ON CONFLICT(vehicle_id, bucket_ms) DO UPDATE SET
         n = n + excluded.n,
         soc_avg = excluded.soc_avg, soc_min = MIN(soc_min, excluded.soc_min),
         soc_max = MAX(soc_max, excluded.soc_max),
         power_avg = excluded.power_avg, power_min = MIN(power_min, excluded.power_min),
         power_max = MAX(power_max, excluded.power_max),
         speed_avg = excluded.speed_avg, speed_max = MAX(speed_max, excluded.speed_max),
         temp_battery_avg = excluded.temp_battery_avg,
         temp_ambient_avg = excluded.temp_ambient_avg,
         temp_cabin_avg = excluded.temp_cabin_avg,
         voltage_12v_avg = excluded.voltage_12v_avg,
         charge_power_avg = excluded.charge_power_avg,
         odometer_max = MAX(odometer_max, excluded.odometer_max),
         lat = excluded.lat, lng = excluded.lng`,
    )
      .bind(
        this.meta.vehicleId,
        b.bucketMs,
        b.n,
        avg(b.socSum, b.socN),
        b.socMin,
        b.socMax,
        avg(b.powerSum, b.powerN),
        b.powerMin,
        b.powerMax,
        avg(b.speedSum, b.speedN),
        b.speedMax,
        avg(b.tempBatterySum, b.tempBatteryN),
        avg(b.tempAmbientSum, b.tempAmbientN),
        avg(b.tempCabinSum, b.tempCabinN),
        avg(b.v12Sum, b.v12N),
        avg(b.chargePowerSum, b.chargePowerN),
        b.odometerMax,
        b.lat,
        b.lng,
      )
      .run();
  }

  // -------------------------------------------------------------------------
  //  R2 archive
  // -------------------------------------------------------------------------

  private async flushArchive(): Promise<void> {
    if (!this.meta || this.archive.length === 0) return;
    const rows = this.archive;
    this.archive = [];
    const key = `raw/${this.meta.vehicleId}/${new Date(rows[0].ts).toISOString().slice(0, 13)}/${this.meta.archiveSeq++}.ndjson`;
    const body = rows.map((r) => JSON.stringify({ ts: r.ts, m: r.m })).join('\n') + '\n';
    try {
      await this.env.ARCHIVE.put(key, body, {
        httpMetadata: { contentType: 'application/x-ndjson' },
      });
    } catch (err) {
      console.error('archive failed', err);
      // Put the rows back so we retry on the next flush instead of losing data.
      this.archive = rows.concat(this.archive).slice(-ARCHIVE_FLUSH_ROWS);
    }
  }

  // -------------------------------------------------------------------------
  //  WebSocket fan-out
  // -------------------------------------------------------------------------

  private handleStream(request: Request): Response {
    const upgrade = request.headers.get('Upgrade');
    if (upgrade !== 'websocket') return new Response('expected websocket', { status: 426 });

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);

    // Send the current state immediately so a fresh tab is not empty.
    void this.currentSnapshot().then((snap) => {
      if (!snap) return;
      try {
        server.send(JSON.stringify({ type: 'snapshot', snapshot: snap, freshness: freshness(snap) }));
      } catch {
        /* socket already gone */
      }
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  private broadcast(snap: Snapshot): void {
    const payload = JSON.stringify({
      type: 'snapshot',
      snapshot: snap,
      freshness: freshness(snap),
    });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {
        /* closed sockets are cleaned up by the runtime */
      }
    }
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // The only client->server message we accept is a ping.
    if (typeof message === 'string' && message === 'ping') {
      try {
        ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
      } catch {
        /* ignore */
      }
    }
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  }

  // -------------------------------------------------------------------------
  //  Alarm: flush the pending minute bucket and archive periodically
  // -------------------------------------------------------------------------

  override async alarm(): Promise<void> {
    await this.load();
    if (this.bucket && Date.now() - this.bucket.bucketMs >= 120_000) {
      const b = this.bucket;
      this.bucket = null;
      await this.flushBucket(b);
    }
    if (this.archive.length > 0) await this.flushArchive();
    await this.persist();
    await this.ctx.storage.setAlarm(Date.now() + 300_000);
  }
}
