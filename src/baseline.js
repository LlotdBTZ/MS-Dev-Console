// Cross-tenant baseline drift.
//
// An MSP runs the same opinion across every client tenant, but nothing in this
// app ever compared one tenant to another. Eight profiles were eight islands.
// This module holds the opinion in ONE place and answers, per profile, "how far
// is this tenant from the standard", so the fleet can be read at a glance.
//
// The split that matters: this file is the CHEAP DETERMINISTIC half. It takes
// facts that are already on disk or already read from Graph and decides, with
// no judgment and no network, whether a check passes. Anything that needs
// judgment (why is this tenant like this, what should we do about it) is not
// here: it becomes a ticket routed to that tenant's own agent, because the
// Ticket Center hub deliberately holds no tenant tools and cannot read a
// tenant itself.
//
// Three design rules earn their keep:
//
// 1. `evaluate` is pure and synchronous. No Graph, no filesystem, no clock. It
//    runs against cached facts, it is testable without a network, and the same
//    facts always produce the same verdict. The checks that have to age
//    something - a sign-in, a certificate - take "now" from the facts object
//    rather than reading it, which is what keeps that true.
// 2. `unknown` is a first-class outcome. A check whose input could not be read
//    must NEVER report `ok`. A tenant that has never been signed into yields
//    `unknown` for everything and must not throw. Silence that reads as a pass
//    is the failure mode that makes a fleet dashboard worse than no dashboard.
// 3. Every `drift` carries the evidence and states expected versus found, so
//    the operator can act on the row without going back to Graph.
//
// Nothing here is tenant-specific. There is no client name in this file and
// there must never be one: the baseline describes a well-run tenant, and each
// profile is measured against it.
'use strict';
const fs = require('fs');
const path = require('path');

// Where the operator's overrides live. Built-in defaults apply when it is
// absent, so the engine works on a machine that has never been configured.
const BASELINE_FILE = 'flightdeck-baseline.json';

// Global Administrator's role template id is fixed by Microsoft and is the same
// in Commercial and GCC High. The check keys on it rather than on the display
// name, which is "Company Administrator" in older tenants and is localized.
const GLOBAL_ADMIN_TEMPLATE_ID = '62e90394-69f5-4237-9190-012177145e10';
const GLOBAL_ADMIN_NAMES = ['global administrator', 'company administrator'];

// Entitlement is carried by SERVICE PLANS, not SKU names: P2 usually arrives
// bundled inside E5 rather than as its own subscription, so matching SKU part
// numbers would miss most tenants that actually have it.
const P1_PLAN = 'AAD_PREMIUM';
const P2_PLAN = 'AAD_PREMIUM_P2';

// conditionalAccessPolicy.state, exactly as Graph spells it.
const CA_ENABLED = 'enabled';
const CA_REPORT_ONLY = 'enabledForReportingButNotEnforced';
const CA_DISABLED = 'disabled';

// Keywords Graph allows in conditions.users.excludeUsers beside real object
// ids, lowercased. GuestsOrExternalUsers is how older policies are scoped to
// members only; All and None are listed in case they ever turn up there. None
// of them is a principal, so none can keep an administrator reachable.
const CA_USER_KEYWORDS = new Set(['all', 'none', 'guestsorexternalusers']);

// subscribedSku.capabilityStatus values that mean the subscription is not
// actually available, so its service plans are not entitlement.
const DEAD_SKU_STATUS = ['suspended', 'deleted', 'lockedout'];

// The directory roles Microsoft labels PRIVILEGED: the ones that can escalate,
// read secrets, or reset someone else's credentials. Keyed on role template id
// for the same reason the Global Administrator check is, and carrying the
// English name so a role read without a displayName can still be reported.
//
// Deliberately not the whole privileged list, which runs to about forty roles
// and changes: these are the ones an MSP actually finds assigned in a client
// tenant, and a role missing from here costs a holder in the count, never a
// false accusation.
const PRIVILEGED_ROLE_NAMES = new Map([
  [GLOBAL_ADMIN_TEMPLATE_ID, 'Global Administrator'],
  ['e8611ab8-c189-46e8-94e1-60213ab1f814', 'Privileged Role Administrator'],
  ['7be44c8a-adaf-4e2a-84d6-ab2649e08a13', 'Privileged Authentication Administrator'],
  ['c4e39bd9-1100-46d3-8c65-fb160da0071f', 'Authentication Administrator'],
  ['9b895d92-2cd3-44c7-9d02-a6ac2d5ea5c3', 'Application Administrator'],
  ['158c047a-c907-4556-b7ef-446551a6b5f7', 'Cloud Application Administrator'],
  ['b1be1c3e-b65d-4f19-8427-f6fa0d97feb9', 'Conditional Access Administrator'],
  ['fe930be7-5e62-47db-91af-98c3a49a38b1', 'User Administrator'],
  ['729827e3-9c14-49f7-bb1b-9608f156bbb8', 'Helpdesk Administrator'],
  ['966707d0-3269-4727-9be2-8c3a10f19b9d', 'Password Administrator'],
  ['194ae4cb-b126-40b2-bd5b-6091b380977d', 'Security Administrator'],
  ['8ac3fc64-6eca-42ea-9e69-59f4c7b60eb2', 'Hybrid Identity Administrator'],
  ['3a2c62db-5318-420d-8d74-23affee5d9d5', 'Intune Administrator'],
  ['7698a772-787b-4ac8-901f-60d6b08affd2', 'Cloud Device Administrator'],
]);
const PRIVILEGED_ROLE_BY_NAME = new Map([...PRIVILEGED_ROLE_NAMES.values()].map((n) => [n.toLowerCase(), n]));

// authorizationPolicy.allowInvitesFrom, exactly as Graph spells it. The first
// two keep invitation in administrative hands; the last two hand it to every
// member, or to guests who can then invite more guests.
const INVITES_CONTAINED = ['none', 'adminsandguestinviters'];
const INVITES_OPEN = ['adminsguestinvitersandallmembers', 'everyone'];

// authorizationPolicy.guestUserRoleId. Microsoft supports exactly these three,
// so an id that is none of them is a value this module has not been taught and
// must report as unread rather than judge.
const GUEST_ROLE_NAMES = new Map([
  ['a0b1b346-4d3e-4e8b-98f8-753987be4970', 'User'],
  ['10dae51f-b6af-4016-8d66-8c2a99b929b3', 'Guest User'],
  ['2af84b1e-32c8-42b7-82bc-daa82404023b', 'Restricted Guest User'],
]);
// Giving guests the full member role is the drift: they can then read the
// directory as an employee does.
const GUEST_ROLE_AS_MEMBER = 'a0b1b346-4d3e-4e8b-98f8-753987be4970';

// defaultUserRolePermissions.permissionGrantPoliciesAssigned entries are
// `{permission}.{app consent policy id}`. Only the ForSelf ones govern whether
// an ordinary user may consent; the ForOwnedResource ones are about apps the
// user already owns and are not this check's business.
const SELF_CONSENT_PREFIX = 'managepermissiongrantsforself.';
// The one built-in app consent policy that is a defensible answer: verified
// publishers only, and only permissions the tenant classified as low impact.
const LOW_IMPACT_CONSENT_POLICY = 'microsoft-user-default-low';
// The other built-in one: any user, any permission that does not need an
// admin, any application. This is the illicit consent grant path.
const LEGACY_CONSENT_POLICY = 'microsoft-user-default-legacy';

// authenticationMethodConfiguration ids, as Graph returns them under
// /policies/authenticationMethodsPolicy. SMS and voice are the two methods
// that are phishable and interceptable, and the two every hardening
// engagement is trying to retire.
const WEAK_METHOD_IDS = new Map([['sms', 'SMS'], ['voice', 'voice call']]);
const METHOD_ENABLED = 'enabled';
// authenticationMethodsPolicy.policyMigrationState. Anything short of
// migrationComplete means the legacy per-user MFA and SSPR settings are still
// being respected, so the methods policy is not the whole truth.
const MIGRATION_COMPLETE = 'migrationcomplete';

const DAY_MS = 24 * 60 * 60 * 1000;

// The Graph permission each fact needs. Every new check names it in its
// `unknown` finding, because an unconsented scope is the usual reason one of
// these is missing and consenting exactly that scope is the operator's next
// step, not a guess.
const FACT_SCOPES = {
  mfaRegistration: 'AuditLog.Read.All',
  enabledUsers: 'AuditLog.Read.All and User.Read.All',
  directoryRoles: 'RoleManagement.Read.Directory',
  authorizationPolicy: 'Policy.Read.All',
  authenticationMethodsPolicy: 'Policy.Read.AuthenticationMethod',
  applications: 'Application.Read.All',
};

// The checks, in the order the operator should read them. Order is identity
// posture first (what can lock a tenant out or leave it open), then spend.
const CHECKS = [
  {
    id: 'security-defaults',
    title: 'Security defaults coherent with Conditional Access',
    category: 'identity',
    severity: 'medium',
  },
  {
    id: 'ca-policies',
    title: 'Conditional Access in force',
    category: 'identity',
    severity: 'high',
  },
  {
    id: 'legacy-auth',
    title: 'Legacy authentication blocked',
    category: 'identity',
    severity: 'high',
  },
  {
    id: 'mfa-registration',
    title: 'Strong authentication registered across the tenant',
    category: 'identity',
    severity: 'high',
  },
  {
    id: 'admin-mfa',
    title: 'Privileged role holders registered for strong authentication',
    category: 'identity',
    severity: 'high',
  },
  {
    id: 'break-glass',
    title: 'Break-glass exclusion on enabled policies',
    category: 'identity',
    severity: 'high',
  },
  {
    id: 'global-admins',
    title: 'Global Administrator count',
    category: 'identity',
    severity: 'medium',
  },
  {
    id: 'weak-auth-methods',
    title: 'Phishable authentication methods retired',
    category: 'identity',
    severity: 'medium',
  },
  {
    id: 'user-consent',
    title: 'User consent to applications restricted',
    category: 'identity',
    severity: 'high',
  },
  {
    id: 'guest-invite',
    title: 'Guest invitation and guest permissions restricted',
    category: 'identity',
    severity: 'medium',
  },
  {
    id: 'app-credentials',
    title: 'Application credentials in date',
    category: 'identity',
    severity: 'medium',
  },
  {
    id: 'stale-accounts',
    title: 'Enabled accounts still being signed into',
    category: 'identity',
    severity: 'medium',
  },
  {
    id: 'premium-unused',
    title: 'Entra ID P1/P2 entitlement in use',
    category: 'licensing',
    severity: 'low',
  },
  {
    id: 'licensed-disabled',
    title: 'Licences on disabled accounts',
    category: 'licensing',
    severity: 'low',
  },
];

const CHECK_IDS = CHECKS.map((c) => c.id);
const CHECK_BY_ID = new Map(CHECKS.map((c) => [c.id, c]));

