/**
 * container-invoke.mjs — `container_invoke`: the thin structured MCP boundary
 * from an existing runbook step to the Pingora AI OS gateway container.
 *
 * What it does (in order; envelope + config checks never touch D1):
 *   1. Validate the tool-argument envelope (shape, patterns, one-of payload
 *      reference, model/allowlist, token config). Invalid input returns
 *      `invalid_input` before any D1 read or gateway fetch.
 *   2. Resolve the runbook, the step, and the step's endpoint from D1. The
 *      endpoint must be the active `pingora` row with transport
 *      `streamable-http` and `container_invoke` in its tool list; the gateway
 *      URL comes from that row only (never from the caller). Resolve the
 *      step's gate; the gate's `output_schema` is the output contract.
 *   3. Lap 0 check: the `project_payload` row (by payloadId, or the latest
 *      active payload for taskId; never a superseded fallback row) phase 0
 *      `resources` must include `container:pingora-aios-gateway`. No new lap
 *      store is added.
 *   4. Capability subset: requested `capabilities` must be granted by the
 *      step's existing `runbook_steps.plugin` grant (comma-separated list or
 *      JSON array of strings; malformed grants fail closed).
 *   5. Idempotency: look up `call_id` in `container_invocation` (branch-only
 *      migration 0049). Same callId + same canonical input digest replays the
 *      recorded result; same callId + different digest -> `idempotency_conflict`.
 *   6. Call the gateway Worker's internal `/v1/responses` with the server-held
 *      `AIOS_GATEWAY_CLIENT_TOKEN` (`x-aios-gateway-token`); never forward
 *      caller credentials, never expose the provider key, never echo raw
 *      upstream bodies or model text in errors.
 *   7. Parse the Responses output text, check the JSON object for presence/
 *      shape only against the gate's `output_schema` (a schema name + a
 *      required-key list, not a full JSON Schema: required keys present and
 *      non-null; no type, nested-shape or claim-truth validation), record the
 *      invocation + receipt fields, and return the structured result.
 *
 * Access (owner decision 2026-12-24): `container_invoke` is **Host-only** and
 * requires the legacy `FINDINGS_TOKEN` MCP path plus `x-host-token`
 * (`hostAuthorized`, computed by `hostTokenOk` in index.mjs). The refusal is
 * returned before envelope validation, any D1 read or any gateway fetch.
 * OAuth `mcp:read` tokens cannot list or call it (write-scope filter); OAuth
 * `mcp:write` tokens can list it but never receive `hostAuthorized`, so they
 * are refused with `host_only` as well.
 *
 * Not here: a second MCP server, a generic JSON-Schema engine, a gate engine,
 * or a tool-execution loop. Gate verdicts and independent review stay with the
 * existing runbook gates; claim truth stays with evidence re-resolution and the
 * existing planning/approval tools. Requested `capabilities` are granted-checked
 * against the step's plugin grant (and the endpoint must declare
 * `container_invoke`), then passed as declared context to the model; no tool is
 * executed by this handler.
 */
import { getRunbook } from './runbooks.mjs'

export const CONTAINER_INVOKE_TOOL = 'container_invoke'
export const CONTAINER_ENDPOINT_KEY = 'pingora'
export const LAP0_CONTAINER_RESOURCE = 'container:pingora-aios-gateway'

const MAX_INSTRUCTION = 2000
const MAX_OUTPUT_TOKENS = 100000
const MAX_ERROR_MESSAGE = 2000
const DEFAULT_TIMEOUT_MS = 60000
const MAX_TIMEOUT_MS = 600000

const RUNBOOK_PATTERN = /^rb\/[a-z0-9][a-z0-9-]*$/
const STEP_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/
const CALL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/
const PAYLOAD_PATTERN = /^ply_[A-Za-z0-9-]+$/
const TASK_PATTERN = /^T-[0-9]+$/
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
const CAPABILITY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/

const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)

