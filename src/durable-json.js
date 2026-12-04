// Loading the JSON files Flightdeck cannot afford to lose: the store (every
// profile, mailbox, silo and Custom API connection) and the vault (every saved
// password).
//
// Both used to treat ANY failure to read their file the same as the file being
// absent. They fell back to an older copy under the pre-rename file name (no
// longer read) or to empty defaults,
// logged nothing, kept no copy, and the next save renamed a fresh file over the
// damaged one. A file left truncated or zero-filled by a power loss therefore
// came back as months-old data, or as nothing, and the one copy a person could
// have repaired by hand was gone a quarter of a second later.
//
// The rules now:
// - A legacy file (the optional `legacy` path: an older name for the same
//   file; no caller passes one today) is read only when the current file does
//   not exist. That is the migration it is there for. Loading it over a damaged current file
//   would bring back mailboxes that predate their residency pins.
// - A file that exists but cannot be read or parsed is moved aside to
//   <name>.corrupt-<time>.json and never overwritten.
// - Every good load leaves a last good copy, <name>.bak.json, and a damaged
//   file is replaced by that copy before it falls back to empty.
// - What happened is returned as a sentence, so main can log it and tell the
//   operator instead of starting them on stale or empty data in silence.
'use strict';
const fs = require('fs');
const path = require('path');

const { pause } = require('./atomic-write');

// Windows reports a file held open by antivirus or a backup agent as busy or
// denied. That clears in moments, so it is worth a short second look before a
// perfectly good file is treated as damaged. Wider than atomic-write's set,
// which covers a rename: a READ can also see EIO or EAGAIN from a file a
// backup agent is streaming.
const TRANSIENT = new Set(['EBUSY', 'EPERM', 'EACCES', 'EIO', 'EAGAIN']);

// About two seconds in all. A scan or a sync upload of a small file can hold it
// for longer than the 150 ms this used to allow, and a lock that outlasted it
// sent a perfectly good store to .corrupt-* and started the session on the
// previous launch's .bak copy. These reads happen at startup, before the
// window, so waiting here costs a slower launch at worst.
const READ_RETRY_MS = [50, 100, 200, 300, 500, 500, 500];

function readText(file) {
  for (let attempt = 0; ; attempt++) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (attempt >= READ_RETRY_MS.length || !TRANSIENT.has(err.code)) throw err;
      pause(READ_RETRY_MS[attempt]);
    }
  }
}

function stem(file) {
  return file.replace(/\.json$/i, '');
}

function backupPath(file) {
  return stem(file) + '.bak.json';
}

function parse(text, valid) {
  const value = JSON.parse(text);
  if (!valid(value)) throw new Error('unexpected content');
  return value;
}

// Keep the damaged file where a person can find it. A rename first, because it
// also gets the file out of the way of the next save; a copy when the rename is
// refused, because the bytes are what matter. Null when neither worked, and the
// caller must then not write over the file at all.
function setAside(file) {
  const aside = stem(file) + '.corrupt-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
  try { fs.renameSync(file, aside); return aside; } catch {}
  try { fs.copyFileSync(file, aside); return aside; } catch {}
  return null;
}

// The file a save is about to replace, made safe first. True when the save may
// go ahead: the damaged file was moved or copied aside, or it is no longer
// there to protect.
function setAsideBeforeWrite(file) {
  if (!fs.existsSync(file)) return true;
  return setAside(file) !== null;
}

// Returns { value, from, error, held }:
//   value  the parsed content, or null when the caller should start empty
//   from   'file', 'legacy', 'backup' or 'none'
//   error  null, or one plain sentence saying what went wrong and what was kept
//   held   true when a damaged file could not be moved aside, so the caller
//          must call setAsideBeforeWrite before its next save
function loadDurable(file, { legacy = null, valid = (v) => !!v && typeof v === 'object' && !Array.isArray(v) } = {}) {
  const name = path.basename(file);
  let text;
  try {
    text = readText(file);
  } catch (err) {
    if (err.code === 'ENOENT') {
      if (legacy) {
        try { return { value: parse(fs.readFileSync(legacy, 'utf8'), valid), from: 'legacy', error: null, held: false }; } catch {}
      }
      return { value: null, from: 'none', error: null, held: false };
    }
    return recover(file, name, err.code || err.message, valid);
  }
  let value;
  try {
    value = parse(text, valid);
  } catch {
    return recover(file, name, 'its content is damaged', valid);
  }
  // The last good copy, refreshed on every good load rather than on every
  // save: a save happens several times a minute, and this is only ever read
  // back after a crash.
  try { fs.writeFileSync(backupPath(file), text, { mode: 0o600, flush: true }); } catch {}
  return { value, from: 'file', error: null, held: false };
}

function recover(file, name, why, valid) {
  const aside = setAside(file);
  let value = null;
  let from = 'none';
  try {
    value = parse(fs.readFileSync(backupPath(file), 'utf8'), valid);
    from = 'backup';
  } catch {}
  const loaded = from === 'backup'
    ? 'Loaded the last good copy, ' + path.basename(backupPath(file)) + ', saved when Microsoft Dev Console last started.'
    : 'No good copy was found, so it started empty.';
  const kept = aside
    ? 'The damaged file was kept as ' + path.basename(aside) + '.'
    : 'The damaged file could not be moved aside, so it will not be overwritten until it can be.';
  return { value, from, error: name + ' could not be read (' + why + '). ' + loaded + ' ' + kept, held: !aside };
}

module.exports = { loadDurable, setAsideBeforeWrite, setAside, readText, backupPath };