// The opinion. Deliberately short: a handful of checks the operator will act on
// beats a long list nobody reads. Thresholds are the only numbers here, and all
// of them are overridable.
const DEFAULT_BASELINE = {
  version: 1,
  name: 'Microsoft Dev Console default baseline',
  // Turn a check off here when the fleet standard genuinely does not include
  // it. Better than learning to ignore a row that always reads drift.
  checks: {
    'security-defaults': true,
    'ca-policies': true,
    'legacy-auth': true,
    'mfa-registration': true,
    'admin-mfa': true,
    'break-glass': true,
    'global-admins': true,
    'weak-auth-methods': true,
    'user-consent': true,
    'guest-invite': true,
    'app-credentials': true,
    'stale-accounts': true,
    'premium-unused': true,
    'licensed-disabled': true,
  },
  // Too few Global Administrators is a lockout risk (one departure or one
  // locked account and nobody can administer the tenant). Too many is standing
  // privilege, which is the thing every hardening engagement is trying to
  // remove. Two to four is the range that satisfies both.
  globalAdmins: { min: 2, max: 4 },
  conditionalAccess: { minEnabledPolicies: 1 },
  // Not 100: every tenant carries a few shared mailboxes and service accounts
  // that will never register, and a rule nobody can ever satisfy is a rule the
  // operator learns to ignore.
  mfaRegistration: { minRegisteredPercent: 95 },
  // 90 days is the low end of the 90-to-180 window Microsoft suggests for
  // calling an account inactive. Tolerance is zero because each one is either a
  // leaver nobody offboarded or a licence nobody cancelled.
  staleAccounts: { inactiveDays: 90, maxStaleAccounts: 0 },
  // Far enough ahead that a renewal can be scheduled rather than fire-fought.
  appCredentials: { expiringWithinDays: 30 },
  // A licence on a disabled account is pure waste and the operator bills for
  // finding it, so the default tolerance is zero.
  licensing: { maxLicensedDisabledUsers: 0 },
};

// ---------------------------------------------------------------------------
// small helpers, all pure
// ---------------------------------------------------------------------------

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function str(v) {
  return typeof v === 'string' ? v : v === 0 || v ? String(v) : '';
}

function lower(v) {
  return str(v).toLowerCase();
}

function num(v) {
  return typeof v === 'number' && isFinite(v) ? v : 0;
}

function strs(v) {
  return Array.isArray(v) ? v.map(str).filter(Boolean) : [];
}

function isInt(v) {
  return typeof v === 'number' && isFinite(v) && Math.floor(v) === v;
}

function plural(n, one, many) {
  return n === 1 ? `${n} ${one}` : `${n} ${many}`;
}

// Findings that are assembled from a list of problems start with whichever
// problem came first, and a finding is a sentence.
function sentence(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

// A Graph collection reaches us either as the raw response ({ value: [...] }) or
// as an already unwrapped array, depending on who did the read. null is the
// important case and is NOT the same as []: null means the call failed or was
// never made, [] means the tenant genuinely has none of that thing. Everything
// downstream depends on keeping those apart.
function list(v) {
  if (Array.isArray(v)) return v;
  if (isPlainObject(v) && Array.isArray(v.value)) return v.value;
  return null;
}

// A collection read that stopped at its page cap arrives as { value, truncated:
// true } (see GraphClient.requestAll). list() still unwraps it, because the rows
// that were read are real. But they are a sample: a check may report drift from
// them, since more rows can only add to a count, and must never call the
// tenant clean off part of it.
function cutShort(v) {
  return isPlainObject(v) && v.truncated === true;
}

// The sentence a check appends to a drift found in a cut-short read, so the
// count reads as the floor it is.
const CUT_SHORT_NOTE = ' The read stopped at the page limit, so there may be more.';

// ---------------------------------------------------------------------------
// baseline: defaults, overrides, and loading
// ---------------------------------------------------------------------------

function cloneBaseline(b) {
  return {
    version: b.version,
    name: b.name,
    checks: { ...b.checks },
    globalAdmins: { ...b.globalAdmins },
    conditionalAccess: { ...b.conditionalAccess },
    mfaRegistration: { ...b.mfaRegistration },
    staleAccounts: { ...b.staleAccounts },
    appCredentials: { ...b.appCredentials },
    licensing: { ...b.licensing },
  };
}

// Apply the operator's overrides over the built-in defaults. Unknown keys are
// ignored rather than accepted: a typo must not silently define a rule nothing
// reads, and it must never be able to remove one. Pure, so the whole override
// story is testable without touching a disk.
function mergeBaseline(overrides) {
  const out = cloneBaseline(DEFAULT_BASELINE);
  if (isPlainObject(overrides)) {
    if (typeof overrides.name === 'string' && overrides.name.trim()) out.name = overrides.name.trim();
    if (isInt(overrides.version) && overrides.version > 0) out.version = overrides.version;
    if (isPlainObject(overrides.checks)) {
      for (const id of CHECK_IDS) {
        if (typeof overrides.checks[id] === 'boolean') out.checks[id] = overrides.checks[id];
      }
    }
    if (isPlainObject(overrides.globalAdmins)) {
      const g = overrides.globalAdmins;
      if (isInt(g.min) && g.min >= 0) out.globalAdmins.min = g.min;
      if (isInt(g.max) && g.max >= 0) out.globalAdmins.max = g.max;
    }
    if (isPlainObject(overrides.conditionalAccess)) {
      const c = overrides.conditionalAccess;
      if (isInt(c.minEnabledPolicies) && c.minEnabledPolicies >= 0) {
        out.conditionalAccess.minEnabledPolicies = c.minEnabledPolicies;
      }
    }
    if (isPlainObject(overrides.mfaRegistration)) {
      const m = overrides.mfaRegistration;
      if (isInt(m.minRegisteredPercent) && m.minRegisteredPercent >= 0 && m.minRegisteredPercent <= 100) {
        out.mfaRegistration.minRegisteredPercent = m.minRegisteredPercent;
      }
    }
    if (isPlainObject(overrides.staleAccounts)) {
      const s = overrides.staleAccounts;
      // A zero-day window would call every account stale the moment it stopped
      // being used today, so the floor is one day.
      if (isInt(s.inactiveDays) && s.inactiveDays > 0) out.staleAccounts.inactiveDays = s.inactiveDays;
      if (isInt(s.maxStaleAccounts) && s.maxStaleAccounts >= 0) out.staleAccounts.maxStaleAccounts = s.maxStaleAccounts;
    }
    if (isPlainObject(overrides.appCredentials)) {
      const a = overrides.appCredentials;
      // Zero is meaningful here: it narrows the check to credentials that have
      // already expired, which is a legitimate opinion to hold.
      if (isInt(a.expiringWithinDays) && a.expiringWithinDays >= 0) {
        out.appCredentials.expiringWithinDays = a.expiringWithinDays;
      }
    }
    if (isPlainObject(overrides.licensing)) {
      const l = overrides.licensing;
      if (isInt(l.maxLicensedDisabledUsers) && l.maxLicensedDisabledUsers >= 0) {
        out.licensing.maxLicensedDisabledUsers = l.maxLicensedDisabledUsers;
      }
    }
  }
  // An inverted range would make every tenant drift in both directions at once,
  // which reads as a broken tool rather than as a finding.
  if (out.globalAdmins.max < out.globalAdmins.min) out.globalAdmins.max = out.globalAdmins.min;
  return out;
}

// Read the operator's baseline file if there is one. This is the only function
// in the module that touches the filesystem, kept apart from `evaluate` on
// purpose. A missing file is normal and yields the defaults; a broken file is
// reported rather than thrown, because a bad edit must not take the fleet view
// down, and must not silently be treated as "no overrides" either.
function loadBaseline(dirOrFile) {
  const target = str(dirOrFile);
  if (!target) return { baseline: cloneBaseline(DEFAULT_BASELINE), source: 'defaults', path: null, error: null };
  let file = target;
  try {
    if (fs.statSync(target).isDirectory()) file = path.join(target, BASELINE_FILE);
  } catch {
    file = /\.json$/i.test(target) ? target : path.join(target, BASELINE_FILE);
  }
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { baseline: cloneBaseline(DEFAULT_BASELINE), source: 'defaults', path: file, error: null };
    // Locked by a sync client, or denied: the overrides are there but unread,
    // which is not the same as having none.
    return {
      baseline: cloneBaseline(DEFAULT_BASELINE),
      source: 'defaults',
      path: file,
      error: `${BASELINE_FILE} could not be read (${e && (e.code || e.message)}), so the built-in defaults were used instead.`,
    };
  }
  try {
    return { baseline: mergeBaseline(JSON.parse(raw)), source: 'file', path: file, error: null };
  } catch (e) {
    return {
      baseline: cloneBaseline(DEFAULT_BASELINE),
      source: 'defaults',
      path: file,
      error: `${BASELINE_FILE} is not valid JSON, so the built-in defaults were used instead: ${e.message}`,
    };
  }
}

// ---------------------------------------------------------------------------
// fact normalization
// ---------------------------------------------------------------------------

// Security defaults are a single boolean on
// /policies/identitySecurityDefaultsEnforcementPolicy. Accept the raw policy
// object or a bare boolean; anything else is "not read".
function securityDefaultsEnabled(v) {
  if (typeof v === 'boolean') return v;
  if (isPlainObject(v) && typeof v.isEnabled === 'boolean') return v.isEnabled;
  return null;
}

function normalizePolicy(p) {
  const c = isPlainObject(p) && isPlainObject(p.conditions) ? p.conditions : {};
  const users = isPlainObject(c.users) ? c.users : {};
  const grant = isPlainObject(p) && isPlainObject(p.grantControls) ? p.grantControls : {};
  return {
    id: str(p && p.id),
    name: str(p && p.displayName) || '(unnamed policy)',
    state: str(p && p.state),
    clientAppTypes: strs(c.clientAppTypes).map(lower),
    builtInControls: strs(grant.builtInControls).map(lower),
    excludeUsers: strs(users.excludeUsers),
    excludeGroups: strs(users.excludeGroups),
    excludeRoles: strs(users.excludeRoles),
    // Risk conditions are the readable proof that Entra ID P2 is doing
    // something, since PIM itself is not in this module's read set.
    riskConditions: strs(c.userRiskLevels).length + strs(c.signInRiskLevels).length,
  };
}

function normalizeSkus(v) {
  const raw = list(v);
  if (raw === null) return null;
  return raw.map((s) => ({
    skuId: lower(s && s.skuId),
    part: str(s && s.skuPartNumber),
    enabled: num(s && s.prepaidUnits && s.prepaidUnits.enabled),
    consumed: num(s && s.consumedUnits),
    status: lower(s && s.capabilityStatus),
    plans: Array.isArray(s && s.servicePlans)
      ? s.servicePlans.map((p) => str(p && p.servicePlanName)).filter(Boolean)
      : [],
  }));
}

function liveSku(s) {
  return s.enabled > 0 && !DEAD_SKU_STATUS.includes(s.status);
}

// Which live subscriptions carry a given service plan. A cancelled or zero-seat
// subscription is not entitlement and must not be reported as waste.
function skusWithPlan(skus, plan) {
  return skus.filter((s) => liveSku(s) && s.plans.includes(plan));
}

function findGlobalAdminRole(roles) {
  for (const r of roles) {
    if (lower(r && r.roleTemplateId) === GLOBAL_ADMIN_TEMPLATE_ID) return r;
  }
  for (const r of roles) {
    if (GLOBAL_ADMIN_NAMES.includes(lower(r && r.displayName))) return r;
  }
  return null;
}

function memberKind(m) {
  const t = lower(m && m['@odata.type']);
  if (t.endsWith('group')) return 'group';
  if (t.endsWith('serviceprincipal')) return 'servicePrincipal';
  // Members of a directory role are overwhelmingly users, and Graph only
  // annotates the type on a mixed collection, so an unannotated member is a
  // user rather than something to report as unclassifiable.
  return 'user';
}

// Is this directory role one of the privileged ones, and what is it called.
// Template id first for the same reason the Global Administrator check uses it,
// then the display name, so a role read without its template id is still
// recognized.
function privilegedRoleName(r) {
  const byTemplate = PRIVILEGED_ROLE_NAMES.get(lower(r && r.roleTemplateId));
  if (byTemplate) return byTemplate;
  const name = lower(r && r.displayName);
  if (GLOBAL_ADMIN_NAMES.includes(name)) return 'Global Administrator';
  return PRIVILEGED_ROLE_BY_NAME.get(name) || null;
}

