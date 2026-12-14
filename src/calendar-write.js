// Calendar WRITES: the Dashboard's appointment editor, and nothing else.
//
// Only main.js loads this file. tests/unit/invariants.test.js fails if any other
// module in src requires it, or if the agent modules so much as name its
// token resource. That is deliberate. Agents read untrusted
// text - email, service messages, tickets written from both - and a calendar
// write can email people the moment it lands, with no draft stage the way
// mail_draft has one. Editing by hand does not need an agent, so no agent gets a
// path to this file.
//
// The OAuth scope is not what stops a write. Once Calendars.ReadWrite has been
// consented to the Graph CLI client, Entra puts it in every token that client
// gets for the user, the read-only 'calendar' and 'mail' tokens included. So
// every entry point here refuses, before making any request at all, unless:
//
//   - the stored mailbox has Calendar AND Calendar edits switched on. main reads
//     both from the store by mailbox id; nothing is taken on the renderer's
//     word, the cloud included.
//   - the mailbox passes the residency rule under the Claude account active at
//     this moment, not the one that was active when edits were switched on
//   - switching edits on recorded who signed in (calendarEditUserId)
//
// and then GET /me must return that same object id before any event is read or
// written. A mailbox's silent sign-ins carry its stored UPN (or, before one is
// recorded, its address) as login_hint (see mailbox-auth.js), so prompt=none
// fails rather than completing as another account the partition holds. The
// consent window carries no hint - Microsoft does not allow one with
// select_account - and any account can be picked in it. The broker checks every
// authorization of a mailbox profile against the account the mailbox was
// connected with and keeps nothing for another one (verifyMailboxAccount in
// mailbox-auth.js). This check, and editConsentDecision when edits are switched
// on, stand behind that: they compare the object id that turned edits on, which
// no sign-in check alone can hold a later token to.
//
// A write can take seconds between those checks and the request that changes
// Outlook: long enough to switch edits off, remove the mailbox or switch Claude
// account. So all of them are made again, against the store as it is then,
// immediately before every POST, PATCH and DELETE (recheckError).
//
// What it writes is narrow on purpose. Each limit rules out a failure that would
// otherwise be silent from the operator's seat:
//
//   - Appointments only. No request body here ever carries attendees, body,
//     location, recurrence, isOnlineMeeting, onlineMeetingProvider or
//     categories. A create with attendees sends invitations that cannot be
//     configured off, and an organizer's update or delete emails them.
//   - Changes and deletes only what calendar.editRefusal allows, judged on a
//     FRESH read of the event, never on the row the grid drew.
//   - Times always go out as UTC digits with timeZone 'UTC'. A create with no
//     timeZone is read as UTC and still returns 201, so 8am local would
//     silently become 8am UTC.
//   - No request passes a headers option. A Prefer: outlook.timezone header
//     returns local clock digits in exactly the string shape utcInstant reads as
//     UTC, and every check of what Outlook echoed back would then compare
//     shifted times.
//   - Nothing is coerced. A value this file would have to trim, round, clamp or
//     roll over is refused instead, so the "Will be written to Outlook" preview
//     the operator read is exactly the request that is sent.
//   - Nothing is retried beyond GraphClient's single replay after a 401, which
//     means the request was rejected before it was processed. A retried create
//     is how duplicate appointments are made.
'use strict';

const { randomUUID } = require('crypto');
const calendar = require('./calendar');
const { mailboxAccessible, activeAccountOf, claudeAccountName, residencyRefusal } = require('./residency');
const { accountDecision } = require('./mailbox-auth');

// The token resource every request here uses. It must equal graph-auth's
// CALENDAR_EDIT. It is not imported from there because graph-auth loads
// electron, and this file has to run headless under its tests;
// tests/unit/invariants.test.js pins the two together instead.
const RESOURCE = 'calendarEdit';

// Everything editRefusal reads, plus what the editor shows. Fetched fresh before
// every change or delete.
const EVENT_SELECT = 'id,type,seriesMasterId,subject,start,end,isAllDay,isCancelled,isDraft,showAs,sensitivity,isOrganizer,attendees,isOnlineMeeting,changeKey';

// Graph's showAs values less 'unknown', which is a state Outlook reports rather
// than a choice anyone makes.
const SHOW_AS = ['busy', 'tentative', 'free', 'oof', 'workingElsewhere'];
const SHOW_AS_ERROR = 'Show as must be Busy, Tentative, Free, Away or Working elsewhere.';

// null is "no reminder". Anything else, a numeric string included, is refused.
const REMINDERS = [null, 5, 15, 30, 60];

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PAST_MS = 60 * DAY_MS;
const MAX_AHEAD_MS = 730 * DAY_MS;
const SUBJECT_MAX = 255;
const EVENT_ID_MAX = 1024;
// The duplicate check reads a window of at most 24 hours, 50 events a page.
const DUPLICATE_PAGES = 5;
const DUPLICATE_PAGE_SIZE = 50;

// The one time format accepted: UTC, on a whole minute, in the exact shape
// Date.prototype.toISOString produces.
const MINUTE_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// C0 controls, DEL, C1 controls, and the Unicode line and paragraph separators
// (U+2028, U+2029), which break a line wherever the text is shown. Checked by
// character code rather than with a regex class of escapes, so the rule reads
// the same in every editor and survives any tool that unescapes the source.
// The renderer disables Save for exactly this set, so the two must not drift.
function hasControl(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029) return true;
  }
  return false;
}

