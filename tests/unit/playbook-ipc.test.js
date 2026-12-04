// The Playbook Center's channels (src/playbook-ipc.js) on a fake ipcMain: the
// reads answer any window, the four library writes answer the main window
// only, and the library is refreshed only after a write that worked.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { wirePlaybookIpc } = require('../../src/playbook-ipc');

const MAIN = { main: true };
const POPOUT = { main: false };
const WRITES = ['playbook-take-shipped', 'playbook-keep-mine', 'playbook-merge-dismiss', 'playbook-merge-revert'];

function setup({ ready = true, ok = true } = {}) {
  const handlers = {};
  const ipcMain = { on: (ch, fn) => { handlers[ch] = fn; }, handle: (ch, fn) => { handlers[ch] = fn; } };
  const calls = [];
  const rec = (name, ret) => (...a) => { calls.push([name, ...a]); return ret; };
  const repo = {
    read: rec('read', { id: 'pb' }), readCollection: rec('readCollection', { id: 'col' }),
    heldBack: rec('heldBack', { held: [{ rel: 'a.md' }], merged: [] }), heldBackDiff: rec('heldBackDiff', 'diff'), mergedDiff: rec('mergedDiff', 'merged'),
    takeShipped: rec('takeShipped', { ok }), keepMine: rec('keepMine', { ok }),
    dismissMerge: rec('dismissMerge', { ok }), revertMerge: rec('revertMerge', { ok }),
  };
  let changed = 0;
  let opened = 0;
  wirePlaybookIpc({
    ipcMain,
    fromMainWindow: (e) => !!(e && e.main),
    playbooks: () => (ready ? repo : null),
    openPlaybookCenter: () => { opened++; },
    onLibraryChanged: () => { changed++; },
  });
  return { handlers, calls, changed: () => changed, opened: () => opened };
}

test('the reads answer any window, with the id as a string', async () => {
  const { handlers, calls } = setup();
  assert.deepEqual(await handlers['playbook-read'](POPOUT, 7), { id: 'pb' });
  assert.deepEqual(await handlers['collection-read'](POPOUT, null), { id: 'col' });
  assert.deepEqual(await handlers['playbooks-held-back'](POPOUT), { held: [{ rel: 'a.md' }], merged: [] });
  assert.equal(await handlers['playbook-held-diff'](POPOUT, 'a.md'), 'diff');
  assert.equal(await handlers['playbook-merged-diff'](POPOUT, 'a.md'), 'merged');
  assert.deepEqual(calls.slice(0, 2), [['read', '7'], ['readCollection', '']]);
});

test('the library writes and the Center refuse the popout', async () => {
  const { handlers, calls, changed, opened } = setup();
  for (const ch of WRITES) assert.match((await handlers[ch](POPOUT, 'a.md')).error, /main Microsoft Dev Console window/, ch);
  handlers['open-playbook-center'](POPOUT);
  assert.deepEqual(calls, []);
  assert.equal(changed(), 0);
  assert.equal(opened(), 0);
});

test('taking the shipped copy or reverting a merge refreshes the library; keep mine and dismiss do not', async () => {
  const { handlers, changed } = setup();
  for (const ch of WRITES) assert.deepEqual(await handlers[ch](MAIN, 'a.md'), { ok: true }, ch);
  assert.equal(changed(), 2);
});

test('a write that fails leaves the library alone', async () => {
  const { handlers, changed } = setup({ ok: false });
  await handlers['playbook-take-shipped'](MAIN, 'a.md');
  await handlers['playbook-merge-revert'](MAIN, 'a.md');
  assert.equal(changed(), 0);
});

test('before the repo is ready, reads are empty and writes say so', async () => {
  const { handlers } = setup({ ready: false });
  assert.equal(await handlers['playbook-read'](MAIN, 'x'), null);
  assert.deepEqual(await handlers['playbooks-held-back'](MAIN), []);
  for (const ch of WRITES) assert.deepEqual(await handlers[ch](MAIN, 'a.md'), { ok: false, error: 'Playbooks unavailable.' }, ch);
});
