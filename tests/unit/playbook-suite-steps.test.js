// Which playbooks the Library lists inside their suite instead of under their
// categories (suiteSteps in src/playbooks.js). Reads the shipped playbooks tree
// without seeding it, so nothing is written anywhere.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');

const { suiteSteps, Playbooks } = require('../../src/playbooks');

const suite = (id, members, ownsMembers) => ({ id, title: id.toUpperCase(), members, ownsMembers });

test('a member of an owning suite is a step of it', () => {
  assert.deepEqual(suiteSteps([suite('build', ['a', 'b'], true)]), {
    a: { suite: 'build', title: 'BUILD' },
    b: { suite: 'build', title: 'BUILD' },
  });
});

test('members of a suite that does not own them stay in the Library', () => {
  assert.deepEqual(suiteSteps([suite('program', ['a', 'b'], false)]), {});
});

test('a playbook also listed by a non-owning suite is not a step', () => {
  const steps = suiteSteps([suite('build', ['a', 'shared'], true), suite('program', ['shared'], false)]);
  assert.deepEqual(Object.keys(steps), ['a']);
});

test('a step in two owning suites names the first one', () => {
  const steps = suiteSteps([suite('one', ['a'], true), suite('two', ['a'], true)]);
  assert.equal(steps.a.suite, 'one');
});

test('no suites, or a suite with no members, yields no steps', () => {
  assert.deepEqual(suiteSteps([]), {});
  assert.deepEqual(suiteSteps(undefined), {});
  assert.deepEqual(suiteSteps([{ id: 'empty', title: 'Empty', ownsMembers: true }]), {});
});

test('shipped: the example build suite owns its two example-step-* steps and nothing else', () => {
  const dir = path.join(__dirname, '..', '..', 'playbooks');
  const pb = new Playbooks({ repoDir: dir, builtinDir: dir, stateDir: path.join(os.tmpdir(), 'flightdeck-suite-steps-unused') });
  const cols = pb.collections();
  const owning = cols.filter((c) => c.ownsMembers).map((c) => c.id);
  assert.deepEqual(owning, ['example-build']);
  const ids = Object.keys(suiteSteps(cols)).sort();
  assert.equal(ids.length, 2);
  assert.ok(ids.every((id) => id.startsWith('example-step-')), ids.join(', '));
  // And every one of them is a real playbook, so none would vanish unlisted.
  const known = new Set(pb.catalog().flatMap((g) => g.items.map((it) => it.id)));
  assert.deepEqual(ids.filter((id) => !known.has(id)), []);
});
