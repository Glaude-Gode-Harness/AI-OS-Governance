import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const MIG = new URL('../migrations/', import.meta.url)
const SQL = readFileSync(new URL('0055_handoff.sql', MIG), 'utf8')
const DIGEST = 'a'.repeat(64)

function makeDb() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec(SQL)
  return db
}

function insert(db, overrides = {}) {
  const row = {
    id: 'ho_1',
    requested_by: 'owner',
    origin_session: 'session-lead',
    created_at: '2026-12-25T12:00:00.000Z',
    updated_at: '2026-12-25T12:00:00.000Z',
    status: 'confirmation_required',
    must_return_json: '["plan_summary","assumptions"]',
    importance: 'medium',
    deadline_at: '2026-12-25T12:30:00.000Z',
    artifact_kind: 'document',
    artifact_mime: 'application/pdf',
    artifact_bytes: 1024,
    artifact_sha256: DIGEST,
    instructions_text: 'Extract claims and tag verified vs unverified.',
    instructions_digest: DIGEST,
    expected_output: 'research-brief@1',
    ...overrides,
  }
  const cols = Object.keys(row)
  db.prepare(`INSERT INTO handoff (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
    .run(...cols.map((c) => row[c]))
  return row.id
}

function addReturn(db, overrides = {}) {
  const row = {
    id: 'hr_1', handoff_id: 'ho_1', round: 1, kind: 'plan_summary',
    body: 'I will split the paper into sections and extract claims.',
    digest: DIGEST, created_by_session: 'session-a',
    created_at: '2026-12-25T12:05:00.000Z', ...overrides,
  }
  const cols = Object.keys(row)
  db.prepare(`INSERT INTO handoff_return (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
    .run(...cols.map((c) => row[c]))
}

test('importance is the single source of truth for the three levers', () => {
  const db = makeDb()
  const rows = db.prepare('SELECT * FROM handoff_policy_v ORDER BY escalation_minutes DESC').all()
  assert.deepEqual(rows.map((r) => r.importance), ['low', 'medium', 'high'])
  const high = rows.find((r) => r.importance === 'high')
  const low = rows.find((r) => r.importance === 'low')
  assert.equal(high.requires_independent_review, 1)
  assert.equal(low.requires_independent_review, 0)
  assert.equal(low.synthesis_model_floor, 'flash')
  assert.equal(high.synthesis_model_floor, 'pro')
  assert.equal(high.escalation_minutes, 5)
  assert.equal(low.escalation_minutes, 60)
})

test('status decides what silence means, so no agent has to interpret it', () => {
  const db = makeDb()
  insert(db, { id: 'ho_a', status: 'approved' })
  insert(db, { id: 'ho_c', status: 'confirmation_required' })
  insert(db, { id: 'ho_h', status: 'hold_for_guidance' })
  const byId = (id) => db.prepare('SELECT on_silence FROM handoff_lane_v WHERE id = ?').get(id).on_silence
  assert.equal(byId('ho_a'), 'proceed')
  assert.equal(byId('ho_c'), 'proceed_on_readback')
  assert.equal(byId('ho_h'), 'stop')
})

test('the chip is clear until something is owed or something is guessed', () => {
  const db = makeDb()
  // confirmation_required is the status whose chip reacts to an unaccepted readback;
  // 'approved' owes nothing back, so its chip stays clear by design.
  insert(db, { status: 'confirmation_required' })
  assert.equal(db.prepare('SELECT chip FROM handoff_lane_v WHERE id = ?').get('ho_1').chip, 'clear')

  addReturn(db)
  assert.equal(db.prepare('SELECT chip FROM handoff_lane_v WHERE id = ?').get('ho_1').chip, 'yellow',
    'an unaccepted readback on confirmation_required is yellow')

  db.prepare("UPDATE handoff_return SET decision = 'accepted', decided_by = 'owner' WHERE id = 'hr_1'").run()
  assert.equal(db.prepare('SELECT chip FROM handoff_lane_v WHERE id = ?').get('ho_1').chip, 'clear')
})

test('a fallback that fired is yellow, never silently green', () => {
  const db = makeDb()
  insert(db, { status: 'approved' })
  addReturn(db, { kind: 'fallback_taken', body: 'Proceeded with the default extraction depth.' })
  const lane = db.prepare('SELECT chip, fallbacks_taken FROM handoff_lane_v WHERE id = ?').get('ho_1')
  assert.equal(lane.fallbacks_taken, 1)
  assert.equal(lane.chip, 'yellow')
})

test('hold_for_guidance goes red while the agent may not proceed', () => {
  const db = makeDb()
  insert(db, { status: 'hold_for_guidance', state: 'received' })
  assert.equal(db.prepare('SELECT chip FROM handoff_lane_v WHERE id = ?').get('ho_1').chip, 'red')
  db.prepare("UPDATE handoff SET state = 'running' WHERE id = 'ho_1'").run()
  assert.notEqual(db.prepare('SELECT chip FROM handoff_lane_v WHERE id = ?').get('ho_1').chip, 'red')
})

test('a produced output awaiting your disposition is yellow, not done', () => {
  const db = makeDb()
  insert(db, { status: 'approved', state: 'produced', proposed_disposition: 'save_workspace' })
  assert.equal(db.prepare('SELECT chip FROM handoff_lane_v WHERE id = ?').get('ho_1').chip, 'yellow')
})

test('nothing is dispositioned without an accepted decision', () => {
  const db = makeDb()
  insert(db, { status: 'approved', state: 'produced', proposed_disposition: 'save_workspace' })
  assert.throws(
    () => db.prepare("UPDATE handoff SET state = 'dispositioned' WHERE id = 'ho_1'").run(),
    /disposition_requires_accepted_decision/,
  )
})

test('saving anything requires a digest to prove what is being saved', () => {
  const db = makeDb()
  insert(db, { status: 'approved', state: 'produced', proposed_disposition: 'save_workspace', accepted_disposition: 'save_workspace' })
  assert.throws(
    () => db.prepare("UPDATE handoff SET state = 'dispositioned' WHERE id = 'ho_1'").run(),
    /saving_requires_output_digest/,
  )
  db.prepare("UPDATE handoff SET output_digest = ?, state = 'dispositioned' WHERE id = 'ho_1'").run(DIGEST)
  assert.equal(db.prepare('SELECT state FROM handoff WHERE id = ?').get('ho_1').state, 'dispositioned')
})

test('discard is a recorded decision, and needs no digest', () => {
  const db = makeDb()
  insert(db, { status: 'approved', state: 'produced', proposed_disposition: 'discard', accepted_disposition: 'discard' })
  db.prepare("UPDATE handoff SET state = 'dispositioned' WHERE id = 'ho_1'").run()
  assert.equal(db.prepare('SELECT state FROM handoff WHERE id = ?').get('ho_1').state, 'dispositioned')
})

test('rounds are capped by the row, not by hope', () => {
  const db = makeDb()
  insert(db, { max_return_rounds: 1, rounds_used: 1 })
  assert.throws(
    () => db.prepare("UPDATE handoff SET rounds_used = 2 WHERE id = 'ho_1'").run(),
    /CHECK/i,
  )
})

test('the digest is mandatory and must be hex', () => {
  const db = makeDb()
  assert.throws(() => insert(db, { id: 'ho_bad', artifact_sha256: 'not-a-digest' }), /CHECK/i)
})
