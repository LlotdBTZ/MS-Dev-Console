'use strict';
/* The page wiring, the render loop, the Dashboard, the centers and the
   popout bootstrap: everything not in its own renderer script. State lives
   in the main process; the renderer draws pushes. Loaded last, so code here
   that runs at load may use every other script. */
// The last of the renderer scripts index.html loads in order (core.js first,
// app.js last). They are classic scripts sharing one global scope, so a name
// declared at the top of one is visible in the others. Code that runs while
// this file loads may only use names from this file or one loaded before it;
// functions called later, from events and state pushes, may use any.

// ------------------------------------------------------------------ render

function render() {
  if (!state) return;
  renderCloudRail();
  renderLocalNav();
  renderProfileChip();
  // The profile menu while it is OPEN. A followed sign-in arrives as a state
  // push, and the operator is most likely to be looking at this panel when it
  // does - they just opened it, which is one of the three things that asks.
  if ($('profile-pop') && !$('profile-pop').hidden) renderProfileSignIn();
  // And its rows, when a profile has gone or come since they were drawn.
  if ($('profile-pop') && !$('profile-pop').hidden) ppFollowState();
  renderUpdate();
  renderStrip();
  renderNav();
  renderStage();
  renderTerminals();
  // After the DOM settles, so the measurement is of what is actually painted.
  reportChrome();
}

// Rebuilt only when what it shows changes. Every portal load fires several
// state pushes, and a click is a mousedown and a mouseup on the same element:
// a segment replaced between the two is not the one that was pressed, so the
// click was lost while any tab was loading.
let lastCloudRailSig = null;
function renderCloudRail() {
  const rail = $('cloud-rail');
  const noCloud = state.emailMode || state.playbookMode || state.ticketMode || state.dashboardMode;
  const sig = state.clouds.map((c) => `${c.id}|${c.name}|${c.color}|${c.login}|${!noCloud && c.id === state.activeCloud ? 'a' : ''}`).join(',');
  if (sig === lastCloudRailSig) return;
  lastCloudRailSig = sig;
  rail.textContent = '';
  for (const c of state.clouds) {
    const b = document.createElement('button');
    // No cloud is "active" while a cloud-independent workspace is open: the
    // Mailboxes workspace, the Playbook Center, or the Ticket Center.
    b.className = 'cloud-seg' + (!noCloud && c.id === state.activeCloud ? ' active' : '');
    b.style.setProperty('--seg-color', c.color);
    b.title = `${c.name} sign-in at ${c.login}`;
    const s = document.createElement('span');
    s.textContent = c.name.toUpperCase();
    b.appendChild(s);
    b.addEventListener('click', () => window.cockpit.selectCloud(c.id));
    rail.appendChild(b);
  }
}

// The operator's own sites, each with its own button beside DASHBOARD. Built
// from state.localNav and nothing else: no site is named in index.html, so a
// machine whose app-data folder has no local-portals.json shows no button at
// all and the shipped markup carries nobody's private address.
//
// Each entry is bound to one profile and main always lands on that profile, so
// the site opens under the Microsoft sign-in that profile holds. The tooltip
// says so, because pressing this can move the operator off the profile they
// are looking at.
let lastLocalNavSig = null;
function renderLocalNav() {
  const host = $('local-nav');
  if (!host) return;
  const list = Array.isArray(state.localNav) ? state.localNav : [];
  const sig = list.map((e) => `${e.id}|${e.short}|${e.profileId}|${e.isActive ? 'a' : ''}`).join(',');
  if (sig === lastLocalNavSig) return; // these change only when the file or the active tab does
  lastLocalNavSig = sig;
  host.textContent = '';
  for (const e of list) {
    const b = document.createElement('button');
    b.className = 'pbc-seg' + (e.isActive ? ' on' : '');
    b.title = e.profileName ? `${e.name} (opens under ${e.profileName})` : e.name;
    b.setAttribute('aria-label', e.name);
    const s = document.createElement('span');
    s.textContent = String(e.short || e.name).toUpperCase();
    b.appendChild(s);
    b.addEventListener('click', () => window.cockpit.openLocalNav(e.id));
    host.appendChild(b);
  }
}

function renderProfileChip() {
  const chip = $('profile-chip');
  chip.textContent = '';
  const name = document.createElement('span');
  name.className = 'pc-name';
  name.textContent = state.profile.name;
  chip.appendChild(name);
  if (state.profile.hasPassword) {
    const k = document.createElement('span');
    k.className = 'pc-key';
    const broken = state.profile.passwordUnreadable;
    k.textContent = broken ? '\u{26A0}' : '\u{1F511}';
    k.title = broken
      ? 'A password is saved but this build cannot decrypt it. Re-enter it in the profile settings to restore autofill.'
      : 'Sign-in saved';
    chip.appendChild(k);
  }
  const caret = document.createElement('span');
  caret.className = 'pc-caret';
  caret.textContent = '\u25BE';
  chip.appendChild(caret);
  chip.title = (state.profile.tenant
    ? `Profile ${state.profile.name}, tenant ${state.profile.tenant}`
    : `Profile ${state.profile.name}`) + '. Ctrl+Shift+P switches profile.';
  // THE PROFILE'S PORTAL IS SIGNED IN AS SOMEBODY ELSE, said without being
  // asked. The other half of the incident this feature is for: the operator
  // could only find out by opening the menu and reading the line, and he did
  // not know to. Either Flightdeck has followed the portal - which the operator
  // must be told, not just left to discover - or it could not, and the chip is
  // where they see so.
  const msa = state.profile.signInNotice || null;
  // AUTOFILL GAVE UP ON THIS PROFILE'S SIGN-IN PAGE. It stops itself after one
  // refused submit so a stale saved password cannot be machine-gunned at Entra
  // until the account locks out, and a feature that quietly stops is a feature
  // the operator has to guess about. The chip says so, the menu says why.
  const af = state.profile.autofillNotice || null;
  // A low-risk summary waiting on a profile that is not on screen (the
  // Dashboard or a Center is showing) holds every call on that profile, so the
  // chip says so with the same attention dot the assistant button uses.
  const waiting = lowriskWaitingNames();
  // A run in another tenant profile that is waiting on a card, or has ended
  // unseen, lights the same dot, so the operator working here knows to look at
  // the menu, which says which profile and what (profileRunStatus). A run that
  // is only working does not: that is expected, not something to act on.
  const allRuns = profileRunStatuses();
  const runs = allRuns.filter(([, s]) => s !== 'working');
  const runNames = (s) => runs.filter(([, x]) => x === s).map(([id]) => profileNameById(id));
  const workingNames = allRuns.filter(([, s]) => s === 'working').map(([id]) => profileNameById(id));
  chip.classList.toggle('attn', waiting.length > 0 || !!msa || runs.length > 0);
  if (af) {
    chip.classList.add('attn');
    const note = document.createElement('span');
    note.className = 'pc-msa';
    note.textContent = af.short;
    chip.appendChild(note);
    chip.appendChild(caret); // moves the caret back to the end
    chip.title += '. ' + af.text;
  }
  if (msa) {
    const note = document.createElement('span');
    note.className = 'pc-msa';
    note.textContent = msa.short;
    chip.appendChild(note);
    chip.appendChild(caret); // moves the caret back to the end
    chip.title += '. ' + msa.text;
  }
  if (waiting.length) {
    const note = document.createElement('span');
    note.className = 'pc-lr';
    note.textContent = 'Low-risk summary waiting';
    chip.appendChild(note);
    chip.appendChild(caret); // moves the caret back to the end
    chip.title += '. Low-risk summary waiting: ' + waiting.join(', ') + '. Nothing runs there until it is acknowledged in its assistant.';
  }
  const asking = runNames('approval');
  const ended = runNames('done').concat(runNames('error'));
  if (asking.length) {
    const note = document.createElement('span');
    note.className = 'pc-lr';
    note.textContent = 'Approval waiting';
    chip.appendChild(note);
    chip.appendChild(caret); // moves the caret back to the end
    chip.title += '. Assistant waiting for your approval in: ' + asking.join(', ') + '. Its run is paused until you answer.';
  }
  if (ended.length) chip.title += '. Assistant run ended in: ' + ended.join(', ') + '.';
  // A quiet count of the other profiles whose assistant is simply working. It is
  // deliberately not the attention dot: a run going is expected and needs nothing from
  // the operator, so it only says how many are going (the tooltip names them) and
  // never lights the chip. The ones that need an answer, or have ended unseen, are
  // handled above and do light it.
  if (workingNames.length) {
    const badge = document.createElement('span');
    badge.className = 'pc-run';
    badge.textContent = String(workingNames.length);
    // The number alone says nothing to a screen reader, and the explanation is in the
    // button's title, which many skip.
    badge.setAttribute('role', 'img');
    badge.setAttribute('aria-label', workingNames.length + (workingNames.length === 1 ? ' other profile has an assistant working' : ' other profiles have an assistant working'));
    chip.appendChild(badge);
    chip.appendChild(caret); // moves the caret back to the end
    chip.title += '. Assistant working in: ' + workingNames.join(', ') + '.';
  }
}

// A chip is one open tab (one instance of a portal), from state.openTabs. It is
// made once per tab and then updated in place by updateChip on every push, so
// its listeners are bound to the tab id, which never changes, and never to the
// rest of the tab, which does.
function makeChip(tid) {
  const chip = document.createElement('button');
  chip.dataset.tid = tid;
  const inner = document.createElement('span');
  inner.className = 'chip-inner';
  const status = document.createElement('span');
  inner.appendChild(status);
  const label = document.createElement('span');
  label.className = 'chip-label';
  inner.appendChild(label);
  const x = document.createElement('span');
  x.className = 'chip-close';
  x.textContent = '\u00D7';
  x.title = 'Close';
  x.addEventListener('click', (e) => { e.stopPropagation(); window.cockpit.closeTab(tid); });
  inner.appendChild(x);
  chip.appendChild(inner);
  chip.addEventListener('click', () => window.cockpit.selectTab(tid));
  chip.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    window.cockpit.popupMenu({ menu: 'chip', tid, x: e.clientX, y: e.clientY });
  });
  return chip;
}

function updateChip(chip, t) {
  const cls = 'chip open' + (t.isActive ? ' active' : '') + (t.micBlocked ? ' mic-blocked' : '');
  if (chip.className !== cls) chip.className = cls;
  const idx = t.instanceIndex ? ' ' + t.instanceIndex : '';
  let title = t.name + idx;
  // Flightdeck denied this page the microphone. The page itself shows no
  // error, so a web client whose mic redirection quietly stopped working would
  // otherwise look like a fault in the portal.
  if (t.micBlocked) title += ' - microphone blocked by Microsoft Dev Console (' + t.micBlocked + ')';
  if (chip.title !== title) chip.title = title;
  const inner = chip.firstChild;
  // The status mark is the first span. Its class is only reassigned when the
  // kind changes, so a spinner keeps turning smoothly through repeated pushes
  // instead of restarting its animation on each one.
  const status = inner.firstChild;
  const kind = t.loading ? 'chip-spin' : t.hasError ? 'chip-warn' : 'chip-dot';
  if (status.className !== kind) {
    status.className = kind;
    status.textContent = kind === 'chip-warn' ? '\u26A0' : '';
  }
  const label = inner.querySelector('.chip-label');
  if (label.textContent !== t.short + idx) label.textContent = t.short + idx;
}

function renderStrip() {
  renderCatBtns();
  renderChips();
  favFollowState();
}

// Category buttons change rarely (only when the open/active portals change), so
// only rebuild them when that actually changes. Portal loads fire many state
// pushes a second; rebuilding these every time made them feel unresponsive.
let lastCatSig = null;
function renderCatBtns() {
  // The cloud's favorites, or null where the row is not drawn (the Dashboard,
  // the Centers, Mailboxes). See src/favorites.js.
  const favs = Array.isArray(state.favorites) ? state.favorites : null;
  const sig = state.categoryOrder.join('|') + '||' +
    state.catalog.map((p) => `${p.id}${p.isOpen ? 'o' : ''}${p.isActive ? 'a' : ''}`).join(',') + '||' +
    (favs ? 'fav:' + favs.map((f) => `${f.id}|${f.name}|${f.isOpen ? 'o' : ''}${f.isActive ? 'a' : ''}`).join(',') : '');
  if (sig === lastCatSig) return;
  lastCatSig = sig;
  const row = $('cat-row');
  row.textContent = '';
  const byCat = new Map();
  for (const p of state.catalog) {
    if (!byCat.has(p.category)) byCat.set(p.category, []);
    byCat.get(p.category).push(p);
  }
  for (const cat of state.categoryOrder) {
    const items = byCat.get(cat);
    if (!items || !items.length) continue;
    row.appendChild(catButton(cat, items, cat));
  }
  // Favorites last, after Other, as a group of its own, and drawn with nothing
  // in it too: its menu is where the first favorite is added.
  if (favs) {
    row.appendChild(elem('span', 'strip-sep'));
    row.appendChild(catButton('Favorites', favs, favs.length
      ? 'Favorites: ' + favs.length + ' pinned page' + (favs.length === 1 ? '' : 's') + ' in ' + cloudLabel(state.activeCloud)
      : 'Favorites: pin a page to open it from here'));
  }
}

// One button of the category row: its label, a dot when any of its pages is
// open, and the caret.
function catButton(cat, items, title) {
  const btn = document.createElement('button');
  btn.className = 'cat-btn' + (items.some((p) => p.isActive) ? ' active' : '');
  btn.title = title;
  // The row is rebuilt whole when it changes, so a dialog that keeps its opener
  // finds the same button again by this (favReturnFocus).
  btn.dataset.cat = cat;
  const label = document.createElement('span');
  label.className = 'cat-label';
  label.textContent = cat;
  btn.appendChild(label);
  if (items.some((p) => p.isOpen)) {
    const dot = document.createElement('span');
    dot.className = 'cat-open';
    btn.appendChild(dot);
  }
  const caret = document.createElement('span');
  caret.className = 'cat-caret';
  caret.textContent = '\u25BE';
  btn.appendChild(caret);
  // Native OS menu: renders above the portal's native layer with no overlay
  // race, so it is reliable where an HTML dropdown was not.
  btn.addEventListener('click', () => {
    const r = btn.getBoundingClientRect();
    window.cockpit.catMenu(cat, Math.round(r.left), Math.round(r.bottom));
  });
  return btn;
}

// The chips are patched in place, keyed by tab id, rather than rebuilt. A
// signature check like the category buttons' is not enough here: a chip's own
// loading mark flips on the very pushes a portal load fires, and a chip
// replaced between the mousedown and the mouseup of a click loses that click.
// So an existing chip is only ever updated, closed tabs lose theirs, new tabs
// get one, and a chip is moved only when the order really changed.
function renderChips() {
  const row = $('tab-row');
  const tabs = state.openTabs || [];
  const open = new Set(tabs.map((t) => String(t.tid)));
  const byTid = new Map();
  for (const c of Array.from(row.children)) {
    if (open.has(c.dataset.tid) && !byTid.has(c.dataset.tid)) byTid.set(c.dataset.tid, c);
    else c.remove();
  }
  tabs.forEach((t, i) => {
    let chip = byTid.get(String(t.tid));
    if (!chip) { chip = makeChip(t.tid); byTid.set(String(t.tid), chip); }
    updateChip(chip, t);
    const at = row.children[i];
    if (at === chip) return;
    if (at) row.insertBefore(chip, at);
    else row.appendChild(chip);
  });
}

// ------------------------------------------------------------------ version chip menu

// Fill the menu from the update state. Split from opening it so a state push
// can refresh the labels without moving the menu or stealing focus.
function renderUpdatePop() {
  const u = state && state.update;
  if (!u) return false;
  $('up-head').textContent = 'Microsoft Dev Console ' + u.current;

  // The restart is FIRST and carries the chip's amber. Before this menu the
  // chip restarted on a single click, and that is how an operator applies a
  // build today: it has to stay the obvious thing in the obvious place.
  const ready = u.state === 'ready' || u.state === 'installing';
  const restart = $('up-restart');
  restart.hidden = !ready;
  restart.disabled = u.state === 'installing';
  restart.textContent = u.state === 'installing'
    ? 'Restarting to apply ' + (u.version || 'the update') + '...'
    : 'Restart now to install ' + (u.version || 'the update');

  // Main drops a check it cannot act on, so a live button that does nothing
  // would be a lie. Greyed, with the state line underneath saying why.
  const check = $('up-check');
  check.disabled = !u.supported || u.state === 'managed'
    || u.state === 'checking' || u.state === 'available' || u.state === 'downloading'
    || u.state === 'ready' || u.state === 'installing';

  const [, title, cls] = (UPDATE_LOOK[u.state] || UPDATE_LOOK.idle)(u);
  const line = $('up-state');
  line.className = 'up-state' + (cls === 'failed' ? ' failed' : '');
  line.textContent = title;

  $('up-whatsnew').textContent = "What's new in " + u.current;
  return ready;
}

function openUpdatePop() {
  const u = state && state.update;
  if (!u) return;
  closeProfilePopover(); // they share a backdrop; only one of them is ever up
  closeMorePop();
  const ready = renderUpdatePop();

  const chip = $('update-chip').getBoundingClientRect();
  const pop = $('update-pop');
  pop.hidden = false;
  // Right-aligned on the chip: it sits near the right edge of the banner, and a
  // left-aligned menu would hang off the window on a narrow one.
  pop.style.left = 'auto';
  pop.style.right = Math.round(Math.max(8, window.innerWidth - chip.right)) + 'px';
  pop.style.top = Math.round(chip.bottom + 6) + 'px';
  $('pop-backdrop').hidden = false;
  setModal('updatePop', true);
  $('update-chip').setAttribute('aria-expanded', 'true');
  // Enter still applies a waiting build, in one keystroke, as it did when the
  // chip itself was the restart.
  const first = ready && !$('up-restart').disabled ? $('up-restart')
    : $('up-check').disabled ? $('up-whatsnew')
      : $('up-check');
  try { first.focus(); } catch {}
}

function closeUpdatePop() {
  const pop = $('update-pop');
  if (!pop || pop.hidden) return;
  pop.hidden = true;
  $('pop-backdrop').hidden = true;
  $('update-chip').setAttribute('aria-expanded', 'false');
  setModal('updatePop', false);
}

// The bar's More menu: Copy address and Open in browser. Opened the way the
// update menu is - right-aligned on its button, over the shared backdrop, with
// the portal view hidden for as long as it is up, because the portal is a
// native layer that would otherwise paint over it.
function openMorePop() {
  closeProfilePopover();
  closeUpdatePop();
  const btn = $('more-toggle').getBoundingClientRect();
  const pop = $('more-pop');
  pop.hidden = false;
  pop.style.left = 'auto';
  pop.style.right = Math.round(Math.max(8, window.innerWidth - btn.right)) + 'px';
  pop.style.top = Math.round(btn.bottom + 6) + 'px';
  $('pop-backdrop').hidden = false;
  setModal('morePop', true);
  $('more-toggle').setAttribute('aria-expanded', 'true');
  const first = !$('copy-url').disabled ? $('copy-url') : $('open-ext');
  try { first.focus(); } catch {}
}

function closeMorePop() {
  const pop = $('more-pop');
  if (!pop || pop.hidden) return;
  // Focus goes back to the button that opened the menu when it was in the menu or
  // had already fallen to the body, as the profile menu does. Focus the operator put
  // somewhere else on purpose is left alone.
  const a = document.activeElement;
  const refocus = !a || a === document.body || pop.contains(a);
  pop.hidden = true;
  $('pop-backdrop').hidden = true;
  $('more-toggle').setAttribute('aria-expanded', 'false');
  setModal('morePop', false);
  if (refocus) { try { $('more-toggle').focus(); } catch {} }
}

function renderStage() {
  // First, so every branch below that leaves the Dashboard also closes its
  // calendar editor and marks the page as left.
  calTrackMode();
  // Leaving Mailboxes arms the sign-in sweep again, so coming back asks each
  // mailbox which account it holds once more rather than showing what was true
  // the last time the page was open.
  if (!state.emailMode) mbxSignInSwept = false;
  $('mail-toggle').classList.toggle('on', !!state.emailMode);
  $('playbook-toggle').classList.toggle('on', !!state.playbookMode);
  // Running a playbook is a tenant-agent action: the Email agent, the Center
  // author agent, and the orchestrator never get one attached, so they do not
  // get the picker either.
  $('asst-playbooks').hidden = !!(state.emailMode || state.playbookMode || state.ticketMode || state.dashboardMode);
  // The Dashboard is checked first and every later branch inherits the hidden
  // state set just below it, the same way the Ticket Center does.
  $('dashboard-toggle').classList.toggle('on', !!state.dashboardMode);
  if (state.dashboardMode) {
    $('welcome').hidden = true;
    $('error-panel').hidden = true;
    $('mailbox-panel').hidden = true;
    $('playbook-panel').hidden = true;
    $('ticket-panel').hidden = true;
    // Both detail flags are cleared for the same reason the ticket branch clears
    // one: this branch returns early, so a detail left set re-applies itself when
    // the operator goes back and pins the Library or the board to one item.
    if (pbcDetailId) closePlaybookDetail();
    if (tkDetailId) closeTicketDetail();
    $('dashboard-panel').hidden = false;
    renderDashboard();
    return;
  }
  $('dashboard-panel').hidden = true;
  $('ticket-toggle').classList.toggle('on', !!state.ticketMode);
  if (state.ticketMode) {
    $('welcome').hidden = true;
    $('error-panel').hidden = true;
    $('mailbox-panel').hidden = true;
    $('playbook-panel').hidden = true;
    // Jumping straight from a Playbook detail into the Ticket Center returns
    // early below, so the detail flag has to be cleared here too or the Library
    // is still showing that one playbook when the operator goes back.
    if (pbcDetailId) closePlaybookDetail();
    $('ticket-panel').hidden = false;
    applyTicketSplit();
    $('tk-scheduler-enable').checked = !!state.schedulerEnabled;
    renderSchedulerStatus();
    renderTicketStatusFilter();
    renderTicketBoard($('tk-search').value);
    // Arrived from the Dashboard's "Open in Tickets": straight to that ticket.
    if (tkOpenOnArrive) {
      const id = tkOpenOnArrive;
      tkOpenOnArrive = null;
      openTicketDetail(id);
    }
    // The detail pane was a click-time snapshot that never re-read, so it kept
    // showing a ticket as pending after an agent had closed it. Re-read only when
    // THIS ticket's stamp moved, and never twice at once.
    if (tkDetailId && !tkDetailRefreshing) {
      const cur = (state.tickets || []).find((x) => x && x.id === tkDetailId);
      if (cur && cur.updated && cur.updated !== tkDetailUpdated) {
        tkDetailRefreshing = true;
        openTicketDetail(tkDetailId, { keepScroll: true }).finally(() => { tkDetailRefreshing = false; });
      }
    }
    // Show the last saved run rather than a blank panel. Re-reading every tenant
    // just to see results the operator already produced is the wrong default,
    // and the sweep is the expensive part.
    if (!driftShown) {
      driftShown = true;
      window.cockpit.driftLatest().then((r) => { if (r) renderDrift(r); }).catch(() => {});
    }
    return;
  }
  $('ticket-panel').hidden = true;
  if (tkDetailId) closeTicketDetail(); // leaving the Center resets the detail view
  if (state.playbookMode) {
    $('welcome').hidden = true;
    $('error-panel').hidden = true;
    $('mailbox-panel').hidden = true;
    $('playbook-panel').hidden = false;
    // The list beside the item refreshes on every push, so an open playbook that has
    // left the catalog (deleted, or replaced under another id) is closed here rather
    // than left on screen next to a list that no longer has it.
    if (pbcDetailId && !pbcInCatalog(pbcDetailId)) closePlaybookDetail();
    applyPlaybookSplit();
    renderPlaybookPhaseFilter();
    renderPlaybookLibrary($('pbc-search').value);
    // The card is refetched on every push because the author agent settles
    // files through its tools without a push of its own, and the next push is
    // what takes a settled row off. The assistant popout never shows the
    // stage, so it does not pay for that fetch.
    if (!POPOUT) renderHeldBack();
    return;
  }
  $('playbook-panel').hidden = true;
  if (pbcDetailId) closePlaybookDetail(); // leaving the Center resets the detail view
  if (state.emailMode) {
    $('welcome').hidden = true;
    $('error-panel').hidden = true;
    $('mailbox-panel').hidden = false;
    renderMailboxes();
    return;
  }
  $('mailbox-panel').hidden = true;

  const a = state.active;
  const cloud = state.clouds.find((c) => c.id === state.activeCloud);
  const showError = a && a.error;
  const showWelcome = !a;

  $('error-panel').hidden = !showError;
  if (showError) {
    $('error-desc').textContent = `${a.error.desc} (code ${a.error.code}).`;
    $('error-url').textContent = a.error.url || '';
  }

  $('welcome').hidden = !showWelcome;
  if (!showWelcome) return;
  // Service health heads the GCC High home screen, for a tenant profile only.
  renderServiceHealth(cloud && cloud.id === 'gcchigh' && !state.profile.kind ? state.profile : null);

  $('welcome-eyebrow').textContent = `${cloudPhrase(cloud.id)}, signed in as ${state.profile.name}`;
  $('welcome-title').textContent = 'Choose a portal';
  $('welcome-sub').textContent =
    'Pick a category above, or a tile below. You sign in once per profile; every portal in this cloud then opens without signing in again, and the session persists across restarts.';

  const launch = $('launch');
  launch.textContent = '';
  let lastCat = null;
  let row = null;
  for (const p of state.catalog) {
    if (p.category !== lastCat) {
      lastCat = p.category;
      const head = document.createElement('div');
      head.className = 'launch-cat';
      head.textContent = p.category;
      launch.appendChild(head);
      row = document.createElement('div');
      row.className = 'launch-row';
      launch.appendChild(row);
    }
    const tile = document.createElement('button');
    tile.className = 'tile' + (p.isOpen ? ' is-open' : '');
    const nm = document.createElement('span');
    nm.className = 'tile-name';
    nm.textContent = p.name;
    tile.appendChild(nm);
    if (p.needsTenant && !state.profile.tenant) {
      const sub = document.createElement('span');
      sub.className = 'tile-sub';
      sub.textContent = 'Needs tenant name, asked on first open';
      tile.appendChild(sub);
    } else if (p.isOpen) {
      const sub = document.createElement('span');
      sub.className = 'tile-sub';
      sub.textContent = 'Open';
      tile.appendChild(sub);
    }
    tile.addEventListener('click', () => window.cockpit.openPortal(p.id));
    row.appendChild(tile);
  }
}

// ------------------------------------------------------------------ playbook library

// Search matches every whitespace-separated token somewhere in the item's text,
// so "tenant s" finds "Tenant-wide security review". A literal substring match
// on the whole query missed that (hyphen after "tenant") and the Library looked
// empty right after the author agent created the playbook.
function pbMatch(q, ...fields) {
  const hay = fields.join(' ').toLowerCase();
  return q.split(/\s+/).filter(Boolean).every((t) => hay.includes(t));
}

// What the Library is showing. Module state rather than app state: a view
// preference the main process has no reason to know about.
//
// This FILTERS. The previous control only regrouped: "by domain" and "by phase"
// both showed all 58 playbooks and changed nothing but the headings, so clicking
// it read as nothing happening. Grouping by category stays, because scanning to
// a heading is useful once the list is short enough to scan.
let pbcPhase = 'all'; // 'all' | 'suites' | an engagement phase
let pbcCloudOnly = true;

// The engagement phases, in the order work actually happens. Anything with an
// unrecognised kind sorts last under its own heading rather than vanishing.
const PHASE_ORDER = ['assess', 'deploy', 'operate', 'respond', 'report'];

function pbcActiveCloud() {
  return (state && state.activeCloud) || 'commercial';
}

function pbcCloudName() {
  const c = state && state.clouds && state.clouds.find((x) => x.id === pbcActiveCloud());
  return (c && c.name) || pbcActiveCloud();
}

// A playbook with no clouds field predates the facets and is treated as running
// anywhere, which is what the parser's default already encodes. Filtering on a
// missing value would hide work the operator can actually do.
function pbcServesCloud(it) {
  if (!it.clouds || !it.clouds.length) return true;
  return it.clouds.indexOf(pbcActiveCloud()) !== -1;
}

// Suite steps (see suiteSteps in src/playbooks.js) are listed inside their suite,
// not under their categories: a build suite's steps interleaved with the
// general playbooks can make up much of the Library. A search still
// finds them, and this per-viewer switch puts them back in the categories.
const PBC_STEPS_KEY = 'pbcShowSuiteSteps';
let pbcShowSteps = false;
try { pbcShowSteps = localStorage.getItem(PBC_STEPS_KEY) === '1'; } catch {}
if ($('pbc-steps-chk')) $('pbc-steps-chk').checked = pbcShowSteps;

function pbcStepOf(it) {
  const steps = (state && state.playbookSuiteSteps) || {};
  return Object.prototype.hasOwnProperty.call(steps, it.id) ? steps[it.id] : null;
}

// Whether a suite step is listed in its category right now. A search is a
// request for specific rows, so it reaches steps whatever the switch says.
function pbcStepListed(it, q) {
  return pbcShowSteps || !!q || !pbcStepOf(it);
}

// The filter chips. Counts are live, so a phase with nothing in it under the
// current cloud reads as empty before it is clicked rather than after.
function renderPlaybookPhaseFilter() {
  const wrap = $('pbc-phase-filter');
  if (!wrap) return;
  wrap.textContent = '';
  const groups = (state && state.playbooks) || [];
  const all = groups.flatMap((g) => g.items);
  // Counted without the search, as the chips always were, so a chip's number
  // is what clicking it shows once the search box is cleared.
  const visible = all.filter((it) => (!pbcCloudOnly || pbcServesCloud(it)) && pbcStepListed(it, ''));
  const suites = (state && state.playbookCollections) || [];
  const counts = { all: visible.length, suites: suites.length };
  for (const p of PHASE_ORDER) counts[p] = visible.filter((it) => it.kind === p).length;
  for (const key of ['all', ...PHASE_ORDER, 'suites']) {
    const b = document.createElement('button');
    b.className = 'tk-filter-chip' + (key === pbcPhase ? ' active' : '');
    b.textContent = key + (counts[key] ? ' ' + counts[key] : '');
    b.disabled = !counts[key] && key !== 'all';
    b.addEventListener('click', () => {
      pbcPhase = key;
      renderPlaybookPhaseFilter();
      renderPlaybookLibrary($('pbc-search').value);
    });
    wrap.appendChild(b);
  }
}

// ------------------------------------------------------------- held back
//
// An update never overwrites a playbook the operator edited. That is correct,
// and on its own it is also a silent failure: the fix we shipped does not reach
// them and nothing says so. The case that motivated this is a customized
// Conditional Access playbook quietly missing the self-exclusion step that
// stops an admin locking themselves out half way through a rollout.
//
// Held back is not the same as out of date. These files are in use, they are
// the operator's own work, and taking the shipped copy is a choice offered
// here rather than a correction applied for them.
let heldBackOpen = ''; // rel of the row showing its diff, one at a time
// Every state push redraws the card, and a draw with a diff open awaits part way
// through. Only the newest draw may paint, or two pushes a few ms apart left
// each row and the diff on screen twice.
let heldBackSeq = 0;
// Why main last refused an action on a row, by row key. Every push rebuilds the
// rows, so a reason written only into the old row was gone on the next portal
// navigation, before the operator had read it.
const heldBackErr = new Map();

// Line diff over the common subsequence. Playbooks are a few hundred lines, so
// the quadratic table is far cheaper than pulling in a diff library, and the
// output only has to be readable rather than minimal.
function lineDiff(a, b) {
  const A = a.replace(/\r\n/g, '\n').split('\n');
  const B = b.replace(/\r\n/g, '\n').split('\n');
  const n = A.length, m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push({ t: ' ', s: A[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ t: '-', s: A[i] }); i++; }
    else { out.push({ t: '+', s: B[j] }); j++; }
  }
  while (i < n) out.push({ t: '-', s: A[i++] });
  while (j < m) out.push({ t: '+', s: B[j++] });
  return out;
}

// Only the changed runs, with a little context. A whole playbook rendered line
// by line buries the three lines that actually differ.
function diffHunks(rows, context) {
  const c = context == null ? 3 : context;
  const keep = new Set();
  rows.forEach((r, i) => {
    if (r.t === ' ') return;
    for (let k = Math.max(0, i - c); k <= Math.min(rows.length - 1, i + c); k++) keep.add(k);
  });
  const out = [];
  let last = -1;
  for (let i = 0; i < rows.length; i++) {
    if (!keep.has(i)) continue;
    if (last >= 0 && i > last + 1) out.push({ t: 'gap', s: '' });
    out.push(rows[i]);
    last = i;
  }
  return out;
}

// Why a pending update could not be applied on its own. Said plainly, because
// "conflict" on its own reads as an error and this is not one.
const HELD_REASONS = {
  'conflict': 'Not merged automatically: your edit and the update changed the same passage.',
  'no-base': 'Not merged automatically: there is no record of the copy you edited from (it was installed before merging existed).',
  'backup-failed': 'Not updated automatically: your copy could not be backed up first, so nothing was written.',
};

// One row, either section. why is the change ledger for the file: what
// changed in which version, from the commits that shipped it.
function heldRow(h, kind, buttons) {
  const row = document.createElement('div');
  row.className = 'pbc-held-row';
  const info = document.createElement('div');
  info.className = 'mbx-info';
  const title = document.createElement('span');
  title.className = 'mbx-org';
  title.textContent = h.title;
  const sub = document.createElement('span');
  sub.className = 'mbx-email';
  sub.textContent = kind === 'merged'
    ? h.rel + (h.version ? '  merged in ' + h.version : '') + (h.backup ? ', your previous copy is ' + h.backup : '')
    : h.rel + (h.editedOn ? '  edited ' + h.editedOn : '');
  info.append(title, sub);
  if (kind === 'held' && HELD_REASONS[h.reason]) {
    const why = document.createElement('span');
    why.className = 'pbc-held-reason';
    why.textContent = HELD_REASONS[h.reason];
    info.appendChild(why);
  }
  if (h.changes && h.changes.length) {
    const ul = document.createElement('ul');
    ul.className = 'pbc-held-why';
    for (const c of h.changes.slice(0, 6)) {
      const li = document.createElement('li');
      li.textContent = (c.version ? c.version + ': ' : '') + c.subject + (c.body ? ' - ' + c.body : '');
      ul.appendChild(li);
    }
    if (h.changes.length > 6) {
      const li = document.createElement('li');
      li.textContent = 'and ' + (h.changes.length - 6) + ' earlier';
      ul.appendChild(li);
    }
    info.appendChild(ul);
  }
  const acts = document.createElement('div');
  acts.className = 'pbc-held-acts';
  for (const b of buttons) acts.appendChild(b);
  row.append(info, acts);
  return { row, sub };
}

