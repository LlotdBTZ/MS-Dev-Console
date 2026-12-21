// The profile channels (src/profile-ipc.js) on a fake ipcMain: every one
// refuses the popped-out assistant, and Edit profile / New profile keep their
// rules (tenant suffix dropped, accounting ids only when sent, a password that
// cannot be stored is reported, a changed password re-arms autofill).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const autofill = require('../../src/autofill');
const { wireProfileIpc } = require('../../src/profile-ipc');

const MAIN = { main: true };
const POPOUT = { main: false };

function setup({ vaultThrows = false } = {}) {
  const handlers = {};
  const ipcMain = { on: (ch, fn) => { handlers[ch] = fn; }, handle: (ch, fn) => { handlers[ch] = fn; } };
  const calls = [];
  const rec = (name, ret) => (...a) => { calls.push([name, ...a]); return ret; };
  let next = 0;
  const store = {
    data: {
      activeCloud: 'commercial',
      activeProfileByCloud: { commercial: 'p1' },
      profiles: [
        { id: 'p1', name: 'Test', cloud: 'commercial', tenant: 'contoso', username: '', autofill: true, accountingClientId: 42, workspace: 'W' },
        { id: 'pa', name: 'Contoso AWS', cloud: 'aws', tenant: '', username: '', autofill: true, workspace: 'WA', awsStartUrl: 'https://contoso.awsapps.com/start', awsSsoRegion: 'us-east-1' },
        { id: 'pg', name: 'Contoso GCP', cloud: 'gcp', tenant: '', username: '', autofill: true, workspace: 'WG', gcpProject: 'contoso-prod' },
      ],
    },
    saves: 0,
    save() { this.saves++; },
    newId() { next += 1; return 'new' + next; },
    activeProfile() { return this.data.profiles[0]; },
  };
  const vault = {
    clear: rec('vault.clear'),
    // Async like the real one (src/vault.js): it encrypts through safeStorage's
    // async API, and a PC that cannot encrypt rejects.
    setPassword: async (id, pw) => { if (vaultThrows) throw new Error('DPAPI unavailable'); calls.push(['vault.setPassword', id, pw]); return true; },
  };
  let pushes = 0;
  let view = null;
  wireProfileIpc({
    ipcMain, store, vault,
    fromMainWindow: (e) => !!(e && e.main),
    shell: { openPath: async (p) => { calls.push(['openPath', p]); return ''; } },
    pushState: () => { pushes++; },
    signInStatus: rec('signInStatus', { ok: true }),
    noticeSignIn: rec('noticeSignIn'),
    signOutConnection: rec('signOutConnection', { ok: true }),
    switchConnectionAccount: rec('switchConnectionAccount', { ok: true }),
    awsSignIn: rec('awsSignIn', { ok: true }),
    awsSignOut: rec('awsSignOut', { ok: true }),
    gcpSignIn: rec('gcpSignIn', { ok: true }),
    gcpSignOut: rec('gcpSignOut', { ok: true }),
    ensureProfileWorkspace: rec('ensureProfileWorkspace'),
    ensureProfileProject: rec('ensureProfileProject'),
    setAutofillNotice: rec('setAutofillNotice', true),
    restoreProfileTabs: rec('restoreProfileTabs'),
    showActiveView: rec('showActiveView'),
    activeViewRec: () => view,
    showMessageBox: rec('showMessageBox'),
  });
  return { handlers, calls, store, pushes: () => pushes, setView: (v) => { view = v; } };
}

const SAVE = { id: 'p1', name: 'Test', tenant: 'contoso', username: '' };

test('the popout is refused on every channel', async () => {
  const { handlers, calls, store, pushes, setView } = setup();
  let filled = 0;
  setView({ manualFill: () => { filled++; } });
  for (const ch of ['signin-status', 'signin-signout', 'signin-switch', 'aws-signin', 'aws-signout', 'gcp-signin', 'gcp-signout']) {
    assert.match((await handlers[ch](POPOUT, 'p1')).error, /main Microsoft Dev Console window/, ch);
  }
  assert.match((await handlers['profile-menu-set'](POPOUT, { order: [], hidden: [] })).error, /main Microsoft Dev Console window/);
  handlers['profile-save'](POPOUT, { ...SAVE, tenant: 'evil' });
  handlers['fill-signin'](POPOUT);
  handlers['open-workspace'](POPOUT);
  assert.deepEqual(calls, []);
  assert.equal(store.data.profiles[0].tenant, 'contoso');
  assert.equal(store.saves, 0);
  assert.equal(pushes(), 0);
  assert.equal(filled, 0);
});

