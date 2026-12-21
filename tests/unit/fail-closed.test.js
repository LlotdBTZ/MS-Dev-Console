// Failures that must leave things in the SAFE state, not the convenient one:
// an agent's shell that cannot be pointed at its own Azure sign-in must not
// fall back to the operator's, and a sign-out list that cannot be read must
// not be taken to mean nobody is signed out.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// graph-auth requires electron for BrowserWindow and safeStorage. Neither is
// used on the paths tested here except safeStorage, which is stubbed with a
// reversible "encryption" so the token file round-trips.
const electronPath = require.resolve('electron');
require.cache[electronPath] = {
  id: electronPath, filename: electronPath, loaded: true,
  exports: {
    BrowserWindow: class {},
    // The async API only, as src/secret-box.js uses it: a call to a sync
    // method (removed in Electron 46) fails here.
    safeStorage: {
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async (s) => Buffer.from('enc:' + s),
      decryptStringAsync: async (b) => {
        const s = b.toString();
        if (!s.startsWith('enc:')) throw new Error('bad');
        return { result: s.slice(4), shouldReEncrypt: false };
      },
    },
  },
};

const { Assistant } = require('../../src/assistant');
const { GraphAuth } = require('../../src/graph-auth');

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-fc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function assistantWith(dir, azureProfileEnv) {
  const store = { data: { profiles: [], mailboxes: [] }, save() {}, flush() {} };
  return new Assistant({ store, dataDir: dir, userDataDir: dir, cloudName: (c) => c, azureProfileEnv });
}

test('a tenant agent whose Azure folder cannot be resolved gets an empty one, never the operator\'s', (t) => {
  const dir = tmp(t);
  const prev = process.env.AZURE_CONFIG_DIR;
  process.env.AZURE_CONFIG_DIR = path.join(dir, 'operator-azure');
  t.after(() => { if (prev === undefined) delete process.env.AZURE_CONFIG_DIR; else process.env.AZURE_CONFIG_DIR = prev; });
  const profile = { id: 'p1', cloud: 'commercial', tenant: 'contoso' };
  const none = path.join(dir, 'azure-none', 'p1');

  const threw = assistantWith(dir, () => { throw new Error('mkdir refused'); })._profileProcessEnv(profile);
  assert.equal(threw.AZURE_CONFIG_DIR, none);

  const empty = assistantWith(dir, () => null)._profileProcessEnv(profile);
  assert.equal(empty.AZURE_CONFIG_DIR, none);

  // Each profile its own empty folder: a sign-in one agent makes there must
  // not reach another profile's agent.
  const other = assistantWith(dir, () => null)._profileProcessEnv({ id: 'p2', cloud: 'commercial', tenant: 'contoso' });
  assert.notEqual(other.AZURE_CONFIG_DIR, none);
  const kinded = assistantWith(dir, () => null)._profileProcessEnv({ id: 'pk', kind: 'playbook' });
  assert.equal(kinded.AZURE_CONFIG_DIR, path.join(dir, 'azure-none', 'pk'));

  const own = path.join(dir, 'profile-azure');
  const ok = assistantWith(dir, () => ({ env: { AZURE_CONFIG_DIR: own } }))._profileProcessEnv(profile);
  assert.equal(ok.AZURE_CONFIG_DIR, own);
});

test('an unreadable sign-out list latches every connection holding a saved sign-in', (t) => {
  const dir = tmp(t);
  const persistPath = path.join(dir, 'tokens.json');
  fs.writeFileSync(persistPath, JSON.stringify({ 'pA:graph:client': Buffer.from('enc:rt').toString('base64') }));
  fs.writeFileSync(persistPath + '.signedout.json', '{ truncated');
  const auth = new GraphAuth({ persistPath });
  assert.equal(auth.isSignedOut('pA'), true);
  assert.equal(auth.isSignedOut('pB'), false);
  // The damaged list was kept for a person to look at, and a good one written.
  assert.ok(fs.readdirSync(dir).some((f) => f.includes('.corrupt-')));
  assert.deepEqual(JSON.parse(fs.readFileSync(persistPath + '.signedout.json', 'utf8')), ['pA']);
});

