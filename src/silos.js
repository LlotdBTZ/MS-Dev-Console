// Per-profile assistant settings: every tenant profile is its own silo.
//
// An operator runs Sonnet on one tenant and Opus on another, Auto-run on a
// greenfield build and Read-only on a production tenant, and a GCC High tenant
// on the Claude account that is allowed to hold its data. When the model,
// effort, mode and signed-in accounts were app-wide, choosing any of them for
// one tenant silently chose it for every other tenant too, including a run
// already going on another profile's next turn.
//
// So main holds the records and is the only source of truth, in
// store.data.profileAssistant:
//
//   [tenant profile id]    { engine, model: { claude, codex }, effort, mode,
//                            claudeAccount, codexAccount }
//   'workspace:<kind>'     { engine, model, effort, mode }   one per view:
//                            dashboard, email (Mailboxes), ticket, playbook
//   'workspace'            { claudeAccount, codexAccount }   shared by the views
//
// engine null means never chosen (the page shows onboarding). The model is per
// engine, so a Claude id never reaches Codex.
//
// The four workspace views each keep their own engine, model, effort and mode,
// as they did before, so nothing flips on upgrade. Their ACCOUNTS are one
// shared workspace account: mailbox residency is a rule about which account
// reads a mailbox, and the Dashboard, Mailboxes and calendar all read the same
// mailboxes, so they need exactly one account between them.
//
// Pure: no Electron, no filesystem. main.js, assistant.js and residency.js all
// read through here, so there is one rule for which silo a profile uses.
'use strict';

const WORKSPACE = 'workspace';
const KINDS = ['dashboard', 'email', 'ticket', 'playbook'];
const ENGINES = ['claude', 'codex', 'custom'];
const MODES = ['approve', 'auto', 'read'];
const EFFORTS = ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max'];
// What each engine starts on when nobody has picked (the renderer's
// ENGINE_DEFAULT_MODEL says the same). Only a profile that has never picked
// lands here: a saved choice, Opus 5 included, is kept as it was.
const DEFAULT_MODEL = { claude: 'claude-opus-5-5', codex: 'default' };
// The model ids each engine's picker offers (the renderer's ENGINE_MODELS and
// index.html's #asst-model; tests/unit/invariants.test.js holds all three
// equal, with LEGACY_MODEL_IDS and the default model). Nothing else is accepted, so the page can
// always show the model a profile will run on. 'default' is Account default.
// Opus 5 stays beside Opus 5.5, and Sonnet 5 beside Sonnet 5.5: not every plan
// can run the newer one yet.
const MODEL_CHOICES = {
  claude: ['claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-fable-5-1', 'claude-haiku-4-5', 'default'],
  codex: ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'default'],
};
// Account default may resolve to a model chosen by the signed-in Codex account.
// Explicit model ids have a documented, narrower reasoning range.
const CODEX_MODEL_EFFORTS = {
  'gpt-6-astra': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-5.6-sol': ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-5.6-terra': ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-5.6-luna': ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
};
// Values an earlier version saved, carried forward to the model each one meant
// before the picker check, in every silo.
const LEGACY_MODEL_IDS = {
  opus: 'claude-opus-5',
  sonnet: 'claude-sonnet-5',
  haiku: 'claude-haiku-4-5',
  'claude-fable-5': 'claude-fable-5-1',
};

// One line for the diagnostics log when saved silos turn out damaged, through
// the shared sink (src/diag-log.js), which holds lines raised before main is
// ready and hands them over.
const { diag } = require('./diag-log');

function defaultSettings() {
  return { engine: null, model: { ...DEFAULT_MODEL }, effort: 'default', mode: 'approve' };
}
function defaultAccounts() {
  return { claudeAccount: 'default', codexAccount: 'default' };
}
function builtinDefaults() {
  return { ...defaultSettings(), ...defaultAccounts() };
}

function dataOf(store) {
  return store && store.data && typeof store.data === 'object' ? store.data : null;
}
function plainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function profilesOfData(d) {
  return d && Array.isArray(d.profiles) ? d.profiles : [];
}

