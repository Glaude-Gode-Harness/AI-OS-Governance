import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import worker from '../src/index.mjs'

const FINDINGS = 'findings-test'
const HOST = 'host-test'
const sha = value => createHash('sha256').update(value).digest('hex')
const W7 = '/home/jason/.dsh/storages/bi-research-workflow-20261216/staging/W7-INGESTION-ENVELOPE-20261216.json'
const SYNC = '/home/jason/.dsh/storages/bi-research-workflow-20261216/staging/W7-TEMPLATE-SYNC-ENVELOPE-41.json'
const SCHEMA = '/home/jason/.dsh/storages/bi-20261216/BI-SCHEMA.sql'
const fixtures = fs.existsSync(W7) && fs.existsSync(SYNC) && fs.existsSync(SCHEMA)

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

async function seededEnv() {
  const biDb = new DatabaseSync(':memory:')
  biDb.exec('PRAGMA foreign_keys = ON;')
  biDb.exec(fs.readFileSync(SCHEMA, 'utf8'))
  const sync = JSON.parse(fs.readFileSync(SYNC, 'utf8'))
  const findingsDb = new DatabaseSync(':memory:')
  findingsDb.exec('CREATE TABLE appbuilder_templates (id TEXT PRIMARY KEY, package_json_hash TEXT)')
  const ins = findingsDb.prepare('INSERT INTO appbuilder_templates (id, package_json_hash) VALUES (?, ?)')
  for (const l of sync.templateLinks) ins.run(l.source_id, l.package_json_hash ?? null)
  const env = { FINDINGS_TOKEN: FINDINGS, HOST_TOKEN: HOST, BI_DB: makeD1(biDb), FINDINGS_DB: makeD1(findingsDb), BI_READ_PRINCIPAL: 'bi-reader' }
  const research = JSON.parse(fs.readFileSync(W7, 'utf8'))
  const post = (path, body, headers = {}) => worker.fetch(new Request(`https://worker.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${FINDINGS}`, 'x-host-token': HOST, ...headers }, body: JSON.stringify(body) }), env)
  assert.equal((await post('/api/bi/ingest', { requestId: 'r1', idempotencyKey: research.idempotencyKey, envelope: research })).status, 200)
  assert.equal((await post('/api/bi/sync-templates', { requestId: 'r2', idempotencyKey: sync.idempotencyKey, envelope: sync })).status, 200)
  // BI principal with bi.read scoped to real-estate, product real-estate-intel and profile advisor-default
  biDb.exec("INSERT INTO principals (id, principal_kind, subject, display_name, status, created_at, updated_at) VALUES ('bi:reader','service','bi-reader','BI reader','active','t','t')")
  biDb.exec("INSERT INTO roles (id, name, description, status) VALUES ('role:reader','bi-reader','BI read role','active')")
  biDb.exec("INSERT INTO role_permissions (role_id, permission) VALUES ('role:reader','bi.read')")
  const pr = biDb.prepare("INSERT INTO principal_roles (principal_id, role_id, scope_type, scope_id, granted_by, granted_at, expires_at) VALUES ('bi:reader','role:reader',?,?,'owner','t',NULL)")
  pr.run('vertical', 'real-estate'); pr.run('product', 'real-estate-intel'); pr.run('profile', 'advisor-default')
  // extra scoped data for product/profile/boost + an out-of-scope claim
  biDb.exec("INSERT INTO products (id, slug, name, description, vertical_id, status, owner, revision, created_at, updated_at) VALUES ('product:real-estate-intel','real-estate-intel','Real Estate Intelligence','desc','vertical:real-estate','active','owner',1,'t','t')")
  biDb.exec("INSERT INTO product_boundaries (id, product_id, boundary_type, statement, status, created_at, updated_at) VALUES ('pb:1','product:real-estate-intel','included','Includes X','active','t','t'), ('pb:2','product:real-estate-intel','excluded','Excludes Y','active','t','t')")
  biDb.exec("INSERT INTO admin_profiles (id, slug, name, description, status, owner, revision, created_at, updated_at) VALUES ('profile:advisor-default','advisor-default','Advisor default','desc','active','owner',1,'t','t')")
  biDb.exec("INSERT INTO weight_sets (id, profile_id, name, version, release_rules_json, status, digest, created_at, updated_at, created_by) VALUES ('ws:1','profile:advisor-default','default',1,'{\"min\":1}','draft','" + 'a'.repeat(64) + "','t','t','owner')")
  biDb.exec("INSERT INTO weight_items (weight_set_id, objective_key, weight, target, cap, direction) VALUES ('ws:1','net_gain',60,10,100,'increase'),('ws:1','speed',40,5,100,'increase')")
  biDb.exec("UPDATE weight_sets SET status='active' WHERE id='ws:1'")
  biDb.exec("INSERT INTO boost_offers (id, product_id, profile_id, offer_text, status, created_at, created_by) VALUES ('bo:1','product:real-estate-intel','profile:advisor-default','Try Boost','offered','t','owner')")
  biDb.exec("INSERT INTO boost_trials (id, offer_id, account_id, product_id, status, trial_started_at, trial_expires_at, decision_due_at, created_at, updated_at) VALUES ('bt:1','bo:1','acct-1','product:real-estate-intel','active','t','t',NULL,'t','t')")
  // Second product (not granted to the principal) with a boost trial on the SAME account:
  // account/installation lookups must not return it.
  biDb.exec("INSERT INTO products (id, slug, name, description, vertical_id, status, owner, revision, created_at, updated_at) VALUES ('product:mortgage-intel','mortgage-intel','Mortgage Intelligence','desc','vertical:mortgage','active','owner',1,'t','t')")
  biDb.exec("INSERT INTO boost_offers (id, product_id, profile_id, offer_text, status, created_at, created_by) VALUES ('bo:2','product:mortgage-intel','profile:advisor-default','Mortgage Boost','offered','t','owner')")
  biDb.exec("INSERT INTO boost_trials (id, offer_id, account_id, product_id, status, trial_started_at, trial_expires_at, decision_due_at, created_at, updated_at) VALUES ('bt:2','bo:2','acct-1','product:mortgage-intel','active','t','t',NULL,'t','t')")
  biDb.exec("INSERT INTO claims (id, claim_kind, title, statement, scope_type, scope_id, status, created_at, updated_at) VALUES ('claim:mortgage-1','claim','Mortgage scoped','Out of scope statement','vertical','mortgage','active','t','t')")
  env._bi = biDb
  return env
}

