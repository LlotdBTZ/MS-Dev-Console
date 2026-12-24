'use strict';
// Each profile's PowerShell and Bash terminals, in the panel under the blades
// (src/terminals.js in main).
//
// One of the renderer scripts index.html loads in order (core.js first,
// app.js last). They are classic scripts sharing one global scope, so a name
// declared at the top of one is visible in the others. Code that runs while
// this file loads may only use names from this file or one loaded before it;
// functions called later, from events and state pushes, may use any.

// ------------------------------------------------------------------ terminals
// Each profile's PowerShell and Bash terminals, in the panel docked under the
// blades (main's half is src/terminals.js). The shells run in main. This page
// draws them with xterm.js, sends what is typed and the panel's size for a
// terminal id main gave it, and gets the output back. It never names a program:
// the + menu offers the kinds main found, and main picks the executable.
//
// The panel is the main window's alone. The popout never draws it, and main
// refuses every terminal call from there.
//
// A terminal of a profile that is not on screen keeps running. Its xterm, once
// drawn, goes on taking its output while hidden; one never drawn is painted
// from main's backlog when its profile comes on screen. The tab list is the
// state push's, for the profile on screen.

const TERM_MIN_H = 120;
const TERM_MAX_H = 1200;
const TERM_DEF_H = 260;
// The strip of portal kept above the panel however far it is dragged up: the banner
// (80px, --banner-h) plus 128px of portal. style.css caps #term-panel the same way,
// and a test keeps the two in step with the banner's height.
const TERM_KEEP_ABOVE = 208;
let termOpen = false;
let termHeight = TERM_DEF_H;
// True until main's record says otherwise, so the line does not flash up on a
// first paint that has no state yet.
let termNoticeSeen = true;
let termPrefsLoaded = false;
let termMenuOpen = false;
let termMenuSeq = 0; // a later + press, or a close, outranks an earlier answer
let termStarting = false;
let lastTermSig = null;
let lastTermShown = null;
let lastTermProfile = null;
// id -> { id, profileId, term, fit, host, seq, ready, pending, exitShown, cols, rows }
const termViews = new Map();
// The tab last shown on each profile, so coming back to a profile shows it.
const termActive = new Map();

// A colour from the stylesheet's tokens, so the terminal matches the panels
// around it. xterm takes plain colour strings, not var() references.
function termToken(name, fallback) {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return v || fallback;
  } catch {
    return fallback;
  }
}

function termTheme() {
  return {
    background: termToken('--panel', '#1b1a19'),
    foreground: termToken('--fg', '#ffffff'),
    cursor: termToken('--amber', '#2899f5'),
    cursorAccent: termToken('--panel', '#1b1a19'),
    selectionBackground: termToken('--amber-line', 'rgba(40, 153, 245, 0.5)'),
  };
}

// The panel never takes the whole window: TERM_KEEP_ABOVE stays for the banner
// and the portal. style.css caps #term-panel the same way.
function termClampH(px) {
  const winH = Number(window.innerHeight) || 0;
  const max = winH ? Math.max(TERM_MIN_H, Math.min(TERM_MAX_H, winH - TERM_KEEP_ABOVE)) : TERM_MAX_H;
  return Math.max(TERM_MIN_H, Math.min(max, Math.round(Number(px) || 0)));
}

// The height drawn: the one the operator chose, kept within the window as it
// is now. termHeight itself is what they chose and what is saved, so a window
// made small and then large again gets its panel back at full height.
function termApplyHeight() {
  document.body.style.setProperty('--term-h', termClampH(termHeight) + 'px');
}

// The window was resized, restored or maximized: the panel is kept within it,
// so its handle, tabs and + never end up above the top of the window, and main
// lays the portal out against the height now drawn.
function termWindowResized() {
  if (POPOUT) return;
  termApplyHeight();
  termFitShown();
  reportChrome();
}

