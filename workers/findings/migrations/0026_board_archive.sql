-- P0 old-board archive: immutable snapshot, manifest, raw chunks and normalized rows.
-- Additive only; no foreign keys to P1 work-record tables.
-- A host/Watchdog transaction inserts one snapshot; UPDATE/DELETE are refused.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS board_archive_snapshot (
  snapshot_id TEXT PRIMARY KEY,
  schema_version INTEGER NOT NULL DEFAULT 1 CHECK (schema_version >= 1),
  captured_at TEXT NOT NULL,
  as_of TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  source_sha256 TEXT NOT NULL CHECK (length(source_sha256) = 64),
  source_bytes INTEGER NOT NULL CHECK (source_bytes >= 0),
  manifest_sha256 TEXT NOT NULL CHECK (length(manifest_sha256) = 64),
  counts_json TEXT NOT NULL CHECK (json_valid(counts_json)),
  localStorage_status TEXT NOT NULL CHECK (localStorage_status IN ('captured','unavailable','not-applicable')),
  rendered_status TEXT NOT NULL CHECK (rendered_status IN ('captured','unavailable','not-applicable')),
  read_only INTEGER NOT NULL DEFAULT 1 CHECK (read_only = 1),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS board_archive_manifest_object (
  snapshot_id TEXT NOT NULL REFERENCES board_archive_snapshot(snapshot_id),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  object_kind TEXT NOT NULL CHECK (object_kind IN ('seed','live-state','local-storage','rendered')),
  source_ref TEXT NOT NULL,
  sha256 TEXT CHECK (sha256 IS NULL OR length(sha256) = 64),
  bytes INTEGER CHECK (bytes IS NULL OR bytes >= 0),
  status TEXT NOT NULL CHECK (status IN ('captured','unavailable')),
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata_json)),
  PRIMARY KEY (snapshot_id, ordinal),
  CHECK (
    (status = 'captured' AND sha256 IS NOT NULL AND bytes IS NOT NULL)
    OR (status = 'unavailable' AND sha256 IS NULL AND bytes IS NULL)
  )
);

CREATE TABLE IF NOT EXISTS board_archive_blob_part (
  snapshot_id TEXT NOT NULL REFERENCES board_archive_snapshot(snapshot_id),
  object_kind TEXT NOT NULL CHECK (object_kind IN ('seed','live-state','local-storage','rendered')),
  part_no INTEGER NOT NULL CHECK (part_no >= 0),
  encoding TEXT NOT NULL CHECK (encoding = 'gzip+base64'),
  data TEXT NOT NULL CHECK (length(data) > 0 AND length(data) <= 200000),
  part_sha256 TEXT NOT NULL CHECK (length(part_sha256) = 64),
  chars INTEGER NOT NULL CHECK (chars > 0 AND chars <= 200000),
  PRIMARY KEY (snapshot_id, object_kind, part_no)
);

CREATE TABLE IF NOT EXISTS board_archive_project (
  snapshot_id TEXT NOT NULL REFERENCES board_archive_snapshot(snapshot_id),
  project_id TEXT NOT NULL,
  project_key TEXT,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  row_sha256 TEXT NOT NULL CHECK (length(row_sha256) = 64),
  PRIMARY KEY (snapshot_id, project_id)
);

CREATE TABLE IF NOT EXISTS board_archive_task (
  snapshot_id TEXT NOT NULL REFERENCES board_archive_snapshot(snapshot_id),
  task_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  goal_id TEXT,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  row_sha256 TEXT NOT NULL CHECK (length(row_sha256) = 64),
  PRIMARY KEY (snapshot_id, task_id)
);

CREATE TABLE IF NOT EXISTS board_archive_goal (
  snapshot_id TEXT NOT NULL REFERENCES board_archive_snapshot(snapshot_id),
  goal_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  row_sha256 TEXT NOT NULL CHECK (length(row_sha256) = 64),
  PRIMARY KEY (snapshot_id, goal_id)
);

CREATE INDEX IF NOT EXISTS idx_board_archive_task_project ON board_archive_task(project_id);
CREATE INDEX IF NOT EXISTS idx_board_archive_task_status ON board_archive_task(status);
CREATE INDEX IF NOT EXISTS idx_board_archive_goal_project ON board_archive_goal(project_id);
CREATE INDEX IF NOT EXISTS idx_board_archive_goal_status ON board_archive_goal(status);

-- Write-once: every archive row is immutable after the host insert.
CREATE TRIGGER IF NOT EXISTS trg_board_archive_snapshot_no_update
BEFORE UPDATE ON board_archive_snapshot
BEGIN
  SELECT RAISE(ABORT, 'board archive is read-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_board_archive_snapshot_no_delete
BEFORE DELETE ON board_archive_snapshot
BEGIN
  SELECT RAISE(ABORT, 'board archive is read-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_board_archive_manifest_no_update
BEFORE UPDATE ON board_archive_manifest_object
BEGIN
  SELECT RAISE(ABORT, 'board archive is read-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_board_archive_manifest_no_delete
BEFORE DELETE ON board_archive_manifest_object
BEGIN
  SELECT RAISE(ABORT, 'board archive is read-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_board_archive_blob_no_update
BEFORE UPDATE ON board_archive_blob_part
BEGIN
  SELECT RAISE(ABORT, 'board archive is read-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_board_archive_blob_no_delete
BEFORE DELETE ON board_archive_blob_part
BEGIN
  SELECT RAISE(ABORT, 'board archive is read-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_board_archive_project_no_update
BEFORE UPDATE ON board_archive_project
BEGIN
  SELECT RAISE(ABORT, 'board archive is read-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_board_archive_project_no_delete
BEFORE DELETE ON board_archive_project
BEGIN
  SELECT RAISE(ABORT, 'board archive is read-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_board_archive_task_no_update
BEFORE UPDATE ON board_archive_task
BEGIN
  SELECT RAISE(ABORT, 'board archive is read-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_board_archive_task_no_delete
BEFORE DELETE ON board_archive_task
BEGIN
  SELECT RAISE(ABORT, 'board archive is read-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_board_archive_goal_no_update
BEFORE UPDATE ON board_archive_goal
BEGIN
  SELECT RAISE(ABORT, 'board archive is read-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_board_archive_goal_no_delete
BEFORE DELETE ON board_archive_goal
BEGIN
  SELECT RAISE(ABORT, 'board archive is read-only');
END;
