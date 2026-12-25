/**
 * Billing control plane tests — migrations 0045/0047/0052, derivation, admin + tenant
 * surfaces, auth boundaries, exports, reconciliation, AI Gateway transport rules and
 * egress dispositions. Covers acceptance criteria 1-9 from G-240/T-815 plus the E items.
 *
 * Uses the same node:sqlite + minimal D1 shim pattern as pm-usage.test.mjs.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

import worker from '../src/index.mjs'
import {
  CONFIG_REGISTRY,
  ROLES,
  MOE_MODEL,
  MODEL_IDS,
  DEFAULT_ORG_ID,
  DEFAULT_REQUEST_CLASS,
  seedDefaultRows,
  validateConfigValue,
  validateStorageScope,
  resolveEffectiveConfig,
  getConfigDef,
} from '../src/billing-config.mjs'
import {
  deriveBillable,
  deriveFirstPass,
  deriveCompletionSource,
  computeCallCosts,
  aggregateCosts,
  cacheKeyFor,
  buildGatewayCallPlan,
  validateDeclaredPredicate,
  customerRequestView,
  buildCustomerUsageView,
  toCsv,
  parseCsv,
  roundUsd,
  neutralizeCsvFormula,
  CUSTOMER_EXPORT_COLUMNS,
  EQUIVALENT_LIST_PRICE_NOTE,
} from '../src/billing-derive.mjs'
import { BILLING_PAGE_HTML, ADMIN_PAGE_HTML } from '../src/billing-pages.mjs'
import { resolveSecret, resolveAdminToken, resolveHostTokens } from '../src/billing-secrets.mjs'

const MIG = new URL('../migrations/', import.meta.url)
const BILLING_SQL = [
  readFileSync(new URL('0045_model_price.sql', MIG), 'utf8'),
  readFileSync(new URL('0047_model_price_rates.sql', MIG), 'utf8'),
  readFileSync(new URL('0052_billing_control_plane.sql', MIG), 'utf8'),
]
const ADMIN_TOKEN = 'admin-secret-1'
const FINDINGS_TOKEN = 'findings-secret-1'
const HOST_TOKEN = 'host-secret-1'
const ORG = 'org_default'
const SEAT = 'seat_default'
const ALL_SCOPES = ['requests:create', 'requests:report', 'requests:read', 'requests:accept', 'requests:reject', 'usage:read']
const PREDICATE = {
  text: 'The brief is delivered with a summary and evidence section and at least two citations.',
  spec: {
    criteria: [
      { type: 'sections_present', sections: ['summary', 'evidence'] },
      { type: 'min_citations', count: 2 },
    ],
  },
  version: 1,
}
const sha = (value) => createHash('sha256').update(value).digest('hex')
const PROMPT_HASH = sha('prompt: deliver the research brief')
const PROMPT_HASH_2 = sha('prompt: second internal call')
const MODEL_V4 = 'deepseek-account/deepseek-v4-pro'

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

function openDb(migrations = BILLING_SQL) {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  for (const sql of migrations) db.exec(sql)
  return db
}

function makeD1(db) {
  function statement(sql, params = []) {
    return {
      bind(...next) { return statement(sql, next) },
      async all() { return { results: db.prepare(sql).all(...params) } },
      async first() { return db.prepare(sql).get(...params) ?? null },
      async run() {
        const result = db.prepare(sql).run(...params)
        return { meta: { changes: Number(result.changes ?? 0) } }
      },
    }
  }
  return {
    prepare(sql) { return statement(sql) },
    async batch(statements) {
      db.exec('BEGIN')
      try {
        for (const item of statements) await item.run()
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      return []
    },
  }
}

function makeEnv({ db = openDb(), ...overrides } = {}) {
  return { FINDINGS_TOKEN, HOST_TOKEN, ADMIN_TOKEN, FINDINGS_DB: makeD1(db), ...overrides }
}

function call(env, path, { method = 'GET', body, bearer, headers = {} } = {}) {
  const h = { ...headers }
  if (bearer) h.authorization = `Bearer ${bearer}`
  if (body !== undefined) h['content-type'] = 'application/json'
  const target = path.startsWith('http') ? path : `https://worker.test${path}`
  return worker.fetch(
    new Request(target, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }),
    env,
  )
}

async function jsonOf(res) {
  const text = await res.text()
  try {
    return { status: res.status, body: JSON.parse(text), text }
  } catch {
    return { status: res.status, body: null, text }
  }
}

function adminReq(env, path, { method = 'GET', body, actor, headers = {} } = {}) {
  const h = { ...headers }
  if (env.ADMIN_TOKEN) h.authorization = `Bearer ${env.ADMIN_TOKEN}`
  else if (h.authorization === undefined) h.authorization = 'Bearer unset'
  if (actor) h['x-actor'] = actor
  return call(env, path, { method, body, headers: h })
}

function tenantReq(env, key, path, { method = 'GET', body, headers = {} } = {}) {
  return call(env, path, { method, body, bearer: key, headers })
}

function hostReq(env, path, { method = 'POST', body } = {}) {
  return call(env, path, {
    method,
    body,
    bearer: env.FINDINGS_TOKEN,
    headers: { 'x-host-token': env.HOST_TOKEN },
  })
}

let idemCounter = 0
function nextIdem(prefix = 'idem') {
  idemCounter += 1
  return `${prefix}-${idemCounter}`
}
let hashCounter = 0
function nextPrompt(label = 'prompt') {
  hashCounter += 1
  return sha(`${label}:${hashCounter}`)
}

async function issueKey(env, opts = {}) {
  const isAuthority = opts.is_acceptance_authority ?? true
  const body = {
    org_id: opts.org_id ?? ORG,
    env: opts.env ?? 'live',
    scopes: opts.scopes ?? ALL_SCOPES,
    is_acceptance_authority: isAuthority,
    label: opts.label,
    expires_at: opts.expires_at,
    reason: opts.reason,
  }
  if (isAuthority) {
    if (opts.seat_id !== undefined) body.seat_id = opts.seat_id
    else if ((opts.org_id ?? ORG) === ORG) body.seat_id = SEAT
    else body.seat_holder = opts.seat_holder ?? 'owner'
  }
  const res = await adminReq(env, '/admin/api/keys', { method: 'POST', body, actor: opts.actor })
  const parsed = await jsonOf(res)
  assert.equal(parsed.status, 201, `issueKey failed: ${parsed.text}`)
  return parsed.body
}

function createReq(env, key, opts = {}) {
  const body = {
    stage: opts.stage ?? 'research',
    declared_predicate: opts.declared_predicate ?? PREDICATE,
  }
  if (opts.request_class !== undefined) body.request_class = opts.request_class
  if (opts.containers_used !== undefined) body.containers_used = opts.containers_used
  if (opts.agent_slots_peak !== undefined) body.agent_slots_peak = opts.agent_slots_peak
  const headers = { 'idempotency-key': opts.idempotency_key ?? nextIdem() }
  if (opts.omitPredicate) delete body.declared_predicate
  if (opts.rawBody) return tenantReq(env, key, '/v1/requests', { method: 'POST', body: opts.rawBody, headers })
  return tenantReq(env, key, '/v1/requests', { method: 'POST', body, headers })
}

async function createReqOk(env, key, opts = {}) {
  const parsed = await jsonOf(await createReq(env, key, opts))
  assert.equal(parsed.status, 201, `createReq failed: ${parsed.text}`)
  assert.equal(parsed.body.ok, true)
  return parsed.body
}

function callPlanReq(env, key, requestId, opts = {}) {
  const body = { role: opts.role ?? 'builder', prompt_hash: opts.prompt_hash ?? PROMPT_HASH }
  if (opts.context_tokens !== undefined) body.context_tokens = opts.context_tokens
  if (opts.containers_used !== undefined) body.containers_used = opts.containers_used
  if (opts.agent_slots_peak !== undefined) body.agent_slots_peak = opts.agent_slots_peak
  if (opts.extra) Object.assign(body, opts.extra)
  return tenantReq(env, key, `/v1/requests/${requestId}/call-plan`, { method: 'POST', body })
}

function callReportReq(env, key, requestId, overrides = {}) {
  const body = {
    role: 'builder',
    prompt_hash: PROMPT_HASH,
    tokens_in: 1_000_000,
    tokens_out: 1_000_000,
    resolved_model: MODEL_V4,
    outcome: 'ok',
    gateway_log_id: 'gw-log-1',
    latency_ms: 120,
    cost_estimate_usd: 4.8,
    ...overrides,
  }
  return tenantReq(env, key, `/v1/requests/${requestId}/calls`, { method: 'POST', body })
}

function acceptReq(env, key, requestId, body = {}) {
  return tenantReq(env, key, `/v1/requests/${requestId}/accept`, { method: 'POST', body })
}

function rejectReq(env, key, requestId, body = {}) {
  return tenantReq(env, key, `/v1/requests/${requestId}/reject`, { method: 'POST', body })
}

async function adminLedger(env, query = '') {
  const parsed = await jsonOf(await adminReq(env, `/admin/api/ledger${query}`))
  assert.equal(parsed.status, 200, `adminLedger failed: ${parsed.text}`)
  return parsed.body
}

/** One accepted billable request on the default org, for use as a fixture. */
async function seedAcceptedRequest(env, key, opts = {}) {
  const created = await createReqOk(env, key, opts)
  const rid = created.request.request_id
  const report = await jsonOf(await callReportReq(env, key, rid, opts.call || {}))
  assert.equal(report.status, 201, `call report failed: ${report.text}`)
  const accepted = await jsonOf(await acceptReq(env, key, rid, opts.accept || {}))
  assert.equal(accepted.status, 200, `accept failed: ${accepted.text}`)
  return { rid, created, accepted: accepted.body }
}

// ---------------------------------------------------------------------------
// 1. Pure derivation: billable, first pass, completion source, costs, predicate
// ---------------------------------------------------------------------------

test('deriveBillable implements the one billable rule and names the failing clause', () => {
  const base = {
    acceptanceResult: 'accepted',
    predicateRecordedAt: '2026-12-25T08:00:00.000Z',
    firstCallAt: '2026-12-25T08:00:01.000Z',
    predicateSpecValid: true,
    ceilingExceeded: false,
    classChangeApproved: false,
    completionSource: 'first_attempt',
  }
  assert.deepEqual(deriveBillable(base), { billable: true, reason: 'accepted_predicate_recorded_ceiling_respected' })
  for (const result of ['rejected', 'failed', 'aborted', 'held']) {
    assert.deepEqual(deriveBillable({ ...base, acceptanceResult: result }), { billable: false, reason: `acceptance_result:${result}` })
  }
  // Our own retry succeeding after a failure we caused is never billable.
  assert.deepEqual(deriveBillable({ ...base, completionSource: 'our_retry' }), { billable: false, reason: 'completion_source:our_retry' })
  // A retry after a provider-side failure, an explicit cache-hit acceptance, and first-attempt
  // completion can all be billable when accepted.
  for (const source of ['first_attempt', 'provider_retry', 'cache_hit']) {
    assert.equal(deriveBillable({ ...base, completionSource: source }).billable, true)
  }
  // Predicate recorded after the first internal call -> not billable.
  assert.deepEqual(
    deriveBillable({ ...base, predicateRecordedAt: '2026-12-25T08:00:02.000Z' }),
    { billable: false, reason: 'predicate_recorded_after_first_call' },
  )
  assert.deepEqual(deriveBillable({ ...base, predicateSpecValid: false }), { billable: false, reason: 'predicate_spec_invalid' })
  assert.deepEqual(deriveBillable({ ...base, predicateRecordedAt: null }), { billable: false, reason: 'predicate_spec_invalid' })
  // Ceiling exceeded without an approved logged class change -> not billable; approved -> allowed.
  assert.deepEqual(deriveBillable({ ...base, ceilingExceeded: true }), { billable: false, reason: 'class_ceiling_exceeded_without_approved_change' })
  assert.equal(deriveBillable({ ...base, ceilingExceeded: true, classChangeApproved: true }).billable, true)
  // No internal calls: predicate at creation precedes a call that never happened.
  assert.equal(deriveBillable({ ...base, firstCallAt: null }).billable, true)
  // Clause order: acceptance_result is reported first.
  assert.equal(
    deriveBillable({ ...base, acceptanceResult: 'held', predicateSpecValid: false, ceilingExceeded: true, completionSource: 'our_retry' }).reason,
    'acceptance_result:held',
  )
})

test('deriveFirstPass and deriveCompletionSource follow the recorded calls', () => {
  assert.equal(deriveFirstPass({ acceptanceResult: 'accepted', attempts: 1, failureCount: 0, reworkCount: 0 }), true)
  assert.equal(deriveFirstPass({ acceptanceResult: 'accepted', attempts: 2, failureCount: 1, reworkCount: 0 }), false)
  assert.equal(deriveFirstPass({ acceptanceResult: 'accepted', attempts: 1, failureCount: 0, reworkCount: 1 }), false)
  assert.equal(deriveFirstPass({ acceptanceResult: 'rejected', attempts: 1, failureCount: 0, reworkCount: 0 }), false)

  const ok = { outcome: 'ok' }
  const cached = { outcome: 'cached' }
  const failProvider = { outcome: 'error', failure_origin: 'provider' }
  const failOurs = { outcome: 'error', failure_origin: 'ours' }
  assert.equal(deriveCompletionSource([]), 'none')
  assert.equal(deriveCompletionSource([{ outcome: 'error', failure_origin: 'provider' }]), 'none')
  assert.equal(deriveCompletionSource([ok]), 'first_attempt')
  assert.equal(deriveCompletionSource([cached]), 'cache_hit')
  assert.equal(deriveCompletionSource([failProvider, ok]), 'provider_retry')
  assert.equal(deriveCompletionSource([failOurs, ok]), 'our_retry')
  assert.equal(deriveCompletionSource([failOurs, cached]), 'our_retry')
  assert.equal(deriveCompletionSource([failProvider, cached]), 'provider_retry')
})

test('computeCallCosts / aggregateCosts price from provider rates and never zero-fill unpriced', () => {
  const v4 = {
    input_usd_per_million: 1.65,
    output_usd_per_million: 3.3,
    cache_read_usd_per_million: 0.138,
    cache_write_usd_per_million: 1.65,
  }
  // 1M in + 1M out at deepseek-v4-pro rates = 4.95 list / rate actual.
  assert.deepEqual(computeCallCosts({ tokens_in: 1_000_000, tokens_out: 1_000_000 }, v4), { list_cost_usd: 4.95, rate_actual_usd: 4.95 })
  // tokens_in is inclusive of cache-read/write; the remainder is billed at full input rate.
  // 1M in (500k full-rate + 500k cache-read) + 200k out = 0.825 + 0.069 + 0.66 = 1.554.
  assert.deepEqual(
    computeCallCosts({ tokens_in: 1_000_000, tokens_out: 200_000, cache_read_tokens: 500_000, cache_write_tokens: 0 }, v4),
    { list_cost_usd: 1.554, rate_actual_usd: 1.554 },
  )
  // Unpriced model -> null, never 0.
  assert.deepEqual(computeCallCosts({ tokens_in: 1000, tokens_out: 1000 }, null), { list_cost_usd: null, rate_actual_usd: null })

  // Zero calls -> truthful zero; mixed/unpriced -> null aggregate (never zero-filled).
  assert.deepEqual(aggregateCosts([]), { estimate: 0, actual: 0, list: 0, delta: 0, source: null })
  const priced = aggregateCosts([
    { cost_estimate_usd: 4.8, cost_actual_usd: 4.0, cost_actual_source: 'explicit', list_cost_usd: 4.95 },
    { cost_estimate_usd: 1.0, cost_actual_usd: 1.0, cost_actual_source: 'provider_rate', list_cost_usd: 1.0 },
  ])
  assert.deepEqual(priced, { estimate: 5.8, actual: 5, list: 5.95, delta: -0.8, source: 'close_provider_rate' })
  const unpriced = aggregateCosts([{ cost_estimate_usd: 0.5, cost_actual_usd: null, cost_actual_source: null, list_cost_usd: null }])
  assert.deepEqual(unpriced, { estimate: 0.5, actual: null, list: null, delta: null, source: null })
})

test('declared predicate requires human text, a machine-checkable spec and version 1', () => {
  const good = validateDeclaredPredicate(PREDICATE)
  assert.equal(good.ok, true)
  assert.equal(good.value.version, 1)
  assert.equal(good.specRaw, JSON.stringify({ criteria: [{ type: 'sections_present', sections: ['summary', 'evidence'] }, { type: 'min_citations', count: 2 }] }))
  // JSON string spec is accepted and canonicalised.
  assert.equal(validateDeclaredPredicate({ ...PREDICATE, spec: JSON.stringify(PREDICATE.spec) }).ok, true)

  assert.equal(validateDeclaredPredicate(undefined).ok, false)
  assert.equal(validateDeclaredPredicate({ spec: PREDICATE.spec, version: 1 }).ok, false, 'missing text')
  assert.equal(validateDeclaredPredicate({ ...PREDICATE, spec: '{not json' }).ok, false, 'unparseable spec')
  assert.equal(validateDeclaredPredicate({ ...PREDICATE, spec: {} }).ok, false, 'missing criteria')
  assert.equal(validateDeclaredPredicate({ ...PREDICATE, spec: { criteria: [] } }).ok, false, 'empty criteria')
  assert.equal(validateDeclaredPredicate({ ...PREDICATE, spec: { criteria: [{ type: 'make_it_good' }] } }).ok, false, 'unknown criterion type')
  assert.equal(validateDeclaredPredicate({ ...PREDICATE, spec: { criteria: [{ type: 'min_citations', count: 2, extra: 1 }] } }).ok, false, 'unknown criterion field')
  assert.equal(validateDeclaredPredicate({ ...PREDICATE, spec: { criteria: [{ type: 'min_citations', count: -1 }] } }).ok, false)
  assert.equal(validateDeclaredPredicate({ ...PREDICATE, version: 2 }).ok, false, 'unsupported version')
  assert.equal(validateDeclaredPredicate({ ...PREDICATE, version: undefined }).ok, false, 'missing version')
  assert.equal(validateDeclaredPredicate({ ...PREDICATE, extra: true }).ok, false, 'extra top-level key')
  assert.equal(validateDeclaredPredicate({ ...PREDICATE, spec: { criteria: [{ type: 'sections_present', sections: [''] }] } }).ok, false)
  assert.equal(validateDeclaredPredicate({ ...PREDICATE, spec: { criteria: [{ type: 'required_terms', terms: ['citations', 'evidence'] }, { type: 'min_output_chars', count: 200 }] } }).ok, true)
})

test('cache key includes org + request class + prompt hash; gateway plan is transport-only', () => {
  const keyA = cacheKeyFor('org_a', 'standard', PROMPT_HASH)
  const keyB = cacheKeyFor('org_b', 'standard', PROMPT_HASH)
  const keyClass = cacheKeyFor('org_a', 'extended', PROMPT_HASH)
  const keyPrompt = cacheKeyFor('org_a', 'standard', PROMPT_HASH_2)
  assert.equal(keyA, `aios:org_a:standard:${PROMPT_HASH}`)
  assert.equal(new Set([keyA, keyB, keyClass, keyPrompt]).size, 4, 'org, class and prompt each change the key')
  assert.equal(cacheKeyFor('org_a', 'standard', PROMPT_HASH), keyA)

  const plan = buildGatewayCallPlan({
    gatewayId: 'default',
    model: MOE_MODEL,
    orgId: 'org_a',
    requestClass: 'standard',
    promptHash: PROMPT_HASH,
    cacheTtlSeconds: 0,
    collectLog: true,
    requestId: 'req_1',
    role: 'builder',
  })
  assert.equal(plan.cache_key, keyA)
  assert.equal(plan.transport_only, true)
  assert.equal(plan.headers['cf-aig-cache-key'], keyA)
  assert.equal(plan.headers['cf-aig-collect-log'], 'true')
  assert.equal(plan.headers['cf-aig-collect-log-payload'], 'false')
  assert.equal(plan.headers['cf-aig-skip-cache'], 'true')
  assert.equal(plan.headers['cf-aig-cache-ttl'], undefined)
  assert.equal(plan.gateway_log_id_header, 'cf-aig-log-id')
  assert.equal(plan.cache_status_header, 'cf-aig-cache-status')

  const cached = buildGatewayCallPlan({ gatewayId: 'g2', model: MODEL_V4, orgId: 'org_a', requestClass: 'standard', promptHash: PROMPT_HASH, cacheTtlSeconds: 60, collectLog: false })
  assert.equal(cached.headers['cf-aig-cache-ttl'], '60')
  assert.equal(cached.headers['cf-aig-skip-cache'], undefined)
  assert.equal(cached.headers['cf-aig-collect-log'], 'false')
  assert.equal(cached.cache_enabled, true)
})

test('config registry is typed, namespaced and scoped; resolution honours class/org overrides', () => {
  assert.equal(CONFIG_REGISTRY.length, 20)
  assert.equal(seedDefaultRows().length, 20)
  for (const row of seedDefaultRows()) {
    const def = getConfigDef(row.key)
    assert.ok(def, `registry has ${row.key}`)
    const validated = validateConfigValue(def, row.value)
    assert.equal(validated.ok, true, `${row.key} seed value valid`)
    assert.equal(validated.raw, row.value)
  }
  // Exactly one MoE model assigned to every role by default.
  const models = CONFIG_REGISTRY.filter((def) => def.key.startsWith('router.model.'))
  assert.equal(models.length, ROLES.length)
  assert.equal(new Set(models.map((def) => def.default)).size, 1)
  assert.equal(models[0].default, MOE_MODEL)
  assert.ok(MODEL_IDS.includes(MOE_MODEL))

  // Type validation.
  const temp = getConfigDef('router.temperature')
  assert.equal(validateConfigValue(temp, 0.5).ok, true)
  assert.equal(validateConfigValue(temp, '0.5').ok, true)
  assert.equal(validateConfigValue(temp, 3).ok, false)
  assert.equal(validateConfigValue(getConfigDef('request.max_attempts'), 2.5).ok, false)
  assert.equal(validateConfigValue(getConfigDef('request.max_attempts'), '2').ok, true)
  assert.equal(validateConfigValue(getConfigDef('pricing.request_class.usd'), '12.50').ok, true)
  assert.equal(validateConfigValue(getConfigDef('pricing.request_class.usd'), '12.555').ok, false)
  assert.equal(validateConfigValue(getConfigDef('gateway.id'), 'Bad Gateway').ok, false)
  assert.equal(validateConfigValue(getConfigDef('router.model.builder'), 'not-a-model').ok, false)
  assert.equal(validateConfigValue(getConfigDef('cache.tenant_scoped'), false).ok, false, 'tenant-scoped cache is mandatory')
  assert.equal(validateConfigValue(getConfigDef('cache.tenant_scoped'), true).ok, true)

  // Scope validation.
  assert.equal(validateStorageScope(temp, 'request_class:standard', { requestClasses: ['standard'], orgs: [ORG] }).ok, false)
  assert.equal(validateStorageScope(getConfigDef('request.max_attempts'), 'request_class:standard', { requestClasses: ['standard'], orgs: [ORG] }).ok, true)
  assert.equal(validateStorageScope(getConfigDef('request.max_attempts'), 'request_class:nope', { requestClasses: ['standard'], orgs: [ORG] }).ok, false)
  assert.equal(validateStorageScope(getConfigDef('org.max_containers'), 'org:org_default', { requestClasses: ['standard'], orgs: [ORG] }).ok, true)
  assert.equal(validateStorageScope(getConfigDef('org.max_containers'), 'org:nope', { requestClasses: ['standard'], orgs: [ORG] }).ok, false)

  // Resolution: class override -> global -> registry default; org max caps class max.
  const snapshot = seedDefaultRows().map((row) => ({ ...row }))
  snapshot.push({ key: 'request.max_attempts', scope: 'request_class:standard', value: '5' })
  snapshot.push({ key: 'request.max_containers', scope: 'request_class:standard', value: '6' })
  snapshot.push({ key: 'org.max_containers', scope: 'org:org_x', value: '3' })
  const resolved = resolveEffectiveConfig(snapshot, { requestClass: 'standard', orgId: 'org_x' })
  assert.equal(resolved.ceilings.maxAttempts, 5)
  assert.equal(resolved.ceilings.maxContainers, 3, 'min(class max 6, org max 3)')
  assert.equal(resolved.models.builder, MOE_MODEL)
  // A class with no rows falls back to global/registry defaults.
  const other = resolveEffectiveConfig(snapshot, { requestClass: 'extended', orgId: 'org_default' })
  assert.equal(other.ceilings.maxAttempts, 3)
  assert.equal(other.price_usd, 10)
})

// ---------------------------------------------------------------------------
// 2. Migration: full chain, seed defaults, append-only triggers
// ---------------------------------------------------------------------------

test('0052 applies on top of the full migration chain and seeds the shipped defaults', () => {
  const dir = MIG
  const files = readdirSync(dir).filter((name) => name.endsWith('.sql')).sort()
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  for (const file of files) db.exec(readFileSync(new URL(file, dir), 'utf8'))
  assert.ok(files.includes('0052_billing_control_plane.sql'))
  // Ledger numbering must be unique. This assertion used to read
  //   assert.equal(files.filter((f) => /^00(49|50|51)_/.test(f)).length, 0)
  // on the note that "0049/0050 are reserved by open PRs #29/#31; 0051 unused". Both of
  // those PRs have since landed (0049_container_invocation, 0050_app_registry), so the
  // assertion was testing a state that no longer exists rather than an invariant. Assert
  // the invariant instead: no two migrations share a numeric prefix.
  const prefixes = files.map((f) => f.slice(0, 4))
  assert.equal(new Set(prefixes).size, prefixes.length, 'duplicate migration number')
  // Replay-safe: applying 0052 again changes nothing.
  db.exec(readFileSync(new URL('0052_billing_control_plane.sql', dir), 'utf8'))

  const one = (sql) => Number(db.prepare(sql).get().n)
  assert.equal(one('SELECT COUNT(*) AS n FROM org'), 1)
  assert.equal(one('SELECT COUNT(*) AS n FROM acceptance_seat'), 1)
  assert.equal(one('SELECT COUNT(*) AS n FROM request_class'), 1)
  assert.equal(one('SELECT COUNT(*) AS n FROM middleware_config_version'), 1)
  assert.equal(one('SELECT COUNT(*) AS n FROM middleware_config'), 20)
  assert.equal(one('SELECT COUNT(*) AS n FROM middleware_config_snapshot'), 20)
  assert.equal(one('SELECT COUNT(*) AS n FROM middleware_config_audit'), 0)
  assert.equal(one('SELECT COUNT(*) AS n FROM admin_audit'), 0)
  assert.equal(one('SELECT COUNT(*) AS n FROM api_key'), 0)
  assert.equal(one('SELECT COUNT(*) AS n FROM billing_request'), 0)
  assert.equal(one('SELECT COUNT(*) AS n FROM request_ledger'), 0)
  assert.equal(one('SELECT COUNT(*) AS n FROM request_call'), 0)
  assert.equal(one('SELECT COUNT(*) AS n FROM request_event'), 0)
  assert.equal(one('SELECT COUNT(*) AS n FROM egress_disposition'), 0)
  assert.equal(one('SELECT COUNT(*) AS n FROM credential_reference'), 5)
  const credentialColumns = db.prepare('PRAGMA table_info(credential_reference)').all().map((row) => row.name)
  assert.equal(credentialColumns.some((name) => /^(value|secret|secret_value|token|credential|password|key)$/.test(name)), false, 'credential_reference has no value column: metadata only')

  // Seed rows equal the code registry defaults exactly (key, scope, value).
  const plain = (rows) => rows.map((row) => ({ key: row.key, scope: row.scope, value: row.value }))
  const dbRows = plain(db.prepare('SELECT key, scope, value FROM middleware_config ORDER BY key, scope').all())
  const expected = seedDefaultRows().slice().sort((a, b) => `${a.key}\u0000${a.scope}`.localeCompare(`${b.key}\u0000${b.scope}`))
  assert.deepEqual(dbRows, expected)
  const snapRows = plain(db.prepare('SELECT key, scope, value FROM middleware_config_snapshot WHERE version=1 ORDER BY key, scope').all())
  assert.deepEqual(snapRows, expected)

  // Exactly one MoE model assigned to every role; all other values at defaults.
  const models = db.prepare("SELECT key, value FROM middleware_config WHERE key LIKE 'router.model.%' ORDER BY key").all()
  assert.equal(models.length, 7)
  assert.ok(models.every((row) => row.value === MOE_MODEL))
  assert.equal(MOE_MODEL, 'cloudflare-auto-router/auto')

  // 0052 did not alter prior migrations' tables: usage_event triggers from 0042 still absent
  // here (0042 is a separate migration) but model_price rows from 0045/0047 are intact.
  assert.equal(one('SELECT COUNT(*) AS n FROM model_price'), 11)
  assert.equal(db.prepare("SELECT value FROM middleware_config WHERE key='pricing.request_class.usd'").get().value, '10.00')
  assert.equal(db.prepare("SELECT value FROM middleware_config WHERE key='cache.tenant_scoped'").get().value, 'true')
})

