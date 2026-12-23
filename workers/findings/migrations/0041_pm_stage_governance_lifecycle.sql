-- 0041: Align project_focus.stage with the canonical governance lifecycle
-- (pre_research, research, pre_planning, planning, review, pre_coding, coding, publishing).
-- The seven-stage PM projection is normalised onto the governance lifecycle:
-- idea->pre_research, plan->planning, build->coding, publish->publishing,
-- operate->publishing (post-publish has no governance stage).
PRAGMA foreign_keys = ON;

CREATE TABLE project_focus_new (
  project_id TEXT PRIMARY KEY REFERENCES project(id),
  objective TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('pre_research','research','pre_planning','planning','review','pre_coding','coding','publishing')),
  active_goal_id TEXT REFERENCES goal(id),
  success_criteria_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(success_criteria_json)),
  knowledge_refs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(knowledge_refs_json)),
  set_by TEXT NOT NULL,
  set_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1)
);

INSERT INTO project_focus_new (project_id, objective, stage, active_goal_id, success_criteria_json, knowledge_refs_json, set_by, set_at, revision)
SELECT project_id, objective,
  CASE stage
    WHEN 'idea' THEN 'pre_research'
    WHEN 'plan' THEN 'planning'
    WHEN 'build' THEN 'coding'
    WHEN 'publish' THEN 'publishing'
    WHEN 'operate' THEN 'publishing'
    ELSE stage
  END,
  active_goal_id, success_criteria_json, knowledge_refs_json, set_by, set_at, revision
FROM project_focus;

DROP TABLE project_focus;
ALTER TABLE project_focus_new RENAME TO project_focus;

CREATE INDEX IF NOT EXISTS idx_project_focus_stage ON project_focus(stage);

CREATE TRIGGER IF NOT EXISTS trg_project_focus_revision_bump BEFORE UPDATE ON project_focus
WHEN NEW.revision <> OLD.revision + 1
BEGIN SELECT RAISE(ABORT, 'project_focus revision must increment by 1'); END;

CREATE TRIGGER IF NOT EXISTS trg_project_focus_event_insert AFTER INSERT ON project_focus
BEGIN
  INSERT INTO board_event (id, entity_type, entity_id, event_type, actor, actor_session, at, revision_before, revision_after, before_json, after_json)
  VALUES ('be_' || lower(hex(randomblob(8))), 'project', NEW.project_id, 'focus_set', NEW.set_by, NULL, NEW.set_at,
          NULL, NEW.revision, NULL,
          json_object('stage', NEW.stage, 'activeGoalId', NEW.active_goal_id, 'objective', NEW.objective, 'revision', NEW.revision));
END;

CREATE TRIGGER IF NOT EXISTS trg_project_focus_event_update AFTER UPDATE ON project_focus
BEGIN
  INSERT INTO board_event (id, entity_type, entity_id, event_type, actor, actor_session, at, revision_before, revision_after, before_json, after_json)
  VALUES ('be_' || lower(hex(randomblob(8))), 'project', NEW.project_id, 'focus_set', NEW.set_by, NULL, NEW.set_at,
          OLD.revision, NEW.revision,
          json_object('stage', OLD.stage, 'activeGoalId', OLD.active_goal_id, 'objective', OLD.objective, 'revision', OLD.revision),
          json_object('stage', NEW.stage, 'activeGoalId', NEW.active_goal_id, 'objective', NEW.objective, 'revision', NEW.revision));
END;
