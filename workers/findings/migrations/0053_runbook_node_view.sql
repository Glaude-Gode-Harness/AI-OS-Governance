-- 0053_runbook_node_view.sql
--
-- Purpose: project an existing task into a *gated node container* (the paper's
-- LOCKED -> READY -> LEASED -> EXECUTING -> SUBMITTED -> VALIDATED lifecycle) using only
-- data the Host already records, and expose the *ready frontier* that a 4-lane
-- delegation board renders.
--
-- Nothing here invents state. Every column read is already written by an existing
-- route: task (0025), gate_result (0025), agent_session (0033), runbook_steps (0007),
-- container_invocation (0049).
--
-- The only new data is the join: a task had no identity as a runbook step, so a task
-- and its step could not be reconciled. Two nullable columns fix that. No new table.

-- 1. Tie a task to the runbook step it executes ------------------------------------

ALTER TABLE task ADD COLUMN runbook_id TEXT;
ALTER TABLE task ADD COLUMN runbook_step_key TEXT;

CREATE INDEX IF NOT EXISTS idx_task_runbook_node
  ON task(runbook_id, runbook_step_key)
  WHERE runbook_id IS NOT NULL;

-- 2. runbook_node_v — one row per node, with derived lifecycle ---------------------
--
-- Derivation, in precedence order (first match wins):
--   STOPPED    cancelled / archived
--   VALIDATED  latest gate verdict is 'approve'          (gate_result, attempt = max)
--   BLOCKED    latest verdict 'block'/'escalate', or task.status = 'blocked'
--   SUBMITTED  task.status = 'review'                    (awaiting a gate)
--   EXECUTING  an active lease and the agent reports 'running'
--   LEASED     an active lease, not yet running
--   READY      a returned attempt, or assigned and unclaimed
--   LOCKED     no lease, no verdict, not yet admitted
--
-- 'return' is not a terminal state: it re-opens the node as READY at attempt + 1,
-- which is why it is ordered after LEASED and before LOCKED.

DROP VIEW IF EXISTS runbook_node_v;
CREATE VIEW runbook_node_v AS
WITH latest_gate AS (
  SELECT g.*
    FROM gate_result g
    JOIN (SELECT task_id, MAX(attempt) AS max_attempt
            FROM gate_result GROUP BY task_id) m
      ON m.task_id = g.task_id AND m.max_attempt = g.attempt
),
active_lease AS (
  SELECT s.session_id, s.task_id, s.role_id, s.control_state, s.observed_status, s.last_seen_at
    FROM agent_session s
   WHERE s.task_id IS NOT NULL
),
latest_receipt AS (
  SELECT c.runbook_id, c.step_key, c.call_id, c.upstream_status, c.latency_ms, c.created_at,
         ROW_NUMBER() OVER (
           PARTITION BY c.runbook_id, c.step_key ORDER BY c.created_at DESC, c.call_id DESC
         ) AS rn
    FROM container_invocation c
)
SELECT
  t.id                        AS task_id,
  t.project_id                AS project_id,
  t.runbook_id                AS runbook_id,
  t.runbook_step_key          AS step_key,
  rs.name                     AS step_name,
  rs.ordinal                  AS step_ordinal,
  rs.gate_key                 AS gate_key,
  rs.plugin                   AS plugin,
  rs.action                   AS action,
  t.title                     AS claim_title,
  t.acceptance                AS claim_acceptance,
  t.role                      AS role,
  t.role_id                   AS role_id,
  t.revision                  AS task_revision,
  t.status                    AS task_status,
  t.dependencies_json         AS dependencies_json,
  t.created_at                AS created_at,
  t.submitted_at              AS submitted_at,
  t.done_at                   AS done_at,

  -- lease
  l.session_id                AS lease_session_id,
  l.control_state             AS lease_control_state,
  l.observed_status           AS lease_observed_status,
  l.last_seen_at              AS lease_last_seen_at,

  -- gate
  lg.id                       AS gate_result_id,
  lg.attempt                  AS gate_attempt,
  lg.outcome                  AS gate_outcome,
  lg.subject_digest           AS gate_subject_digest,
  lg.reviewer_session         AS gate_reviewer_session,
  lg.reviewer_kind            AS gate_reviewer_kind,
  lg.reason                   AS gate_reason,
  lg.decided_at               AS gate_decided_at,
  lg.supersedes_id            AS gate_supersedes_id,

  -- physical receipt (may be NULL: a node need not invoke a container)
  r.call_id                   AS receipt_call_id,
  r.upstream_status           AS receipt_upstream_status,
  r.latency_ms                AS receipt_latency_ms,
  r.created_at                AS receipt_created_at,

  CASE
    WHEN t.status IN ('cancelled', 'archived')              THEN 'STOPPED'
    WHEN lg.outcome = 'approve'                             THEN 'VALIDATED'
    WHEN lg.outcome IN ('block', 'escalate')                THEN 'BLOCKED'
    WHEN t.status = 'blocked'                               THEN 'BLOCKED'
    WHEN t.status = 'review'                                THEN 'SUBMITTED'
    WHEN l.session_id IS NOT NULL
         AND l.control_state = 'active'
         AND l.observed_status = 'running'                  THEN 'EXECUTING'
    WHEN l.session_id IS NOT NULL
         AND l.control_state = 'active'                     THEN 'LEASED'
    WHEN lg.outcome = 'return'                              THEN 'READY'
    WHEN t.status = 'in_progress'                           THEN 'EXECUTING'
    WHEN t.status = 'assigned'                              THEN 'READY'
    ELSE                                                         'LOCKED'
  END                         AS node_state,

  -- attempt number for the *next* submission; what the lane shows as "attempt N"
  COALESCE(lg.attempt, 0) + CASE WHEN lg.outcome = 'return' THEN 1 ELSE 0 END AS attempt
