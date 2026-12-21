import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import worker from '../src/index.mjs'

const MIG = new URL('../migrations/', import.meta.url)
const SQL = [
  readFileSync(new URL('0038_harness_profile.sql', MIG), 'utf8'),
]
const FINDINGS = 'findings-test'
const HOST = 'host-test'
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/
const SHA40 = 'a'.repeat(40)

/** Minimal Cloudflare D1 binding shim over node:sqlite (same pattern as board-route.test). */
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

function makeEnv() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  for (const sql of SQL) db.exec(sql)
  return { FINDINGS_TOKEN: FINDINGS, HOST_TOKEN: HOST, FINDINGS_DB: makeD1(db), __db: db }
}

function call(env, path, { bearer = FINDINGS, host = HOST, method = 'GET', body } = {}) {
  const headers = {}
  if (bearer) headers.authorization = `Bearer ${bearer}`
  if (host) headers['x-host-token'] = host
  const init = { method, headers }
  if (body !== undefined) {
    headers['content-type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  return worker.fetch(new Request(`https://worker.test${path}`, init), env)
}

async function request(env, path, options = {}) {
  const res = await call(env, path, options)
  const text = await res.text()
  let data = null
  try { data = JSON.parse(text) } catch { /* non-JSON */ }
  return { status: res.status, data, text }
}
const get = (env, path, options = {}) => request(env, path, { ...options, method: 'GET' })
const post = (env, path, body, options = {}) => request(env, path, { ...options, method: 'POST', body })

const PROFILE = (overrides = {}) => ({
  user_id: 'u1', name: 'alpha', role: 'dev', host: 'wsl', profile_dir: '/home/u1/alpha', ...overrides,
})

test('register with port allocates a reserved port and returns the profile + activePort', async () => {
  const env = makeEnv()
  const res = await post(env, '/api/profile/harness', PROFILE({ port: 8080 }))
  assert.equal(res.status, 201, res.text)
  assert.equal(res.data.ok, true)
  const { profile } = res.data
  assert.match(profile.id, ULID_RE)
  assert.equal(profile.name, 'alpha')
  assert.equal(profile.lifecycle, 'active')
  assert.equal(profile.revision, 1)
  assert.equal(profile.activePort.port, 8080)
  assert.equal(profile.activePort.state, 'reserved')
  assert.match(profile.createdAt, ISO_UTC_RE)
  assert.match(profile.updatedAt, ISO_UTC_RE)
})

test('port conflict: second profile on same host+port -> 409 port_conflict (insert-and-catch)', async () => {
  const env = makeEnv()
  await post(env, '/api/profile/harness', PROFILE({ port: 8080 }))
  const res = await post(env, '/api/profile/harness', PROFILE({ user_id: 'u2', name: 'beta', port: 8080 }))
  assert.equal(res.status, 409, res.text)
  assert.equal(res.data.error, 'port_conflict')
})

test('unique (host,user_id,name) conflict -> 409 profile_conflict', async () => {
  const env = makeEnv()
  await post(env, '/api/profile/harness', PROFILE())
  const res = await post(env, '/api/profile/harness', PROFILE({ role: 'worker' }))
  assert.equal(res.status, 409, res.text)
  assert.equal(res.data.error, 'profile_conflict')
})

test('update CAS mismatch -> 409 cas_conflict', async () => {
  const env = makeEnv()
  const created = await post(env, '/api/profile/harness', PROFILE())
  const id = created.data.profile.id
  const res = await post(env, '/api/profile/harness', { id, expectedRevision: 2, lifecycle: 'retired' })
  assert.equal(res.status, 409, res.text)
  assert.equal(res.data.error, 'cas_conflict')
})

test('retire releases the active port and sets lifecycle retired', async () => {
  const env = makeEnv()
  const created = await post(env, '/api/profile/harness', PROFILE({ port: 8080 }))
  const id = created.data.profile.id
  const res = await post(env, '/api/profile/harness', { id, expectedRevision: 1, lifecycle: 'retired' })
  assert.equal(res.status, 200, res.text)
  assert.equal(res.data.profile.lifecycle, 'retired')
  assert.equal(res.data.profile.activePort, null)

  const detail = await get(env, `/api/profile/harness/${id}`)
  assert.equal(detail.data.ports.length, 1)
  assert.equal(detail.data.ports[0].state, 'released')
  assert.match(detail.data.ports[0].releasedAt, ISO_UTC_RE)
})

test('released port is reusable after retire', async () => {
  const env = makeEnv()
  const created = await post(env, '/api/profile/harness', PROFILE({ port: 8080 }))
  await post(env, '/api/profile/harness', { id: created.data.profile.id, expectedRevision: 1, lifecycle: 'retired' })
  const res = await post(env, '/api/profile/harness', PROFILE({ user_id: 'u2', name: 'beta', port: 8080 }))
  assert.equal(res.status, 201, res.text)
  assert.equal(res.data.profile.activePort.port, 8080)
})

test('update port releases the prior active port and frees the old (host,port)', async () => {
  const env = makeEnv()
  const created = await post(env, '/api/profile/harness', PROFILE({ port: 8080 }))
  const id = created.data.profile.id

  const res = await post(env, '/api/profile/harness', { id, expectedRevision: 1, port: 9090 })
  assert.equal(res.status, 200, res.text)
  assert.equal(res.data.profile.revision, 2)
  assert.equal(res.data.profile.activePort.port, 9090)
  assert.equal(res.data.profile.activePort.state, 'reserved')

  const detail = await get(env, `/api/profile/harness/${id}`)
  const old = detail.data.ports.find((p) => p.port === 8080)
  const next = detail.data.ports.find((p) => p.port === 9090)
  assert.ok(old, 'old port row remains')
  assert.equal(old.state, 'released')
  assert.match(old.releasedAt, ISO_UTC_RE)
  assert.ok(next, 'new port row present')
  assert.equal(next.state, 'reserved')

  // Only one active port row remains for the profile.
  const active = detail.data.ports.filter((p) => p.state === 'reserved' || p.state === 'running')
  assert.equal(active.length, 1)
  assert.equal(active[0].port, 9090)

  // The released old (host,port) is now reusable by another profile.
  const reuse = await post(env, '/api/profile/harness', PROFILE({ user_id: 'u2', name: 'beta', port: 8080 }))
  assert.equal(reuse.status, 201, reuse.text)
  assert.equal(reuse.data.profile.activePort.port, 8080)
})

test('superseded_by sets lifecycle superseded and records the promotion edge', async () => {
  const env = makeEnv()
  const oldProfile = await post(env, '/api/profile/harness', PROFILE({ port: 8080 }))
  const newProfile = await post(env, '/api/profile/harness', PROFILE({ user_id: 'u2', name: 'beta' }))
  const res = await post(env, '/api/profile/harness', {
    id: oldProfile.data.profile.id, expectedRevision: 1, superseded_by: newProfile.data.profile.id,
  })
  assert.equal(res.status, 200, res.text)
  assert.equal(res.data.profile.lifecycle, 'superseded')
  assert.equal(res.data.profile.supersededBy, newProfile.data.profile.id)
})

test('list filters by user_id/host/lifecycle and returns activePort + latestRun', async () => {
  const env = makeEnv()
  const a = await post(env, '/api/profile/harness', PROFILE({ user_id: 'u1', host: 'wsl', name: 'wsl-dev', port: 8080 }))
  const b = await post(env, '/api/profile/harness', PROFILE({ user_id: 'u2', host: 'macos', name: 'mac-dev', port: 9090 }))
  await post(env, '/api/profile/harness', { id: b.data.profile.id, expectedRevision: 1, lifecycle: 'retired' })
  await post(env, `/api/profile/harness/${a.data.profile.id}/run`, { health: 'running', port: 8080, observed_checkout_sha: SHA40 })

  const byUser = await get(env, '/api/profile/harness?user_id=u1')
  assert.equal(byUser.status, 200)
  assert.equal(byUser.data.profiles.length, 1)
  assert.equal(byUser.data.profiles[0].id, a.data.profile.id)
  assert.equal(byUser.data.profiles[0].activePort.port, 8080)
  assert.equal(byUser.data.profiles[0].latestRun.health, 'running')

  const byHost = await get(env, '/api/profile/harness?host=macos')
  assert.equal(byHost.data.profiles.length, 1)
  assert.equal(byHost.data.profiles[0].id, b.data.profile.id)

  const byLifecycle = await get(env, '/api/profile/harness?lifecycle=retired')
  assert.equal(byLifecycle.data.profiles.length, 1)
  assert.equal(byLifecycle.data.profiles[0].id, b.data.profile.id)
})

test('run record + health: running run flips the reserved port to running', async () => {
  const env = makeEnv()
  const created = await post(env, '/api/profile/harness', PROFILE({ port: 8080 }))
  const id = created.data.profile.id

  const res = await post(env, `/api/profile/harness/${id}/run`, {
    health: 'running', port: 8080, observed_checkout_path: '/tmp/gov', observed_checkout_sha: SHA40,
    started_at: '2026-12-21T00:00:00.000Z', last_heartbeat_at: '2026-12-21T00:01:00.000Z',
  })
  assert.equal(res.status, 201, res.text)
  assert.equal(res.data.ok, true)
  assert.match(res.data.runId, ULID_RE)
  assert.equal(res.data.run.health, 'running')
  assert.equal(res.data.run.observedCheckoutSha, SHA40)
  assert.match(res.data.run.createdAt, ISO_UTC_RE)

  const detail = await get(env, `/api/profile/harness/${id}`)
  assert.equal(detail.data.runs.length, 1)
  assert.equal(detail.data.runs[0].health, 'running')
  assert.equal(detail.data.ports[0].state, 'running')

  const failed = await post(env, `/api/profile/harness/${id}/run`, { health: 'failed', error: 'crashed' })
  assert.equal(failed.status, 201)
  assert.equal(failed.data.run.health, 'failed')
})

test('auth: reads require bearer; writes additionally require x-host-token', async () => {
  const env = makeEnv()

  const noBearer = await get(env, '/api/profile/harness', { bearer: null })
  assert.equal(noBearer.status, 401)

  const readOk = await get(env, '/api/profile/harness', { host: null })
  assert.equal(readOk.status, 200)

  const writeNoHost = await post(env, '/api/profile/harness', PROFILE(), { host: null })
  assert.equal(writeNoHost.status, 403)
  assert.equal(writeNoHost.data.error, 'host_token_required')

  const runNoHost = await post(env, '/api/profile/harness/whatever/run', { health: 'running' }, { host: null })
  assert.equal(runNoHost.status, 403)
})

test('validation: bad role/host/port/sha/name are rejected with validation_failed', async () => {
  const env = makeEnv()
  const bad = await post(env, '/api/profile/harness', PROFILE({ role: 'nope' }))
  assert.equal(bad.status, 400)
  assert.equal(bad.data.error, 'validation_failed')

  const badHost = await post(env, '/api/profile/harness', PROFILE({ host: 'linux' }))
  assert.equal(badHost.status, 400)

  const badPort = await post(env, '/api/profile/harness', PROFILE({ port: 70000 }))
  assert.equal(badPort.status, 400)

  const badSha = await post(env, '/api/profile/harness', PROFILE({ desired_checkout_sha: 'xyz' }))
  assert.equal(badSha.status, 400)

  const badName = await post(env, '/api/profile/harness', PROFILE({ name: 'line\nbreak' }))
  assert.equal(badName.status, 400)
})

test('get one profile returns profile + port rows + recent runs', async () => {
  const env = makeEnv()
  const created = await post(env, '/api/profile/harness', PROFILE({ port: 8080 }))
  const id = created.data.profile.id
  await post(env, `/api/profile/harness/${id}/run`, { health: 'running', port: 8080 })

  const res = await get(env, `/api/profile/harness/${id}`)
  assert.equal(res.status, 200)
  assert.equal(res.data.profile.id, id)
  assert.ok(Array.isArray(res.data.ports))
  assert.ok(Array.isArray(res.data.runs))
  assert.equal(res.data.runs[0].health, 'running')
})

test('get unknown profile -> 404; unknown write path -> 404', async () => {
  const env = makeEnv()
  const missing = await get(env, '/api/profile/harness/nope')
  assert.equal(missing.status, 404)
  assert.equal(missing.data.error, 'not_found')

  const unknown = await get(env, '/api/profile/nope')
  assert.equal(unknown.status, 404)
})