function refuse(error, extra) {
  return { ok: false, error, ...(extra || {}) };
}

// A property the caller actually supplied. undefined counts as left out; null
// does not, and is then refused by whichever check reads it.
function has(obj, key) {
  return !!obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;
}

// ---- the gate ------------------------------------------------------------

// Every entry point runs this first, and it makes no request. ctx comes from
// editContext below: { mbx, profile, activeAccount, requiredAccountName, recheck }.
function gate(ctx) {
  const mbx = ctx && ctx.mbx;
  const profile = ctx && ctx.profile;
  if (!mbx) return 'That mailbox is not connected any more.';
  const name = mbx.org || mbx.email || 'this mailbox';
  if (!mailboxAccessible(mbx, ctx.activeAccount)) {
    return residencyRefusal(mbx, ctx.requiredAccountName || null, 'changing its calendar');
  }
  // The flags below are read from the mailbox and the token comes from the
  // profile. If those belonged to two different mailboxes, every check could
  // pass for one while the write landed in the other.
  if (!profile || profile.id !== 'mbx-' + mbx.id) return `Refused: the sign-in does not belong to ${name}.`;
  if (mbx.calendar !== true || profile.calendarEnabled !== true) return `Calendar is not switched on for ${name}.`;
  if (mbx.calendarEdit !== true || profile.calendarEditEnabled !== true) {
    return `Calendar edits are not switched on for ${name}. Turn them on in Mailboxes.`;
  }
  if (typeof profile.calendarEditUserId !== 'string' || !profile.calendarEditUserId) {
    return `Calendar edits for ${name} have no recorded sign-in. Turn Calendar edits off and on again in Mailboxes.`;
  }
  return null;
}

// What the page may OFFER for one stored mailbox:
//   'on'          everything the gate reads from the store passes
//   'off'         Calendar edits, or Calendar itself, are not switched on
//   'residency'   switched on, but pinned to a Claude account that is not active
//   'unverified'  switched on, but with no recorded sign-in
// Residency is reported ahead of a missing sign-in because it has to be fixed
// first: turning edits off and on again is itself refused under the wrong
// account. 'on' must mean exactly what gate() lets through, or the page offers a
// save that main then refuses; upstream's calendar-write test held them together.
function editState(mbx, activeAccount) {
  if (!mbx || mbx.calendar !== true || mbx.calendarEdit !== true) return 'off';
  if (!mailboxAccessible(mbx, activeAccount)) return 'residency';
  if (typeof mbx.calendarEditUserId !== 'string' || !mbx.calendarEditUserId) return 'unverified';
  return 'on';
}

// The edit fields of one state.calendarMailboxes entry. canEdit is kept for
// the page and always equals editState === 'on'. requiredAccountName is the
// display name of the account the mailbox is pinned to, or null when it is not
// pinned or that account is gone: the page names it in its advice, and an id
// there would name nothing the operator can find.
function editView(mbx, store) {
  const state = editState(mbx, activeAccountOf(store));
  return {
    editState: state,
    canEdit: state === 'on',
    requiredAccountName: mbx && mbx.requiredAccount ? claudeAccountName(store, mbx.requiredAccount) : null,
  };
}

// The context every entry point takes, built from the STORE: the mailbox found
// by its id - never by its label, which is free text with no uniqueness check,
// and never with a cloud or flag taken from the renderer - its auth profile
// from profileFor(mbx), the Claude account active now, and the display name of
// the account the mailbox is pinned to. recheck() builds it again from the store
// as it is at the moment it is called.
function editContext(store, mailboxId, profileFor) {
  const list = store && store.data && Array.isArray(store.data.mailboxes) ? store.data.mailboxes : [];
  const mbx = typeof mailboxId === 'string' && mailboxId ? list.find((m) => m && m.id === mailboxId) || null : null;
  return {
    mbx,
    profile: mbx && typeof profileFor === 'function' ? profileFor(mbx) : null,
    activeAccount: activeAccountOf(store),
    requiredAccountName: mbx && mbx.requiredAccount ? claudeAccountName(store, mbx.requiredAccount) : null,
    recheck: () => editContext(store, mailboxId, profileFor),
  };
}

// Run immediately before a request that changes Outlook. Everything the gate
// allowed at the start is checked again under the store and Claude account as
// they are now, and the sign-in must still be the one identity was checked
// against: edits switched off and on again under another account record a
// different calendarEditUserId, and a request verified under the old one must
// not land. Returns null, or why nothing was sent.
function recheckError(ctx) {
  if (!ctx || typeof ctx.recheck !== 'function') {
    return 'Refused: this change could not be checked again just before sending, so nothing was changed.';
  }
  let cur;
  try {
    cur = ctx.recheck();
  } catch (e) {
    return `Refused: this change could not be checked again just before sending (${(e && e.message) || e}), so nothing was changed.`;
  }
  const gated = gate(cur);
  if (gated) return `${gated} Nothing was changed.`;
  const was = ctx.profile || {};
  const same = !!ctx.mbx && cur.mbx.id === ctx.mbx.id
    && cur.profile.id === was.id
    && cur.profile.cloud === was.cloud
    && cur.profile.calendarEditUserId === was.calendarEditUserId;
  if (!same) {
    return 'Calendar edits for this mailbox were switched off and on again while this change was being made, so nothing was changed. Check the calendar, then make the change again.';
  }
  return null;
}

