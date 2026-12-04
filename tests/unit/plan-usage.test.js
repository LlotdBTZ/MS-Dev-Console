// Plan usage (src/plan-usage.js): which rows the panel draws from the SDK's
// experimental /usage answer, and how often the CLI is started to ask.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { shape, createPlanUsage, FRESH_MS, MIN_GAP_MS } = require('../../src/plan-usage');

// The documented part of a real enterprise answer, plus the kind of
// undocumented keys the server also sends.
function answer(over = {}) {
  return {
    subscription_type: 'enterprise',
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 50, resets_at: '2026-11-16T21:10:00.362129+00:00' },
      seven_day: { utilization: 14, resets_at: '2026-11-19T22:00:00.362152+00:00' },
      seven_day_opus: null,
      seven_day_sonnet: null,
      seven_day_oauth_apps: null,
      some_code_name: { utilization: 99 },
      model_scoped: [{ display_name: 'Fable', utilization: 0, resets_at: '2026-11-19T22:00:00+00:00' }],
      extra_usage: { is_enabled: true, monthly_limit: 10000, used_credits: 250, utilization: null, currency: 'USD' },
    },
    ...over,
  };
}

test('shape: the session, weekly and per-model rows in meter order, undocumented keys ignored', () => {
  const v = shape(answer());
  assert.equal(v.available, true);
  assert.equal(v.plan, 'Enterprise');
  assert.deepEqual(v.rows.map((r) => [r.label, r.pct]), [
    ['Session (5hr)', 50],
    ['Weekly (7 day)', 14],
    ['Weekly Fable', 0],
  ]);
  assert.equal(v.rows[0].resetsAt, Date.parse('2026-11-16T21:10:00.362129+00:00'));
  assert.deepEqual(v.extra, { used: 2.5, limit: 100, currency: 'USD', pct: 3 });
});

test('shape: no plan limits (API key, Bedrock, Vertex) is unavailable, not zero', () => {
  const v = shape({ subscription_type: null, rate_limits_available: false, rate_limits: null });
  assert.equal(v.available, false);
  assert.match(v.reason, /no plan usage limits/);
  assert.equal(shape(null).available, false);
  assert.equal(shape({ rate_limits_available: true, rate_limits: {} }).available, false);
});

test('shape: a percentage that is not a number leaves its row out; others are clamped', () => {
  const v = shape(answer({ rate_limits: {
    five_hour: { utilization: null, resets_at: null },
    seven_day: { utilization: 140.6, resets_at: 'not a date' },
    seven_day_sonnet: { utilization: '7', resets_at: null },
  } }));
  assert.deepEqual(v.rows.map((r) => [r.key, r.pct, r.resetsAt]), [
    ['seven_day', 100, null],
    ['seven_day_sonnet', 7, null],
  ]);
  assert.equal(v.extra, null);
});

test('shape: server model names are cleaned, capped, and not doubled with a fixed window', () => {
  const v = shape(answer({ rate_limits: {
    seven_day_opus: { utilization: 20, resets_at: null },
    model_scoped: [
      { display_name: 'Opus', utilization: 20 },
      { display_name: 'Naïve\u0007 <b>x</b>' + 'y'.repeat(60), utilization: 1 },
      { display_name: '', utilization: 5 },
    ],
  } }));
  const labels = v.rows.map((r) => r.label);
  assert.deepEqual(labels.slice(0, 1), ['Weekly Opus']);
  assert.equal(labels.filter((l) => l === 'Weekly Opus').length, 1);
  assert.equal(labels.length, 2);
  assert.ok(/^Weekly Nave <b>x<\/b>y+$/.test(labels[1]));
  assert.ok(labels[1].length <= 'Weekly '.length + 40);
});

test('shape: extra usage only when switched on with a currency and a limit', () => {
  const off = shape(answer({ rate_limits: { five_hour: { utilization: 1 }, extra_usage: { is_enabled: false, monthly_limit: 100, used_credits: 0, currency: 'USD' } } }));
  assert.equal(off.extra, null);
  const noCur = shape(answer({ rate_limits: { five_hour: { utilization: 1 }, extra_usage: { is_enabled: true, monthly_limit: 100, used_credits: 0 } } }));
  assert.equal(noCur.extra, null);
});

function clock() {
  let t = 1_000_000;
  return { now: () => t, move: (ms) => { t += ms; } };
}

test('cache: one request serves looks while fresh; two looks at once share one request', async () => {
  const c = clock();
  let calls = 0;
  const pu = createPlanUsage({ now: c.now, fetch: async () => { calls++; return answer(); } });
  const [a, b] = await Promise.all([pu.get('default'), pu.get('default')]);
  assert.equal(calls, 1);
  assert.equal(a.available, true);
  assert.deepEqual(a, b);
  c.move(FRESH_MS - 1);
  await pu.get('default');
  assert.equal(calls, 1);
  c.move(2);
  await pu.get('default');
  assert.equal(calls, 2);
});

test('cache: refresh and a stale mark ask again, but never inside the minimum gap', async () => {
  const c = clock();
  let calls = 0;
  const pu = createPlanUsage({ now: c.now, fetch: async () => { calls++; return answer(); } });
  await pu.get('a');
  await pu.get('a', { refresh: true });
  assert.equal(calls, 1, 'refresh right after a request is held to the gap');
  pu.markStale();
  const held = await pu.get('a');
  assert.equal(calls, 1);
  assert.equal(held.stale, true, 'the last numbers are still shown, marked stale');
  c.move(MIN_GAP_MS);
  const fresh = await pu.get('a');
  assert.equal(calls, 2);
  assert.equal(fresh.stale, false);
  c.move(MIN_GAP_MS);
  await pu.get('a', { refresh: true });
  assert.equal(calls, 3);
});

test('cache: accounts are kept apart', async () => {
  const seen = [];
  const pu = createPlanUsage({ fetch: async (acc) => { seen.push(acc); return answer(); } });
  await pu.get('work');
  await pu.get('personal');
  await pu.get('work');
  assert.deepEqual(seen, ['work', 'personal']);
  assert.equal(pu.peek('other'), null);
});

test('cache: a failed or slow request is an unavailable answer, not a throw', async () => {
  const c = clock();
  const pu = createPlanUsage({ now: c.now, fetch: async () => { throw new Error('method missing'); } });
  const v = await pu.get('x');
  assert.equal(v.available, false);
  assert.match(v.reason, /method missing/);

  const slow = createPlanUsage({ timeoutMs: 20, fetch: () => new Promise(() => {}) });
  const s = await slow.get('y');
  assert.equal(s.available, false);
  assert.match(s.reason, /too long/);
});