// "Now" is a fact like any other, not something this module reads off the
// clock: two checks need it, and taking it from the caller is what keeps them
// replayable against facts cached hours ago. Accepts epoch milliseconds or any
// ISO 8601 string; anything else is "not supplied".
function nowMs(v) {
  if (typeof v === 'number' && isFinite(v) && v > 0) return v;
  const s = str(v);
  if (!s) return null;
  const parsed = Date.parse(s);
  return isFinite(parsed) ? parsed : null;
}

// Graph timestamps, as milliseconds. Null covers both "the property was not
// there" and "it was there and was not a date", which are the same thing to
// every caller: a credential or a sign-in whose age cannot be computed.
function timeMs(v) {
  const s = str(v);
  if (!s) return null;
  const parsed = Date.parse(s);
  return isFinite(parsed) ? parsed : null;
}

function daysBetween(from, to) {
  return Math.floor((to - from) / DAY_MS);
}

// /reports/authenticationMethods/userRegistrationDetails. Two properties of
// this report drive how the checks read it: it does not cover disabled
// accounts at all, and guests appear in it alongside members carrying
// userType. So an account absent from the report is unresolved rather than
// unregistered, and guests are counted apart from the member population.
function normalizeRegistrations(v) {
  const raw = list(v);
  if (raw === null) return null;
  return raw.map((r) => ({
    id: lower(r && r.id),
    name: str(r && r.userDisplayName) || str(r && r.userPrincipalName) || str(r && r.id),
    upn: str(r && r.userPrincipalName),
    // Graph annotates every row; treating an unannotated one as a member
    // errs towards measuring it rather than quietly dropping it.
    guest: lower(r && r.userType) === 'guest',
    isAdmin: (r && r.isAdmin) === true,
    // Three-valued on purpose. `false` is Microsoft saying the user has
    // nothing registered; `null` is the report having been read without the
    // property, which is not the same claim and must never pass for it.
    mfaCapable: typeof (r && r.isMfaCapable) === 'boolean' ? r.isMfaCapable : null,
    mfaRegistered: typeof (r && r.isMfaRegistered) === 'boolean' ? r.isMfaRegistered : null,
    passwordless: typeof (r && r.isPasswordlessCapable) === 'boolean' ? r.isPasswordlessCapable : null,
  }));
}

// /policies/authorizationPolicy is a singleton, so it arrives as one object.
// Graph has also been known to hand it back wrapped in a collection, and the
// caller may have unwrapped it either way, so accept both shapes.
function normalizeAuthPolicy(v) {
  if (isPlainObject(v) && !Array.isArray(v.value)) return v;
  const raw = list(v);
  if (raw && raw.length && isPlainObject(raw[0])) return raw[0];
  return null;
}

// /policies/authenticationMethodsPolicy, whose authenticationMethodConfigurations
// are expanded automatically by Graph. An id is matched case-insensitively
// because Graph returns `Sms` and `Voice` capitalized while the URL segments
// that address them are lower case.
function normalizeMethodsPolicy(v) {
  const p = normalizeAuthPolicy(v);
  if (!p) return null;
  const configs = list(p.authenticationMethodConfigurations);
  return {
    migrationState: lower(p.policyMigrationState),
    configs: configs === null ? null : configs.map((c) => ({
      id: lower(c && c.id),
      state: lower(c && c.state),
    })),
  };
}

// /applications with passwordCredentials and keyCredentials projected. A
// credential with no readable endDateTime is carried through as `null` rather
// than dropped, because a credential whose expiry cannot be read is the one
// thing this check must not report as in date.
function normalizeApplications(v) {
  const raw = list(v);
  if (raw === null) return null;
  return raw.map((a) => {
    const creds = [];
    const push = (kind, arr) => {
      if (!Array.isArray(arr)) return;
      for (const c of arr) {
        creds.push({
          kind,
          name: str(c && c.displayName) || str(c && c.keyId) || `(unnamed ${kind})`,
          keyId: str(c && c.keyId),
          endDateTime: str(c && c.endDateTime),
          endsAt: timeMs(c && c.endDateTime),
        });
      }
    };
    push('secret', a && a.passwordCredentials);
    push('certificate', a && a.keyCredentials);
    return {
      id: str(a && a.id),
      appId: str(a && a.appId),
      name: str(a && a.displayName) || str(a && a.appId) || str(a && a.id) || '(unnamed application)',
      // Whether the read asked for credentials at all, which is a different
      // question from whether it found any.
      projected: isPlainObject(a) && (
        Object.prototype.hasOwnProperty.call(a, 'passwordCredentials') ||
        Object.prototype.hasOwnProperty.call(a, 'keyCredentials')
      ),
      creds,
    };
  });
}

// ---------------------------------------------------------------------------
// result construction
// ---------------------------------------------------------------------------

function result(id, status, parts) {
  const def = CHECK_BY_ID.get(id);
  return {
    id,
    title: def.title,
    category: def.category,
    severity: def.severity,
    status,
    finding: parts.finding,
    expected: parts.expected,
    found: status === 'unknown' ? null : parts.found,
    evidence: parts.evidence || {},
    // For unknown only: exactly which inputs were missing, so the caller knows
    // what to go and read rather than guessing why a tenant is blank.
    missing: status === 'unknown' ? parts.missing || [] : [],
  };
}

const okResult = (id, p) => result(id, 'ok', p);
const driftResult = (id, p) => result(id, 'drift', p);
const unknownResult = (id, p) => result(id, 'unknown', p);

// ---------------------------------------------------------------------------
// the checks
// ---------------------------------------------------------------------------

// Security defaults and Conditional Access are two control planes for the same
// job. Exactly one of them should be in force. Both on is a misconfiguration
// (and a rollout that was never finished); neither on is a tenant with no
// baseline protection at all, which is the worst state this module can find.
function checkSecurityDefaults(ctx) {
  const { sdEnabled, policies } = ctx;
  const expected = 'exactly one control plane in force: security defaults, or enabled Conditional Access policies';
  const missing = [];
  if (sdEnabled === null) missing.push('securityDefaults');
  if (policies === null) missing.push('conditionalAccessPolicies');
  if (missing.length) {
    return unknownResult('security-defaults', {
      finding: `Cannot judge the control plane: ${missing.join(' and ')} could not be read.`,
      expected,
      missing,
    });
  }
  const enabled = policies.filter((p) => p.state === CA_ENABLED);
  const evidence = {
    securityDefaultsEnabled: sdEnabled,
    enabledCaPolicies: enabled.length,
    enabledCaPolicyNames: enabled.map((p) => p.name).slice(0, 10),
  };
  if (sdEnabled && enabled.length) {
    return driftResult('security-defaults', {
      finding: `Security defaults are ON while ${plural(enabled.length, 'Conditional Access policy is', 'Conditional Access policies are')} also enabled, so two control planes are enforcing at once.`,
      expected,
      found: `security defaults enabled AND ${plural(enabled.length, 'enabled CA policy', 'enabled CA policies')}`,
      evidence,
    });
  }
  if (!sdEnabled && !enabled.length) {
    return driftResult('security-defaults', {
      finding: 'Neither security defaults nor any enabled Conditional Access policy is in force, so the tenant has no baseline access control.',
      expected,
      found: 'security defaults disabled and no enabled CA policies',
      evidence,
    });
  }
  return okResult('security-defaults', {
    finding: sdEnabled
      ? 'Security defaults are the control plane and no Conditional Access policy is enabled alongside them.'
      : `Conditional Access is the control plane and security defaults are off, as they must be.`,
    expected,
    found: sdEnabled ? 'security defaults only' : `Conditional Access only (${plural(enabled.length, 'enabled policy', 'enabled policies')})`,
    evidence,
  });
}

// Conditional Access is the fleet standard. A tenant on security defaults alone
// is not broken, but it is not at the standard either, and that is exactly the
// gap this subsystem exists to surface.
function checkCaPolicies(ctx) {
  const { policies, baseline } = ctx;
  const min = baseline.conditionalAccess.minEnabledPolicies;
  const expected = `at least ${plural(min, 'enabled Conditional Access policy', 'enabled Conditional Access policies')}`;
  if (policies === null) {
    return ctx.policyStateMissing
      ? unknownResult('ca-policies', {
        finding: `Read ${plural(ctx.policyCount, 'policy', 'policies')} but none carried a state, so none of them can be classified.`,
        expected,
        missing: ['conditionalAccessPolicies.state'],
      })
      : unknownResult('ca-policies', {
        finding: 'Conditional Access policies could not be read.',
        expected,
        missing: ['conditionalAccessPolicies'],
      });
  }
  const enabled = policies.filter((p) => p.state === CA_ENABLED);
  const reportOnly = policies.filter((p) => p.state === CA_REPORT_ONLY);
  const disabled = policies.filter((p) => p.state === CA_DISABLED);
  const evidence = {
    total: policies.length,
    enabled: enabled.length,
    reportOnly: reportOnly.length,
    disabled: disabled.length,
    enabledPolicies: enabled.map((p) => ({ id: p.id, name: p.name })),
    reportOnlyPolicies: reportOnly.map((p) => ({ id: p.id, name: p.name })).slice(0, 20),
  };
  if (enabled.length >= min) {
    return okResult('ca-policies', {
      finding: `${plural(enabled.length, 'Conditional Access policy is', 'Conditional Access policies are')} enabled and enforcing.`,
      expected,
      found: `${plural(enabled.length, 'enabled policy', 'enabled policies')} of ${policies.length} total`,
      evidence,
    });
  }
  const stalled = reportOnly.length
    ? ` ${plural(reportOnly.length, 'policy is', 'policies are')} still report-only, so a rollout was started and never enforced.`
    : '';
  return driftResult('ca-policies', {
    finding: `No Conditional Access policy is enforcing in this tenant.${stalled}`,
    expected,
    found: `${plural(enabled.length, 'enabled policy', 'enabled policies')} (${reportOnly.length} report-only, ${disabled.length} disabled, ${policies.length} total)`,
    evidence,
  });
}

// Legacy authentication cannot do MFA, so it is the standing bypass around
// every other control. Security defaults block it too, and saying so is more
// useful than reporting drift on a tenant that is in fact covered.
function checkLegacyAuth(ctx) {
  const { policies, sdEnabled } = ctx;
  const expected = 'legacy authentication blocked, by an enabled Conditional Access policy or by security defaults';
  const blocking = policies === null ? [] : policies.filter(blocksLegacyAuth);
  if (blocking.length) {
    return okResult('legacy-auth', {
      finding: `Legacy authentication is blocked by ${plural(blocking.length, 'enabled policy', 'enabled policies')}.`,
      expected,
      found: `blocked by Conditional Access: ${blocking.map((p) => p.name).join(', ')}`,
      evidence: { blockedBy: 'conditionalAccess', policies: blocking.map((p) => ({ id: p.id, name: p.name, clientAppTypes: p.clientAppTypes })) },
    });
  }
  if (sdEnabled === true) {
    return okResult('legacy-auth', {
      finding: 'Legacy authentication is blocked by security defaults, which refuse it tenant-wide.',
      expected,
      found: 'blocked by security defaults',
      evidence: { blockedBy: 'securityDefaults', securityDefaultsEnabled: true },
    });
  }
  const missing = [];
  if (policies === null) missing.push('conditionalAccessPolicies');
  if (sdEnabled === null) missing.push('securityDefaults');
  if (missing.length) {
    return unknownResult('legacy-auth', {
      finding: `Cannot tell whether legacy authentication is blocked: ${missing.join(' and ')} could not be read.`,
      expected,
      missing,
    });
  }
  const enabled = policies.filter((p) => p.state === CA_ENABLED);
  return driftResult('legacy-auth', {
    finding: 'Nothing blocks legacy authentication, so any account can bypass MFA over a protocol that cannot do it.',
    expected,
    found: `security defaults off and none of the ${plural(enabled.length, 'enabled policy', 'enabled policies')} blocks the legacy client app types`,
    evidence: {
      securityDefaultsEnabled: sdEnabled,
      enabledPolicies: enabled.map((p) => ({
        id: p.id,
        name: p.name,
        clientAppTypes: p.clientAppTypes,
        builtInControls: p.builtInControls,
      })),
    },
  });
}

