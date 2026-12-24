// Google Cloud sign-in through gcloud (src/gcloud-signin.js), against a
// stand-in gcloud: where the SDK is found and how it is run, the folder the
// sign-in lives in (never the agents'), the sign-in hand-off, status, tokens
// and sign-out. Every token, code and account here is a placeholder.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { EventEmitter } = require('events');

const g = require('../../src/gcloud-signin');
const cloudCliEnv = require('../../src/cloud-cli-env');

const PROFILE = { id: 'pg', cloud: 'gcp', gcpProject: 'contoso-prod' };
const SDK = 'C:\\sdk\\google-cloud-sdk';
const CMD = { file: path.join(SDK, 'platform', 'bundledpython', 'python.exe'), args: [path.join(SDK, 'lib', 'gcloud.py')], root: SDK };
const LINK = 'https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=placeholder&redirect_uri=https%3A%2F%2Fsdk.cloud.google.com%2Fauthcode.html';

// A stand-in gcloud child: prints the sign-in link, then exits 0 once a code
// line arrives on stdin (or exits 1 for a bad one).
function fakeChild({ printLink = true, expect = '4/0AbPlaceholderCode' } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.written = [];
  child.killed = false;
  child.kill = () => { child.killed = true; };
  child.stdin = { write: (s) => { child.written.push(s); setImmediate(() => child.emit('exit', s === expect + '\n' ? 0 : 1)); } };
  if (printLink) setImmediate(() => child.stderr.emit('data', 'Go to the following link in your browser:\n\n    ' + LINK + '\n\nEnter authorization code: '));
  return child;
}

function signer({ installed = true, child = fakeChild(), runs = {} } = {}) {
  const calls = { run: [], spawn: [], removed: [] };
  const s = new g.GcloudSignIn({
    command: () => (installed ? CMD : null),
    run: async (file, args, opts) => {
      calls.run.push({ file, args, env: opts.env });
      const key = args.slice(1).join(' ');
      return runs[key] || { code: 1, stdout: '' };
    },
    spawn: (file, args, opts) => { calls.spawn.push({ file, args, env: opts.env }); return child; },
    removeDir: (dir) => calls.removed.push(dir),
    userDataDir: 'C:\\ud',
    baseEnv: { Path: 'C:\\Windows', GOOGLE_APPLICATION_CREDENTIALS: 'C:\\operator\\key.json', CLOUDSDK_CORE_ACCOUNT: 'operator@contoso.example', AWS_PROFILE: 'operator' },
  });
  return { s, calls };
}

const LIST = { 'auth list --format=json': { code: 0, stdout: JSON.stringify([{ account: 'admin@contoso.example', status: 'ACTIVE' }]) } };

test('Windows: the SDK is run through its bundled Python, never gcloud.cmd, and only with a bundled Python', () => {
  const w = path.win32;
  const have = new Set([w.join('C:\\gc\\bin', 'gcloud.cmd'), w.join('C:\\gc', 'platform', 'bundledpython', 'python.exe'), w.join('C:\\gc', 'lib', 'gcloud.py')]);
  const cmd = g.locate({ Path: 'C:\\Windows;C:\\gc\\bin' }, (p) => have.has(p), 'win32');
  assert.equal(cmd.file, w.join('C:\\gc', 'platform', 'bundledpython', 'python.exe'));
  assert.deepEqual(cmd.args, [w.join('C:\\gc', 'lib', 'gcloud.py')]);
  const noPython = new Set([w.join('C:\\gc\\bin', 'gcloud.cmd'), w.join('C:\\gc', 'lib', 'gcloud.py')]);
  assert.equal(g.locate({ Path: 'C:\\gc\\bin' }, (p) => noPython.has(p), 'win32'), null);
  assert.equal(g.locate({}, () => false, 'win32'), null);
});

