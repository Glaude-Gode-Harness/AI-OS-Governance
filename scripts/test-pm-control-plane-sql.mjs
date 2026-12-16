import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const ROOT = new URL('..', import.meta.url).pathname
const ORDER = [
  'db/0025_work_record.sql',
  'db/0027_board_automation.sql',
  'db/0028_repo_authority.sql',
  'db/0029_board_automation_activation.sql',
  'db/0031_approval_routing.sql',
  'db/0032_approval_routing_plan_delegation.sql',
]
const PM = readFileSync(`${ROOT}db/0033_pm_control_plane.sql`, 'utf8')
const BASE = ORDER.map((file) => readFileSync(`${ROOT}${file}`, 'utf8'))
const at = '2026-12-16T20:00:00.000Z'
const HEX = 'a'.repeat(64)

/** Apply 0025+0027+0028+0029+0031+0032+0033 in order. `rows` inserts legacy rows before 0033. */
function makeDb({ rows = false } = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  for (const sql of BASE) db.exec(sql)
  if (rows) {
    db.prepare("INSERT INTO project (id, name, slug, owner, revision, created_at, updated_at) VALUES ('proj-race-team','Race Team','race-team','rt/owner',1,?,?)").run(at, at)
    db.prepare("INSERT INTO goal (id, project_id, title, status, revision, created_at, updated_at) VALUES ('G-1','proj-race-team','Legacy goal','active',1,?,?)").run(at, at)
    db.prepare("INSERT INTO task (id, project_id, goal_id, title, role, status, owner_session, revision, created_at, updated_at) VALUES ('T-1','proj-race-team','G-1','Legacy task','lead','assigned','session-1',1,?,?)").run(at, at)
  }
  db.exec(PM)
  return db
}

