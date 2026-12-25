/**
 * Billing control plane — self-contained HTML/JS pages served at `/admin` and `/billing`.
 * No framework, no external assets, no build step. All API data is rendered with
 * `textContent` (never innerHTML), and both pages are static shells: the admin shell has no
 * data until an ADMIN_TOKEN is supplied; the customer shell has no configuration surface of
 * any kind — only an API-key field and read-only cost views.
 */

const BASE_CSS = `
  :root { color-scheme: light; --ink: #14202e; --muted: #5b6b7c; --line: #d8e0e8; --bg: #f4f7fa; --card: #ffffff; --accent: #0b5cad; --danger: #a3221b; --ok: #19643a; --warn: #8a5a00; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: var(--ink); background: var(--bg); }
  header { padding: 22px 24px 10px; max-width: 1120px; margin: 0 auto; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  h2 { font-size: 16px; margin: 0 0 10px; }
  .sub { margin: 0; color: var(--muted); }
  main { max-width: 1120px; margin: 0 auto; padding: 8px 24px 48px; }
  .panel { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 16px 18px; margin: 14px 0; }
  label { display: block; font-size: 13px; color: var(--muted); margin: 8px 0 3px; }
  input, select, textarea { font: inherit; padding: 7px 9px; border: 1px solid var(--line); border-radius: 7px; background: #fff; color: var(--ink); max-width: 100%; }
  input[type=text], input[type=password], input[type=number], select, textarea { min-width: 220px; }
  button { font: inherit; padding: 7px 13px; border-radius: 7px; border: 1px solid var(--accent); background: var(--accent); color: #fff; cursor: pointer; }
  button.secondary { background: #fff; color: var(--accent); }
  button.danger { background: #fff; color: var(--danger); border-color: var(--danger); }
  button:disabled { opacity: .5; cursor: default; }
  .row { display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-end; }
  .field { flex: 0 1 auto; }
  .hint { color: var(--muted); font-size: 13px; margin: 8px 0 0; }
  .status { margin: 12px 0; padding: 10px 12px; border-radius: 8px; border: 1px solid var(--line); background: #fff; white-space: pre-wrap; }
  .status.error { border-color: #e3b1ad; background: #fff5f4; color: var(--danger); }
  .status.ok { border-color: #b6dcc4; background: #f3fbf5; color: var(--ok); }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); vertical-align: top; word-break: break-word; }
  th { color: var(--muted); font-weight: 600; }
  pre { background: #0f1a26; color: #e6eef6; padding: 12px; border-radius: 8px; overflow: auto; font-size: 12px; line-height: 1.45; max-height: 420px; }
  .pill { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 12px; border: 1px solid var(--line); background: #f8fafc; }
  .pill.ok { color: var(--ok); border-color: #b6dcc4; background: #f3fbf5; }
  .pill.bad { color: var(--warn); border-color: #ecd39a; background: #fffaf0; }
  .pill.danger { color: var(--danger); border-color: #e3b1ad; background: #fff5f4; }
  .issued { margin-top: 12px; padding: 12px; border: 1px solid #ecd39a; background: #fffaf0; border-radius: 8px; }
  .issued input { width: 100%; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .request { border: 1px solid var(--line); border-radius: 9px; padding: 12px 14px; margin: 10px 0; }
  .request h3 { margin: 0 0 4px; font-size: 14px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; word-break: break-all; }
  .kv { display: grid; grid-template-columns: max-content 1fr; gap: 2px 14px; font-size: 13px; margin: 6px 0 0; }
  .kv dt { color: var(--muted); }
  .kv dd { margin: 0; }
  .counterfactual { margin-top: 8px; padding: 7px 9px; border-left: 3px solid var(--warn); background: #fffaf0; font-size: 13px; }
  .muted { color: var(--muted); }
  .spacer { height: 6px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(290px, 1fr)); gap: 10px; margin: 10px 0; }
  .key-card { border: 1px solid var(--line); border-radius: 9px; padding: 11px 12px; background: #fff; }
  .key-card h4 { margin: 0; font-size: 13px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; word-break: break-all; }
  .key-card .actions { margin-top: 8px; display: flex; flex-wrap: wrap; gap: 6px; }
  .key-card .actions button { padding: 4px 9px; font-size: 12px; }
  .console-log { max-height: 300px; overflow: auto; border: 1px solid var(--line); border-radius: 8px; padding: 10px; background: #fbfdff; margin: 10px 0; }
  .console-log .msg { margin: 0 0 8px; white-space: pre-wrap; word-break: break-word; font-size: 13px; }
  .console-log .msg.you { color: var(--accent); font-weight: 600; }
  .console-log .msg.audit { color: var(--ok); }
  .console-log .msg.error { color: var(--danger); }
  .console-input { display: flex; gap: 8px; }
  .console-input input { flex: 1; min-width: 0; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0 0; }
  .chip { font: 12px/1.4 system-ui, sans-serif; padding: 4px 9px; border-radius: 999px; border: 1px solid var(--line); background: #fff; color: var(--accent); cursor: pointer; }
  .modal-backdrop { position: fixed; inset: 0; background: rgba(8, 16, 26, .55); display: flex; align-items: center; justify-content: center; padding: 16px; z-index: 50; }
  .modal-backdrop[hidden] { display: none; }
  .modal { background: #fff; border-radius: 12px; padding: 18px; max-width: 660px; width: 100%; border: 1px solid var(--line); box-shadow: 0 18px 50px rgba(0, 0, 0, .25); }
  .modal h3 { margin: 0 0 6px; font-size: 16px; }
  @media (max-width: 720px) { main, header { padding-left: 14px; padding-right: 14px; } }
`

// ---------------------------------------------------------------------------
// Customer page — read-only "what this request cost". No configuration surface.
// ---------------------------------------------------------------------------

export const BILLING_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Billing — what this request cost</title>
<style>${BASE_CSS}</style>
</head>
<body>
<header>
  <h1>Billing</h1>
  <p class="sub">What each request cost: units used, acceptance status, latency and rework. Read-only.</p>
</header>
<main>
  <section class="panel" aria-label="Access">
    <div class="row">
      <div class="field">
        <label for="apiKey">API key</label>
        <input id="apiKey" type="password" autocomplete="off" spellcheck="false" placeholder="aios_...">
      </div>
      <button id="loadBtn" type="button">View costs</button>
      <button id="csvBtn" type="button" class="secondary" disabled>Download CSV</button>
      <button id="jsonBtn" type="button" class="secondary" disabled>Download JSON</button>
    </div>
    <p class="hint">Your API key stays in this browser tab's session storage and is sent only to this site to read your own requests.</p>
  </section>
  <div id="status" class="status" hidden></div>
  <section id="summaryPanel" class="panel" aria-label="Summary" hidden>
    <h2>Summary</h2>
    <div id="summary"></div>
    <p class="hint">Counts only; each request below carries its own charge.</p>
  </section>
  <section id="requestsPanel" class="panel" aria-label="Requests" hidden>
    <h2>Requests</h2>
    <div id="requests"></div>
  </section>