test('DB triggers enforce append-only, supersession invariants and API-key immutability', async () => {
  const db = openDb()
  const env = makeEnv({ db })
  const key = await issueKey(env)
  const { rid } = await seedAcceptedRequest(env, key.plaintext_key)
  // A request with no ledger row yet (created before the key is revoked below), used to test
  // the rev1-with-supersede trigger without tripping the M3 no-replace guard.
  const ridOpen = (await createReqOk(env, key.plaintext_key, { idempotency_key: 'idem-trigger-open' })).request.request_id
  const ledgerBefore = db.prepare('SELECT * FROM request_ledger WHERE request_id=?').get(rid)
  const callRow = db.prepare('SELECT * FROM request_call WHERE request_id=?').get(rid)
  const eventRow = db.prepare('SELECT * FROM request_event WHERE request_id=? ORDER BY seq LIMIT 1').get(rid)

  const banned = (fn, re, label) => assert.throws(fn, re, label)
  // request_ledger: no UPDATE, no DELETE.
  banned(() => db.prepare('UPDATE request_ledger SET billable=0 WHERE request_id=?').run(rid), /request_ledger_append_only/, 'ledger update')
  banned(() => db.prepare('DELETE FROM request_ledger WHERE request_id=?').run(rid), /request_ledger_append_only/, 'ledger delete')
  // request_call / request_event: append-only.
  banned(() => db.prepare('UPDATE request_call SET tokens_in=1 WHERE call_id=?').run(callRow.call_id), /request_call_append_only/, 'call update')
  banned(() => db.prepare('DELETE FROM request_call WHERE call_id=?').run(callRow.call_id), /request_call_append_only/, 'call delete')
  banned(() => db.prepare('UPDATE request_event SET event_type=? WHERE event_id=?').run('x', eventRow.event_id), /request_event_append_only/, 'event update')
  banned(() => db.prepare('DELETE FROM request_event WHERE event_id=?').run(eventRow.event_id), /request_event_append_only/, 'event delete')
  // billing_request never deleted.
  banned(() => db.prepare('DELETE FROM billing_request WHERE request_id=?').run(rid), /billing_request_no_delete/, 'request delete')

  // Admin audit + config audit/snapshot/version append-only; config rows not deletable.
  await adminReq(env, '/admin/api/config', { method: 'POST', body: { key: 'router.temperature', value: 0.1, reason: 'trigger test' } })
  const auditRow = db.prepare('SELECT * FROM middleware_config_audit LIMIT 1').get()
  assert.ok(auditRow)
  banned(() => db.prepare('UPDATE middleware_config_audit SET reason=? WHERE audit_id=?').run('x', auditRow.audit_id), /middleware_config_audit_append_only/)
  banned(() => db.prepare('DELETE FROM middleware_config_audit WHERE audit_id=?').run(auditRow.audit_id), /middleware_config_audit_append_only/)
  banned(() => db.prepare('UPDATE middleware_config_snapshot SET value=? WHERE version=1').run('x'), /middleware_config_snapshot_append_only/)
  banned(() => db.prepare('DELETE FROM middleware_config_snapshot WHERE version=1').run(), /middleware_config_snapshot_append_only/)
  banned(() => db.prepare('UPDATE middleware_config_version SET reason=? WHERE version=1').run('x'), /middleware_config_version_append_only/)
  banned(() => db.prepare('DELETE FROM middleware_config_version WHERE version=1').run(), /middleware_config_version_append_only/)
  banned(() => db.prepare("DELETE FROM middleware_config WHERE key='router.temperature'").run(), /middleware_config_no_delete/)
  const adminAuditRow = db.prepare('SELECT * FROM admin_audit LIMIT 1').get()
  assert.ok(adminAuditRow, 'key issue wrote an admin audit row')
  banned(() => db.prepare('UPDATE admin_audit SET action=? WHERE audit_id=?').run('x', adminAuditRow.audit_id), /admin_audit_append_only/)
  banned(() => db.prepare('DELETE FROM admin_audit WHERE audit_id=?').run(adminAuditRow.audit_id), /admin_audit_append_only/)

  // Egress dispositions append-only.
  const eg = await jsonOf(await adminReq(env, '/admin/api/egress-dispositions', { method: 'POST', body: { destination_host: 'evil.example', reason: 'not allowlisted', org_id: ORG } }))
  assert.equal(eg.status, 201)
  const egRow = db.prepare('SELECT * FROM egress_disposition LIMIT 1').get()
  banned(() => db.prepare('UPDATE egress_disposition SET reason=? WHERE disposition_id=?').run('x', egRow.disposition_id), /egress_disposition_append_only/)
  banned(() => db.prepare('DELETE FROM egress_disposition WHERE disposition_id=?').run(egRow.disposition_id), /egress_disposition_append_only/)

  // API key: identity fields immutable, revocation final, no delete.
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/orgs', { method: 'POST', body: { org_id: 'org_trigger_2', name: 'Trigger org 2' } }))).status, 201)
  const keyRow = db.prepare('SELECT * FROM api_key WHERE key_id=?').get(key.key_id)
  for (const [col, val] of [['hash', 'b'.repeat(64)], ['prefix', 'aios_live_deadbeef'], ['org_id', 'org_trigger_2'], ['env', 'test'], ['scopes', '[]'], ['created_by', 'x'], ['created_at', '2000-01-01T00:00:00.000Z']]) {
    banned(() => db.prepare(`UPDATE api_key SET ${col}=? WHERE key_id=?`).run(val, key.key_id), /api_key_immutable_fields/, `key ${col}`)
  }
  banned(() => db.prepare('DELETE FROM api_key WHERE key_id=?').run(key.key_id), /api_key_no_delete/)
  // Revocation: allowed once; un-revoking or re-revoking is refused.
  db.prepare('UPDATE api_key SET revoked_at=? WHERE key_id=?').run('2026-12-25T09:00:00.000Z', key.key_id)
  banned(() => db.prepare('UPDATE api_key SET revoked_at=? WHERE key_id=?').run('2026-12-25T10:00:00.000Z', key.key_id), /api_key_revocation_final/)
  banned(() => db.prepare('UPDATE api_key SET revoked_at=NULL WHERE key_id=?').run(key.key_id), /api_key_revocation_final/)
  assert.equal(db.prepare('SELECT hash FROM api_key WHERE key_id=?').get(key.key_id).hash, keyRow.hash, 'hash unchanged by attacks')

  // Ledger supersession chain + billing-truth immutability triggers (direct SQL attacks).
  // The rev1-with-supersede case uses ridOpen (no ledger row yet); otherwise the no-replace
  // guard (M3) fires first because request_id+revision 1 already exists.
  const columns = db.prepare('PRAGMA table_info(request_ledger)').all().map((row) => row.name)
  const insertVariant = (overrides) => {
    const row = { ...ledgerBefore, ...overrides }
    db.prepare(`INSERT INTO request_ledger (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`).run(...columns.map((c) => row[c] ?? null))
  }
  banned(() => insertVariant({ request_id: ridOpen, ledger_id: 'led_bad_rev1', revision: 1, supersedes_ledger_id: 'x' }), /request_ledger_bad_supersede/, 'rev1 with supersede')
  banned(() => insertVariant({ ledger_id: 'led_bad_rev2', revision: 2, supersedes_ledger_id: null }), /request_ledger_bad_supersede/, 'rev2 without supersede')
  banned(() => insertVariant({ ledger_id: 'led_bad_rev2b', revision: 2, supersedes_ledger_id: 'led_nope' }), /request_ledger_bad_supersede/, 'rev2 with unknown supersede')
  banned(() => insertVariant({ ledger_id: 'led_bad_rev3', revision: 3, supersedes_ledger_id: ledgerBefore.ledger_id }), /request_ledger_bad_supersede/, 'rev3 skipping rev2')
  // Valid revision 2 that changes billable or customer price is refused.
  banned(() => insertVariant({ ledger_id: 'led_bad_bill', revision: 2, supersedes_ledger_id: ledgerBefore.ledger_id, billable: 0 }), /request_ledger_supersede_changes_billing_truth/, 'billable change')
  banned(() => insertVariant({ ledger_id: 'led_bad_price', revision: 2, supersedes_ledger_id: ledgerBefore.ledger_id, customer_price_usd: 0 }), /request_ledger_supersede_changes_billing_truth/, 'price change')
  banned(() => insertVariant({ ledger_id: 'led_bad_accept', revision: 2, supersedes_ledger_id: ledgerBefore.ledger_id, acceptance_result: 'rejected' }), /request_ledger_supersede_changes_billing_truth/, 'acceptance change')
  banned(() => insertVariant({ ledger_id: 'led_bad_pred', revision: 2, supersedes_ledger_id: ledgerBefore.ledger_id, declared_predicate_text: 'rewritten after the fact' }), /request_ledger_supersede_changes_billing_truth/, 'predicate rewrite')
  banned(() => insertVariant({ ledger_id: 'led_bad_callsnapshot', revision: 2, supersedes_ledger_id: ledgerBefore.ledger_id, internal_calls_json: '[]' }), /request_ledger_supersede_changes_billing_truth/, 'internal call snapshot rewrite')
  banned(() => insertVariant({ ledger_id: 'led_bad_calls', revision: 2, supersedes_ledger_id: ledgerBefore.ledger_id, attempts: 99 }), /request_ledger_supersede_changes_billing_truth/, 'attempts change')
  // Valid cost-only revision is allowed.
  insertVariant({ ledger_id: 'led_ok_rev2', revision: 2, supersedes_ledger_id: ledgerBefore.ledger_id, internal_cost_actual: 4.1, reconciliation_delta: 0.1, reconciled_at: '2026-12-25T11:00:00.000Z', reconciliation_source: 'provider_invoice', correction_reason: 'direct trigger check' })
  const effective = db.prepare('SELECT ledger_id, revision, billable, customer_price_usd FROM request_ledger_effective WHERE request_id=?').get(rid)
  assert.equal(effective.ledger_id, 'led_ok_rev2')
  assert.equal(effective.revision, 2)
  assert.equal(effective.billable, 1)
  assert.equal(effective.customer_price_usd, 10)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_ledger WHERE request_id=?').get(rid).n, 2)
})

// ---------------------------------------------------------------------------
// 3. Acceptance criterion 1 — fresh install, one MoE model, no customer config surface
// ---------------------------------------------------------------------------

test('AC1 fresh install: one MoE model, no customer configuration surface, request completes with zero middleware input', async () => {
  const db = openDb()
  const env = makeEnv({ db })
  // Fresh install: operator issues one key; no middleware variable is touched.
  const key = await issueKey(env)
  assert.equal(key.is_acceptance_authority, true)
  assert.equal(key.seat_id, SEAT)
  assert.ok(key.plaintext_key.startsWith('aios_live_'))

  // Config is at the shipped version with exactly one MoE model across all roles and zero
  // audit rows (nothing was changed).
  const cfg = await jsonOf(await adminReq(env, '/admin/api/config'))
  assert.equal(cfg.status, 200)
  assert.equal(cfg.body.config_version, 1)
  assert.equal(cfg.body.audit_rows, 0)
  const modelValues = cfg.body.values.filter((v) => v.key.startsWith('router.model.'))
  assert.equal(modelValues.length, ROLES.length)
  assert.deepEqual([...new Set(modelValues.map((v) => v.value))], [MOE_MODEL])
  assert.equal(cfg.body.values.length, 20)

  // Customer UI: static shell, no configuration surface at all. No selects, no config words,
  // no model/temperature/role-mapping/advanced panel, no token meter, no savings framing.
  const billingRes = await call(env, '/billing')
  assert.equal(billingRes.status, 200)
  assert.match(billingRes.headers.get('content-type'), /text\/html/)
  const billingHtml = await billingRes.text()
  assert.equal(billingHtml, BILLING_PAGE_HTML)
  assert.equal(/<select|<textarea|<form/i.test(billingHtml), false, 'customer page has no select/textarea/form config surface')
  const inputIds = [...billingHtml.matchAll(/<input[^>]*id="([^"]+)"/g)].map((m) => m[1])
  assert.deepEqual(inputIds, ['apiKey'], 'the only customer input is the API key field')
  const forbidden = ['model', 'temperature', 'config', 'token', 'savings', 'internal', 'attempt', 'role', 'advanced', 'selector', 'setting']
  for (const word of forbidden) {
    assert.equal(billingHtml.toLowerCase().includes(word), false, `customer page must not mention "${word}"`)
  }
  // Admin page is a separate surface and does expose the operator config; it is static and
  // never embeds the admin token or data.
  const adminPage = await call(env, '/admin')
  assert.equal(adminPage.status, 200)
  const adminHtml = await adminPage.text()
  assert.equal(adminHtml, ADMIN_PAGE_HTML)
  assert.ok(adminHtml.includes('Middleware configuration'))
  assert.equal(adminHtml.includes(ADMIN_TOKEN), false, 'admin shell never embeds ADMIN_TOKEN')
  assert.equal(adminHtml.includes(key.plaintext_key), false, 'admin shell never embeds a key')

  // Request completes with zero middleware input: no request_class, no model, no config.
  const created = await createReqOk(env, key.plaintext_key, { idempotency_key: 'idem-ac1' })
  const rid = created.request.request_id
  assert.equal(created.request.request_class, DEFAULT_REQUEST_CLASS)
  assert.equal(created.request.quoted_price_usd, 10)
  const planParsed = await jsonOf(await callPlanReq(env, key.plaintext_key, rid, { prompt_hash: PROMPT_HASH }))
  assert.equal(planParsed.status, 200, planParsed.text)
  assert.equal(planParsed.body.plan.model, MOE_MODEL)
  assert.equal(planParsed.body.plan.gateway_id, 'default')
  assert.equal(planParsed.body.plan.cache_key, cacheKeyFor(ORG, 'standard', PROMPT_HASH))
  assert.equal(planParsed.body.plan.transport_only, true)

  const report = await jsonOf(await callReportReq(env, key.plaintext_key, rid, { gateway_log_id: 'gw-ac1', cache_key: planParsed.body.plan.cache_key }))
  assert.equal(report.status, 201, report.text)
  const accepted = await jsonOf(await acceptReq(env, key.plaintext_key, rid))
  assert.equal(accepted.status, 200, accepted.text)
  assert.equal(accepted.body.acceptance_result, 'accepted')
  assert.equal(accepted.body.billable, true)

  // Exactly one billable row; nothing in the ledger was hand-set.
  const effective = await adminLedger(env, `?org_id=${ORG}`)
  assert.equal(effective.rows.length, 1)
  assert.equal(effective.rows[0].billable, true)
  assert.equal(effective.rows[0].customer_price_usd, 10)
  assert.equal(effective.rows[0].internal_cost_actual, 4.95)
  assert.equal(effective.rows[0].equivalent_list_price, 4.95)
  const billableRows = await adminLedger(env, `?org_id=${ORG}&billable=true`)
  assert.equal(billableRows.rows.length, 1)
  assert.equal(effective.rows[0].gateway_log_id, undefined, 'gateway log id lives per internal call, not as ledger billing truth')
  assert.equal(effective.rows[0].internal_calls[0].gateway_log_id, 'gw-ac1')
  // Customer usage view is populated from the same ledger.
  const view = await jsonOf(await tenantReq(env, key.plaintext_key, '/v1/usage'))
  assert.equal(view.status, 200)
  assert.equal(view.body.summary.requests_total, 1)
  assert.equal(view.body.summary.billable_requests, 1)
  assert.equal(view.body.requests[0].customer_price_usd, 10)
  assert.equal(view.body.requests[0].rework_count, 0)
  assert.equal(view.body.requests[0].first_pass, true)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_ledger').get().n, 1)
})

// ---------------------------------------------------------------------------
// 4. Acceptance criterion 2 — create key -> request -> accept: one billable row, costs
// ---------------------------------------------------------------------------

test('AC2 create key -> request -> call -> accept: exactly one billable row with correct internal cost and equivalent list price', async () => {
  const db = openDb()
  const env = makeEnv({ db })
  const key = await issueKey(env, { actor: 'ops@example', label: 'ac2 authority' })

  // Plaintext is shown once and never stored; only hash + display prefix are kept.
  const plaintext = key.plaintext_key
  assert.match(plaintext, /^aios_live_[0-9a-f]{32}$/)
  assert.equal(plaintext.startsWith(key.prefix), true)
  assert.equal(key.prefix.length, 'aios_live_'.length + 8)
  const stored = db.prepare('SELECT * FROM api_key WHERE key_id=?').get(key.key_id)
  assert.equal(stored.hash, sha(plaintext))
  assert.equal(stored.prefix, key.prefix)
  assert.equal(stored.is_acceptance_authority, 1)
  assert.equal(stored.seat_id, SEAT)
  assert.equal(stored.created_by, 'ops@example')
  // No column of the key row contains the plaintext.
  for (const value of Object.values(stored)) assert.notEqual(String(value), plaintext)
  const rawRow = JSON.stringify(stored)
  assert.equal(rawRow.includes(plaintext), false)
  // Listing keys returns metadata only: no hash, no plaintext.
  const listed = await jsonOf(await adminReq(env, '/admin/api/keys'))
  assert.equal(listed.status, 200)
  assert.equal(listed.text.includes(plaintext), false, 'list never returns plaintext')
  assert.equal(listed.text.includes(stored.hash), false, 'list never returns the hash')
  assert.equal(listed.body.keys.length, 1)
  assert.deepEqual(Object.keys(listed.body.keys[0]).sort(), ['created_at', 'created_by', 'env', 'expires_at', 'is_acceptance_authority', 'key_id', 'label', 'last_used_at', 'org_id', 'prefix', 'revoked_at', 'scopes', 'seat_id'].sort())
  // Admin audit never stores the plaintext or the hash.
  const audit = await jsonOf(await adminReq(env, '/admin/api/audit'))
  assert.equal(audit.body.audit.length, 1)
  assert.equal(audit.body.audit[0].action, 'key.issue')
  assert.equal(audit.text.includes(plaintext), false)
  assert.equal(audit.text.includes(stored.hash), false)
  assert.equal(audit.body.audit[0].actor, 'ops@example')

  // Create -> call -> accept.
  const created = await createReqOk(env, plaintext, { idempotency_key: 'idem-ac2' })
  const rid = created.request.request_id
  // Call plan resolves routing server-side and derives the tenant-scoped cache key.
  const plan = (await jsonOf(await callPlanReq(env, plaintext, rid, { prompt_hash: PROMPT_HASH }))).body.plan
  assert.equal(plan.model, MOE_MODEL)
  assert.equal(plan.cache_key, cacheKeyFor(ORG, 'standard', PROMPT_HASH))
  assert.equal(plan.headers['cf-aig-collect-log-payload'], 'false')

  // one internal call: 1M tokens in, 1M out at deepseek-v4-pro list rates = 4.95.
  // provider-rate actual at call time is supplied as 4.00 (a negotiated rate); gateway
  // estimate is 4.80. The customer price is the quoted 10.00 and is unrelated to these.
  const report = await jsonOf(await callReportReq(env, plaintext, rid, {
    prompt_hash: PROMPT_HASH,
    resolved_model: MODEL_V4,
    tokens_in: 1_000_000,
    tokens_out: 1_000_000,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cache_key: plan.cache_key,
    gateway_log_id: 'gw-log-ac2',
    cost_estimate_usd: 4.8,
    cost_actual_usd: 4.0,
    latency_ms: 120,
  }))
  assert.equal(report.status, 201, report.text)
  assert.equal(report.body.call.outcome, 'ok')
  assert.equal(report.body.call.cache_hit, false)

  // Recording a successful call is NOT acceptance: no ledger row yet.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_ledger').get().n, 0)
  const openState = await jsonOf(await tenantReq(env, plaintext, `/v1/requests/${rid}`))
  assert.equal(openState.body.request.status, 'open')
  assert.equal(openState.body.request.acceptance_result, null)
  assert.equal(openState.body.request.billable, null)

  const accepted = await jsonOf(await acceptReq(env, plaintext, rid, { rework_count: 0, note: 'predicate met' }))
  assert.equal(accepted.status, 200, accepted.text)
  assert.equal(accepted.body.acceptance_result, 'accepted')
  assert.equal(accepted.body.billable, true)
  assert.equal(accepted.body.billable_reason, 'accepted_predicate_recorded_ceiling_respected')
  assert.equal(accepted.body.customer_price_usd, 10)
  assert.equal(accepted.body.quoted_price_usd, 10)
  assert.equal(accepted.body.equivalent_list_price_usd, 4.95)

  // Exactly one ledger row (revision 1) and one billable row.
  const ledgerRows = db.prepare('SELECT * FROM request_ledger').all()
  assert.equal(ledgerRows.length, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_ledger_effective WHERE billable=1').get().n, 1)
  const row = (await adminLedger(env, `?org_id=${ORG}`)).rows[0]
  assert.equal(row.request_id, rid)
  assert.equal(row.revision, 1)
  assert.equal(row.supersedes_ledger_id, null)
  assert.equal(row.acceptance_result, 'accepted')
  assert.equal(row.billable, true)
  assert.equal(row.customer_price_usd, 10)
  assert.equal(row.quoted_price_usd, 10)
  assert.equal(row.internal_cost_actual, 4.0)
  assert.equal(row.internal_cost_estimate, 4.8)
  assert.equal(row.reconciliation_delta, -0.8)
  assert.equal(row.reconciled_at, row.closed_at)
  assert.equal(row.reconciliation_source, 'close_explicit_actual')
  assert.equal(row.equivalent_list_price, 4.95)
  assert.equal(row.internal_calls_count, 1)
  assert.equal(row.internal_calls[0].model, MOE_MODEL)
  assert.equal(row.internal_calls[0].resolved_model, MODEL_V4)
  assert.equal(row.internal_calls[0].tokens_in, 1_000_000)
  assert.equal(row.internal_calls[0].tokens_out, 1_000_000)
  assert.equal(row.internal_calls[0].cache_read_tokens, 0)
  assert.equal(row.internal_calls[0].gateway_log_id, 'gw-log-ac2')
  assert.equal(row.internal_calls[0].cost_estimate_usd, 4.8)
  assert.equal(row.internal_calls[0].cost_actual_usd, 4.0)
  assert.equal(row.internal_calls[0].list_cost_usd, 4.95)
  assert.equal(row.internal_calls[0].cache_key, plan.cache_key)
  assert.equal(row.attempts, 1)
  assert.equal(row.retries, 0)
  assert.equal(row.failure_count, 0)
  assert.deepEqual(row.failure_reasons, [])
  assert.equal(row.completion_source, 'first_attempt')
  assert.equal(row.first_pass, true)
  assert.equal(row.rework_count, 0)
  assert.equal(row.latency_ms, 120)
  assert.equal(row.containers_used, 0)
  assert.equal(row.agent_slots_peak, 0)
  assert.equal(row.context_ceiling, 1000000)
  assert.equal(row.config_version, 1)
  assert.equal(row.request_class, 'standard')
  assert.equal(row.request_class_version, 1)
  assert.equal(row.seat_id, SEAT)
  assert.equal(row.accepted_by, key.key_id)
  assert.equal(row.declared_predicate_text, PREDICATE.text)
  assert.deepEqual(row.declared_predicate.spec, PREDICATE.spec)
  assert.equal(row.declared_predicate.version, 1)
  assert.equal(row.predicate_recorded_at, created.request.created_at)
  assert.equal(row.first_call_at !== null, true)
  assert.equal(row.cache_hit, false)

  // Customer view: what the request cost, no tokens/models/attempts/internal cost/savings.
  const view = await jsonOf(await tenantReq(env, plaintext, '/v1/usage'))
  assert.equal(view.status, 200)
  const entry = view.body.requests[0]
  assert.equal(entry.request_id, rid)
  assert.equal(entry.customer_price_usd, 10)
  assert.equal(entry.quoted_price_usd, 10)
  assert.equal(entry.billable, true)
  assert.equal(entry.acceptance_result, 'accepted')
  assert.equal(entry.disposition, 'accepted_billable')
  assert.equal(entry.latency_ms, 120)
  assert.equal(entry.rework_count, 0)
  assert.equal(entry.first_pass, true)
  assert.equal(entry.units_requests, 1)
  assert.equal(entry.equivalent_list_price_usd, 4.95)
  assert.equal(entry.equivalent_list_price_counterfactual, true)
  assert.equal(entry.equivalent_list_price_note, EQUIVALENT_LIST_PRICE_NOTE)
  const viewText = JSON.stringify(view.body).toLowerCase()
  for (const secret of ['internal_cost', 'tokens_in', 'tokens_out', 'cache_read', 'gateway_log', 'cache_key', 'failure_reasons', 'attempts', 'resolved_model', 'deepseek', 'cloudflare-auto-router', 'savings']) {
    assert.equal(viewText.includes(secret), false, `customer view must not include ${secret}`)
  }
  assert.equal(view.body.summary.requests_total, 1)
  assert.equal(view.body.summary.billable_requests, 1)
  assert.equal(view.body.summary.by_class[0].request_class, 'standard')
})

test('rate-derived actual is computed at call time when no explicit actual is supplied (never from the gateway estimate)', async () => {
  const env = makeEnv()
  const key = await issueKey(env)
  const { rid, accepted } = await seedAcceptedRequest(env, key.plaintext_key, {
    call: { cost_estimate_usd: 9999, cost_actual_usd: undefined },
    accept: {},
  })
  assert.equal(accepted.billable, true)
  const row = (await adminLedger(env, `?org_id=${ORG}`)).rows[0]
  assert.equal(row.internal_cost_estimate, 9999)
  assert.equal(row.internal_cost_actual, 4.95, 'rate-derived actual from model_price at call time, not the estimate')
  assert.equal(row.reconciliation_delta, 4.95 - 9999)
  assert.equal(row.reconciliation_source, 'close_provider_rate')
  assert.equal(row.equivalent_list_price, 4.95)
  // Billable and customer price are independent of the gateway estimate.
  assert.equal(row.billable, true)
  assert.equal(row.customer_price_usd, 10)
  assert.equal(row.request_id, rid)
  // A huge estimate on a rejected request never becomes a billable row.
  const created = await createReqOk(env, key.plaintext_key)
  const rid2 = created.request.request_id
  assert.equal((await jsonOf(await callReportReq(env, key.plaintext_key, rid2, { cost_estimate_usd: 9999, resolved_model: MODEL_V4 }))).status, 201)
  const rejected = await jsonOf(await rejectReq(env, key.plaintext_key, rid2, { reason: 'predicate not met' }))
  assert.equal(rejected.body.billable, false)
  assert.equal(rejected.body.customer_price_usd, 0)
  assert.equal((await adminLedger(env, `?org_id=${ORG}&billable=true`)).rows.length, 1)
})

// ---------------------------------------------------------------------------
// 5. Acceptance criterion 3 — reject -> zero billable; failed/aborted/held/our-retry
// ---------------------------------------------------------------------------

test('AC3 reject -> zero billable rows; failed, aborted, held and our-retry-only completions are non-billable', async () => {
  const env = makeEnv()
  const key = await issueKey(env)
  const plaintext = key.plaintext_key

  // Rejected request.
  const created = await createReqOk(env, plaintext)
  const rid = created.request.request_id
  assert.equal((await jsonOf(await callReportReq(env, plaintext, rid))).status, 201)
  const rejected = await jsonOf(await rejectReq(env, plaintext, rid, { reason: 'predicate not met: evidence section missing' }))
  assert.equal(rejected.status, 200, rejected.text)
  assert.equal(rejected.body.acceptance_result, 'rejected')
  assert.equal(rejected.body.billable, false)
  assert.equal(rejected.body.billable_reason, 'acceptance_result:rejected')
  assert.equal(rejected.body.customer_price_usd, 0)
  const rejectedView = rejected.body.request
  assert.equal(rejectedView.acceptance_result, 'rejected')
  assert.equal(rejectedView.billable, false)
  assert.equal(rejectedView.customer_price_usd, 0)
  assert.equal(rejectedView.disposition, 'rejected_not_billable')
  assert.match(rejectedView.disposition_reason, /Rejected by the acceptance authority; no charge\. Reason: predicate not met/)
  assert.equal(rejectedView.equivalent_list_price_usd, null, 'no counterfactual beside a zero actual')
  assert.equal(rejectedView.equivalent_list_price_counterfactual, false)
  assert.equal((await adminLedger(env, `?org_id=${ORG}&billable=true`)).rows.length, 0)
  // m4: a rejection was not an acceptance: accepted_by / accepted_at stay null; the deciding
  // acceptance-authority seat and the rejecting key (in request_event) are still recorded.
  const rejectedRow = (await adminLedger(env, `?request_id=${rid}`)).rows[0]
  assert.equal(rejectedRow.accepted_by, null)
  assert.equal(rejectedRow.accepted_at, null)
  assert.equal(rejectedRow.seat_id, SEAT)

  // Failed request: three provider errors exhaust the default attempt ceiling (3) -> failed.
  const failedReq = await createReqOk(env, plaintext)
  const frId = failedReq.request.request_id
  for (let i = 0; i < 3; i += 1) {
    const r = await jsonOf(await callReportReq(env, plaintext, frId, { outcome: 'error', failure_origin: 'provider', failure_reason: 'provider_503', resolved_model: MODEL_V4, tokens_in: 100, tokens_out: 0, gateway_log_id: `gw-fail-${i}`, latency_ms: 10 }))
    assert.equal(r.status, 201, r.text)
    if (i < 2) assert.equal(r.body.closed, undefined)
    else {
      assert.equal(r.body.closed, true)
      assert.equal(r.body.acceptance_result, 'failed')
      assert.equal(r.body.billable, false)
      assert.equal(r.body.customer_price_usd, 0)
    }
  }
  const failedRow = (await adminLedger(env, `?org_id=${ORG}&acceptance_result=failed`)).rows[0]
  assert.equal(failedRow.request_id, frId)
  assert.equal(failedRow.billable, false)
  assert.equal(failedRow.billable_reason, 'acceptance_result:failed')
  assert.equal(failedRow.failure_count, 3)
  assert.deepEqual(failedRow.failure_reasons, ['provider_503'])
  assert.equal(failedRow.attempts, 3)
  assert.equal(failedRow.retries, 2)
  assert.equal(failedRow.completion_source, 'none')
  assert.equal(failedRow.customer_price_usd, 0)
  const failedView = customerRequestView(failedRow)
  assert.equal(failedView.disposition, 'failed_not_billable')
  assert.match(failedView.disposition_reason, /failed before acceptance; no charge/)
  // The failed request cannot be accepted after the fact (accept on closed -> 409).
  const lateAccept = await jsonOf(await acceptReq(env, plaintext, frId))
  assert.equal(lateAccept.status, 409)
  assert.equal(lateAccept.body.error, 'request_closed')

  // Aborted request.
  const abortReq = await createReqOk(env, plaintext)
  const arId = abortReq.request.request_id
  assert.equal((await jsonOf(await callReportReq(env, plaintext, arId, { outcome: 'timeout', failure_origin: 'provider', failure_reason: 'gateway_timeout', resolved_model: MODEL_V4, tokens_in: 100, tokens_out: 0, latency_ms: 5 }))).status, 201)
  const aborted = await jsonOf(await tenantReq(env, plaintext, `/v1/requests/${arId}/close`, { method: 'POST', body: { result: 'aborted', reason: 'customer cancelled' } }))
  assert.equal(aborted.status, 200, aborted.text)
  assert.equal(aborted.body.acceptance_result, 'aborted')
  assert.equal(aborted.body.billable, false)
  assert.equal(aborted.body.customer_price_usd, 0)
  assert.equal(aborted.body.request.disposition, 'aborted_not_billable')
  assert.match(aborted.body.request.disposition_reason, /aborted before acceptance; no charge\. Reason: customer cancelled/)

  // Held at ceiling: zero bill.
  const heldReq = await createReqOk(env, plaintext)
  const hrId = heldReq.request.request_id
  const held = await jsonOf(await callPlanReq(env, plaintext, hrId, { context_tokens: 1500000 }))
  assert.equal(held.status, 409, held.text)
  assert.equal(held.body.ok, false)
  assert.equal(held.body.error, 'held_at_class_ceiling')
  assert.equal(held.body.held, true)
  assert.equal(held.body.acceptance_result, 'held')
  assert.equal(held.body.billable, false)
  assert.equal(held.body.customer_price_usd, 0)
  assert.equal(held.body.blocker, 'class_ceiling:context_tokens')
  assert.equal(held.body.request.disposition, 'held_ceiling_not_billable')
  const zeroCallHeldRow = (await adminLedger(env, `?request_id=${hrId}`)).rows[0]
  assert.equal(zeroCallHeldRow.internal_calls_count, 0)
  assert.equal(zeroCallHeldRow.reconciled_at, null, 'zero-call held row has nothing to reconcile')
  assert.equal(zeroCallHeldRow.reconciliation_source, null)
  assert.match(held.body.request.disposition_reason, /Stopped at the class ceiling; no charge\. Blocker: class_ceiling:context_tokens/)

  // Our-retry-only completion: a failure we caused, then a successful retry -> accepted but not billable.
  const retryReq = await createReqOk(env, plaintext)
  const rrId = retryReq.request.request_id
  assert.equal((await jsonOf(await callReportReq(env, plaintext, rrId, { outcome: 'error', failure_origin: 'ours', failure_reason: 'internal_retry_timeout', resolved_model: MODEL_V4, tokens_in: 0, tokens_out: 0, cost_estimate_usd: 0, latency_ms: 30 }))).status, 201)
  assert.equal((await jsonOf(await callReportReq(env, plaintext, rrId, { prompt_hash: PROMPT_HASH_2, resolved_model: MODEL_V4, tokens_in: 1_000_000, tokens_out: 0, latency_ms: 50 }))).status, 201)
  const retryAccept = await jsonOf(await acceptReq(env, plaintext, rrId))
  assert.equal(retryAccept.status, 200, retryAccept.text)
  assert.equal(retryAccept.body.acceptance_result, 'accepted')
  assert.equal(retryAccept.body.billable, false)
  assert.equal(retryAccept.body.billable_reason, 'completion_source:our_retry')
  assert.equal(retryAccept.body.customer_price_usd, 0)
  assert.equal(retryAccept.body.request.disposition, 'accepted_not_billable')
  assert.equal(retryAccept.body.request.disposition_reason_code, 'accepted_not_billable_our_retry')
  assert.equal(retryAccept.body.request.equivalent_list_price_usd, null)
  const retryRow = (await adminLedger(env, `?org_id=${ORG}`)).rows.find((r) => r.request_id === rrId)
  assert.equal(retryRow.completion_source, 'our_retry')
  assert.equal(retryRow.billable, false)
  assert.equal(retryRow.billable_reason, 'completion_source:our_retry')
  assert.equal(retryRow.failure_count, 1)
  assert.equal(retryRow.attempts, 2)
  assert.equal(retryRow.retries, 1)
  assert.deepEqual(retryRow.failure_reasons, ['internal_retry_timeout'])
  assert.equal(retryRow.first_pass, false)
  assert.equal(retryRow.equivalent_list_price, 1.65, 'ledger still records the counterfactual cost of the work')

  // Provider-caused failure followed by a successful retry IS billable when accepted.
  const provReq = await createReqOk(env, plaintext)
  const prId = provReq.request.request_id
  assert.equal((await jsonOf(await callReportReq(env, plaintext, prId, { outcome: 'error', failure_origin: 'provider', failure_reason: 'provider_503', resolved_model: MODEL_V4, tokens_in: 0, tokens_out: 0, cost_estimate_usd: 0, latency_ms: 30 }))).status, 201)
  assert.equal((await jsonOf(await callReportReq(env, plaintext, prId, { prompt_hash: PROMPT_HASH_2, resolved_model: MODEL_V4, tokens_in: 1_000_000, tokens_out: 0, latency_ms: 50 }))).status, 201)
  const provAccept = await jsonOf(await acceptReq(env, plaintext, prId))
  assert.equal(provAccept.status, 200, provAccept.text)
  assert.equal(provAccept.body.billable, true)
  assert.equal(provAccept.body.customer_price_usd, 10)
  const provRow = (await adminLedger(env, `?org_id=${ORG}`)).rows.find((r) => r.request_id === prId)
  assert.equal(provRow.completion_source, 'provider_retry')
  assert.equal(provRow.first_pass, false)
  assert.equal(provRow.equivalent_list_price, 1.65)
  assert.equal(provRow.customer_price_usd, 10)

  // Exactly one billable row across all six requests.
  const billable = await adminLedger(env, `?org_id=${ORG}&billable=true`)
  assert.equal(billable.rows.length, 1)
  assert.equal(billable.rows[0].request_id, prId)
  // Every non-success closed row has a reason and disposition in the customer projection.
  const all = await adminLedger(env, `?org_id=${ORG}`)
  assert.equal(all.rows.length, 6)
  for (const row of all.rows) {
    const view = customerRequestView(row)
    assert.ok(view.disposition && view.disposition_reason, `disposition + reason for ${row.acceptance_result}`)
    if (row.acceptance_result !== 'accepted') assert.ok(view.disposition.endsWith('_not_billable') || view.disposition === 'held_ceiling_not_billable')
  }
})

test('acceptance requires a successful final completion and an explicit authority decision (no fake 200s)', async () => {
  const env = makeEnv()
  const key = await issueKey(env)
  const p = key.plaintext_key

  // No calls at all -> cannot accept.
  const created = await createReqOk(env, p)
  const rid = created.request.request_id
  const noCalls = await jsonOf(await acceptReq(env, p, rid))
  assert.equal(noCalls.status, 409)
  assert.equal(noCalls.body.error, 'no_successful_completion')
  assert.equal((await adminLedger(env, `?org_id=${ORG}`)).rows.length, 0)

  // A failed call only -> cannot accept.
  assert.equal((await jsonOf(await callReportReq(env, p, rid, { outcome: 'error', failure_origin: 'provider', failure_reason: 'provider_500', resolved_model: MODEL_V4, tokens_in: 100, tokens_out: 0 }))).status, 201)
  const failedCall = await jsonOf(await acceptReq(env, p, rid))
  assert.equal(failedCall.status, 409)
  assert.equal(failedCall.body.error, 'no_successful_completion')
  assert.equal((await adminLedger(env, `?org_id=${ORG}`)).rows.length, 0)

  // Success then failure: the final call did not succeed -> cannot accept; close failed instead.
  const created2 = await createReqOk(env, p)
  const rid2 = created2.request.request_id
  assert.equal((await jsonOf(await callReportReq(env, p, rid2, { resolved_model: MODEL_V4, tokens_in: 1000, tokens_out: 0 }))).status, 201)
  assert.equal((await jsonOf(await callReportReq(env, p, rid2, { outcome: 'error', failure_origin: 'provider', failure_reason: 'provider_500', resolved_model: MODEL_V4, tokens_in: 100, tokens_out: 0 }))).status, 201)
  const lastFailed = await jsonOf(await acceptReq(env, p, rid2))
  assert.equal(lastFailed.status, 409)
  assert.equal(lastFailed.body.error, 'no_successful_completion')
  // HTTP 201 from a call report is never acceptance or billing.
  assert.equal((await adminLedger(env, `?org_id=${ORG}`)).rows.length, 0)
  const closeFailed = await jsonOf(await tenantReq(env, p, `/v1/requests/${rid2}/close`, { method: 'POST', body: { result: 'failed', reason: 'provider errors after partial success' } }))
  assert.equal(closeFailed.status, 200, closeFailed.text)
  assert.equal(closeFailed.body.acceptance_result, 'failed')
  assert.equal(closeFailed.body.billable, false)
})

// ---------------------------------------------------------------------------
// 6. Acceptance criterion 4 — idempotent replay
// ---------------------------------------------------------------------------

test('AC4 replaying the same idempotency key creates no duplicate request, row or billing', async () => {
  const db = openDb()
  const env = makeEnv({ db })
  const key = await issueKey(env)
  const p = key.plaintext_key

  const first = await jsonOf(await createReq(env, p, { idempotency_key: 'idem-replay-1', stage: 'research' }))
  assert.equal(first.status, 201, first.text)
  assert.equal(first.body.replayed, false)
  const rid = first.body.request.request_id

  // Same key + same payload -> replayed, same request, no new row.
  const replay = await jsonOf(await createReq(env, p, { idempotency_key: 'idem-replay-1', stage: 'research' }))
  assert.equal(replay.status, 200, replay.text)
  assert.equal(replay.body.replayed, true)
  assert.equal(replay.body.request.request_id, rid)
  assert.equal(replay.body.request.status, 'open')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM billing_request').get().n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_event').get().n, 1, 'replay writes no new event')

  // Same key + different payload -> 409 conflict, no new row.
  const conflict = await jsonOf(await createReq(env, p, { idempotency_key: 'idem-replay-1', stage: 'build' }))
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.error, 'idempotency_conflict')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM billing_request').get().n, 1)

  // Idempotency key is scoped per org: another org can use the same key.
  const org2 = await jsonOf(await adminReq(env, '/admin/api/orgs', { method: 'POST', body: { org_id: 'org_replay_2', name: 'Replay org', slug: 'replay-2' } }))
  assert.equal(org2.status, 201, org2.text)
  const key2 = await issueKey(env, { org_id: 'org_replay_2' })
  const otherOrg = await jsonOf(await createReq(env, key2.plaintext_key, { idempotency_key: 'idem-replay-1', stage: 'research' }))
  assert.equal(otherOrg.status, 201, otherOrg.text)
  assert.notEqual(otherOrg.body.request.request_id, rid)

  // Record a call (with call_ref replay) and accept; retrying accept does not add a row.
  const plan = (await jsonOf(await callPlanReq(env, p, rid, { prompt_hash: PROMPT_HASH }))).body.plan
  const callBody = { call_ref: 'call-ref-1', role: 'builder', prompt_hash: PROMPT_HASH, tokens_in: 1_000_000, tokens_out: 1_000_000, resolved_model: MODEL_V4, outcome: 'ok', gateway_log_id: 'gw-replay-1', cache_key: plan.cache_key, cost_estimate_usd: 4.8, cost_actual_usd: 4.0, latency_ms: 100 }
  const call1 = await jsonOf(await tenantReq(env, p, `/v1/requests/${rid}/calls`, { method: 'POST', body: callBody }))
  assert.equal(call1.status, 201, call1.text)
  const callReplay = await jsonOf(await tenantReq(env, p, `/v1/requests/${rid}/calls`, { method: 'POST', body: callBody }))
  assert.equal(callReplay.status, 200, callReplay.text)
  assert.equal(callReplay.body.replayed, true)
  assert.equal(callReplay.body.call.seq, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_call WHERE request_id=?').get(rid).n, 1)
  const callConflict = await jsonOf(await tenantReq(env, p, `/v1/requests/${rid}/calls`, { method: 'POST', body: { ...callBody, tokens_out: 5 } }))
  assert.equal(callConflict.status, 409)
  assert.equal(callConflict.body.error, 'call_conflict')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_call WHERE request_id=?').get(rid).n, 1)

  const accept1 = await jsonOf(await acceptReq(env, p, rid))
  assert.equal(accept1.status, 200, accept1.text)
  assert.equal(accept1.body.replayed, false)
  const acceptReplay = await jsonOf(await acceptReq(env, p, rid))
  assert.equal(acceptReplay.status, 200, acceptReplay.text)
  assert.equal(acceptReplay.body.replayed, true)
  assert.equal(acceptReplay.body.ledger_id, accept1.body.ledger_id)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_ledger WHERE request_id=?').get(rid).n, 1)

  // Replaying request creation after acceptance still returns the closed state; no new row.
  const replayAfter = await jsonOf(await createReq(env, p, { idempotency_key: 'idem-replay-1', stage: 'research' }))
  assert.equal(replayAfter.status, 200, replayAfter.text)
  assert.equal(replayAfter.body.replayed, true)
  assert.equal(replayAfter.body.request.request_id, rid)
  assert.equal(replayAfter.body.request.status, 'closed')
  assert.equal(replayAfter.body.request.acceptance_result, 'accepted')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM billing_request WHERE org_id=?').get(ORG).n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_ledger WHERE request_id=? AND billable=1').get(rid).n, 1)
  // The other org is unaffected.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_ledger WHERE org_id=?').get('org_replay_2').n, 0)

  // A duplicate request idempotency key with a different body while closed is still a conflict.
  const lateConflict = await jsonOf(await createReq(env, p, { idempotency_key: 'idem-replay-1', stage: 'review' }))
  assert.equal(lateConflict.status, 409)
  assert.equal(lateConflict.body.error, 'idempotency_conflict')
})