function ghost(label, onClick) {
  const b = document.createElement('button');
  b.className = 'btn-ghost';
  b.textContent = label;
  b.addEventListener('click', onClick);
  return b;
}

// One decision on one row. The button is captured before the first await
// because the DOM resets e.currentTarget to null once dispatch ends. Reading it
// after the IPC answer threw a TypeError, so a refusal never reached the row
// and the button stayed disabled. Every action reads main's answer, since each one can be refused
// (the author agent may already have settled the file, or a write failed).
// subOf is a function because the row, and so its sub line, is built after
// its buttons.
function heldAct(key, subOf, fallback, call, done) {
  return async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    let res;
    try { res = await call(); } catch { res = null; }
    if (!res || !res.ok) {
      const why = (res && res.error) || fallback;
      heldBackErr.set(key, why);
      btn.disabled = false;
      subOf().textContent = why;
      return;
    }
    heldBackErr.delete(key);
    if (heldBackOpen === key) heldBackOpen = '';
    renderHeldBack();
    if (done) done();
  };
}

async function diffBox(list, before, after, legendText) {
  const box = document.createElement('div');
  box.className = 'pbc-held-diff';
  list.appendChild(box);
  const rows = diffHunks(lineDiff(before, after));
  if (!rows.length) { box.textContent = 'No differences remain in this file.'; return; }
  const legend = document.createElement('div');
  legend.className = 'pbc-held-legend';
  legend.textContent = legendText;
  box.appendChild(legend);
  for (const r of rows) {
    const line = document.createElement('div');
    line.className = 'pbc-diff-line ' + (r.t === '+' ? 'add' : r.t === '-' ? 'del' : r.t === 'gap' ? 'gap' : 'ctx');
    line.textContent = r.t === 'gap' ? '...' : (r.t === ' ' ? '  ' : r.t + ' ') + r.s;
    box.appendChild(line);
  }
}

async function renderHeldBack() {
  const wrap = $('pbc-heldback');
  if (!wrap) return;
  const seq = ++heldBackSeq;
  const stale = () => seq !== heldBackSeq;
  let data = { held: [], merged: [] };
  // The card is optional, so a failure draws nothing, but it is logged rather
  // than lost: an empty held-back list is otherwise indistinguishable from one
  // that failed to load.
  try { data = (await window.cockpit.playbooksHeldBack()) || data; } catch (err) {
    try { window.cockpit.logError({ message: 'held-back playbooks could not be read: ' + ((err && err.message) || err), where: 'playbook-center' }); } catch { /* the reporter must not throw */ }
  }
  if (stale()) return;
  const held = data.held || [];
  const merged = data.merged || [];
  // A reason is kept only while its row is listed, so a file held back again by
  // a later update does not come back showing an old refusal.
  const listed = new Set([...held.map((h) => 'held:' + h.rel), ...merged.map((m) => 'merged:' + m.rel)]);
  for (const k of [...heldBackErr.keys()]) if (!listed.has(k)) heldBackErr.delete(k);
  if (!held.length && !merged.length) { wrap.hidden = true; heldBackOpen = ''; return; }

  // Both lists are built detached and put on screen only after the last await,
  // so a draw that a newer one overtook changes nothing.
  // ---- held back: a newer copy exists and could not be applied ----
  const heldList = document.createDocumentFragment();
  for (const h of held) {
    const key = 'held:' + h.rel;
    const { row, sub } = heldRow(h, 'held', [
      ghost(heldBackOpen === key ? 'Hide changes' : 'See what changed', () => {
        heldBackOpen = heldBackOpen === key ? '' : key;
        renderHeldBack();
      }),
      ghost('Use shipped version', heldAct(key, () => sub, 'Could not replace that file.',
        () => window.cockpit.playbookTakeShipped(h.rel), () => renderPlaybookLibrary($('pbc-search').value))),
      ghost('Keep mine', heldAct(key, () => sub, 'Could not record that decision.',
        () => window.cockpit.playbookKeepMine(h.rel))),
    ]);
    if (heldBackErr.has(key)) sub.textContent = heldBackErr.get(key);
    heldList.appendChild(row);
    if (heldBackOpen === key) {
      const d = await window.cockpit.playbookHeldDiff(h.rel);
      if (stale()) return;
      if (!d) { const box = document.createElement('div'); box.className = 'pbc-held-diff'; box.textContent = 'That file could not be read.'; heldList.appendChild(box); }
      else await diffBox(heldList, d.mine, d.shipped, 'minus is your copy, plus is the shipped update');
      if (stale()) return;
    }
  }

  // ---- merged: applied automatically, waiting for a look ----
  const mergedList = document.createDocumentFragment();
  for (const m of merged) {
    const key = 'merged:' + m.rel;
    const { row, sub } = heldRow(m, 'merged', [
      ghost(heldBackOpen === key ? 'Hide changes' : 'See what changed', () => {
        heldBackOpen = heldBackOpen === key ? '' : key;
        renderHeldBack();
      }),
      ghost('Looks good', heldAct(key, () => sub, 'Could not mark that merge reviewed.',
        () => window.cockpit.playbookMergeDismiss(m.rel))),
      ghost('Revert to my version', heldAct(key, () => sub, 'Could not revert that file.',
        () => window.cockpit.playbookMergeRevert(m.rel), () => renderPlaybookLibrary($('pbc-search').value))),
    ]);
    if (heldBackErr.has(key)) sub.textContent = heldBackErr.get(key);
    mergedList.appendChild(row);
    if (heldBackOpen === key) {
      const d = await window.cockpit.playbookMergedDiff(m.rel);
      if (stale()) return;
      if (!d) { const box = document.createElement('div'); box.className = 'pbc-held-diff'; box.textContent = 'The pre-merge copy could not be read.'; mergedList.appendChild(box); }
      else await diffBox(mergedList, d.before, d.after, 'minus is your previous copy, plus is the merged result');
      if (stale()) return;
    }
  }

  wrap.hidden = false;
  $('pbc-held-sec').hidden = !held.length;
  if (held.length) {
    $('pbc-heldback-head').textContent = held.length === 1
      ? 'An update to 1 playbook was held back because you edited it'
      : 'Updates to ' + held.length + ' playbooks were held back because you edited them';
    $('pbc-heldback-list').replaceChildren(heldList);
  }
  $('pbc-merged-sec').hidden = !merged.length;
  if (merged.length) {
    $('pbc-merged-head').textContent = merged.length === 1
      ? 'A shipped fix was merged into 1 playbook you edited'
      : 'Shipped fixes were merged into ' + merged.length + ' playbooks you edited';
    $('pbc-merged-list').replaceChildren(mergedList);
  }
}

// The Library's count line. Suites and playbooks are counted apart, each over a
// total of its own kind: adding listed suites to a playbook count read as
// "showing 93 of 87" in the default view, and the suites chip read as suites
// out of playbooks.
function pbcCountText(playbooksShown, playbookTotal, suitesShown, suiteTotal, phase) {
  if (!playbooksShown && !suitesShown) return '';
  if (phase === 'suites') return 'showing ' + suitesShown + ' of ' + suiteTotal + ' suites';
  let text = 'showing ' + playbooksShown + ' of ' + playbookTotal + ' playbooks';
  if (suitesShown) text += ', ' + suitesShown + (suitesShown === 1 ? ' suite' : ' suites');
  return text;
}

// Which Library sections are open. Every section starts closed: with all nine
// categories and the suites expanded, the first category heading sat several
// screens down and the tab read as one undifferentiated list. Remembered per
// viewer in localStorage because it is a view preference, not operator state,
// and a missing or blocked store just means everything starts closed again.
const PBC_OPEN_KEY = 'pbcOpenSections';
let pbcOpen = new Set();
try {
  const saved = JSON.parse(localStorage.getItem(PBC_OPEN_KEY) || '[]');
  if (Array.isArray(saved)) pbcOpen = new Set(saved.filter((s) => typeof s === 'string'));
} catch {}

function pbcToggleSection(key) {
  if (pbcOpen.has(key)) pbcOpen.delete(key);
  else pbcOpen.add(key);
  try { localStorage.setItem(PBC_OPEN_KEY, JSON.stringify([...pbcOpen])); } catch {}
  renderPlaybookLibrary($('pbc-search').value);
}

// A section heading that opens and closes its rows. The hint names the first
// few titles inside, so a closed section still says what it holds without
// being opened. forced means a search or phase filter is active: the operator
// asked for those rows, so they show regardless of the remembered state, and
// the heading is not clickable because clicking it would appear to do nothing.
function pbcSectionHead(key, label, count, hintTitles, open, forced) {
  const head = document.createElement('button');
  head.type = 'button';
  head.className = 'pbc-sec-head' + (open ? ' open' : '');
  head.setAttribute('aria-expanded', open ? 'true' : 'false');
  head.disabled = !!forced;
  const caret = document.createElement('span');
  caret.className = 'pbc-sec-caret';
  caret.textContent = open ? '▾' : '▸';
  const name = document.createElement('span');
  name.className = 'pbc-sec-name';
  name.textContent = label;
  const n = document.createElement('span');
  n.className = 'pbc-sec-count';
  n.textContent = String(count);
  head.append(caret, name, n);
  if (!open && hintTitles.length) {
    const hint = document.createElement('span');
    hint.className = 'pbc-sec-hint';
    hint.textContent = hintTitles.slice(0, 4).join(', ') + (hintTitles.length > 4 ? ', ...' : '');
    head.appendChild(hint);
  }
  if (!forced) head.addEventListener('click', () => pbcToggleSection(key));
  return head;
}

// One compact row: title and chips on one line, the summary on a second line
// clipped to fit. The full summary is the row's tooltip and is in the detail
// view, and the list shows it unclipped while a search is active (see the
// .searching rule in style.css), because that is when summaries are compared.
function pbcRow(title, summary, chips, isSuite, onOpen, id) {
  const row = document.createElement('div');
  row.className = 'mbx-row pbc-row' + (isSuite ? ' pbc-suite' : '');
  if (summary) row.title = summary;
  // The id lets pbcMarkSelected find the row of the open item.
  if (id) row.dataset.id = id;
  const info = document.createElement('div');
  info.className = 'mbx-info';
  const line = document.createElement('div');
  line.className = 'pbc-line';
  const t = document.createElement('span');
  t.className = 'mbx-org';
  t.textContent = title;
  const tags = document.createElement('div');
  tags.className = 'mbx-tags';
  for (const c of chips) {
    const s = document.createElement('span');
    s.className = 'mbx-tag' + (c.cls ? ' ' + c.cls : '');
    s.textContent = c.text;
    tags.appendChild(s);
  }
  line.append(t, tags);
  const sum = document.createElement('span');
  sum.className = 'mbx-email';
  sum.textContent = summary || '';
  info.append(line, sum);
  row.appendChild(info);
  row.addEventListener('click', onOpen);
  return row;
}

function renderPlaybookLibrary(filter) {
  const list = $('pbc-list');
  if (!list) return;
  list.textContent = '';
  const groups = (state && state.playbooks) || [];
  const suites = (state && state.playbookCollections) || [];
  const q = (filter || '').toLowerCase();
  list.classList.toggle('searching', !!q);
  let suitesShown = 0;
  let playbooksShown = 0;
  let hiddenByCloud = 0;
  let hiddenAsSteps = 0;
  // A search or a phase chip is a request for specific rows, so every section
  // with a match opens. Only the unfiltered "all" view uses the remembered state.
  const forced = !!q || pbcPhase !== 'all';
  // Name the cloud rather than saying "this cloud": the Playbook Center is
  // cloud-independent, so which one is active is not on screen anywhere else.
  const cloudLabel = $('pbc-cloud-label');
  if (cloudLabel) cloudLabel.textContent = pbcCloudName() + ' only';
  // Suites are programs, not per-cloud items, so the cloud filter has nothing
  // to act on when they are all that is showing.
  const cloudBox = $('pbc-cloud-only');
  if (cloudBox) cloudBox.hidden = pbcPhase === 'suites';
  const stepsBox = $('pbc-show-steps');
  if (stepsBox) stepsBox.hidden = pbcPhase === 'suites';
  // Suites show under "all" and under their own chip, never alongside a phase:
  // a suite has no single phase, so listing it under "assess" would be a lie.
  const suitesShowing = pbcPhase === 'all' || pbcPhase === 'suites';
  const matchingSuites = (suitesShowing ? suites : []).filter((s) => !q || pbMatch(q, s.title, s.summary || '', s.tags || '', s.id));
  if (matchingSuites.length) {
    const open = forced || pbcOpen.has('suites');
    list.appendChild(pbcSectionHead('suites', 'suites', matchingSuites.length, matchingSuites.map((s) => s.title), open, forced));
    for (const s of matchingSuites) {
      suitesShown++;
      if (!open) continue;
      // A suite that owns its members is where those steps are listed now, so
      // the chip calls them steps: that is what opening the suite shows.
      const chips = [{ text: s.members.length + (s.ownsMembers ? ' steps' : ' playbooks') }, { text: 'v' + s.version + (s.source === 'builtin' ? ' builtin' : ' user') }];
      if (s.updateAvailable) chips.push({ text: 'update available', cls: 'reg' });
      if (s.missing && s.missing.length) chips.push({ text: s.missing.length + ' missing member' + (s.missing.length > 1 ? 's' : ''), cls: 'reg locked' });
      list.appendChild(pbcRow(s.title, s.summary, chips, true, () => openCollectionDetail(s.id), s.id));
    }
  }
  // The suites chip shows programs only: the individual playbooks are what the
  // suites are made of, so listing both is noise rather than a second view.
  for (const g of pbcPhase === 'suites' ? [] : groups) {
    const matched = g.items.filter((it) => {
      if (pbcPhase !== 'all' && it.kind !== pbcPhase) return false;
      return !q || pbMatch(q, it.title, it.summary || '', it.tags || '', it.id, g.category);
    });
    // Cloud first, then steps: a GCC High step viewed from Commercial is
    // counted as not running here, which is the more useful thing to say.
    const items = matched.filter((it) => {
      if (pbcCloudOnly && !pbcServesCloud(it)) { hiddenByCloud++; return false; }
      if (!pbcStepListed(it, q)) { hiddenAsSteps++; return false; }
      return true;
    });
    if (!items.length) continue;
    const key = 'cat:' + g.category;
    const open = forced || pbcOpen.has(key);
    list.appendChild(pbcSectionHead(key, g.category, items.length, items.map((it) => it.title), open, forced));
    playbooksShown += items.length;
    if (!open) continue;
    for (const it of items) {
      const chips = [{ text: it.kind + (it.hasIac ? ' + IaC' : '') }, { text: 'v' + it.version + (it.source === 'builtin' ? ' builtin' : ' user') }];
      if (it.updateAvailable) chips.push({ text: 'update available', cls: 'reg' });
      // What must run first, straight from the playbook's requires field, so
      // the order of work is visible without opening each guide.
      const step = pbcStepOf(it);
      if (step) chips.push({ text: 'step in ' + step.title, cls: 'pbc-step' });
      if (it.requires && it.requires.length) chips.push({ text: 'needs ' + it.requires.join(', '), cls: 'pbc-needs' });
      list.appendChild(pbcRow(it.title, it.summary, chips, false, () => openPlaybookDetail(it.id), it.id));
    }
  }
  if (!suitesShown && !playbooksShown) {
    const e = document.createElement('p');
    e.className = 'mbx-empty';
    // "No playbooks yet." with a live filter read as "the author agent's new
    // playbook never landed" when the search simply had no matches.
    e.textContent = q
      ? 'No playbooks match your search.'
      : pbcPhase !== 'all' && pbcPhase !== 'suites'
      ? 'No ' + pbcPhase + ' playbooks' + (pbcCloudOnly ? ' in ' + pbcCloudName() : '') + '. Pick another phase, or "all".'
      : hiddenAsSteps && !hiddenByCloud
      ? 'Everything here is a suite step. Open its suite, or tick "Show suite steps".'
      : hiddenByCloud
      ? 'No playbooks run in ' + pbcCloudName() + '. Untick "This cloud only" to see the rest.'
      : 'No playbooks yet.';
    list.appendChild(e);
  }
  // Say what is on screen out of what exists. Without a count, filtering to a
  // phase and filtering to nothing look the same from a glance at a long list.
  const countEl = $('pbc-count');
  if (countEl) {
    const total = ((state && state.playbooks) || []).reduce((n, g) => n + g.items.length, 0);
    countEl.textContent = pbcCountText(playbooksShown, total, suitesShown, suites.length, pbcPhase);
  }
  // Say what the filter took away. A quietly shorter list reads as a missing
  // playbook rather than as a cloud that cannot run it.
  if (hiddenByCloud) {
    const note = document.createElement('div');
    note.className = 'pbc-hidden-note';
    note.textContent =
      hiddenByCloud + (hiddenByCloud === 1 ? ' playbook does' : ' playbooks do') +
      ' not run in ' + pbcCloudName() + ' and is hidden.';
    if (hiddenByCloud > 1) note.textContent = hiddenByCloud + ' playbooks do not run in ' + pbcCloudName() + ' and are hidden.';
    list.appendChild(note);
  }
  // Same for suite steps: say where they went, so a missing step playbook
  // reads as "inside its suite" rather than as gone.
  if (hiddenAsSteps) {
    const note = document.createElement('div');
    note.className = 'pbc-hidden-note';
    note.textContent = hiddenAsSteps === 1
      ? '1 suite step is listed inside its suite rather than here.'
      : hiddenAsSteps + ' suite steps are listed inside their suite rather than here.';
    list.appendChild(note);
  }
  pbcMarkSelected(); // the rows above are new; the open item's must show as open again
}

// ---- Two-pane Centers ----
// The Playbook and Ticket Centers show their list and the open item side by side
// when the stage is wide enough (style.css, "Two-pane Centers"), and one at a time
// with a Back button when it is not. Everything below only decides which of the
// two is hidden; the layout itself is CSS, keyed on body.stage-wide.
//
// The width is the STAGE's, not the window's: the assistant and Files panels sit
// over the window's edges, so a window query would say wide when it is not.
const SPLIT_MIN_STAGE_PX = 980;
function splitWide() { return document.body.classList.contains('stage-wide'); }
// Wide: both panes always show, and an empty detail says so (.no-selection).
// Narrow: exactly one shows, as before. Returns whether the layout is wide.
function applySplit(browseId, detailId, hasDetail) {
  const wide = splitWide();
  $(browseId).hidden = wide ? false : hasDetail;
  $(detailId).hidden = wide ? false : !hasDetail;
  $(detailId).classList.toggle('no-selection', !hasDetail);
  return wide;
}
// Back is only needed when the list is not beside the item, or to climb from a
// suite's member playbook to the suite, which the list cannot do for it.
// False only when the catalog is loaded and lacks the id: an empty catalog is a push
// that has not carried it yet, and closing on that would drop a good item.
function pbcInCatalog(id) {
  const groups = (state && state.playbooks) || [];
  const suites = (state && state.playbookCollections) || [];
  if (!groups.length && !suites.length) return true;
  return suites.some((s) => s.id === id) || groups.some((g) => g.items.some((it) => it.id === id));
}
function applyPlaybookSplit() {
  const wide = applySplit('pbc-browse', 'pbc-detail', !!pbcDetailId);
  $('pbc-back').classList.toggle('split-hidden', wide && !pbcBackTo);
}
function applyTicketSplit() {
  const wide = applySplit('tk-browse', 'tk-detail', !!tkDetailId);
  $('tk-back').classList.toggle('split-hidden', wide);
}
// Opening an item starts it at the top. The stage scrolls in the narrow layout and
// the detail pane does in the wide one, so both are reset.
function paneScrollTop(detailId) {
  $('stage').scrollTop = 0;
  $(detailId).scrollTop = 0;
}
// Marks the list row of the open item. The rows are rebuilt on every state push and
// set the mark themselves; these two keep the mark right between pushes.
// When the open item has no row (a suite's step, with suite steps hidden), the
// fallback row is marked instead, so something in the list still says where you are.
function markSelectedRow(listId, id, fallbackId) {
  const list = $(listId);
  if (!list) return;
  const rows = [...list.querySelectorAll('[data-id]')];
  const want = id && rows.some((r) => r.dataset.id === id) ? id : (fallbackId || null);
  for (const r of rows) r.classList.toggle('selected', !!want && r.dataset.id === want);
}
function pbcMarkSelected() { markSelectedRow('pbc-list', pbcDetailId, pbcBackTo); }
function tkMarkSelected() { markSelectedRow('tk-list', tkDetailId); }
if (!POPOUT && typeof ResizeObserver === 'function') {
  new ResizeObserver(() => {
    const wide = $('stage').clientWidth >= SPLIT_MIN_STAGE_PX;
    if (wide === splitWide()) return;
    document.body.classList.toggle('stage-wide', wide);
    applyPlaybookSplit();
    applyTicketSplit();
  }).observe($('stage'));
}

// ---- Playbook detail: the full guide plus its files, opened from a Library row ----
let pbcDetailId = null;
let pbcBackTo = null; // suite id to return to when viewing one of its members
// Every open and close takes a number, so a read that lands after a newer click (or
// after the item was closed) is dropped. With the list beside the item in the
// two-pane layout, a second click can start before the first read comes back.
let pbcDetailSeq = 0;

// `fromSuite` is the suite whose member button opened this, and is what Back climbs
// to. A row in the list opens with none, so a stale suite from an earlier open can
// never be where Back goes.
async function openPlaybookDetail(id, { fromSuite = null } = {}) {
  const seq = ++pbcDetailSeq;
  const pb = await window.cockpit.playbookRead(id);
  if (seq !== pbcDetailSeq) return;
  if (!pb || !pb.meta) return;
  if (!state || !state.playbookMode) return; // the Center was left during the read
  pbcBackTo = fromSuite;
  pbcDetailId = id;
  $('pbc-d-title').textContent = pb.meta.title || id;
  $('pbc-d-summary').textContent = pb.meta.summary || '';
  const tags = $('pbc-d-tags');
  tags.textContent = '';
  const tagVals = [
    pb.meta.kind + (pb.meta.hasIac ? ' + IaC' : ''),
    'v' + pb.meta.version + (pb.meta.source === 'builtin' ? ' builtin' : ' user'),
    pb.meta.updated ? 'updated ' + pb.meta.updated : '',
    pb.meta.params && pb.meta.params !== 'none' ? 'params: ' + pb.meta.params : '',
  ].filter(Boolean);
  for (const t of tagVals) {
    const el = document.createElement('span');
    el.className = 'mbx-tag';
    el.textContent = t;
    tags.appendChild(el);
  }
  const files = $('pbc-d-files');
  files.textContent = '';
  for (const f of pb.files || []) {
    const b = document.createElement('button');
    b.className = 'pbc-file';
    b.textContent = f;
    b.addEventListener('click', () => openViewer(pb.dir + '/' + f, f));
    files.appendChild(b);
  }
  $('pbc-files-head').textContent = 'Files in this playbook';
  $('pbc-d-files-wrap').hidden = !(pb.files || []).length;
  $('pbc-d-body').innerHTML = mdToHtml(pb.body || '');
  paneScrollTop('pbc-detail');
  applyPlaybookSplit();
  pbcMarkSelected();
}

function closePlaybookDetail() {
  pbcDetailSeq++; // a read still out must not reopen what was just closed
  pbcDetailId = null;
  pbcBackTo = null;
  applyPlaybookSplit();
  pbcMarkSelected();
}

// A suite's detail reuses the same pane: meta tags, the ordered member list
// (each opening that playbook's own detail), then the rendered program.
async function openCollectionDetail(id) {
  const seq = ++pbcDetailSeq;
  const col = await window.cockpit.collectionRead(id);
  if (seq !== pbcDetailSeq) return;
  if (!col || !col.meta) return;
  if (!state || !state.playbookMode) return;
  pbcBackTo = null;
  pbcDetailId = id;
  $('pbc-d-title').textContent = col.meta.title || id;
  $('pbc-d-summary').textContent = col.meta.summary || '';
  const tags = $('pbc-d-tags');
  tags.textContent = '';
  for (const t of ['suite', col.meta.members.length + ' playbooks', 'v' + col.meta.version + (col.meta.source === 'builtin' ? ' builtin' : ' user')]) {
    const el = document.createElement('span');
    el.className = 'mbx-tag';
    el.textContent = t;
    tags.appendChild(el);
  }
  // Member titles come from the catalog already in state.
  const titles = new Map();
  for (const g of (state.playbooks || [])) for (const it of g.items) titles.set(it.id, it.title);
  const files = $('pbc-d-files');
  files.textContent = '';
  col.meta.members.forEach((m, i) => {
    const b = document.createElement('button');
    b.className = 'pbc-file';
    b.textContent = (i + 1) + '. ' + (titles.get(m) || m + ' (missing)');
    if (titles.has(m)) b.addEventListener('click', () => openPlaybookDetail(m, { fromSuite: id }));
    else b.disabled = true;
    files.appendChild(b);
  });
  $('pbc-files-head').textContent = 'Member playbooks, in run order';
  $('pbc-d-files-wrap').hidden = !col.meta.members.length;
  $('pbc-d-body').innerHTML = mdToHtml(col.body || '');
  paneScrollTop('pbc-detail');
  applyPlaybookSplit();
  pbcMarkSelected();
}

// ------------------------------------------------------------------ ticket board

const TICKET_STATUSES = ['pending', 'working', 'ready', 'blocked', 'closed'];
let tkStatusFilter = 'open'; // 'open' means everything except closed
let tkDetailId = null;
let tkOpenOnArrive = null; // a ticket the Dashboard asked to open once the Center is up
// The `updated` stamp of the ticket the detail pane is showing, so a state push
// can tell whether THAT ticket changed. pushState fires from dozens of unrelated
// places, and re-reading on every one would reset the pane mid-read.
let tkDetailUpdated = null;
let tkDetailRefreshing = false;
let tkDetailSeq = 0; // the latest detail open, refresh or close; older reads are dropped

// A small segmented filter above the list: the synthetic 'open' pseudo-status
// (everything but closed) plus each real status, in the cloud-rail/pbc-seg
// segmented-control language already used elsewhere in the banner.
function renderTicketStatusFilter() {
  const wrap = $('tk-status-filter');
  if (!wrap) return;
  wrap.textContent = '';
  for (const s of ['open', ...TICKET_STATUSES]) {
    const b = document.createElement('button');
    b.className = 'tk-filter-chip' + (s === tkStatusFilter ? ' active' : '');
    b.textContent = s;
    b.addEventListener('click', () => {
      tkStatusFilter = s;
      renderTicketStatusFilter();
      renderTicketBoard($('tk-search').value);
    });
    wrap.appendChild(b);
  }
}

// ---- fleet drift: every tenant measured against one baseline ----
// Rendered from an on-demand run rather than from state, because it is N
// tenants times several Graph calls and should happen when the operator asks.
let driftRunning = false;
let driftShown = false; // only auto-load the last saved run once per session

function renderDrift(report) {
  const box = $('tk-drift');
  const note = $('tk-drift-note');
  if (!box) return;
  box.textContent = '';
  if (!report) { if (note) note.textContent = ''; return; }
  if (report.error) { if (note) note.textContent = report.error; return; }
  const f = report.fleet || {};
  const delta = report.delta || null;
  const totals = (delta && delta.totals) || null;
  if (note) {
    const when = String(report.at || '').replace('T', ' ').slice(0, 16);
    const skipped = (report.results || []).filter((r) => r.signedIn === false).length;
    const measured = (report.results || []).length - skipped;
    const moved = totals
      ? ` ${totals.regressed} regressed, ${totals.fixed} fixed since the last reading.`
      : '';
    note.textContent =
      `${measured} of ${(report.results || []).length} profiles measured at ${when}. ` +
      `${(f.counts && f.counts.drift) || 0} drift.` + moved +
      (skipped ? ` ${skipped} skipped, not signed in.` : '') +
      (report.baselineError ? ` Baseline file problem: ${report.baselineError}` : '');
  }

  // Licence waste as money, above the posture rows. A drift finding is work to
  // do; this is the line that starts a conversation with the client, so it
  // reads first.
  const money = report.money || null;
  if (money && (money.seats || money.monthly)) {
    const panel = document.createElement('div');
    panel.className = 'drift-money';
    const h = document.createElement('div');
    h.className = 'drift-delta-head';
    h.textContent = 'Licence waste';
    const body = document.createElement('div');
    body.className = 'drift-finding';
    const cur = money.currency || 'USD';
    const fmt = (n) => cur + ' ' + Number(n || 0).toLocaleString(undefined, { maximumFractionDigits: 0 });
    // Seats always, dollars only where priced. The partial flag makes the
    // difference between a total and a floor, and it has to travel with the
    // number or the number misleads.
    body.textContent = money.monthly
      ? `${fmt(money.monthly)} per month (${fmt(money.annual)} per year) across ${money.seats} unused or disabled seats.` +
        (money.partial ? ' At least: some SKUs have no price set, so the real figure is higher.' : '')
      : `${money.seats} unused or disabled seats. No prices set, so no cost figure.`;
    panel.append(h, body);
    if (money.unpriced && money.unpriced.length) {
      const ev = document.createElement('div');
      ev.className = 'drift-evidence';
      ev.textContent = 'Needs a price in prices.json: ' + money.unpriced.join(', ');
      panel.appendChild(ev);
    }
    for (const row of (money.byProfile || []).filter((r) => r.monthly || r.seats).slice(0, 6)) {
      const line = document.createElement('div');
      line.className = 'drift-check';
      const pill = document.createElement('span');
      pill.className = 'drift-pill unknown';
      pill.textContent = row.monthly ? fmt(row.monthly) : row.seats + ' seats';
      const text = document.createElement('span');
      text.className = 'drift-finding';
      text.textContent = row.profile + (row.partial ? ' (partly unpriced)' : '');
      line.append(pill, text);
      panel.appendChild(line);
    }
    box.appendChild(panel);
  }

  // What moved, above what is. A standing failure is a backlog item and a fresh
  // one is an incident, and the fleet list alone cannot tell them apart: both
  // render as an identical drift row. This block is the whole reason runs are
  // kept on disk.
  const changed = [];
  for (const p of (delta && delta.profiles) || []) {
    for (const t of p.transitions || []) changed.push({ ...t, profile: p.profile, since: p.from });
    if (p.signin) changed.push({ kind: 'signin', signin: p.signin, profile: p.profile, since: p.from });
  }
  // Where a check moved, so the per-profile rows below can mark a break that is
  // new this run rather than one that has been there for months.
  const moves = new Map();
  for (const p of (delta && delta.profiles) || []) {
    for (const t of p.transitions || []) moves.set(String(p.key) + '|' + t.check, t);
  }
  if (changed.length) {
    const panel = document.createElement('div');
    panel.className = 'drift-delta';
    const h = document.createElement('div');
    h.className = 'drift-delta-head';
    const since = delta.from && delta.from.at ? String(delta.from.at).replace('T', ' ').slice(0, 16) : 'the last reading';
    h.textContent = `Changed since ${since}`;
    panel.appendChild(h);
    const LABEL = {
      regressed: 'broke', fixed: 'fixed', unreadable: 'lost sight of',
      readable: 'now readable', signin: 'sign-in',
    };
    for (const c of changed) {
      const row = document.createElement('div');
      row.className = 'drift-check';
      const pill = document.createElement('span');
      // A readable transition that landed on drift is a break, and colouring it
      // as neutral news would bury the one row the operator most needs.
      const broke = c.kind === 'regressed' || (c.kind === 'readable' && c.to === 'drift');
      pill.className = 'drift-pill ' + (broke ? 'drift' : c.kind === 'fixed' ? 'ok' : 'unknown');
      pill.textContent = LABEL[c.kind] || c.kind;
      const text = document.createElement('span');
      text.className = 'drift-finding';
      text.textContent = c.kind === 'signin'
        ? `${c.profile}: Graph sign-in ${c.signin === 'lost' ? 'expired, so nothing could be measured this run' : 'restored, measured against the last run that could be read'}.`
        : `${c.profile}: ${c.title}. ${c.finding || ''}`;
      if (c.kind !== 'signin' && c.wasFound != null && c.found != null && c.wasFound !== c.found) {
        const ev = document.createElement('span');
        ev.className = 'drift-evidence';
        ev.textContent = `Was: ${c.wasFound}. Now: ${c.found}.`;
        text.appendChild(ev);
      }
      row.append(pill, text);
      panel.appendChild(row);
    }
    box.appendChild(panel);
  } else if (delta && delta.from) {
    const quiet = document.createElement('div');
    quiet.className = 'drift-delta quiet';
    quiet.textContent = 'Nothing moved since the last reading.';
    box.appendChild(quiet);
  }
  for (const r of report.results || []) {
    const card = document.createElement('div');
    card.className = 'drift-profile';
    const head = document.createElement('div');
    head.className = 'drift-head';
    const name = document.createElement('span');
    name.className = 'drift-name';
    name.textContent = r.profile || '(unnamed profile)';
    const tenant = document.createElement('span');
    tenant.className = 'drift-tenant';
    tenant.textContent = r.tenant || '';
    const counts = document.createElement('span');
    counts.className = 'drift-counts';
    counts.textContent = r.signedIn === false
      ? 'not signed in'
      : `${r.counts.drift} drift / ${r.counts.ok} ok / ${r.counts.unknown} unknown`;
    head.append(name, tenant, counts);
    card.appendChild(head);

    // An unsigned profile is one line saying so, not seven identical unknowns
    // with no cause. The sweep never prompts, so signing in stays the operator's
    // deliberate act against a tenant they chose.
    if (r.signedIn === false) {
      const row = document.createElement('div');
      row.className = 'drift-check';
      const pill = document.createElement('span');
      pill.className = 'drift-pill unknown';
      pill.textContent = 'skipped';
      const text = document.createElement('span');
      text.className = 'drift-finding';
      text.textContent = 'No usable Graph sign-in for this profile, so nothing could be measured. Open the profile and sign in, then run this again.';
      row.append(pill, text);
      card.appendChild(row);
      box.appendChild(card);
      continue;
    }
    // A check refused because the signed-in ACCOUNT lost the roles it needs is
    // not a missing consent, and reading it as one sent the operator to consent
    // a scope that was already there. Main tells them apart (src/signin.js); this
    // row names the account and the action that fixes it, above the scopes row so
    // it is read first.
    if (r.roleLoss) {
      const row = document.createElement('div');
      row.className = 'drift-check';
      const pill = document.createElement('span');
      pill.className = 'drift-pill unknown';
      pill.textContent = 'account';
      const text = document.createElement('span');
      text.className = 'drift-finding';
      text.textContent = r.roleLoss;
      row.append(pill, text);
      card.appendChild(row);
    }
    // A check that could not run because a permission was never consented is a
    // gap with a next step, so name the scope rather than leaving the operator
    // with an unexplained unknown.
    if (r.missingScopes && r.missingScopes.length) {
      const row = document.createElement('div');
      row.className = 'drift-check';
      const pill = document.createElement('span');
      pill.className = 'drift-pill unknown';
      pill.textContent = 'scopes';
      const text = document.createElement('span');
      text.className = 'drift-finding';
      text.textContent = 'Some checks could not run. Ask this tenant\'s assistant to consent: ' + r.missingScopes.join(', ');
      row.append(pill, text);
      card.appendChild(row);
    }
    // Only the exceptions are worth the operator's eye. A tenant that fully
    // matches the baseline should read as one quiet line, not fifteen.
    const rowKey = String(r.profileId || r.profile || '');
    for (const c of (r.checks || []).filter((x) => x.status !== 'ok')) {
      const row = document.createElement('div');
      row.className = 'drift-check';
      const pill = document.createElement('span');
      pill.className = 'drift-pill ' + c.status;
      pill.textContent = c.status;
      const text = document.createElement('span');
      text.className = 'drift-finding';
      text.textContent = c.finding || c.title;
      // The same drift row reads very differently depending on whether it broke
      // last night or has been failing since March, and until this the operator
      // could not tell which without opening the previous run by hand.
      const moved = moves.get(rowKey + '|' + c.id);
      let tag = null;
      if (moved && (moved.kind === 'regressed' || (moved.kind === 'readable' && moved.to === 'drift'))) {
        tag = document.createElement('span');
        tag.className = 'drift-tag';
        tag.textContent = 'new';
      }
      if (c.status === 'drift' && c.expected) {
        const ev = document.createElement('span');
        ev.className = 'drift-evidence';
        ev.textContent = 'Baseline expects: ' + c.expected;
        text.appendChild(ev);
      }
      if (tag) row.append(pill, tag, text); else row.append(pill, text);
      card.appendChild(row);
    }
    if (!(r.checks || []).some((x) => x.status !== 'ok')) {
      const row = document.createElement('div');
      row.className = 'drift-check';
      const pill = document.createElement('span');
      pill.className = 'drift-pill ok';
      pill.textContent = 'ok';
      const text = document.createElement('span');
      text.className = 'drift-finding';
      text.textContent = 'Matches the baseline on every check.';
      row.append(pill, text);
      card.appendChild(row);
    }
    box.appendChild(card);
  }
}

