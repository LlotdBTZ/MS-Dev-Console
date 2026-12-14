'use strict';
// The operator's task tracker on the Dashboard (TASKS.md, src/tasks.js).
//
// One of the renderer scripts index.html loads in order (core.js first,
// app.js last). They are classic scripts sharing one global scope, so a name
// declared at the top of one is visible in the others. Code that runs while
// this file loads may only use names from this file or one loaded before it;
// functions called later, from events and state pushes, may use any.

// ---- the operator's task tracker (TASKS.md, src/tasks.js) ----
// Drawn above the tickets, from main's view of the file. Redrawn only when the
// file changes or the operator acts, never on a state push, so a click is not
// lost to a rebuild. Titles start hidden, like meeting subjects: this list
// spans every client, and the Dashboard may be on screen during a share.
let tasksBoard = null;
let tasksLoaded = false;
let tasksShown = false;
let tasksReadAt = null; // when TASKS.md was last read, shown beside the date
let tasksMode = 'today'; // or 'projects'
let tasksFilter = null; // 'overdue' | 'today' | 'week' | 'new', from the count chips
// While a filter is on, every matching card starts open; these are the ones
// the operator closed since. Cleared whenever the filter changes.
const ttFilterClosed = new Set();
const ttProjectOpen = new Set(); // keys of expanded project cards
const TT_ARCHIVE_PAGE = 25;
let tasksArchiveShown = false;
let tasksArchiveLimit = TT_ARCHIVE_PAGE;
let tasksBusy = false;
let tasksError = '';

async function tasksRefresh() {
  if (POPOUT) return;
  try {
    tasksBoard = await window.cockpit.tasksView();
    tasksReadAt = new Date();
  } catch (err) {
    tasksBoard = { ok: false, configured: true, error: (err && err.message) || String(err) };
  }
  renderDashboardTasks();
}

async function tasksDo(fn) {
  if (tasksBusy) return;
  tasksBusy = true;
  tasksError = '';
  try {
    const r = await fn();
    if (r && r.ok === false && r.error) tasksError = r.error;
    if (r && r.columns) tasksBoard = r;
  } catch (err) {
    tasksError = (err && err.message) || String(err);
  } finally {
    tasksBusy = false;
  }
  await tasksRefresh();
}

function tasksAct(req) {
  return tasksDo(() => window.cockpit.tasksAct({ ...req, hash: tasksBoard && tasksBoard.hash }));
}

