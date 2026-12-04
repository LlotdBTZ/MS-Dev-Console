// Fleet drift runs, kept on disk.
//
// A run measures every tenant against one baseline. Held only in the renderer it
// vanishes on navigation: it cannot be compared with last month, cannot be
// handed to a client, and cannot be read back by anything that might reason
// about it. One file per run, newest-first listings, no mutable index: the same
// shape as the ticket repo and the evidence store, for the same reasons.
//
// SECURITY: a run contains data from EVERY tenant at once - organisation names,
// admin counts, licence positions, policy posture. It is exactly as
// cross-tenant as the ticket repo, so it lives under the app's userData rather
// than beside the profile workspaces in Documents, and the file-tool guard
// treats it the same way.
'use strict';
const { createTimestampedStore } = require('./timestamped-store');

const DIR = 'drift';
// Runs are kept in a timestamped store (src/timestamped-store.js): the id is
// the file name, and nothing else may become one. Runs are small, so retention
// is generous: the value of an old run is trend, and a year of weekly runs is
// still only fifty files.
const runs = createTimestampedStore({ dir: DIR, label: 'drift', keep: 100 });
const driftDir = runs.dirOf;
const { save, list, read, latest, prune } = runs;

// ---------------------------------------------------------------------------
// compare
// ---------------------------------------------------------------------------

// What changed between runs.
//
// A single run answers "where is the fleet now". The reason runs are kept on
// disk at all is the other question, the one an operator acts on: what moved
// since last time. A check that has read drift for six months is a backlog
// item; the same check flipping to drift overnight is an incident. Until this
// existed the two were indistinguishable, in the UI and to anything downstream.
//
// Pure: no clock, no filesystem, no app state. Reports go in, a delta comes out.
//
// THREE SUPPRESSIONS. Each is the difference between an alert stream an operator
// reads and one they learn to close:
//
//   1. A profile not present in the earlier run emits nothing. A client
//      onboarded with eight standing failures has not regressed, it has
//      arrived. Filing its backlog as overnight incidents is how the first real
//      regression gets lost in the pile.
//   2. A check not present in the earlier run emits nothing, for the same
//      reason: enabling a check in the baseline is the operator changing the
//      ruler, not the tenant changing its posture.
//   3. A profile that cannot be read collapses to ONE signal. Every check goes
//      unknown when a refresh token expires, so without this a single expired
//      token is fourteen alerts that all say the same thing.

const KNOWN_STATUS = new Set(['ok', 'drift', 'unknown']);
const SEVERITY_RANK = { high: 0, medium: 1, low: 2 };
// Regressions first: an operator reading top-down should hit the thing that
// broke before the thing that got fixed.
const KIND_RANK = { regressed: 0, readable: 1, unreadable: 2, fixed: 3 };
// How far back compareDeep will walk looking for the last readable run of a
// profile. Bounded so a profile unreadable for months costs a fixed amount of
// work rather than the whole retained history.
const MAX_LOOKBACK = 30;

// Profiles are matched on profileId, which survives a rename. Falling back to
// the display name means a report written before profileId existed still
// compares, rather than reading as an entire fleet replaced overnight.
function profileKey(r) {
  return String((r && r.profileId) || (r && r.profile) || '');
}

function indexProfiles(report) {
  const out = new Map();
  const results = report && Array.isArray(report.results) ? report.results : [];
  for (const r of results) {
    const k = profileKey(r);
    if (k && !out.has(k)) out.set(k, r);
  }
  return out;
}

function indexChecks(result) {
  const out = new Map();
  const checks = result && Array.isArray(result.checks) ? result.checks : [];
  for (const c of checks) if (c && c.id) out.set(c.id, c);
  return out;
}

const wasReadable = (r) => !!r && r.signedIn !== false;

// ok -> drift is the transition the product exists for. The other three are
// here because an operator who only ever sees bad news stops believing the
// good news, and because losing sight of a tenant is itself a finding.
function transitionKind(from, to) {
  if (from === to) return null;
  if (to === 'unknown') return 'unreadable';
  if (from === 'unknown') return 'readable';
  if (to === 'drift') return 'regressed';
  if (to === 'ok') return 'fixed';
  return null;
}

// Stable identity for "this check, on this tenant". A regression that flaps
// across several runs must mint one ticket, not one per flap.
function regressionKey(profileId, checkId) {
  return String(profileId || '') + ':' + String(checkId || '');
}

function stampOf(report) {
  if (!report) return null;
  return { id: report.id || null, at: report.at || null };
}

