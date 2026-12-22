// The profile quick switch's ordering (src/renderer/recent-profiles.js).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { RECENT_PROFILES_MAX, recordRecent, quickSwitchRows } = require('../../src/renderer/recent-profiles');

// Placeholder names only.
const PROFILES = [
  { id: 'p1', name: 'Contoso', cloud: 'commercial' },
  { id: 'p2', name: 'Fabrikam', cloud: 'commercial' },
  { id: 'p3', name: 'Northwind', cloud: 'gcchigh' },
  { id: 'p4', name: 'Adventure Works', cloud: 'gcchigh' },
];
const CLOUDS = { commercial: 'Commercial', gcchigh: 'GCC High' };
const ids = (rows) => rows.map((r) => r.id);

test('a used profile moves to the front, once, and the list is capped', () => {
  assert.deepEqual(recordRecent(['a', 'b', 'c'], 'c'), ['c', 'a', 'b']);
  assert.deepEqual(recordRecent(['a', 'b'], 'z'), ['z', 'a', 'b']);
  const long = Array.from({ length: 20 }, (_, i) => 'x' + i);
  const out = recordRecent(long, 'new');
  assert.equal(out.length, RECENT_PROFILES_MAX);
  assert.equal(out[0], 'new');
});

test('the saved list is read back defensively', () => {
  assert.deepEqual(recordRecent(null, 'a'), ['a']);
  assert.deepEqual(recordRecent('nope', 'a'), ['a']);
  assert.deepEqual(recordRecent(['a', 7, null, '', { x: 1 }, 'b'], 'c'), ['c', 'a', 'b']);
  assert.deepEqual(recordRecent(['a'], ''), ['a'], 'an empty id adds nothing');
  assert.deepEqual(recordRecent(['a'], undefined), ['a']);
});

test('recent profiles come first in recency order, then the rest in list order', () => {
  const rows = quickSwitchRows({ recent: ['p3', 'p1'], profiles: PROFILES, currentId: 'p9', cloudNames: CLOUDS });
  assert.deepEqual(ids(rows), ['p3', 'p1', 'p2', 'p4']);
  assert.deepEqual(rows.map((r) => r.recent), [true, true, false, false]);
});

test('the profile on screen is left out, unless a Dashboard or Center is showing', () => {
  const base = { recent: ['p1', 'p2'], profiles: PROFILES, currentId: 'p1', cloudNames: CLOUDS };
  assert.deepEqual(ids(quickSwitchRows(base)), ['p2', 'p3', 'p4'], 'the previous profile is first');
  assert.deepEqual(ids(quickSwitchRows({ ...base, panelOpen: true })), ['p1', 'p2', 'p3', 'p4']);
});

test('a profile hidden from the profile menu is not offered', () => {
  const rows = quickSwitchRows({ recent: ['p2'], profiles: PROFILES, currentId: 'p9', hidden: { p2: true, p4: false } });
  assert.deepEqual(ids(rows), ['p1', 'p3', 'p4']);
});

test('typing filters by name or cloud, every word, any case', () => {
  const q = (query) => ids(quickSwitchRows({ profiles: PROFILES, currentId: 'p9', query, cloudNames: CLOUDS }));
  assert.deepEqual(q('north'), ['p3']);
  assert.deepEqual(q('GCC'), ['p3', 'p4']);
  assert.deepEqual(q('gcc high work'), ['p4']);
  assert.deepEqual(q('  contoso  '), ['p1']);
  assert.deepEqual(q('zzz'), []);
  assert.deepEqual(q(''), ['p1', 'p2', 'p3', 'p4']);
});

test('rows carry the cloud name, and fall back to the cloud id', () => {
  const [a] = quickSwitchRows({ profiles: [PROFILES[2]], currentId: 'x', cloudNames: CLOUDS });
  assert.equal(a.cloudName, 'GCC High');
  const [b] = quickSwitchRows({ profiles: [{ id: 'q', name: 'Q', cloud: 'other' }], currentId: 'x', cloudNames: CLOUDS });
  assert.equal(b.cloudName, 'other');
});

test('bad input yields no rows rather than throwing', () => {
  assert.deepEqual(quickSwitchRows(), []);
  assert.deepEqual(quickSwitchRows({ profiles: null }), []);
  assert.deepEqual(quickSwitchRows({ profiles: [null, {}, { id: '' }, { id: 5 }, { id: 'ok', name: 'Ok', cloud: 'c' }], currentId: 'x' }).map((r) => r.id), ['ok']);
});

test('a profile with no name shows its id', () => {
  const [r] = quickSwitchRows({ profiles: [{ id: 'abc', cloud: 'commercial' }], currentId: 'x' });
  assert.equal(r.name, 'abc');
});
