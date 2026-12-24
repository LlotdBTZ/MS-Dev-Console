// The guard over the operator's own AWS and Google Cloud credential stores
// (src/operator-stores.js): which stores count as present, the gate's file
// fence and command refusals while they are, nothing at all while they are
// not, and the once-per-store notice.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const stores = require('../../src/operator-stores');
const { Assistant } = require('../../src/assistant');

const C = (n) => 'mcp__cockpit__' + n;

// A scratch home with the three folders the stores live under. Nothing in it
// is a real credential.
function scratchHome(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-stores-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { USERPROFILE: path.join(root, 'home'), LOCALAPPDATA: path.join(root, 'local'), APPDATA: path.join(root, 'roaming') };
  for (const d of Object.values(env)) fs.mkdirSync(d, { recursive: true });
  const put = (rel, text = 'placeholder') => {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
    return p;
  };
  return { root, env, put };
}

test('a store counts only when it holds something', (t) => {
  const h = scratchHome(t);
  fs.mkdirSync(path.join(h.env.USERPROFILE, '.aws'));
  // The Windows layout (AppData), whichever OS runs the test; the macOS and
  // Linux layout is tested below.
  let st = stores.present(h.env, fs, 'win32');
  assert.deepEqual(st.stores, [], 'an empty .aws folder is no store');
  h.put('home/.aws/config');
  st = stores.present(h.env, fs, 'win32');
  assert.deepEqual(st.stores.map((s) => s.id), ['aws']);
  assert.equal(st.ssoCache, false);
  h.put('home/.aws/sso/cache/token.json');
  h.put('home/.boto');
  h.put('local/AWSToolkit/RegisteredAccounts.json');
  h.put('roaming/gcloud/credentials.db');
  st = stores.present(h.env, fs, 'win32');
  // The SSO cache is a store of its own, so a token appearing in a .aws folder
  // the operator was already told about is told about too.
  assert.deepEqual(st.stores.map((s) => s.id).sort(), ['aws', 'aws-dotnet', 'aws-sso', 'boto', 'gcloud']);
  assert.equal(st.ssoCache, true);
  assert.equal(st.dotnetStore, true);
  assert.deepEqual(stores.present({}, fs), { stores: [], ssoCache: false, dotnetStore: false });
});

test('AWS Tools for PowerShell is recognised by its modules and credential cmdlets', () => {
  for (const c of ['Import-Module AWS.Tools.S3', 'Install-Module AWSPowerShell.NetCore', 'Get-AWSCredential -ListProfileDetail', 'Get-AWSCredentials -ListProfileDetail', 'Clear-AWSCredentials', 'Set-AWSCredential -ProfileName x', 'Initialize-AWSDefaultConfiguration']) {
    assert.equal(stores.namesAwsPowerShell(c), true, c);
  }
  for (const c of ['Get-Mailbox', 'Get-Content aws-notes.txt', 'Write-Output "AWS"', '']) assert.equal(stores.namesAwsPowerShell(c), false, c);
});

test('the notice comes once per store, and again for one that comes back', () => {
  assert.deepEqual(stores.noticeDecision(undefined, ['aws']), { tell: ['aws'], remember: ['aws'] });
  assert.deepEqual(stores.noticeDecision(['aws'], ['aws']), { tell: [], remember: ['aws'] });
  assert.deepEqual(stores.noticeDecision(['aws'], ['aws', 'gcloud']), { tell: ['gcloud'], remember: ['aws', 'gcloud'] });
  assert.deepEqual(stores.noticeDecision(['aws'], []), { tell: [], remember: [] });
  assert.deepEqual(stores.noticeDecision([], ['aws']), { tell: ['aws'], remember: ['aws'] });
  assert.match(stores.noticeText([{ label: 'X store' }]), /X store[\s\S]*guard, not a wall/);
});

