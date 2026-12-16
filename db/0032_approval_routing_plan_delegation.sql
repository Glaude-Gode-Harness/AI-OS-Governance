-- 0032_approval_routing_plan_delegation.sql
-- Supersedes the draft policy seeded by 0031. The owner asked that
-- deploy_worker / apply_migration / create_resource be covered by one owner-approved
-- lap plan with pinned per-step payload digests and delegated rt/reviewer sign-off,
-- instead of a separate owner click per request. The plan-level owner approval remains
-- the owner gate for these effects; the delegated reviewer decision and Host receipt
-- are still required per step. Other owner-reserved host operations and risky/unknown
-- operations remain individually owner-approved.
--
-- 0031 stays immutable and applied. This additive migration retires the old draft
-- (so approving its old E2 request later cannot activate it) and creates the corrected
-- draft policy version 2026-12.2 with a new pending E2 owner approval request.
PRAGMA foreign_keys = ON;

UPDATE approval_routing_policy
   SET status = 'retired',
       retired_at = COALESCE(retired_at, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 WHERE id = 'arp-2026-12-1'
   AND status = 'draft';

INSERT OR IGNORE INTO approval_request
  (id, request_id, task_id, gate_result_id, scope, subject_digest, requested_by, required_outcome, status, created_at, expires_at)
VALUES
  ('apr-policy-2026-12-2', 'policy-approval:arp-2026-12-2', NULL, NULL, 'E2',
   '4710a3739e5e11103ded2a151510bad6aa5302457d044074a6445c7137f8418b',
   'host-provisioning', 'approve', 'pending', strftime('%Y-%m-%dT%H:%M:%fZ','now'), NULL);

INSERT OR IGNORE INTO approval_routing_policy
  (id, version, status, rules_json, rules_digest, approval_request_id, requested_by, created_at)
VALUES
  ('arp-2026-12-2', '2026-12.2', 'draft',
   '{"schema":"approval_routing_policy@1","defaultRoute":"owner","rules":[{"ruleId":"plan-delegated-privileged-provider-mutations","route":"delegated_reviewer","roleId":"rt/reviewer","requiresPlanEnvelope":true,"requiresIndependentDecision":true,"match":{"operations":["deploy_worker","apply_migration","create_resource"],"providers":["cloudflare"]}},{"ruleId":"owner-reserved-operations","route":"owner","match":{"operations":["profile_repoint","board_seed_cutover","legacy_state_write_refusal","legacy_checkout_archive"]}},{"ruleId":"owner-risk-effects","route":"owner","match":{"anyRiskFlags":["irreversible","destructive","sensitive"]}},{"ruleId":"owner-scope-classes","route":"owner","match":{"scopeClasses":["E1","E2","E3","E4","E5","E6"]}},{"ruleId":"delegated-routine-governance-records","route":"delegated_reviewer","roleId":"rt/reviewer","requiresPlanEnvelope":true,"requiresIndependentDecision":true,"match":{"operations":["inventory","planning_assignment_create","create_governed_bi_lap"],"noRiskFlags":["irreversible","destructive","sensitive"]}}]}',
   '4710a3739e5e11103ded2a151510bad6aa5302457d044074a6445c7137f8418b',
   'apr-policy-2026-12-2', 'host-provisioning', strftime('%Y-%m-%dT%H:%M:%fZ','now'));
