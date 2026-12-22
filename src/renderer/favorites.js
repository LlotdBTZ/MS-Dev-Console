'use strict';
// The cloud's favorites: the banner row and the editor dialog.
//
// One of the renderer scripts index.html loads in order (core.js first,
// app.js last). They are classic scripts sharing one global scope, so a name
// declared at the top of one is visible in the others. Code that runs while
// this file loads may only use names from this file or one loaded before it;
// functions called later, from events and state pushes, may use any.

// ------------------------------------------------------------------ favorites

// The favorites editor, one dialog for the cloud on screen: its favorites as
// rows that move (drag, or Move up and Move down), change and go, and a form
// under them that adds one or changes the row being edited. main's menus open
// it (Add this page, Add favorite, Manage favorites, and a tab's Add to
// Favorites), and main checks every change against src/favorites.js and
// answers this window alone. main is the truth: the rows are drawn from
// state.favorites on every push, a refusal is shown in main's own words, and
// those never repeat what was sent. Names come from page titles, so everything
// here is set as text, never as markup.
let favEditor = null; // { cloud, manage, editId, draft, confirmId, saving, error, pending, seq, kept, opener } while it is up
let favDrag = null; // the id of the row being dragged
let favDrawn = null; // what the rows were last drawn from

function favList() {
  return state && Array.isArray(state.favorites) ? state.favorites : [];
}

// The rows in the order they are shown: main's, or the order a move sent, until
// main refuses it or a push carries it back (favSendOrder).
function favRows() {
  const list = favList();
  const ed = favEditor;
  if (!ed || !ed.pending) return list;
  const byId = new Map(list.map((f) => [f.id, f]));
  const rows = ed.pending.map((id) => byId.get(id)).filter(Boolean);
  return rows.length === list.length ? rows : list;
}

// main's refusal as it came, or the given words for a call that failed outright.
function favRefusal(r, fallback) {
  return r && typeof r.error === 'string' && r.error ? r.error : fallback;
}

function favClearForm() {
  $('fav-name').value = '';
  $('fav-url').value = '';
}

function openFavEditor(req) {
  if (POPOUT || !state || !req || typeof req !== 'object') return;
  // Only for the cloud on screen and only where the blade row is drawn, so a
  // request that crossed a cloud switch on its way here opens nothing.
  if (req.cloud !== state.activeCloud || !Array.isArray(state.favorites)) return;
  const prefill = req.prefill && typeof req.prefill === 'object' ? req.prefill : null;
  const opener = favEditor ? favEditor.opener : document.activeElement;
  favEditor = { cloud: req.cloud, manage: req.manage === true, editId: null, draft: null, confirmId: null, saving: false, error: '', pending: null, seq: 0, kept: 0, opener };
  favDrag = null;
  favDrawn = null;
  $('fav-name').value = prefill && typeof prefill.name === 'string' ? prefill.name : '';
  $('fav-url').value = prefill && typeof prefill.url === 'string' ? prefill.url : '';
  $('fav-eyebrow').textContent = cloudLabel(req.cloud) + ' favorites';
  $('fav-backdrop').hidden = false;
  setModal('favorites', true);
  renderFavEditor();
  // Manage starts on the first row's first control that works; an add starts
  // in the form.
  const first = favEditor.manage ? [...$('fav-list').querySelectorAll('.pp-tool')].find((b) => !b.disabled) : null;
  (first || $('fav-name')).focus();
}

// Closes it, unless a change is still on its way to main; force closes it then
// too, for a cloud switch or a workspace opening under it.
function closeFavEditor(force) {
  const ed = favEditor;
  if (!ed || (ed.saving && !force)) return;
  favEditor = null;
  favDrag = null;
  favDrawn = null;
  $('fav-backdrop').hidden = true;
  setModal('favorites', false);
  const back = favReturnFocus(ed.opener);
  if (back && typeof back.focus === 'function') back.focus();
}

