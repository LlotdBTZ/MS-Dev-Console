// The file explorer: the panel down the left of the main window that lists a
// profile's workspace and attached project folders, previews a file, shows it
// in Explorer or opens it in its Windows app.
//
// Moved out of main.js's wireIpc. Everything it needs from main is passed in
// to wireFilesIpc, so the module loads no Electron and its rules can be tested
// with a fake ipcMain (tests/unit/files-ipc.test.js).
//
// THE RULE EVERY CHANNEL KEEPS: a path is only listed, read, revealed or
// opened if it lies inside one of the active profile's roots. The renderer
// names the path, so it is checked, never trusted. And the channels answer the
// main window only: the popped-out assistant renders agent-written text and
// never shows the file panel.
'use strict';
const fs = require('fs');
const path = require('path');
const { runsOnOpen } = require('./ipc-guards');

// The largest file the preview reads, in bytes. A larger one is reported as
// too big rather than loaded into the renderer.
const VIEWER_MAX = 2 * 1024 * 1024;

// A profile's explorer roots: its workspace plus any attached project folders.
function profileRoots(profile) {
  const roots = [];
  if (!profile) return roots;
  if (profile.workspace) roots.push({ name: path.basename(profile.workspace), path: profile.workspace, kind: 'workspace' });
  for (const d of profile.contextDirs || []) roots.push({ name: path.basename(d), path: d, kind: 'project' });
  return roots;
}

// Whether target lies inside one of the roots (or is one of them).
function underRoots(roots, target) {
  if (typeof target !== 'string' || !target) return false;
  const norm = path.resolve(target);
  return roots.some((r) => {
    const rp = path.resolve(r.path);
    return norm === rp || norm.startsWith(rp + path.sep);
  });
}

// A folder's entries, folders first, .git hidden. Empty when it cannot be read.
async function listDir(dir) {
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => e.name !== '.git')
      .map((e) => ({ name: e.name, path: path.join(dir, e.name), isDir: e.isDirectory() }))
      .sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
  } catch {
    return [];
  }
}

// A file for the preview: its text, or why there is none (a folder, too big,
// binary, unreadable).
async function readFileForViewer(p) {
  try {
    const st = await fs.promises.stat(p);
    if (st.isDirectory()) return { error: 'That is a folder.' };
    if (st.size > VIEWER_MAX) return { tooBig: true, size: st.size };
    const buf = await fs.promises.readFile(p);
    if (buf.subarray(0, 8000).includes(0)) return { binary: true, size: st.size };
    return { text: buf.toString('utf8'), size: st.size };
  } catch (e) {
    return { error: e.message };
  }
}

const FILES_MAIN_ONLY = { error: 'Files can only be opened from the main Microsoft Dev Console window.' };
const OUTSIDE = { error: 'Outside the project.' };

// Registers the explorer's channels.
//   ipcMain          Electron's ipcMain (or a fake with on and handle)
//   fromMainWindow   (event) => whether the main window sent it
//   activeProfile    () => the profile on screen
//   shell            Electron's shell: showItemInFolder, openPath
//   filesPanel       main's { open, width } record, which the layout reads
//   onPanelChange    () => re-lay the views and push state after open/close
function wireFilesIpc({ ipcMain, fromMainWindow, activeProfile, shell, filesPanel, onPanelChange }) {
  const roots = () => profileRoots(activeProfile());
  ipcMain.on('files-panel', (e, open) => {
    if (!fromMainWindow(e)) return;
    filesPanel.open = !!open;
    onPanelChange();
  });
  ipcMain.handle('fs-roots', (e) => (fromMainWindow(e) ? roots() : []));
  ipcMain.handle('fs-list', (e, dir) => (fromMainWindow(e) && underRoots(roots(), dir) ? listDir(dir) : []));
  ipcMain.handle('fs-read', (e, p) => {
    if (!fromMainWindow(e)) return FILES_MAIN_ONLY;
    return underRoots(roots(), p) ? readFileForViewer(p) : OUTSIDE;
  });
  ipcMain.on('fs-reveal', (e, p) => {
    if (fromMainWindow(e) && underRoots(roots(), p)) shell.showItemInFolder(p);
  });
  // Hand the file to whatever Windows uses for it: a .docx opens in Word, a
  // .tf in the editor the user has associated.
  //
  // A script or a program is the exception. For those the Windows default
  // action runs the file instead of opening it (a .js under WScript, a .cmd in
  // a console), so a click meant to read what the agent wrote would run it as
  // the operator, outside any approval card or audit line (runsOnOpen in
  // ipc-guards.js). It is shown in Explorer instead, where the operator can
  // open it in an editor, and the renderer is told why.
  ipcMain.handle('fs-open', async (e, p) => {
    if (!fromMainWindow(e)) return FILES_MAIN_ONLY;
    if (!underRoots(roots(), p)) return OUTSIDE;
    if (runsOnOpen(p)) {
      shell.showItemInFolder(p);
      return { error: 'Microsoft Dev Console does not open script or program files, because Windows would run them. It is shown in Explorer instead; open it in an editor from there.' };
    }
    const err = await shell.openPath(p); // resolves to '' on success
    return err ? { error: err } : { ok: true };
  });
}

module.exports = { VIEWER_MAX, profileRoots, underRoots, listDir, readFileForViewer, wireFilesIpc };