// Main keeps the record whole: open, height and whether the line was read.
function termSavePrefs() {
  try {
    Promise.resolve(window.cockpit.terminalPanelSet({ open: termOpen, height: termHeight, noticeSeen: termNoticeSeen })).catch(() => {});
  } catch { /* a preference that cannot be saved is not worth a fault */ }
}

function termStatus(text) {
  $('term-status').textContent = text || '';
}

function termList() {
  return state && Array.isArray(state.terminals) ? state.terminals : [];
}

// The tab on screen for the profile on screen: the one last shown there, or
// the first.
function termShownId() {
  const p = state && state.profile;
  if (!p) return null;
  const list = termList();
  const want = termActive.get(p.id);
  if (want && list.some((t) => t.id === want)) return want;
  return list.length ? list[0].id : null;
}

function renderTerminals() {
  if (POPOUT || !state) return;
  if (!termPrefsLoaded && state.terminalPanel) {
    termPrefsLoaded = true;
    termOpen = state.terminalPanel.open === true;
    // Kept as chosen, within the panel's own bounds; termApplyHeight fits it
    // to the window.
    termHeight = Math.max(TERM_MIN_H, Math.min(TERM_MAX_H, Math.round(Number(state.terminalPanel.height) || TERM_DEF_H)));
    termNoticeSeen = state.terminalPanel.noticeSeen === true;
  }
  const p = state.profile;
  if (p.id !== lastTermProfile) {
    // The menu and the last message belong to the profile they were for.
    lastTermProfile = p.id;
    termCloseMenu();
    termStatus('');
  }
  $('term-panel').hidden = !termOpen;
  $('term-toggle').classList.toggle('on', termOpen);
  document.body.classList.toggle('term-open', termOpen);
  termApplyHeight();
  $('term-notice').hidden = termNoticeSeen;
  const list = termList();
  const hasFolder = !!p.workspace;
  $('term-add').disabled = !hasFolder;
  const shown = termShownId();
  // Rebuilt only when what it shows changes: every portal load pushes state,
  // and a tab replaced between pointerdown and click loses the click.
  const sig = p.id + '|' + list.map((t) => t.id + ':' + t.title + ':' + (t.exited ? 'x' : '')).join(',') + '|' + shown;
  if (sig !== lastTermSig) {
    lastTermSig = sig;
    termDrawTabs(list, shown);
  }
  const empty = $('term-empty');
  empty.hidden = list.length > 0;
  empty.textContent = hasFolder
    ? 'No terminal is open for ' + p.name + '. Press + to start PowerShell or Bash.'
    : 'This profile has no folder, so it has no terminal.';
  for (const v of termViews.values()) {
    const on = termOpen && v.id === shown;
    if (!on && !v.host.hidden) termBlur(v);
    v.host.hidden = !on;
  }
  // Main no longer lists them: closed, or ended with their profile.
  for (const v of [...termViews.values()]) {
    if (v.profileId === p.id && !list.some((t) => t.id === v.id)) termDispose(v.id);
  }
  const key = (termOpen ? 'open' : 'shut') + '|' + shown;
  if (termOpen && shown) {
    const v = termViews.get(shown) || termCreate(shown, p.id);
    // Fitted when it comes on screen. Size changes after that are the resize
    // observer's.
    if (v && key !== lastTermShown) termFit(v);
  }
  lastTermShown = key;
}

function termDrawTabs(list, shown) {
  const row = $('term-tabs');
  row.textContent = '';
  for (const t of list) {
    const tab = document.createElement('div');
    tab.className = 'term-tab' + (t.id === shown ? ' active' : '') + (t.exited ? ' exited' : '');
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', t.id === shown ? 'true' : 'false');
    const name = document.createElement('button');
    name.type = 'button';
    name.className = 'term-tab-name';
    name.textContent = t.exited ? t.title + ' (ended)' : t.title;
    name.title = t.title;
    name.addEventListener('click', () => termSelect(t.id));
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'term-tab-close';
    close.title = 'Close this terminal and end its shell';
    close.setAttribute('aria-label', 'Close ' + t.title);
    close.textContent = String.fromCharCode(0x2715); // the multiplication x every close button here uses
    close.addEventListener('click', (e) => {
      e.stopPropagation();
      termClose(t.id);
    });
    tab.append(name, close);
    row.appendChild(tab);
  }
}

