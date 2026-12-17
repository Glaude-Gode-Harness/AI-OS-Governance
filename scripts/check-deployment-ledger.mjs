#!/usr/bin/env node
/**
 * Deployment-ledger CLI (Host/owner follow-up; no credentials, no network, no writes).
 *
 * Compares an exported Cloudflare Worker versions listing with the local Watchdog
 * admin request store (deploy_worker receipts) and reports every version that has
 * no matching completed, redacted Watchdog receipt. Exits 1 when any version is
 * un-receipted (fail hard); 0 when every version is receipted; 2 on input error.
 *
 * Usage:
 *   node scripts/check-deployment-ledger.mjs \
 *     --versions <cloudflare-versions.json> \
 *     --receipts <watchdog-admin-requests-dir> \
 *     --account <cloudflare-account-id> \
 *     --script <worker-script-name> \
 *     [--json] [--out <report.json>]
 *
 * Inputs:
 *   --versions  a Cloudflare GET /accounts/{account}/workers/scripts/{script}/versions
 *               response ({result:{items:[...]}}) or a bare array of versions.
 *   --receipts  a directory of Watchdog admin request records ({version, record}) —
 *               the Host's watchdog_admin request store.
 *   --account / --script   the Worker identity the receipts must match.
 *
 * The report includes proposed incidents (fingerprint/severity/detail) but does NOT
 * open them: the findings Worker exposes no incident-create endpoint or MCP tool
 * (incident_list/get/propose_repair/update only), and there is no Host ledger timer.
 * Opening the incidents and scheduling this scan is an owner/Host follow-up; never
 * write D1 directly. Run from the Host where the request store and exported version
 * listing are readable; do not run with provider credentials in an agent session.
 */
import { readFileSync, readdirSync, writeFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { evaluateDeploymentLedger } from './deployment-ledger.mjs'

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) throw new Error(`unexpected argument: ${token}`)
    const key = token.slice(2)
    if (key === 'json') { args.json = true; continue }
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`missing value for --${key}`)
    args[key] = value
    i += 1
  }
  return args
}

function readReceiptFiles(dir) {
  const records = []
  const names = readdirSync(dir).filter((name) => name.endsWith('.json')).sort()
  for (const name of names) {
    const path = join(dir, name)
    if (!statSync(path).isFile()) continue
    try {
      records.push(JSON.parse(readFileSync(path, 'utf8')))
    } catch (error) {
      throw new Error(`unreadable receipt record ${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return records
}

function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`check-deployment-ledger: ${error.message}\n`)
    process.exit(2)
  }
  const required = ['versions', 'receipts', 'account', 'script']
  const missing = required.filter((key) => !args[key])
  if (missing.length > 0) {
    process.stderr.write(`check-deployment-ledger: missing required ${missing.map((k) => `--${k}`).join(', ')}\n`)
    process.exit(2)
  }
  let versions
  let records
  try {
    versions = JSON.parse(readFileSync(args.versions, 'utf8'))
    records = readReceiptFiles(args.receipts)
  } catch (error) {
    process.stderr.write(`check-deployment-ledger: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(2)
  }
  let report
  try {
    report = evaluateDeploymentLedger({ versions, receipts: records, accountId: args.account, scriptName: args.script })
  } catch (error) {
    process.stderr.write(`check-deployment-ledger: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(2)
  }
  if (args.out) {
    try { writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8') }
    catch (error) {
      process.stderr.write(`check-deployment-ledger: cannot write --out: ${error instanceof Error ? error.message : String(error)}\n`)
      process.exit(2)
    }
  }
  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    const lines = []
    lines.push(`deployment ledger ${report.schema} — ${report.worker.accountId}/${report.worker.scriptName}`)
    lines.push(`versions checked: ${report.versionsChecked}; receipted: ${report.receiptedCount}; un-receipted: ${report.unReceiptedCount}; receipts considered: ${report.receiptsConsidered}`)
    for (const item of report.versions) {
      lines.push(`  v${item.number ?? '?'} ${String(item.id ?? '').slice(0, 8)} source=${item.source} created=${item.createdOn ?? 'unknown'} ${item.receipted ? `receipted:${item.receiptRequestId ?? ''}` : `UN-RECEIPTED (${item.reason})`}`)
    }
    if (report.incidents.length > 0) {
      lines.push('proposed incidents (NOT opened — no incident-create capability):')
      for (const incident of report.incidents) lines.push(`  [${incident.severity}] ${incident.subject} — ${incident.detail} (fingerprint ${incident.fingerprint})`)
    }
    lines.push(`incident capability: available=${report.incidentCapability.available} — ${report.incidentCapability.gap}`)
    lines.push(`scheduling: ${report.incidentCapability.scheduling}`)
    process.stdout.write(`${lines.join('\n')}\n`)
  }
  process.exit(report.unReceiptedCount > 0 ? 1 : 0)
}

main()
