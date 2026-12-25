import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import worker from '../src/index.mjs'

const FINDINGS = 'findings-test'
const HOST = 'host-test'
const sha = value => createHash('sha256').update(value).digest('hex')
const W7 = '/home/jason/.dsh/storages/bi-research-workflow-20261216/staging/W7-INGESTION-ENVELOPE-20261216.json'
const SYNC = '/home/jason/.dsh/storages/bi-research-workflow-20261216/staging/W7-TEMPLATE-SYNC-ENVELOPE-41.json'
const SCHEMA = '/home/jason/.dsh/storages/bi-20261216/BI-SCHEMA.sql'
const FTS_MIGRATION = fileURLToPath(new URL('../bi-migrations/0001_bi_search_fts.sql', import.meta.url))
const fixtures = fs.existsSync(W7) && fs.existsSync(SYNC) && fs.existsSync(SCHEMA) && fs.existsSync(FTS_MIGRATION)
const USER_SCHEMA = "name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'"

function makeD1(db) {
  function statement(sql, params = []) {
    return {
      bind(...next) { return statement(sql, next) },
      async all() { return { results: db.prepare(sql).all(...params) } },
      async first() { return db.prepare(sql).get(...params) ?? null },
      async run() { const result = db.prepare(sql).run(...params); return { meta: { changes: Number(result.changes ?? 0) } } },
    }
  }
  return { prepare(sql) { return statement(sql) }, async batch(statements) { db.exec('BEGIN'); try { for (const s of statements) await s.run(); db.exec('COMMIT') } catch (e) { db.exec('ROLLBACK'); throw e } return [] } }
}

function applyFts(db) {
  db.exec(fs.readFileSync(FTS_MIGRATION, 'utf8'))
}

function schemaCounts(db) {
  const rows = db.prepare(`SELECT type, COUNT(*) AS n FROM sqlite_master WHERE ${USER_SCHEMA} GROUP BY type`).all()
  const out = { table: 0, view: 0, trigger: 0, index: 0 }
  for (const row of rows) out[row.type] = Number(row.n)
  return { tables: out.table, views: out.view, triggers: out.trigger, indexes: out.index }
}

const EXTRA_CLAIMS = [
  // Unique scope/ACL/status probe rows ("zqomega" appears only in these rows).
  ['claim:global-shared', 'Global zqomega claim', 'Zqomega global statement', 'global', '*', 'active', '2026-12-24T00:00:01.000Z'],
  ['claim:re-shared', 'Real estate zqomega claim', 'Zqomega vertical real-estate statement', 'vertical', 'real-estate', 'active', '2026-12-24T00:00:02.000Z'],
  ['claim:mortgage-shared', 'Mortgage zqomega claim', 'Zqomega vertical mortgage statement', 'vertical', 'mortgage', 'active', '2026-12-24T00:00:03.000Z'],
  ['claim:product-shared', 'Product zqomega claim', 'Zqomega product real-estate-intel statement', 'product', 'real-estate-intel', 'active', '2026-12-24T00:00:04.000Z'],
  ['claim:product-out-shared', 'Out product zqomega claim', 'Zqomega product mortgage-intel statement', 'product', 'mortgage-intel', 'active', '2026-12-24T00:00:05.000Z'],
  ['claim:profile-shared', 'Profile zqomega claim', 'Zqomega profile advisor-default statement', 'profile', 'advisor-default', 'active', '2026-12-24T00:00:06.000Z'],
  ['claim:draft-shared', 'Draft zqomega claim', 'Zqomega draft statement', 'global', '*', 'draft', '2026-12-24T00:00:07.000Z'],
  // Out-of-scope-only term.
  ['claim:mortgage-only', 'Mortgage zqmortgageonly claim', 'Zqmortgageonly mortgage-only statement', 'vertical', 'mortgage', 'active', '2026-12-24T00:00:08.000Z'],
  // Two-character query term (below trigram minimum) for LIKE fallback.
  ['claim:short-zx', 'Zx marker', 'Zqshortzx marker for short queries', 'global', '*', 'active', '2026-12-24T00:00:09.000Z'],
  // Literal special-character rows for FTS/LIKE equivalence.
  ['claim:special-1', 'Literal 100% and under_score', 'Quote "test" and back\\slash plus pingora (v2)', 'global', '*', 'active', '2026-12-24T00:00:10.000Z'],
  ['claim:special-2', 'Operator words reward OR pingora NEAR cohort', 'Parentheses (v2)*star and colon: term', 'global', '*', 'active', '2026-12-24T00:00:11.000Z'],
  ['claim:special-3', 'Asterisk * wildcard and question? mark', 'Dash - and plus + signs', 'global', '*', 'active', '2026-12-24T00:00:12.000Z'],
  // Non-ASCII rows: LIKE is case-sensitive for non-ASCII, so these must stay on the LIKE path.
  ['claim:accent-lower', 'Café zqaccent lower', 'Café zqaccent statement', 'global', '*', 'active', '2026-12-24T00:00:13.000Z'],
  ['claim:accent-upper', 'CAFÉ zqaccent upper', 'CAFÉ zqaccent statement', 'global', '*', 'active', '2026-12-24T00:00:14.000Z'],
]

