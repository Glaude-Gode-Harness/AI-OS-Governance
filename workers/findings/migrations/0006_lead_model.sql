PRAGMA foreign_keys = ON;
ALTER TABLE planning_assignments ADD COLUMN goal TEXT;
ALTER TABLE planning_assignments ADD COLUMN tasks TEXT NOT NULL DEFAULT '[]';
ALTER TABLE planning_assignments ADD COLUMN acceptance TEXT;
ALTER TABLE planning_assignments ADD COLUMN fallback TEXT;
