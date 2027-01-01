/** Shared types for the OVMS Mate Worker. */

import type { ChargePhase, DoorMap } from './status';

export interface Env {
  // bindings
  DB: D1Database;
  KV: KVNamespace;
  ARCHIVE: R2Bucket;
  VEHICLE_STATE: DurableObjectNamespace;
  /** Runs the password KDF, which needs more CPU than a Free Worker can spend. */
  PASSWORD_HASHER: DurableObjectNamespace;
  EMAIL: SendEmail;
  ASSETS: Fetcher;

  // vars
  ENVIRONMENT: string;
  APP_NAME: string;
  APP_URL: string;
  EMAIL_FROM: string;
  SESSION_TTL_SECONDS: string;
  AUTH_TOKEN_TTL_SECONDS: string;
  RAW_RETENTION_DAYS: string;
  /** How long minute aggregates are kept. Defaults to ten years. */
  AGG_RETENTION_DAYS?: string;
  PASSWORD_ITERATIONS: string;
  /** Comma-separated list of administrator email addresses. */
  ADMIN_EMAILS?: string;
  /**
   * What we tell a module to connect to. These exist because the internal test
   * runs over clear text while the module TLS problem is unsolved: flipping
   * them back to 18883/true must not require a code change.
   */
  MQTT_PUBLIC_HOST?: string;
  MQTT_PUBLIC_PORT?: string;
  MQTT_PUBLIC_TLS?: string;

  // secrets
  PASSWORD_PEPPER: string;
  DATA_KEY: string;
  INGEST_HMAC_KEY: string;
  /**
   * Tencent Location Service key, used only by the `/_TMapService` proxy so
   * the browser SDK can render the zh-CN map without ever holding a key.
   * Absent means the map is not configured; the SPA says so instead of
   * showing a blank canvas.
   */
  TMAP_KEY?: string;
}

export interface SessionUser {
  id: string;
  email: string;
  emailVerifiedAt: string | null;
}

/** A single metric as published by the OVMS module over MQTT. */
export interface IngestMetric {
  /** metric name with dots, e.g. "v.b.soc" */
  n: string;
  /** raw string value exactly as published by OVMS */
  v: string;
}

export interface IngestBatch {
  /** MQTT tenant id == MQTT username == topic segment */
  tenant: string;
  /** epoch millis when the bridge received the batch */
  ts: number;
  /** monotonic per-tenant sequence, used for replay protection */
  seq: number;
  metrics: IngestMetric[];
}

export interface IngestRequest {
  batches: IngestBatch[];
}

/** Normalised, typed view of an OVMS metric snapshot. */
export interface Snapshot {
  ts: number;
  pollerMode: number | null;
  carAwake: boolean;
  carOn: boolean;
  obdAlive: boolean | null;
  dataAgeS: number | null;
  v3Connected: boolean | null;
  soc: number | null;
  socActual: number | null;
  rangeEstKm: number | null;
  odometerKm: number | null;
  speedKmh: number | null;
  powerKw: number | null;
  voltageV: number | null;
  currentA: number | null;
  voltage12v: number | null;
  tempBattery: number | null;
  tempAmbient: number | null;
  tempCabin: number | null;
  // --- second-tier readings -------------------------------------------------
  // These are shown on the dashboard and were previously kept only in `raw`
  // (so in `telemetry_latest.payload` and the R2 archive). They now have typed
  // columns in `telemetry_samples` / `telemetry_1m` as well.
  /** `v.b.consumption`, Wh/km. Reads 0 whenever the car is parked. */
  consumptionWhKm: number | null;
  tempMotor: number | null;
  tempCharger: number | null;
  tempInverter: number | null;
  /** `v.b.soh`, percent. */
  soh: number | null;
  /** `v.b.12v.current`, amps. Noisy: never used to gate a write. */
  current12v: number | null;
  /** `v.p.trip`, km. Monotonic until the trip is cleared. */
  tripKm: number | null;
  /** `xi3.v.p.tripconsumption`, Wh/km. */
  tripConsumptionWhKm: number | null;
  /** `v.b.energy.used`, kWh. Monotonic until the trip is cleared. */
  energyUsedKwh: number | null;
  /** `v.p.gpssq`, percent. */
  gpsSq: number | null;
  /** `v.e.cabinintake` verbatim ("fresh", "recirc", ...). */
  cabinIntake: string | null;

  charging: boolean;
  chargePowerKw: number | null;
  /** Derived from the i3-specific charging signals; see worker/status.ts. */
  chargePhase: ChargePhase;
  chargePlugged: boolean | null;
  pilotA: number | null;
  gridPowerKw: number | null;
  /** `v.e.locked`, tri-state: an unpublished metric is null, not "unlocked". */
  locked: boolean | null;
  /** `v.d.*`, tri-state for the same reason. */
  doors: DoorMap;
  /**
   * Whether the module currently has a GNSS fix.
   *
   * Null means the module has never told us. OVMS does not publish
   * `v.p.gpslock` when it has no fix, so "never said" and "no fix" look the
   * same on the wire -- and both mean we must not present a position.
   */
  gpsLock: boolean | null;
  /** Satellites in view, when the module reports it. */
  satCount: number | null;
  /**
   * Position, cleared whenever there is no fix.
   *
   * The i3 module keeps a last-known `v.p.latitude` / `v.p.longitude` in its
   * metric table long after the receiver loses lock, and the Durable Object
   * carries raw metrics forward, so without this gate a stale (or never
   * valid) coordinate is rebroadcast forever and rendered as the car's
   * current location.
   */
  lat: number | null;
  lng: number | null;
  elevationM: number | null;
  /** every metric we received, keyed by dotted name */
  raw: Record<string, string>;
}

export type ApiError = { error: string };
