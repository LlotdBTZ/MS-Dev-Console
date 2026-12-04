// The update and patch-notes channels: checking for an update, restarting to
// apply one, dismissing the notice, and the bundled (and any remote) history
// for the What's new and history views.
//
// Moved out of main.js's wireIpc. Everything it needs from main is passed in
// to wireUpdatesIpc, so the module loads no Electron and its rules can be
// tested with a fake ipcMain (tests/unit/updates-ipc.test.js).
'use strict';
const changelog = require('./changelog');

// Registers the update and patch-notes channels.
//   ipcMain          Electron's ipcMain (or a fake with on and handle)
//   fromMainWindow   (event) => whether the main window sent it
//   updateState      () => the UpdateState the banner chip reports, or null
//   pushState        () => send the renderer fresh state
//   runUpdateCheck   ({ manual }) => ask the feed now
//   beforeInstall    () => flush the store and stop every process that holds
//                    a file the installer has to replace
//   quitAndInstall   () => autoUpdater.quitAndInstall, run on the next tick
//   appVersion       the running build's version
//   patchNotesLoad   () => the bundled CHANGELOG.md entries, newest first
//   patchFeedEntries async () => entries from a configured releases feed
//   patchNotesSeen   () => record the running build as the last one shown
function wireUpdatesIpc({ ipcMain, fromMainWindow, updateState, pushState, runUpdateCheck, beforeInstall, quitAndInstall, appVersion, patchNotesLoad, patchFeedEntries, patchNotesSeen }) {
  // The operator asking directly, rather than waiting for the six-hour tick.
  // This is what makes the updater falsifiable: before it, there was no way to
  // tell a working updater from a broken one without publishing a release.
  ipcMain.on('update-check', () => runUpdateCheck({ manual: true }));

  // Restarting to apply. Flush first: quitAndInstall tears the windows down,
  // and an unsaved store would lose whatever changed since the last write.
  // update-restart and update-dismiss stay open to the popout: the update
  // notice is not hidden there, and its Restart and Later buttons call these.
  // A restart only ever happens for a build already downloaded ('ready').
  ipcMain.on('update-restart', () => {
    const state = updateState();
    if (!state || state.state !== 'ready') return;
    state.installing();
    pushState();
    beforeInstall();
    setImmediate(quitAndInstall);
  });

  // The one-time notice was read. Main owns this rather than the renderer,
  // because the assistant popout reloads and a renderer-owned "already shown"
  // would prompt again on every reload.
  ipcMain.on('update-dismiss', () => {
    const state = updateState();
    if (!state) return;
    state.acknowledgePrompt();
    pushState();
  });

  // The whole bundled history, newest first. Asked for when the history or
  // What's new view is opened rather than pushed with the state: it is the
  // entire CHANGELOG.md and there is no reason for it to cross IPC on every
  // portal load. Answered from the installer, so it works with no network.
  ipcMain.handle('patch-notes', () => ({
    current: appVersion,
    entries: patchNotesLoad(),
  }));

  // The same history with anything a configured releases feed knows and this
  // build does not (there is none in this fork; see changelog.FEED_URL),
  // merged here rather than in the renderer so there is one merge that
  // decides what an operator reads.
  //
  // Lazy, cached, and quiet. An empty answer is what offline looks like, and
  // the view keeps showing the bundled entries with nothing said.
  ipcMain.handle('patch-notes-remote', async () => {
    const bundled = patchNotesLoad();
    try {
      const remote = await patchFeedEntries();
      if (!remote.length) return { entries: [] }; // nothing to add: leave the view alone
      return { entries: changelog.merge(bundled, remote) };
    } catch {
      return { entries: [] };
    }
  });

  // The card was read. Records the running build as the last one the operator
  // was shown, so it never appears twice for the same version.
  ipcMain.on('patch-notes-seen', (e) => {
    // The What's new card is never shown in the popout.
    if (!fromMainWindow(e)) return;
    patchNotesSeen();
    pushState();
  });
}

module.exports = { wireUpdatesIpc };
