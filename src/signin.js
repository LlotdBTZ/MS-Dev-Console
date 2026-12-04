// Which Microsoft account a profile's connection actually holds a token for,
// what signing that connection out costs, and how to tell a Graph 403 that means
// "this account lost its roles" from one that means "nobody has consented this
// permission yet".
//
// It exists because Flightdeck holds its own token per profile. Signing in to
// the browser or the portal changes nothing here, so when an operator moves
// their admin account - a new UPN, the old one stripped of Global Administrator
// - every read keeps going out as the old account and every refusal reads like a
// missing consent. Nothing on screen said which account the token belonged to,
// and there was no way to drop it short of removing the connection.
//
// Pure and headless: main.js loads electron and assistant.js loads a store, this
// loads neither, so every rule here can be tested as behaviour,
// headless.
'use strict';
const { signInName } = require('./mailbox-auth');
const { SIGN_IN_CONTROL: AZURE_CLI_SIGN_IN } = require('./azure-cli');

// The action the operator is sent to, named once. The wording an agent's tool
// result uses, the wording the fleet report uses and the button in the UI all
// take it from here, so none of them can point at an action the others do not
// offer.
// It is the label on the button, letter for letter, because a message naming an
// action the operator cannot find is worse than no advice. MAILBOX_ACTION is the
// mailbox row's, which is a different control doing a different thing: a mailbox
// is held to one account by the central check, so it can be signed in again but
// never switched.
const SWITCH_ACTION = 'Switch Microsoft account';
const MAILBOX_ACTION = 'Sign in again';

// WHERE that control is, said in the same breath as its name.
//
// The second half of the incident this file exists for: the operator was told,
// correctly, that the account behind the token was not the one he was signed in
// as - and the control that fixes it was one menu away and he did not know it
// existed. A message that describes a problem without naming the control and
// where to find it costs a day whatever else it gets right, so every surface
// that offers the switch takes this whole phrase rather than the label alone.
const SWITCH_WHERE = 'in the profile menu';
function switchAdvice() {
  return `use ${SWITCH_ACTION} ${SWITCH_WHERE}`;
}

// Graph error codes that are ONLY ever a role refusal. Reading sign-in logs as
// an account with no directory role that may read them answers exactly this,
// and no consent of any scope changes it.
const ROLE_CODES = new Set(['authentication_requestfromunsupporteduserrole']);

// Codes whose MESSAGE may be read for a role refusal. Everything outside this
// pair is decided on its code alone or not at all.
//
// The message half of this classifier reads text the TENANT writes: a Conditional
// Access or Azure Policy deny can carry whatever an administrator typed, and a
// deny that happened to say "requires the ... role" was being reported as "your
// account lost its roles, do not elevate" - advice that sends the operator to
// re-sign-in for a refusal a policy made on purpose. Two Microsoft-owned codes,
// and only on a Graph response, is as far as free text is trusted.
const ROLE_MESSAGE_CODES = new Set(['accessdenied', 'authorization_requestdenied']);

// The resources whose responses come from Microsoft Graph. ARM and Exchange are
// absent on purpose: ARM refusals are RBAC assignments on a scope or a policy
// deny, a different failure with a different fix, and this classifier has no
// business wording them.
const calendarEditResource = 'calendar' + 'Edit';
const GRAPH_RESOURCES = new Set(['graph', 'graphx', 'mail', 'calendar', calendarEditResource]);

