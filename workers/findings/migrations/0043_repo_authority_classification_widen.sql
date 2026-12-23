-- 0043_repo_authority_classification_widen.sql
-- Target: race-team-findings (fdfa0143-9dff-4868-b8aa-b65d7da51023)
-- Ledger: 42 -> 43
--
-- Why: evidence is append-only (trg_evidence_no_update/_no_delete, 0025) and
-- repo_authority_classification.classification admits only 'legacy-import'
-- (0028). So the 102 evidence rows created after 0028 have no honest class and
-- can never hold an evidence_identity. This migration names them instead.
--
--   1. widen the classification enum (SQLite cannot ALTER a CHECK: rebuild)
--   2. add deployment_identity - the local home for the four environment fields
--      evidence_identity cannot reconstruct after the fact
--   3. guard evidence_identity against naming a deployment never stamped
--   4. recreate the three repo-authority views so the new classes are visible
--   5. classify the history: 102 evidence, 38 closed tasks, ev-pm-seed-result
--
-- It does NOT touch evidence rows (immutable) and does NOT backfill
-- task_binding or evidence_identity. Adoption is a forward operation.
-- Replay-safe: IF NOT EXISTS / INSERT OR IGNORE throughout.

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------------
-- 1. Widen the classification enum by rebuilding the table.
--    Nothing REFERENCES this table (verified across both migration chains), so
--    DROP/RENAME is safe. The views are dropped first because two of them read
--    this table; the append-only triggers are recreated at the end.

DROP VIEW IF EXISTS v_repo_authority_divergence;
DROP VIEW IF EXISTS v_repo_authority_evidence;
DROP VIEW IF EXISTS v_repo_authority_task;
DROP TRIGGER IF EXISTS trg_repo_authority_classification_no_update;
DROP TRIGGER IF EXISTS trg_repo_authority_classification_no_delete;

CREATE TABLE IF NOT EXISTS repo_authority_classification_new (
  entity_type    TEXT NOT NULL CHECK (entity_type IN ('task','evidence')),
  entity_id      TEXT NOT NULL,
  classification TEXT NOT NULL CHECK (
                   classification IN ('legacy-import','pre-identity-capture','fixture')),
  reason         TEXT NOT NULL CHECK (length(reason) > 0),
  classified_at  TEXT NOT NULL,
  PRIMARY KEY (entity_type, entity_id)
);

INSERT INTO repo_authority_classification_new
  (entity_type, entity_id, classification, reason, classified_at)
SELECT entity_type, entity_id, classification, reason, classified_at
FROM repo_authority_classification;

DROP TABLE repo_authority_classification;
ALTER TABLE repo_authority_classification_new RENAME TO repo_authority_classification;

CREATE TRIGGER IF NOT EXISTS trg_repo_authority_classification_no_update
BEFORE UPDATE ON repo_authority_classification
BEGIN SELECT RAISE(ABORT, 'repo_authority_classification is append-only'); END;

CREATE TRIGGER IF NOT EXISTS trg_repo_authority_classification_no_delete
BEFORE DELETE ON repo_authority_classification
BEGIN SELECT RAISE(ABORT, 'repo_authority_classification is append-only'); END;

-- ---------------------------------------------------------------------------
-- 2. deployment_identity: stamped by the deploy step AFTER a successful deploy,
--    never updated, newest row wins (no current flag to keep in sync).

CREATE TABLE IF NOT EXISTS deployment_identity (
  id             TEXT PRIMARY KEY,
  environment    TEXT NOT NULL,
  account_id     TEXT NOT NULL CHECK (length(account_id) > 0),
  database_id    TEXT NOT NULL CHECK (length(database_id) > 0),
  worker_name    TEXT NOT NULL CHECK (length(worker_name) > 0),
  worker_version TEXT NOT NULL CHECK (length(worker_version) > 0),
  source         TEXT NOT NULL CHECK (source IN ('deploy-stamp','cf-api','fixture')),
  stamped_at     TEXT NOT NULL,
  stamped_by     TEXT NOT NULL,
  UNIQUE (environment, worker_name, worker_version)
);

-- ---------------------------------------------------------------------------
-- 3. An identity row must name a deployment that was actually stamped. This is
--    the guard the old four NOT NULL fields never had: they accepted anything.

CREATE TRIGGER IF NOT EXISTS trg_evidence_identity_deployment_guard
BEFORE INSERT ON evidence_identity
WHEN NOT EXISTS (
  SELECT 1 FROM deployment_identity d
  WHERE d.account_id     = NEW.account_id
    AND d.database_id    = NEW.database_id
    AND d.worker_name    = NEW.worker_name
    AND d.worker_version = NEW.worker_version)
BEGIN
  SELECT RAISE(ABORT, 'evidence_identity names a deployment identity that was never stamped');
