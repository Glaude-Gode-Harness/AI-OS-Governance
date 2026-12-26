/**
 * Billing control plane — Worker routes for the operator control plane.
 *
 * Mounted by `src/index.mjs` BEFORE the existing `/api/*` FINDINGS_TOKEN guard so the new
 * auth boundaries are separate:
 *
 *   /admin, /admin/api/*  -> operator surface. `ADMIN_TOKEN` (separate from FINDINGS_TOKEN,
 *                            HOST_TOKEN and every tenant API key). Every admin mutation is
 *                            written to an append-only audit table. `/admin` itself is a
 *                            static shell; all data endpoints require ADMIN_TOKEN.
 *   /billing, /v1/*       -> tenant surface. Authentication is ONLY an issued API key
 *                            (per org, per env, explicit scopes). No admin or findings
 *                            token is accepted. `/billing` is a static read-only shell.
 *
 * The request ledger (`request_ledger`) is append-only and is the single billing truth.
 * There is no UPDATE or DELETE path for it: closing a request inserts revision 1;
 * reconciliation inserts a NEW revision that supersedes the previous row. DB triggers
 * enforce append-only and supersession invariants.
 *
 * AI Gateway is transport only: `gateway_log_id` is stored as an opaque reference on each
 * internal call and in the ledger's self-contained call snapshot; the ledger row is written
 * by us at request close from data we captured and outlives gateway log retention.
 */

import {
  CONFIG_REGISTRY,
  ALLOWED_SCOPES,
  ROLES,
  DEFAULT_ORG_ID,
  DEFAULT_REQUEST_CLASS,
  MOE_MODEL,
  MODEL_IDS,
  getConfigDef,
  describeValidator,
  seedDefaultRows,
  validateConfigValue,
  validateStorageScope,
  resolveEffectiveConfig,
} from './billing-config.mjs'
import {
  EGRESS_ALLOWLIST,
  MAX_CALL_TOKENS,
  MAX_RECONCILED_COST_USD,
  customerExportCsv,
  buildCustomerUsageView,
  customerRequestView,
  deriveBillable,
  deriveFirstPass,
  deriveCompletionSource,
  deriveLatencyMs,
  summarizeCalls,
  aggregateCosts,
  computeCallCosts,
  buildGatewayCallPlan,
  cacheKeyFor,
  splitModelId,
  isValidResolvedModel,
  sha256Hex,
  roundUsd,
  isHex64,
  toCsv,
  validateDeclaredPredicate,
} from './billing-derive.mjs'
import { ADMIN_PAGE_HTML, BILLING_PAGE_HTML } from './billing-pages.mjs'
import { resolveAdminToken, resolveHostTokens } from './billing-secrets.mjs'

const ALLOWED_SCOPES_SET = new Set(ALLOWED_SCOPES)
const ROLE_SET = new Set(ROLES)
/** Pre-determined deployment subdomains: `/` serves the admin or customer page (same HTML). */
const ADMIN_HOST = 'admin.glaudegode.com'
const BILLING_HOST = 'billing.glaudegode.com'
const BILLING_NETWORK_HOSTS = new Set([ADMIN_HOST, BILLING_HOST])
/** Admin exports are never silently truncated: all matching rows are returned or the call
 *  fails explicitly with 413 when above this hard safety bound. */
const EXPORT_HARD_LIMIT = 100_000

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function fail(status, error, extra = {}) {
  return jsonResponse({ ok: false, error, ...extra }, status)
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy':
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    },
  })
}

function newId(prefix) {
  const raw = crypto.randomUUID().replace(/-/g, '')
  return `${prefix}_${raw.slice(0, 24)}`
}

function nowIso() {
  return new Date().toISOString()
}

