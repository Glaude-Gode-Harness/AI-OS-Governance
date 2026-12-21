-- ============================================================================
-- Runbook revision chain — additive migration for race-team-findings
-- ============================================================================
-- Target: race-team-findings (fdfa0143-9dff-4868-b8aa-b65d7da51023)
-- Applied via: owner-directed direct operator path (NOT Watchdog apply_migration,
--   which is blocked for this database by DEFAULT_PROTECTED_DATABASE_IDS)
--
-- WHY THIS IS ADDITIVE AND NOT A NEW RUNBOOK STORE
--   race-team-findings already contains a live runbook model:
--     runbooks (10 rows) · runbook_steps · runbook_gates (56 rows)
--     runbook_parameters · runbook_endpoints · runbook_events (15 rows)
--   Creating runbook_document / runbook_revision alongside it would have put a
--   second runbook store in the same database — the duplicate-source-of-truth
--   problem this whole runbook exists to prevent.
--
--   So this migration adds only what the existing model lacks:
--     * a hash chain over runbook revisions
--     * approval binding (approved_by != author_principal)
--     * append-only enforcement
--     * a guard so runbooks.readme cannot be edited around the chain
--
-- DESIGN (agreed): runbook text lives in the protected git repo. This database
-- holds the hash of that text, the chain, and the approval receipts.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- The chain
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS runbook_revision_chain (
  runbook_id        TEXT    NOT NULL,
  revision          INTEGER NOT NULL,
  content_ref       TEXT    NOT NULL,   -- e.g. 'repo@<commit>:path/to/RUNBOOK.md'
  content_sha256    TEXT    NOT NULL,   -- hex sha256 of the file at content_ref
  prev_chain_hash   TEXT    NOT NULL,   -- chain_hash of revision-1; genesis = 64 zeros
  chain_hash        TEXT    NOT NULL,   -- hex sha256('prev|content|runbook_id|revision') — see host/verify-runbook-chain.ts
  author_principal  TEXT    NOT NULL,
  approved_by       TEXT    NOT NULL,
  approval_receipt  TEXT,               -- Host receipt id for the owner decision
  created_at        TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (runbook_id, revision),
  FOREIGN KEY (runbook_id) REFERENCES runbooks(id) ON DELETE RESTRICT,
  CHECK (approved_by <> author_principal),
  CHECK (length(content_sha256) = 64),
  CHECK (length(chain_hash) = 64),
  CHECK (length(prev_chain_hash) = 64),
  CHECK (revision >= 1)
);

CREATE INDEX IF NOT EXISTS idx_runbook_revision_chain_head
  ON runbook_revision_chain (runbook_id, revision DESC);

-- ---------------------------------------------------------------------------
-- Append-only enforcement on the chain
-- ---------------------------------------------------------------------------

CREATE TRIGGER IF NOT EXISTS runbook_revision_chain_no_update
BEFORE UPDATE ON runbook_revision_chain
BEGIN
  SELECT RAISE(ABORT, 'runbook_revision_chain is append-only: create a new revision');
END;

CREATE TRIGGER IF NOT EXISTS runbook_revision_chain_no_delete
BEFORE DELETE ON runbook_revision_chain
BEGIN
  SELECT RAISE(ABORT, 'runbook_revision_chain is append-only: revisions cannot be deleted');
END;

CREATE TRIGGER IF NOT EXISTS runbook_revision_chain_contiguous
BEFORE INSERT ON runbook_revision_chain
WHEN NEW.revision <> (
  SELECT COALESCE(MAX(revision), 0) + 1
  FROM runbook_revision_chain
  WHERE runbook_id = NEW.runbook_id
)
BEGIN
  SELECT RAISE(ABORT, 'runbook_revision_chain: revision must be the next in sequence');
END;

CREATE TRIGGER IF NOT EXISTS runbook_revision_chain_links
BEFORE INSERT ON runbook_revision_chain
WHEN NEW.revision > 1 AND NEW.prev_chain_hash <> (
  SELECT chain_hash
  FROM runbook_revision_chain
  WHERE runbook_id = NEW.runbook_id AND revision = NEW.revision - 1
)
BEGIN
  SELECT RAISE(ABORT, 'runbook_revision_chain: prev_chain_hash does not match predecessor');
END;

-- Genesis must start from the zero hash.
CREATE TRIGGER IF NOT EXISTS runbook_revision_chain_genesis
BEFORE INSERT ON runbook_revision_chain
WHEN NEW.revision = 1
 AND NEW.prev_chain_hash <> '0000000000000000000000000000000000000000000000000000000000000000'
BEGIN
  SELECT RAISE(ABORT, 'runbook_revision_chain: genesis prev_chain_hash must be 64 zeros');
END;

-- ---------------------------------------------------------------------------
-- Close the bypass: runbooks.readme must not be editable around the chain
-- ---------------------------------------------------------------------------
-- Without these two triggers the chain is decorative: a principal could edit
-- runbooks.readme directly and the chain would still verify.

-- 1. Any edit to the text must bump the revision.
CREATE TRIGGER IF NOT EXISTS runbooks_readme_requires_new_revision
BEFORE UPDATE OF readme ON runbooks
WHEN NEW.readme <> OLD.readme AND NEW.revision = OLD.revision
BEGIN
  SELECT RAISE(ABORT, 'runbooks: editing readme requires a new revision');
END;

-- 2. Any revision bump must already have a chain entry for that revision.
CREATE TRIGGER IF NOT EXISTS runbooks_revision_requires_chain
BEFORE UPDATE OF revision ON runbooks
WHEN NEW.revision <> OLD.revision
 AND NOT EXISTS (
   SELECT 1 FROM runbook_revision_chain
   WHERE runbook_id = NEW.id AND revision = NEW.revision
 )
BEGIN
  SELECT RAISE(ABORT, 'runbooks: revision bump requires a matching runbook_revision_chain row');
END;

-- 3. A runbook with a chain cannot be deleted.
CREATE TRIGGER IF NOT EXISTS runbooks_delete_requires_no_chain
BEFORE DELETE ON runbooks
WHEN EXISTS (SELECT 1 FROM runbook_revision_chain WHERE runbook_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'runbooks: cannot delete a runbook that has a revision chain');
END;

-- ---------------------------------------------------------------------------
-- Read surface
-- ---------------------------------------------------------------------------

CREATE VIEW IF NOT EXISTS runbook_chain_head AS
SELECT c.runbook_id,
       r.name,
       c.revision,
       c.content_ref,
       c.content_sha256,
       c.chain_hash,
       c.author_principal,
       c.approved_by,
       c.approval_receipt,
       c.created_at,
       r.revision AS runbooks_revision,
       CASE WHEN c.revision = r.revision THEN 1 ELSE 0 END AS head_matches
FROM runbook_revision_chain c
JOIN runbooks r ON r.id = c.runbook_id
WHERE c.revision = (
  SELECT MAX(revision) FROM runbook_revision_chain WHERE runbook_id = c.runbook_id
);

-- ---------------------------------------------------------------------------
-- NOT ENFORCED — read this before relying on the above
-- ---------------------------------------------------------------------------
-- A principal holding d1.write can still:
--   * DROP TRIGGER / DROP TABLE
--   * restore the database to an earlier Time Travel bookmark
--   * insert a forged revision, because the hash is computed by the writer
--     (SQLite/D1 has no sha256() function — the Host computes and verifies)
--
-- This is tamper-EVIDENT storage with friction. The control that actually
-- prevents agent edits is credential separation: agents must hold a token
-- WITHOUT d1.write on race-team-findings.