// ---- turning Calendar edits on ----------------------------------------------

// Whether a Calendar edits consent may be recorded, decided on what came back
// from it: email and upn are what is stored for the mailbox, scopes what the
// issued token carries (graph-auth's scopesFromToken), and me the GET /me
// response. Returns { userId, upn } - the id to record as calendarEditUserId
// and the UPN /me returned, or null - or { error }.
//
// Identity is decided first, by accountDecision, the one rule every mailbox
// switch shares. A wrong account's token can lack Calendars.ReadWrite simply
// because that account never consented, and the scope refusal would then send
// the operator to an administrator when the fault is the account that was
// picked. The comparison is what makes the recorded id mean "this mailbox":
// login_hint only steers the silent attempt, and any account can be chosen in
// the window.
function editConsentDecision({ email, upn, scopes, me } = {}) {
  const who = accountDecision({ email, upn }, me, { failed: 'Calendar edits were not turned on', retry: 'Turn Calendar edits on again' });
  if (who.error) return { error: who.error };
  const granted = (Array.isArray(scopes) ? scopes : []).map((s) => String(s).toLowerCase());
  if (!granted.includes('calendars.readwrite')) {
    return {
      error: granted.length
        ? 'Calendar edits were not turned on: Microsoft signed in but did not grant Calendars.ReadWrite. An administrator in that organisation may need to approve calendar write access once.'
        : 'Calendar edits were not turned on: Microsoft signed in, but the permissions it granted could not be read, so calendar write access (Calendars.ReadWrite) could not be confirmed.',
    };
  }
  return { userId: who.userId, upn: who.upn };
}

// ---- the draft ledger -------------------------------------------------------
//
// One single-use create token per editor dialog, minted by main so the renderer
// cannot choose its own. It becomes the event's transactionId. A draft is:
//
//   open       minted and not yet saved, or its last save was refused cleanly
//   saving     a save is in flight, so a double click or a resend is refused
//   saved      Outlook created it, so a resend is refused
//   uncertain  a save's outcome is unknown: Outlook may have created it
//
// An uncertain draft may be saved again, but ALWAYS through the identical-event
// check, whatever the request says about allowDuplicate. That check is the
// designed recovery for an unknown outcome, and "Create another" skips it, so a
// retry that skipped it is exactly how an event made by the lost request gets a
// twin. A draft stays uncertain until a save succeeds: a later clean refusal
// says nothing about whether the earlier request landed.
//
// Capped, oldest first, because a dialog opened and abandoned never comes back
// to retire its draft.
const DRAFTS_MAX = 200;

//
// An uncertain draft also remembers what each of those saves sent (subject,
// start and end). The operator can change the fields before saving again, and
// a check for a copy of only the NEW values let the event the lost request
// made stand beside a second one with the edited times. So a retry checks for
// a copy of every attempt that may have landed, as well as of what it sends
// now. Attempts that provably made nothing - refused by Graph, or never sent -
// are not remembered: there is nothing of theirs to find.
function createDraftLedger({ max = DRAFTS_MAX, newId = randomUUID } = {}) {
  const drafts = new Map(); // draftId -> { state, uncertain, attempts }
  const find = (draftId) => (typeof draftId === 'string' ? drafts.get(draftId) : undefined);
  const same = (a, b) => a.subject === b.subject && a.start === b.start && a.end === b.end;
  return {
    mint() {
      const draftId = newId();
      drafts.delete(draftId);
      drafts.set(draftId, { state: 'open', uncertain: false, attempts: [] });
      while (drafts.size > max) drafts.delete(drafts.keys().next().value);
      return draftId;
    },
    // 'open', 'saving', 'saved' or 'uncertain'; null for a draft not held here.
    state(draftId) {
      const d = find(draftId);
      return d ? d.state : null;
    },
    // Claims the draft for one save: { uncertain, attempts } to go ahead, where
    // attempts are the saves that may have landed, or { error }.
    begin(draftId) {
      const d = find(draftId);
      if (!d) return { error: 'This editor has expired. Close it and open it again.' };
      if (d.state === 'saving') return { error: 'This event is already being saved.' };
      if (d.state === 'saved') return { error: 'This event was already saved. Open a new one to add another.' };
      d.state = 'saving';
      return { uncertain: d.uncertain, attempts: d.attempts.map((a) => ({ ...a })) };
    },
    // Records how the save claimed by begin ended, and, for an unknown outcome,
    // what that save sent ({ subject, start, end }). Anything but a save in
    // flight is left alone, so a stray or repeated call cannot mark a draft
    // saved or reopen one that was.
    finish(draftId, result, sent) {
      const d = find(draftId);
      if (!d || d.state !== 'saving') return;
      if (result && result.ok === true) {
        d.state = 'saved';
        return;
      }
      if (result && result.unknownOutcome === true) {
        d.uncertain = true;
        if (sent && typeof sent === 'object') {
          const attempt = { subject: sent.subject, start: sent.start, end: sent.end };
          if (!d.attempts.some((a) => same(a, attempt))) d.attempts.push(attempt);
        }
      }
      d.state = d.uncertain ? 'uncertain' : 'open';
    },
  };
}

// ---- input checks (no requests) -------------------------------------------