function accountListed(d, engine, id) {
  const list = d && (engine === 'codex' ? d.codexAccounts : d.claudeAccounts);
  // A store with no account list (older test fixtures) cannot say an id is
  // unknown, so it is taken as given. Every real store has at least 'default'.
  if (!Array.isArray(list) || !list.length) return true;
  return id === 'default' || list.some((a) => a && a.id === id);
}

// A model id this engine's picker offers, after legacy ids move forward; null
// for anything else, including another engine's id.
function cleanModel(engine, value) {
  if (typeof value !== 'string' || !MODEL_CHOICES[engine]) return null;
  const v = LEGACY_MODEL_IDS[value] || value;
  return MODEL_CHOICES[engine].includes(v) ? v : null;
}

const viewKey = (kind) => WORKSPACE + ':' + kind;
const isViewKey = (key) => typeof key === 'string' && key.startsWith(WORKSPACE + ':') && KINDS.includes(key.slice(WORKSPACE.length + 1));

// The silo a profile uses. Accepts a profile object, a profile id, 'workspace'
// (the shared workspace account) or a 'workspace:<kind>' key. A kinded profile
// uses its view's silo; a tenant profile its own.
function siloKey(store, ref) {
  if (ref && typeof ref === 'object') return ref.kind ? viewKey(ref.kind) : String(ref.id || WORKSPACE);
  if (typeof ref !== 'string' || !ref || ref === WORKSPACE) return WORKSPACE;
  if (ref.startsWith(WORKSPACE + ':')) return ref;
  const p = profilesOfData(dataOf(store)).find((x) => x && x.id === ref);
  if (p) return p.kind ? viewKey(p.kind) : p.id;
  return ref;
}
// Where a silo's accounts live: a tenant holds its own, every view shares the
// workspace account.
function accountKey(key) {
  return key === WORKSPACE || (typeof key === 'string' && key.startsWith(WORKSPACE + ':')) ? WORKSPACE : key;
}
// A key that may hold a record: the workspace account, a known view, or a
// tenant profile that exists. Anything else (a deleted profile, a stale id) is
// read as defaults and never written, so no ghost records collect.
function isLive(store, key) {
  if (key === WORKSPACE || isViewKey(key)) return true;
  return profilesOfData(dataOf(store)).some((p) => p && p.id === key && !p.kind);
}

// The profile a settings or account request names, or null. Unlike the read
// paths, a WRITE never falls back to the active profile: a stale page naming a
// deleted profile must not change whichever tenant happens to be on screen.
function profileNamed(store, id) {
  if (typeof id !== 'string' || !id) return null;
  return profilesOfData(dataOf(store)).find((p) => p && p.id === id) || null;
}

function normalizeSettings(rec) {
  const base = defaultSettings();
  if (!ENGINES.includes(rec.engine)) rec.engine = null;
  const model = plainObject(rec.model) ? rec.model : {};
  rec.model = {
    claude: cleanModel('claude', model.claude) || base.model.claude,
    codex: cleanModel('codex', model.codex) || base.model.codex,
  };
  if (!EFFORTS.includes(rec.effort)) rec.effort = base.effort;
  if (!MODES.includes(rec.mode)) rec.mode = base.mode;
  return rec;
}
function normalizeAccounts(d, rec) {
  for (const [field, engine] of [['claudeAccount', 'claude'], ['codexAccount', 'codex']]) {
    const v = typeof rec[field] === 'string' && rec[field] ? rec[field] : 'default';
    rec[field] = accountListed(d, engine, v) ? v : 'default';
  }
  return rec;
}
function freshRecord(key) {
  if (key === WORKSPACE) return defaultAccounts();
  if (isViewKey(key)) return defaultSettings();
  return builtinDefaults();
}
function normalizeRecord(d, key, rec) {
  if (key === WORKSPACE) {
    const out = normalizeAccounts(d, rec);
    for (const f of Object.keys(out)) if (f !== 'claudeAccount' && f !== 'codexAccount') delete out[f];
    return out;
  }
  if (isViewKey(key)) {
    normalizeSettings(rec);
    delete rec.claudeAccount;
    delete rec.codexAccount;
    return rec;
  }
  return normalizeAccounts(d, normalizeSettings(rec));
}

