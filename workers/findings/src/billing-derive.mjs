/**
 * Billing control plane — pure derivation helpers (no D1, no framework).
 *
 * Everything in this module is deterministic and unit-testable:
 *   - declared-predicate validation (human text + machine-checkable spec + version),
 *   - tenant-scoped cache key + AI Gateway call plan (transport only),
 *   - per-call cost math (list price / provider-rate actual / gateway estimate),
 *   - call summary (attempts, retries, failures), completion source, latency,
 *   - billable derivation (the single rule; never hand-set),
 *   - first-pass derivation,
 *   - customer-facing projection + CSV export (no tokens, no models, no attempts, no
 *     internal cost, no savings, no summed counterfactual).
 *
 * Billable = true IFF:
 *   1. acceptance_result == 'accepted'
 *   2. the declared predicate spec is valid and was recorded before the first internal call
 *   3. the request did not exceed its class ceiling without an approved, logged class change
 *   4. the request's only completion was not our own retry succeeding after a failure we
 *      caused (completion_source != 'our_retry')
 * Every false outcome carries the failing clause in `billable_reason`.
 */

import { ROLES } from './billing-config.mjs'

export const PREDICATE_SPEC_VERSION = 1
export const GATEWAY_LOG_ID_HEADER = 'cf-aig-log-id'
export const GATEWAY_CACHE_STATUS_HEADER = 'cf-aig-cache-status'
export const GATEWAY_CACHE_KEY_HEADER = 'cf-aig-cache-key'

export const EQUIVALENT_LIST_PRICE_NOTE =
  'Counterfactual: public list price of the model usage in this request at the time of the call. Shown beside the actual for comparison only; not your price and not summed across requests.'

/**
 * Zero Trust Gateway default-deny egress documentation for gated containers. This is the
 * allowlist policy the Host applies in Zero Trust; this Worker does not change live Zero
 * Trust configuration. Denied egress attempts are recorded in `egress_disposition`.
 */
export const EGRESS_ALLOWLIST = {
  mode: 'default-deny',
  provider_endpoints: [
    'https://api.openai.com',
    'https://api.anthropic.com',
    'https://generativelanguage.googleapis.com',
    'https://api.deepseek.com',
    'https://gateway.ai.cloudflare.com',
  ],
  package_registries: [
    'https://registry.npmjs.org',
    'https://pypi.org',
    'https://files.pythonhosted.org',
    'https://github.com',
    'https://codeload.github.com',
  ],
  note:
    'Zero Trust Gateway (or the Host egress proxy) runs default-deny: only the provider endpoints and package registries listed here are allowed from gated containers. Every denied attempt is logged, with a reason and disposition, through POST /admin/api/egress-dispositions. No live Zero Trust configuration is managed or changed by this Worker.',
}

// ---------------------------------------------------------------------------
// Crypto / small utilities
// ---------------------------------------------------------------------------

export async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(String(value))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Upper bound for a reconciled internal-cost actual (USD) — also bounds overflow (m3). */
export const MAX_RECONCILED_COST_USD = 1_000_000

/** Upper bound for tokens on one internal call (keeps cost math finite and bounded). */
export const MAX_CALL_TOKENS = 10_000_000

/**
 * Round a USD amount to 6 decimals (micro-dollar precision) for stable ledger sums.
 * Returns null for non-finite values or values whose micro-dollar scaling would overflow
 * (e.g. 1e308 -> Infinity), so a huge number can never be stored/returned as Infinity.
 */
export function roundUsd(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  if (Math.abs(n) > 1e12) return null
  const scaled = Math.round((n + Math.sign(n) * Number.EPSILON) * 1e6)
  if (!Number.isFinite(scaled)) return null
  return scaled / 1e6
}

