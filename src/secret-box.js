// The one place Flightdeck calls Electron's safeStorage. Everything it keeps
// encrypted at rest goes through here: saved sign-in passwords (vault.js), the
// Microsoft refresh tokens (graph-auth.js) and Custom API keys (main.js).
//
// Why a module of its own: Electron 45 deprecated the synchronous
// encryptString, decryptString and isEncryptionAvailable, and Electron 46
// removes them. The async methods replace them one for one, and data the sync
// methods wrote reads back through decryptStringAsync (checked on 45.3.4), so
// nothing on disk is re-encrypted for the move. On Windows both use DPAPI,
// bound to the signed-in Windows user and the application name. On macOS the
// key is in the login Keychain. On Linux it is in the desktop's secret service
// (GNOME libsecret or KWallet), and where there is none Electron falls back to
// "basic_text": a key built into Chromium, the same on every machine, which
// protects nothing. Only a named secret store counts as available here
// (STRONG_LINUX), so a secret is refused rather than stored under that.
//
// Every secret is stored as base64 text, as before. Errors are thrown with a
// fixed message and never carry the plaintext or the ciphertext.
'use strict';

// The Linux backends that are a real secret store, as Electron names them. A
// list of the good ones rather than the bad: basic_text, 'unknown', an empty
// answer, and any name a later Electron adds all count as no protection until
// someone looks at it and adds it here.
const STRONG_LINUX = new Set(['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']);

// safeStorage is passed in so tests can stand in for it without Electron, and
// platform so they can ask about Linux from any OS.
function createSecretBox(safeStorage, { platform = process.platform } = {}) {
  let availableOnce = false;

  // On Linux, whether safeStorage chose a real secret store. Asked after the
  // availability check, which is what makes it choose. Anything it cannot
  // answer counts as no.
  function strongBackend() {
    if (platform !== 'linux') return true;
    try {
      const backend = safeStorage.getSelectedStorageBackend();
      return STRONG_LINUX.has(backend);
    } catch {
      return false;
    }
  }

  // Whether this PC can encrypt. Asked before every encrypt, because a write
  // that cannot be protected must not happen at all. A true answer is kept:
  // it does not change while the app runs, and the async check initializes the
  // encryptor the first time it is asked.
  async function available() {
    if (availableOnce) return true;
    try {
      availableOnce = (await safeStorage.isAsyncEncryptionAvailable()) === true && strongBackend();
    } catch {
      availableOnce = false;
    }
    return availableOnce;
  }

  // Plaintext to base64 ciphertext. Throws when the PC cannot encrypt, so a
  // caller never stores a secret it believes is protected but is not.
  async function encrypt(plain) {
    if (!(await available())) throw unavailableError();
    const buf = await safeStorage.encryptStringAsync(String(plain));
    return Buffer.from(buf).toString('base64');
  }

  // Base64 ciphertext to { value, reEncrypt }. reEncrypt is Electron's
  // shouldReEncrypt: the key was rotated, so the caller should encrypt the
  // value again and store the new ciphertext. Throws when it does not decrypt
  // (saved under another Windows user, or before an app rename moved the key).
  //
  // available() is asked first, as encrypt does, because that check is what
  // initializes the encryptor, and at startup the first calls are decrypts
  // (the vault's unreadable check, a token refresh, a Custom API key). When it
  // says no, the error carries code UNAVAILABLE: that says nothing about the
  // secret, which may read fine once encryption works, so a caller must keep
  // the stored value rather than drop it as unreadable.
  async function decrypt(b64) {
    if (!(await available())) throw unavailableError();
    const out = await safeStorage.decryptStringAsync(Buffer.from(String(b64), 'base64'));
    if (!out || typeof out.result !== 'string') throw new Error('The stored secret could not be decrypted.');
    return { value: out.result, reEncrypt: out.shouldReEncrypt === true };
  }

  return { available, encrypt, decrypt };
}

const UNAVAILABLE = 'SECRET_STORAGE_UNAVAILABLE';

// The PC cannot encrypt or decrypt right now. Distinct from a secret that does
// not decrypt, see decrypt above.
function unavailableError() {
  const e = new Error('Secure credential storage is unavailable on this PC.');
  e.code = UNAVAILABLE;
  return e;
}

// Whether err is the box saying it cannot work at all, rather than that one
// secret is unreadable.
function isUnavailable(err) {
  return !!err && err.code === UNAVAILABLE;
}

// The app's own box, over Electron's safeStorage, made on first use so a module
// that is only required (by a test, say) never touches Electron.
let shared = null;
function secretBox() {
  if (!shared) shared = createSecretBox(require('electron').safeStorage);
  return shared;
}

module.exports = { createSecretBox, secretBox, isUnavailable, STRONG_LINUX };
