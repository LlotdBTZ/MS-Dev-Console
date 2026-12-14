// Fixes from the second batch of the code review: local dates, a calendar read
// cut short by its page cap, the Graph request timeout, and HTML-to-text on
// hostile input.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { localDate } = require('../../src/local-date');
const calendar = require('../../src/calendar');
const { GraphClient } = require('../../src/graph-client');
const webfetch = require('../../src/webfetch');

test('localDate is the local calendar date, not the UTC one', () => {
  // 11:30 pm local on the 12th is the 13th in UTC for anyone west of UTC; the
  // operator's date is still the 12th.
  const lateEvening = new Date(2026, 10, 12, 23, 30);
  assert.equal(localDate(lateEvening), '2026-11-12');
  assert.equal(localDate(new Date(2026, 0, 5, 0, 1)), '2026-01-05');
  assert.match(localDate(), /^\d{4}-\d{2}-\d{2}$/);
  assert.match(localDate(new Date('not a date')), /^\d{4}-\d{2}-\d{2}$/, 'an invalid date falls back to now');
});

// A Graph client whose calendarView answers with a page and a nextLink forever.
function endlessCalendar() {
  let calls = 0;
  return {
    get calls() { return calls; },
    request: async () => {
      calls += 1;
      const n = calls;
      return {
        ok: true,
        status: 200,
        json: {
          value: [{ id: 'e' + n, subject: 'Event ' + n, start: { dateTime: '2026-11-12T15:00:00.0000000' }, end: { dateTime: '2026-11-12T16:00:00.0000000' }, showAs: 'busy' }],
          '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/calendarView?$skiptoken=' + n,
        },
      };
    },
  };
}

test('a calendar read stopped by its page cap says it is truncated', async () => {
  const graph = endlessCalendar();
  const res = await calendar.read(graph, { calendarEnabled: true }, { now: new Date(2026, 10, 12, 9), maxPages: 3 });
  assert.equal(res.ok, true);
  assert.equal(res.truncated, true);
  assert.equal(graph.calls, 3, 'reads exactly maxPages pages');
});

test('a complete calendar read carries no truncated flag', async () => {
  const graph = { request: async () => ({ ok: true, status: 200, json: { value: [] } }) };
  const res = await calendar.read(graph, { calendarEnabled: true }, { now: new Date(2026, 10, 12, 9) });
  assert.equal(res.ok, true);
  assert.equal('truncated' in res, false);
});

test('a truncated read is drawn with a note, not counted as a failed read', () => {
  const mailbox = { id: 'm1', org: 'Contoso', cloud: 'commercial' };
  const merged = calendar.mergeReads([{ mailbox, result: { ok: true, events: [], truncated: true } }]);
  assert.equal(merged.sources.length, 1, 'the mailbox still counts as read');
  assert.equal(merged.problems.length, 1);
  assert.equal(merged.problems[0].truncated, true);
  assert.match(merged.problems[0].error, /some may be missing/);
});

// A token broker and a fetch that never answers, so only the timeout ends it.
function hangingGraph(t) {
  const realFetch = global.fetch;
  global.fetch = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
  });
  t.after(() => { global.fetch = realFetch; });
  const auth = { getToken: async () => ({ token: 'test-token', endpoint: 'https://graph.microsoft.com' }), invalidate() {} };
  return new GraphClient(auth);
}

test('a Graph read that never answers times out as a status 0 failure', async (t) => {
  const client = hangingGraph(t);
  const res = await client.request({ id: 'p1' }, 'GET', '/me', { timeoutMs: 50 });
  assert.equal(res.ok, false);
  assert.equal(res.status, 0);
  assert.equal(res.timedOut, true);
  assert.match(res.json.error.message, /did not answer within/);
});

test('a timed-out write warns that it may have been applied', async (t) => {
  const client = hangingGraph(t);
  const res = await client.request({ id: 'p1' }, 'PATCH', '/policies/x', { body: { a: 1 }, timeoutMs: 50 });
  assert.equal(res.timedOut, true);
  assert.match(res.json.error.message, /may or may not have been applied/);
});

test('htmlToText stays fast on a page of unclosed tags', () => {
  const started = Date.now();
  webfetch.htmlToText('<'.repeat(512 * 1024));
  webfetch.htmlToText('<a'.repeat(256 * 1024));
  assert.ok(Date.now() - started < 1000, 'took ' + (Date.now() - started) + ' ms');
});
