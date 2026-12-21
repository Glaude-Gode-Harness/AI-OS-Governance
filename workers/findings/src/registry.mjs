/**
 * MCP registry (migration 0040) — the durable registry for skills/plugins/runbooks/routes/schemas,
 * addressable nodes, and immutable revisions. This is the #0 "deploy MCP structure for registries"
 * surface: agents resolve a real registry instead of a faked response.
 *
 * MCP tools: registry_search, registry_describe, registry_load, registry_register.
 * Reads need the outer bearer gate; register is agent-callable through the same gate.
 *
 * class_path is the owner's L1/L2/L3 hierarchy; scope isolates harness | ai_os | app.
 */
import { d1Adapter } from './board-api.mjs'
import { normalizeAddress, parseAddress } from './registry-address.mjs'

const SCOPES = Object.freeze(['harness', 'ai_os', 'app'])
const KINDS = Object.freeze(['skill', 'plugin', 'runbook', 'route', 'schema'])
const MAX_LIMIT = 200

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`
}

function nowIso() {
  return new Date().toISOString()
}

async function sha256Hex(text) {
  const data = new TextEncoder().encode(text)
  const digest = await crypto.subtle.digest('SHA-256', data)
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('')
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

function clampInt(value, fallback, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(Math.max(Math.floor(n), 0), max)
}

async function performSearch(db, args) {
  const where = []
  const params = []
  if (args.scope) { where.push('scope = ?'); params.push(args.scope) }
  if (args.class_path) { where.push("(class_path = ? OR class_path LIKE ? || '/%')"); params.push(args.class_path, args.class_path) }
  if (args.kind) { where.push('kind = ?'); params.push(args.kind) }
  if (args.status) { where.push('status = ?'); params.push(args.status) }
  if (args.q) {
    where.push('(name LIKE ? OR justification LIKE ? OR resource_ref LIKE ?)')
    const like = `%${args.q}%`
    params.push(like, like, like)
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const limit = clampInt(args.limit, 50, MAX_LIMIT)
  const offset = clampInt(args.offset, 0, 100000)

  const artifacts = await db.all(
    `SELECT id, scope, class_path, kind, name, revision, classification, resource_ref, path, justification, status, created_at, updated_at
     FROM registry_artifact ${clause} ORDER BY scope, class_path, name LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  )
  const nodeWhere = []
  const nodeParams = []
  if (args.scope) { nodeWhere.push('scope = ?'); nodeParams.push(args.scope) }
  if (args.class_path) { nodeWhere.push("(class_path = ? OR class_path LIKE ? || '/%')"); nodeParams.push(args.class_path, args.class_path) }
  if (args.kind) { nodeWhere.push('kind = ?'); nodeParams.push(args.kind) }
  if (args.q) {
    nodeWhere.push('(address LIKE ? OR path LIKE ? OR pointer LIKE ? OR symbol LIKE ?)')
    const like = `%${args.q}%`
    nodeParams.push(like, like, like, like)
  }
  const nodeClause = nodeWhere.length ? `WHERE ${nodeWhere.join(' AND ')}` : ''
  const nodes = await db.all(
    `SELECT id, address, scope, class_path, kind, path, pointer, symbol, line_start, line_end, content_sha, artifact_id, parent_id, repo_sha
     FROM registry_node ${nodeClause} ORDER BY scope, class_path, address LIMIT ? OFFSET ?`,
    [...nodeParams, limit, offset],
  )
  const reportWhere = []
  const reportParams = []
  if (args.status) { reportWhere.push('status = ?'); reportParams.push(args.status) }
  if (args.q) {
    reportWhere.push('(documentation LIKE ? OR provenance LIKE ? OR project_id LIKE ?)')
    const like = `%${args.q}%`
    reportParams.push(like, like, like)
  }
  const reportClause = reportWhere.length ? `WHERE ${reportWhere.join(' AND ')}` : ''
  const reports = await db.all(
    `SELECT id, project_id, artifact_id, status, documentation, recommendations, digest, provenance, created_at, updated_at
     FROM registry_report ${reportClause} ORDER BY project_id, updated_at DESC LIMIT ? OFFSET ?`,
    [...reportParams, limit, offset],
  )
  return { status: 200, body: { ok: true, artifacts, nodes, reports, limit, offset } }
}

