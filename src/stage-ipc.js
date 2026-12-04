// The stage's channels: portal tabs, navigation, the browser address bar,
// the chip and category menus, and hiding the portal view under a dialog.
//
// Moved out of main.js's wireIpc. Everything it needs from main is passed in
// to wireStageIpc, so the module loads no Electron and its rules can be
// tested with a fake ipcMain (tests/unit/stage-ipc.test.js).
'use strict';

// What the address bar opens for what was typed: a full http(s) address as
// typed, a bare host name over https, and anything else as a search. Null
// for nothing typed.
function browserUrl(input) {
  const v = String(input || '').trim();
  if (!v) return null;
  let url;
  if (/^https?:\/\//i.test(v)) url = v;
  else if (/^[\w-]+(\.[\w-]+)+(\/.*)?$/.test(v)) url = 'https://' + v;
  else url = 'https://duckduckgo.com/?q=' + encodeURIComponent(v);
  return url;
}

// Puts text on the clipboard. From Electron 44, clipboard.writeText returns a
// Promise; one that rejects (another app holding the clipboard open) would
// otherwise be an unhandled rejection in the main process. A failed copy is
// dropped quietly, as it always was: the operator sees the old clipboard on
// paste and copies again. Works with the older synchronous API too.
function copyText(clipboard, text) {
  try {
    const p = clipboard.writeText(text);
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch { /* see above */ }
}

// Registers the stage channels. The functions are main.js's own view and tab
// handling; setModalHidden records whether a dialog covers the stage.
function wireStageIpc({
  ipcMain, fromMainWindow, clipboard, shell, openPortal, openLocalNav, appendDiag, selectTab, closeTab, nav,
  activeViewRec, popupChipMenu, popupCatMenu, showActiveView, setModalHidden,
}) {
  // The stage: portal tabs, navigation and the browser address bar. The popout
  // shows none of it (its voice says portal jumps work in the main window).
  ipcMain.on('open-portal', (e, portalId) => { if (fromMainWindow(e)) openPortal(portalId); });
  // A local nav button can switch profile, which ends a low-risk agreement on
  // the one being left, so it answers the main window only: the popped-out
  // assistant renders agent-written text and must not be able to move the
  // operator off the profile a run is working in.
  ipcMain.on('open-local-nav', (e, id) => {
    if (!fromMainWindow(e)) return;
    // Caught rather than left to reject: there is no global rejection handler
    // here, so a failed dialog or switch would otherwise vanish.
    openLocalNav(String(id || '')).catch((err) => appendDiag('local portals: could not open ' + id + ': ' + (err && err.message)));
  });
  ipcMain.on('select-tab', (e, tid) => { if (fromMainWindow(e)) selectTab(tid); });
  ipcMain.on('close-tab', (e, tid) => { if (fromMainWindow(e)) closeTab(tid); });
  ipcMain.on('nav', (e, action) => { if (fromMainWindow(e)) nav(action); });
  ipcMain.on('copy-url', (e) => {
    if (!fromMainWindow(e)) return;
    const rec = activeViewRec();
    if (rec?.url) copyText(clipboard, rec.url);
  });
  // Open to the popout: the copy buttons in the assistant log use it.
  ipcMain.on('copy-text', (_e, text) => copyText(clipboard, String(text || '')));
  ipcMain.on('open-external', (e) => {
    if (!fromMainWindow(e)) return;
    const rec = activeViewRec();
    if (rec?.url) shell.openExternal(rec.url);
  });
  ipcMain.on('browser-navigate', (e, input) => {
    if (!fromMainWindow(e)) return;
    const rec = activeViewRec();
    if (!rec || !rec.browser) return;
    const url = browserUrl(input);
    if (!url) return;
    rec.view.webContents.loadURL(url);
  });
  // A missing argument is ignored rather than destructured, which threw in
  // main (and raised the error box) for a call with nothing in it.
  ipcMain.on('popup-menu', (_e, arg) => {
    const { menu, x, y, tid } = arg || {};
    if (menu === 'chip') popupChipMenu(tid, x, y);
  });
  ipcMain.on('cat-menu', (_e, arg) => {
    if (!arg) return;
    const { cat, x, y } = arg;
    popupCatMenu(cat, x, y);
  });
  ipcMain.on('modal', (_e, hidden) => {
    setModalHidden(!!hidden);
    showActiveView();
  });
}

module.exports = { wireStageIpc, browserUrl, copyText };
