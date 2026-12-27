-- ============================================================================
--  OVMS Mate  --  Cloudflare D1 schema (SQLite)
--  Migration 0001 : initial schema
--
--  Design notes
--  ------------
--  * D1 is SQLite: no native partitioning, no JSONB, no gen_random_uuid().
--    We use TEXT uuids generated in the Worker, ISO-8601 UTC strings for
--    timestamps (sortable, human readable) plus INTEGER epoch millis where we
--    need cheap range scans.
--  * Every row that belongs to a person is reachable through vehicles.user_id.
--    All API queries MUST be scoped by user_id; the vehicle id coming from a
--    client is never trusted on its own.
--  * Telemetry is tiered so a public multi-tenant deployment does not blow up:
--      telemetry_latest  -> 1 row per vehicle   (dashboard hot path, forever)
--      telemetry_samples -> raw samples          (short retention, ~14 days)
--      telemetry_1m      -> minute aggregates    (long retention, ~2 years)
--      R2                -> full raw metric archive (NDJSON, cheap)
--  * Freshness is first-class. The BMW i3 stops answering on the OBD-II port
--    once the car is locked, so a metric can be *defined but stale*. We store
--    poller_mode / car_awake / data_age_s alongside every snapshot so the UI
--    can tell the truth instead of showing stale numbers as if they were live.
-- ============================================================================

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------------
--  Identity & authentication
-- ---------------------------------------------------------------------------

CREATE TABLE users (
  id                  TEXT PRIMARY KEY,
  email               TEXT NOT NULL UNIQUE,          -- always lower-cased
  email_verified_at   TEXT,                          -- NULL => cannot log in
  password_hash       TEXT NOT NULL,                 -- pbkdf2-sha256$iter$salt$hash
  password_updated_at TEXT NOT NULL,
  failed_login_count  INTEGER NOT NULL DEFAULT 0,
  locked_until        TEXT,
  status              TEXT NOT NULL DEFAULT 'active' -- active | disabled
                      CHECK (status IN ('active','disabled')),
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

-- One-time tokens: email verification and password reset.
-- Only the SHA-256 of the token is stored, so a DB leak cannot be replayed.
CREATE TABLE auth_tokens (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   TEXT NOT NULL UNIQUE,
  purpose      TEXT NOT NULL
               CHECK (purpose IN ('verify_email','password_reset')),
  expires_at   TEXT NOT NULL,
  consumed_at  TEXT,
  request_ip   TEXT,
  created_at   TEXT NOT NULL
);
CREATE INDEX idx_auth_tokens_user ON auth_tokens (user_id, purpose);
CREATE INDEX idx_auth_tokens_expiry ON auth_tokens (expires_at);

-- Opaque server-side sessions. Cookie carries the raw token, DB keeps the hash.
CREATE TABLE sessions (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash    TEXT NOT NULL UNIQUE,
  user_agent    TEXT,
  ip            TEXT,
  created_at    TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  revoked_at    TEXT
);
CREATE INDEX idx_sessions_user ON sessions (user_id);
CREATE INDEX idx_sessions_expiry ON sessions (expires_at);

CREATE TABLE audit_logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     TEXT,
  action      TEXT NOT NULL,
  ip          TEXT,
  user_agent  TEXT,
  meta        TEXT,                                   -- JSON
  created_at  TEXT NOT NULL
);
CREATE INDEX idx_audit_user ON audit_logs (user_id, created_at DESC);
CREATE INDEX idx_audit_action ON audit_logs (action, created_at DESC);

-- ---------------------------------------------------------------------------
--  Vehicles and their MQTT (broker) credentials
-- ---------------------------------------------------------------------------

