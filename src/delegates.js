// Ticket delegation: the OTHER profiles whose projects a profile's agent may
// file a ticket into, and comment on.
//
// A tenant agent has always been fenced to projects bound to its own profile
// (src/assistant.js _ticketScope and ownProject), and the orchestrator in the
// Ticket Center has always seen every spoke. Those are the two scopes, and
// neither fits the case this exists for: the agent for one profile takes a
// client request that belongs to a team working a DIFFERENT tenant, and the
// only way to hand it over was to tell the operator to do it by hand.
//
// So a third, narrower scope, held in the store rather than in code:
//
//   store.data.ticketDelegates    { [callerProfileId]: [targetProfileId, ...] }
//
// Empty or absent - which is how it ships - means no delegation at all, so
// every profile behaves exactly as it did before this existed.
//
// It keys on the TARGET PROFILE, never on project ids. A profile can own more
// than one project (CCM owns two), so a list of project ids would silently miss
// one, and it would go stale the moment anyone called ticket_project_create.
//
// Validated on read, the way src/silos.js validates a saved silo: an id that is
// not a live tenant profile in this install is DROPPED with a diagnostic line
// and never trusted. main owns the record and is the only source of truth.
//
// What this module does NOT decide is the same-cloud rule. A delegation is
// refused unless the target profile is in the caller's own cloud, and that is
// enforced at the point of use in src/assistant.js rather than by filtering
// this list: a list saved before a profile's cloud changed must still be
// refused. cloudOf() is here so both sides read the cloud from one place, and
// it hands back the RAW cloud id for that comparison, never a display label.
//
// Pure: no Electron, no filesystem.
'use strict';

const KEY = 'ticketDelegates';

// One line for the diagnostics log when a saved delegation turns out damaged,
// through the shared sink (src/diag-log.js), as silos.js does it.
const { diag } = require('./diag-log');
// A bad entry is read again on every run, so say it once per entry rather than
// once per run: a stale id would otherwise fill the log for as long as it sits
// in the list. Dropping it is not conditional on the line being written.
const warned = new Set();
function warnOnce(key, line) {
  if (warned.has(key)) return;
  warned.add(key);
  diag(line);
}

function dataOf(store) {
  return store && store.data && typeof store.data === 'object' ? store.data : null;
}
function plainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function profilesOfData(d) {
  return d && Array.isArray(d.profiles) ? d.profiles : [];
}

// The map, repairing it first. A record that is not an object at all is damaged
// (hand-edited, or written by something else), and the safe repair is no
// delegation for anyone until the operator sets it again.
function ensure(store) {
  const d = dataOf(store);
  if (!d) return null;
  if (plainObject(d[KEY])) return d[KEY];
  if (d[KEY] !== undefined) {
    diag('ticket delegation: the saved delegation list was damaged, so every profile is back to filing only into its own projects.');
  }
  d[KEY] = {};
  return d[KEY];
}

function profileById(store, id) {
  if (typeof id !== 'string' || !id) return null;
  return profilesOfData(dataOf(store)).find((p) => p && p.id === id) || null;
}

// The cloud a profile is in, as the STORE spells it ('commercial', 'gcchigh'),
// or null when there is no such profile. Never a display label: the same-cloud
// rule compares these two values, and a label function that answered one string
// for two clouds - a test stub does exactly that - would collapse the rule into
// nothing.
function cloudOf(store, id) {
  const p = profileById(store, id);
  return p && typeof p.cloud === 'string' && p.cloud ? p.cloud : null;
}

// The target profile ids this profile's agent may file for, validated.
//
// Everything that is not a live tenant profile is dropped: an unknown id (a
// deleted profile, a typo), the caller itself (it already owns its projects),
// a duplicate, and a kinded workspace profile - the Dashboard, Mailboxes, the
// Ticket Center and the Playbook Center hold no tenant, so "file for them"
// means nothing and the same-cloud rule has nothing real to check.
function forProfile(store, profileId) {
  const map = ensure(store);
  if (!map || typeof profileId !== 'string' || !profileId) return [];
  const raw = map[profileId];
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    warnOnce('shape:' + profileId, `ticket delegation: the entry for profile ${profileId} is not a list of profile ids, so it was ignored and that profile files only into its own projects.`);
    return [];
  }
  const out = [];
  for (const entry of raw) {
    const id = typeof entry === 'string' ? entry.trim() : '';
    if (!id) {
      warnOnce('blank:' + profileId, `ticket delegation: profile ${profileId} has an entry that is not a profile id, so it was dropped.`);
      continue;
    }
    if (id === profileId) {
      warnOnce('self:' + profileId, `ticket delegation: profile ${profileId} is delegated to itself, which it already is, so that entry was dropped.`);
      continue;
    }
    const target = profileById(store, id);
    if (!target) {
      warnOnce('dead:' + profileId + '>' + id, `ticket delegation: profile ${profileId} is delegated to "${id}", which is not a profile in this install, so it was dropped and nothing can be filed for it.`);
      continue;
    }
    if (target.kind) {
      warnOnce('kind:' + profileId + '>' + id, `ticket delegation: profile ${profileId} is delegated to "${id}", which is the ${target.kind} workspace rather than a tenant profile, so it was dropped.`);
      continue;
    }
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

// ---- attribution, which goes ON THE TICKET ------------------------------
//
// Not only in an audit line. The agent that picks a delegated ticket up reads
// the ticket and nothing else, so without this it has no idea the work came
// from another profile's agent, and the operator cannot tell a delegated ticket
// from one their own team raised.

// The first thing in a delegated ticket's Ask.
function filedByNote(callerName, callerProfileId) {
  const who = String(callerName || '').trim() || callerProfileId;
  return `FILED BY DELEGATION: the ${who} agent (profile ${callerProfileId}) opened this on that profile's behalf. `
    + `It is not this project's own intake. That agent can add comments here; the status, closing, reopening, claiming and reassigning are this project's own call.`;
}

// And the same on a delegated comment, inline, because a log line is read on
// its own.
function commentNote(callerName, callerProfileId, text) {
  const who = String(callerName || '').trim() || callerProfileId;
  return `[delegated - from the ${who} agent, profile ${callerProfileId}] ${String(text == null ? '' : text)}`;
}

module.exports = { KEY, ensure, forProfile, cloudOf, profileById, filedByNote, commentNote };
