import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import worker from '../src/index.mjs'

const ROOT = new URL('../../../db/', import.meta.url)
const P1 = readFileSync(new URL('0025_work_record.sql', ROOT), 'utf8')
const P2 = readFileSync(new URL('0027_board_automation.sql', ROOT), 'utf8')
const FINDINGS = 'findings-test'
const HOST = 'host-test'

/** Minimal Cloudflare D1 binding shim over node:sqlite for the board route. */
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
        for (const statement of statements) await statement.run()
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
  db.exec(P1)
  db.exec(P2)
  db.prepare("INSERT INTO project (id, name, slug, owner, revision, created_at, updated_at) VALUES (?,?,?,?,1,'t','t')")
    .run('proj-race-team', 'Race Team', 'race-team', 'rt/owner')
  const insertTask = db.prepare("INSERT INTO task (id, project_id, title, status, owner_session, revision, created_at, updated_at) VALUES (?,?,?,?,?,1,'t','t')")
  insertTask.run('t1', 'proj-race-team', 'Task 1', 'assigned', 'session-1')
  insertTask.run('t2', 'proj-race-team', 'Task 2', 'in_progress', 'session-2')
  return { FINDINGS_TOKEN: FINDINGS, HOST_TOKEN: HOST, FINDINGS_DB: makeD1(db) }
}

function call(env, path, { bearer = FINDINGS, host = HOST } = {}) {
  const headers = {}
  if (bearer) headers.authorization = `Bearer ${bearer}`
  if (host) headers['x-host-token'] = host
  return worker.fetch(new Request(`https://worker.test${path}`, { headers }), env)
}

test('GET /api/board/projects returns the DB projection with findings bearer + host token', async () => {
  const env = makeEnv()
  const response = await call(env, '/api/board/projects')
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  const project = body.projects.find((entry) => entry.id === 'proj-race-team')
  assert.ok(project, 'project present')
  assert.deepEqual(project.taskCounts, { assigned: 1, in_progress: 1 })
})

test('board route keeps the Worker bearer gate: wrong or missing bearer -> 401', async () => {
  const env = makeEnv()
  const wrong = await call(env, '/api/board/projects', { bearer: 'wrong' })
  assert.equal(wrong.status, 401)
  const wrongBody = await wrong.json()
  assert.equal(wrongBody.error, 'unauthorized')
  assert.match(wrongBody.hint, /Authorization: Bearer/)

  const missing = await call(env, '/api/board/projects', { bearer: null })
  assert.equal(missing.status, 401)
})

test('board route requires the host token: missing or wrong x-host-token -> 403', async () => {
  const env = makeEnv()
  const missing = await call(env, '/api/board/projects', { host: null })
  assert.equal(missing.status, 403)
  assert.deepEqual(await missing.json(), { ok: false, error: 'host_token_required' })

  const wrong = await call(env, '/api/board/projects', { host: 'wrong' })
  assert.equal(wrong.status, 403)
})

test('unknown board path is 404 only after both auth gates pass', async () => {
  const env = makeEnv()
  const response = await call(env, '/api/board/nope')
  assert.equal(response.status, 404)
  assert.deepEqual(await response.json(), { ok: false, error: 'not_found' })
})

test('existing public and bearer routes keep working', async () => {
  const env = makeEnv()
  const health = await call(env, '/health', { bearer: null, host: null })
  assert.equal(health.status, 200)
  assert.equal((await health.json()).ok, true)

  const domains = await call(env, '/api/domains', { host: null })
  assert.equal(domains.status, 200)
  const body = await domains.json()
  assert.ok(Array.isArray(body.domains))
})