function randomHex(bytes = 16) {
  const data = new Uint8Array(bytes)
  crypto.getRandomValues(data)
  return [...data].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function bearerOf(request) {
  const header = request.headers.get('authorization') || ''
  return header.startsWith('Bearer ') ? header.slice(7).trim() : ''
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  if (a.length === 0 || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

function isInt(value) {
  return typeof value === 'number' && Number.isInteger(value)
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function safeJson(text, fallback) {
  try {
    const parsed = JSON.parse(text)
    return parsed ?? fallback
  } catch {
    return fallback
  }
}

function safeJsonArray(text) {
  const parsed = safeJson(text, [])
  return Array.isArray(parsed) ? parsed : []
}

function actorOf(request, fallback = 'admin') {
  const header = (request.headers.get('x-actor') || '').trim()
  return header ? header.slice(0, 64) : fallback
}

function isIsoTimestamp(value) {
  if (typeof value !== 'string') return false
  const ms = Date.parse(value)
  return Number.isFinite(ms)
}

async function readJsonBody(request) {
  let text = ''
  try {
    text = await request.text()
  } catch {
    return { ok: false }
  }
  if (!text || text.trim() === '') return { ok: true, body: {} }
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false }
    return { ok: true, body: parsed }
  } catch {
    return { ok: false }
  }
}

// ---------------------------------------------------------------------------
// D1 helpers
// ---------------------------------------------------------------------------

async function dbAll(env, sql, ...params) {
  const { results } = await env.FINDINGS_DB.prepare(sql).bind(...params).all()
  return results ?? []
}

async function dbFirst(env, sql, ...params) {
  return (await dbAll(env, sql, ...params))[0] ?? null
}

async function dbRun(env, sql, ...params) {
  return env.FINDINGS_DB.prepare(sql).bind(...params).run()
}

async function dbBatch(env, statements) {
  return env.FINDINGS_DB.batch(statements)
}

// ---------------------------------------------------------------------------
// Auth boundaries
// ---------------------------------------------------------------------------

function adminTokenOk(request, env, expected) {
  if (typeof expected !== 'string' || expected.length === 0) return false
  const presented = bearerOf(request) || (request.headers.get('x-admin-token') || '').trim()
  return safeEqual(presented, expected)
}

/** Host auth for the egress disposition endpoint: FINDINGS_TOKEN bearer + x-host-token. */
function hostTokenOk(request, env, tokens) {
  const findings = tokens?.findings ?? env.FINDINGS_TOKEN
  const host = tokens?.host ?? env.HOST_TOKEN
  if (typeof findings !== 'string' || typeof host !== 'string' || !findings || !host) return false
  return safeEqual(bearerOf(request), findings) && safeEqual(request.headers.get('x-host-token') || '', host)
}

/**
 * Tenant auth: ONLY an issued API key (Bearer or x-api-key). The key is hashed with
 * SHA-256 and looked up by hash on EVERY request: there is no cache window, so revocation
 * takes effect on the next request immediately. `last_used_at` is the only field updated.
 */
async function authenticateTenant(request, env) {
  const presented = (request.headers.get('x-api-key') || bearerOf(request) || '').trim()
  if (!presented) return { ok: false, response: fail(401, 'unauthorized', { reason: 'missing_api_key' }) }
  if (!presented.startsWith('aios_')) return { ok: false, response: fail(401, 'unauthorized', { reason: 'invalid_api_key' }) }
  const hash = await sha256Hex(presented)
  const row = await dbFirst(env, 'SELECT * FROM api_key WHERE hash=?', hash)
  if (!row) return { ok: false, response: fail(401, 'unauthorized', { reason: 'invalid_api_key' }) }
  if (row.revoked_at) return { ok: false, response: fail(401, 'unauthorized', { reason: 'api_key_revoked' }) }
  if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) {
    return { ok: false, response: fail(401, 'unauthorized', { reason: 'api_key_expired' }) }
  }
  const at = nowIso()
  await dbRun(env, 'UPDATE api_key SET last_used_at=? WHERE key_id=?', at, row.key_id)
  return {
    ok: true,
    key: row,
    keyId: row.key_id,
    orgId: row.org_id,
    env: row.env,
    scopes: safeJsonArray(row.scopes),
    isAcceptanceAuthority: row.is_acceptance_authority === 1,
    seatId: row.seat_id ?? null,
  }
}

function scopeCheck(auth, scope) {
  if (auth.scopes.includes(scope)) return null
  return fail(403, 'insufficient_scope', {
    required_scope: scope,
    message: `This API key does not carry the ${scope} scope.`,
  })
}

async function authorityCheck(env, auth) {
  if (!auth.isAcceptanceAuthority || !auth.seatId) {
    return {
      ok: false,
      response: fail(403, 'acceptance_authority_required', {
        message: 'Acceptance (accept/reject) requires a key issued to an acceptance-authority seat.',
      }),
    }
  }
  const seat = await dbFirst(env, 'SELECT * FROM acceptance_seat WHERE seat_id=?', auth.seatId)
  if (!seat || seat.revoked_at || seat.org_id !== auth.orgId || seat.is_acceptance_authority !== 1) {
    return {
      ok: false,
      response: fail(403, 'acceptance_authority_required', {
        message: 'The acceptance-authority seat bound to this key is not active for this org.',
      }),
    }
  }
  return { ok: true, seat }
}

// ---------------------------------------------------------------------------
// Audit + event statements
// ---------------------------------------------------------------------------

function auditStatement(env, { auditId = null, actor, action, targetType = null, targetId = null, reason = null, detail = null, at = nowIso() }) {
  return env.FINDINGS_DB.prepare(
    'INSERT INTO admin_audit (audit_id, at, actor, action, target_type, target_id, reason, detail_json) VALUES (?,?,?,?,?,?,?,?)',
  ).bind(auditId || newId('aud'), at, actor, action, targetType, targetId, reason, detail === null ? null : JSON.stringify(detail))
}

function eventStatement(env, { requestId, seq, eventType, payload = null, actor = null, at = nowIso() }) {
  return env.FINDINGS_DB.prepare(
    'INSERT INTO request_event (event_id, request_id, seq, event_type, payload_json, actor, at) VALUES (?,?,?,?,?,?,?)',
  ).bind(newId('evt'), requestId, seq, eventType, payload === null ? null : JSON.stringify(payload), actor, at)
}

async function nextEventSeq(env, requestId) {
  const row = await dbFirst(env, 'SELECT COALESCE(MAX(seq), 0) AS m FROM request_event WHERE request_id=?', requestId)
  return Number(row?.m ?? 0) + 1
}

// ---------------------------------------------------------------------------
// Config snapshot helpers
// ---------------------------------------------------------------------------

async function currentConfigVersion(env) {
  const row = await dbFirst(env, 'SELECT MAX(version) AS v FROM middleware_config_version')
  return row?.v === null || row?.v === undefined ? null : Number(row.v)
}

async function loadPinnedConfig(env, version, { requestClass, orgId }) {
  const rows = await dbAll(env, 'SELECT key, scope, value FROM middleware_config_snapshot WHERE version=?', version)
  if (rows.length === 0) return null
  const resolved = resolveEffectiveConfig(rows, { requestClass, orgId })
  resolved.config_version = version
  return resolved
}

async function lookupModelPrice(env, modelId, at) {
  const { provider, model } = splitModelId(modelId)
  if (!provider || !model) return null
  return dbFirst(
    env,
    'SELECT * FROM model_price WHERE provider=? AND model=? AND effective_from <= ? ORDER BY effective_from DESC LIMIT 1',
    provider,
    model,
    at,
  )
}

// ---------------------------------------------------------------------------
// Request state / ledger helpers
// ---------------------------------------------------------------------------

const LEDGER_COLUMNS = [
  'ledger_id', 'request_id', 'revision', 'supersedes_ledger_id', 'idempotency_key', 'org_id', 'env',
  'key_id', 'seat_id', 'accepted_by', 'request_class', 'request_class_version', 'config_version', 'stage',
  'declared_predicate_text', 'declared_predicate_spec', 'declared_predicate_version', 'predicate_recorded_at',
  'first_call_at', 'containers_used', 'agent_slots_peak', 'context_ceiling', 'class_change_approved',
  'internal_calls_count', 'internal_calls_json', 'reconciliation_calls_json', 'attempts', 'retries', 'failure_count', 'failure_reasons_json',
  'internal_cost_estimate', 'internal_cost_actual', 'reconciliation_delta', 'reconciled_at', 'reconciliation_source',
  'provider_invoice_ref', 'equivalent_list_price', 'quoted_price_usd', 'customer_price_usd', 'acceptance_result',
  'accepted_at', 'rework_count', 'first_pass', 'billable', 'billable_reason', 'latency_ms', 'completion_source',
  'cache_key', 'cache_hit', 'blocker', 'reason', 'correction_reason', 'created_at', 'closed_at',
]

function insertLedgerStatement(env, row) {
  const placeholders = LEDGER_COLUMNS.map(() => '?').join(',')
  return env.FINDINGS_DB.prepare(`INSERT INTO request_ledger (${LEDGER_COLUMNS.join(',')}) VALUES (${placeholders})`)
    .bind(...LEDGER_COLUMNS.map((column) => row[column] ?? null))
}

async function loadCalls(env, requestId) {
  return dbAll(env, 'SELECT * FROM request_call WHERE request_id=? ORDER BY seq ASC', requestId)
}

async function effectiveLedger(env, requestId) {
  return dbFirst(env, 'SELECT * FROM request_ledger_effective WHERE request_id=?', requestId)
}

async function loadScopedRequest(env, requestId, orgId, envName) {
  const row = await dbFirst(env, 'SELECT * FROM billing_request WHERE request_id=?', requestId)
  // A key is scoped to its org AND its env (test|live): a test key can never read, report on,
  // accept or reject a live request (and vice versa).
  if (!row || row.org_id !== orgId || row.env !== envName) return null
  return row
}

function openRequestView(request) {
  return {
    request_id: request.request_id,
    request_class: request.request_class,
    request_class_version: request.request_class_version,
    stage: request.stage,
    units_requests: 1,
    acceptance_result: null,
    billable: null,
    disposition: 'open',
    disposition_reason_code: 'open',
    disposition_reason: 'Request is open; no acceptance result yet.',
    blocker: null,
    customer_price_usd: 0,
    quoted_price_usd: roundUsd(Number(request.quoted_price_usd ?? 0)),
    equivalent_list_price_usd: null,
    equivalent_list_price_counterfactual: false,
    equivalent_list_price_note: null,
    latency_ms: null,
    rework_count: request.rework_count ?? 0,
    first_pass: false,
    accepted_at: null,
    created_at: request.created_at,
    closed_at: null,
    revision: 0,
    currency: 'USD',
    status: 'open',
    config_version: request.config_version,
  }
}

async function requestStateView(env, request) {
  if (request.status === 'closed') {
    const ledger = await effectiveLedger(env, request.request_id)
    if (ledger) return { ...customerRequestView(ledger), status: 'closed', config_version: request.config_version }
  }
  return openRequestView(request)
}

function decodeLedgerRow(row) {
  if (!row) return null
  const { internal_calls_json: callsJson, reconciliation_calls_json: reconCallsJson, failure_reasons_json: failureJson, ...rest } = row
  return {
    ...rest,
    declared_predicate: {
      text: row.declared_predicate_text,
      spec: safeJson(row.declared_predicate_spec, null),
      version: row.declared_predicate_version,
    },
    internal_calls: safeJson(callsJson, []),
    reconciliation_calls: safeJson(reconCallsJson, []),
    failure_reasons: safeJson(failureJson, []),
    billable: row.billable === 1,
    first_pass: row.first_pass === 1,
    class_change_approved: row.class_change_approved === 1,
    cache_hit: row.cache_hit === 1,
  }
}

/**
 * Close an OPEN request: derive the ledger row from the request, the recorded calls and the
 * decision, append revision 1, update the operational request row to `closed` in the same
 * transaction, and append the decision + ledger events. There is no update path on the
 * ledger itself; later reconciliation appends a superseding revision.
 */
async function closeRequest(env, request, calls, spec) {
  const closedAt = spec.closedAt || nowIso()
  const acceptanceResult = spec.acceptanceResult
  const classChangeApproved = spec.classChangeApproved === true || request.class_change_approved === 1
  const summary = summarizeCalls(calls)
  const completionSource = deriveCompletionSource(calls)
  const costs = aggregateCosts(calls)
  const billableResult = deriveBillable({
    acceptanceResult,
    predicateRecordedAt: request.predicate_recorded_at,
    firstCallAt: summary.firstCallAt,
    predicateSpecValid: true,
    ceilingExceeded: spec.ceilingExceeded === true,
    classChangeApproved,
    completionSource,
  })
  const reworkCount = Number.isInteger(spec.reworkCount) ? spec.reworkCount : 0
  const firstPass = deriveFirstPass({
    acceptanceResult,
    attempts: summary.attempts,
    failureCount: summary.failureCount,
    reworkCount,
  })
  const quotedPriceUsd = roundUsd(Number(spec.quotedPriceUsd ?? request.quoted_price_usd))
  const customerPriceUsd = billableResult.billable ? quotedPriceUsd : 0
  // accepted_at / accepted_by only exist for an accepted result. A rejection still records the
  // deciding acceptance-authority seat (seat_id) and the rejecting key in request_event, but
  // it was not an acceptance. closed_at / created_at are set below.
  const acceptedAt = acceptanceResult === 'accepted' ? (spec.acceptedAt || closedAt) : null
  const latencyMs = deriveLatencyMs(calls, request.created_at, closedAt)
  const internalCalls = calls.map((call) => ({
    seq: call.seq,
    call_id: call.call_id,
    role: call.role,
    model: call.model,
    resolved_model: call.resolved_model ?? null,
    tokens_in: call.tokens_in,
    tokens_out: call.tokens_out,
    cache_read_tokens: call.cache_read_tokens,
    cache_write_tokens: call.cache_write_tokens,
    context_tokens: call.context_tokens ?? call.tokens_in ?? 0,
    gateway_log_id: call.gateway_log_id ?? null,
    cost_estimate_usd: call.cost_estimate_usd ?? null,
    cost_actual_usd: call.cost_actual_usd ?? null,
    cost_actual_source: call.cost_actual_source ?? null,
    list_cost_usd: call.list_cost_usd ?? null,
    cache_key: call.cache_key ?? null,
    cache_hit: call.cache_hit === 1 || call.cache_hit === true,
    outcome: call.outcome,
    failure_origin: call.failure_origin ?? null,
    failure_reason: call.failure_reason ?? null,
    latency_ms: call.latency_ms ?? null,
    created_at: call.created_at,
  }))
  const lastCall = calls.length > 0 ? calls[calls.length - 1] : null
  const ledgerId = newId('led')
  const row = {
    ledger_id: ledgerId,
    request_id: request.request_id,
    revision: 1,
    supersedes_ledger_id: null,
    idempotency_key: request.idempotency_key,
    org_id: request.org_id,
    env: request.env,
    key_id: request.key_id,
    // seat_id is the acceptance-authority seat that decided the result (accepted or rejected);
    // accepted_by / accepted_at below are populated only for an accepted result (m4).
    seat_id: (acceptanceResult === 'accepted' || acceptanceResult === 'rejected') ? (spec.seatId ?? null) : null,
    accepted_by: acceptanceResult === 'accepted' ? (spec.acceptedBy ?? null) : null,
    request_class: request.request_class,
    request_class_version: request.request_class_version,
    config_version: request.config_version,
    stage: request.stage,
    declared_predicate_text: request.predicate_text,
    declared_predicate_spec: request.predicate_spec,
    declared_predicate_version: request.predicate_version,
    predicate_recorded_at: request.predicate_recorded_at,
    first_call_at: summary.firstCallAt,
    containers_used: spec.containersUsed ?? request.containers_used ?? 0,
    agent_slots_peak: spec.agentSlotsPeak ?? request.agent_slots_peak ?? 0,
    context_ceiling: spec.contextCeiling ?? request.context_ceiling,
    class_change_approved: classChangeApproved ? 1 : 0,
    internal_calls_count: calls.length,
    internal_calls_json: JSON.stringify(internalCalls),
    reconciliation_calls_json: null,
    attempts: summary.attempts,
    retries: summary.retries,
    failure_count: summary.failureCount,
    failure_reasons_json: JSON.stringify(summary.failureReasons),
    internal_cost_estimate: costs.estimate,
    internal_cost_actual: costs.actual,
    reconciliation_delta: costs.delta,
    // Zero-call held/failed rows have nothing to reconcile: reconciled_at stays null (m4).
    reconciled_at: calls.length > 0 && costs.actual !== null ? closedAt : null,
    reconciliation_source: calls.length > 0 ? costs.source : null,
    provider_invoice_ref: null,
    equivalent_list_price: costs.list,
    quoted_price_usd: quotedPriceUsd,
    customer_price_usd: customerPriceUsd,
    acceptance_result: acceptanceResult,
    accepted_at: acceptedAt,
    rework_count: reworkCount,
    first_pass: firstPass ? 1 : 0,
    billable: billableResult.billable ? 1 : 0,
    billable_reason: billableResult.reason,
    latency_ms: latencyMs,
    completion_source: completionSource,
    cache_key: lastCall?.cache_key ?? null,
    cache_hit: completionSource === 'cache_hit' ? 1 : 0,
    blocker: spec.blocker ?? null,
    reason: spec.reason ?? null,
    correction_reason: null,
    created_at: closedAt,
    closed_at: closedAt,
  }

  const seq = await nextEventSeq(env, request.request_id)
  const decisionEventType = spec.eventType || acceptanceResult
  const eventPayload = {
    acceptance_result: acceptanceResult,
    billable: billableResult.billable,
    billable_reason: billableResult.reason,
    ledger_id: ledgerId,
    revision: 1,
    ...(spec.eventPayload || {}),
  }
  const statements = [
    insertLedgerStatement(env, row),
    env.FINDINGS_DB.prepare(
      `UPDATE billing_request SET status='closed', acceptance_result=?, blocker=?, reason=?, rework_count=?,
         containers_used=?, agent_slots_peak=?, class_change_approved=?, quoted_price_usd=?, closed_at=?
       WHERE request_id=?`,
    ).bind(
      acceptanceResult,
      spec.blocker ?? null,
      spec.reason ?? null,
      reworkCount,
      row.containers_used,
      row.agent_slots_peak,
      row.class_change_approved,
      quotedPriceUsd,
      closedAt,
      request.request_id,
    ),
    eventStatement(env, {
      requestId: request.request_id,
      seq,
      eventType: decisionEventType,
      payload: eventPayload,
      actor: spec.actor ?? spec.acceptedBy ?? null,
      at: closedAt,
    }),
    eventStatement(env, {
      requestId: request.request_id,
      seq: seq + 1,
      eventType: 'ledger_appended',
      payload: { ledger_id: ledgerId, revision: 1, billable: billableResult.billable, customer_price_usd: customerPriceUsd },
      actor: 'system',
      at: closedAt,
    }),
  ]
  if (spec.extraStatements) statements.push(...spec.extraStatements)
  await dbBatch(env, statements)
  return { row, customerView: customerRequestView(row) }
}

/**
 * Hold a request at a class ceiling: record the attempted peaks/blocker (no breaching call
 * is recorded), close with acceptance_result='held', append ledger revision 1 and return the
 * structured held body. Zero bill: billable=false, customer_price_usd=0.
 */
async function holdRequest(env, request, calls, blockerInfo, { actor = null, extraPayload = {} } = {}) {
  const containersUsed = blockerInfo.containersUsed ?? (
    blockerInfo.dimension === 'containers' ? Math.max(request.containers_used ?? 0, blockerInfo.requested ?? 0) : (request.containers_used ?? 0)
  )
  const agentSlotsPeak = blockerInfo.agentSlotsPeak ?? (
    blockerInfo.dimension === 'agent_slots' ? Math.max(request.agent_slots_peak ?? 0, blockerInfo.requested ?? 0) : (request.agent_slots_peak ?? 0)
  )
  const { row } = await closeRequest(env, request, calls, {
    acceptanceResult: 'held',
    blocker: blockerInfo.blocker,
    ceilingExceeded: true,
    classChangeApproved: request.class_change_approved === 1,
    containersUsed,
    agentSlotsPeak,
    actor,
    eventType: 'held',
    eventPayload: { blocker: blockerInfo.blocker, dimension: blockerInfo.dimension, limit: blockerInfo.limit, requested: blockerInfo.requested, ...extraPayload },
  })
  // "No fake 200s": a held result is a non-success. The HTTP status is 409 (not 2xx) and
  // ok:false, while the body keeps the structured held disposition: named blocker, block
  // details, billable:false, customer_price_usd:0, ledger id/revision and customer request.
  return {
    status: 409,
    body: {
      ok: false,
      error: 'held_at_class_ceiling',
      held: true,
      request_id: request.request_id,
      acceptance_result: 'held',
      blocker: blockerInfo.blocker,
      block: {
        code: 'class_ceiling',
        dimension: blockerInfo.dimension,
        limit: blockerInfo.limit,
        requested: blockerInfo.requested,
        blocker: blockerInfo.blocker,
      },
      billable: false,
      billable_reason: 'acceptance_result:held',
      customer_price_usd: 0,
      quoted_price_usd: row.quoted_price_usd,
      ledger_id: row.ledger_id,
      revision: 1,
      request: { ...customerRequestView(row), status: 'closed' },
    },
  }
}

/**
 * Evaluate class ceilings for a proposed call (call-plan or call report) or for an accept
 * decision. Returns `{ok:true}` or the first breached ceiling with a named blocker.
 */
function evaluateCeilings({ request, calls, resolved, proposed }) {
  const ceilings = resolved.ceilings
  const isNewCall = proposed.isNewCall === true
  const nextAttempts = calls.length + (isNewCall ? 1 : 0)
  const nextRetries = Math.max(0, nextAttempts - 1)
  if (nextAttempts > ceilings.maxAttempts) {
    return { ok: false, blocker: 'class_ceiling:attempts', dimension: 'attempts', limit: ceilings.maxAttempts, requested: nextAttempts }
  }
  if (nextRetries > ceilings.maxRetries) {
    return { ok: false, blocker: 'class_ceiling:retries', dimension: 'retries', limit: ceilings.maxRetries, requested: nextRetries }
  }
  const contextTokens = proposed.contextTokens ?? 0
  if (contextTokens > ceilings.contextCeiling) {
    return { ok: false, blocker: 'class_ceiling:context_tokens', dimension: 'context_tokens', limit: ceilings.contextCeiling, requested: contextTokens }
  }
  const containers = Math.max(request.containers_used ?? 0, proposed.containersUsed ?? 0)
  if (containers > ceilings.maxContainers) {
    return { ok: false, blocker: 'class_ceiling:containers', dimension: 'containers', limit: ceilings.maxContainers, requested: containers }
  }
  const agentSlots = Math.max(request.agent_slots_peak ?? 0, proposed.agentSlotsPeak ?? 0)
  if (agentSlots > ceilings.maxAgentSlots) {
    return { ok: false, blocker: 'class_ceiling:agent_slots', dimension: 'agent_slots', limit: ceilings.maxAgentSlots, requested: agentSlots }
  }
  return { ok: true }
}

// ---------------------------------------------------------------------------
// HTML pages
// ---------------------------------------------------------------------------

function serveAdminPage(request) {
  if (request.method !== 'GET') return fail(405, 'method_not_allowed', { allow: 'GET' })
  return htmlResponse(ADMIN_PAGE_HTML)
}

function serveBillingPage(request) {
  if (request.method !== 'GET') return fail(405, 'method_not_allowed', { allow: 'GET' })
  return htmlResponse(BILLING_PAGE_HTML)
}

// ---------------------------------------------------------------------------
// Admin API
// ---------------------------------------------------------------------------

async function readAdminConfig(env) {
  const version = await currentConfigVersion(env)
  const rows = await dbAll(env, 'SELECT key, scope, value, version, updated_at, updated_by FROM middleware_config ORDER BY key ASC, scope ASC')
  const values = rows.map((row) => {
    const def = getConfigDef(row.key)
    const parsed = def ? parseStoredValueSafe(def, row.value) : null
    return {
      key: row.key,
      scope: row.scope,
      value: parsed === null ? row.value : parsed,
      raw: row.value,
      version: row.version,
      updated_at: row.updated_at,
      updated_by: row.updated_by,
    }
  })
  const auditCount = await dbFirst(env, 'SELECT COUNT(*) AS n FROM middleware_config_audit')
  const config = {
    ok: true,
    config_version: version,
    registry: CONFIG_REGISTRY.map((def) => ({
      key: def.key,
      type: def.type,
      scope: def.scope,
      default: def.default,
      description: def.description,
      validator: describeValidator(def),
    })),
    values,
    audit_rows: Number(auditCount?.n ?? 0),
    defaults_intact: seedDefaultRows().every((seed) => rows.some((row) => row.key === seed.key && row.scope === seed.scope && row.value === seed.value)),
  }
  return config
}

function parseStoredValueSafe(def, raw) {
  try {
    const checked = validateConfigValue(def, raw)
    return checked.ok ? checked.value : def.default
  } catch {
    return def.default
  }
}

/**
 * The one place in this Worker that writes a middleware config change.
 *
 * A change is four rows that have to land together: the new `middleware_config_version`
 * (the global version every request created afterwards pins), the `middleware_config`
 * value itself, a FULL copy of the resulting config into `middleware_config_snapshot`
 * under that new version, and the immutable `middleware_config_audit` row naming
 * who/when/why/previous/new.
 *
 * The snapshot copy is not bookkeeping. A request resolves its effective config from the
 * snapshot rows of the version it pinned (`loadPinnedConfig`), so if the snapshot is not
 * copied forward the override reverts silently: the value is stored, the audit row says it
 * changed, and every request created after the change still resolves the old value with no
 * error anywhere. That is why these four statements are written as one batch and never
 * split, and why every caller — the admin config API today, any event-driven config change
 * later — goes through this function instead of writing its own.
 *
 * Callers validate first and keep their own error surface for bad input: `value` must be
 * the result of `validateConfigValue()`, `scope` the result of `validateStorageScope()`,
 * and `reason` is required (the audit table rejects an empty one). The two refusals that
 * depend on database state are reported instead of thrown, so a caller can map them:
 * `config_unavailable` (no config version exists) and `config_unchanged` (the new value
 * equals the current one, so nothing is written and no audit row is created).
 *
 * On success the returned object is exactly the change that was audited.
 */
async function applyConfigChange(env, { key, scope, value, actor, reason }) {
  const checked = value // validateConfigValue() result: canonical typed value + stored text
  const currentVersion = await currentConfigVersion(env)
  if (currentVersion === null) return { ok: false, error: 'config_unavailable' }
  const previousRow = await dbFirst(env, 'SELECT value, version FROM middleware_config WHERE key=? AND scope=?', key, scope)
  const previousRaw = previousRow ? previousRow.value : null
  if (previousRaw === checked.raw) return { ok: false, error: 'config_unchanged', previous_value: previousRaw }
  const newVersion = currentVersion + 1
  const at = nowIso()
  const auditId = newId('aud')
  const changeReason = reason.trim()
  const statements = [
    env.FINDINGS_DB.prepare(
      'INSERT INTO middleware_config_version (version, created_at, created_by, reason, change_count) VALUES (?,?,?,?,?)',
    ).bind(newVersion, at, actor, changeReason, 1),
    previousRow
      ? env.FINDINGS_DB.prepare('UPDATE middleware_config SET value=?, version=?, updated_at=?, updated_by=? WHERE key=? AND scope=?').bind(checked.raw, newVersion, at, actor, key, scope)
      : env.FINDINGS_DB.prepare('INSERT INTO middleware_config (key, scope, value, version, updated_at, updated_by) VALUES (?,?,?,?,?,?)').bind(key, scope, checked.raw, newVersion, at, actor),
    env.FINDINGS_DB.prepare(
      'INSERT INTO middleware_config_audit (audit_id, version, key, scope, previous_value, new_value, actor, reason, at) VALUES (?,?,?,?,?,?,?,?,?)',
    ).bind(auditId, newVersion, key, scope, previousRaw, checked.raw, actor, changeReason, at),
    // Full copy of the config as of `newVersion`. Dropping this statement makes the
    // override above revert silently for every request created after it.
    env.FINDINGS_DB.prepare(
      'INSERT INTO middleware_config_snapshot (version, key, scope, value) SELECT ?, key, scope, value FROM middleware_config',
    ).bind(newVersion),
  ]
  await dbBatch(env, statements)
  return {
    ok: true,
    config_version: newVersion,
    key,
    scope,
    previous_value: previousRaw,
    new_value: checked.raw,
    value: checked.value,
    audit_id: auditId,
    actor,
    changed_at: at,
  }
}

async function handleAdminConfigPost(request, env, actor) {
  const parsed = await readJsonBody(request)
  if (!parsed.ok) return fail(400, 'invalid_json')
  const { key, value, reason } = parsed.body
  let scopeInput = parsed.body.scope
  if (typeof key !== 'string' || key.length === 0) return fail(400, 'validation_failed', { errors: ['key is required'] })
  const def = getConfigDef(key)
  if (!def) {
    return fail(400, 'unknown_config_key', {
      errors: [`Unknown middleware config key: ${key}. Unknown keys are rejected; see GET /admin/api/config for the registry.`],
    })
  }
  if (typeof reason !== 'string' || reason.trim().length === 0) {
    return fail(400, 'reason_required', { errors: ['reason is required for every configuration change'] })
  }
  if (reason.length > 500) return fail(400, 'validation_failed', { errors: ['reason must be at most 500 characters'] })

  const classes = (await dbAll(env, 'SELECT DISTINCT id FROM request_class WHERE active=1')).map((row) => row.id)
  const orgs = (await dbAll(env, 'SELECT org_id FROM org')).map((row) => row.org_id)
  const scopeCheckResult = validateStorageScope(def, scopeInput, { requestClasses: classes, orgs })
  if (!scopeCheckResult.ok) return fail(400, 'invalid_scope', { errors: [scopeCheckResult.error] })
  const scope = scopeCheckResult.scope
  const checked = validateConfigValue(def, value)
  if (!checked.ok) {
    return fail(400, 'validation_failed', { key, scope, errors: [`${key}: ${checked.error} (validator: ${describeValidator(def)})`] })
  }

  const change = await applyConfigChange(env, { key, scope, value: checked, actor, reason })
  if (!change.ok) {
    if (change.error === 'config_unavailable') return fail(500, 'config_unavailable', { message: 'No middleware config version exists.' })
    if (change.error === 'config_unchanged') {
      return fail(400, 'config_unchanged', { key, scope, message: 'The new value equals the current value; no change or audit row was written.' })
    }
    return fail(500, change.error)
  }
  // The shared write returns exactly the fields this response reports, so the HTTP shape
  // cannot drift from what was audited.
  return jsonResponse(change)
}

async function handleAdminConfigAudit(request, env, url) {
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50)))
  const offset = Math.max(0, Number(url.searchParams.get('offset') || 0))
  const key = url.searchParams.get('key')
  const rows = key
    ? await dbAll(env, 'SELECT * FROM middleware_config_audit WHERE key=? ORDER BY version DESC, at DESC LIMIT ? OFFSET ?', key, limit, offset)
    : await dbAll(env, 'SELECT * FROM middleware_config_audit ORDER BY version DESC, at DESC LIMIT ? OFFSET ?', limit, offset)
  return jsonResponse({ ok: true, count: rows.length, limit, offset, audit: rows })
}

