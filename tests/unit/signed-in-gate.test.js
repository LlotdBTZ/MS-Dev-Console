// The smoke:signed-in release gate's rules (scripts/signed-in-gate.js): the
// newest status with its context decides, and only a success opens it.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const gate = require('../../scripts/signed-in-gate');

const st = (context, state, description = '') => ({ context, state, description });

test('no smoke:signed-in status keeps the gate closed', () => {
  assert.equal(gate.passed([]), false);
  assert.equal(gate.passed(null), false);
  assert.equal(gate.passed([st('ci/other', 'success')]), false);
  assert.match(gate.refusal([], 'abcdef1234'), /has not been run on abcdef1/);
});

test('the newest smoke:signed-in status decides (GitHub lists newest first)', () => {
  assert.equal(gate.passed([st('smoke:signed-in', 'success'), st('smoke:signed-in', 'failure')]), true);
  // A failure after a pass on the same commit closes it again.
  assert.equal(gate.passed([st('smoke:signed-in', 'failure', '5/6 checks passed'), st('smoke:signed-in', 'success')]), false);
  assert.match(gate.refusal([st('smoke:signed-in', 'failure', '5/6 checks passed')], 'abcdef1234'), /did not pass \(5\/6 checks passed\)/);
});

test('only success opens the gate; pending and error do not', () => {
  for (const state of ['pending', 'error', 'failure']) assert.equal(gate.passed([st('smoke:signed-in', state)]), false, state);
  assert.equal(gate.passed([st('ci/other', 'success'), st('smoke:signed-in', 'success')]), true);
});

test('record posts only pending, success or failure', () => {
  // Refused before gh is ever run, so nothing is sent.
  assert.throws(() => gate.record('abc', 'error', 'x', {}), /not a status state/);
  assert.throws(() => gate.record('abc', true, 'x', {}), /not a status state/);
});

test('the refusal says how to open the gate', () => {
  assert.match(gate.refusal([], 'abc'), /npm run smoke:release/);
});
