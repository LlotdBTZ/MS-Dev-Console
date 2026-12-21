// AWS and Google Cloud credential isolation (src/cloud-cli-env.js). No agent
// child process, PowerShell session or terminal may inherit the operator's own
// AWS or Google Cloud configuration; each profile's processes are pointed at
// folders of its own, which hold nothing until that profile signs in.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const cloudCliEnv = require('../../src/cloud-cli-env');
const { terminalEnv } = require('../../src/terminals');
const { PowerShellBridge } = require('../../src/powershell');
const { Assistant } = require('../../src/assistant');

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-cloudcli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Sets fake operator variables for one test and puts the real ones back.
function withOperatorVars(t, vars) {
  const before = {};
  for (const [k, v] of Object.entries(vars)) { before[k] = process.env[k]; process.env[k] = v; }
  t.after(() => {
    for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
}

const OPERATOR = {
  AWS_ACCESS_KEY_ID: 'AKIA-not-a-real-key',
  AWS_SECRET_ACCESS_KEY: 'not-a-real-secret',
  AWS_PROFILE: 'operator',
  GOOGLE_APPLICATION_CREDENTIALS: 'C:\\operator\\key.json',
  CLOUDSDK_CORE_ACCOUNT: 'operator@contoso.example',
  GCLOUD_PROJECT: 'operator-project',
  BOTO_CONFIG: 'C:\\operator\\.boto',
};

// No operator value survives: each of their variables is either gone or, for
// the ones isolate names itself (GOOGLE_APPLICATION_CREDENTIALS, BOTO_CONFIG),
// holds the profile's own path instead.
function noOperatorValue(env, label) {
  for (const [name, value] of Object.entries(OPERATOR)) assert.notEqual(env[name], value, `${label}: ${name}`);
}

test('the operator\'s AWS and Google Cloud variables are recognised, and nothing else', () => {
  for (const name of [...Object.keys(OPERATOR), 'aws_session_token', 'AWS_CONTAINER_CREDENTIALS_FULL_URI', 'CLOUDSDK_CONFIG', 'GOOGLE_OAUTH_ACCESS_TOKEN', 'BOTO_PATH', 'NO_GCE_CHECK']) {
    assert.equal(cloudCliEnv.isOperatorCloudVar(name), true, name);
  }
  for (const name of ['PATH', 'HOME', 'AZURE_CONFIG_DIR', 'AWSOME', 'GOOGLE', 'GOOGLEDRIVE', 'APPDATA', '', undefined]) {
    assert.equal(cloudCliEnv.isOperatorCloudVar(name), false, String(name));
  }
});

test('a profile\'s folders are its own, and no id climbs out of them', () => {
  assert.equal(cloudCliEnv.profileDirs('', 'p1'), null);
  const d = cloudCliEnv.profileDirs('C:\\ud', 'p1');
  assert.equal(d.base, path.join('C:\\ud', 'cloud-cli', 'p1'));
  assert.equal(d.aws, path.join(d.base, 'aws'));
  assert.equal(d.gcloud, path.join(d.base, 'gcloud'));
  // No profile gets a name no profile id can have, so a profile called 'none'
  // shares nothing with processes that serve no profile.
  assert.equal(cloudCliEnv.folderId(null), cloudCliEnv.NO_PROFILE);
  assert.equal(cloudCliEnv.folderId('none'), 'none');
  assert.equal(cloudCliEnv.profileDirs('C:\\ud', 'p1', { terminal: true }).base, path.join('C:\\ud', 'cloud-cli-terminal', 'p1'));
  for (const bad of ['..\\x', '../x', 'a/b', 'C:', 'x'.repeat(200)]) {
    const id = cloudCliEnv.folderId(bad);
    assert.match(id, /^h[0-9a-f]{32}$/, bad);
    assert.equal(path.dirname(cloudCliEnv.profileDirs('C:\\ud', bad).base), path.join('C:\\ud', 'cloud-cli'), bad);
  }
});

test('isolate drops the operator\'s variables and points both CLIs at the profile', () => {
  const dirs = cloudCliEnv.profileDirs('C:\\ud', 'p1');
  const env = cloudCliEnv.isolate({ PATH: 'x', ...OPERATOR }, dirs, 'C:\\tmp');
  noOperatorValue(env, 'env');
  assert.equal(env.PATH, 'x');
  assert.equal(env.AWS_CONFIG_FILE, path.join(dirs.aws, 'config'));
  assert.equal(env.AWS_SHARED_CREDENTIALS_FILE, path.join(dirs.aws, 'credentials'));
  assert.equal(env.CLOUDSDK_CONFIG, dirs.gcloud);
  // Named, not unset: unset, Google's libraries and gsutil read the operator's
  // %APPDATA%\gcloud ADC file and ~/.boto.
  assert.equal(env.GOOGLE_APPLICATION_CREDENTIALS, path.join(dirs.gcloud, 'application_default_credentials.json'));
  assert.equal(env.BOTO_CONFIG, path.join(dirs.gcloud, 'boto'));
  assert.equal(env.BOTO_PATH, path.join(dirs.gcloud, 'boto'));
  assert.equal(env.AWS_EC2_METADATA_DISABLED, 'true');
  assert.equal(env.CLOUDSDK_CORE_CHECK_GCE_METADATA, 'false');
  assert.equal(env.NO_GCE_CHECK, 'true');
  // With no folders it still points somewhere empty, never the CLIs' defaults.
  const none = cloudCliEnv.isolate({ ...OPERATOR }, null, 'C:\\tmp');
  assert.ok(none.CLOUDSDK_CONFIG.startsWith(path.join('C:\\tmp', 'flightdeck-cloud-none')));
  assert.ok(none.AWS_CONFIG_FILE.startsWith(path.join('C:\\tmp', 'flightdeck-cloud-none')));
});

test('deleting a profile removes its own folders, agents\' and terminals\', and nothing shared', () => {
  const removed = [];
  const fake = { rmSync: (p) => removed.push(p) };
  assert.equal(cloudCliEnv.removeProfileDirs('C:\\ud', 'p1', fake), true);
  assert.deepEqual(removed, [path.join('C:\\ud', 'cloud-cli', 'p1'), path.join('C:\\ud', 'cloud-cli-terminal', 'p1')]);
  // A hashed id's folders are that profile's own, and go with it.
  removed.length = 0;
  assert.equal(cloudCliEnv.removeProfileDirs('C:\\ud', 'contoso.tenant', fake), true);
  assert.deepEqual(removed.map((p) => path.basename(p)), [cloudCliEnv.folderId('contoso.tenant'), cloudCliEnv.folderId('contoso.tenant')]);
  assert.ok(removed.every((p) => [path.join('C:\\ud', 'cloud-cli'), path.join('C:\\ud', 'cloud-cli-terminal')].includes(path.dirname(p))));
  // No profile id: the shared folder stays.
  removed.length = 0;
  for (const bad of ['', null, undefined]) assert.equal(cloudCliEnv.removeProfileDirs('C:\\ud', bad, fake), null, String(bad));
  assert.equal(removed.length, 0);
  assert.equal(cloudCliEnv.removeProfileDirs('C:\\ud', 'p1', { rmSync: () => { throw new Error('busy'); } }), false);
});

function assistantIn(dir) {
  const store = { data: { profiles: [], mailboxes: [] }, save() {}, flush() {} };
  return new Assistant({
    store, dataDir: path.join(dir, 'data'), userDataDir: path.join(dir, 'ud'), cloudName: (c) => c,
    azureProfileEnv: (p) => ({ env: { AZURE_CONFIG_DIR: path.join(dir, 'ud', 'azure-cli', p.id) } }),
  });
}

test('every agent process environment drops the operator\'s cloud identity, on every kind of profile', (t) => {
  withOperatorVars(t, OPERATOR);
  const dir = tmp(t);
  const a = assistantIn(dir);
  const profiles = [
    { id: 'pm', cloud: 'commercial', tenant: 'contoso' },
    { id: 'pa', cloud: 'aws' },
    { id: 'pk', kind: 'playbook', cloud: 'commercial' },
    null,
  ];
  for (const profile of profiles) {
    const label = profile ? profile.id : 'null';
    for (const env of [a._profileProcessEnv(profile), a._azureProcessEnv({ env: {} }, profile)]) {
      noOperatorValue(env, label);
      const own = path.join(dir, 'ud', 'cloud-cli', profile ? profile.id : cloudCliEnv.NO_PROFILE);
      assert.equal(env.CLOUDSDK_CONFIG, path.join(own, 'gcloud'), label);
      assert.equal(env.AWS_CONFIG_FILE, path.join(own, 'aws', 'config'), label);
      assert.ok(env.GOOGLE_APPLICATION_CREDENTIALS.startsWith(path.join(own, 'gcloud')), label);
      assert.ok(env.BOTO_CONFIG.startsWith(path.join(own, 'gcloud')), label);
      // Made, so the CLIs find a folder rather than falling back.
      assert.ok(fs.existsSync(path.join(own, 'aws')) && fs.existsSync(path.join(own, 'gcloud')), label);
    }
  }
});

test('a terminal gets the profile\'s folders, and one without them is refused', (t) => {
  withOperatorVars(t, OPERATOR);
  const dir = tmp(t);
  const a = assistantIn(dir);
  const profile = { id: 'pm', cloud: 'commercial', tenant: 'contoso' };
  const { env, error } = terminalEnv(a._profileProcessEnv(profile), { profile });
  assert.equal(error, undefined);
  noOperatorValue(env, 'env');
  assert.equal(env.CLOUDSDK_CONFIG, path.join(dir, 'ud', 'cloud-cli', 'pm', 'gcloud'));
  // A workspace profile's terminal gets its own folders, never the agent's:
  // the Playbook author keeps Bash on Auto-run.
  const ws = { id: 'playbooks', kind: 'playbook', cloud: 'commercial' };
  const termDirs = cloudCliEnv.profileDirs(path.join(dir, 'ud'), ws.id, { terminal: true });
  const wsEnv = terminalEnv(a._profileProcessEnv(ws), { profile: ws, ownAzureDir: () => 'C:/data/azure-terminal/playbooks', ownCloudDirs: () => termDirs }).env;
  assert.equal(wsEnv.CLOUDSDK_CONFIG, termDirs.gcloud);
  assert.equal(wsEnv.AWS_CONFIG_FILE, path.join(termDirs.aws, 'config'));
  assert.ok(wsEnv.GOOGLE_APPLICATION_CREDENTIALS.startsWith(termDirs.gcloud));
  assert.notEqual(a._profileProcessEnv(ws).CLOUDSDK_CONFIG, wsEnv.CLOUDSDK_CONFIG);
  assert.match(terminalEnv(a._profileProcessEnv(ws), { profile: ws, ownAzureDir: () => 'C:/data/azure-terminal/playbooks', ownCloudDirs: () => null }).error || '', /terminal AWS and Google Cloud/);
  const base = { Path: 'C:/Windows', AZURE_CONFIG_DIR: 'C:/data/azure-cli/p1', AWS_CONFIG_FILE: 'a', AWS_SHARED_CREDENTIALS_FILE: 'b', CLOUDSDK_CONFIG: 'c', GOOGLE_APPLICATION_CREDENTIALS: 'd', BOTO_CONFIG: 'e' };
  assert.ok(terminalEnv(base).env);
  for (const missing of ['AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE', 'CLOUDSDK_CONFIG', 'GOOGLE_APPLICATION_CREDENTIALS', 'BOTO_CONFIG']) {
    const b = { ...base };
    delete b[missing];
    assert.match(terminalEnv(b).error || '', /AWS and Google Cloud/, missing);
  }
});

test('a PowerShell session with no environment for its profile is refused, not started with the operator\'s', async () => {
  const asked = [];
  const bridge = new PowerShellBridge({ auth: null, store: null, cloudName: (c) => c, envFor: (id) => { asked.push(id); return null; } });
  bridge._exe = 'pwsh.exe'; // found, so the refusal is the environment's, not a missing pwsh
  const out = await bridge.run('p1', 'Get-Date');
  assert.deepEqual(asked, ['p1']);
  assert.match(out, /environment could not be prepared/);
});
