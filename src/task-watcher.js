// Watches the folder that holds the operator's TASKS.md, so the Dashboard is
// told when another writer (the operator's own board, the scheduled refresh)
// changes it. The FOLDER is watched, not the file: an atomic save replaces the
// file, and a watch on the old one would go quiet after the first save.
//
// A watch can die after it starts. The tracker usually sits in a synced
// folder, and a sync client can delete and recreate that folder. On Windows
// that raises no 'error' at all: the watch reports a constant stream of
// 'rename' events naming the watched folder's own full path (thousands a
// second, which also kept the main process busy), and it never hears anything
// in the folder recreated at the same path. Before this module the Dashboard
// therefore silently stopped following the file until the tracker was
// reconnected or the app restarted. Now an event naming a path rather than an
// entry in the folder, an 'error', or a folder that cannot be watched at all
// closes the watch, is logged once, and is retried on a timer for as long as
// the same file stays connected. A watch that comes back tells the Dashboard
// to read the file again, since it may have changed while nothing listened.
// (Renaming the folder does not end the watch on Windows: it follows the
// folder by handle.)
//
// Everything outside Node's path module is passed in, so the rules can be
// tested without a real folder (tests/unit/task-watcher.test.js).
'use strict';
const path = require('path');

const BACKSLASH = String.fromCharCode(92);
const RETRY_MS = 30 * 1000;
const SETTLE_MS = 300;

//   watch          fs.watch, or a stand-in: (dir, listener) => watcher with
//                  close() and on('error', fn)
//   configuredFile () => the connected TASKS.md path, or null
//   onChange       () => tell the Dashboard to read the tracker again
//   log            (line) => write a line to the diagnostics log
//   retryMs, settleMs, setTimer, clearTimer  for tests
function createTaskWatcher({ watch, configuredFile, onChange, log, retryMs = RETRY_MS, settleMs = SETTLE_MS, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let watcher = null;
  let settle = null;
  let retry = null;
  // The file a failure was logged for, so a folder that stays away for an
  // hour writes one line, not one every thirty seconds.
  let failingFor = null;

  function stop() {
    clearTimer(settle); settle = null;
    clearTimer(retry); retry = null;
    if (watcher) { try { watcher.close(); } catch {} watcher = null; }
  }

  function fail(file, why) {
    if (watcher) { try { watcher.close(); } catch {} watcher = null; }
    if (failingFor !== file) {
      failingFor = file;
      log(`task tracker: cannot watch ${path.dirname(file)} (${why}); trying again every ${Math.round(retryMs / 1000)} s`);
    }
    clearTimer(retry);
    retry = setTimer(() => {
      retry = null;
      // Reconnected, chosen again or disconnected meanwhile: that arm() owns it.
      if (configuredFile() === file) arm({ recovering: true });
    }, retryMs);
  }

  // (Re)starts the watch for whatever file is connected now. Called when the
  // tracker is chosen or disconnected, at startup, and by the retry timer.
  function arm({ recovering = false } = {}) {
    stop();
    const file = configuredFile();
    if (!file) { failingFor = null; return; }
    const base = path.basename(file).toLowerCase();
    try {
      const w = watch(path.dirname(file), (_ev, name) => {
        // Events already queued when this watch was closed are not ours.
        if (watcher !== w) return;
        const raw = name ? String(name) : '';
        // A watch on one folder names entries in it. A name with a path
        // separator is the folder itself, gone (see the top of this file).
        if (raw.includes('/') || raw.includes(BACKSLASH)) {
          fail(file, 'the folder was removed or replaced');
          return;
        }
        // The tracker, or the calendar.json beside it that the Today view reads.
        const n = raw.toLowerCase();
        if (n && n !== base && n !== 'calendar.json') return;
        clearTimer(settle);
        settle = setTimer(() => { settle = null; onChange(); }, settleMs);
      });
      watcher = w;
      w.on('error', (err) => { if (watcher === w) fail(file, (err && err.message) || String(err)); });
    } catch (err) {
      fail(file, (err && err.message) || String(err));
      return;
    }
    if (recovering || failingFor === file) {
      log(`task tracker: watching ${path.dirname(file)} again`);
      failingFor = null;
      onChange();
    }
  }

  return { arm, stop };
}

module.exports = { createTaskWatcher, RETRY_MS };
