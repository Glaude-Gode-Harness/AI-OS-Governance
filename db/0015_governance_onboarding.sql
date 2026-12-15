-- 0015_governance_onboarding.sql
-- Project onboarding workflow as structured governance records.
-- The question set is the synchronous intake graph: every project answers all required
-- onboarding questions (accepted outcome) before research, planning, review, coding or
-- publishing can proceed. Stage results derive from answers; gates derive from results.

CREATE TABLE IF NOT EXISTS governance_domains (
  id                  TEXT PRIMARY KEY,                 -- domain.ai_os | domain.harness | ...
  name                TEXT NOT NULL,
  primary_authority   TEXT NOT NULL,
  enforcement_scope   TEXT,
  status              TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active','draft','retired')),
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS governance_question_sets (
  id                  TEXT PRIMARY KEY,                 -- qset/project-onboarding@1
  name                TEXT NOT NULL,
  version             TEXT NOT NULL,
  description         TEXT,
  status              TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active','draft','retired')),
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS governance_concerns (
  id                  TEXT PRIMARY KEY,                 -- concern.*
  title               TEXT NOT NULL,
  severity_if_missing TEXT NOT NULL
                      CHECK (severity_if_missing IN ('blocking','major','minor','advisory')),
  description         TEXT,
  status              TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active','draft','retired')),
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS governance_concern_domains (
  concern_id          TEXT NOT NULL REFERENCES governance_concerns(id),
  domain_id           TEXT NOT NULL REFERENCES governance_domains(id),
  PRIMARY KEY (concern_id, domain_id)
);

CREATE TABLE IF NOT EXISTS governance_gates (
  id                  TEXT PRIMARY KEY,                 -- gate.project-onboarding@1
  name                TEXT NOT NULL,
  domain_id           TEXT,
  stage               TEXT,
  description         TEXT,
  criteria_json       TEXT NOT NULL,                    -- structured gate criteria
  on_fail             TEXT NOT NULL DEFAULT 'block'
                      CHECK (on_fail IN ('block','return','escalate')),
  status              TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active','draft','retired')),
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS governance_stage_questions (
  id                  TEXT PRIMARY KEY,                 -- q.onboarding.01
  question_set_id     TEXT NOT NULL REFERENCES governance_question_sets(id),
  concern_id          TEXT NOT NULL REFERENCES governance_concerns(id),
  domain_id           TEXT REFERENCES governance_domains(id),  -- NULL = cross-domain
  stage               TEXT NOT NULL
                      CHECK (stage IN ('pre_research','research','pre_planning','planning','review','pre_coding','coding','publishing')),
  ordinal             INTEGER NOT NULL,
  question            TEXT NOT NULL,
  answer_type         TEXT NOT NULL
                      CHECK (answer_type IN ('text','boolean','enum','json','reference','list')),
  required            INTEGER NOT NULL DEFAULT 1 CHECK (required IN (0,1)),
  answer_schema       TEXT,                             -- structured answer contract (JSON)
  required_capability TEXT,
  gate_id             TEXT REFERENCES governance_gates(id),
  status              TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active','draft','retired')),
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  UNIQUE (question_set_id, ordinal)
);

CREATE INDEX IF NOT EXISTS idx_gsq_set_stage
  ON governance_stage_questions(question_set_id, stage, ordinal);
CREATE INDEX IF NOT EXISTS idx_gsq_concern
  ON governance_stage_questions(concern_id, stage);

CREATE TABLE IF NOT EXISTS governance_question_dependencies (
  question_id          TEXT NOT NULL REFERENCES governance_stage_questions(id),
  depends_on_question_id TEXT NOT NULL REFERENCES governance_stage_questions(id),
  PRIMARY KEY (question_id, depends_on_question_id)
);

CREATE TABLE IF NOT EXISTS governance_onboarding_projects (
  id                  TEXT PRIMARY KEY,                 -- project id
  name                TEXT NOT NULL,
  owner_id            TEXT NOT NULL,                    -- rt/owner principal
  owner_role          TEXT NOT NULL,                    -- role record id
  domain_ids          TEXT NOT NULL DEFAULT '[]',       -- JSON array of domain ids
  question_set_id     TEXT NOT NULL REFERENCES governance_question_sets(id),
  status              TEXT NOT NULL DEFAULT 'onboarding'
                      CHECK (status IN ('onboarding','blocked','ready','completed','archived')),
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS governance_stage_results (
  id                  TEXT PRIMARY KEY,
  project_id          TEXT NOT NULL REFERENCES governance_onboarding_projects(id),
  question_id         TEXT NOT NULL REFERENCES governance_stage_questions(id),
  concern_id          TEXT NOT NULL,
  domain_id           TEXT,
  stage               TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'unanswered'
                      CHECK (status IN ('unanswered','answered','blocked','routed')),
  outcome             TEXT
                      CHECK (outcome IS NULL OR outcome IN ('accept','block','return','escalate')),
  reason_code         TEXT,
  reason_text         TEXT,
  answer_json         TEXT,                             -- structured answer (never a secret value)
  local_sources       TEXT NOT NULL DEFAULT '[]',       -- JSON array
  external_sources    TEXT NOT NULL DEFAULT '[]',       -- JSON array
  unknowns            TEXT NOT NULL DEFAULT '[]',       -- JSON array
  actor               TEXT NOT NULL,
  timestamp_utc       TEXT NOT NULL,
  subject_digest      TEXT NOT NULL,
  UNIQUE (project_id, question_id),
  CHECK (
    (status = 'unanswered' AND outcome IS NULL) OR
    (status = 'answered' AND outcome IN ('accept','block','return','escalate')) OR
    (status IN ('blocked','routed') AND (outcome IS NULL OR outcome IN ('accept','block','return','escalate')))
  )
);

CREATE INDEX IF NOT EXISTS idx_gsr_project_stage
  ON governance_stage_results(project_id, stage, status);
CREATE INDEX IF NOT EXISTS idx_gsr_question
  ON governance_stage_results(question_id, status);

CREATE TABLE IF NOT EXISTS governance_gate_results (
  id                  TEXT PRIMARY KEY,
  gate_id             TEXT NOT NULL REFERENCES governance_gates(id),
  project_id          TEXT,
  domain_id           TEXT,
  stage               TEXT,
  question_id         TEXT,
  status              TEXT NOT NULL
                      CHECK (status IN ('pass','fail','blocked','unknown')),
  subject_digest      TEXT NOT NULL,
  actor               TEXT NOT NULL,
  evidence_json       TEXT NOT NULL DEFAULT '{}',
  timestamp_utc       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ggr_gate_project
  ON governance_gate_results(gate_id, project_id, timestamp_utc);

CREATE TABLE IF NOT EXISTS governance_decisions (
  id                  TEXT PRIMARY KEY,
  subject_kind        TEXT NOT NULL,                    -- question | stage_result | gate_result | plan | subject
  subject_id          TEXT NOT NULL,
  subject_digest      TEXT NOT NULL,
  decision            TEXT NOT NULL
                      CHECK (decision IN ('approve','return','escalate','block')),
  policy_ref          TEXT,
  signer              TEXT NOT NULL,
  reason              TEXT,
  evidence_json       TEXT NOT NULL DEFAULT '{}',
  timestamp_utc       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_gdec_subject
  ON governance_decisions(subject_kind, subject_id, timestamp_utc);

CREATE TABLE IF NOT EXISTS governance_unknowns (
  id                  TEXT PRIMARY KEY,
  project_id          TEXT,
  question_id         TEXT,
  domain_id           TEXT,
  stage               TEXT,
  question            TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'open'
                      CHECK (status IN ('open','investigating','blocked','resolved')),
  severity            TEXT NOT NULL DEFAULT 'medium'
                      CHECK (severity IN ('low','medium','high','critical')),
  owner               TEXT,
  recommended_action  TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_gunk_project
  ON governance_unknowns(project_id, status);

-- Gate/readiness projection: a project is onboarding-ready only when every required
-- active question of its question set has an accepted result.
CREATE VIEW IF NOT EXISTS governance_onboarding_status_v AS
SELECT
  p.id AS project_id,
  p.status AS project_status,
  COUNT(q.id) AS total_required_questions,
  SUM(CASE WHEN r.status = 'answered' AND r.outcome = 'accept' THEN 1 ELSE 0 END) AS accepted_questions,
  SUM(CASE WHEN r.question_id IS NULL OR r.status = 'unanswered' THEN 1 ELSE 0 END) AS unanswered_questions,
  SUM(CASE WHEN r.status = 'answered' AND r.outcome IN ('block','return','escalate') THEN 1 ELSE 0 END) AS returned_or_blocked_questions,
  CASE
    WHEN COUNT(q.id) > 0 AND SUM(CASE WHEN r.status = 'answered' AND r.outcome = 'accept' THEN 1 ELSE 0 END) = COUNT(q.id)
      THEN 'pass'
    ELSE 'fail'
  END AS onboarding_gate_status,
  MAX(r.timestamp_utc) AS last_answer_at
FROM governance_onboarding_projects p
JOIN governance_stage_questions q
  ON q.question_set_id = p.question_set_id AND q.status = 'active' AND q.required = 1
LEFT JOIN governance_stage_results r
  ON r.project_id = p.id AND r.question_id = q.id
GROUP BY p.id, p.status;