function get(env, path) {
  return worker.fetch(new Request(`https://worker.test${path}`, { headers: { authorization: `Bearer ${FINDINGS}` } }), env)
}

test('BI read API requires bearer + configured bi.read principal and scope (fail closed)', { skip: !fixtures }, async () => {
  const env = await seededEnv()
  const noBearer = await worker.fetch(new Request('https://worker.test/api/bi/read/search?q=net'), env)
  assert.equal(noBearer.status, 401)
  const noPrincipal = await get({ ...env, BI_READ_PRINCIPAL: '' }, '/api/bi/read/search?q=net')
  assert.equal(noPrincipal.status, 403)
  const noGrant = await get({ ...env, BI_READ_PRINCIPAL: 'nobody' }, '/api/bi/read/search?q=net')
  assert.equal(noGrant.status, 403)
  // bearer works for bi.read without host token
  const ok = await get(env, '/api/bi/read/search?q=net')
  assert.equal(ok.status, 200)
  const body = await ok.json()
  assert.equal(body.schema_version, 'bi.read@1')
  assert.ok(Array.isArray(body.results.claims))
})

test('BI read endpoints return scoped claims, verticals, rules, templates, products, weight profiles and boost state', { skip: !fixtures }, async () => {
  const env = await seededEnv()
  const search = await (await get(env, '/api/bi/read/search?q=denominator&limit=5')).json()
  assert.ok(search.results.claims.length > 0)
  assert.ok(search.results.claims[0].citations.length > 0)
  assert.equal(search.results.claims[0].citations[0].evidenceStatus, 'observed')

  const vertical = await (await get(env, '/api/bi/read/vertical?slug=real-estate')).json()
  assert.equal(vertical.status, 'ok')
  assert.equal(vertical.vertical.slug, 'real-estate')
  assert.ok(vertical.examples.length > 0)
  assert.ok(vertical.examples.some(e => e.example_kind === 'looks_like'))
  assert.ok(vertical.examples.some(e => e.example_kind === 'does_not_like'))

  const rules = await (await get(env, '/api/bi/read/rules')).json()
  assert.equal(rules.rules.length, 20)
  assert.ok(rules.rules.every(r => r.sources.length > 0))
  assert.ok(rules.rules[0].sources.some(s => s.source_url !== undefined))

  const template = await (await get(env, '/api/bi/read/template?templateId=agent-commerce-analytics-template')).json()
  assert.equal(template.status, 'ok')
  assert.equal(template.template.template_id, 'agent-commerce-analytics-template')
  assert.ok(template.attachments.length > 0)
  assert.ok(template.template.snapshot !== null)

  const product = await (await get(env, '/api/bi/read/product?slug=real-estate-intel')).json()
  assert.equal(product.status, 'ok')
  assert.equal(product.boundaries.length, 2)

  const weight = await (await get(env, '/api/bi/read/weight-profile?slug=advisor-default')).json()
  assert.equal(weight.status, 'ok')
  assert.equal(weight.weightSets.length, 1)
  assert.equal(weight.weightSets[0].items.length, 2)
  assert.deepEqual(weight.weightSets[0].releaseRules, { min: 1 })

  const boost = await (await get(env, '/api/bi/read/boost-state?accountId=acct-1')).json()
  assert.equal(boost.status, 'ok')
  assert.equal(boost.trials.length, 1, 'only the granted product trial is returned for an account lookup')
  assert.equal(boost.trials[0].offer_text, 'Try Boost')
  assert.equal(boost.trials[0].product_id, 'product:real-estate-intel')
  assert.ok(!boost.trials.some(t => t.product_id === 'product:mortgage-intel'), 'out-of-scope product trial must not leak via account lookup')
  const byInstall = await (await get(env, '/api/bi/read/boost-state?installationId=inst-1')).json()
  assert.equal(byInstall.status, 'unknown')
  assert.equal(byInstall.trials, undefined)
  // product lookup for the ungranted product fails closed
  const deniedBoost = await (await get(env, '/api/bi/read/boost-state?productId=product:mortgage-intel')).json()
  assert.equal(deniedBoost.status, 'unknown')
  assert.equal(deniedBoost.unknowns[0].code, 'out_of_scope')


  // out-of-scope vertical/claim are explicit unknown, not inferred
  const mortgage = await (await get(env, '/api/bi/read/vertical?slug=mortgage')).json()
  assert.equal(mortgage.status, 'unknown')
  assert.equal(mortgage.unknowns[0].code, 'out_of_scope')
  const outClaim = await (await get(env, '/api/bi/read/claim?id=claim:mortgage-1')).json()
  assert.equal(outClaim.status, 'unknown')
  assert.equal(outClaim.unknowns[0].code, 'out_of_scope')
  const missing = await (await get(env, '/api/bi/read/claim?id=claim:missing')).json()
  assert.equal(missing.status, 'unknown')
  assert.equal(missing.unknowns[0].code, 'not_found')

  const post = await worker.fetch(new Request('https://worker.test/api/bi/read/search?q=x', { method: 'POST', headers: { authorization: `Bearer ${FINDINGS}` } }), env)
  assert.equal(post.status, 405)
})

