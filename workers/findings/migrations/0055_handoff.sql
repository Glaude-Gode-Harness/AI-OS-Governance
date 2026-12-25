-- 0055_handoff.sql
--
-- The handoff envelope: the general contract for handing work to an agent, of which a
-- document upload is only the first instance.
--
-- The governing idea is Platform Economics: the delegator keeps authority by specifying
-- *what must come back*, not by watching. Every field here either states the return
-- contract or records that it was honoured.
--
-- Three things this deliberately does NOT do:
--   1. It does not name a destination at hand-off. The destination is decided at output,
--      when the size and shape of the result are known. `proposed_disposition` is written
--      by the producer; `accepted_disposition` by the delegator. Default is workspace
--      (cheap, reversible), never repo.
--   2. It does not store the levers of `importance`. They are derived in
--      `handoff_policy_v`, so importance is the single source of truth and cannot drift
--      from the behaviour it claims to cause.
--   3. It does not treat silence as ambiguous. `status` determines what silence means,
--      so no agent has to interpret an unanswered question.

CREATE TABLE IF NOT EXISTS handoff (
  id                  TEXT PRIMARY KEY,

  -- tracking
  requested_by        TEXT NOT NULL,
  origin_session      TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,

  -- control: what the delegator demands before work proceeds
  status              TEXT NOT NULL
                        CHECK (status IN ('approved','confirmation_required','hold_for_guidance')),
  must_return_json    TEXT NOT NULL DEFAULT '[]'
                        CHECK (json_valid(must_return_json)),
  max_return_rounds   INTEGER NOT NULL DEFAULT 1
                        CHECK (max_return_rounds BETWEEN 0 AND 3),
  rounds_used         INTEGER NOT NULL DEFAULT 0
                        CHECK (rounds_used >= 0 AND rounds_used <= max_return_rounds),
  importance          TEXT NOT NULL DEFAULT 'medium'
                        CHECK (importance IN ('low','medium','high')),
  deadline_at         TEXT NOT NULL,

  -- artifact: digest is mandatory at ingest, or nothing downstream can be evidence
  artifact_kind       TEXT NOT NULL,
  artifact_mime       TEXT NOT NULL,
  artifact_bytes      INTEGER NOT NULL CHECK (artifact_bytes >= 0),
  artifact_sha256     TEXT NOT NULL
                        CHECK (length(artifact_sha256) = 64
                               AND artifact_sha256 NOT GLOB '*[^0-9a-f]*'),
  artifact_name       TEXT,
  artifact_key        TEXT,          -- R2 object key; NULL until stored

  -- intent
  skill_id            TEXT,
  instructions_text   TEXT NOT NULL,
  instructions_digest TEXT NOT NULL
                        CHECK (length(instructions_digest) = 64
                               AND instructions_digest NOT GLOB '*[^0-9a-f]*'),
  expected_output     TEXT NOT NULL,

  -- resources
  agents_requested    INTEGER NOT NULL DEFAULT 1
                        CHECK (agents_requested BETWEEN 1 AND 8),
  model_preference    TEXT NOT NULL DEFAULT 'mix_of_experts'
                        CHECK (model_preference IN ('mix_of_experts','pro','flash')
                               OR model_preference GLOB 'provider:*'),

  -- lifecycle
  state               TEXT NOT NULL DEFAULT 'received'
                        CHECK (state IN ('received','classified','routed','running',
                                         'produced','dispositioned','blocked','cancelled')),

  -- output, decided when it exists
  produced_at         TEXT,
  output_kind         TEXT,
  output_location     TEXT,
  output_digest       TEXT
                        CHECK (output_digest IS NULL
                               OR (length(output_digest) = 64
                                   AND output_digest NOT GLOB '*[^0-9a-f]*')),
  proposed_disposition TEXT
                        CHECK (proposed_disposition IS NULL
                               OR proposed_disposition IN ('save_repo','save_workspace','save_db','discard')),
  accepted_disposition TEXT
                        CHECK (accepted_disposition IS NULL
                               OR accepted_disposition IN ('save_repo','save_workspace','save_db','discard')),
  dispositioned_at    TEXT,

  -- lane binding
  task_id             TEXT,
  session_id          TEXT
);

