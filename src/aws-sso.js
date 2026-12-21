// AWS IAM Identity Center sign-in for an AWS profile, run by Flightdeck itself
// over AWS's REST APIs, so each profile's token is its own.
//
// Why not `aws sso login`: the AWS CLI writes every SSO token to the one
// %USERPROFILE%\.aws\sso\cache, whatever a profile's config says, so two
// profiles signed in that way would share each other's tokens (and trip the
// guard in src/operator-stores.js). The operator chose this in-app sign-in
// instead (docs/DECISIONS.md, 2026-12-14). It is the device authorization
// grant the CLI itself uses:
//
//   1. RegisterClient           POST https://oidc.<region>.amazonaws.com/client/register
//   2. StartDeviceAuthorization POST https://oidc.<region>.amazonaws.com/device_authorization
//   3. the operator approves the code on AWS's verification page, which main
//      opens in the PROFILE'S OWN browser partition, so the sign-in it asks
//      for is that profile's session, never the operator's everyday browser
//   4. CreateToken              POST https://oidc.<region>.amazonaws.com/token (polled)
//   5. GetRoleCredentials       GET  https://portal.sso.<region>.amazonaws.com/federation/credentials
//
// Step 5 gives short-lived role credentials for the profile's account and
// role; they are kept in memory only. The SSO access token (step 4) and the
// client registration (step 1) are persisted per profile, encrypted with
// Windows DPAPI by the store main hands in (createFileStore below), so a
// restart within the token's lifetime needs no new sign-in. Nothing here is
// ever logged, sent to the page, or given to an agent.
//
// Every host is built from a validated region, never taken from input, and the
// one URL AWS hands back (the verification page) is opened only when it is on
// AWS's device page for that region or the profile's own start URL host.
//
// No Electron. fetch, the clock, the waits and the store are passed in.
'use strict';

// The AWS commercial partition's regions, by shape. GovCloud and China are
// other partitions with other hosts, as the 'aws' cloud in src/portals.js is
// the commercial partition only.
const REGION = /^(us|eu|ap|ca|sa|me|af|il|mx)-[a-z]+-\d{1,2}$/;
const ACCOUNT = /^\d{12}$/;
// IAM's own rule for a role name (permission set roles are named the same way).
const ROLE = /^[\w+=,.@-]{1,64}$/;
// What a token or registration may be within its expiry before it is treated
// as expired: a request made with it must not fail half way.
const EXPIRY_MARGIN_MS = 5 * 60 * 1000;
// Device authorization must be approved within AWS's own expiresIn; this caps
// it in case AWS sends something unreasonable.
const MAX_WAIT_MS = 15 * 60 * 1000;
const CLIENT_NAME = 'Microsoft Dev Console';

// The access portal start URL, checked and normalized to https://<host>/start,
// or null. Identity Center's start URLs are on awsapps.com (a d-xxxxxxxxxx or
// a chosen alias); anything else, a port, user info or another scheme is
// refused, because the URL is sent to AWS as the instance to sign in to and
// its host may be the verification page main opens.
function checkStartUrl(value) {
  let u;
  try { u = new URL(String(value || '').trim()); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase();
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.awsapps\.com$/.test(host)) return null;
  if (!/^\/start\/?$/i.test(u.pathname) && u.pathname !== '/') return null;
  return `https://${host}/start`;
}

// A profile's Identity Center settings, from the fields Edit profile saves:
// awsStartUrl, awsSsoRegion, awsAccountId, awsRoleName. Returns
// { ok: true, value } or { ok: false, missing: [field names] }.
function settingsOf(profile) {
  const p = profile && typeof profile === 'object' ? profile : {};
  const value = {
    startUrl: checkStartUrl(p.awsStartUrl),
    region: REGION.test(String(p.awsSsoRegion || '')) ? p.awsSsoRegion : null,
    accountId: ACCOUNT.test(String(p.awsAccountId || '')) ? String(p.awsAccountId) : null,
    roleName: ROLE.test(String(p.awsRoleName || '')) ? p.awsRoleName : null,
  };
  const missing = Object.entries(value).filter(([, v]) => !v).map(([k]) => k);
  return missing.length ? { ok: false, missing } : { ok: true, value };
}

