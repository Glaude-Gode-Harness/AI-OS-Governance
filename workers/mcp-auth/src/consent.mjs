/**
 * consent.mjs — pure HTML for the /authorize consent page and local error
 * pages. Every string that can come from the client (client name, domain,
 * redirect host, scopes) is escaped. No Worker/runtime imports.
 *
 * The page shows the client name, the requested scopes and the destination
 * hostname (and warns for a loopback destination), provides Allow and Deny,
 * and posts only the one-time `handle`; authorization is completed by the
 * handler after an explicit Allow (index.mjs).
 */
import { READ_SCOPE, WRITE_SCOPE, OFFLINE_SCOPE } from './config.mjs'

const SCOPE_LABELS = Object.freeze({
  [READ_SCOPE]: 'Read findings, roles, runbooks, planning, memory, BI, project manager, payload and registry data. No writes.',
  [WRITE_SCOPE]: 'Write data. Host-only: granted only to operator-allowlisted Host clients.',
  [OFFLINE_SCOPE]: 'Stay signed in: refresh access without asking again.',
})

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
}

function scopeLabel(scope) {
  return SCOPE_LABELS[scope] || 'Scope requested by the client.'
}

/**
 * @param {object} params
 * @param {import('@cloudflare/workers-oauth-provider').ConsentDescription} params.details
 * @param {string[]} params.requestedScopes
 * @param {string[]} params.grantedScopes
 * @param {string} params.handle one-time consent handle from beginConsent()
 */
export function renderConsentPage({ details, requestedScopes, grantedScopes, handle }) {
  const name = escapeHtml(details.clientName)
  const domain = details.clientDomain ? escapeHtml(details.clientDomain) : null
  const redirectHost = escapeHtml(details.redirectHost)
  const redirectUri = escapeHtml(details.redirectUri)
  const granted = new Set(grantedScopes)
  const rows = requestedScopes.map((scope) => {
    const isGranted = granted.has(scope)
    const status = isGranted
      ? 'Granted'
      : scope === WRITE_SCOPE
        ? 'Not granted (Host-only scope; this client is not on the Host allowlist)'
        : 'Not granted (not supported by this authorization server)'
    return `<li><code>${escapeHtml(scope)}</code> — ${escapeHtml(scopeLabel(scope))} <strong>${escapeHtml(status)}</strong></li>`
  }).join('\n')
  const grantedList = grantedScopes.map((scope) => `<code>${escapeHtml(scope)}</code>`).join(', ')
  const loopback = details.redirectIsLoopback
    ? '<p class="warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started signing in from it.</p>'
    : ''
  const publisher = domain
    ? `Published by <strong>${domain}</strong>.`
    : 'This app registered itself; its name is not verified.'

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize ${name}</title>
<style>
body { font-family: system-ui, sans-serif; max-width: 44rem; margin: 2rem auto; padding: 0 1rem; line-height: 1.45; }
code { background: #f2f2f2; padding: 0.05rem 0.25rem; border-radius: 3px; }
.warn { background: #fff4d6; padding: 0.6rem 0.8rem; border-left: 4px solid #b26a00; }
.actions { margin-top: 1.5rem; }
button { font-size: 1rem; padding: 0.5rem 1rem; margin-right: 0.5rem; }
</style>
</head>
<body>
<h1>Allow ${name} to access the Race Team findings MCP server?</h1>
<p>Client: <strong>${name}</strong> — ${publisher}</p>
<p>The client is <code>${escapeHtml(details.clientId)}</code>.</p>
<p>Access tokens will be sent to <strong>${redirectHost}</strong> (<code>${redirectUri}</code>).</p>
${loopback}
<h2>Requested scopes</h2>
<ul>
${rows}
</ul>
<p>If you allow, this server will grant: ${grantedList || '(none)'}.</p>
<form method="post" action="/authorize">
  <input type="hidden" name="handle" value="${escapeHtml(handle)}">
  <div class="actions">
    <button type="submit" name="decision" value="approve">Allow</button>
    <button type="submit" name="decision" value="deny">Deny</button>
  </div>
</form>
</body>
</html>
`
}

export function renderErrorPage(message) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorization error</title>
</head>
<body>
<h1>Authorization error</h1>
<p>${escapeHtml(message)}</p>
<p><a href="/">Race Team MCP authorization server</a></p>
</body>
</html>
`
}
