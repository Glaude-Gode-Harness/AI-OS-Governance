/**
 * PM control-plane API (migration 0033) — Worker fetch handler for `/api/pm/*`.
 *
 * Mounted in src/index.mjs before `/api/board/*`; the Worker bearer gate
 * (Authorization: Bearer FINDINGS_TOKEN) runs first in index.mjs, then this handler
 * enforces `x-host-token` on every route. `POST /api/pm/focus` and `POST /api/pm/velocity`
 * additionally require `x-owner-approval: rt/owner` (the owner settings gate).
 *
 * D1 access uses the same adapter contract as board-api (`env.DB` = FINDINGS_DB).
 * BI knowledge is read-only from `env.BI_DB`; when that binding is absent or a BI read
 * fails, knowledge responses explicitly report `available: false` + `error` and
 * `/api/pm/knowledge-link` fails closed with 503 `bi_unavailable` (never a dangling link).
 *
 * Routes (all JSON; camelCase; UTC ISO timestamps; JSON columns parsed to arrays/objects):
 *   GET  /api/pm/bootstrap?projectId=            active project, projects (pilot+legacy), focus,
 *                                                watch posture, automation, roles, planning assignments
 *   GET  /api/pm/dashboard?projectId=&windowSeconds=
 *                                                project, focus, goals, tasks, team, velocity
 *                                                (setting + time-weighted observed), approvals,
 *                                                claims (+evidence), knowledge (BI links/nodes),
 *                                                rewards ledger, automation, watch, timeline, roles,
 *                                                planning assignments
 *   GET  /api/pm/usage?projectId=&window=        token usage + cost totals/breakdowns/recent
 *                                                (usage_event, window 60..7776000, default 30 days,
 *                                                bounded above at asOf)
 *   POST /api/pm/usage/record                    host-only: record 1..64 token usage events for an
 *                                                existing project (idempotent by id, 160 KiB body cap)
 *   POST /api/pm/focus                           OWNER: upsert project focus
 *   POST /api/pm/velocity                        OWNER: upsert velocity setting
 *   POST /api/pm/velocity/sample                 host-only: append observed seat sample (deduped)
 *   POST /api/pm/goal                            create or update a structured goal (id optional G-<next>)
 *   POST /api/pm/task                            create structured task + optional auto-assign (create only)
 *   POST /api/pm/task/assign                     reassign an existing task with CAS revision + board event
 *   POST /api/pm/evidence                        append evidence for a task/goal (so done is legitimately reachable)
 *   POST /api/pm/claim                           create one atomic claim (+ optional evidence refs)
 *   POST /api/pm/claim/evidence                  append one evidence ref to an existing claim
 *   POST /api/pm/knowledge-link                  link a governance entity to an existing BI node
 *   GET  /api/pm/knowledge?projectId=&q=&limit=  linked nodes + optional BI node/claim search
 *   GET  /api/pm/agents?projectId=               seats, velocity maxAgents, automation status
 *   POST /api/pm/agent/register                  register/update a seat (session -> role/project)
 *   POST /api/pm/agent/command                   enqueue pause/wake; sets control_state immediately
 *   GET  /api/pm/agent/commands?status=&projectId=&limit=
 *                                                pending/completed/failed commands for the Host
 *   POST /api/pm/agent/command/receipt           final receipt for a pending command
 *   POST /api/pm/agent/sync                      Host observations + optional telemetry sample
 *   POST /api/pm/command                         structured wrapper around /api/board/command
 *   POST /api/pm/intake                         chat work request -> PM goal + structured task + runbook assignment
 *                                                (idempotent on idempotencyKey; default runbook rb/delivery-lap)
 *   POST /api/pm/chat-update                    record chat status/question/result on a task + runbook artifact,
 *                                                optional board transition (done requires ownerAccepted + evidence)
 *   GET  /api/pm/task-detail?taskId=             task + goal + runbook assignments + artifacts + evidence + events
 *   POST /api/pm/relay/send                      HOST-ONLY Watchdog relay send (T-694): watchdog-sourced row to an
 *   GET  /api/pm/relay/inbox?limit=              HOST-ONLY: messages addressed to the watchdog awaiting review
 *   GET  /api/pm/relay/thread?id=|threadId=      HOST-ONLY: one relay conversation, its messages and events
 *   POST /api/pm/relay/review                    HOST-ONLY: clear/flag/block a message, optionally answering it
 *                                                in the same thread (a queued watchdog row for the agent)
 *   POST /api/pm/relay/ack                       HOST-ONLY: an agent mailbox acknowledges delivered/read
 *   POST /api/pm/task-binding               Host-only: bind one task to a repo/branch/commit (worktree authoritative; otherwise remote commit check)
 *   POST /api/pm/task-binding/rebind        Host-only: advance the binding to a new worktree/branch/commit (revision + 1)
 *   POST /api/pm/task-binding/release       Host-only: release the binding (released_at, revision + 1)
 *                                                agent id (idempotent by correlationId; sender is never client-supplied)
 *   Internal only (never mounted externally): GET /api/board/events is bridged to board-api
 *                                                for the read-only MCP tool `project_activity_list`.
 * * Write routes validate a strict field allowlist (unknown fields, oversized prose-only
 * payloads, wrong types and non-ISO timestamps are rejected with 400 validation_failed);
 * no route writes freeform prose into a board record.
 */

import { d1Adapter } from './board-api.mjs'
import { createAssignment, submitArtifact } from './planning.mjs'
import { cachedMemorySettingsRow } from './hot-read-cache.mjs'

/**
 * One request's DB view: inherits the adapter (and its D1 `cacheKey` for the
 * per-isolate caches) and carries a request-scoped memo that disappears with
 * the request. The PM hot path issues several reads of the same agent_session
 * row in one request (task/assign/register/command/sync/intake); the memo lets
 * the handler read the session once and reuse it for the rest of the request.
 */
function requestScopedDb(base) {
  const scoped = Object.create(base)
  scoped.memo = new Map()
  return scoped
}

export const PM_STAGES = Object.freeze(['pre_research', 'research', 'pre_planning', 'planning', 'review', 'pre_coding', 'coding', 'publishing'])

/** Legacy seven-stage PM values, normalised onto the governance lifecycle. */
export const LEGACY_PM_STAGE_MAP = Object.freeze({
  idea: 'pre_research',
  research: 'research',
  plan: 'planning',
  build: 'coding',
  review: 'review',
  publish: 'publishing',
  operate: 'publishing',
})

export function normalizePmStage(stage) {
  if (typeof stage !== 'string') return stage
  const trimmed = stage.trim()
  return LEGACY_PM_STAGE_MAP[trimmed] ?? trimmed
}
export const PM_CLAIM_TYPES = Object.freeze(['objective', 'acceptance', 'finding', 'requirement', 'constraint', 'decision'])
export const PM_CLAIM_STATUSES = Object.freeze(['proposed', 'supported', 'verified', 'contradicted', 'retired'])
export const PM_CONFIDENCES = Object.freeze(['low', 'medium', 'high', 'unknown'])
export const PM_KNOWLEDGE_RELATIONS = Object.freeze(['supports', 'defines', 'targets', 'publishes', 'derived-from'])
export const PM_LINK_ENTITY_TYPES = Object.freeze(['project', 'goal', 'task', 'claim', 'deliverable'])
export const PM_OBSERVED_STATUSES = Object.freeze(['running', 'idle', 'offline', 'unknown'])
export const PM_CONTROL_STATES = Object.freeze(['active', 'paused'])
export const PM_COMMAND_TYPES = Object.freeze(['pause', 'wake'])
export const PM_COMMAND_STATUSES = Object.freeze(['pending', 'completed', 'failed'])
export const PM_EVIDENCE_VERIFICATIONS = Object.freeze(['unverified', 'verified', 'failed'])
export const PM_GOAL_STATUSES = Object.freeze(['active', 'blocked', 'done', 'cancelled', 'archived'])
export const PM_TASK_STATUSES = Object.freeze(['assigned', 'in_progress', 'blocked', 'review', 'done', 'cancelled', 'archived'])
export const PM_INTAKE_RUNBOOK_ROLES = Object.freeze({ 'rt/lead': 'lead', 'rt/researcher': 'researcher' })
export const PM_INTAKE_SOURCES = Object.freeze(['chat', 'developer-lab', 'desktop-chat'])
export const PM_INTAKE_ASSIGNS = Object.freeze(['self', 'role-seat'])
export const PM_CHAT_UPDATE_STATUSES = Object.freeze(['in_progress', 'blocked', 'review', 'done', 'cancelled'])
export const PM_CHAT_UPDATE_KINDS = Object.freeze(['status', 'question', 'result'])
const DEFAULT_INTAKE_RUNBOOK_ID = 'rb/delivery-lap'

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text)
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function deriveIntakeTitle(text, max = 120) {
  return String(text).replace(/\s+/g, ' ').trim().slice(0, max).trim()
}

// Optional string fields that agents commonly fill with "", "null" or "undefined" are
// treated as absent before validation; explicit JSON null is absent too. So for intake,
// `goalId: ""` / `goalId: "null"` / `goalId: null` all mean "create a new goal".
const OPTIONAL_STRING_SENTINELS = new Set(['', 'null', 'undefined'])
function normalizeOptionalStrings(body, fields) {
  const out = { ...body }
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(out, field)) continue
    const value = out[field]
    if (value === null || value === undefined) { delete out[field]; continue }
    if (typeof value === 'string' && OPTIONAL_STRING_SENTINELS.has(value.trim().toLowerCase())) delete out[field]
  }
  return out
}

const PILOT_PROJECT_ID = 'proj-race-team'
const DEFAULT_WINDOW_SECONDS = 3600
const MIN_WINDOW_SECONDS = 60
const MAX_WINDOW_SECONDS = 86400
const USAGE_DEFAULT_WINDOW_SECONDS = 2592000
const USAGE_MIN_WINDOW_SECONDS = 60
const USAGE_MAX_WINDOW_SECONDS = 7776000
const USAGE_MAX_BATCH_EVENTS = 64
// A full 64-event batch of maximum-length fields is ~140 KiB; the shared 32 KiB
// body cap would 413 before the batch validator could accept it. Per-route only.
const USAGE_MAX_BODY_BYTES = 160 * 1024
// Real DSH session totals run into the hundreds of millions per field (one session
// reached 971,799,807 total / 955,652,096 cacheRead), and a four-way sum can exceed
// 1e9. Keep a generous per-field bound and a separate bound for the summed total.
const USAGE_MAX_TOKEN_VALUE = 1_000_000_000_000
const USAGE_MAX_TOTAL_TOKENS = 4 * USAGE_MAX_TOKEN_VALUE
const USAGE_RECENT_LIMIT = 50
const USAGE_BREAKDOWN_LIMIT = 20
const USAGE_BY_DAY_LIMIT = 92
const DEFAULT_SAMPLE_INTERVAL_SECONDS = 30
const MAX_LIMIT = 500
const MAX_BODY_BYTES = 32 * 1024
const MAX_JSON_FIELD_BYTES = 8 * 1024
const RECENT_PLANNING_MS = 7 * 24 * 60 * 60 * 1000
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
const DIGEST_PATTERN = /^[0-9a-f]{64}$/
const TIMESTAMP_ZONE = /(Z|[+-]\d{2}:\d{2})$/

const json = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8' },
})

const fail = (status, error, extra = {}) => json(status, { ok: false, error, ...extra })

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)
const nonEmpty = (value, max = 400) => typeof value === 'string' && value.trim().length > 0 && value.length <= max
const singleLine = (value, max) => nonEmpty(value, max) && !/[\r\n]/.test(value)
const multiLine = (value, max) => nonEmpty(value, max)

function parseJson(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback
  try { return JSON.parse(raw) } catch { return fallback }
}

