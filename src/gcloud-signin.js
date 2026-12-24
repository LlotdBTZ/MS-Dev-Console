// Google Cloud sign-in for a Google Cloud profile, through the operator's own
// Google Cloud CLI (gcloud), with the sign-in kept in a folder of the
// profile's own (docs/DECISIONS.md, 2026-12-14: the operator chose gcloud over
// registering an OAuth client of their own).
//
// WHERE THE SIGN-IN LIVES. gcloud keeps every credential under CLOUDSDK_CONFIG.
// A profile's sign-in goes in <userData>/gcloud-signin/<id>, which is NOT the
// CLOUDSDK_CONFIG its agent processes and terminals get (cloud-cli/<id>/gcloud,
// src/cloud-cli-env.js, which stays empty). Were it the same folder, any
// agent shell could run gcloud as that client with no card, writes included.
// Here only main reads it, and a token reaches an agent only through the gated
// read tools still to come, as the AWS token does (src/aws-sso.js). userData
// is a private root of the gate's file fence, so file tools cannot open it.
//
// THE SIGN-IN. `gcloud auth login --no-launch-browser` prints a Google sign-in
// link and waits for the code Google shows after consent. main opens that link
// in the PROFILE'S OWN partition and reads the code from the address of
// Google's code page (AUTHCODE_HOST) as the window lands on it, then hands it
// to gcloud's stdin, so the operator neither sees nor pastes it. What gcloud
// prints and where Google sends the code are gcloud's behaviour as known when
// this was written, never checked against a real gcloud on the dev PC (it is
// not installed there): the backlog lists what to check on first use.
//
// HOW GCLOUD IS RUN. Through the Cloud SDK's bundled Python and lib\gcloud.py,
// never gcloud.cmd: a .cmd file can only run through cmd.exe, whose command
// line parsing is its own, which is why src/azure-cli.js runs az the same way.
// Every argument is fixed text; nothing a profile or a page supplies reaches a
// command line. The code reaches gcloud on stdin, and only if it is one line of
// the characters a Google authorization code uses.
//
// No Electron. Running, spawning, the filesystem and the clock are passed in.
'use strict';
const path = require('path');
const cloudCliEnv = require('./cloud-cli-env');