async function performDescribe(db, args) {
  let artifact = null
  if (args.id) {
    artifact = await db.first('SELECT * FROM registry_artifact WHERE id = ?', [args.id])
  } else if (args.scope && args.kind && args.name) {
    artifact = await db.first('SELECT * FROM registry_artifact WHERE scope = ? AND kind = ? AND name = ?', [args.scope, args.kind, args.name])
  }
  if (!artifact) return { status: 404, body: { ok: false, error: 'artifact_not_found', id: args.id ?? null } }

  const revisions = await db.all('SELECT artifact_id, revision, content_sha, created_at, created_by FROM registry_artifact_revision WHERE artifact_id = ? ORDER BY revision DESC', [artifact.id])
  const nodes = await db.all('SELECT id, address, scope, class_path, kind, path, pointer, symbol, line_start, line_end, content_sha, parent_id, repo_sha FROM registry_node WHERE artifact_id = ? ORDER BY address', [artifact.id])
  const report = await db.first('SELECT * FROM registry_report WHERE artifact_id = ? ORDER BY updated_at DESC LIMIT 1', [artifact.id])

  return { status: 200, body: { ok: true, artifact, revisions, nodes, report: report ?? null } }
}

async function performLoad(db, args) {
  const artifactId = args.id
  if (!artifactId) return { status: 400, body: { ok: false, error: 'id_required' } }
  const artifact = await db.first('SELECT * FROM registry_artifact WHERE id = ?', [artifactId])
  if (!artifact) return { status: 404, body: { ok: false, error: 'artifact_not_found', id: artifactId } }

  let revision
  if (args.revision) {
    revision = await db.first('SELECT * FROM registry_artifact_revision WHERE artifact_id = ? AND revision = ?', [artifactId, args.revision])
  } else {
    revision = await db.first('SELECT * FROM registry_artifact_revision WHERE artifact_id = ? ORDER BY revision DESC LIMIT 1', [artifactId])
  }
  if (!revision) return { status: 404, body: { ok: false, error: 'revision_not_found', artifactId, revision: args.revision ?? null } }

  return { status: 200, body: { ok: true, artifact, revision } }
}

async function performRegister(db, args, actor) {
  const errors = []
  if (!args.scope || !SCOPES.includes(args.scope)) errors.push('scope required: harness|ai_os|app')
  if (!args.class_path || typeof args.class_path !== 'string' || args.class_path.split('/').length < 1) errors.push('class_path required (L1/L2/L3 path)')
  if (!args.kind || !KINDS.includes(args.kind)) errors.push('kind required: skill|plugin|runbook|route|schema')
  if (!args.name || typeof args.name !== 'string') errors.push('name required')
  if (!args.resource_ref || typeof args.resource_ref !== 'string') errors.push('resource_ref required')
  if (args.status !== undefined && args.status !== 'proposed') errors.push('status must be "proposed" — activation/retirement is review-gated, not agent-callable')
  if (errors.length) return { status: 400, body: { ok: false, error: 'invalid_register', errors } }

  const existing = await db.first('SELECT id FROM registry_artifact WHERE scope = ? AND kind = ? AND name = ?', [args.scope, args.kind, args.name])
  if (existing) return { status: 409, body: { ok: false, error: 'artifact_exists', id: existing.id } }

  const id = args.id ?? newId('reg')
  const at = nowIso()
  const classification = JSON.stringify(args.classification ?? {})
  await db.run(
    `INSERT INTO registry_artifact
       (id, scope, class_path, kind, name, revision, classification, resource_ref, path, justification, status, created_by, created_at, updated_at)
     VALUES (?,?,?,?,?,1,?,?,?,?,?,?,?,?)`,
    [id, args.scope, args.class_path, args.kind, args.name, classification,
      args.resource_ref, args.path ?? null, args.justification ?? null, 'proposed', actor ?? null, at, at],
  )

  if (args.body !== undefined) {
    const contentSha = args.content_sha ?? await sha256Hex(String(args.body))
    await db.run(
      `INSERT INTO registry_artifact_revision (artifact_id, revision, content_sha, body, created_at, created_by)
       VALUES (?,1,?,?,?,?)`,
      [id, contentSha, args.body === null ? null : String(args.body), at, actor ?? null],
    )
  }

  const created = await db.first('SELECT * FROM registry_artifact WHERE id = ?', [id])
  return { status: 201, body: { ok: true, artifact: created } }
}

