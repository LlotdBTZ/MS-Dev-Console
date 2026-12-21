// Session token broker. Silently mints access tokens (Microsoft Graph OR Azure
// Resource Manager) from a profile's already-signed-in AAD web session, with no
// app registration and no secret, via auth-code + PKCE + prompt=none in a hidden
// window. Caches per profile per resource and refreshes silently.
'use strict';
const { BrowserWindow } = require('electron');
const { secretBox, isUnavailable } = require('./secret-box');
const { diag } = require('./diag-log');
const { writeFileAtomicSync } = require('./atomic-write');
const { setAside, readText } = require('./durable-json');
const http = require('http');
const crypto = require('crypto');
const { promptsOffText } = require('./signin');

// Azure CLI first-party public client: broad delegated Graph AND Azure Service
// Management (ARM) scopes, pre-consented in most tenants, in commercial and gov.
const CLIENT_ID = '04b07795-8ddb-461a-bbee-02f9e1bf7b46';
// Microsoft Graph Command Line Tools first-party public client: the one
// Connect-MgGraph uses. Unlike the Azure CLI client, whose Graph permission set
// is fixed by Microsoft and cannot be extended, this client is designed for an
// admin to consent to arbitrary delegated Graph scopes. Used for the 'mail'
// resource (mailbox connections) and for 'graphx', the elevated Graph resource
// that carries scopes the Azure CLI client simply does not have, such as
// Policy.ReadWrite.AuthenticationMethod.
const MAIL_CLIENT_ID = '14d82eec-204b-4c2f-b7e8-296a70dab67e';
// Microsoft Exchange REST API Based PowerShell: the first-party public client
// the ExchangeOnlineManagement module itself signs in as. Exchange Online is a
// first-party RESOURCE, so which client may hold a token for it is decided by
// Microsoft's preauthorization, not by anything a tenant admin can consent.
// That is what AADSTS65002 reports, and no amount of elevation moves it - the
// only fix is to ask as a client Microsoft already preauthorized, which for
// outlook.office365.com and outlook.office365.us is this one.
const EXO_CLIENT_ID = 'fb78d390-0c51-40cd-8e17-fdbfab77341b';
// FLIGHTDECK'S OWN app registration, and the first client here that is not
// Microsoft's. Everything above is a first-party public client whose
// preauthorization Microsoft decides; this one is ours, in the operator's own
// tenant, and it exists because no first-party client can EVER be
// preauthorized for an API we wrote - that is what AADSTS65002 says (see the
// Exchange note near the top of this file), and no consent moves it.
//
// It is a public client with NO SECRET: the same auth-code + PKCE + loopback
// flow every other resource here uses, so nothing durable is held but the
// refresh token that is already encrypted beside the others. Assignment is
// required on it, and it is assigned to one person, so a token cannot be
// issued for anyone else in the tenant even if they ran this app.
//
// It is used ONLY for 'app:' resources. It carries no Graph and no ARM
// permission, so it can never stand in for the Azure CLI client above.
const FLIGHTDECK_CLIENT_ID = '52f71614-417e-407b-95c1-4b46c6f78de4';
// One of the operator's own applications, as a broker resource. The suffix is
// the entry's KEY from local-portals.json - its cloud and its id, as in
// 'app:commercial:entropex-accounting' - and never a URL: the host and the
// scope come from the registered entry and from nowhere else, so a caller
// cannot name a host by naming a resource.
//
// Keyed on the cloud as well as the id because the file is keyed by cloud: two
// clouds can each hold an entry called entropex-accounting, and a cache keyed
// on the kind alone would let whichever registered last own the host the
// other's token is sent to.
const APP_PREFIX = 'app:';
const appResource = (key) => APP_PREFIX + key;
const isAppResource = (resource) => typeof resource === 'string' && resource.startsWith(APP_PREFIX);
const GRAPH_ELEVATED = 'graphx';
// Calendar WRITES for the Dashboard's appointment editor, as a resource of their
// own rather than a flag on 'calendar'. See the calendarEdit branch in scope().
const CALENDAR_EDIT = 'calendarEdit';
// Always asked for alongside the elevated scopes so the token still works for
// ordinary directory reads and the sign-in stays refreshable.
const ELEVATED_BASE = ['User.Read'];

// Sign-in authority, Graph, ARM and Exchange per cloud: the shared table in
// src/clouds.js. An unknown cloud signs in to commercial (cloudConfig below),
// but an AWS or Google Cloud one is refused: see cloudConfig.
const { CLOUD_ENDPOINTS, endpointsFor, isOtherProviderCloud } = require('./clouds');

// What a Microsoft sign-in on an AWS or Google Cloud profile is told. Fixed
// text, so nothing from the profile ends up in an error a caller may show.
const OTHER_PROVIDER_MESSAGE = 'This profile is in an AWS or Google Cloud cloud, which has no Microsoft sign-in. Microsoft Graph, Azure, Exchange and PowerShell are not available on it.';

// The profile id a token key belongs to. Keys are `${profileId}:${resource}:${clientId}`
// (see _key); neither the resource name nor the client id holds a colon, so the
// id is everything before the last two.
function profileOfKey(key) {
  const parts = String(key || '').split(':');
  return parts.length >= 3 ? parts.slice(0, -2).join(':') : '';
}

function b64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function partitionFor(profileId) {
  return `persist:profile-${profileId}`;
}

// THE PIECES OF ONE AUTH-CODE + PKCE ATTEMPT, shared by the real sign-in
// (_authorize) and the read-only session probe (sessionAccount). They used to
// be written out twice, line for line; what differs between the two (scope,
// prompt, hint, timeouts, and how a closed window is reported) stays with each.

// A fresh PKCE verifier, its S256 challenge, and the state value one attempt
// checks its redirect against.
function pkceAttempt() {
  const verifier = b64url(crypto.randomBytes(32));
  return {
    verifier,
    challenge: b64url(crypto.createHash('sha256').update(verifier).digest()),
    state: b64url(crypto.randomBytes(16)),
  };
}

// A loopback listener for the authorization redirect, on a free localhost
// port. arm(cb) sets who hears the next redirect; it is re-armed per attempt so
// a silent attempt and the interactive one after it each capture their OWN
// redirect (a single shared promise would settle once and make the visible
// window flash and die). close() must be called on every way out.
async function redirectCatcher() {
  const server = http.createServer();
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const redirectUri = `http://localhost:${server.address().port}/`;
  let onRedirect = null;
  server.on('request', (req, resp) => {
    const u = new URL(req.url, redirectUri);
    resp.end('Microsoft Dev Console connected. You can close this window.');
    if (onRedirect) {
      const cb = onRedirect;
      onRedirect = null;
      cb(Object.fromEntries(u.searchParams.entries()));
    }
  });
  return {
    redirectUri,
    arm(cb) { onRedirect = cb; },
    disarm() { onRedirect = null; },
    close() { server.close(); },
  };
}

// The authorize URL for one attempt.
function authorizeUrl(authority, params) {
  return `${authority}/organizations/oauth2/v2.0/authorize?` + new URLSearchParams(params).toString();
}

// One authorization window in the profile's partition (so it signs in as that
// profile's session), shown or hidden. Settles exactly once: with
// { params } on the redirect, or { failed: 'timeout' } / { failed: 'closed' }.
// Closing the window counts: a visible attempt the operator gave up on used to
// wait out its whole timer.
function authWindow({ profileId, url, visible, timeoutMs, catcher }) {
  return new Promise((resolve) => {
    const win = new BrowserWindow({
      show: visible,
      width: 520,
      height: 640,
      title: 'Connect to Microsoft',
      autoHideMenuBar: true,
      // sandbox stated rather than left to Electron's default, like every other
      // window and view the app creates (tests/unit/invariants.test.js).
      webPreferences: { partition: partitionFor(profileId), nodeIntegration: false, contextIsolation: true, sandbox: true },
    });
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      catcher.disarm();
      clearTimeout(timer);
      try { win.destroy(); } catch { /* already gone */ }
      resolve(value);
    };
    catcher.arm((params) => finish({ params }));
    timer = setTimeout(() => finish({ failed: 'timeout' }), timeoutMs);
    // Also fires after finish() destroys the window, which is harmless: the
    // attempt has already settled by then.
    win.on('closed', () => finish({ failed: 'closed' }));
    win.loadURL(url).catch(() => {});
  });
}

// What a token fetch throws when its connection was cleared while it ran. The
// operator switched that connection off, so the token must not be kept, and a
// caller must not be handed one either.
function clearedError() {
  const e = new Error('This connection was switched off or removed while it was signing in, so nothing was kept.');
  e.code = 'cleared';
  return e;
}

// A sign-in failure with a code callers can word by: Microsoft's own error
// codes, or 'timeout' and 'window_closed' for an attempt that never finished.
function signInError(code, message) {
  const e = new Error(message || code);
  e.code = code;
  return e;
}

// The failures of a silent authorization that a sign-in window can answer.
// _authorize goes on to the window for exactly these when its caller allows
// one. When it does not, the error it throws is put in WINDOW_DECLINED, and
// getToken words exactly those as 'prompts-off' on a profile with sign-in
// prompts off. One list, so the two cannot drift apart.
const SOFT_ERRORS = new Set(['interaction_required', 'login_required', 'consent_required', 'timeout', 'invalid_grant']);

