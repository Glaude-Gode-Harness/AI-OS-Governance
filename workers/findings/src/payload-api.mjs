/**
 * Project Payload (migration 0039) — the structured Lap 0 record in the governance DB.
 *
 * Mounted in src/index.mjs after the outer `/api/` bearer gate. Reads (GET) need the
 * bearer token only; POST payload writes and the health-check are agent-callable (the
 * outer gate authenticates the caller) — the MCP tools are the primary surface.
 *
 * Routes (JSON; camelCase; UTC ISO instants):
 *   GET  /api/payload?task_id=&goal_id=&status=&health=&limit=&offset=   list
 *   GET  /api/payload/:id                                                one payload
 *   POST /api/payload                                                    create (no id) / update (id + expectedRevision CAS)
 *   POST /api/payload/:id/healthcheck                                    run the health-check process
 *
 * MCP tools: payload_get, payload_list, payload_post, payload_missing, payload_healthcheck.
 *
 * payload_json is the phase map:
 *   "0" resources · "1" concern_class/concern_ids · "2" time_budget_minutes/workspace/repo/db/
 *   critical_rules/fallback · "3" quality/efficiency/accuracy/alignment · "4" goal ·
 *   "5" research_brief/knowledge_targets/cartography_report · "6" docs/definitions ·
 *   "7" start_here/steps/gates (+ optional runbook_id).
 *
 * Health-check failures are reported to the Watchdog (sender_kind='external',
 * recipient_kind='watchdog') and to the owning agent (sender_kind='watchdog',
 * recipient_kind='agent') via watchdog_relay_messages — no agent needed to run it.
 */
import { d1Adapter } from './board-api.mjs'

const CORE_PHASES = Object.freeze(['0', '2', '3', '4', '5', '6', '7'])
const REQUIRED_FIELDS = Object.freeze({
  '0': ['resources'],
  '2': ['time_budget_minutes', 'workspace', 'repo', 'db', 'critical_rules', 'fallback'],
  '3': ['quality', 'efficiency', 'accuracy', 'alignment'],
  '4': ['goal'],
  '5': ['research_brief', 'knowledge_targets', 'cartography_report'],
  '6': ['docs', 'definitions'],
  '7': ['start_here', 'steps', 'gates'],
})
const DEPARTMENTS = Object.freeze(['governance', 'harness', 'ai-os', 'apps', 'memory'])
const LEVELS = Object.freeze(['line', 'small-fix', 'feature', 'build'])
const STATUSES = Object.freeze(['draft', 'posted', 'valid', 'invalid', 'blocked', 'superseded'])
const HEALTHS = Object.freeze(['unknown', 'healthy', 'failed'])
const MAX_BUDGET_MINUTES = 480
const MAX_LIMIT = 200
const DEFAULT_LIMIT = 50

const json = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8' },
})
const fail = (status, error, extra = {}) => json(status, { ok: false, error, ...extra })

const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function isEmpty(value) {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return value.trim().length === 0
  if (Array.isArray(value)) return value.length === 0
  if (isObj(value)) return Object.keys(value).length === 0
  return false
}

/** List missing required phases/fields as "phase:N" or "N.field". */
function missingOf(payload) {
  const out = []
  if (!isObj(payload)) return ['payload']
  for (const phase of CORE_PHASES) {
    if (!isObj(payload[phase])) {
      out.push(`phase:${phase}`)
      for (const field of REQUIRED_FIELDS[phase]) out.push(`${phase}.${field}`)
      continue
    }
    for (const field of REQUIRED_FIELDS[phase]) {
      if (isEmpty(payload[phase][field])) out.push(`${phase}.${field}`)
    }
  }
  return out
}

