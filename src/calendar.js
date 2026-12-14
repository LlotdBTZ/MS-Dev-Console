// The operator's own calendar, for the Dashboard pane.
//
// This module is the READ path plus one pure rule. It reads each connected
// mailbox's calendar through the per-profile token broker, on the 'calendar'
// resource, flattens Graph's shape into the flat rows the pane renders, and
// merges the mailboxes into one tagged result (readAll, mergeReads). The rule,
// editRefusal, says whether the Dashboard may change an event; it makes no
// request of its own. Nothing in this file writes. Writes live only in
// calendar-write.js, which only main.js loads and which runs editRefusal again
// on a fresh read of the event before every change or delete, so the grid's
// styling and the write can never disagree about what is editable.
//
// Three things here are load-bearing and all three fail SILENTLY if changed:
//
// 1. calendarView, never /me/events. /me/events returns single instances and
//    series MASTERS, so a day grid built on it drops every recurring occurrence:
//    a weekly standup appears exactly once, at the master's original start, and
//    most weekdays look emptier than they really are. calendarView expands a
//    series into one event per occurrence, which is what a day grid needs.
//
// 2. No Prefer: outlook.timezone header, ever. Without it Graph returns
//    start/end as wall-clock UTC. With it the STRING SHAPE IS IDENTICAL and only
//    the meaning changes, so every meeting would render shifted by the zone
//    offset with nothing erroring anywhere. Custom headers are also not carried
//    onto nextLink requests by default, so a half-localized result set (page one
//    local, page two UTC, in the same list) would be possible on top of that.
//
// 3. The window boundaries carry an explicit local offset. startDateTime and
//    endDateTime are read independently of any header and default to UTC, so
//    bare values would start and end the window at UTC midnight and clip the
//    first and last local day in every US zone.
'use strict';

const { mailboxAccessible, pinnedAccountPhrase } = require('./residency');

const PATH = '/me/calendarView';

// createdDateTime and lastModifiedDateTime cannot be $select-ed on calendarView,
// so they are not here. The pane's "Refreshed" stamp is our own generatedAt.
//
// isOrganizer, isDraft and changeKey feed the edit rule and the editor's stale
// check. A field left out of this list comes back undefined rather than
// failing the call, and editRefusal treats undefined as a refusal, so a typo
// here makes events view-only instead of quietly editable.
const SELECT = [
  'id', 'type', 'seriesMasterId', 'subject', 'start', 'end', 'isAllDay',
  'isCancelled', 'showAs', 'sensitivity', 'organizer', 'attendees',
  'isOnlineMeeting', 'onlineMeetingProvider', 'responseStatus',
  'isOrganizer', 'isDraft', 'changeKey',
].join(',');

const DAY_MS = 24 * 60 * 60 * 1000;

const pad = (n, w = 2) => String(Math.abs(n)).padStart(w, '0');

// Local wall-clock with an explicit offset, e.g. 2026-09-15T00:00:00-04:00.
// Used ONLY for the query boundaries; never for an event we emit.
function isoWithOffset(d) {
  const off = -d.getTimezoneOffset(); // minutes east of UTC
  const sign = off >= 0 ? '+' : '-';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.trunc(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}

// Local midnight of `now`'s date through local midnight `days` later. Each end
// is built from its own calendar date, so a window that crosses a DST change
// carries a different offset on each boundary, which is correct: adding days of
// milliseconds instead would land the far boundary an hour off midnight.
function windowFor(now, days) {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  return { start, end, startDateTime: isoWithOffset(start), endDateTime: isoWithOffset(end) };
}

// 'YYYY-MM-DD' to local midnight of that date, or null. Refused rather than
// rolled: new Date(2026, 1, 30) quietly becomes March 2, which would draw a real
// week under a label naming a different one, so a date whose parts do not come
// back unchanged is not a date.
function localDay(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof value === 'string' ? value : '');
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  const out = new Date(y, mo, d);
  if (out.getFullYear() !== y || out.getMonth() !== mo || out.getDate() !== d) return null;
  return out;
}

