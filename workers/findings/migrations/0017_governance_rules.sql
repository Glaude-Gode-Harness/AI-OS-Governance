-- 0017_governance_rules.sql
-- One row per governance rule, unique ID (rule.<slug>@<version>).
-- Rules are the enforceable obligations of the governance system; concerns and
-- onboarding questions reference them, runbooks and gates enforce them.

CREATE TABLE IF NOT EXISTS governance_rules (
  id                    TEXT PRIMARY KEY,               -- rule.<slug>@<version>
  domain_id             TEXT REFERENCES governance_domains(id), -- NULL = all domains
  title                 TEXT NOT NULL,
  statement             TEXT NOT NULL,
  obligation_type       TEXT NOT NULL
                        CHECK (obligation_type IN ('must','must_not','should','may','definition')),
  severity              TEXT NOT NULL
                        CHECK (severity IN ('blocking','major','minor','advisory')),
  authority             TEXT NOT NULL,                  -- rt/owner | host | rt/reviewer | policy
  disposition           TEXT NOT NULL DEFAULT 'adopt'
                        CHECK (disposition IN ('adopt','adapt','reject','pending')),
  source_kind           TEXT NOT NULL
                        CHECK (source_kind IN ('constitution','blueprint','workflow','design','decision','aios_source','other')),
  source_ref            TEXT NOT NULL,
  implementation_target TEXT,                           -- db.table | mcp.tool | runbook.step | gate.check | process | docs.domain
  target_ref            TEXT,                           -- concrete id/path of the target
  evidence_required     TEXT NOT NULL DEFAULT '[]',     -- JSON array
  stages                TEXT,                           -- JSON array of stages, NULL = all
  status                TEXT NOT NULL DEFAULT 'active'
                        CHECK (status IN ('active','draft','retired')),
  version               INTEGER NOT NULL DEFAULT 1,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_grules_domain
  ON governance_rules(domain_id, status, severity);
CREATE INDEX IF NOT EXISTS idx_grules_source
  ON governance_rules(source_kind, source_ref);
CREATE INDEX IF NOT EXISTS idx_grules_target
  ON governance_rules(implementation_target, target_ref);

CREATE VIEW IF NOT EXISTS governance_rule_summary_v AS
SELECT
  COALESCE(domain_id, '*') AS domain_id,
  severity,
  status,
  COUNT(*) AS rule_count
FROM governance_rules
GROUP BY COALESCE(domain_id, '*'), severity, status;