function renderTicketBoard(filter) {
  // A ticket's support portal number, when the private config has the portal
  // app: a tag on its row, and words the search box matches, so typing 20,
  // #20 or portal 20 finds it.
  const tkPortalLabel = (t) => (state && state.portalAvailable && t && t.portalTicketRef ? 'support portal #' + t.portalTicketRef : '');
  const tkPortalSearch = (t) => (state && state.portalAvailable && t && t.portalTicketRef
    ? 'portal #' + t.portalTicketRef + ' support ticket ' + t.portalTicketRef : '');

  const list = $('tk-list');
  if (!list) return;
  list.textContent = '';
  const q = (filter || '').toLowerCase();
  const projects = (state && state.ticketProjects) || [];
  const all = (state && state.tickets) || [];
  // Name lookup comes from state.ticketProfiles (every non-kinded profile
  // across every cloud), not the cloud-filtered state.profiles: this board is
  // deliberately cross-tenant, and a project owned by a profile in another
  // cloud would otherwise render a raw profile id while that cloud isn't the
  // one currently selected.
  const profiles = new Map(((state && state.ticketProfiles) || []).map((p) => [p.id, p.name]));
  let shown = 0;

  const heading = (text) => {
    const head = document.createElement('div');
    head.className = 'pb-cat-head';
    head.textContent = text;
    list.appendChild(head);
  };
  const addRow = (t) => {
    const row = document.createElement('div');
    row.className = 'mbx-row tk-row' + (t.id === tkDetailId ? ' selected' : '');
    row.dataset.id = t.id;
    const info = document.createElement('div');
    info.className = 'mbx-info';
    const title = document.createElement('span');
    title.className = 'mbx-org';
    title.textContent = t.id + '  ' + t.title;
    const tags = document.createElement('div');
    tags.className = 'mbx-tags';
    for (const label of [t.status, t.priority, tkPortalLabel(t), t.claimedBy ? 'held by ' + t.claimedBy : '', t.blockedReason ? 'blocked: ' + t.blockedReason : ''].filter(Boolean)) {
      const el = document.createElement('span');
      el.className = 'mbx-tag tk-' + t.status;
      el.textContent = label;
      tags.appendChild(el);
    }
    info.append(title, tags);
    row.appendChild(info);
    row.addEventListener('click', () => openTicketDetail(t.id));
    list.appendChild(row);
    shown++;
  };
  const inView = (t) => (tkStatusFilter === 'open' ? t.status !== 'closed' : t.status === tkStatusFilter);

  // Tickets whose project matches nothing on the board come FIRST, because the
  // alternative is what actually happened: this loop walks projects and collects
  // the tickets belonging to each, so a ticket pointing at a project that does
  // not exist rendered under no heading at all. The agent reported "Created
  // FD-9", the board showed nothing, and three real tickets were lost in plain
  // sight. Creating into an unknown project is refused now, but a project file
  // renamed or deleted by hand still strands its tickets, and stranded work has
  // to be loud rather than absent.
  const known = new Set(projects.map((p) => p.id));
  const orphans = all.filter((t) => !known.has(t.project)).filter(inView)
    .filter((t) => !q || pbMatch(q, t.id, t.title, t.status, t.project, tkPortalSearch(t)));
  if (orphans.length) {
    heading('Unrouted  (no such project: ask the orchestrator to reassign these)');
    for (const t of orphans) addRow(t);
  }

  for (const proj of projects) {
    const items = all.filter((t) => t.project === proj.id).filter(inView)
      .filter((t) => !q || pbMatch(q, t.id, t.title, t.status, proj.title, tkPortalSearch(t)));
    if (!items.length) continue;
    heading(proj.title + '  (' + (profiles.get(proj.profile) || proj.profile) + ')');
    for (const t of items) addRow(t);
  }
  if (!shown) {
    const e = document.createElement('p');
    e.className = 'mbx-empty';
    // A ticket folder that could not be created is not an empty board: nothing
    // can be filed until it is fixed, and this is where the operator looks.
    const repoError = state && state.ticketRepoError;
    e.textContent = repoError || (q ? 'No tickets match your search.' : 'No tickets yet. Ask the orchestrator to mint one.');
    list.appendChild(e);
  }
}

// A background run that hangs or gives up is otherwise completely invisible:
// nothing about it reaches the board, so the operator sees an enabled toggle
// and no evidence either way.
function renderSchedulerStatus() {
  const el = $('tk-scheduler-status');
  const r = state.schedulerLastRun;
  if (!r) {
    el.hidden = !state.schedulerEnabled;
    el.textContent = 'No background run yet this session.';
    return;
  }
  const when = new Date(r.finishedAt || r.at);
  const outcome = r.outcome === 'done' ? 'finished' : r.outcome === 'timeout' ? 'TIMED OUT and was stopped' : 'ended with an error';
  // Not every background run works a ticket. The intake sweep and the fleet
  // drift sweep both carry a null ticketId, which rendered as the literal word
  // "null" sitting next to the outcome.
  const what = r.ticketId || (r.drift ? 'fleet drift sweep' : r.sweep ? 'intake sweep' : 'run');
  el.hidden = false;
  el.textContent =
    `Last background run: ${what} ${outcome} at ${when.toLocaleString()}` +
    (r.detail ? ` (${r.detail})` : '') +
    (r.parked ? '. It has been blocked after repeated failed attempts.' : '.');
}

async function openTicketDetail(id, { keepScroll = false } = {}) {
  // Every open, refresh and close takes a number. A read that lands after a
  // newer one started, or after Back, is dropped: an agent writing the ticket
  // on screen sends refreshes constantly, and a slow one used to reopen the
  // ticket the operator had just left, or paint over the one they clicked next.
  const seq = ++tkDetailSeq;
  const t = await window.cockpit.ticketRead(id);
  if (seq !== tkDetailSeq) return;
  if (!t || !state || !state.ticketMode) return; // the Center was left during the read
  tkDetailId = id;
  tkDetailUpdated = t.meta.updated || null;
  // A refresh after a state push keeps the operator's place in the ticket. Only
  // a click that opens one jumps back to the top.
  $('tk-d-title').textContent = t.meta.id + '  ' + t.meta.title;
  const tags = $('tk-d-tags');
  tags.textContent = '';
  for (const label of [t.meta.status, t.meta.priority, 'updated ' + String(t.meta.updated || '').slice(0, 10), t.meta.source, state && state.portalAvailable && t.meta.portalTicketRef ? 'support portal #' + t.meta.portalTicketRef : '', t.meta.claimedBy ? 'held by ' + t.meta.claimedBy : '', t.meta.blockedReason ? 'blocked: ' + t.meta.blockedReason : ''].filter(Boolean)) {
    const el = document.createElement('span');
    el.className = 'mbx-tag';
    el.textContent = label;
    tags.appendChild(el);
  }
  // The Ticket Center could show a priority but not set one, so marking a ticket
  // as a priority meant going to the Dashboard. The same buttons, on the same
  // channel. This pane re-reads itself when the push for the change arrives,
  // because the ticket's updated stamp moves.
  const prio = $('tk-d-prio');
  if (prio) {
    prio.textContent = '';
    const label = document.createElement('span');
    label.className = 'tk-d-prio-label';
    label.textContent = 'Priority';
    prio.append(label, prioButtons(t.meta.id, t.meta.priority));
  }
  // Billing and time belong to a ticket whose project's profile has an
  // accounting app in the private config. Every other ticket shows neither.
  const tkProject = ((state && state.ticketProjects) || []).find((p) => p.id === t.meta.project);
  const accountingOn = !!tkProject && ((state && state.accountingProfiles) || []).includes(tkProject.profile);
  const billing = $('tk-d-billing');
  if (billing) billing.hidden = !accountingOn;
  if (billing && accountingOn) {
    billing.textContent = '';
    const makeField = (caption, element) => {
      const field = document.createElement('label');
      const title = document.createElement('span');
      title.textContent = caption;
      field.append(title, element);
      return field;
    };
    const klass = document.createElement('select');
    for (const value of ['retainer', 'project', 'out_of_scope', 'non_billable']) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = value.replaceAll('_', ' ');
      klass.appendChild(option);
    }
    klass.value = t.meta.billingClass || 'retainer';
    const authority = document.createElement('input');
    authority.type = 'text';
    authority.placeholder = 'Written approval reference';
    authority.maxLength = 500;
    authority.value = t.meta.billingAuthority || '';
    const save = document.createElement('button');
    save.className = 'btn-ghost';
    save.textContent = 'Save billing';
    save.addEventListener('click', async () => {
      save.disabled = true;
      const r = await window.cockpit.ticketUpdate(t.meta.id, {
        billingClass: klass.value, billingAuthority: authority.value,
      }).catch(() => ({ error: 'Billing settings could not be saved.' }));
      if (r && r.error) { save.disabled = false; alert(r.error); }
    });
    billing.append(makeField('Billing class', klass), makeField('Written authority', authority), save);
  }
  // The support portal ticket this one belongs to, when the private config has
  // the portal app: set and changed here by the operator, and found by its
  // number by every agent (ticket_read portalTicket). Nothing otherwise.
  const portalOn = !!(state && state.portalAvailable);
  const portalRow = $('tk-d-portal');
  if (portalRow) portalRow.hidden = !portalOn;
  if (portalRow && portalOn) {
    portalRow.textContent = '';
    const field = document.createElement('label');
    const caption = document.createElement('span');
    caption.textContent = 'Support portal ticket';
    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = 'Number, such as 20';
    input.maxLength = 64;
    input.value = t.meta.portalTicketRef || '';
    field.append(caption, input);
    const save = document.createElement('button');
    save.className = 'btn-ghost';
    save.textContent = 'Save portal number';
    save.addEventListener('click', async () => {
      save.disabled = true;
      const r = await window.cockpit.ticketUpdate(t.meta.id, { portalTicketRef: input.value })
        .catch(() => ({ error: 'The support portal number could not be saved.' }));
      if (r && r.error) { save.disabled = false; alert(r.error); }
    });
    portalRow.append(field, save);
  }
  const time = $('tk-d-time');
  if (time) time.hidden = !accountingOn;
  if (time && accountingOn) {
    time.textContent = 'Loading time...';
    window.cockpit.ticketTime(t.meta.id).then((result) => {
      if (seq !== tkDetailSeq) return;
      time.textContent = '';
      const title = document.createElement('strong');
      title.textContent = 'Time';
      time.appendChild(title);
      const entries = Array.isArray(result && result.entries) ? result.entries : [];
      const approved = entries.filter((e) => e.decision === 'approved')
        .reduce((sum, e) => sum + Number(e.minutes || 0), 0);
      const pending = entries.filter((e) => !e.decision)
        .reduce((sum, e) => sum + Number(e.minutes || 0), 0);
      const local = result && result.local;
      const details = document.createElement('span');
      details.textContent = ` Approved ${approved} min  |  Pending ${pending} min` +
        (local && local.unpostedMinutes ? `  |  Queued locally ${local.unpostedMinutes} min` : '');
      time.appendChild(details);
      const problem = result && (result.error || (local && local.errors && local.errors.join('; ')));
      if (problem) {
        const error = document.createElement('div');
        error.className = 'tk-d-time-error';
        error.textContent = problem;
        time.appendChild(error);
      }
    }).catch(() => {
      if (seq === tkDetailSeq) time.textContent = 'Time could not be loaded.';
    });
  }
  $('tk-d-body').innerHTML = mdToHtml(t.body || '');
  if (!keepScroll) paneScrollTop('tk-detail');
  applyTicketSplit();
  tkMarkSelected();
}

function closeTicketDetail() {
  tkDetailSeq++; // a read still out must not reopen what was just closed
  tkDetailId = null;
  tkDetailUpdated = null;
  applyTicketSplit();
  tkMarkSelected();
}

// ---------------------------------------------------------- Microsoft sign-in
//
// Flightdeck holds its own Microsoft token per connection - a tenant profile, or
// a connected mailbox - and refreshes it silently from a stored refresh token.
// Signing in to the browser, or to a portal tab, changes none of it. So when an
// operator moves their admin account to a new UPN, the app keeps reading as the
// old one, every refusal reads like a missing consent, and nothing on screen
// says which account any of it went out as.
//
// These controls say which account a connection actually holds, drop it, and
// sign in again through the Microsoft account chooser. Nothing here is a
// permission check: main re-decides every one of them - the id, the window the
// click came from, residency, and which account signed in.

// Connection id -> main's last answer for it, so a row can show the account it
// holds without asking again on every rebuild.
const signInSeen = new Map();
// Connection id -> the action running for it. Held outside the rows because
// every state push rebuilds them: a rebuilt button came back enabled while its
// Microsoft window was still open, and a second click asked for a second one.
const signInPending = new Map();
// Whether this visit to Mailboxes has asked each mailbox who it holds. One pass
// per visit: the answers come off cached tokens, but asking on every state push
// would be a Graph call per mailbox per push.
let mbxSignInSwept = false;

// What a connection's line says before main has answered for it. The stored name
// is said as stored, never as confirmed: that it MIGHT not be the account behind
// the token is the whole point of asking.
function signInStoredLine(stored) {
  return stored
    ? 'Microsoft sign-in recorded for ' + stored + '. Checking which account it holds now...'
    : 'Checking which Microsoft account this holds...';
}

function signInLineOf(id, stored) {
  const seen = signInSeen.get(id);
  return seen ? seen.line : signInStoredLine(stored);
}

// Whether a connection's line is something the operator should look at: the
// account has changed, it is not in the tenant this profile names, the saved
// sign-in names another one, or it could not be read at all. None of these
// blocks anything; they are all there to be read.
function signInAttn(id) {
  const seen = signInSeen.get(id);
  return !!(seen && (seen.error || seen.drift || seen.savedDrift || seen.crossTenant));
}

async function signInRefresh(id) {
  const r = await window.cockpit.signInStatus(id).catch(() => null);
  signInSeen.set(id, r && r.ok ? r : {
    line: (r && r.error) || 'Could not read the Microsoft sign-in for this connection.',
    error: true,
  });
  return signInSeen.get(id);
}

// One sign-in action for one connection. kind is 'switch' or 'signout'; redraw
// is whatever surface the button is on. The answer is shown whether it succeeded
// or was refused, because the operator has to know what they are still signed in
// to either way, and a refusal from main already says what to do.
async function signInAction(id, kind, redraw) {
  if (!id || signInPending.has(id)) return null;
  signInPending.set(id, kind);
  signInSeen.set(id, {
    line: kind === 'switch'
      ? 'Opening the Microsoft account chooser. Finish it in the window that appears...'
      : 'Signing out of Microsoft...',
  });
  if (redraw) redraw();
  let r = null;
  try {
    r = await (kind === 'switch' ? window.cockpit.signInSwitch(id) : window.cockpit.signInSignOut(id))
      .catch(() => ({ ok: false, error: 'The request failed.' }));
  } finally {
    signInPending.delete(id);
  }
  // A completed switch already carries who it is now. Everything else - a
  // refusal, a sign out - is asked again, so the line shows what is true after
  // the attempt rather than what the button hoped for.
  if (r && r.ok && kind === 'switch') signInSeen.set(id, r);
  else await signInRefresh(id);
  if (redraw) redraw();
  if (r && r.ok) alert(kind === 'switch' ? r.line : r.text);
  else if (r && r.error) alert(r.error);
  return r;
}

// Ask each connected mailbox which Microsoft account it holds, one at a time.
// Sequential on purpose: asked together, a set of mailboxes whose tokens all
// need refreshing sends one token request each, at once, to the same endpoint.
async function sweepMailboxSignIns() {
  for (const m of (state.mailboxes || [])) {
    const id = 'mbx-' + m.id;
    if (signInPending.has(id)) continue;
    await signInRefresh(id);
    if (state && state.emailMode) renderMailboxes();
  }
}

// ------------------------------------------------------------------ mailboxes

function cloudLabel(id) {
  return (state.clouds.find((c) => c.id === id) || {}).name || id;
}

// A cloud's name as a phrase: "GCC High cloud", but "Google Cloud" rather
// than "Google Cloud cloud".
function cloudPhrase(id) {
  const name = cloudLabel(id);
  return /\bcloud$/i.test(name) ? name : name + ' cloud';
}

// Whose cloud it is: 'microsoft', 'aws' or 'gcp', from the catalog main sends
// (src/portals.js CLOUDS). An id the catalog does not list reads as Microsoft,
// which is what every Microsoft control already assumes of it.
function cloudProvider(id) {
  const c = state && Array.isArray(state.clouds) ? state.clouds.find((x) => x.id === id) : null;
  return (c && c.provider) || 'microsoft';
}

// What the profile dialog's tenant field holds in each provider's cloud. Only
// a Microsoft profile's value is a tenant name that main resolves for
// SharePoint; the others are free text shown on the profile and told to the
// assistant.
const TENANT_FIELD = {
  microsoft: { label: 'Tenant name', hint: 'optional; the part before .onmicrosoft.com or .us. Needed for SharePoint admin.', placeholder: 'contoso' },
  aws: { label: 'Account name', hint: 'optional; a name for the account, shown on the profile and to the assistant. The sign-in settings are below.', placeholder: 'contoso-prod' },
  gcp: { label: 'Organization name', hint: 'optional; a name for the client\'s Google Cloud, shown on the profile and to the assistant. The project and sign-in are below.', placeholder: 'Contoso' },
};

// Switches whose request is still out, as 'kind:mailboxId' -> the value asked
// for. Held outside the rows because every state push rebuilds the list: a
// rebuilt checkbox came back enabled while its Microsoft sign-in window was
// still open, and a second click started a second consent beside the first.
const mbxSwitchPending = new Map();

// One mailbox switch. While its request is out it shows the value asked for and
// stays disabled, however many times the list is rebuilt. The answer comes
// back from main after the attempt, so a refused switch corrects itself, and
// the list is drawn again from state once nothing is pending.
function mbxSwitch(kind, m, on, unavailable, send) {
  const key = kind + ':' + m.id;
  const box = document.createElement('input');
  box.type = 'checkbox';
  const pending = mbxSwitchPending.has(key);
  box.checked = pending ? mbxSwitchPending.get(key) : !!on;
  box.disabled = pending || !!unavailable;
  box.addEventListener('change', async () => {
    if (mbxSwitchPending.has(key)) return;
    const want = box.checked;
    mbxSwitchPending.set(key, want);
    box.disabled = true;
    const r = await send(want).catch(() => ({ ok: false, error: 'The request failed.' }));
    mbxSwitchPending.delete(key);
    box.disabled = !!unavailable;
    if (!r || !r.ok) {
      box.checked = !want;
      if (r && r.error) alert(r.error);
    }
    if (state && state.emailMode) renderMailboxes();
  });
  return box;
}

// The one account the Dashboard, Mailboxes and calendar read mailboxes under
// (main's state.workspaceAccount). NOT the shown profile's account: opening a
// tenant that is on another account is not an account switch for the calendar.
function workspaceAcct() {
  if (state && typeof state.workspaceAccount === 'string') return state.workspaceAccount;
  return (state && state.claude && state.claude.active) || '';
}

function renderMailboxes() {
  const list = $('mbx-list');
  list.textContent = '';
  const boxes = state.mailboxes || [];
  const activeAcct = workspaceAcct();
  if (!boxes.length) {
    const e = document.createElement('p');
    e.className = 'mbx-empty';
    e.textContent = 'No mailboxes connected yet. Connect one below.';
    list.appendChild(e);
    return;
  }
  for (const m of boxes) {
    const rowEl = document.createElement('div');
    rowEl.className = 'mbx-row';
    const info = document.createElement('div');
    info.className = 'mbx-info';
    const org = document.createElement('span');
    org.className = 'mbx-org';
    org.textContent = m.org;
    const email = document.createElement('span');
    email.className = 'mbx-email';
    email.textContent = m.email || '';
    const tags = document.createElement('div');
    tags.className = 'mbx-tags';
    const cloudTag = document.createElement('span');
    cloudTag.className = 'mbx-tag';
    cloudTag.textContent = cloudLabel(m.cloud);
    tags.appendChild(cloudTag);
    if (m.requiredAccount) {
      const acc = (state.claude && state.claude.accounts || []).find((a) => a.id === m.requiredAccount);
      const t = document.createElement('span');
      t.className = 'mbx-tag reg' + (m.requiredAccount !== activeAcct ? ' locked' : '');
      t.textContent = (m.requiredAccount === activeAcct ? 'Compliant: ' : 'Locked to ') + (acc ? acc.name : m.requiredAccount);
      tags.appendChild(t);
    }
    if (m.drafting) {
      const t = document.createElement('span');
      t.className = 'mbx-tag draft-on';
      t.textContent = 'Drafts allowed';
      tags.appendChild(t);
    }
    if (m.calendar) {
      const t = document.createElement('span');
      t.className = 'mbx-tag cal-on';
      t.textContent = 'Calendar';
      tags.appendChild(t);
    }
    if (m.calendarEdit) {
      const t = document.createElement('span');
      t.className = 'mbx-tag caledit-on';
      t.textContent = 'Calendar edits';
      tags.appendChild(t);
    }
    // Which Microsoft account this mailbox's token actually belongs to. Drawn
    // from the stored UPN until main has answered, then from main's answer,
    // which says so plainly when the two are not the same account.
    const who = document.createElement('span');
    who.className = 'mbx-signin' + (signInAttn('mbx-' + m.id) ? ' attn' : '');
    who.textContent = signInLineOf('mbx-' + m.id, m.upn || m.email || '');
    info.append(org, email, tags, who);

    // Layer 1, and the only place it can be thrown. Switching on re-consents
    // this mailbox to Mail.ReadWrite, so it opens a Microsoft sign-in and can
    // be refused; the checkbox goes back on its own if that happens, because
    // the answer comes from main after the consent either succeeded or did not.
    const draft = document.createElement('label');
    draft.className = 'check mbx-draft';
    draft.title = m.drafting
      ? 'Agents may draft email in this mailbox, with your approval each time. Turning this off narrows its permission back to read-only.'
      : 'Let agents draft email in this mailbox. You approve every draft before it is created, and nothing can send. Turning this on asks Microsoft to widen this mailbox to read and write, so you will sign in once.';
    const box = mbxSwitch('drafting', m, m.drafting, false, (want) => window.cockpit.mailboxDrafting(m.id, want));
    draft.append(box, document.createTextNode(' Drafts'));

    // Same shape as the drafting switch, and refusable for the same reasons:
    // switching on asks Microsoft for read-only calendar access, and a mailbox
    // pinned to another Claude account is refused outright. Either way the
    // answer comes back from main after the attempt, so the box corrects itself.
    const cal = document.createElement('label');
    cal.className = 'check mbx-cal';
    cal.title = m.calendar
      ? 'This mailbox calendar fills the Dashboard. Turning it off drops the calendar sign-in, turns Calendar edits off with it, and leaves mail untouched.'
      : 'Show this mailbox calendar on the Dashboard. Turning this on asks Microsoft for read-only calendar access, so you will sign in once. Meeting subjects stay hidden until you unhide them.';
    const calBox = mbxSwitch('calendar', m, m.calendar, false, (want) => window.cockpit.mailboxCalendar(m.id, want));
    cal.append(calBox, document.createTextNode(' Calendar'));

    // The third switch, and a separate consent: writing needs its own sign-in,
    // so refusing it can never switch off the read above. It stays unavailable
    // until Calendar is on, because main turns edits off whenever Calendar goes
    // off. Same shape as the other two: the answer comes back from main after
    // the attempt, so the box corrects itself.
    const edit = document.createElement('label');
    edit.className = 'check mbx-caledit' + (m.calendar ? '' : ' unavailable');
    edit.title = !m.calendar
      ? 'Turn Calendar on first. Calendar edits lets you add and change your own appointments in this mailbox from the Dashboard.'
      : m.calendarEdit
        ? 'You can add and change your own appointments in this mailbox from the Dashboard. Turning this off drops the calendar write sign-in and leaves reading alone. The permission Microsoft granted stays until an administrator removes it.'
        : 'Add and change your own appointments in this mailbox from the Dashboard. Turning this on asks Microsoft to let Microsoft Graph Command Line Tools write to your calendar (Calendars.ReadWrite), so you sign in once, and an administrator may need to approve it. Meetings with other people stay read-only. Agents never get this.';
    const editBox = mbxSwitch('calendarEdit', m, m.calendarEdit, !m.calendar, (want) => window.cockpit.mailboxCalendarEdit(m.id, want));
    edit.append(editBox, document.createTextNode(' Calendar edits'));

    // Signing in again, and signing out, keep every switch above. Before these
    // existed the only way to re-authenticate a mailbox was to turn Calendar off
    // and on, which also turned Calendar edits off, or to remove the mailbox and
    // connect it again, which lost the lot.
    const pending = signInPending.has('mbx-' + m.id);
    const again = document.createElement('button');
    again.className = 'btn-ghost mbx-signin-btn';
    again.textContent = 'Sign in again';
    again.disabled = pending;
    again.title = 'Sign this mailbox out of Microsoft and straight back in through the account chooser, keeping its Drafts, Calendar and Calendar edits switches. The account picked has to be this mailbox: Microsoft Dev Console keeps nothing from any other.';
    again.addEventListener('click', () => signInAction('mbx-' + m.id, 'switch', renderMailboxes));

    const out = document.createElement('button');
    out.className = 'btn-ghost mbx-signout';
    out.textContent = 'Sign out';
    out.disabled = pending;
    out.title = 'Drop this mailbox Microsoft sign-in. The mailbox, its switches and its residency pinning all stay, and the next sign-in shows the account chooser.';
    out.addEventListener('click', () => signInAction('mbx-' + m.id, 'signout', renderMailboxes));

    const rm = document.createElement('button');
    rm.className = 'btn-ghost mbx-remove';
    rm.textContent = 'Remove';
    rm.addEventListener('click', () => window.cockpit.mailboxRemove(m.id));
    rowEl.append(info, draft, cal, edit, again, out, rm);
    list.appendChild(rowEl);
  }
  // Once per visit to this page, and after the rows exist so each answer lands
  // on a row that is already drawn.
  if (!mbxSignInSwept) {
    mbxSignInSwept = true;
    sweepMailboxSignIns();
  }
}

// ------------------------------------------------------------------ dashboard
//
// Subjects are HIDDEN by default and the unhide lasts only for this session.
// This blade is app-level, not profile-scoped, so it stays on screen while a
// tenant portal is being shared, and a single glance at it would otherwise show
// meeting subject, counterparty organizer, meeting size and which client it is
// for, all together. Hiding is the default rather than a toggle to remember
// arming, because a control you have to arm before each share is off at the
// moment it matters.
//
// The calendar is a Week or Day grid of 30-minute rows, read again every minute
// while it is on screen. For a mailbox with Calendar edits on, the operator can
// add, change and delete their OWN appointments from it, and nothing else: no
// meeting, no series, nothing with attendees. This file builds a request, shows
// it, and hands exactly that object to main, which checks everything again
// against a fresh read of the event before it writes anything.

// Polling while the page is on screen: about ten reads per mailbox per ten
// minutes, against Outlook's documented 10,000.
const CAL_TICK_MS = 15 * 1000;
// Coming back to the window or the page reads again only past this age.
const CAL_WAKE_MS = 15 * 1000;
const CAL_STALE_MS = 5 * 60 * 1000;
// How long an appointment written here is drawn from main's own answer before
// Outlook's calendar view has to agree with it.
const CAL_HOLD_MS = 2 * 60 * 1000;
const CAL_NARROW_PX = 560;
// Opens at 7am rather than midnight, which is where a working day starts.
const CAL_SCROLL_7AM = ((7 * 60) / 30) * CAL_SLOT_PX;

let calData = null;
// Which Claude account, which mailboxes and which window calData belongs to.
// Nothing used to invalidate the cache, so switching the Claude account left a
// regulated mailbox's meetings on screen: the residency gate lives in main's read
// path, and a cache that never refetches routes straight around it. Any change
// to the key drops the data before anything else is drawn.
let calDataKey = '';
// When the read behind calData STARTED, so an open editor compares its change
// key only against a read that began after its own fresh one.
let calDataReadAt = 0;
// When the latest read that was kept, successful or not, started. Beside
// calError it tells an open editor that the newest read could not check it.
let calAttemptAt = 0;
let calShowSubjects = false;
let calLoading = false;
let calError = '';
let calView = 'week';
// null means today, worked out again at every read, so a page left open over
// midnight moves on by itself.
let calAnchor = null;
let calReqKey = '';
let calRereadWanted = false;
let calLastReadAt = 0;
let calLastOkAt = 0;
let calFailedAt = 0;
let calNextReadAt = 0;
let calBackoffMs = CAL_POLL_MS;
let calScrollTop = CAL_SCROLL_7AM;
let calGridSig = '';
let calProblemsSig = '';
let calNarrow = false;
// The events as last drawn, holds applied. The editor's overlap line reads it.
let calViewEvents = [];
// mailboxId:id -> { mailboxId, id, event | deleted, created, writtenAt, until, acct }
const calRecentWrites = new Map();
// Appointments created here that Outlook's own view never returned.
const calMissing = new Map();
let calLastWriteError = '';
let calWriteWarning = '';
let calNeedEditsNote = false;
let calInDashboard = false;
let calTop = null;
let calEditor = null;

const calDays = () => (calView === 'day' || calNarrow ? 1 : 7);
const calStartDate = () => calAnchor || calDayKey(new Date());

function calCurrentKey() {
  const enabled = (state && state.calendarMailboxes) || [];
  return [
    workspaceAcct(),
    enabled.map((m) => m.id).sort().join(','),
    calStartDate(),
    calDays(),
  ].join('|');
}