// One xterm per terminal, made the first time its tab is on screen and kept
// until main says the terminal is gone.
function termCreate(id, profileId) {
  const Term = window.Terminal;
  const Fit = window.FitAddon && window.FitAddon.FitAddon;
  if (typeof Term !== 'function' || typeof Fit !== 'function') {
    termStatus('The terminal display did not load, so this terminal cannot be shown.');
    return null;
  }
  const host = document.createElement('div');
  host.className = 'term-view';
  $('term-views').appendChild(host);
  const term = new Term({
    fontFamily: termToken('--mono', '"Cascadia Mono", Consolas, monospace'),
    fontSize: 13,
    cursorBlink: true,
    scrollback: 5000,
    theme: termTheme(),
    // A hyperlink a shell printed (OSC 8). xterm's own handler would open it
    // with window.open, in a window of Flightdeck's own; main opens http and
    // https ones in the operator's browser instead, and nothing else. Only on
    // Ctrl+click, as in VS Code: a plain click, to focus or select, opens
    // nothing. Such a link's text can say anything, so hovering one shows
    // the address it really goes to.
    linkHandler: {
      activate: (event, uri) => {
        if (event && (event.ctrlKey || event.metaKey)) termOpenLink(uri);
      },
      hover: (_event, uri) => termLinkHover(uri),
      leave: () => termLinkLeave(),
    },
  });
  const fit = new Fit();
  term.loadAddon(fit);
  term.open(host);
  const v = { id, profileId, term, fit, host, seq: 0, ready: false, replaying: false, pending: [], exitShown: false, cols: 0, rows: 0 };
  termViews.set(id, v);
  // While a backlog is replayed, what xterm answers back on its own is
  // dropped: those are its replies to queries the shell asked long ago (where
  // is the cursor, what terminal is this), and sent now they would arrive in
  // the live shell as typed text. Anything else, typed or pasted meanwhile,
  // goes through.
  term.onData((data) => {
    if (v.replaying && TERM_REPLY.test(data)) return;
    window.cockpit.terminalInput(id, data);
  });
  term.attachCustomKeyEventHandler((ev) => termKey(term, ev));
  // main leaves the shell's own line-editing keys to it only while a terminal
  // has the keyboard (leavesToTerminal in src/terminals.js).
  if (term.textarea) {
    term.textarea.addEventListener('focus', () => window.cockpit.terminalFocus(true));
    term.textarea.addEventListener('blur', () => window.cockpit.terminalFocus(false));
  }
  // Fitted now, so a terminal drawn again after its first attempt failed is
  // sized like the first time rather than left at xterm's 80 by 24.
  termFit(v);
  termAttach(v);
  return v;
}

