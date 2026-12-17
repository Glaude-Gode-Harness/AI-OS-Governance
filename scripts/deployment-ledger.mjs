/**
 * Deployment ledger — compare Cloudflare Worker versions (source api vs wrangler)
 * with Watchdog deploy_worker receipts. A version without a matching completed,
 * redacted Watchdog receipt is un-receipted and produces a proposed incident.
 *
 * Pure module: no network, no credentials, no D1 writes. The CLI
 * (scripts/check-deployment-ledger.mjs) feeds it exported Cloudflare versions and the
 * Watchdog request store; the Host runs it.
 *
 * A version is receipted when:
 *   - a Watchdog deploy_worker receipt for the same account/script is completed,
 *     secretsExposed === false (and not redaction-failed), and
 *   - the Cloudflare version source is `api` (Cloudflare marks API/Upload deploys as
 *     `api`; `wrangler` deploys are never Watchdog-receipted), and
 *   - the version's created_on falls inside the receipt's [startedAt, endedAt] window
 *     (with a small clock-skew tolerance).
 */
import { createHash } from 'node:crypto'

export const DEPLOYMENT_LEDGER_SCHEMA = 'deployment-ledger@1'
export const DEFAULT_RECEIPT_SKEW_MS = 2000

const sha256Hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex')

/**
 * Normalize a Cloudflare Worker versions response:
 *   { result: { items: [...] } }  (live API shape), { items: [...] }, or a bare array.
 * @returns {Array<{id:string|null,number:number|null,source:string,createdOn:string|null}>}
 */
export function normalizeCloudflareVersions(input) {
  const raw = Array.isArray(input)
    ? input
    : Array.isArray(input?.result?.items)
      ? input.result.items
      : Array.isArray(input?.items)
        ? input.items
        : Array.isArray(input?.versions)
          ? input.versions
          : null
  if (!raw) throw new Error('versions input must be a Cloudflare versions response ({result:{items}}), {items}, or an array')
  return raw.map((v) => ({
    id: v?.id ?? null,
    number: typeof v?.number === 'number' ? v.number : (Number.isFinite(Number(v?.number)) ? Number(v.number) : null),
    source: v?.metadata?.source ?? v?.source ?? 'unknown',
    createdOn: v?.metadata?.created_on ?? v?.created_on ?? null,
  }))
}

/**
 * Extract completed Watchdog deploy_worker receipts from request-store records
 * (`{version, record:{request, receipt, ...}}`) or receipt objects directly.
 * @returns {Array<object>} normalized receipts
 */
export function normalizeReceipts(records) {
  const list = Array.isArray(records) ? records : Object.values(records ?? {})
  const out = []
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry.record ?? entry
    const receipt = record?.receipt ?? entry?.receipt ?? null
    if (!receipt || typeof receipt !== 'object') continue
    const result = receipt.result ?? {}
    if (result.operation !== 'deploy_worker') continue
    const target = record?.request?.target ?? entry?.request?.target ?? null
    out.push({
      requestId: receipt.requestId ?? record?.request?.requestId ?? entry?.requestId ?? null,
      executionId: receipt.executionId ?? record?.executionId ?? null,
      disposition: receipt.disposition ?? record?.status ?? null,
      startedAt: receipt.startedAt ?? null,
      endedAt: receipt.endedAt ?? null,
      scriptName: result.scriptName ?? null,
      resourceRef: result.resourceRef ?? target?.resourceRef ?? null,
      manifestSha256: result.manifestSha256 ?? null,
      etag: result.etag ?? null,
      deploymentId: result.deploymentId ?? null,
      secretsExposed: receipt.credentialHandling?.secretsExposed,
      redactionPassed: receipt.credentialHandling?.redactionPassed ?? null,
    })
  }
  return out
}

/**
 * Match one Cloudflare version against one Watchdog receipt.
 * @returns {{matched:boolean, reason:string}}
 */
