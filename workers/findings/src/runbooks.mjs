// DB-backed runbooks. A runbook is the live operating manual for a role:
// parameters, sequential steps (plugins) and gates with structured outputs.
// The admin and the Lead edit these rows; a failed lap is fixed by changing the
// runbook record and re-issuing the handoff, not by editing a prompt or a file.

import { now, newId } from './lib.mjs'

const ROLES = ['rt/lead', 'rt/researcher', 'rt/planner', 'rt/reviewer', 'rt/worker', 'rt/memory-agent', 'rt/health-warden', 'rt/design-layout']
const STATUSES = ['active', 'retired']

async function all(env, sql, ...params) {
  const { results } = await env.FINDINGS_DB.prepare(sql).bind(...params).all()
  return results ?? []
}
async function first(env, sql, ...params) {
  return (await all(env, sql, ...params))[0] ?? null
}
function parse(value, fallback) {
  if (value === null || value === undefined) return fallback
  try { return JSON.parse(value) } catch { return value }
}
function parameterRow(row) {
  return { id: row.id, key: row.key, type: row.type, defaultValue: parse(row.default_value, null), required: Boolean(row.required), editable: Boolean(row.editable), description: row.description, ordinal: Number(row.ordinal), active: Boolean(row.active) }
}
function stepRow(row) {
  return { id: row.id, key: row.key, ordinal: Number(row.ordinal), name: row.name, plugin: row.plugin, action: row.action, gateKey: row.gate_key, endpointKey: row.endpoint_key, active: Boolean(row.active) }
}
function gateRow(row) {
  return { id: row.id, key: row.key, name: row.name, criteria: parse(row.criteria, []), outputSchema: parse(row.output_schema, {}), onFail: row.on_fail, active: Boolean(row.active) }
}
function endpointRow(row) {
  return { id: row.id, key: row.key, name: row.name, transport: row.transport, url: row.url, authRef: row.auth_ref, tools: parse(row.tools, []), required: Boolean(row.required), ordinal: Number(row.ordinal), active: Boolean(row.active) }
}

export async function listRunbooks(env, { roleId, status } = {}) {
  const where = []; const params = []
  if (roleId) { where.push('role_id=?'); params.push(roleId) }
  if (status) { where.push('status=?'); params.push(status) }
  const rows = await all(env, `SELECT * FROM runbooks ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY name`, ...params)
  return rows.map((r) => ({ id: r.id, name: r.name, version: r.version, revision: Number(r.revision), roleId: r.role_id, roleVersion: r.role_version, status: r.status, purpose: r.purpose, updatedAt: r.updated_at }))
}

export async function getRunbook(env, id, { version, includeInactive = false } = {}) {
  const row = await first(env, 'SELECT * FROM runbooks WHERE id=?', id)
  if (!row) return null
  const v = version ?? row.version
  const active = includeInactive ? '' : ' AND active=1'
  const [parameters, steps, gates, endpoints] = await Promise.all([
    all(env, `SELECT * FROM runbook_parameters WHERE runbook_id=? AND runbook_version=?${active} ORDER BY ordinal, key`, id, v),
    all(env, `SELECT * FROM runbook_steps WHERE runbook_id=? AND runbook_version=?${active} ORDER BY ordinal, key`, id, v),
    all(env, `SELECT * FROM runbook_gates WHERE runbook_id=? AND runbook_version=?${active} ORDER BY key`, id, v),
    all(env, `SELECT * FROM runbook_endpoints WHERE runbook_id=? AND runbook_version=?${active} ORDER BY ordinal, key`, id, v),
  ])
  return {
    id: row.id, name: row.name, version: row.version, revision: Number(row.revision),
    roleId: row.role_id, roleVersion: row.role_version, status: row.status,
    purpose: row.purpose, readme: row.readme,
    parameters: parameters.map(parameterRow), steps: steps.map(stepRow), gates: gates.map(gateRow), endpoints: endpoints.map(endpointRow),
    createdAt: row.created_at, updatedAt: row.updated_at,
  }
}