// The Microsoft "Block legacy authentication" shape: enabled, a block grant,
// and the two client app types that mean legacy (`exchangeActiveSync` for the
// EAS clients and `other` for everything else that speaks basic auth).
function blocksLegacyAuth(p) {
  if (p.state !== CA_ENABLED) return false;
  if (!p.builtInControls.includes('block')) return false;
  const apps = p.clientAppTypes;
  const hasOther = apps.includes('other');
  const hasEas = apps.includes('exchangeactivesync') || apps.includes('eassupported') || apps.includes('easunsupported');
  return hasOther && hasEas;
}

// The finding clients ask about before any other, and the one `ca-policies`
// does not answer: that check proves a policy is enforcing, this one proves the
// people behind it are actually enrolled. A tenant can have a flawless
// Conditional Access build and a third of its staff one prompt away from being
// locked out of it.
//
// Measured over MEMBERS. Guests are in the report too, but their credentials
// live in their home tenant and are not this tenant's to fix, so folding them
// into the same percentage would move a number the operator cannot act on.
function checkMfaRegistration(ctx) {
  const { registrations, baseline } = ctx;
  const min = baseline.mfaRegistration.minRegisteredPercent;
  const expected = `at least ${min}% of enabled member accounts registered for strong authentication`;
  if (registrations === null) {
    return ctx.registrationFieldsMissing
      ? unknownResult('mfa-registration', {
        finding: `Read ${plural(ctx.registrationCount, 'registration row', 'registration rows')} but none carried isMfaCapable, so nobody in them can be classified.`,
        expected,
        missing: ['mfaRegistration.isMfaCapable'],
      })
      : unknownResult('mfa-registration', {
        finding: `The authentication methods registration report could not be read, so registration is unknown. It needs the ${FACT_SCOPES.mfaRegistration} Graph permission.`,
        expected,
        missing: ['mfaRegistration'],
      });
  }
  if (!registrations.length) {
    // The report covers every enabled account in the tenant, so no rows at all
    // is a read that did not land, not a tenant with nobody in it. Calling it
    // 100% registered would be the worst false pass this module could emit.
    return unknownResult('mfa-registration', {
      finding: `The registration report came back with no rows. It covers every enabled account, so an empty report is an unread one rather than a tenant with no users. It needs the ${FACT_SCOPES.mfaRegistration} Graph permission.`,
      expected,
      missing: ['mfaRegistration'],
    });
  }
  const members = registrations.filter((r) => !r.guest);
  const guests = registrations.filter((r) => r.guest);
  if (!members.length) {
    return unknownResult('mfa-registration', {
      finding: `The registration report carried only ${plural(guests.length, 'guest row', 'guest rows')} and no member, so there is no member population to measure.`,
      expected,
      missing: ['mfaRegistration.members'],
    });
  }
  const unresolved = members.filter((r) => r.mfaCapable === null);
  if (unresolved.length) {
    return unknownResult('mfa-registration', {
      finding: `${plural(unresolved.length, 'member row', 'member rows')} of ${members.length} arrived without isMfaCapable, so the proportion cannot be computed honestly.`,
      expected,
      missing: ['mfaRegistration.isMfaCapable'],
    });
  }
  if (ctx.cut.registrations) {
    // A percentage over the rows that were read is a sample, and can land on
    // either side of the baseline, so it is no verdict in either direction.
    return unknownResult('mfa-registration', {
      finding: `Only the first ${plural(registrations.length, 'row', 'rows')} of the registration report were read before the page limit, so the proportion would describe a sample rather than the tenant.`,
      expected,
      missing: ['mfaRegistration.allPages'],
    });
  }
  const capable = members.filter((r) => r.mfaCapable === true);
  const without = members.filter((r) => r.mfaCapable !== true);
  // Registered but not capable is its own finding: the user did enrol, and
  // then the authentication methods policy stopped allowing what they enrolled.
  const registeredNotCapable = without.filter((r) => r.mfaRegistered === true);
  const passwordless = members.filter((r) => r.passwordless === true);
  const percent = Math.round((capable.length / members.length) * 100);
  const evidence = {
    members: members.length,
    capable: capable.length,
    percentCapable: percent,
    passwordlessCapable: passwordless.length,
    registeredButNotAllowedByPolicy: registeredNotCapable.map((r) => ({ id: r.id, name: r.name, upn: r.upn })).slice(0, 20),
    guests: guests.length,
    guestsCapable: guests.filter((r) => r.mfaCapable === true).length,
    accountsWithout: without.map((r) => ({ id: r.id, name: r.name, upn: r.upn })).slice(0, 50),
    truncated: without.length > 50 ? without.length - 50 : 0,
    note: 'The report covers enabled accounts only, so disabled accounts are absent by design rather than missing.',
  };
  // Compared as integers rather than on the rounded percentage, so 94.6% does
  // not pass a 95% baseline by way of Math.round.
  if (capable.length * 100 >= min * members.length) {
    return okResult('mfa-registration', {
      finding: `${capable.length} of ${plural(members.length, 'member account', 'member accounts')} (${percent}%) can perform strong authentication${passwordless.length ? `, ${passwordless.length} of them with a phishing-resistant method` : ''}.`,
      expected,
      found: `${percent}% registered and allowed by policy`,
      evidence,
    });
  }
  const stranded = registeredNotCapable.length
    ? ` ${plural(registeredNotCapable.length, 'account has', 'accounts have')} registered a method the authentication methods policy no longer allows, which is why enrolling did not make them capable.`
    : '';
  return driftResult('mfa-registration', {
    finding: `${plural(without.length, 'member account is', 'member accounts are')} not registered for strong authentication, leaving the tenant at ${percent}%.${stranded}`,
    expected,
    found: `${percent}% (${capable.length} of ${members.length})`,
    evidence,
  });
}

// The count of administrators is worth knowing; which of them can be phished is
// worth acting on. This is the finding that moves risk, and it needs both
// facts: the directory says who holds a privileged role, the registration
// report says what each of them can actually authenticate with.
//
// Groups and service principals holding a role are excluded from the judgment
// rather than failed: neither registers an authentication method, and reporting
// them as unprotected administrators would train the operator to skip the row.
function checkAdminMfa(ctx) {
  const { roles, registrations } = ctx;
  const expected = 'every user holding a privileged directory role registered for strong authentication';
  const missing = [];
  if (roles === null) missing.push('directoryRoles');
  if (registrations === null) missing.push(ctx.registrationFieldsMissing ? 'mfaRegistration.isMfaCapable' : 'mfaRegistration');
  if (missing.length) {
    return unknownResult('admin-mfa', {
      finding: `Cannot tell whether the administrators are protected: ${missing.join(' and ')} could not be read. The roles need the ${FACT_SCOPES.directoryRoles} Graph permission and the registration report needs ${FACT_SCOPES.mfaRegistration}.`,
      expected,
      missing,
    });
  }
  const holders = new Map();
  const nonHumans = [];
  let privilegedRoles = 0;
  let unexpanded = 0;
  for (const r of roles) {
    const roleName = privilegedRoleName(r);
    if (!roleName) continue;
    privilegedRoles += 1;
    if (!Array.isArray(r && r.members)) {
      // Same trap the Global Administrator count guards: a role read without
      // $expand=members holds an unknown number of people, not nobody.
      unexpanded += 1;
      continue;
    }
    for (const m of r.members) {
      const id = str(m && m.id);
      if (!id) continue;
      const kind = memberKind(m);
      if (kind !== 'user') {
        nonHumans.push({ id, name: str(m && m.displayName) || id, kind, role: roleName });
        continue;
      }
      const entry = holders.get(lower(id)) || {
        id,
        name: str(m && m.displayName) || str(m && m.userPrincipalName) || id,
        upn: str(m && m.userPrincipalName),
        roles: [],
      };
      if (!entry.roles.includes(roleName)) entry.roles.push(roleName);
      holders.set(lower(id), entry);
    }
  }
  if (!privilegedRoles) {
    return unknownResult('admin-mfa', {
      finding: 'None of the directory roles that were read is one this baseline treats as privileged, so there is no administrator population to judge.',
      expected,
      missing: ['directoryRoles.privilegedRoles'],
    });
  }
  const byId = new Map(registrations.map((r) => [r.id, r]));
  const gaps = [];
  const covered = [];
  const unresolved = [];
  for (const h of holders.values()) {
    const reg = byId.get(lower(h.id));
    if (!reg || reg.mfaCapable === null) {
      unresolved.push(h);
    } else if (reg.mfaCapable) {
      covered.push({ ...h, phishingResistant: reg.passwordless === true });
    } else {
      gaps.push({ ...h, registeredButNotAllowed: reg.mfaRegistered === true });
    }
  }
  const evidence = {
    privilegedRolesRead: privilegedRoles,
    holders: holders.size,
    withStrongAuth: covered.length,
    phishingResistant: covered.filter((h) => h.phishingResistant).length,
    without: gaps.map((h) => ({ id: h.id, name: h.name, upn: h.upn, roles: h.roles, registeredButNotAllowed: h.registeredButNotAllowed })),
    unresolved: unresolved.map((h) => ({ id: h.id, name: h.name, upn: h.upn, roles: h.roles })),
    nonHumanHolders: nonHumans.slice(0, 20),
    rolesWithoutMembers: unexpanded,
    note: '/directoryRoles returns ACTIVE assignments only. A tenant using PIM has eligible administrators who are not in this list and are not judged here.',
  };
  if (gaps.length) {
    const worst = gaps.slice(0, 5).map((h) => `${h.upn || h.name} (${h.roles.join(', ')})`).join('; ');
    return driftResult('admin-mfa', {
      finding: `${plural(gaps.length, 'privileged role holder has', 'privileged role holders have')} no strong authentication method the policy will accept: ${worst}${gaps.length > 5 ? ', and others' : ''}. These are the accounts an attacker only needs a password for.`,
      expected,
      found: `${gaps.length} of ${plural(holders.size, 'privileged holder', 'privileged holders')} without strong authentication`,
      evidence,
    });
  }
  if (unexpanded) {
    return unknownResult('admin-mfa', {
      finding: `${plural(unexpanded, 'privileged role was', 'privileged roles were')} read without members, so an administrator could be missing from this judgment.`,
      expected,
      missing: ['directoryRoles.members'],
    });
  }
  if (!holders.size) {
    return unknownResult('admin-mfa', {
      finding: `No user holds a privileged role in the ${plural(privilegedRoles, 'role', 'roles')} that were read${nonHumans.length ? `, though ${plural(nonHumans.length, 'group or service principal does', 'groups or service principals do')}` : ''}, so there is nobody to judge.`,
      expected,
      missing: ['directoryRoles.members'],
    });
  }
  if (unresolved.length) {
    // The registration report skips disabled accounts, so a holder missing
    // from it is either disabled or was never read. Either is a question, not
    // a pass.
    return unknownResult('admin-mfa', {
      finding: `${plural(unresolved.length, 'privileged role holder does', 'privileged role holders do')} not appear in the registration report, which covers enabled accounts only, so their authentication cannot be confirmed either way.`,
      expected,
      missing: ['mfaRegistration.privilegedHolders'],
    });
  }
  const resistant = evidence.phishingResistant;
  return okResult('admin-mfa', {
    finding: `${plural(holders.size, 'privileged role holder is', 'privileged role holders are')} registered for strong authentication${resistant ? `, ${resistant} of them with a phishing-resistant method` : ', though none with a phishing-resistant method'}.`,
    expected,
    found: `${holders.size} of ${holders.size} covered`,
    evidence,
  });
}