test('macOS and Linux: the gcloud script itself, from PATH or where installers put it', () => {
  for (const platform of ['darwin', 'linux']) {
    // PATH first, relative entries ignored.
    const onPath = g.locate({ PATH: 'bin:/home/a/tools/google-cloud-sdk/bin:/usr/bin' }, (p) => p === '/home/a/tools/google-cloud-sdk/bin/gcloud' || p === '/usr/bin/gcloud', platform);
    assert.deepEqual(onPath, { file: '/home/a/tools/google-cloud-sdk/bin/gcloud', args: [], root: '/home/a/tools/google-cloud-sdk' });
    // A Dock-launched app's PATH has no Homebrew folder; the known places are searched too.
    assert.equal(g.locate({ PATH: '/usr/bin:/bin' }, (p) => p === '/opt/homebrew/bin/gcloud', platform).file, '/opt/homebrew/bin/gcloud');
    // The archive unpacked into the home folder.
    assert.equal(g.locate({ PATH: '', HOME: '/Users/a' }, (p) => p === '/Users/a/google-cloud-sdk/bin/gcloud', platform).file, '/Users/a/google-cloud-sdk/bin/gcloud');
    // Never gcloud.cmd or a bundled python.exe off Windows, and nothing found is null.
    assert.equal(g.locate({ PATH: '/x' }, (p) => p.endsWith('.cmd') || p.endsWith('.exe'), platform), null);
    assert.equal(g.locate({}, () => false, platform), null);
  }
});

test('the sign-in folder is the profile\'s own under userData, never the agents\' folder, and gcloud gets none of the operator\'s variables', () => {
  const dir = g.signinDir('C:\\ud', 'pg');
  assert.equal(dir, path.join('C:\\ud', 'gcloud-signin', 'pg'));
  assert.notEqual(dir, cloudCliEnv.profileDirs('C:\\ud', 'pg').gcloud);
  const env = g.envFor({ Path: 'x', GOOGLE_APPLICATION_CREDENTIALS: 'op', CLOUDSDK_CORE_ACCOUNT: 'op', AWS_PROFILE: 'op' }, dir);
  assert.equal(env.CLOUDSDK_CONFIG, dir);
  assert.equal(env.CLOUDSDK_CORE_DISABLE_PROMPTS, '1');
  assert.equal(env.GOOGLE_APPLICATION_CREDENTIALS, undefined);
  assert.notEqual(env.CLOUDSDK_CORE_ACCOUNT, 'op');
  assert.notEqual(env.AWS_PROFILE, 'op');
  assert.equal(env.Path, 'x');
});

test('status follows the project setting, the install and the account gcloud reports', async () => {
  assert.equal(signer().s.status({ ...PROFILE, gcpProject: '' }).state, 'not-configured');
  assert.equal(signer().s.status({ ...PROFILE, gcpProject: 'Bad_Project' }).state, 'not-configured');
  assert.equal(signer({ installed: false }).s.status(PROFILE).state, 'not-installed');
  const { s, calls } = signer({ runs: LIST });
  assert.equal(s.status(PROFILE).state, 'signed-out');
  assert.deepEqual(await s.refresh(PROFILE), { state: 'signed-in', account: 'admin@contoso.example', blocked: null });
  assert.equal(calls.run[0].env.CLOUDSDK_CONFIG, path.join('C:\\ud', 'gcloud-signin', 'pg'));
  assert.equal(g.activeAccount('[{"account":"<script>@x","status":"ACTIVE"}]'), null);
  assert.equal(g.activeAccount('not json'), null);
});

test('a sign-in opens only Google\'s link, hands the page\'s code to gcloud, and reads the account back', async () => {
  const child = fakeChild();
  const { s, calls } = signer({ child, runs: LIST });
  const opened = [];
  let closed = 0;
  const r = await s.signIn(PROFILE, {
    openPage: (link, onCode) => {
      opened.push(link);
      setImmediate(() => onCode('4/0AbPlaceholderCode'));
      return { closed: new Promise(() => {}), close: () => { closed++; } };
    },
  });
  assert.deepEqual(r, { ok: true, account: 'admin@contoso.example' });
  assert.deepEqual(opened, [LINK]);
  assert.deepEqual(child.written, ['4/0AbPlaceholderCode\n']);
  assert.equal(closed, 1);
  assert.deepEqual(calls.spawn[0].args.slice(1), ['auth', 'login', '--no-launch-browser', '--brief']);
  assert.equal(calls.spawn[0].file, CMD.file);
  assert.equal(calls.spawn[0].env.CLOUDSDK_CONFIG, path.join('C:\\ud', 'gcloud-signin', 'pg'));
});

