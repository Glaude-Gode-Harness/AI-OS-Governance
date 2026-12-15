-- 0016_governance_onboarding_scoring.sql
-- Deterministic onboarding/research completeness score.
-- No LLM review: the score is computed from structured stage results + evidence.
-- The score is the rating agents optimise; validation is structured data validation.

ALTER TABLE governance_stage_questions ADD COLUMN weight REAL NOT NULL DEFAULT 1;
ALTER TABLE governance_stage_questions ADD COLUMN min_local_sources INTEGER NOT NULL DEFAULT 1;
ALTER TABLE governance_stage_questions ADD COLUMN min_external_sources INTEGER NOT NULL DEFAULT 0;
ALTER TABLE governance_stage_questions ADD COLUMN allow_unknown INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS governance_score_definitions (
  id                    TEXT PRIMARY KEY,               -- score/onboarding-research-completeness@1
  metric                TEXT NOT NULL,                  -- onboarding_research_completeness
  version               TEXT NOT NULL,
  description           TEXT,
  formula_json          TEXT NOT NULL,
  thresholds_json       TEXT NOT NULL,
  source_record_family  TEXT NOT NULL DEFAULT 'governance_stage_results',
  status                TEXT NOT NULL DEFAULT 'active'
                        CHECK (status IN ('active','draft','retired')),
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS governance_stage_scores (
  id                    TEXT PRIMARY KEY,
  project_id            TEXT NOT NULL,
  question_set_id       TEXT NOT NULL,
  stage                 TEXT NOT NULL,
  score_definition_id   TEXT NOT NULL REFERENCES governance_score_definitions(id),
  agent_id              TEXT,
  total_questions       INTEGER NOT NULL,
  max_points            REAL NOT NULL,
  accepted_points       REAL NOT NULL,
  complete_points       REAL NOT NULL,
  coverage_percent      REAL NOT NULL,
  completeness_percent  REAL NOT NULL,
  rating                TEXT NOT NULL,
  components_json       TEXT NOT NULL DEFAULT '{}',
  computed_at           TEXT NOT NULL,
  formula_version       TEXT NOT NULL,
  subject_digest        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_gss_project_stage
  ON governance_stage_scores(project_id, stage, computed_at);

-- Live deterministic score: accepted = outcome accept; complete = accept + evidence
-- rules + non-empty structured answer. Each question earns its weight only when complete.
CREATE VIEW IF NOT EXISTS governance_onboarding_score_v AS
SELECT
  p.id AS project_id,
  p.question_set_id,
  COUNT(q.id) AS total_required_questions,
  ROUND(SUM(q.weight), 4) AS max_points,
  ROUND(SUM(CASE WHEN r.status = 'answered' AND r.outcome = 'accept' THEN q.weight ELSE 0 END), 4) AS accepted_points,
  ROUND(SUM(CASE WHEN r.status = 'answered' AND r.outcome = 'accept'
                       AND json_array_length(r.local_sources) >= q.min_local_sources
                       AND json_array_length(r.external_sources) >= q.min_external_sources
                       AND (q.allow_unknown = 1 OR json_array_length(r.unknowns) = 0)
                       AND r.answer_json IS NOT NULL AND length(trim(r.answer_json)) > 1
                 THEN q.weight ELSE 0 END), 4) AS complete_points,
  ROUND(100.0 * SUM(CASE WHEN r.status = 'answered' AND r.outcome = 'accept' THEN q.weight ELSE 0 END) / NULLIF(SUM(q.weight), 0), 2) AS coverage_percent,
  ROUND(100.0 * SUM(CASE WHEN r.status = 'answered' AND r.outcome = 'accept'
                       AND json_array_length(r.local_sources) >= q.min_local_sources
                       AND json_array_length(r.external_sources) >= q.min_external_sources
                       AND (q.allow_unknown = 1 OR json_array_length(r.unknowns) = 0)
                       AND r.answer_json IS NOT NULL AND length(trim(r.answer_json)) > 1
                 THEN q.weight ELSE 0 END) / NULLIF(SUM(q.weight), 0), 2) AS completeness_percent,
  CASE
    WHEN ROUND(100.0 * SUM(CASE WHEN r.status = 'answered' AND r.outcome = 'accept'
                       AND json_array_length(r.local_sources) >= q.min_local_sources
                       AND json_array_length(r.external_sources) >= q.min_external_sources
                       AND (q.allow_unknown = 1 OR json_array_length(r.unknowns) = 0)
                       AND r.answer_json IS NOT NULL AND length(trim(r.answer_json)) > 1
                 THEN q.weight ELSE 0 END) / NULLIF(SUM(q.weight), 0), 2) >= 100 THEN 'complete'
    WHEN ROUND(100.0 * SUM(CASE WHEN r.status = 'answered' AND r.outcome = 'accept'
                       AND json_array_length(r.local_sources) >= q.min_local_sources
                       AND json_array_length(r.external_sources) >= q.min_external_sources
                       AND (q.allow_unknown = 1 OR json_array_length(r.unknowns) = 0)
                       AND r.answer_json IS NOT NULL AND length(trim(r.answer_json)) > 1
                 THEN q.weight ELSE 0 END) / NULLIF(SUM(q.weight), 0), 2) >= 90 THEN 'strong'
    WHEN ROUND(100.0 * SUM(CASE WHEN r.status = 'answered' AND r.outcome = 'accept'
                       AND json_array_length(r.local_sources) >= q.min_local_sources
                       AND json_array_length(r.external_sources) >= q.min_external_sources
                       AND (q.allow_unknown = 1 OR json_array_length(r.unknowns) = 0)
                       AND r.answer_json IS NOT NULL AND length(trim(r.answer_json)) > 1
                 THEN q.weight ELSE 0 END) / NULLIF(SUM(q.weight), 0), 2) >= 70 THEN 'partial'
    WHEN ROUND(100.0 * SUM(CASE WHEN r.status = 'answered' AND r.outcome = 'accept'
                       AND json_array_length(r.local_sources) >= q.min_local_sources
                       AND json_array_length(r.external_sources) >= q.min_external_sources
                       AND (q.allow_unknown = 1 OR json_array_length(r.unknowns) = 0)
                       AND r.answer_json IS NOT NULL AND length(trim(r.answer_json)) > 1
                 THEN q.weight ELSE 0 END) / NULLIF(SUM(q.weight), 0), 2) >= 40 THEN 'weak'
    ELSE 'empty'
  END AS rating,
  p.status AS project_status
FROM governance_onboarding_projects p
JOIN governance_stage_questions q
  ON q.question_set_id = p.question_set_id AND q.status = 'active' AND q.required = 1
LEFT JOIN governance_stage_results r
  ON r.project_id = p.id AND r.question_id = q.id
GROUP BY p.id, p.question_set_id, p.status;

-- Readiness gate now requires every required question to be accepted AND complete
-- (evidence + structured answer), i.e. 100% completeness.
DROP VIEW IF EXISTS governance_onboarding_status_v;
CREATE VIEW governance_onboarding_status_v AS
SELECT
  p.id AS project_id,
  p.status AS project_status,
  COUNT(q.id) AS total_required_questions,
  SUM(CASE WHEN r.status = 'answered' AND r.outcome = 'accept' THEN 1 ELSE 0 END) AS accepted_questions,
  SUM(CASE WHEN r.question_id IS NULL OR r.status = 'unanswered' THEN 1 ELSE 0 END) AS unanswered_questions,
  SUM(CASE WHEN r.status = 'answered' AND r.outcome IN ('block','return','escalate') THEN 1 ELSE 0 END) AS returned_or_blocked_questions,
  SUM(CASE WHEN r.status = 'answered' AND r.outcome = 'accept'
                 AND json_array_length(r.local_sources) >= q.min_local_sources
                 AND json_array_length(r.external_sources) >= q.min_external_sources
                 AND (q.allow_unknown = 1 OR json_array_length(r.unknowns) = 0)
                 AND r.answer_json IS NOT NULL AND length(trim(r.answer_json)) > 1
           THEN 1 ELSE 0 END) AS complete_questions,
  ROUND(100.0 * SUM(CASE WHEN r.status = 'answered' AND r.outcome = 'accept'
                 AND json_array_length(r.local_sources) >= q.min_local_sources
                 AND json_array_length(r.external_sources) >= q.min_external_sources
                 AND (q.allow_unknown = 1 OR json_array_length(r.unknowns) = 0)
                 AND r.answer_json IS NOT NULL AND length(trim(r.answer_json)) > 1
           THEN q.weight ELSE 0 END) / NULLIF(SUM(q.weight), 0), 2) AS completeness_percent,
  CASE
    WHEN COUNT(q.id) > 0 AND SUM(CASE WHEN r.status = 'answered' AND r.outcome = 'accept'
                 AND json_array_length(r.local_sources) >= q.min_local_sources
                 AND json_array_length(r.external_sources) >= q.min_external_sources
                 AND (q.allow_unknown = 1 OR json_array_length(r.unknowns) = 0)
                 AND r.answer_json IS NOT NULL AND length(trim(r.answer_json)) > 1
           THEN 1 ELSE 0 END) = COUNT(q.id) THEN 'pass'
    ELSE 'fail'
  END AS onboarding_gate_status,
  MAX(r.timestamp_utc) AS last_answer_at
FROM governance_onboarding_projects p
JOIN governance_stage_questions q
  ON q.question_set_id = p.question_set_id AND q.status = 'active' AND q.required = 1
LEFT JOIN governance_stage_results r
  ON r.project_id = p.id AND r.question_id = q.id
GROUP BY p.id, p.status;
