// Which operating system this copy runs on, and the few facts about it that more
// than one module needs. The app began as Windows-only; this is the one place
// the macOS and Linux ports ask "which OS is this" instead of each module
// comparing process.platform itself. Every function takes the platform as an
// argument (defaulting to the real one) so a unit test can ask about any OS
// from any OS.
//
// Anything with a Windows-only answer (the speech engine, whose pinned files
// are Windows builds; the PowerShell 5.1 fallback) is named here so a port has
// one list to work down, and so the answer is "not available on this OS yet"
// and never a crash.
'use strict';

const isWindows = (platform = process.platform) => platform === 'win32';
const isMac = (platform = process.platform) => platform === 'darwin';
const isLinux = (platform = process.platform) => platform === 'linux';

// The command that finds a program on PATH.
function whichCommand(platform = process.platform) {
  return isWindows(platform) ? 'where' : 'which';
}

// The push-to-talk engine is whisper.cpp's server and DLLs, pinned by hash to
// the Windows build (src/voice-engine.js PINS). There are no pinned macOS or
// Linux builds yet, so voice is Windows-only until there are.
function voiceSupported(platform = process.platform) {
  return isWindows(platform);
}

// The PowerShell the workspace command tool starts, as { file, args }, or null
// when there is none. Windows always has Windows PowerShell 5.1; macOS and
// Linux have only a PowerShell 7 the operator installed, which the Exchange
// bridge needs too (src/powershell.js). The gate that reads a command before
// it runs is written for PowerShell either way, so nothing else is offered in
// its place.
function powershellFor(command, { platform = process.platform, pwsh = null } = {}) {
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command];
  if (isWindows(platform)) return { file: 'powershell.exe', args };
  return pwsh ? { file: pwsh, args } : null;
}

// Where PowerShell 7 is installed on macOS and Linux, besides PATH: Homebrew
// (Apple Silicon and Intel), Microsoft's packages, distro packages and snap.
// Searched as well as PATH because an app started from the Dock or a desktop
// launcher gets a minimal PATH (/usr/bin:/bin:/usr/sbin:/sbin on macOS) that
// leaves the Homebrew folders out.
const POSIX_PWSH_FOLDERS = Object.freeze([
  '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/opt/microsoft/powershell/7', '/usr/local/microsoft/powershell/7', '/snap/bin',
]);

// The first pwsh found by exists(file) in the folders above, or null. PATH
// itself is asked by the caller first.
function findPwshPosix(exists) {
  for (const dir of POSIX_PWSH_FOLDERS) {
    const file = dir + '/pwsh';
    try { if (exists(file)) return file; } catch { /* unreadable: not there */ }
  }
  return null;
}

// Whether this build can replace itself with a newer one.
//   Windows  the NSIS installer's updater, as always.
//   macOS    no: Squirrel.Mac refuses an update whose signature does not match
//            the running app, and these builds are not signed yet. A newer
//            version is installed by hand until they are.
//   Linux    only an AppImage (electron-updater swaps the file; it sets
//            APPIMAGE). A .deb is updated by installing the new .deb.
function autoUpdateSupported({ platform = process.platform, env = process.env } = {}) {
  if (isWindows(platform)) return true;
  if (isLinux(platform)) return !!(env && env.APPIMAGE);
  return false;
}

// The macOS application menu: the app menu (About, Hide, Quit), Edit (so the
// keyboard shortcuts for copy, paste, undo and select all work in text fields)
// and Window. Roles only, so the labels and shortcuts are macOS's own. No View
// menu: its default items reload the page and open DevTools.
function macMenuTemplate() {
  return [{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }];
}

module.exports = { isWindows, isMac, isLinux, whichCommand, voiceSupported, powershellFor, autoUpdateSupported, macMenuTemplate, POSIX_PWSH_FOLDERS, findPwshPosix };
