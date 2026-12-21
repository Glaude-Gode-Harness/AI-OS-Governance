/**
 * Governed Harness-profile registry (migration 0038) — Worker fetch handler for
 * `/api/profile/*`.
 *
 * Mounted in src/index.mjs after the Worker bearer gate (Authorization: Bearer
 * FINDINGS_TOKEN), which runs first in index.mjs. Reads (GET) therefore require only the
 * bearer token like the other read routes; writes (POST) additionally require
 * `x-host-token` (Host-only — no agent self-write).
 *
 * D1 access uses the same adapter contract as board-api (`env.DB` = FINDINGS_DB). Allowed
 * values (role, host, lifecycle, health, port range, sha) are enforced here, NOT via CHECK
 * constraints, to keep D1 simple. All stored timestamps are UTC ISO instants.
 *
 * Routes (all JSON; camelCase; UTC ISO timestamps):
 *   GET  /api/profile/harness?user_id=&host=&lifecycle=&limit=&offset=
 *                                                list profiles (newest first) with each
 *                                                profile's current active port row
 *                                                (reserved|running) and latest run; filters
 *                                                by user_id (owner), NOT created_by.
 *   GET  /api/profile/harness/:id                one profile + port rows + recent runs.
 *   POST /api/profile/harness                    HOST-ONLY: register / update / retire.
 *   POST /api/profile/harness/:id/run            HOST-ONLY: insert a run observation and,
 *                                                when health='running', set the matching
 *                                                port row state='running'.
 *
 * Port allocation is insert-and-catch, never check-then-insert: the INSERT into
 * harness_profile_port hits the partial unique index `ux_profile_port_active` and the
 * resulting unique-violation is typed as `port_conflict` (409). The profile identity
 * UNIQUE(host, user_id, name) violation is typed `profile_conflict` (409). Updates use a
 * revision CAS and a mismatch is typed `cas_conflict` (409).
 */

import { d1Adapter } from './board-api.mjs'

const ROLES = Object.freeze(['admin', 'staging', 'dev', 'worker', 'advisor'])
const HOSTS = Object.freeze(['wsl', 'windows', 'macos'])
const LIFECYCLES = Object.freeze(['active', 'retired', 'superseded'])
const HEALTHS = Object.freeze(['healthy', 'failed', 'running', 'unknown'])
const ACTIVE_PORT_STATES = Object.freeze(['reserved', 'running'])
const MAX_LIMIT = 200
const DEFAULT_LIMIT = 50
const HEX40 = /^[0-9a-f]{40}$/

// Crockford base32 alphabet (ULID excludes I, L, O, U).
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

const json = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8' },
})
const fail = (status, error, extra = {}) => json(status, { error, ...extra })

/** 26-character monotonic ULID (48-bit millisecond timestamp + 80-bit randomness). */
function ulid(nowMs = Date.now()) {
  const time = BigInt(nowMs) & 0xffffffffffffn
  const bytes = new Uint8Array(10)
  crypto.getRandomValues(bytes)
  let rand = 0n
  for (let i = 0; i < 10; i += 1) rand = (rand << 8n) | BigInt(bytes[i])
  const value = (time << 80n) | rand
  let out = ''
  for (let i = 0; i < 26; i += 1) {
    const shift = 125 - i * 5
    out += CROCKFORD[Number((value >> BigInt(shift)) & 0x1fn)]
  }
  return out
}

function isNonEmptyString(value, max) {
  return typeof value === 'string' && value.trim().length >= 1 && value.trim().length <= max
}

function isSingleLine(value, max) {
  return typeof value === 'string' && value.length >= 1 && value.length <= max && !/[\r\n]/.test(value)
}

function isHex40(value) {
  return typeof value === 'string' && HEX40.test(value)
}

function isPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535
}

/** Distinguish the two unique-violation sources by constraint/column names. */
function classifyUniqueViolation(message = '') {
  const m = String(message).toLowerCase()
  if (m.includes('harness_profile_port') || m.includes('ux_profile_port_active')) return 'port_conflict'
  if (m.includes('harness_profile')) return 'profile_conflict'
  return null
}

function rowToProfile(row) {
  if (!row) return null
  return {
    id: row.id,
    userId: row.user_id ?? null,
    name: row.name,
    role: row.role,
    host: row.host,
    profileDir: row.profile_dir,
    desiredCheckoutPath: row.desired_checkout_path ?? null,
    desiredCheckoutSha: row.desired_checkout_sha ?? null,
    lifecycle: row.lifecycle,
    supersededBy: row.superseded_by ?? null,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revision: Number(row.revision),
  }
}

