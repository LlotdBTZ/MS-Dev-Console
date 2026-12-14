// The assistant's Claude and Codex account channels, moved out of main.js's
// wireIpc. Everything it needs from main is passed in, so the module loads no
// Electron and its rules can be tested with a fake ipcMain and a plain store
// (tests/unit/account-ipc.test.js).
//
// The account LIST is shared (adding and signing in are app-wide), but which
// account is in use is per silo: select and add name the profile the page is
// showing, and only that profile's silo moves.
'use strict';
const fs = require('fs');
const path = require('path');
const { renameAccount } = require('./account-dirs');

// A channel's argument: the page sends an object, an older page a bare value.
const accountArg = (arg, key) => (arg && typeof arg === 'object' ? arg : { [key]: arg });

// The Claude and Codex account channels are the same handlers, so they are
// made once. What differs between the engines is the settings below: the
// store keys, the sign-in, the file that holds a sign-in, the name a new
// account gets, and whether accounts can be renamed (Claude only, as the
// renderer offers Rename only there). Both engines keep every account, the
// default included, under app data, so every account signs out here without
// touching the operator's own Claude Code or Codex. (Until 3.7.0 Claude's
// default was ~/.claude and could not be signed out.)
//
//   <kind>-state    the accounts, and which one the named profile uses
//   <kind>-select   the named profile's silo moves to an existing account
//   <kind>-add      a new account, selected for the named profile
//   <kind>-signin   open the engine's own sign-in for an account
//   <kind>-signout  delete that account's sign-in file
//   <kind>-rename   give an account a new name (only when canRename)
//   <kind>-remove   remove an account; every silo that used it moves to the
//                   default, and the answer names them (movedText), so the
//                   operator is told which profiles changed
//
// Shared:   ipcMain, store, silos (src/silos.js), pushState
// Per kind: kind, listKey, siloKey, state(profile?), signIn(id), accountDir(id),
//           credentialsFile, newName, canRename
function wireAccountIpc({ ipcMain, store, silos, pushState, kind, listKey, siloKey, state, signIn, accountDir, credentialsFile, newName, canRename }) {
  // A request naming a profile that does not exist is refused and creates
  // nothing (silos.profileNamed); a read for one shows no active account.
  const namedState = (pid, read) => {
    const profile = silos.profileNamed(store, pid);
    return profile ? read(profile) : { ...read(), active: null };
  };
  ipcMain.handle(kind + '-state', (_e, pid) => namedState(pid, state));
  ipcMain.on(kind + '-select', (_e, arg) => {
    const { id, profileId } = accountArg(arg, 'id');
    const profile = silos.profileNamed(store, profileId);
    if (profile && (store.data[listKey] || []).some((a) => a.id === id)) {
      silos.set(store, profile, { [siloKey]: id });
      store.save();
      pushState();
    }
  });
  ipcMain.handle(kind + '-add', (_e, arg) => {
    const { name, profileId } = accountArg(arg, 'name');
    const profile = silos.profileNamed(store, profileId);
    if (!profile) return { ...namedState(profileId, state), error: 'That profile no longer exists.' };
    const id = store.newId();
    store.data[listKey].push({ id, name: String(name || '').trim() || newName });
    silos.set(store, profile, { [siloKey]: id });
    store.save();
    pushState();
    return state(profile);
  });
  ipcMain.on(kind + '-signin', (_e, id) => signIn(id));
  ipcMain.handle(kind + '-signout', (_e, id) => {
    const dir = accountDir(id);
    try {
      if (dir) fs.rmSync(path.join(dir, credentialsFile), { force: true });
    } catch {
      /* a sign-in file that cannot be removed leaves the account signed in */
    }
    pushState();
    return state();
  });
  // Any account can be renamed, the default included, since it holds whichever
  // login the operator signs into it. The list is app-wide, so a rename shows
  // in every profile; profileId only says which profile's active account to
  // report. A rename is a label: no folder, silo or residency pin changes (a
  // pin names the account's id), and src/account-dirs.js says why a name is
  // refused.
  if (canRename) {
    ipcMain.handle(kind + '-rename', (_e, arg) => {
      const { id, name, profileId } = arg && typeof arg === 'object' ? arg : {};
      const result = renameAccount(store.data[listKey], id, name);
      if (result.error) return { ...namedState(profileId, state), error: result.error };
      store.save();
      pushState();
      return namedState(profileId, state);
    });
  }
  ipcMain.handle(kind + '-remove', (_e, arg) => {
    const { id, profileId } = accountArg(arg, 'id');
    if (!silos.profileNamed(store, profileId)) return { ...namedState(profileId, state), error: 'That profile no longer exists.' };
    let moved = [];
    if (id !== 'default') {
      // Resolved while the account is still listed, and that is also the
      // check that it is one: an id that names no account folder is refused
      // before the list, any silo or the disk is touched.
      const dir = accountDir(id);
      if (!dir) return { ...namedState(profileId, state), error: 'That account is not set up.' };
      store.data[listKey] = store.data[listKey].filter((a) => a.id !== id);
      moved = silos.removeAccount(store, kind, id);
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* a folder that cannot be removed is left; the account is gone from the list */
      }
      store.save();
      pushState();
    }
    return { ...state(silos.profileNamed(store, profileId)), moved: silos.movedText(store, kind, moved) };
  });
}

module.exports = { wireAccountIpc };
