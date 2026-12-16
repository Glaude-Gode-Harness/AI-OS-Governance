// Persistent agent identities, versioned performance, validated-outcome ranking,
// and a bounded company message board. Performance is recorded by the Host only.

import { now, newId } from './lib.mjs'

const FAIRNESS_CLASSES = ['clean', 'exhibition', 'unfair', 'contaminated', 'unknown']
const RUN_CLASSES = ['clean', 'exhibition', 'unfair', 'unknown']
const OUTCOMES = ['completed', 'failed', 'cancelled', 'blocked', 'unknown']
const GATE_RESULTS = ['pass', 'conditional', 'fail', 'none']
const SCOPES = ['public', 'role', 'panel', 'private']

async function all(env, sql, ...params) {
  const { results } = await env.FINDINGS_DB.prepare(sql).bind(...params).all()
  return results ?? []
}
async function first(env, sql, ...params) {
  return (await all(env, sql, ...params))[0] ?? null
}
function num(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}
function round(n) {
  return Math.round(n * 10000) / 10000
}
function validId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._:/-]{1,80}$/.test(value)
}
function rankable(run) {
  return run.fairness_class === 'clean' && run.run_class === 'clean'
}

function profileFrom(agent, runs = [], { basis = 'rankable' } = {}) {
  const clean = runs.filter(rankable)
  const used = basis === 'all' ? runs : clean
  const validated = clean.filter((run) => Number(run.validated_outcome) === 1)
  const n = used.length
  const sum = (rows, fn) => rows.reduce((acc, row) => acc + (fn(row) ?? 0), 0)
  const firstTokenRows = used.filter((run) => run.first_token_ms !== null && run.first_token_ms !== undefined)
  const qualityRows = used.filter((run) => run.quality_score !== null && run.quality_score !== undefined)
  const gateRows = clean.filter((run) => run.gate_result && run.gate_result !== 'none')
  const failures = clean.filter((run) => run.outcome === 'failed' || run.failure_class)
  const failureDistribution = {}
  for (const run of failures) {
    const key = run.failure_class || 'unclassified'
    failureDistribution[key] = (failureDistribution[key] || 0) + 1
  }
  const topDefectClasses = Object.entries(failureDistribution).sort((a, b) => b[1] - a[1]).slice(0, 5)
  const validatedCost = sum(validated, (run) => num(run.cost_usd))
  return {
    identity: {
      id: agent.id,
      roleId: agent.role_id,
      roleVersion: agent.role_version,
      name: agent.name,
      model: agent.model,
      preset: agent.preset,
      status: agent.status,
      lineage: agent.lineage,
      seat: agent.seat,
      createdAt: agent.created_at,
      lastRunAt: agent.last_run_at,
    },
    basis,
    legacy: {
      sessions: used.length,
      laps: used.length,
      validatedOutcomes: validated.length,
      completed: used.filter((run) => run.outcome === 'completed').length,
      failed: used.filter((run) => run.outcome === 'failed').length,
      projects: new Set(used.map((run) => run.project_id).filter(Boolean)).size,
      cleanRuns: clean.length,
      excludedRuns: runs.length - clean.length,
    },
    // Raw averages are PROFILE DATA, never ranking data.
    averages: {
      costUsd: n ? round(sum(used, (run) => num(run.cost_usd)) / n) : 0,
      firstTokenMs: firstTokenRows.length ? Math.round(sum(firstTokenRows, (run) => num(run.first_token_ms)) / firstTokenRows.length) : null,
      reasoningMs: n ? Math.round(sum(used, (run) => num(run.reasoning_ms)) / n) : null,
      toolCalls: n ? round(sum(used, (run) => num(run.tool_calls)) / n) : null,
      toolMs: n ? Math.round(sum(used, (run) => num(run.tool_ms)) / n) : null,
      revisions: n ? round(sum(used, (run) => num(run.revisions)) / n) : 0,
      inputTokens: n ? Math.round(sum(used, (run) => num(run.input_tokens)) / n) : null,
      outputTokens: n ? Math.round(sum(used, (run) => num(run.output_tokens)) / n) : null,
      cacheReadTokens: n ? Math.round(sum(used, (run) => num(run.cache_read_tokens)) / n) : null,
    },
    // The only ranking signal: cost per validated outcome, pinned to clean runs.
    ranking: {
      costPerValidatedOutcome: validated.length ? round(validatedCost / validated.length) : null,
      validatedSample: validated.length,
      eligible: validated.length >= 3,
    },
    rates: {
      completion: n ? round(used.filter((run) => run.outcome === 'completed').length / n) : 0,
      gatePass: gateRows.length ? round(gateRows.filter((run) => run.gate_result === 'pass').length / gateRows.length) : null,
      quality: qualityRows.length ? round(sum(qualityRows, (run) => num(run.quality_score)) / qualityRows.length) : null,
    },
    failureDistribution,
    topDefectClasses,
    drilldown: { agentId: agent.id, roleId: agent.role_id, roleVersion: agent.role_version },
  }
}