async function handleAdminOrgs(request, env, url, actor) {
  if (request.method === 'GET') {
    const orgs = await dbAll(env, 'SELECT * FROM org ORDER BY org_id ASC')
    return jsonResponse({ ok: true, orgs })
  }
  const parsed = await readJsonBody(request)
  if (!parsed.ok) return fail(400, 'invalid_json')
  const body = parsed.body
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (!name || name.length > 100) return fail(400, 'validation_failed', { errors: ['name is required and must be <=100 characters'] })
  let orgId = body.org_id
  if (orgId === undefined || orgId === null || orgId === '') orgId = `org_${randomHex(4)}`
  if (typeof orgId !== 'string' || !/^[a-z0-9_][a-z0-9_-]{1,31}$/.test(orgId)) {
    return fail(400, 'validation_failed', { errors: ['org_id must match [a-z0-9_][a-z0-9_-]{1,31}'] })
  }
  const slug = typeof body.slug === 'string' && body.slug.trim() ? body.slug.trim() : orgId.replace(/_/g, '-')
  if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(slug)) return fail(400, 'validation_failed', { errors: ['slug must match [a-z0-9][a-z0-9-]{1,63}'] })
  const existing = await dbFirst(env, 'SELECT org_id FROM org WHERE org_id=?', orgId)
  if (existing) return fail(409, 'org_exists', { org_id: orgId })
  const slugExisting = await dbFirst(env, 'SELECT org_id FROM org WHERE slug=?', slug)
  if (slugExisting) return fail(409, 'org_slug_exists', { slug })
  const at = nowIso()
  const auditId = newId('aud')
  const statements = [
    env.FINDINGS_DB.prepare('INSERT INTO org (org_id, name, slug, created_at, created_by) VALUES (?,?,?,?,?)').bind(orgId, name, slug, at, actor),
    auditStatement(env, { auditId, actor, action: 'org.create', targetType: 'org', targetId: orgId, reason: typeof body.reason === 'string' ? body.reason.slice(0, 500) : null, detail: { name, slug }, at }),
  ]
  await dbBatch(env, statements)
  return jsonResponse({ ok: true, audit_id: auditId, org: { org_id: orgId, name, slug, created_at: at, created_by: actor } }, 201)
}

async function handleAdminSeats(request, env, url, actor) {
  if (request.method === 'GET') {
    const orgId = url.searchParams.get('org_id')
    const seats = orgId
      ? await dbAll(env, 'SELECT * FROM acceptance_seat WHERE org_id=? ORDER BY created_at ASC', orgId)
      : await dbAll(env, 'SELECT * FROM acceptance_seat ORDER BY created_at ASC')
    return jsonResponse({ ok: true, seats })
  }
  const parsed = await readJsonBody(request)
  if (!parsed.ok) return fail(400, 'invalid_json')
  const body = parsed.body
  const orgId = body.org_id
  if (typeof orgId !== 'string' || !orgId) return fail(400, 'validation_failed', { errors: ['org_id is required'] })
  const org = await dbFirst(env, 'SELECT org_id FROM org WHERE org_id=?', orgId)
  if (!org) return fail(400, 'unknown_org', { errors: [`unknown org: ${orgId}`] })
  const holderRef = typeof body.holder_ref === 'string' ? body.holder_ref.trim() : ''
  if (!holderRef || holderRef.length > 100) return fail(400, 'validation_failed', { errors: ['holder_ref is required and must be <=100 characters'] })
  const seatId = `seat_${randomHex(6)}`
  const at = nowIso()
  const auditId = newId('aud')
  const statements = [
    env.FINDINGS_DB.prepare(
      'INSERT INTO acceptance_seat (seat_id, org_id, holder_ref, is_acceptance_authority, created_at) VALUES (?,?,?,1,?)',
    ).bind(seatId, orgId, holderRef, at),
    auditStatement(env, { auditId, actor, action: 'seat.create', targetType: 'acceptance_seat', targetId: seatId, reason: typeof body.reason === 'string' ? body.reason.slice(0, 500) : null, detail: { org_id: orgId, holder_ref: holderRef }, at }),
  ]
  await dbBatch(env, statements)
  return jsonResponse({ ok: true, audit_id: auditId, seat: { seat_id: seatId, org_id: orgId, holder_ref: holderRef, is_acceptance_authority: 1, created_at: at, revoked_at: null } }, 201)
}

async function handleAdminRequestClasses(request, env, actor) {
  if (request.method === 'GET') {
    const rows = await dbAll(env, 'SELECT * FROM request_class ORDER BY id ASC, version DESC')
    return jsonResponse({ ok: true, request_classes: rows })
  }
  const parsed = await readJsonBody(request)
  if (!parsed.ok) return fail(400, 'invalid_json')
  const body = parsed.body
  const id = body.id
  if (typeof id !== 'string' || !/^[a-z][a-z0-9_-]{1,31}$/.test(id)) {
    return fail(400, 'validation_failed', { errors: ['id must match [a-z][a-z0-9_-]{1,31}'] })
  }
  const displayName = typeof body.display_name === 'string' ? body.display_name.trim() : ''
  if (!displayName || displayName.length > 100) return fail(400, 'validation_failed', { errors: ['display_name is required and must be <=100 characters'] })
  const description = typeof body.description === 'string' ? body.description.trim().slice(0, 500) : null
  const existing = await dbFirst(env, 'SELECT id FROM request_class WHERE id=?', id)
  if (existing) return fail(409, 'request_class_exists', { id, message: 'Request class already exists; create a new class id instead of rewriting an existing version.' })
  const at = nowIso()
  const auditId = newId('aud')
  const statements = [
    env.FINDINGS_DB.prepare('INSERT INTO request_class (id, version, display_name, description, active, created_at) VALUES (?,1,?,?,1,?)').bind(id, displayName, description, at),
    auditStatement(env, { auditId, actor, action: 'request_class.create', targetType: 'request_class', targetId: `${id}@1`, reason: typeof body.reason === 'string' ? body.reason.slice(0, 500) : null, detail: { id, version: 1, display_name: displayName }, at }),
  ]
  await dbBatch(env, statements)
  return jsonResponse({ ok: true, audit_id: auditId, request_class: { id, version: 1, display_name: displayName, description, active: 1, created_at: at } }, 201)
}

