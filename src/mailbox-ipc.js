// The Mailboxes and Dashboard calendar channels: opening either view,
// connecting and removing a mailbox, its drafting and calendar switches, and
// reading and writing calendar events.
//
// Moved out of main.js's wireIpc. Everything it needs from main is passed in
// to wireMailboxIpc, so the module loads no Electron and its rules can be
// tested with a fake ipcMain (tests/unit/mailbox-ipc.test.js).
//
// The mailbox and calendar channels answer the MAIN window only. Portal views
// load no preload with a bridge (the passkey preload exposes nothing, and never
// touches ipcRenderer), so only Flightdeck's own windows could reach them at
// all, and no agent tool calls them: agents run in-process and never go
// through IPC. But the popped-out assistant is one of Flightdeck's own
// windows, it renders agent-written text, and it never shows the Dashboard or
// Mailboxes. A script that got into it must find these calls refused, not
// answered: connecting, arming drafting on, or removing a mailbox from there
// would open a consent window or delete a connection nobody asked for. The
// check is fromWindow in ipc-guards.js (fromMainWindow in main.js).
'use strict';

const NOT_MAIN_WINDOW = { ok: false, error: 'Calendar edits are only available from the main Microsoft Dev Console window.' };
const MAILBOXES_MAIN_ONLY = { ok: false, error: 'Mailboxes can only be changed from the main Microsoft Dev Console window.' };
const CALENDAR_SWITCH_MAIN_ONLY = { ok: false, error: 'The calendar switch is only available from the main Microsoft Dev Console window.' };
const CALENDAR_READ_MAIN_ONLY = { error: 'The calendar is only read for the main Microsoft Dev Console window.' };

// Registers the mailbox and calendar channels.
//   ipcMain          Electron's ipcMain (or a fake with on and handle)
//   fromMainWindow   (event) => whether the main window sent it
//   mailboxes        { open, connect(args), setDrafting(id, on),
//                    setCalendar(id, on), setCalendarEdit(id, on), remove(id) }
//   openDashboard    () => show the Dashboard
//   calendar         { read(opts), draftId(), getEvent(args), write(req) }
function wireMailboxIpc({ ipcMain, fromMainWindow, mailboxes, openDashboard, calendar }) {
  const args = (a) => a || {};
  ipcMain.on('open-mailboxes', (e) => { if (fromMainWindow(e)) mailboxes.open(); });
  ipcMain.handle('mailbox-connect', (e, a) => (fromMainWindow(e) ? mailboxes.connect(args(a)) : MAILBOXES_MAIN_ONLY));
  ipcMain.handle('mailbox-drafting', (e, a) => (fromMainWindow(e) ? mailboxes.setDrafting(args(a).id, !!args(a).on) : MAILBOXES_MAIN_ONLY));
  ipcMain.handle('mailbox-calendar', (e, a) => (fromMainWindow(e) ? mailboxes.setCalendar(args(a).id, !!args(a).on) : CALENDAR_SWITCH_MAIN_ONLY));
  ipcMain.handle('mailbox-calendar-edit', (e, a) => (fromMainWindow(e) ? mailboxes.setCalendarEdit(args(a).id, !!args(a).on) : NOT_MAIN_WINDOW));
  ipcMain.on('open-dashboard', (e) => { if (fromMainWindow(e)) openDashboard(); });
  ipcMain.handle('calendar-read', (e, opts) => (fromMainWindow(e) ? calendar.read(opts || {}) : CALENDAR_READ_MAIN_ONLY));
  ipcMain.handle('calendar-draft-id', (e) => (fromMainWindow(e) ? calendar.draftId() : null));
  ipcMain.handle('calendar-event-get', (e, a) => (fromMainWindow(e) ? calendar.getEvent(args(a)) : NOT_MAIN_WINDOW));
  ipcMain.handle('calendar-write', (e, req) => (fromMainWindow(e) ? calendar.write(req) : NOT_MAIN_WINDOW));
  ipcMain.on('mailbox-remove', (e, id) => { if (fromMainWindow(e)) mailboxes.remove(id); });
}

module.exports = { wireMailboxIpc };
