PRAGMA foreign_keys = ON;

-- Identity versioning and lineage. Aggregates are projections over agent_runs.
ALTER TABLE agents ADD COLUMN role_version TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE agents ADD COLUMN lineage TEXT;
ALTER TABLE agents ADD COLUMN seat TEXT;
ALTER TABLE agents ADD COLUMN validated_runs INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agents ADD COLUMN validated_cost_usd REAL NOT NULL DEFAULT 0;

-- The run table is the event log; fairness/version are first-class.
ALTER TABLE agent_runs ADD COLUMN role_version TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE agent_runs ADD COLUMN fairness_class TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE agent_runs ADD COLUMN run_class TEXT NOT NULL DEFAULT 'clean';
ALTER TABLE agent_runs ADD COLUMN failure_class TEXT;
ALTER TABLE agent_runs ADD COLUMN validated_outcome INTEGER NOT NULL DEFAULT 0;

-- Message board boundaries: scope is mandatory for all new posts.
ALTER TABLE messages ADD COLUMN scope TEXT NOT NULL DEFAULT 'role';
ALTER TABLE messages ADD COLUMN panel_id TEXT;
ALTER TABLE messages ADD COLUMN lane_id TEXT;
ALTER TABLE messages ADD COLUMN experiment_id TEXT;
ALTER TABLE messages ADD COLUMN contains_task_content INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_agents_version ON agents(role_id, role_version);
CREATE INDEX IF NOT EXISTS idx_runs_version ON agent_runs(agent_id, role_version, fairness_class);
CREATE INDEX IF NOT EXISTS idx_messages_scope ON messages(scope, panel_id, lane_id, experiment_id);
