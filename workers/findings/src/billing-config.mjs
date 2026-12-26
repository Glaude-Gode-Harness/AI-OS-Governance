/**
 * Billing control plane — typed, namespaced, versioned middleware configuration registry.
 *
 * The registry below is the single source of truth for what middleware variables exist,
 * their type, scope, default, validator and description of effect. Unknown keys are
 * rejected on write; there are no free-form JSON blobs. Values are stored as canonical
 * scalar text in `middleware_config`; every change writes an immutable audit row to
 * `middleware_config_audit`, bumps the global config version and appends a full snapshot to
 * `middleware_config_snapshot`. A request pins `config_version` at creation and resolves
 * its effective config from that snapshot for its whole life, so a later change never
 * alters an in-flight request or its quoted price.
 *
 * Scope model:
 *   - global:          stored at scope `global`.
 *   - per_request_class: stored at `request_class:<id>` (or `global` as a fallback default);
 *                        resolution order: class override -> global -> registry default.
 *   - per_org:         stored at `org:<orgId>` (or `global` as a fallback default);
 *                        resolution order: org override -> global -> registry default.
 *
 * Shipped default: exactly one MoE model — the Cloudflare AI Gateway Auto Router route
 * `cloudflare/auto` (the documented id for the Auto Router, the only evidenced MoE entry
 * point in the AI OS stack) — is assigned to every role; every other variable is at its
 * default. `pricing.request_class.usd` starts at 10.00 as an owner-configurable
 * placeholder price, not an economic claim.
 */

/** The single shipped MoE model route (Cloudflare AI Gateway Auto Router, model "Auto"). */
export const MOE_MODEL = 'cloudflare/auto'

/** Internal work roles. Every role is assigned exactly one model route in pinned config. */
export const ROLES = ['classifier', 'researcher', 'analyst', 'builder', 'validator', 'tester', 'publisher']

/**
 * Model routes accepted by the registry. `cloudflare/auto` is the MoE route; the rest are
 * concrete models an operator may assign to a role, priced through `model_price`
 * (migrations 0045/0047) once a rate row exists for them. `resolved_model` on a call may
 * name the model that actually answered (e.g. Auto Router's choice) and is priced the same way.
 */
export const MODEL_IDS = [
  MOE_MODEL,
  'deepseek-account/deepseek-v4-pro',
  'deepseek-account/deepseek-flash',
  'deepseek-official/deepseek-flash',
  'github-copilot-models/mai-code-2',
  'github-copilot-models/mai-code-2-flash',
  'github-copilot-models/gpt-5.3-codex',
  'github-copilot/claude-fable-5.1',
  // Workers AI `@cf` models the admin enables by default. Selectable as a role route; the
  // shipped default for all seven roles stays the MoE route above.
  '@cf/deepseek-ai/deepseek-v4.1-flash-1017',
  '@cf/zai-org/glm-5.3',
  '@cf/cloudflare/clef',
  '@cf/cloudflare/clef-flash',
]

/** Explicit API-key scopes. A key carries a non-empty subset; acceptance also needs a seat. */
export const ALLOWED_SCOPES = [
  'requests:create',
  'requests:report',
  'requests:read',
  'requests:accept',
  'requests:reject',
  'usage:read',
]

export const DEFAULT_ORG_ID = 'org_default'
export const DEFAULT_SEAT_ID = 'seat_default'
export const DEFAULT_REQUEST_CLASS = 'standard'
export const DEFAULT_REQUEST_CLASS_VERSION = 1

/**
 * Registry. `scope` is the variable's scope category; `default` and validator parameters
 * are code-owned. `migration 0052` seeds the same values for config version 1 and the
 * test suite asserts the database seed equals `seedDefaultRows()`.
 */
