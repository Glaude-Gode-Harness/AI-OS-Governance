-- 0054_relay_proposal.sql
--
-- Purpose: give an outside agent exactly one write capability — *propose work* — without
-- handing it a Host token, a Findings bearer, or any repository credential.
--
-- A proposal is inert. It names a pinned commit, one file path, a brief, a gate and an
-- acceptance digest. It does not create a task, a seat or a lease; the Host turns an
-- accepted proposal into work through its normal authorized path. That split is the
-- whole point: a propose token can only ever append a row here.
--
-- Idempotency is structural: the same (repo, commit, path, gate, brief, acceptance)
-- hashes to one idempotency_key, so a retried ping returns the original proposal rather
-- than opening a second seat.

CREATE TABLE IF NOT EXISTS relay_proposal (
  id                TEXT PRIMARY KEY,
  idempotency_key   TEXT NOT NULL UNIQUE,
  repo              TEXT NOT NULL,
  commit_sha        TEXT NOT NULL
                      CHECK (length(commit_sha) = 40 AND commit_sha NOT GLOB '*[^0-9a-f]*'),
  path              TEXT NOT NULL,
  brief_text        TEXT NOT NULL,
  brief_digest      TEXT NOT NULL
                      CHECK (length(brief_digest) = 64 AND brief_digest NOT GLOB '*[^0-9a-f]*'),
  gate_key          TEXT NOT NULL,
  acceptance_text   TEXT NOT NULL,
  acceptance_digest TEXT NOT NULL
                      CHECK (length(acceptance_digest) = 64 AND acceptance_digest NOT GLOB '*[^0-9a-f]*'),
  requested_by      TEXT NOT NULL,
  state             TEXT NOT NULL DEFAULT 'proposed'
                      CHECK (state IN ('proposed','accepted','leased','submitted','validated','refused')),
  refusal_code      TEXT,
  refusal_detail    TEXT,
  task_id           TEXT,
  session_id        TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

-- One file, one lane: at most one live proposal per (repo, commit, path). A refused or
-- validated proposal releases the path, so re-proposing after a rejection is allowed
-- and leaves the earlier row as history rather than overwriting it.
CREATE UNIQUE INDEX IF NOT EXISTS ux_relay_proposal_live_path
  ON relay_proposal(repo, commit_sha, path)
  WHERE state IN ('proposed','accepted','leased','submitted');

CREATE INDEX IF NOT EXISTS idx_relay_proposal_state
  ON relay_proposal(state, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_relay_proposal_repo
  ON relay_proposal(repo, commit_sha);
