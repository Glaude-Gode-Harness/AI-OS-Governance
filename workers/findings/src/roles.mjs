// Reusable role definitions and components. A role can be extended or trimmed
// without editing code: components are data rows with active/version flags.

import { now, newId } from './lib.mjs'

const COMPONENT_TYPES = ['goal', 'task', 'value', 'lap0', 'fallback', 'responsibility', 'input', 'output', 'gate', 'tool', 'policy', 'metric', 'prompt_section']
const STATUSES = ['active', 'retired']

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
function roleRow(row) {
  if (!row) return null
  return { id: row.id, name: row.name, version: row.version, status: row.status, purpose: row.purpose, promptClass: row.prompt_class, reportsTo: row.reports_to, createdAt: row.created_at, updatedAt: row.updated_at }
}
function componentRow(row) {
  return { id: row.id, roleId: row.role_id, roleVersion: row.role_version, type: row.component_type, key: row.key, value: parse(row.value, row.value), required: Boolean(row.required), ordinal: Number(row.ordinal), active: Boolean(row.active), createdAt: row.created_at, updatedAt: row.updated_at }
}

export async function listRoles(env, { status } = {}) {
  const rows = await all(env, `SELECT * FROM roles ${status ? 'WHERE status=?' : ''} ORDER BY name`, ...(status ? [status] : []))
  return rows.map(roleRow)
}

export async function getRole(env, id, { version, includeInactive = false } = {}) {
  const role = await first(env, 'SELECT * FROM roles WHERE id=?', id)
  if (!role) return null
  const v = version ?? role.version
  const components = await all(env, `SELECT * FROM role_components WHERE role_id=? AND role_version=?${includeInactive ? '' : ' AND active=1'} ORDER BY ordinal, key`, id, v)
  return { ...roleRow(role), components: components.map(componentRow) }
}

export async function createRole(env, input = {}) {
  if (!/^rt\/[a-z0-9-]+$/.test(input.id ?? '')) return { ok: false, status: 400, errors: ['id must look like rt/<slug>'] }
  if (typeof input.name !== 'string' || !input.name.trim()) return { ok: false, status: 400, errors: ['name required'] }
  if (typeof input.purpose !== 'string' || !input.purpose.trim()) return { ok: false, status: 400, errors: ['purpose required'] }
  if (await first(env, 'SELECT id FROM roles WHERE id=?', input.id)) return { ok: false, status: 409, errors: [`role ${input.id} exists`] }
  const at = now()
  await env.FINDINGS_DB.prepare('INSERT INTO roles (id, name, version, status, purpose, prompt_class, reports_to, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .bind(input.id, input.name.trim(), input.version ?? '2026-12', input.status ?? 'active', input.purpose.trim(), input.promptClass ?? null, input.reportsTo ?? null, at, at).run()
  return { ok: true, status: 201, role: await getRole(env, input.id) }
}

export async function updateRole(env, id, patch = {}) {
  const role = await first(env, 'SELECT * FROM roles WHERE id=?', id)
  if (!role) return { ok: false, status: 404, errors: ['role not found'] }
  if (patch.status && !STATUSES.includes(patch.status)) return { ok: false, status: 400, errors: ['status invalid'] }
  const at = now()
  await env.FINDINGS_DB.prepare('UPDATE roles SET name=?, version=?, status=?, purpose=?, prompt_class=?, reports_to=?, updated_at=? WHERE id=?')
    .bind(patch.name ?? role.name, patch.version ?? role.version, patch.status ?? role.status, patch.purpose ?? role.purpose, patch.promptClass ?? role.prompt_class, patch.reportsTo ?? role.reports_to, at, id).run()
  return { ok: true, status: 200, role: await getRole(env, id) }
}

export async function addRoleComponent(env, roleId, input = {}) {
  const role = await first(env, 'SELECT * FROM roles WHERE id=?', roleId)
  if (!role) return { ok: false, status: 404, errors: ['role not found'] }
  if (!COMPONENT_TYPES.includes(input.type)) return { ok: false, status: 400, errors: [`type must be one of ${COMPONENT_TYPES.join(', ')}`] }
  if (typeof input.key !== 'string' || !input.key.trim()) return { ok: false, status: 400, errors: ['key required'] }
  if (input.value === undefined) return { ok: false, status: 400, errors: ['value required'] }
  const version = input.roleVersion ?? role.version
  const existing = await first(env, 'SELECT id, active FROM role_components WHERE role_id=? AND role_version=? AND component_type=? AND key=?', roleId, version, input.type, input.key)
  const at = now()
  if (existing) {
    if (existing.active) return { ok: false, status: 409, errors: ['component already exists; retire it before re-adding'] }
    // Reactivate the retired row with the new value. This is the DB-driven rule
    // update path: retire a rule, then re-add the same key to bring it back with
    // the corrected content. A hard delete would lose the history.
    await env.FINDINGS_DB.prepare('UPDATE role_components SET value=?, required=?, ordinal=?, active=1, updated_at=? WHERE id=?')
      .bind(JSON.stringify(input.value), input.required === false ? 0 : 1, Number(input.ordinal ?? 0), at, existing.id).run()
    return { ok: true, status: 200, reactivated: existing.id, role: await getRole(env, roleId, { version }) }
  }
  const id = newId('rcomp')
  await env.FINDINGS_DB.prepare('INSERT INTO role_components (id, role_id, role_version, component_type, key, value, required, ordinal, active, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .bind(id, roleId, version, input.type, input.key.trim(), JSON.stringify(input.value), input.required === false ? 0 : 1, Number(input.ordinal ?? 0), 1, at, at).run()
  return { ok: true, status: 201, role: await getRole(env, roleId, { version }) }
}

export async function removeRoleComponent(env, roleId, componentId) {
  const component = await first(env, 'SELECT * FROM role_components WHERE id=? AND role_id=?', componentId, roleId)
  if (!component) return { ok: false, status: 404, errors: ['component not found'] }
  await env.FINDINGS_DB.prepare('UPDATE role_components SET active=0, updated_at=? WHERE id=?').bind(now(), componentId).run()
  return { ok: true, status: 200, removed: componentId, role: await getRole(env, roleId, { version: component.role_version, includeInactive: true }) }
}

export const ROLE_TOOLS = [
  { name: 'role_list', description: 'List reusable role definitions.', inputSchema: { type: 'object', properties: { status: { type: 'string', enum: STATUSES } } } },
  { name: 'role_get', description: 'Read a role with its active components; optional version includes retired components.', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, version: { type: 'string' }, includeInactive: { type: 'boolean' } } } },
  { name: 'role_create', description: 'Host-only: create a reusable role definition.', inputSchema: { type: 'object', required: ['id', 'name', 'purpose'], properties: { id: { type: 'string' }, name: { type: 'string' }, version: { type: 'string' }, purpose: { type: 'string' }, promptClass: { type: 'string' }, reportsTo: { type: 'string' } } } },
  { name: 'role_update', description: 'Host-only: update role name/version/purpose/status/reporting line.', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, name: { type: 'string' }, version: { type: 'string' }, status: { type: 'string', enum: STATUSES }, purpose: { type: 'string' }, promptClass: { type: 'string' }, reportsTo: { type: 'string' } } } },
  { name: 'role_component_add', description: 'Host-only: add a responsibility/input/output/gate/tool/policy/prompt section to a role.', inputSchema: { type: 'object', required: ['roleId', 'type', 'key', 'value'], properties: { roleId: { type: 'string' }, roleVersion: { type: 'string' }, type: { type: 'string', enum: COMPONENT_TYPES }, key: { type: 'string' }, value: {}, required: { type: 'boolean' }, ordinal: { type: 'integer' } } } },
  { name: 'role_component_remove', description: 'Host-only: retire a role component without deleting its history.', inputSchema: { type: 'object', required: ['roleId', 'componentId'], properties: { roleId: { type: 'string' }, componentId: { type: 'string' } } } },
]