export const CONTAINER_INVOKE_TOOLS = [
  {
    name: CONTAINER_INVOKE_TOOL,
    description:
      'Host-only: invoke the Pingora AI OS gateway container for one existing runbook step through the structured MCP boundary. Requires the legacy FINDINGS_TOKEN MCP path with x-host-token (OAuth tokens are refused; OAuth mcp:read cannot see it). Validates the envelope server-side; resolves the runbook, step and the pingora endpoint row from D1 (URL from D1 only); requires the Lap 0 project_payload phase 0 resource container:pingora-aios-gateway; checks requested capabilities against the step plugin grant (comma-separated list or JSON array of strings; malformed grants fail closed); calls the gateway Worker /v1/responses with the server-held x-aios-gateway-token; checks the parsed model output for presence/shape only against the step gate output_schema (required keys present and non-null; the gate value is a required-key list, not a JSON Schema, so types/nested shapes/truth are not validated); records an idempotent call receipt (container_invocation, migration 0049). Returns { ok, callId, runbookId, stepKey, outputSchema, output, receipt } or a typed error (host_only, invalid_input, unknown_runbook, unknown_step, endpoint_not_container, missing_resources, idempotency_conflict, upstream_unavailable, invalid_output, internal_error). Raw /v1/responses is never exposed and no provider secret is returned.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['runbookId', 'stepKey', 'callId', 'input'],
      properties: {
        runbookId: { type: 'string', pattern: '^rb/[a-z0-9][a-z0-9-]*$', description: 'Existing runbooks.id, e.g. rb/research-lap.' },
        stepKey: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_-]{0,31}$', description: 'Existing runbook_steps.key of the step making the model call, e.g. G3 or G4.' },
        callId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$', description: 'Idempotency key, unique per call. Same callId + same input digest replays the recorded result; same callId + different digest returns idempotency_conflict.' },
        payloadId: { type: 'string', pattern: '^ply_[A-Za-z0-9-]+$', description: 'Existing project_payload id (the Lap 0 record). One of payloadId or taskId is required.' },
        taskId: { type: 'string', pattern: '^T-[0-9]+$', description: 'Board task id; resolves the latest active project_payload when payloadId is omitted.' },
        input: { type: 'object', description: 'Structured input object for the call (not a bare prompt string). The handler composes the internal OpenAI Responses request.' },
        instruction: { type: 'string', maxLength: 2000, description: 'Optional bounded task instruction for the model call.' },
        model: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$', description: 'Optional allowlisted model id; defaults to AIOS_GATEWAY_MODEL on the MCP server.' },
        capabilities: { type: 'array', uniqueItems: true, items: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,63}$' }, description: 'Optional requested capabilities; must be a subset of the step plugin grant.' },
        maxOutputTokens: { type: 'integer', minimum: 1, maximum: 100000, description: 'Optional upper bound for the model output.' },
      },
    },
  },
]

function failure(callId, code, message, extra = {}) {
  const error = { code, message: String(message).slice(0, MAX_ERROR_MESSAGE) }
  if (Array.isArray(extra.missingResources)) error.missingResources = extra.missingResources.map(String)
  return { ok: false, callId: typeof callId === 'string' ? callId : '', error }
}

