-- 0052_billing_control_plane.sql
-- Target: race-team-findings (fdfa0143-9dff-4868-b8aa-b65d7da51023)
-- Ledger: 48 -> 49 (0049/0050 are reserved by open PRs #29/#31; 0051 unused)
--
-- Operator control plane: typed/versioned middleware configuration with immutable audit,
-- per-org/env API keys (hash + display prefix only), append-only request ledger (the single
-- billing truth), request/acceptance seat model, internal-call records, and ledger-adjacent
-- egress dispositions. AI Gateway is transport only: gateway_log_id is an opaque reference
-- on each internal call and is never billing truth; estimates are stored beside rate-derived
-- actuals and later provider-invoice reconciliation, which appends a superseding revision.
--
-- Additive only: no existing table, column, row or trigger is dropped or rewritten. This
-- migration is replay-safe (CREATE ... IF NOT EXISTS + INSERT OR IGNORE) and carries its own
-- seed data: one default org, one acceptance-authority seat, one default request class
-- (`standard` v1), and config version 1 in which exactly one MoE model
-- (`cloudflare-auto-router/auto`) is assigned to every role and every other middleware
-- variable is at its shipped default. Default values are owned by
-- `src/billing-config.mjs` (CONFIG_REGISTRY); `tests/billing-control-plane.test.mjs` asserts
-- that the seeded rows equal the code registry defaults.
--
-- Append-only enforcement (DB triggers): request_ledger, request_call, request_event,
-- middleware_config_audit, middleware_config_snapshot, middleware_config_version,
-- admin_audit and egress_disposition reject UPDATE and DELETE. request_ledger rejects
-- supersession that does not point at the same request's previous revision, and a
-- superseding revision may only change reconciliation fields (never billable, prices,
-- acceptance, attempts, predicate, ceiling or created_at fields). Corrections are NEW rows,
-- never UPDATEs. api_key rejects updates to immutable identity fields and makes revocation
-- final. BEFORE INSERT no-replace guards on every append-only/identity table also stop
-- INSERT OR REPLACE from bypassing those triggers when recursive_triggers=0 (SQLite/D1
-- default): REPLACE deletes the conflicting row without firing DELETE triggers, so the
-- guard aborts whenever a conflicting row already exists.
--
-- All timestamps are UTC ISO-8601 TEXT instants. Money is USD REAL rounded to 6 decimals by
-- the Worker; NULL cost means "unpriced / not reconciled", never 0-by-default.

-- ---------------------------------------------------------------------------
-- 1. Org, acceptance seats, request classes, API keys
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS org (
  org_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS acceptance_seat (
  seat_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES org(org_id),
  holder_ref TEXT NOT NULL,
  is_acceptance_authority INTEGER NOT NULL DEFAULT 1 CHECK (is_acceptance_authority IN (0, 1)),
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS request_class (
  id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  display_name TEXT NOT NULL,
  description TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (id, version)
);

CREATE TABLE IF NOT EXISTS api_key (
  key_id TEXT PRIMARY KEY,
  prefix TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE CHECK (length(hash) = 64),
  org_id TEXT NOT NULL REFERENCES org(org_id),
  env TEXT NOT NULL CHECK (env IN ('test', 'live')),
  scopes TEXT NOT NULL CHECK (json_valid(scopes)),
  is_acceptance_authority INTEGER NOT NULL DEFAULT 0 CHECK (is_acceptance_authority IN (0, 1)),
  seat_id TEXT REFERENCES acceptance_seat(seat_id),
  label TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  expires_at TEXT,
  revoked_at TEXT,
  CHECK (
    (is_acceptance_authority = 1 AND seat_id IS NOT NULL)
    OR (is_acceptance_authority = 0 AND seat_id IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_api_key_org ON api_key (org_id, env);
CREATE INDEX IF NOT EXISTS idx_api_key_seat ON api_key (seat_id);

-- Provider/Host connection credentials are NOT stored in D1. This is a metadata reference
-- registry only: the values live in Cloudflare Secrets Store (store `glaude-gode`,
-- 069bb93326014bbfb1de15fefd410972) and are read through a bound secret's async `.get()`.
-- There is deliberately no value column; the admin API refuses secret values. Customer-issued
-- API keys are different: they stay hash + display prefix in `api_key` with one-time plaintext
-- (never in Secrets Store, which would create a recoverable copy).
CREATE TABLE IF NOT EXISTS credential_reference (
  reference_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  account TEXT,
  secret_name TEXT NOT NULL,
  store_name TEXT,
  store_id TEXT NOT NULL,
  scopes TEXT NOT NULL CHECK (json_valid(scopes)),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'planned', 'scope_gap', 'disabled')),
  last_used_at TEXT,
  flow TEXT,
  expires_at TEXT,
  remote TEXT,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- 2. Middleware configuration: typed values, snapshots, version row, audit
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS middleware_config_version (
  version INTEGER PRIMARY KEY CHECK (version >= 1),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  reason TEXT NOT NULL,
  change_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS middleware_config (
  key TEXT NOT NULL,
  scope TEXT NOT NULL,
  value TEXT NOT NULL,
  version INTEGER NOT NULL REFERENCES middleware_config_version(version),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  PRIMARY KEY (key, scope)
);

-- Full effective configuration as of each version. A request pins config_version at creation
-- and reads this snapshot for the rest of its life: later changes never alter an in-flight
-- request or its quoted price.
CREATE TABLE IF NOT EXISTS middleware_config_snapshot (
  version INTEGER NOT NULL REFERENCES middleware_config_version(version),
  key TEXT NOT NULL,
  scope TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (version, key, scope)
);

-- Immutable per-change audit: who, when, previous value, new value, required reason.
CREATE TABLE IF NOT EXISTS middleware_config_audit (
  audit_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL REFERENCES middleware_config_version(version),
  key TEXT NOT NULL,
  scope TEXT NOT NULL,
  previous_value TEXT,
  new_value TEXT NOT NULL,
  actor TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_middleware_config_audit_key ON middleware_config_audit (key, version);

-- General append-only admin audit for every admin mutation (key issue/revoke, org/seat/class
-- creation, reconciliation, egress dispositions). Config changes are recorded in
-- middleware_config_audit (which carries previous/new value) and do not duplicate here.
CREATE TABLE IF NOT EXISTS admin_audit (
  audit_id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  reason TEXT,
  detail_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_target ON admin_audit (target_type, target_id);

-- ---------------------------------------------------------------------------
-- 3. Request lifecycle (mutable operational state) + append-only event/call logs
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS billing_request (
  request_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL,
  org_id TEXT NOT NULL REFERENCES org(org_id),
  env TEXT NOT NULL CHECK (env IN ('test', 'live')),
  key_id TEXT NOT NULL REFERENCES api_key(key_id),
  request_class TEXT NOT NULL,
  request_class_version INTEGER NOT NULL,
  config_version INTEGER NOT NULL REFERENCES middleware_config_version(version),
  stage TEXT NOT NULL,
  predicate_text TEXT NOT NULL,
  predicate_spec TEXT NOT NULL CHECK (json_valid(predicate_spec)),
  predicate_version INTEGER NOT NULL,
  predicate_recorded_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  acceptance_result TEXT CHECK (
    acceptance_result IS NULL
    OR acceptance_result IN ('accepted', 'rejected', 'failed', 'aborted', 'held')
  ),
  blocker TEXT,
  reason TEXT,
  context_ceiling INTEGER NOT NULL,
  containers_used INTEGER NOT NULL DEFAULT 0 CHECK (containers_used >= 0),
  agent_slots_peak INTEGER NOT NULL DEFAULT 0 CHECK (agent_slots_peak >= 0),
  class_change_approved INTEGER NOT NULL DEFAULT 0 CHECK (class_change_approved IN (0, 1)),
  class_change_reason TEXT,
  rework_count INTEGER NOT NULL DEFAULT 0 CHECK (rework_count >= 0),
  quoted_price_usd REAL NOT NULL CHECK (quoted_price_usd >= 0),
  created_at TEXT NOT NULL,
  closed_at TEXT,
  UNIQUE (org_id, env, idempotency_key),
  FOREIGN KEY (request_class, request_class_version) REFERENCES request_class(id, version)
);

CREATE INDEX IF NOT EXISTS idx_billing_request_org_status ON billing_request (org_id, status);

CREATE TABLE IF NOT EXISTS request_event (
  event_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES billing_request(request_id),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  event_type TEXT NOT NULL,
  payload_json TEXT,
  actor TEXT,
  at TEXT NOT NULL,
  UNIQUE (request_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_request_event_request ON request_event (request_id, seq);

CREATE TABLE IF NOT EXISTS request_call (
  call_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES billing_request(request_id),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  call_ref TEXT,
  role TEXT NOT NULL,
  model TEXT NOT NULL,
  resolved_model TEXT,
  tokens_in INTEGER NOT NULL DEFAULT 0 CHECK (tokens_in >= 0),
  tokens_out INTEGER NOT NULL DEFAULT 0 CHECK (tokens_out >= 0),
  cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
  cache_write_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0),
  context_tokens INTEGER NOT NULL DEFAULT 0 CHECK (context_tokens >= 0),
  containers_used INTEGER NOT NULL DEFAULT 0 CHECK (containers_used >= 0),
  agent_slots_peak INTEGER NOT NULL DEFAULT 0 CHECK (agent_slots_peak >= 0),
  gateway_log_id TEXT,
  cost_estimate_usd REAL CHECK (cost_estimate_usd IS NULL OR cost_estimate_usd >= 0),
  cost_actual_usd REAL CHECK (cost_actual_usd IS NULL OR cost_actual_usd >= 0),
  cost_actual_source TEXT CHECK (
    cost_actual_source IS NULL OR cost_actual_source IN ('explicit', 'provider_rate')
  ),
  list_cost_usd REAL CHECK (list_cost_usd IS NULL OR list_cost_usd >= 0),
  prompt_hash TEXT,
  cache_key TEXT,
  cache_hit INTEGER NOT NULL DEFAULT 0 CHECK (cache_hit IN (0, 1)),
  outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'cached', 'error', 'timeout')),
  failure_origin TEXT CHECK (failure_origin IS NULL OR failure_origin IN ('provider', 'ours')),
  failure_reason TEXT,
  latency_ms INTEGER CHECK (latency_ms IS NULL OR latency_ms >= 0),
  created_at TEXT NOT NULL,
  UNIQUE (request_id, seq),
  UNIQUE (request_id, call_ref)
);

CREATE INDEX IF NOT EXISTS idx_request_call_request ON request_call (request_id, seq);

-- ---------------------------------------------------------------------------
-- 4. Request ledger — append-only, single billing truth
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS request_ledger (
  ledger_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES billing_request(request_id),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  supersedes_ledger_id TEXT REFERENCES request_ledger(ledger_id),
  idempotency_key TEXT NOT NULL,
  org_id TEXT NOT NULL REFERENCES org(org_id),
  env TEXT NOT NULL CHECK (env IN ('test', 'live')),
  key_id TEXT NOT NULL REFERENCES api_key(key_id),
  seat_id TEXT REFERENCES acceptance_seat(seat_id),
  accepted_by TEXT REFERENCES api_key(key_id),
  request_class TEXT NOT NULL,
  request_class_version INTEGER NOT NULL,
  config_version INTEGER NOT NULL,
  stage TEXT NOT NULL,
  declared_predicate_text TEXT NOT NULL,
  declared_predicate_spec TEXT NOT NULL CHECK (json_valid(declared_predicate_spec)),
  declared_predicate_version INTEGER NOT NULL,
  predicate_recorded_at TEXT NOT NULL,
  first_call_at TEXT,
  containers_used INTEGER NOT NULL DEFAULT 0 CHECK (containers_used >= 0),
  agent_slots_peak INTEGER NOT NULL DEFAULT 0 CHECK (agent_slots_peak >= 0),
  context_ceiling INTEGER NOT NULL,
  class_change_approved INTEGER NOT NULL DEFAULT 0 CHECK (class_change_approved IN (0, 1)),
  internal_calls_count INTEGER NOT NULL DEFAULT 0 CHECK (internal_calls_count >= 0),
  internal_calls_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(internal_calls_json)),
  -- Per-call provider-invoice actuals from a reconciliation revision. The original
  -- internal_calls_json snapshot is immutable across revisions; reconciled per-call actuals
  -- live here, so the ledger preserves both what was captured at close and what was invoiced.
  reconciliation_calls_json TEXT CHECK (reconciliation_calls_json IS NULL OR json_valid(reconciliation_calls_json)),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  retries INTEGER NOT NULL DEFAULT 0 CHECK (retries >= 0),
  failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  failure_reasons_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(failure_reasons_json)),
  internal_cost_estimate REAL CHECK (internal_cost_estimate IS NULL OR internal_cost_estimate >= 0),
  internal_cost_actual REAL CHECK (internal_cost_actual IS NULL OR internal_cost_actual >= 0),
  reconciliation_delta REAL,
  reconciled_at TEXT,
  reconciliation_source TEXT CHECK (
    reconciliation_source IS NULL
    OR reconciliation_source IN ('close_explicit_actual', 'close_provider_rate', 'provider_invoice')
  ),
  provider_invoice_ref TEXT,
  equivalent_list_price REAL CHECK (equivalent_list_price IS NULL OR equivalent_list_price >= 0),
  quoted_price_usd REAL NOT NULL CHECK (quoted_price_usd >= 0),
  customer_price_usd REAL NOT NULL CHECK (customer_price_usd >= 0),
  acceptance_result TEXT NOT NULL CHECK (
    acceptance_result IN ('accepted', 'rejected', 'failed', 'aborted', 'held')
  ),
  accepted_at TEXT,
  rework_count INTEGER NOT NULL DEFAULT 0 CHECK (rework_count >= 0),
  first_pass INTEGER NOT NULL DEFAULT 0 CHECK (first_pass IN (0, 1)),
  billable INTEGER NOT NULL CHECK (billable IN (0, 1)),
  billable_reason TEXT NOT NULL,
  latency_ms INTEGER CHECK (latency_ms IS NULL OR latency_ms >= 0),
  completion_source TEXT NOT NULL CHECK (
    completion_source IN ('first_attempt', 'provider_retry', 'our_retry', 'cache_hit', 'none')
  ),
  cache_key TEXT,
  cache_hit INTEGER NOT NULL DEFAULT 0 CHECK (cache_hit IN (0, 1)),
  blocker TEXT,
  reason TEXT,
  correction_reason TEXT,
  created_at TEXT NOT NULL,
  closed_at TEXT NOT NULL,
  UNIQUE (request_id, revision)
);

CREATE INDEX IF NOT EXISTS idx_request_ledger_request ON request_ledger (request_id, revision);
CREATE INDEX IF NOT EXISTS idx_request_ledger_org ON request_ledger (org_id, closed_at);
CREATE INDEX IF NOT EXISTS idx_request_ledger_acceptance ON request_ledger (acceptance_result, billable);

-- Effective row per request = highest revision. There is no UPDATE path: a correction or
-- reconciliation is a new higher revision that names the row it supersedes.
CREATE VIEW IF NOT EXISTS request_ledger_effective AS
SELECT l.*
FROM request_ledger AS l
WHERE l.revision = (
  SELECT MAX(l2.revision) FROM request_ledger AS l2 WHERE l2.request_id = l.request_id
);

-- ---------------------------------------------------------------------------
-- 5. Egress dispositions (ledger-adjacent; Zero Trust default-deny log)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS egress_disposition (
  disposition_id TEXT PRIMARY KEY,
  org_id TEXT,
  request_id TEXT,
  key_id TEXT,
  destination_host TEXT NOT NULL,
  destination_port INTEGER CHECK (destination_port IS NULL OR (destination_port >= 1 AND destination_port <= 65535)),
  protocol TEXT,
  verdict TEXT NOT NULL DEFAULT 'denied' CHECK (verdict IN ('denied', 'would_deny')),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  rule_id TEXT,
  policy_id TEXT,
  source TEXT NOT NULL CHECK (source IN ('zero-trust-gateway', 'host', 'worker', 'test')),
  observed_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  recorded_by TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_egress_disposition_org ON egress_disposition (org_id, observed_at);
CREATE INDEX IF NOT EXISTS idx_egress_disposition_request ON egress_disposition (request_id);

-- ---------------------------------------------------------------------------
-- 6. Append-only / immutability triggers
-- ---------------------------------------------------------------------------

-- 6.1 request_ledger: no UPDATE, no DELETE.
CREATE TRIGGER IF NOT EXISTS trg_request_ledger_no_update
BEFORE UPDATE ON request_ledger
BEGIN
  SELECT RAISE(ABORT, 'request_ledger_append_only');
END;

CREATE TRIGGER IF NOT EXISTS trg_request_ledger_no_delete
BEFORE DELETE ON request_ledger
BEGIN
  SELECT RAISE(ABORT, 'request_ledger_append_only');
END;

-- 6.2 request_ledger: supersession chain integrity (revision 1 has no predecessor; every
-- later revision must name the same request's previous revision).
CREATE TRIGGER IF NOT EXISTS trg_request_ledger_supersede_chain
BEFORE INSERT ON request_ledger
BEGIN
  SELECT CASE
    WHEN NEW.revision = 1 AND NEW.supersedes_ledger_id IS NOT NULL
      THEN RAISE(ABORT, 'request_ledger_bad_supersede')
    WHEN NEW.revision > 1 AND NEW.supersedes_ledger_id IS NULL
      THEN RAISE(ABORT, 'request_ledger_bad_supersede')
    WHEN NEW.revision > 1 AND NOT EXISTS (
      SELECT 1 FROM request_ledger AS p
      WHERE p.ledger_id = NEW.supersedes_ledger_id
        AND p.request_id = NEW.request_id
        AND p.revision = NEW.revision - 1
    )
      THEN RAISE(ABORT, 'request_ledger_bad_supersede')
    WHEN NEW.revision > 1 AND EXISTS (
      SELECT 1 FROM request_ledger AS prev
      WHERE prev.request_id = NEW.request_id
        AND prev.revision = NEW.revision - 1
        AND (
          prev.idempotency_key IS NOT NEW.idempotency_key
          OR prev.org_id IS NOT NEW.org_id
          OR prev.env IS NOT NEW.env
          OR prev.key_id IS NOT NEW.key_id
          OR prev.seat_id IS NOT NEW.seat_id
          OR prev.accepted_by IS NOT NEW.accepted_by
          OR prev.request_class IS NOT NEW.request_class
          OR prev.request_class_version IS NOT NEW.request_class_version
          OR prev.config_version IS NOT NEW.config_version
          OR prev.stage IS NOT NEW.stage
          OR prev.declared_predicate_text IS NOT NEW.declared_predicate_text
          OR prev.declared_predicate_spec IS NOT NEW.declared_predicate_spec
          OR prev.declared_predicate_version IS NOT NEW.declared_predicate_version
          OR prev.predicate_recorded_at IS NOT NEW.predicate_recorded_at
          OR prev.first_call_at IS NOT NEW.first_call_at
          OR prev.containers_used IS NOT NEW.containers_used
          OR prev.agent_slots_peak IS NOT NEW.agent_slots_peak
          OR prev.context_ceiling IS NOT NEW.context_ceiling
          OR prev.class_change_approved IS NOT NEW.class_change_approved
          OR prev.internal_calls_count IS NOT NEW.internal_calls_count
          OR prev.internal_calls_json IS NOT NEW.internal_calls_json
          OR prev.attempts IS NOT NEW.attempts
          OR prev.retries IS NOT NEW.retries
          OR prev.failure_count IS NOT NEW.failure_count
          OR prev.failure_reasons_json IS NOT NEW.failure_reasons_json
          OR prev.internal_cost_estimate IS NOT NEW.internal_cost_estimate
          OR prev.equivalent_list_price IS NOT NEW.equivalent_list_price
          OR prev.quoted_price_usd IS NOT NEW.quoted_price_usd
          OR prev.customer_price_usd IS NOT NEW.customer_price_usd
          OR prev.acceptance_result IS NOT NEW.acceptance_result
          OR prev.accepted_at IS NOT NEW.accepted_at
          OR prev.rework_count IS NOT NEW.rework_count
          OR prev.first_pass IS NOT NEW.first_pass
          OR prev.billable IS NOT NEW.billable
          OR prev.billable_reason IS NOT NEW.billable_reason
          OR prev.latency_ms IS NOT NEW.latency_ms
          OR prev.completion_source IS NOT NEW.completion_source
          OR prev.cache_key IS NOT NEW.cache_key
          OR prev.cache_hit IS NOT NEW.cache_hit
          OR prev.blocker IS NOT NEW.blocker
          OR prev.reason IS NOT NEW.reason
          OR prev.closed_at IS NOT NEW.closed_at
          OR prev.created_at IS NOT NEW.created_at
        )
    )
      THEN RAISE(ABORT, 'request_ledger_supersede_changes_billing_truth')
  END;
END;

-- 6.3 request_call / request_event: append-only.
CREATE TRIGGER IF NOT EXISTS trg_request_call_no_update
BEFORE UPDATE ON request_call
BEGIN
  SELECT RAISE(ABORT, 'request_call_append_only');
END;

CREATE TRIGGER IF NOT EXISTS trg_request_call_no_delete
BEFORE DELETE ON request_call
BEGIN
  SELECT RAISE(ABORT, 'request_call_append_only');
END;

CREATE TRIGGER IF NOT EXISTS trg_request_event_no_update
BEFORE UPDATE ON request_event
BEGIN
  SELECT RAISE(ABORT, 'request_event_append_only');
END;

CREATE TRIGGER IF NOT EXISTS trg_request_event_no_delete
BEFORE DELETE ON request_event
BEGIN
  SELECT RAISE(ABORT, 'request_event_append_only');
END;

-- 6.4 Middleware config audit, snapshot and version rows: append-only. Current values may be
-- updated (with an audit row in the same transaction) but never deleted.
CREATE TRIGGER IF NOT EXISTS trg_middleware_config_audit_no_update
BEFORE UPDATE ON middleware_config_audit
BEGIN
  SELECT RAISE(ABORT, 'middleware_config_audit_append_only');
END;

CREATE TRIGGER IF NOT EXISTS trg_middleware_config_audit_no_delete
BEFORE DELETE ON middleware_config_audit
BEGIN
  SELECT RAISE(ABORT, 'middleware_config_audit_append_only');
END;

CREATE TRIGGER IF NOT EXISTS trg_middleware_config_snapshot_no_update
BEFORE UPDATE ON middleware_config_snapshot
BEGIN
  SELECT RAISE(ABORT, 'middleware_config_snapshot_append_only');
END;

CREATE TRIGGER IF NOT EXISTS trg_middleware_config_snapshot_no_delete
BEFORE DELETE ON middleware_config_snapshot
BEGIN
  SELECT RAISE(ABORT, 'middleware_config_snapshot_append_only');
END;

CREATE TRIGGER IF NOT EXISTS trg_middleware_config_version_no_update
BEFORE UPDATE ON middleware_config_version
BEGIN
  SELECT RAISE(ABORT, 'middleware_config_version_append_only');
END;

CREATE TRIGGER IF NOT EXISTS trg_middleware_config_version_no_delete
BEFORE DELETE ON middleware_config_version
BEGIN
  SELECT RAISE(ABORT, 'middleware_config_version_append_only');
END;

CREATE TRIGGER IF NOT EXISTS trg_middleware_config_no_delete
BEFORE DELETE ON middleware_config
BEGIN
  SELECT RAISE(ABORT, 'middleware_config_no_delete');
END;

-- 6.5 Admin audit and egress dispositions: append-only.
CREATE TRIGGER IF NOT EXISTS trg_admin_audit_no_update
BEFORE UPDATE ON admin_audit
BEGIN
  SELECT RAISE(ABORT, 'admin_audit_append_only');
END;

CREATE TRIGGER IF NOT EXISTS trg_admin_audit_no_delete
BEFORE DELETE ON admin_audit
BEGIN
  SELECT RAISE(ABORT, 'admin_audit_append_only');
END;

CREATE TRIGGER IF NOT EXISTS trg_egress_disposition_no_update
BEFORE UPDATE ON egress_disposition
BEGIN
  SELECT RAISE(ABORT, 'egress_disposition_append_only');
END;

CREATE TRIGGER IF NOT EXISTS trg_egress_disposition_no_delete
BEFORE DELETE ON egress_disposition
BEGIN
  SELECT RAISE(ABORT, 'egress_disposition_append_only');
END;

-- 6.6 API keys: identity fields never change; revocation is final; keys are never deleted.
CREATE TRIGGER IF NOT EXISTS trg_api_key_no_delete
BEFORE DELETE ON api_key
BEGIN
  SELECT RAISE(ABORT, 'api_key_no_delete');
END;

CREATE TRIGGER IF NOT EXISTS trg_api_key_immutable_fields
BEFORE UPDATE ON api_key
WHEN NEW.hash IS NOT OLD.hash
  OR NEW.prefix IS NOT OLD.prefix
  OR NEW.org_id IS NOT OLD.org_id
  OR NEW.env IS NOT OLD.env
  OR NEW.scopes IS NOT OLD.scopes
  OR NEW.is_acceptance_authority IS NOT OLD.is_acceptance_authority
  OR NEW.seat_id IS NOT OLD.seat_id
  OR NEW.label IS NOT OLD.label
  OR NEW.created_by IS NOT OLD.created_by
  OR NEW.created_at IS NOT OLD.created_at
  OR NEW.expires_at IS NOT OLD.expires_at
BEGIN
  SELECT RAISE(ABORT, 'api_key_immutable_fields');
END;

CREATE TRIGGER IF NOT EXISTS trg_api_key_revocation_final
BEFORE UPDATE ON api_key
WHEN OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NOT OLD.revoked_at
BEGIN
  SELECT RAISE(ABORT, 'api_key_revocation_final');
END;

CREATE TRIGGER IF NOT EXISTS trg_api_key_revoked_at_monotonic
BEFORE UPDATE ON api_key
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL AND NEW.revoked_at = ''
BEGIN
  SELECT RAISE(ABORT, 'api_key_invalid_revocation');
END;

-- 6.7 Requests are never deleted (the ledger references them); accepting/rejecting is final
-- on the request row (enforced in the Worker; the ledger carries the immutable record).
CREATE TRIGGER IF NOT EXISTS trg_billing_request_no_delete
BEFORE DELETE ON billing_request
BEGIN
  SELECT RAISE(ABORT, 'billing_request_no_delete');
END;


-- 6.8 INSERT OR REPLACE conflict guards.
-- SQLite's REPLACE conflict resolution deletes the conflicting row and inserts a new one;
-- with recursive_triggers=0 (the SQLite/D1 default) DELETE triggers do NOT fire during that
-- delete, so REPLACE could bypass the append-only/no-delete/immutability triggers above.
-- Each BEFORE INSERT guard aborts when a conflicting row already exists. A normal INSERT of
-- a new row is unaffected; a REPLACE of an existing row is refused (use the explicit update
-- paths for api_key.revoked_at/last_used_at, middleware_config, billing_request state and
-- credential_reference metadata; append-only tables accept only new rows).
CREATE TRIGGER IF NOT EXISTS trg_request_ledger_no_replace
BEFORE INSERT ON request_ledger
WHEN EXISTS (
  SELECT 1 FROM request_ledger AS existing
  WHERE existing.ledger_id = NEW.ledger_id
     OR (existing.request_id = NEW.request_id AND existing.revision = NEW.revision)
)
BEGIN
  SELECT RAISE(ABORT, 'request_ledger_no_replace');
END;

CREATE TRIGGER IF NOT EXISTS trg_request_call_no_replace
BEFORE INSERT ON request_call
WHEN EXISTS (
  SELECT 1 FROM request_call AS existing
  WHERE existing.call_id = NEW.call_id
     OR (existing.request_id = NEW.request_id AND existing.seq = NEW.seq)
     OR (NEW.call_ref IS NOT NULL AND existing.request_id = NEW.request_id AND existing.call_ref = NEW.call_ref)
)
BEGIN
  SELECT RAISE(ABORT, 'request_call_no_replace');
END;

CREATE TRIGGER IF NOT EXISTS trg_request_event_no_replace
BEFORE INSERT ON request_event
WHEN EXISTS (
  SELECT 1 FROM request_event AS existing
  WHERE existing.event_id = NEW.event_id
     OR (existing.request_id = NEW.request_id AND existing.seq = NEW.seq)
)
BEGIN
  SELECT RAISE(ABORT, 'request_event_no_replace');
END;

CREATE TRIGGER IF NOT EXISTS trg_middleware_config_audit_no_replace
BEFORE INSERT ON middleware_config_audit
WHEN EXISTS (SELECT 1 FROM middleware_config_audit AS existing WHERE existing.audit_id = NEW.audit_id)
BEGIN
  SELECT RAISE(ABORT, 'middleware_config_audit_no_replace');
END;

CREATE TRIGGER IF NOT EXISTS trg_middleware_config_snapshot_no_replace
BEFORE INSERT ON middleware_config_snapshot
WHEN EXISTS (
  SELECT 1 FROM middleware_config_snapshot AS existing
  WHERE existing.version = NEW.version AND existing.key = NEW.key AND existing.scope = NEW.scope
)
BEGIN
  SELECT RAISE(ABORT, 'middleware_config_snapshot_no_replace');
END;

CREATE TRIGGER IF NOT EXISTS trg_middleware_config_version_no_replace
BEFORE INSERT ON middleware_config_version
WHEN EXISTS (SELECT 1 FROM middleware_config_version AS existing WHERE existing.version = NEW.version)
BEGIN
  SELECT RAISE(ABORT, 'middleware_config_version_no_replace');
END;

CREATE TRIGGER IF NOT EXISTS trg_admin_audit_no_replace
BEFORE INSERT ON admin_audit
WHEN EXISTS (SELECT 1 FROM admin_audit AS existing WHERE existing.audit_id = NEW.audit_id)
BEGIN
  SELECT RAISE(ABORT, 'admin_audit_no_replace');
END;

CREATE TRIGGER IF NOT EXISTS trg_egress_disposition_no_replace
BEFORE INSERT ON egress_disposition
WHEN EXISTS (SELECT 1 FROM egress_disposition AS existing WHERE existing.disposition_id = NEW.disposition_id)
BEGIN
  SELECT RAISE(ABORT, 'egress_disposition_no_replace');
END;

CREATE TRIGGER IF NOT EXISTS trg_api_key_no_replace
BEFORE INSERT ON api_key
WHEN EXISTS (
  SELECT 1 FROM api_key AS existing
  WHERE existing.key_id = NEW.key_id OR existing.hash = NEW.hash
)
BEGIN
  SELECT RAISE(ABORT, 'api_key_no_replace');
END;

CREATE TRIGGER IF NOT EXISTS trg_billing_request_no_replace
BEFORE INSERT ON billing_request
WHEN EXISTS (
  SELECT 1 FROM billing_request AS existing
  WHERE existing.request_id = NEW.request_id
     OR (existing.org_id = NEW.org_id AND existing.env = NEW.env AND existing.idempotency_key = NEW.idempotency_key)
)
BEGIN
  SELECT RAISE(ABORT, 'billing_request_no_replace');
END;

CREATE TRIGGER IF NOT EXISTS trg_middleware_config_no_replace
BEFORE INSERT ON middleware_config
WHEN EXISTS (
  SELECT 1 FROM middleware_config AS existing
  WHERE existing.key = NEW.key AND existing.scope = NEW.scope
)
BEGIN
  SELECT RAISE(ABORT, 'middleware_config_no_replace');
END;

CREATE TRIGGER IF NOT EXISTS trg_org_no_replace
BEFORE INSERT ON org
WHEN EXISTS (SELECT 1 FROM org AS existing WHERE existing.org_id = NEW.org_id OR existing.slug = NEW.slug)
BEGIN
  SELECT RAISE(ABORT, 'org_no_replace');
END;

CREATE TRIGGER IF NOT EXISTS trg_acceptance_seat_no_replace
BEFORE INSERT ON acceptance_seat
WHEN EXISTS (SELECT 1 FROM acceptance_seat AS existing WHERE existing.seat_id = NEW.seat_id)
BEGIN
  SELECT RAISE(ABORT, 'acceptance_seat_no_replace');
END;

CREATE TRIGGER IF NOT EXISTS trg_request_class_no_replace
BEFORE INSERT ON request_class
WHEN EXISTS (SELECT 1 FROM request_class AS existing WHERE existing.id = NEW.id AND existing.version = NEW.version)
BEGIN
  SELECT RAISE(ABORT, 'request_class_no_replace');
END;

CREATE TRIGGER IF NOT EXISTS trg_credential_reference_no_replace
BEFORE INSERT ON credential_reference
WHEN EXISTS (SELECT 1 FROM credential_reference AS existing WHERE existing.reference_id = NEW.reference_id)
BEGIN
  SELECT RAISE(ABORT, 'credential_reference_no_replace');
END;

-- ---------------------------------------------------------------------------
-- 7. Shipped defaults (fresh install)
-- ---------------------------------------------------------------------------

-- Default org and acceptance-authority seat. A key still has to be issued by the operator
-- (ADMIN_TOKEN); no API key is seeded. Seeds use INSERT ... SELECT ... WHERE NOT EXISTS so a
-- replay of this migration inserts 0 rows and never hits the no-replace guards.
INSERT INTO org (org_id, name, slug, created_at, created_by)
SELECT 'org_default', 'Default org', 'default', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'system'
WHERE NOT EXISTS (SELECT 1 FROM org WHERE org_id = 'org_default' OR slug = 'default');

INSERT INTO acceptance_seat (seat_id, org_id, holder_ref, is_acceptance_authority, created_at)
SELECT 'seat_default', 'org_default', 'owner', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE NOT EXISTS (SELECT 1 FROM acceptance_seat WHERE seat_id = 'seat_default');

INSERT INTO request_class (id, version, display_name, description, active, created_at)
SELECT 'standard', 1, 'Standard request',
  'Shipped default request class. Ceilings and price live in the versioned middleware config (scope request_class:standard).',
  1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE NOT EXISTS (SELECT 1 FROM request_class WHERE id = 'standard' AND version = 1);

-- Known credential references (metadata only, no values). Cloudflare Secrets Store is the
-- source of truth: store `glaude-gode` id 069bb93326014bbfb1de15fefd410972. The existing
-- store secrets are `workers`-scoped; AI Gateway BYOK needs the `ai_gateway` scope added, and
-- gatekeepers that read string env secrets need an async `.get()` adapter before binding.
-- Own Worker tokens (ADMIN_TOKEN / FINDINGS_TOKEN / HOST_TOKEN) resolve from a plain env
-- string or a `*_SECRET` Secrets Store binding; their rows below are `planned`.
WITH seed (reference_id, provider, account, secret_name, store_name, store_id, scopes, status, last_used_at, flow, expires_at, remote, notes) AS (VALUES
  ('ref_gh_token', 'github', 'Glaude-Gode-Harness', 'GH_TOKEN', 'glaude-gode', '069bb93326014bbfb1de15fefd410972', '["workers"]', 'active', NULL, 'github-pat-or-oauth', NULL, 'github.com', 'Metadata reference only. The value lives in Cloudflare Secrets Store (glaude-gode) and is never stored in D1 or this Worker.'),
  ('ref_ai_gateway_byok', 'cloudflare-ai-gateway', '6ebd6fd405000633fd2129468f69c9da', 'provider BYOK keys (store-level)', 'glaude-gode', '069bb93326014bbfb1de15fefd410972', '["workers"]', 'scope_gap', NULL, 'ai-gateway-byok', NULL, 'gateway.ai.cloudflare.com', 'AI Gateway BYOK requires the ai_gateway scope added: existing store secrets are workers-only. Gatekeepers that read string env secrets need an async .get() adapter before binding.'),
  ('ref_admin_token', 'aios-findings-worker', 'race-team-findings', 'ADMIN_TOKEN', 'glaude-gode', '069bb93326014bbfb1de15fefd410972', '["workers"]', 'planned', NULL, 'worker-secret-binding', NULL, 'race-team-findings.glaudegode.workers.dev', 'Operator boundary token. Resolved from a plain env string (tests/local) or the ADMIN_TOKEN_SECRET Secrets Store binding .get(); never stored in D1.'),
  ('ref_findings_token', 'aios-findings-worker', 'race-team-findings', 'FINDINGS_TOKEN', 'glaude-gode', '069bb93326014bbfb1de15fefd410972', '["workers"]', 'planned', NULL, 'worker-secret-binding', NULL, 'race-team-findings.glaudegode.workers.dev', 'Findings bearer. Resolved from a plain env string or the FINDINGS_TOKEN_SECRET binding .get(); also authorizes the Host egress disposition path.'),
  ('ref_host_token', 'aios-findings-worker', 'race-team-findings', 'HOST_TOKEN', 'glaude-gode', '069bb93326014bbfb1de15fefd410972', '["workers"]', 'planned', NULL, 'worker-secret-binding', NULL, 'race-team-findings.glaudegode.workers.dev', 'Host-only token paired with FINDINGS_TOKEN for egress disposition reporting. Resolved from a plain env string or the HOST_TOKEN_SECRET binding .get(); never a tenant key.')
)
INSERT INTO credential_reference (reference_id, provider, account, secret_name, store_name, store_id, scopes, status, last_used_at, flow, expires_at, remote, notes, created_at, updated_at)
SELECT reference_id, provider, account, secret_name, store_name, store_id, scopes, status, last_used_at, flow, expires_at, remote, notes,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM seed
WHERE NOT EXISTS (SELECT 1 FROM credential_reference AS existing WHERE existing.reference_id = seed.reference_id);

-- Config version 1: shipped defaults. Exactly one MoE model (the Cloudflare AI Gateway Auto
-- Router route `cloudflare-auto-router/auto`) is assigned to every role; all other values
-- are the registry defaults in src/billing-config.mjs.
INSERT INTO middleware_config_version (version, created_at, created_by, reason, change_count)
SELECT 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'system',
  'shipped default configuration (migration 0052)', 0
WHERE NOT EXISTS (SELECT 1 FROM middleware_config_version WHERE version = 1);

WITH seed (key, scope, value) AS (VALUES
  ('router.model.classifier', 'global', 'cloudflare-auto-router/auto'),
  ('router.model.researcher', 'global', 'cloudflare-auto-router/auto'),
  ('router.model.analyst', 'global', 'cloudflare-auto-router/auto'),
  ('router.model.builder', 'global', 'cloudflare-auto-router/auto'),
  ('router.model.validator', 'global', 'cloudflare-auto-router/auto'),
  ('router.model.tester', 'global', 'cloudflare-auto-router/auto'),
  ('router.model.publisher', 'global', 'cloudflare-auto-router/auto'),
  ('router.temperature', 'global', '0'),
  ('router.max_output_tokens', 'global', '8192'),
  ('gateway.id', 'global', 'default'),
  ('gateway.cache_ttl_seconds', 'global', '0'),
  ('gateway.collect_log', 'global', 'true'),
  ('cache.tenant_scoped', 'global', 'true'),
  ('org.max_containers', 'global', '4'),
  ('request.max_attempts', 'request_class:standard', '3'),
  ('request.max_retries', 'request_class:standard', '2'),
  ('request.context_ceiling_tokens', 'request_class:standard', '1000000'),
  ('request.max_containers', 'request_class:standard', '4'),
  ('request.max_agent_slots', 'request_class:standard', '8'),
  ('pricing.request_class.usd', 'request_class:standard', '10.00')
)
INSERT INTO middleware_config (key, scope, value, version, updated_at, updated_by)
SELECT key, scope, value, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'system'
FROM seed
WHERE NOT EXISTS (SELECT 1 FROM middleware_config AS existing WHERE existing.key = seed.key AND existing.scope = seed.scope);

INSERT INTO middleware_config_snapshot (version, key, scope, value)
SELECT 1, key, scope, value FROM middleware_config
WHERE NOT EXISTS (SELECT 1 FROM middleware_config_snapshot WHERE version = 1);

-- Assert after apply (full chain):
--   org = 1 (org_default); acceptance_seat = 1 (seat_default); request_class = 1 (standard v1);
--   middleware_config_version = 1; middleware_config = 20; middleware_config_snapshot = 20;
--   middleware_config_audit = 0; admin_audit = 0; api_key = 0; billing_request = 0;
--   request_ledger = 0; request_call = 0; request_event = 0; egress_disposition = 0;
--   credential_reference = 5 (metadata only; zero credential values).
--   router.model.* = 7 rows, all 'cloudflare-auto-router/auto'.
