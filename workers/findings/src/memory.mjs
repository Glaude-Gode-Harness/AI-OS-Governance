// Memory settings, health-check records and append-only memory events.
// The Host is the writer for settings/health; the DB is the system of record.

import { now, newId } from './lib.mjs'

const SCOPES = ['global', 'project']

async function all(env, sql, ...params) {
  const { results } = await env.FINDINGS_DB.prepare(sql).bind(...params).all()
  return results ?? []
}
async function first(env, sql, ...params) {
  return (await all(env, sql, ...params))[0] ?? null
}
function parse(value, fallback) {
  try { return JSON.parse(value) } catch { return fallback }
}
function defaults(scope, projectId) {
  const health = {
    enabled: true,
    requireAgentsFile: true,
    alarmOnMissing: true,
    intervalSeconds: 60,
    projectAgentsPath: 'AGENTS.md',
    globalAgentsPath: '~/.dsh/AGENTS.md',
  }
  const memory = {
    enabled: true,
    mode: 'copy-on-write',
    allowReset: true,
    allowRebuild: true,
    allowAlter: true,
    ...(scope === 'project' ? { inherit: 'global' } : {}),
  }
  return { schema: 'memory_settings@1', scope, projectId, health, memory }
}
function settingRow(row, scope, projectId) {
  if (!row) return { ...defaults(scope, projectId), revision: 0, updatedAt: null, updatedBy: null, stored: false }
  return { ...parse(row.values_json, defaults(scope, projectId)), revision: Number(row.revision), updatedAt: row.updated_at, updatedBy: row.updated_by, stored: true }
}
function healthRows(rows) {
  return rows.map((r) => ({ name: r.check_name, status: r.status, detail: r.detail, path: r.path, checkedAt: r.checked_at }))
}

export async function getMemorySettings(env, { scope = 'global', projectId = 'race-team' } = {}) {
  if (!SCOPES.includes(scope)) return { ok: false, status: 400, errors: ['scope must be global|project'] }
  const row = await first(env, 'SELECT * FROM memory_settings WHERE scope=? AND project_id=?', scope, projectId)
  return { ok: true, status: 200, settings: settingRow(row, scope, projectId) }
}

export async function updateMemorySettings(env, input = {}, actor = 'host') {
  const scope = input.scope ?? 'global'
  const projectId = input.projectId ?? 'race-team'
  if (!SCOPES.includes(scope)) return { ok: false, status: 400, errors: ['scope must be global|project'] }
  if (!input.values || typeof input.values !== 'object' || Array.isArray(input.values)) return { ok: false, status: 400, errors: ['values must be an object'] }
  const existing = await first(env, 'SELECT * FROM memory_settings WHERE scope=? AND project_id=?', scope, projectId)
  const currentRevision = existing ? Number(existing.revision) : 0
  if (input.revision !== undefined && Number(input.revision) !== currentRevision) return { ok: false, status: 409, errors: [`revision conflict: expected ${currentRevision}`] }
  const base = existing ? parse(existing.values_json, defaults(scope, projectId)) : defaults(scope, projectId)
  const values = { ...base, ...input.values, schema: 'memory_settings@1', scope, projectId }
  const revision = currentRevision + 1
  const at = now()
  await env.FINDINGS_DB.batch([
    env.FINDINGS_DB.prepare('INSERT INTO memory_settings (scope, project_id, values_json, revision, updated_at, updated_by) VALUES (?,?,?,?,?,?) ON CONFLICT(scope, project_id) DO UPDATE SET values_json=excluded.values_json, revision=excluded.revision, updated_at=excluded.updated_at, updated_by=excluded.updated_by')
      .bind(scope, projectId, JSON.stringify(values), revision, at, actor),
    env.FINDINGS_DB.prepare('INSERT INTO memory_events (id, scope, project_id, action, detail, actor, at) VALUES (?,?,?,?,?,?,?)')
      .bind(newId('mev'), scope, projectId, input.action ?? 'update', JSON.stringify({ values, revision }), actor, at),
  ])
  return { ok: true, status: 200, settings: { ...values, revision, updatedAt: at, updatedBy: actor, stored: true } }
}

