-- Seed pack for 0016_governance_onboarding_scoring.sql
-- Score definition, per-question weights/evidence rules, gate completeness criterion, capability row.

INSERT INTO governance_score_definitions (id, metric, version, description, formula_json, thresholds_json, source_record_family, status, created_at, updated_at) VALUES
('score/onboarding-research-completeness@1', 'onboarding_research_completeness', '1.0.0', 'Deterministic completeness score for the onboarding/research questionnaire. Computed from structured stage results and evidence; no LLM review.', '{"units":"weighted_questions","question_weight":{"blocking":3,"major":2,"minor":1,"advisory":1},"accepted":"stage_results.status=''answered'' AND stage_results.outcome=''accept''","complete":"accepted AND json_array_length(local_sources) >= question.min_local_sources AND json_array_length(external_sources) >= question.min_external_sources AND (question.allow_unknown=1 OR json_array_length(unknowns)=0) AND answer_json IS NOT NULL AND length(trim(answer_json)) > 1","coverage_percent":"100 * sum(weight of accepted) / sum(weight)","completeness_percent":"100 * sum(weight of complete) / sum(weight)","view":"governance_onboarding_score_v","snapshot_table":"governance_stage_scores","validation":"structured schema/evidence validation only; no agent review","no_llm_review":true}', '{"complete":100,"strong":90,"partial":70,"weak":40,"empty":0}', 'governance_stage_results', 'active', datetime('now'), datetime('now'))
ON CONFLICT(id) DO UPDATE SET metric=excluded.metric, version=excluded.version, description=excluded.description, formula_json=excluded.formula_json, thresholds_json=excluded.thresholds_json, source_record_family=excluded.source_record_family, status=excluded.status, updated_at=datetime('now');

-- Question weights by concern severity and evidence rules
UPDATE governance_stage_questions SET
  weight = COALESCE((SELECT CASE c.severity_if_missing WHEN 'blocking' THEN 3 WHEN 'major' THEN 2 WHEN 'minor' THEN 1 WHEN 'advisory' THEN 1 ELSE 1 END FROM governance_concerns c WHERE c.id = governance_stage_questions.concern_id), 1),
  min_local_sources = 1,
  min_external_sources = 0,
  allow_unknown = 0,
  updated_at = datetime('now')
WHERE question_set_id = 'qset/project-onboarding@1';

-- Gate requires accepted outcome + complete evidence + 100% completeness
UPDATE governance_gates SET criteria_json = '{"questionSetId":"qset/project-onboarding@1","stage":"pre_research","allRequiredOutcome":"accept","requiresCompleteEvidence":true,"requiresCompletenessPercent":100,"scoreDefinitionId":"score/onboarding-research-completeness@1","blocks":["research","planning","review","coding","publishing"]}', description = 'Passes only when every required active onboarding question is accepted AND complete (structured answer + required evidence); completeness must be 100%.', updated_at = datetime('now') WHERE id = 'gate.project-onboarding@1';

-- Capability manifest row
INSERT INTO governance_capability_manifests (id, domain_id, stage, capability_id, authority, required, fallback_outcome, source_kind, source_ref, status, created_at, updated_at) VALUES
('gcm_domain_harness_pre_research_cap_onboarding_research_score_v1', 'domain.harness', 'pre_research', 'cap.onboarding-research-score', 'local', 1, 'block', 'policy', 'score/onboarding-research-completeness@1', 'active', datetime('now'), datetime('now'))
ON CONFLICT(domain_id, stage, capability_id) DO UPDATE SET authority=excluded.authority, required=excluded.required, fallback_outcome=excluded.fallback_outcome, source_kind=excluded.source_kind, source_ref=excluded.source_ref, status=excluded.status, updated_at=datetime('now');
