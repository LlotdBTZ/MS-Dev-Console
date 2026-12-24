// The walking file tools do not follow links (the backlog, the wildcard link gap).
// A link in a workspace that points at another tenant's folder or the ticket
// repo is never named by the file fence when a walk starts above it, so the
// fence relies on the walk not following it. The Claude CLI's Glob and Grep
// were checked by hand against a junction (2026-12-22, docs/SIGNED-IN-CHECKLIST.md
// section 2); this pins the app's own tools for the Custom API engine, which
// are this repo's code (src/assistant.js _customWorkspaceTools).
//
// A junction on Windows, which needs no administrator rights; a symbolic link
// elsewhere (Node ignores the 'junction' type there).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Assistant } = require('../../src/assistant');

function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-links-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, 'ws');
  const target = path.join(root, 'other-tenant');
  fs.mkdirSync(path.join(target, 'tickets'), { recursive: true });
  fs.mkdirSync(ws);
  fs.writeFileSync(path.join(target, 'tickets', 'FD-1.md'), 'MARKER-LINKED-CONTENT');
  fs.writeFileSync(path.join(ws, 'own.md'), 'own file');
  fs.symlinkSync(target, path.join(ws, 'lnk'), 'junction');
  const profile = { id: 'p1', name: 'A', cloud: 'commercial', tenant: 'contoso', workspace: ws, contextDirs: [] };
  const store = { data: { profiles: [profile], mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  const a = new Assistant({ store, dataDir: path.join(root, 'data'), userDataDir: path.join(root, 'ud'), cloudName: (c) => c });
  const tools = {};
  for (const t2 of a._customWorkspaceTools(profile, (name, _d, _s, handler) => ({ name, handler }), 'approve')) tools[t2.name] = t2.handler;
  const text = (r) => (r && Array.isArray(r.content) ? r.content.map((c) => c.text || '').join('\n') : String(r));
  return { tools, text };
}

test('workspace_list does not list through a link, at any depth', async (t) => {
  const { tools, text } = setup(t);
  const out = text(await tools.workspace_list({ depth: 6 }));
  assert.match(out, /own\.md/);
  assert.doesNotMatch(out, /lnk|FD-1/);
});

test('workspace_search does not search through a link', async (t) => {
  const { tools, text } = setup(t);
  assert.doesNotMatch(text(await tools.workspace_search({ query: 'MARKER-LINKED-CONTENT' })), /MARKER|FD-1/);
  assert.match(text(await tools.workspace_search({ query: 'own file' })), /own\.md/);
});