const tables = (db, names) => db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN (${names.map(() => '?').join(',')}) ORDER BY name`).all(...names).map((r) => r.name)
const cols = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name)

test('0033 applies cleanly over 0025+0027+0028+0029+0031+0032 and adds all new tables + timeline columns', () => {
  const db = makeDb()
  assert.deepEqual(tables(db, ['project_focus', 'velocity_setting', 'velocity_sample', 'agent_session', 'agent_command', 'claim', 'claim_evidence', 'knowledge_link', 'reward_event']), [
    'agent_command', 'agent_session', 'claim', 'claim_evidence', 'knowledge_link', 'project_focus', 'reward_event', 'velocity_sample', 'velocity_setting',
  ])
  for (const col of ['target_at', 'started_at', 'completed_at', 'success_criteria_json']) assert.ok(cols(db, 'goal').includes(col), `goal.${col}`)
  for (const col of ['due_at', 'started_at', 'acceptance_json', 'knowledge_refs_json']) assert.ok(cols(db, 'task').includes(col), `task.${col}`)
  // Existing 0025/0027/0028/0029/0031/0032 objects survive.
  for (const trigger of ['trg_task_transition_guard', 'trg_task_done_requires_evidence_update', 'trg_task_revision_bump', 'trg_p2_task_created_event', 'trg_task_binding_project_guard', 'trg_approval_request_final', 'trg_approval_routing_policy_activation_owner']) {
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name=?").get(trigger), trigger)
  }
})

test('existing goal/task rows are unchanged and receive the timeline defaults', () => {
  const db = makeDb({ rows: true })
  const goal = { ...db.prepare("SELECT * FROM goal WHERE id='G-1'").get() }
  assert.equal(goal.title, 'Legacy goal')
  assert.equal(goal.status, 'active')
  assert.equal(goal.target_at, null)
  assert.equal(goal.started_at, null)
  assert.equal(goal.completed_at, null)
  assert.equal(goal.success_criteria_json, '[]')
  const task = { ...db.prepare("SELECT * FROM task WHERE id='T-1'").get() }
  assert.equal(task.status, 'assigned')
  assert.equal(task.owner_session, 'session-1')
  assert.equal(task.due_at, null)
  assert.equal(task.started_at, null)
  assert.equal(task.acceptance_json, '[]')
  assert.equal(task.knowledge_refs_json, '[]')
  // Existing triggers still fire on the extended rows.
  db.prepare("UPDATE task SET status='in_progress', revision=revision+1, updated_at=? WHERE id='T-1'").run(at)
  assert.equal(db.prepare("SELECT status FROM task WHERE id='T-1'").get().status, 'in_progress')
  assert.throws(() => db.prepare("UPDATE task SET status='done', revision=revision+1, updated_at=? WHERE id='T-1'").run(at), /done requires evidence|invalid task transition/)
})

test('velocity seed: owner-requested proj-race-team setting only; no samples or other rows seeded', () => {
  const db = makeDb()
  const rows = db.prepare('SELECT * FROM velocity_setting').all()
  assert.equal(rows.length, 1)
  const seed = rows[0]
  assert.equal(seed.project_id, 'proj-race-team')
  assert.equal(seed.max_agents, 8)
  assert.equal(seed.target_average_agents, 6)
  assert.equal(seed.target_utilization, 0.75)
  assert.equal(seed.measurement_window_seconds, 3600)
  assert.equal(seed.capacity_source, 'owner-2026-12-16')
  assert.equal(seed.set_by, 'rt/owner')
  assert.equal(seed.revision, 1)
  for (const table of ['velocity_sample', 'agent_session', 'agent_command', 'claim', 'claim_evidence', 'knowledge_link', 'reward_event', 'project_focus']) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, `${table} has no seed rows`)
  }
})

test('velocity_setting: CHECK bounds, revision bump, update allowed with revision+1', () => {
  const db = makeDb()
  const ins = db.prepare(`INSERT INTO velocity_setting (project_id, max_agents, target_average_agents, target_utilization, measurement_window_seconds, single_thread_reason, capacity_source, set_by, set_at, revision)
    VALUES (?,?,?,?,?,?,?,?,?,1)`)
  assert.throws(() => ins.run('p-bad', 17, 6, 0.75, 3600, null, 'owner', 'x', at), /CHECK/)
  assert.throws(() => ins.run('p-bad', 8, 9, 0.75, 3600, null, 'owner', 'x', at), /CHECK/)
  assert.throws(() => ins.run('p-bad', 8, 6, 1.5, 3600, null, 'owner', 'x', at), /CHECK/)
  assert.throws(() => ins.run('p-bad', 8, 6, 0.75, 59, null, 'owner', 'x', at), /CHECK/)
  assert.throws(() => db.prepare("UPDATE velocity_setting SET max_agents=9 WHERE project_id='proj-race-team'").run(), /revision must increment by 1/)
  db.prepare("UPDATE velocity_setting SET max_agents=8, target_average_agents=5.5, target_utilization=0.8, measurement_window_seconds=1800, capacity_source='rt/owner', set_by='rt/owner', set_at=?, revision=revision+1 WHERE project_id='proj-race-team'").run(at)
  const row = db.prepare("SELECT * FROM velocity_setting WHERE project_id='proj-race-team'").get()
  assert.equal(row.target_average_agents, 5.5)
  assert.equal(row.revision, 2)
})

test('velocity_sample: append-only, numeric/JSON checks, AUTOINCREMENT ids', () => {
  const db = makeDb()
  const ins = db.prepare("INSERT INTO velocity_sample (project_id, sampled_at, running_agents, seats_json, source, created_at) VALUES (?,?,?,?,?,?)")
  ins.run('proj-race-team', at, 3, '[{"sessionId":"s1","effectiveStatus":"running"}]', 'host', at)
  const row = db.prepare('SELECT * FROM velocity_sample').get()
  assert.equal(row.running_agents, 3)
  assert.equal(row.source, 'host')
  assert.throws(() => ins.run('proj-race-team', at, -1, '[]', 'host', at), /CHECK/)
  assert.throws(() => ins.run('proj-race-team', at, 1, 'not-json', 'host', at), /CHECK/)
  assert.throws(() => db.prepare("UPDATE velocity_sample SET running_agents=9 WHERE id=?").run(row.id), /append-only/)
  assert.throws(() => db.prepare('DELETE FROM velocity_sample WHERE id=?').run(row.id), /append-only/)
})

test('project_focus: FK project, stage check, JSON checks, CAS revision, board_event focus_set trigger', () => {
  const db = makeDb({ rows: true })
  const ins = db.prepare(`INSERT INTO project_focus (project_id, objective, stage, active_goal_id, success_criteria_json, knowledge_refs_json, set_by, set_at, revision)
    VALUES (?,?,?,?,?,?,?,?,1)`)
  assert.throws(() => ins.run('missing', 'Objective', 'idea', null, '[]', '[]', 'rt/owner', at), /FOREIGN KEY/)
  assert.throws(() => ins.run('proj-race-team', 'Objective', 'invalid', null, '[]', '[]', 'rt/owner', at), /CHECK/)
  assert.throws(() => ins.run('proj-race-team', 'Objective', 'idea', 'G-missing', '[]', '[]', 'rt/owner', at), /FOREIGN KEY/)
  assert.throws(() => ins.run('proj-race-team', 'Objective', 'idea', 'G-1', 'not-json', '[]', 'rt/owner', at), /CHECK/)
  ins.run('proj-race-team', 'Ship the governed PM control plane', 'build', 'G-1', '["migration applies"]', '["node-1"]', 'rt/owner', at)
  const focus = db.prepare("SELECT * FROM project_focus WHERE project_id='proj-race-team'").get()
  assert.equal(focus.stage, 'build')
  assert.equal(focus.revision, 1)

  const events = db.prepare("SELECT * FROM board_event WHERE entity_type='project' AND entity_id='proj-race-team' AND event_type='focus_set' ORDER BY seq").all()
  assert.equal(events.length, 1)
  assert.equal(events[0].actor, 'rt/owner')
  assert.equal(events[0].revision_before, null)
  assert.equal(events[0].revision_after, 1)
  assert.equal(JSON.parse(events[0].after_json).stage, 'build')

  assert.throws(() => db.prepare("UPDATE project_focus SET stage='review', set_at=? WHERE project_id='proj-race-team'").run(at), /revision must increment by 1/)
  db.prepare("UPDATE project_focus SET stage='review', set_at=?, set_by='rt/owner', revision=revision+1 WHERE project_id='proj-race-team'").run(at)
  assert.equal(db.prepare("SELECT stage, revision FROM project_focus WHERE project_id='proj-race-team'").get().revision, 2)
  const after = db.prepare("SELECT * FROM board_event WHERE entity_type='project' AND event_type='focus_set' ORDER BY seq").all()
  assert.equal(after.length, 2)
  assert.equal(after[1].revision_before, 1)
  assert.equal(after[1].revision_after, 2)
  assert.equal(JSON.parse(after[1].before_json).stage, 'build')
  assert.equal(JSON.parse(after[1].after_json).stage, 'review')
})

test('agent_session: defaults, control/observed checks, revision bump; pause/wake update path', () => {
  const db = makeDb({ rows: true })
  const ins = db.prepare(`INSERT INTO agent_session (session_id, agent_id, role_id, project_id, task_id, updated_at, updated_by)
    VALUES (?,?,?,?,?,?,?)`)
  ins.run('sess-1', 'agent-1', 'rt/coder', 'proj-race-team', 'T-1', at, 'host')
  const seat = db.prepare("SELECT * FROM agent_session WHERE session_id='sess-1'").get()
  assert.equal(seat.control_state, 'active')
  assert.equal(seat.observed_status, 'offline')
  assert.equal(seat.revision, 1)
  assert.equal(seat.metadata_json, '{}')
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM agent_session WHERE session_id='sess-1'").get().n, 1)
  assert.throws(() => ins.run('sess-1', null, 'rt/coder', 'proj-race-team', null, at, 'host'), /UNIQUE/)
  assert.throws(() => db.prepare("INSERT INTO agent_session (session_id, role_id, project_id, control_state, updated_at, updated_by) VALUES ('sess-bad','rt/coder','proj-race-team','bogus',?,?)").run(at, 'host'), /CHECK/)
  assert.throws(() => db.prepare("UPDATE agent_session SET control_state='paused' WHERE session_id='sess-1'").run(), /revision must increment by 1/)
  db.prepare("UPDATE agent_session SET control_state='paused', paused_at=?, pause_reason='owner pause', paused_by='rt/owner', updated_at=?, updated_by='rt/owner', revision=revision+1 WHERE session_id='sess-1'").run(at, at)
  assert.equal(db.prepare("SELECT control_state, paused_by, revision FROM agent_session WHERE session_id='sess-1'").get().control_state, 'paused')
  // Observed status can still move while paused; effective status is derived by the API.
  db.prepare("UPDATE agent_session SET observed_status='offline', last_seen_at=?, updated_at=?, updated_by='host', revision=revision+1 WHERE session_id='sess-1'").run(at, at)
  assert.equal(db.prepare("SELECT revision FROM agent_session WHERE session_id='sess-1'").get().revision, 3)
  assert.throws(() => db.prepare("UPDATE agent_session SET observed_status='weird', revision=revision+1 WHERE session_id='sess-1'").run(), /CHECK/)
})

test('agent_command: pending start, immutable identity, final receipt, completed_at required, no delete', () => {
  const db = makeDb()
  const ins = db.prepare(`INSERT INTO agent_command (id, session_id, command, payload_json, status, requested_by, requested_at, completed_at, result_json, error)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
  assert.throws(() => ins.run('cmd-bad', 'sess-1', 'pause', '{}', 'completed', 'rt/owner', at, at, '{}', null), /must start pending/)
  assert.throws(() => ins.run('cmd-bad', 'sess-1', 'restart', '{}', 'pending', 'rt/owner', at, null, null, null), /CHECK/)
  assert.throws(() => ins.run('cmd-bad', 'sess-1', 'pause', 'not-json', 'pending', 'rt/owner', at, null, null, null), /CHECK/)
  ins.run('cmd-1', 'sess-1', 'pause', '{"reason":"owner"}', 'pending', 'rt/owner', at, null, null, null)

  assert.throws(() => db.prepare("UPDATE agent_command SET command='wake' WHERE id='cmd-1'").run(), /identity is immutable/)
  assert.throws(() => db.prepare("UPDATE agent_command SET status='completed' WHERE id='cmd-1'").run(), /requires completed_at/)
  db.prepare("UPDATE agent_command SET status='completed', completed_at=?, result_json='{\"executed\":true}', error=NULL WHERE id='cmd-1'").run(at)
  const done = db.prepare("SELECT * FROM agent_command WHERE id='cmd-1'").get()
  assert.equal(done.status, 'completed')
  assert.equal(JSON.parse(done.result_json).executed, true)
  assert.throws(() => db.prepare("UPDATE agent_command SET status='failed', error='late' WHERE id='cmd-1'").run(), /receipt is final/)
  assert.throws(() => db.prepare("DELETE FROM agent_command WHERE id='cmd-1'").run(), /retained|delete/)

  // failed receipt requires completed_at and may carry an error
  ins.run('cmd-2', 'sess-2', 'wake', '{}', 'pending', 'rt/owner', at, null, null, null)
  db.prepare("UPDATE agent_command SET status='failed', completed_at=?, error='session missing' WHERE id='cmd-2'").run(at)
  assert.equal(db.prepare("SELECT error FROM agent_command WHERE id='cmd-2'").get().error, 'session missing')
})