export function versionReceiptMatch(version, receipt, { accountId, scriptName, skewMs = DEFAULT_RECEIPT_SKEW_MS } = {}) {
  if (!receipt || receipt.disposition !== 'completed') return { matched: false, reason: 'receipt_not_completed' }
  if (receipt.secretsExposed !== false) return { matched: false, reason: 'receipt_secrets_exposed_or_unknown' }
  if (receipt.redactionPassed === false) return { matched: false, reason: 'receipt_redaction_failed' }
  if (receipt.scriptName && scriptName && receipt.scriptName !== scriptName) return { matched: false, reason: 'script_mismatch' }
  if (receipt.resourceRef && accountId && scriptName && receipt.resourceRef !== `${accountId}/${scriptName}`) return { matched: false, reason: 'resource_ref_mismatch' }
  if (version.source !== 'api') return { matched: false, reason: `source:${version.source}` }
  const created = Date.parse(version.createdOn ?? '')
  const started = Date.parse(receipt.startedAt ?? '')
  const ended = Date.parse(receipt.endedAt ?? '')
  if (![created, started, ended].every(Number.isFinite)) return { matched: false, reason: 'timestamp_unavailable' }
  if (created < started - skewMs || created > ended + skewMs) return { matched: false, reason: 'outside_receipt_window' }
  return { matched: true, reason: 'receipt_window' }
}

/** Deterministic proposed-incident fingerprint for an un-receipted version. */
export function incidentFingerprint({ accountId, scriptName, versionId, versionNumber }) {
  return sha256Hex(`deployment-ledger@1:${accountId}/${scriptName}:${versionId ?? 'unknown'}:${versionNumber ?? 'unknown'}`)
}

/**
 * Evaluate the deployment ledger.
 * @param {{versions:any,receipts:any,accountId:string,scriptName:string,now?:string}} input
 * @returns {object} report with per-version verdicts, un-receipted list, and proposed incidents
 */
export function evaluateDeploymentLedger({ versions, receipts, accountId, scriptName, now = new Date().toISOString(), skewMs = DEFAULT_RECEIPT_SKEW_MS }) {
  if (!accountId || !scriptName) throw new Error('accountId and scriptName are required')
  const normalizedVersions = normalizeCloudflareVersions(versions)
  const normalizedReceipts = normalizeReceipts(receipts)
  const items = normalizedVersions.map((version) => {
    let match = null
    let reason = version.source !== 'api' ? `source:${version.source}` : 'no_matching_receipt'
    for (const receipt of normalizedReceipts) {
      const result = versionReceiptMatch(version, receipt, { accountId, scriptName, skewMs })
      if (result.matched) { match = receipt; reason = result.reason; break }
    }
    return {
      ...version,
      receipted: Boolean(match),
      receiptRequestId: match?.requestId ?? null,
      receiptExecutionId: match?.executionId ?? null,
      reason: match ? reason : (version.source !== 'api' ? `source:${version.source}` : reason),
    }
  }).sort((a, b) => (b.number ?? 0) - (a.number ?? 0))
  const unReceipted = items.filter((item) => !item.receipted)
  const incidents = unReceipted.map((item) => ({
    fingerprint: incidentFingerprint({ accountId, scriptName, versionId: item.id, versionNumber: item.number }),
    severity: 'major',
    kind: 'unreceipted_deploy',
    subject: `${accountId}/${scriptName} v${item.number ?? '?'} ${String(item.id ?? '').slice(0, 8)}`,
    status: 'proposed',
    reason: item.reason,
    version: { id: item.id, number: item.number, source: item.source, createdOn: item.createdOn },
    detail: `Cloudflare Worker version ${item.number ?? '?'} (${item.id ?? 'unknown'}, source=${item.source}) has no matching completed Watchdog deploy_worker receipt (${item.reason}).`,
  }))
  return {
    schema: DEPLOYMENT_LEDGER_SCHEMA,
    evaluatedAt: now,
    worker: { accountId, scriptName },
    versionsChecked: items.length,
    receiptsConsidered: normalizedReceipts.length,
    receiptedCount: items.length - unReceipted.length,
    unReceiptedCount: unReceipted.length,
    versions: items,
    unReceipted,
    incidents,
    // Exact capability gap: the findings Worker has no incident-create endpoint or MCP tool
    // (incident_list / incident_get / incident_propose_repair / incident_update only), and
    // no Host scan timer exists. The ledger emits proposed incidents; opening them needs an
    // approved Host/governance seam (owner follow-up). Do not write D1 directly.
    incidentCapability: {
      available: false,
      gap: 'No incident-create path exists in the findings Worker (incident_list/get/propose_repair/update only) and no Host ledger scheduler exists; proposed incidents are emitted in this report.',
      scheduling: 'Host follow-up: run scripts/check-deployment-ledger.mjs from an owner/Host-approved scheduler or the Watchdog host runner; no agent-side timer.',
    },
  }
}
