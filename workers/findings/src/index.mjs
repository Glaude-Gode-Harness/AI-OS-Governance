import {
  PRODUCT_DOMAINS, VALUE_CATEGORIES, ACTIONS, EFFORTS, CONFIDENCES, MATURITIES,
  STATUSES, SOURCE_TYPES, newId, now, validateFinding, rowToFinding, safeJson, bool,
} from './lib.mjs'
import { AGENT_TOOLS, handleAgentTool, handleAgentApi } from './agents.mjs'
import { PLANNING_TOOLS, handlePlanningTool, handlePlanningApi } from './planning.mjs'
import { ROLE_TOOLS, handleRoleTool, handleRoleApi } from './roles.mjs'
import { RUNBOOK_TOOLS, handleRunbookTool, handleRunbookApi } from './runbooks.mjs'
import { GOVERNANCE_TOOLS, handleGovernanceTool } from './governance.mjs';
import { MEMORY_TOOLS, handleMemoryTool, handleMemoryApi, handleWatchdogApi } from './memory.mjs'
import { createBoardApi } from './board-api.mjs'
import { createPmApi, PM_TOOLS, handlePmTool } from './pm-api.mjs'
import { relayApi } from './relay-api.mjs'
import { biApi } from './bi-ingest.mjs'
import { biReadApi, BI_READ_TOOLS, handleBiReadTool } from './bi-read.mjs'
import { createApprovalRoutingApi, APPROVAL_ROUTING_TOOLS, handleApprovalRoutingTool } from './approval-routing.mjs'
import { createProfileApi, PROFILE_TOOLS, handleProfileTool } from './profile-api.mjs'
import { createPayloadApi, PAYLOAD_TOOLS, handlePayloadTool } from './payload-api.mjs'
import { REGISTRY_TOOLS, handleRegistryTool, createRegistryApi } from './registry.mjs'
import { CONTAINER_INVOKE_TOOLS, handleContainerInvokeTool } from './container-invoke.mjs'
import { MCP_TOOLS } from './tool-catalog.mjs'
import { billingApi } from './billing-api.mjs'
import { APP_REGISTRY_TOOLS, handleAppRegistryTool, createAppRegistryApi } from './app-registry.mjs'
import {
  READ_SCOPE, filterToolsForScopes, scopeAllowsTool, writeScopeRefusal, hasReadScope,
} from './tool-scopes.mjs'
import { OAuthResourceServer, insufficientScope } from '@cloudflare/workers-oauth-provider'

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
  'access-control-allow-headers': 'authorization,content-type,x-actor,x-host-token,x-owner-approval,idempotency-key,x-api-key,x-admin-token',
  'access-control-max-age': '86400',
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...CORS, ...extra },
  })
}

function unauthorized() {
  return json({ error: 'unauthorized', hint: 'Authorization: Bearer <FINDINGS_TOKEN>' }, 401)
}

function tokenOk(request, env) {
  const expected = env.FINDINGS_TOKEN
  if (!expected) return false
  const header = request.headers.get('authorization') || ''
  return header.startsWith('Bearer ') && header.slice(7) === expected
}

function actorOf(request) {
  return request.headers.get('x-actor') || 'api'
}

function hostTokenOk(request, env) {
  return Boolean(env.HOST_TOKEN) && request.headers.get('x-host-token') === env.HOST_TOKEN
}

// P2 board REST/command endpoint: findings bearer gate (tokenOk) runs first,
// then the board handler enforces x-host-token and uses the FINDINGS_DB binding.
const boardApi = createBoardApi()
// PM control plane (migration 0033): `/api/pm/*`; owner settings routes additionally
// require `x-owner-approval: rt/owner` inside pm-api. `/api/pm/command` delegates to the
// board command handler so the pilot structured in_progress gate is enforced identically.
const pmApi = createPmApi({ boardApi })
const appRegistryApi = createAppRegistryApi()
// DB-governed Watchdog approval routing (migration 0031): findings bearer gate runs first,
// then approval-routing enforces the Host token on every route.
const approvalRoutingApi = createApprovalRoutingApi()
// Harness-profile registry (migration 0038): reads are bearer-gated at the outer `/api/`
// guard; writes additionally require x-host-token inside profile-api.
const profileApi = createProfileApi()
// Project Payload (migration 0039): the structured Lap 0 record + health-check process.
const payloadApi = createPayloadApi()
const registryApi = createRegistryApi()

