// DB-governed Watchdog approval routing.
//
// Authority comes from migration 0031 and the existing 0025/0027 records:
//   * approval_routing_policy (versioned, owner-approved E2; rules are data)
//   * approval_plan_envelope + approval_plan_step (one owner-approved plan per lap,
//     immutable per-step request/payload digest pins)
//   * independent_decision_reference + decision (delegated rt/reviewer sign-off
//     bound to the exact step subjectDigest, signer identity and evidence refs)
//   * receipt_reference (Host execution receipt readback)
// The Watchdog Host runner resolves the route from this module; callers never
// self-declare a route. Owner approval of approval_request rows still goes through
// POST /api/board/approval-decision (owner-only), never through this module.

import { newId, safeJson } from './lib.mjs'
import { planSubjectDigest } from './planning.mjs'
import { d1Adapter } from './board-api.mjs'
import { cachedActivePolicy, cachedMemorySettingsRow, invalidateActivePolicy } from './hot-read-cache.mjs'

const HEX64 = /^[0-9a-f]{64}$/
const RISK_FLAGS = ['irreversible', 'destructive', 'sensitive']
const SCOPE_CLASSES = ['E1', 'E2', 'E3', 'E4', 'E5', 'E6']
const OUTCOMES = ['approve', 'return', 'escalate', 'block']
// Three outcomes: a person, a delegated human reviewer, or the policy itself. `auto_approve`
// decides a request at creation, as a `policy` decision (decision.decided_by_kind allows it),
// so reversible low-risk work does not wait on the owner; the guards in resolvePolicyRoute keep
// it away from risk flags and privileged provider mutations.
const ROUTES = ['owner', 'delegated_reviewer', 'auto_approve']
const STRICT_OWNER_OPERATIONS = new Set(['deploy_worker', 'apply_migration', 'create_resource'])
const MATCH_KEYS = ['operations', 'providers', 'anyRiskFlags', 'noRiskFlags', 'scopeClasses']
const MAX_LIMIT = 500

const json = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8' },
})
const isString = (value) => typeof value === 'string' && value.trim().length > 0
const isHex64 = (value) => typeof value === 'string' && HEX64.test(value)
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const asStringArray = (value) => Array.isArray(value) && value.every(isString)

async function all(db, sql, params = []) {
  return (await db.all(sql, params)) ?? []
}
async function first(db, sql, params = []) {
  return (await db.first(sql, params)) ?? null
}
async function run(db, sql, params = []) {
  return db.run(sql, params)
}

export async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Validate a routing policy body before it can become an E2 owner approval request. */
export function validateRoutingPolicyRules(rules) {
  const errors = []
  if (!isPlainObject(rules)) return { ok: false, errors: ['rules must be an object'] }
  if (rules.schema !== 'approval_routing_policy@1') errors.push('rules.schema must be approval_routing_policy@1')
  if (rules.defaultRoute !== 'owner') errors.push('rules.defaultRoute must be owner (fail closed)')
  if (!Array.isArray(rules.rules)) {
    errors.push('rules.rules must be an array')
    return { ok: errors.length === 0, errors }
  }
  const ids = new Set()
  rules.rules.forEach((rule, index) => {
    const tag = `rules[${index}]`
    if (!isPlainObject(rule)) { errors.push(`${tag} must be an object`); return }
    if (!isString(rule.ruleId)) errors.push(`${tag}.ruleId required`)
    else if (ids.has(rule.ruleId)) errors.push(`${tag}.ruleId duplicate: ${rule.ruleId}`)
    else ids.add(rule.ruleId)
    if (!ROUTES.includes(rule.route)) errors.push(`${tag}.route must be owner|delegated_reviewer|auto_approve`)
    if (!isPlainObject(rule.match) || Object.keys(rule.match).length === 0) {
      errors.push(`${tag}.match must be a non-empty object`)
    } else {
      const unknown = Object.keys(rule.match).filter((key) => !MATCH_KEYS.includes(key))
      if (unknown.length) errors.push(`${tag}.match has unknown keys: ${unknown.join(', ')}`)
      if (rule.match.operations !== undefined && !asStringArray(rule.match.operations)) errors.push(`${tag}.match.operations must be string[]`)
      if (rule.match.providers !== undefined && !asStringArray(rule.match.providers)) errors.push(`${tag}.match.providers must be string[]`)
      if (rule.match.anyRiskFlags !== undefined && !(Array.isArray(rule.match.anyRiskFlags) && rule.match.anyRiskFlags.every((f) => RISK_FLAGS.includes(f)))) errors.push(`${tag}.match.anyRiskFlags invalid`)
      if (rule.match.noRiskFlags !== undefined && !(Array.isArray(rule.match.noRiskFlags) && rule.match.noRiskFlags.every((f) => RISK_FLAGS.includes(f)))) errors.push(`${tag}.match.noRiskFlags invalid`)
      if (rule.match.scopeClasses !== undefined && !(Array.isArray(rule.match.scopeClasses) && rule.match.scopeClasses.every((c) => SCOPE_CLASSES.includes(c)))) errors.push(`${tag}.match.scopeClasses invalid`)
    }
    if (rule.route === 'delegated_reviewer') {
      if (rule.roleId !== 'rt/reviewer') errors.push(`${tag}.roleId must be rt/reviewer for delegated_reviewer`)
      if (rule.requiresPlanEnvelope !== true) errors.push(`${tag}.requiresPlanEnvelope must be true for delegated_reviewer`)
      if (rule.requiresIndependentDecision !== true) errors.push(`${tag}.requiresIndependentDecision must be true for delegated_reviewer`)
    }
    // An auto_approve rule decides work unattended, so it must be structurally incapable of
    // covering a risk flag: the rule has to name every flag in noRiskFlags, and it may not
    // borrow the delegated reviewer's plan envelope or independent decision.
    if (rule.route === 'auto_approve') {
      if (rule.requiresPlanEnvelope === true) errors.push(`${tag}.requiresPlanEnvelope is not allowed for auto_approve`)
      if (rule.requiresIndependentDecision === true) errors.push(`${tag}.requiresIndependentDecision is not allowed for auto_approve`)
      if (rule.roleId !== undefined && rule.roleId !== null) errors.push(`${tag}.roleId is not allowed for auto_approve`)
      const excluded = isPlainObject(rule.match) && Array.isArray(rule.match.noRiskFlags) ? rule.match.noRiskFlags : []
      const uncovered = RISK_FLAGS.filter((flag) => !excluded.includes(flag))
      if (uncovered.length > 0) {
        errors.push(`${tag}.match.noRiskFlags must exclude every risk flag for auto_approve (missing: ${uncovered.join(', ')})`)
      }
    }
  })
  return { ok: errors.length === 0, errors }
}