// Where new, untriaged work lands. The refresh job's rule calls it Unassigned;
// the tracker itself uses New.
const TT_TRIAGE_RE = /^(new|unassigned|inbox|triage)\b/;
const TT_NOT_CLIENT = new Set(['internal', 'training', 'qc', 'cui', 'review', 'teams', 'likely-done']);
const ttSlug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
function ttFriendly(d) {
  const dt = new Date(d.length <= 10 ? d + 'T00:00' : d);
  return Number.isNaN(dt.getTime()) ? d : dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
function ttIso(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
// calendar.json times are UTC written without the Z (the board's calLocal).
function ttUtc(iso) {
  const s = String(iso || '');
  return new Date(/(Z|[+-]\d\d:?\d\d)$/.test(s) ? s : s + 'Z');
}
// The board's time format: 9am, 2:30pm.
function ttTime(d) {
  let h = d.getHours();
  const m = d.getMinutes();
  const ap = h >= 12 ? 'pm' : 'am';
  h = h % 12 || 12;
  return m ? `${h}:${String(m).padStart(2, '0')}${ap}` : `${h}${ap}`;
}
function ttPriRank(p) {
  const m = /^P([1-4])$/.exec(p || '');
  return m ? +m[1] : 9;
}

// The Today view of the operator's own board (Dashboard.html beside TASKS.md),
// drawn the same way: the date and a few counts, then the open tasks in
// buckets (each task once, in the first bucket it fits) beside today's
// meetings from calendar.json; or, in Projects mode, a card per client and
// project.
function renderDashboardTasks() {
  const el = $('dash-tasks');
  if (!el || POPOUT) return;
  el.textContent = '';
  const b = tasksBoard;
  // The tickets (Priorities) live inside this view: beside the meetings in
  // Today, as cards in Projects, and below whatever this shows when there is
  // no tracker to lay them out with. Moved here, not rebuilt; then
  // renderDashboardSide redraws them only if what they show changed (a
  // Today/Projects switch turns them into cards, for one).
  const placeTickets = (host) => {
    const tk = dashTicketsNode();
    if (tk) host.appendChild(tk);
    renderDashboardSide();
  };
  const mk = elem;
  const btn = (label, title, onClick) => {
    const x = mk('button', 'tt-btn', label);
    if (title) x.title = title;
    x.addEventListener('click', onClick);
    return x;
  };
  const badge = (text, cls) => mk('span', 'tt-badge' + (cls ? ' ' + cls : ''), text);

  const now = new Date();
  const today = ttIso(now);
  const head = mk('div', 'tt-today-head');
  const dateLine = mk('div', 'tt-today-date', now.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' }));
  if (tasksReadAt) {
    const read = mk('span', 'tt-read-at', 'updated ' + tasksReadAt.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' }));
    read.title = 'When TASKS.md was last read. Ctrl+R, F5 or the reload button reads it again.';
    dateLine.appendChild(read);
  }
  head.appendChild(dateLine);
  const stats = mk('div', 'tt-today-stats');
  head.appendChild(stats);
  el.appendChild(head);

  const controls = () => {
    if (!b || !b.configured) return;
    if (b.ok) stats.appendChild(btn(tasksShown ? 'Hide' : 'Show', tasksShown ? 'Hide task titles and meetings' : 'Show task titles and meetings', () => { tasksShown = !tasksShown; renderDashboardTasks(); }));
    stats.appendChild(btn(b.hasBoard ? 'Board' : 'Open', b.hasBoard ? 'Open your full task board (Dashboard.html)' : 'Open TASKS.md', () => tasksDo(() => window.cockpit.tasksOpen())));
    stats.appendChild(btn('...', 'Choose a different TASKS.md (' + (b.file || '') + ')', () => tasksDo(() => window.cockpit.tasksChoose())));
    // Disconnecting only forgets where the file is: TASKS.md itself is not
    // touched, and choosing it again puts everything back. Until then the
    // assistants have no task tools, so it is asked about rather than done on
    // a stray click.
    stats.appendChild(btn('Disconnect', 'Stop showing this TASKS.md here. The file is not changed.', () => {
      if (!confirm('Disconnect your TASKS.md?\n\nThe file is not changed. Your tasks leave the Dashboard and the assistants stop seeing them until you choose the file again.')) return;
      tasksDo(() => window.cockpit.tasksForget());
    }));
  };

  if (!b) { el.appendChild(mk('div', 'tt-empty', 'Loading your tasks...')); placeTickets(el); return; }
  if (!b.configured) {
    const p = mk('div', 'tt-panel');
    p.appendChild(mk('div', 'tt-panel-title', 'My tasks'));
    const load = mk('div', 'tt-load', 'Connect your TASKS.md to see your day here and let every assistant log work to it.');
    load.appendChild(btn('Choose TASKS.md', '', () => tasksDo(() => window.cockpit.tasksChoose())));
    p.appendChild(load);
    el.appendChild(p);
    if (tasksError) el.appendChild(mk('div', 'tt-err', tasksError));
    placeTickets(el);
    return;
  }
  if (!b.ok) {
    controls();
    el.appendChild(mk('div', 'tt-err', b.error || 'The task tracker could not be read.'));
    placeTickets(el);
    return;
  }

  // The pool: every unchecked task in an open column.
  const pool = [];
  for (const col of b.columns) {
    if (col.closed) continue;
    const slug = ttSlug(col.name);
    for (const t of col.tasks) {
      if (t.checked) continue;
      const tags = t.tags.map((g) => g.replace(/^#/, ''));
      pool.push({ ...t, tags, colName: col.name, colSlug: slug });
    }
  }
  const wk = new Date(now); wk.setDate(wk.getDate() + 7);
  const weekIso = ttIso(wk);
  const overdue = (t) => !!t.due && t.due < today;
  const smart = (a, c) => (overdue(a) ? 0 : 1) - (overdue(c) ? 0 : 1)
    || ttPriRank(a.pri) - ttPriRank(c.pri)
    || (a.due || '9999-99-99').localeCompare(c.due || '9999-99-99');
  const buckets = [
    { key: 'overdue', title: 'Overdue', danger: true, test: overdue },
    { key: 'today', title: 'Due today', test: (t) => t.due === today },
    { key: 'p1', title: 'P1 priority', test: (t) => t.pri === 'P1' },
    { key: 'doing', title: 'In progress', test: (t) => /^(in-progress|active|doing)$/.test(t.colSlug) },
    { key: 'week', title: 'Due in the next 7 days', test: (t) => t.due && t.due > today && t.due <= weekIso },
    { key: 'likely', title: 'Confirm these are done', test: (t) => t.tags.includes('likely-done') },
    { key: 'waiting', title: 'Waiting on others - follow up', test: (t) => /(waiting|pending|blocked)/.test(t.colSlug) },
  ];
  const used = new Set();
  for (const k of buckets) {
    k.items = pool.filter((t) => !used.has(t) && k.test(t)).sort(smart);
    k.items.forEach((t) => used.add(t));
  }

  // The counts are filters, in Today and Projects alike. Each counts every open
  // task it matches (not what is left after the buckets above take theirs), so
  // the number on the chip is the number the filter shows.
  const filters = [
    { key: 'overdue', title: 'Overdue', label: (n) => `${n} overdue`, cls: 'danger', test: overdue, hideEmpty: true },
    { key: 'today', title: 'Due today', label: (n) => `${n} due today`, test: (t) => t.due === today },
    { key: 'week', title: 'Due this week', label: (n) => `${n} due this week`, test: (t) => !!t.due && t.due > today && t.due <= weekIso },
    { key: 'new', title: 'New to triage', label: (n) => `${n} new to triage`, cls: 'p1', test: (t) => TT_TRIAGE_RE.test(t.colSlug), hideEmpty: true },
  ];
  for (const f of filters) f.items = pool.filter(f.test).sort(smart);
  const active = filters.find((f) => f.key === tasksFilter) || null;
  if (!active) tasksFilter = null;
  for (const f of filters) {
    if (!f.items.length && f.hideEmpty && f !== active) continue;
    const on = f === active;
    const chip = mk('button', 'tt-badge tt-chip' + (f.cls ? ' ' + f.cls : '') + (on ? ' on' : ''), f.label(f.items.length));
    chip.title = on ? 'Clear this filter' : `Show only tasks ${f.title.toLowerCase()}`;
    chip.disabled = !f.items.length && !on;
    chip.addEventListener('click', () => {
      tasksFilter = on ? null : f.key;
      ttFilterClosed.clear();
      renderDashboardTasks();
    });
    stats.appendChild(chip);
  }
  const modes = mk('div', 'tt-seg');
  for (const [key, label, tip] of [['today', 'Today', 'Your open tasks, by what needs you first'], ['projects', 'Projects', 'Every task grouped by client and project, with progress']]) {
    const m = btn(label, tip, () => { if (tasksMode !== key) { tasksMode = key; renderDashboardTasks(); } });
    if (tasksMode === key) m.classList.add('on');
    modes.appendChild(m);
  }
  stats.appendChild(modes);
  const archiveTotal = b.archiveTotal || 0;
  if (archiveTotal) {
    const ab = btn(`Archive (${archiveTotal})`, tasksArchiveShown ? 'Hide your finished tasks' : 'Show your finished tasks, newest first', () => {
      tasksArchiveShown = !tasksArchiveShown;
      tasksArchiveLimit = TT_ARCHIVE_PAGE;
      renderDashboardTasks();
      if (tasksArchiveShown) { const p = $('tt-archive'); if (p) p.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
    });
    if (tasksArchiveShown) ab.classList.add('on');
    stats.appendChild(ab);
  }
  controls();
  if (tasksError) el.appendChild(mk('div', 'tt-err', tasksError));

  const grid = mk('div', 'tt-today-grid');
  const left = mk('div');
  const right = mk('div');
  const clearFilter = () => { tasksFilter = null; ttFilterClosed.clear(); renderDashboardTasks(); };
  if (tasksMode === 'projects') renderProjects(left, pool, b, today, mk, badge, active, btn, clearFilter);
  else if (active) {
    // Filtered: one list of what the chip counts, in place of the buckets.
    const panel = mk('div', 'tt-panel' + (active.key === 'overdue' ? ' danger' : ''));
    const title = mk('div', 'tt-panel-title');
    const right2 = mk('span', 'tt-count');
    right2.append(document.createTextNode(String(active.items.length) + '  '), btn('Clear', 'Show all your buckets again', clearFilter));
    title.append(mk('span', '', active.title), right2);
    panel.appendChild(title);
    if (!active.items.length) panel.appendChild(mk('div', 'tt-empty', 'Nothing here right now.'));
    else if (!tasksShown) panel.appendChild(mk('div', 'tt-empty', 'Hidden - press Show. This list spans every client.'));
    else for (const t of active.items) panel.appendChild(renderTaskRow(t, today, mk, badge));
    left.appendChild(panel);
  } else for (const k of buckets) {
    if (!k.items.length && k.key !== 'today') continue;
    const panel = mk('div', 'tt-panel' + (k.danger ? ' danger' : ''));
    const title = mk('div', 'tt-panel-title');
    title.append(mk('span', '', k.title), mk('span', 'tt-count', String(k.items.length)));
    panel.appendChild(title);
    if (!k.items.length) panel.appendChild(mk('div', 'tt-empty', 'Nothing due today.'));
    else if (!tasksShown) panel.appendChild(mk('div', 'tt-empty', 'Hidden - press Show. This list spans every client.'));
    else for (const t of k.items) panel.appendChild(renderTaskRow(t, today, mk, badge));
    left.appendChild(panel);
  }
  // Both views: in Projects it opens under the cards, above the tickets.
  if (tasksArchiveShown && archiveTotal) left.appendChild(renderArchivePanel(b, today, mk, badge, btn));
  right.appendChild(renderTodayMeetings(b.calendar, now, today, mk));
  grid.append(left, right);
  el.appendChild(grid);
  placeTickets(tasksMode === 'projects' ? left : right);
}

// The Projects view, as the operator's board draws it: every task grouped by
// its client tag plus its "- project:" sub-project, with a progress bar per
// card. A client that has sub-projects is an umbrella (one whose tag stands
// alone on a task with a project), so a task tagged with it and a more
// specific client goes under the specific one. "Not My Task" is left out.
const TT_PROJECT_NON_TAGS = new Set([...TT_NOT_CLIENT, 'done', 'priority', 'p']);
const TT_INTERNAL_TAGS = ['internal', 'training', 'qc'];
function ttClientLabel(key) {
  if (key === '_unsorted') return 'Untagged';
  return key.length <= 3 ? key.toUpperCase() : key.charAt(0).toUpperCase() + key.slice(1);
}
function ttHue(tag) {
  let h = 0;
  for (let i = 0; i < tag.length; i++) h = (h * 31 + tag.charCodeAt(i)) % 9973;
  return h % 360;
}

// `filter` is the active count chip, if any: only the clients and sites with
// open tasks it matches are drawn, opened, listing just those tasks.
function renderProjects(left, pool, b, today, mk, badge, filter, btn, clearFilter) {
  if (!tasksShown) {
    const p = mk('div', 'tt-panel');
    const title = mk('div', 'tt-panel-title');
    title.appendChild(mk('span', '', 'Projects'));
    p.append(title, mk('div', 'tt-empty', 'Hidden - press Show. This list spans every client.'));
    left.appendChild(p);
    return;
  }
  const strip = (tags) => tags.map((g) => g.replace(/^#/, ''));
  let excluded = 0;
  const done = [];
  for (const t of b.archive || []) {
    if (/^not my task\b/i.test(t.column)) { excluded++; continue; }
    done.push({ ...t, tags: strip(t.tags), colName: t.column, isDone: true });
  }
  const open = pool.map((t) => ({ ...t, isDone: false }));
  const all = open.concat(done);

  const clientTags = (t) => t.tags.filter((g) => !TT_PROJECT_NON_TAGS.has(g));
  const umbrella = new Set();
  for (const t of all) { const c = clientTags(t); if (t.project && c.length === 1) umbrella.add(c[0]); }
  const clientKeyFor = (t) => {
    const c = clientTags(t);
    const specific = c.filter((g) => !umbrella.has(g));
    if (specific.length) return specific[0];
    if (c.length) return c[0];
    if (t.tags.some((g) => TT_INTERNAL_TAGS.includes(g))) return 'internal';
    if (t.tags.includes('cui')) return 'cui';
    return '_unsorted';
  };

  const byKey = new Map();
  for (const t of all) {
    const client = clientKeyFor(t);
    const key = t.project ? client + '::' + t.project : client;
    if (!byKey.has(key)) byKey.set(key, { key, client, sub: t.project || '', open: [], done: [] });
    byKey.get(key)[t.isDone ? 'done' : 'open'].push(t);
  }
  const list = [...byKey.values()].map((p) => ({
    ...p,
    likely: p.open.filter((t) => t.tags.includes('likely-done')),
    overdue: p.open.filter((t) => t.due && t.due < today),
    p1: p.open.filter((t) => t.pri === 'P1'),
    nextDue: p.open.filter((t) => t.due && t.due >= today).sort((a, c) => a.due.localeCompare(c.due))[0],
  }));
  // Clients by their total open work, then sub-projects by open count, with
  // the client's own no-project "General" card last.
  const withSubs = new Set(list.filter((p) => p.sub).map((p) => p.client));
  const clientOpen = {};
  for (const p of list) clientOpen[p.client] = (clientOpen[p.client] || 0) + p.open.length;
  list.sort((a, c) => {
    if (a.client !== c.client) {
      if (a.client === '_unsorted') return 1;
      if (c.client === '_unsorted') return -1;
      return (clientOpen[c.client] - clientOpen[a.client]) || a.client.localeCompare(c.client);
    }
    return ((a.sub ? 0 : 1) - (c.sub ? 0 : 1)) || (c.open.length - a.open.length) || a.key.localeCompare(c.key);
  });

  const sum = (f) => list.reduce((n, p) => n + f(p), 0);
  const summary = mk('div', 'tt-proj-summary');
  const part = (n, text) => { const s = mk('span'); if (n != null) s.appendChild(mk('b', '', String(n))); s.appendChild(document.createTextNode(text)); summary.appendChild(s); };
  const clients = new Set(list.map((p) => p.client)).size;
  part(clients, clients === 1 ? ' client' : ' clients');
  part(list.length, ' projects');
  part(sum((p) => p.open.length), ' open tasks');
  const totOver = sum((p) => p.overdue.length);
  if (totOver) part(totOver, ' overdue');
  const totLikely = sum((p) => p.likely.length);
  if (totLikely) part(totLikely, ' flagged likely done');
  if (excluded) part(null, `${excluded} in "Not My Task" not counted`);
  if ((b.archiveTotal || 0) > (b.archive || []).length) part(null, `only the newest ${(b.archive || []).length} finished tasks counted`);
  left.appendChild(summary);

  const sortOpen = (a, c) => (a.tags.includes('likely-done') - c.tags.includes('likely-done'))
    || ttPriRank(a.pri) - ttPriRank(c.pri)
    || (a.due || '9999').localeCompare(c.due || '9999');

  const hits = (p) => (filter ? p.open.filter(filter.test) : p.open);
  const shown = filter ? list.filter((p) => hits(p).length) : list;
  if (filter) {
    const note = mk('div', 'tt-filter-note');
    const n = sum((p) => hits(p).length);
    note.append(
      mk('span', '', `Showing ${filter.title.toLowerCase()}: ${n} ${n === 1 ? 'task' : 'tasks'} in ${shown.length} ${shown.length === 1 ? 'project' : 'projects'}`),
      btn('Clear', 'Show every project again', clearFilter),
    );
    left.appendChild(note);
  }
  const openNow = (key) => (filter ? !ttFilterClosed.has(key) : ttProjectOpen.has(key));

  // One card's head: caret, dot, name, progress bar and badges. `extra` adds
  // to the progress label (a parent's site count).
  const cardHead = (p, label, isOpen, onToggle, extra) => {
    const total = p.open.length + p.done.length;
    const pctDone = total ? Math.round(p.done.length / total * 100) : 0;
    const pctLikely = total ? Math.round(p.likely.length / total * 100) : 0;
    const head = mk('div', 'tt-proj-head');
    head.title = isOpen ? 'Collapse' : 'Expand';
    const name = mk('span', 'tt-proj-name');
    const dot = mk('span', 'tt-proj-dot');
    dot.style.background = p.client === '_unsorted' ? 'var(--tt-muted)' : `hsl(${ttHue(p.client)} 55% 68%)`;
    name.append(dot, document.createTextNode(label));
    const prog = mk('div', 'tt-proj-progress');
    const bar = mk('div', 'tt-proj-bar');
    bar.title = `${p.done.length} done, ${p.likely.length} likely done, ${p.open.length - p.likely.length} open`;
    const segDone = mk('span', 'seg-done'); segDone.style.width = pctDone + '%';
    const segLikely = mk('span', 'seg-likely'); segLikely.style.width = pctLikely + '%';
    bar.append(segDone, segLikely);
    prog.append(bar, mk('span', 'tt-proj-label', `${p.done.length} of ${total} done \u00B7 ${p.open.length} open${extra ? ' \u00B7 ' + extra : ''}`));
    const badges = mk('div', 'tt-row-meta tt-proj-badges');
    if (p.overdue.length) badges.appendChild(badge(`${p.overdue.length} overdue`, 'danger'));
    if (p.p1.length) badges.appendChild(badge(`${p.p1.length} P1`, 'p1'));
    if (p.likely.length) badges.appendChild(badge(`${p.likely.length} likely done`));
    if (p.nextDue) { const nd = badge('next due ' + ttFriendly(p.nextDue.due)); nd.title = p.nextDue.title; badges.appendChild(nd); }
    { const who = mk('div', 'tt-proj-who'); who.append(name, badges); head.append(mk('span', 'tt-proj-caret', '\u25B6'), who, prog); }
    head.addEventListener('click', onToggle);
    return head;
  };
  const toggle = (key) => () => {
    // Under a filter the cards start open, so what is remembered is a close.
    const set = filter ? ttFilterClosed : ttProjectOpen;
    if (set.has(key)) set.delete(key); else set.add(key);
    renderDashboardTasks();
  };

  // A project card: its own tasks, Open then Done; under a filter, only the
  // open tasks the filter matches.
  const projectCard = (p, label) => {
    const isOpen = openNow(p.key);
    const card = mk('div', 'tt-proj' + (isOpen ? ' open' : ''));
    card.appendChild(cardHead(p, label, isOpen, toggle(p.key)));
    if (isOpen) {
      const body = mk('div', 'tt-proj-body');
      const group = (title, items) => {
        if (!items.length) return;
        body.appendChild(mk('div', 'tt-archive-group', `${title} (${items.length})`));
        for (const t of items) body.appendChild(renderProjectRow(t, today, mk, badge));
      };
      if (filter) group(filter.title, hits(p).sort(sortOpen));
      else {
        group('Open', p.open.slice().sort(sortOpen));
        group('Done', p.done);
      }
      card.appendChild(body);
    }
    return card;
  };

  // A client with sub-projects is a parent card holding a card per site, its
  // own no-project "General" work last; a client without them is one card. The
  // list is already in client order, so each client's cards sit together.
  // The parent's bar and badges are the whole client's, filter or not.
  const seen = new Set();
  for (const p of shown) {
    if (!withSubs.has(p.client)) { left.appendChild(projectCard(p, ttClientLabel(p.client))); continue; }
    if (seen.has(p.client)) continue;
    seen.add(p.client);
    const kids = list.filter((x) => x.client === p.client);
    const shownKids = shown.filter((x) => x.client === p.client);
    const merged = (f) => kids.flatMap(f);
    const parent = {
      client: p.client,
      open: merged((x) => x.open),
      done: merged((x) => x.done),
      likely: merged((x) => x.likely),
      overdue: merged((x) => x.overdue),
      p1: merged((x) => x.p1),
      nextDue: kids.map((x) => x.nextDue).filter(Boolean).sort((a, c) => a.due.localeCompare(c.due))[0],
    };
    const key = '\u0000client:' + p.client;
    const isOpen = openNow(key);
    const card = mk('div', 'tt-proj tt-proj-parent' + (isOpen ? ' open' : ''));
    const sites = kids.filter((x) => x.sub).length;
    card.appendChild(cardHead(parent, ttClientLabel(p.client), isOpen, toggle(key), `${sites} ${sites === 1 ? 'site' : 'sites'}`));
    if (isOpen) {
      const body = mk('div', 'tt-proj-children');
      for (const x of shownKids) body.appendChild(projectCard(x, x.sub || 'General'));
      card.appendChild(body);
    }
    left.appendChild(card);
  }
  if (!list.length) left.appendChild(mk('div', 'tt-empty', 'No tasks yet.'));
  else if (!shown.length) left.appendChild(mk('div', 'tt-empty', 'Nothing matches this filter right now.'));
}

function renderProjectRow(t, today, mk, badge) {
  const wrap = mk('div');
  const row = mk('div', 'tt-row tt-proj-row' + (t.isDone ? ' done' : ''));
  const text = mk('div');
  text.appendChild(mk('div', 'tt-row-title', t.title));
  const status = t.working || t.obj;
  if (status && !t.isDone) text.appendChild(mk('div', 'tt-row-status', status));
  const meta = mk('div', 'tt-row-meta');
  meta.appendChild(badge(t.colName));
  if (t.pri) meta.appendChild(badge(t.pri, 'p1'));
  if (t.due) meta.appendChild(badge('due ' + ttFriendly(t.due), !t.isDone && t.due < today ? 'danger' : ''));
  if (t.isDone && t.done) meta.appendChild(badge('closed ' + ttFriendly(t.done.slice(0, 10))));
  const likely = !t.isDone && t.tags.includes('likely-done');
  if (likely) meta.appendChild(badge('likely done'));
  if (t.subtasks.length) meta.appendChild(badge(`${t.subtasks.filter((s) => s.checked).length}/${t.subtasks.length} steps`));
  if (likely) {
    const done = mk('button', 'tt-review-btn confirm', '\u2713 Done');
    done.title = 'Tick it, remove #likely-done and move it to Done';
    done.disabled = tasksBusy;
    done.addEventListener('click', (e) => {
      e.stopPropagation();
      tasksAct({ op: 'complete', line: t.line });
    });
    meta.appendChild(done);
  }
  row.append(text, meta);
  row.title = 'Open this task';
  row.addEventListener('click', () => openTaskEditor(t));
  wrap.appendChild(row);
  return wrap;
}

// Finished work: closed columns (Done, Archived, Cancelled...) and anything
// ticked off where it sits, newest first. A row opens the task editor, so
// finished work can be corrected (or reopened) here too.
function renderArchivePanel(b, today, mk, badge, btn) {
  const all = b.archive || [];
  const total = b.archiveTotal || all.length;
  const panel = mk('div', 'tt-panel archive');
  panel.id = 'tt-archive';
  const title = mk('div', 'tt-panel-title');
  title.append(mk('span', '', 'Archive'), mk('span', 'tt-count', String(total)));
  panel.appendChild(title);
  if (!tasksShown) {
    panel.appendChild(mk('div', 'tt-empty', 'Hidden - press Show. This list spans every client.'));
    return panel;
  }
  const weekAgo = new Date(); weekAgo.setDate(weekAgo.getDate() - 7);
  const weekIso = ttIso(weekAgo);
  const groups = [
    { title: 'Closed today', test: (t) => t.done.slice(0, 10) === today },
    { title: 'Last 7 days', test: (t) => t.done && t.done.slice(0, 10) >= weekIso },
    { title: 'Earlier', test: (t) => !!t.done },
    { title: 'No close date', test: () => true },
  ];
  // Each finished task goes in the first group it fits. "Show more" pages
  // through what main sent (up to its ARCHIVE_MAX); past that, the Board.
  const shown = all.slice(0, tasksArchiveLimit);
  const used = new Set();
  for (const g of groups) {
    const items = shown.filter((t) => !used.has(t) && g.test(t));
    if (!items.length) continue;
    items.forEach((t) => used.add(t));
    panel.appendChild(mk('div', 'tt-archive-group', g.title));
    for (const t of items) panel.appendChild(renderArchiveRow(t, mk, badge));
  }
  const more = Math.min(all.length, total) - shown.length;
  const foot = mk('div', 'tt-archive-foot');
  if (more > 0) {
    foot.appendChild(btn(`Show ${Math.min(more, TT_ARCHIVE_PAGE)} more`, '', () => { tasksArchiveLimit += TT_ARCHIVE_PAGE; renderDashboardTasks(); }));
  }
  if (total > all.length && more <= 0) foot.appendChild(mk('span', '', `The newest ${all.length} are listed here. Open the Board for the rest.`));
  if (foot.childNodes.length) panel.appendChild(foot);
  return panel;
}

function renderArchiveRow(t, mk, badge) {
  const wrap = mk('div');
  const row = mk('div', 'tt-row done');
  const text = mk('div');
  text.appendChild(mk('div', 'tt-row-title', t.title));
  if (t.working || t.obj) text.appendChild(mk('div', 'tt-row-status', t.working || t.obj));
  const meta = mk('div', 'tt-row-meta');
  meta.appendChild(badge(t.column));
  const client = t.tags.map((g) => g.replace(/^#/, '')).find((g) => !TT_NOT_CLIENT.has(g));
  if (t.project) meta.appendChild(badge(t.project));
  else if (client) meta.appendChild(badge(client.charAt(0).toUpperCase() + client.slice(1)));
  if (t.done) meta.appendChild(badge('closed ' + ttFriendly(t.done.slice(0, 10))));
  row.append(text, meta);
  row.title = 'Open this task';
  row.addEventListener('click', () => openTaskEditor({ ...t, colName: t.column }));
  wrap.appendChild(row);
  return wrap;
}

function renderTaskRow(t, today, mk, badge) {
  const wrap = mk('div');
  const row = mk('div', 'tt-row');
  const text = mk('div');
  text.appendChild(mk('div', 'tt-row-title', t.title));
  const status = t.working || t.obj;
  if (status) text.appendChild(mk('div', 'tt-row-status', status));
  const meta = mk('div', 'tt-row-meta');
  meta.appendChild(badge(t.colName));
  const client = t.tags.find((g) => !TT_NOT_CLIENT.has(g));
  if (t.project) meta.appendChild(badge(t.project));
  else if (client) meta.appendChild(badge(client.charAt(0).toUpperCase() + client.slice(1)));
  if (t.pri) meta.appendChild(badge(t.pri, 'p1'));
  if (t.due) meta.appendChild(badge('due ' + ttFriendly(t.due), t.due < today ? 'danger' : ''));
  if (t.tags.includes('likely-done')) {
    const done = mk('button', 'tt-review-btn confirm', '\u2713 Done');
    done.title = 'Tick it, remove #likely-done and move it to Done';
    done.disabled = tasksBusy;
    done.addEventListener('click', (e) => {
      e.stopPropagation();
      tasksAct({ op: 'complete', line: t.line });
    });
    meta.appendChild(done);
  }
  row.append(text, meta);
  row.title = 'Open this task';
  row.addEventListener('click', () => openTaskEditor(t));
  wrap.appendChild(row);
  return wrap;
}
