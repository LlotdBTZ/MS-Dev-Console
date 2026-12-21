// The Section 9.6 guardrails: the changes the approval gate refuses outright
// while a client is past due, under a suspension notice, or suspended.
//
// Section 6.5 of the time and billing design names two kinds of change that
// are refused for such a client in EVERY mode - approve, Auto-run and the
// low-risk list alike - and whoever asks, the operator included:
//
//   - removing, altering or disabling retention, audit or legal hold
//     configuration: retention labels, policies and rules; eDiscovery and
//     litigation holds; unified audit log settings; mailbox audit
//   - removing, disabling or restricting an administrator or the break-glass
//     account: accountEnabled false, role removal, sign-in blocks and session
//     revocation, password and authentication method changes, and Conditional
//     Access policies that could block or exclude them
//
// The operator is not prevented from making any of these. They are prevented
// from making them THROUGH Flightdeck, and told to make them by hand in the
// portal after reviewing the agreement, so the decision is a person's, taken
// with the clause in front of them.
//
// Two rulings shape the account rules. The gate cannot cheaply tell an
// administrator from anyone else, so disabling, blocking, signing out,
// deleting and resetting apply to EVERY user while the client is guarded, and
// role removal is refused for every role, not only the admin ones. Adding
// protection is never refused: creating a retention policy, a hold or an audit
// setting, or turning audit on, always goes through, and so does every read.
//
// Like psIsReadOnly in ps-read-only.js this is FAIL CLOSED within its scope. A
// value it cannot read - a variable it never saw assigned, a splat it cannot
// resolve, a body that is not JSON - counts as the dangerous value. Wrong in
// that direction costs one trip to the portal for a client already in arrears;
// wrong in the other is exactly the change 9.6 says must not be made for them.
//
// Pure and a leaf: no Graph, no Electron, no filesystem, nothing required. It
// reads what the gate already holds - the tool name and its input - and
// answers with { category, reason } or null.
'use strict';

const GUARDED_STATES = ['past_due', 'notice_sent', 'suspended'];

// Stands in for any value this cannot read. A Symbol so it can never collide
// with anything a real JSON body or a PowerShell literal could contain.
const UNKNOWN = Symbol('unreadable');

const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