function matchRule(match, descriptor) {
  if (!isPlainObject(match)) return false
  if (Array.isArray(match.operations) && !match.operations.includes(descriptor.operation)) return false
  if (Array.isArray(match.providers) && !match.providers.includes(descriptor.provider)) return false
  if (Array.isArray(match.anyRiskFlags) && !match.anyRiskFlags.some((flag) => descriptor.risk?.[flag] === true)) return false
  if (Array.isArray(match.noRiskFlags) && match.noRiskFlags.some((flag) => descriptor.risk?.[flag] === true)) return false
  if (Array.isArray(match.scopeClasses) && !match.scopeClasses.some((cls) => descriptor.scopeClasses.includes(cls))) return false
  return true
}

/** Resolve one operation class against the active DB policy row. Unknown => owner. */
export function resolvePolicyRoute(policyRow, descriptor, settings = {}) {
  const mode = settings.mode === 'monitor' ? 'monitor' : 'enforce'
  const strictness = settings.strictness === 'strict' ? 'strict' : 'moderate'
  const watchdogEnabled = settings.enabled !== false
  const enforcement = { mode, strictness, watchdogEnabled }
  if (!policyRow || policyRow.status !== 'active') {
    return {
      ok: true, source: 'no-active-policy', route: 'owner', ruleId: null, roleId: null,
      requiresPlanEnvelope: false, requiresIndependentDecision: false,
      policy: null, ...enforcement,
    }
  }
  let rules
  try {
    rules = typeof policyRow.rules_json === 'string' ? JSON.parse(policyRow.rules_json) : policyRow.rules
  } catch {
    return { ok: false, errors: ['approval_routing_policy rules_json is not valid JSON'] }
  }
  const validated = validateRoutingPolicyRules(rules)
  if (!validated.ok) return { ok: false, errors: validated.errors }
  const normalized = {
    operation: descriptor.operation,
    provider: descriptor.provider,
    risk: descriptor.risk,
    scopeClasses: descriptor.scopeClasses,
  }
  const policy = { id: policyRow.id, version: policyRow.version, rulesDigest: policyRow.rules_digest }
  // Strict mode keeps privileged provider mutations under individual owner approval.
  // Moderate mode lets the policy's plan-delegated rule route them under one owner-approved
  // plan plus an independent rt/reviewer decision per step.
  if (strictness === 'strict' && STRICT_OWNER_OPERATIONS.has(normalized.operation) && rules.rules.length > 0) {
    const match = rules.rules.find((rule) => matchRule(rule.match, normalized) && rule.route === 'delegated_reviewer')
    if (match) {
      return {
        ok: true, source: 'strict-mode', route: 'owner', ruleId: null, roleId: null,
        requiresPlanEnvelope: false, requiresIndependentDecision: false, policy, ...enforcement,
      }
    }
  }
  for (const rule of rules.rules) {
    if (!matchRule(rule.match, normalized)) continue
    // Defence in depth, independent of how the rule was written: an auto_approve rule never
    // covers a set risk flag or a privileged provider mutation. Those fail closed to the owner
    // rather than executing unattended, and the reason is visible in the resolution.
    if (rule.route === 'auto_approve'
        && (STRICT_OWNER_OPERATIONS.has(normalized.operation) || RISK_FLAGS.some((flag) => normalized.risk?.[flag] === true))) {
      return {
        ok: true, source: 'auto-approve-guard', route: 'owner', ruleId: null, roleId: null,
        requiresPlanEnvelope: false, requiresIndependentDecision: false, policy, ...enforcement,
      }
    }
    return {
      ok: true,
      source: 'rule',
      route: rule.route,
      ruleId: rule.ruleId,
      roleId: rule.roleId ?? null,
      requiresPlanEnvelope: rule.requiresPlanEnvelope === true,
      requiresIndependentDecision: rule.requiresIndependentDecision === true,
      policy,
      ...enforcement,
    }
  }
  if (strictness === 'strict' && STRICT_OWNER_OPERATIONS.has(normalized.operation) && rules.defaultRoute === 'delegated_reviewer') {
    return {
      ok: true, source: 'strict-mode', route: 'owner', ruleId: null, roleId: null,
      requiresPlanEnvelope: false, requiresIndependentDecision: false, policy, ...enforcement,
    }
  }
  return {
    ok: true,
    source: 'default',
    route: rules.defaultRoute,
    ruleId: null,
    roleId: null,
    requiresPlanEnvelope: false,
    requiresIndependentDecision: false,
    policy,
    ...enforcement,
  }
}

/**
 * Load what resolvePolicyRoute needs — the active policy row and the owner's watchdog posture —
 * for a caller outside this factory: the board's approval-request route, which has to know
 * whether a request it is about to queue would be decided by the policy instead. Same reads and
 * cache keys as resolve(); a missing policy or settings row fails closed, as it does there.
 */
export async function loadRoutingContext(db) {
  const active = await cachedActivePolicy(db, () => first(db, "SELECT * FROM approval_routing_policy WHERE status = 'active' ORDER BY activated_at DESC, created_at DESC LIMIT 1"))
  let watchdog = { enabled: true, mode: 'enforce', strictness: 'moderate', source: 'default' }
  try {
    const row = await cachedMemorySettingsRow(db, () => first(db, "SELECT values_json, revision, updated_at, updated_by FROM memory_settings WHERE scope = 'global' AND project_id = 'race-team'"))
    if (row) {
      const values = safeJson(row.values_json, {})
      const wd = values && typeof values.watchdog === 'object' && !Array.isArray(values.watchdog) ? values.watchdog : {}
      const enabled = wd.enabled !== false
      watchdog = {
        enabled,
        mode: enabled === false || wd.mode === 'monitor' ? 'monitor' : 'enforce',
        strictness: wd.strictness === 'strict' ? 'strict' : 'moderate',
        source: 'memory_settings',
      }
    }
  } catch {
    // fail closed to the default posture
  }
  return { active, watchdog }
}

function normalizeDescriptor(input = {}) {
  const risk = {}
  for (const flag of RISK_FLAGS) risk[flag] = input.risk?.[flag] === true
  const scopeClasses = Array.isArray(input.scopeClasses)
    ? [...new Set(input.scopeClasses.filter((c) => SCOPE_CLASSES.includes(c)))]
    : []
  return {
    operation: isString(input.operation) ? input.operation : null,
    provider: isString(input.provider) ? input.provider : null,
    risk,
    scopeClasses,
  }
}

function policyView(row) {
  if (!row) return null
  return {
    id: row.id,
    version: row.version,
    status: row.status,
    rules: safeJson(row.rules_json, null),
    rulesDigest: row.rules_digest,
    approvalRequestId: row.approval_request_id,
    requestedBy: row.requested_by,
    createdAt: row.created_at,
    activatedAt: row.activated_at ?? null,
    retiredAt: row.retired_at ?? null,
  }
}