async function seededEnv({ fts = 'none' } = {}) {
  const biDb = new DatabaseSync(':memory:')
  biDb.exec('PRAGMA foreign_keys = ON;')
  biDb.exec(fs.readFileSync(SCHEMA, 'utf8'))
  if (fts === 'before') applyFts(biDb)
  const sync = JSON.parse(fs.readFileSync(SYNC, 'utf8'))
  const findingsDb = new DatabaseSync(':memory:')
  findingsDb.exec('CREATE TABLE appbuilder_templates (id TEXT PRIMARY KEY, package_json_hash TEXT)')
  const ins = findingsDb.prepare('INSERT INTO appbuilder_templates (id, package_json_hash) VALUES (?, ?)')
  for (const l of sync.templateLinks) ins.run(l.source_id, l.package_json_hash ?? null)
  const env = { FINDINGS_TOKEN: FINDINGS, HOST_TOKEN: HOST, BI_DB: makeD1(biDb), FINDINGS_DB: makeD1(findingsDb), BI_READ_PRINCIPAL: 'bi-reader' }
  const research = JSON.parse(fs.readFileSync(W7, 'utf8'))
  const post = (path, body) => worker.fetch(new Request(`https://worker.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${FINDINGS}`, 'x-host-token': HOST }, body: JSON.stringify(body) }), env)
  assert.equal((await post('/api/bi/ingest', { requestId: 'r1', idempotencyKey: research.idempotencyKey, envelope: research })).status, 200)
  assert.equal((await post('/api/bi/sync-templates', { requestId: 'r2', idempotencyKey: sync.idempotencyKey, envelope: sync })).status, 200)
  // BI principal with bi.read scoped to real-estate, product real-estate-intel and profile advisor-default.
  biDb.exec("INSERT INTO principals (id, principal_kind, subject, display_name, status, created_at, updated_at) VALUES ('bi:reader','service','bi-reader','BI reader','active','t','t')")
  biDb.exec("INSERT INTO roles (id, name, description, status) VALUES ('role:reader','bi-reader','BI read role','active')")
  biDb.exec("INSERT INTO role_permissions (role_id, permission) VALUES ('role:reader','bi.read')")
  const pr = biDb.prepare("INSERT INTO principal_roles (principal_id, role_id, scope_type, scope_id, granted_by, granted_at, expires_at) VALUES ('bi:reader','role:reader',?,?,'owner','t',NULL)")
  pr.run('vertical', 'real-estate'); pr.run('product', 'real-estate-intel'); pr.run('profile', 'advisor-default')
  const insClaim = biDb.prepare("INSERT INTO claims (id, claim_kind, title, statement, scope_type, scope_id, status, created_at, updated_at) VALUES (?, 'claim', ?, ?, ?, ?, ?, ?, ?)")
  for (const [id, title, statement, scopeType, scopeId, status, at] of EXTRA_CLAIMS) insClaim.run(id, title, statement, scopeType, scopeId, status, at, at)
  if (fts === 'after') applyFts(biDb)
  env._bi = biDb
  return env
}

function search(env, params) {
  return worker.fetch(new Request(`https://worker.test/api/bi/read/search?${new URLSearchParams(params)}`, { headers: { authorization: `Bearer ${FINDINGS}` } }), env).then(r => r.json().then(body => ({ status: r.status, body })))
}