// The doctrine every Conditional Access playbook in this repo is gated on: a
// break-glass account excluded from every enforcing policy, so a bad policy or
// a broken MFA provider cannot lock the tenant out of itself.
//
// The check cannot know WHICH principal is the break-glass account, and it does
// not need to. What it can prove is that one principal is excluded from all of
// them, which is the property that actually keeps the tenant reachable. A
// policy with no exclusion at all is the common and dangerous case.
function checkBreakGlass(ctx) {
  const { policies } = ctx;
  const expected = 'at least one principal excluded from every enabled Conditional Access policy';
  if (policies === null) {
    return unknownResult('break-glass', {
      finding: 'Conditional Access policies could not be read.',
      expected,
      missing: ['conditionalAccessPolicies'],
    });
  }
  const enabled = policies.filter((p) => p.state === CA_ENABLED);
  if (!enabled.length) {
    // Not applicable rather than passing. Reporting ok here would read as "the
    // break-glass arrangement is sound", which is a claim about a tenant that
    // has no enforcing policy to be excluded from.
    return unknownResult('break-glass', {
      finding: 'No enabled Conditional Access policy, so there is nothing to hold a break-glass exclusion yet.',
      expected,
      missing: ['enabled conditionalAccessPolicies'],
    });
  }
  // A keyword in excludeUsers is dropped before the sets are built. Left in, a
  // tenant whose every policy excludes only GuestsOrExternalUsers would share
  // that keyword as its "break-glass exclusion" and pass, with no admin account
  // excluded anywhere. Groups are always object ids, so they are kept as read.
  const sets = enabled.map((p) => new Set([
    ...p.excludeUsers.filter((u) => !CA_USER_KEYWORDS.has(lower(u))),
    ...p.excludeGroups,
  ]));
  const bare = enabled.filter((p, i) => sets[i].size === 0);
  if (bare.length) {
    return driftResult('break-glass', {
      finding: `${plural(bare.length, 'enabled policy excludes', 'enabled policies exclude')} nobody, so an authentication failure would lock every administrator out.`,
      expected,
      found: `${bare.length} of ${plural(enabled.length, 'enabled policy has', 'enabled policies have')} no user or group exclusion`,
      evidence: {
        policiesWithoutExclusion: bare.map((p) => ({ id: p.id, name: p.name })),
        enabledPolicies: enabled.map((p, i) => ({ id: p.id, name: p.name, excludedPrincipals: sets[i].size })),
      },
    });
  }
  const shared = [...sets[0]].filter((id) => sets.every((s) => s.has(id)));
  if (!shared.length) {
    return driftResult('break-glass', {
      finding: `Every enabled policy excludes someone, but no single principal is excluded from all ${enabled.length} of them, so no account is guaranteed a way in.`,
      expected,
      found: 'exclusions present but inconsistent across the enabled policies',
      evidence: {
        enabledPolicies: enabled.map((p, i) => ({ id: p.id, name: p.name, excluded: [...sets[i]] })),
      },
    });
  }
  return okResult('break-glass', {
    finding: `${plural(shared.length, 'principal is', 'principals are')} excluded from all ${plural(enabled.length, 'enabled policy', 'enabled policies')}.`,
    expected,
    found: `${plural(shared.length, 'principal', 'principals')} excluded everywhere`,
    evidence: {
      sharedExclusions: shared,
      enabledPolicies: enabled.length,
      note: 'The exclusion is by object id. Confirm it resolves to the break-glass account rather than to a person.',
    },
  });
}

function checkGlobalAdmins(ctx) {
  const { roles, baseline } = ctx;
  const { min, max } = baseline.globalAdmins;
  const expected = `between ${min} and ${max} Global Administrators`;
  if (roles === null) {
    return unknownResult('global-admins', {
      finding: 'Directory roles could not be read.',
      expected,
      missing: ['directoryRoles'],
    });
  }
  const role = findGlobalAdminRole(roles);
  if (!role) {
    return unknownResult('global-admins', {
      finding: 'The Global Administrator role was not present in the directory role list that was read.',
      expected,
      missing: ['directoryRoles.globalAdministrator'],
    });
  }
  if (!Array.isArray(role.members)) {
    // The role came back without $expand=members. Counting that as zero would
    // report a lockout risk on a tenant that simply was not asked properly.
    return unknownResult('global-admins', {
      finding: 'The Global Administrator role was read without its members, so the count is unknown.',
      expected,
      missing: ['directoryRoles.members'],
    });
  }
  const members = role.members.map((m) => ({
    id: str(m && m.id),
    name: str(m && m.displayName) || str(m && m.userPrincipalName) || str(m && m.id),
    upn: str(m && m.userPrincipalName),
    kind: memberKind(m),
  }));
  const count = members.length;
  const groups = members.filter((m) => m.kind === 'group').length;
  const sps = members.filter((m) => m.kind === 'servicePrincipal').length;
  const evidence = {
    count,
    users: count - groups - sps,
    groups,
    servicePrincipals: sps,
    members: members.map((m) => ({ id: m.id, name: m.name, upn: m.upn, kind: m.kind })),
    note: '/directoryRoles returns ACTIVE assignments only. A tenant using PIM will show fewer holders here than it has eligible ones.',
  };
  const composition = groups || sps
    ? ` ${plural(groups, 'group', 'groups')} and ${plural(sps, 'service principal', 'service principals')} hold the role as well, so the number of humans may be higher.`
    : '';
  if (count < min) {
    return driftResult('global-admins', {
      finding: `Only ${plural(count, 'Global Administrator', 'Global Administrators')} hold the role, which is a lockout risk if that account is lost. If this tenant uses PIM, the eligible assignments are not counted here.`,
      expected,
      found: `${count} active`,
      evidence,
    });
  }
  if (count > max) {
    return driftResult('global-admins', {
      finding: `${plural(count, 'account holds', 'accounts hold')} Global Administrator permanently, which is standing privilege well past the baseline.${composition}`,
      expected,
      found: `${count} active`,
      evidence,
    });
  }
  return okResult('global-admins', {
    finding: `${plural(count, 'account holds', 'accounts hold')} Global Administrator, inside the baseline range.${composition}`,
    expected,
    found: `${count} active`,
    evidence,
  });
}

// SMS and voice are MFA that a SIM swap or a redirected call defeats, and
// leaving them enabled means the strongest method a user has is not the one an
// attacker has to beat. The second half of the check is the migration state:
// while the tenant is short of migrationComplete, the legacy per-user MFA and
// SSPR settings are still being honoured underneath, so the methods policy on
// its own does not describe what the tenant will actually accept.
function checkWeakAuthMethods(ctx) {
  const { methodsPolicy } = ctx;
  const expected = 'SMS and voice call disabled as authentication methods, and the tenant migrated off the legacy MFA settings';
  if (methodsPolicy === null) {
    return unknownResult('weak-auth-methods', {
      finding: `The authentication methods policy could not be read. It needs the ${FACT_SCOPES.authenticationMethodsPolicy} Graph permission.`,
      expected,
      missing: ['authenticationMethodsPolicy'],
    });
  }
  if (methodsPolicy.configs === null || !methodsPolicy.configs.length) {
    // Graph expands the whole set of method configurations automatically, so
    // an absent or empty collection is a projection that went wrong, never a
    // tenant with no authentication methods.
    return unknownResult('weak-auth-methods', {
      finding: 'The authentication methods policy was read without its method configurations, so no method can be classified.',
      expected,
      missing: ['authenticationMethodsPolicy.authenticationMethodConfigurations'],
    });
  }
  const byId = new Map(methodsPolicy.configs.map((c) => [c.id, c]));
  const absent = [...WEAK_METHOD_IDS.keys()].filter((id) => !byId.has(id));
  if (absent.length) {
    return unknownResult('weak-auth-methods', {
      finding: `The methods policy was read but carried no configuration for ${absent.map((id) => WEAK_METHOD_IDS.get(id)).join(' or ')}, so those methods cannot be judged.`,
      expected,
      missing: absent.map((id) => `authenticationMethodsPolicy.${id}`),
    });
  }
  const unstated = [...WEAK_METHOD_IDS.keys()].filter((id) => !byId.get(id).state);
  if (unstated.length) {
    return unknownResult('weak-auth-methods', {
      finding: `The ${unstated.map((id) => WEAK_METHOD_IDS.get(id)).join(' and ')} configuration came back without a state, so whether it is enabled is unknown.`,
      expected,
      missing: unstated.map((id) => `authenticationMethodsPolicy.${id}.state`),
    });
  }
  const enabled = [...WEAK_METHOD_IDS.keys()].filter((id) => byId.get(id).state === METHOD_ENABLED);
  const evidence = {
    sms: byId.get('sms').state,
    voice: byId.get('voice').state,
    policyMigrationState: methodsPolicy.migrationState || null,
    methodsRead: methodsPolicy.configs.length,
    enabledMethods: methodsPolicy.configs.filter((c) => c.state === METHOD_ENABLED).map((c) => c.id),
  };
  if (enabled.length) {
    const names = enabled.map((id) => WEAK_METHOD_IDS.get(id)).join(' and ');
    return driftResult('weak-auth-methods', {
      finding: `${names} ${enabled.length === 1 ? 'is' : 'are'} still enabled as ${enabled.length === 1 ? 'an authentication method' : 'authentication methods'}, so a SIM swap or a redirected call is enough to pass this tenant's MFA.`,
      expected,
      found: `${names} enabled`,
      evidence,
    });
  }
  if (!methodsPolicy.migrationState) {
    return unknownResult('weak-auth-methods', {
      finding: 'SMS and voice are both disabled, but the policy was read without policyMigrationState, so whether the legacy MFA settings are still being honoured underneath is unknown.',
      expected,
      missing: ['authenticationMethodsPolicy.policyMigrationState'],
    });
  }
  if (methodsPolicy.migrationState !== MIGRATION_COMPLETE) {
    return driftResult('weak-auth-methods', {
      finding: `SMS and voice are disabled in the methods policy, but the tenant is at ${methodsPolicy.migrationState} rather than migrationComplete, so the legacy per-user MFA and SSPR settings are still being respected and may allow what this policy refuses.`,
      expected,
      found: `SMS and voice disabled, migration state ${methodsPolicy.migrationState}`,
      evidence,
    });
  }
  return okResult('weak-auth-methods', {
    finding: 'SMS and voice call are both disabled, and the tenant has finished migrating off the legacy MFA settings, so the methods policy is the whole truth.',
    expected,
    found: 'SMS and voice disabled, migration complete',
    evidence,
  });
}

