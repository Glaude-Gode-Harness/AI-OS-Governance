-- 9002 cleanup: remove the gate self-test fixture and its history
DELETE FROM governance_stage_results WHERE project_id = 'prj_gate_selftest';
DELETE FROM governance_stage_results_history WHERE project_id = 'prj_gate_selftest';
DELETE FROM governance_onboarding_projects WHERE id = 'prj_gate_selftest';