function normalize(input = {}) {
  const errors = []
  if (!/^rb\/[a-z0-9-]+$/.test(input.id ?? '')) errors.push('id must look like rb/<slug>')
  for (const key of ['name', 'version', 'roleId', 'roleVersion', 'purpose', 'readme']) {
    if (typeof input[key] !== 'string' || !input[key].trim()) errors.push(`${key} required`)
  }
  if (input.roleId && !ROLES.includes(input.roleId)) errors.push(`roleId must be one of ${ROLES.join(', ')}`)
  if (input.status && !STATUSES.includes(input.status)) errors.push(`status must be one of ${STATUSES.join(', ')}`)
  const parameters = Array.isArray(input.parameters) ? input.parameters : []
  const steps = Array.isArray(input.steps) ? input.steps : []
  const gates = Array.isArray(input.gates) ? input.gates : []
  const endpoints = Array.isArray(input.endpoints) ? input.endpoints : []
  const paramKeys = new Set(); const stepKeys = new Set(); const gateKeys = new Set(); const endpointKeys = new Set()
  if (endpoints.length === 0) errors.push('at least one endpoint is required')
  for (const e of endpoints) {
    if (!e.key || !e.name || !e.transport || !e.url) errors.push('endpoint requires key, name, transport, url')
    if (endpointKeys.has(e.key)) errors.push(`duplicate endpoint ${e.key}`)
    endpointKeys.add(e.key)
  }
  for (const p of parameters) {
    if (!p.key || !p.type || !p.description) errors.push('parameter requires key, type, description')
    if (paramKeys.has(p.key)) errors.push(`duplicate parameter ${p.key}`)
    paramKeys.add(p.key)
  }
  for (const g of gates) {
    if (!g.key || !g.name || g.criteria === undefined || g.outputSchema === undefined || !g.onFail) errors.push('gate requires key, name, criteria, outputSchema, onFail')
    if (gateKeys.has(g.key)) errors.push(`duplicate gate ${g.key}`)
    gateKeys.add(g.key)
  }
  for (const s of steps) {
    if (!s.key || !s.name || !s.plugin || !s.action || !s.gateKey || !s.endpointKey) errors.push('step requires key, name, plugin, action, gateKey, endpointKey')
    if (stepKeys.has(s.key)) errors.push(`duplicate step ${s.key}`)
    stepKeys.add(s.key)
  }
  for (const s of steps) if (s.gateKey && !gateKeys.has(s.gateKey)) errors.push(`step ${s.key} references missing gate ${s.gateKey}`)
  for (const s of steps) if (s.endpointKey && !endpointKeys.has(s.endpointKey)) errors.push(`step ${s.key} references missing endpoint ${s.endpointKey}`)
  return { ok: errors.length === 0, errors, parameters, steps, gates, endpoints }
}