// One read at a time, and none lost. A request that arrives while a read is out
// is queued rather than dropped: Prev or Next pressed during a read used to be
// swallowed by an early return, leaving a week that looked empty until the next
// poll.
//
// Reads start on a key change, on the poll, on focus, after a write, or when
// asked. Never merely because there is no data: a render that fetched whenever
// the cache was empty re-entered itself from its own tail after a failed read,
// which was an unbounded IPC loop.
async function refreshCalendar() {
  if (POPOUT || !state) return;
  if (calLoading) { calRereadWanted = true; return; }
  if (!(state.calendarMailboxes || []).length) return;
  const key = calCurrentKey();
  const start = calStartDate();
  const days = calDays();
  calLoading = true;
  calRereadWanted = false;
  calReqKey = key;
  if (key !== calDataKey) {
    calData = null;
    calDataKey = key;
    calError = '';
    calAttemptAt = 0;
  }
  const startedAt = Date.now();

  let res = null;
  let failure = '';
  // Loading is cleared whatever happens in here. A throw from the render below
  // used to leave calLoading set for good, and every later request, the poll
  // and Refresh included, then only queued behind a read that never ran. The
  // throw itself still propagates, so the window's error log records it.
  try {
    renderCalendarPane();
    try {
      res = await window.cockpit.calendarRead({ start, days, windowUtc: calWindowUtc(start, days) });
    } catch (e) {
      failure = (e && e.message) || 'The calendar could not be read.';
    }
  } finally {
    calLoading = false;
  }
  const now = Date.now();
  calLastReadAt = now;

  // A result for an earlier account, mailbox set or window is thrown away, never
  // painted. A read still out during a Claude account switch used to land after
  // the cache was reset and redraw a pinned mailbox's meetings under the new
  // account until someone pressed Refresh.
  if (!state || calReqKey !== calCurrentKey()) {
    refreshCalendar();
    return;
  }
  if (!failure && (!res || typeof res !== 'object' || !Array.isArray(res.events))) {
    failure = (res && res.error) || 'The calendar read came back empty.';
  }
  const problems = !failure && Array.isArray(res.problems) ? res.problems.filter(Boolean) : [];
  const sources = !failure && Array.isArray(res.sources) ? res.sources : [];
  calAttemptAt = startedAt;
  if (failure) {
    // The events already on screen stay, and the top row says they are old.
    calError = failure;
  } else {
    calData = res;
    calDataKey = key;
    calDataReadAt = startedAt;
    calError = '';
  }

  // Throttled, thrown, or every mailbox failed: back off rather than keep
  // firing every minute. A mailbox that failed beside one that read fine is a
  // problem line, not a reason to slow the other one down. A residency skip is
  // not a failure at all: no read was attempted, and none will succeed until the
  // Claude account changes, so counting it said "Refresh failed", backed off up
  // to ten minutes, and stopped coming back to the window from reading again.
  // A mailbox waiting for an interactive sign-in is the same: main already
  // spaces out its own attempts for it, and nothing this page does sooner or
  // later will sign it in, so it must not slow the poll or say the refresh failed.
  const failed = problems.filter((p) => !calSkipProblem(p));
  const throttled = failed.filter((p) => Number(p.status) === 429);
  if (!failure && res && res.tzMismatch === true) failure = res.error || 'The calendar could not be read.';
  if (failure && res && res.tzMismatch === true) {
    // Main refused because Windows changed time zone. Reading again sooner or
    // later cannot fix that, only a restart can, so the wait stays as it was
    // rather than doubling toward ten minutes.
    calError = failure;
    calFailedAt = now;
  } else if (failure || throttled.length || (failed.length && !sources.length)) {
    const wait = throttled.reduce((n, p) => Math.max(n, calRetryAfterMs(p.retryAfter, now)), 0);
    calBackoffMs = calNextBackoff(calBackoffMs, wait);
    calFailedAt = now;
  } else {
    calBackoffMs = CAL_POLL_MS;
    calFailedAt = 0;
    calLastOkAt = now;
  }
  calNextReadAt = now + calBackoffMs;

  if (calRereadWanted) { refreshCalendar(); return; }
  renderCalendarPane();
}

// The server's events with this page's own recent writes laid over them. An
// appointment main has just written and read back is drawn at once and kept for
// two minutes even if the calendar view has not caught up, and a deleted one
// stays hidden for as long, or longer while reads of its mailbox keep failing.
// After that the first successful read of that mailbox wins, and a created
// block it still does not return becomes a problem line rather than silently
// disappearing.
function calMergeWrites(now) {
  const server = calData && Array.isArray(calData.events) ? calData.events.filter(Boolean) : [];
  const feeding = new Set(((state && state.calendarMailboxes) || []).map((m) => m.id));
  const acct = workspaceAcct();
  const same = (e, w) => e.mailboxId === w.mailboxId && e.id === w.id;
  let out = server.slice();
  for (const [k, w] of calRecentWrites) {
    // Held under another account, or for a mailbox no longer feeding the page:
    // the residency gate applies to these exactly as it does to a read.
    if (w.acct !== acct || !feeding.has(w.mailboxId)) { calRecentWrites.delete(k); continue; }
    const verdict = calHoldVerdict(w, now, calDataReadAt, calMailboxReadOk(calData, w.mailboxId), server.some((e) => same(e, w)),
      !!w.event && calLoadedCovers(w.event.start, w.event.end));
    if (verdict !== 'draw') {
      calRecentWrites.delete(k);
      if (verdict === 'missing') calMissing.set(k, w);
      continue;
    }
    out = out.filter((e) => !same(e, w));
    if (!w.deleted && w.event) out.push(w.event);
  }
  for (const [k, w] of calMissing) {
    if (w.acct !== acct || !feeding.has(w.mailboxId) || server.some((e) => same(e, w))) calMissing.delete(k);
  }
  return out;
}

// Whether the loaded window holds the whole of [start, end).
function calLoadedCovers(startIso, endIso) {
  if (!calData) return false;
  const p = calParseDay(calStartDate());
  if (!p) return false;
  const a = Date.parse(startIso);
  const b = Date.parse(endIso);
  return Number.isFinite(a) && Number.isFinite(b) &&
    a >= new Date(p.y, p.m - 1, p.d).getTime() && b <= new Date(p.y, p.m - 1, p.d + calDays()).getTime();
}

function calMakeBtn(label, onClick) {
  const b = document.createElement('button');
  b.className = 'cal-toggle';
  b.textContent = label;
  b.addEventListener('click', onClick);
  return b;
}

const calSetText = (el, text) => { if (el.textContent !== text) el.textContent = text; };

function calMailboxLabel(m) {
  return [m.org, m.email, cloudLabel(m.cloud)].filter(Boolean).join(' - ');
}

// Main only reads a window that starts within two years of today.
function calInReach(date) {
  const today = calDayKey(new Date());
  return !!date && date >= calAddDays(today, -720) && date <= calAddDays(today, 720);
}

function calStep(dir) {
  const next = calAddDays(calStartDate(), dir * calDays());
  if (!calInReach(next)) return;
  calAnchor = next === calDayKey(new Date()) ? null : next;
  renderCalendarPane();
}

// The top row is built once and updated in place. Rebuilding it on every read
// flipped it twice a minute, and a Next pressed in that moment went nowhere.
function calRenderTop(metaEl, enabled, now) {
  if (!calTop || calTop.row.parentNode !== metaEl) {
    metaEl.textContent = '';
    const row = document.createElement('div');
    row.className = 'cal-meta';
    const stamp = document.createElement('span');
    stamp.className = 'cal-stamp';
    const seg = document.createElement('span');
    seg.className = 'cal-seg';
    const day = calMakeBtn('Day', () => { calView = 'day'; renderCalendarPane(); });
    const week = calMakeBtn('Week', () => { calView = 'week'; renderCalendarPane(); });
    seg.append(day, week);
    const prev = calMakeBtn('Prev', () => calStep(-1));
    const today = calMakeBtn('Today', () => { calAnchor = null; renderCalendarPane(); });
    const next = calMakeBtn('Next', () => calStep(1));
    const range = document.createElement('span');
    range.className = 'cal-range';
    const subjects = calMakeBtn('Show subjects', () => { calShowSubjects = !calShowSubjects; renderCalendarPane(); });
    const refresh = calMakeBtn('Refresh', () => refreshCalendar());
    refresh.title = 'Read the calendar again now';
    row.append(stamp, seg, prev, today, next, range, subjects, refresh);
    metaEl.appendChild(row);
    calTop = { row, stamp, day, week, prev, today, next, range, subjects, refresh };
  }
  const t = calTop;
  t.row.hidden = !enabled.length;
  if (!enabled.length) return;

  const days = calDays();
  const start = calStartDate();
  let stamp;
  if (calFailedAt) {
    const left = calNextReadAt - now;
    stamp = `Refresh failed at ${calFmtClock(new Date(calFailedAt))}, ` +
      (calLoading ? 'retrying now' : left > 60 * 1000 ? `retrying in ${Math.ceil(left / 60000)} min` : 'retrying in under a minute');
  } else if (calData && calLastOkAt) {
    stamp = `Refreshed ${calFmtClock(new Date(calLastOkAt))} - updates every minute`;
  } else {
    stamp = calLoading ? 'Reading...' : 'Not read yet';
  }
  calSetText(t.stamp, stamp);
  t.stamp.classList.toggle('failed', !!calFailedAt);

  t.day.classList.toggle('on', days === 1);
  t.week.classList.toggle('on', days === 7);
  t.week.disabled = calNarrow;
  t.week.title = calNarrow ? 'Too narrow for a week here. Widen the window to see seven days.' : 'Seven days from the first day shown';
  t.today.classList.toggle('on', !calAnchor);
  t.prev.disabled = !calInReach(calAddDays(start, -days));
  t.next.disabled = !calInReach(calAddDays(start, days));
  t.prev.title = days === 1 ? 'Previous day' : 'Previous seven days';
  t.next.title = days === 1 ? 'Next day' : 'Next seven days';

  const p = calParseDay(start);
  const first = new Date(p.y, p.m - 1, p.d);
  const last = new Date(p.y, p.m - 1, p.d + days - 1);
  calSetText(t.range, days === 1
    ? `${calFmtDay(first)}, ${first.getFullYear()}`
    : `${CAL_MON[first.getMonth()]} ${first.getDate()} - ${CAL_MON[last.getMonth()]} ${last.getDate()}, ${last.getFullYear()}`);
  calSetText(t.subjects, calShowSubjects ? 'Hide subjects' : 'Show subjects');
  calSetText(t.refresh, calLoading ? 'Reading...' : 'Refresh');
}

function calDismiss(what) {
  if (what === 'need-edits') calNeedEditsNote = false;
  else if (what === 'write-error') calLastWriteError = '';
  else if (what === 'write-warning') calWriteWarning = '';
  else if (what.startsWith('missing:')) calMissing.delete(what.slice(8));
  renderCalendarPane();
}

// A failed read is reported rather than drawn as an empty week, which would look
// exactly like a clear one.
function calRenderProblems(probEl, enabled, now) {
  const items = [];
  if (calNeedEditsNote && enabled.some((m) => m.canEdit)) calNeedEditsNote = false;
  if (calNeedEditsNote) items.push([calNeedEditsText(enabled), 'asst-note', 'need-edits']);
  if (calError) items.push(['The calendar could not be read: ' + calError, 'asst-note cal-problem', '']);
  for (const pr of (calData && calData.problems) || []) {
    // A residency skip is how the page is meant to behave under this account,
    // not a read that went wrong, so it is not drawn as one. Nor is a mailbox
    // waiting for a sign-in: its text already says what to do.
    if (pr) items.push([(pr.org ? pr.org + ': ' : '') + (pr.error || 'Its calendar could not be read.'), calSkipProblem(pr) ? 'asst-note' : 'asst-note cal-problem', '']);
  }
  // Written when the save finished, and hidden here, at the moment they are
  // drawn, by whatever Show subjects says now.
  if (calLastWriteError) items.push([calMeetingSafe(calLastWriteError, calShowSubjects), 'asst-note cal-problem', 'write-error']);
  if (calWriteWarning) items.push([calMeetingSafe(calWriteWarning, calShowSubjects), 'asst-note', 'write-warning']);
  for (const [k, w] of calMissing) {
    items.push([
      `An appointment you added at ${calFmtClock(new Date(w.writtenAt))}, for ${calFmtRange(w.event.start, w.event.end)}` +
        `${w.event.source ? ' in ' + w.event.source : ''}, has still not appeared in Outlook's calendar. Check Outlook before adding it again.`,
      'asst-note cal-problem', 'missing:' + k,
    ]);
  }
  if (enabled.length && calLastOkAt && !calLoading && now - calLastOkAt > CAL_STALE_MS) {
    items.push([`Nothing has refreshed since ${calFmtClock(new Date(calLastOkAt))}, so this calendar may be out of date.`, 'asst-note cal-problem', '']);
  }
  const sig = JSON.stringify(items);
  if (sig === calProblemsSig) return;
  calProblemsSig = sig;
  probEl.textContent = '';
  for (const [text, cls, dismiss] of items) {
    const p = document.createElement('p');
    p.className = cls;
    p.textContent = text;
    if (dismiss) {
      const b = document.createElement('button');
      b.className = 'linkbtn cal-dismiss';
      b.textContent = 'Dismiss';
      b.addEventListener('click', () => calDismiss(dismiss));
      p.appendChild(b);
    }
    probEl.appendChild(p);
  }
}

function calEventBlock(pl, byId, multi) {
  const ev = pl.ev;
  const mbx = byId.get(ev.mailboxId);
  const canEdit = !ev.private && !!ev.id && ev.editable === true && !!(mbx && mbx.canEdit);
  // Private blocks are plain divs with no handler: taken time with nothing in it
  // to open.
  const el = document.createElement(ev.private ? 'div' : 'button');
  if (!ev.private) el.type = 'button';
  el.className = 'calg-ev' + (ev.minor ? ' minor' : '') + (ev.private ? ' private' : canEdit ? '' : ' locked');
  el.style.top = (pl.startMin / 30) * CAL_SLOT_PX + 'px';
  el.style.height = Math.max(10, ((pl.endMin - pl.startMin) / 30) * CAL_SLOT_PX - 2) + 'px';
  el.style.left = `calc(${(pl.lane * 100) / pl.lanes}% + 2px)`;
  el.style.width = `calc(${100 / pl.lanes}% - 4px)`;

  const time = `${calFmtTime(new Date(ev.start))} - ${calFmtTime(new Date(ev.end))}`;
  // Hidden mode still shows the time is taken, which is the half an operator
  // needs at a glance, without naming who it is with.
  const label = ev.private ? 'Private' : calShowSubjects ? ev.subject || '(no subject)' : 'Busy';
  const title = document.createElement('span');
  title.className = 'calg-ev-title';
  title.textContent = label;
  const sub = document.createElement('span');
  sub.className = 'calg-ev-sub';
  // The source is shown in BOTH modes. It names the mailbox, not the meeting,
  // and without it a GCC High calendar and a commercial one render as one
  // undifferentiated wall of "Busy".
  sub.textContent = time + (multi && ev.source ? '  -  ' + ev.source : '');
  el.append(title, sub);

  // The reason something is view-only can carry a meeting's size, which is part
  // of what hiding hides, so the tooltip names it only when subjects are shown.
  const tip = [label, time];
  if (multi && ev.source) tip.push(ev.source);
  if (!ev.private && !canEdit) tip.push(calShowSubjects && ev.lockReason ? 'view only: ' + ev.lockReason : 'view only');
  el.title = tip.join(', ');
  if (!ev.private) {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      openCalEditor({ mode: 'open', row: ev });
    });
  }
  return el;
}

function calRenderGrid(calEl, enabled, events, now) {
  // Nothing switched on is a different situation from a genuinely clear week,
  // and the pane has to say which, or an empty grid reads as "no meetings" when
  // it actually means "no mailbox is feeding this".
  if (!enabled.length) {
    if (calGridSig === 'none' && calEl.firstChild) return;
    calGridSig = 'none';
    calEl.textContent = '';
    const p = document.createElement('p');
    p.className = 'asst-note';
    p.textContent = 'No mailbox calendars are switched on. Open Mailboxes and turn on Calendar for the mailbox whose day you want here.';
    calEl.appendChild(p);
    return;
  }

  const start = calStartDate();
  const days = calDays();
  const today = calDayKey(new Date(now));
  const byId = new Map(enabled.map((m) => [m.id, m]));
  const editable = enabled.filter((m) => m.canEdit).map((m) => m.id);
  const multi = enabled.length > 1;
  const veil = calData ? '' : calLoading ? 'Reading your calendar...' : calError ? 'Not read. Refresh to try again.' : 'Not read yet.';
  const sig = calGridSignature({
    start, days, subjects: calShowSubjects, narrow: calNarrow, editable,
    sources: enabled.map((m) => m.id + '=' + (m.org || '')), today, veil,
  }, events);
  if (sig === calGridSig && calEl.querySelector('.calg')) return;
  calGridSig = sig;

  const cols = 'calg-days-' + days;
  const wrap = document.createElement('div');
  wrap.className = 'calg' + (editable.length ? ' calg-can-add' : '');
  const scroll = document.createElement('div');
  scroll.className = 'calg-scroll';

  const p = calParseDay(start);
  const dayInfo = [];
  for (let i = 0; i < days; i++) {
    const d0 = new Date(p.y, p.m - 1, p.d + i);
    dayInfo.push({ date: calDayKey(d0), d0, d1: new Date(p.y, p.m - 1, p.d + i + 1) });
  }

  // Day headers and the all-day strip share one sticky block inside the scroll
  // area, so they line up with the columns below to the pixel and stay in view
  // with the day scrolled to 7am.
  const head = document.createElement('div');
  head.className = 'calg-head';
  const dayRow = document.createElement('div');
  dayRow.className = 'calg-dayrow ' + cols;
  dayRow.appendChild(document.createElement('div'));
  for (const di of dayInfo) {
    const h = document.createElement('div');
    h.className = 'calg-day' + (di.date === today ? ' today' : '');
    h.textContent = calFmtDay(di.d0);
    dayRow.appendChild(h);
  }
  head.appendChild(dayRow);

  const allDay = events.filter((e) => e.allDay);
  if (allDay.length) {
    const strip = document.createElement('div');
    strip.className = 'calg-allday ' + cols;
    const corner = document.createElement('div');
    corner.className = 'calg-corner';
    corner.textContent = 'All day';
    strip.appendChild(corner);
    for (const di of dayInfo) {
      const cell = document.createElement('div');
      cell.className = 'calg-allday-cell';
      for (const ev of allDay) {
        const s = Date.parse(ev.start);
        const e = Date.parse(ev.end);
        if (!(s < di.d1.getTime() && e > di.d0.getTime())) continue;
        // Read-only: all-day events are never offered for change here.
        const chip = document.createElement('div');
        chip.className = 'calg-chip' + (ev.minor ? ' minor' : '') + (ev.private ? ' private' : '');
        const text = ev.private ? 'Private' : calShowSubjects ? ev.subject || '(no subject)' : 'All day';
        chip.textContent = text + (multi && ev.source ? '  -  ' + ev.source : '');
        chip.title = chip.textContent;
        cell.appendChild(chip);
      }
      strip.appendChild(cell);
    }
    head.appendChild(strip);
  }
  scroll.appendChild(head);

  const body = document.createElement('div');
  body.className = 'calg-body ' + cols;
  const gutter = document.createElement('div');
  gutter.className = 'calg-gutter';
  for (let min = 0; min < CAL_DAY_MIN; min += 30) {
    const cell = document.createElement('div');
    cell.className = 'calg-hour';
    if (min && min % 60 === 0) {
      const label = document.createElement('span');
      label.textContent = calFmtMinutes(min, true);
      cell.appendChild(label);
    }
    gutter.appendChild(cell);
  }
  body.appendChild(gutter);

  for (const di of dayInfo) {
    const col = document.createElement('div');
    col.className = 'calg-col' + (di.date === today ? ' today' : '');
    for (let min = 0; min < CAL_DAY_MIN; min += 30) {
      const slot = document.createElement('div');
      slot.className = 'calg-slot' + (min % 60 === 0 ? ' hour' : '');
      slot.dataset.min = String(min);
      col.appendChild(slot);
    }
    for (const pl of calLayoutLanes(events, di.d0, di.d1)) col.appendChild(calEventBlock(pl, byId, multi));
    if (di.date === today) {
      const line = document.createElement('div');
      line.className = 'calg-now';
      line.style.top = (calWallMinutes(new Date(now)) / 30) * CAL_SLOT_PX + 'px';
      col.appendChild(line);
    }
    col.addEventListener('click', (e) => {
      // A block, private ones included, is never a place to create on top of.
      if (e.target.closest('.calg-ev')) return;
      const slot = e.target.closest('.calg-slot');
      if (slot) openCalEditor({ mode: 'create', date: di.date, minutes: Number(slot.dataset.min) });
    });
    body.appendChild(col);
  }
  scroll.appendChild(body);
  wrap.appendChild(scroll);
  if (veil) {
    const v = document.createElement('div');
    v.className = 'calg-veil';
    v.textContent = veil;
    wrap.appendChild(v);
  }

  calEl.textContent = '';
  calEl.appendChild(wrap);
  scroll.scrollTop = calScrollTop;
  scroll.addEventListener('scroll', () => {
    // A page being hidden reports 0 with no layout behind it; that is not a
    // place the operator scrolled to.
    if (scroll.clientHeight) calScrollTop = scroll.scrollTop;
  });
}

function calMoveNowLine() {
  const line = document.querySelector('#dash-calendar .calg-now');
  if (line) line.style.top = (calWallMinutes(new Date()) / 30) * CAL_SLOT_PX + 'px';
}

// The calendar half of the Dashboard. Safe to call on every state push: the top
// row updates in place, and the problem lines and the grid rebuild only when
// what they show has changed.
function renderCalendarPane() {
  if (POPOUT || !state) return;
  const metaEl = $('dash-meta');
  const probEl = $('dash-problems');
  const calEl = $('dash-calendar');
  if (!metaEl || !probEl || !calEl) return;

  // Day view is forced where seven columns will not fit. Measured only when the
  // column has a width, so a render while the page is hidden cannot flip it.
  if (calEl.clientWidth > 0) calNarrow = calEl.clientWidth < CAL_NARROW_PX;

  const enabled = state.calendarMailboxes || [];
  const key = calCurrentKey();
  if (key !== calDataKey) {
    calData = null;
    calDataKey = key;
    calError = '';
    calAttemptAt = 0;
    if (enabled.length) {
      const busy = calLoading;
      refreshCalendar();
      // An idle refresh has already drawn the page, with "Reading..." in it.
      if (!busy) return;
    }
  }

  calEditorGuard();
  const now = Date.now();
  calViewEvents = calMergeWrites(now);
  calRenderTop(metaEl, enabled, now);
  calRenderProblems(probEl, enabled, now);
  calRenderGrid(calEl, enabled, calViewEvents, now);
  if (calEditor) {
    calCheckEditorStale();
    renderCalEditor();
  }
}

// One timer, created once. It is never started from a render, which runs on
// every state push. It reads only while the Dashboard is actually on screen in
// the main window: the assistant popout loads this same file and would
// otherwise poll a second time for a page it never shows.
function calPollTick() {
  if (POPOUT || !state || !state.dashboardMode || document.visibilityState !== 'visible') return;
  // Claim ages move with the clock, not with state pushes.
  renderDashboardSide();
  // Re-anchors at local midnight when the page is on Today: the key changes.
  renderCalendarPane();
  if (!calLoading && (state.calendarMailboxes || []).length && Date.now() >= calNextReadAt) refreshCalendar();
  calMoveNowLine();
}
setInterval(calPollTick, CAL_TICK_MS);

// Back from Outlook, or back to a hidden window: read again if the last read is
// more than a few seconds old, so a change made over there shows here.
function calWake() {
  if (POPOUT || !state || !state.dashboardMode || document.visibilityState !== 'visible') return;
  if (calLoading || !(state.calendarMailboxes || []).length) return;
  const now = Date.now();
  if (now - calLastReadAt < CAL_WAKE_MS) return;
  // Coming back never jumps a Retry-After or a failure backoff. Refresh, Prev
  // and Next still do, because the operator asked for those.
  if (calFailedAt && now < calNextReadAt) return;
  refreshCalendar();
}

if (!POPOUT && typeof ResizeObserver === 'function' && $('dash-calendar')) {
  new ResizeObserver(() => {
    const el = $('dash-calendar');
    if (!el || !el.clientWidth || !state || !state.dashboardMode) return;
    if ((el.clientWidth < CAL_NARROW_PX) === calNarrow) return;
    // Deferred: redrawing inside the observer changes the very size it watches,
    // which Chromium reports as a loop error on window, and this window writes
    // every error to the log.
    setTimeout(renderCalendarPane, 0);
  }).observe($('dash-calendar'));
}

// What to work on, beside when you have to do it.
//
// Flightdeck's equivalent of a TASKS.md is the ticket store, and it is already
// in every state push, cross-tenant, so this needs no file picked and no second
// source of truth: it fills itself from the same tickets the board and the
// background scheduler use.
const PRIO_RANK = { high: 0, normal: 1, low: 2 };

// The high, normal and low buttons, shared by this column and the ticket detail
// so a click means the same thing in both places.
function prioButtons(id, current) {
  const level = PRIO_RANK[current] !== undefined ? current : 'normal';
  const prio = document.createElement('div');
  prio.className = 'dash-prio';
  for (const want of ['high', 'normal', 'low']) {
    const b = document.createElement('button');
    b.textContent = want;
    if (want === level) b.className = 'on';
    b.title = `Set ${id} to ${want} priority`;
    b.addEventListener('click', async () => {
      if (want === level) return;
      for (const x of prio.querySelectorAll('button')) x.disabled = true;
      // main writes the ticket and pushes state, so the re-render arrives on
      // its own: it reorders the Dashboard column and re-reads an open ticket
      // detail. Nothing is mutated locally, so neither can drift from what the
      // app itself wrote. Neither sees a ticket file edited outside Flightdeck:
      // nothing watches the folder, so that change shows only after the next
      // state push for any reason.
      const r = await window.cockpit
        .ticketUpdate(id, { priority: want })
        .catch(() => ({ error: 'The change did not go through.' }));
      if (r && r.error) {
        for (const x of prio.querySelectorAll('button')) x.disabled = false;
        alert(r.error);
      }
    });
    prio.appendChild(b);
  }
  return prio;
}

// How long a ticket has been held. A claim is only released by an enabled
// scheduler's own tick or at startup, so with the scheduler off a run that died
// leaves "held" on screen indefinitely, and its age is what gives that away.
// Whole hours, so the column is not rebuilt every minute just to count.
function dashClaimAge(claimedAt, now) {
  const at = Date.parse(claimedAt || '');
  if (!Number.isFinite(at)) return 'held';
  const hours = Math.floor(Math.max(0, now - at) / 3600000);
  const text = hours < 1 ? 'held under 1h' : hours < 48 ? `held ${hours}h` : `held ${Math.floor(hours / 24)}d`;
  // Two hours is the age at which releaseStale frees a claim.
  return hours >= 2 ? text + ', likely stale' : text;
}

let dashSideSig = '';
// The tickets element, kept by reference: renderDashboardTasks empties its own
// host on every redraw and puts this back in place, so it is out of the
// document for a moment and an id lookup would miss it.
let dashTicketsEl = null;
const dashTicketsNode = () => dashTicketsEl || (dashTicketsEl = $('dash-tickets'));
const ttTicketOpen = new Set(); // ticket project ids whose cards are expanded

// The tickets follow the task tracker's Today / Projects switch, once the
// tracker is there to show the switch.
const dashTicketCards = () => tasksMode === 'projects' && !!(tasksBoard && tasksBoard.ok);

function renderDashboardSide() {
  const el = dashTicketsNode();
  if (!el) return;

  const all = ((state && state.tickets) || []).filter(Boolean);
  // Closed tickets leave the moment they close: every ticket writer, an agent's
  // tool call included, goes through Tickets._write, which pushes state.
  const open = all.filter((t) => t.status !== 'closed');
  const projects = new Map(((state && state.ticketProjects) || []).map((p) => [p.id, p.title || p.id]));
  const now = Date.now();
  const cards = dashTicketCards();

  // Rebuilt only when something it shows has changed. It used to be emptied and
  // rebuilt on every state push, and each calendar read rebuilt it twice more,
  // so a priority click landing mid-rebuild was lost and keyboard focus dropped.
  const sig = JSON.stringify([
    open.map((t) => [
      t.id, t.status, t.priority, t.updated, t.claimedBy, t.claimedAt, t.blockedReason, t.project, t.title,
      t.claimedBy ? dashClaimAge(t.claimedAt, now) : '',
    ]),
    [...projects],
    cards,
    cards ? [all.filter((t) => t.status === 'closed').map((t) => t.project), [...ttTicketOpen]] : 0,
  ]);
  if (sig === dashSideSig && el.firstChild) return;
  dashSideSig = sig;
  el.textContent = '';
  el.className = cards ? 'tt-tk-cards' : '';

  // Priority first, then the oldest ticket: within one level the thing that has
  // been waiting longest is the thing to do next. The background scheduler ranks
  // the same way, but this is NOT a preview of what an unattended run would take:
  // the scheduler picks only pending tickets, and skips paused projects, projects
  // bound to no profile, and any profile that is active or already busy.
  const num = (id) => Number(String(id).replace(/\D+/g, '')) || 0;
  const rank = (t) => (PRIO_RANK[t.priority] !== undefined ? PRIO_RANK[t.priority] : 1);
  open.sort((a, b) => rank(a) - rank(b) || num(a.id) - num(b.id));

  const addRow = (t, host) => {
    const level = PRIO_RANK[t.priority] !== undefined ? t.priority : 'normal';
    const row = document.createElement('div');
    row.className = 'dash-tk p-' + level;

    const id = document.createElement('div');
    id.className = 'dash-tk-id';
    id.textContent = t.id;
    const ttl = document.createElement('div');
    ttl.className = 'dash-tk-title';
    ttl.textContent = t.title || '(untitled)';
    row.append(id, ttl);

    // Which project it belongs to, because this board is cross-tenant and a
    // title alone does not say whose work it is.
    const bits = [];
    // A ticket whose project no longer exists says so. The board flags stranded
    // work on purpose, because it has to be loud; this column used to drop the
    // project silently and render it like any other ticket.
    if (projects.has(t.project)) bits.push(projects.get(t.project));
    else bits.push(t.project ? `unrouted (no project ${t.project})` : 'unrouted');
    // Why it is blocked, as the board shows. "blocked" alone says there is a
    // problem and nothing about what it is, so the bare status is dropped when
    // the reason is there to replace it.
    if (t.status && t.status !== 'pending' && !(t.status === 'blocked' && t.blockedReason)) bits.push(t.status);
    if (t.blockedReason) bits.push('blocked: ' + t.blockedReason);
    if (t.claimedBy) bits.push(dashClaimAge(t.claimedAt, now));
    if (bits.length) {
      const where = document.createElement('div');
      where.className = 'dash-tk-where';
      where.textContent = bits.join('  -  ');
      row.appendChild(where);
    }

    const prio = prioButtons(t.id, t.priority);
    // A priority click is not a click on the row.
    prio.addEventListener('click', (e) => e.stopPropagation());
    row.appendChild(prio);
    row.classList.add('clickable');
    row.title = 'Open this ticket';
    row.addEventListener('click', () => openTicketEditor(t.id));
    host.appendChild(row);
  };

  // What you marked as a priority gets its own group at the top, with everything
  // else quieter underneath. Deliberately NOT a high-only filter: tickets are
  // created at normal, so a high-only list would start empty and leave a normal
  // ticket out of sight until someone went looking for it.
  const group = (label, items, emptyText, quiet) => {
    const head = document.createElement('div');
    head.className = 'dash-side-title' + (quiet ? ' quiet' : '');
    head.textContent = items.length ? `${label} (${items.length})` : label;
    el.appendChild(head);
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'dash-side-empty';
      empty.textContent = emptyText;
      el.appendChild(empty);
      return;
    }
    const box = document.createElement('div');
    box.className = 'dash-side-group' + (quiet ? ' quiet' : '');
    for (const t of items) addRow(t, box);
    el.appendChild(box);
  };

  if (cards) { renderTicketCards(el, all, open, projects, now); return; }

  const high = open.filter((t) => t.priority === 'high');
  const rest = open.filter((t) => t.priority !== 'high');
  group(
    'Priorities',
    high,
    open.length ? 'Nothing marked high. Promote a ticket below to pin it here.' : 'No open tickets.',
    false
  );
  if (rest.length) group('Everything else', rest, '', true);
}