test('claim + claim_evidence: enum checks, CAS revision, append-only evidence and composite key', () => {
  const db = makeDb({ rows: true })
  const ins = db.prepare(`INSERT INTO claim (id, project_id, goal_id, task_id, statement, claim_type, status, confidence, created_by, created_at, revision)
    VALUES (?,?,?,?,?,?,?,?,?,?,1)`)
  assert.throws(() => ins.run('C-bad', 'proj-race-team', 'G-1', 'T-1', 'x', 'bogus', 'proposed', 'unknown', 'rt/owner', at), /CHECK/)
  assert.throws(() => ins.run('C-bad', 'proj-race-team', 'G-1', 'T-1', 'x', 'finding', 'bogus', 'unknown', 'rt/owner', at), /CHECK/)
  assert.throws(() => ins.run('C-bad', 'proj-race-team', 'G-1', 'T-1', 'x', 'finding', 'proposed', 'certain', 'rt/owner', at), /CHECK/)
  ins.run('C-1', 'proj-race-team', 'G-1', 'T-1', 'The pilot board requires structured acceptance criteria.', 'requirement', 'proposed', 'unknown', 'rt/owner', at)
  assert.equal(db.prepare("SELECT claim_type, status, confidence FROM claim WHERE id='C-1'").get().claim_type, 'requirement')
  assert.throws(() => db.prepare("UPDATE claim SET status='supported' WHERE id='C-1'").run(), /revision must increment by 1/)
  db.prepare("UPDATE claim SET status='supported', revision=revision+1 WHERE id='C-1'").run()
  assert.equal(db.prepare("SELECT status, revision FROM claim WHERE id='C-1'").get().revision, 2)

  const ev = db.prepare('INSERT INTO claim_evidence (claim_id, evidence_ref, source, relation, created_at) VALUES (?,?,?,?,?)')
  assert.throws(() => ev.run('C-missing', 'ref:1', 'governance', 'supports', at), /FOREIGN KEY/)
  assert.throws(() => ev.run('C-1', 'ref:1', 'governance', 'maybe', at), /CHECK/)
  ev.run('C-1', 'ref:1', 'governance', 'supports', at)
  ev.run('C-1', 'ref:1', 'bi', 'supports', at)
  assert.throws(() => ev.run('C-1', 'ref:1', 'governance', 'supports', at), /UNIQUE/)
  assert.throws(() => db.prepare("UPDATE claim_evidence SET relation='contradicts' WHERE claim_id='C-1'").run(), /append-only/)
  assert.throws(() => db.prepare("DELETE FROM claim_evidence WHERE claim_id='C-1'").run(), /append-only/)
})