export const CONFIG_REGISTRY = [
  ...ROLES.map((role) => ({
    key: `router.model.${role}`,
    type: 'model_id',
    scope: 'global',
    default: MOE_MODEL,
    description: `Model route for the ${role} role. Server-side routing input for internal calls; the caller never chooses a model.`,
  })),
  {
    key: 'router.temperature',
    type: 'float',
    scope: 'global',
    default: 0,
    min: 0,
    max: 2,
    description: 'Sampling temperature passed to internal model calls. Admin-only; never exposed to customers.',
  },
  {
    key: 'router.max_output_tokens',
    type: 'integer',
    scope: 'global',
    default: 8192,
    min: 1,
    max: 65536,
    description: 'Maximum output tokens requested per internal model call.',
  },
  {
    key: 'gateway.id',
    type: 'string',
    scope: 'global',
    default: 'default',
    pattern: '^[a-z0-9][a-z0-9-]{0,63}$',
    description: 'Cloudflare AI Gateway id used as the transport for internal calls. Transport only; never billing truth.',
  },
  {
    key: 'gateway.cache_ttl_seconds',
    type: 'integer',
    scope: 'global',
    default: 0,
    min: 0,
    max: 86400,
    description: 'Gateway response-cache TTL. 0 disables caching (cache key is still derived and recorded per call).',
  },
  {
    key: 'gateway.collect_log',
    type: 'boolean',
    scope: 'global',
    default: true,
    description: 'Ask AI Gateway to collect request logs so the call can report `cf-aig-log-id`. Prompts are never collected (`cf-aig-collect-log-payload: false`).',
  },
  {
    key: 'cache.tenant_scoped',
    type: 'boolean',
    scope: 'global',
    default: true,
    allowed: [true],
    description: 'Mandatory invariant: response caching is always tenant-scoped (cache key includes org + request class + prompt hash). Only `true` is accepted.',
  },
  {
    key: 'org.max_containers',
    type: 'integer',
    scope: 'per_org',
    default: 4,
    min: 0,
    max: 64,
    description: 'Per-org container ceiling. Effective container ceiling is min(request.max_containers, org.max_containers).',
  },
  {
    key: 'request.max_attempts',
    type: 'integer',
    scope: 'per_request_class',
    default: 3,
    min: 1,
    max: 10,
    description: 'Maximum internal call attempts for one request. Attempts beyond this are blocked and the request is held.',
  },
  {
    key: 'request.max_retries',
    type: 'integer',
    scope: 'per_request_class',
    default: 2,
    min: 0,
    max: 9,
    description: 'Maximum retries after the first attempt. Retries beyond this are blocked and the request is held.',
  },
  {
    key: 'request.context_ceiling_tokens',
    type: 'integer',
    scope: 'per_request_class',
    default: 1000000,
    min: 1,
    max: 2000000,
    description: 'Per-call context ceiling in tokens. A call whose context exceeds it is not executed; the request is held with a named blocker and zero bill.',
  },
  {
    key: 'request.max_containers',
    type: 'integer',
    scope: 'per_request_class',
    default: 4,
    min: 0,
    max: 64,
    description: 'Per-request-class container ceiling. Exceeding it holds the request with a named blocker and zero bill.',
  },
  {
    key: 'request.max_agent_slots',
    type: 'integer',
    scope: 'per_request_class',
    default: 8,
    min: 0,
    max: 256,
    description: 'Per-request-class peak agent-slot ceiling. Exceeding it holds the request with a named blocker and zero bill.',
  },
  {
    key: 'pricing.request_class.usd',
    type: 'money',
    scope: 'per_request_class',
    default: 10,
    min: 0,
    max: 1000000,
    description: 'Fixed customer price (USD) quoted per request of this class at creation. Pinned with config version; never derived from token counts or gateway estimates.',
  },
]

const REGISTRY_BY_KEY = new Map(CONFIG_REGISTRY.map((def) => [def.key, def]))

export function getConfigDef(key) {
  return REGISTRY_BY_KEY.get(key) || null
}

export function registryKeys() {
  return CONFIG_REGISTRY.map((def) => def.key)
}

/** Human-readable validator summary for the admin surface. */
export function describeValidator(def) {
  if (def.type === 'model_id') return `one of: ${MODEL_IDS.join(', ')}`
  if (def.type === 'boolean') {
    return def.allowed ? `mandatory ${def.allowed.map(String).join('/')}` : 'true | false'
  }
  if (def.type === 'integer') return `integer ${def.min}..${def.max}`
  if (def.type === 'float') return `number ${def.min}..${def.max}`
  if (def.type === 'money') return `USD amount ${def.min}..${def.max}, at most 2 decimals`
  if (def.type === 'string') return `string matching ${def.pattern}`
  return def.type
}