async function all(env, sql, ...params) {
  const { results } = await env.FINDINGS_DB.prepare(sql).bind(...params).all()
  return results ?? []
}

async function first(env, sql, ...params) {
  return (await all(env, sql, ...params))[0] ?? null
}

function insertFindingStatement(env, f) {
  return env.FINDINGS_DB.prepare(`INSERT INTO findings (
    id, system, title, rule, why_it_matters, product_domain, value_categories,
    recommendation_action, recommendation_what, recommendation_why, impact, effort,
    confidence, source_maturity, example_difference, risks, related_findings, owner,
    status, revision, created_at, updated_at, deleted_at
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(
    f.id, f.system, f.title, f.rule, f.whyItMatters, f.productDomain,
    JSON.stringify(f.valueCategories), f.recommendation.action, f.recommendation.what,
    f.recommendation.why, f.impact, f.effort, f.confidence, f.sourceMaturity,
    f.exampleDifference, JSON.stringify(f.risks), JSON.stringify(f.relatedFindings),
    f.owner, f.status, f.revision ?? 1, f.createdAt, f.updatedAt, f.deletedAt ?? null,
  )
}

function updateFindingStatement(env, f) {
  return env.FINDINGS_DB.prepare(`UPDATE findings SET
    system=?, title=?, rule=?, why_it_matters=?, product_domain=?, value_categories=?,
    recommendation_action=?, recommendation_what=?, recommendation_why=?, impact=?,
    effort=?, confidence=?, source_maturity=?, example_difference=?, risks=?,
    related_findings=?, owner=?, status=?, revision=?, updated_at=?, deleted_at=?
    WHERE id=?`).bind(
    f.system, f.title, f.rule, f.whyItMatters, f.productDomain,
    JSON.stringify(f.valueCategories), f.recommendation.action, f.recommendation.what,
    f.recommendation.why, f.impact, f.effort, f.confidence, f.sourceMaturity,
    f.exampleDifference, JSON.stringify(f.risks), JSON.stringify(f.relatedFindings),
    f.owner, f.status, f.revision, f.updatedAt, f.deletedAt ?? null, f.id,
  )
}

function evidenceStatements(env, findingId, evidence, at) {
  return evidence.map((e, index) => env.FINDINGS_DB.prepare(
    'INSERT INTO finding_evidence (id, finding_id, source_type, url, quote, location, position, created_at) VALUES (?,?,?,?,?,?,?,?)',
  ).bind(`ev_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`, findingId, e.sourceType, e.url, e.quote, e.location, index, at))
}

function eventStatement(env, findingId, action, at, actor, detail = {}) {
  return env.FINDINGS_DB.prepare(
    'INSERT INTO finding_events (id, finding_id, action, at, actor, detail) VALUES (?,?,?,?,?,?)',
  ).bind(`evt_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`, findingId, action, at, actor, JSON.stringify(detail))
}

async function loadEvidence(env, id) {
  return all(env, 'SELECT source_type, url, quote, location FROM finding_evidence WHERE finding_id=? ORDER BY position', id)
    .then((rows) => rows.map((r) => ({ sourceType: r.source_type, url: r.url, quote: r.quote, location: r.location })))
}

async function getFinding(env, id, includeDeleted = false) {
  const row = await first(env, `SELECT * FROM findings WHERE id=?${includeDeleted ? '' : ' AND deleted_at IS NULL'}`, id)
  if (!row) return null
  return rowToFinding(row, await loadEvidence(env, id))
}

async function createFinding(env, input, actor = 'api') {
  const check = validateFinding(input)
  if (!check.ok) return { ok: false, status: 400, errors: check.errors }
  const f = check.value
  f.id = input.id || newId('rf')
  f.createdAt = now()
  f.updatedAt = f.createdAt
  f.revision = 1
  const existing = await first(env, 'SELECT id FROM findings WHERE id=?', f.id)
  if (existing) return { ok: false, status: 409, errors: [`finding ${f.id} already exists`] }
  const statements = [
    insertFindingStatement(env, f),
    ...evidenceStatements(env, f.id, f.evidence, f.createdAt),
    eventStatement(env, f.id, 'created', f.createdAt, actor, { source: f.system }),
  ]
  await env.FINDINGS_DB.batch(statements)
  return { ok: true, status: 201, finding: await getFinding(env, f.id) }
}

async function updateFinding(env, id, patch, actor = 'api') {
  const existing = await getFinding(env, id, true)
  if (!existing) return { ok: false, status: 404, errors: [`finding ${id} not found`] }
  const merged = { ...existing, ...patch, id: existing.id, revision: existing.revision + 1 }
  const check = validateFinding(merged)
  if (!check.ok) return { ok: false, status: 400, errors: check.errors }
  const f = check.value
  f.createdAt = existing.createdAt
  f.updatedAt = now()
  f.revision = existing.revision + 1
  f.deletedAt = existing.deletedAt ?? null
  const statements = [
    updateFindingStatement(env, f),
    env.FINDINGS_DB.prepare('DELETE FROM finding_evidence WHERE finding_id=?').bind(id),
    ...evidenceStatements(env, id, f.evidence, f.updatedAt),
    eventStatement(env, id, 'updated', f.updatedAt, actor, { fields: Object.keys(patch) }),
  ]
  await env.FINDINGS_DB.batch(statements)
  return { ok: true, status: 200, finding: await getFinding(env, id, true) }
}

async function deleteFinding(env, id, { hard = false, actor = 'api' } = {}) {
  const existing = await getFinding(env, id, true)
  if (!existing) return { ok: false, status: 404, errors: [`finding ${id} not found`] }
  const at = now()
  if (hard) {
    await env.FINDINGS_DB.batch([
      env.FINDINGS_DB.prepare('DELETE FROM finding_evidence WHERE finding_id=?').bind(id),
      env.FINDINGS_DB.prepare('DELETE FROM finding_events WHERE finding_id=?').bind(id),
      env.FINDINGS_DB.prepare('DELETE FROM findings WHERE id=?').bind(id),
    ])
    return { ok: true, status: 200, deleted: 'hard', id }
  }
  await env.FINDINGS_DB.batch([
    env.FINDINGS_DB.prepare('UPDATE findings SET deleted_at=?, updated_at=?, revision=revision+1 WHERE id=?').bind(at, at, id),
    eventStatement(env, id, 'deleted', at, actor, { hard: false }),
  ])
  return { ok: true, status: 200, deleted: 'soft', id, deletedAt: at }
}

function buildListQuery(url) {
  const where = []
  const params = []
  const includeDeleted = bool(url.searchParams.get('includeDeleted'))
  if (!includeDeleted) where.push('deleted_at IS NULL')
  const map = {
    system: 'system', domain: 'product_domain', action: 'recommendation_action',
    status: 'status', effort: 'effort', confidence: 'confidence',
  }
  for (const [param, column] of Object.entries(map)) {
    const value = url.searchParams.get(param)
    if (value) { where.push(`${column}=?`); params.push(value) }
  }
  const value = url.searchParams.get('value')
  if (value) { where.push(`value_categories LIKE ?`); params.push(`%"${value}"%`) }
  const q = url.searchParams.get('q')
  if (q) {
    where.push('(title LIKE ? OR rule LIKE ? OR why_it_matters LIKE ? OR example_difference LIKE ?)')
    params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`)
  }
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50)))
  const offset = Math.max(0, Number(url.searchParams.get('offset') || 0))
  return { where, params, limit, offset }
}