test('knowledge_link: entity/relation checks, unique link identity, append-only', () => {
  const db = makeDb({ rows: true })
  const ins = db.prepare('INSERT INTO knowledge_link (id, entity_type, entity_id, graph, node_id, relation, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)')
  assert.throws(() => ins.run('KL-bad', 'bogus', 'G-1', 'platform-economics-bi', 'node-1', 'supports', 'rt/owner', at), /CHECK/)
  assert.throws(() => ins.run('KL-bad', 'goal', 'G-1', 'platform-economics-bi', 'node-1', 'bogus', 'rt/owner', at), /CHECK/)
  ins.run('KL-1', 'goal', 'G-1', 'platform-economics-bi', 'node-1', 'supports', 'rt/owner', at)
  assert.equal(db.prepare("SELECT graph, relation FROM knowledge_link WHERE id='KL-1'").get().relation, 'supports')
  assert.throws(() => ins.run('KL-2', 'goal', 'G-1', 'platform-economics-bi', 'node-1', 'supports', 'rt/owner', at), /UNIQUE/)
  ins.run('KL-2', 'goal', 'G-1', 'platform-economics-bi', 'node-1', 'defines', 'rt/owner', at)
  ins.run('KL-3', 'goal', 'G-1', 'other-graph', 'node-1', 'supports', 'rt/owner', at)
  assert.throws(() => db.prepare("UPDATE knowledge_link SET relation='targets' WHERE id='KL-1'").run(), /append-only/)
  assert.throws(() => db.prepare("DELETE FROM knowledge_link WHERE id='KL-1'").run(), /append-only/)
})

