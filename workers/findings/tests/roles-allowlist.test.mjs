import test from 'node:test'
import assert from 'node:assert/strict'
import { createAssignment } from '../src/planning.mjs'
import { createRunbook } from '../src/runbooks.mjs'

// No-op D1 shim: the allowlist is checked before any write, so the shim only
// needs to satisfy the .prepare().bind().{all,first,run} surface for the
// accepted-role path to reach its insert and read back null.
function noopD1() {
  const stmt = () => ({
    bind() { return stmt() },
    async all() { return { results: [] } },
    async first() { return null },
    async run() { return { meta: { changes: 0 } } },
  })
  return { prepare() { return stmt() }, async batch() { return [] } }
}
const env = { FINDINGS_DB: noopD1() }

test('planning allowlist accepts role worker and rejects an unknown role', async () => {
  const accepted = await createAssignment(env, { id: 'asg-worker', role: 'worker', title: 'T', brief: 'B', inputs: [], dependsOn: [] })
  assert.equal(accepted.ok, true, JSON.stringify(accepted.errors))
  assert.equal(accepted.status, 201)

  const rejected = await createAssignment(env, { id: 'asg-unknown', role: 'unknown', title: 'T', brief: 'B' })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.status, 400)
  assert.ok(rejected.errors.some(e => e.includes('role')))
})

test('runbooks allowlist accepts roleId rt/worker and rejects an unknown roleId', async () => {
  const runbook = {
    id: 'rb/worker-lap', name: 'Worker lap', version: '2026-12', roleId: 'rt/worker', roleVersion: '2026-12', purpose: 'Worker', readme: 'r',
    endpoints: [{ key: 'findings', name: 'Findings', transport: 'streamable-http', url: 'https://x' }],
  }
  const accepted = await createRunbook(env, runbook)
  assert.equal(accepted.ok, true, JSON.stringify(accepted.errors))
  assert.equal(accepted.status, 201)

  const rejected = await createRunbook(env, { ...runbook, roleId: 'rt/unknown' })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.status, 400)
  assert.ok(rejected.errors.some(e => e.includes('roleId')))
})