// Illicit consent grant: the attacker never needs a password, only for one
// employee to click through a consent prompt for an app that then reads their
// mail on its own schedule. The tenant-wide setting is the whole defence, and
// it is one field. The second half, whether ordinary users may register
// applications, is the same class of problem one step earlier.
function checkUserConsent(ctx) {
  const { authPolicy } = ctx;
  const expected = 'user consent limited to low-impact permissions from verified publishers or disabled outright, and application registration limited to administrators';
  if (authPolicy === null) {
    return unknownResult('user-consent', {
      finding: `The authorization policy could not be read. It needs the ${FACT_SCOPES.authorizationPolicy} Graph permission.`,
      expected,
      missing: ['authorizationPolicy'],
    });
  }
  const perms = isPlainObject(authPolicy.defaultUserRolePermissions) ? authPolicy.defaultUserRolePermissions : null;
  if (!perms) {
    return unknownResult('user-consent', {
      finding: 'The authorization policy was read without defaultUserRolePermissions, which is where both of these settings live.',
      expected,
      missing: ['authorizationPolicy.defaultUserRolePermissions'],
    });
  }
  const missing = [];
  const assigned = Array.isArray(perms.permissionGrantPoliciesAssigned)
    ? strs(perms.permissionGrantPoliciesAssigned)
    : null;
  if (assigned === null) missing.push('authorizationPolicy.permissionGrantPoliciesAssigned');
  const canCreateApps = typeof perms.allowedToCreateApps === 'boolean' ? perms.allowedToCreateApps : null;
  if (canCreateApps === null) missing.push('authorizationPolicy.allowedToCreateApps');

  const selfPolicies = (assigned || [])
    .filter((a) => lower(a).indexOf(SELF_CONSENT_PREFIX) === 0)
    .map((a) => a.slice(SELF_CONSENT_PREFIX.length));
  const broad = selfPolicies.filter((p) => lower(p) !== LOW_IMPACT_CONSENT_POLICY);
  const evidence = {
    permissionGrantPoliciesAssigned: assigned,
    userConsentPolicies: selfPolicies,
    userConsentAllowed: assigned === null ? null : selfPolicies.length > 0,
    allowedToCreateApps: canCreateApps,
    allowUserConsentForRiskyApps: typeof authPolicy.allowUserConsentForRiskyApps === 'boolean' ? authPolicy.allowUserConsentForRiskyApps : null,
    allowedToCreateTenants: typeof perms.allowedToCreateTenants === 'boolean' ? perms.allowedToCreateTenants : null,
  };
  const problems = [];
  if (broad.some((p) => lower(p) === LEGACY_CONSENT_POLICY)) {
    problems.push(`any user can consent to any permission that does not require an administrator, for any application (${LEGACY_CONSENT_POLICY})`);
  }
  const custom = broad.filter((p) => lower(p) !== LEGACY_CONSENT_POLICY);
  if (custom.length) {
    problems.push(`user consent is governed by ${plural(custom.length, 'app consent policy', 'app consent policies')} this baseline does not recognize (${custom.join(', ')}), which may be tighter than the built-in low-impact policy but has to be read to know`);
  }
  if (canCreateApps === true) problems.push('every member of the tenant can register applications');
  if (problems.length) {
    return driftResult('user-consent', {
      finding: `${sentence(problems.join('; and '))}. Consent to a malicious application needs no password and survives a password reset.`,
      expected,
      found: [
        assigned === null ? null : selfPolicies.length ? `user consent via ${selfPolicies.join(', ')}` : 'user consent disabled',
        canCreateApps === null ? null : `application registration ${canCreateApps ? 'open to all members' : 'limited to administrators'}`,
      ].filter(Boolean).join(', '),
      evidence,
    });
  }
  if (missing.length) {
    return unknownResult('user-consent', {
      finding: `The authorization policy was read but ${missing.join(' and ')} was not in it, so the settings cannot be confirmed.`,
      expected,
      missing,
    });
  }
  return okResult('user-consent', {
    finding: selfPolicies.length
      ? 'User consent is limited to low-impact permissions from verified publishers, and only administrators can register applications.'
      : 'Users cannot consent to applications at all, and only administrators can register them.',
    expected,
    found: `${selfPolicies.length ? `user consent via ${LOW_IMPACT_CONSENT_POLICY}` : 'user consent disabled'}, application registration limited to administrators`,
    evidence,
  });
}

// Who can bring an outsider into the tenant, and what that outsider can see
// once they are in. Guest invitation open to everyone means any member, or in
// the worst setting any existing guest, can extend the directory; the guest
// role being the full User role means the guest then reads it like an employee.
function checkGuestInvite(ctx) {
  const { authPolicy } = ctx;
  const expected = 'guest invitation limited to administrators and guest inviters, and guests holding the Guest User role or tighter';
  if (authPolicy === null) {
    return unknownResult('guest-invite', {
      finding: `The authorization policy could not be read. It needs the ${FACT_SCOPES.authorizationPolicy} Graph permission.`,
      expected,
      missing: ['authorizationPolicy'],
    });
  }
  const invites = lower(authPolicy.allowInvitesFrom);
  const roleId = lower(authPolicy.guestUserRoleId);
  const roleName = GUEST_ROLE_NAMES.get(roleId) || null;
  const missing = [];
  if (!invites || (!INVITES_CONTAINED.includes(invites) && !INVITES_OPEN.includes(invites))) {
    missing.push('authorizationPolicy.allowInvitesFrom');
  }
  // Microsoft supports exactly three guest role ids. An id that is none of
  // them is a value this module has not been taught, and guessing at it would
  // be worse than saying so.
  if (!roleName) missing.push('authorizationPolicy.guestUserRoleId');
  const evidence = {
    allowInvitesFrom: str(authPolicy.allowInvitesFrom) || null,
    guestUserRoleId: str(authPolicy.guestUserRoleId) || null,
    guestUserRole: roleName,
    allowEmailVerifiedUsersToJoinOrganization: typeof authPolicy.allowEmailVerifiedUsersToJoinOrganization === 'boolean'
      ? authPolicy.allowEmailVerifiedUsersToJoinOrganization
      : null,
  };
  const problems = [];
  if (invites === 'everyone') {
    problems.push('anyone in the organization, including existing guests, can invite further guests');
  } else if (invites === 'adminsguestinvitersandallmembers') {
    problems.push('every member can invite guests');
  }
  if (roleId === GUEST_ROLE_AS_MEMBER) {
    problems.push('guests are given the full User role, so an invited outsider reads the directory with the same permissions as an employee');
  }
  if (problems.length) {
    return driftResult('guest-invite', {
      finding: `${sentence(problems.join(', and '))}.`,
      expected,
      found: `allowInvitesFrom ${evidence.allowInvitesFrom || 'unreadable'}, guest role ${roleName || evidence.guestUserRoleId || 'unreadable'}`,
      evidence,
    });
  }
  if (missing.length) {
    return unknownResult('guest-invite', {
      finding: `The authorization policy was read but ${missing.join(' and ')} did not carry a value this module recognizes, so the guest posture cannot be confirmed.`,
      expected,
      missing,
    });
  }
  return okResult('guest-invite', {
    finding: invites === 'none'
      ? `Nobody can invite guests, and guests hold the ${roleName} role.`
      : `Only administrators and guest inviters can invite guests, and guests hold the ${roleName} role.`,
    expected,
    found: `allowInvitesFrom ${evidence.allowInvitesFrom}, guest role ${roleName}`,
    evidence,
  });
}

// The finding nothing else in the estate catches until an integration stops
// working on a Sunday morning. Secrets and certificates on application
// registrations expire silently, and the first symptom is a broken sync.
//
// `now` comes from the facts rather than the clock, which is what keeps this
// replayable: the same cached facts always produce the same verdict.
function checkAppCredentials(ctx) {
  const { applications, now, baseline } = ctx;
  const window = baseline.appCredentials.expiringWithinDays;
  const expected = window === 0
    ? 'no expired credentials on application registrations'
    : `no application credential expired or expiring within ${plural(window, 'day', 'days')}`;
  const missing = [];
  if (applications === null) missing.push('applications');
  if (now === null) missing.push('now');
  if (missing.length) {
    return unknownResult('app-credentials', {
      finding: applications === null
        ? `Application registrations could not be read. They need the ${FACT_SCOPES.applications} Graph permission.`
        : 'Application registrations were read but the evaluation was given no `now` fact, so no expiry can be measured against anything.',
      expected,
      missing,
    });
  }
  if (!applications.length) {
    // /applications is paged, and a tenant with no application registrations
    // at all is unusual enough that an empty read is more likely a page that
    // was never followed than a genuinely empty estate.
    return unknownResult('app-credentials', {
      finding: `No application registrations came back. /applications is paged, so an empty read is treated as unread rather than as proof that nothing is expiring. It needs the ${FACT_SCOPES.applications} Graph permission.`,
      expected,
      missing: ['applications'],
    });
  }
  if (!applications.some((a) => a.projected)) {
    // The read came back without the credential projection. Counting zero here
    // would report a clean estate off a question that was never asked.
    return unknownResult('app-credentials', {
      finding: `Read ${plural(applications.length, 'application registration', 'application registrations')} but none carried passwordCredentials or keyCredentials, so nothing can be concluded about expiry.`,
      expected,
      missing: ['applications.passwordCredentials'],
    });
  }
  const horizon = now + window * DAY_MS;
  const expired = [];
  const expiring = [];
  const undated = [];
  let credentials = 0;
  for (const app of applications) {
    for (const c of app.creds) {
      credentials += 1;
      const row = {
        app: app.name,
        appId: app.appId,
        objectId: app.id,
        kind: c.kind,
        name: c.name,
        keyId: c.keyId,
        endDateTime: c.endDateTime,
      };
      if (c.endsAt === null) {
        undated.push(row);
      } else if (c.endsAt <= now) {
        expired.push({ ...row, daysAgo: daysBetween(c.endsAt, now) });
      } else if (c.endsAt <= horizon) {
        expiring.push({ ...row, daysRemaining: daysBetween(now, c.endsAt) });
      }
    }
  }
  const evidence = {
    applications: applications.length,
    credentials,
    expired: expired.slice(0, 50),
    expiring: expiring.sort((a, b) => a.daysRemaining - b.daysRemaining).slice(0, 50),
    undated: undated.slice(0, 20),
    windowDays: window,
  };
  if (expired.length || expiring.length) {
    const soonest = expiring.length ? expiring[0] : null;
    return driftResult('app-credentials', {
      finding: [
        expired.length ? `${plural(expired.length, 'application credential has', 'application credentials have')} already expired` : '',
        expiring.length ? `${plural(expiring.length, 'application credential expires', 'application credentials expire')} within ${plural(window, 'day', 'days')}${soonest ? `, the soonest being the ${soonest.kind} on ${soonest.app} in ${plural(soonest.daysRemaining, 'day', 'days')}` : ''}` : '',
      ].filter(Boolean).join(', and ') + '. Each one breaks whatever it authenticates the moment it lapses.' + (ctx.cut.applications ? CUT_SHORT_NOTE : ''),
      expected,
      found: `${ctx.cut.applications ? 'at least ' : ''}${expired.length} expired, ${expiring.length} expiring within ${plural(window, 'day', 'days')}, of ${plural(credentials, 'credential', 'credentials')} on ${plural(applications.length, 'application', 'applications')}`,
      evidence,
    });
  }
  if (ctx.cut.applications) {
    return unknownResult('app-credentials', {
      finding: `Only the first ${plural(applications.length, 'application registration', 'application registrations')} were read before the page limit, so nothing can be concluded about the rest.`,
      expected,
      missing: ['applications.allPages'],
    });
  }
  if (undated.length) {
    return unknownResult('app-credentials', {
      finding: `${plural(undated.length, 'credential carries', 'credentials carry')} no readable endDateTime, so they cannot be confirmed in date.`,
      expected,
      missing: ['applications.passwordCredentials.endDateTime'],
    });
  }
  return okResult('app-credentials', {
    finding: credentials
      ? `${plural(credentials, 'credential', 'credentials')} across ${plural(applications.length, 'application registration', 'application registrations')} ${credentials === 1 ? 'is' : 'are'} in date, with none expiring within ${plural(window, 'day', 'days')}.`
      : `None of the ${plural(applications.length, 'application registration', 'application registrations')} carries a secret or a certificate, so there is nothing to expire.`,
    expected,
    found: `0 expired, 0 expiring within ${plural(window, 'day', 'days')}`,
    evidence,
  });
}

