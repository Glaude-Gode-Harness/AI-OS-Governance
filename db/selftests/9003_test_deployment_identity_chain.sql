-- 9003 test deployment_identity chain fixture (SCRATCH DATABASE ONLY)
--
-- Proves the 0043 chain: an adoptable (unbound, open) task is bound, evidence is
-- recorded for it, and an evidence_identity whose deployment_identity row was
-- stamped is accepted by trg_evidence_identity_deployment_guard.
--
-- evidence, repo_authority_classification, task_binding and evidence_identity are
-- append-only, so there is NO cleanup for these rows. Apply this only to a
-- disposable copy (or an in-memory test database), never to the live governance
-- D1. The live proof is the in-memory runner scripts/test-deployment-identity-chain.mjs.

INSERT INTO project (id, name, slug, owner, status, created_at, updated_at)
VALUES ('prj_identity_selftest', 'Deployment identity chain self-test', 'identity-selftest', 'selftest', 'active', '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z')
ON CONFLICT(id) DO NOTHING;

INSERT INTO repo_binding (id, project_id, provider, repo, status, created_at, updated_at)
VALUES ('rb_identity_selftest', 'prj_identity_selftest', 'local', 'selftest/repo', 'active', '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z')
ON CONFLICT(id) DO NOTHING;

INSERT INTO worktree (id, repo_binding_id, path, branch, commit_sha, status, created_at, updated_at)
VALUES ('wt_identity_selftest', 'rb_identity_selftest', '/repo-main', 'main', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'active', '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z')
ON CONFLICT(id) DO NOTHING;

INSERT INTO task (id, project_id, title, status, created_at, updated_at)
VALUES ('T-identity-selftest', 'prj_identity_selftest', 'Bind an adoptable task for the identity chain', 'assigned', '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z')
ON CONFLICT(id) DO NOTHING;

INSERT INTO evidence (id, task_id, repo_binding_id, kind, path, digest, produced_by, produced_at, verification, created_at)
VALUES ('EV-identity-selftest', 'T-identity-selftest', 'rb_identity_selftest', 'selftest:chain', '/repo/file', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'selftest', '2026-12-16T00:00:00.000Z', 'unverified', '2026-12-16T00:00:00.000Z')
ON CONFLICT(id) DO NOTHING;

INSERT INTO evidence (id, task_id, repo_binding_id, kind, path, digest, produced_by, produced_at, verification, created_at)
VALUES ('EV-identity-selftest-unstamped', 'T-identity-selftest', 'rb_identity_selftest', 'selftest:chain', '/repo/file-2', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', 'selftest', '2026-12-16T00:00:00.000Z', 'unverified', '2026-12-16T00:00:00.000Z')
ON CONFLICT(id) DO NOTHING;

INSERT INTO deployment_identity (id, environment, account_id, database_id, worker_name, worker_version, source, stamped_at, stamped_by)
VALUES ('dep-selftest-production-selftest-v1', 'production', '6ebd6fd405000633fd2129468f69c9da', 'fdfa0143-9dff-4868-b8aa-b65d7da51023', 'race-team-findings', 'selftest-v1', 'fixture', '2026-12-16T00:00:00.000Z', 'selftest')
ON CONFLICT(id) DO NOTHING;

INSERT INTO task_binding (task_id, repo_binding_id, worktree_id, branch, commit_sha, bound_by, bound_at, created_at, updated_at)
VALUES ('T-identity-selftest', 'rb_identity_selftest', 'wt_identity_selftest', 'main', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'selftest', '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z');

INSERT INTO evidence_identity (evidence_id, repo_binding_id, repo_path, repo_sha256, commit_sha, account_id, database_id, worker_name, worker_version, created_at)
VALUES ('EV-identity-selftest', 'rb_identity_selftest', '/repo-main', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '6ebd6fd405000633fd2129468f69c9da', 'fdfa0143-9dff-4868-b8aa-b65d7da51023', 'race-team-findings', 'selftest-v1', '2026-12-16T00:00:00.000Z');