function ids(body) {
  return {
    claims: (body.results?.claims ?? []).map(c => c.id).sort(),
    rules: (body.results?.rules ?? []).map(r => r.id).sort(),
    templates: (body.results?.templates ?? []).map(t => t.template_id).sort(),
    evidence: (body.results?.evidence ?? []).map(e => e.id).sort(),
  }
}

function citationKeys(body) {
  return {
    claims: Object.fromEntries((body.results?.claims ?? []).map(c => [c.id, (c.citations ?? []).map(x => `${x.evidenceId}|${x.quoteSha256}|${x.locator}`).sort()])),
    evidence: (body.results?.evidence ?? []).map(e => e.id).sort(),
    top: (body.citations ?? []).map(c => `${c.evidenceId}|${c.quoteSha256}|${c.locator}|${c.claimId ?? ''}`).sort(),
    unknownCodes: (body.unknowns ?? []).map(u => u.code).sort(),
  }
}

const queries = ['reward', 'denominator', 'cohort', 'agent', 'commerce', 'workflow']

test('FTS migration applies cleanly to the BI schema, is idempotent, and backfills all searchable rows', { skip: !fixtures }, async () => {
  const env = await seededEnv({ fts: 'after' })
  const db = env._bi
  // Host USER_SCHEMA counts: before 33/4/14; FTS adds 4 virtual + 20 shadow tables and 10 sync triggers.
  assert.deepEqual(schemaCounts(db), { tables: 57, views: 4, triggers: 24, indexes: 34 })
  const count = (table) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n)
  assert.ok(count('claims') > 0)
  assert.equal(count('bi_fts_claims'), count('claims'))
  assert.equal(count('bi_fts_rules'), count('rules'))
  assert.equal(count('bi_fts_evidence'), count('evidence'))
  assert.equal(count('bi_fts_templates'), count('appbuilder_template_links'))
  // The 10 FTS sync triggers exist and are attached to the four base tables.
  const triggers = db.prepare("SELECT name, tbl_name FROM sqlite_master WHERE type='trigger' AND name LIKE 'trg_bi_fts_%' ORDER BY name").all()
  assert.equal(triggers.length, 10)
  assert.deepEqual([...new Set(triggers.map(t => t.tbl_name))].sort(), ['appbuilder_template_links', 'claims', 'evidence', 'rules'])
  // Re-running the migration (idempotent retry) rebuilds the index without duplicating rows or objects.
  const before = { claims: count('bi_fts_claims'), rules: count('bi_fts_rules'), evidence: count('bi_fts_evidence'), templates: count('bi_fts_templates'), schema: schemaCounts(db) }
  applyFts(db)
  const after = { claims: count('bi_fts_claims'), rules: count('bi_fts_rules'), evidence: count('bi_fts_evidence'), templates: count('bi_fts_templates'), schema: schemaCounts(db) }
  assert.deepEqual(after, before)
})

