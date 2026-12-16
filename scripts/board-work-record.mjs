/**
 * P1 board work-record reuse mapping and backfill plan.
 *
 * Pure functions only: no I/O, no D1 calls. The migration is
 * db/0025_work_record.sql. task.id = planning_assignments.id and
 * deliverable.id = planning_artifacts.id (board-plan-reuse-mapping-20261215).
 */
import { createHash } from 'node:crypto'

export const ASSIGNMENT_STATUS_MAP = Object.freeze({
  assigned: 'assigned',
  in_progress: 'in_progress',
  blocked: 'blocked',
  submitted: 'review',
  completed: 'done',
})

export const ARTIFACT_STATUS_MAP = Object.freeze({
  draft: 'draft',
  submitted: 'submitted',
  approved: 'approved',
  rejected: 'rejected',
})

export const LEGACY_PROJECT = Object.freeze({
  id: 'proj-race-team',
  name: 'Race Team',
  slug: 'race-team',
  description: 'Legacy project for records backfilled from planning_assignments and planning_artifacts.',
  owner: 'rt/owner',
})

export function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex')
}

function jsonText(value) {
  return typeof value === 'string' ? value : JSON.stringify(value ?? null)
}

function parseJsonOrError(value, field, errors, id) {
  try {
    JSON.parse(typeof value === 'string' ? value : JSON.stringify(value ?? null))
    return true
  } catch {
    errors.push(`invalid JSON in ${field} for ${id}`)
    return false
  }
}

export function artifactDigest(artifact) {
  return sha256Hex(JSON.stringify([
    artifact.id ?? null, artifact.body_md ?? null, artifact.structured ?? null, artifact.author_session ?? null,
  ]))
}

export function mapAssignment(a, projectId = LEGACY_PROJECT.id) {
  return {
    id: a.id,
    project_id: projectId,
    title: a.title,
    brief: a.brief ?? '',
    role: a.role ?? '',
    role_id: a.role_id ?? null,
    role_version: a.role_version ?? null,
    inputs_json: jsonText(a.inputs),
    goal_text: a.goal ?? null,
    tasks_json: jsonText(a.tasks),
    acceptance: a.acceptance ?? null,
    fallback: a.fallback ?? null,
    owner_session: a.owner_session ?? null,
    status: ASSIGNMENT_STATUS_MAP[a.status],
    dependencies_json: jsonText(a.depends_on),
    created_at: a.created_at,
    updated_at: a.updated_at,
    submitted_at: a.submitted_at ?? null,
  }
}

export function mapArtifact(p) {
  return {
    id: p.id,
    task_id: p.assignment_id,
    parent_id: p.parent_id ?? null,
    kind: p.kind,
    author_session: p.author_session,
    title: p.title,
    body_md: p.body_md ?? '',
    structured_json: jsonText(p.structured),
    status: ARTIFACT_STATUS_MAP[p.status],
    created_at: p.created_at,
    updated_at: p.updated_at,
  }
}

export function mapEvidence(p, now) {
  return {
    id: `ev_${p.id}`,
    task_id: p.assignment_id,
    deliverable_id: p.id,
    kind: `deliverable:${p.kind}`,
    path: `artifact:${p.id}`,
    digest: artifactDigest(p),
    produced_by: p.author_session,
    produced_at: p.created_at,
    verification: 'unverified',
    created_at: now,
  }
}

/**
 * Stable topological order for deliverables so every parent_id is inserted
 * before its children (FK deliverable.parent_id -> deliverable.id). Among
 * currently-ready rows the snapshot order is preserved, so the output is
 * deterministic. Missing parents and cycles are validation errors.
 */
export function orderDeliverables(deliverables) {
  const errors = []
  const byId = new Map(deliverables.map((d) => [d.id, d]))
  const index = new Map(deliverables.map((d, i) => [d.id, i]))
  for (const d of deliverables) {
    if (d.parent_id != null && !byId.has(d.parent_id)) {
      errors.push(`unmapped deliverable parent: ${d.id} -> ${d.parent_id} not found`)
    }
  }
  if (errors.length) return { ok: false, errors, ordered: deliverables }

  const children = new Map()
  const indegree = new Map()
  for (const d of deliverables) {
    indegree.set(d.id, d.parent_id != null ? 1 : 0)
    if (d.parent_id != null) {
      if (!children.has(d.parent_id)) children.set(d.parent_id, [])
      children.get(d.parent_id).push(d.id)
    }
  }
  const ready = deliverables.filter((d) => indegree.get(d.id) === 0).map((d) => d.id)
  const ordered = []
  while (ready.length) {
    ready.sort((a, b) => index.get(a) - index.get(b))
    const id = ready.shift()
    ordered.push(byId.get(id))
    for (const child of children.get(id) ?? []) {
      indegree.set(child, indegree.get(child) - 1)
      if (indegree.get(child) === 0) ready.push(child)
    }
  }
  if (ordered.length !== deliverables.length) {
    return { ok: false, errors: ['cyclic deliverable parent reference'], ordered }
  }
  return { ok: true, errors: [], ordered }
}

function countBy(rows, key) {
  const out = {}
  for (const row of rows) out[row[key]] = (out[row[key]] ?? 0) + 1
  return out
}

/**
 * Validate and build the backfill plan from snapshot rows.
 * Returns { ok, errors, project, tasks, deliverables, evidence, summary }.
 */
