// AWS IAM Identity Center sign-in (src/aws-sso.js), against a fake AWS: the
// settings it accepts, the device flow, the hosts it will talk to and open,
// role credentials, sign-out, and the encrypted per-profile store. Every
// token and key here is a made-up placeholder.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { AwsSso, createFileStore, checkStartUrl, settingsOf, verificationAllowed } = require('../../src/aws-sso');

const PROFILE = {
  id: 'pa', cloud: 'aws',
  awsStartUrl: 'https://contoso.awsapps.com/start', awsSsoRegion: 'us-east-1', awsAccountId: '123456789012', awsRoleName: 'ReadOnly',
};

// A fake AWS. routes: { 'METHOD url-without-query': (req) => [status, json] }.
// Records every call as { method, url, body, headers }.
function fakeAws(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    const call = { method: init.method, url, body: init.body ? JSON.parse(init.body) : null, headers: init.headers || {} };
    calls.push(call);
    const key = `${init.method} ${url.split('?')[0]}`;
    const route = routes[key];
    if (!route) throw new Error('no route for ' + key);
    const [status, json] = route(call);
    return { status, json: async () => json };
  };
  return { fetch, calls };
}

function memStore() {
  const saved = {};
  return { saved, load: async () => ({ ...saved }), save: async (id, r) => { saved[id] = r; }, clear: async (id) => { delete saved[id]; } };
}

const OIDC = 'https://oidc.us-east-1.amazonaws.com';
const PORTAL = 'https://portal.sso.us-east-1.amazonaws.com';

function happyRoutes(clock, { pending = 1 } = {}) {
  let polls = 0;
  return {
    [`POST ${OIDC}/client/register`]: () => [200, { clientId: 'cid', clientSecret: 'csecret', clientSecretExpiresAt: Math.floor(clock.t / 1000) + 90 * 86400 }],
    [`POST ${OIDC}/device_authorization`]: () => [200, { deviceCode: 'dcode', userCode: 'ABCD-EFGH', verificationUriComplete: 'https://device.sso.us-east-1.amazonaws.com/?user_code=ABCD-EFGH', expiresIn: 600, interval: 1 }],
    [`POST ${OIDC}/token`]: () => (polls++ < pending ? [400, { error: 'authorization_pending' }] : [200, { accessToken: 'atoken', expiresIn: 8 * 3600 }]),
    [`GET ${PORTAL}/federation/credentials`]: () => [200, { roleCredentials: { accessKeyId: 'ASIAPLACEHOLDER', secretAccessKey: 'skey', sessionToken: 'stoken', expiration: clock.t + 3600 * 1000 } }],
    [`POST ${PORTAL}/logout`]: () => [200, {}],
  };
}

function clockAndSleep() {
  const clock = { t: Date.UTC(2026, 11, 14, 12) };
  const sleep = async (ms, signal) => { if (signal && signal.aborted) return false; clock.t += ms; return true; };
  return { clock, sleep, now: () => clock.t };
}

test('only an awsapps.com start URL, a commercial region, a 12-digit account and an IAM role name are accepted', () => {
  assert.equal(checkStartUrl('https://contoso.awsapps.com/start'), 'https://contoso.awsapps.com/start');
  assert.equal(checkStartUrl('https://d-1234567890.awsapps.com/start/'), 'https://d-1234567890.awsapps.com/start');
  assert.equal(checkStartUrl('https://contoso.awsapps.com'), 'https://contoso.awsapps.com/start');
  for (const bad of ['http://contoso.awsapps.com/start', 'https://evil.example/start', 'https://contoso.awsapps.com.evil.example/start',
    'https://user:pw@contoso.awsapps.com/start', 'https://contoso.awsapps.com:8443/start', 'https://contoso.awsapps.com/other', 'javascript:alert(1)', '']) {
    assert.equal(checkStartUrl(bad), null, bad);
  }
  assert.equal(settingsOf(PROFILE).ok, true);
  const bad = settingsOf({ ...PROFILE, awsSsoRegion: 'us-gov-west-1', awsAccountId: '1234', awsRoleName: 'a b' });
  assert.deepEqual(bad.missing.sort(), ['accountId', 'region', 'roleName']);
  assert.equal(settingsOf({ ...PROFILE, awsSsoRegion: 'evil.example/x' }).ok, false);
});

