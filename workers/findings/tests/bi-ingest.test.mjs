import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import worker from '../src/index.mjs'
import { validateResearchEnvelope, validateTemplateSyncEnvelope, normalizeEvidenceStatus } from '../src/bi-ingest.mjs'

const FINDINGS = 'findings-test'
const HOST = 'host-test'
const sha256 = value => createHash('sha256').update(value).digest('hex')

const W7 = '/home/jason/.dsh/storages/bi-research-workflow-20261216/staging/W7-INGESTION-ENVELOPE-20261216.json'
const SYNC = '/home/jason/.dsh/storages/bi-research-workflow-20261216/staging/W7-TEMPLATE-SYNC-ENVELOPE-41.json'
const SCHEMA = '/home/jason/.dsh/storages/bi-20261216/BI-SCHEMA.sql'
const hasFixtures = fs.existsSync(W7) && fs.existsSync(SYNC) && fs.existsSync(SCHEMA)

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

function call(env, path, body, { bearer = FINDINGS, host = HOST } = {}) {
  const headers = { 'content-type': 'application/json' }
  if (bearer) headers.authorization = `Bearer ${bearer}`
  if (host) headers['x-host-token'] = host
  return worker.fetch(new Request(`https://worker.test${path}`, { method: 'POST', headers, body: JSON.stringify(body) }), env)
}

function makeEnv() {
  const biDb = new DatabaseSync(':memory:')
  biDb.exec('PRAGMA foreign_keys = ON;')
  biDb.exec(fs.readFileSync(SCHEMA, 'utf8'))
  const sync = JSON.parse(fs.readFileSync(SYNC, 'utf8'))
  const findingsDb = new DatabaseSync(':memory:')
  findingsDb.exec('CREATE TABLE appbuilder_templates (id TEXT PRIMARY KEY, package_json_hash TEXT)')
  const ins = findingsDb.prepare('INSERT INTO appbuilder_templates (id, package_json_hash) VALUES (?, ?)')
  for (const l of sync.templateLinks) ins.run(l.source_id, l.package_json_hash ?? null)
  return { FINDINGS_TOKEN: FINDINGS, HOST_TOKEN: HOST, BI_DB: makeD1(biDb), FINDINGS_DB: makeD1(findingsDb), _bi: biDb, _findings: findingsDb }
}

test('evidence status normalization maps envelope values onto DB CHECK enums without ever producing verified', () => {
  assert.equal(normalizeEvidenceStatus('unverified'), 'observed')
  assert.equal(normalizeEvidenceStatus('partial'), 'observed')
  assert.equal(normalizeEvidenceStatus('proposal'), 'inferred')
  assert.equal(normalizeEvidenceStatus('inferred'), 'inferred')
  assert.equal(normalizeEvidenceStatus('nonsense'), null)
})