// Every record a map should hold, built from `base` (settings and accounts).
function buildMap(d, base) {
  const map = {};
  map[WORKSPACE] = normalizeRecord(d, WORKSPACE, { claudeAccount: base.claudeAccount, codexAccount: base.codexAccount });
  for (const kind of KINDS) map[viewKey(kind)] = normalizeRecord(d, viewKey(kind), { engine: base.engine, model: { ...base.model }, effort: base.effort, mode: base.mode });
  for (const p of profilesOfData(d)) {
    if (p && p.id && !p.kind) map[p.id] = normalizeRecord(d, p.id, { ...base, model: { ...base.model } });
  }
  return map;
}

// The map, migrating or repairing it first.
//
// First launch after silos: a store with no record of silos at all. Every
// existing tenant, view and the workspace account start from the values in use
// at that moment (the global mode and active accounts), so nothing changes for
// the operator. The model, effort and engine lived in the page's localStorage,
// which main cannot read, so the page reports them once (seed) and
// profileAssistantSeed = 'pending' records that the report is still owed.
//
// Damaged: silos were saved before (the map or the seed flag exists) but the
// map is not an object any more. The pre-upgrade globals are stale by then, so
// they are NOT used: everything is rebuilt from the built-in defaults, which
// means Approve and never Auto-run, and the default accounts. Residency checks
// are unchanged and simply judge against those accounts. The seed is not
// reopened, and one diagnostic line says what happened.
function ensure(store) {
  const d = dataOf(store);
  if (!d) return null;
  if (plainObject(d.profileAssistant)) return d.profileAssistant;
  const savedBefore = d.profileAssistant !== undefined || d.profileAssistantSeed === 'pending' || d.profileAssistantSeed === 'done';
  if (savedBefore) {
    d.profileAssistant = buildMap(d, builtinDefaults());
    d.profileAssistantSeed = 'done';
    diag('assistant settings: the saved per-profile settings were damaged, so every profile was reset to the defaults (Approve mode, default accounts).');
    return d.profileAssistant;
  }
  const base = builtinDefaults();
  if (MODES.includes(d.assistantMode)) base.mode = d.assistantMode;
  if (typeof d.activeClaudeAccount === 'string' && d.activeClaudeAccount) base.claudeAccount = d.activeClaudeAccount;
  if (typeof d.activeCodexAccount === 'string' && d.activeCodexAccount) base.codexAccount = d.activeCodexAccount;
  d.profileAssistant = buildMap(d, base);
  d.profileAssistantSeed = 'pending';
  return d.profileAssistant;
}

// The live record under key, created from defaults when the key is live and
// missing. A record that is present but not an object is damaged: rebuilt from
// defaults (Approve) with a diagnostic line. A key that is not live gets a
// throwaway default record that is never stored.
function record(store, key) {
  const map = ensure(store);
  const d = dataOf(store);
  if (!map) return freshRecord(key);
  if (!isLive(store, key)) return plainObject(map[key]) ? normalizeRecord(d, key, { ...map[key] }) : freshRecord(key);
  if (map[key] !== undefined && !plainObject(map[key])) {
    diag(`assistant settings: the saved settings for one profile were damaged, so that profile was reset to the defaults (Approve mode, default accounts).`);
    map[key] = freshRecord(key);
  }
  if (!map[key]) map[key] = freshRecord(key);
  return normalizeRecord(d, key, map[key]);
}

// The settings and accounts a profile uses, as a copy. Settings come from the
// profile's own silo, accounts from its account silo.
function get(store, ref) {
  const key = siloKey(store, ref);
  const acct = record(store, accountKey(key));
  const settings = key === WORKSPACE ? defaultSettings() : record(store, key);
  return { engine: settings.engine, model: { ...settings.model }, effort: settings.effort, mode: settings.mode, claudeAccount: acct.claudeAccount, codexAccount: acct.codexAccount };
}

