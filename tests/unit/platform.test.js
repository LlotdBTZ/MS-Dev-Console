// The platform helpers (src/platform.js) and the sign-in console launcher
// (src/terminal-launch.js), asked about every OS from whichever OS runs the
// tests, since both take the platform as an argument.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const platform = require('../../src/platform');
const { consoleLaunch, posixQuote, appleScriptString, LINUX_TERMINALS } = require('../../src/terminal-launch');

test('which command: where on Windows, which elsewhere', () => {
  assert.equal(platform.whichCommand('win32'), 'where');
  assert.equal(platform.whichCommand('darwin'), 'which');
  assert.equal(platform.whichCommand('linux'), 'which');
});

test('voice is Windows-only until there are pinned engine files for the others', () => {
  assert.equal(platform.voiceSupported('win32'), true);
  assert.equal(platform.voiceSupported('darwin'), false);
  assert.equal(platform.voiceSupported('linux'), false);
});

test('workspace command shell: Windows PowerShell on Windows, only an installed pwsh elsewhere', () => {
  const win = platform.powershellFor('Get-Date', { platform: 'win32' });
  assert.equal(win.file, 'powershell.exe');
  assert.deepEqual(win.args, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'Get-Date']);
  // pwsh is ignored on Windows: the command has always run in 5.1 there.
  assert.equal(platform.powershellFor('x', { platform: 'win32', pwsh: '/usr/bin/pwsh' }).file, 'powershell.exe');
  assert.equal(platform.powershellFor('x', { platform: 'linux' }), null);
  assert.equal(platform.powershellFor('x', { platform: 'darwin', pwsh: null }), null);
  const mac = platform.powershellFor('Get-Date', { platform: 'darwin', pwsh: '/usr/local/bin/pwsh' });
  assert.equal(mac.file, '/usr/local/bin/pwsh');
  assert.equal(mac.args.at(-1), 'Get-Date');
});

test('posixQuote keeps every character literal, including a quote', () => {
  assert.equal(posixQuote('plain'), "'plain'");
  assert.equal(posixQuote('a b'), "'a b'");
  assert.equal(posixQuote("it's"), "'it'\\''s'");
  assert.equal(posixQuote('$(rm -rf ~); `x`'), "'$(rm -rf ~); `x`'");
});

test('appleScriptString escapes backslashes and double quotes', () => {
  assert.equal(appleScriptString('a"b'), 'a\\"b');
  assert.equal(appleScriptString('a\\b'), 'a\\\\b');
});

test('macOS: Terminal.app through osascript, env set in the command, every word quoted', () => {
  const plan = consoleLaunch({
    platform: 'darwin', title: 't', file: '/Applications/My App/claude', args: [],
    env: { CLAUDE_CONFIG_DIR: "/Users/x/Library/Application Support/it's", DISABLE_AUTOUPDATER: '1' },
  });
  assert.equal(plan.file, 'osascript');
  assert.equal(plan.args[0], '-e');
  const script = plan.args[1];
  assert.match(script, /^tell application "Terminal"\nactivate\ndo script ".*"\nend tell$/s);
  assert.ok(script.includes("'env'"));
  assert.ok(script.includes("'/Applications/My App/claude'"));
  // The embedded single quote survives both layers: shell quoting, then AppleScript.
  assert.ok(script.includes("'CLAUDE_CONFIG_DIR=/Users/x/Library/Application Support/it'\\\\''s'"));
});

