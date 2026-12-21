// AWS and Google Cloud profiles (phase 1: console pages only). Such a profile
// has no Microsoft sign-in, so every Microsoft path must refuse it rather than
// fall back to Commercial: the token broker, the agent's tool list, its gate
// and its prompt. These tests hold each of those lines on its own, so losing
// one is a failure even while the others still stand.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// graph-auth requires electron for BrowserWindow and safeStorage, neither of
// which the refusals below reach. Stubbed as fail-closed.test.js does.
const electronPath = require.resolve('electron');
if (!require.cache[electronPath]) {
  require.cache[electronPath] = {
    id: electronPath, filename: electronPath, loaded: true,
    exports: { BrowserWindow: class {}, safeStorage: { isAsyncEncryptionAvailable: async () => false } },
  };
}

const { providerOf, isOtherProviderCloud, endpointsFor } = require('../../src/clouds');
const { CLOUDS, PORTALS, portalsForCloud, otherCloudOf, isCatalogPortalHost, isGovCloud, CATEGORY_ORDER } = require('../../src/portals');
const { MICROSOFT_TOOLS } = require('../../src/tool-classes');
const { govWarning } = require('../../src/subtasks');
const { GraphAuth } = require('../../src/graph-auth');
const { Assistant } = require('../../src/assistant');

const C = (n) => 'mcp__cockpit__' + n;

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-other-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('providerOf names each cloud\'s provider, and nothing else is a cloud', () => {
  assert.equal(providerOf('commercial'), 'microsoft');
  assert.equal(providerOf('gcchigh'), 'microsoft');
  assert.equal(providerOf('aws'), 'aws');
  assert.equal(providerOf('gcp'), 'gcp');
  for (const id of ['__proto__', 'constructor', 'toString', 'dod', '', undefined, null, 7]) {
    assert.equal(providerOf(id), null, String(id));
    assert.equal(isOtherProviderCloud(id), false, String(id));
  }
  assert.equal(isOtherProviderCloud('aws'), true);
  assert.equal(isOtherProviderCloud('gcp'), true);
  assert.equal(isOtherProviderCloud('commercial'), false);
  // No Microsoft endpoint is ever handed out for them.
  assert.equal(endpointsFor('aws'), null);
  assert.equal(endpointsFor('gcp'), null);
});

test('the AWS and Google Cloud catalogs stay on their own https console hosts', () => {
  const own = { aws: ['console.aws.amazon.com'], gcp: ['console.cloud.google.com', 'admin.google.com'] };
  for (const id of ['aws', 'gcp']) {
    for (const p of PORTALS[id]) {
      assert.ok(CATEGORY_ORDER.includes(p.category), `${p.id}: category ${p.category} is not in CATEGORY_ORDER`);
      if (p.browser) continue;
      const u = new URL(p.url);
      assert.equal(u.protocol, 'https:', p.id);
      assert.ok(own[id].includes(u.hostname), `${p.id} is on ${u.hostname}`);
      assert.equal(p.media, undefined, `${p.id} must not get the microphone`);
    }
    // Every page reaches the launch surfaces with a short label.
    for (const p of portalsForCloud(id)) assert.ok(p.short && p.short.length <= 16, p.id);
  }
});

test('a page of one provider is another cloud\'s to a profile of a different one', () => {
  // A region-prefixed console host is under the console host.
  assert.equal(otherCloudOf('aws', 'https://us-east-1.console.aws.amazon.com/ec2/home'), '');
  assert.equal(otherCloudOf('commercial', 'https://us-east-1.console.aws.amazon.com/ec2/home'), 'aws');
  assert.equal(otherCloudOf('aws', 'https://portal.azure.com/'), 'commercial');
  assert.equal(otherCloudOf('gcp', 'https://console.aws.amazon.com/'), 'aws');
  assert.equal(otherCloudOf('aws', 'https://console.cloud.google.com/'), 'gcp');
  assert.equal(isCatalogPortalHost('aws', 'https://console.aws.amazon.com/iam/home'), true);
  assert.equal(isCatalogPortalHost('aws', 'https://evil.example/'), false);
});

test('only GCC High is a government cloud; an unknown id is treated as one', () => {
  assert.deepEqual(CLOUDS.filter((c) => c.gov).map((c) => c.id), ['gcchigh']);
  assert.equal(isGovCloud('aws'), false);
  assert.equal(isGovCloud('gcp'), false);
  assert.equal(isGovCloud('nope'), true);
  const added = [{ company: 'Example AI' }];
  assert.equal(govWarning({ cloud: 'aws', added }), null);
  assert.equal(govWarning({ cloud: 'gcp', added }), null);
  assert.ok(govWarning({ cloud: 'gcchigh', added }));
});

test('the token broker refuses an AWS or Google Cloud profile instead of signing in to Commercial', async (t) => {
  const auth = new GraphAuth({ persistPath: path.join(tmp(t), 'tokens.json') });
  for (const cloud of ['aws', 'gcp']) {
    const profile = { id: 'p-' + cloud, cloud };
    assert.throws(() => auth.cloudConfig(cloud), (e) => e.code === 'other-provider');
    assert.throws(() => auth.endpoint(cloud, 'graph'), (e) => e.code === 'other-provider');
    await assert.rejects(auth.getToken(profile, { allowInteractive: false }), (e) => e.code === 'other-provider');
    const seen = await auth.sessionAccount(profile);
    assert.equal(seen.upn, null);
    assert.equal(seen.error, 'other-provider');
  }
  // An unknown id keeps the old rule: Commercial.
  assert.equal(new URL(auth.cloudConfig('dod').authority).host, 'login.microsoftonline.com');
});

