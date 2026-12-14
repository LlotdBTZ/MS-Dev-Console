// The Playbook Center's channels: reading playbooks and collections, and the
// held-back and merged cards that let the operator take a shipped update, keep
// their own copy, or put a merged one back.
//
// Moved out of main.js's wireIpc. Everything it needs from main is passed in
// to wirePlaybookIpc, so the module loads no Electron and its rules can be
// tested with a fake ipcMain (tests/unit/playbook-ipc.test.js).
//
// The reads stay open to every Flightdeck window. The four channels that write
// the operator's playbook library answer the main window only: the cards that
// call them are in the Playbook Center, which the popped-out assistant never
// shows, and the popout renders agent-written text.
'use strict';

const PLAYBOOKS_MAIN_ONLY = { ok: false, error: 'Playbook updates can only be applied from the main Microsoft Dev Console window.' };
const UNAVAILABLE = { ok: false, error: 'Playbooks unavailable.' };

// Registers the Playbook Center's channels.
//   ipcMain             Electron's ipcMain (or a fake with on and handle)
//   fromMainWindow      (event) => whether the main window sent it
//   playbooks           () => the Playbooks repo, or null before it is ready
//   openPlaybookCenter  () => show the Center
//   onLibraryChanged    () => drop the cached library and push state, after a
//                       write that changed which playbook copy is on disk
function wirePlaybookIpc({ ipcMain, fromMainWindow, playbooks, openPlaybookCenter, onLibraryChanged }) {
  // Leaving the Center goes through select-cloud (the banner toggle), which
  // clears playbookActive; there is no separate close channel.
  ipcMain.on('open-playbook-center', (e) => { if (fromMainWindow(e)) openPlaybookCenter(); });
  ipcMain.handle('playbook-read', (_e, id) => (playbooks() ? playbooks().read(String(id || '')) : null));
  ipcMain.handle('collection-read', (_e, id) => (playbooks() ? playbooks().readCollection(String(id || '')) : null));
  // Playbooks the operator edited, which an update therefore left alone. Their
  // copy always wins; the point of surfacing it is that a fix they never see is
  // a fix that never happened.
  ipcMain.handle('playbooks-held-back', () => (playbooks() ? playbooks().heldBack() : []));
  ipcMain.handle('playbook-held-diff', (_e, rel) => (playbooks() ? playbooks().heldBackDiff(String(rel || '')) : null));
  // These four write the operator's playbook library, from the held-back and
  // merged cards in the Playbook Center, which the popout never shows.
  ipcMain.handle('playbook-take-shipped', (e, rel) => {
    if (!fromMainWindow(e)) return PLAYBOOKS_MAIN_ONLY;
    if (!playbooks()) return UNAVAILABLE;
    const res = playbooks().takeShipped(String(rel || ''));
    // The library list is rebuilt from the refreshed scan.
    if (res.ok) onLibraryChanged();
    return res;
  });
  ipcMain.handle('playbook-keep-mine', (e, rel) => {
    if (!fromMainWindow(e)) return PLAYBOOKS_MAIN_ONLY;
    return playbooks() ? playbooks().keepMine(String(rel || '')) : UNAVAILABLE;
  });
  // Merges applied automatically: review the before/after, accept, or put the
  // operator's copy back (which counts as keep mine, so it is not redone).
  ipcMain.handle('playbook-merged-diff', (_e, rel) => (playbooks() ? playbooks().mergedDiff(String(rel || '')) : null));
  ipcMain.handle('playbook-merge-dismiss', (e, rel) => {
    if (!fromMainWindow(e)) return PLAYBOOKS_MAIN_ONLY;
    return playbooks() ? playbooks().dismissMerge(String(rel || '')) : UNAVAILABLE;
  });
  ipcMain.handle('playbook-merge-revert', (e, rel) => {
    if (!fromMainWindow(e)) return PLAYBOOKS_MAIN_ONLY;
    if (!playbooks()) return UNAVAILABLE;
    const res = playbooks().revertMerge(String(rel || ''));
    if (res.ok) onLibraryChanged();
    return res;
  });
}

module.exports = { wirePlaybookIpc };