test('reward_event: outcome mapping incl. escalated, research dimensions, unique gate_result_id, append-only', () => {
  const db = makeDb()
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reward_event').get().n, 0)
  const ins = db.prepare(`INSERT INTO reward_event (id, project_id, agent_id, session_id, task_id, gate_result_id, outcome, cost_usd, quality_score, failure_class, fairness_class, run_class, observation_window_seconds, cohort, basis_json, recorded_by, recorded_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  assert.throws(() => ins.run('RE-bad', 'proj-race-team', null, null, null, null, 'paid', null, null, null, null, null, null, 'pilot', '{}', 'rt/owner', at), /CHECK/)
  assert.throws(() => ins.run('RE-bad', 'proj-race-team', null, null, null, null, 'validated', null, null, null, null, null, null, 'pilot', 'not-json', 'rt/owner', at), /CHECK/)
  assert.throws(() => ins.run('RE-bad', 'proj-race-team', null, null, null, null, 'validated', null, null, null, null, null, -1, 'pilot', '{}', 'rt/owner', at), /CHECK/)
  ins.run('RE-1', 'proj-race-team', 'agent-1', 'sess-1', 'T-1', null, 'validated', 0.42, 0.9, null, null, null, null, 'pilot-2026-12', '{"gate":"pass"}', 'rt/owner', at)
  const row = db.prepare("SELECT * FROM reward_event WHERE id='RE-1'").get()
  assert.equal(row.outcome, 'validated')
  assert.equal(row.cost_usd, 0.42)
  assert.equal(row.fairness_class, null)
  assert.equal(row.run_class, null)
  assert.equal(row.observation_window_seconds, null)
  // outcome vocabulary includes returned/blocked/escalated; research dimensions may be populated.
  ins.run('RE-2', 'proj-race-team', 'agent-2', 'sess-2', 'T-2', null, 'escalated', null, null, 'needs-owner', 'single-thread', 'standard', 3600, 'pilot-2026-12', '{}', 'rt/owner', at)
  const escalated = db.prepare("SELECT outcome, fairness_class, run_class, observation_window_seconds FROM reward_event WHERE id='RE-2'").get()
  assert.equal(escalated.outcome, 'escalated')
  assert.equal(escalated.fairness_class, 'single-thread')
  assert.equal(escalated.run_class, 'standard')
  assert.equal(escalated.observation_window_seconds, 3600)
  ins.run('RE-6', 'proj-race-team', null, null, null, null, 'blocked', null, null, null, null, null, null, 'pilot', '{}', 'rt/owner', at)
  assert.equal(db.prepare("SELECT outcome FROM reward_event WHERE id='RE-6'").get().outcome, 'blocked')
  // One reward event per gate result; NULL gate ids stay unconstrained.
  ins.run('RE-3', 'proj-race-team', null, null, 'T-1', 'GR-1', 'validated', null, null, null, null, null, null, 'pilot', '{}', 'rt/owner', at)
  assert.throws(() => ins.run('RE-4', 'proj-race-team', null, null, 'T-1', 'GR-1', 'validated', null, null, null, null, null, null, 'pilot', '{}', 'rt/owner', at), /UNIQUE/)
  ins.run('RE-5', 'proj-race-team', null, null, 'T-1', 'GR-2', 'returned', null, null, null, null, null, null, 'pilot', '{}', 'rt/owner', at)
  assert.throws(() => db.prepare("UPDATE reward_event SET outcome='returned' WHERE id='RE-1'").run(), /append-only/)
  assert.throws(() => db.prepare("DELETE FROM reward_event WHERE id='RE-1'").run(), /append-only/)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reward_event WHERE gate_result_id IS NULL').get().n, 3)
})

test('task timeline columns accept structured acceptance and keep transition/done-evidence guards', () => {
  const db = makeDb({ rows: true })
  const acceptance = JSON.stringify(['Migration applies in-memory', 'Route tests pass'])
  db.prepare("UPDATE task SET due_at=?, acceptance_json=?, knowledge_refs_json=?, revision=revision+1, updated_at=? WHERE id='T-1'").run(at, acceptance, '["node-1"]', at)
  const task = db.prepare("SELECT due_at, acceptance_json, knowledge_refs_json FROM task WHERE id='T-1'").get()
  assert.equal(task.due_at, at)
  assert.deepEqual(JSON.parse(task.acceptance_json), ['Migration applies in-memory', 'Route tests pass'])
  assert.throws(() => db.prepare("UPDATE task SET acceptance_json='not-json', revision=revision+1 WHERE id='T-1'").run(), /CHECK/)
  // assigned -> in_progress -> blocked -> done without evidence is refused; with evidence it succeeds.
  db.prepare("UPDATE task SET status='blocked', revision=revision+1, updated_at=? WHERE id='T-1'").run(at)
  db.prepare("UPDATE task SET status='in_progress', revision=revision+1, updated_at=? WHERE id='T-1'").run(at)
  db.prepare("UPDATE task SET status='review', revision=revision+1, updated_at=? WHERE id='T-1'").run(at)
  assert.throws(() => db.prepare("UPDATE task SET status='done', revision=revision+1, updated_at=? WHERE id='T-1'").run(at), /done requires evidence/)
  db.prepare("INSERT INTO evidence (id, task_id, kind, digest, produced_by, produced_at, created_at) VALUES ('ev-1','T-1','test',?,'s',?,?)").run(HEX, at, at)
  db.prepare("UPDATE task SET status='done', revision=revision+1, updated_at=? WHERE id='T-1'").run(at)
  assert.equal(db.prepare("SELECT status FROM task WHERE id='T-1'").get().status, 'done')
  // Goal timeline columns are writable alongside the existing goal revision trigger.
  db.prepare("UPDATE goal SET target_at=?, success_criteria_json=?, revision=revision+1, updated_at=? WHERE id='G-1'").run(at, '["goal met"]', at)
  const goal = db.prepare("SELECT target_at, success_criteria_json FROM goal WHERE id='G-1'").get()
  assert.equal(goal.target_at, at)
  assert.deepEqual(JSON.parse(goal.success_criteria_json), ['goal met'])
  assert.throws(() => db.prepare("UPDATE goal SET target_at=? WHERE id='G-1'").run(at), /revision must increment by 1/)
})
