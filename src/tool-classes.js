// WHAT EACH COCKPIT TOOL DOES TO THE WORLD, in one place.
//
// These sets used to live twice: once in assistant.js for the MCP annotations
// and once in handoff.js for the WROTE marker in a handover brief. The copies
// drifted by 23 tools, so Codex was told ticket_create, make_docx and the
// workspace writes were read-only, and a turn that ran playbook_update_resolve
// could still be resumed automatically. One module, required by assistant.js,
// handoff.js and codex-mcp.js, so a tool is classified once and every reader
// agrees. It holds bare tool names (no mcp__cockpit__ prefix) and has no
// requires of its own, so the MCP bridge can describe a tool without loading
// the 13k-line assistant.
//
// This is a description of the tools, not the gate. Whether a call runs, and
// whether it raises a card first, is decided in Assistant._canUseTool.
'use strict';

// WRITES: the call changes something - a tenant, a mailbox, a live portal view,
// one of the operator's own applications, the operator's playbook library,
// Flightdeck's ticket store, the profile's workspace or notes, or the
// operator's task tracker. Used for the MCP readOnlyHint (a tool here is never
// advertised as read-only), for the WROTE marker in a handover brief, and by
// resumeSafety, which never resumes a turn that used one on its own.
const WRITING_TOOLS = new Set([
  // The tenant.
  'graph_write', 'azure_write', 'graph_elevate',
  'acr_remote_build',
  // apply creates and destroys Azure infrastructure, and init and fmt change
  // local state, so the tool as a whole writes whatever one call intends.
  'terraform_run',
  'portal_click', 'portal_type', 'portal_click_at', 'portal_type_at',
  'ps_run', 'ps_connect_exchange', 'ps_connect_graph',
  'mail_draft',
  'playbook_update_resolve',
  // Changes Flightdeck's own gate for this profile rather than the tenant, so
  // it writes but is not destructive.
  'lowrisk_propose',
  // The operator's own applications. They write, and two of them can send mail
  // to a client, so no MCP client may read them as safe. The four accounting
  // drafts create only pending proposals, drafts and notes, but they still
  // write.
  'app_org_approve', 'app_ticket_create', 'app_ticket_comment',
  'app_task_create', 'app_task_update',
  'app_time_propose', 'app_close_draft', 'app_invoice_analysis', 'app_owner_note',
  // One catalog operation: a payment, an invoice sent, a delete.
  'app_action',
  // Flightdeck's own ticket store.
  'ticket_create', 'ticket_update', 'ticket_claim', 'ticket_release', 'ticket_comment',
  'ticket_assign', 'ticket_project_create', 'ticket_from_email', 'ticket_from_service_message',
  'ticket_from_portal', 'ticket_link_portal',
  // The profile's own workspace: files written or a command run there.
  'workspace_write', 'workspace_edit', 'workspace_run',
  // Read the tenant, but write the document, evidence or snapshot they produce
  // into the workspace.
  'make_docx', 'capture_evidence', 'config_snapshot',
  // The agent's own working notes for the profile, which every later
  // conversation on it starts with. Flightdeck's file rather than the tenant's,
  // so it writes but is not destructive: a note can always be replaced.
  'notes_update',
  // The operator's task tracker (src/tasks.js): their own file outside
  // Flightdeck, added to but never deleted from.
  'task_update',
]);

// DESTRUCTIVE is a narrower claim than WRITING, and the difference is real.
// ps_connect_exchange installs a module and opens a session on the operator's
// own machine; mail_draft adds a draft to their mailbox; a ticket or a
// workspace file can be edited again. Those write, but none of them can take
// something away from a tenant, so calling them destructive would overstate
// them to every MCP client.
const DESTRUCTIVE_TOOLS = new Set([
  'graph_write', 'azure_write', 'graph_elevate',
  'acr_remote_build', 'terraform_run',
  'portal_click', 'portal_type', 'portal_click_at', 'portal_type_at', 'ps_run',
  'playbook_update_resolve',
  // A catalog operation can delete a record or void a payment, so no MCP
  // client may read it as merely writing.
  'app_action',
]);