test('a code that is not one line of code characters never reaches gcloud', async () => {
  for (const bad of ['4/0Ab\nauth revoke --all', 'short', '', null, 'x'.repeat(2000), '4/0Ab code with spaces']) {
    const child = fakeChild();
    const { s } = signer({ child });
    await assert.rejects(s.signIn(PROFILE, { openPage: (link, onCode) => { setImmediate(() => onCode(bad)); return null; } }), (e) => e.code === 'code', String(bad));
    assert.deepEqual(child.written, [], String(bad));
    assert.equal(child.killed, true);
  }
});

test('no link, a closed page, a second sign-in, no project or no SDK each fail with their own code', async () => {
  const quiet = fakeChild({ printLink: false });
  const { s: s1 } = signer({ child: quiet });
  setImmediate(() => quiet.emit('exit', 1));
  await assert.rejects(s1.signIn(PROFILE, { openPage: () => null }), (e) => e.code === 'link');

  const child = fakeChild();
  const { s } = signer({ child });
  let closePage;
  const run = s.signIn(PROFILE, { openPage: () => ({ closed: new Promise((r) => { closePage = r; }), close() {} }) });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(s.status(PROFILE).state, 'signing-in');
  await assert.rejects(s.signIn(PROFILE, { openPage: () => null }), (e) => e.code === 'busy');
  closePage();
  await assert.rejects(run, (e) => e.code === 'cancelled');
  assert.equal(child.killed, true, 'gcloud is ended');
  assert.equal(s.status(PROFILE).state, 'signed-out');

  await assert.rejects(signer().s.signIn({ ...PROFILE, gcpProject: '' }, { openPage: () => null }), (e) => e.code === 'settings');
  await assert.rejects(signer({ installed: false }).s.signIn(PROFILE, { openPage: () => null }), (e) => e.code === 'not-installed');
});

test('a token is read from the profile\'s folder, reused for a while, and refused when gcloud has none', async () => {
  const { s, calls } = signer({ runs: { 'auth print-access-token': { code: 0, stdout: 'ya29.placeholder-token-value\n' } } });
  assert.equal(await s.accessToken(PROFILE), 'ya29.placeholder-token-value');
  await s.accessToken(PROFILE);
  assert.equal(calls.run.filter((c) => c.args.includes('print-access-token')).length, 1);
  await assert.rejects(signer({ runs: { 'auth print-access-token': { code: 1, stdout: '' } } }).s.accessToken(PROFILE), (e) => e.code === 'signedOut');
  await assert.rejects(signer({ runs: { 'auth print-access-token': { code: 0, stdout: 'ERROR: something <html>' } } }).s.accessToken(PROFILE), (e) => e.code === 'signedOut');
});

test('sign-out revokes, forgets the account and token, and removes the profile\'s folder', async () => {
  const { s, calls } = signer({ runs: LIST });
  await s.refresh(PROFILE);
  await s.signOut(PROFILE);
  assert.ok(calls.run.some((c) => c.args.slice(1).join(' ') === 'auth revoke --all'));
  assert.deepEqual(calls.removed, [path.join('C:\\ud', 'gcloud-signin', 'pg')]);
  assert.equal(s.status(PROFILE).state, 'signed-out');
});

test('a link split across two chunks of output is opened whole, once', async () => {
  const child = fakeChild({ printLink: false });
  const { s } = signer({ child, runs: LIST });
  const opened = [];
  setImmediate(() => {
    child.stderr.emit('data', 'Go to the following link in your browser:\n\n    ' + LINK.slice(0, 60));
    setImmediate(() => child.stderr.emit('data', LINK.slice(60) + '\n\nEnter authorization code: '));
  });
  const r = await s.signIn(PROFILE, { openPage: (link, onCode) => { opened.push(link); setImmediate(() => onCode('4/0AbPlaceholderCode')); return null; } });
  assert.equal(r.ok, true);
  assert.deepEqual(opened, [LINK]);
});

