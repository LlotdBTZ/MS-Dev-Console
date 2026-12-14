// Operator-private sites: where the file lives, the rules an entry must pass,
// and what pressing one of their top-bar buttons costs.
//
// The file is local-portals.json in the APP-DATA folder
// (%APPDATA%\Flightdeck\local-portals.json), never in the packaged tree. An
// entry here names one operator's private site, and build.files matches
// "src/**/*", so a copy left in src would be packed into every installer built
// on that machine - including the public release - and one `git add -A` would
// commit it. package.json now excludes it explicitly, .gitignore keeps it out
// of the repo, and tests/unit/invariants.test.js fails if either guard is
// removed. A copy already sitting in src is migrated to app data once and then
// ignored; nothing here ever deletes it, because a packaged app must not
// delete files out of its own installation.
//
// Every entry is bound to ONE profile and is only ever opened under that
// profile, so it shares that profile's session partition and therefore its
// Microsoft sign-in. That is the whole point of the binding: the operator
// signs in to the site once, as the account that profile holds.
//
// Everything fails closed. An entry this module cannot fully vouch for - bad
// id, unknown category, not https, no profile, a profile that does not exist
// or sits in another cloud - is ignored entirely (no button, no catalog entry)
// and leaves one diagnostic line saying why.
//
// Pure apart from load(): no Electron, no catalog import. What it needs to
// judge an entry (the clouds, the categories, the built-in ids, the profiles)
// is passed in, so every rule can be tested without a packaged app.
'use strict';
const fs = require('fs');
const path = require('path');

const FILE_NAME = 'local-portals.json';
// Same shape as a built-in portal id, because a local entry becomes one: it is
// used as a tab id, a view key and a store key.
const ID_RE = /^[a-z0-9-]+$/;

const why = (err) => (err && err.message) || String(err);

// ---------------------------------------------------------------- the api block
//
// An entry may carry `api`, which says that this operator's site ALSO exposes
// an API an agent may call with a token minted from the bound profile's
// sign-in. It is deliberately here, in one operator's private app-data file,
// rather than in the product: these are one company's applications and must
// never become a feature of the public build.
//
// An entry with no api block is exactly what it was before and reaches
// nothing: no resource is registered for it and no tool is built for it. That
// is what makes "only this profile can reach these apps" structural - the
// entries carrying an api block are bound to one profile, so there is no
// separate check anyone can forget to write.

// The three applications this build knows how to talk to. A kind is not a
// label: it selects the request contract (which paths may be read, which
// named writes exist), so an unknown one cannot be honoured and the entry is
// refused rather than half-accepted.
const APP_KINDS = ['accounting', 'daybook', 'portal'];
// THE ATTRIBUTION SCOPE, and the reason this is a fixed string rather than
// anything the file may name.
//
// The token carries both the signed-in person's UPN and this scope. The
// application reads the scope to record that an AGENT acted FOR that person -
// "agent:flightdeck for user:<upn>" - instead of filing it as the person
// acting directly. Attributing an agent's action to a human in an append-only
// audit log is the defect this whole design exists to avoid, so a token asked
// for under any other scope is refused here: it would still be a valid token,
// and the application would still act on it, with nothing in it to say an
// agent was involved.
const AGENT_SCOPE = 'Agent.Act';
// api://<app id>, or the bare app id for a registration that has no identifier
// URI (Daybook has none, and its Easy Auth allows only the bare client id).
const AUDIENCE_RE = /^(api:\/\/)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The api block of one entry, checked. Returns { api } or { why }, and an
// entry whose block does not pass is rejected WHOLE, exactly as it is for a
// bad url or an unknown profile: a half-accepted entry that still opens in a
// tab but silently reaches no API is the shape that gets debugged for an hour.
function checkApi(raw, origin, kinds) {
  if (raw === undefined) return { api: null };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { why: 'its api is not an object' };
  const kind = typeof raw.kind === 'string' ? raw.kind.trim() : '';
  if (!APP_KINDS.includes(kind)) {
    return { why: '"' + kind + '" is not an application kind this build can talk to (' + APP_KINDS.join(', ') + ')' };
  }
  if (kinds.has(kind)) return { why: 'another entry is already the ' + kind + ' application' };
  const audience = typeof raw.audience === 'string' ? raw.audience.trim() : '';
  if (!AUDIENCE_RE.test(audience)) {
    return { why: 'its api audience must be api://<app id> or a bare app id, and is "' + audience + '"' };
  }
  const scope = typeof raw.scope === 'string' ? raw.scope.trim() : '';
  if (scope !== AGENT_SCOPE) {
    return { why: 'its api scope must be ' + AGENT_SCOPE + ', the scope that tells the application an agent is acting for the signed-in person, and is "' + scope + '"' };
  }
  return { api: { kind, audience, scope, scopeUri: audience + '/' + scope, origin } };
}

