import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildStampStatement,
  liveVersionFromDeployment,
  parseConfig,
  stampDeploymentIdentity,
} from './stamp-deployment-identity.mjs'

const ACCOUNT = '6ebd6fd405000633fd2129468f69c9da'
const DB = 'fdfa0143-9dff-4868-b8aa-b65d7da51023'
const VERSION = '11111111-1111-1111-1111-111111111111'
const WORKER = 'race-team-findings'

function config(overrides = {}) {
  return {
    workers: [WORKER],
    environment: 'production',
    accountId: ACCOUNT,
    databaseId: DB,
    token: 'test-token',
    stampedBy: 'deploy:test',
    ...overrides,
  }
}

function deploymentsResponse(versions = [{ version_id: VERSION, percentage: 100 }], deployments = null) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      success: true,
      result: {
        deployments: deployments ?? [{ id: 'dep-1', versions }],
      },
    }),
  }
}

function readbackQuery({ seen = [], failOnInsert = false, failOnReadback = false, rows = null } = {}) {
  return async (sql, params) => {
    seen.push({ sql, params })
    if (sql.startsWith('INSERT') && failOnInsert) throw new Error('d1 insert rejected')
    if (sql.startsWith('INSERT')) return { results: [], meta: {}, success: true }
    if (failOnReadback) throw new Error('d1 readback rejected')
    const results = rows ?? params.map((id) => ({
      id,
      environment: 'production',
      account_id: ACCOUNT,
      database_id: DB,
      worker_name: WORKER,
      worker_version: VERSION,
      source: 'deploy-stamp',
      stamped_at: '2026-12-16T00:00:00.000Z',
    }))
    return { results, meta: {}, success: true }
  }
}

test('parseConfig defaults and validation', () => {
  const ok = parseConfig({ CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: ACCOUNT })
  assert.equal(ok.error, undefined)
  assert.deepEqual(ok.config.workers, [WORKER])
  assert.equal(ok.config.environment, 'production')
  assert.equal(ok.config.databaseId, DB)
  assert.equal(ok.config.stampedBy, 'deploy:unknown')

  assert.match(parseConfig({ CLOUDFLARE_API_TOKEN: 't' }).error, /CLOUDFLARE_ACCOUNT_ID/)
  assert.match(parseConfig({ CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: ACCOUNT, STAMP_WORKERS: 'not-json' }).error, /STAMP_WORKERS/)
  assert.match(parseConfig({ CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: ACCOUNT, STAMP_WORKERS: '[]' }).error, /STAMP_WORKERS/)
  assert.match(parseConfig({ CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: ACCOUNT, STAMP_ENVIRONMENT: 'local' }).error, /STAMP_ENVIRONMENT/)
  const staging = parseConfig({
    CLOUDFLARE_API_TOKEN: 't',
    CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
    STAMP_ENVIRONMENT: 'staging',
    STAMP_WORKERS: JSON.stringify([WORKER, 'other-worker', WORKER]),
    STAMP_STAMPED_BY: 'deploy:ci',
  })
  assert.deepEqual(staging.config.workers, [WORKER, 'other-worker'])
  assert.equal(staging.config.environment, 'staging')
  assert.equal(staging.config.stampedBy, 'deploy:ci')
})

test('liveVersionFromDeployment resolves only an unambiguous live version', () => {
  assert.deepEqual(liveVersionFromDeployment({ id: 'd1', versions: [{ version_id: VERSION }] }), { versionId: VERSION, deploymentId: 'd1' })
  assert.deepEqual(liveVersionFromDeployment({ id: 'd1', versions: [{ version_id: VERSION, percentage: 100 }] }), { versionId: VERSION, deploymentId: 'd1' })
  assert.equal(liveVersionFromDeployment({ id: 'd1', versions: [{ version_id: VERSION, percentage: 50 }, { version_id: 'v2', percentage: 50 }] }), null)
  assert.equal(liveVersionFromDeployment({ id: 'd1', versions: [] }), null)
})