test('a gcloud that exits before the code arrives fails the sign-in, without an uncaught pipe error', async () => {
  const child = fakeChild();
  child.stdin = new EventEmitter();
  child.stdin.write = () => { setImmediate(() => child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))); };
  const { s } = signer({ child });
  await assert.rejects(s.signIn(PROFILE, { openPage: (link, onCode) => { setImmediate(() => onCode('4/0AbPlaceholderCode')); return null; } }), (e) => e.code === 'gcloud');
});

test('closing the window after the code was handed over does not cancel the sign-in', async () => {
  const child = fakeChild();
  // gcloud takes a moment to exchange the code.
  child.stdin.write = (line) => { child.written.push(line); setTimeout(() => child.emit('exit', 0), 20); };
  const { s } = signer({ child, runs: LIST });
  let closePage;
  const r = await s.signIn(PROFILE, {
    openPage: (link, onCode) => {
      setImmediate(() => { onCode('4/0AbPlaceholderCode'); closePage(); });
      return { closed: new Promise((res) => { closePage = res; }), close() {} };
    },
  });
  assert.equal(r.ok, true);
});

test('the login waits for the code with prompts on; every other call has them off', async () => {
  const child = fakeChild();
  const { s, calls } = signer({ child, runs: LIST });
  await s.signIn(PROFILE, { openPage: (link, onCode) => { setImmediate(() => onCode('4/0AbPlaceholderCode')); return null; } });
  assert.equal(calls.spawn[0].env.CLOUDSDK_CORE_DISABLE_PROMPTS, undefined);
  assert.ok(calls.run.length > 0 && calls.run.every((c) => c.env.CLOUDSDK_CORE_DISABLE_PROMPTS === '1'));
});

test('a held sign-in can always be signed out, even with no project or no SDK any more', async () => {
  let installed = true;
  const { s } = signer({ runs: LIST });
  s.command = () => (installed ? CMD : null);
  await s.refresh(PROFILE);
  assert.deepEqual(s.status({ ...PROFILE, gcpProject: '' }), { state: 'signed-in', account: 'admin@contoso.example', blocked: 'not-configured' });
  installed = false;
  assert.deepEqual(s.status(PROFILE), { state: 'signed-in', account: 'admin@contoso.example', blocked: 'not-installed' });
});

test('sign-out shows at once, and a second press while it runs does nothing', async () => {
  let release;
  const { s, calls } = signer({ runs: LIST });
  await s.refresh(PROFILE);
  s.run = (file, args) => { calls.run.push({ args }); return new Promise((r) => { release = () => r({ code: 0, stdout: '' }); }); };
  const first = s.signOut(PROFILE);
  assert.equal(s.status(PROFILE).state, 'signing-out');
  await s.signOut(PROFILE);
  assert.equal(calls.run.filter((c) => c.args.includes('revoke')).length, 1);
  release();
  await first;
  assert.equal(s.status(PROFILE).state, 'signed-out');
  assert.equal(calls.removed.length, 1);
});

test('a status read that began before a sign-in does not write over it', async () => {
  const { s } = signer({ runs: LIST });
  let releaseOld;
  const realRun = s.run;
  s.run = (file, args, opts) => (args.includes('list') && !releaseOld ? new Promise((r) => { releaseOld = () => r({ code: 0, stdout: '[]' }); }) : realRun(file, args, opts));
  const stale = s.refresh(PROFILE); // the startup read, slow, of an empty folder
  const child = fakeChild();
  s.spawn = () => child;
  await s.signIn(PROFILE, { openPage: (link, onCode) => { setImmediate(() => onCode('4/0AbPlaceholderCode')); return null; } });
  releaseOld();
  await stale;
  assert.equal(s.status(PROFILE).state, 'signed-in', 'the older empty read did not erase the new sign-in');
});

