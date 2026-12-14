// The other copies' folders under Documents are closed to every profile's file
// tools (src/data-root.js otherDataRoots, src/assistant.js _crossTenantRoots).
// After 3.7.2 copies this copy's data out of Documents\Flightdeck, no profile
// points into that folder any more, so without these roots its ticket store
// and every tenant's old workspace fell out of the fence. Driven through the
// real gate, in Approve mode, where a plain Read is otherwise allowed.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Assistant } = require('../../src/assistant');
const { dataRootFor, otherDataRoots } = require('../../src/data-root');

function setup(t, { withRoots = true } = {}) {
  const docs = fs.mkdtempSync(path.join(os.tmpdir(), 'mdc-fence-'));
  t.after(() => fs.rmSync(docs, { recursive: true, force: true }));
  const put = (p, text = 'x') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
  const mine = dataRootFor(docs); // the installed copy's folder
  const old = path.join(docs, 'Flightdeck');
  const ws = path.join(mine, 'gcc-high-contoso-p1');
  const files = {
    own: put(path.join(ws, 'notes.md')),
    oldTicket: put(path.join(old, 'Tickets', 'tickets', 'FD-1.md'), 'another tenant'),
    oldWorkspace: put(path.join(old, 'commercial-fabrikam-p9', 'evidence.md')),
    devTicket: put(path.join(dataRootFor(docs, { dev: true }), 'Tickets', 'tickets', 'FD-2.md')),
    attached: put(path.join(old, 'shared-scripts', 'run.ps1')),
  };
  const profile = { id: 'p1', name: 'Contoso', cloud: 'gcchigh', tenant: 'contoso', workspace: ws, contextDirs: [path.join(old, 'shared-scripts')] };
  const store = { data: { profiles: [profile], activeCloud: 'gcchigh', mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  const a = new Assistant({ store, dataDir: path.join(docs, 'appdata', 'assistant'), userDataDir: path.join(docs, 'appdata'), cloudName: (c) => c, otherDataRoots: withRoots ? otherDataRoots(docs) : undefined });
  const handlers = { onApprovalRequest: (d) => setImmediate(() => a.resolveApproval(d.id, false)), onText() {}, onTool() {}, onStatus() {} };
  const gate = a._canUseTool(profile, handlers, 'approve', new Set(), false, 'claude');
  const read = async (file) => (await gate('Read', { file_path: file }, { toolUseID: 't' })).behavior;
  const grep = async (dir) => (await gate('Grep', { pattern: 'x', path: dir }, { toolUseID: 't' })).behavior;
  return { docs, old, files, read, grep };
}

test('the other copies are named: upstream Flightdeck and the other fork copy', () => {
  const roots = otherDataRoots('D').map((p) => path.basename(p));
  assert.deepEqual(roots, ['Flightdeck', 'Microsoft Dev Console (Dev)']);
  assert.deepEqual(otherDataRoots('D', { dev: true }).map((p) => path.basename(p)), ['Flightdeck', 'Microsoft Dev Console']);
});

test('the old ticket store, another tenant\'s old workspace and the other copy\'s tickets are refused', async (t) => {
  const { files, old, read, grep } = setup(t);
  assert.equal(await read(files.oldTicket), 'deny');
  assert.equal(await read(files.oldWorkspace), 'deny');
  assert.equal(await read(files.devTicket), 'deny');
  assert.equal(await grep(old), 'deny', 'walking the old folder is refused too');
  assert.equal(await grep(path.dirname(old)), 'deny', 'and so is walking Documents, which contains it');
});

test('the profile\'s own workspace and a folder it was given stay open', async (t) => {
  const { files, read } = setup(t);
  assert.equal(await read(files.own), 'allow');
  assert.equal(await read(files.attached), 'allow', 'an added context folder inside the old folder stays readable');
});

test('the data folder\'s own move folders, which can hold every tenant\'s tickets, are closed', async (t) => {
  const docs = fs.mkdtempSync(path.join(os.tmpdir(), 'mdc-fence-move-'));
  t.after(() => fs.rmSync(docs, { recursive: true, force: true }));
  const { moveFolders } = require('../../src/data-root');
  const mine = dataRootFor(docs);
  const put = (p) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'x'); return p; };
  const moving = put(path.join(mine, '.moving', 'Tickets', 'tickets', 'FD-1.md'));
  const aside = put(path.join(mine, '.set-aside', 'Tickets-20261116-193000', 'tickets', 'FD-2.md'));
  const own = put(path.join(mine, 'gcc-high-contoso-p1', 'notes.md'));
  const profile = { id: 'p1', name: 'Contoso', cloud: 'gcchigh', tenant: 'contoso', workspace: path.dirname(own) };
  const store = { data: { profiles: [profile], activeCloud: 'gcchigh', mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  const a = new Assistant({ store, dataDir: path.join(docs, 'appdata', 'assistant'), userDataDir: path.join(docs, 'appdata'), cloudName: (c) => c, otherDataRoots: [...otherDataRoots(docs), ...moveFolders(mine)] });
  const gate = a._canUseTool(profile, { onApprovalRequest: (d) => setImmediate(() => a.resolveApproval(d.id, false)), onText() {}, onTool() {}, onStatus() {} }, 'approve', new Set(), false, 'claude');
  const read = async (f) => (await gate('Read', { file_path: f }, { toolUseID: 't' })).behavior;
  assert.equal(await read(moving), 'deny');
  assert.equal(await read(aside), 'deny');
  assert.equal(await read(own), 'allow');
});

test('without the roots, the old ticket store was readable (the gap this closes)', async (t) => {
  const { files, read } = setup(t, { withRoots: false });
  assert.equal(await read(files.oldTicket), 'allow');
});