// Where the keyboard goes when the dialog closes: the control that opened it
// while it is still on the page. An add or a removal changes the Favorites
// button, and main pushes that before it answers, so the category row is
// rebuilt under the dialog and the button that opened it is gone by then; the
// same category's button as drawn now takes its place. Any other opener that
// has gone gives way to the Favorites button, where the dialog belongs.
function favReturnFocus(opener) {
  if (opener && opener.isConnected) return opener;
  const cat = opener && opener.dataset && opener.dataset.cat ? opener.dataset.cat : 'Favorites';
  return [...$('cat-row').children].find((b) => b.classList.contains('cat-btn') && b.dataset.cat === cat) || null;
}

// A state push while it is up. The editor belongs to the cloud it was opened
// for and to the blade row, so another cloud, the Dashboard, a Center or
// Mailboxes closes it; otherwise it redraws from what main now holds.
function favFollowState() {
  if (!favEditor) return;
  if (state.activeCloud !== favEditor.cloud || !Array.isArray(state.favorites)) {
    closeFavEditor(true);
    return;
  }
  // main kept the newest move, so this push holds it: main's order is drawn again.
  if (favEditor.pending && favEditor.kept === favEditor.seq) favEditor.pending = null;
  renderFavEditor();
}

function renderFavEditor() {
  const ed = favEditor;
  if (!ed) return;
  const list = favList();
  // The row being changed, or asked about, went away under the dialog: the
  // form goes back to adding one. A change of it still on its way to main
  // keeps what was typed, for the refusal its answer brings.
  if (ed.editId && !list.some((f) => f.id === ed.editId)) {
    if (ed.saving && !ed.confirmId) ed.editId = null;
    else favEndEdit();
  }
  if (ed.confirmId && !list.some((f) => f.id === ed.confirmId)) ed.confirmId = null;
  const rows = favRows();
  const sig = rows.map((f) => [f.id, f.name, f.url, f.signedIn ? 's' : '', f.otherTenant || '', f.otherCloud || ''].join('|')).join('\n') +
    '\n' + (ed.editId || '') + '\n' + (ed.confirmId || '') + '\n' + (ed.saving ? 'saving' : '');
  if (sig !== favDrawn) {
    favDrawn = sig;
    favDrawRows(rows);
  }
  const editing = ed.editId ? list.find((f) => f.id === ed.editId) : null;
  const asking = ed.confirmId ? list.find((f) => f.id === ed.confirmId) : null;
  $('fav-form-title').textContent = editing ? 'Change ' + editing.name : 'Add a favorite';
  $('fav-name').disabled = $('fav-url').disabled = !!asking || ed.saving;
  const save = $('fav-save');
  save.textContent = ed.saving ? 'Saving...' : asking ? 'Remove' : editing ? 'Save changes' : 'Add favorite';
  save.classList.toggle('danger', !!asking);
  save.disabled = ed.saving;
  const cancel = $('fav-cancel');
  cancel.textContent = asking ? 'Keep it' : editing ? 'Cancel' : ed.manage ? 'Close' : 'Cancel';
  cancel.disabled = ed.saving;
  // The question before a removal goes where an error would, as the calendar
  // editor asks before a delete.
  const err = $('fav-error');
  const text = asking
    ? 'Remove ' + asking.name + ' (' + asking.host + ')? Any tab open on it closes, in every ' + cloudLabel(ed.cloud) + ' profile.'
    : ed.error || '';
  err.textContent = text;
  err.hidden = !text;
  err.classList.toggle('confirm', !!asking);
}

// Redraws the rows and puts the keyboard back on the same control of the same
// row, as the profile menu does (ppRedraw): every row is replaced, so the
// focused button leaves the page.
function favDrawRows(rows) {
  const box = $('fav-list');
  const a = document.activeElement;
  const row = a && box.contains(a) && a !== box ? a.closest('.fav-row') : null;
  const id = row && row.dataset ? row.dataset.id : null;
  const cls = id ? ['pp-up', 'pp-down', 'fav-edit', 'fav-remove'].find((c) => a.classList.contains(c)) || null : null;
  box.textContent = '';
  if (!rows.length) box.appendChild(elem('p', 'fav-empty', 'No favorites in ' + cloudLabel(favEditor.cloud) + ' yet. Add one below.'));
  rows.forEach((f, i) => box.appendChild(favRow(f, i, rows.length)));
  if (id && !favFocus(id, cls)) $('fav-name').focus();
}