function randomKey(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`
}

function effectiveStatus(row) {
  return row.control_state === 'paused' ? 'paused' : row.observed_status
}

/** Validate a strict allowlisted JSON object; returns unknown-field + required errors. */
function checkKeys(body, { required = [], allowed = [] } = {}) {
  const errors = []
  if (!isPlainObject(body)) return { errors: ['body must be a JSON object'] }
  for (const key of Object.keys(body)) if (!allowed.includes(key)) errors.push(`unknown field: ${key}`)
  for (const key of required) if (body[key] === undefined) errors.push(`${key} is required`)
  return { errors }
}

/** Validate an ISO-8601 timestamp with an explicit zone and normalise it to UTC ISO. */
function isoOrNull(value, field, errors) {
  if (typeof value !== 'string' || !TIMESTAMP_ZONE.test(value.trim())) {
    errors.push(`${field} must be an ISO-8601 timestamp with timezone (UTC Z)`)
    return null
  }
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) {
    errors.push(`${field} is not a valid timestamp`)
    return null
  }
  return new Date(ms).toISOString()
}

function stringArrayOrNull(value, field, errors, { maxItems = 20, maxLength = 300, single = true } = {}) {
  if (!Array.isArray(value)) {
    errors.push(`${field} must be an array of non-empty strings`)
    return null
  }
  if (value.length > maxItems) {
    errors.push(`${field} accepts at most ${maxItems} items`)
    return null
  }
  const out = []
  let ok = true
  value.forEach((item, index) => {
    const valid = single ? singleLine(item, maxLength) : multiLine(item, maxLength)
    if (!valid) {
      errors.push(`${field}[${index}] must be a non-empty ${single ? 'single-line ' : ''}string of at most ${maxLength} characters`)
      ok = false
      return
    }
    out.push(item.trim())
  })
  return ok ? out : null
}

function refsOrNull(value, field, errors, { maxItems = 30, maxLength = 200 } = {}) {
  if (value === undefined) return undefined
  return stringArrayOrNull(value, field, errors, { maxItems, maxLength, single: true })
}

// Claims are atomic statements: no headings/bullets/bold/code/links/tables.
const MARKDOWN_PATTERN = /^(#{1,6}\s|>\s|[-*+]\s|\d+\.\s)|```|`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|\[[^\]]+\]\([^)]+\)|^\|.*\|/
function looksLikeMarkdown(text) {
  return MARKDOWN_PATTERN.test(text)
}

// Structured success criteria: [{ criterion, evidenceKind }].
function criteriaOrNull(value, field, errors, { maxItems = 20 } = {}) {
  if (!Array.isArray(value)) { errors.push(`${field} must be an array of { criterion, evidenceKind } objects`); return null }
  if (value.length > maxItems) { errors.push(`${field} accepts at most ${maxItems} items`); return null }
  const out = []
  let allOk = true
  value.forEach((item, index) => {
    const prefix = `${field}[${index}]`
    let itemOk = true
    if (!isPlainObject(item)) { errors.push(`${prefix} must be an object { criterion, evidenceKind }`); allOk = false; return }
    for (const key of Object.keys(item)) if (!['criterion', 'evidenceKind'].includes(key)) { errors.push(`unknown field: ${prefix}.${key}`); itemOk = false }
    if (!singleLine(item.criterion, 300)) { errors.push(`${prefix}.criterion must be a single-line string of at most 300 characters`); itemOk = false }
    if (!singleLine(item.evidenceKind, 60)) { errors.push(`${prefix}.evidenceKind must be a single-line string of at most 60 characters`); itemOk = false }
    if (itemOk) out.push({ criterion: item.criterion.trim(), evidenceKind: item.evidenceKind.trim() })
    else allOk = false
  })
  return allOk ? out : null
}

// Structured acceptance criteria: [{ criterion, evidenceKind, verifier? }].
function acceptanceOrNull(value, field, errors, { maxItems = 20 } = {}) {
  if (!Array.isArray(value) || value.length === 0) { errors.push(`${field} must be a non-empty array of { criterion, evidenceKind, verifier? } objects`); return null }
  if (value.length > maxItems) { errors.push(`${field} accepts at most ${maxItems} items`); return null }
  const out = []
  let allOk = true
  value.forEach((item, index) => {
    const prefix = `${field}[${index}]`
    let itemOk = true
    if (!isPlainObject(item)) { errors.push(`${prefix} must be an object { criterion, evidenceKind, verifier? }`); allOk = false; return }
    for (const key of Object.keys(item)) if (!['criterion', 'evidenceKind', 'verifier'].includes(key)) { errors.push(`unknown field: ${prefix}.${key}`); itemOk = false }
    if (!singleLine(item.criterion, 300)) { errors.push(`${prefix}.criterion must be a single-line string of at most 300 characters`); itemOk = false }
    if (!singleLine(item.evidenceKind, 60)) { errors.push(`${prefix}.evidenceKind must be a single-line string of at most 60 characters`); itemOk = false }
    if (item.verifier !== undefined && item.verifier !== null && !singleLine(item.verifier, 120)) { errors.push(`${prefix}.verifier must be a single-line string of at most 120 characters`); itemOk = false }
    if (itemOk) {
      const entry = { criterion: item.criterion.trim(), evidenceKind: item.evidenceKind.trim() }
      if (typeof item.verifier === 'string' && item.verifier.trim()) entry.verifier = item.verifier.trim()
      out.push(entry)
    } else allOk = false
  })
  return allOk ? out : null
}

// SQLite/D1 unique-constraint race (used by collision-safe auto ids).
function isConstraintError(error) {
  return /UNIQUE|PRIMARY KEY/i.test(String(error?.message ?? error))
}

function limitParam(url, fallback = 100, max = MAX_LIMIT) {
  const raw = url.searchParams.get('limit')
  if (raw === null || raw === '') return { value: fallback }
  if (!/^\d+$/.test(raw)) return { error: 'limit must be an integer' }
  const n = Number(raw)
  if (n < 1 || n > max) return { error: `limit must be between 1 and ${max}` }
  return { value: n }
}

function offsetParam(url, fallback = 0) {
  const raw = url.searchParams.get('offset')
  if (raw === null || raw === '') return { value: fallback }
  if (!/^\d+$/.test(raw)) return { error: 'offset must be an integer' }
  const n = Number(raw)
  if (n < 0) return { error: 'offset must be >= 0' }
  return { value: n }
}

function windowParam(url) {
  const raw = url.searchParams.get('windowSeconds')
  if (raw === null || raw === '') return { value: DEFAULT_WINDOW_SECONDS }
  if (!/^\d+$/.test(raw)) return { error: `windowSeconds must be an integer between ${MIN_WINDOW_SECONDS} and ${MAX_WINDOW_SECONDS}` }
  const n = Number(raw)
  if (n < MIN_WINDOW_SECONDS || n > MAX_WINDOW_SECONDS) return { error: `windowSeconds must be an integer between ${MIN_WINDOW_SECONDS} and ${MAX_WINDOW_SECONDS}` }
  return { value: n }
}

async function nextId(db, table, prefix) {
  // table is always a hard-coded caller literal; ids are numeric-suffixed <prefix>-<n>.
  const rows = await db.all(`SELECT id FROM ${table} WHERE id LIKE ?`, [`${prefix}-%`])
  let max = 0
  const pattern = new RegExp(`^${prefix}-(\\d+)$`)
  for (const row of rows) {
    const match = pattern.exec(String(row.id))
    if (match) max = Math.max(max, Number(match[1]))
  }
  return `${prefix}-${max + 1}`
}

// ---------------------------------------------------------------------------
// Usage/cost telemetry (migration 0037) — pure helpers shared by the record,
// read and bootstrap handlers and exported for tests.
// ---------------------------------------------------------------------------

function usageWindowParam(url) {
  const raw = url.searchParams.get('window')
  if (raw === null || raw === '') return { value: USAGE_DEFAULT_WINDOW_SECONDS }
  if (!/^\d+$/.test(raw)) return { error: `window must be an integer between ${USAGE_MIN_WINDOW_SECONDS} and ${USAGE_MAX_WINDOW_SECONDS}` }
  const n = Number(raw)
  if (n < USAGE_MIN_WINDOW_SECONDS || n > USAGE_MAX_WINDOW_SECONDS) {
    return { error: `window must be an integer between ${USAGE_MIN_WINDOW_SECONDS} and ${USAGE_MAX_WINDOW_SECONDS}` }
  }
  return { value: n }
}

const roundUsd = (value) => Math.round(Number(value) * 1e6) / 1e6

const USAGE_PRICE_ROW_FIELDS = Object.freeze([
  'price_input_usd_per_million',
  'price_output_usd_per_million',
  'price_cache_read_usd_per_million',
  'price_cache_write_usd_per_million',
])

/**
 * True only when the read-time join carried a model_price row with all four
 * finite, non-negative rates. A missing or partial price is unpriced, never
 * zero-filled, so an omitted rate can never silently understate cost.
 */
export function hasUsagePrice(row) {
  for (const field of USAGE_PRICE_ROW_FIELDS) {
    const value = row?.[field]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return false
  }
  return true
}

/**
 * Effective total for one usage_event row: the stored total_tokens when present,
 * else inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens (reasoning
 * tokens are excluded from the fallback so they are never double-counted).
 */
export function effectiveTotalTokens(row) {
  if (row.total_tokens !== null && row.total_tokens !== undefined) return Number(row.total_tokens)
  return Number(row.input_tokens ?? 0)
    + Number(row.output_tokens ?? 0)
    + Number(row.cache_read_tokens ?? 0)
    + Number(row.cache_write_tokens ?? 0)
}

/**
 * Resolve one event's cost: a stored cost_usd (non-null) wins; otherwise the
 * model_price row joined at read time (latest effective_from <= occurred_at)
 * computes input/output/cache-read/cache-write at USD per million tokens;
 * otherwise the event is unpriced (cost null, never invented).
 */
export function resolveUsageCost(row) {
  if (row.cost_usd !== null && row.cost_usd !== undefined) {
    const stored = Number(row.cost_usd)
    if (Number.isFinite(stored)) return { priced: true, costUsd: stored }
  }
  if (!hasUsagePrice(row)) return { priced: false, costUsd: null }
  const cost = (
    Number(row.input_tokens ?? 0) * row.price_input_usd_per_million
    + Number(row.output_tokens ?? 0) * row.price_output_usd_per_million
    + Number(row.cache_read_tokens ?? 0) * row.price_cache_read_usd_per_million
    + Number(row.cache_write_tokens ?? 0) * row.price_cache_write_usd_per_million
  ) / 1_000_000
  return { priced: true, costUsd: roundUsd(cost) }
}

function emptyTokenTotals() {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0 }
}

function addRowTokens(acc, row) {
  acc.inputTokens += Number(row.input_tokens ?? 0)
  acc.outputTokens += Number(row.output_tokens ?? 0)
  acc.cacheReadTokens += Number(row.cache_read_tokens ?? 0)
  acc.cacheWriteTokens += Number(row.cache_write_tokens ?? 0)
  acc.reasoningTokens += Number(row.reasoning_tokens ?? 0)
  acc.totalTokens += effectiveTotalTokens(row)
}

function makeUsageGroup(extra = {}) {
  return { ...extra, events: 0, ...emptyTokenTotals(), costSum: 0, pricedEvents: 0, unpricedEvents: 0 }
}

function addUsageEvent(group, row, cost) {
  group.events += 1
  addRowTokens(group, row)
  if (cost.priced) { group.costSum += cost.costUsd; group.pricedEvents += 1 }
  else group.unpricedEvents += 1
}

function finalizeUsageGroup(group) {
  const { costSum, pricedEvents, ...rest } = group
  return { ...rest, costUsd: pricedEvents > 0 ? roundUsd(costSum) : null }
}

/**
 * Build the GET /api/pm/usage payload's `usage` object from usage_event rows.
 * - totals: sums of tokens (totalTokens uses effectiveTotalTokens per event) and
 *   priced cost; costUsd is null when nothing is priced, 0 when priced events sum to 0.
 * - byModel: top 20 (model, provider) groups, largest totalTokens first.
 * - byAgent: top 20 (agentId, roleId) groups, largest totalTokens first.
 * - byDay: only UTC days present in the rows, ascending, at most the last 92 days
 *   (no zero-fill), each { day, events, totalTokens, costUsd|null }.
 * - recent: latest 50 events, newest occurred_at first, with cost status.
 */
export function buildUsageSummary(rows) {
  const totals = makeUsageGroup()
  totals.firstOccurredAt = null
  totals.lastOccurredAt = null
  const modelGroups = new Map()
  const agentGroups = new Map()
  const dayGroups = new Map()
  const recent = []
  for (const row of rows) {
    const cost = resolveUsageCost(row)
    totals.events += 1
    addRowTokens(totals, row)
    if (cost.priced) { totals.costSum += cost.costUsd; totals.pricedEvents += 1 }
    else totals.unpricedEvents += 1
    const at = typeof row.occurred_at === 'string' ? row.occurred_at : null
    if (at) {
      if (totals.firstOccurredAt === null || at < totals.firstOccurredAt) totals.firstOccurredAt = at
      if (totals.lastOccurredAt === null || at > totals.lastOccurredAt) totals.lastOccurredAt = at
    }
    const provider = row.provider ?? null
    const model = row.model ?? null
    const modelKey = `${provider ?? ''}\u0000${model ?? ''}`
    if (!modelGroups.has(modelKey)) modelGroups.set(modelKey, makeUsageGroup({ model, provider }))
    addUsageEvent(modelGroups.get(modelKey), row, cost)
    const agentId = row.agent_id ?? null
    const roleId = row.role_id ?? null
    const agentKey = `${agentId ?? ''}\u0000${roleId ?? ''}`
    if (!agentGroups.has(agentKey)) agentGroups.set(agentKey, makeUsageGroup({ agentId, roleId }))
    addUsageEvent(agentGroups.get(agentKey), row, cost)
    const day = at ? at.slice(0, 10) : null
    if (day) {
      if (!dayGroups.has(day)) dayGroups.set(day, makeUsageGroup({ day }))
      addUsageEvent(dayGroups.get(day), row, cost)
    }
    recent.push({
      id: row.id,
      sessionId: row.session_id ?? null,
      agentId,
      roleId,
      provider,
      model,
      occurredAt: at,
      inputTokens: Number(row.input_tokens ?? 0),
      outputTokens: Number(row.output_tokens ?? 0),
      cacheReadTokens: Number(row.cache_read_tokens ?? 0),
      cacheWriteTokens: Number(row.cache_write_tokens ?? 0),
      reasoningTokens: Number(row.reasoning_tokens ?? 0),
      totalTokens: effectiveTotalTokens(row),
      costUsd: cost.priced ? cost.costUsd : null,
      status: cost.priced ? 'priced' : 'unpriced',
    })
  }
  const byModel = [...modelGroups.values()]
    .sort((a, b) => (b.totalTokens - a.totalTokens) || (b.events - a.events)
      || String(a.model ?? '').localeCompare(String(b.model ?? ''))
      || String(a.provider ?? '').localeCompare(String(b.provider ?? '')))
    .slice(0, USAGE_BREAKDOWN_LIMIT)
    .map(finalizeUsageGroup)
  const byAgent = [...agentGroups.values()]
    .sort((a, b) => (b.totalTokens - a.totalTokens) || (b.events - a.events)
      || String(a.agentId ?? '').localeCompare(String(b.agentId ?? ''))
      || String(a.roleId ?? '').localeCompare(String(b.roleId ?? '')))
    .slice(0, USAGE_BREAKDOWN_LIMIT)
    .map(finalizeUsageGroup)
  const byDay = [...dayGroups.values()]
    .sort((a, b) => String(a.day).localeCompare(String(b.day)))
    .slice(-USAGE_BY_DAY_LIMIT)
    .map((group) => ({
      day: group.day,
      events: group.events,
      totalTokens: group.totalTokens,
      costUsd: group.pricedEvents > 0 ? roundUsd(group.costSum) : null,
    }))
  recent.sort((a, b) => {
    const at = String(b.occurredAt ?? '').localeCompare(String(a.occurredAt ?? ''))
    if (at !== 0) return at
    return String(b.id ?? '').localeCompare(String(a.id ?? ''))
  })
  return {
    totals: {
      events: totals.events,
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      cacheReadTokens: totals.cacheReadTokens,
      cacheWriteTokens: totals.cacheWriteTokens,
      reasoningTokens: totals.reasoningTokens,
      totalTokens: totals.totalTokens,
      costUsd: totals.pricedEvents > 0 ? roundUsd(totals.costSum) : null,
      unpricedEvents: totals.unpricedEvents,
      firstOccurredAt: totals.firstOccurredAt,
      lastOccurredAt: totals.lastOccurredAt,
    },
    byModel,
    byAgent,
    byDay,
    recent: recent.slice(0, USAGE_RECENT_LIMIT),
  }
}

export function emptyProjectUsageSummary() {
  return { events: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: null, unpricedEvents: 0 }
}

/**
 * Build per-project all-time usage summaries from the one grouped
 * (project_id, model, provider) aggregate query. Stored cost_usd wins per event;
 * events without a stored cost use the model_price row joined at read time when
 * present, else count as unpriced. costUsd is null when no event in the project
 * is priced.
 */
export function summarizeProjectUsage(groupedRows) {
  const accumulators = new Map()
  for (const row of groupedRows) {
    const projectId = row.project_id
    if (!accumulators.has(projectId)) {
      accumulators.set(projectId, { events: 0, ...emptyTokenTotals(), costSum: 0, pricedEvents: 0, unpricedEvents: 0 })
    }
    const acc = accumulators.get(projectId)
    acc.events += Number(row.events ?? 0)
    acc.inputTokens += Number(row.input_tokens ?? 0)
    acc.outputTokens += Number(row.output_tokens ?? 0)
    acc.cacheReadTokens += Number(row.cache_read_tokens ?? 0)
    acc.cacheWriteTokens += Number(row.cache_write_tokens ?? 0)
    acc.reasoningTokens += Number(row.reasoning_tokens ?? 0)
    acc.totalTokens += Number(row.total_tokens ?? 0)
    acc.costSum += Number(row.stored_cost_usd ?? 0)
    acc.pricedEvents += Number(row.stored_priced_events ?? 0)
    let unpriced = Number(row.unpriced_events ?? 0)
    if (unpriced > 0 && hasUsagePrice(row)) {
      acc.costSum += (
        Number(row.unpriced_input_tokens ?? 0) * row.price_input_usd_per_million
        + Number(row.unpriced_output_tokens ?? 0) * row.price_output_usd_per_million
        + Number(row.unpriced_cache_read_tokens ?? 0) * row.price_cache_read_usd_per_million
        + Number(row.unpriced_cache_write_tokens ?? 0) * row.price_cache_write_usd_per_million
      ) / 1_000_000
      acc.pricedEvents += unpriced
      unpriced = 0
    }
    acc.unpricedEvents += unpriced
  }
  const summaries = new Map()
  for (const [projectId, acc] of accumulators) {
    summaries.set(projectId, {
      events: acc.events,
      totalTokens: acc.totalTokens,
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      cacheReadTokens: acc.cacheReadTokens,
      cacheWriteTokens: acc.cacheWriteTokens,
      reasoningTokens: acc.reasoningTokens,
      costUsd: acc.pricedEvents > 0 ? roundUsd(acc.costSum) : null,
      unpricedEvents: acc.unpricedEvents,
    })
  }
  return summaries
}

const USAGE_EVENT_ALLOWED_FIELDS = Object.freeze([
  'id', 'sessionId', 'agentId', 'roleId', 'projectId', 'provider', 'model', 'occurredAt',
  'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens',
  'totalTokens', 'costUsd', 'source',
])

/**
 * Validate a POST /api/pm/usage/record batch strictly. Returns {errors, events};
 * rows are normalized to the usage_event column shape when errors is empty.
 */
export function validateUsageBatch(body) {
  const errors = []
  const keyCheck = checkKeys(body, { required: ['events'], allowed: ['events'] })
  errors.push(...keyCheck.errors)
  if (!isPlainObject(body)) return { errors, events: [] }
  const rawEvents = body.events
  if (has(body, 'events')) {
    if (!Array.isArray(rawEvents)) {
      errors.push('events must be a non-empty array of event objects')
    } else if (rawEvents.length < 1 || rawEvents.length > USAGE_MAX_BATCH_EVENTS) {
      errors.push(`events must contain between 1 and ${USAGE_MAX_BATCH_EVENTS} events`)
    }
  }
  const normalized = []
  if (Array.isArray(rawEvents)) {
    rawEvents.forEach((event, index) => {
      const prefix = `events[${index}]`
      if (!isPlainObject(event)) { errors.push(`${prefix} must be a JSON object`); return }
      for (const key of Object.keys(event)) {
        if (!USAGE_EVENT_ALLOWED_FIELDS.includes(key)) errors.push(`unknown field: ${prefix}.${key}`)
      }
      const item = {}
      if (!singleLine(event.id, 160)) errors.push(`${prefix}.id must be a single-line string of 1..160 characters`)
      else item.id = event.id.trim()
      if (!singleLine(event.sessionId, 160)) errors.push(`${prefix}.sessionId must be a single-line string of 1..160 characters`)
      else item.sessionId = event.sessionId.trim()
      if (!singleLine(event.projectId, 64)) errors.push(`${prefix}.projectId must be a single-line string of 1..64 characters`)
      else item.projectId = event.projectId.trim()
      const optionalText = (field, max, fallback = null) => {
        const value = event[field]
        if (value === undefined || value === null) return fallback
        if (!singleLine(value, max)) { errors.push(`${prefix}.${field} must be a single-line string of at most ${max} characters`); return fallback }
        return value.trim()
      }
      item.agentId = optionalText('agentId', 160)
      item.roleId = optionalText('roleId', 100)
      item.provider = optionalText('provider', 100)
      item.model = optionalText('model', 100)
      item.source = optionalText('source', 40, 'dsh-session-event')
      item.occurredAt = isoOrNull(event.occurredAt, `${prefix}.occurredAt`, errors)
      const tokenField = (field) => {
        const value = event[field]
        if (value === undefined) return 0
        if (!Number.isInteger(value) || value < 0 || value > USAGE_MAX_TOKEN_VALUE) {
          errors.push(`${prefix}.${field} must be an integer between 0 and ${USAGE_MAX_TOKEN_VALUE}`)
          return 0
        }
        return value
      }
      item.inputTokens = tokenField('inputTokens')
      item.outputTokens = tokenField('outputTokens')
      item.cacheReadTokens = tokenField('cacheReadTokens')
      item.cacheWriteTokens = tokenField('cacheWriteTokens')
      item.reasoningTokens = tokenField('reasoningTokens')
      if (event.totalTokens === undefined || event.totalTokens === null) item.totalTokens = null
      else if (!Number.isInteger(event.totalTokens) || event.totalTokens < 0 || event.totalTokens > USAGE_MAX_TOTAL_TOKENS) {
        errors.push(`${prefix}.totalTokens must be an integer between 0 and ${USAGE_MAX_TOTAL_TOKENS} or null`)
        item.totalTokens = null
      } else item.totalTokens = event.totalTokens
      if (event.costUsd === undefined || event.costUsd === null) item.costUsd = null
      else if (typeof event.costUsd !== 'number' || !Number.isFinite(event.costUsd) || event.costUsd < 0) {
        errors.push(`${prefix}.costUsd must be a number >= 0 or null`)
        item.costUsd = null
      } else item.costUsd = event.costUsd
      normalized.push(item)
    })
  }
  return { errors, events: normalized }
}

export function createPmApi({ now = () => new Date().toISOString(), boardApi = null } = {}) {
  async function readConfig(db, key, fallback) {
    const row = await db.first('SELECT value_json FROM board_automation_config WHERE key = ?', [key])
    if (!row) return fallback
    try { return JSON.parse(row.value_json) } catch { return fallback }
  }

  async function defaultProjectId(db) {
    const pilot = await readConfig(db, 'pilot_project_id', PILOT_PROJECT_ID)
    return typeof pilot === 'string' && pilot.trim() ? pilot : PILOT_PROJECT_ID
  }

  // PM writes are pilot-only: legacy P-* projects stay read-only/archive.
  async function pilotOnlyError(db, projectId) {
    const pilot = await readConfig(db, 'pilot_project_id', PILOT_PROJECT_ID)
    const pilotId = typeof pilot === 'string' && pilot.trim() ? pilot.trim() : PILOT_PROJECT_ID
    if (projectId !== pilotId) return fail(409, 'pilot_project_only', { projectId, pilotProjectId: pilotId })
    return null
  }

  // -------------------------------------------------------------------------
  // Row mappers (snake_case D1 rows -> camelCase API objects)
  // -------------------------------------------------------------------------
  const projectApi = (row) => ({
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description ?? null,
    owner: row.owner,
    status: row.status,
    revision: Number(row.revision),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })

  const focusApi = (row) => ({
    projectId: row.project_id,
    objective: row.objective,
    stage: normalizePmStage(row.stage),
    activeGoalId: row.active_goal_id ?? null,
    successCriteria: parseJson(row.success_criteria_json, []),
    knowledgeRefs: parseJson(row.knowledge_refs_json, []),
    setBy: row.set_by,
    setAt: row.set_at,
    revision: Number(row.revision),
  })

  const seatApi = (row) => ({
    sessionId: row.session_id,
    agentId: row.agent_id ?? null,
    roleId: row.role_id,
    projectId: row.project_id,
    taskId: row.task_id ?? null,
    currentTaskId: row.current_task_id ?? null,
    controlState: row.control_state,
    observedStatus: row.observed_status,
    effectiveStatus: effectiveStatus(row),
    pausedAt: row.paused_at ?? null,
    pauseReason: row.pause_reason ?? null,
    pausedBy: row.paused_by ?? null,
    lastSeenAt: row.last_seen_at ?? null,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
    revision: Number(row.revision),
    metadata: parseJson(row.metadata_json, {}),
  })

  const velocityApi = (row) => ({
    projectId: row.project_id,
    maxAgents: Number(row.max_agents),
    targetAverageAgents: Number(row.target_average_agents),
    targetUtilization: Number(row.target_utilization),
    measurementWindowSeconds: Number(row.measurement_window_seconds),
    singleThreadReason: row.single_thread_reason ?? null,
    capacitySource: row.capacity_source,
    setBy: row.set_by,
    setAt: row.set_at,
    revision: Number(row.revision),
  })

  const commandApi = (row) => ({
    id: row.id,
    sessionId: row.session_id,
    projectId: row.project_id ?? null,
    roleId: row.role_id ?? null,
    command: row.command,
    payload: parseJson(row.payload_json, {}),
    status: row.status,
    requestedBy: row.requested_by,
    requestedAt: row.requested_at,
    completedAt: row.completed_at ?? null,
    result: row.result_json === null || row.result_json === undefined ? null : parseJson(row.result_json, null),
    error: row.error ?? null,
  })

  const evidenceApi = (row) => ({
    evidenceRef: row.evidence_ref,
    source: row.source,
    relation: row.relation,
    createdAt: row.created_at,
  })

  const linkApi = (row) => ({
    id: row.id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    graph: row.graph,
    nodeId: row.node_id,
    relation: row.relation,
    createdBy: row.created_by,
    createdAt: row.created_at,
  })

  const evidenceRowApi = (row) => ({
    id: row.id,
    taskId: row.task_id ?? null,
    goalId: row.goal_id ?? null,
    kind: row.kind,
    path: row.path ?? null,
    digest: row.digest,
    producedBy: row.produced_by,
    producedAt: row.produced_at,
    verification: row.verification,
    reviewerRef: row.reviewer_ref ?? null,
    createdAt: row.created_at,
  })

  // -------------------------------------------------------------------------
  // Loaders
  // -------------------------------------------------------------------------
  async function loadProject(db, projectId) {
    const row = await db.first('SELECT * FROM project WHERE id = ?', [projectId])
    return row ? projectApi(row) : null
  }

  async function loadFocus(db, projectId) {
    const row = await db.first('SELECT * FROM project_focus WHERE project_id = ?', [projectId])
    return row ? focusApi(row) : null
  }

  async function loadSeats(db, projectId) {
    const rows = await db.all('SELECT * FROM agent_session WHERE project_id = ? ORDER BY role_id, session_id', [projectId])
    return rows
  }

  // Per-request memo for the session-id hot query. The 7-day fdfa0143 insights
  // showed ~2.27M executions of `SELECT * FROM agent_session WHERE session_id = ?`.
  // Hold the row for the request; writes below update the memo with the row the
  // write produced instead of re-reading it from D1.
  const SEAT_BY_SESSION_SQL = 'SELECT * FROM agent_session WHERE session_id = ?'

  async function loadSeatBySession(db, sessionId) {
    const key = `seat:${sessionId}`
    const memo = db?.memo
    if (memo?.has(key)) return memo.get(key)
    const promise = db.first(SEAT_BY_SESSION_SQL, [sessionId]).catch((error) => {
      if (memo) memo.delete(key)
      throw error
    })
    if (memo) memo.set(key, promise)
    return promise
  }

  function rememberSeat(db, row) {
    if (db?.memo && row?.session_id) db.memo.set(`seat:${row.session_id}`, Promise.resolve(row))
  }

  async function loadVelocitySetting(db, projectId) {
    const row = await db.first('SELECT * FROM velocity_setting WHERE project_id = ?', [projectId])
    return row ? velocityApi(row) : null
  }

  async function loadRoles(db) {
    try {
      const rows = await db.all("SELECT id, name, version, status FROM roles WHERE status = 'active' ORDER BY id LIMIT 100")
      return rows.map((row) => ({ id: row.id, name: row.name, version: row.version, status: row.status }))
    } catch {
      return []
    }
  }

  async function loadWatch(db) {
    const empty = { available: false, enabled: null, mode: null, strictness: null, revision: null, updatedAt: null, updatedBy: null }
    try {
      const row = await cachedMemorySettingsRow(db, () => db.first("SELECT values_json, revision, updated_at, updated_by FROM memory_settings WHERE scope = 'global' AND project_id = 'race-team'"))
      if (!row) return { ...empty, reason: 'memory_settings.watchdog not found' }
      const values = parseJson(row.values_json, {})
      const watchdog = values && typeof values === 'object' ? values.watchdog : null
      if (!watchdog || typeof watchdog !== 'object') {
        return { ...empty, reason: 'watchdog setting absent', revision: Number(row.revision), updatedAt: row.updated_at, updatedBy: row.updated_by }
      }
      return {
        available: true,
        enabled: watchdog.enabled === true,
        mode: typeof watchdog.mode === 'string' ? watchdog.mode : null,
        strictness: typeof watchdog.strictness === 'string' ? watchdog.strictness : null,
        revision: Number(row.revision),
        updatedAt: row.updated_at,
        updatedBy: row.updated_by,
      }
    } catch {
      return { ...empty, reason: 'memory_settings table unavailable' }
    }
  }

  async function loadAutomation(db) {
    const rows = await db.all('SELECT key, value_json FROM board_automation_config ORDER BY key')
    const config = {}
    for (const row of rows) config[row.key] = parseJson(row.value_json, row.value_json)
    const enabled = config.enabled === 1 || config.enabled === true || config.enabled === '1'
    const pilotProjectId = typeof config.pilot_project_id === 'string' ? config.pilot_project_id : null
    const autoDispatchSince = config.auto_dispatch_since ?? null
    const autoDispatchPlanningSince = config.auto_dispatch_planning_since ?? null
    let sampleIntervalSeconds = DEFAULT_SAMPLE_INTERVAL_SECONDS
    const rawInterval = config.velocity_sample_interval_seconds
    if (Number.isInteger(rawInterval) && rawInterval >= 5 && rawInterval <= 3600) sampleIntervalSeconds = rawInterval
    const cursorRow = await db.first('SELECT consumer, last_event_seq, leased_until, updated_at FROM board_automation_cursor ORDER BY consumer LIMIT 1')
    const lastEventRow = await db.first('SELECT seq, entity_type, entity_id, event_type, at FROM board_event ORDER BY seq DESC LIMIT 1')
    const pendingRow = await db.first("SELECT COUNT(*) AS n FROM board_notification WHERE status = 'pending'")
    return {
      status: enabled ? 'enabled' : 'disabled',
      enabled,
      pilotProjectId,
      autoDispatchSince,
      autoDispatchPlanningSince,
      sampleIntervalSeconds,
      config,
      lastEventSeq: lastEventRow ? Number(lastEventRow.seq) : null,
      lastEvent: lastEventRow
        ? { seq: Number(lastEventRow.seq), entityType: lastEventRow.entity_type, entityId: lastEventRow.entity_id, eventType: lastEventRow.event_type, at: lastEventRow.at }
        : null,
      cursor: cursorRow
        ? { consumer: cursorRow.consumer, lastEventSeq: Number(cursorRow.last_event_seq), leasedUntil: cursorRow.leased_until ?? null, updatedAt: cursorRow.updated_at }
        : null,
      pendingNotifications: Number(pendingRow?.n ?? 0),
    }
  }

  const USAGE_PRICE_COLUMNS = `mp.input_usd_per_million AS price_input_usd_per_million,
    mp.output_usd_per_million AS price_output_usd_per_million,
    mp.cache_read_usd_per_million AS price_cache_read_usd_per_million,
    mp.cache_write_usd_per_million AS price_cache_write_usd_per_million`
  const USAGE_PRICE_JOIN = `LEFT JOIN model_price mp
      ON mp.provider = ue.provider AND mp.model = ue.model
     AND mp.effective_from = (
       SELECT MAX(mp2.effective_from) FROM model_price mp2
       WHERE mp2.provider = ue.provider AND mp2.model = ue.model
         AND mp2.effective_from <= ue.occurred_at
     )`

  async function loadUsageSummary(db, projectId, windowSeconds, asOfIso) {
    const asOfMs = Date.parse(asOfIso)
    const sinceIso = new Date(asOfMs - windowSeconds * 1000).toISOString()
    // Price is joined at read time from the effective-dated model_price table; the
    // append-only usage_event rows are never edited. No price row (or none effective
    // at occurred_at) leaves the event unpriced — cost null, never zero-filled.
    const rows = await db.all(
      `SELECT ue.*, ${USAGE_PRICE_COLUMNS}
       FROM usage_event ue
       ${USAGE_PRICE_JOIN}
       WHERE ue.project_id = ? AND ue.occurred_at >= ? AND ue.occurred_at <= ?
       ORDER BY ue.occurred_at ASC, ue.id ASC`,
      [projectId, sinceIso, asOfIso],
    )
    return buildUsageSummary(rows)
  }

  async function loadProjectUsageSummaries(db) {
    // One grouped query for every project. The price join is per event (by effective
    // date), so the grouping includes the resolved price row; stored cost_usd still
    // wins per event and unpriced events without a price row stay unpriced.
    const rows = await db.all(
      `SELECT ue.project_id, ue.model, ue.provider,
              ${USAGE_PRICE_COLUMNS},
              COUNT(*) AS events,
              SUM(ue.input_tokens) AS input_tokens,
              SUM(ue.output_tokens) AS output_tokens,
              SUM(ue.cache_read_tokens) AS cache_read_tokens,
              SUM(ue.cache_write_tokens) AS cache_write_tokens,
              SUM(ue.reasoning_tokens) AS reasoning_tokens,
              SUM(CASE WHEN ue.total_tokens IS NOT NULL THEN ue.total_tokens
                       ELSE ue.input_tokens + ue.output_tokens + ue.cache_read_tokens + ue.cache_write_tokens END) AS total_tokens,
              SUM(CASE WHEN ue.cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS stored_priced_events,
              SUM(CASE WHEN ue.cost_usd IS NOT NULL THEN ue.cost_usd ELSE 0 END) AS stored_cost_usd,
              SUM(CASE WHEN ue.cost_usd IS NULL THEN 1 ELSE 0 END) AS unpriced_events,
              SUM(CASE WHEN ue.cost_usd IS NULL THEN ue.input_tokens ELSE 0 END) AS unpriced_input_tokens,
              SUM(CASE WHEN ue.cost_usd IS NULL THEN ue.output_tokens ELSE 0 END) AS unpriced_output_tokens,
              SUM(CASE WHEN ue.cost_usd IS NULL THEN ue.cache_read_tokens ELSE 0 END) AS unpriced_cache_read_tokens,
              SUM(CASE WHEN ue.cost_usd IS NULL THEN ue.cache_write_tokens ELSE 0 END) AS unpriced_cache_write_tokens
       FROM usage_event ue
       ${USAGE_PRICE_JOIN}
       GROUP BY ue.project_id, ue.model, ue.provider, mp.effective_from,
                mp.input_usd_per_million, mp.output_usd_per_million,
                mp.cache_read_usd_per_million, mp.cache_write_usd_per_million`,
    )
    return summarizeProjectUsage(rows)
  }

  async function loadPlanning(db, seats, nowIso) {
    const cutoff = new Date(Date.parse(nowIso) - RECENT_PLANNING_MS).toISOString()
    const rows = await db.all(
      `SELECT * FROM planning_assignments
       WHERE status IN ('assigned','in_progress') OR updated_at >= ?
       ORDER BY CASE WHEN status IN ('assigned','in_progress') THEN 0 ELSE 1 END, updated_at DESC, id
       LIMIT 100`,
      [cutoff],
    )
    const openRow = await db.first("SELECT COUNT(*) AS n FROM planning_assignments WHERE status IN ('assigned','in_progress')")
    const items = rows.map((row) => {
      const owner = row.owner_session ?? null
      const seat = owner ? seats.get(owner) : null
      let acceptance = null
      if (typeof row.acceptance === 'string' && row.acceptance.trim()) acceptance = parseJson(row.acceptance, row.acceptance.trim())
      return {
        id: row.id,
        role: row.role,
        roleId: row.role_id ?? null,
        roleVersion: row.role_version ?? null,
        title: row.title,
        brief: row.brief ?? null,
        goal: row.goal ?? null,
        tasks: parseJson(row.tasks, []),
        acceptance,
        inputs: parseJson(row.inputs, []),
        ownerSession: owner,
        ownerStatus: owner ? (seat ? effectiveStatus(seat) : 'unknown') : null,
        status: row.status,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        submittedAt: row.submitted_at ?? null,
      }
    })
    return { items, openCount: Number(openRow?.n ?? 0) }
  }

  function taskApi(row, seats, stats = null) {
    const owner = row.owner_session ?? null
    const seat = owner ? seats.get(owner) : null
    const verifiedEvidenceCount = stats?.verifiedEvidenceCount ?? 0
    const gateApproveCount = stats?.gateApproveCount ?? 0
    return {
      id: row.id,
      projectId: row.project_id,
      goalId: row.goal_id ?? null,
      stageId: row.stage_id ?? null,
      title: row.title,
      role: row.role,
      roleId: row.role_id ?? null,
      goalText: row.goal_text ?? null,
      brief: row.brief ?? '',
      ownerSession: owner,
      ownerStatus: owner ? (seat ? effectiveStatus(seat) : 'unknown') : null,
      status: row.status,
      dueAt: row.due_at ?? null,
      startedAt: row.started_at ?? null,
      submittedAt: row.submitted_at ?? null,
      doneAt: row.done_at ?? null,
      acceptance: parseJson(row.acceptance_json, []),
      knowledgeRefs: parseJson(row.knowledge_refs_json, []),
      evidenceCount: stats?.evidenceCount ?? 0,
      verifiedEvidenceCount,
      gateApproveCount,
      // Derived validation: at least one approving gate AND at least one verified evidence row.
      validated: Boolean(verifiedEvidenceCount > 0 && gateApproveCount > 0),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      revision: Number(row.revision),
    }
  }

  const EMPTY_TASK_COUNTS = { open: 0, assigned: 0, inProgress: 0, review: 0, blocked: 0, done: 0, cancelled: 0, archived: 0, total: 0 }

  function addTaskCount(counts, status) {
    const key = { in_progress: 'inProgress' }[status] ?? status
    if (key in counts) counts[key] += 1
    if (['assigned', 'in_progress', 'blocked', 'review'].includes(status)) counts.open += 1
    counts.total += 1
  }

  function goalApi(row, counts) {
    return {
      id: row.id,
      projectId: row.project_id,
      title: row.title,
      description: row.description ?? null,
      status: row.status,
      parentGoalId: row.parent_goal_id ?? null,
      targetAt: row.target_at ?? null,
      startedAt: row.started_at ?? null,
      completedAt: row.completed_at ?? null,
      successCriteria: parseJson(row.success_criteria_json, []),
      taskCounts: counts ?? { ...EMPTY_TASK_COUNTS },
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      revision: Number(row.revision),
    }
  }

  async function loadGoals(db, projectId, tasks) {
    const rows = await db.all('SELECT * FROM goal WHERE project_id = ? ORDER BY CASE WHEN target_at IS NULL THEN 1 ELSE 0 END, target_at, id', [projectId])
    const countsByGoal = new Map()
    for (const task of tasks) {
      if (!task.goalId) continue
      if (!countsByGoal.has(task.goalId)) countsByGoal.set(task.goalId, { ...EMPTY_TASK_COUNTS })
      addTaskCount(countsByGoal.get(task.goalId), task.status)
    }
    const goals = rows.map((row) => goalApi(row, countsByGoal.get(row.id) ?? { ...EMPTY_TASK_COUNTS }))
    const byStatus = {}
    for (const row of rows) byStatus[row.status] = (byStatus[row.status] ?? 0) + 1
    const overdue = goals.filter((goal) => goal.targetAt && goal.targetAt < nowIsoSafe() && !['done', 'cancelled', 'archived'].includes(goal.status)).length
    return { goals, goalCounts: { total: rows.length, byStatus, overdue } }
  }

  // `loadGoals` is called with the request's nowIso; keep a small resolver so the helper
  // stays pure without threading a parameter through every call site.
  let clockIso = null
  const nowIsoSafe = () => clockIso ?? now()

  async function loadEvidenceStats(db, projectId) {
    const rows = await db.all(
      `SELECT id, task_id, goal_id, kind, path, digest, produced_by, produced_at, verification, reviewer_ref, created_at
       FROM evidence WHERE task_id IN (SELECT id FROM task WHERE project_id = ?) OR goal_id IN (SELECT id FROM goal WHERE project_id = ?)
       ORDER BY created_at, rowid LIMIT 1000`,
      [projectId, projectId],
    )
    const byTask = new Map()
    const counts = { total: rows.length, verified: 0, unverified: 0, failed: 0 }
    for (const row of rows) {
      counts[row.verification] = (counts[row.verification] ?? 0) + 1
      if (!row.task_id) continue
      if (!byTask.has(row.task_id)) byTask.set(row.task_id, { evidenceCount: 0, verifiedEvidenceCount: 0 })
      const stat = byTask.get(row.task_id)
      stat.evidenceCount += 1
      if (row.verification === 'verified') stat.verifiedEvidenceCount += 1
    }
    return { rows, counts, byTask }
  }

  async function loadApproveGateCounts(db, projectId) {
    const rows = await db.all(
      "SELECT task_id, COUNT(*) AS n FROM gate_result WHERE outcome = 'approve' AND task_id IN (SELECT id FROM task WHERE project_id = ?) GROUP BY task_id",
      [projectId],
    )
    return new Map(rows.map((row) => [row.task_id, Number(row.n)]))
  }

  async function loadTaskStatMaps(db, projectId) {
    const evidence = await loadEvidenceStats(db, projectId)
    const approvals = await loadApproveGateCounts(db, projectId)
    const byTask = new Map()
    for (const [taskId, stat] of evidence.byTask) byTask.set(taskId, { ...stat, gateApproveCount: approvals.get(taskId) ?? 0 })
    for (const [taskId, count] of approvals) {
      if (!byTask.has(taskId)) byTask.set(taskId, { evidenceCount: 0, verifiedEvidenceCount: 0, gateApproveCount: count })
    }
    return { evidenceCounts: evidence.counts, byTask, evidenceRows: evidence.rows }
  }

  async function taskStatsFor(db, taskId) {
    const evidenceRows = await db.all('SELECT verification FROM evidence WHERE task_id = ?', [taskId])
    const gateRow = await db.first("SELECT COUNT(*) AS n FROM gate_result WHERE task_id = ? AND outcome = 'approve'", [taskId])
    return {
      evidenceCount: evidenceRows.length,
      verifiedEvidenceCount: evidenceRows.filter((row) => row.verification === 'verified').length,
      gateApproveCount: Number(gateRow?.n ?? 0),
    }
  }

  async function loadTasks(db, projectId, seats, byTask = new Map()) {
    // No row cap: the dashboard pages this ordered list with limit/offset and
    // reports pagination.tasks.total from the true task set. ORDER BY stays
    // ascending (created_at, rowid) so clients keep their last-page semantics.
    const rows = await db.all('SELECT * FROM task WHERE project_id = ? ORDER BY created_at, rowid', [projectId])
    return rows.map((row) => taskApi(row, seats, byTask.get(row.id)))
  }

  function taskCounts(tasks) {
    const counts = { ...EMPTY_TASK_COUNTS, overdue: 0, unassigned: 0, validated: 0 }
    for (const task of tasks) {
      addTaskCount(counts, task.status)
      if (task.validated) counts.validated += 1
      if (!task.ownerSession) counts.unassigned += 1
      if (task.dueAt && task.dueAt < nowIsoSafe() && !['done', 'cancelled', 'archived'].includes(task.status)) counts.overdue += 1
    }
    return counts
  }

  async function loadApprovals(db, projectId) {
    const rows = await db.all(
      `SELECT ar.*, t.project_id AS task_project_id
       FROM approval_request ar LEFT JOIN task t ON t.id = ar.task_id
       WHERE ar.status = 'pending' AND (ar.task_id IS NULL OR t.project_id = ?)
       ORDER BY ar.created_at, ar.id LIMIT 50`,
      [projectId],
    )
    const countRow = await db.first(
      `SELECT COUNT(*) AS n FROM approval_request ar LEFT JOIN task t ON t.id = ar.task_id
       WHERE ar.status = 'pending' AND (ar.task_id IS NULL OR t.project_id = ?)`,
      [projectId],
    )
    return {
      pending: Number(countRow?.n ?? rows.length),
      items: rows.map((row) => ({
        id: row.id,
        requestId: row.request_id,
        taskId: row.task_id ?? null,
        gateResultId: row.gate_result_id ?? null,
        scope: row.scope,
        subjectDigest: row.subject_digest,
        requestedBy: row.requested_by,
        requiredOutcome: row.required_outcome,
        status: row.status,
        createdAt: row.created_at,
        expiresAt: row.expires_at ?? null,
        projectId: row.task_project_id ?? null,
      })),
    }
  }

  async function loadClaims(db, projectId, linkRows) {
    const rows = await db.all('SELECT * FROM claim WHERE project_id = ? ORDER BY created_at, rowid LIMIT 500', [projectId])
    const evidenceRows = rows.length
      ? await db.all(
        `SELECT ce.* FROM claim_evidence ce JOIN claim c ON c.id = ce.claim_id WHERE c.project_id = ? ORDER BY ce.claim_id, ce.created_at, ce.evidence_ref`,
        [projectId],
      )
      : []
    const evidenceByClaim = new Map()
    for (const row of evidenceRows) {
      if (!evidenceByClaim.has(row.claim_id)) evidenceByClaim.set(row.claim_id, [])
      evidenceByClaim.get(row.claim_id).push(evidenceApi(row))
    }
    const refsByClaim = new Map()
    for (const link of linkRows) {
      if (link.entityType !== 'claim') continue
      if (!refsByClaim.has(link.entityId)) refsByClaim.set(link.entityId, [])
      refsByClaim.get(link.entityId).push(link.nodeId)
    }
    const claims = rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      goalId: row.goal_id ?? null,
      taskId: row.task_id ?? null,
      statement: row.statement,
      claimType: row.claim_type,
      status: row.status,
      confidence: row.confidence,
      createdBy: row.created_by,
      createdAt: row.created_at,
      revision: Number(row.revision),
      evidence: evidenceByClaim.get(row.id) ?? [],
      evidenceCount: (evidenceByClaim.get(row.id) ?? []).length,
      knowledgeRefs: [...new Set(refsByClaim.get(row.id) ?? [])],
    }))
    const byStatus = {}
    const byType = {}
    let evidenceTotal = 0
    for (const claim of claims) {
      byStatus[claim.status] = (byStatus[claim.status] ?? 0) + 1
      byType[claim.claimType] = (byType[claim.claimType] ?? 0) + 1
      evidenceTotal += claim.evidenceCount
    }
    return { claims, claimCounts: { total: claims.length, byStatus, byType, evidenceTotal } }
  }

  async function loadRewards(db, projectId, validation = { validatedTaskCount: 0, doneTaskCount: 0 }) {
    const rows = await db.all('SELECT * FROM reward_event WHERE project_id = ? ORDER BY recorded_at DESC, rowid DESC LIMIT 100', [projectId])
    const countRow = await db.first('SELECT COUNT(*) AS n FROM reward_event WHERE project_id = ?', [projectId])
    const outcomeRows = await db.all('SELECT outcome, COUNT(*) AS n FROM reward_event WHERE project_id = ? GROUP BY outcome', [projectId])
    const byOutcome = { validated: 0, returned: 0, blocked: 0 }
    for (const row of outcomeRows) byOutcome[row.outcome] = Number(row.n)
    return {
      ledgerCount: Number(countRow?.n ?? rows.length),
      byOutcome,
      validatedTaskCount: validation.validatedTaskCount,
      doneTaskCount: validation.doneTaskCount,
      doneUnvalidatedTaskCount: Math.max(0, validation.doneTaskCount - validation.validatedTaskCount),
      events: rows.map((row) => ({
        id: row.id,
        agentId: row.agent_id ?? null,
        sessionId: row.session_id ?? null,
        taskId: row.task_id ?? null,
        gateResultId: row.gate_result_id ?? null,
        outcome: row.outcome,
        costUsd: row.cost_usd === null || row.cost_usd === undefined ? null : Number(row.cost_usd),
        qualityScore: row.quality_score === null || row.quality_score === undefined ? null : Number(row.quality_score),
        failureClass: row.failure_class ?? null,
        fairnessClass: row.fairness_class ?? null,
        runClass: row.run_class ?? null,
        observationWindowSeconds: row.observation_window_seconds === null || row.observation_window_seconds === undefined ? null : Number(row.observation_window_seconds),
        cohort: row.cohort,
        basis: parseJson(row.basis_json, {}),
        recordedBy: row.recorded_by,
        recordedAt: row.recorded_at,
      })),
      design: null,
    }
  }

  // -------------------------------------------------------------------------
  // Knowledge graph (BI_DB read-only; fails explicitly to `available: false`)
  // -------------------------------------------------------------------------
  async function biQuery(env, sqlText, params = []) {
    if (!env?.BI_DB) return { ok: false, error: 'BI_DB binding not configured' }
    try {
      const result = await env.BI_DB.prepare(sqlText).bind(...params).all()
      return { ok: true, rows: result?.results ?? [] }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, error: `BI_DB query failed: ${message.slice(0, 200)}` }
    }
  }

  async function loadLinks(db, projectId) {
    const rows = await db.all(
      `SELECT * FROM knowledge_link
       WHERE (entity_type = 'project' AND entity_id = ?)
          OR (entity_type = 'goal' AND entity_id IN (SELECT id FROM goal WHERE project_id = ?))
          OR (entity_type = 'task' AND entity_id IN (SELECT id FROM task WHERE project_id = ?))
          OR (entity_type = 'claim' AND entity_id IN (SELECT id FROM claim WHERE project_id = ?))
          OR (entity_type = 'deliverable' AND entity_id IN (SELECT d.id FROM deliverable d JOIN task t ON t.id = d.task_id WHERE t.project_id = ?))
       ORDER BY created_at, rowid LIMIT 500`,
      [projectId, projectId, projectId, projectId, projectId],
    )
    return rows.map(linkApi)
  }

  async function loadKnowledge(env, db, projectId, { q = null, limit = 20 } = {}) {
    const links = await loadLinks(db, projectId)
    const nodeIds = [...new Set(links.map((link) => link.nodeId))]
    const nodesById = new Map()
    let biAvailable = Boolean(env?.BI_DB)
    let biError = env?.BI_DB ? null : 'BI_DB binding not configured'
    if (biAvailable && nodeIds.length > 0) {
      for (let i = 0; i < nodeIds.length; i += 50) {
        const chunk = nodeIds.slice(i, i + 50)
        const res = await biQuery(
          env,
          `SELECT id, node_type, label, status, current_version FROM nodes WHERE id IN (${chunk.map(() => '?').join(',')})`,
          chunk,
        )
        if (!res.ok) {
          biAvailable = false
          biError = res.error
          break
        }
        for (const row of res.rows) nodesById.set(row.id, row)
      }
    }
    const nodes = links.map((link) => {
      const node = nodesById.get(link.nodeId)
      return {
        nodeId: link.nodeId,
        label: node?.label ?? null,
        type: node?.node_type ?? null,
        status: node?.status ?? null,
        currentVersion: node?.current_version === undefined || node?.current_version === null ? null : Number(node.current_version),
        found: Boolean(node),
        relation: link.relation,
        entityType: link.entityType,
        entityId: link.entityId,
        graph: link.graph,
      }
    })
    let search = null
    if (q !== null && q !== undefined) {
      search = { nodes: [], claims: [] }
      if (biAvailable) {
        // D1 caps LIKE patterns at ~50 chars ("LIKE or GLOB pattern too complex"); a literal
        // case-insensitive instr() keeps search working for the full 200-char q limit and
        // treats %/_/backslash literally (same as the previous escaped LIKE).
        const nodeRes = await biQuery(
          env,
          "SELECT id, node_type, label, status, scope_type, scope_id, current_version FROM nodes WHERE status = 'active' AND instr(lower(label), lower(?)) > 0 ORDER BY label LIMIT ?",
          [q, limit],
        )
        if (!nodeRes.ok) {
          biAvailable = false
          biError = nodeRes.error
        } else {
          search.nodes = nodeRes.rows.map((row) => ({
            nodeId: row.id,
            label: row.label,
            type: row.node_type,
            status: row.status,
            scopeType: row.scope_type,
            scopeId: row.scope_id,
            currentVersion: Number(row.current_version),
          }))
        }
      }
      if (biAvailable) {
        const claimRes = await biQuery(
          env,
          "SELECT id, claim_kind, title, statement, status, scope_type, scope_id, updated_at FROM claims WHERE status = 'active' AND (instr(lower(title), lower(?)) > 0 OR instr(lower(statement), lower(?)) > 0) ORDER BY updated_at DESC LIMIT ?",
          [q, q, limit],
        )
        if (!claimRes.ok) {
          biAvailable = false
          biError = claimRes.error
        } else {
          search.claims = claimRes.rows.map((row) => ({
            id: row.id,
            claimKind: row.claim_kind,
            title: row.title,
            statement: row.statement,
            status: row.status,
            scopeType: row.scope_type,
            scopeId: row.scope_id,
            updatedAt: row.updated_at,
          }))
        }
      }
    }
    return {
      available: biAvailable,
      error: biAvailable ? null : (biError ?? 'BI knowledge unavailable'),
      graph: 'platform-economics-bi',
      links,
      nodes,
      search,
    }
  }

  async function noteNodeExists(env, nodeId) {
    if (!env?.BI_DB) return { ok: false, status: 503, error: 'bi_unavailable', detail: 'BI_DB binding not configured' }
    const res = await biQuery(env, 'SELECT id, node_type, label, status FROM nodes WHERE id = ?', [nodeId])
    if (!res.ok) return { ok: false, status: 503, error: 'bi_unavailable', detail: res.error }
    const row = res.rows[0]
    if (!row) return { ok: false, status: 404, error: 'bi_node_not_found', nodeId }
    return { ok: true, node: { nodeId: row.id, type: row.node_type, label: row.label, status: row.status } }
  }

  // -------------------------------------------------------------------------
  // Velocity observed metric: time-weighted average over the window.
  // Each sample holds until the next sample (or the window end / now). The
  // interval before the first sample in the window is never extrapolated.
  // -------------------------------------------------------------------------
  function computeObserved(samples, setting, nowIso, windowSeconds) {
    const maxAgents = setting ? Number(setting.maxAgents) : null
    const target = setting ? Number(setting.targetAverageAgents) : null
    const base = {
      maxAgents,
      targetAverageAgents: target,
      targetUtilization: setting ? Number(setting.targetUtilization) : null,
      sampleCount: samples.length,
      windowSeconds,
      asOf: nowIso,
      source: samples.length ? 'velocity_sample' : 'none',
      lastSampleAt: samples.length ? samples[samples.length - 1].sampledAt : null,
      maxRunningAgents: samples.length ? Math.max(...samples.map((sample) => sample.runningAgents)) : null,
    }
    if (samples.length === 0) {
      return { averageAgents: null, withinCap: null, withinTarget: null, coverageSeconds: 0, ...base }
    }
    const endMs = Date.parse(nowIso)
    const startMs = endMs - windowSeconds * 1000
    let covered = 0
    let weighted = 0
    for (let i = 0; i < samples.length; i += 1) {
      const current = samples[i]
      const currentMs = Date.parse(current.sampledAt)
      const nextMs = i + 1 < samples.length ? Date.parse(samples[i + 1].sampledAt) : endMs
      const from = Math.max(currentMs, startMs)
      const to = Math.min(nextMs, endMs)
      if (to > from) {
        weighted += current.runningAgents * (to - from)
        covered += to - from
      }
    }
    let average
    if (covered > 0) {
      average = Math.round((weighted / covered) * 100) / 100
    } else {
      // A single sample at/after `now`: there is no observed interval, so report only the
      // instantaneous sample value (never extrapolated).
      average = Math.round(samples[samples.length - 1].runningAgents * 100) / 100
    }
    return {
      averageAgents: average,
      withinCap: maxAgents === null ? null : average <= maxAgents,
      withinTarget: target === null ? null : average <= target,
      coverageSeconds: Math.round(covered / 1000),
      ...base,
    }
  }

  async function loadSamples(db, projectId, windowSeconds, nowIso) {
    const endMs = Date.parse(nowIso)
    const startIso = new Date(endMs - windowSeconds * 1000).toISOString()
    const rows = await db.all(
      'SELECT * FROM velocity_sample WHERE project_id = ? AND sampled_at >= ? AND sampled_at <= ? ORDER BY sampled_at, id',
      [projectId, startIso, nowIso],
    )
    return rows.map((row) => ({
      id: Number(row.id),
      sampledAt: row.sampled_at,
      runningAgents: Number(row.running_agents),
      seats: parseJson(row.seats_json, []),
      source: row.source,
      createdAt: row.created_at,
    }))
  }

  async function insertSample(db, { projectId, runningAgents, seats, sampledAt, source, intervalSeconds, nowIso }) {
    const latest = await db.first('SELECT sampled_at FROM velocity_sample WHERE project_id = ? ORDER BY sampled_at DESC, id DESC LIMIT 1', [projectId])
    if (latest) {
      const delta = Date.parse(sampledAt) - Date.parse(latest.sampled_at)
      if (delta < intervalSeconds * 1000) {
        return { inserted: false, deduped: true, reason: 'within_sample_interval', intervalSeconds, lastSampledAt: latest.sampled_at }
      }
    }
    await db.run(
      'INSERT INTO velocity_sample (project_id, sampled_at, running_agents, seats_json, source, created_at) VALUES (?,?,?,?,?,?)',
      [projectId, sampledAt, runningAgents, JSON.stringify(seats ?? []), source, nowIso],
    )
    const row = await db.first('SELECT * FROM velocity_sample WHERE project_id = ? ORDER BY id DESC LIMIT 1', [projectId])
    return {
      inserted: true,
      intervalSeconds,
      sample: {
        id: Number(row.id),
        projectId: row.project_id,
        sampledAt: row.sampled_at,
        runningAgents: Number(row.running_agents),
        seats: parseJson(row.seats_json, []),
        source: row.source,
        createdAt: row.created_at,
      },
    }
  }

  function validateSample(sample, errors, { allowProjectFields = false } = {}) {
    const allowed = allowProjectFields ? ['projectId', 'runningAgents', 'seats', 'sampledAt', 'source'] : ['runningAgents', 'seats', 'sampledAt', 'source']
    const required = ['runningAgents']
    const keyCheck = checkKeys(sample, { required, allowed })
    for (const message of keyCheck.errors) errors.push(`sample: ${message}`)
    if (!isPlainObject(sample)) return null
    let runningAgents = null
    if (sample.runningAgents !== undefined) {
      if (!Number.isInteger(sample.runningAgents) || sample.runningAgents < 0 || sample.runningAgents > 64) {
        errors.push('sample.runningAgents must be an integer between 0 and 64')
      } else {
        runningAgents = sample.runningAgents
      }
    }
    let seats = []
    if (sample.seats !== undefined) {
      if (!Array.isArray(sample.seats) || sample.seats.length > 50 || sample.seats.some((seat) => !isPlainObject(seat))) {
        errors.push('sample.seats must be an array of at most 50 objects')
      } else {
        const serialized = JSON.stringify(sample.seats)
        if (serialized.length > MAX_JSON_FIELD_BYTES) errors.push('sample.seats is too large')
        else seats = sample.seats
      }
    }
    let sampledAt
    if (sample.sampledAt !== undefined) {
      sampledAt = isoOrNull(sample.sampledAt, 'sample.sampledAt', errors)
    }
    let source = 'host'
    if (sample.source !== undefined) {
      if (!singleLine(sample.source, 40)) errors.push('sample.source must be a single-line string of at most 40 characters')
      else source = sample.source.trim()
    }
    return { runningAgents, seats, sampledAt, source }
  }

  // -------------------------------------------------------------------------
  // Handlers
  // -------------------------------------------------------------------------
  async function handleBootstrap(request, env, db, url, nowIso) {
    const pilot = await readConfig(db, 'pilot_project_id', PILOT_PROJECT_ID)
    const pilotId = typeof pilot === 'string' && pilot.trim() ? pilot.trim() : PILOT_PROJECT_ID
    const projectId = (url.searchParams.get('projectId') || pilotId).trim()
    const project = await loadProject(db, projectId)
    if (!project) return fail(404, 'project_not_found', { projectId })
    const projectRows = await db.all('SELECT * FROM project ORDER BY name, id LIMIT 500')
    const taskRows = await db.all('SELECT project_id, status, COUNT(*) AS n FROM task GROUP BY project_id, status')
    const goalRows = await db.all('SELECT project_id, status, COUNT(*) AS n FROM goal GROUP BY project_id, status')
    const usageByProject = await loadProjectUsageSummaries(db)
    const taskByProject = new Map()
    for (const row of taskRows) {
      if (!taskByProject.has(row.project_id)) taskByProject.set(row.project_id, {})
      taskByProject.get(row.project_id)[row.status] = Number(row.n)
    }
    const goalByProject = new Map()
    for (const row of goalRows) {
      if (!goalByProject.has(row.project_id)) goalByProject.set(row.project_id, {})
      goalByProject.get(row.project_id)[row.status] = Number(row.n)
    }
    const items = projectRows.map((row) => {
      const taskStatuses = taskByProject.get(row.id) ?? {}
      const goalStatuses = goalByProject.get(row.id) ?? {}
      const tasks = Object.values(taskStatuses).reduce((sum, n) => sum + n, 0)
      const goals = Object.values(goalStatuses).reduce((sum, n) => sum + n, 0)
      const openTasks = ['assigned', 'in_progress', 'blocked', 'review'].reduce((sum, status) => sum + (taskStatuses[status] ?? 0), 0)
      const isPilot = row.id === pilotId
      return {
        id: row.id,
        name: row.name,
        slug: row.slug,
        description: row.description ?? null,
        owner: row.owner,
        status: row.status,
        revision: Number(row.revision),
        isPilot,
        isLegacy: !isPilot,
        counts: {
          goals,
          tasks,
          openTasks,
          assigned: taskStatuses.assigned ?? 0,
          inProgress: taskStatuses.in_progress ?? 0,
          review: taskStatuses.review ?? 0,
          blocked: taskStatuses.blocked ?? 0,
          done: taskStatuses.done ?? 0,
          cancelled: taskStatuses.cancelled ?? 0,
          archived: taskStatuses.archived ?? 0,
        },
        goalCount: goals,
        taskCount: tasks,
        openTaskCount: openTasks,
        usage: usageByProject.get(row.id) ?? emptyProjectUsageSummary(),
      }
    })
    items.sort((a, b) => (a.isPilot === b.isPilot
      ? (a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
      : (a.isPilot ? -1 : 1)))
    const seats = await loadSeats(db, projectId)
    const seatMap = new Map(seats.map((row) => [row.session_id, row]))
    const planning = await loadPlanning(db, seatMap, nowIso)
    return json(200, {
      ok: true,
      asOf: nowIso,
      projectId,
      activeProjectId: projectId,
      activeProject: project,
      pilotProjectId: pilotId,
      legacyProjectCount: items.filter((item) => item.isLegacy).length,
      projects: items,
      focus: await loadFocus(db, projectId),
      watch: await loadWatch(db),
      automation: await loadAutomation(db),
      roles: await loadRoles(db),
      planningAssignments: planning.items,
      openAssignmentCount: planning.openCount,
      definitions: {
        stages: [...PM_STAGES],
        stagesLine: [...PM_STAGES],
        claimTypes: [...PM_CLAIM_TYPES],
        claimStatuses: [...PM_CLAIM_STATUSES],
        confidences: [...PM_CONFIDENCES],
        knowledgeRelations: [...PM_KNOWLEDGE_RELATIONS],
        linkEntityTypes: [...PM_LINK_ENTITY_TYPES],
        goalStatuses: [...PM_GOAL_STATUSES],
        observedStatuses: [...PM_OBSERVED_STATUSES],
        commandTypes: [...PM_COMMAND_TYPES],
      },
    })
  }

  // Usage/cost telemetry (migration 0037): host-records DSH session usage events and
  // reads project totals, cost and breakdowns. Unpriced events are counted, never guessed.
  async function handleUsageRecord(request, env, db, url, nowIso, actor) {
    const parsed = await parseBody(request, USAGE_MAX_BODY_BYTES)
    if (parsed.error) return parsed.error
    const { errors, events } = validateUsageBatch(parsed.body)
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })
    // Every projectId in the batch must exist (batch order names the first unknown).
    // An orphaned usage_event row would be unreachable by GET /usage and bootstrap, so
    // reject the whole batch before inserting anything (the table FK is only a backstop).
    const projectIds = [...new Set(events.map((event) => event.projectId))]
    const knownRows = await db.all(
      `SELECT id FROM project WHERE id IN (${projectIds.map(() => '?').join(', ')})`,
      projectIds,
    )
    const knownProjectIds = new Set(knownRows.map((row) => row.id))
    const unknownProjectId = projectIds.find((projectId) => !knownProjectIds.has(projectId))
    if (unknownProjectId !== undefined) return fail(404, 'project_not_found', { projectId: unknownProjectId })
    let inserted = 0
    for (const event of events) {
      const result = await db.run(
        `INSERT INTO usage_event (id, session_id, agent_id, role_id, project_id, provider, model, occurred_at,
           input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens,
           cost_usd, source, recorded_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO NOTHING`,
        [
          event.id, event.sessionId, event.agentId, event.roleId, event.projectId, event.provider, event.model,
          event.occurredAt, event.inputTokens, event.outputTokens, event.cacheReadTokens, event.cacheWriteTokens,
          event.reasoningTokens, event.totalTokens, event.costUsd, event.source, nowIso,
        ],
      )
      const changes = Number(result?.changes ?? result?.meta?.changes ?? result?.rowsWritten ?? result?.meta?.rows_written ?? 0)
      if (changes > 0) inserted += 1
    }
    return json(200, {
      ok: true,
      accepted: events.length,
      inserted,
      duplicates: events.length - inserted,
    })
  }

  async function handleUsageGet(request, env, db, url, nowIso) {
    const pilot = await readConfig(db, 'pilot_project_id', PILOT_PROJECT_ID)
    const projectId = (url.searchParams.get('projectId') || (typeof pilot === 'string' && pilot) || PILOT_PROJECT_ID).trim()
    const window = usageWindowParam(url)
    if (window.error) return fail(400, 'validation_failed', { errors: [window.error] })
    const project = await loadProject(db, projectId)
    if (!project) return fail(404, 'project_not_found', { projectId })
    const usage = await loadUsageSummary(db, projectId, window.value, nowIso)
    return json(200, {
      ok: true,
      projectId,
      windowSeconds: window.value,
      asOf: nowIso,
      tracked: true,
      usage,
    })
  }

  async function handleDashboard(request, env, db, url, nowIso) {
    const pilot = await readConfig(db, 'pilot_project_id', PILOT_PROJECT_ID)
    const projectId = (url.searchParams.get('projectId') || (typeof pilot === 'string' && pilot) || PILOT_PROJECT_ID).trim()
    const window = windowParam(url)
    if (window.error) return fail(400, 'validation_failed', { errors: [window.error] })
    const windowSeconds = window.value
    const limit = limitParam(url, 100, MAX_LIMIT)
    const offset = offsetParam(url)
    if (limit.error || offset.error) return fail(400, 'validation_failed', { errors: [limit.error ?? offset.error] })
    const listLimit = limit.value
    const listOffset = offset.value
    const page = (items) => {
      const total = items.length
      const slice = items.slice(listOffset, listOffset + listLimit)
      return { items: slice, total, returned: slice.length, hasMore: listOffset + listLimit < total, offset: listOffset, limit: listLimit }
    }
    const project = await loadProject(db, projectId)
    if (!project) return fail(404, 'project_not_found', { projectId })
    clockIso = nowIso

    const focus = await loadFocus(db, projectId)
    const seatRows = await loadSeats(db, projectId)
    const seats = new Map(seatRows.map((row) => [row.session_id, row]))
    const team = seatRows.map(seatApi)
    const teamCounts = { total: team.length, active: 0, paused: 0, running: 0, idle: 0, offline: 0, unknown: 0, effective: {} }
    for (const seat of team) {
      if (seat.controlState === 'active') teamCounts.active += 1
      else teamCounts.paused += 1
      teamCounts[seat.observedStatus] = (teamCounts[seat.observedStatus] ?? 0) + 1
      teamCounts.effective[seat.effectiveStatus] = (teamCounts.effective[seat.effectiveStatus] ?? 0) + 1
    }
    const statMaps = await loadTaskStatMaps(db, projectId)
    const tasks = await loadTasks(db, projectId, seats, statMaps.byTask)
    const { goals, goalCounts } = await loadGoals(db, projectId, tasks)
    const setting = await loadVelocitySetting(db, projectId)
    const samples = await loadSamples(db, projectId, windowSeconds, nowIso)
    const observed = computeObserved(samples, setting, nowIso, windowSeconds)
    const links = await loadLinks(db, projectId)
    const knowledgeRaw = await loadKnowledge(env, db, projectId, {})
    const { claims, claimCounts } = await loadClaims(db, projectId, links)
    const approvals = await loadApprovals(db, projectId)
    const validatedTaskCount = tasks.filter((task) => task.validated).length
    const doneTaskCount = tasks.filter((task) => task.status === 'done').length
    const rewards = await loadRewards(db, projectId, { validatedTaskCount, doneTaskCount })
    const automation = await loadAutomation(db)
    const watch = await loadWatch(db)
    const roles = await loadRoles(db)
    const planning = await loadPlanning(db, seats, nowIso)

    const overdueGoalIds = []
    const goalTimeline = goals.map((goal) => {
      const overdue = Boolean(goal.targetAt && goal.targetAt < nowIso && !['done', 'cancelled', 'archived'].includes(goal.status))
      if (overdue) overdueGoalIds.push(goal.id)
      return { id: goal.id, title: goal.title, targetAt: goal.targetAt, status: goal.status, overdue }
    })
    const overdueTaskIds = []
    const taskTimeline = tasks.map((task) => {
      const overdue = Boolean(task.dueAt && task.dueAt < nowIso && !['done', 'cancelled', 'archived'].includes(task.status))
      if (overdue) overdueTaskIds.push(task.id)
      return { id: task.id, title: task.title, dueAt: task.dueAt, status: task.status, ownerSession: task.ownerSession, overdue }
    })

    const tasksPage = page(tasks)
    const goalsPage = page(goals)
    const claimsPage = page(claims)
    const planningPage = page(planning.items)
    const goalTimelinePage = page(goalTimeline)
    const taskTimelinePage = page(taskTimeline)

    return json(200, {
      ok: true,
      asOf: nowIso,
      projectId,
      windowSeconds,
      project,
      focus,
      goals: goalsPage.items,
      goalCounts,
      tasks: tasksPage.items,
      taskCounts: taskCounts(tasks),
      evidenceCounts: statMaps.evidenceCounts,
      team,
      teamCounts,
      velocity: { setting, observed },
      approvals,
      claims: claimsPage.items,
      claimCounts,
      knowledge: {
        available: knowledgeRaw.available,
        error: knowledgeRaw.error,
        graph: knowledgeRaw.graph,
        links: knowledgeRaw.links,
        nodes: knowledgeRaw.nodes,
        claims: [],
      },
      rewards,
      automation,
      watch,
      timeline: {
        asOf: nowIso,
        overdue: { goals: overdueGoalIds.length, tasks: overdueTaskIds.length },
        goals: goalTimelinePage.items,
        tasks: taskTimelinePage.items,
      },
      roles,
      planningAssignments: planningPage.items,
      openAssignmentCount: planning.openCount,
      pagination: {
        tasks: { total: tasksPage.total, returned: tasksPage.returned, hasMore: tasksPage.hasMore, offset: tasksPage.offset, limit: tasksPage.limit },
        goals: { total: goalsPage.total, returned: goalsPage.returned, hasMore: goalsPage.hasMore, offset: goalsPage.offset, limit: goalsPage.limit },
        claims: { total: claimsPage.total, returned: claimsPage.returned, hasMore: claimsPage.hasMore, offset: claimsPage.offset, limit: claimsPage.limit },
        planningAssignments: { total: planningPage.total, returned: planningPage.returned, hasMore: planningPage.hasMore, offset: planningPage.offset, limit: planningPage.limit },
      },
    })
  }

  async function handleFocus(request, env, db, url, nowIso, actor) {
    if (request.headers.get('x-owner-approval') !== 'rt/owner') return fail(403, 'owner_approval_required')
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    const keyCheck = checkKeys(body, {
      required: ['projectId', 'stage', 'objective'],
      allowed: ['projectId', 'stage', 'objective', 'activeGoalId', 'successCriteria', 'knowledgeRefs', 'setBy', 'expectedRevision'],
    })
    const errors = [...keyCheck.errors]
    if (body.projectId !== undefined && !singleLine(body.projectId, 64)) errors.push('projectId must be a non-empty string of at most 64 characters')
    const normalizedStage = body.stage !== undefined ? normalizePmStage(body.stage) : undefined
    if (body.stage !== undefined && !PM_STAGES.includes(normalizedStage)) errors.push(`stage must be one of: ${PM_STAGES.join(', ')}`)
    if (body.objective !== undefined && !multiLine(body.objective, 400)) errors.push('objective must be a non-empty string of at most 400 characters')
    let activeGoalId
    if (has(body, 'activeGoalId')) {
      if (body.activeGoalId === null) activeGoalId = null
      else if (!singleLine(body.activeGoalId, 64)) errors.push('activeGoalId must be a non-empty string of at most 64 characters or null')
      else activeGoalId = body.activeGoalId.trim()
    }
    let successCriteria
    if (body.successCriteria !== undefined) successCriteria = criteriaOrNull(body.successCriteria, 'successCriteria', errors, { maxItems: 20 })
    let knowledgeRefs
    if (body.knowledgeRefs !== undefined) knowledgeRefs = refsOrNull(body.knowledgeRefs, 'knowledgeRefs', errors, { maxItems: 30, maxLength: 200 })
    if (body.setBy !== undefined && !singleLine(body.setBy, 120)) errors.push('setBy must be a single-line string of at most 120 characters')
    if (body.expectedRevision !== undefined && (!Number.isInteger(body.expectedRevision) || body.expectedRevision < 1)) errors.push('expectedRevision must be a positive integer')
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })

    const projectId = body.projectId.trim()
    const project = await loadProject(db, projectId)
    if (!project) return fail(404, 'project_not_found', { projectId })
    const pilotError = await pilotOnlyError(db, projectId)
    if (pilotError) return pilotError
    const existing = await db.first('SELECT * FROM project_focus WHERE project_id = ?', [projectId])
    if (existing && body.expectedRevision !== undefined && body.expectedRevision !== Number(existing.revision)) {
      return fail(409, 'cas_conflict', { current: { revision: Number(existing.revision) } })
    }
    if (activeGoalId !== undefined && activeGoalId !== null) {
      const goal = await db.first('SELECT id, project_id FROM goal WHERE id = ?', [activeGoalId])
      if (!goal) return fail(404, 'goal_not_found', { goalId: activeGoalId })
      if (goal.project_id !== projectId) return fail(400, 'validation_failed', { errors: [`activeGoalId ${activeGoalId} does not belong to project ${projectId}`] })
    }
    const setBy = actor || (typeof body.setBy === 'string' && body.setBy.trim()) || 'rt/owner'
    const nextSuccess = successCriteria ?? parseJson(existing?.success_criteria_json, [])
    const nextRefs = knowledgeRefs ?? parseJson(existing?.knowledge_refs_json, [])
    const nextGoal = activeGoalId !== undefined ? activeGoalId : (existing?.active_goal_id ?? null)
    const objective = body.objective.trim()
    const stage = normalizedStage
    if (existing) {
      await db.run(
        `UPDATE project_focus SET objective = ?, stage = ?, active_goal_id = ?, success_criteria_json = ?, knowledge_refs_json = ?, set_by = ?, set_at = ?, revision = revision + 1
         WHERE project_id = ?`,
        [objective, stage, nextGoal, JSON.stringify(nextSuccess), JSON.stringify(nextRefs), setBy, nowIso, projectId],
      )
    } else {
      await db.run(
        `INSERT INTO project_focus (project_id, objective, stage, active_goal_id, success_criteria_json, knowledge_refs_json, set_by, set_at, revision)
         VALUES (?,?,?,?,?,?,?,?,1)`,
        [projectId, objective, stage, nextGoal, JSON.stringify(nextSuccess), JSON.stringify(nextRefs), setBy, nowIso],
      )
    }
    return json(200, { ok: true, focus: await loadFocus(db, projectId), created: !existing })
  }

  async function handleVelocity(request, env, db, url, nowIso, actor) {
    if (request.headers.get('x-owner-approval') !== 'rt/owner') return fail(403, 'owner_approval_required')
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    const keyCheck = checkKeys(body, {
      required: ['projectId', 'maxAgents', 'targetAverageAgents', 'targetUtilization', 'measurementWindowSeconds'],
      allowed: ['projectId', 'maxAgents', 'targetAverageAgents', 'targetUtilization', 'measurementWindowSeconds', 'singleThreadReason', 'capacitySource', 'setBy', 'expectedRevision'],
    })
    const errors = [...keyCheck.errors]
    if (body.projectId !== undefined && !singleLine(body.projectId, 64)) errors.push('projectId must be a non-empty string of at most 64 characters')
    const maxAgents = body.maxAgents
    const targetAverage = body.targetAverageAgents
    const targetUtilization = body.targetUtilization
    const windowSeconds = body.measurementWindowSeconds
    if (maxAgents !== undefined && (!Number.isInteger(maxAgents) || maxAgents < 1 || maxAgents > 16)) errors.push('maxAgents must be an integer between 1 and 16')
    if (targetAverage !== undefined) {
      if (typeof targetAverage !== 'number' || !Number.isFinite(targetAverage) || targetAverage < 0) errors.push('targetAverageAgents must be a number >= 0')
      else if (Number.isInteger(maxAgents) && targetAverage > maxAgents) errors.push('targetAverageAgents must be <= maxAgents')
    }
    if (targetUtilization !== undefined && (typeof targetUtilization !== 'number' || !Number.isFinite(targetUtilization) || targetUtilization < 0 || targetUtilization > 1)) {
      errors.push('targetUtilization must be a number between 0 and 1')
    }
    if (windowSeconds !== undefined && (!Number.isInteger(windowSeconds) || windowSeconds < 60)) errors.push('measurementWindowSeconds must be an integer >= 60')
    let singleThreadReason
    if (has(body, 'singleThreadReason')) {
      if (body.singleThreadReason !== null && !multiLine(body.singleThreadReason, 300)) errors.push('singleThreadReason must be a non-empty string of at most 300 characters or null')
      else singleThreadReason = body.singleThreadReason === null ? null : body.singleThreadReason.trim()
    }
    if (body.capacitySource !== undefined && !singleLine(body.capacitySource, 120)) errors.push('capacitySource must be a single-line string of at most 120 characters')
    if (body.setBy !== undefined && !singleLine(body.setBy, 120)) errors.push('setBy must be a single-line string of at most 120 characters')
    if (body.expectedRevision !== undefined && (!Number.isInteger(body.expectedRevision) || body.expectedRevision < 1)) errors.push('expectedRevision must be a positive integer')
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })

    const projectId = body.projectId.trim()
    const project = await loadProject(db, projectId)
    if (!project) return fail(404, 'project_not_found', { projectId })
    const pilotError = await pilotOnlyError(db, projectId)
    if (pilotError) return pilotError
    const existing = await db.first('SELECT * FROM velocity_setting WHERE project_id = ?', [projectId])
    if (existing && body.expectedRevision !== undefined && body.expectedRevision !== Number(existing.revision)) {
      return fail(409, 'cas_conflict', { current: { revision: Number(existing.revision) } })
    }
    const capacitySource = body.capacitySource ? body.capacitySource.trim() : (existing?.capacity_source ?? 'owner')
    const reason = singleThreadReason !== undefined ? singleThreadReason : (existing?.single_thread_reason ?? null)
    const setBy = actor || (typeof body.setBy === 'string' && body.setBy.trim()) || 'rt/owner'
    if (existing) {
      await db.run(
        `UPDATE velocity_setting SET max_agents = ?, target_average_agents = ?, target_utilization = ?, measurement_window_seconds = ?, single_thread_reason = ?, capacity_source = ?, set_by = ?, set_at = ?, revision = revision + 1
         WHERE project_id = ?`,
        [maxAgents, targetAverage, targetUtilization, windowSeconds, reason, capacitySource, setBy, nowIso, projectId],
      )
    } else {
      await db.run(
        `INSERT INTO velocity_setting (project_id, max_agents, target_average_agents, target_utilization, measurement_window_seconds, single_thread_reason, capacity_source, set_by, set_at, revision)
         VALUES (?,?,?,?,?,?,?,?,?,1)`,
        [projectId, maxAgents, targetAverage, targetUtilization, windowSeconds, reason, capacitySource, setBy, nowIso],
      )
    }
    return json(200, { ok: true, velocity: await loadVelocitySetting(db, projectId), created: !existing })
  }

  async function handleGoal(request, env, db, url, nowIso, actor) {
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    const keyCheck = checkKeys(body, {
      required: ['projectId'],
      allowed: ['id', 'projectId', 'title', 'targetAt', 'description', 'status', 'successCriteria', 'parentGoalId', 'expectedRevision'],
    })
    const errors = [...keyCheck.errors]
    if (body.projectId !== undefined && !singleLine(body.projectId, 64)) errors.push('projectId must be a non-empty string of at most 64 characters')
    let id
    if (body.id !== undefined) {
      if (!singleLine(body.id, 64) || !ID_PATTERN.test(body.id.trim())) errors.push('id must be 1-64 characters of letters, digits, . _ : -')
      else id = body.id.trim()
    }
    if (body.title !== undefined && !singleLine(body.title, 200)) errors.push('title must be a single-line string of at most 200 characters')
    let description
    if (has(body, 'description')) {
      if (body.description !== null && !multiLine(body.description, 1000)) errors.push('description must be a string of at most 1000 characters or null')
      else description = body.description === null ? null : body.description.trim()
    }
    if (body.status !== undefined && !PM_GOAL_STATUSES.includes(body.status)) errors.push(`status must be one of: ${PM_GOAL_STATUSES.join(', ')}`)
    if (body.expectedRevision !== undefined && (!Number.isInteger(body.expectedRevision) || body.expectedRevision < 1)) errors.push('expectedRevision must be a positive integer')
    let targetAt
    if (body.targetAt !== undefined) targetAt = isoOrNull(body.targetAt, 'targetAt', errors)
    let successCriteria
    if (body.successCriteria !== undefined) successCriteria = criteriaOrNull(body.successCriteria, 'successCriteria', errors, { maxItems: 20 })
    let parentGoalId
    if (has(body, 'parentGoalId')) {
      if (body.parentGoalId === null) parentGoalId = null
      else if (!singleLine(body.parentGoalId, 64)) errors.push('parentGoalId must be a non-empty string of at most 64 characters or null')
      else parentGoalId = body.parentGoalId.trim()
    }
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })

    const projectId = body.projectId.trim()
    const project = await loadProject(db, projectId)
    if (!project) return fail(404, 'project_not_found', { projectId })
    const pilotError = await pilotOnlyError(db, projectId)
    if (pilotError) return pilotError
    const existing = id ? await db.first('SELECT * FROM goal WHERE id = ?', [id]) : null
    if (existing && existing.project_id !== projectId) {
      return fail(400, 'validation_failed', { errors: [`goal ${id} belongs to project ${existing.project_id}, not ${projectId}`] })
    }
    if (existing) {
      if (body.expectedRevision === undefined) return fail(400, 'validation_failed', { errors: ['expectedRevision is required when updating an existing goal'] })
      if (body.expectedRevision !== Number(existing.revision)) return fail(409, 'cas_conflict', { current: { revision: Number(existing.revision) } })
    } else {
      const missing = []
      if (body.title === undefined) missing.push('title is required when creating a goal')
      if (body.targetAt === undefined) missing.push('targetAt is required when creating a goal')
      if (missing.length > 0) return fail(400, 'validation_failed', { errors: missing })
    }
    const title = body.title !== undefined ? body.title.trim() : existing.title
    const nextDescription = description !== undefined ? description : (existing?.description ?? null)
    const status = body.status !== undefined ? body.status : (existing?.status ?? 'active')
    const nextTargetAt = targetAt !== undefined ? targetAt : (existing?.target_at ?? null)
    if (!nextTargetAt) return fail(400, 'validation_failed', { errors: ['targetAt is required'] })
    const nextCriteria = successCriteria !== undefined ? successCriteria : parseJson(existing?.success_criteria_json, [])
    const nextParent = parentGoalId !== undefined ? parentGoalId : (existing?.parent_goal_id ?? null)
    if (nextParent !== null) {
      if (id && nextParent === id) return fail(400, 'validation_failed', { errors: ['parentGoalId must not be the goal itself'] })
      const parent = await db.first('SELECT id, project_id FROM goal WHERE id = ?', [nextParent])
      if (!parent) return fail(404, 'goal_not_found', { goalId: nextParent })
      if (parent.project_id !== projectId) return fail(400, 'validation_failed', { errors: [`parentGoalId ${nextParent} does not belong to project ${projectId}`] })
    }
    let goalId = id ?? await nextId(db, 'goal', 'G')
    if (existing) {
      const startedAt = existing.started_at ?? (status === 'active' || status === 'done' || status === 'blocked' ? nowIso : null)
      const completedAt = status === 'done' ? (existing.completed_at ?? nowIso) : null
      const updated = await db.run(
        `UPDATE goal SET title = ?, description = ?, status = ?, parent_goal_id = ?, target_at = ?, started_at = ?, completed_at = ?, success_criteria_json = ?, revision = revision + 1, updated_at = ?
         WHERE id = ? AND revision = ?`,
        [title, nextDescription, status, nextParent, nextTargetAt, startedAt, completedAt, JSON.stringify(nextCriteria), nowIso, goalId, Number(existing.revision)],
      )
      if (updated.changes !== 1) {
        const current = await db.first('SELECT revision FROM goal WHERE id = ?', [goalId])
        return fail(409, 'cas_conflict', { current: { revision: current ? Number(current.revision) : null } })
      }
    } else {
      const startedAt = status === 'active' || status === 'done' || status === 'blocked' ? nowIso : null
      const completedAt = status === 'done' ? nowIso : null
      if (!id) {
        // Collision-safe auto id: recompute after a concurrent insert, retry on constraint.
        let inserted = false
        for (let attempt = 0; attempt < 5 && !inserted; attempt += 1) {
          goalId = await nextId(db, 'goal', 'G')
          try {
            await db.run(
              `INSERT INTO goal (id, project_id, parent_goal_id, title, description, status, revision, created_at, updated_at, target_at, started_at, completed_at, success_criteria_json)
               VALUES (?,?,?,?,?,?,1,?,?,?,?,?,?)`,
              [goalId, projectId, nextParent, title, nextDescription, status, nowIso, nowIso, nextTargetAt, startedAt, completedAt, JSON.stringify(nextCriteria)],
            )
            inserted = true
          } catch (error) {
            if (!isConstraintError(error)) throw error
          }
        }
        if (!inserted) return fail(409, 'goal_id_conflict', { projectId })
      } else {
        const taken = await db.first('SELECT id FROM goal WHERE id = ?', [goalId])
        if (taken) return fail(409, 'goal_exists', { goalId })
        await db.run(
          `INSERT INTO goal (id, project_id, parent_goal_id, title, description, status, revision, created_at, updated_at, target_at, started_at, completed_at, success_criteria_json)
           VALUES (?,?,?,?,?,?,1,?,?,?,?,?,?)`,
          [goalId, projectId, nextParent, title, nextDescription, status, nowIso, nowIso, nextTargetAt, startedAt, completedAt, JSON.stringify(nextCriteria)],
        )
      }
    }
    const row = await db.first('SELECT * FROM goal WHERE id = ?', [goalId])
    const taskRows = await db.all('SELECT status FROM task WHERE goal_id = ?', [goalId])
    const counts = { ...EMPTY_TASK_COUNTS }
    for (const task of taskRows) addTaskCount(counts, task.status)
    return json(existing ? 200 : 201, { ok: true, goal: goalApi(row, counts), created: !existing })
  }

  async function handleTask(request, env, db, url, nowIso, actor) {
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    const keyCheck = checkKeys(body, {
      required: ['projectId', 'goalId', 'title', 'role', 'goalText', 'acceptance', 'dueAt'],
      allowed: ['id', 'projectId', 'goalId', 'title', 'role', 'roleId', 'stageId', 'goalText', 'brief', 'acceptance', 'knowledgeRefs', 'dueAt', 'ownerSession', 'autoAssign'],
    })
    const errors = [...keyCheck.errors]
    if (body.projectId !== undefined && !singleLine(body.projectId, 64)) errors.push('projectId must be a non-empty string of at most 64 characters')
    if (body.goalId !== undefined && !singleLine(body.goalId, 64)) errors.push('goalId must be a non-empty string of at most 64 characters')
    if (body.title !== undefined && !singleLine(body.title, 200)) errors.push('title must be a single-line string of at most 200 characters')
    if (body.role !== undefined && !singleLine(body.role, 80)) errors.push('role must be a single-line string of at most 80 characters')
    if (body.roleId !== undefined && body.roleId !== null && !singleLine(body.roleId, 80)) errors.push('roleId must be a single-line string of at most 80 characters or null')
    if (body.goalText !== undefined && !multiLine(body.goalText, 2000)) errors.push('goalText must be a non-empty string of at most 2000 characters')
    if (body.brief !== undefined && !multiLine(body.brief, 1000)) errors.push('brief must be a non-empty string of at most 1000 characters')
    if (body.ownerSession !== undefined && body.ownerSession !== null && !singleLine(body.ownerSession, 120)) errors.push('ownerSession must be a single-line string of at most 120 characters or null')
    if (body.autoAssign !== undefined && typeof body.autoAssign !== 'boolean') errors.push('autoAssign must be a boolean')
    let id
    if (body.id !== undefined) {
      if (!singleLine(body.id, 64) || !ID_PATTERN.test(body.id.trim())) errors.push('id must be 1-64 characters of letters, digits, . _ : -')
      else id = body.id.trim()
    }
    let acceptance
    if (body.acceptance !== undefined) acceptance = acceptanceOrNull(body.acceptance, 'acceptance', errors, { maxItems: 20 })
    let knowledgeRefs
    if (body.knowledgeRefs !== undefined) knowledgeRefs = refsOrNull(body.knowledgeRefs, 'knowledgeRefs', errors, { maxItems: 30, maxLength: 200 })
    let dueAt
    if (body.dueAt !== undefined) dueAt = isoOrNull(body.dueAt, 'dueAt', errors)
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })

    const projectId = body.projectId.trim()
    const project = await loadProject(db, projectId)
    if (!project) return fail(404, 'project_not_found', { projectId })
    const pilotError = await pilotOnlyError(db, projectId)
    if (pilotError) return pilotError
    const goal = await db.first('SELECT id, project_id FROM goal WHERE id = ?', [body.goalId.trim()])
    if (!goal) return fail(404, 'goal_not_found', { goalId: body.goalId.trim() })
    if (goal.project_id !== projectId) return fail(400, 'validation_failed', { errors: [`goalId ${goal.id} does not belong to project ${projectId}`] })
    let stageId = null
    if (has(body, 'stageId')) {
      if (body.stageId === null) stageId = null
      else if (!singleLine(body.stageId, 64)) return fail(400, 'validation_failed', { errors: ['stageId must be a non-empty string of at most 64 characters or null'] })
      else {
        const stage = await db.first('SELECT id FROM stage WHERE id = ?', [body.stageId.trim()])
        if (!stage) return fail(404, 'stage_not_found', { stageId: body.stageId.trim() })
        stageId = body.stageId.trim()
      }
    }
    const focus = await db.first('SELECT project_id FROM project_focus WHERE project_id = ?', [projectId])
    if (!focus) return fail(409, 'focus_required', { projectId, hint: 'POST /api/pm/focus before creating pilot tasks' })

    const role = body.role.trim()
    const roleId = typeof body.roleId === 'string' && body.roleId.trim() ? body.roleId.trim() : null
    const ownerProvided = typeof body.ownerSession === 'string' && body.ownerSession.trim() ? body.ownerSession.trim() : null
    let seatRow = null
    let ownerSession = null
    let autoAssigned = false
    let reason
    if (ownerProvided) {
      ownerSession = ownerProvided
      seatRow = await loadSeatBySession(db, ownerProvided)
      reason = 'owner_session_supplied'
    } else if (body.autoAssign === false) {
      reason = 'auto_assign_disabled'
    } else {
      const roleKeys = [...new Set([role, roleId].filter(Boolean))]
      const placeholders = roleKeys.map(() => '?').join(',')
      seatRow = await db.first(
        `SELECT * FROM agent_session
         WHERE project_id = ? AND control_state = 'active' AND role_id IN (${placeholders})
         ORDER BY CASE WHEN last_seen_at IS NULL THEN 0 ELSE 1 END, last_seen_at ASC, session_id ASC
         LIMIT 1`,
        [projectId, ...roleKeys],
      )
      if (seatRow) {
        ownerSession = seatRow.session_id
        autoAssigned = true
        reason = 'auto_assigned'
      } else {
        reason = 'no_matching_seat'
      }
    }
    const insertTaskRow = async (rowId) => db.run(
      `INSERT INTO task (id, project_id, goal_id, parent_task_id, stage_id, title, brief, role, role_id, role_version, inputs_json, goal_text, tasks_json, acceptance, fallback, owner_session, status, dependencies_json, revision, created_at, updated_at, submitted_at, done_at, due_at, started_at, acceptance_json, knowledge_refs_json)
       VALUES (?,?,?,NULL,?,?,?,?,?,NULL,'[]',?,'[]',NULL,NULL,?,'assigned','[]',1,?,?,NULL,NULL,?,NULL,?,?)`,
      [rowId, projectId, goal.id, stageId, body.title.trim(), typeof body.brief === 'string' ? body.brief.trim() : '', role, roleId, body.goalText.trim(), ownerSession, nowIso, nowIso, dueAt, JSON.stringify(acceptance), JSON.stringify(knowledgeRefs ?? [])],
    )
    let taskId = id ?? await nextId(db, 'task', 'T')
    if (!id) {
      // Collision-safe auto id: recompute after a concurrent insert, retry on constraint.
      let inserted = false
      for (let attempt = 0; attempt < 5 && !inserted; attempt += 1) {
        taskId = await nextId(db, 'task', 'T')
        try { await insertTaskRow(taskId); inserted = true } catch (error) { if (!isConstraintError(error)) throw error }
      }
      if (!inserted) return fail(409, 'task_id_conflict', { projectId })
    } else {
      const taken = await db.first('SELECT id FROM task WHERE id = ?', [taskId])
      if (taken) return fail(409, 'task_exists', { taskId })
      await insertTaskRow(taskId)
    }
    const row = await db.first('SELECT * FROM task WHERE id = ?', [taskId])
    const seatMap = await loadSeatMap(db, projectId)
    const stats = await taskStatsFor(db, taskId)
    return json(201, {
      ok: true,
      task: taskApi(row, seatMap, stats),
      assignment: {
        autoAssigned,
        ownerSession,
        seat: seatRow ? seatApi(seatRow) : null,
        reason,
      },
    })
  }

  async function loadSeatMap(db, projectId) {
    const rows = await db.all('SELECT * FROM agent_session WHERE project_id = ? ORDER BY role_id, session_id', [projectId])
    return new Map(rows.map((row) => [row.session_id, row]))
  }

  async function handleTaskAssign(request, env, db, url, nowIso, actor) {
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    const keyCheck = checkKeys(body, {
      required: ['taskId', 'ownerSession', 'expectedRevision'],
      allowed: ['taskId', 'ownerSession', 'expectedRevision'],
    })
    const errors = [...keyCheck.errors]
    if (body.taskId !== undefined && !singleLine(body.taskId, 64)) errors.push('taskId must be a non-empty string of at most 64 characters')
    if (body.ownerSession !== undefined && !singleLine(body.ownerSession, 120)) errors.push('ownerSession must be a single-line string of at most 120 characters')
    if (body.expectedRevision !== undefined && (!Number.isInteger(body.expectedRevision) || body.expectedRevision < 1)) errors.push('expectedRevision must be a positive integer')
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })

    const taskId = body.taskId.trim()
    const ownerSession = body.ownerSession.trim()
    const task = await db.first('SELECT * FROM task WHERE id = ?', [taskId])
    if (!task) return fail(404, 'task_not_found', { taskId })
    const pilotError = await pilotOnlyError(db, task.project_id)
    if (pilotError) return pilotError
    if (['done', 'cancelled', 'archived'].includes(task.status)) {
      return fail(409, 'task_terminal', { taskId, current: { status: task.status, revision: Number(task.revision) } })
    }
    if (Number(task.revision) !== body.expectedRevision) {
      return fail(409, 'cas_conflict', { current: { status: task.status, revision: Number(task.revision) } })
    }
    const updated = await db.run(
      'UPDATE task SET owner_session = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?',
      [ownerSession, nowIso, taskId, body.expectedRevision],
    )
    if (updated.changes !== 1) {
      const current = await db.first('SELECT status, revision FROM task WHERE id = ?', [taskId])
      return fail(409, 'cas_conflict', { current: current ? { status: current.status, revision: Number(current.revision) } : null })
    }
    // Propagate the ownership change to every planning assignment linked to this
    // task (via a `pm-task:<id>` input) so task.owner_session and the assignment
    // owner cannot drift apart. Previously task/assign updated only the task row,
    // leaving the assignments owned by the previous session (claim/artifact then
    // refused with "belongs to another session").
    const linkedAssignments = await findTaskAssignments(db, taskId)
    for (const a of linkedAssignments) {
      await db.run(
        'UPDATE planning_assignments SET owner_session = ?, updated_at = ? WHERE id = ?',
        [ownerSession, nowIso, a.id],
      )
    }
    const eventId = `be_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
    await db.run(
      `INSERT INTO board_event (id, entity_type, entity_id, event_type, actor, actor_session, at, revision_before, revision_after, before_json, after_json)
       VALUES (?, 'task', ?, 'assigned', ?, ?, ?, ?, ?, ?, ?)`,
      [
        eventId,
        taskId,
        actor || 'pm-api',
        ownerSession,
        nowIso,
        Number(task.revision),
        Number(task.revision) + 1,
        JSON.stringify({ owner_session: task.owner_session ?? null }),
        JSON.stringify({ owner_session: ownerSession, project_id: task.project_id, status: task.status, role: task.role ?? null, role_id: task.role_id ?? null }),
      ],
    )
    const row = await db.first('SELECT * FROM task WHERE id = ?', [taskId])
    const seatMap = await loadSeatMap(db, task.project_id)
    const stats = await taskStatsFor(db, taskId)
    return json(200, {
      ok: true,
      task: taskApi(row, seatMap, stats),
      assignment: {
        ownerSession,
        previousOwnerSession: task.owner_session ?? null,
        revision: Number(row.revision),
        eventId,
      },
    })
  }

  async function handleEvidence(request, env, db, url, nowIso, actor) {
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    const keyCheck = checkKeys(body, {
      required: ['kind', 'digest'],
      allowed: ['id', 'taskId', 'goalId', 'kind', 'path', 'digest', 'producedBy', 'verification', 'reviewerRef'],
    })
    const errors = [...keyCheck.errors]
    let id
    if (body.id !== undefined) {
      if (!singleLine(body.id, 64) || !ID_PATTERN.test(body.id.trim())) errors.push('id must be 1-64 characters of letters, digits, . _ : -')
      else id = body.id.trim()
    }
    const taskId = body.taskId === undefined || body.taskId === null ? null : body.taskId
    const goalId = body.goalId === undefined || body.goalId === null ? null : body.goalId
    if (taskId === null && goalId === null) errors.push('one of taskId or goalId is required')
    if (taskId !== null && !singleLine(taskId, 64)) errors.push('taskId must be a non-empty string of at most 64 characters')
    if (goalId !== null && !singleLine(goalId, 64)) errors.push('goalId must be a non-empty string of at most 64 characters')
    if (body.kind !== undefined && !singleLine(body.kind, 60)) errors.push('kind must be a single-line string of at most 60 characters')
    let path = null
    if (has(body, 'path') && body.path !== null) {
      if (!singleLine(body.path, 500)) errors.push('path must be a single-line string of at most 500 characters or null')
      else path = body.path.trim()
    }
    if (body.digest !== undefined && (typeof body.digest !== 'string' || !DIGEST_PATTERN.test(body.digest))) {
      errors.push('digest must be a 64-character lowercase hex sha256')
    }
    let verification = 'unverified'
    if (body.verification !== undefined) {
      if (!PM_EVIDENCE_VERIFICATIONS.includes(body.verification)) errors.push('verification must be one of: unverified, verified, failed')
      else verification = body.verification
    }
    if (body.producedBy !== undefined && !singleLine(body.producedBy, 120)) errors.push('producedBy must be a single-line string of at most 120 characters')
    let reviewerRef = null
    if (has(body, 'reviewerRef') && body.reviewerRef !== null) {
      if (!singleLine(body.reviewerRef, 200)) errors.push('reviewerRef must be a single-line string of at most 200 characters or null')
      else reviewerRef = body.reviewerRef.trim()
    }
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })

    let taskRow = null
    let goalRow = null
    if (taskId) {
      taskRow = await db.first('SELECT id, project_id FROM task WHERE id = ?', [taskId.trim()])
      if (!taskRow) return fail(404, 'task_not_found', { taskId: taskId.trim() })
    }
    if (goalId) {
      goalRow = await db.first('SELECT id, project_id FROM goal WHERE id = ?', [goalId.trim()])
      if (!goalRow) return fail(404, 'goal_not_found', { goalId: goalId.trim() })
    }
    if (taskRow && goalRow && taskRow.project_id !== goalRow.project_id) {
      return fail(400, 'validation_failed', { errors: [`taskId ${taskRow.id} and goalId ${goalRow.id} belong to different projects`] })
    }
    const evidenceProject = taskRow?.project_id ?? goalRow?.project_id
    const pilotError = await pilotOnlyError(db, evidenceProject)
    if (pilotError) return pilotError
    const producedBy = (typeof body.producedBy === 'string' && body.producedBy.trim()) || actor || 'pm-api'
    const insertEvidence = async (rowId) => db.run(
      `INSERT INTO evidence (id, task_id, goal_id, repo_binding_id, deliverable_id, kind, path, digest, produced_by, produced_at, verification, reviewer_ref, supersedes_id, created_at)
       VALUES (?,?,?,NULL,NULL,?,?,?,?,?,?,?,NULL,?)`,
      [rowId, taskRow?.id ?? null, goalRow?.id ?? null, body.kind.trim(), path, body.digest, producedBy, nowIso, verification, reviewerRef, nowIso],
    )
    let evidenceId = id ?? randomKey('ev')
    if (!id) {
      let inserted = false
      for (let attempt = 0; attempt < 5 && !inserted; attempt += 1) {
        evidenceId = randomKey('ev')
        try { await insertEvidence(evidenceId); inserted = true } catch (error) { if (!isConstraintError(error)) throw error }
      }
      if (!inserted) return fail(409, 'evidence_id_conflict', {})
    } else {
      const taken = await db.first('SELECT id FROM evidence WHERE id = ?', [evidenceId])
      if (taken) return fail(409, 'evidence_exists', { evidenceId })
      await insertEvidence(evidenceId)
    }
    const row = await db.first('SELECT * FROM evidence WHERE id = ?', [evidenceId])
    return json(201, { ok: true, evidence: evidenceRowApi(row) })
  }

  async function handleEvidenceGet(request, env, db, url, nowIso) {
    const pilot = await readConfig(db, 'pilot_project_id', PILOT_PROJECT_ID)
    const projectId = (url.searchParams.get('projectId') || (typeof pilot === 'string' && pilot) || PILOT_PROJECT_ID).trim()
    const project = await loadProject(db, projectId)
    if (!project) return fail(404, 'project_not_found', { projectId })
    const limit = limitParam(url, 100, MAX_LIMIT)
    if (limit.error) return fail(400, 'validation_failed', { errors: [limit.error] })
    const taskId = url.searchParams.get('taskId')
    let rows
    if (taskId !== null && taskId.trim() !== '') {
      const task = await db.first('SELECT id, project_id FROM task WHERE id = ?', [taskId.trim()])
      if (!task) return fail(404, 'task_not_found', { taskId: taskId.trim() })
      if (task.project_id !== projectId) return fail(400, 'validation_failed', { errors: [`taskId ${task.id} does not belong to project ${projectId}`] })
      rows = await db.all('SELECT * FROM evidence WHERE task_id = ? ORDER BY created_at, rowid LIMIT ?', [taskId.trim(), limit.value])
    } else {
      rows = await db.all(
        `SELECT * FROM evidence WHERE task_id IN (SELECT id FROM task WHERE project_id = ?) OR goal_id IN (SELECT id FROM goal WHERE project_id = ?)
         ORDER BY created_at, rowid LIMIT ?`,
        [projectId, projectId, limit.value],
      )
    }
    const counts = { total: rows.length, verified: 0, unverified: 0, failed: 0 }
    for (const row of rows) counts[row.verification] = (counts[row.verification] ?? 0) + 1
    return json(200, { ok: true, projectId, taskId: taskId ?? null, count: rows.length, evidenceCounts: counts, items: rows.map(evidenceRowApi) })
  }

  async function handleClaim(request, env, db, url, nowIso, actor) {
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    const keyCheck = checkKeys(body, {
      required: ['projectId', 'statement', 'claimType'],
      allowed: ['id', 'projectId', 'goalId', 'taskId', 'statement', 'claimType', 'confidence', 'status', 'createdBy', 'evidenceRefs', 'evidence'],
    })
    const errors = [...keyCheck.errors]
    if (body.projectId !== undefined && !singleLine(body.projectId, 64)) errors.push('projectId must be a non-empty string of at most 64 characters')
    if (body.statement !== undefined) {
      if (!singleLine(body.statement, 280)) errors.push('statement must be a single-line atomic statement of at most 280 characters')
      else if (looksLikeMarkdown(body.statement)) errors.push('statement must be plain atomic text (no markdown)')
    }
    if (body.claimType !== undefined && !PM_CLAIM_TYPES.includes(body.claimType)) errors.push(`claimType must be one of: ${PM_CLAIM_TYPES.join(', ')}`)
    if (body.confidence !== undefined && !PM_CONFIDENCES.includes(body.confidence)) errors.push(`confidence must be one of: ${PM_CONFIDENCES.join(', ')}`)
    if (body.status !== undefined && !PM_CLAIM_STATUSES.includes(body.status)) errors.push(`status must be one of: ${PM_CLAIM_STATUSES.join(', ')}`)
    if (body.createdBy !== undefined && !singleLine(body.createdBy, 120)) errors.push('createdBy must be a single-line string of at most 120 characters')
    let id
    if (body.id !== undefined) {
      if (!singleLine(body.id, 64) || !ID_PATTERN.test(body.id.trim())) errors.push('id must be 1-64 characters of letters, digits, . _ : -')
      else id = body.id.trim()
    }
    for (const [field, value] of [['goalId', body.goalId], ['taskId', body.taskId]]) {
      if (value !== undefined && value !== null && !singleLine(value, 64)) errors.push(`${field} must be a non-empty string of at most 64 characters or null`)
    }
    const evidenceItems = []
    if (body.evidenceRefs !== undefined) {
      const refs = stringArrayOrNull(body.evidenceRefs, 'evidenceRefs', errors, { maxItems: 20, maxLength: 500, single: true })
      if (refs) for (const ref of refs) evidenceItems.push({ evidenceRef: ref, source: 'governance', relation: 'supports' })
    }
    if (body.evidence !== undefined) {
      if (!Array.isArray(body.evidence) || body.evidence.length > 20) {
        errors.push('evidence must be an array of at most 20 objects')
      } else {
        body.evidence.forEach((item, index) => {
          const itemErrors = []
          if (!isPlainObject(item)) { errors.push(`evidence[${index}] must be an object`); return }
          for (const key of Object.keys(item)) if (!['evidenceRef', 'source', 'relation'].includes(key)) itemErrors.push(`unknown field: evidence[${index}].${key}`)
          if (!singleLine(item.evidenceRef, 500)) itemErrors.push(`evidence[${index}].evidenceRef must be a non-empty string of at most 500 characters`)
          if (item.source !== undefined && !singleLine(item.source, 100)) itemErrors.push(`evidence[${index}].source must be a single-line string of at most 100 characters`)
          if (item.relation !== undefined && !['supports', 'contradicts'].includes(item.relation)) itemErrors.push(`evidence[${index}].relation must be supports or contradicts`)
          if (itemErrors.length > 0) { errors.push(...itemErrors); return }
          evidenceItems.push({
            evidenceRef: item.evidenceRef.trim(),
            source: item.source === undefined ? 'governance' : item.source.trim(),
            relation: item.relation === undefined ? 'supports' : item.relation,
          })
        })
      }
    }
    if (errors.length === 0 && ['supported', 'verified'].includes(body.status) && !evidenceItems.some((item) => item.relation === 'supports')) {
      errors.push(`status ${body.status} requires at least one supporting evidence ref`)
    }
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })

    const projectId = body.projectId.trim()
    const project = await loadProject(db, projectId)
    if (!project) return fail(404, 'project_not_found', { projectId })
    const pilotError = await pilotOnlyError(db, projectId)
    if (pilotError) return pilotError
    let goalId = null
    if (body.goalId !== undefined && body.goalId !== null) {
      const goal = await db.first('SELECT id, project_id FROM goal WHERE id = ?', [body.goalId.trim()])
      if (!goal) return fail(404, 'goal_not_found', { goalId: body.goalId.trim() })
      if (goal.project_id !== projectId) return fail(400, 'validation_failed', { errors: [`goalId ${goal.id} does not belong to project ${projectId}`] })
      goalId = goal.id
    }
    let taskId = null
    if (body.taskId !== undefined && body.taskId !== null) {
      const task = await db.first('SELECT id, project_id FROM task WHERE id = ?', [body.taskId.trim()])
      if (!task) return fail(404, 'task_not_found', { taskId: body.taskId.trim() })
      if (task.project_id !== projectId) return fail(400, 'validation_failed', { errors: [`taskId ${task.id} does not belong to project ${projectId}`] })
      taskId = task.id
    }
    const createdBy = (typeof body.createdBy === 'string' && body.createdBy.trim()) || actor || 'pm-api'
    const confidence = body.confidence ?? 'unknown'
    const status = body.status ?? 'proposed'
    const buildStatements = (rowId) => {
      const statements = [{
        sql: `INSERT INTO claim (id, project_id, goal_id, task_id, statement, claim_type, status, confidence, created_by, created_at, revision)
              VALUES (?,?,?,?,?,?,?,?,?,?,1)`,
        params: [rowId, projectId, goalId, taskId, body.statement.trim(), body.claimType, status, confidence, createdBy, nowIso],
      }]
      const seen = new Set()
      for (const item of evidenceItems) {
        const key = `${item.evidenceRef}\u0000${item.source}`
        if (seen.has(key)) continue
        seen.add(key)
        statements.push({
          sql: 'INSERT INTO claim_evidence (claim_id, evidence_ref, source, relation, created_at) VALUES (?,?,?,?,?)',
          params: [rowId, item.evidenceRef, item.source, item.relation, nowIso],
        })
      }
      return statements
    }
    let claimId = id ?? await nextId(db, 'claim', 'C')
    if (!id) {
      // Collision-safe auto id: recompute after a concurrent insert, retry on constraint.
      let inserted = false
      for (let attempt = 0; attempt < 5 && !inserted; attempt += 1) {
        claimId = await nextId(db, 'claim', 'C')
        try { await db.batch(buildStatements(claimId)); inserted = true } catch (error) { if (!isConstraintError(error)) throw error }
      }
      if (!inserted) return fail(409, 'claim_id_conflict', { projectId })
    } else {
      const taken = await db.first('SELECT id FROM claim WHERE id = ?', [claimId])
      if (taken) return fail(409, 'claim_exists', { claimId })
      await db.batch(buildStatements(claimId))
    }
    const row = await db.first('SELECT * FROM claim WHERE id = ?', [claimId])
    const evidenceRows = await db.all('SELECT * FROM claim_evidence WHERE claim_id = ? ORDER BY created_at, evidence_ref', [claimId])
    return json(201, { ok: true, claim: claimApi(row, evidenceRows.map(evidenceApi), []) })
  }

  function claimApi(row, evidence, knowledgeRefs) {
    return {
      id: row.id,
      projectId: row.project_id,
      goalId: row.goal_id ?? null,
      taskId: row.task_id ?? null,
      statement: row.statement,
      claimType: row.claim_type,
      status: row.status,
      confidence: row.confidence,
      createdBy: row.created_by,
      createdAt: row.created_at,
      revision: Number(row.revision),
      evidence,
      evidenceCount: evidence.length,
      knowledgeRefs,
    }
  }

  async function handleClaimEvidence(request, env, db, url, nowIso, actor) {
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    const keyCheck = checkKeys(body, {
      required: ['claimId', 'evidenceRef'],
      allowed: ['claimId', 'evidenceRef', 'source', 'relation'],
    })
    const errors = [...keyCheck.errors]
    if (body.claimId !== undefined && !singleLine(body.claimId, 64)) errors.push('claimId must be a non-empty string of at most 64 characters')
    if (body.evidenceRef !== undefined && !singleLine(body.evidenceRef, 500)) errors.push('evidenceRef must be a non-empty string of at most 500 characters')
    if (body.source !== undefined && !singleLine(body.source, 100)) errors.push('source must be a single-line string of at most 100 characters')
    if (body.relation !== undefined && !['supports', 'contradicts'].includes(body.relation)) errors.push('relation must be supports or contradicts')
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })

    const claimId = body.claimId.trim()
    const claim = await db.first('SELECT id, project_id FROM claim WHERE id = ?', [claimId])
    if (!claim) return fail(404, 'claim_not_found', { claimId })
    const pilotError = await pilotOnlyError(db, claim.project_id)
    if (pilotError) return pilotError
    const evidenceRef = body.evidenceRef.trim()
    const source = typeof body.source === 'string' && body.source.trim() ? body.source.trim() : 'governance'
    const relation = body.relation ?? 'supports'
    const existing = await db.first('SELECT claim_id FROM claim_evidence WHERE claim_id = ? AND evidence_ref = ? AND source = ?', [claimId, evidenceRef, source])
    if (existing) return fail(409, 'claim_evidence_exists', { claimId, evidenceRef, source })
    await db.run(
      'INSERT INTO claim_evidence (claim_id, evidence_ref, source, relation, created_at) VALUES (?,?,?,?,?)',
      [claimId, evidenceRef, source, relation, nowIso],
    )
    const countRow = await db.first('SELECT COUNT(*) AS n FROM claim_evidence WHERE claim_id = ?', [claimId])
    return json(201, {
      ok: true,
      claimId,
      evidence: { claimId, evidenceRef, source, relation, createdAt: nowIso },
      evidenceCount: Number(countRow?.n ?? 1),
    })
  }

  async function entityExists(db, entityType, entityId) {
    const table = { project: 'project', goal: 'goal', task: 'task', claim: 'claim', deliverable: 'deliverable' }[entityType]
    if (!table) return false
    const row = await db.first(`SELECT id FROM ${table} WHERE id = ?`, [entityId])
    return Boolean(row)
  }

  async function entityProject(db, entityType, entityId) {
    const row = entityType === 'project'
      ? await db.first('SELECT id FROM project WHERE id = ?', [entityId])
      : entityType === 'goal'
        ? await db.first('SELECT project_id FROM goal WHERE id = ?', [entityId])
        : entityType === 'task'
          ? await db.first('SELECT project_id FROM task WHERE id = ?', [entityId])
          : entityType === 'claim'
            ? await db.first('SELECT project_id FROM claim WHERE id = ?', [entityId])
            : entityType === 'deliverable'
              ? await db.first('SELECT t.project_id AS project_id FROM deliverable d JOIN task t ON t.id = d.task_id WHERE d.id = ?', [entityId])
              : null
    if (!row) return null
    return entityType === 'project' ? row.id : (row.project_id ?? null)
  }

  async function handleKnowledgeLink(request, env, db, url, nowIso, actor) {
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    const keyCheck = checkKeys(body, {
      required: ['entityType', 'entityId', 'nodeId', 'relation'],
      allowed: ['id', 'entityType', 'entityId', 'nodeId', 'relation', 'graph', 'createdBy'],
    })
    const errors = [...keyCheck.errors]
    if (body.entityType !== undefined && !PM_LINK_ENTITY_TYPES.includes(body.entityType)) errors.push(`entityType must be one of: ${PM_LINK_ENTITY_TYPES.join(', ')}`)
    if (body.entityId !== undefined && !singleLine(body.entityId, 120)) errors.push('entityId must be a non-empty string of at most 120 characters')
    if (body.nodeId !== undefined && !singleLine(body.nodeId, 200)) errors.push('nodeId must be a non-empty string of at most 200 characters')
    if (body.relation !== undefined && !PM_KNOWLEDGE_RELATIONS.includes(body.relation)) errors.push(`relation must be one of: ${PM_KNOWLEDGE_RELATIONS.join(', ')}`)
    if (body.graph !== undefined && !singleLine(body.graph, 80)) errors.push('graph must be a single-line string of at most 80 characters')
    if (body.createdBy !== undefined && !singleLine(body.createdBy, 120)) errors.push('createdBy must be a single-line string of at most 120 characters')
    let id
    if (body.id !== undefined) {
      if (!singleLine(body.id, 64) || !ID_PATTERN.test(body.id.trim())) errors.push('id must be 1-64 characters of letters, digits, . _ : -')
      else id = body.id.trim()
    }
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })

    const entityType = body.entityType
    const entityId = body.entityId.trim()
    const nodeId = body.nodeId.trim()
    const relation = body.relation
    const graph = typeof body.graph === 'string' && body.graph.trim() ? body.graph.trim() : 'platform-economics-bi'
    if (!(await entityExists(db, entityType, entityId))) return fail(404, `${entityType}_not_found`, { entityType, entityId })
    const entityProjectId = await entityProject(db, entityType, entityId)
    const pilotError = await pilotOnlyError(db, entityProjectId)
    if (pilotError) return pilotError
    const nodeCheck = await noteNodeExists(env, nodeId)
    if (!nodeCheck.ok) return fail(nodeCheck.status, nodeCheck.error, nodeCheck.nodeId ? { nodeId: nodeCheck.nodeId } : { detail: nodeCheck.detail })
    const existing = await db.first(
      'SELECT * FROM knowledge_link WHERE entity_type = ? AND entity_id = ? AND graph = ? AND node_id = ? AND relation = ?',
      [entityType, entityId, graph, nodeId, relation],
    )
    if (existing) return fail(409, 'knowledge_link_exists', { link: linkApi(existing) })
    const createdBy = (typeof body.createdBy === 'string' && body.createdBy.trim()) || actor || 'pm-api'
    const insertLink = async (rowId) => db.run(
      'INSERT INTO knowledge_link (id, entity_type, entity_id, graph, node_id, relation, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)',
      [rowId, entityType, entityId, graph, nodeId, relation, createdBy, nowIso],
    )
    let linkId = id ?? await nextId(db, 'knowledge_link', 'KL')
    if (!id) {
      let inserted = false
      for (let attempt = 0; attempt < 5 && !inserted; attempt += 1) {
        linkId = await nextId(db, 'knowledge_link', 'KL')
        try { await insertLink(linkId); inserted = true } catch (error) { if (!isConstraintError(error)) throw error }
      }
      if (!inserted) return fail(409, 'knowledge_link_id_conflict', { entityType, entityId, nodeId })
    } else {
      const taken = await db.first('SELECT id FROM knowledge_link WHERE id = ?', [linkId])
      if (taken) return fail(409, 'knowledge_link_exists', { linkId })
      await insertLink(linkId)
    }
    const row = await db.first('SELECT * FROM knowledge_link WHERE id = ?', [linkId])
    return json(201, { ok: true, link: linkApi(row) })
  }

  async function handleKnowledgeGet(request, env, db, url, nowIso) {
    const pilot = await readConfig(db, 'pilot_project_id', PILOT_PROJECT_ID)
    const projectId = (url.searchParams.get('projectId') || (typeof pilot === 'string' && pilot) || PILOT_PROJECT_ID).trim()
    const project = await loadProject(db, projectId)
    if (!project) return fail(404, 'project_not_found', { projectId })
    const rawQ = url.searchParams.get('q')
    let q = null
    if (rawQ !== null && rawQ.trim() !== '') {
      if (rawQ.length > 200) return fail(400, 'validation_failed', { errors: ['q must be at most 200 characters'] })
      q = rawQ.trim()
    }
    const limit = limitParam(url, 20, 50)
    if (limit.error) return fail(400, 'validation_failed', { errors: [limit.error] })
    const raw = await loadKnowledge(env, db, projectId, { q, limit: limit.value })
    const nodes = q !== null ? raw.search.nodes : raw.nodes
    return json(200, {
      ok: true,
      available: raw.available,
      error: raw.error,
      projectId,
      graph: raw.graph,
      q,
      links: raw.links,
      linkedNodes: raw.nodes,
      nodes,
      total: nodes.length,
      search: q !== null ? raw.search : null,
    })
  }

  async function handleAgentsGet(request, env, db, url, nowIso) {
    const pilot = await readConfig(db, 'pilot_project_id', PILOT_PROJECT_ID)
    const projectId = (url.searchParams.get('projectId') || (typeof pilot === 'string' && pilot) || PILOT_PROJECT_ID).trim()
    const project = await loadProject(db, projectId)
    if (!project) return fail(404, 'project_not_found', { projectId })
    const seats = (await loadSeats(db, projectId)).map(seatApi)
    const setting = await loadVelocitySetting(db, projectId)
    const automation = await loadAutomation(db)
    return json(200, {
      ok: true,
      projectId,
      asOf: nowIso,
      count: seats.length,
      agents: seats,
      velocity: setting
        ? {
          maxAgents: setting.maxAgents,
          targetAverageAgents: setting.targetAverageAgents,
          targetUtilization: setting.targetUtilization,
          measurementWindowSeconds: setting.measurementWindowSeconds,
          capacitySource: setting.capacitySource,
          revision: setting.revision,
        }
        : null,
      automation: {
        enabled: automation.enabled,
        pilotProjectId: automation.pilotProjectId,
        autoDispatchSince: automation.autoDispatchSince,
        autoDispatchPlanningSince: automation.autoDispatchPlanningSince,
        sampleIntervalSeconds: automation.sampleIntervalSeconds,
      },
    })
  }

  async function handleAgentRegister(request, env, db, url, nowIso, actor) {
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    const keyCheck = checkKeys(body, {
      required: ['sessionId', 'roleId', 'projectId'],
      allowed: ['sessionId', 'roleId', 'projectId', 'taskId', 'agentId'],
    })
    const errors = [...keyCheck.errors]
    if (body.sessionId !== undefined && !singleLine(body.sessionId, 120)) errors.push('sessionId must be a single-line string of at most 120 characters')
    if (body.roleId !== undefined && !singleLine(body.roleId, 80)) errors.push('roleId must be a single-line string of at most 80 characters')
    if (body.projectId !== undefined && !singleLine(body.projectId, 64)) errors.push('projectId must be a non-empty string of at most 64 characters')
    if (has(body, 'taskId') && body.taskId !== null && !singleLine(body.taskId, 64)) errors.push('taskId must be a non-empty string of at most 64 characters or null')
    if (has(body, 'agentId') && body.agentId !== null && !singleLine(body.agentId, 120)) errors.push('agentId must be a single-line string of at most 120 characters or null')
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })

    const sessionId = body.sessionId.trim()
    const roleId = body.roleId.trim()
    const projectId = body.projectId.trim()
    const project = await loadProject(db, projectId)
    if (!project) return fail(404, 'project_not_found', { projectId })
    const pilotError = await pilotOnlyError(db, projectId)
    if (pilotError) return pilotError
    let taskId
    if (has(body, 'taskId')) taskId = body.taskId === null ? null : body.taskId.trim()
    if (typeof taskId === 'string') {
      const task = await db.first('SELECT id, project_id FROM task WHERE id = ?', [taskId])
      if (!task) return fail(404, 'task_not_found', { taskId })
      if (task.project_id !== projectId) return fail(400, 'validation_failed', { errors: [`taskId ${taskId} does not belong to project ${projectId}`] })
    }
    const agentId = has(body, 'agentId') && body.agentId !== null ? body.agentId.trim() : undefined
    const existing = await loadSeatBySession(db, sessionId)
    if (existing && existing.project_id !== projectId) {
      return fail(409, 'session_registered_other_project', { sessionId, currentProjectId: existing.project_id })
    }
    const updatedBy = actor || 'pm-api'
    let row
    if (existing) {
      await db.run(
        `UPDATE agent_session
         SET role_id = ?, agent_id = COALESCE(?, agent_id), task_id = COALESCE(?, task_id), current_task_id = COALESCE(?, current_task_id),
             updated_at = ?, updated_by = ?, revision = revision + 1
         WHERE session_id = ?`,
        [roleId, agentId ?? null, typeof taskId === 'string' ? taskId : null, typeof taskId === 'string' ? taskId : null, nowIso, updatedBy, sessionId],
      )
      // Hold the row the write produced (no post-write re-read). The session
      // table has no field-mutating trigger; the CAS trigger only checks that
      // revision increases by exactly 1.
      row = {
        ...existing,
        role_id: roleId,
        agent_id: agentId ?? existing.agent_id,
        task_id: typeof taskId === 'string' ? taskId : existing.task_id,
        current_task_id: typeof taskId === 'string' ? taskId : existing.current_task_id,
        updated_at: nowIso,
        updated_by: updatedBy,
        revision: Number(existing.revision) + 1,
      }
    } else {
      await db.run(
        `INSERT INTO agent_session (session_id, agent_id, role_id, project_id, task_id, control_state, observed_status, paused_at, pause_reason, paused_by, last_seen_at, current_task_id, updated_at, updated_by, revision, metadata_json)
         VALUES (?,?,?,?,?,'active','offline',NULL,NULL,NULL,NULL,?,?,?,1,'{}')`,
        [sessionId, agentId ?? null, roleId, projectId, typeof taskId === 'string' ? taskId : null, typeof taskId === 'string' ? taskId : null, nowIso, updatedBy],
      )
      row = {
        session_id: sessionId,
        agent_id: agentId ?? null,
        role_id: roleId,
        project_id: projectId,
        task_id: typeof taskId === 'string' ? taskId : null,
        control_state: 'active',
        observed_status: 'offline',
        paused_at: null,
        pause_reason: null,
        paused_by: null,
        last_seen_at: null,
        current_task_id: typeof taskId === 'string' ? taskId : null,
        updated_at: nowIso,
        updated_by: updatedBy,
        revision: 1,
        metadata_json: '{}',
      }
    }
    rememberSeat(db, row)
    return json(existing ? 200 : 201, { ok: true, seat: seatApi(row), created: !existing })
  }

  async function loadCommand(db, id) {
    const row = await db.first(
      `SELECT c.*, s.project_id AS project_id, s.role_id AS role_id
       FROM agent_command c LEFT JOIN agent_session s ON s.session_id = c.session_id WHERE c.id = ?`,
      [id],
    )
    return row ? commandApi(row) : null
  }

  async function handleAgentCommand(request, env, db, url, nowIso, actor) {
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    const keyCheck = checkKeys(body, {
      required: ['sessionId', 'command'],
      allowed: ['sessionId', 'command', 'reason', 'payload', 'requestedBy'],
    })
    const errors = [...keyCheck.errors]
    if (body.sessionId !== undefined && !singleLine(body.sessionId, 120)) errors.push('sessionId must be a single-line string of at most 120 characters')
    if (body.command !== undefined && !PM_COMMAND_TYPES.includes(body.command)) errors.push(`command must be one of: ${PM_COMMAND_TYPES.join(', ')}`)
    let reason = null
    if (has(body, 'reason') && body.reason !== null) {
      if (!multiLine(body.reason, 300)) errors.push('reason must be a non-empty string of at most 300 characters or null')
      else reason = body.reason.trim()
    }
    let payload = {}
    if (body.payload !== undefined) {
      if (!isPlainObject(body.payload)) errors.push('payload must be a JSON object')
      else {
        const serialized = JSON.stringify(body.payload)
        if (serialized.length > MAX_JSON_FIELD_BYTES) errors.push('payload is too large')
        else payload = body.payload
      }
    }
    if (body.requestedBy !== undefined && !singleLine(body.requestedBy, 120)) errors.push('requestedBy must be a single-line string of at most 120 characters')
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })

    const sessionId = body.sessionId.trim()
    const command = body.command
    const requestedBy = (typeof body.requestedBy === 'string' && body.requestedBy.trim()) || actor || 'pm-api'
    const seat = await loadSeatBySession(db, sessionId)
    if (!seat) return fail(404, 'agent_session_not_found', { sessionId })
    const pilotError = await pilotOnlyError(db, seat.project_id)
    if (pilotError) return pilotError

    const pending = await db.first(
      `SELECT c.*, s.project_id AS project_id, s.role_id AS role_id
       FROM agent_command c LEFT JOIN agent_session s ON s.session_id = c.session_id
       WHERE c.session_id = ? AND c.command = ? AND c.status = 'pending' ORDER BY c.requested_at, c.rowid LIMIT 1`,
      [sessionId, command],
    )
    if (pending) return json(200, { ok: true, command: commandApi(pending), seat: seatApi(seat), reused: true })

    const targetState = command === 'pause' ? 'paused' : 'active'
    const updated = command === 'pause'
      ? await db.run(
        `UPDATE agent_session SET control_state = 'paused', paused_at = ?, pause_reason = ?, paused_by = ?, updated_at = ?, updated_by = ?, revision = revision + 1
         WHERE session_id = ? AND revision = ?`,
        [nowIso, reason, requestedBy, nowIso, requestedBy, sessionId, Number(seat.revision)],
      )
      : await db.run(
        `UPDATE agent_session SET control_state = 'active', paused_at = NULL, pause_reason = NULL, paused_by = NULL, updated_at = ?, updated_by = ?, revision = revision + 1
         WHERE session_id = ? AND revision = ?`,
        [nowIso, requestedBy, sessionId, Number(seat.revision)],
      )
    if (updated.changes !== 1) {
      const current = await db.first('SELECT revision FROM agent_session WHERE session_id = ?', [sessionId])
      return fail(409, 'cas_conflict', { current: { revision: current ? Number(current.revision) : null } })
    }
    const commandId = randomKey('cmd')
    await db.run(
      `INSERT INTO agent_command (id, session_id, command, payload_json, status, requested_by, requested_at, completed_at, result_json, error)
       VALUES (?,?,?,?, 'pending', ?, ?, NULL, NULL, NULL)`,
      [commandId, sessionId, command, JSON.stringify(payload), requestedBy, nowIso],
    )
    const afterSeat = command === 'pause'
      ? {
        ...seat,
        control_state: 'paused',
        paused_at: nowIso,
        pause_reason: reason,
        paused_by: requestedBy,
        updated_at: nowIso,
        updated_by: requestedBy,
        revision: Number(seat.revision) + 1,
      }
      : {
        ...seat,
        control_state: 'active',
        paused_at: null,
        pause_reason: null,
        paused_by: null,
        updated_at: nowIso,
        updated_by: requestedBy,
        revision: Number(seat.revision) + 1,
      }
    rememberSeat(db, afterSeat)
    return json(201, {
      ok: true,
      command: await loadCommand(db, commandId),
      seat: seatApi(afterSeat),
      reused: false,
      targetState,
    })
  }

  async function handleAgentCommandsGet(request, env, db, url, nowIso) {
    const rawStatus = url.searchParams.get('status') || 'pending'
    if (![...PM_COMMAND_STATUSES, 'all'].includes(rawStatus)) {
      return fail(400, 'validation_failed', { errors: [`status must be one of: ${[...PM_COMMAND_STATUSES, 'all'].join(', ')}`] })
    }
    const limit = limitParam(url, 100, MAX_LIMIT)
    if (limit.error) return fail(400, 'validation_failed', { errors: [limit.error] })
    let projectId = url.searchParams.get('projectId')
    if (projectId !== null && projectId.trim() === '') projectId = null
    if (projectId) {
      projectId = projectId.trim()
      const project = await loadProject(db, projectId)
      if (!project) return fail(404, 'project_not_found', { projectId })
    }
    const statusFilter = rawStatus === 'all' ? null : rawStatus
    const rows = await db.all(
      `SELECT c.*, s.project_id AS project_id, s.role_id AS role_id
       FROM agent_command c LEFT JOIN agent_session s ON s.session_id = c.session_id
       WHERE (? IS NULL OR c.status = ?) AND (? IS NULL OR s.project_id = ?)
       ORDER BY c.requested_at, c.rowid LIMIT ?`,
      [statusFilter, statusFilter, projectId, projectId, limit.value],
    )
    const commands = rows.map(commandApi)
    return json(200, { ok: true, count: commands.length, commands })
  }

  async function handleAgentReceipt(request, env, db, url, nowIso, actor) {
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    const keyCheck = checkKeys(body, {
      required: ['status'],
      allowed: ['commandId', 'id', 'status', 'result', 'error'],
    })
    const errors = [...keyCheck.errors]
    const hasCommandId = body.commandId !== undefined && body.commandId !== null
    const hasId = body.id !== undefined && body.id !== null
    if (!hasCommandId && !hasId) errors.push('commandId is required')
    if (hasCommandId && !singleLine(body.commandId, 120)) errors.push('commandId must be a single-line string of at most 120 characters')
    if (hasId && !singleLine(body.id, 120)) errors.push('id must be a single-line string of at most 120 characters')
    if (hasCommandId && hasId && body.commandId.trim() !== body.id.trim()) errors.push('commandId and id must match when both are provided')
    if (body.status !== undefined && !['completed', 'failed'].includes(body.status)) errors.push('status must be completed or failed')
    let result = null
    if (body.result !== undefined && body.result !== null) {
      if (!isPlainObject(body.result)) errors.push('result must be a JSON object')
      else {
        const serialized = JSON.stringify(body.result)
        if (serialized.length > MAX_JSON_FIELD_BYTES) errors.push('result is too large')
        else result = body.result
      }
    }
    let error = null
    if (body.error !== undefined && body.error !== null) {
      if (!multiLine(body.error, 500)) errors.push('error must be a non-empty string of at most 500 characters or null')
      else error = body.error.trim()
    }
    if (body.status === 'failed' && error === null) errors.push('error is required when status is failed')
    if (body.status === 'completed' && error !== null) errors.push('error is only allowed when status is failed')
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })

    const commandId = (hasCommandId ? body.commandId : body.id).trim()
    const existing = await db.first('SELECT id, status FROM agent_command WHERE id = ?', [commandId])
    if (!existing) return fail(404, 'agent_command_not_found', { commandId })
    if (existing.status !== 'pending') return fail(409, 'receipt_final', { commandId, current: { status: existing.status } })
    const updated = await db.run(
      `UPDATE agent_command SET status = ?, completed_at = ?, result_json = ?, error = ? WHERE id = ? AND status = 'pending'`,
      [body.status, nowIso, result === null ? null : JSON.stringify(result), error, commandId],
    )
    if (updated.changes !== 1) {
      const current = await db.first('SELECT status FROM agent_command WHERE id = ?', [commandId])
      if (!current) return fail(404, 'agent_command_not_found', { commandId })
      return fail(409, 'receipt_final', { commandId, current: { status: current.status } })
    }
    return json(200, { ok: true, command: await loadCommand(db, commandId), receivedBy: actor || 'pm-api' })
  }

  function observationOrNull(item, index, errors) {
    const prefix = `observations[${index}]`
    if (!isPlainObject(item)) { errors.push(`${prefix} must be an object`); return null }
    for (const key of Object.keys(item)) {
      if (!['sessionId', 'observedStatus', 'status', 'lastSeenAt', 'currentTaskId'].includes(key)) errors.push(`unknown field: ${prefix}.${key}`)
    }
    if (!singleLine(item.sessionId, 120)) errors.push(`${prefix}.sessionId must be a single-line string of at most 120 characters`)
    const observedStatus = item.observedStatus !== undefined ? item.observedStatus : item.status
    if (!PM_OBSERVED_STATUSES.includes(observedStatus)) errors.push(`${prefix}.observedStatus must be one of: ${PM_OBSERVED_STATUSES.join(', ')}`)
    let lastSeenAt
    if (item.lastSeenAt !== undefined && item.lastSeenAt !== null) {
      const parsed = isoOrNull(item.lastSeenAt, `${prefix}.lastSeenAt`, errors)
      if (parsed) lastSeenAt = parsed
    }
    let currentTaskId
    if (has(item, 'currentTaskId')) {
      if (item.currentTaskId === null) currentTaskId = null
      else if (!singleLine(item.currentTaskId, 64)) errors.push(`${prefix}.currentTaskId must be a non-empty string of at most 64 characters or null`)
      else currentTaskId = item.currentTaskId.trim()
    }
    return { sessionId: item.sessionId.trim(), observedStatus, lastSeenAt, hasCurrentTaskId: has(item, 'currentTaskId'), currentTaskId }
  }

  async function handleAgentSync(request, env, db, url, nowIso, actor) {
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    const keyCheck = checkKeys(body, {
      allowed: ['projectId', 'observations', 'sample'],
    })
    const errors = [...keyCheck.errors]
    if (body.observations === undefined && body.sample === undefined) errors.push('observations or sample is required')
    if (body.projectId !== undefined && body.projectId !== null && !singleLine(body.projectId, 64)) errors.push('projectId must be a non-empty string of at most 64 characters')
    let observations = []
    if (body.observations !== undefined) {
      if (!Array.isArray(body.observations) || body.observations.length === 0 || body.observations.length > 50) {
        errors.push('observations must be a non-empty array of at most 50 objects')
      } else {
        body.observations.forEach((item, index) => {
          const obs = observationOrNull(item, index, errors)
          if (obs) observations.push(obs)
        })
      }
    }
    let sample = null
    if (body.sample !== undefined) {
      const parsedSample = validateSample(body.sample, errors)
      if (parsedSample && parsedSample.runningAgents !== null) sample = parsedSample
    }
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })

    const explicitProject = typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : null
    if (explicitProject) {
      const project = await loadProject(db, explicitProject)
      if (!project) return fail(404, 'project_not_found', { projectId: explicitProject })
      const explicitPilotError = await pilotOnlyError(db, explicitProject)
      if (explicitPilotError) return explicitPilotError
    }
    const seatRows = []
    for (const obs of observations) {
      const seat = await loadSeatBySession(db, obs.sessionId)
      if (!seat) return fail(404, 'agent_session_not_found', { sessionId: obs.sessionId })
      seatRows.push(seat)
    }
    const seatProjects = [...new Set(seatRows.map((seat) => seat.project_id))]
    if (explicitProject) {
      for (let i = 0; i < seatRows.length; i += 1) {
        if (seatRows[i].project_id !== explicitProject) {
          return fail(400, 'validation_failed', { errors: [`observations[${i}] session ${seatRows[i].session_id} belongs to project ${seatRows[i].project_id}, not ${explicitProject}`] })
        }
      }
    } else if (seatProjects.length > 1) {
      return fail(400, 'validation_failed', { errors: ['observations span multiple projects; pass projectId explicitly'] })
    }
    const pilot = await readConfig(db, 'pilot_project_id', PILOT_PROJECT_ID)
    let projectId = explicitProject
      ?? seatProjects[0]
      ?? (typeof pilot === 'string' && pilot ? pilot : PILOT_PROJECT_ID)
    if (!explicitProject && seatProjects.length === 0) {
      const project = await loadProject(db, projectId)
      if (!project) return fail(404, 'project_not_found', { projectId })
    }
    const pilotError = await pilotOnlyError(db, projectId)
    if (pilotError) return pilotError

    const updated = []
    for (let i = 0; i < observations.length; i += 1) {
      const obs = observations[i]
      const seat = seatRows[i]
      const nextLastSeen = obs.lastSeenAt !== undefined ? obs.lastSeenAt : seat.last_seen_at
      const nextCurrentTaskId = obs.hasCurrentTaskId ? obs.currentTaskId : seat.current_task_id
      const changed = seat.observed_status !== obs.observedStatus
        || nextLastSeen !== seat.last_seen_at
        || nextCurrentTaskId !== seat.current_task_id
      let after = seat
      if (changed) {
        const sets = ['observed_status = ?', 'updated_at = ?', 'updated_by = ?', 'revision = revision + 1']
        const params = [obs.observedStatus, nowIso, actor || 'host']
        if (obs.lastSeenAt !== undefined) {
          sets.push('last_seen_at = ?')
          params.push(obs.lastSeenAt)
        }
        if (obs.hasCurrentTaskId) {
          sets.push('current_task_id = ?')
          params.push(obs.currentTaskId)
        }
        const res = await db.run(`UPDATE agent_session SET ${sets.join(', ')} WHERE session_id = ? AND revision = ?`, [...params, obs.sessionId, Number(seat.revision)])
        if (res.changes !== 1) {
          const current = await db.first('SELECT revision FROM agent_session WHERE session_id = ?', [obs.sessionId])
          return fail(409, 'cas_conflict', { sessionId: obs.sessionId, current: { revision: current ? Number(current.revision) : null } })
        }
        // Hold the row the write produced instead of re-reading it. No trigger
        // mutates agent_session fields (the CAS trigger only checks revision + 1).
        after = {
          ...seat,
          observed_status: obs.observedStatus,
          last_seen_at: nextLastSeen,
          current_task_id: nextCurrentTaskId,
          updated_at: nowIso,
          updated_by: actor || 'host',
          revision: Number(seat.revision) + 1,
        }
      }
      rememberSeat(db, after)
      updated.push({
        sessionId: after.session_id,
        observedStatus: after.observed_status,
        effectiveStatus: effectiveStatus(after),
        lastSeenAt: after.last_seen_at ?? null,
        currentTaskId: after.current_task_id ?? null,
      })
    }

    let sampleResult = null
    if (sample) {
      const intervalSeconds = (await loadAutomation(db)).sampleIntervalSeconds
      const sampledAt = sample.sampledAt ?? nowIso
      let seats = sample.seats
      if (seats.length === 0 && updated.length > 0) {
        seats = updated.map((item) => ({ sessionId: item.sessionId, observedStatus: item.observedStatus, effectiveStatus: item.effectiveStatus }))
      }
      sampleResult = await insertSample(db, {
        projectId,
        runningAgents: sample.runningAgents,
        seats,
        sampledAt,
        source: sample.source,
        intervalSeconds,
        nowIso,
      })
    }
    return json(200, {
      ok: true,
      projectId,
      asOf: nowIso,
      updated,
      sample: sampleResult,
    })
  }

  async function handleVelocitySample(request, env, db, url, nowIso, actor) {
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    const errors = []
    const keyCheck = checkKeys(body, {
      required: ['runningAgents'],
      allowed: ['projectId', 'runningAgents', 'seats', 'sampledAt', 'source'],
    })
    errors.push(...keyCheck.errors)
    if (body.projectId !== undefined && !singleLine(body.projectId, 64)) errors.push('projectId must be a non-empty string of at most 64 characters')
    const sample = validateSample(body, errors, { allowProjectFields: true })
    if (errors.length > 0 || !sample || sample.runningAgents === null) return fail(400, 'validation_failed', { errors: errors.length ? errors : ['runningAgents is required'] })
    const pilot = await readConfig(db, 'pilot_project_id', PILOT_PROJECT_ID)
    const projectId = (typeof body.projectId === 'string' && body.projectId.trim()) || (typeof pilot === 'string' && pilot) || PILOT_PROJECT_ID
    const project = await loadProject(db, projectId)
    if (!project) return fail(404, 'project_not_found', { projectId })
    const pilotError = await pilotOnlyError(db, projectId)
    if (pilotError) return pilotError
    const intervalSeconds = (await loadAutomation(db)).sampleIntervalSeconds
    const sampledAt = sample.sampledAt ?? nowIso
    const result = await insertSample(db, {
      projectId,
      runningAgents: sample.runningAgents,
      seats: sample.seats,
      sampledAt,
      source: sample.source,
      intervalSeconds,
      nowIso,
    })
    return json(result.inserted ? 201 : 200, { ok: true, projectId, ...result })
  }

  function rewardEventApi(row) {
    return {
      id: row.id,
      projectId: row.project_id,
      agentId: row.agent_id ?? null,
      sessionId: row.session_id ?? null,
      taskId: row.task_id ?? null,
      gateResultId: row.gate_result_id ?? null,
      outcome: row.outcome,
      costUsd: row.cost_usd === null || row.cost_usd === undefined ? null : Number(row.cost_usd),
      qualityScore: row.quality_score === null || row.quality_score === undefined ? null : Number(row.quality_score),
      failureClass: row.failure_class ?? null,
      fairnessClass: row.fairness_class ?? null,
      runClass: row.run_class ?? null,
      observationWindowSeconds: row.observation_window_seconds === null || row.observation_window_seconds === undefined ? null : Number(row.observation_window_seconds),
      cohort: row.cohort,
      basis: parseJson(row.basis_json, {}),
      recordedBy: row.recorded_by,
      recordedAt: row.recorded_at,
    }
  }

  // Reward ledger recorder: idempotent on gate_result_id; records only a validated outcome
  // (gate_result outcome='approve' AND at least one verified evidence row on the task).
  // cost/quality may be null (unknown); no points/weights are invented here.
  // -------------------------------------------------------------------------
  // Task-binding (repo authority) — Host-only routes.
  // bind_task observes which repo, branch and commit one task is at. The Host
  // token (enforced for every /api/pm/* route) establishes "the Host is running
  // this task now"; this is routine and per-task, not a Watchdog approval.
  //
  // Identity invariant (0028): trg_evidence_identity_task_binding_guard compares
  // an evidence_identity against the current task_binding row. Evidence must be
  // identified at production time, and a task that advances a commit must be
  // rebound before the next identity insert. A nightly sweep cannot work.
  // -------------------------------------------------------------------------
  const TASK_BINDING_TERMINAL = ['done', 'cancelled', 'archived']
  const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
  const COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

  function bindingJson(row) {
    if (!row) return null
    return {
      taskId: row.task_id,
      repoBindingId: row.repo_binding_id,
      worktreeId: row.worktree_id ?? null,
      branch: row.branch,
      commitSha: row.commit_sha,
      boundBy: row.bound_by,
      boundAt: row.bound_at,
      releasedAt: row.released_at ?? null,
      revision: Number(row.revision),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  async function loadTaskBinding(db, taskId) {
    return db.first('SELECT * FROM task_binding WHERE task_id = ?', [taskId])
  }

  async function resolveActiveRepoBinding(db, projectId, repo) {
    return db.first("SELECT id, project_id, provider, repo, status FROM repo_binding WHERE project_id = ? AND repo = ? AND status = 'active'", [projectId, repo])
  }

  async function resolveBindingTarget({ db, body, repoBinding, errors }) {
    const worktreeId = has(body, 'worktreeId') && body.worktreeId !== null ? String(body.worktreeId).trim() : null
    const bodyBranch = has(body, 'branch') && body.branch !== null ? String(body.branch).trim() : null
    const bodyCommit = has(body, 'commitSha') && body.commitSha !== null ? String(body.commitSha).trim() : null
    if (worktreeId) {
      const worktree = await db.first('SELECT id, repo_binding_id, branch, commit_sha, status FROM worktree WHERE id = ?', [worktreeId])
      if (!worktree) return { fail: fail(404, 'worktree_not_found', { worktreeId }) }
      if (worktree.repo_binding_id !== repoBinding.id) {
        return { fail: fail(409, 'worktree_repo_mismatch', { worktreeId, repoBindingId: repoBinding.id, worktreeRepoBindingId: worktree.repo_binding_id }) }
      }
      if (bodyBranch !== null && bodyBranch !== worktree.branch) {
        return { fail: fail(409, 'worktree_payload_mismatch', { field: 'branch', supplied: bodyBranch, authoritative: worktree.branch }) }
      }
      if (bodyCommit !== null && bodyCommit !== worktree.commit_sha) {
        return { fail: fail(409, 'worktree_payload_mismatch', { field: 'commitSha', supplied: bodyCommit, authoritative: worktree.commit_sha }) }
      }
      return { worktreeId, branch: worktree.branch, commitSha: worktree.commit_sha }
    }
    if (!bodyBranch || !bodyCommit) {
      errors.push('branch and commitSha are required when worktreeId is not supplied')
      return { fail: fail(400, 'validation_failed', { errors }) }
    }
    return { worktreeId: null, branch: bodyBranch, commitSha: bodyCommit }
  }

  // The remote existence check is the one thing no trigger can do. No token or
  // a failed read is a refusal, never a silent pass; a worktree is authoritative
  // and needs no remote read.
  async function verifyRemoteCommit(env, repoBinding, commitSha) {
    if (repoBinding.provider !== 'github') {
      return { fail: fail(409, 'commit_verification_unavailable', { provider: repoBinding.provider, message: 'remote commit verification is implemented for provider github; supply a worktree_id' }) }
    }
    const token = env?.GITHUB_TOKEN || env?.GITHUB_PAT || env?.GITHUB_KEY || null
    if (!token) {
      return { fail: fail(503, 'github_token_unavailable', { message: 'no GitHub token is configured on this Worker (GITHUB_TOKEN); cannot verify the commit on the remote without a worktree' }) }
    }
    const [owner, name] = repoBinding.repo.split('/')
    try {
      const response = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/commits/${commitSha}`, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'race-team-findings' },
      })
      if (response.ok) return { ok: true }
      if (response.status === 404) return { fail: fail(409, 'commit_not_found_on_remote', { repo: repoBinding.repo, commitSha }) }
      if (response.status === 401 || response.status === 403) return { fail: fail(503, 'github_auth_failed', { status: response.status }) }
      return { fail: fail(502, 'github_unavailable', { status: response.status }) }
    } catch (error) {
      return { fail: fail(502, 'github_unavailable', { message: String(error?.message ?? error) }) }
    }
  }

  function validateBindingRequest(body) {
    const errors = []
    const keyCheck = checkKeys(body, { required: ['taskId', 'repo'], allowed: ['taskId', 'repo', 'worktreeId', 'branch', 'commitSha', 'sessionId', 'requester'] })
    errors.push(...keyCheck.errors)
    if (body.taskId !== undefined && !singleLine(body.taskId, 64)) errors.push('taskId must be a non-empty string of at most 64 characters')
    if (body.repo !== undefined && body.repo !== null) {
      if (!singleLine(body.repo, 200) || !REPO_PATTERN.test(String(body.repo).trim())) errors.push('repo must be owner/name (letters, digits, . _ -)')
    }
    if (has(body, 'worktreeId') && body.worktreeId !== null && !singleLine(body.worktreeId, 64)) errors.push('worktreeId must be a non-empty string of at most 64 characters or null')
    if (has(body, 'branch') && body.branch !== null && !singleLine(body.branch, 200)) errors.push('branch must be a non-empty string of at most 200 characters or null')
    if (has(body, 'commitSha') && body.commitSha !== null && !COMMIT_PATTERN.test(String(body.commitSha).trim())) errors.push('commitSha must be 40 or 64 lowercase hex characters or null')
    const requester = body.sessionId ?? body.requester ?? null
    if (requester === null || !singleLine(requester, 120)) errors.push('sessionId or requester is required (single line, at most 120 characters)')
    return {
      errors,
      taskId: typeof body.taskId === 'string' ? body.taskId.trim() : null,
      repo: typeof body.repo === 'string' ? body.repo.trim() : null,
      requester: typeof requester === 'string' ? requester.trim() : null,
    }
  }

  async function handleTaskBinding(request, env, db, url, nowIso, actor) {
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    const validated = validateBindingRequest(body)
    if (validated.errors.length > 0) return fail(400, 'validation_failed', { errors: validated.errors })
    const { taskId, repo, requester } = validated
    const boundBy = `host:${requester}`
    const task = await db.first('SELECT id, project_id, status FROM task WHERE id = ?', [taskId])
    if (!task) return fail(404, 'task_not_found', { taskId })
    if (TASK_BINDING_TERMINAL.includes(task.status)) return fail(409, 'task_terminal', { taskId, current: { status: task.status } })
    const repoBinding = await resolveActiveRepoBinding(db, task.project_id, repo)
    if (!repoBinding) return fail(409, 'repo_binding_not_found', { projectId: task.project_id, repo, message: 'no active repo_binding for the task project and repo' })
    const errors = []
    const target = await resolveBindingTarget({ db, body, repoBinding, errors })
    if (target.fail) return target.fail
    const existing = await loadTaskBinding(db, taskId)
    if (existing) {
      if (existing.released_at) return fail(409, 'task_binding_released', { taskId, binding: bindingJson(existing) })
      if (existing.repo_binding_id === repoBinding.id && existing.commit_sha === target.commitSha && existing.branch === target.branch) {
        return json(200, { ok: true, taskId, inserted: false, binding: bindingJson(existing) })
      }
      return fail(409, 'task_already_bound', { taskId, binding: bindingJson(existing), message: 'task has a binding at a different repo/branch/commit; use /api/pm/task-binding/rebind' })
    }
    if (!target.worktreeId) {
      const remote = await verifyRemoteCommit(env, repoBinding, target.commitSha)
      if (remote.fail) return remote.fail
    }
    try {
      await db.run(
        `INSERT INTO task_binding (task_id, repo_binding_id, worktree_id, branch, commit_sha, bound_by, bound_at, revision, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        [taskId, repoBinding.id, target.worktreeId, target.branch, target.commitSha, boundBy, nowIso, nowIso, nowIso],
      )
    } catch (error) {
      const again = await loadTaskBinding(db, taskId)
      if (again) {
        if (again.released_at) return fail(409, 'task_binding_released', { taskId, binding: bindingJson(again) })
        if (again.repo_binding_id === repoBinding.id && again.commit_sha === target.commitSha && again.branch === target.branch) {
          return json(200, { ok: true, taskId, inserted: false, binding: bindingJson(again) })
        }
        return fail(409, 'task_already_bound', { taskId, binding: bindingJson(again) })
      }
      return fail(409, 'task_binding_insert_refused', { taskId, message: String(error?.message ?? error) })
    }
    const row = await loadTaskBinding(db, taskId)
    return json(201, { ok: true, taskId, inserted: true, binding: bindingJson(row) })
  }

  async function handleTaskBindingRebind(request, env, db, url, nowIso, actor) {
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    const validated = validateBindingRequest(body)
    if (validated.errors.length > 0) return fail(400, 'validation_failed', { errors: validated.errors })
    const { taskId, repo, requester } = validated
    const task = await db.first('SELECT id, project_id, status FROM task WHERE id = ?', [taskId])
    if (!task) return fail(404, 'task_not_found', { taskId })
    const existing = await loadTaskBinding(db, taskId)
    if (!existing) return fail(404, 'task_binding_not_found', { taskId })
    if (existing.released_at) return fail(409, 'task_binding_released', { taskId, binding: bindingJson(existing) })
    const repoBinding = await resolveActiveRepoBinding(db, task.project_id, repo)
    if (!repoBinding) return fail(409, 'repo_binding_not_found', { projectId: task.project_id, repo, message: 'no active repo_binding for the task project and repo' })
    const errors = []
    const target = await resolveBindingTarget({ db, body, repoBinding, errors })
    if (target.fail) return target.fail
    const boundBy = `host:${requester}`
    if (!target.worktreeId) {
      const remote = await verifyRemoteCommit(env, repoBinding, target.commitSha)
      if (remote.fail) return remote.fail
    }
    const currentRevision = Number(existing.revision)
    let updated
    try {
      updated = await db.run(
        'UPDATE task_binding SET repo_binding_id = ?, worktree_id = ?, branch = ?, commit_sha = ?, bound_by = ?, bound_at = ?, revision = ?, updated_at = ? WHERE task_id = ? AND revision = ?',
        [repoBinding.id, target.worktreeId, target.branch, target.commitSha, boundBy, nowIso, currentRevision + 1, nowIso, taskId, currentRevision],
      )
    } catch (error) {
      return fail(409, 'task_binding_rebind_refused', { taskId, message: String(error?.message ?? error) })
    }
    if (Number(updated?.changes) !== 1) {
      const current = await loadTaskBinding(db, taskId)
      return fail(409, 'cas_conflict', { taskId, current: bindingJson(current) })
    }
    const row = await loadTaskBinding(db, taskId)
    return json(200, { ok: true, taskId, rebound: true, binding: bindingJson(row) })
  }

  async function handleTaskBindingRelease(request, env, db, url, nowIso, actor) {
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    const errors = []
    const keyCheck = checkKeys(body, { required: ['taskId'], allowed: ['taskId', 'sessionId', 'requester'] })
    errors.push(...keyCheck.errors)
    if (body.taskId !== undefined && !singleLine(body.taskId, 64)) errors.push('taskId must be a non-empty string of at most 64 characters')
    const requester = body.sessionId ?? body.requester ?? null
    if (requester === null || !singleLine(requester, 120)) errors.push('sessionId or requester is required (single line, at most 120 characters)')
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })
    const taskId = String(body.taskId).trim()
    const releasedBy = `host:${String(requester).trim()}`
    const existing = await loadTaskBinding(db, taskId)
    if (!existing) return fail(404, 'task_binding_not_found', { taskId })
    if (existing.released_at) return json(200, { ok: true, taskId, released: false, releasedBy, binding: bindingJson(existing) })
    const currentRevision = Number(existing.revision)
    let updated
    try {
      updated = await db.run(
        'UPDATE task_binding SET released_at = ?, revision = ?, updated_at = ? WHERE task_id = ? AND revision = ?',
        [nowIso, currentRevision + 1, nowIso, taskId, currentRevision],
      )
    } catch (error) {
      return fail(409, 'task_binding_release_refused', { taskId, message: String(error?.message ?? error) })
    }
    if (Number(updated?.changes) !== 1) {
      const current = await loadTaskBinding(db, taskId)
      return fail(409, 'cas_conflict', { taskId, current: bindingJson(current) })
    }
    const row = await loadTaskBinding(db, taskId)
    return json(200, { ok: true, taskId, released: true, releasedBy, binding: bindingJson(row) })
  }

  async function handleRewardEvent(request, env, db, url, nowIso, actor) {
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    const keyCheck = checkKeys(body, {
      required: ['gateResultId', 'cohort'],
      allowed: ['id', 'gateResultId', 'projectId', 'taskId', 'agentId', 'sessionId', 'outcome', 'costUsd', 'qualityScore', 'failureClass', 'fairnessClass', 'runClass', 'observationWindowSeconds', 'cohort', 'basis', 'recordedBy'],
    })
    const errors = [...keyCheck.errors]
    let id
    if (body.id !== undefined) {
      if (!singleLine(body.id, 64) || !ID_PATTERN.test(body.id.trim())) errors.push('id must be 1-64 characters of letters, digits, . _ : -')
      else id = body.id.trim()
    }
    if (body.gateResultId !== undefined && !singleLine(body.gateResultId, 64)) errors.push('gateResultId must be a non-empty string of at most 64 characters')
    if (body.projectId !== undefined && !singleLine(body.projectId, 64)) errors.push('projectId must be a non-empty string of at most 64 characters')
    if (has(body, 'taskId') && body.taskId !== null && !singleLine(body.taskId, 64)) errors.push('taskId must be a non-empty string of at most 64 characters or null')
    if (has(body, 'agentId') && body.agentId !== null && !singleLine(body.agentId, 120)) errors.push('agentId must be a single-line string of at most 120 characters or null')
    if (has(body, 'sessionId') && body.sessionId !== null && !singleLine(body.sessionId, 120)) errors.push('sessionId must be a single-line string of at most 120 characters or null')
    if (body.outcome !== undefined && body.outcome !== 'validated') errors.push("outcome must be 'validated' for this recorder (gate_result outcome 'approve' with verified evidence); returned/blocked/escalated are reserved for later approved flows")
    let costUsd = null
    if (has(body, 'costUsd') && body.costUsd !== null) {
      if (typeof body.costUsd !== 'number' || !Number.isFinite(body.costUsd) || body.costUsd < 0) errors.push('costUsd must be a number >= 0 or null')
      else costUsd = body.costUsd
    }
    let qualityScore = null
    if (has(body, 'qualityScore') && body.qualityScore !== null) {
      if (typeof body.qualityScore !== 'number' || !Number.isFinite(body.qualityScore) || body.qualityScore < 0) errors.push('qualityScore must be a number >= 0 or null')
      else qualityScore = body.qualityScore
    }
    const optionalLabel = (field) => {
      if (!has(body, field) || body[field] === null) return null
      if (!singleLine(body[field], 80)) { errors.push(`${field} must be a single-line string of at most 80 characters or null`); return null }
      return body[field].trim()
    }
    const failureClass = optionalLabel('failureClass')
    const fairnessClass = optionalLabel('fairnessClass')
    const runClass = optionalLabel('runClass')
    let observationWindowSeconds = null
    if (has(body, 'observationWindowSeconds') && body.observationWindowSeconds !== null) {
      if (!Number.isInteger(body.observationWindowSeconds) || body.observationWindowSeconds < 0) errors.push('observationWindowSeconds must be an integer >= 0 or null')
      else observationWindowSeconds = body.observationWindowSeconds
    }
    if (body.cohort !== undefined && !singleLine(body.cohort, 80)) errors.push('cohort must be a single-line string of at most 80 characters')
    let basis = {}
    if (body.basis !== undefined) {
      if (!isPlainObject(body.basis)) errors.push('basis must be a JSON object')
      else if (JSON.stringify(body.basis).length > MAX_JSON_FIELD_BYTES) errors.push('basis is too large')
      else basis = body.basis
    }
    if (body.recordedBy !== undefined && !singleLine(body.recordedBy, 120)) errors.push('recordedBy must be a single-line string of at most 120 characters')
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })

    const gateResultId = body.gateResultId.trim()
    const existing = await db.first('SELECT * FROM reward_event WHERE gate_result_id = ?', [gateResultId])
    if (existing) return json(200, { ok: true, created: false, reused: true, rewardEvent: rewardEventApi(existing) })
    const gate = await db.first('SELECT * FROM gate_result WHERE id = ?', [gateResultId])
    if (!gate) return fail(404, 'gate_result_not_found', { gateResultId })
    const task = await db.first('SELECT * FROM task WHERE id = ?', [gate.task_id])
    if (!task) return fail(404, 'task_not_found', { taskId: gate.task_id })
    const pilotError = await pilotOnlyError(db, task.project_id)
    if (pilotError) return pilotError
    if (body.projectId !== undefined && body.projectId.trim() !== task.project_id) {
      return fail(400, 'validation_failed', { errors: [`projectId ${body.projectId} does not match task project ${task.project_id}`] })
    }
    if (body.taskId !== undefined && body.taskId !== null && body.taskId.trim() !== task.id) {
      return fail(400, 'validation_failed', { errors: ['taskId does not match the gate_result task'] })
    }
    if (gate.outcome !== 'approve') {
      return fail(409, 'gate_not_approved', { gateResultId, gateOutcome: gate.outcome, requiredOutcome: 'approve' })
    }
    const verified = await db.first("SELECT COUNT(*) AS n FROM evidence WHERE task_id = ? AND verification = 'verified'", [task.id])
    if (Number(verified?.n ?? 0) === 0) return fail(409, 'verified_evidence_required', { taskId: task.id, gateResultId })
    const agentId = has(body, 'agentId') && body.agentId !== null ? body.agentId.trim() : null
    const sessionId = has(body, 'sessionId') && body.sessionId !== null ? body.sessionId.trim() : (task.owner_session ?? null)
    const recordedBy = (typeof body.recordedBy === 'string' && body.recordedBy.trim()) || actor || 'pm-api'
    const rewardId = id ?? randomKey('rw')
    const insertReward = async (rowId) => db.run(
      `INSERT INTO reward_event (id, project_id, agent_id, session_id, task_id, gate_result_id, outcome, cost_usd, quality_score, failure_class, fairness_class, run_class, observation_window_seconds, cohort, basis_json, recorded_by, recorded_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [rowId, task.project_id, agentId, sessionId, task.id, gateResultId, 'validated', costUsd, qualityScore, failureClass, fairnessClass, runClass, observationWindowSeconds, body.cohort.trim(), JSON.stringify(basis), recordedBy, nowIso],
    )
    if (id) {
      const taken = await db.first('SELECT id FROM reward_event WHERE id = ?', [id])
      if (taken) return fail(409, 'reward_event_exists', { rewardEventId: id })
    }
    try {
      await insertReward(rewardId)
    } catch (error) {
      if (!isConstraintError(error)) throw error
      const raced = await db.first('SELECT * FROM reward_event WHERE gate_result_id = ?', [gateResultId])
      if (raced) return json(200, { ok: true, created: false, reused: true, rewardEvent: rewardEventApi(raced) })
      throw error
    }
    const row = await db.first('SELECT * FROM reward_event WHERE id = ?', [rewardId])
    return json(201, { ok: true, created: true, reused: false, rewardEvent: rewardEventApi(row) })
  }

  // -------------------------------------------------------------------------
  // Chat intake (T-678): a chat work request becomes a Project Board record —
  // active PM goal (if none), structured PM task, and a Project Lab runbook
  // assignment. `POST /api/pm/chat-update` records status/notes/results and
  // moves the task through the board command path. `GET /api/pm/task-detail`
  // reads the whole linkage back.
  // -------------------------------------------------------------------------
  function findingsBinding(env, db) {
    if (env?.FINDINGS_DB && typeof env.FINDINGS_DB.prepare === 'function') return env.FINDINGS_DB
    return {
      prepare(sql) {
        return {
          bind(...params) {
            return {
              all: async () => ({ results: await db.all(sql, params) }),
              first: async () => db.first(sql, params),
              run: async () => { const result = await db.run(sql, params); return { meta: { changes: result.changes } } },
            }
          },
        }
      },
    }
  }

  function artifactApi(row) {
    return {
      id: row.id,
      assignmentId: row.assignment_id,
      parentId: row.parent_id ?? null,
      kind: row.kind,
      authorSession: row.author_session,
      title: row.title,
      bodyMd: row.body_md,
      structured: parseJson(row.structured, {}),
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function eventApi(row) {
    return {
      seq: Number(row.seq),
      id: row.id,
      entityType: row.entity_type,
      entityId: row.entity_id,
      eventType: row.event_type,
      actor: row.actor,
      actorSession: row.actor_session ?? null,
      at: row.at,
      revisionBefore: row.revision_before === null || row.revision_before === undefined ? null : Number(row.revision_before),
      revisionAfter: row.revision_after === null || row.revision_after === undefined ? null : Number(row.revision_after),
      before: row.before_json ? parseJson(row.before_json, null) : null,
      after: row.after_json ? parseJson(row.after_json, null) : null,
    }
  }

  function assignmentRawApi(row) {
    const inputs = parseJson(row.inputs, [])
    const inputList = Array.isArray(inputs) ? inputs.filter((item) => typeof item === 'string') : []
    const runbookToken = inputList.find((item) => item.startsWith('runbook:'))
    let runbookId = null
    let runbookVersion = null
    if (runbookToken) {
      const match = /^runbook:(.+)@([^@]+)$/.exec(runbookToken)
      if (match) { runbookId = match[1]; runbookVersion = match[2] }
    }
    const sourceToken = inputList.find((item) => item.startsWith('chat-source:'))
    const chatSource = sourceToken ? sourceToken.slice('chat-source:'.length) : null
    const idemToken = inputList.find((item) => item.startsWith('chat-idem:'))
    const chatIdem = idemToken ? idemToken.slice('chat-idem:'.length) : null
    const taskToken = inputList.find((item) => item.startsWith('pm-task:'))
    const pmTaskId = taskToken ? taskToken.slice('pm-task:'.length) : null
    let acceptance = row.acceptance
    if (typeof acceptance === 'string' && acceptance.trim()) {
      const parsed = parseJson(acceptance, undefined)
      if (parsed !== undefined) acceptance = parsed
    }
    const tasks = parseJson(row.tasks, [])
    return {
      id: row.id,
      role: row.role,
      roleId: row.role_id ?? null,
      roleVersion: row.role_version ?? null,
      title: row.title,
      brief: row.brief,
      goal: row.goal ?? null,
      tasks: Array.isArray(tasks) ? tasks : [],
      acceptance: acceptance ?? null,
      fallback: row.fallback ?? null,
      inputs: inputList,
      ownerSession: row.owner_session ?? null,
      status: row.status,
      dependsOn: parseJson(row.depends_on, []),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      submittedAt: row.submitted_at ?? null,
      runbookId,
      runbookVersion,
      chatSource,
      chatIdem,
      pmTaskId,
    }
  }

  function taskLinkedToAssignment(row, taskId) {
    const inputs = parseJson(row.inputs, [])
    if (Array.isArray(inputs) && inputs.includes(`pm-task:${taskId}`)) return true
    const tasks = parseJson(row.tasks, [])
    if (!Array.isArray(tasks)) return false
    return tasks.some((item) => (typeof item === 'string' ? item === taskId : (item && typeof item === 'object' && item.id === taskId)))
  }

  async function findTaskAssignments(db, taskId, { includeTaskLinks = false } = {}) {
    const rows = await db.all('SELECT * FROM planning_assignments ORDER BY created_at, rowid LIMIT 1000')
    return rows.filter((row) => {
      if (includeTaskLinks) return taskLinkedToAssignment(row, taskId)
      const inputs = parseJson(row.inputs, [])
      return Array.isArray(inputs) && inputs.includes(`pm-task:${taskId}`)
    })
  }

  async function findIntakeByIdem(db, idemKey) {
    const token = `chat-idem:${idemKey}`
    // D1 rejects LIKE/GLOB patterns longer than ~50 chars ("LIKE or GLOB pattern too complex"),
    // and chat idempotency keys are long session-scoped strings, so a LIKE lookup fails the
    // whole intake before the key can be checked. Use a literal instr() prefilter over the
    // JSON-escaped token (no pattern semantics; safe for %, _, backslash and quotes in the
    // key) and then compare the parsed input tokens exactly in JS.
    const escaped = JSON.stringify(token).slice(1, -1)
    const rows = await db.all('SELECT * FROM planning_assignments WHERE instr(inputs, ?) > 0 ORDER BY created_at, rowid', [escaped])
    for (const row of rows) {
      const inputs = parseJson(row.inputs, [])
      if (Array.isArray(inputs) && inputs.includes(token)) return row
    }
    return null
  }

  async function intakeResponse(db, { projectId, goalRow, taskRow, assignment, runbookRow, runbookName, ownerKind, seatRow, created, chatRef }) {
    return json(created ? 201 : 200, {
      ok: true,
      created,
      projectId,
      chatRef,
      goal: { id: goalRow.id, title: goalRow.title, status: goalRow.status },
      task: {
        id: taskRow.id,
        title: taskRow.title,
        status: taskRow.status,
        revision: Number(taskRow.revision),
        ownerSession: taskRow.owner_session ?? null,
        role: taskRow.role,
        roleId: taskRow.role_id ?? null,
        goalId: taskRow.goal_id ?? null,
        dueAt: taskRow.due_at ?? null,
      },
      assignment: {
        id: assignment.id,
        role: assignment.role,
        roleId: assignment.roleId ?? null,
        runbookId: runbookRow.id,
        runbookVersion: runbookRow.version,
        runbookName: runbookName ?? runbookRow.name ?? null,
        ownerSession: assignment.ownerSession ?? null,
        status: assignment.status,
      },
      owner: { kind: ownerKind, sessionId: taskRow.owner_session ?? null, seat: seatRow ? seatApi(seatRow) : null },
      runbook: { id: runbookRow.id, name: runbookRow.name, version: runbookRow.version },
      next: [
        'Report the goal, task, assignment and runbook IDs to the owner before starting work.',
        `Start work: POST /api/pm/chat-update { taskId: "${taskRow.id}", sessionId: "${taskRow.owner_session ?? '<sessionId>'}", toStatus: "in_progress", expectedRevision: ${Number(taskRow.revision)} }`,
        `Post a progress note or question: POST /api/pm/chat-update { taskId: "${taskRow.id}", sessionId, kind: "status"|"question", note }`,
        'Finish for review: POST /api/pm/chat-update { taskId, sessionId, kind: "result", note, toStatus: "review" } (creates a chat-result evidence row); done requires ownerAccepted:true and existing evidence.',
      ],
    })
  }

  async function handleIntake(request, env, db, url, nowIso, actor) {
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    // Agents commonly fill optional string fields with "", "null" or "undefined"; treat those
    // (and JSON null) as absent so e.g. goalId:"" / goalId:"null" create a new goal.
    const body = normalizeOptionalStrings(parsed.body, ['projectId', 'title', 'goalTitle', 'runbookId', 'goalId', 'dueAt', 'sessionId', 'source', 'assignTo', 'idempotencyKey'])
    const keyCheck = checkKeys(body, {
      required: ['request'],
      allowed: ['request', 'title', 'projectId', 'runbookId', 'goalId', 'goalTitle', 'acceptance', 'dueAt', 'assignTo', 'sessionId', 'source', 'idempotencyKey'],
    })
    const errors = [...keyCheck.errors]
    if (body.request !== undefined && !multiLine(body.request, 4000)) errors.push('request must be a non-empty string of at most 4000 characters')
    if (body.title !== undefined && !singleLine(body.title, 200)) errors.push('title must be a single-line string of at most 200 characters')
    if (body.projectId !== undefined && !singleLine(body.projectId, 64)) errors.push('projectId must be a non-empty string of at most 64 characters')
    if (body.runbookId !== undefined && !singleLine(body.runbookId, 80)) errors.push('runbookId must be a single-line string of at most 80 characters')
    if (body.goalId !== undefined && body.goalId !== null && !singleLine(body.goalId, 64)) errors.push('goalId must be a non-empty string of at most 64 characters or null')
    if (body.goalTitle !== undefined && !singleLine(body.goalTitle, 200)) errors.push('goalTitle must be a single-line string of at most 200 characters')
    if (body.sessionId !== undefined && !singleLine(body.sessionId, 120)) errors.push('sessionId must be a single-line string of at most 120 characters')
    if (body.idempotencyKey !== undefined && !singleLine(body.idempotencyKey, 200)) errors.push('idempotencyKey must be a single-line string of at most 200 characters')
    const assignTo = body.assignTo ?? 'self'
    if (!PM_INTAKE_ASSIGNS.includes(assignTo)) errors.push(`assignTo must be one of: ${PM_INTAKE_ASSIGNS.join(', ')}`)
    const source = body.source ?? 'chat'
    if (!PM_INTAKE_SOURCES.includes(source)) errors.push(`source must be one of: ${PM_INTAKE_SOURCES.join(', ')}`)
    if (assignTo === 'self' && body.sessionId === undefined) errors.push('sessionId is required when assignTo is self')
    let dueAt
    if (body.dueAt !== undefined) dueAt = isoOrNull(body.dueAt, 'dueAt', errors)
    let acceptance = null
    if (body.acceptance !== undefined) {
      if (!Array.isArray(body.acceptance) || body.acceptance.length === 0 || body.acceptance.length > 20) {
        errors.push('acceptance must be a non-empty array of at most 20 criteria')
      } else {
        const out = []
        let allOk = true
        body.acceptance.forEach((item, index) => {
          let itemOk = true
          if (typeof item === 'string') {
            if (!singleLine(item, 300)) { errors.push(`acceptance[${index}] must be a single-line string of at most 300 characters`); itemOk = false }
            else out.push({ criterion: item.trim(), evidenceKind: 'chat-intake' })
          } else if (isPlainObject(item)) {
            for (const key of Object.keys(item)) {
              if (!['criterion', 'evidenceKind', 'verifier'].includes(key)) { errors.push(`unknown field: acceptance[${index}].${key}`); itemOk = false }
            }
            if (!singleLine(item.criterion, 300)) { errors.push(`acceptance[${index}].criterion must be a single-line string of at most 300 characters`); itemOk = false }
            if (!singleLine(item.evidenceKind, 60)) { errors.push(`acceptance[${index}].evidenceKind must be a single-line string of at most 60 characters`); itemOk = false }
            if (item.verifier !== undefined && item.verifier !== null && !singleLine(item.verifier, 120)) { errors.push(`acceptance[${index}].verifier must be a single-line string of at most 120 characters`); itemOk = false }
            if (itemOk) {
              const entry = { criterion: item.criterion.trim(), evidenceKind: item.evidenceKind.trim() }
              if (typeof item.verifier === 'string' && item.verifier.trim()) entry.verifier = item.verifier.trim()
              out.push(entry)
            }
          } else {
            errors.push(`acceptance[${index}] must be a string or a { criterion, evidenceKind, verifier? } object`)
            itemOk = false
          }
          if (!itemOk) allOk = false
        })
        if (allOk) acceptance = out
      }
    }
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })

    const idemKey = typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim() ? body.idempotencyKey.trim() : null

    // Idempotency first: a replay returns the existing goal/task/assignment and creates nothing.
    if (idemKey) {
      const existing = await findIntakeByIdem(db, idemKey)
      if (existing) {
        const meta = assignmentRawApi(existing)
        if (!meta.pmTaskId) return fail(409, 'intake_idempotency_inconsistent', { idempotencyKey: idemKey, assignmentId: existing.id, reason: 'existing assignment has no pm-task input' })
        const taskRow = await db.first('SELECT * FROM task WHERE id = ?', [meta.pmTaskId])
        if (!taskRow) return fail(409, 'intake_idempotency_inconsistent', { idempotencyKey: idemKey, assignmentId: existing.id, taskId: meta.pmTaskId, reason: 'existing assignment task is missing' })
        const goalRow = taskRow.goal_id ? await db.first('SELECT * FROM goal WHERE id = ?', [taskRow.goal_id]) : null
        if (!goalRow) return fail(409, 'intake_idempotency_inconsistent', { idempotencyKey: idemKey, taskId: taskRow.id, reason: 'existing task goal is missing' })
        let runbookRow = meta.runbookId ? await db.first('SELECT * FROM runbooks WHERE id = ?', [meta.runbookId]) : null
        if (!runbookRow) runbookRow = { id: meta.runbookId ?? 'unknown', name: null, version: meta.runbookVersion ?? null }
        const seatRow = taskRow.owner_session ? await loadSeatBySession(db, taskRow.owner_session) : null
        const briefKindMatch = /assignment:\s*(self|role-seat)/.exec(taskRow.brief ?? '')
        const ownerKind = briefKindMatch ? briefKindMatch[1] : 'self'
        const existingSource = meta.chatSource ?? source
        return intakeResponse(db, {
          projectId: taskRow.project_id,
          goalRow,
          taskRow,
          assignment: meta,
          runbookRow,
          runbookName: runbookRow.name ?? null,
          ownerKind,
          seatRow,
          created: false,
          chatRef: `chat:${existingSource}:${taskRow.id}`,
        })
      }
    }

    const requestText = body.request.trim()
    const projectId = (typeof body.projectId === 'string' && body.projectId.trim()) || await defaultProjectId(db)
    const project = await loadProject(db, projectId)
    if (!project) return fail(404, 'project_not_found', { projectId })
    const pilotError = await pilotOnlyError(db, projectId)
    if (pilotError) return pilotError
    const focusRow = await db.first('SELECT project_id FROM project_focus WHERE project_id = ?', [projectId])
    if (!focusRow) return fail(409, 'focus_required', { projectId, hint: 'POST /api/pm/focus before creating pilot tasks' })

    const runbookId = (typeof body.runbookId === 'string' && body.runbookId.trim()) || DEFAULT_INTAKE_RUNBOOK_ID
    const runbook = await db.first('SELECT * FROM runbooks WHERE id = ?', [runbookId])
    if (!runbook) return fail(404, 'runbook_not_found', { runbookId })
    if (runbook.status !== 'active') return fail(409, 'runbook_inactive', { runbookId, status: runbook.status })
    const planningRole = PM_INTAKE_RUNBOOK_ROLES[runbook.role_id]
    if (!planningRole) {
      return fail(409, 'runbook_not_allowed', { runbookId, roleId: runbook.role_id, allowedRoles: Object.values(PM_INTAKE_RUNBOOK_ROLES) })
    }
    const roleRow = await db.first('SELECT * FROM roles WHERE id = ?', [runbook.role_id])
    if (!roleRow) return fail(409, 'runbook_not_allowed', { runbookId, roleId: runbook.role_id, reason: 'role is not registered' })
    const roleVersion = runbook.role_version || roleRow.version
    const requiredValueKeys = ['focus', 'project-time', 'fail-hard-fast', 'fallback']
    const valueRows = await db.all("SELECT key FROM role_components WHERE role_id = ? AND role_version = ? AND component_type = 'value' AND active = 1", [runbook.role_id, roleVersion])
    const valueKeys = new Set(valueRows.map((row) => row.key))
    const missingValues = requiredValueKeys.filter((key) => !valueKeys.has(key))
    if (missingValues.length > 0) {
      return fail(409, 'runbook_not_allowed', { runbookId, roleId: runbook.role_id, roleVersion, reason: `role value components missing: ${missingValues.join(', ')}` })
    }

    // Resolve the goal before the owner so a goalId mismatch fails before any seat lookup.
    let goalRow = null
    if (body.goalId !== undefined && body.goalId !== null) {
      const gid = body.goalId.trim()
      goalRow = await db.first('SELECT * FROM goal WHERE id = ?', [gid])
      if (!goalRow) return fail(404, 'goal_not_found', { goalId: gid })
      if (goalRow.project_id !== projectId) return fail(409, 'goal_project_mismatch', { goalId: gid, projectId, goalProjectId: goalRow.project_id })
    }
    const derivedTitle = deriveIntakeTitle(requestText, 120) || 'Chat work request'
    const goalTitle = goalRow
      ? goalRow.title
      : ((typeof body.goalTitle === 'string' && body.goalTitle.trim()) || (typeof body.title === 'string' && body.title.trim()) || derivedTitle)
    const taskTitle = (typeof body.title === 'string' && body.title.trim())
      || (typeof body.goalTitle === 'string' && body.goalTitle.trim())
      || (goalRow ? goalRow.title : derivedTitle)

    // Resolve the owner before creating rows: no_seat_for_role must not leave an orphan goal/task.
    let ownerSession
    let seatRow = null
    if (assignTo === 'role-seat') {
      const roleKeys = [...new Set([runbook.role_id, planningRole])]
      const placeholders = roleKeys.map(() => '?').join(',')
      seatRow = await db.first(
        `SELECT * FROM agent_session
         WHERE project_id = ? AND control_state = 'active' AND role_id IN (${placeholders})
         ORDER BY CASE WHEN observed_status = 'idle' THEN 0 WHEN observed_status = 'running' THEN 1 ELSE 2 END,
                  CASE WHEN last_seen_at IS NULL THEN 0 ELSE 1 END, last_seen_at ASC, session_id ASC
         LIMIT 1`,
        [projectId, ...roleKeys],
      )
      if (!seatRow) return fail(409, 'no_seat_for_role', { roleId: runbook.role_id, role: planningRole, projectId })
      ownerSession = seatRow.session_id
    } else {
      ownerSession = body.sessionId.trim()
      seatRow = await loadSeatBySession(db, ownerSession)
    }
    const ownerKind = assignTo

    const acceptanceItems = acceptance ?? [{
      criterion: deriveIntakeTitle(requestText, 300) || 'Chat request completed and reported on the board',
      evidenceKind: 'chat-intake',
    }]
    const goalCriteria = acceptanceItems.map((item) => ({ criterion: item.criterion, evidenceKind: item.evidenceKind }))
    const dueAtIso = dueAt ?? new Date(Date.parse(nowIso) + 8 * 60 * 60 * 1000).toISOString()

    if (!goalRow) {
      let gid = null
      let inserted = false
      for (let attempt = 0; attempt < 5 && !inserted; attempt += 1) {
        gid = await nextId(db, 'goal', 'G')
        try {
          await db.run(
            `INSERT INTO goal (id, project_id, parent_goal_id, title, description, status, revision, created_at, updated_at, target_at, started_at, completed_at, success_criteria_json)
             VALUES (?,?,NULL,?,?,'active',1,?,?,?,?,NULL,?)`,
            [gid, projectId, goalTitle, requestText, nowIso, nowIso, dueAtIso, nowIso, JSON.stringify(goalCriteria)],
          )
          inserted = true
        } catch (error) {
          if (!isConstraintError(error)) throw error
        }
      }
      if (!inserted) return fail(409, 'goal_id_conflict', { projectId })
      goalRow = await db.first('SELECT * FROM goal WHERE id = ?', [gid])
    }

    let taskId = null
    let chatRef = null
    let taskInserted = false
    for (let attempt = 0; attempt < 5 && !taskInserted; attempt += 1) {
      const candidate = await nextId(db, 'task', 'T')
      const candidateRef = `chat:${source}:${candidate}`
      const brief = `runbook: ${runbook.id}@${runbook.version} | source: ${source} | assignment: ${assignTo} | chatRef: ${candidateRef}`
      try {
        await db.run(
          `INSERT INTO task (id, project_id, goal_id, parent_task_id, stage_id, title, brief, role, role_id, role_version, inputs_json, goal_text, tasks_json, acceptance, fallback, owner_session, status, dependencies_json, revision, created_at, updated_at, submitted_at, done_at, due_at, started_at, acceptance_json, knowledge_refs_json)
           VALUES (?,?,?,NULL,NULL,?,?,?,?,?,'[]',?,'[]',NULL,NULL,?,'assigned','[]',1,?,?,NULL,NULL,?,NULL,?,?)`,
          [candidate, projectId, goalRow.id, taskTitle, brief, roleRow.name, runbook.role_id, roleVersion, requestText, ownerSession, nowIso, nowIso, dueAtIso, JSON.stringify(acceptanceItems), '[]'],
        )
        taskId = candidate
        chatRef = candidateRef
        taskInserted = true
      } catch (error) {
        if (!isConstraintError(error)) throw error
      }
    }
    if (!taskInserted) return fail(409, 'task_id_conflict', { projectId })
    const taskRow = await db.first('SELECT * FROM task WHERE id = ?', [taskId])

    const assignmentInputs = [`pm-task:${taskId}`, `runbook:${runbook.id}@${runbook.version}`, `chat-source:${source}`]
    if (idemKey) assignmentInputs.push(`chat-idem:${idemKey}`)
    const assignmentResult = await createAssignment({ FINDINGS_DB: findingsBinding(env, db) }, {
      role: planningRole,
      roleId: runbook.role_id,
      roleVersion,
      title: taskTitle,
      brief: requestText,
      goal: goalTitle,
      tasks: [taskId],
      acceptance: JSON.stringify(acceptanceItems),
      inputs: assignmentInputs,
      ownerSession,
      status: 'assigned',
    })
    if (!assignmentResult.ok) {
      return fail(assignmentResult.status ?? 400, 'assignment_create_failed', {
        errors: assignmentResult.errors ?? ['assignment creation failed'],
        projectId,
        goalId: goalRow.id,
        taskId,
        chatRef,
      })
    }
    return intakeResponse(db, {
      projectId,
      goalRow,
      taskRow,
      assignment: assignmentResult.assignment,
      runbookRow: runbook,
      runbookName: runbook.name,
      ownerKind,
      seatRow,
      created: true,
      chatRef,
    })
  }

  // -------------------------------------------------------------------------
  // POST /api/pm/relay/send — HOST-ONLY host-mediated Watchdog relay delivery
  // (T-694; rf_c467a7ca46574ec19e9efeec). The Host (not the Advisor) delivers an
  // Advisor plan/blocker summary to the assigned owner session through the
  // governance Watchdog relay. Sender identity is always the Watchdog
  // ("watchdog"), never a client-supplied value; rows are idempotent by
  // correlationId via (source='system', source_ref). The existing DSH relay
  // poller delivers queued agent rows to a live agent or leaves them queued.
  // -------------------------------------------------------------------------
  async function handleRelaySend(request, env, db, url, nowIso, actor) {
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    for (const key of Object.keys(body)) {
      if (/^sender/i.test(key) || key === 'from') {
        return fail(400, 'validation_failed', { errors: [`sender identity is assigned by the host; field not accepted: ${key}`] })
      }
    }
    const keyCheck = checkKeys(body, {
      required: ['recipientAgentId', 'correlationId', 'body'],
      allowed: ['recipientAgentId', 'correlationId', 'subject', 'body', 'originSession', 'originSurface', 'taskId', 'assignmentId', 'metadata'],
    })
    const errors = [...keyCheck.errors]
    if (body.recipientAgentId !== undefined && !singleLine(body.recipientAgentId, 120)) errors.push('recipientAgentId must be a non-empty single-line string of at most 120 characters')
    if (body.correlationId !== undefined && !singleLine(body.correlationId, 200)) errors.push('correlationId must be a non-empty single-line string of at most 200 characters')
    if (body.subject !== undefined && body.subject !== null && !singleLine(body.subject, 200)) errors.push('subject must be a non-empty single-line string of at most 200 characters or null')
    if (body.body !== undefined && !multiLine(body.body, 8000)) errors.push('body must be a non-empty string of at most 8000 characters')
    if (body.originSession !== undefined && body.originSession !== null && !singleLine(body.originSession, 120)) errors.push('originSession must be a single-line string of at most 120 characters or null')
    if (body.originSurface !== undefined && body.originSurface !== null && !singleLine(body.originSurface, 80)) errors.push('originSurface must be a single-line string of at most 80 characters or null')
    if (body.taskId !== undefined && body.taskId !== null && !singleLine(body.taskId, 64)) errors.push('taskId must be a single-line string of at most 64 characters or null')
    if (body.assignmentId !== undefined && body.assignmentId !== null && !singleLine(body.assignmentId, 120)) errors.push('assignmentId must be a single-line string of at most 120 characters or null')
    if (body.metadata !== undefined && body.metadata !== null && !isPlainObject(body.metadata)) errors.push('metadata must be an object or null')
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })
    const recipientAgentId = body.recipientAgentId.trim()
    const correlationId = body.correlationId.trim()
    const relayBody = body.body.trim()
    const subject = typeof body.subject === 'string' && body.subject.trim() ? body.subject.trim() : null
    const metadata = isPlainObject(body.metadata) ? body.metadata : {}
    const metadataJson = JSON.stringify({
      ...metadata,
      originSession: body.originSession ?? null,
      originSurface: body.originSurface ?? null,
      correlationId,
      taskId: body.taskId ?? null,
      assignmentId: body.assignmentId ?? null,
      deliveredBy: 'host:desktop-pm-advisor',
    })
    if (metadataJson.length > 4000) return fail(400, 'validation_failed', { errors: ['metadata is too large (max 4000 bytes of JSON)'] })
    const id = `relay_${crypto.randomUUID()}`
    try {
      await db.run(
        `INSERT INTO watchdog_relay_messages
           (id, thread_id, sender_kind, sender_agent_id, recipient_kind, recipient_agent_id, subject, body, source, source_ref, status, review_status, created_at, metadata_json)
         VALUES (?, ?, 'watchdog', NULL, 'agent', ?, ?, ?, 'system', ?, 'queued', 'not_required', ?, ?)`,
        [id, correlationId, recipientAgentId, subject, relayBody, correlationId, nowIso, metadataJson],
      )
    } catch (error) {
      if (!isConstraintError(error)) return fail(500, 'relay_insert_failed', { errors: [String(error?.message ?? error)] })
      const existing = await db.first("SELECT * FROM watchdog_relay_messages WHERE source = 'system' AND source_ref = ?", [correlationId])
      if (!existing) return fail(500, 'relay_insert_failed', { errors: [String(error?.message ?? error)] })
      const samePayload = existing.recipient_kind === 'agent'
        && existing.recipient_agent_id === recipientAgentId
        && (existing.subject ?? null) === subject
        && existing.body === relayBody
      if (!samePayload) {
        return fail(409, 'relay_correlation_conflict', { correlationId, relayId: existing.id, reason: 'correlationId already exists with a different recipient, subject or body' })
      }
      return json(200, {
        ok: true, relayId: existing.id, correlationId, recipientAgentId,
        status: existing.status, reviewStatus: existing.review_status, replayed: true, audit: 'existing',
      })
    }
    const row = await db.first('SELECT * FROM watchdog_relay_messages WHERE id = ?', [id])
    const auditRow = await db.first('SELECT * FROM watchdog_relay_message_events WHERE message_id = ? ORDER BY id LIMIT 1', [id])
    return json(201, {
      ok: true, relayId: id, correlationId, recipientAgentId,
      status: row?.status ?? 'queued', reviewStatus: row?.review_status ?? 'not_required',
      replayed: false,
      audit: auditRow ? { id: auditRow.id, event: auditRow.event, actor: auditRow.actor, at: auditRow.at } : null,
    })
  }

  async function handleChatUpdate(request, env, db, url, nowIso, actor) {
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = normalizeOptionalStrings(parsed.body, ['sessionId', 'toStatus', 'note', 'kind', 'assignmentId', 'idempotencyKey'])
    const keyCheck = checkKeys(body, {
      required: ['taskId'],
      allowed: ['taskId', 'sessionId', 'toStatus', 'expectedRevision', 'note', 'kind', 'assignmentId', 'ownerAccepted', 'idempotencyKey'],
    })
    const errors = [...keyCheck.errors]
    if (body.taskId !== undefined && !singleLine(body.taskId, 64)) errors.push('taskId must be a non-empty string of at most 64 characters')
    if (body.sessionId !== undefined && !singleLine(body.sessionId, 120)) errors.push('sessionId must be a single-line string of at most 120 characters')
    if (body.toStatus !== undefined && !PM_CHAT_UPDATE_STATUSES.includes(body.toStatus)) errors.push(`toStatus must be one of: ${PM_CHAT_UPDATE_STATUSES.join(', ')}`)
    if (body.expectedRevision !== undefined && (!Number.isInteger(body.expectedRevision) || body.expectedRevision < 1)) errors.push('expectedRevision must be a positive integer')
    if (body.note !== undefined && !multiLine(body.note, 4000)) errors.push('note must be a non-empty string of at most 4000 characters')
    if (body.kind !== undefined && !PM_CHAT_UPDATE_KINDS.includes(body.kind)) errors.push(`kind must be one of: ${PM_CHAT_UPDATE_KINDS.join(', ')}`)
    if (body.assignmentId !== undefined && body.assignmentId !== null && !singleLine(body.assignmentId, 120)) errors.push('assignmentId must be a single-line string of at most 120 characters or null')
    if (body.ownerAccepted !== undefined && typeof body.ownerAccepted !== 'boolean') errors.push('ownerAccepted must be a boolean')
    if (body.idempotencyKey !== undefined && !singleLine(body.idempotencyKey, 200)) errors.push('idempotencyKey must be a single-line string of at most 200 characters')
    const toStatus = typeof body.toStatus === 'string' && body.toStatus.trim() ? body.toStatus.trim() : null
    const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim() : null
    const kind = body.kind ?? (toStatus ? 'status' : 'question')
    if (!note && !toStatus) errors.push('note or toStatus is required')
    if (kind === 'result' && !note) errors.push('note is required when kind is result')
    if (kind === 'question' && !note) errors.push('note is required when kind is question')
    if ((note || kind === 'result') && body.sessionId === undefined) errors.push('sessionId is required when note or kind=result is provided')
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })

    const taskId = body.taskId.trim()
    const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : null
    const idemKey = typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim() ? body.idempotencyKey.trim() : null
    const task = await db.first('SELECT * FROM task WHERE id = ?', [taskId])
    if (!task) return fail(404, 'task_not_found', { taskId })
    const pilotError = await pilotOnlyError(db, task.project_id)
    if (pilotError) return pilotError
    const initialStatus = task.status
    const sameStatus = toStatus !== null && toStatus === initialStatus
    // done -> done is an idempotent no-op: the task is already accepted/closed, so do not demand
    // ownerAccepted again; it does not need the done evidence gate either (it is already done).
    if (toStatus === 'done' && !sameStatus && body.ownerAccepted !== true) return fail(403, 'owner_acceptance_required', { taskId, required: 'ownerAccepted: true' })

    // A note/result must land on the task's intake assignment and respect its owner.
    const needsArtifact = note !== null
    let assignment = null
    if (needsArtifact) {
      const links = await findTaskAssignments(db, taskId)
      if (body.assignmentId !== undefined && body.assignmentId !== null) {
        const wanted = body.assignmentId.trim()
        const linked = links.find((row) => row.id === wanted)
        if (!linked) {
          const any = await db.first('SELECT * FROM planning_assignments WHERE id = ?', [wanted])
          if (!any) return fail(404, 'assignment_not_found', { assignmentId: wanted })
          return fail(409, 'assignment_task_mismatch', { taskId, assignmentId: wanted })
        }
        assignment = linked
      } else {
        if (links.length === 0) return fail(404, 'assignment_not_found', { taskId })
        assignment = links[0]
      }
      if (assignment.owner_session && assignment.owner_session !== sessionId) {
        return fail(403, 'assignment_owner_mismatch', { assignmentId: assignment.id, ownerSession: assignment.owner_session, sessionId })
      }
    }

    // Idempotent artifact replay: a repeated chat-update key reuses its lead_log artifact.
    let artifactRow = null
    if (idemKey && assignment) {
      const rows = await db.all('SELECT * FROM planning_artifacts WHERE assignment_id = ? ORDER BY created_at, rowid', [assignment.id])
      for (const row of rows) {
        const structured = parseJson(row.structured, {})
        if (structured && structured.chatUpdate === true && structured.chatIdem === idemKey) { artifactRow = row; break }
      }
    }
    const artifactReused = Boolean(artifactRow)
    const artifactStructured = artifactRow ? parseJson(artifactRow.structured, {}) : null
    // A previous same-status no-op note (fromStatus === toStatus) must replay as a no-op too,
    // even if the task has since moved, so a replay can never re-open a task.
    const priorNoopReplay = Boolean(artifactReused && artifactStructured && typeof artifactStructured.fromStatus === 'string' && artifactStructured.fromStatus === artifactStructured.toStatus)

    const ensureArtifact = async () => {
      if (!needsArtifact) return { ok: true, artifact: null }
      if (artifactRow) return { ok: true, artifact: artifactApi(artifactRow) }
      const structured = { chatUpdate: true, kind, taskId, fromStatus: initialStatus, toStatus: toStatus ?? null, sessionId, at: nowIso }
      if (idemKey) structured.chatIdem = idemKey
      const result = await submitArtifact({ FINDINGS_DB: findingsBinding(env, db) }, {
        kind: 'lead_log',
        assignmentId: assignment.id,
        title: `Chat ${kind} update: ${task.title}`,
        bodyMd: note,
        structured,
        authorSession: sessionId,
        status: 'submitted',
      })
      if (!result.ok) return { ok: false, status: result.status ?? 400, errors: result.errors ?? ['artifact creation failed'] }
      artifactRow = await db.first('SELECT * FROM planning_artifacts WHERE id = ?', [result.artifact.id])
      return { ok: true, artifact: artifactApi(artifactRow) }
    }

    const ensureResultEvidence = async () => {
      if (kind !== 'result') return { ok: true, evidence: null }
      const path = artifactRow ? `planning-artifact:${artifactRow.id}` : null
      if (path) {
        const existing = await db.first('SELECT * FROM evidence WHERE task_id = ? AND path = ? ORDER BY created_at, rowid LIMIT 1', [taskId, path])
        if (existing) return { ok: true, evidence: evidenceRowApi(existing) }
      }
      if (note === null || sessionId === null || !artifactRow) {
        return { ok: false, status: 400, error: 'chat_evidence_requires_artifact', errors: ['result note requires an artifact before chat-result evidence can be recorded'] }
      }
      const digest = await sha256Hex(note)
      const evidenceId = randomKey('ev')
      await db.run(
        `INSERT INTO evidence (id, task_id, goal_id, repo_binding_id, deliverable_id, kind, path, digest, produced_by, produced_at, verification, reviewer_ref, supersedes_id, created_at)
         VALUES (?,?,?,NULL,NULL,'chat-result',?,?,?,?,'unverified',NULL,NULL,?)`,
        [evidenceId, taskId, task.goal_id ?? null, path, digest, sessionId, nowIso, nowIso],
      )
      const row = await db.first('SELECT * FROM evidence WHERE id = ?', [evidenceId])
      return { ok: true, evidence: evidenceRowApi(row) }
    }

    const runTransition = async () => {
      if (!toStatus) return { ok: true, transitioned: false, data: null }
      if (sameStatus || priorNoopReplay) {
        // A status note that names the task's current status is a valid no-op, not a board
        // transition: do not call the board command (which rejects same-status moves like
        // in_progress->in_progress or review->review as invalid_transition). CAS is still
        // checked when the caller supplies expectedRevision.
        // Exception: if this idempotency key already recorded a real transition (whose target
        // now equals the current status), fall through so handleCommand replays the stored
        // command instead of starting a new transition; a prior no-op replay has no command.
        const priorKey = idemKey ? `chat-update:${taskId}:${idemKey}` : null
        const prior = priorKey ? await db.first('SELECT idempotency_key FROM board_command WHERE idempotency_key = ?', [priorKey]) : null
        if (!prior) {
          if (body.expectedRevision !== undefined && body.expectedRevision !== Number(task.revision)) {
            return { ok: false, status: 409, data: { ok: false, error: 'cas_conflict', taskId, current: { status: task.status, revision: Number(task.revision) } } }
          }
          return { ok: true, transitioned: false, data: null }
        }
        // A real transition was recorded under this key: fall through to the board command replay.
      }
      const expectedRevision = body.expectedRevision ?? Number(task.revision)
      const idem = idemKey ? `chat-update:${taskId}:${idemKey}` : `chat-update:${taskId}:${toStatus}:${expectedRevision}:${initialStatus}`
      const synth = new Request('https://pm.internal/api/pm/command', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-host-token': env?.HOST_TOKEN || '' },
        body: JSON.stringify({ idempotencyKey: idem, taskId, toStatus, expectedRevision, fromStatus: initialStatus }),
      })
      const res = await handleCommand(synth, env, db, new URL('https://pm.internal/api/pm/command'), nowIso, actor || sessionId || 'pm-api')
      let data = null
      try { data = await res.json() } catch { data = { ok: false, error: 'invalid_transition_response' } }
      if (res.status !== 200 || data?.ok !== true) return { ok: false, status: res.status, data: data ?? { ok: false, error: 'transition_refused' } }
      return { ok: true, transitioned: true, data }
    }

    let artifact = null
    let evidence = null
    let transition = { ok: true, transitioned: false, data: null }

    if (toStatus === 'done' && !sameStatus) {
      // Done needs evidence to exist BEFORE the transition. A non-result note relies on existing evidence,
      // so refuse before writing anything; a result note creates the chat-result evidence below first.
      if (kind !== 'result') {
        const existingEvidence = await db.first('SELECT COUNT(*) AS n FROM evidence WHERE task_id = ?', [taskId])
        if (Number(existingEvidence?.n ?? 0) === 0) return fail(409, 'done_requires_evidence', { taskId })
      }
      const artifactResult = await ensureArtifact()
      if (!artifactResult.ok) return fail(artifactResult.status, 'artifact_create_failed', { errors: artifactResult.errors })
      artifact = artifactResult.artifact
      const evidenceResult = await ensureResultEvidence()
      if (!evidenceResult.ok) return fail(evidenceResult.status, evidenceResult.error ?? 'evidence_failed', { errors: evidenceResult.errors ?? ['evidence creation failed'] })
      evidence = evidenceResult.evidence
      const evidenceCountRow = await db.first('SELECT COUNT(*) AS n FROM evidence WHERE task_id = ?', [taskId])
      if (Number(evidenceCountRow?.n ?? 0) === 0) {
        return fail(409, 'done_requires_evidence', { taskId, ...(artifact ? { artifact } : {}), ...(evidence ? { evidence } : {}) })
      }
      transition = await runTransition()
      if (!transition.ok) return json(transition.status, { ...transition.data, ...(artifact ? { artifact } : {}), ...(evidence ? { evidence } : {}) })
    } else {
      if (toStatus) {
        transition = await runTransition()
        if (!transition.ok) return json(transition.status, transition.data)
      }
      const artifactResult = await ensureArtifact()
      if (!artifactResult.ok) return fail(artifactResult.status, 'artifact_create_failed', { errors: artifactResult.errors, ...(transition.transitioned ? { transitioned: true, taskId, toStatus } : {}) })
      artifact = artifactResult.artifact
      const evidenceResult = await ensureResultEvidence()
      if (!evidenceResult.ok) return fail(evidenceResult.status, evidenceResult.error ?? 'evidence_failed', { errors: evidenceResult.errors ?? ['evidence creation failed'], ...(artifact ? { artifact } : {}) })
      evidence = evidenceResult.evidence
    }

    const finalRow = await db.first('SELECT * FROM task WHERE id = ?', [taskId])
    const seatMap = await loadSeatMap(db, task.project_id)
    const stats = await taskStatsFor(db, taskId)
    const tData = transition.data
    const fromStatusOut = tData?.from ?? initialStatus
    const toStatusOut = tData?.to ?? finalRow.status
    return json(200, {
      ok: true,
      taskId,
      fromStatus: fromStatusOut,
      toStatus: toStatusOut,
      transitioned: Boolean(transition.transitioned && tData),
      replayed: Boolean(artifactReused || tData?.replayed),
      task: taskApi(finalRow, seatMap, stats),
      artifact: artifact ?? null,
      evidence: evidence ?? null,
    })
  }

  async function handleTaskDetail(request, env, db, url, nowIso) {
    const rawTaskId = url.searchParams.get('taskId')
    if (rawTaskId === null || rawTaskId.trim() === '') return fail(400, 'validation_failed', { errors: ['taskId is required'] })
    if (rawTaskId.length > 64) return fail(400, 'validation_failed', { errors: ['taskId must be at most 64 characters'] })
    const taskId = rawTaskId.trim()
    const taskRow = await db.first('SELECT * FROM task WHERE id = ?', [taskId])
    if (!taskRow) return fail(404, 'task_not_found', { taskId })
    const projectId = taskRow.project_id
    const seatMap = await loadSeatMap(db, projectId)
    const stats = await taskStatsFor(db, taskId)
    const task = taskApi(taskRow, seatMap, stats)
    let goal = null
    if (taskRow.goal_id) {
      const goalRow = await db.first('SELECT * FROM goal WHERE id = ?', [taskRow.goal_id])
      if (goalRow) {
        const goalTaskRows = await db.all('SELECT status FROM task WHERE goal_id = ?', [goalRow.id])
        const counts = { ...EMPTY_TASK_COUNTS }
        for (const row of goalTaskRows) addTaskCount(counts, row.status)
        goal = goalApi(goalRow, counts)
      }
    }
    const rawAssignments = await findTaskAssignments(db, taskId, { includeTaskLinks: true })
    const runbookCache = new Map()
    const assignments = []
    for (const row of rawAssignments) {
      const normalized = assignmentRawApi(row)
      let runbookName = null
      if (normalized.runbookId) {
        if (runbookCache.has(normalized.runbookId)) runbookName = runbookCache.get(normalized.runbookId)
        else {
          const rb = await db.first('SELECT name FROM runbooks WHERE id = ?', [normalized.runbookId])
          runbookName = rb ? rb.name : null
          runbookCache.set(normalized.runbookId, runbookName)
        }
      }
      assignments.push({
        ...normalized,
        runbookName,
        chatRef: normalized.chatSource ? `chat:${normalized.chatSource}:${taskId}` : null,
      })
    }
    const assignmentIds = assignments.map((item) => item.id)
    let artifacts = []
    if (assignmentIds.length > 0) {
      const artifactRows = await db.all(
        `SELECT * FROM planning_artifacts WHERE assignment_id IN (${assignmentIds.map(() => '?').join(',')}) ORDER BY created_at, rowid`,
        assignmentIds,
      )
      artifacts = artifactRows.map(artifactApi)
    }
    const evidenceRows = await db.all('SELECT * FROM evidence WHERE task_id = ? ORDER BY created_at, rowid', [taskId])
    const eventRows = await db.all("SELECT * FROM board_event WHERE entity_type = 'task' AND entity_id = ? ORDER BY seq DESC LIMIT 20", [taskId])
    const events = eventRows.reverse().map(eventApi)
    return json(200, {
      ok: true,
      taskId,
      projectId,
      task,
      goal,
      assignment: assignments[0] ?? null,
      assignments,
      artifacts,
      evidence: evidenceRows.map(evidenceRowApi),
      events,
      asOf: nowIso,
    })
  }

  async function handleCommand(request, env, db, url, nowIso, actor) {
    if (typeof boardApi !== 'function') return fail(500, 'board_api_unavailable')
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    const keyCheck = checkKeys(body, {
      required: ['idempotencyKey', 'taskId', 'toStatus', 'expectedRevision'],
      allowed: ['idempotencyKey', 'taskId', 'toStatus', 'expectedRevision', 'fromStatus', 'kind'],
    })
    const errors = [...keyCheck.errors]
    if (body.idempotencyKey !== undefined && !singleLine(body.idempotencyKey, 200)) errors.push('idempotencyKey must be a single-line string of at most 200 characters')
    if (body.taskId !== undefined && !singleLine(body.taskId, 64)) errors.push('taskId must be a non-empty string of at most 64 characters')
    if (body.toStatus !== undefined && !singleLine(body.toStatus, 32)) errors.push('toStatus must be a non-empty string of at most 32 characters')
    if (body.expectedRevision !== undefined && (!Number.isInteger(body.expectedRevision) || body.expectedRevision < 1)) errors.push('expectedRevision must be a positive integer')
    if (body.fromStatus !== undefined && !singleLine(body.fromStatus, 32)) errors.push('fromStatus must be a non-empty string of at most 32 characters')
    if (body.kind !== undefined && body.kind !== 'transition') errors.push('kind must be transition')
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })
    const forward = {
      idempotencyKey: body.idempotencyKey.trim(),
      taskId: body.taskId.trim(),
      toStatus: body.toStatus.trim(),
      expectedRevision: body.expectedRevision,
    }
    if (body.fromStatus !== undefined) forward.fromStatus = body.fromStatus.trim()
    if (body.kind !== undefined) forward.kind = body.kind
    const forwardRequest = new Request('https://pm.internal/api/board/command', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-host-token': request.headers.get('x-host-token') || '',
      },
      body: JSON.stringify(forward),
    })
    return boardApi(forwardRequest, env)
  }

  async function parseBody(request, maxBytes = MAX_BODY_BYTES) {
    const text = await request.text()
    if (text.length > maxBytes) return { error: fail(413, 'payload_too_large', { maxBytes }) }
    let body
    try { body = JSON.parse(text) } catch { return { error: fail(400, 'invalid_json') } }
    if (!isPlainObject(body)) return { error: fail(400, 'validation_failed', { errors: ['body must be a JSON object'] }) }
    return { body }
  }

  // -------------------------------------------------------------------------
  // Watchdog relay: review and delivery (0020 watchdog_relay_messages).
  //
  // The table was built for a conversation — status (queued/delivered/read/
  // blocked/dropped), review_status (pending/cleared/flagged/blocked),
  // thread_id, reviewed_by/at/note, delivered_at/read_at, and an events table
  // the insert and update triggers fill — but only the insert was ever written.
  // So an agent's question stayed review_status='pending' forever, a watchdog
  // reply stayed status='queued' with nothing to acknowledge it, and no caller
  // could read a thread. These are the missing verbs; the triggers audit them.
  // -------------------------------------------------------------------------

  const RELAY_LIMIT_DEFAULT = 50
  const RELAY_LIMIT_MAX = 200
  const RELAY_DECISIONS = new Set(['cleared', 'flagged', 'blocked'])
  const RELAY_ACK_STATUSES = new Set(['delivered', 'read'])

  const relayLimit = (raw) => {
    const parsed = Number.parseInt(raw ?? '', 10)
    if (!Number.isFinite(parsed)) return RELAY_LIMIT_DEFAULT
    return Math.min(Math.max(parsed, 1), RELAY_LIMIT_MAX)
  }

  const relayMetadata = (raw) => {
    if (typeof raw !== 'string' || raw === '') return {}
    try {
      const parsed = JSON.parse(raw)
      return isPlainObject(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }

  const relayMessage = (row) => ({
    id: row.id,
    threadId: row.thread_id ?? null,
    senderKind: row.sender_kind,
    senderAgentId: row.sender_agent_id ?? null,
    senderAddress: row.sender_address ?? null,
    recipientKind: row.recipient_kind,
    recipientAgentId: row.recipient_agent_id ?? null,
    subject: row.subject ?? null,
    body: row.body,
    source: row.source,
    sourceRef: row.source_ref ?? null,
    status: row.status,
    reviewStatus: row.review_status,
    reviewedBy: row.reviewed_by ?? null,
    reviewedAt: row.reviewed_at ?? null,
    reviewNote: row.review_note ?? null,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at ?? null,
    readAt: row.read_at ?? null,
    metadata: relayMetadata(row.metadata_json),
  })

  // GET /api/pm/relay/inbox — what agents asked the watchdog that still waits on a person.
  async function handleRelayInbox(request, env, db, url) {
    const limit = relayLimit(url.searchParams.get('limit'))
    const rows = await db.all(
      `SELECT * FROM watchdog_relay_messages
        WHERE recipient_kind = 'watchdog' AND (review_status = 'pending' OR status = 'queued')
        ORDER BY created_at, id LIMIT ?`,
      [limit],
    )
    const counts = await db.first(
      `SELECT
         SUM(CASE WHEN review_status = 'pending' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued
       FROM watchdog_relay_messages WHERE recipient_kind = 'watchdog'`,
    )
    return json(200, {
      ok: true,
      limit,
      pending: Number(counts?.pending ?? 0),
      queued: Number(counts?.queued ?? 0),
      messages: rows.map(relayMessage),
    })
  }

  // GET /api/pm/relay/thread?id=|threadId= — one conversation: its messages and events.
  async function handleRelayThread(request, env, db, url) {
    const anchorId = url.searchParams.get('id') ?? url.searchParams.get('threadId')
    if (!singleLine(anchorId ?? '', 200)) {
      return fail(400, 'validation_failed', { errors: ['id or threadId is required (at most 200 characters)'] })
    }
    const anchor = await db.first('SELECT * FROM watchdog_relay_messages WHERE id = ?', [anchorId])
    if (!anchor) return fail(404, 'relay_message_not_found', { id: anchorId })
    const key = anchor.thread_id ?? anchor.id
    const rows = await db.all(
      `SELECT * FROM watchdog_relay_messages WHERE id = ? OR thread_id = ? ORDER BY created_at, id`,
      [key, key],
    )
    const events = await db.all(
      `SELECT e.* FROM watchdog_relay_message_events e
         JOIN watchdog_relay_messages m ON m.id = e.message_id
        WHERE m.id = ? OR m.thread_id = ?
        ORDER BY e.id`,
      [key, key],
    )
    return json(200, {
      ok: true,
      threadId: key,
      messages: rows.map(relayMessage),
      events: events.map((event) => ({
        id: event.id,
        messageId: event.message_id,
        event: event.event,
        actor: event.actor ?? null,
        oldStatus: event.old_status ?? null,
        newStatus: event.new_status ?? null,
        oldReviewStatus: event.old_review_status ?? null,
        newReviewStatus: event.new_review_status ?? null,
        at: event.at,
      })),
    })
  }

  // POST /api/pm/relay/review — decide one message addressed to the watchdog, and
  // optionally answer it in the same thread. A cleared or flagged message may carry a
  // reply, which lands as a watchdog-sourced row queued for the agent that asked; a
  // blocked one is refused and answered with nothing.
  async function handleRelayReview(request, env, db, url, nowIso, actor) {
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    const keyCheck = checkKeys(body, {
      required: ['id', 'decision'],
      allowed: ['id', 'decision', 'note', 'reply', 'replySubject'],
    })
    const errors = [...keyCheck.errors]
    if (body.id !== undefined && !singleLine(body.id, 200)) {
      errors.push('id must be a non-empty single-line string of at most 200 characters')
    }
    if (body.decision !== undefined && !RELAY_DECISIONS.has(body.decision)) {
      errors.push(`decision must be one of: ${[...RELAY_DECISIONS].join(', ')}`)
    }
    if (body.note !== undefined && body.note !== null && !multiLine(body.note, 2000)) {
      errors.push('note must be a non-empty string of at most 2000 characters or null')
    }
    if (body.reply !== undefined && body.reply !== null && !multiLine(body.reply, 8000)) {
      errors.push('reply must be a non-empty string of at most 8000 characters or null')
    }
    if (body.replySubject !== undefined && body.replySubject !== null && !singleLine(body.replySubject, 200)) {
      errors.push('replySubject must be a non-empty single-line string of at most 200 characters or null')
    }
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })

    const messageId = body.id.trim()
    const row = await db.first('SELECT * FROM watchdog_relay_messages WHERE id = ?', [messageId])
    if (!row) return fail(404, 'relay_message_not_found', { id: messageId })
    if (row.recipient_kind !== 'watchdog') {
      return fail(409, 'relay_not_reviewable', {
        reason: 'only a message addressed to the watchdog is reviewed',
        recipientKind: row.recipient_kind,
      })
    }
    if (row.review_status !== 'pending') {
      return fail(409, 'relay_already_reviewed', {
        reviewStatus: row.review_status,
        reviewedBy: row.reviewed_by ?? null,
        reviewedAt: row.reviewed_at ?? null,
      })
    }

    const decision = body.decision
    const reviewer = actor || 'watchdog'
    await db.run(
      `UPDATE watchdog_relay_messages
          SET review_status = ?, status = ?, reviewed_by = ?, reviewed_at = ?, review_note = ?
        WHERE id = ?`,
      [decision, decision === 'blocked' ? 'blocked' : 'read', reviewer, nowIso, body.note ?? null, messageId],
    )

    let replyId = null
    const replyText = typeof body.reply === 'string' ? body.reply.trim() : ''
    if (decision !== 'blocked' && replyText && row.sender_agent_id) {
      const threadKey = row.thread_id ?? row.id
      const subject = body.replySubject ?? (row.subject ? `Re: ${row.subject}` : null)
      replyId = `relay_${crypto.randomUUID()}`
      await db.run(
        `INSERT INTO watchdog_relay_messages
           (id, thread_id, sender_kind, sender_agent_id, recipient_kind, recipient_agent_id,
            subject, body, source, source_ref, status, review_status, created_at, metadata_json)
         VALUES (?, ?, 'watchdog', NULL, 'agent', ?, ?, ?, 'owner', ?, 'queued', 'not_required', ?, ?)`,
        [
          replyId, threadKey, row.sender_agent_id, subject, replyText, row.id, nowIso,
          JSON.stringify({ inReplyTo: row.id, reviewedBy: reviewer, decision }),
        ],
      )
    }

    const updated = await db.first('SELECT * FROM watchdog_relay_messages WHERE id = ?', [messageId])
    return json(200, {
      ok: true,
      message: relayMessage(updated),
      replyId,
      threadId: updated.thread_id ?? updated.id,
    })
  }

  // POST /api/pm/relay/ack — the delivery side: an agent's mailbox moves queued rows to
  // delivered, and delivered ones to read. Forward transitions only, agent rows only.
  async function handleRelayAck(request, env, db, url, nowIso) {
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    const keyCheck = checkKeys(body, { required: ['ids'], allowed: ['ids', 'status'] })
    const errors = [...keyCheck.errors]
    if (body.ids !== undefined) {
      if (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.length > 100) {
        errors.push('ids must be an array of 1 to 100 message ids')
      } else if (!body.ids.every((id) => typeof id === 'string' && singleLine(id, 200))) {
        errors.push('every id must be a non-empty single-line string of at most 200 characters')
      }
    }
    const status = body.status === undefined ? 'delivered' : body.status
    if (!RELAY_ACK_STATUSES.has(status)) {
      errors.push(`status must be one of: ${[...RELAY_ACK_STATUSES].join(', ')}`)
    }
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })

    const ids = [...new Set(body.ids.map((id) => id.trim()))]
    const placeholders = ids.map(() => '?').join(', ')
    const rows = await db.all(
      `SELECT id, status, recipient_kind FROM watchdog_relay_messages WHERE id IN (${placeholders})`,
      ids,
    )
    const acknowledged = []
    const skipped = []
    for (const row of rows) {
      const forward = row.recipient_kind === 'agent' && (status === 'delivered'
        ? row.status === 'queued'
        : row.status === 'queued' || row.status === 'delivered')
      if (!forward) {
        skipped.push({ id: row.id, status: row.status, reason: 'not a forward transition for an agent mailbox' })
        continue
      }
      await db.run(
        status === 'delivered'
          ? `UPDATE watchdog_relay_messages SET status = 'delivered', delivered_at = ? WHERE id = ?`
          : `UPDATE watchdog_relay_messages SET status = 'read', read_at = ? WHERE id = ?`,
        [nowIso, row.id],
      )
      acknowledged.push(row.id)
    }
    const missing = ids.filter((id) => !rows.some((row) => row.id === id))
    return json(200, { ok: true, status, acknowledged, skipped, missing })
  }

  // -------------------------------------------------------------------------
  // Router
  // GET /api/pm/watchdog/status — one read for the Watchdog command view: the owner's posture,
  // what waits on a person (approvals and the relay inbox), and how much is queued for agents.
  // The view used to call a route nothing served; this is that route.
  async function handleWatchdogStatus(request, env, db, url, nowIso) {
    const pilot = await readConfig(db, 'pilot_project_id', PILOT_PROJECT_ID)
    const projectId = (url.searchParams.get('projectId') || (typeof pilot === 'string' && pilot) || PILOT_PROJECT_ID).trim()
    const project = await loadProject(db, projectId)
    if (!project) return fail(404, 'project_not_found', { projectId })
    clockIso = nowIso
    const posture = await loadWatch(db)
    const approvals = await loadApprovals(db, projectId)
    const toWatchdog = await db.first(
      `SELECT SUM(CASE WHEN review_status = 'pending' THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued
         FROM watchdog_relay_messages WHERE recipient_kind = 'watchdog'`,
    )
    const toAgents = await db.first(
      `SELECT SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued,
              SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) AS delivered,
              SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS blocked
         FROM watchdog_relay_messages WHERE recipient_kind = 'agent'`,
    )
    return json(200, {
      ok: true,
      projectId,
      posture,
      approvals,
      relay: {
        awaitingReview: Number(toWatchdog?.pending ?? 0),
        queuedToWatchdog: Number(toWatchdog?.queued ?? 0),
        queuedToAgents: Number(toAgents?.queued ?? 0),
        deliveredToAgents: Number(toAgents?.delivered ?? 0),
        blockedToAgents: Number(toAgents?.blocked ?? 0),
      },
      resolvedAt: nowIso,
    })
  }

  // POST /api/pm/watchdog/chat — the Watchdog command view's question, answered from live data.
  //
  // The view could show posture but had no transport to ask anything, so it said so. This is the
  // transport, and it is deliberately not a model call: the Host holds no model binding, and its
  // own rule is that no metric is invented. Every sentence below comes from a read in this
  // request, and the reply names what it cannot do (rule changes, approvals, credentials) rather
  // than pretending. The exchange is recorded in memory_events, where getWatchdogState reads the
  // watchdog's history, so the owner can see afterwards what was asked and answered.
  async function handleWatchdogChat(request, env, db, url, nowIso, actor) {
    const parsed = await parseBody(request)
    if (parsed.error) return parsed.error
    const body = parsed.body
    const keyCheck = checkKeys(body, {
      required: ['message'],
      allowed: ['message', 'projectId', 'threadId'],
    })
    const errors = [...keyCheck.errors]
    if (body.message !== undefined && !multiLine(body.message, 2000)) {
      errors.push('message must be a non-empty string of at most 2000 characters')
    }
    if (body.projectId !== undefined && body.projectId !== null && !singleLine(body.projectId, 120)) {
      errors.push('projectId must be a single-line string of at most 120 characters or null')
    }
    if (body.threadId !== undefined && body.threadId !== null && !singleLine(body.threadId, 200)) {
      errors.push('threadId must be a single-line string of at most 200 characters or null')
    }
    if (errors.length > 0) return fail(400, 'validation_failed', { errors })

    const pilot = await readConfig(db, 'pilot_project_id', PILOT_PROJECT_ID)
    const projectId = (body.projectId || (typeof pilot === 'string' && pilot) || PILOT_PROJECT_ID).trim()
    const project = await loadProject(db, projectId)
    if (!project) return fail(404, 'project_not_found', { projectId })
    clockIso = nowIso

    const posture = await loadWatch(db)
    const approvals = await loadApprovals(db, projectId)
    const toWatchdog = await db.first(
      `SELECT SUM(CASE WHEN review_status = 'pending' THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued
         FROM watchdog_relay_messages WHERE recipient_kind = 'watchdog'`,
    )
    const toAgents = await db.first(
      `SELECT SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued,
              SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) AS delivered
         FROM watchdog_relay_messages WHERE recipient_kind = 'agent'`,
    )
    // The rule store is the governance table; a deployment without it reports that, never zero.
    let activeRules = null
    try {
      const row = await db.first(`SELECT COUNT(*) AS n FROM governance_rules WHERE status = 'active'`)
      activeRules = Number(row?.n ?? 0)
    } catch {
      activeRules = null
    }

    const relay = {
      awaitingReview: Number(toWatchdog?.pending ?? 0),
      queuedToWatchdog: Number(toWatchdog?.queued ?? 0),
      queuedToAgents: Number(toAgents?.queued ?? 0),
      deliveredToAgents: Number(toAgents?.delivered ?? 0),
    }
    const pendingApprovals = Number(approvals?.pending ?? 0)
    const postureLine = posture.available
      ? `Posture: ${posture.enabled ? 'enabled' : 'disabled'}, mode ${posture.mode ?? 'unknown'}, strictness ${posture.strictness ?? 'unknown'} (revision ${posture.revision ?? 'unknown'}).`
      : `Posture: unavailable — ${posture.reason ?? 'not reported'}.`
    const approvalLine = `Approvals: ${pendingApprovals} awaiting an owner decision.`
    const relayLine = `Relay: ${relay.awaitingReview} message(s) awaiting review, ${relay.queuedToWatchdog} queued to the watchdog, ${relay.queuedToAgents} queued to agents, ${relay.deliveredToAgents} delivered.`
    const ruleLine = activeRules === null
      ? 'Rules: the governance_rules table is not readable on this deployment.'
      : `Rules: ${activeRules} active.`

    // Lead with what was asked; report everything if the question is open-ended.
    const asked = body.message.trim().toLowerCase()
    const lead = /approv|decision|pending/.test(asked) ? approvalLine
      : /relay|agent|message|reply|stuck|block/.test(asked) ? relayLine
        : /rule|policy/.test(asked) ? ruleLine
          : /posture|mode|enforce|observe|watchdog/.test(asked) ? postureLine
            : postureLine
    const rest = [postureLine, approvalLine, relayLine, ruleLine].filter((line) => line !== lead)
    const reply = [
      lead,
      ...rest,
      'This chat reports live state only. Rule changes, approvals, worker pauses and credential actions are not executed here — they go through the owner approval route.',
    ].join('\n')

    const toolsUsed = ['watch_posture', 'approvals', 'relay_counts', ...(activeRules === null ? [] : ['rule_count'])]
    try {
      await db.run(
        `INSERT INTO memory_events (id, scope, project_id, action, detail, actor, at) VALUES (?,?,?,?,?,?,?)`,
        [
          `evt_${crypto.randomUUID()}`, 'project', projectId, 'watchdog',
          JSON.stringify({ question: body.message.trim().slice(0, 500), toolsUsed, pendingApprovals, relay }),
          actor || 'watchdog-chat', nowIso,
        ],
      )
    } catch {
      // The audit row is best-effort: an unreadable memory_events table must not swallow the reply.
    }

    return json(200, {
      ok: true,
      projectId,
      threadId: body.threadId ?? null,
      reply,
      toolsUsed,
      posture,
      approvals: { pending: pendingApprovals, items: approvals?.items ?? [] },
      relay,
      answeredAt: nowIso,
    })
  }

  // -------------------------------------------------------------------------
  const GET_ROUTES = {
    '/api/pm/bootstrap': handleBootstrap,
    '/api/pm/dashboard': handleDashboard,
    '/api/pm/usage': handleUsageGet,
    '/api/pm/agents': handleAgentsGet,
    '/api/pm/agent/commands': handleAgentCommandsGet,
    '/api/pm/knowledge': handleKnowledgeGet,
    '/api/pm/evidence': handleEvidenceGet,
    '/api/pm/task-detail': handleTaskDetail,
    '/api/pm/relay/inbox': handleRelayInbox,
    '/api/pm/relay/thread': handleRelayThread,
    '/api/pm/watchdog/status': handleWatchdogStatus,
  }
  const POST_ROUTES = {
    '/api/pm/focus': handleFocus,
    '/api/pm/velocity': handleVelocity,
    '/api/pm/velocity/sample': handleVelocitySample,
    '/api/pm/goal': handleGoal,
    '/api/pm/task': handleTask,
    '/api/pm/task/assign': handleTaskAssign,
    '/api/pm/evidence': handleEvidence,
    '/api/pm/reward-event': handleRewardEvent,
    '/api/pm/claim': handleClaim,
    '/api/pm/claim/evidence': handleClaimEvidence,
    '/api/pm/knowledge-link': handleKnowledgeLink,
    '/api/pm/agent/register': handleAgentRegister,
    '/api/pm/agent/command': handleAgentCommand,
    '/api/pm/agent/command/receipt': handleAgentReceipt,
    '/api/pm/agent/sync': handleAgentSync,
    '/api/pm/command': handleCommand,
    '/api/pm/intake': handleIntake,
    '/api/pm/chat-update': handleChatUpdate,
    '/api/pm/relay/send': handleRelaySend,
    '/api/pm/watchdog/chat': handleWatchdogChat,
    '/api/pm/relay/review': handleRelayReview,
    '/api/pm/relay/ack': handleRelayAck,
    '/api/pm/usage/record': handleUsageRecord,
    '/api/pm/task-binding': handleTaskBinding,
    '/api/pm/task-binding/rebind': handleTaskBindingRebind,
    '/api/pm/task-binding/release': handleTaskBindingRelease,
  }

  return async function handle(request, env) {
    try {
      const url = new URL(request.url)
      const path = url.pathname.replace(/\/+$/, '')
      // Internal read bridge for the MCP `project_activity_list` tool: the board event
      // feed is owned by board-api, and this handler is only mounted for /api/pm/* in
      // index.mjs, so this is not an external HTTP route (host token required).
      if (path === '/api/board/events' && request.method === 'GET') {
        if (!env?.HOST_TOKEN || request.headers.get('x-host-token') !== env.HOST_TOKEN) return fail(403, 'host_token_required')
        if (typeof boardApi !== 'function') return fail(500, 'board_api_unavailable')
        return boardApi(request, env)
      }
      if (!path.startsWith('/api/pm/')) return fail(404, 'not_found')
      if (!env?.HOST_TOKEN || request.headers.get('x-host-token') !== env.HOST_TOKEN) return fail(403, 'host_token_required')
      const db = requestScopedDb(env.PM_DB_ADAPTER ?? d1Adapter(env.DB))
      const nowIso = now()
      const actor = request.headers.get('x-actor') || null
      if (request.method === 'GET') {
        const handler = GET_ROUTES[path]
        if (!handler) return POST_ROUTES[path] ? fail(405, 'method_not_allowed', { allowed: ['POST'] }) : fail(404, 'not_found')
        return handler(request, env, db, url, nowIso)
      }
      if (request.method === 'POST') {
        const handler = POST_ROUTES[path]
        if (!handler) return GET_ROUTES[path] ? fail(405, 'method_not_allowed', { allowed: ['GET'] }) : fail(404, 'not_found')
        return handler(request, env, db, url, nowIso, actor)
      }
      const knownPath = GET_ROUTES[path] || POST_ROUTES[path]
      if (knownPath) return fail(405, 'method_not_allowed', { allowed: GET_ROUTES[path] ? ['GET'] : ['POST'] })
      return fail(404, 'not_found')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return json(500, { ok: false, error: 'internal_error', message })
    }
  }
}

// ---------------------------------------------------------------------------
// MCP tools for chat / Project Board intake (T-678). Agent-callable, NOT
// host-only: the MCP request is bearer-authenticated, and these tools call the
// PM API internally with the Worker's HOST_TOKEN so validation, pilot gates and
// the board transition path stay identical to the HTTP surface.
// ---------------------------------------------------------------------------
export const PM_TOOLS = [
  {
    name: 'project_intake',
    description: 'Create/attach the Project Board record for a chat work request. Call this BEFORE any substantive work on a work, review, fix, build or research request, then report the returned goal, task, assignment and runbook IDs to the owner. Creates an active PM goal when goalId is absent, a structured task (acceptance criteria + dueAt), and a Project Lab runbook assignment (default rb/delivery-lap; assignTo "self" requires sessionId and need not be a roster seat; assignTo "role-seat" picks an idle active seat for the runbook role). Idempotent on idempotencyKey. Never do taskless work.',
    inputSchema: {
      type: 'object',
      required: ['request'],
      properties: {
        request: { type: 'string', description: 'The chat work request in the owner/user words (1..4000 chars). Stored as goal description and task goal_text.' },
        title: { type: 'string', description: 'Task title (single line, <=200 chars). Defaults to goalTitle or a slice of request.' },
        projectId: { type: 'string', description: 'Pilot project id (default proj-race-team).' },
        runbookId: { type: 'string', description: 'Active runbook id (default rb/delivery-lap); only runbooks whose role is rt/lead or rt/researcher are accepted for Project Lab intake.' },
        goalId: { type: 'string', description: 'Attach to an existing PM goal instead of creating one.' },
        goalTitle: { type: 'string', description: 'Title for a newly created goal (defaults to title or a slice of request).' },
        acceptance: { type: 'array', items: { type: 'string' }, description: 'Acceptance criteria strings (<=20, each <=300 chars); mapped to structured {criterion, evidenceKind:"chat-intake"}.' },
        dueAt: { type: 'string', description: 'ISO-8601 timestamp with timezone (default now+8h).' },
        assignTo: { type: 'string', enum: ['self', 'role-seat'], description: 'Owner assignment: "self" (default; requires sessionId) or "role-seat" (picks an active idle seat for the runbook role).' },
        sessionId: { type: 'string', description: 'Your DSH session id: "session-<uuid>". Required for assignTo:"self"; owner of task and runbook assignment.' },
        source: { type: 'string', enum: ['chat', 'developer-lab', 'desktop-chat'], description: 'Originating chat surface (default "chat").' },
        idempotencyKey: { type: 'string', description: 'Retry-safe key; a replay returns the existing goal/task/assignment with created:false.' },
      },
    },
  },
  {
    name: 'project_task_get',
    description: 'Read a Project Board task with its goal, Project Lab runbook assignments, chat artifacts (notes/questions/results), evidence rows and recent board events. Call before reporting status or resuming work; report the task id, status, assignment and runbook to the owner.',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: { taskId: { type: 'string', description: 'Board task id (e.g. T-671).' } },
    },
  },
  {
    name: 'project_task_list',
    description: 'List Project Board tasks filtered by project (default pilot), status and ownerSession. Pages the full project task scope from GET /api/pm/dashboard (limit/offset) so total and counts reflect every task in the filtered scope, and returns the first limit tasks (oldest first; newest last). Use to find the task created for a chat request or to report the board state to the owner.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Project id (default pilot project).' },
        status: { type: 'string', enum: ['assigned', 'in_progress', 'blocked', 'review', 'done', 'cancelled', 'archived'], description: 'Exact task status filter.' },
        ownerSession: { type: 'string', description: 'Exact owner session filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum tasks returned (default 50, max 200).' },
      },
    },
  },
  {
    name: 'project_task_update',
    description: 'Update a Project Board task from chat: move status (in_progress, blocked, review, done, cancelled) and/or record a structured chat note/question/result on the task\'s Project Lab runbook assignment. For a note/result pass sessionId; the assignment owner must be null or equal sessionId. kind:"result" also records a chat-result evidence row (path planning-artifact:<id>, digest sha256(note)); toStatus:"done" requires ownerAccepted:true and existing evidence. Report the resulting status, artifact id and evidence id to the owner; leave done to owner acceptance.',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string', description: 'Board task id.' },
        sessionId: { type: 'string', description: 'Your DSH session id; required when note or kind:"result" is provided.' },
        toStatus: { type: 'string', enum: ['in_progress', 'blocked', 'review', 'done', 'cancelled'], description: 'Target task status (board state machine + CAS + pilot WIP apply).' },
        expectedRevision: { type: 'integer', minimum: 1, description: 'Task revision you expect; stale -> 409 cas_conflict. Defaults to the current revision.' },
        note: { type: 'string', description: 'Structured chat note/question/result body (1..4000 chars); recorded as a lead_log planning artifact.' },
        kind: { type: 'string', enum: ['status', 'question', 'result'], description: 'Update kind (default "status" with toStatus, else "question"). "result" requires note and adds chat-result evidence.' },
        assignmentId: { type: 'string', description: 'Explicit Project Lab assignment id; defaults to the task\'s intake assignment.' },
        ownerAccepted: { type: 'boolean', description: 'Must be true for toStatus:"done" (owner acceptance gate).' },
        idempotencyKey: { type: 'string', description: 'Retry-safe key for the transition and the note/result artifact.' },
      },
    },
  },
  {
    name: 'project_goals_list',
    description: 'Read-only live-D1 read for the Project Manager screen and the Project Advisor: list a project\'s PM goals (goal rows read live from D1 via GET /api/pm/dashboard, paged through the dashboard limit/offset until every goal in scope is seen). Goals are filtered by status when given across the full project scope, then sliced to limit (default 50, max 200); count, total and goals reflect the status filter. goalCounts (total, byStatus, overdue) are the project\'s unfiltered goal counts and are not narrowed by the status filter. Returns {projectId, goalCounts, count, total, goals}. No writes.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Project id (default pilot project; single-line, <=64 chars).' },
        status: { type: 'string', enum: [...PM_GOAL_STATUSES], description: 'Exact goal status filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum goals returned (default 50, max 200).' },
      },
    },
  },
  {
    name: 'project_focus_get',
    description: 'Read-only live-D1 read for the Project Manager screen and the Project Advisor: read the project\'s current focus record (focus row read live from D1 via GET /api/pm/bootstrap). Returns {projectId, focus} — objective, stage, activeGoalId, successCriteria, knowledgeRefs, setBy, setAt, revision (focus is null when none is recorded). No writes.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Project id (default pilot project; single-line, <=64 chars).' },
      },
    },
  },
  {
    name: 'project_agents_list',
    description: 'Read-only live-D1 read for the Project Manager screen and the Project Advisor: list project agent seats (live D1 seat rows via GET /api/pm/agents). Returns the payload {projectId, asOf, count, agents (seats: sessionId, roleId, controlState, observedStatus, effectiveStatus, currentTaskId), velocity (incl. maxAgents), automation (enabled, pilotProjectId, dispatch/sample settings)}. No writes.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Project id (default pilot project; single-line, <=64 chars).' },
      },
    },
  },
  {
    name: 'project_activity_list',
    description: 'Read-only live-D1 read for the Project Manager screen and the Project Advisor: list live board-wide activity events (board_event rows read live from D1 via GET /api/board/events; board_event has no project_id, so the feed is board-wide, not scoped to a single project), ordered by seq. Returns {events} — camelCase rows with seq, id, entityType/entityId, eventType, actor, actorSession, at, revisionBefore/revisionAfter, before/after (before/after parsed from the stored JSON) — for events after the `after` seq cursor, up to limit (default 100, max 500). No writes.',
    inputSchema: {
      type: 'object',
      properties: {
        after: { type: 'integer', minimum: 0, description: 'Sequence cursor: return events with seq > after (default 0).' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum events returned (default 100, max 500).' },
      },
    },
  },
  {
    name: 'project_dashboard',
    description: 'Read-only live-D1 read for the Project Manager screen and the Project Advisor: read the full project dashboard (live D1 rows via GET /api/pm/dashboard). Returns the dashboard payload: projectId, asOf, windowSeconds, project, focus, goals, goalCounts, tasks, taskCounts, team, teamCounts, velocity (setting + observed), approvals, claims, claimCounts, knowledge (BI links/nodes), rewards, automation, watch, timeline, roles, planningAssignments, pagination. No writes.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Project id (default pilot project; single-line, <=64 chars).' },
        windowSeconds: { type: 'integer', minimum: MIN_WINDOW_SECONDS, maximum: MAX_WINDOW_SECONDS, description: 'Velocity measurement window in seconds (integer between 60 and 86400; values outside that range fail validation_failed before any API call).' },
      },
    },
  },
  {
    name: 'project_usage_get',
    description: 'Read-only live-D1 read for the Project Manager screen and the Project Advisor: read project token usage and cost telemetry (usage_event rows read live from D1 via GET /api/pm/usage). Returns {projectId, windowSeconds, asOf, tracked, usage} where usage has totals (events, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, totalTokens, costUsd — null when no event is priced — and unpricedEvents, firstOccurredAt, lastOccurredAt), byModel (top 20 model/provider groups), byAgent (top 20 agent/role groups), byDay (present UTC days only, ascending, max 92) and recent (latest 50 events with costUsd and status priced|unpriced). Cost comes from a stored event cost or the effective-dated model_price table (joined at read by provider, model and occurred_at); unpriced events are counted, never invented. No writes.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Project id (default pilot project; single-line, <=64 chars).' },
        windowSeconds: { type: 'integer', minimum: USAGE_MIN_WINDOW_SECONDS, maximum: USAGE_MAX_WINDOW_SECONDS, description: 'Usage window in seconds (integer between 60 and 7776000; default 2592000 = 30 days; values outside that range fail validation_failed before any API call).' },
      },
    },
  },
]

const PM_GOALS_PAGE_SIZE = 200
const PM_GOALS_MAX_PAGES = 50
const PM_TASKS_PAGE_SIZE = 200
const PM_TASKS_MAX_PAGES = 50

/** Map a raw D1 board_event row to the documented camelCase activity shape (same as project_task_get). */
function mapActivityEvent(row) {
  if (!row || typeof row !== 'object') return row
  const encode = (value) => {
    if (value === null || value === undefined || value === '') return null
    if (typeof value !== 'string') return value
    return parseJson(value, null)
  }
  const numberOrNull = (value) => (value === null || value === undefined ? null : Number(value))
  return {
    seq: Number(row.seq),
    id: row.id ?? null,
    entityType: row.entity_type ?? row.entityType ?? null,
    entityId: row.entity_id ?? row.entityId ?? null,
    eventType: row.event_type ?? row.eventType ?? null,
    actor: row.actor ?? null,
    actorSession: row.actor_session ?? row.actorSession ?? null,
    at: row.at ?? null,
    revisionBefore: numberOrNull(row.revision_before ?? row.revisionBefore),
    revisionAfter: numberOrNull(row.revision_after ?? row.revisionAfter),
    before: encode(row.before_json ?? row.before),
    after: encode(row.after_json ?? row.after),
  }
}

async function callPmInternal(pmApi, env, method, path, body) {
  if (typeof pmApi !== 'function') return { status: 500, data: { ok: false, error: 'pm_api_unavailable', errors: ['PM API handler is not configured'] } }
  const headers = { 'x-host-token': env?.HOST_TOKEN || '' }
  if (body !== undefined) headers['content-type'] = 'application/json'
  const request = new Request(`https://pm.internal${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const response = await pmApi(request, { ...env, DB: env.FINDINGS_DB })
  let data = null
  try { data = await response.json() } catch { data = null }
  return { status: response.status, data }
}

function pmToolResult(outcome) {
  const { status, data } = outcome
  if (data && data.ok === true) return { ...data, status }
  const errors = Array.isArray(data?.errors) && data.errors.length > 0
    ? data.errors
    : [data?.error ?? 'request failed']
  return {
    ...(data && typeof data === 'object' ? data : {}),
    ok: false,
    status,
    error: data?.error ?? 'request_failed',
    errors,
  }
}

export async function handlePmTool({ env, pmApi, name, args = {} } = {}) {
  if (!PM_TOOLS.some((tool) => tool.name === name)) return null
  if (!env?.HOST_TOKEN) return { ok: false, status: 500, error: 'host_token_missing', errors: ['HOST_TOKEN is not configured on this Worker'] }
  if (name === 'project_intake') {
    return pmToolResult(await callPmInternal(pmApi, env, 'POST', '/api/pm/intake', isPlainObject(args) ? args : {}))
  }
  if (name === 'project_task_update') {
    return pmToolResult(await callPmInternal(pmApi, env, 'POST', '/api/pm/chat-update', isPlainObject(args) ? args : {}))
  }
  if (name === 'project_task_get') {
    if (!isPlainObject(args) || !singleLine(args.taskId, 64)) {
      return { ok: false, status: 400, error: 'validation_failed', errors: ['taskId is required (single-line string <=64 chars)'] }
    }
    return pmToolResult(await callPmInternal(pmApi, env, 'GET', `/api/pm/task-detail?taskId=${encodeURIComponent(args.taskId.trim())}`))
  }
  if (name === 'project_task_list') {
    if (!isPlainObject(args)) return { ok: false, status: 400, error: 'validation_failed', errors: ['arguments must be an object'] }
    const filters = normalizeOptionalStrings(args, ['projectId', 'status', 'ownerSession'])
    if (filters.projectId !== undefined && !singleLine(filters.projectId, 64)) return { ok: false, status: 400, error: 'validation_failed', errors: ['projectId must be a single-line string of at most 64 characters'] }
    if (filters.status !== undefined && !PM_TASK_STATUSES.includes(filters.status)) return { ok: false, status: 400, error: 'validation_failed', errors: [`status must be one of: ${PM_TASK_STATUSES.join(', ')}`] }
    if (filters.ownerSession !== undefined && !singleLine(filters.ownerSession, 120)) return { ok: false, status: 400, error: 'validation_failed', errors: ['ownerSession must be a single-line string of at most 120 characters'] }
    if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 200)) return { ok: false, status: 400, error: 'validation_failed', errors: ['limit must be an integer between 1 and 200'] }
    const limit = args.limit ?? 50
    const projectParam = filters.projectId !== undefined ? `projectId=${encodeURIComponent(filters.projectId.trim())}` : null
    // total and counts cover the whole filtered scope, so page through the
    // dashboard (limit/offset) over every task instead of trusting its first page.
    const collected = []
    const seenIds = new Set()
    let projectId = null
    let reportedTotal = null
    let offset = 0
    for (let pageIndex = 0; pageIndex < PM_TASKS_MAX_PAGES; pageIndex += 1) {
      const params = []
      if (projectParam) params.push(projectParam)
      params.push(`limit=${PM_TASKS_PAGE_SIZE}`, `offset=${offset}`)
      const outcome = await callPmInternal(pmApi, env, 'GET', `/api/pm/dashboard?${params.join('&')}`)
      if (outcome.status !== 200 || !outcome.data?.ok) return pmToolResult(outcome)
      const dashboard = outcome.data
      if (pageIndex === 0) projectId = dashboard.projectId
      const pageTasks = Array.isArray(dashboard.tasks) ? dashboard.tasks : []
      const pagination = dashboard.pagination?.tasks
      if (pagination && Number.isInteger(pagination.total)) reportedTotal = pagination.total
      let added = 0
      for (const task of pageTasks) {
        if (task && typeof task === 'object' && task.id !== undefined && seenIds.has(task.id)) continue
        if (task && typeof task === 'object' && task.id !== undefined) seenIds.add(task.id)
        collected.push(task)
        added += 1
      }
      if (reportedTotal === null) break
      if (collected.length >= reportedTotal) break
      if (pagination && pagination.hasMore === false) break
      if (pageTasks.length === 0 || added === 0) break
      offset += pageTasks.length
    }
    const scopeTotal = reportedTotal ?? collected.length
    if (collected.length < scopeTotal) {
      return { ok: false, status: 502, error: 'tasks_pagination_incomplete', errors: [`expected ${scopeTotal} tasks in scope but pagination yielded ${collected.length}`] }
    }
    let tasks = collected
    if (filters.status !== undefined) tasks = tasks.filter((task) => task.status === filters.status)
    if (filters.ownerSession !== undefined) tasks = tasks.filter((task) => task.ownerSession === filters.ownerSession.trim())
    const selected = tasks.slice(0, limit)
    const counts = {}
    for (const task of tasks) counts[task.status] = (counts[task.status] ?? 0) + 1
    return {
      ok: true,
      status: 200,
      projectId,
      count: selected.length,
      total: tasks.length,
      counts,
      tasks: selected,
    }
  }
  if (name === 'project_goals_list') {
    if (!isPlainObject(args)) return { ok: false, status: 400, error: 'validation_failed', errors: ['arguments must be an object'] }
    const filters = normalizeOptionalStrings(args, ['projectId', 'status'])
    if (filters.projectId !== undefined && !singleLine(filters.projectId, 64)) return { ok: false, status: 400, error: 'validation_failed', errors: ['projectId must be a single-line string of at most 64 characters'] }
    if (filters.status !== undefined && !PM_GOAL_STATUSES.includes(filters.status)) return { ok: false, status: 400, error: 'validation_failed', errors: [`status must be one of: ${PM_GOAL_STATUSES.join(', ')}`] }
    if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 200)) return { ok: false, status: 400, error: 'validation_failed', errors: ['limit must be an integer between 1 and 200'] }
    const limit = args.limit ?? 50
    const isFiltered = filters.status !== undefined
    const projectParam = filters.projectId !== undefined ? `projectId=${encodeURIComponent(filters.projectId.trim())}` : null
    // A status filter must be evaluated over every goal in project scope, so page through the
    // dashboard (limit/offset) instead of trusting its first page. Without a filter one page of
    // `limit` goals plus pagination.goals.total is enough.
    const pageSize = isFiltered ? PM_GOALS_PAGE_SIZE : limit
    const collected = []
    const seenIds = new Set()
    let projectId = null
    let goalCounts = {}
    let reportedTotal = null
    let offset = 0
    for (let pageIndex = 0; pageIndex < PM_GOALS_MAX_PAGES; pageIndex += 1) {
      const params = []
      if (projectParam) params.push(projectParam)
      params.push(`limit=${pageSize}`, `offset=${offset}`)
      const outcome = await callPmInternal(pmApi, env, 'GET', `/api/pm/dashboard?${params.join('&')}`)
      if (outcome.status !== 200 || !outcome.data?.ok) return pmToolResult(outcome)
      const dashboard = outcome.data
      if (pageIndex === 0) {
        projectId = dashboard.projectId
        goalCounts = dashboard.goalCounts ?? {}
      }
      const pageGoals = Array.isArray(dashboard.goals) ? dashboard.goals : []
      const pagination = dashboard.pagination?.goals
      if (pagination && Number.isInteger(pagination.total)) reportedTotal = pagination.total
      let added = 0
      for (const goal of pageGoals) {
        if (goal && typeof goal === 'object' && goal.id !== undefined && seenIds.has(goal.id)) continue
        if (goal && typeof goal === 'object' && goal.id !== undefined) seenIds.add(goal.id)
        collected.push(goal)
        added += 1
      }
      if (!isFiltered) break
      if (reportedTotal === null) break
      if (collected.length >= reportedTotal) break
      if (pagination && pagination.hasMore === false) break
      if (pageGoals.length === 0 || added === 0) break
      offset += pageGoals.length
    }
    const scopeTotal = reportedTotal ?? collected.length
    if (isFiltered && collected.length < scopeTotal) {
      return { ok: false, status: 502, error: 'goals_pagination_incomplete', errors: [`expected ${scopeTotal} goals in scope but pagination yielded ${collected.length}`] }
    }
    const matched = isFiltered ? collected.filter((goal) => goal.status === filters.status) : collected
    const selected = matched.slice(0, limit)
    return {
      ok: true,
      status: 200,
      projectId,
      goalCounts,
      count: selected.length,
      total: isFiltered ? matched.length : scopeTotal,
      goals: selected,
    }
  }
  if (name === 'project_focus_get') {
    if (!isPlainObject(args)) return { ok: false, status: 400, error: 'validation_failed', errors: ['arguments must be an object'] }
    const filters = normalizeOptionalStrings(args, ['projectId'])
    if (filters.projectId !== undefined && !singleLine(filters.projectId, 64)) return { ok: false, status: 400, error: 'validation_failed', errors: ['projectId must be a single-line string of at most 64 characters'] }
    const query = filters.projectId ? `?projectId=${encodeURIComponent(filters.projectId.trim())}` : ''
    const outcome = await callPmInternal(pmApi, env, 'GET', `/api/pm/bootstrap${query}`)
    if (outcome.status !== 200 || !outcome.data?.ok) return pmToolResult(outcome)
    return { ok: true, status: 200, projectId: outcome.data.projectId, focus: outcome.data.focus ?? null }
  }
  if (name === 'project_agents_list') {
    if (!isPlainObject(args)) return { ok: false, status: 400, error: 'validation_failed', errors: ['arguments must be an object'] }
    const filters = normalizeOptionalStrings(args, ['projectId'])
    if (filters.projectId !== undefined && !singleLine(filters.projectId, 64)) return { ok: false, status: 400, error: 'validation_failed', errors: ['projectId must be a single-line string of at most 64 characters'] }
    const query = filters.projectId ? `?projectId=${encodeURIComponent(filters.projectId.trim())}` : ''
    return pmToolResult(await callPmInternal(pmApi, env, 'GET', `/api/pm/agents${query}`))
  }
  if (name === 'project_activity_list') {
    if (!isPlainObject(args)) return { ok: false, status: 400, error: 'validation_failed', errors: ['arguments must be an object'] }
    if (args.after !== undefined && (!Number.isInteger(args.after) || args.after < 0)) return { ok: false, status: 400, error: 'validation_failed', errors: ['after must be an integer >= 0'] }
    if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 500)) return { ok: false, status: 400, error: 'validation_failed', errors: ['limit must be an integer between 1 and 500'] }
    const after = args.after ?? 0
    const limit = args.limit ?? 100
    const outcome = await callPmInternal(pmApi, env, 'GET', `/api/board/events?after=${after}&limit=${limit}`)
    if (outcome.status !== 200 || !outcome.data?.ok) return pmToolResult(outcome)
    const rows = Array.isArray(outcome.data.events) ? outcome.data.events : []
    return { ...outcome.data, ok: true, status: 200, events: rows.map(mapActivityEvent) }
  }
  if (name === 'project_dashboard') {
    if (!isPlainObject(args)) return { ok: false, status: 400, error: 'validation_failed', errors: ['arguments must be an object'] }
    const filters = normalizeOptionalStrings(args, ['projectId'])
    if (filters.projectId !== undefined && !singleLine(filters.projectId, 64)) return { ok: false, status: 400, error: 'validation_failed', errors: ['projectId must be a single-line string of at most 64 characters'] }
    if (args.windowSeconds !== undefined && (!Number.isInteger(args.windowSeconds) || args.windowSeconds < MIN_WINDOW_SECONDS || args.windowSeconds > MAX_WINDOW_SECONDS)) return { ok: false, status: 400, error: 'validation_failed', errors: [`windowSeconds must be an integer between ${MIN_WINDOW_SECONDS} and ${MAX_WINDOW_SECONDS}`] }
    const params = []
    if (filters.projectId !== undefined) params.push(`projectId=${encodeURIComponent(filters.projectId.trim())}`)
    if (args.windowSeconds !== undefined) params.push(`windowSeconds=${args.windowSeconds}`)
    const query = params.length > 0 ? `?${params.join('&')}` : ''
    return pmToolResult(await callPmInternal(pmApi, env, 'GET', `/api/pm/dashboard${query}`))
  }
  if (name === 'project_usage_get') {
    if (!isPlainObject(args)) return { ok: false, status: 400, error: 'validation_failed', errors: ['arguments must be an object'] }
    const filters = normalizeOptionalStrings(args, ['projectId'])
    if (filters.projectId !== undefined && !singleLine(filters.projectId, 64)) return { ok: false, status: 400, error: 'validation_failed', errors: ['projectId must be a single-line string of at most 64 characters'] }
    if (args.windowSeconds !== undefined && (!Number.isInteger(args.windowSeconds) || args.windowSeconds < USAGE_MIN_WINDOW_SECONDS || args.windowSeconds > USAGE_MAX_WINDOW_SECONDS)) return { ok: false, status: 400, error: 'validation_failed', errors: [`windowSeconds must be an integer between ${USAGE_MIN_WINDOW_SECONDS} and ${USAGE_MAX_WINDOW_SECONDS}`] }
    const params = []
    if (filters.projectId !== undefined) params.push(`projectId=${encodeURIComponent(filters.projectId.trim())}`)
    if (args.windowSeconds !== undefined) params.push(`window=${args.windowSeconds}`)
    const query = params.length > 0 ? `?${params.join('&')}` : ''
    return pmToolResult(await callPmInternal(pmApi, env, 'GET', `/api/pm/usage${query}`))
  }
  return null
}
