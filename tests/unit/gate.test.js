// The approval gate (Assistant._canUseTool) in Approve mode, on a tenant
// profile with no ticket: which calls pass, which are refused, and which stop
// for the operator on a card (and what kind of card). Every card is declined,
// so nothing runs. A change to any outcome here should be a decision, so it
// fails until the list below is updated.
//
// No tenant, store or engine behind it: the gate only decides. Changes to a
// tenant are refused because no ticket tracks them; with a ticket they would
// raise a card instead, which this test does not cover.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Assistant } = require('../../src/assistant');

const C = (n) => 'mcp__cockpit__' + n;

test('Approve mode with no ticket: each call passes, is refused, or raises its card', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const profile = { id: 'pt', name: 'Tenant', cloud: 'commercial', tenant: 'contoso', workspace: ws };
  const store = { data: { profiles: [profile], activeCloud: 'commercial', mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  const a = new Assistant({ store, dataDir: dir, userDataDir: dir, cloudName: (c) => c });

  const CASES = [
    [C('request_approval'), { summary: 'Approve the no-op test action', details: 'nothing happens' }, 'card confirm'],
    [C('graph_elevate'), { scopes: ['Policy.Read.All'], reason: 'read policies' }, 'deny untracked'],
    [C('graph_write'), { method: 'PATCH', path: '/policies/x', body: { a: 1 }, summary: 'change a policy' }, 'deny untracked'],
    [C('azure_write'), { method: 'PUT', path: '/subscriptions/s/resourceGroups/r', body: {}, summary: 'make a group' }, 'deny untracked'],
    [C('ps_run'), { script: 'Get-Mailbox', summary: 'list mailboxes' }, 'deny untracked'],
    [C('ps_connect_exchange'), {}, 'card pwsh'],
    [C('terraform_run'), { action: 'plan', dir: 'tf' }, 'allow'],
    [C('terraform_run'), { action: 'apply', dir: 'tf' }, 'deny untracked'],
    [C('acr_remote_build'), { registry: 'r', image: 'i:1', context: '.' }, 'deny untracked'],
    [C('workspace_write'), { path: 'notes.txt', content: 'x' }, 'deny untracked'],
    [C('workspace_run'), { command: 'dir' }, 'deny untracked'],
    [C('portal_click'), { selector: '#save', intent: 'save', summary: 'click save' }, 'deny untracked'],
    [C('portal_click'), { selector: '#nav', intent: 'navigate' }, 'allow'],
    [C('portal_click_at'), { shot: 's1', x: 10, y: 20, label: 'Save', summary: 'click save' }, 'deny untracked'],
    [C('portal_click_at'), { shot: 's1', x: 10, y: 20, label: 'Users', intent: 'navigate' }, 'allow'],
    [C('portal_type_at'), { shot: 's1', x: 10, y: 20, text: 'x', label: 'Name' }, 'deny untracked'],
    [C('portal_type_at'), { shot: 's1', x: 10, y: 20, text: 'x', label: 'Search', intent: 'navigate' }, 'allow'],
    [C('web_fetch'), { url: 'https://learn.microsoft.com/' }, 'card confirm'],
    [C('playbook_update_resolve'), { file: 'x.md', choice: 'shipped' }, 'card confirm'],
    [C('mail_draft'), { mailbox: 'nobody', to: ['a@contoso.example'], subject: 's', body: 'b' }, 'deny'],
    [C('graph_read'), { path: '/organization' }, 'allow'],
    [C('log_query'), { workspaceId: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', query: 'SecurityAlert | take 1', timespan: 'P1D' }, 'allow'],
    ['Write', { file_path: path.join(ws, 'a.txt'), content: 'x' }, 'card file'],
    ['Edit', { file_path: path.join(ws, 'a.txt'), old_string: 'x', new_string: 'y' }, 'card file'],
    ['Bash', { command: 'echo hi' }, 'card bash'],
    ['Read', { file_path: path.join(ws, 'a.txt') }, 'allow'],
    ['WebSearch', { query: 'entra conditional access' }, 'allow'],
  ];
  for (const [toolName, input, want] of CASES) {
    let card = null;
    const handlers = { onApprovalRequest: (d) => { card = d; setImmediate(() => a.resolveApproval(d.id, false)); }, onText() {}, onTool() {}, onStatus() {} };
    const gate = a._canUseTool(profile, handlers, 'approve', new Set(), false, 'claude');
    const result = await gate(toolName, input, { toolUseID: 't1' });
    let got;
    if (card) {
      got = 'card ' + card.kind;
      assert.equal(result.behavior, 'deny', toolName + ': a declined card does not run');
    } else if (result.behavior === 'allow') {
      got = 'allow';
      assert.deepEqual(result.updatedInput, input, toolName + ': passed through unchanged');
    } else {
      got = /every change to a tenant must be tracked/.test(result.message || '') ? 'deny untracked' : 'deny';
    }
    assert.equal(got, want, toolName + ' ' + JSON.stringify(input).slice(0, 60));
  }
});

// The gate's list of cockpit tools that stop for a card is written by hand,
// and any cockpit tool missing from it runs with no card. This ties it to
// tool-classes: every destructive tool, called in Approve mode on a tenant
// with no ticket, is carded or refused, never simply allowed. A new
// destructive tool that the gate does not know about fails here.
test('Approve mode never lets a destructive tool through unasked', async (t) => {
  const { DESTRUCTIVE_TOOLS } = require('../../src/tool-classes');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const profile = { id: 'pt', name: 'Tenant', cloud: 'commercial', tenant: 'contoso', workspace: ws };
  const store = { data: { profiles: [profile], activeCloud: 'commercial', mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  const a = new Assistant({ store, dataDir: dir, userDataDir: dir, cloudName: (c) => c });
  for (const name of DESTRUCTIVE_TOOLS) {
    let carded = false;
    const handlers = { onApprovalRequest: (d) => { carded = true; setImmediate(() => a.resolveApproval(d.id, false)); }, onText() {}, onTool() {}, onStatus() {} };
    const gate = a._canUseTool(profile, handlers, 'approve', new Set(), false, 'claude');
    const result = await gate(C(name), { summary: 'test', path: '/x', method: 'DELETE', action: 'apply', intent: 'save', dir: 'tf' }, { toolUseID: 't1' });
    assert.ok(carded || result.behavior === 'deny', name + ' was allowed with no card');
  }
});

test('a gate that throws denies the call', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profile = { id: 'pt', name: 'Tenant', cloud: 'commercial', tenant: 'contoso', workspace: dir };
  const store = { data: { profiles: [profile], activeCloud: 'commercial', mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  const a = new Assistant({ store, dataDir: dir, userDataDir: dir, cloudName: (c) => c });
  a._touchesTicketRepo = () => { throw new Error('boom'); };
  const handlers = { onApprovalRequest() {}, onText() {}, onTool() {}, onStatus() {} };
  const gate = a._canUseTool(profile, handlers, 'auto', new Set(), false, 'claude');
  const result = await gate('Read', { file_path: path.join(dir, 'a.txt') }, { toolUseID: 't1' });
  assert.equal(result.behavior, 'deny');
});