// A copy for state pushes, with the key it came from.
function view(store, ref) {
  return { key: siloKey(store, ref), ...get(store, ref) };
}

function accountOf(store, ref, engine = 'claude') {
  const s = get(store, ref);
  return engine === 'codex' ? s.codexAccount : s.claudeAccount;
}

// Change one silo. patch may carry engine, model ({ engine, value } or
// { claude, codex }), effort, mode, claudeAccount, codexAccount. Invalid values
// and profiles that do not exist are refused rather than coerced, so a
// mis-wired or stale control cannot quietly change a profile it never showed.
// Returns { key, changed: [field...] } or { error }.
function set(store, ref, patch) {
  const d = dataOf(store);
  if (!d || !plainObject(patch)) return { error: 'Nothing to change.' };
  const key = siloKey(store, ref);
  if (!isLive(store, key)) return { error: 'That profile no longer exists.' };
  const settingsFields = ['engine', 'model', 'effort', 'mode'].filter((f) => f in patch);
  if (settingsFields.length && key === WORKSPACE) return { error: 'Settings belong to a profile or a workspace view.' };
  const cur = get(store, key);
  const next = { ...cur, model: { ...cur.model } };
  if ('engine' in patch) {
    if (!ENGINES.includes(patch.engine)) return { error: 'Unknown engine.' };
    next.engine = patch.engine;
  }
  if ('model' in patch) {
    const m = patch.model;
    const pairs = plainObject(m) && 'engine' in m ? [[m.engine, m.value]] : Object.entries(plainObject(m) ? m : {});
    if (!pairs.length) return { error: 'Unknown model.' };
    for (const [engine, value] of pairs) {
      const v = ENGINES.includes(engine) ? cleanModel(engine, value) : null;
      if (!v) return { error: 'That model is not offered for this engine.' };
      next.model[engine] = v;
    }
  }
  if ('effort' in patch) {
    if (!EFFORTS.includes(patch.effort)) return { error: 'Unknown effort.' };
    next.effort = patch.effort;
  }
  if ('mode' in patch) {
    if (!MODES.includes(patch.mode)) return { error: 'Unknown mode.' };
    next.mode = patch.mode;
  }
  for (const [field, engine] of [['claudeAccount', 'claude'], ['codexAccount', 'codex']]) {
    if (!(field in patch)) continue;
    const v = patch[field];
    if (typeof v !== 'string' || !v || !accountListed(d, engine, v)) return { error: 'That account is not set up.' };
    next[field] = v;
  }
  const changed = [];
  for (const f of ['engine', 'effort', 'mode', 'claudeAccount', 'codexAccount']) if (next[f] !== cur[f]) changed.push(f);
  if (next.model.claude !== cur.model.claude || next.model.codex !== cur.model.codex) changed.push('model');
  if (key !== WORKSPACE) {
    const s = record(store, key);
    s.engine = next.engine;
    s.model = next.model;
    s.effort = next.effort;
    s.mode = next.mode;
  }
  const a = record(store, accountKey(key));
  a.claudeAccount = next.claudeAccount;
  a.codexAccount = next.codexAccount;
  return { key, changed };
}

// The page's one-time report of what localStorage held before silos existed.
// legacy = { engines: { profileId: engine }, engine, model: { claude, codex },
// effort, mode }. Applied once, to every tenant and view silo. Each tenant and
// each view keeps the engine saved under its OWN profile id; the old global key
// fills in only where a profile had none. main's own saved mode outranks the
// page's copy. Returns true when it applied.
function seed(store, legacy) {
  const d = dataOf(store);
  const map = ensure(store);
  if (!d || !map || d.profileAssistantSeed !== 'pending') return false;
  const l = plainObject(legacy) ? legacy : {};
  const engines = plainObject(l.engines) ? l.engines : {};
  const profiles = profilesOfData(d);
  const legacyEngine = ENGINES.includes(l.engine) ? l.engine : null;
  const mainHadMode = MODES.includes(d.assistantMode);
  const model = plainObject(l.model) ? l.model : {};
  for (const key of Object.keys(map)) {
    if (key === WORKSPACE || !isLive(store, key)) continue;
    const s = record(store, key);
    let own = null;
    if (isViewKey(key)) {
      const kind = key.slice(WORKSPACE.length + 1);
      const p = profiles.find((x) => x && x.kind === kind && ENGINES.includes(engines[x.id]));
      own = p ? engines[p.id] : null;
    } else if (ENGINES.includes(engines[key])) {
      own = engines[key];
    }
    const engine = own || legacyEngine;
    if (engine && !s.engine) s.engine = engine;
    for (const e of ENGINES) {
      const v = cleanModel(e, model[e]);
      if (v) s.model[e] = v;
    }
    if (EFFORTS.includes(l.effort)) s.effort = l.effort;
    if (!mainHadMode && MODES.includes(l.mode)) s.mode = l.mode;
  }
  d.profileAssistantSeed = 'done';
  return true;
}