// An enabled account nobody signs into is two findings at once: a credential an
// attacker can work on unobserved, and a seat the client is still paying for.
// Interactive sign-in is the measure, because a non-interactive one only proves
// a token was still being refreshed somewhere.
function checkStaleAccounts(ctx) {
  const { enabledUsers, now, baseline } = ctx;
  const days = baseline.staleAccounts.inactiveDays;
  const tolerance = baseline.staleAccounts.maxStaleAccounts;
  const expected = tolerance === 0
    ? `no enabled account without an interactive sign-in in ${plural(days, 'day', 'days')}`
    : `at most ${plural(tolerance, 'enabled account', 'enabled accounts')} without an interactive sign-in in ${plural(days, 'day', 'days')}`;
  const missing = [];
  if (enabledUsers === null) missing.push('enabledUsers');
  if (now === null) missing.push('now');
  if (missing.length) {
    return unknownResult('stale-accounts', {
      finding: enabledUsers === null
        ? `Enabled accounts could not be read. signInActivity needs the ${FACT_SCOPES.enabledUsers} Graph permissions.`
        : 'Enabled accounts were read but the evaluation was given no `now` fact, so no account can be aged.',
      expected,
      missing,
    });
  }
  const projected = enabledUsers.some((u) => isPlainObject(u) && Object.prototype.hasOwnProperty.call(u, 'signInActivity'));
  if (enabledUsers.length && !projected) {
    // signInActivity is not returned unless it is asked for by name. A read
    // without it would make every account look like it had never signed in.
    return unknownResult('stale-accounts', {
      finding: `Read ${plural(enabledUsers.length, 'enabled account', 'enabled accounts')} but none carried signInActivity, so no account can be aged. It has to be named in $select and needs the ${FACT_SCOPES.enabledUsers} Graph permissions.`,
      expected,
      missing: ['enabledUsers.signInActivity'],
    });
  }
  const cutoff = now - days * DAY_MS;
  const stale = [];
  const never = [];
  let tooNew = 0;
  for (const u of enabledUsers) {
    if (!isPlainObject(u)) continue;
    // An account created inside the window cannot have gone unused for the
    // whole of it. This is the commonest blank lastSignInDateTime of all: a new
    // hire whose account exists before their first sign-in. Counting it as
    // never used flipped a clean tenant to drift on every onboarding, and back
    // again once the user signed in. A missing or unreadable creation date
    // keeps the rule below, so a read without it is judged as before.
    const created = timeMs(u.createdDateTime);
    if (created !== null && created > cutoff) {
      tooNew += 1;
      continue;
    }
    const activity = isPlainObject(u.signInActivity) ? u.signInActivity : null;
    const last = activity ? timeMs(activity.lastSignInDateTime) : null;
    const row = {
      id: str(u.id),
      name: str(u.displayName) || str(u.userPrincipalName) || str(u.id),
      upn: str(u.userPrincipalName),
      lastSignInDateTime: activity ? str(activity.lastSignInDateTime) || null : null,
    };
    if (last === null) {
      // An account with no lastSignInDateTime has either never been signed
      // into or was last signed into before Microsoft started keeping the
      // figure in April 2020. Both are "not being used", and the finding says
      // so rather than pretending to know which.
      never.push(row);
    } else if (last <= cutoff) {
      stale.push({ ...row, daysSinceSignIn: daysBetween(last, now) });
    }
  }
  const all = stale.concat(never);
  const evidence = {
    enabledAccounts: enabledUsers.length,
    staleAccounts: all.length,
    inactiveDays: days,
    neverSignedIn: never.length,
    createdInsideWindow: tooNew,
    accounts: stale.sort((a, b) => b.daysSinceSignIn - a.daysSinceSignIn).concat(never).slice(0, 50),
    truncated: all.length > 50 ? all.length - 50 : 0,
    note: 'lastSignInDateTime is the interactive sign-in only, and is blank for accounts never signed into as well as for ones last used before April 2020.',
  };
  // Only the accounts old enough to be aged count as active, so the sentence
  // below stays true when some were too new to judge.
  const active = enabledUsers.length - tooNew - all.length;
  const newPart = tooNew
    ? ` ${plural(tooNew, 'account was', 'accounts were')} created inside the window and ${tooNew === 1 ? 'is' : 'are'} too new to age.`
    : '';
  if (all.length <= tolerance && ctx.cut.enabledUsers) {
    return unknownResult('stale-accounts', {
      finding: `Only the first ${plural(enabledUsers.length, 'enabled account', 'enabled accounts')} were read before the page limit, so the rest could hold stale accounts this read never saw.`,
      expected,
      missing: ['enabledUsers.allPages'],
    });
  }
  if (all.length <= tolerance) {
    return okResult('stale-accounts', {
      finding: enabledUsers.length
        ? `${plural(active, 'enabled account has', 'enabled accounts have')} signed in interactively inside ${plural(days, 'day', 'days')}${all.length ? `, and the ${all.length} that have not are within the tolerance of ${tolerance}` : ''}.${newPart}`
        : 'The read returned no enabled accounts, so there is none to be stale.',
      expected,
      found: `${all.length} of ${plural(enabledUsers.length, 'enabled account', 'enabled accounts')} inactive`,
      evidence,
    });
  }
  const neverPart = never.length
    ? ` ${plural(never.length, 'of them has', 'of them have')} no recorded interactive sign-in at all.`
    : '';
  return driftResult('stale-accounts', {
    finding: `${plural(all.length, 'enabled account has', 'enabled accounts have')} not been signed into interactively in ${plural(days, 'day', 'days')}, so each is a live credential nobody is watching and, where licensed, a seat nobody is using.${neverPart}${ctx.cut.enabledUsers ? CUT_SHORT_NOTE : ''}`,
    expected,
    found: `${ctx.cut.enabledUsers ? 'at least ' : ''}${all.length} of ${plural(enabledUsers.length, 'enabled account', 'enabled accounts')} inactive for ${plural(days, 'day', 'days')}`,
    evidence,
  });
}

// Entitlement the client pays for and does not use. P1 buys Conditional Access;
// a tenant holding P1 with nothing enforcing is paying for a feature it has not
// turned on. P2 buys PIM and Identity Protection, and the readable proof of
// that within this module's Graph reads is a risk-conditioned policy, so the
// finding names the proxy rather than pretending to have checked PIM.
function checkPremiumUnused(ctx) {
  const { skus, policies } = ctx;
  const expected = 'Entra ID P1/P2 entitlement, where present, is actually in use';
  if (skus === null) {
    return unknownResult('premium-unused', {
      finding: 'Subscriptions could not be read, so entitlement is unknown.',
      expected,
      missing: ['subscribedSkus'],
    });
  }
  const p1Skus = skusWithPlan(skus, P1_PLAN);
  const p2Skus = skusWithPlan(skus, P2_PLAN);
  const seats = (arr) => arr.map((s) => ({ sku: s.part, enabled: s.enabled, consumed: s.consumed }));
  if (!p1Skus.length && !p2Skus.length) {
    return okResult('premium-unused', {
      finding: 'The tenant holds no Entra ID P1 or P2 entitlement, so there is none going to waste.',
      expected,
      found: 'no P1 or P2 entitlement',
      evidence: { entraP1: false, entraP2: false, skus: skus.filter(liveSku).map((s) => s.part) },
    });
  }
  if (policies === null) {
    return unknownResult('premium-unused', {
      finding: 'Premium entitlement is present, but Conditional Access could not be read, so whether it is used is unknown.',
      expected,
      missing: ['conditionalAccessPolicies'],
    });
  }
  const enabled = policies.filter((p) => p.state === CA_ENABLED);
  const riskPolicies = enabled.filter((p) => p.riskConditions > 0);
  const evidence = {
    entraP1: !!p1Skus.length,
    entraP2: !!p2Skus.length,
    p1Skus: seats(p1Skus),
    p2Skus: seats(p2Skus),
    enabledCaPolicies: enabled.length,
    riskConditionedPolicies: riskPolicies.map((p) => ({ id: p.id, name: p.name })),
  };
  const idle = [];
  if (p1Skus.length && !enabled.length) idle.push('P1 (no enabled Conditional Access policy)');
  if (p2Skus.length && !riskPolicies.length) idle.push('P2 (no risk-conditioned Conditional Access policy)');
  if (!idle.length) {
    return okResult('premium-unused', {
      finding: `Premium entitlement is being used: ${plural(enabled.length, 'enabled Conditional Access policy', 'enabled Conditional Access policies')}${p2Skus.length ? `, ${riskPolicies.length} of them risk-conditioned` : ''}.`,
      expected,
      found: `${p1Skus.length ? 'P1' : ''}${p1Skus.length && p2Skus.length ? ' and ' : ''}${p2Skus.length ? 'P2' : ''} entitlement in use`,
      evidence,
    });
  }
  const p2Caveat = idle.some((s) => s.startsWith('P2'))
    ? ' P2 usage is inferred from risk-conditioned policies only, so confirm PIM before telling the client they are paying for nothing.'
    : '';
  return driftResult('premium-unused', {
    finding: `The tenant pays for ${idle.join(' and ')} and nothing readable is using it.${p2Caveat}`,
    expected,
    found: `entitled to ${[p1Skus.length ? 'P1' : '', p2Skus.length ? 'P2' : ''].filter(Boolean).join(' and ')}, unused: ${idle.join(', ')}`,
    evidence,
  });
}

