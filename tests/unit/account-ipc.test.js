// The engine account channels (src/account-ipc.js) on a fake ipcMain, with the
// real silos module over an in-memory store: every one of the handlers
// runs, so a dependency the move left behind in main.js would fail here.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const silos = require('../../src/silos');
const { wireAccountIpc } = require('../../src/account-ipc');
const accountDirs = require('../../src/account-dirs');

function setup(t, { canRename = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-accounts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let next = 0;
  const store = {
    data: { profiles: [{ id: 'p1', name: 'Test', cloud: 'commercial' }], claudeAccounts: [{ id: 'default', name: 'Default' }] },
    save() {},
    newId() { next += 1; return 'acct' + next; },
  };
  const handlers = {};
  const ipcMain = { on: (ch, fn) => { handlers[ch] = fn; }, handle: (ch, fn) => { handlers[ch] = fn; } };
  const signedIn = [];
  let pushes = 0;
  // The real rule (src/account-dirs.js), so the default has a folder of its
  // own under the test root just as it has under app data.
  const accountDir = (id) => accountDirs.accountDir(dir, 'claude', id, store.data.claudeAccounts);
  const state = (profile) => ({
    active: profile ? silos.accountOf(store, profile, 'claude') : 'default',
    accounts: store.data.claudeAccounts.map((a) => ({ id: a.id, name: a.name })),
  });
  wireAccountIpc({
    ipcMain, store, silos, pushState: () => { pushes++; },
    kind: 'claude', listKey: 'claudeAccounts', siloKey: 'claudeAccount', state, signIn: (id) => signedIn.push(id),
    accountDir, credentialsFile: '.credentials.json', newName: 'Account', canRename,
  });
  return { store, handlers, signedIn, accountDir, pushes: () => pushes };
}

test('the channels are registered for the engine, rename only where the engine allows it', (t) => {
  const { handlers } = setup(t);
  assert.deepEqual(Object.keys(handlers).sort(), ['claude-add', 'claude-remove', 'claude-rename', 'claude-select', 'claude-signin', 'claude-signout', 'claude-state']);
  const { handlers: noRename } = setup(t, { canRename: false });
  assert.equal(noRename['claude-rename'], undefined);
});

test('add creates an account and selects it for the named profile; remove moves the profile back', async (t) => {
  const { store, handlers, accountDir } = setup(t);
  const added = await handlers['claude-add'](null, { name: '  Work  ', profileId: 'p1' });
  assert.equal(added.active, 'acct1');
  assert.deepEqual(store.data.claudeAccounts.map((a) => a.name), ['Default', 'Work']);
  const folder = accountDir('acct1');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, '.credentials.json'), '{}');
  const removed = await handlers['claude-remove'](null, { id: 'acct1', profileId: 'p1' });
  assert.equal(removed.active, 'default');
  assert.match(removed.moved, /Claude account/);
  assert.equal(store.data.claudeAccounts.length, 1);
  assert.equal(fs.existsSync(folder), false, 'the account folder is removed with it');
});

test('select moves a profile to an existing account and ignores an unknown one', async (t) => {
  const { store, handlers } = setup(t);
  await handlers['claude-add'](null, { name: 'Work', profileId: 'p1' });
  handlers['claude-select'](null, { id: 'default', profileId: 'p1' });
  assert.equal(silos.accountOf(store, store.data.profiles[0], 'claude'), 'default');
  handlers['claude-select'](null, { id: 'no-such-account', profileId: 'p1' });
  assert.equal(silos.accountOf(store, store.data.profiles[0], 'claude'), 'default');
});

test('a profile that does not exist is refused and nothing is created', async (t) => {
  const { store, handlers } = setup(t);
  const r = await handlers['claude-add'](null, { name: 'X', profileId: 'gone' });
  assert.match(r.error, /no longer exists/);
  assert.equal(r.active, null);
  assert.equal(store.data.claudeAccounts.length, 1);
  assert.match((await handlers['claude-remove'](null, { id: 'acct9', profileId: 'gone' })).error, /no longer exists/);
});

test('sign-in is passed through, and sign-out removes the sign-in file', async (t) => {
  const { handlers, signedIn, accountDir } = setup(t);
  await handlers['claude-add'](null, { name: 'Work', profileId: 'p1' });
  handlers['claude-signin'](null, 'acct1');
  assert.deepEqual(signedIn, ['acct1']);
  fs.mkdirSync(accountDir('acct1'), { recursive: true });
  const cred = path.join(accountDir('acct1'), '.credentials.json');
  fs.writeFileSync(cred, '{}');
  await handlers['claude-signout'](null, 'acct1');
  assert.equal(fs.existsSync(cred), false);
});

test('the default account signs out like any other, since its folder is under app data', async (t) => {
  const { handlers, accountDir, pushes } = setup(t);
  const folder = accountDir('default');
  assert.ok(folder, 'the default names a folder');
  fs.mkdirSync(folder, { recursive: true });
  const cred = path.join(folder, '.credentials.json');
  fs.writeFileSync(cred, '{}');
  const before = pushes();
  await handlers['claude-signout'](null, 'default');
  assert.equal(fs.existsSync(cred), false);
  assert.equal(pushes(), before + 1);
});

test('rename changes the label in place, and a refusal leaves the list as it was', async (t) => {
  const { store, handlers } = setup(t);
  await handlers['claude-add'](null, { name: 'Work', profileId: 'p1' });
  const ok = await handlers['claude-rename'](null, { id: 'default', name: '  Personal  ', profileId: 'p1' });
  assert.equal(ok.error, undefined);
  assert.equal(ok.active, 'acct1', 'the named profile keeps its account');
  assert.deepEqual(store.data.claudeAccounts.map((a) => a.name), ['Personal', 'Work']);
  const taken = await handlers['claude-rename'](null, { id: 'default', name: 'WORK', profileId: 'p1' });
  assert.match(taken.error, /already called "Work"/);
  assert.match((await handlers['claude-rename'](null, { id: 'nope', name: 'X', profileId: 'p1' })).error, /not set up/);
  assert.match((await handlers['claude-rename'](null, null)).error, /not set up/);
  assert.deepEqual(store.data.claudeAccounts.map((a) => a.name), ['Personal', 'Work']);
});