const oidcBase = (region) => `https://oidc.${region}.amazonaws.com`;
const portalBase = (region) => `https://portal.sso.${region}.amazonaws.com`;

// Whether the verification page AWS names may be opened: https, and exactly
// AWS's device page for the profile's region (device.sso.<region>.amazonaws.com)
// or the profile's own start URL host. Not "anything under amazonaws.com":
// that includes hosts customers control (an S3 bucket's), and the page opens
// in the profile's partition, beside its portal cookies.
function verificationAllowed(uri, startUrl, region) {
  let u;
  try { u = new URL(String(uri)); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
  const host = u.hostname.toLowerCase();
  let own = '';
  try { own = new URL(startUrl).hostname.toLowerCase(); } catch { /* no start URL host */ }
  const device = REGION.test(String(region || '')) ? `device.sso.${region}.amazonaws.com` : '';
  return (!!own && host === own) || (!!device && host === device);
}

// A sign-in failure with a code the page words: settings, cancelled, denied,
// expired, timeout, busy, signedOut, verification, aws (AWS refused, its error
// code kept), network. The message is fixed text plus, for 'aws', AWS's own error code,
// never a token or a response body.
function ssoError(code, message, awsCode) {
  const e = new Error(message);
  e.code = code;
  if (awsCode) e.awsCode = awsCode;
  return e;
}

const MESSAGES = {
  settings: 'This profile needs its AWS access portal start URL, region, account ID and role name. Set them in Edit profile.',
  cancelled: 'The AWS sign-in was cancelled.',
  denied: 'The AWS sign-in was declined on the verification page.',
  expired: 'The AWS sign-in code expired before it was approved. Sign in again.',
  timeout: 'The AWS sign-in took too long. Sign in again.',
  busy: 'An AWS sign-in for this profile is already open.',
  signedOut: 'This profile is not signed in to AWS. Use Sign in to AWS in the profile menu.',
  verification: 'AWS named a verification page that is not on an AWS address, so it was not opened.',
  network: 'AWS could not be reached.',
  aws: 'AWS refused the request',
};

// How long one request to AWS may take. Without a bound, a request that never
// returns held a sign-in open (the profile stuck on "Signing in") or a sign-out
// waiting, whatever the operator did.
const REQUEST_TIMEOUT_MS = 30 * 1000;

// One JSON request. Returns { status, json }. Throws 'cancelled' when signal
// aborted it (the operator closed the page or signed out), 'network' when it
// failed or ran past REQUEST_TIMEOUT_MS. A body that is not JSON is an empty
// object.
async function request(fetchFn, method, url, { body, headers, signal, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let res;
  let json = {};
  try {
    res = await fetchFn(url, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(headers || {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: combined,
    });
    try { json = await res.json(); } catch { json = {}; }
  } catch {
    if (signal && signal.aborted) throw ssoError('cancelled', MESSAGES.cancelled);
    throw ssoError('network', MESSAGES.network);
  }
  return { status: res.status, json: json && typeof json === 'object' ? json : {} };
}

// AWS's error code from an error response: the OAuth-style "error" of SSO
// OIDC, or the "__type"/x-amzn style of the portal. Only the code's own
// characters are kept.
function awsErrorCode(json) {
  const raw = String((json && (json.error || json.__type || json.code)) || '');
  return raw.split('#').pop().replace(/[^\w.-]/g, '').slice(0, 64) || 'unknown';
}

class AwsSso {
  // fetch: the fetch function. now(): ms clock. sleep(ms, signal): a wait that
  // ends early, resolving false, when signal aborts. store: { load() -> {
  // profileId: record }, save(profileId, record) -> Promise, clear(profileId)
  // -> Promise }, records being { region, startUrl, accessToken, expiresAt,
  // client: { clientId, clientSecret, expiresAt } }.
  constructor({ fetch, now = () => Date.now(), sleep, store }) {
    this.fetch = fetch;
    this.now = now;
    this.sleep = sleep || ((ms, signal) => new Promise((resolve) => {
      if (signal && signal.aborted) return resolve(false);
      const t = setTimeout(() => resolve(true), ms);
      if (signal) signal.addEventListener('abort', () => { clearTimeout(t); resolve(false); }, { once: true });
    }));
    this.store = store;
    this.records = {};
    this.creds = new Map(); // profileId -> { key, value: role credentials }
    this.inFlight = new Map(); // profileId -> AbortController of the open sign-in
    // Profiles signed in or out since startup. load() runs behind the window,
    // and what it read from disk is older than anything done since, so it
    // never puts back a record for one of these.
    this.touched = new Set();
  }

  // Reads the persisted records once, at startup, under anything already done.
  async load() {
    let all = {};
    try { all = (await this.store.load()) || {}; } catch { all = {}; }
    for (const [id, rec] of Object.entries(all)) {
      if (!this.touched.has(id) && !Object.prototype.hasOwnProperty.call(this.records, id)) this.records[id] = rec;
    }
  }

  // What the profile menu shows. 'not-configured' (settings missing),
  // 'signed-out', 'signing-in', 'signed-in' (with expiresAt), or 'expired'.
  // A token for another start URL or region than the profile now has counts as
  // signed out: the settings changed under it.
  status(profile) {
    if (!profile) return { state: 'signed-out' };
    if (this.inFlight.has(profile.id)) return { state: 'signing-in' };
    const s = settingsOf(profile);
    if (!s.ok) return { state: 'not-configured', missing: s.missing };
    const rec = this._record(profile.id, s.value);
    if (!rec) return { state: 'signed-out' };
    if (this.now() >= rec.expiresAt - EXPIRY_MARGIN_MS) return { state: 'expired', expiresAt: rec.expiresAt };
    return { state: 'signed-in', expiresAt: rec.expiresAt };
  }

  // The record for this profile, only while it was made for these settings.
  _record(profileId, settings) {
    const rec = Object.prototype.hasOwnProperty.call(this.records, profileId) ? this.records[profileId] : null;
    if (!rec || rec.startUrl !== settings.startUrl || rec.region !== settings.region) return null;
    return rec;
  }

  // A client registration for the region, reused while it is valid.
  async _client(profileId, settings, signal) {
    const old = this._record(profileId, settings);
    if (old && old.client && this.now() < old.client.expiresAt - EXPIRY_MARGIN_MS) return old.client;
    const r = await request(this.fetch, 'POST', `${oidcBase(settings.region)}/client/register`, {
      body: { clientName: CLIENT_NAME, clientType: 'public', scopes: ['sso:account:access'] },
      signal,
    });
    if (r.status !== 200 || !r.json.clientId || !r.json.clientSecret) throw ssoError('aws', `${MESSAGES.aws} (${awsErrorCode(r.json)}).`, awsErrorCode(r.json));
    return {
      clientId: String(r.json.clientId),
      clientSecret: String(r.json.clientSecret),
      // clientSecretExpiresAt is in seconds since the epoch.
      expiresAt: Number(r.json.clientSecretExpiresAt) * 1000 || this.now() + 24 * 3600 * 1000,
    };
  }

  // Signs the profile in. openVerification(uri) opens AWS's page for the
  // operator and returns { closed: Promise, close() }; closing it cancels.
  // Resolves { ok: true, expiresAt, persisted }, persisted false when the token
  // could not be saved and will not survive a restart, or throws an ssoError.
  // One at a time per profile.
  async signIn(profile, { openVerification }) {
    const s = settingsOf(profile);
    if (!s.ok) throw ssoError('settings', MESSAGES.settings);
    if (this.inFlight.has(profile.id)) throw ssoError('busy', MESSAGES.busy);
    const ctl = new AbortController();
    this.inFlight.set(profile.id, ctl);
    let page = null;
    try {
      const settings = s.value;
      const client = await this._client(profile.id, settings, ctl.signal);
      const start = await request(this.fetch, 'POST', `${oidcBase(settings.region)}/device_authorization`, {
        body: { clientId: client.clientId, clientSecret: client.clientSecret, startUrl: settings.startUrl },
        signal: ctl.signal,
      });
      if (start.status !== 200 || !start.json.deviceCode) throw ssoError('aws', `${MESSAGES.aws} (${awsErrorCode(start.json)}).`, awsErrorCode(start.json));
      const uri = start.json.verificationUriComplete || start.json.verificationUri;
      if (!verificationAllowed(uri, settings.startUrl, settings.region)) throw ssoError('verification', MESSAGES.verification);
      page = openVerification(uri);
      if (page && page.closed && typeof page.closed.then === 'function') page.closed.then(() => ctl.abort(), () => ctl.abort());
      const deadline = this.now() + Math.min(MAX_WAIT_MS, (Number(start.json.expiresIn) || 600) * 1000);
      let interval = Math.max(1, Number(start.json.interval) || 5) * 1000;
      for (;;) {
        if (!(await this.sleep(interval, ctl.signal))) throw ssoError('cancelled', MESSAGES.cancelled);
        if (this.now() > deadline) throw ssoError('timeout', MESSAGES.timeout);
        const t = await request(this.fetch, 'POST', `${oidcBase(settings.region)}/token`, {
          body: {
            clientId: client.clientId,
            clientSecret: client.clientSecret,
            grantType: 'urn:ietf:params:oauth:grant-type:device_code',
            deviceCode: start.json.deviceCode,
          },
          signal: ctl.signal,
        });
        if (ctl.signal.aborted) throw ssoError('cancelled', MESSAGES.cancelled);
        if (t.status === 200 && t.json.accessToken) {
          const record = {
            region: settings.region,
            startUrl: settings.startUrl,
            accessToken: String(t.json.accessToken),
            expiresAt: this.now() + (Number(t.json.expiresIn) || 3600) * 1000,
            client,
          };
          this.records[profile.id] = record;
          this.touched.add(profile.id);
          this.creds.delete(profile.id);
          // A token that could not be saved (Windows encryption unavailable)
          // still serves this run; the operator is told it will not survive
          // a restart, rather than told the sign-in failed.
          let persisted = true;
          try { await this.store.save(profile.id, record); } catch { persisted = false; }
          return { ok: true, expiresAt: record.expiresAt, persisted };
        }
        const code = awsErrorCode(t.json);
        if (code === 'authorization_pending' || code === 'AuthorizationPendingException') continue;
        if (code === 'slow_down' || code === 'SlowDownException') { interval += 5000; continue; }
        if (code === 'access_denied' || code === 'AccessDeniedException') throw ssoError('denied', MESSAGES.denied);
        if (code === 'expired_token' || code === 'ExpiredTokenException') throw ssoError('expired', MESSAGES.expired);
        throw ssoError('aws', `${MESSAGES.aws} (${code}).`, code);
      }
    } finally {
      this.inFlight.delete(profile.id);
      try { if (page && typeof page.close === 'function') page.close(); } catch { /* already closed */ }
    }
  }

  // Cancels an open sign-in for the profile, if there is one.
  cancel(profileId) {
    const ctl = this.inFlight.get(profileId);
    if (ctl) ctl.abort();
  }

  // Short-lived role credentials for the profile's account and role:
  // { accessKeyId, secretAccessKey, sessionToken, expiration } (ms). Reused
  // until near expiry; asked for again when the account or role changes.
  // Throws 'signed-out' without a valid token for the profile's settings.
  async credentials(profile) {
    const s = settingsOf(profile);
    if (!s.ok) throw ssoError('settings', MESSAGES.settings);
    const rec = this._record(profile.id, s.value);
    if (!rec || this.now() >= rec.expiresAt - EXPIRY_MARGIN_MS) throw ssoError('signedOut', MESSAGES.signedOut);
    const key = `${s.value.accountId}/${s.value.roleName}/${rec.expiresAt}`;
    const held = this.creds.get(profile.id);
    if (held && held.key === key && this.now() < held.value.expiration - EXPIRY_MARGIN_MS) return held.value;
    const qs = new URLSearchParams({ account_id: s.value.accountId, role_name: s.value.roleName }).toString();
    const r = await request(this.fetch, 'GET', `${portalBase(s.value.region)}/federation/credentials?${qs}`, {
      headers: { 'x-amz-sso_bearer_token': rec.accessToken },
    });
    const rc = r.json && r.json.roleCredentials;
    if (r.status === 401) throw ssoError('signedOut', MESSAGES.signedOut);
    if (r.status !== 200 || !rc || !rc.accessKeyId) throw ssoError('aws', `${MESSAGES.aws} (${awsErrorCode(r.json)}).`, awsErrorCode(r.json));
    const value = {
      accessKeyId: String(rc.accessKeyId),
      secretAccessKey: String(rc.secretAccessKey),
      sessionToken: String(rc.sessionToken),
      expiration: Number(rc.expiration) || this.now() + 3600 * 1000,
    };
    this.creds.set(profile.id, { key, value });
    return value;
  }

  // Signs the profile out: an open sign-in is cancelled, the record and any
  // role credentials are dropped, the saved record is cleared from disk, and
  // only then is AWS asked to end the token (best effort, briefly). Disk first:
  // a logout that hangs, or an app that quits meanwhile, must not leave the
  // token on disk to sign the profile back in at the next launch, which would
  // also break the delete dialog's promise.
  async signOut(profileId) {
    this.cancel(profileId);
    const rec = Object.prototype.hasOwnProperty.call(this.records, profileId) ? this.records[profileId] : null;
    delete this.records[profileId];
    this.touched.add(profileId);
    this.creds.delete(profileId);
    try { await this.store.clear(profileId); } catch { /* the in-memory record is gone either way */ }
    if (rec && REGION.test(String(rec.region || ''))) {
      try {
        await request(this.fetch, 'POST', `${portalBase(rec.region)}/logout`, { headers: { 'x-amz-sso_bearer_token': rec.accessToken }, timeoutMs: 10 * 1000 });
      } catch { /* forgotten here whatever AWS answered */ }
    }
  }
}

// The persisted records, one file of { profileId: base64 DPAPI ciphertext of
// the record's JSON }, under userData (never the data folder, which can sit in
// OneDrive). box is secret-box.js's { encrypt, decrypt }; write(file, text)
// writes atomically. A record that does not decrypt is dropped, as a signed-out
// profile, rather than failing the others.
function createFileStore({ file, box, fs, write }) {
  const readAll = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };
  let chain = Promise.resolve();
  // Writes are queued, so two saves can never interleave a read and a write.
  // Each caller gets its own operation's outcome (a save that could not be
  // encrypted rejects), while the queue itself carries on past a failure.
  const update = (fn) => {
    const op = chain.then(async () => {
      const all = readAll();
      await fn(all);
      write(file, JSON.stringify(all));
    });
    chain = op.catch(() => {});
    return op;
  };
  return {
    async load() {
      const out = {};
      for (const [id, enc] of Object.entries(readAll())) {
        try { out[id] = JSON.parse((await box.decrypt(enc)).value); } catch { /* unreadable: treated as signed out */ }
      }
      return out;
    },
    save(profileId, record) {
      return update(async (all) => { all[profileId] = await box.encrypt(JSON.stringify(record)); });
    },
    clear(profileId) {
      return update(async (all) => { delete all[profileId]; });
    },
  };
}

module.exports = { AwsSso, createFileStore, checkStartUrl, settingsOf, verificationAllowed, REGION, ACCOUNT, ROLE, MESSAGES };
