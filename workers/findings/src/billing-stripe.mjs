/**
 * Billing control plane — Stripe webhook signature verification (slice S2.3).
 *
 * Stripe signs the RAW request body: the signature is HMAC-SHA256 over
 * `<timestamp>.<raw body>`, keyed with the endpoint's signing secret (`whsec_...`).
 * The caller MUST read the body as text (or bytes) BEFORE any `JSON.parse()` and pass that
 * exact value here. A body that was parsed and re-stringified will not verify, because
 * `JSON.stringify()` does not reproduce the original bytes (key order, whitespace and
 * number formatting all drift).
 *
 * Header shape — one `t`, one or more `v1`:
 *   stripe-signature: t=1492774577,v1=5257a869e7ecebeda32affa62cdca3fa51cad7e7...,v1=8a3f...
 * Two `v1` values appear while a signing secret is being rotated: the old secret and the new
 * one both sign the same payload, so ANY matching `v1` passes. Unknown schemes (`v0`, `v2`)
 * are ignored rather than rejected, so a scheme Stripe adds later does not break this code
 * today.
 *
 * Tolerance: the timestamp is compared against the current clock with an absolute skew, so a
 * replay from the past AND a forged future timestamp both fail. The default is Stripe's own
 * 300 seconds; `opts.tolerance` overrides it (seconds).
 *
 * This module is pure. No `fetch`, no D1, no bindings, no module-level mutable state — it
 * reads `crypto.subtle` and nothing else. It also never throws on hostile input: every
 * failure comes back as `{ ok: false, reason }`, so a route can answer 400 without a
 * try/catch, and a missing or empty secret fails closed instead of silently passing.
 */

/** Stripe's documented replay window, in seconds. */
export const DEFAULT_TOLERANCE_SECONDS = 300

const encoder = new TextEncoder()

/** Accept the body as text or as raw bytes; anything else is a programming error we refuse. */
function toBytes(rawBody) {
  if (typeof rawBody === 'string') return encoder.encode(rawBody)
  if (rawBody instanceof ArrayBuffer) return new Uint8Array(rawBody)
  if (ArrayBuffer.isView(rawBody)) return new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength)
  return null
}

function toHex(bytes) {
  let hex = ''
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0')
  return hex
}

async function hmacSha256Hex(secret, messageBytes) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const mac = await crypto.subtle.sign('HMAC', key, messageBytes)
  return toHex(new Uint8Array(mac))
}

/**
 * Compare two hex digests without an early exit, so a wrong signature cannot be recovered by
 * timing. The length check is not a leak: the expected digest is always 32 bytes / 64 hex
 * characters, which is public.
 */
function constantTimeEqualsHex(a, b) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/**
 * Split `t=...,v1=...,v0=...` into its timestamp and every `v1` candidate. Tolerates
 * surrounding whitespace and repeats; the first `t` wins, which is what Stripe sends.
 */
function parseSignatureHeader(header) {
  let timestamp = null
  const candidates = []
  for (const part of String(header).split(',')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    const name = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (name === 't') {
      if (timestamp === null) timestamp = value
    } else if (name === 'v1' && value.length > 0) {
      candidates.push(value.toLowerCase())
    }
  }
  return { timestamp, candidates }
}

function resolveTolerance(tolerance) {
  if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0) return DEFAULT_TOLERANCE_SECONDS
  return tolerance
}

/** `opts.now` may be a millisecond epoch number, a Date, or a function returning either. */
function resolveNow(now) {
  const raw = typeof now === 'function' ? now() : now
  if (raw instanceof Date) return raw.getTime()
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  return Date.now()
}

/**
 * Verify a Stripe webhook signature.
 *
 * @param {string | Uint8Array | ArrayBuffer} rawBody the exact bytes Stripe sent, unparsed.
 * @param {string} signatureHeader the `stripe-signature` header value.
 * @param {string} secret the endpoint's signing secret (`whsec_...`).
 * @param {{ tolerance?: number, now?: number | Date | (() => number) }} [opts]
 *   `tolerance` in seconds (default 300, `0` accepts only the same second);
 *   `now` overrides the clock for tests.
 * @returns {Promise<{ ok: true, timestamp: number } | { ok: false, reason: string, timestamp?: number }>}
 *   Failure reasons: `missing_secret`, `invalid_body`, `missing_header`, `malformed_header`,
 *   `missing_signature`, `timestamp_out_of_tolerance`, `signature_mismatch`.
 */
export async function verifyStripeSignature(rawBody, signatureHeader, secret, opts) {
  const options = opts && typeof opts === 'object' ? opts : {}

  // Fail closed: an unset secret must never read as "nothing to check".
  if (typeof secret !== 'string' || secret.length === 0) return { ok: false, reason: 'missing_secret' }

  const bodyBytes = toBytes(rawBody)
  if (!bodyBytes) return { ok: false, reason: 'invalid_body' }

  if (typeof signatureHeader !== 'string' || signatureHeader.trim().length === 0) {
    return { ok: false, reason: 'missing_header' }
  }

  const { timestamp, candidates } = parseSignatureHeader(signatureHeader)
  if (timestamp === null || !/^\d+$/.test(timestamp)) return { ok: false, reason: 'malformed_header' }

  const timestampSeconds = Number(timestamp)
  if (!Number.isFinite(timestampSeconds)) return { ok: false, reason: 'malformed_header' }

  if (candidates.length === 0) return { ok: false, reason: 'missing_signature', timestamp: timestampSeconds }

  const tolerance = resolveTolerance(options.tolerance)
  const skewMs = Math.abs(resolveNow(options.now) - timestampSeconds * 1000)
  if (skewMs > tolerance * 1000) return { ok: false, reason: 'timestamp_out_of_tolerance', timestamp: timestampSeconds }

  const prefix = encoder.encode(`${timestampSeconds}.`)
  const signedPayload = new Uint8Array(prefix.length + bodyBytes.length)
  signedPayload.set(prefix, 0)
  signedPayload.set(bodyBytes, prefix.length)
  const expected = await hmacSha256Hex(secret, signedPayload)

  // Check every candidate, with no early exit, so neither which signature matched nor how
  // many were tried is observable from timing.
  let matched = false
  for (const candidate of candidates) {
    if (constantTimeEqualsHex(candidate, expected)) matched = true
  }
  if (!matched) return { ok: false, reason: 'signature_mismatch', timestamp: timestampSeconds }

  return { ok: true, timestamp: timestampSeconds }
}
