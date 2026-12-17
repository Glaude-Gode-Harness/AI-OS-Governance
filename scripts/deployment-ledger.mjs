/**
 * Deployment ledger — reconcile Cloudflare Worker versions with Watchdog
 * deploy_worker receipts, ONE-TO-ONE. A version without its own matching completed,
 * redacted Watchdog receipt is un-receipted and produces a proposed incident.
 *
 * Reconciliation rules (peer-review correction, rf_23ac2bae20714e63b72a8546):
 *   - ONE receipt can prove at most ONE deployment. Matching is one-to-one: a receipt
 *     used for a version is never reused for another version.
 *   - Authoritative provider identifiers come first: when a receipt records the
 *     Cloudflare version id/number (result.versionId / result.versionNumber), only the
 *     version with that identifier matches (matchKind 'authoritative').
 *   - Timestamp proximity is NOT execution proof: when a receipt carries no version
 *     identifier, a version created inside the receipt's [startedAt, endedAt] window
 *     (small clock-skew tolerance) may be paired as a CANDIDATE for investigation
 *     (matchKind 'timestamp-window-candidate'). At most one candidate is paired per
 *     receipt (the created_on closest to the receipt end, deterministic tie-break);
 *     any other version in that window stays un-receipted and is reported.
 *   - A wrangler-sourced version is never Watchdog-receipted (source:wrangler).
 *
 * Pure module: no network, no credentials, no D1 writes. The CLI
 * (scripts/check-deployment-ledger.mjs) feeds it exported Cloudflare versions and the
 * Watchdog request store; the Host runs it.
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
 * Carries authoritative version identifiers when the receipt recorded them
 * (result.versionId / result.version_id / result.versionNumber / result.version_number).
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
    const versionNumber = result.versionNumber ?? result.version_number ?? null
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
      versionId: result.versionId ?? result.version_id ?? null,
      versionNumber: versionNumber === null || versionNumber === undefined ? null : Number(versionNumber),
      secretsExposed: receipt.credentialHandling?.secretsExposed,
      redactionPassed: receipt.credentialHandling?.redactionPassed ?? null,
    })
  }
  return out
}

/** Common receipt validity checks (completed, redacted, same worker). */
function receiptValidity(version, receipt, { accountId, scriptName } = {}) {
  if (!receipt || receipt.disposition !== 'completed') return { ok: false, reason: 'receipt_not_completed' }
  if (receipt.secretsExposed !== false) return { ok: false, reason: 'receipt_secrets_exposed_or_unknown' }
  if (receipt.redactionPassed === false) return { ok: false, reason: 'receipt_redaction_failed' }
  if (receipt.scriptName && scriptName && receipt.scriptName !== scriptName) return { ok: false, reason: 'script_mismatch' }
  if (receipt.resourceRef && accountId && scriptName && receipt.resourceRef !== `${accountId}/${scriptName}`) return { ok: false, reason: 'resource_ref_mismatch' }
  return { ok: true }
}

/** True when the version was created inside the receipt's [startedAt, endedAt] window (+skew). */
function inReceiptWindow(version, receipt, skewMs = DEFAULT_RECEIPT_SKEW_MS) {
  const created = Date.parse(version.createdOn ?? '')
  const started = Date.parse(receipt.startedAt ?? '')
  const ended = Date.parse(receipt.endedAt ?? '')
  if (![created, started, ended].every(Number.isFinite)) return false
  return created >= started - skewMs && created <= ended + skewMs
}

/**
 * Match one Cloudflare version against one Watchdog receipt. Does not enforce
 * one-to-one by itself — evaluateDeploymentLedger consumes each receipt at most once.
 * @returns {{matched:boolean, reason:string, matchedBy?:'authoritative'|'timestamp-window-candidate'}}
 */
export function versionReceiptMatch(version, receipt, { accountId, scriptName, skewMs = DEFAULT_RECEIPT_SKEW_MS } = {}) {
  const valid = receiptValidity(version, receipt, { accountId, scriptName })
  if (!valid.ok) return { matched: false, reason: valid.reason }
  // Authoritative provider identifier: the receipt names the version. Never fall back
  // to timestamps when the receipt names a version that does not match.
  if (receipt.versionId !== null && receipt.versionId !== undefined) {
    if (version.id !== receipt.versionId) return { matched: false, reason: 'version_id_mismatch' }
    if (receipt.versionNumber !== null && receipt.versionNumber !== undefined && version.number !== receipt.versionNumber) {
      return { matched: false, reason: 'version_number_mismatch' }
    }
    return { matched: true, reason: 'version_identifier', matchedBy: 'authoritative' }
  }
  if (receipt.versionNumber !== null && receipt.versionNumber !== undefined) {
    if (version.number !== receipt.versionNumber) return { matched: false, reason: 'version_number_mismatch' }
    return { matched: true, reason: 'version_identifier', matchedBy: 'authoritative' }
  }
  // Timestamp proximity only ever yields a candidate for investigation, never proof.
  if (version.source !== 'api') return { matched: false, reason: `source:${version.source}` }
  if (!inReceiptWindow(version, receipt, skewMs)) return { matched: false, reason: 'outside_receipt_window' }
  return { matched: true, reason: 'receipt_window', matchedBy: 'timestamp-window-candidate' }
}

