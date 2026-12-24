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
  // A script handed to more interpreters, one inside another, than this reads
  // (MAX_DEPTH). What it runs is unknown, so it is refused rather than allowed.
  unchecked: 'a command this check could not follow',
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
// POSIX openers a `)` closes; a backtick substitution counts, as it ends the
// case body search the same way a $( ) does.
const SH_PAREN = new Set(['(', '$(', '@(', '`', 'arith']);

// Where a backtick substitution that starts at k ends: the next backtick
// not escaped, or -1.
function shBacktickEnd(src, k) {
  for (let j = k; j < src.length; j++) {
    if (src[j] === '\\') { j++; continue; }
    if (src[j] === '`') return j;
  }
  return -1;
}

// A here-document's delimiter, read from k (just after <<): <<-DELIM strips
// leading tabs from the body's lines, and quotes in the word are taken out;
// any quoting in it (<<'E', <<\E) makes the body plain text, nothing in it
// expanded. end is where the word ends.
function heredocDelim(src, k) {
  let j = k;
  const dash = src[j] === '-';
  if (dash) j++;
  while (src[j] === ' ' || src[j] === '\t') j++;
  let delim = '';
  let quoted = false;
  while (j < src.length && !/[\s;&|<>()]/.test(src[j])) {
    const q = src[j];
    if (q === "'" || q === '"') {
      const e = src.indexOf(q, j + 1);
      const stop = e < 0 ? src.length : e;
      delim += src.slice(j + 1, stop);
      j = stop + 1;
      quoted = true;
      continue;
    }
    if (q === '\\' && j + 1 < src.length) { delim += src[j + 1]; j += 2; quoted = true; continue; }
    delim += q; j++;
  }
  return { delim, dash, quoted, end: Math.min(j, src.length) };
}

// A here-document's body, from at (the start of the line after the one that
// opened it) to its delimiter line: bodyEnd is where the body ends, next where
// the line after the delimiter starts. With no delimiter line it runs to the
// end, and found is false.
function heredocBody(src, at, h) {
  const n = src.length;
  let line = at;
  while (line < n) {
    const nl = src.indexOf('\n', line);
    const lineEnd = nl < 0 ? n : nl;
    const text = src.slice(line, lineEnd).replace(/\r$/, '');
    if ((h.dash ? text.replace(/^\t+/, '') : text) === h.delim) return { bodyEnd: line, next: Math.min(lineEnd + 1, n), found: true };
    line = lineEnd + 1;
  }
  return { bodyEnd: n, next: n, found: false };
}