test('macOS: a value with a double quote cannot end the AppleScript string early', () => {
  const plan = consoleLaunch({ platform: 'darwin', file: 'codex', args: ['login'], env: { CODEX_HOME: '/x"; do shell script "id' } });
  const inner = plan.args[1].split('do script "')[1].split('"\nend tell')[0];
  // Every double quote inside the literal is preceded by a backslash.
  assert.equal(/(^|[^\\])"/.test(inner), false);
});

test('Linux: the first emulator that is installed, the program given as arguments', () => {
  const has = (n) => n === 'konsole' || n === 'xterm';
  const plan = consoleLaunch({ platform: 'linux', file: '/opt/codex', args: ['login'], env: { CODEX_HOME: '/home/a b/.codex' }, has });
  assert.equal(plan.file, 'konsole');
  assert.deepEqual(plan.args.slice(0, 4), ['-e', 'sh', '-c', '"$@"; status=$?; printf "\\nPress Enter to close this window. "; read -r _; exit $status']);
  // After sh's $0 come the env(1) words, unquoted: nothing here passes through a shell string.
  assert.deepEqual(plan.args.slice(4), ['sh', 'env', 'CODEX_HOME=/home/a b/.codex', '/opt/codex', 'login']);
});

test('Linux: gnome-terminal takes "--", kitty takes the program straight after', () => {
  const g = consoleLaunch({ platform: 'linux', file: 'claude', has: (n) => n === 'gnome-terminal' });
  assert.equal(g.args[0], '--');
  const k = consoleLaunch({ platform: 'linux', file: 'claude', has: (n) => n === 'kitty' });
  assert.equal(k.args[0], 'sh');
});

test('Linux: no emulator found is null, not a guess', () => {
  assert.equal(consoleLaunch({ platform: 'linux', file: 'claude', has: () => false }), null);
});

test('no env means no env(1) wrapper; bad names and NUL values are dropped', () => {
  const plain = consoleLaunch({ platform: 'linux', file: 'claude', has: () => true });
  assert.equal(plain.args.at(-1), 'claude');
  const odd = consoleLaunch({ platform: 'linux', file: 'claude', has: () => true, env: { 'BAD NAME': 'x', GOOD: 'a\0b', OK: 'fine', N: 3 } });
  assert.deepEqual(odd.args.slice(-3), ['env', 'OK=fine', 'claude']);
});

test('Windows and a missing program have no plan here (Windows has its own path in main)', () => {
  assert.equal(consoleLaunch({ platform: 'win32', file: 'claude.exe', has: () => true }), null);
  assert.equal(consoleLaunch({ platform: 'linux', file: '', has: () => true }), null);
});

test('the emulator list names each program once', () => {
  const names = LINUX_TERMINALS.map((t) => t.file);
  assert.equal(new Set(names).size, names.length);
});

test('self-update: Windows always, Linux only as an AppImage, macOS not until builds are signed', () => {
  assert.equal(platform.autoUpdateSupported({ platform: 'win32', env: {} }), true);
  assert.equal(platform.autoUpdateSupported({ platform: 'linux', env: {} }), false);
  assert.equal(platform.autoUpdateSupported({ platform: 'linux', env: { APPIMAGE: '/home/a/App.AppImage' } }), true);
  assert.equal(platform.autoUpdateSupported({ platform: 'darwin', env: { APPIMAGE: '/x' } }), false);
});

test('the macOS menu has the app, Edit and Window menus and nothing that reloads or opens DevTools', () => {
  const t = platform.macMenuTemplate();
  assert.deepEqual(t.map((m) => m.role), ['appMenu', 'editMenu', 'windowMenu']);
  assert.doesNotMatch(JSON.stringify(t), /viewMenu|reload|toggleDevTools|forceReload/i);
});

test('pwsh off PATH: the Homebrew and package folders are searched in order, a throwing check is skipped', () => {
  assert.equal(platform.findPwshPosix((f) => f === '/opt/homebrew/bin/pwsh'), '/opt/homebrew/bin/pwsh');
  assert.equal(platform.findPwshPosix((f) => f === '/usr/local/bin/pwsh' || f === '/usr/bin/pwsh'), '/usr/local/bin/pwsh');
  assert.equal(platform.findPwshPosix(() => false), null);
  assert.equal(platform.findPwshPosix((f) => { if (f.startsWith('/usr/local/')) throw new Error('x'); return f === '/snap/bin/pwsh'; }), '/snap/bin/pwsh');
  for (const d of platform.POSIX_PWSH_FOLDERS) assert.ok(d.startsWith('/') && !d.endsWith('/'), d);
});