export function buildBackfill(assignments, artifacts, { now = new Date().toISOString() } = {}) {
  const errors = []
  if (!Array.isArray(assignments)) errors.push('assignments must be an array')
  if (!Array.isArray(artifacts)) errors.push('artifacts must be an array')
  if (errors.length) return { ok: false, errors, tasks: [], deliverables: [], evidence: [] }

  const assignmentIds = new Set()
  const taskStatusById = new Map()
  const tasks = []
  for (const a of assignments) {
    if (!a || typeof a.id !== 'string' || !a.id) { errors.push('assignment without id'); continue }
    if (assignmentIds.has(a.id)) errors.push(`duplicate assignment id: ${a.id}`)
    assignmentIds.add(a.id)
    const mapped = ASSIGNMENT_STATUS_MAP[a.status]
    if (!mapped) { errors.push(`invalid assignment status: ${a.id} -> ${a.status}`); continue }
    if (!a.title) errors.push(`assignment missing title: ${a.id}`)
    parseJsonOrError(a.inputs, 'inputs', errors, a.id)
    parseJsonOrError(a.tasks, 'tasks', errors, a.id)
    parseJsonOrError(a.depends_on, 'depends_on', errors, a.id)
    const row = mapAssignment(a)
    row.status = mapped
    tasks.push(row)
    taskStatusById.set(a.id, mapped)
  }

  const artifactIds = new Set()
  const deliverableIdsByTask = new Map()
  const deliverables = []
  const evidence = []
  for (const p of artifacts) {
    if (!p || typeof p.id !== 'string' || !p.id) { errors.push('artifact without id'); continue }
    if (artifactIds.has(p.id)) errors.push(`duplicate artifact id: ${p.id}`)
    artifactIds.add(p.id)
    if (!ARTIFACT_STATUS_MAP[p.status]) { errors.push(`invalid artifact status: ${p.id} -> ${p.status}`); continue }
    if (!assignmentIds.has(p.assignment_id)) { errors.push(`unmapped deliverable: ${p.id} -> assignment ${p.assignment_id} not found`); continue }
    const deliverable = mapArtifact(p)
    deliverables.push(deliverable)
    if (!deliverableIdsByTask.has(p.assignment_id)) deliverableIdsByTask.set(p.assignment_id, [])
    deliverableIdsByTask.get(p.assignment_id).push(p.id)
    evidence.push(mapEvidence(p, now))
  }

  for (const [id, status] of taskStatusById) {
    if (status === 'done' && !(deliverableIdsByTask.get(id)?.length > 0)) {
      errors.push(`done task without evidence: ${id}`)
    }
  }

  const ordered = orderDeliverables(deliverables)
  if (!ordered.ok) errors.push(...ordered.errors)

  if (errors.length) return { ok: false, errors, tasks, deliverables: ordered.ordered, evidence }

  const summary = {
    asOf: now,
    project: 1,
    assignments: assignments.length,
    artifacts: artifacts.length,
    tasks: tasks.length,
    deliverables: deliverables.length,
    evidence: evidence.length,
    taskByStatus: countBy(tasks, 'status'),
    deliverableByStatus: countBy(deliverables, 'status'),
    deliverableOrder: 'parent-before-child',
  }
  return { ok: true, errors: [], project: { ...LEGACY_PROJECT }, tasks, deliverables: ordered.ordered, evidence, summary }
}

/**
 * SQL statements for the backfill. Upsert-only: ON CONFLICT(id) DO NOTHING, no
 * delete, no overwrite. Done tasks are inserted as 'review', receive their
 * derived evidence, then transition review -> done (revision 1 -> 2).
 * Rerunning the statements adds 0 rows and writes 0 extra audit events.
 */
export function backfillStatements(plan) {
  const statements = []
  const ins = (table, columns) => `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) ON CONFLICT(id) DO NOTHING`
  const pushRows = (table, columns, rows) => {
    const sql = ins(table, columns)
    for (const row of rows) statements.push({ sql, params: columns.map((c) => row[c]) })
  }

  statements.push({
    sql: ins('project', ['id', 'name', 'slug', 'description', 'owner', 'status', 'revision', 'created_at', 'updated_at']),
    params: [plan.project.id, plan.project.name, plan.project.slug, plan.project.description, plan.project.owner, 'active', 1, plan.summary.asOf, plan.summary.asOf],
  })
  pushRows('task', ['id', 'project_id', 'title', 'brief', 'role', 'role_id', 'role_version', 'inputs_json', 'goal_text', 'tasks_json', 'acceptance', 'fallback', 'owner_session', 'status', 'dependencies_json', 'revision', 'created_at', 'updated_at', 'submitted_at'],
    plan.tasks.map((t) => ({ ...t, status: t.status === 'done' ? 'review' : t.status, revision: 1 })))
  pushRows('deliverable', ['id', 'task_id', 'parent_id', 'kind', 'author_session', 'title', 'body_md', 'structured_json', 'status', 'revision', 'created_at', 'updated_at'],
    plan.deliverables.map((d) => ({ ...d, revision: 1 })))
  pushRows('evidence', ['id', 'task_id', 'deliverable_id', 'kind', 'path', 'digest', 'produced_by', 'produced_at', 'verification', 'created_at'],
    plan.evidence)
  for (const t of plan.tasks.filter((t) => t.status === 'done')) {
    statements.push({
      sql: "UPDATE task SET status = 'done', done_at = ?, revision = revision + 1 WHERE id = ? AND status = 'review'",
      params: [t.submitted_at ?? t.updated_at, t.id],
    })
  }
  return statements
}