END;

-- ---------------------------------------------------------------------------
-- 4. Views. A classified row reports its classification directly, so adding a
--    future class needs no view change. v_repo_authority_task gains `status`,
--    which is what makes the adoptable/classify split answerable.

CREATE VIEW IF NOT EXISTS v_repo_authority_task AS
SELECT
  t.id AS task_id,
  t.project_id AS project_id,
  t.status AS status,
  CASE
    WHEN tb.task_id IS NOT NULL THEN 'bound'
    WHEN c.entity_id IS NOT NULL THEN c.classification
    ELSE 'unbound'
  END AS authority_class,
  tb.repo_binding_id AS repo_binding_id,
  tb.worktree_id AS worktree_id,
  tb.branch AS branch,
  tb.commit_sha AS commit_sha
FROM task t
LEFT JOIN task_binding tb ON tb.task_id = t.id
LEFT JOIN repo_authority_classification c
  ON c.entity_type = 'task' AND c.entity_id = t.id;

CREATE VIEW IF NOT EXISTS v_repo_authority_evidence AS
SELECT
  e.id AS evidence_id,
  e.task_id AS task_id,
  e.verification AS verification,
  CASE
    WHEN ei.evidence_id IS NOT NULL THEN 'identified'
    WHEN c.entity_id IS NOT NULL THEN c.classification
    ELSE 'unbound'
  END AS authority_class,
  ei.repo_binding_id AS repo_binding_id,
  ei.repo_path AS repo_path,
  ei.repo_sha256 AS repo_sha256,
  ei.commit_sha AS commit_sha,
  ei.account_id AS account_id,
  ei.database_id AS database_id,
  ei.worker_name AS worker_name,
  ei.worker_version AS worker_version
FROM evidence e
LEFT JOIN evidence_identity ei ON ei.evidence_id = e.id
LEFT JOIN repo_authority_classification c
  ON c.entity_type = 'evidence' AND c.entity_id = e.id;

-- The duplicated active_/unclassified_ pair is replaced by the split the
-- writer actually needs: adoptable (open) vs classify (terminal).
CREATE VIEW IF NOT EXISTS v_repo_authority_divergence AS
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
     WHERE e.verification = 'verified' AND ei.evidence_id IS NULL)           AS verified_evidence_unidentified;

-- ---------------------------------------------------------------------------
-- 5. Classify the history. ORDER MATTERS: the fixture row is named first, so
--    the evidence sweep below skips it (one classification per entity).

INSERT OR IGNORE INTO repo_authority_classification
  (entity_type, entity_id, classification, reason, classified_at)
VALUES ('evidence', 'ev-pm-seed-result', 'fixture',
        'seed/fixture artifact written into the live record by the seed generator; not produced work',
        strftime('%Y-%m-%dT%H:%M:%fZ','now'));

-- 102 rows: created after 0028, no evidence_identity, no classification.
INSERT OR IGNORE INTO repo_authority_classification
  (entity_type, entity_id, classification, reason, classified_at)
SELECT 'evidence', e.id, 'pre-identity-capture',
       'created after 0028 with no evidence_identity; the producing environment (worker_version, commit, repo digest) was never captured, so no identity can be written truthfully',
       strftime('%Y-%m-%dT%H:%M:%fZ','now')
FROM evidence e
WHERE NOT EXISTS (SELECT 1 FROM evidence_identity ei WHERE ei.evidence_id = e.id)
  AND NOT EXISTS (SELECT 1 FROM repo_authority_classification c
                    WHERE c.entity_type = 'evidence' AND c.entity_id = e.id);

-- 38 rows: closed tasks with no binding. A current binding on a terminal task
-- would assert a binding event that never happened.
INSERT OR IGNORE INTO repo_authority_classification
  (entity_type, entity_id, classification, reason, classified_at)
SELECT 'task', t.id, 'pre-identity-capture',
       'closed before the bind_task route existed; a current binding on a terminal task would assert an event that never happened',
       strftime('%Y-%m-%dT%H:%M:%fZ','now')
FROM task t
WHERE NOT EXISTS (SELECT 1 FROM task_binding tb WHERE tb.task_id = t.id)
  AND NOT EXISTS (SELECT 1 FROM repo_authority_classification c
                    WHERE c.entity_type = 'task' AND c.entity_id = t.id)
  AND t.status IN ('done','cancelled');

-- ---------------------------------------------------------------------------
-- Assert after apply:
--   adoptable_tasks == 105, classify_tasks == 0 (38 before the classify step)
--   identified + legacy_import + fixture + pre_identity_capture == 200
--   verified_evidence_unidentified == 0
--   (SELECT COUNT(*) FROM evidence) == 200  -- no row gained or lost