// Where a ${ } expansion that starts at k (just after `${`) ends: the index of
// its own `}`, or -1. As bash reads it: a quoted `}` (${x:-"}"}, ${x:-'}'})
// does not end it, a plain `{` does not nest (${x:-{} is `{`), and a $( ),
// backtick or inner ${ } is stepped over whole (${x:-$(echo })}). dq says the
// expansion sits in double quotes. There bash's single quotes still hide a `}`
// but dash's do not ("${x:-'}'}" is '}' in bash, ''} in dash), and in both the
// quotes are text, so a $( ) in them runs: a single-quoted span holding any of
// that is not followed (state.unsure).
// The bodies of the $( ) and backtick substitutions in it, which run, are added
// to state.subs when the caller gives one.
function shBracesEnd(src, k, state, dq = false) {
  const sub = (body) => { if (state.subs) state.subs.push(body); };
  for (let q = k; q < src.length; q++) {
    const ch = src[q];
    if (ch === '\\') { q++; continue; }
    if (ch === '}') return q;
    if (ch === '$' && src[q + 1] === '(') {
      const e = shSubstEnd(src, q + 2, state);
      if (e < 0) return -1;
      sub(src.slice(q + 2, e));
      q = e; continue;
    }
    if (ch === '$' && src[q + 1] === '{') {
      const e = shBracesEnd(src, q + 2, state, dq);
      if (e < 0) return -1;
      q = e; continue;
    }
    if (ch === '`') {
      const e = shBacktickEnd(src, q + 1);
      if (e < 0) return -1;
      sub(src.slice(q + 1, e).replace(/\\([$`\\"])/g, '$1'));
      q = e; continue;
    }
    if (ch === '$' && src[q + 1] === "'" && !dq) {
      let e = q + 2;
      while (e < src.length && src[e] !== "'") e += src[e] === '\\' ? 2 : 1;
      if (e >= src.length) return -1;
      q = e; continue;
    }
    if (ch === "'") {
      const e = src.indexOf("'", q + 1);
      if (e < 0) return -1;
      if (dq && /[}"`]|\$[({]/.test(src.slice(q + 1, e))) state.unsure = true;
      q = e; continue;
    }
    if (ch === '"') {
      let e = q + 1;
      for (; e < src.length && src[e] !== '"'; e++) {
        if (src[e] === '\\') e++;
        else if (src[e] === '$' && src[e + 1] === '(') { const x = shSubstEnd(src, e + 2, state); if (x < 0) return -1; sub(src.slice(e + 2, x)); e = x; }
        else if (src[e] === '$' && src[e + 1] === '{') { const x = shBracesEnd(src, e + 2, state, true); if (x < 0) return -1; e = x; }
        else if (src[e] === '`') { const x = shBacktickEnd(src, e + 1); if (x < 0) return -1; sub(src.slice(e + 1, x).replace(/\\([$`\\"])/g, '$1')); e = x; }
      }
      if (e >= src.length) return -1;
      q = e; continue;
    }
  }
  return -1;
}

// Where a $( ) that starts at k (just after the open bracket) ends: the index
// of its own `)`, or -1. Quotes, escapes, backticks, ${ } expansions, comments
// and inner brackets are stepped over, so the `)` in $(echo ")"), $(f (x)),
// $(echo ${x:-)}), $'\')', a `# )` comment or a here-document's line does not
// end it. In arithmetic ($(( )), (( ))) `<<` is a shift, not a here-document.
// A construct it does not follow sets state.unsure: the end found is then a
// guess.
function shSubstEnd(src, k, state = {}) {
  let depth = 1;
  const pending = [];
  // The depths at which an arithmetic (( opened; while any is open, << shifts.
  const arith = src[k] === '(' ? [1] : [];
  for (let j = k; j < src.length; j++) {
    const ch = src[j];
    if (ch === '\\') { j++; continue; }
    if (ch === '$' && src[j + 1] === '{') {
      const e = shBracesEnd(src, j + 2, state);
      if (e < 0) return -1;
      j = e; continue;
    }
    if (ch === '#' && (j === k || /[\s;&|()]/.test(src[j - 1]))) {
      const e = src.indexOf('\n', j);
      if (e < 0) return -1;
      j = e; continue;
    }
    // A here-document's lines can hold anything, `)` included: they are
    // stepped over, from the line after the one that opened it to its
    // delimiter line. One with no delimiter line leaves the end unknown.
    if (ch === '<' && src[j + 1] === '<' && !arith.length) {
      if (src[j + 2] === '<') { j += 2; continue; }
      const h = heredocDelim(src, j + 2);
      if (h.delim) pending.push(h);
      j = h.end - 1; continue;
    }
    if (ch === '\n' && pending.length) {
      let at = j + 1;
      for (const h of pending) {
        const b = heredocBody(src, at, h);
        if (!b.found) return -1;
        at = b.next;
      }
      pending.length = 0;
      j = at - 1; continue;
    }
    // $'...' (ANSI-C quoting) ends only at a quote no backslash escapes.
    if (ch === '$' && src[j + 1] === "'") {
      let q = j + 2;
      while (q < src.length && src[q] !== "'") q += src[q] === '\\' ? 2 : 1;
      if (q >= src.length) return -1;
      j = q; continue;
    }
    if (ch === "'") { const e = src.indexOf("'", j + 1); if (e < 0) return -1; j = e; continue; }
    if (ch === '`') { const e = shBacktickEnd(src, j + 1); if (e < 0) return -1; j = e; continue; }
    if (ch === '"') {
      let q = j + 1;
      for (; q < src.length && src[q] !== '"'; q++) {
        if (src[q] === '\\') q++;
        else if (src[q] === '$' && src[q + 1] === '(') { const e = shSubstEnd(src, q + 2, state); if (e < 0) return -1; q = e; }
        else if (src[q] === '$' && src[q + 1] === '{') { const e = shBracesEnd(src, q + 2, state, true); if (e < 0) return -1; q = e; }
        else if (src[q] === '`') { const e = shBacktickEnd(src, q + 1); if (e < 0) return -1; q = e; }
      }
      if (q >= src.length) return -1;
      j = q; continue;
    }
    if (ch === '(') {
      depth++;
      if (src[j + 1] === '(') { depth++; arith.push(depth - 1); j++; }
    } else if (ch === ')') {
      depth--;
      while (arith.length && depth < arith[arith.length - 1]) arith.pop();
      if (depth === 0) return j;
    }
  }
  return -1;
}

// Whether a $( ) body found inside a ${ } is one this check cannot be sure it
// cut in the right place: its own full reading leaves something open.
function subUnsure(body) {
  const inner = lex(body, 'sh');
  return !!(inner.unclosedCase || inner.openParen || inner.unchecked || inner.strayClose);
}

// The substitutions an unquoted here-document's body runs ($( ) and
// backticks; the rest of it is text), each as a script, and whether one was
// cut in a way this does not follow (unsure).
function shExpansions(text) {
  const subs = [];
  let unsure = false;
  for (let j = 0; j < text.length; j++) {
    const ch = text[j];
    if (ch === '\\') { j++; continue; }
    if (ch === '$' && text[j + 1] === '(') {
      const state = {};
      const end = shSubstEnd(text, j + 2, state);
      const stop = end < 0 ? text.length : end;
      const body = text.slice(j + 2, stop);
      const inner = lex(body, 'sh');
      if (state.unsure || inner.unclosedCase || inner.openParen || inner.unchecked || inner.strayClose) unsure = true;
      subs.push(body);
      j = stop; continue;
    }
    if (ch === '`') {
      const end = shBacktickEnd(text, j + 1);
      const stop = end < 0 ? text.length : end;
      subs.push(text.slice(j + 1, stop).replace(/\\([$`\\])/g, '$1'));
      j = stop; continue;
    }
  }
  return { subs, unsure };
}

// The text of an ANSI-C string ($'...'), decoded as bash does: \n, \t and the
// other letters, \nnn octal, \xHH, \uHHHH, \UHHHHHHHH and \cX. A command name
// can be spelled this way ($'\x61z' is az), so it must be read decoded.
// ok is false when an escape is one this does not know.
function decodeAnsiC(raw) {
  const simple = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };
  let out = '';
  let ok = true;
  for (let j = 0; j < raw.length; j++) {
    if (raw[j] !== '\\' || j + 1 >= raw.length) { out += raw[j]; continue; }
    const e = raw[j + 1];
    let m;
    if (Object.prototype.hasOwnProperty.call(simple, e)) { out += simple[e]; j++; continue; }
    if ((m = /^[0-7]{1,3}/.exec(raw.slice(j + 1)))) { out += String.fromCharCode(parseInt(m[0], 8) & 0xff); j += m[0].length; continue; }
    if (e === 'x' && (m = /^[0-9a-fA-F]{1,2}/.exec(raw.slice(j + 2)))) { out += String.fromCharCode(parseInt(m[0], 16)); j += 1 + m[0].length; continue; }
    if ((e === 'u' || e === 'U') && (m = (e === 'u' ? /^[0-9a-fA-F]{1,4}/ : /^[0-9a-fA-F]{1,8}/).exec(raw.slice(j + 2)))) {
      const cp = parseInt(m[0], 16);
      if (cp > 0x10ffff) ok = false; else out += String.fromCodePoint(cp);
      j += 1 + m[0].length; continue;
    }
    if (e === 'c' && j + 2 < raw.length) { out += String.fromCharCode(raw.charCodeAt(j + 2) & 0x1f); j += 2; continue; }
    // bash keeps an unknown escape as it stands; one this cannot place at all
    // (\x with no digits) is not trusted.
    if (e === 'x' || e === 'u' || e === 'U' || e === 'c') ok = false;
    out += '\\' + e; j++;
  }
  return { text: out, ok };
}

// Where the innermost open case body is on the lexer's stack, or -1 when a
// bracket or substitution opened inside it, or none is open.
function shCaseAt(ctx) {
  for (let k = ctx.length - 1; k >= 0; k--) {
    if (ctx[k] === 'case') return k;
    if (SH_PAREN.has(ctx[k])) return -1;
  }
  return -1;
}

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
  // POSIX: whether the next word starts a command. Looking back one token was
  // not enough: in `echo if esac` the `if` is an argument, so `esac` is too.
  // A reserved word keeps the position only when it stood there itself, and
  // only unquoted and unescaped (\if is a command named if).
  let cmdPos = true;
  // Here-documents opened on the current line, read when it ends.
  const heredocs = [];
  // Where a case statement is: 'subject' after `case` until its `in`, then
  // 'start' where a pattern can begin (after `in` and after each `;;`), and
  // 'pattern' inside one, up to its `)`. In a pattern nothing is a command:
  // `a|esac)` is two patterns, and its `|` does not start one. Only at a
  // pattern's start, or where a command starts, does `esac` end the case.
  let pat = null;
  // The ctx depths at which a $[ (arithmetic) bracket is open.
  const arithBr = [];
  // Whether << here is a shift: inside $(( )), (( )) or $[ ], with only plain
  // brackets between it and the arithmetic ($[ a[1] << 2 ], $(( (1) << 2 ))).
  // A $( ), backtick or brace inside the arithmetic is a command again, where
  // << starts a here-document ($[ $(cat <<E ...) ]).
  const inArith = () => {
    const a = ctx.lastIndexOf('arith');
    const b = arithBr.length ? arithBr[arithBr.length - 1] - 1 : -1;
    const at = Math.max(a, b);
    return at >= 0 && ctx.slice(at + 1).every((x) => x === '(' || x === '[');
  };
  const push = (tok, start, end) => {
    tok.start = start; tok.end = end; toks.push(tok);
    if (ps) return;
    cmdPos = tok.t === 'sep' || tok.t === 'open' || (tok.t === 'op' && (tok.v === '&' || tok.v === '!'))
      || (cmdPos && tok.t === 'word' && tok.v !== 'case' && tok.v !== 'function' && SH_KEYWORDS.has(tok.v) && !src.slice(start, end).includes('\\'));
    if (pat === 'start' && tok.t !== 'sep') pat = 'pattern';
    if (pat) cmdPos = false;
  };
  let i = 0;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    const start = i;
    // A line continuation joins two lines into one command.
    if (c === (ps ? '`' : '\\') && (d === '\n' || (d === '\r' && src[i + 2] === '\n'))) { i += d === '\r' ? 3 : 2; continue; }
    if (c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v' || c === '\u00a0') { i++; continue; }
    if (c === '\n') {
      // POSIX here-documents start on the next line. Their lines are data to
      // this lexer, never commands, cases or brackets of the script around
      // them (a line `esac` in one ended a case body). Each is kept as one
      // token: the scan reads it as a script when the command it feeds is a
      // shell (bash <<E), and otherwise reads only the $( ) and backticks an
      // unquoted one runs. A quoted one (<<'E') is text.
      let at = i + 1;
      const bodies = [];
      for (const h of heredocs) {
        const b = heredocBody(src, at, h);
        const tok = { t: 'heredoc', v: src.slice(at, b.bodyEnd), quoted: h.quoted, start: at, end: b.bodyEnd };
        if (!h.quoted) {
          const x = shExpansions(tok.v);
          tok.subs = x.subs;
          if (x.unsure) toks.unchecked = true;
        }
        bodies.push({ tok, after: h.op });
        at = b.next;
      }
      // Each body joins the statement whose << opened it, right after that
      // redirection (in `sh <<E | cat` it feeds sh, not cat). Last first, so
      // the earlier places stay where they are.
      for (let k = bodies.length - 1; k >= 0; k--) toks.splice(bodies[k].after + 1, 0, bodies[k].tok);
      heredocs.length = 0;
      push({ t: 'sep', v: '\n' }, start, i + 1);
      i = Math.max(i + 1, at);
      continue;
    }
    // <<< is a here-string: the word after it is the command's input.
    if (!ps && c === '<' && d === '<' && src[i + 2] === '<' && !inArith()) {
      push({ t: 'op', v: '<<<' }, start, i + 3);
      i += 3;
      continue;
    }
    // In arithmetic ($(( )), (( )), $[ ]) << is a shift, not a here-document.
    if (!ps && c === '<' && d === '<' && src[i + 2] !== '<' && !inArith()) {
      const h = heredocDelim(src, i + 2);
      h.op = toks.length;
      if (h.delim) heredocs.push(h);
      push({ t: 'op', v: '<<' }, start, h.end);
      i = h.end;
      continue;
    }
    if (!ps && c === '$' && d === "'") {
      // ANSI-C quoting, $'...': a backslash escapes the next character, a
      // quote included, so $'\')' is one string and its `)` closes nothing.
      // Its text is decoded, as a command name can be spelled in it.
      let j = i + 2;
      while (j < n && src[j] !== "'") j += src[j] === '\\' ? 2 : 1;
      const dec = decodeAnsiC(src.slice(i + 2, Math.min(j, n)));
      if (!dec.ok) toks.unchecked = true;
      i = Math.min(j + 1, n);
      push({ t: 'str', v: dec.text, dq: false }, start, i);
      continue;
    }
    if (ps && c === '<' && d === '#') { const e = src.indexOf('#>', i + 2); i = e < 0 ? n : e + 2; continue; }
    if (c === '#') {
      const e = src.indexOf('\n', i);
      i = e < 0 ? n : e;
      // In a backtick substitution the shell ends it at the first backtick,
      // even one in a comment or in quotes; this reading does not, so a
      // backtick there means the reading cannot be trusted. Same below.
      if (!ps && ctx.includes('`') && src.slice(start, i).includes('`')) toks.unchecked = true;
      continue;
    }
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
      if (!ps && ctx.includes('`') && v.includes('`')) toks.unchecked = true;
      push({ t: 'str', v, dq: false }, start, i);
      continue;
    }
    if (isDq(c)) {
      let j = i + 1;
      let v = '';
      const subs = [];
      while (j < n) {
        const ch = src[j];
        if (ps && ch === '`' && j + 1 < n) {
          const e = src[j + 1];
          v += Object.prototype.hasOwnProperty.call(PS_ESCAPES, e) ? PS_ESCAPES[e] : e;
          j += 2; continue;
        }
        if (!ps && ch === '\\' && j + 1 < n) {
          const e = src[j + 1];
          if (e === '`' && ctx.includes('`')) toks.unchecked = true;
          v += e === '\n' ? '' : ('"\\$`'.includes(e) ? e : '\\' + e);
          j += 2; continue;
        }
        // POSIX: $( ) and backticks run inside double quotes too ("$(az ...)").
        // Their text is kept for the scan, which reads it as a script.
        if (!ps && ch === '$' && src[j + 1] === '(') {
          const state = {};
          const end = shSubstEnd(src, j + 2, state);
          const stop = end < 0 ? n : end;
          const body = src.slice(j + 2, stop);
          // A case item's `)` inside it ("$(case $x in a) az ...;; esac)") ends
          // this reading of it early, and the full reading of the body must
          // agree that it is whole (no bracket left open): otherwise, or when
          // a here-document makes the end a guess, it is not trusted.
          const inner = lex(body, 'sh');
          if (state.unsure || inner.unclosedCase || inner.openParen || inner.unchecked) toks.unchecked = true;
          subs.push(body);
          v += src.slice(j, Math.min(stop + 1, n));
          j = stop + 1; continue;
        }
        // A ${ } in double quotes ends at its own `}` ("${x:-"}"}") and its
        // substitutions run too ("${x:-$(az ...)}").
        if (!ps && ch === '$' && src[j + 1] === '{') {
          const state = { subs: [] };
          const end = shBracesEnd(src, j + 2, state, true);
          const stop = end < 0 ? n : end;
          if (end < 0 || state.unsure || state.subs.some(subUnsure)) toks.unchecked = true;
          subs.push(...state.subs);
          v += src.slice(j, Math.min(stop + 1, n));
          j = stop + 1; continue;
        }
        if (!ps && ch === '`') {
          const end = shBacktickEnd(src, j + 1);
          const stop = end < 0 ? n : end;
          // In backticks a backslash quotes only $, ` and \ (and " in double
          // quotes): the command is the text with those backslashes taken out.
          subs.push(src.slice(j + 1, stop).replace(/\\([$`\\"])/g, '$1'));
          v += src.slice(j, Math.min(stop + 1, n));
          j = stop + 1; continue;
        }
        if (isDq(ch)) {
          if (ps && isDq(src[j + 1])) { v += '"'; j += 2; continue; }
          break;
        }
        v += ch; j++;
      }
      i = Math.min(j + 1, n);
      const tok = { t: 'str', v, dq: true };
      if (subs.length) tok.subs = subs;
      if (!ps && ctx.includes('`') && src.slice(start, i).includes('`')) toks.unchecked = true;
      push(tok, start, i);
      continue;
    }
    if (c === '$') {
      if (d === '(') { ctx.push('$('); push({ t: 'open', v: '$(' }, start, i + 2); i += 2; continue; }
      if (d === '{') {
        // POSIX: ${x:-$(echo })} and ${x:-"}"} end at their own `}`, not the
        // first one, and a $( ) or backtick in one runs (${x:-$(az ...)}): its
        // body is kept on the token for the scan, which reads it as a script.
        const state = { subs: [] };
        const e = ps ? src.indexOf('}', i + 2) : shBracesEnd(src, i + 2, state);
        const name = src.slice(i + 2, e < 0 ? n : e);
        i = e < 0 ? n : e + 1;
        const tok = { t: 'var', v: stripScope(name), member: '' };
        if (!ps) {
          if (e < 0 || state.unsure || state.subs.some(subUnsure)) toks.unchecked = true;
          if (state.subs.length) tok.subs = state.subs;
        }
        push(tok, start, i);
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
    // A POSIX backtick substitution runs its text as a command, like $( ).
    if (!ps && c === '`') {
      if (ctx[ctx.length - 1] === '`') { ctx.pop(); push({ t: 'close', v: ')' }, start, i + 1); } else { ctx.push('`'); push({ t: 'open', v: '$(' }, start, i + 1); }
      i++; continue;
    }
    // A case pattern may open with `(`, which closes nothing: (a) az ...
    if (!ps && c === '(' && pat === 'start') { pat = 'pattern'; i++; continue; }
    if (!ps && c === '(') {
      // (( and $(( are arithmetic, where << is a shift.
      const prev = toks[toks.length - 1];
      const arith = prev && prev.t === 'open' && prev.end === i && (prev.v === '(' || prev.v === '$(');
      ctx.push(arith ? 'arith' : '(');
      push({ t: 'open', v: '(' }, start, i + 1); i++; continue;
    }
    if (c === '(' || c === '{' || c === '[') {
      // $[ ] is arithmetic, where << shifts; a literal [ (echo [) is not, and
      // must not hide every here-document after it.
      const prevTok = toks[toks.length - 1];
      if (!ps && c === '[' && prevTok && prevTok.t === 'word' && prevTok.v === '$' && prevTok.end === i) arithBr.push(ctx.length + 1);
      ctx.push(c); push({ t: 'open', v: c }, start, i + 1); i++; continue;
    }
    if (!ps && (c === ')' || c === '}' || c === ']')) {
      const top = ctx[ctx.length - 1];
      if (c === ')' && !SH_PAREN.has(top) && shCaseAt(ctx) >= 0) {
        // A POSIX case item (`a) az ...;;`): its `)` ends the pattern, and the
        // command after it starts a statement of its own. Read as a close it
        // matched nothing and the command was read as part of `case $x in a`,
        // never checked. A `{` or `[` left open in an earlier item (echo {) is a
        // literal there and does not take this `)` from the pattern.
        pat = null;
        push({ t: 'sep', v: ')' }, start, i + 1); i++; continue;
      }
      // A `)` that closes nothing is a syntax error to the shell, so this
      // reading of the script around it went wrong somewhere.
      if (c === ')' && !SH_PAREN.has(top)) toks.strayClose = true;
      if (c !== ')' && top !== (c === '}' ? '{' : '[') && !(c === '}' && top === '@{')) {
        // A `}` or `]` that closes nothing open is a literal word (echo }), and
        // must not end the case body, or a group, it stands in.
        push({ t: 'word', v: c }, start, i + 1); i++; continue;
      }
    }
    if (c === ')' || c === '}' || c === ']') {
      if (arithBr.length && arithBr[arithBr.length - 1] === ctx.length) arithBr.pop();
      ctx.pop(); push({ t: 'close', v: c }, start, i + 1); i++; continue;
    }
    if (!ps && c === ';' && (d === ';' || d === '&') && shCaseAt(ctx) >= 0) {
      // ;; ;& ;;& end a case item: what follows is a pattern, or esac.
      const w = d === ';' && src[i + 2] === '&' ? 3 : 2;
      push({ t: 'sep', v: src.slice(i, i + w) }, start, i + w);
      pat = 'start';
      i += w; continue;
    }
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
        const tok = { t: 'param', v: src.slice(i + 2, j).toLowerCase(), label: src.slice(i + 2, j), long: true };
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
      // A POSIX backslash makes the next character literal, so `echo \(` is a
      // word, not an open bracket.
      if (!ps && ch === '\\' && j + 1 < n) {
        // Inside a backtick substitution, \` opens one nested inside it; that
        // nesting is not followed, so the script is not trusted.
        if (src[j + 1] === '`' && ctx.includes('`')) toks.unchecked = true;
        j += 2; continue;
      }
      if (WORD_STOP.has(ch) || isSq(ch) || isDq(ch) || (inHash && ch === '=') || (!ps && ch === '`')) break;
      // a$'\'' : the $'...' in a word is read by its own branch above.
      if (!ps && ch === '$' && src[j + 1] === "'" && j > i) break;
      j++;
    }
    if (j === i) j = i + 1;
    const word = src.slice(i, j);
    // `case` at the start of a command opens a case body, until an `esac` at
    // the start of a command (`echo esac` does not end it), in which a pattern's
    // `)` ends the pattern (above). A quoted or escaped keyword is a plain word.
    if (!ps) {
      if (cmdPos && word === 'case') { ctx.push('case'); push({ t: 'word', v: word }, start, j); pat = 'subject'; i = j; continue; }
      if ((cmdPos || pat === 'start') && word === 'esac' && shCaseAt(ctx) >= 0) {
        ctx.length = shCaseAt(ctx);
        pat = null;
      } else if (pat === 'subject' && word === 'in') {
        push({ t: 'word', v: word }, start, j);
        pat = 'start';
        i = j; continue;
      }
    }
    push({ t: 'word', v: ps ? word : word.replace(/\\\r?\n/g, '').replace(/\\([\s\S])/g, '$1') }, start, j);
    i = j;
  }
  // A case body never closed: the shell refuses the whole script, but this
  // reading may have gone wrong earlier, so the caller does not trust it.
  if (!ps && ctx.includes('case')) toks.unclosedCase = true;
  if (!ps && ctx.some((x) => SH_PAREN.has(x))) toks.openParen = true;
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
  return statementsWithSeps(kids).map((x) => x.st);
}

// Each statement with the separator that ended it (sep: '|' for a pipe), so a
// POSIX reading can tell what a statement's output goes into.
function statementsWithSeps(kids) {
  const out = [];
  let cur = [];
  for (const k of kids) {
    if (k.t === 'sep') {
      // An assignment or a list left open at the end of a line goes on.
      const last = cur[cur.length - 1];
      if (k.v === '\n' && last && last.t === 'op' && ['=', '+=', ',', '+'].includes(last.v)) continue;
      if (cur.length) out.push({ st: cur, sep: k.v });
      else if (k.v === '|' && out.length) out[out.length - 1].sep = '|';
      cur = [];
      continue;
    }
    cur.push(k);
  }
  if (cur.length) out.push({ st: cur, sep: '' });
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
    if (e.t === 'heredoc') continue;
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
// here, so it is read the same way, one level deeper. speculative marks text
// read only in case it is a script (a wrapper's quoted argument), which is
// often plain text: a syntax error in it says nothing about the reading.
// outputRuns says what the texts print may itself be run (eval "$(...)"), so
// a here-document in them is not only text even when cat reads it; 'shell'
// says a shell runs it, so escapes printed there are not followed.
function nested(texts, mode, ctx, speculative = false, outputRuns = false) {
  for (const t of texts) {
    if (typeof t !== 'string' || !t.trim()) continue;
    const h = scanScript(t, mode, ctx.depth + 1, speculative, outputRuns);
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
  // -c, and the bundled short flags that end in it (bash -lc, sh -ec). fish
  // also takes the script as --command and runs --init-command before it, and
  // accepts any unambiguous prefix of either (--comm, --init).
  const runs = (n) => /^[a-z]{0,2}c$/.test(n) || (n.length > 1 && 'command'.startsWith(n))
    || (n.length > 2 && 'init-command'.startsWith(n));
  const found = c.params.filter((p) => typeof p.name === 'string' && runs(p.name));
  const texts = [];
  const guesses = [];
  for (const p of found) {
    if (typeof p.value === 'string' && p.value !== '--') { texts.push(p.value); continue; }
    // bash -c -- 'script' and bash -c -e 'script': the script is the first
    // argument that is not an option, which here was read as -c's value (--) or
    // the next option's. That one is the script, read in full; every other
    // argument is read too, as a guess, as reading more is safe.
    // Which argument is the script depends on options this does not follow
    // in full (-o NAME, +o, bundles such as -eo), so every argument after -c
    // is read in full, as the script it may be.
    const els = c.elems || [];
    const at = els.findIndex((e) => e.t === 'param' && e.v === p.name);
    for (let k = at + 1; at >= 0 && k < els.length; k++) {
      const e = els[k];
      if (e.t === 'param') continue;
      const v = single(e, ctx.env);
      if (typeof v === 'string' && v !== '--') texts.push(v);
    }
    for (const q of c.params) if (typeof q.value === 'string') guesses.push(q.value);
    guesses.push(...c.positional);
  }
  return nested(texts, 'sh', ctx) || nested(guesses, 'sh', ctx, true);
}

// wsl runs its trailing arguments as a command in the default shell (wsl az ...),
// or after -e, --exec or --, and `wsl ~ ...` starts it in the home folder. Its
// own options come first: those that pick where and as whom it runs, some with
// a value, and the management ones (--list, --install ...), after which nothing
// runs in Linux. An option it does not know, or a value it cannot place
// (-d=Ubuntu), means the command's start is a guess, so it is not trusted.
const WSL_VALUE_OPTIONS = new Set(['d', 'distribution', 'distribution-id', 'u', 'user', 'cd', 'shell-type']);
const WSL_FLAGS = new Set(['system']);
const WSL_MANAGEMENT = new Set([
  'install', 'uninstall', 'update', 'status', 'version', 'v', 'list', 'l', 'set-default', 's', 'set-version',
  'set-default-version', 'shutdown', 'terminate', 't', 'unregister', 'export', 'import', 'import-in-place',
  'mount', 'unmount', 'manage', 'help', 'debug-shell',
]);
function wslExecutor(c, ctx) {
  const h = shExecutor(c, ctx);
  if (h) return h;
  const els = c.elems;
  const unsure = () => hit('unchecked', 'it runs a command through wsl with options this check does not know');
  for (let i = 0; i < els.length; i++) {
    const e = els[i];
    if (e.t === 'param') {
      if (e.v === 'e' || e.v === 'exec') return nested([rawOf(els.slice(i + 1), ctx)], 'sh', ctx);
      if (WSL_MANAGEMENT.has(e.v)) return null;
      if (WSL_VALUE_OPTIONS.has(e.v)) {
        if (!e.colon && !takesValue(els[i + 1])) return unsure();
        i++;
        continue;
      }
      if (WSL_FLAGS.has(e.v) && !e.colon) continue;
      return unsure();
    }
    if (e.t === 'op') return unsure();
    if (e.t === 'word' && e.v === '--') return nested([rawOf(els.slice(i + 1), ctx)], 'sh', ctx);
    if (e.t === 'word' && e.v === '~') continue;
    return nested([rawOf(els.slice(i), ctx)], 'sh', ctx);
  }
  return null;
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
  'dash': shExecutor,
  'ksh': shExecutor,
  'fish': shExecutor,
  'wsl': wslExecutor,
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

// macOS and Linux (and Git Bash): words that run the command after them, as in
// shellInvokes in src/assistant.js. In a POSIX shell the guarded command can
// stand after one (sudo az ad user delete ..., env A=1 az ..., find ... -exec
// az ...), or after a VAR=value prefix; the statement is then read from the
// first word after them that names a guarded command. eval's words are a
// script of their own, read one level deeper.
//
// Every word after the wrapper is asked, not only the first that looks like a
// command: an option's value (sudo -u az ...) can look like one, so a word that
// names a guarded command but reads as nothing guarded does not end the search.
// And every quoted argument is read as a script of its own, because several of
// these take one (flock f -c '...', watch '...', su -c '...', script -c '...').
const SH_WRAPPERS = new Set([
  'sudo', 'doas', 'su', 'env', 'exec', 'command', 'builtin', 'time', 'nohup', 'nice', 'timeout', 'stdbuf', 'ionice',
  'chrt', 'taskset', 'setsid', 'unbuffer', 'flock', 'watch', 'xargs', 'parallel', 'script', 'caffeinate', 'arch', 'find',
]);
// The shell's own words that can stand before a command: a loop body
// (`do az ...`), a condition (`if az ...`), negation and the rest. The statement
// is then read from the first guarded command after them, as after a wrapper.
// `case` is here for its first item when the pattern opens with `(`
// (case $x in (a) az ...): the command then stands in the same statement.
const SH_KEYWORDS = new Set(['if', 'elif', 'then', 'else', 'while', 'until', 'do', '!', 'time', 'coproc', 'function', 'case']);
// A redirection standing before the command (>/dev/null az ..., 2> log az ...).
const SH_REDIRECT = /^\d*(?:[<>]|&>)/;
function shWrapped(st, at, ctx) {
  for (let k = at; k < st.length; k++) {
    const e = st[k];
    if (!e || (e.t !== 'word' && e.t !== 'str' && e.t !== 'cat')) continue;
    const v = single(e, ctx.env);
    if (typeof v !== 'string' || !v) continue;
    if (e.t !== 'word') {
      const h = nested([v], 'sh', ctx, true);
      if (h) return h;
    }
    const name = v.trim().split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
    if (name === 'eval') {
      const words = st.slice(k + 1).map((x) => single(x, ctx.env)).filter((x) => typeof x === 'string');
      return nested([words.join(' ')], 'sh', ctx);
    }
    if (isGuardedName(name)) {
      const h = runCommand(e, st.slice(k + 1), ctx);
      if (h) return h;
    }
  }
  return null;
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
  // A POSIX shell: something in front of the command word. A wrapper, eval, a
  // shell keyword, a VAR=value prefix (a quoted value lexes as more than a plain
  // word), or a redirection (which lexes as an operator, not a word).
  if (ctx.mode === 'sh' && el && !(called && el.t === 'var')) {
    const v = el.t === 'word' || el.t === 'str' || el.t === 'cat' ? single(el, ctx.env) : '';
    const w = typeof v === 'string' ? v.split(/[\\/]/).pop().toLowerCase() : '';
    const raw = String(el.v || '');
    if (el.t !== 'word' || SH_WRAPPERS.has(w) || SH_KEYWORDS.has(w) || w === 'eval' || /^[a-z_]\w*=/i.test(raw) || SH_REDIRECT.test(raw)) {
      const h2 = shWrapped(st, at, ctx);
      if (h2) return h2;
    }
  }
  if (ctx.mode === 'sh') {
    const h3 = shGitConfig(st, ctx);
    if (h3) return h3;
  }
  // Facts about the whole statement, worked out once and only when needed:
  // read again for each of its words, a long command took quadratic time.
  const once = (fn) => { let done = false; let v; return () => { if (!done) { done = true; v = fn(); } return v; }; };
  const dataOnly = once(() => feedsDataOnly(st, ctx));
  const textArgs = once(() => feedsDataOnly(st, ctx, SH_TEXT_ARGS));
  const shellStrict = once(() => feedsShellStrict(st, ctx));
  const shellMaybe = once(() => feedsShell(st, ctx));
  const cmdName = once(() => commandName(st, ctx));
  // Where the command word stands: after VAR=value prefixes and redirections.
  let cmdAt = 0;
  while (cmdAt < st.length && (st[cmdAt].t === 'op' || st[cmdAt].t === 'heredoc'
    || (st[cmdAt].t === 'word' && /^[A-Za-z_]\w*=/.test(String(st[cmdAt].v))))) cmdAt++;
  for (let k = 0; k < st.length; k++) {
    const e = st[k];
    // [scriptblock]::Create("...") turns text into code that will run.
    if (isGroup(e, '[') && e.kids.some((x) => x.t === 'word' && /(^|\.)scriptblock$/i.test(x.v))
        && st[k + 1] && st[k + 1].t === 'word' && /^::create$/i.test(st[k + 1].v) && isGroup(st[k + 2], '(')) {
      const h = nested([single(st[k + 2], env)], 'ps', ctx);
      if (h) return h;
    }
    // What a $( ) prints may be run: as the command word ($(cat <<'E')), or
    // by a command that runs its arguments (eval "$(...)", sh -c "$(...)").
    // It is taken as text only when this statement's command reads its
    // arguments as text (git commit -m "$(cat <<'EOF' ...)") and nothing
    // around this statement runs what it prints.
    const subRuns = ctx.outputRuns || !textArgs();
    // A quoted substitution's output runs in a shell when it is the command
    // word ("$(printf '\x61z')" ad ...) or eval, sh -c and the like take it.
    const subShell = subRuns && (k === cmdAt || shellStrict()) ? 'shell' : subRuns;
    if (e.t === 'group') {
      // An unquoted $( ) is split into words that become arguments, and git
      // reads its own options among them (git $(...) puts -c alias.x=!... in
      // place), so what it prints there may run. So may what a process
      // substitution prints into a command that runs it (bash < <(cat <<'E')).
      const procSub = isGroup(e, '(') && k > 0 && (isOp(st[k - 1], '<') || isOp(st[k - 1], '>'));
      const gitArgs = isGroup(e, '$(') && /^(git|gh)$/.test(cmdName());
      const runs = subRuns || gitArgs;
      const inner = ctx.mode === 'sh' && (isGroup(e, '$(') || procSub)
        ? { ...ctx, outputRuns: runs, outputShell: ctx.outputShell || (runs && (k === cmdAt || shellStrict())) }
        : ctx;
      const h = scanGroup(e, inner);
      if (h) return h;
    }
    // A here-string (bash <<< "az ...") is the command's input: a script unless
    // the command only reads text.
    if (ctx.mode === 'sh' && isOp(e, '<<<') && st[k + 1] && (ctx.outputRuns || !dataOnly())) {
      const v = single(st[k + 1], ctx.env);
      if (typeof v === 'string') {
        const h = nested([v], 'sh', ctx, false, subShell);
        if (h) return h;
      } else return hit('unchecked', 'it hands a shell input this check cannot read');
    }
    // A POSIX $( ) or backtick substitution inside double quotes runs too, and
    // a here-document is a script unless what it feeds only reads text and
    // what that prints is not run in turn.
    const subs = e.t === 'str' || e.t === 'var' || e.t === 'heredoc' || e.t === 'cat' ? quotedSubs(e, ctx.outputRuns || !dataOnly()) : [];
    if (subs.length) {
      // A here-document's body is read in full only when a shell reads it;
      // for another program it is read as a guess (a JS case or a `)` in a
      // config file is not refused for it). Substitutions always run.
      // What a here-document's script prints goes where this statement's
      // output goes (run only if that is), unlike a substitution's.
      // An unquoted body's substitutions run before any program reads it, so
      // they are read on their own as well (a quote misread in the body must
      // not hide one).
      const body = e.t === 'heredoc' && subs[0] === e.v;
      const guess = body && !ctx.outputShell && !shellMaybe();
      const h = body
        ? nested(subs.slice(0, 1), 'sh', ctx, guess, ctx.outputShell ? 'shell' : !!ctx.outputRuns) || nested(subs.slice(1), 'sh', ctx, false, subShell)
        : nested(subs, 'sh', ctx, false, subShell);
      if (h) return h;
    }
  }
  return null;
}

function quotedSubs(e, shell) {
  if (!e) return [];
  if (e.t === 'str' || e.t === 'var') return e.subs || [];
  if (e.t === 'heredoc') return shell ? [e.v, ...(e.subs || [])] : e.subs || [];
  if (e.t === 'cat') return e.parts.flatMap((x) => quotedSubs(x, shell));
  return [];
}

// A POSIX statement's command: its first word after any VAR=value prefixes,
// lower-cased, without a path or .exe ('' when it cannot be read).
function commandName(st, ctx) {
  for (const x of st) {
    if (x.t === 'op' || x.t === 'heredoc') continue;
    if (x.t !== 'word' && x.t !== 'str' && x.t !== 'cat') return '';
    const v = single(x, ctx.env);
    if (typeof v !== 'string') return '';
    if (x.t === 'word' && /^[A-Za-z_]\w*=/.test(v)) continue;
    return v.trim().split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');
  }
  return '';
}

// The commands whose input is a shell script for sure: a here-document fed to
// one is read in full (a stray `)` or an open case refused), one fed to any
// other program (node, python, sudo tee) is read as a guess. sudo -s, su and
// ssh start a shell; eval, source and . run their input as one.
const SH_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'ksh93', 'mksh', 'ash', 'rbash', 'yash', 'tcsh', 'csh', 'fish', 'busybox',
  'su', 'runuser', 'ssh', 'wsl', 'eval', 'source', '.', 'at', 'batch', 'pwsh', 'powershell']);
// The programs known to read their input as something other than a shell
// script: the text readers of SH_DATA_CONSUMERS (defined below), the loop words that read lines, and other languages'
// interpreters (whose code this check does not read in any case).
const SH_NOT_SHELLS = new Set(['cat', 'tee', 'git', 'gh', 'head', 'tail', 'grep', 'wc', 'sort', 'jq', 'diff', 'base64', 'while', 'until', 'read', 'awk', 'gawk', 'mawk', 'sed', 'tr', 'cut', 'uniq',
  'column', 'nl', 'fold', 'paste', 'od', 'xxd', 'hexdump', 'sha256sum', 'sha1sum', 'md5sum', 'gzip', 'gunzip', 'zcat', 'less', 'more',
  'node', 'python', 'python3', 'perl', 'ruby', 'php', 'xargs', 'parallel', 'printf', 'echo']);
const baseName = (v) => String(v || '').trim().split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
// Whether a shell may read this statement's input. Fails closed: yes when any
// word names a shell (sudo bash, kubectl exec -- sh, chroot /r sh), when an
// option starts one (sudo -s, sudo -is, --shell, --login), when gh sets an
// alias (gh alias set x - reads its script there), and whenever the command
// is not one known to read its input as something else.
function feedsShell(st, ctx) {
  const wrapped = SH_WRAPPERS.has(commandName(st, ctx));
  for (const x of st) {
    if (x.t === 'param' && (x.long ? /^(shell|login)$/.test(x.v) : /[si]/.test(x.label || '')) && wrapped) return true;
    if ((x.t === 'word' || x.t === 'str' || x.t === 'cat') && SH_SHELLS.has(baseName(single(x, ctx.env)))) return true;
  }
  const name = commandName(st, ctx);
  if (name === 'gh' && st.some((x) => x.t === 'word' && x.v === 'alias')) return true;
  if (SH_NOT_SHELLS.has(name)) return false;
  // sudo -u root tee f <<E, env X=1 python <<E: the program behind a wrapper.
  if (SH_WRAPPERS.has(name)) {
    const named = st.map((x) => (x.t === 'word' || x.t === 'str' ? baseName(single(x, ctx.env)) : '')).filter((v) => SH_NOT_SHELLS.has(v));
    if (named.length) return false;
  }
  return true;
}

// Whether this statement surely hands text to a shell (eval, sh -c, sudo -s,
// a shell name among its words): unlike feedsShell, an unknown command is no.
function feedsShellStrict(st, ctx) {
  const wrapped = SH_WRAPPERS.has(commandName(st, ctx));
  return st.some((x) => (x.t === 'param' && (x.long ? /^(shell|login)$/.test(x.v) : /[si]/.test(x.label || '')) && wrapped)
    || ((x.t === 'word' || x.t === 'str' || x.t === 'cat') && SH_SHELLS.has(baseName(single(x, ctx.env)))));
}

// Environment variables that make git run a command, or set its config.
const GIT_RUN_ENV = /^(GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\w*|GIT_CONFIG_VALUE_\w*|GIT_PAGER|PAGER|GIT_SSH_COMMAND|GIT_SSH|GIT_EDITOR|EDITOR|VISUAL|GIT_SEQUENCE_EDITOR|GIT_ASKPASS|SSH_ASKPASS|GIT_EXTERNAL_DIFF|GIT_EXEC_PATH)=/;

// Whether git is told to take config, or a command, from its arguments or
// environment (-c, --config-env, GIT_PAGER=... git): then it may run one.
function gitConfigured(st) {
  return st.some((y) => (y.t === 'param' && (y.long ? y.v === 'config-env' : y.label === 'c'))
    || (y.t === 'word' && GIT_RUN_ENV.test(String(y.v))));
}

// An option as written: -c, -C, --config-env (a param token keeps its case in
// label, and long marks the two dashes).
const optionText = (x) => (x.long ? '--' : '-') + (x.label || x.v);

// Whether a statement's here-document is only text: the command it feeds is
// one that reads its input as data (cat > file <<'E', git commit -F - <<'E').
// Anything else is assumed to run it, as the list of programs that do (sudo -s,
// su, ash, busybox sh, pwsh, ssh ...) has no end. The command is the
// statement's first word after any VAR=value prefixes.
const SH_DATA_CONSUMERS = new Set(['cat', 'tee', 'git', 'gh', 'head', 'tail', 'grep', 'wc', 'sort', 'jq', 'diff', 'base64']);
// The commands that take what a substitution prints, as an argument, as text.
const SH_TEXT_ARGS = new Set([...SH_DATA_CONSUMERS, 'echo', 'printf']);
function feedsDataOnly(st, ctx, names = SH_DATA_CONSUMERS) {
  // tee >(bash) and cat > >(sh) send what they read into a command that runs.
  if (st.some((x, k) => isGroup(x, '(') && k > 0 && (isOp(st[k - 1], '<') || isOp(st[k - 1], '>')))) return false;
  for (const x of st) {
    if (x.t === 'op' || x.t === 'heredoc') continue;
    if (x.t !== 'word' && x.t !== 'str' && x.t !== 'cat') return false;
    const v = single(x, ctx.env);
    if (typeof v !== 'string') return false;
    if (x.t === 'word' && /^[A-Za-z_]\w*=/.test(v)) continue;
    const name = v.trim().split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');
    // git -c can make git run a shell command (an alias, core.pager ...).
    if (name === 'git' && gitConfigured(st)) return false;
    // sort --compress-program=PROG (or any prefix, --co) pipes what it sorts
    // through PROG; gh alias set NAME - reads a shell alias there.
    if (name === 'sort' && st.some((y) => y.t === 'param' && y.long && y.v.length >= 2 && 'compress-program'.startsWith(y.v))) return false;
    if (name === 'gh' && st.some((y) => y.t === 'word' && y.v === 'alias')) return false;
    return names.has(name);
  }
  return false;
}

function scanGroup(g, ctx) {
  const list = statementsWithSeps(g.kids);
  for (let i = 0; i < list.length; i++) {
    const st = list[i].st;
    let c = ctx;
    // POSIX: what a statement prints into a pipe may be run there
    // (echo "az ..." | sh, printf ... | bash, ... | cat | sh). Unless every
    // later stage of the pipeline only reads text, its arguments are read as
    // scripts too (as a guess, so plain text is not refused for its syntax),
    // and a here-document cat prints in it is a script.
    if (ctx.mode === 'sh' && list[i].sep === '|') {
      let runs = false;
      let shell = false;
      // echo 'echo az ...' | sh | sh: what the first shell prints runs again.
      let chain = false;
      for (let j = i + 1; j < list.length; j++) {
        const later = list[j].st;
        if (!feedsDataOnly(later, ctx)) { if (runs) chain = true; runs = true; }
        if (feedsShell(later, ctx)) shell = true;
        // xargs az, parallel az: what is printed becomes that command's
        // arguments, so the two are read together.
        if (/^(xargs|parallel)$/.test(commandName(later, ctx))) {
          const h = xargsScript(later, st, ctx);
          if (h) return h;
        }
        if (list[j].sep !== '|') break;
      }
      if (runs) {
        c = { ...ctx, outputRuns: true, outputShell: ctx.outputShell || shell, chainRuns: chain };
        const h = printedScripts(st, c);
        if (h) return h;
        // A loop, if or case piped into it (for ...; do echo ...; done | sh):
        // what its body prints runs too, so the statements before it are read
        // the same way, as a guess.
        if (/^(done|fi|esac|\})$/.test(commandName(st, ctx))) {
          for (let j = 0; j < i; j++) {
            const h2 = printedScripts(list[j].st, c);
            if (h2) return h2;
          }
        }
      }
    }
    const h = scanStatement(st, c);
    if (h) return h;
    // In a group or $( ) whose output runs ({ echo az ...; } | sh,
    // eval "$(echo az ...)"), what each statement prints runs. Read after the
    // statement itself, whose own reading of a substitution in it is the
    // closer one.
    if (ctx.mode === 'sh' && ctx.outputRuns && c === ctx) {
      const h2 = printedScripts(st, ctx);
      if (h2) return h2;
    }
  }
  return null;
}

// The arguments of a statement whose output may be run, read as scripts: all
// of them joined (echo az ad user delete ...) and each that holds a space
// (printf '%s\n' "az ad user delete ..."). The command word and any VAR=value
// prefixes before it are not part of what it prints.
function printedVals(st, ctx) {
  const vals = [];
  let seen = false;
  for (const x of st) {
    if (x.t !== 'word' && x.t !== 'str' && x.t !== 'cat') continue;
    const v = single(x, ctx.env);
    if (typeof v !== 'string') continue;
    if (!seen) {
      if (x.t === 'word' && /^[A-Za-z_]\w*=/.test(v)) continue;
      seen = true;
      continue;
    }
    vals.push(v);
  }
  return vals;
}

function printedScripts(st, ctx) {
  const vals = printedVals(st, ctx);
  if (!vals.length) return null;
  // All of it, and from each argument that names a guarded command, so a
  // wrapper or printf's format in front (env echo ..., printf %s az ...) or
  // any number of words before it does not hide the command.
  const texts = [vals.join(' ')];
  vals.forEach((v, k) => {
    if (k > 0 && isGuardedName(baseName(v))) texts.push(vals.slice(k).join(' '));
  });
  // Each start is read for a bounded length, and past a bounded number of
  // starts the text is not followed: the reading must stay fast.
  if (texts.length > GUARDED_MAX) return hit('unchecked', 'it prints more guarded command names than this check reads');
  // What the printed command prints in turn is not known to run, unless a
  // later stage runs it again (| sh | sh).
  // The whole text and each argument are read in full; only the extra reads
  // from each guarded word are cut to GUARDED_SPAN (what lies past the cut is
  // in the whole text). More text than GUARDED_TOTAL is not followed.
  const full = [texts[0], ...vals.filter((v) => /\s/.test(v))];
  if (full.reduce((n, t) => n + t.length, 0) > GUARDED_TOTAL) return hit('unchecked', 'it prints more text into a command that may run it than this check reads');
  const h = nested([...full, ...texts.slice(1).map((t) => t.slice(0, GUARDED_SPAN))], 'sh', ctx, true, ctx.chainRuns ? 'shell' : false);
  if (h) return h;
  // printf '\x61z ...' and echo -e print something other than what is
  // written: into a shell, that is not followed. Into another program
  // (while read, xargs, awk) it is only data.
  if (ctx.outputShell && vals.some((v) => v.includes('\\'))) return hit('unchecked', 'it prints text with escapes into a shell');
  return null;
}

// xargs CMD / parallel CMD with input printed by an earlier stage: the input
// becomes CMD's arguments (echo ad user delete --id x | xargs az). CMD is the
// stage's words after xargs, its own options and {} left out; the input is
// what the earlier stage prints, here-document lines included.
function xargsScript(stage, from, ctx) {
  const words = [];
  let seen = false;
  // The options of xargs and parallel that always take a separate value
  // (-n 1, -I {}, -d ,). -e, -l, -i and -p take none (or only one attached),
  // so the word after them is the command (xargs -p az ...). A word skipped
  // as a value that names a guarded command is kept, as the reading of the
  // option may be wrong.
  const XARGS_SHORT = /^[nsdaPLIj]$/;
  const XARGS_LONG = /^(max-args|max-lines|max-procs|max-chars|delimiter|arg-file|jobs)$/;
  for (let k = 0; k < stage.length; k++) {
    const x = stage[k];
    if (x.t === 'param') {
      if (seen && !x.colon && (x.long ? XARGS_LONG.test(x.v) : XARGS_SHORT.test(x.label || '')) && !/^-/.test(String(single(stage[k + 1], ctx.env) || '-'))) {
        const v = single(stage[k + 1], ctx.env);
        if (!(typeof v === 'string' && isGuardedName(baseName(v)))) k++;
      }
      continue;
    }
    if (x.t !== 'word' && x.t !== 'str' && x.t !== 'cat') continue;
    const v = single(x, ctx.env);
    if (typeof v !== 'string') continue;
    if (!seen) { if (/^(xargs|parallel)$/.test(baseName(v))) seen = true; continue; }
    if (v === '{}' || v === ':::') continue;
    words.push(v);
  }
  if (!words.length) return null;
  const printed = printedVals(from, ctx);
  // printf FORMAT ARGS...: the format is not part of the arguments xargs gets.
  if (commandName(from, ctx) === 'printf') printed.shift();
  const input = [...printed, ...from.filter((x) => x.t === 'heredoc').map((x) => x.v)].join(' ').split(/\s+/).filter(Boolean);
  // The command from its start and from each word that names a guarded
  // command, so a word left from an option not read above does not hide it.
  const starts = words.map((w, k) => (k === 0 || isGuardedName(baseName(w)) ? k : -1)).filter((k) => k >= 0).slice(0, GUARDED_MAX);
  const whole = [...words, ...input].join(' ');
  if (whole.length > GUARDED_TOTAL) return hit('unchecked', 'it hands xargs more input than this check reads');
  return nested([whole, ...starts.slice(1).map((k) => [...words.slice(k), ...input].join(' ').slice(0, GUARDED_SPAN))], 'sh', ctx, true);
}

// git -c KEY=VALUE: an alias whose value starts with ! is a shell command
// (git -c alias.x='!az ...' x), as are core.sshCommand, core.pager, a diff or
// merge driver and many other keys, and the arguments after a ! alias are
// handed to that shell. --config-env=KEY=VAR takes the value from a variable,
// and GIT_PAGER=..., GIT_SSH_COMMAND=..., GIT_CONFIG_PARAMETERS=... in front of
// git do the same through the environment. Every such value is read as a
// script, as a guess, and after a ! alias every later argument too. Every -c
// in the statement is read, wherever it is (git --git-dir=x -c ...), as a
// subcommand's own -c (git commit -c HEAD) is harmless read that way. A value
// that cannot be read is not followed.
function shGitConfig(st, ctx) {
  // An option lexes as a param token (-c is { t: 'param', v: 'c' }).
  const words = st.map((x) => (x.t === 'param' ? optionText(x) : x.t === 'word' || x.t === 'str' || x.t === 'cat' ? single(x, ctx.env) : null));
  const base = (v) => (typeof v === 'string' ? v.trim().split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '') : '');
  // gh alias set NAME '!cmd' (or --shell) makes a shell alias: its text runs.
  const gh = words.findIndex((v) => base(v) === 'gh');
  if (gh >= 0 && words[gh + 1] === 'alias' && (words[gh + 2] === 'set' || words[gh + 2] === 'import')) {
    const rest = words.slice(gh + 3).filter((v) => typeof v === 'string' && !v.startsWith('-'));
    const shell = words.slice(gh + 3).some((v) => v === '--shell' || v === '-s') || rest.some((v) => v.trim().startsWith('!'));
    if (shell) {
      const h = nested(rest.map((v) => v.trim().replace(/^!/, '')), 'sh', ctx);
      if (h) return h;
    }
    // gh alias set NAME - and gh alias import read the alias from their
    // input: a here-document or here-string there is a script.
    if (words.slice(gh + 3).includes('-') || words[gh + 2] === 'import') {
      const input = st.filter((x) => x.t === 'heredoc').map((x) => x.v);
      st.forEach((x, k) => { if (isOp(x, '<<<') && st[k + 1]) input.push(single(st[k + 1], ctx.env)); });
      if (input.some((v) => typeof v !== 'string')) return hit('unchecked', 'it sets a gh alias from input this check cannot read');
      const h = nested(input.map((v) => v.replace(/(^|\n)\s*[\w-]+:\s*/g, '$1').replace(/(^|\n)\s*!/g, '$1')), 'sh', ctx);
      if (h) return h;
    }
  }
  const g = words.findIndex((v) => base(v) === 'git');
  if (g < 0) return null;
  // git rebase -x CMD / --exec CMD / --exec=CMD runs CMD after each commit.
  const rb = words.indexOf('rebase', g + 1);
  if (rb > 0) {
    for (let k = rb + 1; k < words.length; k++) {
      // -x alone or at the end of bundled flags (-ix), --exec and its prefixes.
      const t = st[k];
      const shortX = t && t.t === 'param' && !t.long && /x/.test(t.label || '');
      if (shortX && !/x$/.test(t.label || '')) return hit('unchecked', 'it gives git rebase a command this check cannot read');
      if (shortX || words[k] === '--exec' || (typeof words[k] === 'string' && words[k].length > 3 && '--exec'.startsWith(words[k]))) {
        const cmd = words[k + 1];
        if (typeof cmd !== 'string') return hit('unchecked', 'it gives git rebase a command this check cannot read');
        const h = nested([cmd], 'sh', ctx);
        if (h) return h;
        k++;
      }
    }
  }
  const unsure = () => hit('unchecked', 'it sets git configuration this check cannot read');
  const prefixes = new Map();
  const texts = [];
  for (let k = 0; k < g; k++) {
    const v = words[k];
    const m = typeof v === 'string' && /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(v);
    if (!m) continue;
    prefixes.set(m[1], m[2]);
    if (GIT_RUN_ENV.test(v)) texts.push(m[2].replace(/^!/, ''));
  }
  const lookup = (name) => {
    if (prefixes.has(name)) return prefixes.get(name);
    const v = single({ t: 'var', v: name, member: '' }, ctx.env);
    return typeof v === 'string' && v !== '$' + name ? v : null;
  };
  let bang = -1;
  for (let k = g + 1; k < words.length; k++) {
    const v = words[k];
    if (typeof v !== 'string') continue;
    let value = null;
    let fromEnv = false;
    if (v === '-c' || v === '--config-env') {
      value = words[k + 1];
      if (typeof value !== 'string') return unsure();
      k++;
      fromEnv = v === '--config-env';
    } else continue;
    const eq = value.indexOf('=');
    if (eq < 0) continue;
    const key = value.slice(0, eq);
    let body = value.slice(eq + 1);
    if (fromEnv) {
      body = lookup(body);
      if (body === null) return unsure();
    }
    body = body.trim();
    if (/^alias\./i.test(key) && body.startsWith('!') && bang < 0) bang = k + 1;
    if (body) texts.push(body.replace(/^!/, ''));
  }
  if (bang >= 0) texts.push(...words.slice(bang).filter((x) => typeof x === 'string'));
  return texts.length ? nested(texts, 'sh', ctx, true) : null;
}

function scanScript(text, mode, depth, speculative = false, outputRuns = false) {
  const src = String(text == null ? '' : text);
  if (!src.trim()) return null;
  // Fail closed: `eval eval eval eval az ...` runs the az command, and stopping
  // here with "nothing found" allowed it.
  if (depth > MAX_DEPTH) return hit('unchecked', 'it hands a script to more than ' + MAX_DEPTH + ' interpreters in a row');
  const ctx = { src: mode === 'sh' ? src : src.replace(/[\u2013\u2014\u2015]/g, '-'), mode, depth, env: new Map(), outputRuns: !!outputRuns, outputShell: outputRuns === 'shell' };
  const toks = lex(src, mode);
  // Not for a quoted argument read as a script only in case it is one (sudo
  // git commit -m "case in point"), which is often no script at all; for the
  // command itself and every script it hands on (sh -c, eval), yes.
  if (toks.strayClose && !speculative) return hit('unchecked', 'it closes a bracket this check did not see opened');
  if (toks.unclosedCase && !speculative) return hit('unchecked', 'it opens a shell case statement that this check could not follow to its end');
  if (toks.unchecked) return hit('unchecked', 'it nests a shell substitution in a way this check does not follow');
  return scanGroup(tree(glue(toks)), ctx);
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

// The backstop for the shell reading, which is best effort: a guarded command
// written out anywhere in the text (a here-document, a git -c value, an
// argument printed into a pipe, a form the reader does not follow) is refused
// as unchecked, even where the reader found nothing that runs it. From each
// word that names a guarded command, the rest of its line, and that rest cut
// at the first quote, backtick or bracket, are read on their own; a real hit
// in either counts. A commit message that quotes such a command is refused
// too, but only while a client is restricted. A command built at run time is
// still not seen.
// The backstop reads at most GUARDED_MAX starts, each for GUARDED_SPAN
// characters, so a long script or pasted log cannot stall the check (each
// read is a full scan); past that, the text is not followed. A start read once
// is not read again (a long script repeats the same line).
const GUARDED_MAX = 1000;
const GUARDED_SPAN = 600;
// The most printed text read in full as a script; more is not followed.
const GUARDED_TOTAL = 200000;
function guardedText(text) {
  // A backslash at a line's end joins it to the next (az \<newline>ad ...).
  const src = String(text == null ? '' : text).replace(/\\\r?\n/g, '');
  const re = /[^\s'"`()[\]{};|&<>$=!]+/g;
  let m;
  let starts = 0;
  const seen = new Set();
  while ((m = re.exec(src))) {
    const name = baseName(m[0]);
    if (!isGuardedName(name)) continue;
    const nl = src.indexOf('\n', m.index);
    const line = src.slice(m.index, Math.min(nl < 0 ? src.length : nl, m.index + GUARDED_SPAN));
    const cut = line.search(/["'`()]/);
    for (const t of cut > 0 ? [line, line.slice(0, cut)] : [line]) {
      if (seen.has(t)) continue;
      seen.add(t);
      if (++starts > GUARDED_MAX) return hit('unchecked', 'it names more guarded commands than this check reads');
      const h = scanScript(t, 'sh', 0) || scanScript(t, 'ps', 0);
      if (h && h.category !== 'unchecked') {
        return hit('unchecked', 'it holds a command this check guards (' + h.category.replace(/_/g, ' ') + ') in a place it could not follow');
      }
    }
  }
  return null;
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
      return scanScript(a.command, 'sh', 0) || scanScript(a.command, 'ps', 0) || guardedText(a.command);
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
  SH_WRAPPERS,
  GUARDED_STATES,
  classifyGraph,
  classifyAzure,
  classifyPowerShell,
  classify,
  refusalMessage,
};
