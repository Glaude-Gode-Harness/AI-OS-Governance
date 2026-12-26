import test from 'node:test'
import assert from 'node:assert/strict'
import { verifyStripeSignature, DEFAULT_TOLERANCE_SECONDS } from '../src/billing-stripe.mjs'

/**
 * The signature is built here with Web Crypto directly rather than through the module under
 * test, so these tests check the implementation against Stripe's documented scheme instead of
 * against itself.
 */

const encoder = new TextEncoder()
const SECRET = 'whsec_test_5f3a9c1e7b2d4f6a8c0e'
const ROTATED_SECRET = 'whsec_test_rotated_0b1d3f5a7c9e2b4d6f8a'
const NOW = 1700000000000
const NOW_SECONDS = NOW / 1000
const BODY = '{"id":"evt_1Qz9","type":"invoice.paid","amount_paid":4200}'

async function sign(secret, timestamp, body) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${body}`))
  return [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function headerFor(secret, body = BODY, timestamp = NOW_SECONDS) {
  return `t=${timestamp},v1=${await sign(secret, timestamp, body)}`
}

test('a correct signature passes', async () => {
  const result = await verifyStripeSignature(BODY, await headerFor(SECRET), SECRET, { now: NOW })
  assert.equal(result.ok, true)
  assert.equal(result.timestamp, NOW_SECONDS)
})

test('a two-signature rotation header passes with either secret', async () => {
  const oldSignature = await sign(SECRET, NOW_SECONDS, BODY)
  const newSignature = await sign(ROTATED_SECRET, NOW_SECONDS, BODY)

  // Old secret first, then new: the endpoint is mid-rotation and accepts both.
  const rotating = `t=${NOW_SECONDS},v1=${oldSignature},v1=${newSignature}`
  assert.equal((await verifyStripeSignature(BODY, rotating, SECRET, { now: NOW })).ok, true)
  assert.equal((await verifyStripeSignature(BODY, rotating, ROTATED_SECRET, { now: NOW })).ok, true)

  // The matching signature is not required to be first, and an unrelated v0 scheme is ignored.
  const secondOnly = `t=${NOW_SECONDS},v0=${'0'.repeat(64)},v1=${'1'.repeat(64)},v1=${newSignature}`
  assert.equal((await verifyStripeSignature(BODY, secondOnly, ROTATED_SECRET, { now: NOW })).ok, true)

  // Two signatures that both fail still fail: rotation widens the key, not the check.
  const neither = `t=${NOW_SECONDS},v1=${'1'.repeat(64)},v1=${'2'.repeat(64)}`
  assert.equal((await verifyStripeSignature(BODY, neither, SECRET, { now: NOW })).ok, false)
})

test('a one-byte body change fails', async () => {
  const header = await headerFor(SECRET)

  // One character changed inside a JSON string value.
  const flippedChar = BODY.replace('invoice.paid', 'invoice.paic')
  assert.equal(flippedChar.length, BODY.length)
  assert.equal((await verifyStripeSignature(flippedChar, header, SECRET, { now: NOW })).reason, 'signature_mismatch')

  // One byte changed in the raw bytes: a bit flip in the middle of the payload.
  const bytes = encoder.encode(BODY)
  const changed = new Uint8Array(bytes)
  changed[10] = changed[10] ^ 0x01
  assert.equal((await verifyStripeSignature(changed, header, SECRET, { now: NOW })).reason, 'signature_mismatch')

  // Whitespace only: the raw body is signed, so re-serialized JSON must not verify.
  const reordered = '{"type":"invoice.paid","id":"evt_1Qz9","amount_paid":4200}'
  assert.equal((await verifyStripeSignature(reordered, header, SECRET, { now: NOW })).ok, false)

  // An empty body is a real (if odd) payload: it verifies only against its own signature.
  assert.equal((await verifyStripeSignature('', header, SECRET, { now: NOW })).ok, false)
  assert.equal((await verifyStripeSignature('', await headerFor(SECRET, ''), SECRET, { now: NOW })).ok, true)
})

test('a stale timestamp outside the tolerance fails', async () => {
  const tolerance = DEFAULT_TOLERANCE_SECONDS
  const staleHeader = await headerFor(SECRET, BODY, NOW_SECONDS - tolerance - 1)
  const freshHeader = await headerFor(SECRET, BODY, NOW_SECONDS - tolerance + 1)
  const futureHeader = await headerFor(SECRET, BODY, NOW_SECONDS + tolerance + 1)

  const stale = await verifyStripeSignature(BODY, staleHeader, SECRET, { now: NOW })
  assert.equal(stale.ok, false)
  assert.equal(stale.reason, 'timestamp_out_of_tolerance')
  assert.equal(stale.timestamp, NOW_SECONDS - tolerance - 1)

  // The signature itself is valid in all three cases: only the clock decides.
  assert.equal((await verifyStripeSignature(BODY, freshHeader, SECRET, { now: NOW })).ok, true)
  assert.equal((await verifyStripeSignature(BODY, futureHeader, SECRET, { now: NOW })).reason, 'timestamp_out_of_tolerance')

  // opts.tolerance overrides the window in both directions.
  assert.equal((await verifyStripeSignature(BODY, staleHeader, SECRET, { now: NOW, tolerance: tolerance + 1 })).ok, true)
  assert.equal((await verifyStripeSignature(BODY, freshHeader, SECRET, { now: NOW, tolerance: 1 })).ok, false)
})

test('a missing secret fails closed', async () => {
  const header = await headerFor(SECRET)
  for (const secret of [undefined, null, '', 0, false, {}, []]) {
    const result = await verifyStripeSignature(BODY, header, secret, { now: NOW })
    assert.equal(result.ok, false, `secret ${JSON.stringify(secret)} must not verify`)
    assert.equal(result.reason, 'missing_secret')
  }
  // The right secret still verifies, so the loop above is not passing for an unrelated reason.
  assert.equal((await verifyStripeSignature(BODY, header, SECRET, { now: NOW })).ok, true)
})

test('a wrong secret fails', async () => {
  const header = await headerFor(SECRET)
  assert.equal((await verifyStripeSignature(BODY, header, ROTATED_SECRET, { now: NOW })).reason, 'signature_mismatch')
})

test('a missing or unparseable header fails closed', async () => {
  const cases = [
    [undefined, 'missing_header'],
    [null, 'missing_header'],
    ['', 'missing_header'],
    ['   ', 'missing_header'],
    [`v1=${await sign(SECRET, NOW_SECONDS, BODY)}`, 'malformed_header'],
    [`t=notanumber,v1=${await sign(SECRET, NOW_SECONDS, BODY)}`, 'malformed_header'],
    [`t=,v1=${await sign(SECRET, NOW_SECONDS, BODY)}`, 'malformed_header'],
    [`t=${NOW_SECONDS}`, 'missing_signature'],
    [`t=${NOW_SECONDS},v0=${'0'.repeat(64)}`, 'missing_signature'],
    [`t=${NOW_SECONDS},v1=`, 'missing_signature'],
  ]
  for (const [header, reason] of cases) {
    const result = await verifyStripeSignature(BODY, header, SECRET, { now: NOW })
    assert.equal(result.ok, false, `header ${JSON.stringify(header)} must not verify`)
    assert.equal(result.reason, reason)
  }
})

test('a body that is neither text nor bytes fails closed', async () => {
  const header = await headerFor(SECRET)
  for (const body of [undefined, null, 42, {}, [], true]) {
    const result = await verifyStripeSignature(body, header, SECRET, { now: NOW })
    assert.equal(result.ok, false, `body ${JSON.stringify(body)} must not verify`)
    assert.equal(result.reason, 'invalid_body')
  }
})

test('raw bytes and the equivalent text verify against the same header', async () => {
  const header = await headerFor(SECRET)
  assert.equal((await verifyStripeSignature(encoder.encode(BODY), header, SECRET, { now: NOW })).ok, true)
  assert.equal((await verifyStripeSignature(encoder.encode(BODY).buffer, header, SECRET, { now: NOW })).ok, true)
  assert.equal((await verifyStripeSignature(encoder.encode(BODY).subarray(0), header, SECRET, { now: NOW })).ok, true)
})

test('verification is deterministic and reads no clock when now is injected', async () => {
  const header = await headerFor(SECRET)
  const first = await verifyStripeSignature(BODY, header, SECRET, { now: NOW })
  const second = await verifyStripeSignature(BODY, header, SECRET, { now: NOW })
  assert.deepEqual(first, second)
  // A Date and a clock function are both accepted for now.
  assert.equal((await verifyStripeSignature(BODY, header, SECRET, { now: new Date(NOW) })).ok, true)
  assert.equal((await verifyStripeSignature(BODY, header, SECRET, { now: () => NOW })).ok, true)
  // The default clock is the real one: a timestamp from 2023 is long outside the window.
  assert.equal((await verifyStripeSignature(BODY, header, SECRET)).reason, 'timestamp_out_of_tolerance')
})

test('hostile input never throws', async () => {
  const hostile = [
    ['x'.repeat(10000), 't=1,v1=' + 'a'.repeat(64), SECRET],
    [BODY, 't=1,' + 'v1=,,,=,t=,v1', SECRET],
    [BODY, `t=${NOW_SECONDS},v1=${'A'.repeat(64)}`, SECRET],
    [BODY, `t=${NOW_SECONDS},v1=${'g'.repeat(64)}`, SECRET],
  ]
  for (const [body, header, secret] of hostile) {
    const result = await verifyStripeSignature(body, header, secret, { now: NOW })
    assert.equal(result.ok, false)
  }
  // Uppercase hex is the same digest, so it is accepted rather than rejected on case.
  const upper = (await sign(SECRET, NOW_SECONDS, BODY)).toUpperCase()
  assert.equal((await verifyStripeSignature(BODY, `t=${NOW_SECONDS},v1=${upper}`, SECRET, { now: NOW })).ok, true)
})

test('the default tolerance is Stripe\'s 300 seconds', () => {
  assert.equal(DEFAULT_TOLERANCE_SECONDS, 300)
})