// REACHES OUTSIDE: talks to Microsoft or another service, so its result
// depends on a world we do not control. Kept separate from WRITING_TOOLS
// because "reads a tenant" and "changes a tenant" are different promises; a
// tool can be in both (capture_evidence reads the tenant and writes a file).
const OUTSIDE_TOOLS = new Set([
  'graph_read', 'azure_read', 'log_query', 'service_messages', 'service_health',
  'pim_role_settings', 'hunting_query',
  'microsoft_learn_search',
  'mail_list', 'mail_search', 'mail_read',
  'portal_navigate', 'portal_scroll', 'portal_snapshot', 'portal_screenshot', 'current_page',
  'capture_evidence', 'config_snapshot',
  // Reaches further outside than anything else on this list: an address a
  // MODEL chose, on the public internet. Read-only and bounded by the address
  // rules in src/webfetch.js, but the address itself is model-written and goes
  // to that site, which is why the gate cards it once a conversation has read
  // untrusted text (UNTRUSTED_SOURCE_TOOLS in assistant.js).
  'web_fetch',
  // Reads one of the operator's own applications over the network. Read-only,
  // not local, and emphatically not a read of the tenant.
  'app_read',
  // AWS and Google Cloud API reads for their own profiles (src/cloud-read.js).
  'aws_read', 'gcp_read',
]);

// The writes that stay inside Flightdeck's own files on this machine: the
// ticket store, the profile workspace and a generated document. They write,
// but nothing outside sees the change, so they are not open-world.
const LOCAL_WRITING_TOOLS = new Set([
  'ticket_create', 'ticket_update', 'ticket_claim', 'ticket_release', 'ticket_comment',
  'ticket_assign', 'ticket_project_create', 'ticket_from_email', 'ticket_from_service_message',
  'ticket_from_portal', 'ticket_link_portal',
  'workspace_write', 'workspace_edit', 'workspace_run',
  'make_docx',
]);

// MICROSOFT ONLY: the call needs this profile's Microsoft sign-in (Graph, ARM,
// Log Analytics, Exchange or Graph PowerShell), an Azure CLI sign-in, or a
// Microsoft-published feed, or it works on Graph data (the config snapshots
// and the low-risk agreements). A profile in an AWS or Google Cloud cloud is
// built without these (Assistant._buildServer) and its gate refuses them
// (Assistant._canUseTool), because each one would otherwise ask graph-auth
// for a token it now refuses or run az against a folder with no sign-in.
// What stays for those profiles - portal automation, tickets, mail, notes,
// evidence, documents, playbooks, web_fetch - works the same in any cloud.
// tests/unit/tool-classes.test.js checks this set against the tenant tool list.
const MICROSOFT_TOOLS = new Set([
  'graph_read', 'graph_write', 'graph_elevate',
  'azure_read', 'azure_write', 'log_query', 'pim_role_settings', 'hunting_query',
  'service_messages', 'service_health', 'ticket_from_service_message',
  'ps_connect_exchange', 'ps_connect_graph', 'ps_run',
  'lowrisk_propose',
  'config_snapshot', 'config_diff', 'config_snapshots',
  'terraform_run', 'acr_remote_build',
]);

// The MCP annotations for one tool, by bare name. Honest rather than
// convenient: a tool that writes says so, and Flightdeck's gate is what stops
// it. Codex runs every cockpit tool with default_tools_approval_mode
// 'approve' (see Assistant._codexConfig), so an honest annotation never makes
// Codex refuse a call.
function toolAnnotations(bareName) {
  const writes = WRITING_TOOLS.has(bareName);
  return {
    readOnlyHint: !writes,
    destructiveHint: DESTRUCTIVE_TOOLS.has(bareName),
    idempotentHint: !writes,
    openWorldHint: OUTSIDE_TOOLS.has(bareName) || (writes && !LOCAL_WRITING_TOOLS.has(bareName)),
  };
}

module.exports = { WRITING_TOOLS, DESTRUCTIVE_TOOLS, OUTSIDE_TOOLS, LOCAL_WRITING_TOOLS, MICROSOFT_TOOLS, toolAnnotations };
