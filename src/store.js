// Persistent app state: profiles, active selections, open tabs, window bounds.
// Single JSON file under Electron userData, atomic writes, debounced saves.
'use strict';
const fs = require('fs');
const { diag } = require('./diag-log');
const { writeFileAtomicSync } = require('./atomic-write');
const path = require('path');
const { CLOUDS } = require('./portals');
const silos = require('./silos');
const delegates = require('./delegates');
const customApis = require('./custom-apis');
const { loadDurable, setAsideBeforeWrite } = require('./durable-json');

const DEFAULTS = {
  version: 1,
  activeCloud: 'commercial',
  profiles: [], // {id, name, cloud, tenant}
  activeProfileByCloud: {}, // cloudId -> profileId
  tabsByProfile: {}, // profileId -> { open: [{ tid, portalId }], active: tid|null } (normOpen in main.js)
  window: null, // {x, y, width, height, maximized}
  claudeAccounts: [{ id: 'default', name: 'Default' }], // assistant login slots, each a folder under app data
  activeClaudeAccount: 'default',
  codexAccounts: [{ id: 'default', name: 'Default Codex' }], // Codex login slots under app data
  activeCodexAccount: 'default',
  // Named OpenAI-compatible API connections. apiKey is encrypted by Electron's
  // safeStorage before it reaches this store; plaintext never persists here.
  customApis: [],
  customApiSelection: {},
  // Dedicated Email agent: connected Microsoft 365 mailboxes, shared by the
  // Mailboxes workspace only. {id, org, email, cloud, requiredAccount|null}
  // requiredAccount pins a regulated mailbox to one Claude account (residency).
  mailboxes: [],
  // Push-to-talk voice input, saved per machine. Off until the operator turns
  // it on in Assistant settings: with it off, no Flightdeck page can open the
  // microphone and the local speech engine never starts. Everything that reads
  // it compares with === true, so a value that is not a real true reads as off.
  voiceEnabled: false,
  // The build this operator was last SHOWN patch notes for. Held here, beside
  // the profiles, because it has to outlive the app: the whole question it
  // answers is what changed since the last time they opened Flightdeck.
  //
  // null means nobody has been shown anything yet, which is a FRESH INSTALL,
  // and a fresh install has no before to compare against - main records the
  // running version and shows nothing. See startPatchNotes in src/main.js.
  lastSeenVersion: null,
};

class Store {
  constructor(userDataDir) {
    this.file = path.join(userDataDir, 'flightdeck-store.json');
    // A file that exists but cannot be read is damage: loadDurable keeps it
    // aside and falls back to the last good copy (src/durable-json.js). The
    // pre-rename cloudcockpit-store.json is no longer read; this fork's data
    // folders never held one.
    const loaded = loadDurable(this.file);
    // A fresh copy of the defaults every time. The spread alone shared the
    // DEFAULTS arrays, so a profile pushed into one fresh store appeared in the
    // next one built in the same process.
    this.data = { ...structuredClone(DEFAULTS), ...(loaded.value || {}) };
    // One sentence for main to log and show, or null. See durable-json.js.
    this.loadError = loaded.error;
    // Set when a damaged file could not be moved aside at load. flush must then
    // move it first, or the session's save would destroy the only copy.
    this._heldFile = loaded.held;
    this._timer = null;
    // migrate older stores that predate Claude accounts
    if (!Array.isArray(this.data.claudeAccounts)) this.data.claudeAccounts = [];
    // Every profile without a Claude account of its own falls back to the
    // default, so the list always has it, first. Until 3.7.0 the default was
    // this PC's own ~/.claude and was named for it; it is now a Flightdeck
    // account like the others, so that exact old name becomes plain Default. A
    // name the operator gave it is theirs and is kept.
    const claudeDefault = this.data.claudeAccounts.find((a) => a && a.id === 'default');
    if (!claudeDefault) this.data.claudeAccounts.unshift({ id: 'default', name: 'Default' });
    else if (claudeDefault.name === 'Default (this PC)') claudeDefault.name = 'Default';
    if (!this.data.activeClaudeAccount) this.data.activeClaudeAccount = 'default';
    if (!Array.isArray(this.data.codexAccounts) || !this.data.codexAccounts.length) {
      this.data.codexAccounts = [{ id: 'default', name: 'Default Codex' }];
    }
    if (!this.data.activeCodexAccount) this.data.activeCodexAccount = 'default';
    customApis.ensure(this.data);
    // Per-profile assistant settings. A store written before they existed
    // seeds every profile from the global values it held (src/silos.js).
    silos.ensure(this);
    // Which OTHER profiles each profile may file a ticket for. Absent from
    // every store written before it existed, and it stays empty until the
    // operator names a pair, so nothing changes for any profile on upgrade
    // (src/delegates.js).
    delegates.ensure(this);
    this._pruneRemovedClouds();
  }

