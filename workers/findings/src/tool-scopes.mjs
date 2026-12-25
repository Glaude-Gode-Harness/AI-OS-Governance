/**
 * tool-scopes.mjs — the single source of truth for which MCP tools are
 * read-only and which mutate state, plus the OAuth scope filter applied to
 * tools/list and tools/call.
 *
 * Classification is by what the handler actually does, not by what its
 * description claims:
 *   read  — a query that does not write FINDINGS_DB, BI_DB or send a relay.
 *   write — inserts/updates/deletes, claims/completes an assignment, submits
 *           an artifact, posts a message, runs a healthcheck that writes
 *           health/checks and may notify, or registers a registry artifact.
 *
 * Fail closed: a tool name that is not in READ_TOOLS is treated as a write.
 * An OAuth token without mcp:write therefore cannot list or call it, even if
 * a future tool is added without updating this file.
 */
export const READ_SCOPE = 'mcp:read'
export const WRITE_SCOPE = 'mcp:write'
export const OFFLINE_SCOPE = 'offline_access'

export const READ_TOOLS = Object.freeze([
  // findings (FINDING_TOOLS)
  'list_findings', 'get_finding', 'finding_stats', 'list_domains',
  // agents (AGENT_TOOLS)
  'profile_get', 'profile_history', 'profile_peers', 'validated_leaderboard',
  'list_company_messages', 'get_agent_profile', 'list_agents', 'agent_leaderboard',
  // planning (PLANNING_TOOLS)
  'planning_assignment_list', 'planning_assignment_get', 'planning_artifact_list',
  'planning_artifact_get', 'planning_disposition_list',
  // roles (ROLE_TOOLS)
  'role_list', 'role_get',
  // runbooks (RUNBOOK_TOOLS)
  'runbook_list', 'runbook_get', 'pit_stop_list',
  // governance (GOVERNANCE_TOOLS)
  'incident_list', 'incident_get', 'governance_report_get',
  // memory (MEMORY_TOOLS)
  'memory_settings_get', 'owner_profile_get', 'memory_health_get',
  'memory_request_list', 'memory_request_get',
  // BI read (BI_READ_TOOLS)
  'bi_search', 'bi_get_claim', 'bi_get_vertical', 'bi_list_rules',
  'bi_get_template', 'bi_get_product', 'bi_get_weight_profile', 'bi_get_boost_state',
  // approval routing (APPROVAL_ROUTING_TOOLS)
  'approval_routing_get', 'approval_plan_get',
  // project manager (PM_TOOLS)
  'project_task_get', 'project_task_list', 'project_goals_list', 'project_focus_get',
  'project_agents_list', 'project_activity_list', 'project_dashboard', 'project_usage_get',
  // harness profile registry read tools (PROFILE_TOOLS)
  'harness_profile_list', 'harness_profile_get',
  // project payload (PAYLOAD_TOOLS)
  'payload_get', 'payload_list', 'payload_missing',
  // durable registry (REGISTRY_TOOLS)
  'registry_search', 'registry_describe', 'registry_load',
  // AI OS app registry (APP_REGISTRY_TOOLS) — reads, bearer/OAuth mcp:read gate
  'app_registry_list', 'app_registry_get',
])

export const WRITE_TOOLS = Object.freeze([
  // findings (FINDING_TOOLS)
  'add_finding', 'update_finding', 'delete_finding', 'classify_finding', 'import_findings',
  // agents (AGENT_TOOLS)
  'register_agent', 'record_agent_run', 'post_company_message', 'delete_company_message',
  // planning (PLANNING_TOOLS)
  'planning_assignment_claim', 'planning_assignment_complete', 'planning_artifact_submit',
  'planning_assignment_update', 'planning_assignment_create',
  // roles (ROLE_TOOLS)
  'role_create', 'role_update', 'role_component_add', 'role_component_remove',
  // runbooks (RUNBOOK_TOOLS)
  'pit_stop_create', 'runbook_create', 'runbook_patch',
  // governance (GOVERNANCE_TOOLS)
  'incident_propose_repair', 'incident_update',
  // memory (MEMORY_TOOLS)
  'memory_settings_update', 'owner_profile_update', 'memory_request_create',
  'memory_request_respond', 'memory_health_record',
  // approval routing (APPROVAL_ROUTING_TOOLS)
  'artifact_decision', 'gate_result_record',
  // project manager (PM_TOOLS)
  'project_intake', 'project_task_update',
  // project payload (PAYLOAD_TOOLS)
  'payload_post', 'payload_healthcheck',
  // durable registry (REGISTRY_TOOLS)
  'registry_register',
  // container invocation (CONTAINER_INVOKE_TOOLS) — writes the idempotency/receipt row
  'container_invoke',
  // AI OS app registry (APP_REGISTRY_TOOLS) — writes, Host-only (x-host-token)
  'app_registry_register', 'app_registry_update',
])

const readSet = new Set(READ_TOOLS)
const writeSet = new Set(WRITE_TOOLS)

/** 'read' | 'write'; unknown names fail closed as 'write'. */
export function toolAccess(name) {
  if (writeSet.has(name)) return 'write'
  if (readSet.has(name)) return 'read'
  return 'write'
}

export function isKnownTool(name) {
  return readSet.has(name) || writeSet.has(name)
}

/** True only when the token carries mcp:write. */
export function hasWriteScope(scopes) {
  return Array.isArray(scopes) && scopes.includes(WRITE_SCOPE)
}

export function hasReadScope(scopes) {
  return Array.isArray(scopes) && scopes.includes(READ_SCOPE)
}

/**
 * tools/list filter for an OAuth token. `scopes === null/undefined` means the
 * legacy shared token (not OAuth) and returns the full catalogue unchanged.
 */
export function filterToolsForScopes(tools, scopes) {
  if (scopes === null || scopes === undefined) return tools
  if (hasWriteScope(scopes)) return tools
  return tools.filter((tool) => readSet.has(tool.name))
}

/** Whether an OAuth-scoped token may call `name`. Legacy (null) always may at this layer. */
export function scopeAllowsTool(name, scopes) {
  if (scopes === null || scopes === undefined) return true
  if (hasWriteScope(scopes)) return true
  return readSet.has(name)
}

/**
 * Structured refusal for an OAuth token that calls a write tool without
 * mcp:write. Returned as an MCP tool error (isError: true) with a clear scope
 * code so a model can report it without triggering a step-up authorization
 * (this server does not grant mcp:write to the advisor).
 */
export function writeScopeRefusal(name, scopes) {
  const held = Array.isArray(scopes) && scopes.length ? scopes.join(' ') : '(none)'
  const message = `insufficient_scope: tool ${name} is a write tool and requires the ${WRITE_SCOPE} scope; this token has ${held}`
  return {
    ok: false,
    status: 403,
    error: 'insufficient_scope',
    requiredScope: WRITE_SCOPE,
    tool: name,
    errors: [message],
  }
}