export async function recordMemoryHealth(env, input = {}, actor = 'host') {
  const scope = input.scope ?? 'project'
  const projectId = input.projectId ?? 'race-team'
  if (!SCOPES.includes(scope)) return { ok: false, status: 400, errors: ['scope must be global|project'] }
  if (!Array.isArray(input.checks)) return { ok: false, status: 400, errors: ['checks must be an array'] }
  const at = input.checkedAt ?? now()
  const statements = input.checks.map((check) => env.FINDINGS_DB.prepare('INSERT INTO memory_health (scope, project_id, check_name, status, detail, path, checked_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(scope, project_id, check_name) DO UPDATE SET status=excluded.status, detail=excluded.detail, path=excluded.path, checked_at=excluded.checked_at')
    .bind(scope, projectId, String(check.name), String(check.status), String(check.detail ?? ''), check.path ?? null, at))
  statements.push(env.FINDINGS_DB.prepare('INSERT INTO memory_events (id, scope, project_id, action, detail, actor, at) VALUES (?,?,?,?,?,?,?)')
    .bind(newId('mev'), scope, projectId, 'health', JSON.stringify({ status: input.status, checks: input.checks }), actor, at))
  await env.FINDINGS_DB.batch(statements)
  return { ok: true, status: 200, checks: healthRows(await all(env, 'SELECT * FROM memory_health WHERE scope=? AND project_id=? ORDER BY check_name', scope, projectId)), checkedAt: at }
}

export async function getMemoryHealth(env, { scope = 'project', projectId = 'race-team' } = {}) {
  const rows = await all(env, 'SELECT * FROM memory_health WHERE scope=? AND project_id=? ORDER BY check_name', scope, projectId)
  return { ok: true, status: 200, checks: healthRows(rows), checkedAt: rows[0]?.checked_at ?? null }
}

/**
 * Active document projection for the AGENTS.md digest gate. Reads the explicit
 * active head (document_projection_heads) and its immutable document revision
 * (document_projection_documents). Returns projection:null when no projection has
 * been activated yet — the caller then falls back to the D1 memory_settings prompt.
 * Read-only; bearer-authenticated like the other /api/memory reads.
 */
export async function getMemoryProjection(env, { targetPath = 'AGENTS.md', documentId = null } = {}) {
  const conditions = []
  const params = []
  if (documentId) { conditions.push('d.document_id = ?'); params.push(documentId) }
  if (targetPath) { conditions.push('d.target_path = ?'); params.push(targetPath) }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  const row = await first(env,
    `SELECT d.document_id, d.version, d.revision, d.target_path, d.format, d.source_type, d.content_sha256, d.content,
            d.status, d.source_refs_json, d.updated_at, h.updated_at AS activated_at
       FROM document_projection_heads h
       JOIN document_projection_documents d
         ON d.document_id = h.document_id AND d.version = h.active_version AND d.revision = h.active_revision
       ${where}
      ORDER BY h.updated_at DESC, d.document_id LIMIT 1`, ...params)
  if (!row) return { status: 200, body: { ok: true, projection: null } }
  return {
    status: 200,
    body: {
      ok: true,
      projection: {
        documentId: row.document_id,
        version: row.version,
        revision: Number(row.revision),
        targetPath: row.target_path,
        format: row.format,
        sourceType: row.source_type,
        contentSha256: row.content_sha256,
        content: row.content,
        status: row.status,
        sourceRefs: parse(row.source_refs_json, []),
        updatedAt: row.updated_at,
        activatedAt: row.activated_at,
      },
    },
  }
}


