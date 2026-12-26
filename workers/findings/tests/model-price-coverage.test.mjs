/**
 * Model price coverage — an invariant, not a feature test.
 *
 * Every id in `MODEL_IDS` is a model route an operator may assign to a role, and
 * `cloudflare-auto-router/auto` is the route every role is assigned in the shipped default.
 * A model with no effective `model_price` row cannot be priced: per-call actuals and
 * `equivalent_list_price` stay null (never zero-filled), so a request served by it bills
 * nothing and quotes nothing — and nothing anywhere fails when that happens. This test is the
 * thing that fails.
 *
 * It walks `MODEL_IDS`, splits each id at the FIRST '/' (the same `splitModelId` the runtime
 * price lookup uses, so `@cf/<author>/<model>` resolves to provider `@cf`), asks `model_price`
 * for a row effective now, and names every id that has none.
 *
 * Expected to FAIL until a price row exists for every id. A red run here is the invariant
 * working, not the harness breaking: read the message, add the rows, and it goes green.
 *
 * Uses the same node:sqlite + minimal D1 shim pattern as billing-control-plane.test.mjs.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

import { MODEL_IDS, MOE_MODEL, ROLES } from '../src/billing-config.mjs'
import { splitModelId } from '../src/billing-derive.mjs'

const MIG = new URL('../migrations/', import.meta.url)

/**
 * Every migration that seeds `model_price`, discovered rather than hard-coded so a new rate
 * migration is picked up by this test the moment it lands. 0045 creates the table; 0047 and
 * 0048 add the owner-supplied rates.
 */
const PRICE_MIGRATIONS = readdirSync(MIG)
  .filter((name) => name.endsWith('.sql') && name.includes('model_price'))
  .sort()
  .map((name) => ({ name, sql: readFileSync(new URL(name, MIG), 'utf8') }))

// ---------------------------------------------------------------------------
// Harness (same shape as billing-control-plane.test.mjs)
// ---------------------------------------------------------------------------

function openDb(migrations) {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  for (const { name, sql } of migrations) {
    try {
      db.exec(sql)
    } catch (error) {
      throw new Error(`migration ${name} failed to apply: ${error.message}`)
    }
  }
  return db
}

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
        for (const item of statements) await item.run()
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      return []
    },
  }
}

function makeEnv({ db = openDb(PRICE_MIGRATIONS) } = {}) {
  return { FINDINGS_DB: makeD1(db) }
}

/** Every rate row defined for one (provider, model) pair, oldest first. */
async function priceRowsFor(env, provider, model) {
  const result = await env.FINDINGS_DB
    .prepare(
      'SELECT provider, model, effective_from, input_usd_per_million, output_usd_per_million, '
      + 'cache_read_usd_per_million, cache_write_usd_per_million, source '
      + 'FROM model_price WHERE provider=? AND model=? ORDER BY effective_from ASC',
    )
    .bind(provider, model)
    .all()
  return result?.results ?? []
}

/**
 * `effective_from` is canonical ISO-8601 UTC text, so compare as instants rather than strings.
 * A row dated in the future is a real, deliberate rate — it simply is not effective yet, which
 * for the caller's purposes is the same as having no row.
 */
function isEffectiveAt(row, atMs) {
  const from = Date.parse(row.effective_from)
  return Number.isFinite(from) && from <= atMs
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('model_price coverage: the price migrations load and seed at least one rate row', async () => {
  // Guards the harness itself. Without this, a migration that silently failed to seed would
  // read as "every model is unpriced" and blame the wrong thing.
  assert.ok(
    PRICE_MIGRATIONS.length > 0,
    `no migration under workers/findings/migrations matches model_price — the coverage test would have nothing to query`,
  )
  const env = makeEnv()
  const row = await env.FINDINGS_DB.prepare('SELECT COUNT(*) AS n FROM model_price').first()
  assert.ok(
    Number(row?.n ?? 0) > 0,
    `the model_price migrations (${PRICE_MIGRATIONS.map((m) => m.name).join(', ')}) applied but seeded no rows`,
  )
})

test('model_price coverage: every MODEL_IDS entry has an effective model_price row', async () => {
  const env = makeEnv()
  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()

  const problems = []

  for (const id of MODEL_IDS) {
    const { provider, model } = splitModelId(id)

    if (!provider || !model) {
      problems.push({
        id,
        provider: provider ?? '',
        model: model ?? '',
        why: 'does not split into provider and model (splitModelId splits at the first "/")',
      })
      continue
    }

    const rows = await priceRowsFor(env, provider, model)

    if (rows.length === 0) {
      problems.push({
        id,
        provider,
        model,
        why: 'no model_price row for this provider/model at all',
      })
      continue
    }

    if (!rows.some((row) => isEffectiveAt(row, nowMs))) {
      problems.push({
        id,
        provider,
        model,
        why: `rows exist but none is effective at ${nowIso} (earliest effective_from is ${rows[0].effective_from})`,
      })
    }
  }

  if (problems.length > 0) {
    const lines = problems.map(
      (p) => `  - ${p.id}  (provider '${p.provider}', model '${p.model}'): ${p.why}`,
    )
    let message = `${problems.length} of ${MODEL_IDS.length} MODEL_IDS entries have no effective `
      + `model_price row at ${nowIso}:\n${lines.join('\n')}\n`
      + 'Each id above is a model an operator can assign to a role, and an unpriced model bills '
      + 'nothing and quotes nothing (null, never 0).\n'
      + 'Fix: add a model_price row for each, in a new migration, following 0045/0047/0048 —\n'
      + '  INSERT OR IGNORE INTO model_price (provider, model, effective_from, '
      + 'input_usd_per_million, output_usd_per_million, cache_read_usd_per_million, '
      + 'cache_write_usd_per_million, source, note, created_at, updated_at) VALUES (...);\n'
      + 'Split the id at the FIRST "/" when writing the row: a route shaped '
      + '`@cf/<author>/<model>` is provider `@cf`, model `<author>/<model>`.'
    if (problems.some((p) => p.id === MOE_MODEL)) {
      message += `\nNote: ${MOE_MODEL} is the shipped default for all ${ROLES.length} roles, so `
        + 'the default path is currently the unpriced one.'
    }
    assert.equal(problems.length, 0, message)
  }
})
