// The task tracker rules (src/tasks.js), on strings. Agents add or append; they
// never rename, re-prioritize or tick a task. Never point these at a real
// TASKS.md: the one file test below writes into a throwaway folder.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tasks = require('../../src/tasks');

const NOW = new Date(2026, 10, 12, 9, 30); // local time, so the stamp is predictable
const CTX = { source: 'test-agent', now: NOW };

const SAMPLE = [
  '# Tasks',
  '<!-- format guide',
  '- [ ] **Example inside a comment** #ignored',
  '-->',
  '',
  '## To Do',
  '',
  '- [ ] **Write the quarterly report** #acme !high',
  '  - obj: report sent to the client',
  '  - working: outline drafted',
  '  > keep it under ten pages',
  '  - [ ] collect figures',
  '  - [ ] draft summary',
  '',
  '- [ ] **Renew certificates**',
  '  - obj: certs renewed before expiry',
  '',
  '## Done',
  '',
  '- [x] **Old migration**',
  '  - obj: done long ago',
  '',
].join('\n');

test('parse reads columns, tasks, fields, details and subtasks, and skips comments', () => {
  const doc = tasks.parse(SAMPLE);
  assert.deepEqual(doc.columns.map((c) => c.name), ['To Do', 'Done']);
  assert.equal(doc.columns[1].closed, true);
  assert.equal(doc.columns[1].done, true);
  const [report, certs] = doc.columns[0].tasks;
  assert.equal(doc.columns[0].tasks.length, 2);
  assert.equal(report.title, 'Write the quarterly report');
  assert.deepEqual(report.tags, ['#acme']);
  assert.equal(report.mark, 'high');
  assert.equal(report.fields.obj, 'report sent to the client');
  assert.deepEqual(report.details, ['keep it under ten pages']);
  assert.deepEqual(report.subtasks.map((s) => s.text), ['collect figures', 'draft summary']);
  assert.equal(certs.title, 'Renew certificates');
  assert.equal(doc.columns[1].tasks[0].checked, true);
});

test('parse keeps a BOM and CRLF line endings', () => {
  const doc = tasks.parse('\uFEFF## To Do\r\n- [ ] **A**\r\n');
  assert.equal(doc.bom, true);
  assert.equal(doc.eol, '\r\n');
  assert.equal(doc.columns[0].tasks[0].title, 'A');
});

test('add puts a new task at the end of the first open column', () => {
  const p = tasks.plan(SAMPLE, { action: 'add', title: 'Call the vendor', obj: 'vendor confirmed the date', tags: ['acme'] }, CTX);
  assert.equal(p.ok, true);
  assert.equal(p.column, 'To Do');
  assert.deepEqual(p.changes, [
    '- [ ] **Call the vendor** #acme',
    '  - obj: vendor confirmed the date',
    '  - ctx: test-agent',
    '  - created: 2026-11-12T09:30',
  ]);
  const after = tasks.parse(p.text);
  assert.deepEqual(after.columns[0].tasks.map((t) => t.title), ['Write the quarterly report', 'Renew certificates', 'Call the vendor']);
  assert.equal(after.columns[1].tasks.length, 1, 'the Done column is untouched');
});

test('add refuses duplicates, bad priorities, comment markers in titles and secrets', () => {
  assert.match(tasks.plan(SAMPLE, { action: 'add', title: 'renew  CERTIFICATES', obj: 'x' }, CTX).error, /already exists/);
  assert.match(tasks.plan(SAMPLE, { action: 'add', title: 'New', obj: 'x', pri: 'P9' }, CTX).error, /P1, P2, P3 or P4/);
  assert.match(tasks.plan(SAMPLE, { action: 'add', title: 'Bad **title**', obj: 'x' }, CTX).error, /cannot contain/);
  assert.match(tasks.plan(SAMPLE, { action: 'add', title: 'New', obj: 'x', due: 'tomorrow' }, CTX).error, /YYYY-MM-DD/);
  // A comment marker would hide every later task from the parser; it is broken up.
  const c = tasks.plan(SAMPLE, { action: 'add', title: 'Has <!-- marker', obj: 'x' }, CTX);
  assert.equal(c.ok, true);
  assert.equal(tasks.parse(c.text).columns[0].tasks.length, 3);
});