export async function registerAgent(env, input = {}, actor = 'host') {
  if (!validId(input.id ?? '')) return { ok: false, status: 400, errors: ['id is required and must be a stable agent id'] }
  if (!validId(input.roleId ?? '')) return { ok: false, status: 400, errors: ['roleId is required'] }
  if (!validId(input.roleVersion ?? '')) return { ok: false, status: 400, errors: ['roleVersion is required (e.g. 2026-12)'] }
  if (typeof input.name !== 'string' || !input.name.trim()) return { ok: false, status: 400, errors: ['name is required'] }
  const existing = await first(env, 'SELECT id FROM agents WHERE id=?', input.id)
  if (existing) return { ok: false, status: 409, errors: [`agent ${input.id} already exists`] }
  const at = now()
  await env.FINDINGS_DB.prepare(`INSERT INTO agents (id, role_id, role_version, lineage, seat, name, model, preset, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(input.id, input.roleId, input.roleVersion, input.lineage ?? null, input.seat ?? null, input.name.trim(), input.model ?? null, input.preset ?? null, input.status ?? 'active', at, at).run()
  return { ok: true, status: 201, profile: await getAgentProfile(env, input.id) }
}

export async function getAgentProfile(env, id) {
  const agent = await first(env, 'SELECT * FROM agents WHERE id=?', id)
  if (!agent) return null
  const runs = await all(env, 'SELECT * FROM agent_runs WHERE agent_id=? ORDER BY started_at DESC LIMIT 1000', id)
  return profileFrom(agent, runs)
}

export async function listAgents(env, { role, status, version } = {}) {
  const where = []; const params = []
  if (role) { where.push('role_id=?'); params.push(role) }
  if (status) { where.push('status=?'); params.push(status) }
  if (version) { where.push('role_version=?'); params.push(version) }
  const rows = await all(env, `SELECT * FROM agents ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY name`, ...params)
  return rows.map((a) => profileFrom(a, []))
}

export async function recordAgentRun(env, input = {}, actor = 'host') {
  if (!validId(input.agentId ?? '')) return { ok: false, status: 400, errors: ['agentId is required'] }
  const agent = await first(env, 'SELECT * FROM agents WHERE id=?', input.agentId)
  if (!agent) return { ok: false, status: 404, errors: [`agent ${input.agentId} not found`] }
  if (!validId(input.id ?? '') && !validId(input.runId ?? '')) return { ok: false, status: 400, errors: ['id/runId is required'] }
  if (!OUTCOMES.includes(input.outcome ?? 'unknown')) return { ok: false, status: 400, errors: ['outcome invalid'] }
  if (!GATE_RESULTS.includes(input.gateResult ?? 'none')) return { ok: false, status: 400, errors: ['gateResult invalid'] }
  const roleVersion = input.roleVersion ?? agent.role_version
  if (roleVersion !== agent.role_version) return { ok: false, status: 409, errors: [`roleVersion ${roleVersion} does not match identity version ${agent.role_version}; create a new identity`] }
  const fairnessClass = input.fairnessClass ?? 'unknown'
  const runClass = input.runClass ?? 'unknown'
  if (!FAIRNESS_CLASSES.includes(fairnessClass)) return { ok: false, status: 400, errors: ['fairnessClass invalid'] }
  if (!RUN_CLASSES.includes(runClass)) return { ok: false, status: 400, errors: ['runClass invalid'] }
  const validatedOutcome = input.validatedOutcome === true || input.validatedOutcome === 1 ? 1 : 0
  const at = now()
  const id = input.id ?? input.runId
  const firstToken = input.firstTokenMs === null || input.firstTokenMs === undefined ? null : Math.max(0, Math.round(num(input.firstTokenMs)))
  const quality = input.qualityScore === null || input.qualityScore === undefined ? null : Math.min(1, Math.max(0, num(input.qualityScore)))
  const run = {
    id, agentId: agent.id, roleId: input.roleId ?? agent.role_id, roleVersion,
    projectId: input.projectId ?? null, lapId: input.lapId ?? null, sessionId: input.sessionId ?? null,
    startedAt: input.startedAt ?? at, endedAt: input.endedAt ?? at, costUsd: num(input.costUsd),
    firstTokenMs: firstToken, reasoningMs: Math.round(num(input.reasoningMs)),
    toolCalls: Math.round(num(input.toolCalls)), toolMs: Math.round(num(input.toolMs)),
    inputTokens: Math.round(num(input.inputTokens)), outputTokens: Math.round(num(input.outputTokens)),
    cacheReadTokens: Math.round(num(input.cacheReadTokens)), revisions: Math.round(num(input.revisions)),
    outcome: input.outcome ?? 'unknown', gateResult: input.gateResult ?? 'none', qualityScore: quality,
    fairnessClass, runClass, failureClass: input.failureClass ?? null, validatedOutcome,
    recordedBy: actor, recordedAt: at, evidence: JSON.stringify(input.evidence ?? {}),
  }
  if (await first(env, 'SELECT id FROM agent_runs WHERE id=?', id)) return { ok: false, status: 409, errors: [`run ${id} already recorded`] }
  const clean = fairnessClass === 'clean' && runClass === 'clean'
  const statements = [
    env.FINDINGS_DB.prepare(`INSERT INTO agent_runs (id, agent_id, role_id, role_version, project_id, lap_id, session_id, started_at, ended_at, cost_usd, first_token_ms, reasoning_ms, tool_calls, tool_ms, input_tokens, output_tokens, cache_read_tokens, revisions, outcome, gate_result, quality_score, fairness_class, run_class, failure_class, validated_outcome, recorded_by, recorded_at, evidence) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(run.id, run.agentId, run.roleId, run.roleVersion, run.projectId, run.lapId, run.sessionId, run.startedAt, run.endedAt, run.costUsd, run.firstTokenMs, run.reasoningMs, run.toolCalls, run.toolMs, run.inputTokens, run.outputTokens, run.cacheReadTokens, run.revisions, run.outcome, run.gateResult, run.qualityScore, run.fairnessClass, run.runClass, run.failureClass, run.validatedOutcome, run.recordedBy, run.recordedAt, run.evidence),
    env.FINDINGS_DB.prepare(`UPDATE agents SET
      total_runs=total_runs+1,
      completed_runs=completed_runs + (CASE WHEN ?='completed' THEN 1 ELSE 0 END),
      failed_runs=failed_runs + (CASE WHEN ?='failed' THEN 1 ELSE 0 END),
      gate_passes=gate_passes + (CASE WHEN ?='pass' THEN 1 ELSE 0 END),
      revisions=revisions+?,
      total_cost_usd=total_cost_usd+?,
      total_tool_calls=total_tool_calls+?,
      total_tool_ms=total_tool_ms+?,
      total_reasoning_ms=total_reasoning_ms+?,
      first_token_samples=first_token_samples + (CASE WHEN ? IS NULL THEN 0 ELSE 1 END),
      first_token_sum_ms=first_token_sum_ms+COALESCE(?,0),
      total_input_tokens=total_input_tokens+?,
      total_output_tokens=total_output_tokens+?,
      total_cache_read_tokens=total_cache_read_tokens+?,
      quality_sum=quality_sum+COALESCE(?,0),
      quality_samples=quality_samples + (CASE WHEN ? IS NULL THEN 0 ELSE 1 END),
      validated_runs=validated_runs + (CASE WHEN ?=1 AND ?='clean' AND ?='clean' THEN 1 ELSE 0 END),
      validated_cost_usd=validated_cost_usd + (CASE WHEN ?=1 AND ?='clean' AND ?='clean' THEN ? ELSE 0 END),
      last_run_at=?, updated_at=? WHERE id=?`)
      .bind(run.outcome, run.outcome, run.gateResult, run.revisions, run.costUsd, run.toolCalls, run.toolMs, run.reasoningMs, run.firstTokenMs, run.firstTokenMs, run.inputTokens, run.outputTokens, run.cacheReadTokens, run.qualityScore, run.qualityScore, run.validatedOutcome, run.fairnessClass, run.runClass, run.validatedOutcome, run.fairnessClass, run.runClass, run.costUsd, run.endedAt, at, run.agentId),
  ]
  await env.FINDINGS_DB.batch(statements)
  return { ok: true, status: 201, run, profile: await getAgentProfile(env, run.agentId) }
}