// What xterm sends back by itself, never what a key sends: its replies to
// device attribute, status, cursor position, mode and window queries (CSI ...
// c, n, R, $y or t) and to OSC and DCS queries, one or several run together.
// Only Shift+F3 and the like with a modifier (CSI 1;2R) look the same, and are
// dropped only while a backlog is being replayed.
const TERM_REPLY = /^(?:\x1b\[[?>=]?[\d;]*(?:[cnRt]|\$y)|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)+$/;

// A link's address as main would open it (safeLink in src/terminals.js): the
// host in its punycode form and the rest escaped, so neither a look-alike
// character nor a direction mark can make it read as somewhere else.
function termLinkAddress(uri) {
  const raw = String(uri || '');
  try {
    if (typeof URL === 'function') return new URL(raw).href;
  } catch { /* shown as written, less what cannot be shown */ }
  return raw.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
}

// The status line text a hovered link put there, so leaving the link clears
// only that and never a message shown since.
let termLinkShown = null;

function termLinkHover(uri) {
  const text = 'Ctrl+click to open ' + termLinkAddress(uri);
  termLinkShown = text;
  termStatus(text);
  $('term-status').title = text;
}

function termLinkLeave() {
  const el = $('term-status');
  if (termLinkShown !== null && el.textContent === termLinkShown) termStatus('');
  if (termLinkShown !== null && el.title === termLinkShown) el.title = '';
  termLinkShown = null;
}

async function termOpenLink(uri) {
  let r = null;
  try {
    r = await window.cockpit.terminalLink(String(uri || ''));
  } catch {
    r = null;
  }
  if (!r || !r.ok) termStatus((r && r.error) || 'That link could not be opened.');
}

// What the shell printed before this xterm existed, then everything after it.
// Chunks sent live while the backlog was on its way are held, and only those
// numbered after it are written, so nothing is drawn twice or lost.
async function termAttach(v) {
  let r = null;
  try {
    r = await window.cockpit.terminalAttach(v.id);
  } catch {
    r = null;
  }
  if (termViews.get(v.id) !== v) return; // closed while it was asked for
  if (!r || !r.ok) {
    termDispose(v.id);
    termStatus((r && r.error) || 'This terminal could not be shown.');
    return;
  }
  if (r.note) v.term.write(r.note + '\r\n\r\n');
  if (r.data) {
    // xterm calls back once it has parsed what was written, and it parses in
    // order, so the replay window closes before any live chunk is read.
    v.replaying = true;
    v.term.write(r.data, () => { v.replaying = false; });
  }
  v.seq = Number(r.seq) || 0;
  v.ready = true;
  for (const c of v.pending) {
    if (c.seq > v.seq) {
      v.seq = c.seq;
      v.term.write(c.data);
    }
  }
  v.pending = [];
  if (r.exited) termShowExit(v, r.exitCode);
}

function termData(ev) {
  const v = ev && termViews.get(ev.id);
  if (!v || typeof ev.data !== 'string') return;
  const seq = Number(ev.seq) || 0;
  if (!v.ready) {
    v.pending.push({ seq, data: ev.data });
    return;
  }
  if (seq <= v.seq) return;
  v.seq = seq;
  v.term.write(ev.data);
}

function termShowExit(v, code) {
  if (v.exitShown) return;
  v.exitShown = true;
  v.term.write('\r\n[The shell ended' + (Number.isInteger(code) ? ' with exit code ' + code : '') + '. Close this tab, or press + for a new terminal.]\r\n');
}

// Before its backlog arrives, the backlog's own answer says whether it ended.
function termExit(ev) {
  const v = ev && termViews.get(ev.id);
  if (v && v.ready) termShowExit(v, ev.exitCode);
}

function termEnded(ev) {
  const ids = ev && Array.isArray(ev.ids) ? ev.ids : [];
  for (const id of ids) termForget(id);
  if (ev && ev.reason === 'signed_out') termStatus('Signing out of Microsoft closed that profile\'s terminals.');
  renderTerminals();
}

// Gives the keyboard back to the page, and tells main, which otherwise keeps
// leaving Ctrl+R, Ctrl+W and Ctrl+K to a terminal that is no longer there.
function termBlur(v) {
  const ta = v.term && v.term.textarea;
  if (!ta || document.activeElement !== ta) return;
  try { v.term.blur(); } catch { /* already gone */ }
  window.cockpit.terminalFocus(false);
}

function termDispose(id) {
  const v = termViews.get(id);
  if (!v) return;
  termViews.delete(id);
  termBlur(v);
  try { v.term.dispose(); } catch { /* already gone */ }
  v.host.remove();
}

// A terminal main has ended is dropped from the tabs at once, so a redraw
// before main's next push cannot make it again from the list it still has.
function termForget(id) {
  termDispose(id);
  if (state && Array.isArray(state.terminals)) state.terminals = state.terminals.filter((t) => t.id !== id);
}

// The xterm to the panel's size, and main's pseudoconsole to the xterm's, so
// the shell wraps its lines where they are drawn.
function termFit(v) {
  if (!v || v.host.hidden || !termOpen) return;
  try {
    v.fit.fit();
  } catch {
    return;
  }
  const cols = v.term.cols;
  const rows = v.term.rows;
  if (Number.isInteger(cols) && Number.isInteger(rows) && (cols !== v.cols || rows !== v.rows)) {
    v.cols = cols;
    v.rows = rows;
    window.cockpit.terminalResize(v.id, cols, rows);
  }
}

function termFitShown() {
  const v = termViews.get(termShownId());
  if (v) termFit(v);
}

function termFocusShown() {
  const v = termOpen ? termViews.get(termShownId()) : null;
  if (v) v.term.focus();
}

// Ctrl+C copies when text is selected and is the shell's interrupt otherwise,
// as in Windows Terminal. Ctrl+V is left to the browser, whose paste xterm
// then sends as typed text.
function termKey(term, ev) {
  if (ev.type !== 'keydown') return true;
  const ctrl = ev.ctrlKey || ev.metaKey;
  const k = String(ev.key || '').toLowerCase();
  if (!ctrl || ev.shiftKey || ev.altKey) return true;
  if (k === 'c' && term.hasSelection()) {
    window.cockpit.copyText(term.getSelection());
    term.clearSelection();
    return false;
  }
  return k !== 'v';
}

function toggleTerminals(force) {
  if (POPOUT) return;
  const next = typeof force === 'boolean' ? force : !termOpen;
  if (next === termOpen) return;
  // A drag under way ends here, or hiding the panel under it would leave the
  // portal view hidden and the resize cursor held.
  termEndDrag();
  termOpen = next;
  if (!termOpen) termCloseMenu();
  renderTerminals();
  reportChrome();
  termSavePrefs();
  termFocusShown();
}

function termSelect(id) {
  if (!state) return;
  termActive.set(state.profile.id, id);
  renderTerminals();
  termFocusShown();
}

function termCloseMenu() {
  termMenuOpen = false;
  termMenuSeq++;
  $('term-menu').hidden = true;
  $('term-add').setAttribute('aria-expanded', 'false');
}

function termMenuNote(text) {
  const p = document.createElement('p');
  p.className = 'term-menu-note';
  p.textContent = text;
  $('term-menu').appendChild(p);
}

// The + menu: the shells main found on this PC, asked again on every press so
// one installed since shows up. Each item is a kind and the label main gave
// it, never a path.
async function termOpenMenu() {
  if (termMenuOpen) {
    termCloseMenu();
    return;
  }
  if ($('term-add').disabled) return; // a profile with no folder has no terminal
  const menu = $('term-menu');
  termMenuOpen = true;
  const seq = ++termMenuSeq;
  $('term-add').setAttribute('aria-expanded', 'true');
  menu.textContent = '';
  termMenuNote('Looking for shells...');
  menu.hidden = false;
  let r = null;
  try {
    r = await window.cockpit.terminalShells();
  } catch {
    r = null;
  }
  if (seq !== termMenuSeq || !termMenuOpen) return;
  menu.textContent = '';
  const shells = r && r.ok && Array.isArray(r.shells) ? r.shells : [];
  if (!shells.length) termMenuNote((r && r.error) || 'No shell was found on this PC.');
  for (const s of shells) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pop-action term-menu-item';
    b.setAttribute('role', 'menuitem');
    b.textContent = s.label;
    b.addEventListener('click', () => {
      termCloseMenu();
      termStart(s.kind);
    });
    menu.appendChild(b);
  }
  if (shells.length && !shells.some((s) => s.kind === 'bash')) termMenuNote(/^Win/i.test(navigator.platform) ? 'Bash needs Git for Windows or a WSL distribution.' : 'No zsh or bash shell was found.');
}

