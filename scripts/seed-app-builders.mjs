#!/usr/bin/env node
/**
 * Seed the app-builders template catalog in the governance D1 database.
 *
 * Source: a local checkout of https://github.com/Glaude-Gode-Harness/app-builders
 * (fork of cloudflare/templates). The catalog stores template metadata, README
 * bodies, AGENTS.md instruction sections and review/research workflows.
 *
 * Usage:
 *   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... \
 *     node scripts/seed-app-builders.mjs --source /path/to/app-builders
 *
 * Env:
 *   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID
 *   GOVERNANCE_D1_DATABASE_ID (optional; default fdfa0143-9dff-4868-b8aa-b65d7da51023)
 */

import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { execFileSync } from 'node:child_process';

const DEFAULT_DB = 'fdfa0143-9dff-4868-b8aa-b65d7da51023';
const args = process.argv.slice(2);
let source = process.env.APP_BUILDERS_SRC || '/tmp/app-builders-src';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--source') source = args[++i];
  else if (args[i] === '--help' || args[i] === '-h') {
    console.log('Usage: node scripts/seed-app-builders.mjs --source <app-builders checkout>');
    process.exit(0);
  } else {
    console.error(`Unknown argument: ${args[i]}`);
    process.exit(2);
  }
}
const token = process.env.CLOUDFLARE_API_TOKEN;
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const databaseId = process.env.GOVERNANCE_D1_DATABASE_ID || DEFAULT_DB;
if (!token || !account) {
  console.error('CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required.');
  process.exit(2);
}
if (!existsSync(source) || !statSync(source).isDirectory()) {
  console.error(`Source checkout not found: ${source}`);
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
  return body.result[0].results || [];
}
const now = new Date().toISOString();
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80);
const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };
const jsonFile = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };
const stripMd = (s) => String(s || '')
  .replace(/<!--[\s\S]*?-->/g, ' ')
  .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  .replace(/[#>*_`]/g, ' ')
  .replace(/\s+/g, ' ').trim();

const repo = 'Glaude-Gode-Harness/app-builders';
const upstreamRepo = 'cloudflare/templates';
const rootReadme = read(join(source, 'README.md')) || '';
const agentsMd = read(join(source, 'AGENTS.md')) || '';
const templatesJson = jsonFile(join(source, 'templates.json'))?.templates || {};
let sourceCommit = null;
try { sourceCommit = execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch {}
const templateDirs = readdirSync(source, { withFileTypes: true })
  .filter((e) => e.isDirectory() && e.name.endsWith('-template'))
  .map((e) => e.name).sort();

function maintain(readme) {
  const m = readme.match(/[^\n]*(?:no longer maintained|not maintained|deprecated)[^\n]*/i);
  return m
    ? { status: 'unmaintained', note: m[0].replace(/^>\s*/, '').replace(/^\[!NOTE\]\s*/i, '').trim() }
    : { status: readme ? 'maintained' : 'unknown', note: null };
}
function summaryOf(readme) {
  const block = readme.match(/<!--\s*dash-content-start\s*-->([\s\S]*?)<!--\s*dash-content-end\s*-->/i)?.[1] || readme;
  const paragraphs = block.split(/\n\s*\n/).map(stripMd).filter((p) => p.length > 30 && !p.toLowerCase().includes('deploy to cloudflare'));
  return (paragraphs[0] || stripMd(block).slice(0, 400)).slice(0, 800);
}
function capabilitiesOf(readme) {
  const block = readme.match(/<!--\s*dash-content-start\s*-->([\s\S]*?)<!--\s*dash-content-end\s*-->/i)?.[1] || readme;
  const items = [];
  for (const line of block.split('\n')) {
    const m = line.match(/^\s*[-*]\s+(?:\*\*)?([^*\n]{4,160})/);
    if (m && !/deploy to cloudflare/i.test(m[1])) items.push(stripMd(m[1]));
    if (items.length >= 20) break;
  }
  return [...new Set(items)];
}
function sectionLines(readme, headingPattern) {
  const lines = readme.split('\n');
  const out = [];
  let inSection = false;
  for (const line of lines) {
    if (/^##+\s+/.test(line)) {
      inSection = headingPattern.test(line);
      continue;
    }
    if (inSection) {
      const t = line.replace(/^\s*[-*]\s+/, '').replace(/`/g, '').trim();
      if (t && !/^\[!/.test(t)) out.push(t);
    }
  }
  return out.slice(0, 25);
}
function bindingsOf(dir) {
  const names = new Set();
  for (const file of ['wrangler.json', 'wrangler.jsonc', 'wrangler.toml']) {
    const text = read(join(dir, file));
    if (!text) continue;
    for (const m of text.matchAll(/"binding"\s*:\s*"([^"]+)"/g)) names.add(m[1]);
    for (const m of text.matchAll(/^\s*binding\s*=\s*"([^"]+)"/gm)) names.add(m[1]);
    // Email Service bindings use `name` inside the send_email array; durable objects
    // use a corresponding `name` inside their block.
    for (const block of text.matchAll(/"send_email"\s*:\s*\[([\s\S]*?)\]/g)) {
      for (const m of block[1].matchAll(/"name"\s*:\s*"([^"]+)"/g)) names.add(m[1]);
    }
    for (const block of text.matchAll(/"durable_objects"\s*:\s*\{([\s\S]*?)\n\s*\}/g)) {
      for (const m of block[1].matchAll(/"name"\s*:\s*"([^"]+)"/g)) names.add(m[1]);
    }
    for (const m of text.matchAll(/^\s*name\s*=\s*"([^"]+)"/gm)) names.add(m[1]);
  }
  return [...names];
}
function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.wrangler') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(test|spec)\.(ts|tsx|js|mjs)$/.test(e.name)) out.push(p.slice(source.length + 1));
  }
  return out;
}

const templates = [];
for (const dirName of templateDirs) {
  const dir = join(source, dirName);
  const pkg = jsonFile(join(dir, 'package.json')) || {};
  const readme = read(join(dir, 'README.md')) || '';
  const maintenance = maintain(readme);
  const script = pkg.scripts || {};
  const testFiles = walk(dir);
  const centralSpec = existsSync(join(source, 'playwright-tests', `${dirName}.spec.ts`));
  const description = pkg.description || summaryOf(readme).slice(0, 300) || dirName;
  templates.push({
    id: dirName,
    name: pkg.name || dirName,
    description,
    summary: summaryOf(readme),
    maintenance_status: maintenance.status,
    maintenance_note: maintenance.note,
    license: pkg.license || null,
    stack: [...new Set([...(pkg.keywords || []), ...Object.keys(pkg.dependencies || {})])].slice(0, 30),
    capabilities: capabilitiesOf(readme),
    bindings: bindingsOf(dir),
    requirements: sectionLines(readme, /^##+\s+prerequisites/i),
    tests: { scripts: { test: script.test || null, check: script.check || null }, centralPlaywrightSpec: centralSpec, vitestConfig: existsSync(join(dir, 'vitest.config.ts')), testFiles: testFiles.slice(0, 40) },
    keywords: [...new Set([...(pkg.keywords || []), dirName.replace(/-template$/, '').split('-').join(' ')])].join(', '),
    readme_md: readme,
    readme_url: `https://github.com/${repo}/blob/main/${dirName}/README.md`,
    upstream_url: `https://github.com/${upstreamRepo}/tree/main/${dirName}`,
    package_json_hash: templatesJson[dirName]?.package_json_hash || null,
    package_scripts_json: JSON.stringify(script),
    package_meta_json: JSON.stringify({ name: pkg.name ?? null, version: pkg.version ?? null, license: pkg.license ?? null, keywords: pkg.keywords ?? [], cloudflare: pkg.cloudflare ?? null }),
  });
}

// AGENTS.md sections -> instruction records.
const agentsSections = [];
{
  const matches = [...agentsMd.matchAll(/^##\s+(.+)$/gm)];
  for (let i = 0; i < matches.length; i++) {
    const title = matches[i][1].trim();
    const start = matches[i].index;
    const end = i + 1 < matches.length ? matches[i + 1].index : agentsMd.length;
    const body = agentsMd.slice(start, end).trim();
    agentsSections.push({ id: `cf-agents-${slug(title)}`, title, section: slug(title), body_md: body, order_index: i + 1 });
  }
}

const instructions = [
  ...agentsSections.map((s) => ({
    id: s.id,
    source: `${repo}/AGENTS.md`,
    source_url: `https://github.com/${repo}/blob/main/AGENTS.md`,
    section: s.section,
    title: s.title,
    body_md: s.body_md,
    order_index: s.order_index,
    tags_json: JSON.stringify(['cloudflare', 'templates', 'agent-instructions']),
    fetched_at: now,
  })),
  {
    id: 'research.cloudflare-template-selection',
    source: 'Glaude Gode governance',
    source_url: 'https://github.com/Glaude-Gode-Harness/app-builders',
    section: 'research-first',
    title: 'Research first: select a Cloudflare template before planning or installing',
    body_md: [
      '1. Start from the vertical need and onboarding answers; do not start from a template name.',
      '2. Search this catalog and inspect matching templates. Read the README maintenance note, description, capabilities, bindings, prerequisites, setup and tests.',
      '3. Reject explicitly unmaintained templates unless the owner accepts the risk. Prefer maintained replacements.',
      '4. Record the template manifest and the evidence. Do not install or deploy until the research record is reviewed.',
      '5. Pass the selected template, its bindings/secrets requirements and its test plan to the planner.',
    ].join('\n'),
    order_index: 100,
    tags_json: JSON.stringify(['research', 'cloudflare', 'templates', 'gate']),
    fetched_at: now,
  },
];

const workflows = [
  {
    id: 'research.cloudflare-template-selection@1',
    name: 'Cloudflare template research gate',
    version: '1',
    purpose: 'Research-first selection of a Worker template before any vertical plan or install.',
    steps: [
      { step: 1, action: 'Search the app-builders catalog with the vertical need and constraints; list candidates.', output: 'candidate list' },
      { step: 2, action: 'Read each candidate: maintenance status, README capabilities, bindings, prerequisites, setup, tests and license.', output: 'template manifest' },
      { step: 3, action: 'Check the template own tests and the central Playwright spec; identify missing behavior tests.', output: 'test evidence' },
      { step: 4, action: 'Reject unmaintained templates unless the owner explicitly accepts the risk; prefer maintained replacements.', output: 'selection decision' },
      { step: 5, action: 'Record the finding and template manifest in governance; recommend one template or composition.', output: 'research record' },
      { step: 6, action: 'Hand the selected template, bindings/secrets requirements and test plan to the planner gate.', output: 'planner handoff' },
    ],
    gates: ['research record exists', 'maintenance status recorded', 'bindings/prerequisites recorded', 'test posture recorded', 'no install before research approval'],
    source_url: `https://github.com/${repo}`,
  },
  {
    id: 'review.template-pr@1',
    name: 'Template PR review workflow',
    version: '1',
    purpose: 'Review and repair a template change using the Cloudflare templates AGENTS.md workflow.',
    steps: [
      { step: 1, action: 'Checkout the PR and run pnpm run check:templates first.', output: 'lint findings' },
      { step: 2, action: 'Run the template own tests: cd <template> && pnpm test.', output: 'test results' },
      { step: 3, action: 'Fix common issues in order: package description, README dashboard markers, deploy button position, tests (minimum 5), code bugs.', output: 'repairs' },
      { step: 4, action: 'Re-run pnpm run check:templates and the template tests.', output: 'verification' },
      { step: 5, action: 'Commit with a descriptive message and push to the PR branch.', output: 'commit/push' },
    ],
    gates: ['package.json fields present', 'README markers + deploy button at top', 'at least 5 tests pass', 'template linter passes', 'template build succeeds'],
    source_url: `https://github.com/${repo}/blob/main/AGENTS.md`,
  },
  {
    id: 'author.template@1',
    name: 'Template authoring workflow',
    version: '1',
    purpose: 'Build or change a Cloudflare Worker template to the repository compliance bar.',
    steps: [
      { step: 1, action: 'Read AGENTS.md and CONTRIBUTING.md; use wrangler.json/jsonc (not wrangler.toml); ensure package.json description.', output: 'compliant scaffold' },
      { step: 2, action: 'Add README dashboard markers and put the Deploy to Cloudflare button at the top; document secrets/env vars and prerequisites.', output: 'README' },
      { step: 3, action: 'Add vitest.config.ts and at least 5 meaningful tests covering happy path, errors, edge cases, API and UI.', output: 'test suite' },
      { step: 4, action: 'Add a playwright-tests/<template-name>.spec.ts for the dev-enabled template; use fixtures and local mode unless testing live.', output: 'Playwright spec' },
      { step: 5, action: 'Run pnpm run check, pnpm run fix, cd <template> && pnpm test, pnpm run check:templates and the build.', output: 'verification evidence' },
    ],
    gates: ['package.json valid', 'README markers and deploy button', '>=5 tests', 'template linter passes', 'build passes', 'Playwright coverage exists'],
    source_url: `https://github.com/${repo}/blob/main/AGENTS.md`,
  },
].map((w) => ({
  ...w,
  steps_json: JSON.stringify(w.steps),
  gates_json: JSON.stringify(w.gates),
  created_at: now,
  updated_at: now,
}));

const meta = [
  ['source_repo', `https://github.com/${repo}`],
  ['upstream_repo', `https://github.com/${upstreamRepo}`],
  ['source_commit', sourceCommit || 'unknown'],
  ['template_count', String(templates.length)],
  ['fetched_at', now],
  ['catalog_seed_method', 'scripts/seed-app-builders.mjs'],
  ['agents_md_sha256_note', 'source checkout; see source_commit'],
];

console.log(`seeding ${templates.length} templates, ${instructions.length} instructions, ${workflows.length} workflows from ${source} (${sourceCommit || 'unknown commit'})`);

for (const t of templates) {
  await query(
    `INSERT INTO appbuilder_templates (
      id, repo, upstream_repo, path, name, description, summary, maintenance_status, maintenance_note,
      license, stack_json, capabilities_json, bindings_json, requirements_json, tests_json, keywords,
      readme_md, readme_url, upstream_url, package_json_hash, package_scripts_json, package_meta_json,
      research_status, source_checked_at, created_at, updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'seed', ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      repo=excluded.repo, upstream_repo=excluded.upstream_repo, path=excluded.path, name=excluded.name,
      description=excluded.description, summary=excluded.summary, maintenance_status=excluded.maintenance_status,
      maintenance_note=excluded.maintenance_note, license=excluded.license, stack_json=excluded.stack_json,
      capabilities_json=excluded.capabilities_json, bindings_json=excluded.bindings_json,
      requirements_json=excluded.requirements_json, tests_json=excluded.tests_json, keywords=excluded.keywords,
      readme_md=excluded.readme_md, readme_url=excluded.readme_url, upstream_url=excluded.upstream_url,
      package_json_hash=excluded.package_json_hash, package_scripts_json=excluded.package_scripts_json,
      package_meta_json=excluded.package_meta_json, source_checked_at=excluded.source_checked_at, updated_at=excluded.updated_at`,
    [t.id, repo, upstreamRepo, t.id, t.name, t.description, t.summary, t.maintenance_status, t.maintenance_note,
      t.license, JSON.stringify(t.stack), JSON.stringify(t.capabilities), JSON.stringify(t.bindings),
      JSON.stringify(t.requirements), JSON.stringify(t.tests), t.keywords, t.readme_md, t.readme_url,
      t.upstream_url, t.package_json_hash, t.package_scripts_json, t.package_meta_json, now, now, now],
  );
}
for (const x of instructions) {
  await query(
    `INSERT INTO appbuilder_instructions (id, source, source_url, section, title, body_md, order_index, tags_json, fetched_at)
     VALUES (?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET source=excluded.source, source_url=excluded.source_url, section=excluded.section,
       title=excluded.title, body_md=excluded.body_md, order_index=excluded.order_index, tags_json=excluded.tags_json, fetched_at=excluded.fetched_at`,
    [x.id, x.source, x.source_url, x.section, x.title, x.body_md, x.order_index, x.tags_json, x.fetched_at],
  );
}
for (const doc of [
  { id: 'agents-md', title: 'Cloudflare templates AGENTS.md', kind: 'instructions', source_url: `https://github.com/${repo}/blob/main/AGENTS.md`, body_md: agentsMd },
  { id: 'readme-md', title: 'Cloudflare templates repository README', kind: 'readme', source_url: `https://github.com/${repo}/blob/main/README.md`, body_md: rootReadme },
]) {
  await query(
    `INSERT INTO appbuilder_documents (id, title, kind, source_url, body_md, fetched_at)
     VALUES (?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET title=excluded.title, kind=excluded.kind, source_url=excluded.source_url, body_md=excluded.body_md, fetched_at=excluded.fetched_at`,
    [doc.id, doc.title, doc.kind, doc.source_url, doc.body_md, now],
  );
}
for (const w of workflows) {
  await query(
    `INSERT INTO appbuilder_workflows (id, name, version, purpose, steps_json, gates_json, source_url, status, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?, 'active', ?, ?)
     ON CONFLICT(id) DO UPDATE SET name=excluded.name, version=excluded.version, purpose=excluded.purpose,
       steps_json=excluded.steps_json, gates_json=excluded.gates_json, source_url=excluded.source_url, status='active', updated_at=excluded.updated_at`,
    [w.id, w.name, w.version, w.purpose, w.steps_json, w.gates_json, w.source_url, now, now],
  );
}
for (const [key, value] of meta) {
  await query(
    `INSERT INTO appbuilder_catalog_meta (key, value, updated_at) VALUES (?,?,?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
    [key, value, now],
  );
}
const counts = await query(`SELECT
  (SELECT count(*) FROM appbuilder_templates) AS templates,
  (SELECT count(*) FROM appbuilder_templates WHERE maintenance_status='unmaintained') AS unmaintained,
  (SELECT count(*) FROM appbuilder_instructions) AS instructions,
  (SELECT count(*) FROM appbuilder_workflows) AS workflows,
  (SELECT count(*) FROM appbuilder_documents) AS documents`);
console.log('seeded:', JSON.stringify(counts[0]));