// A 403 body that names a ROLE the caller does not hold. Every one of these
// mentions a role on purpose: the classic consent refusal ("Insufficient
// privileges to complete the operation.") names none, and must keep going down
// the elevation path rather than being reported as a lost role.
const ROLE_PHRASES = [
  /\bnot in (?:the |an |any )?allowed roles?\b/i,
  /\ballowed roles?\b/i,
  /\brequired roles?\b/i,
  /\bone of the following roles\b/i,
  /\brole assignment\b/i,
  /\bunsupported user role\b/i,
  /\brequires? (?:the |a |an )?[\w .'-]{0,40}\brole\b/i,
];

// ... unless the same message is talking about consent or scopes, in which case
// it is the elevation path's, whatever else it says. graph_elevate consents
// those, and sending the operator to switch account instead would cost them a
// sign-in and fix nothing.
const CONSENT_PHRASES = [/\bconsent\b/i, /\bscopes?\b/i, /\bdelegated permission/i];

// The code and message out of a Graph or ARM error body, whatever shape it came
// in. Never the body itself: a 403 body can carry request ids and claims, and
// none of that belongs in a message or a log.
function errorOf(json) {
  const body = json && typeof json === 'object' ? json : {};
  const err = body.error;
  if (typeof err === 'string') return { code: err, message: String(body.error_description || '') };
  if (err && typeof err === 'object') return { code: String(err.code || ''), message: String(err.message || '') };
  return { code: '', message: '' };
}

// Whether a response is a 403 the signed-in account's ROLES caused, as
// { code, message }, or null for anything else. resource is where the response
// came FROM and is required: an answer that did not come from Graph is never
// classified here, and neither is one with no resource named, so a caller that
// forgets gets silence rather than a wrong diagnosis. Null is the safe answer -
// it leaves the existing elevation path exactly as it was.
function roleLoss(res, resource) {
  if (!res || res.status !== 403) return null;
  if (!GRAPH_RESOURCES.has(resource)) return null;
  const { code, message } = errorOf(res.json);
  const lower = code.trim().toLowerCase();
  if (ROLE_CODES.has(lower)) return { code: code.trim(), message };
  if (!ROLE_MESSAGE_CODES.has(lower)) return null;
  if (!ROLE_PHRASES.some((re) => re.test(message))) return null;
  if (CONSENT_PHRASES.some((re) => re.test(message))) return null;
  return { code: code.trim(), message };
}

// How a role refusal is reported, wherever it is reported: an agent's tool
// result, the fleet report, the connection panel. It names the account, because
// the whole failure is that the account is not the one the operator thinks, and
// it names the control that fixes it - by the label that control actually
// carries. A mailbox is offered no switch, because the central account check
// refuses any other account for it. It never carries the 403 body.
function roleLossText(upn, loss, kind) {
  const who = signInName(upn);
  const named = who ? `the signed-in account (${who})` : 'the signed-in account';
  const code = loss && loss.code ? ` Microsoft answered ${loss.code}.` : '';
  const next = kind === 'mailbox'
    ? `This mailbox is held to its own account, so it cannot be switched: the roles have to be put back on that account.`
    : `Consenting more permissions cannot fix that: ${switchAdvice()} to sign in as an account that holds the roles, or have the roles put back on this one.`;
  return `This failed with HTTP 403 because ${named} no longer has the roles this needs.${code} ${next}`;
}

// "a", "a and b", "a, b and c".
function listPhrase(items) {
  const list = (Array.isArray(items) ? items : []).filter(Boolean);
  if (list.length <= 1) return list[0] || '';
  return list.slice(0, -1).join(', ') + ' and ' + list[list.length - 1];
}

// What each token resource lets the operator do, in their words. A sign-out
// message says what stopped working, never which resource key held a token.
const RESOURCE_NAMES = {
  graph: 'the directory',
  graphx: 'the directory',
  arm: 'Azure',
  exchange: 'Exchange Online',
  mail: 'mail',
  calendar: 'the calendar',
  [calendarEditResource]: 'calendar edits',
};

function resourcePhrase(resources) {
  return listPhrase([...new Set((Array.isArray(resources) ? resources : []).map((r) => RESOURCE_NAMES[r]).filter(Boolean))]);
}

// What the operator is told after signing one connection out: what is
// disconnected now, what was deliberately left alone, and what happens the next
// time they sign in. Nothing here is derived from a token.
// powershell lists what a killed PowerShell session was connected to, or is
// empty. portalTabs says whether this connection has portal views open, which
// sign out deliberately does NOT touch. azureCli says whether a tenant
// profile's isolated Azure CLI home may still hold a sign-in, which sign out
// does not touch either.
function signOutText({ label = '', mailbox = false, resources = [], powershell = [], portalTabs = false, azureCli = false } = {}) {
  const who = signInName(label) || (mailbox ? 'This mailbox' : 'This profile');
  const held = resourcePhrase(resources);
  const cli = !!azureCli && !mailbox;
  // "nothing can read or change it" used to be flat wrong: it named the
  // directory and Azure while the profile's portal tabs stayed fully signed in
  // on the same session, and while an agent's PowerShell session kept running
  // as the account just signed out. Both are said now, and the PowerShell one is
  // said because it is no longer true - the session is ended. The profile's
  // Azure CLI home is the same kind of case: Terraform, container builds and
  // shell commands authenticate from it, not from this sign-in, so while it may
  // still be signed in the claim is limited to what used this sign-in.
  const reach = cli
    ? 'nothing in Microsoft Dev Console that used it can read or change it'
    : 'nothing Microsoft Dev Console does can read or change it';
  const what = held
    ? `Microsoft Dev Console's own Microsoft sign-in for ${held} is gone, so ${reach} until you sign in again, and no background read can sign it back in.`
    : 'Microsoft Dev Console was not holding a Microsoft sign-in for it, so nothing was disconnected.';
  const azure = cli
    ? ` This profile's own Azure CLI sign-in is separate and was not signed out: Terraform, container builds and shell commands can go on reaching the tenant with it until it expires, or until ${AZURE_CLI_SIGN_IN} signs it in as another account.`
    : '';
  const ps = powershell.length
    ? ` Its PowerShell session was ended, so nothing can go on running there as the account that was signed in.`
    : '';
  const portals = portalTabs
    ? ` Portal tabs open in this profile are still signed in: Microsoft Dev Console does not clear that browser session, so close them or sign out inside the portal if that matters.`
    : '';
  const kept = mailbox
    ? 'The mailbox itself, its Drafts, Calendar and Calendar edits switches and its residency pinning are untouched.'
    : 'The profile, its settings, its tabs, its project and its saved portal sign-in are untouched.';
  // A mailbox is held to one account by the central check, so promising a free
  // choice in the chooser was a promise the next sign-in would break.
  const next = mailbox
    ? 'The next sign-in shows the Microsoft account chooser, and it has to be answered with the account this mailbox was connected with: Microsoft Dev Console keeps nothing from any other.'
    : 'The next sign-in shows the Microsoft account chooser, and whichever account is picked there is the one this connection holds from then on.';
  return `${who} is signed out of Microsoft. ${what}${ps}${azure}${portals} ${kept} ${next}`;
}

// A host name with at least two labels and nothing but label characters: what a
// profile's `tenant` has to look like before anything is said about it. That
// field is free text the operator types, and it is just as often a nickname
// ("Contoso"), the onmicrosoft PREFIX alone, or a pasted URL. None of those can
// be compared with an account's domain, so none of them produces a warning: a
// warning nobody can act on is worse than silence.
const DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

function looksLikeDomain(value) {
  const s = signInName(value);
  return !!(s && !s.includes('@') && DOMAIN.test(s));
}

// The domain half of a sign-in name, lowercased, or null when there is not one
// to read.
function domainOf(upn) {
  const s = signInName(upn);
  if (!s) return null;
  const at = s.lastIndexOf('@');
  if (at < 1 || at === s.length - 1) return null;
  return s.slice(at + 1).toLowerCase();
}

// A tenant id, lowercased, or null. Microsoft's `tid` is a GUID; anything else
// is not recorded and not compared, so junk can neither reach the store nor
// produce a warning.
const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function tenantIdOf(value) {
  const s = signInName(value);
  return s && TENANT_ID.test(s.toLowerCase()) ? s.toLowerCase() : null;
}

// The domains a profile's `tenant` field can be compared against, best first.
//
// The field is NOT stored as typed: profile-save strips a trailing
// .onmicrosoft.com/.us (main.js, the profile-save handler), so a tenant entered
// as contoso.onmicrosoft.com is held as "contoso". Comparing that bare label
// with an account domain was comparing against a value the store can never
// hold, which made the whole fallback dead for exactly the tenants it was
// written for. A single label is put back together with the onmicrosoft domain
// of its own cloud; anything that is already a domain is used as it is;
// anything else (free text, a pasted URL) yields nothing and says nothing.
const ONMICROSOFT = { commercial: 'onmicrosoft.com', gcchigh: 'onmicrosoft.us' };

function tenantDomainsOf(tenant, cloud) {
  const want = signInName(tenant);
  if (!want) return [];
  if (looksLikeDomain(want)) return [want.toLowerCase()];
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/i.test(want)) return [];
  return [want.toLowerCase() + '.' + (ONMICROSOFT[cloud] || ONMICROSOFT.commercial)];
}