// Focus a control on one row: the one asked for, or the nearest that is not
// disabled. True when something took it.
function favFocus(id, cls) {
  for (const r of $('fav-list').children) {
    if (!r.dataset || r.dataset.id !== id) continue;
    const want = cls ? r.querySelector('.' + cls) : null;
    const other = r.querySelector(cls === 'pp-up' ? '.pp-down' : '.pp-up');
    const b = [want, other, r.querySelector('.fav-edit')].find((x) => x && !x.disabled);
    if (!b) return false;
    b.focus();
    return true;
  }
  return false;
}

// A row: name over address, the handle to drag it by, and Move up, Move down,
// Change and Remove, each naming the favorite it acts on.
function favRow(f, i, n) {
  const ed = favEditor;
  const busy = !!(ed && (ed.saving || ed.confirmId));
  const row = document.createElement('div');
  row.className = 'pp-item pp-edit fav-row' + (ed && (ed.editId === f.id || ed.confirmId === f.id) ? ' active' : '');
  row.dataset.id = f.id;
  row.draggable = !busy;
  row.title = f.url;
  const grip = elem('span', 'pp-grip');
  grip.setAttribute('aria-hidden', 'true');
  grip.title = 'Drag to reorder';
  row.appendChild(grip);
  const body = elem('span', 'pp-body');
  body.appendChild(elem('span', 'pp-name', f.name));
  // A deep link into a tenant other than this profile's says which: the list
  // is shared by every profile in the cloud, and it opens in this one's session.
  const tenant = typeof f.otherTenant === 'string' && f.otherTenant ? ' - for tenant ' + f.otherTenant : '';
  // A page of the other cloud says which, and that it opens in the web browser
  // session, never this profile's own.
  const cloud = typeof f.otherCloud === 'string' && f.otherCloud ? ' - ' + f.otherCloud + ' page' : '';
  body.appendChild(elem('span', 'pp-meta', f.host + cloud + (f.signedIn ? ' - opens signed in' : ' - opens in the web browser session') + tenant));
  row.appendChild(body);
  row.appendChild(ppTool('pp-up', 'pp-ico-up', 'Move ' + f.name + ' up', busy || i === 0, () => favMove(f.id, -1, 'pp-up')));
  row.appendChild(ppTool('pp-down', 'pp-ico-down', 'Move ' + f.name + ' down', busy || i === n - 1, () => favMove(f.id, 1, 'pp-down')));
  row.appendChild(ppTool('fav-edit', 'pp-ico-pencil', 'Change ' + f.name, busy, () => favStartEdit(f.id)));
  row.appendChild(ppTool('fav-remove', 'pp-ico-remove', 'Remove ' + f.name, busy, () => favAskRemove(f.id)));
  row.addEventListener('dragstart', (e) => {
    if (!favEditor || busy) return;
    favDrag = f.id;
    row.classList.add('dragging');
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
  });
  row.addEventListener('dragover', (e) => {
    if (!favEditor || !favDrag) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    const after = ppAfter(row, e);
    row.classList.toggle('drop-before', favDrag !== f.id && !after);
    row.classList.toggle('drop-after', favDrag !== f.id && after);
  });
  row.addEventListener('dragleave', () => row.classList.remove('drop-before', 'drop-after'));
  row.addEventListener('drop', (e) => {
    if (!favEditor || !favDrag) return;
    e.preventDefault();
    const id = favDrag;
    favDrag = null;
    favPlace(id, f.id, ppAfter(row, e));
  });
  row.addEventListener('dragend', () => {
    favDrag = null;
    for (const r of $('fav-list').children) r.classList.remove('dragging', 'drop-before', 'drop-after');
  });
  return row;
}