CREATE TABLE vehicles (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name              TEXT NOT NULL,
  vin               TEXT,
  ovms_vehicle_id   TEXT,                             -- OVMS "vehicle id" (MQTT client id)
  ovms_type         TEXT,                             -- e.g. BMWI3
  timezone          TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  pack_capacity_kwh REAL,                             -- learned from v.b.cac
  odometer_km       REAL,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE INDEX idx_vehicles_user ON vehicles (user_id);

-- The MQTT tenant. The tenant id doubles as the MQTT username and as the
-- topic segment, so the broker ACL can isolate tenants with a single
-- `pattern ... ovmsmate/%u/#` rule.
--   mqtt_username  = tenant id
--   mqtt_password  = shown to the user once; stored encrypted (AES-GCM with a
--                    Worker secret) so the broker can be re-provisioned
--                    without forcing every user to rotate.
CREATE TABLE vehicle_credentials (
  vehicle_id        TEXT PRIMARY KEY REFERENCES vehicles(id) ON DELETE CASCADE,
  tenant_id         TEXT NOT NULL UNIQUE,
  topic_prefix      TEXT NOT NULL UNIQUE,             -- ovmsmate/<tenant_id>/
  mqtt_password_enc TEXT NOT NULL,
  provisioned_at    TEXT,
  last_seen_at      TEXT,
  last_ip           TEXT,
  rotated_at        TEXT,
  revoked_at        TEXT,
  created_at        TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
--  Telemetry
-- ---------------------------------------------------------------------------

-- Hot path: exactly one row per vehicle, upserted on every ingest batch.
CREATE TABLE telemetry_latest (
  vehicle_id      TEXT PRIMARY KEY REFERENCES vehicles(id) ON DELETE CASCADE,
  ts              TEXT NOT NULL,                      -- ISO-8601 UTC
  ts_ms           INTEGER NOT NULL,
  -- freshness / car state
  poller_mode     INTEGER,                            -- xi3.s.pollermode 0..3
  car_awake       INTEGER NOT NULL DEFAULT 0,         -- v.e.awake
  car_on          INTEGER NOT NULL DEFAULT 0,         -- v.e.on
  obd_alive       INTEGER,                            -- xi3.v.e.obdtraffic
  data_age_s      INTEGER,                            -- xi3.s.age in seconds
  v3_connected    INTEGER,                            -- s.v3.connected
  -- headline values, denormalised for cheap dashboard reads
  soc             REAL,
  soc_actual      REAL,
  range_est_km    REAL,
  odometer_km     REAL,
  speed_kmh       REAL,
  power_kw        REAL,
  voltage_v       REAL,
  current_a       REAL,
  voltage_12v     REAL,
  temp_battery    REAL,
  temp_ambient    REAL,
  temp_cabin      REAL,
  charging        INTEGER NOT NULL DEFAULT 0,
  charge_power_kw REAL,
  lat             REAL,
  lng             REAL,
  -- full snapshot of every metric we received (JSON object)
  payload         TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

-- Raw samples. Short retention; `day` exists purely so retention can be a
-- single cheap DELETE ... WHERE day < ? instead of a range scan.
CREATE TABLE telemetry_samples (
  vehicle_id    TEXT NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  ts_ms         INTEGER NOT NULL,
  day           TEXT NOT NULL,                        -- YYYY-MM-DD (UTC)
  poller_mode   INTEGER,
  car_awake     INTEGER,
  data_age_s    INTEGER,
  soc           REAL,
  soc_actual    REAL,
  power_kw      REAL,
  voltage_v     REAL,
  current_a     REAL,
  speed_kmh     REAL,
  odometer_km   REAL,
  range_est_km  REAL,
  temp_battery  REAL,
  temp_ambient  REAL,
  temp_cabin    REAL,
  charging      INTEGER,
  charge_power_kw REAL,
  pilot_a       REAL,
  lat           REAL,
  lng           REAL,
  elevation_m   REAL,
  payload       TEXT,                                 -- delta JSON for this sample
  PRIMARY KEY (vehicle_id, ts_ms)
) WITHOUT ROWID;
CREATE INDEX idx_samples_day ON telemetry_samples (day);

-- Minute aggregates. Long retention, powers the historical charts.
CREATE TABLE telemetry_1m (
  vehicle_id        TEXT NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  bucket_ms         INTEGER NOT NULL,                 -- floor(ts_ms / 60000) * 60000
  n                 INTEGER NOT NULL,
  soc_avg           REAL, soc_min REAL, soc_max REAL,
  power_avg         REAL, power_min REAL, power_max REAL,
  speed_avg         REAL, speed_max REAL,
  temp_battery_avg  REAL,
  temp_ambient_avg  REAL,
  temp_cabin_avg    REAL,
  voltage_12v_avg   REAL,
  charge_power_avg  REAL,
  odometer_max      REAL,
  lat               REAL,
  lng               REAL,
  PRIMARY KEY (vehicle_id, bucket_ms)
) WITHOUT ROWID;

-- ---------------------------------------------------------------------------
--  Drives
-- ---------------------------------------------------------------------------

CREATE TABLE drives (
  id                 TEXT PRIMARY KEY,
  vehicle_id         TEXT NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  start_ts           TEXT NOT NULL,
  end_ts             TEXT,
  start_ms           INTEGER NOT NULL,
  end_ms             INTEGER,
  start_odo_km       REAL,
  end_odo_km         REAL,
  distance_km        REAL,
  duration_s         REAL,
  start_soc          REAL,
  end_soc            REAL,
  -- energy_kwh source: 'energy_used' (v.b.energy.used counter, preferred),
  -- 'integrated' (integral of v.b.power) or 'soc_delta' (fallback)
  energy_kwh         REAL,
  energy_source      TEXT,
  efficiency_wh_km   REAL,
  avg_speed_kmh      REAL,
  max_speed_kmh      REAL,
  elevation_gain_m   REAL,
  elevation_loss_m   REAL,
  temp_ambient_avg   REAL,
  start_lat          REAL, start_lng REAL,
  end_lat            REAL, end_lng   REAL,
  start_location     TEXT,
  end_location       TEXT,
  regen_kwh          REAL,
  created_at         TEXT NOT NULL
);
CREATE INDEX idx_drives_vehicle ON drives (vehicle_id, start_ms DESC);

-- Trajectory points. Separate table instead of a JSON blob so we can paginate
-- and so a long drive does not create one enormous row.
CREATE TABLE drive_points (
  drive_id    TEXT NOT NULL REFERENCES drives(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  ts_ms       INTEGER NOT NULL,
  lat         REAL,
  lng         REAL,
  speed_kmh   REAL,
  soc         REAL,
  elevation_m REAL,
  power_kw    REAL,
  PRIMARY KEY (drive_id, seq)
) WITHOUT ROWID;

-- ---------------------------------------------------------------------------
--  Charging sessions
-- ---------------------------------------------------------------------------

CREATE TABLE charges (
  id                    TEXT PRIMARY KEY,
  vehicle_id            TEXT NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  start_ts              TEXT NOT NULL,
  end_ts                TEXT,
  start_ms              INTEGER NOT NULL,
  end_ms                INTEGER,
  start_soc             REAL,
  end_soc               REAL,
  start_odo_km          REAL,
  end_odo_km            REAL,
  location              TEXT,
  lat                   REAL,
  lng                   REAL,
  charge_type           TEXT,                          -- AC | DC | unknown
  -- battery side vs grid side: the difference is charger loss
  added_kwh_battery     REAL,
  added_kwh_grid        REAL,
  charger_efficiency    REAL,
  avg_power_kw          REAL,
  max_power_kw          REAL,
  max_pilot_a           REAL,
  cable_capacity_a      REAL,
  duration_s            REAL,
  interruption_reasons  INTEGER,
  error_codes           INTEGER,
  derating_reasons      INTEGER,
  cost                  REAL,
  currency              TEXT,
  tariff_location_id    TEXT,
  complete              INTEGER NOT NULL DEFAULT 0,    -- 1 once the session is closed
  created_at            TEXT NOT NULL
);
CREATE INDEX idx_charges_vehicle ON charges (vehicle_id, start_ms DESC);

CREATE TABLE charge_points (
  charge_id      TEXT NOT NULL REFERENCES charges(id) ON DELETE CASCADE,
  seq            INTEGER NOT NULL,
  ts_ms          INTEGER NOT NULL,
  power_kw       REAL,
  grid_power_kw  REAL,
  soc            REAL,
  voltage_v      REAL,
  current_a      REAL,
  pilot_a        REAL,
  temp_battery   REAL,
  PRIMARY KEY (charge_id, seq)
) WITHOUT ROWID;

-- ---------------------------------------------------------------------------
--  Tariffs (moved off localStorage into the database)
-- ---------------------------------------------------------------------------

CREATE TABLE charging_locations (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  lat           REAL,
  lng           REAL,
  radius_m      REAL NOT NULL DEFAULT 150,
  is_flat_rate  INTEGER NOT NULL DEFAULT 1,
  flat_rate     REAL,
  currency      TEXT NOT NULL DEFAULT 'CNY',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX idx_charging_locations_user ON charging_locations (user_id);

CREATE TABLE tariff_segments (
  id           TEXT PRIMARY KEY,
  location_id  TEXT NOT NULL REFERENCES charging_locations(id) ON DELETE CASCADE,
  start_min    INTEGER NOT NULL,                       -- minutes from local midnight
  end_min      INTEGER NOT NULL,
  rate         REAL NOT NULL
);
CREATE INDEX idx_tariff_segments_location ON tariff_segments (location_id);

-- ---------------------------------------------------------------------------
--  AI provider configuration (key encrypted at rest, never returned to client)
-- ---------------------------------------------------------------------------

CREATE TABLE ai_configs (
  user_id      TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  provider     TEXT NOT NULL CHECK (provider IN ('gemini','openai')),
  base_url     TEXT,
  model        TEXT,
  api_key_enc  TEXT,
  updated_at   TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
--  Bridge credentials (the collector that reads the broker and posts to us)
-- ---------------------------------------------------------------------------

CREATE TABLE ingest_keys (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE,                   -- sha256 hex
  last_used_at TEXT,
  last_ip      TEXT,
  created_at   TEXT NOT NULL,
  revoked_at   TEXT
);

-- ---------------------------------------------------------------------------
--  Broker provisioning queue
--
--  The Worker cannot reach the broker host directly (no inbound port beyond
--  18883, and we do not want to open one). Instead the bridge polls this queue
--  over the same outbound HTTPS channel it already uses, applies the change to
--  the mosquitto password file, and acknowledges it.
-- ---------------------------------------------------------------------------

CREATE TABLE mqtt_jobs (
  id            TEXT PRIMARY KEY,
  action        TEXT NOT NULL CHECK (action IN ('create','delete')),
  tenant_id     TEXT NOT NULL,
  -- AES-GCM encrypted MQTT password, only present for 'create'.
  -- AAD is `mqttjob:<id>` so a row cannot be swapped for another.
  password_enc  TEXT,
  attempts      INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  created_at    TEXT NOT NULL,
  completed_at  TEXT
);
CREATE INDEX idx_mqtt_jobs_pending ON mqtt_jobs (completed_at, created_at);
CREATE INDEX idx_mqtt_jobs_tenant ON mqtt_jobs (tenant_id);

-- ---------------------------------------------------------------------------
--  Housekeeping
-- ---------------------------------------------------------------------------

CREATE TABLE meta (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);
INSERT INTO meta (key, value) VALUES ('schema_version', '1');
