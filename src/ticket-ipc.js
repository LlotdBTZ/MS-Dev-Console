// The Ticket Center's channels: opening it, the fleet drift report, reading a
// ticket and its booked time, the operator's priority edits, and the switch
// for unattended background runs.
//
// Moved out of main.js's wireIpc. Everything it needs from main is passed in
// to wireTicketIpc, so the module loads no Electron and its rules can be
// tested with a fake ipcMain (tests/unit/ticket-ipc.test.js).
//
// Reads stay open to every Flightdeck window. The two channels that change
// operator state (ticket-update, scheduler-enable) answer the main window
// only: the controls that call them are on the Dashboard and in the Ticket
// Center, which the popped-out assistant never shows.
'use strict';
const appApi = require('./app-api');
const signin = require('./signin');
const drift = require('./drift');
const { diag, oneLine } = require('./diag-log');

// Registers the Ticket Center's channels.
//   ipcMain           Electron's ipcMain (or a fake with on and handle)
//   fromMainWindow    (event) => whether the main window sent it
//   openTicketCenter  () => show the Center
//   userData          the app's userData folder, where drift runs are kept
//   runDriftSweep     ({ fileTickets }) => a fresh drift reading of every tenant
//   tickets           () => the Tickets repo, or null before it is ready
//   profiles          () => the store's profiles
//   assistant         () => the Assistant, or null before it is ready
//   graphAuth         () => the shared token broker, or null before it is ready
//   store, scheduler  () => the scheduler; store holds schedulerEnabled
//   pushState         () => send the renderer fresh state
function wireTicketIpc({ ipcMain, fromMainWindow, openTicketCenter, userData, runDriftSweep, tickets, profiles, assistant, graphAuth, store, scheduler, pushState }) {
  // Leaving the Center goes through select-cloud (the banner toggle), which
  // clears ticketActive; there is no separate close channel.
  ipcMain.on('open-ticket-center', (e) => { if (fromMainWindow(e)) openTicketCenter(); });
  // ---- fleet drift ----
  // The hub can see every spoke but has no Graph access by design, so the main
  // process does the reads. Deliberately on demand rather than on a timer: this
  // is N tenants x 6 Graph calls, and it should happen when the operator asks,
  // not quietly in the background.
  // The last run, so opening the Ticket Center shows results instead of a blank
  // panel and the operator does not re-read every tenant to see what they just saw.
  ipcMain.handle('drift-latest', () => {
    const report = drift.latest(userData);
    if (!report) return null;
    // The delta is derived on read, not stored on the run. A saved run holds
    // only its own reading, so without this, reopening the panel would show
    // what IS while dropping what MOVED, which is the half worth acting on.
    // `before` anchors on this run so it is not compared against itself.
    return { ...report, delta: drift.compareDeep(drift.history(userData, { before: report.id }), report) };
  });

  // Answers { error } rather than rejecting, like its other refusals: a
  // rejection reached the page as Electron's "Error invoking remote method"
  // wrapper with the raw message, file paths and all.
  ipcMain.handle('drift-run', async () => {
    try {
      return await runDriftSweep({ fileTickets: false });
    } catch (err) {
      diag('drift run failed: ' + oneLine((err && err.stack) || err, 2000));
      return { error: 'The drift check could not finish. See flightdeck-errors.log.' };
    }
  });

  ipcMain.handle('ticket-read', (_e, id) => (tickets() ? tickets().read(String(id || '')) : null));
  ipcMain.handle('ticket-time', (_e, id) => ticketTime(id, { tickets: tickets(), profiles: profiles(), assistant: assistant(), graphAuth: graphAuth() }));
  // No pushState in these three: every ticket write already pushes through
  // the store's onWrite hook, and a second push here was a second full
  // serialize of the same change.
  ipcMain.handle('ticket-update', (e, arg) => {
    const { id, patch } = arg && typeof arg === 'object' ? arg : {};
    // This channel is the OPERATOR editing a ticket from the UI; agents call
    // Tickets.update in-process through their MCP tools and never reach here.
    // Its callers are the priority buttons on the Dashboard and in the Ticket
    // Center's detail view, neither of which the popout shows.
    if (!fromMainWindow(e)) return { ok: false, error: 'Tickets can only be changed from the main Microsoft Dev Console window.' };
    //
    // The background attempt count is cleared only on a STATUS change. A priority
    // re-rank used to clear it too, silently handing the scheduler three fresh
    // attempts every time a ticket was re-ranked. No screen changes a ticket's
    // status yet; when one does, unblocking a ticket the scheduler parked is the
    // case this reset exists for, or that ticket is re-parked after one more run.
    // A failed write (a locked or read-only ticket file) used to throw, and the
    // page showed "Error invoking remote method 'ticket-update': Error: EPERM"
    // with the file's full path. The answer is { ok: false, error } instead,
    // in the shape the refusals above already use.
    try {
      return tickets().update(String(id || ''), patch || {}, { resetAttemptsOnStatusChange: true });
    } catch (err) {
      diag('ticket update failed: ' + oneLine((err && (err.code || err.message)) || err, 300));
      return { ok: false, error: 'The ticket could not be saved' + (err && err.code ? ' (' + err.code + ')' : '') + '. Another program may be holding the file; try again.' };
    }
  });
  // Turns unattended background runs on or off: the Ticket Center's switch.
  ipcMain.on('scheduler-enable', (e, on) => {
    if (!fromMainWindow(e)) return;
    store.data.schedulerEnabled = !!on;
    store.save();
    scheduler().setEnabled(!!on);
    pushState();
  });
}