export async function profileHistory(env, agentId, { windowDays = 30, limit = 20 } = {}) {
  const days = Math.min(365, Math.max(1, Number(windowDays) || 30))
  const cutoff = new Date(Date.now() - days * 86400000).toISOString()
  const rows = await all(env, 'SELECT * FROM agent_runs WHERE agent_id=? AND started_at>=? ORDER BY started_at DESC LIMIT ?', agentId, cutoff, Math.min(100, Math.max(1, Number(limit) || 20)))
  return rows.map((run) => ({
    id: run.id, roleVersion: run.role_version, projectId: run.project_id, lapId: run.lap_id,
    startedAt: run.started_at, endedAt: run.ended_at, costUsd: run.cost_usd,
    firstTokenMs: run.first_token_ms, reasoningMs: run.reasoning_ms, toolCalls: run.tool_calls,
    revisions: run.revisions, outcome: run.outcome, gateResult: run.gate_result,
    fairnessClass: run.fairness_class, runClass: run.run_class, failureClass: run.failure_class,
    validatedOutcome: Boolean(run.validated_outcome),
  }))
}

export async function profilePeers(env, roleId, { roleVersion, limit = 20 } = {}) {
  const agents = await all(env, `SELECT * FROM agents WHERE role_id=?${roleVersion ? ' AND role_version=?' : ''} AND status='active'`, roleId, ...(roleVersion ? [roleVersion] : []))
  const profiles = []
  for (const agent of agents.slice(0, Math.min(50, Math.max(1, Number(limit) || 20)))) {
    const runs = await all(env, 'SELECT * FROM agent_runs WHERE agent_id=? AND role_version=? ORDER BY started_at DESC LIMIT 1000', agent.id, agent.role_version)
    profiles.push(profileFrom(agent, runs))
  }
  // Aggregates only: never another lane's in-flight content or raw posts.
  return profiles
}