test('the verification page is opened only on AWS\'s device page for the region or the profile\'s own start URL host', () => {
  const start = 'https://contoso.awsapps.com/start';
  assert.equal(verificationAllowed('https://device.sso.us-east-1.amazonaws.com/?user_code=X', start, 'us-east-1'), true);
  assert.equal(verificationAllowed('https://contoso.awsapps.com/start/#/device?user_code=X', start, 'us-east-1'), true);
  for (const bad of ['http://device.sso.us-east-1.amazonaws.com/', 'https://evil.example/', 'https://amazonaws.com.evil.example/', 'file:///C:/x',
    'https://u:p@device.sso.us-east-1.amazonaws.com/', 'https://attacker-bucket.s3.amazonaws.com/login.html', 'https://device.sso.eu-west-1.amazonaws.com/',
    'https://fabrikam.awsapps.com/start', 'https://device.sso.us-east-1.amazonaws.com:8443/']) {
    assert.equal(verificationAllowed(bad, start, 'us-east-1'), false, bad);
  }
});

test('a sign-in registers, asks for a device code, opens AWS\'s page, polls, and keeps the token per profile', async () => {
  const { clock, sleep, now } = clockAndSleep();
  const aws = fakeAws(happyRoutes(clock, { pending: 2 }));
  const store = memStore();
  const sso = new AwsSso({ fetch: aws.fetch, now, sleep, store });
  const opened = [];
  let closed = 0;
  const r = await sso.signIn(PROFILE, { openVerification: (uri) => { opened.push(uri); return { closed: new Promise(() => {}), close: () => { closed++; } }; } });
  assert.equal(r.ok, true);
  assert.equal(r.persisted, true);
  assert.deepEqual(opened, ['https://device.sso.us-east-1.amazonaws.com/?user_code=ABCD-EFGH']);
  assert.equal(closed, 1, 'the page closes once signed in');
  // Only AWS's own hosts for the validated region were called.
  assert.ok(aws.calls.every((c) => c.url.startsWith(OIDC) || c.url.startsWith(PORTAL)));
  const dev = aws.calls.find((c) => c.url.endsWith('/device_authorization'));
  assert.equal(dev.body.startUrl, 'https://contoso.awsapps.com/start');
  assert.equal(aws.calls.filter((c) => c.url.endsWith('/token')).length, 3);
  assert.equal(store.saved.pa.accessToken, 'atoken');
  assert.equal(sso.status(PROFILE).state, 'signed-in');
  // Another profile has nothing.
  assert.equal(sso.status({ ...PROFILE, id: 'pb' }).state, 'signed-out');
});

test('role credentials come from the portal with the profile\'s token, account and role, and are reused', async () => {
  const { clock, sleep, now } = clockAndSleep();
  const aws = fakeAws(happyRoutes(clock, { pending: 0 }));
  const sso = new AwsSso({ fetch: aws.fetch, now, sleep, store: memStore() });
  await assert.rejects(sso.credentials(PROFILE), (e) => e.code === 'signedOut');
  await sso.signIn(PROFILE, { openVerification: () => null });
  const c1 = await sso.credentials(PROFILE);
  assert.equal(c1.accessKeyId, 'ASIAPLACEHOLDER');
  const get = aws.calls.find((c) => c.url.includes('/federation/credentials'));
  assert.match(get.url, /account_id=123456789012/);
  assert.match(get.url, /role_name=ReadOnly/);
  assert.equal(get.headers['x-amz-sso_bearer_token'], 'atoken');
  await sso.credentials(PROFILE);
  assert.equal(aws.calls.filter((c) => c.url.includes('/federation/credentials')).length, 1, 'reused');
  // Another role is asked for afresh.
  await sso.credentials({ ...PROFILE, awsRoleName: 'Admin' });
  assert.equal(aws.calls.filter((c) => c.url.includes('/federation/credentials')).length, 2);
});

test('changing the start URL or region signs the profile out; an expired token is expired', async () => {
  const { clock, sleep, now } = clockAndSleep();
  const sso = new AwsSso({ fetch: fakeAws(happyRoutes(clock, { pending: 0 })).fetch, now, sleep, store: memStore() });
  await sso.signIn(PROFILE, { openVerification: () => null });
  assert.equal(sso.status({ ...PROFILE, awsStartUrl: 'https://fabrikam.awsapps.com/start' }).state, 'signed-out');
  assert.equal(sso.status({ ...PROFILE, awsSsoRegion: 'eu-west-1' }).state, 'signed-out');
  await assert.rejects(sso.credentials({ ...PROFILE, awsSsoRegion: 'eu-west-1' }), (e) => e.code === 'signedOut');
  clock.t += 9 * 3600 * 1000;
  assert.equal(sso.status(PROFILE).state, 'expired');
  assert.equal(sso.status({ ...PROFILE, awsAccountId: '' }).state, 'not-configured');
});

