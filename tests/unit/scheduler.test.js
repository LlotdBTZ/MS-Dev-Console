// The background scheduler's tick (src/scheduler.js): one unattended agent
// turn on one queued ticket. These pin what each way a run can end does to the
// ticket, the attempt count, the account hold and the record, so the tick can
// be reorganized without changing any of it. Everything is faked: no agent, no
// ticket repo, no clock beyond real milliseconds.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { Scheduler } = require('../../src/scheduler');

// An in-memory ticket store with just what the scheduler calls.
function fakeTickets(tickets) {
  const byId = new Map(tickets.map((t) => [t.id, { meta: { ...t, attempts: 0, claimedBy: null } }]));
  const view = (rec) => ({ ...rec.meta });
  return {
    byId,
    releaseStale() {},
    list({ status } = {}) { return [...byId.values()].filter((r) => !status || r.meta.status === status).map(view); },
    read(id) { const r = byId.get(id); return r ? { meta: { ...r.meta } } : null; },
    claim(id, holder) {
      const r = byId.get(id);
      if (!r) return { error: 'no such ticket' };
      if (r.meta.claimedBy && r.meta.claimedBy !== holder) return { error: 'held by someone else' };
      r.meta.claimedBy = holder;
      return { ok: true };
    },
    release(id) { const r = byId.get(id); if (r) r.meta.claimedBy = null; return { ok: true }; },
    noteAttempt(id) { const r = byId.get(id); r.meta.attempts += 1; return { attempts: r.meta.attempts }; },
    undoAttempt(id) { const r = byId.get(id); r.meta.attempts = Math.max(0, r.meta.attempts - 1); return { attempts: r.meta.attempts }; },
    update(id, patch) { Object.assign(byId.get(id).meta, patch); return { ok: true }; },
  };
}

function scheduler({ runAgent, tickets, ...rest }) {
  const audits = [];
  const logs = [];
  const stopped = [];
  const s = new Scheduler({
    tickets,
    listProjects: () => [{ id: 'proj', status: 'active', profile: 'p1' }],
    runAgent,
    isBusy: () => false,
    activeProfileId: () => 'someone-else',
    audit: (profileId, entry) => audits.push({ profileId, ...entry }),
    log: (line) => logs.push(line),
    stopAgent: (profileId) => stopped.push(profileId),
    ...rest,
  });
  s.enabled = true;
  return { s, audits, logs, stopped };
}

const ticket = { id: 'FD-1', title: 'Check something', status: 'pending', project: 'proj', priority: 'normal' };

test('a run that finishes is recorded with its attempt, and the ticket stays with the agent', async () => {
  const tickets = fakeTickets([ticket]);
  let prompt = null;
  const { s, audits } = scheduler({ tickets, runAgent: async (pid, p, opts) => { prompt = { pid, p, opts }; } });
  const res = await s.tick();
  assert.deepEqual({ ran: res.ran, ticketId: res.ticketId, outcome: res.outcome, attempts: res.attempts }, { ran: true, ticketId: 'FD-1', outcome: 'done', attempts: 1 });
  assert.equal(prompt.pid, 'p1');
  assert.deepEqual(prompt.opts, { mode: 'approve', background: true });
  assert.match(prompt.p, /Work ticket FD-1: Check something/);
  assert.match(prompt.p, /do not call ticket_claim/);
  assert.equal(tickets.byId.get('FD-1').meta.claimedBy, 'agent:p1');
  assert.equal(s.inFlight, false);
  assert.equal(s.lastRun.outcome, 'done');
  assert.equal(s.lastRun.parked, false);
  assert.equal(audits.length, 1);
  assert.match(audits[0].summary, /outcome done, attempt 1 of 3/);
});

test('a usage limit gives the attempt back, releases the ticket and holds that account', async () => {
  const tickets = fakeTickets([ticket]);
  const resetsAt = Date.now() + 30 * 60 * 1000;
  const err = Object.assign(new Error('limit reached'), { usageLimit: { resetsAt } });
  const { s, audits } = scheduler({ tickets, runAgent: async () => { throw err; } });
  const res = await s.tick();
  assert.equal(res.outcome, 'limit');
  assert.equal(res.attempts, 0, 'the attempt is not counted');
  assert.equal(tickets.byId.get('FD-1').meta.attempts, 0);
  assert.equal(tickets.byId.get('FD-1').meta.claimedBy, null, 'the ticket went back to the queue');
  assert.ok(s.lastRun.limitedUntil > Date.now());
  assert.match(audits[0].summary, /did not run: the engine reported a usage limit/);
  const next = await s.tick();
  assert.deepEqual({ ran: next.ran, reason: next.reason }, { ran: false, reason: 'usage-limit' });
});

test('a run that hangs is stopped at the timeout and the ticket released', async () => {
  const tickets = fakeTickets([ticket]);
  const { s, stopped, logs } = scheduler({ tickets, runTimeoutMs: 50, runAgent: () => new Promise(() => {}) });
  const res = await s.tick();
  assert.equal(res.outcome, 'timeout');
  assert.deepEqual(stopped, ['p1']);
  assert.equal(tickets.byId.get('FD-1').meta.claimedBy, null);
  assert.ok(logs.some((l) => /timed out/.test(l)));
});

test('a ticket another holder took meanwhile is not released by the timeout', async () => {
  const tickets = fakeTickets([ticket]);
  const { s } = scheduler({
    tickets,
    runTimeoutMs: 50,
    runAgent: () => { tickets.byId.get('FD-1').meta.claimedBy = 'operator'; return new Promise(() => {}); },
  });
  await s.tick();
  assert.equal(tickets.byId.get('FD-1').meta.claimedBy, 'operator');
});

test('repeated failures park the ticket as blocked, with the reason', async () => {
  const tickets = fakeTickets([ticket]);
  const { s, logs } = scheduler({ tickets, maxAttempts: 2, runAgent: async () => { throw new Error('boom'); } });
  const first = await s.tick();
  assert.equal(first.outcome, 'error');
  assert.equal(s.lastRun.parked, false);
  tickets.release('FD-1');
  const second = await s.tick();
  assert.equal(second.attempts, 2);
  assert.equal(s.lastRun.parked, true);
  assert.equal(tickets.byId.get('FD-1').meta.status, 'blocked');
  assert.match(tickets.byId.get('FD-1').meta.blockedReason, /after 2 unattended attempts that ended in an error: boom/);
  assert.ok(logs.some((l) => /failed: boom/.test(l)));
});

test('a drift sweep that runs too long is told to stop', async () => {
  let seen = null;
  const { s, logs } = scheduler({
    tickets: fakeTickets([]),
    runAgent: async () => {},
    runTimeoutMs: 20,
    driftIntervalMs: 0,
    driftSweep: (signal) => { seen = signal; return new Promise(() => {}); },
  });
  const res = await s._drift();
  assert.equal(res.outcome, 'timeout');
  assert.equal(seen.aborted, true);
  assert.ok(logs.some((l) => /told to stop/.test(l)));
});
