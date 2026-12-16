/**
 * P0 one-way import: archived old-board rows -> P1 work-record tables.
 *
 * Pure functions only: no I/O, no D1 calls. The archive rows keep the exact
 * legacy status; this mapper applies scripts/board-legacy-status.mjs on the
 * one-way import. Done tasks need P1 evidence, so they are inserted as review,
 * given one unverified legacy evidence row, then transitioned review -> done.
 */
import { createHash } from 'node:crypto'
import { mapLegacyStatus } from './board-legacy-status.mjs'

export const LEGACY_IMPORT_OWNER = 'legacy-old-board'
export const LEGACY_TASK_EVIDENCE_KIND = 'legacy:old-board:task'

function sha256Hex(value) {
  return createHash('sha256').update(Buffer.isBuffer(value) ? value : String(value)).digest('hex')
}

function requireArray(value, label) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`)
  return value
}

function parsePayload(row, label, errors) {
  try {
    return JSON.parse(row.payload_json)
  } catch {
    errors.push(`invalid payload_json for ${label}`)
    return null
  }
}

function countBy(rows, key) {
  const out = {}
  for (const row of rows) out[row[key]] = (out[row[key]] ?? 0) + 1
  return out
}

function safeMap(kind, status, id, errors) {
  try {
    return mapLegacyStatus(kind, status)
  } catch (error) {
    errors.push(`${id}: ${error.message}`)
    return null
  }
}

function statementsFor(table, columns, rows, { conflict = true } = {}) {
  const suffix = conflict ? ' ON CONFLICT(id) DO NOTHING' : ''
  const sql = `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})${suffix}`
  return rows.map((row) => ({ sql, params: columns.map((column) => row[column]) }))
}

export function buildLegacyImportPlan({
  snapshotId,
  asOf,
  projects,
  tasks,
  goals,
  existing = {},
}) {
  const errors = []
  if (typeof snapshotId !== 'string' || !/^bas_[A-Za-z0-9TZ._-]+$/.test(snapshotId)) {
    errors.push('snapshotId must start with bas_')
  }
  if (!Number.isFinite(Date.parse(asOf))) errors.push('asOf must be an ISO instant')
  requireArray(projects, 'projects')
  requireArray(tasks, 'tasks')
  requireArray(goals, 'goals')
  const existingProjectSlugs = new Map((existing.projects ?? []).map((project) => [project.slug, project.id]))
  const existingProjectIds = new Set((existing.projects ?? []).map((project) => project.id))
  const existingTaskIds = new Set(existing.tasks ?? [])
  const existingGoalIds = new Set(existing.goals ?? [])

  const projectById = new Map()
  const projectRows = []
  for (const row of projects) {
    if (!row?.project_id) { errors.push('archive project without project_id'); continue }
    if (projectById.has(row.project_id)) errors.push(`duplicate archive project: ${row.project_id}`)
    projectById.set(row.project_id, row)
    const payload = parsePayload(row, `project ${row.project_id}`, errors)
    if (!payload) continue
    const status = safeMap('project', row.status, `project ${row.project_id}`, errors)
    if (!status) continue
    const slug = String(row.project_id).toLowerCase()
    const slugOwner = existingProjectSlugs.get(slug)
    if (slugOwner && slugOwner !== row.project_id) errors.push(`project slug collision: ${slug}`)
    const createdAt = payload.createdAt ?? payload.updatedAt ?? asOf
    const updatedAt = payload.updatedAt ?? payload.createdAt ?? asOf
    projectRows.push({
      id: row.project_id,
      name: row.name ?? payload.name ?? row.project_id,
      slug,
      description: payload.description ?? null,
      owner: payload.owner ?? LEGACY_IMPORT_OWNER,
      status,
      archived_at: status === 'archived' ? (payload.updatedAt ?? payload.createdAt ?? asOf) : null,
      archive_reason: status === 'archived' ? 'archived on old board (P0 import)' : null,
      revision: 1,
      created_at: createdAt,
      updated_at: updatedAt,
    })
  }

  const goalById = new Map()
  const goalRows = []
  for (const row of goals) {
    if (!row?.goal_id) { errors.push('archive goal without goal_id'); continue }
    if (goalById.has(row.goal_id)) errors.push(`duplicate archive goal: ${row.goal_id}`)
    goalById.set(row.goal_id, row)
    if (!projectById.has(row.project_id)) errors.push(`goal ${row.goal_id} references unknown project ${row.project_id}`)
    const payload = parsePayload(row, `goal ${row.goal_id}`, errors)
    if (!payload) continue
    const status = safeMap('goal', row.status, `goal ${row.goal_id}`, errors)
    if (!status) continue
    goalRows.push({
      id: row.goal_id,
      project_id: row.project_id,
      parent_goal_id: null,
      title: row.title ?? payload.title ?? row.goal_id,
      description: payload.detail ?? null,
      status,
      revision: 1,
      created_at: payload.createdAt ?? payload.updatedAt ?? asOf,
      updated_at: payload.updatedAt ?? payload.createdAt ?? asOf,
    })
  }

  const taskRows = []
  const evidenceRows = []
  const doneTaskRows = []
  for (const row of tasks) {
    if (!row?.task_id) { errors.push('archive task without task_id'); continue }
    if (!projectById.has(row.project_id)) errors.push(`task ${row.task_id} references unknown project ${row.project_id}`)
    if (row.goal_id && !goalById.has(row.goal_id)) errors.push(`task ${row.task_id} references unknown goal ${row.goal_id}`)
    const payload = parsePayload(row, `task ${row.task_id}`, errors)
    if (!payload) continue
    if (payload.parentId || payload.parentTaskId) errors.push(`task ${row.task_id}: legacy parent task is not mapped`)
    const mappedStatus = safeMap('task', row.status, `task ${row.task_id}`, errors)
    if (!mappedStatus) continue
    const createdAt = payload.createdAt ?? payload.updatedAt ?? asOf
    const updatedAt = payload.updatedAt ?? payload.createdAt ?? asOf
    taskRows.push({
      id: row.task_id,
      project_id: row.project_id,
      goal_id: row.goal_id ?? null,
      parent_task_id: null,
      stage_id: null,
      title: row.title ?? payload.title ?? row.task_id,
      brief: payload.detail ?? '',
      role: '',
      role_id: null,
      role_version: null,
      inputs_json: '[]',
      goal_text: null,
      tasks_json: '[]',
      acceptance: null,
      fallback: null,
      owner_session: payload.owner ?? null,
      status: mappedStatus === 'done' ? 'review' : mappedStatus,
      dependencies_json: '[]',
      revision: 1,
      created_at: createdAt,
      updated_at: updatedAt,
      submitted_at: null,
      done_at: null,
    })
    if (mappedStatus === 'done') {
      const payloadDigest = sha256Hex(row.payload_json)
      if (row.row_sha256 && row.row_sha256 !== payloadDigest) {
        errors.push(`task ${row.task_id}: archived payload digest mismatch`)
        continue
      }
      doneTaskRows.push({ task_id: row.task_id, done_at: updatedAt })
      evidenceRows.push({
        id: `ev_legacy_task_${row.task_id}`,
        task_id: row.task_id,
        goal_id: row.goal_id ?? null,
        deliverable_id: null,
        kind: LEGACY_TASK_EVIDENCE_KIND,
        path: `archive:${snapshotId}/task/${row.task_id}`,
        digest: payloadDigest,
        produced_by: LEGACY_IMPORT_OWNER,
        produced_at: updatedAt,
        verification: 'unverified',
        created_at: asOf,
      })
    }
  }

  if (errors.length) return { ok: false, errors, projects: [], goals: [], tasks: [], evidence: [], statements: [] }

  const statements = [
    ...statementsFor('project', ['id', 'name', 'slug', 'description', 'owner', 'status', 'archived_at', 'archive_reason', 'revision', 'created_at', 'updated_at'], projectRows),
    ...statementsFor('goal', ['id', 'project_id', 'parent_goal_id', 'title', 'description', 'status', 'revision', 'created_at', 'updated_at'], goalRows),
    ...statementsFor('task', ['id', 'project_id', 'goal_id', 'parent_task_id', 'stage_id', 'title', 'brief', 'role', 'role_id', 'role_version', 'inputs_json', 'goal_text', 'tasks_json', 'acceptance', 'fallback', 'owner_session', 'status', 'dependencies_json', 'revision', 'created_at', 'updated_at', 'submitted_at', 'done_at'], taskRows),
    ...statementsFor('evidence', ['id', 'task_id', 'goal_id', 'deliverable_id', 'kind', 'path', 'digest', 'produced_by', 'produced_at', 'verification', 'created_at'], evidenceRows),
  ]
  for (const done of doneTaskRows) {
    statements.push({
      sql: "UPDATE task SET status = 'done', done_at = ?, revision = revision + 1 WHERE id = ? AND status = 'review' AND revision = 1",
      params: [done.done_at, done.task_id],
    })
  }

  const importedProjectCount = projectRows.filter((row) => !existingProjectIds.has(row.id)).length
  const importedTaskCount = taskRows.filter((row) => !existingTaskIds.has(row.id)).length
  const importedGoalCount = goalRows.filter((row) => !existingGoalIds.has(row.id)).length
  return {
    ok: true,
    errors: [],
    projects: projectRows,
    goals: goalRows,
    tasks: taskRows,
    evidence: evidenceRows,
    doneTasks: doneTaskRows,
    statements,
    summary: {
      snapshotId,
      asOf,
      source: {
        projects: projects.length,
        tasks: tasks.length,
        goals: goals.length,
        projectStatus: countBy(projectRows, 'status'),
        rawTaskStatus: countBy(tasks, 'status'),
        rawGoalStatus: countBy(goals, 'status'),
      },
      mapped: {
        projects: countBy(projectRows, 'status'),
        tasks: countBy(taskRows.map((row) => ({ ...row, finalStatus: row.status === 'review' && doneTaskRows.some((done) => done.task_id === row.id) ? 'done' : row.status })), 'finalStatus'),
        goals: countBy(goalRows, 'status'),
      },
      expectedAdded: { projects: importedProjectCount, tasks: importedTaskCount, goals: importedGoalCount, evidence: evidenceRows.length },
      statements: statements.length,
    },
  }
}
