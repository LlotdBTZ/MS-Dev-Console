// pim_role_settings: Privileged Identity Management role settings, read
// through Microsoft Graph and returned as plain lines.
//
// WHY A TOOL OF ITS OWN. graph_read can already reach these settings, but a
// role's settings are 17 rules nested inside a policy, joined to the role by a
// separate assignment, with role names in a third collection and approvers as
// bare object ids. Agents answered "what does activating Global Administrator
// require?" by driving the PIM blades in the portal instead: screenshots and
// clicks were the largest share of tool use in the 2026-11-17 usage review.
// This makes the answer one read-only call.
//
// Documented shape (learn.microsoft.com/graph/api/policyroot-list-
// rolemanagementpolicyassignments, v1.0, checked 2026-12-15):
//   GET /policies/roleManagementPolicyAssignments
//     ?$filter=scopeId eq '/' and scopeType eq 'DirectoryRole'
//              [and roleDefinitionId eq '<id>']
//     &$expand=policy($expand=rules)
// For PIM for Groups, scopeId is the group id, scopeType 'Group', and the
// roleDefinitionId is 'member' or 'owner'. The rule ids and what each controls
// are from learn.microsoft.com/graph/identity-governance-pim-rules-overview.
// Least-privileged delegated permissions: RoleManagementPolicy.Read.Directory
// for Entra roles, RoleManagementPolicy.Read.AzureADGroup for groups.
//
// AZURE RESOURCE ROLES come from Azure Resource Manager instead, with a
// `scope` (learn.microsoft.com/rest/api/authorization/role-management-policy-
// assignments/list-for-scope, api-version 2020-10-01, checked 2026-12-15):
//   GET {scope}/providers/Microsoft.Authorization/roleManagementPolicyAssignments
// One list answers it: each assignment carries the role's display name
// (properties.policyAssignmentProperties.roleDefinition) and its effective
// rules, with the same rule ids as Graph's and approvers that name themselves
// ({ id, description, userType }), so nothing is looked up. No $filter is
// documented, so a role is picked from the list here. Paging is ARM's
// nextLink. Scopes are held to a subscription, a resource group or a
// management group; the samples show nothing narrower.
//
// What it returns is the tenant's own configuration, not text an outsider
// wrote, so it is not in UNTRUSTED_SOURCE_TOOLS (the same call graph_read
// makes for policies, and azure_read for ARM's).
//
// Every id placed into a $filter or a path is held to a GUID first, so neither
// a role name the model passes nor an id that came back from Graph can add a
// filter clause or a path segment. A role NAME is only ever compared with the
// names Graph returned, never sent.
'use strict';

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Results longer than this are cut with a note; grouping keeps a whole
// tenant's roles well under it.
const TEXT_MAX = 16000;
// Approver ids looked up for display names, per call. Each is one GET.
const APPROVER_LOOKUPS_MAX = 10;
const ROLE_NAME_MAX = 256;

const ASSIGNMENTS_PATH = '/policies/roleManagementPolicyAssignments';
const ARM_API_VERSION = '2020-10-01';
const ARM_ASSIGNMENTS = '/providers/Microsoft.Authorization/roleManagementPolicyAssignments';
// Pages of an ARM list followed before the walk stops and says so.
const ARM_PAGES_MAX = 20;

// The scopes an Azure resource read may name. A resource group name may hold
// letters and digits of any script, - _ . ( ) (ARM allows Unicode there); a
// management group id the same in ASCII. Neither may end in a period, so a
// name can never be "." or "..", and nothing here can carry a ? # % or /, so
// the scope cannot add a path segment or a query to the request.
const ARM_RG_NAME = '[-\\p{L}\\p{N}_.()]{0,89}[-\\p{L}\\p{N}_()]';
const ARM_NAME = '[-\\w.()]{0,89}[-\\w()]';
const ARM_GUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const SCOPE_RE = new RegExp(`^(?:/subscriptions/${ARM_GUID}(?:/resourceGroups/${ARM_RG_NAME})?|/providers/Microsoft\\.Management/managementGroups/${ARM_NAME})$`, 'iu');
const ARM_POLICIES = '/providers/Microsoft.Authorization/roleManagementPolicies';
const ROLE_DEFS_PATH = '/roleManagement/directory/roleDefinitions';