test('buildStampStatement builds one atomic INSERT OR IGNORE with deterministic ids', () => {
  const rows = [
    { id: `dep-production-${VERSION}`, environment: 'production', accountId: ACCOUNT, databaseId: DB, workerName: WORKER, versionId: VERSION, stampedBy: 'deploy:test' },
    { id: 'dep-production-v2', environment: 'production', accountId: ACCOUNT, databaseId: DB, workerName: 'other-worker', versionId: 'v2', stampedBy: 'deploy:test' },
  ]
  const { sql, params } = buildStampStatement(rows)
  assert.match(sql, /^INSERT OR IGNORE INTO deployment_identity/)
  assert.match(sql, /'deploy-stamp'/)
  assert.equal((sql.match(/'deploy-stamp'/g) || []).length, 2)
  assert.equal(params.length, 14)
  assert.equal(params[0], `dep-production-${VERSION}`)
  assert.equal(params[6], 'deploy:test')
  assert.equal(params[7], 'dep-production-v2')
})

test('stampDeploymentIdentity reads the API, writes one INSERT OR IGNORE and reads back', async () => {
  const seen = []
  const urls = []
  const result = await stampDeploymentIdentity({
    config: config(),
    fetchImpl: async (url) => {
      urls.push(url)
      return deploymentsResponse()
    },
    queryImpl: readbackQuery({ seen }),
    log: { log() {} },
  })
  assert.equal(urls.length, 1)
  assert.equal(urls[0], `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/${WORKER}/deployments`)
  assert.equal(seen.length, 2)
  assert.match(seen[0].sql, /^INSERT OR IGNORE INTO deployment_identity/)
  assert.equal(seen[0].params[0], `dep-production-${VERSION}`)
  assert.deepEqual(seen[0].params.slice(1), ['production', ACCOUNT, DB, WORKER, VERSION, 'deploy:test'])
  assert.match(seen[1].sql, /^SELECT .* FROM deployment_identity WHERE id IN/)
  assert.deepEqual(result.stamped, [{ id: `dep-production-${VERSION}`, workerName: WORKER, versionId: VERSION }])
  assert.equal(result.observed[0].deploymentId, 'dep-1')
})

test('stampDeploymentIdentity writes nothing when the API read fails, returns no deployment, or is ambiguous', async () => {
  for (const [fetchImpl, pattern] of [
    [async () => ({ ok: false, status: 502, json: async () => ({ success: false, errors: [{ code: 1000, message: 'boom' }] }) }), /deployments read for race-team-findings failed/],
    [async () => ({ ok: true, status: 200, json: async () => ({ success: true, result: { deployments: [] } }) }), /no deployed version/],
    [async () => deploymentsResponse([{ version_id: VERSION, percentage: 50 }, { version_id: 'v2', percentage: 50 }]), /ambiguous live version/],
  ]) {
    let queries = 0
    await assert.rejects(
      () => stampDeploymentIdentity({ config: config(), fetchImpl, queryImpl: async () => { queries++; return { results: [] } } }),
      pattern,
    )
    assert.equal(queries, 0)
  }
})

test('stampDeploymentIdentity reads every worker before writing and fails closed on the second read', async () => {
  let queries = 0
  await assert.rejects(
    () => stampDeploymentIdentity({
      config: config({ workers: [WORKER, 'other-worker'] }),
      fetchImpl: async (url) => {
        if (url.includes('other-worker')) return { ok: false, status: 500, json: async () => ({ success: false, errors: [] }) }
        return deploymentsResponse()
      },
      queryImpl: async () => { queries++; return { results: [] } },
    }),
    /deployments read for other-worker failed/,
  )
  assert.equal(queries, 0)
})

test('stampDeploymentIdentity fails when the D1 write or readback fails', async () => {
  await assert.rejects(
    () => stampDeploymentIdentity({ config: config(), fetchImpl: async () => deploymentsResponse(), queryImpl: readbackQuery({ failOnInsert: true }) }),
    /d1 insert rejected/,
  )
  await assert.rejects(
    () => stampDeploymentIdentity({ config: config(), fetchImpl: async () => deploymentsResponse(), queryImpl: readbackQuery({ failOnReadback: true }) }),
    /d1 readback rejected/,
  )
  await assert.rejects(
    () => stampDeploymentIdentity({ config: config(), fetchImpl: async () => deploymentsResponse(), queryImpl: readbackQuery({ rows: [] }) }),
    /deployment_identity readback missing/,
  )
})
