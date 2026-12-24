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

test('the endpoint table covers exactly the Microsoft clouds Flightdeck offers', () => {
  const { CLOUD_ENDPOINTS, OTHER_PROVIDER_CLOUDS, endpointsFor, byCloud, providerOf } = require('../../src/clouds');
  const { CLOUDS, PORTALS } = require('../../src/portals');
  const microsoft = CLOUDS.filter((c) => c.provider === 'microsoft');
  assert.deepEqual(Object.keys(CLOUD_ENDPOINTS).sort(), microsoft.map((c) => c.id).sort());
  // Every other cloud is listed in clouds.js with the provider the catalog
  // gives it, so graph-auth can refuse it without loading the catalog.
  assert.deepEqual(Object.keys(OTHER_PROVIDER_CLOUDS).sort(), CLOUDS.filter((c) => c.provider !== 'microsoft').map((c) => c.id).sort());
  for (const c of CLOUDS) {
    assert.equal(providerOf(c.id), c.provider, c.id);
    assert.equal(typeof c.gov, 'boolean', c.id);
    assert.ok(Array.isArray(PORTALS[c.id]) && PORTALS[c.id].length > 0, c.id + ' has no portal list');
  }
  for (const c of microsoft) {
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

// The mode picker decides whether the next message can change a tenant, so it
// sits in the composer's action row, in view when Send is pressed, and not in the
// collapsed settings block behind the gear.
test('the assistant mode picker is in the composer, not the settings block', () => {
  const html = read('src/renderer/index.html');
  // Every marker must be found and in page order, or a slice below would be
  // empty and its assertion would pass without checking anything.
  const at = (s, from = 0) => { const i = html.indexOf(s, from); assert.ok(i >= 0, `index.html no longer contains ${s}`); return i; };
  const c0 = at('id="asst-controls"');
  const c1 = at('id="asst-find"', c0);
  const a0 = at('class="asst-actions"', c1);
  const a1 = at('</form>', a0);
  const controls = html.slice(c0, c1);
  const actions = html.slice(a0, a1);
  assert.ok(!controls.includes('id="asst-mode"'), 'asst-mode is back in the collapsed settings block');
  assert.equal(actions.split('id="asst-mode"').length - 1, 1, 'asst-mode must appear once in .asst-actions');
  const sel = actions.slice(actions.indexOf('<select id="asst-mode"'), actions.indexOf('</select>', actions.indexOf('<select id="asst-mode"')));
  assert.deepEqual([...sel.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]), ['approve', 'auto', 'read']);
});

// Attach and Dictate are icon buttons in the composer row. With no visible word,
// the tooltip and aria-label are their only names, so both must stay.
test('the composer icon buttons keep their names', () => {
  const html = read('src/renderer/index.html');
  for (const id of ['asst-attach', 'asst-mic']) {
    const m = new RegExp(`<button[^>]*id="${id}"[^>]*>`).exec(html);
    assert.ok(m, `${id} is gone`);
    assert.ok(/class="[^"]*\basst-icon\b/.test(m[0]), `${id} lost its asst-icon class`);
    assert.ok(/aria-label="[^"]+"/.test(m[0]) && /title="[^"]+"/.test(m[0]), `${id} needs a title and an aria-label`);
  }
  // The voice code rewrites the mic's label while listening; it must set both.
  const voice = read('src/renderer/voice-controls.js');
  assert.ok(/mic\.setAttribute\('aria-label'/.test(voice) && /mic\.title =/.test(voice), 'voiceButtons no longer names the mic');
});

// Each Center or pane opens with a paragraph the operator reads once; it is
// folded into a closed details element so it does not push the content down.
test('the panel intro paragraphs are folded away by default', () => {
  const html = read('src/renderer/index.html');
  const css = read('src/renderer/style.css');
  const panels = ['dashboard-panel', 'mailbox-panel', 'playbook-panel', 'ticket-panel'];
  const summaries = new Set();
  for (const id of panels) {
    const start = html.indexOf(`<section id="${id}"`);
    assert.ok(start >= 0, `${id} is gone`);
    const body = html.slice(start, html.indexOf('</section>', start));
    const m = /<details class="panel-intro"([^>]*)>\s*<summary>([^<]+)<\/summary>\s*<p class="(?:mbx-sub|asst-note)">[\s\S]*?<\/p>\s*<\/details>/.exec(body);
    assert.ok(m, `${id} needs a .panel-intro with a summary and its paragraph inside`);
    assert.ok(!/\bopen\b/.test(m[1]), `${id}: .panel-intro must start closed`);
    summaries.add(m[2].trim());
  }
  // Each summary names its own page, so a screen reader can tell the four apart.
  assert.equal(summaries.size, panels.length, 'every panel-intro summary must be different');
  // The Dashboard's full-width rule has to follow the paragraph into the details element.
  assert.ok(/#dashboard-panel\s+\.panel-intro\s*>\s*\.mbx-sub/.test(css), 'the Dashboard intro lost its full-width rule');
  // The reason subjects are hidden is a safety note: it stays outside the fold.
  const dash = html.slice(html.indexOf('<section id="dashboard-panel"'), html.indexOf('</section>', html.indexOf('<section id="dashboard-panel"')));
  const fold = /<details class="panel-intro"[\s\S]*?<\/details>/.exec(dash)[0];
  assert.ok(/<p class="panel-intro-note">[^<]*Meeting subjects stay hidden/.test(dash), 'the hidden-subjects note is gone from the Dashboard');
  assert.ok(!fold.includes('Meeting subjects stay hidden'), 'the hidden-subjects note went back behind the fold');
});

// The Playbook and Ticket Centers go two-pane when the stage is wide
// (style.css "Two-pane Centers", app.js applySplit). Three things would break it
// without any test failing: the grid rule losing its :not([hidden]) guard (a
// Center would stay on screen after it was left), a detail pane losing its empty
// state, and a list/detail toggle written by hand again, which would show one
// pane in the layout that is meant to show both.
test('the two-pane Centers keep their guard, empty state and one toggle', () => {
  const html = read('src/renderer/index.html');
  const css = read('src/renderer/style.css');
  const app = read('src/renderer/app.js');
  for (const id of ['pbc-detail', 'tk-detail']) {
    const i = html.indexOf(`<div id="${id}"`);
    assert.ok(i >= 0, `${id} is gone`);
    assert.ok(/^<div id="[^"]+" hidden>\s*(?:<!--[\s\S]*?-->\s*)?<p class="split-empty">/.test(html.slice(i)), `${id} must start with its .split-empty line`);
  }
  for (const panel of ['playbook-panel', 'ticket-panel']) {
    assert.ok(css.includes(`body.stage-wide #${panel}:not([hidden])`), `${panel}: the two-pane grid rule lost its :not([hidden]) guard`);
  }
  assert.ok(/const SPLIT_MIN_STAGE_PX = \d+;/.test(app), 'SPLIT_MIN_STAGE_PX is gone');
  // Back climbs to the suite only for a playbook opened from that suite's member
  // button. A list row opens with no suite; setting pbcBackTo anywhere else
  // would let a stale suite be where Back goes, now that the list stays clickable.
  assert.ok(/async function openPlaybookDetail\(id, \{ fromSuite = null \} = \{\}\)/.test(app), 'openPlaybookDetail lost its fromSuite argument');
  assert.equal((app.match(/pbcBackTo = [^n;]/g) || []).length, 1, 'pbcBackTo is assigned outside openPlaybookDetail again');
  // A read that lands after a newer click, or after a close, is dropped.
  assert.ok(/pbcDetailSeq\+\+; \/\/ a read still out/.test(app) && (app.match(/const seq = \+\+pbcDetailSeq;/g) || []).length === 2, 'the playbook detail lost its sequence guard');
  for (const id of ['pbc-browse', 'pbc-detail', 'tk-browse', 'tk-detail']) {
    assert.ok(!app.includes(`$('${id}').hidden`), `app.js toggles #${id} by hand; use applyPlaybookSplit / applyTicketSplit`);
  }
});

// The banner's height is written in three places that must agree: the CSS
// variables, and BANNER_H / BAR_H in main.js, which is where the portal view is
// placed before the page reports its own measurement and which Windows uses for
// the caption strip. main.js says they once disagreed by two pixels.
test('the banner height is the same in style.css and main.js', () => {
  const css = read('src/renderer/style.css');
  const main = read('src/main.js');
  const cssPx = (name) => { const m = new RegExp(`--${name}:\\s*(\\d+)px`).exec(css); assert.ok(m, `--${name} is gone from style.css`); return Number(m[1]); };
  const jsNum = (name) => { const m = new RegExp(`const ${name} = (\\d+);`).exec(main); assert.ok(m, `${name} is gone from main.js`); return Number(m[1]); };
  assert.equal(jsNum('BANNER_H'), cssPx('banner-h'), 'BANNER_H vs --banner-h');
  assert.equal(jsNum('BAR_H'), cssPx('bar-h'), 'BAR_H vs --bar-h');
  assert.equal(cssPx('banner-h'), cssPx('bar-h') + cssPx('strip-h'), '--banner-h must be --bar-h plus --strip-h');
  // The terminal panel keeps 128px of portal above it: the banner plus that, in the
  // stylesheet's cap and in the script's clamp. They drifted by 12px when the banner shrank.
  const keep = /const TERM_KEEP_ABOVE = (\d+);/.exec(read('src/renderer/terminal-panel.js'));
  assert.ok(keep, 'TERM_KEEP_ABOVE is gone from terminal-panel.js');
  assert.equal(Number(keep[1]), cssPx('banner-h') + 128, 'TERM_KEEP_ABOVE must be --banner-h plus 128');
  assert.ok(css.includes('max-height: calc(100vh - var(--banner-h) - 128px);'), 'the #term-panel cap no longer keeps 128px of portal');
});

// The bar is the title bar, and Windows draws the caption buttons over its right
// edge. Measured on the real page (not in CI): without the narrow-window rules the
// right-hand controls were pushed off the end below ~1600px and two cloud names
// wrapped. They have to stay at the END of the file, after the base .cloud-seg,
// .pbc-seg, .ctl and #bar rules, or equal-specificity base rules would win again.
test('the narrow-window header rules stay at the end of style.css', () => {
  const css = read('src/renderer/style.css');
  const at = css.indexOf('narrow windows');
  assert.ok(at > 0, 'the narrow-windows block is gone');
  const tail = css.slice(at);
  for (const w of [1800, 1600, 1380, 1260, 1180, 1080]) assert.ok(tail.includes(`@media (max-width: ${w}px)`), `no ${w}px tier`);
  assert.ok(tail.includes('.cloud-seg, .pbc-seg { white-space: nowrap; }'), 'the cloud and Center buttons may wrap again');
  // Nothing may be defined for these after the block, which is what "end of the file" protects.
  for (const sel of ['.cloud-seg {', '.pbc-seg {', '.ctl {', '#bar {', '#profile-chip {']) {
    assert.ok(css.lastIndexOf(`\n${sel}`) < at, `${sel.trim()} is defined after the narrow-windows block, and would override it`);
  }
});

// The profile quick switch (Ctrl+Shift+P) crosses four files: main takes the key,
// the preload hands the event over, the page opens the palette in profiles mode, and
// index.html loads the ordering module before app.js uses it. Dropping any one leaves
// a shortcut that does nothing, with no test failing.
test('the profile quick switch is wired from main to the palette', () => {
  const main = read('src/main.js');
  const preload = read('src/preload.js');
  const app = read('src/renderer/app.js');
  const html = read('src/renderer/index.html');
  assert.ok(/ctrl && input\.shift && key === 'p'\) return win\.webContents\.send\('profile-quick-switch'\)/.test(main), 'main no longer takes Ctrl+Shift+P');
  assert.ok(/onProfileQuickSwitch: \(cb\) => ipcRenderer\.on\('profile-quick-switch'/.test(preload), 'the preload lost onProfileQuickSwitch');
  assert.ok(/window\.cockpit\.onProfileQuickSwitch\(\(\) => openPalette\('profiles'\)\)/.test(app), 'the page no longer opens the palette in profiles mode');
  assert.ok(html.indexOf('recent-profiles.js') > 0 && html.indexOf('recent-profiles.js') < html.indexOf('src="app.js"'), 'recent-profiles.js must load before app.js');
  // Switching profile is a main-window action: the popout never offers it.
  assert.ok(/if \(POPOUT\) return;\s*\/\/ Nor over a dialog/.test(app), 'the popout can open the profile switch');
  // Not over a dialog tied to one profile, and a spoken portal jump never lands in the profile list.
  assert.ok(/'modal-backdrop', 'notes-editor-backdrop', 'cal-editor-backdrop', 'fav-backdrop'/.test(app), 'the profile switch can open over a profile dialog');
  assert.ok(/\$\('palette-backdrop'\)\.hidden \|\| paletteMode !== 'portals'/.test(read('src/renderer/voice-controls.js')), 'a voice jump can land in the profile switch');
  // Only the profile list's own id goes to main, through the existing guarded channel.
  assert.ok(/window\.cockpit\.selectProfile\(item\.id\)/.test(app), 'a profile row no longer switches through selectProfile');
});

// The profile chip shows a quiet count of other profiles whose assistant is working.
// It must never light the attention dot (a run going needs nothing from the operator;
// 3.7.26 left it off on purpose), so the dot is still decided by the runs that are NOT
// working, and the count must not shrink away in a narrow bar.
test('the profile chip counts working runs without lighting its attention dot', () => {
  const app = read('src/renderer/app.js');
  const css = read('src/renderer/style.css');
  // The attention runs are the ones that are not working, and the dot follows those.
  assert.ok(/const runs = \w+\.filter\(\(\[, ?s\]\) => s !== 'working'\)/.test(app), 'the attention runs must exclude working ones');
  assert.ok(/chip\.classList\.toggle\('attn',[^)]*\bruns\.length/.test(app), 'the attention dot no longer follows the non-working runs');
  assert.ok(/'pc-run'/.test(app), 'the chip lost its running count');
  const rule = /#profile-chip \.pc-run \{[^}]*\}/.exec(css);
  assert.ok(rule && /flex: none;/.test(rule[0]), '.pc-run must not shrink in a narrow bar');
  assert.ok(!/animation/.test(rule[0]), 'the count is quiet: no animation');
  // It sheds its own width as the window narrows, rather than crowding the name out.
  assert.ok(/@media \(max-width: 1180px\)[^@]*#profile-chip \.pc-run/.test(css) && /@media \(max-width: 1080px\)[^@]*#profile-chip \.pc-run \{ display: none; \}/.test(css), 'the running count no longer sheds width in a narrow bar');
});

// The bar's More menu holds Copy address and Open in browser. It reuses their old
// ids so the handlers and the disabled state keep working, and it must tell main
// to uncover the portal (setModal) while it is open, or the native view paints over it.
test('the More menu holds the copy and open buttons and registers as an overlay', () => {
  const html = read('src/renderer/index.html');
  const app = read('src/renderer/app.js');
  const bar = html.slice(html.indexOf('id="bar"'), html.indexOf('id="strip"'));
  assert.ok(bar.includes('id="more-toggle"'), 'the bar lost its More button');
  assert.ok(!bar.includes('id="copy-url"') && !bar.includes('id="open-ext"'), 'copy-url / open-ext are back in the bar');
  const pop = /<div id="more-pop"[\s\S]*?<\/div>/.exec(html);
  assert.ok(pop && pop[0].includes('id="copy-url"') && pop[0].includes('id="open-ext"'), 'the More menu lost a button');
  assert.ok(/setModal\('morePop', true\)/.test(app) && /setModal\('morePop', false\)/.test(app), 'the More menu no longer registers as an overlay');
  assert.ok(/up\('more-pop'\)/.test(app) && /closeMorePop\(\);\s*closePatchNotes/.test(app), 'Escape no longer closes the More menu');
});

// The installed exe's Electron fuses (docs/DECISIONS.md, 2026-12-17). Smoke
// runs use the dev electron.exe, which fuses never touch, so nothing else would
// notice one being dropped or flipped. Each was checked on a packed build:
// grantFileProtocolExtraPrivileges stays on because turning it off left the
// main window blank (index.html failed with ERR_FILE_NOT_FOUND), and
// cookie encryption cannot be turned off again without losing every sign-in.
test('the installer build keeps its Electron fuses', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.deepEqual(pkg.build.electronFuses, {
    runAsNode: false,
    enableCookieEncryption: true,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    loadBrowserProcessSpecificV8Snapshot: false,
    grantFileProtocolExtraPrivileges: true,
  });
});

// Every window and view the app constructs states its isolation instead of
// relying on Electron's defaults (sandbox has been on by default since Electron
// 20, but a default can change, and the popout renders agent-written text
// through the full preload). Windows a portal opens itself (window.open, through
// the setWindowOpenHandler calls in main.js) are not constructed here: they
// inherit their opener's webPreferences and session, so they are sandboxed
// because every opener is. Reads each constructor's webPreferences from the
// source text: comments are dropped first, and the object is closed by counting
// braces, so a commented-out key or a nested object cannot fool the check.
test('every BrowserWindow and WebContentsView the app creates sets sandbox, contextIsolation and no nodeIntegration', () => {
  const objectAt = (src, at) => {
    const open = src.indexOf('{', at);
    for (let i = open, depth = 0; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}' && --depth === 0) return src.slice(open, i + 1);
    }
    return '';
  };
  const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  let found = 0;
  for (const file of sourceFiles()) {
    const src = fs.readFileSync(file, 'utf8');
    const ctor = /new (BrowserWindow|WebContentsView|BrowserView)\(/g;
    let m;
    while ((m = ctor.exec(src))) {
      const where = path.relative(ROOT, file) + ' line ' + src.slice(0, m.index).split('\n').length;
      const options = stripComments(objectAt(src, m.index));
      const at = options.indexOf('webPreferences:');
      assert.ok(at >= 0, where + ': ' + m[1] + ' has no webPreferences');
      const prefs = objectAt(options, at);
      assert.match(prefs, /\bsandbox:\s*true\b/, where + ': sandbox: true missing');
      assert.match(prefs, /\bcontextIsolation:\s*true\b/, where + ': contextIsolation: true missing');
      assert.match(prefs, /\bnodeIntegration:\s*false\b/, where + ': nodeIntegration: false missing');
      found++;
    }
  }
  assert.ok(found >= 6, 'expected at least the 6 known windows and views, found ' + found);
});

// The Release workflow's safety rests on a few lines (docs/DECISIONS.md, Releases
// built in CI): started by hand only, a read-only token everywhere but the
// publish job, which runs only when publish was ticked on main, and every
// action pinned to a commit. Read as text, since js-yaml is not a dependency.
test('the Release workflow publishes only when asked, from main, with the only write token', () => {
  const yml = read('.github/workflows/release.yml');
  const on = /^on:\n([\s\S]*?)^\S/m.exec(yml);
  assert.ok(on && /^ {2}workflow_dispatch:/m.test(on[1]), 'release.yml must be started by workflow_dispatch');
  assert.deepEqual([...on[1].matchAll(/^ {2}(\w+):/gm)].map((m) => m[1]), ['workflow_dispatch'], 'release.yml must have no other trigger');
  assert.match(yml, /^permissions:\n {2}contents: read\n/m, 'the workflow default token must be read-only');
  const publish = yml.slice(yml.indexOf('\n  publish:\n'));
  const build = yml.slice(yml.indexOf('\n  build:\n'), yml.indexOf('\n  desktop:\n'));
  assert.ok(build.length > 0 && publish.length > 0, 'release.yml must have a build job and a publish job');
  assert.doesNotMatch(build, /permissions:|contents: write/, 'the build job must keep the read-only token');
  assert.match(publish, /\n {4}needs: build\n/, 'publish must wait for build, and only for build');
  // Until the macOS and Linux builds are ready to publish (the backlog), publish reads
  // only the Windows artifact, and the desktop artifacts are named so no
  // release* pattern could pick them up.
  assert.match(publish, /\n {10}name: release\n/, 'publish must download only the Windows release artifact');
  assert.doesNotMatch(publish, /pattern:|merge-multiple|release-\*|installer-/, 'publish must not take the macOS or Linux files');
  // The macOS and Linux jobs sit between build and publish: after the gates, read-only, no token, no publishing.
  const desktop = yml.slice(yml.indexOf('\n  desktop:\n'), yml.indexOf('\n  publish:\n'));
  assert.ok(desktop.length > 0, 'release.yml must have a desktop job');
  assert.match(desktop, /\n {4}needs: build\n/, 'desktop must wait for the build job and its gates');
  assert.match(desktop, /\n {4}if: github\.ref == 'refs\/heads\/main'\n/, 'desktop must run on main only');
  assert.match(desktop, /persist-credentials: false/, 'desktop checkout must keep no credentials');
  assert.doesNotMatch(desktop, /permissions:|contents: write|GH_TOKEN|secrets\.|gh release/, 'desktop must hold no token and publish nothing');
  assert.match(desktop, /\n {10}name: installer-\$\{\{ matrix\.platform \}\}\n/, 'desktop artifacts must not be named release*');
  assert.match(publish, /\n {4}if: inputs\.publish && github\.ref == 'refs\/heads\/main'\n/, 'publish must run only when ticked, on main');
  assert.match(publish, /\n {4}permissions:\n {6}contents: write\n/, 'publish holds the write token');
  assert.match(build, /\n {4}if: github\.ref == 'refs\/heads\/main'\n/, 'build must run on main only');
  assert.match(build, /persist-credentials: false/, 'checkout must keep no credentials');
  assert.match(build, /npm run release -- --ci /, 'build must run the release gates in --ci mode');
  // Every token the workflow hands out is the job's own (read-only in build,
  // write only in publish), never a stored secret with wider reach.
  const tokens = [...yml.matchAll(/GH_TOKEN:\s*(.+)/g)].map((m) => m[1].trim());
  assert.ok(tokens.length >= 2, 'expected GH_TOKEN in the build and publish steps');
  for (const t of tokens) assert.equal(t, '${{ github.token }}', 'GH_TOKEN must be the job token, not ' + t);
  assert.doesNotMatch(yml, /secrets\./, 'release.yml must use no stored secrets');
  // A publish run asks for the smoke:signed-in status (scripts/signed-in-gate.js).
  assert.match(yml, /^permissions:\n {2}contents: read\n(?: {2}#.*\n)* {2}statuses: read\n/m, 'the workflow must be able to read commit statuses');
  const rel = read('scripts/release.js');
  assert.ok(rel.includes('if (!signedInGate.passed(statuses)) {') && rel.includes('else fail(signedInGate.refusal(statuses, head));'), 'release.js must refuse to publish without a smoke:signed-in pass');
  assert.ok(rel.indexOf('signedInGate.passed(') < rel.indexOf("step('npm run dist')"), 'the gate must be asked before the build');
});

// The PR check starts the app (so a broken window is caught before the merge), and
// the secret scan covers every change with a checked binary (docs/DECISIONS.md).
test('a PR runs the smoke test, and the secret scan can be skipped by no path', () => {
  const pr = read('.github/workflows/pr-check.yml');
  assert.match(pr, /^ {8}run: npm run smoke$/m, 'pr-check.yml must run the smoke test');
  assert.match(pr, /^permissions:\n {2}contents: read\n\n/m, 'pr-check.yml must keep a read-only token');
  // The Linux smoke job: the app on a virtual display, sandbox on (SUID helper).
  const portable = read('.github/workflows/portable-check.yml');
  assert.match(portable, /^ {8}run: xvfb-run -a .*npm run smoke$/m, 'portable-check.yml must run the smoke test on Linux');
  assert.match(portable, /chmod 4755 node_modules\/electron\/dist\/chrome-sandbox/, 'the Linux smoke test must keep the sandbox on');
  assert.doesNotMatch(portable, /--no-sandbox/, 'the Linux smoke test must not turn the sandbox off');
  // The runner has no keyring; the smoke test relaxes its vault checks only
  // when told so, never by itself.
  assert.match(portable, /^ {10}SMOKE_EXPECT_VAULT: '0'$/m, 'the Linux smoke job must say it has no keyring');
  // The built .deb, installed and started (tests/smoke/deb.smoke.js).
  assert.match(portable, /^ {8}run: xvfb-run -a .*npm run smoke:deb$/m, 'portable-check.yml must smoke-test the installed .deb');
  const scan = read('.github/workflows/secret-scan.yml');
  const on = /^on:\n([\s\S]*?)^\S/m.exec(scan);
  assert.ok(on && /^ {2}pull_request:/m.test(on[1]) && /^ {2}push:/m.test(on[1]), 'secret-scan.yml must run on pull requests and pushes');
  assert.doesNotMatch(on[1], /paths/, 'secret-scan.yml must have no path filter');
  assert.match(scan, /^permissions:\n {2}contents: read\n\n/m, 'secret-scan.yml must keep a read-only token');
  assert.match(scan, /fetch-depth: 0/, 'the scan needs every commit, not the last one');
  assert.match(scan, /GITLEAKS_SHA256: [0-9a-f]{64}\n/);
  assert.ok(scan.indexOf('sha256sum --check --strict') > 0 && scan.indexOf('sha256sum --check --strict') < scan.indexOf('tar -xzf'), 'the download must be checked before it is unpacked');
  const runs = [...scan.matchAll(/"\$RUNNER_TEMP\/gitleaks" (\w+)([^'\n]*)/g)];
  assert.deepEqual(runs.map((m) => m[1]), ['git', 'dir']);
  for (const m of runs) assert.match(m[2], /--redact/, 'a finding must not be printed in the log');
  assert.doesNotMatch(scan, /continue-on-error/);
});

test('every GitHub Action is pinned to a full commit SHA', () => {
  for (const f of fs.readdirSync(path.join(ROOT, '.github', 'workflows'))) {
    for (const m of read('.github/workflows/' + f).matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)) {
      assert.match(m[1], /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, f + ': ' + m[1] + ' is not pinned to a commit SHA');
    }
  }
});

// No fuse covers Chromium's own DevTools switches, so main.js refuses them in an
// installed build, before the data folder is chosen (docs/DECISIONS.md).
test('an installed build refuses the remote debugging switches before choosing its data folder', () => {
  const src = read('src/main.js');
  const guard = src.search(/if \(app\.isPackaged && \(app\.commandLine\.hasSwitch\('remote-debugging-port'\) \|\| app\.commandLine\.hasSwitch\('remote-debugging-pipe'\)\)\) \{\s*process\.exit\(1\);/);
  assert.ok(guard >= 0, 'src/main.js no longer exits on --remote-debugging-port / --remote-debugging-pipe in a packaged build');
  assert.ok(guard < src.indexOf("app.setPath('userData'"), 'the debugging-switch guard must run before userData is set');
});

test('values duplicated across files are still equal', () => {
  assert.equal(constString('src/app-api.js', 'RESOURCE_PREFIX'), constString('src/graph-auth.js', 'APP_PREFIX'));
  assert.equal(constString('src/calendar-write.js', 'RESOURCE'), constString('src/graph-auth.js', 'CALENDAR_EDIT'));
  const customApis = require('../../src/custom-apis');
  assert.deepEqual(constList('src/renderer/assistant-panel.js', 'CUSTOM_EFFORT_LEVELS'), customApis.EFFORT_LEVELS);
  assert.deepEqual(constList('src/renderer/assistant-panel.js', 'CUSTOM_EFFORT_DEFAULT'), customApis.DEFAULT_EFFORT_LEVELS);
});

test('the PR check and the release retry the signature check on the same registry errors', () => {
  const workflow = read('.github/workflows/pr-check.yml');
  const m = /\$transient = '([^']+)'/.exec(workflow);
  assert.ok(m, 'pr-check.yml no longer sets $transient');
  const release = constString('scripts/release.js', 'TRANSIENT_SIGNATURE_ERRORS').replace(/\\\\/g, '\\');
  assert.equal(m[1], release);
  // What it is for: a registry failure retries, a signature failure does not.
  const re = new RegExp(release, 'm');
  assert.equal(re.test('npm error code FETCH_ERROR\nnpm error invalid json response body at https://registry.npmjs.org/-/npm/v1/attestations/x'), true);
  assert.equal(re.test('npm error code E503'), true);
  assert.equal(re.test('npm ERR! code ECONNRESET'), true);
  assert.equal(re.test('1 package has an invalid registry signature:\n  x@1.0.0 (ETIMEDOUT in its description)'), false);
  assert.equal(re.test('npm error code EINTEGRITY'), false);
  // The waits between tries are the same in both, and the job's timeout
  // leaves room for all of them on top of the rest of the check.
  const wf = /\$waits = @\(([^)]*)\)/.exec(workflow);
  assert.ok(wf, 'pr-check.yml no longer sets $waits');
  const rel = /const SIGNATURE_RETRY_WAITS_S = \[([^\]]*)\]/.exec(read('scripts/release.js'));
  assert.ok(rel, 'release.js no longer sets SIGNATURE_RETRY_WAITS_S');
  const nums = (s) => s.split(',').map((x) => Number(x.trim()));
  assert.deepEqual(nums(wf[1]), nums(rel[1]));
  // Each try is bounded by the same npm fetch flags in both.
  const relFlags = /const SIGNATURE_FETCH_FLAGS = \[([^\]]*)\]/.exec(read('scripts/release.js'));
  assert.ok(relFlags, 'release.js no longer sets SIGNATURE_FETCH_FLAGS');
  const flags = relFlags[1].split(',').map((x) => x.trim().replace(/^'|'$/g, ''));
  const wfCall = /npm audit signatures((?:[ \t]+--[^\s|]+)*)/.exec(workflow);
  assert.ok(wfCall, 'pr-check.yml no longer runs npm audit signatures');
  assert.deepEqual(wfCall[1].trim().split(/\s+/), flags);
  // The job's own timeout (indented as a job key, not a step's) leaves room
  // for every try (about two minutes each at most) and every wait, with 10
  // minutes beside them for the rest of the check; a step-level timeout on
  // the signature step would have to as well.
  const tries = nums(wf[1]).length + 1;
  const needMinutes = nums(wf[1]).reduce((a, b) => a + b, 0) / 60 + tries * 2;
  const jobTimeout = Number((/^ {4}timeout-minutes: (\d+)/m.exec(workflow) || [])[1]);
  assert.ok(jobTimeout >= needMinutes + 10, `the job's ${jobTimeout} min timeout leaves under 10 min beside ${needMinutes} min of signature tries and waits`);
  const step = workflow.slice(workflow.indexOf('- name: Verify registry signatures'));
  const stepTimeout = /^ {8}timeout-minutes: (\d+)/m.exec(step.split(/\n {6}- name: /)[0]);
  assert.ok(!stepTimeout || Number(stepTimeout[1]) >= needMinutes, 'the signature step\'s own timeout is shorter than its tries and waits');
  // The PR check passes, with a warning, ONLY on a registry failure after the
  // last try, judged by the same $transient pattern, with no invalid or
  // missing signature in the output and npm's registry the public one;
  // anything else exits with npm's own code. The release never passes on a
  // registry failure: its one return is the success one, and after its last
  // try it fails.
  const run = step.split(/\n {6}- name: /)[0];
  assert.match(run, /\$registry = \[regex\]::IsMatch\(\(\$lines -join "`n"\), \$transient, 'Multiline'\)/, '$registry must come from the $transient pattern');
  assert.match(run, /if \(\$registry -and \$try -lt \$waits\.Count\)/, 'retries only within the waits');
  assert.match(run, /if \(\$registry -and -not \$signatureProblem -and \$publicRegistry\) \{[\s\S]*?exit 0\s*\}\s*exit \$code/, 'the PR check passes on something other than a clean registry failure');
  assert.match(run, /\$publicRegistry = \(\(npm config get registry\) -join ''\)\.Trim\(\) -eq 'https:\/\/registry\.npmjs\.org\/'/);
  assert.equal((run.match(/exit 0/g) || []).length, 2, 'exit 0 only on success and on the registry warning');
  // The signature-problem pattern, run on npm's real wording: a bad signature
  // blocks the pass; the bare "OK" error line (which names the attestations
  // URL and says "invalid json") and the success lines do not.
  const sp = /\$signatureProblem = \[regex\]::IsMatch\(\(\$lines -join "`n"\), '\(\?im\)([^']+)'\)/.exec(run);
  assert.ok(sp, 'pr-check.yml no longer sets $signatureProblem');
  const bad = new RegExp(sp[1], 'im');
  for (const line of ['1 package has an invalid registry signature:', '3 packages have missing registry signatures but the registry is providing signing keys:', '2 packages have invalid attestations:']) {
    assert.equal(bad.test(line), true, line);
  }
  for (const line of ['npm error code FETCH_ERROR\nnpm error invalid json response body at https://registry.npmjs.org/-/npm/v1/attestations/electron-publish@26.18.0 reason: Unexpected token', 'npm ERR! invalid response for attestations', '446 packages have verified registry signatures', '86 packages have verified attestations']) {
    assert.equal(bad.test(line), false, line);
  }
  const auditFn = read('scripts/release.js').split('function auditSignatures()')[1].split('\n}\n')[0];
  assert.equal((auditFn.match(/\breturn\b/g) || []).length, 1, 'the release\'s signature check returns only on success');
  assert.match(auditFn, /if \(r\.status === 0\) return;/);
  assert.match(auditFn, /fail\('npm audit signatures failed\.'\);/);
});
