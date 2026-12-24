/**
 * Test-only preload (`node --import ./tests/support/cloudflare-shim.mjs`).
 *
 * The OAuth provider package imports `cloudflare:workers` (WorkerEntrypoint).
 * Node has no such builtin, so this hook maps it to a minimal local shim. The
 * flag also advertises `global_fetch_strictly_public` the way the deployed
 * Worker's compatibility flags do, so the provider advertises CIMD support in
 * tests exactly as in production.
 */
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') {
      return {
        url: new URL('./cloudflare-workers.mjs', import.meta.url).href,
        shortCircuit: true,
      }
    }
    return nextResolve(specifier, context)
  },
})

if (typeof globalThis.Cloudflare === 'undefined') {
  globalThis.Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true } }
}
