#!/usr/bin/env node
/**
 * Stamp deployment_identity for the live Cloudflare Worker version(s).
 *
 * This is the normal deploy path. It is an observation, not a decision: the
 * version is read from the Cloudflare API and copied into the deployment_identity
 * bookkeeping table. No owner approval is required, and no row is written unless
 * the API read and the D1 write both succeed.
 *
 * The Host reconciliation operation `stamp_deployment_identity` exists for the
 * exceptional cases (rollback, hosted-flow deploy, backfill) and is a different
 * class from apply_migration; this script is the routine path.
 *
 * Usage:
 *   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... \
 *     node scripts/stamp-deployment-identity.mjs
 *
 * Env:
 *   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID   (required)
 *   GOVERNANCE_D1_DATABASE_ID                     (optional; default fdfa0143-9dff-4868-b8aa-b65d7da51023)
 *   STAMP_ENVIRONMENT                             (optional; production|staging; default production)
 *   STAMP_SOURCE                                  (optional; deploy-stamp|cf-api; default deploy-stamp;
 *                                                  use cf-api when the run is an observation outside the deploy step)
 *   STAMP_WORKERS                                 (optional JSON array; default ["race-team-findings"])
 *   STAMP_STAMPED_BY                              (optional; default deploy:<USER> for deploy-stamp, stamp:<USER> for cf-api)
 *
 * Exit codes: 0 stamped; 1 API/D1/readback failure (no row is written when the
 * API read fails); 2 missing or invalid configuration.
 */

import { pathToFileURL } from 'node:url'

export const DEFAULT_DATABASE_ID = 'fdfa0143-9dff-4868-b8aa-b65d7da51023'
export const DEFAULT_WORKERS = Object.freeze(['race-team-findings', 'race-team-mcp-auth'])
export const DEFAULT_ENVIRONMENT = 'production'
export const DEFAULT_SOURCE = 'deploy-stamp'
export const CF_BASE = 'https://api.cloudflare.com/client/v4'
export const ENVIRONMENTS = Object.freeze(['production', 'staging'])
export const SOURCES = Object.freeze(['deploy-stamp', 'cf-api'])
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const WORKER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** Resolve one deployment's live version, or null when it is not unambiguous. */
export function liveVersionFromDeployment(deployment) {
  if (!deployment || typeof deployment !== 'object') return null
  const versions = Array.isArray(deployment.versions) ? deployment.versions : []
  if (versions.length === 1) {
    const version = versions[0]
    if (!version?.version_id) return null
    return { versionId: String(version.version_id), deploymentId: deployment.id ?? null }
  }
  const live = versions.filter((version) => Number(version?.percentage) === 100 && version?.version_id)
  if (live.length === 1) {
    return { versionId: String(live[0].version_id), deploymentId: deployment.id ?? null }
  }
  return null
}

/** Read the newest deployed version for a Worker from the Cloudflare API. */
export async function readLiveVersion(fetchImpl, token, accountId, worker) {
  const url = `${CF_BASE}/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(worker)}/deployments`
  const response = await fetchImpl(url, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok || body.success === false) {
    const errors = (body.errors || []).map((error) => `${error.code}: ${error.message}`).join('; ')
    throw new Error(`Cloudflare deployments read for ${worker} failed (HTTP ${response.status}): ${errors || 'unknown error'}`)
  }
  const deployments = Array.isArray(body.result?.deployments) ? body.result.deployments : []
  if (deployments.length === 0) throw new Error(`no deployed version for ${worker}`)
  const live = liveVersionFromDeployment(deployments[0])
  if (!live) throw new Error(`ambiguous live version for ${worker}: newest deployment does not resolve to one version`)
  return live
}

/** Build one atomic INSERT OR IGNORE statement for all observed workers. */
export function buildStampStatement(rows) {
  const placeholders = rows
    .map(() => "(?,?,?,?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'),?)")
    .join(',')
  const params = []
  for (const row of rows) {
    params.push(row.id, row.environment, row.accountId, row.databaseId, row.workerName, row.versionId, row.source, row.stampedBy)
  }
  return {
    sql: `INSERT OR IGNORE INTO deployment_identity\n  (id, environment, account_id, database_id, worker_name, worker_version, source, stamped_at, stamped_by)\nVALUES ${placeholders}`,
    params,
  }
}

/** Parse and validate the environment for the CLI (and for tests). */
export function parseConfig(env = process.env) {
  const token = String(env.CLOUDFLARE_API_TOKEN ?? '').trim()
  const accountId = String(env.CLOUDFLARE_ACCOUNT_ID ?? '').trim()
  const databaseId = String(env.GOVERNANCE_D1_DATABASE_ID ?? DEFAULT_DATABASE_ID).trim()
  const environment = String(env.STAMP_ENVIRONMENT ?? DEFAULT_ENVIRONMENT).trim()
  const source = String(env.STAMP_SOURCE ?? DEFAULT_SOURCE).trim()
  let workers = [...DEFAULT_WORKERS]
  if (env.STAMP_WORKERS !== undefined) {
    try {
      workers = JSON.parse(env.STAMP_WORKERS)
    } catch {
      return { error: 'STAMP_WORKERS must be a JSON array of worker names.' }
    }
  }
  if (!Array.isArray(workers) || workers.length === 0 || workers.some((worker) => typeof worker !== 'string' || !WORKER_RE.test(worker))) {
    return { error: 'STAMP_WORKERS must be a non-empty JSON array of valid Cloudflare Worker names.' }
  }
  workers = [...new Set(workers)]
  if (!token || !accountId) {
    return { error: 'CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required.' }
  }
  if (!UUID_RE.test(databaseId)) {
    return { error: 'GOVERNANCE_D1_DATABASE_ID must be a D1 database UUID.' }
  }
  if (!ENVIRONMENTS.includes(environment)) {
    return { error: `STAMP_ENVIRONMENT must be one of: ${ENVIRONMENTS.join(', ')}` }
  }
  if (!SOURCES.includes(source)) {
    return { error: `STAMP_SOURCE must be one of: ${SOURCES.join(', ')}` }
  }
  const user = env.USER ?? env.USERNAME ?? 'unknown'
  const stampedBy = String(env.STAMP_STAMPED_BY ?? (source === 'deploy-stamp' ? `deploy:${user}` : `stamp:${user}`)).trim()
  if (!stampedBy) return { error: 'STAMP_STAMPED_BY must be non-empty.' }
  return { config: { workers, environment, accountId, databaseId, token, source, stampedBy } }
}

