// Credential vault. Passwords are encrypted at rest with Electron safeStorage
// (through src/secret-box.js, its async API), which on Windows uses DPAPI bound
// to the signed-in OS user account. The
// plaintext password never leaves the main process and is never written to
// disk or handed to any renderer or portal page except as an autofill keystroke
// into a Microsoft sign-in form. This store is independent of the browser
// cookie/cache partitions, so clearing a session never loses the saved login.
'use strict';
const fs = require('fs');
const { diag } = require('./diag-log');
const { writeFileAtomicSync } = require('./atomic-write');
const path = require('path');
const { secretBox, isUnavailable } = require('./secret-box');
const { loadDurable, setAsideBeforeWrite } = require('./durable-json');

class Vault {
  // box is the encryptor (src/secret-box.js); the app's own one by default.
  constructor(userDataDir, { box = null } = {}) {
    this.box = box || secretBox();
    // profileId -> a number bumped by every set and clear. An encrypt that
    // finishes after a later set or clear of the same profile is dropped, so
    // the operator's last action is what the vault keeps.
    this._writes = new Map();
    this.file = path.join(userDataDir, 'flightdeck-vault.json');
    // A vault that exists but cannot be read is kept aside and replaced by its
    // last good copy (src/durable-json.js). The pre-rename
    // cloudcockpit-vault.json is no longer read; this fork's data folders never
    // held one.
    const loaded = loadDurable(this.file, {
      valid: (v) => !!v && typeof v === 'object' && !!v.creds && typeof v.creds === 'object',
    });
    this.creds = loaded.value ? loaded.value.creds : {}; // profileId -> { secret: base64 }
    // One sentence for main to log and show, or null.
    this.loadError = loaded.error;
    // A damaged vault that could not be moved aside must not be saved over.
    this._heldFile = loaded.held;
    // Whether this PC can encrypt, as last checked by checkAvailable. Read on
    // every state push (main.js, vaultAvailable), which is synchronous, so the
    // answer is kept here rather than asked of the box each time. False until
    // the first check finishes, which only leaves the sign-in fields disabled
    // for the moment after startup.
    this.available = false;
    // The check in flight, so two callers share one, and when the last one
    // finished, so availableForScreen asks again at most every RECHECK_MS.
    this._checking = null;
    this._checkedAt = 0;
  }

  // Asks the box whether this PC can encrypt and keeps the answer in
  // this.available. Resolves true when that answer changed, and then calls
  // onAvailableChange (set by main) so the screen is pushed again. Never
  // rejects: a check that throws is logged here and counts as "no". Before
  // 3.7.36 main read a sync getter the async move (3.7.29) removed, so every PC
  // showed saved sign-in as unavailable and the dialog's email and password
  // fields stayed disabled.
  checkAvailable() {
    if (!this._checking) {
      this._checking = (async () => {
        let now = false;
        try {
          now = (await this.box.available()) === true;
        } catch (err) {
          diag('vault availability check failed:', err.message);
        }
        this._checking = null;
        this._checkedAt = Date.now();
        const changed = now !== this.available;
        this.available = now;
        if (changed && typeof this.onAvailableChange === 'function') {
          try { this.onAvailableChange(now); } catch (err) { diag('vault availability notice failed:', err.message); }
        }
        return changed;
      })();
    }
    return this._checking;
  }

  // What the screen should show, answered at once from the kept flag. While
  // the answer is "no", each ask also starts a fresh check (at most one every
  // RECHECK_MS), because "no" may only mean Windows encryption was not ready
  // yet: the box keeps only a "yes", so asking again is how a PC that becomes
  // able to encrypt is noticed without a restart. A "yes" is never re-asked;
  // it does not change while the app runs.
  availableForScreen() {
    if (!this.available && !this._checking && Date.now() - this._checkedAt >= Vault.RECHECK_MS) {
      this.checkAvailable();
    }
    return this.available === true;
  }

  // Returns whether the vault reached the disk. As Store.flush: a failure is
  // logged and handed to onFlushError (set by main) once per run of failures,
  // because a saved or cleared password that never reached the disk comes back
  // wrong after a restart with nothing on screen to say so.
  flush() {
    try {
      if (this._heldFile) {
        if (!setAsideBeforeWrite(this.file)) {
          diag('vault flush held: the damaged vault could not be moved aside yet');
          this._flushFailed('the damaged password file could not be moved aside');
          return false;
        }
        this._heldFile = false;
      }
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      // The shared atomic write: flushed before the rename, so a power loss
      // cannot leave a renamed vault whose content was never written, and a
      // rename briefly blocked by antivirus or OneDrive is retried.
      writeFileAtomicSync(this.file, JSON.stringify({ version: 1, creds: this.creds }, null, 2), { mode: 0o600 });
      this.lastFlushError = null;
      return true;
    } catch (err) {
      diag('vault flush failed:', err.message);
      this._flushFailed(err.code || err.message);
      return false;
    }
  }

