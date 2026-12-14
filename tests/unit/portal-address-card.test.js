// The portal address card (Assistant._canUseTool, the PORTAL_NAVIGATE part of
// (2b)). portal_navigate and a portal_screenshot given a url load a
// model-written address in the tenant's signed-in view, so off this cloud's
// catalog portals they are held to web_fetch's rule: a card once the
// conversation has read outside text, or when the address has a query string.
// On a catalog portal's own host only both together raise it.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Assistant } = require('../../src/assistant');
const { isCatalogPortalHost } = require('../../src/portals');

const C = (n) => 'mcp__cockpit__' + n;

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-portalcard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const profile = { id: 'pt', name: 'Tenant', cloud: 'commercial', tenant: 'contoso', workspace: ws };
  const store = { data: { profiles: [profile], activeCloud: 'commercial', mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  const a = new Assistant({ store, dataDir: dir, userDataDir: dir, cloudName: (c) => c });
  return { a, profile };
}

// Runs one call through the gate and names the outcome. Every card is
// declined, so nothing runs.
async function outcome(a, profile, mode, toolName, input) {
  let card = null;
  const handlers = { onApprovalRequest: (d) => { card = d; setImmediate(() => a.resolveApproval(d.id, false)); }, onText() {}, onTool() {}, onStatus() {} };
  const gate = a._canUseTool(profile, handlers, mode, new Set(), false, 'claude');
  const result = await gate(toolName, input, { toolUseID: 't1' });
  if (card) {
    assert.equal(result.behavior, 'deny', 'a declined card does not run');
    return { got: 'card', card };
  }
  return { got: result.behavior === 'allow' ? 'allow' : 'deny', message: result.message };
}

test('catalog portal hosts are exact https hosts of this cloud only', () => {
  assert.equal(isCatalogPortalHost('commercial', 'https://portal.azure.com/#view/x'), true);
  assert.equal(isCatalogPortalHost('commercial', 'https://security.microsoft.com/alerts?tid=1'), true);
  assert.equal(isCatalogPortalHost('commercial', 'https://contoso.sharepoint.com/sites/a'), false);
  assert.equal(isCatalogPortalHost('commercial', 'https://x.portal.azure.com/'), false);
  assert.equal(isCatalogPortalHost('commercial', 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize'), false);
  assert.equal(isCatalogPortalHost('commercial', 'http://portal.azure.com/'), false);
  assert.equal(isCatalogPortalHost('commercial', 'https://portal.azure.us/'), false);
  assert.equal(isCatalogPortalHost('gcchigh', 'https://portal.azure.us/'), true);
  assert.equal(isCatalogPortalHost('commercial', 'not a url'), false);
});

test('a fresh conversation: only a query string off the catalog portals raises the card', async (t) => {
  const { a, profile } = setup(t);
  const CASES = [
    [C('portal_navigate'), { url: 'https://portal.azure.com/#view/Microsoft_AAD_IAM' }, 'allow'],
    [C('portal_navigate'), { url: 'https://security.microsoft.com/alerts?tid=1' }, 'allow'],
    [C('portal_navigate'), { url: 'https://contoso.sharepoint.com/sites/a' }, 'allow'],
    [C('portal_navigate'), { url: 'https://contoso.sharepoint.com/sites/a?d=secret' }, 'card'],
    [C('portal_screenshot'), { portalId: 'azure-portal', url: 'https://contoso.sharepoint.com/?d=secret' }, 'card'],
    [C('portal_screenshot'), { portalId: 'azure-portal' }, 'allow'],
  ];
  for (const [tool, input, want] of CASES) {
    const r = await outcome(a, profile, 'approve', tool, input);
    assert.equal(r.got, want, tool + ' ' + input.url);
    if (r.card) {
      assert.equal(r.card.kind, 'confirm');
      assert.match(r.card.details, /^GET https:\/\/contoso\.sharepoint\.com\//);
      assert.match(r.card.details, /query string/);
    }
  }
});

test('after reading outside text: any address off the catalog portals, and a query on one, raise the card', async (t) => {
  const { a, profile } = setup(t);
  // current_page returns text a page wrote, so it marks the conversation.
  assert.equal((await outcome(a, profile, 'approve', C('current_page'), {})).got, 'allow');
  const CASES = [
    [C('portal_navigate'), { url: 'https://portal.azure.com/#view/Microsoft_AAD_IAM' }, 'allow'],
    [C('portal_navigate'), { url: 'https://security.microsoft.com/alerts?tid=1' }, 'card'],
    [C('portal_navigate'), { url: 'https://contoso.sharepoint.com/sites/a' }, 'card'],
    [C('portal_screenshot'), { portalId: 'azure-portal', url: 'https://contoso.sharepoint.com/sites/a' }, 'card'],
    [C('portal_screenshot'), { portalId: 'azure-portal', url: 'https://entra.microsoft.com/#view/x' }, 'allow'],
  ];
  for (const [tool, input, want] of CASES) {
    const r = await outcome(a, profile, 'approve', tool, input);
    assert.equal(r.got, want, tool + ' ' + input.url);
    if (r.card) assert.match(r.card.details, /already read text written outside/);
  }
});

test('Read-only mode shows the card rather than refusing; Auto-run asks nothing', async (t) => {
  const { a, profile } = setup(t);
  const url = 'https://contoso.sharepoint.com/sites/a?d=secret';
  assert.equal((await outcome(a, profile, 'read', C('portal_navigate'), { url })).got, 'card');
  assert.equal((await outcome(a, profile, 'auto', C('portal_navigate'), { url })).got, 'allow');
});