export async function listAgentRuns(env, agentId, { limit = 50 } = {}) {
  return all(env, 'SELECT * FROM agent_runs WHERE agent_id=? ORDER BY started_at DESC LIMIT ?', agentId, Math.min(200, Math.max(1, Number(limit) || 50)))
}

export async function leaderboard(env, { roleVersion, minSample = 3, role } = {}) {
  if (!roleVersion) return { metric: 'costPerValidatedOutcome', error: 'roleVersion is required; aggregates across versions are not comparable', rows: [] }
  const min = Math.max(1, Number(minSample) || 3)
  const where = ['status=?', 'role_version=?']; const params = ['active', roleVersion]
  if (role) { where.push('role_id=?'); params.push(role) }
  const agents = await all(env, `SELECT * FROM agents WHERE ${where.join(' AND ')}`, ...params)
  const rows = []
  for (const agent of agents) {
    const runs = await all(env, 'SELECT * FROM agent_runs WHERE agent_id=? AND role_version=? LIMIT 1000', agent.id, agent.role_version)
    const p = profileFrom(agent, runs)
    rows.push({ ...p, eligible: p.ranking.validatedSample >= min && p.ranking.costPerValidatedOutcome !== null })
  }
  rows.sort((a, b) => {
    if (!a.eligible && !b.eligible) return 0
    if (!a.eligible) return 1
    if (!b.eligible) return -1
    return a.ranking.costPerValidatedOutcome - b.ranking.costPerValidatedOutcome
  })
  return {
    metric: 'costPerValidatedOutcome', lowerBetter: true, roleVersion, minSample: min,
    excluded: 'unfair, contaminated, exhibition and unknown-fairness runs are never ranked',
    rows: rows.map((row, index) => ({ rank: row.eligible ? index + 1 : null, ...row })),
  }
}