async function listFindings(env, url) {
  const { where, params, limit, offset } = buildListQuery(url)
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const rows = await all(env, `SELECT *, (SELECT COUNT(*) FROM finding_evidence e WHERE e.finding_id=findings.id) AS evidence_count FROM findings ${clause} ORDER BY created_at DESC LIMIT ? OFFSET ?`, ...params, limit, offset)
  const total = await first(env, `SELECT COUNT(*) AS n FROM findings ${clause}`, ...params)
  return {
    findings: rows.map((r) => ({ ...rowToFinding(r), evidenceCount: Number(r.evidence_count) })),
    count: Number(total?.n ?? rows.length), limit, offset,
  }
}

async function stats(env) {
  const rows = await all(env, 'SELECT product_domain, value_categories, recommendation_action, status, impact FROM findings WHERE deleted_at IS NULL')
  const count = (key) => rows.reduce((acc, row) => { acc[row[key]] = (acc[row[key]] || 0) + 1; return acc }, {})
  const values = {}
  for (const row of rows) for (const v of safeJson(row.value_categories, [])) values[v] = (values[v] || 0) + 1
  return {
    total: rows.length,
    byDomain: count('product_domain'),
    byValue: values,
    byAction: count('recommendation_action'),
    byStatus: count('status'),
    averageImpact: rows.length ? Math.round((rows.reduce((a, r) => a + Number(r.impact || 0), 0) / rows.length) * 100) / 100 : 0,
  }
}