export function isHex64(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

/** Deterministic prompt hash helper for executors: sha256(prompt_text). */
export async function promptHashFor(promptText) {
  return sha256Hex(promptText)
}

/**
 * Cache key = org + request class + prompt hash. The org id is always part of the key, so
 * the same prompt/class in another tenant derives a different key; a cache hit may never
 * serve another tenant's output and never counts as acceptance.
 *
 * Format: `aios:<org_id>:<request_class>:<sha256(prompt_text)>`
 */
export function cacheKeyFor(orgId, requestClass, promptHash) {
  return `aios:${orgId}:${requestClass}:${promptHash}`
}

export function splitModelId(modelId) {
  if (typeof modelId !== 'string' || !modelId.includes('/')) return { provider: modelId, model: null }
  const index = modelId.indexOf('/')
  return { provider: modelId.slice(0, index), model: modelId.slice(index + 1) }
}

const VALID_RESOLVED_MODEL = /^[A-Za-z0-9@][A-Za-z0-9._@/-]{0,119}$/

export function isValidResolvedModel(value) {
  return typeof value === 'string' && VALID_RESOLVED_MODEL.test(value)
}

// ---------------------------------------------------------------------------
// Declared predicate (human text + machine-checkable spec + version)
// ---------------------------------------------------------------------------

const CRITERION_PARAMS = {
  sections_present: ['sections'],
  required_terms: ['terms'],
  min_citations: ['count'],
  min_output_chars: ['count'],
}

function validateCriterion(criterion, index, errors) {
  const where = `spec.criteria[${index}]`
  if (!criterion || typeof criterion !== 'object' || Array.isArray(criterion)) {
    errors.push(`${where} must be an object`)
    return null
  }
  const type = criterion.type
  if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(CRITERION_PARAMS, type)) {
    errors.push(`${where}.type must be one of: ${Object.keys(CRITERION_PARAMS).join(', ')}`)
    return null
  }
  const allowedKeys = ['type', 'id', ...CRITERION_PARAMS[type]]
  for (const key of Object.keys(criterion)) {
    if (!allowedKeys.includes(key)) errors.push(`${where}.${key} is not a valid ${type} field`)
  }
  const out = {}
  if (criterion.id !== undefined) {
    if (typeof criterion.id !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(criterion.id)) {
      errors.push(`${where}.id must match [A-Za-z0-9._-]{1,64}`)
    } else {
      out.id = criterion.id
    }
  }
  out.type = type
  if (type === 'sections_present') {
    const sections = criterion.sections
    if (!Array.isArray(sections) || sections.length < 1 || sections.length > 20) {
      errors.push(`${where}.sections must be an array of 1..20 section names`)
    } else {
      const clean = []
      for (const [i, value] of sections.entries()) {
        if (typeof value !== 'string' || value.trim().length === 0 || value.length > 100) {
          errors.push(`${where}.sections[${i}] must be a non-empty string (<=100 chars)`)
        } else {
          clean.push(value.trim())
        }
      }
      out.sections = clean
    }
  } else if (type === 'required_terms') {
    const terms = criterion.terms
    if (!Array.isArray(terms) || terms.length < 1 || terms.length > 20) {
      errors.push(`${where}.terms must be an array of 1..20 terms`)
    } else {
      const clean = []
      for (const [i, value] of terms.entries()) {
        if (typeof value !== 'string' || value.trim().length === 0 || value.length > 200) {
          errors.push(`${where}.terms[${i}] must be a non-empty string (<=200 chars)`)
        } else {
          clean.push(value.trim())
        }
      }
      out.terms = clean
    }
  } else if (type === 'min_citations') {
    const count = criterion.count
    if (!Number.isInteger(count) || count < 0 || count > 100) {
      errors.push(`${where}.count must be an integer 0..100`)
    } else {
      out.count = count
    }
  } else if (type === 'min_output_chars') {
    const count = criterion.count
    if (!Number.isInteger(count) || count < 1 || count > 1000000) {
      errors.push(`${where}.count must be an integer 1..1000000`)
    } else {
      out.count = count
    }
  }
  return out
}