/** Envelope validation. Runs before any D1 read or gateway fetch. */
function validateEnvelope(args) {
  if (!isObj(args)) return { ok: false, errors: ['arguments must be a JSON object'] }
  const errors = []
  const allowed = new Set(['runbookId', 'stepKey', 'callId', 'payloadId', 'taskId', 'input', 'instruction', 'model', 'capabilities', 'maxOutputTokens'])
  for (const key of Object.keys(args)) if (!allowed.has(key)) errors.push(`unknown argument: ${key}`)
  if (typeof args.runbookId !== 'string' || !RUNBOOK_PATTERN.test(args.runbookId)) errors.push('runbookId must look like rb/<slug>')
  if (typeof args.stepKey !== 'string' || !STEP_PATTERN.test(args.stepKey)) errors.push('stepKey is invalid')
  if (typeof args.callId !== 'string' || !CALL_PATTERN.test(args.callId)) errors.push('callId must be 8-128 characters of [A-Za-z0-9._-]')
  if (args.payloadId !== undefined && (typeof args.payloadId !== 'string' || !PAYLOAD_PATTERN.test(args.payloadId))) errors.push('payloadId is invalid')
  if (args.taskId !== undefined && (typeof args.taskId !== 'string' || !TASK_PATTERN.test(args.taskId))) errors.push('taskId is invalid')
  if (args.payloadId === undefined && args.taskId === undefined) errors.push('payloadId or taskId is required for the Lap 0 resource check')
  if (!isObj(args.input)) errors.push('input must be a JSON object (not a string or array)')
  if (args.instruction !== undefined && (typeof args.instruction !== 'string' || args.instruction.length > MAX_INSTRUCTION)) errors.push(`instruction must be a string of at most ${MAX_INSTRUCTION} characters`)
  if (args.model !== undefined && (typeof args.model !== 'string' || !MODEL_PATTERN.test(args.model))) errors.push('model is invalid')
  if (args.capabilities !== undefined) {
    if (!Array.isArray(args.capabilities)) errors.push('capabilities must be an array of strings')
    else {
      if (new Set(args.capabilities).size !== args.capabilities.length) errors.push('capabilities must not contain duplicates')
      for (const capability of args.capabilities) {
        if (typeof capability !== 'string' || !CAPABILITY_PATTERN.test(capability)) errors.push('capabilities entries must match [a-z][a-z0-9_]*')
      }
    }
  }
  if (args.maxOutputTokens !== undefined && (!Number.isInteger(args.maxOutputTokens) || args.maxOutputTokens < 1 || args.maxOutputTokens > MAX_OUTPUT_TOKENS)) {
    errors.push(`maxOutputTokens must be an integer between 1 and ${MAX_OUTPUT_TOKENS}`)
  }
  return errors.length ? { ok: false, errors } : { ok: true }
}

function resolveModel(args, env) {
  const model = args.model ?? env.AIOS_GATEWAY_MODEL
  if (typeof model !== 'string' || !MODEL_PATTERN.test(model)) {
    return { ok: false, message: 'model is required: pass model or configure AIOS_GATEWAY_MODEL on the MCP server' }
  }
  const allow = typeof env.AIOS_GATEWAY_MODELS === 'string' && env.AIOS_GATEWAY_MODELS.trim()
    ? env.AIOS_GATEWAY_MODELS.split(',').map((item) => item.trim()).filter(Boolean)
    : null
  if (allow && !allow.includes(model)) return { ok: false, message: 'model is not on the server allowlist' }
  return { ok: true, model }
}

function timeoutMs(env) {
  const raw = Number(env.AIOS_GATEWAY_TIMEOUT_MS)
  return Number.isFinite(raw) && raw >= 1 && raw <= MAX_TIMEOUT_MS ? Math.floor(raw) : DEFAULT_TIMEOUT_MS
}

/** Deterministic JSON (sorted object keys) for the input digest. */
function canonicalJson(value) {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function inputDigest(args, model) {
  return sha256Hex(canonicalJson({
    runbookId: args.runbookId,
    stepKey: args.stepKey,
    callId: args.callId,
    payloadId: args.payloadId ?? null,
    taskId: args.taskId ?? null,
    input: args.input,
    instruction: args.instruction ?? null,
    model,
    capabilities: args.capabilities ?? [],
    maxOutputTokens: args.maxOutputTokens ?? null,
  }))
}

function parseJson(value) {
  if (typeof value !== 'string') return null
  try { return JSON.parse(value) } catch { return null }
}

/** The endpoint must be the active `pingora` row with `container_invoke` allowed. */
function isContainerEndpoint(endpoint) {
  return Boolean(endpoint)
    && endpoint.key === CONTAINER_ENDPOINT_KEY
    && endpoint.transport === 'streamable-http'
    && Array.isArray(endpoint.tools)
    && endpoint.tools.includes(CONTAINER_INVOKE_TOOL)
}

/** Build the internal Responses target from the D1 endpoint URL only. */
function gatewayTarget(endpoint) {
  let url
  try { url = new URL(endpoint.url) } catch { return null }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.search || url.hash) return null
  const base = url.pathname.replace(/\/+$/, '')
  url.pathname = base.endsWith('/v1/responses') ? base : `${base}/v1/responses`
  return url.toString()
}

/** The gate's output_schema is the simple `{ schema, required[] }` shape used in D1. */
function outputSchemaOf(gate) {
  const schema = gate?.outputSchema
  if (!isObj(schema)) return { ok: false }
  if (typeof schema.schema !== 'string' || !schema.schema.trim()) return { ok: false }
  if (!Array.isArray(schema.required)) return { ok: false }
  if (schema.required.some((key) => typeof key !== 'string' || !key.trim())) return { ok: false }
  return { ok: true, name: schema.schema.trim(), required: [...new Set(schema.required.map((key) => key.trim()))] }
}

