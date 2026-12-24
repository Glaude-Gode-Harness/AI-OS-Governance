import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import worker from '../src/index.mjs'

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
  readFileSync(new URL('0043_repo_authority_classification_widen.sql', MIG), 'utf8'),
  readFileSync(new URL('0044_repo_authority_released_view.sql', MIG), 'utf8'),
]
const FINDINGS = 'findings-test'
const HOST = 'host-test'
const PILOT = 'proj-race-team'
const AT = '2026-12-16T20:00:00.000Z'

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

/** Wrap the D1 binding to count the hot SQL statements executed through it. */
function countingD1(binding) {
  const counts = { seatSelect: 0, seatUpdate: 0, memoryEventsSelect: 0, memoryEventsSql: [] }
  return {
    counts,
    prepare(sql) {
      if (sql === 'SELECT * FROM agent_session WHERE session_id = ?') counts.seatSelect += 1
      if (/^UPDATE agent_session\b/.test(sql)) counts.seatUpdate += 1
      if (/FROM memory_events/.test(sql)) {
        counts.memoryEventsSelect += 1
        counts.memoryEventsSql.push(sql)
      }
      return binding.prepare(sql)
    },
    batch(statements) { return binding.batch(statements) },
  }
}

function makeEnv() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  for (const sql of SQL) db.exec(sql)
  db.prepare('INSERT INTO project (id, name, slug, owner, status, revision, created_at, updated_at) VALUES (?,?,?,?,?,1,?,?)')
    .run(PILOT, 'Race Team', 'race-team', 'rt/owner', 'active', AT, AT)
  db.prepare('INSERT INTO roles (id, name, version, status, purpose, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
    .run('rt/coder', 'Coder', '2026-12', 'active', 'Build', AT, AT)
  db.prepare("INSERT INTO memory_settings (scope, project_id, values_json, revision, updated_at, updated_by) VALUES ('global','race-team',?,16,?,'rt/owner')")
    .run(JSON.stringify({ schema: 'memory_settings@1', watchdog: { enabled: true, mode: 'enforce', strictness: 'moderate' } }), AT)
  return { db, env: { FINDINGS_TOKEN: FINDINGS, HOST_TOKEN: HOST, FINDINGS_DB: makeD1(db) } }
}