test('declined, expired, cancelled, unsafe and concurrent sign-ins fail with their own codes', async () => {
  const { clock, sleep, now } = clockAndSleep();
  const deny = { ...happyRoutes(clock), [`POST ${OIDC}/token`]: () => [400, { error: 'access_denied' }] };
  await assert.rejects(new AwsSso({ fetch: fakeAws(deny).fetch, now, sleep, store: memStore() }).signIn(PROFILE, { openVerification: () => null }), (e) => e.code === 'denied');
  const exp = { ...happyRoutes(clock), [`POST ${OIDC}/token`]: () => [400, { error: 'expired_token' }] };
  await assert.rejects(new AwsSso({ fetch: fakeAws(exp).fetch, now, sleep, store: memStore() }).signIn(PROFILE, { openVerification: () => null }), (e) => e.code === 'expired');
  // AWS naming a page off its hosts: nothing is opened.
  const evil = { ...happyRoutes(clock), [`POST ${OIDC}/device_authorization`]: () => [200, { deviceCode: 'd', verificationUriComplete: 'https://evil.example/phish', expiresIn: 600, interval: 1 }] };
  let opened = false;
  await assert.rejects(new AwsSso({ fetch: fakeAws(evil).fetch, now, sleep, store: memStore() }).signIn(PROFILE, { openVerification: () => { opened = true; } }), (e) => e.code === 'verification');
  assert.equal(opened, false);
  // The operator closing the page cancels the sign-in.
  const pending = { ...happyRoutes(clock, { pending: 1000 }) };
  const sso = new AwsSso({ fetch: fakeAws(pending).fetch, now, sleep: (ms, signal) => new Promise((resolve) => { if (signal.aborted) return resolve(false); signal.addEventListener('abort', () => resolve(false), { once: true }); setImmediate(() => resolve(true)); }), store: memStore() });
  let closePage;
  const run = sso.signIn(PROFILE, { openVerification: () => ({ closed: new Promise((r) => { closePage = r; }), close() {} }) });
  await new Promise((r) => setImmediate(r));
  await assert.rejects(sso.signIn(PROFILE, { openVerification: () => null }), (e) => e.code === 'busy');
  assert.equal(sso.status(PROFILE).state, 'signing-in');
  closePage();
  await assert.rejects(run, (e) => e.code === 'cancelled');
  assert.equal(sso.status(PROFILE).state, 'signed-out');
  await assert.rejects(new AwsSso({ fetch: fakeAws({}).fetch, now, sleep, store: memStore() }).signIn({ ...PROFILE, awsRoleName: '' }, { openVerification: () => null }), (e) => e.code === 'settings');
});

test('error messages carry AWS\'s error code and never a token or a response body', async () => {
  const { clock, sleep, now } = clockAndSleep();
  const routes = { ...happyRoutes(clock), [`POST ${OIDC}/client/register`]: () => [400, { error: 'invalid_request<script>', error_description: 'secret-looking text atoken' }] };
  await assert.rejects(new AwsSso({ fetch: fakeAws(routes).fetch, now, sleep, store: memStore() }).signIn(PROFILE, { openVerification: () => null }), (e) => {
    assert.equal(e.code, 'aws');
    assert.equal(e.awsCode, 'invalid_requestscript');
    assert.doesNotMatch(e.message, /atoken|secret-looking|</);
    return true;
  });
});

test('sign-out ends the token at AWS and forgets it, even when AWS cannot be reached', async () => {
  const { clock, sleep, now } = clockAndSleep();
  const aws = fakeAws(happyRoutes(clock, { pending: 0 }));
  const store = memStore();
  const sso = new AwsSso({ fetch: aws.fetch, now, sleep, store });
  await sso.signIn(PROFILE, { openVerification: () => null });
  await sso.signOut('pa');
  const logout = aws.calls.find((c) => c.url.endsWith('/logout'));
  assert.equal(logout.headers['x-amz-sso_bearer_token'], 'atoken');
  assert.equal(sso.status(PROFILE).state, 'signed-out');
  assert.equal('pa' in store.saved, false);
  await sso.signIn(PROFILE, { openVerification: () => null });
  sso.fetch = async () => { throw new Error('offline'); };
  await sso.signOut('pa');
  assert.equal(sso.status(PROFILE).state, 'signed-out');
});

