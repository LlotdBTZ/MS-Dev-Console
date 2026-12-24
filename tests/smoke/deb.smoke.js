// Smoke test of the installed Linux package: run after `sudo apt-get install
// ./dist/*.deb`, under a display (the Portable check's `deb` job runs it with
// xvfb-run). It checks the package as it ships, from outside the app.
//
// The app smoke test (app.smoke.js) cannot drive an installed build: a
// packaged app refuses Chromium's DevTools switches (the top of src/main.js)
// and ignores FLIGHTDECK_DEV_ROOT. So this one checks what can be seen from
// outside instead:
//   - the package installed its files, and the app runs sandboxed: every
//     renderer process has seccomp on and none was started with --no-sandbox.
//     The sandbox is either the setuid helper (chrome-sandbox, root-owned,
//     4755) or Linux user namespaces; the .deb's after-install script sets the
//     setuid bit only where namespaces are not available, so either counts;
//   - a launch with --remote-debugging-port is refused: the process exits and
//     no DevTools port answers;
//   - a plain launch stays up, shows its own window titled with the product name,
//     logs no fault (an uncaught exception, an unhandled rejection or a gone
//     process) and no Chromium FATAL line, and quits when asked.
//
// Its data goes to a throwaway HOME, so it starts from nothing and signs in
// to nothing; the folder is removed afterwards unless a check failed or
// SMOKE_KEEP=1 is set. Linux only; uses only Node built-ins and the system's
// dpkg, xwininfo and xprop (x11-utils). Only this run's own processes and
// windows count, so another copy of the app on the machine does not.
'use strict';
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');
const PRODUCT = require(path.join(REPO, 'package.json')).productName;
const PORT = 9333;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-deb-smoke-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass: !!pass });
  console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail ? '  - ' + detail : ''));
}

const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// The package's name, read from the .deb that was built (one in dist).
function packageName() {
  const debs = fs.readdirSync(path.join(REPO, 'dist')).filter((f) => f.endsWith('.deb'));
  if (debs.length !== 1) throw new Error(`expected one .deb in dist, found ${debs.length}`);
  return run('dpkg-deb', ['-f', path.join(REPO, 'dist', debs[0]), 'Package']).trim();
}

// The installed app's own executable: the file in the package's folder under
// /opt that is named for the package and can be run.
function installedFiles(pkg) {
  return run('dpkg', ['-L', pkg]).split('\n').map((l) => l.trim()).filter(Boolean);
}

// The app's environment: a throwaway HOME (its userData, Documents and any
// operator stores live there) and nothing that would make it run as Node.
function appEnv() {
  const home = path.join(ROOT, 'home');
  fs.mkdirSync(path.join(home, 'Documents'), { recursive: true });
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config') };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.FLIGHTDECK_DEV_ROOT;
  return env;
}

// A launch in its own process group, so it and every process it starts
// (zygote, renderers, GPU) can be ended together, and told apart from any
// other copy of the app on the machine.
function start(exe, args, logName) {
  const logFile = path.join(ROOT, logName);
  const log = fs.openSync(logFile, 'w');
  const child = spawn(exe, args, { env: appEnv(), stdio: ['ignore', log, log], detached: true });
  const state = { exited: null, code: null };
  child.on('exit', (code, signal) => { state.code = code; state.exited = code === null ? signal : code; });
  return { child, state, logFile };
}

// Ends a launch and everything it started.
function killGroup(launch) {
  try { process.kill(-launch.child.pid, 'SIGKILL'); } catch { /* already gone */ }
}

