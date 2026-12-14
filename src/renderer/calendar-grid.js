'use strict';
// The Dashboard calendar's grid helpers: pure layout of events into days,
// slots and lanes, with no DOM of their own.
//
// One of the renderer scripts index.html loads in order (core.js first,
// app.js last). They are classic scripts sharing one global scope, so a name
// declared at the top of one is visible in the others. Code that runs while
// this file loads may only use names from this file or one loaded before it;
// functions called later, from events and state pushes, may use any.

// ---- calendar grid helpers
// Pure: no DOM, no state, no IPC. Upstream's calendar-grid test cut this block
// out of the file and ran it under several time zones, so everything these
// helpers use lives inside it.

// One 30-minute row, so an hour is 60px. DUPLICATED in style.css as the height
// of .calg-hour and .calg-slot, and the three must always agree: this positions
// every event and those draw the rows it is positioned against, so a mismatch
// puts every block at the wrong time with nothing erroring. It does not read the
// stylesheet, so the block stays runnable without a DOM (see above).
const CAL_SLOT_PX = 30;
const CAL_DAY_MIN = 1440;
const CAL_POLL_MS = 60 * 1000;
const CAL_MAX_BACKOFF_MS = 10 * 60 * 1000;
const CAL_DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const CAL_MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// In the order the dialog offers them, with Outlook's own word for each.
const CAL_SHOW_AS = [['busy', 'Busy'], ['tentative', 'Tentative'], ['free', 'Free'], ['workingElsewhere', 'Working elsewhere'], ['oof', 'Away']];
const CAL_REMINDERS = [null, 5, 15, 30, 60];
// The one time shape main accepts. Main refuses anything else rather than
// rounding it, so a value that does not already match is never sent.
const CAL_WIRE_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/;
const CAL_DAY_MS = 24 * 60 * 60 * 1000;

const calPad = (n) => String(n).padStart(2, '0');
const calDayKey = (d) => `${d.getFullYear()}-${calPad(d.getMonth() + 1)}-${calPad(d.getDate())}`;
const calWallMinutes = (d) => d.getHours() * 60 + d.getMinutes();

// "9am" where times are scanned, "9:00am" where one is being checked. Written
// out by hand rather than through toLocaleTimeString, whose output varies with
// the locale and can carry a narrow no-break space.
function calFmtMinutes(min, short) {
  const h24 = Math.floor(min / 60) % 24;
  const m = min % 60;
  const ap = h24 >= 12 ? 'pm' : 'am';
  const h = h24 % 12 || 12;
  return short && !m ? `${h}${ap}` : `${h}:${calPad(m)}${ap}`;
}
const calFmtTime = (d) => calFmtMinutes(calWallMinutes(d), true);
const calFmtClock = (d) => calFmtMinutes(calWallMinutes(d), false);
const calFmtDay = (d) => `${CAL_DOW[d.getDay()]} ${CAL_MON[d.getMonth()]} ${d.getDate()}`;

// 'YYYY-MM-DD' to its parts. A date that does not exist (Feb 30) is refused
// rather than rolled into the next month the way Date would.
function calParseDay(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  // Checked at noon, because no zone changes its clocks at noon.
  const t = new Date(y, mo - 1, d, 12);
  if (t.getFullYear() !== y || t.getMonth() !== mo - 1 || t.getDate() !== d) return null;
  return { y, m: mo, d };
}

function calAddDays(s, n) {
  const p = calParseDay(s);
  return p ? calDayKey(new Date(p.y, p.m - 1, p.d + n, 12)) : null;
}

// The read window as this page's own clock sees it: local midnight of the
// first day and of the day after the last, as UTC instants. Main works out the
// same two instants in its own zone and refuses the read when they differ.
// After Windows changes time zone the page follows at once but main's cached
// zone does not, and the two would otherwise disagree about which day an event
// is on without anything saying so.
function calWindowUtc(start, days) {
  const first = calParseDay(start);
  const last = calParseDay(calAddDays(start, days));
  if (!first || !last || !Number.isInteger(days) || days < 1) return null;
  return {
    start: new Date(first.y, first.m - 1, first.d).toISOString(),
    end: new Date(last.y, last.m - 1, last.d).toISOString(),
  };
}

