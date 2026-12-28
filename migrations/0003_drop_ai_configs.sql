-- ============================================================================
--  OVMS Mate  --  Cloudflare D1 schema (SQLite)
--  Migration 0003 : drop the retired AI provider configuration
--
--  AI insight was removed from drives and settings in the previous change.
--  The table has no readers or writers left (worker/ai.ts, worker/api.ts's
--  handleAiConfig and services/aiService.ts were all deleted), and the one
--  encrypted API key in it is no longer usable by anything. Dropping it here
--  rather than with an ad-hoc `d1 execute` keeps the schema reproducible from
--  migrations/ on a fresh database.
-- ============================================================================

PRAGMA foreign_keys = ON;

DROP TABLE IF EXISTS ai_configs;

INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '3');