// The tickets in the Projects view: a card per ticket project, drawn like the
// task tracker's project cards but kept apart from them under their own
// heading. Tickets carry a project, not the tracker's client tags, so they are
// never guessed into a task card. Always shown, Hide or not, as the Priorities
// column always was. `open` arrives ranked.
function renderTicketCards(el, all, open, projects, now) {
  const mk = elem;
  const badge = (text, cls) => mk('span', 'tt-badge' + (cls ? ' ' + cls : ''), text);
  const UNROUTED = '\u0000unrouted';
  const keyOf = (t) => (projects.has(t.project) ? t.project : UNROUTED);
  const groups = new Map();
  for (const t of all) {
    const k = keyOf(t);
    if (!groups.has(k)) groups.set(k, { key: k, open: [], closed: 0 });
    if (t.status === 'closed') groups.get(k).closed++;
    else groups.get(k).open.push(t);
  }
  const list = [...groups.values()].map((g) => ({
    ...g,
    name: g.key === UNROUTED ? 'Unrouted tickets' : projects.get(g.key),
    high: g.open.filter((t) => t.priority === 'high').length,
    blocked: g.open.filter((t) => t.status === 'blocked').length,
    working: g.open.filter((t) => t.status === 'working').length,
  }));
  // Unrouted work first, because it is stranded; then the most high-priority
  // work, the most open work, and the name.
  list.sort((a, c) => ((c.key === UNROUTED) - (a.key === UNROUTED))
    || c.high - a.high || c.open.length - a.open.length || String(a.name).localeCompare(String(c.name)));

  const summary = mk('div', 'tt-proj-summary tt-tk-head');
  summary.appendChild(mk('span', 'tt-tk-label', 'Tickets'));
  const part = (n, text) => { const s = mk('span'); s.appendChild(mk('b', '', String(n))); s.appendChild(document.createTextNode(text)); summary.appendChild(s); };
  part(open.length, ' open');
  const highs = open.filter((t) => t.priority === 'high').length;
  if (highs) part(highs, ' high priority');
  part(list.length, list.length === 1 ? ' project' : ' projects');
  el.appendChild(summary);
  if (!list.length) { el.appendChild(mk('div', 'tt-empty', 'No tickets yet.')); return; }

  for (const g of list) {
    const total = g.open.length + g.closed;
    const isOpen = ttTicketOpen.has(g.key);
    const card = mk('div', 'tt-proj' + (isOpen ? ' open' : ''));
    const head = mk('div', 'tt-proj-head');
    head.title = isOpen ? 'Collapse' : 'Expand';
    const name = mk('span', 'tt-proj-name');
    const dot = mk('span', 'tt-proj-dot tt-tk-dot');
    if (g.key === UNROUTED) dot.style.background = 'var(--tt-danger)';
    name.append(dot, document.createTextNode(g.name));
    const prog = mk('div', 'tt-proj-progress');
    const bar = mk('div', 'tt-proj-bar');
    bar.title = `${g.closed} closed, ${g.open.length} open`;
    const seg = mk('span', 'seg-done'); seg.style.width = (total ? Math.round(g.closed / total * 100) : 0) + '%';
    bar.appendChild(seg);
    prog.append(bar, mk('span', 'tt-proj-label', `${g.closed} of ${total} closed \u00B7 ${g.open.length} open`));
    const badges = mk('div', 'tt-row-meta tt-proj-badges');
    if (g.high) badges.appendChild(badge(`${g.high} high`, 'danger'));
    if (g.blocked) badges.appendChild(badge(`${g.blocked} blocked`));
    if (g.working) badges.appendChild(badge(`${g.working} working`, 'p1'));
    { const who = mk('div', 'tt-proj-who'); who.append(name, badges); head.append(mk('span', 'tt-proj-caret', '\u25B6'), who, prog); }
    head.addEventListener('click', () => {
      if (isOpen) ttTicketOpen.delete(g.key); else ttTicketOpen.add(g.key);
      renderDashboardSide();
    });
    card.appendChild(head);

    if (isOpen) {
      const body = mk('div', 'tt-proj-body');
      if (!g.open.length) body.appendChild(mk('div', 'tt-empty', 'All closed.'));
      // Blocked tickets first, under their own heading, so the card's
      // "N blocked" badge points at something visible.
      const blocked = g.open.filter((t) => t.status === 'blocked');
      const rest = g.open.filter((t) => t.status !== 'blocked');
      const groups = blocked.length ? [['Blocked', blocked], ['Open', rest]] : [['', rest]];
      for (const [label, items] of groups) {
        if (!items.length) continue;
        if (label) body.appendChild(mk('div', 'tt-archive-group' + (label === 'Blocked' ? ' danger' : ''), `${label} (${items.length})`));
      for (const t of items) {
        const level = PRIO_RANK[t.priority] !== undefined ? t.priority : 'normal';
        const row = mk('div', 'tt-row tt-proj-row tt-tk-row p-' + level + (t.status === 'blocked' ? ' is-blocked' : ''));
        const text = mk('div');
        const title = mk('div', 'tt-row-title');
        title.append(mk('span', 'tt-tk-id', t.id), document.createTextNode(t.title || '(untitled)'));
        text.appendChild(title);
        if (t.status === 'blocked') {
          text.appendChild(mk('div', 'tt-tk-blocked', 'Waiting on: ' + (t.blockedReason || 'no reason recorded')));
        }
        const bits = [];
        if (g.key === UNROUTED) bits.push(t.project ? `no project ${t.project}` : 'no project');
        if (t.claimedBy) bits.push(dashClaimAge(t.claimedAt, now));
        if (bits.length) text.appendChild(mk('div', 'tt-row-status', bits.join('  -  ')));
        const meta = mk('div', 'tt-row-meta');
        // The status, when it is anything but waiting its turn.
        if (t.status && t.status !== 'pending') {
          meta.appendChild(mk('span', 'tt-badge' + (t.status === 'blocked' ? ' danger' : t.status === 'working' ? ' p1' : ''), t.status));
        }
        const prio = prioButtons(t.id, t.priority);
        // A priority click is not a click on the row.
        prio.addEventListener('click', (e) => e.stopPropagation());
        meta.appendChild(prio);
        row.append(text, meta);
        row.title = 'Open this ticket';
        row.addEventListener('click', () => openTicketEditor(t.id));
        body.appendChild(row);
      }
      }
      card.appendChild(body);
    }
    el.appendChild(card);
  }
}

// ---- the popups: one task (TASKS.md) or one ticket, opened from any row ----
// On document.body rather than inside the Dashboard, which redraws itself
// whenever TASKS.md changes: a popup inside it would vanish mid-edit when the
// refresh job wrote the file. One at a time.
let ttModalEl = null;
let ttModalDirty = () => false;
let ttModalSeq = 0;

function ttCloseModal() {
  if (!ttModalEl) return;
  ttModalEl.remove();
  ttModalEl = null;
  ttModalDirty = () => false;
  document.removeEventListener('keydown', ttModalKey, true);
}
function ttTryCloseModal() {
  if (ttModalDirty() && !confirm('Discard your changes?')) return;
  ttCloseModal();
}
function ttModalKey(e) {
  if (e.key !== 'Escape') return;
  e.preventDefault();
  e.stopPropagation();
  ttTryCloseModal();
}
// The frame: a title field, a close button, a scrolling body and a footer.
function ttOpenModal(titleText, titlePlaceholder) {
  ttCloseModal();
  const root = elem('div', 'tt-modal-root');
  const back = elem('div', 'tt-modal-back');
  const box = elem('div', 'tt-modal');
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  const head = elem('div', 'tt-m-head');
  const title = elem('input', 'tt-m-title');
  title.value = titleText || '';
  title.placeholder = titlePlaceholder || '';
  const x = elem('button', 'tt-m-x', '\u00D7');
  x.title = 'Close (Esc)';
  x.addEventListener('click', ttTryCloseModal);
  head.append(title, x);
  const body = elem('div', 'tt-m-body');
  const foot = elem('div', 'tt-m-foot');
  box.append(head, body, foot);
  back.appendChild(box);
  // A press that starts and ends on the backdrop closes; a text selection
  // dragged out of the popup does not.
  let downOnBack = false;
  back.addEventListener('mousedown', (e) => { downOnBack = e.target === back; });
  back.addEventListener('click', (e) => { if (downOnBack && e.target === back) ttTryCloseModal(); });
  root.appendChild(back);
  document.body.appendChild(root);
  ttModalEl = root;
  document.addEventListener('keydown', ttModalKey, true);
  return { title, body, foot, seq: ++ttModalSeq };
}
function ttField(body, label, hint) {
  const l = elem('div', 'tt-m-label', label);
  if (hint) l.appendChild(elem('span', 'tt-m-hint', ' - ' + hint));
  body.appendChild(l);
  return l;
}
function ttArea(body, value, placeholder) {
  const a = elem('textarea', 'tt-m-area');
  a.value = value || '';
  if (placeholder) a.placeholder = placeholder;
  body.appendChild(a);
  return a;
}
function ttStamp(s) {
  if (!s) return '-';
  const d = new Date(s.length <= 10 ? s + 'T00:00' : s);
  return Number.isNaN(d.getTime()) ? s : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
function ttFootButtons(foot, { left = [], onSave, saveLabel = 'Save' }) {
  const l = elem('div', 'tt-m-foot-left');
  l.append(...left);
  const err = elem('div', 'tt-m-err');
  const cancel = elem('button', 'tt-m-btn', 'Cancel');
  cancel.addEventListener('click', ttTryCloseModal);
  const save = elem('button', 'tt-m-btn primary', saveLabel);
  save.addEventListener('click', onSave);
  const r = elem('div', 'tt-m-foot-right');
  r.append(err, cancel, save);
  foot.append(l, r);
  return { err, save };
}

// A task, as the board's detail dialog edits it. Saved in one write of that
// task's lines (tasks.js operatorEdit), refused if the task itself changed
// in TASKS.md since the popup opened.
function openTaskEditor(t) {
  const m = ttOpenModal(t.title, 'Task title');
  const { body, foot } = m;

  ttField(body, 'Objective');
  const obj = ttArea(body, t.obj, 'What does done look like?');
  ttField(body, 'Context', 'auto from Outlook / Teams');
  const ctx = ttArea(body, t.ctx);
  ttField(body, 'Details', 'one point per line; a line ending in ":" is a header');
  const details = ttArea(body, (t.details || []).join('\n'));
  details.classList.add('tall');

  const grid = elem('div', 'tt-m-grid');
  const cell = (label, input) => { const c = elem('div'); c.append(elem('div', 'tt-m-label', label), input); grid.appendChild(c); return input; };
  const pri = elem('select', 'tt-m-input');
  for (const v of ['', 'P1', 'P2', 'P3', 'P4']) { const o = elem('option', '', v || '-'); o.value = v; pri.appendChild(o); }
  pri.value = t.pri || '';
  cell('Priority', pri);
  const eff = elem('input', 'tt-m-input'); eff.value = t.eff || ''; eff.placeholder = 'e.g. 4h or M';
  cell('Effort', eff);
  const due = elem('input', 'tt-m-input'); due.type = 'date'; due.value = /^\d{4}-\d\d-\d\d$/.test(t.due || '') ? t.due : '';
  cell('Target due date', due);
  const proj = elem('input', 'tt-m-input'); proj.value = t.project || ''; proj.placeholder = 'e.g. Main office';
  const list = elem('datalist'); list.id = 'tt-m-projects';
  const names = new Set();
  for (const c of (tasksBoard && tasksBoard.columns) || []) for (const x of c.tasks) if (x.project) names.add(x.project);
  for (const x of (tasksBoard && tasksBoard.archive) || []) if (x.project) names.add(x.project);
  for (const n of [...names].sort()) { const o = elem('option'); o.value = n; list.appendChild(o); }
  proj.setAttribute('list', list.id);
  cell('Project', proj);
  body.append(grid, list);

  const stamps = elem('div', 'tt-m-stamps');
  const doneShown = elem('span', '', ttStamp(t.done));
  const created = elem('span');
  created.append(elem('span', 'tt-m-muted', 'Created: '), document.createTextNode(ttStamp(t.created)));
  const completedAt = elem('span');
  completedAt.append(elem('span', 'tt-m-muted', 'Completed: '), doneShown);
  const doneLabel = elem('label', 'tt-m-check');
  const doneBox = elem('input'); doneBox.type = 'checkbox'; doneBox.checked = !!t.checked;
  doneBox.addEventListener('change', () => {
    doneShown.textContent = doneBox.checked ? (t.checked ? ttStamp(t.done) : 'now, on save') : '-';
  });
  doneLabel.append(doneBox, document.createTextNode(' Completed'));
  stamps.append(created, completedAt, doneLabel);
  body.appendChild(stamps);

  ttField(body, 'Subtasks');
  const subsEl = elem('div', 'tt-m-subs');
  body.appendChild(subsEl);
  // Subtasks are edited in a local copy and redrawn when one is removed;
  // Enter in the add box appends one. Nothing is written until Save.
  const subs = (t.subtasks || []).map((s) => ({ text: s.text, checked: !!s.checked }));
  const drawSubs = () => {
    subsEl.textContent = '';
    subs.forEach((s, i) => {
      const row = elem('div', 'tt-m-sub');
      const box = elem('input'); box.type = 'checkbox'; box.checked = s.checked;
      box.addEventListener('change', () => { s.checked = box.checked; });
      const text = elem('input', 'tt-m-sub-text'); text.value = s.text;
      text.addEventListener('input', () => { s.text = text.value; });
      const rm = elem('button', 'tt-m-sub-x', '\u00D7'); rm.title = 'Remove this subtask';
      rm.addEventListener('click', () => { subs.splice(i, 1); drawSubs(); });
      row.append(box, text, rm);
      subsEl.appendChild(row);
    });
  };
  drawSubs();
  const add = elem('input', 'tt-m-input tt-m-add'); add.placeholder = '+ add a subtask, then press Enter';
  add.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !add.value.trim()) return;
    e.preventDefault();
    subs.push({ text: add.value.trim(), checked: false });
    add.value = '';
    drawSubs();
  });
  body.appendChild(add);

  ttField(body, 'How it was completed');
  const how = ttArea(body, t.how, 'Record how you actually got it done');
  ttField(body, 'Currently working on');
  const working = ttArea(body, t.working, "What's in progress right now");

  // The form as tasksAct's edit op takes it. The editor is dirty when this
  // differs from its snapshot at opening; text left in the add-subtask box
  // counts as a subtask, so it is saved rather than lost.
  const fields = () => ({
    title: m.title.value, obj: obj.value, ctx: ctx.value, details: details.value.split('\n'),
    pri: pri.value, eff: eff.value, due: due.value, project: proj.value,
    subtasks: subs.map((s) => ({ text: s.text, checked: s.checked })).concat(add.value.trim() ? [{ text: add.value.trim(), checked: false }] : []),
    how: how.value, working: working.value, completed: doneBox.checked,
  });
  const start = JSON.stringify(fields());
  ttModalDirty = () => JSON.stringify(fields()) !== start;

  const left = [];
  if (!t.checked && !t.isDone && !/^(done|complete(d)?)\b/i.test(t.colName || '')) {
    const markDone = elem('button', 'tt-m-btn', '\u2713 Mark done');
    markDone.title = 'Tick it, stamp the time and move it to Done (unsaved edits here are discarded)';
    markDone.addEventListener('click', () => {
      if (ttModalDirty() && !confirm('Mark done without saving your edits?')) return;
      ttCloseModal();
      tasksAct({ op: 'complete', line: t.line });
    });
    left.push(markDone);
  }
  const ui = ttFootButtons(foot, {
    left,
    onSave: async () => {
      if (!ttModalDirty()) { ttCloseModal(); return; }
      ui.save.disabled = true;
      ui.err.textContent = '';
      let r;
      try {
        r = await window.cockpit.tasksAct({ op: 'edit', line: t.line, blockHash: t.blockHash, fields: fields() });
      } catch (err) {
        r = { ok: false, error: (err && err.message) || String(err) };
      }
      if (m.seq !== ttModalSeq) return; // closed, or another popup opened, during the write
      if (r && r.ok) { ttCloseModal(); tasksRefresh(); return; }
      ui.save.disabled = false;
      ui.err.textContent = (r && r.error) || 'The task was not saved.';
    },
  });
  m.title.focus();
}

// A ticket: its title, priority and status (with the reason, when blocked)
// are the operator's to change here. The sections are the agents' running
// record and are shown as written; the Ticket Center has the rest.
async function openTicketEditor(id) {
  const m = ttOpenModal('', '');
  m.title.disabled = true;
  m.body.appendChild(elem('div', 'tt-m-muted', 'Reading...'));
  let tk = null;
  try { tk = await window.cockpit.ticketRead(id); } catch { tk = null; }
  if (m.seq !== ttModalSeq) return; // closed, or another popup opened, during the read
  m.body.textContent = '';
  if (!tk || !tk.meta) {
    m.body.appendChild(elem('div', 'tt-m-err', 'This ticket could not be read.'));
    ttFootButtons(m.foot, { onSave: ttCloseModal, saveLabel: 'Close' });
    return;
  }
  const meta = tk.meta;
  m.title.disabled = false;
  m.title.value = meta.title || '';
  m.title.placeholder = 'Ticket title';

  const projects = new Map(((state && state.ticketProjects) || []).map((p) => [p.id, p.title || p.id]));
  const facts = [meta.id, projects.get(meta.project) || (meta.project ? `no project ${meta.project}` : 'unrouted')];
  if (meta.created) facts.push('opened ' + ttStamp(meta.created));
  if (meta.updated) facts.push('updated ' + ttStamp(meta.updated));
  if (meta.source) facts.push('from ' + meta.source);
  if (meta.portalTicketRef) facts.push('ref ' + meta.portalTicketRef);
  if (meta.claimedBy) facts.push(dashClaimAge(meta.claimedAt, Date.now()));
  m.body.appendChild(elem('div', 'tt-m-facts', facts.join('  \u00B7  ')));

  const grid = elem('div', 'tt-m-grid three');
  const cell = (label, input) => { const c = elem('div'); c.append(elem('div', 'tt-m-label', label), input); grid.appendChild(c); return c; };
  const prio = elem('select', 'tt-m-input');
  for (const v of ['high', 'normal', 'low']) { const o = elem('option', '', v); o.value = v; prio.appendChild(o); }
  prio.value = PRIO_RANK[meta.priority] !== undefined ? meta.priority : 'normal';
  cell('Priority', prio);
  const status = elem('select', 'tt-m-input');
  for (const v of TICKET_STATUSES) { const o = elem('option', '', v); o.value = v; status.appendChild(o); }
  status.value = TICKET_STATUSES.includes(meta.status) ? meta.status : 'pending';
  cell('Status', status);
  const reason = elem('input', 'tt-m-input');
  reason.value = meta.blockedReason || '';
  reason.placeholder = 'What is it waiting on?';
  const reasonCell = cell('Blocked on', reason);
  const showReason = () => { reasonCell.style.visibility = status.value === 'blocked' ? 'visible' : 'hidden'; };
  status.addEventListener('change', showReason);
  showReason();
  m.body.appendChild(grid);

  const sec = tk.sections || {};
  let any = false;
  for (const name of ['Ask', 'Findings', 'Proposal', 'Changes', 'After action', 'Log']) {
    const text = String(sec[name] || '').replace(/\r\n/g, '\n').trim();
    if (!text) continue;
    any = true;
    ttField(m.body, name, name === 'Findings' || name === 'Changes' || name === 'Log' ? 'kept by the agent as it works' : '');
    m.body.appendChild(elem('div', 'tt-m-read', text));
  }
  if (!any) m.body.appendChild(elem('div', 'tt-m-muted', 'Nothing written on this ticket yet.'));

  // Only the fields that changed are sent, and the blocked reason only while
  // the status is blocked. An empty patch means nothing to save.
  const patch = () => {
    const p = {};
    const title = m.title.value.trim();
    if (title && title !== (meta.title || '')) p.title = title;
    if (prio.value !== (meta.priority || 'normal')) p.priority = prio.value;
    if (status.value !== (meta.status || 'pending')) p.status = status.value;
    if (status.value === 'blocked' && reason.value.trim() !== (meta.blockedReason || '')) p.blockedReason = reason.value.trim();
    return p;
  };
  ttModalDirty = () => Object.keys(patch()).length > 0;

  const open = elem('button', 'tt-m-btn', 'Open in Tickets');
  open.title = 'Open the full ticket in the Ticket Center';
  open.addEventListener('click', () => {
    if (ttModalDirty() && !confirm('Leave without saving your changes?')) return;
    ttCloseModal();
    tkOpenOnArrive = meta.id;
    window.cockpit.openTicketCenter();
  });
  const ui = ttFootButtons(m.foot, {
    left: [open],
    onSave: async () => {
      const p = patch();
      if (!Object.keys(p).length) { ttCloseModal(); return; }
      if (!m.title.value.trim()) { ui.err.textContent = 'A ticket needs a title.'; return; }
      ui.save.disabled = true;
      ui.err.textContent = '';
      let r;
      try { r = await window.cockpit.ticketUpdate(meta.id, p); } catch (err) { r = { error: (err && err.message) || String(err) }; }
      if (m.seq !== ttModalSeq) return;
      if (r && r.error) { ui.save.disabled = false; ui.err.textContent = r.error; return; }
      // The write pushes state, which redraws the rows on its own.
      ttCloseModal();
    },
  });
}

function renderTodayMeetings(cal, now, today, mk) {
  const panel = mk('div', 'tt-panel');
  const title = mk('div', 'tt-panel-title');
  title.appendChild(mk('span', '', "Today's meetings"));
  if (cal && cal.generatedAt) {
    const asOf = mk('span', 'tt-count', 'as of ' + cal.generatedAt.slice(11, 16));
    asOf.title = 'When the refresh last wrote calendar.json';
    title.appendChild(asOf);
  }
  panel.appendChild(title);
  if (!cal) {
    panel.appendChild(mk('div', 'tt-empty', 'No calendar.json beside your TASKS.md. Your refresh job writes it there.'));
    return panel;
  }
  if (!tasksShown) {
    panel.appendChild(mk('div', 'tt-empty', 'Hidden - press Show.'));
    return panel;
  }
  // Today's meetings. An all-day event counts when today is in [start, end),
  // the end day excluded; a timed one when it starts today, local time.
  // Optional (minor) ones are counted, not listed. All-day first, then by start.
  const items = [];
  for (const ev of cal.events) {
    if (ev.allDay) {
      const s = ev.start.slice(0, 10);
      const e = ev.end.slice(0, 10);
      if (s <= today && today < e) items.push({ ev, all: true });
      continue;
    }
    // The refresh writes times in UTC without the Z, as the board reads them.
    const s = ttUtc(ev.start);
    const e = ttUtc(ev.end);
    if (!Number.isNaN(s.getTime()) && ttIso(s) === today) items.push({ ev, s, e });
  }
  const main = items.filter((x) => x.all || !x.ev.minor);
  const hidden = items.length - main.length;
  main.sort((a, c) => (a.all ? -1 : a.s) - (c.all ? -1 : c.s));
  for (const x of main) {
    const cls = x.all ? '' : x.e < now ? ' past' : x.s <= now && now < x.e ? ' now' : '';
    const item = mk('div', 'tt-agenda' + cls);
    item.appendChild(mk('div', 'tt-agenda-time', x.all ? 'All day' : ttTime(x.s)));
    const what = mk('div');
    what.appendChild(mk('div', 'tt-agenda-subject', x.ev.subject));
    const sub = [x.ev.organizer, x.ev.attendeeCount ? x.ev.attendeeCount + ' people' : '', x.ev.isTeams ? 'Teams' : ''].filter(Boolean).join(' \u00B7 ');
    if (sub) what.appendChild(mk('div', 'tt-agenda-sub', sub));
    item.appendChild(what);
    panel.appendChild(item);
  }
  if (!main.length) panel.appendChild(mk('div', 'tt-empty', 'No meetings today.'));
  if (hidden) panel.appendChild(mk('div', 'tt-empty', `${hidden} optional meeting${hidden === 1 ? '' : 's'} hidden.`));
  return panel;
}

if (!POPOUT) {
  window.cockpit.onTasksChanged(() => tasksRefresh());
}

function renderDashboard() {
  // The assistant popout loads this same file and runs the same render. It has
  // no Dashboard on screen, and without this it made calendar reads of its own.
  if (POPOUT) return;
  // Read when the Dashboard is first opened and on every return to it, in case
  // a change was missed while away (a folder watch can drop on a sync client).
  if (!tasksLoaded || !calInDashboard) { tasksLoaded = true; tasksRefresh(); }
  // Ahead of the calendar, and independent of it: the tickets are a separate
  // source and must still show when no mailbox calendar is switched on.
  renderDashboardSide();
  const entering = !calInDashboard;
  calInDashboard = true;
  renderCalendarPane();
  if (entering) {
    // A scroll position does not survive its page being hidden.
    const sc = document.querySelector('#dash-calendar .calg-scroll');
    if (sc) sc.scrollTop = calScrollTop;
    calWake();
  }
}

// Called at the top of every stage render. Leaving the Dashboard closes the
// calendar editor, so a save still in flight reports into calLastWriteError,
// which is on the page when the operator comes back.
function calTrackMode() {
  if (POPOUT || !state || state.dashboardMode) return;
  calInDashboard = false;
  calEditorGuard();
}

// ---- calendar editor ----
// A dialog outside #stage, like the profile editor, because the Dashboard is
// redrawn by state pushes and a dialog inside it would be torn down mid-edit.
//
// calEditor = { mode: 'create' | 'edit' | 'view', acct, mailboxId, eventId,
//   changeKey, draftId, row, fresh, base, fields, revealed, loading, loadedAt,
//   saving, confirmDelete, stale, gone, duplicate, unchecked, readonly, advice,
//   retry, closedBy, error, notice, req, problem }
//
// row is the grid's copy of the event and can be a minute old; fresh is what
// main's own read of it returned, when it returned one. readonly is why a card
// is view only, advice what to do about it, and retry whether trying again
// could help. closedBy says why the dialog closed under a save still in flight.

function calNewEditor(mode, extra) {
  return {
    mode,
    acct: workspaceAcct(),
    mailboxId: '', eventId: null, changeKey: null, draftId: null, row: null, fresh: null, base: null,
    fields: { mailboxId: '', subject: '', date: '', start: 0, end: 0, showAs: 'busy', reminder: null },
    revealed: false, loading: false, loadedAt: 0, saving: false, confirmDelete: false,
    stale: false, gone: false, duplicate: false, unchecked: false, readonly: '', advice: '', retry: false, closedBy: '',
    error: '', notice: '', noticeSticky: false, req: null, problem: '',
    ...extra,
  };
}

function openCalEditor(opts) {
  if (POPOUT || !state || !state.dashboardMode || calEditor || !opts) return;
  const enabled = state.calendarMailboxes || [];

  if (opts.mode === 'create') {
    const editable = enabled.filter((m) => m.canEdit);
    if (!editable.length) {
      calNeedEditsNote = true;
      renderCalendarPane();
      return;
    }
    const ed = calNewEditor('create', {
      // Preselected only when there is exactly one to choose. With two, a
      // default would be a guess about which tenant's calendar to write to.
      fields: {
        mailboxId: editable.length === 1 ? editable[0].id : '',
        subject: 'Busy',
        date: opts.date,
        start: opts.minutes,
        end: Math.min(opts.minutes + 30, CAL_DAY_MIN),
        showAs: 'busy',
        reminder: null,
      },
    });
    calEditor = ed;
    calShowEditor();
    const subject = $('ce-subject');
    subject.focus();
    subject.select();
    // Main mints the transaction id, once per dialog, so a retried or doubled
    // Save carries the same one.
    window.cockpit.calendarDraftId().then((id) => {
      if (calEditor !== ed) return;
      if (typeof id === 'string' && id) ed.draftId = id;
      else ed.error = 'Could not get a new appointment ready. Close this and try again.';
      renderCalEditor();
    }).catch(() => {
      if (calEditor !== ed) return;
      ed.error = 'Could not get a new appointment ready. Close this and try again.';
      renderCalEditor();
    });
    return;
  }

  const row = opts.row;
  if (!row || row.private) return;
  const mbx = enabled.find((m) => m.id === row.mailboxId);
  const ed = calNewEditor('view', { mailboxId: row.mailboxId || '', eventId: row.id || null, row });
  calEditor = ed;
  if (!mbx || !mbx.canEdit || row.editable !== true || !row.id) {
    ed.readonly = !mbx
      ? 'This mailbox is not feeding the Dashboard any more.'
      : row.editable !== true
        ? row.lockReason || 'This is not one of your own single appointments.'
        : !row.id
          ? 'Microsoft Dev Console cannot identify this appointment.'
          : calEditsBlocked(mbx);
    // A mailbox that cannot take edits here has its own fix, already in the
    // reason. Everything else really does have to be changed in Outlook.
    ed.advice = mbx && !mbx.canEdit && row.editable === true && row.id ? '' : 'Change it in Outlook.';
    calShowEditor();
    $('cal-editor').focus();
    return;
  }
  ed.mode = 'edit';
  calShowEditor();
  $('cal-editor').focus();
  calLoadEvent(ed);
}

// A fresh read of the event through main, which checks the gates again and
// answers with either the fields and change key, or the reason it will not
// touch this one. Also what Reload runs.
async function calLoadEvent(ed) {
  ed.mode = 'edit';
  ed.loading = true;
  ed.stale = false;
  ed.gone = false;
  ed.duplicate = false;
  ed.confirmDelete = false;
  ed.unchecked = false;
  ed.fresh = null;
  ed.readonly = '';
  ed.advice = '';
  ed.retry = false;
  ed.error = '';
  ed.notice = '';
  ed.noticeSticky = false;
  renderCalEditor();
  let r;
  try {
    r = await window.cockpit.calendarEventGet(ed.mailboxId, ed.eventId);
  } catch (e) {
    r = { ok: false, error: (e && e.message) || '' };
  }
  if (calEditor !== ed) return;
  ed.loading = false;
  if (r && r.event && typeof r.event === 'object') ed.fresh = r.event;
  if (!r || !r.ok) {
    ed.mode = 'view';
    if (r && r.notFound) {
      // Nothing is left to change, in Outlook or here.
      ed.readonly = 'This appointment is no longer in Outlook. It was deleted, or moved to another folder.';
    } else {
      ed.readonly = 'Outlook could not be asked about this appointment' + (r && r.error ? ': ' + r.error : '.');
      // Possibly worth asking again. Whether Retry is offered is decided when
      // the card is drawn, from the mailbox as it stands then (see calCanRetry).
      ed.retry = true;
    }
  } else if (r.refusal) {
    ed.mode = 'view';
    ed.readonly = typeof r.refusal === 'string' ? r.refusal : 'Outlook says this appointment cannot be changed here';
    ed.advice = 'Change it in Outlook.';
  } else if (!calApplyBase(ed, r.event)) {
    ed.mode = 'view';
    ed.advice = 'Change it in Outlook.';
  } else {
    ed.loadedAt = Date.now();
  }
  renderCalEditor();
  if (ed.mode === 'edit' && !$('ce-fld-subject').hidden) $('ce-subject').focus();
}

function calShowEditor() {
  $('cal-editor-backdrop').hidden = false;
  setModal('calEditor', true);
  renderCalEditor();
}

function closeCalEditor() {
  if (!calEditor) return;
  calEditor = null;
  $('cal-editor-backdrop').hidden = true;
  setModal('calEditor', false);
}

// Leaving the page, switching the Claude account, or this mailbox no longer
// feeding the page all close the editor. A dialog left open across an account
// switch would keep showing a regulated mailbox's appointment to the wrong
// account. Losing Calendar edits alone does not close it: Save goes off and says
// why.
//
// Which of those happened is kept on the editor, because a save still in flight
// reports after the dialog has gone, and it has to say why it went. The account
// is checked first: a hold is drawn only under the account it was written for,
// so that is the reason that decides what the operator can still see.
function calEditorGuard() {
  const ed = calEditor;
  if (!ed) return;
  const acct = workspaceAcct();
  const feeding = ((state && state.calendarMailboxes) || []).some((m) => m.id === ed.mailboxId);
  const why = !state ? 'left'
    : acct !== ed.acct ? 'account'
    : !state.dashboardMode ? 'left'
    : ed.mode !== 'create' && !feeding ? 'mailbox' : '';
  if (!why) return;
  ed.closedBy = why;
  closeCalEditor();
}

// While the dialog is open every poll is compared with it. A different change
// key, or no row at all where one should be, means Outlook moved on since the
// fresh read, and Save stays off until Reload. Only a read that started after
// the dialog's own read counts, or an older poll would flag it at once.
//
// A row is missing from a read for two other reasons, and neither means
// Outlook changed anything: that mailbox's read failed, and its events are not
// in the result at all, or the event was written from this page moments ago
// and Outlook's calendar view has not caught up. Marking the dialog stale then
// made Reload throw away the operator's edits for nothing. A failed read leaves
// the dialog as it is, with a quiet note instead.
function calCheckEditorStale() {
  const ed = calEditor;
  if (!ed || ed.mode !== 'edit' || ed.loading || ed.saving || ed.stale || ed.gone || !ed.base) return;
  ed.unchecked = calAttemptAt > ed.loadedAt && (!!calError || !calMailboxReadOk(calData, ed.mailboxId));
  if (!calData || ed.unchecked) return;
  if (!(calDataReadAt > ed.loadedAt) || !calLoadedCovers(ed.base.start, ed.base.end)) return;
  if (calRecentWrites.has(ed.mailboxId + ':' + ed.eventId)) return;
  const row = (calData.events || []).find((x) => x && x.mailboxId === ed.mailboxId && x.id === ed.eventId);
  if (row && row.changeKey === ed.changeKey) return;
  ed.stale = true;
  ed.confirmDelete = false;
}

function calSetOptions(sel, options, value) {
  const sig = JSON.stringify(options);
  if (sel.dataset.sig !== sig) {
    sel.textContent = '';
    for (const [v, label] of options) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = label;
      sel.appendChild(o);
    }
    sel.dataset.sig = sig;
  }
  const want = value == null ? '' : String(value);
  if (sel.value !== want) sel.value = want;
}

function calRenderReadonly(box, ed, mbx) {
  box.textContent = '';
  const line = (text, cls) => {
    const d = document.createElement('div');
    if (cls) d.className = cls;
    d.textContent = text;
    box.appendChild(d);
  };
  if (ed.loading) { line('Loading...'); return; }
  const row = ed.row;
  // What main's fresh read returned is what Outlook holds now, so its times
  // win over the grid row's, which can be a minute old.
  const fresh = ed.fresh;
  const start = fresh && fresh.start ? fresh.start : row && row.start;
  const end = fresh && fresh.end ? fresh.end : row && row.end;
  const allDay = fresh && fresh.start ? fresh.isAllDay === true : !!(row && row.allDay);
  if (start) line('When: ' + (allDay ? calFmtDay(new Date(start)) + ', all day' : calFmtRange(start, end)));
  line('Calendar: ' + (mbx ? calMailboxLabel(mbx) : 'a mailbox that is not feeding the Dashboard'));
  const shown = calShowSubjects || ed.revealed;
  if (!calEditorPrivate(ed) && shown && (fresh || row)) {
    const subject = fresh && typeof fresh.subject === 'string' ? fresh.subject : row && row.subject;
    line('Subject: ' + (subject || '(no subject)'));
  }
  line('View only: ' + calMeetingSafe(ed.readonly, shown), 'ce-reason');
  const advice = ed.retry ? (calCanRetry(ed, mbx) ? 'Try again, or change it in Outlook.' : '') : ed.advice;
  if (advice) line(advice);
}

// Retry is offered after an open failure only while the page itself sees
// nothing stopping an edit, so what failed was most likely the network, a token
// or Outlook, and asking again can work. When the mailbox cannot take edits,
// main's refusal names its own fix, and asking again would only repeat it.
// Judged when drawn, because the state push that explains a refusal can arrive
// just after it.
function calCanRetry(ed, mbx) {
  return !!(ed.retry && mbx && mbx.canEdit);
}