// A Google Cloud project ID: 6 to 30 lower-case letters, digits and hyphens,
// starting with a letter and not ending with a hyphen.
const PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
// The sign-in link gcloud prints, which is the only page opened for it. It
// counts only once something follows it (gcloud prints a line break and the
// code prompt after it): a long link can arrive split across two chunks of
// output, and the first half alone would open a page with no redirect or state.
const SIGNIN_LINK = /https:\/\/accounts\.google\.com\/o\/oauth2\/[^\s"'<>]+(?=\s)/;
// The page Google redirects to with the code for --no-launch-browser.
const AUTHCODE_HOST = 'sdk.cloud.google.com';
// A Google authorization code: one line of URL-safe characters ("4/0Ab...").
const CODE = /^[\w\-/.~]{10,1024}$/;
// How long a sign-in may stay open, and how long a plain gcloud call may run.
const SIGNIN_TIMEOUT_MS = 10 * 60 * 1000;
const CALL_TIMEOUT_MS = 60 * 1000;
// A gcloud access token lives an hour; it is reused for less than that.
const TOKEN_REUSE_MS = 45 * 60 * 1000;

// The Cloud SDK, as { file, args, root }.
//
// Windows: its bundled Python running lib\gcloud.py. Looked for on PATH (the
// bin folder holding gcloud.cmd) and in the installer's two default places.
// null when there is none, or when it has no bundled Python (an install that
// relies on a system Python is not run, rather than guessing which Python
// that is).
//
// macOS and Linux: the gcloud script itself. The reason Windows avoids it does
// not apply: there it is a .cmd that only cmd.exe can run, while here it is an
// ordinary executable started with an argument list and no shell, and it picks
// its own Python as it does in any terminal. Looked for on PATH (absolute
// entries only) and in the places the official archive, Homebrew, the distro
// packages and snap put it, because an app started from the Dock or a launcher
// has a PATH without most of them.
const POSIX_GCLOUD_BINS = Object.freeze([
  '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/snap/bin',
  '/opt/homebrew/share/google-cloud-sdk/bin', '/usr/local/share/google-cloud-sdk/bin',
  '/usr/lib/google-cloud-sdk/bin', '/opt/google-cloud-sdk/bin',
]);
function locate(env, exists, platform = process.platform) {
  const e = env || {};
  if (platform !== 'win32') {
    const p = path.posix;
    const dirs = String(e.PATH || '').split(':').filter((d) => p.isAbsolute(d));
    if (e.HOME && p.isAbsolute(e.HOME)) dirs.push(p.join(e.HOME, 'google-cloud-sdk', 'bin'));
    for (const dir of [...dirs, ...POSIX_GCLOUD_BINS]) {
      const file = p.join(dir, 'gcloud');
      if (exists(file)) return { file, args: [], root: p.resolve(dir, '..') };
    }
    return null;
  }
  const w = path.win32;
  const bins = [];
  for (const dir of String(e.Path || e.PATH || e.path || '').split(';').filter(Boolean)) {
    if (exists(w.join(dir, 'gcloud.cmd'))) bins.push(dir);
  }
  if (e.LOCALAPPDATA) bins.push(w.join(e.LOCALAPPDATA, 'Google', 'Cloud SDK', 'google-cloud-sdk', 'bin'));
  if (e['ProgramFiles(x86)']) bins.push(w.join(e['ProgramFiles(x86)'], 'Google', 'Cloud SDK', 'google-cloud-sdk', 'bin'));
  if (e.ProgramFiles) bins.push(w.join(e.ProgramFiles, 'Google', 'Cloud SDK', 'google-cloud-sdk', 'bin'));
  for (const bin of bins) {
    const root = w.resolve(bin, '..');
    const python = w.join(root, 'platform', 'bundledpython', 'python.exe');
    const script = w.join(root, 'lib', 'gcloud.py');
    if (exists(python) && exists(script)) return { file: python, args: [script], root };
  }
  return null;
}

// The profile's own sign-in folder (see the top of this file).
function signinDir(userDataDir, profileId) {
  if (typeof userDataDir !== 'string' || !userDataDir) return null;
  return path.join(userDataDir, 'gcloud-signin', cloudCliEnv.folderId(profileId));
}

// The environment a gcloud call runs in: the operator's own AWS and Google
// variables removed (cloud-cli-env.js), the profile's sign-in folder as
// CLOUDSDK_CONFIG, and no metadata-server lookups. Prompts are off for every
// call but the login itself, which must wait for the code on stdin: with
// prompts disabled gcloud may refuse to ask for it at all (unverified, see
// the backlog).
//
// On macOS and Linux gcloud is a script that has to find a Python, and an app
// started from the Dock or a launcher has a PATH without Homebrew's folders.
// So, given the located command, the folder gcloud was found in and Homebrew's
// two bin folders go at the front of PATH, and the operator's CLOUDSDK_PYTHON
// is kept when it is an absolute path: it names a program, not a credential or
// an account, unlike the CLOUDSDK_* variables isolate removes. Windows runs the
// SDK's bundled Python (locate), so nothing changes there.
const POSIX_PYTHON_BINS = Object.freeze(['/opt/homebrew/bin', '/usr/local/bin']);
function envFor(baseEnv, dir, { prompts = false, command = null, platform = process.platform } = {}) {
  const base = baseEnv || {};
  const env = cloudCliEnv.isolate({ ...base }, null, require('os').tmpdir());
  env.CLOUDSDK_CONFIG = dir;
  if (prompts) delete env.CLOUDSDK_CORE_DISABLE_PROMPTS;
  else env.CLOUDSDK_CORE_DISABLE_PROMPTS = '1';
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  if (platform !== 'win32') {
    const p = path.posix;
    if (typeof base.CLOUDSDK_PYTHON === 'string' && p.isAbsolute(base.CLOUDSDK_PYTHON)) env.CLOUDSDK_PYTHON = base.CLOUDSDK_PYTHON;
    const front = [];
    if (command && typeof command.file === 'string' && p.isAbsolute(command.file)) front.push(p.dirname(command.file));
    front.push(...POSIX_PYTHON_BINS);
    const rest = String(env.PATH || '').split(':').filter(Boolean);
    env.PATH = [...new Set([...front, ...rest])].join(':');
  }
  return env;
}

// macOS and Linux: whether file is a program that can be run, a regular file
// with the execute bit, for locate's exists. A folder named gcloud, or a copy
// without the execute bit, must not stop the search before a working one.
// fsMod is passed in so a test needs no real files.
function executableCheck(fsMod) {
  return (file) => {
    try {
      if (!fsMod.statSync(file).isFile()) return false;
      fsMod.accessSync(file, fsMod.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
}

// A failure the page words: settings, not-installed, busy, cancelled, timeout,
// link (gcloud printed no sign-in link), code (the page gave no usable code),
// gcloud (it exited with an error). Fixed text only: never gcloud's output,
// which can hold a token or a link carrying state.
const MESSAGES = {
  settings: 'This profile needs its Google Cloud project ID. Set it in Edit profile.',
  notInstalled: 'The Google Cloud CLI is not installed on this PC. Install it from cloud.google.com/sdk, then sign in again.',
  busy: 'A Google Cloud sign-in for this profile is already open.',
  cancelled: 'The Google Cloud sign-in was cancelled.',
  timeout: 'The Google Cloud sign-in took too long. Sign in again.',
  link: 'gcloud did not offer a Google sign-in link, so nothing was opened.',
  code: 'Google did not hand back a sign-in code that could be used.',
  gcloud: 'gcloud could not complete the request.',
  signedOut: 'This profile is not signed in to Google Cloud. Use Sign in to Google Cloud in the profile menu.',
};
function gcError(code, key) {
  const e = new Error(MESSAGES[key || code]);
  e.code = code;
  return e;
}

// The code from an address the sign-in window was sent to, or null. Only
// https on exactly AUTHCODE_HOST, and only when it carries the same state as
// the sign-in link gcloud printed. Without that comparison any page the window
// passes through (a client's own identity provider, after Google hands over to
// it) could send the window to the code page with a code of its choosing and
// sign the profile in to an account it controls. A link without a state is
// treated as one whose code cannot be checked, and nothing is read.
function codeFromRedirect(url, link) {
  let u;
  let l;
  try { u = new URL(String(url)); l = new URL(String(link)); } catch { return null; }
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== AUTHCODE_HOST) return null;
  const want = l.searchParams.get('state');
  if (!want || u.searchParams.get('state') !== want) return null;
  return u.searchParams.get('code') || null;
}

// The account gcloud reports as active, from `gcloud auth list --format=json`.
// Only an address-like string is kept, for the profile menu.
function activeAccount(stdout) {
  let list;
  try { list = JSON.parse(String(stdout || '[]')); } catch { return null; }
  const active = Array.isArray(list) ? list.find((a) => a && a.status === 'ACTIVE') : null;
  const account = active && String(active.account || '');
  return account && /^[^\s@<>"']{1,128}@[^\s@<>"']{1,255}$/.test(account) ? account : null;
}

class GcloudSignIn {
  // command(): locate()'s answer, or null. run(file, args, { env, timeout }) ->
  // Promise<{ code, stdout }>. spawn(file, args, { env }) -> a child process
  // with stdin, stdout, stderr, kill() and 'exit'. removeDir(dir). baseEnv: the
  // environment to start from.
  constructor({ command, run, spawn, removeDir, userDataDir, baseEnv = process.env, now = () => Date.now() }) {
    Object.assign(this, { command, run, spawn, removeDir, userDataDir, baseEnv, now });
    this.accounts = new Map(); // profileId -> active account, as last read
    this.tokens = new Map(); // profileId -> { token, at }
    this.inFlight = new Map(); // profileId -> cancel()
    this.signingOut = new Set(); // profileIds whose sign-out is running
    // Bumped by every sign-in and sign-out, so a status read that started
    // before one (the startup refresh) does not write over what it did.
    this.gen = new Map();
  }

  _bump(profileId) {
    this.gen.set(profileId, (this.gen.get(profileId) || 0) + 1);
  }

  _call(profile, args, timeout = CALL_TIMEOUT_MS) {
    const cmd = this.command();
    if (!cmd) return Promise.reject(gcError('not-installed', 'notInstalled'));
    const dir = signinDir(this.userDataDir, profile.id);
    return this.run(cmd.file, [...cmd.args, ...args], { env: envFor(this.baseEnv, dir, { command: cmd }), timeout });
  }

  // What the profile menu shows: 'signing-in', 'signing-out', 'signed-in'
  // (with the account), 'not-configured' (no project), 'not-installed', or
  // 'signed-out'. A held sign-in is 'signed-in' whatever else is true, so it
  // can always be signed out; what would stop a NEW sign-in rides along as
  // blocked ('not-configured' or 'not-installed').
  status(profile) {
    if (!profile) return { state: 'signed-out' };
    if (this.inFlight.has(profile.id)) return { state: 'signing-in' };
    if (this.signingOut.has(profile.id)) return { state: 'signing-out' };
    const blocked = !PROJECT.test(String(profile.gcpProject || '')) ? 'not-configured' : !this.command() ? 'not-installed' : null;
    const account = this.accounts.get(profile.id);
    if (account) return { state: 'signed-in', account, blocked };
    return { state: blocked || 'signed-out' };
  }

  // Reads which account the profile's folder holds, for status(). Quietly
  // signed out when gcloud cannot say.
  async refresh(profile, { gen = null } = {}) {
    const asked = gen === null ? this.gen.get(profile.id) || 0 : gen;
    let account = null;
    try {
      const r = await this._call(profile, ['auth', 'list', '--format=json']);
      account = r && r.code === 0 ? activeAccount(r.stdout) : null;
    } catch {
      account = null;
    }
    // A sign-in or sign-out since this read began owns the answer now.
    if ((this.gen.get(profile.id) || 0) === asked && !this.inFlight.has(profile.id) && !this.signingOut.has(profile.id)) {
      if (account) this.accounts.set(profile.id, account);
      else this.accounts.delete(profile.id);
    }
    return this.status(profile);
  }

  // Signs the profile in. openPage(link, onCode) opens Google's page in the
  // profile's partition, calls onCode(code) when the window reaches the code
  // page, and returns { closed: Promise, close() }; closing it cancels.
  // Resolves { ok: true, account } or throws a gcError.
  async signIn(profile, { openPage }) {
    if (!PROJECT.test(String(profile.gcpProject || ''))) throw gcError('settings');
    const cmd = this.command();
    if (!cmd) throw gcError('not-installed', 'notInstalled');
    if (this.inFlight.has(profile.id)) throw gcError('busy');
    this._bump(profile.id);
    const dir = signinDir(this.userDataDir, profile.id);
    const child = this.spawn(cmd.file, [...cmd.args, 'auth', 'login', '--no-launch-browser', '--brief'], { env: envFor(this.baseEnv, dir, { prompts: true, command: cmd }) });
    let page = null;
    let timer = null;
    try {
      const outcome = await new Promise((resolve) => {
        let settled = false;
        let opened = false;
        // Once the code is on gcloud's stdin, closing the window is not a
        // cancel: gcloud is exchanging it, and ending it then would throw away
        // a sign-in that was about to succeed.
        let handed = false;
        let seen = '';
        const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
        this.inFlight.set(profile.id, () => finish({ error: 'cancelled' }));
        timer = setTimeout(() => finish({ error: 'timeout' }), SIGNIN_TIMEOUT_MS);
        const onOutput = (chunk) => {
          if (opened) return;
          // Bounded: the link is printed first, and nothing after it matters.
          seen = (seen + String(chunk)).slice(-8192);
          const m = SIGNIN_LINK.exec(seen);
          if (!m) return;
          opened = true;
          page = openPage(m[0], (code) => {
            if (handed) return;
            if (typeof code !== 'string' || !CODE.test(code)) return finish({ error: 'code' });
            handed = true;
            try { child.stdin.write(code + '\n'); } catch { finish({ error: 'gcloud' }); }
          });
          if (page && page.closed && typeof page.closed.then === 'function') page.closed.then(() => { if (!handed) finish({ error: 'cancelled' }); });
        };
        // A write to a gcloud that has already exited fails later, as an
        // 'error' event on stdin, which with no listener is an uncaught
        // exception in main.
        if (child.stdin && typeof child.stdin.on === 'function') child.stdin.on('error', () => finish({ error: 'gcloud' }));
        if (child.stdout) child.stdout.on('data', onOutput);
        if (child.stderr) child.stderr.on('data', onOutput);
        child.on('error', () => finish({ error: 'gcloud' }));
        child.on('exit', (code) => finish(code === 0 ? { ok: true } : { error: opened ? 'gcloud' : 'link' }));
      });
      if (!outcome.ok) throw gcError(outcome.error);
      this.tokens.delete(profile.id);
      this.inFlight.delete(profile.id);
      this._bump(profile.id);
      await this.refresh(profile);
      const account = this.accounts.get(profile.id) || null;
      return { ok: true, account };
    } finally {
      clearTimeout(timer);
      this.inFlight.delete(profile.id);
      try { child.kill(); } catch { /* already exited */ }
      try { if (page && typeof page.close === 'function') page.close(); } catch { /* already closed */ }
    }
  }

  cancel(profileId) {
    const c = this.inFlight.get(profileId);
    if (c) c();
  }

  // A short-lived access token for the profile's account, for the read tools
  // to come. Reused for TOKEN_REUSE_MS. Never logged; throws 'signedOut' when
  // gcloud has none to give.
  async accessToken(profile) {
    const held = this.tokens.get(profile.id);
    if (held && this.now() - held.at < TOKEN_REUSE_MS) return held.token;
    let r;
    try { r = await this._call(profile, ['auth', 'print-access-token']); } catch (err) {
      if (err && err.code === 'not-installed') throw err;
      throw gcError('signedOut');
    }
    const token = r && r.code === 0 ? String(r.stdout || '').trim() : '';
    if (!/^[\w\-.~+/=]{20,4096}$/.test(token)) throw gcError('signedOut');
    this.tokens.set(profile.id, { token, at: this.now() });
    return token;
  }

  // Signs the profile out: an open sign-in is cancelled, gcloud is asked to
  // revoke the profile's credentials (best effort), and the folder goes, so
  // nothing of the sign-in stays on disk whatever Google answered.
  //
  // The account is dropped at once and status reads 'signing-out' until the
  // revoke and the removal are done, so the menu shows the press straight away
  // and a second press does nothing.
  async signOut(profile) {
    if (this.signingOut.has(profile.id)) return;
    this.cancel(profile.id);
    this._bump(profile.id);
    this.accounts.delete(profile.id);
    this.tokens.delete(profile.id);
    this.signingOut.add(profile.id);
    try {
      if (this.command()) {
        try { await this._call(profile, ['auth', 'revoke', '--all'], 30 * 1000); } catch { /* removed below either way */ }
      }
      const dir = signinDir(this.userDataDir, profile.id);
      if (dir && path.basename(dir) !== cloudCliEnv.NO_PROFILE) {
        try { this.removeDir(dir); } catch { /* the account is forgotten either way */ }
      }
    } finally {
      this.signingOut.delete(profile.id);
    }
  }
}

module.exports = { GcloudSignIn, codeFromRedirect, locate, executableCheck, signinDir, envFor, activeAccount, PROJECT, SIGNIN_LINK, AUTHCODE_HOST, CODE, MESSAGES };
