// A Claude account's plan usage: the session (5 hour) and weekly allowances,
// as the claude.ai usage meters show them.
//
// The numbers come from the Agent SDK's /usage control request, which the SDK
// marks experimental (usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET).
// So this module reads only the documented fields of that answer and treats
// every one of them as optional: a renamed method or a reshaped answer leaves
// the section saying the usage is not available, never showing a wrong number.
// The answer also carries a long tail of undocumented keys (promotions, server
// code names); they are ignored, because a field nobody documented is one that
// can change meaning without notice.
//
// WHY NOT THE RATE LIMIT EVENT. Every Claude turn already carries a
// rate_limit_event with a utilization figure (see src/limits.js), and it would
// be free to read. But the SDK does not say what scale that figure is on, and
// a meter built on a guessed scale is wrong by a factor of a hundred the day
// the guess is wrong. A finished turn marks the cached answer stale instead,
// and the next look asks again.
//
// WHY A CACHE. Asking starts the Claude CLI, which takes around twenty seconds,
// so one answer serves every look for a while, and two looks at the same time
// share one request rather than starting two processes.
'use strict';

// How long an answer is shown before a look asks again on its own.
const FRESH_MS = 2 * 60 * 1000;
// The shortest gap between two requests for one account, even when the
// operator presses Refresh or a turn has marked the answer stale. The popped-out
// assistant can reach this channel and each request starts a process, so a
// page that asked in a loop must not be able to start them in a loop.
const MIN_GAP_MS = 20 * 1000;
// Longest a request may take before it is given up as failed.
const TIMEOUT_MS = 60 * 1000;

// The fixed windows, in the order the meters show them. Server-named per-model
// windows (model_scoped) follow, labelled with the name the server gives.
const WINDOWS = [
  ['five_hour', 'Session (5hr)'],
  ['seven_day', 'Weekly (7 day)'],
  ['seven_day_opus', 'Weekly Opus'],
  ['seven_day_sonnet', 'Weekly Sonnet'],
];

const PLAN_LABEL = { pro: 'Pro', max: 'Max', team: 'Team', enterprise: 'Enterprise' };