function subjectError(subject) {
  if (typeof subject !== 'string') return 'Subject is missing.';
  if (!subject) return 'Subject is empty. Type one, even if it is only Busy.';
  if (subject !== subject.trim()) return 'Subject starts or ends with a space. Remove it and save again.';
  if (subject.length > SUBJECT_MAX) return `Subject is longer than ${SUBJECT_MAX} characters.`;
  if (hasControl(subject)) return 'Subject contains a tab, line break or other control character.';
  return null;
}

function instantError(value, label) {
  if (typeof value !== 'string' || !MINUTE_ISO.test(value)) {
    return `${label} must be a UTC time on a whole minute, written as YYYY-MM-DDTHH:MM:00.000Z.`;
  }
  // The pattern alone accepts 2026-02-30 and 24:00, and Date quietly rolls both
  // into the next month or day. A value that does not survive the round trip
  // unchanged is refused rather than written as the day it rolled into.
  const d = new Date(value);
  if (Number.isNaN(d.getTime()) || d.toISOString() !== value) return `${label} is not a real date and time.`;
  return null;
}

function rangeError(start, now) {
  const t = now instanceof Date && !Number.isNaN(now.getTime()) ? now.getTime() : Date.now();
  const s = Date.parse(start);
  if (s < t - MAX_PAST_MS) return 'Start is more than 60 days in the past.';
  if (s > t + MAX_AHEAD_MS) return 'Start is more than two years ahead.';
  return null;
}

function pairError(start, end, now) {
  const bad = instantError(start, 'Start') || instantError(end, 'End');
  if (bad) return bad;
  const s = Date.parse(start);
  const e = Date.parse(end);
  if (e <= s) return 'End must be after start.';
  if (e - s > DAY_MS) return 'An event can last 24 hours at most here.';
  return rangeError(start, now);
}

// A create, checked in full before anything is sent. Returns null or the reason
// it is refused.
function validateCreate(req, now = new Date()) {
  if (!req || typeof req !== 'object') return 'Nothing to save.';
  return subjectError(req.subject)
    || pairError(req.start, req.end, now)
    || (SHOW_AS.includes(req.showAs) ? null : SHOW_AS_ERROR)
    || (REMINDERS.includes(req.reminderMinutes) ? null : 'Reminder must be none, 5, 15, 30 or 60 minutes.')
    || (typeof req.draftId === 'string' && UUID.test(req.draftId) ? null : 'This editor has no valid draft id. Close it and open it again.');
}

// The fields an update supplied, each checked the way a create checks it. Only
// subject, start, end and showAs are ever read from an update; anything else on
// the request is ignored and never reaches a body.
function changesError(changes, now) {
  if (has(changes, 'subject')) {
    const bad = subjectError(changes.subject);
    if (bad) return bad;
  }
  if (has(changes, 'showAs') && !SHOW_AS.includes(changes.showAs)) return SHOW_AS_ERROR;
  const hasStart = has(changes, 'start');
  const hasEnd = has(changes, 'end');
  if (hasStart && hasEnd) return pairError(changes.start, changes.end, now);
  if (hasStart) return instantError(changes.start, 'Start') || rangeError(changes.start, now);
  if (hasEnd) return instantError(changes.end, 'End');
  return null;
}

function eventIdError(id) {
  const bad = 'This event has no valid id, so it cannot be opened for editing.';
  if (typeof id !== 'string' || id.length < 1 || id.length > EVENT_ID_MAX) return bad;
  if (/\s/.test(id) || hasControl(id)) return bad;
  // encodeURIComponent leaves '.' alone, and URL parsing resolves a '.' or '..'
  // path segment, so an id of '..' turns '/me/events/..' into '/me/'. A PATCH
  // sent there is aimed at the user object, not at any event. Graph event ids
  // are never made only of dots, so such an id is refused outright.
  if (/^\.+$/.test(id)) return bad;
  return null;
}

function changeKeyError(changeKey) {
  if (typeof changeKey !== 'string' || !changeKey) {
    return 'This editor has no version of the event to compare with Outlook. Close it and open the event again.';
  }
  return null;
}

// ---- request bodies -------------------------------------------------------

// Exactly these keys, and a test pins the set. Each constant is a failure ruled
// out: timeZone 'UTC' because an event with none is read as UTC anyway and the
// digits would be wrong; isAllDay false because all-day events are not editable
// here; sensitivity 'normal' because a private event is drawn as a blank block
// with no id, so an appointment made private here would look as if it had
// never saved. transactionId is main's single-use draft id, so a create Graph
// already received is not made twice.
function createBody(req) {
  const reminderOn = req.reminderMinutes !== null;
  const body = {
    subject: req.subject,
    start: { dateTime: req.start.slice(0, 19), timeZone: 'UTC' },
    end: { dateTime: req.end.slice(0, 19), timeZone: 'UTC' },
    showAs: req.showAs,
    isAllDay: false,
    sensitivity: 'normal',
    isReminderOn: reminderOn,
  };
  if (reminderOn) body.reminderMinutesBeforeStart = req.reminderMinutes;
  body.transactionId = req.draftId;
  return body;
}

