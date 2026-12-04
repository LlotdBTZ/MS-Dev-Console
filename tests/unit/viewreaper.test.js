// The portal view reaper's rules (src/viewreaper.js): which tabs are protected,
// which idle or surplus tabs are closed, and when a tab's idle time starts.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { pickEvictions, protectedKeys, noteShown, IDLE_MS, MAX_VIEWS } = require('../../src/viewreaper');

const MIN = 60 * 1000;
const NOW = 1e12;
const view = (key, idleMin, extra = {}) => ({ key, lastUsed: NOW - idleMin * MIN, loading: false, isProfileActive: false, ...extra });

test('the limits are 15 minutes idle and 5 live views', () => {
  assert.equal(IDLE_MS, 15 * MIN);
  assert.equal(MAX_VIEWS, 5);
});

test('a tab put away for the idle window is closed; one put away more recently is kept', () => {
  const drop = pickEvictions([view('a', 16), view('b', 14), view('c', 15)], { now: NOW });
  assert.deepEqual(drop.sort(), ['a', 'c']);
});

test('above the cap, the oldest tabs inside the idle window are closed until it fits', () => {
  const views = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((k, i) => view(k, i + 1)); // 1..7 min idle
  const drop = pickEvictions(views, { now: NOW });
  assert.deepEqual(drop.sort(), ['f', 'g'], 'seven live, cap five: the two oldest go');
});

test('a protected or loading tab is never closed, however far over the cap', () => {
  const views = [
    view('active', 120, { isProfileActive: true }),
    view('loading', 120, { loading: true }),
    ...['a', 'b', 'c', 'd', 'e'].map((k) => view(k, 1)),
  ];
  const drop = pickEvictions(views, { now: NOW });
  assert.ok(!drop.includes('active') && !drop.includes('loading'));
  assert.equal(drop.length, 2, 'seven live, cap five: two of the unprotected go');
});

test('protected: the on-screen profile\'s active tab and any busy profile\'s, never a quiet background one', () => {
  const keyOf = (id, tid) => id + ':' + tid;
  const profiles = [
    { id: 'p1', active: 'entra' },  // on screen
    { id: 'p2', active: 'intune' }, // a run in flight
    { id: 'p3', active: 'azure' },  // background, quiet
    { id: 'p4', active: null },     // no tab open
  ];
  const keys = protectedKeys(profiles, { onScreenId: 'p1', isBusy: (id) => id === 'p2', keyOf });
  assert.deepEqual([...keys].sort(), ['p1:entra', 'p2:intune']);
});

test('a busy check that throws protects that profile', () => {
  const keys = protectedKeys([{ id: 'p3', active: 'azure' }], {
    isBusy: () => { throw new Error('assistant not ready'); }, keyOf: (id, tid) => id + ':' + tid,
  });
  assert.deepEqual([...keys], ['p3:azure']);
});

test('idle time starts when a tab is put away, not when it was shown', () => {
  const rec = { lastUsed: 0 };
  noteShown(rec, true, NOW - 40 * MIN);  // shown, then worked in for 40 minutes
  noteShown(rec, false, NOW);            // put away now
  assert.equal(rec.lastUsed, NOW, 'the hide is stamped');
  assert.deepEqual(pickEvictions([{ key: 'k', lastUsed: rec.lastUsed, loading: false, isProfileActive: false }], { now: NOW + 5 * MIN }), [],
    'five minutes after leaving it, the tab is kept');
  noteShown(rec, false, NOW + 10 * MIN); // later layout passes while hidden
  assert.equal(rec.lastUsed, NOW, 'staying hidden does not keep refreshing it');
});