// A percentage the meter can draw: a finite number, clamped to 0-100 and
// rounded. Anything else is null, and the row is left out.
function pct(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

// An ISO reset time as epoch milliseconds, or null.
function resetMs(v) {
  if (typeof v !== 'string' || !v) return null;
  const n = Date.parse(v);
  return Number.isFinite(n) ? n : null;
}

// A server-supplied model name as a short plain label. It is text from outside,
// so it is kept to printable ASCII and a sane length before it reaches a page,
// which sets it with textContent in any case.
function modelLabel(v) {
  const s = String(v == null ? '' : v).replace(/[^\x20-\x7e]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
  return s || null;
}

// The SDK's /usage answer as the rows the panel draws:
//   { available: true, plan, rows: [{ key, label, pct, resetsAt }], extra }
// or { available: false, reason } when the account has no plan limits (an API
// key, Bedrock, Vertex) or the answer has no usable windows. extra is the
// extra-usage spend for the month when the plan has it switched on, in whole
// currency units; null otherwise.
function shape(resp) {
  if (!resp || typeof resp !== 'object') return { available: false, reason: 'The engine gave no usage answer.' };
  const plan = typeof resp.subscription_type === 'string' ? (PLAN_LABEL[resp.subscription_type] || null) : null;
  const rl = resp.rate_limits;
  if (resp.rate_limits_available === false || !rl || typeof rl !== 'object') {
    return { available: false, plan, reason: 'This Claude account reports no plan usage limits. It may not be signed in, or it uses an API key or a cloud provider rather than a claude.ai plan.' };
  }
  const rows = [];
  for (const [key, label] of WINDOWS) {
    const w = rl[key];
    if (!w || typeof w !== 'object') continue;
    const p = pct(w.utilization);
    if (p === null) continue;
    rows.push({ key, label, pct: p, resetsAt: resetMs(w.resets_at) });
  }
  if (Array.isArray(rl.model_scoped)) {
    const seen = new Set(rows.map((r) => r.label.toLowerCase()));
    for (const w of rl.model_scoped.slice(0, 8)) {
      if (!w || typeof w !== 'object') continue;
      const name = modelLabel(w.display_name);
      const p = pct(w.utilization);
      if (!name || p === null) continue;
      const label = 'Weekly ' + name;
      // The fixed windows already cover Opus and Sonnet when the server sends
      // both shapes; one row per window.
      if (seen.has(label.toLowerCase())) continue;
      seen.add(label.toLowerCase());
      rows.push({ key: 'model:' + name, label, pct: p, resetsAt: resetMs(w.resets_at) });
    }
  }
  if (!rows.length) return { available: false, plan, reason: 'The engine reported no usage windows for this account.' };
  let extra = null;
  const ex = rl.extra_usage;
  if (ex && typeof ex === 'object' && ex.is_enabled === true) {
    // monthly_limit and used_credits are in minor units of the currency (cents
    // for USD), per the SDK's type notes.
    const limit = Number(ex.monthly_limit);
    const used = Number(ex.used_credits);
    const currency = typeof ex.currency === 'string' && /^[A-Z]{3}$/.test(ex.currency) ? ex.currency : null;
    if (Number.isFinite(limit) && limit > 0 && Number.isFinite(used) && used >= 0 && currency) {
      extra = { used: used / 100, limit: limit / 100, currency, pct: Math.max(0, Math.min(100, Math.round((used / limit) * 100))) };
    }
  }
  return { available: true, plan, rows, extra };
}

// One cache per Assistant: answers by Claude account, a shared request while
// one is going, and the stale mark a finished turn sets.
//
// fetch(account) returns the SDK's raw /usage answer or throws. now() is the
// clock, so the tests can move it.
function createPlanUsage({ fetch, now = () => Date.now(), timeoutMs = TIMEOUT_MS } = {}) {
  const answers = new Map(); // account -> { at, view, stale }
  const going = new Map(); // account -> promise of the view
  const lastAsked = new Map(); // account -> when the last request started

  function run(account) {
    lastAsked.set(account, now());
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('the engine took too long to answer')), timeoutMs);
      timer.unref?.();
    });
    const p = Promise.race([Promise.resolve().then(() => fetch(account)), timeout])
      .then((resp) => shape(resp), (err) => ({ available: false, reason: 'Could not read plan usage: ' + String((err && err.message) || err).slice(0, 200) }))
      .then((view) => {
        clearTimeout(timer);
        const rec = { at: now(), view, stale: false };
        answers.set(account, rec);
        going.delete(account);
        return rec;
      });
    going.set(account, p);
    return p;
  }

  // The account's usage as { ...view, at, stale }. Answers from the cache when
  // it is fresh, or when the last request was too recent to start another;
  // otherwise asks. refresh asks even when the answer is fresh, within the gap.
  async function get(account, { refresh = false } = {}) {
    const key = String(account || 'default');
    if (going.has(key)) return out(await going.get(key));
    const rec = answers.get(key);
    const tooSoon = now() - (lastAsked.get(key) || -Infinity) < MIN_GAP_MS;
    const fresh = rec && !rec.stale && now() - rec.at < FRESH_MS;
    if (rec && (tooSoon || (fresh && !refresh))) return out(rec);
    return out(await run(key));
  }

  // What the cache holds for the account without asking, or null.
  function peek(account) {
    const rec = answers.get(String(account || 'default'));
    return rec ? out(rec) : null;
  }

  // A Claude turn finished: every account's answer may be behind now. Kept,
  // not dropped, so the section still shows the last numbers while it asks.
  function markStale() {
    for (const rec of answers.values()) rec.stale = true;
  }

  function out(rec) {
    return { ...rec.view, at: rec.at, stale: rec.stale };
  }

  return { get, peek, markStale };
}

module.exports = { shape, createPlanUsage, FRESH_MS, MIN_GAP_MS, TIMEOUT_MS };
