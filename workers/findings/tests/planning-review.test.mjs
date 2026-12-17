import test from 'node:test'
import assert from 'node:assert/strict'
import { validateReviewArtifact, planSubjectDigest, reviewSubjectDigest, REVIEW_TYPES } from '../src/planning.mjs'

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

test('implementation review binds a result artifact + commit digests; author != implementer; changes with commit', async () => {
  const result = { id: 'art_result', assignment_id: 'asg-1', parent_id: null, kind: 'research', author_session: 'session-implementer', title: 'Result', body_md: 'body', structured: '{}', status: 'submitted', created_at: 't', updated_at: 't' }
  const structured = { reviewType: 'implementation', verdict: 'approve', implementation: { commits: [{ repo: 'AI-OS-Governance', commit: 'f311fb2' }, { repo: 'AI-OS-Harness', commit: 'bfd7ef0' }] } }
  const expected = await reviewSubjectDigest(result, structured)
  assert.match(expected, /^[a-f0-9]{64}$/)
  const ok = validateReviewArtifact({ kind: 'review', authorSession: 'session-reviewer', parentId: 'art_result', structured: { ...structured, subjectDigest: expected } }, result, expected)
  assert.equal(ok.ok, true, ok.errors.join('; '))
  // deterministic and commit-order independent
  const reversed = { ...structured, implementation: { commits: [...structured.implementation.commits].reverse() } }
  assert.equal(await reviewSubjectDigest(result, reversed), expected)
  // a different commit digest changes the subject
  assert.notEqual(await reviewSubjectDigest(result, { ...structured, implementation: { commits: [{ repo: 'AI-OS-Governance', commit: 'deadbee' }] } }), expected)
  const wrong = validateReviewArtifact({ kind: 'review', authorSession: 'session-reviewer', parentId: 'art_result', structured: { ...structured, subjectDigest: digest } }, result, expected)
  assert.equal(wrong.ok, false)
  assert.ok(wrong.errors.some(e => e.includes('does not match the implementation subject digest')))
  const self = validateReviewArtifact({ kind: 'review', authorSession: 'session-implementer', parentId: 'art_result', structured: { ...structured, subjectDigest: expected } }, result, expected)
  assert.equal(self.ok, false)
  assert.ok(self.errors.some(e => e.includes('reviewed artifact author')))
  const wrongParent = validateReviewArtifact({ kind: 'review', authorSession: 'session-reviewer', parentId: 'art_plan', structured: { ...structured, subjectDigest: expected } }, { id: 'art_plan', kind: 'plan', author_session: 'session-implementer' }, expected)
  assert.equal(wrongParent.ok, false)
  assert.ok(wrongParent.errors.some(e => e.includes('implementation result artifact')))
  const noCommits = validateReviewArtifact({ kind: 'review', authorSession: 'session-reviewer', parentId: 'art_result', structured: { reviewType: 'implementation', subjectDigest: digest } }, result, null)
  assert.equal(noCommits.ok, false)
  assert.ok(noCommits.errors.some(e => e.includes('structured.implementation.commits')))
})

test('release review binds an approved implementation review + deployment manifest digest; failed/unapproved parent refused', async () => {
  const implReview = { id: 'art_review_impl', assignment_id: 'asg-1', parent_id: 'art_result', kind: 'review', author_session: 'session-reviewer', title: 'Implementation review', body_md: 'body', structured: JSON.stringify({ reviewType: 'implementation', verdict: 'approve', subjectDigest: digest }), status: 'submitted', created_at: 't', updated_at: 't' }
  const manifest = 'c'.repeat(64)
  const structured = { reviewType: 'release', verdict: 'approve', deployment: { manifestSha256: manifest } }
  const expected = await reviewSubjectDigest(implReview, structured)
  assert.match(expected, /^[a-f0-9]{64}$/)
  const ok = validateReviewArtifact({ kind: 'review', authorSession: 'session-release-reviewer', parentId: 'art_review_impl', structured: { ...structured, subjectDigest: expected } }, implReview, expected)
  assert.equal(ok.ok, true, ok.errors.join('; '))
  assert.notEqual(await reviewSubjectDigest(implReview, { ...structured, deployment: { manifestSha256: 'd'.repeat(64) } }), expected)
  const wrong = validateReviewArtifact({ kind: 'review', authorSession: 'session-release-reviewer', parentId: 'art_review_impl', structured: { ...structured, subjectDigest: digest } }, implReview, expected)
  assert.equal(wrong.ok, false)
  assert.ok(wrong.errors.some(e => e.includes('does not match the release subject digest')))
  const unapproved = { ...implReview, structured: JSON.stringify({ reviewType: 'implementation', verdict: 'return', subjectDigest: digest }) }
  const notApproved = validateReviewArtifact({ kind: 'review', authorSession: 'session-release-reviewer', parentId: 'art_review_impl', structured: { ...structured, subjectDigest: expected } }, unapproved, expected)
  assert.equal(notApproved.ok, false)
  assert.ok(notApproved.errors.some(e => e.includes('approved implementation review')))
  const wrongParent = validateReviewArtifact({ kind: 'review', authorSession: 'session-release-reviewer', parentId: 'art_result', structured: { ...structured, subjectDigest: expected } }, { id: 'art_result', kind: 'research', author_session: 'session-implementer' }, expected)
  assert.equal(wrongParent.ok, false)
  assert.ok(wrongParent.errors.some(e => e.includes('verified implementation review artifact')))
  const noManifest = validateReviewArtifact({ kind: 'review', authorSession: 'session-release-reviewer', parentId: 'art_review_impl', structured: { reviewType: 'release', subjectDigest: digest } }, implReview, null)
  assert.equal(noManifest.ok, false)
  assert.ok(noManifest.errors.some(e => e.includes('deployment.manifestSha256')))
  const self = validateReviewArtifact({ kind: 'review', authorSession: 'session-reviewer', parentId: 'art_review_impl', structured: { ...structured, subjectDigest: expected } }, implReview, expected)
  assert.equal(self.ok, false)
  assert.ok(self.errors.some(e => e.includes('reviewed artifact author')))
})

test('unknown reviewType is refused; omitted reviewType stays planning', () => {
  const unknown = validateReviewArtifact({ kind: 'review', authorSession: 'session-reviewer', parentId: 'art_plan', structured: { reviewType: 'weird', subjectDigest: digest } }, parent, digest)
  assert.equal(unknown.ok, false)
  assert.ok(unknown.errors.some(e => e.includes('reviewType must be planning|implementation|release')))
  assert.equal(REVIEW_TYPES.length, 3)
})