async function insertParts(env, id, version, { parameters, steps, gates, endpoints }, at) {
  for (const e of endpoints) {
    await env.FINDINGS_DB.prepare('INSERT INTO runbook_endpoints (id, runbook_id, runbook_version, key, name, transport, url, auth_ref, tools, required, ordinal, active, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(newId('rbe'), id, version, e.key, e.name, e.transport, e.url, e.authRef ?? null, JSON.stringify(e.tools ?? []), e.required === false ? 0 : 1, Number(e.ordinal ?? 0), e.active === false ? 0 : 1, at, at).run()
  }
  for (const p of parameters) {
    await env.FINDINGS_DB.prepare('INSERT INTO runbook_parameters (id, runbook_id, runbook_version, key, type, default_value, required, editable, description, ordinal, active, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(newId('rbp'), id, version, p.key, p.type, JSON.stringify(p.defaultValue ?? null), p.required ? 1 : 0, p.editable === false ? 0 : 1, p.description, Number(p.ordinal ?? 0), p.active === false ? 0 : 1, at, at).run()
  }
  for (const g of gates) {
    await env.FINDINGS_DB.prepare('INSERT INTO runbook_gates (id, runbook_id, runbook_version, key, name, criteria, output_schema, on_fail, active, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .bind(newId('rbg'), id, version, g.key, g.name, JSON.stringify(g.criteria), JSON.stringify(g.outputSchema), g.onFail, g.active === false ? 0 : 1, at, at).run()
  }
  for (const s of steps) {
    await env.FINDINGS_DB.prepare('INSERT INTO runbook_steps (id, runbook_id, runbook_version, key, ordinal, name, plugin, action, gate_key, endpoint_key, active, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(newId('rbs'), id, version, s.key, Number(s.ordinal ?? 0), s.name, s.plugin, s.action, s.gateKey, s.endpointKey, s.active === false ? 0 : 1, at, at).run()
  }
}

async function event(env, id, revision, action, actor, detail) {
  await env.FINDINGS_DB.prepare('INSERT INTO runbook_events (id, runbook_id, revision, action, actor, at, detail) VALUES (?,?,?,?,?,?,?)')
    .bind(newId('rbe'), id, revision, action, actor ?? 'api', now(), JSON.stringify(detail ?? {})).run()
}

export async function createRunbook(env, input = {}, actor = 'api') {
  const n = normalize(input)
  if (!n.ok) return { ok: false, status: 400, errors: n.errors }
  if (await first(env, 'SELECT id FROM runbooks WHERE id=?', input.id)) return { ok: false, status: 409, errors: [`runbook ${input.id} exists`] }
  const at = now()
  await env.FINDINGS_DB.prepare('INSERT INTO runbooks (id, name, version, revision, role_id, role_version, status, purpose, readme, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .bind(input.id, input.name.trim(), input.version.trim(), 1, input.roleId, input.roleVersion, input.status ?? 'active', input.purpose.trim(), input.readme, at, at).run()
  await insertParts(env, input.id, input.version.trim(), n, at)
  await event(env, input.id, 1, 'created', actor, { parameters: n.parameters.length, steps: n.steps.length, gates: n.gates.length })
  return { ok: true, status: 201, runbook: await getRunbook(env, input.id) }
}

export async function patchRunbook(env, id, input = {}, actor = 'api') {
  const current = await getRunbook(env, id)
  if (!current) return { ok: false, status: 404, errors: ['runbook not found'] }
  if (input.expectedRevision !== undefined && Number(input.expectedRevision) !== current.revision) {
    return { ok: false, status: 409, errors: [`revision conflict: current revision is ${current.revision}`] }
  }
  const targetVersion = (input.version ?? current.version).trim()
  const top = {
    name: input.name ?? current.name,
    version: targetVersion,
    roleId: input.roleId ?? current.roleId,
    roleVersion: input.roleVersion ?? current.roleVersion,
    status: input.status ?? current.status,
    purpose: input.purpose ?? current.purpose,
    readme: input.readme ?? current.readme,
  }
  const hasParts = Array.isArray(input.parameters) || Array.isArray(input.steps) || Array.isArray(input.gates) || Array.isArray(input.endpoints)
  const parameters = Array.isArray(input.parameters) ? input.parameters : current.parameters
  const steps = Array.isArray(input.steps) ? input.steps : current.steps
  const gates = Array.isArray(input.gates) ? input.gates : current.gates
  const endpoints = Array.isArray(input.endpoints) ? input.endpoints : current.endpoints
  const n = normalize({ id, ...top, parameters, steps, gates, endpoints })
  if (!n.ok) return { ok: false, status: 400, errors: n.errors }
  const at = now()
  const nextRevision = current.revision + 1
  const versionChanged = targetVersion !== current.version
  if (hasParts || versionChanged) {
    await env.FINDINGS_DB.prepare('DELETE FROM runbook_parameters WHERE runbook_id=? AND runbook_version=?').bind(id, targetVersion).run()
    await env.FINDINGS_DB.prepare('DELETE FROM runbook_steps WHERE runbook_id=? AND runbook_version=?').bind(id, targetVersion).run()
    await env.FINDINGS_DB.prepare('DELETE FROM runbook_gates WHERE runbook_id=? AND runbook_version=?').bind(id, targetVersion).run()
    await env.FINDINGS_DB.prepare('DELETE FROM runbook_endpoints WHERE runbook_id=? AND runbook_version=?').bind(id, targetVersion).run()
    await insertParts(env, id, targetVersion, n, at)
  }
  await env.FINDINGS_DB.prepare('UPDATE runbooks SET name=?, version=?, revision=?, role_id=?, role_version=?, status=?, purpose=?, readme=?, updated_at=? WHERE id=?')
    .bind(top.name, targetVersion, nextRevision, top.roleId, top.roleVersion, top.status, top.purpose, top.readme, at, id).run()
  await event(env, id, nextRevision, 'patched', actor, {
    beforeRevision: current.revision,
    versionChanged,
    changed: Object.keys(input).filter((k) => k !== 'expectedRevision'),
  })
  return { ok: true, status: 200, runbook: await getRunbook(env, id) }
}

export async function runbookEvents(env, id) {
  const rows = await all(env, 'SELECT * FROM runbook_events WHERE runbook_id=? ORDER BY revision, at', id)
  return rows.map((r) => ({ id: r.id, revision: Number(r.revision), action: r.action, actor: r.actor, at: r.at, detail: parse(r.detail, {}) }))
}

/** List Pit Stop environments. */
export async function listPitStops(env, { roleId, status } = {}) {
  const where = []
  const params = []
  if (roleId) { where.push('role_id=?'); params.push(roleId) }
  if (status) { where.push('status=?'); params.push(status) }
  const rows = await all(env, `SELECT * FROM pit_stops${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC`, ...params)
  return rows.map(row => ({ id: row.id, name: row.name, roleId: row.role_id, roleVersion: row.role_version, runbookId: row.runbook_id, resources: parse(row.resources_json, []), status: row.status, createdAt: row.created_at, updatedAt: row.updated_at }))
}

/** Create a Pit Stop environment for a role/runbook pair. */
export async function createPitStop(env, input = {}, actor = 'api') {
  const id = String(input.id ?? newId('pit'))
  const name = String(input.name ?? '').trim()
  const roleId = String(input.roleId ?? '').trim()
  const runbookId = String(input.runbookId ?? '').trim()
  const resources = Array.isArray(input.resources) ? input.resources.map(String) : []
  if (!name || !roleId || !runbookId) return { ok: false, status: 400, errors: ['name, roleId and runbookId are required'] }
  const role = await first(env, 'SELECT id, version FROM roles WHERE id=?', roleId)
  if (!role) return { ok: false, status: 400, errors: ['role not found'] }
  const runbook = await first(env, 'SELECT id, role_id FROM runbooks WHERE id=?', runbookId)
  if (!runbook) return { ok: false, status: 400, errors: ['runbook not found'] }
  const at = now()
  await env.FINDINGS_DB.prepare('INSERT INTO pit_stops (id, name, role_id, role_version, runbook_id, resources_json, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .bind(id, name, roleId, String(input.roleVersion ?? role.version), runbookId, JSON.stringify(resources), 'active', at, at).run()
  await event(env, runbookId, 1, 'pit_stop_created', actor, { pitStopId: id, roleId, resources })
  return { ok: true, status: 201, pitStop: (await listPitStops(env, { roleId })).find(item => item.id === id) }
}

export const RUNBOOK_TOOLS = [
  { name: 'runbook_list', description: 'List DB-backed runbooks by role or status.', inputSchema: { type: 'object', properties: { roleId: { type: 'string' }, status: { type: 'string', enum: STATUSES } } } },
  { name: 'runbook_get', description: 'Read one runbook with parameters, steps and gates; the role reads this as its operating manual.', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, version: { type: 'string' }, includeInactive: { type: 'boolean' } } } },
  { name: 'pit_stop_list', description: 'List Pit Stop environments and aligned resources.', inputSchema: { type: 'object', properties: { roleId: { type: 'string' }, status: { type: 'string' } } } },
  { name: 'pit_stop_create', description: 'Host-only: create a Pit Stop pairing a role, runbook and resources.', inputSchema: { type: 'object', required: ['name', 'roleId', 'runbookId'], properties: { name: { type: 'string' }, roleId: { type: 'string' }, runbookId: { type: 'string' }, resources: { type: 'array', items: { type: 'string' } } } } },
  { name: 'runbook_create', description: 'Host-only: create a DB-backed runbook. Endpoints are mandatory; every step names its endpoint, gate and plugin.', inputSchema: { type: 'object', required: ['id', 'name', 'version', 'roleId', 'roleVersion', 'purpose', 'readme', 'endpoints'], properties: { id: { type: 'string' }, name: { type: 'string' }, version: { type: 'string' }, roleId: { type: 'string' }, roleVersion: { type: 'string' }, purpose: { type: 'string' }, readme: { type: 'string' }, parameters: { type: 'array', items: { type: 'object' } }, steps: { type: 'array', items: { type: 'object' } }, gates: { type: 'array', items: { type: 'object' } }, endpoints: { type: 'array', items: { type: 'object' } } } } },
  { name: 'runbook_patch', description: 'Host-only: live-edit a runbook. Requires expectedRevision; a revision mismatch is refused. Endpoints are mandatory; parameters/steps/gates/endpoints replace the target version when supplied.', inputSchema: { type: 'object', required: ['id', 'expectedRevision'], properties: { id: { type: 'string' }, expectedRevision: { type: 'integer' }, name: { type: 'string' }, version: { type: 'string' }, roleId: { type: 'string' }, roleVersion: { type: 'string' }, status: { type: 'string', enum: STATUSES }, purpose: { type: 'string' }, readme: { type: 'string' }, parameters: { type: 'array', items: { type: 'object' } }, steps: { type: 'array', items: { type: 'object' } }, gates: { type: 'array', items: { type: 'object' } }, endpoints: { type: 'array', items: { type: 'object' } } } } },
]

export async function handleRunbookTool(env, name, args = {}, { hostAuthorized = false } = {}) {
  switch (name) {
    case 'runbook_list': return { ok: true, status: 200, runbooks: await listRunbooks(env, args) }
    case 'runbook_get': {
      const runbook = await getRunbook(env, args.id, args)
      return runbook ? { ok: true, status: 200, runbook } : { ok: false, status: 404, errors: ['runbook not found'] }
    }
    case 'pit_stop_list': return { ok: true, status: 200, pitStops: await listPitStops(env, args) }
    case 'pit_stop_create':
      if (!hostAuthorized) return { ok: false, status: 403, errors: ['Pit Stop creation is Host-only'] }
      return createPitStop(env, args, 'mcp')
    case 'runbook_create':
      if (!hostAuthorized) return { ok: false, status: 403, errors: ['runbook creation is Host-only'] }
      return createRunbook(env, args, 'mcp')
    case 'runbook_patch':
      if (!hostAuthorized) return { ok: false, status: 403, errors: ['runbook update is Host-only'] }
      return patchRunbook(env, args.id, args, 'mcp')
    default: return null
  }
}

export async function handleRunbookApi(request, env, url, { hostAuthorized = false } = {}) {
  const path = url.pathname.replace(/\/+$/, '') || '/'
  const body = ['POST', 'PATCH'].includes(request.method) ? await request.json().catch(() => ({})) : {}
  if (path === '/api/runbooks' && request.method === 'GET') {
    return { status: 200, body: { runbooks: await listRunbooks(env, { roleId: url.searchParams.get('roleId') ?? undefined, status: url.searchParams.get('status') ?? undefined }) } }
  }
  if (path === '/api/runbooks' && request.method === 'POST') {
    if (!hostAuthorized) return { status: 403, body: { error: 'Host-only', hint: 'x-host-token required' } }
    const result = await createRunbook(env, body, request.headers.get('x-actor') || 'api')
    return { status: result.status, body: result.ok ? result.runbook : { errors: result.errors } }
  }
  if (path === '/api/pit-stops' && request.method === 'GET') {
    return { status: 200, body: { pitStops: await listPitStops(env, { roleId: url.searchParams.get('roleId') ?? undefined, status: url.searchParams.get('status') ?? undefined }) } }
  }
  if (path === '/api/pit-stops' && request.method === 'POST') {
    if (!hostAuthorized) return { status: 403, body: { error: 'Host-only' } }
    const result = await createPitStop(env, body, request.headers.get('x-actor') || 'api')
    return { status: result.status, body: result.ok ? result.pitStop : { errors: result.errors } }
  }
  const match = path.match(/^\/api\/runbooks\/([^/]+)(\/events)?$/)
  if (match) {
    const id = decodeURIComponent(match[1]); const events = match[2]
    if (events && request.method === 'GET') return { status: 200, body: { events: await runbookEvents(env, id) } }
    if (!events && request.method === 'GET') {
      const runbook = await getRunbook(env, id, { version: url.searchParams.get('version') ?? undefined, includeInactive: url.searchParams.get('includeInactive') === 'true' })
      return runbook ? { status: 200, body: runbook } : { status: 404, body: { error: 'not found' } }
    }
    if (!events && request.method === 'PATCH') {
      if (!hostAuthorized) return { status: 403, body: { error: 'Host-only' } }
      const result = await patchRunbook(env, id, body, request.headers.get('x-actor') || 'api')
      return { status: result.status, body: result.ok ? result.runbook : { errors: result.errors } }
    }
  }
  return null
}