// ---------------------------------------------------------------------------
// 7. Acceptance criterion 5 — config change in flight, pinned version, one audit row
// ---------------------------------------------------------------------------

test('AC5 config change mid-flight: in-flight request keeps its pinned version and quoted price; next request gets the new version; one audit row per change', async () => {
  const db = openDb()
  const env = makeEnv({ db })
  const key = await issueKey(env)
  const p = key.plaintext_key

  // Request A is created at config version 1 and stays open.
  const reqA = await createReqOk(env, p, { idempotency_key: 'idem-ac5-a' })
  const aId = reqA.request.request_id
  assert.equal(reqA.request.config_version, 1)
  assert.equal(reqA.request.quoted_price_usd, 10)
  const planA0 = (await jsonOf(await callPlanReq(env, p, aId, { prompt_hash: PROMPT_HASH }))).body.plan
  assert.equal(planA0.model, MOE_MODEL, 'pinned v1 routes builder to the MoE model')

  // Change a middleware variable while request A is in flight: route builder to a concrete model.
  const change = await jsonOf(await adminReq(env, '/admin/api/config', {
    method: 'POST',
    actor: 'ops@example',
    body: { key: 'router.model.builder', scope: 'global', value: MODEL_V4, reason: 'route builder to deepseek-v4-pro for this experiment' },
  }))
  assert.equal(change.status, 200, change.text)
  assert.equal(change.body.config_version, 2)
  assert.equal(change.body.previous_value, MOE_MODEL)
  assert.equal(change.body.new_value, MODEL_V4)
  assert.equal(change.body.actor, 'ops@example')
  assert.equal(typeof change.body.audit_id, 'string')

  // Exactly one immutable config audit row for this change (who/when/prev/new/reason).
  const audit = await jsonOf(await adminReq(env, '/admin/api/config/audit'))
  assert.equal(audit.body.audit.length, 1)
  assert.equal(audit.body.audit[0].version, 2)
  assert.equal(audit.body.audit[0].key, 'router.model.builder')
  assert.equal(audit.body.audit[0].scope, 'global')
  assert.equal(audit.body.audit[0].previous_value, MOE_MODEL)
  assert.equal(audit.body.audit[0].new_value, MODEL_V4)
  assert.equal(audit.body.audit[0].actor, 'ops@example')
  assert.equal(audit.body.audit[0].reason, 'route builder to deepseek-v4-pro for this experiment')
  assert.equal(audit.body.audit[0].version, 2)
  const cfg = await jsonOf(await adminReq(env, '/admin/api/config'))
  assert.equal(cfg.body.config_version, 2)
  assert.equal(cfg.body.audit_rows, 1)
  assert.equal(cfg.body.values.find((v) => v.key === 'router.model.builder').value, MODEL_V4)

  // In-flight request A keeps v1: call-plan still routes through the MoE model, and its
  // recorded call/ledger stay pinned to config_version 1.
  const planA1 = (await jsonOf(await callPlanReq(env, p, aId, { prompt_hash: PROMPT_HASH_2 }))).body.plan
  assert.equal(planA1.model, MOE_MODEL, 'in-flight request keeps the model route pinned at creation')
  assert.equal(planA1.config_version, 1)
  const reportA = await jsonOf(await callReportReq(env, p, aId, { prompt_hash: PROMPT_HASH_2, resolved_model: MODEL_V4, tokens_in: 1_000_000, tokens_out: 0, gateway_log_id: 'gw-a' }))
  assert.equal(reportA.status, 201, reportA.text)
  const acceptA = await jsonOf(await acceptReq(env, p, aId))
  assert.equal(acceptA.status, 200, acceptA.text)
  assert.equal(acceptA.body.billable, true)
  const rowA = (await adminLedger(env, `?org_id=${ORG}&request_id=${aId}`)).rows[0]
  assert.equal(rowA.config_version, 1, 'the ledger records the pinned version, not the current one')
  assert.equal(rowA.internal_calls[0].model, MOE_MODEL)
  assert.equal(rowA.quoted_price_usd, 10)

  // Next request B gets config version 2 and the new route; a concrete model needs no resolved_model.
  const reqB = await createReqOk(env, p, { idempotency_key: 'idem-ac5-b' })
  const bId = reqB.request.request_id
  assert.equal(reqB.request.config_version, 2)
  const planB = (await jsonOf(await callPlanReq(env, p, bId, { prompt_hash: PROMPT_HASH }))).body.plan
  assert.equal(planB.model, MODEL_V4)
  assert.equal(planB.config_version, 2)
  const reportB = await jsonOf(await callReportReq(env, p, bId, { model: undefined, resolved_model: undefined, tokens_in: 1_000_000, tokens_out: 0, gateway_log_id: 'gw-b' }))
  assert.equal(reportB.status, 201, reportB.text)
  const acceptB = await jsonOf(await acceptReq(env, p, bId))
  assert.equal(acceptB.status, 200, acceptB.text)
  assert.equal(acceptB.body.billable, true)
  const rowB = (await adminLedger(env, `?org_id=${ORG}&request_id=${bId}`)).rows[0]
  assert.equal(rowB.config_version, 2)
  assert.equal(rowB.internal_calls[0].model, MODEL_V4)
  assert.equal(rowB.internal_calls[0].resolved_model, null)
  assert.equal(rowB.internal_cost_actual, 1.65, '1M input tokens at deepseek-v4-pro input rate, priced from the routed concrete model')
  assert.equal(rowB.equivalent_list_price, 1.65)

  // Price change in flight: request C is quoted 10.00 at v2; after a price change to 12.50,
  // C keeps 10.00 and pays 10.00; the next request D is quoted 12.50.
  const reqC = await createReqOk(env, p, { idempotency_key: 'idem-ac5-c' })
  const cId = reqC.request.request_id
  assert.equal(reqC.request.quoted_price_usd, 10)
  const priceChange = await jsonOf(await adminReq(env, '/admin/api/config', {
    method: 'POST',
    actor: 'ops@example',
    body: { key: 'pricing.request_class.usd', scope: 'request_class:standard', value: '12.50', reason: 'new standard price' },
  }))
  assert.equal(priceChange.status, 200, priceChange.text)
  assert.equal(priceChange.body.config_version, 3)
  assert.equal(priceChange.body.previous_value, '10.00')
  assert.equal(priceChange.body.new_value, '12.50')
  const reqD = await createReqOk(env, p, { idempotency_key: 'idem-ac5-d' })
  assert.equal(reqD.request.quoted_price_usd, 12.5)
  assert.equal(reqD.request.config_version, 3)
  assert.equal((await jsonOf(await callReportReq(env, p, cId, { resolved_model: MODEL_V4, tokens_in: 1_000_000, tokens_out: 0, gateway_log_id: 'gw-c' }))).status, 201)
  const acceptC = await jsonOf(await acceptReq(env, p, cId))
  assert.equal(acceptC.status, 200, acceptC.text)
  assert.equal(acceptC.body.billable, true)
  assert.equal(acceptC.body.customer_price_usd, 10, 'in-flight request pays the price quoted when it was created')
  assert.equal(acceptC.body.quoted_price_usd, 10)
  const rowC = (await adminLedger(env, `?org_id=${ORG}&request_id=${cId}`)).rows[0]
  assert.equal(rowC.config_version, 2)
  assert.equal(rowC.customer_price_usd, 10)
  assert.equal((await jsonOf(await callReportReq(env, p, reqD.request.request_id, { resolved_model: MODEL_V4, tokens_in: 1_000_000, tokens_out: 0, gateway_log_id: 'gw-d' }))).status, 201)
  const acceptD = await jsonOf(await acceptReq(env, p, reqD.request.request_id))
  assert.equal(acceptD.status, 200, acceptD.text)
  assert.equal(acceptD.body.customer_price_usd, 12.5)

  // Audit rows: one per change (2 config changes -> 2 rows; the route change and the price change).
  const auditAfter = await jsonOf(await adminReq(env, '/admin/api/config/audit'))
  assert.equal(auditAfter.body.audit.length, 2)
  assert.equal(auditAfter.body.audit.filter((row) => row.key === 'pricing.request_class.usd').length, 1)
  assert.equal(auditAfter.body.audit.filter((row) => row.key === 'router.model.builder').length, 1)
  // Snapshot for pinned version 1 is unchanged by later changes.
  const snap1 = db.prepare("SELECT value FROM middleware_config_snapshot WHERE version=1 AND key='router.model.builder' AND scope='global'").get()
  assert.equal(snap1.value, MOE_MODEL)
  const snap2 = db.prepare("SELECT value FROM middleware_config_snapshot WHERE version=2 AND key='router.model.builder' AND scope='global'").get()
  assert.equal(snap2.value, MODEL_V4)
})

test('config writes reject unknown keys, wrong types, bad scopes, missing reasons and no-ops; non-admin callers are refused', async () => {
  const db = openDb()
  const env = makeEnv({ db })
  const key = await issueKey(env)
  const p = key.plaintext_key

  const expect400 = async (body, error, actor) => {
    const res = await jsonOf(await adminReq(env, '/admin/api/config', { method: 'POST', body, actor }))
    assert.equal(res.status, 400, `${JSON.stringify(body)} -> ${res.text}`)
    assert.equal(res.body.error, error, res.text)
  }
  await expect400({ key: 'router.temperature', value: 0.2 }, 'reason_required')
  await expect400({ key: 'router.temperature', value: 0.2, reason: '   ' }, 'reason_required')
  await expect400({ key: 'router.unknown.thing', value: 'x', reason: 'try unknown' }, 'unknown_config_key')
  await expect400({ key: 'router.temperature', value: 9, reason: 'out of range' }, 'validation_failed')
  await expect400({ key: 'router.temperature', value: 'hot', reason: 'wrong type' }, 'validation_failed')
  await expect400({ key: 'router.model.builder', value: 'gpt-unknown', reason: 'bad model' }, 'validation_failed')
  await expect400({ key: 'request.max_attempts', scope: 'request_class:standard', value: 2.5, reason: 'not an int' }, 'validation_failed')
  await expect400({ key: 'cache.tenant_scoped', scope: 'global', value: false, reason: 'try to disable tenant scoping' }, 'validation_failed')
  await expect400({ key: 'request.max_attempts', scope: 'org:org_default', value: 2, reason: 'wrong scope kind' }, 'invalid_scope')
  await expect400({ key: 'request.max_attempts', scope: 'request_class:nope', value: 2, reason: 'unknown class' }, 'invalid_scope')
  await expect400({ key: 'router.temperature', value: 0, reason: 'same as current' }, 'config_unchanged')
  // Nothing was written by the refused attempts.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM middleware_config_version').get().n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM middleware_config_audit').get().n, 0)

  // Non-admin callers cannot change config (separate admin boundary).
  const withTenant = await tenantReq(env, p, '/admin/api/config', { method: 'POST', body: { key: 'router.temperature', value: 0.4, reason: 'tenant should not' } })
  assert.equal(withTenant.status, 401)
  const withFindings = await call(env, '/admin/api/config', { method: 'POST', bearer: FINDINGS_TOKEN, body: { key: 'router.temperature', value: 0.4, reason: 'findings token should not' } })
  assert.equal(withFindings.status, 401)
  const withHost = await hostReq(env, '/admin/api/config', { method: 'POST', body: { key: 'router.temperature', value: 0.4, reason: 'host token should not' } })
  assert.equal(withHost.status, 401)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM middleware_config_version').get().n, 1)

  // Valid typed changes actually work (per_org and per_request_class scopes; boolean; money).
  const orgCap = await jsonOf(await adminReq(env, '/admin/api/config', { method: 'POST', body: { key: 'org.max_containers', scope: `org:${ORG}`, value: 2, reason: 'cap org containers at 2' } }))
  assert.equal(orgCap.status, 200, orgCap.text)
  assert.equal(orgCap.body.config_version, 2)
  const classCap = await jsonOf(await adminReq(env, '/admin/api/config', { method: 'POST', body: { key: 'request.max_attempts', scope: 'request_class:standard', value: 5, reason: 'allow more attempts on standard' } }))
  assert.equal(classCap.status, 200, classCap.text)
  const boolChange = await jsonOf(await adminReq(env, '/admin/api/config', { method: 'POST', body: { key: 'router.temperature', value: 'false', reason: 'not a boolean for temperature' } }))
  assert.equal(boolChange.status, 400)
  const gatewayChange = await jsonOf(await adminReq(env, '/admin/api/config', { method: 'POST', body: { key: 'gateway.cache_ttl_seconds', value: 60, reason: 'enable gateway cache' } }))
  assert.equal(gatewayChange.status, 200, gatewayChange.text)
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/config/audit'))).body.audit.length, 3)
  // Org override takes effect on the next request: containers 3 > min(4,2) -> held.
  const capRes = await jsonOf(await createReq(env, p, { containers_used: 3, idempotency_key: 'idem-orgcap' }))
  assert.equal(capRes.status, 409, capRes.text)
  assert.equal(capRes.body.ok, false)
  assert.equal(capRes.body.error, 'held_at_class_ceiling')
  assert.equal(capRes.body.held, true)
  assert.equal(capRes.body.request.status, 'closed', 'declared containers over the org cap hold immediately')
  assert.equal(capRes.body.request.blocker, 'class_ceiling:containers')
  assert.equal(capRes.body.request.billable, false)
  assert.equal(capRes.body.request.customer_price_usd, 0)
})

// ---------------------------------------------------------------------------
// 8. Acceptance criterion 6 — revocation takes effect on the next request; ledger intact
// ---------------------------------------------------------------------------

test('AC6 revoking a key rejects the next request at auth immediately and leaves the ledger untouched', async () => {
  const db = openDb()
  const env = makeEnv({ db })
  const key = await issueKey(env)
  const p = key.plaintext_key
  await seedAcceptedRequest(env, p)
  const ledgerBefore = db.prepare('SELECT * FROM request_ledger ORDER BY ledger_id').all()
  const ledgerExportBefore = (await jsonOf(await adminReq(env, '/admin/api/ledger/export.json?include_superseded=true'))).body
  assert.equal(ledgerBefore.length, 1)
  const keyBefore = (await jsonOf(await adminReq(env, '/admin/api/keys'))).body.keys.find((k) => k.key_id === key.key_id)
  const auditBefore = db.prepare('SELECT COUNT(*) AS n FROM admin_audit').get().n

  // Revoke; the audit row records who/when/why.
  const revoke = await jsonOf(await adminReq(env, '/admin/api/keys/' + key.key_id + '/revoke', { method: 'POST', actor: 'ops@example', body: { reason: 'suspected key exposure' } }))
  assert.equal(revoke.status, 200, revoke.text)
  assert.equal(revoke.body.key_id, key.key_id)
  assert.equal(revoke.body.revoked_at !== null, true)
  assert.equal(revoke.body.already_revoked, false)
  const revokeAudit = db.prepare("SELECT * FROM admin_audit WHERE action='key.revoke'").get()
  assert.equal(revokeAudit.actor, 'ops@example')
  assert.equal(revokeAudit.reason, 'suspected key exposure')
  assert.equal(revokeAudit.target_id, key.key_id)
  assert.equal(revokeAudit.detail_json.includes(p), false, 'audit never contains plaintext')

  // Next request is rejected at auth immediately (no cache window): usage, create, read.
  for (const [path, method] of [['/v1/usage', 'GET'], ['/v1/requests', 'POST'], ['/v1/requests/req_does_not_matter', 'GET'], ['/v1/requests/req_does_not_matter/accept', 'POST']]) {
    const res = await jsonOf(await tenantReq(env, p, path, { method, body: method === 'POST' ? {} : undefined }))
    assert.equal(res.status, 401, `${method} ${path} -> ${res.text}`)
    assert.equal(res.body.error, 'unauthorized')
    assert.equal(res.body.reason, 'api_key_revoked')
  }
  // The key row itself is the only thing that changed: last_used_at was not advanced by a
  // rejected attempt, and the ledger is byte-for-byte unchanged.
  const keyAfter = (await jsonOf(await adminReq(env, '/admin/api/keys'))).body.keys.find((k) => k.key_id === key.key_id)
  assert.equal(keyAfter.revoked_at !== null, true)
  assert.equal(keyAfter.last_used_at, keyBefore.last_used_at)
  assert.deepEqual(db.prepare('SELECT * FROM request_ledger ORDER BY ledger_id').all(), ledgerBefore)
  const ledgerExportAfter = (await jsonOf(await adminReq(env, '/admin/api/ledger/export.json?include_superseded=true'))).body
  assert.deepEqual(ledgerExportAfter.rows, ledgerExportBefore.rows)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM admin_audit').get().n, auditBefore + 1, 'only the key.revoke audit row was added')

  // Revoking again is idempotent: no second audit row, same revoked_at.
  const again = await jsonOf(await adminReq(env, '/admin/api/keys/' + key.key_id + '/revoke', { method: 'POST', body: { reason: 'retry' } }))
  assert.equal(again.status, 200)
  assert.equal(again.body.already_revoked, true)
  assert.equal(again.body.revoked_at, revoke.body.revoked_at)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM admin_audit').get().n, auditBefore + 1)

  // A second, unrevoked key for the same org still works; revocation is per key.
  const key2 = await issueKey(env, { label: 'second key' })
  const usage2 = await jsonOf(await tenantReq(env, key2.plaintext_key, '/v1/usage'))
  assert.equal(usage2.status, 200)
  assert.equal(usage2.body.summary.requests_total, 1, 'the old billable row is still visible and unchanged')
  // Revoking an unknown key -> 404.
  const missing = await jsonOf(await adminReq(env, '/admin/api/keys/key_missing/revoke', { method: 'POST', body: { reason: 'x' } }))
  assert.equal(missing.status, 404)
  assert.equal(missing.body.error, 'key_not_found')
})

// ---------------------------------------------------------------------------
// 9. Acceptance criterion 7 — no UPDATE/DELETE path to the ledger; corrections append
// ---------------------------------------------------------------------------