// The UTC instant for a local wall-clock time on a date, in the exact form main
// accepts. Built from THAT date's own fields every time: today's offset plus
// arithmetic would put anything across a DST change an hour out, silently.
//
// ok is false when the time does not exist on that date. new Date(2026, 2, 8,
// 2, 30) quietly becomes 3:30am in a US zone, so the local getters are read back
// and compared, and a time in the spring-forward gap is refused rather than
// saved an hour late. 1440 is the next local midnight, for a block ending 12am.
function calInstantFor(dateStr, minutes) {
  const day = calParseDay(dateStr);
  if (!day || !Number.isInteger(minutes) || minutes < 0 || minutes > CAL_DAY_MIN) return { iso: null, ok: false };
  const d = new Date(day.y, day.m - 1, day.d, Math.floor(minutes / 60), minutes % 60);
  const want = minutes === CAL_DAY_MIN ? calParseDay(calAddDays(dateStr, 1)) : day;
  const ok = !Number.isNaN(d.getTime()) && !!want &&
    d.getFullYear() === want.y && d.getMonth() === want.m - 1 && d.getDate() === want.d &&
    calWallMinutes(d) === minutes % CAL_DAY_MIN;
  const iso = ok ? d.toISOString() : null;
  return iso && CAL_WIRE_ISO.test(iso) ? { iso, ok: true } : { iso: null, ok: false };
}

// A time from Graph or from main as an ISO instant, or null. Graph writes
// "2026-09-16T15:00:00.0000000" with no Z and means UTC, while Date.parse reads
// that very string as LOCAL time, so a bare value gets its Z here. A value
// labelled with any zone but UTC is refused: nothing asks Graph for local
// times, so one would mean the times are not what this code believes.
function calToIso(v) {
  let s = v;
  if (v && typeof v === 'object') {
    if (v.timeZone && !/^(UTC|Etc\/UTC)$/i.test(String(v.timeZone))) return null;
    s = v.dateTime;
  }
  s = String(s || '');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) return null;
  if (!/(Z|[+-]\d{2}:\d{2})$/i.test(s)) s += 'Z';
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

// Where each timed event sits in one day column. Placed by LOCAL wall clock, the
// way Outlook draws it, and clipped at the day's edges, so a block running past
// midnight shows on both days. Events that overlap share the column in
// side-by-side lanes. Extents are minutes from local midnight, and nothing is
// drawn shorter than 15 minutes, or a short hold becomes an unclickable sliver.
function calLayoutLanes(events, dayStart, dayEnd) {
  const d0 = dayStart.getTime();
  const d1 = dayEnd.getTime();
  const out = [];
  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || ev.allDay) continue;
    const s = Date.parse(ev.start);
    const e = Date.parse(ev.end);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) continue;
    // A zero-length appointment still sits somewhere, so it counts as 1ms long.
    if (s >= d1 || Math.max(e, s + 1) <= d0) continue;
    const clippedStart = s < d0;
    const clippedEnd = e > d1;
    const startMin = clippedStart ? 0 : calWallMinutes(new Date(s));
    let endMin = e >= d1 ? CAL_DAY_MIN : calWallMinutes(new Date(e));
    // The hour that repeats when the clocks go back can put the wall-clock end
    // before the start. The real length is drawn instead of nothing at all.
    if (endMin <= startMin) endMin = startMin + Math.round((Math.min(e, d1) - Math.max(s, d0)) / 60000);
    endMin = Math.min(CAL_DAY_MIN, Math.max(endMin, startMin + 15));
    out.push({ ev, startMin, endMin, lane: 0, lanes: 1, clippedStart, clippedEnd });
  }
  out.sort((a, b) => a.startMin - b.startMin || b.endMin - a.endMin);
  // Events that overlap, directly or through a chain of others, form a group
  // and share its lane count, so blocks in one group line up with each other.
  let group = [];
  let groupEnd = -1;
  const close = () => {
    const lanes = group.reduce((n, x) => Math.max(n, x.lane + 1), 1);
    for (const x of group) x.lanes = lanes;
    group = [];
    groupEnd = -1;
  };
  for (const item of out) {
    if (group.length && item.startMin >= groupEnd) close();
    const taken = new Set(group.filter((x) => x.endMin > item.startMin).map((x) => x.lane));
    let lane = 0;
    while (taken.has(lane)) lane++;
    item.lane = lane;
    group.push(item);
    groupEnd = Math.max(groupEnd, item.endMin);
  }
  if (group.length) close();
  return out;
}