// Private on the grid, or made private in Outlook since the grid was read. The
// grid row of the second kind still carries the old subject, and neither kind
// may show one, or offer to.
function calEditorPrivate(ed) {
  return !!((ed.row && ed.row.private) || (ed.fresh && ed.fresh.private));
}

function calDeleteQuestion(ed, mbx) {
  const b = ed.base;
  const what = (calShowSubjects || ed.revealed) && b.subjectKnown ? `"${b.subject}"` : 'this Busy block';
  const where = mbx ? `${mbx.org} (${mbx.email})` : 'this calendar';
  return `Delete ${what}, ${calFmtRange(b.start, b.end)}, from ${where}? Nobody is notified.`;
}

function renderCalEditor() {
  const ed = calEditor;
  if (!ed) return;
  const enabled = (state && state.calendarMailboxes) || [];
  const mbx = enabled.find((m) => m.id === (ed.mode === 'create' ? ed.fields.mailboxId : ed.mailboxId)) || null;
  const card = ed.mode === 'view' || ed.loading;
  const save = $('ce-save');
  const del = $('ce-delete');
  const cancel = $('ce-cancel');
  const reveal = $('ce-reveal');

  $('ce-eyebrow').textContent = 'Your Outlook calendar';
  $('ce-title').textContent = ed.loading ? 'Loading...'
    : ed.mode === 'create' ? 'New appointment'
    : ed.mode === 'view' ? 'View only'
    : ed.confirmDelete ? 'Delete appointment' : 'Change appointment';

  const ro = $('ce-readonly');
  ro.hidden = !card;
  for (const id of ['ce-fld-mailbox', 'ce-when', 'ce-opts', 'ce-plan']) $(id).hidden = card;
  if (card) {
    calRenderReadonly(ro, ed, mbx);
    $('ce-fld-subject').hidden = true;
    reveal.hidden = ed.loading || !ed.row || calEditorPrivate(ed) || calShowSubjects || ed.revealed;
    $('ce-overlap').hidden = true;
    $('ce-error').hidden = true;
    $('ce-hint').hidden = true;
    // A card offers one action at most: asking Outlook again, after a failure
    // that asking again could fix.
    save.hidden = ed.loading || !calCanRetry(ed, mbx);
    save.textContent = 'Retry';
    save.classList.toggle('danger', false);
    save.disabled = false;
    del.hidden = true;
    cancel.textContent = 'Close';
    cancel.disabled = false;
    return;
  }

  const f = ed.fields;
  const b = ed.base || {};
  const frozen = ed.saving || ed.confirmDelete;

  const sel = $('ce-mailbox');
  if (ed.mode === 'create') {
    calSetOptions(sel, [['', 'Choose a calendar']].concat(enabled.filter((m) => m.canEdit).map((m) => [m.id, calMailboxLabel(m)])), f.mailboxId);
    sel.disabled = frozen;
  } else {
    calSetOptions(sel, [[ed.mailboxId, mbx ? calMailboxLabel(mbx) : 'This mailbox']], ed.mailboxId);
    sel.disabled = true;
  }

  // A hidden subject is a button, never an empty box: an empty box saved would
  // blank the appointment in Outlook. Revealing shows this one subject only and
  // leaves Show subjects as it was.
  const subjectOn = ed.mode === 'create' || ((calShowSubjects || ed.revealed) && b.subjectKnown);
  $('ce-fld-subject').hidden = !subjectOn;
  reveal.hidden = ed.mode !== 'edit' || subjectOn || !b.subjectKnown || ed.confirmDelete;
  const subject = $('ce-subject');
  if (subject.value !== (f.subject || '')) subject.value = f.subject || '';
  subject.disabled = frozen;

  const timesOff = frozen || !!b.timesLocked;
  const date = $('ce-date');
  if (date.value !== (f.date || '')) date.value = f.date || '';
  date.disabled = timesOff;
  calSetOptions($('ce-start'), calTimeOptions(0, CAL_DAY_MIN - 15, [f.start, b.startMin]), f.start);
  calSetOptions($('ce-end'), calTimeOptions(15, CAL_DAY_MIN, [f.end, b.endMin]), f.end);
  $('ce-start').disabled = timesOff;
  $('ce-end').disabled = timesOff;

  const showAs = CAL_SHOW_AS.slice();
  for (const v of [b.showAs, f.showAs]) {
    if (typeof v === 'string' && !showAs.some(([k]) => k === v)) showAs.push([v, calShowAsLabel(v)]);
  }
  calSetOptions($('ce-showas'), showAs, f.showAs);
  $('ce-showas').disabled = frozen;
  // A change cannot set a reminder, so the list is not offered for one.
  $('ce-fld-reminder').hidden = ed.mode !== 'create';
  calSetOptions($('ce-reminder'), CAL_REMINDERS.map((v) => [v == null ? '' : String(v), v == null ? 'None' : v + ' minutes before']), f.reminder);
  $('ce-reminder').disabled = frozen;

  // The request, built once per render and drawn from below. While a save is
  // out the one in flight stays on screen, untouched.
  if (!ed.saving) {
    const built = calBuildRequest(ed, enabled, calShowSubjects, Date.now());
    ed.req = built.req;
    ed.problem = built.problem;
  }
  const req = ed.req;
  const planBody = $('ce-plan-body');
  planBody.textContent = '';
  const plan = calPlanLines(req, mbx ? { org: mbx.org, email: mbx.email, cloud: mbx.cloud, cloudName: cloudLabel(mbx.cloud) } : null, ed.base);
  for (const text of plan) {
    const d = document.createElement('div');
    d.textContent = text;
    planBody.appendChild(d);
  }

  let overlap = '';
  if (req.op !== 'delete') {
    const s = req.start || b.start;
    const e = req.end || b.end;
    if (s && e) {
      overlap = calOverlapText(calOverlaps(calViewEvents, s, e, ed.eventId ? { mailboxId: ed.mailboxId, id: ed.eventId } : null));
      if (!calData) overlap = 'Overlaps not checked yet: the calendar is still loading.';
      else if (!calLoadedCovers(s, e)) overlap = (overlap ? overlap + '. ' : '') + 'Overlaps are checked only against the days loaded on the grid, and this time is outside them.';
    }
  }
  $('ce-overlap').textContent = overlap;
  $('ce-overlap').hidden = !overlap;

  const err = $('ce-error');
  let message = calMeetingSafe(ed.error || ed.notice, calShowSubjects || ed.revealed);
  if (!message && ed.stale) message = 'Changed in Outlook since you opened this. Reload to see what Outlook has now, then make your change again.';
  const asking = !message && ed.confirmDelete && !!ed.base;
  if (asking) message = calDeleteQuestion(ed, mbx);
  err.textContent = message || '';
  err.hidden = !message;
  err.classList.toggle('confirm', asking);

  const hint = [
    ed.unchecked && !ed.stale && !ed.saving ? 'Outlook could not be checked for changes just now. Microsoft Dev Console checks again before it changes anything.' : '',
    b.timesLocked && !ed.confirmDelete ? 'Its time cannot be sent back exactly from here, so change the time in Outlook.' : '',
    ed.saving || ed.stale || ed.gone ? '' : ed.problem,
  ].filter(Boolean).join(' ');
  $('ce-hint').textContent = hint;
  $('ce-hint').hidden = !hint;

  // Gone from Outlook leaves nothing to save or delete, only Close.
  save.hidden = !!ed.gone;
  save.textContent = ed.saving ? (req.op === 'delete' ? 'Deleting...' : 'Saving...')
    : ed.stale ? 'Reload'
    : ed.confirmDelete ? 'Delete from Outlook'
    : ed.duplicate ? 'Create another' : 'Save';
  save.classList.toggle('danger', !!ed.confirmDelete && !ed.stale);
  save.disabled = ed.saving || ed.gone || (!ed.stale && !!ed.problem);
  del.hidden = ed.mode !== 'edit' || ed.confirmDelete;
  del.disabled = ed.saving || ed.stale || ed.gone || !(mbx && mbx.canEdit);
  cancel.textContent = ed.confirmDelete ? 'Keep it' : ed.gone ? 'Close' : 'Cancel';
  cancel.disabled = ed.saving;
}

function calEditField(name, value) {
  const ed = calEditor;
  if (!ed || ed.mode === 'view' || ed.loading || ed.saving || ed.confirmDelete) return;
  ed.fields[name] = value;
  // The request just changed, so an answer about the previous one no longer
  // applies to it. The one exception is an unconfirmed save: whether Outlook has
  // that appointment is still unknown, so the warning stays until the next Save.
  ed.duplicate = false;
  ed.error = '';
  if (!ed.noticeSticky) ed.notice = '';
  renderCalEditor();
}

async function saveCalEditor() {
  const ed = calEditor;
  if (!ed || ed.loading || ed.saving) return;
  // On a view-only card this button can only be Retry, which asks Outlook again.
  if (ed.mode === 'view') {
    const mbx = ((state && state.calendarMailboxes) || []).find((m) => m.id === ed.mailboxId);
    if (calCanRetry(ed, mbx)) calLoadEvent(ed);
    return;
  }
  if (ed.gone) return;
  if (ed.stale) { calLoadEvent(ed); return; }
  renderCalEditor();
  // Exactly the object the plan above was drawn from.
  const req = ed.req;
  if (!req || ed.problem) return;
  ed.saving = true;
  ed.error = '';
  ed.notice = '';
  ed.noticeSticky = false;
  renderCalEditor();
  let r;
  try {
    r = await window.cockpit.calendarWrite(req);
  } catch (e) {
    // The request left and no answer came back, which is not the same as a
    // refusal: Outlook may have it. Worded the way main words its own.
    r = { ok: false, unknownOutcome: true, error: calUnconfirmed((e && e.message) || 'no answer from Microsoft Dev Console') };
  }
  ed.saving = false;
  calAfterWrite(ed, req, r && typeof r === 'object' ? r : { ok: false, unknownOutcome: true, error: calUnconfirmed('no answer from Microsoft Dev Console') });
}

const calUnconfirmed = (detail) => `Could not confirm whether Outlook saved this (${detail}). Check the calendar before saving again.`;

// The same unknown outcome for a delete. Main words a delete as "deleted this",
// but this page's own no-answer text (calUnconfirmed) is worded as a save, so
// both forms are read. Only the detail, the part in brackets, is kept.
function calUnconfirmedDelete(text) {
  const m = /^Could not confirm whether Outlook (?:saved|deleted) this \((.+)\)\. Check the calendar before (?:saving|deleting it) again\.$/.exec(String(text || ''));
  return `Could not confirm whether Outlook deleted this appointment${m ? ' (' + m[1] + ')' : ''}. Check the calendar before deleting it again.`;
}

// Main's refusals are written for the operator, so they are shown as they come.
// The page's own wording is only the fallback for an answer that carries none,
// and for a delete, which is never described as a save.
function calAfterWrite(ed, req, r) {
  const now = Date.now();
  const open = calEditor === ed;
  const deleting = req.op === 'delete';
  // For a save that finished after its dialog closed, said the way it happened.
  const what = req.op === 'create' ? 'An appointment you were adding' : deleting ? 'An appointment you were deleting' : 'A change you were saving';
  const when = ed.closedBy === 'account' ? 'when the Claude account changed'
    : ed.closedBy === 'mailbox' ? 'when its calendar stopped feeding the Dashboard'
    : 'when you left the Dashboard';
  if (r.ok) {
    calLastWriteError = '';
    // A hold is drawn only under the account it was written for, and only for
    // a mailbox still feeding the page. If the dialog closed because either one
    // changed, the grid will never show that this went through, and a save that
    // succeeded used to vanish without a word, so a line on the page says so.
    let done = '';
    if (!open) {
      const acct = workspaceAcct();
      const feeding = ((state && state.calendarMailboxes) || []).some((m) => m.id === req.mailboxId);
      if (acct !== ed.acct || !feeding) {
        done = `${what} ${when} ${deleting ? 'was deleted from Outlook' : req.op === 'create' ? 'was added to Outlook' : 'was saved in Outlook'}.`;
      }
    }
    // Main compares what Outlook stored with what was sent and says so when they
    // differ. That belongs on the page, not in a dialog that is closing.
    calWriteWarning = [done, r.warning ? String(r.warning) : ''].filter(Boolean).join(' ');
    if (req.op === 'delete') {
      calRecentWrites.set(req.mailboxId + ':' + req.eventId, {
        mailboxId: req.mailboxId, id: req.eventId, deleted: true, created: false, writtenAt: now, until: now + CAL_HOLD_MS, acct: ed.acct,
      });
    } else {
      const got = Array.isArray(r.event) ? r.event[0] : r.event;
      if (got && typeof got === 'object' && got.id && got.start && got.end) {
        const mbx = ((state && state.calendarMailboxes) || []).find((m) => m.id === req.mailboxId);
        const event = { ...got, mailboxId: got.mailboxId || req.mailboxId, source: got.source || (mbx && mbx.org) || '', cloud: got.cloud || (mbx && mbx.cloud) || '' };
        calRecentWrites.set(event.mailboxId + ':' + event.id, {
          mailboxId: event.mailboxId, id: event.id, event, deleted: false, created: req.op === 'create', writtenAt: now, until: now + CAL_HOLD_MS, acct: ed.acct,
        });
      }
    }
    if (open) closeCalEditor();
  } else if (open) {
    // A delete that did not go through is still a delete: the dialog stays on
    // "Delete from Outlook" rather than dropping back to a disabled Save.
    if (!deleting) ed.confirmDelete = false;
    if (r.refusal) {
      // Main's fresh read of the event now refuses it: it has attendees, say,
      // or became part of a series. Left editable, the plan still said nobody
      // is emailed beside an error saying the change would email them.
      ed.mode = 'view';
      ed.confirmDelete = false;
      ed.readonly = typeof r.refusal === 'string' ? r.refusal : String(r.error || 'Outlook says this appointment cannot be changed here');
      // A reason from the flag alone arrives inside main's own sentence, which
      // already says to change it in Outlook.
      ed.advice = typeof r.refusal === 'string' ? 'Change it in Outlook.' : '';
      ed.retry = false;
      ed.notice = '';
      ed.noticeSticky = false;
    } else if (r.conflict) {
      // Outlook's current values replace the operator's edits rather than sit
      // under them: kept, they would quietly send back whatever Outlook just
      // changed, reverting it.
      if (r.current && calApplyBase(ed, r.current)) {
        ed.fresh = r.current;
        ed.loadedAt = now;
        ed.notice = deleting
          ? 'Changed in Outlook since you opened this, so nothing was deleted. The details now show what Outlook has. Delete it again if you still want it gone.'
          : 'Changed in Outlook since you opened this. The fields now show what Outlook has, so make your change again and save.';
      } else {
        ed.confirmDelete = false;
        ed.stale = true;
      }
    } else if (r.notFound) {
      ed.confirmDelete = false;
      ed.gone = true;
      ed.notice = r.error || 'This appointment is no longer in Outlook. It was deleted, or moved to another folder.';
    } else if (r.duplicate) {
      ed.duplicate = true;
      ed.notice = r.error || 'An appointment with this subject and time is already in this calendar. Check the grid first, and create another only if you want two.';
    } else if (r.unknownOutcome) {
      ed.notice = deleting ? calUnconfirmedDelete(r.error) : r.error || calUnconfirmed('no answer from Outlook');
      ed.noticeSticky = true;
      // "Create another" said to skip main's check for an identical event. Once
      // it is unknown whether that save landed, the check is exactly what the
      // next Save needs, so the next one runs it.
      ed.duplicate = false;
    } else {
      ed.error = String(r.error || 'Outlook did not accept this.');
    }
    renderCalEditor();
  } else {
    // Main words a conflict as advice to save again, which is wrong for a delete.
    const reason = deleting && r.conflict
      ? 'it was changed in Outlook first, so nothing was deleted.'
      : r.error || 'Outlook did not accept it.';
    calLastWriteError = r.unknownOutcome
      ? `${what} ${when} could not be confirmed. Check the calendar in Outlook before trying again.`
      : `${what} ${when} did not go through: ${reason}`;
  }
  refreshCalendar();
  renderCalendarPane();
}

// The first press only asks. The second, on the Save button relabelled "Delete
// from Outlook", sends the delete request the plan is showing.
function deleteCalEditor() {
  const ed = calEditor;
  if (!ed || ed.mode !== 'edit' || ed.loading || ed.saving || ed.stale || ed.gone) return;
  ed.confirmDelete = true;
  ed.error = '';
  ed.notice = '';
  ed.noticeSticky = false;
  renderCalEditor();
}

$('ce-mailbox').addEventListener('change', (e) => calEditField('mailboxId', e.target.value));
$('ce-subject').addEventListener('input', (e) => calEditField('subject', e.target.value));
$('ce-date').addEventListener('input', (e) => calEditField('date', e.target.value));
$('ce-start').addEventListener('change', (e) => {
  const ed = calEditor;
  if (!ed || ed.mode === 'view' || ed.loading || ed.saving || ed.confirmDelete) return;
  // Moving the start moves the end with it, keeping the length, the way Outlook
  // does. The new end is shown in the list and in the plan like any other value.
  const start = Number(e.target.value);
  const length = ed.fields.end - ed.fields.start;
  if (length > 0 && start + length <= CAL_DAY_MIN) ed.fields.end = start + length;
  calEditField('start', start);
});
$('ce-end').addEventListener('change', (e) => calEditField('end', Number(e.target.value)));
$('ce-showas').addEventListener('change', (e) => calEditField('showAs', e.target.value));
$('ce-reminder').addEventListener('change', (e) => calEditField('reminder', e.target.value === '' ? null : Number(e.target.value)));
$('ce-reveal').addEventListener('click', () => {
  if (!calEditor) return;
  calEditor.revealed = true;
  renderCalEditor();
  if (!$('ce-fld-subject').hidden) $('ce-subject').focus();
});
$('ce-delete').addEventListener('click', deleteCalEditor);
$('ce-save').addEventListener('click', saveCalEditor);
$('ce-cancel').addEventListener('click', () => {
  const ed = calEditor;
  if (!ed || ed.saving) return;
  if (ed.confirmDelete) {
    ed.confirmDelete = false;
    renderCalEditor();
    return;
  }
  closeCalEditor();
});
// Enter never saves: a stray Enter in a field must not write to someone's
// calendar. Cancel and Show subject still answer to it.
$('cal-editor-backdrop').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !(e.target && (e.target.id === 'ce-cancel' || e.target.id === 'ce-reveal'))) e.preventDefault();
});
// Escape closes unless a save is out. On the document, because a click on the
// dialog's plain text leaves focus on the body, outside the backdrop. Registered
// ahead of the document's general Escape handler, which it stops, so one press
// does not also fold away the Files panel behind the dialog. Stopped during a
// save too: returning early there let that same press through to the handler
// behind, which closed the Files panel while the dialog stayed open.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !calEditor) return;
  e.stopImmediatePropagation();
  if (!calEditor.saving) closeCalEditor();
});

// Every control in the dialog that Tab can land on, in document order. The
// dialog hides whole groups (the fields on a view-only card, say), so a control
// counts only when neither it nor anything around it is hidden.
function calEditorTabStops() {
  const box = $('cal-editor');
  const out = [];
  const walk = (el) => {
    for (const c of el.children) {
      if (c.hidden) continue;
      if ((c.tagName === 'BUTTON' || c.tagName === 'INPUT' || c.tagName === 'SELECT' || c.tagName === 'TEXTAREA') && !c.disabled) out.push(c);
      walk(c);
    }
  };
  walk(box);
  return out;
}

// Tab and Shift+Tab stay inside the dialog. aria-modal alone does not stop
// the keyboard, and Tab walked on to the buttons and fields behind the
// backdrop, where Enter or Space would act on a page the dialog is covering.
// Also on the document, for the same reason as Escape.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Tab' || !calEditor) return;
  const stops = calEditorTabStops();
  if (!stops.length) {
    e.preventDefault();
    $('cal-editor').focus();
    return;
  }
  wrapTab(e, stops);
});

$('mail-toggle').addEventListener('click', () => {
  // Toggle: leave Mailboxes back to the current cloud, or enter it.
  if (state && state.emailMode) window.cockpit.selectCloud(state.activeCloud);
  else window.cockpit.openMailboxes();
});
$('playbook-toggle').addEventListener('click', () => {
  // Toggle: leave the Playbook Center back to the current cloud, or enter it.
  if (state && state.playbookMode) window.cockpit.selectCloud(state.activeCloud);
  else window.cockpit.openPlaybookCenter();
});
$('ticket-toggle').addEventListener('click', () => {
  // Toggle: leave the Ticket Center back to the current cloud, or enter it.
  if (state && state.ticketMode) window.cockpit.selectCloud(state.activeCloud);
  else window.cockpit.openTicketCenter();
});
$('dashboard-toggle').addEventListener('click', () => {
  // Toggle: leave the Dashboard back to the current cloud, or enter it.
  if (state && state.dashboardMode) window.cockpit.selectCloud(state.activeCloud);
  else window.cockpit.openDashboard();
});
$('mbx-connect-btn').addEventListener('click', async () => {
  const org = $('mbx-org').value.trim();
  const cloud = $('mbx-cloud').value;
  const regulated = $('mbx-regulated').checked;
  const status = $('mbx-status');
  const btn = $('mbx-connect-btn');
  status.textContent = 'Opening sign-in. Complete it in the Microsoft window that appears...';
  btn.disabled = true;
  try {
    const r = await window.cockpit.mailboxConnect({ org, cloud, regulated });
    if (r && r.ok) {
      status.textContent = 'Connected ' + (r.mailbox.email || r.mailbox.org) + '.';
      $('mbx-org').value = '';
      $('mbx-regulated').checked = false;
    } else {
      status.textContent = 'Could not connect: ' + ((r && r.error) || 'unknown error');
    }
  } catch (e) {
    status.textContent = 'Could not connect: ' + e.message;
  }
  btn.disabled = false;
});

// ------------------------------------------------------------------ profile popover

// How the menu arranges its rows: the order they come in and which are folded
// out of the normal list. main holds it (src/profile-menu.js) as one record for
// the whole app, never per profile, and it touches nothing but this list: a
// hidden profile keeps its sign-ins, background runs, tickets and delegation,
// and every other list in the app still shows it.
//
// ppView is the menu's working copy, taken from state as the menu opens and
// changed in place by each move, drag and eye, so a row lands where it was put
// at once instead of when main's push comes back. Every change is sent to main
// whole, and a refusal puts the copy back to what main last pushed.
let ppView = null;
let ppEditing = false; // edit mode: reorder and hide, and a row click switches nothing
let ppShowHidden = false; // "Show N hidden profiles", for this opening of the menu only
let ppDrag = null; // the id of the row being dragged, in edit mode
let ppInFlight = 0; // saves main has not answered yet
let ppDrawn = ''; // the ids of the profiles the rows were last drawn for, sorted

function ppViewFrom(s) {
  const m = s && s.profileMenu && typeof s.profileMenu === 'object' ? s.profileMenu : {};
  const order = Array.isArray(m.order) ? m.order.filter((id) => typeof id === 'string' && id) : [];
  const hidden = {};
  if (m.hidden && typeof m.hidden === 'object') {
    for (const id of Object.keys(m.hidden)) if (m.hidden[id] === true) hidden[id] = true;
  }
  return { order, hidden };
}

const ppIsHidden = (id) => !!(ppView && ppView.hidden[id] === true);

// This cloud's tenant profiles in the saved order. An id the order names that
// is not a profile here is passed over, and a profile the order does not name
// yet - one made since it was saved - goes to the end, in the order main lists
// them, which is the order they were made in.
function ppOrdered() {
  const list = state && Array.isArray(state.profiles) ? state.profiles : [];
  const at = new Map();
  (ppView ? ppView.order : []).forEach((id, i) => { if (!at.has(id)) at.set(id, i); });
  return list
    .map((p, i) => ({ p, i, k: at.has(p.id) ? at.get(p.id) : Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => a.k - b.k || a.i - b.i)
    .map((x) => x.p);
}

// The whole order with this cloud's rows in their new order, in the places this
// cloud's rows already held. The record is one list for every cloud, and the
// rows of the clouds not on screen must keep the places they were given. A row
// the whole order does not name yet (a profile made since) is given a place at
// the end first, so the move just made to it is kept rather than lost.
function ppMergeOrder(full, cloudOrder) {
  const base = [];
  const seen = new Set();
  for (const id of full.concat(cloudOrder)) if (!seen.has(id)) { seen.add(id); base.push(id); }
  const mine = new Set(cloudOrder);
  let k = 0;
  return base.map((id) => (mine.has(id) ? cloudOrder[k++] : id));
}

// Every tenant profile this install has, in every cloud, in the order they were
// made: state.ticketProfiles lists them all, and this cloud's state.profiles is
// part of it. It is what main checks an order against, and main refuses one
// that leaves any of them out or names anything else.
function ppKnownIds() {
  const out = [];
  const seen = new Set();
  for (const list of [state && state.ticketProfiles, state && state.profiles]) {
    if (!Array.isArray(list)) continue;
    for (const p of list) {
      if (p && typeof p.id === 'string' && p.id && !seen.has(p.id)) { seen.add(p.id); out.push(p.id); }
    }
  }
  return out;
}

// The status line under the rows, for a change main did not keep. Without it
// the row just snapped back, and nothing said why or that it had. main's
// refusals are fixed text (src/profile-menu.js) that never repeats what was
// sent, so one is shown as it came; a call that failed outright has no text of
// its own and is given one here.
function ppStatus(text) {
  const el = $('pp-status');
  if (el) el.textContent = text || '';
}

function ppRefusal(r) {
  const why = r && typeof r.error === 'string' && r.error ? r.error : 'Microsoft Dev Console could not save the profile menu.';
  return why + ' The list is back as it was last saved.';
}

// Sends the arrangement to main, whole. cloudOrder, when given, is this cloud's
// rows in their new order.
//
// The working copy was taken as the menu opened, and a profile can come or go
// before the next click. main refuses the whole call for one stale id, and the
// refusal would quietly undo what the operator just did, so the copy is first
// brought up to the profiles there are now: an id that names none any more is
// dropped from the order and the hidden set (as main's own read of the record
// drops it), and a profile the order does not name yet is added at the end (as
// main's read adds it), so what is sent is always the whole order.
function ppSave(cloudOrder) {
  if (!ppView) return;
  ppStatus('');
  const known = ppKnownIds();
  const has = new Set(known);
  let order = ppView.order.filter((id) => has.has(id));
  if (cloudOrder) order = ppMergeOrder(order, cloudOrder.filter((id) => has.has(id)));
  const named = new Set(order);
  for (const id of known) if (!named.has(id)) order.push(id);
  const hidden = {};
  for (const id of Object.keys(ppView.hidden)) if (has.has(id) && ppView.hidden[id] === true) hidden[id] = true;
  ppView.order = order;
  ppView.hidden = hidden;
  const sent = { order: order.slice(), hidden: { ...hidden } };
  // Refused, or failed: main's record is the truth, so the menu goes back to
  // what main last pushed rather than showing an arrangement nobody kept, and
  // says so. The keyboard stays where it was (ppRedraw).
  const back = (r) => {
    ppView = ppViewFrom(state);
    if ($('profile-pop').hidden) return;
    ppRedraw();
    ppStatus(ppRefusal(r));
  };
  let pending;
  try {
    pending = Promise.resolve(window.cockpit.setProfileMenu(sent));
  } catch {
    back(null);
    return;
  }
  ppInFlight++;
  pending
    .then((r) => { if (!r || r.ok !== true) back(r); }, () => back(null))
    .finally(() => { ppInFlight--; });
}

// Redraws the rows without dropping the keyboard. Every row is replaced, so the
// control that had the focus leaves the page, and the focus would fall to the
// body behind the menu. It goes back to the same control on the same profile's
// row when that row is still drawn, and to the pencil when it is not.
function ppRedraw() {
  const list = $('profile-list');
  const a = document.activeElement;
  if (!a || !list.contains(a)) {
    renderProfileList();
    return;
  }
  const more = a.id === 'pp-more';
  const row = more ? null : a.closest('.pp-item');
  const id = row && row.dataset ? row.dataset.id : null;
  const cls = ['pp-up', 'pp-down', 'pp-eye'].find((c) => a.classList.contains(c)) || null;
  renderProfileList();
  if (more && $('pp-more')) $('pp-more').focus();
  else if (!id || !ppFocus(id, cls)) $('pp-arrange').focus();
}

// A state push while the menu is open. A profile that went away since the rows
// were drawn (or one that arrived) redraws them at once, so no row is left on
// screen for a profile that is not there, with buttons that do nothing.
const ppIdsKey = () => (state && Array.isArray(state.profiles) ? state.profiles.map((p) => p.id).sort().join('\n') : '');
function ppFollowState() {
  if ($('profile-pop').hidden || ppIdsKey() === ppDrawn) return;
  ppRedraw();
}

// The line under a profile that is not on screen, from profileRunStatus in
// assistant-panel.js. Worded as what to do, since the operator is reading it
// while working in another tenant.
const PP_RUN_TEXT = {
  approval: 'Assistant waiting for your approval',
  working: 'Assistant working',
  done: 'Assistant finished - open to read the result',
  error: 'Assistant stopped - open to see why',
};

// Name over sign-in line, each on a line of its own (see .pp-body in the CSS).
function ppBody(p, notes) {
  const body = document.createElement('span');
  body.className = 'pp-body';
  body.appendChild(elem('span', 'pp-name', p.name));
  body.appendChild(elem('span', 'pp-meta', p.username || p.tenant || 'No sign-in saved'));
  if (notes && p.id !== state.profile.id && lowriskWaitingIds().includes(p.id)) {
    body.appendChild(elem('span', 'pp-meta pp-lr', 'Low-risk summary waiting: open this profile\'s assistant to acknowledge it'));
  }
  const run = notes ? profileRunStatus(p.id) : null;
  if (run) body.appendChild(elem('span', 'pp-meta pp-run pp-run-' + run, PP_RUN_TEXT[run]));
  return body;
}

// A row of the normal menu: a button that switches to the profile. Never
// draggable and given no drag handling, so the normal menu cannot be reordered
// by a drag that was meant as a click.
function ppRow(p) {
  const cur = p.id === state.profile.id;
  const hidden = ppIsHidden(p.id);
  const item = document.createElement('button');
  item.className = 'pp-item' + (cur ? ' active' : '') + (hidden ? ' is-hidden' : '');
  item.dataset.id = p.id; // so a redraw can give this row the focus back (ppFocus)
  item.draggable = false;
  item.appendChild(elem('span', 'pp-radio'));
  item.appendChild(ppBody(p, true));
  if (!cur && lowriskWaitingIds().includes(p.id)) item.classList.add('attn');
  if (!cur && profileRunStatus(p.id) === 'approval') item.classList.add('attn');
  if (hidden) item.appendChild(elem('span', 'pp-tag', 'Hidden'));
  item.addEventListener('click', () => {
    closeProfilePopover();
    if (!cur) window.cockpit.selectProfile(p.id);
  });
  return item;
}

function ppTool(cls, icon, label, disabled, fn) {
  const b = elem('button', 'pp-tool ' + cls);
  b.setAttribute('aria-label', label);
  b.title = label;
  b.disabled = !!disabled;
  const ico = elem('span', 'pp-ico ' + icon);
  ico.setAttribute('aria-hidden', 'true');
  b.appendChild(ico);
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    fn();
  });
  return b;
}

// Whether a drag over this row is in its lower half, so the dragged row goes
// after it rather than before.
function ppAfter(row, e) {
  const r = row.getBoundingClientRect();
  return Number(e.clientY) > r.top + r.height / 2;
}

// A row of edit mode. Not a button: a click on it switches nothing, and it holds
// buttons of its own. Drag it by the mouse, or use Move up and Move down, which
// are the keyboard's way and name the profile they move. The eye hides it from
// the normal menu or brings it back.
function ppEditRow(p, i, n) {
  const hidden = ppIsHidden(p.id);
  const row = document.createElement('div');
  row.className = 'pp-item pp-edit' + (p.id === state.profile.id ? ' active' : '') + (hidden ? ' is-hidden' : '');
  row.dataset.id = p.id;
  row.draggable = true;
  const grip = elem('span', 'pp-grip');
  grip.setAttribute('aria-hidden', 'true');
  grip.title = 'Drag to reorder';
  row.appendChild(grip);
  row.appendChild(ppBody(p, false));
  row.appendChild(ppTool('pp-up', 'pp-ico-up', 'Move ' + p.name + ' up', i === 0, () => ppMove(p.id, -1, 'pp-up')));
  row.appendChild(ppTool('pp-down', 'pp-ico-down', 'Move ' + p.name + ' down', i === n - 1, () => ppMove(p.id, 1, 'pp-down')));
  row.appendChild(ppTool('pp-eye' + (hidden ? ' off' : ''), hidden ? 'pp-ico-eye-off' : 'pp-ico-eye',
    hidden ? 'Show ' + p.name + ' in this menu' : 'Hide ' + p.name + ' from this menu', false, () => ppToggleHidden(p.id)));
  row.addEventListener('dragstart', (e) => {
    if (!ppEditing) return;
    ppDrag = p.id;
    row.classList.add('dragging');
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
  });
  row.addEventListener('dragover', (e) => {
    if (!ppEditing || !ppDrag) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    const after = ppAfter(row, e);
    row.classList.toggle('drop-before', ppDrag !== p.id && !after);
    row.classList.toggle('drop-after', ppDrag !== p.id && after);
  });
  row.addEventListener('dragleave', () => row.classList.remove('drop-before', 'drop-after'));
  row.addEventListener('drop', (e) => {
    if (!ppEditing || !ppDrag) return;
    e.preventDefault();
    const id = ppDrag;
    ppDrag = null;
    ppPlace(id, p.id, ppAfter(row, e));
  });
  row.addEventListener('dragend', () => {
    ppDrag = null;
    for (const r of $('profile-list').children) r.classList.remove('dragging', 'drop-before', 'drop-after');
  });
  return row;
}