/**
 * Validate a declared predicate. The API rejects a request when this fails (400):
 * `text` (human declaration), `spec` (machine-checkable criteria, object or JSON string)
 * and `version` (must be 1) are all required. The spec is stored canonically and is checked
 * for shape only; acceptance itself is an explicit authority decision.
 */
export function validateDeclaredPredicate(input) {
  const errors = []
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['declared_predicate object is required (text, spec, version)'] }
  }
  for (const key of Object.keys(input)) {
    if (!['text', 'spec', 'version'].includes(key)) errors.push(`declared_predicate.${key} is not allowed`)
  }
  if (typeof input.text !== 'string' || input.text.trim().length === 0) {
    errors.push('declared_predicate.text is required (non-empty human text)')
  } else if (input.text.length > 2000) {
    errors.push('declared_predicate.text must be at most 2000 characters')
  }
  if (input.version === undefined || input.version === null) {
    errors.push('declared_predicate.version is required')
  } else if (!Number.isInteger(input.version) || input.version !== PREDICATE_SPEC_VERSION) {
    errors.push(`declared_predicate.version must be ${PREDICATE_SPEC_VERSION}`)
  }
  let spec = input.spec
  if (typeof spec === 'string') {
    try {
      spec = JSON.parse(spec)
    } catch {
      errors.push('declared_predicate.spec is not parseable JSON')
      spec = null
    }
  }
  let normalizedSpec = null
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    errors.push('declared_predicate.spec must be a machine-checkable object with criteria[]')
  } else {
    for (const key of Object.keys(spec)) {
      if (key !== 'criteria') errors.push(`declared_predicate.spec.${key} is not allowed`)
    }
    const criteria = spec.criteria
    if (!Array.isArray(criteria) || criteria.length < 1 || criteria.length > 20) {
      errors.push('declared_predicate.spec.criteria must be an array of 1..20 machine-checkable criteria')
    } else {
      const clean = []
      for (const [index, criterion] of criteria.entries()) {
        const validated = validateCriterion(criterion, index, errors)
        if (validated) clean.push(validated)
      }
      if (clean.length === criteria.length) normalizedSpec = { criteria: clean }
    }
  }
  if (errors.length > 0 || !normalizedSpec) return { ok: false, errors }
  return {
    ok: true,
    value: {
      text: input.text.trim(),
      spec: normalizedSpec,
      version: PREDICATE_SPEC_VERSION,
    },
    specRaw: JSON.stringify(normalizedSpec),
  }
}

// ---------------------------------------------------------------------------
// AI Gateway transport plan (gateway is transport only, never the billing record)
// ---------------------------------------------------------------------------

/**
 * Build the server-side call plan for one internal call. The caller executes the provider
 * call through AI Gateway with these headers and then reports the call (including the
 * opaque `cf-aig-log-id` response header) back to the ledger. Routing is resolved here
 * from the request's pinned config; gateway config is an input to routing, not routing.
 */
export function buildGatewayCallPlan({
  gatewayId,
  model,
  orgId,
  requestClass,
  promptHash,
  cacheTtlSeconds = 0,
  collectLog = true,
  requestId = null,
  role = null,
}) {
  const cacheKey = cacheKeyFor(orgId, requestClass, promptHash)
  const headers = {
    [GATEWAY_CACHE_KEY_HEADER]: cacheKey,
    'cf-aig-collect-log': collectLog ? 'true' : 'false',
    // Never ask the gateway to persist prompt payloads: the ledger holds what we need and
    // gateway logs are retained only briefly.
    'cf-aig-collect-log-payload': 'false',
  }
  if (cacheTtlSeconds > 0) headers['cf-aig-cache-ttl'] = String(cacheTtlSeconds)
  else headers['cf-aig-skip-cache'] = 'true'
  return {
    request_id: requestId,
    role,
    gateway_id: gatewayId,
    model,
    prompt_hash: promptHash,
    cache_key: cacheKey,
    cache_enabled: cacheTtlSeconds > 0,
    cache_ttl_seconds: cacheTtlSeconds,
    gateway_log_id_header: GATEWAY_LOG_ID_HEADER,
    cache_status_header: GATEWAY_CACHE_STATUS_HEADER,
    headers,
    transport_only: true,
    note:
      'AI Gateway is the transport for this call. The ledger row written at request close is the billing record; gateway logs and estimates are never billing truth.',
  }
}