function call(env, path, { method = 'GET', body } = {}) {
  const headers = { authorization: `Bearer ${FINDINGS}`, 'x-host-token': HOST }
  if (body !== undefined) headers['content-type'] = 'application/json'
  return worker.fetch(new Request(`https://worker.test${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env)
}

function isoAgo(ms) {
  return new Date(Date.now() - ms).toISOString()
}

test('watchdog events use a watermark keyset instead of re-scanning the full action set', async () => {
  const { db, env } = makeEnv()
  const insertEvent = db.prepare('INSERT INTO memory_events (id, scope, project_id, action, detail, actor, at) VALUES (?,?,?,?,?,?,?)')
  insertEvent.run('mev-old', 'project', PILOT, 'health', '{}', 'test', isoAgo(2 * 60 * 60 * 1000))
  insertEvent.run('mev-recent-health', 'project', PILOT, 'health', '{}', 'test', isoAgo(30 * 60 * 1000))
  insertEvent.run('mev-recent-watchdog', 'project', PILOT, 'watchdog', '{}', 'test', isoAgo(10 * 60 * 1000))

  env.FINDINGS_DB = countingD1(env.FINDINGS_DB)
  const counts = env.FINDINGS_DB.counts

  // First poll in this isolate: last hour, newest first; the 2h-old row is outside the window.
  const first = await (await call(env, '/watch_dog')).json()
  assert.deepEqual(first.events.map((e) => e.id), ['mev-recent-watchdog', 'mev-recent-health'])
  assert.equal(counts.memoryEventsSelect, 1)
  assert.match(counts.memoryEventsSql[0], /action IN \('watchdog','health'\) AND at > \? ORDER BY at DESC LIMIT 100$/)
  assert.equal(first.eventsWatermark, first.events[0].at)

  // Second poll: nothing newer than the watermark, and no full re-scan of the old rows.
  const second = await (await call(env, '/watch_dog')).json()
  assert.deepEqual(second.events, [])

  // A new event is returned by the next poll and becomes the new watermark.
  const freshAt = new Date().toISOString()
  insertEvent.run('mev-fresh', 'project', PILOT, 'health', '{}', 'test', freshAt)
  const third = await (await call(env, '/watch_dog')).json()
  assert.deepEqual(third.events.map((e) => e.id), ['mev-fresh'])
  assert.equal(third.eventsWatermark, freshAt)
  const fourth = await (await call(env, '/watch_dog')).json()
  assert.deepEqual(fourth.events, [])
})

test('agent sync reads the session once per request and does not re-read after the write', async () => {
  const { db, env } = makeEnv()
  env.FINDINGS_DB = countingD1(env.FINDINGS_DB)
  const counts = env.FINDINGS_DB.counts

  const reg = await call(env, '/api/pm/agent/register', { method: 'POST', body: { sessionId: 's-1', roleId: 'rt/coder', projectId: PILOT } })
  assert.equal(reg.status, 201)
  assert.equal(counts.seatSelect, 1, 'register reads the session once, not once before and once after the write')

  counts.seatSelect = 0
  counts.seatUpdate = 0
  const sync = await call(env, '/api/pm/agent/sync', { method: 'POST', body: { projectId: PILOT, observations: [{ sessionId: 's-1', observedStatus: 'running' }] } })
  assert.equal(sync.status, 200)
  assert.equal(counts.seatSelect, 1)
  assert.equal(counts.seatUpdate, 1)
  const syncBody = await sync.json()
  assert.equal(syncBody.updated[0].observedStatus, 'running')
  const afterFirst = db.prepare("SELECT observed_status, revision FROM agent_session WHERE session_id = 's-1'").get()
  assert.equal(afterFirst.observed_status, 'running')
  assert.equal(afterFirst.revision, 2)

  // Identical observation: one read, zero writes (no CAS bump for a no-op).
  counts.seatSelect = 0
  counts.seatUpdate = 0
  const noop = await call(env, '/api/pm/agent/sync', { method: 'POST', body: { projectId: PILOT, observations: [{ sessionId: 's-1', observedStatus: 'running' }] } })
  assert.equal(noop.status, 200)
  assert.equal(counts.seatSelect, 1)
  assert.equal(counts.seatUpdate, 0)
  assert.equal(db.prepare("SELECT revision FROM agent_session WHERE session_id = 's-1'").get().revision, 2)
  const noopBody = await noop.json()
  assert.equal(noopBody.updated[0].observedStatus, 'running')

  // A changed lastSeenAt still writes.
  counts.seatSelect = 0
  counts.seatUpdate = 0
  const seen = await call(env, '/api/pm/agent/sync', { method: 'POST', body: { projectId: PILOT, observations: [{ sessionId: 's-1', observedStatus: 'running', lastSeenAt: AT }] } })
  assert.equal(seen.status, 200)
  assert.equal(counts.seatSelect, 1)
  assert.equal(counts.seatUpdate, 1)

  // Pause command: one read, updated seat computed from the read row.
  counts.seatSelect = 0
  counts.seatUpdate = 0
  const command = await call(env, '/api/pm/agent/command', { method: 'POST', body: { sessionId: 's-1', command: 'pause', reason: 'owner hold' } })
  assert.equal(command.status, 201)
  assert.equal(counts.seatSelect, 1)
  const commandBody = await command.json()
  assert.equal(commandBody.seat.controlState, 'paused')
  const row = db.prepare("SELECT control_state, paused_by, revision FROM agent_session WHERE session_id = 's-1'").get()
  assert.equal(row.control_state, 'paused')
  assert.equal(commandBody.seat.revision, row.revision)
})