async function importFindings(env, input, actor = 'import') {
  const findings = Array.isArray(input) ? input : Array.isArray(input?.findings) ? input.findings : null
  if (!findings) return { ok: false, status: 400, errors: ['expected an array or {findings:[...]}'] }
  const results = { inserted: 0, updated: 0, failed: [] }
  for (const item of findings) {
    const existing = item?.id ? await first(env, 'SELECT id FROM findings WHERE id=?', item.id) : null
    const result = existing ? await updateFinding(env, item.id, item, actor) : await createFinding(env, item, actor)
    if (!result.ok) results.failed.push({ id: item?.id ?? null, errors: result.errors })
    else if (existing) results.updated += 1
    else results.inserted += 1
  }
  return { ok: results.failed.length === 0, status: 200, ...results }
}

async function callTool(env, name, args, actor = 'mcp') {
  switch (name) {
    case 'add_finding': return createFinding(env, args, actor)
    case 'list_findings': {
      const url = new URL('https://local/api/findings')
      for (const k of ['domain', 'value', 'action', 'status', 'system', 'q', 'limit', 'offset']) if (args[k] !== undefined) url.searchParams.set(k, String(args[k]))
      return { ok: true, status: 200, ...(await listFindings(env, url)) }
    }
    case 'get_finding': {
      const finding = await getFinding(env, args.id)
      return finding ? { ok: true, status: 200, finding } : { ok: false, status: 404, errors: ['not found'] }
    }
    case 'update_finding': return updateFinding(env, args.id, args.patch ?? {}, actor)
    case 'delete_finding': return deleteFinding(env, args.id, { hard: args.hard === true, actor })
    case 'classify_finding': {
      const patch = {}
      if (args.productDomain !== undefined) patch.productDomain = args.productDomain
      if (args.valueCategories !== undefined) patch.valueCategories = args.valueCategories
      if (args.status !== undefined) patch.status = args.status
      return updateFinding(env, args.id, patch, actor)
    }
    case 'finding_stats': return { ok: true, status: 200, stats: await stats(env) }
    case 'import_findings': return importFindings(env, args.findings, actor)
    case 'list_domains': return { ok: true, status: 200, domains: PRODUCT_DOMAINS, values: VALUE_CATEGORIES, actions: ACTIONS, efforts: EFFORTS, confidences: CONFIDENCES, statuses: STATUSES, sourceTypes: SOURCE_TYPES }
    default: return { ok: false, status: 404, errors: [`unknown tool ${name}`] }
  }
}

