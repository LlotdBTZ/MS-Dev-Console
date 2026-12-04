// Where Microsoft Dev Console keeps its files under Documents: the playbook
// library, the ticket store and one workspace per profile.
//
// It used to be Documents\Flightdeck, the same folder upstream Flightdeck
// uses. Both apps then shared one ticket store and one playbook library, and
// two apps writing one ticket store is a race neither can see. So the fork has
// its own folder, beside upstream's:
//
//   installed build   Documents\Microsoft Dev Console
//   npm start         Documents\Microsoft Dev Console (Dev)
//
// The dev copy has its own folder for the same reason it has its own profiles
// (%APPDATA%\Flightdeck-Dev): testing must never write into the tickets and
// workspaces of the copy in daily use. On a machine where Documents is
// redirected to OneDrive (the usual case here), both sit in the OneDrive
// Documents folder, as Flightdeck's does.
//
// MOVING OVER, ONCE. The first launch with this module copies what this copy
// had in Documents\Flightdeck into the new folder: the workspaces its own
// profiles point at, and Tickets and Playbooks. It copies and never moves or
// deletes: upstream Flightdeck still uses those files. Each folder is copied
// into the data folder's .moving folder and renamed into place when complete,
// so a copy cut short is recovered next launch instead of being taken as
// finished (healUnfinished, which acts only on names a move could have made).
// Then the profiles'
// stored workspace paths are rewritten to the new folder, and the store records
// the folder as done. Anything that failed to copy keeps its old path (it still
// works) and is retried at the next launch.
//
// Ticket and playbook files hold no absolute paths into the old folder, and
// the layout inside (workspaces beside Tickets) is kept, which the assistant's
// containment checks rely on (src/assistant.js RECURSE_ROOT_FIELDS).
'use strict';
const fs = require('fs');
const path = require('path');
const { pause } = require('./atomic-write');

const NAME = 'Microsoft Dev Console';
const DEV_NAME = 'Microsoft Dev Console (Dev)';
const OLD_NAME = 'Flightdeck';
const SHARED = ['Tickets', 'Playbooks'];

// The folder for this copy, under the given Documents folder.
function dataRootFor(documentsDir, { dev = false } = {}) {
  return path.join(documentsDir, dev ? DEV_NAME : NAME);
}

