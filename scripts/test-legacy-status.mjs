import test from 'node:test'
import assert from 'node:assert/strict'
import {
  LEGACY_TASK_STATUS_MAP, LEGACY_GOAL_STATUS_MAP, LEGACY_PROJECT_STATUS_MAP,
  P1_TASK_STATUSES, P1_GOAL_STATUSES, P1_PROJECT_STATUSES,
  mapLegacyStatus, mapLegacyStatusCounts,
} from './board-legacy-status.mjs'

test('legacy status maps are the agreed P0/P1 contract', () => {
  assert.deepEqual(LEGACY_TASK_STATUS_MAP, {
    review: 'review', in_progress: 'in_progress', done: 'done', backlog: 'assigned', ready: 'assigned',
  })
  assert.deepEqual(LEGACY_GOAL_STATUS_MAP, {
    active: 'active', done: 'done', planned: 'active', at_risk: 'blocked',
  })
  assert.deepEqual(LEGACY_PROJECT_STATUS_MAP, { active: 'active', archived: 'archived' })
})

test('every mapped value is inside the P1 0025 enums', () => {
  for (const value of Object.values(LEGACY_TASK_STATUS_MAP)) assert.ok(P1_TASK_STATUSES.includes(value), value)
  for (const value of Object.values(LEGACY_GOAL_STATUS_MAP)) assert.ok(P1_GOAL_STATUSES.includes(value), value)
  for (const value of Object.values(LEGACY_PROJECT_STATUS_MAP)) assert.ok(P1_PROJECT_STATUSES.includes(value), value)
})

test('baseline counts map with equal totals (24 projects, 651 tasks, 137 goals)', () => {
  const tasks = mapLegacyStatusCounts('task', { review: 401, backlog: 149, in_progress: 45, ready: 36, done: 20 })
  assert.equal(tasks.legacyTotal, 651)
  assert.equal(tasks.mappedTotal, 651)
  assert.deepEqual(tasks.mapped, { review: 401, assigned: 185, in_progress: 45, done: 20 })

  const goals = mapLegacyStatusCounts('goal', { active: 127, planned: 5, done: 4, at_risk: 1 })
  assert.equal(goals.legacyTotal, 137)
  assert.equal(goals.mappedTotal, 137)
  assert.deepEqual(goals.mapped, { active: 132, done: 4, blocked: 1 })

  const projects = mapLegacyStatusCounts('project', { active: 15, archived: 9 })
  assert.equal(projects.legacyTotal, 24)
  assert.equal(projects.mappedTotal, 24)
  assert.deepEqual(projects.mapped, { active: 15, archived: 9 })
})

test('unknown legacy statuses and invalid counts are refused', () => {
  assert.throws(() => mapLegacyStatus('task', 'paused'), /unmapped legacy task status: paused/)
  assert.throws(() => mapLegacyStatus('goal', 'on_hold'), /unmapped legacy goal status: on_hold/)
  assert.throws(() => mapLegacyStatus('goal', 'backlog'), /unmapped legacy goal status: backlog/)
  assert.throws(() => mapLegacyStatus('other', 'active'), /unknown legacy kind: other/)
  assert.throws(() => mapLegacyStatusCounts('task', { review: -1 }), /invalid count/)
  assert.throws(() => mapLegacyStatusCounts('task', { review: 1.5 }), /invalid count/)
})
