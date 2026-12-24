import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import worker from '../src/index.mjs'
import { PM_TOOLS, handlePmTool } from '../src/pm-api.mjs'

const ROOT = new URL('../../../db/', import.meta.url)
const MIG = new URL('../migrations/', import.meta.url)
const SQL = [
  readFileSync(new URL('0004_planning.sql', MIG), 'utf8'),
  readFileSync(new URL('0005_roles.sql', MIG), 'utf8'),
  readFileSync(new URL('0006_lead_model.sql', MIG), 'utf8'),
  readFileSync(new URL('0009_memory_settings.sql', MIG), 'utf8'),
  readFileSync(new URL('0025_work_record.sql', ROOT), 'utf8'),
  readFileSync(new URL('0027_board_automation.sql', ROOT), 'utf8'),
  readFileSync(new URL('0028_repo_authority.sql', ROOT), 'utf8'),
  readFileSync(new URL('0029_board_automation_activation.sql', ROOT), 'utf8'),
  readFileSync(new URL('0031_approval_routing.sql', ROOT), 'utf8'),
  readFileSync(new URL('0032_approval_routing_plan_delegation.sql', ROOT), 'utf8'),
  readFileSync(new URL('0033_pm_control_plane.sql', ROOT), 'utf8'),
  readFileSync(new URL('0037_usage_events.sql', MIG), 'utf8'),
  readFileSync(new URL('0045_model_price.sql', MIG), 'utf8'),
  readFileSync(new URL('0041_pm_stage_governance_lifecycle.sql', MIG), 'utf8'),
]
const FINDINGS = 'findings-test'
const HOST = 'host-test'
const AT = '2026-12-16T20:00:00.000Z'
const PILOT = 'proj-race-team'

const READ_TOOLS = ['project_goals_list', 'project_focus_get', 'project_agents_list', 'project_activity_list', 'project_dashboard']

/** Minimal Cloudflare D1 binding shim over node:sqlite (same pattern as pm-api.test). */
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

function seed(db) {
  db.prepare('INSERT INTO project (id, name, slug, owner, status, revision, created_at, updated_at) VALUES (?,?,?,?,?,1,?,?)').run(PILOT, 'Race Team', 'race-team', 'rt/owner', 'active', AT, AT)
  db.prepare("INSERT INTO goal (id, project_id, title, description, status, revision, created_at, updated_at, target_at, started_at, success_criteria_json) VALUES ('G-1', ?, 'Ship control plane', 'Structured PM control plane', 'active', 1, ?, ?, NULL, ?, '[]')").run(PILOT, AT, AT, AT)
  db.prepare("INSERT INTO goal (id, project_id, title, description, status, revision, created_at, updated_at, target_at, started_at, success_criteria_json) VALUES ('G-2', ?, 'Import legacy board', 'Legacy board import', 'done', 1, ?, ?, NULL, ?, '[]')").run(PILOT, AT, AT, AT)
  // Focus insert fires the 0033 trigger and appends the first board_event row.
  db.prepare("INSERT INTO project_focus (project_id, objective, stage, active_goal_id, success_criteria_json, knowledge_refs_json, set_by, set_at, revision) VALUES (?, 'Ship the governed PM control plane', 'coding', 'G-1', '[]', '[]', 'rt/owner', ?, 1)").run(PILOT, AT)
  db.prepare("INSERT INTO task (id, project_id, goal_id, title, role, status, owner_session, revision, created_at, updated_at) VALUES ('T-1', ?, 'G-1', 'Implement read tools', 'rt/lead', 'assigned', 'session-seat-1', 1, ?, ?)").run(PILOT, AT, AT)
  db.prepare('INSERT INTO agent_session (session_id, agent_id, role_id, project_id, task_id, control_state, observed_status, paused_at, pause_reason, paused_by, last_seen_at, current_task_id, updated_at, updated_by, revision, metadata_json) VALUES (?,?,?,?,NULL,?,?,?,?,?,?,NULL,?,?,1,?)')
    .run('session-seat-1', null, 'rt/lead', PILOT, 'active', 'idle', null, null, null, AT, AT, 'test', '{}')
  // The task insert above fires trg_p2_task_created_event; add one more audit row.
  db.prepare("INSERT INTO board_event (id, entity_type, entity_id, event_type, actor, actor_session, at) VALUES ('be-task-2','task','T-1','assigned','rt/lead',NULL,?)").run(AT)
  return db
}

function makeEnv() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  for (const sql of SQL) db.exec(sql)
  seed(db)
  const env = { FINDINGS_TOKEN: FINDINGS, HOST_TOKEN: HOST, FINDINGS_DB: makeD1(db) }
  return { env, db }
}