// ---------------------------------------------------------------------------
// Cost math
// ---------------------------------------------------------------------------

/**
 * Compute the list-price counterfactual and rate-derived actual for one call.
 * `priceRow` is a `model_price` row (USD per 1M tokens) effective at the call time, or null
 * when the model is unpriced. `tokens_in` is inclusive of cache-read and cache-write tokens;
 * the remainder is billed at the full input rate. Unpriced -> null, never 0-by-default.
 */
export function computeCallCosts(
  { tokens_in: tokensIn = 0, tokens_out: tokensOut = 0, cache_read_tokens: cacheRead = 0, cache_write_tokens: cacheWrite = 0 },
  priceRow,
) {
  if (!priceRow) return { list_cost_usd: null, rate_actual_usd: null }
  const fullRateInput = Math.max(0, tokensIn - cacheRead - cacheWrite)
  const cost =
    (fullRateInput * Number(priceRow.input_usd_per_million) +
      cacheRead * Number(priceRow.cache_read_usd_per_million) +
      cacheWrite * Number(priceRow.cache_write_usd_per_million) +
      tokensOut * Number(priceRow.output_usd_per_million)) /
    1_000_000
  if (!Number.isFinite(cost)) return { list_cost_usd: null, rate_actual_usd: null }
  return { list_cost_usd: roundUsd(cost), rate_actual_usd: roundUsd(cost) }
}

function sumNullable(values) {
  if (values.length === 0) return 0
  if (values.some((value) => value === null || value === undefined || !Number.isFinite(Number(value)))) return null
  const total = values.reduce((sum, value) => sum + Number(value), 0)
  if (!Number.isFinite(total)) return null
  return roundUsd(total)
}

/**
 * Aggregate per-call costs. A sum is returned only when every call has that figure; a
 * missing/unpriced figure yields null (never a zero-filled total). `delta` is
 * actual - gateway estimate and is null unless both exist. Reconciliation never bills from
 * the estimate; the customer price is quoted and fixed.
 */
export function aggregateCosts(calls) {
  const estimate = sumNullable(calls.map((call) => call.cost_estimate_usd ?? null))
  const actual = sumNullable(calls.map((call) => call.cost_actual_usd ?? null))
  const list = sumNullable(calls.map((call) => call.list_cost_usd ?? null))
  const delta = estimate !== null && actual !== null ? roundUsd(actual - estimate) : null
  let source = null
  if (calls.length > 0 && actual !== null) {
    source = calls.every((call) => call.cost_actual_source === 'explicit') ? 'close_explicit_actual' : 'close_provider_rate'
  }
  return { estimate, actual, list, delta, source }
}

/**
 * Completion source derived from the recorded calls:
 *   - none:           no successful call (or no calls)
 *   - cache_hit:      the last successful call was served from cache and no failure preceded it
 *   - first_attempt:  the last successful call succeeded with no earlier failure
 *   - our_retry:      completion succeeded only on a retry after a failure we caused
 *   - provider_retry: completion succeeded on a retry after a provider-side failure only
 * A completion preceded by a failure we caused is non-billable (`our_retry`).
 */
export function deriveCompletionSource(calls) {
  let lastSuccessIndex = -1
  for (let i = 0; i < calls.length; i += 1) {
    if (calls[i].outcome === 'ok' || calls[i].outcome === 'cached') lastSuccessIndex = i
  }
  if (lastSuccessIndex === -1) return 'none'
  const lastSuccess = calls[lastSuccessIndex]
  const failuresBefore = calls
    .slice(0, lastSuccessIndex)
    .filter((call) => call.outcome === 'error' || call.outcome === 'timeout')
  if (failuresBefore.length === 0) return lastSuccess.outcome === 'cached' ? 'cache_hit' : 'first_attempt'
  if (failuresBefore.some((call) => call.failure_origin === 'ours')) return 'our_retry'
  return 'provider_retry'
}

