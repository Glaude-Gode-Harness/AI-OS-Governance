/**
 * Billing control plane — credential seam resolution.
 *
 * Cloudflare Secrets Store is the source of truth for provider and Host credentials. The
 * Worker never calls the Secrets Store HTTP API and holds no account token; it only reads
 * a bound secret through the Workers binding's async `.get()`.
 *
 * `resolveSecret(env, name)` resolves a named secret from, in order:
 *   1. a plain env string `env[name]` — tests, local `.dev.vars`, and existing string
 *      bindings keep working unchanged;
 *   2. a per-secret Secrets Store binding named `<name>_SECRET` (or `<name>_STORE`), for
 *      example `env.ADMIN_TOKEN_SECRET`, exposing async `.get()`. Cloudflare's
 *      `secrets_store_secrets` binding is per secret and `.get()` returns the secret value;
 *      a `{ value }` result is also accepted for adapter compatibility;
 *   3. a multi-secret binding `env.SECRETS_STORE` / `env.SECRETS` exposing async `.get(name)`.
 *
 * Unresolved returns `null`; every caller fails closed. Customer-issued API keys are NOT
 * resolved here and are never stored in Secrets Store: they remain SHA-256 hash + display
 * prefix rows in D1 with one-time plaintext reveal.
 *
 * Deploy shape (documented, not applied by this change):
 *   [[secrets_store_secrets]]
 *   binding = "ADMIN_TOKEN_SECRET"
 *   store_id = "069bb93326014bbfb1de15fefd410972"   # store `glaude-gode`
 *   secret_name = "ADMIN_TOKEN"
 * and likewise FINDINGS_TOKEN_SECRET / HOST_TOKEN_SECRET. The existing store's secrets are
 * `workers`-scoped; AI Gateway BYOK needs `ai_gateway` scope added, and gatekeepers that
 * currently read string env secrets need a small async `.get()` adapter before binding.
 */

async function readFromBinding(binding, name) {
  try {
    const value = name === undefined ? await binding.get() : await binding.get(name)
    if (typeof value === 'string') return value.length > 0 ? value : null
    if (value && typeof value.value === 'string') return value.value.length > 0 ? value.value : null
    if (value && typeof value.secret === 'string') return value.secret.length > 0 ? value.secret : null
    return null
  } catch {
    return null
  }
}

export async function resolveSecret(env, name) {
  if (!env || typeof name !== 'string' || name.length === 0) return null
  const plain = env[name]
  if (typeof plain === 'string' && plain.length > 0) return plain
  for (const candidateName of [`${name}_SECRET`, `${name}_STORE`]) {
    const binding = env[candidateName]
    if (binding && typeof binding.get === 'function') {
      const resolved = await readFromBinding(binding)
      if (resolved) return resolved
    }
  }
  for (const multiName of ['SECRETS_STORE', 'SECRETS']) {
    const binding = env[multiName]
    if (binding && typeof binding.get === 'function') {
      const resolved = await readFromBinding(binding, name)
      if (resolved) return resolved
    }
  }
  return null
}

/** Resolve the operator admin token (plain env string or Secrets Store binding). */
export async function resolveAdminToken(env) {
  return (await resolveSecret(env, 'ADMIN_TOKEN')) || ''
}

/** Resolve the Host tokens used by the egress disposition endpoint. */
export async function resolveHostTokens(env) {
  const [findings, host] = await Promise.all([resolveSecret(env, 'FINDINGS_TOKEN'), resolveSecret(env, 'HOST_TOKEN')])
  return { findings: findings || '', host: host || '' }
}
