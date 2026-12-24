// Secrets at rest through safeStorage's async API (src/secret-box.js), and the
// three places that keep them: saved passwords (src/vault.js), Microsoft
// refresh tokens (src/graph-auth.js) and Custom API keys (src/custom-apis.js).
// Moving to the async API opened gaps the sync one could not have: an encrypt
// that finishes after a later change, a decrypt that finds the entry replaced.
// These pin the rule for each: the operator's last action is what is kept, and
// a cleared secret never comes back.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// graph-auth requires electron for BrowserWindow; nothing here opens one. Every
// box below is passed in, so the stub's safeStorage is never used.
const electronPath = require.resolve('electron');
if (!require.cache[electronPath]) {
  require.cache[electronPath] = { id: electronPath, filename: electronPath, loaded: true, exports: { BrowserWindow: class {}, safeStorage: {} } };
}

const { createSecretBox } = require('../../src/secret-box');
const { Vault } = require('../../src/vault');
const { GraphAuth } = require('../../src/graph-auth');
const customApis = require('../../src/custom-apis');

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-sb-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A stand-in for Electron's async safeStorage. "Encryption" is a reversible
// prefix; hold() makes the next encrypts wait until released, so a test can
// put another change between an encrypt's start and its end.
function fakeSafeStorage({ available = true, rotate = false } = {}) {
  const held = [];
  let holding = false;
  return {
    hold() { holding = true; },
    release() { holding = false; while (held.length) held.shift()(); },
    isAsyncEncryptionAvailable: async () => available,
    // A real secret store, so the box works when these tests run on Linux
    // (src/secret-box.js STRONG_LINUX; tests/unit/secret-box-linux.test.js has the weak ones).
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (s) => {
      if (holding) await new Promise((r) => held.push(r));
      return Buffer.from('enc:' + s);
    },
    decryptStringAsync: async (b) => {
      const s = b.toString();
      if (!s.startsWith('enc:')) throw new Error('bad');
      return { result: s.slice(4), shouldReEncrypt: rotate };
    },
  };
}
const sealed = (s) => Buffer.from('enc:' + s).toString('base64');
const settle = () => new Promise((r) => setImmediate(r));

test('the box round-trips through base64, and refuses to encrypt on a PC that cannot', async () => {
  const box = createSecretBox(fakeSafeStorage());
  const enc = await box.encrypt('pw');
  assert.equal(enc, sealed('pw'));
  assert.deepEqual(await box.decrypt(enc), { value: 'pw', reEncrypt: false });
  await assert.rejects(box.decrypt(Buffer.from('other').toString('base64')));

  const none = createSecretBox(fakeSafeStorage({ available: false }));
  assert.equal(await none.available(), false);
  await assert.rejects(none.encrypt('pw'), /unavailable/);
});

test('vault: a password reads back, and a clear during its encrypt wins', async (t) => {
  const ss = fakeSafeStorage();
  const vault = new Vault(tmp(t), { box: createSecretBox(ss) });
  assert.equal(await vault.setPassword('p1', 'one'), true);
  assert.equal(await vault.getPassword('p1'), 'one');
  assert.equal(vault.creds.p1.secret, sealed('one'));

  ss.hold();
  const pending = vault.setPassword('p1', 'two');
  await settle();
  vault.clear('p1');
  ss.release();
  assert.equal(await pending, false);
  assert.equal(vault.hasPassword('p1'), false, 'the cleared password came back');
});

test('vault: two saves in a row keep the second, even if the first finishes last', async (t) => {
  const ss = fakeSafeStorage();
  const vault = new Vault(tmp(t), { box: createSecretBox(ss) });
  ss.hold();
  const first = vault.setPassword('p1', 'old');
  await settle();
  ss.release();
  const second = vault.setPassword('p1', 'new');
  assert.equal(await second, true);
  assert.equal(await first, false);
  assert.equal(await vault.getPassword('p1'), 'new');
});