// Focus the same control on the row that just changed, since the list was
// redrawn under it: Move up pressed again moves the row again, and the eye can
// be pressed back. At the top or bottom a move button is disabled, so the one
// beside it takes the focus instead, and the eye when both are. A row of the
// normal menu is a button itself, and takes the focus itself. True when
// something took it; false when the row is not drawn.
function ppFocus(id, cls) {
  for (const r of $('profile-list').children) {
    if (!r.dataset || r.dataset.id !== id) continue;
    if (r.tagName === 'BUTTON') {
      r.focus();
      return true;
    }
    const want = cls ? r.querySelector('.' + cls) : null;
    const other = r.querySelector(cls === 'pp-up' ? '.pp-down' : '.pp-up');
    const b = [want, other, r.querySelector('.pp-eye')].find((x) => x && !x.disabled);
    if (!b) return false;
    b.focus();
    return true;
  }
  return false;
}

function ppMove(id, delta, cls) {
  const ids = ppOrdered().map((p) => p.id);
  const i = ids.indexOf(id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= ids.length) return;
  ids.splice(i, 1);
  ids.splice(j, 0, id);
  ppSave(ids);
  renderProfileList();
  ppFocus(id, cls);
}

// A drop: the dragged row goes before or after the row it was dropped on.
function ppPlace(id, targetId, after) {
  const before = ppOrdered().map((p) => p.id);
  if (id === targetId || !before.includes(id)) { renderProfileList(); return; }
  const ids = before.filter((x) => x !== id);
  const at = ids.indexOf(targetId);
  if (at < 0) { renderProfileList(); return; }
  ids.splice(after ? at + 1 : at, 0, id);
  if (ids.join('\n') !== before.join('\n')) ppSave(ids);
  renderProfileList();
}

function ppToggleHidden(id) {
  if (!ppView) return;
  if (ppIsHidden(id)) delete ppView.hidden[id];
  else ppView.hidden[id] = true;
  ppSave(null);
  renderProfileList();
  ppFocus(id, 'pp-eye');
}

function ppSetEditing(on) {
  ppEditing = !!on;
  ppDrag = null;
  renderProfileList();
}

// The rows, in the saved order. In the normal menu a hidden profile is left out,
// except the one on screen, which is always listed (and marked hidden) so the
// operator can never lose the profile they are on. The rest wait behind a
// "Show N hidden profiles" line. Edit mode lists every row, hidden or not, so a
// hidden one can be brought back.
function renderProfileList() {
  const list = $('profile-list');
  const btn = $('pp-arrange');
  list.textContent = '';
  ppDrawn = ppIdsKey();
  list.classList.toggle('editing', ppEditing);
  btn.classList.toggle('on', ppEditing);
  btn.textContent = '';
  if (ppEditing) {
    btn.appendChild(document.createTextNode('Done'));
    btn.setAttribute('aria-label', 'Done editing the profile list');
    btn.title = 'Leave edit mode';
  } else {
    const ico = elem('span', 'pp-ico pp-ico-pencil');
    ico.setAttribute('aria-hidden', 'true');
    btn.appendChild(ico);
    btn.setAttribute('aria-label', 'Edit the profile list');
    btn.title = 'Reorder profiles, or hide some from this menu';
  }
  const rows = ppOrdered();
  if (ppEditing) {
    rows.forEach((p, i) => list.appendChild(ppEditRow(p, i, rows.length)));
    return;
  }
  const cur = state.profile.id;
  const folded = rows.filter((p) => ppIsHidden(p.id) && p.id !== cur);
  for (const p of rows) if (!folded.includes(p)) list.appendChild(ppRow(p));
  if (!folded.length) return;
  const n = folded.length;
  const more = elem('button', 'pp-more', (ppShowHidden ? 'Collapse ' : 'Show ') + n + ' hidden profile' + (n === 1 ? '' : 's'));
  more.id = 'pp-more';
  more.setAttribute('aria-expanded', ppShowHidden ? 'true' : 'false');
  more.addEventListener('click', () => {
    ppShowHidden = !ppShowHidden;
    renderProfileList();
    $('pp-more').focus();
  });
  list.appendChild(more);
  if (ppShowHidden) for (const p of folded) list.appendChild(ppRow(p));
}

function openProfilePopover() {
  closeMorePop(); // they share a backdrop; the keyboard can reach this chip while that menu is up
  // A save still on its way to main means state has not caught up with it
  // yet, so the copy the menu last showed is the newer of the two.
  if (!ppView || !ppInFlight) ppView = ppViewFrom(state);
  ppEditing = false;
  ppShowHidden = false;
  ppDrag = null;
  ppStatus('');
  renderProfileList();
  $('pp-folder').disabled = !state.profile.workspace;
  $('pp-folder').title = state.profile.workspace || 'Folder is being created';
  // Which Microsoft account this profile's token belongs to, asked as the
  // popover opens. Asking never signs anything in: main only reads on a
  // connection that already holds a token.
  renderProfileSignIn();
  const pid = state.profile.id;
  if (!state.profile.kind && !signInPending.has(pid)) {
    signInRefresh(pid).then(() => {
      if (!$('profile-pop').hidden) renderProfileSignIn();
    });
  }
  const chip = $('profile-chip').getBoundingClientRect();
  const pop = $('profile-pop');
  pop.hidden = false;
  pop.style.left = Math.round(chip.left) + 'px';
  pop.style.top = Math.round(chip.bottom + 6) + 'px';
  $('pop-backdrop').hidden = false;
  // Portal web views are a native layer above the HTML, so hide the active
  // view while an overlay is open or it paints over the popover.
  setModal('profilePop', true);
  // The keyboard starts in the menu, on the profile on screen, and not on the
  // chip behind it. The menu sits near the end of the page, so from the chip
  // Tab walked the whole banner and stage before it reached a row, the pencil,
  // or Move up and Move down, which are the keyboard's way to arrange the list.
  // A workspace (the Dashboard, a Center) is not a row of this list, so there
  // the pencil takes it.
  const cur = $('profile-list').querySelector('.pp-item.active');
  (cur || $('pp-arrange')).focus();
}

// What an AWS profile's sign-in looks like in the profile menu, from
// state.profile.aws.signIn (main's AwsSso.status). The operator's last action
// error, if any, is kept per profile in awsSignInError until the next action.
const awsSignInError = new Map();
const AWS_STATE_TEXT = {
  'not-configured': 'Not set up: add the access portal start URL, region, account ID and role name in Edit profile.',
  'signed-out': 'Not signed in to AWS.',
  'signing-in': 'Signing in: approve the request in the AWS window.',
  expired: 'The AWS sign-in has expired. Sign in again.',
};
// main works the state out when it pushes, and nothing pushes when a token
// runs out, so a signed-in state past its expiry (less main's five-minute
// margin, src/aws-sso.js) is read here as expired.
const AWS_EXPIRY_MARGIN_MS = 5 * 60 * 1000;
function renderAwsSignIn(p, line, sw, out) {
  let st = (p.aws && p.aws.signIn) || { state: 'signed-out' };
  if (st.state === 'signed-in' && st.expiresAt && Date.now() >= st.expiresAt - AWS_EXPIRY_MARGIN_MS) st = { state: 'expired', expiresAt: st.expiresAt };
  const until = st.expiresAt ? new Date(st.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  const text = st.state === 'signed-in'
    ? 'Signed in to AWS as ' + (p.aws.roleName || 'the role') + ' in ' + (p.aws.accountId || 'the account') + (until ? ', until ' + until : '') + '.'
    : AWS_STATE_TEXT[st.state] || AWS_STATE_TEXT['signed-out'];
  const err = awsSignInError.get(p.id);
  line.className = 'pp-signin' + (err || st.state === 'expired' ? ' attn' : '');
  line.textContent = (err ? err + ' ' : '') + text;
  sw.textContent = st.state === 'signed-in' ? 'Sign in to AWS again' : 'Sign in to AWS';
  out.textContent = 'Sign out of AWS';
  sw.title = 'Opens AWS\'s sign-in page in this profile\'s own browser session. Approve the request there.';
  out.title = 'Ends this profile\'s AWS sign-in at AWS and forgets its token.';
  sw.disabled = st.state === 'signing-in' || st.state === 'not-configured';
  out.disabled = st.state === 'signing-in' || st.state === 'not-configured' || st.state === 'signed-out';
}

// A Google Cloud profile's sign-in in the profile menu, from
// state.profile.gcp.signIn (main's GcloudSignIn.status).
const gcpSignInError = new Map();
const GCP_STATE_TEXT = {
  'not-configured': 'Not set up: add the project ID in Edit profile.',
  'not-installed': 'The Google Cloud CLI is not installed on this PC. Install it from cloud.google.com/sdk to sign in.',
  'signed-out': 'Not signed in to Google Cloud.',
  'signing-in': 'Signing in: finish in the Google window.',
  'signing-out': 'Signing out of Google Cloud...',
};
function renderGcpSignIn(p, line, sw, out) {
  const st = (p.gcp && p.gcp.signIn) || { state: 'signed-out' };
  const text = st.state === 'signed-in'
    ? 'Signed in to Google Cloud as ' + (st.account || 'an account') + ', project ' + (p.gcp.project || '(none)') + '.'
    : GCP_STATE_TEXT[st.state] || GCP_STATE_TEXT['signed-out'];
  const err = gcpSignInError.get(p.id);
  line.className = 'pp-signin' + (err || st.state === 'not-installed' ? ' attn' : '');
  line.textContent = (err ? err + ' ' : '') + text;
  sw.textContent = st.state === 'signed-in' ? 'Sign in to Google Cloud again' : 'Sign in to Google Cloud';
  out.textContent = 'Sign out of Google Cloud';
  sw.title = 'Opens Google\'s sign-in page in this profile\'s own browser session, through the Google Cloud CLI.';
  out.title = 'Revokes this profile\'s Google Cloud sign-in and removes it from this PC.';
  // A held sign-in can always be signed out; a new one needs a project and
  // the CLI (status reports what stands in the way as blocked).
  sw.disabled = st.state === 'signing-in' || st.state === 'signing-out' || st.state === 'not-configured' || st.state === 'not-installed' || !!st.blocked;
  out.disabled = st.state !== 'signed-in';
}

async function gcpAction(profileId, kind) {
  gcpSignInError.delete(profileId);
  let r;
  try {
    r = kind === 'signin' ? await window.cockpit.gcpSignIn(profileId) : await window.cockpit.gcpSignOut(profileId);
  } catch {
    r = { ok: false, error: 'The Google Cloud sign-in could not be started.' };
  }
  if (r && !r.ok && r.error) gcpSignInError.set(profileId, r.error);
  renderProfileSignIn();
}

// The two AWS buttons. The answer's error is shown until the next action; the
// state itself arrives with main's push.
async function awsAction(profileId, kind) {
  awsSignInError.delete(profileId);
  let r;
  try {
    r = kind === 'signin' ? await window.cockpit.awsSignIn(profileId) : await window.cockpit.awsSignOut(profileId);
  } catch {
    r = { ok: false, error: 'The AWS sign-in could not be started.' };
  }
  if (r && !r.ok && r.error) awsSignInError.set(profileId, r.error);
  else if (r && r.ok && r.persisted === false) awsSignInError.set(profileId, 'Signed in, but Windows could not encrypt the token, so it will not be kept after a restart.');
  renderProfileSignIn();
}

// Whose sign-in the profile on screen holds, for the profile menu: 'aws' for
// an AWS tenant profile, otherwise its provider. One answer for the labels and
// the buttons' actions, so a button worded for AWS never runs the Microsoft
// switch, or the reverse.
function profileSignInProvider(p) {
  if (!p || p.kind) return 'microsoft';
  return cloudProvider(p.cloud || state.activeCloud);
}

// The sign-in block in the profile popover, for the profile on screen: a
// Microsoft profile's Microsoft sign-in, an AWS profile's Identity Center
// sign-in, a Google Cloud profile's gcloud sign-in, and for a kinded workspace
// (the Dashboard, Mailboxes, a Center) a line saying there is none, rather
// than two dead buttons. The heading and button labels are set first, for every
// kind, so none is left over from the profile shown before.
function renderProfileSignIn() {
  const line = $('pp-signin');
  const sw = $('pp-switch');
  const out = $('pp-signout');
  if (!line || !sw || !out || !state || !state.profile) return;
  const p = state.profile;
  const provider = profileSignInProvider(p);
  const head = $('pp-signin-head');
  if (head) head.textContent = provider === 'aws' ? 'AWS sign-in' : provider === 'gcp' ? 'Google Cloud sign-in' : 'Microsoft sign-in';
  sw.textContent = 'Switch Microsoft account';
  out.textContent = 'Sign out of Microsoft';
  if (p.kind) {
    line.className = 'pp-signin';
    line.textContent = 'This workspace holds no Microsoft sign-in of its own. Its connections are the mailboxes on the Mailboxes page.';
    sw.disabled = true;
    out.disabled = true;
    return;
  }
  // An AWS profile signs in to IAM Identity Center instead (src/aws-sso.js):
  // the same two buttons, worded for AWS, and where its sign-in stands.
  if (provider === 'aws') {
    renderAwsSignIn(p, line, sw, out);
    return;
  }
  // A Google Cloud profile signs in through gcloud (src/gcloud-signin.js).
  if (provider === 'gcp') {
    renderGcpSignIn(p, line, sw, out);
    return;
  }
  // Any other provider has no Microsoft sign-in at all (main's token broker
  // refuses one), so it is told so, as a workspace is, rather than offered two
  // buttons that can only fail.
  if (provider !== 'microsoft') {
    line.className = 'pp-signin';
    line.textContent = 'This ' + cloudLabel(p.cloud || state.activeCloud) + ' profile holds no Microsoft sign-in. Sign in to the console in its portal tabs; the session is kept for this profile.';
    sw.disabled = true;
    out.disabled = true;
    return;
  }
  const busy = signInPending.has(p.id);
  sw.disabled = busy;
  out.disabled = busy;
  sw.title = 'Sign this profile out of Microsoft and open the Microsoft account chooser, so it can hold a different account. Its tabs, settings and saved portal sign-in stay.';
  out.title = 'Drop the Microsoft tokens this profile holds. Nothing else about the profile changes, and the next sign-in shows the account chooser.';
  // The notice comes FIRST and in the attention colour: it is the one thing on
  // this panel the operator has to act on, and it names the control below it by
  // the label that button actually carries.
  const msa = p.signInNotice || null;
  // Autofill's own notice sits with it: both are "something about signing in
  // needs you", and Edit profile - where the saved password is changed - is
  // two rows below this line.
  const af = p.autofillNotice || null;
  line.className = 'pp-signin' + (msa || signInAttn(p.id) ? ' attn' : '');
  line.textContent = (msa ? msa.text + ' ' : '') + signInLineOf(p.id, p.graphUpn || '');
  if (af) {
    line.className = 'pp-signin attn';
    line.textContent = af.text + ' ' + line.textContent;
  }
}

function closeProfilePopover() {
  if ($('profile-pop').hidden) return;
  // The keyboard goes back to the chip that opened the menu when it was in the
  // menu, or had already fallen to the body (a click on the backdrop takes it
  // there). Left alone it would sit on a control that is hidden now, and the
  // next Tab would start from the top of the page. Focus the operator has put
  // somewhere else on purpose is not taken from them.
  const a = document.activeElement;
  const refocus = !a || a === document.body || $('profile-pop').contains(a);
  // Closing the menu leaves edit mode: the next opening is the normal menu.
  ppEditing = false;
  ppDrag = null;
  $('profile-pop').hidden = true;
  $('pop-backdrop').hidden = true;
  setModal('profilePop', false);
  if (refocus) $('profile-chip').focus();
}

// ------------------------------------------------------------------ modal

function openModal(ctx) {
  modalCtx = ctx;
  setModal('editModal', true);
  const isTenant = ctx.mode === 'tenant';
  const isEdit = ctx.mode === 'edit';
  const p = state.profile;

  $('modal-eyebrow').textContent = cloudPhrase(state.activeCloud);
  // A new profile is made in the cloud on screen, and an edited one is the
  // profile on screen, so the active cloud's provider decides both.
  const provider = cloudProvider(state.activeCloud);
  const tf = TENANT_FIELD[provider] || TENANT_FIELD.microsoft;
  $('f-tenant-label').textContent = tf.label;
  $('f-tenant-hint').textContent = tf.hint;
  $('f-tenant').placeholder = tf.placeholder;
  $('f-signin-group').hidden = provider !== 'microsoft';
  // The AWS sign-in settings: an AWS profile's, seeded from the profile on
  // screen when it is the one being edited. Not in Tenant name needed, which
  // asks for one field only.
  const awsOn = provider === 'aws' && !isTenant && !(isEdit && p.kind);
  $('f-aws-group').hidden = !awsOn;
  const aws = isEdit && p.aws ? p.aws : {};
  $('f-aws-start').value = awsOn ? aws.startUrl || '' : '';
  $('f-aws-region').value = awsOn ? aws.region || '' : '';
  $('f-aws-account').value = awsOn ? aws.accountId || '' : '';
  $('f-aws-role').value = awsOn ? aws.roleName || '' : '';
  // The Google Cloud project, the same way.
  const gcpOn = provider === 'gcp' && !isTenant && !(isEdit && p.kind);
  $('f-gcp-group').hidden = !gcpOn;
  $('f-gcp-project').value = gcpOn && isEdit && p.gcp ? p.gcp.project || '' : '';
  $('modal-title').textContent = isTenant ? 'Tenant name needed' : isEdit ? 'Edit profile' : 'New profile';
  $('fld-name').hidden = isTenant;

  $('f-name').value = isEdit ? p.name : '';
  $('f-tenant').value = isTenant || isEdit ? p.tenant : '';
  // Time keeping exists only on a machine whose private config holds an
  // accounting app; everywhere else the section is never shown. A new profile
  // gets it once saved, from Edit profile.
  const accountingOn = !!(state && state.accountingAvailable) && (isTenant || isEdit) && !p.kind;
  $('f-accounting-group').hidden = !accountingOn;
  $('f-timekeeping').checked = accountingOn && p.timekeeping === true;
  $('f-accounting-client').value = accountingOn ? (p.accountingClientId || '') : '';
  $('f-accounting-engagement').value = accountingOn ? (p.accountingEngagementId || '') : '';
  $('f-timekeeping-note').hidden = true;
  // The Tenant name needed dialog saves against the profile on screen too
  // (saveModal), so every sign-in field is seeded from it in that mode as well.
  // Seeded blank and on, as they were, that dialog wiped the saved sign-in
  // email and turned Auto-fill back on for whoever filled in a tenant name.
  const own = isEdit || isTenant;
  $('f-user').value = own ? p.username : '';
  $('f-pass').value = '';
  $('f-autofill').checked = own ? p.autofill : true;
  // A kinded workspace holds no Microsoft sign-in, so it has no prompts to
  // turn off. A new profile is always a tenant profile, whatever is on screen.
  $('f-nosignin-row').hidden = own && !!p.kind;
  $('f-nosignin').checked = own && p.noSignInPrompts === true;

  // The Tenant name needed dialog too: main keeps the saved password when the
  // box is left blank, and the dialog says so rather than looking as if none
  // were saved.
  const hasPw = own && p.hasPassword;
  // "saved" and "saved but unreadable" look identical otherwise, because the
  // field never shows a stored value. Say which it is, or autofill fails with
  // nothing on screen to explain it.
  $('pw-status').textContent = !hasPw
    ? ''
    : p.passwordUnreadable
    ? 'saved, but this build cannot read it - re-enter it to fix autofill'
    : 'saved, leave blank to keep';
  $('f-removepw').hidden = !hasPw;
  renderVaultFields();
  // A "no" may only mean Windows encryption was not ready at startup. Asking
  // for the state makes main check again (Vault.availableForScreen), and an
  // answer that changed is pushed back and redrawn here by renderVaultFields.
  if (!state.vaultAvailable) window.cockpit.getState().catch(() => {});

  $('modal-backdrop').hidden = false;
  (isTenant ? $('f-tenant') : $('f-name')).focus();
}

// The saved sign-in note and the sign-in email and password fields, from
// state.vaultAvailable. Called when the dialog opens and on every state push
// while it is open, because whether this PC can encrypt is learned
// asynchronously and may arrive after the dialog is already on screen. Only
// the disabled flags and the note change; what the operator typed is kept.
function renderVaultFields() {
  const on = !!(state && state.vaultAvailable);
  $('vault-note').textContent = on ? '' : 'unavailable on this PC';
  $('f-user').disabled = $('f-pass').disabled = !on;
}

function closeModal() {
  if ($('modal-backdrop').hidden) return;
  modalCtx = null;
  $('modal-backdrop').hidden = true;
  setModal('editModal', false);
}

function saveModal(removePassword) {
  if (!modalCtx) return;
  // Time keeping needs to know whom to bill. Refused here, with the reason on
  // screen, rather than saved switched on and silently measuring nothing.
  if (!$('f-accounting-group').hidden && $('f-timekeeping').checked &&
      !(Number($('f-accounting-client').value) > 0 && Number($('f-accounting-engagement').value) > 0)) {
    const note = $('f-timekeeping-note');
    note.textContent = 'Enter the Client ID and Engagement ID from accounting before turning time keeping on.';
    note.hidden = false;
    return;
  }
  const payload = {
    id: modalCtx.mode === 'edit' || modalCtx.mode === 'tenant' ? state.profile.id : null,
    cloud: state.activeCloud,
    name: modalCtx.mode === 'tenant' ? state.profile.name : $('f-name').value,
    tenant: $('f-tenant').value,
    ...($('f-accounting-group').hidden ? {} : {
      timekeeping: $('f-timekeeping').checked,
      accountingClientId: $('f-accounting-client').value,
      accountingEngagementId: $('f-accounting-engagement').value,
    }),
    // Sent only while on screen, so a save that hid them leaves them alone.
    ...($('f-aws-group').hidden ? {} : {
      awsStartUrl: $('f-aws-start').value,
      awsSsoRegion: $('f-aws-region').value,
      awsAccountId: $('f-aws-account').value,
      awsRoleName: $('f-aws-role').value,
    }),
    ...($('f-gcp-group').hidden ? {} : { gcpProject: $('f-gcp-project').value }),
    username: $('f-user').value,
    autofill: $('f-autofill').checked,
    // Only while the box is on screen, as the time keeping fields are, so a
    // save it was hidden for leaves the stored value alone.
    ...($('f-nosignin-row').hidden ? {} : { noSignInPrompts: $('f-nosignin').checked }),
    password: $('f-pass').value,
    removePassword: !!removePassword,
  };
  const openPortalId = modalCtx.mode === 'tenant' ? modalCtx.portalId : null;
  const wantTenant = payload.tenant.trim();
  window.cockpit.profileSave(payload);
  closeModal();
  if (openPortalId && wantTenant) window.cockpit.openPortal(openPortalId);
}

// ------------------------------------------------------------------ wiring

$('profile-chip').addEventListener('click', openProfilePopover);
$('pop-backdrop').addEventListener('click', closeProfilePopover);
$('pp-arrange').addEventListener('click', () => ppSetEditing(!ppEditing));
$('pp-folder').addEventListener('click', () => { closeProfilePopover(); window.cockpit.openWorkspace(); });
$('pp-new').addEventListener('click', () => { closeProfilePopover(); openModal({ mode: 'new' }); });
$('pp-edit').addEventListener('click', () => { closeProfilePopover(); openModal({ mode: 'edit' }); });
$('pp-delete').addEventListener('click', () => { closeProfilePopover(); window.cockpit.deleteProfile(state.profile.id); });
// The popover stays open for these two: the line above them is what the operator
// is watching, and a Microsoft window can sit open for minutes.
// On an AWS profile the same two buttons sign in to and out of AWS instead.
// On a Google Cloud profile, to and out of Google Cloud through gcloud. One
// provider answer for the labels and the actions (profileSignInProvider).
const signInProviderOnScreen = () => (state && state.profile ? profileSignInProvider(state.profile) : 'microsoft');
$('pp-switch').addEventListener('click', () => {
  const pv = signInProviderOnScreen();
  if (pv === 'aws') return awsAction(state.profile.id, 'signin');
  if (pv === 'gcp') return gcpAction(state.profile.id, 'signin');
  return signInAction(state.profile.id, 'switch', renderProfileSignIn);
});
$('pp-signout').addEventListener('click', () => {
  const pv = signInProviderOnScreen();
  if (pv === 'aws') return awsAction(state.profile.id, 'signout');
  if (pv === 'gcp') return gcpAction(state.profile.id, 'signout');
  return signInAction(state.profile.id, 'signout', renderProfileSignIn);
});

$('nav-back').addEventListener('click', () => window.cockpit.nav('back'));
$('nav-fwd').addEventListener('click', () => window.cockpit.nav('forward'));
$('nav-reload').addEventListener('click', () => {
  if (state && !state.active && state.dashboardMode) refreshPanel();
  else window.cockpit.nav('reload');
});
$('btn-fill').addEventListener('click', () => window.cockpit.fillSignin());
// Both live in the More menu now, which closes as the action is taken.
$('more-toggle').addEventListener('click', () => {
  if ($('more-pop').hidden) openMorePop(); else closeMorePop();
});
$('copy-url').addEventListener('click', () => { closeMorePop(); window.cockpit.copyUrl(); });
$('open-ext').addEventListener('click', () => { closeMorePop(); window.cockpit.openExternal(); });
$('addr').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); window.cockpit.browserNavigate($('addr').value); $('addr').blur(); }
});
$('error-retry').addEventListener('click', () => window.cockpit.nav('reload'));

$('modal-cancel').addEventListener('click', closeModal);
$('modal-save').addEventListener('click', () => saveModal(false));
$('f-removepw').addEventListener('click', () => saveModal(true));
$('modal-backdrop').addEventListener('keydown', (e) => {
  // Marked as handled so the document's Escape handler, which this press
  // reaches next, knows a layer took it and leaves the Files panel alone.
  if (e.key === 'Escape') { e.preventDefault(); closeModal(); }
  else if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') saveModal(false);
});

// Turn vertical wheel into horizontal scroll over the tab strip.
$('strip').addEventListener('wheel', (e) => {
  if (e.deltaY !== 0) {
    e.preventDefault();
    $('strip').scrollLeft += e.deltaY;
  }
}, { passive: false });

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    // One press closes only the topmost layer. What was up is read before the
    // closes below, since after them nothing is, and the check that used to
    // come after closeViewer always passed, so dismissing a preview also
    // folded away the Files panel and its expanded tree. The palette and the
    // edit modal close themselves before the press gets here and say so with
    // preventDefault.
    const up = (id) => { const el = $(id); return !!el && !el.hidden; };
    const layerUp = e.defaultPrevented || up('viewer-backdrop') || up('pn-panel') || up('profile-pop') || up('update-pop') || up('more-pop')
      || up('hist-pop') || up('pb-pop') || up('claude-pop');
    voiceEscape(); // a recording or transcription in progress is dropped
    // Edit mode is a step inside the profile menu, so Escape steps back out of
    // it and leaves the menu open; the next Escape closes the menu.
    if (ppEditing && !$('profile-pop').hidden) {
      ppSetEditing(false);
      $('pp-arrange').focus();
      return;
    }
    closeProfilePopover();
    closeUpdatePop();
    closeMorePop();
    closePatchNotes();
    closeViewer();
    // The assistant's popovers sit over a backdrop that stops only the mouse,
    // so without these a keyboard operator had no way to close them.
    closeHistory();
    closePlaybooks();
    closeClaudePop();
    // A keyboard path out of the Files panel, immune to any pointer routing quirk.
    if (filesOpen && !layerUp) toggleFiles();
  }
});

// ------------------------------------------------------------------ command palette

let paletteItems = [];
let paletteSel = 0;
// 'portals' (Ctrl+K) or 'profiles' (Ctrl+Shift+P). The palette is one overlay with
// one input; the mode says what its rows are and what choosing one does.
let paletteMode = 'portals';

// The profiles used most recently, newest first, kept across restarts so the first
// Ctrl+Shift+P after a launch already knows where the operator was. Only ids are
// stored, and recordRecent drops anything else read back (recent-profiles.js).
const RECENT_PROFILES_KEY = 'recentProfiles';
function loadRecentProfiles() {
  try { return recordRecent(JSON.parse(localStorage.getItem(RECENT_PROFILES_KEY) || '[]'), null); } catch { return []; }
}
let recentProfiles = loadRecentProfiles();
function noteRecentProfile(id) {
  const next = recordRecent(recentProfiles, id);
  if (next.join('|') === recentProfiles.join('|')) return;
  recentProfiles = next;
  try { localStorage.setItem(RECENT_PROFILES_KEY, JSON.stringify(next)); } catch {}
}

function openPalette(mode) {
  // Not over the favorites editor: a portal picked there opens under the
  // dialog, and one that needs a tenant name asks for it in a second dialog.
  if (!state || favEditor) return;
  if (mode === 'profiles') {
    // Switching profile is a main-window action, so the popped-out assistant never offers it.
    if (POPOUT) return;
    // Nor over a dialog that belongs to one profile (the profile editor, working notes,
    // the calendar editor, favorites): a switch under it would change which profile its
    // fields and its Save are for. Portal picks have no such problem.
    if (['modal-backdrop', 'notes-editor-backdrop', 'cal-editor-backdrop', 'fav-backdrop'].some((id) => $(id) && !$(id).hidden)) return;
  }
  const next = mode === 'profiles' ? 'profiles' : 'portals';
  // Moving between the two while the palette is up ends a spoken portal jump, which
  // was listening for portal names and would otherwise answer into the wrong list.
  if (!$('palette-backdrop').hidden && paletteMode !== next) voicePaletteClosed();
  paletteMode = next;
  const label = paletteMode === 'profiles' ? 'Switch to a profile' : 'Jump to a portal';
  $('palette').setAttribute('aria-label', label);
  $('palette-input').placeholder = label + '...';
  $('palette-input').setAttribute('aria-label', label);
  setModal('palette', true); // hide the active portal view behind the palette
  $('palette-backdrop').hidden = false;
  $('palette-input').value = '';
  renderPalette('');
  $('palette-input').focus();
}
function closePalette() {
  if ($('palette-backdrop').hidden) return;
  $('palette-backdrop').hidden = true;
  setModal('palette', false);
  voicePaletteClosed(); // a portal jump still in progress goes with it
}
// What choosing a row does: a profile row switches to that profile (main moves to its
// cloud too), a portal row opens the portal.
function paletteChoose(item) {
  if (!item) return;
  if (item.kind === 'profile') window.cockpit.selectProfile(item.id);
  else window.cockpit.openPortal(item.id);
  closePalette();
}
// Short words for the run status a profile row can carry; the profile menu has the long form.
const PAL_RUN_TEXT = { approval: 'needs approval', working: 'working', done: 'finished', error: 'stopped' };
function renderProfileRows(q) {
  const list = $('palette-list');
  const cloudNames = {};
  for (const c of state.clouds || []) cloudNames[c.id] = c.name;
  const panelOpen = !!(state.dashboardMode || state.ticketMode || state.playbookMode || state.emailMode);
  paletteItems = quickSwitchRows({
    recent: recentProfiles,
    profiles: state.ticketProfiles,
    currentId: state.profile.id,
    panelOpen,
    hidden: (state.profileMenu && state.profileMenu.hidden) || {},
    query: q,
    cloudNames,
  }).map((r) => ({ ...r, kind: 'profile' }));
  paletteSel = 0;
  list.textContent = '';
  if (!paletteItems.length) {
    const none = document.createElement('div');
    none.className = 'pal-empty';
    none.textContent = q ? 'No profile matches.' : 'No other profile to switch to.';
    list.appendChild(none);
    return;
  }
  paletteItems.forEach((p, i) => {
    const row = document.createElement('div');
    row.className = 'pal-item' + (i === 0 ? ' sel' : '');
    const name = document.createElement('span');
    name.className = 'pal-name';
    name.textContent = p.name;
    const cat = document.createElement('span');
    cat.className = 'pal-cat';
    cat.textContent = p.cloudName;
    row.append(name, cat);
    // What is going on in that profile, so the operator is not surprised on arrival.
    const run = profileRunStatus(p.id);
    const note = p.id === state.profile.id ? 'current' : (run ? PAL_RUN_TEXT[run] : '');
    if (note) {
      const o = document.createElement('span');
      o.className = 'pal-open';
      o.textContent = note;
      row.appendChild(o);
    }
    row.addEventListener('click', () => paletteChoose(p));
    list.appendChild(row);
  });
}
function renderPalette(q) {
  if (paletteMode === 'profiles') { renderProfileRows(q); return; }
  // Every word must appear somewhere in the name, short label, category or id
  // (paletteMatch, in voice.js), so a spoken 'intune admin' and a typed
  // 'endpoint devices' both find their rows.
  paletteItems = state.catalog.filter((p) => paletteMatch(p, q));
  paletteSel = 0;
  const list = $('palette-list');
  list.textContent = '';
  paletteItems.forEach((p, i) => {
    const row = document.createElement('div');
    row.className = 'pal-item' + (i === 0 ? ' sel' : '');
    const name = document.createElement('span');
    name.className = 'pal-name';
    name.textContent = p.name;
    const cat = document.createElement('span');
    cat.className = 'pal-cat';
    cat.textContent = p.category;
    row.append(name, cat);
    if (p.isOpen) {
      const o = document.createElement('span');
      o.className = 'pal-open';
      o.textContent = 'open';
      row.appendChild(o);
    }
    row.addEventListener('click', () => paletteChoose(p));
    list.appendChild(row);
  });
}
function movePalette(d) {
  const rows = $('palette-list').children;
  if (!rows.length) return;
  rows[paletteSel] && rows[paletteSel].classList.remove('sel');
  paletteSel = (paletteSel + d + rows.length) % rows.length;
  rows[paletteSel].classList.add('sel');
  rows[paletteSel].scrollIntoView({ block: 'nearest' });
}
$('palette-input').addEventListener('input', (e) => renderPalette(e.target.value));
$('palette-input').addEventListener('keydown', (e) => {
  // Marked as handled for the same reason as the edit modal's Escape.
  if (e.key === 'Escape') { e.preventDefault(); closePalette(); }
  else if (e.key === 'ArrowDown') { e.preventDefault(); movePalette(1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); movePalette(-1); }
  else if (e.key === 'Enter') {
    e.preventDefault();
    paletteChoose(paletteItems[paletteSel]);
  }
});
$('palette-backdrop').addEventListener('click', (e) => { if (e.target.id === 'palette-backdrop') closePalette(); });
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'p') { e.preventDefault(); openPalette('profiles'); }
});
window.cockpit.onCommandPalette(() => openPalette());
window.cockpit.onProfileQuickSwitch(() => openPalette('profiles'));

