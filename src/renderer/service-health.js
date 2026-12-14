'use strict';
// Microsoft 365 service health at the top of the GCC High home screen: which
// services are down, which have an issue, and which are operational, read from
// the tenant of the profile on screen (src/service-health.js in main, where the
// reasons for that source are). Drawn only for a GCC High tenant profile.
//
// One of the renderer scripts index.html loads in order (core.js first,
// app.js last). They are classic scripts sharing one global scope, so a name
// declared at the top of one is visible in the others. Code that runs while
// this file loads may only use names from this file or one loaded before it;
// functions called later, from events and state pushes, may use any.

const SH_REFRESH_MS = 5 * 60 * 1000;
let shProfileId = null; // whose health is shown
let shResult = null; // the last answer for that profile, with fetchedAt
let shLoading = false;
let shSeq = 0; // so an answer for a profile left behind is dropped
let shOpenOk = false; // the Operational list is folded until opened
let shDrawn = ''; // what was last drawn, so render()'s constant calls cost nothing

// Called from render() whenever the home screen is drawn: the GCC High tenant
// profile on screen, or null to hide the section.
function renderServiceHealth(profile) {
  const box = $('svc-health');
  if (!box) return;
  if (!profile || POPOUT) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  if (profile.id !== shProfileId) {
    shProfileId = profile.id;
    shResult = null;
    shOpenOk = false;
    serviceHealthFetch(false);
  } else if (!shLoading && serviceHealthStale()) {
    serviceHealthFetch(false);
  }
  drawServiceHealth(box, profile);
}

function serviceHealthStale() {
  return !shResult || Date.now() - (shResult.fetchedAt || 0) > SH_REFRESH_MS;
}

async function serviceHealthFetch(refresh) {
  const pid = shProfileId;
  const seq = ++shSeq;
  shLoading = true;
  serviceHealthRedraw();
  let r;
  try {
    r = await window.cockpit.serviceHealth({ refresh: !!refresh });
  } catch (err) {
    r = { ok: false, reason: 'error', message: (err && err.message) || String(err) };
  }
  if (seq !== shSeq || pid !== shProfileId) return;
  if (r && r.profileId && r.profileId !== pid) return;
  shResult = { ...(r || { ok: false, reason: 'error', message: 'no answer' }), fetchedAt: Date.now() };
  shLoading = false;
  serviceHealthRedraw();
}

function serviceHealthRedraw() {
  const box = $('svc-health');
  if (!box || box.hidden || typeof state === 'undefined' || !state || !state.profile) return;
  drawServiceHealth(box, state.profile);
}