</main>
<script>
(function () {
  var keyInput = document.getElementById('apiKey');
  var loadBtn = document.getElementById('loadBtn');
  var csvBtn = document.getElementById('csvBtn');
  var jsonBtn = document.getElementById('jsonBtn');
  var statusEl = document.getElementById('status');
  var summaryPanel = document.getElementById('summaryPanel');
  var requestsPanel = document.getElementById('requestsPanel');
  var summaryEl = document.getElementById('summary');
  var requestsEl = document.getElementById('requests');
  var saved = '';
  try { saved = window.sessionStorage.getItem('aios_billing_key') || ''; } catch (e) {}
  if (saved) keyInput.value = saved;

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function setStatus(text, kind) {
    statusEl.hidden = false;
    statusEl.className = 'status' + (kind ? ' ' + kind : '');
    statusEl.textContent = text;
  }
  function money(value) {
    if (value === null || value === undefined) return '—';
    return '$' + Number(value).toFixed(2);
  }
  function headers() { return { Authorization: 'Bearer ' + keyInput.value.trim() }; }
  function addPair(list, label, value) {
    list.appendChild(el('dt', '', label));
    list.appendChild(el('dd', '', value));
  }
  function render(view) {
    clear(summaryEl);
    var summary = view.summary || {};
    var line = el('div', 'row');
    line.appendChild(el('span', 'pill', 'Requests: ' + Number(summary.requests_total || 0)));
    line.appendChild(el('span', 'pill ok', 'Billable: ' + Number(summary.billable_requests || 0)));
    line.appendChild(el('span', 'pill bad', 'Not billable: ' + Number(summary.non_billable_requests || 0)));
    summaryEl.appendChild(line);
    var byClass = summary.by_class || [];
    if (byClass.length > 0) {
      var classLine = el('div', 'hint');
      classLine.textContent = 'By class: ' + byClass.map(function (item) {
        return item.request_class + ' — ' + item.requests + ' request(s), ' + item.billable_requests + ' billable';
      }).join('; ');
      summaryEl.appendChild(classLine);
    }
    summaryPanel.hidden = false;

    clear(requestsEl);
    var list = view.requests || [];
    if (list.length === 0) {
      requestsEl.appendChild(el('p', 'muted', 'No requests yet.'));
    }
    list.forEach(function (entry) {
      var card = el('article', 'request');
      card.appendChild(el('h3', '', entry.request_id));
      var badges = el('div', 'row');
      badges.appendChild(el('span', 'pill', entry.request_class + ' v' + entry.request_class_version));
      badges.appendChild(el('span', 'pill', entry.stage));
      var badgeClass = entry.billable ? 'ok' : (entry.acceptance_result === 'accepted' ? 'bad' : 'danger');
      badges.appendChild(el('span', 'pill ' + badgeClass, entry.acceptance_result));
      badges.appendChild(el('span', 'pill ' + (entry.billable ? 'ok' : ''), entry.billable ? 'Billed' : 'No charge'));
      card.appendChild(badges);
      var kv = el('dl', 'kv');
      addPair(kv, 'Billed', entry.billable ? money(entry.customer_price_usd) : 'No charge ($0.00)');
      addPair(kv, 'Quoted at request start', money(entry.quoted_price_usd));
      addPair(kv, 'Units', '1 request (' + entry.request_class + ')');
      addPair(kv, 'Status', entry.disposition);
      addPair(kv, 'Reason', entry.disposition_reason);
      if (entry.blocker) addPair(kv, 'Blocker', entry.blocker);
      addPair(kv, 'Latency', entry.latency_ms === null || entry.latency_ms === undefined ? '—' : Number(entry.latency_ms) + ' ms');
      addPair(kv, 'Rework count', String(entry.rework_count));
      addPair(kv, 'First pass', entry.first_pass ? 'yes' : 'no');
      addPair(kv, 'Closed at', entry.closed_at || '—');
      card.appendChild(kv);
      if (entry.equivalent_list_price_counterfactual) {
        var cf = el('div', 'counterfactual');
        cf.appendChild(el('strong', '', 'Counterfactual list price: ' + money(entry.equivalent_list_price_usd)));
        cf.appendChild(el('div', '', entry.equivalent_list_price_note));
        card.appendChild(cf);
      }
      requestsEl.appendChild(card);
    });
    requestsPanel.hidden = false;
    csvBtn.disabled = false;
    jsonBtn.disabled = false;
  }
  async function load() {
    var value = keyInput.value.trim();
    if (!value) { setStatus('Enter your API key to view your requests.', 'error'); return; }
    try { window.sessionStorage.setItem('aios_billing_key', value); } catch (e) {}
    setStatus('Loading…', '');
    try {
      var res = await fetch('/v1/usage', { headers: headers() });
      var data = await res.json();
      if (!res.ok) { setStatus((data.error || 'Request failed') + (data.reason ? ': ' + data.reason : '') + (data.message ? ' — ' + data.message : ''), 'error'); return; }
      render(data);
      setStatus('Loaded ' + (data.requests || []).length + ' request(s).', 'ok');
    } catch (e) {
      setStatus('Could not load your requests: ' + (e && e.message ? e.message : e), 'error');
    }
  }
  async function download(format) {
    var value = keyInput.value.trim();
    if (!value) { setStatus('Enter your API key first.', 'error'); return; }
    try {
      var res = await fetch('/v1/usage/export.' + format, { headers: headers() });
      if (!res.ok) {
        var data = null;
        try { data = await res.json(); } catch (e) {}
        setStatus((data && data.error) || ('Export failed: HTTP ' + res.status), 'error');
        return;
      }
      var blob = await res.blob();
      var url = URL.createObjectURL(blob);
      var link = document.createElement('a');
      link.href = url;
      link.download = 'usage-costs.' + format;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      setStatus('Downloaded usage-costs.' + format + '.', 'ok');
    } catch (e) {
      setStatus('Could not export: ' + (e && e.message ? e.message : e), 'error');
    }
  }
  loadBtn.addEventListener('click', load);
  csvBtn.addEventListener('click', function () { download('csv'); });
  jsonBtn.addEventListener('click', function () { download('json'); });
  keyInput.addEventListener('keydown', function (event) { if (event.key === 'Enter') load(); });
  if (saved) load();
})();
</script>
</body>
</html>
`

// ---------------------------------------------------------------------------
// Admin page — operator control plane (config, keys, ledger, egress, routing, audit).
// ---------------------------------------------------------------------------

export const ADMIN_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Admin — billing control plane</title>
<style>${BASE_CSS}</style>
</head>
<body>
<header>
  <h1>Admin — billing control plane</h1>
  <p class="sub">Middleware configuration, API keys, append-only request ledger, reconciliation, egress dispositions. Every mutation is audited.</p>
</header>
<main>
  <section class="panel" aria-label="Admin access">
    <div class="row">
      <div class="field">
        <label for="adminToken">Admin token (ADMIN_TOKEN — separate from tenant API keys and FINDINGS_TOKEN)</label>
        <input id="adminToken" type="password" autocomplete="off" spellcheck="false" placeholder="ADMIN_TOKEN">
      </div>
      <button id="connectBtn" type="button">Connect</button>
      <button id="refreshBtn" type="button" class="secondary">Refresh all</button>
    </div>
    <p class="hint">The token is held in this tab's session storage and sent as a Bearer header to /admin/api/* only. It is never written to the ledger or audit detail.</p>
  </section>
  <div id="status" class="status" hidden></div>

  <section class="panel" aria-label="Operator console">
    <h2>Operator console</h2>
    <p class="hint">A chat-style operator surface for the same audited actions as the forms below: ask for <code>help</code>, list and set middleware variables, issue/re-authorize/revoke API keys, read and export the ledger, reconcile an invoice actual, inspect audit and egress, and view server-side routing. Every mutating command answers in plain language with its audit id. Plaintext key material is never written into this transcript: issuing or re-authorizing a key opens the secure reveal panel instead.</p>
    <div id="consoleLog" class="console-log" aria-live="polite"></div>
    <div class="console-input">
      <input id="consoleInput" type="text" autocomplete="off" spellcheck="false" placeholder="Type a command — try: help">
      <button id="consoleSend" type="button">Send</button>
      <button id="consoleClear" type="button" class="secondary">Clear</button>
    </div>
    <div class="chips" id="consoleChips"></div>
  </section>

  <section class="panel" aria-label="Middleware configuration">
    <h2>Middleware configuration <span id="cfgVersion" class="pill"></span></h2>
    <p class="hint">Typed, namespaced registry. Unknown keys, wrong types, invalid scopes and missing reasons are rejected. Each change writes one immutable audit row and a new pinned config version; in-flight requests keep the version they pinned.</p>
    <div class="row">
      <div class="field"><label for="cfgKey">Variable</label><select id="cfgKey"></select></div>
      <div class="field"><label for="cfgScope">Scope</label><input id="cfgScope" type="text" placeholder="global | request_class:standard | org:org_default"></div>
      <div class="field"><label for="cfgValue">Value</label><input id="cfgValue" type="text"></div>
      <div class="field"><label for="cfgReason">Reason (required)</label><input id="cfgReason" type="text" placeholder="why this change"></div>
      <button id="cfgSaveBtn" type="button">Save change</button>
    </div>
    <div id="cfgError" class="status error" hidden></div>
    <div class="spacer"></div>
    <table><thead><tr><th>Key</th><th>Scope</th><th>Value</th><th>Version</th><th>Updated</th></tr></thead><tbody id="cfgBody"></tbody></table>
    <div class="spacer"></div>
    <h2>Configuration audit</h2>
    <table><thead><tr><th>Version</th><th>Key</th><th>Scope</th><th>Previous</th><th>New</th><th>Actor</th><th>Reason</th><th>At</th></tr></thead><tbody id="cfgAuditBody"></tbody></table>
  </section>

  <section class="panel" aria-label="API keys">
    <h2>API keys</h2>
    <p class="hint">Per org, per env (test | live), explicit scopes. Plaintext is shown once on issue and is never stored or recoverable; only the hash and display prefix are kept. Revocation is immediate (no cache window) and never touches the ledger.</p>
    <div class="row">
      <div class="field"><label for="keyOrg">Org</label><select id="keyOrg"></select></div>
      <div class="field"><label for="keyEnv">Env</label><select id="keyEnv"><option value="test">test</option><option value="live" selected>live</option></select></div>
      <div class="field"><label for="keyLabel">Label</label><input id="keyLabel" type="text" placeholder="optional"></div>
      <div class="field"><label for="keyExpires">Expires at (ISO, optional)</label><input id="keyExpires" type="text" placeholder="2027-01-01T00:00:00.000Z"></div>
    </div>
    <div class="row">
      <div class="field"><label>Scopes</label><div id="keyScopes"></div></div>
      <div class="field"><label for="keySeatHolder">Acceptance authority seat holder (optional)</label><input id="keySeatHolder" type="text" placeholder="owner"></div>
      <div class="field"><label for="keySeatId">Existing seat_id (optional)</label><input id="keySeatId" type="text" placeholder="seat_default"></div>
      <div class="field"><label><input id="keyAuthority" type="checkbox" style="min-width:0"> acceptance-authority seat</label></div>
      <button id="keyIssueBtn" type="button">Issue key</button>
    </div>
    <p class="hint">Plaintext key material is revealed only in the secure reveal panel opened by Issue or Re-authorize — never in the console transcript, the audit log or this browser's storage. Copy it into your secret store and close the panel.</p>
    <div class="spacer"></div>
    <div id="keyCards" class="cards" aria-label="Credential cards"></div>
    <div class="spacer"></div>
    <table><thead><tr><th>Key id</th><th>Prefix</th><th>Org</th><th>Env</th><th>Scopes</th><th>Authority</th><th>Seat</th><th>Created</th><th>Last used</th><th>Expires</th><th>Revoked</th><th></th></tr></thead><tbody id="keysBody"></tbody></table>
    <div class="spacer"></div>
    <div class="row">
      <div class="field"><label for="revokeKeyId">Revoke key id</label><input id="revokeKeyId" type="text" placeholder="key_..."></div>
      <div class="field"><label for="revokeReason">Reason</label><input id="revokeReason" type="text" placeholder="optional"></div>
      <button id="revokeBtn" type="button" class="danger">Revoke key</button>
      <button id="orgCreateBtn" type="button" class="secondary">Create org…</button>
      <button id="classCreateBtn" type="button" class="secondary">Create request class…</button>
    </div>
  </section>

  <section class="panel" aria-label="Connection credentials">
    <h2>Connection credentials — Cloudflare Secrets Store (metadata only)</h2>
    <p class="hint">Provider and Host connection credentials live in <strong>Cloudflare Secrets Store</strong> (store <code>glaude-gode</code>, id <code>069bb93326014bbfb1de15fefd410972</code>) and are never stored in D1 or on this page. These cards show metadata references only; the Worker never calls the Secrets Store API and holds no account token. Customer-issued API keys above are different: they remain hash + prefix in D1 with a one-time plaintext reveal. The existing store secrets are <code>workers</code>-scoped; AI Gateway BYOK needs <code>ai_gateway</code> scope added, and gatekeepers that read string env secrets need an async <code>.get()</code> adapter before binding.</p>
    <div id="credentialCards" class="cards"></div>
    <div class="spacer"></div>
    <div class="row">
      <div class="field"><label for="credProvider">Provider</label><input id="credProvider" type="text" placeholder="github / cloudflare-ai-gateway"></div>
      <div class="field"><label for="credAccount">Account</label><input id="credAccount" type="text" placeholder="optional"></div>
      <div class="field"><label for="credSecretName">Secret name</label><input id="credSecretName" type="text" placeholder="GH_TOKEN"></div>
      <div class="field"><label for="credStoreId">Store id</label><input id="credStoreId" type="text" value="069bb93326014bbfb1de15fefd410972"></div>
      <div class="field"><label for="credScopes">Scopes (comma-separated)</label><input id="credScopes" type="text" value="workers"></div>
      <div class="field"><label for="credStatus">Status</label><select id="credStatus"><option value="active">active</option><option value="planned">planned</option><option value="scope_gap">scope_gap</option><option value="disabled">disabled</option></select></div>
      <div class="field"><label for="credRemote">Remote</label><input id="credRemote" type="text" placeholder="github.com"></div>
      <div class="field"><label for="credFlow">Flow</label><input id="credFlow" type="text" placeholder="github-pat-or-oauth"></div>
      <div class="field"><label for="credNotes">Notes</label><input id="credNotes" type="text" placeholder="metadata only"></div>
      <button id="credRegisterBtn" type="button">Register reference</button>
    </div>
    <p class="hint">This form accepts metadata only. Attempts to send a credential value are refused; enter secrets in Cloudflare Secrets Store, not here.</p>
  </section>

  <section class="panel" aria-label="Request ledger">
    <h2>Request ledger (append-only, single billing truth)</h2>
    <p class="hint">One effective row per request (highest revision). There is no UPDATE or DELETE path; corrections and invoice reconciliation append a NEW revision that supersedes the previous one. Exports are reconciled to the customer view.</p>
    <div class="row">
      <div class="field"><label for="ldgOrg">Org</label><input id="ldgOrg" type="text" placeholder="org_default"></div>
      <div class="field"><label for="ldgResult">Acceptance result</label><select id="ldgResult"><option value="">any</option><option>accepted</option><option>rejected</option><option>failed</option><option>aborted</option><option>held</option></select></div>
      <div class="field"><label for="ldgBillable">Billable</label><select id="ldgBillable"><option value="">any</option><option value="true">true</option><option value="false">false</option></select></div>
      <button id="ldgRefreshBtn" type="button">Refresh ledger</button>
      <button id="ldgCsvBtn" type="button" class="secondary">Admin CSV</button>
      <button id="ldgJsonBtn" type="button" class="secondary">Admin JSON</button>
    </div>
    <div class="spacer"></div>
    <table><thead><tr><th>Request</th><th>Class</th><th>Result</th><th>Billable</th><th>Customer $</th><th>Quoted $</th><th>Actual cost $</th><th>Estimate $</th><th>Delta $</th><th>Rev</th><th>Closed</th><th></th></tr></thead><tbody id="ledgerBody"></tbody></table>
    <div class="spacer"></div>
    <pre id="ledgerDetail" hidden></pre>
    <div class="spacer"></div>
    <h2>Reconcile internal cost (appends a superseding revision)</h2>
    <p class="hint">Supply either the provider-invoice actual total or per-call actuals (covering every recorded call). The reconciliation delta is actual − gateway estimate. Billable, customer price, acceptance and attempt fields are immutable across revisions; the DB trigger refuses a superseding row that changes them.</p>
    <div class="row">
      <div class="field"><label for="recRequest">Request id</label><input id="recRequest" type="text" placeholder="req_..."></div>
      <div class="field"><label for="recTotal">Actual total USD (or leave blank for per-call JSON)</label><input id="recTotal" type="text" placeholder="4.10"></div>
      <div class="field"><label for="recInvoice">Provider invoice ref</label><input id="recInvoice" type="text" placeholder="invoice-2026-12"></div>
      <div class="field"><label for="recReason">Reason (required)</label><input id="recReason" type="text" placeholder="provider invoice reconciliation"></div>
      <button id="recBtn" type="button">Append reconciliation revision</button>
    </div>
  </section>

  <section class="panel" aria-label="Egress dispositions">
    <h2>Egress dispositions (Zero Trust default-deny log)</h2>
    <p class="hint">Every denied container egress attempt is recorded here as a ledger-adjacent disposition (append-only). This Worker does not change live Zero Trust configuration; the allowlist below is the documented policy for the Host/Zero Trust Gateway.</p>
    <div class="row">
      <div class="field"><label for="egHost">Denied destination host</label><input id="egHost" type="text" placeholder="evil.example"></div>
      <div class="field"><label for="egPort">Port</label><input id="egPort" type="number" placeholder="443"></div>
      <div class="field"><label for="egOrg">Org (optional)</label><input id="egOrg" type="text" placeholder="org_default"></div>
      <div class="field"><label for="egRequest">Request id (optional)</label><input id="egRequest" type="text" placeholder="req_..."></div>
      <div class="field"><label for="egRule">Rule / policy id (optional)</label><input id="egRule" type="text"></div>
      <div class="field"><label for="egReason">Reason (required)</label><input id="egReason" type="text" placeholder="not on allowlist"></div>
      <button id="egBtn" type="button">Record denied egress</button>
    </div>
    <div class="spacer"></div>
    <table><thead><tr><th>Disposition</th><th>Host</th><th>Port</th><th>Verdict</th><th>Org</th><th>Request</th><th>Reason</th><th>Source</th><th>Recorded by</th><th>Observed</th></tr></thead><tbody id="egressBody"></tbody></table>
    <div class="spacer"></div>
    <pre id="egressPolicy"></pre>
  </section>

  <section class="panel" aria-label="Routing and audit">
    <h2>Server-side routing &amp; ledger insights</h2>
    <p class="hint">Routing is resolved server-side from the pinned middleware config; gateway config is an input to routing, not the routing authority. Ledger-derived statistics stay server-side (admin-only).</p>
    <button id="routingBtn" type="button">Load routing view</button>
    <pre id="routingOut" hidden></pre>
    <div class="spacer"></div>
    <h2>Admin audit (every admin mutation)</h2>
    <table><thead><tr><th>At</th><th>Actor</th><th>Action</th><th>Target</th><th>Reason</th><th>Detail</th></tr></thead><tbody id="auditBody"></tbody></table>
  </section>

  <section class="panel" aria-label="Orgs and seats">
    <h2>Orgs, acceptance seats and request classes</h2>
    <table><thead><tr><th>Org</th><th>Name</th><th>Slug</th><th>Created</th></tr></thead><tbody id="orgsBody"></tbody></table>
    <div class="spacer"></div>
    <table><thead><tr><th>Seat</th><th>Org</th><th>Holder</th><th>Authority</th><th>Created</th><th>Revoked</th></tr></thead><tbody id="seatsBody"></tbody></table>
    <div class="spacer"></div>
    <table><thead><tr><th>Class</th><th>Version</th><th>Name</th><th>Description</th><th>Active</th></tr></thead><tbody id="classesBody"></tbody></table>
  </section>
</main>
<div id="revealModal" class="modal-backdrop" hidden>
  <div class="modal" role="dialog" aria-modal="true" aria-labelledby="revealTitle">
    <h3 id="revealTitle">Secure key reveal — shown once</h3>
    <p class="hint" id="revealHint">Copy this key now. Only its hash and display prefix are stored; it cannot be recovered. It is not written to the console transcript or browser storage, and closing this panel clears it.</p>
    <div class="row">
      <input id="revealKeyValue" type="text" readonly style="flex: 1; min-width: 0; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;">
      <button id="revealCopyBtn" type="button">Copy key</button>
      <button id="revealHideBtn" type="button" class="secondary">I stored it — hide</button>
    </div>
  </div>
</div>
<script>
(function () {
  var statusEl = document.getElementById('status');
  var tokenInput = document.getElementById('adminToken');
  var saved = '';
  try { saved = window.sessionStorage.getItem('aios_admin_token') || ''; } catch (e) {}
  if (saved) tokenInput.value = saved;

  function adminKey() { return tokenInput.value.trim(); }
  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function showStatus(text, kind) {
    statusEl.hidden = false;
    statusEl.className = 'status' + (kind ? ' ' + kind : '');
    statusEl.textContent = text;
  }
  function summarizeError(error) {
    if (!error) return 'unknown error';
    var data = error.data || {};
    var parts = [data.error || error.message || String(error)];
    if (data.message) parts.push(data.message);
    if (data.errors && data.errors.length) parts.push(data.errors.join('; '));
    if (data.reason) parts.push('reason: ' + data.reason);
    return parts.join(' | ');
  }
  async function api(path, options) {
    options = options || {};
    var headers = { Authorization: 'Bearer ' + adminKey() };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    var res = await fetch(path, {
      method: options.method || 'GET',
      headers: headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body)
    });
    var data = null;
    try { data = await res.json(); } catch (e) { data = { error: 'invalid_response' }; }
    if (!res.ok) {
      var err = new Error((data && data.error) || ('HTTP ' + res.status));
      err.data = data;
      err.status = res.status;
      throw err;
    }
    return data;
  }
  function row(cells) {
    var tr = document.createElement('tr');
    cells.forEach(function (cell) {
      var td = document.createElement('td');
      if (cell instanceof Node) td.appendChild(cell);
      else td.textContent = cell === null || cell === undefined ? '' : String(cell);
      tr.appendChild(td);
    });
    return tr;
  }
  function short(value) {
    if (value === null || value === undefined) return '—';
    if (typeof value === 'number') return String(value);
    return String(value);
  }
  // ---- Chat-style operator console + secure key reveal -------------------
  var consoleLog = document.getElementById('consoleLog');
  var consoleInput = document.getElementById('consoleInput');
  var revealModal = document.getElementById('revealModal');
  function appendConsole(text, kind) {
    if (!consoleLog) return;
    var node = el('div', 'msg ' + (kind || 'operator'), text);
    consoleLog.appendChild(node);
    while (consoleLog.childNodes.length > 200) consoleLog.removeChild(consoleLog.firstChild);
    consoleLog.scrollTop = consoleLog.scrollHeight;
  }
  function showKeyReveal(data) {
    // Plaintext is written ONLY to the reveal modal input. It is never appended to the
    // console transcript, never stored in the audit log and never persisted in browser storage.
    document.getElementById('revealKeyValue').value = data.plaintext_key;
    document.getElementById('revealHint').textContent = 'Key ' + data.key_id + ' · prefix ' + data.prefix + (data.org_id ? ' · org ' + data.org_id : '') + ' · ' + (data.warning || 'Shown once; copy it now.');
    revealModal.hidden = false;
    try { document.getElementById('revealCopyBtn').focus(); } catch (e) {}
  }
  function hideKeyReveal() {
    document.getElementById('revealKeyValue').value = '';
    revealModal.hidden = true;
  }
  function consoleHelpText() {
    return [
      'Operator console commands (every mutating command is audited and answers with an audit id):',
      '  help',
      '  list vars',
      '  set-var <key> <scope|-> <value> | <required reason>',
      '  list keys        (alias: list connections)',
      '  list credentials (Cloudflare Secrets Store metadata references; never values)',
      '  issue-key <org> <env:test|live> <scopes comma-separated|all> [authority|operator] [seat:<seat_id>] | <required reason>',
      '  re-authorize-key <key_id> | <reason>',
      '  revoke-key <key_id> | <reason>',
      '  list ledger [org_id]',
      '  export ledger csv|json [org_id]',
      '  reconcile <request_id> <actual_total_usd> <invoice_ref|-> | <required reason>',
      '  list audit',
      '  list egress',
      '  routing',
      '  create-org <org_id> <name> | <reason>',
      '  create-class <id> <display name> | <reason>',
      '  clear',
      'Plaintext key material is never written into this transcript: issue-key and re-authorize-key open the secure reveal panel.',
    ].join('\\n');
  }
  async function revokeKeyCommand(keyId, reason) {
    var data = await api('/admin/api/keys/' + encodeURIComponent(keyId) + '/revoke', { method: 'POST', body: { reason: reason } });
    var auditText = data.audit_id || 'n/a (already revoked)';
    showStatus('Revoked key ' + data.key_id + ' (prefix ' + data.prefix + '). It will be rejected on the next request; the ledger was not modified. Audit ' + auditText + '.', 'ok');
    loadKeys();
    loadAuditRows();
    return data;
  }
  async function reauthorizeKey(key, reason) {
    var body = {
      org_id: key.org_id,
      env: key.env,
      scopes: key.scopes,
      is_acceptance_authority: key.is_acceptance_authority,
      label: (key.label ? key.label + ' ' : '') + '(re-authorized ' + key.prefix + ')',
      reason: reason || 're-authorized from operator console',
    };
    if (key.is_acceptance_authority) {
      if (key.seat_id) body.seat_id = key.seat_id;
      else body.seat_holder = 'owner';
    }
    var data = await api('/admin/api/keys', { method: 'POST', body: body });
    showKeyReveal(data);
    showStatus('Re-authorized ' + key.prefix + ' as new key ' + data.key_id + ' (' + data.prefix + '). The old key stays active until you sign it out or revoke it. Plaintext is in the secure reveal panel only; audit ' + data.audit_id + '.', 'ok');
    loadKeys();
    loadAuditRows();
    return data;
  }
  async function executeCommand(line) {
    var pipe = line.indexOf('|');
    var head = (pipe === -1 ? line : line.slice(0, pipe)).trim();
    var reason = pipe === -1 ? '' : line.slice(pipe + 1).trim();
    var parts = head.split(/\\s+/).filter(function (part) { return part.length > 0; });
    var cmd = parts[0] || '';
    if (cmd === 'help') { appendConsole(consoleHelpText(), 'operator'); return; }
    if (cmd === 'clear') { clear(consoleLog); return; }
    if (cmd === 'list' && (parts[1] === 'vars' || parts[1] === 'config')) {
      var cfg = await api('/admin/api/config');
      cfg.values.forEach(function (item) {
        appendConsole(item.key + ' [' + item.scope + '] = ' + (typeof item.value === 'boolean' ? String(item.value) : item.raw) + ' (v' + item.version + ', updated ' + item.updated_at + ' by ' + item.updated_by + ')', 'operator');
      });
      appendConsole('Config version ' + cfg.config_version + ' · ' + cfg.values.length + ' values · ' + cfg.audit_rows + ' audit rows · shipped defaults intact: ' + (cfg.defaults_intact ? 'yes' : 'no'), 'audit');
      loadConfig();
      return;
    }
    if (cmd === 'set-var') {
      var key = parts[1];
      var scope = parts[2];
      var value = parts.slice(3).join(' ');
      if (!key || !scope || !value) { appendConsole('Usage: set-var <key> <scope|-> <value> | <required reason>', 'error'); return; }
      if (!reason) { appendConsole('A reason is required for every configuration change. Usage: set-var <key> <scope|-> <value> | <reason>', 'error'); return; }
      var body = { key: key, value: value, reason: reason };
      if (scope !== '-') body.scope = scope;
      var saved = await api('/admin/api/config', { method: 'POST', body: body });
      appendConsole('Saved ' + saved.key + ' at ' + saved.scope + ': ' + short(saved.previous_value) + ' → ' + saved.new_value + ' (config version ' + saved.config_version + '). In-flight requests keep their pinned version and quoted price. Audit ' + saved.audit_id + '.', 'audit');
      loadConfig();
      return;
    }
    if (cmd === 'list' && parts[1] === 'credentials') {
      var credData = await api('/admin/api/credential-references');
      appendConsole('Credential references — values live in Cloudflare Secrets Store (' + credData.store.name + ', ' + credData.store.id + '); these rows are metadata only and the Worker never calls the Secrets Store API.', 'audit');
      if (credData.references.length === 0) { appendConsole('No credential references registered yet.', 'operator'); return; }
      credData.references.forEach(function (ref) {
        appendConsole(ref.provider + ' · ' + ref.secret_name + ' · store ' + short(ref.store_name) + ' (' + ref.store_id + ') · scopes [' + ref.scopes.join(', ') + '] · ' + ref.status + ' · account ' + short(ref.account) + ' · remote ' + short(ref.remote) + ' · flow ' + short(ref.flow), 'operator');
      });
      loadCredentialReferences();
      return;
    }
    if (cmd === 'list' && (parts[1] === 'keys' || parts[1] === 'connections')) {
      var keysData = await api('/admin/api/keys');
      if (keysData.keys.length === 0) { appendConsole('No API keys issued yet. Use issue-key <org> <env> <scopes> [authority|operator] | <reason>.', 'operator'); return; }
      keysData.keys.forEach(function (key) {
        var keyStatus = key.revoked_at ? 'revoked' : (key.expires_at && new Date(key.expires_at).getTime() <= Date.now() ? 'expired' : 'active');
        appendConsole(key.key_id + ' · ' + key.prefix + ' · ' + key.org_id + ' · ' + key.env + ' · ' + keyStatus + ' · scopes [' + key.scopes.join(', ') + '] · ' + (key.is_acceptance_authority ? 'acceptance authority, seat ' + short(key.seat_id) : 'operator access') + ' · last used ' + short(key.last_used_at) + ' · expires ' + short(key.expires_at), 'operator');
      });
      loadKeys();
      return;
    }
    if (cmd === 'issue-key') {
      var orgId = parts[1];
      var keyEnv = parts[2];
      var scopeArg = parts[3];
      if (!orgId || !keyEnv || !scopeArg) { appendConsole('Usage: issue-key <org> <env:test|live> <scopes comma-separated|all> [authority|operator] [seat:<seat_id>] | <required reason>', 'error'); return; }
      if (!reason) { appendConsole('A reason is required when issuing a key. Add "| <reason>" to the command.', 'error'); return; }
      var scopes = scopeArg === 'all' ? ['requests:create', 'requests:report', 'requests:read', 'requests:accept', 'requests:reject', 'usage:read'] : scopeArg.split(',').filter(function (s) { return s.length > 0; });
      var authority = false;
      var seatId = '';
      parts.slice(4).forEach(function (flag) {
        if (flag === 'authority') authority = true;
        else if (flag === 'operator') authority = false;
        else if (flag.indexOf('seat:') === 0) { seatId = flag.slice(5); authority = true; }
      });
      var issueBody = { org_id: orgId, env: keyEnv, scopes: scopes, is_acceptance_authority: authority, reason: reason };
      if (authority) { if (seatId) issueBody.seat_id = seatId; else issueBody.seat_holder = 'owner'; }
      var issued = await api('/admin/api/keys', { method: 'POST', body: issueBody });
      showKeyReveal(issued);
      appendConsole('Issued key ' + issued.key_id + ' (prefix ' + issued.prefix + ') for ' + issued.org_id + ' in ' + issued.env + ' with scopes [' + issued.scopes.join(', ') + '] and ' + (issued.is_acceptance_authority ? 'acceptance-authority seat ' + issued.seat_id : 'operator access') + '. The plaintext is in the secure reveal panel only — it is not in this transcript. Audit ' + issued.audit_id + '.', 'audit');
      loadKeys();
      loadAuditRows();
      return;
    }
    if (cmd === 'revoke-key') {
      var revokeId = parts[1];
      if (!revokeId) { appendConsole('Usage: revoke-key <key_id> | <reason>', 'error'); return; }
      var revoked = await revokeKeyCommand(revokeId, reason || 'revoked from operator console');
      appendConsole('Revoked key ' + revoked.key_id + ' (prefix ' + revoked.prefix + '). It is rejected on the next request immediately; the ledger was not modified. Audit ' + (revoked.audit_id || 'n/a (already revoked)') + '.', 'audit');
      return;
    }
    if (cmd === 're-authorize-key') {
      var oldId = parts[1];
      if (!oldId) { appendConsole('Usage: re-authorize-key <key_id> | <reason>', 'error'); return; }
      var allKeys = await api('/admin/api/keys');
      var oldKey = allKeys.keys.filter(function (item) { return item.key_id === oldId; })[0];
      if (!oldKey) { appendConsole('No key with id ' + oldId + '. Try list keys.', 'error'); return; }
      var renewed = await reauthorizeKey(oldKey, reason || 're-authorized from operator console');
      appendConsole('Re-authorized ' + oldKey.prefix + ' as new key ' + renewed.key_id + ' (prefix ' + renewed.prefix + '). The old key stays active until you sign it out or revoke it. The plaintext is in the secure reveal panel only. Audit ' + renewed.audit_id + '.', 'audit');
      return;
    }
    if (cmd === 'list' && parts[1] === 'ledger') {
      var ledgerOrg = parts[2] ? '?org_id=' + encodeURIComponent(parts[2]) + '&limit=25' : '?limit=25';
      var ledgerData = await api('/admin/api/ledger' + ledgerOrg);
      if (ledgerData.rows.length === 0) { appendConsole('No ledger rows match.', 'operator'); return; }
      ledgerData.rows.forEach(function (item) {
        appendConsole(item.request_id + ' · ' + item.acceptance_result + ' · billable ' + (item.billable ? 'true' : 'false') + ' · customer $' + short(item.customer_price_usd) + ' · internal actual $' + short(item.internal_cost_actual) + ' · estimate $' + short(item.internal_cost_estimate) + ' · revision ' + item.revision + ' · closed ' + item.closed_at, 'operator');
      });
      loadLedger();
      return;
    }
    if (cmd === 'export' && parts[1] === 'ledger') {
      var format = parts[2] === 'json' ? 'json' : 'csv';
      await downloadAdmin(format, parts[3] || '');
      appendConsole('Downloaded the effective ledger export as ' + format.toUpperCase() + ' (admin export; includes internal fields; effective rows reconcile to the customer view).', 'audit');
      return;
    }
    if (cmd === 'reconcile') {
      var recRequest = parts[1];
      var recTotal = parts[2];
      var recInvoice = parts[3];
      if (!recRequest || !recTotal) { appendConsole('Usage: reconcile <request_id> <actual_total_usd> <invoice_ref|-> | <required reason>', 'error'); return; }
      if (!reason) { appendConsole('A reason is required for a reconciliation revision. Add "| <reason>" to the command.', 'error'); return; }
      var recBody = { reason: reason, internal_cost_actual_usd: Number(recTotal) };
      if (recInvoice && recInvoice !== '-') recBody.provider_invoice_ref = recInvoice;
      var recData = await api('/admin/api/ledger/' + encodeURIComponent(recRequest) + '/reconcile', { method: 'POST', body: recBody });
      appendConsole('Reconciled ' + recData.request_id + ': revision ' + recData.revision + ' supersedes ' + recData.supersedes_ledger_id + '; actual $' + short(recData.internal_cost_actual) + ', delta $' + short(recData.reconciliation_delta) + '. Billable and customer price are unchanged. Audit ' + recData.audit_id + '.', 'audit');
      loadLedger();
      loadAuditRows();
      return;
    }
    if (cmd === 'list' && parts[1] === 'audit') {
      var auditData = await api('/admin/api/audit?limit=50');
      if (auditData.audit.length === 0) { appendConsole('No admin audit rows yet.', 'operator'); return; }
      auditData.audit.forEach(function (item) {
        appendConsole(item.at + ' · ' + item.actor + ' · ' + item.action + ' · ' + (item.target_type || '') + ':' + (item.target_id || '') + ' · ' + short(item.reason) + ' · audit ' + item.audit_id, 'operator');
      });
      loadAuditRows();
      return;
    }
    if (cmd === 'list' && parts[1] === 'egress') {
      var egressData = await api('/admin/api/egress-dispositions?limit=50');
      if (egressData.dispositions.length === 0) { appendConsole('No denied egress dispositions recorded.', 'operator'); return; }
      egressData.dispositions.forEach(function (item) {
        appendConsole(item.disposition_id + ' · ' + item.verdict + ' · ' + item.destination_host + (item.destination_port ? ':' + item.destination_port : '') + ' · ' + item.reason + ' · request ' + short(item.request_id) + ' · ' + item.source + ' · ' + item.recorded_by + ' · ' + item.observed_at, 'operator');
      });
      loadEgress();
      return;
    }
    if (cmd === 'routing') {
      var routingData = await api('/admin/api/routing');
      appendConsole('Server-side routing view (from pinned config + effective ledger; gateway config is an input only):\\n' + JSON.stringify(routingData, null, 2), 'operator');
      return;
    }
    if (cmd === 'create-org') {
      var newOrg = parts[1];
      var orgName = parts.slice(2).join(' ');
      if (!newOrg || !orgName) { appendConsole('Usage: create-org <org_id> <name> | <reason>', 'error'); return; }
      var orgData = await api('/admin/api/orgs', { method: 'POST', body: { org_id: newOrg, name: orgName, reason: reason || 'created from operator console' } });
      appendConsole('Created org ' + orgData.org.org_id + ' (' + orgData.org.slug + '). Audit ' + orgData.audit_id + '.', 'audit');
      loadOrgsSeatsClasses();
      loadAuditRows();
      return;
    }
    if (cmd === 'create-class') {
      var newClass = parts[1];
      var className = parts.slice(2).join(' ');
      if (!newClass || !className) { appendConsole('Usage: create-class <id> <display name> | <reason>', 'error'); return; }
      var classData = await api('/admin/api/request-classes', { method: 'POST', body: { id: newClass, display_name: className, reason: reason || 'created from operator console' } });
      appendConsole('Created request class ' + classData.request_class.id + ' v' + classData.request_class.version + '. Set its ceilings/price with set-var <key> request_class:' + classData.request_class.id + ' <value> | <reason>. Audit ' + classData.audit_id + '.', 'audit');
      loadOrgsSeatsClasses();
      loadConfig();
      loadAuditRows();
      return;
    }
    appendConsole('I do not recognise that command. Type help to see the operator commands.', 'error');
  }
  async function runConsoleCommand(raw) {
    var line = String(raw || '').trim();
    if (!line) return;
    appendConsole('› ' + line, 'you');
    try {
      await executeCommand(line);
    } catch (error) {
      appendConsole('That action did not complete: ' + summarizeError(error), 'error');
    }
  }
  function buildConsoleChips() {
    var chips = document.getElementById('consoleChips');
    if (!chips) return;
    [['help', 'help'], ['list vars', 'list vars'], ['list keys', 'list keys'], ['list credentials', 'list credentials'], ['list ledger', 'list ledger'], ['list audit', 'list audit'], ['list egress', 'list egress'], ['routing', 'routing'], ['set-var…', 'set-var '], ['issue-key…', 'issue-key '], ['revoke-key…', 'revoke-key '], ['reconcile…', 'reconcile ']].forEach(function (pair) {
      var chip = el('button', 'chip', pair[0]);
      chip.type = 'button';
      chip.addEventListener('click', function () {
        if (pair[1].slice(-1) === ' ') { consoleInput.value = pair[1]; consoleInput.focus(); return; }
        runConsoleCommand(pair[1]);
      });
      chips.appendChild(chip);
    });
    var clearChip = el('button', 'chip', 'clear transcript');
    clearChip.type = 'button';
    clearChip.addEventListener('click', function () { clear(consoleLog); });
    chips.appendChild(clearChip);
  }

  async function loadCredentialReferences() {
    try {
      var data = await api('/admin/api/credential-references');
      var cards = document.getElementById('credentialCards');
      clear(cards);
      data.references.forEach(function (ref) {
        var card = el('article', 'key-card');
        var head = el('div', 'row');
        head.appendChild(el('h4', '', ref.provider + ' · ' + ref.secret_name));
        head.appendChild(el('span', 'pill ' + (ref.status === 'active' ? 'ok' : 'bad'), ref.status));
        card.appendChild(head);
        var kv = el('dl', 'kv');
        [['Source of truth', 'Cloudflare Secrets Store · ' + short(ref.store_name) + ' (' + ref.store_id + ')'], ['Account', short(ref.account)], ['Secret name', ref.secret_name], ['Scopes', ref.scopes.join(', ')], ['Flow', short(ref.flow)], ['Remote', short(ref.remote)], ['Last used', short(ref.last_used_at)], ['Expires', short(ref.expires_at)], ['Reference', ref.reference_id], ['Notes', short(ref.notes)]].forEach(function (pair) {
          kv.appendChild(el('dt', '', pair[0]));
          kv.appendChild(el('dd', '', pair[1]));
        });
        card.appendChild(kv);
        card.appendChild(el('p', 'hint', 'Metadata reference only — the credential value lives in Cloudflare Secrets Store and is never stored in D1 or this Worker.'));
        cards.appendChild(card);
      });
    } catch (error) { showStatus('Credential references: ' + summarizeError(error), 'error'); }
  }

  function refreshAll() {
    loadConfig();
    loadOrgsSeatsClasses();
    loadKeys();
    loadCredentialReferences();
    loadLedger();
    loadEgress();
    loadAuditRows();
  }

  // ---- Config ------------------------------------------------------------
  var cfgKeySel = document.getElementById('cfgKey');
  async function loadConfig() {
    try {
      var data = await api('/admin/api/config');
      document.getElementById('cfgVersion').textContent = 'config version ' + data.config_version;
      clear(cfgKeySel);
      data.registry.forEach(function (def) {
        var option = document.createElement('option');
        option.value = def.key;
        option.textContent = def.key + ' (' + def.type + ', ' + def.scope + ')';
        cfgKeySel.appendChild(option);
      });
      var body = document.getElementById('cfgBody');
      clear(body);
      data.values.forEach(function (item) {
        body.appendChild(row([item.key, item.scope, typeof item.value === 'boolean' ? String(item.value) : item.raw, item.version, item.updated_at + ' by ' + item.updated_by]));
      });
      var audit = await api('/admin/api/config/audit?limit=100');
      var auditBody = document.getElementById('cfgAuditBody');
      clear(auditBody);
      audit.audit.forEach(function (item) {
        auditBody.appendChild(row([item.version, item.key, item.scope, short(item.previous_value), item.new_value, item.actor, item.reason, item.at]));
      });
      showStatus('Configuration loaded: ' + data.values.length + ' values at version ' + data.config_version + '.', 'ok');
    } catch (error) { showStatus('Config: ' + summarizeError(error), 'error'); }
  }
  document.getElementById('cfgSaveBtn').addEventListener('click', async function () {
    var errEl = document.getElementById('cfgError');
    errEl.hidden = true;
    try {
      var data = await api('/admin/api/config', {
        method: 'POST',
        body: { key: cfgKeySel.value, scope: document.getElementById('cfgScope').value.trim() || undefined, value: document.getElementById('cfgValue').value, reason: document.getElementById('cfgReason').value }
      });
      document.getElementById('cfgReason').value = '';
      showStatus('Saved ' + data.key + ' at ' + data.scope + ': ' + short(data.previous_value) + ' -> ' + data.new_value + ' (config version ' + data.config_version + ', audit ' + data.audit_id + ').', 'ok');
      loadConfig();
    } catch (error) {
      errEl.hidden = false;
      errEl.textContent = summarizeError(error);
    }
  });

  // ---- Orgs / seats / classes -------------------------------------------
  async function loadOrgsSeatsClasses() {
    try {
      var orgs = await api('/admin/api/orgs');
      var orgSel = document.getElementById('keyOrg');
      var selected = orgSel.value || 'org_default';
      clear(orgSel);
      var orgBody = document.getElementById('orgsBody');
      clear(orgBody);
      orgs.orgs.forEach(function (org) {
        var option = document.createElement('option');
        option.value = org.org_id;
        option.textContent = org.org_id + ' — ' + org.name;
        orgSel.appendChild(option);
        orgBody.appendChild(row([org.org_id, org.name, org.slug, org.created_at]));
      });
      if (orgs.orgs.some(function (org) { return org.org_id === selected; })) orgSel.value = selected;
      var seats = await api('/admin/api/seats');
      var seatsBody = document.getElementById('seatsBody');
      clear(seatsBody);
      seats.seats.forEach(function (seat) {
        seatsBody.appendChild(row([seat.seat_id, seat.org_id, seat.holder_ref, String(seat.is_acceptance_authority === 1), seat.created_at, short(seat.revoked_at)]));
      });
      var classes = await api('/admin/api/request-classes');
      var classesBody = document.getElementById('classesBody');
      clear(classesBody);
      classes.request_classes.forEach(function (item) {
        classesBody.appendChild(row([item.id, item.version, item.display_name, short(item.description), String(item.active === 1)]));
      });
    } catch (error) { showStatus('Orgs/seats/classes: ' + summarizeError(error), 'error'); }
  }
  document.getElementById('orgCreateBtn').addEventListener('click', async function () {
    var name = window.prompt('New org name');
    if (!name) return;
    try {
      var data = await api('/admin/api/orgs', { method: 'POST', body: { name: name, reason: 'operator created org via /admin' } });
      showStatus('Created org ' + data.org.org_id + ' (' + data.org.slug + '). Audit ' + data.audit_id + '.', 'ok');
      loadOrgsSeatsClasses();
      loadAuditRows();
    } catch (error) { showStatus('Create org: ' + summarizeError(error), 'error'); }
  });
  document.getElementById('classCreateBtn').addEventListener('click', async function () {
    var id = window.prompt('New request class id (lowercase, e.g. extended)');
    if (!id) return;
    var display = window.prompt('Display name');
    if (!display) return;
    try {
      var data = await api('/admin/api/request-classes', { method: 'POST', body: { id: id, display_name: display, reason: 'operator created request class via /admin' } });
      showStatus('Created request class ' + data.request_class.id + ' v' + data.request_class.version + '. Set its ceilings/price at scope request_class:' + data.request_class.id + '. Audit ' + data.audit_id + '.', 'ok');
      loadOrgsSeatsClasses();
      loadConfig();
      loadAuditRows();
    } catch (error) { showStatus('Create class: ' + summarizeError(error), 'error'); }
  });

  document.getElementById('credRegisterBtn').addEventListener('click', async function () {
    var body = {
      provider: document.getElementById('credProvider').value.trim(),
      account: document.getElementById('credAccount').value.trim() || undefined,
      secret_name: document.getElementById('credSecretName').value.trim(),
      store_id: document.getElementById('credStoreId').value.trim(),
      scopes: document.getElementById('credScopes').value.split(',').map(function (s) { return s.trim(); }).filter(function (s) { return s.length > 0; }),
      status: document.getElementById('credStatus').value,
      remote: document.getElementById('credRemote').value.trim() || undefined,
      flow: document.getElementById('credFlow').value.trim() || undefined,
      notes: document.getElementById('credNotes').value.trim() || undefined,
      reason: 'registered credential metadata reference via /admin',
    };
    try {
      var data = await api('/admin/api/credential-references', { method: 'POST', body: body });
      var msg = 'Registered metadata reference ' + data.reference.reference_id + ' for ' + data.reference.provider + ' (' + data.reference.secret_name + '). No credential value was stored — values live in Cloudflare Secrets Store. Audit ' + data.audit_id + '.';
      showStatus(msg, 'ok');
      appendConsole(msg, 'audit');
      loadCredentialReferences();
      loadAuditRows();
    } catch (error) { showStatus('Register credential reference: ' + summarizeError(error), 'error'); }
  });

  // ---- Keys --------------------------------------------------------------
  var scopeBox = document.getElementById('keyScopes');
  ['requests:create', 'requests:report', 'requests:read', 'requests:accept', 'requests:reject', 'usage:read'].forEach(function (scope) {
    var label = document.createElement('label');
    label.style.display = 'inline-block';
    label.style.marginRight = '10px';
    var box = document.createElement('input');
    box.type = 'checkbox';
    box.value = scope;
    box.className = 'keyScopeBox';
    box.style.minWidth = '0';
    if (scope !== 'requests:accept' && scope !== 'requests:reject') box.checked = true;
    label.appendChild(box);
    label.appendChild(document.createTextNode(' ' + scope));
    scopeBox.appendChild(label);
  });
  function keyStatusOf(key) {
    if (key.revoked_at) return 'revoked';
    if (key.expires_at && new Date(key.expires_at).getTime() <= Date.now()) return 'expired';
    return 'active';
  }
  async function loadKeys() {
    try {
      var data = await api('/admin/api/keys');
      var cards = document.getElementById('keyCards');
      clear(cards);
      var body = document.getElementById('keysBody');
      clear(body);
      data.keys.forEach(function (key) {
        var status = keyStatusOf(key);
        var card = el('article', 'key-card');
        var head = el('div', 'row');
        head.appendChild(el('h4', '', key.prefix));
        head.appendChild(el('span', 'pill ' + (status === 'active' ? 'ok' : 'danger'), status));
        card.appendChild(head);
        var kv = el('dl', 'kv');
        kv.appendChild(el('dt', '', 'Account / org'));
        kv.appendChild(el('dd', '', key.org_id));
        kv.appendChild(el('dt', '', 'Env'));
        kv.appendChild(el('dd', '', key.env));
        kv.appendChild(el('dt', '', 'Credential'));
        kv.appendChild(el('dd', '', 'prefix ' + key.prefix + ' (full key never shown again)'));
        kv.appendChild(el('dt', '', 'Access'));
        kv.appendChild(el('dd', '', key.scopes.join(', ')));
        kv.appendChild(el('dt', '', 'Authority'));
        kv.appendChild(el('dd', '', key.is_acceptance_authority ? 'acceptance authority · seat ' + short(key.seat_id) : 'operator access'));
        kv.appendChild(el('dt', '', 'Last used'));
        kv.appendChild(el('dd', '', short(key.last_used_at)));
        kv.appendChild(el('dt', '', 'Expires'));
        kv.appendChild(el('dd', '', short(key.expires_at)));
        kv.appendChild(el('dt', '', 'Key id'));
        kv.appendChild(el('dd', '', key.key_id));
        card.appendChild(kv);
        var actions = el('div', 'actions');
        if (!key.revoked_at) {
          var reauth = el('button', '', 'Re-authorize');
          reauth.type = 'button';
          reauth.addEventListener('click', function () {
            reauthorizeKey(key, 're-authorized from credential card').catch(function (error) { showStatus('Re-authorize: ' + summarizeError(error), 'error'); appendConsole('Re-authorize failed: ' + summarizeError(error), 'error'); });
          });
          actions.appendChild(reauth);
          var signOut = el('button', 'secondary', 'Sign out');
          signOut.type = 'button';
          signOut.addEventListener('click', function () {
            if (!window.confirm('Sign out key ' + key.prefix + '? This revokes it immediately; the ledger is not touched.')) return;
            revokeKeyCommand(key.key_id, 'signed out via admin console').then(function (data) {
              appendConsole('Signed out key ' + data.key_id + ' (' + data.prefix + '). Next request will be rejected immediately; ledger untouched. Audit ' + (data.audit_id || 'n/a') + '.', 'audit');
            }).catch(function (error) { showStatus('Sign out: ' + summarizeError(error), 'error'); });
          });
          actions.appendChild(signOut);
          var revoke = el('button', 'danger', 'Revoke');
          revoke.type = 'button';
          revoke.addEventListener('click', function () {
            var why = window.prompt('Reason for revoking key ' + key.prefix + ' (required for the audit trail)', 'revoked from credential card');
            if (why === null) return;
            if (!why.trim()) { showStatus('Revoke cancelled: a reason is required for the audit trail.', 'error'); return; }
            revokeKeyCommand(key.key_id, why.trim()).then(function (data) {
              appendConsole('Revoked key ' + data.key_id + ' (' + data.prefix + '). Next request will be rejected immediately; ledger untouched. Audit ' + (data.audit_id || 'n/a') + '.', 'audit');
            }).catch(function (error) { showStatus('Revoke: ' + summarizeError(error), 'error'); });
          });
          actions.appendChild(revoke);
        } else {
          actions.appendChild(el('span', 'hint', 'Revoked ' + short(key.revoked_at) + ' — retained for audit; use Issue to create a replacement.'));
        }
        card.appendChild(actions);
        cards.appendChild(card);

        var revokeRowBtn = document.createElement('button');
        revokeRowBtn.type = 'button';
        revokeRowBtn.className = 'danger';
        revokeRowBtn.textContent = 'Revoke';
        revokeRowBtn.addEventListener('click', function () {
          document.getElementById('revokeKeyId').value = key.key_id;
          document.getElementById('revokeBtn').click();
        });
        body.appendChild(row([
          key.key_id, key.prefix, key.org_id, key.env, key.scopes.join(', '), key.is_acceptance_authority ? 'yes' : 'no',
          short(key.seat_id), key.created_at, short(key.last_used_at), short(key.expires_at), short(key.revoked_at), key.revoked_at ? '' : revokeRowBtn,
        ]));
      });
    } catch (error) { showStatus('Keys: ' + summarizeError(error), 'error'); }
  }
  document.getElementById('keyIssueBtn').addEventListener('click', async function () {
    var scopes = [];
    document.querySelectorAll('.keyScopeBox').forEach(function (box) { if (box.checked) scopes.push(box.value); });
    var authority = document.getElementById('keyAuthority').checked;
    var body = {
      org_id: document.getElementById('keyOrg').value,
      env: document.getElementById('keyEnv').value,
      scopes: scopes,
      is_acceptance_authority: authority,
      label: document.getElementById('keyLabel').value.trim() || undefined,
      expires_at: document.getElementById('keyExpires').value.trim() || undefined,
    };
    if (authority) {
      var seatId = document.getElementById('keySeatId').value.trim();
      if (seatId) body.seat_id = seatId;
      else body.seat_holder = document.getElementById('keySeatHolder').value.trim() || 'owner';
    }
    try {
      var data = await api('/admin/api/keys', { method: 'POST', body: body });
      showKeyReveal(data);
      document.getElementById('keyLabel').value = '';
      var issuedMsg = 'Issued key ' + data.key_id + ' (prefix ' + data.prefix + '). Its plaintext is in the secure reveal panel only — never in the console transcript, audit log or browser storage. Audit ' + data.audit_id + '.';
      showStatus(issuedMsg, 'ok');
      appendConsole(issuedMsg, 'audit');
      loadKeys();
      loadAuditRows();
    } catch (error) { showStatus('Issue key: ' + summarizeError(error), 'error'); }
  });
  document.getElementById('revealCopyBtn').addEventListener('click', async function () {
    var input = document.getElementById('revealKeyValue');
    try { await navigator.clipboard.writeText(input.value); showStatus('Copied the plaintext key from the secure reveal panel to the clipboard.', 'ok'); } catch (e) { input.select(); showStatus('Select and copy the plaintext key from the reveal panel manually.', ''); }
  });
  document.getElementById('revealHideBtn').addEventListener('click', function () {
    hideKeyReveal();
    showStatus('Reveal panel closed; the plaintext was cleared from the page. Only the hash and display prefix are stored.', 'ok');
  });
  document.getElementById('revealModal').addEventListener('click', function (event) {
    if (event.target === document.getElementById('revealModal')) hideKeyReveal();
  });
  document.getElementById('consoleSend').addEventListener('click', function () {
    var raw = consoleInput.value;
    consoleInput.value = '';
    runConsoleCommand(raw);
  });
  consoleInput.addEventListener('keydown', function (event) {
    if (event.key === 'Enter') {
      var raw = consoleInput.value;
      consoleInput.value = '';
      runConsoleCommand(raw);
    }
  });
  document.getElementById('consoleClear').addEventListener('click', function () { clear(consoleLog); });
  buildConsoleChips();
  document.getElementById('revokeBtn').addEventListener('click', async function () {
    var keyId = document.getElementById('revokeKeyId').value.trim();
    if (!keyId) { showStatus('Enter a key id to revoke.', 'error'); return; }
    try {
      var data = await api('/admin/api/keys/' + encodeURIComponent(keyId) + '/revoke', { method: 'POST', body: { reason: document.getElementById('revokeReason').value.trim() || undefined } });
      var revokeMsg = 'Revoked key ' + data.key_id + ' (prefix ' + data.prefix + '). It will be rejected on the next request immediately; the ledger was not modified. Audit ' + (data.audit_id || 'n/a (already revoked)') + '.';
      showStatus(revokeMsg, 'ok');
      appendConsole(revokeMsg, 'audit');
      document.getElementById('revokeKeyId').value = '';
      loadKeys();
      loadAuditRows();
    } catch (error) { showStatus('Revoke: ' + summarizeError(error), 'error'); }
  });

  // ---- Ledger ------------------------------------------------------------
  function ledgerQuery() {
    var parts = [];
    var org = document.getElementById('ldgOrg').value.trim();
    var result = document.getElementById('ldgResult').value;
    var billable = document.getElementById('ldgBillable').value;
    if (org) parts.push('org_id=' + encodeURIComponent(org));
    if (result) parts.push('acceptance_result=' + encodeURIComponent(result));
    if (billable) parts.push('billable=' + encodeURIComponent(billable));
    return parts.length ? '?' + parts.join('&') : '';
  }
  async function loadLedger() {
    try {
      var data = await api('/admin/api/ledger' + ledgerQuery() + (ledgerQuery() ? '&' : '?') + 'limit=200');
      var body = document.getElementById('ledgerBody');
      clear(body);
      data.rows.forEach(function (item) {
        var view = document.createElement('button');
        view.type = 'button';
        view.className = 'secondary';
        view.textContent = 'View';
        view.addEventListener('click', async function () {
          try {
            var detail = await api('/admin/api/ledger/' + encodeURIComponent(item.request_id));
            var pre = document.getElementById('ledgerDetail');
            pre.hidden = false;
            pre.textContent = JSON.stringify(detail, null, 2);
          } catch (error) { showStatus('Ledger detail: ' + summarizeError(error), 'error'); }
        });
        body.appendChild(row([
          item.request_id, item.request_class, item.acceptance_result, item.billable ? 'true' : 'false',
          short(item.customer_price_usd), short(item.quoted_price_usd), short(item.internal_cost_actual), short(item.internal_cost_estimate),
          short(item.reconciliation_delta), item.revision, item.closed_at, view,
        ]));
      });
      showStatus('Ledger loaded: ' + data.rows.length + ' effective row(s) of ' + data.count + ' matching.', 'ok');
    } catch (error) { showStatus('Ledger: ' + summarizeError(error), 'error'); }
  }
  async function downloadAdmin(format, orgFilter) {
    try {
      var query = orgFilter ? '?org_id=' + encodeURIComponent(orgFilter) : ledgerQuery();
      var res = await fetch('/admin/api/ledger/export.' + format + query, { headers: { Authorization: 'Bearer ' + adminKey() } });
      if (!res.ok) { showStatus('Admin export failed: HTTP ' + res.status, 'error'); return; }
      var blob = await res.blob();
      var url = URL.createObjectURL(blob);
      var link = document.createElement('a');
      link.href = url;
      link.download = 'billing-ledger.' + format;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    } catch (error) { showStatus('Admin export: ' + summarizeError(error), 'error'); }
  }
  document.getElementById('ldgRefreshBtn').addEventListener('click', loadLedger);
  document.getElementById('ldgCsvBtn').addEventListener('click', function () { downloadAdmin('csv'); });
  document.getElementById('ldgJsonBtn').addEventListener('click', function () { downloadAdmin('json'); });
  document.getElementById('recBtn').addEventListener('click', async function () {
    var requestId = document.getElementById('recRequest').value.trim();
    if (!requestId) { showStatus('Enter a request id to reconcile.', 'error'); return; }
    var body = { reason: document.getElementById('recReason').value.trim() };
    var total = document.getElementById('recTotal').value.trim();
    if (total) body.internal_cost_actual_usd = Number(total);
    var invoice = document.getElementById('recInvoice').value.trim();
    if (invoice) body.provider_invoice_ref = invoice;
    try {
      var data = await api('/admin/api/ledger/' + encodeURIComponent(requestId) + '/reconcile', { method: 'POST', body: body });
      var recMsg = 'Reconciled ' + data.request_id + ': revision ' + data.revision + ' supersedes ' + data.supersedes_ledger_id + '; actual $' + short(data.internal_cost_actual) + ', delta $' + short(data.reconciliation_delta) + '. Billable and customer price are unchanged. Audit ' + data.audit_id + '.';
      showStatus(recMsg, 'ok');
      appendConsole(recMsg, 'audit');
      document.getElementById('ledgerDetail').hidden = true;
      loadLedger();
      loadAuditRows();
    } catch (error) { showStatus('Reconcile: ' + summarizeError(error), 'error'); }
  });

  // ---- Egress ------------------------------------------------------------
  async function loadEgress() {
    try {
      var data = await api('/admin/api/egress-dispositions?limit=100');
      var body = document.getElementById('egressBody');
      clear(body);
      data.dispositions.forEach(function (item) {
        body.appendChild(row([item.disposition_id, item.destination_host, short(item.destination_port), item.verdict, short(item.org_id), short(item.request_id), item.reason, item.source, item.recorded_by, item.observed_at]));
      });
      document.getElementById('egressPolicy').textContent = JSON.stringify(data.policy, null, 2);
    } catch (error) { showStatus('Egress: ' + summarizeError(error), 'error'); }
  }
  document.getElementById('egBtn').addEventListener('click', async function () {
    var body = {
      destination_host: document.getElementById('egHost').value.trim(),
      reason: document.getElementById('egReason').value.trim(),
      source: 'zero-trust-gateway',
    };
    var port = document.getElementById('egPort').value;
    if (port) body.destination_port = Number(port);
    var org = document.getElementById('egOrg').value.trim();
    if (org) body.org_id = org;
    var req = document.getElementById('egRequest').value.trim();
    if (req) body.request_id = req;
    var rule = document.getElementById('egRule').value.trim();
    if (rule) body.rule_id = rule;
    try {
      var data = await api('/admin/api/egress-dispositions', { method: 'POST', body: body });
      showStatus('Recorded denied egress disposition ' + data.disposition.disposition_id + ' for ' + data.disposition.destination_host + '. Audit ' + data.audit_id + '.', 'ok');
      appendConsole('Recorded denied egress disposition ' + data.disposition.disposition_id + ' for ' + data.disposition.destination_host + ' (' + data.disposition.reason + '). Audit ' + data.audit_id + '.', 'audit');
      document.getElementById('egHost').value = '';
      document.getElementById('egReason').value = '';
      loadEgress();
      loadAuditRows();
    } catch (error) { showStatus('Egress disposition: ' + summarizeError(error), 'error'); }
  });

  // ---- Routing / audit ---------------------------------------------------
  document.getElementById('routingBtn').addEventListener('click', async function () {
    try {
      var data = await api('/admin/api/routing');
      var pre = document.getElementById('routingOut');
      pre.hidden = false;
      pre.textContent = JSON.stringify(data, null, 2);
      showStatus('Routing view loaded (server-side; from pinned config + effective ledger).', 'ok');
    } catch (error) { showStatus('Routing: ' + summarizeError(error), 'error'); }
  });
  // Load the append-only admin audit log (key issue/revoke, org/seat/class creation, reconciliations, egress dispositions).
  async function loadAuditRows() {
    try {
      var data = await api('/admin/api/audit?limit=100');
      var body = document.getElementById('auditBody');
      clear(body);
      data.audit.forEach(function (item) {
        body.appendChild(row([item.at, item.actor, item.action, (item.target_type || '') + ':' + (item.target_id || ''), short(item.reason), item.detail_json || '']));
      });
    } catch (error) {
      // /admin/api/audit is optional; keep the placeholder row rather than failing the page.
    }
  }

  document.getElementById('connectBtn').addEventListener('click', function () {
    try { window.sessionStorage.setItem('aios_admin_token', adminKey()); } catch (e) {}
    refreshAll();
    loadAuditRows();
    if (consoleLog.childNodes.length === 0) {
      appendConsole('Connected. This console runs the same audited operator actions as the forms on this page; every mutating command answers with its audit id. Type help to see the commands. Plaintext keys are shown only in the secure reveal panel.', 'operator');
    }
    showStatus('Connected. Every admin mutation below is audited.', 'ok');
  });
  document.getElementById('refreshBtn').addEventListener('click', function () { refreshAll(); loadAuditRows(); });
  if (saved) { refreshAll(); loadAuditRows(); }
  if (consoleLog && consoleLog.childNodes.length === 0) {
    appendConsole('Operator console ready. Type help to see the commands. Plaintext keys are shown only in the secure reveal panel, never in this transcript.', 'operator');
  }
})();
</script>
</body>
</html>
`
