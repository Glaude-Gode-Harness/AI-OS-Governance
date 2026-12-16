#!/usr/bin/env node
/**
 * Dry-run the P1 work-record backfill from a source snapshot.
 *
 * Usage:
 *   node scripts/backfill-work-record.mjs --snapshot <file.json> [--emit-sql]
 *
 * Snapshot shape: { assignments: [rows...], artifacts: [rows...], asOf?, sourceDigest? }
 *
 * This script NEVER writes to a live database. Live apply requires the host /
 * Watchdog apply_migration receipt bound to account id + database id. --emit-sql
 * prints the parameterised statements for a host executor.
 */
import { readFileSync } from 'node:fs'
import { buildBackfill, backfillStatements } from './board-work-record.mjs'

function arg(name) {
  const i = process.argv.indexOf(`--${name}`)
  return i > -1 ? process.argv[i + 1] : null
}

const snapshotPath = arg('snapshot')
if (!snapshotPath) {
  console.error('backfill-work-record: --snapshot <file.json> is required')
  process.exit(2)
}

let snapshot
try {
  snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'))
} catch (error) {
  console.error(`backfill-work-record: cannot read snapshot: ${error.message}`)
  process.exit(2)
}

const plan = buildBackfill(snapshot.assignments, snapshot.artifacts, snapshot.asOf ? { now: snapshot.asOf } : undefined)
if (!plan.ok) {
  console.error(JSON.stringify({ ok: false, errors: plan.errors, summary: plan.summary ?? null }, null, 2))
  process.exit(2)
}

const statements = backfillStatements(plan)
const summary = {
  ok: true,
  dryRun: true,
  snapshot: { path: snapshotPath, asOf: snapshot.asOf ?? null, sourceDigest: snapshot.sourceDigest ?? null },
  summary: plan.summary,
  statements: statements.length,
  liveApply: 'refused: requires host/Watchdog apply_migration receipt bound to account id + database id',
}
if (process.argv.includes('--emit-sql')) {
  console.log(JSON.stringify({ ...summary, sql: statements }, null, 2))
} else {
  console.log(JSON.stringify(summary, null, 2))
}
