/**
 * Relay propose API (migration 0054) — the single write surface an outside agent needs.
 *
 * Mounted in src/index.mjs BEFORE the `/api/*` FINDINGS_TOKEN guard, exactly as the
 * billing control plane is, because it has its own credential and its own capability.
 * `x-relay-token` (env.RELAY_PROPOSE_TOKEN) can only append a proposal. The Host token
 * is also accepted so the board can read proposals without a second secret.
 *
 * Why this exists: an agent that can reach the internet but holds no platform secret
 * still needs to ask for work. GET-only by design — the caller cannot POST, so the
 * proposal endpoint must be reachable as a GET and must therefore be safe to repeat,
 * to prefetch, and to retry. It is: the payload hashes to one idempotency key, and a
 * proposal is inert until the Host accepts it.
 *
 * Routes:
 *   GET /api/relay/propose?repo=&commit=&path=&brief=&gate=&acceptance=&actor=
 *       Append (or replay) one proposal. Returns { ok, proposalId, state, replayed }.
 *       Refuses out loud with `proposal_refused` and a `refusals` array — never a
 *       silent no-op, because an endpoint that accepts and does nothing is
 *       indistinguishable from a broken one.
 *   GET /api/relay/request/:id
 *       Read one proposal's state and refusal reason.
 *   GET /api/relay/proposals?state=&limit=
 *       List proposals (default 10, max 50). Host token or relay token.
 *
 * Deliberately NOT here:
 *   - commit resolution against GitHub (no repository credential on this path; the
 *     assignment step owns it and records `unknown_commit` if it fails)
 *   - task creation, seat assignment, lease issuance (Host-only)
 *   - any read of task, gate_result, evidence or usage (this token cannot see the board)
 */

const MAX_BRIEF_CHARS = 4000
const MAX_ACCEPTANCE_CHARS = 4000
const MAX_PATH_CHARS = 256
const MAX_ACTOR_CHARS = 64
const MAX_GATE_CHARS = 64
const MAX_REPO_CHARS = 120
const DEFAULT_LIMIT = 10
const MAX_LIMIT = 50

const HEX40 = /^[0-9a-f]{40}$/
const HEX64 = /^[0-9a-f]{64}$/
const REPO_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/
const LIVE_STATES = "('proposed','accepted','leased','submitted')"

const json = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8' },
})
const fail = (status, error, extra = {}) => json(status, { ok: false, error, ...extra })

/** Wrap a Cloudflare D1 binding in the small async adapter the handler uses. */
function d1Adapter(DB) {
  if (!DB) throw new TypeError('relay_api_requires_db')
  return {
    async first(sql, params = []) {
      return (await DB.prepare(sql).bind(...params).first()) ?? null
    },
    async all(sql, params = []) {
      const result = await DB.prepare(sql).bind(...params).all()
      return result?.results ?? []
    },
    async run(sql, params = []) {
      return DB.prepare(sql).bind(...params).run()
    },
  }
}

function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return 'rp_' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Length-then-constant-time compare; a token check must not leak by timing. */
function constantTimeEqual(given, expected) {
  if (typeof given !== 'string' || typeof expected !== 'string') return false
  if (given.length !== expected.length) return false
  let diff = 0
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i)
  return diff === 0
}

function relayTokenOk(request, env) {
  const expected = env?.RELAY_PROPOSE_TOKEN
  if (typeof expected !== 'string' || expected.length === 0) return false
  return constantTimeEqual(request.headers.get('x-relay-token') ?? '', expected)
}

function hostTokenOk(request, env) {
  const expected = env?.HOST_TOKEN
  if (typeof expected !== 'string' || expected.length === 0) return false
  return constantTimeEqual(request.headers.get('x-host-token') ?? '', expected)
}

const text = (value) => (typeof value === 'string' ? value.trim() : '')

function validPath(value) {
  if (value.length === 0 || value.length > MAX_PATH_CHARS) return false
  if (value.startsWith('/') || value.startsWith('./')) return false
  if (value.includes('..') || value.includes('\\') || value.includes('\0')) return false
  if (/\s/.test(value)) return false
  return true
}

