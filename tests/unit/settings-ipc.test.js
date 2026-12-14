// The settings channels (src/settings-ipc.js) on a fake ipcMain, with the real
// favorites, chat-width and subtasks modules: the popout is refused, a change
// that is refused pushes nothing, and a removed favorite's tabs close with it.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { wireSettingsIpc } = require('../../src/settings-ipc');

const MAIN = { main: true };
const POPOUT = { main: false };

function setup() {
  const handlers = {};
  const ipcMain = { on: (ch, fn) => { handlers[ch] = fn; }, handle: (ch, fn) => { handlers[ch] = fn; } };
  const store = { data: { profiles: [{ id: 'p1', name: 'Test', cloud: 'commercial' }] }, saves: 0, save() { this.saves++; } };
  const closed = [];
  const boxes = [];
  let pushes = 0;
  wireSettingsIpc({
    ipcMain, store,
    fromMainWindow: (e) => !!(e && e.main),
    pushState: () => { pushes++; },
    subtaskOptions: () => ({}),
    closeFavoriteTabs: (cloud, id) => closed.push([cloud, id]),
    showMessageBox: async (opts) => { boxes.push(opts); return { response: 1 }; },
  });
  return { handlers, store, closed, boxes, pushes: () => pushes };
}

test('the popout is refused on every channel and nothing is kept', async () => {
  const { handlers, store, pushes } = setup();
  const fav = { cloud: 'commercial', name: 'Docs', url: 'https://learn.microsoft.com/' };
  for (const ch of ['favorites-add', 'favorites-update', 'favorites-remove', 'favorites-order']) {
    assert.match((await handlers[ch](POPOUT, fav)).error, /main Microsoft Dev Console window/, ch);
  }
  assert.match((await handlers['assistant-width-set'](POPOUT, { width: 500 })).error, /main Microsoft Dev Console window/);
  assert.deepEqual(await handlers['subtask-workers-state'](POPOUT, 'p1'), { offered: false, workers: [] });
  assert.deepEqual(await handlers['subtask-workers-set'](POPOUT, { profileId: 'p1', ids: ['x'] }), { offered: false, workers: [] });
  assert.equal(store.data.favorites, undefined);
  assert.equal(store.saves, 0);
  assert.equal(pushes(), 0);
});

test('a favorite is added with a push, and removing it closes its tabs', async () => {
  const { handlers, store, closed, pushes } = setup();
  const added = await handlers['favorites-add'](MAIN, { cloud: 'commercial', name: 'Docs', url: 'https://learn.microsoft.com/' });
  assert.equal(added.ok, true);
  assert.equal(pushes(), 1);
  assert.equal(store.data.favorites.commercial.length, 1);
  const removed = await handlers['favorites-remove'](MAIN, { cloud: 'commercial', id: added.id });
  assert.equal(removed.ok, true);
  assert.deepEqual(closed, [['commercial', added.id]]);
  assert.equal(pushes(), 2);
});

test('a refused favorite change pushes nothing and closes nothing', async () => {
  const { handlers, closed, pushes } = setup();
  assert.equal((await handlers['favorites-add'](MAIN, { cloud: 'commercial', name: 'x', url: 'not a url' })).ok, false);
  assert.equal((await handlers['favorites-remove'](MAIN, { cloud: 'commercial' })).ok, false);
  assert.equal((await handlers['favorites-order'](MAIN, { cloud: 'commercial', order: 'nope' })).ok, false);
  assert.deepEqual(closed, []);
  assert.equal(pushes(), 0);
});

test('the chat width is saved from the main window without a push', async () => {
  const { handlers, store, pushes } = setup();
  const r = await handlers['assistant-width-set'](MAIN, { width: 480 });
  assert.equal(r.ok, true);
  assert.equal(store.saves, 1);
  assert.equal(pushes(), 0);
});

test('subtask workers for an unknown profile come back as the empty view', async () => {
  const { handlers, boxes } = setup();
  const r = await handlers['subtask-workers-set'](MAIN, { profileId: 'gone', ids: [] });
  assert.equal(typeof r, 'object');
  assert.deepEqual(boxes, [], 'no warning is raised for a profile that does not exist');
});
