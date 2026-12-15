#!/usr/bin/env node
/**
 * Print governance documents from the governance D1 database.
 *
 * Every rule is printed with its individual number within the document,
 * its classification, its justification ("why"), rule id and source.
 *
 * Usage:
 *   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... \
 *     node scripts/print-governance.mjs --list
 *     node scripts/print-governance.mjs --doc agents-md
 *     node scripts/print-governance.mjs --doc agents-md --doc aios-design-md --out printed/governance.md
 *     node scripts/print-governance.mjs --all --out printed/governance-all.md
 *
 * Env:
 *   CLOUDFLARE_API_TOKEN     Cloudflare API token (D1 read)
 *   CLOUDFLARE_ACCOUNT_ID    Cloudflare account id
 *   GOVERNANCE_D1_DATABASE_ID  optional; defaults to the governance database
 */

const DEFAULT_DB = 'fdfa0143-9dff-4868-b8aa-b65d7da51023';

const args = process.argv.slice(2);
const docs = [];
let all = false;
let list = false;
let out = null;
let json = false;

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--doc') docs.push(args[++i]);
  else if (a === '--all') all = true;
  else if (a === '--list') list = true;
  else if (a === '--json') json = true;
  else if (a === '--out') out = args[++i];
  else if (a === '--help' || a === '-h') {
    console.log('Usage: node scripts/print-governance.mjs --list | --doc <id> [--doc <id>] | --all [--out <file>] [--json]');
    process.exit(0);
  } else {
    console.error(`Unknown argument: ${a}`);
    process.exit(2);
  }
}

if (!list && !all && docs.length === 0) {
  console.error('Choose --list, --doc <id> or --all (see --help).');
  process.exit(2);
}

const token = process.env.CLOUDFLARE_API_TOKEN;
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const databaseId = process.env.GOVERNANCE_D1_DATABASE_ID || DEFAULT_DB;
if (!token || !account) {
  console.error('CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required.');
  process.exit(2);
}

const endpoint = `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${databaseId}/query`;

async function query(sql, params = []) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sql, params }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.success !== true || body.result?.[0]?.success === false) {
    const errors = (body.errors || []).map((e) => `${e.code}: ${e.message}`).join('; ');
    throw new Error(`D1 query failed (${res.status}): ${errors || 'unknown error'}`);
  }
  return body.result[0].results;
}

const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n+/g, ' ').trim();

function renderDocument(doc, rules, generatedAt) {
  const lines = [];
  lines.push(`# ${doc.title}`);
  lines.push('');
  if (doc.description) lines.push(`> ${doc.description}`);
  lines.push('');
  lines.push(`**Generated from governance database** \`${databaseId}\` at ${generatedAt} UTC · document \`${doc.id}\` · version \`${doc.version}\` · status \`${doc.status}\` · **${rules.length} rules**.`);
  lines.push('');
  lines.push('Each rule is individually numbered within this document, with its classification and justification (**the why**). Rule IDs are stable across versions.');
  lines.push('');
  lines.push('---');
  lines.push('');
  for (const r of rules) {
    const severity = r.severity || 'unspecified';
    const domain = r.domain_id || 'all domains';
    lines.push(`### ${r.rule_number}. ${esc(r.title)}`);
    lines.push('');
    lines.push(`**Rule:** ${esc(r.statement)}`);
    lines.push('');
    lines.push(`- **Classification:** ${esc(r.classification)} · **Severity:** ${severity} · **Obligation:** ${esc(r.obligation_type)} · **Domain:** ${domain}`);
    lines.push(`- **Why:** ${esc(r.why)}`);
    lines.push(`- **Rule ID:** \`${r.id}\``);
    lines.push(`- **Source:** ${esc(r.source_ref)}${r.target_ref ? ` · **Target:** ${esc(r.target_ref)}` : ''}`);
    lines.push('');
  }
  lines.push('---');
  lines.push('');
  lines.push(`_End of ${doc.title}: ${rules.length} individually numbered rules, generated from the governance DB._`);
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const documents = await query(
    'SELECT id, title, description, kind, output_path, version, status FROM governance_documents ORDER BY id'
  );
  if (list) {
    for (const d of documents) {
      const n = await query('SELECT COUNT(*) AS n FROM governance_rules WHERE document_id = ?', [d.id]);
      console.log(`${d.id}\t${d.title}\t${n[0]?.n ?? 0} rules\t${d.kind}\t${d.status}`);
    }
    return;
  }
  let selected;
  if (all) selected = documents;
  else {
    selected = [];
    for (const id of docs) {
      const d = documents.find((x) => x.id === id);
      if (!d) {
        console.error(`Unknown document '${id}'. Use --list.`);
        process.exit(2);
      }
      selected.push(d);
    }
  }
  const generatedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const parts = [];
  const jsonDocs = [];
  for (const d of selected) {
    const rules = await query(
      `SELECT rule_number, id, title, statement, obligation_type, severity, domain_id, authority, disposition, source_kind, source_ref, implementation_target, target_ref, classification, why
         FROM governance_rules
        WHERE document_id = ?
        ORDER BY rule_number`,
      [d.id]
    );
    const missing = rules.filter((r) => r.rule_number == null || !r.classification || !r.why).length;
    if (missing) throw new Error(`${d.id} has ${missing} rules without number/classification/why`);
    parts.push(renderDocument(d, rules, generatedAt));
    jsonDocs.push({ document: d, rules });
  }
  const text = json ? JSON.stringify({ databaseId, generatedAt, documents: jsonDocs }, null, 2) : parts.join('\n');
  if (out) {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const { dirname } = await import('node:path');
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, text);
    console.error(`Wrote ${out} (${selected.length} documents)`);
  } else {
    process.stdout.write(text);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
