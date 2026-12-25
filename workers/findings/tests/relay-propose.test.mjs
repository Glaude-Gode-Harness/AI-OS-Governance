import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import worker from '../src/index.mjs'

const MIG = new URL('../migrations/', import.meta.url)
const SQL = [readFileSync(new URL('0054_relay_proposal.sql', MIG), 'utf8')]
const FINDINGS = 'findings-test'
const HOST = 'host-test'
const RELAY = 'relay-test'
const COMMIT = 'f6eeb97775818c49ee59b2bf00cb5e076cec9726'
const REPO = 'Platform-Economics/dsh-race-team'

/** Minimal Cloudflare D1 binding shim over node:sqlite (same pattern as pm-relay-review.test). */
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

function makeEnv(overrides = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  for (const sql of SQL) db.exec(sql)
  const env = {
    FINDINGS_TOKEN: FINDINGS,
    HOST_TOKEN: HOST,
    RELAY_PROPOSE_TOKEN: RELAY,
    FINDINGS_DB: makeD1(db),
    ...overrides,
  }
  return { env, db }
}

async function call(env, path, { method = 'GET', relay = RELAY, host = null, actor = null } = {}) {
  const headers = { 'content-type': 'application/json' }
  if (relay) headers['x-relay-token'] = relay
  if (host) headers['x-host-token'] = host
  if (actor) headers['x-actor'] = actor
  const res = await worker.fetch(new Request(`https://worker.test${path}`, { method, headers }), env)
  const body = await res.text()
  let data = null
  try { data = JSON.parse(body) } catch { /* non-JSON */ }
  return { status: res.status, data, text: body }
}

function proposePath({
  repo = REPO,
  commit = COMMIT,
  path = 'src/client/ProjectLabTab.tsx',
  brief = 'Add endpoint: frontier. Return eligible nodes with claim, gate and receipt.',
  gate = 'G4',
  acceptance = 'Returns eligible nodes only\nEach node carries a gate key\nNo transcript is returned',
  actor = null,
} = {}) {
  const params = new URLSearchParams({ repo, commit, path, brief, gate, acceptance })
  if (actor) params.set('actor', actor)
  return `/api/relay/propose?${params.toString()}`
}

test('the relay fails closed when no propose token is configured', async () => {
  const { env } = makeEnv({ RELAY_PROPOSE_TOKEN: undefined })
  const res = await call(env, proposePath())
  assert.equal(res.status, 503)
  assert.equal(res.data.error, 'relay_not_configured')
})

test('the relay rejects a wrong token', async () => {
  const { env } = makeEnv()
  const res = await call(env, proposePath(), { relay: 'not-the-token' })
  assert.equal(res.status, 403)
  assert.equal(res.data.error, 'relay_token_required')
})

test('a valid ping appends one inert proposal', async () => {
  const { env, db } = makeEnv()
  const res = await call(env, proposePath(), { actor: 'agent-a' })
  assert.equal(res.status, 201)
  assert.equal(res.data.ok, true)
  assert.equal(res.data.state, 'proposed')
  assert.equal(res.data.repo, REPO)
  assert.equal(res.data.commit, COMMIT)
  assert.equal(res.data.requestedBy, 'agent-a')
  assert.equal(res.data.resolution.status, 'deferred_to_assignment')
  // Inert: no task, no seat.
  assert.equal(res.data.taskId, null)
  assert.equal(res.data.sessionId, null)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM relay_proposal').get().n, 1)
})

test('the identical ping replays instead of opening a second proposal', async () => {
  const { env, db } = makeEnv()
  const first = await call(env, proposePath())
  const second = await call(env, proposePath())
  assert.equal(first.status, 201)
  assert.equal(second.status, 200)
  assert.equal(second.data.replayed, true)
  assert.equal(second.data.proposalId, first.data.proposalId)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM relay_proposal').get().n, 1)
})

test('one file, one lane: a different brief on the same path is refused', async () => {
  const { env, db } = makeEnv()
  const first = await call(env, proposePath())
  const second = await call(env, proposePath({ brief: 'A different job entirely on the same file.' }))
  assert.equal(first.status, 201)
  assert.equal(second.status, 409)
  assert.equal(second.data.error, 'path_already_proposed')
  assert.equal(second.data.proposalId, first.data.proposalId)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM relay_proposal').get().n, 1)
})

test('a branch name is refused: the commit is the pin', async () => {
  const { env } = makeEnv()
  const res = await call(env, proposePath({ commit: 'main' }))
  assert.equal(res.status, 400)
  assert.equal(res.data.error, 'proposal_refused')
  assert.ok(res.data.refusals.some((r) => r.code === 'invalid_commit'))
})

test('the relay refuses out loud rather than doing nothing', async () => {
  const { env } = makeEnv()
  const res = await call(env, proposePath({ path: '', gate: '', acceptance: '' }))
  assert.equal(res.status, 400)
  const codes = res.data.refusals.map((r) => r.code).sort()
  assert.deepEqual(codes, ['invalid_acceptance', 'invalid_gate', 'invalid_path'])
})

test('a proposal can be read back by id, and an unknown id is a named 404', async () => {
  const { env } = makeEnv()
  const created = await call(env, proposePath())
  const read = await call(env, `/api/relay/request/${created.data.proposalId}`)
  assert.equal(read.status, 200)
  assert.equal(read.data.state, 'proposed')
  const missing = await call(env, '/api/relay/request/rp_doesnotexist')
  assert.equal(missing.status, 404)
  assert.equal(missing.data.error, 'proposal_not_found')
})

test('the list is bounded, whatever the caller asks for', async () => {
  const { env } = makeEnv()
  await call(env, proposePath())
  const res = await call(env, '/api/relay/proposals?limit=999')
  assert.equal(res.status, 200)
  assert.equal(res.data.limit, 50)
  assert.equal(res.data.count, 1)
})

test('the Host token reads proposals without a second secret', async () => {
  const { env } = makeEnv()
  const res = await call(env, '/api/relay/proposals', { relay: null, host: HOST })
  assert.equal(res.status, 200)
  assert.equal(res.data.ok, true)
})

test('the relay does not accept writes over POST', async () => {
  const { env } = makeEnv()
  const res = await call(env, '/api/relay/propose', { method: 'POST' })
  assert.equal(res.status, 405)
  assert.equal(res.data.error, 'method_not_allowed')
})