// Whether p lies inside root (not root itself).
function inside(root, p) {
  if (typeof p !== 'string' || !p) return false;
  const rel = path.relative(path.resolve(root), path.resolve(p));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// Where a copy is made before it takes its real name, and where anything it
// displaces is kept. Both are folders inside the data folder rather than
// siblings of the real ones ("Tickets.copying", "Playbooks.set-aside-..."), so
// the assistant can close them as a whole (moveFolders below,
// src/assistant.js _crossTenantRoots): a half-finished or set-aside copy of
// Tickets holds every tenant's tickets, and a sibling name was open to any
// profile's file tools while the app ran.
const MOVING = '.moving';
const ASIDE = '.set-aside';
// What 3.7.2 left beside the real folder. Still recognised, so its leftovers
// are recovered.
const LEGACY_SUFFIX = '.copying';

// Copies <oldRoot>/<top> into <newRoot>/<top> unless that exists, through
// <newRoot>/.moving/<top>, so only a complete copy ever takes the real name.
// Returns 'copied' or 'kept'.
function copyOnce(oldRoot, newRoot, top, fsImpl, wait, now) {
  const dst = path.join(newRoot, top);
  if (fsImpl.existsSync(dst)) return 'kept';
  const tmp = path.join(newRoot, MOVING, top);
  fsImpl.mkdirSync(path.dirname(tmp), { recursive: true });
  if (fsImpl.existsSync(tmp)) setAside(tmp, newRoot, fsImpl, wait, now, 'leftover');
  fsImpl.cpSync(path.join(oldRoot, top), tmp, { recursive: true });
  renameWithRetry(tmp, dst, fsImpl, wait);
  return 'copied';
}

// NOTHING IS DELETED AT STARTUP. Anything the move no longer needs (a leftover
// copy, a stale one, a name it refuses, the default a recovery displaces) is
// moved into <data>/.set-aside instead, once, and stays there until the
// operator clears it. The data folder sits in OneDrive, and 3.7.3 deleted a
// leftover Playbooks copy at every launch: OneDrive's mass-delete protection
// asked the operator to confirm each time and restored the folder when they
// did not, so the app deleted it again at the next launch. A rename is not a
// delete, so OneDrive has nothing to ask about, and .set-aside is closed to
// the assistant (moveFolders), so nothing parked there is readable by agents.
function setAside(p, newRoot, fsImpl, wait, now, label) {
  const aside = path.join(newRoot, ASIDE);
  fsImpl.mkdirSync(aside, { recursive: true });
  const stamp = new Date(now()).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  // Named for what it is: the folder, why it was set aside, and when.
  const base = path.basename(p) + (label ? '-' + label : '') + '-' + stamp;
  let target = path.join(aside, base);
  for (let i = 2; fsImpl.existsSync(target); i++) target = path.join(aside, base + '-' + i);
  renameWithRetry(p, target, fsImpl, wait);
  return target;
}

// The only top-level names a move can produce: the two shared stores, and the
// folder of each of this copy's profiles whose workspace is still in the old
// folder (a copy that failed keeps its old path, see migrateDataRoot). The
// repair below acts on nothing else. Anything can create a folder in the data
// folder, an approved agent command included, and a name there must never
// choose what gets copied out of Documents\Flightdeck, which holds other
// tenants' workspaces, or name the data folder itself ("..copying" once read
// as top ".").
function movableTops(store, oldRoot) {
  const tops = new Set(SHARED);
  for (const p of Array.isArray(store.data.profiles) ? store.data.profiles : []) {
    if (p && inside(oldRoot, p.workspace)) tops.add(path.relative(oldRoot, path.resolve(p.workspace)).split(path.sep)[0]);
  }
  return tops;
}

// A plain folder name that resolves directly inside both folders.
function safeTop(top, oldRoot, newRoot) {
  if (typeof top !== 'string' || !top || top === '.' || top === '..' || /[\\/]/.test(top)) return false;
  const direct = (root) => path.dirname(path.resolve(root, top)) === path.resolve(root);
  return direct(oldRoot) && direct(newRoot);
}

// Renaming a folder just after hundreds of files were written into it is
// refused (EPERM, EBUSY, EACCES) while OneDrive or the antivirus is still
// scanning them. That is what the first installed copy to move over hit with
// Playbooks: every file copied, then the rename failed. So the rename is tried
// again for a few seconds before it counts as failed.
const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_TRIES = 12;
const RENAME_WAIT_MS = 250;
function renameWithRetry(from, to, fsImpl, wait = pause) {
  for (let i = 1; ; i++) {
    try {
      fsImpl.renameSync(from, to);
      return;
    } catch (err) {
      if (!TRANSIENT.has(err && err.code) || i >= RENAME_TRIES) throw err;
      wait(RENAME_WAIT_MS);
    }
  }
}

// An unfinished copy (a name under .moving, or a 3.7.2 "<folder>.copying")
// means that folder's copy did not finish. Whatever sits at the real name may
// then not be the operator's data at all: when Playbooks failed to rename, the
// playbook library seeded a fresh default one at the real name later in the
// same launch, and the retry would have taken that for the finished copy. So,
// at every launch, even after the move is recorded as done (a 3.7.2 copy may
// have been restarted and recorded it over the default): the original is
// copied again, anything at the real name that was not itself a recorded copy
// is set aside under .set-aside (never deleted), and the copy takes its place.
// Profiles still pointing at the old folder are repointed.
//
// Only names movableTops allows, checked by safeTop, are recovered. Every
// other leftover, and every stale one, is set aside (setAside above), never
// deleted, and so are 3.7.3's "<folder>.set-aside-<date>" folders beside the
// real ones, which were open to the assistant there. Returns how many were
// recovered.
const LEGACY_ASIDE = /\.set-aside-\d{8}-\d{6}$/;
function healUnfinished({ store, oldRoot, newRoot, log, fsImpl, wait, now }) {
  if (!fsImpl.existsSync(newRoot)) return 0;
  let healed = 0;
  let refused = 0;
  let parked = 0;
  const park = (p, label) => {
    try { setAside(p, newRoot, fsImpl, wait, now, label); parked += 1; } catch (err) {
      log('data folder: a leftover folder could not be moved into ' + ASIDE + ' yet (' + ((err && err.code) || 'error') + ')');
    }
  };
  for (const entry of fsImpl.readdirSync(newRoot)) {
    if (LEGACY_ASIDE.test(entry)) park(path.join(newRoot, entry), 'moved');
  }
  const copied = new Set(Array.isArray(store.data.dataRootCopied) ? store.data.dataRootCopied : []);
  const allowed = movableTops(store, oldRoot);
  const leftovers = []; // { top, tmp, legacy }
  const movingDir = path.join(newRoot, MOVING);
  if (fsImpl.existsSync(movingDir)) {
    for (const entry of fsImpl.readdirSync(movingDir)) leftovers.push({ top: entry, tmp: path.join(movingDir, entry), legacy: false });
  }
  for (const entry of fsImpl.readdirSync(newRoot)) {
    if (entry.endsWith(LEGACY_SUFFIX)) leftovers.push({ top: entry.slice(0, -LEGACY_SUFFIX.length), tmp: path.join(newRoot, entry), legacy: true });
  }
  for (const { top, tmp } of leftovers) {
    if (!allowed.has(top) || !safeTop(top, oldRoot, newRoot)) {
      refused += 1;
      park(tmp, 'leftover');
      continue;
    }
    const src = path.join(oldRoot, top);
    const dst = path.join(newRoot, top);
    try {
      if (!fsImpl.existsSync(src) || (copied.has(top) && fsImpl.existsSync(dst))) {
        park(tmp, 'leftover'); // stale: nothing to recover, and nothing deleted
        continue;
      }
      // The leftover itself is set aside rather than trusted: a fresh copy of
      // the original is what takes the real name.
      setAside(tmp, newRoot, fsImpl, wait, now, 'leftover');
      parked += 1;
      const fresh = path.join(movingDir, top);
      fsImpl.mkdirSync(movingDir, { recursive: true });
      fsImpl.cpSync(src, fresh, { recursive: true });
      if (fsImpl.existsSync(dst)) setAside(dst, newRoot, fsImpl, wait, now, 'displaced');
      renameWithRetry(fresh, dst, fsImpl, wait);
      copied.add(top);
      healed += 1;
      for (const p of Array.isArray(store.data.profiles) ? store.data.profiles : []) {
        if (p && inside(src, p.workspace)) p.workspace = path.join(dst, path.relative(src, path.resolve(p.workspace)));
        else if (p && typeof p.workspace === 'string' && path.resolve(p.workspace) === path.resolve(src)) p.workspace = dst;
      }
    } catch (err) {
      log('data folder: an unfinished copy could not be recovered yet (' + ((err && err.code) || 'error') + '); it is retried at the next launch');
    }
  }
  if (healed) {
    store.data.dataRootCopied = [...copied];
    log(`data folder: recovered ${healed} folder(s) whose copy had not finished; anything found in their place was set aside under ${ASIDE}, not deleted`);
  }
  if (refused) log(`data folder: ignored ${refused} unfinished copy name(s) that no move of this copy could have made`);
  if (parked) log(`data folder: moved ${parked} leftover folder(s) into ${ASIDE}; nothing was deleted, clear it out by hand when you like`);
  return healed;
}

// The one-time move described at the top. Safe to call at every launch: once
// the store records newRoot it returns at once. Logs counts, never names
// (workspace folders carry client and tenant names).
//   store         the app store (data.profiles, data.dataRoot, save())
//   documentsDir  Documents, where the old Flightdeck folder is
//   newRoot       dataRootFor(...)
function migrateDataRoot({ store, documentsDir, newRoot, log = () => {}, fsImpl = fs, wait = pause, now = () => Date.now() }) {
  const result = { already: false, copied: 0, kept: 0, failed: 0, repointed: 0, healed: 0 };
  const oldRoot = path.join(documentsDir, OLD_NAME);
  result.healed = healUnfinished({ store, oldRoot, newRoot, log, fsImpl, wait, now });
  if (store.data.dataRoot === newRoot) {
    if (result.healed) { try { store.save(); } catch {} }
    result.already = true;
    return result;
  }
  fsImpl.mkdirSync(newRoot, { recursive: true });
  const copied = new Set(Array.isArray(store.data.dataRootCopied) ? store.data.dataRootCopied : []);
  const profiles = Array.isArray(store.data.profiles) ? store.data.profiles : [];
  const failed = new Set();
  if (fsImpl.existsSync(oldRoot)) {
    // The top-level folders to bring over: the shared stores, and whichever
    // folder each of this copy's profiles keeps its workspace in. Profiles of
    // other copies (upstream, the other fork copy) are not this store's, so
    // their workspaces stay where they are.
    const wanted = new Set(SHARED);
    for (const p of profiles) {
      if (p && inside(oldRoot, p.workspace)) wanted.add(path.relative(oldRoot, path.resolve(p.workspace)).split(path.sep)[0]);
    }
    for (const top of wanted) {
      const src = path.join(oldRoot, top);
      if (!fsImpl.existsSync(src)) continue;
      try {
        const how = copyOnce(oldRoot, newRoot, top, fsImpl, wait, now);
        result[how] += 1;
        if (how === 'copied') copied.add(top);
      } catch (err) {
        failed.add(top);
        result.failed += 1;
        log('data folder: one folder could not be copied yet (' + ((err && err.code) || 'error') + '); it is retried at the next launch');
      }
    }
    for (const p of profiles) {
      if (!p || !inside(oldRoot, p.workspace)) continue;
      const rel = path.relative(oldRoot, path.resolve(p.workspace));
      if (failed.has(rel.split(path.sep)[0])) continue;
      p.workspace = path.join(newRoot, rel);
      result.repointed += 1;
    }
  }
  store.data.dataRootCopied = [...copied];
  if (!failed.size) store.data.dataRoot = newRoot;
  try { store.save(); } catch {}
  log(`data folder: now ${newRoot}; copied ${result.copied} folder(s), kept ${result.kept} already there, repointed ${result.repointed} profile workspace(s)` + (result.failed ? `, ${result.failed} to retry` : ''));
  return result;
}

// The folders under Documents that belong to OTHER copies: upstream's
// Documents\Flightdeck (which, after the copy above, also still holds this
// copy's old workspaces and tickets) and the other fork copy's folder. None of
// them is this copy's data, and each holds more than one tenant's tickets and
// workspaces, so the assistant closes them to every profile's file tools
// (src/assistant.js _crossTenantRoots). Without this, the copy left behind in
// Documents\Flightdeck fell out of the fence the moment no profile pointed
// into it any more.
function otherDataRoots(documentsDir, { dev = false } = {}) {
  return [path.join(documentsDir, OLD_NAME), dataRootFor(documentsDir, { dev: !dev })];
}

// The data folder's own move folders (in-progress and set-aside copies), which
// may hold every tenant's tickets: the assistant closes them like the other
// copies' folders (src/main.js passes them with otherDataRoots).
function moveFolders(dataRoot) {
  return [path.join(dataRoot, MOVING), path.join(dataRoot, ASIDE)];
}

module.exports = { NAME, DEV_NAME, OLD_NAME, dataRootFor, otherDataRoots, moveFolders, migrateDataRoot };