// Removing an account moves every silo that used it to 'default'. Returns the
// account silo keys that moved (tenant ids, 'workspace'), so the caller can say
// which profiles changed.
function removeAccount(store, engine, id) {
  const map = ensure(store);
  const field = engine === 'codex' ? 'codexAccount' : 'claudeAccount';
  const moved = [];
  if (!map || !id || id === 'default') return moved;
  for (const [key, s] of Object.entries(map)) {
    if (isViewKey(key)) continue;
    if (plainObject(s) && s[field] === id) {
      s[field] = 'default';
      moved.push(key);
    }
  }
  return moved;
}

// A tenant profile deleted: its silo goes with it. Workspace silos stay.
function drop(store, profileId) {
  const map = ensure(store);
  if (map && profileId && profileId !== WORKSPACE && !isViewKey(profileId) && map[profileId]) delete map[profileId];
}

// The profiles whose low-risk agreements a mode change on this silo ends: the
// tenant itself, or the profiles of that one view. Never any other profile.
function profilesOf(store, key) {
  const profiles = profilesOfData(dataOf(store));
  if (isViewKey(key)) {
    const kind = key.slice(WORKSPACE.length + 1);
    return profiles.filter((p) => p && p.kind === kind).map((p) => p.id);
  }
  if (key === WORKSPACE) return profiles.filter((p) => p && p.kind).map((p) => p.id);
  return profiles.some((p) => p && p.id === key && !p.kind) ? [key] : [];
}

const VIEW_LABEL = { dashboard: 'the Dashboard', email: 'Mailboxes', ticket: 'the Ticket Center', playbook: 'the Playbook Center' };
// How the operator reads a silo's name.
function siloLabel(store, key) {
  if (key === WORKSPACE) return 'the Dashboard, Ticket Center, Playbook Center and Mailboxes';
  if (isViewKey(key)) return VIEW_LABEL[key.slice(WORKSPACE.length + 1)];
  const p = profilesOfData(dataOf(store)).find((x) => x && x.id === key);
  return p && p.name ? `the ${p.name} profile` : 'a profile';
}

// The line the operator reads after removing an account that silos used, or ''
// when none did. A Custom API connection has no default to fall back to: its
// profiles move to whichever connection is left, named by `target`, and that
// may be another provider in another cloud, so the line says which.
function movedText(store, engine, keys, target = '') {
  if (!Array.isArray(keys) || !keys.length) return '';
  const names = keys.map((k) => siloLabel(store, k));
  const list = names.length === 1 ? names[0] : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
  const lead = list.charAt(0).toUpperCase() + list.slice(1);
  const one = keys.length === 1;
  if (engine === 'custom') {
    const now = target ? `${one ? 'is' : 'are'} now on ${target}` : `now ${one ? 'has' : 'have'} no Custom API connection`;
    return `${lead} ${one ? 'was' : 'were'} using that Custom API connection and ${now}.`;
  }
  const label = engine === 'codex' ? 'Codex' : 'Claude';
  return `${lead} ${one ? 'was' : 'were'} using that ${label} account and ${one ? 'is' : 'are'} now on the default ${label} account.`;
}