test('vault: a rotated key stores the same password again; an unreadable one is announced', async (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'flightdeck-vault.json'), JSON.stringify({ version: 1, creds: { p1: { secret: sealed('pw') }, p2: { secret: Buffer.from('lost').toString('base64') } } }));
  const ss = fakeSafeStorage({ rotate: true });
  const vault = new Vault(dir, { box: createSecretBox(ss) });
  ss.encryptStringAsync = async (s) => Buffer.from('enc:' + s + ':v2');
  ss.decryptStringAsync = async (b) => {
    const s = b.toString();
    if (!s.startsWith('enc:')) throw new Error('bad');
    return { result: s.slice(4).replace(/:v2$/, ''), shouldReEncrypt: !s.endsWith(':v2') };
  };
  assert.equal(await vault.getPassword('p1'), 'pw');
  await settle();
  assert.equal(vault.creds.p1.secret, Buffer.from('enc:pw:v2').toString('base64'));
  assert.equal(await vault.getPassword('p1'), 'pw');

  const told = [];
  vault.onUnreadable = (id) => told.push(id);
  assert.equal(vault.unreadable('p2'), false, 'not known yet, so not shown');
  await settle();
  assert.deepEqual(told, ['p2']);
  assert.equal(vault.unreadable('p2'), true);
  assert.equal(vault.unreadable('p1'), false);
});

test('tokens: the file stays encrypted, decrypts on use, and drops an entry that will not decrypt', async (t) => {
  const dir = tmp(t);
  const persistPath = path.join(dir, 'tokens.json');
  fs.writeFileSync(persistPath, JSON.stringify({ 'pA:graph:x': sealed('rtA'), 'pB:graph:x': Buffer.from('lost').toString('base64') }));
  const auth = new GraphAuth({ persistPath, box: createSecretBox(fakeSafeStorage()) });
  assert.deepEqual(Object.keys(auth.persisted).sort(), ['pA:graph:x', 'pB:graph:x']);
  assert.equal(auth.persisted['pA:graph:x'], sealed('rtA'), 'held encrypted, as on disk');

  assert.equal(await auth._persistedToken('pA:graph:x'), 'rtA');
  assert.equal(await auth._persistedToken('pB:graph:x'), null);
  assert.deepEqual(JSON.parse(fs.readFileSync(persistPath, 'utf8')), { 'pA:graph:x': sealed('rtA') });
});

test('tokens: a new refresh token is written encrypted; a clear during the encrypt keeps it off disk', async (t) => {
  const dir = tmp(t);
  const persistPath = path.join(dir, 'tokens.json');
  const ss = fakeSafeStorage();
  const auth = new GraphAuth({ persistPath, box: createSecretBox(ss) });
  const profile = { id: 'pA', cloud: 'commercial' };
  const key = auth._key('pA', 'graph');

  auth._store(profile, 'graph', { access_token: 'at', refresh_token: 'rt1', expires_in: 3600 }, auth._generation(key));
  await settle();
  assert.deepEqual(JSON.parse(fs.readFileSync(persistPath, 'utf8')), { [key]: sealed('rt1') });
  assert.ok(!fs.readFileSync(persistPath, 'utf8').includes('"rt1"'), 'plaintext token on disk');

  ss.hold();
  auth._store(profile, 'graph', { access_token: 'at2', refresh_token: 'rt2', expires_in: 3600 }, auth._generation(key));
  auth.clear('pA');
  ss.release();
  await settle();
  assert.deepEqual(JSON.parse(fs.readFileSync(persistPath, 'utf8')), {});
  assert.equal(auth.plain.has(key), false);
  assert.equal(await auth._persistedToken(key), null, 'the cleared token came back');
});