export async function postMessage(env, input = {}) {
  const body = typeof input.body === 'string' ? input.body.trim() : ''
  if (!body || body.length > 5000) return { ok: false, status: 400, errors: ['body required (≤5000 chars)'] }
  if (input.containsTaskContent === true) return { ok: false, status: 400, errors: ['task-specific content is not allowed on the company board'] }
  if (env.MESSAGE_BOARD_LOCKDOWN === '1' && !['announcements', 'private'].includes(input.channel ?? '')) {
    return { ok: false, status: 423, errors: ['message board is locked during the experiment window; use announcements/private'] }
  }
  const scope = input.scope ?? 'role'
  if (!SCOPES.includes(scope)) return { ok: false, status: 400, errors: ['scope invalid'] }
  if ((scope === 'panel' || scope === 'private') && !input.panelId && !input.laneId) return { ok: false, status: 400, errors: ['panel/lane scoped posts need panelId or laneId'] }
  const channel = typeof input.channel === 'string' && input.channel ? input.channel : 'general'
  const authorName = typeof input.authorName === 'string' && input.authorName ? input.authorName : 'Anonymous'
  const authorId = input.authorAgentId ?? null
  if (authorId) {
    const agent = await first(env, 'SELECT id FROM agents WHERE id=? AND status=?', authorId, 'active')
    if (!agent) return { ok: false, status: 400, errors: ['authorAgentId is not a registered active agent'] }
  }
  if (input.parentId) {
    const parent = await first(env, 'SELECT id, panel_id, lane_id, experiment_id, scope FROM messages WHERE id=? AND deleted_at IS NULL', input.parentId)
    if (!parent) return { ok: false, status: 400, errors: ['parentId not found'] }
    if (scope === 'panel' && parent.panel_id && parent.panel_id !== input.panelId) return { ok: false, status: 403, errors: ['cross-panel reply refused'] }
  }
  const id = newId('msg'); const at = now()
  await env.FINDINGS_DB.prepare('INSERT INTO messages (id, channel, scope, panel_id, lane_id, experiment_id, contains_task_content, author_agent_id, author_name, body, parent_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(id, channel, scope, input.panelId ?? null, input.laneId ?? null, input.experimentId ?? null, 0, authorId, authorName, body, input.parentId ?? null, at).run()
  return { ok: true, status: 201, message: { id, channel, scope, panelId: input.panelId ?? null, laneId: input.laneId ?? null, authorAgentId: authorId, authorName, body, parentId: input.parentId ?? null, createdAt: at, untrusted: true } }
}

export async function listMessages(env, { channel = 'general', scope, panelId, laneId, limit = 50, offset = 0, includeDeleted = false } = {}) {
  const lim = Math.min(200, Math.max(1, Number(limit) || 50)); const off = Math.max(0, Number(offset) || 0)
  const where = ['channel=?']; const params = [channel]
  if (!includeDeleted) where.push('deleted_at IS NULL')
  if (scope) { where.push('scope=?'); params.push(scope) }
  if (panelId) { where.push('panel_id=?'); params.push(panelId) }
  if (laneId) { where.push('lane_id=?'); params.push(laneId) }
  // Default: public/role channels only. Panel/lane/private content appears only with
  // an explicit exact scope selector; there is no cross-lane feed.
  if (!panelId && !laneId && !scope) where.push("scope IN ('public','role')")
  const rows = await all(env, `SELECT * FROM messages WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ? OFFSET ?`, ...params, lim, off)
  return { channel, scope: scope ?? 'public+role', messages: rows.map((m) => ({ id: m.id, channel: m.channel, scope: m.scope, panelId: m.panel_id, laneId: m.lane_id, authorAgentId: m.author_agent_id, authorName: m.author_name, body: m.body, parentId: m.parent_id, createdAt: m.created_at, deletedAt: m.deleted_at, untrusted: true })), limit: lim, offset: off }
}

export async function deleteMessage(env, id) {
  const row = await first(env, 'SELECT id FROM messages WHERE id=? AND deleted_at IS NULL', id)
  if (!row) return { ok: false, status: 404, errors: ['message not found'] }
  await env.FINDINGS_DB.prepare('UPDATE messages SET deleted_at=? WHERE id=?').bind(now(), id).run()
  return { ok: true, status: 200, id }
}

const PROFILE_TOOLS = [
  { name: 'profile_get', description: 'Read a persistent identity summary: role, role version, sessions, cost per validated outcome, raw averages, failure distribution, top defect classes. Raw averages are profile data, not ranking data.', inputSchema: { type: 'object', properties: { agentId: { type: 'string' }, roleId: { type: 'string' }, roleVersion: { type: 'string' } } } },
  { name: 'profile_history', description: 'Read recent runs for one identity; bounded and scoped to that identity.', inputSchema: { type: 'object', required: ['agentId'], properties: { agentId: { type: 'string' }, windowDays: { type: 'integer' }, limit: { type: 'integer' } } } },
  { name: 'profile_peers', description: 'Compare identities in the same role and role version. Aggregates only; never in-flight lane content.', inputSchema: { type: 'object', required: ['roleId', 'roleVersion'], properties: { roleId: { type: 'string' }, roleVersion: { type: 'string' } } } },
  { name: 'validated_leaderboard', description: 'Rank exclusively by cost per validated outcome, clean runs only, same role version, minimum validated sample. Unfair/exhibition/contaminated runs are excluded.', inputSchema: { type: 'object', required: ['roleVersion'], properties: { roleVersion: { type: 'string' }, minSample: { type: 'integer' }, role: { type: 'string' } } } },
  { name: 'register_agent', description: 'Host-only: register a versioned persistent identity (role, roleVersion, lineage, seat).', inputSchema: { type: 'object', required: ['id', 'roleId', 'roleVersion', 'name'], properties: { id: { type: 'string' }, roleId: { type: 'string' }, roleVersion: { type: 'string' }, name: { type: 'string' }, model: { type: 'string' }, preset: { type: 'string' }, lineage: { type: 'string' }, seat: { type: 'string' } } } },
  { name: 'record_agent_run', description: 'Host-only: append one run event with fairness/version/failure class and validated outcome; aggregates are projections.', inputSchema: { type: 'object', required: ['agentId', 'id', 'startedAt', 'endedAt', 'fairnessClass', 'runClass'], properties: { agentId: { type: 'string' }, id: { type: 'string' }, roleVersion: { type: 'string' }, projectId: { type: 'string' }, lapId: { type: 'string' }, sessionId: { type: 'string' }, startedAt: { type: 'string' }, endedAt: { type: 'string' }, costUsd: { type: 'number' }, firstTokenMs: { type: 'number' }, reasoningMs: { type: 'number' }, toolCalls: { type: 'integer' }, toolMs: { type: 'number' }, inputTokens: { type: 'integer' }, outputTokens: { type: 'integer' }, cacheReadTokens: { type: 'integer' }, revisions: { type: 'integer' }, outcome: { type: 'string' }, gateResult: { type: 'string' }, qualityScore: { type: 'number' }, fairnessClass: { type: 'string' }, runClass: { type: 'string' }, failureClass: { type: 'string' }, validatedOutcome: { type: 'boolean' }, evidence: { type: 'object' } } } },
  { name: 'post_company_message', description: 'Post to the company board. No task-specific content, no cross-lane visibility, experiment lockdown enforced.', inputSchema: { type: 'object', required: ['body'], properties: { body: { type: 'string' }, channel: { type: 'string' }, scope: { type: 'string' }, panelId: { type: 'string' }, laneId: { type: 'string' }, experimentId: { type: 'string' }, authorAgentId: { type: 'string' }, authorName: { type: 'string' }, parentId: { type: 'string' } } } },
  { name: 'list_company_messages', description: 'Read public/role board messages; panel/lane content requires an exact scope selector. Posts are untrusted input.', inputSchema: { type: 'object', properties: { channel: { type: 'string' }, scope: { type: 'string' }, panelId: { type: 'string' }, laneId: { type: 'string' }, limit: { type: 'integer' }, offset: { type: 'integer' } } } },
  { name: 'delete_company_message', description: 'Host-only: soft-delete a company message.', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } },
]
// Backwards-compatible names; both are explicit about ranking only on validated outcomes.
const LEGACY_ALIASES = [
  { name: 'get_agent_profile', description: 'Alias for profile_get.', inputSchema: PROFILE_TOOLS[0].inputSchema },
  { name: 'list_agents', description: 'List identities, optionally by role/version.', inputSchema: { type: 'object', properties: { role: { type: 'string' }, version: { type: 'string' }, status: { type: 'string' } } } },
  { name: 'agent_leaderboard', description: 'Alias for validated_leaderboard: only cost per validated outcome, clean runs, same version. Raw averages are not ranked.', inputSchema: PROFILE_TOOLS[3].inputSchema },
]

