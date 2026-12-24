// PowerShell bridge for admin config that is not in Graph or the portal UI
// (Exchange Online transport rules, connectors, anti-spam, mailbox settings,
// and, on the same session, Teams and Security & Compliance later).
//
// One persistent pwsh session per profile, driven by a small JSON loop so
// command output is framed cleanly. Connect-ExchangeOnline authenticates with
// an access token minted from the profile's signed-in session (no device code),
// scoped to the Exchange Online audience and the correct cloud environment.
//
// Safety: every ps_run/ps_connect is gated in the assistant (approval required);
// this module never auto-runs anything. It detects pwsh on first use (no crash if
// missing), handles process/stdin errors, runs non-interactively so a cmdlet
// prompt cannot corrupt the framing, resets a wedged session on timeout, and
// escapes interpolated values to prevent command injection.
'use strict';
const { diag } = require('./diag-log');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const { findPwshPosix } = require('./platform');
// The body of a safe single-quoted literal (the caller writes the quotes).
// PowerShell ends '...' at the four typographic single quotes as well as the
// ASCII one, so the shared helper doubles all five (azure-cli.js says why); an
// ASCII-only copy here would be the same hole the Azure CLI console had.
const { psEscape } = require('./azure-cli');
const { tenantDomainsOf } = require('./signin');

// Text has to cross the pipe exactly. [Console]::In and [Console]::Out use the
// console's OEM code page (437 on an en-US machine) while Node writes and reads
// UTF-8, so an accented display name used to reach Exchange as box-drawing
// characters and come back as U+FFFD, with no error anywhere. The first two
// lines put the console on UTF-8 without a BOM, and on top of that each side
// escapes everything past ASCII (run() below, -EscapeHandling here), so the
// frames are plain ASCII and no code page can touch them at all.
//
// A secret, which today means an access token for a connect, never travels in
// the command text. Invoke-Expression compiles its string into a script block,
// and script block logging (Event 4104) records every such block in full, so a
// token written into the command landed in the event log, and often a SIEM, in
// cleartext. It comes instead on its own line after the request, read straight
// into $tok with a .NET call, so neither a script block nor the JSON line that
// ConvertFrom-Json binds (which module logging records) ever holds it. The
// command refers to $tok, and the finally clears it whether the command worked
// or threw, so no later command in the session can read it.
const DRIVER = [
  "$ErrorActionPreference='Continue'",
  '$ConfirmPreference="None"',
  '[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false)',
  '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)',
  'while($true){',
  '  $line=[Console]::In.ReadLine()',
  '  if($null -eq $line){break}',
  "  if($line -eq ''){continue}",
  '  try{ $req=$line|ConvertFrom-Json }catch{ continue }',
  '  $tok=$null',
  '  if($req.secret){ $tok=[Console]::In.ReadLine() }',
  "  $out=''",
  '  try{ $out=(Invoke-Expression $req.cmd *>&1 | Out-String) }catch{ $out="ERROR: $($_.Exception.Message)" }finally{ $tok=$null }',
  '  $resp=@{ id=$req.id; out=$out } | ConvertTo-Json -Compress -Depth 4 -EscapeHandling EscapeNonAscii',
  "  [Console]::Out.WriteLine('<<CCJSON>>'+$resp)",
  '  [Console]::Out.Flush()',
  '}',
].join('\n');

const EXO_ENV = { commercial: null, gcchigh: 'O365USGovGCCHigh' };
// Microsoft.Graph PowerShell -Environment names per cloud.
const MG_ENV = { commercial: null, gcchigh: 'USGov' };
// A session nobody has run a command on for half an hour is stopped. Each one
// is a resident pwsh holding ExchangeOnlineManagement or the Graph module
// (a few hundred MB), and before this they all lived until the app quit, so a
// multi-day session that touched ten tenants kept ten of them. The access
// token handed to Connect-ExchangeOnline / Connect-MgGraph expires in about an
// hour anyway, so an idle session is worth little, and ps_run already tells
// the agent to reconnect when its session is gone. Half an hour is set by that
// token, not by the view reaper: it stayed when the reaper's idle window for
// portal tabs (viewreaper.js IDLE_MS) dropped to 15 minutes in 3.7.16, since a
// reconnect costs the agent a turn where a tab reload costs only seconds.
const IDLE_MS = 30 * 60 * 1000;
const REAP_EVERY_MS = 5 * 60 * 1000;