test('custom API keys: read asynchronously; one that will not decrypt is unreadable, not missing', async () => {
  const data = {};
  const saved = customApis.save(data, 'p1', { name: 'Local', baseUrl: 'http://localhost:1234/v1', model: 'm', apiKey: '  sk-test  ' }, (plain) => sealed(plain));
  assert.ok(!saved.error, saved.error);
  assert.equal(customApis.keyText({ apiKey: '  sk-test  ' }), 'sk-test', 'main encrypts the text save reads');
  const id = customApis.ensure(data)[0].id;

  const box = createSecretBox(fakeSafeStorage());
  const good = await customApis.credentialsById(data, id, async (enc) => (await box.decrypt(enc)).value);
  assert.equal(good.apiKey, 'sk-test');
  assert.equal(good.keyUnreadable, false);

  const bad = await customApis.credentialsById(data, id, async () => { throw new Error('bad'); });
  assert.equal(bad.apiKey, '');
  assert.equal(bad.keyUnreadable, true);
});

// The review of the 3.7.29 move: a PC that cannot decrypt right now is not a
// secret that will never read, and a failed save must not cancel a good one.

test('the box initializes the encryptor before a decrypt, and says when it cannot', async () => {
  const { isUnavailable } = require('../../src/secret-box');
  const ss = fakeSafeStorage();
  let asked = 0;
  ss.isAsyncEncryptionAvailable = async () => { asked++; return true; };
  const box = createSecretBox(ss);
  assert.deepEqual(await box.decrypt(sealed('pw')), { value: 'pw', reEncrypt: false });
  assert.equal(asked, 1, 'decrypt ran before the availability check');

  const none = createSecretBox(fakeSafeStorage({ available: false }));
  const err = await none.decrypt(sealed('pw')).catch((e) => e);
  assert.ok(isUnavailable(err), 'an unavailable PC is told apart');
  const bad = await box.decrypt(Buffer.from('lost').toString('base64')).catch((e) => e);
  assert.ok(bad instanceof Error && !isUnavailable(bad), 'an unreadable secret is not "unavailable"');
});

test('tokens: a PC that cannot decrypt keeps the saved sign-in and fails as transient', async (t) => {
  const dir = tmp(t);
  const persistPath = path.join(dir, 'tokens.json');
  const file = { 'pA:graph:x': sealed('rtA') };
  fs.writeFileSync(persistPath, JSON.stringify(file));
  const ss = fakeSafeStorage();
  let up = false;
  ss.isAsyncEncryptionAvailable = async () => up;
  const auth = new GraphAuth({ persistPath, box: createSecretBox(ss) });

  await assert.rejects(auth._persistedToken('pA:graph:x'), (e) => e.code === 'storage-unavailable');
  assert.deepEqual(JSON.parse(fs.readFileSync(persistPath, 'utf8')), file, 'the token file was changed');
  assert.equal(auth.persisted['pA:graph:x'], sealed('rtA'));

  up = true;
  assert.equal(await auth._persistedToken('pA:graph:x'), 'rtA', 'the token came back once encryption worked');
});

test('tokens: flushPersisted waits for a seal still encrypting', async (t) => {
  const dir = tmp(t);
  const persistPath = path.join(dir, 'tokens.json');
  const ss = fakeSafeStorage();
  const auth = new GraphAuth({ persistPath, box: createSecretBox(ss) });
  const key = auth._key('pA', 'graph');
  assert.equal(auth.hasPendingSeals(), false);
  ss.hold();
  auth._store({ id: 'pA', cloud: 'commercial' }, 'graph', { access_token: 'at', refresh_token: 'rt1', expires_in: 3600 }, auth._generation(key));
  assert.equal(auth.hasPendingSeals(), true);
  const flushed = auth.flushPersisted();
  await settle();
  ss.release();
  await flushed;
  assert.equal(auth.hasPendingSeals(), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(persistPath, 'utf8')), { [key]: sealed('rt1') });
});