// Sends the whole order, as main requires: every favorite of this cloud, once.
// The rows show it at once and go back to main's order if main refuses it. A
// second move made before the first is answered is sent from the first's
// order, and only the newest answer decides what is drawn. A kept order is
// drawn until the next push after the answer, which carries it from main, so
// the rows never step back to the old order between the two.
function favSendOrder(ids) {
  const ed = favEditor;
  if (!ed) return;
  ed.pending = ids.slice();
  ed.error = '';
  const mine = ++ed.seq;
  renderFavEditor();
  let pending;
  try {
    pending = Promise.resolve(window.cockpit.favoritesOrder({ cloud: ed.cloud, order: ids.slice() }));
  } catch {
    pending = Promise.resolve(null);
  }
  pending.then((r) => r, () => null).then((r) => {
    if (favEditor !== ed || ed.seq !== mine) return;
    if (r && r.ok === true) {
      ed.kept = mine;
      return;
    }
    ed.pending = null;
    ed.error = favRefusal(r, 'Microsoft Dev Console could not save the new order.') + ' The list is back as it was last saved.';
    renderFavEditor();
  });
}

function favMove(id, delta, cls) {
  const ids = favRows().map((f) => f.id);
  const i = ids.indexOf(id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= ids.length) return;
  ids.splice(i, 1);
  ids.splice(j, 0, id);
  favSendOrder(ids);
  favFocus(id, cls);
}

// A drop: the dragged row goes before or after the row it was dropped on.
function favPlace(id, targetId, after) {
  const before = favRows().map((f) => f.id);
  if (id === targetId || !before.includes(id)) { favDrawn = null; renderFavEditor(); return; }
  const ids = before.filter((x) => x !== id);
  const at = ids.indexOf(targetId);
  if (at < 0) { favDrawn = null; renderFavEditor(); return; }
  ids.splice(after ? at + 1 : at, 0, id);
  if (ids.join('\n') !== before.join('\n')) favSendOrder(ids);
  else { favDrawn = null; renderFavEditor(); }
}

function favStartEdit(id) {
  const ed = favEditor;
  const f = favList().find((x) => x.id === id);
  if (!ed || !f || ed.saving) return;
  // What the form held for a new favorite (the page Add this page filled in,
  // or what was typed) waits while a row is changed, and comes back after.
  if (!ed.editId) ed.draft = { name: $('fav-name').value, url: $('fav-url').value };
  ed.editId = id;
  ed.confirmId = null;
  ed.error = '';
  $('fav-name').value = f.name;
  $('fav-url').value = f.url;
  renderFavEditor();
  $('fav-name').focus();
}

// A change is over (kept, cancelled, or its row went): the form goes back to
// adding one, holding what it held before the change began.
function favEndEdit() {
  const ed = favEditor;
  const d = ed.draft;
  ed.editId = null;
  ed.draft = null;
  $('fav-name').value = d ? d.name : '';
  $('fav-url').value = d ? d.url : '';
}

// Remove asks first. The question takes the error line, Save becomes Remove
// and Cancel becomes Keep it, which has the keyboard.
function favAskRemove(id) {
  const ed = favEditor;
  if (!ed || ed.saving || !favList().some((f) => f.id === id)) return;
  ed.confirmId = id;
  ed.error = '';
  renderFavEditor();
  $('fav-cancel').focus();
}

// Cancel steps back one level: out of the removal question, then out of a
// change, and only then out of the dialog.
function cancelFavEditor() {
  const ed = favEditor;
  if (!ed || ed.saving) return;
  if (ed.confirmId) {
    const id = ed.confirmId;
    ed.confirmId = null;
    renderFavEditor();
    if (!favFocus(id, 'fav-remove')) $('fav-name').focus();
    return;
  }
  if (ed.editId) {
    const id = ed.editId;
    ed.error = '';
    favEndEdit();
    renderFavEditor();
    if (!favFocus(id, 'fav-edit')) $('fav-name').focus();
    return;
  }
  closeFavEditor();
}