test('BI read MCP tools are listed and callable with the same scoping', { skip: !fixtures }, async () => {
  const env = await seededEnv()
  const rpc = (body) => worker.fetch(new Request('https://worker.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${FINDINGS}` }, body: JSON.stringify(body) }), env)
  const list = await (await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).json()
  const names = list.result.tools.map(t => t.name)
  for (const name of ['bi_search', 'bi_get_claim', 'bi_get_vertical', 'bi_list_rules', 'bi_get_template', 'bi_get_product', 'bi_get_weight_profile', 'bi_get_boost_state']) assert.ok(names.includes(name), name)
  const call = await (await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'bi_get_weight_profile', arguments: { slug: 'advisor-default' } } })).json()
  assert.equal(call.result.structuredContent.ok, true)
  assert.equal(call.result.structuredContent.weightSets.length, 1)
  const deniedEnv = { ...env, BI_READ_PRINCIPAL: 'nobody' }
  const denied = await (await worker.fetch(new Request('https://worker.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${FINDINGS}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'bi_list_rules', arguments: {} } }) }), deniedEnv)).json()
  assert.equal(denied.result.structuredContent.ok, false)
  assert.equal(denied.result.structuredContent.status, 403)
})

test('boost-state fails closed with no product grant and scopeSql wildcard grants cover whole scope_type', { skip: !fixtures }, async () => {
  const env = await seededEnv()
  // principal with only a vertical grant (no product grant): account/installation lookups must not leak boost trials
  env._bi.prepare("DELETE FROM principal_roles WHERE principal_id = 'bi:reader' AND scope_type = 'product'").run()
  const boost = await (await get(env, '/api/bi/read/boost-state?accountId=acct-1')).json()
  assert.equal(boost.status, 'unknown')
  assert.equal(boost.unknowns[0].code, 'out_of_scope')
  assert.equal(boost.trials, undefined)
  const byInstall = await (await get(env, '/api/bi/read/boost-state?installationId=inst-1')).json()
  assert.equal(byInstall.status, 'unknown')
  assert.equal(byInstall.unknowns[0].code, 'out_of_scope')
  const byProduct = await (await get(env, '/api/bi/read/boost-state?productId=product:real-estate-intel')).json()
  assert.equal(byProduct.status, 'unknown')
  assert.equal(byProduct.unknowns[0].code, 'out_of_scope')

  // wildcard scope grant: vertical '*' allows every vertical scope (SQL scopeSql + canAccessScope aligned)
  env._bi.prepare("DELETE FROM principal_roles WHERE principal_id = 'bi:reader' AND scope_type = 'vertical'").run()
  env._bi.prepare("INSERT INTO principal_roles (principal_id, role_id, scope_type, scope_id, granted_by, granted_at, expires_at) VALUES ('bi:reader','role:reader','vertical','*','owner','t',NULL)").run()
  env._bi.exec("INSERT INTO claims (id, claim_kind, title, statement, scope_type, scope_id, status, created_at, updated_at) VALUES ('claim:wildcard-1','claim','Wildcard vertical claim','Scope wildcard statement','vertical','mortgage','active','t','t')")
  const claim = await (await get(env, '/api/bi/read/claim?id=claim:wildcard-1')).json()
  assert.equal(claim.status, 'partial')
  assert.equal(claim.claim.id, 'claim:wildcard-1')
  const vertical = await (await get(env, '/api/bi/read/vertical?slug=mortgage')).json()
  assert.equal(vertical.status, 'ok', 'wildcard vertical grant allows the mortgage vertical')
  assert.equal(vertical.vertical.slug, 'mortgage')
  const search = await (await get(env, '/api/bi/read/search?q=Wildcard&limit=5')).json()
  assert.ok(search.results.claims.some(c => c.id === 'claim:wildcard-1'), 'wildcard vertical grant returns the vertical-scoped claim')
})

