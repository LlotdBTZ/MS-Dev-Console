// The TASKS.md folder watch (src/task-watcher.js) with a fake fs.watch and
// fake timers: changes to the tracker (or calendar.json) reach the Dashboard
// once per burst, and a watch that fails, at the start or later, is logged
// once and comes back by itself while the same file stays connected.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { createTaskWatcher } = require('../../src/task-watcher');

const FILE = path.join('C:', 'Sync', 'Tasks', 'TASKS.md');
const DIR = path.dirname(FILE);

function setup({ file = FILE, failStarts = 0 } = {}) {
  let connected = file;
  let starts = 0;
  const watchers = [];
  const timers = [];
  const log = [];
  let changes = 0;
  const watch = (dir, listener) => {
    starts++;
    if (starts <= failStarts) throw new Error('ENOENT: folder offline');
    const w = { dir, listener, closed: false, onError: null, close() { this.closed = true; }, on(ev, fn) { if (ev === 'error') this.onError = fn; } };
    watchers.push(w);
    return w;
  };
  const tw = createTaskWatcher({
    watch,
    configuredFile: () => connected,
    onChange: () => { changes++; },
    log: (line) => log.push(line),
    setTimer: (fn, ms) => { const t = { fn, ms, done: false }; timers.push(t); return t; },
    clearTimer: (t) => { if (t) t.done = true; },
  });
  const runTimers = () => { for (const t of timers.splice(0)) if (!t.done) { t.done = true; t.fn(); } };
  return {
    tw, watchers, log, runTimers,
    changes: () => changes,
    live: () => watchers.filter((w) => !w.closed),
    pending: () => timers.filter((t) => !t.done),
    connect: (f) => { connected = f; },
  };
}

test('watches the folder, and only the tracker or calendar.json counts, once per burst', () => {
  const s = setup();
  s.tw.arm();
  assert.equal(s.live().length, 1);
  assert.equal(s.live()[0].dir, DIR);
  const fire = (name) => s.live()[0].listener('change', name);
  fire('other.txt');
  assert.equal(s.pending().length, 0);
  fire('TASKS.md');
  fire('tasks.md');
  fire('calendar.json');
  assert.equal(s.pending().length, 1, 'a burst of saves is one read');
  s.runTimers();
  assert.equal(s.changes(), 1);
});

test('a watch that errors later is logged once and re-armed, and the Dashboard re-reads', () => {
  const s = setup();
  s.tw.arm();
  s.live()[0].onError(new Error('EPERM: sync client went offline'));
  assert.equal(s.live().length, 0, 'the broken watch is closed');
  assert.equal(s.log.length, 1);
  assert.match(s.log[0], /cannot watch .*EPERM/);
  s.runTimers();
  assert.equal(s.live().length, 1, 'watching again');
  assert.equal(s.changes(), 1, 'the file may have changed while nothing listened');
  assert.match(s.log[1], /watching .* again/);
});

test('a deleted folder (events naming the folder itself, no error) closes the watch once and recovers', () => {
  const s = setup();
  s.tw.arm();
  const w = s.live()[0];
  // What Windows reports once the watched folder is deleted: a stream of
  // rename events whose name is the folder's own full path.
  for (let i = 0; i < 1000; i++) w.listener('rename', DIR);
  w.listener('rename', 'C:/Sync/Tasks');
  assert.equal(w.closed, true, 'the dead watch is closed, which ends the stream');
  assert.equal(s.log.length, 1);
  assert.match(s.log[0], /removed or replaced/);
  assert.equal(s.pending().length, 1, 'one retry, however many events');
  assert.equal(s.changes(), 0);
  s.runTimers();
  assert.equal(s.live().length, 1);
  assert.equal(s.changes(), 1);
});

test('events queued on a watch already closed are ignored', () => {
  const s = setup();
  s.tw.arm();
  const old = s.live()[0];
  s.tw.arm(); // re-armed, e.g. the same file chosen again
  old.listener('change', 'TASKS.md');
  old.onError(new Error('late'));
  assert.equal(s.pending().length, 0);
  assert.equal(s.log.length, 0);
  assert.equal(s.live().length, 1);
});

test('a folder that stays away is retried quietly, and logged again only when it is back', () => {
  const s = setup({ failStarts: 3 });
  s.tw.arm();
  assert.equal(s.log.length, 1);
  s.runTimers();
  s.runTimers();
  assert.equal(s.live().length, 0);
  assert.equal(s.log.length, 1, 'one line for the whole outage');
  s.runTimers();
  assert.equal(s.live().length, 1);
  assert.equal(s.log.length, 2);
  assert.equal(s.changes(), 1);
});

test('a retry does nothing once the tracker was disconnected or another file chosen', () => {
  const s = setup();
  s.tw.arm();
  s.live()[0].onError(new Error('gone'));
  s.connect(null);
  s.runTimers();
  assert.equal(s.live().length, 0);
  assert.equal(s.changes(), 0);

  const t = setup();
  t.tw.arm();
  t.live()[0].onError(new Error('gone'));
  t.connect(path.join('C:', 'Other', 'TASKS.md'));
  t.runTimers();
  assert.equal(t.live().length, 0, 'the new file is armed by whoever chose it, not by the old retry');
});

test('disconnecting closes the watch and cancels a pending retry', () => {
  const s = setup({ failStarts: 1 });
  s.tw.arm();
  assert.equal(s.pending().length, 1);
  s.connect(null);
  s.tw.arm();
  assert.equal(s.pending().length, 0);
  assert.equal(s.live().length, 0);

  const t = setup();
  t.tw.arm();
  t.connect(null);
  t.tw.arm();
  assert.equal(t.watchers[0].closed, true);
});
