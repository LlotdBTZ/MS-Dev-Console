// The rules npm run smoke:release decides by (scripts/smoke-release.js): which
// profiles may be the TEST tenant, when that choice stops standing, and when
// the installed packages are not the ones being released.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { candidates, choiceOf, choiceProblem, staleDeps, restorePatch, claudeReady, signInGaps } = require('../../scripts/smoke-release');

const profile = { id: 'p1', name: 'Lab', cloud: 'commercial', tenant: 'contoso.example', graphTenantId: 'tid-contoso', graphUpn: 'admin@contoso.example' };

test('only Microsoft tenant profiles can be the TEST tenant', () => {
  const store = { profiles: [profile, { id: 'd', kind: 'dashboard', cloud: 'commercial' }, { id: 'a', cloud: 'aws' }, { id: 'g', cloud: 'gcchigh' }] };
  assert.deepEqual(candidates(store).map((p) => p.id), ['p1', 'g']);
  assert.deepEqual(candidates(null), []);
});

test('the choice stands only while the profile is the same tenant and organization', () => {
  const choice = choiceOf(profile);
  assert.equal(choiceProblem(choice, profile), null);
  assert.equal(choiceProblem(choice, { ...profile, name: 'Renamed', graphUpn: 'other@contoso.example' }), null);
  assert.match(choiceProblem(null, profile), /no TEST tenant/);
  assert.match(choiceProblem(choice, undefined), /no longer exists/);
  assert.match(choiceProblem(choice, { ...profile, tenant: 'fabrikam.example' }), /different tenant/);
  assert.match(choiceProblem(choice, { ...profile, cloud: 'gcchigh' }), /different tenant/);
  assert.match(choiceProblem(choice, { ...profile, graphUpn: 'admin@fabrikam.example' }), /different organization/);
  // Nothing unconfirmed passes: no organization now, or none when it was picked.
  assert.match(choiceProblem(choice, { ...profile, graphUpn: '' }), /different organization/);
  assert.match(choiceProblem({ ...choice, domain: '' }, profile), /not known/);
  // The same account in another tenant is another tenant.
  assert.match(choiceProblem(choice, { ...profile, graphTenantId: 'tid-fabrikam' }), /different tenant/);
  assert.match(choiceProblem(choice, { ...profile, graphTenantId: undefined }), /different tenant/);
  assert.match(choiceProblem({ ...choice, tenantId: '' }, profile), /not known/);
});

test('the tenant id is read where a sign-in records it', () => {
  // signin.recordTenantId names the field; a rename there must not leave the
  // choice comparing one that is never set.
  const signin = require('../../src/signin');
  const guid = '11111111-2222-3333-4444-555555555555';
  const profiles = [{ id: 'p1', cloud: 'commercial', graphUpn: 'admin@contoso.example' }];
  signin.recordTenantId(profiles, profiles[0], guid);
  assert.equal(choiceOf(profiles[0]).tenantId, guid);
});

test('a package installed at another version than the pinned one is stale', () => {
  const pkg = { dependencies: { a: '1.0.0', b: '2.0.0' }, devDependencies: { electron: '45.0.0', eslint: '10.0.0' } };
  const have = { a: '1.0.0', b: '1.9.0', electron: '44.0.0' };
  assert.deepEqual(staleDeps(pkg, (n) => have[n]), ['b', 'electron']);
});

test('settings go back in a patch the app accepts, even with no engine ever picked', () => {
  const silos = require('../../src/silos');
  for (const engine of [null, 'codex']) {
    const store = { data: { profiles: [{ id: 'p1', cloud: 'commercial' }] } };
    silos.set(store, 'p1', engine ? { engine, mode: 'read' } : { mode: 'read' });
    const was = silos.view(store, 'p1');
    assert.equal(was.engine, engine);
    assert.ok(!silos.set(store, 'p1', { engine: 'claude', mode: 'approve' }).error);
    assert.ok(!silos.set(store, 'p1', restorePatch(was)).error);
    assert.equal(silos.get(store, 'p1').mode, 'read');
    assert.equal(silos.get(store, 'p1').engine, engine || 'claude');
  }
});

test('the list can say which profile is signed in to Claude', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-release-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { accountDir } = require('../../src/account-dirs');
  const store = { profiles: [profile, { ...profile, id: 'p2' }], claudeAccounts: [{ id: 'default' }, { id: 'acc2' }] };
  require('../../src/silos').set({ data: store }, 'p2', { claudeAccount: 'acc2' });
  const dir = accountDir(root, 'claude', 'acc2', store.claudeAccounts);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), '{}');
  assert.equal(claudeReady(root, store, store.profiles[0]), false);
  assert.equal(claudeReady(root, store, store.profiles[1]), true);
});

test('without a terminal nothing can choose the TEST tenant, and nothing is started', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-release-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'userData'));
  fs.writeFileSync(path.join(root, 'userData', 'flightdeck-store.json'), JSON.stringify({ profiles: [profile] }));
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', '..', 'scripts', 'smoke-release.js'), '--choose'], { input: '1\nTEST\n', encoding: 'utf8', timeout: 20000, env: { ...process.env, FLIGHTDECK_DEV_ROOT: root } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /needs you at a terminal/);
  assert.equal(fs.existsSync(path.join(root, 'userData', 'smoke-test-tenant.json')), false);
});

test('a missing sign-in is named with the exact fix, and a portal sign-in does not count', () => {
  const claudeIn = { active: 'a1', accounts: [{ id: 'a1', signedIn: true }] };
  assert.deepEqual(signInGaps({ ok: true, connected: true }, claudeIn), []);
  // Not connected: the app's own connection is missing, whatever a portal holds.
  const ms = signInGaps({ ok: true, connected: false }, claudeIn);
  assert.equal(ms.length, 1);
  assert.equal(ms[0].what, 'microsoft');
  assert.match(ms[0].fix, /Switch Microsoft account/);
  assert.match(ms[0].fix, /portal page does not count/);
  // An error reading the status is a stop, never a reason to switch the
  // account: a refused read, no answer, or Microsoft failing while the
  // connection is still held.
  assert.deepEqual(signInGaps({ ok: false, error: 'refused' }, claudeIn).map((g) => [g.what, g.error]), [['error', 'refused']]);
  assert.equal(signInGaps(null, claudeIn)[0].what, 'error');
  assert.deepEqual(signInGaps({ ok: true, connected: true, error: 'Microsoft answered HTTP 503' }, claudeIn).map((g) => g.what), ['error']);
  // A signed-out Claude account names which one, with its id to open.
  const out = signInGaps({ ok: true, connected: true }, { active: 'a2', accounts: [{ id: 'a1', signedIn: true }, { id: 'a2', signedIn: false }] });
  assert.deepEqual(out.map((g) => [g.what, g.id]), [['claude', 'a2']]);
  assert.match(out[0].fix, /account 2 of 2/);
  // No account at all cannot be opened: no id.
  const none = signInGaps({ ok: true, connected: true }, { active: 'zz', accounts: [] });
  assert.equal(none[0].what, 'claude');
  assert.equal(none[0].id, undefined);
  // Both missing: Microsoft first, as the test needs it first.
  assert.deepEqual(signInGaps({ ok: true, connected: false }, { active: 'a1', accounts: [{ id: 'a1', signedIn: false }] }).map((g) => g.what), ['microsoft', 'claude']);
});
