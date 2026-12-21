// current_page: text first, a screenshot only when asked for or when the page
// has too little readable text to describe it. Every call used to attach one
// (502 of 503 calls in the 2026-12-15 usage review).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Assistant } = require('../../src/assistant');

const RICH = 'Conditional Access | Policies. ' + 'Require MFA for admins - On. '.repeat(20);

function currentPageTool(t, page) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-current-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profile = { id: 'p-tenant', name: 'tenant', cloud: 'commercial', tenant: 'contoso', workspace: path.join(dir, 'ws') };
  fs.mkdirSync(profile.workspace, { recursive: true });
  const store = { data: { profiles: [profile], activeCloud: 'commercial', mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  const a = new Assistant({ store, dataDir: dir, userDataDir: dir, cloudName: (c) => c });
  const shots = [];
  // Like main.js activePage: the picture (and its file) only when shot is set.
  a.portalOps = { ...(a.portalOps || {}), current: async (_id, { shot } = {}) => {
    shots.push(!!shot);
    if (!page) return null;
    const { jpegBase64, path: file, captureError, ...rest } = page;
    return shot ? { ...rest, jpegBase64, path: file, captureError } : rest;
  } };
  const tool = (name, description, inputSchema, handler) => ({ name, description, inputSchema, handler });
  const tools = a._buildServer(profile, { tool, createSdkMcpServer: (cfg) => cfg }, 'approve', { left: 5 }, false, 'claude').tools;
  const cp = tools.find((x) => x.name === 'current_page');
  cp.shots = shots;
  return cp;
}

const page = (text, shot = 'AAAA', extra = {}) => ({ url: 'https://entra.microsoft.com/#view/x', title: 'Policies', text, jpegBase64: shot, path: shot ? 'C:\\ws\\screenshots\\current-1.jpg' : undefined, ...extra });
const images = (out) => out.content.filter((b) => b.type === 'image').length;
const textOf = (out) => out.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');

test('by default a page with readable text comes back as text, with no screenshot', async (t) => {
  const cp = currentPageTool(t, page(RICH));
  const out = await cp.handler({});
  assert.equal(images(out), 0);
  assert.deepEqual(cp.shots, [false], 'no capture, and so no screenshot file, when none is attached');
  assert.match(textOf(out), /^No screenshot attached; call current_page with screenshot: true/);
  assert.match(textOf(out), /Require MFA for admins/);
});

test('screenshot: true attaches the image as well as the text', async (t) => {
  const cp = currentPageTool(t, page(RICH));
  const out = await cp.handler({ screenshot: true });
  assert.equal(images(out), 1);
  assert.match(textOf(out), /^A screenshot is attached\. It is saved as C:\\ws\\screenshots\\current-1\.jpg\./);
  assert.match(textOf(out), /Require MFA for admins/);
});

test('a page with almost no readable text gets its screenshot without being asked', async (t) => {
  for (const text of ['', '   ', 'Connecting...']) {
    const cp = currentPageTool(t, page(text));
    const out = await cp.handler({});
    assert.equal(images(out), 1, JSON.stringify(text));
    assert.match(textOf(out), /attached because the page has little readable text/);
  }
});

test('a capture that failed is said plainly, and no portal open is still reported', async (t) => {
  const cp = currentPageTool(t, page(RICH, null, { captureError: 'The window is minimised' }));
  const out = await cp.handler({ screenshot: true });
  assert.equal(images(out), 0);
  assert.match(textOf(out), /^No screenshot could be taken \(The window is minimised\)\./);
  const none = currentPageTool(t, null);
  assert.match(textOf(await none.handler({})), /No portal is open right now/);
});

test('the schema offers the screenshot switch, and the description says when to use it', async (t) => {
  const cp = currentPageTool(t, page(RICH));
  assert.ok(cp.inputSchema && cp.inputSchema.screenshot, 'screenshot argument');
  assert.match(cp.description, /Pass screenshot: true when how the page LOOKS matters/);
  assert.doesNotMatch(cp.description, /Returns a screenshot plus/);
});

test('the page text comes from every frame, the blade before the portal menus are allowed to crowd it out', () => {
  const { combineFrameTexts } = require('../../src/capture');
  const menus = 'Home  Dashboard  All services  '.repeat(200);
  const blade = 'Device: vm-contoso-01  Compliance: Not compliant  Last check-in: 2 days ago';
  const text = combineFrameTexts(menus, [blade, blade, '', '  ']);
  assert.match(text, /portal page text truncated/);
  assert.equal(text.split(blade).length - 1, 1, 'a frame repeated in the tree adds its text once');
  assert.ok(text.length <= 6000 + 20);
  assert.equal(combineFrameTexts('Only the page', []), 'Only the page');
  assert.equal(combineFrameTexts('Has the blade: ' + blade, [blade]), 'Has the blade: ' + blade, 'text the top document already shows is not repeated');
  assert.equal(combineFrameTexts(undefined, null), '');
});

test('on a connection without images, current_page neither offers nor claims a screenshot', () => {
  const { currentPageWithoutImages } = require('../../src/assistant');
  assert.match(currentPageWithoutImages('No screenshot attached; call current_page with screenshot: true if how the page looks matters. The page...'),
    /^No screenshot attached: this connection cannot carry screenshots\. The page/);
  assert.match(currentPageWithoutImages('A screenshot is attached because the page has little readable text. It is saved as C:\\ws\\s\\c-1.jpg. The page...'),
    /^A screenshot was taken but cannot be shown on this connection\. It is saved as C:\\ws\\s\\c-1\.jpg\. The page/);
  assert.equal(currentPageWithoutImages('Unrelated text.'), 'Unrelated text.');
});
