/**
 * app-registry.mjs — the AI OS app registry (`app_registry`, migration 0050).
 *
 * Owner decision O2 (2026-12-25): "AI OS app registry first, with a runtime field."
 * A small DB-driven catalog of app records whose `runtime` discriminator points at
 * one of four targets — a surface Worker, a Cloudflare OS gadget (integration
 * later), an external URL, or a gated node — without inventing a second sandbox
 * runtime. The target AI OS home/chat Worker (O1 one path-routed Worker) is not
 * built yet; this module is the branch-only registry + contract a surface can call.
 *
 * Reuse, not duplication (see migration 0050 header and verification/app-registry/
 * REPORT.md):
 *   - lives in the existing `race-team-findings` D1 next to the records it
 *     references; no new D1 database or binding;
 *   - `templateId`/`templateVersion` reference an existing `appbuilder_templates`
 *     row (41-template catalog, migration 0022); the catalog is never seeded or
 *     copied here;
 *   - `runbookRef`/`payloadRef` reference existing `runbooks` / `project_payload`
 *     rows by key; there is NO `node_contract_json` column and no second lap/gate
 *     store — gate semantics and claim truth stay in their existing records;
 *   - `settings` maps to the opaque `settings_json` object (the evolving NULL app
 *     settings contract is not frozen yet, per O2); no second settings system.
 *
 * Runtime discriminator:
 *   surface-worker     -> url required; absolute https:// URL or root-relative /path
 *                         (O1 path-routed surface Worker).
 *   cloudflare-gadget  -> url optional; Cloudflare OS gadget runtime integrates
 *                         later (O2); no gadget is created or called here.
 *   external           -> url required; absolute https:// URL only.
 *   gated-node         -> runbookRef required (existing ACTIVE runbook); optional
 *                         payloadRef; no node contract is stored in the registry.
 *
 * Auth (existing findings Worker conventions; no new auth system):
 *   - MCP reads (`app_registry_list`, `app_registry_get`) are READ tools: the
 *     existing bearer gate (legacy FINDINGS_TOKEN, or OAuth `mcp:read` on /mcp).
 *   - MCP writes (`app_registry_register`, `app_registry_update`) are WRITE tools
 *     and Host-only: legacy `FINDINGS_TOKEN` + valid `x-host-token` is required
 *     (`hostAuthorized` from `hostTokenOk` in index.mjs). OAuth `mcp:read` cannot
 *     list/call them; OAuth `mcp:write` can list them but OAuth tokens never get
 *     `hostAuthorized`, so the handler refuses `host_only` before validation, D1
 *     or any write.
 *   - HTTP reads (`GET /api/apps`, `GET /api/apps/:idOrSlug`) sit behind the
 *     existing `/api/*` findings bearer gate; HTTP writes (`POST /api/apps`,
 *     `PATCH /api/apps/:idOrSlug`) additionally require `x-host-token` (403
 *     `host_token_required`), matching pm/profile/approval-routing routes.
 *   - No browser D1 write path, no admin token in a client, no separate approval
 *     table: Host-only is the owner-approved write route. A future approval-routing
 *     gate can wrap a surface without changing this registry.
 *
 * Honest ACL limit: the findings Worker has no end-user identity. `visibility` is
 * validated, stored and filterable, but per-user filtering is not enforced here;
 * the future surface / `aios-api` Access layer owns that enforcement. Reads are
 * gated at the existing service/agent bearer boundary only.
 *
 * Hardening (task-28; review findings RA-1..RA-7, migration 0050 unchanged; task-30
 * F-1..F-6 follow-up; task-32 F-1b/F-3b follow-up):
 *   - URL targets reject dot segments, `//` and encoded dot/slash/backslash forms
 *     (raw path checks for absolute https URLs; encoded forms whole-target for
 *     root-relative paths); valid literal percent forms (`%25`/`%2525`) are accepted
 *     and only a first-pass invalid `%` escape is malformed; chains still changing
 *     after 8 decode layers fail closed unless one more decode throws on a bare `%`
 *     from `%25` (F-1b); raw `//`/`.`/`..` in a query/fragment are not path content (F-4);
 *   - icon is a safe key, emoji/Unicode-symbol glyph run (emoji, So, non-ASCII
 *     Sm/Sc; Emoji_Component `#`/`*` and digits are keycap bases and accepted —
 *     F-3b), or an https URL / hardened root-relative path (scheme-like
 *     `javascript:`/`data:` values refused); name and description are control-free
 *     (C0/C1/DEL and U+2028/U+2029 line separators); projectId accepts existing
 *     `proj-*` and legacy `P-<n>` project rows; `x-actor` is bounded; REST write
 *     bodies are capped at 128 KiB before JSON parse; settings keys use an expanded
 *     name-based guard (not a DLP scanner; secrets must never be stored regardless
 *     of key name).
 *
 * Routes (JSON, camelCase in/out; UTC ISO timestamps):
 *   GET   /api/apps?status=&visibility=&runtime=&projectId=&q=&limit=&offset=   list
 *   GET   /api/apps/:idOrSlug                                                  one app
 *   POST  /api/apps                                                            register (Host-only)
 *   PATCH /api/apps/:idOrSlug  { expectedRevision, ...fields }                 update (Host-only, CAS)
 *
 * MCP tools: app_registry_list, app_registry_get (read);
 *            app_registry_register, app_registry_update (write, Host-only).
 *
 * Error envelope: `{ ok: false, error: '<code>', errors: ['...'] }` with HTTP
 * status; codes: validation_failed (400), host_only (403 MCP), host_token_required
 * (403 HTTP), not_found (404), slug_conflict (409), cas_conflict (409),
 * method_not_allowed (405), internal_error (500).
 */
import { d1Adapter } from './board-api.mjs'

export const APP_RUNTIMES = Object.freeze(['surface-worker', 'cloudflare-gadget', 'external', 'gated-node'])
export const APP_STATUSES = Object.freeze(['draft', 'active', 'paused', 'archived'])
export const APP_VISIBILITIES = Object.freeze(['private', 'project', 'authenticated', 'public'])
export const APP_LIFECYCLE_STATES = Object.freeze([
  'draft', 'filled', 'validated', 'ready', 'executing', 'returned', 'accepted',
])
export const APP_REGISTRY_MAX_LIMIT = 200
export const APP_REGISTRY_DEFAULT_LIMIT = 50

const MAX_SETTINGS_BYTES = 64 * 1024
const MAX_SETTINGS_DEPTH = 10
// Raw REST write-body cap enforced before JSON parse (settings <=64 KiB is semantic, after parse).
const MAX_BODY_BYTES = 128 * 1024
const MAX_EVIDENCE_REFS = 32
const MAX_EVIDENCE_REF_LENGTH = 512
const MAX_NAME = 200
const MAX_DESCRIPTION = 2000
const MAX_OWNER = 128
const MAX_URL = 2048
const MAX_ICON = 512
const MAX_OFFSET = 1_000_000

const ID_RE = /^app_[A-Za-z0-9-]{8,64}$/
// 2-64 chars, lowercase letters/digits/hyphens, starting and ending alphanumeric.
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$/
// projectId references an existing row in `project`: PM `proj-<slug>` or legacy `P-<n>`
// (live race-team-findings D1 has 1 proj-* and 25 P-* rows, some archived). Existence is
// checked against `project` in the same D1; the registry never creates projects.
const PROJECT_PROJ_RE = /^proj-[a-z0-9][a-z0-9-]{0,62}$/
const PROJECT_LEGACY_RE = /^P-[0-9]{1,9}$/
const isProjectId = (value) => typeof value === 'string' && (PROJECT_PROJ_RE.test(value) || PROJECT_LEGACY_RE.test(value))
// Icon key (safe ASCII token) / emoji-Unicode-symbol glyph run; URLs and root-relative
// paths are validated by isValidAppUrl. Scheme-like values (`javascript:`, `data:`,
// `mailto:`) are refused. Glyph run = emoji (`Extended_Pictographic`/`Emoji_Component`),
// `So` symbols (★ ☕ ✓ ♥ © ®), non-ASCII `Sm`/`Sc` math/currency symbols (→ ≤ ± ∞ € £ ¥),
// ZWJ/VS16. `Emoji_Component` includes digits and `#`/`*` (keycap bases), so those are
// accepted glyphs (F-3b); ASCII letters, other ASCII punctuation (`§`/`!`/`?` are Po),
// whitespace and `:` are not glyphs.
const ICON_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/
const ICON_GLYPH_RE = /^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|\p{So}|(?:(?![\x00-\x7f])(?:\p{Sm}|\p{Sc}))|[\u200d\ufe0f]){1,8}$/u

