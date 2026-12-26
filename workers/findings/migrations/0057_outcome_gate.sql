-- 0057_outcome_gate.sql
--
-- The outcome gate: what a paying org was owed, judged from records.
--
-- Two problems, one shape. `governance_gates.criteria_json` was declared in 0015 as a
-- structured field and has never had a reader: the onboarding gate that carries it is decided
-- by `governance_onboarding_status_v`, which counts accepted answers and never looks at the
-- criteria. And nothing anywhere asks whether a paid org got what it paid for: `org_plan`,
-- `api_key` and `request_ledger` each record a fact, and no query reads them together.
--
-- This migration gives criteria a reader. One gate row states five checks as data; one view
-- evaluates those checks, per org, against rows that already exist. No record table is
-- written to, no ceiling moves, and no criterion is derived from a questionnaire answer.
--
-- The five checks, and why these five:
--
--   key_live                  an org with no live key cannot be served at all (api_key)
--   plan_current              the plan on record is one it is entitled to right now (org_plan)
--   request_recorded          the gate is judging work that happened, not work promised
--                             (request_ledger)
--   charged_as_quoted         no request bills above the price the org was quoted —
--                             `quoted_price_usd` and `customer_price_usd` are separate columns
--                             precisely so this can be asked (request_ledger)
--   nothing_billed_unaccepted no request is billable while its acceptance is anything but
--                             `accepted` (request_ledger)
--
-- Three things this deliberately does NOT do:
--   1. It does not read `request_ledger` directly. That table is append-only with one row per
--      revision, so a corrected request appears twice and a superseded price is still on file.
--      The view reads `request_ledger_effective` — the highest revision per request — so a
--      correction is judged once, at its final price.
--   2. It does not read `governance_stage_results`, `answer_json` or any other onboarding
--      answer. A gate an org passes by answering well is a questionnaire; this one is passed by
--      having been served. `governance_gates` is left untouched: its `criteria_json` carries no
--      CHECK, and putting one on an existing column is a table rebuild, not an additive change,
--      so that repair belongs to its own slice and its own approval.
--   3. It does not decide what happens on failure. `on_fail` stays where it is, on the
--      questionnaire gates; this table states checks, and the reader decides the consequence.
--
-- Additive and replay-safe: one new table, one new view, one seed row inserted only when it is
-- absent. Re-running inserts nothing and overwrites no edit an owner has made to the criteria.

CREATE TABLE IF NOT EXISTS outcome_gate (
  gate_id       TEXT PRIMARY KEY,                 -- gate.outcome@1
  name          TEXT NOT NULL,
  description   TEXT,
  -- The checks, as data. `outcome_gate_criteria_v` reads this column through json_each, and it
  -- fails closed on a criterion_id it has no evaluator for — so a check cannot be added by
  -- editing JSON alone. The view has to learn the check too, which is the point: criteria that
  -- can grow without an evaluator are criteria that can pass by being written down.
  criteria_json TEXT NOT NULL CHECK (json_valid(criteria_json)),
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','draft','retired')),
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

-- The gate itself. Five checks, each naming the record it reads, so the criterion and its
-- evidence live in one place. `blocks` is documentation of intent, not behaviour: nothing in
-- this migration enforces it.
INSERT INTO outcome_gate (gate_id, name, description, criteria_json, status, created_at, updated_at)
SELECT
  'gate.outcome@1',
  'Paid org served as promised',
  'Passes only when the records show the org held a live key, is on a plan it is entitled to, had at least one request recorded, was never charged above its quote, and was never billed for work it did not accept.',
  '[{"criterion_id":"key_live","reads":"api_key","claim":"The org holds a key it can still call with.","detail":"At least one api_key row for the org with revoked_at NULL and expires_at NULL or in the future.","blocks":["publishing"]},
    {"criterion_id":"plan_current","reads":"org_plan","claim":"The plan on record is one the org is entitled to right now.","detail":"org_plan.status is active or trialing and current_period_end is NULL or in the future.","blocks":["publishing"]},
    {"criterion_id":"request_recorded","reads":"request_ledger","claim":"At least one request closed under the org, so the gate judges work that happened rather than work promised.","detail":"At least one effective ledger row for the org.","blocks":[]},
    {"criterion_id":"charged_as_quoted","reads":"request_ledger","claim":"No request bills the org above the price it was quoted.","detail":"No effective ledger row has customer_price_usd above quoted_price_usd.","blocks":["publishing"]},
    {"criterion_id":"nothing_billed_unaccepted","reads":"request_ledger","claim":"No work the org did not accept was billed.","detail":"No effective ledger row is billable while acceptance_result is anything but accepted.","blocks":["publishing"]}]',
  'active',
  strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE NOT EXISTS (SELECT 1 FROM outcome_gate WHERE gate_id = 'gate.outcome@1');

