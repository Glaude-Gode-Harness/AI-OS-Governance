PRAGMA foreign_keys = ON;

-- Immutable workspace document revisions; active heads are explicit.
CREATE TABLE IF NOT EXISTS document_projection_documents (
  document_id TEXT NOT NULL,
  version TEXT NOT NULL,
  revision INTEGER NOT NULL,
  target_path TEXT NOT NULL,
  format TEXT NOT NULL CHECK (format IN ('markdown','json','yaml','text')),
  source_type TEXT NOT NULL CHECK (source_type IN ('db-rows','canonical-content','generated-from-tokens','generated-from-profile')),
  content_sha256 TEXT NOT NULL,
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','active','retired')),
  source_refs_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (document_id, version, revision),
  UNIQUE (document_id, content_sha256)
);

CREATE TABLE IF NOT EXISTS document_projection_heads (
  document_id TEXT PRIMARY KEY,
  active_version TEXT NOT NULL,
  active_revision INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (document_id, active_version, active_revision)
    REFERENCES document_projection_documents(document_id, version, revision)
);

CREATE INDEX IF NOT EXISTS idx_document_projection_target
  ON document_projection_documents(target_path, document_id, revision);
CREATE INDEX IF NOT EXISTS idx_document_projection_digest
  ON document_projection_documents(content_sha256);