function call(env, path, { method = 'GET', body, bearer = FINDINGS, host = HOST, headers = {} } = {}) {
  const h = { ...headers }
  if (bearer) h.authorization = `Bearer ${bearer}`
  if (host) h['x-host-token'] = host
  if (body !== undefined) h['content-type'] = 'application/json'
  return worker.fetch(new Request(`https://worker.test${path}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env)
}

async function request(env, path, options = {}) {
  const res = await call(env, path, options)
  const text = await res.text()
  let data = null
  try { data = JSON.parse(text) } catch { /* non-JSON */ }
  return { status: res.status, data, text }
}
const post = (env, path, body, options = {}) => request(env, path, { ...options, method: 'POST', body })

async function mcpTool(env, name, args, options = {}) {
  const res = await post(env, '/mcp', {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  }, options)
  const body = res.data
  return { status: res.status, rpc: body, structured: body?.result?.structuredContent, isError: body?.result?.isError }
}

/** Recording spy pmApi: returns canned JSON per path and records every internal call. */
function spyPmApi(responses = {}) {
  const calls = []
  const pmApi = async (request, env) => {
    const url = new URL(request.url)
    calls.push({
      method: request.method,
      path: url.pathname,
      query: url.search,
      hostToken: request.headers.get('x-host-token'),
      db: env?.DB,
    })
    const body = responses[url.pathname] ?? { ok: true }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return { pmApi, calls }
}

function tableCounts(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((row) => row.name)
  const counts = {}
  for (const table of tables) counts[table] = db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n
  return counts
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------
test('PM read tools: tools/list contains the five read-only tools with read-only PM/Advisor descriptions', async () => {
  const { env } = makeEnv()
  const list = await post(env, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.equal(list.status, 200, list.text)
  const byName = new Map(list.data.result.tools.map((tool) => [tool.name, tool]))
  for (const name of READ_TOOLS) {
    assert.ok(byName.has(name), `${name} must be in tools/list`)
    const tool = byName.get(name)
    assert.equal(tool.inputSchema.type, 'object', name)
    assert.match(tool.description, /read-only/i, name)
    assert.match(tool.description, /live-D1/i, name)
    assert.match(tool.description, /Project Manager screen/i, name)
    assert.match(tool.description, /Project Advisor/i, name)
    assert.match(tool.description, /No writes/i, name)
  }
  // Field names are named in each description.
  assert.match(byName.get('project_goals_list').description, /goalCounts/)
  assert.match(byName.get('project_goals_list').description, /goals/)
  assert.match(byName.get('project_focus_get').description, /focus/)
  assert.match(byName.get('project_agents_list').description, /maxAgents/)
  assert.match(byName.get('project_agents_list').description, /automation/)
  assert.match(byName.get('project_activity_list').description, /events/)
  assert.match(byName.get('project_activity_list').description, /board-wide/i)
  assert.match(byName.get('project_goals_list').description, /unfiltered goal counts/i)
  assert.match(byName.get('project_dashboard').description, /goalCounts/)
  assert.match(byName.get('project_dashboard').description, /planningAssignments/)
  // Catalog entries exist in PM_TOOLS with expected schema bounds.
  const byId = new Map(PM_TOOLS.map((tool) => [tool.name, tool]))
  assert.deepEqual(byId.get('project_goals_list').inputSchema.properties.status.enum, ['active', 'blocked', 'done', 'cancelled', 'archived'])
  assert.equal(byId.get('project_goals_list').inputSchema.properties.limit.maximum, 200)
  assert.equal(byId.get('project_activity_list').inputSchema.properties.after.minimum, 0)
  assert.equal(byId.get('project_activity_list').inputSchema.properties.limit.maximum, 500)
  assert.equal(byId.get('project_dashboard').inputSchema.properties.windowSeconds.minimum, 60)
  assert.equal(byId.get('project_dashboard').inputSchema.properties.windowSeconds.maximum, 86400)
  // Unknown tool names still return null (existing behaviour).
  assert.equal(await handlePmTool({ env, pmApi: async () => new Response('{}'), name: 'project_nope', args: {} }), null)
})

// ---------------------------------------------------------------------------
// Routing and sanitized args (stub pmApi)
// ---------------------------------------------------------------------------
test('PM read tools: each routes to the right PM API path with sanitized args (GET only)', async () => {
  const env = { HOST_TOKEN: HOST, FINDINGS_DB: { marker: 'findings-db' } }
  const responses = {
    '/api/pm/dashboard': {
      ok: true,
      projectId: PILOT,
      goalCounts: { total: 3, byStatus: { active: 2, done: 1 }, overdue: 0 },
      goals: [
        { id: 'G-1', status: 'active' },
        { id: 'G-2', status: 'done' },
        { id: 'G-3', status: 'active' },
      ],
    },
    '/api/pm/bootstrap': { ok: true, projectId: PILOT, focus: { objective: 'Ship', stage: 'build' } },
    '/api/pm/agents': { ok: true, projectId: PILOT, count: 0, agents: [], velocity: { maxAgents: 8 }, automation: { enabled: false } },
    '/api/board/events': {
      ok: true,
      events: [{
        seq: 1,
        id: 'be-1',
        entity_type: 'focus',
        entity_id: PILOT,
        event_type: 'focus_set',
        actor: 'rt/owner',
        actor_session: 'session-owner-1',
        at: AT,
        revision_before: 0,
        revision_after: 1,
        before_json: '{"stage":"idea"}',
        after_json: '{"stage":"build"}',
      }],
    },
  }
  const { pmApi, calls } = spyPmApi(responses)

  // project_goals_list: filter + slice client-side; only projectId reaches the API.
  const goals = await handlePmTool({ env, pmApi, name: 'project_goals_list', args: { projectId: PILOT, status: 'active', limit: 1 } })
  assert.equal(goals.ok, true, JSON.stringify(goals))
  assert.equal(goals.projectId, PILOT)
  assert.deepEqual(goals.goalCounts, { total: 3, byStatus: { active: 2, done: 1 }, overdue: 0 })
  assert.deepEqual(goals.goals.map((goal) => goal.id), ['G-1'])
  assert.equal(goals.count, 1)
  assert.equal(goals.total, 2)
  const goalsCall = calls.at(-1)
  assert.equal(goalsCall.method, 'GET')
  assert.equal(goalsCall.path, '/api/pm/dashboard')
  assert.equal(goalsCall.query, `?projectId=${PILOT}&limit=200&offset=0`)
  assert.equal(goalsCall.hostToken, HOST)
  assert.deepEqual(goalsCall.db, env.FINDINGS_DB)
  // Injection-ish projectId is URL-encoded, not spliced into the query string.
  await handlePmTool({ env, pmApi, name: 'project_goals_list', args: { projectId: ' proj&status=done ' } })
  assert.equal(calls.at(-1).query, '?projectId=proj%26status%3Ddone&limit=50&offset=0')
  // Default: limit 50, offset 0; total comes from the dashboard pagination when present.
  const many = { ok: true, projectId: PILOT, goalCounts: {}, goals: Array.from({ length: 60 }, (_, i) => ({ id: `G-${i}`, status: 'active' })) }
  const spy2 = spyPmApi({ '/api/pm/dashboard': many })
  const defaults = await handlePmTool({ env, pmApi: spy2.pmApi, name: 'project_goals_list', args: {} })
  assert.equal(defaults.count, 50)
  assert.equal(defaults.total, 60)
  assert.equal(spy2.calls.at(-1).query, '?limit=50&offset=0')

  // project_focus_get.
  const focus = await handlePmTool({ env, pmApi, name: 'project_focus_get', args: { projectId: PILOT } })
  assert.equal(focus.ok, true, JSON.stringify(focus))
  assert.equal(focus.projectId, PILOT)
  assert.equal(focus.focus.objective, 'Ship')
  assert.equal(calls.at(-1).method, 'GET')
  assert.equal(calls.at(-1).path, '/api/pm/bootstrap')
  assert.equal(calls.at(-1).query, `?projectId=${PILOT}`)
  await handlePmTool({ env, pmApi, name: 'project_focus_get', args: {} })
  assert.equal(calls.at(-1).path, '/api/pm/bootstrap')
  assert.equal(calls.at(-1).query, '')

  // project_agents_list: returns the payload unchanged.
  const agents = await handlePmTool({ env, pmApi, name: 'project_agents_list', args: { projectId: PILOT } })
  assert.equal(agents.ok, true)
  assert.equal(agents.velocity.maxAgents, 8)
  assert.equal(agents.automation.enabled, false)
  assert.equal(calls.at(-1).method, 'GET')
  assert.equal(calls.at(-1).path, '/api/pm/agents')
  assert.equal(calls.at(-1).query, `?projectId=${PILOT}`)

  // project_activity_list: integers only; defaults after=0 limit=100; rows mapped to camelCase.
  const activity = await handlePmTool({ env, pmApi, name: 'project_activity_list', args: {} })
  assert.equal(activity.ok, true)
  assert.deepEqual(activity.events, [{
    seq: 1,
    id: 'be-1',
    entityType: 'focus',
    entityId: PILOT,
    eventType: 'focus_set',
    actor: 'rt/owner',
    actorSession: 'session-owner-1',
    at: AT,
    revisionBefore: 0,
    revisionAfter: 1,
    before: { stage: 'idea' },
    after: { stage: 'build' },
  }])
  assert.equal(activity.events[0].event_type, undefined)
  assert.equal(activity.events[0].before_json, undefined)
  assert.equal(calls.at(-1).method, 'GET')
  assert.equal(calls.at(-1).path, '/api/board/events')
  assert.equal(calls.at(-1).query, '?after=0&limit=100')
  await handlePmTool({ env, pmApi, name: 'project_activity_list', args: { after: 7, limit: 10 } })
  assert.equal(calls.at(-1).query, '?after=7&limit=10')

  // project_dashboard: projectId and windowSeconds only.
  const dashboard = await handlePmTool({ env, pmApi, name: 'project_dashboard', args: { projectId: PILOT, windowSeconds: 3600 } })
  assert.equal(dashboard.ok, true)
  assert.equal(dashboard.projectId, PILOT)
  assert.equal(calls.at(-1).method, 'GET')
  assert.equal(calls.at(-1).path, '/api/pm/dashboard')
  assert.equal(calls.at(-1).query, `?projectId=${PILOT}&windowSeconds=3600`)
  await handlePmTool({ env, pmApi, name: 'project_dashboard', args: {} })
  assert.equal(calls.at(-1).path, '/api/pm/dashboard')
  assert.equal(calls.at(-1).query, '')

  // Every internal call made by the read tools was a GET.
  assert.ok(calls.length > 0)
  assert.ok(calls.every((item) => item.method === 'GET'), JSON.stringify(calls.filter((item) => item.method !== 'GET')))
})

// ---------------------------------------------------------------------------
// Goals paging: the dashboard limit/offset is paged until every goal in scope is seen
// ---------------------------------------------------------------------------
test('PM read tools: project_goals_list pages the dashboard and filters status across all pages', async () => {
  const env = { HOST_TOKEN: HOST }
  const universe = Array.from({ length: 260 }, (_, i) => ({ id: `G-${i + 1}`, status: i % 5 === 0 ? 'done' : 'active' }))
  const queries = []
  const pmApi = async (request) => {
    const url = new URL(request.url)
    queries.push(url.search)
    const limit = Number(url.searchParams.get('limit') ?? 100)
    const offset = Number(url.searchParams.get('offset') ?? 0)
    const slice = universe.slice(offset, offset + limit)
    return new Response(JSON.stringify({
      ok: true,
      projectId: PILOT,
      goalCounts: { total: universe.length, byStatus: { active: 208, done: 52 }, overdue: 0 },
      goals: slice,
      pagination: { goals: { total: universe.length, returned: slice.length, hasMore: offset + limit < universe.length, offset, limit } },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  // Status filter: must scan both pages (200 + 60) to find all 52 done goals, returning 10.
  const done = await handlePmTool({ env, pmApi, name: 'project_goals_list', args: { projectId: PILOT, status: 'done', limit: 10 } })
  assert.equal(done.ok, true, JSON.stringify(done))
  assert.equal(done.total, 52)
  assert.equal(done.count, 10)
  assert.deepEqual(done.goals.map((goal) => goal.id), ['G-1', 'G-6', 'G-11', 'G-16', 'G-21', 'G-26', 'G-31', 'G-36', 'G-41', 'G-46'])
  assert.equal(done.goalCounts.total, 260, 'goalCounts stays the unfiltered project counts')
  assert.deepEqual(queries, [`?projectId=${PILOT}&limit=200&offset=0`, `?projectId=${PILOT}&limit=200&offset=200`])

  // No status filter: one page of `limit` goals, but the true total comes from pagination.
  queries.length = 0
  const page = await handlePmTool({ env, pmApi, name: 'project_goals_list', args: { projectId: PILOT, limit: 25 } })
  assert.equal(page.ok, true, JSON.stringify(page))
  assert.equal(page.count, 25)
  assert.equal(page.total, 260)
  assert.deepEqual(queries, [`?projectId=${PILOT}&limit=25&offset=0`])

  // Pagination that claims more goals than it yields fails fast instead of silently truncating.
  let calls = 0
  const broken = async () => {
    calls += 1
    return new Response(JSON.stringify({
      ok: true,
      projectId: PILOT,
      goalCounts: {},
      goals: [{ id: `G-${calls}`, status: 'active' }],
      pagination: { goals: { total: 500, returned: 1, hasMore: false, offset: 0, limit: 200 } },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const incomplete = await handlePmTool({ env, pmApi: broken, name: 'project_goals_list', args: { status: 'active' } })
  assert.equal(incomplete.ok, false)
  assert.equal(incomplete.error, 'goals_pagination_incomplete')
  assert.equal(calls, 1)
})

// ---------------------------------------------------------------------------
// Validation: bad args fail before any PM API call
// ---------------------------------------------------------------------------
test('PM read tools: invalid args fail validation_failed before calling the PM API', async () => {
  const env = { HOST_TOKEN: HOST }
  const { pmApi, calls } = spyPmApi({})
  const cases = [
    ['project_goals_list', { status: 'bogus' }],
    ['project_goals_list', { limit: 0 }],
    ['project_goals_list', { limit: 201 }],
    ['project_goals_list', { limit: 1.5 }],
    ['project_goals_list', { limit: '5' }],
    ['project_goals_list', { projectId: 'bad\nline' }],
    ['project_goals_list', { projectId: 'x'.repeat(65) }],
    ['project_goals_list', null],
    ['project_focus_get', { projectId: 'x'.repeat(65) }],
    ['project_focus_get', { projectId: 'a\nb' }],
    ['project_agents_list', { projectId: 'x'.repeat(65) }],
    ['project_activity_list', { after: -1 }],
    ['project_activity_list', { after: 1.5 }],
    ['project_activity_list', { after: '3' }],
    ['project_activity_list', { limit: 0 }],
    ['project_activity_list', { limit: 501 }],
    ['project_activity_list', { limit: '10' }],
    ['project_dashboard', { windowSeconds: 0 }],
    ['project_dashboard', { windowSeconds: 5 }],
    ['project_dashboard', { windowSeconds: 59 }],
    ['project_dashboard', { windowSeconds: 86401 }],
    ['project_dashboard', { windowSeconds: -30 }],
    ['project_dashboard', { windowSeconds: 1.5 }],
    ['project_dashboard', { windowSeconds: '3600' }],
    ['project_dashboard', { projectId: 'x'.repeat(65) }],
    ['project_dashboard', null],
  ]
  for (const [name, args] of cases) {
    const result = await handlePmTool({ env, pmApi, name, args })
    assert.equal(result.ok, false, `${name} ${JSON.stringify(args)}`)
    assert.equal(result.status, 400, `${name} ${JSON.stringify(args)}`)
    assert.equal(result.error, 'validation_failed', `${name} ${JSON.stringify(args)}`)
    assert.ok(Array.isArray(result.errors) && result.errors.length > 0, `${name} ${JSON.stringify(args)}`)
  }
  assert.equal(calls.length, 0, `no PM API calls expected, got ${JSON.stringify(calls)}`)
  // Missing HOST_TOKEN still fails closed before validation.
  const noHost = await handlePmTool({ env: {}, pmApi, name: 'project_focus_get', args: {} })
  assert.equal(noHost.ok, false)
  assert.equal(noHost.error, 'host_token_missing')
})

// ---------------------------------------------------------------------------
// Live worker, real D1 shim: each tool returns the expected live payload
// ---------------------------------------------------------------------------
test('PM read tools via MCP: live D1 payloads for goals, focus, agents, activity and dashboard', async () => {
  const { env, db } = makeEnv()

  // project_goals_list
  const allGoals = await mcpTool(env, 'project_goals_list', {})
  assert.equal(allGoals.isError, false, JSON.stringify(allGoals.structured))
  assert.equal(allGoals.structured.projectId, PILOT)
  assert.deepEqual(allGoals.structured.goals.map((goal) => goal.id), ['G-1', 'G-2'])
  assert.equal(allGoals.structured.count, 2)
  assert.equal(allGoals.structured.total, 2)
  assert.equal(allGoals.structured.goalCounts.total, 2)
  assert.deepEqual(allGoals.structured.goalCounts.byStatus, { active: 1, done: 1 })
  const activeGoals = await mcpTool(env, 'project_goals_list', { projectId: PILOT, status: 'active', limit: 1 })
  assert.equal(activeGoals.isError, false, JSON.stringify(activeGoals.structured))
  assert.deepEqual(activeGoals.structured.goals.map((goal) => goal.id), ['G-1'])
  assert.equal(activeGoals.structured.count, 1)
  assert.equal(activeGoals.structured.total, 1)
  assert.equal(activeGoals.structured.goalCounts.total, 2, 'goalCounts stays the unfiltered dashboard counts')

  // project_focus_get
  const focus = await mcpTool(env, 'project_focus_get', { projectId: PILOT })
  assert.equal(focus.isError, false, JSON.stringify(focus.structured))
  assert.equal(focus.structured.projectId, PILOT)
  assert.equal(focus.structured.focus.objective, 'Ship the governed PM control plane')
  assert.equal(focus.structured.focus.stage, 'coding')
  assert.equal(focus.structured.focus.activeGoalId, 'G-1')

  // project_agents_list
  const agents = await mcpTool(env, 'project_agents_list', { projectId: PILOT })
  assert.equal(agents.isError, false, JSON.stringify(agents.structured))
  assert.equal(agents.structured.projectId, PILOT)
  assert.equal(agents.structured.count, 1)
  assert.equal(agents.structured.agents[0].sessionId, 'session-seat-1')
  assert.equal(agents.structured.velocity.maxAgents, 8)
  assert.equal(agents.structured.automation.enabled, true, '0029 activation seed enables pilot automation')
  assert.equal(agents.structured.automation.pilotProjectId, PILOT)
  assert.ok(agents.structured.automation && typeof agents.structured.automation === 'object')

  // project_activity_list: focus trigger event + two task events, ordered by seq.
  const activity = await mcpTool(env, 'project_activity_list', {})
  assert.equal(activity.isError, false, JSON.stringify(activity.structured))
  assert.equal(activity.structured.events.length, 3)
  assert.deepEqual(activity.structured.events.map((event) => event.eventType), ['focus_set', 'created', 'assigned'])
  assert.deepEqual(activity.structured.events.map((event) => event.seq), [...activity.structured.events.map((event) => event.seq)].sort((a, b) => a - b))
  for (const event of activity.structured.events) {
    assert.equal(event.event_type, undefined, 'rows are mapped to camelCase')
    assert.equal(event.before_json, undefined, 'JSON payload columns are parsed into before/after')
    assert.ok('entityType' in event && 'entityId' in event, JSON.stringify(event))
    assert.ok('actorSession' in event && 'revisionBefore' in event && 'revisionAfter' in event, JSON.stringify(event))
    assert.ok('before' in event && 'after' in event, JSON.stringify(event))
  }
  const focusEvent = activity.structured.events[0]
  assert.equal(focusEvent.entityType, 'project')
  assert.equal(focusEvent.entityId, PILOT)
  assert.deepEqual(focusEvent.after, { objective: 'Ship the governed PM control plane', stage: 'coding', activeGoalId: 'G-1', revision: 1 })
  assert.equal(focusEvent.actorSession, null)
  assert.equal(focusEvent.revisionBefore, null)
  assert.equal(focusEvent.revisionAfter, 1)
  const firstSeq = activity.structured.events[0].seq
  const afterFirst = await mcpTool(env, 'project_activity_list', { after: firstSeq, limit: 1 })
  assert.equal(afterFirst.isError, false, JSON.stringify(afterFirst.structured))
  assert.equal(afterFirst.structured.events.length, 1)
  assert.ok(afterFirst.structured.events[0].seq > firstSeq)

  // project_dashboard
  const dashboard = await mcpTool(env, 'project_dashboard', { projectId: PILOT, windowSeconds: 3600 })
  assert.equal(dashboard.isError, false, JSON.stringify(dashboard.structured))
  assert.equal(dashboard.structured.projectId, PILOT)
  assert.equal(dashboard.structured.windowSeconds, 3600)
  assert.equal(dashboard.structured.project.id, PILOT)
  assert.equal(dashboard.structured.focus.objective, 'Ship the governed PM control plane')
  assert.equal(dashboard.structured.goals.length, 2)
  assert.equal(dashboard.structured.goalCounts.total, 2)
  assert.equal(dashboard.structured.tasks[0].id, 'T-1')
  assert.equal(dashboard.structured.team.length, 1)
  assert.equal(dashboard.structured.velocity.setting.maxAgents, 8)
  assert.ok(dashboard.structured.pagination)
  const defaultWindow = await mcpTool(env, 'project_dashboard', {})
  assert.equal(defaultWindow.isError, false, JSON.stringify(defaultWindow.structured))
  assert.equal(defaultWindow.structured.windowSeconds, 3600)

  // Errors propagate as structured tool errors (unknown project -> 404 from PM API).
  const missing = await mcpTool(env, 'project_focus_get', { projectId: 'proj-does-not-exist' })
  assert.equal(missing.isError, true)
  assert.equal(missing.structured.ok, false)
  assert.equal(missing.structured.error, 'project_not_found')
  assert.equal(missing.structured.status, 404)

  // windowSeconds outside the PM API range is refused by the PM API (structured 400).
  const badWindow = await mcpTool(env, 'project_dashboard', { windowSeconds: 5 })
  assert.equal(badWindow.isError, true)
  assert.equal(badWindow.structured.error, 'validation_failed')
  assert.match(badWindow.structured.errors.join(' '), /between 60 and 86400/)

  // Bearer auth still required for /mcp.
  const noBearer = await post(env, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { bearer: null, host: null })
  assert.equal(noBearer.status, 401)

  // Read-only: calling every tool leaves every table row count unchanged.
  const before = tableCounts(db)
  for (const [name, args] of [
    ['project_goals_list', { projectId: PILOT }],
    ['project_focus_get', { projectId: PILOT }],
    ['project_agents_list', { projectId: PILOT }],
    ['project_activity_list', { after: 0, limit: 10 }],
    ['project_dashboard', { projectId: PILOT, windowSeconds: 3600 }],
  ]) {
    const result = await mcpTool(env, name, args)
    assert.equal(result.isError, false, `${name}: ${JSON.stringify(result.structured)}`)
  }
  assert.deepEqual(tableCounts(db), before, 'read tools must not write any row')
})

// ---------------------------------------------------------------------------
// Goals paging against live D1: >100 goals, true total, status filter past page 1
// ---------------------------------------------------------------------------
test('PM read tools via MCP: project_goals_list reports true totals and filters past 100 goals', async () => {
  const { env, db } = makeEnv()
  const insertGoal = db.prepare("INSERT INTO goal (id, project_id, title, description, status, revision, created_at, updated_at, target_at, started_at, success_criteria_json) VALUES (?, ?, ?, 'paged goal', ?, 1, ?, ?, NULL, ?, '[]')")
  for (let i = 3; i <= 262; i += 1) {
    const id = `G-${String(i).padStart(3, '0')}`
    const status = i === 250 ? 'blocked' : (i % 2 === 0 ? 'done' : 'active')
    insertGoal.run(id, PILOT, `Paged goal ${i}`, status, AT, AT, AT)
  }

  // 262 goals total: default limit 50 returns 50, but total is the true 262 (not 100).
  const defaults = await mcpTool(env, 'project_goals_list', { projectId: PILOT })
  assert.equal(defaults.isError, false, JSON.stringify(defaults.structured))
  assert.equal(defaults.structured.count, 50)
  assert.equal(defaults.structured.goals.length, 50)
  assert.equal(defaults.structured.total, 262)
  assert.equal(defaults.structured.goalCounts.total, 262)

  // limit 200 reaches past the old 100 cap.
  const wide = await mcpTool(env, 'project_goals_list', { projectId: PILOT, limit: 200 })
  assert.equal(wide.isError, false, JSON.stringify(wide.structured))
  assert.equal(wide.structured.count, 200)
  assert.equal(wide.structured.total, 262)

  // Status filter finds G-250, which sits past the 100 and 200 boundaries.
  const blocked = await mcpTool(env, 'project_goals_list', { projectId: PILOT, status: 'blocked' })
  assert.equal(blocked.isError, false, JSON.stringify(blocked.structured))
  assert.equal(blocked.structured.total, 1)
  assert.equal(blocked.structured.count, 1)
  assert.deepEqual(blocked.structured.goals.map((goal) => goal.id), ['G-250'])
  assert.equal(blocked.structured.goalCounts.total, 262, 'goalCounts stays the unfiltered project counts')
  assert.equal(blocked.structured.goalCounts.byStatus.blocked, 1)

  // The filtered total is the full-scope count, not just what one page holds.
  const active = await mcpTool(env, 'project_goals_list', { projectId: PILOT, status: 'active', limit: 5 })
  assert.equal(active.isError, false, JSON.stringify(active.structured))
  assert.equal(active.structured.count, 5)
  assert.equal(active.structured.total, 131, 'G-1 plus odd ids 3..261')
  assert.equal(active.structured.goals.length, 5)

  // Read-only: paging leaves row counts unchanged.
  const before = tableCounts(db)
  await mcpTool(env, 'project_goals_list', { projectId: PILOT, status: 'done', limit: 200 })
  assert.deepEqual(tableCounts(db), before, 'paged goal reads must not write any row')
})

// ---------------------------------------------------------------------------
// Tasks window against live D1: >500 tasks, true total, last page reaches the
// newest tasks and project_task_list sees tasks past the old 500 cap
// ---------------------------------------------------------------------------
test('PM read tools via MCP: dashboard and project_task_list see every task past the old 500 cap', async () => {
  const { env, db } = makeEnv()
  const insertTask = db.prepare("INSERT INTO task (id, project_id, goal_id, title, role, status, owner_session, revision, created_at, updated_at) VALUES (?, ?, 'G-1', ?, 'rt/lead', ?, ?, 1, ?, ?)")
  const base = Date.parse(AT)
  for (let i = 2; i <= 512; i += 1) {
    const id = `T-${String(i).padStart(3, '0')}`
    const at = new Date(base + i * 1000).toISOString()
    insertTask.run(id, PILOT, `Task ${i}`, i === 512 ? 'blocked' : 'assigned', i === 512 ? 'session-newest' : null, at, at)
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task WHERE project_id = ?').get(PILOT).n, 512)

  // Dashboard pages over the true task set: the last 60 of 512 (T-453..T-512).
  const last = await request(env, `/api/pm/dashboard?projectId=${PILOT}&limit=60&offset=452`)
  assert.equal(last.status, 200, last.text)
  const dash = last.data
  assert.equal(dash.ok, true)
  assert.equal(dash.pagination.tasks.total, 512)
  assert.equal(dash.pagination.tasks.returned, 60)
  assert.equal(dash.pagination.tasks.hasMore, false)
  assert.equal(dash.pagination.tasks.offset, 452)
  assert.equal(dash.tasks.length, 60)
  assert.equal(dash.tasks[0].id, 'T-453')
  assert.equal(dash.tasks[59].id, 'T-512')
  assert.equal(dash.taskCounts.total, 512)
  assert.equal(dash.taskCounts.assigned, 511)
  assert.equal(dash.taskCounts.blocked, 1)

  const beforeReads = tableCounts(db)

  // project_task_list default: oldest 50 returned, but total/counts cover all 512.
  const defaults = await mcpTool(env, 'project_task_list', { projectId: PILOT })
  assert.equal(defaults.isError, false, JSON.stringify(defaults.structured))
  assert.equal(defaults.structured.count, 50)
  assert.equal(defaults.structured.tasks.length, 50)
  assert.equal(defaults.structured.tasks[0].id, 'T-1')
  assert.equal(defaults.structured.total, 512)
  assert.deepEqual(defaults.structured.counts, { assigned: 511, blocked: 1 })

  // limit 200 still reports the true total across all pages.
  const wide = await mcpTool(env, 'project_task_list', { projectId: PILOT, limit: 200 })
  assert.equal(wide.isError, false, JSON.stringify(wide.structured))
  assert.equal(wide.structured.count, 200)
  assert.equal(wide.structured.total, 512)

  // Status and owner filters reach T-512, created last, past the old 500 boundary.
  const blocked = await mcpTool(env, 'project_task_list', { projectId: PILOT, status: 'blocked' })
  assert.equal(blocked.isError, false, JSON.stringify(blocked.structured))
  assert.equal(blocked.structured.total, 1)
  assert.equal(blocked.structured.count, 1)
  assert.deepEqual(blocked.structured.tasks.map((task) => task.id), ['T-512'])
  assert.deepEqual(blocked.structured.counts, { blocked: 1 })

  const byOwner = await mcpTool(env, 'project_task_list', { projectId: PILOT, ownerSession: 'session-newest' })
  assert.equal(byOwner.isError, false, JSON.stringify(byOwner.structured))
  assert.equal(byOwner.structured.total, 1)
  assert.deepEqual(byOwner.structured.tasks.map((task) => task.id), ['T-512'])

  // Read-only: paged task reads leave row counts unchanged.
  assert.deepEqual(tableCounts(db), beforeReads, 'paged task reads must not write any row')
})

test('PM read tools: project_task_list fails fast when dashboard task paging is incomplete', async () => {
  const env = { HOST_TOKEN: HOST }
  let calls = 0
  const pmApi = async () => {
    calls += 1
    return new Response(JSON.stringify({
      ok: true,
      projectId: PILOT,
      tasks: [{ id: `T-${calls}`, status: 'assigned' }],
      pagination: { tasks: { total: 512, returned: 1, hasMore: false, offset: 0, limit: 200 } },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const out = await handlePmTool({ env, pmApi, name: 'project_task_list', args: {} })
  assert.equal(out.ok, false)
  assert.equal(out.error, 'tasks_pagination_incomplete')
  assert.equal(calls, 1)
})
