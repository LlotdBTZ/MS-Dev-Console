// The release feed (src/release-feed.js), public here, and for a private one its one message in the
// update chip (src/updates.js): the GitHub CLI token is read with a fixed
// command, refused unless it looks like a token, never logged, and a missing
// token reads as "sign in to gh", not as a failed check.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { FEED, NO_TOKEN, readGhToken, feedWithToken } = require('../../src/release-feed');
const { UpdateState } = require('../../src/updates');

const TOKEN = 'gho_' + 'a1B2'.repeat(9);

// A stand-in for execFile. `result` answers every call; `byArgs` maps an
// argument list (joined by spaces) to its own answer, for the owner-then-active
// lookup.
function fakeExec(result, byArgs = {}) {
  const calls = [];
  const execFile = (file, args, opts, cb) => {
    calls.push({ file, args, opts });
    const key = args.join(' ');
    const r = Object.prototype.hasOwnProperty.call(byArgs, key) ? byArgs[key] : result;
    if (r instanceof Error) cb(r, '', '');
    else cb(null, r, '');
  };
  return { execFile, calls };
}
const OWNER_ARGS = 'auth token --user LlotdBTZ';
const ACTIVE_ARGS = 'auth token';

test('the feed is this public repository, and no token is handed over with it', () => {
  assert.deepEqual({ ...FEED }, { provider: 'github', owner: 'LlotdBTZ', repo: 'MS-Dev-Console', private: false });
  assert.deepEqual(feedWithToken(TOKEN), { ...FEED });
  assert.equal(feedWithToken(TOKEN).token, undefined, 'a public feed never carries a token');
  assert.equal(Object.isFrozen(FEED), true);
  assert.equal(FEED.token, undefined);
});

// The installer is built with package.json's build.publish (app-update.yml),
// and each check sets FEED. If they named different repositories, a fresh
// install and a checked one would update from different places.
test('the feed matches the repository the installer is built for', () => {
  const pub = require('../../package.json').build.publish;
  assert.equal(pub.provider, FEED.provider);
  assert.equal(pub.owner, FEED.owner);
  assert.equal(pub.repo, FEED.repo);
  assert.equal(!!pub.private, FEED.private);
});