async function termStart(kind) {
  const p = state && state.profile;
  if (!p || termStarting) return;
  termStarting = true;
  termStatus('Starting...');
  let r = null;
  try {
    r = await window.cockpit.terminalOpen(p.id, kind);
  } catch {
    r = null;
  }
  termStarting = false;
  if (!r || !r.ok) {
    termStatus((r && r.error) || 'The terminal could not be started.');
    return;
  }
  termStatus('');
  termActive.set(p.id, r.id);
  renderTerminals();
  termFocusShown();
}

async function termClose(id) {
  let r = null;
  try {
    r = await window.cockpit.terminalClose(id);
  } catch {
    r = null;
  }
  if (!r || !r.ok) {
    termStatus((r && r.error) || 'The terminal could not be closed.');
    return;
  }
  termForget(id);
  renderTerminals();
  termFocusShown();
}

function termSetHeight(px) {
  termHeight = termClampH(px);
  termApplyHeight();
  termFitShown();
}

// A drag of the panel's handle in progress: { y, h, pointerId }, or null.
let termDrag = null;

// Ends a drag however it ends: let go, cancelled, the pointer capture lost, or
// the panel hidden under it by Ctrl+`. The portal view comes back and the
// height is kept; ending one that is not running does nothing.
function termEndDrag() {
  if (!termDrag) return;
  const { pointerId } = termDrag;
  termDrag = null;
  try { $('term-grip').releasePointerCapture(pointerId); } catch { /* already released */ }
  document.body.classList.remove('resizing-ns');
  // The new height first, so the portal view comes back already above it.
  reportChrome();
  setModal('termResize', false);
  termSavePrefs();
}

