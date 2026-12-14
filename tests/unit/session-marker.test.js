// Knowing when the app did not close cleanly (src/session-marker.js).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createSessionMarker, describePrevious, dumpsSince, dumpsToPrune } = require('../../src/session-marker');

function tempFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-session-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'flightdeck-session.json');
}

test('a clean quit leaves nothing to report', (t) => {
  const file = tempFile(t);
  const a = createSessionMarker({ file, version: '1.0.0', now: () => 1000 });
  assert.equal(a.previous(), null, 'first launch: no marker');
  a.start();
  a.clear();
  const b = createSessionMarker({ file, version: '1.0.0' });
  assert.equal(describePrevious(b.previous()), null);
});

test('a session that never quit is reported with its version and last-alive time', (t) => {
  const file = tempFile(t);
  let clock = Date.UTC(2026, 10, 18, 9, 0, 0);
  const a = createSessionMarker({ file, version: '3.7.17', pid: 42, now: () => clock });
  a.start();
  clock += 5 * 60 * 1000;
  a.alive();
  // ...and the process dies here: no clear().
  const line = describePrevious(createSessionMarker({ file, version: '3.7.17' }).previous());
  assert.match(line, /^previous session \(version 3\.7\.17\) ended without a clean exit/);
  assert.match(line, /started 2026-11-18T09:00:00\.000Z, last seen alive 2026-11-18T09:05:00\.000Z$/);
});

test('Windows ending the session is reported as that, not as a crash', (t) => {
  const file = tempFile(t);
  const a = createSessionMarker({ file, version: '3.7.17' });
  a.start();
  a.ending('Windows sign-out, restart or shutdown');
  const line = describePrevious(createSessionMarker({ file, version: '3.7.17' }).previous());
  assert.match(line, /was ended by Windows \(Windows sign-out, restart or shutdown\)/);
  assert.doesNotMatch(line, /clean exit/);
});

test('alive and ending do nothing before start, and an unreadable marker reads as none', (t) => {
  const file = tempFile(t);
  const a = createSessionMarker({ file, version: '1' });
  a.alive();
  a.ending('x');
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(file, '{not json');
  assert.equal(a.previous(), null);
});

test('crash dumps: new ones are found by time, and only the newest are kept', () => {
  const files = [
    { name: 'a.dmp', mtimeMs: 100 },
    { name: 'b.dmp', mtimeMs: 300 },
    { name: 'c.dmp', mtimeMs: 200 },
    { name: 'settings.dat', mtimeMs: 400 },
  ];
  assert.deepEqual(dumpsSince(files, 150).map((f) => f.name).sort(), ['b.dmp', 'c.dmp']);
  assert.deepEqual(dumpsToPrune(files, 2).map((f) => f.name), ['a.dmp'], 'the oldest dump goes, never a non-dump');
  assert.deepEqual(dumpsToPrune(files, 5), []);
});