// The scripts that publish, gate and fetch build inputs name the same
// repository the installed copies update from.
test('the release scripts name the feed\'s repository', () => {
  const fs = require('fs');
  const path = require('path');
  const want = `const GH_REPO = '${FEED.owner}/${FEED.repo}';`;
  for (const f of ['release.js', 'signed-in-gate.js', 'vendor.js']) {
    assert.ok(fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', f), 'utf8').includes(want), f + ' names another repository');
  }
});

test('the token is read for the releases\' owner, with no shell, a timeout, and trimmed', async () => {
  const { execFile, calls } = fakeExec(TOKEN + '\r\n');
  const logs = [];
  assert.equal(await readGhToken({ execFile, log: (l) => logs.push(l) }), TOKEN);
  assert.equal(calls.length, 1, 'the owner\'s token is enough');
  assert.equal(calls[0].file, 'gh');
  assert.deepEqual(calls[0].args, ['auth', 'token', '--user', 'LlotdBTZ']);
  assert.ok(calls[0].opts.timeout > 0);
  assert.equal(calls[0].opts.shell, undefined, 'never through a shell');
  assert.deepEqual(logs, []);
});

test('another active gh account does not matter while the owner is signed in', async () => {
  const OTHER = 'gho_' + 'zZ9y'.repeat(9);
  const { execFile } = fakeExec(new Error('unexpected'), { [OWNER_ARGS]: TOKEN, [ACTIVE_ARGS]: OTHER });
  assert.equal(await readGhToken({ execFile }), TOKEN);
});

test('no owner account in gh (or a gh without --user): the active account is used, and the log says so', async () => {
  const { execFile, calls } = fakeExec(new Error('unexpected'), { [OWNER_ARGS]: new Error('no account LlotdBTZ'), [ACTIVE_ARGS]: TOKEN });
  const logs = [];
  assert.equal(await readGhToken({ execFile, log: (l) => logs.push(l) }), TOKEN);
  assert.deepEqual(calls.map((c) => c.args.join(' ')), [OWNER_ARGS, ACTIVE_ARGS]);
  assert.match(logs[0], /no token for LlotdBTZ.*active account/);
  assert.ok(logs.every((l) => !l.includes('gho_')), 'the token is never logged');
});

test('gh missing: one try, not two', async () => {
  const missing = Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
  const { execFile, calls } = fakeExec(missing);
  assert.equal(await readGhToken({ execFile }), null);
  assert.equal(calls.length, 1);
});

test('no token: gh missing, signed out, or printing something else; the reason is logged, never a token', async () => {
  const missing = Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
  const logs = [];
  assert.equal(await readGhToken({ execFile: fakeExec(missing).execFile, log: (l) => logs.push(l) }), null);
  assert.match(logs[0], /not installed/);
  assert.equal(await readGhToken({ execFile: fakeExec(new Error('exit 1')).execFile, log: (l) => logs.push(l) }), null);
  assert.equal(await readGhToken({ execFile: fakeExec('You are not logged into any GitHub hosts. Run gh auth login').execFile, log: (l) => logs.push(l) }), null);
  assert.equal(await readGhToken({ execFile: fakeExec('').execFile, log: (l) => logs.push(l) }), null);
  assert.equal(await readGhToken({ execFile: () => { throw new Error('boom'); }, log: (l) => logs.push(l) }), null);
  assert.ok(logs.every((l) => !l.includes('gho_')));
});

test('a missing token reads as sign in to gh in the update chip', () => {
  const s = new UpdateState({ current: '3.7.1', supported: true });
  s.failed(new Error(NO_TOKEN));
  assert.equal(s.state, 'error');
  assert.match(s.message, /gh auth login/);
});

// The public feed sends no token, so a 404 there is never a gh account
// problem: it means no full release is published (none yet, or the latest one
// pulled to a prerelease). Pointing at gh would send the user after a fix that
// does nothing.
test('a 404 from the public feed says no release is published, not to sign in to gh, and never shows GitHub\'s text', () => {
  const s = new UpdateState({ current: '3.7.17', supported: true });
  s.failed(new Error('Unable to find latest version on GitHub (https://api.github.com/repos/LlotdBTZ/MS-Dev-Console/releases/latest), please ensure a production release exists: HttpError: 404 \n"set-cookie": "secret"'));
  assert.match(s.message, /no published release/);
  assert.doesNotMatch(s.message, /gh |GitHub CLI|account/);
  assert.doesNotMatch(s.message, /api\.github\.com|set-cookie|secret/);
  const t = new UpdateState({ current: '3.7.17', supported: true });
  t.failed(new Error('Unable to find latest version on GitHub, please ensure a production release exists'));
  assert.equal(t.message, s.message, 'the text-only form reads the same');
});

// The update download sends the gh token to api.github.com, and GitHub answers
// a release asset request with a redirect to another host
// (release-assets.githubusercontent.com on 2026-11-30). The token must not
// follow it. builder-util-runtime 9.7.0 strips credential headers on any
// cross-origin redirect (GHSA-p2f4-r6v6-j797); 9.3.1, which electron-builder
// still brings in at build time, strips them only for amazonaws.com. This
// resolves the copy electron-updater itself loads, which is the one that
// ships, so a dependency change that lands the updater on the old copy fails
// here.
function updaterHttpExecutor() {
  const path = require('path');
  const from = path.dirname(require.resolve('electron-updater'));
  return require(require.resolve('builder-util-runtime', { paths: [from] })).HttpExecutor;
}

function assetRequest() {
  return {
    protocol: 'https:',
    hostname: 'api.github.com',
    path: '/repos/contoso/app/releases/assets/1',
    headers: { authorization: 'token ' + TOKEN, accept: 'application/octet-stream' },
  };
}

test('the update token is dropped on a redirect to another host', () => {
  const HttpExecutor = updaterHttpExecutor();
  const next = HttpExecutor.prepareRedirectUrlOptions('https://release-assets.githubusercontent.com/github-production-release-asset/1?sig=x&jwt=y', assetRequest());
  assert.equal(next.hostname, 'release-assets.githubusercontent.com');
  const names = Object.keys(next.headers).map((k) => k.toLowerCase());
  assert.ok(!names.includes('authorization'), 'authorization followed the redirect');
  assert.ok(!JSON.stringify(next.headers).includes(TOKEN));
});

test('the update token is kept on a redirect within api.github.com', () => {
  const HttpExecutor = updaterHttpExecutor();
  const next = HttpExecutor.prepareRedirectUrlOptions('https://api.github.com/repositories/2/releases/assets/1', assetRequest());
  assert.equal(next.headers.authorization, 'token ' + TOKEN);
});