FROM task t
LEFT JOIN runbook_steps rs
       ON rs.runbook_id = t.runbook_id
      AND rs.key = t.runbook_step_key
     AND rs.active = 1
LEFT JOIN latest_gate lg
       ON lg.task_id = t.id
LEFT JOIN active_lease l
       ON l.task_id = t.id
LEFT JOIN latest_receipt r
       ON r.runbook_id = t.runbook_id
      AND r.step_key = t.runbook_step_key
      AND r.rn = 1;

-- 3. runbook_frontier_v — eligibility, with a reason the UI can print --------------
--
-- 'eligible' = READY, no open dependency, and no live lease. Everything else carries
-- a reason, so an empty lane can say *why* it is empty ("2 blocked on G6R") instead of
-- "No agent" — which is the difference between an honest board and a blank one.
--
-- A dependency counts as satisfied only when its node is VALIDATED. A missing
-- dependency row (task deleted) counts as open, never as satisfied.

DROP VIEW IF EXISTS runbook_frontier_v;
CREATE VIEW runbook_frontier_v AS
SELECT
  n.*,
  (SELECT COUNT(*) FROM json_each(n.dependencies_json)) AS dependency_count,
  (SELECT COUNT(*)
     FROM json_each(n.dependencies_json) d
     LEFT JOIN runbook_node_v dn ON dn.task_id = d.value
    WHERE dn.node_state IS NULL OR dn.node_state <> 'VALIDATED') AS dependency_open,
  CASE
    WHEN n.node_state = 'READY'
     AND (SELECT COUNT(*)
            FROM json_each(n.dependencies_json) d
            LEFT JOIN runbook_node_v dn ON dn.task_id = d.value
           WHERE dn.node_state IS NULL OR dn.node_state <> 'VALIDATED') = 0
    THEN 1 ELSE 0
  END AS eligible,
  CASE
    WHEN n.node_state = 'READY'
     AND (SELECT COUNT(*)
            FROM json_each(n.dependencies_json) d
            LEFT JOIN runbook_node_v dn ON dn.task_id = d.value
           WHERE dn.node_state IS NULL OR dn.node_state <> 'VALIDATED') > 0
      THEN 'waiting_on_dependency'
    WHEN n.node_state = 'READY'      THEN 'eligible'
    WHEN n.node_state = 'LOCKED'     THEN 'not_admitted'
    WHEN n.node_state = 'BLOCKED'    THEN 'gate_blocked'
    WHEN n.node_state = 'SUBMITTED'  THEN 'awaiting_gate'
    WHEN n.node_state = 'LEASED'     THEN 'leased'
    WHEN n.node_state = 'EXECUTING'  THEN 'executing'
    WHEN n.node_state = 'VALIDATED'  THEN 'validated'
    WHEN n.node_state = 'STOPPED'    THEN 'stopped'
    ELSE 'unknown'
  END AS reason
FROM runbook_node_v n;

-- 4. seat_capacity_v — the admission ceiling the allocator admits against ----------
--
-- utilization = in_use / max_agents, per the paper's capacity definition. max_agents
-- comes from memory_settings (watchdog/velocity row) where present; NULL means the
-- board must render "—", never a guessed number.

DROP VIEW IF EXISTS seat_capacity_v;
CREATE VIEW seat_capacity_v AS
SELECT
  s.project_id AS project_id,
  COUNT(*) FILTER (WHERE s.control_state = 'active')                        AS seats_active,
  COUNT(*) FILTER (WHERE s.control_state = 'active'
                     AND s.observed_status = 'running')                     AS seats_running,
  COUNT(*) FILTER (WHERE s.control_state = 'paused')                        AS seats_paused,
  COUNT(*)                                                                  AS seats_total,
  MAX(s.last_seen_at)                                                       AS last_seen_at
FROM agent_session s
GROUP BY s.project_id;

-- 5. Ordering index for the board's frontier read --------------------------------

CREATE INDEX IF NOT EXISTS idx_task_status_project
  ON task(project_id, status, created_at);

CREATE INDEX IF NOT EXISTS idx_gate_result_task_attempt
  ON gate_result(task_id, attempt DESC);

CREATE INDEX IF NOT EXISTS idx_agent_session_task
  ON agent_session(task_id)
  WHERE task_id IS NOT NULL;