// Save adds a favorite, saves the change to the row being edited, or removes
// the one asked about. main keeps it whole or not at all. A dialog opened to add
// one closes once it is added; in Manage favorites it stays up for the next.
async function saveFavEditor() {
  const ed = favEditor;
  if (!ed || ed.saving) return;
  const removing = ed.confirmId;
  const editing = ed.editId;
  const name = $('fav-name').value;
  const url = $('fav-url').value;
  ed.saving = true;
  ed.error = '';
  renderFavEditor();
  let r;
  try {
    if (removing) r = await window.cockpit.favoritesRemove({ cloud: ed.cloud, id: removing });
    else if (editing) r = await window.cockpit.favoritesUpdate({ cloud: ed.cloud, id: editing, name, url });
    else r = await window.cockpit.favoritesAdd({ cloud: ed.cloud, name, url });
  } catch {
    r = null;
  }
  if (favEditor !== ed) return;
  ed.saving = false;
  if (!r || r.ok !== true) {
    ed.error = favRefusal(r, removing ? 'Microsoft Dev Console could not remove the favorite.' : 'Microsoft Dev Console could not save the favorite.');
    if (removing) ed.confirmId = null;
    renderFavEditor();
    if (!removing) $('fav-url').focus();
    return;
  }
  if (removing) {
    ed.confirmId = null;
    if (ed.editId === removing) favEndEdit();
    renderFavEditor();
    $('fav-name').focus();
    return;
  }
  if (!editing && !ed.manage) {
    closeFavEditor();
    return;
  }
  if (editing) favEndEdit();
  else favClearForm();
  renderFavEditor();
  $('fav-name').focus();
}

window.cockpit.onFavoritesEdit(openFavEditor);
$('fav-cancel').addEventListener('click', cancelFavEditor);
$('fav-save').addEventListener('click', saveFavEditor);
// Escape does what Cancel does, Enter in a field saves, and Tab stays inside
// the dialog. In the capture phase and stopped there, as the notes editor's
// keys are, so the press never reaches the document's general Escape handler
// (which would fold away the Files panel behind the dialog) or Tabs onto the
// page the dialog covers. The command palette sits above every dialog, and
// while it is up its keys are its own: Escape there closes the palette, not
// the editor under it.
document.addEventListener('keydown', (e) => {
  if (!favEditor || (e.key !== 'Escape' && e.key !== 'Tab' && e.key !== 'Enter')) return;
  if (!$('palette-backdrop').hidden) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    cancelFavEditor();
    return;
  }
  if (e.key === 'Enter') {
    if (e.target === $('fav-name') || e.target === $('fav-url')) {
      e.preventDefault();
      e.stopPropagation();
      saveFavEditor();
    }
    return;
  }
  const stops = [...$('fav-editor').querySelectorAll('input, button')].filter((c) => !c.disabled && !c.hidden);
  if (!stops.length) return;
  wrapTab(e, stops, { stop: true });
}, true);

function renderNav() {
  const a = state.active;
  const addr = $('addr');
  if (a && a.isBrowser) {
    addr.hidden = false;
    $('bar-spacer').style.display = 'none';
    if (document.activeElement !== addr) {
      addr.value = a.url && !a.url.includes('browser-start.html') ? a.url : '';
    }
  } else {
    addr.hidden = true;
    $('bar-spacer').style.display = '';
  }
  $('nav-back').disabled = !a || !a.canGoBack;
  $('nav-fwd').disabled = !a || !a.canGoForward;
  $('nav-reload').disabled = !a && !state.dashboardMode;
  $('copy-url').disabled = !a || !a.url;
  $('open-ext').disabled = !a || !a.url;
  // Nothing in the menu can be used without a page, so the button says so too.
  $('more-toggle').disabled = !a || !a.url;
  // A menu left open over a page that has gone would show both items greyed out and
  // keep the portal hidden until the operator clicked away.
  if (!a || !a.url) closeMorePop();
  const fill = $('btn-fill');
  const canFill = !!a && (state.profile.username || state.profile.hasPassword);
  fill.disabled = !canFill;
  fill.classList.toggle('armed', !!a && a.isLogin && canFill);
  // Pressing this is one of the only two things that lets autofill submit
  // again (the other is a sign-in that completed), so when autofill has
  // stopped itself the button says what pressing it will do.
  fill.title = state.profile.autofillNotice
    ? state.profile.autofillNotice.text + ' Pressing this fills the step on screen and submits it once.'
    : 'Fill the saved sign-in for this profile into the page.';
  $('loadbar').hidden = !a || !a.loading;
  // The Mic and dictation (microphone) buttons and the voice settings follow state.voice.
  voiceRenderControls();
}

