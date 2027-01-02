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
import { buildSnapshot, freshness, isLive } from './metrics';
import { deriveStatus } from './status';
import { computeChargeCost, type CostResult } from './cost';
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

/** One batch's D1 work, kept until it is known to have landed. */
interface PendingWrite {
  snap: Snapshot;
  result: ReturnType<typeof step>;
}

/**
 * Everything this object persists, in one key.
 *
 * `ctx.storage.put({a, b, c})` is billed as if each key had been written
 * individually, so the old seven-key put cost seven rows. One key costs one.
 *
 * The raw archive is deliberately absent. At 2000 rows it outgrew the 2 MB
 * per-key limit, and it is the only piece that is cheap to lose: the same
 * samples are in `telemetry_samples` at lower resolution, and it is written
 * to R2 every `ARCHIVE_FLUSH_ROWS` rows anyway.
 */
interface PersistedState {
  meta: Meta | null;
  raw: Record<string, string>;
  trip: TripState;
  bucket: MinuteBucket | null;
  gate: WriteGate;
  pending: PendingWrite[];
}

const STATE_KEY = 'state';

/** Only batches that change the drive/charge state need retrying. */
function hasStateEvents(r: ReturnType<typeof step>): boolean {
  return Boolean(
    r.finishedDrive || r.finishedCharge || r.startedDrive ||
    r.startedCharge || r.drivePoint || r.chargePoint,
  );
}

/** A drive or charge beginning or ending: a handful a day, always worth a write. */
function isSessionBoundary(r: ReturnType<typeof step>): boolean {
  return Boolean(r.startedDrive || r.finishedDrive || r.startedCharge || r.finishedCharge);
}

const MAX_PENDING = 20;

/**
 * R2 archive batching. Small on purpose: the rows live in memory only, so this
 * bounds how much can be lost if the object is evicted between flushes.
 */
const ARCHIVE_FLUSH_ROWS = 200;

/**
 * How often this object's own state is written back to its storage.
 *
 * This is the number that decides whether the account survives a day. The
 * Workers Free plan allows 100,000 rows written per day across the whole
 * account, and persisting seven keys on every batch -- as this used to --
 * costs a single vehicle 300k-1.8M rows a day. Once that quota is gone every
 * ingest fails with "Exceeded allowed rows read or written in Durable Objects
 * free tier", the bridge retries forever, and its queue overflows and drops
 * telemetry.
 *
 * A parked car needs almost none of this. With the car locked the module
 * cannot read anything new from the OBD gateway for around half an hour, so
 * the batches it sends in between carry no information at all -- they only
 * prove that the module is still connected. Writing storage on those is pure
 * waste. A car that is actually awake and talking to the module still gets the
 * short interval, so an open drive or charge keeps its accumulated state.
 */
const LIVE_PERSIST_MS = 10_000;
const IDLE_PERSIST_MS = 5 * 60_000;

/** Same reasoning for the R2 archive: an idle car sends hundreds of identical deltas an hour. */
const IDLE_ARCHIVE_MS = 5 * 60_000;

/**
 * A parked car's heartbeat row into `telemetry_samples`. The module refreshes
 * what it can read from a sleeping car roughly every half hour, so a
 * "nothing changed" sample every five minutes records six identical rows per
 * real observation. A change is still written immediately either way -- this
 * only governs how often we record that we were alive.
 */
const IDLE_SAMPLE_HEARTBEAT_MS = 30 * 60_000;