test('research validation fails closed on quote hash, endpoint, verified-relationship, count and rule-cap mismatches', () => {
  const base = {
    schema: 'bi-ingestion-envelope@1', envelopeType: 'ingest', idempotencyKey: 'k1', generated_at: '2026-12-16T00:00:00Z',
    ingestionRun: { id: 'run1', run_kind: 'ingest', digest: 'a'.repeat(64), started_at: '2026-12-16T00:00:00Z' },
    sourceDocuments: [{ id: 'source:1', title: 's', source_kind: 'web', access_status: 'open', retrieved_at: '2026-12-16T00:00:00Z' }],
    passages: [{ id: 'passage:1', document_id: 'source:1', locator: 'l', quote: 'q', quote_sha256: sha256('q'), created_at: 't' }],
    evidence: [{ id: 'evidence:1', evidence_kind: 'passage', source_document_id: 'source:1', quote: 'q', quote_sha256: sha256('q'), evidence_status: 'unverified', created_at: 't' }],
    claims: [{ id: 'claim:1', claim_kind: 'claim', title: 't', statement: 's', scope_type: 'global', scope_id: '*', status: 'draft', created_at: 't', updated_at: 't' }],
    nodes: [{ id: 'n1', node_type: 'concept', label: 'n', scope_type: 'global', scope_id: '*', status: 'active', current_version: 1 }, { id: 'n2', node_type: 'concept', label: 'm', scope_type: 'global', scope_id: '*', status: 'active', current_version: 1 }],
    nodeVersions: [{ id: 'nv1', node_id: 'n1', version: 1, label: 'n', properties_json: '{}', evidence_status: 'observed', change_reason: 'x', valid_from: '2026-12-16T00:00:00Z', created_at: '2026-12-16T00:00:00Z', digest: 'b'.repeat(64) }],
    edges: [{ id: 'e1', edge_type: 'about_topic', source_node_id: 'n1', target_node_id: 'n2', scope_type: 'global', scope_id: '*', status: 'active', current_version: 1 }],
    edgeVersions: [{ id: 'ev1', edge_id: 'e1', version: 1, relationship: 'about_topic', properties_json: '{}', evidence_status: 'inferred', evidence_id: 'evidence:1', change_reason: 'derived justification', valid_from: '2026-12-16T00:00:00Z', created_at: '2026-12-16T00:00:00Z', digest: 'c'.repeat(64) }],
    counts: { sourceDocuments: 1, passages: 1, evidence: 1, claims: 1, nodes: 2, nodeVersions: 1, edges: 1, edgeVersions: 1 },
  }
  assert.equal(validateResearchEnvelope(base).ok, true)
  assert.equal(validateResearchEnvelope({ ...base, passages: [{ ...base.passages[0], quote_sha256: sha256('other') }] }).ok, false)
  assert.equal(validateResearchEnvelope({ ...base, edges: [{ ...base.edges[0], target_node_id: 'missing' }] }).ok, false)
  assert.equal(validateResearchEnvelope({ ...base, edgeVersions: [{ ...base.edgeVersions[0], evidence_status: 'verified' }] }).ok, false)
  assert.equal(validateResearchEnvelope({ ...base, counts: { ...base.counts, nodes: 5 } }).ok, false)
  assert.equal(validateResearchEnvelope({ ...base, rules: Array.from({ length: 21 }, (_, i) => ({ id: `rule:${i}`, rule_id: `r${i}`, statement: 's', status: 'candidate_unverified', evidence_status: 'unverified' })) }).ok, false)
  assert.equal(validateResearchEnvelope({ ...base, ingestionRun: { ...base.ingestionRun, digest: 'nothex' } }).ok, false)
})

test('template sync validation requires exactly 41 links and valid snapshots', () => {
  const links = Array.from({ length: 41 }, (_, i) => ({
    template_id: `t${i}`, source_database: 'race_team_findings', source_table: 'appbuilder_templates', source_id: `t${i}`,
    source_hash: 'a'.repeat(40), package_json_hash: 'a'.repeat(40), name: `n${i}`, snapshot_digest: 'b'.repeat(64), snapshot_json: '{}',
  }))
  const base = {
    schema: 'bi-ingestion-envelope@1', envelopeType: 'sync_templates', idempotencyKey: 'k2', generated_at: '2026-12-16T00:00:00Z',
    ingestionRun: { id: 'run2', run_kind: 'sync_templates', digest: 'd'.repeat(64), started_at: '2026-12-16T00:00:00Z' },
    templateLinks: links,
    templateKgAttachments: [{ id: 'a1', template_id: 't0', attachment_kind: 'binding', normalized_id: 'binding:x', evidence_status: 'observed' }],
    nodes: [], nodeVersions: [], edges: [], edgeVersions: [],
    counts: { templateLinks: 41, templateKgAttachments: 1, nodes: 0, nodeVersions: 0, edges: 0, edgeVersions: 0 },
    snapshot_digest: 'e'.repeat(64),
  }
  assert.equal(validateTemplateSyncEnvelope(base).ok, true)
  assert.equal(validateTemplateSyncEnvelope({ ...base, templateLinks: links.slice(0, 40), counts: { ...base.counts, templateLinks: 40 } }).ok, false)
})