/**
 * Resolve the Lap 0 `project_payload` row.
 * - payloadId addresses one row by id (a superseded row is still returned so
 *   lap0Check can say specifically that it is superseded).
 * - taskId resolves ONLY the latest active payload (draft/posted/valid/invalid/
 *   blocked). If the task has no active payload (missing, or only superseded
 *   rows), return null: never select a superseded fallback row that lap0Check
 *   could only reject, so the error can say "no active Lap 0 record".
 */
async function resolvePayload(db, { payloadId, taskId }) {
  if (payloadId !== undefined) {
    return db.prepare('SELECT id, task_id, status, payload_json FROM project_payload WHERE id = ?').bind(payloadId).first()
  }
  return db.prepare(
    "SELECT id, task_id, status, payload_json FROM project_payload WHERE task_id = ? AND status IN ('draft','posted','valid','invalid','blocked') ORDER BY updated_at DESC, revision DESC LIMIT 1",
  ).bind(taskId).first()
}

/** Lap 0: project_payload phase 0 resources must include the container resource token. */
function lap0Check(payloadRow, selector = {}) {
  if (!payloadRow) {
    const which = selector.payloadId !== undefined
      ? `payloadId ${selector.payloadId}`
      : `taskId ${selector.taskId} (missing, or the task has only superseded payloads)`
    return { ok: false, reason: `no active Lap 0 record was found for ${which}; Lap 0 must declare ${LAP0_CONTAINER_RESOURCE}` }
  }
  if (payloadRow.status === 'superseded') return { ok: false, reason: `project_payload ${payloadRow.id} is superseded; use the live Lap 0 record that declares ${LAP0_CONTAINER_RESOURCE}` }
  const payload = parseJson(payloadRow.payload_json)
  const phase0 = isObj(payload) && isObj(payload['0']) ? payload['0'] : null
  const resources = phase0 && Array.isArray(phase0.resources) ? phase0.resources.filter((item) => typeof item === 'string') : []
  if (!resources.includes(LAP0_CONTAINER_RESOURCE)) {
    return { ok: false, reason: `Lap 0 project_payload ${payloadRow.id} phase 0 resources do not include ${LAP0_CONTAINER_RESOURCE}` }
  }
  return { ok: true, payloadId: payloadRow.id }
}

/** Normalize already-parsed grant tokens: strings only; trim; ignore empty tokens. */
function tokensToGrant(tokens) {
  const granted = new Set()
  for (const token of tokens) {
    if (typeof token !== 'string') return { ok: false, reason: 'contains a non-string token' }
    const name = token.trim()
    if (name) granted.add(name)
  }
  return { ok: true, granted }
}

/**
 * Parse a step's existing `runbook_steps.plugin` grant into a capability set.
 * Current rows use a comma-separated list (`list_domains, classify_finding, bash`).
 * A stored JSON array of strings (`["list_domains","classify_finding"]`) is also
 * accepted, so a row stored in that form is not split into broken tokens.
 * Tokens are trimmed. A malformed JSON array, a non-array JSON value, a
 * non-string raw value or a non-string array item fails closed (`ok:false`),
 * never silently granting or denying a capability.
 */
function stepGrant(step) {
  const raw = step?.plugin
  if (raw === null || raw === undefined) return { ok: true, granted: new Set() }
  if (Array.isArray(raw)) return tokensToGrant(raw)
  if (typeof raw !== 'string') return { ok: false, reason: 'is not a string or JSON array of strings' }
  const text = raw.trim()
  if (!text) return { ok: true, granted: new Set() }
  if (text.startsWith('[')) {
    let parsed
    try { parsed = JSON.parse(text) } catch { return { ok: false, reason: 'malformed JSON array' } }
    if (!Array.isArray(parsed)) return { ok: false, reason: 'starts with [ but is not a JSON array' }
    return tokensToGrant(parsed)
  }
  return tokensToGrant(text.split(','))
}

