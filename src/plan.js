// Where a multi-step job got to, written by the APP.
//
// A conversation resumes from an id. A piece of work can only resume from a
// cursor, and until now no cursor existed anywhere in Flightdeck: a playbook
// was a per-message decoration, a suite told the model to "confirm before
// starting the next member", and "we are on member 4 of 9" therefore lived in
// the model's context and nowhere else. When that model reached its usage
// limit, that fact died with it, and the next engine restarted the suite from
// the top or guessed.
//
// THREE RULES, and every one of them is what keeps this from being worse than
// no plan at all.
//
// 1. WRITTEN BY THE APP, NEVER BY THE MODEL. Same constraint as the handoff
//    brief and for the same reason: the engine that ran out of usage cannot be
//    asked to write down where it was. It also keeps this off the list of
//    things a model can assert its way past.
//
// 2. THE STEP LIST IS DERIVED, NEVER INVENTED. A suite already publishes an
//    ORDERED member list in its collection.md frontmatter, which
//    readCollectionMeta parses and nothing has ever used for this. That is the
//    cheapest true plan in the app. Scoped to suites for exactly that reason -
//    a plan the app made up would read as authoritative while being fiction.
//
// 3. THE CURSOR ADVANCES ON AN OBSERVED EVENT, never on the model saying so,
//    and the record keeps the EVIDENCE that advanced it. A suite whose member
//    failed but whose cursor moved would tell the next engine to skip the
//    broken step, so the brief prints "advanced by playbook_open of
//    defender-office-baseline at 14:22" rather than the number alone.
'use strict';

const fs = require('fs');
const { clip } = require('./values');
const path = require('path');
const { writeFileAtomicSync } = require('./atomic-write');

const MAX_STEPS = 40;
const MAX_EVENTS = 12;

// How long a record stays live after anything last touched it. Nothing marks a
// suite finished (no model claim can, on purpose; see noteOpened), so the
// cursor of a finished suite would otherwise sit on its last member forever and
// head every later handoff brief on the profile, weeks on and for unrelated
// work. A suite in progress opens a member every day or two; one untouched for
// a week is history, and an app-written plan that is wrong is worse than none.
const PLAN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// Live means something touched the record within PLAN_TTL_MS of `now`. A record
// with no usable timestamp cannot show it is current, so it is not live.
function isLive(rec, now = Date.now()) {
  if (!rec) return false;
  const touched = Math.max(Number(rec.lastAdvancedAt) || 0, Number(rec.startedAt) || 0);
  return touched > 0 && now - touched <= PLAN_TTL_MS;
}

function planFile(dataDir, profileId) {
  return path.join(dataDir, String(profileId).replace(/[^a-z0-9_-]/gi, '_') + '.plan.json');
}

function read(dataDir, profileId) {
  if (!dataDir || !profileId) return null;
  try {
    const rec = JSON.parse(fs.readFileSync(planFile(dataDir, profileId), 'utf8'));
    if (!rec || typeof rec !== 'object' || !Array.isArray(rec.steps) || !rec.steps.length) return null;
    // A cursor past the end means the suite finished; clamp rather than trust.
    rec.cursor = Math.max(0, Math.min(rec.steps.length, Number(rec.cursor) || 0));
    if (!Array.isArray(rec.events)) rec.events = [];
    return rec;
  } catch {
    return null;
  }
}

function write(dataDir, profileId, rec) {
  if (!dataDir || !profileId) return null;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    // 0600 like the transcript and the running note: the ticket id and the
    // member names describe a customer's build.
    writeFileAtomicSync(planFile(dataDir, profileId), JSON.stringify(rec, null, 2), { encoding: 'utf8', mode: 0o600 });
    return rec;
  } catch {
    // A plan that cannot be written is a degraded handoff, never a failed turn.
    return null;
  }
}

function clear(dataDir, profileId) {
  if (!dataDir || !profileId) return false;
  try { fs.unlinkSync(planFile(dataDir, profileId)); return true; } catch { return false; }
}