// x-actor (REST writes): bounded printable label, e.g. owner / session id / rt/owner.
const ACTOR_RE = /^[A-Za-z0-9][A-Za-z0-9@._:/-]{0,63}$/
const TEMPLATE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,79}$/
const TEMPLATE_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,127}$/
const RUNBOOK_REF_RE = /^(rb\/[a-z0-9][a-z0-9-]{0,63})(?:@([A-Za-z0-9][A-Za-z0-9._-]{0,63}))?$/
const PAYLOAD_REF_RE = /^ply_[A-Za-z0-9][A-Za-z0-9-]{2,79}$/
// Reference tokens: no whitespace or control characters (e.g. planning-artifact:<id>,
// evidence:<id>, gate_result:<id>, container_invocation:<callId>, BI refs, https URLs).
const EVIDENCE_REF_RE = /^[^\s\u0000-\u001f\u007f]{1,512}$/

const CREATE_KEYS = new Set([
  'slug', 'name', 'description', 'icon', 'projectId', 'owner',
  'templateId', 'templateVersion', 'settings', 'runtime', 'url', 'canvas',
  'status', 'visibility', 'lifecycleState', 'runbookRef', 'payloadRef', 'evidenceRefs',
])
const PATCH_KEYS = Object.freeze([
  'name', 'description', 'icon', 'projectId', 'owner',
  'templateId', 'templateVersion', 'settings', 'runtime', 'url', 'canvas',
  'status', 'visibility', 'lifecycleState', 'runbookRef', 'payloadRef', 'evidenceRefs',
])
const UPDATE_KEYS = new Set(['id', 'slug', 'expectedRevision', ...PATCH_KEYS])
const LIST_KEYS = new Set(['status', 'visibility', 'runtime', 'projectId', 'q', 'limit', 'offset'])
const NULLABLE_PATCH_KEYS = new Set(['icon', 'projectId', 'templateId', 'templateVersion', 'url', 'runbookRef', 'payloadRef'])

// Credential-looking settings keys are refused by a **name-based heuristic** (not a
// DLP/secret scan; secrets must never be stored in the registry regardless of key name).
// After lowercasing and stripping `_`/`-`, a key is rejected when it is an exact
// credential name, ends with a credential suffix (`...Token`, `...Secret`, `...ApiKey`,
// `...Password`, `...PrivateKey`, `...KeyPem`, ...), or contains a credential stem +
// a sensitive qualifier (`tokenValue`, `privateKeyPem`, `authorizationHeader`,
// `passwordFile`, `secretValue`, `clientSecretValue`, `apiKeyValue`, `credentialRef`,
// `authHeader`, `sessionCookieValue`, `bearerValue`, ...). Numeric bounds such as
// `maxTokens`/`minToken`/`tokenBudget`/`tokenCount` and config names such as `apiKeyId`,
// `passwordHint`, `authMode`, `oauthClientId` are intentionally allowed.
const SECRET_KEY_EXACT = new Set(['authorization', 'bearer', 'cookie', 'cookies', 'credential', 'credentials', 'passwd', 'password', 'pem', 'secret', 'secrets', 'token'])
const SECRET_KEY_SUFFIXES = ['token', 'secret', 'secrets', 'secretkey', 'password', 'passwd', 'passphrase', 'passcode', 'apikey', 'apikeys', 'privatekey', 'accesskey', 'signingkey', 'encryptionkey', 'keypem', 'credential', 'credentials', 'authorization', 'bearer', 'cookie']
const SECRET_STEMS = ['authorization', 'bearer', 'credential', 'cookie', 'secret', 'password', 'passwd', 'passphrase', 'passcode', 'privatekey', 'apikey', 'accesskey', 'signingkey', 'encryptionkey', 'token', 'auth']
const SECRET_QUALIFIERS = ['value', 'val', 'pem', 'header', 'file', 'path', 'ref', 'string', 'raw', 'blob', 'content', 'secret', 'password', 'token', 'key', 'cookie', 'bearer', 'authorization', 'credential', 'hash', 'digest', 'jwt']
// Token-count bounds (maxToken/maxTokens/minToken/maxOutputTokens/maxTokenBudget, ...) are not credentials.
const TOKEN_BOUND_RE = /^(?:max|min)(?:input|output|prompt|completion)?tokens?(?:count|limit|budget)?$/
const FORBIDDEN_SETTINGS_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)

const okBody = (extra = {}) => ({ ok: true, ...extra })
const errorBody = (error, errors, extra = {}) => ({
  ok: false,
  error,
  errors: Array.isArray(errors) ? errors : [String(errors)],
  ...extra,
})
const validationFailure = (errors) => ({ status: 400, body: errorBody('validation_failed', errors) })
const notFound = (message = 'app not found') => ({ status: 404, body: errorBody('not_found', [message]) })

function nowIso() {
  return new Date().toISOString()
}

function newAppId() {
  return `app_${crypto.randomUUID()}`
}

function parseJson(text, fallback) {
  try { return JSON.parse(text) } catch { return fallback }
}

function trimIfString(value) {
  return typeof value === 'string' ? value.trim() : value
}

function nullableString(value) {
  if (value === undefined || value === null) return null
  return trimIfString(value)
}

function isControlFree(value) {
  // C0 + DEL + C1 controls (incl. NEL U+0085) and the Unicode line/paragraph separators
  // U+2028/U+2029 (F-2) — rejecting the separators makes the "single line" claim accurate.
  return !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value)
}

// ---------------------------------------------------------------------------
// URL / icon validation (hardened: RA-1 / RA-3)
// ---------------------------------------------------------------------------

const CONTROL_OR_BACKSLASH_RE = /[\u0000-\u001f\u007f\\]/
const ENCODED_PATH_ESCAPE_RE = /%(?:2e|2f|5c)/i
const ENCODED_DOTDOT_RE = /%2e%2e/i
const ENCODED_BACKSLASH_RE = /%5c/i
const MAX_DECODE_PASSES = 8

/**
 * Decode percent-escapes repeatedly (up to MAX_DECODE_PASSES) for inspection only.
 * Returns every intermediate decoded form + the final form. Only a failure in the
 * FIRST pass means the input has malformed percent-encoding (`null`): a later pass
 * can fail legitimately because `%25` decodes to a bare `%`, which is not decodable
 * again (F-1). Such chains stop at the last valid stage, so valid literal-percent
 * forms (`%25`, `%2525`, ...) are accepted. Forms that become dangerous (dot/slash/
 * backslash escapes, `..`, NUL/control characters) at any inspected stage are still
 * rejected by the callers' checks.
 *
 * Fail closed (F-1b): if the value is still changing after MAX_DECODE_PASSES, attempt
 * one more decode. A throw means the chain ends in a bare `%` from a legitimate `%25`
 * (terminal, accepted); a successful change means the chain is nested deeper than 8
 * layers, so return null (reject) rather than accept a still-encoded deep form.
 */
function decodeStages(value) {
  const stages = []
  let current = value
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass += 1) {
    let next
    try {
      next = decodeURIComponent(current)
    } catch {
      // First-pass failure = malformed input. Later-pass failure is terminal (e.g. `%25` -> `%`).
      return pass === 0 ? null : { stages, final: current }
    }
    if (next === current) return { stages, final: current }
    stages.push(next)
    current = next
  }
  // Still changing after MAX_DECODE_PASSES: fail closed unless one more decode stops on a
  // bare `%` from a legitimate `%25` chain (F-1b); deeper still-encoded chains are rejected.
  let beyond
  try {
    beyond = decodeURIComponent(current)
  } catch {
    return { stages, final: current }
  }
  return beyond === current ? { stages, final: current } : null
}

/**
 * Strict check for a raw path (absolute-URL path or root-relative target). `raw` is
 * the un-normalized string so `new URL` dot-segment normalization cannot hide `..`.
 * Rejects: `//` (leading, embedded or trailing), `.`/`..` segments (raw or decoded),
 * percent-encoded dot/slash/backslash (`%2e`, `%2f`, `%5c`, incl. multi-encoded
 * intermediates), control characters and backslashes. Benign escapes (e.g. `%20`,
 * UTF-8, encoded literal percent `%25`/`%2525`) remain allowed; only a first-pass
 * invalid `%` escape is treated as malformed (F-1). Chains still changing after 8
 * decode layers are rejected fail-closed unless they end on a bare `%` from `%25` (F-1b).
 */
function isSafePath(raw, { allowEmpty = true } = {}) {
  if (typeof raw !== 'string') return false
  if (raw === '') return allowEmpty
  if (!raw.startsWith('/')) return false
  const forms = [raw]
  const decoded = decodeStages(raw)
  if (decoded === null) return false
  forms.push(...decoded.stages, decoded.final)
  for (const form of forms) {
    if (ENCODED_PATH_ESCAPE_RE.test(form)) return false
    if (CONTROL_OR_BACKSLASH_RE.test(form)) return false
    if (form.startsWith('//') || form.includes('//')) return false
    if (form.split('/').some((segment) => segment === '.' || segment === '..')) return false
  }
  return true
}