// Ctrl+R, F5 and the toolbar's reload with no portal on screen: on the
// Dashboard, read TASKS.md (and calendar.json beside it) and the mailbox
// calendar again. The tickets need nothing: every change to them pushes state.
// The reload arrow turns while it reads, at least briefly: a re-read of an unchanged
// file redraws the page exactly as it was, and with no sign of it a working
// refresh looked like a dead button.
let panelRefreshing = false;
async function refreshPanel() {
  if (POPOUT || !state || !state.dashboardMode || panelRefreshing) return;
  panelRefreshing = true;
  const icon = $('nav-reload');
  if (icon) icon.classList.add('spinning');
  try {
    await Promise.all([
      tasksRefresh(),
      refreshCalendar(),
      new Promise((r) => setTimeout(r, 600)),
    ]);
  } finally {
    panelRefreshing = false;
    if (icon) icon.classList.remove('spinning');
  }
}
window.cockpit.onPanelRefresh(refreshPanel);

// ------------------------------------------------------------------ file explorer

let filesOpen = false;
let filesProfile = null;
let viewerPath = null;

function toggleFiles() {
  filesOpen = !filesOpen;
  $('files').hidden = !filesOpen;
  $('files-toggle').classList.toggle('on', filesOpen);
  window.cockpit.filesPanel(filesOpen);
  if (filesOpen) loadFilesPanel();
  else { closeFileMenu(); closeNameForm(); }
}

function fmtSize(n) {
  return n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.ceil(n / 1024)) + ' KB';
}

// How long a single click on a text file waits before its preview opens, so a
// double-click can still claim the row. It is under the Windows default of
// 500 ms, which a real double-click beats by a wide margin, so that a preview
// does not feel slow.
const TREE_DBLCLICK_MS = 350;

function addTreeEntry(parent, entry, depth) {
  const row = document.createElement('button');
  row.className = 'tree-row' + (depth === 0 ? ' root' : '');
  row.style.paddingLeft = 6 + depth * 14 + 'px';
  row.title = entry.path;
  const chev = document.createElement('span');
  chev.className = 'tree-chev';
  chev.textContent = entry.isDir ? '\u25B8' : '';
  const icon = document.createElement('span');
  icon.className = 'tree-icon';
  icon.textContent = entry.isDir ? '\uD83D\uDCC1' : '\uD83D\uDCC4';
  const name = document.createElement('span');
  name.className = 'tree-name';
  name.textContent = entry.name;
  row.append(chev, icon, name);
  // A folder's right-click shows it in Explorer, as it always has. A file's
  // offers that and naming it for the assistant (src/project-files.js).
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (entry.isDir) window.cockpit.fsReveal(entry.path);
    else showFileMenu(entry, e.clientX, e.clientY);
  });
  parent.appendChild(row);

  if (entry.isDir) {
    const children = document.createElement('div');
    children.className = 'tree-children';
    children.hidden = true;
    parent.appendChild(children);
    let loaded = false;
    row.addEventListener('click', async () => {
      const open = children.hidden;
      children.hidden = !open;
      chev.textContent = open ? '\u25BE' : '\u25B8';
      icon.textContent = open ? '\uD83D\uDCC2' : '\uD83D\uDCC1';
      if (open && !loaded) {
        loaded = true;
        const items = await window.cockpit.fsList(entry.path);
        if (!items.length) {
          const e = document.createElement('div');
          e.className = 'tree-empty';
          e.style.paddingLeft = 24 + depth * 14 + 'px';
          e.textContent = '(empty)';
          children.appendChild(e);
        }
        for (const it of items) addTreeEntry(children, it, depth + 1);
      }
    });
    return row;
  }
  // A text file's preview waits out the double-click time before it opens. Its
  // backdrop covers the whole tree the moment it shows, so the second press of
  // a double-click landed on the backdrop, closed the preview again, and never
  // reached the dblclick below, and nothing went to Windows.
  let previewTimer = 0;
  row.addEventListener('click', (e) => {
    // The second click of a double-click belongs to the dblclick. Acting on it
    // as well handed a native file to Windows once more.
    if (e.detail > 1) return;
    // A native file is handed straight to Windows, and a keyboard press (no
    // press count) cannot be the start of a double-click, so neither waits.
    if (NATIVE_EXT.test(entry.name) || !e.detail) { openViewer(entry.path, entry.name); return; }
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => { previewTimer = 0; openViewer(entry.path, entry.name); }, TREE_DBLCLICK_MS);
  });
  // Double-click always hands the file to Windows, whatever it is. Single click
  // keeps the fast in-app preview for text, which is the right default for a
  // .tf or a .md, but a text file still needs a way OUT to a real editor and
  // "open the preview, then find the Open button" is a poor one. The one
  // exception is a script or a program, which Windows would run rather than
  // open: main.js refuses those, shows them in Explorer instead, and the
  // reason lands in the viewer below.
  row.addEventListener('dblclick', async (e) => {
    e.preventDefault();
    // The first click already handed a native file to Windows. Opening it
    // again here opened a PDF in a second tab.
    if (NATIVE_EXT.test(entry.name)) return;
    clearTimeout(previewTimer);
    previewTimer = 0;
    closeViewer();
    const err = await openNative(entry.path);
    if (err) showViewerError(entry.path, entry.name, err);
  });
  return row;
}

async function loadFilesPanel() {
  if (state) { $('files-scope').textContent = state.profile.name; filesProfile = state.profile.id; }
  closeFileMenu();
  closeNameForm();
  renderNamedFiles();
  const tree = $('file-tree');
  tree.textContent = '';
  const roots = await window.cockpit.fsRoots();
  if (!roots.length) {
    const e = document.createElement('div');
    e.className = 'tree-empty';
    e.textContent = 'No folders yet. Use + to attach a project folder.';
    tree.appendChild(e);
    return;
  }
  for (const r of roots) {
    const row = addTreeEntry(tree, { name: r.name, path: r.path, isDir: true }, 0);
    row.click(); // auto-expand each root one level
  }
}

// ---- named project files (src/project-files.js) ----
// The operator's short names for the files the assistant should know by name
// ("tracker"). Naming opens nothing new: main accepts only a file inside the
// profile's workspace or added folders, which the assistant can already read.

// A file row's right-click menu: show it in Explorer, or name it.
function showFileMenu(entry, x, y) {
  closeFileMenu();
  const menu = document.createElement('div');
  menu.id = 'file-menu';
  menu.className = 'file-menu';
  menu.setAttribute('role', 'menu');
  const item = (text, act) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.textContent = text;
    b.addEventListener('click', () => { closeFileMenu(); act(); });
    menu.appendChild(b);
    return b;
  };
  item('Show in Explorer', () => window.cockpit.fsReveal(entry.path));
  item('Name for the assistant...', () => openNameForm(entry));
  document.body.appendChild(menu);
  const r = menu.getBoundingClientRect();
  // Kept inside the Files panel: the portal view is drawn over the page to
  // its right, and would hide whatever part of the menu spilled onto it.
  const right = Math.min(window.innerWidth, $('files').getBoundingClientRect().right);
  menu.style.left = Math.max(0, Math.min(x, right - r.width - 4)) + 'px';
  menu.style.top = Math.min(y, window.innerHeight - r.height - 4) + 'px';
  menu.querySelector('button').focus();
  setTimeout(() => {
    document.addEventListener('mousedown', fileMenuOutside, true);
    document.addEventListener('keydown', fileMenuKey, true);
  }, 0);
}
function fileMenuOutside(e) { if (!e.target.closest('#file-menu')) closeFileMenu(); }
function fileMenuKey(e) { if (e.key === 'Escape') closeFileMenu(); }
function closeFileMenu() {
  const m = document.getElementById('file-menu');
  if (m) m.remove();
  document.removeEventListener('mousedown', fileMenuOutside, true);
  document.removeEventListener('keydown', fileMenuKey, true);
}

// The naming form, above the tree. `current` is the entry already naming this
// file, if any, so naming it again renames it.
async function openNameForm(entry) {
  // The profile whose file was clicked. A switch while the list loads drops
  // the form, and main refuses a save once another profile is on screen.
  const forProfile = filesProfile;
  const named = (await window.cockpit.projectFiles()) || [];
  if (forProfile !== filesProfile || !filesOpen) return;
  const current = named.find((f) => f.path.toLowerCase() === entry.path.toLowerCase());
  const form = $('name-file-form');
  form.textContent = '';
  const title = document.createElement('div');
  title.className = 'nf-title';
  title.textContent = 'Name ' + entry.name + ' for the assistant';
  const name = document.createElement('input');
  name.type = 'text';
  name.maxLength = 40;
  name.placeholder = 'Name, e.g. tracker';
  name.value = current ? current.name : '';
  name.setAttribute('aria-label', 'Name');
  const note = document.createElement('input');
  note.type = 'text';
  note.maxLength = 200;
  note.placeholder = 'Note (optional), e.g. CMMC hardening tracker';
  note.value = current ? current.note : '';
  note.setAttribute('aria-label', 'Note');
  const err = document.createElement('div');
  err.className = 'nf-error';
  const save = document.createElement('button');
  save.type = 'button';
  save.className = 'nf-save';
  save.textContent = 'Save';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Cancel';
  const buttons = document.createElement('div');
  buttons.className = 'nf-buttons';
  buttons.append(save, cancel);
  const submit = async () => {
    save.disabled = true;
    const res = await window.cockpit.projectFilesAdd({ path: entry.path, name: name.value, note: note.value, profileId: forProfile });
    save.disabled = false;
    if (!res || res.error) { err.textContent = (res && res.error) || 'The file was not named.'; return; }
    closeNameForm();
    renderNamedFiles();
  };
  save.addEventListener('click', submit);
  cancel.addEventListener('click', closeNameForm);
  for (const input of [name, note]) {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); submit(); }
      if (e.key === 'Escape') { e.preventDefault(); closeNameForm(); }
    });
  }
  form.append(title, name, note, err, buttons);
  form.hidden = false;
  name.focus();
}
function closeNameForm() {
  const form = $('name-file-form');
  form.hidden = true;
  form.textContent = '';
}

// The named files, above the tree: click one to open it, x to forget the name.
async function renderNamedFiles() {
  const box = $('named-files');
  const named = (await window.cockpit.projectFiles()) || [];
  box.textContent = '';
  box.hidden = !named.length;
  if (!named.length) return;
  const head = document.createElement('div');
  head.className = 'nf-head';
  head.textContent = 'Named for the assistant';
  box.appendChild(head);
  for (const f of named) {
    const row = document.createElement('div');
    row.className = 'nf-row' + (f.available ? '' : ' gone');
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'nf-open';
    open.title = f.path + (f.available ? '' : ' - not reachable: the file or its folder is gone from this profile');
    const nm = document.createElement('span');
    nm.className = 'nf-name';
    nm.textContent = f.name;
    const sub = document.createElement('span');
    sub.className = 'nf-sub';
    sub.textContent = f.available ? (f.note || baseName(f.path)) : 'not reachable';
    open.append(nm, sub);
    open.disabled = !f.available;
    open.addEventListener('click', () => openViewer(f.path, baseName(f.path)));
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'nf-x';
    x.textContent = '\u00D7';
    x.title = 'Forget this name (the file is not touched)';
    x.setAttribute('aria-label', 'Forget the name ' + f.name);
    x.addEventListener('click', async () => {
      x.disabled = true;
      const res = await window.cockpit.projectFilesRemove(f.path);
      if (res && res.error) { x.disabled = false; return; }
      renderNamedFiles();
    });
    row.append(open, x);
    box.appendChild(row);
  }
}

// Files whose native app is the only sensible viewer. Clicking one of these
// hands it straight to Windows (a .docx opens in Word) instead of showing a
// text preview that could never be useful.
//
// CSV is deliberately here: it is technically text, but an exported CSV is
// something the operator wants in Excel, and a wide export is unreadable as a
// wall of commas. Macro-enabled Office (xlsm/docm/pptm) matters too, since
// those are binary and previewed as garbage.
const NATIVE_EXT = new RegExp(
  '\\.(' +
    [
      'docx?', 'docm', 'dotx?', // Word
      'xlsx?', 'xlsm', 'xlsb', 'csv', // Excel
      'pptx?', 'pptm', 'ppsx?', // PowerPoint
      'one', 'onepkg', 'pub', 'accdb', 'mdb', 'mpp', 'vsdx?', 'msg', 'eml', // rest of Office
      'rtf', 'odt', 'ods', 'odp', // other office formats
      'pdf',
      'png', 'jpe?g', 'gif', 'svg', 'webp', 'bmp', 'tiff?', 'ico', 'heic',
      'mp4', 'mov', 'avi', 'wmv', 'mp3', 'wav', 'm4a',
      'zip', '7z', 'rar', 'iso',
    ].join('|') +
    ')$',
  'i'
);

async function openNative(p) {
  const r = await window.cockpit.fsOpen(p);
  return r && r.error ? r.error : null;
}

// Windows could not open it: no association, the file is locked, or it sits
// outside the project roots. Say so in the viewer rather than having the click
// do nothing at all, which is indistinguishable from the app being broken.
function showViewerError(path, name, err) {
  viewerPath = path;
  setModal('viewer', true);
  $('viewer-backdrop').hidden = false;
  $('viewer-name').textContent = name;
  $('viewer-content').textContent = 'Could not open in the default app: ' + err;
}

async function openViewer(path, name) {
  // Hand binary-by-nature formats to their real application straight away.
  if (NATIVE_EXT.test(name)) {
    const err = await openNative(path);
    if (!err) return;
    // Falling through shows the reason inside the viewer rather than silently
    // doing nothing when Windows has no association for the type.
    showViewerError(path, name, err);
    return;
  }
  viewerPath = path;
  setModal('viewer', true);
  $('viewer-backdrop').hidden = false;
  $('viewer-name').textContent = name;
  $('viewer-content').textContent = 'Loading...';
  // The viewer is up and the portal hidden behind it, so a read that rejects
  // must still leave the viewer saying something it can be closed from.
  let r;
  try { r = (await window.cockpit.fsRead(path)) || {}; } catch (err) { r = { error: (err && err.message) || 'the file could not be read' }; }
  if (r.text != null) $('viewer-content').textContent = r.text;
  else if (r.binary) $('viewer-content').textContent = `(binary file, ${fmtSize(r.size)}) - use Open to view it in its own application.`;
  else if (r.tooBig) $('viewer-content').textContent = `(file too large to preview, ${fmtSize(r.size)}) - use Open to view it in its own application.`;
  else $('viewer-content').textContent = 'Could not open: ' + (r.error || 'unknown error');
}
function closeViewer() {
  if ($('viewer-backdrop').hidden) return;
  $('viewer-backdrop').hidden = true;
  setModal('viewer', false);
}

// ---- chrome measurement ----------------------------------------------------
// ---- chat width --------------------------------------------------------------
// The chat's left edge (#asst-edge) widens or narrows the panel. chatWidth is
// the width the operator chose, and what is saved (src/chat-width.js); the
// width drawn is that one kept inside the window as it is now, so the portal
// always keeps CHAT_KEEP_PORTAL of its own, and a window made small and then
// large again gets the chat back at the width chosen. Main window only: the
// popped-out assistant is a window of its own size.
const CHAT_MIN_W = 320;
const CHAT_MAX_W = 1600;
const CHAT_DEF_W = 400;
const CHAT_KEEP_PORTAL = 360;
let chatWidth = CHAT_DEF_W;
let chatPrefsLoaded = false;
let chatDrawn = 0;

// The width drawn for px, in a window winW wide whose Files panel takes
// filesW. Never under CHAT_MIN_W, even in a window that leaves less.
function chatClampW(px, winW, filesW) {
  const room = winW > 0 ? winW - (filesW || 0) - CHAT_KEEP_PORTAL : CHAT_MAX_W;
  const max = Math.max(CHAT_MIN_W, Math.min(CHAT_MAX_W, room));
  return Math.max(CHAT_MIN_W, Math.min(max, Math.round(Number(px) || CHAT_DEF_W)));
}

function chatFilesW() {
  const files = $('files');
  return files && !files.hidden ? Math.round(files.getBoundingClientRect().width) : 0;
}

// Draws the chosen width as it fits now: on every chrome report, so a window
// resize or the Files panel opening keeps the portal its share. Nothing is
// written when the width drawn is already right.
function chatApplyWidth() {
  if (POPOUT) return;
  if (!chatPrefsLoaded && state && state.assistantPanel) {
    chatPrefsLoaded = true;
    chatWidth = Math.max(CHAT_MIN_W, Math.min(CHAT_MAX_W, Math.round(Number(state.assistantPanel.width) || CHAT_DEF_W)));
  }
  const w = chatClampW(chatWidth, Number(window.innerWidth) || 0, chatFilesW());
  if (w === chatDrawn) return;
  chatDrawn = w;
  document.documentElement.style.setProperty('--panel-w', w + 'px');
}

function chatSetWidth(px) {
  chatWidth = chatClampW(px, Number(window.innerWidth) || 0, chatFilesW());
  chatApplyWidth();
}

function chatSavePrefs() {
  try {
    Promise.resolve(window.cockpit.assistantWidthSet(chatWidth)).catch(() => {});
  } catch { /* a preference that cannot be saved is not worth a fault */ }
}

// A drag of the edge in progress: { x, w, pointerId }, or null.
let chatDrag = null;

// Ends a drag however it ends: let go, cancelled, the pointer capture lost, or
// the chat closed under it. The portal view comes back already laid out
// against the new width, and the width is saved; ending one that is not
// running does nothing.
function chatEndDrag() {
  if (!chatDrag) return;
  const { pointerId } = chatDrag;
  chatDrag = null;
  try { $('asst-edge').releasePointerCapture(pointerId); } catch { /* already released */ }
  document.body.classList.remove('resizing-ew');
  reportChrome();
  setModal('asstResize', false);
  chatSavePrefs();
}

if (!POPOUT) {
  // Drag left for a wider chat, right for a narrower one, double-click for
  // the default. The portal view is hidden while the edge is dragged, as
  // under any overlay: it is a native layer above this page, and a pointer
  // that ran onto it would leave the drag behind (as the terminal panel's
  // handle does).
  const edge = $('asst-edge');
  edge.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    chatDrag = { x: e.clientX, w: chatDrawn || chatClampW(chatWidth, Number(window.innerWidth) || 0, chatFilesW()), pointerId: e.pointerId };
    try { edge.setPointerCapture(e.pointerId); } catch { /* the drag still works without it */ }
    document.body.classList.add('resizing-ew');
    setModal('asstResize', true);
    e.preventDefault();
  });
  edge.addEventListener('pointermove', (e) => {
    if (!chatDrag) return;
    // Dragging LEFT is a smaller clientX and a wider chat.
    chatSetWidth(chatDrag.w + (chatDrag.x - e.clientX));
  });
  edge.addEventListener('pointerup', chatEndDrag);
  edge.addEventListener('pointercancel', chatEndDrag);
  edge.addEventListener('lostpointercapture', chatEndDrag);
  edge.addEventListener('dblclick', () => {
    chatSetWidth(CHAT_DEF_W);
    reportChrome();
    chatSavePrefs();
  });
}

// Main reserves space for the chrome when it positions the native portal views,
// and it did that from constants - 92 for the banner, 400 and 320 for the
// panels - that had to agree with the CSS by hand. They cannot be kept in step:
// a border, a box-sizing rule, or anything DPI does to the units moves the
// painted edge while the reservation stays put. The view then creeps over the
// chrome and silently eats clicks on whatever sits nearest that edge, while the
// control still LOOKS painted and still answers elementFromPoint. Measure the
// real thing and tell main, so there is nothing left to drift.
let lastChrome = '';
function reportChrome() {
  if (POPOUT) return; // no portal views under this window
  const banner = $('banner');
  if (!banner) return;
  // The chat's width first, fitted to the window and the Files panel as they
  // are now, so what is measured below is what is drawn.
  chatApplyWidth();
  const asst = $('assistant');
  const files = $('files');
  const w = (el) => (el && !el.hidden ? Math.round(el.getBoundingClientRect().width) : 0);
  const h = (el) => (el && !el.hidden ? Math.round(el.getBoundingClientRect().height) : 0);
  const m = {
    bannerH: Math.round(banner.getBoundingClientRect().bottom),
    panelW: w(asst),
    filesW: w(files),
    // The terminal panel under the blades: main keeps the portal view above it.
    termH: h($('term-panel')),
  };
  if (!m.bannerH) return; // not laid out yet
  const sig = `${m.bannerH}|${m.panelW}|${m.filesW}|${m.termH}`;
  if (sig === lastChrome) return; // only on change; render() runs constantly
  lastChrome = sig;
  window.cockpit.chromeMetrics(m);
}
window.addEventListener('resize', reportChrome);

// ---- composer height -------------------------------------------------------
// It was two rows, fixed, with no auto-grow and no handle, so anything longer
// than a sentence was typed into a slot you could not read back. The divider
// above it is the handle: drag up for more room, down for less, double-click to
// reset. The choice is remembered per machine.
const ASST_MIN_H = 44;   // one line plus the padding
const ASST_MAX_H = 460;
const ASST_DEF_H = 104;  // about four lines, which is what the old two lacked

// Pure, so the clamping is testable without a layout. The panel bound matters:
// without it a determined drag hands the composer the whole panel and leaves no
// conversation to read, with the handle pushed off the top.
function clampComposerH(px, panelH) {
  const room = Number.isFinite(panelH) && panelH > 0 ? Math.round(panelH * 0.6) : ASST_MAX_H;
  const max = Math.max(ASST_MIN_H, Math.min(ASST_MAX_H, room));
  return Math.max(ASST_MIN_H, Math.min(max, Math.round(Number(px) || 0)));
}

function setComposerHeight(px) {
  const panel = $('assistant');
  const h = clampComposerH(px, panel ? panel.getBoundingClientRect().height : 0);
  $('asst-input').style.height = h + 'px';
  // A per-viewer convenience, so localStorage rather than the store: it is not
  // worth an IPC round trip and it must never be able to fail a save.
  try { localStorage.setItem('asstInputH', String(h)); } catch {}
  return h;
}

{
  const grip = $('asst-grip');
  const input = $('asst-input');
  let saved = 0;
  try { saved = Number(localStorage.getItem('asstInputH')) || 0; } catch {}
  setComposerHeight(saved || ASST_DEF_H);

  let startY = 0;
  let startH = 0;
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    startY = e.clientY;
    startH = input.getBoundingClientRect().height;
    grip.setPointerCapture(e.pointerId);
    document.body.classList.add('resizing-ns');
    // Or the drag selects text in the transcript behind it.
    e.preventDefault();
  });
  grip.addEventListener('pointermove', (e) => {
    if (!grip.hasPointerCapture(e.pointerId)) return;
    // Dragging UP is a smaller clientY and a taller box.
    setComposerHeight(startH + (startY - e.clientY));
  });
  const endDrag = (e) => {
    if (grip.hasPointerCapture(e.pointerId)) grip.releasePointerCapture(e.pointerId);
    document.body.classList.remove('resizing-ns');
  };
  grip.addEventListener('pointerup', endDrag);
  grip.addEventListener('pointercancel', endDrag);
  // The way back from a drag that swallowed the panel.
  grip.addEventListener('dblclick', () => setComposerHeight(ASST_DEF_H));
}

onPress($('files-toggle'), toggleFiles);
onPress($('files-close'), toggleFiles);
// The panel is redrawn from main either way, so a pick that failed shows what is
// really there; the rejection itself is logged by core.js's reporter.
$('files-add').addEventListener('click', async () => {
  try { await window.cockpit.assistantAddContext(); } finally { loadFilesPanel(); }
});
$('viewer-close').addEventListener('click', closeViewer);
$('viewer-backdrop').addEventListener('click', (e) => { if (e.target.id === 'viewer-backdrop') closeViewer(); });
$('viewer-copy').addEventListener('click', () => window.cockpit.copyText($('viewer-content').textContent || ''));
$('viewer-reveal').addEventListener('click', () => { if (viewerPath) window.cockpit.fsReveal(viewerPath); });
$('viewer-open').addEventListener('click', async () => {
  if (!viewerPath) return;
  const err = await openNative(viewerPath);
  if (err) $('viewer-content').textContent = 'Could not open in the default app: ' + err;
});

// The chip is the control as well as the readout, and the control is now a
// small menu: check for updates, what changed in this build, and the full
// patch history. When a build is downloaded and waiting, Restart is the first
// item in that menu, carries the same amber as the chip, and is focused the
// moment the menu opens - so applying an update is still one keystroke and
// still the obvious thing to do, which is the one behaviour here that must
// not regress. The notice card below keeps its own one-click Restart too.
$('update-chip').addEventListener('click', () => {
  if ($('update-pop').hidden) openUpdatePop(); else closeUpdatePop();
});
$('up-restart').addEventListener('click', () => { closeUpdatePop(); window.cockpit.updateRestart(); });
// A check while one is already running is dropped by main rather than queued.
$('up-check').addEventListener('click', () => { closeUpdatePop(); window.cockpit.updateCheck(); });
$('up-whatsnew').addEventListener('click', openWhatsNew);
$('up-history').addEventListener('click', openPatchHistory);
// The backdrop is shared with the profile popover; each close is a no-op when
// its own popover is already down.
$('pop-backdrop').addEventListener('click', closeUpdatePop);
$('pop-backdrop').addEventListener('click', closeMorePop);
$('pn-backdrop').addEventListener('click', closePatchNotes);
$('pn-close').addEventListener('click', closePatchNotes);
// The first-open card. Both ways out record that this build has been seen, so
// it never appears twice for the same version; "All patch notes" also opens
// the history, because "what else did I miss" is the next question.
$('patch-card-ok').addEventListener('click', pnMarkSeen);
$('patch-card-close').addEventListener('click', pnMarkSeen);
$('patch-card-all').addEventListener('click', () => { pnMarkSeen(); openPatchHistory(); });
$('update-notice-restart').addEventListener('click', () => window.cockpit.updateRestart());
// Dismissing clears the ask in main, not here: the chip stays, and the update
// still installs on the next quit if the operator never comes back to it.
$('update-notice-later').addEventListener('click', () => window.cockpit.updateDismiss());

$('tk-search').addEventListener('input', (e) => renderTicketBoard(e.target.value));
$('tk-back').addEventListener('click', closeTicketDetail);
$('tk-scheduler-enable').addEventListener('change', (e) => window.cockpit.schedulerEnable(e.target.checked));
$('tk-drift-run').addEventListener('click', async () => {
  if (driftRunning) return; // several tenants of Graph reads; one at a time
  driftRunning = true;
  const btn = $('tk-drift-run');
  btn.disabled = true;
  const note = $('tk-drift-note');
  if (note) note.textContent = 'Reading every tenant...';
  try {
    renderDrift(await window.cockpit.driftRun());
  } catch (err) {
    if (note) note.textContent = 'Drift check failed: ' + (err && err.message ? err.message : err);
  } finally {
    driftRunning = false;
    btn.disabled = false;
  }
});
// After finishing sign-in in the external console, returning to the app refreshes status.
// Returning from Outlook also re-reads the Dashboard calendar, so a change made
// over there shows here without waiting for the next poll.
window.addEventListener('focus', () => { if (state) refreshAccounts(); calWake(); });
document.addEventListener('visibilitychange', calWake);

let lastProfileId = null;
let lastPlaybookMode = false;
window.cockpit.onState((s) => {
  state = s;
  applyAssistantSettings(s);
  // An open profile dialog follows whether this PC can encrypt (see
  // renderVaultFields); a closed one reads it again when it next opens.
  if (modalCtx && !$('modal-backdrop').hidden) renderVaultFields();
  const profileChanged = state.profile.id !== lastProfileId;
  lastProfileId = state.profile.id;
  // A profile counts as used while it is the one at work: not for the Mailboxes
  // workspace, and not while the Dashboard or a Center is showing, when state.profile is
  // only the tenant that was last on screen and "previous profile" would be wrong.
  if (!POPOUT && !state.profile.kind && !(state.dashboardMode || state.ticketMode || state.playbookMode || state.emailMode)) noteRecentProfile(state.profile.id);
  // The engine belongs to the profile too, read on EVERY push so a change made
  // in the other window is followed here. Do this FIRST: the conversation load
  // further down reads the select, so setting it here is what makes the
  // profile open on its own engine and its own transcript.
  const engineMoved = applyProfileEngine(state.profile.id);
  // The model and account are per profile: redrawn now, not later in this
  // push, so nothing below reads the previous profile's values.
  if (!engineMoved) renderAccountSelect();
  if (engineMoved && !profileChanged && asstOpen && activePid === state.profile.id) {
    showConvo(state.profile.id);
    loadHistory(state.profile.id);
  }
  if (profileChanged) {
    lastCatSig = null; // catalog belongs to the new profile/cloud
    clearPlaybook(); // a selected playbook belongs to the profile it was picked in
    // Attachments are copied into the ACTIVE profile's workspace on send, so a
    // pending one must never follow the user into a different tenant.
    if (pendingAttach.length) { pendingAttach = []; renderAttachments(); }
    // The agreement shown is the incoming profile's, read from main rather
    // than trusted from whatever this window last heard about it.
    lowriskFetch(state.profile.id);
  }
  render();
  renderLowrisk();
  // Main owns whether the dock is open: it closes while the assistant is in its
  // own window and reopens when that window closes. Without following it here
  // the main window kept showing a stale, dead panel beside the popout.
  if (!POPOUT && !!state.assistantOpen !== asstOpen) {
    asstOpen = !!state.assistantOpen;
    $('assistant').hidden = !asstOpen;
    $('assistant-toggle').classList.toggle('on', asstOpen);
    // resync, not load: the dock closes while the assistant is in its own
    // window and reopens when that window closes, so this branch IS the pop-in,
    // and whatever was typed out there is missing from this window's transcript.
    // Not only the profile on screen: every conversation this window holds may
    // have heard a popout run's events without its prompts, and one it never
    // loaded now holds only that fragment. Each is marked stale so the next
    // time it is shown, loadHistory re-reads it through resyncHistory instead
    // of trusting what is drawn here.
    if (asstOpen) {
      for (const c of convos.values()) c.stale = true;
      showConvo(state.profile.id); resyncHistory(state.profile.id); loadContext();
    }
  }
  // Entering the Center surfaces the author agent immediately: the assistant IS
  // half the Playbook Center, so it opens with the workspace.
  if (!POPOUT && !state.assistantPoppedOut && state.playbookMode && !lastPlaybookMode && !asstOpen) toggleAssistant();
  lastPlaybookMode = !!state.playbookMode;
  renderAccountSelect();
  if (asstOpen) {
    if (state.profile.id !== activePid) { showConvo(state.profile.id); loadHistory(state.profile.id); loadContext(); }
    $('asst-scope').textContent = asstScopeText();
    renderAsstWelcome();
  }
  // A queue whose run finished while another profile was active drains here on
  // return (drainQueue guards on missing convo, empty queue, and busy).
  drainQueue(state.profile.id);
  if (filesOpen && state.profile.id !== filesProfile) loadFilesPanel();
});
// The portal asked for may have been picked in the popped-out window's palette
// while the favorites editor is up here. Both dialogs sit at the same level and
// the editor comes later in the page, so it would cover the tenant dialog while
// that dialog held the keyboard, and Enter would save a tenant name nobody
// could see. The editor gives way: the operator has just asked for the portal.
// The tenant dialog's claim on the page is made before the editor lets go of
// its own, so the portal view stays hidden through the swap rather than being
// shown for a moment between the two.
window.cockpit.onNeedTenant((info) => {
  if (favEditor) {
    setModal('editModal', true);
    closeFavEditor(true);
  }
  openModal({ mode: 'tenant', ...info });
});

// Popout bootstrap: strip the window down to the assistant and open it, since
// there is nothing else in this window to toggle it from.
if (POPOUT) {
  document.body.classList.add('popout');
  asstOpen = true;
  $('assistant').hidden = false;
  $('asst-popout').hidden = true; // already out
  $('asst-popin').hidden = false;
  $('asst-close').hidden = true; // closing the window is how you leave
  $('asst-notes').hidden = true; // main answers the notes channels from the main window only
}

window.cockpit.getState().then((s) => {
  state = s;
  applyAssistantSettings(s);
  if (state && state.profile && !applyProfileEngine(state.profile.id)) renderAccountSelect();
  render();
  renderAccountSelect();
  renderLowrisk();
  if (state && state.profile) lowriskFetch(state.profile.id);
  // Summaries waiting on other tenant profiles, so this window can mark them.
  for (const p of (state && Array.isArray(state.profiles)) ? state.profiles : []) {
    if (p && p.id && p.id !== state.profile.id) lowriskFetch(p.id);
  }
  if (POPOUT) {
    $('asst-scope').textContent = asstScopeText();
    renderAsstWelcome();
    showConvo(state.profile.id);
    loadHistory(state.profile.id);
    loadContext();
    $('asst-input').focus();
  }
}).catch((err) => {
  // The first state, or the first render of it, failed: the window would
  // otherwise stay blank with nothing on screen. core.js reports nothing for a
  // rejection caught here, so it is logged, and one fixed line says where.
  try { window.cockpit.logError({ where: POPOUT ? 'assistant window' : 'main window', message: 'first load failed: ' + ((err && err.message) || err), stack: err && err.stack }); } catch {}
  const note = document.createElement('p');
  note.setAttribute('role', 'alert');
  note.textContent = 'The app could not load its state. Restart it; details are in flightdeck-errors.log.';
  Object.assign(note.style, { position: 'fixed', left: '16px', right: '16px', top: '48px', margin: '0', padding: '12px', background: '#3a1d1d', color: '#f3d6d6', zIndex: '9999', borderRadius: '6px' });
  document.body.appendChild(note);
});
