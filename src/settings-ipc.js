// Settings changed from the main window's editors: the workers a profile may
// hand a subtask to, the chat panel's width, and the cloud's favorites.
//
// Moved out of main.js's wireIpc. Everything it needs from main is passed in
// to wireSettingsIpc, so the module loads no Electron and its rules can be
// tested with a fake ipcMain (tests/unit/settings-ipc.test.js). Every channel
// answers the main window only; the field rules live in subtasks.js,
// chat-width.js and favorites.js.
'use strict';
const silos = require('./silos');
const subtasks = require('./subtasks');
const chatWidth = require('./chat-width');
const favorites = require('./favorites');

// Registers the settings channels.
//   subtaskOptions     () => the workers this build can offer
//   closeFavoriteTabs  (cloud, id) => close a removed favorite's open tabs
//   showMessageBox     (opts) => a dialog over the main window
function wireSettingsIpc({ ipcMain, fromMainWindow, store, pushState, subtaskOptions, closeFavoriteTabs, showMessageBox }) {
  // The workers a profile may hand a subtask to. Main raises the warning, so a page
  // that skipped it would change nothing.
  ipcMain.handle('subtask-workers-state', (e, profileId) => {
    if (!fromMainWindow(e)) return { offered: false, workers: [] };
    return subtasks.view(store, silos.profileNamed(store, profileId), subtaskOptions());
  });
  ipcMain.handle('subtask-workers-set', async (e, arg) => {
    if (!fromMainWindow(e)) return { offered: false, workers: [] };
    const profile = silos.profileNamed(store, arg && arg.profileId);
    const options = subtaskOptions();
    if (!profile || profile.kind) return subtasks.view(store, profile, options);
    await subtasks.change({
      store, profile, ids: arg.ids, options,
      ask: async (w) => (await showMessageBox({ type: 'warning', buttons: ['Turn on', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true, title: 'Microsoft Dev Console', message: w.message, detail: w.detail })).response === 0,
    });
    return subtasks.view(store, profile, options);
  });
  // The chat panel's width, saved when a drag of its edge ends. Main window
  // only, like the profile menu (src/profile-ipc.js): the edge is drawn there,
  // and the popped-out assistant is a window of its own size. No push: the page that
  // sent it already draws that width.
  ipcMain.handle('assistant-width-set', (e, arg) => {
    if (!fromMainWindow(e)) return { ok: false, error: chatWidth.REFUSED.sender };
    return chatWidth.save(store, arg);
  });
  // The cloud's favorites (src/favorites.js), changed from the editor dialog.
  // Main window only, like the profile menu (src/profile-ipc.js): the editor
  // lives there, and a script in the popped-out assistant, which renders agent-written text,
  // must not be able to pin a lookalike link the operator would then open
  // signed in. Every field is checked in favorites.js, and a refused call keeps
  // nothing and pushes nothing. A removed favorite's open tabs close with it.
  ipcMain.handle('favorites-add', (e, arg) => {
    if (!fromMainWindow(e)) return { ok: false, error: favorites.REFUSED.sender };
    const r = favorites.add(store, arg);
    if (r.ok) pushState();
    return r;
  });
  ipcMain.handle('favorites-update', (e, arg) => {
    if (!fromMainWindow(e)) return { ok: false, error: favorites.REFUSED.sender };
    const r = favorites.update(store, arg);
    if (r.ok) pushState();
    return r;
  });
  ipcMain.handle('favorites-remove', (e, arg) => {
    if (!fromMainWindow(e)) return { ok: false, error: favorites.REFUSED.sender };
    const r = favorites.remove(store, arg);
    if (r.ok) {
      closeFavoriteTabs(arg.cloud, arg.id);
      pushState();
    }
    return r;
  });
  ipcMain.handle('favorites-order', (e, arg) => {
    if (!fromMainWindow(e)) return { ok: false, error: favorites.REFUSED.sender };
    const r = favorites.order(store, arg);
    if (r.ok) pushState();
    return r;
  });
}

module.exports = { wireSettingsIpc };