// The PATCH body for an update, against a fresh read of the event: { body }, or
// { error } when the change is refused. body is {} when nothing differs.
//
// A field is sent only if it differs from what Outlook holds now, so saving an
// untouched field can never overwrite a change made in Outlook to that field.
function updateBody(fresh, changes, now = new Date()) {
  const bad = changesError(changes, now);
  if (bad) return { error: bad };
  const cur = fresh && typeof fresh === 'object' ? fresh : {};
  // Outlook's times are compared and resent below as UTC digits. In another
  // zone they would be read an offset away, and the untouched end resent with a
  // moved start would land shifted by that offset.
  if (calendar.inOtherZone(cur.start) || calendar.inOtherZone(cur.end)) {
    return { error: 'Outlook returned the times of this event in another time zone, so they cannot be compared with the change. Nothing was changed.' };
  }
  const body = {};
  if (has(changes, 'subject') && changes.subject !== cur.subject) body.subject = changes.subject;
  if (has(changes, 'showAs') && changes.showAs !== cur.showAs) body.showAs = changes.showAs;

  const curStart = calendar.timedInstant(cur.start);
  const curEnd = calendar.timedInstant(cur.end);
  const start = has(changes, 'start') ? changes.start : curStart;
  const end = has(changes, 'end') ? changes.end : curEnd;
  if (start !== curStart || end !== curEnd) {
    // BOTH ends whenever either one moves. Graph says properties left out of an
    // update "are recalculated based on changes to other property values", so a
    // PATCH carrying only a new start can move the end along with it.
    if (!has(changes, 'start') && !MINUTE_ISO.test(String(start))) {
      return { error: 'Outlook has this event starting at a time that is not on a whole minute. Set the start too, so both are sent.' };
    }
    if (!has(changes, 'end') && !MINUTE_ISO.test(String(end))) {
      return { error: 'Outlook has this event ending at a time that is not on a whole minute. Set the end too, so both are sent.' };
    }
    const pair = pairError(start, end, now);
    if (pair) return { error: pair };
    body.start = { dateTime: start.slice(0, 19), timeZone: 'UTC' };
    body.end = { dateTime: end.slice(0, 19), timeZone: 'UTC' };
  }
  return { body };
}

// What the editor needs from a fresh read, and no more. A private or
// confidential event gets the shape the grid gives it - its times and nothing
// about its content - so an event made private in Outlook after the page loaded
// does not leak through this path either. A timed event whose times came back
// in another zone gets null times rather than digits read an offset away.
function slim(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const allDay = ev.isAllDay === true;
  const at = (v) => (allDay ? calendar.localMidnightUtc(v && v.dateTime) : calendar.timedInstant(v));
  const out = {
    id: typeof ev.id === 'string' ? ev.id : null,
    changeKey: typeof ev.changeKey === 'string' ? ev.changeKey : null,
    start: at(ev.start),
    end: at(ev.end),
    showAs: typeof ev.showAs === 'string' ? ev.showAs : null,
    isAllDay: allDay,
  };
  if (calendar.isPrivate(ev)) {
    out.private = true;
    return out;
  }
  out.subject = typeof ev.subject === 'string' ? ev.subject : '';
  out.type = typeof ev.type === 'string' ? ev.type : null;
  out.isOrganizer = ev.isOrganizer === true;
  out.attendeeCount = Array.isArray(ev.attendees) ? ev.attendees.length : null;
  out.isOnlineMeeting = ev.isOnlineMeeting === true;
  return out;
}

// ---- talking to Graph -----------------------------------------------------

// The only way this file reaches Graph. Every call is on RESOURCE, silent-only
// (a Save must never raise a Microsoft sign-in window by itself), and carries no
// headers option at all.
//
// beforeReplay is given for the writes: GraphClient calls it before answering a
// 401 by sending the write again, and does not send it if it names a reason.
// Without it the replay skipped the recheck, and its fresh token could quietly
// re-sign-in a mailbox whose Calendar edits were switched off in between.
function call(graph, profile, method, path, { query, body, beforeReplay } = {}) {
  const opts = { resource: RESOURCE, allowInteractive: false };
  if (query !== undefined) opts.query = query;
  if (body !== undefined) opts.body = body;
  if (beforeReplay !== undefined) opts.beforeReplay = beforeReplay;
  return graph.request(profile, method, path, opts);
}

function eventPath(eventId) {
  return '/me/events/' + encodeURIComponent(eventId);
}

function graphError(res, what) {
  const status = res && typeof res.status === 'number' ? res.status : 0;
  const err = res && res.json && res.json.error;
  const msg = err && typeof err.message === 'string' ? err.message.trim() : '';
  return `${what} (HTTP ${status})${msg ? ': ' + msg : '.'}`;
}

function reachError(e) {
  return `Could not reach Outlook for this mailbox: ${(e && e.message) || e}. Nothing was changed.`;
}

// Worded by what was attempted: an operator who deleted an event is not helped
// by being told to check whether it saved.
function unknownOutcome(detail, op) {
  const text = op === 'delete'
    ? `Could not confirm whether Outlook deleted this (${detail}). Check the calendar before deleting it again.`
    : `Could not confirm whether Outlook saved this (${detail}). Check the calendar before saving again.`;
  return refuse(text, { unknownOutcome: true });
}