/** Canonical stored text for a validated typed value. */
export function serializeConfigValue(def, value) {
  if (def.type === 'boolean') return value ? 'true' : 'false'
  if (def.type === 'integer') return String(Math.trunc(value))
  if (def.type === 'float') return String(Number(value))
  if (def.type === 'money') return Number(value).toFixed(2)
  return String(value)
}

/**
 * Validate an operator-supplied value against a variable definition.
 * Accepts typed JSON values (or canonical string forms for convenience) and returns the
 * canonical typed value plus the canonical stored text.
 */
export function validateConfigValue(def, input) {
  if (!def) return { ok: false, error: 'unknown_config_key' }
  const raw = typeof input === 'string' ? input.trim() : input
  switch (def.type) {
    case 'boolean': {
      if (raw === true || raw === 'true') {
        if (def.allowed && !def.allowed.includes(true)) return { ok: false, error: 'cache.tenant_scoped must remain true (tenant-scoped cache is mandatory)' }
        return { ok: true, value: true, raw: 'true' }
      }
      if (raw === false || raw === 'false') {
        if (def.allowed && !def.allowed.includes(false)) {
          return { ok: false, error: 'cache.tenant_scoped must remain true (tenant-scoped cache is mandatory)' }
        }
        return { ok: true, value: false, raw: 'false' }
      }
      return { ok: false, error: 'must be a boolean (true or false)' }
    }
    case 'integer': {
      if (typeof raw === 'number' && !Number.isFinite(raw)) return { ok: false, error: 'must be an integer' }
      const text = typeof raw === 'number' ? String(raw) : String(raw)
      if (!/^-?\d+$/.test(text)) return { ok: false, error: 'must be an integer' }
      const value = Number(text)
      if (!Number.isSafeInteger(value)) return { ok: false, error: 'must be a safe integer' }
      if (value < def.min || value > def.max) return { ok: false, error: `must be between ${def.min} and ${def.max}` }
      return { ok: true, value, raw: String(value) }
    }
    case 'float': {
      if (raw === '' || raw === null || raw === undefined) return { ok: false, error: 'must be a number' }
      const value = Number(raw)
      if (!Number.isFinite(value)) return { ok: false, error: 'must be a finite number' }
      if (value < def.min || value > def.max) return { ok: false, error: `must be between ${def.min} and ${def.max}` }
      return { ok: true, value, raw: String(value) }
    }
    case 'money': {
      if (raw === '' || raw === null || raw === undefined) return { ok: false, error: 'must be a USD amount' }
      const text = typeof raw === 'number' ? String(raw) : String(raw)
      if (!/^\d+(\.\d{1,2})?$/.test(text)) return { ok: false, error: 'must be a non-negative USD amount with at most 2 decimals' }
      const value = Number(text)
      if (!Number.isFinite(value)) return { ok: false, error: 'must be a USD amount' }
      if (value < def.min || value > def.max) return { ok: false, error: `must be between ${def.min} and ${def.max}` }
      return { ok: true, value, raw: value.toFixed(2) }
    }
    case 'model_id': {
      if (typeof raw !== 'string' || !MODEL_IDS.includes(raw)) {
        return { ok: false, error: `must be one of: ${MODEL_IDS.join(', ')}` }
      }
      return { ok: true, value: raw, raw }
    }
    case 'string': {
      if (typeof raw !== 'string') return { ok: false, error: 'must be a string' }
      if (def.pattern && !new RegExp(def.pattern).test(raw)) return { ok: false, error: `must match ${def.pattern}` }
      if (raw.length > 256) return { ok: false, error: 'must be at most 256 characters' }
      return { ok: true, value: raw, raw }
    }
    default:
      return { ok: false, error: `unsupported config type ${def.type}` }
  }
}

/** Parse canonical stored text back into a typed value; falls back to the registry default. */
export function parseStoredConfigValue(def, stored) {
  if (stored === null || stored === undefined) return { ok: true, value: def.default, raw: serializeConfigValue(def, def.default) }
  const checked = validateConfigValue(def, stored)
  if (checked.ok) return checked
  return { ok: true, value: def.default, raw: serializeConfigValue(def, def.default) }
}

