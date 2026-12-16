/**
 * governance.mjs — the MCP surface for incidents, so an agent can ask what is
 * broken instead of guessing. Detector output is written Host-side; agents read
 * incidents and may only propose a repair (never apply one).
 */
const REPAIR_ACTIONS = ['archive', 'quarantine', 're-route', 'rename', 'move-to-object-store', 'none'];
const STATUSES = ['open', 'triaged', 'repair_proposed', 'repair_applied', 'verified', 'closed', 'dismissed'];

const listInput = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: STATUSES, description: 'Filter by incident status. Omit for open + triaged.' },
    severity: { type: 'string', enum: ['blocking', 'major', 'minor', 'advisory'], description: 'Filter by severity.' },
    engine: { type: 'string', enum: ['docs', 'conflicts', 'plugins'], description: 'Filter by detecting engine.' },
    limit: { type: 'integer', description: 'Maximum rows (default 50, max 200).' },
    offset: { type: 'integer', description: 'Zero-based offset for paging.' },
  },
};

export const GOVERNANCE_TOOLS = [
  { name: 'incident_list', description: 'List governance incidents (open by default) with severity, class, subject and repair state. Read-only.', inputSchema: listInput },
  {
    name: 'incident_get',
    description: 'Read one incident with its full event history (opened, proposed, applied, verified, escalated).',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string', description: 'Incident id (inc_...).' } } },
  },
  {
    name: 'governance_report_get',
    description: 'Read the latest watchdog report (structured). Use incident_list for a single incident.',
    inputSchema: { type: 'object', properties: { includeFindings: { type: 'boolean', description: 'Include the per-finding array (default false).' } } },
  },
  {
    name: 'incident_propose_repair',
    description: 'Host-only: propose a repair for an incident from the envelope. Records a proposal event; does not apply anything.',
    inputSchema: {
      type: 'object',
      required: ['id', 'action'],
      properties: {
        id: { type: 'string', description: 'Incident id.' },
        action: { type: 'string', enum: REPAIR_ACTIONS, description: 'Repair action from policy/repair-envelope.json.' },
        rationale: { type: 'string', description: 'Why this action, in one or two sentences.' },
      },
    },
  },
  {
    name: 'incident_update',
    description: 'Host-only: change incident status with a recorded decision. Applied and verified states require evidence.',
    inputSchema: {
      type: 'object',
      required: ['id', 'status'],
      properties: {
        id: { type: 'string', description: 'Incident id.' },
        status: { type: 'string', enum: STATUSES, description: 'New status.' },
        decision: { type: 'string', description: 'approve_repair | defer | dismiss | escalate.' },
        decision_record: { type: 'string', description: 'Id of the decision record that authorised this change.' },
        evidence: { type: 'string', description: 'Before/after digests or verification output.' },
      },
    },
  },
];

export async function handleGovernanceTool(env, name, args = {}, { hostAuthorized = false } = {}) {
  const db = env.FINDINGS_DB;
  const now = new Date().toISOString();
  const id = (p) => `${p}_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;

  if (name === 'incident_list') {
    const status = args.status ? [args.status] : ['open', 'triaged'];
    const where = [`status IN (${status.map(() => '?').join(',')})`];
    const params = [...status];
    if (args.severity) { where.push('severity = ?'); params.push(args.severity); }
    const limit = Math.min(Number(args.limit) || 50, 200);
    const offset = Number(args.offset) || 0;
    const rows = await db.prepare(`SELECT * FROM incidents WHERE ${where.join(' AND ')} ORDER BY CASE severity WHEN 'blocking' THEN 0 WHEN 'major' THEN 1 WHEN 'minor' THEN 2 ELSE 3 END, opened_at DESC LIMIT ? OFFSET ?`).bind(...params, limit, offset).all();
    return { ok: true, status: 200, incidents: rows.results ?? [], count: (rows.results ?? []).length };
  }

  if (name === 'incident_get') {
    const inc = await db.prepare('SELECT * FROM incidents WHERE id = ?').bind(args.id).first();
    if (!inc) return { ok: false, status: 404, errors: ['incident not found'] };
    const ev = await db.prepare('SELECT * FROM incident_events WHERE incident_id = ? ORDER BY at').bind(args.id).all();
    return { ok: true, status: 200, incident: inc, events: ev.results ?? [] };
  }

  if (name === 'governance_report_get') {
    const row = await db.prepare("SELECT value, updated_at FROM settings WHERE key = 'governance_report'").first().catch(() => null);
    if (!row) return { ok: false, status: 404, errors: ['no governance report stored yet; the Host writes it after each scan'] };
    const report = JSON.parse(row.value);
    if (!args.includeFindings && report.incidents) report.incidents = report.incidents.length;
    return { ok: true, status: 200, report, updatedAt: row.updated_at };
  }

  if (name === 'incident_propose_repair') {
    if (!hostAuthorized) return { ok: false, status: 403, errors: ['incident_propose_repair is Host-only; agents propose through their report, not the ledger'] };
    const inc = await db.prepare('SELECT id FROM incidents WHERE id = ?').bind(args.id).first();
    if (!inc) return { ok: false, status: 404, errors: ['incident not found'] };
    await db.prepare('INSERT INTO incident_events (id, incident_id, at, actor, kind, note) VALUES (?,?,?,?,?,?)')
      .bind(id('evt'), args.id, now, 'host', 'proposed', `${args.action}: ${args.rationale ?? ''}`.trim()).run();
    await db.prepare("UPDATE incidents SET status = 'repair_proposed', repair_action = ? WHERE id = ?").bind(args.action, args.id).run();
    return { ok: true, status: 200, incident: await db.prepare('SELECT * FROM incidents WHERE id = ?').bind(args.id).first() };
  }

  if (name === 'incident_update') {
    if (!hostAuthorized) return { ok: false, status: 403, errors: ['incident_update is Host-only; a seat cannot close its own incident'] };
    if (!STATUSES.includes(args.status)) return { ok: false, status: 400, errors: [`status must be one of ${STATUSES.join('|')}`] };
    if (['repair_applied', 'verified', 'closed'].includes(args.status) && !args.evidence) {
      return { ok: false, status: 400, errors: ['evidence required to mark applied, verified or closed'] };
    }
    await db.prepare('UPDATE incidents SET status = ?, decision = COALESCE(?, decision), decision_record = COALESCE(?, decision_record), repair_evidence = COALESCE(?, repair_evidence), closed_at = CASE WHEN ? = \'closed\' THEN ? ELSE closed_at END WHERE id = ?')
      .bind(args.status, args.decision ?? null, args.decision_record ?? null, args.evidence ?? null, args.status, now, args.id).run();
    await db.prepare('INSERT INTO incident_events (id, incident_id, at, actor, kind, note, digest) VALUES (?,?,?,?,?,?,?)')
      .bind(id('evt'), args.id, now, 'host', args.status, args.decision ?? null, args.evidence ?? null).run();
    return { ok: true, status: 200, incident: await db.prepare('SELECT * FROM incidents WHERE id = ?').bind(args.id).first() };
  }

  return { ok: false, status: 404, errors: [`unknown governance tool ${name}`] };
}