test('a missing sign-out list means nobody is signed out', (t) => {
  const dir = tmp(t);
  const persistPath = path.join(dir, 'tokens.json');
  fs.writeFileSync(persistPath, JSON.stringify({ 'pA:graph:client': Buffer.from('enc:rt').toString('base64') }));
  const auth = new GraphAuth({ persistPath });
  assert.equal(auth.isSignedOut('pA'), false);
});

test('an unreadable token file is set aside, not overwritten by the next save', (t) => {
  const dir = tmp(t);
  const persistPath = path.join(dir, 'tokens.json');
  fs.writeFileSync(persistPath, '{ truncated');
  const auth = new GraphAuth({ persistPath });
  assert.deepEqual(auth.persisted, {});
  assert.equal(fs.existsSync(persistPath), false);
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('tokens.corrupt-')));
});

test('signOut reports when the latch could not be written', (t) => {
  const dir = tmp(t);
  const persistPath = path.join(dir, 'tokens.json');
  const auth = new GraphAuth({ persistPath });
  assert.equal(auth.signOut('pA').persisted, true);
  // A directory where the file should be makes the write fail.
  fs.rmSync(persistPath + '.signedout.json');
  fs.mkdirSync(persistPath + '.signedout.json');
  const res = auth.signOut('pB');
  assert.equal(res.persisted, false);
  assert.equal(auth.isSignedOut('pB'), true);
});

test('only a real sign-in failure from Codex forfeits the thread', () => {
  for (const t of ['Not logged in. Run codex login', 'error: not authenticated', 'Please sign in to continue', 'refresh token expired']) {
    assert.equal(Assistant.isCodexSignInFailure(t), true, t);
  }
  for (const t of ['authority host unreachable', 'MCP server returned 401 Unauthorized', 'OAuth discovery failed', 'stream disconnected']) {
    assert.equal(Assistant.isCodexSignInFailure(t), false, t);
  }
});

test('no terminal runs in an agent\'s empty Azure folder, shared or per profile', () => {
  const { terminalEnv } = require('../../src/terminals');
  // With the AWS and gcloud folders the base always carries, so only the
  // Azure folder decides here.
  const base = { Path: 'C:/Windows', AWS_CONFIG_FILE: 'C:/data/cloud-cli/p1/aws/config', AWS_SHARED_CREDENTIALS_FILE: 'C:/data/cloud-cli/p1/aws/credentials', CLOUDSDK_CONFIG: 'C:/data/cloud-cli/p1/gcloud', GOOGLE_APPLICATION_CREDENTIALS: 'C:/data/cloud-cli/p1/gcloud/adc.json', BOTO_CONFIG: 'C:/data/cloud-cli/p1/gcloud/boto' };
  assert.ok(terminalEnv({ ...base, AZURE_CONFIG_DIR: 'C:/data/azure-none' }).error);
  assert.ok(terminalEnv({ ...base, AZURE_CONFIG_DIR: 'C:/data/azure-none/p1' }).error);
  assert.ok(terminalEnv({ ...base, AZURE_CONFIG_DIR: 'C:/data/azure-cli/p1' }).env);
});

test('a dead PowerShell session says why, without echoing a token', () => {
  const { lastErrorLine } = require('../../src/powershell');
  const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl';
  assert.equal(lastErrorLine('\nFile cannot be loaded because running scripts is disabled.\n'), 'File cannot be loaded because running scripts is disabled.');
  const said = lastErrorLine('Unexpected token in: {"token":"' + jwt + '"}');
  assert.doesNotMatch(said, /eyJ/);
  assert.equal(lastErrorLine(''), '');
});