// The "Refreshed" stamp is displayed as text and never parsed as a date, so it
// is LOCAL wall clock - the opposite convention from the events beside it.
// Writing an ISO UTC string here would show a time hours off with no conversion
// applied and nothing to indicate it.
function stampFor(now) {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
    `T${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

// A timed event's instant. Graph sends "2026-09-15T14:00:00.0000000" with no Z
// and no offset, meaning UTC. Offset form is normalized rather than passed
// through, so nothing downstream has to guess which of the two it received.
//
// null for anything that does not parse, in every form. The Z and offset forms
// used to go straight to toISOString, which THROWS on an Invalid Date, so one
// malformed value such as "garbageZ" did far more than fail its own row:
// editRefusal, which relies on a null here, threw instead of refusing; flatten
// threw and took that mailbox's whole read down with it; and a throw after a
// 201 reported an unknown outcome for an event that had in fact been created.
function utcInstant(value) {
  const s = typeof value === 'string' ? value : '';
  if (!s) return null;
  const zoned = /[Zz]$/.test(s) || /[+-]\d{2}:\d{2}$/.test(s);
  const d = new Date(zoned ? s : s + 'Z');
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// The spellings of UTC a Graph time zone field can carry, compared whole and
// lowercased. Anything else means the digits beside it are that zone's local
// clock, in exactly the string shape utcInstant reads as UTC.
const UTC_ZONES = ['utc', 'etc/utc', 'coordinated universal time', 'tzone://microsoft/utc'];

function isUtcZone(zone) {
  return typeof zone === 'string' && UTC_ZONES.includes(zone.toLowerCase());
}

// A { dateTime, timeZone } pair whose timeZone is present and is not UTC.
// Absent is allowed: calendarView rows and older fixtures carry none, and Graph
// then means UTC.
function inOtherZone(part) {
  return !!part && typeof part === 'object' && part.timeZone !== undefined && part.timeZone !== null && !isUtcZone(part.timeZone);
}

// One end of a timed event as a UTC instant, or null when it cannot be read as
// one: missing, unparseable, or stamped with another time zone.
function timedInstant(part) {
  if (!part || typeof part !== 'object' || inOtherZone(part)) return null;
  return utcInstant(part.dateTime);
}

// An all-day event is stored midnight to midnight in a single zone, with an
// EXCLUSIVE end (the midnight after the last day). Stamping Z onto that midnight
// would place it at 8pm the previous day in US Eastern, which both lands it on
// the wrong day and makes it span two. What the pane wants is the UTC instant of
// LOCAL midnight of the same calendar date, so the day it occupies is the day
// its date names.
function localMidnightUtc(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''));
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// "Optional and recurring", the de-emphasis flag the pane's toggle counts. Graph
// has no such field, so it is derived. An occurrence or exception is part of a
// series; not-responded, tentative and free all mean the operator has not really
// committed to it.
function isMinor(ev) {
  if (ev.type === 'occurrence' || ev.type === 'exception') return true;
  const resp = ev.responseStatus && ev.responseStatus.response;
  if (resp === 'notResponded' || resp === 'tentativelyAccepted') return true;
  if (ev.showAs === 'free' || ev.showAs === 'tentative') return true;
  return false;
}

function organizerName(ev) {
  const e = ev.organizer && ev.organizer.emailAddress;
  if (!e) return '';
  return String(e.name || e.address || '');
}

function isPrivate(ev) {
  return !!ev && (ev.sensitivity === 'private' || ev.sensitivity === 'confidential');
}

// The reason given for a private or confidential event, here and on the grid.
const PRIVATE_REASON = 'Private in Outlook';

// Whether the Dashboard may change or delete this event: null when it may, or
// the reason it may not, as a short phrase the read-only card shows as it is.
//
// One pure function, run in two places that must never disagree. The grid runs
// it on calendarView rows, for styling only. calendar-write.js runs it again on
// a FRESH GET of the event before every change or delete, so a row that was
// editable when the page loaded is checked again as Outlook holds it now.
//
// It fails CLOSED. Every field it reads must be present with the type Graph
// documents, or the event is refused. A $select that dropped isOrganizer or
// attendees would otherwise leave them undefined, and a rule written as
// "refuse when attendees is non-empty" would pass them straight through - the
// Dashboard would then email a meeting's attendees with nothing on screen to
// say it had.
//
// Each refusal is a change Graph would make silently or send mail about:
//   - attendees, rooms and resources included (a booked room is an attendee):
//     the organizer's update or delete sends updates or cancellations to all
//     of them, and nothing documented turns that off
//   - an invitation: what an attendee's PATCH or DELETE sends is undocumented
//   - an occurrence or exception: a PATCH quietly turns an occurrence into an
//     exception, and acting on the series master changes every occurrence
//   - an online meeting: isOnlineMeeting cannot be switched off once set, and
//     edits can lose the join details
//   - all-day: it must stay midnight to midnight in one zone, which the pane
//     does not hold (see localMidnightUtc); multi-day: the grid cannot show or
//     edit it as one block
//   - private or confidential: its content never leaves main, so there is
//     nothing to edit
//   - isDraft: the meeting has updates Outlook has not sent yet
//   - times in a zone other than UTC: every time rule here, and the PATCH built
//     from a fresh read, reads the digits as UTC
//   - no duration: an end that is not after its start, as UTC instants. The
//     editor cannot show or save one, and saving any change would have to move
//     a time the operator never touched
function editRefusal(ev) {
  if (!ev || typeof ev !== 'object') return 'Not an event';

  // Private first, so the reason given for a private event can never carry its
  // attendee count or anything else about it.
  if (typeof ev.sensitivity !== 'string') return missingReason('sensitivity');
  if (isPrivate(ev)) return PRIVATE_REASON;

  // Each field is checked for presence immediately before the rule that reads
  // it. Just as closed as checking them all first, but if Graph leaves out one
  // property - isDraft in some cloud, say - a recurring meeting still says it is
  // recurring, and only an event that would otherwise be editable names the
  // missing field, instead of every event on the grid showing the same one.
  if (typeof ev.type !== 'string') return missingReason('type');
  if (ev.type !== 'singleInstance') {
    if (ev.type === 'occurrence' || ev.type === 'exception') return 'Part of a recurring series';
    if (ev.type === 'seriesMaster') return 'A recurring series';
    return 'Not a single event';
  }
  if (typeof ev.isOrganizer !== 'boolean') return missingReason('isOrganizer');
  if (!ev.isOrganizer) return 'An invitation from someone else';
  if (!Array.isArray(ev.attendees)) return missingReason('attendees');
  if (ev.attendees.length > 0) {
    const n = ev.attendees.length;
    return `Changing or deleting this emails its ${n} attendee${n === 1 ? '' : 's'}`;
  }
  if (typeof ev.isOnlineMeeting !== 'boolean') return missingReason('isOnlineMeeting');
  if (ev.isOnlineMeeting) return 'A Teams or other online meeting';
  if (typeof ev.isAllDay !== 'boolean') return missingReason('isAllDay');
  if (ev.isAllDay) return 'An all-day event';
  if (typeof ev.isCancelled !== 'boolean') return missingReason('isCancelled');
  if (ev.isCancelled) return 'Cancelled in Outlook';
  if (typeof ev.isDraft !== 'boolean') return missingReason('isDraft');
  if (ev.isDraft) return 'Has meeting updates Outlook has not sent';
  if (typeof ev.id !== 'string' || !ev.id) return missingReason('id');

  // Timed, so both ends are UTC instants; read back as LOCAL time, because the
  // day an event sits on is the operator's day, not UTC's. A Prefer:
  // outlook.timezone header anywhere upstream would put local digits in the
  // same string shape, so a zone that is not UTC is refused before any digit is
  // read rather than compared as if it were.
  if (inOtherZone(ev.start) || inOtherZone(ev.end)) return 'Outlook returned its times in another time zone';
  const si = timedInstant(ev.start);
  const ei = timedInstant(ev.end);
  if (!si || !ei) return 'Its start or end time could not be read';
  const s = new Date(si);
  const e = new Date(ei);
  if (e.getTime() <= s.getTime()) return 'It has no duration';
  if (e - s > DAY_MS) return 'Lasts more than 24 hours';
  const sameDay = s.getFullYear() === e.getFullYear() && s.getMonth() === e.getMonth() && s.getDate() === e.getDate();
  // Ending exactly at the next local midnight is still one day: that is how an
  // 11pm-to-midnight block is stored.
  const nextMidnight = new Date(s.getFullYear(), s.getMonth(), s.getDate() + 1);
  if (!sameDay && e.getTime() !== nextMidnight.getTime()) return 'Spans more than one day';
  return null;
}

function missingReason(field) {
  return `Outlook did not return ${field}, so this cannot be checked`;
}

// Graph's shape to the pane's. Anything without both a start and an end is
// dropped rather than emitted half-formed: the pane reads both on every row, and
// one missing value would otherwise blank the whole grid.
//
// Private and confidential events are kept, but as blank busy blocks: a start,
// an end and nothing else about them - no id, subject, organizer, attendee
// count, Teams flag or changeKey - so their content never reaches the renderer.
// They used to be dropped here entirely, which made a booked slot look free on
// a screen that may be shared, and let the operator book over it. Subject hiding
// in the pane is a display toggle the operator can switch off; this cannot be.
function flatten(raw, { start, end } = {}) {
  const out = [];
  for (const ev of Array.isArray(raw) ? raw : []) {
    if (!ev || ev.isCancelled === true) continue;

    const allDay = ev.isAllDay === true;
    const s = allDay ? localMidnightUtc(ev.start && ev.start.dateTime) : utcInstant(ev.start && ev.start.dateTime);
    const e = allDay ? localMidnightUtc(ev.end && ev.end.dateTime) : utcInstant(ev.end && ev.end.dateTime);
    if (!s || !e) continue;

    // calendarView bounds timed events by the query window, but an all-day event
    // that starts before it still comes back, so the window is applied here too.
    if (start && end) {
      const sd = new Date(s);
      const ed = new Date(e);
      if (ed <= start || sd >= end) continue;
    }

    if (isPrivate(ev)) {
      // No id, so the grid has nothing to open and main has nothing to fetch.
      out.push({ start: s, end: e, allDay, minor: isMinor(ev), private: true, subject: '', editable: false, lockReason: PRIVATE_REASON });
      continue;
    }

    const refusal = editRefusal(ev);
    const row = {
      id: typeof ev.id === 'string' && ev.id ? ev.id : null,
      start: s,
      end: e,
      allDay,
      minor: isMinor(ev),
      subject: String(ev.subject || '(no subject)'),
      type: typeof ev.type === 'string' ? ev.type : null,
      isOrganizer: ev.isOrganizer === true,
      changeKey: typeof ev.changeKey === 'string' ? ev.changeKey : null,
      showAs: typeof ev.showAs === 'string' ? ev.showAs : null,
      // For styling only. calendar-write.js decides again on a fresh read.
      editable: refusal === null,
      lockReason: refusal,
    };
    if (!allDay) {
      const org = organizerName(ev);
      if (org) row.organizer = org;
      if (Array.isArray(ev.attendees)) row.attendeeCount = ev.attendees.length;
      // onlineMeetingProvider is the narrower signal; isOnlineMeeting alone is
      // true for any provider, Teams or not.
      row.isTeams = ev.onlineMeetingProvider === 'teamsForBusiness' || ev.isOnlineMeeting === true;
    }
    out.push(row);
  }
  out.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  return out;
}

// Reads one mailbox's calendar. allowInteractive is false on purpose: a refresh
// must never raise a Microsoft sign-in window on its own. Consent happens once,
// in the Mailboxes toggle, while the operator is looking at the switch.
//
// start is a local 'YYYY-MM-DD' for the first day shown, or null for today; days
// is how many local days the window covers. Both are refused rather than
// clamped or defaulted when they are not what they claim to be, because a
// window the caller did not ask for still reads successfully and would be drawn
// under the caller's own label.
async function read(graph, profile, { now = new Date(), start = null, days = 8, top = 200, maxPages = 20 } = {}) {
  // The capability check lives HERE, on the read, not only in the caller that
  // happens to filter today. Turning the toggle off drops Flightdeck's calendar
  // tokens but does not revoke tenant consent, and the mailbox's session
  // partition stays signed in, so a second caller that forgot to filter would
  // silently re-mint a token and read the calendar anyway.
  if (!profile || profile.calendarEnabled !== true) {
    return { ok: false, status: 0, error: 'Calendar is not switched on for this mailbox.' };
  }
  if (!Number.isInteger(days) || days < 1 || days > 14) {
    return { ok: false, status: 0, error: 'The calendar window must be a whole number of days from 1 to 14.' };
  }
  let from = now;
  if (start !== null && start !== undefined) {
    from = localDay(start);
    if (!from) return { ok: false, status: 0, error: 'The calendar start date is not a real YYYY-MM-DD date.' };
  }
  const win = windowFor(from, days);
  const query = { startDateTime: win.startDateTime, endDateTime: win.endDateTime, $select: SELECT, $top: top };
  const raw = [];
  // The default page size is not documented, so nextLink is followed
  // unconditionally rather than assuming one request covers the window. The
  // nextLink already carries the query, so it must not be re-applied.
  let target = PATH;
  let first = true;
  // Set when the page cap stops the walk with a nextLink still waiting. The
  // read is then incomplete, and saying ok with no flag would draw a busy week
  // as if it held only the events that fitted (mergeReads reports it).
  let truncated = false;
  for (let page = 0; page < maxPages; page++) {
    const res = await graph.request(profile, 'GET', target, {
      resource: 'calendar',
      query: first ? query : undefined,
      allowInteractive: false,
      // Nor does it wait on a sign-in window its Calendar switch has open:
      // joining that fetch held the whole refresh, every mailbox's included,
      // until the operator finished or closed the window, up to three minutes.
      joinInteractive: false,
    });
    if (!res.ok) {
      const err = res.json && res.json.error;
      // retryAfter travels with the failure so a throttled poll can wait as
      // long as Graph asked, instead of firing again at its normal interval.
      return { ok: false, status: res.status, retryAfter: res.retryAfter || null, error: (err && err.message) || `Calendar read failed (HTTP ${res.status}).` };
    }
    const body = res.json || {};
    if (Array.isArray(body.value)) raw.push(...body.value);
    const next = body['@odata.nextLink'];
    if (!next) break;
    if (page === maxPages - 1) { truncated = true; break; }
    target = next;
    first = false;
  }
  const events = flatten(raw, win);
  return truncated
    ? { ok: true, generatedAt: stampFor(now), events, truncated: true }
    : { ok: true, generatedAt: stampFor(now), events };
}

// The label a mailbox's events and problems are shown under.
function mailboxLabel(m) {
  return (m && (m.org || m.email)) || 'Mailbox';
}

// One event tagged with the mailbox it came from. The same tags go on every
// event the page is given, read or just written, so the editor can always find
// the mailbox an event belongs to by id.
function tagEvent(ev, m) {
  if (!ev || typeof ev !== 'object' || !m) return ev;
  return { ...ev, mailboxId: m.id, source: mailboxLabel(m), cloud: m.cloud };
}

// Every switched-on mailbox's read, merged into what the pane draws. Pure: the
// reading happens in readAll below, and this only shapes what came back.
//
// entries has one item per mailbox, in store order, each one of:
//   { mailbox, residency: true, accountName }  not read: pinned to another Claude account
//   { mailbox, thrown }                         the read threw
//   { mailbox, result }                         what read() returned
//
// Every event is tagged with the mailboxId, source label and cloud it came
// from, private rows included. The pane merges nothing silently - a GCC High
// calendar and a commercial one must never sit in one undifferentiated list -
// and the editor finds the mailbox to write to by that id, never by the label,
// which is free text with no uniqueness check. An untagged event opens as one
// whose mailbox no longer feeds the Dashboard.
//
// A residency skip is a problem with residency: true and status null. No read
// was attempted, so nothing failed, and the page must not count it toward
// "Refresh failed" or back off because of it.
function mergeReads(entries, { now = new Date() } = {}) {
  const events = [];
  const sources = [];
  const problems = [];
  let generatedAt = null;
  for (const entry of Array.isArray(entries) ? entries : []) {
    const m = entry && entry.mailbox;
    if (!m || typeof m !== 'object') continue;
    const label = mailboxLabel(m);
    if (entry.residency === true) {
      problems.push({ org: label, mailboxId: m.id, status: null, retryAfter: null, residency: true, error: `Restricted to ${pinnedAccountPhrase(entry.accountName || null)} for data residency.` });
      continue;
    }
    if (entry.signInRequired === true) {
      problems.push({ org: label, mailboxId: m.id, status: 0, retryAfter: null, signInRequired: true, error: SIGN_IN_REQUIRED });
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(entry, 'thrown')) {
      const e = entry.thrown;
      const problem = { org: label, mailboxId: m.id, status: 0, retryAfter: null, error: (e && e.message) || String(e) };
      // Not a failed read: a sign-in window still open, a read still running or
      // past its cap, or a mailbox main is spacing out after silent timeouts.
      // The page must not say "Refresh failed" or slow its poll for these.
      if (e && PENDING_CODES.has(e.code)) problem.pending = true;
      problems.push(problem);
      continue;
    }
    const res = entry.result;
    if (!res || res.ok !== true) {
      // retryAfter is the raw Retry-After header, or null: Graph sends seconds,
      // and the header also allows an HTTP date, so it is passed on unparsed
      // rather than narrowed to one of the two forms here.
      problems.push({
        org: label, mailboxId: m.id,
        status: res && typeof res.status === 'number' ? res.status : 0,
        retryAfter: (res && res.retryAfter) || null,
        error: (res && res.error) || 'Calendar read failed.',
      });
      continue;
    }
    const rows = Array.isArray(res.events) ? res.events : [];
    if (res.generatedAt) generatedAt = res.generatedAt;
    sources.push({ org: label, mailboxId: m.id, cloud: m.cloud, count: rows.length });
    for (const ev of rows) events.push(tagEvent(ev, m));
    // A read cut short by its page cap: the events that came back are drawn,
    // and the gap is said out loud. It is a problem for this mailbox, so the
    // editor does not take an event missing from it as deleted, but it is not
    // a failed read (truncated: the page neither backs off nor says failed).
    if (res.truncated === true) {
      problems.push({ org: label, mailboxId: m.id, status: 0, retryAfter: null, truncated: true, error: `Only the first ${rows.length} events in this window could be read, so some may be missing. Choose fewer days to see them all.` });
    }
  }
  events.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  return { generatedAt: generatedAt || stampFor(now), events, sources, problems };
}

// Reads every mailbox given and merges the results.
//
// The residency gate runs HERE, before a mailbox is read, which is the whole
// point of lifting it out of the assistant: this is a Microsoft read that
// reaches no agent tool, so without this check a mailbox pinned to another
// Claude account would be read under whatever account happened to be active.
//
// profileFor(mailbox) builds the auth profile from the stored mailbox, and
// accountNameFor(id) gives a Claude account's display name for the residency
// line. One mailbox's failure never costs the others their read.
//
// The mailboxes are read at the same time, not one after another: a silent
// sign-in that never redirects can take 25 seconds, and one slow mailbox used
// to hold up every mailbox after it. backoff, when given, is a
// createSignInBackoff: a mailbox whose read needs an interactive sign-in is not
// read again until its wait is over.
//
// Reading at the same time is not enough on its own, because the merged result
// goes back only once every read has settled. So each mailbox's read is capped
// at readTimeoutMs (READ_TIMEOUT_MS by default): a mailbox that has not answered
// by then is reported as a problem for itself, and the rest render. The read it
// started is not cancelled; when it settles it still updates the backoff, and
// its result is simply not drawn this time.
//
// reading, when given, is a Set of mailbox ids whose read is still running (it
// lives as long as the caller, across polls). A mailbox still in it is not read
// again: it reports STILL_READING instead, so a stuck read is never doubled up
// by the next poll. A mailbox whose silent sign-in keeps timing out is spaced
// out by the backoff (1, 5, then 15 minutes) and reports TIMEOUT_WAIT.
async function readAll(graph, mailboxes, { activeAccount, profileFor, accountNameFor, start = null, days = 8, now, backoff, readTimeoutMs = READ_TIMEOUT_MS, reading } = {}) {
  const at = now instanceof Date ? now.getTime() : Date.now();
  const list = (Array.isArray(mailboxes) ? mailboxes : []).filter((m) => m && typeof m === 'object');
  const entries = await Promise.all(list.map(async (m) => {
    if (!mailboxAccessible(m, activeAccount)) {
      return { mailbox: m, residency: true, accountName: typeof accountNameFor === 'function' ? accountNameFor(m.requiredAccount) : null };
    }
    if (backoff && backoff.waiting(m.id, at)) return { mailbox: m, signInRequired: true };
    if (backoff && typeof backoff.timeoutWaiting === 'function' && backoff.timeoutWaiting(m.id, at)) {
      return { mailbox: m, thrown: Object.assign(new Error(TIMEOUT_WAIT), { code: 'timeout-wait' }) };
    }
    if (reading && reading.has(m.id)) {
      return { mailbox: m, thrown: Object.assign(new Error(STILL_READING), { code: 'still-reading' }) };
    }
    if (reading) reading.add(m.id);
    const work = (async () => {
      try {
        const opts = { start, days };
        if (now) opts.now = now;
        const result = await read(graph, profileFor(m), opts);
        if (backoff && result && result.ok === true) backoff.succeeded(m.id);
        return { mailbox: m, result };
      } catch (e) {
        // The mailbox's Calendar switch has its sign-in window open right now.
        // The poll did not join it (see read), so it says so at once.
        if (e && e.code === 'sign-in-pending') return { mailbox: m, thrown: Object.assign(new Error(SIGN_IN_PENDING), { code: e.code }) };
        if (backoff && backoff.failed(m.id, e, at)) return { mailbox: m, signInRequired: true, thrown: e };
        return { mailbox: m, thrown: e };
      } finally {
        if (reading) reading.delete(m.id);
      }
    })();
    let timer = null;
    const capped = new Promise((resolve) => {
      timer = setTimeout(() => {
        const e = new Error(READ_TIMEOUT_ERROR);
        e.code = 'read-timeout';
        resolve({ mailbox: m, thrown: e });
      }, readTimeoutMs);
    });
    try {
      return await Promise.race([work, capped]);
    } finally {
      clearTimeout(timer);
    }
  }));
  return mergeReads(entries, now ? { now } : {});
}

// The cap on one mailbox's read inside readAll. A normal read is a token from
// the cache or a refresh plus a page or two, a few seconds at most; the slowest
// ordinary path is a silent sign-in, which gives up after 25 seconds, followed
// by the token exchange, the account check and the pages. 45 seconds sits above
// that, so only a read that is genuinely stuck is cut off.
const READ_TIMEOUT_MS = 45_000;
const READ_TIMEOUT_ERROR = 'Its calendar did not answer within 45 seconds, so it was left out of this refresh.';

// What the pane says for a mailbox whose calendar is being signed in from its
// Calendar switch right now. The poll does not wait on that window.
const SIGN_IN_PENDING = 'Waiting for sign-in to finish.';

// What the pane says for a mailbox whose previous read has not finished yet.
const STILL_READING = 'Still reading this calendar.';

// What the pane says for a mailbox main is leaving alone for a few minutes
// because its silent sign-in timed out on the reads before.
const TIMEOUT_WAIT = 'Its silent Microsoft sign-in timed out, so this calendar is read again in a few minutes.';

// Problems that are not failed reads (see mergeReads).
const PENDING_CODES = new Set(['sign-in-pending', 'read-timeout', 'still-reading', 'timeout-wait']);

// What the pane says for a mailbox whose calendar needs signing in again. It
// used to send the operator to turn Calendar off and on, and had to warn that
// doing so also turned Calendar edits off, because Mailboxes had no sign-in
// action of its own. It has one now, and it keeps every switch.
const SIGN_IN_REQUIRED = 'Its calendar needs signing in to Microsoft again: use Sign in again on this mailbox in Mailboxes. Its switches are kept.';

// Sign-in failures that only the operator can fix, in a window: a background
// read is silent-only, so it can never complete them itself. A silent attempt
// that timed out ('timeout') is not one of them: Microsoft never said a sign-in
// is needed, a slow proxy or a network stall does the same, and the next read
// usually succeeds, so it is an ordinary read failure with the ordinary retry.
// 'signed-out' is the operator having signed this mailbox out. Only they can
// undo it, and the broker refuses every silent attempt until they do, so it
// belongs here rather than being retried every minute for ever.
const NEEDS_INTERACTIVE_SIGN_IN = new Set(['interaction_required', 'login_required', 'consent_required', 'invalid_grant', 'wrong-account', 'signed-out']);
const SIGN_IN_BACKOFF_MS = [1, 5, 15, 60].map((min) => min * 60 * 1000);
// Consecutive silent sign-in timeouts: each one runs a hidden sign-in window
// for up to 25 seconds, so a mailbox that keeps timing out is read after 1,
// then 5, then 15 minutes (and 15 from then on).
const TIMEOUT_BACKOFF_MS = [1, 5, 15].map((min) => min * 60 * 1000);

// Per-mailbox waits for calendar reads that need an interactive sign-in. Each
// such read used to run a hidden sign-in window and a failed sign-in in that
// tenant on every poll - about 1,440 a day per lapsed mailbox, which some
// tenants alert on. After a failure a mailbox is left alone for 1, then 5, then
// 15, then 60 minutes (and 60 from then on). A successful read, or the
// operator flipping its Calendar switch (reset), clears the wait. Other errors,
// throttling and outages included, are not counted here.
function createSignInBackoff({ stepsMs = SIGN_IN_BACKOFF_MS, timeoutStepsMs = TIMEOUT_BACKOFF_MS } = {}) {
  const state = new Map(); // mailboxId -> { failures, until }
  const timeouts = new Map(); // mailboxId -> { count, until }, silent timeouts in a row
  return {
    waiting(id, at = Date.now()) {
      const s = state.get(id);
      return !!s && at < s.until;
    },
    // True while a mailbox whose silent sign-in timed out is left alone. It is
    // not a sign-in need (waiting stays false), only a slower pace.
    timeoutWaiting(id, at = Date.now()) {
      const t = timeouts.get(id);
      return !!t && at < t.until;
    },
    // Counts a thrown read error; true when it is one that needs a sign-in.
    // A silent timeout adds to its own run of timeouts; any other error ends
    // that run, because the timeouts are no longer in a row.
    failed(id, err, at = Date.now()) {
      if (err && err.code === 'timeout') {
        const t = timeouts.get(id) || { count: 0, until: 0 };
        t.count += 1;
        t.until = at + timeoutStepsMs[Math.min(t.count, timeoutStepsMs.length) - 1];
        timeouts.set(id, t);
      } else {
        timeouts.delete(id);
      }
      if (!err || !NEEDS_INTERACTIVE_SIGN_IN.has(err.code)) return false;
      const s = state.get(id) || { failures: 0, until: 0 };
      s.failures += 1;
      s.until = at + stepsMs[Math.min(s.failures, stepsMs.length) - 1];
      state.set(id, s);
      return true;
    },
    succeeded(id) { state.delete(id); timeouts.delete(id); },
    reset(id) { state.delete(id); timeouts.delete(id); },
    untilOf(id) { const s = state.get(id); return s ? s.until : null; },
    timeoutUntilOf(id) { const t = timeouts.get(id); return t ? t.until : null; },
  };
}

// The renderer's calendar window against main's, for K-TZ. windowUtc is the
// renderer's own { start, end }: the UTC instants of its local midnight on the
// first day and on the day after the last. Main computes the same two instants
// for the same window in its own zone. Chromium's renderer follows a system
// time zone change while the app runs, but the main process keeps the zone it
// started with, so after a change the two disagree about which instants are
// local midnight, and every day main draws, and every same-day rule it applies,
// is shifted. Returns true when they differ. Absent windowUtc means an older
// caller and no check.
function windowUtcMismatch(windowUtc, { start = null, days = 8, now = new Date() } = {}) {
  if (windowUtc === undefined || windowUtc === null) return false;
  if (typeof windowUtc !== 'object') return true;
  const from = start === null || start === undefined ? now : localDay(start);
  if (!from) return true;
  const win = windowFor(from, days);
  const same = (value, date) => typeof value === 'string' && Date.parse(value) === date.getTime();
  return !same(windowUtc.start, win.start) || !same(windowUtc.end, win.end);
}

const TZ_MISMATCH_ERROR = 'Windows changed time zone while Microsoft Dev Console was running. Restart Microsoft Dev Console to show the calendar in the new time zone.';

module.exports = {
  read, readAll, mergeReads, tagEvent, flatten, windowFor, localDay, stampFor, utcInstant, timedInstant, isUtcZone,
  inOtherZone, localMidnightUtc, isMinor, editRefusal, isPrivate, PRIVATE_REASON, SELECT, PATH,
  createSignInBackoff, windowUtcMismatch, SIGN_IN_REQUIRED, TZ_MISMATCH_ERROR,
  READ_TIMEOUT_MS, READ_TIMEOUT_ERROR, SIGN_IN_PENDING, STILL_READING, TIMEOUT_WAIT, TIMEOUT_BACKOFF_MS,
};
