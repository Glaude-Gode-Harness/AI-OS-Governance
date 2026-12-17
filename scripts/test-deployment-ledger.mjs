import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEPLOYMENT_LEDGER_SCHEMA,
  evaluateDeploymentLedger,
  normalizeCloudflareVersions,
  normalizeReceipts,
  versionReceiptMatch,
} from './deployment-ledger.mjs'

const ACCOUNT = '6ebd6fd405000633fd2129468f69c9da'
const SCRIPT = 'race-team-findings'
const SCRIPT_PATH = fileURLToPath(new URL('./check-deployment-ledger.mjs', import.meta.url))

const V16 = { id: '1aca03c3-5218-4cf5-8850-5185addf6400', number: 16, metadata: { created_on: '2026-12-17T08:40:05.912832Z', source: 'api' } }
const V15 = { id: 'e9b8a360-9ae4-4aa2-a19b-4ec04fedf142', number: 15, metadata: { created_on: '2026-12-17T07:25:55.636645Z', source: 'wrangler' } }
const V14 = { id: '9040de25-0000-4000-8000-000000000000', number: 14, metadata: { created_on: '2026-12-17T01:03:19.000Z', source: 'api' } }

function receiptRecord({ requestId = 'req-deploy-16', executionId = 'exe_16', startedAt, endedAt, secretsExposed = false, redactionPassed = true, scriptName = SCRIPT, resourceRef = `${ACCOUNT}/${SCRIPT}`, operation = 'deploy_worker', disposition = 'completed' } = {}) {
  return {
    version: 1,
    record: {
      request: { requestId, operation, target: { provider: 'cloudflare', resourceType: 'worker', resourceRef } },
      status: disposition,
      receipt: {
        schema: 'watchdog_admin_receipt@1',
        requestId,
        executionId,
        disposition,
        startedAt,
        endedAt,
        result: { operation, scriptName, resourceRef, manifestSha256: 'a'.repeat(64), etag: 'etag', deploymentId: scriptName },
        credentialHandling: { secretsExposed, redactionPassed },
      },
    },
  }
}

const RECEIPT_16 = receiptRecord({ startedAt: '2026-12-17T08:40:04.512Z', endedAt: '2026-12-17T08:40:06.627Z' })

test('normalizeCloudflareVersions accepts the live API shape and maps metadata source/created_on', () => {
  const versions = normalizeCloudflareVersions({ result: { items: [V16, V15] } })
  assert.deepEqual(versions, [
    { id: V16.id, number: 16, source: 'api', createdOn: '2026-12-17T08:40:05.912832Z' },
    { id: V15.id, number: 15, source: 'wrangler', createdOn: '2026-12-17T07:25:55.636645Z' },
  ])
  assert.equal(normalizeCloudflareVersions([V16]).length, 1)
  assert.throws(() => normalizeCloudflareVersions({ nope: true }), /versions input/)
})

test('normalizeReceipts extracts completed deploy_worker receipts from the request store and ignores other records', () => {
  const records = [
    RECEIPT_16,
    { version: 1, record: { request: { requestId: 'r-x', operation: 'apply_migration' }, receipt: { requestId: 'r-x', disposition: 'completed', result: { operation: 'apply_migration' } } } },
    { version: 1, record: { request: { requestId: 'r-pending', operation: 'deploy_worker' }, receipt: null } },
  ]
  const receipts = normalizeReceipts(records)
  assert.equal(receipts.length, 1)
  assert.deepEqual({ ...receipts[0] }, {
    requestId: 'req-deploy-16', executionId: 'exe_16', disposition: 'completed',
    startedAt: '2026-12-17T08:40:04.512Z', endedAt: '2026-12-17T08:40:06.627Z',
    scriptName: SCRIPT, resourceRef: `${ACCOUNT}/${SCRIPT}`, manifestSha256: 'a'.repeat(64),
    etag: 'etag', deploymentId: SCRIPT, secretsExposed: false, redactionPassed: true,
  })
})

