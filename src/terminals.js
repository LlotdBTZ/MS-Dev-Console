// Profile terminals: an interactive PowerShell or Bash shell per profile, in
// the panel docked under the blades.
//
// Each terminal is a real shell running as the operator in a pseudoconsole
// (node-pty) that lives here in the main process. The page only sends what is
// typed and the panel's size for a terminal id it was given, and gets the
// shell's output back. It never names a program or a command line: main picks
// the executable from the shells detected on this machine, and the page can
// only ask for "powershell" or "bash".
//
// A terminal starts in its profile's workspace folder, with the environment
// the agent's own tools get for that profile (Assistant._profileProcessEnv),
// so az and terraform there act as that profile and never as the operator's
// own az login (a profile with no tenant gives its terminals an Azure CLI
// folder of their own, apart from its agents': terminalEnv below). It is not
// confined to that folder: it is an ordinary shell,
// and the panel says so. The agent never sees, reads or types into these
// terminals and their output is never sent to a model. They are not tools.
//
// Pure: no Electron. main.js loads Electron and no test can require it, so the
// shell detection, the per-profile registry, the id checks, the panel's view
// preference and the IPC handlers all live here, where a headless test
// can drive them with a fake pseudoconsole and a fake ipcMain.
'use strict';

const crypto = require('crypto');
const { plainObject } = require('./values');
const fs = require('fs');
const path = require('path');
// Where the Azure SDKs, Az PowerShell's environment credential and azd read a
// service principal, a certificate or a password from. They are the
// operator's own, set for their own work, and no terminal of a profile gets
// them: a script there that reached for them would act as the operator. The
// list lives in azure-cli.js so the agents' child processes strip the same
// names (Assistant._profileProcessEnv).
const { AZURE_IDENTITY_VARS } = require('./azure-cli');
const { isolatedVars } = require('./cloud-cli-env');
// The variables that keep aws, gcloud, gsutil and Google's libraries on a
// profile's own folders (src/cloud-cli-env.js isolatedVars). A terminal whose
// base lacks one is refused.
const CLOUD_CLI_VARS = Object.freeze(['AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE', 'CLOUDSDK_CONFIG', 'GOOGLE_APPLICATION_CREDENTIALS', 'BOTO_CONFIG']);

// Refusals are fixed text, so nothing a caller sent can end up inside one.
const REFUSED = Object.freeze({
  sender: 'Terminals can only be used from the main Microsoft Dev Console window.',
  stale: 'That terminal request was for a profile that is no longer on screen. Nothing was started.',
  profile: 'There is no profile to open a terminal for.',
  folder: 'This profile has no workspace folder, so it has no terminal.',
  kind: 'A terminal is either PowerShell or Bash.',
  noPowerShell: 'PowerShell was not found on this PC.',
  noBash: 'Neither Git Bash nor a WSL distribution was found on this PC.',
  env: 'The profile\'s environment could not be prepared, so no terminal was started.',
  azureCli: 'This profile\'s Azure CLI folder could not be prepared, so no terminal was started: az there would have used your own sign-in.',
  terminalAzure: 'This profile\'s terminal Azure CLI folder could not be made, so no terminal was started.',
  sharedAzure: 'This terminal would have used the Azure CLI folder the assistants share, so it was not started.',
  cloudCli: 'This profile\'s AWS and Google Cloud CLI folders could not be prepared, so no terminal was started: aws and gcloud there would have used your own sign-in.',
  terminalCloud: 'This profile\'s terminal AWS and Google Cloud folders could not be made, so no terminal was started.',
  link: 'Only an http or https link opens in your browser.',
  spawn: 'The shell could not be started',
  perProfile: 'This profile already has the most terminals it can have open. Close one first.',
  total: 'Microsoft Dev Console already has the most terminals it can have open. Close one first.',
  unknown: 'That terminal is not open for the profile on screen.',
  panel: 'The terminal panel setting was not an open flag, a height and a notice flag.',
});

// Both caps are generous for a person at a keyboard and stop a stuck page or
// a held key from starting shells without end.
const LIMITS = Object.freeze({ perProfile: 8, total: 24 });

// What main keeps of each terminal's output, so a page that reloads, or shows
// a profile it has not drawn yet, can paint what the shell already printed.
// Kept in memory only: it is never written to disk, logged or given to an
// agent.
const BACKLOG_CHARS = 256 * 1024;
// How far past the cap the backlog looks for a line break to start at, before
// it settles for cutting a line in two (keep, below).
const BACKLOG_LINE_SLACK = 16 * 1024;

// One message of typed or pasted text. A paste of a large file is the most a
// person sends at once, and this is well past that.
const MAX_INPUT_CHARS = 1024 * 1024;

// Why terminals ended, as main tells the page.
const END_REASONS = Object.freeze(['closed', 'deleted', 'signed_out', 'quit']);

const DEFAULT_SIZE = Object.freeze({ cols: 100, rows: 24 });
const COLS = Object.freeze({ min: 2, max: 1000 });
const ROWS = Object.freeze({ min: 1, max: 500 });

// Terminal ids are random, so a page cannot guess another profile's terminal,
// and their shape is checked before any lookup.
const ID_RE = /^term-[0-9a-f]{16}$/;
function validId(id) {
  return typeof id === 'string' && ID_RE.test(id);
}
function newId() {
  return 'term-' + crypto.randomBytes(8).toString('hex');
}