/**
 * Validate the storage scope for a variable.
 * `requestClasses` and `orgs` are the known identifiers (arrays of ids).
 */
export function validateStorageScope(def, scope, { requestClasses = [], orgs = [] } = {}) {
  if (!def) return { ok: false, error: 'unknown_config_key' }
  const value = scope === undefined || scope === null || scope === '' ? 'global' : String(scope)
  if (value === 'global') {
    // `global` is always allowed: it is the only scope for global vars and the fallback
    // default for per_request_class / per_org vars.
    return { ok: true, scope: 'global' }
  }
  if (value.startsWith('request_class:')) {
    if (def.scope !== 'per_request_class') {
      return { ok: false, error: `scope ${value} is not valid for ${def.key} (declared scope: ${def.scope})` }
    }
    const id = value.slice('request_class:'.length)
    if (!/^[a-z][a-z0-9_-]{1,31}$/.test(id)) return { ok: false, error: 'invalid request_class id in scope' }
    if (!requestClasses.includes(id)) return { ok: false, error: `unknown request_class: ${id}` }
    return { ok: true, scope: value }
  }
  if (value.startsWith('org:')) {
    if (def.scope !== 'per_org') {
      return { ok: false, error: `scope ${value} is not valid for ${def.key} (declared scope: ${def.scope})` }
    }
    const id = value.slice('org:'.length)
    if (!orgs.includes(id)) return { ok: false, error: `unknown org: ${id}` }
    return { ok: true, scope: value }
  }
  return { ok: false, error: `invalid scope ${value} (expected global, request_class:<id> or org:<id>)` }
}

/** Rows that migration 0052 seeds for config version 1 (asserted equal by tests). */
export function seedDefaultRows() {
  return CONFIG_REGISTRY.map((def) => ({
    key: def.key,
    scope: def.scope === 'per_request_class' ? `request_class:${DEFAULT_REQUEST_CLASS}` : 'global',
    value: serializeConfigValue(def, def.default),
  }))
}

/**
 * Resolve the effective middleware configuration from a pinned snapshot (or the full
 * snapshot row list) for one request class + org. Returns typed values, raw values, the
 * role→model route table and the numeric ceilings/price used by the request lifecycle.
 */
export function resolveEffectiveConfig(snapshotRows, { requestClass = DEFAULT_REQUEST_CLASS, orgId = null } = {}) {
  const byKeyScope = new Map()
  for (const row of snapshotRows || []) byKeyScope.set(`${row.key}\u0000${row.scope}`, row.value)
  const config = {}
  const raw = {}
  for (const def of CONFIG_REGISTRY) {
    const candidates = []
    if (def.scope === 'per_request_class') candidates.push(`request_class:${requestClass}`)
    if (def.scope === 'per_org' && orgId) candidates.push(`org:${orgId}`)
    candidates.push('global')
    let stored = null
    for (const candidate of candidates) {
      const key = `${def.key}\u0000${candidate}`
      if (byKeyScope.has(key)) { stored = byKeyScope.get(key); break }
    }
    const parsed = parseStoredConfigValue(def, stored)
    config[def.key] = parsed.value
    raw[def.key] = parsed.raw
  }
  const models = {}
  for (const role of ROLES) models[role] = config[`router.model.${role}`]
  const ceilings = {
    maxAttempts: config['request.max_attempts'],
    maxRetries: config['request.max_retries'],
    contextCeiling: config['request.context_ceiling_tokens'],
    classMaxContainers: config['request.max_containers'],
    orgMaxContainers: config['org.max_containers'],
    maxContainers: Math.min(config['request.max_containers'], config['org.max_containers']),
    maxAgentSlots: config['request.max_agent_slots'],
  }
  return {
    config_version: null,
    config,
    raw,
    models,
    ceilings,
    price_usd: config['pricing.request_class.usd'],
    gateway: {
      id: config['gateway.id'],
      cache_ttl_seconds: config['gateway.cache_ttl_seconds'],
      collect_log: config['gateway.collect_log'],
    },
    cache: { tenant_scoped: config['cache.tenant_scoped'] === true },
    routing: {
      source: 'server_side_pinned_config',
      models,
      temperature: config['router.temperature'],
      max_output_tokens: config['router.max_output_tokens'],
    },
  }
}
