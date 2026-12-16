-- 0018_governance_printable_rules.sql
-- Governance documents (AGENTS.md, DESIGN.md, ...) are printed from the database.
-- Every governance rule carries: a document, an individual number within that document,
-- a classification and the justification (why). Rule id remains the globally unique key.

CREATE TABLE IF NOT EXISTS governance_documents (
  id            TEXT PRIMARY KEY,               -- agents-md | aios-agents-md | aios-design-md | ...
  title         TEXT NOT NULL,
  description   TEXT,
  kind          TEXT NOT NULL
                CHECK (kind IN ('agent-contract','design-system','governance-model','workflow','schema','plan','readme')),
  output_path   TEXT,                           -- the document this projects to (workspace path)
  version       TEXT NOT NULL DEFAULT 'v1',
  status        TEXT NOT NULL DEFAULT 'active'
                CHECK (status IN ('active','draft','retired')),
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

ALTER TABLE governance_rules ADD COLUMN document_id TEXT REFERENCES governance_documents(id);
ALTER TABLE governance_rules ADD COLUMN rule_number INTEGER;
ALTER TABLE governance_rules ADD COLUMN classification TEXT;
ALTER TABLE governance_rules ADD COLUMN why TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_grules_doc_number
  ON governance_rules(document_id, rule_number);
CREATE INDEX IF NOT EXISTS idx_grules_document
  ON governance_rules(document_id, rule_number);

CREATE VIEW IF NOT EXISTS governance_rule_documents_v AS
SELECT
  d.id AS document_id,
  d.title,
  d.kind,
  d.output_path,
  d.version,
  d.status,
  COUNT(r.id) AS rule_count,
  SUM(CASE WHEN r.rule_number IS NULL OR r.classification IS NULL OR r.why IS NULL THEN 1 ELSE 0 END) AS incomplete_rules
FROM governance_documents d
LEFT JOIN governance_rules r ON r.document_id = d.id
GROUP BY d.id, d.title, d.kind, d.output_path, d.version, d.status;
