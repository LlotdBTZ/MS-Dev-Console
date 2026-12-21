// Graph throttle retry (GraphClient.request retryThrottle) and the bounded
// fan-out (src/map-limit.js) the drift sweep uses. Before, a 429 in the sweep
// became a silent "unknown" check, and every directory role's members were
// requested at once.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { GraphClient, retryAfterMs, THROTTLE_MAX_WAIT_MS } = require('../../src/graph-client');
const { mapLimit } = require('../../src/map-limit');

// A client whose fetch answers from a script and whose sleep is recorded.
function client(t, answers) {
  const waits = [];
  const seen = [];
  const auth = { getToken: async () => ({ token: 't', endpoint: 'https://graph.microsoft.com' }), invalidate() {} };
  const c = new GraphClient(auth, { sleep: async (ms) => { waits.push(ms); } });
  const realFetch = global.fetch;
  let k = 0;
  global.fetch = async (url, init) => {
    seen.push({ url, method: init.method });
    const a = answers[Math.min(k++, answers.length - 1)];
    return { status: a.status, ok: a.status >= 200 && a.status < 300, headers: { get: (h) => (h.toLowerCase() === 'retry-after' ? a.retryAfter || null : null) }, text: async () => JSON.stringify(a.json || {}) };
  };
  t.after(() => { global.fetch = realFetch; });
  return { c, waits, seen };
}

const P = { id: 'p1', cloud: 'commercial' };

test('a throttled GET is waited out for as long as Retry-After asks, then succeeds', async (t) => {
  const { c, waits, seen } = client(t, [{ status: 429, retryAfter: '3' }, { status: 200, json: { value: [1] } }]);
  const res = await c.request(P, 'GET', '/users', { retryThrottle: {} });
  assert.equal(res.ok, true);
  assert.deepEqual(waits, [3000]);
  assert.equal(seen.length, 2);
});

test('the wait is capped, the tries are bounded, and the last throttle is returned', async (t) => {
  const { c, waits, seen } = client(t, [{ status: 429, retryAfter: '600' }]);
  const res = await c.request(P, 'GET', '/users', { retryThrottle: {} });
  assert.equal(res.status, 429);
  assert.deepEqual(waits, [THROTTLE_MAX_WAIT_MS, THROTTLE_MAX_WAIT_MS]);
  assert.equal(seen.length, 3, 'the first try and two retries');
});

test('no Retry-After: a short growing wait; a 503 without one is not a throttle', async (t) => {
  const a = client(t, [{ status: 429 }, { status: 429 }, { status: 200 }]);
  assert.equal((await a.c.request(P, 'GET', '/x', { retryThrottle: {} })).ok, true);
  assert.deepEqual(a.waits, [5000, 10000]);
  const b = client(t, [{ status: 503 }]);
  assert.equal((await b.c.request(P, 'GET', '/x', { retryThrottle: {} })).status, 503);
  assert.deepEqual(b.waits, []);
});

test('nothing is retried unless asked, a write is never retried, and a stopped caller is not kept waiting', async (t) => {
  const a = client(t, [{ status: 429, retryAfter: '1' }]);
  await a.c.request(P, 'GET', '/x');
  assert.equal(a.seen.length, 1, 'the agent\'s tools do not opt in');
  const b = client(t, [{ status: 429, retryAfter: '1' }]);
  await b.c.request(P, 'POST', '/groups', { body: {}, retryThrottle: {} });
  assert.equal(b.seen.length, 1, 'a throttled write is the caller\'s to repeat');
  const ctl = new AbortController();
  ctl.abort();
  const d = client(t, [{ status: 429, retryAfter: '1' }]);
  await d.c.request(P, 'GET', '/x', { retryThrottle: { signal: ctl.signal } });
  assert.deepEqual(d.waits, []);
});

test('requestAll retries a throttled page instead of failing the whole walk', async (t) => {
  const { c, waits } = client(t, [
    { status: 200, json: { value: [1], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/users?$skiptoken=a' } },
    { status: 429, retryAfter: '2' },
    { status: 200, json: { value: [2] } },
  ]);
  const res = await c.requestAll(P, '/users', { retryThrottle: {} });
  assert.equal(res.ok, true);
  assert.deepEqual(res.json.value, [1, 2]);
  assert.deepEqual(waits, [2000]);
});

test('retryAfterMs reads seconds and HTTP dates, and nothing else', () => {
  assert.equal(retryAfterMs('7'), 7000);
  assert.equal(retryAfterMs(7), 7000);
  assert.equal(retryAfterMs(''), null);
  assert.equal(retryAfterMs('soon'), null);
  const inFive = new Date(Date.now() + 5000).toUTCString();
  assert.ok(retryAfterMs(inFive) > 0 && retryAfterMs(inFive) <= 5000);
});

test('mapLimit keeps order and never runs more than the limit at once', async () => {
  let running = 0;
  let peak = 0;
  const out = await mapLimit([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 4, async (x) => {
    running++;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 5 + (x % 3)));
    running--;
    return x * 2;
  });
  assert.deepEqual(out, [2, 4, 6, 8, 10, 12, 14, 16, 18, 20]);
  assert.ok(peak <= 4 && peak >= 2, String(peak));
  assert.deepEqual(await mapLimit([], 4, async () => 1), []);
  await assert.rejects(mapLimit([1, 2], 2, async (x) => { if (x === 2) throw new Error('boom'); return x; }), /boom/);
});

// Code review follow-ups (2026-12-15).
test('stopping ends a wait at once, and nothing is sent after it', async (t) => {
  const { abortableSleep } = require('../../src/graph-client');
  const ctl = new AbortController();
  const started = Date.now();
  setTimeout(() => ctl.abort(), 20);
  await abortableSleep(60000, ctl.signal);
  assert.ok(Date.now() - started < 5000, 'the 60 s wait ended when the signal aborted');
  // Through the client: the sleep aborts mid-wait and no retry is sent.
  const seen = [];
  const auth = { getToken: async () => ({ token: 't', endpoint: 'https://graph.microsoft.com' }), invalidate() {} };
  const ctl2 = new AbortController();
  const c = new GraphClient(auth, { sleep: async (ms, signal) => { ctl2.abort(); return abortableSleep(ms, signal); } });
  const realFetch = global.fetch;
  global.fetch = async (url) => { seen.push(url); return { status: 429, ok: false, headers: { get: () => '30' }, text: async () => '{}' }; };
  t.after(() => { global.fetch = realFetch; });
  const res = await c.request(P, 'GET', '/x', { retryThrottle: { signal: ctl2.signal } });
  assert.equal(res.status, 429);
  assert.equal(seen.length, 1, 'no request after the stop');
});

test('a shared budget bounds the waiting across requests', async (t) => {
  const { c, waits, seen } = client(t, [{ status: 429, retryAfter: '20' }]);
  const budget = { ms: 50000 };
  await c.request(P, 'GET', '/a', { retryThrottle: { budget } });
  await c.request(P, 'GET', '/b', { retryThrottle: { budget } });
  // 20 + 20 fit in 50; the third 20 does not, and nothing waits past it.
  assert.deepEqual(waits, [20000, 20000]);
  assert.equal(budget.ms, 10000);
  assert.equal(seen.length, 3 + 1, '/a: the first try and two retries; /b: one try, its wait did not fit');
});

test('mapLimit starts nothing new after a call fails', async () => {
  const started = [];
  await assert.rejects(mapLimit([1, 2, 3, 4, 5, 6], 1, async (x) => { started.push(x); if (x === 2) throw new Error('stop'); return x; }), /stop/);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(started, [1, 2]);
});