function stepView(row) {
  return {
    id: row.id,
    envelopeId: row.envelope_id,
    stepKey: row.step_key,
    taskId: row.task_id ?? null,
    operation: row.operation,
    provider: row.provider,
    requestId: row.request_id,
    subjectDigest: row.subject_digest,
    payloadSha256: row.payload_sha256 ?? null,
    requiredRoute: row.required_route,
    requiredRoleId: row.required_role_id ?? null,
    policyId: row.policy_id,
    policyVersion: row.policy_version ?? null,
    policyStatus: row.policy_status ?? null,
    authorSession: row.author_session,
    createdAt: row.created_at,
  }
}

function decisionReferenceView(row) {
  return {
    decisionId: row.decision_id,
    envelopeId: row.envelope_id,
    stepId: row.step_id,
    signerSession: row.signer_session,
    signerRoleId: row.signer_role_id,
    subjectDigest: row.subject_digest,
    policyId: row.policy_id,
    evidenceRefs: safeJson(row.evidence_refs_json, []),
    createdAt: row.created_at,
    outcome: row.outcome ?? null,
    decidedBy: row.decided_by ?? null,
    decidedByKind: row.decided_by_kind ?? null,
    rationale: row.rationale ?? null,
    approvalRef: row.approval_ref ?? null,
    decidedAt: row.decided_at ?? null,
  }
}

function receiptView(row) {
  return {
    id: row.id,
    envelopeId: row.envelope_id,
    stepId: row.step_id,
    requestId: row.request_id,
    executionId: row.execution_id,
    receiptDigest: row.receipt_digest,
    disposition: row.disposition,
    result: safeJson(row.result_json, {}),
    recordedAt: row.recorded_at,
  }
}

function envelopeStatus(approvalRequest, expiresAt, nowIso) {
  const exp = Date.parse(expiresAt)
  if (!Number.isFinite(exp) || exp <= Date.parse(nowIso)) return 'expired'
  return approvalRequest?.status ?? 'unknown'
}

