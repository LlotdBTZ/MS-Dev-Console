// A folder of JSON records named by their own timestamp: drift runs
// (<userData>/drift) and tenant configuration snapshots
// (<workspace>/config-backup). drift.js and configbackup.js used to carry
// identical copies of this; each now makes one store with its own folder name,
// retention and log label.
//
// A record's id IS its file name, derived from its `at` timestamp
// (2026-11-12T22:45:11.123Z -> 2026-11-12T22-45-11-123Z), and only a name of
// exactly that shape is ever read, listed or deleted, so nothing a caller
// passes as an id can reach another file.
'use strict';
const fs = require('fs');
const path = require('path');
const { diag } = require('./diag-log');
const { writeFileAtomicSync } = require('./atomic-write');

const ID_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;

function idFor(iso) {
  return String(iso).replace(/[:.]/g, '-');
}

// dir: the folder name under the base directory each call is given.
// label: the words a failed save is logged under.
// keep: how many records prune keeps by default, newest first.
function createTimestampedStore({ dir, label, keep: defaultKeep }) {
  const dirOf = (base) => path.join(base, dir);

  // Persist one record. Returns { id, at, file }, or null if it could not be
  // written: a failed save must never take down the work that produced it.
  function save(base, record) {
    if (!base || !record) return null;
    try {
      const at = record.at || new Date().toISOString();
      const id = idFor(at);
      if (!ID_RE.test(id)) return null;
      const folder = dirOf(base);
      fs.mkdirSync(folder, { recursive: true });
      const file = path.join(folder, id + '.json');
      writeFileAtomicSync(file, JSON.stringify({ ...record, at, id }, null, 2) + '\n');
      return { id, at, file };
    } catch (err) {
      diag(label + ' save failed:', err.message);
      return null;
    }
  }

  // Every stored record, newest first, without loading the bodies.
  function list(base) {
    if (!base) return [];
    let files = [];
    try {
      files = fs.readdirSync(dirOf(base)).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }
    return files
      .map((f) => f.replace(/\.json$/, ''))
      .filter((id) => ID_RE.test(id))
      .sort((a, b) => b.localeCompare(a))
      .map((id) => ({ id, at: id.replace(/-(\d{2})-(\d{2})-(\d{3})Z$/, ':$1:$2.$3Z') }));
  }

  function read(base, id) {
    if (!base || !ID_RE.test(String(id))) return null;
    try {
      return JSON.parse(fs.readFileSync(path.join(dirOf(base), id + '.json'), 'utf8'));
    } catch {
      return null;
    }
  }

  function latest(base) {
    const all = list(base);
    return all.length ? read(base, all[0].id) : null;
  }

  // Keep the folder from growing without bound. Returns how many were removed.
  function prune(base, keep = defaultKeep) {
    const all = list(base);
    for (const r of all.slice(keep)) {
      try { fs.unlinkSync(path.join(dirOf(base), r.id + '.json')); } catch { /* gone already */ }
    }
    return Math.max(0, all.length - keep);
  }

  return { dirOf, save, list, read, latest, prune };
}

module.exports = { createTimestampedStore, idFor, ID_RE };