// The per-profile core, shared by both entry points. `was` is whatever earlier
// reading this profile is judged against; the callers differ only in how they
// choose it.
//
// lastKnown, when given, looks further back for one check: the newest earlier
// run in which that check read ok or drift, as { status, check, stamp }, or
// null. compareDeep passes it so a check that was unknown in `was` is judged
// against what it last really read. compare() passes none and keeps its
// adjacent-run meaning.
function profileDelta(was, cur, fromStamp, lastKnown) {
  const row = {
    key: profileKey(cur),
    profileId: cur.profileId || null,
    profile: cur.profile || '',
    tenant: cur.tenant || '',
    org: cur.org || '',
    state: was ? 'compared' : 'new',
    from: was ? fromStamp || null : null,
    signin: null,
    transitions: [],
  };
  if (!was) return row;

  // Suppression 3, in both directions.
  if (wasReadable(was) && !wasReadable(cur)) row.signin = 'lost';
  else if (!wasReadable(was) && wasReadable(cur)) row.signin = 'regained';
  if (!wasReadable(cur) || !wasReadable(was)) return row;

  const before = indexChecks(was);
  for (const [id, c] of indexChecks(cur)) {
    const b = before.get(id);
    if (!b) continue; // Suppression 2.
    if (!KNOWN_STATUS.has(b.status) || !KNOWN_STATUS.has(c.status)) continue;
    const kind = transitionKind(b.status, c.status);
    if (!kind) continue;
    // A check that reads unknown in `was` while the profile itself was
    // readable (one throttled read, or every read failing while the token still
    // minted) says nothing about whether it was failing. What it read before
    // that gap decides whether landing on drift now is news: a standing drift
    // is not, an earlier ok is, and dated to that ok run.
    let known = null;
    if (kind === 'readable' && c.status === 'drift' && typeof lastKnown === 'function') {
      known = lastKnown(id);
    }
    const since = known && known.status === 'ok' ? known : null;
    row.transitions.push({
      check: id,
      title: c.title || id,
      category: c.category || '',
      severity: c.severity || 'medium',
      kind,
      from: b.status,
      to: c.status,
      finding: c.finding || '',
      expected: c.expected || '',
      // Both sides of the reading, so a ticket can say "2 global admins, now
      // 11" rather than only naming the check that moved.
      wasFound: since ? (since.check.found === undefined ? null : since.check.found) : b.found === undefined ? null : b.found,
      found: c.found === undefined ? null : c.found,
      // Only on unknown -> drift. 'ok' or 'drift' is the last status this check
      // read before it became unreadable; null means no known reading at all.
      ...(kind === 'readable' && c.status === 'drift' ? { lastKnown: known ? known.status : null } : {}),
      ...(since ? { knownFrom: since.stamp } : {}),
    });
  }
  row.transitions.sort(
    (a, b) =>
      KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
      (SEVERITY_RANK[a.severity] ?? 1) - (SEVERITY_RANK[b.severity] ?? 1) ||
      String(a.check).localeCompare(String(b.check))
  );
  return row;
}

function finish(from, next, profiles) {
  const totals = { regressed: 0, fixed: 0, unreadable: 0, readable: 0 };
  for (const p of profiles) for (const t of p.transitions) totals[t.kind] += 1;

  profiles.sort(
    (a, b) =>
      b.transitions.length - a.transitions.length ||
      String(a.profile).localeCompare(String(b.profile))
  );

  // The ticketable set, flattened and worst first. `regressed` is a check that
  // was passing and now is not. A `readable` transition landing on drift is the
  // same event seen through a gap in visibility, provided it was not failing
  // the last time anyone could see it: either it last read ok, or it has no
  // known reading at all. One whose last known reading was drift is a standing
  // failure that briefly could not be read, and a standing failure never
  // mints a ticket.
  const regressions = [];
  for (const p of profiles) {
    for (const t of p.transitions) {
      if (t.kind !== 'regressed' && !(t.kind === 'readable' && t.to === 'drift')) continue;
      if (t.kind === 'readable' && t.lastKnown === 'drift') continue;
      regressions.push({
        ...t,
        key: regressionKey(p.profileId || p.key, t.check),
        profileId: p.profileId,
        profile: p.profile,
        tenant: p.tenant,
        since: t.knownFrom || p.from,
      });
    }
  }
  regressions.sort(
    (a, b) =>
      (SEVERITY_RANK[a.severity] ?? 1) - (SEVERITY_RANK[b.severity] ?? 1) ||
      String(a.profile).localeCompare(String(b.profile)) ||
      String(a.check).localeCompare(String(b.check))
  );

  return { from, to: stampOf(next), totals, profiles, regressions };
}