/** Real D1 query helper; returns the first statement result ({ results, meta, success }). */
export function createD1Query({ token, accountId, databaseId, fetchImpl = globalThis.fetch }) {
  const endpoint = `${CF_BASE}/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`
  return async function query(sql, params = []) {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sql, params }),
    })
    const body = await response.json().catch(() => ({}))
    if (!response.ok || body.success !== true || body.result?.[0]?.success === false) {
      const errors = (body.errors || []).map((error) => `${error.code}: ${error.message}`).join('; ')
      throw new Error(`D1 query failed (HTTP ${response.status}): ${errors || 'unknown error'}`)
    }
    return body.result?.[0] ?? { results: [], meta: {} }
  }
}

/**
 * Read every worker's live version from the API first, then write one atomic
 * INSERT OR IGNORE and read the rows back. Any failure throws before the write
 * (for read failures) or before returning success (for write/readback failures).
 */
export async function stampDeploymentIdentity({ config, fetchImpl = globalThis.fetch, queryImpl, log = console }) {
  const { workers, environment, accountId, databaseId, token, stampedBy } = config ?? {}
  const source = String(config?.source ?? DEFAULT_SOURCE).trim()
  if (!Array.isArray(workers) || workers.length === 0) throw new Error('workers must be a non-empty array')
  if (!ENVIRONMENTS.includes(environment)) throw new Error('environment must be production or staging')
  if (!SOURCES.includes(source)) throw new Error(`source must be one of: ${SOURCES.join(', ')}`)
  if (!token || !accountId || !databaseId) throw new Error('token, accountId and databaseId are required')
  if (typeof fetchImpl !== 'function') throw new Error('fetch implementation unavailable')
  if (typeof queryImpl !== 'function') throw new Error('D1 query implementation unavailable')

  const observed = []
  for (const workerName of workers) {
    const live = await readLiveVersion(fetchImpl, token, accountId, workerName)
    observed.push({ workerName, versionId: live.versionId, deploymentId: live.deploymentId })
  }
  const rows = observed.map((observation) => ({
    id: `dep-${environment}-${observation.versionId}`,
    environment,
    accountId,
    databaseId,
    workerName: observation.workerName,
    versionId: observation.versionId,
    source,
    stampedBy,
  }))
  const { sql, params } = buildStampStatement(rows)
  await queryImpl(sql, params)

  const ids = rows.map((row) => row.id)
  const readback = await queryImpl(
    `SELECT id, environment, account_id, database_id, worker_name, worker_version, source, stamped_at FROM deployment_identity WHERE id IN (${ids.map(() => '?').join(',')})`,
    ids,
  )
  const found = Array.isArray(readback?.results) ? readback.results : []
  const missing = rows.filter((row) => !found.some((item) =>
    item.id === row.id
    && item.environment === row.environment
    && item.account_id === row.accountId
    && item.database_id === row.databaseId
    && item.worker_name === row.workerName
    && item.worker_version === row.versionId
    && item.source === row.source))
  if (missing.length > 0) {
    throw new Error(`deployment_identity readback missing: ${missing.map((row) => `${row.workerName}@${row.versionId}`).join(', ')}`)
  }
  if (log?.log) {
    for (const observation of observed) {
      log.log(`stamped ${observation.workerName} version ${observation.versionId} (${environment})`)
    }
  }
  return {
    stamped: rows.map((row) => ({ id: row.id, workerName: row.workerName, versionId: row.versionId, source: row.source })),
    observed: observed.map((observation) => ({ workerName: observation.workerName, versionId: observation.versionId, deploymentId: observation.deploymentId })),
  }
}

const USAGE = `Usage: CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node scripts/stamp-deployment-identity.mjs

Stamps deployment_identity for the live Cloudflare Worker version(s) read from the API.
Optional env: GOVERNANCE_D1_DATABASE_ID, STAMP_ENVIRONMENT (production|staging),
STAMP_SOURCE (deploy-stamp|cf-api, default deploy-stamp), STAMP_WORKERS (JSON array,
default ["race-team-findings"]), STAMP_STAMPED_BY.`

async function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE)
    return 0
  }
  if (argv.length > 0) {
    console.error(`Unknown argument: ${argv[0]}`)
    return 2
  }
  const parsed = parseConfig(process.env)
  if (parsed.error) {
    console.error(parsed.error)
    return 2
  }
  const { config } = parsed
  try {
    const queryImpl = createD1Query({
      token: config.token,
      accountId: config.accountId,
      databaseId: config.databaseId,
    })
    const result = await stampDeploymentIdentity({ config, queryImpl })
    console.log(JSON.stringify(result, null, 2))
    return 0
  } catch (error) {
    console.error(`stamp failed: ${error?.message || error}`)
    return 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const code = await main(process.argv.slice(2))
  process.exit(code)
}