test('vault: a save that fails does not cancel an earlier save still encrypting', async (t) => {
  const ss = fakeSafeStorage();
  const vault = new Vault(tmp(t), { box: createSecretBox(ss) });
  ss.hold();
  const first = vault.setPassword('p1', 'A');
  await settle();
  const enc = ss.encryptStringAsync;
  ss.encryptStringAsync = async () => { throw new Error('boom'); };
  await assert.rejects(vault.setPassword('p1', 'B'), /boom/);
  ss.encryptStringAsync = enc;
  ss.release();
  assert.equal(await first, true, 'the earlier save was dropped');
  assert.equal(await vault.getPassword('p1'), 'A');
});

test('vault: a PC that cannot decrypt right now is not reported as an unreadable password', async (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'flightdeck-vault.json'), JSON.stringify({ version: 1, creds: { p1: { secret: sealed('pw') } } }));
  const ss = fakeSafeStorage();
  let up = false;
  ss.isAsyncEncryptionAvailable = async () => up;
  const vault = new Vault(dir, { box: createSecretBox(ss) });
  const told = [];
  vault.onUnreadable = (id) => told.push(id);
  assert.equal(vault.unreadable('p1'), false);
  await settle(); await settle();
  assert.deepEqual(told, []);
  up = true;
  assert.equal(vault.unreadable('p1'), false, 'asked again, not remembered');
  await settle(); await settle();
  assert.equal(vault.unreadable('p1'), false);
  assert.deepEqual(told, []);
});

// main.js reads vault.available on every state push to enable the profile
// dialog's sign-in fields. 3.7.29 removed the sync getter it named, so it read
// undefined and every PC showed saved sign-in as unavailable. The flag is now
// a plain boolean that checkAvailable fills from the box.
test('vault: checkAvailable sets a boolean available flag and says when it changed', async (t) => {
  const vault = new Vault(tmp(t), { box: createSecretBox(fakeSafeStorage()) });
  assert.equal(vault.available, false);
  assert.equal(await vault.checkAvailable(), true);
  assert.equal(vault.available, true);
  assert.equal(await vault.checkAvailable(), false);
  assert.equal(vault.available, true);

  const none = new Vault(tmp(t), { box: createSecretBox(fakeSafeStorage({ available: false })) });
  assert.equal(await none.checkAvailable(), false);
  assert.equal(none.available, false);

  const broken = new Vault(tmp(t), { box: { available: async () => { throw new Error('boom'); } } });
  assert.equal(await broken.checkAvailable(), false);
  assert.equal(broken.available, false);
});

// A "no" at startup may only mean Windows encryption was not ready yet. The
// screen's read asks again, at most every RECHECK_MS, and a change of answer
// tells main (onAvailableChange) so the dialog is redrawn without a restart.
test('vault: a "no" is asked again by the screen, and a change of answer is announced', async (t) => {
  let ready = false;
  let asks = 0;
  const box = { available: async () => { asks += 1; return ready; } };
  const vault = new Vault(tmp(t), { box });
  const changes = [];
  vault.onAvailableChange = (now) => changes.push(now);

  assert.equal(await vault.checkAvailable(), false);
  assert.equal(asks, 1);
  // Within RECHECK_MS of the last answer the screen's read does not ask again.
  assert.equal(vault.availableForScreen(), false);
  assert.equal(asks, 1);

  ready = true;
  vault._checkedAt = Date.now() - Vault.RECHECK_MS;
  assert.equal(vault.availableForScreen(), false); // answered at once, from the kept flag
  assert.equal(asks, 2);
  await settle();
  assert.equal(vault.available, true);
  assert.deepEqual(changes, [true]);
  assert.equal(vault.availableForScreen(), true);

  // A "yes" is never asked again.
  vault._checkedAt = 0;
  vault.availableForScreen();
  assert.equal(asks, 2);
});

test('vault: callers that check at the same time share one ask of the box', async (t) => {
  let asks = 0;
  let open;
  const gate = new Promise((r) => { open = r; });
  const vault = new Vault(tmp(t), { box: { available: async () => { asks += 1; await gate; return true; } } });
  const first = vault.checkAvailable();
  const second = vault.checkAvailable();
  assert.equal(vault.availableForScreen(), false); // a check is already in flight
  open();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(asks, 1);
});
