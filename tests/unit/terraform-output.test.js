// terraform_run output and arguments (src/terraform-output.js and
// Assistant._terraformRun): long output leads with Terraform's result, fmt and
// validate need no Azure sign-in, plan and apply wait on a lock by default.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tfo = require('../../src/terraform-output');
const { Assistant } = require('../../src/assistant');

// A long plan, shaped as Terraform prints it with -no-color: diffs first, the
// totals at the end.
function longPlan(n = 400) {
  const diffs = [];
  for (let i = 0; i < n; i++) diffs.push(`  # azurerm_resource_group.rg[${i}] will be created\n  + resource "azurerm_resource_group" "rg" {\n      + location = "usgovvirginia"\n      + name     = "rg-app-prod-usgovvirg-${i}"\n    }\n`);
  return 'Terraform will perform the following actions:\n\n' + diffs.join('\n') + `\nPlan: ${n} to add, 0 to change, 0 to destroy.\n`;
}

test('a long plan leads with its totals, and keeps its beginning and end within the limit', () => {
  const text = longPlan();
  assert.ok(text.length > tfo.TERRAFORM_MAX);
  const out = tfo.shape(text);
  assert.ok(out.length <= tfo.TERRAFORM_MAX + 200, String(out.length));
  assert.match(out, /^\[Terraform output was \d+ characters\. Its result comes first/);
  assert.match(out, /Result:\nPlan: 400 to add, 0 to change, 0 to destroy\./);
  assert.match(out, /--- output ---\nTerraform will perform the following actions:/);
  assert.match(out, /characters left out of the middle/);
  assert.match(out, /Plan: 400 to add, 0 to change, 0 to destroy\.\n?$/);
});

test('error blocks are pulled to the front, boxed or not', () => {
  const boxed = longPlan(300) + '\n╷\n│ Error: creating Resource Group "rg-x": unexpected status 403\n│ \n│   with azurerm_resource_group.rg[3],\n│   on main.tf line 12\n╵\n';
  const out = tfo.shape(boxed);
  assert.match(out, /Errors:\nError: creating Resource Group "rg-x": unexpected status 403\n\n {2}with azurerm_resource_group\.rg\[3\],\n {2}on main\.tf line 12/);
  const bare = 'x'.repeat(20000) + '\nError: Unsupported argument\n\n  on main.tf line 4:\n   4:   foo = 1\n\nAn argument named "foo" is not expected here.\n\n\nmore';
  const blocks = tfo.errorBlocks(bare);
  assert.equal(blocks.length, 1);
  assert.match(blocks[0], /^Error: Unsupported argument[\s\S]*not expected here\.$/);
  assert.match(tfo.shape(bare), /Result: no summary line or error was found|Errors:\nError: Unsupported argument/);
});

test('output that fits is returned as it came; headTail counts what it leaves out', () => {
  assert.equal(tfo.shape('Plan: 1 to add, 0 to change, 0 to destroy.'), 'Plan: 1 to add, 0 to change, 0 to destroy.');
  const s = 'a'.repeat(500) + 'b'.repeat(500);
  const cut = tfo.headTail(s, 100, 10);
  assert.ok(cut.length <= 100 && cut.length >= 95, 'the marker counts toward the limit: ' + cut.length);
  assert.match(cut, /^a{10}\n\.\.\.\[\d+ characters left out of the middle\]\.\.\.\nb+$/);
  assert.ok(tfo.headTail('x'.repeat(20000), 16000).length <= 16000);
  assert.equal(tfo.headTail('short', 20), 'short');
  assert.deepEqual(tfo.summaryLines('noise\nApply complete! Resources: 2 added, 0 changed, 0 destroyed.\n'), ['Apply complete! Resources: 2 added, 0 changed, 0 destroyed.']);
});

// The tool as a tenant agent has it, with terraform and the sign-in stubbed.
function terraformTool(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-tf-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(path.join(ws, 'tf'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'tf', 'main.tf'), '');
  const profile = { id: 'p-tenant', name: 'tenant', cloud: 'commercial', tenant: 'contoso', workspace: ws };
  const store = { data: { profiles: [profile], activeCloud: 'commercial', mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  const a = new Assistant({ store, dataDir: dir, userDataDir: dir, cloudName: (c) => c });
  const runs = [];
  let signIns = 0;
  let reply = { err: null, stdout: 'ok', stderr: '' };
  a.terraformAuth = async () => { signIns++; return { ok: true, env: { AZURE_CONFIG_DIR: path.join(dir, 'az') } }; };
  a._execTerraform = async (argv, opts) => { runs.push({ argv, opts }); return reply; };
  // Never the real binary: the machine running the tests may not have one.
  a._terraformChecksCache = async () => true;
  return { a, profile, tf: path.join(ws, 'tf'), runs, signIns: () => signIns, setReply: (r) => { reply = r; } };
}

test('fmt and validate run without asking for the Azure sign-in; plan does', async (t) => {
  const { a, profile, tf, runs, signIns } = terraformTool(t);
  for (const action of ['fmt', 'validate']) {
    const out = await a._terraformRun(profile, { action, directory: tf }, 'auto');
    assert.notEqual(out.isError, true, action);
  }
  assert.equal(signIns(), 0);
  // No profile credentials on an offline action: its Azure CLI folder is the
  // profile's empty azure-none one, never the profile's sign-in or ~/.azure.
  assert.match(String(runs[0].opts.env.AZURE_CONFIG_DIR), /azure-none/);
  assert.notEqual(runs[0].opts.env.AZURE_CONFIG_DIR, path.join(path.dirname(tf), '..', 'az'));
  await a._terraformRun(profile, { action: 'plan', directory: tf }, 'auto');
  assert.equal(signIns(), 1);
  assert.equal(runs[2].opts.env.AZURE_CONFIG_DIR !== undefined, true);
});

test('plan and apply wait 60 s on a lock by default, and every run is marked as automation', async (t) => {
  const { a, profile, tf, runs } = terraformTool(t);
  await a._terraformRun(profile, { action: 'plan', directory: tf }, 'auto');
  await a._terraformRun(profile, { action: 'plan', directory: tf, lockTimeoutSeconds: 5 }, 'auto');
  await a._terraformRun(profile, { action: 'validate', directory: tf }, 'auto');
  assert.ok(runs[0].argv.includes('-lock-timeout=60s'), runs[0].argv.join(' '));
  assert.ok(runs[1].argv.includes('-lock-timeout=5s'));
  assert.equal(runs[2].argv.some((x) => x.startsWith('-lock-timeout')), false);
  assert.ok(runs.every((r) => r.opts.env.TF_IN_AUTOMATION === '1'));
});

test('a long failed plan reaches the model with its error first', async (t) => {
  const { a, profile, tf, setReply } = terraformTool(t);
  const err = Object.assign(new Error('Command failed: terraform plan'), { code: 1 });
  setReply({ err, stdout: longPlan(300), stderr: '╷\n│ Error: Missing required argument\n│ \n│   on main.tf line 9\n╵\n' });
  const out = await a._terraformRun(profile, { action: 'plan', directory: tf }, 'auto');
  assert.equal(out.isError, true);
  const text = out.content[0].text;
  assert.ok(text.length <= 16100, String(text.length));
  assert.match(text, /Errors:\nError: Missing required argument/);
  assert.ok(text.indexOf('Error: Missing required argument') < text.indexOf('--- output ---'));
});

// Code review follow-ups (2026-12-15).
test('a failed run shows each error once, even though Node repeats stderr in the error message', async (t) => {
  const { a, profile, tf, setReply } = terraformTool(t);
  const stderr = ['E1', 'E2', 'E3', 'E4'].map((e) => `\u2577\n\u2502 Error: ${e} went wrong\n\u2502 \n\u2502   on main.tf line 1\n\u2575\n`).join('');
  const err = Object.assign(new Error('Command failed: terraform plan\n' + stderr), { code: 1 });
  setReply({ err, stdout: longPlan(300), stderr });
  const text = (await a._terraformRun(profile, { action: 'plan', directory: tf }, 'auto')).content[0].text;
  const front = text.slice(0, text.indexOf('--- output ---'));
  for (const e of ['E1', 'E2', 'E3', 'E4']) assert.equal(front.split(`Error: ${e} went wrong`).length - 1, 1, e);
});

test('an expired sign-in is found in the whole output, not just the part shown', async (t) => {
  const { a, profile, tf, setReply } = terraformTool(t);
  let stale = 0;
  a.azureSignInStale = () => { stale++; };
  const middle = longPlan(200) + '\nError: building account: AADSTS70043: The refresh token has expired due to sign-in frequency checks\n' + longPlan(200);
  setReply({ err: Object.assign(new Error('Command failed: terraform plan'), { code: 1 }), stdout: middle, stderr: '' });
  const text = (await a._terraformRun(profile, { action: 'plan', directory: tf }, 'auto')).content[0].text;
  assert.equal(stale, 1);
  assert.match(text, /The original error, for the record:/);
});

test('import plans count as a result, and summary lines are capped', () => {
  assert.deepEqual(tfo.summaryLines('Plan: 2 to import, 5 to add, 0 to change, 0 to destroy.'), ['Plan: 2 to import, 5 to add, 0 to change, 0 to destroy.']);
  const many = Array.from({ length: 50 }, (_, i) => `No changes. (${i})`).join('\n') + '\n' + 'x'.repeat(20000);
  assert.equal(tfo.summaryLines(many).length, 5);
  assert.ok(tfo.shape(many).length <= tfo.TERRAFORM_MAX);
});

// The shared provider cache (2026-12-15).
test('every run uses the shared provider cache, and never relaxes its hash check', async (t) => {
  const { a, profile, tf, runs } = terraformTool(t);
  const before = process.env.TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE;
  process.env.TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE = '1';
  t.after(() => { if (before === undefined) delete process.env.TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE; else process.env.TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE = before; });
  await a._terraformRun(profile, { action: 'validate', directory: tf }, 'auto');
  await a._terraformRun(profile, { action: 'plan', directory: tf }, 'auto');
  for (const r of runs) {
    assert.equal(r.opts.env.TF_PLUGIN_CACHE_DIR, path.join(a.userDataDir, 'terraform-plugin-cache'));
    assert.equal(r.opts.env.TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE, undefined);
  }
  assert.ok(fs.statSync(path.join(a.userDataDir, 'terraform-plugin-cache')).isDirectory(), 'Terraform needs the folder to exist');
});

test('the cache is used only on a Terraform that checks cached providers (1.4 and later)', async (t) => {
  const { a } = terraformTool(t);
  delete a._terraformChecksCache; // the real check, over a stand-in binary
  const answer = (stdout, err = null) => { a._tfChecksCachePromise = null; a._spawnTerraform = async () => ({ err, stdout, stderr: '' }); return a._terraformChecksCache(); };
  assert.equal(await answer('{"terraform_version":"1.12.2"}'), true);
  assert.equal(await answer('{"terraform_version":"1.4.0"}'), true);
  assert.equal(await answer('{"terraform_version":"2.0.1"}'), true);
  assert.equal(await answer('{"terraform_version":"1.3.9"}'), false);
  assert.equal(await answer('Terraform v1.12.2'), false, 'an answer that cannot be read is a no');
  assert.equal(await answer('', new Error('not found')), false, 'no terraform at all is a no');
});

test('an old Terraform runs without the shared cache', async (t) => {
  const { a, profile, tf, runs } = terraformTool(t);
  a._terraformChecksCache = async () => false;
  await a._terraformRun(profile, { action: 'plan', directory: tf }, 'auto');
  assert.equal(runs[0].opts.env.TF_PLUGIN_CACHE_DIR, undefined);
});

test('inits run one at a time; other actions are not held behind them', async (t) => {
  const { a } = terraformTool(t);
  delete a._execTerraform; // the real queue, over a stand-in binary
  let running = 0;
  let peak = 0;
  const order = [];
  a._spawnTerraform = async (argv) => {
    running++; peak = Math.max(peak, running); order.push('start ' + argv[0]);
    await new Promise((r) => setTimeout(r, argv[0] === 'init' ? 30 : 5));
    running--; order.push('end ' + argv[0]);
    return { err: null, stdout: '', stderr: '' };
  };
  await Promise.all([a._execTerraform(['init'], {}), a._execTerraform(['init'], {}), a._execTerraform(['validate'], {})]);
  assert.deepEqual(order.filter((x) => x.endsWith('init')), ['start init', 'end init', 'start init', 'end init'], 'the second init starts after the first ends');
  assert.ok(order.indexOf('end validate') < order.lastIndexOf('end init'), 'validate ran alongside, not after both inits');
  assert.equal(peak, 2, 'one init and the validate at most');
});