// Read the operator's file out of app data, seeding it once from a copy left
// in the source tree by an earlier build. Returns the parsed JSON, or null
// when there is nothing to read: no file is the normal case and is never an
// error, so a machine without one simply gets no buttons and no extra portals.
function load({ dir, seed } = {}) {
  const notes = [];
  if (!dir) return { configured: null, notes, file: null };
  const file = path.join(dir, FILE_NAME);
  let present = false;
  try { present = fs.existsSync(file); } catch { present = false; }
  if (!present && seed) {
    try {
      if (fs.existsSync(seed)) {
        fs.mkdirSync(dir, { recursive: true });
        fs.copyFileSync(seed, file);
        present = true;
        notes.push('copied ' + seed + ' to ' + file + ' once. The app-data copy is the source of truth from now on.');
      }
    } catch (err) {
      notes.push('could not copy ' + seed + ' to ' + file + ': ' + why(err));
    }
  }
  if (!present) return { configured: null, notes, file };
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    notes.push('could not read ' + file + ': ' + why(err));
    return { configured: null, notes, file };
  }
  try {
    return { configured: JSON.parse(raw), notes, file };
  } catch (err) {
    notes.push(file + ' is not valid JSON, so no local site was loaded: ' + why(err));
    return { configured: null, notes, file };
  }
}

// One entry, checked against everything this build knows. Returns either
// { entry } or { why }, never a half-accepted entry.
function check(raw, { cloud, categories, taken, profiles, kinds }) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { why: 'it is not an object' };
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!ID_RE.test(id)) return { id, why: 'an id must be lower-case letters, digits and hyphens' };
  // The favorites' own prefix (src/favorites.js). main resolves a tab whose id
  // starts with it in the favorites list alone, so an entry under one would be
  // hidden behind a favorite, or never open at all.
  if (id.startsWith('fav-')) return { id, why: 'an id starting with fav- belongs to the favorites' };
  if (taken.has(id)) return { id, why: 'that id already belongs to a built-in portal or to an earlier entry' };
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) return { id, why: 'it has no name' };
  const short = typeof raw.short === 'string' ? raw.short.trim() : '';
  const category = typeof raw.category === 'string' && raw.category.trim() ? raw.category.trim() : 'Other';
  if (!categories.includes(category)) return { id, why: '"' + category + '" is not a category this build has' };
  const url = typeof raw.url === 'string' ? raw.url.trim() : '';
  let parsed = null;
  try { parsed = new URL(url); } catch { return { id, why: 'its url is not a url' }; }
  // https only. A private site is reached through the same profile session as
  // the Microsoft portals; http would carry that session in the clear.
  if (parsed.protocol !== 'https:') return { id, why: 'its url is not https' };
  if (raw.nav !== undefined && typeof raw.nav !== 'boolean') return { id, why: 'nav must be true or false' };
  const profileId = typeof raw.profile === 'string' ? raw.profile.trim() : '';
  if (!profileId) return { id, why: 'it names no profile, and an entry is only ever opened under the profile it is bound to' };
  const profile = (Array.isArray(profiles) ? profiles : []).find((p) => p && p.id === profileId) || null;
  if (!profile) return { id, why: 'profile ' + profileId + ' does not exist on this machine' };
  // A kinded profile is a workspace (Mailboxes, the Centers, the Dashboard),
  // not a tenant sign-in, so binding a site to one would name a session that
  // holds no Microsoft account for it.
  if (profile.kind) return { id, why: 'profile ' + profileId + ' is the ' + (profile.name || profile.kind) + ' workspace, not a tenant profile' };
  if (profile.cloud !== cloud) return { id, why: 'profile ' + profileId + ' is in ' + profile.cloud + ', not ' + cloud };
  const profileName = typeof raw.profileName === 'string' && raw.profileName.trim() ? raw.profileName.trim() : (profile.name || profileId);
  // The api block is checked against the entry's OWN origin, so the host an
  // agent can reach is the host the operator wrote in this entry and can never
  // be named separately.
  const apiOut = checkApi(raw.api, parsed.origin, kinds instanceof Set ? kinds : new Set());
  if (apiOut.why) return { id, why: apiOut.why };
  return {
    id,
    entry: {
      cloud,
      id,
      name,
      short: short || name,
      url: parsed.href,
      category,
      nav: raw.nav === true,
      profile: profileId,
      profileName,
      // null for every ordinary entry, which is every entry in the public
      // product. Only a non-null api makes an entry reachable by an agent.
      api: apiOut.api,
    },
  };
}

