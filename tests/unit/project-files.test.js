// Named project files (src/project-files.js) and their channels in
// src/files-ipc.js: the operator's short names for files the assistant should
// know ("tracker"). Naming opens nothing new, so every rule here is about
// keeping a name to a file the profile can already reach, and the prompt line
// to one short, plain line.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const pf = require('../../src/project-files');
const { wireFilesIpc } = require('../../src/files-ipc');
const { Assistant } = require('../../src/assistant');

const inside = (root) => (p) => path.resolve(p).toLowerCase().startsWith(path.resolve(root).toLowerCase() + path.sep);

test('names: short, plain, starting with a letter or digit; notes: one plain line', () => {
  for (const ok of ['tracker', 'SSP draft', 'handoff (Q4)', 'R&D notes', "Sam's list"]) assert.equal(pf.nameProblem(ok), null, ok);
  for (const bad of ['', '   ', '-x', 'a"b', 'a<b>', 'x'.repeat(41), 'tr\u00e4cker']) assert.ok(pf.nameProblem(bad), bad);
  assert.equal(pf.noteProblem(''), null);
  assert.equal(pf.noteProblem('CMMC hardening tracker, sheet 2'), null);
  assert.ok(pf.noteProblem('x'.repeat(201)));
  assert.ok(pf.noteProblem('caf\u00e9'));
  // A line break is folded into a space, never kept.
  assert.equal(pf.noteProblem('line one\nline two'), null);
});

test('add: inside the roots only, unique names, rename by path, at most FILES_MAX', () => {
  const root = path.resolve('C:/ws');
  const inRoots = inside(root);
  const profile = { projectFiles: [] };
  const a = pf.add(profile, { path: path.join(root, 'Tracker.xlsx'), name: ' tracker ', note: 'CMMC\n tracker' }, inRoots);
  assert.deepEqual(a.list, [{ name: 'tracker', path: path.join(root, 'Tracker.xlsx'), note: 'CMMC tracker' }]);
  profile.projectFiles = a.list;
  assert.match(pf.add(profile, { path: 'D:/elsewhere/x.xlsx', name: 'x' }, inRoots).error, /Add its folder first/);
  assert.match(pf.add(profile, { path: path.join(root, 'other.xlsx'), name: 'TRACKER' }, inRoots).error, /already names another file/);
  const renamed = pf.add(profile, { path: path.join(root, 'tracker.XLSX'), name: 'hardening tracker' }, inRoots);
  assert.equal(renamed.list.length, 1);
  assert.equal(renamed.list[0].name, 'hardening tracker');
  assert.equal(renamed.list[0].path, path.join(root, 'Tracker.xlsx'), 'the stored path is kept as first named');
  const full = { projectFiles: Array.from({ length: pf.FILES_MAX }, (_, i) => ({ name: 'f' + i, path: path.join(root, 'f' + i), note: '' })) };
  assert.match(pf.add(full, { path: path.join(root, 'one-more'), name: 'more' }, inRoots).error, /at most/);
  assert.deepEqual(pf.remove(profile, path.join(root, 'TRACKER.xlsx')), []);
});

test('list drops malformed entries, so a hand-edited store cannot put markup in the prompt', () => {
  const profile = { projectFiles: [{ name: 'ok', path: 'C:/ws/a' }, { name: 'bad"name', path: 'C:/ws/b' }, { name: 'n', path: '' }, null, { name: 'z', path: 'C:/ws/c', note: 'a\u0007b' }] };
  assert.deepEqual(pf.list(profile).map((f) => f.name), ['ok']);
});

test('promptLine names only the files still in reach, and is empty with none', () => {
  const root = path.resolve('C:/ws');
  const profile = { projectFiles: [
    { name: 'tracker', path: path.join(root, 'Tracker.xlsx'), note: 'CMMC hardening tracker' },
    { name: 'gone', path: path.resolve('D:/old/x.docx'), note: '' },
  ] };
  const line = pf.promptLine(profile, inside(root));
  assert.equal(line, `- Named project files: when the operator uses one of these names, they mean that file; open it with your file tools rather than searching for it. "tracker" = ${path.join(root, 'Tracker.xlsx')} (CMMC hardening tracker).\n`);
  assert.equal(pf.promptLine({ projectFiles: [] }, inside(root)), '');
});

// The channels, with a fake ipcMain and a real temporary workspace.
function channels(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-pf-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(path.join(ws, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'Tracker.xlsx'), 'x');
  fs.writeFileSync(path.join(dir, 'outside.txt'), 'x');
  const profile = { id: 'p1', workspace: ws, contextDirs: [] };
  const handlers = {};
  const ipcMain = { handle: (ch, fn) => { handlers[ch] = fn; }, on: (ch, fn) => { handlers[ch] = fn; } };
  let saves = 0;
  wireFilesIpc({ ipcMain, fromMainWindow: (e) => e.main === true, activeProfile: () => profile, shell: {}, filesPanel: {}, onPanelChange() {}, onProfileChange: () => { saves++; } });
  const main = { main: true };
  const pop = { main: false };
  return { dir, ws, profile, h: handlers, main, pop, saves: () => saves };
}