export function summarizeCalls(calls) {
  const attempts = calls.length
  const retries = Math.max(0, attempts - 1)
  const failed = calls.filter((call) => call.outcome === 'error' || call.outcome === 'timeout')
  const failureReasons = []
  for (const call of failed) {
    const raw = call.failure_reason || (call.outcome === 'timeout' ? 'timeout' : 'error')
    const reason = String(raw).trim().slice(0, 160) || call.outcome
    if (!failureReasons.includes(reason)) failureReasons.push(reason)
  }
  const callTimes = calls.map((call) => call.created_at).filter(Boolean).sort()
  // calls are appended at request time; the earliest created_at is the first internal call.
  return {
    attempts,
    retries,
    failureCount: failed.length,
    failureReasons,
    firstCallAt: callTimes[0] ?? null,
  }
}

export function deriveLatencyMs(calls, createdAt, closedAt) {
  if (calls.length > 0 && calls.every((call) => Number.isInteger(call.latency_ms) && call.latency_ms >= 0)) {
    return calls.reduce((total, call) => total + call.latency_ms, 0)
  }
  return Math.max(0, Date.parse(closedAt) - Date.parse(createdAt))
}

// ---------------------------------------------------------------------------
// Billable / first-pass derivation
// ---------------------------------------------------------------------------

/**
 * The one billable rule. Pure function; never hand-set. Returns `{billable, reason}` where
 * `reason` names the failing clause when false and the satisfied clauses when true.
 */
export function deriveBillable({
  acceptanceResult,
  predicateRecordedAt = null,
  firstCallAt = null,
  predicateSpecValid = true,
  ceilingExceeded = false,
  classChangeApproved = false,
  completionSource = 'none',
}) {
  if (acceptanceResult !== 'accepted') {
    return { billable: false, reason: `acceptance_result:${acceptanceResult ?? 'none'}` }
  }
  if (!predicateSpecValid || !predicateRecordedAt) {
    return { billable: false, reason: 'predicate_spec_invalid' }
  }
  if (firstCallAt && Date.parse(predicateRecordedAt) > Date.parse(firstCallAt)) {
    return { billable: false, reason: 'predicate_recorded_after_first_call' }
  }
  if (ceilingExceeded && !classChangeApproved) {
    return { billable: false, reason: 'class_ceiling_exceeded_without_approved_change' }
  }
  if (completionSource === 'our_retry') {
    return { billable: false, reason: 'completion_source:our_retry' }
  }
  return { billable: true, reason: 'accepted_predicate_recorded_ceiling_respected' }
}

/**
 * First pass = accepted on the first attempt, with no failed call and no rework. This is
 * reported for transparency only; it never changes billable.
 */
export function deriveFirstPass({ acceptanceResult, attempts, failureCount, reworkCount }) {
  return acceptanceResult === 'accepted' && attempts === 1 && failureCount === 0 && reworkCount === 0
}

// ---------------------------------------------------------------------------
// Customer-facing projection (no tokens, no models, no attempts, no internal cost)
// ---------------------------------------------------------------------------

export const CUSTOMER_EXPORT_COLUMNS = [
  'request_id',
  'request_class',
  'request_class_version',
  'stage',
  'units_requests',
  'acceptance_result',
  'billable',
  'disposition',
  'disposition_reason_code',
  'disposition_reason',
  'blocker',
  'customer_price_usd',
  'quoted_price_usd',
  'equivalent_list_price_usd',
  'equivalent_list_price_counterfactual',
  'equivalent_list_price_note',
  'latency_ms',
  'rework_count',
  'first_pass',
  'accepted_at',
  'created_at',
  'closed_at',
  'revision',
  'currency',
]