async function handleAdminKeys(request, env, url, actor) {
  if (request.method === 'GET') {
    const orgId = url.searchParams.get('org_id')
    const envFilter = url.searchParams.get('env')
    const where = []
    const params = []
    if (orgId) { where.push('org_id=?'); params.push(orgId) }
    if (envFilter) { where.push('env=?'); params.push(envFilter) }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
    // Never select or return the hash: metadata only.
    const rows = await dbAll(
      env,
      `SELECT key_id, prefix, org_id, env, scopes, is_acceptance_authority, seat_id, label, created_by, created_at, last_used_at, expires_at, revoked_at
       FROM api_key ${clause} ORDER BY created_at DESC, key_id DESC`,
      ...params,
    )
    const keys = rows.map((row) => ({ ...row, scopes: safeJsonArray(row.scopes), is_acceptance_authority: row.is_acceptance_authority === 1 }))
    return jsonResponse({ ok: true, count: keys.length, keys })
  }

  const parsed = await readJsonBody(request)
  if (!parsed.ok) return fail(400, 'invalid_json')
  const body = parsed.body
  const orgId = body.org_id
  if (typeof orgId !== 'string' || !orgId) return fail(400, 'validation_failed', { errors: ['org_id is required'] })
  const org = await dbFirst(env, 'SELECT org_id FROM org WHERE org_id=?', orgId)
  if (!org) return fail(400, 'unknown_org', { errors: [`unknown org: ${orgId}`] })
  const keyEnv = body.env
  if (keyEnv !== 'test' && keyEnv !== 'live') return fail(400, 'validation_failed', { errors: ['env must be test or live'] })
  if (!Array.isArray(body.scopes) || body.scopes.length === 0) {
    return fail(400, 'validation_failed', { errors: [`scopes must be a non-empty array of: ${ALLOWED_SCOPES.join(', ')}`] })
  }
  const scopes = []
  for (const scope of body.scopes) {
    if (typeof scope !== 'string' || !ALLOWED_SCOPES_SET.has(scope)) {
      return fail(400, 'validation_failed', { errors: [`unknown scope: ${String(scope)} (allowed: ${ALLOWED_SCOPES.join(', ')})`] })
    }
    if (!scopes.includes(scope)) scopes.push(scope)
  }
  let isAuthority = false
  if (body.is_acceptance_authority !== undefined && body.is_acceptance_authority !== null) {
    if (body.is_acceptance_authority === true || body.is_acceptance_authority === 'true') isAuthority = true
    else if (body.is_acceptance_authority === false || body.is_acceptance_authority === 'false') isAuthority = false
    else return fail(400, 'validation_failed', { errors: ['is_acceptance_authority must be a boolean'] })
  }
  let label = null
  if (body.label !== undefined && body.label !== null) {
    if (typeof body.label !== 'string' || body.label.length > 120) return fail(400, 'validation_failed', { errors: ['label must be a string <=120 characters'] })
    label = body.label.trim() || null
  }
  let expiresAt = null
  if (body.expires_at !== undefined && body.expires_at !== null && body.expires_at !== '') {
    if (!isIsoTimestamp(body.expires_at)) return fail(400, 'validation_failed', { errors: ['expires_at must be an ISO-8601 timestamp'] })
    const ms = Date.parse(body.expires_at)
    if (ms <= Date.now()) return fail(400, 'validation_failed', { errors: ['expires_at must be in the future'] })
    expiresAt = new Date(ms).toISOString()
  }

  let seatId = null
  let autoSeat = null
  const statements = []
  const at = nowIso()
  if (isAuthority) {
    if (body.seat_id !== undefined && body.seat_id !== null && body.seat_id !== '') {
      if (typeof body.seat_id !== 'string') return fail(400, 'validation_failed', { errors: ['seat_id must be a string'] })
      const seat = await dbFirst(env, 'SELECT * FROM acceptance_seat WHERE seat_id=?', body.seat_id)
      if (!seat) return fail(400, 'unknown_seat', { errors: [`unknown acceptance seat: ${body.seat_id}`] })
      if (seat.org_id !== orgId) return fail(400, 'seat_org_mismatch', { errors: ['seat belongs to a different org'] })
      if (seat.revoked_at || seat.is_acceptance_authority !== 1) return fail(400, 'seat_not_active', { errors: ['acceptance seat is not active'] })
      seatId = seat.seat_id
    } else {
      seatId = `seat_${randomHex(6)}`
      const holderRef = typeof body.seat_holder === 'string' && body.seat_holder.trim() ? body.seat_holder.trim().slice(0, 100) : 'owner'
      autoSeat = { seat_id: seatId, org_id: orgId, holder_ref: holderRef }
      statements.push(
        env.FINDINGS_DB.prepare(
          'INSERT INTO acceptance_seat (seat_id, org_id, holder_ref, is_acceptance_authority, created_at) VALUES (?,?,?,1,?)',
        ).bind(seatId, orgId, holderRef, at),
      )
    }
  } else if (body.seat_id !== undefined && body.seat_id !== null && body.seat_id !== '') {
    return fail(400, 'validation_failed', { errors: ['seat_id is only valid with is_acceptance_authority: true'] })
  }

  // Issue: plaintext is generated here, hashed with SHA-256, and returned exactly once.
  // Only the hash + display prefix are stored; nothing logs the plaintext.
  const auditId = newId('aud')
  const keyPrefix = `aios_${keyEnv}_`
  const secret = randomHex(16)
  const plaintext = `${keyPrefix}${secret}`
  const prefix = `${keyPrefix}${secret.slice(0, 8)}`
  const hash = await sha256Hex(plaintext)
  const keyId = newId('key')
  statements.push(
    env.FINDINGS_DB.prepare(
      `INSERT INTO api_key (key_id, prefix, hash, org_id, env, scopes, is_acceptance_authority, seat_id, label, created_by, created_at, expires_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(keyId, prefix, hash, orgId, keyEnv, JSON.stringify(scopes), isAuthority ? 1 : 0, seatId, label, actor, at, expiresAt),
    auditStatement(env, {
      auditId,
      actor,
      action: 'key.issue',
      targetType: 'api_key',
      targetId: keyId,
      reason: typeof body.reason === 'string' ? body.reason.slice(0, 500) : null,
      detail: {
        key_id: keyId,
        prefix,
        org_id: orgId,
        env: keyEnv,
        scopes,
        is_acceptance_authority: isAuthority,
        seat_id: seatId,
        label,
        expires_at: expiresAt,
        auto_seat: autoSeat,
      },
      at,
    }),
  )
  await dbBatch(env, statements)
  return jsonResponse({
    ok: true,
    audit_id: auditId,
    key_id: keyId,
    prefix,
    plaintext_key: plaintext,
    shown_once: true,
    warning: 'This is the only time the full key is shown. It is stored only as a hash and cannot be recovered. Redact logs to the prefix.',
    org_id: orgId,
    env: keyEnv,
    scopes,
    is_acceptance_authority: isAuthority,
    seat_id: seatId,
    label,
    created_by: actor,
    created_at: at,
    expires_at: expiresAt,
  }, 201)
}

async function handleAdminKeyRevoke(request, env, keyId, actor) {
  const parsed = await readJsonBody(request)
  if (!parsed.ok) return fail(400, 'invalid_json')
  const reason = typeof parsed.body.reason === 'string' && parsed.body.reason.trim() ? parsed.body.reason.trim().slice(0, 500) : null
  const key = await dbFirst(env, 'SELECT key_id, prefix, revoked_at FROM api_key WHERE key_id=?', keyId)
  if (!key) return fail(404, 'key_not_found', { key_id: keyId })
  if (key.revoked_at) {
    return jsonResponse({ ok: true, audit_id: null, key_id: keyId, prefix: key.prefix, revoked_at: key.revoked_at, already_revoked: true })
  }
  const at = nowIso()
  const auditId = newId('aud')
  // Revocation updates ONLY the key row; the ledger is never touched.
  const statements = [
    env.FINDINGS_DB.prepare('UPDATE api_key SET revoked_at=? WHERE key_id=? AND revoked_at IS NULL').bind(at, keyId),
    auditStatement(env, { auditId, actor, action: 'key.revoke', targetType: 'api_key', targetId: keyId, reason, detail: { key_id: keyId, prefix: key.prefix, revoked_at: at }, at }),
  ]
  await dbBatch(env, statements)
  return jsonResponse({ ok: true, audit_id: auditId, key_id: keyId, prefix: key.prefix, revoked_at: at, already_revoked: false })
}

function parseLedgerFilters(url) {
  const billableRaw = url.searchParams.get('billable')
  let billable = null
  if (billableRaw === 'true' || billableRaw === '1') billable = 1
  else if (billableRaw === 'false' || billableRaw === '0') billable = 0
  return {
    org_id: url.searchParams.get('org_id'),
    request_id: url.searchParams.get('request_id'),
    env: url.searchParams.get('env'),
    request_class: url.searchParams.get('request_class'),
    acceptance_result: url.searchParams.get('acceptance_result'),
    billable,
    from: url.searchParams.get('from'),
    to: url.searchParams.get('to'),
    include_superseded: url.searchParams.get('include_superseded') === 'true',
  }
}

async function loadLedgerRows(env, filters, { limit = 50, offset = 0 } = {}) {
  const table = filters.include_superseded ? 'request_ledger' : 'request_ledger_effective'
  const where = []
  const params = []
  if (filters.org_id) { where.push('org_id=?'); params.push(filters.org_id) }
  if (filters.env) { where.push('env=?'); params.push(filters.env) }
  if (filters.request_id) { where.push('request_id=?'); params.push(filters.request_id) }
  if (filters.request_class) { where.push('request_class=?'); params.push(filters.request_class) }
  if (filters.acceptance_result) { where.push('acceptance_result=?'); params.push(filters.acceptance_result) }
  if (filters.billable !== null) { where.push('billable=?'); params.push(filters.billable) }
  if (filters.from) { where.push('closed_at >= ?'); params.push(filters.from) }
  if (filters.to) { where.push('closed_at <= ?'); params.push(filters.to) }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const rows = await dbAll(
    env,
    `SELECT * FROM ${table} ${clause} ORDER BY closed_at DESC, request_id ASC, revision DESC LIMIT ? OFFSET ?`,
    ...params,
    limit,
    offset,
  )
  const countRow = await dbFirst(env, `SELECT COUNT(*) AS n FROM ${table} ${clause}`, ...params)
  return { rows, count: Number(countRow?.n ?? rows.length), table }
}

const ADMIN_LEDGER_CSV_COLUMNS = [
  'ledger_id', 'request_id', 'revision', 'supersedes_ledger_id', 'idempotency_key', 'org_id', 'env', 'key_id',
  'seat_id', 'accepted_by', 'request_class', 'request_class_version', 'config_version', 'stage', 'acceptance_result',
  'billable', 'billable_reason', 'first_pass', 'rework_count', 'latency_ms', 'attempts', 'retries', 'failure_count',
  'failure_reasons', 'internal_calls_count', 'gateway_log_ids', 'internal_cost_estimate', 'internal_cost_actual',
  'reconciliation_delta', 'reconciled_at', 'reconciliation_source', 'provider_invoice_ref', 'equivalent_list_price',
  'quoted_price_usd', 'customer_price_usd', 'completion_source', 'containers_used', 'agent_slots_peak', 'context_ceiling',
  'class_change_approved', 'cache_key', 'cache_hit', 'blocker', 'reason', 'correction_reason', 'created_at', 'closed_at',
]

function adminLedgerCsvRow(row) {
  const calls = safeJson(row.internal_calls_json, [])
  return {
    ...row,
    failure_reasons: safeJson(row.failure_reasons_json, []).join('; '),
    gateway_log_ids: calls.map((call) => call.gateway_log_id).filter(Boolean).join('|'),
    billable: row.billable === 1,
    first_pass: row.first_pass === 1,
    class_change_approved: row.class_change_approved === 1,
    cache_hit: row.cache_hit === 1,
  }
}

async function handleAdminLedger(request, env, url) {
  if (request.method !== 'GET') return fail(405, 'method_not_allowed', { allow: 'GET' })
  const filters = parseLedgerFilters(url)
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50)))
  const offset = Math.max(0, Number(url.searchParams.get('offset') || 0))
  const { rows, count } = await loadLedgerRows(env, filters, { limit, offset })
  return jsonResponse({
    ok: true,
    effective: !filters.include_superseded,
    count,
    limit,
    offset,
    rows: rows.map(decodeLedgerRow),
  })
}

/**
 * Fetch EVERY matching ledger row in pages. Never silently truncates: if the match exceeds the
 * hard safety bound the export fails explicitly (413 export_too_large) instead of returning a
 * partial file (m5).
 */
async function loadAllLedgerRows(env, filters) {
  const pageSize = 1000
  const first = await loadLedgerRows(env, filters, { limit: pageSize, offset: 0 })
  const total = first.count
  if (total > EXPORT_HARD_LIMIT) return { tooLarge: true, total, limit: EXPORT_HARD_LIMIT }
  const rows = [...first.rows]
  let offset = rows.length
  while (rows.length < total) {
    const page = await loadLedgerRows(env, filters, { limit: pageSize, offset })
    if (page.rows.length === 0) break
    rows.push(...page.rows)
    offset += page.rows.length
  }
  return { rows, total }
}

async function handleAdminLedgerExport(request, env, url, format) {
  if (request.method !== 'GET') return fail(405, 'method_not_allowed', { allow: 'GET' })
  const filters = parseLedgerFilters(url)
  const loaded = await loadAllLedgerRows(env, filters)
  if (loaded.tooLarge) {
    return fail(413, 'export_too_large', {
      total: loaded.total,
      limit: loaded.limit,
      message: `The admin export matches ${loaded.total} rows, above the ${loaded.limit}-row safety bound; narrow the filters with org_id/env/request_class/from/to. Nothing was truncated or returned.`,
    })
  }
  const rows = loaded.rows
  if (format === 'csv') {
    const csv = toCsv(ADMIN_LEDGER_CSV_COLUMNS, rows.map(adminLedgerCsvRow))
    return new Response(csv, {
      status: 200,
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': 'attachment; filename="billing-ledger.csv"',
        'cache-control': 'no-store',
        'x-export-rows': String(rows.length),
        'x-export-total': String(loaded.total),
        'x-export-truncated': 'false',
      },
    })
  }
  return jsonResponse({ ok: true, effective: !filters.include_superseded, count: rows.length, total: loaded.total, truncated: false, rows: rows.map(decodeLedgerRow) })
}

async function handleAdminLedgerOne(request, env, requestId) {
  if (request.method !== 'GET') return fail(405, 'method_not_allowed', { allow: 'GET' })
  const rows = await dbAll(env, 'SELECT * FROM request_ledger WHERE request_id=? ORDER BY revision ASC', requestId)
  if (rows.length === 0) return fail(404, 'ledger_not_found', { request_id: requestId })
  const effective = rows[rows.length - 1]
  return jsonResponse({
    ok: true,
    request_id: requestId,
    effective: decodeLedgerRow(effective),
    revisions: rows.map(decodeLedgerRow),
  })
}

async function handleAdminReconcile(request, env, requestId, actor) {
  const parsed = await readJsonBody(request)
  if (!parsed.ok) return fail(400, 'invalid_json')
  const body = parsed.body
  const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
  if (!reason || reason.length > 500) return fail(400, 'reason_required', { errors: ['reason is required for a ledger reconciliation revision (<=500 characters)'] })
  const existing = await dbAll(env, 'SELECT * FROM request_ledger WHERE request_id=? ORDER BY revision ASC', requestId)
  if (existing.length === 0) return fail(404, 'ledger_not_found', { request_id: requestId, message: 'Only closed requests with a ledger row can be reconciled.' })
  const prev = existing[existing.length - 1]
  const calls = safeJson(prev.internal_calls_json, [])
  const hasActuals = Array.isArray(body.actuals)
  const hasTotal = body.internal_cost_actual_usd !== undefined && body.internal_cost_actual_usd !== null
  if (hasActuals && hasTotal) {
    return fail(400, 'validation_failed', { errors: ['provide either actuals[] (per call) or internal_cost_actual_usd (total), not both'] })
  }
  if (!hasActuals && !hasTotal) {
    return fail(400, 'validation_failed', { errors: ['provide actuals[] (per call) or internal_cost_actual_usd (total)'] })
  }
  let newActual = null
  let updatedCalls = calls
  let providerInvoiceRef = null
  if (body.provider_invoice_ref !== undefined && body.provider_invoice_ref !== null && body.provider_invoice_ref !== '') {
    if (typeof body.provider_invoice_ref !== 'string' || body.provider_invoice_ref.length > 128) {
      return fail(400, 'validation_failed', { errors: ['provider_invoice_ref must be a string <=128 characters'] })
    }
    providerInvoiceRef = body.provider_invoice_ref.trim()
  }
  if (hasActuals) {
    if (calls.length === 0) return fail(400, 'no_calls_to_reconcile', { errors: ['this ledger row has no internal calls; supply internal_cost_actual_usd as the total'] })
    if (body.actuals.length === 0 || body.actuals.length > 100) return fail(400, 'validation_failed', { errors: ['actuals must contain 1..100 entries'] })
    const bySeq = new Map()
    for (const entry of body.actuals) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return fail(400, 'validation_failed', { errors: ['each actual entry must be an object {seq, cost_actual_usd}'] })
      if (!isInt(entry.seq) || !isFiniteNumber(entry.cost_actual_usd) || entry.cost_actual_usd < 0 || entry.cost_actual_usd > MAX_RECONCILED_COST_USD) {
        return fail(400, 'validation_failed', { errors: [`each actual entry needs an integer seq and a finite cost_actual_usd between 0 and ${MAX_RECONCILED_COST_USD} USD`] })
      }
      if (bySeq.has(entry.seq)) return fail(400, 'validation_failed', { errors: [`duplicate actuals entry for seq ${entry.seq}`] })
      bySeq.set(entry.seq, roundUsd(entry.cost_actual_usd))
    }
    const callSeqs = calls.map((call) => call.seq)
    const missing = callSeqs.filter((seq) => !bySeq.has(seq))
    const extra = [...bySeq.keys()].filter((seq) => !callSeqs.includes(seq))
    if (missing.length || extra.length) {
      return fail(400, 'reconciliation_incomplete', {
        errors: [
          ...(missing.length ? [`missing actuals for call seq(s): ${missing.join(', ')}`] : []),
          ...(extra.length ? [`actuals reference unknown call seq(s): ${extra.join(', ')}`] : []),
          'every recorded internal call must be reconciled before an actual total is written',
        ],
      })
    }
    const sum = [...bySeq.values()].reduce((total, value) => total + value, 0)
    if (!Number.isFinite(sum) || sum > MAX_RECONCILED_COST_USD) {
      return fail(400, 'validation_failed', { errors: [`the summed per-call actuals must be finite and <= ${MAX_RECONCILED_COST_USD} USD`] })
    }
    newActual = roundUsd(sum)
    if (newActual === null) return fail(400, 'validation_failed', { errors: ['the summed per-call actuals could not be rounded to a finite USD amount'] })
    updatedCalls = calls.map((call) => ({ ...call, cost_actual_usd: bySeq.get(call.seq), cost_actual_source: 'provider_invoice' }))
  } else {
    if (!isFiniteNumber(body.internal_cost_actual_usd) || body.internal_cost_actual_usd < 0 || body.internal_cost_actual_usd > MAX_RECONCILED_COST_USD) {
      return fail(400, 'validation_failed', { errors: [`internal_cost_actual_usd must be a finite number between 0 and ${MAX_RECONCILED_COST_USD} USD`] })
    }
    newActual = roundUsd(body.internal_cost_actual_usd)
    if (newActual === null) return fail(400, 'validation_failed', { errors: ['internal_cost_actual_usd could not be rounded to a finite USD amount'] })
  }
  const at = nowIso()
  const newRevision = prev.revision + 1
  const newLedgerId = newId('led')
  const newRow = {
    ...prev,
    ledger_id: newLedgerId,
    revision: newRevision,
    supersedes_ledger_id: prev.ledger_id,
    internal_calls_json: prev.internal_calls_json,
    // A total-only reconciliation clears any prior per-call invoice actuals so the row's total
    // and its per-call reconciliation detail can never disagree (m4). Per-call actuals replace
    // both together (their sum is newActual).
    reconciliation_calls_json: hasActuals ? JSON.stringify(updatedCalls) : null,
    internal_cost_actual: newActual,
    reconciliation_delta: prev.internal_cost_estimate !== null && prev.internal_cost_estimate !== undefined
      ? roundUsd(newActual - Number(prev.internal_cost_estimate))
      : null,
    reconciled_at: at,
    reconciliation_source: 'provider_invoice',
    provider_invoice_ref: providerInvoiceRef,
    correction_reason: reason,
    // created_at identifies the ledger row's first close and is stable across superseding
    // revisions (also enforced by the supersede trigger); reconciled_at carries revision time.
    created_at: prev.created_at,
  }
  const auditId = newId('aud')
  const seq = await nextEventSeq(env, requestId)
  const statements = [
    insertLedgerStatement(env, newRow),
    eventStatement(env, {
      requestId,
      seq,
      eventType: 'ledger_reconciled',
      payload: {
        ledger_id: newLedgerId,
        revision: newRevision,
        supersedes_ledger_id: prev.ledger_id,
        internal_cost_actual: newActual,
        reconciliation_delta: newRow.reconciliation_delta,
        reconciled_at: at,
        reason,
        provider_invoice_ref: providerInvoiceRef,
      },
      actor,
      at,
    }),
    auditStatement(env, {
      auditId,
      actor,
      action: 'ledger.reconcile',
      targetType: 'request_ledger',
      targetId: newLedgerId,
      reason,
      detail: {
        request_id: requestId,
        supersedes_ledger_id: prev.ledger_id,
        revision: newRevision,
        previous_internal_cost_actual: prev.internal_cost_actual,
        internal_cost_actual: newActual,
        reconciliation_delta: newRow.reconciliation_delta,
        provider_invoice_ref: providerInvoiceRef,
      },
      at,
    }),
  ]
  await dbBatch(env, statements)
  return jsonResponse({
    ok: true,
    audit_id: auditId,
    request_id: requestId,
    ledger_id: newLedgerId,
    revision: newRevision,
    supersedes_ledger_id: prev.ledger_id,
    internal_cost_actual: newActual,
    reconciliation_delta: newRow.reconciliation_delta,
    reconciled_at: at,
    reconciliation_source: 'provider_invoice',
    provider_invoice_ref: providerInvoiceRef,
    request: customerRequestView(newRow),
  })
}

async function handleAdminEgress(request, env, url, { actor, isHost }) {
  if (request.method === 'GET') {
    const orgId = url.searchParams.get('org_id')
    const requestId = url.searchParams.get('request_id')
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50)))
    const where = []
    const params = []
    if (orgId) { where.push('org_id=?'); params.push(orgId) }
    if (requestId) { where.push('request_id=?'); params.push(requestId) }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const dispositions = await dbAll(env, `SELECT * FROM egress_disposition ${clause} ORDER BY recorded_at DESC, disposition_id DESC LIMIT ?`, ...params, limit)
    return jsonResponse({ ok: true, count: dispositions.length, dispositions, policy: EGRESS_ALLOWLIST })
  }
  const parsed = await readJsonBody(request)
  if (!parsed.ok) return fail(400, 'invalid_json')
  const body = parsed.body
  const destinationHost = typeof body.destination_host === 'string' ? body.destination_host.trim() : ''
  if (!destinationHost || destinationHost.length > 253 || /[\s/?#@]/.test(destinationHost)) {
    return fail(400, 'validation_failed', { errors: ['destination_host must be a bare hostname or IP (no scheme, path, query, credentials or whitespace), <=253 characters'] })
  }
  let destinationPort = null
  if (body.destination_port !== undefined && body.destination_port !== null) {
    if (!isInt(body.destination_port) || body.destination_port < 1 || body.destination_port > 65535) {
      return fail(400, 'validation_failed', { errors: ['destination_port must be an integer 1..65535'] })
    }
    destinationPort = body.destination_port
  }
  const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
  if (!reason || reason.length > 500) return fail(400, 'reason_required', { errors: ['reason is required for a denied egress disposition (<=500 characters)'] })
  const verdict = body.verdict === undefined || body.verdict === null ? 'denied' : body.verdict
  if (verdict !== 'denied' && verdict !== 'would_deny') {
    return fail(400, 'validation_failed', { errors: ['verdict must be denied or would_deny; allowed egress is not logged as a disposition'] })
  }
  const source = body.source === undefined || body.source === null ? 'zero-trust-gateway' : body.source
  if (!['zero-trust-gateway', 'host', 'worker', 'test'].includes(source)) {
    return fail(400, 'validation_failed', { errors: ['source must be one of: zero-trust-gateway, host, worker, test'] })
  }
  let orgId = null
  if (body.org_id !== undefined && body.org_id !== null && body.org_id !== '') {
    if (typeof body.org_id !== 'string') return fail(400, 'validation_failed', { errors: ['org_id must be a string'] })
    const org = await dbFirst(env, 'SELECT org_id FROM org WHERE org_id=?', body.org_id)
    if (!org) return fail(400, 'unknown_org', { errors: [`unknown org: ${body.org_id}`] })
    orgId = body.org_id
  }
  let requestId = null
  if (body.request_id !== undefined && body.request_id !== null && body.request_id !== '') {
    if (typeof body.request_id !== 'string' || body.request_id.length > 64) return fail(400, 'validation_failed', { errors: ['request_id must be a string <=64 characters'] })
    const req = await dbFirst(env, 'SELECT request_id FROM billing_request WHERE request_id=?', body.request_id)
    if (!req) return fail(400, 'unknown_request', { errors: [`unknown request: ${body.request_id}`] })
    requestId = body.request_id
  }
  let keyId = null
  if (body.key_id !== undefined && body.key_id !== null && body.key_id !== '') {
    if (typeof body.key_id !== 'string' || body.key_id.length > 64) return fail(400, 'validation_failed', { errors: ['key_id must be a string <=64 characters'] })
    keyId = body.key_id
  }
  let observedAt = nowIso()
  if (body.observed_at !== undefined && body.observed_at !== null && body.observed_at !== '') {
    if (!isIsoTimestamp(body.observed_at)) return fail(400, 'validation_failed', { errors: ['observed_at must be an ISO-8601 timestamp'] })
    observedAt = new Date(Date.parse(body.observed_at)).toISOString()
  }
  const protocol = typeof body.protocol === 'string' ? body.protocol.trim().slice(0, 16) || null : null
  const ruleId = typeof body.rule_id === 'string' ? body.rule_id.trim().slice(0, 128) || null : null
  const policyId = typeof body.policy_id === 'string' ? body.policy_id.trim().slice(0, 128) || null : null
  const dispositionId = newId('egr')
  const auditId = newId('aud')
  const at = nowIso()
  const row = {
    disposition_id: dispositionId,
    org_id: orgId,
    request_id: requestId,
    key_id: keyId,
    destination_host: destinationHost,
    destination_port: destinationPort,
    protocol,
    verdict,
    reason,
    rule_id: ruleId,
    policy_id: policyId,
    source,
    observed_at: observedAt,
    recorded_at: at,
    recorded_by: actor,
  }
  const statements = [
    env.FINDINGS_DB.prepare(
      `INSERT INTO egress_disposition (disposition_id, org_id, request_id, key_id, destination_host, destination_port, protocol, verdict, reason, rule_id, policy_id, source, observed_at, recorded_at, recorded_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(dispositionId, orgId, requestId, keyId, destinationHost, destinationPort, protocol, verdict, reason, ruleId, policyId, source, observedAt, at, actor),
    auditStatement(env, {
      auditId,
      actor,
      action: 'egress.disposition',
      targetType: 'egress_disposition',
      targetId: dispositionId,
      reason,
      detail: { org_id: orgId, request_id: requestId, destination_host: destinationHost, destination_port: destinationPort, verdict, rule_id: ruleId, policy_id: policyId, source, via: isHost ? 'host' : 'admin' },
      at,
    }),
  ]
  await dbBatch(env, statements)
  return jsonResponse({ ok: true, audit_id: auditId, disposition: row, policy: EGRESS_ALLOWLIST }, 201)
}

/**
 * Server-side routing view: current pinned-config route table plus aggregated, ledger-derived
 * statistics. Routing policy that is learned from the ledger stays server-side (admin only);
 * AI Gateway config is an input, never the routing authority.
 */
async function handleAdminRouting(env) {
  const version = await currentConfigVersion(env)
  if (version === null) return fail(500, 'config_unavailable')
  const resolved = await loadPinnedConfig(env, version, { requestClass: DEFAULT_REQUEST_CLASS, orgId: DEFAULT_ORG_ID })
  const ledgers = await dbAll(env, 'SELECT * FROM request_ledger_effective')
  const byModel = new Map()
  const byClass = new Map()
  for (const row of ledgers) {
    const classEntry = byClass.get(row.request_class) || { request_class: row.request_class, requests: 0, accepted: 0, billable: 0 }
    classEntry.requests += 1
    if (row.acceptance_result === 'accepted') classEntry.accepted += 1
    if (row.billable === 1) classEntry.billable += 1
    byClass.set(row.request_class, classEntry)
    // A request may call the same model more than once; accepted_requests counts distinct
    // accepted requests per model, never calls (m7).
    const modelsInRequest = new Set()
    for (const call of safeJson(row.internal_calls_json, [])) {
      const key = call.resolved_model || call.model
      const entry = byModel.get(key) || { model: key, calls: 0, tokens_in: 0, tokens_out: 0, cache_hits: 0, accepted_requests: 0 }
      entry.calls += 1
      entry.tokens_in += Number(call.tokens_in || 0)
      entry.tokens_out += Number(call.tokens_out || 0)
      if (call.cache_hit) entry.cache_hits += 1
      byModel.set(key, entry)
      modelsInRequest.add(key)
    }
    if (row.acceptance_result === 'accepted') {
      for (const modelKey of modelsInRequest) {
        const entry = byModel.get(modelKey)
        if (entry) entry.accepted_requests += 1
      }
    }
  }
  return jsonResponse({
    ok: true,
    source: 'server_side_ledger_and_pinned_config',
    config_version: version,
    routing: {
      models: resolved.models,
      temperature: resolved.config['router.temperature'],
      max_output_tokens: resolved.config['router.max_output_tokens'],
      gateway_id: resolved.config['gateway.id'],
      note: 'Routing is resolved server-side from the pinned middleware config. AI Gateway configuration is an input to routing, not the routing authority.',
    },
    ledger_insights: {
      derived_from: 'request_ledger_effective',
      by_model: [...byModel.values()].sort((a, b) => a.model.localeCompare(b.model)),
      by_class: [...byClass.values()].sort((a, b) => a.request_class.localeCompare(b.request_class)),
    },
  })
}

async function handleAdminApi(request, env, url) {
  const path = url.pathname.replace(/\/+$/, '') || '/'
  const isEgress = path === '/admin/api/egress-dispositions'
  let actor = actorOf(request, 'admin')
  let isHost = false
  // ADMIN_TOKEN and the Host tokens resolve from a plain env string (tests/local/dev vars) or
  // a Cloudflare Secrets Store binding exposing async .get(). They are never read from D1 or
  // any admin table, and the Worker holds no Secrets Store account token.
  const adminToken = await resolveAdminToken(env)
  if (isEgress) {
    const hostTokens = await resolveHostTokens(env)
    const adminOk = adminTokenOk(request, env, adminToken)
    const hostOk = hostTokenOk(request, env, hostTokens)
    if (!adminOk && !hostOk) {
      if (!adminToken && !hostOk) return fail(503, 'admin_not_configured', { message: 'ADMIN_TOKEN is not configured on this Worker.' })
      return fail(401, 'unauthorized', { hint: 'Admin: Authorization: Bearer <ADMIN_TOKEN>; Host: FINDINGS_TOKEN bearer + x-host-token' })
    }
    if (hostOk && !adminOk) { actor = 'host'; isHost = true }
  } else {
    if (!adminToken) return fail(503, 'admin_not_configured', { message: 'ADMIN_TOKEN is not configured on this Worker.' })
    if (!adminTokenOk(request, env, adminToken)) return fail(401, 'unauthorized', { hint: 'Authorization: Bearer <ADMIN_TOKEN>' })
  }

  const method = request.method

  if (path === '/admin/api/config') {
    if (method === 'GET') return jsonResponse(await readAdminConfig(env))
    if (method === 'POST') return handleAdminConfigPost(request, env, actor)
    return fail(405, 'method_not_allowed', { allow: 'GET, POST' })
  }
  if (path === '/admin/api/config/audit') {
    if (method !== 'GET') return fail(405, 'method_not_allowed', { allow: 'GET' })
    return handleAdminConfigAudit(request, env, url)
  }
  if (path === '/admin/api/orgs') {
    if (method !== 'GET' && method !== 'POST') return fail(405, 'method_not_allowed', { allow: 'GET, POST' })
    return handleAdminOrgs(request, env, url, actor)
  }
  if (path === '/admin/api/seats') {
    if (method !== 'GET' && method !== 'POST') return fail(405, 'method_not_allowed', { allow: 'GET, POST' })
    return handleAdminSeats(request, env, url, actor)
  }
  if (path === '/admin/api/request-classes') {
    if (method !== 'GET' && method !== 'POST') return fail(405, 'method_not_allowed', { allow: 'GET, POST' })
    return handleAdminRequestClasses(request, env, actor)
  }
  if (path === '/admin/api/keys') {
    if (method !== 'GET' && method !== 'POST') return fail(405, 'method_not_allowed', { allow: 'GET, POST' })
    return handleAdminKeys(request, env, url, actor)
  }
  const keyRevokeMatch = path.match(/^\/admin\/api\/keys\/([^/]+)\/revoke$/)
  if (keyRevokeMatch) {
    if (method !== 'POST') return fail(405, 'method_not_allowed', { allow: 'POST' })
    return handleAdminKeyRevoke(request, env, decodeURIComponent(keyRevokeMatch[1]), actor)
  }
  if (path === '/admin/api/egress-dispositions') {
    if (method !== 'GET' && method !== 'POST') return fail(405, 'method_not_allowed', { allow: 'GET, POST' })
    return handleAdminEgress(request, env, url, { actor, isHost })
  }
  if (path === '/admin/api/routing') {
    if (method !== 'GET') return fail(405, 'method_not_allowed', { allow: 'GET' })
    return handleAdminRouting(env)
  }
  if (path === '/admin/api/audit') {
    if (method !== 'GET') return fail(405, 'method_not_allowed', { allow: 'GET' })
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50)))
    const rows = await dbAll(env, 'SELECT * FROM admin_audit ORDER BY at DESC, audit_id DESC LIMIT ?', limit)
    return jsonResponse({ ok: true, count: rows.length, audit: rows })
  }
  if (path === '/admin/api/credential-references') {
    if (method !== 'GET' && method !== 'POST') return fail(405, 'method_not_allowed', { allow: 'GET, POST' })
    return handleAdminCredentialReferences(request, env, actor)
  }
  if (path === '/admin/api/ledger') {
    // Read-only collection. There is no UPDATE/DELETE path: corrections are new revisions
    // appended through POST /admin/api/ledger/:requestId/reconcile.
    if (method === 'GET') return handleAdminLedger(request, env, url)
    return fail(405, 'method_not_allowed', { allow: 'GET', message: 'The request ledger is append-only; there is no UPDATE or DELETE path.' })
  }
  if (path === '/admin/api/ledger/export.csv') {
    return handleAdminLedgerExport(request, env, url, 'csv')
  }
  if (path === '/admin/api/ledger/export.json') {
    return handleAdminLedgerExport(request, env, url, 'json')
  }
  const reconcileMatch = path.match(/^\/admin\/api\/ledger\/([^/]+)\/reconcile$/)
  if (reconcileMatch) {
    if (method !== 'POST') return fail(405, 'method_not_allowed', { allow: 'POST', message: 'Reconciliation appends a superseding ledger revision; it is POST-only.' })
    return handleAdminReconcile(request, env, decodeURIComponent(reconcileMatch[1]), actor)
  }
  const ledgerOneMatch = path.match(/^\/admin\/api\/ledger\/([^/]+)$/)
  if (ledgerOneMatch) {
    if (method !== 'GET') return fail(405, 'method_not_allowed', { allow: 'GET', message: 'The request ledger is append-only; there is no UPDATE or DELETE path.' })
    return handleAdminLedgerOne(request, env, decodeURIComponent(ledgerOneMatch[1]))
  }
  return fail(404, 'not_found', { path })
}