// Everything loaded that a new or moved block would sit on top of, across every
// mailbox, private blocks and faded events included: booking over a private
// block is exactly the mistake drawing them exists to prevent. The event being
// changed does not overlap itself.
function calOverlaps(events, startIso, endIso, exclude) {
  const out = { total: 0, privateCount: 0, byOrg: [] };
  const s = Date.parse(startIso);
  const e = Date.parse(endIso);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return out;
  const counts = new Map();
  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev) continue;
    if (exclude && ev.id && ev.id === exclude.id && ev.mailboxId === exclude.mailboxId) continue;
    const es = Date.parse(ev.start);
    const ee = Date.parse(ev.end);
    if (!Number.isFinite(es) || !Number.isFinite(ee)) continue;
    if (!(es < e && Math.max(ee, es + 1) > s)) continue;
    out.total++;
    if (ev.private) { out.privateCount++; continue; }
    const org = ev.source || 'another calendar';
    counts.set(org, (counts.get(org) || 0) + 1);
  }
  out.byOrg = [...counts.entries()];
  return out;
}

function calOverlapText(o) {
  if (!o || !o.total) return '';
  const parts = o.byOrg.map(([org, n]) => `${n} in ${org}`);
  if (o.privateCount) parts.push(`${o.privateCount} private`);
  return `Overlaps ${o.total}: ${parts.join(', ')}`;
}

function calShowAsLabel(v) {
  const hit = CAL_SHOW_AS.find(([k]) => k === v);
  return hit ? hit[1] : v ? String(v) : 'Unknown';
}

function calFmtRange(startIso, endIso) {
  const s = new Date(startIso || NaN);
  const e = new Date(endIso || NaN);
  if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) return '(no valid time)';
  const sameDay = calDayKey(s) === calDayKey(e);
  return `${calFmtDay(s)}, ${calFmtClock(s)} - ${calFmtClock(e)}${sameDay ? '' : ' ' + calFmtDay(e)}`;
}

// The literal UTC values on the wire, cut from the very strings that are sent.
function calFmtUtcRange(startIso, endIso) {
  const a = String(startIso || '');
  const b = String(endIso || '');
  if (!CAL_WIRE_ISO.test(a) || !CAL_WIRE_ISO.test(b)) return '(no valid time)';
  const da = a.slice(0, 10);
  const db = b.slice(0, 10);
  return `${da} ${a.slice(11, 16)} - ${db === da ? '' : db + ' '}${b.slice(11, 16)} UTC`;
}

