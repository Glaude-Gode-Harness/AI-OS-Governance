/**
 * Per-isolate caches for two low-churn, high-frequency governance reads:
 *   - the active approval_routing_policy row
 *   - the global race-team memory_settings row (watchdog posture)
 *
 * The D1 hot-path insights (2026-12-24, fdfa0143) show the active-policy query
 * at ~821k executions / 7 days and the memory_settings row read at ~819k.
 * Both rows are read-only for normal requests; they change only on a policy
 * activation (owner approval via /api/board/approval-decision, which triggers
 * auto-activation in SQL) or a settings write (updateMemorySettings).
 *
 * Cache identity is the D1 binding (`db.cacheKey`), mirroring board-api.mjs so
 * a fresh d1Adapter per request still shares the per-isolate cache. The TTL is
 * the cross-isolate bound: an activation or write served by another isolate is
 * visible here within ACTIVE_POLICY_TTL_MS / MEMORY_SETTINGS_TTL_MS. Same-isolate
 * writes call invalidateActivePolicy / invalidateMemorySettings directly.
 */
import { createTtlCache } from './read-cache.mjs'

export const ACTIVE_POLICY_TTL_MS = 10_000
export const MEMORY_SETTINGS_TTL_MS = 10_000

const cachesByBinding = new WeakMap()

function bindingIdentity(db) {
  return db?.cacheKey ?? db
}

function newCaches() {
  return {
    activePolicy: createTtlCache({ ttlMs: ACTIVE_POLICY_TTL_MS, maxEntries: 2 }),
    memorySettings: createTtlCache({ ttlMs: MEMORY_SETTINGS_TTL_MS, maxEntries: 8 }),
  }
}

function cachesFor(db) {
  const key = bindingIdentity(db)
  const usable = key !== null && (typeof key === 'object' || typeof key === 'function')
  // An adapter without a binding identity gets a non-persistent cache (correct,
  // just not shared across requests).
  if (!usable) return newCaches()
  let caches = cachesByBinding.get(key)
  if (!caches) {
    caches = newCaches()
    cachesByBinding.set(key, caches)
  }
  return caches
}

/** Read the active policy through the per-isolate TTL cache. */
export async function cachedActivePolicy(db, load) {
  return cachesFor(db).activePolicy.get('active', load)
}

/** Drop the cached active policy in this isolate after a policy write/activation. */
export function invalidateActivePolicy(db) {
  cachesFor(db).activePolicy.clear()
}

/**
 * Read the global race-team memory_settings row through the per-isolate TTL
 * cache. Every caller must select the same four columns
 * (values_json, revision, updated_at, updated_by) so the cached row is complete
 * for both the approval-routing posture reader and the PM dashboard reader.
 */
export async function cachedMemorySettingsRow(db, load) {
  return cachesFor(db).memorySettings.get('global:race-team', load)
}

/** Drop the cached memory_settings row in this isolate after a settings write. */
export function invalidateMemorySettings(db) {
  cachesFor(db).memorySettings.clear()
}
