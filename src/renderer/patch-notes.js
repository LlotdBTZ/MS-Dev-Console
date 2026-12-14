'use strict';
// Patch notes: the What's new card and the full history view.
//
// One of the renderer scripts index.html loads in order (core.js first,
// app.js last). They are classic scripts sharing one global scope, so a name
// declared at the top of one is visible in the others. Code that runs while
// this file loads may only use names from this file or one loaded before it;
// functions called later, from events and state pushes, may use any.

// ------------------------------------------------------------------ patch notes
//
// What changed in each build. The source is the CHANGELOG.md bundled in the
// installer, so every one of these views works with no network at all - which
// is the normal condition in GCC High and the other restricted networks this
// app is run in, not an edge case. The public releases page is an optional
// top-up asked for only when the history view is opened, and failing to reach
// it is silent: the bundled list simply stands.

// The bundled list, fetched once per window and then held. It is the whole
// file, which is why it is asked for on demand rather than pushed with every
// state.
let pnList = null;
let pnCurrent = '';
let pnMode = 'history';
let pnRemoteTried = false;
let pnOpen = new Set(); // the versions currently expanded
// Every body is capped again here. Main caps what it hands over, but this is
// the last point before it reaches the screen and one of the two sources is
// text off the internet.
const PN_BODY_CAP = 4000;
const PN_NO_NOTES = 'No notes were published for this build.';

function pnVersion() {
  return pnCurrent || (state && state.update && state.update.current) || '';
}

async function pnLoad() {
  if (pnList) return pnList;
  try {
    const r = await window.cockpit.patchNotes();
    pnList = r && Array.isArray(r.entries) ? r.entries : [];
    if (r && r.current) pnCurrent = String(r.current);
  } catch {
    pnList = [];
  }
  return pnList;
}

// One entry: a version row that expands to its notes.
//
// textContent throughout, never innerHTML. An entry from the releases feed is
// text written outside this build, and the renderer runs under
// script-src 'self' precisely so that a note can never become markup.
function pnRow(entry, current) {
  const wrap = document.createElement('div');
  wrap.className = 'pn-entry' + (entry.version === current ? ' current' : '');

  const head = document.createElement('button');
  head.type = 'button';
  head.className = 'pn-head';
  const ver = document.createElement('span');
  ver.className = 'pn-ver';
  ver.textContent = entry.version + (entry.version === current ? ' (this build)' : '');
  const date = document.createElement('span');
  date.className = 'pn-date';
  date.textContent = entry.date || '';
  head.append(ver, date);
  if (entry.source === 'releases') {
    const tag = document.createElement('span');
    tag.className = 'pn-tag';
    tag.textContent = 'from releases';
    tag.title = 'Read from the public releases page. This build shipped without notes for that version.';
    head.appendChild(tag);
  }

  const body = document.createElement('p');
  const text = String(entry.body || '').slice(0, PN_BODY_CAP);
  body.className = 'pn-body' + (text ? '' : ' empty');
  body.textContent = text || PN_NO_NOTES;
  const expanded = pnOpen.has(entry.version);
  body.hidden = !expanded;
  head.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  head.addEventListener('click', () => {
    const now = !pnOpen.has(entry.version);
    if (now) pnOpen.add(entry.version); else pnOpen.delete(entry.version);
    body.hidden = !now;
    head.setAttribute('aria-expanded', now ? 'true' : 'false');
  });

  wrap.append(head, body);
  return wrap;
}

function pnRender(list, { title, note }) {
  const current = pnVersion();
  $('pn-title').textContent = title;
  const n = $('pn-note');
  n.textContent = note || '';
  n.hidden = !note;
  const box = $('pn-list');
  box.textContent = '';
  if (!list.length) {
    const p = document.createElement('p');
    p.className = 'pn-body empty';
    p.textContent = 'This build shipped without patch notes.';
    box.appendChild(p);
    return;
  }
  for (const e of list) box.appendChild(pnRow(e, current));
}

function pnRenderHistory() {
  pnRender(pnList || [], {
    title: 'Patch history',
    note: 'Every build, newest first. Click a version to read what changed in it.',
  });
}

function pnShow() {
  // Reading the notes IS having seen them, by either route, and it takes the
  // first-open card down before this is drawn over the same corner it sits in.
  pnMarkSeen();
  $('pn-panel').hidden = false;
  $('pn-backdrop').hidden = false;
  // A portal web view is a native layer above the HTML, so it is hidden while
  // this is open and comes straight back when it closes. Nothing is blocked:
  // an agent mid-run keeps running, and closing restores the view untouched.
  setModal('patchNotes', true);
}

