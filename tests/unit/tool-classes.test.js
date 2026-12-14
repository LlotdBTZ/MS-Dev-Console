// The one classification of what each cockpit tool does (src/tool-classes.js).
// The assistant's MCP annotations, the handover brief's WROTE marker and the
// automatic-resume check all read it, so these tests hold the invariants that
// keep those three in agreement.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const classes = require('../../src/tool-classes');
const handoff = require('../../src/handoff');

const { WRITING_TOOLS, DESTRUCTIVE_TOOLS, OUTSIDE_TOOLS, LOCAL_WRITING_TOOLS, toolAnnotations } = classes;

// Every tool name the cockpit server registers, read from the source: each one
// is created with tool('<name>', ...) or, for the accounting drafts,
// draft('<name>', ...).
function registeredTools() {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'assistant.js'), 'utf8');
  const names = new Set();
  for (const m of src.matchAll(/\b(?:tool|draft)\(\s*'([a-z][a-z0-9_]+)'/g)) names.add(m[1]);
  return names;
}

test('handoff uses the shared WRITING_TOOLS set, not a copy', () => {
  assert.equal(handoff.WRITING_TOOLS, WRITING_TOOLS);
});

test('every destructive tool and every local write is also a write', () => {
  for (const name of DESTRUCTIVE_TOOLS) assert.ok(WRITING_TOOLS.has(name), `${name} is destructive but not in WRITING_TOOLS`);
  for (const name of LOCAL_WRITING_TOOLS) assert.ok(WRITING_TOOLS.has(name), `${name} is a local write but not in WRITING_TOOLS`);
});

test('every classified tool is a tool the cockpit actually registers', () => {
  const registered = registeredTools();
  assert.ok(registered.size > 40, `only found ${registered.size} registered tools; has the registration pattern changed?`);
  for (const set of [WRITING_TOOLS, DESTRUCTIVE_TOOLS, LOCAL_WRITING_TOOLS]) {
    for (const name of set) assert.ok(registered.has(name), `${name} is classified but never registered in assistant.js`);
  }
});

test('every tool the gate tracks as a change is classified as a write', () => {
  const { CHANGE_TOOLS } = require('../../src/assistant');
  for (const full of CHANGE_TOOLS) {
    const bare = full.replace(/^mcp__cockpit__/, '');
    assert.ok(WRITING_TOOLS.has(bare), `${bare} is in CHANGE_TOOLS but not WRITING_TOOLS`);
  }
});

test('tools that write are never advertised as read-only', () => {
  for (const name of ['ticket_create', 'make_docx', 'workspace_write', 'playbook_update_resolve', 'app_time_propose', 'task_update']) {
    const a = toolAnnotations(name);
    assert.equal(a.readOnlyHint, false, name);
    assert.equal(a.idempotentHint, false, name);
  }
});

test('annotations follow the classification', () => {
  assert.deepEqual(toolAnnotations('graph_write'), { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
  assert.deepEqual(toolAnnotations('graph_read'), { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
  // Local writes change Flightdeck's own files only, so they are not open-world.
  assert.equal(toolAnnotations('ticket_create').openWorldHint, false);
  assert.equal(toolAnnotations('workspace_write').openWorldHint, false);
  // A tool that reads the tenant and writes a file is both.
  const cap = toolAnnotations('capture_evidence');
  assert.equal(cap.readOnlyHint, false);
  assert.equal(cap.openWorldHint, true);
  assert.ok(OUTSIDE_TOOLS.has('capture_evidence'));
  // An unknown name is described as a local read, and the gate decides the rest.
  assert.deepEqual(toolAnnotations('no_such_tool'), { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
});
