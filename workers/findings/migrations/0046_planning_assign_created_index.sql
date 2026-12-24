-- 0046: the planning_assignments created_at access path.
--
-- Three ORDER BY created_at shapes exist in the Worker:
--   pm-api.mjs findTaskAssignments: SELECT * FROM planning_assignments ORDER BY created_at, rowid LIMIT 1000 (unfiltered)
--   planning.mjs listAssignments:   ... WHERE [owner_session=?/role=?/status=?] ORDER BY created_at (optional filters)
--   pm-api.mjs findIntakeByIdem:    WHERE instr(inputs, ?) > 0 ORDER BY created_at, rowid (JS prefilter; not indexed)
-- The table had (owner_session,status), (role,status), (role_id,role_version) and nothing on created_at.
-- The unfiltered shape needs (created_at); the status-filtered shape needs (status, created_at).
-- (SQLite secondary indexes carry the rowid, so the unfiltered ORDER BY created_at, rowid is covered by idx_planning_assign_created.)
CREATE INDEX IF NOT EXISTS idx_planning_assign_created ON planning_assignments(created_at);
CREATE INDEX IF NOT EXISTS idx_planning_assign_status_created ON planning_assignments(status, created_at);