test('a code is read only from Google\'s code page and only with the sign-in link\'s own state', () => {
  const link = 'https://accounts.google.com/o/oauth2/auth?client_id=placeholder&state=st4te-value&code_challenge=x';
  assert.equal(g.codeFromRedirect('https://sdk.cloud.google.com/authcode.html?state=st4te-value&code=4/0AbPlaceholder', link), '4/0AbPlaceholder');
  for (const bad of [
    'https://sdk.cloud.google.com/authcode.html?state=other&code=4/0AbForged',
    'https://sdk.cloud.google.com/authcode.html?code=4/0AbForged',
    'http://sdk.cloud.google.com/authcode.html?state=st4te-value&code=4/0Ab',
    'https://evil.example/authcode.html?state=st4te-value&code=4/0Ab',
    'https://sdk.cloud.google.com.evil.example/?state=st4te-value&code=4/0Ab',
    'not a url',
  ]) {
    assert.equal(g.codeFromRedirect(bad, link), null, bad);
  }
  // A link with no state gives nothing to compare, so no code is read.
  assert.equal(g.codeFromRedirect('https://sdk.cloud.google.com/authcode.html?code=4/0Ab', 'https://accounts.google.com/o/oauth2/auth?client_id=x'), null);
});

test('macOS and Linux: gcloud runs with its own folder and Homebrew on PATH, and the operator\'s CLOUDSDK_PYTHON only', () => {
  const base = { PATH: '/usr/bin:/bin', CLOUDSDK_PYTHON: '/opt/homebrew/bin/python3', CLOUDSDK_CORE_ACCOUNT: 'op', GOOGLE_APPLICATION_CREDENTIALS: '/op/key.json' };
  const env = g.envFor(base, '/ud/gcloud-signin/pg', { command: { file: '/home/a/google-cloud-sdk/bin/gcloud', args: [] }, platform: 'linux' });
  assert.deepEqual(env.PATH.split(':').slice(0, 5), ['/home/a/google-cloud-sdk/bin', '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']);
  assert.equal(env.CLOUDSDK_PYTHON, '/opt/homebrew/bin/python3');
  assert.notEqual(env.CLOUDSDK_CORE_ACCOUNT, 'op');
  assert.equal(env.GOOGLE_APPLICATION_CREDENTIALS, undefined);
  // A relative CLOUDSDK_PYTHON would be read against gcloud's working folder: dropped.
  assert.equal(g.envFor({ CLOUDSDK_PYTHON: 'python3' }, '/d', { platform: 'darwin' }).CLOUDSDK_PYTHON, undefined);
  // A folder already on PATH is not added twice.
  const again = g.envFor({ PATH: '/opt/homebrew/bin:/usr/bin' }, '/d', { command: { file: '/opt/homebrew/bin/gcloud' }, platform: 'darwin' });
  assert.equal(again.PATH, '/opt/homebrew/bin:/usr/local/bin:/usr/bin');
});

test('Windows: envFor leaves PATH alone and drops CLOUDSDK_PYTHON (the bundled Python runs)', () => {
  const env = g.envFor({ Path: 'C:\\Windows', CLOUDSDK_PYTHON: 'C:\\py\\python.exe' }, 'C:\\d', { command: { file: 'C:\\gc\\python.exe' }, platform: 'win32' });
  assert.equal(env.Path, 'C:\\Windows');
  assert.equal(env.PATH, undefined);
  assert.equal(env.CLOUDSDK_PYTHON, undefined);
});

test('macOS and Linux: only a runnable file counts, so the search goes past a folder or a non-executable copy', () => {
  const files = {
    '/home/a/tools/gcloud': { dir: true },
    '/usr/local/bin/gcloud': { noExec: true },
    '/usr/bin/gcloud': {},
  };
  const fakeFs = {
    constants: { X_OK: 1 },
    statSync: (f) => { if (!files[f]) throw new Error('ENOENT'); return { isFile: () => !files[f].dir }; },
    accessSync: (f) => { if (!files[f] || files[f].noExec) throw new Error('EACCES'); },
  };
  const check = g.executableCheck(fakeFs);
  assert.equal(check('/home/a/tools/gcloud'), false);
  assert.equal(check('/usr/local/bin/gcloud'), false);
  assert.equal(check('/usr/bin/gcloud'), true);
  assert.equal(check('/nope'), false);
  assert.equal(g.locate({ PATH: '/home/a/tools' }, check, 'linux').file, '/usr/bin/gcloud');
});