-- What the recipient sent back: a readback, a question, an assumption, a fallback.
-- A return is never deleted; an objection leaves the row and its reason.
CREATE TABLE IF NOT EXISTS handoff_return (
  id                 TEXT PRIMARY KEY,
  handoff_id         TEXT NOT NULL REFERENCES handoff(id) ON DELETE CASCADE,
  round              INTEGER NOT NULL CHECK (round >= 1),
  kind               TEXT NOT NULL
                       CHECK (kind IN ('plan_summary','assumptions','files_to_touch',
                                       'open_question','risk_flag','fallback_taken')),
  body               TEXT NOT NULL,
  digest             TEXT NOT NULL
                       CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  created_by_session TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  decision           TEXT CHECK (decision IS NULL OR decision IN ('accepted','objected')),
  decided_by         TEXT,
  decided_at         TEXT,
  reason             TEXT,
  UNIQUE (handoff_id, round, kind)
);

CREATE INDEX IF NOT EXISTS idx_handoff_state ON handoff(state, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_handoff_status ON handoff(status, deadline_at);
CREATE INDEX IF NOT EXISTS idx_handoff_task ON handoff(task_id) WHERE task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_handoff_return_open
  ON handoff_return(handoff_id, round) WHERE decision IS NULL;

-- Importance is the only place the levers are stated; behaviour is derived from it.
-- If importance stops moving these three, it is decoration on a card.
DROP VIEW IF EXISTS handoff_policy_v;
CREATE VIEW handoff_policy_v AS
SELECT
  i.importance AS importance,
  CASE i.importance WHEN 'high' THEN 1 ELSE 0 END AS requires_independent_review,
  CASE i.importance WHEN 'low' THEN 'flash' ELSE 'pro' END AS synthesis_model_floor,
  CASE i.importance WHEN 'high' THEN 5 WHEN 'medium' THEN 30 ELSE 60 END AS escalation_minutes,
  CASE i.importance WHEN 'high' THEN 2 WHEN 'medium' THEN 1 ELSE 0 END AS max_return_rounds
FROM (SELECT 'low' AS importance
      UNION ALL SELECT 'medium'
      UNION ALL SELECT 'high') i;

-- The lane chip and what silence means. This is the projection the board renders;
-- nothing here is stored, so the chip cannot disagree with the row.
DROP VIEW IF EXISTS handoff_lane_v;
CREATE VIEW handoff_lane_v AS
SELECT
  h.*,
  CASE h.status
    WHEN 'approved'             THEN 'proceed'
    WHEN 'confirmation_required' THEN 'proceed_on_readback'
    ELSE                             'stop'
  END AS on_silence,
  (SELECT COUNT(*) FROM handoff_return r
    WHERE r.handoff_id = h.id AND r.decision IS NULL) AS open_returns,
  (SELECT COUNT(*) FROM handoff_return r
    WHERE r.handoff_id = h.id AND r.kind = 'fallback_taken') AS fallbacks_taken,
  CASE
    -- red: the agent may not proceed
    WHEN h.state = 'blocked' THEN 'red'
    WHEN h.status = 'hold_for_guidance' AND h.state IN ('received','classified') THEN 'red'
    WHEN h.deadline_at IS NOT NULL
     AND h.status = 'hold_for_guidance'
     AND (SELECT COUNT(*) FROM handoff_return r
           WHERE r.handoff_id = h.id AND r.decision IS NULL) > 0 THEN 'red'
    -- yellow: it is moving, but not cleanly
    WHEN h.proposed_disposition IS NOT NULL AND h.accepted_disposition IS NULL THEN 'yellow'
    WHEN (SELECT COUNT(*) FROM handoff_return r
           WHERE r.handoff_id = h.id AND r.kind = 'fallback_taken') > 0 THEN 'yellow'
    WHEN h.status = 'confirmation_required'
     AND (SELECT COUNT(*) FROM handoff_return r
           WHERE r.handoff_id = h.id AND r.decision IS NULL) > 0 THEN 'yellow'
    ELSE 'clear'
  END AS chip
FROM handoff h;

-- A handoff may not be marked dispositioned without an accepted decision, and may not
-- be accepted as 'save_repo' without a digest to prove what is being saved.
CREATE TRIGGER IF NOT EXISTS trg_handoff_disposition_guard
BEFORE UPDATE OF state ON handoff
WHEN NEW.state = 'dispositioned'
BEGIN
  SELECT CASE
    WHEN NEW.accepted_disposition IS NULL
      THEN RAISE(ABORT, 'disposition_requires_accepted_decision')
    WHEN NEW.accepted_disposition <> 'discard' AND NEW.output_digest IS NULL
      THEN RAISE(ABORT, 'saving_requires_output_digest')
  END;
END;