async function createMemoryRequest(env, input = {}, actor = 'host') {
  if (typeof input.request !== 'string' || !input.request.trim()) return { ok: false, status: 400, errors: ['request required'] }
  const scope = input.scope === 'global' ? 'global' : 'project'
  const projectId = input.projectId ?? 'race-team'
  const id = newId('mreq'); const at = now()
  await env.FINDINGS_DB.prepare('INSERT INTO memory_requests (id, scope, project_id, request, status, response, proposed_changes, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .bind(id, scope, projectId, input.request.trim(), 'pending', null, null, actor, at, at).run()
  return { ok: true, status: 201, request: await getMemoryRequest(env, id) }
}

export async function getMemoryRequest(env, id) {
  const row = await first(env, 'SELECT * FROM memory_requests WHERE id=?', id)
  if (!row) return null
  return { id: row.id, scope: row.scope, projectId: row.project_id, request: row.request, status: row.status, response: row.response, proposedChanges: parse(row.proposed_changes, null), createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at }
}

async function listMemoryRequests(env, { status } = {}) {
  const rows = await all(env, `SELECT * FROM memory_requests ${status ? 'WHERE status=?' : ''} ORDER BY created_at DESC LIMIT 100`, ...(status ? [status] : []))
  return rows.map(row => ({ id: row.id, scope: row.scope, projectId: row.project_id, request: row.request, status: row.status, response: row.response, proposedChanges: parse(row.proposed_changes, null), createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at }))
}

async function respondMemoryRequest(env, id, input = {}, actor = 'memory-agent') {
  const existing = await first(env, 'SELECT * FROM memory_requests WHERE id=?', id)
  if (!existing) return { ok: false, status: 404, errors: ['request not found'] }
  if (input.status !== undefined && !['answered', 'applied', 'rejected'].includes(input.status)) return { ok: false, status: 400, errors: ['status invalid'] }
  const status = input.status ?? 'answered'
  const at = now()
  await env.FINDINGS_DB.prepare('UPDATE memory_requests SET status=?, response=?, proposed_changes=?, updated_at=? WHERE id=?')
    .bind(status, input.response ?? null, JSON.stringify(input.proposedChanges ?? null), at, id).run()
  return { ok: true, status: 200, request: await getMemoryRequest(env, id) }
}


/** Read the watchdog projection: state, health alarms and recent events. */
export async function getWatchdogState(env, { projectId = 'race-team' } = {}) {
  const global = await getMemorySettings(env, { scope: 'global', projectId })
  const project = await getMemoryHealth(env, { scope: 'project', projectId })
  const wd = global.settings?.watchdog ?? { enabled: true, mode: 'monitor', strictness: 'moderate' }
  const alerts = (project.checks ?? []).filter(check => check.status === 'alarm')
  const recent = await all(env, "SELECT * FROM memory_events WHERE action IN ('watchdog','health') ORDER BY at DESC LIMIT 20")
  return {
    enabled: wd.enabled !== false,
    mode: wd.mode === 'enforce' ? 'enforce' : 'monitor',
    strictness: wd.strictness === 'strict' ? 'strict' : 'moderate',
    status: wd.enabled === false ? 'inactive' : wd.mode === 'enforce' ? 'enforcing' : 'monitoring',
    alertCount: alerts.length,
    alerts,
    checkedAt: project.checkedAt,
    events: recent.map(row => ({ id: row.id, action: row.action, at: row.at, detail: parse(row.detail, {}) })),
    projectId,
  }
}

/** Update one watchdog switch and record the event. */
export async function setWatchdogState(env, patch = {}, actor = 'api') {
  const settings = await getMemorySettings(env, { scope: 'global', projectId: 'race-team' })
  const current = settings.settings?.watchdog ?? { enabled: true, mode: 'monitor', strictness: 'moderate' }
  const next = {
    enabled: patch.enabled === undefined ? current.enabled !== false : patch.enabled === true,
    mode: patch.mode === 'enforce' ? 'enforce' : patch.mode === 'monitor' ? 'monitor' : (current.mode === 'enforce' ? 'enforce' : 'monitor'),
    strictness: patch.strictness === 'strict' ? 'strict' : patch.strictness === 'moderate' ? 'moderate' : (current.strictness === 'strict' ? 'strict' : 'moderate'),
  }
  const values = { ...(settings.settings ?? {}), watchdog: next, schema: 'memory_settings@1', scope: 'global', projectId: 'race-team' }
  const updated = await updateMemorySettings(env, { scope: 'global', projectId: 'race-team', values, revision: settings.settings?.revision, action: 'watchdog' }, actor)
  if (!updated.ok) return updated
  return { ok: true, status: 200, state: await getWatchdogState(env) }
}

/** Standard watchdog API: /watch_dog family, /check_status, /request_log, mode switches. */
export async function handleWatchdogApi(request, env, url) {
  const path = url.pathname.replace(/\/+$/, '') || '/'
  const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {}
  const read = async () => ({ status: 200, body: await getWatchdogState(env, { projectId: url.searchParams.get('projectId') ?? 'race-team' }) })
  if (path === '/watch_dog' && request.method === 'GET') return read()
  if (path === '/watch_dog/project' && request.method === 'GET') {
    const state = await getWatchdogState(env)
    return { status: 200, body: { projectId: state.projectId, checkedAt: state.checkedAt, alerts: state.alerts, health: await getMemoryHealth(env, { scope: 'project', projectId: state.projectId }) } }
  }
  if (path === '/check_status' && request.method === 'GET') return read()
  if (path === '/health_check' && request.method === 'GET') {
    return { status: 200, body: { ...(await getMemoryHealth(env, { scope: 'project', projectId: 'race-team' })), watchdog: await getWatchdogState(env) } }
  }
  if (path === '/request_log' && request.method === 'GET') {
    const state = await getWatchdogState(env)
    return { status: 200, body: { events: state.events, checkedAt: state.checkedAt } }
  }
  if (path === '/turn_on' && request.method === 'POST') return { status: 200, body: await setWatchdogState(env, { enabled: true }, 'watchdog') }
  if (path === '/turn_off' && request.method === 'POST') return { status: 200, body: await setWatchdogState(env, { enabled: false }, 'watchdog') }
  if (path === '/set_mode_enforcement' && request.method === 'POST') return { status: 200, body: await setWatchdogState(env, { mode: 'enforce' }, 'watchdog') }
  if (path === '/set_mode_monitor' && request.method === 'POST') return { status: 200, body: await setWatchdogState(env, { mode: 'monitor' }, 'watchdog') }
  if (path === '/set_strictness_strict' && request.method === 'POST') return { status: 200, body: await setWatchdogState(env, { strictness: 'strict' }, 'watchdog') }
  if (path === '/set_strictness_moderate' && request.method === 'POST') return { status: 200, body: await setWatchdogState(env, { strictness: 'moderate' }, 'watchdog') }
  return null
}

export const MEMORY_TOOLS = [
  { name: 'memory_settings_get', description: 'Read DB-backed memory settings for global or project scope.', inputSchema: { type: 'object', properties: { scope: { type: 'string', enum: SCOPES }, projectId: { type: 'string' } } } },
  { name: 'memory_settings_update', description: 'Host-only: update DB-backed memory settings with optimistic revision.', inputSchema: { type: 'object', required: ['values'], properties: { scope: { type: 'string', enum: SCOPES }, projectId: { type: 'string' }, revision: { type: 'integer' }, values: { type: 'object' }, action: { type: 'string' } } } },
  { name: 'owner_profile_get', description: 'Read the owner Round 0 profile from D1 memory settings.', inputSchema: { type: 'object', properties: {} } },
  { name: 'owner_profile_update', description: 'Host-only: merge owner Round 0 profile fields into D1 memory settings.', inputSchema: { type: 'object', required: ['profile'], properties: { profile: { type: 'object' } } } },
  { name: 'memory_health_get', description: 'Read the latest AGENTS.md and memory health checks.', inputSchema: { type: 'object', properties: { scope: { type: 'string', enum: SCOPES }, projectId: { type: 'string' } } } },
  { name: 'memory_request_create', description: 'Create a Memory Agent request; the Host UI queues it in D1.', inputSchema: { type: 'object', required: ['request'], properties: { scope: { type: 'string', enum: SCOPES }, projectId: { type: 'string' }, request: { type: 'string' } } } },
  { name: 'memory_request_list', description: 'Memory Agent: list pending/answered memory change requests.', inputSchema: { type: 'object', properties: { status: { type: 'string' } } } },
  { name: 'memory_request_get', description: 'Memory Agent: read one memory change request.', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } },
  { name: 'memory_request_respond', description: 'Memory Agent: explain and/or return proposed changes for a request.', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, status: { type: 'string' }, response: { type: 'string' }, proposedChanges: { type: 'object' } } } },
  { name: 'memory_health_record', description: 'Host-only: record a health check result; an alarm is stored, never silently dropped.', inputSchema: { type: 'object', required: ['checks', 'status'], properties: { scope: { type: 'string', enum: SCOPES }, projectId: { type: 'string' }, status: { type: 'string' }, checks: { type: 'array', items: { type: 'object' } } } } },
]