// A write request that threw. GraphClient marks an error thrown before the
// request could leave (the token could not be minted) with beforeSend, and
// that is a clean failure: nothing reached Outlook, so the operator is not sent
// to look for an appointment that cannot exist, and a create's draft goes back
// to open rather than uncertain. Anything else may have been processed.
function sendFailure(e, op) {
  const detail = (e && e.message) || String(e);
  if (e && e.beforeSend === true) {
    if (e.afterRejected === true) {
      return refuse(`Outlook asked for a fresh sign-in and it could not be completed (${detail}). Outlook did not accept the request, so nothing was changed.`);
    }
    return refuse(`Could not sign in to Outlook for this mailbox (${detail}). Nothing was sent to Outlook.`);
  }
  return unknownOutcome(detail, op);
}

function goneResult() {
  return refuse('This event is no longer in Outlook. It was deleted, or moved to another folder.', { notFound: true });
}

// A write that did not come back with its documented success status. A 4xx is
// Graph refusing the request, so nothing was written. Anything else - a 5xx, a
// gateway timeout, a success status other than the documented one - may have
// been processed, so it is reported as unknown rather than as a clean failure
// the operator would simply save again.
function writeFailure(res, what, op) {
  const status = res && typeof res.status === 'number' ? res.status : 0;
  if (status >= 400 && status < 500) return refuse(graphError(res, what), { status });
  return unknownOutcome(`HTTP ${status}`, op);
}

async function checkIdentity(graph, profile, mbx) {
  const res = await call(graph, profile, 'GET', '/me', { query: { $select: 'id' } });
  if (!res || !res.ok) return graphError(res, 'Could not confirm which account is signed in for this mailbox, so nothing was changed');
  const id = res.json && res.json.id;
  if (typeof id !== 'string' || id !== profile.calendarEditUserId) {
    const who = mbx && typeof mbx.email === 'string' && mbx.email.trim() ? mbx.email.trim() : 'the mailbox account';
    return `A different account is signed in for this mailbox than the one that turned Calendar edits on, so nothing was changed. Turn Calendar edits off and on again in Mailboxes and sign in as ${who}. If Microsoft does not offer ${who}, remove the mailbox and connect it again.`;
  }
  return null;
}

async function fetchEvent(graph, profile, eventId) {
  const res = await call(graph, profile, 'GET', eventPath(eventId), { query: { $select: EVENT_SELECT } });
  if (res && res.status === 404) return { notFound: true };
  if (!res || !res.ok || !res.json || typeof res.json !== 'object') {
    return { error: graphError(res, 'Could not read this event from Outlook, so nothing was changed') };
  }
  return { event: res.json };
}

// An identical event already in this calendar: same subject, same start, same
// end, not cancelled. A double click, a save retried after a timeout, or
// re-creating an event calendarView has not returned yet would each otherwise
// make a second copy. What Graph does with a repeated transactionId is not
// documented, so this check is the recovery that is relied on, and a check
// that could not look at the whole slot refuses rather than passes.
async function findDuplicate(graph, profile, req) {
  let target = '/me/calendarView';
  let query = { startDateTime: req.start, endDateTime: req.end, $select: 'id,subject,start,end,isCancelled', $top: DUPLICATE_PAGE_SIZE };
  for (let page = 0; page < DUPLICATE_PAGES; page++) {
    const res = await call(graph, profile, 'GET', target, { query });
    if (!res || !res.ok) return { error: graphError(res, 'Could not check this calendar for an identical event, so nothing was created') };
    const body = res.json || {};
    for (const ev of Array.isArray(body.value) ? body.value : []) {
      if (!ev || ev.isCancelled === true) continue;
      if (ev.subject === req.subject
        && calendar.utcInstant(ev.start && ev.start.dateTime) === req.start
        && calendar.utcInstant(ev.end && ev.end.dateTime) === req.end) {
        return { duplicate: true };
      }
    }
    // The nextLink already carries the query, so it is not re-applied.
    const next = body['@odata.nextLink'];
    if (!next) return { duplicate: false };
    target = next;
    query = undefined;
  }
  // Still more pages after the last one this reads, so part of the slot was
  // never looked at and an identical event could be on a page not read.
  return {
    error: `This time slot holds more events than can be checked for an identical one (more than ${DUPLICATE_PAGES * DUPLICATE_PAGE_SIZE}), so nothing was created.`,
  };
}

