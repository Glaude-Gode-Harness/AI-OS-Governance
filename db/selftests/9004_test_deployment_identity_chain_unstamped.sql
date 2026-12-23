-- 9004 test deployment_identity chain negative case (SCRATCH DATABASE ONLY)
--
-- Inserts an evidence_identity whose deployment (worker race-team-findings,
-- version selftest-unstamped) was never stamped. trg_evidence_identity_deployment_guard
-- must abort with 'never stamped'. The runner scripts/test-deployment-identity-chain.mjs
-- asserts the abort and that no identity row was stored.
--
-- Requires 9003_test_deployment_identity_chain.sql first (the fixture supplies the
-- project, repo binding, worktree, task, evidence and task binding).

INSERT INTO evidence_identity (evidence_id, repo_binding_id, repo_path, repo_sha256, commit_sha, account_id, database_id, worker_name, worker_version, created_at)
VALUES ('EV-identity-selftest-unstamped', 'rb_identity_selftest', '/repo-main', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '6ebd6fd405000633fd2129468f69c9da', 'fdfa0143-9dff-4868-b8aa-b65d7da51023', 'race-team-findings', 'selftest-unstamped', '2026-12-16T00:00:00.000Z');