// platform: which OS's store layout the gate looks for. The Windows tests use
// 'win32' on every OS; Assistant.storePlatform stands in for process.platform.
function gateFor(t, env, platform = 'win32') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-stores-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const profile = { id: 'pm', name: 'Tenant', cloud: 'commercial', tenant: 'contoso', workspace: ws };
  const store = { data: { profiles: [profile], activeCloud: 'commercial', mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  const a = new Assistant({ store, dataDir: dir, userDataDir: path.join(dir, 'ud'), cloudName: (c) => c });
  a.storeEnv = env;
  a.storePlatform = platform;
  const handlers = { onApprovalRequest: (d) => setImmediate(() => a.resolveApproval(d.id, false)), onText() {}, onTool() {}, onStatus() {} };
  const gate = a._canUseTool(profile, handlers, 'auto', new Set(), false, 'claude');
  return (name, input) => gate(name, input, { toolUseID: 't1' });
}

const refusedAs = (r, text) => r && r.behavior === 'deny' && r.message === text;

test('with no store on the computer, nothing is refused on its account', async (t) => {
  const h = scratchHome(t);
  const call = gateFor(t, h.env);
  for (const [name, input] of [['Bash', { command: 'aws s3 ls' }], [C('ps_run'), { command: 'Import-Module AWS.Tools.S3' }]]) {
    const r = await call(name, input);
    assert.ok(!refusedAs(r, stores.REFUSED.awsCli) && !refusedAs(r, stores.REFUSED.awsPowerShell), name);
  }
  const read = await call('Read', { file_path: path.join(h.env.USERPROFILE, '.aws', 'credentials') });
  assert.ok(!(read.behavior === 'deny' && /own cloud credentials/.test(read.message)));
});

test('while the stores exist, file tools cannot open them and the aws CLI and AWS PowerShell are refused', async (t) => {
  const h = scratchHome(t);
  const creds = h.put('home/.aws/credentials');
  h.put('home/.aws/sso/cache/token.json');
  h.put('local/AWSToolkit/RegisteredAccounts.json');
  const adc = h.put('roaming/gcloud/application_default_credentials.json');
  const call = gateFor(t, h.env);
  for (const file of [creds, adc]) {
    const r = await call('Read', { file_path: file });
    assert.equal(r.behavior, 'deny', file);
    assert.match(r.message, /own cloud credentials/, file);
  }
  // A search rooted above a store would walk it.
  const grep = await call('Grep', { pattern: 'aws_secret', path: h.env.USERPROFILE });
  assert.equal(grep.behavior, 'deny');
  for (const command of ['aws s3 ls', 'cmd /c aws sts get-caller-identity', 'C:\\tools\\aws.exe configure list', 'echo x && aws sso login']) {
    assert.ok(refusedAs(await call('Bash', { command }), stores.REFUSED.awsCli), command);
  }
  // A mention runs nothing.
  for (const command of ['echo aws', 'git add infra/aws/main.tf', 'ls aws']) {
    assert.ok(!refusedAs(await call('Bash', { command }), stores.REFUSED.awsCli), command);
  }
  assert.ok(refusedAs(await call(C('ps_run'), { command: 'Import-Module AWS.Tools.S3; Get-S3Bucket' }), stores.REFUSED.awsPowerShell));
  assert.ok(refusedAs(await call(C('workspace_run'), { command: 'aws ec2 describe-instances' }), stores.REFUSED.awsCli));
});

test('a store path written with ~ or an environment variable is fenced too, in every shell', async (t) => {
  const h = scratchHome(t);
  h.put('home/.aws/credentials');
  h.put('roaming/gcloud/credentials.db');
  const call = gateFor(t, h.env);
  const cases = [
    ['Read', { file_path: '~/.aws/credentials' }],
    ['Read', { file_path: '%USERPROFILE%\\.aws\\credentials' }],
    ['Glob', { pattern: '~/.aws/*' }],
    ['Bash', { command: 'cat ~/.aws/credentials' }],
    ['Bash', { command: 'cat $HOME/.aws/credentials' }],
    ['PowerShell', { command: 'Get-Content $env:USERPROFILE\\.aws\\credentials' }],
    [C('ps_run'), { command: 'Get-Content $env:APPDATA\\gcloud\\credentials.db' }],
    [C('workspace_run'), { command: 'type %APPDATA%\\gcloud\\credentials.db' }],
  ];
  for (const [name, input] of cases) {
    const r = await call(name, input);
    assert.equal(r.behavior, 'deny', name + ' ' + JSON.stringify(input));
    assert.match(r.message, /own cloud credentials/, name + ' ' + JSON.stringify(input));
  }
  // ~ in the middle of a name, or another user's ~, is not the home folder.
  const other = await call('Read', { file_path: 'notes~/.aws/credentials' });
  assert.ok(!(other.behavior === 'deny' && /own cloud credentials/.test(other.message)));
});

test('AWS PowerShell is refused while only the SSO cache is there, since the .NET SDK reuses it', async (t) => {
  const h = scratchHome(t);
  h.put('home/.aws/sso/cache/token.json');
  const call = gateFor(t, h.env);
  assert.ok(refusedAs(await call(C('ps_run'), { command: 'Import-Module AWS.Tools.S3; Get-S3Bucket -ProfileName x' }), stores.REFUSED.awsPowerShell));
});

test('a home reference with .. cannot climb from the workspace into another tenant\'s', async (t) => {
  // The Claude CLI's file tools expand only ~, so "%USERPROFILE%/../../ws2/x"
  // is a folder named %USERPROFILE% inside the workspace, and the .. segments
  // climb into the sibling workspace. Judging only the expanded spelling let it
  // through (security review of this branch); both spellings are judged now.
  const h = scratchHome(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-stores-climb-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ws = path.join(dir, 'ws');
  const ws2 = path.join(dir, 'ws2');
  for (const d of [ws, ws2]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(ws2, 'secret.txt'), 'placeholder');
  const p1 = { id: 'p1', name: 'One', cloud: 'commercial', tenant: 'contoso', workspace: ws };
  const p2 = { id: 'p2', name: 'Two', cloud: 'commercial', tenant: 'fabrikam', workspace: ws2 };
  const store = { data: { profiles: [p1, p2], activeCloud: 'commercial', mailboxes: [] }, save() {}, flush() {}, activeProfile: () => p1 };
  const a = new Assistant({ store, dataDir: dir, userDataDir: path.join(dir, 'ud'), cloudName: (c) => c });
  a.storeEnv = h.env;
  const handlers = { onApprovalRequest: (d) => setImmediate(() => a.resolveApproval(d.id, false)), onText() {}, onTool() {}, onStatus() {} };
  for (const mode of ['approve', 'auto']) {
    const gate = a._canUseTool(p1, handlers, mode, new Set(), false, 'claude');
    for (const prefix of ['%USERPROFILE%', '%APPDATA%', '%LOCALAPPDATA%', '$HOME', '$env:USERPROFILE', '${env:APPDATA}']) {
      const rel = prefix + '/../../ws2/secret.txt';
      for (const [name, input] of [['Read', { file_path: rel }], ['Write', { file_path: rel, content: 'x' }], ['Grep', { pattern: 'x', path: prefix + '/../../ws2' }]]) {
        const r = await gate(name, input, { toolUseID: 't1' });
        assert.equal(r.behavior, 'deny', `${mode} ${name} ${rel}`);
        assert.match(r.message, /private data/, `${mode} ${name} ${rel}`);
      }
    }
  }
});

test('macOS and Linux: gcloud is in ~/.config/gcloud (or CLOUDSDK_CONFIG) and there is no AWS .NET store', () => {
  const env = { HOME: path.join(os.tmpdir(), 'h'), LOCALAPPDATA: 'ignored', APPDATA: 'ignored' };
  for (const platform of ['darwin', 'linux']) {
    const list = stores.storeList(env, platform);
    assert.deepEqual(list.map((s) => s.id).sort(), ['aws', 'boto', 'gcloud']);
    assert.equal(list.find((s) => s.id === 'gcloud').path, path.join(env.HOME, '.config', 'gcloud'));
  }
  const moved = stores.storeList({ ...env, CLOUDSDK_CONFIG: path.join(os.tmpdir(), 'gc') }, 'linux');
  assert.equal(moved.find((s) => s.id === 'gcloud').path, path.join(os.tmpdir(), 'gc'));
});

test('Windows keeps its AppData stores', () => {
  const env = { USERPROFILE: 'C:\\Users\\a', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local', APPDATA: 'C:\\Users\\a\\AppData\\Roaming' };
  assert.deepEqual(stores.storeList(env, 'win32').map((s) => s.id).sort(), ['aws', 'aws-dotnet', 'boto', 'gcloud']);
});

test('macOS and Linux: ~/.config/gcloud and ~/.aws are fenced, by path and by ~', async (t) => {
  const h = scratchHome(t);
  const env = { HOME: h.env.USERPROFILE };
  const creds = h.put('home/.aws/credentials');
  const adc = h.put('home/.config/gcloud/application_default_credentials.json');
  for (const platform of ['darwin', 'linux']) {
    const call = gateFor(t, env, platform);
    const cases = [
      ['Read', { file_path: creds }],
      ['Read', { file_path: adc }],
      ['Read', { file_path: '~/.config/gcloud/application_default_credentials.json' }],
      ['Bash', { command: 'cat $HOME/.config/gcloud/application_default_credentials.json' }],
    ];
    for (const [name, input] of cases) {
      const r = await call(name, input);
      assert.equal(r.behavior, 'deny', platform + ' ' + name + ' ' + JSON.stringify(input));
      assert.match(r.message, /own cloud credentials/, platform + ' ' + JSON.stringify(input));
    }
  }
});
