// Whether this copy of Flightdeck is installed for all users.
//
// The per-user installer puts the app in %LOCALAPPDATA%\Programs and it updates
// itself. The all-users installer (upstream's scripts/intune-package.js, not
// in this fork) can only put it under Program Files, where a standard user
// cannot write and where several
// people on a pooled AVD host share one install, so every update there arrives
// through Intune. Where the exe is running from is therefore the whole answer:
// there is no setting to get wrong, and no second build of the app.
//
// A wrong answer here can only turn self-update on or off. It touches no data.
'use strict';
const fs = require('fs');
const path = require('path');

// ProgramW6432 first: it is the 64-bit Program Files folder in both 32-bit and
// 64-bit processes, where ProgramFiles depends on which one is asking.
function programFilesRoot(env) {
  return (env && (env.ProgramW6432 || env.ProgramFiles)) || null;
}

// path.win32 throughout, so the answer does not depend on where it is asked.
// Resolving settles slashes and dot segments; the trailing backslash in the
// comparison is what keeps "C:\Program FilesX" from matching "C:\Program Files".
//
// The real path comes first because Windows reports an app started through a
// short 8.3 name (C:\PROGRA~1\...) by that name, and only the native call expands
// it. A path that cannot be resolved is judged as given.
function isManaged(execPath, env = process.env, realpath = fs.realpathSync.native) {
  const root = programFilesRoot(env);
  if (!root || !execPath) return false;
  let exe = String(execPath);
  try { exe = realpath(exe) || exe; } catch { /* judged as given */ }
  const normal = (p) => path.win32.resolve(String(p)).toLowerCase().replace(/\\+$/, '');
  return normal(exe).startsWith(normal(root) + '\\');
}

module.exports = { programFilesRoot, isManaged };