test('FTS-backed search matches the LIKE path exactly and reports retrieval mode', { skip: !fixtures }, async () => {
  const ftsEnv = await seededEnv({ fts: 'after' })
  const likeEnv = await seededEnv({ fts: 'none' })
  let sawFtsMatches = 0
  for (const q of [...queries, 'zzz-no-such-bi-term']) {
    // limit 50 (> matching rows for these fixture queries) so the comparison covers the
    // complete match set: FTS ranks by bm25, while the LIKE path keeps its original
    // updated_at order, so top-N slices may legitimately differ in order and membership.
    const [a, b] = [await search(ftsEnv, { q, limit: '50' }), await search(likeEnv, { q, limit: '50' })]
    assert.equal(a.body.schema_version, 'bi.read@1')
    assert.equal(a.status, 200)
    assert.equal(b.status, 200)
    assert.equal(a.body.status, b.body.status, `same status for q=${q}`)
    assert.deepEqual(citationKeys(a.body), citationKeys(b.body), `same citations/unknowns for q=${q}`)
    const total = Object.values(ids(a.body)).reduce((n, list) => n + list.length, 0)
    if (total > 0) {
      for (const [group, list] of Object.entries(ids(a.body))) assert.ok(list.length < 50, `${group} for q=${q} fits under the limit`)
      assert.deepEqual(ids(a.body), ids(b.body), `same complete rows for q=${q}`)
      sawFtsMatches++
      assert.equal(a.body.retrieval.mode, 'fts', `FTS path used for q=${q}`)
      assert.deepEqual(a.body.retrieval.fallbackReasons, [], `no fallback for q=${q}`)
    } else {
      assert.deepEqual(ids(a.body), ids(b.body), `same complete rows for q=${q}`)
      assert.equal(a.body.status, 'unknown')
      assert.equal(a.body.unknowns[0].code, 'no_match')
    }
    // The LIKE-only environment (no FTS tables) degrades explicitly to the original path.
    assert.equal(b.body.retrieval.mode, 'like')
    assert.deepEqual(b.body.retrieval.fallbackReasons, ['fts_unavailable'])
  }
  assert.ok(sawFtsMatches >= 5, 'at least five of the fixture queries matched via FTS')
  // 'reward' hits claims, rules and evidence in the W7 corpus (templates are covered by 'agent'/'commerce').
  const reward = (await search(ftsEnv, { q: 'reward', limit: '10' })).body
  assert.ok(reward.results.claims.length > 0 && reward.results.rules.length > 0 && reward.results.evidence.length > 0)
  assert.ok(reward.citations.length > 0)
  assert.ok(reward.results.claims.every(c => Array.isArray(c.citations)))
  // Relevance order (FTS path only): a short title match ranks ahead of a longer body-only match.
  ftsEnv._bi.exec("INSERT INTO claims (id, claim_kind, title, statement, scope_type, scope_id, status, created_at, updated_at) VALUES ('claim:rank-title','claim','Zqrankterm','short','global','*','active','t','t'), ('claim:rank-body','claim','Other subject','a much longer statement containing zqrankterm and many additional words to lower its relevance score','global','*','active','t','t')")
  const ranked = (await search(ftsEnv, { q: 'zqrankterm', limit: '10' })).body
  assert.equal(ranked.retrieval.mode, 'fts')
  assert.equal(ranked.results.claims[0].id, 'claim:rank-title')
  assert.ok(ranked.results.claims.some(c => c.id === 'claim:rank-body'))
  const agent = (await search(ftsEnv, { q: 'agent', limit: '10' })).body
  assert.ok(agent.results.templates.length > 0, 'template names/descriptions are searchable through FTS')
})

test('FTS and backfill agree: triggers on ingest populate the same index as the backfill', { skip: !fixtures }, async () => {
  const triggerEnv = await seededEnv({ fts: 'before' }) // triggers populate during W7 ingest + template sync
  const backfillEnv = await seededEnv({ fts: 'after' }) // migration backfills already-seeded rows
  const count = (env, table) => Number(env._bi.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n)
  for (const base of ['claims', 'rules', 'evidence', 'appbuilder_template_links']) {
    const ftsTable = { claims: 'bi_fts_claims', rules: 'bi_fts_rules', evidence: 'bi_fts_evidence', appbuilder_template_links: 'bi_fts_templates' }[base]
    assert.equal(count(triggerEnv, ftsTable), count(backfillEnv, ftsTable), `${ftsTable} rows equal`)
    assert.equal(count(triggerEnv, ftsTable), count(triggerEnv, base), `${ftsTable} matches base`)
  }
  for (const q of ['reward', 'denominator', 'agent', 'commerce']) {
    const a = (await search(triggerEnv, { q, limit: '20' })).body
    const b = (await search(backfillEnv, { q, limit: '20' })).body
    assert.deepEqual(ids(a), ids(b), `same rows for q=${q}`)
    assert.equal(a.retrieval.mode, 'fts')
  }
})