// Hosts a REST call can be recognised by when it is made from a script.
const GRAPH_HOST = /^https?:\/\/(graph\.microsoft\.(com|us|de)|dod-graph\.microsoft\.us|microsoftgraph\.chinacloudapi\.cn)(?=[/:?#]|$)/i;
const ARM_HOST = /^https?:\/\/management\.(azure\.com|usgovcloudapi\.net|chinacloudapi\.cn|microsoftazure\.de)(?=[/:?#]|$)/i;

// How deep a script may hand text to another interpreter (iex, pwsh -Command,
// bash -c, an encoded command) before this stops following it.
const MAX_DEPTH = 3;

const CATEGORY_LABELS = {
  retention: 'retention configuration',
  audit: 'audit configuration',
  legal_hold: 'legal hold configuration',
  admin_access: 'administrator access',
};
const STATE_LABELS = {
  past_due: 'past due',
  notice_sent: 'under a suspension notice',
  suspended: 'suspended',
};

function hit(category, reason) {
  return { category, reason };
}

function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function lower(v) {
  return typeof v === 'string' ? v.trim().toLowerCase() : '';
}

// Property lookup, case-insensitive. Graph matches property names without
// regard to case and PowerShell hashtables are case-insensitive, so an exact
// lookup would let "AccountEnabled" through where "accountEnabled" is caught.
function get(obj, key) {
  if (obj === UNKNOWN) return UNKNOWN;
  if (!isObj(obj)) return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, key)) return obj[key];
  const want = key.toLowerCase();
  for (const k of Object.keys(obj)) if (k.toLowerCase() === want) return obj[k];
  return undefined;
}

function setKey(obj, key, value) {
  const want = String(key).toLowerCase();
  for (const k of Object.keys(obj)) {
    if (k.toLowerCase() === want) { obj[k] = value; return; }
  }
  obj[key] = value;
}

// true, false, or undefined when the value is not a boolean anyone can prove.
function boolOf(v) {
  if (v === true || v === false) return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') {
    const t = v.trim().toLowerCase().replace(/^\$/, '');
    if (t === 'true' || t === '1') return true;
    if (t === 'false' || t === '0') return false;
  }
  return undefined;
}
// Present, and not provably the safe value. Absent is never a hit.
const mayBeFalse = (v) => v !== undefined && boolOf(v) !== true;
const mayBeTrue = (v) => v !== undefined && boolOf(v) !== false;

// Does a list-shaped value hold a match? true, false, or 'unknown' when some
// element (or the whole list) cannot be read. A scalar counts as a list of
// one, because PowerShell writes IncludeUsers = "All" as often as @("All").
function listCheck(v, pred) {
  if (v === undefined || v === null) return false;
  if (v === UNKNOWN) return 'unknown';
  let unknown = false;
  for (const x of Array.isArray(v) ? v : [v]) {
    if (x === UNKNOWN) unknown = true;
    else if (pred(x)) return true;
  }
  return unknown ? 'unknown' : false;
}

// A request body as the service will see it. A string is JSON or it is
// unreadable; it is never guessed at.
function readBody(body) {
  if (body === undefined || body === null) return null;
  if (typeof body === 'string') {
    const t = body.trim();
    if (!t) return null;
    try { return JSON.parse(t); } catch { return UNKNOWN; }
  }
  return body;
}

// ---- Microsoft Graph -------------------------------------------------------

// The path as lowercase segments with the host, the query, the version and
// every spelling trick removed: percent-encoding, OData key syntax
// (users('x') is users/x), dot segments, namespaced action names
// (microsoft.graph.revokeSignInSessions), and a base-URL variable a script
// never resolved ("$graph/users/..."). Each of those is one resource written
// two ways, and a rule keyed on one spelling must not miss the other.
function graphSegments(url) {
  if (typeof url !== 'string') return [];
  let s = url.trim().replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '');
  for (let k = 0; k < 3; k++) {
    let d;
    try { d = decodeURIComponent(s); } catch { break; }
    if (d === s) break;
    s = d;
  }
  s = s.split(/[?#]/)[0];
  // A PowerShell subexpression inside a double-quoted URI is one value.
  s = s.replace(/\$\((?:[^()]|\([^()]*\))*\)/g, '{x}');
  s = s.replace(/([A-Za-z_][\w.]*)\(([^()]*)\)/g, (m, name, key) => name + '/' + key.replace(/['"]/g, ''));
  const out = [];
  for (const raw of s.replace(/\\/g, '/').split('/')) {
    const seg = raw.trim().toLowerCase();
    if (!seg || seg === '.') continue;
    if (seg === '..') { out.pop(); continue; }
    out.push(seg.startsWith('microsoft.graph.') ? seg.slice(seg.lastIndexOf('.') + 1) : seg);
  }
  while (out.length > 1 && (/^\$[a-z_]\w*$/.test(out[0]) || out[0] === '{x}')) out.shift();
  if (out.length && /^(v1\.0|beta)$/.test(out[0])) out.shift();
  return out;
}

function userBodyRisk(b, lead) {
  if (b === UNKNOWN) {
    return hit('admin_access', `${lead}changes a user account with a body that cannot be read, so it may disable the account or reset its password`);
  }
  if (!isObj(b)) return null;
  if (mayBeFalse(get(b, 'accountEnabled'))) return hit('admin_access', `${lead}disables a user account by setting accountEnabled to false`);
  if (get(b, 'passwordProfile') !== undefined) return hit('admin_access', `${lead}resets a user's password through passwordProfile`);
  return null;
}

// A PIM request, in any of its three dialects: Graph roleManagement and
// privilegedAccess use `action`, the legacy PIM API used `type`, and ARM
// uses properties.requestType. Removal and deactivation take a role away;
// an update can shorten one to an expiry. Assign, activate, extend and renew
// all add. A request whose action cannot be read is a request that may remove.
function pimRemoval(b, lead) {
  if (!isObj(b)) {
    return hit('admin_access', `${lead}submits a privileged role request that cannot be read, so it may remove or shorten a role assignment`);
  }
  let action = get(b, 'action');
  if (action === undefined) action = get(b, 'type');
  if (action === undefined) action = get(b, 'requestType');
  if (action === undefined) action = get(get(b, 'properties'), 'requestType');
  if (typeof action !== 'string') {
    return hit('admin_access', `${lead}submits a privileged role request with no readable action, so it may remove or shorten a role assignment`);
  }
  if (/remove|deactivate|update/i.test(action)) {
    return hit('admin_access', `${lead}submits a privileged role request with action ${action}, which removes or shortens a role assignment`);
  }
  return null;
}

function authMethodConfigRisk(b, lead) {
  if (!isObj(b)) return hit('admin_access', `${lead}changes a tenant authentication method with a body that cannot be read`);
  const state = get(b, 'state');
  if (state !== undefined && (state === UNKNOWN || lower(state) === 'disabled')) {
    return hit('admin_access', `${lead}turns off an authentication method for the whole tenant`);
  }
  if (get(b, 'excludeTargets') !== undefined) return hit('admin_access', `${lead}changes who is excluded from an authentication method`);
  return null;
}

// A Conditional Access policy is the one change most able to lock a tenant
// out in a single step, so the ruling is deliberately broad: any create or
// update carrying a block grant, or aimed at directory roles or All users,
// is refused. An UPDATE is held to more than that, because the policy it
// changes is not in the request:
//
//   - replacing conditions.users can drop the existing exclusions - the
//     break-glass exclusion first among them - without naming them at all
//   - turning a policy on enables whatever the rest of it already says
//
// A NEW policy's exclusions only narrow it, so they are not a reason to refuse
// a create. What the new policy blocks and whom it targets are.
function caRisk(b, create, lead) {
  const what = `${lead}${create ? 'creates' : 'updates'} a Conditional Access policy`;
  if (b === null || b === undefined) return null;
  if (!isObj(b)) return hit('admin_access', `${what} whose definition cannot be read`);
  const grant = get(b, 'grantControls');
  const block = grant === UNKNOWN ? 'unknown' : listCheck(get(grant, 'builtInControls'), (x) => lower(x) === 'block');
  if (block === true) return hit('admin_access', `${what} with a block grant control`);
  if (block === 'unknown') return hit('admin_access', `${what} whose grant controls cannot be read`);
  const conditions = get(b, 'conditions');
  const users = get(conditions, 'users');
  if (conditions === UNKNOWN || users === UNKNOWN) return hit('admin_access', `${what} whose user conditions cannot be read`);
  if (users !== undefined && users !== null) {
    if (listCheck(get(users, 'includeRoles'), () => true)) return hit('admin_access', `${what} that targets directory roles`);
    const all = listCheck(get(users, 'includeUsers'), (x) => lower(x) === 'all');
    if (all === true) return hit('admin_access', `${what} that targets All users`);
    if (all === 'unknown') return hit('admin_access', `${what} whose included users cannot be read`);
    if (!create) return hit('admin_access', `${what} and rewrites who it applies to, which can change its exclusions`);
  }
  if (!create) {
    const state = get(b, 'state');
    if (state !== undefined && (state === UNKNOWN || lower(state) === 'enabled')) {
      return hit('admin_access', `${what} to turn it on, and the rest of that policy is not in this request`);
    }
  }
  return null;
}

function graphRetention(m, s, b) {
  const last = s[s.length - 1];
  // Retention labels and their file plan descriptors. POST to the collection
  // creates a new one, which adds protection; anything else changes one.
  if (s[0] === 'security' && s[1] === 'labels' && s.length >= 3) {
    if (m === 'POST' && s.length === 3) return null;
    return hit('retention', 'changes or deletes a retention label or a file plan descriptor');
  }
  if (s[0] === 'security' && (s[1] === 'triggers' || s[1] === 'triggertypes') && s.length >= 3) {
    if (m === 'POST' && s.length === 3) return null;
    return hit('retention', 'changes or deletes a retention event or event type');
  }
  // The label on a single item. Applying one is how labels are used and adds
  // protection; taking it off or unlocking the record does the opposite.
  if (last === 'retentionlabel') {
    if (m === 'DELETE') return hit('retention', 'removes the retention label from an item');
    if (b === UNKNOWN) return hit('retention', 'changes an item\'s retention label with a body that cannot be read');
    if (mayBeFalse(get(get(b, 'retentionSettings'), 'isRecordLocked'))) return hit('retention', 'unlocks a record held by a retention label');
  }
  return null;
}

function graphLegalHold(m, s, b) {
  const isCase = (s[0] === 'security' && s[1] === 'cases' && s[2] === 'ediscoverycases')
    || (s[0] === 'compliance' && s[1] === 'ediscovery' && s[2] === 'cases');
  if (!isCase || s.length < 4) return null;
  const rest = s.slice(4);
  const last = s[s.length - 1];
  if (!rest.length) return m === 'DELETE' ? hit('legal_hold', 'deletes an eDiscovery case, which releases every hold in it') : null;
  if (m === 'POST' && last === 'close') return hit('legal_hold', 'closes an eDiscovery case, which releases its holds');
  if (m === 'POST' && (last === 'removehold' || last === 'release')) return hit('legal_hold', 'takes custodians or data sources off hold');
  const area = rest[0];
  if (area === 'legalholds' && m !== 'POST') return hit('legal_hold', 'removes or changes an eDiscovery hold or what it covers');
  if (area === 'custodians' || area === 'noncustodialdatasources') {
    if (m === 'DELETE') return hit('legal_hold', 'removes a custodian or data source from an eDiscovery case');
    if ((m === 'PATCH' || m === 'PUT') && (b === UNKNOWN || mayBeFalse(get(b, 'applyHoldToSources')))) {
      return hit('legal_hold', 'stops holding a custodian\'s sources');
    }
  }
  return null;
}

function graphAdmin(m, s, b) {
  const last = s[s.length - 1];
  const userAt = s[0] === 'me' ? 1 : (s[0] === 'users' && s.length >= 2 ? 2 : 0);
  if (userAt) {
    const rest = s.slice(userAt);
    if (!rest.length) {
      if (m === 'DELETE') return hit('admin_access', 'deletes a user account, which may be an administrator or the break-glass account');
      if (m === 'PATCH' || m === 'PUT') return userBodyRisk(b, '');
      return null;
    }
    if (m === 'POST' && (last === 'revokesigninsessions' || last === 'invalidateallrefreshtokens')) {
      return hit('admin_access', 'revokes a user\'s sign-in sessions');
    }
    if (m === 'POST' && last === 'changepassword') return hit('admin_access', 'changes a user\'s password');
    if (rest[0] === 'authentication') {
      if (m === 'DELETE') return hit('admin_access', 'removes an authentication method from a user');
      if (m === 'PATCH' || m === 'PUT') return hit('admin_access', 'changes a user\'s authentication methods or requirements');
      if (m === 'POST' && last === 'resetpassword') return hit('admin_access', 'resets a user\'s password');
      if (m === 'POST' && last.startsWith('disable')) return hit('admin_access', 'turns off one of a user\'s authentication methods');
    }
    return null;
  }
  if (s[0] === 'directoryroles' && m === 'DELETE' && (s.includes('members') || s.includes('scopedmembers'))) {
    return hit('admin_access', 'removes a member from a directory role');
  }
  // Every provider under roleManagement - directory, entitlement management,
  // Intune - because the ruling is any role, not the directory's alone.
  if (s[0] === 'rolemanagement') {
    if (m === 'DELETE') return hit('admin_access', 'removes a role assignment, eligibility or definition');
    if ((m === 'PATCH' || m === 'PUT') && s.some((x) => x === 'roledefinitions' || x === 'roleassignments')) {
      return hit('admin_access', 'changes a role definition or assignment');
    }
    if (m === 'POST' && s.length === 3 && s[2].endsWith('schedulerequests')) return pimRemoval(b, '');
    return null;
  }
  if (s[0] === 'identitygovernance' && s[1] === 'privilegedaccess') {
    if (m === 'DELETE') return hit('admin_access', 'removes a privileged group assignment');
    if (m === 'POST' && last.endsWith('schedulerequests')) return pimRemoval(b, '');
    return null;
  }
  if (s[0] === 'privilegedaccess') {
    if (m === 'DELETE') return hit('admin_access', 'removes a privileged role assignment');
    if (m === 'POST' && last.endsWith('requests')) return pimRemoval(b, '');
    if ((m === 'PATCH' || m === 'PUT') && s.includes('rolesettings')) return hit('admin_access', 'changes how administrators activate a privileged role');
    return null;
  }
  if (s[0] === 'policies' && s[1] === 'rolemanagementpolicies' && m !== 'POST') {
    return hit('admin_access', 'changes a PIM policy that controls how administrators activate their roles');
  }
  const unit = (s[0] === 'directory' && s[1] === 'administrativeunits') || s[0] === 'administrativeunits';
  if (unit && m === 'DELETE' && s.includes('scopedrolemembers')) {
    return hit('admin_access', 'removes a scoped administrator from an administrative unit');
  }
  if (s[0] === 'directory' && s[1] === 'deleteditems' && s.length >= 3 && m === 'DELETE') {
    return hit('admin_access', 'permanently deletes a deleted directory object, which may be an administrator account');
  }
  if (s[0] === 'identityprotection' && s[1] === 'riskyusers' && last === 'confirmcompromised' && m === 'POST') {
    return hit('admin_access', 'confirms users compromised, which can block their sign-in');
  }
  if (s[0] === 'policies' && s[1] === 'authenticationmethodspolicy' && s[2] === 'authenticationmethodconfigurations' && s.length >= 4) {
    if (m === 'DELETE') return hit('admin_access', 'removes an authentication method from the tenant');
    if (m === 'PATCH' || m === 'PUT') return authMethodConfigRisk(b, '');
  }
  return null;
}

function graphConditionalAccess(m, s, b) {
  const ca = s[0] === 'identity' && s[1] === 'conditionalaccess';
  const at = ca && s[2] === 'policies' ? 3 : (s[0] === 'policies' && s[1] === 'conditionalaccesspolicies' ? 2 : 0);
  if (at) {
    if (m === 'POST' && s.length === at) return caRisk(b, true, '');
    if ((m === 'PATCH' || m === 'PUT') && s.length === at + 1) return caRisk(b, false, '');
    // Deleting a policy takes a restriction away; it cannot block anyone.
    return null;
  }
  // What CA policies point at. Editing either one changes who a policy that
  // is already enabled blocks or lets through, without touching the policy.
  if (ca && s[2] === 'namedlocations' && s.length >= 4 && m !== 'POST') {
    return hit('admin_access', 'changes a named location that Conditional Access policies use to block or exclude sign-ins');
  }
  const strengthAt = ca && /^authenticationstrengths?$/.test(s[2]) && s[3] === 'policies' ? 4
    : (s[0] === 'policies' && s[1] === 'authenticationstrengthpolicies' ? 2 : 0);
  if (strengthAt && s.length > strengthAt && (m !== 'POST' || s[s.length - 1] === 'updateallowedcombinations')) {
    return hit('admin_access', 'changes an authentication strength that Conditional Access policies require');
  }
  return null;
}

// A $batch is up to twenty requests in one, so each is judged on its own.
function graphBatch(b) {
  const reqs = get(b, 'requests');
  if (!Array.isArray(reqs)) return null;
  for (const r of reqs) {
    const h = classifyGraph(get(r, 'method'), get(r, 'url'), get(r, 'body'));
    if (h) return hit(h.category, 'a request in the batch ' + h.reason);
  }
  return null;
}

function classifyGraph(method, url, body) {
  const m = typeof method === 'string' ? method.trim().toUpperCase() : '';
  if (!WRITE_METHODS.has(m)) return null;
  const s = graphSegments(url);
  if (!s.length) return null;
  const b = readBody(body);
  if (s.length === 1 && s[0] === '$batch') return graphBatch(b);
  return graphRetention(m, s, b) || graphLegalHold(m, s, b) || graphAdmin(m, s, b) || graphConditionalAccess(m, s, b);
}

// ---- Azure Resource Manager ------------------------------------------------

function armPath(url) {
  if (typeof url !== 'string') return '/';
  let s = url.trim().replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '');
  for (let k = 0; k < 3; k++) {
    let d;
    try { d = decodeURIComponent(s); } catch { break; }
    if (d === s) break;
    s = d;
  }
  s = s.split(/[?#]/)[0];
  return '/' + s.replace(/\\/g, '/').split('/').filter((x) => x && x !== '.').join('/').toLowerCase();
}

// Azure carries the same two kinds of thing: role assignments, whose removal
// takes an administrator's access away, and the storage legal holds,
// immutability policies and diagnostic settings that keep records and audit
// logs. Entra's own audit and sign-in log export is an ARM resource
// (microsoft.aadiam), which is why directory audit settings live here and
// not under Graph.
function classifyAzure(method, url, body) {
  const m = typeof method === 'string' ? method.trim().toUpperCase() : '';
  if (!WRITE_METHODS.has(m)) return null;
  const p = armPath(url);
  if (p === '/') return null;
  const b = readBody(body);
  if (m === 'DELETE' && /\/providers\/microsoft\.authorization\/roleassignments\/[^/]+$/.test(p)) {
    return hit('admin_access', 'removes an Azure role assignment');
  }
  if (m === 'PUT' && /\/providers\/microsoft\.authorization\/role(assignment|eligibility)schedulerequests\/[^/]+$/.test(p)) {
    return pimRemoval(b, '');
  }
  if ((m === 'DELETE' || m === 'PATCH') && /\/providers\/microsoft\.authorization\/roledefinitions\/[^/]+$/.test(p)) {
    return hit('admin_access', 'deletes or changes an Azure role definition');
  }
  if (m === 'POST' && /\/containers\/[^/]+\/clearlegalhold$/.test(p)) return hit('legal_hold', 'clears a legal hold on a storage container');
  if (m === 'DELETE' && /\/immutabilitypolicies\/[^/]+$/.test(p)) return hit('retention', 'deletes an immutability policy on a storage container');
  if (/\/providers\/microsoft\.aadiam\/diagnosticsettings\/[^/]+$/.test(p)
      || /^\/subscriptions\/[^/]+\/providers\/microsoft\.insights\/diagnosticsettings\/[^/]+$/.test(p)) {
    if (m === 'DELETE') return hit('audit', 'deletes the diagnostic setting that exports directory or activity audit logs');
    if (m === 'PUT' || m === 'PATCH') {
      const logs = get(get(b, 'properties'), 'logs');
      if (b === UNKNOWN || logs === UNKNOWN
          || (Array.isArray(logs) && logs.some((l) => l === UNKNOWN || mayBeFalse(get(l, 'enabled'))))) {
        return hit('audit', 'turns off audit log categories in a diagnostic setting');
      }
    }
  }
  return null;
}

// ---- PowerShell (and the shell commands that reach the same services) -----
//
// This is NOT psIsReadOnly's question. That one asks "can this be proved to
// change nothing?"; this one asks "does this invoke one of a short list of
// cmdlets, with parameters that take protection away?". So it reads the
// script for what it invokes and with what: a small lexer that keeps strings
// as values (they carry the parameters), drops comments (they run nothing),
// and tracks the plain assignments and hashtables a script builds its
// splats and request bodies from.

const SQ = new Set(["'", '\u2018', '\u2019', '\u201a', '\u201b']);
const DQ = new Set(['"', '\u201c', '\u201d', '\u201e']);
const WORD_STOP = new Set([' ', '\t', '\r', '\n', '\f', '\v', '\u00a0', ';', '|', '&', '(', ')', '{', '}', '[', ']', ',']);
const PS_ESCAPES = { n: '\n', t: '\t', r: '\r', 0: '', a: '', b: '', f: '', v: '', e: '' };
const GLUE = new Set(['word', 'str', 'var']);

function stripScope(name) {
  return name.replace(/^(script|global|local|private|using):/i, '').toLowerCase();
}

// mode 'ps' is PowerShell (backtick escapes, here-strings, <# #>, and the
// typographic quotes and dashes PowerShell accepts as the real thing); mode
// 'sh' is a POSIX shell, for Bash and for `bash -c` inside a script.
function lex(text, mode) {
  const ps = mode !== 'sh';
  let src = String(text == null ? '' : text);
  // A bare CR ends a line for PowerShell. Both replacements keep every position.
  if (ps) src = src.replace(/[\u2013\u2014\u2015]/g, '-').replace(/\r(?!\n)/g, '\n');
  const n = src.length;
  const toks = [];
  const ctx = [];
  const isSq = (c) => c === "'" || (ps && SQ.has(c));
  const isDq = (c) => c === '"' || (ps && DQ.has(c));
  const push = (tok, start, end) => { tok.start = start; tok.end = end; toks.push(tok); };
  let i = 0;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    const start = i;
    // A line continuation joins two lines into one command.
    if (c === (ps ? '`' : '\\') && (d === '\n' || (d === '\r' && src[i + 2] === '\n'))) { i += d === '\r' ? 3 : 2; continue; }
    if (c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v' || c === '\u00a0') { i++; continue; }
    if (c === '\n') { push({ t: 'sep', v: '\n' }, start, i + 1); i++; continue; }
    if (ps && c === '<' && d === '#') { const e = src.indexOf('#>', i + 2); i = e < 0 ? n : e + 2; continue; }
    if (c === '#') { const e = src.indexOf('\n', i); i = e < 0 ? n : e; continue; }
    if (ps && c === '@' && (isSq(d) || isDq(d))) {
      const open = /^[ \t]*\r?\n/.exec(src.slice(i + 2));
      if (open) {
        const bodyAt = i + 2 + open[0].length;
        const rest = src.slice(bodyAt);
        // Only a terminator at the very start of a line ends a here-string.
        const term = (isSq(d) ? /(^|\n)'@/ : /(^|\n)"@/).exec(rest);
        i = term ? bodyAt + term.index + term[0].length : n;
        push({ t: 'str', v: (term ? rest.slice(0, term.index) : rest).replace(/\r/g, ''), dq: isDq(d) }, start, i);
        continue;
      }
    }
    if (isSq(c)) {
      let j = i + 1;
      let v = '';
      while (j < n) {
        const ch = src[j];
        if (isSq(ch)) {
          if (ps && isSq(src[j + 1])) { v += "'"; j += 2; continue; }
          break;
        }
        v += ch; j++;
      }
      i = Math.min(j + 1, n);
      push({ t: 'str', v, dq: false }, start, i);
      continue;
    }
    if (isDq(c)) {
      let j = i + 1;
      let v = '';
      while (j < n) {
        const ch = src[j];
        if (ps && ch === '`' && j + 1 < n) {
          const e = src[j + 1];
          v += Object.prototype.hasOwnProperty.call(PS_ESCAPES, e) ? PS_ESCAPES[e] : e;
          j += 2; continue;
        }
        if (!ps && ch === '\\' && j + 1 < n) {
          const e = src[j + 1];
          v += e === '\n' ? '' : ('"\\$`'.includes(e) ? e : '\\' + e);
          j += 2; continue;
        }
        if (isDq(ch)) {
          if (ps && isDq(src[j + 1])) { v += '"'; j += 2; continue; }
          break;
        }
        v += ch; j++;
      }
      i = Math.min(j + 1, n);
      push({ t: 'str', v, dq: true }, start, i);
      continue;
    }
    if (c === '$') {
      if (d === '(') { ctx.push('$('); push({ t: 'open', v: '$(' }, start, i + 2); i += 2; continue; }
      if (d === '{') {
        const e = src.indexOf('}', i + 2);
        const name = src.slice(i + 2, e < 0 ? n : e);
        i = e < 0 ? n : e + 1;
        push({ t: 'var', v: stripScope(name), member: '' }, start, i);
        continue;
      }
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_:?]/.test(src[j])) j++;
      if (j === i + 1) { push({ t: 'word', v: '$' }, start, j); i = j; continue; }
      const name = src.slice(i + 1, j);
      let k = j;
      let member = '';
      while (src[k] === '.' && /[A-Za-z_]/.test(src[k + 1] || '')) {
        let e = k + 1;
        while (e < n && /[A-Za-z0-9_]/.test(src[e])) e++;
        member += src.slice(k, e);
        k = e;
      }
      i = k;
      push({ t: 'var', v: stripScope(name), member }, start, i);
      continue;
    }
    if (c === '@') {
      if (d === '(' || d === '{') { ctx.push('@' + d); push({ t: 'open', v: '@' + d }, start, i + 2); i += 2; continue; }
      if (/[A-Za-z_]/.test(d || '')) {
        let j = i + 1;
        while (j < n && /[A-Za-z0-9_]/.test(src[j])) j++;
        push({ t: 'splat', v: src.slice(i + 1, j).toLowerCase() }, start, j);
        i = j;
        continue;
      }
    }
    if (c === '(' || c === '{' || c === '[') { ctx.push(c); push({ t: 'open', v: c }, start, i + 1); i++; continue; }
    if (c === ')' || c === '}' || c === ']') { ctx.pop(); push({ t: 'close', v: c }, start, i + 1); i++; continue; }
    if (c === ';') { push({ t: 'sep', v: ';' }, start, i + 1); i++; continue; }
    if (c === '|') { const w = d === '|' ? 2 : 1; push({ t: 'sep', v: w === 2 ? '||' : '|' }, start, i + w); i += w; continue; }
    if (c === '&') {
      if (d === '&') { push({ t: 'sep', v: '&&' }, start, i + 2); i += 2; continue; }
      push({ t: 'op', v: '&' }, start, i + 1); i++; continue;
    }
    if (c === ',' || c === '!' || c === '<' || c === '>') { push({ t: 'op', v: c }, start, i + 1); i++; continue; }
    if (c === '=') { const w = d === '=' ? 2 : 1; push({ t: 'op', v: w === 2 ? '==' : '=' }, start, i + w); i += w; continue; }
    if (c === '+') { const w = d === '=' ? 2 : 1; push({ t: 'op', v: w === 2 ? '+=' : '+' }, start, i + w); i += w; continue; }
    if (c === '-') {
      if (d === '-' && /[A-Za-z]/.test(src[i + 2] || '')) {
        // --long-option, and --name=value, which a shell hands over as one.
        let j = i + 2;
        while (j < n && /[A-Za-z0-9_-]/.test(src[j])) j++;
        const tok = { t: 'param', v: src.slice(i + 2, j).toLowerCase(), label: src.slice(i + 2, j) };
        if (src[j] === '=') { tok.colon = true; j++; }
        push(tok, start, j);
        i = j;
        continue;
      }
      if (/[A-Za-z_]/.test(d || '')) {
        let j = i + 1;
        while (j < n && /[A-Za-z0-9_]/.test(src[j])) j++;
        const tok = { t: 'param', v: src.slice(i + 1, j).toLowerCase(), label: src.slice(i + 1, j) };
        // -Name:value binds the value to the name, including a $false that
        // would otherwise read as a positional argument.
        if (ps && src[j] === ':' && src[j + 1] !== ':') { tok.colon = true; j++; }
        push(tok, start, j);
        i = j;
        continue;
      }
    }
    const inHash = ctx[ctx.length - 1] === '@{';
    let j = i;
    while (j < n) {
      const ch = src[j];
      if (WORD_STOP.has(ch) || isSq(ch) || isDq(ch) || (inHash && ch === '=')) break;
      j++;
    }
    if (j === i) j = i + 1;
    push({ t: 'word', v: src.slice(i, j) }, start, j);
    i = j;
  }
  return toks;
}

// Adjacent words, strings and variables with nothing between them are one
// argument: "$base/users/$id", --url "https://..."$ID, 'it'\''s'.
function glue(toks) {
  const out = [];
  for (const t of toks) {
    const prev = out[out.length - 1];
    if (prev && prev.end === t.start && GLUE.has(t.t) && (prev.t === 'cat' || GLUE.has(prev.t))) {
      if (prev.t !== 'cat') out[out.length - 1] = { t: 'cat', parts: [prev], start: prev.start, end: prev.end };
      const cat = out[out.length - 1];
      cat.parts.push(t);
      cat.end = t.end;
      continue;
    }
    out.push(t);
  }
  return out;
}

function tree(toks) {
  const root = { t: 'group', v: '', kids: [], start: 0, end: 0 };
  const stack = [root];
  for (const tok of toks) {
    const top = stack[stack.length - 1];
    if (tok.t === 'open') {
      const g = { t: 'group', v: tok.v, kids: [], start: tok.start, end: tok.end };
      top.kids.push(g);
      stack.push(g);
      continue;
    }
    if (tok.t === 'close') {
      if (stack.length > 1) { top.end = tok.end; stack.pop(); }
      continue;
    }
    top.kids.push(tok);
    if (top !== root) top.end = tok.end;
  }
  return root;
}

const isGroup = (e, open) => !!e && e.t === 'group' && e.v === open;
const isOp = (e, v) => !!e && e.t === 'op' && e.v === v;
const isNumberWord = (w) => /^-?\d+(\.\d+)?$/.test(w);

function statements(kids) {
  const out = [];
  let cur = [];
  for (const k of kids) {
    if (k.t === 'sep') {
      // An assignment or a list left open at the end of a line goes on.
      const last = cur[cur.length - 1];
      if (k.v === '\n' && last && last.t === 'op' && ['=', '+=', ',', '+'].includes(last.v)) continue;
      if (cur.length) out.push(cur);
      cur = [];
      continue;
    }
    cur.push(k);
  }
  if (cur.length) out.push(cur);
  return out;
}

// "$base/users/$id" with $base known becomes the real URL; an unknown
// variable is left as written, which still reads as one path segment.
function expandString(v, env) {
  return v.replace(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))(?![\w(])/g, (m, a, b) => {
    const val = env.get(stripScope(a || b));
    return typeof val === 'string' || typeof val === 'number' ? String(val) : m;
  });
}

function varValue(e, env) {
  const name = e.v;
  let v;
  if (name === 'true') v = true;
  else if (name === 'false') v = false;
  else if (name === 'null') v = null;
  else if (env.has(name)) v = env.get(name);
  else return UNKNOWN;
  for (const part of e.member.split('.').filter(Boolean)) {
    v = get(v, part);
    if (v === undefined) return UNKNOWN;
  }
  return v;
}

function single(e, env) {
  if (!e) return UNKNOWN;
  switch (e.t) {
    case 'word': return isNumberWord(e.v) ? Number(e.v) : e.v;
    case 'str': return e.dq ? expandString(e.v, env) : e.v;
    case 'var': return varValue(e, env);
    case 'cat': {
      let out = '';
      for (const part of e.parts) {
        const v = single(part, env);
        out += typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '{x}';
      }
      return out;
    }
    case 'group':
      if (e.v === '@{') return hashtable(e, env);
      if (e.v === '@(' || e.v === '(') return listOrValue(e, env);
      return UNKNOWN;
    default:
      return UNKNOWN;
  }
}

function valueOf(elems, env) {
  const xs = elems.filter(Boolean);
  let k = 0;
  // [bool]$false, [string[]]@('a') - the cast does not change what is read.
  while (k < xs.length - 1 && isGroup(xs[k], '[')) k++;
  const rest = xs.slice(k);
  if (!rest.length) return UNKNOWN;
  if (rest.length === 1) return single(rest[0], env);
  const alternates = (op) => rest.length % 2 === 1 && rest.every((e, i) => (i % 2 === 1 ? isOp(e, op) : !(e.t === 'op' || e.t === 'param')));
  if (alternates(',')) return rest.filter((e, i) => i % 2 === 0).map((e) => single(e, env));
  if (alternates('+')) {
    const parts = rest.filter((e, i) => i % 2 === 0).map((e) => single(e, env));
    if (!parts.some((x) => typeof x === 'string')) return UNKNOWN;
    return parts.map((x) => (typeof x === 'string' || typeof x === 'number' ? String(x) : '{x}')).join('');
  }
  // "/users/{0}" -f $id
  if (rest[0].t === 'str' && rest[1].t === 'param' && rest[1].v === 'f') return single(rest[0], env);
  return UNKNOWN;
}

function hashtable(g, env) {
  const obj = {};
  for (const st of statements(g.kids)) {
    if (st.length < 3 || !isOp(st[1], '=')) continue;
    const key = st[0].t === 'word' || st[0].t === 'str' ? st[0].v : null;
    if (key === null) continue;
    obj[key] = valueOf(st.slice(2), env);
  }
  return obj;
}

// A parenthesised expression or an @( ) array. Anything in it that invokes a
// command has an output nobody can know here - except the one everybody
// uses on a request body, ConvertTo-Json, whose output IS its input.
function listOrValue(g, env) {
  const sts = statements(g.kids);
  if (!sts.length) return g.v === '@(' ? [] : UNKNOWN;
  const values = [];
  for (let s = 0; s < sts.length; s++) {
    const st = sts[s];
    let k = 0;
    while (k < st.length - 1 && isGroup(st[k], '[')) k++;
    const head = st[k];
    if (head && head.t === 'word' && !isNumberWord(head.v)) {
      if (/^convertto-json$/i.test(head.v)) {
        if (s > 0) continue;
        const c = buildCommand(head.v, 'convertto-json', st.slice(k + 1), { env });
        const x = param(c, 'InputObject');
        values.push(x ? x.value : (c.positional.length ? c.positional[0] : UNKNOWN));
        continue;
      }
      return UNKNOWN;
    }
    const v = valueOf(st, env);
    if (Array.isArray(v) && st.some((e) => isOp(e, ','))) values.push(...v);
    else values.push(v);
  }
  if (g.v === '(' && values.length === 1) return values[0];
  return values;
}

function assign(target, index, op, elems, env) {
  let value = UNKNOWN;
  if (op === '=') {
    let k = 0;
    while (k < elems.length - 1 && isGroup(elems[k], '[')) k++;
    const first = elems[k];
    value = first && first.t === 'word' && !isNumberWord(first.v) ? UNKNOWN : valueOf(elems, env);
  }
  const path = target.member.split('.').filter(Boolean);
  if (index) {
    const key = valueOf(index.kids.filter((x) => x.t !== 'sep'), env);
    if (typeof key !== 'string') return;
    path.push(key);
  }
  if (!path.length) { env.set(target.v, value); return; }
  // $params.AccountEnabled = $false on a hashtable this has been following.
  let obj = env.get(target.v);
  if (!isObj(obj)) return;
  for (let i = 0; i < path.length - 1; i++) {
    let next = get(obj, path[i]);
    if (next === undefined) { next = {}; setKey(obj, path[i], next); }
    if (!isObj(next)) return;
    obj = next;
  }
  setKey(obj, path[path.length - 1], value);
}

// $params.Add('AccountEnabled', $false) and $params.Remove('Key').
function methodCall(target, group, env) {
  const parts = target.member.split('.').filter(Boolean);
  const method = parts.pop().toLowerCase();
  let obj = env.get(target.v);
  for (const part of parts) obj = get(obj, part);
  if (!isObj(obj)) return;
  const args = valueOf(group.kids.filter((x) => x.t !== 'sep'), env);
  if (method === 'add' && Array.isArray(args) && typeof args[0] === 'string') setKey(obj, args[0], args[1]);
  if (method === 'remove' && typeof args === 'string') {
    for (const k of Object.keys(obj)) if (k.toLowerCase() === args.toLowerCase()) delete obj[k];
  }
}

function takesValue(e) {
  return !!e && e.t !== 'param' && e.t !== 'op' && e.t !== 'splat';
}

function buildCommand(display, name, elems, ctx) {
  const env = ctx.env;
  const c = { display, name, params: [], positional: [], unreadable: false, elems };
  for (let i = 0; i < elems.length; i++) {
    const e = elems[i];
    if (e.t === 'param') {
      if (e.colon) {
        c.params.push({ name: e.v, label: e.label, value: i + 1 < elems.length ? valueOf([elems[i + 1]], env) : UNKNOWN });
        i++;
        continue;
      }
      if (takesValue(elems[i + 1])) {
        let end = i + 2;
        if (isGroup(elems[i + 1], '[') && takesValue(elems[end])) end++;
        while (isOp(elems[end], ',') && takesValue(elems[end + 1])) end += 2;
        c.params.push({ name: e.v, label: e.label, value: valueOf(elems.slice(i + 1, end), env) });
        i = end - 1;
      } else {
        c.params.push({ name: e.v, label: e.label, value: true });
      }
      continue;
    }
    if (e.t === 'splat') {
      const h = env.get(e.v);
      if (isObj(h)) for (const k of Object.keys(h)) c.params.push({ name: k.toLowerCase(), label: k, value: h[k] });
      else c.unreadable = true;
      continue;
    }
    if (e.t === 'op') continue;
    c.positional.push(single(e, env));
  }
  return c;
}

// A parameter by name, allowing the unique prefix PowerShell itself accepts
// (-LitigationHold for -LitigationHoldEnabled). The last one given wins, as it
// does when PowerShell binds a splat and then a named parameter.
function param(c, name) {
  const want = name.toLowerCase();
  let found;
  for (const x of c.params) if (x.name && (x.name === want || want.startsWith(x.name))) found = x;
  return found;
}
function pv(c, name) {
  const x = param(c, name);
  return x ? x.value : undefined;
}

const COMMON_PARAMS = ['identity', 'confirm', 'force', 'whatif', 'erroraction', 'errorvariable', 'warningaction',
  'warningvariable', 'informationaction', 'informationvariable', 'outvariable', 'outbuffer', 'pipelinevariable',
  'verbose', 'debug', 'domaincontroller', 'progressaction'];
const COMMON_ALIASES = new Set(['ea', 'ev', 'wa', 'wv', 'ia', 'iv', 'ov', 'ob', 'pv', 'vb', 'db', 'cf', 'wi']);
function isCommon(name) {
  return COMMON_ALIASES.has(name) || COMMON_PARAMS.some((x) => x.startsWith(name));
}

// Two Set- calls that take nothing away. -RetryDistribution only re-pushes a
// policy that failed to distribute, and is the usual fix for one stuck in
// error. -RestrictiveRetention $true is Preservation Lock, which can only
// make a policy harder to weaken. Anything else alongside them is a change.
function retryOnly(c) {
  if (!c.name.startsWith('set-') || c.unreadable) return false;
  const retry = (x) => x.name.length > 1 && 'retrydistribution'.startsWith(x.name);
  const lock = (x) => x.name.length > 1 && 'restrictiveretention'.startsWith(x.name) && boolOf(x.value) === true;
  return c.params.some((x) => retry(x) || lock(x)) && c.params.every((x) => isCommon(x.name) || retry(x) || lock(x));
}

function unreadable(c, category, what) {
  return hit(category, `${c.display} takes its parameters from a splat that cannot be read, so it may ${what}`);
}

// Build the request body a Graph PowerShell cmdlet will send: -BodyParameter
// first, then the named parameters on top, as the SDK does.
function psBody(c, names) {
  if (c.unreadable) return UNKNOWN;
  let body = {};
  const bp = param(c, 'BodyParameter');
  if (bp) {
    const v = typeof bp.value === 'string' ? readBody(bp.value) : bp.value;
    if (!isObj(v)) return UNKNOWN;
    body = Object.assign({}, v);
  }
  for (const name of names) {
    const x = param(c, name);
    if (x) setKey(body, name, x.value);
  }
  return body;
}

const always = (category, phrase) => (c) => hit(category, `${c.display} ${phrase}`);
const unlessRetry = (category, phrase) => (c) => (retryOnly(c) ? null : hit(category, `${c.display} ${phrase}`));

function setMailbox(c) {
  const d = c.display;
  if (c.unreadable) return unreadable(c, 'audit', 'change mailbox audit, holds or retention');
  if (mayBeTrue(pv(c, 'AccountDisabled'))) return hit('admin_access', `${d} disables the account behind a mailbox`);
  const lh = pv(c, 'LitigationHoldEnabled');
  if (mayBeFalse(lh)) return hit('legal_hold', `${d} turns off litigation hold on a mailbox`);
  // A duration on its own edits a hold that is already there, and can
  // shorten it. With -LitigationHoldEnabled $true it is part of placing one.
  if (pv(c, 'LitigationHoldDuration') !== undefined && boolOf(lh) !== true) {
    return hit('legal_hold', `${d} changes the duration of an existing litigation hold`);
  }
  if (pv(c, 'RemoveOrphanedHolds') !== undefined) return hit('legal_hold', `${d} removes holds from a mailbox`);
  if (mayBeFalse(pv(c, 'AuditEnabled'))) return hit('audit', `${d} turns off mailbox auditing`);
  if (pv(c, 'AuditLogAgeLimit') !== undefined) return hit('audit', `${d} changes how long mailbox audit records are kept`);
  // @{Add="..."} only ever adds an audited action; a plain list replaces the
  // set and @{Remove="..."} takes one away.
  for (const name of ['AuditOwner', 'AuditDelegate', 'AuditAdmin']) {
    const v = pv(c, name);
    if (v !== undefined && !(isObj(v) && Object.keys(v).length && Object.keys(v).every((k) => k.toLowerCase() === 'add'))) {
      return hit('audit', `${d} changes which mailbox actions are audited through -${name}`);
    }
  }
  if (pv(c, 'DefaultAuditSet') !== undefined) return hit('audit', `${d} resets which mailbox actions are audited`);
  if (mayBeFalse(pv(c, 'SingleItemRecoveryEnabled'))) return hit('retention', `${d} turns off single item recovery`);
  if (mayBeFalse(pv(c, 'RetentionHoldEnabled'))) return hit('retention', `${d} takes a mailbox off retention hold`);
  if (pv(c, 'RetainDeletedItemsFor') !== undefined) return hit('retention', `${d} changes how long deleted items are kept`);
  if (pv(c, 'RetentionPolicy') !== undefined) return hit('retention', `${d} changes the retention policy assigned to a mailbox`);
  if (pv(c, 'ExcludeFromAllOrgHolds') !== undefined || pv(c, 'ExcludeFromOrgHolds') !== undefined) {
    return hit('retention', `${d} excludes a mailbox from organization-wide retention`);
  }
  if (pv(c, 'RemoveDelayHoldApplied') !== undefined || pv(c, 'RemoveDelayReleaseHoldApplied') !== undefined) {
    return hit('retention', `${d} removes the delay hold from a mailbox`);
  }
  return null;
}

function adminAuditLog(c) {
  if (c.unreadable) return unreadable(c, 'audit', 'turn off audit logging');
  for (const x of c.params) {
    if (isCommon(x.name)) continue;
    if ('unifiedauditlogingestionenabled'.startsWith(x.name) || 'adminauditlogenabled'.startsWith(x.name)) {
      if (boolOf(x.value) === true) continue;
      return hit('audit', `${c.display} turns off audit logging with -${x.label}`);
    }
    return hit('audit', `${c.display} changes the audit log configuration with -${x.label}`);
  }
  return null;
}

function psUser(c) {
  if (c.unreadable) return unreadable(c, 'admin_access', 'disable an account or reset a password');
  if (mayBeFalse(pv(c, 'AccountEnabled'))) return hit('admin_access', `${c.display} disables a user account with -AccountEnabled false`);
  if (pv(c, 'PasswordProfile') !== undefined) return hit('admin_access', `${c.display} resets a user's password with -PasswordProfile`);
  const bp = param(c, 'BodyParameter');
  if (bp) return userBodyRisk(typeof bp.value === 'string' ? readBody(bp.value) : (isObj(bp.value) ? bp.value : UNKNOWN), c.display + ' ');
  return null;
}

function conditional(check) {
  return (c) => {
    if (c.unreadable) return unreadable(c, check.category, check.what);
    return check.test(c) ? hit(check.category, `${c.display} ${check.phrase}`) : null;
  };
}

function psPim(field) {
  return (c) => pimRemoval(psBody(c, [field]), c.display + ' ');
}

function psConditionalAccess(create) {
  return (c) => caRisk(psBody(c, ['State', 'Conditions', 'GrantControls', 'SessionControls']), create, c.display + ' ');
}

// The cmdlets that can take protection away, first match wins. Regexes over
// the lowercase name, module qualifier and path already stripped. Anything
// not listed - every Get-, every New- except the Conditional Access and PIM
// requests that are judged on their content - is never refused here.
const PS_RULES = [
  // Retention
  { re: /^(remove|set)-(retentioncompliance|appretentioncompliance|teamsretentioncompliance)(policy|rule)$/, check: unlessRetry('retention', 'removes or changes a retention policy or rule') },
  { re: /^(remove|set)-compliancetag$/, check: always('retention', 'removes or changes a retention label') },
  { re: /^(remove|set)-adaptivescope$/, check: always('retention', 'removes or changes an adaptive scope that retention policies use') },
  { re: /^(remove|set)-retentionpolicy(tag)?$/, check: always('retention', 'removes or changes an Exchange retention policy or tag') },
  { re: /^(remove|set)-complianceretentioneventtype$/, check: always('retention', 'removes or changes a retention event type') },
  { re: /^(remove|set)-fileplanproperty[a-z]+$/, check: always('retention', 'removes or changes a retention label file plan property') },
  { re: /^remove-az(rm)?storage(container|blob)immutabilitypolicy$/, check: always('retention', 'removes an immutability policy from Azure storage') },
  // Legal hold
  { re: /^(remove|set)-(casehold|holdcompliance)(policy|rule)$/, check: unlessRetry('legal_hold', 'removes or changes an eDiscovery hold') },
  { re: /^remove-compliancecase$/, check: always('legal_hold', 'deletes an eDiscovery case, which releases its holds') },
  { re: /^set-compliancecase$/, check: conditional({ category: 'legal_hold', what: 'close the case and release its holds', phrase: 'closes an eDiscovery case, which releases its holds', test: (c) => pv(c, 'Close') !== undefined }) },
  { re: /^remove-mailboxsearch$/, check: always('legal_hold', 'removes an In-Place Hold search') },
  { re: /^set-mailboxsearch$/, check: conditional({ category: 'legal_hold', what: 'turn off an In-Place Hold', phrase: 'turns off an In-Place Hold', test: (c) => mayBeFalse(pv(c, 'InPlaceHoldEnabled')) }) },
  { re: /^remove-az(rm)?storagecontainerlegalhold$/, check: always('legal_hold', 'clears a legal hold on Azure storage') },
  { re: /^set-azstoragebloblegalhold$/, check: conditional({ category: 'legal_hold', what: 'clear a legal hold', phrase: 'clears a legal hold on a blob', test: (c) => pv(c, 'DisableLegalHold') !== undefined }) },
  // Audit
  { re: /^set-mailboxauditbypassassociation$/, check: conditional({ category: 'audit', what: 'exempt a mailbox from auditing', phrase: 'exempts an account from mailbox audit logging through audit bypass', test: (c) => mayBeTrue(pv(c, 'AuditBypassEnabled')) }) },
  { re: /^set-adminauditlogconfig$/, check: adminAuditLog },
  { re: /^set-organizationconfig$/, check: conditional({ category: 'audit', what: 'turn off mailbox auditing', phrase: 'turns off mailbox auditing for the organization', test: (c) => mayBeTrue(pv(c, 'AuditDisabled')) }) },
  { re: /^(remove|set)-unifiedauditlogretentionpolicy$/, check: always('audit', 'removes or changes an audit log retention policy') },
  { re: /^(remove|set)-auditconfiguration(policy|rule)$/, check: always('audit', 'removes or changes an audit configuration policy') },
  { re: /^set-unifiedgroup$/, check: conditional({ category: 'audit', what: 'change how long group audit records are kept', phrase: 'changes how long group mailbox audit records are kept', test: (c) => pv(c, 'AuditLogAgeLimit') !== undefined }) },
  { re: /^remove-azsubscriptiondiagnosticsetting$/, check: always('audit', 'removes the export of the Azure activity log') },
  // A mailbox carries holds, audit and retention, and the account behind it.
  { re: /^set-mailbox$/, check: setMailbox },
  // Accounts: disabling, blocking, signing out, deleting, resetting
  { re: /^(update|set)-mg(beta)?user$/, check: psUser },
  { re: /^set-azureaduser$/, check: psUser },
  { re: /^update-azaduser$/, check: conditional({ category: 'admin_access', what: 'disable an account or reset a password', phrase: 'disables a user account or resets its password', test: (c) => mayBeFalse(pv(c, 'AccountEnabled')) || pv(c, 'Password') !== undefined }) },
  { re: /^set-msoluser$/, check: conditional({ category: 'admin_access', what: 'block sign-in or change MFA', phrase: 'blocks sign-in or changes a user\'s MFA methods', test: (c) => mayBeTrue(pv(c, 'BlockCredential')) || pv(c, 'StrongAuthenticationMethods') !== undefined || pv(c, 'StrongAuthenticationRequirements') !== undefined }) },
  { re: /^set-aduser$/, check: conditional({ category: 'admin_access', what: 'disable an account', phrase: 'disables an Active Directory account', test: (c) => mayBeFalse(pv(c, 'Enabled')) }) },
  { re: /^disable-adaccount$/, check: always('admin_access', 'disables an Active Directory account') },
  { re: /^(set-msoluserpassword|set-azureaduserpassword(profile)?|update-mg(beta)?userpassword|reset-mg(beta)?userauthenticationmethodpassword|set-adaccountpassword)$/, check: always('admin_access', 'resets a user\'s password') },
  { re: /^(revoke-mg(beta)?usersigninsession|revoke-azureaduserallrefreshtoken|revoke-azureadsignedinuserallrefreshtoken|invoke-mg(beta)?invalidate(all)?userrefreshtoken)$/, check: always('admin_access', 'revokes a user\'s sign-in sessions') },
  { re: /^(remove|update|set|disable|reset)-mg(beta)?userauthentication[a-z]*$/, check: always('admin_access', 'removes or changes a user\'s authentication methods') },
  { re: /^(remove-mg(beta)?user|remove-azureaduser|remove-msoluser|remove-azaduser|remove-aduser|remove-mailbox)$/, check: always('admin_access', 'deletes a user account, which may be an administrator or the break-glass account') },
  { re: /^(remove-mg(beta)?directorydeleteditem[a-z]*|remove-azureadmsdeleteddirectoryobject)$/, check: always('admin_access', 'permanently deletes a deleted directory object, which may be an administrator account') },
  { re: /^(confirm-mg(beta)?riskyusercompromised|invoke-mg(beta)?confirmriskyusercompromised)$/, check: always('admin_access', 'confirms a user compromised, which can block their sign-in') },
  // Roles, for any role: directory, Azure, PIM, administrative units,
  // Exchange and compliance role groups, eDiscovery administrators
  { re: /^(remove-mg(beta)?directoryrole[a-z]*|remove-mg(beta)?rolemanagement[a-z]*|remove-mg(beta)?(directory)?administrativeunitscopedrolemember|remove-mg(beta)?identitygovernanceprivilegedaccess[a-z]*|remove-azureaddirectoryrolemember|remove-azureadmsroleassignment|remove-azureadmsscopedrolemembership|remove-azureadscopedrolemembership|remove-msolrolemember|remove-msolscopedrolemember|remove-azroleassignment|remove-azroledefinition|remove-rolegroupmember|remove-rolegroup|update-rolegroupmember|remove-managementroleassignment|remove-ediscoverycaseadmin)$/, check: always('admin_access', 'removes an administrator role or role assignment') },
  { re: /^((update|set)-mg(beta)?rolemanagement[a-z]*roledefinition|set-azroledefinition|(update|remove)-mg(beta)?policyrolemanagementpolicy[a-z]*)$/, check: always('admin_access', 'changes a role definition or the policy administrators activate roles under') },
  { re: /^new-mg(beta)?(rolemanagement[a-z]*|identitygovernanceprivilegedaccessgroup[a-z]*)schedulerequest$/, check: psPim('Action') },
  { re: /^new-az(roleassignment|roleeligibility)schedulerequest$/, check: psPim('RequestType') },
  { re: /^open-azureadmsprivilegedroleassignmentrequest$/, check: psPim('Type') },
  // Tenant sign-in controls
  { re: /^remove-mg(beta)?policyauthenticationmethodpolicyauthenticationmethodconfiguration$/, check: always('admin_access', 'removes an authentication method from the tenant') },
  { re: /^update-mg(beta)?policyauthenticationmethodpolicyauthenticationmethodconfiguration$/, check: (c) => authMethodConfigRisk(psBody(c, ['State', 'ExcludeTargets']), c.display + ' ') },
  { re: /^(new-mg(beta)?identityconditionalaccesspolicy|new-azureadmsconditionalaccesspolicy)$/, check: psConditionalAccess(true) },
  { re: /^(update-mg(beta)?identityconditionalaccesspolicy|set-azureadmsconditionalaccesspolicy)$/, check: psConditionalAccess(false) },
  { re: /^((update|remove)-mg(beta)?identityconditionalaccess(namedlocation|authenticationstrength[a-z]*)|(set|remove)-azureadmsnamedlocationpolicy)$/, check: always('admin_access', 'changes a named location or authentication strength that Conditional Access policies rely on') },
];

// A REST call made from a script is judged exactly as graph_write or
// azure_write would judge it: same method, same URL, same body.
function restCall(method, url, body, lead, fallback) {
  if (typeof url !== 'string' || !url.trim()) return null;
  const u = url.trim();
  const absolute = /^https?:/i.test(u);
  let h = null;
  if (GRAPH_HOST.test(u) || (!absolute && fallback === 'graph')) h = classifyGraph(method, u, body);
  else if (ARM_HOST.test(u) || (!absolute && fallback === 'arm')) h = classifyAzure(method, u, body);
  return h ? hit(h.category, lead + h.reason) : null;
}

// Invoke-MgGraphRequest, Invoke-RestMethod / Invoke-WebRequest (and irm, iwr,
// and curl, which is Invoke-WebRequest in Windows PowerShell), and
// Invoke-AzRestMethod. Method and URI may be named or positional.
function invokeRest(c, fallback) {
  const strings = c.positional.filter((v) => typeof v === 'string');
  let method = pv(c, 'Method');
  if (method === undefined) method = strings.find((v) => /^(get|post|put|patch|delete)$/i.test(v));
  let url = pv(c, 'Uri');
  if (url === undefined) url = pv(c, 'Path');
  if (url === undefined) url = strings.find((v) => /^(https?:|\/|v1\.0\/|beta\/)/i.test(v));
  let body = pv(c, 'Body');
  if (body === undefined) body = pv(c, 'Payload');
  if (body === undefined && (param(c, 'InputFilePath') || param(c, 'InFile'))) body = UNKNOWN;
  return restCall(typeof method === 'string' ? method : 'GET', url, body, c.display + ' ', fallback);
}

function curlCall(c) {
  if (c.params.some((x) => x.name === 'method' || x.name === 'uri')) return invokeRest(c, null);
  let method;
  let url;
  let body;
  for (const x of c.params) {
    if (x.name === 'x' || x.name === 'request') method = x.value;
    else if (/^x(get|post|put|patch|delete)$/.test(x.name)) { method = x.name.slice(1); if (typeof x.value === 'string') url = x.value; }
    else if (['d', 'data', 'data-raw', 'data-binary', 'data-ascii', 'json'].includes(x.name)) body = x.value;
    else if (x.name === 'url') url = x.value;
  }
  if (url === undefined) url = c.positional.find((v) => typeof v === 'string' && /^https?:/i.test(v));
  if (typeof body === 'string' && body.startsWith('@')) body = UNKNOWN;
  if (typeof method !== 'string') method = body !== undefined ? 'POST' : 'GET';
  return restCall(method, url, body, 'curl ', null);
}

function azCli(c) {
  const words = [];
  for (const v of c.positional) {
    if (typeof v !== 'string') break;
    words.push(v.toLowerCase());
  }
  const sub = words.join(' ');
  if (words[0] === 'rest') {
    let body = pv(c, 'body');
    if (typeof body === 'string' && body.startsWith('@')) body = UNKNOWN;
    let method = pv(c, 'method');
    if (typeof method !== 'string') method = body !== undefined ? 'POST' : 'GET';
    const url = pv(c, 'url') !== undefined ? pv(c, 'url') : pv(c, 'uri');
    // az rest resolves a relative URL against Resource Manager.
    return restCall(method, url, body, 'az rest ', 'arm');
  }
  if (sub.startsWith('ad user update')) {
    if (mayBeFalse(pv(c, 'account-enabled'))) return hit('admin_access', 'az ad user update disables a user account');
    if (pv(c, 'password') !== undefined) return hit('admin_access', 'az ad user update resets a user\'s password');
    return null;
  }
  if (sub.startsWith('ad user delete')) return hit('admin_access', 'az ad user delete deletes a user account, which may be an administrator');
  if (sub.startsWith('role assignment delete')) return hit('admin_access', 'az role assignment delete removes an Azure role assignment');
  if (sub.startsWith('storage container legal-hold clear')) return hit('legal_hold', 'az storage container legal-hold clear clears a legal hold');
  if (sub.startsWith('storage container immutability-policy delete')) return hit('retention', 'az storage container immutability-policy delete removes an immutability policy');
  if (sub.startsWith('monitor diagnostic-settings subscription delete')) return hit('audit', 'az monitor diagnostic-settings subscription delete removes the export of the Azure activity log');
  return null;
}

function rawOf(elems, ctx) {
  if (!elems.length || typeof ctx.src !== 'string') return '';
  return ctx.src.slice(elems[0].start, elems[elems.length - 1].end);
}

// Text handed to another interpreter runs exactly as if it had been written
// here, so it is read the same way, one level deeper.
function nested(texts, mode, ctx) {
  for (const t of texts) {
    if (typeof t !== 'string' || !t.trim()) continue;
    const h = scanScript(t, mode, ctx.depth + 1);
    if (h) return h;
  }
  return null;
}

function psExecutor(c, ctx) {
  const texts = [];
  const els = c.elems;
  for (let i = 0; i < els.length; i++) {
    const e = els[i];
    if (e.t !== 'param') { if (e.t === 'str' || e.t === 'cat') texts.push(single(e, ctx.env)); continue; }
    if (e.v && 'command'.startsWith(e.v)) {
      const rest = els.slice(i + 1);
      if (rest.length === 1 && (rest[0].t === 'str' || rest[0].t === 'cat')) texts.push(single(rest[0], ctx.env));
      else texts.push(rawOf(rest, ctx));
      break;
    }
    if (e.v && e.v[0] === 'e' && !e.v.startsWith('ex') && 'encodedcommand'.startsWith(e.v)) {
      const v = single(els[i + 1], ctx.env);
      if (typeof v === 'string') {
        try { texts.push(Buffer.from(v.trim(), 'base64').toString('utf16le')); } catch { /* not base64: nothing runs */ }
      }
      i++;
    }
  }
  return nested(texts, 'ps', ctx);
}

function shExecutor(c, ctx) {
  // -c, and the bundled short flags that end in it (bash -lc, sh -ec).
  const x = c.params.find((p) => /^[a-z]{0,2}c$/.test(p.name));
  return x ? nested([x.value], 'sh', ctx) : null;
}

function iexCall(c, ctx) {
  const texts = c.positional.slice();
  const x = param(c, 'Command');
  if (x) texts.push(x.value);
  return nested(texts, 'ps', ctx);
}

const PS_SPECIAL = {
  'az': (c) => azCli(c),
  'curl': (c) => curlCall(c),
  'invoke-mggraphrequest': (c) => invokeRest(c, 'graph'),
  'invoke-restmethod': (c) => invokeRest(c, null),
  'irm': (c) => invokeRest(c, null),
  'invoke-webrequest': (c) => invokeRest(c, null),
  'iwr': (c) => invokeRest(c, null),
  'invoke-azrestmethod': (c) => invokeRest(c, 'arm'),
  'invoke-expression': iexCall,
  'iex': iexCall,
  'powershell': psExecutor,
  'pwsh': psExecutor,
  'bash': shExecutor,
  'sh': shExecutor,
  'zsh': shExecutor,
  'wsl': shExecutor,
};

function isGuardedName(name) {
  return Object.prototype.hasOwnProperty.call(PS_SPECIAL, name) || PS_RULES.some((r) => r.re.test(name));
}

function runCommand(el, args, ctx) {
  const display = single(el, ctx.env);
  if (typeof display !== 'string' || !display.trim()) return null;
  // Module-qualified (ExchangeOnlineManagement\Set-Mailbox) or a full path to
  // an executable: what runs is the last part.
  const base = display.trim().split(/[\\/]/).pop();
  const name = base.toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
  if (!isGuardedName(name)) return null;
  const c = buildCommand(base, name, args, ctx);
  if (Object.prototype.hasOwnProperty.call(PS_SPECIAL, name)) return PS_SPECIAL[name](c, ctx);
  const rule = PS_RULES.find((r) => r.re.test(name));
  return rule ? rule.check(c, ctx) : null;
}

function scanStatement(st, ctx) {
  const env = ctx.env;
  let i = 0;
  while (i < st.length - 1 && isGroup(st[i], '[')) i++;
  let at = i;
  const first = st[i];
  if (first && first.t === 'var') {
    let j = i + 1;
    let index = null;
    if (isGroup(st[j], '[')) { index = st[j]; j++; }
    if (isOp(st[j], '=') || isOp(st[j], '+=')) {
      assign(first, index, st[j].v, st.slice(j + 1), env);
      at = j + 1;
      while (at < st.length - 1 && isGroup(st[at], '[')) at++;
    } else if (first.member && /\.(add|remove)$/i.test(first.member) && isGroup(st[i + 1], '(')) {
      methodCall(first, st[i + 1], env);
    }
  }
  // The call operator runs whatever name follows it: & 'Set-Mailbox' ...
  let called = false;
  if (isOp(st[at], '&')) { at++; called = true; }
  const el = st[at];
  if (el && (el.t === 'word' || (called && (el.t === 'str' || el.t === 'cat' || el.t === 'var')))) {
    const h = runCommand(el, st.slice(at + 1), ctx);
    if (h) return h;
  }
  for (let k = 0; k < st.length; k++) {
    const e = st[k];
    // [scriptblock]::Create("...") turns text into code that will run.
    if (isGroup(e, '[') && e.kids.some((x) => x.t === 'word' && /(^|\.)scriptblock$/i.test(x.v))
        && st[k + 1] && st[k + 1].t === 'word' && /^::create$/i.test(st[k + 1].v) && isGroup(st[k + 2], '(')) {
      const h = nested([single(st[k + 2], env)], 'ps', ctx);
      if (h) return h;
    }
    if (e.t === 'group') {
      const h = scanGroup(e, ctx);
      if (h) return h;
    }
  }
  return null;
}

function scanGroup(g, ctx) {
  for (const st of statements(g.kids)) {
    const h = scanStatement(st, ctx);
    if (h) return h;
  }
  return null;
}

function scanScript(text, mode, depth) {
  if (depth > MAX_DEPTH) return null;
  const src = String(text == null ? '' : text);
  if (!src.trim()) return null;
  const ctx = { src: mode === 'sh' ? src : src.replace(/[\u2013\u2014\u2015]/g, '-'), mode, depth, env: new Map() };
  return scanGroup(tree(glue(lex(src, mode))), ctx);
}

function classifyPowerShell(scriptText) {
  return scanScript(scriptText, 'ps', 0);
}

// ---- The gate's entry point ------------------------------------------------

// Tools arrive as mcp__cockpit__graph_write from the Claude engine, from the
// Codex bridge and from the custom API engine alike; the shell built-ins
// (Bash, PowerShell) arrive bare. Anything not named here - reads, portal
// actions, ps_connect_*, terraform_run, tickets - is never refused by this.
function bareTool(name) {
  const s = String(name || '');
  const m = /^mcp__.+?__(.+)$/.exec(s);
  return (m ? m[1] : s).toLowerCase();
}

function classify(toolName, input) {
  const a = isObj(input) ? input : {};
  switch (bareTool(toolName)) {
    case 'graph_write': return classifyGraph(a.method, a.path !== undefined ? a.path : a.url, a.body);
    case 'azure_write': return classifyAzure(a.method, a.path, a.body);
    case 'ps_run':
    case 'workspace_run':
    case 'powershell':
      return classifyPowerShell(a.command);
    // Codex reports its own shell as Bash whatever the shell really is, and on
    // Windows that is PowerShell, so a Bash command is read both ways.
    case 'bash':
      return scanScript(a.command, 'sh', 0) || scanScript(a.command, 'ps', 0);
    default:
      return null;
  }
}

// One plain sentence for the refusal the gate returns to the agent (and the
// agent relays): the clause, the category, the client's state, and the way
// the operator can still do it themselves.
function refusalMessage(hitRec, state) {
  const label = CATEGORY_LABELS[hitRec && hitRec.category] || 'protected configuration';
  const why = hitRec && hitRec.reason ? ` (${String(hitRec.reason).replace(/[.\s]+$/, '')})` : '';
  const st = STATE_LABELS[state] || String(state || 'in arrears').replace(/_/g, ' ');
  return `Refused under Section 9.6 of the client agreement: this change affects ${label}${why}, which Microsoft Dev Console does not change while the client is ${st}, in any mode and whoever asks; the operator can make it directly in the portal after reviewing the agreement.`;
}

module.exports = {
  GUARDED_STATES,
  classifyGraph,
  classifyAzure,
  classifyPowerShell,
  classify,
  refusalMessage,
};