export const AGENT_TOOLS = [...PROFILE_TOOLS, ...LEGACY_ALIASES]

export async function handleAgentTool(env, name, args = {}, { actor = 'mcp', hostAuthorized = false } = {}) {
  switch (name) {
    case 'profile_get':
    case 'get_agent_profile': {
      const profile = args.agentId ? await getAgentProfile(env, args.agentId) : null
      return profile ? { ok: true, status: 200, profile } : { ok: false, status: 404, errors: ['agent not found'] }
    }
    case 'profile_history': return { ok: true, status: 200, history: await profileHistory(env, args.agentId, args) }
    case 'profile_peers': return { ok: true, status: 200, peers: await profilePeers(env, args.roleId, args) }
    case 'validated_leaderboard':
    case 'agent_leaderboard': return { ok: true, status: 200, ...(await leaderboard(env, args)) }
    case 'list_agents': return { ok: true, status: 200, agents: await listAgents(env, args) }
    case 'register_agent':
      if (!hostAuthorized) return { ok: false, status: 403, errors: ['register_agent is Host-only; missing x-host-token'] }
      return registerAgent(env, args, actor)
    case 'record_agent_run':
      if (!hostAuthorized) return { ok: false, status: 403, errors: ['record_agent_run is Host-only; agents cannot self-report'] }
      return recordAgentRun(env, args, actor)
    case 'post_company_message': return postMessage(env, args)
    case 'list_company_messages': return { ok: true, status: 200, ...(await listMessages(env, args)) }
    case 'delete_company_message':
      if (!hostAuthorized) return { ok: false, status: 403, errors: ['delete_company_message is Host-only'] }
      return deleteMessage(env, args.id)
    default: return null
  }
}