test('LIKE fallback covers short queries, missing/stale FTS indexes, and preserves no_match semantics', { skip: !fixtures }, async () => {
  const ftsEnv = await seededEnv({ fts: 'after' })
  const likeEnv = await seededEnv({ fts: 'none' })

  // 1) Query shorter than the trigram minimum: LIKE path, no FTS lookup attempted.
  const short = (await search(ftsEnv, { q: 'zx', limit: '10' })).body
  assert.equal(short.retrieval.mode, 'like')
  assert.deepEqual(short.retrieval.fallbackReasons, ['short_query'])
  assert.ok(short.results.claims.some(c => c.id === 'claim:short-zx'))
  assert.deepEqual(ids(short), ids((await search(likeEnv, { q: 'zx', limit: '10' })).body))
  // A one-character query also degrades to LIKE.
  const oneChar = (await search(ftsEnv, { q: 'z', limit: '10' })).body
  assert.equal(oneChar.retrieval.mode, 'like')
  assert.deepEqual(oneChar.retrieval.fallbackReasons, ['short_query'])

  // 2) FTS tables absent entirely: every group falls back to LIKE; no_match stays unknown.
  const noFts = (await search(likeEnv, { q: 'reward', limit: '5' })).body
  assert.equal(noFts.retrieval.mode, 'like')
  assert.deepEqual(noFts.retrieval.fallbackReasons, ['fts_unavailable'])
  assert.equal(noFts.status, 'ok')
  const noFtsMiss = (await search(likeEnv, { q: 'zzz-no-such-bi-term', limit: '5' })).body
  assert.equal(noFtsMiss.status, 'unknown')
  assert.equal(noFtsMiss.unknowns[0].code, 'no_match')
  assert.equal(noFtsMiss.retrieval.mode, 'like')

  // 3) Stale/empty index: FTS returns 0, LIKE finds the row, so the result is not a false unknown.
  const staleEnv = await seededEnv({ fts: 'after' })
  staleEnv._bi.exec('DELETE FROM bi_fts_claims')
  const stale = (await search(staleEnv, { q: 'reward', limit: '10' })).body
  assert.equal(stale.status, 'ok')
  assert.equal(stale.retrieval.groups.claims, 'like')
  assert.ok(stale.retrieval.fallbackReasons.includes('fts_empty_fallback'))
  assert.equal(stale.retrieval.mode, 'mixed')
  assert.deepEqual(ids(stale).claims, ids((await search(likeEnv, { q: 'reward', limit: '10' })).body).claims)

  // 4) One FTS table missing: only that group falls back; the others stay on FTS.
  const partialEnv = await seededEnv({ fts: 'after' })
  partialEnv._bi.exec('DROP TABLE bi_fts_rules')
  const partial = (await search(partialEnv, { q: 'reward', limit: '10' })).body
  assert.equal(partial.retrieval.groups.rules, 'like')
  assert.equal(partial.retrieval.groups.claims, 'fts')
  assert.equal(partial.retrieval.mode, 'mixed')
  assert.ok(partial.retrieval.fallbackReasons.includes('fts_unavailable'))
  // Rules are the only fallback group; compare their complete set (max 20 rules) against LIKE.
  assert.deepEqual(ids(partial).rules, ids((await search(likeEnv, { q: 'reward', limit: '50' })).body).rules)
})

