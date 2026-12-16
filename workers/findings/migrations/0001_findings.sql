PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS findings (
  id TEXT PRIMARY KEY,
  system TEXT NOT NULL DEFAULT 'manual',
  title TEXT NOT NULL,
  rule TEXT NOT NULL,
  why_it_matters TEXT NOT NULL,
  product_domain TEXT NOT NULL,
  value_categories TEXT NOT NULL,
  recommendation_action TEXT NOT NULL,
  recommendation_what TEXT NOT NULL,
  recommendation_why TEXT NOT NULL,
  impact INTEGER NOT NULL CHECK (impact BETWEEN 1 AND 5),
  effort TEXT NOT NULL,
  confidence TEXT NOT NULL,
  source_maturity TEXT NOT NULL,
  example_difference TEXT NOT NULL,
  risks TEXT NOT NULL DEFAULT '[]',
  related_findings TEXT NOT NULL DEFAULT '[]',
  owner TEXT,
  status TEXT NOT NULL DEFAULT 'proposed',
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE TABLE IF NOT EXISTS finding_evidence (
  id TEXT PRIMARY KEY,
  finding_id TEXT NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL,
  url TEXT NOT NULL,
  quote TEXT NOT NULL,
  location TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS finding_events (
  id TEXT PRIMARY KEY,
  finding_id TEXT NOT NULL,
  action TEXT NOT NULL,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_findings_domain ON findings(product_domain);
CREATE INDEX IF NOT EXISTS idx_findings_action ON findings(recommendation_action);
CREATE INDEX IF NOT EXISTS idx_findings_status ON findings(status);
CREATE INDEX IF NOT EXISTS idx_findings_created ON findings(created_at);
CREATE INDEX IF NOT EXISTS idx_evidence_finding ON finding_evidence(finding_id, position);
CREATE INDEX IF NOT EXISTS idx_events_finding ON finding_events(finding_id, at);