function rowToPort(row) {
  if (!row) return null
  return {
    id: row.id,
    profileId: row.profile_id,
    host: row.host,
    port: Number(row.port),
    state: row.state,
    reservedAt: row.reserved_at ?? null,
    releasedAt: row.released_at ?? null,
    updatedAt: row.updated_at ?? null,
  }
}

function rowToRun(row) {
  if (!row) return null
  return {
    id: row.id,
    profileId: row.profile_id,
    host: row.host ?? null,
    port: row.port === null || row.port === undefined ? null : Number(row.port),
    observedCheckoutPath: row.observed_checkout_path ?? null,
    observedCheckoutSha: row.observed_checkout_sha ?? null,
    health: row.health,
    startedAt: row.started_at ?? null,
    lastHeartbeatAt: row.last_heartbeat_at ?? null,
    endedAt: row.ended_at ?? null,
    error: row.error ?? null,
    createdAt: row.created_at,
  }
}

/** Validate a profile register/update/retire body. Returns { errors, value }. */
function validateProfileBody(body, { update = false } = {}) {
  const errors = []
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { errors: ['body must be an object'], value: null }

  const value = { ...body }

  if (update) {
    if (!isNonEmptyString(body.id, 128)) errors.push('id is required for update')
  }
  if (body.id !== undefined && !isNonEmptyString(body.id, 128)) errors.push('id must be a non-empty string')

  if (body.user_id !== undefined && !isNonEmptyString(body.user_id, 128)) errors.push('user_id must be a non-empty string')
  if (body.name !== undefined && !isSingleLine(body.name, 64)) errors.push('name must be a single line ≤64 chars')
  if (body.role !== undefined && !ROLES.includes(body.role)) errors.push(`role must be one of ${ROLES.join('|')}`)
  if (body.host !== undefined && !HOSTS.includes(body.host)) errors.push(`host must be one of ${HOSTS.join('|')}`)
  if (body.profile_dir !== undefined && !isNonEmptyString(body.profile_dir, 512)) errors.push('profile_dir must be a non-empty string')
  if (body.desired_checkout_path !== undefined && body.desired_checkout_path !== null && !isNonEmptyString(body.desired_checkout_path, 512)) errors.push('desired_checkout_path must be a string')
  if (body.desired_checkout_sha !== undefined && body.desired_checkout_sha !== null && !isHex40(body.desired_checkout_sha)) errors.push('desired_checkout_sha must be a 40-char hex sha')
  if (body.lifecycle !== undefined && !LIFECYCLES.includes(body.lifecycle)) errors.push(`lifecycle must be one of ${LIFECYCLES.join('|')}`)
  if (body.superseded_by !== undefined && body.superseded_by !== null && !isNonEmptyString(body.superseded_by, 128)) errors.push('superseded_by must be a non-empty string')
  if (body.port !== undefined && body.port !== null && !isPort(body.port)) errors.push('port must be an integer 1..65535')
  if (body.expectedRevision !== undefined && !(Number.isInteger(body.expectedRevision) && body.expectedRevision >= 1)) errors.push('expectedRevision must be a positive integer')

  if (!update) {
    for (const required of ['user_id', 'name', 'role', 'host', 'profile_dir']) {
      if (body[required] === undefined) errors.push(`${required} is required`)
    }
  } else if (body.expectedRevision === undefined) {
    errors.push('expectedRevision is required for update')
  }

  return { errors, value }
}

function desiredLifecycle(body, existing = null) {
  if (body.superseded_by) return 'superseded'
  if (body.lifecycle !== undefined) return body.lifecycle
  return existing?.lifecycle ?? 'active'
}