test('AC7 no exposed API path can UPDATE or DELETE ledger rows; corrections append superseding revisions', async () => {
  const db = openDb()
  const env = makeEnv({ db })
  const key = await issueKey(env)
  const p = key.plaintext_key
  const { rid } = await seedAcceptedRequest(env, p)
  const before = db.prepare('SELECT * FROM request_ledger ORDER BY ledger_id').all()
  assert.equal(before.length, 1)
  const jsonBefore = JSON.stringify(before)

  // Every exposed path that touches ledger/request resources refuses non-append methods.
  const attempts = [
    ['/admin/api/ledger', 'PATCH', 405, adminReq],
    ['/admin/api/ledger', 'PUT', 405, adminReq],
    ['/admin/api/ledger', 'DELETE', 405, adminReq],
    ['/admin/api/ledger', 'POST', 405, adminReq],
    [`/admin/api/ledger/${rid}`, 'PATCH', 405, adminReq],
    [`/admin/api/ledger/${rid}`, 'PUT', 405, adminReq],
    [`/admin/api/ledger/${rid}`, 'DELETE', 405, adminReq],
    [`/admin/api/ledger/${rid}`, 'POST', 405, adminReq],
    [`/admin/api/ledger/${rid}/reconcile`, 'GET', 405, adminReq],
    [`/admin/api/ledger/${rid}/reconcile`, 'PUT', 405, adminReq],
    [`/admin/api/ledger/${rid}/reconcile`, 'PATCH', 405, adminReq],
    [`/admin/api/ledger/${rid}/reconcile`, 'DELETE', 405, adminReq],
    ['/admin/api/ledger/export.json', 'POST', 405, adminReq],
    ['/admin/api/ledger/export.json', 'DELETE', 405, adminReq],
    ['/v1/usage', 'POST', 405, (e, path, o) => tenantReq(e, p, path, o)],
    ['/v1/usage', 'PUT', 405, (e, path, o) => tenantReq(e, p, path, o)],
    ['/v1/usage', 'PATCH', 405, (e, path, o) => tenantReq(e, p, path, o)],
    ['/v1/usage', 'DELETE', 405, (e, path, o) => tenantReq(e, p, path, o)],
    [`/v1/requests/${rid}`, 'PATCH', 405, (e, path, o) => tenantReq(e, p, path, o)],
    [`/v1/requests/${rid}`, 'PUT', 405, (e, path, o) => tenantReq(e, p, path, o)],
    [`/v1/requests/${rid}`, 'DELETE', 405, (e, path, o) => tenantReq(e, p, path, o)],
    [`/v1/requests/${rid}`, 'POST', 405, (e, path, o) => tenantReq(e, p, path, o)],
    [`/v1/requests/${rid}/accept`, 'DELETE', 405, (e, path, o) => tenantReq(e, p, path, o)],
    [`/v1/requests/${rid}/accept`, 'PUT', 405, (e, path, o) => tenantReq(e, p, path, o)],
    [`/v1/requests/${rid}/calls`, 'DELETE', 405, (e, path, o) => tenantReq(e, p, path, o)],
    [`/v1/requests/${rid}/close`, 'GET', 405, (e, path, o) => tenantReq(e, p, path, o)],
    ['/v1/requests', 'DELETE', 405, (e, path, o) => tenantReq(e, p, path, o)],
    // Admin token does not open tenant routes, and tenant keys do not open admin routes.
    [`/v1/requests/${rid}`, 'DELETE', 401, adminReq],
    [`/admin/api/ledger/${rid}`, 'DELETE', 401, (e, path, o) => tenantReq(e, p, path, o)],
  ]
  for (const [path, method, expected, fn] of attempts) {
    const res = await jsonOf(await fn(env, path, { method, body: method === 'GET' ? undefined : { billable: false } }))
    assert.equal(res.status, expected, `${method} ${path} -> ${res.status} ${res.text}`)
  }
  // Unknown/legacy routes never reach the ledger either.
  const legacy = await jsonOf(await call(env, `/api/ledger/${rid}`, { method: 'DELETE', bearer: FINDINGS_TOKEN }))
  assert.equal(legacy.status, 404)
  const legacyAdmin = await jsonOf(await call(env, `/api/findings/${rid}`, { method: 'DELETE', bearer: ADMIN_TOKEN }))
  assert.equal(legacyAdmin.status, 401)
  // Direct SQL attacks fail on the DB trigger.
  assert.throws(() => db.prepare('UPDATE request_ledger SET billable=0 WHERE request_id=?').run(rid), /request_ledger_append_only/)
  assert.throws(() => db.prepare('DELETE FROM request_ledger WHERE request_id=?').run(rid), /request_ledger_append_only/)
  // Nothing changed anywhere.
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM request_ledger ORDER BY ledger_id').all()), jsonBefore)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_ledger').get().n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_ledger_effective').get().n, 1)

  // Corrections are NEW rows that supersede: reconciliation appends revision 2.
  const reconcile = await jsonOf(await adminReq(env, `/admin/api/ledger/${rid}/reconcile`, {
    method: 'POST',
    actor: 'ops@example',
    body: { internal_cost_actual_usd: 4.1, provider_invoice_ref: 'inv-2026-12-001', reason: 'provider invoice actual' },
  }))
  assert.equal(reconcile.status, 200, reconcile.text)
  assert.equal(reconcile.body.revision, 2)
  assert.equal(reconcile.body.supersedes_ledger_id, before[0].ledger_id)
  assert.equal(reconcile.body.internal_cost_actual, 4.1)
  assert.equal(reconcile.body.reconciliation_delta, -0.7)
  assert.equal(reconcile.body.reconciliation_source, 'provider_invoice')
  const rows = db.prepare('SELECT * FROM request_ledger WHERE request_id=? ORDER BY revision').all(rid)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].ledger_id, before[0].ledger_id, 'revision 1 row is untouched')
  assert.equal(rows[1].revision, 2)
  assert.equal(rows[1].supersedes_ledger_id, rows[0].ledger_id)
  assert.equal(rows[1].billable, 1)
  assert.equal(rows[1].customer_price_usd, 10)
  assert.equal(rows[1].quoted_price_usd, 10)
  // Effective view: still exactly one effective row per request, now revision 2.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_ledger_effective WHERE request_id=?').get(rid).n, 1)
  const eff = db.prepare('SELECT * FROM request_ledger_effective WHERE request_id=?').get(rid)
  assert.equal(eff.revision, 2)
  assert.equal(eff.ledger_id, rows[1].ledger_id)
  assert.equal(eff.internal_cost_actual, 4.1)
  // Admin reads expose both revisions while billing reads stay effective-only.
  const one = await jsonOf(await adminReq(env, `/admin/api/ledger/${rid}`))
  assert.equal(one.body.effective.revision, 2)
  assert.equal(one.body.revisions.length, 2)
  assert.equal((await adminLedger(env, `?org_id=${ORG}`)).rows.length, 1)
  assert.equal((await adminLedger(env, `?org_id=${ORG}`)).rows[0].revision, 2)
  assert.equal((await adminLedger(env, `?org_id=${ORG}&include_superseded=true`)).rows.length, 2)
  // Customer view is built from the effective row and stays one request.
  const view = await jsonOf(await tenantReq(env, p, '/v1/usage'))
  assert.equal(view.body.requests.length, 1)
  assert.equal(view.body.requests[0].customer_price_usd, 10)
  assert.equal(view.body.requests[0].revision, 2)

  // A reconciliation that tries to change billing truth via the API is not possible: only
  // cost fields are accepted; billable/customer price are copied. And the DB trigger blocks
  // any attempt to append a superseding row that changes them (direct SQL check).
  const columns = db.prepare('PRAGMA table_info(request_ledger)').all().map((row) => row.name)
  const effRow = db.prepare('SELECT * FROM request_ledger_effective WHERE request_id=?').get(rid)
  const evil = { ...effRow, ledger_id: 'led_evil', revision: 3, supersedes_ledger_id: effRow.ledger_id, billable: 0, customer_price_usd: 0 }
  assert.throws(
    () => db.prepare(`INSERT INTO request_ledger (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`).run(...columns.map((c) => evil[c] ?? null)),
    /request_ledger_supersede_changes_billing_truth/,
  )
  // Reconcile validation errors never write a row.
  const badReconcile = [
    [{ internal_cost_actual_usd: 5, provider_invoice_ref: 'x' }, 400, 'reason_required'],
    [{ reason: 'no amount' }, 400, 'validation_failed'],
    [{ reason: 'both', internal_cost_actual_usd: 5, actuals: [{ seq: 1, cost_actual_usd: 5 }] }, 400, 'validation_failed'],
    [{ reason: 'negative', internal_cost_actual_usd: -1 }, 400, 'validation_failed'],
    [{ reason: 'missing call', actuals: [{ seq: 9, cost_actual_usd: 1 }] }, 400, 'reconciliation_incomplete'],
  ]
  for (const [body, status, error] of badReconcile) {
    const res = await jsonOf(await adminReq(env, `/admin/api/ledger/${rid}/reconcile`, { method: 'POST', body }))
    assert.equal(res.status, status, `${JSON.stringify(body)} -> ${res.text}`)
    assert.equal(res.body.error, error, res.text)
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_ledger WHERE request_id=?').get(rid).n, 2, 'no row written by invalid reconciliations')
  const unknownReconcile = await jsonOf(await adminReq(env, '/admin/api/ledger/req_missing/reconcile', { method: 'POST', body: { reason: 'x', internal_cost_actual_usd: 1 } }))
  assert.equal(unknownReconcile.status, 404)
  assert.equal(unknownReconcile.body.error, 'ledger_not_found')
})

// ---------------------------------------------------------------------------
// 10. Acceptance criterion 8 — customer view vs CSV/JSON exports reconcile exactly
// ---------------------------------------------------------------------------

function assertCsvMatchesView(csvText, view) {
  const lines = csvText.split('\n')
  assert.deepEqual(lines[0].split(','), CUSTOMER_EXPORT_COLUMNS, 'CSV header equals the customer export columns')
  const rows = parseCsv(csvText)
  assert.equal(rows.length, view.requests.length, 'CSV row count equals view request count')
  view.requests.forEach((entry, index) => {
    for (const column of CUSTOMER_EXPORT_COLUMNS) {
      const expected = entry[column]
      // CSV serialization neutralizes formula-leading text cells (m6); numbers/booleans are
      // never text-neutralized.
      const expectedText = expected === null || expected === undefined
        ? ''
        : (typeof expected === 'number' || typeof expected === 'boolean' ? String(expected) : neutralizeCsvFormula(String(expected)))
      assert.equal(rows[index][column], expectedText, `CSV ${column} for row ${index} (${entry.request_id})`)
    }
  })
}

test('AC8 customer and admin CSV/JSON exports reconcile exactly to the customer view', async () => {
  const db = openDb()
  const env = makeEnv({ db })
  const keyA = await issueKey(env, { label: 'org A authority' })
  const pA = keyA.plaintext_key

  // Add a second request class with its own price/ceilings (config version 2/3) so the
  // customer summary's by-class counts and cross-class pricing are exercised.
  const classCreated = await jsonOf(await adminReq(env, '/admin/api/request-classes', { method: 'POST', body: { id: 'extended', display_name: 'Extended request', description: 'Higher context ceiling and price' } }))
  assert.equal(classCreated.status, 201, classCreated.text)
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/config', { method: 'POST', body: { key: 'request.context_ceiling_tokens', scope: 'request_class:extended', value: 2000000, reason: 'extended context ceiling' } }))).status, 200)
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/config', { method: 'POST', body: { key: 'pricing.request_class.usd', scope: 'request_class:extended', value: '25.00', reason: 'extended price' } }))).status, 200)

  // Org A: accepted billable standard, accepted billable extended, rejected, failed, held.
  const aStd = await seedAcceptedRequest(env, pA)
  const aExt = await seedAcceptedRequest(env, pA, { request_class: 'extended', call: { cost_actual_usd: 6.0, cost_estimate_usd: 6.2, tokens_in: 1_000_000, tokens_out: 1_000_000 }, accept: { rework_count: 1 } })

  const rejectedReq = await createReqOk(env, pA, { idempotency_key: 'idem-ac8-rej' })
  assert.equal((await jsonOf(await callReportReq(env, pA, rejectedReq.request.request_id, { tokens_in: 100_000, tokens_out: 50_000, cost_actual_usd: 0.2, cost_estimate_usd: 0.21, resolved_model: MODEL_V4 }))).status, 201)
  assert.equal((await jsonOf(await rejectReq(env, pA, rejectedReq.request.request_id, { reason: 'evidence section missing' }))).status, 200)

  const failedReq = await createReqOk(env, pA, { idempotency_key: 'idem-ac8-fail' })
  for (let i = 0; i < 3; i += 1) {
    const r = await jsonOf(await callReportReq(env, pA, failedReq.request.request_id, { outcome: 'error', failure_origin: 'provider', failure_reason: 'provider_503', resolved_model: MODEL_V4, tokens_in: 10, tokens_out: 0, latency_ms: 5 }))
    assert.equal(r.status, 201)
  }
  const heldReq = await createReqOk(env, pA, { idempotency_key: 'idem-ac8-held' })
  assert.equal((await jsonOf(await callPlanReq(env, pA, heldReq.request.request_id, { context_tokens: 1500000 }))).status, 409)

  // Org B: one accepted billable request, proving tenant scoping in both view and exports.
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/orgs', { method: 'POST', body: { org_id: 'org_export_b', name: 'Export org B', slug: 'export-b' } }))).status, 201)
  const keyB = await issueKey(env, { org_id: 'org_export_b', label: 'org B authority' })
  const pB = keyB.plaintext_key
  const bReq = await seedAcceptedRequest(env, pB)

  // --- Customer view (org A) ---
  const viewRes = await jsonOf(await tenantReq(env, pA, '/v1/usage'))
  assert.equal(viewRes.status, 200, viewRes.text)
  const view = viewRes.body
  assert.equal(view.requests.length, 5)
  assert.deepEqual(view.summary, {
    requests_total: 5,
    billable_requests: 2,
    non_billable_requests: 3,
    by_class: [
      { request_class: 'extended', requests: 1, billable_requests: 1 },
      { request_class: 'standard', requests: 4, billable_requests: 1 },
    ],
  })
  // Summary contains counts only: no dollar amounts, no counterfactual sums, no savings.
  assert.deepEqual(Object.keys(view.summary).sort(), ['billable_requests', 'by_class', 'non_billable_requests', 'requests_total'])
  for (const entry of view.summary.by_class) assert.deepEqual(Object.keys(entry).sort(), ['billable_requests', 'request_class', 'requests'])
  const summaryText = JSON.stringify(view.summary).toLowerCase()
  for (const word of ['usd', 'price', 'cost', 'savings', 'total_usd']) assert.equal(summaryText.includes(word), false, `summary must not contain ${word}`)
  // Only billable rows carry the counterfactual equivalent list price; it is never in the summary.
  const billableEntries = view.requests.filter((entry) => entry.billable)
  const nonBillableEntries = view.requests.filter((entry) => !entry.billable)
  assert.equal(billableEntries.length, 2)
  assert.ok(billableEntries.every((entry) => entry.equivalent_list_price_counterfactual === true && entry.equivalent_list_price_usd !== null && entry.equivalent_list_price_note === EQUIVALENT_LIST_PRICE_NOTE))
  assert.ok(nonBillableEntries.every((entry) => entry.equivalent_list_price_counterfactual === false && entry.equivalent_list_price_usd === null))
  assert.equal(nonBillableEntries.every((entry) => entry.customer_price_usd === 0 && entry.billable === false), true)
  const stdEntry = view.requests.find((entry) => entry.request_id === aStd.rid)
  const extEntry = view.requests.find((entry) => entry.request_id === aExt.rid)
  assert.equal(stdEntry.customer_price_usd, 10)
  assert.equal(stdEntry.equivalent_list_price_usd, 4.95)
  assert.equal(extEntry.customer_price_usd, 25)
  assert.equal(extEntry.equivalent_list_price_usd, 4.95)
  assert.equal(extEntry.rework_count, 1)
  assert.equal(extEntry.first_pass, false)
  assert.equal(view.requests.some((entry) => entry.request_id === bReq.rid), false, 'org A view never includes org B')

  // --- Customer JSON export reconciles exactly ---
  const exportJson = await jsonOf(await tenantReq(env, pA, '/v1/usage/export.json'))
  assert.equal(exportJson.status, 200, exportJson.text)
  assert.deepEqual(exportJson.body.requests, view.requests)
  assert.deepEqual(exportJson.body.summary, view.summary)
  assert.equal(exportJson.body.export.format, 'json')
  assert.equal(exportJson.body.export.schema, 'customer_usage_export@1')

  // --- Customer CSV export reconciles exactly ---
  const csvRes = await tenantReq(env, pA, '/v1/usage/export.csv')
  assert.equal(csvRes.status, 200)
  assert.match(csvRes.headers.get('content-type'), /text\/csv/)
  const csvText = await csvRes.text()
  assertCsvMatchesView(csvText, view)

  // Filters apply identically to view and export.
  const filteredView = (await jsonOf(await tenantReq(env, pA, '/v1/usage?request_class=extended'))).body
  assert.equal(filteredView.requests.length, 1)
  assert.equal(filteredView.summary.requests_total, 1)
  assertCsvMatchesView(await (await tenantReq(env, pA, '/v1/usage/export.csv?request_class=extended')).text(), filteredView)
  assert.deepEqual((await jsonOf(await tenantReq(env, pA, '/v1/usage/export.json?request_class=extended'))).body.requests, filteredView.requests)
  const rejectedView = (await jsonOf(await tenantReq(env, pA, '/v1/usage?acceptance_result=rejected'))).body
  assert.equal(rejectedView.requests.length, 1)
  assert.equal(rejectedView.requests[0].disposition_reason_code, 'rejected')

  // --- Admin export reconciles to the customer view for the same org ---
  const adminEffective = await adminLedger(env, `?org_id=${ORG}&include_superseded=false`)
  assert.equal(adminEffective.rows.length, view.requests.length)
  const adminById = new Map(adminEffective.rows.map((row) => [row.request_id, row]))
  for (const entry of view.requests) {
    const row = adminById.get(entry.request_id)
    assert.ok(row, `admin ledger has ${entry.request_id}`)
    assert.equal(row.billable, entry.billable)
    assert.equal(row.customer_price_usd, entry.customer_price_usd)
    assert.equal(row.quoted_price_usd, entry.quoted_price_usd)
    assert.equal(row.acceptance_result, entry.acceptance_result)
    assert.equal(row.latency_ms, entry.latency_ms)
    assert.equal(row.rework_count, entry.rework_count)
    assert.equal(row.equivalent_list_price, entry.equivalent_list_price_counterfactual ? entry.equivalent_list_price_usd : row.equivalent_list_price)
  }
  const adminJson = await jsonOf(await adminReq(env, `/admin/api/ledger/export.json?org_id=${ORG}`))
  assert.equal(adminJson.status, 200)
  assert.equal(adminJson.body.rows.length, 5)
  assert.deepEqual(adminJson.body.rows.map((r) => r.request_id).sort(), view.requests.map((e) => e.request_id).sort())
  assert.equal(adminJson.body.rows.some((r) => r.request_id === bReq.rid), false)
  const adminCsv = parseCsv(await (await adminReq(env, `/admin/api/ledger/export.csv?org_id=${ORG}`)).text())
  assert.equal(adminCsv.length, 5)
  assert.deepEqual(adminCsv.map((r) => r.request_id).sort(), view.requests.map((e) => e.request_id).sort())
  for (const row of adminCsv) {
    const entry = view.requests.find((e) => e.request_id === row.request_id)
    assert.equal(row.billable, String(entry.billable))
    assert.equal(Number(row.customer_price_usd), entry.customer_price_usd)
  }
  assert.equal(adminJson.body.rows.some((row) => row.gateway_log_ids !== undefined || row.internal_cost_actual !== undefined), true)

  // After a reconciliation revision, effective exports still reconcile to the customer view
  // (customer price/billable unchanged) while include_superseded shows the extra revision.
  const reconcile = await jsonOf(await adminReq(env, `/admin/api/ledger/${aStd.rid}/reconcile`, { method: 'POST', body: { internal_cost_actual_usd: 4.1, reason: 'invoice', provider_invoice_ref: 'inv-1' } }))
  assert.equal(reconcile.status, 200, reconcile.text)
  const viewAfter = (await jsonOf(await tenantReq(env, pA, '/v1/usage'))).body
  assert.equal(viewAfter.requests.find((e) => e.request_id === aStd.rid).customer_price_usd, 10)
  assert.equal(viewAfter.requests.find((e) => e.request_id === aStd.rid).revision, 2)
  assertCsvMatchesView(await (await tenantReq(env, pA, '/v1/usage/export.csv')).text(), viewAfter)
  assert.deepEqual((await jsonOf(await tenantReq(env, pA, '/v1/usage/export.json'))).body.requests, viewAfter.requests)
  const adminEffectiveAfter = await adminLedger(env, `?org_id=${ORG}`)
  assert.equal(adminEffectiveAfter.rows.length, 5)
  assert.equal(adminEffectiveAfter.rows.find((r) => r.request_id === aStd.rid).revision, 2)
  assert.equal(adminEffectiveAfter.rows.find((r) => r.request_id === aStd.rid).internal_cost_actual, 4.1)
  const adminAll = await adminLedger(env, `?org_id=${ORG}&include_superseded=true`)
  assert.equal(adminAll.rows.length, 6)
  assert.equal(adminAll.rows.filter((r) => r.request_id === aStd.rid).length, 2)

  // Org B sees only its own request in view and exports.
  const viewB = (await jsonOf(await tenantReq(env, pB, '/v1/usage'))).body
  assert.equal(viewB.requests.length, 1)
  assert.equal(viewB.requests[0].request_id, bReq.rid)
  assertCsvMatchesView(await (await tenantReq(env, pB, '/v1/usage/export.csv')).text(), viewB)
})

// ---------------------------------------------------------------------------
// 11. Acceptance criterion 9 — class ceiling hit stops with a named blocker and zero bill
// ---------------------------------------------------------------------------