function drawServiceHealth(box, profile) {
  const r = shResult;
  const sig = JSON.stringify([profile.id, profile.name, shLoading, shOpenOk, r && r.fetchedAt]);
  if (sig === shDrawn) return;
  shDrawn = sig;
  if (r && r.reason === 'unavailable') { box.hidden = true; return; }
  box.textContent = '';

  const head = elem('div', 'sh-head');
  const titles = elem('div', 'sh-titles');
  titles.append(elem('div', 'sh-title', 'Microsoft 365 service health'), elem('div', 'sh-sub', 'As reported to the GCC High tenant of ' + (profile.name || 'this profile')));
  head.appendChild(titles);
  const side = elem('div', 'sh-side');
  if (r && r.at && r.ok) side.appendChild(elem('span', 'sh-when', 'updated ' + new Date(r.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })));
  const refresh = elem('button', 'btn-ghost sh-refresh', shLoading ? 'Reading...' : 'Refresh');
  refresh.disabled = shLoading;
  refresh.title = 'Read service health again from Microsoft now';
  refresh.addEventListener('click', () => serviceHealthFetch(true));
  side.appendChild(refresh);
  head.appendChild(side);
  box.appendChild(head);

  if (!r) {
    box.appendChild(elem('p', 'sh-note', 'Reading service health...'));
    return;
  }
  if (!r.ok && r.reason === 'permission') {
    box.appendChild(serviceHealthPermissionSteps(r));
    return;
  }
  if (!r.ok) {
    box.appendChild(elem('p', 'sh-note', serviceHealthWhy(r)));
    return;
  }

  const g = r.groups || { down: [], issue: [], ok: [] };
  const counts = elem('div', 'sh-counts');
  const count = (cls, n, word) => {
    const c = elem('span', 'sh-count ' + cls);
    c.append(elem('b', null, String(n)), document.createTextNode(' ' + word));
    return c;
  };
  counts.append(count('sh-down', g.down.length, 'down'), count('sh-issue', g.issue.length, 'with issues'), count('sh-ok', g.ok.length, 'operational'));
  box.appendChild(counts);

  // The status label is left off a plain "Operational" row: in that list it
  // would only repeat the heading. A restored or verifying service keeps it.
  const list = (rows, cls) => {
    const ul = elem('ul', 'sh-list ' + cls);
    for (const row of rows) {
      const li = elem('li');
      const text = elem('span', 'sh-text');
      text.appendChild(elem('span', 'sh-name', row.service));
      if (row.status !== 'serviceOperational') text.appendChild(elem('span', 'sh-label', row.label));
      li.append(elem('span', 'sh-dot'), text);
      ul.appendChild(li);
    }
    return ul;
  };
  if (g.down.length) {
    box.appendChild(elem('div', 'sh-group sh-down', 'Down'));
    box.appendChild(list(g.down, 'sh-down'));
  }
  if (g.issue.length) {
    box.appendChild(elem('div', 'sh-group sh-issue', 'Experiencing issues'));
    box.appendChild(list(g.issue, 'sh-issue'));
  }
  if (!g.down.length && !g.issue.length) {
    box.appendChild(elem('p', 'sh-note sh-allgood', g.ok.length ? 'All ' + g.ok.length + ' services are operational.' : 'Microsoft reported no services for this tenant.'));
  }
  if (g.ok.length) {
    const det = document.createElement('details');
    det.className = 'sh-oklist';
    det.open = shOpenOk;
    det.addEventListener('toggle', () => { shOpenOk = det.open; shDrawn = ''; });
    det.appendChild(elem('summary', null, 'Operational (' + g.ok.length + ')'));
    det.appendChild(list(g.ok, 'sh-ok'));
    box.appendChild(det);
  }
  if (r.truncated) box.appendChild(elem('p', 'sh-note', 'Microsoft returned more services than are shown here.'));
}

// The one-time grant, as steps. Consent is a change to the tenant, so it goes
// through the assistant's graph_elevate and its card and ticket rules rather
// than a button here.
function serviceHealthPermissionSteps(r) {
  const perm = r.permission || 'ServiceHealth.Read.All';
  const wrap = elem('div', 'sh-steps');
  wrap.appendChild(elem('p', 'sh-note sh-lead', 'Service health needs one-time permission for this tenant (' + perm + ').'));
  const ol = elem('ol');
  for (const step of [
    'In the Assistant, ask it to consent ' + perm + ' for service health. Like any change to a tenant, it needs a ticket.',
    'Approve its card. A Global Administrator completes the Microsoft sign-in that opens.',
    'Press Refresh.',
  ]) ol.appendChild(elem('li', null, step));
  wrap.appendChild(ol);
  wrap.appendChild(elem('p', 'sh-note sh-aside', 'Already granted? The signed-in account then needs a role that can read service health: Service Support Administrator or higher.'));
  return wrap;
}

// Why there is no list, in the operator's terms, with what to do about it.
function serviceHealthWhy(r) {
  if (r.reason === 'signin') {
    return 'Sign in to this profile to see its service health: open any portal here and finish the Microsoft sign-in, then press Refresh.';
  }
  return 'Service health could not be read: ' + (r.message || 'no answer from Microsoft') + '. Press Refresh to try again.';
}

// Keeps the section current while it stays on screen; nothing is read while
// it is hidden (another cloud, a portal open, a workspace view) or while the
// window itself is (minimized or fully covered), since each read is a request
// to Microsoft. Shown again, the window reads at once if the list went stale
// meanwhile, rather than up to a minute later.
function serviceHealthTick() {
  if (document.hidden) return;
  const box = $('svc-health');
  const home = $('welcome');
  if (box && !box.hidden && home && !home.hidden && !shLoading && shProfileId && serviceHealthStale()) serviceHealthFetch(false);
}
setInterval(serviceHealthTick, 60 * 1000);
document.addEventListener('visibilitychange', serviceHealthTick);
