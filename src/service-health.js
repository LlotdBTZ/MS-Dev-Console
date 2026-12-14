// Microsoft 365 service health for the profile on screen, shown at the top of
// the GCC High home screen: which services are operational, which have an
// issue, and which are down.
//
// WHERE IT COMES FROM. Microsoft's public status page (status.cloud.microsoft)
// has no GCC High data and no per-service list for business Microsoft 365: it
// carries one banner, posted only when the admin center's own Service health
// is unreachable. Per-service status exists only in each tenant's Service
// health, read here from Microsoft Graph (/admin/serviceAnnouncement/
// healthOverviews, on graph.microsoft.us for GCC High) as the profile on
// screen. That needs the ServiceHealth.Read.All delegated permission, which the
// client Flightdeck signs in as does not carry by default; a tenant grants it
// once through the assistant's graph_elevate (a tracked change: a Global
// Administrator consents and it needs a ticket), so this page explains that
// rather than offering a consent button of its own.
//
// Reads are silent only. Drawing the home screen is not asking to sign in, so
// a profile that is signed out is told so instead of being shown a window.
// Answers are kept for CACHE_MS per profile, since the home screen redraws on
// every state push.
//
// The main-process pieces are passed in, so the rules can be tested without
// Electron or a tenant (tests/unit/service-health.test.js).
'use strict';

const CACHE_MS = 5 * 60 * 1000;
const PERMISSION = 'ServiceHealth.Read.All';
const MAX_PAGES = 5;

// Microsoft's serviceHealthStatus values, grouped by what they mean for the
// people using the service (descriptions from the Graph serviceHealthIssue
// reference). Everything not listed, including the values Microsoft marks
// "Reserved for future use" and any added later, counts as an issue under its
// own name: an unfamiliar status is never shown as healthy.
const DOWN = new Set([
  'serviceInterruption', // "affect the ability for users to access the service"
]);
const OPERATIONAL = new Set([
  'serviceOperational', // healthy, no issues identified
  'serviceRestored', // corrective action resolved it
  'verifyingService', // mitigated and verified healthy
  'postIncidentReviewPublished', // a report on a past issue
  'falsePositive', // investigated: healthy and operating as designed
]);
const LABELS = {
  serviceOperational: 'Operational',
  serviceRestored: 'Service restored',
  verifyingService: 'Verifying service',
  postIncidentReviewPublished: 'Post-incident report published',
  falsePositive: 'False positive',
  serviceInterruption: 'Service interruption',
  serviceDegradation: 'Service degradation',
  investigating: 'Investigating',
  restoringService: 'Restoring service',
  extendedRecovery: 'Extended recovery',
  investigationSuspended: 'Investigation suspended',
};

// 'down', 'issue' or 'ok' for one serviceHealthStatus value.
function groupOf(status) {
  const s = String(status || '');
  if (DOWN.has(s)) return 'down';
  if (OPERATIONAL.has(s)) return 'ok';
  return 'issue';
}