test('versionReceiptMatch: only completed, redacted, same-worker API deploys inside the receipt window match; wrangler never matches', () => {
  const receipt = normalizeReceipts([RECEIPT_16])[0]
  const v16 = normalizeCloudflareVersions([V16])[0]
  assert.deepEqual(versionReceiptMatch(v16, receipt, { accountId: ACCOUNT, scriptName: SCRIPT }), { matched: true, reason: 'receipt_window' })

  // A wrangler version is never Watchdog-receipted, even inside a matching receipt window.
  const wranglerInsideWindow = { id: 'w', number: 17, metadata: { created_on: '2026-12-17T08:40:05.000Z', source: 'wrangler' } }
  assert.deepEqual(versionReceiptMatch(normalizeCloudflareVersions([wranglerInsideWindow])[0], receipt, { accountId: ACCOUNT, scriptName: SCRIPT }), { matched: false, reason: 'source:wrangler' })

  // An API version created outside the receipt window (v14) does not match.
  assert.deepEqual(versionReceiptMatch(normalizeCloudflareVersions([V14])[0], receipt, { accountId: ACCOUNT, scriptName: SCRIPT }), { matched: false, reason: 'outside_receipt_window' })

  // A receipt that exposed secrets or failed redaction is not a valid receipt.
  assert.equal(versionReceiptMatch(v16, { ...receipt, secretsExposed: true }, { accountId: ACCOUNT, scriptName: SCRIPT }).reason, 'receipt_secrets_exposed_or_unknown')
  assert.equal(versionReceiptMatch(v16, { ...receipt, redactionPassed: false }, { accountId: ACCOUNT, scriptName: SCRIPT }).reason, 'receipt_redaction_failed')
  // A different script/resource does not match.
  assert.equal(versionReceiptMatch(v16, { ...receipt, scriptName: 'other-worker' }, { accountId: ACCOUNT, scriptName: SCRIPT }).reason, 'script_mismatch')
  assert.equal(versionReceiptMatch(v16, { ...receipt, resourceRef: `${ACCOUNT}/other-worker` }, { accountId: ACCOUNT, scriptName: SCRIPT }).reason, 'resource_ref_mismatch')
  // Non-completed receipt does not match.
  assert.equal(versionReceiptMatch(v16, { ...receipt, disposition: 'blocked' }, { accountId: ACCOUNT, scriptName: SCRIPT }).reason, 'receipt_not_completed')
})

test('evaluateDeploymentLedger flags wrangler and un-receipted api versions and emits proposed incidents with the capability gap', () => {
  const report = evaluateDeploymentLedger({
    versions: { result: { items: [V16, V15, V14] } },
    receipts: [RECEIPT_16],
    accountId: ACCOUNT,
    scriptName: SCRIPT,
    now: '2026-12-17T09:00:00.000Z',
  })
  assert.equal(report.schema, DEPLOYMENT_LEDGER_SCHEMA)
  assert.equal(report.versionsChecked, 3)
  assert.equal(report.receiptedCount, 1)
  assert.equal(report.unReceiptedCount, 2)
  const byNumber = new Map(report.versions.map((v) => [v.number, v]))
  assert.equal(byNumber.get(16).receipted, true)
  assert.equal(byNumber.get(16).receiptRequestId, 'req-deploy-16')
  assert.equal(byNumber.get(15).receipted, false)
  assert.equal(byNumber.get(15).reason, 'source:wrangler')
  assert.equal(byNumber.get(14).receipted, false)
  assert.equal(byNumber.get(14).reason, 'no_matching_receipt')
  assert.deepEqual(report.unReceipted.map((v) => v.number).sort((a, b) => a - b), [14, 15])
  assert.equal(report.incidents.length, 2)
  for (const incident of report.incidents) {
    assert.equal(incident.status, 'proposed')
    assert.equal(incident.severity, 'major')
    assert.equal(incident.kind, 'unreceipted_deploy')
    assert.match(incident.fingerprint, /^[0-9a-f]{64}$/)
    assert.match(incident.detail, /no matching completed Watchdog deploy_worker receipt/)
  }
  assert.equal(report.incidentCapability.available, false)
  assert.match(report.incidentCapability.gap, /incident-create/)
  assert.match(report.incidentCapability.scheduling, /Host follow-up/)
})

test('check-deployment-ledger CLI: exits 1 and prints UN-RECEIPTED when any version is un-receipted; exits 0 when all are receipted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deployment-ledger-'))
  const receiptsDir = join(dir, 'requests')
  mkdirSync(receiptsDir)
  writeFileSync(join(receiptsDir, 'deploy-16.json'), JSON.stringify(RECEIPT_16))
  writeFileSync(join(dir, 'versions-all.json'), JSON.stringify({ result: { items: [V16, V15, V14] } }))
  writeFileSync(join(dir, 'versions-clean.json'), JSON.stringify({ result: { items: [V16] } }))
  const outFile = join(dir, 'report.json')

  let failed = null
  try {
    execFileSync(process.execPath, [SCRIPT_PATH, '--versions', join(dir, 'versions-all.json'), '--receipts', receiptsDir, '--account', ACCOUNT, '--script', SCRIPT, '--out', outFile], { encoding: 'utf8' })
  } catch (error) { failed = error }
  assert.ok(failed, 'CLI must exit non-zero when un-receipted versions exist')
  assert.equal(failed.status, 1)
  assert.match(failed.stdout, /UN-RECEIPTED \(source:wrangler\)/)
  assert.match(failed.stdout, /UN-RECEIPTED \(no_matching_receipt\)/)
  assert.match(failed.stdout, /no incident-create capability/i)
  const written = JSON.parse(readFileSync(outFile, 'utf8'))
  assert.equal(written.unReceiptedCount, 2)

  const stdout = execFileSync(process.execPath, [SCRIPT_PATH, '--versions', join(dir, 'versions-clean.json'), '--receipts', receiptsDir, '--account', ACCOUNT, '--script', SCRIPT], { encoding: 'utf8' })
  assert.match(stdout, /un-receipted: 0/)
  assert.match(stdout, /receipted: 1/)
})