test('AC9 class ceiling hit stops with a named blocker and zero bill; approved class change is logged and allows a higher ceiling', async () => {
  const db = openDb()
  const env = makeEnv({ db })
  const key = await issueKey(env)
  const p = key.plaintext_key

  // (a) Context ceiling via call-plan: blocked before execution; zero calls, zero bill.
  const r1 = await createReqOk(env, p, { idempotency_key: 'idem-ac9-a' })
  const r1Id = r1.request.request_id
  const heldPlan = await jsonOf(await callPlanReq(env, p, r1Id, { context_tokens: 1500000 }))
  assert.equal(heldPlan.status, 409, heldPlan.text)
  assert.equal(heldPlan.body.ok, false)
  assert.equal(heldPlan.body.error, 'held_at_class_ceiling')
  assert.equal(heldPlan.body.held, true)
  assert.equal(heldPlan.body.acceptance_result, 'held')
  assert.equal(heldPlan.body.blocker, 'class_ceiling:context_tokens')
  assert.deepEqual(heldPlan.body.block, { code: 'class_ceiling', dimension: 'context_tokens', limit: 1000000, requested: 1500000, blocker: 'class_ceiling:context_tokens' })
  assert.equal(heldPlan.body.billable, false)
  assert.equal(heldPlan.body.billable_reason, 'acceptance_result:held')
  assert.equal(heldPlan.body.customer_price_usd, 0)
  assert.equal(heldPlan.body.request.status, 'closed')
  assert.equal(heldPlan.body.request.acceptance_result, 'held')
  assert.equal(heldPlan.body.request.disposition, 'held_ceiling_not_billable')
  assert.equal(heldPlan.body.request.customer_price_usd, 0)
  const r1Row = (await adminLedger(env, `?request_id=${r1Id}`)).rows[0]
  assert.equal(r1Row.acceptance_result, 'held')
  assert.equal(r1Row.billable, false)
  assert.equal(r1Row.billable_reason, 'acceptance_result:held')
  assert.equal(r1Row.blocker, 'class_ceiling:context_tokens')
  assert.equal(r1Row.customer_price_usd, 0)
  assert.equal(r1Row.internal_calls_count, 0, 'the blocked call was never executed or recorded')
  assert.equal(r1Row.equivalent_list_price, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_call WHERE request_id=?').get(r1Id).n, 0)
  assert.equal((await jsonOf(await acceptReq(env, p, r1Id))).status, 409, 'a held request cannot be accepted later')

  // (b) Context ceiling via a direct call report is also refused (defense in depth).
  const r2 = await createReqOk(env, p, { idempotency_key: 'idem-ac9-b' })
  const r2Id = r2.request.request_id
  const heldReport = await jsonOf(await callReportReq(env, p, r2Id, { tokens_in: 1500000, tokens_out: 0, resolved_model: MODEL_V4, gateway_log_id: 'gw-should-not-record' }))
  assert.equal(heldReport.status, 409, heldReport.text)
  assert.equal(heldReport.body.ok, false)
  assert.equal(heldReport.body.error, 'held_at_class_ceiling')
  assert.equal(heldReport.body.held, true)
  assert.equal(heldReport.body.blocker, 'class_ceiling:context_tokens')
  assert.equal(heldReport.body.billable, false)
  assert.equal(heldReport.body.customer_price_usd, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_call WHERE request_id=?').get(r2Id).n, 0)

  // (c) Container ceiling: declared 5 > min(class 4, org 4); blocker named, zero bill.
  const r3 = await createReqOk(env, p, { idempotency_key: 'idem-ac9-c' })
  const heldContainers = await jsonOf(await callPlanReq(env, p, r3.request.request_id, { containers_used: 5 }))
  assert.equal(heldContainers.status, 409, heldContainers.text)
  assert.equal(heldContainers.body.ok, false)
  assert.equal(heldContainers.body.error, 'held_at_class_ceiling')
  assert.equal(heldContainers.body.held, true)
  assert.equal(heldContainers.body.blocker, 'class_ceiling:containers')
  assert.deepEqual(heldContainers.body.block, { code: 'class_ceiling', dimension: 'containers', limit: 4, requested: 5, blocker: 'class_ceiling:containers' })
  const r3Row = (await adminLedger(env, `?request_id=${r3.request.request_id}`)).rows[0]
  assert.equal(r3Row.containers_used, 5, 'the attempted peak is recorded alongside the blocker')
  assert.equal(r3Row.billable, false)
  assert.equal(r3Row.customer_price_usd, 0)

  // (d) Agent-slot ceiling: report with peak 9 > 8 holds with zero bill.
  const r4 = await createReqOk(env, p, { idempotency_key: 'idem-ac9-d' })
  const heldSlots = await jsonOf(await callReportReq(env, p, r4.request.request_id, { agent_slots_peak: 9, tokens_in: 1000, tokens_out: 0, resolved_model: MODEL_V4, latency_ms: 5 }))
  assert.equal(heldSlots.status, 409, heldSlots.text)
  assert.equal(heldSlots.body.ok, false)
  assert.equal(heldSlots.body.error, 'held_at_class_ceiling')
  assert.equal(heldSlots.body.held, true)
  assert.equal(heldSlots.body.blocker, 'class_ceiling:agent_slots')
  assert.equal(heldSlots.body.billable, false)

  // (e) Attempts ceiling: three successful calls reach the default max_attempts=3; a fourth
  // call is blocked by call-plan with a named blocker (no overage work, no bill).
  const r5 = await createReqOk(env, p, { idempotency_key: 'idem-ac9-e' })
  const r5Id = r5.request.request_id
  for (let i = 0; i < 3; i += 1) {
    const ok = await jsonOf(await callReportReq(env, p, r5Id, { prompt_hash: nextPrompt('attempts'), resolved_model: MODEL_V4, tokens_in: 1000, tokens_out: 0, gateway_log_id: `gw-att-${i}` }))
    assert.equal(ok.status, 201, ok.text)
  }
  const overAttempts = await jsonOf(await callPlanReq(env, p, r5Id, { prompt_hash: nextPrompt('attempts') }))
  assert.equal(overAttempts.status, 409, overAttempts.text)
  assert.equal(overAttempts.body.ok, false)
  assert.equal(overAttempts.body.error, 'held_at_class_ceiling')
  assert.equal(overAttempts.body.held, true)
  assert.equal(overAttempts.body.blocker, 'class_ceiling:attempts')
  assert.equal(overAttempts.body.block.limit, 3)
  assert.equal(overAttempts.body.block.requested, 4)
  const r5Row = (await adminLedger(env, `?request_id=${r5Id}`)).rows[0]
  assert.equal(r5Row.attempts, 3)
  assert.equal(r5Row.internal_calls_count, 3)
  assert.equal(r5Row.billable, false)
  assert.equal(r5Row.customer_price_usd, 0)
  assert.equal(r5Row.blocker, 'class_ceiling:attempts')

  // (f) Retries ceiling: change the class config (max_retries=1, max_attempts=5); after one
  // failed + one successful call the next call is blocked by the retry ceiling.
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/config', { method: 'POST', body: { key: 'request.max_attempts', scope: 'request_class:standard', value: 5, reason: 'allow five attempts for the retry test' } }))).status, 200)
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/config', { method: 'POST', body: { key: 'request.max_retries', scope: 'request_class:standard', value: 1, reason: 'allow one retry for the retry test' } }))).status, 200)
  const r6 = await createReqOk(env, p, { idempotency_key: 'idem-ac9-f' })
  const r6Id = r6.request.request_id
  assert.equal((await jsonOf(await callReportReq(env, p, r6Id, { outcome: 'error', failure_origin: 'provider', failure_reason: 'provider_500', resolved_model: MODEL_V4, tokens_in: 100, tokens_out: 0, latency_ms: 5 }))).status, 201)
  assert.equal((await jsonOf(await callReportReq(env, p, r6Id, { prompt_hash: nextPrompt('retry'), resolved_model: MODEL_V4, tokens_in: 100, tokens_out: 0, latency_ms: 5 }))).status, 201)
  const overRetries = await jsonOf(await callPlanReq(env, p, r6Id, { prompt_hash: nextPrompt('retry') }))
  assert.equal(overRetries.status, 409, overRetries.text)
  assert.equal(overRetries.body.ok, false)
  assert.equal(overRetries.body.error, 'held_at_class_ceiling')
  assert.equal(overRetries.body.held, true)
  assert.equal(overRetries.body.blocker, 'class_ceiling:retries')
  assert.equal(overRetries.body.block.limit, 1)
  assert.equal(overRetries.body.block.requested, 2)
  assert.equal(overRetries.body.billable, false)

  // (g) Approved, logged class change: the authority moves the request to `extended`
  // (500k context ceiling, $25 price); a 300k-context call is then allowed and the accepted
  // request is billable at the approved class price.
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/request-classes', { method: 'POST', body: { id: 'extended', display_name: 'Extended request', description: 'Higher ceiling' } }))).status, 201)
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/config', { method: 'POST', body: { key: 'request.context_ceiling_tokens', scope: 'request_class:extended', value: 2000000, reason: 'extended context ceiling' } }))).status, 200)
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/config', { method: 'POST', body: { key: 'pricing.request_class.usd', scope: 'request_class:extended', value: '25.00', reason: 'extended price' } }))).status, 200)
  const r7 = await createReqOk(env, p, { idempotency_key: 'idem-ac9-g' })
  const r7Id = r7.request.request_id
  assert.equal(r7.request.request_class, 'standard')
  assert.equal(r7.request.quoted_price_usd, 10)
  // Non-authority key cannot approve a class change.
  const nonAuthority = await issueKey(env, { is_acceptance_authority: false, scopes: ['requests:create', 'requests:report', 'requests:read', 'usage:read'] })
  const deniedChange = await jsonOf(await tenantReq(env, nonAuthority.plaintext_key, `/v1/requests/${r7Id}/class-change`, { method: 'POST', body: { request_class: 'extended', reason: 'try without authority' } }))
  assert.equal(deniedChange.status, 403)
  assert.equal(deniedChange.body.error, 'insufficient_scope')
  const noReason = await jsonOf(await tenantReq(env, p, `/v1/requests/${r7Id}/class-change`, { method: 'POST', body: { request_class: 'extended' } }))
  assert.equal(noReason.status, 400)
  assert.equal(noReason.body.error, 'reason_required')
  const changed = await jsonOf(await tenantReq(env, p, `/v1/requests/${r7Id}/class-change`, { method: 'POST', body: { request_class: 'extended', reason: 'scope grew; approved by acceptance authority' } }))
  assert.equal(changed.status, 200, changed.text)
  assert.equal(changed.body.class_change_approved, true)
  assert.equal(changed.body.from_class, 'standard')
  assert.equal(changed.body.to_class, 'extended')
  assert.equal(changed.body.quoted_price_usd, 25)
  assert.equal(changed.body.request.request_class, 'extended')
  assert.equal(changed.body.request.quoted_price_usd, 25)
  // 300k context is now within the extended ceiling and the call plan is issued.
  const planExt = await jsonOf(await callPlanReq(env, p, r7Id, { prompt_hash: PROMPT_HASH, context_tokens: 1500000 }))
  assert.equal(planExt.status, 200, planExt.text)
  assert.equal(planExt.body.held, undefined)
  assert.equal(planExt.body.plan.context_ceiling, 2000000)
  assert.equal(planExt.body.plan.model, MOE_MODEL)
  // Record the 1.5M-context call: 1.5M input tokens at deepseek-v4-pro's 1.65/M = 2.475.
  const callExt = await jsonOf(await callReportReq(env, p, r7Id, { context_tokens: 1500000, tokens_in: 1500000, tokens_out: 0, resolved_model: MODEL_V4, gateway_log_id: 'gw-ext', latency_ms: 40 }))
  assert.equal(callExt.status, 201, callExt.text)
  const acceptExt = await jsonOf(await acceptReq(env, p, r7Id))
  assert.equal(acceptExt.status, 200, acceptExt.text)
  assert.equal(acceptExt.body.billable, true)
  assert.equal(acceptExt.body.customer_price_usd, 25)
  assert.equal(acceptExt.body.quoted_price_usd, 25)
  const r7Row = (await adminLedger(env, `?request_id=${r7Id}`)).rows[0]
  assert.equal(r7Row.class_change_approved, true)
  assert.equal(r7Row.request_class, 'extended')
  assert.equal(r7Row.context_ceiling, 2000000)
  assert.equal(r7Row.internal_cost_actual, 2.475)
  assert.equal(r7Row.equivalent_list_price, 2.475)
  assert.equal(r7Row.customer_price_usd, 25)
  assert.equal(r7Row.billable, true)
  assert.equal(r7Row.first_pass, true)
  // The class-change approval is in the append-only request event trail.
  const events = db.prepare("SELECT * FROM request_event WHERE request_id=? AND event_type='class_change_approved'").all(r7Id)
  assert.equal(events.length, 1)
  const payload = JSON.parse(events[0].payload_json)
  assert.equal(payload.from_class, 'standard')
  assert.equal(payload.to_class, 'extended')
  assert.equal(payload.to_quoted_price_usd, 25)
  assert.equal(payload.reason, 'scope grew; approved by acceptance authority')
  assert.equal(payload.approved_by_key_id, key.key_id)
  assert.equal(payload.seat_id, SEAT)

  // Across all ceiling/approval tests only the approved extended request is billable; the
  // four blocked requests have zero billable rows.
  const billableRows = (await adminLedger(env, `?org_id=${ORG}&billable=true`)).rows
  assert.deepEqual(billableRows.map((r) => r.request_id), [r7Id])
  const heldRows = (await adminLedger(env, `?org_id=${ORG}&acceptance_result=held`)).rows
  assert.equal(heldRows.length, 6)
  assert.ok(heldRows.every((row) => row.billable === false && row.customer_price_usd === 0 && row.blocker.startsWith('class_ceiling:')))
})

// ---------------------------------------------------------------------------
// 12. E — AI Gateway is transport only; estimate vs actual; reconciliation
// ---------------------------------------------------------------------------

test('E1 gateway_log_id is a per-call foreign reference; the ledger is written by us, survives gateway log loss and never bills from the estimate', async () => {
  const db = openDb()
  const env = makeEnv({ db })
  const key = await issueKey(env)
  const p = key.plaintext_key
  const created = await createReqOk(env, p, { idempotency_key: 'idem-e1' })
  const rid = created.request.request_id
  const plan = (await jsonOf(await callPlanReq(env, p, rid, { prompt_hash: PROMPT_HASH }))).body.plan
  // Transport plan headers: cache key, collect log (for the log id) but never prompt payloads.
  assert.equal(plan.headers['cf-aig-cache-key'], cacheKeyFor(ORG, 'standard', PROMPT_HASH))
  assert.equal(plan.headers['cf-aig-collect-log'], 'true')
  assert.equal(plan.headers['cf-aig-collect-log-payload'], 'false')
  assert.equal(plan.headers['cf-aig-skip-cache'], 'true')
  assert.equal(plan.gateway_id, 'default')
  assert.equal(plan.model, MOE_MODEL)

  // Every internal call must carry the opaque gateway log id reference; a call report
  // without it is rejected (the gateway log is a reference only, never billing truth).
  const noLogId = await jsonOf(await callReportReq(env, p, rid, { gateway_log_id: undefined }))
  assert.equal(noLogId.status, 400, noLogId.text)
  assert.equal(noLogId.body.error, 'validation_failed')
  assert.ok(noLogId.body.errors.some((e) => e.includes('gateway_log_id is required')))
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_call WHERE request_id=?').get(rid).n, 0)
  const report = await jsonOf(await callReportReq(env, p, rid, {
    prompt_hash: PROMPT_HASH,
    resolved_model: MODEL_V4,
    gateway_log_id: 'opaque-gateway-log-id-123',
    cost_estimate_usd: 4.8,
    cost_actual_usd: 4.0,
    tokens_in: 1_000_000,
    tokens_out: 1_000_000,
    latency_ms: 120,
  }))
  assert.equal(report.status, 201, report.text)
  const accepted = await jsonOf(await acceptReq(env, p, rid))
  assert.equal(accepted.status, 200, accepted.text)
  assert.equal(accepted.body.billable, true)
  assert.equal(accepted.body.customer_price_usd, 10)

  // The ledger row is self-contained: calls, models, tokens, costs, gateway log references.
  const row = (await adminLedger(env, `?request_id=${rid}`)).rows[0]
  assert.equal(row.internal_calls.length, 1)
  assert.equal(row.internal_calls[0].gateway_log_id, 'opaque-gateway-log-id-123')
  assert.equal(row.internal_calls[0].model, MOE_MODEL)
  assert.equal(row.internal_calls[0].resolved_model, MODEL_V4)
  assert.equal(row.internal_cost_estimate, 4.8)
  assert.equal(row.internal_cost_actual, 4.0)
  assert.equal(row.reconciliation_delta, -0.8)
  assert.equal(row.equivalent_list_price, 4.95)
  assert.equal(row.quoted_price_usd, 10)
  assert.equal(row.customer_price_usd, 10)
  assert.equal(row.billable, true)
  // The gateway is not a billing input: estimate 4.8 and actual 4.0 differ from the 10.00
  // customer price, which comes from the quoted request class price only.
  assert.notEqual(row.customer_price_usd, row.internal_cost_estimate)
  assert.notEqual(row.customer_price_usd, row.internal_cost_actual)
  assert.equal(row.customer_price_usd, 10)

  // Simulate gateway log retention loss: there is no gateway table to read from and no
  // dependency on one. Reconciliation still works from the ledger alone and keeps the
  // gateway_log_id reference in the superseding revision's call snapshot.
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%gateway%'").all().length, 0)
  const reconcile = await jsonOf(await adminReq(env, `/admin/api/ledger/${rid}/reconcile`, { method: 'POST', body: { internal_cost_actual_usd: 4.1, provider_invoice_ref: 'inv-gw-1', reason: 'invoice actual after gateway log expiry' } }))
  assert.equal(reconcile.status, 200, reconcile.text)
  const revised = (await adminLedger(env, `?request_id=${rid}`)).rows[0]
  assert.equal(revised.revision, 2)
  assert.equal(revised.internal_cost_actual, 4.1)
  assert.equal(revised.reconciliation_delta, -0.7)
  assert.equal(revised.internal_calls[0].gateway_log_id, 'opaque-gateway-log-id-123')
  assert.equal(revised.equivalent_list_price, 4.95)
  assert.equal(revised.billable, true)
  assert.equal(revised.customer_price_usd, 10)
  assert.equal(revised.reconciliation_source, 'provider_invoice')
  assert.equal(revised.provider_invoice_ref, 'inv-gw-1')

  // A high gateway estimate never changes the customer price or billable.
  const created2 = await createReqOk(env, p, { idempotency_key: 'idem-e1-high' })
  const rid2 = created2.request.request_id
  assert.equal((await jsonOf(await callReportReq(env, p, rid2, { resolved_model: MODEL_V4, tokens_in: 1000, tokens_out: 0, gateway_log_id: 'gw-high', cost_estimate_usd: 500 }))).status, 201)
  const accept2 = await jsonOf(await acceptReq(env, p, rid2))
  assert.equal(accept2.status, 200, accept2.text)
  assert.equal(accept2.body.billable, true)
  assert.equal(accept2.body.customer_price_usd, 10)
  const row2 = (await adminLedger(env, `?request_id=${rid2}`)).rows[0]
  assert.equal(row2.internal_cost_estimate, 500)
  assert.equal(row2.customer_price_usd, 10)
  assert.equal(row2.billable, true)
})

test('E2-E3 cache key is tenant-scoped by org + class + prompt; a cache hit never counts as acceptance and never crosses tenants', async () => {
  const db = openDb()
  const env = makeEnv({ db })
  const keyA = await issueKey(env, { label: 'org A authority' })
  const pA = keyA.plaintext_key
  // Second org + key.
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/orgs', { method: 'POST', body: { org_id: 'org_cache_b', name: 'Cache org B', slug: 'cache-b' } }))).status, 201)
  const keyB = await issueKey(env, { org_id: 'org_cache_b', label: 'org B authority' })
  const pB = keyB.plaintext_key

  // Org A request: same class + same prompt -> cache key A.
  const reqA = await createReqOk(env, pA, { idempotency_key: 'idem-cache-a' })
  const aId = reqA.request.request_id
  const planA = (await jsonOf(await callPlanReq(env, pA, aId, { prompt_hash: PROMPT_HASH }))).body.plan
  assert.equal(planA.cache_key, cacheKeyFor(ORG, 'standard', PROMPT_HASH))
  assert.equal(planA.cache_key.includes(ORG), true)
  assert.equal(planA.cache_key.includes('standard'), true)
  assert.equal(planA.cache_key.includes(PROMPT_HASH), true)

  // Org B request: same class + same prompt -> different cache key because the org differs.
  const reqB = await createReqOk(env, pB, { idempotency_key: 'idem-cache-b' })
  const bId = reqB.request.request_id
  const planB = (await jsonOf(await callPlanReq(env, pB, bId, { prompt_hash: PROMPT_HASH }))).body.plan
  assert.equal(planB.cache_key, cacheKeyFor('org_cache_b', 'standard', PROMPT_HASH))
  assert.notEqual(planB.cache_key, planA.cache_key, 'the org id is part of the cache key')
  assert.equal(planB.cache_key.includes(ORG + ':'), false)

  // Cross-tenant cache reuse is refused: org B cannot report org A's cache key.
  const crossTenant = await jsonOf(await callReportReq(env, pB, bId, { prompt_hash: PROMPT_HASH, resolved_model: MODEL_V4, cache_key: planA.cache_key, cache_hit: false, tokens_in: 0, tokens_out: 0, cost_estimate_usd: 0 }))
  assert.equal(crossTenant.status, 400, crossTenant.text)
  assert.equal(crossTenant.body.error, 'validation_failed')
  assert.ok(crossTenant.body.errors.some((e) => e.includes('cross-tenant')), crossTenant.text)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_call WHERE request_id=?').get(bId).n, 0, 'the cross-tenant call was not recorded')

  // Org A records a normal call; its cache hit flag is false.
  const callA = await jsonOf(await callReportReq(env, pA, aId, { prompt_hash: PROMPT_HASH, resolved_model: MODEL_V4, cache_key: planA.cache_key, gateway_log_id: 'gw-cache-a', tokens_in: 1_000_000, tokens_out: 0 }))
  assert.equal(callA.status, 201, callA.text)
  assert.equal(callA.body.call.cache_hit, false)
  const acceptA = await jsonOf(await acceptReq(env, pA, aId))
  assert.equal(acceptA.status, 200, acceptA.text)
  assert.equal(acceptA.body.billable, true)
  const rowA = (await adminLedger(env, `?request_id=${aId}`)).rows[0]
  assert.equal(rowA.cache_hit, false)
  assert.equal(rowA.cache_key, planA.cache_key)
  assert.equal(rowA.completion_source, 'first_attempt')

  // Org B reports a cache hit on its own tenant-scoped key. The call is recorded as a cache
  // hit but the request is NOT accepted and NOT billable: there is no ledger row yet.
  const callB = await jsonOf(await callReportReq(env, pB, bId, { prompt_hash: PROMPT_HASH, resolved_model: MODEL_V4, cache_hit: true, cache_key: planB.cache_key, gateway_log_id: 'gw-cache-b', tokens_in: 0, tokens_out: 0, cost_estimate_usd: 0, cost_actual_usd: 0, latency_ms: 5 }))
  assert.equal(callB.status, 201, callB.text)
  assert.equal(callB.body.call.outcome, 'cached')
  assert.equal(callB.body.call.cache_hit, true)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_ledger WHERE request_id=?').get(bId).n, 0, 'a cache hit never writes an acceptance/billing row')
  const stateB = (await jsonOf(await tenantReq(env, pB, `/v1/requests/${bId}`))).body.request
  assert.equal(stateB.status, 'open')
  assert.equal(stateB.acceptance_result, null)
  assert.equal(stateB.billable, null)
  assert.equal(stateB.customer_price_usd, 0)
  assert.equal((await adminLedger(env, `?org_id=org_cache_b&billable=true`)).rows.length, 0)
  // The cache hit served org B's own key only; org A's row did not record it.
  assert.equal(rowA.cache_hit, false)

  // Acceptance is explicit: the authority accepts the cached output; only then is there a row.
  const acceptB = await jsonOf(await acceptReq(env, pB, bId))
  assert.equal(acceptB.status, 200, acceptB.text)
  assert.equal(acceptB.body.acceptance_result, 'accepted')
  assert.equal(acceptB.body.billable, true)
  const rowB = (await adminLedger(env, `?request_id=${bId}`)).rows[0]
  assert.equal(rowB.acceptance_result, 'accepted')
  assert.equal(rowB.completion_source, 'cache_hit')
  assert.equal(rowB.cache_hit, true)
  assert.equal(rowB.cache_key, planB.cache_key)
  assert.equal(rowB.internal_calls[0].cache_hit, true)
  assert.equal(rowB.internal_calls[0].cache_key, planB.cache_key)
  assert.equal(rowB.customer_price_usd, 10)

  // Different request class derives a different key even for the same org + prompt.
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/request-classes', { method: 'POST', body: { id: 'extended', display_name: 'Extended' } }))).status, 201)
  const reqC = await createReqOk(env, pA, { request_class: 'extended', idempotency_key: 'idem-cache-c' })
  const planC = (await jsonOf(await callPlanReq(env, pA, reqC.request.request_id, { prompt_hash: PROMPT_HASH }))).body.plan
  assert.equal(planC.cache_key, cacheKeyFor(ORG, 'extended', PROMPT_HASH))
  assert.notEqual(planC.cache_key, planA.cache_key)

  // Enabling the gateway cache TTL (new config version) puts cf-aig-cache-ttl in the plan.
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/config', { method: 'POST', body: { key: 'gateway.cache_ttl_seconds', value: 60, reason: 'enable gateway response cache' } }))).status, 200)
  const reqD = await createReqOk(env, pA, { idempotency_key: 'idem-cache-d' })
  const planD = (await jsonOf(await callPlanReq(env, pA, reqD.request.request_id, { prompt_hash: PROMPT_HASH }))).body.plan
  assert.equal(planD.headers['cf-aig-cache-ttl'], '60')
  assert.equal(planD.headers['cf-aig-skip-cache'], undefined)
  assert.equal(planD.cache_enabled, true)
  assert.equal(planD.cache_ttl_seconds, 60)
  assert.equal(planD.cache_key, cacheKeyFor(ORG, 'standard', PROMPT_HASH))
})

test('E4 estimate vs reconciled actual: actual may be null until reconciled; reconciliation appends a superseding revision and never touches billing truth', async () => {
  const db = openDb()
  const env = makeEnv({ db })
  const key = await issueKey(env)
  const p = key.plaintext_key

  // Unpriced model (@cf/... has no model_price row): actual and equivalent list price are
  // null (never 0-filled), while the gateway estimate is recorded. The request is still
  // accepted and billable at the quoted price: billing never depends on the estimate.
  const created = await createReqOk(env, p, { idempotency_key: 'idem-e4-unpriced' })
  const rid = created.request.request_id
  const report = await jsonOf(await callReportReq(env, p, rid, {
    resolved_model: '@cf/meta/llama-3.1-8b-instruct',
    tokens_in: 1000,
    tokens_out: 500,
    cost_estimate_usd: 0.5,
    cost_actual_usd: undefined,
    gateway_log_id: 'gw-unpriced-1',
    latency_ms: 30,
  }))
  assert.equal(report.status, 201, report.text)
  const accepted = await jsonOf(await acceptReq(env, p, rid))
  assert.equal(accepted.status, 200, accepted.text)
  assert.equal(accepted.body.billable, true)
  assert.equal(accepted.body.customer_price_usd, 10)
  assert.equal(accepted.body.equivalent_list_price_usd, null)
  const row1 = (await adminLedger(env, `?request_id=${rid}`)).rows[0]
  assert.equal(row1.internal_cost_estimate, 0.5)
  assert.equal(row1.internal_cost_actual, null, 'actual is null until reconciled / priceable')
  assert.equal(row1.reconciliation_delta, null)
  assert.equal(row1.reconciled_at, null)
  assert.equal(row1.reconciliation_source, null)
  assert.equal(row1.equivalent_list_price, null)
  assert.equal(row1.billable, true)
  assert.equal(row1.customer_price_usd, 10)
  assert.equal(row1.quoted_price_usd, 10)
  assert.equal(row1.internal_calls[0].cost_estimate_usd, 0.5)
  assert.equal(row1.internal_calls[0].cost_actual_usd, null)
  const view1 = (await jsonOf(await tenantReq(env, p, '/v1/usage'))).body.requests[0]
  assert.equal(view1.customer_price_usd, 10)
  assert.equal(view1.equivalent_list_price_usd, null)
  assert.equal(view1.equivalent_list_price_counterfactual, false)

  // Reconcile with the provider invoice actual: a NEW revision supersedes revision 1,
  // recording actual, delta (actual - estimate), reconciled_at and the invoice reference.
  const reconcile = await jsonOf(await adminReq(env, `/admin/api/ledger/${rid}/reconcile`, {
    method: 'POST',
    actor: 'ops@example',
    body: { internal_cost_actual_usd: 0.4, provider_invoice_ref: 'inv-e4-001', reason: 'provider invoice reconciliation' },
  }))
  assert.equal(reconcile.status, 200, reconcile.text)
  assert.equal(reconcile.body.revision, 2)
  assert.equal(reconcile.body.supersedes_ledger_id, row1.ledger_id)
  assert.equal(reconcile.body.internal_cost_actual, 0.4)
  assert.equal(reconcile.body.reconciliation_delta, -0.1)
  assert.equal(reconcile.body.reconciliation_source, 'provider_invoice')
  assert.equal(reconcile.body.provider_invoice_ref, 'inv-e4-001')
  const row2 = (await adminLedger(env, `?request_id=${rid}`)).rows[0]
  assert.equal(row2.revision, 2)
  assert.equal(row2.ledger_id, reconcile.body.ledger_id)
  assert.equal(row2.supersedes_ledger_id, row1.ledger_id)
  assert.equal(row2.internal_cost_estimate, 0.5, 'gateway estimate is preserved')
  assert.equal(row2.internal_cost_actual, 0.4)
  assert.equal(row2.reconciliation_delta, -0.1)
  assert.equal(row2.reconciled_at, reconcile.body.reconciled_at)
  assert.equal(row2.reconciliation_source, 'provider_invoice')
  assert.equal(row2.provider_invoice_ref, 'inv-e4-001')
  assert.equal(row2.correction_reason, 'provider invoice reconciliation')
  // Billing truth is immutable across the supersede.
  assert.equal(row2.billable, row1.billable)
  assert.equal(row2.billable_reason, row1.billable_reason)
  assert.equal(row2.customer_price_usd, row1.customer_price_usd)
  assert.equal(row2.quoted_price_usd, row1.quoted_price_usd)
  assert.equal(row2.acceptance_result, row1.acceptance_result)
  assert.equal(row2.equivalent_list_price, null)
  assert.equal(row2.internal_calls[0].gateway_log_id, 'gw-unpriced-1')
  // Audit trail records the reconciliation revision; the ledger holds both rows.
  const audit = db.prepare("SELECT * FROM admin_audit WHERE action='ledger.reconcile'").get()
  assert.equal(audit.actor, 'ops@example')
  assert.equal(audit.target_id, reconcile.body.ledger_id)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_ledger WHERE request_id=?').get(rid).n, 2)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_ledger_effective WHERE request_id=?').get(rid).n, 1)
  // Customer view remains one request, one price, revision 2.
  const view2 = (await jsonOf(await tenantReq(env, p, '/v1/usage'))).body
  assert.equal(view2.requests.length, 1)
  assert.equal(view2.requests[0].customer_price_usd, 10)
  assert.equal(view2.requests[0].revision, 2)

  // Per-call actuals reconciliation: every recorded call must be covered; the sum becomes
  // the actual and the call snapshot keeps the reconciled per-call actuals.
  const twoReq = await createReqOk(env, p, { idempotency_key: 'idem-e4-two' })
  const twoId = twoReq.request.request_id
  assert.equal((await jsonOf(await callReportReq(env, p, twoId, { prompt_hash: PROMPT_HASH, resolved_model: MODEL_V4, tokens_in: 1_000_000, tokens_out: 0, cost_estimate_usd: 1.7, gateway_log_id: 'gw-two-1', latency_ms: 10 }))).status, 201)
  assert.equal((await jsonOf(await callReportReq(env, p, twoId, { prompt_hash: PROMPT_HASH_2, resolved_model: MODEL_V4, tokens_in: 0, tokens_out: 1_000_000, cost_estimate_usd: 3.4, gateway_log_id: 'gw-two-2', latency_ms: 20 }))).status, 201)
  const twoAccept = await jsonOf(await acceptReq(env, p, twoId))
  assert.equal(twoAccept.status, 200, twoAccept.text)
  assert.equal(twoAccept.body.billable, true)
  const twoRow1 = (await adminLedger(env, `?request_id=${twoId}`)).rows[0]
  assert.equal(twoRow1.internal_cost_estimate, 5.1)
  assert.equal(twoRow1.internal_cost_actual, 4.95, 'sum of provider-rate actuals for the two calls (1.65 + 3.30)' )
  assert.equal(twoRow1.equivalent_list_price, 4.95)
  assert.equal(twoRow1.attempts, 2)
  assert.equal(twoRow1.retries, 1)
  // Partial actuals are refused (every recorded call must be reconciled).
  const partial = await jsonOf(await adminReq(env, `/admin/api/ledger/${twoId}/reconcile`, { method: 'POST', body: { reason: 'partial', actuals: [{ seq: 1, cost_actual_usd: 1.5 }] } }))
  assert.equal(partial.status, 400, partial.text)
  assert.equal(partial.body.error, 'reconciliation_incomplete')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_ledger WHERE request_id=?').get(twoId).n, 1)
  const perCall = await jsonOf(await adminReq(env, `/admin/api/ledger/${twoId}/reconcile`, {
    method: 'POST',
    body: { reason: 'invoice per call', provider_invoice_ref: 'inv-e4-two', actuals: [{ seq: 1, cost_actual_usd: 1.7 }, { seq: 2, cost_actual_usd: 3.2 }] },
  }))
  assert.equal(perCall.status, 200, perCall.text)
  assert.equal(perCall.body.revision, 2)
  assert.equal(perCall.body.internal_cost_actual, 4.9)
  assert.equal(perCall.body.reconciliation_delta, -0.2)
  const twoRow2 = (await adminLedger(env, `?request_id=${twoId}`)).rows[0]
  assert.equal(twoRow2.internal_cost_actual, 4.9)
  // The original self-contained call snapshot is immutable across revisions; the reconciled
  // per-call invoice actuals are recorded separately.
  assert.equal(twoRow2.internal_calls[0].cost_actual_usd, 1.65)
  assert.equal(twoRow2.internal_calls[1].cost_actual_usd, 3.3)
  assert.equal(twoRow2.reconciliation_calls[0].cost_actual_usd, 1.7)
  assert.equal(twoRow2.reconciliation_calls[0].cost_actual_source, 'provider_invoice')
  assert.equal(twoRow2.reconciliation_calls[1].cost_actual_usd, 3.2)
  assert.equal(twoRow2.reconciliation_calls[1].cost_actual_source, 'provider_invoice')
  assert.equal(twoRow2.billable, true)
  assert.equal(twoRow2.customer_price_usd, 10)
  assert.equal(twoRow2.quoted_price_usd, 10)
  // The original revision is untouched.
  assert.equal(db.prepare('SELECT internal_cost_actual FROM request_ledger WHERE ledger_id=?').get(twoRow1.ledger_id).internal_cost_actual, 4.95)
  // m4: created_at identifies the first close and stays stable across superseding revisions;
  // accepted_at/accepted_by are copied unchanged; reconciled_at carries revision time.
  assert.equal(twoRow2.created_at, twoRow1.created_at)
  assert.equal(twoRow2.accepted_at, twoRow1.accepted_at)
  assert.equal(twoRow2.accepted_by, twoRow1.accepted_by)
  // m4: a total-only reconciliation clears the prior per-call invoice detail so total and
  // per-call reconciliation can never disagree.
  const totalRec = await jsonOf(await adminReq(env, `/admin/api/ledger/${twoId}/reconcile`, { method: 'POST', body: { reason: 'invoice total supersedes per-call detail', internal_cost_actual_usd: 2.5 } }))
  assert.equal(totalRec.status, 200, totalRec.text)
  assert.equal(totalRec.body.revision, 3)
  assert.equal(totalRec.body.internal_cost_actual, 2.5)
  assert.equal(totalRec.body.reconciliation_delta, -2.6)
  const twoRow3 = (await adminLedger(env, `?request_id=${twoId}`)).rows[0]
  assert.equal(twoRow3.created_at, twoRow1.created_at, 'created_at stable across total reconcile')
  assert.equal(twoRow3.reconciliation_calls.length, 0, 'total-only reconcile clears per-call reconciliation detail')
  assert.equal(db.prepare('SELECT reconciliation_calls_json FROM request_ledger WHERE ledger_id=?').get(twoRow3.ledger_id).reconciliation_calls_json, null)
  assert.equal(twoRow3.billable, true)
  assert.equal(twoRow3.customer_price_usd, 10)
  // m3: an out-of-range reconciliation (1e308 would overflow to Infinity) is refused, and no
  // revision is written; the effective actual stays finite.
  const hugeTotal = await jsonOf(await adminReq(env, `/admin/api/ledger/${twoId}/reconcile`, { method: 'POST', body: { reason: 'huge total', internal_cost_actual_usd: 1e308 } }))
  assert.equal(hugeTotal.status, 400, hugeTotal.text)
  assert.equal(hugeTotal.body.error, 'validation_failed')
  const hugePerCall = await jsonOf(await adminReq(env, `/admin/api/ledger/${twoId}/reconcile`, { method: 'POST', body: { reason: 'huge per call', actuals: [{ seq: 1, cost_actual_usd: 1e308 }, { seq: 2, cost_actual_usd: 1 }] } }))
  assert.equal(hugePerCall.status, 400, hugePerCall.text)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_ledger WHERE request_id=?').get(twoId).n, 3)
  assert.equal(twoRow3.internal_cost_actual, 2.5)
})