export async function handleMemoryTool(env, name, args = {}, { hostAuthorized = false } = {}) {
  switch (name) {
    case 'memory_settings_get': return getMemorySettings(env, args)
    case 'memory_settings_update':
      if (!hostAuthorized) return { ok: false, status: 403, errors: ['memory settings writes are Host-only'] }
      return updateMemorySettings(env, args, 'mcp-host')
    case 'owner_profile_get': {
      const settings = await getMemorySettings(env, { scope: 'global', projectId: 'race-team' })
      return { ok: true, status: 200, profile: settings.settings?.ownerProfile ?? null }
    }
    case 'owner_profile_update': {
      if (!hostAuthorized) return { ok: false, status: 403, errors: ['owner profile writes are Host-only'] }
      const current = await getMemorySettings(env, { scope: 'global', projectId: 'race-team' })
      if (!current.ok) return current
      const values = { ...(current.settings ?? {}), ownerProfile: { ...(current.settings?.ownerProfile ?? {}), ...(args.profile ?? {}), updatedAt: now() }, schema: 'memory_settings@1', scope: 'global', projectId: 'race-team' }
      return updateMemorySettings(env, { scope: 'global', projectId: 'race-team', values, revision: current.settings?.revision, action: 'owner-profile' }, 'mcp-host')
    }
    case 'memory_health_get': return getMemoryHealth(env, args)
    case 'memory_request_create': return createMemoryRequest(env, args, 'ui')
    case 'memory_request_list': return { ok: true, status: 200, requests: await listMemoryRequests(env, args) }
    case 'memory_request_get': {
      const request = await getMemoryRequest(env, args.id)
      return request ? { ok: true, status: 200, request } : { ok: false, status: 404, errors: ['request not found'] }
    }
    case 'memory_request_respond': return respondMemoryRequest(env, args.id, args)
    case 'memory_health_record':
      if (!hostAuthorized) return { ok: false, status: 403, errors: ['health records are Host-only'] }
      return recordMemoryHealth(env, args, 'mcp-host')
    default: return null
  }
}