/** Deterministic proposed-incident fingerprint for an un-receipted version. */
export function incidentFingerprint({ accountId, scriptName, versionId, versionNumber }) {
  return sha256Hex(`deployment-ledger@1:${accountId}/${scriptName}:${versionId ?? 'unknown'}:${versionNumber ?? 'unknown'}`)
}

/**
 * Evaluate the deployment ledger with ONE-TO-ONE receipt reconciliation.
 * @param {{versions:any,receipts:any,accountId:string,scriptName:string,now?:string,skewMs?:number}} input
 * @returns {object} report with per-version verdicts, un-receipted list, proposed incidents
 */
export function evaluateDeploymentLedger({ versions, receipts, accountId, scriptName, now = new Date().toISOString(), skewMs = DEFAULT_RECEIPT_SKEW_MS }) {
  if (!accountId || !scriptName) throw new Error('accountId and scriptName are required')
  const normalizedVersions = normalizeCloudflareVersions(versions)
  const normalizedReceipts = normalizeReceipts(receipts)
  const matchedVersion = new Map() // version index -> { receipt, matchKind }
  const usedReceipts = new Set()

  // Pass 1 — authoritative identifiers (receipt names the version id/number).
  for (const [vi, version] of normalizedVersions.entries()) {
    for (const [ri, receipt] of normalizedReceipts.entries()) {
      if (usedReceipts.has(ri)) continue
      if ((receipt.versionId === null || receipt.versionId === undefined) && (receipt.versionNumber === null || receipt.versionNumber === undefined)) continue
      const result = versionReceiptMatch(version, receipt, { accountId, scriptName, skewMs })
      if (result.matched && result.matchedBy === 'authoritative') {
        matchedVersion.set(vi, { receipt, matchKind: 'authoritative' })
        usedReceipts.add(ri)
        break
      }
    }
  }

  // Pass 2 — timestamp-window candidates for receipts that do NOT name a version.
  // One receipt pairs with AT MOST ONE still-unmatched version: the one whose
  // created_on is closest to the receipt's end (deterministic tie-break). Other
  // versions in the same window stay un-receipted.
  const candidateReceipts = normalizedReceipts
    .map((receipt, ri) => ({ receipt, ri }))
    .filter(({ receipt, ri }) => !usedReceipts.has(ri)
      && (receipt.versionId === null || receipt.versionId === undefined)
      && (receipt.versionNumber === null || receipt.versionNumber === undefined))
    .sort((a, b) => (Date.parse(a.receipt.startedAt ?? '') || 0) - (Date.parse(b.receipt.startedAt ?? '') || 0))
  for (const { receipt, ri } of candidateReceipts) {
    const valid = receiptValidity(null, receipt, { accountId, scriptName })
    if (!valid.ok) continue
    const endMs = Date.parse(receipt.endedAt ?? receipt.startedAt ?? '')
    if (!Number.isFinite(endMs)) continue
    const candidates = []
    for (const [vi, version] of normalizedVersions.entries()) {
      if (matchedVersion.has(vi)) continue
      const result = versionReceiptMatch(version, receipt, { accountId, scriptName, skewMs })
      if (!result.matched || result.matchedBy !== 'timestamp-window-candidate') continue
      const createdMs = Date.parse(version.createdOn ?? '')
      candidates.push({ vi, distance: Math.abs(createdMs - endMs), createdMs, number: version.number ?? -1 })
    }
    if (candidates.length === 0) continue
    candidates.sort((a, b) => a.distance - b.distance || a.createdMs - b.createdMs || a.number - b.number)
    matchedVersion.set(candidates[0].vi, { receipt, matchKind: 'timestamp-window-candidate' })
    usedReceipts.add(ri)
  }

  const items = normalizedVersions.map((version, vi) => {
    const hit = matchedVersion.get(vi) ?? null
    if (hit) {
      return {
        ...version,
        receipted: true,
        receiptRequestId: hit.receipt.requestId ?? null,
        receiptExecutionId: hit.receipt.executionId ?? null,
        matchKind: hit.matchKind,
        reason: hit.matchKind === 'authoritative' ? 'version_identifier' : 'receipt_window',
      }
    }
    let reason = version.source !== 'api' ? `source:${version.source}` : 'no_matching_receipt'
    if (version.source === 'api') {
      // Was there a valid same-worker receipt whose window covers this version, already
      // consumed by another version? Report it explicitly (one receipt, one deploy).
      const windowReceipts = normalizedReceipts.filter((receipt) => {
        const valid = receiptValidity(version, receipt, { accountId, scriptName })
        return valid.ok
          && (receipt.versionId === null || receipt.versionId === undefined)
          && (receipt.versionNumber === null || receipt.versionNumber === undefined)
          && versionReceiptMatch(version, receipt, { accountId, scriptName, skewMs }).matchedBy === 'timestamp-window-candidate'
      })
      if (windowReceipts.length > 0) reason = 'receipt_already_claimed'
    }
    return {
      ...version,
      receipted: false,
      receiptRequestId: null,
      receiptExecutionId: null,
      matchKind: null,
      reason,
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
    detail: `Cloudflare Worker version ${item.number ?? '?'} (${item.id ?? 'unknown'}, source=${item.source}) has no matching completed Watchdog deploy_worker receipt of its own (${item.reason}).`,
  }))
  return {
    schema: DEPLOYMENT_LEDGER_SCHEMA,
    evaluatedAt: now,
    worker: { accountId, scriptName },
    reconciliation: 'one-to-one',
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
