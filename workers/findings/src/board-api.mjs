/**
 * P2 board REST/command endpoint (Worker fetch handler, D4: authoritative code in
 * AI-OS-Governance; deployed with the findings Worker — no dev-interface edits).
 *
 * Host-authorized only (`x-host-token`): the Host board service drains the outbox,
 * creates notifications/receipts, leases the cursor, and records owner decisions.
 * Agent tokens are not accepted for any board write. Invariants live in D1 0025 +
 * 0027; the transition UPDATE is atomic (CAS + WIP predicates in one statement).
 */

import { createTtlCache } from './read-cache.mjs'
import { invalidateActivePolicy } from './hot-read-cache.mjs'
import { loadRoutingContext, resolvePolicyRoute } from './approval-routing.mjs'

export const TASK_TRANSITIONS = Object.freeze({
  assigned: ['in_progress', 'blocked', 'cancelled'],
  in_progress: ['blocked', 'review', 'cancelled'],
  blocked: ['in_progress', 'done', 'cancelled'],
  review: ['in_progress', 'blocked', 'cancelled', 'done'],
  done: ['archived'],
  cancelled: ['archived'],
  archived: [],
})

export const OPEN_STATUSES = Object.freeze(['assigned', 'in_progress', 'blocked', 'review'])
export const APPROVAL_OUTCOMES = Object.freeze(['approve', 'return', 'escalate', 'block'])
export const APPROVAL_SCOPES = Object.freeze(['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'task'])
export const NOTIFICATION_STATUSES = Object.freeze(['pending', 'delivered', 'failed', 'expired'])
export const APPROVAL_STATUS_BY_OUTCOME = Object.freeze({
  approve: 'approved', return: 'returned', escalate: 'escalated', block: 'blocked',
})

const HEX64 = /^[0-9a-f]{64}$/
const MAX_LIMIT = 500
// Low-churn metadata only: board automation config and the task schema capability
// probe. Queues and task/status data are never cached here.
const CONFIG_CACHE_TTL_MS = 10_000
const SCHEMA_CACHE_TTL_MS = 5 * 60_000
const configCachesByDb = new WeakMap()
const schemaCachesByDb = new WeakMap()

function cacheIdentity(db) {
  // d1Adapter/sqliteAdapter expose the underlying binding as cacheKey so a fresh
  // adapter object per request still shares the per-isolate cache for its DB.
  return db?.cacheKey ?? db
}

function configCacheFor(db) {
  const key = cacheIdentity(db)
  let cache = configCachesByDb.get(key)
  if (!cache) {
    cache = createTtlCache({ ttlMs: CONFIG_CACHE_TTL_MS, maxEntries: 32 })
    configCachesByDb.set(key, cache)
  }
  return cache
}

function schemaCacheFor(db) {
  const key = cacheIdentity(db)
  let cache = schemaCachesByDb.get(key)
  if (!cache) {
    cache = createTtlCache({ ttlMs: SCHEMA_CACHE_TTL_MS, maxEntries: 4 })
    schemaCachesByDb.set(key, cache)
  }
  return cache
}
// The new pilot board project is the only project subject to the 0033 structured
// in_progress gate; legacy P-* projects keep their existing transition behaviour.
export const STRUCTURED_IN_PROGRESS_PROJECT_ID = 'proj-race-team'
// Acceptance criteria must be a non-empty JSON array. Each item is either a non-empty
// string (legacy) or a structured { criterion, evidenceKind, verifier? } object written
// by the PM API (0033).
function isNonEmptyJsonStringArray(raw) {
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed) || parsed.length === 0) return false
    return parsed.every((item) => {
      if (typeof item === 'string') return item.trim().length > 0
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false
      if (typeof item.criterion !== 'string' || item.criterion.trim().length === 0) return false
      if (typeof item.evidenceKind !== 'string' || item.evidenceKind.trim().length === 0) return false
      if (item.verifier !== undefined && item.verifier !== null && (typeof item.verifier !== 'string' || item.verifier.trim().length === 0)) return false
      return true
    })
  } catch {
    return false
  }
}
// 0033 adds columns to task; DBs without 0033 (older tests) must keep working.
// The probe result is a schema capability, not mutable data, so one per-isolate
// cache entry is sufficient and coalesces the initial check.
async function hasStructuredTaskSchema(db) {
  return schemaCacheFor(db).get('task-structured-v1', async () => {
    try {
      await db.all('SELECT due_at, started_at, acceptance_json, knowledge_refs_json FROM task LIMIT 0')
      return true
    } catch {
      return false
    }
  })
}

