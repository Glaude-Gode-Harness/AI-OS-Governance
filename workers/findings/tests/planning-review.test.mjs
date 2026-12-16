import test from 'node:test'
import assert from 'node:assert/strict'
import { validateReviewArtifact, planSubjectDigest } from '../src/planning.mjs'

const digest = 'a'.repeat(64)
const parent = { id: 'art_plan', kind: 'plan', author_session: 'session-plan-author' }

test('independent review with matching 64-hex subjectDigest passes', () => {
  const r = validateReviewArtifact({
    kind: 'review',
    authorSession: 'session-reviewer',
    parentId: 'art_plan',
    structured: { verdict: 'pass', subjectDigest: digest },
  }, parent, digest)
  assert.equal(r.ok, true, r.errors.join('; '))
})

test('review whose subjectDigest does not match the plan digest is refused', () => {
  const r = validateReviewArtifact({
    kind: 'review',
    authorSession: 'session-reviewer',
    parentId: 'art_plan',
    structured: { verdict: 'pass', subjectDigest: 'b'.repeat(64) },
  }, parent, digest)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some(e => e.includes('does not match the plan digest')))
})

test('self-review (same authorSession as the plan) is refused', () => {
  const r = validateReviewArtifact({
    kind: 'review',
    authorSession: 'session-plan-author',
    parentId: 'art_plan',
    structured: { verdict: 'pass', subjectDigest: digest },
  }, parent, digest)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some(e => e.includes('must not be the plan author')))
})

test('review without authorSession or subjectDigest is refused', () => {
  const missingAuthor = validateReviewArtifact({ kind: 'review', parentId: 'art_plan', structured: { subjectDigest: digest } }, parent, digest)
  assert.equal(missingAuthor.ok, false)
  assert.ok(missingAuthor.errors.some(e => e.includes('authorSession')))

  const missingDigest = validateReviewArtifact({ kind: 'review', authorSession: 'session-reviewer', parentId: 'art_plan', structured: { verdict: 'pass' } }, parent, digest)
  assert.equal(missingDigest.ok, false)
  assert.ok(missingDigest.errors.some(e => e.includes('subjectDigest')))
})

test('review digest must be a sha256 hex digest and parent must be a plan', () => {
  const badDigest = validateReviewArtifact({
    kind: 'review', authorSession: 'session-reviewer', parentId: 'art_plan',
    structured: { subjectDigest: 'not-a-digest' },
  }, parent, digest)
  assert.equal(badDigest.ok, false)
  assert.ok(badDigest.errors.some(e => e.includes('64-character sha256')))

  const badParent = validateReviewArtifact({
    kind: 'review', authorSession: 'session-reviewer', parentId: 'art_plan',
    structured: { subjectDigest: digest },
  }, { id: 'art_plan', kind: 'research', author_session: 'session-plan-author' }, digest)
  assert.equal(badParent.ok, false)
  assert.ok(badParent.errors.some(e => e.includes('plan parent')))
})

test('non-review artifacts are unaffected', () => {
  assert.equal(validateReviewArtifact({ kind: 'research' }, null).ok, true)
})

test('planSubjectDigest is deterministic over the stored plan row and changes with content', async () => {
  const row = {
    id: 'art_plan', assignment_id: 'asg-1', parent_id: null, kind: 'plan',
    author_session: 'session-plan-author', title: 'Plan', body_md: 'body',
    structured: '{}', status: 'submitted', created_at: '2026-12-15T00:00:00.000Z', updated_at: '2026-12-15T00:00:00.000Z',
  }
  const first = await planSubjectDigest(row)
  assert.match(first, /^[a-f0-9]{64}$/)
  assert.equal(first, await planSubjectDigest({ ...row }))
  assert.notEqual(first, await planSubjectDigest({ ...row, body_md: 'changed' }))
  assert.notEqual(first, await planSubjectDigest({ ...row, structured: '{"x":1}' }))
})