// A status value as words: the known ones by name, any other split at its
// capitals so "someNewValue" reads "Some new value".
function labelOf(status) {
  const s = String(status || '');
  if (LABELS[s]) return LABELS[s];
  if (!s) return 'Unknown';
  const words = s.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// healthOverviews items -> { down, issue, ok }, each sorted by service name.
// An item with no service name is dropped rather than drawn as a blank row.
function summarize(items) {
  const out = { down: [], issue: [], ok: [] };
  for (const it of Array.isArray(items) ? items : []) {
    if (!it || typeof it !== 'object') continue;
    const service = String(it.service || '').trim();
    if (!service) continue;
    out[groupOf(it.status)].push({ service, status: String(it.status || ''), label: labelOf(it.status) });
  }
  for (const k of Object.keys(out)) out[k].sort((a, b) => a.service.localeCompare(b.service));
  return out;
}

// The token failures a sign-in would answer: the same codes the calendar
// treats that way (src/calendar.js), a failure graph-auth marks as a window it
// was not allowed to show, and Microsoft's AADSTS50058 ("a silent sign-in
// request was sent but no user is signed in"), which is what a profile that
// was never signed in returns.
const SIGN_IN_CODES = new Set(['interaction_required', 'login_required', 'consent_required', 'invalid_grant', 'wrong-account', 'signed-out']);
function needsSignIn(err, windowDeclined) {
  if (!err) return false;
  if (windowDeclined && windowDeclined(err) === true) return true;
  if (SIGN_IN_CODES.has(err.code)) return true;
  return /AADSTS50058/.test(String(err.message || ''));
}

//   graph           GraphClient: request(profile, method, path, opts)
//   windowDeclined  (err) => whether a token failure was a sign-in the silent
//                   read was not allowed to show
//   now             () => ms, for tests
function createServiceHealth({ graph, windowDeclined, now = () => Date.now() }) {
  const cache = new Map(); // profileId -> { at, result }

  // The answer for one profile: { ok, groups, total, truncated, at } or
  // { ok: false, reason: 'signin' | 'permission' | 'error', message, at }.
  async function read(profile, { refresh = false } = {}) {
    const hit = cache.get(profile.id);
    if (!refresh && hit && now() - hit.at < CACHE_MS) return hit.result;
    let result;
    try {
      const items = [];
      let url = '/admin/serviceAnnouncement/healthOverviews';
      let truncated = false;
      for (let i = 0; i < MAX_PAGES && url; i++) {
        const res = await graph.request(profile, 'GET', url, { allowInteractive: false });
        if (!res || !res.ok) { result = failure(res); break; }
        const j = res.json || {};
        if (Array.isArray(j.value)) items.push(...j.value);
        url = j['@odata.nextLink'] || null;
        if (url && i === MAX_PAGES - 1) truncated = true;
      }
      if (!result) {
        const groups = summarize(items);
        result = { ok: true, groups, total: groups.down.length + groups.issue.length + groups.ok.length, truncated, at: now() };
      }
    } catch (err) {
      result = needsSignIn(err, windowDeclined)
        ? { ok: false, reason: 'signin', at: now() }
        : { ok: false, reason: 'error', message: (err && err.message) || String(err), at: now() };
    }
    cache.set(profile.id, { at: now(), result });
    return result;
  }

  function failure(res) {
    const status = res && res.status;
    if (status === 403) return { ok: false, reason: 'permission', permission: PERMISSION, at: now() };
    if (status === 401) return { ok: false, reason: 'signin', at: now() };
    const e = res && res.json && res.json.error;
    const message = (e && (e.message || e.code)) || (status ? 'HTTP ' + status : 'no answer');
    return { ok: false, reason: 'error', message: String(message).slice(0, 300), at: now() };
  }

  return { read, forget: (profileId) => cache.delete(profileId) };
}

// The one channel the home screen calls. Main window only: the popped-out
// assistant never shows the home screen. Answered only for a GCC High tenant
// profile (not the Mailboxes, Tickets, Playbooks or Dashboard workspaces),
// which is where the section is drawn.
//   activeProfile  () => the profile on screen
//   health         createServiceHealth()
function wireServiceHealthIpc({ ipcMain, fromMainWindow, activeProfile, health }) {
  ipcMain.handle('service-health', async (e, opts) => {
    // Refused like the other main-window channels: in `error`.
    if (!fromMainWindow(e)) return { ok: false, reason: 'refused', error: 'Service health is only shown in the main Microsoft Dev Console window.' };
    const profile = activeProfile();
    if (!profile || profile.kind || profile.cloud !== 'gcchigh') return { ok: false, reason: 'unavailable' };
    const answer = await health.read(profile, { refresh: !!(opts && opts.refresh) });
    return { ...answer, profileId: profile.id };
  });
}

module.exports = { CACHE_MS, PERMISSION, groupOf, labelOf, summarize, createServiceHealth, wireServiceHealthIpc };