// The DOMAIN guess: whether the account's domain is outside the domain a profile
// names, as { tenant, account, domain }, or null.
//
// Only ever a fallback now, and a poor one, which is why it is no longer the
// rule. A tenant holds many verified domains, so an admin signing in as
// admin@contoso.com in a profile named contosoltd.onmicrosoft.com is the NORMAL
// case and got this warning every time - and a warning that fires every time is
// one the operator learns to ignore. The tenant the token itself names decides
// instead (tenantWarning below); this is used only while no tenant id has been
// recorded for a connection yet.
//
// Null whenever it cannot tell: no live account, no readable domain, or a
// `tenant` that is not a domain at all. A subdomain of the named tenant counts
// as a match.
function crossTenant(tenant, live, cloud) {
  const wanted = tenantDomainsOf(tenant, cloud);
  if (!wanted.length) return null;
  const got = domainOf(live);
  if (!got) return null;
  if (wanted.some((w) => got === w || got.endsWith('.' + w))) return null;
  return { tenant: wanted[0], account: signInName(live), domain: got };
}

// What, if anything, to say about the tenant a connection is signed in to.
// Returns null, or the warning as { reason, ... }. A WARNING, never a block:
// nothing anywhere branches on it.
//
//   tenantId   the tenant this connection is recorded in, as the `tid` claim of
//              the id_token of its last completed authorization said.
//   tenantWas  the tenant it was recorded in BEFORE that authorization, when
//              that one landed somewhere else. This is the whole signal: the
//              sign-in moved tenant.
//   tenant     the domain the profile names, for the fallback only.
//   live       the account signed in.
//
// The order matters, and it is the point of this change:
//
//   1. The sign-in moved to another tenant -> say so, naming the account and
//      both tenants. This is a fact from the token, not a guess.
//   2. A tenant id is recorded and the sign-in stayed in it -> say NOTHING,
//      whatever the domains look like. This is the case the domain rule kept
//      getting wrong.
//   3. Nothing recorded yet (an existing install, or a connection that has not
//      signed in since this shipped) -> fall back to the domain guess, caveat
//      and all. A connection with nothing recorded and nothing comparable stays
//      silent: the absence of a tenant id is not itself worth a word.
function tenantWarning({ tenant = null, live = null, tenantId = null, tenantWas = null, cloud = null } = {}) {
  const account = signInName(live);
  const now = tenantIdOf(tenantId);
  const was = tenantIdOf(tenantWas);
  if (was && now && was !== now) return { reason: 'tenant-changed', account, was, now, tenant: null, domain: null };
  if (now) return null;
  const domain = crossTenant(tenant, account, cloud);
  return domain ? { reason: 'domain', ...domain } : null;
}