// Straight waste, and the kind an operator can bill for finding: a disabled
// account still consuming a paid seat. Fed by a read of the disabled accounts
// with their assignedLicenses projected.
function checkLicensedDisabled(ctx) {
  const { disabledUsers, skus, baseline } = ctx;
  const tolerance = baseline.licensing.maxLicensedDisabledUsers;
  const expected = tolerance === 0
    ? 'no licences assigned to disabled accounts'
    : `at most ${plural(tolerance, 'licensed disabled account', 'licensed disabled accounts')}`;
  if (disabledUsers === null) {
    return unknownResult('licensed-disabled', {
      finding: 'Disabled accounts could not be read.',
      expected,
      missing: ['disabledUsers'],
    });
  }
  const projected = disabledUsers.some((u) => isPlainObject(u) && Object.prototype.hasOwnProperty.call(u, 'assignedLicenses'));
  if (disabledUsers.length && !projected) {
    // The read came back without the licence projection. Counting zero here
    // would report a clean tenant off a question that was never asked.
    return unknownResult('licensed-disabled', {
      finding: `Read ${plural(disabledUsers.length, 'disabled account', 'disabled accounts')} but none carried assignedLicenses, so nothing can be concluded about waste.`,
      expected,
      missing: ['disabledUsers.assignedLicenses'],
    });
  }
  const skuName = new Map((skus || []).map((s) => [s.skuId, s.part]));
  const licensed = [];
  const bySku = new Map();
  for (const u of disabledUsers) {
    const licences = Array.isArray(u && u.assignedLicenses) ? u.assignedLicenses : [];
    if (!licences.length) continue;
    const parts = licences.map((l) => skuName.get(lower(l && l.skuId)) || lower(l && l.skuId) || '(unknown sku)');
    for (const p of parts) bySku.set(p, (bySku.get(p) || 0) + 1);
    licensed.push({
      id: str(u.id),
      name: str(u.displayName) || str(u.userPrincipalName) || str(u.id),
      upn: str(u.userPrincipalName),
      skus: parts,
    });
  }
  const evidence = {
    disabledAccounts: disabledUsers.length,
    licensedDisabledAccounts: licensed.length,
    bySku: [...bySku.entries()].sort((a, b) => b[1] - a[1]).map(([sku, count]) => ({ sku, count })),
    accounts: licensed.slice(0, 50),
    truncated: licensed.length > 50 ? licensed.length - 50 : 0,
  };
  if (licensed.length <= tolerance && ctx.cut.disabledUsers) {
    return unknownResult('licensed-disabled', {
      finding: `Only the first ${plural(disabledUsers.length, 'disabled account', 'disabled accounts')} were read before the page limit, so the rest could hold licences this read never saw.`,
      expected,
      missing: ['disabledUsers.allPages'],
    });
  }
  if (licensed.length <= tolerance) {
    return okResult('licensed-disabled', {
      finding: licensed.length
        ? `${plural(licensed.length, 'disabled account holds', 'disabled accounts hold')} a licence, within the tolerance of ${tolerance}.`
        : disabledUsers.length
          ? `None of the ${plural(disabledUsers.length, 'disabled account', 'disabled accounts')} holds a licence.`
          : 'The tenant has no disabled accounts, so no licence is stranded on one.',
      expected,
      found: `${licensed.length} of ${plural(disabledUsers.length, 'disabled account', 'disabled accounts')} licensed`,
      evidence,
    });
  }
  const top = evidence.bySku.slice(0, 4).map((x) => `${x.count} x ${x.sku}`).join(', ');
  return driftResult('licensed-disabled', {
    finding: `${plural(licensed.length, 'disabled account is', 'disabled accounts are')} still consuming paid licences${top ? ` (${top})` : ''}.${ctx.cut.disabledUsers ? CUT_SHORT_NOTE : ''}`,
    expected,
    found: `${ctx.cut.disabledUsers ? 'at least ' : ''}${licensed.length} of ${plural(disabledUsers.length, 'disabled account', 'disabled accounts')} licensed`,
    evidence,
  });
}

const RUNNERS = {
  'security-defaults': checkSecurityDefaults,
  'ca-policies': checkCaPolicies,
  'legacy-auth': checkLegacyAuth,
  'mfa-registration': checkMfaRegistration,
  'admin-mfa': checkAdminMfa,
  'break-glass': checkBreakGlass,
  'global-admins': checkGlobalAdmins,
  'weak-auth-methods': checkWeakAuthMethods,
  'user-consent': checkUserConsent,
  'guest-invite': checkGuestInvite,
  'app-credentials': checkAppCredentials,
  'stale-accounts': checkStaleAccounts,
  'premium-unused': checkPremiumUnused,
  'licensed-disabled': checkLicensedDisabled,
};

// ---------------------------------------------------------------------------
// evaluate
// ---------------------------------------------------------------------------

// Measure one profile against the baseline.
//
// `facts` is a plain object of Graph reads, each independently optional:
//   profile, tenant           - identification, passed through, never inspected
//   organization              - /organization
//   subscribedSkus            - /subscribedSkus
//   userCount                 - /users/$count (a bare number)
//   conditionalAccessPolicies - /identity/conditionalAccess/policies
//   securityDefaults          - /policies/identitySecurityDefaultsEnforcementPolicy
//   directoryRoles            - /directoryRoles, each role carrying members read
//                               from /directoryRoles/{id}/members. A role with no
//                               members array is one whose members were not read.
//   disabledUsers             - /users?$filter=accountEnabled eq false
//                               &$select=id,displayName,userPrincipalName,assignedLicenses
//   enabledUsers              - /users?$filter=accountEnabled eq true
//                               &$select=id,displayName,userPrincipalName,createdDateTime,signInActivity
//                               (createdDateTime is optional; without it an account
//                               too new to have signed in cannot be told apart)
//   mfaRegistration           - /reports/authenticationMethods/userRegistrationDetails
//   authorizationPolicy       - /policies/authorizationPolicy
//   authenticationMethodsPolicy - /policies/authenticationMethodsPolicy
//   applications              - /applications
//                               &$select=id,appId,displayName,passwordCredentials,keyCredentials
//   now                       - epoch milliseconds, or an ISO 8601 string
//
// Each may be the raw Graph response, an unwrapped array, or absent. A
// collection whose read stopped at its page cap carries truncated: true beside
// its value (see cutShort). Absent (or null) means the read did not happen, and every check that needed it reports
// `unknown`. Nothing here throws on a partial or empty input: a profile that
// has never been signed into is a normal thing to evaluate, and its answer is
// a row of unknowns.
//
// `now` is a fact rather than a clock read, because two of the checks age
// something (a sign-in, a credential) and this module must stay pure. A caller
// that omits it gets `unknown` from those two and correct answers everywhere
// else, which is the right failure.
//
// Pure and synchronous: no network, no filesystem, no clock. If a caller wants
// a timestamp on the result it stamps one itself, which is also what keeps this
// runnable against facts cached hours ago.
function evaluate(facts, baseline) {
  const f = isPlainObject(facts) ? facts : {};
  // Always merged, never trusted as given: mergeBaseline is idempotent on an
  // already-merged baseline, and this way a caller passing a half-built object
  // gets the defaults for the rest instead of a crash mid-check.
  const b = mergeBaseline(baseline);

  const rawPolicies = list(f.conditionalAccessPolicies);
  const org = list(f.organization);
  let policies = rawPolicies === null ? null : rawPolicies.map(normalizePolicy);
  // A policy list read without `state` cannot be classified at all. Treating it
  // as a list of policies that all happen to be off would turn a projection
  // mistake into a confident, wrong verdict, so it counts as not read - in
  // EVERY check, not just the one that noticed.
  const policyStateMissing = !!(policies && policies.length && policies.every((p) => !p.state));
  if (policyStateMissing) policies = null;

  const rawRegistrations = normalizeRegistrations(f.mfaRegistration);
  // The same trap one report along: a registration report read without the
  // registration flags is not a tenant where nobody registered anything. It
  // counts as not read, in both checks that use it.
  const registrationFieldsMissing = !!(
    rawRegistrations && rawRegistrations.length &&
    rawRegistrations.every((r) => r.mfaCapable === null && r.mfaRegistered === null)
  );

  const ctx = {
    baseline: b,
    now: nowMs(f.now),
    sdEnabled: securityDefaultsEnabled(f.securityDefaults),
    policies,
    policyStateMissing,
    policyCount: rawPolicies ? rawPolicies.length : 0,
    skus: normalizeSkus(f.subscribedSkus),
    roles: list(f.directoryRoles),
    disabledUsers: list(f.disabledUsers),
    enabledUsers: list(f.enabledUsers),
    registrations: registrationFieldsMissing ? null : rawRegistrations,
    registrationFieldsMissing,
    registrationCount: rawRegistrations ? rawRegistrations.length : 0,
    authPolicy: normalizeAuthPolicy(f.authorizationPolicy),
    methodsPolicy: normalizeMethodsPolicy(f.authenticationMethodsPolicy),
    applications: normalizeApplications(f.applications),
    // Which collections were read only in part. See cutShort.
    cut: {
      disabledUsers: cutShort(f.disabledUsers),
      enabledUsers: cutShort(f.enabledUsers),
      registrations: cutShort(f.mfaRegistration),
      applications: cutShort(f.applications),
    },
  };

  const checks = [];
  for (const def of CHECKS) {
    if (b.checks[def.id] === false) continue;
    checks.push(RUNNERS[def.id](ctx));
  }

  const counts = { ok: 0, drift: 0, unknown: 0 };
  for (const c of checks) counts[c.status] += 1;

  return {
    profile: str(f.profile),
    tenant: str(f.tenant),
    // Read from /organization when the caller passed it, so the fleet view can
    // label a row without a second lookup. Never used by a check.
    org: str(f.org) || (org && org.length ? str(org[0] && org[0].displayName) : ''),
    users: typeof f.userCount === 'number' ? f.userCount : null,
    baseline: { version: b.version, name: b.name },
    status: counts.drift ? 'drift' : counts.unknown ? 'unknown' : 'ok',
    counts,
    checks,
  };
}

// ---------------------------------------------------------------------------
// summarize
// ---------------------------------------------------------------------------

// Roll several profiles' evaluations into the fleet view: which check is
// failing across the fleet, and which tenant is furthest from the standard.
//
// Ranking is drift first, then unknown, then ok, in both directions. Unknown
// outranks ok deliberately: a tenant nobody can read is a problem to fix, not
// a tenant that passed.
function summarize(results) {
  const evals = (Array.isArray(results) ? results : results ? [results] : []).filter(
    (r) => isPlainObject(r) && Array.isArray(r.checks)
  );

  const counts = { ok: 0, drift: 0, unknown: 0 };
  const byCheck = new Map();
  for (const def of CHECKS) {
    byCheck.set(def.id, {
      id: def.id,
      title: def.title,
      category: def.category,
      severity: def.severity,
      ok: 0,
      drift: 0,
      unknown: 0,
      driftProfiles: [],
      unknownProfiles: [],
    });
  }

  const byProfile = [];
  for (const r of evals) {
    const label = str(r.profile) || str(r.org) || str(r.tenant) || '(unnamed profile)';
    const local = { ok: 0, drift: 0, unknown: 0 };
    for (const c of r.checks) {
      if (!isPlainObject(c) || !byCheck.has(c.id)) continue;
      const status = c.status === 'drift' || c.status === 'unknown' ? c.status : 'ok';
      const row = byCheck.get(c.id);
      row[status] += 1;
      counts[status] += 1;
      local[status] += 1;
      if (status === 'drift') row.driftProfiles.push(label);
      if (status === 'unknown') row.unknownProfiles.push(label);
    }
    byProfile.push({
      profile: label,
      tenant: str(r.tenant),
      org: str(r.org),
      status: local.drift ? 'drift' : local.unknown ? 'unknown' : 'ok',
      ...local,
    });
  }

  const rank = (s) => (s === 'drift' ? 0 : s === 'unknown' ? 1 : 2);
  byProfile.sort(
    (a, b) => rank(a.status) - rank(b.status) || b.drift - a.drift || b.unknown - a.unknown || a.profile.localeCompare(b.profile)
  );
  const checkRows = [...byCheck.values()]
    .filter((c) => c.ok + c.drift + c.unknown > 0)
    .sort((a, b) => b.drift - a.drift || b.unknown - a.unknown || CHECK_IDS.indexOf(a.id) - CHECK_IDS.indexOf(b.id));

  return {
    profiles: evals.length,
    counts,
    // The one-line answer: is the fleet at the standard, unreadable, or clean.
    status: counts.drift ? 'drift' : counts.unknown ? 'unknown' : 'ok',
    // Tenants at the standard on every check that could be read.
    clean: byProfile.filter((p) => p.status === 'ok').map((p) => p.profile),
    // A check every profile drifts on is a fleet problem, not a tenant one.
    fleetWide: checkRows.filter((c) => evals.length > 0 && c.drift === evals.length).map((c) => c.id),
    byCheck: checkRows,
    byProfile,
  };
}

module.exports = {
  BASELINE_FILE,
  DEFAULT_BASELINE,
  CHECKS,
  CHECK_IDS,
  GLOBAL_ADMIN_TEMPLATE_ID,
  mergeBaseline,
  loadBaseline,
  evaluate,
  summarize,
  // Exported for src/pricing.js, which turns the same subscription and disabled
  // account reads into money and must see them in exactly this shape.
  normalizeSkus,
  list,
};
