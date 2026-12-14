// The Ticket Center's channels (src/ticket-ipc.js) on a fake ipcMain: the
// operator's edits and the background switch answer the main window only,
// drift reads come from userData, and the ticket time read stops early with a
// plain reason when there is nothing it may ask.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const appApi = require('../../src/app-api');
const { wireTicketIpc, ticketTime } = require('../../src/ticket-ipc');

const MAIN = { main: true };
const POPOUT = { main: false };

function fakeTickets() {
  const calls = [];
  return {
    calls,
    read: (id) => (id === 't1' ? { meta: { id: 't1', project: 'proj1' } } : null),
    listProjects: () => [{ id: 'proj1', profile: 'p1' }],
    update: (id, patch, opts) => { calls.push([id, patch, opts]); return { ok: true }; },
  };
}

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-tickets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const handlers = {};
  const ipcMain = { on: (ch, fn) => { handlers[ch] = fn; }, handle: (ch, fn) => { handlers[ch] = fn; } };
  const tickets = fakeTickets();
  const store = { data: { schedulerEnabled: false, profiles: [{ id: 'p1', name: 'Test' }] }, saves: 0, save() { this.saves++; } };
  const sched = { on: null, setEnabled(v) { this.on = v; } };
  const sweeps = [];
  let pushes = 0;
  let opened = 0;
  wireTicketIpc({
    ipcMain,
    fromMainWindow: (e) => !!(e && e.main),
    openTicketCenter: () => { opened++; },
    userData: dir,
    runDriftSweep: (opts) => { sweeps.push(opts); return { ok: true }; },
    tickets: () => tickets,
    profiles: () => store.data.profiles,
    assistant: () => null,
    graphAuth: () => null,
    store,
    scheduler: () => sched,
    pushState: () => { pushes++; },
  });
  return { handlers, tickets, store, sched, sweeps, pushes: () => pushes, opened: () => opened };
}

test('the popout cannot edit a ticket, flip the scheduler or open the Center', async (t) => {
  const { handlers, tickets, store, sched, pushes, opened } = setup(t);
  assert.match((await handlers['ticket-update'](POPOUT, { id: 't1', patch: { priority: 'high' } })).error, /main Microsoft Dev Console window/);
  handlers['scheduler-enable'](POPOUT, true);
  handlers['open-ticket-center'](POPOUT);
  assert.deepEqual(tickets.calls, []);
  assert.equal(store.data.schedulerEnabled, false);
  assert.equal(store.saves, 0);
  assert.equal(sched.on, null);
  assert.equal(pushes(), 0);
  assert.equal(opened(), 0);
});

test('the main window edits a ticket, resetting attempts only on a status change', async (t) => {
  const { handlers, tickets } = setup(t);
  assert.deepEqual(await handlers['ticket-update'](MAIN, { id: 't1', patch: { priority: 'high' } }), { ok: true });
  await handlers['ticket-update'](MAIN);
  assert.deepEqual(tickets.calls, [
    ['t1', { priority: 'high' }, { resetAttemptsOnStatusChange: true }],
    ['', {}, { resetAttemptsOnStatusChange: true }],
  ]);
});

test('the main window turns background runs on: saved, applied and pushed', async (t) => {
  const { handlers, store, sched, pushes } = setup(t);
  handlers['scheduler-enable'](MAIN, 'yes');
  assert.equal(store.data.schedulerEnabled, true);
  assert.equal(store.saves, 1);
  assert.equal(sched.on, true);
  assert.equal(pushes(), 1);
});

test('drift: no saved run reads as null, and a run on demand never files tickets', async (t) => {
  const { handlers, sweeps } = setup(t);
  assert.equal(await handlers['drift-latest'](POPOUT), null);
  await handlers['drift-run'](MAIN);
  assert.deepEqual(sweeps, [{ fileTickets: false }]);
});

test('ticket time stops early with a plain reason', async () => {
  const tickets = fakeTickets();
  const profiles = [{ id: 'p1', name: 'Test' }];
  assert.deepEqual(await ticketTime('nope', { tickets, profiles }), { error: 'Ticket not found.' });
  assert.deepEqual(await ticketTime('t1', { tickets, profiles: [] }), { error: 'Ticket profile not found.' });
  assert.match((await ticketTime('t1', { tickets, profiles, assistant: null, graphAuth: {} })).error, /Time keeping is off/);
  const assistant = { accountingLink: () => ({ authProfile: { name: 'Accounting' }, app: {} }), accountingTimeStatus: () => null };
  assert.match((await ticketTime('t1', { tickets, profiles, assistant, graphAuth: null })).error, /Time keeping is off/);
});

test('ticket time reads silently, and a needed sign-in names the home profile', async (t) => {
  const tickets = fakeTickets();
  const profiles = [{ id: 'p1', name: 'Test' }];
  const assistant = { accountingLink: () => ({ authProfile: { name: 'Accounting home' }, app: { id: 'acct' } }), accountingTimeStatus: () => ({ queued: 1 }) };
  const seen = [];
  const realCall = appApi.call;
  t.after(() => { appApi.call = realCall; });
  appApi.call = async (_auth, _profile, _app, req) => { seen.push(req); return { signInNeeded: true }; };
  const r = await ticketTime('t1', { tickets, profiles, assistant, graphAuth: {} });
  assert.match(r.error, /Accounting home/);
  assert.deepEqual(r.local, { queued: 1 });
  assert.equal(seen[0].allowInteractive, false);
  assert.equal(seen[0].method, 'GET');
  appApi.call = async () => ({ ok: true, json: { entries: [{ minutes: 15 }] } });
  assert.deepEqual((await ticketTime('t1', { tickets, profiles, assistant, graphAuth: {} })).entries, [{ minutes: 15 }]);
});

test('a ticket write that fails answers { ok: false, error } with no file path', async (t) => {
  const { handlers, tickets } = setup(t);
  tickets.update = () => { const e = new Error("EPERM: operation not permitted, open 'D:/Users/x/Tickets/FD-1.md'"); e.code = 'EPERM'; throw e; };
  const res = await handlers['ticket-update'](MAIN, { id: 't1', patch: { priority: 'high' } });
  assert.equal(res.ok, false);
  assert.match(res.error, /EPERM/);
  assert.doesNotMatch(res.error, /Users/);
  tickets.update = () => ({ ok: true });
  assert.equal((await handlers['ticket-update'](MAIN, null)).ok, true); // nothing named, nothing thrown
});
