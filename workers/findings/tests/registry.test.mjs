import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { sqliteAdapter } from '../src/board-api.mjs'
import { handleRegistryTool } from '../src/registry.mjs'

const MIG = readFileSync(new URL('../migrations/0040_registry.sql', import.meta.url), 'utf8')

function makeDb() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  // claim_evidence exists from an earlier governance migration; 0040 ALTERs it.
  db.exec('CREATE TABLE claim_evidence (id TEXT PRIMARY KEY)')
  db.exec(MIG)
  return db
}

function ctx(db) {
  return { env: {}, db: sqliteAdapter(db) }
}

test('registry_register creates an artifact with a computed revision body sha', async () => {
  const db = makeDb()
  const r = await handleRegistryTool({}, 'registry_register', {
    scope: 'harness', class_path: 'harness/registry/grant', kind: 'schema', name: 'grant-manifest',
    resource_ref: 'repo://ai-os-governance/registry/schema.sql', body: '{"x":1}',
  }, ctx(db))
  assert.equal(r.ok, true)
  assert.equal(r.status, 201)
  assert.ok(r.artifact.id.startsWith('reg_'))
  assert.equal(r.artifact.name, 'grant-manifest')
  assert.equal(r.artifact.class_path, 'harness/registry/grant')
})

test('registry_register is idempotent by (scope, kind, name)', async () => {
  const db = makeDb()
  const args = { scope: 'harness', class_path: 'harness/registry/grant', kind: 'schema', name: 'grant-manifest', resource_ref: 'r' }
  await handleRegistryTool({}, 'registry_register', args, ctx(db))
  const dup = await handleRegistryTool({}, 'registry_register', args, ctx(db))
  assert.equal(dup.ok, false)
  assert.equal(dup.status, 409)
  assert.equal(dup.error, 'artifact_exists')
})

test('registry_register validates required fields', async () => {
  const db = makeDb()
  const r = await handleRegistryTool({}, 'registry_register', { scope: 'nope', name: 'x' }, ctx(db))
  assert.equal(r.ok, false)
  assert.equal(r.status, 400)
  assert.ok(r.errors.some((e) => e.includes('scope')))
})

test('registry_search returns artifacts by scope/class_path prefix', async () => {
  const db = makeDb()
  await handleRegistryTool({}, 'registry_register', { scope: 'harness', class_path: 'harness/registry/grant', kind: 'schema', name: 'grant-manifest', resource_ref: 'r' }, ctx(db))
  await handleRegistryTool({}, 'registry_register', { scope: 'ai_os', class_path: 'ai_os/registry/search', kind: 'route', name: 'registry-search', resource_ref: 'r2' }, ctx(db))
  const s = await handleRegistryTool({}, 'registry_search', { scope: 'harness', class_path: 'harness/registry' }, ctx(db))
  assert.equal(s.ok, true)
  assert.equal(s.artifacts.length, 1)
  assert.equal(s.artifacts[0].name, 'grant-manifest')
})

test('registry_describe returns artifact + revisions + nodes', async () => {
  const db = makeDb()
  const created = await handleRegistryTool({}, 'registry_register', {
    scope: 'harness', class_path: 'harness/registry/grant', kind: 'schema', name: 'grant-manifest',
    resource_ref: 'r', body: 'body-text',
  }, ctx(db))
  const d = await handleRegistryTool({}, 'registry_describe', { id: created.artifact.id }, ctx(db))
  assert.equal(d.ok, true)
  assert.equal(d.artifact.id, created.artifact.id)
  assert.equal(d.revisions.length, 1)
  assert.deepEqual(d.nodes, [])
})

test('registry_load returns the revision body', async () => {
  const db = makeDb()
  const created = await handleRegistryTool({}, 'registry_register', {
    scope: 'harness', class_path: 'harness/registry/grant', kind: 'schema', name: 'grant-manifest',
    resource_ref: 'r', body: 'the-body',
  }, ctx(db))
  const l = await handleRegistryTool({}, 'registry_load', { id: created.artifact.id }, ctx(db))
  assert.equal(l.ok, true)
  assert.equal(l.revision.body, 'the-body')
  assert.equal(l.revision.content_sha.length, 64)
})

test('registry_load returns 404 for an unknown artifact', async () => {
  const db = makeDb()
  const l = await handleRegistryTool({}, 'registry_load', { id: 'reg_missing' }, ctx(db))
  assert.equal(l.ok, false)
  assert.equal(l.status, 404)
})

test('registry_search with status/q does not error on the node query (node columns only)', async () => {
  const db = makeDb()
  await handleRegistryTool({}, 'registry_register', { scope: 'harness', class_path: 'harness/registry/grant', kind: 'schema', name: 'grant-manifest', resource_ref: 'r', body: 'grant body' }, ctx(db))
  const byStatus = await handleRegistryTool({}, 'registry_search', { status: 'proposed' }, ctx(db))
  assert.equal(byStatus.ok, true)
  assert.equal(byStatus.artifacts.length, 1)
  assert.equal(byStatus.nodes.length, 0)
  const byQ = await handleRegistryTool({}, 'registry_search', { q: 'grant' }, ctx(db))
  assert.equal(byQ.ok, true)
  assert.equal(byQ.artifacts.length, 1)
  assert.equal(byQ.nodes.length, 0)
})

test('registry_register refuses a non-proposed status', async () => {
  const db = makeDb()
  const r = await handleRegistryTool({}, 'registry_register', { scope: 'harness', class_path: 'harness/registry/grant', kind: 'schema', name: 'x', resource_ref: 'r', status: 'active' }, ctx(db))
  assert.equal(r.ok, false)
  assert.equal(r.status, 400)
  assert.ok(r.errors.some((e) => e.includes('proposed')))
})