export async function handleRoleTool(env, name, args = {}, { hostAuthorized = false } = {}) {
  switch (name) {
    case 'role_list': return { ok: true, status: 200, roles: await listRoles(env, args) }
    case 'role_get': {
      const role = await getRole(env, args.id, args)
      return role ? { ok: true, status: 200, role } : { ok: false, status: 404, errors: ['role not found'] }
    }
    case 'role_create':
      if (!hostAuthorized) return { ok: false, status: 403, errors: ['role creation is Host-only'] }
      return createRole(env, args)
    case 'role_update':
      if (!hostAuthorized) return { ok: false, status: 403, errors: ['role update is Host-only'] }
      return updateRole(env, args.id, args)
    case 'role_component_add':
      if (!hostAuthorized) return { ok: false, status: 403, errors: ['role component add is Host-only'] }
      return addRoleComponent(env, args.roleId, args)
    case 'role_component_remove':
      if (!hostAuthorized) return { ok: false, status: 403, errors: ['role component remove is Host-only'] }
      return removeRoleComponent(env, args.roleId, args.componentId)
    default: return null
  }
}

export async function handleRoleApi(request, env, url, { hostAuthorized = false } = {}) {
  const path = url.pathname.replace(/\/+$/, '') || '/'
  const body = ['POST', 'PATCH'].includes(request.method) && path.startsWith('/api/roles') ? await request.json().catch(() => ({})) : {}
  if (path === '/api/roles' && request.method === 'GET') return { status: 200, body: { roles: await listRoles(env, { status: url.searchParams.get('status') ?? undefined }) } }
  if (path === '/api/roles' && request.method === 'POST') {
    if (!hostAuthorized) return { status: 403, body: { error: 'Host-only', hint: 'x-host-token required' } }
    const result = await createRole(env, body); return { status: result.status, body: result.ok ? result.role : { errors: result.errors } }
  }
  const roleMatch = path.match(/^\/api\/roles\/([^/]+)(\/components(?:\/([^/]+))?)?$/)
  if (roleMatch) {
    const id = decodeURIComponent(roleMatch[1]); const comp = roleMatch[2]; const compId = roleMatch[3]
    if (!comp && request.method === 'GET') {
      const role = await getRole(env, id, { version: url.searchParams.get('version') ?? undefined, includeInactive: url.searchParams.get('includeInactive') === 'true' })
      return role ? { status: 200, body: role } : { status: 404, body: { error: 'not found' } }
    }
    if (!comp && request.method === 'PATCH') {
      if (!hostAuthorized) return { status: 403, body: { error: 'Host-only' } }
      const result = await updateRole(env, id, body); return { status: result.status, body: result.ok ? result.role : { errors: result.errors } }
    }
    if (comp && !compId && request.method === 'POST') {
      if (!hostAuthorized) return { status: 403, body: { error: 'Host-only' } }
      const result = await addRoleComponent(env, id, body); return { status: result.status, body: result.ok ? result.role : { errors: result.errors } }
    }
    if (compId && request.method === 'DELETE') {
      if (!hostAuthorized) return { status: 403, body: { error: 'Host-only' } }
      const result = await removeRoleComponent(env, id, decodeURIComponent(compId)); return { status: result.status, body: result }
    }
  }
  return null
}