// The banner's update chip. It is also the version indicator, which is why it
// stays visible when there is nothing to report: "which build am I on" is worth
// a corner of the banner on its own, and it gives the manual check a home. The
// alternative - a chip that appears only when an update is in flight - leaves
// no way to tell a working updater from a broken one, which is exactly how this
// app sat nine releases behind without anyone noticing.
const UPDATE_LOOK = {
  idle: (u) => ['v' + u.current, 'Click to check for updates.', ''],
  checking: () => ['Checking...', 'Checking the releases feed for a newer build.', ''],
  current: (u) => ['v' + u.current, 'Up to date. Click to check again.', ''],
  available: (u) => ['Update ' + u.version, `Version ${u.version} is available and downloading now.`, ''],
  downloading: (u) => [`Downloading ${u.percent}%`, `Downloading version ${u.version || 'the update'}.`, ''],
  ready: (u) => ['Restart to update', `Version ${u.version} is downloaded. Click to restart and apply it, or it installs the next time you close Microsoft Dev Console.`, 'ready'],
  installing: () => ['Restarting...', 'Applying the update.', 'ready'],
  error: (u) => ['Update check failed', u.message || 'The update check failed.', 'failed'],
  // Installed for all users (src/managed.js). The chip stays, as the version
  // readout, and says who updates this copy.
  managed: (u) => ['v' + u.current, 'Updates for this computer are managed by your organization.', ''],
};

function renderUpdate() {
  const chip = $('update-chip');
  const notice = $('update-notice');
  if (!chip || !notice) return;
  const u = state && state.update;
  // An unpackaged run has no updater at all. Showing a version chip that can
  // never change would be theatre.
  if (!u || !u.supported) {
    chip.hidden = true;
    notice.hidden = true;
    closeUpdatePop();
    renderPatchCard();
    return;
  }

  const [label, title, cls] = (UPDATE_LOOK[u.state] || UPDATE_LOOK.idle)(u);
  chip.hidden = false;
  chip.className = 'ctl' + (cls ? ' ' + cls : '');
  chip.title = title;
  chip.textContent = '';
  const dot = document.createElement('span');
  dot.className = 'up-dot';
  const text = document.createElement('span');
  text.textContent = label;
  chip.append(dot, text);
  // The chip is a menu trigger now as well as the readout. Its look, its title
  // and its amber ready state are deliberately untouched: what it SAYS when a
  // build is waiting has to keep meaning exactly what it meant before.
  chip.setAttribute('aria-haspopup', 'menu');
  chip.setAttribute('aria-expanded', $('update-pop').hidden ? 'false' : 'true');
  // A download finishing while the menu is open has to change the menu, not
  // only the chip behind it. Labels only: reopening it would steal focus on
  // every state push.
  if (!$('update-pop').hidden) renderUpdatePop();

  // The one-time notice. Main decides when it is owed and clears it once
  // acknowledged, so a popout reload cannot make it reappear.
  notice.hidden = !u.prompt;
  if (u.prompt) {
    $('update-notice-text').textContent =
      `Microsoft Dev Console ${u.prompt} is downloaded and ready. Restarting takes a few seconds and reopens your portals. If you would rather not now, it installs by itself the next time you close the app.`;
  }

  renderPatchCard();
}