// What the dialog lists under "Will be written to Outlook". It is drawn from the
// very request object Save sends, so the two cannot disagree: if this says 15:00
// UTC, that is what main receives. A change lists only what differs.
function calPlanLines(req, mailbox, before) {
  const r = req || {};
  const b = before || {};
  const lines = [];
  lines.push('Calendar: ' + (mailbox ? [mailbox.org, mailbox.email, mailbox.cloudName || mailbox.cloud].filter(Boolean).join(' - ') : 'none chosen yet'));
  const sentAs = () => `Sent as ${calFmtUtcRange(r.start, r.end)}. Outlook shows the same moment in your time zone and records UTC as the zone it was saved in.`;
  if (r.op === 'create') {
    lines.push(r.allowDuplicate ? 'Action: Create, as a second appointment with this subject and time' : 'Action: Create');
    lines.push('When: ' + calFmtRange(r.start, r.end));
    lines.push(sentAs());
    lines.push('Subject: ' + r.subject);
    lines.push('Show as: ' + calShowAsLabel(r.showAs));
    lines.push('Reminder: ' + (r.reminderMinutes == null ? 'None' : r.reminderMinutes + ' minutes before'));
    lines.push('Attendees: none. Nobody is emailed.');
  } else if (r.op === 'update') {
    lines.push('Action: Change');
    const moved = 'start' in r || 'end' in r;
    lines.push(moved
      ? `When: ${calFmtRange(b.start, b.end)} -> ${calFmtRange(r.start, r.end)}`
      : `When: ${calFmtRange(b.start, b.end)}, unchanged`);
    if (moved) lines.push(sentAs());
    if ('subject' in r) lines.push(`Subject: ${b.subject == null ? '(not shown)' : b.subject} -> ${r.subject}`);
    if ('showAs' in r) lines.push(`Show as: ${calShowAsLabel(b.showAs)} -> ${calShowAsLabel(r.showAs)}`);
    lines.push('Attendees: none. Nobody is emailed.');
  } else if (r.op === 'delete') {
    lines.push('Action: Delete');
    lines.push('When: ' + calFmtRange(b.start, b.end));
    lines.push('Attendees: none. Nobody is notified.');
  }
  return lines;
}

// The one subject character rule, the same set main refuses: C0 controls, DEL,
// the C1 controls, and the Unicode line and paragraph separators. Written as
// char codes because a regex with escapes in it has twice reached this file as
// raw control bytes, and a set that differed from main's let Save send a
// subject main then refused.
function calHasControl(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029) return true;
  }
  return false;
}

function calSubjectProblem(subject) {
  if (!subject) return 'Enter a subject.';
  if (subject.length > 255) return 'Keep the subject to 255 characters or fewer.';
  if (calHasControl(subject)) return 'The subject has a control character in it. Retype it.';
  return '';
}

function calTimeProblem(dateStr, s, e, now) {
  if (!calParseDay(dateStr)) return 'Pick a date.';
  if (!s.ok || !e.ok) return 'That time does not exist on this date.';
  const a = Date.parse(s.iso);
  const b = Date.parse(e.iso);
  if (b <= a) return 'End must be after start.';
  // A 12am-to-12am block on the day the clocks go back is 25 hours long.
  if (b - a > CAL_DAY_MS) return 'Keep it to 24 hours or less.';
  if (a < now - 60 * CAL_DAY_MS || a > now + 730 * CAL_DAY_MS) return 'Pick a time between 60 days ago and two years from now.';
  return '';
}

// Why a mailbox cannot be written to from here, as advice that works for the
// reason it cannot. main sends editState beside canEdit: 'off', 'residency'
// (Calendar edits are on, but the mailbox is pinned to another Claude account,
// whose display name is requiredAccountName) or 'unverified' (on, with no
// recorded sign-in). Telling someone to turn on a switch that is already on
// sends them to a page with nothing to change.
function calEditsBlocked(mbx) {
  const m = mbx || {};
  const name = m.org || m.email || 'this mailbox';
  if (m.editState === 'residency') {
    const acct = m.requiredAccountName ? `the "${m.requiredAccountName}" Claude account` : 'another Claude account';
    return `Calendar edits are on for ${name}, but it is restricted to ${acct} for data residency. Switch to that account to change its calendar here.`;
  }
  if (m.editState === 'unverified') {
    return `Calendar edits for ${name} have no recorded sign-in. Turn Calendar edits off and on again in Mailboxes.`;
  }
  return `Calendar edits is not on for ${name}. Turn it on in Mailboxes.`;
}

