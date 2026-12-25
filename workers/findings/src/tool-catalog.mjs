/**
 * tool-catalog.mjs — the exact tools/list merge for the findings MCP server.
 * Shared by the Worker and the tests so the catalogue and its scope
 * classification cannot drift.
 */
import { FINDING_TOOLS } from './finding-tools.mjs'
import { AGENT_TOOLS } from './agents.mjs'
import { PLANNING_TOOLS } from './planning.mjs'
import { ROLE_TOOLS } from './roles.mjs'
import { RUNBOOK_TOOLS } from './runbooks.mjs'
import { GOVERNANCE_TOOLS } from './governance.mjs'
import { MEMORY_TOOLS } from './memory.mjs'
import { BI_READ_TOOLS } from './bi-read.mjs'
import { APPROVAL_ROUTING_TOOLS } from './approval-routing.mjs'
import { PM_TOOLS } from './pm-api.mjs'
import { PROFILE_TOOLS } from './profile-api.mjs'
import { PAYLOAD_TOOLS } from './payload-api.mjs'
import { REGISTRY_TOOLS } from './registry.mjs'
import { CONTAINER_INVOKE_TOOLS } from './container-invoke.mjs'
import { APP_REGISTRY_TOOLS } from './app-registry.mjs'

export const MCP_TOOL_GROUPS = Object.freeze({
  FINDING_TOOLS,
  AGENT_TOOLS,
  PLANNING_TOOLS,
  ROLE_TOOLS,
  RUNBOOK_TOOLS,
  GOVERNANCE_TOOLS,
  MEMORY_TOOLS,
  BI_READ_TOOLS,
  APPROVAL_ROUTING_TOOLS,
  PM_TOOLS,
  PROFILE_TOOLS,
  PAYLOAD_TOOLS,
  REGISTRY_TOOLS,
  CONTAINER_INVOKE_TOOLS,
  APP_REGISTRY_TOOLS,
})

export const MCP_TOOLS = Object.freeze([
  ...FINDING_TOOLS,
  ...AGENT_TOOLS,
  ...PLANNING_TOOLS,
  ...ROLE_TOOLS,
  ...RUNBOOK_TOOLS,
  ...GOVERNANCE_TOOLS,
  ...MEMORY_TOOLS,
  ...BI_READ_TOOLS,
  ...APPROVAL_ROUTING_TOOLS,
  ...PM_TOOLS,
  ...PROFILE_TOOLS,
  ...PAYLOAD_TOOLS,
  ...REGISTRY_TOOLS,
  ...CONTAINER_INVOKE_TOOLS,
  ...APP_REGISTRY_TOOLS,
])
