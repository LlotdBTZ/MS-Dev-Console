// On Linux, safeStorage without a desktop secret store falls back to a key
// built into Chromium ("basic_text"). The secret box treats that as no
// encryption at all (only a named store in src/secret-box.js STRONG_LINUX counts), so nothing is stored under it.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { createSecretBox, isUnavailable } = require('../../src/secret-box');

function fake(backend, { throws = false } = {}) {
  return {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => { if (throws) throw new Error('not ready'); return backend; },
    encryptStringAsync: async (s) => Buffer.from('enc:' + s),
    decryptStringAsync: async (b) => ({ result: Buffer.from(b).toString().slice(4), shouldReEncrypt: false }),
  };
}

for (const backend of ['basic_text', 'unknown', undefined, '', 'some_future_backend']) {
  test(`linux with backend ${JSON.stringify(backend)}: unavailable, and encrypt refuses`, async () => {
    const box = createSecretBox(fake(backend), { platform: 'linux' });
    assert.equal(await box.available(), false);
    await assert.rejects(box.encrypt('pw'), (e) => isUnavailable(e));
    await assert.rejects(box.decrypt('eA=='), (e) => isUnavailable(e));
  });
}

test('linux: a backend that throws counts as unavailable', async () => {
  assert.equal(await createSecretBox(fake('gnome_libsecret', { throws: true }), { platform: 'linux' }).available(), false);
});

for (const backend of ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']) {
  test(`linux with ${backend}: available, and a secret round-trips`, async () => {
    const box = createSecretBox(fake(backend), { platform: 'linux' });
    assert.equal(await box.available(), true);
    const c = await box.encrypt('pw');
    assert.equal((await box.decrypt(c)).value, 'pw');
  });
}

test('Windows and macOS never ask for a backend (the call is Linux-only in Electron)', async () => {
  for (const platform of ['win32', 'darwin']) {
    const s = fake('basic_text');
    s.getSelectedStorageBackend = () => { throw new Error('must not be called on ' + platform); };
    assert.equal(await createSecretBox(s, { platform }).available(), true);
  }
});
