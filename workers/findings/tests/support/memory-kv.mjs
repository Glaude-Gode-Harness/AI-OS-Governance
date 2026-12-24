/**
 * In-memory Workers KV for unit tests of the OAuth authorization server.
 * Implements the subset @cloudflare/workers-oauth-provider uses:
 *   get(key, { type: 'json' | 'text' }), put(key, value, { expirationTtl, metadata }),
 *   delete(key), list({ prefix, limit, cursor }) -> { keys, list_complete, cursor }.
 * Expiry is evaluated against Date.now(); values are strings.
 */
export function createMemoryKV({ now = () => Date.now() } = {}) {
  const store = new Map()

  function live(name) {
    const entry = store.get(name)
    if (!entry) return null
    if (entry.expiresAt !== null && entry.expiresAt <= now()) {
      store.delete(name)
      return null
    }
    return entry
  }

  function liveEntries() {
    return [...store.entries()]
      .filter(([name]) => live(name) !== null)
      .sort(([a], [b]) => a.localeCompare(b))
  }

  return {
    async get(key, options = {}) {
      const entry = live(key)
      if (!entry) return null
      if (options.type === 'json') {
        try { return JSON.parse(entry.value) } catch { return null }
      }
      if (options.type === 'arrayBuffer') return new TextEncoder().encode(entry.value).buffer
      return entry.value
    },
    async put(key, value, options = {}) {
      const expiresAt = options.expirationTtl !== undefined
        ? now() + Number(options.expirationTtl) * 1000
        : options.expiration !== undefined
          ? Number(options.expiration) * 1000
          : null
      store.set(key, {
        value: typeof value === 'string' ? value : String(value),
        metadata: options.metadata ?? null,
        expiresAt,
      })
    },
    async delete(key) { store.delete(key) },
    async list(options = {}) {
      const prefix = options.prefix ?? ''
      const all = liveEntries()
        .filter(([name]) => name.startsWith(prefix))
        .map(([name, entry]) => ({
          name,
          metadata: entry.metadata,
          ...(entry.expiresAt !== null ? { expiration: Math.floor(entry.expiresAt / 1000) } : {}),
        }))
      const limit = Math.max(1, Number(options.limit ?? 1000))
      const start = options.cursor ? Number(options.cursor) : 0
      const page = all.slice(start, start + limit)
      const next = start + page.length
      return {
        keys: page,
        list_complete: next >= all.length,
        ...(next < all.length ? { cursor: String(next) } : {}),
      }
    },
    /** Test-only view of stored key names. */
    keys() { return liveEntries().map(([name]) => name) },
  }
}