// The one sentence a tenant warning reads as.
function tenantWarningText(w) {
  const who = (w && w.account) || 'This connection';
  if (w && w.reason === 'tenant-changed') {
    return `${who} is in a different Microsoft tenant than this connection was signed in to before (was ${w.was}, now ${w.now}), so check it is the one you meant.`;
  }
  return `${who} is not in ${w.tenant}, the tenant this profile names, which may still be fine if that tenant has more than one domain.`;
}

// Records on a TENANT profile the tenant its sign-in actually landed in, the way
// recordConfirmedUpn records a confirmed UPN on a mailbox. Returns null when
// there is nothing to record, or { was, now, changed }: `was` is what was
// recorded before, which is what tells a move apart from a first capture.
//
// Mailboxes are deliberately never recorded. The cross-tenant warning never
// reaches one - a mailbox is already held to a single account by the central
// check - so a tenant id there would be state with no reader.
function recordTenantId(profiles, profile, tenantId) {
  const id = profile && typeof profile.id === 'string' ? profile.id : '';
  if (!id || id.startsWith(MAILBOX_PREFIX)) return null;
  const now = tenantIdOf(tenantId);
  if (!now) return null;
  const p = (Array.isArray(profiles) ? profiles : []).find((x) => x && x.id === id);
  if (!p || p.kind) return null;
  const was = tenantIdOf(p.graphTenantId);
  if (was === now) return { was, now, changed: false };
  p.graphTenantId = now;
  // The SharePoint host prefix main caches on the profile comes from the
  // tenant's initial domain, so it belongs to the tenant the profile just left.
  // Every sign-in reports its tenant here, which makes this the one place a
  // switch, a follow and any other move all pass. A first capture is no move,
  // so a prefix cached before tenant ids were recorded is kept.
  if (was) {
    delete p.spoPrefix;
    delete p.spoTenantId;
  }
  return { was, now, changed: true };
}

// The cached SharePoint host prefix, or null when it cannot be trusted: one
// resolved in another tenant than the one the profile is now signed in to. A
// prefix with no tenant beside it predates that record and is used as before.
function cachedSpoPrefix(profile) {
  const prefix = profile && typeof profile.spoPrefix === 'string' ? profile.spoPrefix : '';
  if (!prefix) return null;
  const resolvedIn = tenantIdOf(profile.spoTenantId);
  const now = tenantIdOf(profile.graphTenantId);
  return resolvedIn && now && resolvedIn !== now ? null : prefix;
}

// The account a connection holds, as the page shows it.
//
//   stored    the sign-in name Flightdeck recorded for this connection: a
//             mailbox's own UPN, or the UPN a tenant profile's token was last
//             confirmed as.
//   live      what GET /me answered just now, or null when it was not asked or
//             could not answer.
//   saved     a tenant profile's saved portal sign-in (its username). It is the
//             operator's own statement of whose profile this is, and it is NOT
//             what the token follows, so a difference is worth saying and is
//             never silently corrected either way.
//   tenantId  the tenant this connection is recorded in (the `tid` of its last
//             completed authorization), and tenantWas the tenant it was in
//             before that authorization when it moved. Together they decide the
//             tenant warning; see tenantWarning above.
//   tenant    the domain a TENANT profile names, used only as the fallback while
//             no tenant id has been recorded. Always null for a mailbox
//             connection: a mailbox is already held to one account by the
//             central check, so there is nothing a domain guess could add and a
//             wrong guess would only nag.
//   connected whether a token or refresh token is being held at all.
//   error     one already-worded sentence about why the live answer is missing.
//
// drift is the fact the operator cannot otherwise see: the connection is
// answering as one account while Flightdeck had recorded another.
// switched: this view is being built to report a switch the operator just made.
// Drift is then suppressed, because the account differing from what was recorded
// is the thing they asked for, not a fact about the connection they need warning
// about: the panel was flagging a successful switch in the attention colour and
// describing a recorded value it had already overwritten.
function connectionView({ stored = null, live = null, saved = null, tenant = null, tenantId = null, tenantWas = null, cloud = null, connected = false, switched = false, error = null } = {}) {
  const s = signInName(stored);
  const l = signInName(live);
  const v = signInName(saved);
  const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
  const view = {
    connected: !!connected,
    stored: s,
    live: l,
    saved: v,
    drift: !switched && !!(s && l) && !same(s, l),
    savedDrift: !!(v && l) && !same(v, l),
    tenantId: tenantIdOf(tenantId),
    crossTenant: tenantWarning({ tenant, live: l, tenantId, tenantWas, cloud }),
    error: (typeof error === 'string' && error.trim()) || null,
  };
  view.line = connectionLine(view);
  return view;
}