  // Drop profiles/active-selections/tabs that belong to a cloud no longer offered
  // (e.g. DoD was removed), so nothing dead lingers or points at a missing pane.
  // The dedicated email profile is cloud-neutral and always kept.
  _pruneRemovedClouds() {
    const valid = new Set(CLOUDS.map((c) => c.id));
    const keep = (p) => p.kind === 'email' || p.kind === 'playbook' || p.kind === 'ticket' || p.kind === 'dashboard' || valid.has(p.cloud);
    const dropped = this.data.profiles.filter((p) => !keep(p)).map((p) => p.id);
    if (dropped.length) {
      this.data.profiles = this.data.profiles.filter(keep);
      for (const id of dropped) {
        delete this.data.tabsByProfile[id];
        silos.drop(this, id);
      }
    }
    for (const cid of Object.keys(this.data.activeProfileByCloud || {})) {
      if (!valid.has(cid)) delete this.data.activeProfileByCloud[cid];
    }
    // Self-heal stores written by an older build that let a kinded workspace
    // profile (Mailboxes, Playbook Center, Ticket Center) become a cloud's active
    // profile: drop the entry so ensureDefaultProfile picks a real tenant profile
    // instead.
    for (const [cid, pid] of Object.entries(this.data.activeProfileByCloud || {})) {
      const p = this.data.profiles.find((x) => x.id === pid);
      if (p && p.kind) delete this.data.activeProfileByCloud[cid];
    }
    if (!valid.has(this.data.activeCloud)) {
      this.data.activeCloud = (CLOUDS[0] && CLOUDS[0].id) || 'commercial';
    }
  }

  save() {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.flush(), 250);
  }

  // Returns whether the store reached the disk. A failure is logged and also
  // handed to onFlushError (set by main), once per run of failures: every
  // change the operator makes looks saved on screen, so a store that cannot be
  // written has to be said out loud or it is discovered only after a restart.
  // The first good write after a failure clears it.
  flush() {
    clearTimeout(this._timer);
    this._timer = null;
    try {
      if (this._heldFile) {
        if (!setAsideBeforeWrite(this.file)) {
          diag('store flush held: the damaged store could not be moved aside yet');
          this._flushFailed('the damaged settings file could not be moved aside');
          return false;
        }
        this._heldFile = false;
      }
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      // 0600, matching the vault and the token store. No secrets live here, but
      // it does carry every mailbox address, org name, tenant and the
      // requiredAccount pinning, which is the map of who this operator serves.
      // The shared atomic write flushes before it renames (so a power loss
      // cannot leave a renamed file whose content was never written) and
      // retries a rename that antivirus or OneDrive briefly blocks.
      writeFileAtomicSync(this.file, JSON.stringify(this.data, null, 2), { mode: 0o600 });
      this.lastFlushError = null;
      return true;
    } catch (err) {
      diag('store flush failed:', err.message);
      this._flushFailed(err.code || err.message);
      return false;
    }
  }

  _flushFailed(reason) {
    const first = !this.lastFlushError;
    this.lastFlushError = String(reason || 'unknown error');
    if (first && typeof this.onFlushError === 'function') {
      try { this.onFlushError(this.lastFlushError); } catch (err) { diag('store flush notice failed:', err.message); }
    }
  }

  newId() {
    return 'p' + Math.random().toString(36).slice(2, 10);
  }

  ensureDefaultProfile(cloudId) {
    // Only unkinded (tenant) profiles are eligible: kinded workspace profiles
    // (Mailboxes, Playbook Center, Ticket Center) are cloud-independent and must
    // never become a cloud's active profile, or the cloud pane would softlock on
    // that workspace.
    let profile = this.data.profiles.find(
      (p) => p.cloud === cloudId && !p.kind && p.id === this.data.activeProfileByCloud[cloudId]
    );
    if (!profile) profile = this.data.profiles.find((p) => p.cloud === cloudId && !p.kind);
    // Save only when something actually changed. activeProfile() lands here on
    // every state push and every resize, and save() re-arms the 250 ms debounce,
    // so an unconditional save rewrote the store after each burst of pushes and,
    // worse, kept postponing a real pending save for as long as pushes kept
    // arriving, which widened the window in which a crash loses that change.
    let changed = false;
    if (!profile) {
      profile = { id: this.newId(), name: 'Default', cloud: cloudId, tenant: '', username: '', autofill: true };
      this.data.profiles.push(profile);
      changed = true;
    }
    if (profile.username === undefined) { profile.username = ''; changed = true; }
    if (profile.autofill === undefined) { profile.autofill = true; changed = true; }
    if (this.data.activeProfileByCloud[cloudId] !== profile.id) {
      this.data.activeProfileByCloud[cloudId] = profile.id;
      changed = true;
    }
    if (changed) this.save();
    return profile;
  }

  activeProfile() {
    if (this.data.dashboardActive) {
      const db = this.data.profiles.find((p) => p.kind === 'dashboard');
      if (db) return db;
    }
    if (this.data.ticketActive) {
      const tp = this.data.profiles.find((p) => p.kind === 'ticket');
      if (tp) return tp;
    }
    if (this.data.playbookActive) {
      const pb = this.data.profiles.find((p) => p.kind === 'playbook');
      if (pb) return pb;
    }
    // The dedicated Email agent overrides the per-cloud active profile while the
    // Mailboxes workspace is open, so the assistant, tabs, and workspace all
    // target it (keeping its conversation siloed like any other profile).
    if (this.data.emailActive) {
      const em = this.data.profiles.find((p) => p.kind === 'email');
      if (em) return em;
    }
    return this.ensureDefaultProfile(this.data.activeCloud);
  }

  tabs(profileId) {
    if (!this.data.tabsByProfile[profileId]) {
      this.data.tabsByProfile[profileId] = { open: [], active: null };
    }
    return this.data.tabsByProfile[profileId];
  }
}

module.exports = { Store };