function parseJson(text, fallback) {
  try { return JSON.parse(text) } catch { return fallback }
}

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`
}

function rowToPayload(row) {
  if (!row) return null
  const payload = parseJson(row.payload_json || '{}', {})
  const healthChecks = parseJson(row.health_checks_json || '[]', [])
  return {
    id: row.id,
    projectId: row.project_id,
    goalId: row.goal_id ?? null,
    taskId: row.task_id ?? null,
    title: row.title ?? null,
    department: row.department,
    level: row.level,
    concernClass: row.concern_class ?? null,
    ownerSession: row.owner_session ?? null,
    payload,
    missing: missingOf(payload),
    status: row.status,
    health: row.health,
    healthCheckedAt: row.health_checked_at ?? null,
    healthChecks,
    revision: Number(row.revision),
    createdBy: row.created_by ?? null,
    updatedBy: row.updated_by ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mergePayload(current, incoming) {
  const base = isObj(current) ? current : {}
  const next = { ...base }
  for (const [phase, value] of Object.entries(incoming)) {
    if (isObj(value) && isObj(next[phase])) next[phase] = { ...next[phase], ...value }
    else next[phase] = value
  }
  return next
}

async function insertEvent(db, payloadId, revision, action, actor, at, detail) {
  await db.run(
    `INSERT INTO project_payload_event (id, payload_id, revision, action, actor, at, detail) VALUES (?,?,?,?,?,?,?)`,
    [newId('pev'), payloadId, revision, action, actor ?? null, at, JSON.stringify(detail ?? {})],
  )
}

function validateBody(body) {
  const errors = []
  if (!isObj(body)) return ['body must be an object']
  if (body.department !== undefined && !DEPARTMENTS.includes(body.department)) errors.push(`department must be one of ${DEPARTMENTS.join('|')}`)
  if (body.level !== undefined && !LEVELS.includes(body.level)) errors.push(`level must be one of ${LEVELS.join('|')}`)
  if (body.payload !== undefined && !isObj(body.payload)) errors.push('payload must be an object (the phase map)')
  if (body.status !== undefined && !STATUSES.includes(body.status)) errors.push(`status must be one of ${STATUSES.join('|')}`)
  if (body.expectedRevision !== undefined && (!Number.isInteger(body.expectedRevision) || body.expectedRevision < 1)) errors.push('expectedRevision must be an integer >= 1')
  return errors
}

async function performCreate(db, body, actor) {
  const errors = validateBody(body)
  if (errors.length) return { status: 400, body: { ok: false, error: 'validation_failed', errors } }
  if (!body.task_id && !body.goal_id) {
    return { status: 400, body: { ok: false, error: 'validation_failed', errors: ['task_id or goal_id is required'] } }
  }
  const at = new Date().toISOString()
  const payload = isObj(body.payload) ? body.payload : {}
  const id = newId('ply')
  const missing = missingOf(payload)
  const status = body.status ?? (missing.length === 0 ? 'posted' : 'draft')
  try {
    await db.run(
      `INSERT INTO project_payload
        (id, project_id, goal_id, task_id, title, department, level, concern_class, owner_session,
         payload_json, status, health, health_checks_json, revision, created_by, updated_by, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, body.project_id ?? 'proj-race-team', body.goal_id ?? null, body.task_id ?? null, body.title ?? null,
        body.department ?? 'governance', body.level ?? 'feature', body.concern_class ?? null, body.owner_session ?? null,
        JSON.stringify(payload), status, 'unknown', '[]', 1, actor ?? null, actor ?? null, at, at],
    )
  } catch (error) {
    const message = String(error?.message ?? '')
    if (message.includes('project_payload')) return { status: 409, body: { ok: false, error: 'payload_conflict' } }
    throw error
  }
  await insertEvent(db, id, 1, 'created', actor, at, { status, missing })
  const created = await db.first('SELECT * FROM project_payload WHERE id = ?', [id])
  return { status: 201, body: { ok: true, payload: rowToPayload(created) } }
}