// What a run uses, captured once at its start. Explicit values in req win
// where they are valid (tests pin a mode), and everything else comes from the
// profile's silo. The accounts ALWAYS come from the silo: nothing a caller
// passes can put a run on a different account from the one its profile is set
// to.
//
// A background (scheduled) run keeps what it always did: the Claude engine,
// whatever engine the profile's chat is on, now with that profile's Claude
// model, effort and Claude account, in the scheduler's mode (Approve).
function runSettings(store, profile, req = {}) {
  const s = get(store, profile);
  const r = plainObject(req) ? req : {};
  if (r.background === true) {
    return { ...r, engine: 'claude', model: s.model.claude, effort: s.effort, mode: MODES.includes(r.mode) ? r.mode : 'approve', claudeAccount: s.claudeAccount, codexAccount: s.codexAccount };
  }
  const engine = ENGINES.includes(r.engine) ? r.engine : s.engine || 'claude';
  const model = typeof r.model === 'string' && r.model ? r.model : s.model[engine];
  const effort = EFFORTS.includes(r.effort) ? r.effort : s.effort;
  const mode = MODES.includes(r.mode) ? r.mode : s.mode;
  return { ...r, engine, model, effort, mode, claudeAccount: s.claudeAccount, codexAccount: s.codexAccount };
}

// What main's send handler passes to run for a message from the page.
//
// A message sent straight away runs on main's copy of the silo, not the values
// the page sent: main's copy is the one that is true when it arrives, even
// after a change made in the other window.
//
// A QUEUED message (payload.queued === true) keeps the model and effort the
// page captured when it was queued, and its mode is never looser than either
// the captured one or the silo's own when it fires. So a message typed in
// Read-only does not run in Auto-run because the profile was switched while it
// waited, and one captured in Auto-run cannot outrun a later switch to Approve
// or Read-only, which is the operator's brake. Each captured value must still
// be one the silo could hold (a model the engine offers, a known effort and
// mode); anything else falls back to the silo.
//
// The engine the message was typed into is kept, because it names the
// conversation the reply belongs to. A dictated message never runs in Auto-run
// (voice contract K4), queued or not.
function sendSettings(store, profile, payload = {}, dictatedMode = (m) => m) {
  const p = plainObject(payload) ? payload : {};
  const s = get(store, profile);
  const engine = ENGINES.includes(p.engine) ? p.engine : s.engine || 'claude';
  const dictated = p.dictated === true;
  const queued = p.queued === true;
  const model = (queued && cleanModel(engine, p.model)) || s.model[engine];
  const effort = queued && EFFORTS.includes(p.effort) ? p.effort : s.effort;
  const mode = queued && MODES.includes(p.mode) ? stricterMode(p.mode, s.mode) : s.mode;
  return { engine, model, effort, mode: dictatedMode(mode, dictated), dictated };
}

// Read-only is the strictest mode and Auto-run the loosest.
const MODE_STRICTNESS = { read: 0, approve: 1, auto: 2 };
function stricterMode(a, b) {
  return MODE_STRICTNESS[a] <= MODE_STRICTNESS[b] ? a : b;
}

// The fields of the page's send payload that main's send handler passes to
// sendSettings, and only those. main calls this, and so did
// upstream's silos test, so that test ran the call main actually makes rather
// than a richer one; the queued contract above was once dead in production for
// exactly that reason. The engine is the one main has already settled on.
function sendPayload(payload = {}, engine) {
  const p = plainObject(payload) ? payload : {};
  return {
    engine: ENGINES.includes(engine) ? engine : p.engine,
    dictated: p.dictated === true,
    queued: p.queued === true,
    model: p.model,
    effort: p.effort,
    mode: p.mode,
  };
}

module.exports = {
  WORKSPACE, KINDS, ENGINES, MODES, EFFORTS, DEFAULT_MODEL, MODEL_CHOICES, CODEX_MODEL_EFFORTS, LEGACY_MODEL_IDS,
  builtinDefaults, siloKey, accountKey, profileNamed, ensure, get, view, accountOf, set, seed, removeAccount, drop, profilesOf, siloLabel, movedText, runSettings, sendSettings, sendPayload,
};