// The last non-empty line PowerShell wrote to stderr, made safe to show: the
// token is handed over on stdin, and a pwsh that failed to parse a line can
// echo it, so anything shaped like a JWT or a long key is removed, and the
// line is bounded.
function lastErrorLine(tail) {
  const lines = String(tail || '').split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return '';
  return lines[lines.length - 1]
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[removed]')
    .replace(/[A-Za-z0-9+/_-]{40,}={0,2}/g, '[removed]')
    .replace(/[^\x20-\x7e]+/g, ' ')
    .slice(0, 300);
}
class PowerShellBridge {
  // envFor(profileId) gives the environment a profile's session starts with:
  // main hands in the one the agent's other tools get
  // (Assistant._profileProcessEnv), which drops the operator's own Azure, AWS
  // and Google Cloud credentials. ps_run runs what an agent wrote, so its
  // session inherited all of them while it was spawned with no env at all.
  // When envFor is given and has no answer, the session is refused rather
  // than started with the operator's environment.
  constructor({ auth, store, cloudName, envFor = null }) {
    this.auth = auth;
    this.store = store;
    this.cloudName = cloudName;
    this.envFor = typeof envFor === 'function' ? envFor : null;
    // Found on first use (see the exe getter), not here: main builds the bridge
    // before the window exists, and the PATH search took from a quarter of a
    // second to over one on every launch, for a binary that is only needed
    // when an agent first calls a ps_* tool.
    this._exe = undefined;
    this.sessions = new Map(); // profileId -> { proc, pending:Map, buf, nid, connected:Set, alive }
  }

  // The pwsh path, or null when it is not installed. Looked up once, on the
  // first read.
  get exe() {
    if (this._exe === undefined) this._exe = this._findPwsh();
    return this._exe;
  }

  // A path given outright is kept as if it had been found, so the search never
  // runs for it. Without a setter an assignment to exe throws, because the
  // property is an accessor.
  set exe(value) {
    this._exe = value;
  }

  _findPwsh() {
    try {
      const cmd = process.platform === 'win32' ? 'where' : 'which';
      // Bounded, because this runs synchronously on the main process: a PATH
      // entry on an unreachable network share can stall `where` for a long time.
      const out = execFileSync(cmd, ['pwsh'], { encoding: 'utf8', timeout: 5000, windowsHide: true }).split(/\r?\n/)[0].trim();
      if (out) return out;
    } catch { /* not on PATH; the folders below on macOS and Linux */ }
    // A Mac app started from the Dock has a PATH without Homebrew's folders, so
    // `which` misses a pwsh the terminal panel finds (src/platform.js).
    if (process.platform === 'win32') return null;
    return findPwshPosix((f) => fs.existsSync(f));
  }

  available() {
    return !!this.exe;
  }

  _drain(s, msg) {
    for (const p of s.pending.values()) {
      clearTimeout(p.timer);
      p.resolve(msg);
    }
    s.pending.clear();
  }

  _drop(profileId, s, msg) {
    s.alive = false;
    this._drain(s, msg);
    if (this.sessions.get(profileId) === s) this.sessions.delete(profileId);
    try { s.proc && s.proc.kill(); } catch {}
  }

