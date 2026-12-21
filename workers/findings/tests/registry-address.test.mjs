import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AddressError,
  encodePointer,
  decodePointer,
  formatAddress,
  parseAddress,
  normalizeAddress,
} from '../src/registry-address.mjs'

test('encodePointer escapes ~ before / (RFC 6901 order)', () => {
  assert.equal(encodePointer(['a/b', 'c~d']), '/a~1b/c~0d')
  assert.equal(encodePointer([]), '')
  assert.equal(encodePointer(['a', 'b']), '/a/b')
  assert.equal(encodePointer([1, 2]), '/1/2')
})

test('encodePointer encodes a literal ~1 to ~01 and round-trips', () => {
  // A segment that is literally "~1" must encode to "~01" so decode returns "~1".
  assert.equal(encodePointer(['~1']), '/~01')
  assert.deepEqual(decodePointer(encodePointer(['~1'])), ['~1'])
})

test('decodePointer reverses escaping in the right order', () => {
  assert.deepEqual(decodePointer(''), [])
  assert.deepEqual(decodePointer('/a~1b/c~0d'), ['a/b', 'c~d'])
  assert.deepEqual(decodePointer('/~01'), ['~1'])
})

test('decodePointer rejects a pointer without a leading slash', () => {
  assert.throws(() => decodePointer('a/b'), (e) => e instanceof AddressError && e.code === 'pointer_malformed')
})

test('formatAddress builds file/schema/symbol/claim forms', () => {
  assert.equal(formatAddress({ scheme: 'file', target: 'repo/src/a.ts' }), 'file://repo/src/a.ts')
  assert.equal(formatAddress({ scheme: 'file', target: 'repo/src/a.ts', lines: { start: 40, end: 72 } }), 'file://repo/src/a.ts#L40-L72')
  assert.equal(formatAddress({ scheme: 'schema', target: 'board-task', pointer: '/properties/status/enum' }), 'schema://board-task#/properties/status/enum')
  assert.equal(formatAddress({ scheme: 'symbol', target: 'repo/src/a.ts', symbol: 'planNext' }), 'symbol://repo/src/a.ts#planNext')
  assert.equal(formatAddress({ scheme: 'claim', target: '01J8Z' }), 'claim://01J8Z')
})

test('parseAddress parses a line-range address', () => {
  const parsed = parseAddress('file://repo/src/a.ts#L40-L72')
  assert.equal(parsed.scheme, 'file')
  assert.equal(parsed.target, 'repo/src/a.ts')
  assert.deepEqual(parsed.lines, { start: 40, end: 72 })
})

test('parseAddress rejects unknown scheme, empty target, inverted and zero line ranges', () => {
  assert.throws(() => parseAddress('ftp://x'), (e) => e.code === 'scheme_unknown')
  assert.throws(() => parseAddress('file://'), (e) => e.code === 'target_empty')
  assert.throws(() => parseAddress('file://x#L10-L2'), (e) => e.code === 'line_range_inverted')
  assert.throws(() => parseAddress('file://x#L0-L2'), (e) => e.code === 'line_range_invalid')
})

test('normalizeAddress is idempotent', () => {
  const a = 'schema://board-task#/properties/status/enum'
  assert.equal(normalizeAddress(a), a)
  assert.equal(normalizeAddress(normalizeAddress(a)), a)
})

test('AddressError carries its code', () => {
  const error = new AddressError('boom', 'detail')
  assert.equal(error.code, 'boom')
  assert.equal(error.message, 'detail')
})
