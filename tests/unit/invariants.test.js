// Rules the source comments rely on that no single module can check for itself:
// which files may load what, values duplicated across files that must stay
// equal, and the guards that keep an operator's private file out of the repo
// and the installer. Most read source text, because the files involved load
// Electron or run in the renderer.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const SRC = path.join(ROOT, 'src');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function sourceFiles(dir = SRC) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...sourceFiles(p));
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

// The string value of `const NAME = '...'` in a file.
function constString(rel, name) {
  const m = new RegExp(`const ${name} = '([^']*)'`).exec(read(rel));
  assert.ok(m, `${rel} no longer declares ${name} as a string`);
  return m[1];
}

// The value of `const NAME = ['a', 'b']` in a file.
function constList(rel, name) {
  const m = new RegExp(`const ${name} = \\[([^\\]]*)\\]`).exec(read(rel));
  assert.ok(m, `${rel} no longer declares ${name} as a list`);
  return [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]);
}

test('only main.js loads calendar-write.js, so no agent can reach a calendar write', () => {
  const loaders = sourceFiles()
    .filter((f) => /require\(\s*['"]\.\/calendar-write(\.js)?['"]\s*\)/.test(fs.readFileSync(f, 'utf8')))
    .map((f) => path.relative(SRC, f));
  assert.deepEqual(loaders, ['main.js']);
});

test('the agent modules never name the calendar-edit token resource', () => {
  for (const rel of ['src/assistant.js', 'src/codex-mcp.js', 'src/handoff.js', 'src/subtasks.js', 'src/subtask-run.js', 'src/tool-classes.js']) {
    assert.equal(/calendarEdit/.test(read(rel)), false, `${rel} names calendarEdit`);
  }
});

test('local-portals.json is kept out of git and out of the installer', () => {
  const ignore = read('.gitignore').split(/\r?\n/).map((l) => l.trim());
  assert.ok(ignore.includes('src/local-portals.json'), '.gitignore must list src/local-portals.json');
  const pkg = JSON.parse(read('package.json'));
  assert.ok(pkg.build.files.includes('!src/local-portals.json'), 'package.json build.files must exclude src/local-portals.json');
});

test('the endpoint table covers exactly the clouds Flightdeck offers', () => {
  const { CLOUD_ENDPOINTS, endpointsFor, byCloud } = require('../../src/clouds');
  const { CLOUDS } = require('../../src/portals');
  assert.deepEqual(Object.keys(CLOUD_ENDPOINTS).sort(), CLOUDS.map((c) => c.id).sort());
  for (const c of CLOUDS) {
    // The sign-in host the cloud picker shows is the one sign-in goes to.
    assert.equal(new URL(endpointsFor(c.id).authority).host, c.login, c.id);
    assert.ok(endpointsFor(c.id).loginHosts.includes(c.login), c.id);
  }
  // Not clouds, however they are spelled.
  for (const id of ['__proto__', 'constructor', 'toString', 'dod', '', undefined]) {
    assert.equal(endpointsFor(id), null, String(id));
    assert.equal(byCloud('graph')[id], undefined, String(id));
  }
});

// The text of `const NAME = { ... };` (or `[ ... ];`) in a file: from the
// declaration to the first line that closes it at the left margin.
function constBlock(rel, name) {
  const text = read(rel);
  const start = text.indexOf(`const ${name} = `);
  assert.ok(start >= 0, `${rel} no longer declares ${name}`);
  const end = text.slice(start).search(/\n[}\]];/);
  assert.ok(end > 0, `${rel}: cannot find the end of ${name}`);
  // Line comments go: an apostrophe in one ("the CLI's aliases") would read as
  // the start of a string.
  return text.slice(start, start + end + 3).replace(/\/\/[^\n]*/g, '');
}
const quoted = (s) => [...s.matchAll(/'([^']*)'/g)].map((m) => m[1]);
// For an { engine: [...] } table: the text of each engine's list, whether it
// is written on one line (silos.js) or one row per line (assistant-panel.js), where the
// list closes at the same indent it opened at.
function engineLists(block) {
  const out = {};
  for (const m of block.matchAll(/^\s+(\w+): \[(.*)\],?$/gm)) out[m[1]] = m[2];
  for (const m of block.matchAll(/^( +)(\w+): \[\n([\s\S]*?)^\1\],?$/gm)) out[m[2]] = m[3];
  return out;
}

test('the model pickers offer exactly the models main accepts', () => {
  const choices = engineLists(constBlock('src/silos.js', 'MODEL_CHOICES'));
  const page = engineLists(constBlock('src/renderer/assistant-panel.js', 'ENGINE_MODELS'));
  for (const engine of ['claude', 'codex']) {
    // Each row of the page's list is ['id', 'Label']; the ids are every other string.
    const pageIds = quoted(page[engine]).filter((_, i) => i % 2 === 0);
    assert.deepEqual(pageIds, quoted(choices[engine]), `${engine}: assistant-panel.js ENGINE_MODELS vs silos.js MODEL_CHOICES`);
  }
  // The static select index.html draws before the first state push.
  const html = read('src/renderer/index.html');
  const select = html.slice(html.indexOf('<select id="asst-model">'), html.indexOf('</select>', html.indexOf('<select id="asst-model">')));
  assert.deepEqual([...select.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]), quoted(choices.claude), 'index.html #asst-model');
  // A worker may only be offered a model main accepts.
  const { CLAUDE_MODELS } = require('../../src/subtasks');
  for (const [id] of CLAUDE_MODELS) assert.ok(quoted(choices.claude).includes(id), `subtasks offers ${id}, which silos.js does not accept`);
  // Old saved values and the never-picked default mean the same on both sides.
  assert.deepEqual(quoted(constBlock('src/renderer/assistant-panel.js', 'LEGACY_MODEL_IDS')), quoted(constBlock('src/silos.js', 'LEGACY_MODEL_IDS')));
  const oneLine = (rel, name) => {
    const m = new RegExp(`const ${name} = (\\{[^\\n]*\\});`).exec(read(rel));
    assert.ok(m, `${rel}: ${name} is no longer a one-line object`);
    return m[1];
  };
  assert.equal(oneLine('src/renderer/assistant-panel.js', 'ENGINE_DEFAULT_MODEL'), oneLine('src/silos.js', 'DEFAULT_MODEL'));
});

test('values duplicated across files are still equal', () => {
  assert.equal(constString('src/app-api.js', 'RESOURCE_PREFIX'), constString('src/graph-auth.js', 'APP_PREFIX'));
  assert.equal(constString('src/calendar-write.js', 'RESOURCE'), constString('src/graph-auth.js', 'CALENDAR_EDIT'));
  const customApis = require('../../src/custom-apis');
  assert.deepEqual(constList('src/renderer/assistant-panel.js', 'CUSTOM_EFFORT_LEVELS'), customApis.EFFORT_LEVELS);
  assert.deepEqual(constList('src/renderer/assistant-panel.js', 'CUSTOM_EFFORT_DEFAULT'), customApis.DEFAULT_EFFORT_LEVELS);
});
