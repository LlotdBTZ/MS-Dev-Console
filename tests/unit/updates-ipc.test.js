// The update and patch-notes channels (src/updates-ipc.js) on a fake ipcMain:
// a restart only happens for a downloaded build and only after the processes
// holding files are stopped, the remote history is quiet when offline, and
// the What's new card is only marked seen from the main window.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { wireUpdatesIpc } = require('../../src/updates-ipc');

const MAIN = { main: true };
const POPOUT = { main: false };

function setup({ state = null, feed = async () => [] } = {}) {
  const handlers = {};
  const ipcMain = { on: (ch, fn) => { handlers[ch] = fn; }, handle: (ch, fn) => { handlers[ch] = fn; } };
  const order = [];
  wireUpdatesIpc({
    ipcMain,
    fromMainWindow: (e) => !!(e && e.main),
    updateState: () => state,
    pushState: () => order.push('push'),
    runUpdateCheck: (opts) => order.push(['check', opts]),
    beforeInstall: () => order.push('beforeInstall'),
    quitAndInstall: () => order.push('quitAndInstall'),
    appVersion: '3.6.1',
    patchNotesLoad: () => [{ version: '3.6.1', date: '2026-11-01' }],
    patchFeedEntries: feed,
    patchNotesSeen: () => order.push('seen'),
  });
  return { handlers, order };
}

function fakeState(s) {
  return { state: s, installed: 0, acked: 0, installing() { this.installed++; }, acknowledgePrompt() { this.acked++; } };
}

test('a manual check is passed through as manual', () => {
  const { handlers, order } = setup();
  handlers['update-check'](POPOUT);
  assert.deepEqual(order, [['check', { manual: true }]]);
});

test('restart does nothing unless a build is downloaded', () => {
  for (const state of [null, fakeState('available'), fakeState('downloading')]) {
    const { handlers, order } = setup({ state });
    handlers['update-restart'](MAIN);
    assert.deepEqual(order, []);
  }
});

test('restart of a ready build stops what holds files, then installs on the next tick', async () => {
  const state = fakeState('ready');
  const { handlers, order } = setup({ state });
  handlers['update-restart'](POPOUT); // the popout shows the notice too
  assert.equal(state.installed, 1);
  assert.deepEqual(order, ['push', 'beforeInstall']);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ['push', 'beforeInstall', 'quitAndInstall']);
});

test('dismissing the notice acknowledges it and pushes', () => {
  const state = fakeState('ready');
  const { handlers, order } = setup({ state });
  handlers['update-dismiss'](POPOUT);
  assert.equal(state.acked, 1);
  assert.deepEqual(order, ['push']);
  const none = setup();
  none.handlers['update-dismiss'](MAIN);
  assert.deepEqual(none.order, []);
});

test('the bundled history comes with the running version', async () => {
  const { handlers } = setup();
  assert.deepEqual(await handlers['patch-notes'](POPOUT), { current: '3.6.1', entries: [{ version: '3.6.1', date: '2026-11-01' }] });
});

test('the remote history is empty when offline or failing, merged when there is something new', async () => {
  assert.deepEqual(await setup().handlers['patch-notes-remote'](MAIN), { entries: [] });
  assert.deepEqual(await setup({ feed: async () => { throw new Error('offline'); } }).handlers['patch-notes-remote'](MAIN), { entries: [] });
  const merged = await setup({ feed: async () => [{ version: '3.7.0', date: '2026-11-10' }] }).handlers['patch-notes-remote'](MAIN);
  assert.deepEqual(merged.entries.map((e) => e.version), ['3.7.0', '3.6.1']);
});

test('only the main window marks the card seen', () => {
  const { handlers, order } = setup();
  handlers['patch-notes-seen'](POPOUT);
  assert.deepEqual(order, []);
  handlers['patch-notes-seen'](MAIN);
  assert.deepEqual(order, ['seen', 'push']);
});