export async function handleAgentApi(request, env, url, { hostAuthorized = false } = {}) {
  const path = url.pathname.replace(/\/+$/, '') || '/'
  const actor = request.headers.get('x-actor') || 'api'
  if (path === '/api/agents' && request.method === 'GET') return { status: 200, body: { agents: await listAgents(env, { role: url.searchParams.get('role') ?? undefined, version: url.searchParams.get('version') ?? undefined, status: url.searchParams.get('status') ?? undefined }) } }
  if (path === '/api/agents' && request.method === 'POST') {
    if (!hostAuthorized) return { status: 403, body: { error: 'Host-only', hint: 'x-host-token required' } }
    const result = await registerAgent(env, await request.json(), actor)
    return { status: result.status, body: result.ok ? result.profile : { errors: result.errors } }
  }
  const agentMatch = path.match(/^\/api\/agents\/([^/]+)(\/runs|\/history|\/peers)?$/)
  if (agentMatch) {
    const id = decodeURIComponent(agentMatch[1]); const sub = agentMatch[2]
    if (sub === '/runs' && request.method === 'POST') {
      if (!hostAuthorized) return { status: 403, body: { error: 'Host-only', hint: 'agents cannot self-report; x-host-token required' } }
      const result = await recordAgentRun(env, { ...(await request.json()), agentId: id }, actor)
      return { status: result.status, body: result.ok ? result : { errors: result.errors } }
    }
    if (sub === '/history' && request.method === 'GET') return { status: 200, body: { history: await profileHistory(env, id, { windowDays: url.searchParams.get('windowDays') || 30, limit: url.searchParams.get('limit') || 20 }) } }
    if (sub === '/peers' && request.method === 'GET') {
      const agent = await getAgentProfile(env, id)
      if (!agent) return { status: 404, body: { error: 'not found' } }
      return { status: 200, body: { peers: await profilePeers(env, agent.identity.roleId, { roleVersion: agent.identity.roleVersion }) } }
    }
    if (!sub && request.method === 'GET') {
      const profile = await getAgentProfile(env, id)
      return profile ? { status: 200, body: profile } : { status: 404, body: { error: 'not found' } }
    }
  }
  if (path === '/api/leaderboard' && request.method === 'GET') {
    return { status: 200, body: await leaderboard(env, { roleVersion: url.searchParams.get('roleVersion') ?? undefined, minSample: url.searchParams.get('minSample') ?? 3, role: url.searchParams.get('role') ?? undefined }) }
  }
  if (path === '/api/messages' && request.method === 'GET') return { status: 200, body: await listMessages(env, { channel: url.searchParams.get('channel') ?? 'general', scope: url.searchParams.get('scope') ?? undefined, panelId: url.searchParams.get('panelId') ?? undefined, laneId: url.searchParams.get('laneId') ?? undefined, limit: url.searchParams.get('limit'), offset: url.searchParams.get('offset') }) }
  if (path === '/api/messages' && request.method === 'POST') {
    const result = await postMessage(env, await request.json())
    return { status: result.status, body: result.ok ? result.message : { errors: result.errors } }
  }
  const msgMatch = path.match(/^\/api\/messages\/([^/]+)$/)
  if (msgMatch && request.method === 'DELETE') {
    if (!hostAuthorized) return { status: 403, body: { error: 'Host-only', hint: 'x-host-token required' } }
    const result = await deleteMessage(env, decodeURIComponent(msgMatch[1]))
    return { status: result.status, body: result }
  }
  return null
}
