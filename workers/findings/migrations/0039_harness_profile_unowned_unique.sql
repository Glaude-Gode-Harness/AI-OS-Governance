-- 0039_harness_profile_unowned_unique.sql
-- Close the NULL-distinct gap in UNIQUE(host, user_id, name): SQLite treats NULL
-- user_id values as distinct, so multiple unowned profiles could coexist with the
-- same (host, name). This partial unique index enforces one unowned profile per
-- (host, name). Additive and safe (tables are empty at apply time).
CREATE UNIQUE INDEX IF NOT EXISTS ux_harness_profile_unowned
  ON harness_profile(host, name) WHERE user_id IS NULL;
