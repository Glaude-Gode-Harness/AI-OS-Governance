-- 0013_incidents.sql — the incident is the unit of accountability.
CREATE TABLE IF NOT EXISTS incidents (
  id              TEXT PRIMARY KEY,          -- inc_<hex>
  fingerprint     TEXT NOT NULL,             -- matches governance_findings.fingerprint
  opened_at       TEXT NOT NULL,
  severity        TEXT NOT NULL CHECK (severity IN ('blocking','major','minor','advisory')),
  status          TEXT NOT NULL DEFAULT 'open'
                    CHECK (status IN ('open','triaged','repair_proposed','repair_applied','verified','closed','dismissed')),
  owner_agent_id  TEXT,
  owner_role      TEXT,
  decision        TEXT,                      -- approve_repair | defer | dismiss | escalate
  decision_record TEXT,                      -- gate/decision record id (never free text)
  repair_action   TEXT,
  repair_evidence TEXT,                      -- before/after digests
  escalated_at    TEXT,
  closed_at       TEXT,
  FOREIGN KEY (fingerprint) REFERENCES governance_findings(fingerprint)
);
CREATE TABLE IF NOT EXISTS incident_events (
  id         TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL,
  at         TEXT NOT NULL,
  actor      TEXT NOT NULL,
  kind       TEXT NOT NULL,                 -- opened | seen | proposed | applied | verified | escalated | closed
  note       TEXT,
  digest     TEXT,
  FOREIGN KEY (incident_id) REFERENCES incidents(id)
);
CREATE INDEX IF NOT EXISTS idx_inc_status ON incidents(status, severity);
CREATE INDEX IF NOT EXISTS idx_inc_fp ON incidents(fingerprint);
CREATE INDEX IF NOT EXISTS idx_incident_events ON incident_events(incident_id, at);