// One plain paragraph for whatever surface shows a connection.
function connectionLine(view) {
  const parts = [];
  // Whether anything is held is decided FIRST. It used to be the last resort,
  // reached only when there was no stored name either - and a mailbox always has
  // one, and a tenant profile gets one the first time its panel is opened. So a
  // connection the operator had just signed out read "Signed in to Microsoft as
  // <the account they had just dropped> when Flightdeck last confirmed it.",
  // which is the sentence meant for a connection that IS signed in and whose
  // /me could not be read.
  if (!view.connected) {
    parts.push('Not signed in to Microsoft. Nothing here can read or change it until you sign in.');
    if (view.live || view.stored) parts.push(`Microsoft Dev Console last confirmed this connection as ${view.live || view.stored}.`);
    if (view.saved) parts.push(`This profile's saved portal sign-in is ${view.saved}, which is only used to fill portal sign-in pages.`);
    if (view.error) parts.push(view.error);
    return parts.join(' ');
  }
  if (view.live) parts.push(`Signed in to Microsoft as ${view.live}.`);
  else if (view.stored) parts.push(`Signed in to Microsoft as ${view.stored} when Microsoft Dev Console last confirmed it.`);
  else parts.push('Signed in to Microsoft, but which account could not be read just now.');
  if (view.drift) parts.push(`Microsoft Dev Console had recorded ${view.stored} for this connection, so the account behind it has changed.`);
  // One sentence, naming the account and either the tenant it moved away from or
  // the tenant the profile names. It is a warning to read, not a refusal:
  // nothing anywhere acts on it.
  if (view.crossTenant) parts.push(tenantWarningText(view.crossTenant));
  if (view.savedDrift) parts.push(`This profile's saved portal sign-in is ${view.saved}, which is a different account.`);
  if (view.error) parts.push(view.error);
  return parts.join(' ');
}

// Every mailbox auth profile id is this prefix and the mailbox id
// (mailboxAuthProfile in mailbox-auth.js builds them, and the test pins the two
// together so they cannot drift).
const MAILBOX_PREFIX = 'mbx-';

// The connection an id names, read out of the stored data, or null.
//
// null is a refusal, and every caller must treat it as one. A page that names a
// profile deleted since it was drawn, a mailbox that has been removed, an empty
// id, or one of the kinded workspace profiles - the Dashboard, Mailboxes, the
// Playbook and Ticket Centers, none of which holds a Microsoft sign-in of its
// own - must not fall back to whichever profile happens to be active: signing
// that one out, or opening a chooser for it, is a change nobody asked for. This
// is the same rule silos.profileNamed applies to a settings write.
//
//   stored  the sign-in name recorded for this connection: a mailbox's UPN (or
//           its address, for one connected before UPNs were kept), or the UPN a
//           tenant profile's token was last confirmed as.
//   saved   a tenant profile's saved portal sign-in. Shown, never followed: it
//           fills portal sign-in pages and decides nothing about the token.
//   resource the Graph resource a sign-in for this connection is minted on.
function connectionTarget(data, id) {
  const raw = typeof id === 'string' ? id.trim() : '';
  if (!raw) return null;
  const d = data && typeof data === 'object' ? data : {};
  if (raw.startsWith(MAILBOX_PREFIX)) {
    const mailboxId = raw.slice(MAILBOX_PREFIX.length);
    const mbx = (Array.isArray(d.mailboxes) ? d.mailboxes : []).find((m) => m && m.id === mailboxId);
    if (!mailboxId || !mbx) return null;
    return {
      kind: 'mailbox',
      id: raw,
      mailboxId,
      mbx,
      profile: null,
      cloud: mbx.cloud || 'commercial',
      label: signInName(mbx.org) || signInName(mbx.email) || 'This mailbox',
      resource: 'mail',
      stored: signInName(mbx.upn) || signInName(mbx.email),
      saved: null,
      // Never a tenant to compare against. A mailbox is already held to one
      // account by the central check, so a domain guess could add nothing and a
      // wrong one would only nag. Null here is what keeps the cross-tenant
      // warning off mailbox connections structurally, rather than by a caller
      // remembering to leave it out. Neither is a tenant id ever recorded for
      // one (recordTenantId refuses mailbox ids), so both rules stay off it.
      tenant: null,
      tenantId: null,
    };
  }
  const profile = (Array.isArray(d.profiles) ? d.profiles : []).find((p) => p && p.id === raw);
  if (!profile || profile.kind) return null;
  return {
    kind: 'tenant',
    id: raw,
    mailboxId: null,
    mbx: null,
    profile,
    cloud: profile.cloud || 'commercial',
    label: signInName(profile.name) || 'This profile',
    resource: 'graph',
    stored: signInName(profile.graphUpn),
    saved: signInName(profile.username),
    // Free text the operator typed. It is compared with the signed-in account's
    // domain only when it actually looks like one (see crossTenant), and only
    // while no tenant id has been recorded, and the answer is a sentence to
    // read, never a refusal.
    tenant: signInName(profile.tenant),
    // The tenant this profile's sign-in actually landed in last time one
    // completed, from the id_token's tid. This is what the warning is decided
    // on; the domain above is only the fallback until it exists.
    tenantId: tenantIdOf(profile.graphTenantId),
  };
}