function checkCapabilities(requested, step) {
  const grant = stepGrant(step)
  if (!grant.ok) return { ok: false, malformed: true, reason: grant.reason }
  if (!Array.isArray(requested) || requested.length === 0) return { ok: true }
  const missing = requested.filter((capability) => !grant.granted.has(capability))
  return missing.length ? { ok: false, missing } : { ok: true }
}

/**
 * Presence/shape check against the gate output_schema — not a schema engine and
 * not a claim-truth check. The gate's `output_schema` is only a schema name plus
 * a required-key list; this checks that the output is a JSON object, every
 * required key is present and non-null, and `schema` matches when present.
 * Types, nested shapes, formats and value truth are NOT checked.
 */
function validateOutput(output, spec) {
  if (!isObj(output)) return { ok: false, issues: ['output must be a JSON object'] }
  const issues = []
  for (const key of spec.required) {
    if (!hasOwn(output, key) || output[key] === undefined || output[key] === null) issues.push(`missing required field: ${key}`)
  }
  if (hasOwn(output, 'schema') && output.schema !== spec.name) issues.push(`output.schema must equal ${spec.name}`)
  return issues.length ? { ok: false, issues } : { ok: true }
}

/** Extract assistant text from an OpenAI Responses payload (REST shape or output_text helper). */
function extractOutputText(payload) {
  if (!isObj(payload)) return null
  if (typeof payload.output_text === 'string' && payload.output_text.trim()) return payload.output_text
  if (Array.isArray(payload.output)) {
    const parts = []
    for (const item of payload.output) {
      if (!isObj(item)) continue
      if (typeof item.text === 'string' && (item.type === 'output_text' || item.type === 'text')) parts.push(item.text)
      if (Array.isArray(item.content)) {
        for (const part of item.content) {
          if (isObj(part) && typeof part.text === 'string' && (part.type === 'output_text' || part.type === 'text')) parts.push(part.text)
        }
      }
    }
    if (parts.length) return parts.join('')
  }
  if (typeof payload.output === 'string' && payload.output.trim()) return payload.output
  return null
}

function stripCodeFence(text) {
  const trimmed = text.trim()
  if (!trimmed.startsWith('```')) return trimmed
  const newline = trimmed.indexOf('\n')
  if (newline === -1) return trimmed
  let inner = trimmed.slice(newline + 1)
  if (inner.endsWith('```')) inner = inner.slice(0, -3)
  return inner.trim()
}

/**
 * Compose the internal OpenAI Responses request. The caller never supplies a
 * raw /v1/responses body, URL, headers or model key; default instructions ask
 * for one JSON object for the gate's output contract. The gate's `output_schema`
 * is only a name + required-key list, so `text.format.schema` sends each
 * required key as an empty schema (`properties: { key: {} }`, no types): the
 * model is not type-constrained and output validation is presence/shape only.
 * The structured input and declared capabilities are sent as JSON in the user
 * content. This mapping is a proposal: no live OpenAI call is made by the
 * branch tests.
 */
function buildResponsesRequest({ model, args, spec }) {
  // Required-key list, not a JSON Schema: each property is {} with no type.
  const properties = {}
  for (const key of spec.required) properties[key] = {}
  const formatName = spec.name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'structured_output'
  const body = {
    model,
    instructions: args.instruction ?? `Return exactly one JSON object matching the ${spec.name} output schema. Do not include prose outside the JSON object.`,
    input: [
      {
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: JSON.stringify({
              input: args.input,
              output_schema: { schema: spec.name, required: spec.required },
              capabilities: args.capabilities ?? [],
            }),
          },
        ],
      },
    ],
    text: {
      format: {
        type: 'json_schema',
        name: formatName,
        schema: { type: 'object', properties, required: spec.required, additionalProperties: true },
      },
    },
    store: false,
  }
  if (args.maxOutputTokens !== undefined) body.max_output_tokens = args.maxOutputTokens
  return body
}

function storedResult(row, callId) {
  const recorded = parseJson(row?.result_json)
  if (!isObj(recorded)) return failure(callId, 'internal_error', 'the recorded invocation result is unreadable')
  return { ...recorded, ok: true }
}

