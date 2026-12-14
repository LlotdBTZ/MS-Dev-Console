// The account folder and rename rules (src/account-dirs.js), and the store's
// 3.7.0 migration of the Claude default account (src/store.js). Since 3.7.0
// Claude's default account is a folder under app data like any other, never
// the operator's own ~/.claude, and any account can be renamed.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { accountDir, renameAccount, ACCOUNT_NAME_MAX } = require('../../src/account-dirs');
const { Store } = require('../../src/store');

const ROOT = path.resolve(os.tmpdir(), 'flightdeck-root');

test('both engines give the default account a folder under the root', () => {
  for (const kind of ['claude', 'codex']) {
    const dir = accountDir(ROOT, kind, 'default', []);
    assert.ok(dir, kind + ' default names a folder');
    assert.ok(dir.startsWith(ROOT + path.sep), kind + ' default stays under the root');
    assert.ok(!dir.startsWith(path.join(os.homedir(), '.claude')), 'never ~/.claude');
  }
});

test('a non-default id names a folder only when it is listed', () => {
  const accounts = [{ id: 'default', name: 'Default' }, { id: 'acct1', name: 'Work' }];
  assert.ok(accountDir(ROOT, 'claude', 'acct1', accounts));
  assert.equal(accountDir(ROOT, 'claude', 'acct2', accounts), null);
  assert.equal(accountDir(ROOT, 'claude', '../x', accounts), null);
});

test('renameAccount tidies the name and refuses blank, duplicate and unknown', () => {
  const accounts = [{ id: 'default', name: 'Default' }, { id: 'acct1', name: 'Work' }];
  assert.deepEqual(renameAccount(accounts, 'default', '  Contoso\t\nadmin  '), { ok: true, name: 'Contoso admin' });
  assert.equal(accounts[0].name, 'Contoso admin');
  assert.match(renameAccount(accounts, 'default', '   ').error, /Give the account a name/);
  assert.match(renameAccount(accounts, 'default', ' work ').error, /already called "Work"/);
  assert.match(renameAccount(accounts, 'missing', 'X').error, /not set up/);
  assert.match(renameAccount(null, 'default', 'X').error, /not set up/);
  assert.equal(accounts[0].name, 'Contoso admin', 'a refusal changes nothing');
  // Renaming an account to its own name in another case is not a clash.
  assert.equal(renameAccount(accounts, 'acct1', 'WORK').name, 'WORK');
  const long = renameAccount(accounts, 'acct1', 'x'.repeat(ACCOUNT_NAME_MAX + 20));
  assert.equal(long.name.length, ACCOUNT_NAME_MAX);
});

function storeWith(t, data) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (data) fs.writeFileSync(path.join(dir, 'flightdeck-store.json'), JSON.stringify(data));
  return new Store(dir);
}

test('the store renames the old default label once and keeps a name the operator chose', (t) => {
  assert.deepEqual(storeWith(t).data.claudeAccounts, [{ id: 'default', name: 'Default' }]);
  const old = storeWith(t, { claudeAccounts: [{ id: 'default', name: 'Default (this PC)' }, { id: 'a1', name: 'Work' }] });
  assert.deepEqual(old.data.claudeAccounts.map((a) => a.name), ['Default', 'Work']);
  const named = storeWith(t, { claudeAccounts: [{ id: 'default', name: 'Personal' }] });
  assert.equal(named.data.claudeAccounts[0].name, 'Personal');
  // A list that lost its default gets it back, first, since profiles fall back to it.
  const missing = storeWith(t, { claudeAccounts: [{ id: 'a1', name: 'Work' }] });
  assert.deepEqual(missing.data.claudeAccounts.map((a) => a.id), ['default', 'a1']);
});