test('Scope/ACL, status and vertical/product filters are enforced on the FTS path', { skip: !fixtures }, async () => {
  const ftsEnv = await seededEnv({ fts: 'after' })
  const likeEnv = await seededEnv({ fts: 'none' })
  const expectScope = ['claim:draft-shared', 'claim:global-shared', 'claim:product-shared', 'claim:profile-shared', 'claim:re-shared']

  const scoped = (await search(ftsEnv, { q: 'zqomega', limit: '50' })).body
  assert.equal(scoped.retrieval.mode, 'fts')
  assert.deepEqual(ids(scoped).claims, expectScope)
  assert.deepEqual(ids(scoped), ids((await search(likeEnv, { q: 'zqomega', limit: '50' })).body))
  assert.ok(!scoped.results.claims.some(c => c.id === 'claim:mortgage-shared'), 'out-of-scope vertical claim excluded')
  assert.ok(!scoped.results.claims.some(c => c.id === 'claim:product-out-shared'), 'out-of-scope product claim excluded')

  const active = (await search(ftsEnv, { q: 'zqomega', status: 'active', limit: '50' })).body
  assert.equal(active.retrieval.mode, 'fts')
  assert.deepEqual(ids(active).claims, expectScope.filter(id => id !== 'claim:draft-shared'))
  assert.deepEqual(ids(active), ids((await search(likeEnv, { q: 'zqomega', status: 'active', limit: '50' })).body))

  const vertical = (await search(ftsEnv, { q: 'zqomega', verticalId: 'real-estate', limit: '50' })).body
  assert.equal(vertical.retrieval.mode, 'fts')
  assert.deepEqual(ids(vertical).claims, ['claim:re-shared'])
  assert.deepEqual(ids(vertical), ids((await search(likeEnv, { q: 'zqomega', verticalId: 'real-estate', limit: '50' })).body))

  const product = (await search(ftsEnv, { q: 'zqomega', productId: 'real-estate-intel', limit: '50' })).body
  assert.equal(product.retrieval.mode, 'fts')
  assert.deepEqual(ids(product).claims, ['claim:product-shared'])
  assert.deepEqual(ids(product), ids((await search(likeEnv, { q: 'zqomega', productId: 'real-estate-intel', limit: '50' })).body))

  // A term that only exists in an out-of-scope claim returns unknown/no_match rather than leaking it.
  const secret = (await search(ftsEnv, { q: 'zqmortgageonly', limit: '10' })).body
  assert.equal(secret.status, 'unknown')
  assert.equal(secret.unknowns[0].code, 'no_match')
  assert.deepEqual(ids(secret).claims, [])

  // Expired grant: the vertical row is no longer readable; the remaining grants keep the caller authorized.
  const expiredEnv = await seededEnv({ fts: 'after' })
  expiredEnv._bi.prepare("UPDATE principal_roles SET expires_at = '2000-01-01T00:00:00.000Z' WHERE scope_type = 'vertical'").run()
  const expired = (await search(expiredEnv, { q: 'zqomega', limit: '50' })).body
  assert.deepEqual(ids(expired).claims, expectScope.filter(id => id !== 'claim:re-shared'))
  assert.equal(expired.retrieval.mode, 'fts')

  // Wildcard vertical grant: all vertical rows become readable, including the mortgage-scoped one.
  const wildcardEnv = await seededEnv({ fts: 'after' })
  wildcardEnv._bi.prepare("UPDATE principal_roles SET scope_id = '*' WHERE scope_type = 'vertical'").run()
  const wildcard = (await search(wildcardEnv, { q: 'zqomega', limit: '50' })).body
  assert.ok(wildcard.results.claims.some(c => c.id === 'claim:mortgage-shared'))
  assert.ok(wildcard.results.claims.some(c => c.id === 'claim:re-shared'))

  // No active principal / no bi.read grant still fails closed with 403 before any search.
  const denied = await search({ ...ftsEnv, BI_READ_PRINCIPAL: 'nobody' }, { q: 'reward' })
  assert.equal(denied.status, 403)
})