function refuse(error) {
  return { ok: false, error };
}

// ------------------------------------------------------------ shell detection

// Windows environment names are case-insensitive, and a plain object handed in
// by a test, or rebuilt by a caller, is not.
function envGet(env, name) {
  if (!env) return '';
  if (typeof env[name] === 'string') return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key && typeof env[key] === 'string' ? env[key] : '';
}

// Absolute folders only. A relative entry, such as '.', would be read against
// Flightdeck's own working folder, and an unexpanded %NAME% names nothing. A
// network share (\\server\share) is skipped too: an unreachable one can take
// many seconds to answer, and no shell is installed there.
function pathDirs(env) {
  return envGet(env, 'PATH')
    .split(';')
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter((d) => d && path.win32.isAbsolute(d) && !d.includes('%') && !d.startsWith('\\\\'));
}

function unique(list) {
  const seen = new Set();
  return list.filter((v) => {
    const k = String(v).toLowerCase();
    if (!v || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

const LABELS = Object.freeze({
  pwsh: 'PowerShell 7',
  powershell: 'Windows PowerShell',
  gitbash: 'Git Bash',
  wsl: 'WSL bash',
});

// Said in the terminal itself when it starts, because for WSL the scope above
// does not hold: Windows environment variables do not cross into WSL unless
// WSLENV names them, so this profile's Azure CLI folder means nothing there.
const WSL_NOTE = 'This is WSL bash. WSL keeps its own environment, so this profile\'s Azure, AWS and Google Cloud CLI folders do not apply inside it: az, terraform, aws and gcloud there use whatever WSL itself is signed in to.';

// Docker Desktop's own WSL distributions hold no user shell.
const WSL_INTERNAL = /^docker-desktop(-data)?$/i;
// A distribution name goes on wsl.exe's command line, so only the characters
// WSL itself allows in one are accepted.
const WSL_NAME = /^[A-Za-z0-9._-]{1,64}$/;

// wsl.exe -l -q writes UTF-16LE. A build that writes UTF-8, or nothing, is
// read too.
function wslDistributions(out) {
  let text = '';
  if (Buffer.isBuffer(out)) text = out.includes(0) ? out.toString('utf16le') : out.toString('utf8');
  else if (typeof out === 'string') text = out;
  return text
    .replace(/\u0000/g, '')
    .split(/\r?\n/)
    .map((s) => s.replace(/^\uFEFF/, '').trim())
    .filter((s) => s && WSL_NAME.test(s) && !WSL_INTERNAL.test(s));
}

// The shells this machine can start, as { powershell, bash }, each the one
// shell of that kind main would start, or null.
//
// PowerShell is PowerShell 7 when it is installed (its MSI folder, or pwsh.exe
// on PATH for the Store and winget installs), else Windows PowerShell 5.1,
// which every supported Windows has. Bash is Git Bash, the bash.exe of Git for
// Windows, from its standard install folders, Scoop's, or worked out from a
// git.exe on PATH; else WSL's bash when WSL has a distribution. WSL's own
// bash.exe in System32 is never taken for Git Bash: it has no git.exe beside
// it. Nor is MSYS2's or Cygwin's, which can sit beside a git.exe of their own:
// a folder is Git for Windows only when it holds git-bash.exe or mingw64.
//
// exists(file) resolves to whether the file is there (fs.promises.access).
// Every check runs off the main thread, so a slow drive on PATH delays this
// answer and nothing else. run(file, args) resolves to the program's stdout as
// a Buffer, or rejects; it is only asked about WSL, and only when there is no
// Git Bash.
async function detectShells({ env = process.env, exists, run } = {}) {
  const win = path.win32;
  const has = async (f) => {
    try { return !!(await exists(f)); } catch { return false; }
  };
  // The first of the files that is there, in the order given, all asked at once.
  const first = async (files) => {
    const list = unique(files);
    const there = await Promise.all(list.map(has));
    const at = there.indexOf(true);
    return at < 0 ? null : list[at];
  };
  const programFiles = unique([envGet(env, 'ProgramW6432'), envGet(env, 'ProgramFiles'), envGet(env, 'ProgramFiles(x86)')]);
  const systemRoot = envGet(env, 'SystemRoot') || envGet(env, 'windir') || 'C:\\Windows';
  const localAppData = envGet(env, 'LOCALAPPDATA');
  const userProfile = envGet(env, 'USERPROFILE');
  const dirs = pathDirs(env);

  let powershell = null;
  const pwsh = await first([
    ...programFiles.map((pf) => win.join(pf, 'PowerShell', '7', 'pwsh.exe')),
    ...dirs.map((d) => win.join(d, 'pwsh.exe')),
  ]);
  if (pwsh) {
    powershell = { kind: 'powershell', id: 'pwsh', label: LABELS.pwsh, file: pwsh, args: ['-NoLogo'] };
  } else {
    const legacy = win.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (await has(legacy)) powershell = { kind: 'powershell', id: 'powershell', label: LABELS.powershell, file: legacy, args: ['-NoLogo'] };
  }

  // Git for Windows puts Git\cmd on PATH by default, and Git\bin or
  // Git\mingw64\bin with the other choices; each holds git.exe, and the
  // install's bash.exe is Git\bin\bash.exe in every case.
  const gitRoots = [
    ...programFiles.map((pf) => win.join(pf, 'Git')),
    ...(localAppData ? [win.join(localAppData, 'Programs', 'Git')] : []),
    ...(userProfile ? [win.join(userProfile, 'scoop', 'apps', 'git', 'current')] : []),
  ];
  const withGit = await Promise.all(dirs.map((d) => has(win.join(d, 'git.exe'))));
  dirs.forEach((d, i) => {
    if (!withGit[i]) return;
    const parent = win.dirname(d);
    const leaf = win.basename(d).toLowerCase();
    if (leaf === 'cmd' || leaf === 'bin') gitRoots.push(win.basename(parent).toLowerCase() === 'mingw64' ? win.dirname(parent) : parent);
  });
  const roots = unique(gitRoots);
  const isGitForWindows = await Promise.all(roots.map(async (r) => (await has(win.join(r, 'git-bash.exe'))) || (await has(win.join(r, 'mingw64')))));
  let bash = null;
  const gitBash = await first(roots.filter((_r, i) => isGitForWindows[i]).map((r) => win.join(r, 'bin', 'bash.exe')));
  if (gitBash) {
    // A login shell, as Git Bash's own shortcut starts it, so /etc/profile
    // puts the Git tools on PATH. CHERE_INVOKING tells an MSYS-style profile
    // to stay in the folder the shell starts in rather than going home.
    bash = { kind: 'bash', id: 'gitbash', label: LABELS.gitbash, file: gitBash, args: ['--login', '-i'], env: { CHERE_INVOKING: '1' } };
  } else {
    const wsl = win.join(systemRoot, 'System32', 'wsl.exe');
    if (typeof run === 'function' && (await has(wsl))) {
      let names = [];
      try { names = wslDistributions(await run(wsl, ['-l', '-q'])); } catch { names = []; }
      if (names.length) {
        // Named outright rather than left to WSL's default, which can be one of
        // Docker's distributions with no bash in it.
        bash = { kind: 'bash', id: 'wsl', label: LABELS.wsl + ' (' + names[0] + ')', file: wsl, args: ['-d', names[0], '-e', 'bash', '-l'], note: WSL_NOTE };
      }
    }
  }
  return { powershell, bash };
}

// The same answer for macOS and Linux, where the shells are ordinary programs in
// known folders.
//
// PowerShell is pwsh, from PATH or where Microsoft's packages and Homebrew put
// it. Bash is the operator's login shell when it is bash or zsh (so a Mac opens
// zsh, as Terminal.app does), else zsh or bash from the system folders. The
// kind stays "bash" because that is the word the page and the IPC use for "a
// POSIX shell". The shell is a login shell, so the operator's own profile puts
// their tools on PATH, as in any terminal window.
//
// env.SHELL is the operator's own setting, so it is used only when it is an
// absolute path whose last part is exactly "bash" or "zsh" (never a name or a
// string with a command in it) and the file exists. A program that can set
// this app's environment can already run anything as the operator; this keeps
// a stray value from being run as a shell, nothing more.
//
// Folders are absolute POSIX paths; the module does not use path.win32 here.
const POSIX_SHELL_NAMES = Object.freeze({ bash: 'Bash', zsh: 'Zsh' });
// The same folders the PowerShell bridge searches (src/platform.js).
const { POSIX_PWSH_FOLDERS } = require('./platform');
const NO_POSIX = Object.freeze({
  noPowerShell: 'PowerShell 7 (pwsh) was not found on this computer.',
  noBash: 'Neither zsh nor bash was found on this computer.',
});
async function detectShellsPosix({ env = process.env, exists } = {}) {
  const has = async (f) => {
    try { return !!(await exists(f)); } catch { return false; }
  };
  const first = async (files) => {
    const list = unique(files);
    const there = await Promise.all(list.map(has));
    const at = there.indexOf(true);
    return at < 0 ? null : list[at];
  };
  const pathDirsPosix = String((env && env.PATH) || '').split(':').filter((d) => d.startsWith('/'));
  const pwshFile = await first([...pathDirsPosix, ...POSIX_PWSH_FOLDERS].map((d) => d.replace(/\/+$/, '') + '/pwsh'));
  const powershell = pwshFile ? { kind: 'powershell', id: 'pwsh', label: LABELS.pwsh, file: pwshFile, args: ['-NoLogo'] } : null;

  const login = String((env && env.SHELL) || '');
  const loginName = login.startsWith('/') ? login.slice(login.lastIndexOf('/') + 1) : '';
  const candidates = [
    ...(POSIX_SHELL_NAMES[loginName] ? [login] : []),
    '/bin/zsh', '/usr/bin/zsh', '/bin/bash', '/usr/bin/bash',
  ];
  const shellFile = await first(candidates);
  let bash = null;
  if (shellFile) {
    const name = shellFile.slice(shellFile.lastIndexOf('/') + 1);
    bash = { kind: 'bash', id: name, label: POSIX_SHELL_NAMES[name] || name, file: shellFile, args: ['-l', '-i'] };
  }
  return { powershell, bash, ...NO_POSIX };
}

// What the + menu offers: the kind the page may ask for and the label that
// says which shell it is. Never the path or the arguments.
function shellChoices(detected) {
  const out = [];
  for (const kind of ['powershell', 'bash']) {
    const s = detected && detected[kind];
    if (s && typeof s.label === 'string') out.push({ kind, label: s.label });
  }
  return out;
}

// ------------------------------------------------------------ the registry

function intIn(v, { min, max }) {
  return Number.isInteger(v) && v >= min && v <= max;
}

// Every open terminal, by id, each owned by one profile.
//
//   spawn(file, args, opts)  node-pty's spawn (a fake one in tests)
//   env(profile)             { env } for the shell, or { error } to refuse;
//                            terminalEnv below builds it
//   isDir(dir)               whether the workspace folder is there
//   liveProfile(id)          the profile as it is now, or null once deleted
//   detect()                 resolves to detectShells' answer
//   onData(id, seq, data)    output, numbered so a page can drop a repeat
//   onExit(id, exitCode)     the shell ended by itself; the tab stays
//   onEnd(ids, reason)       terminals that are gone for good, and why
function createTerminals({ spawn, env, isDir, liveProfile, detect, onData, onExit, onEnd, makeId = newId, limits = LIMITS } = {}) {
  const records = new Map();
  // Profiles being deleted: no terminal opens on one from the moment the
  // delete starts until it has finished or failed (hold and release). Counted,
  // so a second delete of the same profile that ends first, cancelled, does
  // not lift the hold of one still running.
  const held = new Map();
  let detected = null;
  let detecting = null;

  // A fresh look, at most one at a time. Nothing looks at launch: the first
  // look is warm()'s, when the panel is first open, or the + menu's.
  function redetect() {
    if (!detecting) {
      detecting = Promise.resolve()
        .then(() => detect())
        .then((d) => { detected = d || { powershell: null, bash: null }; return detected; }, () => { detected = { powershell: null, bash: null }; return detected; })
        .finally(() => { detecting = null; });
    }
    return detecting;
  }
  // The last answer, or the first look when there is none yet.
  function shells() {
    return detected ? Promise.resolve(detected) : redetect();
  }
  // For the + menu: the last answer at once, with a fresh look started behind
  // it, so a shell installed since shows up on the next press and the menu
  // never waits on a slow drive.
  function menuShells() {
    if (!detected) return redetect();
    redetect();
    return Promise.resolve(detected);
  }
  // The panel is open: the first look starts in the background, so the +
  // menu usually has its answer by the time it is pressed. Once there is an
  // answer, or a look under way, this does nothing; a launch with the panel
  // closed, and an operator who never opens it, look at nothing at all (no
  // PATH folder, no wsl.exe).
  function warm() {
    if (!detected && !detecting) redetect();
  }

  function hold(profileId) {
    if (typeof profileId === 'string' && profileId) held.set(profileId, (held.get(profileId) || 0) + 1);
  }
  function release(profileId) {
    const n = held.get(profileId) || 0;
    if (n > 1) held.set(profileId, n - 1);
    else held.delete(profileId);
  }

  const ofProfile = (profileId) => [...records.values()].filter((r) => r.profileId === profileId);

  // The title a new tab gets: the shell's label, numbered from the second one
  // of its kind on the profile, filling the lowest free number.
  function titleFor(profileId, label) {
    const used = new Set(ofProfile(profileId).filter((r) => r.label === label).map((r) => r.n));
    let n = 1;
    while (used.has(n)) n++;
    return { n, title: n > 1 ? label + ' ' + n : label };
  }

  // A terminal the page may act on: a well-formed id, open, and owned by the
  // profile on screen. A terminal of a profile in the background keeps running
  // and is refused until its profile is on screen again.
  function get(screenProfileId, id) {
    if (!validId(id) || typeof screenProfileId !== 'string' || !screenProfileId) return null;
    const rec = records.get(id);
    return rec && rec.profileId === screenProfileId ? rec : null;
  }

  // At most once per pty: the reference is dropped here. node-pty's kill()
  // forks a helper that lists the processes on the shell's console by the
  // shell's process id, and then ends every one it names, or after 5 seconds
  // the shell's id itself. So it is asked of a live shell when its tab closes,
  // and of a shell that exited on its own at once, as the exit arrives (see
  // open): never later, when Windows may have given that id to an unrelated
  // process.
  function kill(rec) {
    try { if (rec.pty) rec.pty.kill(); } catch { /* already gone */ }
    rec.pty = null;
  }

  // The oldest output goes first, up to and including a line break, so the
  // backlog a page replays starts on a line of its own and never in the middle
  // of an escape sequence or of a character, wherever node-pty happened to
  // split the output into chunks. Only when there is no line break within
  // BACKLOG_LINE_SLACK of the cap (one line longer than that, or a full-screen
  // program drawing without any) is it cut at the cap itself, and then never
  // between the two halves of a character.
  function keep(rec, data) {
    rec.chunks.push(data);
    rec.size += data.length;
    if (rec.size <= BACKLOG_CHARS) return;
    const over = rec.size - BACKLOG_CHARS;
    const limit = over + BACKLOG_LINE_SLACK;
    let cut = -1;
    let before = 0; // characters in the chunks ahead of chunk i
    for (let i = 0; i < rec.chunks.length && before < limit; i++) {
      const c = rec.chunks[i];
      // The break must be the over-th character or later: everything up to
      // and including it goes.
      const nl = c.indexOf('\n', Math.max(0, over - 1 - before));
      if (nl >= 0 && before + nl < limit) {
        cut = before + nl + 1;
        break;
      }
      before += c.length;
    }
    dropFront(rec, cut >= 0 ? cut : over, cut < 0);
  }

  // Takes n characters off the front of the backlog. exact: a cut that lands
  // between the two halves of a character moves past the second.
  function dropFront(rec, n, exact) {
    let left = n;
    while (left > 0 && rec.chunks.length) {
      const head = rec.chunks[0];
      if (head.length <= left) {
        rec.chunks.shift();
        rec.size -= head.length;
        left -= head.length;
      } else {
        rec.chunks[0] = head.slice(left);
        rec.size -= left;
        left = 0;
      }
    }
    if (!exact || !rec.chunks.length) return;
    const head = rec.chunks[0];
    const c = head.charCodeAt(0);
    if (c >= 0xdc00 && c <= 0xdfff) {
      if (head.length === 1) rec.chunks.shift();
      else rec.chunks[0] = head.slice(1);
      rec.size -= 1;
    }
  }

  async function open(profile, kind) {
    if (!profile || typeof profile.id !== 'string' || !profile.id) return refuse(REFUSED.profile);
    if (kind !== 'powershell' && kind !== 'bash') return refuse(REFUSED.kind);
    if (held.has(profile.id)) return refuse(REFUSED.profile);
    const found = await shells();
    // The detection can take a moment (WSL is asked by running wsl.exe), and a
    // profile deleted or signed out in that moment must not get a shell that
    // nothing would ever end. A profile being deleted still resolves until its
    // last step, so it is refused by the hold.
    const now = held.has(profile.id) ? null : liveProfile(profile.id);
    if (!now) return refuse(REFUSED.profile);
    if (!now.workspace || !isDir(now.workspace)) return refuse(REFUSED.folder);
    if (ofProfile(now.id).length >= limits.perProfile) return refuse(REFUSED.perProfile);
    if (records.size >= limits.total) return refuse(REFUSED.total);
    const shell = found && found[kind];
    // A detection for another OS can say what is missing in its own words (Git Bash
    // and WSL mean nothing on a Mac).
    if (!shell || !shell.file) return refuse((found && (kind === 'bash' ? found.noBash : found.noPowerShell)) || (kind === 'bash' ? REFUSED.noBash : REFUSED.noPowerShell));
    let built = null;
    try { built = env(now); } catch { built = null; }
    if (built && typeof built.error === 'string') return refuse(built.error);
    if (!built || !built.env || typeof built.env !== 'object') return refuse(REFUSED.env);
    // What the shell itself needs on top, such as Git Bash's CHERE_INVOKING.
    const environment = { ...built.env, ...(shell.env || {}) };
    let pty;
    try {
      pty = spawn(shell.file, shell.args.slice(), {
        name: 'xterm-256color',
        cols: DEFAULT_SIZE.cols,
        rows: DEFAULT_SIZE.rows,
        cwd: now.workspace,
        env: environment,
        // The pseudoconsole Windows itself provides, not the copy node-pty
        // carries: that one is only for Windows builds that predate ConPTY.
        useConptyDll: false,
      });
    } catch (err) {
      const why = String((err && err.message) || err || '').split(/\r?\n/)[0].slice(0, 200);
      return refuse(REFUSED.spawn + (why ? ' (' + why + ').' : '.'));
    }
    let id = makeId();
    while (records.has(id)) id = makeId();
    const { n, title } = titleFor(now.id, shell.label);
    const rec = {
      id, profileId: now.id, kind, label: shell.label, n, title, note: shell.note || null,
      pty, exited: false, exitCode: null, chunks: [], size: 0, seq: 0,
    };
    records.set(id, rec);
    pty.onData((data) => {
      if (records.get(id) !== rec || typeof data !== 'string' || !data) return;
      rec.seq++;
      keep(rec, data);
      onData(id, rec.seq, data);
    });
    pty.onExit((e) => {
      if (records.get(id) !== rec || rec.exited) return;
      rec.exited = true;
      rec.exitCode = e && Number.isInteger(e.exitCode) ? e.exitCode : null;
      // Killed now, while the shell's process id is still its own, as VS Code
      // does: this frees node-pty's output worker. node-pty gives exit only
      // once the output has been read to its end, so nothing is lost. It
      // cannot close the pseudoconsole: node-pty forgets it the moment the
      // shell exits, so its console host stays until Flightdeck quits (with
      // useConptyDll false, as here). Closing the tab later kills nothing.
      kill(rec);
      onExit(id, rec.exitCode);
    });
    return { ok: true, id, title };
  }

  function write(screenProfileId, id, data) {
    const rec = get(screenProfileId, id);
    if (!rec || rec.exited || !rec.pty) return false;
    if (typeof data !== 'string' || !data || data.length > MAX_INPUT_CHARS) return false;
    try { rec.pty.write(data); } catch { return false; }
    return true;
  }

  function resize(screenProfileId, id, cols, rows) {
    const rec = get(screenProfileId, id);
    if (!rec || rec.exited || !rec.pty) return false;
    if (!intIn(cols, COLS) || !intIn(rows, ROWS)) return false;
    try { rec.pty.resize(cols, rows); } catch { return false; }
    return true;
  }

  // What the shell has printed so far, and the number of its last chunk, so a
  // page drawing it now can skip any chunk it is also sent live.
  function attach(screenProfileId, id) {
    const rec = get(screenProfileId, id);
    if (!rec) return refuse(REFUSED.unknown);
    return { ok: true, id, title: rec.title, note: rec.note, data: rec.chunks.join(''), seq: rec.seq, exited: rec.exited, exitCode: rec.exitCode };
  }

  // reason is one of END_REASONS, so the page can say why a tab went.
  function end(ids, reason) {
    const gone = [];
    for (const id of ids) {
      const rec = records.get(id);
      if (!rec) continue;
      records.delete(id);
      kill(rec);
      gone.push(id);
    }
    if (gone.length) onEnd(gone, reason);
    return gone;
  }

  // Closing a tab ends its shell, and everything that shell started.
  function close(screenProfileId, id) {
    const rec = get(screenProfileId, id);
    if (!rec) return refuse(REFUSED.unknown);
    end([id], 'closed');
    return { ok: true };
  }

  // The profile was deleted ('deleted') or signed out of its tenant
  // ('signed_out'): the shells ran in its folder with its Azure CLI sign-in.
  function endProfile(profileId, reason) {
    return end(ofProfile(profileId).map((r) => r.id), END_REASONS.includes(reason) ? reason : 'closed');
  }

  // Flightdeck is quitting. A shell left running would hold the workspace
  // folder and, through the console host, files an update has to replace.
  function endAll() {
    return end([...records.keys()], 'quit');
  }

  // The tabs of one profile, in the order they were opened. Ids and titles
  // only: never the output.
  function list(profileId) {
    return ofProfile(profileId).map((r) => ({ id: r.id, kind: r.kind, title: r.title, exited: r.exited, exitCode: r.exitCode }));
  }

  return { open, write, resize, attach, close, endProfile, endAll, list, shells, menuShells, redetect, warm, hold, release, get size() { return records.size; } };
}

// ------------------------------------------------------------ the environment

// The empty Azure CLI folders agents get when they have no sign-in of their own
// (Assistant._azureNoneDir: <dataDir>/azure-none/<profile id>, and the older
// shared <dataDir>/azure-none itself). They are there to keep those agents, the
// Playbook author on Auto-run among them, signed out, so no terminal ever uses
// one: an az login typed in a terminal would land there.
const AGENT_AZURE_NONE = 'azure-none';

// A profile with no tenant (the Playbook Center, the Ticket Center and the
// other workspace kinds) gives its terminals their own Azure CLI folder,
// <userData>/azure-terminal/<profile id>, made on first use and removed with
// the profile. Whatever az login the operator does in one stays with that
// profile's terminals. Only an id of plain characters names a folder, so
// none can climb out of azure-terminal.
const TERMINAL_AZURE_DIR = 'azure-terminal';
function terminalAzureDir(userDataDir, profileId) {
  const id = typeof profileId === 'string' ? profileId : '';
  if (typeof userDataDir !== 'string' || !userDataDir || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) return null;
  return path.join(userDataDir, TERMINAL_AZURE_DIR, id);
}
// The folder, made if it is not there yet, or null when it cannot be.
function ensureTerminalAzureDir(userDataDir, profileId, fsMod = fs) {
  const dir = terminalAzureDir(userDataDir, profileId);
  if (!dir) return null;
  try {
    fsMod.mkdirSync(dir, { recursive: true });
  } catch {
    return null;
  }
  return dir;
}
// When the profile is deleted. null: the id names no such folder; true: it is
// gone, or never was; false: it could not be removed (an az still running in
// it can hold a file on Windows).
function removeTerminalAzureDir(userDataDir, profileId, fsMod = fs) {
  const dir = terminalAzureDir(userDataDir, profileId);
  if (!dir || path.dirname(dir) !== path.join(userDataDir, TERMINAL_AZURE_DIR)) return null;
  try {
    fsMod.rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

// A terminal's environment, from the one the agent's own tools get for the
// profile (Assistant._profileProcessEnv, the base here, which already drops the
// operator's az login and ARM_* variables and points AZURE_CONFIG_DIR at the
// profile's own Azure CLI folder, or the agents' shared empty one). Resolves to
// { env }, or { error } to refuse.
//
//   profile        the profile the terminal is for
//   ownAzureDir(p) for a profile with no tenant (one with a kind): its
//                  terminals' own Azure CLI folder (ensureTerminalAzureDir),
//                  which replaces the agents' shared one
//   ownCloudDirs(p) the same for AWS and Google Cloud: its terminals' own
//                  folders (cloud-cli-env.js profileDirs with terminal: true),
//                  made, so a sign-in in such a terminal never reaches the
//                  workspace's agent, which keeps Bash on Auto-run
//
// A tenant profile keeps its own folder from the base. A profile left with no
// AZURE_CONFIG_DIR is refused: its folder could not be prepared, and az there
// would fall back to the operator's own login. So is one with no AWS and
// gcloud folders, for the same reason. So is one that would use the
// agents' azure-none, whatever happened.
// NoDefaultCurrentDirectoryInExePath stops cmd and PowerShell running a
// program of a typed name from the current folder before PATH, so a file
// someone left in the workspace cannot stand in for git or az.
function terminalEnv(base, { profile = null, ownAzureDir = null, ownCloudDirs = null } = {}) {
  if (!base || typeof base !== 'object') return { error: REFUSED.env };
  const workspace = !!(profile && profile.kind);
  const env = {};
  for (const [k, v] of Object.entries(base)) {
    const name = k.toUpperCase();
    if (AZURE_IDENTITY_VARS.includes(name) || name === 'NODEFAULTCURRENTDIRECTORYINEXEPATH') continue;
    if (workspace && name === 'AZURE_CONFIG_DIR') continue;
    env[k] = v;
  }
  if (workspace) {
    let own = null;
    try { own = typeof ownAzureDir === 'function' ? ownAzureDir(profile) : null; } catch { own = null; }
    if (typeof own !== 'string' || !own) return { error: REFUSED.terminalAzure };
    env.AZURE_CONFIG_DIR = own;
    let cloud = null;
    try { cloud = typeof ownCloudDirs === 'function' ? ownCloudDirs(profile) : null; } catch { cloud = null; }
    if (!cloud || typeof cloud.aws !== 'string' || typeof cloud.gcloud !== 'string') return { error: REFUSED.terminalCloud };
    Object.assign(env, isolatedVars(cloud));
  }
  const dir = envGet(env, 'AZURE_CONFIG_DIR');
  if (!dir) return { error: REFUSED.azureCli };
  // The same rule for AWS and Google Cloud: the base points both CLIs at the
  // profile's own folders (src/cloud-cli-env.js), and a base without them
  // would leave aws and gcloud on the operator's ~/.aws and %APPDATA%\gcloud.
  // GOOGLE_APPLICATION_CREDENTIALS and BOTO_CONFIG too: unset, Google's
  // libraries and gsutil fall back to the operator's own files.
  if (CLOUD_CLI_VARS.some((name) => !envGet(env, name))) return { error: REFUSED.cloudCli };
  const resolved = path.win32.resolve(dir);
  if (path.win32.basename(resolved).toLowerCase() === AGENT_AZURE_NONE
    || path.win32.basename(path.win32.dirname(resolved)).toLowerCase() === AGENT_AZURE_NONE) return { error: REFUSED.sharedAzure };
  env.NoDefaultCurrentDirectoryInExePath = '1';
  return { env };
}

// The state the popped-out assistant is sent: everything but the terminals,
// which it never draws and has no business listing.
function withoutTerminals(state) {
  if (!state || typeof state !== 'object') return state;
  const out = { ...state };
  delete out.terminals;
  delete out.terminalPanel;
  return out;
}

// A link a shell printed (an OSC 8 hyperlink) that the operator clicked: an
// http or https address, which main opens in their own browser, or null.
function safeLink(url) {
  if (typeof url !== 'string' || !url || url.length > 2048) return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
}

// ------------------------------------------------------------ the panel

// Whether the panel was open, how tall it was, and whether its first-run line
// was read. A view preference of the whole app, held once in the store like
// the profile menu's arrangement (src/profile-menu.js), never in a profile's
// silo: one panel serves every profile, and nothing here changes what a
// terminal can do.
//
//   store.data.terminalPanel    { open: boolean, height: number, noticeSeen: boolean }
const PANEL_KEY = 'terminalPanel';
const PANEL = Object.freeze({ minH: 120, maxH: 1200, defaultH: 260 });

function clampHeight(h) {
  const n = Math.round(Number(h));
  if (!Number.isFinite(n)) return PANEL.defaultH;
  return Math.max(PANEL.minH, Math.min(PANEL.maxH, n));
}

// What the store holds, read without trusting it: a missing or damaged record
// is a closed panel at the default height whose line was not read yet.
function panelView(store) {
  const rec = store && store.data && plainObject(store.data[PANEL_KEY]) ? store.data[PANEL_KEY] : {};
  return {
    open: rec.open === true,
    height: rec.height === undefined ? PANEL.defaultH : clampHeight(rec.height),
    noticeSeen: rec.noticeSeen === true,
  };
}

// The page sends the whole record. Anything that is not a real true or false
// for the flags, or a finite number for the height, is refused whole and keeps
// nothing. The height is kept in range rather than refused, since a drag
// past either end is the operator meaning "as far as it goes".
function savePanel(store, arg) {
  if (!plainObject(arg)) return refuse(REFUSED.panel);
  const keys = Object.keys(arg);
  if (keys.some((k) => !['open', 'height', 'noticeSeen'].includes(k))) return refuse(REFUSED.panel);
  if (typeof arg.open !== 'boolean' || typeof arg.noticeSeen !== 'boolean') return refuse(REFUSED.panel);
  if (typeof arg.height !== 'number' || !Number.isFinite(arg.height)) return refuse(REFUSED.panel);
  store.data[PANEL_KEY] = { open: arg.open, height: clampHeight(arg.height), noticeSeen: arg.noticeSeen };
  if (typeof store.save === 'function') store.save();
  return { ok: true };
}

// ------------------------------------------------------------ keys

// Ctrl+` (backquote) shows or hides the panel. main asks this for every key
// the main window and the portal views see, so it works wherever the keyboard
// is. The physical key, so a keyboard layout that puts another character there
// still has it.
function isToggleKey(input) {
  if (!input || input.type !== 'keyDown') return false;
  if (!(input.control || input.meta) || input.alt || input.shift) return false;
  return input.code === 'Backquote' || input.key === '`';
}

// The line-editing keys a shell uses that Flightdeck's own shortcuts would
// otherwise take: Ctrl+R searches the history in Bash and PowerShell instead
// of reloading the portal behind the panel, Ctrl+W deletes a word instead of
// closing a portal tab, and Ctrl+K cuts to the end of the line instead of
// opening the portal palette. main leaves them to the terminal only while a
// terminal has the keyboard.
const SHELL_KEYS = new Set(['r', 'w', 'k']);
function leavesToTerminal(input) {
  if (!input || input.type !== 'keyDown') return false;
  if (!input.control || input.meta || input.alt || input.shift) return false;
  return SHELL_KEYS.has(String(input.key || '').toLowerCase());
}

// ------------------------------------------------------------ IPC

// Every channel answers the main window only. The popped-out assistant runs the
// same page and preload, and it renders agent-written text: a script that got
// into it must find a terminal refused, not opened, typed into or read. The
// page names the profile it shows when it opens one, and a page that is not
// showing the profile main has on screen is refused; every other call is held
// to the profile on screen by the registry.
//
//   fromMainWindow(e)   the main window's app page: the window guard in
//                       src/ipc-guards.js and the frame guard beside it
//   registry            createTerminals()
//   activeProfile()     the profile on screen
//   store               for the panel's view preference
//   onChange()          a terminal opened or closed: push state
//   setFocus(on)        a terminal has, or lost, the keyboard
//   openExternal(url)   opens an http or https address in the operator's browser
function wireIpc(ipcMain, { fromMainWindow, registry, activeProfile, store, onChange, setFocus, openExternal }) {
  const screen = () => {
    const p = activeProfile();
    return p && typeof p.id === 'string' ? p : null;
  };
  ipcMain.handle('terminal-shells', async (e) => {
    if (!fromMainWindow(e)) return refuse(REFUSED.sender);
    return { ok: true, shells: shellChoices(await registry.menuShells()) };
  });
  // Never window.open: a window opened from the app page would be one of
  // Flightdeck's own, and a shell's output chose the address.
  ipcMain.handle('terminal-link', (e, url) => {
    if (!fromMainWindow(e)) return refuse(REFUSED.sender);
    const href = safeLink(url);
    if (!href) return refuse(REFUSED.link);
    openExternal(href);
    return { ok: true };
  });
  ipcMain.handle('terminal-open', async (e, arg) => {
    if (!fromMainWindow(e)) return refuse(REFUSED.sender);
    const p = screen();
    if (!p || !plainObject(arg) || arg.profileId !== p.id) return refuse(REFUSED.stale);
    const r = await registry.open(p, arg.kind);
    if (r.ok) onChange();
    return r;
  });
  ipcMain.handle('terminal-attach', (e, id) => {
    if (!fromMainWindow(e)) return refuse(REFUSED.sender);
    const p = screen();
    return registry.attach(p && p.id, id);
  });
  ipcMain.handle('terminal-close', (e, id) => {
    if (!fromMainWindow(e)) return refuse(REFUSED.sender);
    const p = screen();
    const r = registry.close(p && p.id, id);
    if (r.ok) onChange();
    return r;
  });
  // Opening the panel is what starts the first look for shells (warm).
  ipcMain.handle('terminal-panel-set', (e, arg) => {
    if (!fromMainWindow(e)) return refuse(REFUSED.sender);
    const r = savePanel(store, arg);
    if (r.ok && arg.open === true) registry.warm();
    return r;
  });
  // Keystrokes and sizes are sent, not invoked: one per key, answered by the
  // shell's own output rather than by a reply.
  ipcMain.on('terminal-input', (e, arg) => {
    if (!fromMainWindow(e) || !plainObject(arg)) return;
    const p = screen();
    registry.write(p && p.id, arg.id, arg.data);
  });
  ipcMain.on('terminal-resize', (e, arg) => {
    if (!fromMainWindow(e) || !plainObject(arg)) return;
    const p = screen();
    registry.resize(p && p.id, arg.id, arg.cols, arg.rows);
  });
  ipcMain.on('terminal-focus', (e, on) => {
    if (!fromMainWindow(e)) return;
    setFocus(on === true);
  });
}

// The channels main sends the main window on its own: output, an exit, the
// terminals that are gone, and the Ctrl+` toggle. Never to the popout.
const EVENTS = Object.freeze({ data: 'terminal-data', exit: 'terminal-exit', ended: 'terminal-ended', toggle: 'terminal-toggle' });

module.exports = {
  REFUSED, LIMITS, BACKLOG_CHARS, MAX_INPUT_CHARS, END_REASONS, DEFAULT_SIZE, LABELS, WSL_NOTE, PANEL_KEY, PANEL, EVENTS,
  AZURE_IDENTITY_VARS,
  validId, newId, detectShells, detectShellsPosix, wslDistributions, shellChoices, createTerminals,
  terminalEnv, terminalAzureDir, ensureTerminalAzureDir, removeTerminalAzureDir, withoutTerminals, safeLink,
  panelView, savePanel, isToggleKey, leavesToTerminal, wireIpc,
};
