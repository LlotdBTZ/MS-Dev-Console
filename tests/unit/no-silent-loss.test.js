// A read or write that fails must not quietly cost the operator data: a file
// that could not be read is not an empty file, and a step that keeps a copy
// must succeed before the step that overwrites runs.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const handoff = require('../../src/handoff');
const baseline = require('../../src/baseline');
const { Store } = require('../../src/store');
const { writeFileAtomicSync } = require('../../src/atomic-write');
const { Assistant } = require('../../src/assistant');

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-loss-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Makes fs.readFileSync throw EBUSY for one path, as a scanner holding it would.
function lockRead(t, file) {
  const real = fs.readFileSync;
  fs.readFileSync = function (p, ...rest) {
    if (path.resolve(String(p)) === path.resolve(file)) {
      const e = new Error('EBUSY: resource busy or locked'); e.code = 'EBUSY'; throw e;
    }
    return real.call(this, p, ...rest);
  };
  t.after(() => { fs.readFileSync = real; });
  return () => { fs.readFileSync = real; };
}

test('a handoff record that cannot be read is not replaced by one note', (t) => {
  const dir = tmp(t);
  handoff.appendNote(dir, 'p1', { ask: 'first', did: 'one' });
  handoff.appendNote(dir, 'p1', { ask: 'second', did: 'two' });
  const file = path.join(dir, 'p1.handoff.jsonl');
  const unlock = lockRead(t, file);
  assert.equal(handoff.appendNote(dir, 'p1', { ask: 'third', did: 'three' }), null);
  assert.deepEqual(handoff.readNotes(dir, 'p1'), []);
  unlock();
  assert.deepEqual(handoff.readNotes(dir, 'p1').map((n) => n.ask), ['first', 'second']);
});

test('a baseline file that is there but locked is an error, not "no overrides"', (t) => {
  const dir = tmp(t);
  const file = path.join(dir, 'baseline.json');
  fs.writeFileSync(file, '{}');
  assert.equal(baseline.loadBaseline(file).error, null);
  lockRead(t, file);
  const res = baseline.loadBaseline(file);
  assert.equal(res.source, 'defaults');
  assert.match(res.error, /could not be read/);
});

test('a store that cannot be written says so once, and clears on the next good write', (t) => {
  const dir = tmp(t);
  const store = new Store(dir);
  const seen = [];
  store.onFlushError = (r) => seen.push(r);
  assert.equal(store.flush(), true);
  // A directory where the temp file goes makes every write fail.
  fs.mkdirSync(store.file + '.tmp');
  assert.equal(store.flush(), false);
  assert.equal(store.flush(), false);
  assert.equal(seen.length, 1);
  fs.rmSync(store.file + '.tmp', { recursive: true });
  assert.equal(store.flush(), true);
  assert.equal(store.lastFlushError, null);
});

test('a write that fails part way leaves no temp file and the old content', (t) => {
  const dir = tmp(t);
  const file = path.join(dir, 'x.json');
  fs.writeFileSync(file, 'old');
  const real = fs.fsyncSync;
  fs.fsyncSync = () => { const e = new Error('ENOSPC'); e.code = 'ENOSPC'; throw e; };
  t.after(() => { fs.fsyncSync = real; });
  assert.throws(() => writeFileAtomicSync(file, 'new'), /ENOSPC/);
  fs.fsyncSync = real;
  assert.equal(fs.existsSync(file + '.tmp'), false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'old');
});

function assistant(dir) {
  const profile = { id: 'p1', name: 'P', cloud: 'commercial', tenant: 'contoso' };
  const store = { data: { profiles: [profile], mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  return new Assistant({ store, dataDir: dir, userDataDir: dir, cloudName: (c) => c });
}

test('New conversation keeps the current one when it cannot be archived', (t) => {
  const dir = tmp(t);
  const a = assistant(dir);
  a._save('p1', { sessionId: 's1', messages: [{ role: 'user', text: 'keep me' }] });
  a._archiveWrite = () => { throw new Error('disk full'); };
  const res = a.reset('p1');
  assert.ok(res.error);
  assert.equal(a.history('p1').messages[0].text, 'keep me');
});

test('New conversation keeps the current one when it cannot be read', (t) => {
  const dir = tmp(t);
  const a = assistant(dir);
  a._save('p1', { sessionId: 's1', messages: [{ role: 'user', text: 'keep me' }] });
  const unlock = lockRead(t, a._file('p1', 'claude', a._account('claude', 'p1')));
  const res = a.reset('p1');
  unlock();
  assert.ok(res.error);
  assert.equal(a.history('p1').messages[0].text, 'keep me');
});

test('New conversation archives the current one and starts empty', (t) => {
  const dir = tmp(t);
  const a = assistant(dir);
  a._save('p1', { sessionId: 's1', messages: [{ role: 'user', text: 'old' }] });
  assert.deepEqual(a.reset('p1'), { ok: true });
  assert.equal(a.history('p1').messages.length, 0);
  assert.equal(a.listConversations('p1').length, 1);
});

test('an attachment that could not be saved is named to the agent, not dropped', (t) => {
  const attachments = require('../../src/attachments');
  const dir = tmp(t);
  const got = attachments.ingest(dir, [{ path: path.join(dir, 'gone.txt') }, { name: 'shot.png', base64: 'aGk=' }]);
  assert.equal(got.length, 1);
  assert.equal(got.failed.length, 1);
  const note = attachments.promptNote(got, 'claude');
  assert.match(note, /gone\.txt/);
  assert.match(note, /NOT available/);
});