// The note shown when an empty slot is clicked and no mailbox can take a new
// appointment. A mailbox whose edits are on but blocked gets its own advice;
// only when none is on at all is the operator sent to turn one on.
function calNeedEditsText(mailboxes) {
  const blocked = (Array.isArray(mailboxes) ? mailboxes : [])
    .filter((m) => m && (m.editState === 'residency' || m.editState === 'unverified'));
  if (!blocked.length) return 'To add events here, turn on Calendar edits for a mailbox in Mailboxes.';
  return blocked.map(calEditsBlocked).join(' ');
}

// A reason from main can carry a meeting's size, "emails its 12 attendees",
// and the size of a meeting is part of what hiding subjects hides: the grid's
// tooltip already leaves it out. Until subjects are shown or this one is
// revealed, main's phrase becomes a generic one, and any other wording that
// mentions attendees is replaced whole rather than trusted to carry no count.
const CAL_MEETING_REASON = 'It is a meeting with other people';
function calMeetingSafe(text, shown) {
  const s = String(text == null ? '' : text);
  if (shown || !/attendee/i.test(s)) return s;
  const swapped = s.replace(/Changing or deleting this emails its \d+ attendees?/g, CAL_MEETING_REASON);
  return /attendee/i.test(swapped) ? CAL_MEETING_REASON : swapped;
}

// Whether one mailbox was actually read in a calendar result: listed among the
// sources, with no problem of its own. A result for the whole page can arrive
// with one mailbox failed beside another that read fine, and its events then
// hold nothing at all for the failed one. Absent is not the same as deleted.
function calMailboxReadOk(data, mailboxId) {
  if (!data || typeof data !== 'object' || !mailboxId) return false;
  const sources = Array.isArray(data.sources) ? data.sources : [];
  const problems = Array.isArray(data.problems) ? data.problems : [];
  return sources.some((s) => s && s.mailboxId === mailboxId) && !problems.some((p) => p && p.mailboxId === mailboxId);
}

// The request the dialog would send right now, and why Save is off if it is.
// Built fresh from the fields, frozen, drawn, and sent as it is.
//
// A change carries only what differs. An untouched subject is compared exactly
// as it stands, before any trimming, so one Outlook stores with a stray space is
// not quietly rewritten. Start and end always travel together, because Graph
// recalculates whichever one a PATCH leaves out. The subject is left out
// entirely unless it is on screen: a hidden field saved blank would blank the
// appointment in Outlook.
function calBuildRequest(ed, mailboxes, subjectsShown, now) {
  const f = ed.fields || {};
  const mailboxId = String((ed.mode === 'create' ? f.mailboxId : ed.mailboxId) || '');
  const mbx = (Array.isArray(mailboxes) ? mailboxes : []).find((m) => m && m.id === mailboxId) || null;
  const lost = !mbx ? 'Choose the Outlook calendar to write to.' : mbx.canEdit !== true ? calEditsBlocked(mbx) : '';
  if (ed.mode === 'create') {
    const subject = String(f.subject == null ? '' : f.subject).trim();
    const s = calInstantFor(f.date, f.start);
    const e = calInstantFor(f.date, f.end);
    const req = {
      op: 'create', mailboxId, draftId: ed.draftId || '', subject,
      start: s.iso, end: e.iso, showAs: f.showAs, reminderMinutes: f.reminder == null ? null : f.reminder,
    };
    if (ed.duplicate) req.allowDuplicate = true;
    const problem = lost || (ed.draftId ? '' : 'Getting a new appointment ready...') ||
      calSubjectProblem(subject) || calTimeProblem(f.date, s, e, now);
    return { req: Object.freeze(req), problem };
  }
  const req = { op: ed.confirmDelete ? 'delete' : 'update', mailboxId, eventId: ed.eventId, changeKey: ed.changeKey };
  if (ed.confirmDelete) return { req: Object.freeze(req), problem: lost };
  const b = ed.base || {};
  let problem = '';
  if ((subjectsShown || ed.revealed) && b.subjectKnown && f.subject !== b.subject) {
    const subject = String(f.subject == null ? '' : f.subject).trim();
    if (subject !== b.subject) {
      req.subject = subject;
      problem = calSubjectProblem(subject);
    }
  }
  if (f.date !== b.date || f.start !== b.startMin || f.end !== b.endMin) {
    const s = calInstantFor(f.date, f.start);
    const e = calInstantFor(f.date, f.end);
    req.start = s.iso;
    req.end = e.iso;
    problem = problem || calTimeProblem(f.date, s, e, now);
  }
  if (f.showAs !== b.showAs) req.showAs = f.showAs;
  if (!('subject' in req) && !('start' in req) && !('showAs' in req)) problem = problem || 'Nothing has changed yet.';
  return { req: Object.freeze(req), problem: lost || problem };
}