async function handleMcp(request, env, hostAuthorized = false, pmApi = null, auth = null) {
  // auth === null: legacy shared FINDINGS_TOKEN (and Host x-host-token) path, unchanged.
  // auth.scopes: an OAuth access token verified by the authorization server; the
  // tools/list and tools/call surface is reduced to the scopes it carries.
  const scopes = auth?.scopes ?? null
  let body
  try { body = await request.json() } catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }, 400) }
  if (!body || body.jsonrpc !== '2.0' || typeof body.method !== 'string') return json({ jsonrpc: '2.0', id: body?.id ?? null, error: { code: -32600, message: 'invalid request' } }, 400)
  const { id, method, params } = body
  if (id === undefined) return new Response(null, { status: 202, headers: CORS })
  const ok = (result) => json({ jsonrpc: '2.0', id, result })
  const fail = (code, message) => json({ jsonrpc: '2.0', id, error: { code, message } })
  if (method === 'initialize') {
    return ok({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: env.MCP_SERVER_NAME || 'race-team-findings', version: '1.0.0' } })
  }
  if (method === 'ping') return ok({})
  if (method === 'tools/list') return ok({ tools: filterToolsForScopes(MCP_TOOLS, scopes) })
  if (method === 'tools/call') {
    const name = params?.name
    const args = params?.arguments || {}
    // An OAuth token may not call a write tool unless it carries mcp:write. The
    // refusal happens before any handler runs, so no write can occur even for a
    // write tool that lacks a host-token gate.
    if (scopes !== null && !scopeAllowsTool(name, scopes)) {
      const result = writeScopeRefusal(name, scopes)
      return json({
        jsonrpc: '2.0', id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ error: result.errors }, null, 2) }],
          structuredContent: result,
          isError: true,
        },
      })
    }
    const result = AGENT_TOOLS.some((tool) => tool.name === name)
      ? await handleAgentTool(env, name, args, { actor: 'mcp', hostAuthorized })
      : PLANNING_TOOLS.some((tool) => tool.name === name)
        ? await handlePlanningTool(env, name, args, { hostAuthorized })
        : ROLE_TOOLS.some((tool) => tool.name === name)
          ? await handleRoleTool(env, name, args, { hostAuthorized })
          : RUNBOOK_TOOLS.some((tool) => tool.name === name)
            ? await handleRunbookTool(env, name, args, { hostAuthorized })
            : MEMORY_TOOLS.some((tool) => tool.name === name)
              ? await handleMemoryTool(env, name, args, { hostAuthorized })
              : GOVERNANCE_TOOLS.some((tool) => tool.name === name)
                ? await handleGovernanceTool(env, name, args, { hostAuthorized })
                : BI_READ_TOOLS.some((tool) => tool.name === name)
                  ? await handleBiReadTool(env, name, args)
                  : APPROVAL_ROUTING_TOOLS.some((tool) => tool.name === name)
                    ? await handleApprovalRoutingTool(env, name, args, { hostAuthorized })
                    : PM_TOOLS.some((tool) => tool.name === name)
                      ? await handlePmTool({ env, pmApi, name, args })
                      : PROFILE_TOOLS.some((tool) => tool.name === name)
                        ? await handleProfileTool(env, name, args)
                        : PAYLOAD_TOOLS.some((tool) => tool.name === name)
                          ? await handlePayloadTool(env, name, args)
                          : REGISTRY_TOOLS.some((tool) => tool.name === name)
                            ? await handleRegistryTool(env, name, args)
                            : CONTAINER_INVOKE_TOOLS.some((tool) => tool.name === name)
                              ? await handleContainerInvokeTool(env, name, args, { hostAuthorized })
                              : APP_REGISTRY_TOOLS.some((tool) => tool.name === name)
                                ? await handleAppRegistryTool(env, name, args, { hostAuthorized })
                                : await callTool(env, name, args)
    // `errors` is the legacy array used by most tools; container_invoke returns a contract-shaped
    // `error` object instead, so surface that in the text content as well (structuredContent already has it).
    const text = JSON.stringify(result.ok ? result : { error: result.errors ?? result.error }, null, 2)
    return json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], structuredContent: result, isError: !result.ok } })
  }
  return fail(-32601, `method not found: ${method}`)
}