export async function handleContainerInvokeTool(env, name, args = {}, { hostAuthorized = false, fetchImpl = globalThis.fetch } = {}) {
  if (name !== CONTAINER_INVOKE_TOOL) return failure('', 'invalid_input', `unknown tool ${String(name)}`)
  const callId = isObj(args) && typeof args.callId === 'string' ? args.callId : ''

  // 0. Host gate (owner decision 2026-12-24): Host-only, before any envelope
  // processing, D1 read or gateway fetch. index.mjs passes hostAuthorized=true
  // only on the legacy FINDINGS_TOKEN MCP path with a valid x-host-token; OAuth
  // tokens always get false (mcp:read is already refused by the scope filter).
  if (hostAuthorized !== true) {
    return failure(callId, 'host_only', 'container_invoke is Host-only: the legacy FINDINGS_TOKEN MCP path plus a valid x-host-token is required')
  }

  try {
    // 1. Envelope validation — before any D1 read or gateway fetch.
    const envelope = validateEnvelope(args)
    if (!envelope.ok) return failure(callId, 'invalid_input', `invalid container_invoke arguments: ${envelope.errors.join('; ')}`)

    // 1b. Server configuration checks — also before D1.
    const token = env.AIOS_GATEWAY_CLIENT_TOKEN
    if (typeof token !== 'string' || token.length === 0) {
      return failure(callId, 'upstream_unavailable', 'the container gateway is not configured on this MCP server (AIOS_GATEWAY_CLIENT_TOKEN missing)')
    }
    const modelResult = resolveModel(args, env)
    if (!modelResult.ok) return failure(callId, 'invalid_input', modelResult.message)
    const model = modelResult.model
    const db = env.FINDINGS_DB
    if (!db || typeof db.prepare !== 'function') return failure(callId, 'internal_error', 'the findings datastore is not configured')

    // 2. Runbook / step / endpoint / gate resolution from D1.
    const runbook = await getRunbook(env, args.runbookId)
    if (!runbook || runbook.status !== 'active') {
      return failure(callId, 'unknown_runbook', `runbook ${args.runbookId} was not found or is not active`)
    }
    const step = (runbook.steps ?? []).find((item) => item.key === args.stepKey && item.active)
    if (!step) return failure(callId, 'unknown_step', `step ${args.stepKey} was not found on runbook ${runbook.id}`)
    const endpoint = (runbook.endpoints ?? []).find((item) => item.key === step.endpointKey && item.active)
    if (!isContainerEndpoint(endpoint)) {
      return failure(callId, 'endpoint_not_container', `step ${step.key} does not resolve to an active ${CONTAINER_ENDPOINT_KEY} endpoint that allows ${CONTAINER_INVOKE_TOOL}`)
    }
    const target = gatewayTarget(endpoint)
    if (!target) return failure(callId, 'endpoint_not_container', `the ${CONTAINER_ENDPOINT_KEY} endpoint has no usable https URL`)
    const gate = (runbook.gates ?? []).find((item) => item.key === step.gateKey && item.active)
    if (!gate) return failure(callId, 'unknown_step', `step ${step.key} gate ${step.gateKey} was not found on runbook ${runbook.id}`)
    const spec = outputSchemaOf(gate)
    if (!spec.ok) return failure(callId, 'invalid_output', `runbook gate ${gate.key} has no usable output_schema; refusing to call the container`)

    // 3. Lap 0 resource check (reuses project_payload; no new lap store; taskId
    // resolves active payloads only and never falls back to a superseded row).
    const payloadRow = await resolvePayload(db, args)
    const lap0 = lap0Check(payloadRow, args)
    if (!lap0.ok) return failure(callId, 'missing_resources', lap0.reason, { missingResources: [LAP0_CONTAINER_RESOURCE] })

    // 4. Capability subset of the step's existing plugin grant (comma list or
    // JSON array of strings; a malformed stored grant fails closed).
    const capabilities = Array.isArray(args.capabilities) ? args.capabilities : []
    const capabilityResult = checkCapabilities(capabilities, step)
    if (!capabilityResult.ok) {
      if (capabilityResult.malformed) {
        return failure(callId, 'invalid_input', `step ${step.key} plugin grant is unusable: ${capabilityResult.reason}`)
      }
      return failure(callId, 'invalid_input', `capabilities not granted to step ${step.key}: ${capabilityResult.missing.join(', ')}`)
    }

    // 5. Idempotency: replay or conflict before any upstream call.
    const digest = await inputDigest(args, model)
    let existing
    try {
      existing = await db.prepare('SELECT call_id, input_digest, result_json FROM container_invocation WHERE call_id = ?').bind(args.callId).first()
    } catch {
      // Migration 0049 is a branch-only proposal; if it is not applied yet, say so
      // generically rather than leaking the datastore error.
      return failure(callId, 'internal_error', 'the container_invocation receipt table is unavailable; migration 0049 may not be applied')
    }
    if (existing) {
      if (existing.input_digest !== digest) {
        return failure(callId, 'idempotency_conflict', 'callId was already used with a different input; use a new callId')
      }
      return storedResult(existing, callId)
    }

    // 6. Call the gateway Worker's internal /v1/responses.
    const requestBody = buildResponsesRequest({ model, args, spec })
    const startedAt = Date.now()
    let response
    try {
      response = await fetchImpl(target, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'x-aios-gateway-token': token,
        },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(timeoutMs(env)),
      })
    } catch (error) {
      const timedOut = Boolean(error) && (error.name === 'TimeoutError' || error.name === 'AbortError')
      return failure(callId, 'upstream_unavailable', timedOut ? 'gateway request timed out' : 'gateway request failed')
    }
    const latencyMs = Math.max(0, Date.now() - startedAt)
    if (!response || !response.ok) {
      const status = response && Number.isInteger(response.status) ? response.status : 0
      try { await response?.body?.cancel?.() } catch { /* body intentionally not read */ }
      return failure(callId, 'upstream_unavailable', `gateway returned HTTP ${status || 'error'}`)
    }

    // 7. Parse + presence/shape-check the model output at the MCP boundary
    // (required keys present and non-null; no type, nested-shape or truth check).
    let payload
    try { payload = await response.json() } catch { return failure(callId, 'invalid_output', 'gateway response was not valid JSON') }
    const text = extractOutputText(payload)
    if (text === null) return failure(callId, 'invalid_output', 'gateway response contained no model output text')
    let output
    try { output = JSON.parse(stripCodeFence(text)) } catch { return failure(callId, 'invalid_output', 'model output was not valid JSON') }
    const validation = validateOutput(output, spec)
    if (!validation.ok) return failure(callId, 'invalid_output', `output did not match ${spec.name}: ${validation.issues.join('; ')}`)

    const at = new Date().toISOString()
    const receipt = {
      endpointKey: endpoint.key,
      transport: endpoint.transport,
      status: response.status,
      latencyMs,
      at,
      // Reference to the branch-only container_invocation receipt row (migration
      // 0049). This is not an existing receipt_reference row; see README.
      receiptRef: `container_invocation:${args.callId}`,
    }
    const result = {
      ok: true,
      callId: args.callId,
      runbookId: runbook.id,
      stepKey: step.key,
      outputSchema: spec.name,
      output,
      receipt,
    }

    // 8. Record the idempotent invocation + receipt fields.
    try {
      await db.prepare(
        `INSERT INTO container_invocation
          (call_id, runbook_id, runbook_version, step_key, payload_id, input_digest, endpoint_key, output_schema, upstream_status, latency_ms, result_json, receipt_json, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).bind(
        args.callId, runbook.id, runbook.version, step.key, lap0.payloadId, digest, endpoint.key, spec.name,
        response.status, latencyMs, JSON.stringify(result), JSON.stringify(receipt), at, at,
      ).run()
    } catch {
      // A concurrent caller may have committed the same call_id first.
      try {
        const raced = await db.prepare('SELECT call_id, input_digest, result_json FROM container_invocation WHERE call_id = ?').bind(args.callId).first()
        if (raced) {
          if (raced.input_digest !== digest) return failure(callId, 'idempotency_conflict', 'callId was already used with a different input; use a new callId')
          return storedResult(raced, callId)
        }
      } catch { /* fall through to the generic receipt error */ }
      return failure(callId, 'internal_error', 'could not record the invocation receipt')
    }
    return result
  } catch {
    // Never echo an unexpected error message: it may name datastore/URL detail.
    return failure(callId, 'internal_error', 'container_invoke failed unexpectedly')
  }
}