test('add and update refuse a file with no columns, and unknown actions', () => {
  assert.match(tasks.plan('just some text', { action: 'add', title: 'x', obj: 'y' }, CTX).error, /no "## " columns/);
  assert.match(tasks.plan(SAMPLE, { action: 'delete', match: 'report' }, CTX).error, /"add" or "update"/);
});

test('update appends working, details and subtasks, and ticks a named subtask', () => {
  const p = tasks.plan(SAMPLE, {
    action: 'update', match: 'quarterly', working: 'figures collected', details: ['finance sent the numbers'],
    subtasks: ['proofread'], subtasks_done: ['collect'],
  }, CTX);
  assert.equal(p.ok, true);
  assert.deepEqual(p.changes, ['working: figures collected', 'detail: finance sent the numbers', 'subtask done: collect figures', 'new subtask: proofread']);
  const t = tasks.parse(p.text).columns[0].tasks[0];
  assert.equal(t.fields.working, 'figures collected');
  assert.deepEqual(t.details, ['keep it under ten pages', 'finance sent the numbers']);
  assert.deepEqual(t.subtasks.map((s) => [s.text, s.checked]), [['collect figures', true], ['draft summary', false], ['proofread', false]]);
  assert.equal(t.checked, false, 'the task itself is never ticked');
});

test('update never renames, re-prioritizes or retags a task', () => {
  assert.match(tasks.plan(SAMPLE, { action: 'update', match: 'report', title: 'New name' }, CTX).error, /never renames/);
  for (const k of ['obj', 'pri', 'due', 'project', 'tags']) {
    const v = k === 'tags' ? ['x'] : 'x';
    assert.match(tasks.plan(SAMPLE, { action: 'update', match: 'report', [k]: v }, CTX).error, /the operator's after that/, k);
  }
});

test('likely_done tags the task for the operator instead of ticking it', () => {
  const p = tasks.plan(SAMPLE, { action: 'update', match: 'certificates', likely_done: true }, CTX);
  assert.equal(p.ok, true);
  const t = tasks.parse(p.text).columns[0].tasks[1];
  assert.ok(t.tags.includes(tasks.LIKELY_DONE));
  assert.equal(t.checked, false);
  assert.match(t.fields.working, /confirm and check off/);
});

test('update reports missing and ambiguous matches', () => {
  assert.match(tasks.plan(SAMPLE, { action: 'update', match: 'nothing like this', working: 'x' }, CTX).error, /No task title contains/);
  const twice = SAMPLE.replace('## Done', '- [ ] **Write the quarterly summary**\n\n## Done');
  assert.match(tasks.plan(twice, { action: 'update', match: 'write the quarterly', working: 'x' }, CTX).error, /2 tasks match/);
});

test('apply writes only if the file still holds the planned text, and only the approved plan', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-tasks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'TASKS.md');
  fs.writeFileSync(file, SAMPLE);
  const args = { action: 'update', match: 'certificates', working: 'ordered' };

  const approved = tasks.planSignature(tasks.plan(SAMPLE, args, CTX));
  // Someone else edits the file after the card was shown: the plan no longer matches.
  fs.writeFileSync(file, SAMPLE.replace('Renew certificates', 'Renew TLS certificates'));
  const refused = tasks.apply(file, args, { ...CTX, expect: approved });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /changed after the operator approved/);
  assert.match(fs.readFileSync(file, 'utf8'), /Renew TLS certificates/, 'nothing was written');

  fs.writeFileSync(file, SAMPLE);
  const ok = tasks.apply(file, args, { ...CTX, expect: approved });
  assert.equal(ok.ok, true);
  assert.match(fs.readFileSync(file, 'utf8'), /- working: ordered/);
});