async function handleApi(request, env, url) {
  const path = url.pathname.replace(/\/+$/, '') || '/'
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
  if (path === '/health') return json({ ok: true, service: 'race-team-findings', time: now() })
  // Pre-determined deployment subdomains: `/` on admin.glaudegode.com / billing.glaudegode.com is
  // routed to the billing control plane below (admin/customer page), not the findings root JSON.
  const requestHost = (url.hostname || '').toLowerCase()
  const billingHostRoot = path === '/' && (requestHost === 'admin.glaudegode.com' || requestHost === 'billing.glaudegode.com')
  if (path === '/' && request.method === 'GET' && !billingHostRoot) {
    return json({ service: 'race-team-findings', schema: 'research_findings@1', endpoints: ['GET /api/approval-routing/policy', 'POST /api/approval-routing/policy', 'POST /api/approval-routing/resolve', 'GET/POST /api/approval-routing/plan-envelopes', 'GET /api/approval-routing/steps/by-request', 'POST /api/approval-routing/independent-decisions', 'POST /api/approval-routing/gate-results', 'POST /api/approval-routing/receipts', 'GET /api/approval-routing/readback', 'GET /api/findings', 'POST /api/findings', 'GET /api/findings/:id', 'PATCH /api/findings/:id', 'DELETE /api/findings/:id', 'POST /api/findings/:id/classify', 'GET /api/stats', 'GET /api/domains', 'POST /api/import', 'GET /api/agents', 'POST /api/agents', 'GET /api/agents/:id', 'POST /api/agents/:id/runs', 'GET /api/leaderboard', 'GET /api/messages', 'POST /api/messages', 'GET /api/agents/:id/history', 'GET /api/agents/:id/peers', 'GET /api/planning/assignments', 'POST /api/planning/assignments', 'POST /api/planning/assignments/:id/claim', 'POST /api/planning/assignments/:id/complete', 'GET /api/planning/artifacts', 'POST /api/planning/artifacts', 'GET /api/roles', 'POST /api/roles', 'GET /api/roles/:id', 'POST /api/roles/:id/components', 'DELETE /api/roles/:id/components/:componentId', 'GET /api/runbooks', 'POST /api/runbooks', 'GET /api/runbooks/:id', 'PATCH /api/runbooks/:id', 'GET /api/runbooks/:id/events', 'GET /api/memory/settings', 'PUT /api/memory/settings', 'GET /api/memory/health', 'POST /api/memory/health', 'GET /admin', 'GET /billing', 'GET /admin/api/config', 'POST /admin/api/config', 'GET /admin/api/config/audit', 'GET/POST /admin/api/orgs', 'GET/POST /admin/api/seats', 'GET/POST /admin/api/request-classes', 'GET/POST /admin/api/keys', 'POST /admin/api/keys/:keyId/revoke', 'GET /admin/api/ledger', 'GET /admin/api/ledger/:requestId', 'GET /admin/api/ledger/export.csv', 'GET /admin/api/ledger/export.json', 'POST /admin/api/ledger/:requestId/reconcile', 'GET /admin/api/routing', 'GET /admin/api/audit', 'GET/POST /admin/api/credential-references', 'GET/POST /admin/api/egress-dispositions', 'POST /v1/requests', 'GET /v1/requests', 'GET /v1/requests/:requestId', 'POST /v1/requests/:requestId/call-plan', 'POST /v1/requests/:requestId/calls', 'POST /v1/requests/:requestId/accept', 'POST /v1/requests/:requestId/reject', 'POST /v1/requests/:requestId/close', 'POST /v1/requests/:requestId/class-change', 'GET /v1/usage', 'GET /v1/usage/export.csv', 'GET /v1/usage/export.json', 'POST /mcp'] })
  }
  if (path === '/mcp') {
    if (request.method !== 'POST') return json({ error: 'MCP uses POST JSON-RPC (streamable HTTP)' }, 405)
    if (!tokenOk(request, env)) return unauthorized()
    return handleMcp(request, env, hostTokenOk(request, env), pmApi)
  }
  const watchdogPaths = ['/watch_dog', '/watch_dog/project', '/check_status', '/health_check', '/request_log', '/turn_on', '/turn_off', '/set_mode_enforcement', '/set_mode_monitor', '/set_strictness_strict', '/set_strictness_moderate']
  if (watchdogPaths.includes(path)) {
    if (!tokenOk(request, env)) return unauthorized()
    // Read posture can be bearer-only; changing the watchdog mode or strictness is a Host operation.
    if (request.method !== 'GET' && !hostTokenOk(request, env)) return unauthorized()
    const watchdogResponse = await handleWatchdogApi(request, env, url)
    return watchdogResponse ? json(watchdogResponse.body, watchdogResponse.status) : json({ error: 'not found' }, 404)
  }
  // Billing control plane (migration 0052): separate auth boundaries mounted BEFORE the
  // /api/* FINDINGS_TOKEN guard. `/admin` and `/admin/api/*` require ADMIN_TOKEN (never
  // FINDINGS_TOKEN, HOST_TOKEN or a tenant key); `/billing` and `/v1/*` authenticate ONLY
  // issued per-org/env API keys. Existing `/api/*` routes are unchanged.
  // Billing control plane pages/APIs, plus the pre-determined deployment subdomains:
  // admin.glaudegode.com/ -> admin page, billing.glaudegode.com/ -> customer page (same HTML as
  // /admin and /billing). /admin, /billing, /admin/api/* and /v1/* work on every host.
  if (billingHostRoot || path === '/admin' || path.startsWith('/admin/') || path === '/billing' || path.startsWith('/v1/')) {
    return billingApi(request, env, url)
  }
  // Relay propose API (migration 0054): its own credential, its own capability, mounted
  // BEFORE the /api/* FINDINGS_TOKEN guard — the same boundary the billing plane uses.
  // A relay token can append a proposal and read proposals back; it cannot see the board.
  if (path.startsWith('/api/relay/')) return relayApi(request, env)
  if (!path.startsWith('/api/')) return json({ error: 'not found' }, 404)
  if (!tokenOk(request, env)) return unauthorized()
  if (path.startsWith('/api/bi/read/')) return biReadApi(request, { ...env, DB: env.FINDINGS_DB }, url)
  if (path.startsWith('/api/bi/')) return biApi(request, { ...env, DB: env.FINDINGS_DB })
  if (path.startsWith('/api/pm/')) return pmApi(request, { ...env, DB: env.FINDINGS_DB })
  // AI OS app registry (migration 0050): `/api/apps/*`; reads are bearer-gated by the guard
  // above, writes additionally require `x-host-token` inside app-registry itself.
  if (path === '/api/apps' || path.startsWith('/api/apps/')) return appRegistryApi(request, env)
  if (path.startsWith('/api/board/')) return boardApi(request, { ...env, DB: env.FINDINGS_DB })
  if (path.startsWith('/api/approval-routing/')) return approvalRoutingApi(request, { ...env, DB: env.FINDINGS_DB })
  if (path.startsWith('/api/profile/')) return profileApi(request, { ...env, DB: env.FINDINGS_DB })
  if (path.startsWith('/api/payload')) return payloadApi(request, { ...env, DB: env.FINDINGS_DB })
  if (path.startsWith('/api/registry')) return registryApi(request, { ...env, DB: env.FINDINGS_DB })

  const actor = actorOf(request)
  const agentResponse = await handleAgentApi(request, env, url, { hostAuthorized: hostTokenOk(request, env) })
  if (agentResponse) return json(agentResponse.body, agentResponse.status)
  const planningResponse = await handlePlanningApi(request, env, url, { hostAuthorized: hostTokenOk(request, env) })
  if (planningResponse) return json(planningResponse.body, planningResponse.status)
  const roleResponse = await handleRoleApi(request, env, url, { hostAuthorized: hostTokenOk(request, env) })
  if (roleResponse) return json(roleResponse.body, roleResponse.status)
  const memoryResponse = await handleMemoryApi(request, env, url, { hostAuthorized: hostTokenOk(request, env) })
  if (memoryResponse) return json(memoryResponse.body, memoryResponse.status)
  const runbookResponse = await handleRunbookApi(request, env, url, { hostAuthorized: hostTokenOk(request, env) })
  if (runbookResponse) return json(runbookResponse.body, runbookResponse.status)
  if (path === '/api/domains' && request.method === 'GET') {
    return json({ domains: PRODUCT_DOMAINS, values: VALUE_CATEGORIES, actions: ACTIONS, efforts: EFFORTS, confidences: CONFIDENCES, statuses: STATUSES, sourceTypes: SOURCE_TYPES })
  }
  if (path === '/api/stats' && request.method === 'GET') return json(await stats(env))
  if (path === '/api/import' && request.method === 'POST') {
    const body = await request.json()
    const result = await importFindings(env, body, actor)
    return json(result, result.status)
  }
  if (path === '/api/findings' && request.method === 'GET') return json(await listFindings(env, url))
  if (path === '/api/findings' && request.method === 'POST') {
    const result = await createFinding(env, await request.json(), actor)
    return json(result.ok ? result.finding : { errors: result.errors }, result.status)
  }
  const match = path.match(/^\/api\/findings\/([^/]+)(\/classify)?$/)
  if (match) {
    const id = decodeURIComponent(match[1])
    const classify = Boolean(match[2])
    if (request.method === 'GET' && !classify) {
      const finding = await getFinding(env, id, bool(url.searchParams.get('includeDeleted')))
      return finding ? json(finding) : json({ error: 'not found' }, 404)
    }
    if (request.method === 'PATCH' && !classify) {
      const result = await updateFinding(env, id, await request.json(), actor)
      return json(result.ok ? result.finding : { errors: result.errors }, result.status)
    }
    if (request.method === 'POST' && classify) {
      const body = await request.json()
      const patch = {}
      if (body.productDomain !== undefined) patch.productDomain = body.productDomain
      if (body.valueCategories !== undefined) patch.valueCategories = body.valueCategories
      if (body.status !== undefined) patch.status = body.status
      const result = await updateFinding(env, id, patch, actor)
      return json(result.ok ? result.finding : { errors: result.errors }, result.status)
    }
    if (request.method === 'DELETE' && !classify) {
      const result = await deleteFinding(env, id, { hard: bool(url.searchParams.get('hard')), actor })
      return json(result.ok ? result : { errors: result.errors }, result.status)
    }
  }
  return json({ error: 'not found' }, 404)
}