// Two adjacent runs: what moved between this reading and the one before it.
// This is what the UI shows beside a run.
function compare(prev, next) {
  const prevProfiles = indexProfiles(prev);
  const nextProfiles = indexProfiles(next);
  const fromStamp = stampOf(prev);
  const profiles = [];
  for (const [key, cur] of nextProfiles) {
    profiles.push(profileDelta(prevProfiles.get(key) || null, cur, fromStamp));
  }
  // A profile measured last time and absent now: deleted, or its kind changed.
  // No transitions, but silence would read as "nothing changed".
  for (const [key, was] of prevProfiles) {
    if (nextProfiles.has(key)) continue;
    profiles.push({
      key,
      profileId: was.profileId || null,
      profile: was.profile || '',
      tenant: was.tenant || '',
      org: was.org || '',
      state: 'removed',
      from: fromStamp,
      signin: null,
      transitions: [],
    });
  }
  return finish(fromStamp, next, profiles);
}

// Each profile against the last run in which THAT profile was readable, rather
// than against the previous run globally.
//
// This is the version worth ticketing on. A tenant whose token expired on
// Monday and was signed back in on Friday compares Friday to Monday, so a
// regression that happened inside the gap is found. Comparing adjacent runs
// would see unknown -> drift on Friday, suppress it as a sign-in regain, then
// see drift -> drift forever after: the tenant broke while nobody was looking
// and the fleet view would never mention it again.
//
// `history` is earlier reports, newest first, not including `next`.
function compareDeep(history, next) {
  const past = Array.isArray(history) ? history.slice(0, MAX_LOOKBACK) : [];
  const nextProfiles = indexProfiles(next);
  const indexed = past.map((r) => ({ report: r, profiles: indexProfiles(r) }));
  const profiles = [];
  const seen = new Set();

  for (const [key, cur] of nextProfiles) {
    seen.add(key);
    let was = null;
    let fromStamp = null;
    let at = -1;
    for (let i = 0; i < indexed.length; i++) {
      const h = indexed[i];
      const candidate = h.profiles.get(key);
      if (!candidate) continue;
      // A run where this profile was itself unreadable is not a reading of it.
      // Skipping those is what makes the Friday-to-Monday comparison possible.
      if (!wasReadable(candidate)) continue;
      was = candidate;
      fromStamp = stampOf(h.report);
      at = i;
      break;
    }
    // The same idea one check at a time, over the runs older than `was`: the
    // newest in which the profile was readable and this check read ok or
    // drift. Bounded by the history already loaded, so it is MAX_LOOKBACK at
    // most.
    const lastKnown = (checkId) => {
      for (let i = at + 1; i < indexed.length; i++) {
        const candidate = indexed[i].profiles.get(key);
        if (!candidate || !wasReadable(candidate)) continue;
        const c = indexChecks(candidate).get(checkId);
        if (!c || (c.status !== 'ok' && c.status !== 'drift')) continue;
        return { status: c.status, check: c, stamp: stampOf(indexed[i].report) };
      }
      return null;
    };
    profiles.push(profileDelta(was, cur, fromStamp, at >= 0 ? lastKnown : null));
  }

  for (const h of indexed) {
    for (const [key, was] of h.profiles) {
      if (seen.has(key)) continue;
      seen.add(key);
      profiles.push({
        key,
        profileId: was.profileId || null,
        profile: was.profile || '',
        tenant: was.tenant || '',
        org: was.org || '',
        state: 'removed',
        from: stampOf(h.report),
        signin: null,
        transitions: [],
      });
    }
  }

  return finish(stampOf(past[0] || null), next, profiles);
}

// The opening sentence of a drift ticket, from what the regression knows. Only
// a check that was actually seen passing may be described as passing: one with
// no known earlier reading was unreadable, and saying otherwise sends the agent
// looking for a change on a date nothing changed.
function regressionLead(r) {
  const since = r && r.since && r.since.at ? String(r.since.at).slice(0, 10) : 'an earlier run';
  if (r && r.kind === 'readable' && r.lastKnown !== 'ok') {
    return `Baseline drift detected by the background fleet sweep. This check could not be read as of ${since}, and no earlier run shows it passing or failing. This is the first reading of it, and it is failing.`;
  }
  return `Baseline drift detected by the background fleet sweep. This check was passing as of ${since} and is failing now.`;
}

// Stored reports newest first, ready for compareDeep. Bounded so this never
// loads the whole store.
//
// `before` excludes that run and everything newer, for the caller comparing a
// run that is already on disk. A caller comparing a run it has not saved yet
// omits it and gets everything.
function history(userDataDir, { before, limit = MAX_LOOKBACK } = {}) {
  const all = list(userDataDir);
  let start = 0;
  if (before) {
    const i = all.findIndex((r) => r.id === before);
    // An id nothing matches must not fall through to the whole store as though
    // every run were older than it: that would compare a run against itself.
    if (i < 0) return [];
    start = i + 1;
  }
  const out = [];
  for (const r of all.slice(start, start + limit)) {
    const rec = read(userDataDir, r.id);
    if (rec) out.push(rec);
  }
  return out;
}

module.exports = {
  DIR, driftDir, save, list, read, latest, prune,
  compare, compareDeep, history, regressionKey, regressionLead, MAX_LOOKBACK,
};