test('the sign-in status read also notices the menu opening', async () => {
  const { handlers, calls } = setup();
  assert.deepEqual(await handlers['signin-status'](MAIN, 'p1'), { ok: true });
  await handlers['signin-signout'](MAIN, 'p1');
  await handlers['signin-switch'](MAIN, 'p1');
  assert.deepEqual(calls, [
    ['signInStatus', 'p1'],
    ['noticeSignIn', 'p1', 'the profile menu was opened'],
    ['signOutConnection', 'p1'],
    ['switchConnectionAccount', 'p1'],
  ]);
});

test('a refused menu arrangement pushes nothing', async () => {
  const { handlers, pushes } = setup();
  assert.equal((await handlers['profile-menu-set'](MAIN, { nope: 1 })).ok, false);
  assert.equal(pushes(), 0);
});

test('editing a profile trims, drops the tenant suffix and leaves unsent fields alone', () => {
  const { handlers, store, calls, pushes } = setup();
  handlers['profile-save'](MAIN, { id: 'p1', name: '  ', tenant: ' fabrikam.onmicrosoft.us ', username: ' admin@fabrikam.example ', autofill: true });
  const p = store.data.profiles[0];
  assert.equal(p.name, 'Profile');
  assert.equal(p.tenant, 'fabrikam');
  assert.equal(p.username, 'admin@fabrikam.example');
  assert.equal(p.accountingClientId, 42, 'not on screen, so not cleared');
  assert.equal(p.noSignInPrompts, undefined);
  assert.equal(store.saves, 1);
  assert.equal(pushes(), 1);
  assert.deepEqual(calls.map((c) => c[0]), ['ensureProfileWorkspace', 'ensureProfileProject', 'restoreProfileTabs', 'showActiveView']);
});

test('accounting ids are kept only as positive whole numbers', () => {
  const { handlers, store } = setup();
  handlers['profile-save'](MAIN, { ...SAVE, timekeeping: true, accountingClientId: '17', accountingEngagementId: '-3' });
  const p = store.data.profiles[0];
  assert.equal(p.timekeeping, true);
  assert.equal(p.accountingClientId, 17);
  assert.equal(p.accountingEngagementId, null);
});

test('a new profile is added to its cloud and made active', () => {
  const { handlers, store } = setup();
  handlers['profile-save'](MAIN, { name: 'Other', tenant: 'northwind.onmicrosoft.com', cloud: 'gcc', noSignInPrompts: true });
  const made = store.data.profiles.find((p) => p.id === 'new1');
  assert.deepEqual(made, { id: 'new1', name: 'Other', cloud: 'gcc', tenant: 'northwind', username: '', autofill: true, noSignInPrompts: true });
  assert.equal(store.data.activeProfileByCloud.gcc, 'new1');
  assert.equal(store.data.activeCloud, 'gcc');
});

test('a new password is stored and re-arms autofill; one that cannot be stored is reported', async (t) => {
  const forgot = [];
  const real = autofill.forget;
  t.after(() => { autofill.forget = real; });
  autofill.forget = (id) => forgot.push(id);

  const ok = setup();
  await ok.handlers['profile-save'](MAIN, { ...SAVE, password: 'pw' });
  assert.ok(ok.calls.some((c) => c[0] === 'vault.setPassword' && c[1] === 'p1'));
  assert.ok(ok.calls.some((c) => c[0] === 'setAutofillNotice' && c[1] === 'p1' && c[2] === null));
  assert.deepEqual(forgot, ['p1']);
  assert.equal(ok.pushes(), 2, 'one for the cleared notice, one for the save');

  const bad = setup({ vaultThrows: true });
  await bad.handlers['profile-save'](MAIN, { ...SAVE, password: 'pw' });
  const box = bad.calls.find((c) => c[0] === 'showMessageBox');
  assert.equal(box[1].message, 'Could not save the password');
  assert.match(box[1].detail, /DPAPI unavailable/);

  const cleared = setup();
  await cleared.handlers['profile-save'](MAIN, { ...SAVE, removePassword: true, password: 'ignored' });
  assert.ok(cleared.calls.some((c) => c[0] === 'vault.clear' && c[1] === 'p1'));
  assert.ok(!cleared.calls.some((c) => c[0] === 'vault.setPassword'));
});

test('fill and open workspace act on the view and profile on screen', () => {
  const { handlers, calls, setView } = setup();
  handlers['fill-signin'](MAIN); // no view: nothing to fill, nothing thrown
  let filled = 0;
  setView({ manualFill: () => { filled++; } });
  handlers['fill-signin'](MAIN);
  handlers['open-workspace'](MAIN);
  assert.equal(filled, 1);
  assert.deepEqual(calls, [['openPath', 'W']]);
});