test('W7 research + template sync ingest end-to-end into a real SQLite BI schema with staging fixtures', { skip: !hasFixtures }, async () => {
  assert.equal(sha256(fs.readFileSync(W7)), '3c6995251bb1e1a5e36b5547dc6b7a45fec556e6482ada9eaadfda35e7d0f53c')
  assert.equal(sha256(fs.readFileSync(SYNC)), '1c823026e1e3cf2020fb848f03cf12d47886a4d662dbb246fe7da170d4cbc9a6')
  const env = makeEnv()
  const research = JSON.parse(fs.readFileSync(W7, 'utf8'))
  const sync = JSON.parse(fs.readFileSync(SYNC, 'utf8'))

  const bad = await call(env, '/api/bi/ingest', { idempotencyKey: research.idempotencyKey, envelope: research }, { host: 'wrong' })
  assert.equal(bad.status, 403)

  const r1 = await call(env, '/api/bi/ingest', { requestId: 'req-1', idempotencyKey: research.idempotencyKey, envelope: research })
  assert.equal(r1.status, 200, JSON.stringify(await r1.clone().json()))
  const b1 = await r1.json()
  assert.equal(b1.ok, true)
  assert.equal(b1.result.counts.claims, 177)
  assert.equal(b1.result.counts.nodes, 830)
  assert.equal(b1.result.counts.edges, 1383)
  assert.equal(b1.result.counts.verticalExamples, 79)
  assert.equal(b1.result.counts.rules, 20)
  assert.equal(b1.result.counts.ruleSources, 66)
  const count = (sql) => env._bi.prepare(sql).get().c
  const synthetic = env._bi.prepare("SELECT COUNT(*) AS c FROM source_documents WHERE id = 'source:owner-directive'").get().c
  assert.equal(synthetic, 1)
  for (const [table, expected] of [['source_documents', 10], ['source_passages', 177], ['evidence', 177], ['claims', 177], ['claim_citations', 177], ['nodes', 830], ['node_versions', 830], ['edges', 1383], ['edge_versions', 1383], ['verticals', 4], ['vertical_examples', 79], ['rules', 20], ['rule_sources', 66]]) {
    assert.equal(count(`SELECT COUNT(*) AS c FROM ${table}`), expected, `${table} count`)
  }
  assert.equal(env._bi.prepare("SELECT COUNT(*) AS c FROM evidence WHERE evidence_status = 'verified'").get().c, 0)

  const replay = await call(env, '/api/bi/ingest', { requestId: 'req-1', idempotencyKey: research.idempotencyKey, envelope: research })
  assert.equal(replay.status, 200)
  const replayBody = await replay.json()
  assert.equal(replayBody.result.idempotentReplay, true)
  assert.equal(count('SELECT COUNT(*) AS c FROM nodes'), 830)

  const s1 = await call(env, '/api/bi/sync-templates', { requestId: 'req-2', idempotencyKey: sync.idempotencyKey, envelope: sync })
  assert.equal(s1.status, 200, JSON.stringify(await s1.clone().json()))
  const sBody = await s1.json()
  assert.equal(sBody.ok, true)
  assert.equal(sBody.result.counts.templateLinks, 41)
  assert.equal(sBody.result.counts.templateKgAttachments, 543)
  for (const [table, expected] of [['appbuilder_template_links', 41], ['template_kg_attachments', 543], ['nodes', 1133], ['edges', 1835], ['node_versions', 1133], ['edge_versions', 1835], ['template_sync_runs', 1], ['ingestion_runs', 2]]) {
    assert.equal(count(`SELECT COUNT(*) AS c FROM ${table}`), expected, `${table} count after sync`)
  }
  const syncRun = env._bi.prepare("SELECT status, row_count, snapshot_digest FROM template_sync_runs WHERE id = ?").get(sync.ingestionRun.id)
  assert.equal(syncRun.status, 'completed')
  assert.equal(syncRun.row_count, 41)
  assert.equal(syncRun.snapshot_digest, sync.snapshot_digest)

  // source mismatch -> failed run, no additional template links/attachments
  env._findings.prepare("UPDATE appbuilder_templates SET package_json_hash = 'ffffffffffffffffffffffffffffffffffffffff' WHERE id = ?").run('agent-commerce-analytics-template')
  const tampered = { ...sync, idempotencyKey: sync.idempotencyKey + '-tampered', ingestionRun: { ...sync.ingestionRun, id: 'bi-sync-templates-tampered', digest: '1'.repeat(64) } }
  const badSync = await call(env, '/api/bi/sync-templates', { requestId: 'req-3', idempotencyKey: tampered.idempotencyKey, envelope: tampered })
  assert.equal(badSync.status, 422)
  const failed = await env._bi.prepare("SELECT status FROM template_sync_runs WHERE id = ?").get('bi-sync-templates-tampered')
  assert.equal(failed.status, 'failed')
  assert.equal(count('SELECT COUNT(*) AS c FROM appbuilder_template_links'), 41)
  assert.equal(count('SELECT COUNT(*) AS c FROM template_kg_attachments'), 543)
})