// What each notification rule is, in the words the Entra admin center uses.
const NOTIFICATION_LABELS = {
  Notification_Admin_Admin_Eligibility: 'Eligible assignment - role assignment alert',
  Notification_Requestor_Admin_Eligibility: 'Eligible assignment - notice to the assigned user',
  Notification_Approver_Admin_Eligibility: 'Eligible assignment - request to approve a renewal or extension',
  Notification_Admin_Admin_Assignment: 'Active assignment - role assignment alert',
  Notification_Requestor_Admin_Assignment: 'Active assignment - notice to the assigned user',
  Notification_Approver_Admin_Assignment: 'Active assignment - request to approve a renewal or extension',
  Notification_Admin_EndUser_Assignment: 'Activation - role activation alert',
  Notification_Requestor_EndUser_Assignment: 'Activation - notice to the activated user',
  Notification_Approver_EndUser_Assignment: 'Activation - request to approve an activation',
};

const ENABLEMENT_WORDS = { MultiFactorAuthentication: 'MFA', Justification: 'justification', Ticketing: 'ticket information' };

/** Why the arguments cannot be used, or null. Checked before any request. */
function refusal(args) {
  const a = args || {};
  // An empty or blank role counts as left out: some engines fill every
  // optional string argument with "".
  const roleGiven = a.role !== undefined && a.role !== null && !(typeof a.role === 'string' && !a.role.trim());
  if (a.groupId !== undefined && a.groupId !== null && a.groupId !== '') {
    if (typeof a.groupId !== 'string' || !GUID_RE.test(a.groupId)) {
      return 'groupId must be the group\'s object id, a GUID. Look the group up with graph_read first.';
    }
    if (roleGiven) return 'Pass either role (a Microsoft Entra role) or groupId (PIM for Groups), not both.';
  }
  if (a.scope !== undefined && a.scope !== null && a.scope !== '') {
    if (typeof a.scope !== 'string' || !SCOPE_RE.test(a.scope)) {
      return 'scope must be an Azure subscription (/subscriptions/<id>), a resource group (/subscriptions/<id>/resourceGroups/<name>) or a management group (/providers/Microsoft.Management/managementGroups/<id>), with no trailing slash.';
    }
    if (a.groupId) return 'Pass either scope (Azure resource roles) or groupId (PIM for Groups), not both.';
  }
  if (roleGiven) {
    if (typeof a.role !== 'string' || a.role.length > ROLE_NAME_MAX) {
      return 'role must be a role name such as "Global Administrator" or its role definition id.';
    }
  }
  return null;
}

/** The assignments request for the Entra roles (optionally one role) or one group. */
function assignmentsQuery({ roleId, groupId } = {}) {
  let filter;
  if (groupId) {
    if (!GUID_RE.test(groupId)) throw new Error('groupId is not a GUID');
    filter = `scopeId eq '${groupId}' and scopeType eq 'Group'`;
  } else {
    filter = "scopeId eq '/' and scopeType eq 'DirectoryRole'";
    if (roleId) {
      if (!GUID_RE.test(roleId)) throw new Error('roleId is not a GUID');
      filter += ` and roleDefinitionId eq '${roleId}'`;
    }
  }
  return { path: ASSIGNMENTS_PATH, query: { $filter: filter, $expand: 'policy($expand=rules)' } };
}

/** An ISO 8601 duration (P180D, PT8H, PT1H30M) in words; anything else as given. */
function durationText(iso) {
  if (typeof iso !== 'string') return 'not set';
  const m = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(iso);
  if (!m || iso === 'P' || iso === 'PT') return iso;
  const units = ['year', 'month', 'week', 'day', 'hour', 'minute', 'second'];
  const parts = [];
  for (let i = 0; i < units.length; i++) {
    const n = m[i + 1];
    if (n !== undefined && Number(n) !== 0) parts.push(`${n} ${units[i]}${Number(n) === 1 ? '' : 's'}`);
  }
  return parts.length ? parts.join(' ') : iso;
}

function rulesById(rules) {
  const map = new Map();
  for (const r of Array.isArray(rules) ? rules : []) if (r && typeof r.id === 'string') map.set(r.id, r);
  return map;
}