function toWire(row, extra = {}) {
  return {
    ok: true,
    proposalId: row.id,
    state: row.state,
    repo: row.repo,
    commit: row.commit_sha,
    path: row.path,
    gate: row.gate_key,
    briefDigest: row.brief_digest,
    acceptanceDigest: row.acceptance_digest,
    requestedBy: row.requested_by,
    taskId: row.task_id ?? null,
    sessionId: row.session_id ?? null,
    refusal: row.refusal_code
      ? { code: row.refusal_code, detail: row.refusal_detail ?? null }
      : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    // Stated, not implied: this path holds no repository credential, so the commit is
    // pinned but not yet proven to exist. The assignment step proves it.
    resolution: {
      status: 'deferred_to_assignment',
      reason: 'the propose path holds no repository credential',
    },
    ...extra,
  }
}

async function propose(request, env, db, url) {
  const params = url.searchParams
  const repo = text(params.get('repo'))
  const commit = text(params.get('commit')).toLowerCase()
  const filePath = text(params.get('path'))
  const brief = text(params.get('brief'))
  const gate = text(params.get('gate'))
  const acceptance = text(params.get('acceptance'))
  const actor = text(request.headers.get('x-actor') || params.get('actor') || 'relay').slice(0, MAX_ACTOR_CHARS) || 'relay'

  const refusals = []
  if (!REPO_SHAPE.test(repo) || repo.length > MAX_REPO_CHARS) {
    refusals.push({ field: 'repo', code: 'invalid_repo', detail: 'expected owner/name' })
  }
  if (!HEX40.test(commit)) {
    refusals.push({ field: 'commit', code: 'invalid_commit', detail: 'expected a full 40-character lowercase hex commit id; never a branch or "latest"' })
  }
  if (!validPath(filePath)) {
    refusals.push({ field: 'path', code: 'invalid_path', detail: 'expected one repository-relative path, no leading slash, no "..", no whitespace' })
  }
  if (brief.length === 0 || brief.length > MAX_BRIEF_CHARS) {
    refusals.push({ field: 'brief', code: 'invalid_brief', detail: `expected 1..${MAX_BRIEF_CHARS} characters` })
  }
  if (gate.length === 0 || gate.length > MAX_GATE_CHARS) {
    refusals.push({ field: 'gate', code: 'invalid_gate', detail: `expected 1..${MAX_GATE_CHARS} characters` })
  }
  if (acceptance.length === 0 || acceptance.length > MAX_ACCEPTANCE_CHARS) {
    refusals.push({ field: 'acceptance', code: 'invalid_acceptance', detail: `expected 1..${MAX_ACCEPTANCE_CHARS} characters` })
  }
  if (refusals.length > 0) return fail(400, 'proposal_refused', { refusals })

  const briefDigest = await sha256Hex(brief)
  const acceptanceDigest = await sha256Hex(acceptance)
  const idempotencyKey = await sha256Hex(
    [repo, commit, filePath, gate, briefDigest, acceptanceDigest].join('\n'),
  )

  const existing = await db.first(
    'SELECT * FROM relay_proposal WHERE idempotency_key = ?',
    [idempotencyKey],
  )
  if (existing) return json(200, toWire(existing, { replayed: true }))

  const live = await db.first(
    `SELECT id, state FROM relay_proposal
      WHERE repo = ? AND commit_sha = ? AND path = ? AND state IN ${LIVE_STATES}`,
    [repo, commit, filePath],
  )
  if (live) {
    return fail(409, 'path_already_proposed', {
      proposalId: live.id,
      state: live.state,
      repo, commit, path: filePath,
      detail: 'one file, one lane: a live proposal already holds this path at this commit',
    })
  }

  const nowIso = new Date().toISOString()
  const row = {
    id: newId(),
    idempotency_key: idempotencyKey,
    repo,
    commit_sha: commit,
    path: filePath,
    brief_text: brief,
    brief_digest: briefDigest,
    gate_key: gate,
    acceptance_text: acceptance,
    acceptance_digest: acceptanceDigest,
    requested_by: actor,
    state: 'proposed',
    refusal_code: null,
    refusal_detail: null,
    task_id: null,
    session_id: null,
    created_at: nowIso,
    updated_at: nowIso,
  }
  try {
    await db.run(
      `INSERT INTO relay_proposal
         (id, idempotency_key, repo, commit_sha, path, brief_text, brief_digest,
          gate_key, acceptance_text, acceptance_digest, requested_by, state,
          refusal_code, refusal_detail, task_id, session_id, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [row.id, row.idempotency_key, row.repo, row.commit_sha, row.path, row.brief_text,
        row.brief_digest, row.gate_key, row.acceptance_text, row.acceptance_digest,
        row.requested_by, row.state, row.refusal_code, row.refusal_detail, row.task_id,
        row.session_id, row.created_at, row.updated_at],
    )
  } catch (error) {
    // Lost a race with a concurrent identical ping: return the winner rather than a 500.
    const message = String(error?.message ?? '')
    if (/UNIQUE/i.test(message)) {
      const winner = await db.first('SELECT * FROM relay_proposal WHERE idempotency_key = ?', [idempotencyKey])
      if (winner) return json(200, toWire(winner, { replayed: true }))
      const holder = await db.first(
        `SELECT id, state FROM relay_proposal
          WHERE repo = ? AND commit_sha = ? AND path = ? AND state IN ${LIVE_STATES}`,
        [repo, commit, filePath],
      )
      if (holder) return fail(409, 'path_already_proposed', { proposalId: holder.id, state: holder.state, repo, commit, path: filePath })
    }
    return fail(500, 'proposal_write_failed', { detail: message.slice(0, 200) })
  }

  return json(201, toWire(row, { replayed: false }))
}

async function readRequest(db, id) {
  const row = await db.first('SELECT * FROM relay_proposal WHERE id = ?', [id])
  if (!row) return fail(404, 'proposal_not_found', { proposalId: id })
  return json(200, toWire(row))
}

async function listProposals(db, url) {
  const state = text(url.searchParams.get('state'))
  const rawLimit = Number(url.searchParams.get('limit') ?? DEFAULT_LIMIT)
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(Math.trunc(rawLimit), 1), MAX_LIMIT)
    : DEFAULT_LIMIT
  const rows = state
    ? await db.all('SELECT * FROM relay_proposal WHERE state = ? ORDER BY created_at DESC, id DESC LIMIT ?', [state, limit])
    : await db.all('SELECT * FROM relay_proposal ORDER BY created_at DESC, id DESC LIMIT ?', [limit])
  return json(200, { ok: true, limit, state: state || null, count: rows.length, proposals: rows.map((row) => toWire(row)) })
}

/** Fetch handler for `/api/relay/*`. Mounted before the `/api/*` bearer guard. */
export async function relayApi(request, env) {
  if (!env?.RELAY_PROPOSE_TOKEN) {
    return fail(503, 'relay_not_configured', {
      detail: 'RELAY_PROPOSE_TOKEN is not set; the relay fails closed rather than open',
    })
  }
  if (!relayTokenOk(request, env) && !hostTokenOk(request, env)) {
    return fail(403, 'relay_token_required')
  }
  if (request.method !== 'GET') {
    return fail(405, 'method_not_allowed', { allowed: ['GET'] })
  }

  const url = new URL(request.url)
  const path = url.pathname.replace(/\/+$/, '')
  const db = d1Adapter(env.FINDINGS_DB ?? env.DB)

  try {
    if (path === '/api/relay/propose') return await propose(request, env, db, url)
    if (path === '/api/relay/proposals') return await listProposals(db, url)
    const match = path.match(/^\/api\/relay\/request\/([A-Za-z0-9_-]{1,64})$/)
    if (match) return await readRequest(db, match[1])
    return fail(404, 'not_found')
  } catch (error) {
    return fail(500, 'relay_failed', { detail: String(error?.message ?? error).slice(0, 200) })
  }
}