// Errors thrown because a silent attempt failed in a way a window would have
// answered and no window was allowed. Marked where that is known, because the
// code alone cannot say it: the token exchange after a silent sign-in that
// worked fails with 'timeout' or 'invalid_grant' too, and no window answers
// those. A WeakSet rather than a field, so nothing extra rides along when a
// caller copies an error's fields (GraphClient does).
const WINDOW_DECLINED = new WeakSet();

// What a request on a profile with sign-in prompts off throws when nothing
// could be minted without a window. The silent attempt's own failure is kept as
// the cause, non-enumerable as Error's own is, so a caller copying the error's
// fields (GraphClient does) carries the code and the words and not the cause.
// An attempt that never got an answer ('timeout' from the hidden window's
// bound, 'window_closed' if it went away) is not said to have needed a sign-in.
function promptsOffError(cause) {
  const unfinished = !!cause && (cause.code === 'timeout' || cause.code === 'window_closed');
  const e = new Error(promptsOffText({ unfinished }), { cause });
  e.code = 'prompts-off';
  return e;
}

// Token endpoint errors whose documented remedy is a new /authorize request
// rather than a retry of the same refresh: a refresh refused with one of these
// goes on to an authorization, silent first, exactly as a dead one does.
// (https://learn.microsoft.com/entra/identity-platform/v2-oauth2-auth-code-flow#error-codes-for-token-endpoint-errors)
const INTERACTION_ERRORS = new Set(['interaction_required', 'consent_required']);

// How long a POST to the Microsoft token endpoint may go unanswered. getToken
// is single-flight, so one stalled request holds every caller of that
// connection; with no bound that was until the platform gave up, about five
// minutes later. A healthy token endpoint answers in well under a second.
const POST_TIMEOUT_MS = 30_000;

// The login_hint for a profile's silent attempt, or null. Only mailbox profiles
// carry one: the stored UPN, or the stored address before a UPN is recorded
// (see mailbox-auth.js). A tenant profile's sign-in is left to its session.
function loginHintOf(profile) {
  const hint = profile && typeof profile.loginHint === 'string' ? profile.loginHint.trim() : '';
  return hint || null;
}