/** The ids of the users and groups named as approvers in any of these policies. */
function approverIds(assignments) {
  const ids = new Set();
  for (const a of assignments || []) {
    const ap = rulesById(a && a.policy && a.policy.rules).get('Approval_EndUser_Assignment');
    const stages = ap && ap.setting && Array.isArray(ap.setting.approvalStages) ? ap.setting.approvalStages : [];
    for (const s of stages) {
      for (const subj of [...(s.primaryApprovers || []), ...(s.escalationApprovers || [])]) {
        const id = subj && (subj.userId || subj.groupId);
        if (typeof id === 'string' && GUID_RE.test(id)) ids.add(id.toLowerCase());
      }
    }
  }
  return [...ids];
}

function subjectText(subj, names) {
  if (!subj || typeof subj !== 'object') return 'unknown';
  // A manager approver names no object, only how far up the chain it goes.
  if (subj['@odata.type'] === '#microsoft.graph.requestorManager') {
    return `the requestor's manager${subj.managerLevel ? ' (level ' + subj.managerLevel + ')' : ''}`;
  }
  const id = subj.userId || subj.groupId;
  const kind = subj.groupId ? 'group' : subj.userId ? 'user' : String(subj['@odata.type'] || 'subject').replace('#microsoft.graph.', '');
  const name = (id && names && names.get(String(id).toLowerCase())) || subj.description;
  if (name && id) return `${name} (${kind} ${id})`;
  if (id) return `${kind} ${id}`;
  return name ? `${name} (${kind})` : kind;
}

function enabledText(rule) {
  const list = rule && Array.isArray(rule.enabledRules) ? rule.enabledRules : null;
  if (!list) return 'not returned';
  return list.length ? list.map((x) => ENABLEMENT_WORDS[x] || x).join(', ') : 'nothing';
}

function expiryText(rule) {
  if (!rule) return 'not returned';
  if (rule.isExpirationRequired === false) return 'may be permanent' + (rule.maximumDuration ? ` (otherwise up to ${durationText(rule.maximumDuration)})` : '');
  if (rule.isExpirationRequired !== true) return 'not returned';
  return `must expire, at most ${rule.maximumDuration ? durationText(rule.maximumDuration) : '(duration not returned)'}`;
}

/**
 * The settings of one policy as lines, without notifications. Two roles with
 * the same lines have the same settings, which is how the list view groups
 * them.
 */
function settingLines(rules, names) {
  const r = rulesById(rules);
  const lines = [];
  const act = r.get('Expiration_EndUser_Assignment');
  lines.push(`Activation maximum duration: ${act ? durationText(act.maximumDuration) : 'not returned'}`);
  lines.push(`On activation, require: ${enabledText(r.get('Enablement_EndUser_Assignment'))}`);
  const ctx = r.get('AuthenticationContext_EndUser_Assignment');
  if (ctx && ctx.isEnabled) lines.push(`On activation, require Conditional Access authentication context: ${ctx.claimValue || '(no value)'}`);
  const ap = r.get('Approval_EndUser_Assignment');
  const set = ap && ap.setting;
  if (!set) {
    lines.push('Approval to activate: not returned');
  } else if (!set.isApprovalRequired) {
    lines.push('Approval to activate: not required');
  } else {
    const stages = Array.isArray(set.approvalStages) ? set.approvalStages : [];
    lines.push(`Approval to activate: required (${set.approvalMode || 'mode not given'}, ${stages.length} stage${stages.length === 1 ? '' : 's'})`);
    stages.forEach((s, i) => {
      const who = (s.primaryApprovers || []).map((x) => subjectText(x, names));
      let line = `  Stage ${i + 1} approvers: ${who.length ? who.join('; ') : 'none named in the policy'}`;
      if (s.approvalStageTimeOutInDays) line += `; times out after ${s.approvalStageTimeOutInDays} day${s.approvalStageTimeOutInDays === 1 ? '' : 's'}`;
      if (s.isApproverJustificationRequired) line += '; approver must give a justification';
      if (s.isEscalationEnabled) {
        const esc = (s.escalationApprovers || []).map((x) => subjectText(x, names));
        line += `; escalates after ${typeof s.escalationTimeInMinutes === 'number' ? s.escalationTimeInMinutes + ' minutes' : '(time not returned)'} to ${esc.length ? esc.join('; ') : 'nobody named'}`;
      }
      lines.push(line);
    });
  }
  lines.push(`Eligible assignments: ${expiryText(r.get('Expiration_Admin_Eligibility'))}`);
  lines.push(`Active assignments: ${expiryText(r.get('Expiration_Admin_Assignment'))}`);
  lines.push(`On active assignment, require: ${enabledText(r.get('Enablement_Admin_Assignment'))}`);
  return lines;
}