// Begin, or pick the same suite back up. Re-running the same suite id KEEPS the
// cursor - that is the whole point - while a different suite replaces the
// record, because two plans on one profile would mean guessing which is live.
// A stale record of the same suite is replaced too: a deliberate re-run weeks
// later, say to re-verify a baseline, is a new run, and resuming its old cursor
// would tell the agent to skip the members before it.
function start(dataDir, profileId, { kind = 'suite', id, title = '', steps = [], ticket = null } = {}) {
  if (!dataDir || !profileId || !id) return null;
  const list = (Array.isArray(steps) ? steps : []).map((s) => clip(s, 80)).filter(Boolean).slice(0, MAX_STEPS);
  if (!list.length) return null;
  const cur = read(dataDir, profileId);
  if (cur && isLive(cur) && cur.source && cur.source.id === id && Array.isArray(cur.steps) && cur.steps.join('|') === list.join('|')) {
    if (ticket && !cur.ticket) { cur.ticket = clip(ticket, 40); write(dataDir, profileId, cur); }
    return cur;
  }
  return write(dataDir, profileId, {
    source: { kind, id: clip(id, 80), title: clip(title, 120) },
    steps: list,
    cursor: 0,
    ticket: ticket ? clip(ticket, 40) : null,
    startedAt: Date.now(),
    lastAdvancedAt: null,
    events: [],
  });
}

// The model opened a member's guide. That is the observable event that says a
// member has started, and it is the only one the step list can be matched
// against by name.
//
// ONLY FORWARD, and only to a step that is actually next or later in the list:
// re-reading member 2's guide while on member 4 is an ordinary thing to do and
// must never wind the cursor back, and a member that is not in this suite at
// all is not this plan's business.
function noteOpened(dataDir, profileId, playbookId, { engine = '', at = Date.now() } = {}) {
  const rec = read(dataDir, profileId);
  // A stale plan is not moved: reading a member's guide weeks after the suite
  // ended would otherwise freshen a finished run's cursor back into the briefs.
  if (!rec || !isLive(rec, at)) return null;
  const want = clip(playbookId, 80);
  const idx = rec.steps.indexOf(want);
  if (idx < 0 || idx < rec.cursor) return null;
  rec.cursor = idx;
  rec.lastAdvancedAt = at;
  rec.events = rec.events.concat([{ at, cursor: idx, by: 'playbook_open', what: want, engine: clip(engine, 12) }]).slice(-MAX_EVENTS);
  return write(dataDir, profileId, rec);
}

function iso(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return null;
  const d = new Date(n);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

// The lines a prompt or a handoff brief carries. Says what advanced the cursor,
// not just where it is, so a reader can weigh it: an app-written plan reads as
// authoritative, and one that is wrong is worse than none.
// A stale record renders nothing, for the same reason.
function describe(rec, now = Date.now()) {
  if (!rec || !Array.isArray(rec.steps) || !rec.steps.length) return '';
  if (!isLive(rec, now)) return '';
  const n = rec.steps.length;
  const at = Math.min(rec.cursor, n - 1);
  const done = rec.cursor >= n;
  const lines = [];
  lines.push(`PLAN (Microsoft Dev Console's own record of this ${rec.source.kind}, not the previous engine's account of itself):`);
  lines.push(`  ${rec.source.kind} ${rec.source.title || rec.source.id}: ${n} member${n === 1 ? '' : 's'}, in order: ${rec.steps.join(', ')}.`);
  if (done) lines.push(`  Every member has been started. Confirm the last one finished before calling the suite complete.`);
  else lines.push(`  Currently at member ${at + 1} of ${n}: ${rec.steps[at]}.` + (at + 1 < n ? ` Next after it: ${rec.steps[at + 1]}.` : ' It is the last one.'));
  if (rec.ticket) lines.push(`  Tracked under ticket ${rec.ticket}.`);
  const last = rec.events.length ? rec.events[rec.events.length - 1] : null;
  if (last) {
    lines.push(`  The cursor moved to this member on ${last.by} of ${last.what}${last.engine ? ' by ' + last.engine : ''} at ${iso(last.at) || 'an unknown time'}.`);
    lines.push(`  That is evidence a member was STARTED, not that it finished. Check the ticket and the tenant`);
    lines.push(`  for what actually landed before you carry on, and do not re-run a member that is already done.`);
  } else {
    lines.push(`  Nothing has advanced the cursor yet, so treat member 1 as not yet started.`);
  }
  return lines.join('\n');
}

module.exports = { read, write, clear, start, noteOpened, describe, isLive, planFile, MAX_STEPS, PLAN_TTL_MS };