  _session(profileId) {
    let s = this.sessions.get(profileId);
    if (s && s.alive) return s;
    s = { proc: null, pending: new Map(), buf: '', nid: 0, connected: new Set(), alive: true, lastUsed: Date.now() };
    let env;
    if (this.envFor) {
      try { env = this.envFor(profileId); } catch { env = null; }
      if (!env || typeof env !== 'object') {
        s.alive = false;
        s.why = 'ERROR: could not start PowerShell: this profile\'s environment could not be prepared.';
        this._drain(s, s.why);
        return s;
      }
    }
    let proc;
    try {
      proc = spawn(this.exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', DRIVER], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        ...(env ? { env } : {}),
      });
    } catch (e) {
      s.alive = false;
      s.why = 'ERROR: could not start PowerShell (' + e.message + ').';
      this._drain(s, s.why);
      return s;
    }
    s.proc = proc;
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      s.buf += chunk;
      let i;
      while ((i = s.buf.indexOf('\n')) >= 0) {
        const line = s.buf.slice(0, i);
        s.buf = s.buf.slice(i + 1);
        const m = line.indexOf('<<CCJSON>>');
        if (m < 0) continue;
        try {
          const resp = JSON.parse(line.slice(m + 10));
          const p = s.pending.get(resp.id);
          if (p) {
            s.pending.delete(resp.id);
            clearTimeout(p.timer);
            s.lastUsed = Date.now();
            p.resolve(resp.out || '');
          }
        } catch {
          /* ignore malformed */
        }
      }
    });
    proc.stdin.on('error', () => {}); // swallow EPIPE on a dying session
    // stderr carries nothing the bridge uses while a session is healthy (the
    // driver returns each command's errors inside its JSON reply). It must
    // still be read: an unread pipe fills its OS buffer, PowerShell then
    // blocks on its next write to it, and the session hangs until the
    // command's timeout. Only its last 2 KB is kept, for the one case where it
    // matters: pwsh dying (an execution policy, a module that will not load),
    // where "PowerShell session ended." alone told the operator nothing.
    s.errTail = '';
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => { s.errTail = (s.errTail + chunk).slice(-2048); });
    proc.on('error', (e) => this._drop(profileId, s, 'ERROR: PowerShell failed to start (' + (e.code || e.message) + ').'));
    proc.on('exit', (code, signal) => {
      // A session this bridge ended itself (idle, reset, stop) was dropped
      // first and said why; only an exit nobody asked for reaches here alive.
      if (!s.alive) return;
      const said = lastErrorLine(s.errTail);
      const how = signal ? 'signal ' + signal : 'exit code ' + code;
      if (said || code) diag('powershell session ended (' + how + ')' + (said ? ': ' + said : ''));
      this._drop(profileId, s, 'ERROR: PowerShell session ended (' + how + ')' + (said ? '. Its last error: ' + said : '.'));
    });
    this.sessions.set(profileId, s);
    // The idle sweep starts with the first session rather than in the
    // constructor, so a bridge that never runs anything holds no timer, and
    // unref'd so it never keeps the process alive on its own.
    if (!this._reaper) {
      this._reaper = setInterval(() => this.reapIdle(), REAP_EVERY_MS);
      if (this._reaper.unref) this._reaper.unref();
    }
    return s;
  }

  // Stop every session that is idle: no command waiting on it and none run on
  // it for idleMs. A session with a command still pending is never touched,
  // however long that command has been running; its own timeout owns it.
  // Returns the profile ids it stopped.
  reapIdle(now = Date.now(), idleMs = IDLE_MS) {
    const reaped = [];
    for (const [profileId, s] of [...this.sessions]) {
      if (s.pending.size) continue;
      if (now - (s.lastUsed || 0) <= idleMs) continue;
      this._drop(profileId, s, 'ERROR: PowerShell session closed after being idle; reconnect with ps_connect_exchange or ps_connect_graph.');
      reaped.push(profileId);
    }
    return reaped;
  }

  // `secret`, when given, is handed to the command as $tok and never appears in
  // its text (see DRIVER). It goes over as one line, so a line break in it
  // would be read as the next request; an access token never has one.
  run(profileId, cmd, { timeout = 90000, secret = null } = {}) {
    if (!this.exe) {
      return Promise.resolve('ERROR: PowerShell 7 (pwsh) is not installed on this machine. Install it from https://aka.ms/powershell, then retry.');
    }
    if (secret != null && /[\r\n]/.test(String(secret))) {
      return Promise.resolve('ERROR: the secret for this command has a line break in it, so it was not sent.');
    }
    const s = this._session(profileId);
    // A session that never started says why (s.why), rather than the generic
    // line, which left the agent nothing to tell the operator.
    if (!s.alive || !s.proc) return Promise.resolve(s.why || 'ERROR: PowerShell session is not available.');
    const id = 'c' + ++s.nid;
    // Use is measured at both ends of a command (here and when it answers),
    // so a long command does not leave the session looking idle the moment
    // it finishes.
    s.lastUsed = Date.now();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (s.pending.has(id)) {
          s.pending.delete(id);
          // A wedged command blocks the single-threaded driver; reset the
          // session so later commands get a fresh, responsive one.
          this._drop(profileId, s, 'ERROR: session reset after a stuck command.');
          resolve('ERROR: command timed out; the PowerShell session was reset.');
        }
      }, timeout);
      s.pending.set(id, { resolve, timer });
      try {
        if (s.proc.stdin && s.proc.stdin.writable) {
          // Every code unit past ASCII goes over as a JSON escape, which
          // ConvertFrom-Json decodes, so the command reaches PowerShell as it
          // was written whatever code page the console input is on.
          const req = JSON.stringify(secret == null ? { id, cmd } : { id, cmd, secret: true })
            .replace(/[^\x00-\x7f]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
          s.proc.stdin.write(req + '\n' + (secret == null ? '' : String(secret) + '\n'));
        } else {
          clearTimeout(timer);
          s.pending.delete(id);
          resolve('ERROR: PowerShell session not ready.');
        }
      } catch (e) {
        clearTimeout(timer);
        s.pending.delete(id);
        resolve('ERROR: could not send to PowerShell (' + e.message + ').');
      }
    });
  }

  // The organization Connect-ExchangeOnline is pointed at. Profile-save strips a
  // trailing .onmicrosoft.com or .onmicrosoft.us from the tenant (main.js, the
  // profile-save handler), so a bare label is the normal stored value in either
  // cloud, and it has to be put back together with its OWN cloud's domain: a
  // GCC High tenant named as label.onmicrosoft.com is not a domain of that
  // tenant, and the connect fails. tenantDomainsOf is the rule signin.js already
  // uses for this; free text or a pasted URL gives '' and the caller asks for
  // the tenant instead of attempting a connect that cannot work.
  _org(profile) {
    if (profile.username && profile.username.includes('@')) return profile.username.split('@')[1];
    return tenantDomainsOf(profile.tenant, profile.cloud)[0] || '';
  }

  async connectExchange(profileId) {
    if (!this.exe) return { ok: false, output: 'PowerShell 7 (pwsh) is not installed. Install it from https://aka.ms/powershell.' };
    const profile = this.store.data.profiles.find((p) => p.id === profileId);
    if (!profile) return { ok: false, output: 'Profile not found.' };

    const check = await this.run(
      profileId,
      "if(-not (Get-Module -ListAvailable -Name ExchangeOnlineManagement)){ try{ Install-Module ExchangeOnlineManagement -Scope CurrentUser -Force -AllowClobber -Repository PSGallery -ErrorAction Stop; 'installed' }catch{ 'install-failed: '+$_.Exception.Message } } else { 'present' }; Import-Module ExchangeOnlineManagement -ErrorAction SilentlyContinue",
      { timeout: 300000 }
    );
    if (/install-failed|^ERROR:/im.test(check)) {
      return { ok: false, output: 'Could not install the ExchangeOnlineManagement module.\n' + check };
    }

    let token;
    try {
      ({ token } = await this.auth.getToken(profile, { resource: 'exchange' }));
    } catch (e) {
      return { ok: false, output: 'Could not get an Exchange token from your session: ' + (e.message || e) };
    }
    const org = this._org(profile);
    if (!org) return { ok: false, output: 'Set the profile tenant or sign-in email so I know the organization to connect to.' };
    const envName = EXO_ENV[profile.cloud];
    const envArg = envName ? ` -ExchangeEnvironmentName ${envName}` : '';
    // The token arrives as $tok, never in the command text (see DRIVER). The
    // one place it can still be logged is here: Connect-ExchangeOnline takes it
    // as a plain string, so module logging (Event 4103), where it is switched on
    // for ExchangeOnlineManagement, records the bound value. There is no
    // SecureString form of this parameter to hand it instead.
    const cmd =
      `Connect-ExchangeOnline -AccessToken $tok -Organization '${psEscape(org)}'${envArg} ` +
      `-ShowBanner:$false -SkipLoadingFormatData -ErrorAction Stop *>&1 | Out-String; ` +
      `if($?){ 'CONNECTED: '+(Get-ConnectionInformation | Select-Object -First 1 -ExpandProperty UserPrincipalName) }`;
    const out = await this.run(profileId, cmd, { timeout: 120000, secret: token });
    // Connected means the marker line printed and the command did not fail. A
    // failed connect throws, and the driver answers "ERROR: <message>"; that
    // message used to count as a success whenever it held the word "already",
    // as the MSAL clash between this module and Microsoft.Graph does ("Assembly
    // with same name is already loaded"). The session was then marked connected
    // and the audit recorded a connect that never happened. Every real connect
    // prints the marker, so nothing else is needed, and anchoring it to the
    // start of a line keeps a message that merely mentions it from passing.
    const ok = !/^ERROR:/.test(out) && /^CONNECTED:/m.test(out);
    if (ok) {
      const s = this.sessions.get(profileId);
      if (s) s.connected.add('exchange');
    }
    return { ok, output: out };
  }

  // Connect Microsoft Graph PowerShell using a token minted from the profile's
  // signed-in session - no browser, no device code (neither can complete in
  // this embedded, non-interactive shell). Gives ps_run Invoke-MgGraphRequest
  // and the Mg cmdlets with the same delegated permissions graph_write uses.
  async connectGraph(profileId) {
    if (!this.exe) return { ok: false, output: 'PowerShell 7 (pwsh) is not installed. Install it from https://aka.ms/powershell.' };
    const profile = this.store.data.profiles.find((p) => p.id === profileId);
    if (!profile) return { ok: false, output: 'Profile not found.' };

    const check = await this.run(
      profileId,
      "if(-not (Get-Module -ListAvailable -Name Microsoft.Graph.Authentication)){ try{ Install-Module Microsoft.Graph.Authentication -Scope CurrentUser -Force -AllowClobber -Repository PSGallery -ErrorAction Stop; 'installed' }catch{ 'install-failed: '+$_.Exception.Message } } else { 'present' }; Import-Module Microsoft.Graph.Authentication -ErrorAction SilentlyContinue",
      { timeout: 300000 }
    );
    if (/install-failed|^ERROR:/im.test(check)) {
      return { ok: false, output: 'Could not install the Microsoft.Graph.Authentication module.\n' + check };
    }

    let token;
    try {
      ({ token } = await this.auth.getToken(profile, { resource: 'graph' }));
    } catch (e) {
      return { ok: false, output: 'Could not get a Graph token from your session: ' + (e.message || e) };
    }
    const envName = MG_ENV[profile.cloud];
    const envArg = envName ? ` -Environment ${envName}` : '';
    // The token arrives as $tok (see DRIVER), and the SecureString is built by a
    // .NET call rather than ConvertTo-SecureString, because module logging
    // records a cmdlet's parameter values and would log the token there. For
    // Connect-MgGraph it can then record only the type name SecureString.
    const cmd =
      `Connect-MgGraph -AccessToken ([System.Net.NetworkCredential]::new('',$tok).SecurePassword)${envArg} -NoWelcome -ErrorAction Stop *>&1 | Out-String; ` +
      `if($?){ $c = Get-MgContext; 'CONNECTED: '+$c.Account+' scopes='+(($c.Scopes | Select-Object -First 6) -join ',') }`;
    const out = await this.run(profileId, cmd, { timeout: 120000, secret: token });
    // The same rule as connectExchange: the marker line, and no failure.
    const ok = !/^ERROR:/.test(out) && /^CONNECTED:/m.test(out);
    if (ok) {
      const s = this.sessions.get(profileId);
      if (s) s.connected.add('graph');
    }
    return { ok, output: out };
  }

  // End one profile's PowerShell session, whatever it is connected to.
  //
  // A session outlives the token it was built from: connectExchange and
  // connectGraph pass an access token into Connect-ExchangeOnline /
  // Connect-MgGraph, and the module then holds its own credential for about an
  // hour. So after the operator signed the connection out, or switched it to
  // another account, ps_run kept executing as the OLD account - isConnected was
  // the only gate on it - and the audit recorded that work against the profile
  // the operator believed had moved. Nothing short of ending the session fixes
  // that, because the connected modules cannot be asked to re-check.
  //
  // Returns what it was connected to, so the operator can be told. Safe to call
  // for a profile with no session.
  drop(profileId, reason) {
    const s = this.sessions.get(profileId);
    if (!s) return [];
    const connected = [...s.connected].sort();
    this._drop(profileId, s, 'ERROR: ' + (reason || 'This PowerShell session was ended.'));
    return connected;
  }

  isConnected(profileId, service) {
    const s = this.sessions.get(profileId);
    return !!(s && s.connected.has(service));
  }

  // Ends every session. Pending commands are answered now, rather than when
  // each process's exit event arrives (which may be never, if the app quits
  // first), so no caller is left waiting on a session that is gone.
  stopAll() {
    if (this._reaper) { clearInterval(this._reaper); this._reaper = null; }
    for (const s of this.sessions.values()) {
      s.alive = false;
      this._drain(s, 'ERROR: PowerShell session ended.');
      try { s.proc && s.proc.kill(); } catch {}
    }
    this.sessions.clear();
  }
}

module.exports = { PowerShellBridge, IDLE_MS, lastErrorLine };