/**
 * Customer-safe disposition for every acceptance result. Every non-success has a reason and
 * a disposition; no internal cost, token, model or attempt data appears here.
 */
export function deriveDisposition(ledger) {
  const result = ledger.acceptance_result
  const billable = ledger.billable === 1 || ledger.billable === true
  if (result === 'accepted') {
    if (billable) {
      return {
        disposition: 'accepted_billable',
        disposition_reason_code: 'accepted_billable',
        disposition_reason: 'Accepted and billed at the quoted request price.',
      }
    }
    const code = ledger.billable_reason || ''
    if (code === 'completion_source:our_retry') {
      return {
        disposition: 'accepted_not_billable',
        disposition_reason_code: 'accepted_not_billable_our_retry',
        disposition_reason: 'Accepted with no charge: the request was completed only after an internal retry following a failure on our side.',
      }
    }
    if (code === 'predicate_recorded_after_first_call') {
      return {
        disposition: 'accepted_not_billable',
        disposition_reason_code: 'accepted_not_billable_predicate_late',
        disposition_reason: 'Accepted with no charge: the acceptance predicate was recorded after work started.',
      }
    }
    if (code === 'class_ceiling_exceeded_without_approved_change') {
      return {
        disposition: 'accepted_not_billable',
        disposition_reason_code: 'accepted_not_billable_ceiling',
        disposition_reason: 'Accepted with no charge: a class ceiling was exceeded without an approved class change.',
      }
    }
    return {
      disposition: 'accepted_not_billable',
      disposition_reason_code: 'accepted_not_billable',
      disposition_reason: 'Accepted with no charge.',
    }
  }
  if (result === 'rejected') {
    const reason = ledger.reason ? ` Reason: ${String(ledger.reason).slice(0, 240)}` : ''
    return {
      disposition: 'rejected_not_billable',
      disposition_reason_code: 'rejected',
      disposition_reason: `Rejected by the acceptance authority; no charge.${reason}`,
    }
  }
  if (result === 'failed') {
    return {
      disposition: 'failed_not_billable',
      disposition_reason_code: 'failed',
      disposition_reason: 'The request failed before acceptance; no charge.',
    }
  }
  if (result === 'aborted') {
    const reason = ledger.reason ? ` Reason: ${String(ledger.reason).slice(0, 240)}` : ''
    return {
      disposition: 'aborted_not_billable',
      disposition_reason_code: 'aborted',
      disposition_reason: `The request was aborted before acceptance; no charge.${reason}`,
    }
  }
  if (result === 'held') {
    const blocker = ledger.blocker ? ` Blocker: ${String(ledger.blocker).slice(0, 120)}.` : ''
    return {
      disposition: 'held_ceiling_not_billable',
      disposition_reason_code: 'held_ceiling',
      disposition_reason: `Stopped at the class ceiling; no charge.${blocker}`,
    }
  }
  return { disposition: 'unknown', disposition_reason_code: 'unknown', disposition_reason: 'No disposition recorded.' }
}

/**
 * One customer-readable row: what this request cost, how it was accepted, its latency and
 * rework. Deliberately excludes token counts, per-call model names, attempts, internal
 * cost, gateway ids, cache details, and any savings/running-total framing. The equivalent
 * list price is a counterfactual shown beside the actual, only when there is an actual
 * charge, never summarised or summed.
 */