// ---------------------------------------------------------------------------
// Tenant API
// ---------------------------------------------------------------------------

async function handleCreateRequest(request, env, url, auth) {
  const parsed = await readJsonBody(request)
  if (!parsed.ok) return fail(400, 'invalid_json')
  const body = parsed.body
  const idempotencyHeader = request.headers.get('idempotency-key')
  const idempotencyKey = (idempotencyHeader || body.idempotency_key || '').trim()
  if (!idempotencyKey || idempotencyKey.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(idempotencyKey)) {
    return fail(400, 'idempotency_key_required', { errors: ['Idempotency-Key header (or idempotency_key body field) is required: [A-Za-z0-9._:-]{1,128}'] })
  }
  const stage = typeof body.stage === 'string' ? body.stage.trim() : ''
  if (!stage || stage.length > 64 || !/^[A-Za-z0-9._-]+$/.test(stage)) {
    return fail(400, 'validation_failed', { errors: ['stage is required: [A-Za-z0-9._-]{1,64} (e.g. research, build, review)'] })
  }
  const requestClass = body.request_class === undefined || body.request_class === null || body.request_class === '' ? DEFAULT_REQUEST_CLASS : body.request_class
  if (typeof requestClass !== 'string' || !/^[a-z][a-z0-9_-]{1,31}$/.test(requestClass)) {
    return fail(400, 'validation_failed', { errors: ['request_class must match [a-z][a-z0-9_-]{1,31}'] })
  }
  const classRow = await dbFirst(env, 'SELECT * FROM request_class WHERE id=? AND active=1 ORDER BY version DESC LIMIT 1', requestClass)
  if (!classRow) return fail(400, 'unknown_request_class', { errors: [`unknown request_class: ${requestClass}`] })

  let predicate = null
  if (body.declared_predicate === undefined || body.declared_predicate === null) {
    return fail(400, 'predicate_required', {
      errors: ['declared_predicate {text, spec, version} is required at request creation; it must be recorded before the first internal call'],
    })
  }
  const predicateCheck = validateDeclaredPredicate(body.declared_predicate)
  if (!predicateCheck.ok) {
    return fail(400, 'predicate_spec_invalid', { errors: predicateCheck.errors })
  }
  predicate = predicateCheck.value

  for (const field of ['containers_used', 'agent_slots_peak']) {
    if (body[field] !== undefined && body[field] !== null) {
      if (!isInt(body[field]) || body[field] < 0 || body[field] > 10000) {
        return fail(400, 'validation_failed', { errors: [`${field} must be an integer 0..10000`] })
      }
    }
  }
  const declaredContainers = body.containers_used ?? 0
  const declaredAgentSlots = body.agent_slots_peak ?? 0

  const fingerprint = { stage, request_class: requestClass, predicate_text: predicate.text, predicate_spec: predicateCheck.specRaw, predicate_version: predicate.version }
  // Idempotency is scoped to (org_id, env, idempotency_key): the same key in test and live is
  // two independent requests, and a key can never replay/read across envs (M1).
  const existing = await dbFirst(env, 'SELECT * FROM billing_request WHERE org_id=? AND env=? AND idempotency_key=?', auth.orgId, auth.env, idempotencyKey)
  if (existing) return replayOrConflict(env, existing, fingerprint, auth)

  const version = await currentConfigVersion(env)
  if (version === null) return fail(500, 'config_unavailable')
  const resolved = await loadPinnedConfig(env, version, { requestClass, orgId: auth.orgId })
  if (!resolved) return fail(500, 'config_unavailable', { message: `No config snapshot exists for version ${version}.` })

  const requestId = newId('req')
  const at = nowIso()
  const quotedPriceUsd = roundUsd(resolved.price_usd)
  const contextCeiling = resolved.ceilings.contextCeiling
  const newRequest = {
    request_id: requestId,
    idempotency_key: idempotencyKey,
    org_id: auth.orgId,
    env: auth.env,
    key_id: auth.keyId,
    request_class: classRow.id,
    request_class_version: classRow.version,
    config_version: version,
    stage,
    predicate_text: predicate.text,
    predicate_spec: predicateCheck.specRaw,
    predicate_version: predicate.version,
    predicate_recorded_at: at,
    status: 'open',
    acceptance_result: null,
    blocker: null,
    reason: null,
    context_ceiling: contextCeiling,
    containers_used: declaredContainers,
    agent_slots_peak: declaredAgentSlots,
    class_change_approved: 0,
    class_change_reason: null,
    rework_count: 0,
    quoted_price_usd: quotedPriceUsd,
    created_at: at,
    closed_at: null,
  }
  try {
    await dbBatch(env, [
      env.FINDINGS_DB.prepare(
        `INSERT INTO billing_request (request_id, idempotency_key, org_id, env, key_id, request_class, request_class_version, config_version, stage,
           predicate_text, predicate_spec, predicate_version, predicate_recorded_at, status, context_ceiling, containers_used, agent_slots_peak, quoted_price_usd, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).bind(
        requestId, idempotencyKey, auth.orgId, auth.env, auth.keyId, classRow.id, classRow.version, version, stage,
        predicate.text, predicateCheck.specRaw, predicate.version, at, 'open', contextCeiling, declaredContainers, declaredAgentSlots, quotedPriceUsd, at,
      ),
      eventStatement(env, {
        requestId,
        seq: 1,
        eventType: 'request_created',
        payload: {
          request_class: classRow.id,
          request_class_version: classRow.version,
          config_version: version,
          stage,
          quoted_price_usd: quotedPriceUsd,
          context_ceiling: contextCeiling,
          predicate_version: predicate.version,
          predicate_recorded_at: at,
          declaring_key_id: auth.keyId,
        },
        actor: auth.keyId,
        at,
      }),
    ])
  } catch (error) {
    // Concurrent replay: unique(org_id, env, idempotency_key) (or the no-replace guard).
    // Re-read within the same org+env and treat as replay.
    if (/UNIQUE constraint failed: billing_request|billing_request_no_replace/.test(String(error?.message || ''))) {
      const raced = await dbFirst(env, 'SELECT * FROM billing_request WHERE org_id=? AND env=? AND idempotency_key=?', auth.orgId, auth.env, idempotencyKey)
      if (raced) return replayOrConflict(env, raced, fingerprint, auth)
    }
    throw error
  }

  // Declared peaks that already exceed the class/org ceiling hold immediately, with zero bill.
  const breach = evaluateCeilings({ request: newRequest, calls: [], resolved, proposed: { containersUsed: declaredContainers, agentSlotsPeak: declaredAgentSlots, contextTokens: 0, isNewCall: false } })
  if (!breach.ok) {
    const held = await holdRequest(env, { ...newRequest, containers_used: Math.max(declaredContainers, breach.dimension === 'containers' ? breach.requested : 0), agent_slots_peak: Math.max(declaredAgentSlots, breach.dimension === 'agent_slots' ? breach.requested : 0) }, [], breach, {
      actor: auth.keyId,
      extraPayload: { phase: 'create' },
    })
    return jsonResponse(held.body, held.status)
  }

  return jsonResponse({ ok: true, replayed: false, request: openRequestView(newRequest) }, 201)
}

async function replayOrConflict(env, existing, fingerprint, auth) {
  const same =
    existing.stage === fingerprint.stage &&
    existing.request_class === fingerprint.request_class &&
    existing.predicate_text === fingerprint.predicate_text &&
    existing.predicate_spec === fingerprint.predicate_spec &&
    existing.predicate_version === fingerprint.predicate_version
  if (!same) {
    return fail(409, 'idempotency_conflict', {
      idempotency_key: existing.idempotency_key,
      request_id: existing.request_id,
      message: 'This idempotency key was already used for a different request payload.',
    })
  }
  const state = await requestStateView(env, existing)
  return jsonResponse({ ok: true, replayed: true, request: state, request_id: existing.request_id, quoted_price_usd: roundUsd(existing.quoted_price_usd), config_version: existing.config_version })
}

async function handleRequestCallPlan(request, env, url, auth) {
  const requestId = url.pathname.replace(/\/+$/, '').match(/^\/v1\/requests\/([^/]+)\/call-plan$/)?.[1]
  const scopedId = decodeURIComponent(requestId || '')
  const row = await loadScopedRequest(env, scopedId, auth.orgId, auth.env)
  if (!row) return fail(404, 'request_not_found', { request_id: scopedId })
  if (row.status !== 'open') {
    return fail(409, 'request_closed', { request_id: row.request_id, acceptance_result: row.acceptance_result, message: 'The request is closed; no further calls can be planned.' })
  }
  const parsed = await readJsonBody(request)
  if (!parsed.ok) return fail(400, 'invalid_json')
  const body = parsed.body
  if (typeof body.role !== 'string' || !ROLE_SET.has(body.role)) {
    return fail(400, 'validation_failed', { errors: [`role must be one of: ${ROLES.join(', ')}`] })
  }
  if (body.model !== undefined || body.resolved_model !== undefined) {
    return fail(400, 'model_is_server_side', { errors: ['model routing is resolved server-side from the pinned config; call-plan does not accept a model or resolved_model'] })
  }
  if (!isHex64(body.prompt_hash)) {
    return fail(400, 'validation_failed', { errors: ['prompt_hash must be a 64-character lowercase sha256 hex digest of the prompt text'] })
  }
  for (const field of ['context_tokens', 'containers_used', 'agent_slots_peak']) {
    if (body[field] !== undefined && body[field] !== null && (!isInt(body[field]) || body[field] < 0 || body[field] > 10000000)) {
      return fail(400, 'validation_failed', { errors: [`${field} must be an integer 0..10000000`] })
    }
  }
  const resolved = await loadPinnedConfig(env, row.config_version, { requestClass: row.request_class, orgId: row.org_id })
  if (!resolved) return fail(500, 'config_unavailable', { message: `Pinned config version ${row.config_version} is unavailable.` })
  const calls = await loadCalls(env, row.request_id)
  const breach = evaluateCeilings({
    request: row,
    calls,
    resolved,
    proposed: {
      isNewCall: true,
      contextTokens: body.context_tokens ?? 0,
      containersUsed: body.containers_used ?? 0,
      agentSlotsPeak: body.agent_slots_peak ?? 0,
    },
  })
  if (!breach.ok) {
    const held = await holdRequest(
      env,
      {
        ...row,
        containers_used: Math.max(row.containers_used ?? 0, body.containers_used ?? 0),
        agent_slots_peak: Math.max(row.agent_slots_peak ?? 0, body.agent_slots_peak ?? 0),
      },
      calls,
      breach,
      { actor: auth.keyId, extraPayload: { phase: 'call_plan', role: body.role, prompt_hash: body.prompt_hash } },
    )
    return jsonResponse(held.body, held.status)
  }
  const model = resolved.models[body.role]
  const plan = buildGatewayCallPlan({
    gatewayId: resolved.gateway.id,
    model,
    orgId: row.org_id,
    requestClass: row.request_class,
    promptHash: body.prompt_hash,
    cacheTtlSeconds: resolved.gateway.cache_ttl_seconds,
    collectLog: resolved.gateway.collect_log,
    requestId: row.request_id,
    role: body.role,
  })
  return jsonResponse({
    ok: true,
    plan: {
      ...plan,
      request_class_version: row.request_class_version,
      config_version: row.config_version,
      context_ceiling: resolved.ceilings.contextCeiling,
      attempts_used: calls.length,
      attempts_remaining: Math.max(0, resolved.ceilings.maxAttempts - calls.length),
      retries_remaining: Math.max(0, resolved.ceilings.maxRetries - Math.max(0, calls.length - 1)),
      temperature: resolved.config['router.temperature'],
      max_output_tokens: resolved.config['router.max_output_tokens'],
    },
  })
}

async function handleRequestCall(request, env, url, auth) {
  const requestId = decodeURIComponent(url.pathname.replace(/\/+$/, '').match(/^\/v1\/requests\/([^/]+)\/calls$/)?.[1] || '')
  const row = await loadScopedRequest(env, requestId, auth.orgId, auth.env)
  if (!row) return fail(404, 'request_not_found', { request_id: requestId })
  const parsed = await readJsonBody(request)
  if (!parsed.ok) return fail(400, 'invalid_json')
  const body = parsed.body
  const errors = []
  if (typeof body.role !== 'string' || !ROLE_SET.has(body.role)) errors.push(`role must be one of: ${ROLES.join(', ')}`)
  if (body.model !== undefined) errors.push('model must not be supplied: model routing is server-side from the pinned config (report resolved_model only when a router picked the answering model)')
  if (!isHex64(body.prompt_hash)) errors.push('prompt_hash must be a 64-character lowercase sha256 hex digest')
  if (!isInt(body.tokens_in) || body.tokens_in < 0) errors.push('tokens_in is required and must be a non-negative integer')
  if (!isInt(body.tokens_out) || body.tokens_out < 0) errors.push('tokens_out is required and must be a non-negative integer')
  const cacheRead = body.cache_read_tokens ?? 0
  const cacheWrite = body.cache_write_tokens ?? 0
  if (!isInt(cacheRead) || cacheRead < 0) errors.push('cache_read_tokens must be a non-negative integer')
  if (!isInt(cacheWrite) || cacheWrite < 0) errors.push('cache_write_tokens must be a non-negative integer')
  if (isInt(body.tokens_in) && isInt(cacheRead) && isInt(cacheWrite) && cacheRead + cacheWrite > body.tokens_in) {
    errors.push('cache_read_tokens + cache_write_tokens must not exceed tokens_in (tokens_in is inclusive of cached tokens)')
  }
  if (isInt(body.tokens_in) && body.tokens_in > MAX_CALL_TOKENS) errors.push(`tokens_in must be <= ${MAX_CALL_TOKENS}`)
  if (isInt(body.tokens_out) && body.tokens_out > MAX_CALL_TOKENS) errors.push(`tokens_out must be <= ${MAX_CALL_TOKENS}`)
  // B1: the context ceiling is enforced on max(context_tokens, tokens_in), and an explicit
  // context_tokens below tokens_in is rejected outright. An explicit 0 can therefore never
  // hide a large tokens_in from the ceiling check.
  if (body.context_tokens !== undefined && body.context_tokens !== null && isInt(body.context_tokens) && isInt(body.tokens_in) && body.context_tokens < body.tokens_in) {
    errors.push('context_tokens must be >= tokens_in: tokens_in is the input context of the call and the ceiling is enforced on max(context_tokens, tokens_in)')
  }
  let outcome = body.outcome
  if (!['ok', 'error', 'timeout'].includes(outcome)) errors.push('outcome is required and must be one of: ok, error, timeout')
  const cacheHit = body.cache_hit === true
  if (body.cache_hit !== undefined && typeof body.cache_hit !== 'boolean') errors.push('cache_hit must be a boolean')
  if (cacheHit && outcome !== 'ok') errors.push('cache_hit: true requires outcome: "ok" (a cache hit is a successful transport result)')
  if (body.cache_key !== undefined && body.cache_key !== null) {
    if (typeof body.cache_key !== 'string') errors.push('cache_key must be a string')
    else if (isHex64(body.prompt_hash) && body.cache_key !== cacheKeyFor(auth.orgId, row.request_class, body.prompt_hash)) {
      errors.push('cache_key does not match the tenant-scoped key derived from org_id + request_class + prompt_hash; cross-tenant cache reuse is refused')
    }
  }
  if (body.resolved_model !== undefined && body.resolved_model !== null && !isValidResolvedModel(body.resolved_model)) {
    errors.push('resolved_model must match [A-Za-z0-9@][A-Za-z0-9._@/-]{0,119}')
  }
  if (typeof body.gateway_log_id !== 'string' || body.gateway_log_id.trim().length === 0) {
    errors.push('gateway_log_id is required: report the opaque cf-aig-log-id response header value for this internal call (the gateway log is a reference only, never billing truth)')
  } else if (body.gateway_log_id.length > 256 || /[\x00-\x1f\x7f]/.test(body.gateway_log_id)) {
    errors.push('gateway_log_id must be an opaque string <=256 characters without control characters')
  }
  if (body.cost_estimate_usd !== undefined && body.cost_estimate_usd !== null && (!isFiniteNumber(body.cost_estimate_usd) || body.cost_estimate_usd < 0 || body.cost_estimate_usd > 100000)) {
    errors.push('cost_estimate_usd must be a non-negative finite number (or null)')
  }
  if (body.cost_actual_usd !== undefined && body.cost_actual_usd !== null && (!isFiniteNumber(body.cost_actual_usd) || body.cost_actual_usd < 0 || body.cost_actual_usd > 100000)) {
    errors.push('cost_actual_usd must be a non-negative finite number')
  }
  if (body.latency_ms !== undefined && body.latency_ms !== null && (!isInt(body.latency_ms) || body.latency_ms < 0 || body.latency_ms > 3600000)) {
    errors.push('latency_ms must be an integer 0..3600000')
  }
  for (const field of ['context_tokens', 'containers_used', 'agent_slots_peak']) {
    if (body[field] !== undefined && body[field] !== null && (!isInt(body[field]) || body[field] < 0 || body[field] > 10000000)) {
      errors.push(`${field} must be an integer 0..10000000`)
    }
  }
  if (body.failure_origin !== undefined && body.failure_origin !== null && !['provider', 'ours'].includes(body.failure_origin)) {
    errors.push('failure_origin must be "provider" or "ours"')
  }
  if (body.failure_reason !== undefined && body.failure_reason !== null && (typeof body.failure_reason !== 'string' || body.failure_reason.length > 200)) {
    errors.push('failure_reason must be a string <=200 characters')
  }
  if ((outcome === 'ok' || outcome === 'cached') && body.failure_origin !== undefined && body.failure_origin !== null) {
    errors.push('failure_origin is only valid on a failed call (outcome error/timeout)')
  }
  if (body.call_ref !== undefined && body.call_ref !== null && (typeof body.call_ref !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(body.call_ref))) {
    errors.push('call_ref must match [A-Za-z0-9._:-]{1,128}')
  }
  if (errors.length > 0) return fail(400, 'validation_failed', { errors })

  const calls = await loadCalls(env, row.request_id)
  // B1: effective context is the larger of the declared context_tokens and tokens_in.
  const effectiveContextTokens = Math.max(isInt(body.context_tokens) ? body.context_tokens : 0, isInt(body.tokens_in) ? body.tokens_in : 0)
  const proposedContainers = body.containers_used ?? 0
  const proposedAgentSlots = body.agent_slots_peak ?? 0
  const storedOutcome = cacheHit ? 'cached' : outcome
  const expectedFailureOrigin = storedOutcome === 'error' || storedOutcome === 'timeout' ? (body.failure_origin ?? 'provider') : null
  const expectedFailureReason = storedOutcome === 'error' || storedOutcome === 'timeout' ? (body.failure_reason ?? null) : null
  const expectedExplicitActual = body.cost_actual_usd !== undefined && body.cost_actual_usd !== null
  const sameNullableNumber = (left, right) => {
    const lhs = left === null || left === undefined ? null : roundUsd(left)
    const rhs = right === null || right === undefined ? null : roundUsd(right)
    return lhs === rhs
  }
  // Idempotent call replay by call_ref: an identical report replays; a different report is a
  // conflict. This runs BEFORE the open/closed check so a retried report of an already
  // recorded call still replays after the request closed or was held (m1). The fingerprint
  // covers every semantic call field: role, prompt hash, tokens in/out, cache read/write,
  // effective context, containers, agent slots, gateway_log_id, outcome, cache hit,
  // resolved model, failure origin/reason, cost estimate, explicit cost actual, latency (m2).
  if (body.call_ref) {
    const existingCall = calls.find((call) => call.call_ref === body.call_ref)
    if (existingCall) {
      const same =
        existingCall.role === body.role &&
        existingCall.prompt_hash === body.prompt_hash &&
        existingCall.tokens_in === body.tokens_in &&
        existingCall.tokens_out === body.tokens_out &&
        existingCall.cache_read_tokens === cacheRead &&
        existingCall.cache_write_tokens === cacheWrite &&
        existingCall.context_tokens === effectiveContextTokens &&
        existingCall.containers_used === proposedContainers &&
        existingCall.agent_slots_peak === proposedAgentSlots &&
        (existingCall.gateway_log_id ?? null) === body.gateway_log_id.trim() &&
        existingCall.outcome === storedOutcome &&
        existingCall.cache_hit === (cacheHit ? 1 : 0) &&
        (existingCall.resolved_model ?? null) === (body.resolved_model ?? null) &&
        (existingCall.failure_origin ?? null) === expectedFailureOrigin &&
        (existingCall.failure_reason ?? null) === expectedFailureReason &&
        sameNullableNumber(existingCall.cost_estimate_usd, body.cost_estimate_usd ?? null) &&
        (expectedExplicitActual ? sameNullableNumber(existingCall.cost_actual_usd, body.cost_actual_usd) : existingCall.cost_actual_source !== 'explicit') &&
        sameNullableNumber(existingCall.latency_ms, body.latency_ms ?? null)
      if (!same) return fail(409, 'call_conflict', { call_ref: body.call_ref, seq: existingCall.seq, message: 'call_ref was already used for a different call report.' })
      return jsonResponse({ ok: true, replayed: true, call: { seq: existingCall.seq, call_id: existingCall.call_id, role: existingCall.role, outcome: existingCall.outcome, cache_hit: existingCall.cache_hit === 1 }, request: await requestStateView(env, row) })
    }
  }
  if (row.status !== 'open') {
    return fail(409, 'request_closed', { request_id: row.request_id, acceptance_result: row.acceptance_result, message: 'The request is closed; no further calls can be recorded.' })
  }

  const resolved = await loadPinnedConfig(env, row.config_version, { requestClass: row.request_class, orgId: row.org_id })
  if (!resolved) return fail(500, 'config_unavailable', { message: `Pinned config version ${row.config_version} is unavailable.` })
  const routedModel = resolved.models[body.role]
  if (routedModel === MOE_MODEL && !body.resolved_model) {
    return fail(400, 'resolved_model_required', {
      errors: [`The pinned config routes role "${body.role}" through the MoE route ${MOE_MODEL}; report resolved_model (the model that answered, e.g. deepseek-account/deepseek-v4-pro) so provider rates can be resolved.`],
    })
  }
  const cacheKey = cacheKeyFor(auth.orgId, row.request_class, body.prompt_hash)

  const breach = evaluateCeilings({
    request: row,
    calls,
    resolved,
    proposed: { isNewCall: true, contextTokens: effectiveContextTokens, containersUsed: proposedContainers, agentSlotsPeak: proposedAgentSlots },
  })
  if (!breach.ok) {
    // A call that would breach a ceiling is not executed/recorded; the request is held with
    // a named blocker and zero bill. The blocked attempt is preserved in request_event.
    const held = await holdRequest(
      env,
      {
        ...row,
        containers_used: Math.max(row.containers_used ?? 0, proposedContainers),
        agent_slots_peak: Math.max(row.agent_slots_peak ?? 0, proposedAgentSlots),
      },
      calls,
      breach,
      { actor: auth.keyId, extraPayload: { phase: 'call_report', role: body.role, prompt_hash: body.prompt_hash, attempted_tokens_in: body.tokens_in, attempted_tokens_out: body.tokens_out } },
    )
    return jsonResponse(held.body, held.status)
  }

  const at = nowIso()
  const costModel = body.resolved_model || routedModel
  const priceRow = await lookupModelPrice(env, costModel, at)
  const tokenShape = { tokens_in: body.tokens_in, tokens_out: body.tokens_out, cache_read_tokens: cacheRead, cache_write_tokens: cacheWrite }
  const cost = computeCallCosts(tokenShape, priceRow)
  const explicitActual = body.cost_actual_usd !== undefined && body.cost_actual_usd !== null
  const costActual = explicitActual ? roundUsd(body.cost_actual_usd) : cost.rate_actual_usd
  const costActualSource = explicitActual ? 'explicit' : (costActual !== null ? 'provider_rate' : null)
  const seq = calls.length + 1
  const callRow = {
    call_id: newId('call'),
    request_id: row.request_id,
    seq,
    call_ref: body.call_ref ?? null,
    role: body.role,
    model: routedModel,
    resolved_model: body.resolved_model ?? null,
    tokens_in: body.tokens_in,
    tokens_out: body.tokens_out,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    context_tokens: effectiveContextTokens,
    containers_used: proposedContainers,
    agent_slots_peak: proposedAgentSlots,
    gateway_log_id: body.gateway_log_id.trim(),
    cost_estimate_usd: body.cost_estimate_usd !== undefined && body.cost_estimate_usd !== null ? roundUsd(body.cost_estimate_usd) : null,
    cost_actual_usd: costActual,
    cost_actual_source: costActualSource,
    list_cost_usd: cost.list_cost_usd,
    prompt_hash: body.prompt_hash,
    cache_key: cacheKey,
    cache_hit: cacheHit ? 1 : 0,
    outcome: storedOutcome,
    failure_origin: expectedFailureOrigin,
    failure_reason: expectedFailureReason,
    latency_ms: body.latency_ms ?? null,
    created_at: at,
  }
  const updatedRequest = {
    ...row,
    containers_used: Math.max(row.containers_used ?? 0, proposedContainers),
    agent_slots_peak: Math.max(row.agent_slots_peak ?? 0, proposedAgentSlots),
  }
  const seqEvent = await nextEventSeq(env, row.request_id)
  await dbBatch(env, [
    env.FINDINGS_DB.prepare(
      `INSERT INTO request_call (call_id, request_id, seq, call_ref, role, model, resolved_model, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens,
         context_tokens, containers_used, agent_slots_peak, gateway_log_id, cost_estimate_usd, cost_actual_usd, cost_actual_source, list_cost_usd, prompt_hash, cache_key, cache_hit, outcome,
         failure_origin, failure_reason, latency_ms, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(
      callRow.call_id, callRow.request_id, callRow.seq, callRow.call_ref, callRow.role, callRow.model, callRow.resolved_model,
      callRow.tokens_in, callRow.tokens_out, callRow.cache_read_tokens, callRow.cache_write_tokens, callRow.context_tokens,
      callRow.containers_used, callRow.agent_slots_peak,
      callRow.gateway_log_id, callRow.cost_estimate_usd, callRow.cost_actual_usd, callRow.cost_actual_source, callRow.list_cost_usd,
      callRow.prompt_hash, callRow.cache_key, callRow.cache_hit, callRow.outcome, callRow.failure_origin, callRow.failure_reason,
      callRow.latency_ms, callRow.created_at,
    ),
    env.FINDINGS_DB.prepare('UPDATE billing_request SET containers_used=?, agent_slots_peak=? WHERE request_id=?').bind(updatedRequest.containers_used, updatedRequest.agent_slots_peak, row.request_id),
    eventStatement(env, {
      requestId: row.request_id,
      seq: seqEvent,
      eventType: storedOutcome === 'error' || storedOutcome === 'timeout' ? 'call_failed' : 'call_recorded',
      payload: {
        seq,
        role: body.role,
        model: routedModel,
        resolved_model: body.resolved_model ?? null,
        outcome: storedOutcome,
        cache_hit: cacheHit,
        gateway_log_id: callRow.gateway_log_id,
        failure_origin: callRow.failure_origin,
        failure_reason: callRow.failure_reason,
      },
      actor: auth.keyId,
      at,
    }),
  ])

  const afterCalls = [...calls, callRow]
  const completion = deriveCompletionSource(afterCalls)
  const summary = summarizeCalls(afterCalls)
  // Provider errors exhaust the attempt/retry ceiling -> failed, not billable, reason surfaced.
  if (completion === 'none' && (summary.attempts >= resolved.ceilings.maxAttempts || summary.retries >= resolved.ceilings.maxRetries)) {
    const reason = summary.failureReasons.join('; ') || 'provider_error'
    const closed = await closeRequest(env, updatedRequest, afterCalls, {
      acceptanceResult: 'failed',
      reason,
      actor: auth.keyId,
      eventType: 'failed',
      eventPayload: { phase: 'call_report', failure_count: summary.failureCount, failure_reasons: summary.failureReasons, exhausted: 'attempts_or_retries' },
    })
    return jsonResponse({
      ok: true,
      call: { seq, call_id: callRow.call_id, role: callRow.role, outcome: storedOutcome, cache_hit: cacheHit },
      closed: true,
      request_id: row.request_id,
      acceptance_result: 'failed',
      billable: false,
      billable_reason: 'acceptance_result:failed',
      customer_price_usd: 0,
      ledger_id: closed.row.ledger_id,
      revision: 1,
      request: { ...closed.customerView, status: 'closed', config_version: row.config_version },
    }, 201)
  }
  return jsonResponse({
    ok: true,
    replayed: false,
    call: { seq, call_id: callRow.call_id, role: callRow.role, outcome: storedOutcome, cache_hit: cacheHit, failure_recorded: callRow.failure_origin !== null },
    request: openRequestView(updatedRequest),
  }, 201)
}

async function handleAccept(request, env, url, auth, authority) {
  const requestId = decodeURIComponent(url.pathname.replace(/\/+$/, '').match(/^\/v1\/requests\/([^/]+)\/accept$/)?.[1] || '')
  const row = await loadScopedRequest(env, requestId, auth.orgId, auth.env)
  if (!row) return fail(404, 'request_not_found', { request_id: requestId })
  if (row.status === 'closed') {
    if (row.acceptance_result === 'accepted') {
      const state = await requestStateView(env, row)
      const ledger = await effectiveLedger(env, row.request_id)
      return jsonResponse({ ok: true, replayed: true, request_id: row.request_id, acceptance_result: 'accepted', billable: ledger?.billable === 1, billable_reason: ledger?.billable_reason ?? null, customer_price_usd: ledger?.customer_price_usd ?? 0, ledger_id: ledger?.ledger_id ?? null, revision: ledger?.revision ?? null, request: state })
    }
    return fail(409, 'request_closed', { request_id: row.request_id, acceptance_result: row.acceptance_result, message: 'The request is already closed with a different result.' })
  }
  const parsed = await readJsonBody(request)
  if (!parsed.ok) return fail(400, 'invalid_json')
  const body = parsed.body
  const errors = []
  let reworkCount = 0
  if (body.rework_count !== undefined && body.rework_count !== null) {
    if (!isInt(body.rework_count) || body.rework_count < 0 || body.rework_count > 100) errors.push('rework_count must be an integer 0..100')
    else reworkCount = body.rework_count
  }
  let extraContainers = 0
  let extraAgentSlots = 0
  for (const [field, target] of [['containers_used', 'containers'], ['agent_slots_peak', 'agent']]) {
    if (body[field] !== undefined && body[field] !== null) {
      if (!isInt(body[field]) || body[field] < 0 || body[field] > 10000) errors.push(`${field} must be an integer 0..10000`)
      else if (target === 'containers') extraContainers = body[field]
      else extraAgentSlots = body[field]
    }
  }
  if (body.note !== undefined && body.note !== null && (typeof body.note !== 'string' || body.note.length > 500)) {
    errors.push('note must be a string <=500 characters')
  }
  if (errors.length > 0) return fail(400, 'validation_failed', { errors })

  const calls = await loadCalls(env, row.request_id)
  const lastCall = calls.length > 0 ? calls[calls.length - 1] : null
  // Successful HTTP with an unaccepted (or failed) result is not success: acceptance needs
  // at least one successful internal completion and the final recorded call must have
  // succeeded (ok or cached). A request whose last attempt failed must be retried, closed
  // failed, or rejected — it cannot be accepted.
  if (!lastCall || (lastCall.outcome !== 'ok' && lastCall.outcome !== 'cached')) {
    return fail(409, 'no_successful_completion', {
      request_id: row.request_id,
      message: 'Cannot accept: the request has no successful final internal call. Retry within the class ceiling, or close it as failed/aborted or reject it.',
      attempts: calls.length,
    })
  }

  const resolved = await loadPinnedConfig(env, row.config_version, { requestClass: row.request_class, orgId: row.org_id })
  if (!resolved) return fail(500, 'config_unavailable', { message: `Pinned config version ${row.config_version} is unavailable.` })
  const containers = Math.max(row.containers_used ?? 0, extraContainers)
  const agentSlots = Math.max(row.agent_slots_peak ?? 0, extraAgentSlots)
  const effectiveRow = { ...row, containers_used: containers, agent_slots_peak: agentSlots }
  // M2: recheck the largest context any recorded call actually used against the FINAL class
  // ceiling at accept. A request that ran above a ceiling under an approved class change and
  // was then changed back to a lower-ceiling class cannot be accepted billable: it is held
  // with a named blocker and zero bill (no per-call class snapshot can make this billable).
  const maxCallContext = calls.reduce((max, call) => Math.max(max, Number.isInteger(call.context_tokens) ? call.context_tokens : Number(call.tokens_in || 0)), 0)
  const breach = evaluateCeilings({ request: effectiveRow, calls, resolved, proposed: { containersUsed: containers, agentSlotsPeak: agentSlots, contextTokens: maxCallContext, isNewCall: false } })
  if (!breach.ok) {
    const held = await holdRequest(env, effectiveRow, calls, breach, { actor: auth.keyId, extraPayload: { phase: 'accept' } })
    return jsonResponse(held.body, held.status)
  }

  let closed
  try {
    closed = await closeRequest(env, effectiveRow, calls, {
      acceptanceResult: 'accepted',
      acceptedBy: auth.keyId,
      seatId: authority.seat.seat_id,
      acceptedAt: nowIso(),
      reworkCount,
      actor: auth.keyId,
      eventType: 'accepted',
      eventPayload: {
        accepted_by_key_id: auth.keyId,
        seat_id: authority.seat.seat_id,
        rework_count: reworkCount,
        note: typeof body.note === 'string' ? body.note.trim().slice(0, 500) || null : null,
      },
    })
  } catch (error) {
    if (/UNIQUE constraint failed: request_ledger|request_ledger_no_replace/.test(String(error?.message || ''))) {
      const raced = await dbFirst(env, 'SELECT * FROM billing_request WHERE request_id=?', row.request_id)
      if (raced && raced.acceptance_result === 'accepted') {
        const ledger = await effectiveLedger(env, row.request_id)
        return jsonResponse({ ok: true, replayed: true, request_id: row.request_id, acceptance_result: 'accepted', billable: ledger?.billable === 1, ledger_id: ledger?.ledger_id ?? null, revision: ledger?.revision ?? null, request: await requestStateView(env, raced) })
      }
      return fail(409, 'request_closed', { request_id: row.request_id })
    }
    throw error
  }
  return jsonResponse({
    ok: true,
    replayed: false,
    request_id: row.request_id,
    acceptance_result: 'accepted',
    billable: closed.row.billable === 1,
    billable_reason: closed.row.billable_reason,
    customer_price_usd: closed.row.customer_price_usd,
    quoted_price_usd: closed.row.quoted_price_usd,
    equivalent_list_price_usd: closed.customerView.equivalent_list_price_usd,
    ledger_id: closed.row.ledger_id,
    revision: 1,
    request: { ...closed.customerView, status: 'closed', config_version: row.config_version },
  })
}

async function handleReject(request, env, url, auth, authority) {
  const requestId = decodeURIComponent(url.pathname.replace(/\/+$/, '').match(/^\/v1\/requests\/([^/]+)\/reject$/)?.[1] || '')
  const row = await loadScopedRequest(env, requestId, auth.orgId, auth.env)
  if (!row) return fail(404, 'request_not_found', { request_id: requestId })
  if (row.status === 'closed') {
    if (row.acceptance_result === 'rejected') {
      const ledger = await effectiveLedger(env, row.request_id)
      return jsonResponse({ ok: true, replayed: true, request_id: row.request_id, acceptance_result: 'rejected', billable: false, billable_reason: 'acceptance_result:rejected', customer_price_usd: 0, ledger_id: ledger?.ledger_id ?? null, revision: ledger?.revision ?? null, request: await requestStateView(env, row) })
    }
    return fail(409, 'request_closed', { request_id: row.request_id, acceptance_result: row.acceptance_result, message: 'The request is already closed with a different result.' })
  }
  const parsed = await readJsonBody(request)
  if (!parsed.ok) return fail(400, 'invalid_json')
  const reason = typeof parsed.body.reason === 'string' ? parsed.body.reason.trim() : ''
  if (!reason || reason.length > 1000) {
    return fail(400, 'reason_required', { errors: ['reason is required when rejecting a request (<=1000 characters); every non-success carries a reason and disposition'] })
  }
  const calls = await loadCalls(env, row.request_id)
  const resolved = await loadPinnedConfig(env, row.config_version, { requestClass: row.request_class, orgId: row.org_id })
  if (!resolved) return fail(500, 'config_unavailable')
  const closed = await closeRequest(env, row, calls, {
    acceptanceResult: 'rejected',
    acceptedBy: auth.keyId,
    seatId: authority.seat.seat_id,
    acceptedAt: nowIso(),
    reason,
    actor: auth.keyId,
    eventType: 'rejected',
    eventPayload: { rejected_by_key_id: auth.keyId, seat_id: authority.seat.seat_id, reason },
  })
  return jsonResponse({
    ok: true,
    replayed: false,
    request_id: row.request_id,
    acceptance_result: 'rejected',
    billable: false,
    billable_reason: 'acceptance_result:rejected',
    customer_price_usd: 0,
    quoted_price_usd: closed.row.quoted_price_usd,
    ledger_id: closed.row.ledger_id,
    revision: 1,
    request: { ...closed.customerView, status: 'closed', config_version: row.config_version },
  })
}

async function handleClose(request, env, url, auth) {
  const requestId = decodeURIComponent(url.pathname.replace(/\/+$/, '').match(/^\/v1\/requests\/([^/]+)\/close$/)?.[1] || '')
  const row = await loadScopedRequest(env, requestId, auth.orgId, auth.env)
  if (!row) return fail(404, 'request_not_found', { request_id: requestId })
  const parsed = await readJsonBody(request)
  if (!parsed.ok) return fail(400, 'invalid_json')
  const result = parsed.body.result
  if (result !== 'failed' && result !== 'aborted') {
    return fail(400, 'validation_failed', { errors: ['result must be "failed" or "aborted" (accept/reject are authority decisions)'] })
  }
  const reason = typeof parsed.body.reason === 'string' ? parsed.body.reason.trim() : ''
  if (!reason || reason.length > 1000) {
    return fail(400, 'reason_required', { errors: ['reason is required when closing a request as failed or aborted (<=1000 characters)'] })
  }
  if (row.status === 'closed') {
    if (row.acceptance_result === result) {
      const ledger = await effectiveLedger(env, row.request_id)
      return jsonResponse({ ok: true, replayed: true, request_id: row.request_id, acceptance_result: result, billable: false, customer_price_usd: 0, ledger_id: ledger?.ledger_id ?? null, revision: ledger?.revision ?? null, request: await requestStateView(env, row) })
    }
    return fail(409, 'request_closed', { request_id: row.request_id, acceptance_result: row.acceptance_result, message: 'The request is already closed with a different result.' })
  }
  const calls = await loadCalls(env, row.request_id)
  const closed = await closeRequest(env, row, calls, {
    acceptanceResult: result,
    reason,
    actor: auth.keyId,
    eventType: result,
    eventPayload: { reason, closed_by_key_id: auth.keyId },
  })
  return jsonResponse({
    ok: true,
    replayed: false,
    request_id: row.request_id,
    acceptance_result: result,
    billable: false,
    billable_reason: `acceptance_result:${result}`,
    customer_price_usd: 0,
    quoted_price_usd: closed.row.quoted_price_usd,
    ledger_id: closed.row.ledger_id,
    revision: 1,
    request: { ...closed.customerView, status: 'closed', config_version: row.config_version },
  })
}

async function handleClassChange(request, env, url, auth, authority) {
  const requestId = decodeURIComponent(url.pathname.replace(/\/+$/, '').match(/^\/v1\/requests\/([^/]+)\/class-change$/)?.[1] || '')
  const row = await loadScopedRequest(env, requestId, auth.orgId, auth.env)
  if (!row) return fail(404, 'request_not_found', { request_id: requestId })
  if (row.status !== 'open') return fail(409, 'request_closed', { request_id: row.request_id, acceptance_result: row.acceptance_result, message: 'A closed request cannot change class.' })
  const parsed = await readJsonBody(request)
  if (!parsed.ok) return fail(400, 'invalid_json')
  const targetClass = parsed.body.request_class
  const reason = typeof parsed.body.reason === 'string' ? parsed.body.reason.trim() : ''
  if (typeof targetClass !== 'string' || !/^[a-z][a-z0-9_-]{1,31}$/.test(targetClass)) {
    return fail(400, 'validation_failed', { errors: ['request_class must match [a-z][a-z0-9_-]{1,31}'] })
  }
  if (!reason || reason.length > 500) return fail(400, 'reason_required', { errors: ['reason is required for an approved class change (<=500 characters)'] })
  const classRow = await dbFirst(env, 'SELECT * FROM request_class WHERE id=? AND active=1 ORDER BY version DESC LIMIT 1', targetClass)
  if (!classRow) return fail(400, 'unknown_request_class', { errors: [`unknown request_class: ${targetClass}`] })
  if (classRow.id === row.request_class && classRow.version === row.request_class_version) {
    return fail(400, 'class_change_noop', { errors: ['request is already in that class version'] })
  }
  // Re-resolve the new class's price and ceilings against the SAME pinned config version.
  const resolved = await loadPinnedConfig(env, row.config_version, { requestClass: targetClass, orgId: row.org_id })
  if (!resolved) return fail(500, 'config_unavailable')
  const newPrice = roundUsd(resolved.price_usd)
  const newContextCeiling = resolved.ceilings.contextCeiling
  const at = nowIso()
  const seq = await nextEventSeq(env, row.request_id)
  const updated = {
    ...row,
    request_class: classRow.id,
    request_class_version: classRow.version,
    class_change_approved: 1,
    class_change_reason: reason,
    quoted_price_usd: newPrice,
    context_ceiling: newContextCeiling,
  }
  await dbBatch(env, [
    env.FINDINGS_DB.prepare(
      `UPDATE billing_request SET request_class=?, request_class_version=?, class_change_approved=1, class_change_reason=?, quoted_price_usd=?, context_ceiling=?
       WHERE request_id=? AND status='open'`,
    ).bind(classRow.id, classRow.version, reason, newPrice, newContextCeiling, row.request_id),
    eventStatement(env, {
      requestId: row.request_id,
      seq,
      eventType: 'class_change_approved',
      payload: {
        from_class: row.request_class,
        from_class_version: row.request_class_version,
        to_class: classRow.id,
        to_class_version: classRow.version,
        from_quoted_price_usd: roundUsd(row.quoted_price_usd),
        to_quoted_price_usd: newPrice,
        from_context_ceiling: row.context_ceiling,
        to_context_ceiling: newContextCeiling,
        reason,
        approved_by_key_id: auth.keyId,
        seat_id: authority.seat.seat_id,
      },
      actor: auth.keyId,
      at,
    }),
  ])
  return jsonResponse({
    ok: true,
    request_id: row.request_id,
    class_change_approved: true,
    from_class: row.request_class,
    to_class: classRow.id,
    to_class_version: classRow.version,
    quoted_price_usd: newPrice,
    context_ceiling: newContextCeiling,
    request: openRequestView(updated),
  })
}

function parseUsageFilters(url) {
  return {
    request_class: url.searchParams.get('request_class'),
    acceptance_result: url.searchParams.get('acceptance_result'),
    request_id: url.searchParams.get('request_id'),
    billable: url.searchParams.get('billable'),
    from: url.searchParams.get('from'),
    to: url.searchParams.get('to'),
  }
}

async function loadCustomerLedgerRows(env, orgId, envName, url) {
  const filters = parseUsageFilters(url)
  // Tenant usage is scoped to the key's org AND env: a test key never sees live rows (M1).
  const where = ['org_id=?', 'env=?']
  const params = [orgId, envName]
  if (filters.request_class) { where.push('request_class=?'); params.push(filters.request_class) }
  if (filters.acceptance_result) { where.push('acceptance_result=?'); params.push(filters.acceptance_result) }
  if (filters.request_id) { where.push('request_id=?'); params.push(filters.request_id) }
  if (filters.billable === 'true' || filters.billable === '1') { where.push('billable=?'); params.push(1) }
  else if (filters.billable === 'false' || filters.billable === '0') { where.push('billable=?'); params.push(0) }
  if (filters.from) { where.push('closed_at >= ?'); params.push(filters.from) }
  if (filters.to) { where.push('closed_at <= ?'); params.push(filters.to) }
  return dbAll(env, `SELECT * FROM request_ledger_effective WHERE ${where.join(' AND ')} ORDER BY closed_at ASC, request_id ASC`, ...params)
}

async function handleUsageView(env, url, auth) {
  const rows = await loadCustomerLedgerRows(env, auth.orgId, auth.env, url)
  return buildCustomerUsageView({ orgId: auth.orgId, ledgerRows: rows, generatedAt: new Date().toISOString() })
}

async function handleUsageExport(request, env, url, auth, format) {
  const rows = await loadCustomerLedgerRows(env, auth.orgId, auth.env, url)
  const view = buildCustomerUsageView({ orgId: auth.orgId, ledgerRows: rows, generatedAt: new Date().toISOString() })
  if (format === 'csv') {
    const csv = customerExportCsv(view)
    return new Response(csv, {
      status: 200,
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': 'attachment; filename="usage-costs.csv"',
        'cache-control': 'no-store',
      },
    })
  }
  return jsonResponse({ ...view, export: { format: 'json', schema: 'customer_usage_export@1', exported_at: view.generated_at } })
}

async function handleTenantListRequests(env, auth) {
  const rows = await dbAll(env, 'SELECT * FROM billing_request WHERE org_id=? AND env=? ORDER BY created_at ASC, request_id ASC', auth.orgId, auth.env)
  const requests = []
  for (const row of rows) requests.push(await requestStateView(env, row))
  return jsonResponse({ ok: true, count: requests.length, requests })
}

async function handleTenantRequestGet(env, auth, requestId) {
  const row = await loadScopedRequest(env, requestId, auth.orgId, auth.env)
  if (!row) return fail(404, 'request_not_found', { request_id: requestId })
  return jsonResponse({ ok: true, request: await requestStateView(env, row) })
}

async function handleTenantApi(request, env, url, auth) {
  const path = url.pathname.replace(/\/+$/, '') || '/'
  const method = request.method

  if (path === '/v1/requests') {
    if (method === 'POST') {
      const scopeError = scopeCheck(auth, 'requests:create')
      if (scopeError) return scopeError
      return handleCreateRequest(request, env, url, auth)
    }
    if (method === 'GET') {
      const scopeError = scopeCheck(auth, 'requests:read')
      if (scopeError) return scopeError
      return handleTenantListRequests(env, auth)
    }
    return fail(405, 'method_not_allowed', { allow: 'GET, POST' })
  }
  if (path === '/v1/usage') {
    if (method !== 'GET') return fail(405, 'method_not_allowed', { allow: 'GET' })
    const scopeError = scopeCheck(auth, 'usage:read')
    if (scopeError) return scopeError
    return jsonResponse(await handleUsageView(env, url, auth))
  }
  if (path === '/v1/usage/export.csv' || path === '/v1/usage/export.json') {
    if (method !== 'GET') return fail(405, 'method_not_allowed', { allow: 'GET' })
    const scopeError = scopeCheck(auth, 'usage:read')
    if (scopeError) return scopeError
    return handleUsageExport(request, env, url, auth, path.endsWith('.csv') ? 'csv' : 'json')
  }

  const requestMatch = path.match(/^\/v1\/requests\/([^/]+)(?:\/([^/]+))?$/)
  if (requestMatch) {
    const requestId = decodeURIComponent(requestMatch[1])
    const action = requestMatch[2] || null
    if (action === null) {
      if (method !== 'GET') {
        return fail(405, 'method_not_allowed', { allow: 'GET', message: 'Request state is read-only here; the request ledger is append-only and has no UPDATE/DELETE path.' })
      }
      if (!auth.scopes.includes('requests:read') && !auth.scopes.includes('usage:read')) {
        return fail(403, 'insufficient_scope', { required_scope: 'requests:read' })
      }
      return handleTenantRequestGet(env, auth, requestId)
    }
    if (action === 'accept') {
      if (method !== 'POST') return fail(405, 'method_not_allowed', { allow: 'POST' })
      const scopeError = scopeCheck(auth, 'requests:accept')
      if (scopeError) return scopeError
      const authority = await authorityCheck(env, auth)
      if (!authority.ok) return authority.response
      return handleAccept(request, env, url, auth, authority)
    }
    if (action === 'reject') {
      if (method !== 'POST') return fail(405, 'method_not_allowed', { allow: 'POST' })
      const scopeError = scopeCheck(auth, 'requests:reject')
      if (scopeError) return scopeError
      const authority = await authorityCheck(env, auth)
      if (!authority.ok) return authority.response
      return handleReject(request, env, url, auth, authority)
    }
    if (action === 'close') {
      if (method !== 'POST') return fail(405, 'method_not_allowed', { allow: 'POST' })
      const scopeError = scopeCheck(auth, 'requests:report')
      if (scopeError) return scopeError
      return handleClose(request, env, url, auth)
    }
    if (action === 'call-plan') {
      if (method !== 'POST') return fail(405, 'method_not_allowed', { allow: 'POST' })
      const scopeError = scopeCheck(auth, 'requests:report')
      if (scopeError) return scopeError
      return handleRequestCallPlan(request, env, url, auth)
    }
    if (action === 'calls') {
      if (method !== 'POST') return fail(405, 'method_not_allowed', { allow: 'POST' })
      const scopeError = scopeCheck(auth, 'requests:report')
      if (scopeError) return scopeError
      return handleRequestCall(request, env, url, auth)
    }
    if (action === 'class-change') {
      if (method !== 'POST') return fail(405, 'method_not_allowed', { allow: 'POST' })
      const scopeError = scopeCheck(auth, 'requests:accept')
      if (scopeError) return scopeError
      const authority = await authorityCheck(env, auth)
      if (!authority.ok) return authority.response
      return handleClassChange(request, env, url, auth, authority)
    }
    return fail(404, 'not_found', { path })
  }
  return fail(404, 'not_found', { path })
}

// ---------------------------------------------------------------------------
// Entry point mounted by src/index.mjs before the /api/* guard
// ---------------------------------------------------------------------------

export async function billingApi(request, env, url) {
  const path = url.pathname.replace(/\/+$/, '') || '/'
  try {
    // Pre-determined deployment subdomains: `admin.glaudegode.com/` serves the admin page and
    // `billing.glaudegode.com/` serves the customer page (same HTML as /admin and /billing).
    // Admin Access is external (Cloudflare Access in front of the admin host); tenant auth is
    // unchanged. /admin, /billing, /admin/api/* and /v1/* keep working on every host.
    const host = (url.hostname || '').toLowerCase()
    if (path === '/' && host === ADMIN_HOST) return serveAdminPage(request)
    if (path === '/' && host === BILLING_HOST) return serveBillingPage(request)
    if (path === '/admin') return serveAdminPage(request)
    if (path.startsWith('/admin/')) return handleAdminApi(request, env, url)
    if (path === '/billing') return serveBillingPage(request)
    if (path.startsWith('/v1/')) {
      if (!env.FINDINGS_DB) return fail(503, 'billing_unavailable', { message: 'FINDINGS_DB binding is not configured.' })
      const auth = await authenticateTenant(request, env)
      if (!auth.ok) return auth.response
      return handleTenantApi(request, env, url, auth)
    }
    return fail(404, 'not_found', { path })
  } catch (error) {
    return fail(500, 'internal_error', { message: String(error?.message ?? error) })
  }
}

// ---------------------------------------------------------------------------
// Credential references — metadata only, sourced from Cloudflare Secrets Store
// ---------------------------------------------------------------------------

/** The Cloudflare Secrets Store that holds provider/Host credentials (source of truth). */
const CREDENTIAL_STORE = {
  name: 'glaude-gode',
  id: '069bb93326014bbfb1de15fefd410972',
  note: 'Cloudflare Secrets Store is the source of truth for provider and Host connection credentials. Their values live only in Secrets Store and are never stored in D1 or this Worker. These rows are metadata references registered in D1; the Worker never calls the Secrets Store API (no account token in the Worker).',
}

function credentialReferenceRow(row) {
  return { ...row, scopes: safeJsonArray(row.scopes), metadata_only: true }
}

async function handleAdminCredentialReferences(request, env, actor) {
  if (request.method === 'GET') {
    const rows = await dbAll(env, 'SELECT * FROM credential_reference ORDER BY provider ASC, reference_id ASC')
    return jsonResponse({ ok: true, count: rows.length, references: rows.map(credentialReferenceRow), store: CREDENTIAL_STORE })
  }
  const parsed = await readJsonBody(request)
  if (!parsed.ok) return fail(400, 'invalid_json')
  const body = parsed.body
  const allowed = ['reference_id', 'provider', 'account', 'secret_name', 'store_name', 'store_id', 'scopes', 'status', 'last_used_at', 'flow', 'expires_at', 'remote', 'notes', 'reason']
  for (const key of Object.keys(body)) {
    if (['value', 'secret', 'secret_value', 'token', 'credential', 'password', 'key', 'secret_data'].includes(key)) {
      return fail(400, 'secret_values_not_accepted', {
        errors: [`${key} is not accepted: this registry stores metadata references only. Credential values live in Cloudflare Secrets Store and are never written to D1.`],
      })
    }
    if (!allowed.includes(key)) return fail(400, 'validation_failed', { errors: [`${key} is not an accepted credential-reference field`] })
  }
  const errors = []
  const provider = typeof body.provider === 'string' ? body.provider.trim() : ''
  if (!provider || provider.length > 80) errors.push('provider is required (<=80 characters)')
  const secretName = typeof body.secret_name === 'string' ? body.secret_name.trim() : ''
  if (!secretName || secretName.length > 160) errors.push('secret_name is required (<=160 characters)')
  const storeId = typeof body.store_id === 'string' ? body.store_id.trim() : ''
  if (!/^[a-f0-9]{32}$/.test(storeId)) errors.push('store_id must be a 32-hex Cloudflare Secrets Store id')
  const scopes = []
  if (!Array.isArray(body.scopes) || body.scopes.length === 0) errors.push('scopes must be a non-empty array (e.g. ["workers"] or ["workers","ai_gateway"])')
  else {
    for (const scope of body.scopes) {
      if (typeof scope !== 'string' || !/^[a-z][a-z0-9_]{1,31}$/.test(scope)) errors.push(`invalid scope: ${String(scope)}`)
      else if (!scopes.includes(scope)) scopes.push(scope)
    }
  }
  const status = body.status === undefined || body.status === null ? 'active' : body.status
  if (!['active', 'planned', 'scope_gap', 'disabled'].includes(status)) errors.push('status must be one of: active, planned, scope_gap, disabled')
  let referenceId = body.reference_id
  if (referenceId === undefined || referenceId === null || referenceId === '') referenceId = `ref_${randomHex(5)}`
  if (typeof referenceId !== 'string' || !/^[a-z][a-z0-9_]{2,47}$/.test(referenceId)) errors.push('reference_id must match [a-z][a-z0-9_]{2,47}')
  for (const field of ['account', 'store_name', 'flow', 'remote', 'notes']) {
    if (body[field] !== undefined && body[field] !== null && (typeof body[field] !== 'string' || body[field].length > 300)) errors.push(`${field} must be a string <=300 characters`)
  }
  for (const field of ['last_used_at', 'expires_at']) {
    if (body[field] !== undefined && body[field] !== null && body[field] !== '' && !isIsoTimestamp(body[field])) errors.push(`${field} must be an ISO-8601 timestamp`)
  }
  if (errors.length > 0) return fail(400, 'validation_failed', { errors })
  const storeName = typeof body.store_name === 'string' && body.store_name.trim()
    ? body.store_name.trim()
    : (storeId === CREDENTIAL_STORE.id ? CREDENTIAL_STORE.name : null)
  const at = nowIso()
  const auditId = newId('aud')
  const existing = await dbFirst(env, 'SELECT * FROM credential_reference WHERE reference_id=?', referenceId)
  const createdAt = existing ? existing.created_at : at
  const row = {
    reference_id: referenceId,
    provider,
    account: typeof body.account === 'string' && body.account.trim() ? body.account.trim() : null,
    secret_name: secretName,
    store_name: storeName,
    store_id: storeId,
    scopes: JSON.stringify(scopes),
    status,
    last_used_at: body.last_used_at ? new Date(Date.parse(body.last_used_at)).toISOString() : null,
    flow: typeof body.flow === 'string' && body.flow.trim() ? body.flow.trim() : null,
    expires_at: body.expires_at ? new Date(Date.parse(body.expires_at)).toISOString() : null,
    remote: typeof body.remote === 'string' && body.remote.trim() ? body.remote.trim() : null,
    notes: typeof body.notes === 'string' && body.notes.trim() ? body.notes.trim().slice(0, 300) : null,
    created_at: createdAt,
    updated_at: at,
  }
  // Metadata-only insert/update. The SQL has no column for a credential value, and the audit
  // detail records only reference fields — never a secret. An explicit UPDATE/INSERT (not
  // INSERT OR REPLACE / ON CONFLICT) keeps the no-replace guard and audit trail intact.
  const referenceStatement = existing
    ? env.FINDINGS_DB.prepare(
      `UPDATE credential_reference SET provider=?, account=?, secret_name=?, store_name=?, store_id=?, scopes=?, status=?, last_used_at=?, flow=?, expires_at=?, remote=?, notes=?, updated_at=? WHERE reference_id=?`,
    ).bind(provider, row.account, secretName, storeName, storeId, row.scopes, status, row.last_used_at, row.flow, row.expires_at, row.remote, row.notes, at, referenceId)
    : env.FINDINGS_DB.prepare(
      `INSERT INTO credential_reference (reference_id, provider, account, secret_name, store_name, store_id, scopes, status, last_used_at, flow, expires_at, remote, notes, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(referenceId, provider, row.account, secretName, storeName, storeId, row.scopes, status, row.last_used_at, row.flow, row.expires_at, row.remote, row.notes, createdAt, at)
  const statements = [
    referenceStatement,
    auditStatement(env, {
      auditId,
      actor,
      action: 'credential_reference.register',
      targetType: 'credential_reference',
      targetId: referenceId,
      reason: typeof body.reason === 'string' ? body.reason.slice(0, 500) : null,
      detail: { provider, account: row.account, secret_name: secretName, store_name: storeName, store_id: storeId, scopes, status, flow: row.flow, remote: row.remote, metadata_only: true, source_of_truth: 'cloudflare_secrets_store' },
      at,
    }),
  ]
  await dbBatch(env, statements)
  return jsonResponse({ ok: true, audit_id: auditId, reference: credentialReferenceRow(row), store: CREDENTIAL_STORE }, existing ? 200 : 201)
}

/** Exposed for tests: the HTTP surface of the control plane. */
export const BILLING_ROUTES = {
  hosts: { admin: ADMIN_HOST, billing: BILLING_HOST, root_path: '/' },
  admin_pages: ['GET /admin'],
  admin_api: [
    'GET /admin/api/config',
    'POST /admin/api/config',
    'GET /admin/api/config/audit',
    'GET /admin/api/orgs',
    'POST /admin/api/orgs',
    'GET /admin/api/seats',
    'POST /admin/api/seats',
    'GET /admin/api/request-classes',
    'POST /admin/api/request-classes',
    'GET /admin/api/keys',
    'POST /admin/api/keys',
    'POST /admin/api/keys/:keyId/revoke',
    'GET /admin/api/ledger',
    'GET /admin/api/ledger/:requestId',
    'GET /admin/api/ledger/export.csv',
    'GET /admin/api/ledger/export.json',
    'POST /admin/api/ledger/:requestId/reconcile',
    'GET /admin/api/routing',
    'GET /admin/api/audit',
    'GET /admin/api/credential-references',
    'POST /admin/api/credential-references',
    'GET /admin/api/egress-dispositions',
    'POST /admin/api/egress-dispositions',
  ],
  tenant: [
    'GET /billing',
    'POST /v1/requests',
    'GET /v1/requests',
    'GET /v1/requests/:requestId',
    'POST /v1/requests/:requestId/call-plan',
    'POST /v1/requests/:requestId/calls',
    'POST /v1/requests/:requestId/accept',
    'POST /v1/requests/:requestId/reject',
    'POST /v1/requests/:requestId/close',
    'POST /v1/requests/:requestId/class-change',
    'GET /v1/usage',
    'GET /v1/usage/export.csv',
    'GET /v1/usage/export.json',
  ],
}

export const BILLING_CONFIG_REGISTRY = CONFIG_REGISTRY
export const BILLING_MODEL_IDS = MODEL_IDS
export const BILLING_DEFAULT_ORG_ID = DEFAULT_ORG_ID