function closePatchNotes() {
  if ($('pn-panel').hidden) return;
  $('pn-panel').hidden = true;
  $('pn-backdrop').hidden = true;
  setModal('patchNotes', false);
}

async function openWhatsNew() {
  closeUpdatePop();
  pnMode = 'whatsnew';
  pnShow();
  const list = await pnLoad();
  const current = pnVersion();
  const mine = list.filter((e) => e.version === current);
  for (const e of mine) pnOpen.add(e.version);
  pnRender(mine, {
    title: "What's new in " + (current || 'this build'),
    note: mine.length ? '' : 'No notes shipped for this build. Patch history has every other one.',
  });
}

async function openPatchHistory() {
  closeUpdatePop();
  pnMode = 'history';
  pnShow();
  const list = await pnLoad();
  // The newest is open on arrival; everything else is one click.
  if (!pnOpen.size && list.length) pnOpen.add(list[0].version);
  pnRenderHistory();
  pnTopUp();
}

// Versions the bundled file has never heard of, from the public releases page.
//
// Lazy and quiet by design. There is no error card and no retry button: on the
// networks this app lives on, not reaching github.com is the normal condition,
// and an error every time would train the operator to ignore the ones that
// matter. What ships in the installer is the answer; this only ever adds.
async function pnTopUp() {
  if (pnRemoteTried) return;
  pnRemoteTried = true;
  try {
    const r = await window.cockpit.patchNotesRemote();
    const list = r && Array.isArray(r.entries) ? r.entries : [];
    if (!list.length) return; // offline, or nothing to add: the bundled list stands
    pnList = list;
    if (!$('pn-panel').hidden && pnMode === 'history') pnRenderHistory();
  } catch {
    // Same as an empty answer. Nothing is said.
  }
}

// The first open after an update: what changed, covering every version the
// operator skipped.
//
// Never modal, never focused, and it blocks nothing - an agent mid-run carries
// on behind it. Main decides when it is owed, which is what stops the assistant
// popout's reload from bringing it back.
function renderPatchCard() {
  const card = $('patch-card');
  if (!card) return;
  // The popout is the assistant in its own window and has no banner. One card,
  // in the main window, or an update would announce itself twice.
  const pn = POPOUT ? null : state && state.patchNotes;
  if (!pn || !Array.isArray(pn.entries) || !pn.entries.length) { card.hidden = true; return; }

  const total = pn.entries.length + (Number(pn.more) || 0);
  $('patch-card-eyebrow').textContent = total > 1
    ? 'Updated to ' + pn.to + ': ' + total + ' builds since ' + pn.from
    : 'Updated to ' + pn.to;

  const box = $('patch-card-body');
  box.textContent = '';
  for (const e of pn.entries) {
    const wrap = document.createElement('div');
    wrap.className = 'pc-entry';
    const v = document.createElement('p');
    v.className = 'pc-ver';
    v.textContent = e.version + (e.date ? '   ' + e.date : '');
    const b = document.createElement('p');
    const text = String(e.body || '').slice(0, PN_BODY_CAP);
    b.className = 'pc-body' + (text ? '' : ' empty');
    b.textContent = text || PN_NO_NOTES;
    wrap.append(v, b);
    box.appendChild(wrap);
  }
  if (Number(pn.more) > 0) {
    const more = document.createElement('p');
    more.className = 'pc-more';
    more.textContent = pn.more + ' older ' + (pn.more === 1 ? 'build is' : 'builds are') + ' in Patch history.';
    box.appendChild(more);
  }
  card.hidden = false;

  // Below the update notice when both are up, so neither hides the other.
  // Measured rather than assumed: how far the notice reaches depends on how its
  // sentence wraps at this window width.
  const notice = $('update-notice');
  card.style.top = notice && !notice.hidden
    ? Math.round(notice.getBoundingClientRect().bottom + 12) + 'px'
    : '';
}

// Recorded in MAIN, not here. The assistant popout reloads, and a
// renderer-owned "already shown" would bring the card back every time it did.
function pnMarkSeen() {
  const card = $('patch-card');
  if (card) card.hidden = true;
  try { window.cockpit.patchNotesSeen(); } catch { /* nothing to do about it */ }
}
