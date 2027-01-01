-- ============================================================================
--  OVMS Mate  --  Cloudflare D1 schema (SQLite)
--  Migration 0004 : extra telemetry columns
--
--  Why this exists
--  ---------------
--  The dashboard shows more than the schema used to store. Everything the
--  module publishes already reached the server and was kept in
--  `telemetry_latest.payload` and in the R2 raw archive, but only a fixed
--  subset had typed history columns, so these values could be *displayed* and
--  never *charted*:
--
--    consumption (Wh/km)   v.b.consumption
--    motor temperature     v.m.temp
--    charger temperature   v.c.temp
--    inverter temperature  v.i.temp
--    state of health       v.b.soh
--    12 V current          v.b.12v.current
--    trip distance         v.p.trip
--    trip consumption      xi3.v.p.tripconsumption
--    trip energy used      v.b.energy.used
--    GPS signal quality    v.p.gpssq
--    satellites in view    v.p.satcount
--    cabin intake mode     v.e.cabinintake   (string)
--
--  `voltage_12v` was already a column of `telemetry_latest` and an average in
--  `telemetry_1m`, but `telemetry_samples` had no column for it at all; that
--  hole is closed here.
--
--  Deliberately NOT added
--  ----------------------
--  * A place name. The address shown on the dashboard is reverse-geocoded in
--    the browser, so the server never sees that string. `v.p.location` (the
--    module's own "Home"/"Office" label) is still carried in `payload` and in
--    the R2 archive, and drives/charges keep their start/end location.
--  * Derived state such as the charging phase. It is computed per request in
--    `worker/status.ts`; storing a verdict would freeze it against future
--    improvements to the rules.
--
--  Notes
--  -----
--  * Every column is nullable and has no default, so existing rows keep their
--    current shape and `scripts/migrate-supabase.mjs` (which lists columns
--    explicitly) keeps working untouched.
--  * `ALTER TABLE ... ADD COLUMN` is O(1) in SQLite: no table rewrite.
--  * Adding a column does not add rows. `telemetry_samples` writes are still
--    gated by `sampleKey`, and `telemetry_1m` still writes one row per minute
--    that saw data, so the Free-plan row-write budget is unchanged.
-- ============================================================================

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------------
--  telemetry_samples  (raw samples, RAW_RETENTION_DAYS)
-- ---------------------------------------------------------------------------
ALTER TABLE telemetry_samples ADD COLUMN consumption_wh_km      REAL;   -- v.b.consumption
ALTER TABLE telemetry_samples ADD COLUMN temp_motor             REAL;   -- v.m.temp
ALTER TABLE telemetry_samples ADD COLUMN temp_charger           REAL;   -- v.c.temp
ALTER TABLE telemetry_samples ADD COLUMN temp_inverter          REAL;   -- v.i.temp
ALTER TABLE telemetry_samples ADD COLUMN soh                    REAL;   -- v.b.soh
ALTER TABLE telemetry_samples ADD COLUMN voltage_12v            REAL;   -- v.b.12v.voltage
ALTER TABLE telemetry_samples ADD COLUMN current_12v            REAL;   -- v.b.12v.current
ALTER TABLE telemetry_samples ADD COLUMN trip_km                REAL;   -- v.p.trip
ALTER TABLE telemetry_samples ADD COLUMN trip_consumption_wh_km REAL;   -- xi3.v.p.tripconsumption
ALTER TABLE telemetry_samples ADD COLUMN energy_used_kwh        REAL;   -- v.b.energy.used
ALTER TABLE telemetry_samples ADD COLUMN gps_sq                 REAL;   -- v.p.gpssq
ALTER TABLE telemetry_samples ADD COLUMN sat_count              INTEGER;-- v.p.satcount
ALTER TABLE telemetry_samples ADD COLUMN cabin_intake           TEXT;   -- v.e.cabinintake

-- ---------------------------------------------------------------------------
--  telemetry_1m  (minute aggregates, AGG_RETENTION_DAYS)
--
--  Averages for instantaneous readings, `max` for the two monotonic trip
--  counters (they reset when the trip is cleared, so a chart has to treat a
--  drop as a reset rather than as data), and the last non-empty string for
--  `cabin_intake`, which cannot be averaged.
--
--  `elevation_avg` fills a gap: `telemetry_samples` already stored
--  `elevation_m`, the minute aggregate did not.
-- ---------------------------------------------------------------------------
ALTER TABLE telemetry_1m ADD COLUMN consumption_avg      REAL;
ALTER TABLE telemetry_1m ADD COLUMN temp_motor_avg       REAL;
ALTER TABLE telemetry_1m ADD COLUMN temp_charger_avg     REAL;
ALTER TABLE telemetry_1m ADD COLUMN temp_inverter_avg    REAL;
ALTER TABLE telemetry_1m ADD COLUMN soh_avg              REAL;
ALTER TABLE telemetry_1m ADD COLUMN current_12v_avg      REAL;
ALTER TABLE telemetry_1m ADD COLUMN trip_max             REAL;
ALTER TABLE telemetry_1m ADD COLUMN trip_consumption_avg REAL;
ALTER TABLE telemetry_1m ADD COLUMN energy_used_max      REAL;
ALTER TABLE telemetry_1m ADD COLUMN gps_sq_avg           REAL;
ALTER TABLE telemetry_1m ADD COLUMN sat_count_avg        REAL;
ALTER TABLE telemetry_1m ADD COLUMN elevation_avg        REAL;
ALTER TABLE telemetry_1m ADD COLUMN cabin_intake         TEXT;

INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '4');