// What the grid is drawing, as one string. The grid is rebuilt only when this
// changes, so a poll that finds nothing new, or a state push about something
// else entirely, cannot eat a click, drop focus, or throw the scroll position.
function calGridSignature(view, events) {
  const v = view || {};
  const head = [
    v.start, v.days, v.subjects ? 1 : 0, v.narrow ? 1 : 0,
    (v.editable || []).slice().sort().join(','), (v.sources || []).join(','), v.today, v.veil || '',
  ].join('|');
  const rows = (Array.isArray(events) ? events : []).filter(Boolean).map((e) => [
    e.mailboxId || '', e.id || '', e.start, e.end, e.changeKey || '', e.allDay ? 1 : 0, e.private ? 1 : 0,
    e.minor ? 1 : 0, e.editable === true ? 1 : 0, e.source || '', v.subjects ? e.subject || '' : '',
    v.subjects ? e.lockReason || '' : '',
  ].join('|'));
  rows.sort();
  return head + '\n' + rows.join('\n');
}

// Retry-After arrives either as seconds or as an HTTP date.
function calRetryAfterMs(value, now) {
  if (value == null || value === '') return 0;
  const s = String(value).trim();
  if (/^\d+$/.test(s)) return Number(s) * 1000;
  const t = Date.parse(s);
  return Number.isFinite(t) ? Math.max(0, t - now) : 0;
}

// After a failed or throttled read: the larger of Retry-After and double the
// last interval, never more than ten minutes.
function calNextBackoff(prevMs, retryAfterMs) {
  const doubled = Math.max(CAL_POLL_MS, Number(prevMs) || 0) * 2;
  return Math.min(CAL_MAX_BACKOFF_MS, Math.max(doubled, Number(retryAfterMs) || 0));
}

// A mailbox problem that is not a failed read: a residency skip (no read was
// attempted under this account) or a mailbox main holds back until someone
// signs it in again (main backs those off itself). Neither slows this page's
// poll, marks the refresh failed, or is drawn as a failure. Nor does a problem
// main marks pending: a sign-in window still open, a read still running or past
// its cap, or a mailbox main is spacing out after silent sign-in timeouts. Nor
// does a read that came back but was cut short by its page cap (truncated):
// its events are drawn and its note says some may be missing.
function calSkipProblem(p) {
  return !!p && (p.residency === true || p.signInRequired === true || p.pending === true || p.truncated === true);
}