export const REGISTRY_TOOLS = [
  {
    name: 'registry_search',
    description: 'Search the durable MCP registry: artifacts (skill/plugin/runbook/route/schema), addressable nodes, and project reports. Filters: scope (harness|ai_os|app), class_path (L1/L2/L3, prefix match), kind, status, q (name/justification/resource_ref LIKE). Returns artifacts, nodes and reports.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: [...SCOPES] },
        class_path: { type: 'string', description: 'L1/L2/L3 prefix, e.g. harness/registry' },
        kind: { type: 'string', enum: [...KINDS] },
        status: { type: 'string' },
        q: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT },
        offset: { type: 'integer', minimum: 0 },
      },
    },
  },
  {
    name: 'registry_describe',
    description: 'Describe one registry artifact (by id, or by scope+kind+name) with its immutable revisions, addressable nodes, and the linked project-review report.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Artifact id (reg_...).' },
        scope: { type: 'string', enum: [...SCOPES] },
        kind: { type: 'string', enum: [...KINDS] },
        name: { type: 'string' },
      },
    },
  },
  {
    name: 'registry_load',
    description: 'Load an artifact revision body (content) by artifact id and optional revision number (latest when omitted). Returns the artifact and the revision with content_sha.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Artifact id (reg_...).' },
        revision: { type: 'integer', minimum: 1 },
      },
    },
  },
  {
    name: 'registry_register',
    description: 'Register a project-review artifact into the durable registry (scope, class_path, kind, name, resource_ref, optional body + content_sha). Idempotent by (scope, kind, name). Returns the created artifact.',
    inputSchema: {
      type: 'object',
      required: ['scope', 'class_path', 'kind', 'name', 'resource_ref'],
      properties: {
        scope: { type: 'string', enum: [...SCOPES] },
        class_path: { type: 'string', description: 'L1/L2/L3 path, e.g. harness/registry/grant' },
        kind: { type: 'string', enum: [...KINDS] },
        name: { type: 'string' },
        resource_ref: { type: 'string', description: 'Where the artifact lives (repo path / resource id).' },
        path: { type: 'string', description: 'Repo-relative path when the artifact is a file.' },
        classification: { type: 'object', description: 'Memory-claims domains (domain/capability/architecture/rules/schema/routing).' },
        justification: { type: 'string' },
        status: { type: 'string', enum: ['proposed'], description: 'Always "proposed" on register; activation/retirement is review-gated.' },
        body: { type: 'string', description: 'Initial revision body (optional).' },
        content_sha: { type: 'string', description: 'SHA-256 of body (computed when omitted).' },
      },
    },
  },
]

export async function handleRegistryTool(env, name, args = {}, { db } = {}) {
  const adapter = db ?? d1Adapter(env.FINDINGS_DB)
  if (name === 'registry_search') {
    const result = await performSearch(adapter, args)
    return { ok: result.body.ok, status: result.status, ...result.body }
  }
  if (name === 'registry_describe') {
    const result = await performDescribe(adapter, args)
    return { ok: result.body.ok, status: result.status, ...result.body }
  }
  if (name === 'registry_load') {
    const result = await performLoad(adapter, args)
    return { ok: result.body.ok, status: result.status, ...result.body }
  }
  if (name === 'registry_register') {
    const result = await performRegister(adapter, args, 'mcp')
    return { ok: result.body.ok, status: result.status, ...result.body }
  }
  return { ok: false, status: 404, errors: [`unknown registry tool ${name}`] }
}

export function createRegistryApi() {
  return async function handle(request, env) {
    try {
      const url = new URL(request.url)
      const path = url.pathname.replace(/\/+$/, '') || '/'
      if (!path.startsWith('/api/registry')) return json(404, { ok: false, error: 'not_found' })
      const db = d1Adapter(env.FINDINGS_DB)
      const actor = request.headers.get('x-actor') ?? 'agent'

      if (request.method === 'GET' && path === '/api/registry') {
        const result = await performSearch(db, {
          scope: url.searchParams.get('scope'), class_path: url.searchParams.get('class_path'),
          kind: url.searchParams.get('kind'), status: url.searchParams.get('status'),
          q: url.searchParams.get('q'), limit: url.searchParams.get('limit'), offset: url.searchParams.get('offset'),
        })
        return json(result.status, result.body)
      }
      if (request.method === 'GET' && path.startsWith('/api/registry/')) {
        const id = decodeURIComponent(path.slice('/api/registry/'.length))
        const result = await performDescribe(db, { id })
        return json(result.status, result.body)
      }
      if (request.method === 'POST' && path === '/api/registry') {
        const body = await request.json().catch(() => null)
        const result = await performRegister(db, body ?? {}, actor)
        return json(result.status, result.body)
      }
      return json(404, { ok: false, error: 'not_found' })
    } catch (error) {
      return json(500, { ok: false, error: 'internal_error', message: error instanceof Error ? error.message : String(error) })
    }
  }
}

export { normalizeAddress, parseAddress }
