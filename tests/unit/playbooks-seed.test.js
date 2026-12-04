// Playbook seeding must never destroy the operator's copy. Runs against a
// throwaway folder, never the real Documents\Flightdeck\Playbooks.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Playbooks } = require('../../src/playbooks');

const REL = path.join('identity', 'demo');

// A shipped tree with one playbook, and an operator repo holding an edited copy
// of it with no manifest entry: the case where seed cannot tell an edit from an
// old shipped copy and must back the file up before replacing it.
function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-seed-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const builtin = path.join(base, 'builtin');
  const repo = path.join(base, 'repo');
  fs.mkdirSync(path.join(builtin, REL), { recursive: true });
  fs.mkdirSync(path.join(repo, REL), { recursive: true });
  fs.writeFileSync(path.join(builtin, REL, 'playbook.md'), '---\nid: demo\n---\nshipped v2\n');
  const mine = path.join(repo, REL, 'playbook.md');
  fs.writeFileSync(mine, '---\nid: demo\n---\noperator text\n');
  const seed = () => new Playbooks({ repoDir: repo, builtinDir: builtin, version: '9.9.9', stateDir: path.join(base, 'state') }).seed();
  const backups = () => fs.readdirSync(path.dirname(mine)).filter((f) => f.endsWith('.bak'));
  return { mine, seed, backups };
}

function quietly(fn) {
  const log = console.log;
  const err = console.error;
  console.log = () => {};
  console.error = () => {};
  try { return fn(); } finally { console.log = log; console.error = err; }
}

test('an unknown copy is backed up, then replaced with the shipped one', (t) => {
  const f = fixture(t);
  const report = quietly(f.seed);
  assert.deepEqual(report.backedUp, ['identity/demo/playbook.md']);
  assert.deepEqual(report.updated, ['identity/demo/playbook.md']);
  assert.equal(f.backups().length, 1);
  assert.match(fs.readFileSync(f.mine, 'utf8'), /shipped v2/);
});

test('when the backup cannot be written, the operator\'s copy is held back untouched', (t) => {
  const f = fixture(t);
  const real = fs.copyFileSync;
  fs.copyFileSync = (src, dest, ...rest) => {
    if (String(dest).endsWith('.bak')) throw new Error('simulated: disk full');
    return real(src, dest, ...rest);
  };
  let report;
  try { report = quietly(f.seed); } finally { fs.copyFileSync = real; }
  assert.deepEqual(report.skipped, ['identity/demo/playbook.md']);
  assert.equal(report.reasons['identity/demo/playbook.md'], 'backup-failed');
  assert.deepEqual(report.updated, []);
  assert.equal(f.backups().length, 0);
  assert.match(fs.readFileSync(f.mine, 'utf8'), /operator text/);
});

test('the reason is explained in words', () => {
  assert.match(Playbooks.reasonText('backup-failed'), /never replaced or merged without one/);
});
