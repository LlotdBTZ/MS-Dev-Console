// The mailbox and calendar channels (src/mailbox-ipc.js) on a fake ipcMain:
// every one refuses the popped-out assistant without calling through, and the
// main window reaches the mailbox and calendar functions with its arguments.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { wireMailboxIpc } = require('../../src/mailbox-ipc');

const MAIN = { main: true };
const POPOUT = { main: false };
const CHANNELS = [
  'calendar-draft-id', 'calendar-event-get', 'calendar-read', 'calendar-write',
  'mailbox-calendar', 'mailbox-calendar-edit', 'mailbox-connect', 'mailbox-drafting', 'mailbox-remove',
  'open-dashboard', 'open-mailboxes',
];

function setup() {
  const handlers = {};
  const ipcMain = { on: (ch, fn) => { handlers[ch] = fn; }, handle: (ch, fn) => { handlers[ch] = fn; } };
  const calls = [];
  const rec = (name, ret) => (...a) => { calls.push([name, ...a]); return ret; };
  wireMailboxIpc({
    ipcMain,
    fromMainWindow: (e) => !!(e && e.main),
    openDashboard: rec('openDashboard'),
    mailboxes: {
      open: rec('open'), connect: rec('connect', { ok: true }), setDrafting: rec('setDrafting', { ok: true }),
      setCalendar: rec('setCalendar', { ok: true }), setCalendarEdit: rec('setCalendarEdit', { ok: true }), remove: rec('remove'),
    },
    calendar: { read: rec('read', { events: [] }), draftId: rec('draftId', 'draft-1'), getEvent: rec('getEvent', { ok: true }), write: rec('write', { ok: true }) },
  });
  return { handlers, calls };
}

test('the mailbox and calendar channels are registered', () => {
  const { handlers } = setup();
  assert.deepEqual(Object.keys(handlers).sort(), CHANNELS);
});

test('the popout is refused on every channel and nothing is called', async () => {
  const { handlers, calls } = setup();
  for (const ch of CHANNELS) {
    const r = await handlers[ch](POPOUT, { id: 'm1', on: true });
    if (ch === 'calendar-draft-id') assert.equal(r, null, ch);
    else if (ch.startsWith('open-') || ch === 'mailbox-remove') assert.equal(r, undefined, ch);
    else assert.match(r.error, /main Microsoft Dev Console window/, ch);
  }
  assert.deepEqual(calls, []);
});

test('the main window reaches the mailbox switches with the id and a real boolean', async () => {
  const { handlers, calls } = setup();
  await handlers['mailbox-connect'](MAIN, { org: 'contoso' });
  await handlers['mailbox-connect'](MAIN, null);
  await handlers['mailbox-drafting'](MAIN, { id: 'm1', on: 1 });
  await handlers['mailbox-calendar'](MAIN, { id: 'm1' });
  await handlers['mailbox-calendar-edit'](MAIN, null);
  handlers['mailbox-remove'](MAIN, 'm1');
  handlers['open-mailboxes'](MAIN);
  assert.deepEqual(calls, [
    ['connect', { org: 'contoso' }],
    ['connect', {}],
    ['setDrafting', 'm1', true],
    ['setCalendar', 'm1', false],
    ['setCalendarEdit', undefined, false],
    ['remove', 'm1'],
    ['open'],
  ]);
});

test('the main window reads and writes the calendar', async () => {
  const { handlers, calls } = setup();
  assert.deepEqual(await handlers['calendar-read'](MAIN), { events: [] });
  assert.equal(await handlers['calendar-draft-id'](MAIN), 'draft-1');
  await handlers['calendar-event-get'](MAIN, { mailboxId: 'm1', eventId: 'e1' });
  await handlers['calendar-write'](MAIN, { op: 'create' });
  handlers['open-dashboard'](MAIN);
  assert.deepEqual(calls, [
    ['read', {}],
    ['draftId'],
    ['getEvent', { mailboxId: 'm1', eventId: 'e1' }],
    ['write', { op: 'create' }],
    ['openDashboard'],
  ]);
});