async function performUpdate(db, body, actor) {
  const errors = validateBody(body)
  if (errors.length) return { status: 400, body: { ok: false, error: 'validation_failed', errors } }
  const existing = await db.first('SELECT * FROM project_payload WHERE id = ?', [body.id])
  if (!existing) return { status: 404, body: { ok: false, error: 'not_found' } }
  if (body.expectedRevision !== undefined && Number(body.expectedRevision) !== Number(existing.revision)) {
    return { status: 409, body: { ok: false, error: 'cas_conflict' } }
  }
  const at = new Date().toISOString()
  const current = parseJson(existing.payload_json || '{}', {})
  const payload = body.payload !== undefined ? mergePayload(current, isObj(body.payload) ? body.payload : {}) : current
  const missing = missingOf(payload)
  const status = body.status ?? (missing.length === 0 ? 'posted' : existing.status === 'superseded' ? 'superseded' : 'draft')
  const nextRevision = Number(existing.revision) + 1
  const updated = await db.run(
    `UPDATE project_payload SET title = ?, department = ?, level = ?, concern_class = ?, owner_session = ?,
       goal_id = ?, task_id = ?, payload_json = ?, status = ?, updated_by = ?, updated_at = ?, revision = ?
     WHERE id = ? AND revision = ?`,
    [body.title ?? existing.title, body.department ?? existing.department, body.level ?? existing.level,
      body.concern_class ?? existing.concern_class, body.owner_session ?? existing.owner_session,
      body.goal_id ?? existing.goal_id, body.task_id ?? existing.task_id, JSON.stringify(payload), status,
      actor ?? null, at, nextRevision, body.id, Number(existing.revision)],
  )
  if (!updated.changes) return { status: 409, body: { ok: false, error: 'cas_conflict' } }
  await insertEvent(db, body.id, nextRevision, 'updated', actor, at, { status, missing })
  const row = await db.first('SELECT * FROM project_payload WHERE id = ?', [body.id])
  return { status: 200, body: { ok: true, payload: rowToPayload(row) } }
}

async function performGet(db, { id, task_id } = {}) {
  if (id) {
    const row = await db.first('SELECT * FROM project_payload WHERE id = ?', [id])
    if (!row) return { status: 404, body: { ok: false, error: 'not_found' } }
    return { status: 200, body: { ok: true, payload: rowToPayload(row) } }
  }
  if (task_id) {
    const row = await db.first(
      `SELECT * FROM project_payload WHERE task_id = ? ORDER BY updated_at DESC, revision DESC LIMIT 1`, [task_id],
    )
    if (!row) return { status: 404, body: { ok: false, error: 'not_found' } }
    return { status: 200, body: { ok: true, payload: rowToPayload(row) } }
  }
  return { status: 400, body: { ok: false, error: 'validation_failed', errors: ['id or task_id is required'] } }
}

