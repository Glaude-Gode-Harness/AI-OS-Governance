/**
 * Test-only preload (`node --import ./tests/support/cloudflare-shim.mjs`).
 * Maps `cloudflare:workers` to a local shim and sets the compatibility flag the
 * deployed Worker has, so CIMD is advertised in tests exactly as in production.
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