/** Alarm cadence: flush a quiet car's pending minute bucket and raw archive. */
const ALARM_INTERVAL_MS = 300_000;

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
 * publishing values that wobble in the last digit, so exact equality would
 * still produce a row every two seconds. The steps are chosen to be below what
 * any chart or badge can show.
 *
 * Fields deliberately absent, all for the same reason -- their noise is larger
 * than any step that would still be meaningful:
 *
 *  * `elevationM`. Measured on the live car, a parked i3's GNSS altitude wanders
 *    across a 14 m span (6.5 to 20.5 m) while nothing about the car changes.
 *    A 2 m step put that in eight buckets and flipped between them on almost
 *    every batch, which defeated the whole mechanism: 65 rows in ten minutes
 *    for a car that was asleep. No coarser step fixes it either -- a 25 m step
 *    still straddles the observed range. Altitude is simply not a signal worth
 *    gating a write on. `step()` still integrates elevation gain and loss at
 *    full precision, so drive summaries are unaffected, and while the car is
 *    moving the odometer and coordinates already earn a row on every batch.
 *
 *  * `current12v`, `gpsSq`, `satCount`, `cabinIntake`, `tripConsumptionWhKm`.
 *    All are stored (migration 0004) but all wobble on a parked car. They ride
 *    along on rows that some other field already earned, which costs nothing,
 *    instead of earning rows of their own.
 *
 * `voltage12v` is now watched, at a coarse 0.5 V. `telemetry_samples` gained a
 * `voltage_12v` column in migration 0004, and the rail idles at 12.67-12.75 V,
 * so anything finer than 0.5 V would straddle the idle value and rewrite the
 * row on almost every batch -- the same trap `latestKey` documents.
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
  chargePowerKw: 0.05,
  pilotA: 0.5,
  lat: 0.0001,
  lng: 0.0001,
  // Second-tier readings (migration 0004). Every one of these is either slow
  // (temperatures, SoH) or only moves while the car is already earning rows
  // (trip counters, consumption), so watching them cannot raise the write
  // rate of a parked car.
  voltage12v: 0.5,
  soh: 1,
  tempMotor: 1,
  tempCharger: 1,
  tempInverter: 1,
  consumptionWhKm: 50,
  tripKm: 0.5,
  energyUsedKwh: 0.1,
};