// ---------------------------------------------------------------------------
// OAuth protected resource (MCP authorization, split-worker shape)
//
// /mcp accepts either:
//   - the legacy shared bearer (FINDINGS_TOKEN), optionally with x-host-token
//     for Host-only writes — handled by handleApi exactly as before; or
//   - an OAuth access token issued by the race-team-mcp-auth Worker
//     (env.AUTH_SERVER service binding), verified on Cloudflare's network and
//     narrowed to its scopes (mcp:read => read tools only; mcp:write required
//     for every write tool).
// Unauthenticated /mcp and the RFC 9728 protected-resource metadata are served
// by OAuthResourceServer, which emits 401 + WWW-Authenticate.
// ---------------------------------------------------------------------------
const OAUTH_PRM_PATH = '/.well-known/oauth-protected-resource'
const oauthResourceServers = new Map()

function oauthResourceServerFor(env, url) {
  // The canonical resource is the URL clients connect to. Production sets
  // MCP_SERVER_URL; the request origin fallback keeps local/in-process tests
  // (which have no worker env vars) on the same origin they call.
  const resource = env.MCP_SERVER_URL || new URL('/mcp', url.origin).toString()
  const authorizationServer = env.AUTH_SERVER_URL || 'https://race-team-mcp-auth.glaudegode.workers.dev'
  const key = `${resource}|${authorizationServer}`
  let server = oauthResourceServers.get(key)
  if (!server) {
    server = new OAuthResourceServer({
      resourceMetadata: {
        resource,
        authorization_servers: [authorizationServer],
        resource_name: 'Race Team findings MCP',
      },
      requiredScopes: [READ_SCOPE],
      validateToken: (env) => async (resource, token) => {
        // Fail closed: without the service binding no OAuth token validates.
        if (!env.AUTH_SERVER || typeof env.AUTH_SERVER.validateToken !== 'function') return null
        return env.AUTH_SERVER.validateToken(resource, token)
      },
      handler: {
        fetch(request, env, ctx) {
          if (!hasReadScope(ctx.auth.scope)) return insufficientScope(ctx.auth, [READ_SCOPE])
          // OAuth tokens never get hostAuthorized via x-host-token: Host-only
          // tools still require the Host MCP path. Scope filtering is enforced
          // in handleMcp for every OAuth token.
          return handleMcp(request, env, false, pmApi, {
            scopes: ctx.auth.scope,
            clientId: ctx.auth.clientId ?? null,
            userId: ctx.auth.userId ?? null,
          })
        },
      },
    })
    oauthResourceServers.set(key, server)
  }
  return server
}

export default {
  async fetch(request, env, ctx) {
    let url = new URL(request.url)
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
    try {
      // Compatibility alias: clients that probe the bare RFC 9728 well-known
      // path get the resource's metadata document instead of a 404. The
      // canonical document (and the URL the 401 challenge names) is the
      // path-inserted /.../oauth-protected-resource/mcp.
      const barePrm = url.pathname === OAUTH_PRM_PATH || url.pathname === `${OAUTH_PRM_PATH}/`
      if (barePrm) {
        url = new URL(request.url)
        url.pathname = `${OAUTH_PRM_PATH}/mcp`
        request = new Request(url.toString(), request)
      }
      const oauthPath = barePrm
        || url.pathname.startsWith(`${OAUTH_PRM_PATH}/`)
        || (url.pathname === '/mcp' && request.method === 'POST' && !tokenOk(request, env))
      const response = oauthPath
        ? await oauthResourceServerFor(env, url).fetch(request, env, ctx)
        : await handleApi(request, env, url)
      for (const [k, v] of Object.entries(CORS)) response.headers.set(k, v)
      return response
    } catch (error) {
      return json({ error: 'internal_error', message: String(error?.message ?? error) }, 500)
    }
  },
}
