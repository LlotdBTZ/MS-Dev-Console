// Opens a console window running one program, for the two sign-ins that need a
// person at a keyboard (`claude` on first run, `codex login`). On Windows main
// builds a cmd.exe line (src/paths.js cmdConsoleLine). On macOS and Linux a
// program with no terminal attached cannot show its sign-in, so it is started
// inside a terminal emulator instead, and this module chooses which and builds
// the command line. Pure: the caller says which programs exist.
//
// The sign-in's environment (CLAUDE_CONFIG_DIR, CODEX_HOME) has to reach the
// program, and a terminal emulator does not pass its parent's environment on:
// Terminal.app starts a fresh login shell, and gnome-terminal hands the command
// to a server that was started earlier. So the variables are set in the command
// itself with env(1), never relied on through the spawn environment.
//
// Nothing here goes through a shell except the one string Terminal.app needs
// (AppleScript takes a command line, not an argument list), and that string is
// built by posixQuote and appleScriptString below. Every Linux emulator is
// given an argument list.
'use strict';

const { isMac, isLinux } = require('./platform');

// One POSIX shell word: everything inside single quotes is literal, so the
// only character that needs care is the quote itself.
function posixQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

// The text of an AppleScript string literal, without its quotes.
function appleScriptString(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

// An environment name is a plain identifier; a value is anything but NUL, which
// cannot be passed to a program at all.
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
function envPairs(env) {
  const out = [];
  for (const [k, v] of Object.entries(env && typeof env === 'object' ? env : {})) {
    if (!ENV_NAME.test(k) || typeof v !== 'string' || v.includes('\0')) continue;
    out.push(k + '=' + v);
  }
  return out;
}

// Terminal emulators in the order tried, each with the arguments that put "run
// this program with these arguments" after them. x-terminal-emulator is
// Debian's alternatives link to whichever the operator chose, so it goes
// first. Titles are not set: the flags for one differ in every emulator.
const LINUX_TERMINALS = Object.freeze([
  { file: 'x-terminal-emulator', before: ['-e'] },
  { file: 'gnome-terminal', before: ['--'] },
  { file: 'konsole', before: ['-e'] },
  { file: 'xfce4-terminal', before: ['-x'] },
  { file: 'kitty', before: [] },
  { file: 'alacritty', before: ['-e'] },
  { file: 'xterm', before: ['-e'] },
]);

// What to spawn to show `file args` in a console window:
//   { file, args }                 to spawn
//   null                           this OS has no way found
// platform is process.platform; has(name) says whether a program is on PATH.
// `env` holds only the variables the program needs beyond the usual ones.
function consoleLaunch({ platform = process.platform, title = '', file, args = [], env = {}, has = () => false } = {}) {
  if (typeof file !== 'string' || !file) return null;
  const pairs = envPairs(env);
  const program = pairs.length ? ['env', ...pairs, file, ...args] : [file, ...args];

  if (isMac(platform)) {
    // Terminal.app is always present. Whether its window outlives the program
    // is the operator's Terminal setting, so nothing here depends on it.
    const line = program.map(posixQuote).join(' ');
    const script = 'tell application "Terminal"\nactivate\ndo script "' + appleScriptString(line) + '"\nend tell';
    return { file: 'osascript', args: ['-e', script] };
  }

  if (isLinux(platform)) {
    const term = LINUX_TERMINALS.find((t) => has(t.file));
    if (!term) return null;
    // sh -c with the program as positional arguments: no quoting at all, and a
    // pause at the end so the window does not vanish before the result is read.
    const wrapped = ['sh', '-c', '"$@"; status=$?; printf "\\nPress Enter to close this window. "; read -r _; exit $status', 'sh', ...program];
    return { file: term.file, args: [...term.before, ...wrapped] };
  }

  return null;
}

module.exports = { consoleLaunch, posixQuote, appleScriptString, LINUX_TERMINALS };
