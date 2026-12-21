-- 0038_harness_profile.sql
-- Governed Harness-profile registry (T-741a slice 1: governance only — migration + Worker
-- routes + tests). Tracks user profiles and harness profiles, reserved ports, desired vs
-- observed checkout SHA, and health. Schema revised per Cloudflare peer review.
--
-- Target: race-team-findings (fdfa0143-9dff-4868-b8aa-b65d7da51023)
-- Additive only after 0037: no existing table, column, row or trigger is dropped/rewritten.
-- Allowed values (role, host, lifecycle, health, port range, sha) are enforced in the Worker
-- (profile-api.mjs), NOT via CHECK constraints, to keep D1 simple. All timestamps are UTC
-- TEXT instants (ISO-8601 ending in Z).
--
--   harness_profile        one row per governed profile (user profile or harness profile);
--                          UNIQUE(host, user_id, name) is the promotion/conflict identity.
--   harness_profile_port   reserved/running ports; the partial unique index guarantees at most
--                          one active (reserved|running) holder per (host, port).
--   harness_profile_run    one row per start/end heartbeat observation (observed checkout path
--                          and SHA, health, error).
--
-- The findings-mcp MCP read tools and the migration apply are a SEPARATE follow-up (not this
-- repo/slice). No ledger insert in this file: wrangler d1 migrations owns the ledger.

CREATE TABLE IF NOT EXISTS harness_profile (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  host TEXT NOT NULL,
  profile_dir TEXT NOT NULL,
  desired_checkout_path TEXT,
  desired_checkout_sha TEXT,
  lifecycle TEXT NOT NULL DEFAULT 'active',
  superseded_by TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  UNIQUE(host, user_id, name)
);

CREATE TABLE IF NOT EXISTS harness_profile_port (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'reserved',
  reserved_at TEXT,
  released_at TEXT,
  updated_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_profile_port_active
  ON harness_profile_port(host, port) WHERE state IN ('reserved','running');

CREATE TABLE IF NOT EXISTS harness_profile_run (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL,
  host TEXT,
  port INTEGER,
  observed_checkout_path TEXT,
  observed_checkout_sha TEXT,
  health TEXT NOT NULL,
  started_at TEXT,
  last_heartbeat_at TEXT,
  ended_at TEXT,
  error TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_harness_profile_lookup
  ON harness_profile(user_id, host, lifecycle);