// ---------------- a profile that asked never to be prompted to sign in -------
//
// "Auto-fill this sign-in" only types saved credentials into a sign-in page
// already on screen, so un-ticking it never stopped the "Connect to Microsoft"
// window. That window comes from the token broker, which signs in
// interactively whenever an attended run's Graph, ARM, PowerShell or
// application call finds no token it can mint silently. On a profile with no
// tenant behind it every such call opened another window, and closing one only
// failed that one call.
//
// The control is named once, by its label letter for letter, for the reason
// SWITCH_ACTION is: a message saying the setting stopped something has to name
// a control the operator can find, and where it is.
const PROMPTS_OFF_CONTROL = "Don't prompt me to sign in";
const PROMPTS_OFF_WHERE = 'in Edit current profile';

// Whether a profile record has sign-in prompts off. Only a tenant profile can:
// a kinded workspace holds no Microsoft sign-in of its own. A missing field
// reads as off, so no stored profile changes behaviour until the box is ticked.
function promptsOff(profile) {
  return !!(profile && typeof profile === 'object' && !profile.kind && profile.noSignInPrompts === true);
}

// The same question asked by id against the LIVE profile list, which is what
// the broker is given. A run holds its own copy of the profile, and ticking the
// box has to apply to the next token it asks for whatever that copy says. A
// mailbox connection's id never names a profile record, so its sign-ins are
// never quieted here: mailboxes have their own connections and their own
// switches.
function promptsOffFor(profiles, id) {
  if (typeof id !== 'string' || !id || id.startsWith(MAILBOX_PREFIX)) return false;
  return promptsOff((Array.isArray(profiles) ? profiles : []).find((p) => p && p.id === id));
}

// What a request reads as when it needed a sign-in window and the profile said
// no: the setting by name and place, what did not happen, and the deliberate
// ways in. A portal tab works because the broker's silent attempt runs in that
// same session partition, so signing in there is picked up on the next
// request. Kept within 300 characters, because the application tools quote a
// token failure only that far (app-api.js tokenFailure).
//
// unfinished: the silent attempt never got an answer (it ran out of time, or
// its hidden window went away). That is not known to need a sign-in: it may be
// the network, or a page only a window could answer, so it is not called one.
function promptsOffText({ unfinished = false } = {}) {
  const why = unfinished ? 'the silent sign-in did not finish' : 'this needed a Microsoft sign-in';
  return `Sign-in prompts are off for this profile (the "${PROMPTS_OFF_CONTROL}" box ${PROMPTS_OFF_WHERE}) and ${why}, so no window was opened and nothing was sent. To sign in on purpose, ${switchAdvice()}, or sign in to one of its portal tabs.`;
}

// What a time keeping call to the accounting application reads as when it
// needed a Microsoft sign-in. Those calls are silent-only, always: the posting
// at the end of every run (unattended ones too) and the Ticket Center's Time
// panel are not the operator asking to sign in. And they sign in as the
// accounting application's home profile, which is usually not the profile on
// screen, so a bare token error left the operator with nothing to act on.
// This names that profile, the deliberate ways in, and what happens to the
// time meanwhile. home is the home profile's name, cut to 36 characters so the
// whole of it fits the 300 characters a posting error is kept to
// (accounting-time.js, TimeLedger.failed).
function timeKeepingSignInText(home) {
  // A blank name is saved as 'Profile' (main.js, profile-save), so that is what
  // the profile menu shows for one.
  // The posting error is kept to 300 UTF-16 units (accounting-time.js), so the
  // name is cut to what the rest of the sentence leaves, counted the same way:
  // 36 characters of emoji are 72 units and would cut the advice off mid-word.
  const text = (n) => `Time keeping needs a Microsoft sign-in as the "${n}" profile, and it never opens a sign-in window. ` +
    `Show that profile and ${switchAdvice()}, or sign in to one of its portal tabs. ` +
    'Queued time posts at the end of the next run after that.';
  const room = Math.max(1, Math.min(36, 300 - text('').length));
  let name = '';
  for (const ch of Array.from(String(home || '').replace(/\s+/g, ' ').trim())) {
    if (name.length + ch.length > room) break;
    name += ch;
  }
  return text(name.trim() || 'Profile');
}

// ---------------- the agent's identity follows the portal sign-in ----------
//
// THE INCIDENT, twice in one day. The operator moved his admin work to a new
// account, signed into the M365 admin center in that profile's portal tab as
// the new one, and the agent went on answering as the old one - which by then
// held no directory roles, so every privileged read came back 403. Flightdeck
// holds its own refresh token per profile and renews it forever, so nothing
// ever re-checked who the profile's own session was signed in as.
//
// It is close to working already: the sign-in window opens inside the SAME
// session partition as that profile's portal tabs (partitionFor in
// graph-auth.js), so an authorization made there naturally lands on whoever is
// signed into the portal. All that was missing is noticing, and deciding when
// noticing may act.
//
// Nothing here talks to Microsoft or reads a token. It decides, from facts a
// caller supplies, whether an identity may be adopted automatically, and what
// the operator is told either way.