// Built by hand for the warnings below: toLocaleTimeString can put a non-ASCII
// narrow space before AM/PM, and these strings are shown as they are.
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function localLabel(iso) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return 'no time';
  const h = d.getHours() % 12 || 12;
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${DOW[d.getDay()]} ${MON[d.getMonth()]} ${d.getDate()} ${h}:${mm}${d.getHours() < 12 ? 'am' : 'pm'}`;
}

// What Outlook stored, compared with what was sent, for the fields that were
// sent. A difference is not a failure - the write happened - but the operator is
// told, because the point of the preview was that the two would match. The
// subject itself is never quoted: the warning is shown on a page that may be on
// a shared screen with subjects hidden.
function echoDiffs(sent, json) {
  const got = json && typeof json === 'object' ? json : {};
  const out = [];
  if (has(sent, 'subject') && got.subject !== sent.subject) out.push('stored a different subject');
  if (has(sent, 'showAs') && got.showAs !== sent.showAs) out.push(`stored show as ${got.showAs || 'nothing'} instead of ${sent.showAs}`);
  for (const key of ['start', 'end']) {
    if (!has(sent, key)) continue;
    const echoed = got[key];
    const zone = echoed && echoed.timeZone;
    if (zone && !calendar.isUtcZone(zone)) {
      out.push(`returned the ${key} in ${zone}, so it could not be checked`);
      continue;
    }
    const want = calendar.utcInstant(sent[key].dateTime);
    const have = calendar.utcInstant(echoed && echoed.dateTime);
    if (have !== want) out.push(`stored the ${key} as ${have ? localLabel(have) : 'nothing'} instead of ${localLabel(want)}`);
  }
  return out;
}

function saved(json, diffs) {
  const out = { ok: true, event: calendar.flatten([json])[0] || null };
  if (diffs.length) out.warning = `Outlook saved this, but ${diffs.join('; ')}.`;
  return out;
}

// ---- the operations -------------------------------------------------------

// prior is the ledger's { uncertain, attempts } for this draft.
async function create(graph, ctx, req, prior) {
  const profile = ctx.profile;
  const uncertain = !!(prior && prior.uncertain);
  // For an uncertain draft, a copy of the current values or of any earlier
  // attempt that may have landed. Otherwise only the current values, and not
  // at all once the operator has confirmed Create another.
  const candidates = [{ subject: req.subject, start: req.start, end: req.end }];
  if (uncertain) {
    for (const a of (prior && Array.isArray(prior.attempts) ? prior.attempts : [])) {
      if (!candidates.some((c) => c.subject === a.subject && c.start === a.start && c.end === a.end)) candidates.push(a);
    }
  }
  if (uncertain || req.allowDuplicate !== true) {
    for (let i = 0; i < candidates.length; i++) {
      let dup;
      try {
        dup = await findDuplicate(graph, profile, candidates[i]);
      } catch (e) {
        return refuse(reachError(e));
      }
      if (dup.error) return refuse(dup.error);
      if (!dup.duplicate) continue;
      if (uncertain && i > 0) {
        // Found as the lost save sent it, before the operator changed the
        // fields. Its subject and times are not quoted: the page may be on a
        // shared screen with subjects hidden.
        return refuse('An earlier save of this event may already have created it in Outlook, with the subject and times it had when that save was sent. Check the calendar before saving again. To add another one anyway, close this editor and open a new one.');
      }
      if (uncertain) {
        // No duplicate flag, so the page does not offer Create another: the copy
        // found here is most likely the one the lost request made.
        return refuse('An event with this subject and exactly these times is already in this calendar, and the earlier save of this event may be what made it. Check the calendar before adding another. To add a second one anyway, close this editor and open a new one.');
      }
      return refuse('An event with this subject and exactly these times is already in this calendar. Create another only if you mean to have two.', { duplicate: true });
    }
  }

  const stale = recheckError(ctx);
  if (stale) return refuse(stale);
  const sent = createBody(req);
  let res;
  try {
    res = await call(graph, profile, 'POST', '/me/events', { body: sent, beforeReplay: () => recheckError(ctx) });
  } catch (e) {
    // Thrown before the request left: nothing to find in Outlook. Thrown
    // mid-request: Graph may or may not have created it.
    return sendFailure(e, 'create');
  }
  if (res && res.replayRefused) return refuse(res.replayRefused);
  if (!res || res.status !== 201) return writeFailure(res, 'Outlook did not create the event', 'create');

  const json = res.json && typeof res.json === 'object' ? res.json : {};
  const diffs = [];
  if (typeof json.id !== 'string' || !json.id) diffs.push('returned no id for the new event');
  diffs.push(...echoDiffs(sent, json));
  return saved(json, diffs);
}

async function update(graph, ctx, req, fresh, now) {
  const built = updateBody(fresh, req, now);
  if (built.error) return refuse(built.error);
  if (!Object.keys(built.body).length) return { ok: true, unchanged: true, event: calendar.flatten([fresh])[0] || null };

  const stale = recheckError(ctx);
  if (stale) return refuse(stale);
  let res;
  try {
    res = await call(graph, ctx.profile, 'PATCH', eventPath(req.eventId), { body: built.body, beforeReplay: () => recheckError(ctx) });
  } catch (e) {
    return sendFailure(e, 'update');
  }
  if (res && res.replayRefused) return refuse(res.replayRefused);
  if (res && res.status === 404) return goneResult();
  if (!res || res.status !== 200) return writeFailure(res, 'Outlook did not save the change', 'update');
  const json = res.json && typeof res.json === 'object' ? res.json : {};
  return saved(json, echoDiffs(built.body, json));
}

async function remove(graph, ctx, req) {
  const stale = recheckError(ctx);
  if (stale) return refuse(stale);
  const profile = ctx.profile;
  const path = eventPath(req.eventId);
  let res;
  try {
    res = await call(graph, profile, 'DELETE', path, { beforeReplay: () => recheckError(ctx) });
  } catch (e) {
    return sendFailure(e, 'delete');
  }
  if (res && res.replayRefused) return refuse(res.replayRefused);
  if (res && res.status === 404) return goneResult();
  if (!res || res.status !== 204) return writeFailure(res, 'Outlook did not delete the event', 'delete');

  // A 204 says Outlook accepted the delete. Reading the event back is what shows
  // it is gone: a regular id stops resolving once the item leaves the calendar.
  let warning = null;
  try {
    const check = await call(graph, profile, 'GET', path, { query: { $select: 'id' } });
    if (!check || check.status !== 404) {
      warning = check && check.ok
        ? 'Outlook accepted the delete but still returns this event. Check the calendar.'
        : `Outlook accepted the delete, but it could not be confirmed (HTTP ${check ? check.status : 0}). Check the calendar.`;
    }
  } catch {
    warning = 'Outlook accepted the delete, but it could not be confirmed. Check the calendar.';
  }
  const out = { ok: true };
  if (warning) out.warning = warning;
  return out;
}

async function change(graph, ctx, req, now) {
  let got;
  try {
    got = await fetchEvent(graph, ctx.profile, req.eventId);
  } catch (e) {
    return refuse(reachError(e));
  }
  if (got.notFound) return goneResult();
  if (got.error) return refuse(got.error);
  const fresh = got.event;

  // refusal is true rather than the reason, which is in error: the page moves
  // the dialog to its read-only card on it.
  const what = req.op === 'delete' ? 'deleted' : 'changed';
  const refusal = calendar.editRefusal(fresh);
  if (refusal) return refuse(`This event cannot be ${what} here: ${refusal}. Change it in Outlook.`, { refusal: true });

  // changeKey moves on every change made in Outlook. If-Match is not documented
  // for event update or delete, so this comparison is the concurrency check, and
  // a window of one round trip, between this read and the write, remains.
  if (fresh.changeKey !== req.changeKey) {
    const next = req.op === 'delete' ? 'Check the current values before deleting it.' : 'Check the current values and save again.';
    return refuse(`Changed in Outlook since you opened this. ${next}`, { conflict: true, current: slim(fresh) });
  }
  return req.op === 'delete' ? remove(graph, ctx, req) : update(graph, ctx, req, fresh, now);
}

// Everything but the draft bookkeeping. Everything that can be checked without
// Graph is checked before Graph is called, so a bad request costs no token, no
// request, and no chance of a partial write.
async function writeChecked(graph, ctx, req, now, prior) {
  const gated = gate(ctx);
  if (gated) return refuse(gated);
  const op = req.op;
  const bad = op === 'create'
    ? validateCreate(req, now)
    : eventIdError(req.eventId) || changeKeyError(req.changeKey) || (op === 'update' ? changesError(req, now) : null);
  if (bad) return refuse(bad);

  try {
    const who = await checkIdentity(graph, ctx.profile, ctx.mbx);
    if (who) return refuse(who);
  } catch (e) {
    return refuse(reachError(e));
  }
  return op === 'create' ? create(graph, ctx, req, prior) : change(graph, ctx, req, now);
}

// ---- entry points ---------------------------------------------------------

// The editor opening an existing event: { ok, event, refusal }, where refusal
// is null when the event may be changed and the reason otherwise.
async function getForEdit(graph, ctx, eventId) {
  const gated = gate(ctx);
  if (gated) return refuse(gated);
  const badId = eventIdError(eventId);
  if (badId) return refuse(badId);
  try {
    const who = await checkIdentity(graph, ctx.profile, ctx.mbx);
    if (who) return refuse(who);
    const got = await fetchEvent(graph, ctx.profile, eventId);
    if (got.notFound) return goneResult();
    if (got.error) return refuse(got.error);
    return { ok: true, event: slim(got.event), refusal: calendar.editRefusal(got.event) };
  } catch (e) {
    return refuse(reachError(e));
  }
}

// req is one of:
//   { op: 'create', mailboxId, draftId, subject, start, end, showAs, reminderMinutes, allowDuplicate? }
//   { op: 'update', mailboxId, eventId, changeKey, subject?, start?, end?, showAs? }
//   { op: 'delete', mailboxId, eventId, changeKey }
// Results: { ok: true, event?, warning?, unchanged? } or
//          { ok: false, error, conflict?, current?, notFound?, duplicate?, unknownOutcome?, refusal?, status? }
//
// drafts is main's ledger from createDraftLedger. A create is refused without
// one: the ledger is what keeps a create single-use, and what makes a retry
// after an unknown outcome run the identical-event check.
async function write(graph, ctx, req, { now = new Date(), drafts } = {}) {
  const op = req && typeof req === 'object' ? req.op : undefined;
  if (op !== 'create' && op !== 'update' && op !== 'delete') return refuse('Unknown calendar change.');
  if (op !== 'create') return writeChecked(graph, ctx, req, now, null);

  if (!drafts || typeof drafts.begin !== 'function' || typeof drafts.finish !== 'function') {
    return refuse('Refused: this create came without the draft ledger that keeps it single-use, so nothing was created.');
  }
  const begun = drafts.begin(req.draftId);
  if (begun.error) return refuse(begun.error);
  let res;
  try {
    res = await writeChecked(graph, ctx, req, now, { uncertain: begun.uncertain === true, attempts: begun.attempts || [] });
  } catch (e) {
    // The operations handle their own request failures, so this is a bug in
    // them. Where it threw is unknown, so the outcome is too.
    res = unknownOutcome((e && e.message) || String(e), 'create');
  }
  // What this save sent, so a retry after an unknown outcome can look for it.
  drafts.finish(req.draftId, res, { subject: req.subject, start: req.start, end: req.end });
  return res;
}

module.exports = {
  RESOURCE, EVENT_SELECT, SHOW_AS, DRAFTS_MAX,
  gate, editState, editView, editContext, recheckError, editConsentDecision, createDraftLedger,
  validateCreate, createBody, updateBody, getForEdit, write,
};
