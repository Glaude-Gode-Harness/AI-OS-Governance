import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { validateDispositions, DISPOSITIONS } from '../src/planning.mjs'

const valid = {
  capability: 'platform-economics-bi',
  disposition: 'required_for_integration',
  requirement: 'Store cost per validated outcome',
  source: 'AGENTS.md',
  evidence: 'evt_abc123',
  acceptanceCriteria: 'queryable rows',
}

test('validateDispositions accepts each of the 5 disposition values', () => {
  for (const disposition of DISPOSITIONS) {
    const r = validateDispositions([{ ...valid, disposition }])
    assert.equal(r.ok, true, `${disposition}: ${r.errors.join('; ')}`)
  }
})

test('validateDispositions rejects an unknown disposition value', () => {
  const r = validateDispositions([{ ...valid, disposition: 'maybe_later' }])
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('disposition must be one of')))
})

test('validateDispositions rejects a missing capability', () => {
  const { capability, ...rest } = valid
  const r = validateDispositions([rest])
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('capability is required')))
})

test('validateDispositions rejects a missing requirement', () => {
  const { requirement, ...rest } = valid
  const r = validateDispositions([rest])
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('requirement is required')))
})

test('validateDispositions accepts a missing/empty disposition array (subjectDigest-only review unaffected)', () => {
  assert.equal(validateDispositions(undefined).ok, true)
  assert.equal(validateDispositions(null).ok, true)
  assert.equal(validateDispositions([]).ok, true)
})

test('validateDispositions rejects a non-array disposition', () => {
  const r = validateDispositions({ capability: 'x', disposition: 'superseded', requirement: 'r' })
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('must be an array')))
})

// --- Migration shape (DDL) ---

const ROOT = new URL('..', import.meta.url).pathname
const MIGRATION = readFileSync(`${ROOT}migrations/0035_planning_disposition.sql`, 'utf8')

function makeDb() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec(readFileSync(`${ROOT}migrations/0004_planning.sql`, 'utf8'))
  db.exec(MIGRATION)
  return db
}

function seedReviewArtifact(db, id = 'art_review') {
  db.prepare('INSERT INTO planning_assignments (id, role, title, brief, created_at, updated_at) VALUES (?,?,?,?,?,?)')
    .run('asg_1', 'reviewer', 'Review', 'brief', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')
  db.prepare('INSERT INTO planning_artifacts (id, assignment_id, kind, author_session, title, body_md, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, 'asg_1', 'review', 'session-reviewer', 'Review', 'body', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')
}

test('0035 creates planning_disposition with the expected columns and 5-value CHECK', () => {
  const db = makeDb()
  const columns = db.prepare('PRAGMA table_info(planning_disposition)').all().map((c) => c.name)
  for (const name of ['id', 'review_artifact_id', 'capability', 'disposition', 'requirement', 'source_ref', 'evidence_ref', 'acceptance_criteria', 'created_at']) {
    assert.ok(columns.includes(name), `column ${name} present`)
  }
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='planning_disposition'").get()
  assert.match(row.sql, /disposition TEXT NOT NULL CHECK \(disposition IN \('already_implemented','required_for_integration','requires_correction','superseded','blocked_by_dependency'\)\)/)
})

test('0035 CHECK and NOT NULL reject unknown and null dispositions', () => {
  const db = makeDb()
  seedReviewArtifact(db)
  const insert = db.prepare(
    'INSERT INTO planning_disposition (id, review_artifact_id, capability, disposition, requirement, created_at) VALUES (?,?,?,?,?,?)',
  )
  insert.run('pd_1', 'art_review', 'c1', 'required_for_integration', 'r', '2026-12-20T00:00:00.000Z')
  assert.throws(() => insert.run('pd_2', 'art_review', 'c2', 'not_a_disposition', 'r', '2026-12-20T00:00:00.000Z'))
  assert.throws(() => insert.run('pd_3', 'art_review', 'c3', null, 'r', '2026-12-20T00:00:00.000Z'))
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_disposition').get().n, 1)
})
