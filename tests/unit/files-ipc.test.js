// The file explorer's channels (src/files-ipc.js), registered on a fake
// ipcMain: only the main window is answered, and only paths inside the active
// profile's roots are listed, read, revealed or opened.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { wireFilesIpc, profileRoots, underRoots, VIEWER_MAX } = require('../../src/files-ipc');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ws = path.join(dir, 'workspace');
  fs.mkdirSync(path.join(ws, 'sub'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.git'));
  fs.writeFileSync(path.join(ws, 'notes.md'), 'hello');
  fs.writeFileSync(path.join(ws, 'run.cmd'), 'echo hi');
  fs.writeFileSync(path.join(ws, 'blob.bin'), Buffer.from([1, 0, 2]));
  fs.writeFileSync(path.join(dir, 'outside.txt'), 'secret');
  const handlers = {};
  const ipcMain = { on: (ch, fn) => { handlers[ch] = fn; }, handle: (ch, fn) => { handlers[ch] = fn; } };
  const shellCalls = [];
  const shell = { showItemInFolder: (p) => shellCalls.push(['show', p]), openPath: async (p) => { shellCalls.push(['open', p]); return ''; } };
  const filesPanel = { open: false, width: 320 };
  let changed = 0;
  wireFilesIpc({
    ipcMain, shell, filesPanel,
    fromMainWindow: (e) => !!(e && e.main),
    activeProfile: () => ({ id: 'p1', workspace: ws, contextDirs: [] }),
    onPanelChange: () => { changed++; },
  });
  return { dir, ws, handlers, shellCalls, filesPanel, changed: () => changed };
}
const MAIN = { main: true };
const POPOUT = { main: false };

test('the roots are the workspace and attached folders, and the path check stays inside them', () => {
  // Absolute paths in this OS's own form (C:\w on Windows, /w elsewhere).
  const W = path.resolve(path.sep, 'w');
  const S = path.sep;
  const roots = profileRoots({ workspace: W + S + 'ws', contextDirs: [W + S + 'repo'] });
  assert.deepEqual(roots.map((r) => r.kind), ['workspace', 'project']);
  assert.equal(underRoots(roots, W + S + 'ws' + S + 'a' + S + 'b.txt'), true);
  assert.equal(underRoots(roots, W + S + 'ws'), true);
  assert.equal(underRoots(roots, W + S + 'wsx' + S + 'a.txt'), false, 'a sibling folder whose name starts the same is outside');
  assert.equal(underRoots(roots, W + S + 'ws' + S + '..' + S + 'secret.txt'), false);
  assert.equal(underRoots(roots, ''), false);
  assert.equal(underRoots(roots, null), false);
});

test('the main window can list, read and open inside the workspace', async (t) => {
  const { ws, handlers, shellCalls } = setup(t);
  assert.equal((await handlers['fs-roots'](MAIN)).length, 1);
  const list = await handlers['fs-list'](MAIN, ws);
  assert.deepEqual(list.map((e) => e.name), ['sub', 'blob.bin', 'notes.md', 'run.cmd'], 'folders first, .git hidden');
  assert.equal((await handlers['fs-read'](MAIN, path.join(ws, 'notes.md'))).text, 'hello');
  assert.equal((await handlers['fs-read'](MAIN, path.join(ws, 'blob.bin'))).binary, true);
  assert.deepEqual(await handlers['fs-open'](MAIN, path.join(ws, 'notes.md')), { ok: true });
  assert.deepEqual(shellCalls.pop(), ['open', path.join(ws, 'notes.md')]);
});

test('a script is shown in Explorer, never opened', async (t) => {
  const { ws, handlers, shellCalls } = setup(t);
  const r = await handlers['fs-open'](MAIN, path.join(ws, 'run.cmd'));
  assert.match(r.error, /does not open script or program files/);
  assert.deepEqual(shellCalls, [['show', path.join(ws, 'run.cmd')]]);
});

test('anything outside the roots is refused', async (t) => {
  const { dir, handlers, shellCalls } = setup(t);
  const outside = path.join(dir, 'outside.txt');
  assert.deepEqual(await handlers['fs-list'](MAIN, dir), []);
  assert.deepEqual(await handlers['fs-read'](MAIN, outside), { error: 'Outside the project.' });
  assert.deepEqual(await handlers['fs-open'](MAIN, outside), { error: 'Outside the project.' });
  handlers['fs-reveal'](MAIN, outside);
  assert.deepEqual(shellCalls, []);
});

test('the popout is answered with nothing', async (t) => {
  const { ws, handlers, shellCalls, filesPanel, changed } = setup(t);
  assert.deepEqual(await handlers['fs-roots'](POPOUT), []);
  assert.deepEqual(await handlers['fs-list'](POPOUT, ws), []);
  assert.match((await handlers['fs-read'](POPOUT, path.join(ws, 'notes.md'))).error, /main Microsoft Dev Console window/);
  assert.match((await handlers['fs-open'](POPOUT, path.join(ws, 'notes.md'))).error, /main Microsoft Dev Console window/);
  handlers['fs-reveal'](POPOUT, path.join(ws, 'notes.md'));
  handlers['files-panel'](POPOUT, true);
  assert.deepEqual(shellCalls, []);
  assert.equal(filesPanel.open, false);
  assert.equal(changed(), 0);
});

test('the main window opens and closes the panel', (t) => {
  const { handlers, filesPanel, changed } = setup(t);
  handlers['files-panel'](MAIN, true);
  assert.equal(filesPanel.open, true);
  assert.equal(changed(), 1);
  assert.ok(VIEWER_MAX > 0);
});
