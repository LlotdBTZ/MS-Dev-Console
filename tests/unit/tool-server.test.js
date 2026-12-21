// The cockpit tool server (Assistant._buildServer and the per-area methods it
// calls): which tools each kind of agent gets, on every engine. These lists
// are a boundary, not a convenience. The Email agent reads untrusted client
// mail and the orchestrator reads tickets minted from it, so neither may reach
// a tenant or the web; the Dashboard only reads recorded work. A change here
// should be a decision, so it fails a test until the list below is updated.
//
// Built with a fake tool() and no tenant, store or engine: nothing is called,
// only defined. Portal tickets are off, so ticket_from_portal and
// ticket_link_portal (which need them) are absent from every list.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Assistant } = require('../../src/assistant');

const TICKETS = 'ticket_list ticket_projects ticket_read ticket_create ticket_from_email ticket_update ticket_claim ticket_release ticket_comment ticket_project_create';
const EXPECTED = {
  tenant: 'graph_read graph_write azure_read log_query hunting_query pim_role_settings azure_write service_messages service_health portal_list portal_screenshot current_page portal_snapshot portal_navigate portal_scroll portal_click portal_type portal_click_at portal_type_at ps_connect_exchange ps_connect_graph ps_run make_docx mail_list_accounts mail_search mail_read mail_draft request_approval lowrisk_propose assistant_handoff graph_elevate playbook_find playbook_open ' + TICKETS + ' ticket_from_service_message capture_evidence review_evidence config_snapshot config_diff config_snapshots terraform_run acr_remote_build web_fetch notes_update',
  email: 'mail_list_accounts mail_search mail_read mail_draft make_docx request_approval assistant_handoff ' + TICKETS + ' notes_update',
  ticket: 'request_approval assistant_handoff ' + TICKETS + ' ticket_assign notes_update',
  playbook: 'make_docx request_approval assistant_handoff playbook_find playbook_open playbook_updates playbook_update_diff playbook_update_resolve ticket_list ticket_read ticket_create ticket_project_create web_fetch notes_update',
  dashboard: 'assistant_handoff ticket_list ticket_read notes_update',
};

function build(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-toolserver-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profiles = ['tenant', 'email', 'ticket', 'playbook', 'dashboard'].map((kind) => ({
    id: 'p-' + kind, name: kind, cloud: 'commercial',
    ...(kind === 'tenant' ? { tenant: 'contoso' } : { kind }),
    workspace: path.join(dir, kind),
  }));
  for (const p of profiles) fs.mkdirSync(p.workspace, { recursive: true });
  const store = { data: { profiles, activeCloud: 'commercial', mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profiles[0] };
  const a = new Assistant({ store, dataDir: dir, userDataDir: dir, cloudName: (c) => c });
  const tool = (name, description, inputSchema, handler) => ({ name, description, inputSchema, handler });
  const createSdkMcpServer = (cfg) => cfg;
  return (kind, engine, background = false) => {
    const p = profiles.find((x) => (x.kind || 'tenant') === kind);
    return a._buildServer(p, { tool, createSdkMcpServer }, 'approve', { left: 5 }, background, engine).tools;
  };
}

test('each kind of agent gets exactly its tools, in order, on Claude', (t) => {
  const tools = build(t);
  for (const [kind, names] of Object.entries(EXPECTED)) {
    assert.equal(tools(kind, 'claude').map((x) => x.name).join(' '), names, kind);
  }
});

test('Codex and the Custom API get the same tools, less lowrisk_propose', (t) => {
  const tools = build(t);
  for (const engine of ['codex', 'custom']) {
    for (const [kind, names] of Object.entries(EXPECTED)) {
      const want = names.split(' ').filter((n) => n !== 'lowrisk_propose').join(' ');
      assert.equal(tools(kind, engine).map((x) => x.name).join(' '), want, kind + ' on ' + engine);
    }
  }
});

test('a background run is given the same tools as one the operator watches', (t) => {
  const tools = build(t);
  for (const kind of Object.keys(EXPECTED)) {
    assert.deepEqual(tools(kind, 'claude', true).map((x) => x.name), tools(kind, 'claude').map((x) => x.name), kind);
  }
});

test('no agent without tenant access can reach a tenant, a shell or the web', (t) => {
  const tools = build(t);
  const tenantReach = /^(graph_|azure_|ps_|portal_|current_page|terraform_run|acr_remote_build|service_|config_|capture_evidence|review_evidence|web_fetch)/;
  for (const kind of ['email', 'ticket', 'dashboard']) {
    const reach = tools(kind, 'claude').map((x) => x.name).filter((n) => tenantReach.test(n));
    assert.deepEqual(reach, [], kind);
  }
});

test('every tool has a description and a handler', (t) => {
  const tools = build(t);
  for (const kind of Object.keys(EXPECTED)) {
    for (const x of tools(kind, 'claude')) {
      assert.ok(typeof x.description === 'string' && x.description.length > 20, kind + ' ' + x.name + ' description');
      assert.equal(typeof x.handler, 'function', kind + ' ' + x.name + ' handler');
    }
  }
});
