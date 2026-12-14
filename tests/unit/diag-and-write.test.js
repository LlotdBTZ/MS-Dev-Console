// The shared diagnostics sink (src/diag-log.js) and the shared atomic write
// (src/atomic-write.js) that every module now uses.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const diagLog = require('../../src/diag-log');
const { writeFileAtomicSync } = require('../../src/atomic-write');

test('diag holds lines until a sink is set, bounded, then hands them over in order', (t) => {
  const quiet = console.error;
  console.error = () => {};
  t.after(() => { console.error = quiet; diagLog.setDiagSink(null); });

  diagLog.setDiagSink(null);
  const extra = 5;
  for (let i = 0; i < diagLog.PENDING_MAX + extra; i++) diagLog.diag('early', i);
  const got = [];
  diagLog.setDiagSink((line) => got.push(line));
  assert.equal(got.length, diagLog.PENDING_MAX, 'the queue is bounded');
  assert.equal(got[0], 'early ' + extra, 'the oldest lines are the ones dropped');
  assert.equal(got[got.length - 1], 'early ' + (diagLog.PENDING_MAX + extra - 1));

  diagLog.diag('late:', new Error('disk full'));
  assert.equal(got[got.length - 1], 'late: disk full', 'parts are joined and an Error reads as its message');
});

test('diag never throws, even when the sink does', (t) => {
  t.after(() => diagLog.setDiagSink(null));
  diagLog.setDiagSink(() => { throw new Error('log file locked'); });
  assert.doesNotThrow(() => diagLog.diag('anything'));
});

test('writeFileAtomicSync replaces a file whole and leaves no temp file behind', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-write-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'store.json');
  fs.writeFileSync(file, '{"old":true}');
  writeFileAtomicSync(file, JSON.stringify({ new: true }), { mode: 0o600 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { new: true });
  assert.deepEqual(fs.readdirSync(dir), ['store.json']);
});