test('the file store keeps each profile\'s record encrypted, and an unreadable one is dropped', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-awssso-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'aws-sso.json');
  const box = { encrypt: async (s) => Buffer.from('enc:' + s).toString('base64'), decrypt: async (b) => { const s = Buffer.from(b, 'base64').toString(); if (!s.startsWith('enc:')) throw new Error('bad'); return { value: s.slice(4) }; } };
  const store = createFileStore({ file, box, fs, write: (f, text) => fs.writeFileSync(f, text) });
  await store.save('pa', { accessToken: 'atoken', region: 'us-east-1' });
  await store.save('pb', { accessToken: 'btoken', region: 'eu-west-1' });
  const raw = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(raw, /atoken|btoken/, 'no token in plain text');
  const onDisk = JSON.parse(raw);
  onDisk.pb = 'not-ciphertext';
  fs.writeFileSync(file, JSON.stringify(onDisk));
  const loaded = await store.load();
  assert.equal(loaded.pa.accessToken, 'atoken');
  assert.equal('pb' in loaded, false);
  await store.clear('pa');
  assert.equal('pa' in JSON.parse(fs.readFileSync(file, 'utf8')), false);
  // A save that cannot be encrypted rejects, and the queue carries on.
  const failing = createFileStore({ file, box: { ...box, encrypt: async () => { throw new Error('unavailable'); } }, fs, write: (f, text) => fs.writeFileSync(f, text) });
  await assert.rejects(failing.save('pc', { accessToken: 'x' }));
  await failing.clear('pb');
});

test('a sign-in or sign-out made while startup is still loading is not undone by it', async () => {
  const { clock, sleep, now } = clockAndSleep();
  let release;
  const gate = new Promise((r) => { release = r; });
  const store = { ...memStore(), load: async () => { await gate; return { pa: { region: 'us-east-1', startUrl: PROFILE.awsStartUrl, accessToken: 'stale', expiresAt: clock.t + 3600e3 } }; } };
  const sso = new AwsSso({ fetch: fakeAws(happyRoutes(clock, { pending: 0 })).fetch, now, sleep, store });
  const loading = sso.load();
  await sso.signOut('pa');
  release();
  await loading;
  assert.equal(sso.status(PROFILE).state, 'signed-out', 'the stale record is not put back');
});

test('a hung AWS request is cut off, and sign-out clears the disk before asking AWS', async () => {
  const { clock, sleep, now } = clockAndSleep();
  // A fetch that never answers, except by honouring its abort signal.
  const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  const routes = happyRoutes(clock, { pending: 0 });
  const hungToken = async (url, init) => (url.endsWith('/token') ? hang(url, init) : fakeAws(routes).fetch(url, init));
  const sso = new AwsSso({ fetch: hungToken, now, sleep, store: memStore() });
  let closePage;
  const run = sso.signIn(PROFILE, { openVerification: () => ({ closed: new Promise((r) => { closePage = r; }), close() {} }) });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sso.status(PROFILE).state, 'signing-in');
  closePage();
  await assert.rejects(run, (e) => e.code === 'cancelled');
  assert.equal(sso.status(PROFILE).state, 'signed-out', 'not stuck signing in');
  // Sign-out: the store is cleared even though logout never answers.
  const store = memStore();
  const sso2 = new AwsSso({ fetch: fakeAws(routes).fetch, now, sleep, store });
  await sso2.signIn(PROFILE, { openVerification: () => null });
  assert.ok(store.saved.pa);
  let clearedBeforeLogout = null;
  sso2.fetch = (url, init) => { clearedBeforeLogout = !('pa' in store.saved); return hang(url, init); };
  const out = sso2.signOut('pa');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(clearedBeforeLogout, true);
  assert.equal('pa' in store.saved, false);
  assert.equal(sso2.status(PROFILE).state, 'signed-out');
  // The logout's own timeout ends it; not awaited here for its 10 seconds.
  out.catch(() => {});
});