test('E5 routing is server-side from pinned config; the gateway config is an input, not routing; callers cannot pick a model', async () => {
  const env = makeEnv()
  const key = await issueKey(env)
  const p = key.plaintext_key
  const created = await createReqOk(env, p, { idempotency_key: 'idem-e5' })
  const rid = created.request.request_id

  // Callers cannot supply a model route in call-plan or in a call report.
  const planWithModel = await jsonOf(await callPlanReq(env, p, rid, { extra: { model: 'github-copilot/claude-fable-5.1' } }))
  assert.equal(planWithModel.status, 400)
  assert.equal(planWithModel.body.error, 'model_is_server_side')
  const reportWithModel = await jsonOf(await callReportReq(env, p, rid, { model: 'github-copilot/claude-fable-5.1' }))
  assert.equal(reportWithModel.status, 400)
  assert.equal(reportWithModel.body.error, 'validation_failed')
  assert.ok(reportWithModel.body.errors.some((e) => e.includes('model must not be supplied')))
  assert.equal((await jsonOf(await callReportReq(env, p, rid, { role: 'not-a-role' }))).status, 400)

  // Routing resolves from the pinned config version, not from gateway state.
  const plan = (await jsonOf(await callPlanReq(env, p, rid, { prompt_hash: PROMPT_HASH }))).body.plan
  assert.equal(plan.model, MOE_MODEL)
  assert.equal(plan.gateway_id, 'default')
  assert.equal(plan.config_version, 1)
  assert.equal(plan.request_class_version, 1)
  assert.equal((await jsonOf(await callReportReq(env, p, rid, { prompt_hash: PROMPT_HASH, resolved_model: MODEL_V4, gateway_log_id: 'gw-e5' }))).status, 201)
  assert.equal((await jsonOf(await acceptReq(env, p, rid))).status, 200)

  // Admin-only server-side routing view: current route table + ledger-derived insights.
  const routing = await jsonOf(await adminReq(env, '/admin/api/routing'))
  assert.equal(routing.status, 200, routing.text)
  assert.equal(routing.body.source, 'server_side_ledger_and_pinned_config')
  assert.deepEqual(routing.body.routing.models, Object.fromEntries(ROLES.map((role) => [role, MOE_MODEL])))
  assert.equal(routing.body.routing.gateway_id, 'default')
  assert.equal(routing.body.ledger_insights.derived_from, 'request_ledger_effective')
  const byModel = routing.body.ledger_insights.by_model.find((item) => item.model === MODEL_V4)
  assert.equal(byModel.calls, 1)
  assert.equal(byModel.accepted_requests, 1)
  assert.equal(byModel.tokens_in, 1_000_000)
  assert.equal(byModel.tokens_out, 1_000_000)

  // m7: a second accepted request with TWO calls to the same model must not double-count
  // accepted_requests (it counts distinct accepted requests, not calls).
  const multi = await createReqOk(env, p, { idempotency_key: 'idem-e5-multi' })
  assert.equal((await jsonOf(await callReportReq(env, p, multi.request.request_id, { prompt_hash: nextPrompt('multi'), resolved_model: MODEL_V4, gateway_log_id: 'gw-e5-multi-1' }))).status, 201)
  assert.equal((await jsonOf(await callReportReq(env, p, multi.request.request_id, { prompt_hash: nextPrompt('multi'), resolved_model: MODEL_V4, gateway_log_id: 'gw-e5-multi-2' }))).status, 201)
  assert.equal((await jsonOf(await acceptReq(env, p, multi.request.request_id))).status, 200)
  const routing2 = (await jsonOf(await adminReq(env, '/admin/api/routing'))).body
  const byModel2 = routing2.ledger_insights.by_model.find((item) => item.model === MODEL_V4)
  assert.equal(byModel2.calls, 3, 'one call from the first request + two from the second')
  assert.equal(byModel2.accepted_requests, 2, 'two distinct accepted requests, not three accepted calls')

  // Changing the route in middleware config changes the next request's plan (pinned config
  // is the routing authority), while the accepted request's ledger stays on the old route.
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/config', { method: 'POST', body: { key: 'router.model.builder', value: MODEL_V4, reason: 'change route' } }))).status, 200)
  const next = await createReqOk(env, p, { idempotency_key: 'idem-e5-next' })
  const nextPlan = (await jsonOf(await callPlanReq(env, p, next.request.request_id, { prompt_hash: PROMPT_HASH }))).body.plan
  assert.equal(nextPlan.model, MODEL_V4)
  assert.equal(nextPlan.config_version, 2)
  const oldRow = (await adminLedger(env, `?request_id=${rid}`)).rows[0]
  assert.equal(oldRow.internal_calls[0].model, MOE_MODEL)

  // Non-admin callers cannot read the routing view.
  assert.equal((await tenantReq(env, p, '/admin/api/routing')).status, 401)
  assert.equal((await call(env, '/admin/api/routing', { bearer: FINDINGS_TOKEN })).status, 401)
})

// ---------------------------------------------------------------------------
// 13. E6 — egress dispositions (admin/Host endpoint, default-deny allowlist)
// ---------------------------------------------------------------------------

test('E6 denied container egress is recorded as a ledger-adjacent disposition via the admin/Host endpoint; append-only and policy-documented', async () => {
  const db = openDb()
  const env = makeEnv({ db })
  const key = await issueKey(env)
  const { rid } = await seedAcceptedRequest(env, key.plaintext_key)
  const ledgerBefore = JSON.stringify(db.prepare('SELECT * FROM request_ledger ORDER BY ledger_id').all())

  // Admin records a denied attempt for a request (ledger-adjacent: references org/request,
  // but never mutates the ledger).
  const denied = await jsonOf(await adminReq(env, '/admin/api/egress-dispositions', {
    method: 'POST',
    actor: 'ops@example',
    body: {
      destination_host: 'evil.example',
      destination_port: 443,
      protocol: 'tcp',
      reason: 'not on the default-deny allowlist',
      org_id: ORG,
      request_id: rid,
      rule_id: 'zt-egress-deny-001',
      policy_id: 'policy-container-egress',
      source: 'zero-trust-gateway',
      observed_at: '2026-12-25T08:30:00.000Z',
    },
  }))
  assert.equal(denied.status, 201, denied.text)
  assert.equal(denied.body.disposition.destination_host, 'evil.example')
  assert.equal(denied.body.disposition.destination_port, 443)
  assert.equal(denied.body.disposition.verdict, 'denied')
  assert.equal(denied.body.disposition.reason, 'not on the default-deny allowlist')
  assert.equal(denied.body.disposition.org_id, ORG)
  assert.equal(denied.body.disposition.request_id, rid)
  assert.equal(denied.body.disposition.rule_id, 'zt-egress-deny-001')
  assert.equal(denied.body.disposition.policy_id, 'policy-container-egress')
  assert.equal(denied.body.disposition.source, 'zero-trust-gateway')
  assert.equal(denied.body.disposition.recorded_by, 'ops@example')
  assert.equal(denied.body.disposition.observed_at, '2026-12-25T08:30:00.000Z')
  assert.equal(denied.body.disposition.verdict, 'denied')
  // Policy documentation travels with the read path: default-deny allowlist.
  assert.equal(denied.body.policy.mode, 'default-deny')
  assert.ok(denied.body.policy.provider_endpoints.includes('https://api.openai.com'))
  assert.ok(denied.body.policy.package_registries.includes('https://registry.npmjs.org'))
  assert.match(denied.body.policy.note, /No live Zero Trust configuration/)

  // Host-token path (FINDINGS_TOKEN + x-host-token) can also record a denied attempt; it is
  // audited as actor "host" and recorded_by "host".
  const hostDenied = await jsonOf(await hostReq(env, '/admin/api/egress-dispositions', {
    method: 'POST',
    body: { destination_host: 'pypi.evil.example', destination_port: 443, reason: 'denied by host egress proxy', source: 'host', org_id: ORG, request_id: rid },
  }))
  assert.equal(hostDenied.status, 201, hostDenied.text)
  assert.equal(hostDenied.body.disposition.recorded_by, 'host')
  assert.equal(hostDenied.body.disposition.source, 'host')

  // Auth: tenant keys cannot record or read egress dispositions; admin/host tokens must be
  // complete; the endpoint is separate from tenant auth.
  assert.equal((await tenantReq(env, key.plaintext_key, '/admin/api/egress-dispositions', { method: 'POST', body: { destination_host: 'x.example', reason: 'tenant' } })).status, 401)
  assert.equal((await tenantReq(env, key.plaintext_key, '/admin/api/egress-dispositions')).status, 401)
  assert.equal((await call(env, '/admin/api/egress-dispositions', { method: 'POST', bearer: FINDINGS_TOKEN, body: { destination_host: 'x.example', reason: 'missing host token' } })).status, 401)
  assert.equal((await call(env, '/admin/api/egress-dispositions', { method: 'POST', bearer: HOST_TOKEN, headers: { 'x-host-token': HOST_TOKEN }, body: { destination_host: 'x.example', reason: 'wrong bearer' } })).status, 401)

  // Validation: bare host only, reason required, verdict denied/would_deny only, known org/request.
  const bad = [
    [{ destination_host: 'https://evil.example/path', reason: 'x' }, 400, 'validation_failed'],
    [{ destination_host: 'evil.example', destination_port: 0, reason: 'x' }, 400, 'validation_failed'],
    [{ destination_host: 'evil.example', reason: '' }, 400, 'reason_required'],
    [{ destination_host: 'evil.example', reason: 'x', verdict: 'allowed' }, 400, 'validation_failed'],
    [{ destination_host: 'evil.example', reason: 'x', org_id: 'org_nope' }, 400, 'unknown_org'],
    [{ destination_host: 'evil.example', reason: 'x', request_id: 'req_nope' }, 400, 'unknown_request'],
    [{ destination_host: 'evil.example', reason: 'x', source: 'untrusted' }, 400, 'validation_failed'],
  ]
  for (const [body, status, error] of bad) {
    const res = await jsonOf(await adminReq(env, '/admin/api/egress-dispositions', { method: 'POST', body }))
    assert.equal(res.status, status, `${JSON.stringify(body)} -> ${res.text}`)
    assert.equal(res.body.error, error, res.text)
  }

  // Read path returns both dispositions + policy, newest first; the ledger is untouched.
  const list = await jsonOf(await adminReq(env, '/admin/api/egress-dispositions?org_id=' + ORG))
  assert.equal(list.status, 200)
  assert.equal(list.body.count, 2)
  assert.equal(list.body.dispositions.length, 2)
  assert.equal(list.body.policy.mode, 'default-deny')
  assert.deepEqual(list.body.dispositions.map((d) => d.destination_host).sort(), ['evil.example', 'pypi.evil.example'])
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM request_ledger ORDER BY ledger_id').all()), ledgerBefore, 'egress dispositions never mutate the ledger')
  // Both writes were audited in admin_audit.
  const audit = db.prepare("SELECT * FROM admin_audit WHERE action='egress.disposition' ORDER BY at").all()
  assert.equal(audit.length, 2)
  assert.equal(audit.some((row) => row.actor === 'ops@example'), true)
  assert.equal(audit.some((row) => row.actor === 'host'), true)
  // Append-only.
  const egRow = db.prepare('SELECT * FROM egress_disposition LIMIT 1').get()
  assert.throws(() => db.prepare('UPDATE egress_disposition SET reason=? WHERE disposition_id=?').run('x', egRow.disposition_id), /egress_disposition_append_only/)
  assert.throws(() => db.prepare('DELETE FROM egress_disposition WHERE disposition_id=?').run(egRow.disposition_id), /egress_disposition_append_only/)
})

// ---------------------------------------------------------------------------
// 14. Auth boundaries, key lifecycle and scope/authority enforcement
// ---------------------------------------------------------------------------

test('auth boundaries are separate: ADMIN_TOKEN, FINDINGS_TOKEN/HOST_TOKEN and tenant API keys are not interchangeable', async () => {
  const env = makeEnv()
  const key = await issueKey(env)
  const p = key.plaintext_key
  const admin = env.ADMIN_TOKEN

  // Admin routes: only ADMIN_TOKEN.
  for (const [label, req] of [
    ['no auth', () => call(env, '/admin/api/config')],
    ['findings token', () => call(env, '/admin/api/config', { bearer: FINDINGS_TOKEN })],
    ['host pair', () => hostReq(env, '/admin/api/config', { method: 'GET' })],
    ['tenant key', () => tenantReq(env, p, '/admin/api/config')],
  ]) {
    const res = await jsonOf(await req())
    assert.equal(res.status, 401, `${label}: ${res.text}`)
  }
  // ADMIN_TOKEN does open the admin API (and only the admin API).
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/keys'))).status, 200)
  // Every admin data route requires ADMIN_TOKEN (no data leakage without it).
  for (const path of ['/admin/api/config', '/admin/api/config/audit', '/admin/api/orgs', '/admin/api/seats', '/admin/api/request-classes', '/admin/api/keys', '/admin/api/ledger', '/admin/api/ledger/export.json', '/admin/api/ledger/export.csv', '/admin/api/routing', '/admin/api/audit', '/admin/api/egress-dispositions']) {
    const noAuth = await jsonOf(await call(env, path))
    assert.equal(noAuth.status, 401, `${path} without token -> ${noAuth.status}`)
    const findings = await jsonOf(await call(env, path, { bearer: FINDINGS_TOKEN }))
    assert.equal(findings.status, 401, `${path} with FINDINGS_TOKEN -> ${findings.status}`)
    const tenant = await jsonOf(await tenantReq(env, p, path))
    assert.equal(tenant.status, 401, `${path} with tenant key -> ${tenant.status}`)
  }
  // Tenant routes: only issued API keys. Admin and findings tokens are refused.
  for (const [label, req] of [
    ['no auth', () => call(env, '/v1/usage')],
    ['admin token', () => call(env, '/v1/usage', { bearer: admin })],
    ['findings token', () => call(env, '/v1/usage', { bearer: FINDINGS_TOKEN })],
    ['host pair', () => hostReq(env, '/v1/usage', { method: 'GET' })],
    ['findings token on create', () => call(env, '/v1/requests', { method: 'POST', bearer: FINDINGS_TOKEN, body: {} })],
  ]) {
    const res = await jsonOf(await req())
    assert.equal(res.status, 401, `${label}: ${res.text}`)
    assert.equal(res.body.error, 'unauthorized')
  }
  // A malformed tenant key is indistinguishable from an unknown one.
  assert.equal((await jsonOf(await call(env, '/v1/usage', { bearer: 'sk_live_not_ours' }))).body.reason, 'invalid_api_key')
  assert.equal((await jsonOf(await call(env, '/v1/usage', { bearer: 'aios_live_' + '0'.repeat(32) }))).body.reason, 'invalid_api_key')

  // Existing findings routes are not regressed and do not accept admin or tenant tokens.
  assert.equal((await call(env, '/api/domains', { bearer: FINDINGS_TOKEN })).status, 200)
  assert.equal((await call(env, '/api/domains', { bearer: admin })).status, 401)
  assert.equal((await call(env, '/api/domains', { bearer: p })).status, 401)
  assert.equal((await call(env, '/health')).status, 200)
  // Root endpoint listing includes the control-plane routes.
  const root = await jsonOf(await call(env, '/'))
  assert.equal(root.status, 200)
  assert.ok(root.body.endpoints.includes('POST /v1/requests'))
  assert.ok(root.body.endpoints.includes('GET /admin/api/ledger'))
  assert.ok(root.body.endpoints.includes('GET /billing'))

  // ADMIN_TOKEN unset: admin API fails closed with 503; tenant routes still work with a key.
  const envNoAdmin = { ...env, ADMIN_TOKEN: undefined }
  const closed = await jsonOf(await call(envNoAdmin, '/admin/api/config', { bearer: 'anything' }))
  assert.equal(closed.status, 503)
  assert.equal(closed.body.error, 'admin_not_configured')
  assert.equal((await jsonOf(await call(envNoAdmin, '/v1/usage', { bearer: p }))).status, 200)
})

test('key scopes and acceptance-authority seats gate create/report/read/accept/reject; org scoping and expiry hold', async () => {
  const db = openDb()
  const env = makeEnv({ db })
  const authority = await issueKey(env, { label: 'authority' })
  const pAuth = authority.plaintext_key
  // Non-authority key: create/report/read/usage only.
  const operator = await issueKey(env, { is_acceptance_authority: false, scopes: ['requests:create', 'requests:report', 'requests:read', 'usage:read'], label: 'operator' })
  const pOp = operator.plaintext_key
  // A non-authority key that carries accept/reject scopes is still refused by the seat gate.
  const fakeAuthority = await issueKey(env, { is_acceptance_authority: false, scopes: ['requests:create', 'requests:report', 'requests:read', 'requests:accept', 'requests:reject', 'usage:read'], label: 'fake authority' })
  const pFake = fakeAuthority.plaintext_key
  // Authority key WITHOUT accept scope: scope gate refuses before the seat gate.
  const authorityNoAccept = await issueKey(env, { scopes: ['requests:create', 'requests:report', 'requests:read', 'usage:read'], label: 'authority without accept scope' })
  const pAuthNoAccept = authorityNoAccept.plaintext_key

  // Operator creates and reports; cannot accept or reject.
  const created = await createReqOk(env, pOp, { idempotency_key: 'idem-auth-1' })
  const rid = created.request.request_id
  assert.equal((await jsonOf(await callReportReq(env, pOp, rid, { resolved_model: MODEL_V4 }))).status, 201)
  const opAccept = await jsonOf(await acceptReq(env, pOp, rid))
  assert.equal(opAccept.status, 403)
  assert.equal(opAccept.body.error, 'insufficient_scope')
  assert.equal(opAccept.body.required_scope, 'requests:accept')
  const fakeAccept = await jsonOf(await acceptReq(env, pFake, rid))
  assert.equal(fakeAccept.status, 403)
  assert.equal(fakeAccept.body.error, 'acceptance_authority_required')
  const fakeReject = await jsonOf(await rejectReq(env, pFake, rid, { reason: 'no authority' }))
  assert.equal(fakeReject.status, 403)
  assert.equal(fakeReject.body.error, 'acceptance_authority_required')
  const fakeClassChange = await jsonOf(await tenantReq(env, pFake, `/v1/requests/${rid}/class-change`, { method: 'POST', body: { request_class: 'extended', reason: 'no authority' } }))
  assert.equal(fakeClassChange.status, 403)
  assert.equal(fakeClassChange.body.error, 'acceptance_authority_required')
  const noAcceptScope = await jsonOf(await acceptReq(env, pAuthNoAccept, rid))
  assert.equal(noAcceptScope.status, 403)
  assert.equal(noAcceptScope.body.error, 'insufficient_scope')
  assert.equal(noAcceptScope.body.required_scope, 'requests:accept')
  // The authority key accepts.
  const accepted = await jsonOf(await acceptReq(env, pAuth, rid))
  assert.equal(accepted.status, 200, accepted.text)
  assert.equal(accepted.body.billable, true)

  // Scope enforcement on read paths: a create-only key cannot call-plan/report/read/usage.
  const createOnly = await issueKey(env, { is_acceptance_authority: false, scopes: ['requests:create'], label: 'create only' })
  const pCreate = createOnly.plaintext_key
  const created2 = await createReqOk(env, pCreate, { idempotency_key: 'idem-auth-2' })
  assert.equal((await jsonOf(await callPlanReq(env, pCreate, created2.request.request_id))).body.error, 'insufficient_scope')
  assert.equal((await jsonOf(await callReportReq(env, pCreate, created2.request.request_id))).body.error, 'insufficient_scope')
  assert.equal((await jsonOf(await tenantReq(env, pCreate, '/v1/usage'))).body.required_scope, 'usage:read')
  assert.equal((await jsonOf(await tenantReq(env, pCreate, `/v1/requests/${created2.request.request_id}`))).body.required_scope, 'requests:read')
  // A usage-only key can read usage but cannot create or report.
  const usageOnly = await issueKey(env, { is_acceptance_authority: false, scopes: ['usage:read'], label: 'usage only' })
  const pUsage = usageOnly.plaintext_key
  assert.equal((await jsonOf(await tenantReq(env, pUsage, '/v1/usage'))).status, 200)
  assert.equal((await jsonOf(await tenantReq(env, pUsage, '/v1/requests', { method: 'POST', body: {} }))).body.required_scope, 'requests:create')
  assert.equal((await jsonOf(await tenantReq(env, pUsage, `/v1/requests/${rid}/calls`, { method: 'POST', body: {} }))).body.required_scope, 'requests:report')

  // Org scoping: a key for org B cannot read/accept/report another org's request.
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/orgs', { method: 'POST', body: { org_id: 'org_other', name: 'Other org', slug: 'other' } }))).status, 201)
  const otherKey = await issueKey(env, { org_id: 'org_other', label: 'other org authority' })
  const pOther = otherKey.plaintext_key
  assert.equal((await jsonOf(await tenantReq(env, pOther, `/v1/requests/${rid}`))).status, 404)
  assert.equal((await jsonOf(await tenantReq(env, pOther, `/v1/requests/${rid}/accept`, { method: 'POST', body: {} }))).status, 404)
  assert.equal((await jsonOf(await tenantReq(env, pOther, `/v1/requests/${rid}/call-plan`, { method: 'POST', body: { role: 'builder', prompt_hash: PROMPT_HASH } }))).status, 404)
  assert.equal((await jsonOf(await tenantReq(env, pOther, '/v1/usage'))).body.requests.length, 0)
  assert.equal((await jsonOf(await tenantReq(env, pOther, '/v1/requests'))).body.count, 0)

  // Expiry: a key issued with a short TTL stops authenticating once expired.
  const shortLived = await issueKey(env, { is_acceptance_authority: false, scopes: ['usage:read'], expires_at: new Date(Date.now() + 900).toISOString(), label: 'short lived' })
  assert.equal((await jsonOf(await tenantReq(env, shortLived.plaintext_key, '/v1/usage'))).status, 200)
  await new Promise((resolve) => setTimeout(resolve, 1100))
  const expired = await jsonOf(await tenantReq(env, shortLived.plaintext_key, '/v1/usage'))
  assert.equal(expired.status, 401)
  assert.equal(expired.body.reason, 'api_key_expired')
  // Past expiry on issue is rejected.
  const past = await jsonOf(await adminReq(env, '/admin/api/keys', { method: 'POST', body: { org_id: ORG, env: 'test', scopes: ['usage:read'], is_acceptance_authority: false, expires_at: '2020-01-01T00:00:00.000Z' } }))
  assert.equal(past.status, 400)
  assert.equal(past.body.error, 'validation_failed')

  // Key issuance validation: bad env/scopes/authority combination/seat.
  const badKeys = [
    [{ org_id: ORG, env: 'prod', scopes: ['usage:read'] }, 400, 'validation_failed'],
    [{ org_id: ORG, env: 'test', scopes: [] }, 400, 'validation_failed'],
    [{ org_id: ORG, env: 'test', scopes: ['admin:all'] }, 400, 'validation_failed'],
    [{ org_id: 'org_nope', env: 'test', scopes: ['usage:read'] }, 400, 'unknown_org'],
    [{ org_id: ORG, env: 'test', scopes: ['usage:read'], is_acceptance_authority: false, seat_id: SEAT }, 400, 'validation_failed'],
    [{ org_id: ORG, env: 'test', scopes: ['usage:read'], is_acceptance_authority: true, seat_id: 'seat_nope' }, 400, 'unknown_seat'],
  ]
  for (const [body, status, error] of badKeys) {
    const res = await jsonOf(await adminReq(env, '/admin/api/keys', { method: 'POST', body }))
    assert.equal(res.status, status, `${JSON.stringify(body)} -> ${res.text}`)
    assert.equal(res.body.error, error, res.text)
  }
  // Seats are per org: an org_default seat cannot back an org_other authority key.
  const seatMismatch = await jsonOf(await adminReq(env, '/admin/api/keys', { method: 'POST', body: { org_id: 'org_other', env: 'live', scopes: ['requests:accept'], is_acceptance_authority: true, seat_id: SEAT } }))
  assert.equal(seatMismatch.status, 400)
  assert.equal(seatMismatch.body.error, 'seat_org_mismatch')
  // Explicit seat endpoint creates a separate authority seat for org_other.
  const newSeat = await jsonOf(await adminReq(env, '/admin/api/seats', { method: 'POST', body: { org_id: 'org_other', holder_ref: 'other-owner', reason: 'assign acceptance authority' } }))
  assert.equal(newSeat.status, 201, newSeat.text)
  assert.equal(newSeat.body.seat.org_id, 'org_other')
  const keyOnSeat = await issueKey(env, { org_id: 'org_other', seat_id: newSeat.body.seat.seat_id, label: 'on new seat' })
  assert.equal(keyOnSeat.seat_id, newSeat.body.seat.seat_id)
  assert.equal(keyOnSeat.is_acceptance_authority, true)
})

test('request creation rejects missing/malformed predicates and missing idempotency; tenant requests return no internal data', async () => {
  const env = makeEnv()
  const key = await issueKey(env)
  const p = key.plaintext_key

  // Missing predicate -> 400 predicate_required.
  const missing = await jsonOf(await createReq(env, p, { omitPredicate: true }))
  assert.equal(missing.status, 400)
  assert.equal(missing.body.error, 'predicate_required')
  // Malformed spec -> 400 predicate_spec_invalid.
  for (const bad of [
    { text: 'x', spec: { criteria: [{ type: 'nope' }] }, version: 1 },
    { text: 'x', spec: '{not json', version: 1 },
    { text: 'x', spec: { criteria: [] }, version: 1 },
    { text: '', spec: PREDICATE.spec, version: 1 },
    { text: 'x', spec: PREDICATE.spec, version: 9 },
  ]) {
    const res = await jsonOf(await createReq(env, p, { declared_predicate: bad }))
    assert.equal(res.status, 400, JSON.stringify(bad) + ' -> ' + res.text)
    assert.equal(res.body.error, 'predicate_spec_invalid', res.text)
  }
  // Missing idempotency key -> 400.
  const noIdem = await jsonOf(await tenantReq(env, p, '/v1/requests', { method: 'POST', body: { stage: 'research', declared_predicate: PREDICATE } }))
  assert.equal(noIdem.status, 400)
  assert.equal(noIdem.body.error, 'idempotency_key_required')
  // Unknown class / bad stage.
  const badClass = await jsonOf(await createReq(env, p, { request_class: 'nope', idempotency_key: 'idem-bad-class' }))
  assert.equal(badClass.status, 400)
  assert.equal(badClass.body.error, 'unknown_request_class')
  const badStage = await jsonOf(await createReq(env, p, { stage: 'has spaces', idempotency_key: 'idem-bad-stage' }))
  assert.equal(badStage.status, 400)
  assert.equal(badStage.body.error, 'validation_failed')
  const rows = (await adminLedger(env)).rows
  assert.equal(rows.length, 0, 'no request or ledger row was created by invalid calls')

  // Tenant responses never expose internal data: tokens, model names, internal cost, gateway
  // log ids or cache keys (the call-plan is the executor-facing routing contract and is
  // covered separately; open/closed request state stays customer-safe).
  const created = await createReqOk(env, p, { idempotency_key: 'idem-no-internal' })
  const rid = created.request.request_id
  const open = await jsonOf(await tenantReq(env, p, `/v1/requests/${rid}`))
  assert.equal(open.body.request.status, 'open')
  const openText = JSON.stringify(open.body).toLowerCase()
  for (const secret of ['internal_cost', 'tokens', 'gateway', 'cache_key', 'resolved_model', 'deepseek', 'cloudflare-auto-router']) {
    assert.equal(openText.includes(secret), false, `tenant request state must not include ${secret}`)
  }
  assert.equal((await jsonOf(await callReportReq(env, p, rid, { resolved_model: MODEL_V4, gateway_log_id: 'gw-secret-ref' }))).status, 201)
  const accepted = await jsonOf(await acceptReq(env, p, rid))
  assert.equal(accepted.status, 200)
  const closedText = JSON.stringify(accepted.body).toLowerCase()
  for (const secret of ['internal_cost', 'tokens', 'gateway', 'cache_key', 'resolved_model', 'deepseek', 'cloudflare-auto-router', 'gw-secret-ref']) {
    assert.equal(closedText.includes(secret), false, `tenant accept response must not include ${secret}`)
  }
  // The call-plan is the only tenant response that carries the server-side route + cache key,
  // and it requires the requests:report scope; it is the executor contract, not the customer
  // cost view.
  const created3 = await createReqOk(env, p, { idempotency_key: 'idem-callplan' })
  const planRes = await jsonOf(await callPlanReq(env, p, created3.request.request_id))
  assert.equal(planRes.status, 200)
  assert.equal(planRes.body.plan.transport_only, true)
  assert.equal(planRes.body.plan.model, MOE_MODEL)
})

test('admin orgs, request classes, seats and audit reads behave and are audited', async () => {
  const env = makeEnv()
  const key = await issueKey(env)
  const p = key.plaintext_key
  // Admin audit includes key.issue.
  const audit = await jsonOf(await adminReq(env, '/admin/api/audit'))
  assert.equal(audit.status, 200)
  assert.equal(audit.body.audit[0].action, 'key.issue')
  assert.equal(audit.body.audit[0].target_type, 'api_key')
  assert.equal(audit.text.includes(key.plaintext_key), false)
  // Org creation audited; duplicate rejected.
  const org = await jsonOf(await adminReq(env, '/admin/api/orgs', { method: 'POST', actor: 'ops', body: { org_id: 'org_new', name: 'New org', slug: 'new-org', reason: 'onboard' } }))
  assert.equal(org.status, 201, org.text)
  const dupOrg = await jsonOf(await adminReq(env, '/admin/api/orgs', { method: 'POST', body: { org_id: 'org_new', name: 'Again' } }))
  assert.equal(dupOrg.status, 409)
  assert.equal(dupOrg.body.error, 'org_exists')
  // Request class creation: new class inherits registry defaults; class-scope config can override.
  const cls = await jsonOf(await adminReq(env, '/admin/api/request-classes', { method: 'POST', body: { id: 'fast', display_name: 'Fast request', description: 'Lightweight' } }))
  assert.equal(cls.status, 201, cls.text)
  const dupCls = await jsonOf(await adminReq(env, '/admin/api/request-classes', { method: 'POST', body: { id: 'fast', display_name: 'Again' } }))
  assert.equal(dupCls.status, 409)
  const created = await createReqOk(env, p, { request_class: 'fast', idempotency_key: 'idem-fast' })
  const rid = created.request.request_id
  assert.equal(created.request.request_class, 'fast')
  assert.equal(created.request.quoted_price_usd, 10, 'default price inherited by a new class')
  // Override price for the new class at class scope.
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/config', { method: 'POST', body: { key: 'pricing.request_class.usd', scope: 'request_class:fast', value: '3.50', reason: 'cheap class' } }))).status, 200)
  const created2 = await createReqOk(env, p, { request_class: 'fast', idempotency_key: 'idem-fast-2' })
  assert.equal(created2.request.quoted_price_usd, 3.5, 'the class-scoped override applies to the next request; the in-flight one kept 10.00')
  assert.equal((await jsonOf(await callReportReq(env, p, rid, { resolved_model: MODEL_V4 }))).status, 201)
  const accept1 = await jsonOf(await acceptReq(env, p, rid))
  assert.equal(accept1.body.customer_price_usd, 10)
  assert.equal(accept1.body.request.request_class_version, 1)
  // Unknown seat/request-class on the admin read paths 405 for wrong methods.
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/orgs', { method: 'DELETE' }))).status, 405)
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/request-classes', { method: 'DELETE' }))).status, 405)
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/audit', { method: 'POST', body: {} }))).status, 405)
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/nope'))).status, 404)
  // Admin audit now includes org.create, request_class.create, config changes.
  const audit2 = await jsonOf(await adminReq(env, '/admin/api/audit'))
  assert.ok(audit2.body.audit.some((row) => row.action === 'org.create' && row.actor === 'ops'))
  assert.ok(audit2.body.audit.some((row) => row.action === 'request_class.create'))
})

// ---------------------------------------------------------------------------
// 15. HTTP surface checks: pages, methods, unknown routes
// ---------------------------------------------------------------------------