// The whole file, checked. Returns the entries that passed and one diagnostic
// line for every section and every entry that did not.
function validate(configured, opts = {}) {
  const notes = [];
  const entries = [];
  if (configured === null || configured === undefined) return { entries, notes };
  if (typeof configured !== 'object' || Array.isArray(configured)) {
    notes.push('ignored the file: it must be an object keyed by cloud');
    return { entries, notes };
  }
  const clouds = Array.isArray(opts.clouds) ? opts.clouds : [];
  const categories = Array.isArray(opts.categories) ? opts.categories : [];
  const builtinIds = opts.builtinIds && typeof opts.builtinIds === 'object' ? opts.builtinIds : {};
  const profiles = Array.isArray(opts.profiles) ? opts.profiles : [];
  for (const cloud of Object.keys(configured)) {
    if (!clouds.includes(cloud)) {
      notes.push('ignored the "' + cloud + '" section: not a cloud this build has');
      continue;
    }
    const list = configured[cloud];
    if (!Array.isArray(list)) {
      notes.push('ignored the "' + cloud + '" section: it must be an array of entries');
      continue;
    }
    const taken = new Set(Array.isArray(builtinIds[cloud]) ? builtinIds[cloud] : []);
    // One application of each kind, per cloud. Two entries claiming to be the
    // accounting API would make "the accounting app" ambiguous at the exact
    // moment a tool has to decide which host to send a write to.
    const kinds = new Set();
    for (const raw of list) {
      const out = check(raw, { cloud, categories, taken, profiles, kinds });
      if (!out.entry) {
        notes.push('ignored ' + cloud + '/' + (out.id || 'an entry') + ': ' + out.why);
        continue;
      }
      entries.push(out.entry);
      taken.add(out.entry.id);
      if (out.entry.api) kinds.add(out.entry.api.kind);
    }
  }
  return { entries, notes };
}

// The applications one PROFILE may reach, from entries that passed validation.
// This is the only door: an entry with no api block is not an application, and
// an entry bound to another profile is not this profile's. Both facts come
// from the entry itself, so no caller can widen either by forgetting a check.
function apiApps(entries, profileId) {
  if (!profileId) return [];
  return shapeApps((Array.isArray(entries) ? entries : []).filter((e) => e && e.api && e.profile === profileId));
}

// EVERY configured application, whatever profile it is bound to. Used for ONE
// thing: telling the token broker which resources exist, which is a host and a
// scope and nothing about who may ask. Authorization stays where it was - only
// the bound profile is ever built tools - and this is deliberately a separate
// function so that neither can be got by calling the other with a missing
// argument.
function allApiApps(entries) {
  return shapeApps((Array.isArray(entries) ? entries : []).filter((e) => e && e.api));
}

function shapeApps(list) {
  return list
    .map((e) => ({
      id: e.id,
      // The broker resource this application is reached through, and the reason
      // it is not just the kind: the file is keyed by cloud, and one id is only
      // unique within its cloud. Keying a token cache on "accounting" alone
      // would have a Commercial application and a Government one share an
      // entry, and whichever registered last would own the host that the
      // other's token was sent to.
      key: e.cloud + ':' + e.id,
      cloud: e.cloud,
      name: e.name,
      kind: e.api.kind,
      origin: e.api.origin,
      audience: e.api.audience,
      scope: e.api.scope,
      scopeUri: e.api.scopeUri,
      profile: e.profile,
    }));
}

// The entries that get their own top-bar button. The rest join the catalog for
// their cloud instead (portals.js applyLocalPortals); never both.
function navEntries(entries) {
  return (Array.isArray(entries) ? entries : []).filter((e) => e && e.nav === true);
}

// What a run on the profile being left is called in the sentence below.
const ENGINE_NAME = { claude: 'Claude', codex: 'Codex', custom: 'custom API' };

// The plain sentence the operator is asked to confirm, or null when the switch
// costs nothing. Only true things: a profile switch ends a low-risk agreement
// on the profile being left (Assistant.lowriskProfileSwitched), and ending an
// agreement interrupts a Codex run on that profile but not a Claude one, which
// carries on with every change stopping for a card again.
function switchWarning({ fromName, toName, agreement, engine } = {}) {
  const from = fromName || 'this profile';
  const to = toName || 'the bound profile';
  const run = engine ? (ENGINE_NAME[engine] || 'assistant') : null;
  if (!agreement && !run) return null;
  if (agreement && engine === 'codex') {
    return 'Switching to ' + to + ' ends the low-risk agreement on ' + from + ', and ending it stops the Codex run going there.';
  }
  if (agreement && run) {
    return 'Switching to ' + to + ' ends the low-risk agreement on ' + from + '. The ' + run + ' run there keeps going, but every change it makes from now on stops for approval again.';
  }
  if (agreement) {
    return 'Switching to ' + to + ' ends the low-risk agreement on ' + from + ', so the agent there goes back to asking for every change.';
  }
  return from + ' has a ' + run + ' run going. Switching to ' + to + ' leaves it running with nothing on screen watching it.';
}

// What the button press has to do: which profile to land on, whether that is a
// switch, and what to ask first. The caller carries the plan out; nothing here
// touches the app.
function switchPlan(opts = {}) {
  const entry = opts.entry || {};
  const plan = {
    portalId: entry.id || null,
    profileId: entry.profile || null,
    needsSwitch: false,
    confirm: null,
  };
  if (!plan.profileId) return plan; // an unbound entry never reached here
  plan.needsSwitch = plan.profileId !== opts.activeProfileId;
  if (!plan.needsSwitch) return plan;
  plan.confirm = switchWarning({
    fromName: opts.activeProfileName,
    toName: opts.targetName || entry.profileName,
    agreement: opts.agreement === true,
    engine: typeof opts.engine === 'string' && opts.engine ? opts.engine : null,
  });
  return plan;
}

module.exports = { FILE_NAME, APP_KINDS, AGENT_SCOPE, load, validate, apiApps, allApiApps, navEntries, switchPlan, switchWarning };
