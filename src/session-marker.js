// Knowing when the app did NOT close cleanly.
//
// WHY THIS EXISTS. A hard crash of the main process, a forced end in Task
// Manager, or Windows ending the app when it runs out of memory leaves nothing
// in flightdeck-errors.log: the process that would write the line is the one
// that died. So "no crashes in the log" could mean a stable app or an app whose
// crashes cannot be seen. A marker file closes that gap. The app writes it at
// launch, refreshes a "last seen alive" time while running, and removes it on a
// clean quit. A marker still there at the next launch means the previous
// session ended some other way, and that is logged with when it was last alive.
//
// What counts as clean: a normal quit, and an update restart (main clears the
// marker before installing). Windows signing out, restarting or shutting down
// is recorded as such, so it is not reported as a crash.
//
// Nothing here names a tenant or holds client data: times, a version and a pid.
// The pure half (describePrevious, dump helpers) is tested without Electron.
'use strict';

const fs = require('fs');
const { writeFileAtomicSync } = require('./atomic-write');

/**
 * The marker for one data folder. All methods swallow file errors: a marker
 * that cannot be written costs only this diagnosis, never a launch or a quit.
 */
function createSessionMarker({ file, version, pid = process.pid, now = () => Date.now() }) {
  let startedAt = 0;
  const write = (extra = {}) => {
    try {
      writeFileAtomicSync(file, JSON.stringify({ version, pid, startedAt, lastAlive: now(), ...extra }));
    } catch { /* see above */ }
  };
  return {
    /** The previous session's marker, or null when it closed cleanly (no file) or the file is unreadable. */
    previous() {
      try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        return data && typeof data === 'object' ? data : null;
      } catch { return null; }
    },
    /** This session has started. Replaces any previous marker. */
    start() { startedAt = now(); write(); },
    /** Still running; called on a timer, so the last-alive time is at most one interval stale. */
    alive() { if (startedAt) write(); },
    /** Windows is ending the session (sign-out, restart, shutdown); the next launch reports that, not a crash. */
    ending(reason) { if (startedAt) write({ ending: String(reason || 'windows') }); },
    /** A clean quit, or a restart to install an update. */
    clear() { startedAt = 0; try { fs.rmSync(file, { force: true }); } catch { /* see above */ } },
  };
}

const iso = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : 'an unknown time');

/**
 * The log line for a previous session's leftover marker, or null when there is
 * none. Says whether Windows ended it, and otherwise that it ended without a
 * clean exit (a crash, a forced end, or Windows ending it for lack of memory),
 * with the version and the last time it was seen alive.
 */
function describePrevious(prev) {
  if (!prev) return null;
  const v = prev.version ? 'version ' + prev.version : 'unknown version';
  const span = `started ${iso(prev.startedAt)}, last seen alive ${iso(prev.lastAlive)}`;
  if (prev.ending) return `previous session (${v}) was ended by Windows (${prev.ending}); ${span}`;
  return `previous session (${v}) ended without a clean exit - a crash, a forced end, or Windows ending it for lack of memory; ${span}`;
}

/** Crash dumps written after `sinceMs`. files: [{ name, mtimeMs }]. */
function dumpsSince(files, sinceMs) {
  return (files || []).filter((f) => /\.dmp$/i.test(f.name) && f.mtimeMs > (sinceMs || 0));
}

/**
 * Which dumps to delete so at most `keep` remain, oldest first. A dump can
 * hold whatever was in memory (sign-in tokens, tenant data), so they are not
 * kept without limit; the newest are the ones that matter.
 */
function dumpsToPrune(files, keep) {
  const dumps = (files || []).filter((f) => /\.dmp$/i.test(f.name)).sort((a, b) => b.mtimeMs - a.mtimeMs);
  return dumps.slice(Math.max(0, keep));
}

module.exports = { createSessionMarker, describePrevious, dumpsSince, dumpsToPrune };
