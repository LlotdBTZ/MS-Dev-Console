// Replacing a file whole, so a crash, a kill or a power loss part way through
// leaves either the old content or the new, never a truncated mix.
//
// fs.writeFileSync opens the live file with 'w', which empties it first and
// then writes. A process killed in that window, or a machine that loses power
// before the OS flushes its write cache (seconds on NTFS, not milliseconds),
// leaves a ticket without its frontmatter or a transcript that no longer
// parses. This writes a temp file, flushes it, and renames it over the target,
// retrying a rename another process briefly blocks. Every file whose loss
// would hurt goes through it: the store, the vault, the token and sign-out
// files, tickets, transcripts and their index, the handoff note, the plan
// cursor, playbook seed records, the task tracker and the accounting files.
'use strict';
const fs = require('fs');
const { diag } = require('./diag-log');

// Codes Windows returns for a rename over a file another process holds open
// for a moment: antivirus, the search indexer, or OneDrive, which often
// redirects Documents, where the ticket repo lives. Each clears in a few ms.
const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RETRY_MS = [10, 20, 40, 80];

// A synchronous wait without spinning a core. Every caller is synchronous, and
// the retry budgets are small (150 ms here, spent only when a rename failed).
// Shared with durable-json.js, which waits the same way before a re-read.
function pause(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {}
}

// Same signature as fs.writeFileSync for the cases callers here use: data is a
// string or a Buffer, and opts is an encoding string or { encoding, mode }.
function writeFileAtomicSync(file, data, opts) {
  const o = typeof opts === 'string' ? { encoding: opts } : opts || {};
  const tmp = file + '.tmp';
  // A temp file left by an earlier kill is replaced, not appended to, and is
  // removed first so the mode below applies to the file created now.
  try { fs.unlinkSync(tmp); } catch {}
  const fd = fs.openSync(tmp, 'w', o.mode === undefined ? 0o666 : o.mode);
  try {
    fs.writeFileSync(fd, data, o.encoding ? { encoding: o.encoding } : undefined);
    // The flush is what makes this power-safe and not just kill-safe. Without
    // it the rename can reach the disk before the bytes it points at.
    fs.fsyncSync(fd);
  } catch (err) {
    // A full disk mid-write leaves a partial temp file. The target is
    // untouched, so the temp file is only clutter beside it (for the task
    // tracker, a TASKS.md.tmp in the operator's own folder).
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
  fs.closeSync(fd);
  let lastErr = null;
  for (let i = 0; i <= RETRY_MS.length; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      lastErr = err;
      if (!TRANSIENT.has(err && err.code) || i === RETRY_MS.length) break;
      pause(RETRY_MS[i]);
    }
  }
  // The rename still fails. A save is never lost to that: the content goes
  // straight into the target, which is exactly what happened before this
  // helper existed, and the temp file is cleaned up behind it.
  try {
    fs.writeFileSync(file, data, o);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
  try { fs.unlinkSync(tmp); } catch {}
  diag('atomic write fell back to a direct write for ' + file + ': ' + (lastErr && lastErr.message));
}

module.exports = { writeFileAtomicSync, pause };