const json = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8' },
})

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function isHex64(value) {
  return typeof value === 'string' && HEX64.test(value)
}

/** Wrap the Cloudflare D1 binding in the small async adapter the handler uses. */
export function d1Adapter(DB) {
  return {
    // Instance-local cache identity shared by every adapter for the same binding.
    cacheKey: DB,
    async all(sql, params = []) {
      const result = await DB.prepare(sql).bind(...params).all()
      return result?.results ?? []
    },
    async first(sql, params = []) {
      return (await DB.prepare(sql).bind(...params).first()) ?? null
    },
    async run(sql, params = []) {
      const result = await DB.prepare(sql).bind(...params).run()
      return { changes: Number(result?.meta?.changes ?? result?.changes ?? 0) }
    },
    async batch(statements) {
      const prepared = statements.map((s) => DB.prepare(s.sql).bind(...(s.params ?? [])))
      await DB.batch(prepared)
      return { ok: true }
    },
  }
}

/** Adapter over node:sqlite DatabaseSync for tests; same contract as d1Adapter. */
export function sqliteAdapter(db) {
  return {
    cacheKey: db,
    async all(sql, params = []) { return db.prepare(sql).all(...params) },
    async first(sql, params = []) { return db.prepare(sql).get(...params) ?? null },
    async run(sql, params = []) { const r = db.prepare(sql).run(...params); return { changes: Number(r.changes ?? 0) } },
    async batch(statements) {
      db.exec('BEGIN')
      try {
        for (const s of statements) db.prepare(s.sql).run(...(s.params ?? []))
        db.exec('COMMIT')
        return { ok: true }
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
  }
}

function parseRow(row, jsonColumns = []) {
  if (!row) return row
  const out = { ...row }
  for (const column of jsonColumns) {
    if (typeof out[column] === 'string') {
      try { out[column] = JSON.parse(out[column]) } catch { /* keep raw */ }
    }
  }
  return out
}

/**
 * Build the board API handler.
 * @param {{ now?: () => string }} options
 * @returns {(request: Request, env: { DB: unknown, HOST_TOKEN: string }) => Promise<Response>}
 */
export function createBoardApi({ now = () => new Date().toISOString() } = {}) {
  async function readConfig(db, key, fallback) {
    return configCacheFor(db).get(`config:${key}`, async () => {
      const row = await db.first('SELECT value_json FROM board_automation_config WHERE key = ?', [key])
      if (!row) return fallback
      try { return JSON.parse(row.value_json) } catch { return fallback }
    })
  }

  async function allConfig(db) {
    return configCacheFor(db).get('config:all', async () => {
      const rows = await db.all('SELECT key, value_json FROM board_automation_config ORDER BY key')
      const out = {}
      for (const row of rows) {
        try { out[row.key] = JSON.parse(row.value_json) } catch { out[row.key] = row.value_json }
      }
      return out
    })
  }

  async function handleCommand(db, body, nowIso) {
    if (!isNonEmptyString(body?.idempotencyKey) || !isNonEmptyString(body?.taskId)
      || !isNonEmptyString(body?.toStatus) || !Number.isInteger(body?.expectedRevision)) {
      return json(400, { ok: false, error: 'invalid_command', required: ['idempotencyKey', 'taskId', 'toStatus', 'expectedRevision'] })
    }
    const kind = body.kind ?? 'transition'
    if (kind !== 'transition') return json(400, { ok: false, error: 'unsupported_command', kind })

    const existing = await db.first('SELECT result_json FROM board_command WHERE idempotency_key = ?', [body.idempotencyKey])
    if (existing) return json(200, { ...parseRow(existing, ['result_json']).result_json, replayed: true })

    const task = await db.first('SELECT id, project_id, status, revision, owner_session FROM task WHERE id = ?', [body.taskId])
    if (!task) return json(404, { ok: false, error: 'task_not_found', taskId: body.taskId })
    if (body.fromStatus !== undefined && body.fromStatus !== task.status) {
      return json(409, { ok: false, error: 'from_status_mismatch', current: task.status, expected: body.fromStatus })
    }
    if (!(TASK_TRANSITIONS[task.status] ?? []).includes(body.toStatus)) {
      return json(409, { ok: false, error: 'invalid_transition', from: task.status, to: body.toStatus })
    }

    const enabled = await readConfig(db, 'enabled', 0)
    if (enabled !== 1) return json(409, { ok: false, error: 'automation_disabled' })
    const pilot = await readConfig(db, 'pilot_project_id', null)
    if (pilot && task.project_id !== pilot) return json(409, { ok: false, error: 'pilot_project_only', pilotProjectId: pilot, projectId: task.project_id })

    // Structured in_progress gate (0033, pilot project only): a task must carry a goal,
    // a due date, an owner session and non-empty structured acceptance criteria.
    const structuredPilot = task.project_id === STRUCTURED_IN_PROGRESS_PROJECT_ID
    if (structuredPilot && body.toStatus === 'in_progress') {
      const structured = await db.first('SELECT goal_id, due_at, owner_session, acceptance_json FROM task WHERE id = ?', [task.id])
      const missing = []
      if (!structured || !isNonEmptyString(structured.goal_id)) missing.push('goalId')
      if (!structured || !isNonEmptyString(structured.due_at)) missing.push('dueAt')
      if (!structured || !isNonEmptyString(structured.owner_session)) missing.push('ownerSession')
      if (!structured || !isNonEmptyJsonStringArray(structured.acceptance_json)) missing.push('acceptance')
      if (missing.length > 0) {
        return json(409, {
          ok: false,
          error: 'structured_fields_required',
          taskId: task.id,
          projectId: task.project_id,
          missing,
          required: ['goalId', 'dueAt', 'ownerSession', 'acceptance'],
        })
      }
    }

    if (body.toStatus === 'done') {
      const evidence = await db.first('SELECT COUNT(*) AS n FROM evidence WHERE task_id = ?', [task.id])
      if (!evidence || Number(evidence.n) === 0) return json(409, { ok: false, error: 'done_requires_evidence', taskId: task.id })
    }

    const inProgressLimit = Number(await readConfig(db, 'wip_in_progress_per_project', 5))
    const openLimit = Number(await readConfig(db, 'wip_open_board', 25))

    // Atomic update: CAS revision + from-status + WIP predicates evaluated in one statement.
    // For the pilot project the row also carries 0033 timeline columns; started_at is set
    // on the first move to in_progress. Legacy projects keep the original statement.
    const setStartedAt = structuredPilot ? ",\n          started_at = CASE WHEN ? = 'in_progress' THEN COALESCE(started_at, ?) ELSE started_at END" : ''
    const sql = `UPDATE task
      SET status = ?, revision = revision + 1, updated_at = ?,
          submitted_at = CASE WHEN ? = 'review' THEN COALESCE(submitted_at, ?) ELSE submitted_at END,
          done_at = CASE WHEN ? = 'done' THEN COALESCE(done_at, ?) ELSE done_at END${setStartedAt}
      WHERE id = ? AND revision = ? AND status = ?
        AND ( ? <> 'in_progress' OR (SELECT COUNT(*) FROM task t2 WHERE t2.project_id = ? AND t2.status = 'in_progress' AND t2.id <> ?) < ? )
        AND ( ? <> 'in_progress' OR (SELECT COUNT(*) FROM task t2 WHERE t2.project_id = ? AND t2.status IN ('assigned','in_progress','blocked','review') AND t2.id <> ?) < ? )`
    const params = [
      body.toStatus, nowIso, body.toStatus, nowIso, body.toStatus, nowIso,
      ...(structuredPilot ? [body.toStatus, nowIso] : []),
      task.id, body.expectedRevision, task.status,
      body.toStatus, task.project_id, task.id, inProgressLimit,
      body.toStatus, task.project_id, task.id, openLimit,
    ]
    const updated = await db.run(sql, params)
    // D1's meta.changes counts rows changed by triggers too (task status events insert
    // two board_event rows), so a successful transition reports 3, not 1. A failed
    // predicate changes nothing and reports 0. Treat any positive change count as the
    // row update succeeding; the CAS and WIP predicates are in the UPDATE itself.
    if (updated.changes < 1) {
      const current = await db.first('SELECT status, revision FROM task WHERE id = ?', [task.id])
      if (!current || current.revision !== body.expectedRevision || current.status !== task.status) {
        return json(409, { ok: false, error: 'cas_conflict', current })
      }
      if (body.toStatus === 'in_progress') {
        const inProgress = await db.first("SELECT COUNT(*) AS n FROM task WHERE project_id = ? AND status = 'in_progress' AND id <> ?", [task.project_id, task.id])
        if (Number(inProgress.n) >= inProgressLimit) {
          return json(409, { ok: false, error: 'wip_denied', scope: 'in_progress', current: Number(inProgress.n), limit: inProgressLimit })
        }
        const open = await db.first("SELECT COUNT(*) AS n FROM task WHERE project_id = ? AND status IN ('assigned','in_progress','blocked','review') AND id <> ?", [task.project_id, task.id])
        if (Number(open.n) >= openLimit) {
          return json(409, { ok: false, error: 'wip_denied', scope: 'open', current: Number(open.n), limit: openLimit })
        }
      }
      return json(409, { ok: false, error: 'update_refused' })
    }

    const after = structuredPilot
      ? await db.first('SELECT id, status, revision, owner_session, updated_at, submitted_at, done_at, goal_id, due_at, started_at, acceptance_json FROM task WHERE id = ?', [task.id])
      : await db.first('SELECT id, status, revision, owner_session, updated_at, submitted_at, done_at FROM task WHERE id = ?', [task.id])
    const result = {
      ok: true, command: 'transition', idempotencyKey: body.idempotencyKey, taskId: task.id,
      from: task.status, to: body.toStatus, revision: after.revision, updatedAt: after.updated_at,
    }
    if (structuredPilot) {
      let acceptanceCount = 0
      try { const parsed = JSON.parse(after.acceptance_json ?? '[]'); if (Array.isArray(parsed)) acceptanceCount = parsed.length } catch { /* reported as 0 */ }
      result.goalId = after.goal_id ?? null
      result.dueAt = after.due_at ?? null
      result.ownerSession = after.owner_session ?? null
      result.acceptanceCount = acceptanceCount
      result.startedAt = after.started_at ?? null
    }
    await db.run(
      `INSERT INTO board_command (idempotency_key, kind, task_id, request_json, result_json, created_at)
       VALUES (?,?,?,?,?,?)`,
      [body.idempotencyKey, 'transition', task.id, JSON.stringify(body), JSON.stringify(result), nowIso],
    )
    return json(200, result)
  }

  async function handleNotificationCreate(db, body, nowIso) {
    if (!isNonEmptyString(body?.id) || !isNonEmptyString(body?.sessionId) || !isNonEmptyString(body?.kind)
      || !isNonEmptyString(body?.idempotencyKey) || !Number.isInteger(body?.eventSeq) || body.eventSeq < 0) {
      return json(400, { ok: false, error: 'invalid_notification', required: ['id', 'eventSeq', 'sessionId', 'kind', 'idempotencyKey'] })
    }
    const payload = body.payload === undefined ? {} : body.payload
    await db.run(
      `INSERT INTO board_notification (id, event_seq, task_id, session_id, kind, payload_json, idempotency_key, created_at)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(idempotency_key) DO NOTHING`,
      [body.id, body.eventSeq, body.taskId ?? null, body.sessionId, body.kind, JSON.stringify(payload), body.idempotencyKey, nowIso],
    )
    const row = await db.first('SELECT * FROM board_notification WHERE idempotency_key = ?', [body.idempotencyKey])
    return json(201, { ok: true, notification: parseRow(row, ['payload_json']) })
  }

  async function handleNotificationReceipt(db, body, nowIso) {
    if (!isNonEmptyString(body?.id) || !NOTIFICATION_STATUSES.includes(body?.status)) {
      return json(400, { ok: false, error: 'invalid_receipt', required: ['id', 'status'] })
    }
    const attempts = Number.isInteger(body.attempts) ? body.attempts : undefined
    const changed = await db.run(
      `UPDATE board_notification
         SET status = ?, attempts = COALESCE(?, attempts),
             delivered_at = CASE WHEN ? = 'delivered' THEN COALESCE(delivered_at, ?) ELSE delivered_at END,
             message_id = COALESCE(?, message_id), error = ?
       WHERE id = ? AND status = 'pending'`,
      [body.status, attempts ?? null, body.status, nowIso, body.messageId ?? null, body.error ?? null, body.id],
    )
    if (changed.changes !== 1) {
      const row = await db.first('SELECT id, status FROM board_notification WHERE id = ?', [body.id])
      if (!row) return json(404, { ok: false, error: 'notification_not_found', id: body.id })
      return json(409, { ok: false, error: 'receipt_final', status: row.status })
    }
    const row = await db.first('SELECT * FROM board_notification WHERE id = ?', [body.id])
    return json(200, { ok: true, notification: parseRow(row, ['payload_json']) })
  }

  async function handleLease(db, body, nowIso) {
    if (!isNonEmptyString(body?.consumer)) return json(400, { ok: false, error: 'consumer_required' })
    const ttl = Number.isInteger(body.ttlSeconds) && body.ttlSeconds > 0
      ? body.ttlSeconds
      : Number(await readConfig(db, 'lease_seconds', 30))
    const leaseUntil = new Date(Date.parse(nowIso) + ttl * 1000).toISOString()
    let row = await db.first('SELECT * FROM board_automation_cursor WHERE consumer = ?', [body.consumer])
    if (!row) {
      await db.run(
        `INSERT INTO board_automation_cursor (consumer, last_event_seq, leased_until, updated_at)
         VALUES (?, 0, ?, ?) ON CONFLICT(consumer) DO NOTHING`,
        [body.consumer, leaseUntil, nowIso],
      )
      row = await db.first('SELECT * FROM board_automation_cursor WHERE consumer = ?', [body.consumer])
      return json(200, { ok: true, lease: { consumer: row.consumer, lastEventSeq: row.last_event_seq, leasedUntil: row.leased_until } })
    }
    if (row.leased_until && row.leased_until > nowIso) {
      return json(409, { ok: false, error: 'lease_held', leasedUntil: row.leased_until, consumer: body.consumer })
    }
    await db.run('UPDATE board_automation_cursor SET leased_until = ?, updated_at = ? WHERE consumer = ?', [leaseUntil, nowIso, body.consumer])
    return json(200, { ok: true, lease: { consumer: row.consumer, lastEventSeq: row.last_event_seq, leasedUntil: leaseUntil } })
  }

  async function handleCursor(db, body, nowIso) {
    if (!isNonEmptyString(body?.consumer) || !Number.isInteger(body?.lastEventSeq) || body.lastEventSeq < 0) {
      return json(400, { ok: false, error: 'invalid_cursor', required: ['consumer', 'lastEventSeq'] })
    }
    const changed = await db.run(
      'UPDATE board_automation_cursor SET last_event_seq = ?, updated_at = ? WHERE consumer = ? AND leased_until IS NOT NULL',
      [body.lastEventSeq, nowIso, body.consumer],
    )
    if (changed.changes !== 1) return json(409, { ok: false, error: 'lease_required' })
    const row = await db.first('SELECT * FROM board_automation_cursor WHERE consumer = ?', [body.consumer])
    return json(200, { ok: true, cursor: { consumer: row.consumer, lastEventSeq: row.last_event_seq, leasedUntil: row.leased_until } })
  }

  const ROUTING_RISK_KEYS = ['irreversible', 'destructive', 'sensitive']

  /**
   * The route descriptor a request carries about itself, or null when it says nothing. A request
   * that names no operation cannot be routed, so it stays queued for the owner exactly as before.
   */
  function routingDescriptor(body) {
    const operation = typeof body?.operation === 'string' ? body.operation.trim() : ''
    if (!operation) return null
    const risk = {}
    for (const key of ROUTING_RISK_KEYS) {
      if (body?.risk && body.risk[key] === true) risk[key] = true
    }
    return {
      operation,
      provider: typeof body?.provider === 'string' && body.provider.trim() ? body.provider.trim() : 'unknown',
      risk,
      scopeClasses: Array.isArray(body?.scopeClasses)
        ? body.scopeClasses.filter((entry) => typeof entry === 'string')
        : [],
    }
  }

  async function handleApprovalRequest(db, body, nowIso) {
    const required = ['id', 'requestId', 'scope', 'subjectDigest', 'requestedBy', 'requiredOutcome']
    if (!required.every((key) => key === 'subjectDigest' ? isHex64(body?.subjectDigest) : isNonEmptyString(body?.[key]))) {
      return json(400, { ok: false, error: 'invalid_approval_request', required })
    }
    if (!APPROVAL_SCOPES.includes(body.scope)) return json(400, { ok: false, error: 'invalid_scope' })
    if (!APPROVAL_OUTCOMES.includes(body.requiredOutcome)) return json(400, { ok: false, error: 'invalid_outcome' })
    const insert = {
      sql: `INSERT INTO approval_request (id, request_id, task_id, gate_result_id, scope, subject_digest, requested_by, required_outcome, status, created_at, expires_at)
       VALUES (?,?,?,?,?,?,?,?, 'pending', ?, ?)`,
      params: [body.id, body.requestId, body.taskId ?? null, body.gateResultId ?? null, body.scope, body.subjectDigest,
        body.requestedBy, body.requiredOutcome, nowIso, body.expiresAt ?? null],
    }

    // When the request says what it is for, the active policy decides. An auto_approve rule
    // records the decision now, as a `policy` decision, so reversible low-risk work does not
    // wait on a person; every other route (owner, delegated_reviewer, no policy, a risk flag,
    // a privileged provider mutation) queues the request exactly as before. Failing closed is
    // the point: the only behaviour change is for work a rule explicitly covers.
    const descriptor = routingDescriptor(body)
    let auto = null
    if (descriptor) {
      const { active, watchdog } = await loadRoutingContext(db)
      const resolved = resolvePolicyRoute(active, descriptor, watchdog)
      if (resolved.ok && resolved.route === 'auto_approve') auto = resolved
    }
    if (!auto) {
      await db.run(insert.sql, insert.params)
      const row = await db.first('SELECT * FROM approval_request WHERE id = ?', [body.id])
      return json(201, { ok: true, approvalRequest: row })
    }

    const decisionId = `dec-policy-${body.id}`
    const rationale = `auto_approve rule ${auto.ruleId} (policy ${auto.policy?.version ?? 'unknown'}) decided ${descriptor.operation}`
    await db.batch([
      insert,
      {
        sql: `INSERT INTO decision (id, task_id, gate_result_id, outcome, subject_digest, decided_by, decided_by_kind, approval_ref, rationale, decided_at, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        params: [decisionId, body.taskId ?? null, body.gateResultId ?? null, 'approve', body.subjectDigest,
          `policy:${auto.ruleId}`, 'policy', body.requestId, rationale, nowIso, nowIso],
      },
      {
        sql: `UPDATE approval_request SET status = ?, decision_id = ?, decided_at = ? WHERE id = ? AND status = 'pending'`,
        params: [APPROVAL_STATUS_BY_OUTCOME.approve, decisionId, nowIso, body.id],
      },
    ])
    const row = await db.first('SELECT * FROM approval_request WHERE id = ?', [body.id])
    return json(201, {
      ok: true,
      approvalRequest: row,
      autoApproved: true,
      route: 'auto_approve',
      ruleId: auto.ruleId,
      policyVersion: auto.policy?.version ?? null,
      decisionId,
    })
  }

  async function handleApprovalDecision(db, request, body, nowIso) {
    // Owner-only path: the Host records the owner's structured decision; body identity is ignored.
    if (request.headers.get('x-owner-approval') !== 'rt/owner') {
      return json(403, { ok: false, error: 'owner_approval_required' })
    }
    if (!isNonEmptyString(body?.approvalRequestId) || !isNonEmptyString(body?.decisionId)
      || !APPROVAL_OUTCOMES.includes(body?.outcome) || !isNonEmptyString(body?.rationale)) {
      return json(400, { ok: false, error: 'invalid_decision', required: ['approvalRequestId', 'decisionId', 'outcome', 'rationale'] })
    }
    const req = await db.first('SELECT * FROM approval_request WHERE id = ?', [body.approvalRequestId])
    if (!req) return json(404, { ok: false, error: 'approval_request_not_found' })
    if (req.status !== 'pending') return json(409, { ok: false, error: 'approval_request_final', status: req.status })
    const decidedAt = isNonEmptyString(body.decidedAt) ? body.decidedAt : nowIso
    const status = APPROVAL_STATUS_BY_OUTCOME[body.outcome]
    await db.batch([
      {
        sql: `INSERT INTO decision (id, task_id, gate_result_id, outcome, subject_digest, decided_by, decided_by_kind, approval_ref, rationale, decided_at, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        params: [body.decisionId, req.task_id, req.gate_result_id, body.outcome, req.subject_digest,
          'rt/owner', 'human', req.request_id, body.rationale, decidedAt, nowIso],
      },
      {
        sql: `UPDATE approval_request SET status = ?, decision_id = ?, decided_at = ? WHERE id = ? AND status = 'pending'`,
        params: [status, body.decisionId, decidedAt, req.id],
      },
    ])
    // An approved E2 policy request auto-activates its draft in SQL (trigger
    // trg_approval_routing_policy_auto_activate_retire). Drop the cached active
    // policy in this isolate so the next route resolution reads the new row.
    invalidateActivePolicy(db)
    return json(200, { ok: true, approvalRequestId: req.id, status, decisionId: body.decisionId, subjectDigest: req.subject_digest })
  }

  return async function handle(request, env) {
    try {
      const url = new URL(request.url)
      const path = url.pathname.replace(/\/+$/, '')
      if (!path.startsWith('/api/board/')) return json(404, { ok: false, error: 'not_found' })

      const hostToken = request.headers.get('x-host-token')
      if (!env?.HOST_TOKEN || hostToken !== env.HOST_TOKEN) return json(403, { ok: false, error: 'host_token_required' })
      const db = env?.BOARD_DB_ADAPTER ?? d1Adapter(env.DB)
      const nowIso = now()
      const body = ['POST', 'PUT', 'PATCH'].includes(request.method)
        ? await request.json().catch(() => ({}))
        : {}

      if (request.method === 'POST' && path === '/api/board/command') return handleCommand(db, body, nowIso)
      if (request.method === 'POST' && path === '/api/board/notification') return handleNotificationCreate(db, body, nowIso)
      if (request.method === 'POST' && path === '/api/board/notification/receipt') return handleNotificationReceipt(db, body, nowIso)
      if (request.method === 'GET' && path === '/api/board/notifications') {
        const status = url.searchParams.get('status') ?? 'pending'
        const limit = Math.min(MAX_LIMIT, Math.max(1, Number(url.searchParams.get('limit') ?? 100) || 100))
        if (!NOTIFICATION_STATUSES.includes(status)) return json(400, { ok: false, error: 'invalid_status' })
        const rows = await db.all('SELECT * FROM board_notification WHERE status = ? ORDER BY created_at, id LIMIT ?', [status, limit])
        return json(200, { ok: true, notifications: rows.map((row) => parseRow(row, ['payload_json'])) })
      }
      if (request.method === 'GET' && path === '/api/board/events') {
        const after = Number(url.searchParams.get('after') ?? 0) || 0
        const limit = Math.min(MAX_LIMIT, Math.max(1, Number(url.searchParams.get('limit') ?? 100) || 100))
        const rows = await db.all('SELECT * FROM board_event WHERE seq > ? ORDER BY seq LIMIT ?', [after, limit])
        return json(200, { ok: true, events: rows })
      }
      if (request.method === 'POST' && path === '/api/board/lease') return handleLease(db, body, nowIso)
      if (request.method === 'POST' && path === '/api/board/cursor') return handleCursor(db, body, nowIso)
      if (request.method === 'POST' && path === '/api/board/approval-request') return handleApprovalRequest(db, body, nowIso)
      if (request.method === 'POST' && path === '/api/board/approval-decision') return handleApprovalDecision(db, request, body, nowIso)
      if (request.method === 'GET' && path === '/api/board/approval-requests') {
        const status = url.searchParams.get('status') ?? 'pending'
        const valid = ['pending', 'approved', 'returned', 'denied', 'escalated', 'blocked', 'expired', 'all']
        if (!valid.includes(status)) return json(400, { ok: false, error: 'invalid_status' })
        const limit = Math.min(MAX_LIMIT, Math.max(1, Number(url.searchParams.get('limit') ?? 100) || 100))
        const afterId = url.searchParams.get('afterId')
        // Keyset pagination by id; callers page through until a short page. Never rely on a truncated page.
        const rows = status === 'all'
          ? await db.all('SELECT * FROM approval_request WHERE (? IS NULL OR id > ?) ORDER BY id LIMIT ?', [afterId, afterId, limit])
          : await db.all('SELECT * FROM approval_request WHERE status = ? AND (? IS NULL OR id > ?) ORDER BY id LIMIT ?', [status, afterId, afterId, limit])
        return json(200, { ok: true, approvalRequests: rows, nextAfterId: rows.length === limit ? rows[rows.length - 1].id : null })
      }
      if (request.method === 'GET' && path === '/api/board/tasks') {
        const projectId = url.searchParams.get('projectId')
        const status = url.searchParams.get('status')
        const limit = Math.min(MAX_LIMIT, Math.max(1, Number(url.searchParams.get('limit') ?? 200) || 200))
        const afterId = url.searchParams.get('afterId')
        // Additive: created_at + role are always present; timeline/acceptance columns are
        // included only when migration 0033 is applied so older DBs/tests keep working.
        const structured = await hasStructuredTaskSchema(db)
        const columns = structured
          ? 'id, project_id, goal_id, stage_id, title, role, status, owner_session, revision, created_at, updated_at, submitted_at, done_at, brief, goal_text, due_at, started_at, acceptance_json, knowledge_refs_json'
          : 'id, project_id, goal_id, stage_id, title, role, status, owner_session, revision, created_at, updated_at, submitted_at, done_at, brief, goal_text'
        // Pick only the predicates the request actually supplies. The old
        // `(? IS NULL OR col = ?)` guards made SQLite treat every call as an
        // unfiltered scan; concrete clauses let it use idx_task_project_id
        // (project_id, id) and stop at LIMIT. Absent params are null from
        // searchParams; an explicit empty value keeps filtering as before.
        const where = []
        const params = []
        if (projectId !== null) { where.push('project_id = ?'); params.push(projectId) }
        if (status !== null) { where.push('status = ?'); params.push(status) }
        if (afterId !== null) { where.push('id > ?'); params.push(afterId) }
        const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
        const rows = await db.all(
          `SELECT ${columns}
           FROM task ${clause}
           ORDER BY id LIMIT ?`,
          [...params, limit],
        )
        return json(200, { ok: true, tasks: rows, nextAfterId: rows.length === limit ? rows[rows.length - 1].id : null })
      }
      if (request.method === 'GET' && path === '/api/board/projects') {
        // Read contract for the DB-backed board projection (P4 UI / P3 seed removal).
        // Task and goal counts are grouped per project, keyed by status.
        const projects = await db.all(
          'SELECT id, name, slug, description, owner, status, revision, created_at, updated_at FROM project ORDER BY name, id LIMIT 500',
        )
        const taskRows = await db.all('SELECT project_id, status, COUNT(*) AS n FROM task GROUP BY project_id, status')
        const goalRows = await db.all('SELECT project_id, status, COUNT(*) AS n FROM goal GROUP BY project_id, status')
        const taskCounts = new Map()
        for (const row of taskRows) {
          if (!taskCounts.has(row.project_id)) taskCounts.set(row.project_id, {})
          taskCounts.get(row.project_id)[row.status] = Number(row.n)
        }
        const goalCounts = new Map()
        for (const row of goalRows) {
          if (!goalCounts.has(row.project_id)) goalCounts.set(row.project_id, {})
          goalCounts.get(row.project_id)[row.status] = Number(row.n)
        }
        return json(200, {
          ok: true,
          projects: projects.map((project) => ({
            ...project,
            taskCounts: taskCounts.get(project.id) ?? {},
            goalCounts: goalCounts.get(project.id) ?? {},
          })),
        })
      }
      if (request.method === 'GET' && path === '/api/board/bindings') {
        const taskId = url.searchParams.get('taskId')
        if (!isNonEmptyString(taskId)) return json(400, { ok: false, error: 'taskId_required' })
        const rows = await db.all("SELECT * FROM session_binding WHERE task_id = ? AND status = 'active' ORDER BY bound_at, id", [taskId])
        return json(200, { ok: true, bindings: rows })
      }
      if (request.method === 'GET' && path === '/api/board/config') return json(200, { ok: true, config: await allConfig(db) })
      if (request.method === 'PUT' && path === '/api/board/config') {
        if (!isNonEmptyString(body?.key) || body?.value === undefined) return json(400, { ok: false, error: 'invalid_config', required: ['key', 'value'] })
        await db.run(
          `INSERT INTO board_automation_config (key, value_json, updated_at) VALUES (?,?,?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
          [body.key, JSON.stringify(body.value), nowIso],
        )
        // Invalidate both the per-key and all-config entries in this isolate.
        configCacheFor(db).clear()
        return json(200, { ok: true, key: body.key, value: body.value })
      }
      return json(404, { ok: false, error: 'not_found' })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return json(500, { ok: false, error: 'internal_error', message })
    }
  }
}