test('channels: main window only, a file inside the roots only, then saved', async (t) => {
  const { dir, ws, profile, h, main, pop, saves } = channels(t);
  const tracker = path.join(ws, 'Tracker.xlsx');
  assert.match((await h['project-files-add'](pop, { path: tracker, name: 'tracker' })).error, /main Microsoft Dev Console window/);
  assert.deepEqual(await h['project-files'](pop), []);
  assert.match((await h['project-files-remove'](pop, tracker)).error, /main/);
  assert.equal((await h['project-files-add'](main, { path: path.join(dir, 'outside.txt'), name: 'x' })).error, 'Outside the project.');
  assert.equal((await h['project-files-add'](main, { path: path.join(ws, 'sub', '..', '..', 'outside.txt'), name: 'x' })).error, 'Outside the project.');
  assert.equal((await h['project-files-add'](main, { path: path.join(ws, 'sub'), name: 'x' })).error, 'That is not a file.');
  assert.equal(saves(), 0);
  const ok = await h['project-files-add'](main, { path: tracker, name: 'tracker', note: 'CMMC' });
  assert.equal(ok.ok, true);
  assert.equal(saves(), 1);
  assert.deepEqual(profile.projectFiles, [{ name: 'tracker', path: tracker, note: 'CMMC' }]);
  assert.deepEqual(await h['project-files'](main), [{ name: 'tracker', path: tracker, note: 'CMMC', available: true }]);
  fs.rmSync(tracker);
  assert.equal((await h['project-files'](main))[0].available, false, 'a deleted file shows as unavailable');
  assert.deepEqual((await h['project-files-remove'](main, tracker)).list, []);
});

test('the tenant prompt carries the line, and a file named mid-conversation is announced', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-pf-prompt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const profile = { id: 'pt', name: 'Tenant', cloud: 'commercial', tenant: 'contoso', workspace: ws, contextDirs: [], projectFiles: [] };
  const store = { data: { profiles: [profile], activeCloud: 'commercial', mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  const a = new Assistant({ store, dataDir: dir, userDataDir: dir, cloudName: (c) => c });
  const before = a._frameFacets(profile);
  assert.equal(before.files, '');
  assert.doesNotMatch(a._systemContext(profile), /Named project files/);
  profile.projectFiles = [{ name: 'tracker', path: path.join(ws, 'Tracker.xlsx'), note: '' }];
  assert.match(a._systemContext(profile), /Named project files: .*"tracker" = /);
  // The conversation began with no named files; the turn note now says so.
  const note = a._turnNote(profile, { facets: before }, { mode: 'approve' });
  assert.match(note, /\[Since this conversation began: the named project files are now:\n- Named project files: .*"tracker" = /);
  // A frame from before this feature has no files facet, and is compared as
  // having had none.
  const { files: _drop, ...oldFacets } = before;
  assert.match(a._turnNote(profile, { facets: oldFacets }, { mode: 'approve' }), /the named project files are now/);
  // Nothing changed since: no line.
  assert.doesNotMatch(a._turnNote(profile, { facets: a._frameFacets(profile) }, { mode: 'approve' }), /named project files/);
  // Every name forgotten: said so.
  const named = a._frameFacets(profile);
  profile.projectFiles = [];
  assert.match(a._turnNote(profile, { facets: named }, { mode: 'approve' }), /no project files are named now/);
});

// Code review follow-ups (2026-12-15).
test('a save for a profile no longer on screen is refused, not stored on the one that is', async (t) => {
  const { ws, profile, h, main, saves } = channels(t);
  const res = await h['project-files-add'](main, { path: path.join(ws, 'Tracker.xlsx'), name: 'tracker', profileId: 'some-other-profile' });
  assert.match(res.error, /profile on screen changed/);
  assert.equal(saves(), 0);
  assert.equal(profile.projectFiles, undefined);
  assert.equal((await h['project-files-add'](main, { path: path.join(ws, 'Tracker.xlsx'), name: 'tracker', profileId: 'p1' })).ok, true);
});

test('the Mailboxes and Ticket Center agents get no named-files line', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-pf-kinds-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const named = [{ name: 'tracker', path: path.join(ws, 'Tracker.xlsx'), note: '' }];
  const store = { data: { profiles: [], activeCloud: 'commercial', mailboxes: [] }, save() {}, flush() {}, activeProfile: () => null };
  const a = new Assistant({ store, dataDir: dir, userDataDir: dir, cloudName: (c) => c });
  for (const kind of ['email', 'ticket', 'dashboard']) {
    assert.equal(a._projectFilesText({ id: kind, kind, workspace: ws, contextDirs: [], projectFiles: named }), '', kind);
  }
  assert.match(a._projectFilesText({ id: 'pb', kind: 'playbook', workspace: ws, contextDirs: [], projectFiles: named }), /"tracker"/);
});