function insertProfileStmt(profile) {
  return {
    sql: `INSERT INTO harness_profile (
      id, user_id, name, role, host, profile_dir, desired_checkout_path, desired_checkout_sha,
      lifecycle, superseded_by, created_by, created_at, updated_at, revision
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    params: [
      profile.id, profile.user_id, profile.name, profile.role, profile.host, profile.profile_dir,
      profile.desired_checkout_path, profile.desired_checkout_sha, profile.lifecycle,
      profile.superseded_by, profile.created_by, profile.created_at, profile.updated_at,
      profile.revision,
    ],
  }
}

function insertPortStmt(port) {
  return {
    sql: `INSERT INTO harness_profile_port (id, profile_id, host, port, state, reserved_at, released_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?)`,
    params: [port.id, port.profile_id, port.host, port.port, port.state, port.reserved_at, port.released_at, port.updated_at],
  }
}

function releaseActivePortStmt(profileId, at) {
  return {
    sql: `UPDATE harness_profile_port SET state='released', released_at=?, updated_at=? WHERE profile_id=? AND state IN ('reserved','running')`,
    params: [at, at, profileId],
  }
}

function upsertRunningPortStmt(profileId, host, port, at) {
  return {
    sql: `UPDATE harness_profile_port SET state='running', updated_at=? WHERE profile_id=? AND port=? AND state IN ('reserved','running')`,
    params: [at, profileId, port],
  }
}

function insertRunningPortStmt(port) {
  return {
    sql: `INSERT INTO harness_profile_port (id, profile_id, host, port, state, reserved_at, released_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?)`,
    params: [port.id, port.profile_id, port.host, port.port, port.state, port.reserved_at, port.released_at, port.updated_at],
  }
}

function insertRunStmt(run) {
  return {
    sql: `INSERT INTO harness_profile_run (
      id, profile_id, host, port, observed_checkout_path, observed_checkout_sha,
      health, started_at, last_heartbeat_at, ended_at, error, created_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    params: [
      run.id, run.profile_id, run.host, run.port, run.observed_checkout_path,
      run.observed_checkout_sha, run.health, run.started_at, run.last_heartbeat_at,
      run.ended_at, run.error, run.created_at,
    ],
  }
}

async function getProfile(db, id) {
  return db.first('SELECT * FROM harness_profile WHERE id = ?', [id])
}

async function listProfiles(db, { userId, host, lifecycle, limit, offset }) {
  const where = []
  const params = []
  if (userId !== undefined && userId !== null && userId !== '') { where.push('user_id = ?'); params.push(userId) }
  if (host !== undefined && host !== null && host !== '') { where.push('host = ?'); params.push(host) }
  if (lifecycle !== undefined && lifecycle !== null && lifecycle !== '') { where.push('lifecycle = ?'); params.push(lifecycle) }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const rows = await db.all(
    `SELECT * FROM harness_profile ${clause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  )
  const total = await db.first(`SELECT COUNT(*) AS n FROM harness_profile ${clause}`, params)
  return { rows, count: Number(total?.n ?? rows.length) }
}

/** One profile's list projection: profile row + current active port + latest run. */
async function hydrateProfile(db, row) {
  const activePort = await db.first(
    `SELECT * FROM harness_profile_port WHERE profile_id = ? AND state IN ('reserved','running') ORDER BY reserved_at DESC, updated_at DESC LIMIT 1`,
    [row.id],
  )
  const latestRun = await db.first(
    'SELECT * FROM harness_profile_run WHERE profile_id = ? ORDER BY created_at DESC, id DESC LIMIT 1',
    [row.id],
  )
  return { ...rowToProfile(row), activePort: rowToPort(activePort), latestRun: rowToRun(latestRun) }
}

/** One profile's detail projection: profile row + port rows + recent runs. */
async function profileDetail(db, row) {
  const ports = await db.all(
    'SELECT * FROM harness_profile_port WHERE profile_id = ? ORDER BY reserved_at DESC, id DESC',
    [row.id],
  )
  const runs = await db.all(
    'SELECT * FROM harness_profile_run WHERE profile_id = ? ORDER BY created_at DESC, id DESC LIMIT 50',
    [row.id],
  )
  return { profile: rowToProfile(row), ports: ports.map(rowToPort), runs: runs.map(rowToRun) }
}

export function createProfileApi() {
  return async function handle(request, env) {
    try {
      const url = new URL(request.url)
      const path = url.pathname.replace(/\/+$/, '') || '/'
      if (!path.startsWith('/api/profile/')) return fail(404, 'not_found')

      const hostOk = Boolean(env?.HOST_TOKEN) && request.headers.get('x-host-token') === env.HOST_TOKEN
      const db = env.PROFILE_DB_ADAPTER ?? d1Adapter(env.DB)

      // GET /api/profile/harness (list) and /api/profile/harness/:id (get) are reads.
      if (request.method === 'GET' && path === '/api/profile/harness') {
        const limit = Math.min(MAX_LIMIT, Math.max(1, Number(url.searchParams.get('limit') ?? DEFAULT_LIMIT) || DEFAULT_LIMIT))
        const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0) || 0)
        const { rows, count } = await listProfiles(db, {
          userId: url.searchParams.get('user_id'),
          host: url.searchParams.get('host'),
          lifecycle: url.searchParams.get('lifecycle'),
          limit,
          offset,
        })
        const profiles = []
        for (const row of rows) profiles.push(await hydrateProfile(db, row))
        return json(200, { ok: true, profiles, count, limit, offset })
      }

      if (request.method === 'GET' && path.startsWith('/api/profile/harness/')) {
        const id = decodeURIComponent(path.slice('/api/profile/harness/'.length))
        if (!id) return fail(400, 'validation_failed', { errors: ['id is required'] })
        const row = await getProfile(db, id)
        if (!row) return fail(404, 'not_found')
        const detail = await profileDetail(db, row)
        return json(200, { ok: true, ...detail })
      }

      if (request.method === 'POST' && path === '/api/profile/harness') {
        if (!hostOk) return fail(403, 'host_token_required')
        const body = await request.json().catch(() => null)
        const update = Boolean(body && body.id)
        const { errors } = validateProfileBody(body, { update })
        if (errors.length) return fail(400, 'validation_failed', { errors })

        const at = new Date().toISOString()

        if (update) {
          return updateProfile(db, body, at)
        }
        return createProfile(db, body, at, request)
      }

      const runMatch = path.match(/^\/api\/profile\/harness\/([^/]+)\/run$/)
      if (request.method === 'POST' && runMatch) {
        if (!hostOk) return fail(403, 'host_token_required')
        const id = decodeURIComponent(runMatch[1])
        const row = await getProfile(db, id)
        if (!row) return fail(404, 'not_found')
        const at = new Date().toISOString()
        const body = await request.json().catch(() => null)
        if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(400, 'validation_failed', { errors: ['body must be an object'] })
        if (!HEALTHS.includes(body.health)) return fail(400, 'validation_failed', { errors: [`health must be one of ${HEALTHS.join('|')}`] })
        if (body.port !== undefined && body.port !== null && !isPort(body.port)) return fail(400, 'validation_failed', { errors: ['port must be an integer 1..65535'] })
        if (body.observed_checkout_sha !== undefined && body.observed_checkout_sha !== null && !isHex40(body.observed_checkout_sha)) return fail(400, 'validation_failed', { errors: ['observed_checkout_sha must be a 40-char hex sha'] })

        const runId = ulid()
        const run = {
          id: runId,
          profile_id: id,
          host: row.host ?? null,
          port: body.port ?? null,
          observed_checkout_path: body.observed_checkout_path ?? null,
          observed_checkout_sha: body.observed_checkout_sha ?? null,
          health: body.health,
          started_at: body.started_at ?? null,
          last_heartbeat_at: body.last_heartbeat_at ?? null,
          ended_at: body.ended_at ?? null,
          error: body.error ?? null,
          created_at: at,
        }
        const statements = [insertRunStmt(run)]
        if (body.health === 'running' && body.port !== undefined && body.port !== null) {
          statements.push(upsertRunningPortStmt(id, row.host, body.port, at))
        }
        await db.batch(statements)
        // If health='running' but no reserved/running row matched the port yet, allocate one.
        if (body.health === 'running' && body.port !== undefined && body.port !== null) {
          const existing = await db.first(
            `SELECT id FROM harness_profile_port WHERE profile_id = ? AND port = ? AND state = 'running'`,
            [id, body.port],
          )
          if (!existing) {
            try {
              await db.batch([insertRunningPortStmt({
                id: ulid(), profile_id: id, host: row.host, port: body.port, state: 'running',
                reserved_at: at, released_at: null, updated_at: at,
              })])
            } catch (error) {
              const conflict = classifyUniqueViolation(error?.message)
              if (conflict) return fail(409, conflict)
              throw error
            }
          }
        }
        return json(201, { ok: true, runId, run: rowToRun(run) })
      }

      return fail(404, 'not_found')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return json(500, { ok: false, error: 'internal_error', message })
    }
  }
}

async function createProfile(db, body, at, request) {
  const lifecycle = desiredLifecycle(body)
  const id = ulid()
  const profile = {
    id,
    user_id: body.user_id.trim(),
    name: body.name.trim(),
    role: body.role,
    host: body.host,
    profile_dir: body.profile_dir.trim(),
    desired_checkout_path: body.desired_checkout_path ?? null,
    desired_checkout_sha: body.desired_checkout_sha ?? null,
    lifecycle,
    superseded_by: body.superseded_by ?? null,
    created_by: request.headers.get('x-actor') ?? 'host',
    created_at: at,
    updated_at: at,
    revision: 1,
  }
  const statements = [insertProfileStmt(profile)]
  if (body.port !== undefined && body.port !== null && lifecycle === 'active') {
    statements.push(insertPortStmt({
      id: ulid(), profile_id: id, host: body.host, port: body.port, state: 'reserved',
      reserved_at: at, released_at: null, updated_at: at,
    }))
  }
  try {
    await db.batch(statements)
  } catch (error) {
    const conflict = classifyUniqueViolation(error?.message)
    if (conflict) return fail(409, conflict)
    throw error
  }
  const created = await getProfile(db, id)
  const activePort = await db.first(
    `SELECT * FROM harness_profile_port WHERE profile_id = ? AND state IN ('reserved','running') ORDER BY reserved_at DESC, updated_at DESC LIMIT 1`,
    [id],
  )
  return json(201, { ok: true, profile: { ...rowToProfile(created), activePort: rowToPort(activePort) } })
}

async function updateProfile(db, body, at) {
  const existing = await getProfile(db, body.id)
  if (!existing) return fail(404, 'not_found')
  if (body.expectedRevision !== Number(existing.revision)) return fail(409, 'cas_conflict')

  const lifecycle = desiredLifecycle(body, existing)
  const next = {
    id: existing.id,
    user_id: body.user_id !== undefined ? body.user_id.trim() : existing.user_id,
    name: body.name !== undefined ? body.name.trim() : existing.name,
    role: body.role !== undefined ? body.role : existing.role,
    host: body.host !== undefined ? body.host : existing.host,
    profile_dir: body.profile_dir !== undefined ? body.profile_dir.trim() : existing.profile_dir,
    desired_checkout_path: body.desired_checkout_path !== undefined ? body.desired_checkout_path : existing.desired_checkout_path,
    desired_checkout_sha: body.desired_checkout_sha !== undefined ? body.desired_checkout_sha : existing.desired_checkout_sha,
    lifecycle,
    superseded_by: body.superseded_by !== undefined ? body.superseded_by : existing.superseded_by,
    created_by: existing.created_by,
    created_at: existing.created_at,
    updated_at: at,
    revision: Number(existing.revision) + 1,
  }

  const statements = [{
    sql: `UPDATE harness_profile SET
      user_id=?, name=?, role=?, host=?, profile_dir=?, desired_checkout_path=?,
      desired_checkout_sha=?, lifecycle=?, superseded_by=?, updated_at=?, revision=?
      WHERE id=? AND revision=?`,
    params: [
      next.user_id, next.name, next.role, next.host, next.profile_dir, next.desired_checkout_path,
      next.desired_checkout_sha, next.lifecycle, next.superseded_by, next.updated_at,
      next.revision, existing.id, Number(existing.revision),
    ],
  }]
  // Retiring (or superseding) a profile releases its active port so the (host, port) slot
  // becomes reusable. A port supplied on a still-active profile allocates a fresh row.
  if (lifecycle !== 'active') {
    statements.push(releaseActivePortStmt(existing.id, at))
  } else if (body.port !== undefined && body.port !== null) {
    // Releasing before inserting keeps the (host, port) slot consistent and avoids a
    // profile accumulating multiple active port rows when its port changes on update.
    statements.push(releaseActivePortStmt(existing.id, at))
    statements.push(insertPortStmt({
      id: ulid(), profile_id: existing.id, host: next.host, port: body.port, state: 'reserved',
      reserved_at: at, released_at: null, updated_at: at,
    }))
  }

  try {
    await db.batch(statements)
  } catch (error) {
    const conflict = classifyUniqueViolation(error?.message)
    if (conflict) return fail(409, conflict)
    throw error
  }

  const updated = await getProfile(db, existing.id)
  const activePort = await db.first(
    `SELECT * FROM harness_profile_port WHERE profile_id = ? AND state IN ('reserved','running') ORDER BY reserved_at DESC, updated_at DESC LIMIT 1`,
    [existing.id],
  )
  return json(200, { ok: true, profile: { ...rowToProfile(updated), activePort: rowToPort(activePort) } })
}

/**
 * Read-only MCP tools over the harness-profile registry. These mirror the HTTP
 * GET handlers' field names (list: `profiles` with `activePort`/`latestRun`;
 * get: `profile` + `ports` + `runs`) but never require `x-host-token`: the
 * outer `/mcp` bearer gate is the only auth, and these tools never write.
 */
export const PROFILE_TOOLS = [
  {
    name: 'harness_profile_list',
    description: 'Read-only live-D1 read of the governed Harness-profile registry: list harness_profile rows with each profile\'s current active (reserved|running) port row and its latest run. Filters by user_id (owner, not created_by), host and lifecycle; slices to limit (default 50, max 200) and offset (default 0). Returns {profiles, total, limit, offset}. Read-only (bearer gate only, no x-host-token); no writes.',
    inputSchema: {
      type: 'object',
      properties: {
        user_id: { type: 'string', description: 'Exact owner user_id filter (NOT created_by).' },
        host: { type: 'string', enum: [...HOSTS], description: 'Exact host filter (wsl|windows|macos).' },
        lifecycle: { type: 'string', enum: [...LIFECYCLES], description: 'Exact lifecycle filter (active|retired|superseded).' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum profiles returned (default 50, max 200).' },
        offset: { type: 'integer', minimum: 0, description: 'Zero-based page offset (default 0).' },
      },
    },
  },
  {
    name: 'harness_profile_get',
    description: 'Read-only live-D1 read of the governed Harness-profile registry: get one harness_profile row with its port rows and recent runs (latest 50). Returns {profile, ports, runs}. Read-only (bearer gate only, no x-host-token); no writes.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Profile id (ULID).' },
      },
    },
  },
]

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

export async function handleProfileTool(env, name, args = {}, { db } = {}) {
  const adapter = db ?? d1Adapter(env.FINDINGS_DB)

  if (name === 'harness_profile_list') {
    if (!isPlainObject(args)) return { ok: false, status: 400, error: 'validation_failed', errors: ['arguments must be an object'] }
    if (args.user_id !== undefined && args.user_id !== null && args.user_id !== '' && !isNonEmptyString(args.user_id, 128)) return { ok: false, status: 400, error: 'validation_failed', errors: ['user_id must be a non-empty string'] }
    if (args.host !== undefined && args.host !== null && args.host !== '' && !HOSTS.includes(args.host)) return { ok: false, status: 400, error: 'validation_failed', errors: [`host must be one of ${HOSTS.join('|')}`] }
    if (args.lifecycle !== undefined && args.lifecycle !== null && args.lifecycle !== '' && !LIFECYCLES.includes(args.lifecycle)) return { ok: false, status: 400, error: 'validation_failed', errors: [`lifecycle must be one of ${LIFECYCLES.join('|')}`] }
    if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > MAX_LIMIT)) return { ok: false, status: 400, error: 'validation_failed', errors: [`limit must be an integer between 1 and ${MAX_LIMIT}`] }
    if (args.offset !== undefined && (!Number.isInteger(args.offset) || args.offset < 0)) return { ok: false, status: 400, error: 'validation_failed', errors: ['offset must be an integer >= 0'] }

    const limit = args.limit ?? DEFAULT_LIMIT
    const offset = args.offset ?? 0
    const { rows, count } = await listProfiles(adapter, {
      userId: args.user_id ? String(args.user_id).trim() : undefined,
      host: args.host || undefined,
      lifecycle: args.lifecycle || undefined,
      limit,
      offset,
    })
    const profiles = []
    for (const row of rows) profiles.push(await hydrateProfile(adapter, row))
    return { ok: true, status: 200, profiles, total: count, limit, offset }
  }

  if (name === 'harness_profile_get') {
    if (!isPlainObject(args)) return { ok: false, status: 400, error: 'validation_failed', errors: ['arguments must be an object'] }
    if (!isNonEmptyString(args.id, 128)) return { ok: false, status: 400, error: 'validation_failed', errors: ['id is required (non-empty string)'] }
    const id = String(args.id).trim()
    const row = await getProfile(adapter, id)
    if (!row) return { ok: false, status: 404, error: 'not_found' }
    const detail = await profileDetail(adapter, row)
    return { ok: true, status: 200, ...detail }
  }

  return { ok: false, status: 404, errors: [`unknown tool ${name}`] }
}