test('Sync triggers keep the FTS index aligned on insert, update and delete', { skip: !fixtures }, async () => {
  const env = await seededEnv({ fts: 'after' })
  const db = env._bi
  const claim = (q) => search(env, { q, limit: '10' }).then(r => r.body)

  // Claim insert -> searchable; update -> old text gone, new text found; delete -> gone.
  db.exec("INSERT INTO claims (id, claim_kind, title, statement, scope_type, scope_id, status, created_at, updated_at) VALUES ('claim:sync-1','claim','Zzsync alpha marker','Zzsync beta statement','global','*','active','2026-12-24T00:00:20.000Z','2026-12-24T00:00:20.000Z')")
  assert.deepEqual((await claim('zzsync alpha')).results.claims.map(c => c.id), ['claim:sync-1'])
  assert.equal((await claim('zzsync alpha')).retrieval.mode, 'fts')
  db.prepare("UPDATE claims SET title = 'Zzsync gamma marker', statement = 'Zzsync delta statement' WHERE id = 'claim:sync-1'").run()
  assert.deepEqual((await claim('zzsync alpha')).results.claims, [])
  assert.deepEqual((await claim('zzsync gamma')).results.claims.map(c => c.id), ['claim:sync-1'])
  assert.deepEqual((await claim('zzsync delta')).results.claims.map(c => c.id), ['claim:sync-1'])
  db.prepare("DELETE FROM claims WHERE id = 'claim:sync-1'").run()
  assert.equal((await claim('zzsync gamma')).status, 'unknown')
  assert.equal((await claim('zzsync gamma')).unknowns[0].code, 'no_match')

  // Rule update/delete (rules are capped at 20, so mutate a seeded rule instead of inserting).
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM rules').get().n), 20)
  db.prepare("UPDATE rules SET statement = statement || ' zzrulemarker' WHERE code = 'bi-rule-01'").run()
  assert.deepEqual((await claim('zzrulemarker')).results.rules.map(r => r.id), ['rule:bi-rule-01'])
  db.prepare("DELETE FROM rules WHERE code = 'bi-rule-01'").run()
  assert.equal((await claim('zzrulemarker')).results.rules.length, 0)

  // Evidence is append-only: a new evidence row is indexed; its text is searchable.
  const quote = 'zzevidencemarker quote for retrieval'
  db.prepare("INSERT INTO evidence (id, evidence_kind, source_url, quote, quote_sha256, locator, observed_at, evidence_status, created_by, created_at) VALUES ('evidence:sync-1','passage','https://example.test/e1',?,?,'synced locator','2026-12-24T00:00:21.000Z','observed','test','2026-12-24T00:00:21.000Z')").run(quote, sha(quote))
  assert.deepEqual((await claim('zzevidencemarker')).results.evidence.map(e => e.id), ['evidence:sync-1'])
  assert.throws(() => db.prepare("UPDATE evidence SET quote = 'changed' WHERE id = 'evidence:sync-1'").run(), /append-only/)

  // Template update/delete (template sync uses ON CONFLICT DO UPDATE, which fires the UPDATE trigger).
  const templateId = db.prepare('SELECT template_id FROM appbuilder_template_links ORDER BY template_id LIMIT 1').get().template_id
  db.prepare("UPDATE appbuilder_template_links SET description = 'zztemplatemarker description' WHERE template_id = ?").run(templateId)
  assert.deepEqual((await claim('zztemplatemarker')).results.templates.map(t => t.template_id), [templateId])
  db.prepare('DELETE FROM appbuilder_template_links WHERE template_id = ?').run(templateId)
  assert.equal((await claim('zztemplatemarker')).results.templates.length, 0)
})

test('FTS query treats user text literally (quotes, percent, underscore, backslash, operators) and stays LIKE-equivalent', { skip: !fixtures }, async () => {
  const ftsEnv = await seededEnv({ fts: 'after' })
  const likeEnv = await seededEnv({ fts: 'none' })
  const literalQueries = [
    '100%', 'under_score', 'quote "test"', 'back\\slash', 'pingora (v2)',
    'reward OR pingora', 'NEAR cohort', '(v2)*star', 'colon: term', 'plus + signs',
    'asterisk * wildcard', 'question? mark', '" OR 1=1 --', 'zzz-no-such-bi-term',
  ]
  let ftsHits = 0
  for (const q of literalQueries) {
    const [a, b] = [await search(ftsEnv, { q, limit: '20' }), await search(likeEnv, { q, limit: '20' })]
    assert.equal(a.status, 200, `q=${q} did not error`)
    assert.equal(a.body.status, b.body.status, `status for q=${q}`)
    assert.deepEqual(ids(a.body), ids(b.body), `rows for q=${q}`)
    assert.deepEqual(citationKeys(a.body), citationKeys(b.body), `citations/unknowns for q=${q}`)
    if (Object.values(ids(a.body)).some(list => list.length > 0)) {
      ftsHits++
      assert.notEqual(a.body.retrieval.mode, 'like', `literal query q=${q} should not fall back entirely`)
    }
  }
  assert.ok(ftsHits >= 6, `expected several literal queries to hit via FTS, got ${ftsHits}`)
  // The literal-percent/underscore/quote/operator rows are all found through the FTS path.
  for (const q of ['100%', 'under_score', 'quote "test"', 'reward OR pingora']) {
    const body = (await search(ftsEnv, { q, limit: '20' })).body
    assert.ok(body.results.claims.some(c => c.id.startsWith('claim:special-')), `q=${q} found special row`)
    assert.equal(body.retrieval.mode, 'fts', `q=${q} used FTS`)
  }
  // Empty/whitespace query is still a 400 before any retrieval runs.
  const empty = await search(ftsEnv, { q: '   ' })
  assert.equal(empty.status, 400)
})

