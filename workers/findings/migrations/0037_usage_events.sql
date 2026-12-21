-- 0037_usage_events.sql
-- Usage/cost telemetry (additive): append-only token usage events recorded by the Host
-- from DSH session events, read back by GET /api/pm/usage and the per-project bootstrap
-- summary. One row per Host event id (`<sessionId>:<seq>`); replay is a no-op.
--
-- Target: race-team-findings (fdfa0143-9dff-4868-b8aa-b65d7da51023)
-- Additive only after 0025/0026/0027/0028/0029/0030/0031/0032/0033/0034/0035/0036:
-- no existing table, column, row or trigger is dropped or rewritten.
-- All timestamps are UTC TEXT instants. Token counts are non-negative integers; cost_usd
-- is nullable REAL (NULL = not priced, never 0-by-default). project_id references
-- project(id); the POST /api/pm/usage/record handler validates every project id and
-- returns 404 project_not_found before inserting anything, so the FK is a backstop in
-- environments that enforce foreign keys (the handler is the real guard). No triggers:
-- usage_event is written only through the host-token-gated PM API and rows are immutable
-- in practice (INSERT ... ON CONFLICT(id) DO NOTHING). Migration ledger bookkeeping is
-- handled by `wrangler d1 migrations` (no ledger insert in this file).
-- Indexes cover the read paths: per-project time window, model price resolution, and
-- per-session drilldown.

CREATE TABLE IF NOT EXISTS usage_event (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  agent_id TEXT,
  role_id TEXT,
  project_id TEXT NOT NULL REFERENCES project(id),
  provider TEXT,
  model TEXT,
  occurred_at TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
  cache_write_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0),
  reasoning_tokens INTEGER NOT NULL DEFAULT 0 CHECK (reasoning_tokens >= 0),
  total_tokens INTEGER CHECK (total_tokens IS NULL OR total_tokens >= 0),
  cost_usd REAL CHECK (cost_usd IS NULL OR cost_usd >= 0),
  source TEXT NOT NULL DEFAULT 'dsh-session-event',
  recorded_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_usage_event_project_time
  ON usage_event (project_id, occurred_at);

CREATE INDEX IF NOT EXISTS idx_usage_event_model
  ON usage_event (model);

CREATE INDEX IF NOT EXISTS idx_usage_event_session
  ON usage_event (session_id);