// What becomes of an appointment written from this page, on each render.
// 'draw': main's own answer is drawn. Inside its two minutes, and for as long
//   after as no read of its OWN mailbox has succeeded since the write. A read
//   that failed for that mailbox says nothing about the appointment: judged
//   against one, a confirmed create was reported as missing, and a confirmed
//   delete or move went back to how it was on screen.
// 'missing': a created block that a successful read still does not return.
// 'drop': the server has spoken.
// mailboxRead is whether the loaded data holds a successful read of the hold's
// mailbox. The read that follows a write starts in the same millisecond the
// write landed, so that read counts: a strict comparison skipped it, and a
// created block that never reached Outlook was dropped without a word.
function calHoldVerdict(hold, now, dataReadAt, mailboxRead, serverHasIt, covered) {
  if (now <= hold.until) return 'draw';
  if (!mailboxRead || dataReadAt < hold.writtenAt) return 'draw';
  return hold.created && !serverHasIt && covered ? 'missing' : 'drop';
}

// The Start and End lists: quarter hours, plus the exact minutes already in
// play, so an appointment made in Outlook at 8:10 is offered 8:10 and never
// snapped to 8:00 or 8:15 on Save.
function calTimeOptions(from, to, extra) {
  const mins = new Set();
  for (let m = from; m <= to; m += 15) mins.add(m);
  for (const x of extra) if (Number.isInteger(x) && x >= 0 && x <= CAL_DAY_MIN) mins.add(x);
  return [...mins].sort((a, b) => a - b).map((m) => [String(m), m === CAL_DAY_MIN ? '12:00am, next day' : calFmtMinutes(m, false)]);
}

// Loads an event main has just read fresh into the editor. False when it cannot
// be offered for change at all, with the reason left on ed.readonly, and the
// dialog then shows it read-only rather than risking a move on Save.
//
// Length and day are judged by UTC instants, the way main's editRefusal judges
// them. Wall-clock minutes cannot judge either: a zero-length block, and one
// inside the hour that repeats when the clocks go back, both have an end at or
// before their start on the clock, and both used to be refused as "does not
// start and end on the same day", which was not true of either.
function calApplyBase(ed, ev) {
  const s = ev && calToIso(ev.start);
  const e = ev && calToIso(ev.end);
  if (!s || !e || typeof ev.changeKey !== 'string' || !ev.changeKey) {
    ed.readonly = 'Microsoft Dev Console could not read this appointment completely, so it leaves it alone.';
    return false;
  }
  const a = Date.parse(s);
  const b = Date.parse(e);
  // Worded exactly as main words the same refusal.
  if (b <= a) {
    ed.readonly = 'It has no duration';
    return false;
  }
  if (b - a > CAL_DAY_MS) {
    ed.readonly = 'Lasts more than 24 hours';
    return false;
  }
  const sd = new Date(a);
  const date = calDayKey(sd);
  // Ending exactly at the next local midnight is still one day: that is how an
  // 11pm-to-midnight block is stored.
  const toMidnight = b === new Date(sd.getFullYear(), sd.getMonth(), sd.getDate() + 1).getTime();
  if (!toMidnight && calDayKey(new Date(b)) !== date) {
    ed.readonly = 'It does not start and end on the same day.';
    return false;
  }
  const startMin = calWallMinutes(sd);
  const endMin = toMidnight ? CAL_DAY_MIN : calWallMinutes(new Date(b));
  const subject = typeof ev.subject === 'string' ? ev.subject : null;
  const showAs = typeof ev.showAs === 'string' ? ev.showAs : '';
  ed.changeKey = ev.changeKey;
  ed.base = {
    subject,
    subjectKnown: subject !== null,
    start: s,
    end: e,
    showAs,
    date,
    startMin,
    endMin,
    // The lists hold wall-clock minutes on one date, and some real times do not
    // fit them: an end that reads earlier than its start inside the repeated
    // fall-back hour, a time with seconds in it, or minutes that date maps to a
    // different instant. Those could not be sent back exactly, so the time stays
    // locked and only the other fields can change.
    timesLocked: endMin <= startMin || calInstantFor(date, startMin).iso !== s || calInstantFor(date, endMin).iso !== e,
  };
  ed.fields = { mailboxId: ed.mailboxId, subject: subject || '', date, start: startMin, end: endMin, showAs, reminder: null };
  return true;
}

// ---- end calendar grid helpers
