import test from 'node:test'
import assert from 'node:assert/strict'
import { createTtlCache } from '../src/read-cache.mjs'

test('read cache coalesces concurrent loads for the same key', async () => {
  let calls = 0
  const cache = createTtlCache({ ttlMs: 1000, now: () => 0 })
  const load = async () => {
    calls += 1
    await Promise.resolve()
    return 42
  }
  const [a, b] = await Promise.all([cache.get('config:x', load), cache.get('config:x', load)])
  assert.equal(a, 42)
  assert.equal(b, 42)
  assert.equal(calls, 1)
})

test('read cache serves a hit until its TTL expires, then reloads', async () => {
  let clock = 0
  let calls = 0
  const cache = createTtlCache({ ttlMs: 100, now: () => clock })
  const load = async () => { calls += 1; return calls }
  assert.equal(await cache.get('k', load), 1)
  clock = 99
  assert.equal(await cache.get('k', load), 1)
  clock = 100
  assert.equal(await cache.get('k', load), 2)
})

test('clear prevents an in-flight load from writing a stale value back', async () => {
  let release
  const pendingValue = new Promise((resolve) => { release = resolve })
  let loads = 0
  const cache = createTtlCache({ ttlMs: 1000, now: () => 0 })
  const pending = cache.get('k', async () => { loads += 1; return pendingValue })
  cache.clear()
  release('stale')
  assert.equal(await pending, 'stale')
  assert.equal(await cache.get('k', async () => 'fresh'), 'fresh')
  assert.equal(loads, 1)
})

test('read cache keeps its entry count bounded', () => {
  const cache = createTtlCache({ ttlMs: 1000, maxEntries: 2, now: () => 0 })
  cache.set('a', 1)
  cache.set('b', 2)
  cache.set('c', 3)
  assert.equal(cache.size(), 2)
})