/**
 * A compact fingerprint of everything `telemetry_samples` actually stores.
 *
 * Two snapshots with the same key would produce two rows that differ only in
 * `ts_ms`, so the second one is not worth a write. Note this is *not* the
 * state machine's input: `step()` still sees every batch, so drive and charge
 * detection, power integration and the minute aggregates are unaffected. Only
 * storage is thinned.
 *
 * Every entry here must be a column of `telemetry_samples`; see `QUANTUM` for
 * the two that are deliberately left out and why.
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
    q(s.chargePowerKw, 'chargePowerKw'),
    q(pilotA, 'pilotA'),
    q(s.lat, 'lat'),
    q(s.lng, 'lng'),
    q(s.voltage12v, 'voltage12v'),
    q(s.soh, 'soh'),
    q(s.tempMotor, 'tempMotor'),
    q(s.tempCharger, 'tempCharger'),
    q(s.tempInverter, 'tempInverter'),
    q(s.consumptionWhKm, 'consumptionWhKm'),
    q(s.tripKm, 'tripKm'),
    q(s.energyUsedKwh, 'energyUsedKwh'),
  ].join('|');
}

/**
 * A fingerprint for the dashboard's hot row. Coarser than `sampleKey` on
 * purpose: `telemetry_latest` is a single upserted row read by the status card,
 * so it only needs to move when something a user could notice has moved.
 *
 * `voltage12v` is deliberately at whole volts rather than tenths. The live car
 * idles at 12.74 V and its rail wobbles between roughly 12.67 and 12.75, so one
 * decimal put the rounding boundary at 12.75 -- exactly where the rail sits.
 * `latestKey` flipped on most batches and the hot row was rewritten nearly
 * every time, which is ~28,000 pointless upserts a day for a 0.05 V wobble no
 * one can see. At whole volts the boundary is at 12.5/13.5, well clear of it.
 *
 * This does not cost any precision on the dashboard: `/latest` is served from
 * this object's in-memory snapshot, and `telemetry_latest` is only the fallback
 * for when that is unavailable.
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
    s.chargePhase,
    s.chargePlugged === null ? '~' : s.chargePlugged ? 1 : 0,
    // Locks and doors live inside `payload`, not in typed columns. Without
    // these keys the hot row would not refresh until the 1-minute heartbeat,
    // so opening a door would take up to a minute to appear on the dashboard.
    s.locked === null ? '~' : s.locked ? 1 : 0,
    (Object.keys(s.doors) as Array<keyof typeof s.doors>)
      .map((k) => (s.doors[k] === null ? '~' : s.doors[k] ? 1 : 0))
      .join(''),
    s.gpsLock === null ? '~' : s.gpsLock ? 1 : 0,
    r(s.pilotA, 1),
    r(s.gridPowerKw, 2),
    r(s.soc, 0),
    r(s.powerKw, 1),
    r(s.speedKmh, 0),
    r(s.odometerKm, 1),
    r(s.rangeEstKm, 0),
    r(s.tempBattery, 0),
    r(s.tempAmbient, 0),
    r(s.tempCabin, 0),
    r(s.voltage12v, 0),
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
  /**
   * A D1 write that did not land yet. See `flushPending`: the trip state
   * machine advances before D1 is written, so a failed write must not silently
   * drop a drive/charge finalisation.
   */
  private pending: PendingWrite[] = [];

  /**
   * In-memory only, so they cost nothing to keep: when storage was last
   * written, when the R2 archive was last appended to, and the fingerprint of
   * the last frame pushed to browsers.
   */
  private loaded = false;
  private lastPersistMs = 0;
  private lastArchiveMs = 0;
  private lastBroadcastKey: string | null = null;

  private async load(): Promise<void> {
    if (this.loaded) return;

    const stored = await this.ctx.storage.get<PersistedState>(STATE_KEY);
    if (stored) {
      this.meta = stored.meta ?? null;
      this.raw = stored.raw ?? {};
      this.trip = stored.trip ?? emptyTripState();
      this.bucket = stored.bucket ?? null;
      this.gate = { ...this.gate, ...(stored.gate ?? {}) };
      this.pending = Array.isArray(stored.pending) ? stored.pending : [];
    } else {
      // Objects written by the previous revision kept one key per field. Read
      // them once so deploying this cannot silently reset an open drive or
      // charge, migrate to `state`, and only then drop the old keys -- deleting
      // first would lose the state if the object were evicted in between.
      const legacy = await Promise.all([
        this.ctx.storage.get<Meta>('meta'),
        this.ctx.storage.get<Record<string, string>>('raw'),
        this.ctx.storage.get<TripState>('trip'),
        this.ctx.storage.get<MinuteBucket>('bucket'),
        this.ctx.storage.get<WriteGate>('gate'),
        this.ctx.storage.get<PendingWrite[]>('pending'),
        this.ctx.storage.get<Array<{ ts: number; m: Record<string, string> }>>('archive'),
      ]);
      const [meta, raw, trip, bucket, gate, pending, archive] = legacy;
      this.meta = meta ?? null;
      this.raw = raw ?? {};
      this.trip = trip ?? emptyTripState();
      this.bucket = bucket ?? null;
      if (gate) this.gate = { ...this.gate, ...gate };
      this.pending = Array.isArray(pending) ? pending : [];
      // Carry the not-yet-archived rows into memory rather than dropping them
      // with the old key: they are still owed to R2, and the next flush (or the
      // alarm) will write them out.
      this.archive = Array.isArray(archive) ? archive : [];

      if (meta || raw || trip || bucket || gate || pending || archive) {
        await this.persist();
        await this.ctx.storage.delete([
          'meta', 'raw', 'trip', 'bucket', 'gate', 'pending', 'archive',
        ]);
        // Now that the old keys are gone the rows only exist in memory, so get
        // them to R2 straight away rather than waiting for the next batch.
        if (this.archive.length > 0) await this.flushArchive();
      }
    }
    this.loaded = true;

    // `alarm()` reschedules itself but nothing ever started it, so a car that
    // went quiet left its last minute bucket and its raw archive unflushed
    // forever. Start it here, once per object.
    if (!(await this.ctx.storage.getAlarm())) {
      await this.ctx.storage.setAlarm(Date.now() + ALARM_INTERVAL_MS);
    }
  }

  private async persist(): Promise<void> {
    await this.ctx.storage.put(STATE_KEY, {
      meta: this.meta,
      raw: this.raw,
      trip: this.trip,
      bucket: this.bucket,
      gate: this.gate,
      pending: this.pending,
    } satisfies PersistedState);
    this.lastPersistMs = Date.now();
  }

  /**
   * Writes storage only when it is worth it: immediately on a session
   * boundary or when a D1 write has failed and left an unlanded event behind,
   * otherwise on the live or idle interval.
   */
  private async maybePersist(live: boolean, force: boolean): Promise<void> {
    const interval = live ? LIVE_PERSIST_MS : IDLE_PERSIST_MS;
    if (!force && Date.now() - this.lastPersistMs < interval) return;
    await this.persist();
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
    if (url.pathname === '/latest' || url.pathname === '/status') {
      const snap = await this.currentSnapshot();
      if (!snap) return Response.json({ snapshot: null, status: null });
      const fresh = freshness(snap);
      const status = deriveStatus(snap, fresh);
      return url.pathname === '/status'
        ? Response.json({ status })
        : Response.json({ snapshot: snap, freshness: fresh, status });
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
        // A retried batch is a good opportunity to land a D1 write that failed
        // on the first attempt (e.g. the Free-tier daily write quota).
        await this.flushPending();
        return Response.json({ ok: true, duplicate: true });
      }
      console.warn('ingest sequence restarted, re-anchoring', {
        vehicleId: meta.vehicleId,
        lastSeq: this.trip.lastSeq,
        seq: body.batch.seq,
      });
    }
    this.trip.lastSeq = body.batch.seq;
    await this.flushPending();

    const dtMs = meta.lastTs > 0 ? Math.max(0, body.batch.ts - meta.lastTs) : 0;
    meta.lastTs = body.batch.ts;

    const snap = buildSnapshot(body.batch.metrics, body.batch.ts, this.raw);
    this.raw = snap.raw;

    const result = step(this.trip, snap, dtMs);
    this.trip = result.state;

    const live = isLive(snap);

    // Archive the delta before we mutate anything else.
    const delta: Record<string, string> = {};
    for (const m of body.batch.metrics) delta[m.n] = m.v;
    // Only a live car is archived per batch. With the car locked the module
    // cannot read anything new from the OBD gateway for around half an hour,
    // so an idle car sends hundreds of identical deltas an hour and recording
    // every one of them is pure R2 volume.
    if (live || Date.now() - this.lastArchiveMs >= IDLE_ARCHIVE_MS) {
      this.archive.push({ ts: body.batch.ts, m: delta });
      this.lastArchiveMs = Date.now();
    }

    if (hasStateEvents(result)) {
      this.pending.push({ snap, result });
      // A quota outage can outlast many events. Keep the most recent ones and
      // log the loss rather than letting DO storage grow without bound.
      if (this.pending.length > MAX_PENDING) {
        console.warn('pending D1 events overflowed, dropping oldest', {
          vehicleId: meta.vehicleId,
          dropped: this.pending.length - MAX_PENDING,
        });
        this.pending.splice(0, this.pending.length - MAX_PENDING);
      }
      await this.flushPending();
    } else {
      // Heartbeat-only batches are safe to drop: the next sample or the
      // heartbeat threshold refreshes the same rows.
      await this.writeToD1(snap, result).catch((err) => {
        console.error('D1 heartbeat write failed (ignored)', err);
      });
    }
    this.updateBucket(snap);
    this.broadcast(snap);

    if (this.archive.length >= ARCHIVE_FLUSH_ROWS) await this.flushArchive();

    // Storage is written on a session boundary, whenever a D1 write failed and
    // left an unlanded event behind (that event has to survive an eviction or
    // the drive/charge stays orphaned with `complete=0`), and otherwise on the
    // live or idle interval. It used to be written on every batch -- seven
    // rows each time -- which is what exhausted the Free plan's 100k daily
    // row-write quota and took ingest down entirely.
    await this.maybePersist(live, isSessionBoundary(result) || this.pending.length > 0);

    return Response.json({
      ok: true,
      live: snap.pollerMode === null ? null : snap.pollerMode > 0,
      pending: this.pending.length,
    });
  }

  /**
   * Retries the last D1 write until it succeeds. Safe to call on every batch:
   * the statements are INSERT OR IGNORE / INSERT OR REPLACE / idempotent UPDATEs.
   *
   * On failure we roll the write-elision gate back too, so the retry cannot
   * conclude "that row was already written" from a gate that moved forward
   * just before the batch failed.
   *
   * Only the failure path writes storage. A drained `pending` needs no write --
   * the event is already in D1 -- and persisting after every successful item is
   * what used to burn the daily row-write quota during a drive, where a point
   * lands on almost every batch. A retained item is different: it is the one
   * thing that has to survive an eviction, or a finished drive or charge stays
   * orphaned with `complete=0` forever.
   */
  private async flushPending(): Promise<void> {
    while (this.pending.length > 0) {
      const item = this.pending[0];
      const gateBefore = { ...this.gate };
      try {
        await this.writeToD1(item.snap, item.result);
        this.pending.shift();
      } catch (err) {
        this.gate = gateBefore;
        console.error('D1 write failed; event retained for the next batch', err);
        await this.persist();
        return;
      }
    }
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
    // A parked car's sample heartbeat is stretched to the module's real refresh
    // cadence (see IDLE_SAMPLE_HEARTBEAT_MS): a locked car yields nothing new
    // for around half an hour, so a five-minute "still here" row records the
    // same observation six times. A genuine change is written immediately
    // either way -- only the heartbeat moves.
    const sampleHeartbeat = isLive(snap) ? SAMPLE_HEARTBEAT_MS : IDLE_SAMPLE_HEARTBEAT_MS;
    const writeSample = sKey !== gate.lastSampleKey || snap.ts - gate.lastSampleMs >= sampleHeartbeat;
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
               lat, lng, elevation_m,
               consumption_wh_km, temp_motor, temp_charger, temp_inverter, soh, voltage_12v,
               current_12v, trip_km, trip_consumption_wh_km, energy_used_kwh, gps_sq,
               sat_count, cabin_intake, payload
             ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,
                       ?21,?22,?23,?24,?25,?26,?27,?28,?29,?30,?31,?32,?33,?34,?35,?36,?37)`,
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
            snap.consumptionWhKm,
            snap.tempMotor,
            snap.tempCharger,
            snap.tempInverter,
            snap.soh,
            snap.voltage12v,
            snap.current12v,
            snap.tripKm,
            snap.tripConsumptionWhKm,
            snap.energyUsedKwh,
            snap.gpsSq,
            snap.satCount,
            snap.cabinIntake,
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
        const cost = await this.computeCost({
          userId,
          vehicleId,
          chargeId: c.id,
          lat: c.lat,
          lng: c.lng,
          locationName: c.location,
          // Battery-side energy matches the kWh the UI shows and the power curve.
          kwh: sum.addedKwhBattery ?? sum.addedKwhGrid,
          startMs: c.startMs,
          endMs: c.endMs,
        });
        stmts.push(
          db
            .prepare(
              `UPDATE charges SET
                 end_ts=?1, end_ms=?2, end_soc=?3, end_odo_km=?4,
                 added_kwh_battery=?5, added_kwh_grid=?6, charger_efficiency=?7,
                 avg_power_kw=?8, max_power_kw=?9, max_pilot_a=?10, cable_capacity_a=?11,
                 duration_s=?12, interruption_reasons=?13, error_codes=?14,
                 derating_reasons=?15, cost=?16, currency=?17, tariff_location_id=?18,
                 cost_breakdown=?19, complete=1
               WHERE id=?20`,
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
              cost ? JSON.stringify(cost.breakdown) : null,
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
   * Works out what a charging session cost. The tariff rules live in
   * `worker/cost.ts` so the read API can use exactly the same calculation for
   * legacy rows whose cost was never written.
   */
  private async computeCost(input: {
    userId: string;
    vehicleId: string;
    chargeId: string;
    lat: number | null;
    lng: number | null;
    locationName: string | null;
    kwh: number;
    startMs: number;
    endMs: number;
  }): Promise<{ cost: number; currency: string; locationId: string; breakdown: CostResult['breakdown'] } | null> {
    const result = await computeChargeCost(this.env, input);
    return result
      ? {
          cost: result.cost,
          currency: result.currency,
          locationId: result.locationId,
          breakdown: result.breakdown,
        }
      : null;
  }

  // -------------------------------------------------------------------------
  //  Minute aggregates
  // -------------------------------------------------------------------------

  private updateBucket(snap: Snapshot): void {
    const bucketMs = Math.floor(snap.ts / 60000) * 60000;
    const existing = this.bucket;
    if (!existing || existing.bucketMs !== bucketMs) {
      // A rejected promise here would surface as an unhandled rejection in the
      // object rather than being logged where it can be seen.
      if (existing) {
        void this.flushBucket(existing).catch((err) => {
          console.error('minute bucket flush failed', err);
        });
      }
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
        consumptionSum: 0, consumptionN: 0,
        tempMotorSum: 0, tempMotorN: 0,
        tempChargerSum: 0, tempChargerN: 0,
        tempInverterSum: 0, tempInverterN: 0,
        sohSum: 0, sohN: 0,
        current12vSum: 0, current12vN: 0,
        tripConsumptionSum: 0, tripConsumptionN: 0,
        gpsSqSum: 0, gpsSqN: 0,
        satCountSum: 0, satCountN: 0,
        elevationSum: 0, elevationN: 0,
        tripMax: null,
        energyUsedMax: null,
        cabinIntake: null,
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
    acc('tempMotorSum', 'tempMotorN', snap.tempMotor);
    acc('tempChargerSum', 'tempChargerN', snap.tempCharger);
    acc('tempInverterSum', 'tempInverterN', snap.tempInverter);
    acc('sohSum', 'sohN', snap.soh);
    acc('current12vSum', 'current12vN', snap.current12v);
    acc('tripConsumptionSum', 'tripConsumptionN', snap.tripConsumptionWhKm);
    acc('gpsSqSum', 'gpsSqN', snap.gpsSq);
    acc('satCountSum', 'satCountN', snap.satCount);
    acc('elevationSum', 'elevationN', snap.elevationM);
    // `v.b.consumption` reads 0 whenever the car is parked, so averaging those
    // in would report a permanent zero. Only live batches count towards it.
    if (isLive(snap)) acc('consumptionSum', 'consumptionN', snap.consumptionWhKm);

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
    // Monotonic trip counters: the highest value in the minute, not an average.
    // They reset when the trip is cleared, so a chart has to read a drop as a
    // reset rather than as data.
    if (snap.tripKm !== null) {
      cur.tripMax = cur.tripMax === null ? snap.tripKm : Math.max(cur.tripMax, snap.tripKm);
    }
    if (snap.energyUsedKwh !== null) {
      cur.energyUsedMax =
        cur.energyUsedMax === null
          ? snap.energyUsedKwh
          : Math.max(cur.energyUsedMax, snap.energyUsedKwh);
    }
    // A string cannot be averaged; keep the last non-empty value of the minute.
    if (snap.cabinIntake) cur.cabinIntake = snap.cabinIntake;
  }

  private async flushBucket(b: MinuteBucket): Promise<void> {
    if (!this.meta || b.n === 0) return;
    const avg = (sum: number, n: number) => (n > 0 ? sum / n : null);
    await this.env.DB.prepare(
      `INSERT INTO telemetry_1m (
         vehicle_id, bucket_ms, n, soc_avg, soc_min, soc_max, power_avg, power_min, power_max,
         speed_avg, speed_max, temp_battery_avg, temp_ambient_avg, temp_cabin_avg,
         voltage_12v_avg, charge_power_avg, odometer_max, lat, lng,
         consumption_avg, temp_motor_avg, temp_charger_avg, temp_inverter_avg, soh_avg,
         current_12v_avg, trip_max, trip_consumption_avg, energy_used_max, gps_sq_avg,
         sat_count_avg, elevation_avg, cabin_intake
       ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,
                 ?20,?21,?22,?23,?24,?25,?26,?27,?28,?29,?30,?31,?32)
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
         lat = excluded.lat, lng = excluded.lng,
         consumption_avg = excluded.consumption_avg,
         temp_motor_avg = excluded.temp_motor_avg,
         temp_charger_avg = excluded.temp_charger_avg,
         temp_inverter_avg = excluded.temp_inverter_avg,
         soh_avg = excluded.soh_avg,
         current_12v_avg = excluded.current_12v_avg,
         trip_max = MAX(trip_max, excluded.trip_max),
         trip_consumption_avg = excluded.trip_consumption_avg,
         energy_used_max = MAX(energy_used_max, excluded.energy_used_max),
         gps_sq_avg = excluded.gps_sq_avg,
         sat_count_avg = excluded.sat_count_avg,
         elevation_avg = excluded.elevation_avg,
         cabin_intake = COALESCE(excluded.cabin_intake, cabin_intake)`,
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
        avg(b.consumptionSum, b.consumptionN),
        avg(b.tempMotorSum, b.tempMotorN),
        avg(b.tempChargerSum, b.tempChargerN),
        avg(b.tempInverterSum, b.tempInverterN),
        avg(b.sohSum, b.sohN),
        avg(b.current12vSum, b.current12vN),
        b.tripMax,
        avg(b.tripConsumptionSum, b.tripConsumptionN),
        b.energyUsedMax,
        avg(b.gpsSqSum, b.gpsSqN),
        avg(b.satCountSum, b.satCountN),
        avg(b.elevationSum, b.elevationN),
        b.cabinIntake,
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
    // Keyed by the first row's timestamp rather than a counter kept in `meta`.
    // The counter was only persisted on the same throttled schedule as
    // everything else, so an eviction reset it and the next flush overwrote a
    // real archive object. The timestamp is unique per flush by construction.
    const key = `raw/${this.meta.vehicleId}/${new Date(rows[0].ts).toISOString().slice(0, 13)}/${rows[0].ts}.ndjson`;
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
        const fresh = freshness(snap);
        server.send(
          JSON.stringify({
            type: 'snapshot',
            snapshot: snap,
            freshness: fresh,
            status: deriveStatus(snap, fresh),
          }),
        );
      } catch {
        /* socket already gone */
      }
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  private broadcast(snap: Snapshot): void {
    // An unchanged snapshot is not worth pushing. A parked car publishes the
    // same metrics hundreds of times an hour, and serialising the whole raw map
    // for every socket on every one of them is pure CPU and bandwidth. A coarse
    // minute bucket is folded into the fingerprint so a completely static car
    // still gets a frame every minute -- the client renders staleness from the
    // snapshot's `ts`, so the stream must not look frozen -- while anything
    // that actually changed goes out on the batch it changed on.
    const key = `${latestKey(snap)}|${Math.floor(snap.ts / 60_000)}`;
    if (key === this.lastBroadcastKey) return;
    this.lastBroadcastKey = key;

    const fresh = freshness(snap);
    const payload = JSON.stringify({
      type: 'snapshot',
      snapshot: snap,
      freshness: fresh,
      status: deriveStatus(snap, fresh),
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

  /**
   * Started by `load()` on a cold object. Without it a car that goes quiet
   * leaves its last minute bucket and its raw archive unflushed forever, and a
   * D1 event retained during a quota outage waits for the car to move again
   * rather than for the quota to reset.
   *
   * Costs two rows written per firing (`persist` plus `setAlarm`), so at five
   * minutes that is ~576 a day against the 100k daily allowance.
   */
  override async alarm(): Promise<void> {
    await this.load();
    await this.flushPending();
    if (this.bucket && Date.now() - this.bucket.bucketMs >= 120_000) {
      const b = this.bucket;
      this.bucket = null;
      await this.flushBucket(b).catch((err) => {
        console.error('minute bucket flush failed', err);
      });
    }
    if (this.archive.length > 0) await this.flushArchive();
    await this.persist();
    await this.ctx.storage.setAlarm(Date.now() + ALARM_INTERVAL_MS);
  }
}
