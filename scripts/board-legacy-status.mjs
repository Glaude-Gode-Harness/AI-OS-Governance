/**
 * Legacy old-board status mapping into the P1 work-record enums (0025).
 *
 * The archive (P0, migration 0026) keeps the exact original status verbatim.
 * The one-way P1 import uses these lossy mappings; no P1 schema change is
 * needed (0025 stays as applied, 0026 is reserved for the P0 archive schema).
 * Source: P0 baseline state.json 24 projects / 651 tasks / 137 goals.
 */

export const P1_TASK_STATUSES = Object.freeze(['assigned', 'in_progress', 'blocked', 'review', 'done', 'cancelled', 'archived'])
export const P1_GOAL_STATUSES = Object.freeze(['active', 'blocked', 'done', 'cancelled', 'archived'])
export const P1_PROJECT_STATUSES = Object.freeze(['active', 'archived'])

export const LEGACY_TASK_STATUS_MAP = Object.freeze({
  review: 'review',
  in_progress: 'in_progress',
  done: 'done',
  backlog: 'assigned',
  ready: 'assigned',
})

export const LEGACY_GOAL_STATUS_MAP = Object.freeze({
  active: 'active',
  done: 'done',
  planned: 'active',
  at_risk: 'blocked',
})

export const LEGACY_PROJECT_STATUS_MAP = Object.freeze({
  active: 'active',
  archived: 'archived',
})

const MAPS = {
  task: { map: LEGACY_TASK_STATUS_MAP, allowed: P1_TASK_STATUSES },
  goal: { map: LEGACY_GOAL_STATUS_MAP, allowed: P1_GOAL_STATUSES },
  project: { map: LEGACY_PROJECT_STATUS_MAP, allowed: P1_PROJECT_STATUSES },
}

/** Map one legacy status; an unknown legacy status or out-of-enum target is refused. */
export function mapLegacyStatus(kind, status) {
  const spec = MAPS[kind]
  if (!spec) throw new Error(`unknown legacy kind: ${kind}`)
  const mapped = spec.map[status]
  if (!mapped) throw new Error(`unmapped legacy ${kind} status: ${status}`)
  if (!spec.allowed.includes(mapped)) throw new Error(`mapped status not in P1 enum: ${kind} ${status} -> ${mapped}`)
  return mapped
}

/**
 * Map a legacy status-count object (e.g. {review:401, backlog:149, ...}) into
 * mapped counts. Every legacy status must be mapped; returns both the legacy
 * and the mapped totals so a caller can assert they are equal.
 */
export function mapLegacyStatusCounts(kind, counts) {
  if (!counts || typeof counts !== 'object') throw new Error('status counts required')
  const mapped = {}
  let legacyTotal = 0
  let mappedTotal = 0
  for (const [status, count] of Object.entries(counts)) {
    if (!Number.isInteger(count) || count < 0) throw new Error(`invalid count for ${kind} ${status}`)
    const target = mapLegacyStatus(kind, status)
    mapped[target] = (mapped[target] ?? 0) + count
    legacyTotal += count
    mappedTotal += count
  }
  return { kind, legacy: { ...counts }, mapped, legacyTotal, mappedTotal }
}
