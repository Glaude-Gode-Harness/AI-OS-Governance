/**
 * Bounded, per-isolate TTL cache with in-flight coalescing.
 *
 * Use only for low-churn, non-user-specific reads (for example board automation
 * configuration or schema capability probes). Do not use for queues or any
 * value whose freshness is part of the coordination contract. A cache hit
 * avoids the D1 query entirely; concurrent misses for the same key share one
 * load promise. `clear()` invalidates cached and in-flight loads so a value
 * fetched before a write cannot be written back after that write.
 */
export function createTtlCache({ ttlMs = 10_000, maxEntries = 64, now = () => Date.now() } = {}) {
  const entries = new Map()
  const pending = new Map()
  let epoch = 0

  function prune() {
    const at = now()
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= at) entries.delete(key)
    }
  }

  function trim() {
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) break
      entries.delete(oldest)
    }
  }

  async function get(key, load, options = {}) {
    const at = now()
    const hit = entries.get(key)
    if (hit && hit.expiresAt > at) return hit.value
    const inFlight = pending.get(key)
    if (inFlight) return inFlight

    const loadEpoch = epoch
    const promise = Promise.resolve()
      .then(load)
      .then((value) => {
        // A clear() during the load invalidates its result: do not cache it.
        if (loadEpoch === epoch) {
          entries.set(key, { value, expiresAt: now() + (options.ttlMs ?? ttlMs) })
          prune()
          trim()
        }
        return value
      })
      .finally(() => {
        if (pending.get(key) === promise) pending.delete(key)
      })
    pending.set(key, promise)
    return promise
  }

  function set(key, value, options = {}) {
    entries.set(key, { value, expiresAt: now() + (options.ttlMs ?? ttlMs) })
    prune()
    trim()
  }

  function invalidate(key) {
    epoch += 1
    entries.delete(key)
    pending.delete(key)
  }

  function clear() {
    epoch += 1
    entries.clear()
    pending.clear()
  }

  function size() {
    prune()
    return entries.size
  }

  return { get, set, invalidate, clear, size }
}