test('page shells and unknown routes: /admin and /billing are static GET-only shells; unknown routes 404; OPTIONS preflight works', async () => {
  const env = makeEnv()
  // GET shells.
  for (const path of ['/admin', '/admin/', '/billing', '/billing/']) {
    const res = await call(env, path)
    assert.equal(res.status, 200, `${path} -> ${res.status}`)
    assert.match(res.headers.get('content-type'), /text\/html/)
    assert.match(res.headers.get('content-security-policy'), /default-src 'none'/)
    assert.equal(res.headers.get('cache-control'), 'no-store')
  }
  // Non-GET on shells is refused.
  for (const [path, method] of [['/admin', 'POST'], ['/billing', 'POST'], ['/billing', 'DELETE']]) {
    const res = await jsonOf(await call(env, path, { method, body: {} }))
    assert.equal(res.status, 405, `${method} ${path}`)
    assert.equal(res.body.error, 'method_not_allowed')
  }
  // OPTIONS preflight is handled before auth (204).
  const preflight = await call(env, '/v1/requests', { method: 'OPTIONS' })
  assert.equal(preflight.status, 204)
  // Unknown routes.
  assert.equal((await jsonOf(await call(env, '/nope'))).status, 404)
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/nope'))).status, 404)
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/ledger/req_x/unknown'))).status, 404)
  // Unknown tenant route still requires a valid key first (401 without one).
  assert.equal((await jsonOf(await call(env, '/v1/nope'))).status, 401)
  // Pages contain no external asset or script references (self-contained).
  for (const html of [BILLING_PAGE_HTML, ADMIN_PAGE_HTML]) {
    assert.equal(/<script[^>]+src=/.test(html), false)
    assert.equal(/<link[^>]+href=/.test(html), false)
    assert.equal(/https?:\/\//.test(html), false, 'pages are self-contained; no external URLs')
    assert.equal(/@import/.test(html), false, 'no external CSS imports')
    assert.equal(/url\(/.test(html), false, 'no external CSS url() assets')
  }
})

test('inline page scripts parse as JavaScript (no framework, no build step)', () => {
  for (const [name, html] of [['billing', BILLING_PAGE_HTML], ['admin', ADMIN_PAGE_HTML]]) {
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1])
    assert.equal(scripts.length, 1, `${name} page has exactly one inline script`)
    assert.doesNotThrow(() => new Function(scripts[0]), `${name} inline script parses`)
    assert.equal(/<script[^>]*type="module"/.test(html), false, 'plain script, no module loader')
  }
})

test('admin console shell: chat operator, credential cards and secure reveal; plaintext never enters the transcript or browser storage', async () => {
  const env = makeEnv()
  const key = await issueKey(env)
  // Every admin mutation returns its audit id so plain-language confirmations can cite it.
  assert.equal(typeof key.audit_id, 'string')
  assert.match(key.audit_id, /^aud_/)
  const revoke = await jsonOf(await adminReq(env, `/admin/api/keys/${key.key_id}/revoke`, { method: 'POST', body: { reason: 'audit id test' } }))
  assert.equal(revoke.status, 200)
  assert.match(revoke.body.audit_id, /^aud_/)
  const org = await jsonOf(await adminReq(env, '/admin/api/orgs', { method: 'POST', body: { org_id: 'org_audit_id', name: 'Audit id org' } }))
  assert.equal(org.status, 201, org.text)
  assert.match(org.body.audit_id, /^aud_/)
  const cls = await jsonOf(await adminReq(env, '/admin/api/request-classes', { method: 'POST', body: { id: 'auditclass', display_name: 'Audit class' } }))
  assert.equal(cls.status, 201, cls.text)
  assert.match(cls.body.audit_id, /^aud_/)
  const seat = await jsonOf(await adminReq(env, '/admin/api/seats', { method: 'POST', body: { org_id: 'org_audit_id', holder_ref: 'auditor' } }))
  assert.equal(seat.status, 201, seat.text)
  assert.match(seat.body.audit_id, /^aud_/)
  const eg = await jsonOf(await adminReq(env, '/admin/api/egress-dispositions', { method: 'POST', body: { destination_host: 'audit.example', reason: 'audit id test' } }))
  assert.equal(eg.status, 201, eg.text)
  assert.match(eg.body.audit_id, /^aud_/)
  // Every returned audit id is readable from the append-only admin audit.
  const audit = await jsonOf(await adminReq(env, '/admin/api/audit?limit=200'))
  const ids = new Set(audit.body.audit.map((row) => row.audit_id))
  for (const id of [key.audit_id, revoke.body.audit_id, org.body.audit_id, cls.body.audit_id, seat.body.audit_id, eg.body.audit_id]) {
    assert.ok(ids.has(id), `audit ${id} present in the admin audit`)
  }
  // A reconciliation response also carries its audit id.
  const accepted = await seedAcceptedRequest(env, (await issueKey(env)).plaintext_key)
  const rec = await jsonOf(await adminReq(env, `/admin/api/ledger/${accepted.rid}/reconcile`, { method: 'POST', body: { internal_cost_actual_usd: 4.1, reason: 'audit id test reconcile' } }))
  assert.equal(rec.status, 200, rec.text)
  assert.match(rec.body.audit_id, /^aud_/)

  // Admin shell: chat-style operator console, credential cards and secure reveal modal.
  const admin = ADMIN_PAGE_HTML
  for (const marker of ['Operator console', 'id="consoleLog"', 'id="consoleInput"', 'id="consoleSend"', 'id="keyCards"', 'id="revealModal"', 'id="revealKeyValue"', 'id="revealHideBtn"', 'id="revealCopyBtn"', 'Re-authorize', 'Sign out', 'list vars', 'set-var', 'issue-key', 're-authorize-key', 'revoke-key', 'reconcile']) {
    assert.ok(admin.includes(marker), `admin shell includes ${marker}`)
  }
  // Customer page stays bare: no operator console, credential cards, reveal panel or actions.
  for (const marker of ['Operator console', 'consoleLog', 'consoleInput', 'keyCards', 'revealModal', 'revealKeyValue', 'Re-authorize', 'Sign out', 'issue-key', 'reconcile']) {
    assert.equal(BILLING_PAGE_HTML.includes(marker), false, `billing page must not contain ${marker}`)
  }
  // Plaintext can only reach the reveal modal input: never the console transcript or storage.
  const scripts = [...admin.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1])
  assert.equal(scripts.length, 1)
  const js = scripts[0]
  assert.equal(/localStorage/.test(js), false, 'no localStorage in the admin shell')
  assert.equal(/appendConsole\([^)]*plaintext_key/i.test(js), false, 'the key value is never appended to the console')
  assert.equal(/consoleLog[^\n;]*plaintext_key/i.test(js), false, 'the key value is never written into the console log element')
  assert.equal((js.match(/plaintext_key/g) || []).length, 1, 'plaintext_key is read in exactly one place: showKeyReveal() into the reveal modal input')
  assert.equal(/revealKeyValue'\)\.value = data\.plaintext_key/.test(js), true, 'the key value is assigned only to the reveal modal input')
  assert.equal(/sessionStorage\.setItem\([^)]*console/i.test(js), false, 'the console transcript is never persisted')
})

test('credential seam: Secrets Store bindings resolve ADMIN/Host tokens; credential references are metadata only and never store values', async () => {
  // resolveSecret: plain env string, per-secret binding .get(), {value} result, multi-secret .get(name), fail closed.
  assert.equal(await resolveSecret({ ADMIN_TOKEN: 'plain' }, 'ADMIN_TOKEN'), 'plain')
  assert.equal(await resolveSecret({ ADMIN_TOKEN_SECRET: { async get() { return 'from-store' } } }, 'ADMIN_TOKEN'), 'from-store')
  assert.equal(await resolveSecret({ ADMIN_TOKEN_SECRET: { async get() { return { value: 'wrapped' } } } }, 'ADMIN_TOKEN'), 'wrapped')
  assert.equal(await resolveSecret({ SECRETS_STORE: { async get(name) { return name === 'HOST_TOKEN' ? 'multi-host' : null } } }, 'HOST_TOKEN'), 'multi-host')
  assert.equal(await resolveSecret({}, 'ADMIN_TOKEN'), null)
  assert.equal(await resolveSecret({ ADMIN_TOKEN_SECRET: { async get() { throw new Error('store down') } } }, 'ADMIN_TOKEN'), null, 'binding failure fails closed')
  assert.deepEqual(await resolveHostTokens({ FINDINGS_TOKEN_SECRET: { async get() { return 'f-store' } }, HOST_TOKEN_SECRET: { async get() { return 'h-store' } } }), { findings: 'f-store', host: 'h-store' })
  assert.equal(await resolveAdminToken({ ADMIN_TOKEN: 'plain-admin' }), 'plain-admin')

  // The control-plane auth boundary accepts a Secrets Store binding for ADMIN_TOKEN and the Host tokens.
  const db = openDb()
  const env = makeEnv({ db })
  const key = await issueKey(env) // plain env ADMIN_TOKEN still works for tests/local
  const storeAdmin = 'store-admin-token'
  const envStore = makeEnv({
    db,
    ADMIN_TOKEN: undefined,
    FINDINGS_TOKEN: undefined,
    HOST_TOKEN: undefined,
    ADMIN_TOKEN_SECRET: { async get() { return storeAdmin } },
    FINDINGS_TOKEN_SECRET: { async get() { return 'store-findings' } },
    HOST_TOKEN_SECRET: { async get() { return 'store-host' } },
  })
  assert.equal((await call(envStore, '/admin/api/config', { bearer: storeAdmin })).status, 200)
  assert.equal((await call(envStore, '/admin/api/config', { bearer: 'wrong' })).status, 401)
  assert.equal((await call(envStore, '/admin/api/config')).status, 401)
  // Host egress path resolves both Host tokens through the bindings.
  const created = await createReqOk(env, key.plaintext_key, { idempotency_key: 'idem-cred-host' })
  const hostEgress = await jsonOf(await call(envStore, '/admin/api/egress-dispositions', {
    method: 'POST',
    bearer: 'store-findings',
    headers: { 'x-host-token': 'store-host' },
    body: { destination_host: 'blocked.example', reason: 'binding-resolved host token', request_id: created.request.request_id },
  }))
  assert.equal(hostEgress.status, 201, hostEgress.text)
  assert.equal(hostEgress.body.disposition.recorded_by, 'host')
  assert.equal((await call(envStore, '/admin/api/egress-dispositions', { method: 'POST', bearer: 'store-findings', headers: { 'x-host-token': 'wrong' }, body: { destination_host: 'blocked.example', reason: 'bad host token' } })).status, 401)

  // Credential references: seeded metadata from Cloudflare Secrets Store; no value columns or fields.
  const creds = await jsonOf(await adminReq(env, '/admin/api/credential-references'))
  assert.equal(creds.status, 200, creds.text)
  assert.equal(creds.body.store.name, 'glaude-gode')
  assert.equal(creds.body.store.id, '069bb93326014bbfb1de15fefd410972')
  assert.equal(creds.body.references.length, 5)
  const gh = creds.body.references.find((ref) => ref.reference_id === 'ref_gh_token')
  assert.equal(gh.provider, 'github')
  assert.equal(gh.secret_name, 'GH_TOKEN')
  assert.equal(gh.status, 'active')
  assert.deepEqual(gh.scopes, ['workers'])
  assert.equal(gh.metadata_only, true)
  const byok = creds.body.references.find((ref) => ref.reference_id === 'ref_ai_gateway_byok')
  assert.equal(byok.status, 'scope_gap')
  assert.match(byok.notes, /ai_gateway scope/)
  for (const ref of creds.body.references) {
    assert.equal('value' in ref, false)
    assert.equal('secret' in ref, false)
    assert.equal('token' in ref, false)
  }
  for (const ref of creds.body.references.filter((row) => row.provider === 'aios-findings-worker')) assert.equal(ref.status, 'planned')
  // Register a metadata reference (audited, audit id returned).
  const reg = await jsonOf(await adminReq(env, '/admin/api/credential-references', {
    method: 'POST',
    actor: 'ops@example',
    body: { reference_id: 'ref_test_provider', provider: 'test-provider', account: 'test-account', secret_name: 'TEST_PROVIDER_KEY', store_id: '069bb93326014bbfb1de15fefd410972', scopes: ['workers', 'ai_gateway'], status: 'active', flow: 'api-key', remote: 'api.example.test', notes: 'metadata only', reason: 'register a test provider reference' },
  }))
  assert.equal(reg.status, 201, reg.text)
  assert.match(reg.body.audit_id, /^aud_/)
  assert.equal(reg.body.reference.reference_id, 'ref_test_provider')
  assert.deepEqual(reg.body.reference.scopes, ['workers', 'ai_gateway'])
  assert.equal(reg.body.reference.store_name, 'glaude-gode')
  // A metadata update keeps the row + audit history; secret values are refused.
  const upd = await jsonOf(await adminReq(env, '/admin/api/credential-references', { method: 'POST', body: { reference_id: 'ref_test_provider', provider: 'test-provider', secret_name: 'TEST_PROVIDER_KEY', store_id: '069bb93326014bbfb1de15fefd410972', scopes: ['workers'], status: 'disabled', reason: 'disable' } }))
  assert.equal(upd.status, 200, upd.text)
  assert.equal(upd.body.reference.status, 'disabled')
  for (const field of ['value', 'secret', 'secret_value', 'token', 'credential', 'password', 'key']) {
    const rejected = await jsonOf(await adminReq(env, '/admin/api/credential-references', { method: 'POST', body: { provider: 'x', secret_name: 'X', store_id: '069bb93326014bbfb1de15fefd410972', scopes: ['workers'], [field]: 'super-secret-credential-value' } }))
    assert.equal(rejected.status, 400, `${field} -> ${rejected.text}`)
    assert.equal(rejected.body.error, 'secret_values_not_accepted')
  }
  const badStore = await jsonOf(await adminReq(env, '/admin/api/credential-references', { method: 'POST', body: { provider: 'x', secret_name: 'X', store_id: 'not-a-store-id', scopes: ['workers'] } }))
  assert.equal(badStore.status, 400)
  // No secret value reached D1 anywhere: no value column and the DB text never contains the attempted value.
  const columns = db.prepare('PRAGMA table_info(credential_reference)').all().map((row) => row.name)
  assert.equal(columns.some((name) => /^(value|secret|secret_value|token|credential|password|key)$/.test(name)), false)
  const dump = JSON.stringify(db.prepare('SELECT * FROM credential_reference').all())
  assert.equal(dump.includes('super-secret-credential-value'), false)
  // Audit rows record metadata only.
  const audit = db.prepare("SELECT * FROM admin_audit WHERE action='credential_reference.register' ORDER BY at").all()
  assert.equal(audit.length, 2)
  assert.equal(audit[0].actor, 'ops@example')
  assert.equal(audit[0].detail_json.includes('super-secret-credential-value'), false)
  // Tenant keys and the findings bearer cannot read or write credential references.
  assert.equal((await tenantReq(env, key.plaintext_key, '/admin/api/credential-references')).status, 401)
  assert.equal((await call(env, '/admin/api/credential-references', { bearer: FINDINGS_TOKEN })).status, 401)
  // Customer page stays free of the credential registry; admin cards say Cloudflare Secrets Store.
  for (const marker of ['Cloudflare Secrets Store', 'credentialCards', 'credential-references', 'list credentials']) {
    assert.equal(BILLING_PAGE_HTML.includes(marker), false, `billing page must not contain ${marker}`)
  }
  assert.ok(ADMIN_PAGE_HTML.includes('Cloudflare Secrets Store'))
  assert.ok(ADMIN_PAGE_HTML.includes('id="credentialCards"'))
  assert.ok(ADMIN_PAGE_HTML.includes('id="credRegisterBtn"'))
  assert.ok(ADMIN_PAGE_HTML.includes('list credentials'))
})

// ---------------------------------------------------------------------------
// 16. Review fixes: B1, M1-M3, m1-m7 and host-based root routing
// ---------------------------------------------------------------------------

test('B1 + M2 context ceiling: explicit context_tokens:0 cannot hide tokens_in; accept rechecks max call context against the final class ceiling', async () => {
  const db = openDb()
  const env = makeEnv({ db })
  const key = await issueKey(env)
  const p = key.plaintext_key

  // B1: explicit context_tokens 0 with tokens_in 1.5M is rejected outright (no call recorded,
  // no ledger row, no bill).
  const r1 = await createReqOk(env, p, { idempotency_key: 'idem-b1' })
  const b1 = await jsonOf(await callReportReq(env, p, r1.request.request_id, { context_tokens: 0, tokens_in: 1_500_000, tokens_out: 10, resolved_model: MODEL_V4, gateway_log_id: 'gw-b1' }))
  assert.equal(b1.status, 400, b1.text)
  assert.equal(b1.body.ok, false)
  assert.equal(b1.body.error, 'validation_failed')
  assert.ok(b1.body.errors.some((e) => e.includes('context_tokens must be >= tokens_in')), b1.text)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_call WHERE request_id=?').get(r1.request.request_id).n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_ledger WHERE request_id=?').get(r1.request.request_id).n, 0)
  // An omitted context_tokens with tokens_in 1.5M is governed by tokens_in and held (zero bill).
  const b1Held = await jsonOf(await callReportReq(env, p, r1.request.request_id, { tokens_in: 1_500_000, tokens_out: 10, resolved_model: MODEL_V4, gateway_log_id: 'gw-b1b' }))
  assert.equal(b1Held.status, 409, b1Held.text)
  assert.equal(b1Held.body.ok, false)
  assert.equal(b1Held.body.error, 'held_at_class_ceiling')
  assert.equal(b1Held.body.held, true)
  assert.equal(b1Held.body.blocker, 'class_ceiling:context_tokens')
  assert.equal(b1Held.body.block.requested, 1_500_000)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_call WHERE request_id=?').get(r1.request.request_id).n, 0, 'a held call is never recorded')
  // A genuinely small call with explicit context_tokens 0 still works.
  const r2 = await createReqOk(env, p, { idempotency_key: 'idem-b1-zero' })
  const zero = await jsonOf(await callReportReq(env, p, r2.request.request_id, { context_tokens: 0, tokens_in: 0, tokens_out: 100, resolved_model: MODEL_V4, gateway_log_id: 'gw-b1-zero' }))
  assert.equal(zero.status, 201, zero.text)
  assert.equal(db.prepare('SELECT context_tokens FROM request_call WHERE request_id=?').get(r2.request.request_id).context_tokens, 0)

  // M2: run above the standard ceiling under an approved extended class, then change back to
  // standard and try to accept. Accept rechecks the largest recorded call context against the
  // FINAL class ceiling: the request is held with a named blocker and zero bill (never $10).
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/request-classes', { method: 'POST', body: { id: 'extended', display_name: 'Extended request' } }))).status, 201)
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/config', { method: 'POST', body: { key: 'request.context_ceiling_tokens', scope: 'request_class:extended', value: 2000000, reason: 'extended ceiling for M2' } }))).status, 200)
  assert.equal((await jsonOf(await adminReq(env, '/admin/api/config', { method: 'POST', body: { key: 'pricing.request_class.usd', scope: 'request_class:extended', value: '25.00', reason: 'extended price for M2' } }))).status, 200)
  const r3 = await createReqOk(env, p, { idempotency_key: 'idem-m2' })
  const r3Id = r3.request.request_id
  const up = await jsonOf(await tenantReq(env, p, `/v1/requests/${r3Id}/class-change`, { method: 'POST', body: { request_class: 'extended', reason: 'approved extended class' } }))
  assert.equal(up.status, 200, up.text)
  assert.equal(up.body.to_class, 'extended')
  assert.equal(up.body.quoted_price_usd, 25)
  const big = await jsonOf(await callReportReq(env, p, r3Id, { context_tokens: 1_500_000, tokens_in: 1_500_000, tokens_out: 0, resolved_model: MODEL_V4, gateway_log_id: 'gw-m2' }))
  assert.equal(big.status, 201, big.text)
  const down = await jsonOf(await tenantReq(env, p, `/v1/requests/${r3Id}/class-change`, { method: 'POST', body: { request_class: 'standard', reason: 'return to standard before accept' } }))
  assert.equal(down.status, 200, down.text)
  assert.equal(down.body.to_class, 'standard')
  assert.equal(down.body.quoted_price_usd, 10)
  const acceptM2 = await jsonOf(await acceptReq(env, p, r3Id))
  assert.equal(acceptM2.status, 409, acceptM2.text)
  assert.equal(acceptM2.body.ok, false)
  assert.equal(acceptM2.body.error, 'held_at_class_ceiling')
  assert.equal(acceptM2.body.held, true)
  assert.equal(acceptM2.body.acceptance_result, 'held')
  assert.equal(acceptM2.body.blocker, 'class_ceiling:context_tokens')
  assert.deepEqual(acceptM2.body.block, { code: 'class_ceiling', dimension: 'context_tokens', limit: 1000000, requested: 1500000, blocker: 'class_ceiling:context_tokens' })
  assert.equal(acceptM2.body.billable, false)
  assert.equal(acceptM2.body.customer_price_usd, 0)
  const m2Row = (await adminLedger(env, `?request_id=${r3Id}`)).rows[0]
  assert.equal(m2Row.acceptance_result, 'held')
  assert.equal(m2Row.billable, false)
  assert.equal(m2Row.customer_price_usd, 0)
  assert.equal(m2Row.blocker, 'class_ceiling:context_tokens')
  assert.equal(m2Row.attempts, 1, 'the earlier 1.5M call remains recorded for audit')
  assert.equal((await adminLedger(env, `?request_id=${r3Id}&billable=true`)).rows.length, 0)
})

test('M1 env isolation: test and live keys are fully separated for reads, calls, accept/reject, idempotency and usage', async () => {
  const db = openDb()
  const env = makeEnv({ db })
  const liveKey = await issueKey(env, { env: 'live', label: 'live isolation' })
  const testKey = await issueKey(env, { env: 'test', label: 'test isolation' })
  const pLive = liveKey.plaintext_key
  const pTest = testKey.plaintext_key

  // The same idempotency key in test and live creates two independent requests (no collision).
  const liveReq = await createReqOk(env, pLive, { idempotency_key: 'idem-env-shared' })
  const testReq = await createReqOk(env, pTest, { idempotency_key: 'idem-env-shared' })
  const liveId = liveReq.request.request_id
  const testId = testReq.request.request_id
  assert.notEqual(liveId, testId)
  // env is recorded on the request row; tenant responses stay env-agnostic/customer-safe.
  assert.equal(db.prepare('SELECT env FROM billing_request WHERE request_id=?').get(liveId).env, 'live')
  assert.equal(db.prepare('SELECT env FROM billing_request WHERE request_id=?').get(testId).env, 'test')
  // Replaying the shared idempotency key inside each env returns that env's own request
  // (200 replayed, never the other env's request).
  const liveReplay = await jsonOf(await createReq(env, pLive, { idempotency_key: 'idem-env-shared' }))
  assert.equal(liveReplay.status, 200, liveReplay.text)
  assert.equal(liveReplay.body.replayed, true)
  assert.equal(liveReplay.body.request_id, liveId)
  const testReplay = await jsonOf(await createReq(env, pTest, { idempotency_key: 'idem-env-shared' }))
  assert.equal(testReplay.status, 200, testReplay.text)
  assert.equal(testReplay.body.replayed, true)
  assert.equal(testReplay.body.request_id, testId)

  // Record + accept the live request.
  assert.equal((await jsonOf(await callReportReq(env, pLive, liveId, { gateway_log_id: 'gw-env-live' }))).status, 201)
  const acceptedLive = await jsonOf(await acceptReq(env, pLive, liveId))
  assert.equal(acceptedLive.status, 200, acceptedLive.text)
  assert.equal(acceptedLive.body.billable, true)

  // A test key cannot read, call on, accept, reject, close or class-change the live request.
  const crossCalls = [
    ['GET request', await tenantReq(env, pTest, `/v1/requests/${liveId}`)],
    ['list requests', await tenantReq(env, pTest, '/v1/requests')],
    ['call-plan', await callPlanReq(env, pTest, liveId, { prompt_hash: PROMPT_HASH })],
    ['call report', await callReportReq(env, pTest, liveId, { gateway_log_id: 'gw-env-cross' })],
    ['accept', await acceptReq(env, pTest, liveId)],
    ['reject', await rejectReq(env, pTest, liveId, { reason: 'cross-env reject' })],
    ['close', await tenantReq(env, pTest, `/v1/requests/${liveId}/close`, { method: 'POST', body: { result: 'aborted', reason: 'cross-env close' } })],
    ['class-change', await tenantReq(env, pTest, `/v1/requests/${liveId}/class-change`, { method: 'POST', body: { request_class: 'standard', reason: 'cross-env class change' } })],
  ]
  for (const [label, res] of crossCalls) {
    if (label === 'list requests') {
      const parsed = await jsonOf(res)
      assert.equal(parsed.status, 200)
      assert.equal(parsed.body.requests.some((r) => r.request_id === liveId), false, 'test list must not show the live request')
      assert.ok(parsed.body.requests.every((r) => r.request_id === testId))
      continue
    }
    assert.equal(res.status, 404, `test key ${label} on a live request must be 404 not found`)
  }
  // Symmetric: the live key cannot touch the test request.
  assert.equal((await tenantReq(env, pLive, `/v1/requests/${testId}`)).status, 404)
  assert.equal((await callPlanReq(env, pLive, testId, { prompt_hash: PROMPT_HASH })).status, 404)
  assert.equal((await callReportReq(env, pLive, testId, { gateway_log_id: 'gw-env-cross-2' })).status, 404)
  assert.equal((await acceptReq(env, pLive, testId)).status, 404)
  assert.equal((await rejectReq(env, pLive, testId, { reason: 'cross-env' })).status, 404)
  const liveList = (await jsonOf(await tenantReq(env, pLive, '/v1/requests'))).body
  assert.deepEqual(liveList.requests.map((r) => r.request_id), [liveId])

  // Tenant usage and CSV/JSON exports are env-scoped; a test key never sees live rows.
  const liveUsage = (await jsonOf(await tenantReq(env, pLive, '/v1/usage'))).body
  const testUsage = (await jsonOf(await tenantReq(env, pTest, '/v1/usage'))).body
  assert.deepEqual(liveUsage.requests.map((r) => r.request_id), [liveId])
  assert.equal(testUsage.requests.length, 0, 'test usage never leaks live rows')
  assert.equal(liveUsage.summary.requests_total, 1)
  assert.equal(testUsage.summary.requests_total, 0)
  const liveCsv = parseCsv(await (await tenantReq(env, pLive, '/v1/usage/export.csv')).text())
  const testCsvText = await (await tenantReq(env, pTest, '/v1/usage/export.csv')).text()
  assert.equal(liveCsv.length, 1)
  assert.equal(testCsvText.trim().split('\n').length, 1, 'test CSV export is header only')
  const testJson = (await jsonOf(await tenantReq(env, pTest, '/v1/usage/export.json'))).body
  assert.equal(testJson.requests.length, 0)

  // Accepting the test request writes a separate test-env ledger row; admin export can filter
  // by env, and each env's effective rows carry the right env.
  assert.equal((await jsonOf(await callReportReq(env, pTest, testId, { gateway_log_id: 'gw-env-test' }))).status, 201)
  const acceptedTest = await jsonOf(await acceptReq(env, pTest, testId))
  assert.equal(acceptedTest.status, 200, acceptedTest.text)
  assert.equal(acceptedTest.body.billable, true)
  const liveRows = (await adminLedger(env, '?env=live')).rows
  const testRows = (await adminLedger(env, '?env=test')).rows
  assert.deepEqual(liveRows.map((r) => r.request_id), [liveId])
  assert.deepEqual(testRows.map((r) => r.request_id), [testId])
  assert.ok(liveRows.every((r) => r.env === 'live'))
  assert.ok(testRows.every((r) => r.env === 'test'))
  const liveAdminCsv = parseCsv(await (await adminReq(env, '/admin/api/ledger/export.csv?env=live')).text())
  assert.equal(liveAdminCsv.length, 1)
  assert.equal(liveAdminCsv[0].request_id, liveId)
})

