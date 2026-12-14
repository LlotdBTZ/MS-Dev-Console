// Reclaiming background portal renderers.
//
// THE PROBLEM THIS EXISTS FOR. Every open portal tab is a full Chromium
// renderer, and until now nothing ever released one: showActiveView() only
// called setVisible(false) on the tabs you were not looking at, and a view was
// destroyed only when you explicitly closed its tab or deleted its profile.
// There was no cap and no idle reclamation anywhere.
//
// For this product that compounds badly. An MSP consultant works several
// tenants a day, each profile has its own session partition, and each portal
// opened in each profile stays resident. Five tenants at six portals is thirty
// live renderers at roughly 100-200 MB each. Nothing leaks in the classic
// sense - every one of those views is legitimately still open - but across a
// multi-day session it walks the machine into commit exhaustion, at which point
// Windows starts refusing allocations and the app appears to crash at random
// while leaving no crash to find.
//
// WHY IT IS SAFE TO EVICT. selectTab() already rebuilds a view for a tab that
// has none, so a tab surviving without its renderer is a path the app already
// supports. The profile's session partition is untouched by eviction, so the
// operator stays signed in and the tab simply reloads when they return to it.
//
// WHAT IS NEVER EVICTED, and why each matters:
//  - The ACTIVE tab of the profile on screen, and of any profile with a run in
//    flight. The assistant drives portals through activeRecFor(profileId), so a
//    background PROFILE can have an agent mid-task in it while the operator
//    looks at a different tenant, and evicting on visibility alone would pull
//    the page out from under that run. See protectedKeys below.
//    An active tab is NOT protected merely for having been visited: that rule
//    kept one renderer per profile opened, for the whole session, outside
//    MAX_VIEWS, which is precisely the commit exhaustion described above.
//  - Anything still loading. Reclaiming a half-loaded page wastes the fetch and
//    can land mid-redirect through a sign-in flow.
//  - Anything used inside the idle window, where "used" counts assistant
//    operations, not just the operator clicking.
'use strict';

// Tightened in 3.7.16 from 30 minutes and 8 views, which held ~1-1.6 GB of
// renderers. The idle window now counts from when a tab was put away (see
// showActiveView in main.js), so 15 minutes is a quarter-hour genuinely
// unlooked-at, not a quarter-hour since it was opened. The cost is a reload
// (a few seconds) when the operator returns to a reclaimed tab; main.js counts
// reclaimed tabs and the ones reopened into flightdeck-perf.log, so these
// numbers can be checked against real use rather than guessed again.
const IDLE_MS = 15 * 60 * 1000; // a tab put away a quarter of an hour ago is background
const MAX_VIEWS = 5;            // ~0.5-1 GB of renderers; the burst ceiling

// Which profiles' active tabs are protected from eviction. Pure, so the rule
// can be tested without a window.
//
// `profiles` are { id, active } (active = the profile's active tid, or falsy).
// `onScreenId` is the profile the operator is looking at. `isBusy(id)` says
// whether a run is in flight for that profile; anything it cannot answer must
// count as busy, because evicting a page an agent is driving is worse than
// keeping a page nobody needs. `keyOf(id, tid)` builds the view key.
//
// Being visited is deliberately NOT protection: see reapViews in main.js.
function protectedKeys(profiles, { onScreenId = null, isBusy = () => true, keyOf } = {}) {
  const out = new Set();
  for (const p of Array.isArray(profiles) ? profiles : []) {
    if (!p || !p.id || !p.active) continue;
    let busy = true;
    try { busy = !!isBusy(p.id); } catch { busy = true; }
    if (busy || p.id === onScreenId) out.add(keyOf(p.id, p.active));
  }
  return out;
}

// Decide which views to release. Pure: takes plain records, returns keys.
//
// `views` are { key, lastUsed, loading, isProfileActive }. `now` is injected so
// the sweep is testable without waiting out the idle window.
function pickEvictions(views, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const idleMs = Number.isFinite(opts.idleMs) && opts.idleMs > 0 ? opts.idleMs : IDLE_MS;
  const maxViews = Number.isFinite(opts.maxViews) && opts.maxViews > 0 ? opts.maxViews : MAX_VIEWS;

  const list = (Array.isArray(views) ? views : []).filter((v) => v && v.key);

  // Protected for the reasons in the header. Note this is a property of the
  // view, not of the sweep: a protected view is never a candidate, no matter
  // how far over the cap we are. Freeing memory is not worth breaking a run.
  const evictable = list.filter((v) => !v.isProfileActive && !v.loading);
  const age = (v) => now - (Number.isFinite(v.lastUsed) ? v.lastUsed : 0);

  // Oldest first, so both rules below release the least useful view available.
  const byAge = [...evictable].sort((a, b) => age(b) - age(a));

  const out = new Set();

  // Rule 1, the steady state: anything nobody has touched for the idle window.
  for (const v of byAge) if (age(v) >= idleMs) out.add(v.key);

  // Rule 2, the burst ceiling: even inside the idle window, do not sit above
  // the cap. Someone who opens twelve portals in ten minutes is the case that
  // exhausts commit fastest, and rule 1 would not touch any of them.
  let live = list.length - out.size;
  for (const v of byAge) {
    if (live <= maxViews) break;
    if (out.has(v.key)) continue;
    out.add(v.key);
    live--;
  }

  return [...out];
}

/**
 * Records a layout pass for one view: whether it is on screen now. A view is
 * in use while it is shown AND at the moment it is put away, so the idle window
 * starts when the operator stopped looking at it. Stamping only on show made a
 * tab worked in for 40 minutes look 40 minutes idle the moment it was hidden.
 * Mutates rec ({ lastUsed, shown }); returns it.
 */
function noteShown(rec, visible, now = Date.now()) {
  if (visible || rec.shown) rec.lastUsed = now;
  rec.shown = !!visible;
  return rec;
}

module.exports = { pickEvictions, protectedKeys, noteShown, IDLE_MS, MAX_VIEWS };