/** The nine notification rules as lines. */
function notificationLines(rules) {
  const r = rulesById(rules);
  const lines = [];
  for (const [id, label] of Object.entries(NOTIFICATION_LABELS)) {
    const n = r.get(id);
    if (!n) { lines.push(`${label}: not returned`); continue; }
    const extra = Array.isArray(n.notificationRecipients) ? n.notificationRecipients.filter((x) => typeof x === 'string' && x) : [];
    // A field Graph left out is said to be missing, never filled in with the
    // portal's default: this is read as the tenant's configuration.
    const LEVELS = { All: 'all emails', Critical: 'critical emails only', None: 'none' };
    let line = `${label}: ${LEVELS[n.notificationLevel] || (n.notificationLevel ? String(n.notificationLevel) : 'level not returned')}`;
    line += n.isDefaultRecipientsEnabled === true ? ', default recipients on' : n.isDefaultRecipientsEnabled === false ? ', default recipients off' : ', default recipients not returned';
    if (extra.length) line += `, also to ${extra.join(', ')}`;
    lines.push(line);
  }
  return lines;
}

function lastChanged(policy) {
  if (!policy || !policy.lastModifiedDateTime) return null;
  const by = policy.lastModifiedBy && (policy.lastModifiedBy.displayName || policy.lastModifiedBy.id);
  return `Last changed: ${policy.lastModifiedDateTime}${by ? ' by ' + by : ''}`;
}

function cap(text) {
  if (text.length <= TEXT_MAX) return text;
  return text.slice(0, TEXT_MAX) + '\n[cut: ask for one role to see the rest]';
}

/** Full detail for one or a few assignments: settings, notifications, last change. */
function formatDetail(title, blocks, names) {
  const out = [title];
  for (const b of blocks) {
    out.push('', `== ${b.label} ==`);
    const pol = b.assignment && b.assignment.policy;
    if (!pol || !Array.isArray(pol.rules)) { out.push('No policy came back for this role.'); continue; }
    out.push(...settingLines(pol.rules, names));
    out.push('Notifications:', ...notificationLines(pol.rules).map((l) => '  ' + l));
    const lc = lastChanged(pol);
    if (lc) out.push(lc);
  }
  return cap(out.join('\n'));
}

/**
 * Every role read, grouped by identical settings: the Entra roles, or the
 * Azure roles at one scope. `what` names them in the first line and `after`
 * is added to it (the ARM read says its settings are the effective ones).
 */
function formatGrouped(assignments, roleNames, names, truncated, what = 'Microsoft Entra roles', after = '') {
  const groups = new Map();
  let missing = 0;
  for (const a of assignments) {
    const pol = a && a.policy;
    if (!pol || !Array.isArray(pol.rules)) { missing++; continue; }
    const lines = settingLines(pol.rules, names);
    const key = lines.join('\n');
    if (!groups.has(key)) groups.set(key, { lines, roles: [] });
    groups.get(key).roles.push(roleNames.get(String(a.roleDefinitionId).toLowerCase()) || `role ${a.roleDefinitionId}`);
  }
  const sorted = [...groups.values()].sort((x, y) => y.roles.length - x.roles.length);
  const out = [`PIM settings for ${assignments.length - missing} ${what}, grouped by identical settings.${after} Notifications are not shown here; name one role to see them.`];
  if (truncated) out.push('NOTE: The service stopped handing out pages, so this is NOT every role.');
  if (missing) out.push(`${missing} role${missing === 1 ? '' : 's'} came back with no policy.`);
  sorted.forEach((g, i) => {
    out.push('', `== Settings ${i + 1}: ${g.roles.length} role${g.roles.length === 1 ? '' : 's'} ==`);
    out.push('Roles: ' + g.roles.sort((x, y) => x.localeCompare(y)).join(', '));
    out.push(...g.lines);
  });
  return cap(out.join('\n'));
}

/** A permission note for a 403, naming the scope this read needs. */
function forbiddenNote(groupId) {
  const scope = groupId ? 'RoleManagementPolicy.Read.AzureADGroup' : 'RoleManagementPolicy.Read.Directory';
  return `This read needs the delegated Graph permission ${scope}, and the signed-in account needs a role that may read PIM settings (Global Reader, Security Reader, Security Operator, Security Administrator or Privileged Role Administrator). If the error is a missing permission rather than a missing role, graph_elevate with scope ${scope} adds it; then call pim_role_settings again.`;
}