// The claims of a JWT (its middle, base64url-encoded part), or null when there
// is no such part or it does not decode to JSON. Read only, never verified:
// every caller below reads a token this app just received from Microsoft over
// TLS, and none of them grants anything on the strength of what it reads.
function jwtClaims(token) {
  const payload = String(token || '').split('.')[1];
  if (!payload) return null;
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

// The delegated scopes actually present in an issued access token (the `scp`
// claim). Never used to GRANT anything: the token is the tenant's, and Graph
// itself remains the authority on what it permits. It is read to report what a
// consent actually granted, and to refuse early - turning Calendar edits on
// fails at the switch when the issued token lacks Calendars.ReadWrite, rather
// than on the operator's first Save as a 403.
function scopesFromToken(jwt) {
  try {
    const json = jwtClaims(jwt);
    if (!json) return [];
    return String(json.scp || '').split(/\s+/).filter(Boolean);
  } catch {
    return [];
  }
}

// The scope the session PROBE asks for, and the reason it is this short.
//
// No `offline_access`, deliberately: without it Entra issues no refresh token,
// so a probe cannot leave a durable credential behind even by accident. `openid
// profile` is what makes an id_token come back, and those two are granted to
// every delegated sign-in already, so nothing new is ever consented for this.
// The access token that comes back with it is never read, never stored and
// never used.
const PROBE_SCOPE = 'openid profile';

// The sign-in name and tenant an id_token is about, or null.
//
// Same reading as tenantFromIdToken, and the same reasoning: the id_token is
// the one token in the exchange this client is the audience of - our own
// receipt about the user who just signed in - so reading it is not inspecting a
// token minted for Graph or ARM. `preferred_username` is the name Microsoft
// shows the user as signed in; `upn` and `email` are the fallbacks when a
// tenant issues those instead.
//
// This is a SIGNAL, never a record. Nothing written anywhere comes from here:
// what a connection is recorded as still comes from the /me read that follows a
// completed sign-in, through the path that already existed.
function accountFromIdToken(idToken) {
  try {
    const json = jwtClaims(idToken);
    if (!json) return null;
    const pick = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    const upn = pick(json.preferred_username) || pick(json.upn) || pick(json.email);
    const tenantId = tenantFromIdToken(idToken);
    return upn || tenantId ? { upn, tenantId } : null;
  } catch {
    return null;
  }
}

// The tenant a sign-in actually happened in: the `tid` claim of the ID TOKEN in
// the token response.
//
// The id_token is the one token in the exchange this app is the audience of - it
// is issued TO this client, about the user who just signed in - so reading it is
// reading our own receipt, not inspecting a token meant for Graph or ARM. Every
// scope string this broker builds asks for `openid profile`, so one is always
// issued. No Graph call is made, and nothing is granted by what is read: the tid
// is used to say which tenant a connection is in, and for nothing else.
//
// null for an absent or unreadable id_token, and for a tid that is not a tenant
// GUID, rather than a guess. The token itself is never logged and never leaves
// this function.
function tenantFromIdToken(idToken) {
  try {
    const json = jwtClaims(idToken);
    if (!json) return null;
    const tid = typeof json.tid === 'string' ? json.tid.trim().toLowerCase() : '';
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(tid) ? tid : null;
  } catch {
    return null;
  }
}

class GraphAuth {
  // verifyAccount(profile, accessToken, { graphEndpoint, get }) checks the
  // account behind every authorization of a profile that carries `expect`,
  // before anything is stored, and throws to refuse it; onAccountConfirmed
  // (profile, me) hears about each account it confirmed. Both are injected so
  // this broker stays generic: main passes mailbox-auth.js's.
  // box is the encryptor for the token file (src/secret-box.js); the app's own
  // one by default.
  constructor({ persistPath, verifyAccount, onAccountConfirmed, onTenantSeen, promptsOff, box } = {}) {
    this.box = box || secretBox();
    this.verifyAccount = typeof verifyAccount === 'function' ? verifyAccount : null;
    this.onAccountConfirmed = typeof onAccountConfirmed === 'function' ? onAccountConfirmed : null;
    // promptsOff(profileId) says whether the operator turned sign-in prompts
    // off for that profile; main passes signin.promptsOffFor over the live
    // profile list. Injected like the others so this broker stays generic, and
    // asked on every request rather than copied, so ticking the box applies to
    // the next token a run asks for. See getToken.
    this.promptsOff = typeof promptsOff === 'function' ? promptsOff : null;
    // onTenantSeen(profile, tenantId) hears which tenant each completed
    // authorization actually landed in, after the account check has passed and
    // the token is kept. Unlike onAccountConfirmed it fires for EVERY profile,
    // because a tenant profile carries no account to expect and would otherwise
    // never record the one fact that says which tenant it is in.
    this.onTenantSeen = typeof onTenantSeen === 'function' ? onTenantSeen : null;
    // The operator's own applications, by resource name -> { origin, scopeUri }.
    // EMPTY unless setApps is called, which main does from the validated
    // local-portals entries and nothing else does. That is the whole gate on
    // this feature: with no registration, endpoint() throws for every 'app:'
    // resource, so no token can be minted and no request can be addressed.
    this.apps = new Map();
    this.cache = new Map(); // `${profileId}:${resource}` -> { accessToken, expiresAt, refreshToken, endpoint }
    this.inflight = new Map(); // `${profileId}:${resource}` -> { promise, gen } (single-flight guard)
    // key -> how many times clear() or clearResource() has retired it. A token
    // fetch notes the generation it started under and keeps nothing if that has
    // moved on by the time it resolves. Without this, switching a connection off
    // while a request was minting its token brought the token straight back:
    // the fetch finished after the clear and cached and persisted what it got.
    this.generations = new Map();
    // profile id -> { id, mail, upn }: the Microsoft account this profile was
    // last seen signed in as. In memory only, never on disk, and never any part
    // of a token: it is there so a surface can say WHICH account a connection
    // holds without asking Graph again, and so a role refusal can name it.
    // signOut() and clear() drop it, because after those the profile is signed
    // in as nobody and claiming otherwise would be the same lie that made the
    // switch necessary.
    this.identities = new Map();
    // Profiles the operator has signed out, until they sign in again themselves.
    //
    // Dropping the tokens was not enough, and that was the whole feature failing.
    // Each connection authorizes inside its own browser session partition, which
    // sign out deliberately does NOT clear (portal tabs live there too), so the
    // Entra cookie that minted the old token was still sitting in it: the next
    // silent acquisition - the calendar poll a minute later, or the unattended
    // fleet sweep - ran prompt=none against that session and signed the
    // connection straight back in as the account being left, with no window and
    // nothing on screen. The operator was told "nothing can read or change it
    // until you sign in again" while it was already reading again.
    //
    // While a profile is in here, _authorize refuses a silent acquisition
    // outright and forces every interactive one through the account chooser, so
    // the ONLY way back is the operator answering a chooser. A successful
    // authorization takes it out again. Nothing else does: this is state the
    // operator asked for.
    //
    // Kept on disk beside the token file, not in memory only. The partition
    // that stays signed in survives a restart, so a latch that did not was gone
    // after every relaunch or overnight update, and the first silent read signed
    // the connection straight back in exactly as described above.
    this.persistPath = persistPath || null;
    this.signedOut = this._loadSignedOut();
    // How long a token endpoint POST may go unanswered (see _post). A field so
    // a test can shorten it.
    this.postTimeoutMs = POST_TIMEOUT_MS;
    // profile id -> the elevation running or queued for it (see forceElevate).
    this.elevations = new Map();
    // Refresh tokens persisted (encrypted) so a connection survives restarts and
    // refreshes silently, instead of forcing an interactive sign-in each session.
    //
    // persisted holds them as the file does, ENCRYPTED (key -> base64), and is
    // loaded synchronously. safeStorage now decrypts asynchronously
    // (src/secret-box.js), and holding ciphertext keeps everything that only
    // asks which keys exist - the sign-out latch, clear, followSession -
    // synchronous and exactly as it was. A token is decrypted when a refresh
    // needs it (_persistedToken) and kept in plain, which every removal clears
    // with it (_dropPersisted). A new token is encrypted before it reaches
    // persisted (_sealPersisted); the file is only ever written from persisted.
    //
    // So an entry in persisted is a token that MAY read, not one known to. One
    // that will not decrypt (saved under another Windows user, or before an
    // app rename) still counts as held - in resourcesOf, followSession's
    // replaced list, the sign-out latch and the removal sweeps - until a
    // refresh for that key tries it and drops it. Erring that way is
    // deliberate: decrypting every token at load would put them all in memory
    // at startup, and the cost of the error is a sign-out message that names a
    // resource whose token was already unusable.
    this.persisted = this._loadPersisted(); // key -> encrypted refresh token
    this.plain = new Map(); // key -> refresh token, for keys decrypted or sealed this session
    this.sealing = new Set(); // seals not yet written (see _sealPersisted)
    this._latchPersistedProfiles();
  }

  // The sign-out latch file: a JSON array of profile ids next to the token
  // file. Not inside it, because every entry there is read back as an encrypted
  // token, and not encrypted, because a profile id is no secret. It is written
  // even when safeStorage is unavailable: no token reaches the file then (it is
  // held in memory only, see _sealPersisted), but the partition the latch
  // guards against is still signed in.
  _signedOutPath() {
    return this.persistPath ? this.persistPath + '.signedout.json' : null;
  }

  // A missing file means nobody is signed out. Any OTHER failure fails closed:
  // the latch is the only thing between a signed-in partition and a silent
  // sign-in as the account the operator left, so a file that cannot be read is
  // not taken to mean "nobody". this.signedOutUnreadable tells the constructor
  // to latch every profile that holds a persisted token (see
  // _latchPersistedProfiles), and the unreadable file is moved aside so the
  // next save does not overwrite the only copy a person could repair.
  _loadSignedOut() {
    const out = new Set();
    this.signedOutUnreadable = false;
    const file = this._signedOutPath();
    if (!file) return out;
    let raw;
    try {
      raw = JSON.parse(readText(file));
      if (!Array.isArray(raw)) throw new Error('not a list');
    } catch (err) {
      if (err && err.code === 'ENOENT') return out;
      this.signedOutUnreadable = true;
      diag('sign-out list unreadable, every connection with a saved sign-in is treated as signed out:', err && (err.code || err.message));
      setAside(file);
      return out;
    }
    for (const id of raw) if (typeof id === 'string' && id) out.add(id);
    return out;
  }

  // Run once the persisted tokens are loaded. Every profile id that holds a
  // token joins the latch, so the next acquisition goes through the account
  // chooser rather than signing in silently. The operator may be asked to pick
  // an account once more than strictly needed; that is the safe direction.
  _latchPersistedProfiles() {
    if (!this.signedOutUnreadable) return;
    for (const key of Object.keys(this.persisted)) {
      const id = profileOfKey(key);
      if (id) this.signedOut.add(id);
    }
    this._saveSignedOut();
  }

  // Returns whether the latch reached the disk. A latch held only in memory is
  // gone after the next restart, so a caller that tells the operator they are
  // signed out must be able to say when that did not stick.
  _saveSignedOut() {
    try {
      const file = this._signedOutPath();
      if (!file) return true;
      writeFileAtomicSync(file, JSON.stringify([...this.signedOut].sort()), { mode: 0o600 });
      return true;
    } catch (err) {
      diag('sign-out persist failed:', err.message);
      return false;
    }
  }

  // A missing token file is normal. An unreadable or unparseable one is moved
  // aside before anything else happens, because the next _savePersisted writes
  // a fresh file over this path and every refresh token in it would be lost
  // with no trace. Entries are kept encrypted; one that does not decrypt (a
  // DPAPI key change after a rename or profile move) is logged and dropped when
  // a refresh first needs it (_persistedToken).
  _loadPersisted() {
    const out = {};
    if (!this.persistPath) return out;
    let raw;
    try {
      raw = JSON.parse(readText(this.persistPath));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an object');
    } catch (err) {
      if (err && err.code === 'ENOENT') return out;
      diag('token file unreadable, set aside; connections will need a sign-in:', err && (err.code || err.message));
      setAside(this.persistPath);
      return out;
    }
    for (const [k, enc] of Object.entries(raw)) {
      if (typeof enc === 'string' && enc) out[k] = enc;
    }
    return out;
  }

  // Writes persisted as it stands. Everything in it is already encrypted, so
  // this stays synchronous and a removal reaches the disk at once.
  _savePersisted() {
    try {
      if (!this.persistPath) return;
      // The shared atomic write: flushed before the rename and retried if
      // antivirus briefly holds the file, so a power loss or a locked rename
      // cannot leave the encrypted token file truncated.
      writeFileAtomicSync(this.persistPath, JSON.stringify(this.persisted), { mode: 0o600 });
    } catch (err) {
      diag('token persist failed:', err.message);
    }
  }

  // The saved refresh token for key, decrypted, or null. One that does not
  // decrypt is dropped from the file, as the old load-time decrypt skipped it,
  // but only if it is still the entry that was read: a sign-in that replaced it
  // meanwhile is kept. When Electron says the key was rotated, the same token
  // is sealed again under the new key.
  //
  // A PC that cannot decrypt at all right now is not that. The token may be
  // perfectly good, so it stays in the file, and the refresh fails as a
  // transient error: dropping it, or answering null so _authorize opened a
  // sign-in window, lost every saved sign-in the first time encryption was not
  // ready (see the refresh path's rule that a transient failure must not
  // discard a good credential).
  async _persistedToken(key) {
    if (this.plain.has(key)) return this.plain.get(key);
    const enc = this.persisted[key];
    if (!enc) return null;
    try {
      const { value, reEncrypt } = await this.box.decrypt(enc);
      if (this.persisted[key] !== enc) return this.plain.get(key) || null;
      this.plain.set(key, value);
      if (reEncrypt) this._sealPersisted(key, value, this._generation(key));
      return value;
    } catch (err) {
      if (isUnavailable(err)) {
        diag('token file: credential encryption unavailable, saved sign-in kept for later');
        throw signInError('storage-unavailable', 'Windows credential encryption is not available right now, so the saved sign-in could not be read. Try again in a moment.');
      }
      diag('token file: a saved sign-in could not be decrypted and was dropped:', (err && err.message) || err);
      if (this.persisted[key] === enc) {
        delete this.persisted[key];
        this._savePersisted();
      }
      return null;
    }
  }

  // Encrypts token and writes it to the file, unless by the time it is
  // encrypted the key was cleared (its generation moved) or a newer token took
  // its place. A PC that cannot encrypt keeps the token in memory only, as
  // before: the connection works until the app closes, then signs in again.
  //
  // Each seal is held in sealing until it ends, so flushPersisted can let a
  // quit wait for it: a rotated refresh token that is only in memory when the
  // app closes leaves the superseded one in the file.
  _sealPersisted(key, token, gen) {
    const p = this._seal(key, token, gen);
    this.sealing.add(p);
    p.finally(() => this.sealing.delete(p));
    return p;
  }

  // Resolves once every seal started so far has ended, written or not. Never
  // rejects. main.js holds the quit for it, for a short time at most.
  flushPersisted() {
    return Promise.all([...this.sealing]).then(() => {});
  }

  // Whether a seal is still running, so a quit needs to wait.
  hasPendingSeals() {
    return this.sealing.size > 0;
  }

  async _seal(key, token, gen) {
    try {
      const enc = await this.box.encrypt(token);
      if (this._generation(key) !== gen || this.plain.get(key) !== token) return;
      this.persisted[key] = enc;
      this._savePersisted();
    } catch (err) {
      diag('token persist failed:', (err && err.message) || err);
    }
  }

  // Removes key's saved token, encrypted and plain. Returns whether there was
  // one on disk, so the caller knows to write the file.
  _dropPersisted(key) {
    this.plain.delete(key);
    if (!Object.prototype.hasOwnProperty.call(this.persisted, key)) return false;
    delete this.persisted[key];
    return true;
  }

  // The Microsoft endpoints of a cloud. An id this build does not know signs in
  // to Commercial, as it always has, but an AWS or Google Cloud cloud THROWS:
  // falling back would open a Commercial Microsoft sign-in in an AWS profile's
  // session and mint a token for whatever Microsoft account answered, so a
  // Graph call made on that profile would reach a tenant the profile does not
  // stand for. Every token path (getToken, _authorize, _refresh,
  // switchAccount, followSession) reaches its endpoints through here, so this
  // one refusal covers them all; sessionAccount answers before it asks.
  cloudConfig(cloudId) {
    if (isOtherProviderCloud(cloudId)) throw signInError('other-provider', OTHER_PROVIDER_MESSAGE);
    return endpointsFor(cloudId) || CLOUD_ENDPOINTS.commercial;
  }

  endpoint(cloudId, resource) {
    const c = this.cloudConfig(cloudId);
    if (resource === 'arm') return c.arm;
    // Named, never left to the Graph fall-through below: a query built for
    // Log Analytics sent to Graph would carry the wrong token to the wrong
    // host. The Azure CLI client (clientFor's default) is the one az monitor
    // log-analytics query signs in as, and scope() asks for <host>/.default.
    if (resource === 'loganalytics') return c.logAnalytics;
    if (resource === 'exchange') return c.exchange;
    // An operator application. Its host is whatever setApps registered and is
    // never derived from the resource name, and an unregistered one THROWS
    // rather than falling through to the Graph host: a fall-through would send
    // a request built for one of our own apps to Microsoft Graph carrying a
    // token minted for it.
    if (isAppResource(resource)) {
      const app = this.apps.get(resource);
      if (!app) {
        const e = new Error('No application is configured as ' + resource + ' on this machine.');
        e.code = 'app-not-configured';
        throw e;
      }
      return app.origin;
    }
    return c.graph; // 'graph', 'graphx', 'mail', 'calendar' and 'calendarEdit' all live on the Graph host
  }

  graphHost(cloudId) {
    return this.endpoint(cloudId, 'graph');
  }

  // 'mail', 'calendar', 'calendarEdit' and the elevated 'graphx' use the Graph
  // CLI client, which an admin can consent additional scopes to; 'exchange' uses
  // the Exchange PowerShell client, the only one Microsoft preauthorizes for the
  // Exchange resource; everything else uses the Azure CLI client's pre-consented
  // set, which needs no consent prompt at all.
  //
  // Whether the Azure CLI client's fixed set happens to carry a Calendars scope
  // is not documented anywhere, so 'calendar' is routed to the client we already
  // know an admin can consent rather than gambling on it. Exchange is the
  // cautionary tale: asking as the wrong first-party client failed with
  // AADSTS65002 and no amount of consent could fix it.
  //
  // 'calendarEdit' has to be named here explicitly. A resource this method does
  // not list falls through to the Azure CLI client, and scope() then to
  // '.default', so the write consent would be asked of the wrong client for
  // whatever that client happened to hold.
  clientFor(resource) {
    if (resource === 'exchange') return EXO_CLIENT_ID;
    // Our own applications ask as OUR OWN client, which is the one thing a
    // first-party client cannot do here. Named before the conditional below
    // rather than added to it, because falling through to the Azure CLI client
    // is exactly the AADSTS65002 the Exchange comment above records.
    if (isAppResource(resource)) return FLIGHTDECK_CLIENT_ID;
    return resource === 'mail' || resource === 'calendar' || resource === CALENDAR_EDIT || resource === GRAPH_ELEVATED ? MAIL_CLIENT_ID : CLIENT_ID;
  }

  // Extra delegated Graph scopes an admin has consented for this tenant.
  elevatedScopes(profile) {
    const list = Array.isArray(profile && profile.graphScopes) ? profile.graphScopes : [];
    return [...new Set([...ELEVATED_BASE, ...list.filter((s) => typeof s === 'string' && /^[\w.]+$/.test(s))])];
  }

  scope(profile, resource) {
    const cloudId = typeof profile === 'string' ? profile : profile && profile.cloud;
    // Asked for FIRST, and never through the .default at the bottom. The whole
    // point of these tokens is the scp claim: the application reads Agent.Act
    // to record that an AGENT acted for the signed-in person rather than
    // filing it as the person acting directly. .default asks for whatever was
    // consented before, which is how that claim would silently go missing and
    // an agent's action end up attributed to a human.
    //
    // endpoint() throws for an unregistered app, so this cannot invent a scope
    // for an app the operator has not configured.
    if (isAppResource(resource)) {
      this.endpoint(cloudId, resource);
      return `${this.apps.get(resource).scopeUri} offline_access openid profile`;
    }
    const ep = this.endpoint(cloudId, resource);
    // Mail asks for Mail.Read unless the operator has switched drafting on for
    // that specific mailbox, and for Mail.ReadWrite when they have. mailWrite is
    // set from the stored `drafting` flag where the mailbox's auth profile is
    // built, and never inferred here.
    //
    // This comment used to call the requested scope a capability boundary: "a
    // mailbox that is off holds a token that cannot write". Entra does not work
    // that way. "For each API access token, Microsoft Entra ID includes all
    // scopes previously granted to an application and not just the scopes in
    // the request" (https://learn.microsoft.com/entra/architecture/authorize-applications-resources-workloads#authorization-in-applications).
    // 'mail', 'calendar', 'calendarEdit' and 'graphx' all ask as the one Graph
    // CLI client, so once a user has consented Mail.ReadWrite or
    // Calendars.ReadWrite to it, a token requested for Mail.Read carries those
    // too. The scope string decides what a sign-in PROMPTS for; it does not
    // limit what the issued token can do. What keeps a mailbox with drafting off
    // from writing is code checking the stored flag where the write is made.
    if (resource === 'mail') {
      const perm = profile && profile.mailWrite ? 'Mail.ReadWrite' : 'Mail.Read';
      return `${ep}/${perm} ${ep}/User.Read offline_access openid profile`;
    }
    // Calendar is a SEPARATE resource on purpose, never a permission appended to
    // the 'mail' branch above. That string is shared by every connected mailbox
    // in every cloud, so widening it would silently re-consent all of them,
    // regulated ones included, the next time their token refreshed. A distinct
    // resource gets its own scope and its own cache key (_key already includes
    // the client), so switching the calendar off drops exactly the calendar
    // entry - clearResource removes its access token and its refresh token - and
    // the mail entry, under a different key, is left alone.
    //
    // Neither the separate key nor the narrow scope is a capability boundary,
    // and this comment used to claim more than the mechanism delivers. Entra puts
    // every scope a user has consented to this client into every token the
    // client gets (see the mail branch above), so once Calendars.Read is
    // consented, the MAIL token carries it as well. Tenant-side consent also
    // survives the toggle and the mailbox's session partition stays signed in,
    // so switching back on re-mints silently with no prompt. What stops a read
    // while it is off is the check in calendar.read, which refuses a profile
    // whose flag is not set.
    //
    // This resource READS. Writes use 'calendarEdit' below, never a wider scope
    // here, so a refused write consent can never clear the tokens this feed
    // reads with.
    //
    // Named in full rather than falling through to .default, for the reason
    // that applies to the elevated path: .default asks for
    // whatever was consented before, which would silently drop the new scope.
    if (resource === 'calendar') {
      return `${ep}/Calendars.Read ${ep}/User.Read offline_access openid profile`;
    }
    // The Dashboard's appointment editor, for a mailbox whose "Calendar edits"
    // switch is on. Its own resource, and so its own cache key, rather than a
    // flag that widens 'calendar': setMailboxCalendar's failure path clears the
    // 'calendar' resource and switches reads off, so on a shared resource a
    // refused WRITE consent would take the read feed down with it. Turning edits
    // on, a refused consent, and turning edits off each touch only this key, and
    // mailboxes connected before this existed keep byte-identical 'mail' and
    // 'calendar' scope strings, so nothing re-prompts at upgrade.
    //
    // As above, the scope is not the boundary. Once Calendars.ReadWrite is
    // consented to this client, the 'calendar' and 'mail' tokens carry it too.
    // The boundary is calendar-write.js, which only main.js loads, and which
    // refuses unless the stored flags, residency and the signed-in identity all
    // check out.
    //
    // Named in full, never .default, for the same reason as 'calendar'.
    if (resource === CALENDAR_EDIT) {
      return `${ep}/Calendars.ReadWrite ${ep}/User.Read offline_access openid profile`;
    }
    if (resource === GRAPH_ELEVATED) {
      const scopes = this.elevatedScopes(profile).map((s) => `${ep}/${s}`).join(' ');
      return `${scopes} offline_access openid profile`;
    }
    return `${ep}/.default offline_access openid profile`;
  }

  // Keyed by CLIENT as well as resource, because a refresh token belongs to the
  // client it was issued to. When the client for a resource changes, handing the
  // old token to the new client is not a refresh, it is the wrong credential -
  // and AAD's rejection is not reliably the invalid_grant that _refresh knows how
  // to recover from, so it could surface as a hard error until the entry aged
  // out. Keying by client orphans the stale entry instead, and the next call
  // authorizes silently against the profile's live session.
  _key(profileId, resource) {
    return `${profileId}:${resource}:${this.clientFor(resource)}`;
  }

  _generation(key) {
    return this.generations.get(key) || 0;
  }

  _retire(key) {
    this.generations.set(key, this._generation(key) + 1);
  }

  // Whether getToken threw this because a silent attempt failed in a way a
  // sign-in window would have answered, and no window was allowed
  // (WINDOW_DECLINED). For a caller that asked for silent-only and words its
  // own advice: time keeping tells the operator whose sign-in it needs.
  windowDeclined(err) {
    return !!err && typeof err === 'object' && WINDOW_DECLINED.has(err);
  }

  // Returns { token, endpoint } or throws { code, message }. Single-flight per
  // (profile, resource): concurrent callers share one acquisition so we never
  // open duplicate sign-in windows or race a rotating refresh token.
  //
  // joinInteractive: false refuses to join a fetch that was started with
  // allowInteractive, which may be a sign-in window waiting on the operator for
  // up to three minutes. Such a caller gets a 'sign-in-pending' error at once
  // instead. The calendar poll uses it, so a Calendar switch's consent window
  // does not hold every mailbox's refresh. A fetch started silent-only is still
  // joined.
  async getToken(profile, { resource = 'graph', allowInteractive = true, joinInteractive = true } = {}) {
    // Before the cache, so not even a token minted before a profile's cloud
    // could change is handed out for an AWS or Google Cloud profile.
    if (profile && isOtherProviderCloud(profile.cloud)) throw signInError('other-provider', OTHER_PROVIDER_MESSAGE);
    const now = Date.now();
    const key = this._key(profile.id, resource);
    const cached = this.cache.get(key);
    if (cached && cached.accessToken && now < cached.expiresAt - 60_000) {
      return { token: cached.accessToken, endpoint: cached.endpoint };
    }
    const gen = this._generation(key);
    // SIGN-IN PROMPTS OFF. A caller that merely allows a window - an attended
    // run's Graph, ARM, PowerShell and application calls all do - is made
    // silent-only on a profile whose operator ticked "Don't prompt me to sign
    // in": a cached token, a refresh token or the portal session still mint
    // one, and a request none of those can serve fails fast instead of opening
    // the window. Only here: switchAccount and graph_elevate go to _authorize
    // directly, because those are the operator signing in on purpose. A caller
    // that already asked for silent-only is not quiet, and keeps the codes the
    // calendar backoff and the sign-in panel decide on.
    const quiet = allowInteractive !== false && !!(this.promptsOff && this.promptsOff(profile.id));
    const interactive = allowInteractive !== false && !quiet;
    // Worded per caller, not inside the fetch, because callers join one
    // another's fetches: an agent call that joins the run-start tenant facts'
    // silent-only fetch is still told why in the setting's words, and a
    // silent-only caller that joins the agent's quiet fetch still gets its own
    // code. Only a refusal the window would have answered is reworded.
    const answer = (promise) => (quiet
      ? promise.catch((err) => { throw err && WINDOW_DECLINED.has(err) ? promptsOffError(err) : err; })
      : promise);
    // Joined only when it started under this same generation. A fetch begun
    // before a clear is on its way to failing, and a caller asking after the
    // clear often wants something different: the drafting switch clears 'mail'
    // and asks again for a wider scope, and would otherwise be handed the
    // narrower fetch that was already running.
    const running = this.inflight.get(key);
    if (running && running.gen === gen) {
      if (joinInteractive === false && running.interactive) {
        throw signInError('sign-in-pending', 'A Microsoft sign-in for this connection is still in progress.');
      }
      return answer(running.promise);
    }
    const p = (async () => {
      const c = this.cache.get(key);
      const refreshTok = (c && c.refreshToken) || await this._persistedToken(key);
      if (refreshTok) {
        try {
          return await this._refresh(profile, resource, refreshTok, gen);
        } catch (err) {
          // Only forget the refresh token when AAD confirms it is dead
          // (invalid_grant: revoked/expired). A transient failure (offline, 429,
          // 5xx) must NOT discard a good credential or fall through to a visible
          // sign-in; surface it so the caller can retry and the next attempt
          // refreshes silently.
          //
          // interaction_required and consent_required are neither. Microsoft's
          // remedy for them is a new /authorize request, so they fall through to
          // one as invalid_grant does; treated as transient, a Conditional Access
          // step-up failed the same way on every call and never reached a
          // sign-in. The refresh token is KEPT for them: Microsoft asked for
          // interaction, it did not say the token is dead, and a sign-in that
          // succeeds replaces it in _store anyway.
          if (!(err && (err.invalidGrant || err.needsInteraction))) throw err;
          // Cleared meanwhile: the token that died was already dropped, and the
          // persisted one now may be a newer sign-in's, which is not ours to
          // delete. Nor is a sign-in window ours to open.
          if (this._generation(key) !== gen) throw clearedError();
          if (err.invalidGrant && this._dropPersisted(key)) this._savePersisted();
          // fall through to a fresh acquisition only for a genuinely dead token,
          // or for one Microsoft wants signed in again behind
        }
      }
      // Quiet: silent only. Only a refusal the window would have answered is
      // then worded as the setting (see answer above). A clear, a refused
      // account, the signed-out latch, the token endpoint or the network keep
      // their own code and words, because each of those has its own remedy.
      return this._authorize(profile, resource, { allowInteractive: quiet ? false : allowInteractive, gen });
    })();
    const entry = { promise: p, gen, interactive };
    this.inflight.set(key, entry);
    try {
      return await answer(p);
    } finally {
      // A newer fetch may hold the slot by now; only this fetch's own entry is removed.
      if (this.inflight.get(key) === entry) this.inflight.delete(key);
    }
  }

  async _refresh(profile, resource, refreshToken, gen) {
    const cfg = this.cloudConfig(profile.cloud);
    const res = await this._post(`${cfg.authority}/organizations/oauth2/v2.0/token`, {
      client_id: this.clientFor(resource),
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      scope: this.scope(profile, resource),
    });
    if (res.status !== 200 || !res.json.access_token) {
      // invalid_grant means the refresh token is revoked or expired -> drop it.
      // Any other status (429 throttling, 5xx) or a network reject from _post is
      // transient and retryable, and must NOT discard a still-valid credential.
      //
      // The error carries Microsoft's own error code (or the HTTP status when
      // there is none), the status, and the first line of its AADSTS text.
      // A bare 'refresh failed' told the operator nothing, made throttling look
      // like a broken connection, and hid interaction_required from getToken and
      // from the calendar backoff, which both decide on the code. The message
      // keeps its 'refresh failed' prefix for anything that matches on it.
      const json = res.json || {};
      const code = (typeof json.error === 'string' && json.error) || (res.status === 200 ? 'token_error' : 'http_' + res.status);
      const why = typeof json.error_description === 'string' ? json.error_description.split(/\r?\n/)[0].trim() : '';
      const e = new Error('refresh failed (' + code + ')' + (why ? ': ' + why : ''));
      e.code = code;
      e.status = res.status;
      e.invalidGrant = res.status === 400 && json.error === 'invalid_grant';
      e.needsInteraction = res.status === 400 && INTERACTION_ERRORS.has(json.error);
      throw e;
    }
    return this._store(profile, resource, res.json, gen);
  }

  // chooseAccount: the "switch account" path. It skips the silent attempt
  // entirely and opens the Microsoft account chooser, because a silent attempt
  // is precisely what keeps signing the operator back in as the account they are
  // trying to leave: the profile's partition still holds that session, and for a
  // mailbox the silent attempt is hinted with the very UPN being replaced. The
  // window it opens is the ordinary interactive one - prompt=select_account and
  // no login_hint, which is the only pairing Microsoft allows - so every check
  // below it, the account check included, runs exactly as it does for any other
  // sign-in.
  async _authorize(profile, resource, { allowInteractive, gen, chooseAccount = false }) {
    // Signed out, and nothing but the operator may undo that. A silent
    // acquisition is refused outright - it is exactly what used to sign the
    // connection back in as the account being left - and an interactive one is
    // forced through the chooser, so a sign-in the operator DID ask for (a
    // Calendar switch, an elevation, an agent's mail tool) still works, and
    // still cannot complete as the old account without them picking it.
    const latched = this.signedOut.has(profile.id);
    if (latched && !chooseAccount && allowInteractive === false) {
      throw signInError('signed-out', 'This connection is signed out of Microsoft. Use Sign in again on it to sign back in.');
    }
    const chooser = chooseAccount || latched;
    const cfg = this.cloudConfig(profile.cloud);
    const key = this._key(profile.id, resource);
    const { verifier, challenge, state } = pkceAttempt();
    // Re-armed per attempt (see redirectCatcher), so the silent flow and the
    // interactive fallback each capture their own redirect.
    const catcher = await redirectCatcher();
    const { redirectUri } = catcher;

    // login_hint goes on the silent prompt=none attempt ONLY. Microsoft's OpenID
    // Connect reference says prompt=none "should be paired with a login_hint to
    // indicate which user must be signed in", and that a silent request fails
    // when "the hinted user isn't signed in". That failure is the point: for a
    // mailbox, a different account left in the partition by an earlier wrong
    // pick is no longer signed straight back in on every retry, and the window
    // opens instead. The same reference says "You can't use both login_hint and
    // select_account", so the interactive attempt sends no hint: it shows the
    // account picker unsteered, and whoever is picked is checked below, before
    // anything is stored.
    // (https://learn.microsoft.com/entra/identity-platform/v2-protocols-oidc#send-the-sign-in-request)
    const hint = loginHintOf(profile);
    const buildUrl = (prompt) => {
      const params = {
        client_id: this.clientFor(resource),
        response_type: 'code',
        redirect_uri: redirectUri,
        scope: this.scope(profile, resource),
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
        prompt,
      };
      if (hint && prompt === 'none') params.login_hint = hint;
      return authorizeUrl(cfg.authority, params);
    };

    // One window: resolves with the redirect's parameters, rejects with a
    // sign-in error on the timer or when the window is closed. Closing used to
    // be ignored, so a visible attempt the operator gave up on waited out the
    // full three minutes, holding the switch that asked for it ("already being
    // switched") the whole time, and then reported a bare 'timeout' that the
    // switches blamed on an administrator.
    const runFlow = async (visible) => {
      const r = await authWindow({
        profileId: profile.id,
        url: buildUrl(visible ? 'select_account' : 'none'),
        visible,
        timeoutMs: visible ? 180_000 : 25_000,
        catcher,
      });
      if (r.params) return r.params;
      if (r.failed === 'timeout') {
        throw signInError('timeout', visible
          ? 'The Microsoft sign-in window was open for three minutes without finishing, so it was closed.'
          : 'The silent Microsoft sign-in did not finish.');
      }
      throw signInError('window_closed', 'The Microsoft sign-in window was closed before sign-in finished.');
    };

    // The redirect server is closed on every way out of here - a redirect, a
    // closed or timed-out window, a refusal, a clear - so an abandoned sign-in
    // no longer leaves a listener behind on a localhost port.
    let params;
    try {
      if (chooser) {
        params = await runFlow(true);
      } else {
        try {
          params = await runFlow(false);
        } catch (err) {
          params = { error: 'timeout', cause: err };
        }
      }

      if (params.error) {
        // Cleared while the silent attempt ran: a sign-in window now would ask the
        // operator to sign in to the connection they just switched off.
        if (this._generation(key) !== gen) throw clearedError();
        // Never a second window for a chooser the operator already answered: the
        // one above WAS the interactive attempt, so an error from it is final.
        if (!chooser && allowInteractive && SOFT_ERRORS.has(params.error)) {
          params = await runFlow(true);
        }
        if (params.error) {
          const err = params.cause && params.cause.code ? params.cause : signInError(params.error, params.error_description || params.error);
          // Still the silent attempt's own failure, of a kind the window
          // answers, with no window allowed: the one failure a profile with
          // sign-in prompts off is told is the setting's doing (getToken).
          if (!chooser && !allowInteractive && SOFT_ERRORS.has(params.error)) WINDOW_DECLINED.add(err);
          throw err;
        }
      }
    } finally {
      catcher.close();
    }
    if (params.state !== state) throw new Error('state mismatch');

    const tok = await this._post(`${cfg.authority}/organizations/oauth2/v2.0/token`, {
      client_id: this.clientFor(resource),
      grant_type: 'authorization_code',
      code: params.code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      scope: this.scope(profile, resource),
    });
    if (tok.status !== 200 || !tok.json.access_token) {
      // Worded as the refresh path words it: Microsoft's error code and the
      // first line of its AADSTS text. Not the raw response, which carries
      // trace and correlation ids and can name the account or tenant, and
      // which reached the log and the screen through this message.
      const json = tok.json || {};
      const code = (typeof json.error === 'string' && json.error) || (tok.status === 200 ? 'token_error' : 'http_' + tok.status);
      const why = typeof json.error_description === 'string' ? json.error_description.split(/\r?\n/)[0].trim().slice(0, 300) : '';
      const e = new Error('token exchange failed (' + code + ')' + (why ? ': ' + why : ''));
      e.code = json.error || 'token_error';
      throw e;
    }
    // Whoever signed in - silently or in the window - is checked against the
    // account the profile expects BEFORE anything is stored, so a refused
    // account leaves no access token and no refresh token behind. This is the
    // one place every authorization passes through, which covers every caller:
    // the switches, the calendar feed, an agent's mail tool mid-turn, and any
    // path added later. A clear during the check still stops the store below.
    const confirmed = await this._confirmAccount(profile, tok.json.access_token);
    const out = this._store(profile, resource, tok.json, gen);
    // Signed in again, so the connection is no longer signed out. Only a kept
    // token lifts the latch: a refused account, a closed chooser or a clear
    // leaves it exactly as the operator set it.
    if (this.signedOut.delete(profile.id)) this._saveSignedOut();
    // Only once the token is kept, and only for a profile whose account was
    // actually checked. A profile that carries no `expect` is never asked who it
    // is here, so nothing is recorded for it rather than something guessed.
    if (confirmed) this.rememberIdentity(profile.id, confirmed);
    // Which tenant this sign-in landed in, read off our own id_token. Reached
    // only after _confirmAccount returned without throwing (the account check
    // passed, or there was none to make) and after _store kept the token, so it
    // is recorded at the same moment, and under the same conditions, as the
    // confirmed UPN.
    const tenantId = tenantFromIdToken(tok.json.id_token);
    if (tenantId) {
      const seen = this.identities.get(profile.id);
      if (seen) seen.tenantId = tenantId;
      if (this.onTenantSeen) {
        // A listener's failure is the listener's problem, exactly as below: it
        // is not a reason to fail a sign-in that has already been kept.
        try {
          this.onTenantSeen(profile, tenantId);
        } catch (err) {
          diag('tenant listener failed:', err.message);
        }
      }
    }
    if (confirmed && this.onAccountConfirmed) {
      // Told only once the token is kept. A failure here is the listener's
      // problem, not a reason to fail a sign-in that was confirmed.
      try {
        this.onAccountConfirmed(profile, confirmed);
      } catch (err) {
        diag('account confirmation listener failed:', err.message);
      }
    }
    return out;
  }

  // The account check for a profile that carries `expect`; null when it
  // carries none, and no request is made. A profile that expects an account
  // with no check configured is refused rather than trusted.
  async _confirmAccount(profile, accessToken) {
    if (!profile || !profile.expect) return null;
    if (!this.verifyAccount) {
      // detail is the same refusal worded to follow a caller's own prefix.
      const e = new Error('This sign-in has to be checked against the account it belongs to, and no check is set up, so nothing was kept.');
      e.code = 'account-unconfirmed';
      e.detail = 'no check is set up to confirm which account signed in, so nothing was kept.';
      throw e;
    }
    return this.verifyAccount(profile, accessToken, {
      graphEndpoint: this.graphHost(profile.cloud),
      get: (url, headers, opts) => this._get(url, headers, opts),
    });
  }

  // Ask the tenant to consent extra delegated Graph scopes, then report what was
  // ACTUALLY granted by reading the scopes back out of the issued token. A
  // partial consent (admin approves some, not others) is then visible instead of
  // assumed. profile.graphScopes must already list the wanted scopes: scope()
  // reads it to build the request.
  //
  // One elevation per profile at a time, and never on top of a graphx fetch
  // already running. Both used to be cancelled: the clear below retires the
  // resource, so an unrelated graphx fetch in flight (GraphClient's 403 retry
  // from another run) failed as "switched off or removed", and of two
  // overlapping elevations the first - possibly already approved by a Global
  // Administrator - was thrown away. Now a later elevation waits for the
  // earlier one to finish, and the clear waits for any fetch in flight to
  // settle, so neither is cut off.
  forceElevate(profile) {
    const pid = profile.id;
    const prior = this.elevations.get(pid) || Promise.resolve();
    const run = prior.catch(() => {}).then(() => this._elevate(profile));
    this.elevations.set(pid, run);
    const release = () => { if (this.elevations.get(pid) === run) this.elevations.delete(pid); };
    run.then(release, release);
    return run;
  }

  async _elevate(profile) {
    const key = this._key(profile.id, GRAPH_ELEVATED);
    const running = this.inflight.get(key);
    if (running) await running.promise.catch(() => {});
    // The consented scope set changed, so the old refresh token cannot mint a
    // token for it. Drop both and start a clean authorization.
    this.clearResource(profile.id, GRAPH_ELEVATED);
    const { token } = await this._authorize(profile, GRAPH_ELEVATED, { allowInteractive: true, gen: this._generation(key) });
    return { granted: scopesFromToken(token) };
  }

  // gen is the generation the fetch started under, and is required. If the key
  // has been cleared since, nothing is cached or persisted, and the fetch fails:
  // writing it would bring back a connection the operator just switched off.
  _store(profile, resource, json, gen) {
    const endpoint = this.endpoint(profile.cloud, resource);
    const key = this._key(profile.id, resource);
    if (gen !== this._generation(key)) throw clearedError();
    const rec = {
      accessToken: json.access_token,
      expiresAt: Date.now() + (json.expires_in || 3600) * 1000,
      refreshToken: json.refresh_token || this.cache.get(key)?.refreshToken || this.plain.get(key) || null,
      endpoint,
    };
    this.cache.set(key, rec);
    // Persist a rotated/new refresh token so the connection survives a restart
    // and refreshes silently instead of forcing an interactive sign-in.
    if (rec.refreshToken && this.plain.get(key) !== rec.refreshToken) {
      this.plain.set(key, rec.refreshToken);
      this._sealPersisted(key, rec.refreshToken, gen);
    }
    return { token: rec.accessToken, endpoint };
  }

  // Bounded by postTimeoutMs for the reason _get is bounded (see
  // POST_TIMEOUT_MS). A request that runs out is a 'timeout' sign-in error,
  // which every caller already words as a stall to retry, and which _refresh's
  // caller treats as transient, so the refresh token is kept. The code is set
  // here rather than read off the abort: the DOMException's own code is a
  // number on its prototype, and graph-client does not copy it.
  _post(url, form) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(this.postTimeoutMs > 0 ? this.postTimeoutMs : POST_TIMEOUT_MS),
    }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => ({})) }), (err) => {
      if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw signInError('timeout', 'The Microsoft token endpoint did not answer in time. Nothing was changed; try again.');
      }
      throw err;
    });
  }

  // A GET made exactly the way _post makes token requests, so whatever proxy or
  // TLS handling applies to those applies to the account check too. timeoutMs
  // bounds it: with none, a stalled response held the sign-in, and the switch
  // waiting on it, until the platform gave up minutes later. retryAfter is the
  // raw Retry-After header, for a caller that retries.
  _get(url, headers, { timeoutMs } = {}) {
    const init = { method: 'GET', headers };
    if (timeoutMs > 0) init.signal = AbortSignal.timeout(timeoutMs);
    return fetch(url, init).then(async (r) => ({
      status: r.status,
      ok: r.ok,
      retryAfter: r.headers && typeof r.headers.get === 'function' ? r.headers.get('retry-after') : null,
      json: await r.json().catch(() => ({})),
    }));
  }

  // Invalidate ONLY the cached access token for one (profile, resource) so the
  // next getToken re-mints it via _refresh from the surviving refresh token
  // (in-memory or persisted), without discarding the durable connection. Used by
  // the 401 retry: a 401 means the access token was rejected (expiry, CAE claims
  // challenge, clock skew), not that the refresh token is dead - so clearing the
  // whole connection here would force a needless interactive sign-in.
  invalidate(profileId, resource = 'graph') {
    const rec = this.cache.get(this._key(profileId, resource));
    if (rec) { rec.accessToken = null; rec.expiresAt = 0; }
  }

  // Retire ONE (profile, resource) connection completely - cached token and the
  // persisted refresh token both - while every other resource on that profile
  // survives. Neither existing method can do this, and both failure modes are
  // real: clear() is profile-wide, so using it to switch the calendar off would
  // also discard the mailbox's mail refresh token and force an unexpected mail
  // re-sign-in; invalidate() deliberately keeps the refresh token, so it would
  // leave one that can still mint calendar tokens on demand, which is not a
  // capability boundary at all - only a flag that a later code path could skip.
  clearResource(profileId, resource) {
    const key = this._key(profileId, resource);
    this._retire(key);
    this.cache.delete(key);
    if (this._dropPersisted(key)) this._savePersisted();
  }

  // The operator's own applications this broker may mint tokens for. main
  // calls it once at startup from the local-portals entries that passed
  // validation; nothing else does, and an app that is not here cannot be
  // reached at all (endpoint throws).
  //
  // Each item is { key, origin, scopeUri }. An app REMOVED from the file has
  // its tokens retired here rather than left in the cache: the tools for it
  // stop being built at the same moment, but a live access token for a host
  // the operator has taken out of their configuration is not something to keep
  // in memory on the strength of nothing else looking for it.
  setApps(list) {
    const next = new Map();
    for (const app of Array.isArray(list) ? list : []) {
      if (!app || typeof app.key !== 'string' || !app.key) continue;
      if (typeof app.origin !== 'string' || !/^https:\/\//i.test(app.origin)) continue;
      if (typeof app.scopeUri !== 'string' || !app.scopeUri) continue;
      next.set(appResource(app.key), { origin: app.origin.replace(/\/+$/, ''), scopeUri: app.scopeUri });
    }
    const gone = [...this.apps.keys()].filter((resource) => {
      const now = next.get(resource);
      const was = this.apps.get(resource);
      return !now || now.origin !== was.origin || now.scopeUri !== was.scopeUri;
    });
    this.apps = next;
    for (const resource of gone) {
      const suffix = ':' + resource + ':';
      const keys = new Set([...this.cache.keys(), ...Object.keys(this.persisted), ...this.generations.keys()]);
      for (const key of keys) {
        if (!key.includes(suffix)) continue;
        const profileId = key.slice(0, key.indexOf(suffix));
        this.clearResource(profileId, resource);
      }
    }
    return [...this.apps.keys()];
  }

  // Note the Microsoft account a profile is signed in as. me is a GET /me
  // response body (or the account object the check confirmed): only its id, mail
  // and userPrincipalName are kept, so nothing else from that body - and no part
  // of any token - is held here. Anything without a sign-in name is ignored
  // rather than recorded as an account with no name.
  rememberIdentity(profileId, me) {
    const pick = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    const upn = pick(me && me.userPrincipalName);
    const mail = pick(me && me.mail);
    if (!profileId || (!upn && !mail)) return null;
    const rec = { id: pick(me && me.id), upn, mail, at: Date.now() };
    this.identities.set(profileId, rec);
    return rec;
  }

  identityOf(profileId) {
    return this.identities.get(profileId) || null;
  }

  // The resources a profile is holding a sign-in for right now, by name, from
  // both the in-memory cache and the persisted refresh tokens. Names only: this
  // is what a sign-out message is built from, and a token must never reach one.
  resourcesOf(profileId) {
    const prefix = profileId + ':';
    const out = new Set();
    for (const k of [...this.cache.keys(), ...Object.keys(this.persisted)]) {
      // The LAST colon, not the first: a key is profile:resource:client and a
      // resource name can itself carry a colon ('app:accounting'), which split
      // on the first one reported as a resource called "app" - so signing out
      // listed the same meaningless name once per application.
      if (!k.startsWith(prefix)) continue;
      const rest = k.slice(prefix.length);
      const cut = rest.lastIndexOf(':');
      out.add(cut > 0 ? rest.slice(0, cut) : rest);
    }
    return [...out].sort();
  }

  // Sign ONE profile out of Microsoft: every resource's access token, every
  // persisted refresh token, and the account last seen for it. Everything else
  // about the profile - the store record, a mailbox's switches, its settings -
  // is none of this broker's business and is left exactly as it was.
  //
  // Safe to press while a sign-in is in flight, because clear() retires each key
  // first: a fetch that finishes afterwards finds the generation moved on and
  // throws in _store rather than caching and persisting what it got. Without
  // that, signing out during a refresh brought the token straight back.
  //
  // Returns the resource names that were holding a sign-in, for the message the
  // operator is shown. Never a token, and never a claim from one.
  signOut(profileId) {
    const resources = this.resourcesOf(profileId);
    this.clear(profileId);
    // AFTER the clear, which drops any earlier latch along with the tokens. This
    // is what makes the sign-out mean something: without it the next silent
    // acquisition re-authorized against the session partition that is still
    // signed in, and the connection was back on the old account within a minute.
    this.signedOut.add(profileId);
    // persisted: false means the latch holds only until the app restarts, and
    // the caller must say so rather than promise a sign-out that will not last.
    const persisted = this._saveSignedOut();
    return { resources, persisted };
  }

  // Whether the operator has signed this connection out and not signed back in.
  isSignedOut(profileId) {
    return this.signedOut.has(profileId);
  }

  // Sign out, then sign in again through the Microsoft account chooser, so the
  // operator can land on a different account. Returns what _authorize returns,
  // and throws its errors unchanged: a mailbox whose chooser was answered with
  // the wrong account is refused by the central account check with the wording
  // it already has, and no second refusal is invented here.
  //
  // The sign-out comes first and is not conditional. Leaving the old token in
  // place until the new one arrived would mean a chooser the operator abandoned
  // left them still signed in as the account they were trying to leave, which is
  // the failure this whole path exists to end.
  async switchAccount(profile, { resource = 'graph' } = {}) {
    const signedOut = this.signOut(profile.id);
    const key = this._key(profile.id, resource);
    // Retire the key explicitly, even when it never held a token. _retire is
    // what puts a key into this.generations, and clear() only retires keys it
    // can already see there (or in the cache, the persisted map or inflight). A
    // profile that had never minted this resource was therefore invisible to a
    // clear() made while the chooser was open - deleting the profile retired
    // nothing, and the chooser then persisted a refresh token under a profile
    // that no longer existed, where no UI could ever reach it.
    this._retire(key);
    const gen = this._generation(key);
    const run = this._authorize(profile, resource, { allowInteractive: true, chooseAccount: true, gen });
    // Registered as a first-class in-flight acquisition, exactly as getToken
    // registers its own. Without this the chooser held no slot: a silent fetch
    // starting during it (the fleet sweep, an agent turn) saw nothing running,
    // authorized against the partition still holding the OLD account, and passed
    // the same generation check - so the account the operator had just left
    // could be stored over the one they picked, or restored after they gave up.
    // Now such a caller joins this attempt, or is refused with sign-in-pending.
    const entry = { promise: run, gen, interactive: true };
    this.inflight.set(key, entry);
    try {
      const out = await run;
      return { ...out, signedOut: signedOut.resources };
    } finally {
      if (this.inflight.get(key) === entry) this.inflight.delete(key);
    }
  }

  // WHO THIS PROFILE'S OWN BROWSER SESSION IS SIGNED IN AS - with no window,
  // and keeping nothing.
  //
  // The sign-in window has always opened inside partitionFor(profile.id), the
  // same session partition the profile's portal tabs run in, so an authorization
  // made there lands on whoever is signed into the portal. This asks that
  // question and nothing else: prompt=none in a HIDDEN window, `openid profile`
  // only (so no refresh token is issued), the id_token read for a name and a
  // tenant, and then everything dropped. Nothing is cached, nothing is
  // persisted, no identity is recorded, no generation moves and no listener is
  // told. Calling this can only produce an answer or a null.
  //
  // `hint`, when given, is a login_hint: it turns the open question "who is
  // signed in here" into the narrow one "is THIS account still signed in here".
  // That narrow one is the only one a partition holding TWO live sessions can
  // answer silently - Entra answers the open one with SelectUserAccount, because
  // it does not know which session is meant, and two live sessions is exactly
  // what the operator has after signing in as a second account in the same tab.
  //
  // A hint is only ever paired with prompt=none, which is the pairing Microsoft
  // documents; this method never sends prompt=select_account at all, so the rule
  // that the two must never be paired cannot be broken here.
  //
  // Always returns { upn, tenantId, error } and never null:
  //   upn/tenantId  filled only when an identity was actually read,
  //   error         the code the session answered with when it could not
  //                 ('login_required', 'interaction_required', ...), or
  //                 'no-answer' when there was nothing to read at all.
  // The caller decides what a code is allowed to prove (hintedVerdict in
  // signin.js); nothing is inferred here.
  //
  // The operator's portal session is not a login prompt, so a probe that cannot
  // answer shows nothing, changes nothing and is not retried. No token, code or
  // cookie is returned, logged or worded into anything.
  async sessionAccount(profile, { hint = null } = {}) {
    const noAnswer = (error) => ({ upn: null, tenantId: null, error: error || 'no-answer' });
    if (!profile || !profile.id) return noAnswer('no-connection');
    // An AWS or Google Cloud profile's session holds no Microsoft sign-in to
    // ask about, and cloudConfig below would throw rather than answer.
    if (isOtherProviderCloud(profile.cloud)) return noAnswer('other-provider');
    // The operator signed this connection out. Asking its session who it is
    // would be the first half of signing it back in behind their back.
    if (this.signedOut.has(profile.id)) return noAnswer('signed-out');
    const cfg = this.cloudConfig(profile.cloud);
    const clientId = this.clientFor('graph');
    const { verifier, challenge, state } = pkceAttempt();
    const catcher = await redirectCatcher();
    const { redirectUri } = catcher;
    const params = {
      client_id: clientId,
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: PROBE_SCOPE,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      prompt: 'none',
    };
    // Paired with prompt=none above and with nothing else, ever.
    const hinted = typeof hint === 'string' ? hint.trim() : '';
    if (hinted && params.prompt === 'none') params.login_hint = hinted;
    let answer = null;
    try {
      // Hidden, and shorter than a real silent acquisition's: nothing waits on
      // this answer, and a probe that hangs must not hold a window open. A
      // timeout or a closed window is simply no answer.
      const r = await authWindow({
        profileId: profile.id,
        url: authorizeUrl(cfg.authority, params),
        visible: false,
        timeoutMs: 20_000,
        catcher,
      });
      answer = r.params || null;
    } catch {
      answer = null;
    } finally {
      catcher.close();
    }
    // The code Microsoft answered with is passed on VERBATIM and judged nowhere
    // near here. login_required against a hint means one thing;
    // interaction_required means something generic; telling them apart is the
    // caller's rule, and it is tested as one.
    if (answer && answer.error) return noAnswer(String(answer.error).trim().toLowerCase() || 'no-answer');
    // A closed window, a timeout, a redirect with no code, a state that is not
    // the one this attempt minted: nothing to read, and nothing claimed.
    if (!answer || !answer.code || answer.state !== state) return noAnswer('no-answer');
    const tok = await this._post(`${cfg.authority}/organizations/oauth2/v2.0/token`, {
      client_id: clientId,
      grant_type: 'authorization_code',
      code: answer.code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      scope: PROBE_SCOPE,
    }).catch(() => null);
    if (!tok || tok.status !== 200 || !tok.json) return noAnswer('no-answer');
    const seen = accountFromIdToken(tok.json.id_token);
    return seen ? { upn: seen.upn, tenantId: seen.tenantId, error: null } : noAnswer('no-answer');
  }

  // ADOPT the account this profile's session is signed in as, silently.
  //
  // The mirror of switchAccount, with the two differences that matter:
  //
  //   - It never opens a window. The session has already been proved to answer
  //     silently (sessionAccount), so prompt=none in the same partition lands on
  //     the same account. allowInteractive is false, so no failure of it can
  //     raise one either.
  //   - The new sign-in is minted BEFORE anything is dropped. switchAccount
  //     signs out first on purpose - an abandoned chooser must not leave the
  //     operator on the account they were leaving - but nobody is answering
  //     anything here, so a failure must cost nothing at all. It does: a probe
  //     or an authorization that fails leaves every token exactly where it was.
  //
  // Everything below _authorize is untouched: the central account check runs
  // before anything is stored, the tenant is captured from the id_token, and the
  // generation guard stops a token minted for the OLD account landing on top of
  // this one.
  //
  // A profile that carries `expect` - which is every mailbox connection and only
  // those - is refused outright. A mailbox is held to one account by that check
  // and, when it is regulated, to one Claude account by residency; following a
  // portal sign-in could point a GCC High mailbox at a commercial account, which
  // is exactly what those checks exist to prevent. The refusal is here, in the
  // broker, as well as in the rule and the caller, so no third caller can add
  // itself later and reach one.
  async followSession(profile, { resource = 'graph' } = {}) {
    if (!profile || !profile.id) throw signInError('no-connection', 'There is no connection to follow.');
    if (profile.expect) {
      throw signInError('mailbox', 'A mailbox is held to its own account, so it never follows a portal sign-in.');
    }
    if (this.signedOut.has(profile.id)) {
      throw signInError('signed-out', 'This connection is signed out of Microsoft. Use Sign in again on it to sign back in.');
    }
    const key = this._key(profile.id, resource);
    // Retired first for the reason switchAccount retires: a token already in
    // flight for the OLD account must not be written back over the one this is
    // about to mint.
    this._retire(key);
    const gen = this._generation(key);
    const run = this._authorize(profile, resource, { allowInteractive: false, gen });
    const entry = { promise: run, gen, interactive: false };
    this.inflight.set(key, entry);
    let out;
    try {
      out = await run;
    } finally {
      if (this.inflight.get(key) === entry) this.inflight.delete(key);
    }
    // Kept, so the account behind this profile has moved and what was last seen
    // for it is wrong. Dropped only now: a failed attempt must leave every
    // observable thing about this connection exactly as it was.
    this.identities.delete(profile.id);
    // EVERY OTHER RESOURCE on this profile still holds the account just
    // left - mail, Azure, Exchange, the calendar - so each one is retired and
    // dropped here. Leaving them would be worse than not following at all: the
    // profile would act as two accounts at once depending on which tool was
    // called. They re-mint on next use, from the session this just read, each
    // through the same checks.
    const prefix = profile.id + ':';
    const known = new Set([...this.cache.keys(), ...Object.keys(this.persisted), ...this.inflight.keys(), ...this.generations.keys()]);
    const replaced = new Set();
    let changed = false;
    for (const k of known) {
      if (!k.startsWith(prefix) || k === key) continue;
      const held = this.cache.has(k) || Object.prototype.hasOwnProperty.call(this.persisted, k);
      this._retire(k);
      this.cache.delete(k);
      if (this._dropPersisted(k)) changed = true;
      if (held) replaced.add(k.slice(prefix.length).split(':')[0]);
    }
    if (changed) this._savePersisted();
    return { ...out, replaced: [...replaced].sort() };
  }

  clear(profileId) {
    let changed = false;
    // Whoever was signed in here is no longer signed in, so the account behind
    // this profile is unknown again until something confirms one.
    this.identities.delete(profileId);
    // A teardown, not a sign out: removing a mailbox or deleting a profile ends
    // the connection rather than latching it. signOut() re-adds the latch after
    // calling this, which is the only path that sets one. The latch file is
    // written only when a latch was actually dropped, so tearing down a
    // connection that was never signed out leaves the file alone.
    if (this.signedOut.delete(profileId)) this._saveSignedOut();
    // Every key of the profile that anything could still write to, the ones
    // only a fetch in flight knows about included.
    const prefix = profileId + ':';
    const known = new Set([...this.cache.keys(), ...Object.keys(this.persisted), ...this.inflight.keys(), ...this.generations.keys()]);
    for (const k of known) {
      if (k.startsWith(prefix)) this._retire(k);
    }
    for (const k of [...this.cache.keys()]) {
      if (k.startsWith(profileId + ':')) this.cache.delete(k);
    }
    for (const k of [...Object.keys(this.persisted), ...this.plain.keys()]) {
      if (k.startsWith(profileId + ':') && this._dropPersisted(k)) changed = true;
    }
    if (changed) this._savePersisted();
  }
}

module.exports = { GraphAuth, scopesFromToken, tenantFromIdToken, accountFromIdToken, PROBE_SCOPE, CALENDAR_EDIT, FLIGHTDECK_CLIENT_ID, APP_PREFIX, appResource, isAppResource };
