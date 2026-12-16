-- P3 repo/environment authority: worktrees, task bindings, evidence identity and legacy classification.
-- Additive only after P2's 0027 and P0/P1's 0025/0026. No destructive changes to P1 tables.
PRAGMA foreign_keys = ON;

-- A registered checkout. Main checkouts and task worktrees are rows; legacy checkouts are
-- archived-only and must not be registered as active worktrees.
CREATE TABLE IF NOT EXISTS worktree (
  id TEXT PRIMARY KEY,
  repo_binding_id TEXT NOT NULL REFERENCES repo_binding(id),
  path TEXT NOT NULL UNIQUE,
  branch TEXT NOT NULL CHECK (length(branch) > 0),
  commit_sha TEXT NOT NULL CHECK (
    length(commit_sha) IN (40, 64) AND commit_sha NOT GLOB '*[^0-9a-f]*'
  ),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived','retired')),
  owner_session TEXT,
  baseline_snapshot_id TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_worktree_repo ON worktree(repo_binding_id, status);
CREATE INDEX IF NOT EXISTS idx_worktree_status ON worktree(status);

-- One current binding per task: repo + worktree + branch + commit. History is retained in
-- the revision/audit and binding can be released (released_at) without deleting the row.
CREATE TABLE IF NOT EXISTS task_binding (
  task_id TEXT PRIMARY KEY REFERENCES task(id),
  repo_binding_id TEXT NOT NULL REFERENCES repo_binding(id),
  worktree_id TEXT REFERENCES worktree(id),
  branch TEXT NOT NULL CHECK (length(branch) > 0),
  commit_sha TEXT NOT NULL CHECK (
    length(commit_sha) IN (40, 64) AND commit_sha NOT GLOB '*[^0-9a-f]*'
  ),
  bound_by TEXT NOT NULL,
  bound_at TEXT NOT NULL,
  released_at TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_task_binding_repo ON task_binding(repo_binding_id);
CREATE INDEX IF NOT EXISTS idx_task_binding_worktree ON task_binding(worktree_id);
CREATE INDEX IF NOT EXISTS idx_task_binding_active ON task_binding(released_at);

-- Environment identity carried by an evidence artifact. Existing legacy evidence has no row
-- and remains unverified; verified/new evidence must have a matching identity (gate check).
CREATE TABLE IF NOT EXISTS evidence_identity (
  evidence_id TEXT PRIMARY KEY REFERENCES evidence(id),
  repo_binding_id TEXT NOT NULL REFERENCES repo_binding(id),
  repo_path TEXT NOT NULL CHECK (length(repo_path) > 0),
  repo_sha256 TEXT NOT NULL CHECK (
    length(repo_sha256) = 64 AND repo_sha256 NOT GLOB '*[^0-9a-f]*'
  ),
  commit_sha TEXT NOT NULL CHECK (
    length(commit_sha) IN (40, 64) AND commit_sha NOT GLOB '*[^0-9a-f]*'
  ),
  account_id TEXT NOT NULL CHECK (length(account_id) > 0),
  database_id TEXT NOT NULL CHECK (length(database_id) > 0),
  worker_name TEXT NOT NULL CHECK (length(worker_name) > 0),
  worker_version TEXT NOT NULL CHECK (length(worker_version) > 0),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_evidence_identity_repo ON evidence_identity(repo_binding_id);

-- Explicit classification of rows that pre-date the P3 cutover. No repo/commit binding is
-- fabricated for these rows; they remain visible as legacy-import in the divergence report.
CREATE TABLE IF NOT EXISTS repo_authority_classification (
  entity_type TEXT NOT NULL CHECK (entity_type IN ('task','evidence')),
  entity_id TEXT NOT NULL,
  classification TEXT NOT NULL CHECK (classification IN ('legacy-import')),
  reason TEXT NOT NULL CHECK (length(reason) > 0),
  classified_at TEXT NOT NULL,
  PRIMARY KEY (entity_type, entity_id)
);

-- Capture the P0/P1 rows present when 0028 is applied. This makes the existing 678 tasks and
-- 98 evidence rows explicit legacy-import rows instead of silently treating them as bound.
INSERT OR IGNORE INTO repo_authority_classification
  (entity_type, entity_id, classification, reason, classified_at)
SELECT 'task', id, 'legacy-import',
       'pre-P3 row classified at migration 0028; no repo/commit binding fabricated',
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM task;

INSERT OR IGNORE INTO repo_authority_classification
  (entity_type, entity_id, classification, reason, classified_at)
SELECT 'evidence', id, 'legacy-import',
       'pre-P3 evidence classified at migration 0028; no environment identity fabricated',
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM evidence;

-- Mutating rows must increment revision by exactly one (same CAS convention as P1).
CREATE TRIGGER IF NOT EXISTS trg_worktree_revision_bump BEFORE UPDATE ON worktree
WHEN NEW.revision <> OLD.revision + 1
BEGIN SELECT RAISE(ABORT, 'worktree revision must increment by 1'); END;

CREATE TRIGGER IF NOT EXISTS trg_task_binding_revision_bump BEFORE UPDATE ON task_binding
WHEN NEW.revision <> OLD.revision + 1
BEGIN SELECT RAISE(ABORT, 'task_binding revision must increment by 1'); END;

-- Worktree transitions are one-way from active to archived/retired.
CREATE TRIGGER IF NOT EXISTS trg_worktree_status_guard BEFORE UPDATE OF status ON worktree
WHEN NEW.status <> OLD.status AND NOT (
  OLD.status = 'active' AND NEW.status IN ('archived','retired')
)
BEGIN SELECT RAISE(ABORT, 'invalid worktree transition'); END;

-- Bindings and identities are retained history. Worktrees can be archived but not deleted;
-- evidence identities and legacy classifications are append-only.
CREATE TRIGGER IF NOT EXISTS trg_worktree_no_delete BEFORE DELETE ON worktree
BEGIN SELECT RAISE(ABORT, 'worktree rows are retained; archive instead of delete'); END;
CREATE TRIGGER IF NOT EXISTS trg_task_binding_no_delete BEFORE DELETE ON task_binding
BEGIN SELECT RAISE(ABORT, 'task_binding rows are retained'); END;
CREATE TRIGGER IF NOT EXISTS trg_evidence_identity_no_update BEFORE UPDATE ON evidence_identity
BEGIN SELECT RAISE(ABORT, 'evidence_identity is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_evidence_identity_no_delete BEFORE DELETE ON evidence_identity
BEGIN SELECT RAISE(ABORT, 'evidence_identity is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_repo_authority_classification_no_update BEFORE UPDATE ON repo_authority_classification
BEGIN SELECT RAISE(ABORT, 'repo_authority_classification is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_repo_authority_classification_no_delete BEFORE DELETE ON repo_authority_classification
BEGIN SELECT RAISE(ABORT, 'repo_authority_classification is append-only'); END;

-- A task binding must belong to the task's project. A worktree must belong to its repo binding.
CREATE TRIGGER IF NOT EXISTS trg_task_binding_project_guard BEFORE INSERT ON task_binding
WHEN (
  SELECT project_id FROM task WHERE id = NEW.task_id
) <> (
  SELECT project_id FROM repo_binding WHERE id = NEW.repo_binding_id
)
BEGIN SELECT RAISE(ABORT, 'task_binding project does not match repo_binding project'); END;

CREATE TRIGGER IF NOT EXISTS trg_task_binding_worktree_guard BEFORE INSERT ON task_binding
WHEN NEW.worktree_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM worktree
  WHERE id = NEW.worktree_id AND repo_binding_id = NEW.repo_binding_id
)
BEGIN SELECT RAISE(ABORT, 'task_binding worktree does not match repo_binding'); END;

CREATE TRIGGER IF NOT EXISTS trg_task_binding_worktree_repo_guard BEFORE UPDATE OF worktree_id, repo_binding_id ON task_binding
WHEN NEW.worktree_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM worktree
  WHERE id = NEW.worktree_id AND repo_binding_id = NEW.repo_binding_id
)
BEGIN SELECT RAISE(ABORT, 'task_binding worktree does not match repo_binding'); END;

-- UPDATE paths are guarded too: moving a binding to another project's repo must fail even
-- when worktree_id is NULL; a worktree cannot be moved to another repo binding after
-- registration (archive it and register a new worktree).
CREATE TRIGGER IF NOT EXISTS trg_task_binding_project_guard_update BEFORE UPDATE OF task_id, repo_binding_id ON task_binding
WHEN (
  SELECT project_id FROM task WHERE id = NEW.task_id
) <> (
  SELECT project_id FROM repo_binding WHERE id = NEW.repo_binding_id
)
BEGIN SELECT RAISE(ABORT, 'task_binding project does not match repo_binding project'); END;

CREATE TRIGGER IF NOT EXISTS trg_worktree_repo_binding_immutable BEFORE UPDATE OF repo_binding_id ON worktree
WHEN NEW.repo_binding_id <> OLD.repo_binding_id
BEGIN SELECT RAISE(ABORT, 'worktree repo_binding_id is immutable; archive and register a new worktree'); END;

-- If the evidence itself names a repo binding, the identity row must not contradict it; and a
-- task binding, when present, must agree with the identity's repo and commit.
CREATE TRIGGER IF NOT EXISTS trg_evidence_identity_repo_guard BEFORE INSERT ON evidence_identity
WHEN EXISTS (
  SELECT 1 FROM evidence
  WHERE id = NEW.evidence_id
    AND repo_binding_id IS NOT NULL
    AND repo_binding_id <> NEW.repo_binding_id
)
BEGIN SELECT RAISE(ABORT, 'evidence_identity repo_binding does not match evidence'); END;

CREATE TRIGGER IF NOT EXISTS trg_evidence_identity_task_binding_guard BEFORE INSERT ON evidence_identity
WHEN EXISTS (
  SELECT 1
  FROM evidence e
  JOIN task_binding tb ON tb.task_id = e.task_id
  WHERE e.id = NEW.evidence_id
    AND (tb.repo_binding_id <> NEW.repo_binding_id OR tb.commit_sha <> NEW.commit_sha)
)
BEGIN SELECT RAISE(ABORT, 'evidence_identity does not match task_binding repo/commit'); END;

-- Classification/reporting views. Unbound means no binding/identity and no legacy exception;
-- legacy-import is explicit and never counted as bound.
CREATE VIEW IF NOT EXISTS v_repo_authority_task AS
SELECT
  t.id AS task_id,
  t.project_id AS project_id,
  CASE
    WHEN tb.task_id IS NOT NULL THEN 'bound'
    WHEN c.entity_id IS NOT NULL THEN 'legacy-import'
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
    WHEN c.entity_id IS NOT NULL THEN 'legacy-import'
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

CREATE VIEW IF NOT EXISTS v_repo_authority_divergence AS
SELECT
  (SELECT COUNT(*) FROM v_repo_authority_task WHERE authority_class = 'unbound') AS active_unbound_tasks,
  (SELECT COUNT(*) FROM v_repo_authority_task WHERE authority_class = 'unbound') AS unclassified_tasks,
  (SELECT COUNT(*) FROM v_repo_authority_task WHERE authority_class = 'legacy-import') AS legacy_import_tasks,
  (SELECT COUNT(*) FROM v_repo_authority_evidence WHERE authority_class = 'unbound') AS active_unbound_evidence,
  (SELECT COUNT(*) FROM v_repo_authority_evidence WHERE authority_class = 'unbound') AS unclassified_evidence,
  (SELECT COUNT(*) FROM v_repo_authority_evidence WHERE authority_class = 'legacy-import') AS legacy_import_evidence,
  (SELECT COUNT(*) FROM worktree WHERE status = 'active') AS active_worktrees,
  (SELECT COUNT(*) FROM task_binding WHERE released_at IS NULL) AS active_task_bindings,
  (SELECT COUNT(*) FROM evidence_identity) AS identified_evidence,
  (SELECT COUNT(*) FROM evidence e
     LEFT JOIN evidence_identity ei ON ei.evidence_id = e.id
     WHERE e.verification = 'verified' AND ei.evidence_id IS NULL) AS verified_evidence_unidentified;
