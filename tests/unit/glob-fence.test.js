// Glob patterns with braces and the file fence (Assistant._touchesTicketRepo,
// expandBraces in src/path-rules.js). The fence compares a pattern to a protected
// folder piece by piece, so a group holding a slash or a ".." has to be opened
// first, or it names another tenant's folder without matching it.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Assistant } = require('../../src/assistant');
const { expandBraces } = require('../../src/path-rules');

test('a brace pattern opens into every pattern it stands for', () => {
  const open = (p) => (expandBraces(p) || []).sort();
  assert.deepEqual(open('a/*.md'), ['a/*.md']);
  assert.deepEqual(open('{a/b,c}/*'), ['a/b/*', 'c/*']);
  assert.deepEqual(open('{a,{b,c/d}}x'), ['ax', 'bx', 'c/dx']);
  assert.deepEqual(open('{a,b}{1,2}'), ['a1', 'a2', 'b1', 'b2']);
  // An unclosed brace is an ordinary character, and hides no group after it.
  assert.deepEqual(open('{a/{b,c}'), ['{a/b', '{a/c']);
  assert.equal(expandBraces('{a,b}'.repeat(12)), null);
});

test('braces cannot spell a way into another profile\'s files', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-glob-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, 'data', 'ws-a');
  const other = path.join(root, 'data', 'ws-b');
  for (const d of [ws, other]) fs.mkdirSync(d, { recursive: true });
  const profile = { id: 'a', name: 'A', cloud: 'commercial', tenant: 'contoso', workspace: ws };
  const store = { data: { profiles: [profile], mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  const a = new Assistant({ store, dataDir: path.join(root, 'data'), userDataDir: path.join(root, 'ud'), cloudName: (c) => c });
  a._crossTenantRoots = () => [{ path: other, kind: 'private' }];
  a._privateCarveOuts = () => [ws];
  const reach = (pattern, tool = 'Glob') => a._touchesTicketRepo(profile, tool, { pattern });
  const abs = root.replace(/\\/g, '/');
  for (const p of [
    abs + '/data/ws-b/*',
    abs + '/{data/ws-b,zz}/**/*.md',
    abs + '/{zz,{yy,data/ws-b}}/*',
    '{../ws-b,zz}/*',
    '{..,zz}/ws-b/*',
  ]) assert.ok(reach(p), p + ' reaches the other workspace');
  assert.ok(reach('{a,b}'.repeat(12)), 'too many patterns to judge is refused');
  for (const p of ['**/*.{md,txt}', '{src/a,src/b}/*.js', '*.md']) assert.equal(reach(p), false, p);
});