test('M3 INSERT OR REPLACE cannot bypass append-only / no-delete / immutability triggers (recursive_triggers=0)', async () => {
  const db = openDb()
  const env = makeEnv({ db })
  const key = await issueKey(env)
  const p = key.plaintext_key
  // SQLite/D1 default: DELETE triggers do not fire when REPLACE deletes a conflicting row.
  assert.equal(db.prepare('PRAGMA recursive_triggers').get().recursive_triggers, 0)
  const { rid } = await seedAcceptedRequest(env, p)
  const ledger = db.prepare('SELECT * FROM request_ledger WHERE request_id=?').get(rid)
  const call = db.prepare('SELECT * FROM request_call WHERE request_id=?').get(rid)
  const event = db.prepare('SELECT * FROM request_event WHERE request_id=? ORDER BY seq LIMIT 1').get(rid)
  await adminReq(env, '/admin/api/config', { method: 'POST', body: { key: 'router.temperature', value: 0.2, reason: 'replace guard test' } })
  const cfgAudit = db.prepare('SELECT * FROM middleware_config_audit LIMIT 1').get()
  const cfgRow = db.prepare("SELECT * FROM middleware_config WHERE key='router.temperature' AND scope='global'").get()
  const snapshot = db.prepare('SELECT * FROM middleware_config_snapshot WHERE version=1 LIMIT 1').get()
  const version = db.prepare('SELECT * FROM middleware_config_version WHERE version=1').get()
  const adminAudit = db.prepare('SELECT * FROM admin_audit LIMIT 1').get()
  const eg = await jsonOf(await adminReq(env, '/admin/api/egress-dispositions', { method: 'POST', body: { destination_host: 'evil.example', reason: 'replace guard test', org_id: ORG } }))
  assert.equal(eg.status, 201)
  const egRow = db.prepare('SELECT * FROM egress_disposition LIMIT 1').get()
  const keyRow = db.prepare('SELECT * FROM api_key WHERE key_id=?').get(key.key_id)
  const reqRow = db.prepare('SELECT * FROM billing_request WHERE request_id=?').get(rid)
  const orgRow = db.prepare("SELECT * FROM org WHERE org_id='org_default'").get()
  const seatRow = db.prepare("SELECT * FROM acceptance_seat WHERE seat_id='seat_default'").get()
  const classRow = db.prepare("SELECT * FROM request_class WHERE id='standard' AND version=1").get()
  const credRow = db.prepare("SELECT * FROM credential_reference WHERE reference_id='ref_gh_token'").get()

  // REPLACE into a table: overwrite the conflicting row's non-key columns with a marker so a
  // successful bypass would be visible.
  const replaceInto = (table, row) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name)
    db.prepare(`INSERT OR REPLACE INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => row[c] ?? null))
  }
  const refused = (table, row, re, label) => assert.throws(() => replaceInto(table, row), re, label)
  refused('request_ledger', { ...ledger, billable: 0 }, /request_ledger_no_replace/, 'ledger replace same row')
  refused('request_ledger', { ...ledger, ledger_id: 'led_new_id' }, /request_ledger_no_replace/, 'ledger replace same request/revision')
  refused('request_call', { ...call, tokens_in: 1 }, /request_call_no_replace/, 'call replace same id')
  refused('request_call', { ...call, call_id: 'call_new_id_1', call_ref: call.call_ref }, /request_call_no_replace/, 'call replace same call_ref')
  refused('request_call', { ...call, call_id: 'call_new_id_2', call_ref: null, seq: call.seq }, /request_call_no_replace/, 'call replace same seq')
  refused('request_event', { ...event, event_type: 'tampered' }, /request_event_no_replace/, 'event replace same id')
  refused('request_event', { ...event, event_id: 'evt_new_id' }, /request_event_no_replace/, 'event replace same request/seq')
  refused('admin_audit', { ...adminAudit, action: 'tampered' }, /admin_audit_no_replace/, 'admin_audit replace')
  refused('middleware_config_audit', { ...cfgAudit, new_value: '9' }, /middleware_config_audit_no_replace/, 'config audit replace')
  refused('middleware_config_snapshot', { ...snapshot, value: '9' }, /middleware_config_snapshot_no_replace/, 'config snapshot replace')
  refused('middleware_config_version', { ...version, reason: 'tampered' }, /middleware_config_version_no_replace/, 'config version replace')
  refused('middleware_config', { ...cfgRow, value: '9' }, /middleware_config_no_replace/, 'middleware_config replace')
  refused('egress_disposition', { ...egRow, reason: 'tampered' }, /egress_disposition_no_replace/, 'egress replace')
  refused('api_key', { ...keyRow, hash: 'c'.repeat(64) }, /api_key_no_replace/, 'api_key replace same id')
  refused('api_key', { ...keyRow, key_id: 'key_new_id', prefix: 'aios_live_ffffffff' }, /api_key_no_replace/, 'api_key replace same hash')
  refused('billing_request', { ...reqRow, acceptance_result: 'rejected' }, /billing_request_no_replace/, 'request replace same id')
  refused('billing_request', { ...reqRow, request_id: 'req_new_id' }, /billing_request_no_replace/, 'request replace same org/env/idempotency')
  refused('org', { ...orgRow, name: 'Tampered org' }, /org_no_replace/, 'org replace')
  refused('acceptance_seat', { ...seatRow, holder_ref: 'tampered' }, /acceptance_seat_no_replace/, 'seat replace')
  refused('request_class', { ...classRow, display_name: 'Tampered' }, /request_class_no_replace/, 'class replace')
  refused('credential_reference', { ...credRow, secret_name: 'TAMPERED' }, /credential_reference_no_replace/, 'credential reference replace')

  // The originals were not deleted or changed (the guard aborted before conflict resolution).
  const ledgerAfter = db.prepare('SELECT * FROM request_ledger WHERE request_id=?').all(rid)
  assert.equal(ledgerAfter.length, 1)
  assert.equal(ledgerAfter[0].ledger_id, ledger.ledger_id)
  assert.equal(ledgerAfter[0].billable, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_ledger').get().n, 1)
  assert.equal(db.prepare('SELECT hash FROM api_key WHERE key_id=?').get(key.key_id).hash, keyRow.hash)
  assert.equal(db.prepare("SELECT name FROM org WHERE org_id='org_default'").get().name, orgRow.name)
  assert.equal(db.prepare("SELECT secret_name FROM credential_reference WHERE reference_id='ref_gh_token'").get().secret_name, 'GH_TOKEN')
  assert.equal(db.prepare("SELECT display_name FROM request_class WHERE id='standard' AND version=1").get().display_name, classRow.display_name)
  assert.equal(db.prepare('SELECT value FROM middleware_config WHERE key=? AND scope=?').get('router.temperature', 'global').value, '0.2')

  // Normal inserts of NEW rows still work under the guards: append still appends.
  db.prepare('INSERT INTO request_event (event_id, request_id, seq, event_type, payload_json, actor, at) VALUES (?,?,?,?,?,?,?)').run('evt_guard_ok', rid, 999, 'guard_probe', '{}', 'test', '2026-12-25T12:00:00.000Z')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_event WHERE event_id=?').get('evt_guard_ok').n, 1)
  const columns = db.prepare('PRAGMA table_info(request_ledger)').all().map((c) => c.name)
  const rev2 = { ...ledger, ledger_id: 'led_guard_rev2', revision: 2, supersedes_ledger_id: ledger.ledger_id, internal_cost_actual: 5, reconciliation_delta: 1, reconciled_at: '2026-12-25T12:05:00.000Z', reconciliation_source: 'provider_invoice', correction_reason: 'guard probe' }
  db.prepare(`INSERT INTO request_ledger (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`).run(...columns.map((c) => rev2[c] ?? null))
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_ledger WHERE request_id=?').get(rid).n, 2)
  assert.equal(db.prepare('SELECT ledger_id FROM request_ledger_effective WHERE request_id=?').get(rid).ledger_id, 'led_guard_rev2')
})

test('0052 replays cleanly under the no-replace guards (seeds use WHERE NOT EXISTS)', () => {
  const db = openDb()
  const tables = ['org', 'acceptance_seat', 'request_class', 'middleware_config_version', 'middleware_config', 'middleware_config_snapshot', 'credential_reference']
  const before = Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n]))
  assert.deepEqual(before, { org: 1, acceptance_seat: 1, request_class: 1, middleware_config_version: 1, middleware_config: 20, middleware_config_snapshot: 20, credential_reference: 5 })
  // Re-applying 0052 must insert 0 rows and never trip a no-replace guard.
  db.exec(readFileSync(new URL('0052_billing_control_plane.sql', MIG), 'utf8'))
  for (const t of tables) assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n, before[t], `${t} count unchanged on replay`)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM credential_reference').get().n, 5)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM middleware_config_snapshot').get().n, 20)
})

test('m1/m2 call_ref replay: replay before status check; fingerprint covers context, peaks, failure fields, costs and latency', async () => {
  const env = makeEnv()
  const key = await issueKey(env)
  const p = key.plaintext_key

  // A successful call recorded with a call_ref; an identical retried report replays after close.
  const r1 = await createReqOk(env, p, { idempotency_key: 'idem-replay-close' })
  const id1 = r1.request.request_id
  const base = { call_ref: 'call-ref-1', tokens_in: 400_000, tokens_out: 100_000, context_tokens: 500_000, containers_used: 2, agent_slots_peak: 3, cost_estimate_usd: 1.2, cost_actual_usd: 1.1, latency_ms: 40, gateway_log_id: 'gw-replay-1' }
  const first = await jsonOf(await callReportReq(env, p, id1, { ...base }))
  assert.equal(first.status, 201, first.text)
  const replayOpen = await jsonOf(await callReportReq(env, p, id1, { ...base }))
  assert.equal(replayOpen.status, 200, replayOpen.text)
  assert.equal(replayOpen.body.replayed, true)
  assert.equal((await jsonOf(await acceptReq(env, p, id1))).status, 200)
  // Replaying the same call report after close replays (does not return request_closed).
  const replayClosed = await jsonOf(await callReportReq(env, p, id1, { ...base }))
  assert.equal(replayClosed.status, 200, replayClosed.text)
  assert.equal(replayClosed.body.replayed, true)
  assert.equal(replayClosed.body.call.seq, 1)
  assert.equal(replayClosed.body.request.status, 'closed')
  // A new call_ref after close is still refused (the request is closed).
  const afterClose = await jsonOf(await callReportReq(env, p, id1, { ...base, call_ref: 'call-ref-new', gateway_log_id: 'gw-replay-new' }))
  assert.equal(afterClose.status, 409)
  assert.equal(afterClose.body.error, 'request_closed')
  // A conflicting replay after close is a conflict, not a replay.
  const conflictAfterClose = await jsonOf(await callReportReq(env, p, id1, { ...base, tokens_out: 999_999 }))
  assert.equal(conflictAfterClose.status, 409)
  assert.equal(conflictAfterClose.body.error, 'call_conflict')

  // m2: every semantic field participates in the replay fingerprint.
  const r2 = await createReqOk(env, p, { idempotency_key: 'idem-replay-fp' })
  const id2 = r2.request.request_id
  const fpBase = { call_ref: 'call-ref-fp', tokens_in: 250_000, tokens_out: 100_000, context_tokens: 300_000, containers_used: 1, agent_slots_peak: 2, cost_estimate_usd: 2.5, cost_actual_usd: 2.25, latency_ms: 25, gateway_log_id: 'gw-fp' }
  assert.equal((await jsonOf(await callReportReq(env, p, id2, { ...fpBase }))).status, 201)
  for (const [label, override] of [
    ['context_tokens', { context_tokens: 350_000 }],
    ['containers_used', { containers_used: 2 }],
    ['agent_slots_peak', { agent_slots_peak: 4 }],
    ['cost_estimate_usd', { cost_estimate_usd: 2.6 }],
    ['cost_actual_usd', { cost_actual_usd: 2.3 }],
    ['latency_ms', { latency_ms: 26 }],
    ['tokens_out', { tokens_out: 100_001 }],
  ]) {
    const res = await jsonOf(await callReportReq(env, p, id2, { ...fpBase, ...override }))
    assert.equal(res.status, 409, `${label}: ${res.text}`)
    assert.equal(res.body.error, 'call_conflict', label)
  }
  // Original reported an explicit actual; replaying without one is a conflict (not the same report).
  const omittedActual = await jsonOf(await callReportReq(env, p, id2, { ...fpBase, cost_actual_usd: undefined }))
  assert.equal(omittedActual.status, 409)
  assert.equal(omittedActual.body.error, 'call_conflict')
  // Identical replay still succeeds.
  const replayFp = await jsonOf(await callReportReq(env, p, id2, { ...fpBase }))
  assert.equal(replayFp.status, 200, replayFp.text)
  assert.equal(replayFp.body.replayed, true)

  // Failure origin/reason are part of the fingerprint for failed calls.
  const r3 = await createReqOk(env, p, { idempotency_key: 'idem-replay-fail' })
  const id3 = r3.request.request_id
  const failBase = { call_ref: 'call-ref-fail', outcome: 'error', failure_origin: 'provider', failure_reason: 'provider_502', gateway_log_id: 'gw-fail-replay', tokens_in: 100, tokens_out: 0, resolved_model: MODEL_V4 }
  assert.equal((await jsonOf(await callReportReq(env, p, id3, { ...failBase }))).status, 201)
  assert.equal((await jsonOf(await callReportReq(env, p, id3, { ...failBase }))).body.replayed, true)
  assert.equal((await jsonOf(await callReportReq(env, p, id3, { ...failBase, failure_origin: 'ours' }))).status, 409)
  assert.equal((await jsonOf(await callReportReq(env, p, id3, { ...failBase, failure_reason: 'provider_503' }))).status, 409)

  // Held request: replay before status check.
  const r4 = await createReqOk(env, p, { idempotency_key: 'idem-replay-held' })
  const id4 = r4.request.request_id
  const heldBase = { call_ref: 'call-ref-held', tokens_in: 100, tokens_out: 0, resolved_model: MODEL_V4, gateway_log_id: 'gw-held-replay' }
  assert.equal((await jsonOf(await callReportReq(env, p, id4, { ...heldBase }))).status, 201)
  assert.equal((await jsonOf(await callPlanReq(env, p, id4, { context_tokens: 1_500_000 }))).status, 409)
  const replayHeld = await jsonOf(await callReportReq(env, p, id4, { ...heldBase }))
  assert.equal(replayHeld.status, 200, replayHeld.text)
  assert.equal(replayHeld.body.replayed, true)
  assert.equal(replayHeld.body.request.status, 'closed')
})

test('m3/m4 bookkeeping: bounded roundUsd/reconcile, accepted_by only for accepted, zero-call reconciled_at null', async () => {
  const db = openDb()
  const env = makeEnv({ db })
  const key = await issueKey(env)
  const p = key.plaintext_key

  // roundUsd never returns Infinity/NaN for non-finite or overflowing input.
  assert.equal(roundUsd(1e308), null)
  assert.equal(roundUsd(-1e308), null)
  assert.equal(roundUsd(Infinity), null)
  assert.equal(roundUsd(Number.NaN), null)
  assert.equal(roundUsd(1.2345678), 1.234568)

  // A rejection is not an acceptance: accepted_by / accepted_at null, deciding seat recorded.
  const rejReq = await createReqOk(env, p, { idempotency_key: 'idem-m4-rej' })
  assert.equal((await jsonOf(await callReportReq(env, p, rejReq.request.request_id))).status, 201)
  assert.equal((await jsonOf(await rejectReq(env, p, rejReq.request.request_id, { reason: 'm4 reject' }))).status, 200)
  const rejRow = (await adminLedger(env, `?request_id=${rejReq.request.request_id}`)).rows[0]
  assert.equal(rejRow.accepted_by, null)
  assert.equal(rejRow.accepted_at, null)
  assert.equal(rejRow.seat_id, SEAT)
  assert.equal(rejRow.billable, false)

  // Zero-call held row: reconciled_at null, source null, costs zero.
  const hReq = await createReqOk(env, p, { idempotency_key: 'idem-m4-held0' })
  assert.equal((await jsonOf(await callPlanReq(env, p, hReq.request.request_id, { context_tokens: 1_500_000 }))).status, 409)
  const heldRow = (await adminLedger(env, `?request_id=${hReq.request.request_id}`)).rows[0]
  assert.equal(heldRow.internal_calls_count, 0)
  assert.equal(heldRow.reconciled_at, null)
  assert.equal(heldRow.reconciliation_source, null)
  assert.equal(heldRow.internal_cost_actual, 0)
  assert.equal(heldRow.internal_cost_estimate, 0)

  // Zero-call aborted close: reconciled_at null as well.
  const aReq = await createReqOk(env, p, { idempotency_key: 'idem-m4-abort0' })
  assert.equal((await jsonOf(await tenantReq(env, p, `/v1/requests/${aReq.request.request_id}/close`, { method: 'POST', body: { result: 'aborted', reason: 'no calls, aborted' } }))).status, 200)
  const aRow = (await adminLedger(env, `?request_id=${aReq.request.request_id}`)).rows[0]
  assert.equal(aRow.internal_calls_count, 0)
  assert.equal(aRow.reconciled_at, null)
  assert.equal(aRow.reconciliation_source, null)

  // Accepted request: accepted_at/by set; created_at stable; total reconcile clears per-call detail.
  const twoReq = await createReqOk(env, p, { idempotency_key: 'idem-m4-two' })
  const twoId = twoReq.request.request_id
  assert.equal((await jsonOf(await callReportReq(env, p, twoId, { prompt_hash: PROMPT_HASH, resolved_model: MODEL_V4, tokens_in: 1_000_000, tokens_out: 0, cost_estimate_usd: 1.7, gateway_log_id: 'gw-m4-1', latency_ms: 10 }))).status, 201)
  assert.equal((await jsonOf(await callReportReq(env, p, twoId, { prompt_hash: PROMPT_HASH_2, resolved_model: MODEL_V4, tokens_in: 0, tokens_out: 1_000_000, cost_estimate_usd: 3.4, gateway_log_id: 'gw-m4-2', latency_ms: 20 }))).status, 201)
  const acc = await jsonOf(await acceptReq(env, p, twoId))
  assert.equal(acc.status, 200, acc.text)
  const rev1 = (await adminLedger(env, `?request_id=${twoId}`)).rows[0]
  assert.ok(rev1.created_at)
  assert.ok(rev1.accepted_at)
  assert.equal(rev1.accepted_by, key.key_id)
  const perCall = await jsonOf(await adminReq(env, `/admin/api/ledger/${twoId}/reconcile`, { method: 'POST', body: { reason: 'per-call invoice', provider_invoice_ref: 'inv-m4', actuals: [{ seq: 1, cost_actual_usd: 1.7 }, { seq: 2, cost_actual_usd: 3.2 }] } }))
  assert.equal(perCall.status, 200, perCall.text)
  const rev2 = (await adminLedger(env, `?request_id=${twoId}`)).rows[0]
  assert.equal(rev2.created_at, rev1.created_at)
  assert.equal(rev2.accepted_at, rev1.accepted_at)
  assert.equal(rev2.accepted_by, key.key_id)
  assert.equal(rev2.reconciliation_calls.length, 2)
  const totalOnly = await jsonOf(await adminReq(env, `/admin/api/ledger/${twoId}/reconcile`, { method: 'POST', body: { reason: 'total invoice supersedes per-call detail', internal_cost_actual_usd: 2.5 } }))
  assert.equal(totalOnly.status, 200, totalOnly.text)
  assert.equal(totalOnly.body.revision, 3)
  assert.equal(totalOnly.body.internal_cost_actual, 2.5)
  const rev3 = (await adminLedger(env, `?request_id=${twoId}`)).rows[0]
  assert.equal(rev3.created_at, rev1.created_at, 'created_at stable across revisions')
  assert.equal(rev3.accepted_at, rev1.accepted_at)
  assert.equal(rev3.accepted_by, key.key_id)
  assert.equal(rev3.reconciliation_calls.length, 0, 'total-only reconcile clears per-call detail')
  assert.equal(rev3.total_reconciled, undefined)
  assert.equal(rev3.internal_cost_actual, 2.5)
  assert.equal(rev3.reconciliation_delta, -2.6)
  assert.equal(rev3.billable, true)
  assert.equal(rev3.customer_price_usd, 10)
  const persisted = db.prepare('SELECT internal_cost_actual, reconciliation_calls_json, created_at FROM request_ledger WHERE ledger_id=?').get(rev3.ledger_id)
  assert.equal(persisted.reconciliation_calls_json, null)
  assert.equal(persisted.created_at, rev1.created_at)
  assert.equal(Number.isFinite(Number(persisted.internal_cost_actual)), true)
  // No Infinity can leak into any ledger number.
  for (const row of db.prepare('SELECT * FROM request_ledger').all()) {
    for (const value of Object.values(row)) assert.equal(typeof value === 'number' && !Number.isFinite(value), false, 'no non-finite number in request_ledger')
  }
})

test('m5 admin export never silently truncates: all matching rows exported across the 10k boundary', async () => {
  const db = openDb()
  const env = makeEnv({ db })
  const key = await issueKey(env)
  const { rid } = await seedAcceptedRequest(env, key.plaintext_key)
  const baseReq = db.prepare('SELECT * FROM billing_request WHERE request_id=?').get(rid)
  const baseLedger = db.prepare('SELECT * FROM request_ledger WHERE request_id=?').get(rid)
  const reqCols = Object.keys(baseReq)
  const ledgerCols = Object.keys(baseLedger)
  const insertReq = db.prepare(`INSERT INTO billing_request (${reqCols.join(',')}) VALUES (${reqCols.map(() => '?').join(',')})`)
  const insertLedger = db.prepare(`INSERT INTO request_ledger (${ledgerCols.join(',')}) VALUES (${ledgerCols.map(() => '?').join(',')})`)
  const BULK = 10_001
  db.exec('BEGIN')
  try {
    for (let i = 0; i < BULK; i += 1) {
      const suffix = String(i).padStart(6, '0')
      const requestId = `req_bulk_${suffix}`
      insertReq.run(...reqCols.map((c) => (c === 'request_id' ? requestId : c === 'idempotency_key' ? `idem-bulk-${suffix}` : baseReq[c] ?? null)))
      insertLedger.run(...ledgerCols.map((c) => (c === 'ledger_id' ? `led_bulk_${suffix}` : c === 'request_id' ? requestId : baseLedger[c] ?? null)))
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  const total = BULK + 1
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_ledger_effective').get().n, total)
  // JSON export returns every matching row, no silent cap; total/truncated are explicit.
  const jsonExp = await jsonOf(await adminReq(env, '/admin/api/ledger/export.json'))
  assert.equal(jsonExp.status, 200, jsonExp.text.slice(0, 200))
  assert.equal(jsonExp.body.count, total)
  assert.equal(jsonExp.body.total, total)
  assert.equal(jsonExp.body.truncated, false)
  assert.equal(jsonExp.body.rows.length, total)
  assert.equal(new Set(jsonExp.body.rows.map((r) => r.request_id)).size, total)
  // CSV export contains every row and advertises the count in headers (no silent truncation).
  const csvRes = await adminReq(env, '/admin/api/ledger/export.csv')
  assert.equal(csvRes.status, 200)
  assert.equal(csvRes.headers.get('x-export-rows'), String(total))
  assert.equal(csvRes.headers.get('x-export-total'), String(total))
  assert.equal(csvRes.headers.get('x-export-truncated'), 'false')
  const csvText = await csvRes.text()
  const rows = parseCsv(csvText)
  assert.equal(rows.length, total)
  assert.equal(new Set(rows.map((r) => r.request_id)).size, total)
  // Filters narrow the export; env filter is honoured.
  const liveExport = await jsonOf(await adminReq(env, '/admin/api/ledger/export.json?env=test'))
  assert.equal(liveExport.body.count, 0)
  assert.equal(liveExport.body.total, 0)
  assert.equal(liveExport.body.truncated, false)
})

test('m6 CSV formula injection is neutralized in customer and admin exports (leading = + - @ tab/CR)', async () => {
  const env = makeEnv()
  const key = await issueKey(env)
  const p = key.plaintext_key
  // Unit: neutralization applies to text, not to numbers.
  for (const [raw, expected] of [['=1+1', "'=1+1"], ['+1', "'+1"], ['-1', "'-1"], ['@SUM(A1)', "'@SUM(A1)"], ['\tcmd', "'\tcmd"], ['\rcmd', "'\rcmd"], ['plain', 'plain'], ['https://x.test', 'https://x.test']]) {
    assert.equal(neutralizeCsvFormula(raw), expected, `neutralize ${JSON.stringify(raw)}`)
  }
  assert.equal(neutralizeCsvFormula(123), '123')
  assert.equal(toCsv(['x'], [{ x: '=cmd' }]), "x\n'=cmd\n")
  assert.equal(parseCsv(toCsv(['x'], [{ x: '=cmd' }]))[0].x, "'=cmd", 'toCsv (customer exports) neutralizes formula cells')

  // Crafted values beginning with formula characters.
  const { rid } = await seedAcceptedRequest(env, p)
  const rejReq = await createReqOk(env, p, { idempotency_key: 'idem-m6-rej' })
  assert.equal((await jsonOf(await callReportReq(env, p, rejReq.request.request_id))).status, 201)
  assert.equal((await jsonOf(await rejectReq(env, p, rejReq.request.request_id, { reason: '=HYPERLINK("http://evil.test","click")' }))).status, 200)
  const closeReq = await createReqOk(env, p, { idempotency_key: 'idem-m6-abort' })
  assert.equal((await jsonOf(await tenantReq(env, p, `/v1/requests/${closeReq.request.request_id}/close`, { method: 'POST', body: { result: 'aborted', reason: '@SUM(A1:A9)' } }))).status, 200)
  const rec = await jsonOf(await adminReq(env, `/admin/api/ledger/${rid}/reconcile`, { method: 'POST', body: { reason: '-2+3 cmd', internal_cost_actual_usd: 0.5 } }))
  assert.equal(rec.status, 200, rec.text)

  // Admin CSV: the crafted reason/note cells are neutralized; negative numbers stay numeric.
  const adminCsv = await (await adminReq(env, '/admin/api/ledger/export.csv')).text()
  const adminRows = parseCsv(adminCsv)
  const rejectedRow = adminRows.find((row) => row.request_id === rejReq.request.request_id)
  assert.ok(rejectedRow)
  assert.equal(rejectedRow.reason, "'=HYPERLINK(\"http://evil.test\",\"click\")")
  const abortedRow = adminRows.find((row) => row.request_id === closeReq.request.request_id)
  assert.equal(abortedRow.reason, "'@SUM(A1:A9)")
  const reconciledRow = adminRows.find((row) => row.request_id === rid)
  assert.equal(reconciledRow.correction_reason, "'-2+3 cmd")
  assert.equal(Number.isFinite(Number(reconciledRow.reconciliation_delta)), true, 'negative delta stays a number')
  assert.equal(Number(reconciledRow.reconciliation_delta) < 0, true)
  // No TEXT cell in the admin CSV starts with a formula trigger.
  const textColumns = ['ledger_id', 'request_id', 'idempotency_key', 'org_id', 'env', 'key_id', 'seat_id', 'accepted_by', 'request_class', 'stage', 'acceptance_result', 'billable_reason', 'failure_reasons', 'gateway_log_ids', 'reconciliation_source', 'provider_invoice_ref', 'completion_source', 'cache_key', 'blocker', 'reason', 'correction_reason', 'reconciled_at', 'created_at', 'closed_at']
  for (const row of adminRows) {
    for (const name of textColumns) {
      const value = row[name]
      if (value === undefined || value === '') continue
      assert.equal(/^[=+\-@\t\r]/.test(value), false, `admin CSV ${name} must not start with a formula trigger: ${value.slice(0, 40)}`)
    }
  }
  // Customer CSV: every cell is safe (non-negative numbers or neutralized text).
  const custCsv = await (await tenantReq(env, p, '/v1/usage/export.csv')).text()
  const custRows = parseCsv(custCsv)
  const custHeader = custCsv.split('\n')[0].split(',')
  assert.ok(custHeader.length === CUSTOMER_EXPORT_COLUMNS.length)
  for (const row of custRows) {
    for (const name of custHeader) {
      const value = row[name]
      if (value === undefined || value === '') continue
      assert.equal(/^[=+\-@\t\r]/.test(value), false, `customer CSV ${name} must not start with a formula trigger: ${value.slice(0, 40)}`)
    }
  }
  // Customer JSON keeps the original reason (neutralization is CSV-only).
  const view = (await jsonOf(await tenantReq(env, p, '/v1/usage'))).body
  const rejectedView = view.requests.find((r) => r.request_id === rejReq.request.request_id)
  assert.match(rejectedView.disposition_reason, /Rejected by the acceptance authority/)
})

test('host-based root routing: admin.glaudegode.com/ serves the admin page, billing.glaudegode.com/ serves the bare customer page; explicit paths and auth unchanged', async () => {
  const db = openDb()
  const env = makeEnv({ db })
  const key = await issueKey(env)
  const p = key.plaintext_key

  // admin host root -> the same admin shell as /admin (no data, no token embedded).
  const adminRoot = await call(env, 'https://admin.glaudegode.com/')
  assert.equal(adminRoot.status, 200)
  assert.match(adminRoot.headers.get('content-type'), /text\/html/)
  assert.match(adminRoot.headers.get('content-security-policy'), /default-src 'none'/)
  const adminHtml = await adminRoot.text()
  assert.equal(adminHtml, ADMIN_PAGE_HTML)
  assert.ok(adminHtml.includes('Operator console'))
  assert.equal(adminHtml.includes(ADMIN_TOKEN), false)
  assert.equal(adminHtml.includes(p), false)

  // billing host root -> the same bare customer shell as /billing; no config/credential surface.
  const billingRoot = await call(env, 'https://billing.glaudegode.com/')
  assert.equal(billingRoot.status, 200)
  assert.match(billingRoot.headers.get('content-type'), /text\/html/)
  const billingHtml = await billingRoot.text()
  assert.equal(billingHtml, BILLING_PAGE_HTML)
  assert.equal(billingHtml, await (await call(env, '/billing')).text())
  const inputIds = [...billingHtml.matchAll(/<input[^>]*id="([^"]+)"/g)].map((m) => m[1])
  assert.deepEqual(inputIds, ['apiKey'], 'the only customer input is still the API key field')
  for (const word of ['model', 'temperature', 'config', 'token', 'savings', 'internal', 'attempt', 'role', 'advanced', 'selector', 'setting']) {
    assert.equal(billingHtml.toLowerCase().includes(word), false, `billing host page must not mention "${word}"`)
  }
  for (const marker of ['Operator console', 'credentialCards', 'revealModal', 'keyCards', 'issue-key', 'reconcile']) {
    assert.equal(billingHtml.includes(marker), false, `billing host page must not contain ${marker}`)
  }

  // Root pages are GET-only on both hosts.
  assert.equal((await call(env, 'https://admin.glaudegode.com/', { method: 'POST', body: {} })).status, 405)
  assert.equal((await call(env, 'https://billing.glaudegode.com/', { method: 'POST', body: {} })).status, 405)

  // Explicit routes keep working on every host, with unchanged auth boundaries.
  assert.equal(await (await call(env, 'https://billing.glaudegode.com/admin')).text(), ADMIN_PAGE_HTML, '/admin works on the billing host')
  assert.equal(await (await call(env, 'https://admin.glaudegode.com/billing')).text(), BILLING_PAGE_HTML, '/billing works on the admin host')
  const adminApiOnAdminHost = await jsonOf(await call(env, 'https://admin.glaudegode.com/admin/api/config', { bearer: ADMIN_TOKEN }))
  assert.equal(adminApiOnAdminHost.status, 200, adminApiOnAdminHost.text)
  assert.equal((await call(env, 'https://admin.glaudegode.com/admin/api/config')).status, 401, 'admin API still requires ADMIN_TOKEN on the admin host (Access is external, not the API auth)')
  assert.equal((await call(env, 'https://billing.glaudegode.com/admin/api/config')).status, 401)
  const usageOnBillingHost = await jsonOf(await call(env, 'https://billing.glaudegode.com/v1/usage', { bearer: p }))
  assert.equal(usageOnBillingHost.status, 200, usageOnBillingHost.text)
  assert.equal(usageOnBillingHost.body.requests.length, 0)
  const usageOnAdminHost = await jsonOf(await call(env, 'https://admin.glaudegode.com/v1/usage', { bearer: p }))
  assert.equal(usageOnAdminHost.status, 200, 'tenant auth is unchanged and keys work on any host')
  assert.equal((await call(env, 'https://billing.glaudegode.com/v1/usage')).status, 401, 'tenant auth still requires an issued key')
  // A key on the admin host cannot reach admin config; an admin token cannot read tenant usage.
  assert.equal((await call(env, 'https://admin.glaudegode.com/admin/api/config', { bearer: p })).status, 401)
  assert.equal((await call(env, 'https://billing.glaudegode.com/v1/usage', { bearer: ADMIN_TOKEN })).status, 401)

  // Only the two pre-determined hosts route `/` to the pages; the default/other host keeps the
  // existing findings root JSON, and an unknown host root is not an admin/billing page.
  const defaultRoot = await jsonOf(await call(env, '/'))
  assert.equal(defaultRoot.status, 200)
  assert.ok(Array.isArray(defaultRoot.body.endpoints), 'default host root remains the findings root JSON')
  assert.equal(defaultRoot.body.endpoints.includes('GET /admin'), true)
  const otherHostRoot = await call(env, 'https://worker.test/')
  assert.equal((await otherHostRoot.text()), defaultRoot.text)
  const evilRoot = await jsonOf(await call(env, 'https://evil.example/'))
  assert.equal(evilRoot.status, 200)
  assert.ok(Array.isArray(evilRoot.body.endpoints), 'an unlisted host root is not served the admin or customer page')
  assert.equal(Array.isArray(evilRoot.body.endpoints), true)
})