export function customerRequestView(ledger) {
  const billable = ledger.billable === 1 || ledger.billable === true
  const disposition = deriveDisposition(ledger)
  const showCounterfactual =
    billable &&
    ledger.equivalent_list_price !== null &&
    ledger.equivalent_list_price !== undefined &&
    Number.isFinite(Number(ledger.equivalent_list_price))
  return {
    request_id: ledger.request_id,
    request_class: ledger.request_class,
    request_class_version: ledger.request_class_version,
    stage: ledger.stage,
    units_requests: 1,
    acceptance_result: ledger.acceptance_result,
    billable,
    disposition: disposition.disposition,
    disposition_reason_code: disposition.disposition_reason_code,
    disposition_reason: disposition.disposition_reason,
    blocker: ledger.blocker ?? null,
    customer_price_usd: roundUsd(Number(ledger.customer_price_usd ?? 0)),
    quoted_price_usd: roundUsd(Number(ledger.quoted_price_usd ?? 0)),
    equivalent_list_price_usd: showCounterfactual ? roundUsd(Number(ledger.equivalent_list_price)) : null,
    equivalent_list_price_counterfactual: Boolean(showCounterfactual),
    equivalent_list_price_note: showCounterfactual ? EQUIVALENT_LIST_PRICE_NOTE : null,
    latency_ms: ledger.latency_ms ?? null,
    rework_count: ledger.rework_count ?? 0,
    first_pass: ledger.first_pass === 1 || ledger.first_pass === true,
    accepted_at: ledger.accepted_at ?? null,
    created_at: ledger.created_at,
    closed_at: ledger.closed_at,
    revision: ledger.revision,
    currency: 'USD',
  }
}

/**
 * Customer usage view: per-request costs plus count-only totals (requests and classes).
 * There is no running monetary total, no savings figure and no counterfactual sum.
 */
export function buildCustomerUsageView({ orgId, ledgerRows, generatedAt }) {
  const sorted = [...ledgerRows].sort((a, b) => {
    const t = String(a.closed_at).localeCompare(String(b.closed_at))
    return t !== 0 ? t : String(a.request_id).localeCompare(String(b.request_id))
  })
  const requests = sorted.map(customerRequestView)
  const classMap = new Map()
  for (const row of requests) {
    const entry = classMap.get(row.request_class) || { request_class: row.request_class, requests: 0, billable_requests: 0 }
    entry.requests += 1
    if (row.billable) entry.billable_requests += 1
    classMap.set(row.request_class, entry)
  }
  const byClass = [...classMap.values()].sort((a, b) => a.request_class.localeCompare(b.request_class))
  const billableRequests = requests.filter((row) => row.billable).length
  return {
    ok: true,
    org_id: orgId,
    currency: 'USD',
    generated_at: generatedAt,
    summary: {
      requests_total: requests.length,
      billable_requests: billableRequests,
      non_billable_requests: requests.length - billableRequests,
      by_class: byClass,
    },
    requests,
  }
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

/**
 * Neutralize spreadsheet formula injection (m6): a text cell beginning with `=`, `+`, `-`,
 * `@`, tab or CR is prefixed with a single quote so spreadsheet apps treat it as literal
 * text. Numeric cells are numbers (a negative amount stays a number, not a formula).
 */
export function neutralizeCsvFormula(value) {
  const text = String(value)
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text
}

export function csvCell(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  const text = neutralizeCsvFormula(value)
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`
  return text
}

export function toCsv(columns, rows) {
  const lines = [columns.join(',')]
  for (const row of rows) lines.push(columns.map((column) => csvCell(row[column])).join(','))
  return `${lines.join('\n')}\n`
}

export function customerExportCsv(view) {
  return toCsv(CUSTOMER_EXPORT_COLUMNS, view.requests)
}

/** RFC 4180 parser used by tests and the report's reconciliation probe. */
export function parseCsv(text) {
  const rows = []
  let row = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"'
          i += 1
        } else {
          quoted = false
        }
      } else {
        cell += ch
      }
    } else if (ch === '"') {
      quoted = true
    } else if (ch === ',') {
      row.push(cell)
      cell = ''
    } else if (ch === '\n') {
      row.push(cell)
      cell = ''
      rows.push(row)
      row = []
    } else if (ch === '\r') {
      // ignore CR; lines are \n-delimited
    } else {
      cell += ch
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  if (rows.length === 0) return []
  const header = rows[0]
  return rows.slice(1).filter((r) => !(r.length === 1 && r[0] === '')).map((values) => {
    const out = {}
    header.forEach((name, index) => { out[name] = values[index] ?? '' })
    return out
  })
}

export { ROLES }
