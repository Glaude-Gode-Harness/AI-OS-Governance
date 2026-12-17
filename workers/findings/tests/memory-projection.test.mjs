import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import worker from '../src/index.mjs'

const MIG = new URL('../migrations/', import.meta.url)
const SQL = [
  readFileSync(new URL('0009_memory_settings.sql', MIG), 'utf8'),
  readFileSync(new URL('0024_document_projections.sql', MIG), 'utf8'),
]
const FINDINGS = 'findings-test'
const HOST = 'host-test'
const AT = '2026-12-17T00:00:00.000Z'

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
  const env = { FINDINGS_TOKEN: FINDINGS, HOST_TOKEN: HOST, FINDINGS_DB: makeD1(db) }
  return { env, db }
}

function get(env, path, bearer = FINDINGS) {
  return worker.fetch(new Request(`https://worker.test${path}`, {
    method: 'GET',
    headers: { authorization: `Bearer ${bearer}` },
  }), env)
}

test('memory projection: bearer-gated; null when no document projection is active; resolves the active head', async () => {
  const { env, db } = makeEnv()

  // Bearer gate (same gate as the rest of /api/memory reads).
  const unauth = await get(env, '/api/memory/projection', 'wrong-token')
  assert.equal(unauth.status, 401)

  // No projection activated yet: explicit null (the memory digest gate falls back to the D1 prompt).
  let res = await get(env, '/api/memory/projection?targetPath=AGENTS.md')
  assert.equal(res.status, 200)
  let data = await res.json()
  assert.equal(data.ok, true)
  assert.equal(data.projection, null)

  // Two immutable revisions; the explicit head selects the active one.
  const contentV1 = '# AGENTS\n\nv1\n'
  const contentV2 = '# AGENTS\n\nv2\n'
  const digest = value => createHash('sha256').update(value, 'utf8').digest('hex')
  db.prepare(`INSERT INTO document_projection_documents (document_id, version, revision, target_path, format, source_type, content_sha256, content, status, source_refs_json, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run('agents-md', 'v1', 1, 'AGENTS.md', 'markdown', 'db-rows', digest(contentV1), contentV1, 'retired', '["rule:1"]', AT, AT)
  db.prepare(`INSERT INTO document_projection_documents (document_id, version, revision, target_path, format, source_type, content_sha256, content, status, source_refs_json, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run('agents-md', 'v2', 1, 'AGENTS.md', 'markdown', 'db-rows', digest(contentV2), contentV2, 'active', '["rule:1","rule:2"]', AT, AT)
  db.prepare(`INSERT INTO document_projection_heads (document_id, active_version, active_revision, updated_at) VALUES (?,?,?,?)`)
    .run('agents-md', 'v2', 1, AT)

  res = await get(env, '/api/memory/projection?targetPath=AGENTS.md')
  data = await res.json()
  assert.equal(data.ok, true)
  assert.equal(data.projection.documentId, 'agents-md')
  assert.equal(data.projection.version, 'v2')
  assert.equal(data.projection.revision, 1)
  assert.equal(data.projection.targetPath, 'AGENTS.md')
  assert.equal(data.projection.content, contentV2)
  assert.equal(data.projection.contentSha256, digest(contentV2))
  assert.equal(data.projection.sourceType, 'db-rows')
  assert.deepEqual(data.projection.sourceRefs, ['rule:1', 'rule:2'])

  // A different target path does not resolve this document.
  res = await get(env, '/api/memory/projection?targetPath=OTHER.md')
  data = await res.json()
  assert.equal(data.projection, null)

  // Explicit documentId selector.
  res = await get(env, '/api/memory/projection?documentId=agents-md&targetPath=')
  data = await res.json()
  assert.equal(data.projection.version, 'v2')
})