  _flushFailed(reason) {
    const first = !this.lastFlushError;
    this.lastFlushError = String(reason || 'unknown error');
    if (first && typeof this.onFlushError === 'function') {
      try { this.onFlushError(this.lastFlushError); } catch (err) { diag('vault flush notice failed:', err.message); }
    }
  }

  hasPassword(profileId) {
    return !!this.creds[profileId]?.secret;
  }

  _bump(profileId) {
    const n = (this._writes.get(profileId) || 0) + 1;
    this._writes.set(profileId, n);
    return n;
  }

  // Rejects when Windows cannot encrypt, so the caller can tell the operator
  // the password was not stored. Resolves false when a later set or clear of
  // this profile overtook it, which leaves that later action standing.
  //
  // A save that fails stored nothing, so it must not overtake anything either.
  // Its bump is taken back when no other write came in after it; otherwise an
  // earlier save still encrypting saw the counter move and was dropped, and
  // the operator was told only about the one that failed.
  async setPassword(profileId, password) {
    if (!password) return false;
    const write = this._bump(profileId);
    let secret;
    try {
      secret = await this.box.encrypt(password);
    } catch (err) {
      if (this._writes.get(profileId) === write) this._writes.set(profileId, write - 1);
      throw err;
    }
    if (this._writes.get(profileId) !== write) return false;
    this.creds[profileId] = { secret };
    this.flush();
    return true;
  }

  // The password, or null when none is saved or it does not decrypt. Decrypted
  // on each call and never kept: the plaintext lives only as long as the
  // autofill that asked for it.
  async getPassword(profileId) {
    const rec = this.creds[profileId];
    if (!rec?.secret) return null;
    try {
      const { value, reEncrypt } = await this.box.decrypt(rec.secret);
      if (reEncrypt) this._reEncrypt(profileId, rec.secret, value);
      return value;
    } catch (err) {
      diag('vault decrypt failed:', err.message);
      return null;
    }
  }

  // Electron says the key was rotated: store the same password under the new
  // one. Only if the stored secret is still the one that was read, so a
  // password the operator changed meanwhile is never put back. A failure
  // leaves the old secret, which still reads.
  async _reEncrypt(profileId, oldSecret, value) {
    try {
      const secret = await this.box.encrypt(value);
      if (this.creds[profileId]?.secret !== oldSecret) return;
      this.creds[profileId] = { secret };
      this.flush();
    } catch (err) {
      diag('vault re-encrypt failed:', err.message);
    }
  }

  // A stored secret this build cannot read. Distinct from "no password saved",
  // and the distinction is the whole point: they look identical everywhere else,
  // because a password field never renders a stored value.
  //
  // safeStorage keys on the Windows user AND the application name, so renaming
  // the app orphans every secret encrypted under the old name. That happened
  // (CloudCockpit -> Flightdeck) and went unnoticed for two days: autofill
  // filled the username, skipped the password, and nothing said why.
  //
  // Asked on every state push for the profile on screen, so it answers at once
  // from what it already knows. It can only change when the stored secret does,
  // so it is remembered per profile against that secret: a new or cleared
  // password is a different key, and nothing else has to invalidate it. The
  // first ask for a secret starts an async decrypt and answers false (readable)
  // until it is known; onUnreadable (set by main) is called if the answer turns
  // out to be true, so the screen is pushed again and the warning appears.
  unreadable(profileId) {
    const rec = this.creds[profileId];
    if (!rec?.secret) return false;
    if (!this._unreadable) this._unreadable = new Map();
    const memo = this._unreadable.get(profileId);
    if (memo && memo.secret === rec.secret) return memo.result === true;
    const entry = { secret: rec.secret, result: null };
    this._unreadable.set(profileId, entry);
    // The box itself, not getPassword, so a PC that cannot decrypt right now is
    // told apart from a secret that will never read. The first is not
    // remembered: the next ask tries again, rather than warning about a
    // password that is fine until the app restarts.
    this.box.decrypt(rec.secret).then(() => false, (err) => {
      if (!isUnavailable(err)) return true;
      if (this._unreadable.get(profileId) === entry) this._unreadable.delete(profileId);
      return false;
    }).then((bad) => {
      entry.result = bad;
      if (entry.result && this._unreadable.get(profileId) === entry && typeof this.onUnreadable === 'function') {
        try { this.onUnreadable(profileId); } catch (err) { diag('vault unreadable notice failed:', err.message); }
      }
    });
    return false;
  }

  clear(profileId) {
    this._bump(profileId);
    if (this.creds[profileId]) {
      delete this.creds[profileId];
      this.flush();
    }
  }
}

// How long availableForScreen waits after a "no" before asking the box again.
// State pushes come in bursts, so this keeps a PC that cannot encrypt from
// being asked on every one of them.
Vault.RECHECK_MS = 5000;

module.exports = { Vault };