/**
 * ARM rules in Graph's shape, so one formatter reads both. The rule ids and
 * the setting names are the same; an approver is { id, description,
 * userType } instead of a typed subject with userId or groupId.
 */
function armRules(rules) {
  const subject = (x) => {
    if (!x || typeof x !== 'object') return x;
    const type = String(x.userType || '');
    if (type === 'User') return { userId: x.id, description: x.description };
    if (type === 'Group') return { groupId: x.id, description: x.description };
    return { '@odata.type': type || 'subject', description: x.description };
  };
  return (Array.isArray(rules) ? rules : []).map((r) => {
    if (!r || r.id !== 'Approval_EndUser_Assignment' || !r.setting) return r;
    const stages = Array.isArray(r.setting.approvalStages) ? r.setting.approvalStages : [];
    return {
      ...r,
      setting: {
        ...r.setting,
        approvalStages: stages.map((st) => ({
          ...st,
          primaryApprovers: (st && Array.isArray(st.primaryApprovers) ? st.primaryApprovers : []).map(subject),
          escalationApprovers: (st && Array.isArray(st.escalationApprovers) ? st.escalationApprovers : []).map(subject),
        })),
      },
    };
  });
}

/**
 * Every page of an ARM list. `getOne(pathOrUrl)` is one GET; a next link goes
 * back through it as an absolute URL, so the client's same-origin check still
 * holds. Stops after ARM_PAGES_MAX pages with truncated set; a failed page
 * fails the whole walk, because a list with a hole must not pass for whole.
 */
async function armAll(getOne, path) {
  const first = await getOne(path);
  if (!first || !first.ok || !first.json || !Array.isArray(first.json.value)) return first;
  const value = first.json.value.slice();
  let next = first.json.nextLink;
  let pages = 1;
  while (next) {
    if (pages >= ARM_PAGES_MAX) return { ...first, json: { value, truncated: true } };
    const page = await getOne(String(next));
    pages += 1;
    if (!page || !page.ok) return page;
    if (!page.json || !Array.isArray(page.json.value)) {
      return { ...page, ok: false, json: { error: { code: 'BadPage', message: `Page ${pages} of the list carried no value array.` } } };
    }
    for (const row of page.json.value) value.push(row);
    next = page.json.nextLink;
  }
  return { ...first, json: { value, truncated: false } };
}

const lastSegment = (id) => (typeof id === 'string' ? id.slice(id.lastIndexOf('/') + 1) : '');

