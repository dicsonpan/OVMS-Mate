-- ============================================================================
--  OVMS Mate  --  Cloudflare D1 schema (SQLite)
--  Migration 0002 : closed-beta access control
--
--  Why this exists
--  ---------------
--  The service is not open yet: MQTT credentials are handed out to anyone who
--  can create a vehicle, and the broker is currently reachable in clear text
--  (see the TLS notes in the README). So creating a vehicle is gated behind a
--  human review.
--
--  Registration itself stays open -- an account on its own grants nothing. The
--  applicant fills in what car and module they have, an administrator approves
--  or rejects, and only an approved account may mint MQTT credentials.
--
--  One row per user. Re-applying overwrites a pending or rejected application
--  in place rather than piling up history; the review columns are what the
--  audit trail needs, and `audit_logs` already records who decided what.
-- ============================================================================

PRAGMA foreign_keys = ON;

CREATE TABLE beta_applications (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  status         TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending','approved','rejected')),
  -- what the applicant told us
  vehicle_model  TEXT,                             -- e.g. "BMW i3 2017"
  ovms_module    TEXT,                             -- e.g. "OVMS v3, firmware 3.3.006"
  contact        TEXT,                             -- how to reach them off-site
  note           TEXT,                             -- free text
  -- what the reviewer decided
  reviewed_by    TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at    TEXT,
  review_note    TEXT,                             -- shown to the applicant
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

-- The review queue is read as "pending, oldest first" and the admin panel
-- filters by status, so one composite index covers both.
CREATE INDEX idx_beta_applications_status ON beta_applications (status, created_at);

-- `INSERT OR REPLACE`, not `INSERT`: 0001 already seeded schema_version, and D1
-- runs a migration in one transaction, so a plain INSERT fails the whole file.
INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '2');