// THE FOUR STATES IN WHICH THE IDENTITY MUST NEVER FOLLOW BY ITSELF, signed off
// one at a time. They share a shape: each is a moment when work on the tenant
// is still in hand, and swapping the account underneath would make the record
// unable to say who did what. An automatic switch is refused in every one of
// them, and the mismatch is shown with a one-click switch instead, so the
// operator is never blocked - only the automatic path is.
//
// The value for a key may be `true` (use the wording here) or a sentence of its
// own, so a caller can name the ticket, the engine or the agreement without
// this list having to know about any of them.
const FOLLOW_HOLDS = [
  ['running', 'a run is in flight on this profile'],
  ['agreement', 'a low-risk agreement is in force on this profile'],
  ['card', 'a card is waiting for an answer'],
  ['queued', 'a message is held in the queue for this profile'],
];

function followHolds(flags) {
  const f = flags && typeof flags === 'object' ? flags : {};
  const out = [];
  for (const [key, fallback] of FOLLOW_HOLDS) {
    const v = f[key];
    if (!v) continue;
    out.push(typeof v === 'string' && v.trim() ? v.trim() : fallback);
  }
  return out;
}

// What to do about the account a profile's own portal session is signed in as.
//
//   kind       'tenant' or 'mailbox', from connectionTarget.
//   connected  whether the connection holds a Microsoft sign-in at all.
//   signedOut  whether the OPERATOR signed it out. Nothing but them undoes that.
//   stored     the account Flightdeck last confirmed this connection's token as.
//   session    the account the profile's session answered as just now. A signal,
//              never a record: what is stored comes from the read that follows
//              the switch, through the existing path.
//   flags      the four holds above.
//
// Returns { action, why, from, to, holds }. action is one of:
//   'none'   nothing to say and nothing to do,
//   'follow' adopt it, then say so,
//   'offer'  say it differs and offer the switch, change nothing.
function followDecision({ kind = null, connected = false, signedOut = false, stored = null, session = null, flags = null } = {}) {
  const from = signInName(stored);
  const to = signInName(session);
  const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
  const none = (why) => ({ action: 'none', why, from, to, holds: [] });
  // A MAILBOX NEVER FOLLOWS, and this is the first thing asked so no later
  // branch can reach one. A mailbox is pinned to one account by the central
  // check and, when it is regulated, to one Claude account by residency.
  // Following a portal sign-in could point a GCC High mailbox at a commercial
  // account, which is precisely what those checks exist to refuse.
  if (kind !== 'tenant') return none('mailbox');
  // The operator signed this connection out. Signing it back in because its
  // browser session still holds a cookie is the exact failure the sign-out latch
  // was added to end.
  if (signedOut) return none('signed-out');
  // Nothing is held, so there is no identity to correct: the next sign-in is a
  // fresh one and lands on the session account of its own accord.
  if (!connected) return none('not-connected');
  // The session could not say who it is. Silence, never a guess.
  if (!to) return none('no-session');
  // Flightdeck has never recorded an account for this profile, so there is
  // nothing to disagree with. Saying something here would mean claiming a
  // difference that has not been established.
  if (!from) return none('nothing-recorded');
  if (same(from, to)) return none('same-account');
  const holds = followHolds(flags);
  if (holds.length) return { action: 'offer', why: 'held', from, to, holds };
  return { action: 'follow', why: 'differs', from, to, holds: [] };
}

// What the operator reads after an identity was adopted. It names the account
// plainly, because the whole failure was an agent acting as an account nobody
// had said out loud.
function followedText(from, to) {
  return `This profile now acts as ${to}. Its portal is signed in as that account, so Microsoft Dev Console's own Microsoft sign-in for this profile followed it; it was acting as ${from}.`;
}

// ... and what they read when it was NOT adopted: what differs, why nothing was
// touched, and the control that changes it, by name and by place.
function followOfferText(from, to, holds) {
  const why = listPhrase(Array.isArray(holds) ? holds : []);
  return `This profile's portal is signed in as ${to}, but Microsoft Dev Console is still acting as ${from}. `
    + `Nothing was changed automatically because ${why || 'work is in flight on this profile'}. `
    + `To change it now, ${switchAdvice()}.`;
}

// THE TWO-SESSION CASE, which is the case this whole feature was built for.
//
// The operator signs in as the SECOND account in the same portal tab, so the
// profile's partition now holds two live Entra sessions - and a plain
// prompt=none request with no hint cannot answer that: Entra returns
// SelectUserAccount rather than a name, because it does not know which session
// is meant. So the feature would have gone quiet in exactly the situation it
// exists for.
//
// The second question is therefore asked with a hint, and it is a narrower
// question: is the account Flightdeck RECORDS still signed in here? That one
// the session can answer silently, because a hint names the session being
// asked about.
//
// What the answer is allowed to prove, and nothing more:
//
//   'same'  it answered with the very account it was hinted with. That account
//           still has a session here, so nothing has changed. Stay quiet.
//   'gone'  it answered login_required: the OpenID Connect code for "the
//           End-User is not authenticated". Asked about ONE named account, it
//           can only mean that account no longer has a session in this
//           partition. That is a fact, and it is worth telling the operator -
//           but it says nothing whatever about WHO replaced them.
//   'quiet' everything else, deliberately. interaction_required is generic - an
//           MFA claim, a Conditional Access policy, a consent - and proves
//           nothing about who is signed in. account_selection_required says a
//           choice is needed, not that anyone left. And an answer naming some
//           OTHER account is not believed either: the hint steered the request,
//           so that is not the clean positive read an automatic switch needs.
//
// An inference is never allowed to move a token. The most this can produce is
// an offer; only a positively read, different account (followDecision) switches.
function hintedVerdict(stored, answer) {
  const want = signInName(stored);
  const a = answer && typeof answer === 'object' ? answer : {};
  const got = signInName(a.upn);
  if (!want) return 'quiet';
  if (got) return got.toLowerCase() === want.toLowerCase() ? 'same' : 'quiet';
  return a.error === 'login_required' ? 'gone' : 'quiet';
}

