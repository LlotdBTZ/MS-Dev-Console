// The audit log (flightdeck-audit.log): every line, a tenant change or a
// web_fetch, starts with the same fields (Assistant._auditAppend), and a
// fetch never records its query string.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Assistant } = require('../../src/assistant');

// An Assistant with only what the two writers touch: no store, no engines.
function fakeAssistant(dir) {
  const a = Object.create(Assistant.prototype);
  a.dataDir = dir;
  a.cloudName = () => 'Commercial';
  a._runEngineOf = () => 'claude';
  a._auditAccountName = () => 'Default (this PC)';
  a._runChanges = new Map();
  a.tickets = null;
  return a;
}

test('a change and a web_fetch write the same leading fields', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = fakeAssistant(dir);
  const profile = { id: 'p1', name: 'Contoso Test', tenant: 'contoso', cloud: 'commercial', workspace: dir };

  a._audit(profile, 'approve', { method: 'PATCH', path: '/users/x', ok: true, status: 204, summary: 'disable a test user', ticket: 'FD-1' });
  a._webFetchLog(profile, { url: 'https://learn.microsoft.com/a?secret=abc', reason: 'docs' }, { ok: true, status: 200, bytes: 10, url: 'https://learn.microsoft.com/a' }, 'approve');

  const lines = fs.readFileSync(path.join(dir, 'flightdeck-audit.log'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  const prefix = /^\[[0-9T:.\-Z]+\] Commercial \/ Contoso Test \(contoso\) \| engine:claude \| claude:Default \(this PC\) \| mode:approve \| ticket:/;
  for (const line of lines) assert.match(line, prefix, line);
  assert.match(lines[0], /ticket:FD-1 \| PATCH \/users\/x \| OK 204 \| disable a test user$/);
  assert.match(lines[1], /ticket:- \| web_fetch \| GET https:\/\/learn\.microsoft\.com\/a \| query: 10 chars, not recorded \| OK 200 \| 10 bytes \| docs$/);
  assert.equal(lines[1].includes('secret'), false, 'the query string is never written');
});

// terraform_run used to record every failure as "FAILED 0": no exit code, no
// sign of a timeout, and a failed apply read as "nothing changed".
test('terraform outcome: success, exit code, timeout, never started', () => {
  const out = Assistant.terraformOutcome;
  assert.deepEqual(out('plan', null, 1), { ok: true, status: 200, unknown: false, detail: '' });

  const exit1 = Object.assign(new Error('Command failed'), { code: 1 });
  assert.deepEqual(out('plan', exit1, 1), { ok: false, status: 1, unknown: false, detail: 'exit code 1' });

  const killed = Object.assign(new Error('Command failed'), { code: null, killed: true, signal: 'SIGTERM' });
  const t = out('plan', killed, 20 * 60 * 1000);
  assert.equal(t.ok, false);
  assert.equal(t.unknown, false, 'a plan changes nothing, so its timeout is a plain failure');
  assert.match(t.detail, /timed out after 20 min/);

  const missing = Object.assign(new Error('spawn terraform ENOENT'), { code: 'ENOENT' });
  assert.deepEqual(out('apply', missing, 1), { ok: false, status: 0, unknown: false, detail: 'ENOENT' });
});

test('terraform outcome: a failed or timed-out apply is unknown, not FAILED', () => {
  const out = Assistant.terraformOutcome;
  const exit1 = Object.assign(new Error('Command failed'), { code: 1 });
  assert.equal(out('apply', exit1, 1).unknown, true);
  const killed = Object.assign(new Error('Command failed'), { code: null, killed: true });
  assert.equal(out('apply', killed, 45 * 60 * 1000).unknown, true);
  for (const action of ['init', 'fmt', 'validate', 'plan']) assert.equal(out(action, exit1, 1).unknown, false, action);
});

test('terraform outcome reaches the audit line with its exit code', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = fakeAssistant(dir);
  const profile = { id: 'p1', name: 'Contoso Test', tenant: 'contoso', cloud: 'commercial', workspace: dir };
  const exit1 = Object.assign(new Error('Command failed'), { code: 1 });
  for (const action of ['plan', 'apply']) {
    const o = Assistant.terraformOutcome(action, exit1, 1);
    a._audit(profile, 'approve', { method: 'TERRAFORM', path: 'terraform/platform', status: o.status, ok: o.ok, unknown: o.unknown, detail: o.detail, summary: action });
  }
  const lines = fs.readFileSync(path.join(dir, 'flightdeck-audit.log'), 'utf8').trim().split('\n');
  assert.match(lines[0], /\| TERRAFORM terraform\/platform \| FAILED 1 \| plan$/);
  assert.match(lines[1], /\| TERRAFORM terraform\/platform \| UNKNOWN 1 \| apply$/);
});
