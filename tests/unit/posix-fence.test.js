// The file fence on macOS and Linux (src/path-rules.js, src/assistant.js
// _touchesTicketRepo): what POSIX path rules change. Driven through the real gate
// in Approve mode, where a plain Read is otherwise allowed. These use real
// symbolic links and Linux's case-sensitive names, so they run where those
// exist: the Portable check runs them on Linux; on Windows they are skipped.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Assistant } = require('../../src/assistant');
const rules = require('../../src/path-rules');

const POSIX = process.platform !== 'win32';
const skip = POSIX ? false : 'POSIX path rules (symbolic links, case-sensitive names) are tested on Linux';

function setup(t, { extraWorkspace = null } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mdc-posix-fence-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (p, text = 'x') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
  const data = path.join(root, 'Documents', 'Microsoft Dev Console');
  const repo = path.join(data, 'Tickets');
  const ws = path.join(data, 'ws');
  const other = path.join(data, 'other-tenant');
  put(path.join(repo, 'FD-1.md'), 'another tenant');
  put(path.join(repo, 'tickets', 'FD-2.md'), 'another tenant');
  put(path.join(ws, 'notes.md'));
  put(path.join(ws, 'sub', 'a.md'));
  put(path.join(other, 'secret.md'), 'another tenant');
  const profile = { id: 'p1', name: 'Contoso', cloud: 'commercial', tenant: 'contoso', workspace: ws, contextDirs: [] };
  const otherProfile = { id: 'p2', name: 'Fabrikam', cloud: 'commercial', tenant: 'fabrikam', workspace: other, contextDirs: [] };
  const profiles = [profile, otherProfile];
  if (extraWorkspace) profiles.push({ id: 'p3', name: 'Northwind', cloud: 'commercial', tenant: 'northwind', workspace: path.join(data, extraWorkspace), contextDirs: [] });
  const store = { data: { profiles, activeCloud: 'commercial', mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  const a = new Assistant({ store, dataDir: path.join(root, 'appdata', 'assistant'), userDataDir: path.join(root, 'appdata'), cloudName: (c) => c });
  a.tickets = { repoPath: () => repo };
  a.storeEnv = { HOME: path.join(root, 'home') };
  const handlers = { onApprovalRequest: (d) => setImmediate(() => a.resolveApproval(d.id, false)), onText() {}, onTool() {}, onStatus() {} };
  const gate = a._canUseTool(profile, handlers, 'approve', new Set(), false, 'claude');
  const call = (name, input) => gate(name, input, { toolUseID: 't' });
  // The fence's own answer, for tools whose card (declined here) would deny anyway.
  const fence = (name, input) => a._touchesTicketRepo(profile, name, input);
  return { root, data, repo, ws, other, put, call, fence, a };
}

test('a symbolic link followed by ".." lands where the system lands it', { skip }, async (t) => {
  const { repo, ws, call } = setup(t);
  // ws/link -> Tickets/tickets, so ws/link/.. is Tickets, not ws.
  fs.symlinkSync(path.join(repo, 'tickets'), path.join(ws, 'link'));
  // Built as text: path.join would apply the ".." before the fence saw it.
  for (const file of [ws + '/link/../FD-1.md', 'link/../FD-1.md']) {
    const r = await call('Read', { file_path: file });
    assert.equal(r.behavior, 'deny', file);
  }
  // A file that does not exist yet, written through the same route.
  assert.equal((await call('Write', { file_path: 'link/../new.md', content: 'x' })).behavior, 'deny');
  // The same shape without a link stays inside the workspace.
  assert.equal((await call('Read', { file_path: ws + '/sub/../notes.md' })).behavior, 'allow');
  assert.equal((await call('Read', { file_path: 'sub/../notes.md' })).behavior, 'allow');
});

test('a link inside the workspace to another tenant is refused; a link to its own files is not', { skip }, async (t) => {
  const { ws, other, call } = setup(t);
  fs.symlinkSync(other, path.join(ws, 'theirs'));
  fs.symlinkSync(path.join(ws, 'sub'), path.join(ws, 'mine'));
  assert.equal((await call('Read', { file_path: 'theirs/secret.md' })).behavior, 'deny');
  assert.equal((await call('Read', { file_path: 'mine/a.md' })).behavior, 'allow');
});

test('Linux: a folder whose name differs from the profile\'s own only by case is not the profile\'s own', { skip: process.platform === 'linux' ? false : 'case-sensitive names are Linux behaviour' }, async (t) => {
  // Another profile's workspace named "WS", beside this profile's "ws". Before,
  // the carve-out for "ws" opened it, because the comparison ignored case.
  const { data, ws, put, call } = setup(t, { extraWorkspace: 'WS' });
  const shadow = put(path.join(data, 'WS', 'theirs.md'), 'another tenant');
  assert.equal((await call('Read', { file_path: shadow })).behavior, 'deny');
  assert.equal((await call('Read', { file_path: path.join(ws, 'notes.md') })).behavior, 'allow');
});

test('/net/<host> is judged as a network path and never opened', { skip }, async (t) => {
  const { call } = setup(t);
  for (const file of ['/net/attacker.example/export/x', '//net/attacker.example/x']) {
    const r = await call('Read', { file_path: file });
    assert.equal(r.behavior, 'deny', file);
    assert.match(r.message, /network share/, file);
  }
  assert.equal(rules.posixRemote('/network/x'), '', 'only /net is the automounter');
  assert.equal(rules.posixRemote('/home/net/x'), '');
});

test('a pattern with ".." after a wildcard is refused as unjudgeable; one without is matched as before', { skip }, async (t) => {
  const { ws, call } = setup(t);
  const r = await call('Glob', { pattern: '*/../*.md', path: ws });
  assert.equal(r.behavior, 'deny');
  assert.match(r.message, /climbs with "\.\." after a wildcard/);
  assert.equal((await call('Glob', { pattern: 'sub/*.md', path: ws })).behavior, 'allow');
  assert.equal(rules.dotDotAfterWildcard('../*.md'), false, 'a ".." before any wildcard is ordinary');
  assert.equal(rules.dotDotAfterWildcard('a/*/b/../c'), true);
});

test('identity: a link walked to its folder shares its key, and a path\'s keys include every folder above it', { skip }, (t) => {
  const { ws, root } = setup(t);
  fs.symlinkSync(ws, path.join(root, 'alias'));
  assert.ok(rules.fileKey(ws));
  // fileKey does not follow links itself (lstat); the walk does.
  assert.equal(rules.fileKey(rules.realResolve(path.join(root, 'alias'))), rules.fileKey(ws));
  assert.notEqual(rules.fileKey(path.join(root, 'alias')), rules.fileKey(ws));
  assert.equal(rules.fileKey('/net/attacker.example'), '', 'nothing under /net is looked at');
  const keys = rules.ancestorKeys(path.join(ws, 'sub', 'not-yet', 'file.md'));
  assert.ok(keys.has(rules.fileKey(ws)) && keys.has(rules.fileKey(root)) && keys.has(rules.fileKey('/')));
  assert.equal(rules.fileKey(path.join(root, 'missing')), '');
});

test('Linux: /proc/self/root names the same files and is caught', { skip: process.platform === 'linux' ? false : '/proc is Linux' }, async (t) => {
  const { repo, call } = setup(t);
  const r = await call('Read', { file_path: '/proc/self/root' + path.join(repo, 'FD-1.md') });
  assert.equal(r.behavior, 'deny');
});

test('Windows rules are unchanged: identity and the new spellings are not asked there', () => {
  if (POSIX) return;
  assert.equal(rules.fileKey(os.tmpdir()), '');
  assert.equal(rules.posixRemote('/net/host/x'), '');
  assert.equal(rules.dotDotAfterWildcard('a/*/../b'), false);
});

// Records every lstat, realpath and stat of a path under /net, which is the
// automount this must never trigger.
function watchNet(t) {
  const touched = [];
  const wrap = (obj, name) => {
    const real = obj[name];
    obj[name] = function (p, ...rest) {
      if (/^\/+net\//.test(String(p))) touched.push(name + ' ' + p);
      return real.call(this, p, ...rest);
    };
    t.after(() => { obj[name] = real; });
  };
  wrap(fs, 'lstatSync');
  wrap(fs, 'statSync');
  wrap(fs, 'realpathSync');
  wrap(fs.realpathSync, 'native');
  return touched;
}

test('/net reached through a link or through ".." is refused and never looked at', { skip }, async (t) => {
  const { ws, call } = setup(t);
  fs.symlinkSync('/net/attacker.example/export', path.join(ws, 'nl'));
  const touched = watchNet(t);
  const up = '../'.repeat(ws.split('/').length) + 'net/attacker.example/x';
  for (const file of ['nl/a.txt', ws + '/nl/a.txt', up]) {
    const r = await call('Read', { file_path: file });
    assert.equal(r.behavior, 'deny', file);
    assert.match(r.message, /network share/, file);
  }
  assert.equal((await call('Glob', { pattern: 'nl/*.txt' })).behavior, 'deny');
  assert.deepEqual(touched, [], 'nothing under /net was looked at');
});

test('the textual reading of ".." is judged too: either reaching another tenant refuses', { skip }, async (t) => {
  const { ws, call } = setup(t);
  // ws/deep -> ws/sub/x. Followed by the system, deep/../../other-tenant is
  // ws/other-tenant (nothing); applied as text it is the data folder's
  // other-tenant, another profile's workspace. A tool that normalises its
  // argument would open that one.
  fs.mkdirSync(path.join(ws, 'sub', 'x'), { recursive: true });
  fs.symlinkSync(path.join(ws, 'sub', 'x'), path.join(ws, 'deep'));
  const r = await call('Read', { file_path: 'deep/../../other-tenant/secret.md' });
  assert.equal(r.behavior, 'deny');
});

test('escaped dots, classes and "??" after a wildcard count as ".."; "*" and "**" do not', { skip }, async (t) => {
  const { ws, call } = setup(t);
  for (const pattern of ['*/\\.\\./x.md', '*/[.][.]/x.md', '*/??/x.md', '*/.?/x.md']) {
    const r = await call('Glob', { pattern, path: ws });
    assert.equal(r.behavior, 'deny', pattern);
    assert.match(r.message, /after a wildcard/, pattern);
  }
  for (const pattern of ['*/*.md', '*/**/x.md', 'sub/*.md']) {
    assert.equal((await call('Glob', { pattern, path: ws })).behavior, 'allow', pattern);
  }
  assert.equal(rules.dotDotAfterWildcard('${env:APPDATA}/../x'), false, 'braces are not a wildcard');
});

test('a folder a Write would create does not stop the walk: a link after it is still followed', { skip }, async (t) => {
  const { repo, ws, fence } = setup(t);
  fs.symlinkSync(path.join(repo, 'tickets'), path.join(ws, 'link'));
  // new/.. is ws once "new" is created; then link/.. is the ticket repo.
  assert.equal(fence('Write', { file_path: 'new/../link/../FD-9.md', content: 'x' }), 'inside');
  assert.equal(fence('Write', { file_path: 'new/../sub/ok.md', content: 'x' }), false);
});

test('a loop of links is refused as unjudgeable', { skip }, async (t) => {
  const { ws, call } = setup(t);
  fs.symlinkSync(path.join(ws, 'b'), path.join(ws, 'a'));
  fs.symlinkSync(path.join(ws, 'a'), path.join(ws, 'b'));
  const r = await call('Read', { file_path: 'a/x.md' });
  assert.equal(r.behavior, 'deny');
  assert.match(r.message, /loop of links/);
});

test('class and escape spellings of ".." after a wildcard are caught by the fence\'s own matcher', { skip }, () => {
  for (const p of ['*/[.].', '*/.[.]', '*/[!a].', '*/*.', '*/\\..']) assert.equal(rules.dotDotAfterWildcard(p + '/x'), true, p);
  for (const p of ['*/*', '*/**', '*/*.md', '*/a.b', '*/[a-z]x', '**/*.{md,txt}']) assert.equal(rules.dotDotAfterWildcard(p + '/x'), false, p);
  assert.equal(rules.dotDotAfterWildcard('*/{x,..}/y'), true, 'a ".." inside braces');
  for (const p of ['*/[.{].', '*/.[.{]', '*/[.{][.{]']) assert.equal(rules.dotDotAfterWildcard(p + '/x'), true, p + ': a "{" inside a class opens no group');
});

test('a shell token through a loop of links is still judged by its textual reading', { skip }, (t) => {
  const { ws, other, fence } = setup(t);
  fs.symlinkSync(path.join(ws, 'b'), path.join(ws, 'a'));
  fs.symlinkSync(path.join(ws, 'a'), path.join(ws, 'b'));
  // The system's reading loops; as text, a/../../other-tenant is another
  // profile's workspace. Relative, because the shell check splits a command on
  // spaces and the test folders have one ("Microsoft Dev Console").
  assert.equal(fence('Bash', { command: 'cat a/../../' + path.basename(other) + '/secret.md' }), 'private');
  assert.equal(fence('Bash', { command: 'cat a/x.md' }), false, 'a loop alone is not refused to the shell');
});

test('/net paths with "." or ".." are refused even under an added /net folder, and a search over one is checked for roots under it', { skip }, (t) => {
  const { ws, fence, a } = setup(t);
  const touched = watchNet(t);
  // An added folder on a share, and another tenant's workspace kept on it too.
  a._privateCarveOuts = () => [ws, '/net/nas/share', '/net/nas'];
  a._crossTenantRoots = () => [{ path: '/net/nas/fd/ws2', kind: 'private' }];
  assert.equal(fence('Read', { file_path: '/net/nas/share/x.md' }), false, 'a file in the added share folder');
  for (const p of ['/net/nas/share/../../otherhost/x', '/net/nas/share/./x', '/net/nas/share/x/../../fd/ws2/s.md']) {
    assert.equal(fence('Read', { file_path: p }), 'remote', p);
  }
  assert.equal(fence('Grep', { pattern: 'x', path: '/net/nas' }), 'private-contains', 'walking the share would read the other tenant');
  assert.equal(fence('Grep', { pattern: 'x', path: '/net/nas/share' }), false);
  assert.deepEqual(touched, [], 'nothing under /net was looked at');
});

test('a link whose target is not valid UTF-8 is not judged', { skip: process.platform === 'linux' ? false : 'arbitrary bytes in a link target are tested on Linux' }, (t) => {
  const { ws, other, fence } = setup(t);
  const bad = Buffer.concat([Buffer.from(other + '/x'), Buffer.from([0xff])]);
  fs.symlinkSync(bad, path.join(ws, 'l'));
  assert.equal(fence('Read', { file_path: 'l/secret.md' }), 'unjudged');
});