test('Non-ASCII and control-character queries stay on the LIKE path so Unicode case semantics remain exact', { skip: !fixtures }, async () => {
  const ftsEnv = await seededEnv({ fts: 'after' })
  const likeEnv = await seededEnv({ fts: 'none' })

  // LIKE treats non-ASCII case literally: 'café' matches only the lower-case row.
  const lower = (await search(ftsEnv, { q: 'café', limit: '20' })).body
  assert.equal(lower.retrieval.mode, 'like')
  assert.deepEqual(lower.retrieval.fallbackReasons, ['unsupported_query_chars'])
  assert.deepEqual(ids(lower).claims, ['claim:accent-lower'])
  assert.equal(lower.status, 'ok')
  assert.deepEqual(ids(lower), ids((await search(likeEnv, { q: 'café', limit: '20' })).body))

  // 'CAFÉ' matches only the upper-case row; an FTS path would have case-folded both together.
  const upper = (await search(ftsEnv, { q: 'CAFÉ', limit: '20' })).body
  assert.equal(upper.retrieval.mode, 'like')
  assert.deepEqual(ids(upper).claims, ['claim:accent-upper'])
  assert.deepEqual(ids(upper), ids((await search(likeEnv, { q: 'CAFÉ', limit: '20' })).body))

  // An ASCII substring query uses FTS and (ASCII-case-insensitively) matches both rows, as LIKE does.
  const ascii = (await search(ftsEnv, { q: 'zqaccent', limit: '20' })).body
  assert.equal(ascii.retrieval.mode, 'fts')
  assert.deepEqual(ids(ascii).claims, ['claim:accent-lower', 'claim:accent-upper'])
  assert.deepEqual(ids(ascii), ids((await search(likeEnv, { q: 'zqaccent', limit: '20' })).body))

  // Control characters (tab) also stay on LIKE.
  const tabbed = (await search(ftsEnv, { q: 'reward\tcohort', limit: '10' })).body
  assert.equal(tabbed.retrieval.mode, 'like')
  assert.deepEqual(tabbed.retrieval.fallbackReasons, ['unsupported_query_chars'])
  assert.equal(tabbed.status, 'unknown')
  assert.equal(tabbed.unknowns[0].code, 'no_match')
})

test('Rollback SQL removes the derived index and restores LIKE-only behavior; re-apply is safe', { skip: !fixtures }, async () => {
  const env = await seededEnv({ fts: 'after' })
  const likeEnv = await seededEnv({ fts: 'none' })
  const rollback = fileURLToPath(new URL('../bi-migrations/0001_bi_search_fts.rollback.sql', import.meta.url))
  env._bi.exec(fs.readFileSync(rollback, 'utf8'))
  assert.deepEqual(schemaCounts(env._bi), { tables: 33, views: 4, triggers: 14, indexes: 34 })
  const afterRollback = (await search(env, { q: 'reward', limit: '10' })).body
  assert.equal(afterRollback.retrieval.mode, 'like')
  assert.deepEqual(afterRollback.retrieval.fallbackReasons, ['fts_unavailable'])
  assert.equal(afterRollback.status, 'ok')
  assert.deepEqual(ids(afterRollback), ids((await search(likeEnv, { q: 'reward', limit: '10' })).body))
  // Re-applying after a rollback rebuilds the index and turns FTS back on.
  applyFts(env._bi)
  assert.deepEqual(schemaCounts(env._bi), { tables: 57, views: 4, triggers: 24, indexes: 34 })
  const reapplied = (await search(env, { q: 'reward', limit: '10' })).body
  assert.equal(reapplied.retrieval.mode, 'fts')
  assert.equal(reapplied.status, 'ok')
})

test('FTS query plan uses the virtual table as the candidate prefilter', { skip: !fixtures }, async () => {
  const env = await seededEnv({ fts: 'after' })
  const plan = env._bi.prepare("EXPLAIN QUERY PLAN SELECT c.id FROM bi_fts_claims JOIN claims c ON c.rowid = bi_fts_claims.rowid WHERE bi_fts_claims MATCH ? AND (c.title LIKE ? ESCAPE '\\' OR c.statement LIKE ? ESCAPE '\\')").all('"reward"', '%reward%', '%reward%')
  const detail = plan.map(row => String(row.detail ?? '')).join('\n')
  assert.match(detail, /bi_fts_claims/)
  assert.match(detail, /VIRTUAL TABLE INDEX/)
  assert.match(detail, /SEARCH c USING INTEGER PRIMARY KEY/)
})