test('a save with no argument is refused or ignored, never a throw in main', () => {
  const { handlers, store } = setup();
  assert.doesNotThrow(() => handlers['profile-save'](POPOUT));
  assert.doesNotThrow(() => handlers['profile-save'](POPOUT, null));
  assert.doesNotThrow(() => handlers['profile-save'](MAIN, null));
  // Nothing named, so nothing existing was changed.
  assert.equal(store.data.profiles[0].tenant, 'contoso');
});

test('an AWS profile keeps valid Identity Center settings, and a bad one keeps its earlier value', async () => {
  const { handlers, store, calls } = setup();
  const aws = () => store.data.profiles.find((p) => p.id === 'pa');
  await handlers['profile-save'](MAIN, { id: 'pa', name: 'Contoso AWS', tenant: '', username: '', awsStartUrl: ' https://fabrikam.awsapps.com/start/ ', awsSsoRegion: 'eu-west-1', awsAccountId: '123456789012', awsRoleName: 'ReadOnlyAccess' });
  assert.equal(aws().awsStartUrl, 'https://fabrikam.awsapps.com/start');
  assert.equal(aws().awsSsoRegion, 'eu-west-1');
  assert.equal(aws().awsAccountId, '123456789012');
  assert.equal(aws().awsRoleName, 'ReadOnlyAccess');
  assert.equal(calls.filter((c) => c[0] === 'showMessageBox').length, 0);
  await handlers['profile-save'](MAIN, { id: 'pa', name: 'Contoso AWS', tenant: '', username: '', awsStartUrl: 'https://evil.example/start', awsSsoRegion: 'us-gov-west-1', awsAccountId: '', awsRoleName: 'ReadOnlyAccess' });
  assert.equal(aws().awsStartUrl, 'https://fabrikam.awsapps.com/start', 'a bad start URL keeps the old one');
  assert.equal(aws().awsSsoRegion, 'eu-west-1', 'a bad region keeps the old one');
  assert.equal(aws().awsAccountId, undefined, 'an empty field clears');
  const warn = calls.find((c) => c[0] === 'showMessageBox');
  assert.match(warn[1].detail, /access portal start URL, region/);
  // A Microsoft profile never takes them.
  await handlers['profile-save'](MAIN, { id: 'p1', name: 'Test', tenant: 'contoso', username: '', awsStartUrl: 'https://contoso.awsapps.com/start' });
  assert.equal(store.data.profiles[0].awsStartUrl, undefined);
});

test('the AWS sign-in channels pass the profile id to main from the main window', async () => {
  const { handlers, calls } = setup();
  assert.deepEqual(await handlers['aws-signin'](MAIN, 'pa'), { ok: true });
  assert.deepEqual(await handlers['aws-signout'](MAIN, 'pa'), { ok: true });
  assert.deepEqual(calls.filter((c) => c[0].startsWith('aws')), [['awsSignIn', 'pa'], ['awsSignOut', 'pa']]);
});

test('a Google Cloud profile keeps a valid project ID, and a bad one keeps its earlier value', async () => {
  const { handlers, store, calls } = setup();
  const gcp = () => store.data.profiles.find((p) => p.id === 'pg');
  await handlers['profile-save'](MAIN, { id: 'pg', name: 'Contoso GCP', tenant: '', username: '', gcpProject: ' fabrikam-shared ' });
  assert.equal(gcp().gcpProject, 'fabrikam-shared');
  await handlers['profile-save'](MAIN, { id: 'pg', name: 'Contoso GCP', tenant: '', username: '', gcpProject: 'Bad_Project; rm' });
  assert.equal(gcp().gcpProject, 'fabrikam-shared');
  assert.match(calls.find((c) => c[0] === 'showMessageBox')[1].message, /project ID was not saved/);
  await handlers['profile-save'](MAIN, { id: 'p1', name: 'Test', tenant: 'contoso', username: '', gcpProject: 'contoso-prod' });
  assert.equal(store.data.profiles[0].gcpProject, undefined, 'a Microsoft profile never takes it');
  assert.deepEqual(await handlers['gcp-signin'](MAIN, 'pg'), { ok: true });
  assert.deepEqual(await handlers['gcp-signout'](MAIN, 'pg'), { ok: true });
  assert.deepEqual(calls.filter((c) => c[0].startsWith('gcp')), [['gcpSignIn', 'pg'], ['gcpSignOut', 'pg']]);
});