if (!POPOUT) {
  window.cockpit.onTerminalData(termData);
  window.cockpit.onTerminalExit(termExit);
  window.cockpit.onTerminalEnded(termEnded);
  // Ctrl+` is main's to catch, wherever the keyboard is (isToggleKey in
  // src/terminals.js), so it arrives here as a message rather than a key.
  window.cockpit.onTerminalToggle(() => toggleTerminals());
  onPress($('term-toggle'), () => toggleTerminals());
  onPress($('term-hide'), () => toggleTerminals(false));
  onPress($('term-add'), termOpenMenu);
  $('term-notice-ok').addEventListener('click', () => {
    termNoticeSeen = true;
    $('term-notice').hidden = true;
    termSavePrefs();
    termFitShown();
    termFocusShown();
  });
  // A press anywhere else closes the + menu; Escape does too.
  document.addEventListener('pointerdown', (e) => {
    if (!termMenuOpen) return;
    if ($('term-menu').contains(e.target) || $('term-add').contains(e.target)) return;
    termCloseMenu();
  });
  $('term-menu').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') termCloseMenu();
  });
  window.addEventListener('resize', termWindowResized);
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => termFitShown()).observe($('term-views'));

  // The handle along the panel's top edge: drag up for a taller panel, down
  // for a shorter one, double-click for the default. The portal view is hidden
  // while it is dragged, as under any overlay: it is a native layer above this
  // page, and a pointer that ran ahead of the edge onto it would leave the
  // drag behind. Main lays it out again at the new height when it comes back.
  const grip = $('term-grip');
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    // From the height on screen, which a small window may hold below the one
    // chosen.
    termDrag = { y: e.clientY, h: termClampH(termHeight), pointerId: e.pointerId };
    try { grip.setPointerCapture(e.pointerId); } catch { /* the drag still works without it */ }
    document.body.classList.add('resizing-ns');
    setModal('termResize', true);
    e.preventDefault();
  });
  grip.addEventListener('pointermove', (e) => {
    if (!termDrag) return;
    // Dragging UP is a smaller clientY and a taller panel.
    termSetHeight(termDrag.h + (termDrag.y - e.clientY));
  });
  grip.addEventListener('pointerup', termEndDrag);
  grip.addEventListener('pointercancel', termEndDrag);
  grip.addEventListener('lostpointercapture', termEndDrag);
  grip.addEventListener('dblclick', () => {
    termSetHeight(TERM_DEF_H);
    reportChrome();
    termSavePrefs();
  });
}
