-- 0044_repo_authority_released_view.sql
-- Target: race-team-findings (fdfa0143-9dff-4868-b8aa-b65d7da51023)
-- Ledger: 43 -> 44
--
-- Why: v_repo_authority_task treated every task_binding row as 'bound', ignoring
-- released_at. A released binding still read 'bound', so a task could never leave
-- the bound class, and the view contradicted v_repo_authority_divergence:
-- active_task_bindings counted released_at IS NULL while authority_class='bound'
-- counted every row. Nothing writes released_at today; bind_task/release does.
--
-- 0044 adds the released arm:
--   bound     = task_binding row exists and released_at IS NULL
--   released  = task_binding row exists and released_at IS NOT NULL
-- and exposes released_at on the task view so the invariant
-- (no authority_class='bound' AND released_at IS NOT NULL) is directly checkable.
-- v_repo_authority_divergence gains released_tasks.
--
-- Note: trg_evidence_identity_task_binding_guard compares evidence_identity against
-- the current task_binding row (one row per task, task_id PK). An identity can only
-- be written against the commit the task is bound to right now; the writer must
-- record identity at production time, and bind_task must rebind before the next
-- identity insert after the task advances a commit. No nightly sweep is possible.
--
-- Replay-safe: DROP VIEW IF EXISTS then CREATE VIEW; no table or data change.

DROP VIEW IF EXISTS v_repo_authority_divergence;
DROP VIEW IF EXISTS v_repo_authority_task;

CREATE VIEW v_repo_authority_task AS
SELECT
  t.id AS task_id,
  t.project_id AS project_id,
  t.status AS status,
  CASE
    WHEN tb.task_id IS NOT NULL AND tb.released_at IS NULL THEN 'bound'
    WHEN tb.task_id IS NOT NULL THEN 'released'
    WHEN c.entity_id IS NOT NULL THEN c.classification
    ELSE 'unbound'
  END AS authority_class,
  tb.repo_binding_id AS repo_binding_id,
  tb.worktree_id AS worktree_id,
  tb.branch AS branch,
  tb.commit_sha AS commit_sha,
  tb.released_at AS released_at
FROM task t
LEFT JOIN task_binding tb ON tb.task_id = t.id
LEFT JOIN repo_authority_classification c
  ON c.entity_type = 'task' AND c.entity_id = t.id;

CREATE VIEW v_repo_authority_divergence AS
SELECT
  (SELECT COUNT(*) FROM v_repo_authority_task
     WHERE authority_class = 'unbound'
       AND status IN ('assigned','blocked','review','in_progress'))          AS adoptable_tasks,
  (SELECT COUNT(*) FROM v_repo_authority_task
     WHERE authority_class = 'unbound'
       AND status IN ('done','cancelled'))                                   AS classify_tasks,
  (SELECT COUNT(*) FROM v_repo_authority_task
     WHERE authority_class = 'legacy-import')                                AS legacy_import_tasks,
  (SELECT COUNT(*) FROM v_repo_authority_evidence
     WHERE authority_class = 'unbound')                                      AS unbound_evidence,
  (SELECT COUNT(*) FROM v_repo_authority_evidence
     WHERE authority_class = 'identified')                                   AS identified_evidence,
  (SELECT COUNT(*) FROM v_repo_authority_evidence
     WHERE authority_class = 'legacy-import')                                AS legacy_import_evidence,
  (SELECT COUNT(*) FROM v_repo_authority_evidence
     WHERE authority_class = 'pre-identity-capture')                         AS pre_identity_capture_evidence,
  (SELECT COUNT(*) FROM v_repo_authority_evidence
     WHERE authority_class = 'fixture')                                      AS fixture_evidence,
  (SELECT COUNT(*) FROM worktree WHERE status = 'active')                    AS active_worktrees,
  (SELECT COUNT(*) FROM task_binding WHERE released_at IS NULL)              AS active_task_bindings,
  (SELECT COUNT(*) FROM evidence e
     LEFT JOIN evidence_identity ei ON ei.evidence_id = e.id
     WHERE e.verification = 'verified' AND ei.evidence_id IS NULL)           AS verified_evidence_unidentified,
  (SELECT COUNT(*) FROM v_repo_authority_task
     WHERE authority_class = 'released')                                     AS released_tasks;

-- Assert after apply:
--   released_tasks == 0, active_task_bindings == 0 (before bind_task runs)
--   adoptable_tasks == 105, classify_tasks == 0
--   no v_repo_authority_task row with authority_class='bound' AND released_at IS NOT NULL