async function performList(db, args = {}) {
  const limit = Math.min(MAX_LIMIT, Math.max(1, Number(args.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT))
  const offset = Math.max(0, Number(args.offset ?? 0) || 0)
  const where = []
  const params = []
  for (const [key, col] of [['task_id', 'task_id'], ['goal_id', 'goal_id'], ['status', 'status'], ['health', 'health'], ['department', 'department']]) {
    const value = args[key]
    if (value !== undefined && value !== null && value !== '') { where.push(`${col} = ?`); params.push(String(value)) }
  }
  const rows = await db.all(
    `SELECT * FROM project_payload ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  )
  return { status: 200, body: { ok: true, payloads: rows.map(rowToPayload), count: rows.length, limit, offset } }
}

async function performHealthcheck(db, id, actor) {
  const row = await db.first('SELECT * FROM project_payload WHERE id = ?', [id])
  if (!row) return { status: 404, body: { ok: false, error: 'not_found' } }
  const at = new Date().toISOString()
  const payload = parseJson(row.payload_json || '{}', {})
  const checks = []
  const add = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail })

  add('payload_object', isObj(payload), isObj(payload) ? null : 'payload_json is not an object')
  const missing = missingOf(payload)
  add('required_fields', missing.length === 0, missing)

  const budget = payload['2']?.time_budget_minutes
  const budgetOk = typeof budget === 'number' && Number.isFinite(budget) && budget > 0 && budget <= MAX_BUDGET_MINUTES
  add('time_budget', budgetOk, budgetOk ? budget : `time_budget_minutes must be a number 1..${MAX_BUDGET_MINUTES}`)

  if (row.task_id) {
    const task = await db.first('SELECT id, owner_session FROM task WHERE id = ?', [row.task_id])
    add('task_exists', Boolean(task), task ? task.id : `task ${row.task_id} not found`)
    const owner = row.owner_session || task?.owner_session || null
    add('owner_session', Boolean(owner), owner ?? 'no owner_session on the payload or the task')
  } else {
    add('task_link', Boolean(row.goal_id), 'payload has neither task_id nor goal_id')
  }

  const runbookId = payload['7']?.runbook_id
  if (runbookId) {
    const rb = await db.first('SELECT id FROM runbooks WHERE id = ?', [runbookId])
    add('runbook_exists', Boolean(rb), rb ? runbookId : `runbook ${runbookId} not found`)
  }

  const concernIds = Array.isArray(payload['1']?.concern_ids) ? payload['1'].concern_ids : []
  if (concernIds.length) {
    const placeholders = concernIds.map(() => '?').join(',')
    const rows = await db.all(`SELECT id, status FROM governance_concerns WHERE id IN (${placeholders})`, concernIds)
    const active = new Set(rows.filter((r) => r.status === 'active').map((r) => r.id))
    const missingConcerns = concernIds.filter((cid) => !active.has(cid))
    add('concerns_active', missingConcerns.length === 0, missingConcerns)
  }

  const failed = checks.filter((c) => !c.ok)
  const health = failed.length ? 'failed' : 'healthy'
  await db.run(
    `UPDATE project_payload SET health = ?, health_checked_at = ?, health_checks_json = ?, updated_at = ? WHERE id = ?`,
    [health, at, JSON.stringify(checks), at, row.id],
  )
  await insertEvent(db, row.id, Number(row.revision), 'healthcheck', actor, at, { health, failed: failed.map((f) => f.name) })

  if (health === 'failed') {
    const summary = failed.map((f) => `${f.name}: ${typeof f.detail === 'string' ? f.detail : JSON.stringify(f.detail)}`).join('; ')
    await db.run(
      `INSERT INTO watchdog_relay_messages
        (id, thread_id, sender_kind, recipient_kind, subject, body, source, status, review_status, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [newId('rel'), row.id, 'external', 'watchdog', `Payload healthcheck failed — ${row.id}`,
        JSON.stringify({ payloadId: row.id, taskId: row.task_id ?? null, goalId: row.goal_id ?? null, failed: failed.map((f) => ({ name: f.name, detail: f.detail })), missing }),
        'system', 'queued', 'not_required', at],
    )
    let owner = row.owner_session || null
    if (!owner && row.task_id) {
      const task = await db.first('SELECT owner_session FROM task WHERE id = ?', [row.task_id])
      owner = task?.owner_session ?? null
    }
    if (owner) {
      await db.run(
        `INSERT INTO watchdog_relay_messages
          (id, thread_id, sender_kind, recipient_kind, recipient_agent_id, subject, body, source, status, review_status, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [newId('rel'), row.id, 'watchdog', 'agent', owner, `Fix payload ${row.id}`,
          `Payload healthcheck failed. Fix and re-check: ${summary}. Missing: ${missing.join(', ') || '(none)'}`,
          'system', 'queued', 'not_required', at],
      )
    }
  }
  return { status: 200, body: { ok: true, payloadId: row.id, health, checks, failed: failed.map((f) => f.name), missing } }
}

/** HTTP handler for /api/payload/* (mounted after the outer bearer gate). */
export function createPayloadApi() {
  return async function handle(request, env) {
    try {
      const url = new URL(request.url)
      const path = url.pathname.replace(/\/+$/, '') || '/'
      if (!path.startsWith('/api/payload')) return fail(404, 'not_found')
      const db = env.PAYLOAD_DB_ADAPTER ?? d1Adapter(env.DB)
      const actor = request.headers.get('x-actor') ?? 'agent'

      if (request.method === 'GET' && path === '/api/payload') {
        const result = await performList(db, {
          task_id: url.searchParams.get('task_id'), goal_id: url.searchParams.get('goal_id'),
          status: url.searchParams.get('status'), health: url.searchParams.get('health'),
          department: url.searchParams.get('department'),
          limit: url.searchParams.get('limit'), offset: url.searchParams.get('offset'),
        })
        return json(result.status, result.body)
      }

      if (request.method === 'GET' && path.startsWith('/api/payload/')) {
        const id = decodeURIComponent(path.slice('/api/payload/'.length))
        const result = await performGet(db, { id })
        return json(result.status, result.body)
      }

      if (request.method === 'POST' && path === '/api/payload') {
        const body = await request.json().catch(() => null)
        const result = body && body.id ? await performUpdate(db, body, actor) : await performCreate(db, body, actor)
        return json(result.status, result.body)
      }

      const hc = path.match(/^\/api\/payload\/([^/]+)\/healthcheck$/)
      if (request.method === 'POST' && hc) {
        const result = await performHealthcheck(db, decodeURIComponent(hc[1]), actor)
        return json(result.status, result.body)
      }

      return fail(404, 'not_found')
    } catch (error) {
      return json(500, { ok: false, error: 'internal_error', message: error instanceof Error ? error.message : String(error) })
    }
  }
}

export const PAYLOAD_TOOLS = [
  {
    name: 'payload_get',
    description: 'Read the Project Payload (the structured Lap 0 record): call by id or task_id. Returns the payload (the 7-phase map), the missing required fields, health state + last health checks, revision and links. Read-first: use it to review the data before posting.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Payload id (ply_...).' },
        task_id: { type: 'string', description: 'Board task id (e.g. T-752) — resolves the latest payload for the task.' },
      },
    },
  },
  {
    name: 'payload_list',
    description: 'List Project Payloads with optional filters (task_id, goal_id, status, health, department), limit (default 50, max 200) and offset.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' }, goal_id: { type: 'string' },
        status: { type: 'string', enum: [...STATUSES] },
        health: { type: 'string', enum: [...HEALTHS] },
        department: { type: 'string', enum: [...DEPARTMENTS] },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT },
        offset: { type: 'integer', minimum: 0 },
      },
    },
  },
  {
    name: 'payload_post',
    description: 'Create a Project Payload (task_id or goal_id required, payload = the phase map) or update one (id + expectedRevision CAS). Posting payload fields merges per phase. Missing required fields stay listed. Returns the row with missing[] and the new revision.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Existing payload id to update (omit to create).' },
        task_id: { type: 'string' }, goal_id: { type: 'string' },
        title: { type: 'string' },
        department: { type: 'string', enum: [...DEPARTMENTS] },
        level: { type: 'string', enum: [...LEVELS] },
        concern_class: { type: 'string' },
        owner_session: { type: 'string' },
        payload: { type: 'object', description: 'Phase map: {"0":{resources},"2":{time_budget_minutes,workspace,repo,db,critical_rules,fallback},"3":{quality,efficiency,accuracy,alignment},"4":{goal},"5":{research_brief,knowledge_targets,cartography_report},"6":{docs,definitions},"7":{start_here,steps,gates}}' },
        status: { type: 'string', enum: [...STATUSES] },
        expectedRevision: { type: 'integer', minimum: 1 },
      },
    },
  },
  {
    name: 'payload_missing',
    description: 'View what is missing or null in a Project Payload: returns the missing phase/field paths (e.g. "phase:2", "2.time_budget_minutes") and the payload health.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string', description: 'Payload id (ply_...).' } },
    },
  },
  {
    name: 'payload_healthcheck',
    description: 'Run the health-check process on a Project Payload (no agent needed): verifies required phases/fields, time budget, task link, owner_session, optional runbook and concern ids. Writes health + checks; on failure reports to the Watchdog and messages the owning agent via the relay. Returns { health, checks, failed, missing }.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string', description: 'Payload id (ply_...).' } },
    },
  },
]

export async function handlePayloadTool(env, name, args = {}, { db } = {}) {
  const adapter = db ?? d1Adapter(env.FINDINGS_DB)

  if (name === 'payload_get') {
    const result = await performGet(adapter, { id: args.id, task_id: args.task_id })
    return { ok: result.body.ok, status: result.status, ...result.body }
  }

  if (name === 'payload_list') {
    const result = await performList(adapter, args)
    return { ok: result.body.ok, status: result.status, ...result.body }
  }

  if (name === 'payload_post') {
    const result = args.id ? await performUpdate(adapter, args, 'mcp') : await performCreate(adapter, args, 'mcp')
    return { ok: result.body.ok, status: result.status, ...result.body }
  }

  if (name === 'payload_missing') {
    const result = await performGet(adapter, { id: args.id })
    if (!result.body.ok) return { ok: false, status: result.status, ...result.body }
    const payload = result.body.payload
    return { ok: true, status: 200, id: payload.id, taskId: payload.taskId, missing: payload.missing, health: payload.health }
  }

  if (name === 'payload_healthcheck') {
    const result = await performHealthcheck(adapter, args.id, 'mcp')
    return { ok: result.body.ok, status: result.status, ...result.body }
  }

  return { ok: false, status: 404, error: 'unknown_tool', errors: [`unknown tool ${name}`] }
}