function createService({ db, now = () => new Date().toISOString() }) {
  const nowIso = () => now()
  // Per-service (per request / per MCP tool call) memo on top of the short
  // per-isolate cache: one resolve/readback call previously fetched the active
  // policy and the watchdog settings once per helper call.
  let activePolicyMemo
  let activePolicyLoaded = false
  let watchdogSettingsMemo
  let watchdogSettingsLoaded = false

  async function loadActivePolicy() {
    if (!activePolicyLoaded) {
      activePolicyMemo = await cachedActivePolicy(db, () => first(db, "SELECT * FROM approval_routing_policy WHERE status = 'active' ORDER BY activated_at DESC, created_at DESC LIMIT 1"))
      activePolicyLoaded = true
    }
    return activePolicyMemo
  }

  async function readConfig(key, fallback) {
    const row = await first(db, 'SELECT value_json FROM board_automation_config WHERE key = ?', [key])
    if (!row) return fallback
    try { return JSON.parse(row.value_json) } catch { return fallback }
  }

  // Owner-set operational posture from the Supervisor watchdog settings.
  // Missing settings fail closed to enforce + moderate; an explicit Off state is monitor-only.
  // The row shape is shared with pm-api loadWatch (same four columns, same cache
  // key); writes invalidate it via invalidateMemorySettings.
  async function loadWatchdogSettings() {
    if (watchdogSettingsLoaded) return watchdogSettingsMemo
    try {
      const row = await cachedMemorySettingsRow(db, () => first(db, "SELECT values_json, revision, updated_at, updated_by FROM memory_settings WHERE scope = 'global' AND project_id = 'race-team'"))
      const values = row ? safeJson(row.values_json, {}) : {}
      const wd = values && typeof values.watchdog === 'object' && !Array.isArray(values.watchdog) ? values.watchdog : {}
      const enabled = wd.enabled !== false
      watchdogSettingsMemo = {
        enabled,
        mode: enabled === false || wd.mode === 'monitor' ? 'monitor' : 'enforce',
        strictness: wd.strictness === 'strict' ? 'strict' : 'moderate',
        source: row ? 'memory_settings' : 'default',
      }
    } catch {
      return { enabled: true, mode: 'enforce', strictness: 'moderate', source: 'default' }
    }
    watchdogSettingsLoaded = true
    return watchdogSettingsMemo
  }

  async function reviewerPosition(signerSession) {
    try {
      const pa = await first(db, "SELECT id, role_id, status FROM planning_assignments WHERE owner_session = ? AND role_id = 'rt/reviewer' AND status IN ('assigned','in_progress','submitted','completed') ORDER BY created_at DESC LIMIT 1", [signerSession])
      if (pa) return { ok: true, roleId: 'rt/reviewer', source: 'planning_assignment', ref: pa.id }
    } catch { /* table may be absent in a partial fixture */ }
    try {
      const task = await first(db, "SELECT id, status FROM task WHERE owner_session = ? AND role_id = 'rt/reviewer' AND status IN ('assigned','in_progress','review') ORDER BY created_at DESC LIMIT 1", [signerSession])
      if (task) return { ok: true, roleId: 'rt/reviewer', source: 'task', ref: task.id }
    } catch { /* table may be absent in a partial fixture */ }
    try {
      const binding = await first(db, "SELECT sb.id, sb.task_id FROM session_binding sb JOIN task t ON t.id = sb.task_id WHERE sb.session_id = ? AND sb.status = 'active' AND t.role_id = 'rt/reviewer' ORDER BY sb.bound_at DESC LIMIT 1", [signerSession])
      if (binding) return { ok: true, roleId: 'rt/reviewer', source: 'session_binding', ref: binding.id }
    } catch { /* table may be absent in a partial fixture */ }
    return { ok: false, errors: ['signer does not hold an active rt/reviewer position'] }
  }

  async function createPolicy(input = {}) {
    if (!isString(input.version)) return { ok: false, status: 400, errors: ['version required'] }
    if (!isString(input.requestedBy)) return { ok: false, status: 400, errors: ['requestedBy required'] }
    const validation = validateRoutingPolicyRules(input.rules)
    if (!validation.ok) return { ok: false, status: 400, errors: validation.errors }
    const id = isString(input.id) ? input.id.trim() : newId('arp')
    if (await first(db, 'SELECT id FROM approval_routing_policy WHERE id = ? OR version = ?', [id, input.version])) {
      return { ok: false, status: 409, errors: ['policy id or version already exists'] }
    }
    const rulesJson = JSON.stringify(input.rules)
    const rulesDigest = await sha256Hex(rulesJson)
    const at = nowIso()
    const approvalRequestId = newId('apr')
    const requestRef = `policy-approval:${id}`
    await db.batch([
      {
        sql: `INSERT INTO approval_request (id, request_id, task_id, gate_result_id, scope, subject_digest, requested_by, required_outcome, status, created_at, expires_at)
              VALUES (?,?,?,?,?,?,?,?, 'pending', ?, ?)`,
        params: [approvalRequestId, requestRef, null, null, 'E2', rulesDigest, input.requestedBy, 'approve', at, null],
      },
      {
        sql: `INSERT INTO approval_routing_policy (id, version, status, rules_json, rules_digest, approval_request_id, requested_by, created_at)
              VALUES (?,?, 'draft', ?, ?, ?, ?, ?)`,
        params: [id, input.version.trim(), rulesJson, rulesDigest, approvalRequestId, input.requestedBy, at],
      },
    ])
    const row = await first(db, 'SELECT * FROM approval_routing_policy WHERE id = ?', [id])
    const approvalRequest = await first(db, 'SELECT * FROM approval_request WHERE id = ?', [approvalRequestId])
    // A new draft does not change the active route, but it can be auto-activated
    // by the owner decision in the same isolate; drop the cached active row.
    invalidateActivePolicy(db)
    activePolicyLoaded = false
    return { ok: true, status: 201, policy: policyView(row), approvalRequest: approvalRequestView(approvalRequest) }
  }

  function approvalRequestView(row) {
    if (!row) return null
    return {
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
      decidedAt: row.decided_at ?? null,
      decisionId: row.decision_id ?? null,
    }
  }

  async function resolve(input = {}) {
    const descriptor = normalizeDescriptor(input)
    if (!descriptor.operation) return { ok: false, status: 400, errors: ['operation required'] }
    const active = await loadActivePolicy()
    const watchdog = await loadWatchdogSettings()
    const resolved = resolvePolicyRoute(active, descriptor, watchdog)
    if (!resolved.ok) return { ok: false, status: 409, errors: resolved.errors }
    return {
      ok: true,
      status: 200,
      route: resolved.route,
      source: resolved.source,
      ruleId: resolved.ruleId,
      roleId: resolved.roleId,
      requiresPlanEnvelope: resolved.requiresPlanEnvelope,
      requiresIndependentDecision: resolved.requiresIndependentDecision,
      policy: resolved.policy,
      mode: resolved.mode,
      strictness: resolved.strictness,
      watchdogEnabled: resolved.watchdogEnabled,
      watchdogSource: watchdog.source,
      descriptor,
      resolvedAt: nowIso(),
    }
  }

  async function envelopeDetail(envelopeId) {
    const env = await first(db, 'SELECT * FROM approval_plan_envelope WHERE id = ?', [envelopeId])
    if (!env) return null
    const ar = await first(db, 'SELECT * FROM approval_request WHERE id = ?', [env.approval_request_id])
    const steps = await all(db, `SELECT s.*, p.version AS policy_version, p.status AS policy_status, p.rules_digest AS policy_rules_digest
      FROM approval_plan_step s JOIN approval_routing_policy p ON p.id = s.policy_id
      WHERE s.envelope_id = ? ORDER BY s.created_at, s.step_key`, [envelopeId])
    const decisionRows = await all(db, `SELECT idr.*, d.outcome, d.decided_by, d.decided_by_kind, d.rationale, d.approval_ref, d.decided_at
      FROM independent_decision_reference idr JOIN decision d ON d.id = idr.decision_id
      WHERE idr.envelope_id = ? ORDER BY idr.created_at, idr.decision_id`, [envelopeId])
    const receipts = await all(db, 'SELECT * FROM receipt_reference WHERE envelope_id = ? ORDER BY recorded_at, id', [envelopeId])
    const planDecision = ar?.decision_id ? await first(db, 'SELECT * FROM decision WHERE id = ?', [ar.decision_id]) : null
    const gates = env.task_id ? await all(db, 'SELECT * FROM gate_result WHERE task_id = ? ORDER BY decided_at, id', [env.task_id]) : []
    const task = env.task_id ? await first(db, 'SELECT id, project_id, stage_id, status, revision, title, owner_session FROM task WHERE id = ?', [env.task_id]) : null
    const policy = steps[0] ? await first(db, 'SELECT * FROM approval_routing_policy WHERE id = ?', [steps[0].policy_id]) : null
    const status = envelopeStatus(ar, env.expires_at, nowIso())
    return {
      envelope: {
        id: env.id,
        projectId: env.project_id,
        taskId: env.task_id ?? null,
        planRef: env.plan_ref,
        planDigest: env.plan_digest,
        requestedBy: env.requested_by,
        authorSession: env.author_session,
        approvalRequestId: env.approval_request_id,
        expiresAt: env.expires_at,
        createdAt: env.created_at,
        status,
      },
      planApproval: {
        approvalRequestId: ar?.id ?? env.approval_request_id,
        requestId: ar?.request_id ?? null,
        scope: ar?.scope ?? null,
        status: ar?.status ?? null,
        expired: status === 'expired',
        subjectDigest: ar?.subject_digest ?? env.plan_digest,
        requiredOutcome: ar?.required_outcome ?? 'approve',
        requestedBy: ar?.requested_by ?? env.requested_by,
        createdAt: ar?.created_at ?? null,
        expiresAt: ar?.expires_at ?? env.expires_at,
        decidedAt: ar?.decided_at ?? null,
        decisionId: ar?.decision_id ?? null,
        decision: planDecision ? {
          id: planDecision.id,
          outcome: planDecision.outcome,
          decidedBy: planDecision.decided_by,
          decidedByKind: planDecision.decided_by_kind,
          subjectDigest: planDecision.subject_digest,
          decidedAt: planDecision.decided_at,
        } : null,
      },
      policy: policyView(policy),
      steps: steps.map(stepView),
      decisions: decisionRows.map(decisionReferenceView),
      receipts: receipts.map(receiptView),
      task,
      gates,
    }
  }

  async function createPlanEnvelope(input = {}) {
    if (!isString(input.projectId)) return { ok: false, status: 400, errors: ['projectId required'] }
    if (!isString(input.planRef)) return { ok: false, status: 400, errors: ['planRef required'] }
    if (!isString(input.requestedBy)) return { ok: false, status: 400, errors: ['requestedBy required'] }
    if (!Number.isFinite(Date.parse(input.expiresAt))) {
      return { ok: false, status: 400, errors: ['expiresAt must be an ISO instant'] }
    }
    const project = await first(db, 'SELECT id FROM project WHERE id = ?', [input.projectId])
    if (!project) return { ok: false, status: 404, errors: [`project not found: ${input.projectId}`] }
    if (input.taskId) {
      const task = await first(db, 'SELECT id, project_id FROM task WHERE id = ?', [input.taskId])
      if (!task) return { ok: false, status: 404, errors: [`task not found: ${input.taskId}`] }
      if (task.project_id !== input.projectId) return { ok: false, status: 400, errors: ['task does not belong to project'] }
    }
    const planRow = await first(db, 'SELECT * FROM planning_artifacts WHERE id = ?', [input.planRef])
    if (!planRow) return { ok: false, status: 404, errors: [`planRef not found: ${input.planRef}`] }
    if (planRow.kind !== 'plan') return { ok: false, status: 400, errors: ['planRef must reference a planning artifact kind=plan'] }
    const planDigest = await planSubjectDigest(planRow)
    if (input.planDigest !== undefined && input.planDigest !== planDigest) {
      return { ok: false, status: 409, errors: ['planDigest does not match the stored plan artifact'] }
    }
    const nowAt = nowIso()
    const expiresMs = Date.parse(input.expiresAt)
    if (!Number.isFinite(expiresMs) || expiresMs <= Date.parse(nowAt)) return { ok: false, status: 400, errors: ['expiresAt must be in the future'] }
    const maxHours = Number(await readConfig('approval_expiry_hours', 24))
    if (Number.isFinite(maxHours) && maxHours > 0 && expiresMs - Date.parse(nowAt) > maxHours * 3600 * 1000) {
      return { ok: false, status: 400, errors: [`expiresAt exceeds approval_expiry_hours=${maxHours}`] }
    }
    const active = await loadActivePolicy()
    if (!active) return { ok: false, status: 409, errors: ['no active approval_routing_policy; routing is not active'] }
    const watchdog = await loadWatchdogSettings()
    if (!Array.isArray(input.steps) || input.steps.length === 0) return { ok: false, status: 400, errors: ['steps must be a non-empty array'] }
    if (new Set(input.steps.map((s) => s?.stepKey)).size !== input.steps.length) return { ok: false, status: 400, errors: ['duplicate stepKey'] }
    if (new Set(input.steps.map((s) => s?.requestId)).size !== input.steps.length) return { ok: false, status: 400, errors: ['duplicate requestId'] }

    const prepared = []
    for (const step of input.steps) {
      const tag = `step ${step?.stepKey ?? '?'}`
      if (!isPlainObject(step)) return { ok: false, status: 400, errors: [`${tag} must be an object`] }
      if (!isString(step.stepKey) || !isString(step.requestId) || !isString(step.operation) || !isString(step.provider)) {
        return { ok: false, status: 400, errors: [`${tag} requires stepKey, requestId, operation and provider`] }
      }
      if (!isHex64(step.subjectDigest)) return { ok: false, status: 400, errors: [`${tag} subjectDigest must be 64-hex`] }
      if (step.payloadSha256 !== undefined && step.payloadSha256 !== null && !isHex64(step.payloadSha256)) {
        return { ok: false, status: 400, errors: [`${tag} payloadSha256 must be 64-hex or null`] }
      }
      if (await first(db, 'SELECT id FROM approval_plan_step WHERE request_id = ?', [step.requestId])) {
        return { ok: false, status: 409, errors: [`step requestId already registered: ${step.requestId}`] }
      }
      const descriptor = normalizeDescriptor({
        operation: step.operation,
        provider: step.provider,
        risk: step.risk ?? {},
        scopeClasses: step.scopeClasses ?? [],
      })
      const resolved = resolvePolicyRoute(active, descriptor, watchdog)
      if (!resolved.ok) return { ok: false, status: 409, errors: resolved.errors }
      if (resolved.route === 'owner' && resolved.requiresPlanEnvelope) {
        return { ok: false, status: 400, errors: [`${tag} route is inconsistent with the active policy`] }
      }
      const authorSession = isString(step.authorSession) ? step.authorSession : input.requestedBy
      prepared.push({
        id: newId('aps'), stepKey: step.stepKey, taskId: isString(step.taskId) ? step.taskId : (input.taskId ?? null),
        operation: step.operation, provider: step.provider, requestId: step.requestId,
        subjectDigest: step.subjectDigest, payloadSha256: step.payloadSha256 ?? null,
        requiredRoute: resolved.route, requiredRoleId: resolved.roleId ?? null,
        policyId: active.id, authorSession,
      })
    }

    const envelopeId = isString(input.id) ? input.id.trim() : newId('ape')
    if (await first(db, 'SELECT id FROM approval_plan_envelope WHERE id = ?', [envelopeId])) {
      return { ok: false, status: 409, errors: ['plan envelope id already exists'] }
    }
    const approvalRequestId = newId('apr')
    const requestRef = `plan-approval:${envelopeId}`
    const statements = [
      {
        sql: `INSERT INTO approval_request (id, request_id, task_id, gate_result_id, scope, subject_digest, requested_by, required_outcome, status, created_at, expires_at)
              VALUES (?,?,?,?,?,?,?,?, 'pending', ?, ?)`,
        params: [approvalRequestId, requestRef, input.taskId ?? null, null, 'task', planDigest, input.requestedBy, 'approve', nowAt, input.expiresAt],
      },
      {
        sql: `INSERT INTO approval_plan_envelope (id, project_id, task_id, plan_ref, plan_digest, requested_by, author_session, approval_request_id, expires_at, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?)`,
        params: [envelopeId, input.projectId, input.taskId ?? null, input.planRef, planDigest, input.requestedBy, planRow.author_session, approvalRequestId, input.expiresAt, nowAt],
      },
      ...prepared.map((s) => ({
        sql: `INSERT INTO approval_plan_step (id, envelope_id, step_key, task_id, operation, provider, request_id, subject_digest, payload_sha256, required_route, required_role_id, policy_id, author_session, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        params: [s.id, envelopeId, s.stepKey, s.taskId, s.operation, s.provider, s.requestId, s.subjectDigest, s.payloadSha256, s.requiredRoute, s.requiredRoleId, s.policyId, s.authorSession, nowAt],
      })),
    ]
    await db.batch(statements)
    return { ok: true, status: 201, ...(await envelopeDetail(envelopeId)) }
  }

  async function getPlanEnvelope(envelopeId) {
    const detail = await envelopeDetail(envelopeId)
    if (!detail) return { ok: false, status: 404, errors: ['plan envelope not found'] }
    return { ok: true, status: 200, ...detail }
  }

  async function getPlanByStepRequest(requestId) {
    const step = await first(db, 'SELECT * FROM approval_plan_step WHERE request_id = ?', [requestId])
    if (!step) return { ok: false, status: 404, errors: ['plan step not found for requestId'] }
    return { ok: true, status: 200, ...(await envelopeDetail(step.envelope_id)) }
  }

  async function stepByRequest(requestId) {
    const step = await first(db, `SELECT s.*, p.version AS policy_version, p.status AS policy_status, p.rules_digest AS policy_rules_digest
      FROM approval_plan_step s JOIN approval_routing_policy p ON p.id = s.policy_id WHERE s.request_id = ?`, [requestId])
    if (!step) return { ok: false, status: 404, errors: ['no plan step for requestId'] }
    const detail = await envelopeDetail(step.envelope_id)
    const decisions = detail.decisions.filter((d) => d.stepId === step.id)
    const receipts = detail.receipts.filter((r) => r.stepId === step.id)
    return {
      ok: true,
      status: 200,
      step: stepView(step),
      envelope: detail.envelope,
      planApproval: detail.planApproval,
      policy: detail.policy,
      authorization: decisions.length ? decisions[decisions.length - 1] : null,
      decisions,
      receipt: receipts.length ? receipts[receipts.length - 1] : null,
      receipts,
    }
  }

  async function recordIndependentDecision(input = {}) {
    if (!isString(input.signerSession)) return { ok: false, status: 400, errors: ['signerSession required (Host-derived)'] }
    if (!OUTCOMES.includes(input.outcome)) return { ok: false, status: 400, errors: ['outcome must be approve|return|escalate|block'] }
    if (!isString(input.rationale)) return { ok: false, status: 400, errors: ['rationale required'] }
    if (!Array.isArray(input.evidenceRefs) || input.evidenceRefs.length === 0 || !input.evidenceRefs.every(isString)) {
      return { ok: false, status: 400, errors: ['evidenceRefs must be a non-empty array of non-empty strings'] }
    }
    if (!isHex64(input.subjectDigest)) return { ok: false, status: 400, errors: ['subjectDigest must be 64-hex'] }
    let step
    if (isString(input.stepId)) step = await first(db, 'SELECT * FROM approval_plan_step WHERE id = ?', [input.stepId])
    else if (isString(input.requestId)) step = await first(db, 'SELECT * FROM approval_plan_step WHERE request_id = ?', [input.requestId])
    else if (isString(input.envelopeId) && isString(input.stepKey)) step = await first(db, 'SELECT * FROM approval_plan_step WHERE envelope_id = ? AND step_key = ?', [input.envelopeId, input.stepKey])
    if (!step) return { ok: false, status: 404, errors: ['plan step not found'] }
    if (isString(input.envelopeId) && input.envelopeId !== step.envelope_id) return { ok: false, status: 400, errors: ['envelopeId does not match step'] }
    if (isString(input.stepKey) && input.stepKey !== step.step_key) return { ok: false, status: 400, errors: ['stepKey does not match step'] }
    if (isString(input.requestId) && input.requestId !== step.request_id) return { ok: false, status: 400, errors: ['requestId does not match step'] }
    if (input.subjectDigest !== step.subject_digest) return { ok: false, status: 409, errors: ['subjectDigest does not match the pinned step digest'] }
    const env = await first(db, 'SELECT * FROM approval_plan_envelope WHERE id = ?', [step.envelope_id])
    const ar = env ? await first(db, 'SELECT * FROM approval_request WHERE id = ?', [env.approval_request_id]) : null
    if (!env || !ar) return { ok: false, status: 409, errors: ['plan envelope or approval request unavailable'] }
    const status = envelopeStatus(ar, env.expires_at, nowIso())
    if (status !== 'approved') return { ok: false, status: 409, errors: [`plan owner approval is not active (status=${status})`] }
    const active = await loadActivePolicy()
    if (!active || active.id !== step.policy_id) return { ok: false, status: 409, errors: ['step policy is not the active routing policy; re-register the plan under the active policy'] }
    if (step.required_route !== 'delegated_reviewer') return { ok: false, status: 403, errors: ['this step is owner-reserved; an independent reviewer cannot authorize it'] }
    if (input.signerSession === env.requested_by || input.signerSession === env.author_session || input.signerSession === step.author_session) {
      return { ok: false, status: 403, errors: ['self-review refused: signer must be independent of the plan requester and author'] }
    }
    const position = await reviewerPosition(input.signerSession)
    if (!position.ok) return { ok: false, status: 403, errors: position.errors }
    const prior = await first(db, `SELECT d.id FROM independent_decision_reference idr JOIN decision d ON d.id = idr.decision_id
      WHERE idr.step_id = ? AND d.outcome = 'approve' LIMIT 1`, [step.id])
    if (prior) return { ok: false, status: 409, errors: ['step already has an approved independent decision'] }
    const at = nowIso()
    const decisionId = newId('dec')
    const taskId = step.task_id ?? env.task_id ?? null
    const evidenceRefs = input.evidenceRefs.map((ref) => ref.trim())
    await db.batch([
      {
        sql: `INSERT INTO decision (id, task_id, gate_result_id, evidence_id, outcome, subject_digest, decided_by, decided_by_kind, approval_ref, rationale, decided_at, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        params: [decisionId, taskId, null, null, input.outcome, step.subject_digest, input.signerSession, 'agent', step.request_id, input.rationale, at, at],
      },
      {
        sql: `INSERT INTO independent_decision_reference (decision_id, envelope_id, step_id, signer_session, signer_role_id, subject_digest, policy_id, evidence_refs_json, created_at)
              VALUES (?,?,?,?,?,?,?,?,?)`,
        params: [decisionId, env.id, step.id, input.signerSession, 'rt/reviewer', step.subject_digest, step.policy_id, JSON.stringify(evidenceRefs), at],
      },
    ])
    const decision = await first(db, 'SELECT * FROM decision WHERE id = ?', [decisionId])
    const reference = await first(db, `SELECT idr.*, d.outcome, d.decided_by, d.decided_by_kind, d.rationale, d.approval_ref, d.decided_at
      FROM independent_decision_reference idr JOIN decision d ON d.id = idr.decision_id WHERE idr.decision_id = ?`, [decisionId])
    return {
      ok: true, status: 201,
      decision: decision ? {
        id: decision.id, outcome: decision.outcome, subjectDigest: decision.subject_digest,
        decidedBy: decision.decided_by, decidedByKind: decision.decided_by_kind, approvalRef: decision.approval_ref,
        rationale: decision.rationale, decidedAt: decision.decided_at,
      } : null,
      reference: reference ? decisionReferenceView(reference) : null,
    }
  }

  async function recordGateResult(input = {}) {
    if (!isString(input.signerSession)) return { ok: false, status: 400, errors: ['signerSession required (Host-derived)'] }
    if (!isString(input.taskId)) return { ok: false, status: 400, errors: ['taskId required'] }
    if (!isHex64(input.subjectDigest)) return { ok: false, status: 400, errors: ['subjectDigest must be 64-hex'] }
    if (!OUTCOMES.includes(input.outcome)) return { ok: false, status: 400, errors: ['outcome must be approve|return|escalate|block'] }
    const task = await first(db, 'SELECT id, project_id, owner_session FROM task WHERE id = ?', [input.taskId])
    if (!task) return { ok: false, status: 404, errors: ['task not found'] }
    if (isString(input.stageId) && !await first(db, 'SELECT id FROM stage WHERE id = ?', [input.stageId])) {
      return { ok: false, status: 404, errors: ['stage not found'] }
    }
    let authorSession = isString(input.authorSession) ? input.authorSession : null
    if (!authorSession && isString(input.subjectRef)) {
      const artifact = await first(db, 'SELECT author_session FROM planning_artifacts WHERE id = ?', [input.subjectRef])
      if (artifact) authorSession = artifact.author_session
      if (!authorSession) {
        const deliverable = await first(db, 'SELECT author_session FROM deliverable WHERE id = ?', [input.subjectRef])
        if (deliverable) authorSession = deliverable.author_session
      }
    }
    if (!authorSession) return { ok: false, status: 400, errors: ['authorSession required (or a subjectRef whose author resolves)'] }
    if (authorSession === input.signerSession) return { ok: false, status: 403, errors: ['self-review refused: reviewer must not be the subject author'] }
    const position = await reviewerPosition(input.signerSession)
    if (!position.ok) return { ok: false, status: 403, errors: position.errors }
    const requiresApproval = input.requiresApproval === true
    const approvalStatus = input.approvalStatus ?? null
    if (approvalStatus !== null && !['pending', 'approved', 'denied'].includes(approvalStatus)) {
      return { ok: false, status: 400, errors: ['approvalStatus must be pending|approved|denied or null'] }
    }
    if (!requiresApproval && approvalStatus !== null) return { ok: false, status: 400, errors: ['approvalStatus requires requiresApproval=true'] }
    if (requiresApproval && input.outcome !== 'return' && approvalStatus !== 'approved') {
      return { ok: false, status: 409, errors: ['approval is required before an approve/block/escalate gate result'] }
    }
    const next = await first(db, 'SELECT COALESCE(MAX(attempt), 0) + 1 AS attempt FROM gate_result WHERE task_id = ?', [task.id])
    const attempt = Number(next?.attempt ?? 1)
    const at = nowIso()
    const id = newId('gr')
    await run(db, `INSERT INTO gate_result (id, task_id, stage_id, subject_digest, attempt, outcome, requires_approval, approval_status, reviewer_session, reviewer_kind, author_session, reason, decided_at, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [id, task.id, input.stageId ?? null, input.subjectDigest, attempt, input.outcome, requiresApproval ? 1 : 0, approvalStatus, input.signerSession, 'agent', authorSession, input.reason ?? null, at, at])
    const row = await first(db, 'SELECT * FROM gate_result WHERE id = ?', [id])
    return { ok: true, status: 201, gateResult: row ? {
      id: row.id, taskId: row.task_id, stageId: row.stage_id ?? null, subjectDigest: row.subject_digest,
      attempt: row.attempt, outcome: row.outcome, requiresApproval: row.requires_approval === 1,
      approvalStatus: row.approval_status ?? null, reviewerSession: row.reviewer_session, reviewerKind: row.reviewer_kind,
      authorSession: row.author_session ?? null, reason: row.reason ?? null, decidedAt: row.decided_at,
    } : null }
  }

  async function recordReceipt(input = {}) {
    if (!isString(input.requestId)) return { ok: false, status: 400, errors: ['requestId required'] }
    if (!isString(input.executionId)) return { ok: false, status: 400, errors: ['executionId required'] }
    if (!isHex64(input.receiptDigest)) return { ok: false, status: 400, errors: ['receiptDigest must be 64-hex'] }
    if (!['completed', 'blocked'].includes(input.disposition)) return { ok: false, status: 400, errors: ['disposition must be completed|blocked'] }
    const step = await first(db, 'SELECT * FROM approval_plan_step WHERE request_id = ?', [input.requestId])
    if (!step) return { ok: false, status: 404, errors: ['no plan step for requestId'] }
    if (isString(input.envelopeId) && input.envelopeId !== step.envelope_id) return { ok: false, status: 409, errors: ['envelopeId does not match step'] }
    if (input.receiptDigest !== step.subject_digest) return { ok: false, status: 409, errors: ['receiptDigest does not match the pinned step subjectDigest'] }
    const existing = await first(db, 'SELECT * FROM receipt_reference WHERE request_id = ? AND execution_id = ?', [input.requestId, input.executionId])
    if (existing) return { ok: true, status: 200, receipt: receiptView(existing), replayed: true }
    const id = newId('rr')
    await run(db, `INSERT INTO receipt_reference (id, envelope_id, step_id, request_id, execution_id, receipt_digest, disposition, result_json, recorded_at)
      VALUES (?,?,?,?,?,?,?,?,?)`,
    [id, step.envelope_id, step.id, step.request_id, input.executionId, input.receiptDigest, input.disposition, JSON.stringify(input.result ?? {}), nowIso()])
    const row = await first(db, 'SELECT * FROM receipt_reference WHERE id = ?', [id])
    return { ok: true, status: 201, receipt: receiptView(row) }
  }

  async function readback(input = {}) {
    const limit = Math.min(MAX_LIMIT, Math.max(1, Number(input.limit ?? 200) || 200))
    const where = []
    const params = []
    const columns = { envelopeId: 'envelope_id', projectId: 'project_id', taskId: 'task_id', requestId: 'step_request_id' }
    for (const [key, column] of Object.entries(columns)) {
      if (isString(input[key])) { where.push(`${column} = ?`); params.push(input[key]) }
    }
    const sql = `SELECT * FROM v_approval_routing_readback ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY envelope_created_at, step_key LIMIT ?`
    const rows = await all(db, sql, [...params, limit])
    const active = await loadActivePolicy()
    const taskIds = [...new Set(rows.map((r) => r.task_id).filter(Boolean))]
    let gates = []
    let tasks = []
    let stages = []
    if (taskIds.length) {
      const placeholders = taskIds.map(() => '?').join(',')
      gates = await all(db, `SELECT * FROM gate_result WHERE task_id IN (${placeholders}) ORDER BY decided_at, id`, taskIds)
      tasks = await all(db, `SELECT id, project_id, stage_id, status, revision, title, owner_session, updated_at, done_at FROM task WHERE id IN (${placeholders}) ORDER BY id`, taskIds)
    }
    stages = await all(db, 'SELECT id, name, ordinal, gate_required, active, revision FROM stage ORDER BY ordinal LIMIT ?', [limit])
    return {
      ok: true,
      status: 200,
      policy: policyView(active),
      readback: rows,
      tasks,
      stages,
      gates,
    }
  }

  async function listPlanEnvelopes(input = {}) {
    const limit = Math.min(MAX_LIMIT, Math.max(1, Number(input.limit ?? 100) || 100))
    if (isString(input.envelopeId)) return getPlanEnvelope(input.envelopeId)
    if (isString(input.requestId)) return getPlanByStepRequest(input.requestId)
    const where = []
    const params = []
    if (isString(input.projectId)) { where.push('project_id = ?'); params.push(input.projectId) }
    if (isString(input.taskId)) { where.push('task_id = ?'); params.push(input.taskId) }
    const rows = await all(db, `SELECT * FROM approval_plan_envelope ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`, [...params, limit])
    const envelopes = []
    for (const row of rows) {
      const detail = await envelopeDetail(row.id)
      if (detail) envelopes.push(detail)
    }
    return { ok: true, status: 200, envelopes }
  }

  return {
    loadActivePolicy,
    createPolicy,
    resolve,
    createPlanEnvelope,
    getPlanEnvelope,
    getPlanByStepRequest,
    stepByRequest,
    recordIndependentDecision,
    recordGateResult,
    recordReceipt,
    readback,
    listPlanEnvelopes,
    policyView,
  }
}

/** REST handler for /api/approval-routing/* (bearer auth runs in index.mjs first). */
export function createApprovalRoutingApi({ now = () => new Date().toISOString() } = {}) {
  return async function handle(request, env) {
    try {
      const url = new URL(request.url)
      const path = url.pathname.replace(/\/+$/, '')
      if (!path.startsWith('/api/approval-routing/')) return json(404, { ok: false, error: 'not_found' })
      if (!env?.HOST_TOKEN || request.headers.get('x-host-token') !== env.HOST_TOKEN) {
        return json(403, { ok: false, error: 'host_token_required' })
      }
      const db = env?.APPROVAL_DB_ADAPTER ?? d1Adapter(env.FINDINGS_DB)
      const service = createService({ db, now })
      const body = ['POST', 'PUT', 'PATCH'].includes(request.method) ? await request.json().catch(() => ({})) : {}
      const reply = (result) => json(result.status ?? (result.ok ? 200 : 400), result)

      if (request.method === 'GET' && path === '/api/approval-routing/policy') {
        const active = await service.loadActivePolicy()
        const status = url.searchParams.get('status') ?? 'active'
        let policies = []
        if (status === 'all') policies = await all(db, 'SELECT * FROM approval_routing_policy ORDER BY created_at DESC LIMIT 50').then((rows) => rows.map(policyView))
        return json(200, { ok: true, policy: policyView(active), policies })
      }
      if (request.method === 'POST' && path === '/api/approval-routing/policy') return reply(await service.createPolicy(body))
      if (request.method === 'POST' && path === '/api/approval-routing/resolve') return reply(await service.resolve(body))
      if (request.method === 'GET' && path === '/api/approval-routing/plan-envelopes') {
        const query = {
          envelopeId: url.searchParams.get('envelopeId') ?? undefined,
          requestId: url.searchParams.get('requestId') ?? undefined,
          projectId: url.searchParams.get('projectId') ?? undefined,
          taskId: url.searchParams.get('taskId') ?? undefined,
          limit: url.searchParams.get('limit') ?? undefined,
        }
        return reply(await service.listPlanEnvelopes(query))
      }
      if (request.method === 'POST' && path === '/api/approval-routing/plan-envelopes') return reply(await service.createPlanEnvelope(body))
      const envelopeMatch = path.match(/^\/api\/approval-routing\/plan-envelopes\/([^/]+)$/)
      if (request.method === 'GET' && envelopeMatch) return reply(await service.getPlanEnvelope(decodeURIComponent(envelopeMatch[1])))
      if (request.method === 'GET' && path === '/api/approval-routing/steps/by-request') {
        const requestId = url.searchParams.get('requestId') ?? ''
        if (!isString(requestId)) return json(400, { ok: false, error: 'requestId_required' })
        return reply(await service.stepByRequest(requestId))
      }
      if (request.method === 'POST' && path === '/api/approval-routing/independent-decisions') return reply(await service.recordIndependentDecision(body))
      if (request.method === 'POST' && path === '/api/approval-routing/gate-results') return reply(await service.recordGateResult(body))
      if (request.method === 'POST' && path === '/api/approval-routing/receipts') return reply(await service.recordReceipt(body))
      if (request.method === 'GET' && path === '/api/approval-routing/readback') {
        const query = {
          envelopeId: url.searchParams.get('envelopeId') ?? undefined,
          projectId: url.searchParams.get('projectId') ?? undefined,
          taskId: url.searchParams.get('taskId') ?? undefined,
          requestId: url.searchParams.get('requestId') ?? undefined,
          limit: url.searchParams.get('limit') ?? undefined,
        }
        return reply(await service.readback(query))
      }
      return json(404, { ok: false, error: 'not_found' })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return json(500, { ok: false, error: 'internal_error', message })
    }
  }
}

export const APPROVAL_ROUTING_TOOLS = [
  {
    name: 'approval_routing_get',
    description: 'Read the active DB approval routing policy; optionally resolve an operation class (operation, provider, risk, scopeClasses).',
    inputSchema: {
      type: 'object',
      properties: {
        operation: { type: 'string' }, provider: { type: 'string' },
        risk: { type: 'object' }, scopeClasses: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'approval_plan_get',
    description: 'Read a DB plan envelope with its owner approval, policy, steps, independent reviewer decisions, gate results and Host receipt references.',
    inputSchema: { type: 'object', properties: { envelopeId: { type: 'string' }, requestId: { type: 'string' } } },
  },
  {
    name: 'artifact_decision',
    description: 'Host-only: record an independent rt/reviewer decision bound to the pinned plan step subjectDigest, signer identity and evidence refs.',
    inputSchema: {
      type: 'object',
      required: ['signerSession', 'subjectDigest', 'outcome', 'rationale', 'evidenceRefs'],
      properties: {
        signerSession: { type: 'string' }, requestId: { type: 'string' }, stepId: { type: 'string' },
        envelopeId: { type: 'string' }, stepKey: { type: 'string' }, subjectDigest: { type: 'string' },
        outcome: { type: 'string', enum: OUTCOMES }, rationale: { type: 'string' },
        evidenceRefs: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'gate_result_record',
    description: 'Host-only: record an independent rt/reviewer gate result (approve|return|escalate|block) bound to a task subjectDigest.',
    inputSchema: {
      type: 'object',
      required: ['signerSession', 'taskId', 'subjectDigest', 'outcome'],
      properties: {
        signerSession: { type: 'string' }, taskId: { type: 'string' }, stageId: { type: 'string' },
        subjectDigest: { type: 'string' }, subjectRef: { type: 'string' }, authorSession: { type: 'string' },
        outcome: { type: 'string', enum: OUTCOMES }, requiresApproval: { type: 'boolean' },
        approvalStatus: { type: 'string', enum: ['pending', 'approved', 'denied'] }, reason: { type: 'string' },
      },
    },
  },
]

export async function handleApprovalRoutingTool(env, name, args = {}, { hostAuthorized = false, db, now } = {}) {
  const adapter = db ?? d1Adapter(env.FINDINGS_DB)
  const service = createService({ db: adapter, now })
  if (name === 'approval_routing_get') {
    const active = await service.loadActivePolicy()
    let resolved = null
    if (isString(args.operation)) resolved = await service.resolve(args)
    return { ok: true, status: 200, policy: service.policyView(active), resolved: resolved?.ok ? resolved : (resolved ?? null) }
  }
  if (name === 'approval_plan_get') {
    if (isString(args.envelopeId)) return service.getPlanEnvelope(args.envelopeId)
    if (isString(args.requestId)) return service.getPlanByStepRequest(args.requestId)
    return { ok: false, status: 400, errors: ['envelopeId or requestId required'] }
  }
  if (name === 'artifact_decision') {
    if (!hostAuthorized) return { ok: false, status: 403, errors: ['artifact_decision is Host-only'] }
    return service.recordIndependentDecision(args)
  }
  if (name === 'gate_result_record') {
    if (!hostAuthorized) return { ok: false, status: 403, errors: ['gate_result_record is Host-only'] }
    return service.recordGateResult(args)
  }
  return { ok: false, status: 404, errors: [`unknown tool ${name}`] }
}
