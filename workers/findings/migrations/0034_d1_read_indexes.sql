-- 0034_d1_read_indexes.sql
-- D1 read-path indexes created on the live governance database during the
-- 2026-12-17 Workers Free daily-row-limit incident. Recording them here makes
-- fresh and restored databases receive the same indexes. Every statement is
-- idempotent so applying this migration to the live database is a safe no-op
-- for the already-present indexes while still recording the migration.
CREATE INDEX IF NOT EXISTS idx_memory_events_action_at
  ON memory_events(action, at DESC);

CREATE INDEX IF NOT EXISTS idx_velocity_sample_project_id
  ON velocity_sample(project_id, id DESC);

CREATE INDEX IF NOT EXISTS idx_task_project_id
  ON task(project_id, id);