// What to do about a hinted probe's verdict. The ONLY action it can return is
// 'offer': there is no account to adopt, because none was read.
//
// The same three exclusions the plain probe has, restated here rather than
// assumed, so the rule refuses a mailbox, a signed-out connection and a profile
// with nothing recorded even if a caller forgets.
function goneDecision({ kind = null, connected = false, signedOut = false, stored = null, verdict = 'quiet' } = {}) {
  const from = signInName(stored);
  const none = (why) => ({ action: 'none', why, from, to: null, holds: [], gone: false });
  if (kind !== 'tenant') return none('mailbox');
  if (signedOut) return none('signed-out');
  if (!connected) return none('not-connected');
  if (!from) return none('nothing-recorded');
  if (verdict === 'same') return none('same-account');
  if (verdict !== 'gone') return none('no-session');
  // `to` stays null, and that is the point: nothing here read an account, so
  // nothing here may name one.
  return { action: 'offer', why: 'gone', from, to: null, holds: [], gone: true };
}

// What the operator reads when the account Flightdeck records has left the
// profile's portal session and nothing could say who replaced them. It names
// the account it DOES know - the one Flightdeck is still acting as - says what
// is no longer true about it, admits it cannot name the other, and points at
// the control by label and by place.
function goneOfferText(from) {
  return `Microsoft Dev Console is still acting as ${from} on this profile, but that account is no longer signed in to Microsoft in this profile's portal session. `
    + `Which account replaced it could not be read without asking you, so nothing was changed. `
    + `To put it right, ${switchAdvice()}.`;
}

// The notice a decision is worth, or null. `short` is the few words a chip has
// room for; `text` is the sentence the panel shows. Both are built here so the
// two surfaces cannot word the same event differently.
function followNotice(decision) {
  const d = decision && typeof decision === 'object' ? decision : {};
  if (d.action === 'follow' || d.kind === 'followed') {
    return { kind: 'followed', short: `Now ${d.to}`, text: followedText(d.from, d.to), account: d.to, was: d.from };
  }
  // `account: null`, because no account was read. A notice must never carry a
  // name nothing answered with.
  if (d.action === 'offer' && d.gone) {
    return { kind: 'gone', short: 'Microsoft sign-in is stale', text: goneOfferText(d.from), account: null, was: d.from };
  }
  if (d.action === 'offer') {
    return { kind: 'offer', short: 'Microsoft sign-in differs', text: followOfferText(d.from, d.to, d.holds), account: d.to, was: d.from };
  }
  return null;
}

// Whether a portal navigation looks like a sign-in that has just COMPLETED: the
// view left the cloud's Microsoft login host and landed somewhere that is not
// it. Cheap, event-driven and specific - nothing polls, and an ordinary click
// inside a portal says nothing.
//
// authorityHost is the host name of the cloud's authority
// (login.microsoftonline.com, login.microsoftonline.us), passed in rather than
// listed here so this cannot disagree with the broker about which cloud is
// which.
function completedSignIn(from, to, authorityHost) {
  const host = (u) => {
    try { return new URL(String(u)).hostname.toLowerCase(); } catch { return null; }
  };
  const auth = typeof authorityHost === 'string' ? authorityHost.trim().toLowerCase() : '';
  if (!auth) return false;
  const a = host(from);
  const b = host(to);
  if (!a || !b) return false;
  return a === auth && b !== auth;
}

module.exports = {
  SWITCH_ACTION, MAILBOX_ACTION, SWITCH_WHERE, switchAdvice, MAILBOX_PREFIX, errorOf, roleLoss, roleLossText, resourcePhrase, signOutText,
  FOLLOW_HOLDS, followHolds, followDecision, followedText, followOfferText, followNotice, completedSignIn,
  hintedVerdict, goneDecision, goneOfferText,
  looksLikeDomain, domainOf, tenantIdOf, tenantDomainsOf, crossTenant, tenantWarning, tenantWarningText,
  recordTenantId, cachedSpoPrefix, connectionView, connectionLine, connectionTarget,
  PROMPTS_OFF_CONTROL, PROMPTS_OFF_WHERE, promptsOff, promptsOffFor, promptsOffText,
  timeKeepingSignInText,
};