/** Raw (un-normalized) path of an absolute URL string, `''` when absent, or null for no authority. */
function rawPathOfAbsoluteUrl(raw) {
  const schemeIndex = raw.indexOf('://')
  if (schemeIndex < 0) return null
  let authorityEnd = raw.length
  for (let index = schemeIndex + 3; index < raw.length; index += 1) {
    const char = raw[index]
    if (char === '/' || char === '?' || char === '#') { authorityEnd = index; break }
  }
  const rest = raw.slice(authorityEnd)
  const queryIndex = rest.search(/[?#]/)
  return queryIndex === -1 ? rest : rest.slice(0, queryIndex)
}

/**
 * Valid app URL.
 *
 * Absolute `https://` URL: no credentials, whitespace, control characters or
 * backslashes; the raw path (before URL normalization) must pass isSafePath, so
 * `/a/../b`, `/..`, `/%2e%2e/x`, `/a/%2f/b`, `/a//b` and multi-encoded dot/slash
 * forms are refused. Encoded dot-dot (`%2e%2e`), `%5c`, encoded control characters
 * and malformed percent-encoding (a first-pass invalid `%` escape) are refused
 * anywhere; other query escapes (e.g. `?next=https%3A%2F%2Fexample.test%2Fhome`)
 * are allowed because traversal rules are path-scoped. Raw `//` or `.`/`..` and
 * literal URLs in the query/fragment are not path content and are allowed (F-4).
 * A literal percent encoded as `%25` (or `%2525`, ...) is valid and accepted; a
 * bare `%` that appears only after decoding `%25` is not treated as malformed (F-1).
 * Nested encoding deeper than 8 decode layers fails closed (F-1b); repeated `%25`
 * chains and shallow `%25`/`%2525` remain accepted.
 *
 * Root-relative `/path` (only when allowPath): the raw path must be a strict
 * single-slash path with no `//` and no `.`/`..` segments. Encoded dot/slash/
 * backslash (`%2e`, `%2f`, `%5c`), encoded control characters/backslashes and
 * malformed percent-encoding are refused anywhere in the target, including query
 * and fragment (stricter than absolute https). Raw `//`, `.`/`..` and literal URLs
 * in the query/fragment are not path content and are not rejected (F-4; consumers
 * must not treat the query as a path). Encoded literal percent (`%25`/`%2525`) is
 * accepted (F-1); nested chains deeper than 8 decode layers fail closed (F-1b).
 */
export function isValidAppUrl(value, { allowPath = true } = {}) {
  if (typeof value !== 'string') return false
  if (value.length === 0 || value.length > MAX_URL) return false
  if (value !== value.trim()) return false
  if (/[\s\u0000-\u001f\u007f\\]/.test(value)) return false
  if (value.startsWith('/')) {
    if (!allowPath) return false
    if (value.startsWith('//')) return false
    const pathPart = value.split(/[?#]/, 1)[0]
    if (!isSafePath(pathPart, { allowEmpty: false })) return false
    if (ENCODED_PATH_ESCAPE_RE.test(value)) return false
    const whole = decodeStages(value)
    if (whole === null) return false
    for (const form of [value, ...whole.stages, whole.final]) {
      if (ENCODED_PATH_ESCAPE_RE.test(form)) return false
      if (CONTROL_OR_BACKSLASH_RE.test(form)) return false
    }
    try {
      const parsed = new URL(value, 'https://aios.invalid')
      return parsed.origin === 'https://aios.invalid' && parsed.pathname.startsWith('/')
    } catch {
      return false
    }
  }
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:') return false
  if (parsed.username || parsed.password) return false
  if (!parsed.hostname) return false
  const rawPath = rawPathOfAbsoluteUrl(value)
  if (rawPath === null || !isSafePath(rawPath)) return false
  const whole = decodeStages(value)
  if (whole === null) return false
  for (const form of [value, ...whole.stages, whole.final]) {
    if (ENCODED_DOTDOT_RE.test(form)) return false
    if (ENCODED_BACKSLASH_RE.test(form)) return false
    // Encoded control characters / backslashes (e.g. %00, %0a, %5c) are refused anywhere.
    if (CONTROL_OR_BACKSLASH_RE.test(form)) return false
  }
  return true
}

/**
 * Icon (RA-3 / task-30 F-3): a safe key (`[A-Za-z0-9][A-Za-z0-9._+-]{0,63}`), a short
 * emoji/Unicode-symbol glyph run (1-8 code points: emoji/flags/keycap/ZWJ, `So`
 * symbols like ★ ☕ ✓ ♥ © ®, and non-ASCII `Sm`/`Sc` math/currency symbols like
 * → ≤ ± ∞ € £ ¥), an `https://` URL, or a hardened root-relative `/path`.
 * Scheme-like strings (`javascript:`, `data:`, `mailto:`, `lucide:rocket`, ...),
 * protocol-relative `//...`, whitespace, control characters, ASCII letters, `Po`
 * punctuation (incl. `§`, `!`, `?`), ASCII `+ < = > | ~ $` and keys containing `:`
 * are refused. Emoji_Component includes `#`/`*` and digits 0-9 (keycap bases), so
 * `#`/`*`/`#*`/`1#`/`#→` are accepted literal glyphs (F-3b). The registry stores an
 * icon key as literal text and never treats it as a URL.
 */
function isValidIcon(value) {
  if (typeof value !== 'string') return false
  if (value !== value.trim()) return false
  if (value.length === 0 || value.length > MAX_ICON) return false
  if (/[\s\u0000-\u001f\u007f\\]/.test(value)) return false
  if (value.includes('://')) return value.startsWith('https://') && isValidAppUrl(value, { allowPath: false })
  if (value.startsWith('/')) return isValidAppUrl(value, { allowPath: true })
  if (value.includes(':')) return false
  return ICON_KEY_RE.test(value) || ICON_GLYPH_RE.test(value)
}

// ---------------------------------------------------------------------------
// settings_json validation (opaque object, bounded, no credential keys)
// ---------------------------------------------------------------------------

function settingsKeyLooksSecret(key) {
  const normalized = key.toLowerCase().replace(/[_-]/g, '')
  // Token-count bounds and similar numeric settings are not credentials.
  if (TOKEN_BOUND_RE.test(normalized)) return false
  if (SECRET_KEY_EXACT.has(normalized)) return true
  if (SECRET_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) return true
  // A credential stem (token/secret/password/apiKey/privateKey/credential/cookie/auth/...)
  // combined with a sensitive qualifier (value/pem/header/file/path/ref/hash/...) is
  // treated as credential-looking wherever the qualifier appears.
  for (const stem of SECRET_STEMS) {
    const index = normalized.indexOf(stem)
    if (index === -1) continue
    const rest = normalized.slice(0, index) + normalized.slice(index + stem.length)
    if (SECRET_QUALIFIERS.some((qualifier) => rest.includes(qualifier))) return true
  }
  return false
}

function walkSettings(value, path, depth, errors) {
  if (errors.length > 25) return
  if (depth > MAX_SETTINGS_DEPTH) {
    errors.push(`settings${path} is nested too deeply (max depth ${MAX_SETTINGS_DEPTH})`)
    return
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      walkSettings(value[index], `${path}[${index}]`, depth + 1, errors)
    }
    return
  }
  if (isObj(value)) {
    for (const [key, child] of Object.entries(value)) {
      const childPath = `${path}.${key}`
      if (FORBIDDEN_SETTINGS_KEYS.has(key)) {
        errors.push(`settings${childPath} uses a forbidden key`)
        continue
      }
      if (settingsKeyLooksSecret(key)) {
        errors.push(`settings${childPath} looks like a credential key; secrets must never be stored in the app registry`)
        continue
      }
      walkSettings(child, childPath, depth + 1, errors)
    }
    return
  }
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
    errors.push(`settings${path || ''} contains a non-JSON value`)
    return
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    errors.push(`settings${path || ''} must contain finite numbers`)
  }
}

/** Validate the opaque settings object: JSON object, bounded bytes/depth, no secret keys. */
export function validateSettings(settings) {
  if (!isObj(settings)) return ['settings must be a JSON object (use {} for no settings)']
  const errors = []
  let serialized
  try {
    serialized = JSON.stringify(settings)
  } catch {
    return ['settings must be JSON-serializable']
  }
  if (new TextEncoder().encode(serialized).length > MAX_SETTINGS_BYTES) {
    errors.push(`settings must be at most ${MAX_SETTINGS_BYTES} bytes of JSON`)
  }
  walkSettings(settings, '', 0, errors)
  return errors
}

// ---------------------------------------------------------------------------
// Record validation (pure; references are checked separately against D1)
// ---------------------------------------------------------------------------

function parseRunbookRef(ref) {
  const match = RUNBOOK_REF_RE.exec(ref)
  if (!match) return null
  return { id: match[1], version: match[2] ?? null }
}

/**
 * Validate a full normalized record (camelCase fields). Pure: no D1 access.
 * `record` carries: slug, name, description, icon, projectId, owner, templateId,
 * templateVersion, settings, runtime, url, canvas, status, visibility,
 * lifecycleState, runbookRef, payloadRef, evidenceRefs.
 */
export function validateAppRecord(record, { creating = false } = {}) {
  const errors = []
  const isAbsent = (value) => value === undefined || value === null

  // slug
  if (isAbsent(record.slug)) errors.push('slug is required')
  else if (typeof record.slug !== 'string' || !SLUG_RE.test(record.slug)) {
    errors.push('slug must be 2-64 lowercase characters: letters, digits or hyphens, starting and ending with a letter or digit')
  }
  // name (printable single line: C0/C1/DEL controls and U+2028/U+2029 separators are refused)
  if (isAbsent(record.name)) errors.push('name is required')
  else if (typeof record.name !== 'string' || record.name.length < 1 || record.name.length > MAX_NAME || !isControlFree(record.name)) {
    errors.push(`name must be a non-empty printable string of at most ${MAX_NAME} characters (no control characters or line separators)`)
  }
  // description (printable single line: C0/C1/DEL controls and U+2028/U+2029 separators are refused)
  if (typeof record.description !== 'string' || record.description.length > MAX_DESCRIPTION || !isControlFree(record.description)) {
    errors.push(`description must be a printable string of at most ${MAX_DESCRIPTION} characters (no control characters or line separators)`)
  }
  // icon (safe key/emoji glyph run, https URL or hardened root-relative path; scheme-like values refused)
  if (!isAbsent(record.icon) && !isValidIcon(record.icon)) {
    errors.push('icon must be a safe icon key (letters/digits/._+-, max 64), an emoji/Unicode-symbol glyph run (emoji, So, non-ASCII Sm/Sc symbols; Emoji_Component digits/#/* are keycap bases), an https:// URL, or a hardened root-relative /path; scheme-like values (javascript:, data:, mailto:, ...), //..., whitespace and control characters are refused')
  }
  // projectId (existing project row: PM proj-<slug> or legacy P-<n>; existence is checked in D1)
  if (!isAbsent(record.projectId) && !isProjectId(record.projectId)) {
    errors.push('projectId must be an existing project id: proj-<slug> (PM) or P-<n> (legacy); the registry links an existing project and does not create projects')
  }
  // owner
  if (typeof record.owner !== 'string' || record.owner.length < 1 || record.owner.length > MAX_OWNER || !isControlFree(record.owner)) {
    errors.push(`owner must be a non-empty printable string of at most ${MAX_OWNER} characters`)
  }
  // template pin: existing appbuilder catalog reference (both fields or neither)
  const hasTemplateId = !isAbsent(record.templateId)
  const hasTemplateVersion = !isAbsent(record.templateVersion)
  if (hasTemplateId !== hasTemplateVersion) {
    errors.push('templateId and templateVersion must be provided together (or both null); the version pin is recorded with the template')
  }
  if (hasTemplateId && (typeof record.templateId !== 'string' || !TEMPLATE_ID_RE.test(record.templateId))) {
    errors.push('templateId must be an existing appbuilder_templates id (the existing 41-template catalog; no template is created here)')
  }
  if (hasTemplateVersion && (typeof record.templateVersion !== 'string' || !TEMPLATE_VERSION_RE.test(record.templateVersion))) {
    errors.push('templateVersion must be a short version/snapshot pin (e.g. package version or catalog source_commit)')
  }
  // settings
  errors.push(...validateSettings(record.settings))
  // runtime
  if (isAbsent(record.runtime)) errors.push('runtime is required')
  else if (!APP_RUNTIMES.includes(record.runtime)) {
    errors.push(`runtime must be one of ${APP_RUNTIMES.join('|')}`)
  }
  // url (generic format first, then runtime rules)
  const hasUrl = !isAbsent(record.url)
  const urlFormatOk = hasUrl && isValidAppUrl(record.url, { allowPath: true })
  if (hasUrl && !urlFormatOk) {
    errors.push('url must be an https:// URL without dot segments, "//" or encoded dot/slash/backslash forms in its path, or a strict root-relative /path (single leading "/", no "//" and no "."/".." segments in the path; encoded dot/slash/backslash/control forms refused anywhere in a root-relative target)')
  }
  if (record.runtime === 'external') {
    if (!hasUrl) errors.push('url is required for runtime external (absolute https:// URL)')
    else if (urlFormatOk && !isValidAppUrl(record.url, { allowPath: false })) {
      errors.push('url for runtime external must be an absolute https:// URL (path-only URLs are only for surface-worker)')
    }
  }
  if (record.runtime === 'surface-worker' && !hasUrl) {
    errors.push('url is required for runtime surface-worker (https:// URL or root-relative /path)')
  }
  // canvas
  if (typeof record.canvas !== 'boolean') errors.push('canvas must be a boolean (true = show in the Apps canvas)')
  // status
  if (!APP_STATUSES.includes(record.status)) {
    errors.push(`status must be one of ${APP_STATUSES.join('|')}`)
  } else if (creating && !['draft', 'active'].includes(record.status)) {
    errors.push('status must be draft or active on register; use update for paused/archived')
  }
  // visibility / lifecycle
  if (!APP_VISIBILITIES.includes(record.visibility)) {
    errors.push(`visibility must be one of ${APP_VISIBILITIES.join('|')}`)
  }
  if (!APP_LIFECYCLE_STATES.includes(record.lifecycleState)) {
    errors.push(`lifecycleState must be one of ${APP_LIFECYCLE_STATES.join('|')}`)
  }
  // runbookRef / payloadRef: references to existing records (never copies)
  if (!isAbsent(record.runbookRef) && (typeof record.runbookRef !== 'string' || !RUNBOOK_REF_RE.test(record.runbookRef))) {
    errors.push('runbookRef must look like rb/<runbook-id> or rb/<runbook-id>@<version> (a reference to an existing runbook, not a node contract)')
  }
  if (!isAbsent(record.payloadRef) && (typeof record.payloadRef !== 'string' || !PAYLOAD_REF_RE.test(record.payloadRef))) {
    errors.push('payloadRef must be an existing project_payload id (ply_...); the registry stores no laps')
  }
  // evidenceRefs
  if (!Array.isArray(record.evidenceRefs)) {
    errors.push('evidenceRefs must be an array of reference strings (use [] for none)')
  } else {
    if (record.evidenceRefs.length > MAX_EVIDENCE_REFS) {
      errors.push(`evidenceRefs must contain at most ${MAX_EVIDENCE_REFS} references`)
    }
    const seen = new Set()
    for (const ref of record.evidenceRefs) {
      if (typeof ref !== 'string' || !EVIDENCE_REF_RE.test(ref) || ref.length > MAX_EVIDENCE_REF_LENGTH) {
        errors.push('evidenceRefs entries must be non-empty reference strings without whitespace (max 512 characters), e.g. planning-artifact:<id> or evidence:<id>')
        break
      }
      if (seen.has(ref)) {
        errors.push('evidenceRefs must not contain duplicates')
        break
      }
      seen.add(ref)
    }
  }
  // gated-node requires an existing runbook reference (no node contract in this table)
  if (record.runtime === 'gated-node' && isAbsent(record.runbookRef)) {
    errors.push('runtime gated-node requires runbookRef: the registry stores no node contract; reference an existing active runbook')
  }
  return errors
}

async function validateReferences(db, record) {
  const errors = []
  if (record.projectId) {
    const row = await db.first('SELECT id FROM project WHERE id = ?', [record.projectId])
    if (!row) errors.push(`projectId "${record.projectId}" does not exist in project; the app registry does not create projects`)
  }
  if (record.templateId) {
    const row = await db.first('SELECT id FROM appbuilder_templates WHERE id = ?', [record.templateId])
    if (!row) errors.push(`templateId "${record.templateId}" is not in the existing appbuilder catalog (appbuilder_templates); the registry does not create templates`)
  }
  if (record.runbookRef) {
    const parsed = parseRunbookRef(record.runbookRef)
    if (parsed) {
      const row = await db.first('SELECT id, version, status FROM runbooks WHERE id = ?', [parsed.id])
      if (!row) {
        errors.push(`runbookRef "${record.runbookRef}" does not exist in runbooks; the registry references existing runbooks and creates none`)
      } else if (parsed.version && row.version !== parsed.version) {
        errors.push(`runbookRef "${record.runbookRef}" pins version "${parsed.version}" but runbooks has version "${row.version}" for ${parsed.id}`)
      } else if (record.runtime === 'gated-node' && row.status !== 'active') {
        errors.push(`runtime gated-node requires an active runbook; runbookRef "${record.runbookRef}" is "${row.status}"`)
      }
    }
  }
  if (record.payloadRef) {
    const row = await db.first('SELECT id, status FROM project_payload WHERE id = ?', [record.payloadRef])
    if (!row) {
      errors.push(`payloadRef "${record.payloadRef}" does not exist in project_payload (the Lap 0 record); the registry stores no laps`)
    } else if (record.runtime === 'gated-node' && row.status === 'superseded') {
      errors.push(`runtime gated-node requires a live (non-superseded) project_payload; payloadRef "${record.payloadRef}" is superseded`)
    }
  }
  return errors
}

// ---------------------------------------------------------------------------
// Row mapping + list/get/register/update
// ---------------------------------------------------------------------------

/** Map an `app_registry` row to the API shape (camelCase; settings/evidenceRefs parsed). */
export function rowToApp(row) {
  if (!row) return null
  const settings = parseJson(row.settings_json || '{}', {})
  const evidenceRefs = parseJson(row.evidence_refs_json || '[]', [])
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description ?? '',
    icon: row.icon ?? null,
    projectId: row.project_id ?? null,
    owner: row.owner,
    templateId: row.template_id ?? null,
    templateVersion: row.template_version ?? null,
    settings: isObj(settings) ? settings : {},
    runtime: row.runtime,
    url: row.url ?? null,
    canvas: Boolean(row.canvas),
    status: row.status,
    visibility: row.visibility,
    lifecycleState: row.lifecycle_state,
    runbookRef: row.runbook_ref ?? null,
    payloadRef: row.payload_ref ?? null,
    evidenceRefs: Array.isArray(evidenceRefs) ? evidenceRefs : [],
    revision: Number(row.revision),
    createdBy: row.created_by ?? null,
    updatedBy: row.updated_by ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function normalizeCreateRecord(args) {
  return {
    slug: nullableString(args.slug),
    name: nullableString(args.name),
    description: args.description === undefined ? '' : trimIfString(args.description),
    icon: nullableString(args.icon),
    projectId: nullableString(args.projectId),
    owner: args.owner === undefined ? 'owner' : trimIfString(args.owner),
    templateId: nullableString(args.templateId),
    templateVersion: nullableString(args.templateVersion),
    settings: args.settings === undefined ? {} : args.settings,
    runtime: args.runtime === undefined ? null : args.runtime,
    url: nullableString(args.url),
    canvas: args.canvas === undefined ? true : args.canvas,
    status: args.status === undefined ? 'draft' : args.status,
    visibility: args.visibility === undefined ? 'private' : args.visibility,
    lifecycleState: args.lifecycleState === undefined ? 'draft' : args.lifecycleState,
    runbookRef: nullableString(args.runbookRef),
    payloadRef: nullableString(args.payloadRef),
    evidenceRefs: args.evidenceRefs === undefined ? [] : args.evidenceRefs,
  }
}

function normalizePatchValue(key, value) {
  if (NULLABLE_PATCH_KEYS.has(key)) return nullableString(value)
  if (key === 'name' || key === 'description' || key === 'owner') return trimIfString(value)
  return value
}

async function performList(db, rawArgs) {
  if (!isObj(rawArgs)) return validationFailure(['arguments must be a JSON object'])
  const errors = []
  for (const key of Object.keys(rawArgs)) {
    if (!LIST_KEYS.has(key)) errors.push(`unknown argument: ${key}`)
  }
  const query = {
    status: null, visibility: null, runtime: null, projectId: null, q: null,
    limit: APP_REGISTRY_DEFAULT_LIMIT, offset: 0,
  }
  const absent = (value) => value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
  for (const [key, allowed] of [['status', APP_STATUSES], ['visibility', APP_VISIBILITIES], ['runtime', APP_RUNTIMES]]) {
    const value = rawArgs[key]
    if (absent(value)) continue
    if (typeof value !== 'string' || !allowed.includes(value)) errors.push(`${key} must be one of ${allowed.join('|')}`)
    else query[key] = value
  }
  if (!absent(rawArgs.projectId)) {
    if (typeof rawArgs.projectId !== 'string' || !isProjectId(rawArgs.projectId.trim())) {
      errors.push('projectId must be an existing project id format: proj-<slug> (PM) or P-<n> (legacy)')
    } else query.projectId = rawArgs.projectId.trim()
  }
  if (!absent(rawArgs.q)) {
    if (typeof rawArgs.q !== 'string') {
      errors.push('q must be a string')
    } else {
      const q = rawArgs.q.trim()
      if (q.length > 200) errors.push('q must be at most 200 characters')
      else if (/[\u0000-\u001f\u007f]/.test(q)) errors.push('q must not contain control characters')
      else if (q.length > 0) query.q = q
    }
  }
  if (!absent(rawArgs.limit)) {
    if (!Number.isInteger(rawArgs.limit) || rawArgs.limit < 1 || rawArgs.limit > APP_REGISTRY_MAX_LIMIT) {
      errors.push(`limit must be an integer between 1 and ${APP_REGISTRY_MAX_LIMIT}`)
    } else query.limit = rawArgs.limit
  }
  if (!absent(rawArgs.offset)) {
    if (!Number.isInteger(rawArgs.offset) || rawArgs.offset < 0 || rawArgs.offset > MAX_OFFSET) {
      errors.push(`offset must be an integer between 0 and ${MAX_OFFSET}`)
    } else query.offset = rawArgs.offset
  }
  if (errors.length) return validationFailure(errors)

  const where = []
  const params = []
  if (query.status) { where.push('status = ?'); params.push(query.status) }
  if (query.visibility) { where.push('visibility = ?'); params.push(query.visibility) }
  if (query.runtime) { where.push('runtime = ?'); params.push(query.runtime) }
  if (query.projectId) { where.push('project_id = ?'); params.push(query.projectId) }
  if (query.q) {
    // Literal substring search: escape LIKE wildcards (\\, %, _) so `q` cannot widen the match.
    const like = `%${query.q.replace(/[\\%_]/g, '\\$&')}%`
    where.push("(slug LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\')")
    params.push(like, like, like)
  }
  const rows = await db.all(
    `SELECT * FROM app_registry ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC, id ASC LIMIT ? OFFSET ?`,
    [...params, query.limit, query.offset],
  )
  return {
    status: 200,
    body: okBody({ apps: rows.map((row) => rowToApp(row)), count: rows.length, limit: query.limit, offset: query.offset }),
  }
}

async function performGet(db, rawArgs) {
  if (!isObj(rawArgs)) return validationFailure(['arguments must be a JSON object'])
  const errors = []
  for (const key of Object.keys(rawArgs)) {
    if (key !== 'id' && key !== 'slug') errors.push(`unknown argument: ${key}`)
  }
  const hasId = typeof rawArgs.id === 'string' && rawArgs.id.trim().length > 0
  const hasSlug = typeof rawArgs.slug === 'string' && rawArgs.slug.trim().length > 0
  if (rawArgs.id !== undefined && !hasId) errors.push('id must be a non-empty string')
  if (rawArgs.slug !== undefined && !hasSlug) errors.push('slug must be a non-empty string')
  if (hasId === hasSlug) errors.push('provide exactly one of id or slug')
  if (hasId && !ID_RE.test(rawArgs.id.trim())) errors.push('id must look like app_<id>')
  if (hasSlug && !SLUG_RE.test(rawArgs.slug.trim())) errors.push('slug is invalid (2-64 lowercase characters: letters, digits, hyphens)')
  if (errors.length) return validationFailure(errors)

  const row = hasId
    ? await db.first('SELECT * FROM app_registry WHERE id = ?', [rawArgs.id.trim()])
    : await db.first('SELECT * FROM app_registry WHERE slug = ?', [rawArgs.slug.trim()])
  if (!row) return notFound(hasId ? `app ${rawArgs.id.trim()} not found` : `app with slug "${rawArgs.slug.trim()}" not found`)
  return { status: 200, body: okBody({ app: rowToApp(row) }) }
}

async function performRegister(db, rawArgs, actor) {
  if (!isObj(rawArgs)) return validationFailure(['body must be a JSON object'])
  const errors = []
  for (const key of Object.keys(rawArgs)) {
    if (!CREATE_KEYS.has(key)) errors.push(`unknown argument: ${key}`)
  }
  const record = normalizeCreateRecord(rawArgs)
  errors.push(...validateAppRecord(record, { creating: true }))
  if (errors.length) return validationFailure(errors)
  const referenceErrors = await validateReferences(db, record)
  if (referenceErrors.length) return validationFailure(referenceErrors)

  const id = newAppId()
  const at = nowIso()
  const row = {
    ...record, id, revision: 1, createdBy: actor, updatedBy: actor, createdAt: at, updatedAt: at,
  }
  try {
    await db.run(
      `INSERT INTO app_registry
        (id, slug, name, description, icon, project_id, owner, template_id, template_version,
         settings_json, runtime, url, canvas, status, visibility, lifecycle_state,
         runbook_ref, payload_ref, evidence_refs_json, revision, created_by, updated_by, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        row.id, row.slug, row.name, row.description, row.icon, row.projectId, row.owner,
        row.templateId, row.templateVersion, JSON.stringify(row.settings), row.runtime, row.url,
        row.canvas ? 1 : 0, row.status, row.visibility, row.lifecycleState,
        row.runbookRef, row.payloadRef, JSON.stringify(row.evidenceRefs), row.revision,
        row.createdBy, row.updatedBy, row.createdAt, row.updatedAt,
      ],
    )
  } catch (error) {
    const message = String(error?.message ?? '')
    if (/UNIQUE constraint failed: app_registry\.slug/i.test(message)) {
      return { status: 409, body: errorBody('slug_conflict', [`slug "${record.slug}" is already registered; slugs are unique`]) }
    }
    throw error
  }
  const saved = await db.first('SELECT * FROM app_registry WHERE id = ?', [id])
  return { status: 201, body: okBody({ app: rowToApp(saved) }) }
}

async function performUpdate(db, rawArgs, actor) {
  if (!isObj(rawArgs)) return validationFailure(['body must be a JSON object'])
  const errors = []
  for (const key of Object.keys(rawArgs)) {
    if (!UPDATE_KEYS.has(key)) errors.push(`unknown argument: ${key}`)
  }
  const hasId = typeof rawArgs.id === 'string' && rawArgs.id.trim().length > 0
  const hasSlug = typeof rawArgs.slug === 'string' && rawArgs.slug.trim().length > 0
  if (rawArgs.id !== undefined && !hasId) errors.push('id must be a non-empty string')
  if (rawArgs.slug !== undefined && !hasSlug) errors.push('slug must be a non-empty string')
  if (hasId === hasSlug) errors.push('provide exactly one of id or slug as the selector (slug is immutable after registration)')
  if (hasId && !ID_RE.test(rawArgs.id.trim())) errors.push('id must look like app_<id>')
  if (hasSlug && !SLUG_RE.test(rawArgs.slug.trim())) errors.push('slug is invalid (2-64 lowercase characters: letters, digits, hyphens)')
  if (!Number.isInteger(rawArgs.expectedRevision) || rawArgs.expectedRevision < 1) {
    errors.push('expectedRevision is required and must be an integer >= 1 (optimistic CAS)')
  }
  const patch = {}
  for (const key of PATCH_KEYS) {
    if (hasOwn(rawArgs, key)) patch[key] = normalizePatchValue(key, rawArgs[key])
  }
  if (Object.keys(patch).length === 0) {
    errors.push(`no fields to update: provide at least one of ${PATCH_KEYS.join(', ')}`)
  }
  if ((hasOwn(patch, 'templateId') || hasOwn(patch, 'templateVersion')) && !(hasOwn(patch, 'templateId') && hasOwn(patch, 'templateVersion'))) {
    errors.push('templateId and templateVersion must be updated together (send both, or both null to clear the template pin)')
  }
  if (errors.length) return validationFailure(errors)

  const selected = hasId
    ? await db.first('SELECT * FROM app_registry WHERE id = ?', [rawArgs.id.trim()])
    : await db.first('SELECT * FROM app_registry WHERE slug = ?', [rawArgs.slug.trim()])
  if (!selected) return notFound(hasId ? `app ${rawArgs.id.trim()} not found` : `app with slug "${rawArgs.slug.trim()}" not found`)
  if (Number(selected.revision) !== rawArgs.expectedRevision) {
    return {
      status: 409,
      body: errorBody('cas_conflict', [`expectedRevision ${rawArgs.expectedRevision} does not match current revision ${selected.revision}`], {
        currentRevision: Number(selected.revision),
      }),
    }
  }

  const merged = { ...rowToApp(selected), ...patch }
  const recordErrors = validateAppRecord(merged, { creating: false })
  if (recordErrors.length) return validationFailure(recordErrors)
  const referenceErrors = await validateReferences(db, merged)
  if (referenceErrors.length) return validationFailure(referenceErrors)

  const at = nowIso()
  const nextRevision = Number(selected.revision) + 1
  const result = await db.run(
    `UPDATE app_registry SET
       name = ?, description = ?, icon = ?, project_id = ?, owner = ?,
       template_id = ?, template_version = ?, settings_json = ?, runtime = ?, url = ?,
       canvas = ?, status = ?, visibility = ?, lifecycle_state = ?,
       runbook_ref = ?, payload_ref = ?, evidence_refs_json = ?,
       revision = ?, updated_by = ?, updated_at = ?
     WHERE id = ? AND revision = ?`,
    [
      merged.name, merged.description, merged.icon, merged.projectId, merged.owner,
      merged.templateId, merged.templateVersion, JSON.stringify(merged.settings), merged.runtime, merged.url,
      merged.canvas ? 1 : 0, merged.status, merged.visibility, merged.lifecycleState,
      merged.runbookRef, merged.payloadRef, JSON.stringify(merged.evidenceRefs),
      nextRevision, actor, at, selected.id, Number(selected.revision),
    ],
  )
  if (!result.changes) {
    const current = await db.first('SELECT revision FROM app_registry WHERE id = ?', [selected.id])
    return {
      status: 409,
      body: errorBody('cas_conflict', ['the app was updated concurrently; retry with the current revision'], {
        currentRevision: current ? Number(current.revision) : null,
      }),
    }
  }
  const saved = await db.first('SELECT * FROM app_registry WHERE id = ?', [selected.id])
  return { status: 200, body: okBody({ app: rowToApp(saved) }) }
}

// ---------------------------------------------------------------------------
// MCP tools
// ---------------------------------------------------------------------------

export const APP_REGISTRY_TOOLS = [
  {
    name: 'app_registry_list',
    description:
      'List AI OS app registrations in the findings D1 (`app_registry`, migration 0050 — owner decision O2: app registry first, with a runtime field). Read-only, bearer/OAuth mcp:read gate. Optional filters: status (draft|active|paused|archived), visibility (private|project|authenticated|public), runtime (surface-worker|cloudflare-gadget|external|gated-node), projectId (proj-<slug> or legacy P-<n>), q (literal substring over slug/name/description; LIKE wildcards escaped), limit (default 50, max 200), offset. Returns { ok, apps, count, limit, offset } ordered updatedAt desc. Each app carries the runtime discriminator, url, canvas, status, visibility, lifecycleState, templateId/templateVersion (a reference to the existing appbuilder catalog), opaque settings, and runbookRef/payloadRef/evidenceRefs (references to existing records; no node contract or lap store is stored here).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string', enum: [...APP_STATUSES], description: 'Filter by registry status.' },
        visibility: { type: 'string', enum: [...APP_VISIBILITIES], description: 'Filter by intended visibility (stored for the future surface Access layer; not enforced by this Worker).' },
        runtime: { type: 'string', enum: [...APP_RUNTIMES], description: 'Filter by runtime discriminator.' },
        projectId: { type: 'string', pattern: '^(?:proj-[a-z0-9][a-z0-9-]{0,62}|P-[0-9]{1,9})$', description: 'Filter by existing project id: proj-<slug> (e.g. proj-race-team) or legacy P-<n> (e.g. P-1).' },
        q: { type: 'string', maxLength: 200, description: 'Literal substring over slug, name or description (case-insensitive; % and _ are literal).' },
        limit: { type: 'integer', minimum: 1, maximum: APP_REGISTRY_MAX_LIMIT, description: 'Page size (default 50, max 200).' },
        offset: { type: 'integer', minimum: 0, description: 'Row offset (default 0).' },
      },
    },
  },
  {
    name: 'app_registry_get',
    description:
      'Read one AI OS app registration by id or slug (exactly one). Read-only, bearer/OAuth mcp:read gate. Returns { ok, app } with the runtime discriminator, url, canvas, status, visibility, lifecycleState, templateId/templateVersion (existing appbuilder catalog reference), opaque settings, runbookRef/payloadRef (references to existing runbooks/project_payload; no lap store) and evidenceRefs, plus revision/createdBy/updatedBy/timestamps. Unknown app → 404 not_found.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', pattern: '^app_[A-Za-z0-9-]{8,64}$', description: 'App id (app_...), e.g. app_<uuid>.' },
        slug: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$', description: 'App slug (stable URL key).' },
      },
    },
  },
  {
    name: 'app_registry_register',
    description:
      'Host-only: create an AI OS app registration (`app_registry`, migration 0050) with the runtime discriminator (surface-worker | cloudflare-gadget | external | gated-node). Requires the legacy FINDINGS_TOKEN MCP path plus a valid x-host-token (OAuth tokens are refused with host_only before validation/D1; OAuth mcp:read cannot list or call it). Validates fail-closed: slug; name/description printable (no control characters or line separators: C0/C1, DEL, U+2028/U+2029); url rules per runtime (external = absolute https only; surface-worker = https URL or strict root-relative /path; gadget/gated-node optional) — dot segments, "//" in the path, percent-encoded dot/slash/backslash forms (%2e/%2f/%5c, incl. multi-encoded) are refused in the path for absolute https and anywhere for root-relative targets; malformed first-pass percent-encoding is refused, while encoded literal percent (%25/%2525) is accepted and chains deeper than 8 decode layers fail closed; icon must be a safe key, emoji/Unicode-symbol glyph run (emoji, So, non-ASCII Sm/Sc, Emoji_Component #/*/digits), https URL or hardened root-relative path (javascript:/data:/mailto: etc. refused); templateId+templateVersion must be supplied together and templateId must exist in the existing appbuilder_templates catalog (no template is created/duplicated); projectId must be an existing project row — PM proj-<slug> or legacy P-<n> (archived rows allowed); runbookRef/payloadRef must exist (gated-node requires an ACTIVE runbook and a non-superseded payload; the registry stores no node_contract_json and no laps); settings must be a bounded JSON object (max 64 KiB, depth 10) without credential-looking keys (expanded name-based guard: exact, suffix, and credential-stem+qualifier patterns; maxTokens/minToken/tokenBudget/tokenCount allowed; NOT a DLP scan); evidenceRefs are reference strings only. status defaults to draft (draft|active allowed on register); canvas defaults true; visibility defaults private; lifecycleState defaults draft. Returns { ok, app } at revision 1. Conflict: duplicate slug → 409 slug_conflict. (REST writes additionally require a bounded x-actor and a <=128 KiB raw body.)',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['slug', 'name', 'runtime'],
      properties: {
        slug: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$', description: 'Stable URL key: 2-64 lowercase letters/digits/hyphens; immutable after registration.' },
        name: { type: 'string', minLength: 1, maxLength: MAX_NAME, description: 'Display name; printable only (no control characters or line separators: C0/C1, DEL, U+2028/U+2029).' },
        description: { type: 'string', maxLength: MAX_DESCRIPTION, description: 'Short printable description (default empty; no control characters or line separators).' },
        icon: { type: 'string', maxLength: MAX_ICON, description: 'Safe icon key ([A-Za-z0-9][A-Za-z0-9._+-]{0,63}), short emoji/Unicode-symbol glyph run (emoji, So, non-ASCII Sm/Sc, Emoji_Component #/*/digits; 1-8 code points), https:// URL, or hardened root-relative /path; javascript:/data:/mailto: etc. refused.' },
        projectId: { type: 'string', pattern: '^(?:proj-[a-z0-9][a-z0-9-]{0,62}|P-[0-9]{1,9})$', description: 'Existing project id (proj-<slug> PM or legacy P-<n>, e.g. P-1) the app belongs to; existence is checked in project; the registry does not create projects.' },
        owner: { type: 'string', maxLength: MAX_OWNER, description: 'Owner label (default "owner"; printable, max 128).' },
        templateId: { type: 'string', maxLength: 80, description: 'Existing appbuilder_templates id (the existing 41-template catalog); must be sent with templateVersion.' },
        templateVersion: { type: 'string', maxLength: 128, description: 'Version/snapshot pin for the template (e.g. package version or catalog source_commit); sent with templateId.' },
        settings: { type: 'object', description: 'Opaque evolving app settings object (settings_json); bounded <=64 KiB, depth <=10; name-based credential-key guard (tokenValue/privateKeyPem/apiKeyValue/... rejected; maxTokens/minToken/tokenBudget/tokenCount allowed; not a DLP scan). Not a frozen field schema.' },
        runtime: { type: 'string', enum: [...APP_RUNTIMES], description: 'Runtime discriminator: surface-worker | cloudflare-gadget | external | gated-node. Cloudflare OS gadget runtime integrates later; no new sandbox is created here.' },
        url: { type: 'string', maxLength: MAX_URL, description: 'Target URL: required for external (absolute https only) and surface-worker (https or strict /path); optional for cloudflare-gadget and gated-node. Dot segments, "//" in the path and encoded dot/slash/backslash forms are refused.' },
        canvas: { type: 'boolean', description: 'Whether the Apps canvas may show the app (default true).' },
        status: { type: 'string', enum: ['draft', 'active'], description: 'Registry status on register: draft (default) or active.' },
        visibility: { type: 'string', enum: [...APP_VISIBILITIES], description: 'Intended visibility (default private); stored for the future surface Access layer.' },
        lifecycleState: { type: 'string', enum: [...APP_LIFECYCLE_STATES], description: 'App NULL-contract lifecycle stage (default draft; no automatic promotion).' },
        runbookRef: { type: 'string', maxLength: 90, description: 'Reference to an existing runbook: rb/<id> or rb/<id>@<version>. Required for runtime gated-node; no node contract is stored here.' },
        payloadRef: { type: 'string', maxLength: 90, description: 'Reference to an existing project_payload id (ply_...) — the Lap 0 record; the registry stores no laps.' },
        evidenceRefs: { type: 'array', maxItems: MAX_EVIDENCE_REFS, items: { type: 'string', maxLength: MAX_EVIDENCE_REF_LENGTH }, description: 'Reference strings only (e.g. planning-artifact:<id>, evidence:<id>, gate_result:<id>); no copies.' },
      },
    },
  },
  {
    name: 'app_registry_update',
    description:
      'Host-only: update an AI OS app registration by id or slug with optimistic CAS (`expectedRevision` required). Requires the legacy FINDINGS_TOKEN MCP path plus a valid x-host-token (OAuth tokens are refused with host_only before validation/D1; OAuth mcp:read cannot list or call it). Patch any of name, description, icon, projectId, owner, templateId+templateVersion (always together; both null to clear), settings (whole-object replace; {} clears), runtime, url, canvas, status, visibility, lifecycleState, runbookRef, payloadRef, evidenceRefs. Slug is immutable after registration (slug may be used as the selector only). The merged record is re-validated fail-closed with the same hardened rules (URL/icon/projectId/settings/runtime/runbook rules and reference existence checks). Stale expectedRevision → 409 cas_conflict with currentRevision; no write. Unknown app → 404 not_found. Returns { ok, app } with revision incremented by 1. (REST writes additionally require a bounded x-actor and a <=128 KiB raw body.)',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['expectedRevision'],
      properties: {
        id: { type: 'string', pattern: '^app_[A-Za-z0-9-]{8,64}$', description: 'App id selector (provide id or slug, not both).' },
        slug: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$', description: 'App slug selector (immutable; provide id or slug, not both).' },
        expectedRevision: { type: 'integer', minimum: 1, description: 'Current revision for optimistic CAS; required.' },
        name: { type: 'string', minLength: 1, maxLength: MAX_NAME, description: 'Display name; printable only (no control characters or line separators: C0/C1, DEL, U+2028/U+2029).' },
        description: { type: 'string', maxLength: MAX_DESCRIPTION, description: 'Short printable description (no control characters or line separators).' },
        icon: { type: ['string', 'null'], description: 'Safe icon key, emoji/Unicode-symbol glyph run (emoji, So, non-ASCII Sm/Sc, Emoji_Component #/*/digits), https:// URL or hardened root-relative /path; or null to clear.' },
        projectId: { type: ['string', 'null'], description: 'Existing project id (proj-<slug> or legacy P-<n>), or null to clear; existence checked in project.' },
        owner: { type: 'string', maxLength: MAX_OWNER, description: 'Owner label (printable, max 128).' },
        templateId: { type: ['string', 'null'], description: 'Existing appbuilder_templates id; send together with templateVersion, or both null to clear.' },
        templateVersion: { type: ['string', 'null'], description: 'Template version pin; send together with templateId.' },
        settings: { type: 'object', description: 'Replacement opaque settings object (whole-object replace; send {} to clear); bounded <=64 KiB, depth <=10; name-based credential-key guard (not a DLP scan; maxTokens/minToken/tokenBudget/tokenCount allowed).' },
        runtime: { type: 'string', enum: [...APP_RUNTIMES] },
        url: { type: ['string', 'null'], description: 'Target URL, or null to clear (runtime rules and URL hardening still apply to the merged record).' },
        canvas: { type: 'boolean' },
        status: { type: 'string', enum: [...APP_STATUSES] },
        visibility: { type: 'string', enum: [...APP_VISIBILITIES] },
        lifecycleState: { type: 'string', enum: [...APP_LIFECYCLE_STATES] },
        runbookRef: { type: ['string', 'null'], description: 'Existing runbook reference rb/<id>[@version], or null to clear (gated-node requires one).' },
        payloadRef: { type: ['string', 'null'], description: 'Existing project_payload id (ply_...), or null to clear.' },
        evidenceRefs: { type: 'array', maxItems: MAX_EVIDENCE_REFS, items: { type: 'string', maxLength: MAX_EVIDENCE_REF_LENGTH }, description: 'Replacement reference list; [] clears.' },
      },
    },
  },
]

export async function handleAppRegistryTool(env, name, args = {}, { hostAuthorized = false, db } = {}) {
  const adapter = db ?? d1Adapter(env.FINDINGS_DB)
  const wrap = (result) => ({ ok: result.body.ok, status: result.status, ...result.body })

  if (name === 'app_registry_list') return wrap(await performList(adapter, args))
  if (name === 'app_registry_get') return wrap(await performGet(adapter, args))

  if (name === 'app_registry_register' || name === 'app_registry_update') {
    // Host gate first: before argument validation, D1 access or any write.
    if (hostAuthorized !== true) {
      return {
        ok: false,
        status: 403,
        error: 'host_only',
        errors: [`${name} is Host-only: the legacy FINDINGS_TOKEN MCP path plus a valid x-host-token is required`],
      }
    }
    const result = name === 'app_registry_register'
      ? await performRegister(adapter, args, 'mcp')
      : await performUpdate(adapter, args, 'mcp')
    return wrap(result)
  }

  return { ok: false, status: 404, error: 'unknown_tool', errors: [`unknown tool ${name}`] }
}

// ---------------------------------------------------------------------------
// HTTP API (/api/apps) — mounted in index.mjs after the outer `/api/` bearer gate
// ---------------------------------------------------------------------------

function hostTokenOk(request, env) {
  return Boolean(env?.HOST_TOKEN) && request.headers.get('x-host-token') === env.HOST_TOKEN
}

function listArgsFromQuery(url) {
  const allowed = ['status', 'visibility', 'runtime', 'projectId', 'q', 'limit', 'offset']
  const args = {}
  for (const [key, value] of url.searchParams.entries()) {
    if (!allowed.includes(key)) return { errors: [`unknown query parameter: ${key}`] }
    if (hasOwn(args, key)) return { errors: [`duplicate query parameter: ${key}`] }
    if (key === 'limit' || key === 'offset') {
      if (value === '') { args[key] = undefined; continue }
      if (!/^\d+$/.test(value)) return { errors: [`${key} must be a non-negative integer`] }
      args[key] = Number(value)
    } else {
      args[key] = value
    }
  }
  return { errors: [], args }
}

function decodePathSegment(raw) {
  try {
    return { ok: true, value: decodeURIComponent(raw) }
  } catch {
    return { ok: false, error: 'malformed percent-encoding in app id/slug' }
  }
}

/** Bounded x-actor label for REST writes (RA-6); default 'host' when absent. */
function actorFromRequest(request) {
  const raw = request.headers.get('x-actor')
  if (raw === null) return { ok: true, actor: 'host' }
  const actor = raw.trim()
  if (!ACTOR_RE.test(actor)) {
    return { ok: false, error: 'x-actor must be 1-64 characters: letters, digits or @ . _ : / - (starting with a letter or digit)' }
  }
  return { ok: true, actor }
}

export function createAppRegistryApi() {
  return async function handle(request, env) {
    try {
      const url = new URL(request.url)
      const path = url.pathname.replace(/\/+$/, '') || '/'
      if (path !== '/api/apps' && !path.startsWith('/api/apps/')) {
        return jsonResponse(404, errorBody('not_found', ['not found']))
      }
      const method = request.method
      const isCollection = path === '/api/apps'
      const itemMatch = path.match(/^\/api\/apps\/([^/]+)$/)
      const isItem = Boolean(itemMatch)

      // Writes are Host-only; refuse before path decoding, actor/body validation or any D1 access.
      const isWriteRoute = (method === 'POST' && isCollection) || (method === 'PATCH' && isItem)
      if (isWriteRoute && !hostTokenOk(request, env)) {
        return jsonResponse(403, errorBody('host_token_required', ['app registry writes are Host-only: a valid x-host-token is required']))
      }

      // Malformed percent-encoding in an id/slug segment is a client error (400), never a 500 (RA-4).
      let segment = null
      if (isItem) {
        const decoded = decodePathSegment(itemMatch[1])
        if (!decoded.ok) return jsonResponse(400, errorBody('validation_failed', [decoded.error]))
        segment = decoded.value
      }

      // Bounded actor label for writes, after the Host gate and before body parse / D1 (RA-6).
      let actor = 'host'
      if (isWriteRoute) {
        const parsedActor = actorFromRequest(request)
        if (!parsedActor.ok) return jsonResponse(400, errorBody('validation_failed', [parsedActor.error]))
        actor = parsedActor.actor
      }

      const db = d1Adapter(env.FINDINGS_DB)

      if (method === 'GET' && isCollection) {
        const parsed = listArgsFromQuery(url)
        if (parsed.errors.length) return jsonResponse(400, errorBody('validation_failed', parsed.errors))
        const result = await performList(db, parsed.args)
        return jsonResponse(result.status, result.body)
      }

      if (method === 'GET' && isItem) {
        const args = segment.startsWith('app_') ? { id: segment } : { slug: segment }
        const result = await performGet(db, args)
        return jsonResponse(result.status, result.body)
      }

      if (method === 'POST' && isCollection) {
        const body = await readJsonBody(request)
        if (!body.ok) return jsonResponse(400, errorBody('validation_failed', [body.error]))
        const result = await performRegister(db, body.value, actor)
        return jsonResponse(result.status, result.body)
      }

      if (method === 'PATCH' && isItem) {
        const body = await readJsonBody(request)
        if (!body.ok) return jsonResponse(400, errorBody('validation_failed', [body.error]))
        if (!isObj(body.value)) return jsonResponse(400, errorBody('validation_failed', ['body must be a JSON object']))
        if (hasOwn(body.value, 'id') || hasOwn(body.value, 'slug')) {
          return jsonResponse(400, errorBody('validation_failed', ['id/slug selector comes from the URL path, not the body; slug is immutable after registration']))
        }
        const selector = segment.startsWith('app_') ? { id: segment } : { slug: segment }
        const result = await performUpdate(db, { ...body.value, ...selector }, actor)
        return jsonResponse(result.status, result.body)
      }

      // Known collection/item path with an unsupported method (e.g. DELETE/PUT, POST on an
      // item, PATCH on the collection). Unknown nested paths stay 404.
      if (isCollection || isItem) {
        return jsonResponse(405, errorBody('method_not_allowed', ['supported: GET /api/apps, GET /api/apps/:idOrSlug, POST /api/apps (Host-only), PATCH /api/apps/:idOrSlug (Host-only)']))
      }
      return jsonResponse(404, errorBody('not_found', ['not found']))
    } catch (error) {
      const message = String(error?.message ?? 'unexpected server error').slice(0, 300)
      return jsonResponse(500, errorBody('internal_error', [message]))
    }
  }
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

async function readJsonBody(request) {
  const limitMessage = 'request body exceeds the ' + MAX_BODY_BYTES + '-byte (128 KiB) limit'
  // Fast pre-check: never read a body that declares itself over the cap.
  const declaredHeader = request.headers.get('content-length')
  if (declaredHeader !== null) {
    const declared = Number(declaredHeader)
    if (!Number.isFinite(declared) || declared < 0 || declared > MAX_BODY_BYTES) {
      return { ok: false, error: limitMessage }
    }
  }
  if (!request.body) return { ok: false, error: 'request body must be a JSON object' }
  // Streaming cap: enforce the limit on actual bytes too (Content-Length can be absent or wrong).
  const reader = request.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_BODY_BYTES) {
        try { await reader.cancel() } catch { /* already closed */ }
        return { ok: false, error: limitMessage }
      }
      chunks.push(value)
    }
  } catch {
    return { ok: false, error: 'request body could not be read' }
  }
  let text
  try {
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return { ok: false, error: 'request body must be valid UTF-8 JSON' }
  }
  if (!text || !text.trim()) return { ok: false, error: 'request body must be a JSON object' }
  try {
    const value = JSON.parse(text)
    if (!isObj(value)) return { ok: false, error: 'request body must be a JSON object' }
    return { ok: true, value }
  } catch {
    return { ok: false, error: 'request body must be valid JSON' }
  }
}