DROP VIEW IF EXISTS outcome_gate_criteria_v;

-- One row per (active gate, org, criterion): the criterion id and whether the org passes it.
-- Exactly four columns, so a caller can group, filter or pivot without guessing at aliases.
--
-- `pass` is 0 or 1, not text, so `MIN(pass) = 1` means "this org passes the whole gate":
--   SELECT criterion_id FROM outcome_gate_criteria_v WHERE org_id = ? AND pass = 0;
--   SELECT org_id FROM outcome_gate_criteria_v GROUP BY org_id HAVING MIN(pass) = 1;
--
-- Every check reads a record. `key_live` and `plan_current` compare ISO-8601 UTC text against
-- the same format the writer uses; `charged_as_quoted` and `nothing_billed_unaccepted` read the
-- effective revision only, so a correction that fixed a price or an acceptance is not counted
-- as a fault against the org. An unrecognised criterion_id evaluates to 0.
CREATE VIEW outcome_gate_criteria_v (gate_id, org_id, criterion_id, pass) AS
WITH facts AS (
  SELECT
    o.org_id,
    EXISTS (
      SELECT 1 FROM api_key k
       WHERE k.org_id = o.org_id
         AND k.revoked_at IS NULL
         AND (k.expires_at IS NULL OR k.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    ) AS key_live,
    EXISTS (
      SELECT 1 FROM org_plan p
       WHERE p.org_id = o.org_id
         AND p.status IN ('active','trialing')
         AND (p.current_period_end IS NULL
              OR p.current_period_end > strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    ) AS plan_current,
    EXISTS (
      SELECT 1 FROM request_ledger_effective l
       WHERE l.org_id = o.org_id
    ) AS request_recorded,
    NOT EXISTS (
      SELECT 1 FROM request_ledger_effective l
       WHERE l.org_id = o.org_id
         AND l.customer_price_usd > l.quoted_price_usd
    ) AS charged_as_quoted,
    NOT EXISTS (
      SELECT 1 FROM request_ledger_effective l
       WHERE l.org_id = o.org_id
         AND l.billable = 1
         AND l.acceptance_result <> 'accepted'
    ) AS nothing_billed_unaccepted
  FROM org o
),
criterion AS (
  SELECT
    g.gate_id,
    json_extract(j.value, '$.criterion_id') AS criterion_id
  FROM outcome_gate g, json_each(g.criteria_json) AS j
  WHERE g.status = 'active'
)
SELECT
  c.gate_id,
  f.org_id,
  c.criterion_id,
  CASE c.criterion_id
    WHEN 'key_live'                  THEN f.key_live
    WHEN 'plan_current'              THEN f.plan_current
    WHEN 'request_recorded'          THEN f.request_recorded
    WHEN 'charged_as_quoted'         THEN f.charged_as_quoted
    WHEN 'nothing_billed_unaccepted' THEN f.nothing_billed_unaccepted
    ELSE 0
  END AS pass
FROM facts f
CROSS JOIN criterion c;
