-- 0040_registry.sql
-- MCP registry (base layer): the durable registry for skills/plugins/runbooks/routes/schemas,
-- addressable nodes, immutable revisions, and the project-review report. This is the #0
-- "deploy MCP structure for registries" schema. It lives in the governance DB (race_team_findings)
-- and is served by the findings Worker; the Cloudflare registry-manifest schema (artifact/node/
-- artifact_revision) is the reference, adapted here to our conventions.
--
-- class_path is the owner's L1/L2/L3 hierarchy (e.g. harness/registry/grant). The parallel
-- DATA class tree uses the same column with a data/<scope>/<domain>/<object>/<field> path.
-- scope isolates harness | ai_os | app. classification carries the memory-claims domains.

CREATE TABLE IF NOT EXISTS registry_artifact (
  id             TEXT PRIMARY KEY,
  scope          TEXT NOT NULL CHECK (scope IN ('harness','ai_os','app')),
  class_path     TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('skill','plugin','runbook','route','schema')),
  name           TEXT NOT NULL,
  revision       INTEGER NOT NULL DEFAULT 1,
  classification TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(classification)),
  resource_ref   TEXT NOT NULL,
  path           TEXT,
  justification  TEXT,
  status         TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','active','retired')),
  created_by     TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE(scope, kind, name)
);

CREATE INDEX IF NOT EXISTS registry_artifact_by_class
  ON registry_artifact(scope, class_path, status);

CREATE UNIQUE INDEX IF NOT EXISTS registry_artifact_path_unique
  ON registry_artifact(scope, path) WHERE path IS NOT NULL;

-- Addressable nodes: one canonical URI per addressable thing (file/schema/symbol/config/route/data).
CREATE TABLE IF NOT EXISTS registry_node (
  id          TEXT PRIMARY KEY,
  address     TEXT NOT NULL UNIQUE,
  scope       TEXT NOT NULL CHECK (scope IN ('harness','ai_os','app')),
  class_path  TEXT,
  kind        TEXT NOT NULL CHECK (kind IN ('file','schema','symbol','config','route','data')),
  path        TEXT,
  pointer     TEXT,
  symbol      TEXT,
  line_start  INTEGER,
  line_end    INTEGER,
  content_sha TEXT,
  artifact_id TEXT REFERENCES registry_artifact(id),
  parent_id   TEXT REFERENCES registry_node(id),
  repo_sha    TEXT,
  created_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS registry_node_by_path ON registry_node(scope, path);
CREATE INDEX IF NOT EXISTS registry_node_by_parent ON registry_node(parent_id);
CREATE INDEX IF NOT EXISTS registry_node_by_kind ON registry_node(scope, kind);
CREATE INDEX IF NOT EXISTS registry_node_by_artifact ON registry_node(artifact_id);

-- Immutable revisions: a registry edit creates a new revision; existing grants do not inherit it.
CREATE TABLE IF NOT EXISTS registry_artifact_revision (
  artifact_id  TEXT NOT NULL REFERENCES registry_artifact(id),
  revision     INTEGER NOT NULL,
  content_sha  TEXT NOT NULL,
  body         TEXT,
  created_at   TEXT NOT NULL,
  created_by   TEXT,
  PRIMARY KEY (artifact_id, revision)
);

-- Project-review report: the DB side of the owner's split (DB stores recommendations,
-- the durable registry stores the registry files).
CREATE TABLE IF NOT EXISTS registry_report (
  id              TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL,
  artifact_id     TEXT REFERENCES registry_artifact(id),
  status          TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','review','accepted','superseded')),
  documentation   TEXT,
  recommendations TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(recommendations)),
  digest          TEXT,
  provenance      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS registry_report_by_project ON registry_report(project_id, status);

-- Intra-file addressing on evidence (from the Cloudflare 0040, relocated to the governance DB).
-- NOTE: ALTER TABLE ADD COLUMN is not idempotent in SQLite. The migration ledger applies 0040
-- exactly once; a re-run against an applied ledger is rejected by the ledger, not by this SQL.
ALTER TABLE claim_evidence ADD COLUMN node_id TEXT;
ALTER TABLE claim_evidence ADD COLUMN pointer TEXT;
ALTER TABLE claim_evidence ADD COLUMN line_start INTEGER;
ALTER TABLE claim_evidence ADD COLUMN line_end INTEGER;

CREATE INDEX IF NOT EXISTS claim_evidence_by_node
  ON claim_evidence(node_id) WHERE node_id IS NOT NULL;

-- A claim that points at a node must point at exactly one span.
CREATE TRIGGER IF NOT EXISTS claim_evidence_span_consistent
BEFORE INSERT ON claim_evidence
WHEN (NEW.pointer IS NOT NULL AND NEW.node_id IS NULL)
  OR (NEW.line_start IS NOT NULL AND NEW.line_end IS NULL)
  OR (NEW.line_end IS NOT NULL AND NEW.line_start IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'claim_evidence: incomplete span — set node_id with pointer, and both line_start and line_end');
END;