/** Azure resource roles at one scope, through ARM. */
async function runArm(a, getArm) {
  if (typeof getArm !== 'function') return { error: 'Azure resource roles cannot be read from this profile.' };
  const scope = a.scope;
  const role = typeof a.role === 'string' ? a.role.trim() : '';
  const res = await armAll(getArm, scope + ARM_ASSIGNMENTS);
  if (!res || !res.ok) {
    return { failed: res, note: res && res.status === 403
      ? 'Reading PIM settings for Azure resource roles needs an Azure role on that scope that may read its role management policies. graph_elevate does not help here: it adds Microsoft Graph permissions, and this read goes to Azure Resource Manager.'
      : '' };
  }
  const list = Array.isArray(res.json.value) ? res.json.value : [];
  // effectiveRules is on every assignment in the documented samples. Should a
  // row come without it, the scope's policies are listed once (documented as
  // list-for-scope) and that row's policy is read from there, so a missing
  // field never reads as "this role has no settings".
  let policies = null;
  if (list.some((row) => !Array.isArray(row && row.properties && row.properties.effectiveRules))) {
    const pol = await armAll(getArm, scope + ARM_POLICIES);
    policies = new Map();
    if (pol && pol.ok) {
      for (const x of Array.isArray(pol.json && pol.json.value) ? pol.json.value : []) {
        const xp = (x && x.properties) || {};
        const r = Array.isArray(xp.effectiveRules) ? xp.effectiveRules : Array.isArray(xp.rules) ? xp.rules : null;
        if (r && typeof x.id === 'string') policies.set(x.id.toLowerCase(), { rules: r, xp });
        if (r && typeof x.name === 'string') policies.set(x.name.toLowerCase(), { rules: r, xp });
      }
    }
  }
  const roleNames = new Map();
  let scopeName = '';
  const rows = list.map((row, i) => {
    const p = (row && row.properties) || {};
    const pap = p.policyAssignmentProperties || {};
    // A row with no role definition id gets a key of its own, so two of them
    // never share a name or a group.
    const id = lastSegment(p.roleDefinitionId).toLowerCase() || `(id not returned, row ${i + 1})`;
    if (pap.roleDefinition && typeof pap.roleDefinition.displayName === 'string') roleNames.set(id, pap.roleDefinition.displayName);
    if (!scopeName && pap.scope && typeof pap.scope.displayName === 'string') scopeName = pap.scope.displayName;
    const pol = pap.policy || {};
    let ruleList = Array.isArray(p.effectiveRules) ? p.effectiveRules : null;
    if (!ruleList && policies && typeof p.policyId === 'string') {
      const hit = policies.get(p.policyId.toLowerCase()) || policies.get(lastSegment(p.policyId).toLowerCase());
      if (hit) ruleList = hit.rules;
    }
    return {
      roleDefinitionId: id,
      policy: ruleList
        ? { rules: armRules(ruleList), lastModifiedDateTime: pol.lastModifiedDateTime, lastModifiedBy: pol.lastModifiedBy }
        : null,
    };
  });
  const where = scopeName ? `${scopeName} (${scope})` : scope;
  if (!rows.length) return { text: `No PIM policies came back for ${scope}. The scope may be wrong, or PIM may not manage roles there.` };
  const partial = res.json.truncated ? '\nNOTE: ARM stopped handing out pages, so this is NOT every role.' : '';
  if (role) {
    // A full role definition id (as azure_read shows it) is matched by its
    // last segment, the GUID.
    const want = (/\/roledefinitions\//i.test(role) ? lastSegment(role) : role).toLowerCase();
    const hit = rows.filter((r) => r.roleDefinitionId === want || (roleNames.get(r.roleDefinitionId) || '').toLowerCase() === want);
    if (!hit.length) {
      const near = [...new Set(rows.map((r) => roleNames.get(r.roleDefinitionId)).filter((n) => n && n.toLowerCase().includes(want)))].sort().slice(0, 10);
      return { error: (res.json.truncated
        ? `"${role}" is not among the roles read at ${scope}, but ARM stopped handing out pages, so the list is partial.`
        : `No Azure role named "${role}" has PIM settings at ${scope}.`) + (near.length ? ` Close matches: ${near.join(', ')}.` : '') };
    }
    const blocks = hit.map((r) => ({ label: `${roleNames.get(r.roleDefinitionId) || 'role ' + r.roleDefinitionId} (${r.roleDefinitionId})`, assignment: r }));
    return { text: formatDetail(`PIM settings for the Azure role ${roleNames.get(hit[0].roleDefinitionId) || role} at ${where}. These are the effective settings at this scope.`, blocks, new Map()) + partial };
  }
  return { text: formatGrouped(rows, roleNames, new Map(), !!res.json.truncated, `Azure roles at ${where}`, ' These are the effective settings at this scope.') };
}

/**
 * Run the read. `get(path, query, all)` performs one Graph GET (or, with all,
 * every page of a collection); `getArm(pathOrUrl)` performs one ARM GET and
 * is used only when `scope` is given, for Azure resource roles. Both return
 * { ok, status, json }. Returns { text } on success, { error } for a refusal
 * before or between reads, or { failed, note } carrying the Graph or ARM
 * response that failed.
 */
async function run(args, get, getArm) {
  const why = refusal(args);
  if (why) return { error: why };
  const a = args || {};
  if (a.scope) return runArm(a, getArm);
  const groupId = a.groupId ? a.groupId : null;
  const role = typeof a.role === 'string' ? a.role.trim() : '';

  const lookUpApprovers = async (assignments) => {
    const names = new Map();
    for (const id of approverIds(assignments).slice(0, APPROVER_LOOKUPS_MAX)) {
      const res = await get(`/directoryObjects/${id}`, { $select: 'displayName' }, false);
      if (res && res.ok && res.json && typeof res.json.displayName === 'string') names.set(id, res.json.displayName);
    }
    return names;
  };

  if (groupId) {
    const q = assignmentsQuery({ groupId });
    const res = await get(q.path, q.query, true);
    if (!res || !res.ok) return { failed: res, note: res && res.status === 403 ? forbiddenNote(groupId) : '' };
    const rows = Array.isArray(res.json && res.json.value) ? res.json.value : [];
    if (!rows.length) return { text: `No PIM for Groups policies came back for group ${groupId}. The group may not be onboarded to PIM for Groups, or the id may be wrong.` };
    const g = await get(`/groups/${groupId}`, { $select: 'displayName' }, false);
    const gName = g && g.ok && g.json && typeof g.json.displayName === 'string' ? g.json.displayName : null;
    const names = await lookUpApprovers(rows);
    const order = { member: 0, owner: 1 };
    const blocks = rows
      .slice()
      .sort((x, y) => (order[x.roleDefinitionId] ?? 9) - (order[y.roleDefinitionId] ?? 9))
      .map((r) => ({ label: r.roleDefinitionId === 'owner' ? 'Owner' : r.roleDefinitionId === 'member' ? 'Member' : String(r.roleDefinitionId), assignment: r }));
    return { text: formatDetail(`PIM for Groups settings for ${gName ? gName + ' (' + groupId + ')' : 'group ' + groupId}.`, blocks, names) };
  }

  // The role names, for matching a name and for labelling every role. Only
  // matching a name NEEDS them: when the read fails, roles are labelled by id
  // and the settings still come back, with a note saying why.
  const defs = await get(ROLE_DEFS_PATH, { $select: 'id,displayName' }, true);
  const roleNames = new Map();
  for (const d of defs && defs.ok && Array.isArray(defs.json && defs.json.value) ? defs.json.value : []) {
    if (d && typeof d.id === 'string' && typeof d.displayName === 'string') roleNames.set(d.id.toLowerCase(), d.displayName);
  }
  const namesPartial = !!(defs && defs.ok && defs.json && defs.json.truncated);
  const namesNote = !defs || !defs.ok
    ? `NOTE: The role names could not be read (HTTP ${defs ? defs.status : 0}), so roles are shown by role definition id.`
    : namesPartial ? 'NOTE: Graph stopped handing out pages of role names, so some roles are shown by role definition id.' : '';
  const withNote = (text) => (namesNote ? namesNote + '\n' + text : text);

  let roleId = null;
  if (role) {
    if (GUID_RE.test(role)) {
      roleId = role;
    } else if (!defs || !defs.ok) {
      return { failed: defs, note: 'The role names could not be read, so a role cannot be found by name. Pass its role definition id instead, or call pim_role_settings with no role.' };
    } else {
      const want = role.toLowerCase();
      const exact = [...roleNames].filter(([, n]) => n.toLowerCase() === want);
      if (exact.length !== 1) {
        const near = [...roleNames.values()].filter((n) => n.toLowerCase().includes(want)).sort().slice(0, 10);
        return { error: exact.length > 1
          ? `More than one role is named "${role}". Pass its role definition id instead: ${exact.map(([id]) => id).join(', ')}.`
          : namesPartial
            ? `"${role}" is not among the role names read, but Graph stopped handing out pages of them, so the list is partial. Pass the role definition id instead.`
            : `No Microsoft Entra role is named "${role}".` + (near.length ? ` Close matches: ${near.join(', ')}.` : ' Call pim_role_settings with no role to list them all.') };
      }
      roleId = exact[0][0];
    }
  }

  const q = assignmentsQuery({ roleId });
  const res = await get(q.path, q.query, true);
  if (!res || !res.ok) return { failed: res, note: res && res.status === 403 ? forbiddenNote(null) : '' };
  const rows = Array.isArray(res.json && res.json.value) ? res.json.value : [];
  if (roleId) {
    if (!rows.length) return { text: `No PIM policy came back for role ${roleId}. Check the id with graph_read on ${ROLE_DEFS_PATH}.` };
    const names = await lookUpApprovers(rows);
    const label = roleNames.get(roleId.toLowerCase()) || `role ${roleId}`;
    return { text: withNote(formatDetail(`PIM settings for the Microsoft Entra role ${label}.`, rows.map((r) => ({ label: `${label} (${r.roleDefinitionId})`, assignment: r })), names)) };
  }
  const names = await lookUpApprovers(rows);
  return { text: withNote(formatGrouped(rows, roleNames, names, !!(res.json && res.json.truncated))) };
}

module.exports = {
  run, refusal, armRules, armAll, SCOPE_RE, ARM_API_VERSION, ARM_PAGES_MAX, assignmentsQuery, durationText, settingLines, notificationLines, approverIds,
  GUID_RE, TEXT_MAX, APPROVER_LOOKUPS_MAX, NOTIFICATION_LABELS,
};