// The time booked against a ticket in the accounting app, with any entries
// still queued locally. Answers { entries, local } or { error, local }.
async function ticketTime(id, { tickets, profiles, assistant, graphAuth }) {
  const ticket = tickets && tickets.read(String(id || ''));
  if (!ticket) return { error: 'Ticket not found.' };
  const project = tickets.listProjects().find((p) => p.id === ticket.meta.project);
  const profile = project && profiles.find((p) => p.id === project.profile);
  if (!profile) return { error: 'Ticket profile not found.' };
  // Signed in as the accounting app's own profile, like every other call to
  // it (Assistant._accountingLink), never as the client tenant's account.
  const link = assistant ? assistant.accountingLink(profile.id) : null;
  if (!link || !graphAuth) return { error: 'Time keeping is off for this profile. Turn it on in Edit profile.' };
  const ticketSystem = ticket.meta.portalTicketRef ? 'portal' : 'flightdeck';
  const ticketRef = ticket.meta.portalTicketRef || ticket.meta.id;
  const local = assistant ? assistant.accountingTimeStatus(profile.id, ticketSystem, ticketRef) : null;
  const read = appApi.resolveRead('accounting', '/accounting/api/time',
    { ticket_system: ticketSystem, ticket_ref: ticketRef });
  if (read.error) return { error: read.error, local };
  // Silent-only, like the agent's ticket time line: read as soon as the
  // ticket's detail is drawn, which is not asking to sign in, and as the
  // accounting app's home profile rather than the one on screen. A failure
  // shows here with the time still queued; signing in is done on purpose.
  const result = await appApi.call(graphAuth, link.authProfile, link.app, { method: 'GET', path: read.path, query: read.query, allowInteractive: false });
  // One that needed a sign-in names the home profile and the way in.
  if (result.signInNeeded) return { error: signin.timeKeepingSignInText(link.authProfile.name), local };
  // Not the response body: a failing accounting app can answer with a whole
  // error page or a framework stack trace, which is clutter on the ticket and
  // detail the operator does not need. The status and the body's first line,
  // bounded, are shown; the body goes to the log.
  if (!result.ok) {
    if (result.text) diag('ticket time read failed: HTTP ' + result.status + ' ' + oneLine(result.text, 1000));
    const firstLine = result.text ? String(result.text).split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '' : '';
    const brief = firstLine && !/^</.test(firstLine) ? ': ' + firstLine.slice(0, 160) : '';
    return { error: result.tokenError || result.error || `The accounting app answered HTTP ${result.status}${brief}`, local };
  }
  return { entries: Array.isArray(result.json && result.json.entries) ? result.json.entries : [], local };
}

module.exports = { wireTicketIpc, ticketTime };