function assistantFor(t, cloud) {
  const dir = tmp(t);
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const profile = { id: 'p-' + cloud, name: 'Contoso', cloud, tenant: 'contoso-prod', workspace: ws };
  const store = { data: { profiles: [profile], activeCloud: cloud, mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  const a = new Assistant({ store, dataDir: dir, userDataDir: dir, cloudName: (c) => c });
  return { a, profile };
}

test('an AWS or Google Cloud profile is built without any Microsoft tool', (t) => {
  const TICKETS = 'ticket_list ticket_projects ticket_read ticket_create ticket_from_email ticket_update ticket_claim ticket_release ticket_comment ticket_project_create';
  // Each provider's own read tool comes first (src/cloud-read.js), then the
  // tools that work in any cloud.
  const REST = 'portal_list portal_screenshot current_page portal_snapshot portal_navigate portal_scroll portal_click portal_type portal_click_at portal_type_at make_docx mail_list_accounts mail_search mail_read mail_draft request_approval assistant_handoff playbook_find playbook_open ' + TICKETS + ' capture_evidence review_evidence web_fetch notes_update';
  const tool = (name, description, inputSchema, handler) => ({ name, description, inputSchema, handler });
  const createSdkMcpServer = (cfg) => cfg;
  for (const cloud of ['aws', 'gcp']) {
    const { a, profile } = assistantFor(t, cloud);
    const WANT = (cloud === 'aws' ? 'aws_read ' : 'gcp_read ') + REST;
    for (const engine of ['claude', 'codex', 'custom']) {
      const names = a._buildServer(profile, { tool, createSdkMcpServer }, 'approve', { left: 5 }, false, engine).tools.map((x) => x.name);
      assert.equal(names.join(' '), WANT, cloud + ' on ' + engine);
      assert.ok(!names.includes(cloud === 'aws' ? 'gcp_read' : 'aws_read'), 'never the other provider\'s');
      assert.deepEqual(names.filter((n) => MICROSOFT_TOOLS.has(n) || n.startsWith('app_')), [], cloud + ' on ' + engine);
    }
  }
});

test('every Microsoft-only tool is one a Microsoft tenant profile is actually given', (t) => {
  const { a, profile } = assistantFor(t, 'commercial');
  const tool = (name, description, inputSchema, handler) => ({ name, description, inputSchema, handler });
  const names = new Set(a._buildServer(profile, { tool, createSdkMcpServer: (c) => c }, 'approve', { left: 5 }, false, 'claude').tools.map((x) => x.name));
  for (const n of MICROSOFT_TOOLS) assert.ok(names.has(n), `${n} is in MICROSOFT_TOOLS but no tenant profile gets it`);
});

test('the gate refuses a Microsoft tool on an AWS profile in every mode, and lets the console tools through', async (t) => {
  const { a, profile } = assistantFor(t, 'aws');
  const handlers = { onApprovalRequest: (d) => setImmediate(() => a.resolveApproval(d.id, false)), onText() {}, onTool() {}, onStatus() {} };
  for (const mode of ['read', 'approve', 'auto']) {
    const gate = a._canUseTool(profile, handlers, mode, new Set(), false, 'claude');
    for (const name of ['graph_read', 'azure_write', 'ps_run', 'terraform_run', 'log_query', 'app_read', 'app_action']) {
      const r = await gate(C(name), {}, { toolUseID: 't1' });
      assert.equal(r.behavior, 'deny', `${name} in ${mode}`);
      assert.match(r.message, /AWS or Google Cloud/, `${name} in ${mode}`);
    }
    const ok = await gate(C('portal_list'), {}, { toolUseID: 't1' });
    assert.ok(!(ok.behavior === 'deny' && /AWS or Google Cloud/.test(ok.message || '')), 'portal_list in ' + mode);
  }
});

test('an AWS or Google Cloud profile\'s prompt names no tool it was not given', (t) => {
  // The shipped doctrine, as the running app sends it: most of its kept
  // sections are about Microsoft tenants and name azure_read.
  // The doctrine stays in the maintainer's private catalog, not this copy.
  const doctrinePath = path.join(__dirname, '..', '..', 'playbooks', 'DOCTRINE.md');
  if (!fs.existsSync(doctrinePath)) { t.skip('playbooks/DOCTRINE.md is not in the public copy'); return; }
  const doctrine = fs.readFileSync(doctrinePath, 'utf8');
  for (const cloud of ['aws', 'gcp']) {
    const { a, profile } = assistantFor(t, cloud);
    a.playbooks = { doctrine: () => doctrine };
    for (const engine of ['claude', 'codex', 'custom']) {
      const text = a._systemContext(profile, [], engine);
      assert.match(text, /Verify effective state/, cloud);
      assert.doesNotMatch(text, /Conditional Access safety|Cloud awareness|Reference sections/, cloud);
      for (const n of MICROSOFT_TOOLS) assert.doesNotMatch(text, new RegExp('\\b' + n + '\\b'), `${cloud} on ${engine} names ${n}`);
      assert.doesNotMatch(text, /Microsoft Graph and Azure Resource Manager/, cloud);
      assert.match(text, new RegExp(cloud + ' environment'), cloud);
    }
  }
});