export async function handleMemoryApi(request, env, url, { hostAuthorized = false } = {}) {
  const path = url.pathname.replace(/\/+$/, '') || '/'
  const body = ['POST', 'PUT', 'PATCH'].includes(request.method) && path.startsWith('/api/memory/') ? await request.json().catch(() => ({})) : {}
  if (path === '/api/memory/settings' && request.method === 'GET') {
    const result = await getMemorySettings(env, { scope: url.searchParams.get('scope') ?? 'global', projectId: url.searchParams.get('projectId') ?? 'race-team' })
    return { status: result.status, body: result.ok ? result.settings : { errors: result.errors } }
  }
  if (path === '/api/memory/settings' && request.method === 'PUT') {
    if (!hostAuthorized) return { status: 403, body: { error: 'Host-only', hint: 'x-host-token required' } }
    const result = await updateMemorySettings(env, body, request.headers.get('x-actor') ?? 'host')
    return { status: result.status, body: result.ok ? result.settings : { errors: result.errors } }
  }
  if (path === '/api/memory/requests' && request.method === 'GET') {
    return { status: 200, body: { requests: await listMemoryRequests(env, { status: url.searchParams.get('status') ?? undefined }) } }
  }
  if (path === '/api/memory/requests' && request.method === 'POST') {
    const result = await createMemoryRequest(env, body, request.headers.get('x-actor') ?? 'ui')
    return { status: result.status, body: result.ok ? result.request : { errors: result.errors } }
  }
  const requestMatch = path.match(/^\/api\/memory\/requests\/([^/]+)$/)
  if (requestMatch) {
    const id = decodeURIComponent(requestMatch[1])
    if (request.method === 'GET') {
      const request = await getMemoryRequest(env, id)
      return request ? { status: 200, body: request } : { status: 404, body: { error: 'not found' } }
    }
    if (request.method === 'PATCH') {
      if (!hostAuthorized) return { status: 403, body: { error: 'Host-only' } }
      const result = await respondMemoryRequest(env, id, body, request.headers.get('x-actor') ?? 'host')
      return { status: result.status, body: result.ok ? result.request : { errors: result.errors } }
    }
  }
  if (path === '/api/memory/health' && request.method === 'GET') {
    const result = await getMemoryHealth(env, { scope: url.searchParams.get('scope') ?? 'project', projectId: url.searchParams.get('projectId') ?? 'race-team' })
    return { status: result.status, body: result }
  }
  if (path === '/api/memory/projection' && request.method === 'GET') {
    return getMemoryProjection(env, {
      targetPath: url.searchParams.get('targetPath') ?? 'AGENTS.md',
      documentId: url.searchParams.get('documentId') || null,
    })
  }
  if (path === '/api/memory/health' && request.method === 'POST') {
    if (!hostAuthorized) return { status: 403, body: { error: 'Host-only' } }
    const result = await recordMemoryHealth(env, body, 'host')
    return { status: result.status, body: result.ok ? result : { errors: result.errors } }
  }
  return null
}