async function devtoolsAnswers() {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

// Every process on the machine with its parent, read from /proc.
function allProcesses() {
  const out = new Map();
  for (const pid of fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
    try {
      const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const ppid = (/^PPid:\s*(\d+)/m.exec(status) || [])[1];
      const seccomp = (/^Seccomp:\s*(\d+)/m.exec(status) || [])[1] || '';
      // Chromium retitles its children (setproctitle), so a renderer's command
      // line is one string with spaces, not NUL-separated arguments: read as
      // text.
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
      out.set(pid, { pid, ppid, seccomp, cmd });
    } catch { /* gone, or not ours to read */ }
  }
  return out;
}

// The processes this launch started (it and its descendants), never another
// copy's: each with its arguments and the seccomp mode the kernel reports (2
// is a seccomp-bpf filter, Chromium's sandbox; 0 is none).
function processesOf(launch, exe) {
  const all = allProcesses();
  const root = String(launch.child.pid);
  const ours = (p) => {
    for (let at = p, hops = 0; at && hops < 64; at = all.get(at.ppid), hops++) if (at.pid === root) return true;
    return false;
  };
  return [...all.values()].filter((p) => p.cmd.startsWith(exe) && ours(p))
    .map((p) => ({ pid: p.pid, seccomp: p.seccomp, args: p.cmd.slice(exe.length).trim().split(/\s+/) }));
}

// Whether this launch shows its main window: a top-level window titled
// exactly with the product's name (not "... could not start"), mapped, and
// owned by one of the launch's processes (_NET_WM_PID, which Chromium sets).
function windowShown(pids) {
  let tree = '';
  try { tree = run('xwininfo', ['-root', '-tree']); } catch { return false; }
  const ids = [...tree.matchAll(/^\s*(0x[0-9a-f]+) "([^"]*)"/gm)].filter((m) => m[2] === PRODUCT).map((m) => m[1]);
  for (const id of ids) {
    try {
      if (!/Map State:\s*IsViewable/.test(run('xwininfo', ['-id', id]))) continue;
      const pid = (/_NET_WM_PID\(CARDINAL\) = (\d+)/.exec(run('xprop', ['-id', id, '_NET_WM_PID'])) || [])[1];
      if (pid && pids.has(pid)) return true;
    } catch { /* gone */ }
  }
  return false;
}

(async () => {
  if (process.platform !== 'linux') {
    console.error('The package smoke test runs on Linux only.');
    process.exit(2);
  }
  const launches = [];
  try {
    const pkg = packageName();
    const files = installedFiles(pkg);
    const exe = files.find((f) => f.startsWith('/opt/') && path.basename(f) === pkg && fs.statSync(f).isFile());
    check('the package is installed with its executable', !!exe, `${pkg}, ${files.length} files`);
    if (!exe) throw new Error('no executable named ' + pkg + ' under /opt');

    // Which sandbox this machine gives it, for the log: the setuid helper or
    // user namespaces (checked below by what the renderers actually run with).
    const sandbox = path.join(path.dirname(exe), 'chrome-sandbox');
    let st = null;
    try { st = fs.statSync(sandbox); } catch { st = null; }
    const suid = !!st && st.uid === 0 && (st.mode & 0o7777) === 0o4755;
    console.log('sandbox helper: ' + (st ? `uid ${st.uid}, mode ${(st.mode & 0o7777).toString(8)}` : 'missing') + (suid ? ' (setuid)' : ' (user namespaces expected)'));
    check('the sandbox helper is installed', !!st && st.uid === 0, st ? '' : 'missing');

    // A launch with a DevTools port must exit before it opens anything, and
    // with the app's own refusal (process.exit(1) at the top of src/main.js),
    // not a crash: a FATAL abort also exits non-zero.
    const refused = start(exe, [`--remote-debugging-port=${PORT}`], 'refused-launch.log');
    launches.push(refused);
    for (let i = 0; i < 40 && refused.state.exited === null; i++) await sleep(250);
    const answered = await devtoolsAnswers();
    if (refused.state.exited === null) killGroup(refused);
    const refusedFatal = fs.readFileSync(refused.logFile, 'utf8').split('\n').some((l) => /\bFATAL\b/.test(l));
    check('a launch with --remote-debugging-port is refused', refused.state.code === 1 && !answered && !refusedFatal,
      JSON.stringify({ exited: refused.state.exited, answered, fatal: refusedFatal }));

    // A plain launch: up, its own window, no fault, and a clean quit.
    const app = start(exe, [], 'app.log');
    launches.push(app);
    let shown = false;
    for (let i = 0; i < 60 && !shown && app.state.exited === null; i++) {
      await sleep(500);
      shown = windowShown(new Set(processesOf(app, exe).map((p) => p.pid)));
    }
    check('the app shows its window', shown, app.state.exited === null ? '' : 'it exited: ' + app.state.exited);
    await sleep(8000); // its first state push, the Dashboard and any update check
    const renderers = processesOf(app, exe).filter((p) => p.args.includes('--type=renderer'));
    const unsandboxed = renderers.filter((p) => p.args.includes('--no-sandbox') || p.seccomp !== '2');
    check('every renderer runs sandboxed (seccomp on, no --no-sandbox)', renderers.length > 0 && unsandboxed.length === 0,
      `${renderers.length} renderers` + (unsandboxed.length ? `, ${unsandboxed.length} not: seccomp ${unsandboxed.map((p) => p.seccomp).join(',')}` : ''));
    check('the app is still running after it started', app.state.exited === null, app.state.exited === null ? '' : 'exited: ' + app.state.exited);
    try { app.child.kill('SIGTERM'); } catch {}
    for (let i = 0; i < 40 && app.state.exited === null; i++) await sleep(250);
    check('the app quits when asked', app.state.exited !== null, app.state.exited === null ? 'still running' : String(app.state.exited));

    // What the app and Chromium logged. An installed build keeps its data in
    // "Flightdeck Dev" under the config folder (src/main.js pins userData
    // there), which the launch must have made; its error log is only written
    // when something is logged.
    const output = fs.readFileSync(app.logFile, 'utf8');
    const fatal = output.split('\n').filter((l) => /\bFATAL\b/.test(l));
    check('Chromium logged no FATAL line', fatal.length === 0, fatal.slice(0, 3).join(' | '));
    const userData = path.join(ROOT, 'home', '.config', 'Flightdeck Dev');
    const errLog = path.join(userData, 'flightdeck-errors.log');
    let diag = '';
    try { diag = fs.readFileSync(errLog, 'utf8'); } catch { diag = ''; }
    const faults = diag.split('\n').filter((l) => /uncaught exception|unhandled rejection|process gone|startup failed/i.test(l));
    check('the app logged no fault', fs.existsSync(userData) && faults.length === 0,
      fs.existsSync(userData) ? faults.slice(0, 3).map((l) => l.slice(0, 160)).join(' | ') : 'no data folder at ' + userData);
  } catch (err) {
    check('package smoke run completed', false, err.message);
  }
  for (const launch of launches) killGroup(launch);
  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  if (failed || process.env.SMOKE_KEEP === '1') {
    console.log('Kept for inspection (app logs, its data folder): ' + ROOT);
  } else {
    fs.rmSync(ROOT, { recursive: true, force: true });
  }
  process.exit(failed ? 1 : 0);
})();
