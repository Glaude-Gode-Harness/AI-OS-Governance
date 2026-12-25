-- 0050_app_registry.sql
--
-- AI OS app registry (owner decision O2, 2026-12-25: "AI OS app registry first,
-- with a runtime field"). Branch-only prototype: NOT APPLIED to any D1 database.
-- Apply only through the owner/Host migration route (Watchdog apply_migration);
-- do not run `wrangler d1 migrations apply --remote` from an agent session.
--
-- D1 placement: this table lives in the existing governance D1 (`race-team-findings`,
-- binding `FINDINGS_DB`) beside the records it references — the 41-template
-- `appbuilder_templates` catalog (0022), `runbooks`/`runbook_steps`/`runbook_gates`
-- (0007), `project` (0025) and `project_payload` (0039). No new D1 database and no
-- new binding are added: the app registry is app product metadata for the same
-- single-tenant project/agent plane, and keeping it here lets the Worker validate
-- template/project/runbook/payload references in the same database with no
-- cross-DB consistency or second auth/read path. A separate control DB is not
-- proven necessary while Phase 1 is one project and O1 is one path-routed Worker.
--
-- Not a second template catalog: `template_id`/`template_version` reference an
-- existing `appbuilder_templates` row (the catalog is created/researched elsewhere;
-- no template rows are seeded here and the catalog is not duplicated).
--
-- Not a second lap store and not the NULL node contract: there is NO
-- `node_contract_json` column. `runbook_ref` and `payload_ref` reference existing
-- `runbooks` / `project_payload` records by key, and `evidence_refs_json` holds
-- references (not copies). Gate verdicts and claim truth stay in their existing
-- tables; `lifecycle_state` is only the app's own draft/filled/... stage.
--
-- `settings_json` is an opaque, evolving JSON object (O2: do not freeze the
-- ~20-field NULL app settings schema before the first app exists). The Worker
-- validates JSON object shape, size/depth and rejects credential-looking keys; it
-- does not freeze a field list here.
--
-- Runtime discriminator (Cloudflare OS gadget runtime integrates later; no new
-- sandbox/runtime is created here):
--   surface-worker     points at an AI OS surface Worker page (url required)
--   cloudflare-gadget  points at a Cloudflare OS gadget (url optional; integration later)
--   external           points at an external https:// URL (url required)
--   gated-node         references an existing active runbook (runbook_ref required);
--                      no node contract is stored in this table
--
-- Read/write access is enforced by the findings Worker (`src/app-registry.mjs`):
-- reads sit behind the existing bearer / OAuth mcp:read gate; writes are Host-only
-- (legacy FINDINGS_TOKEN + x-host-token). No new auth system or approval table is
-- introduced. `visibility` is stored for the future surface/`aios-api` Access
-- layer; this Worker has no end-user identity and does not enforce per-user
-- visibility (documented limitation in the report).
--
-- Numbering: the migration chain on main ends at 0048; 0049 is reserved by the
-- unmerged `feat/aios-container-invoke-20261224` branch
-- (`0049_container_invocation.sql`). This file uses 0050 so the two branches can
-- land without a duplicate prefix. Rename only with an owner-approved migration plan.

CREATE TABLE IF NOT EXISTS app_registry (
  id                  TEXT PRIMARY KEY,
  slug                TEXT NOT NULL UNIQUE
                      CHECK (length(slug) BETWEEN 2 AND 64),
  name                TEXT NOT NULL
                      CHECK (length(trim(name)) BETWEEN 1 AND 200),
  description         TEXT NOT NULL DEFAULT ''
                      CHECK (length(description) <= 2000),
  icon                TEXT,
  project_id          TEXT,
  owner               TEXT NOT NULL DEFAULT 'owner'
                      CHECK (length(trim(owner)) BETWEEN 1 AND 128),
  template_id         TEXT,
  template_version    TEXT,
  settings_json       TEXT NOT NULL DEFAULT '{}'
                      CHECK (json_valid(settings_json) AND json_type(settings_json) = 'object'),
  runtime             TEXT NOT NULL
                      CHECK (runtime IN ('surface-worker','cloudflare-gadget','external','gated-node')),
  url                 TEXT,
  canvas              INTEGER NOT NULL DEFAULT 1 CHECK (canvas IN (0,1)),
  status              TEXT NOT NULL DEFAULT 'draft'
                      CHECK (status IN ('draft','active','paused','archived')),
  visibility          TEXT NOT NULL DEFAULT 'private'
                      CHECK (visibility IN ('private','project','authenticated','public')),
  lifecycle_state     TEXT NOT NULL DEFAULT 'draft'
                      CHECK (lifecycle_state IN ('draft','filled','validated','ready','executing','returned','accepted')),
  runbook_ref         TEXT,
  payload_ref         TEXT,
  evidence_refs_json  TEXT NOT NULL DEFAULT '[]'
                      CHECK (json_valid(evidence_refs_json) AND json_type(evidence_refs_json) = 'array'),
  revision            INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_by          TEXT,
  updated_by          TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  -- A template pin is a pair: both the existing catalog id and its version/snapshot.
  CHECK ((template_id IS NULL) = (template_version IS NULL)),
  -- Runtime-specific required references (format/existence is validated by the Worker;
  -- these CHECKs are the database backstop against a runtime without its target).
  CHECK (runtime <> 'external' OR (url IS NOT NULL AND length(trim(url)) > 0)),
  CHECK (runtime <> 'surface-worker' OR (url IS NOT NULL AND length(trim(url)) > 0)),
  CHECK (runtime <> 'gated-node' OR (runbook_ref IS NOT NULL AND length(trim(runbook_ref)) > 0))
);

-- The Apps surface lists active apps (status/visibility filters, recent first);
-- Home reads a small recent set; owner views filter by project or template.
CREATE INDEX IF NOT EXISTS idx_app_registry_status ON app_registry(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_app_registry_runtime ON app_registry(runtime, status);
CREATE INDEX IF NOT EXISTS idx_app_registry_project ON app_registry(project_id, status);
CREATE INDEX IF NOT EXISTS idx_app_registry_template ON app_registry(template_id);
