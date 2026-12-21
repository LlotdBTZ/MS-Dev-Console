// pim_role_settings: PIM role settings in one read (src/pim-settings.js). Before
// it, agents drove the PIM blades in the portal to answer "what does activating
// this role require?". The rule shapes below follow Microsoft Learn's v1.0
// resource pages; the tenant data is invented.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const pim = require('../../src/pim-settings');
const { Assistant, toolAnnotations } = require('../../src/assistant');

const GA = '62e90394-69f5-4237-9190-012177145e10';
const GR = 'f2ef992c-3afb-46b9-b7cf-a126ee74c451';
const SR = '5d6b6bb7-de71-4623-b4af-96380a352509';
const APPROVER = '11111111-2222-4333-8444-555555555555';
const GROUP = '22222222-3333-4444-8555-666666666666';

const T = (t) => '#microsoft.graph.unifiedRoleManagementPolicy' + t + 'Rule';
function rules({ hours = 'PT8H', enabled = ['MultiFactorAuthentication', 'Justification'], approval = false, eligibleForever = true } = {}) {
  const notif = Object.keys(pim.NOTIFICATION_LABELS).map((id) => ({
    '@odata.type': T('Notification'), id, notificationType: 'Email', recipientType: 'Admin',
    notificationLevel: 'All', isDefaultRecipientsEnabled: true,
    notificationRecipients: id === 'Notification_Admin_EndUser_Assignment' ? ['secops@contoso.com'] : [],
  }));
  return [
    { '@odata.type': T('Expiration'), id: 'Expiration_EndUser_Assignment', isExpirationRequired: true, maximumDuration: hours },
    { '@odata.type': T('Enablement'), id: 'Enablement_EndUser_Assignment', enabledRules: enabled },
    { '@odata.type': T('AuthenticationContext'), id: 'AuthenticationContext_EndUser_Assignment', isEnabled: false, claimValue: '' },
    { '@odata.type': T('Approval'), id: 'Approval_EndUser_Assignment', setting: approval
      ? { isApprovalRequired: true, approvalMode: 'SingleStage', approvalStages: [{ approvalStageTimeOutInDays: 1, isApproverJustificationRequired: true, isEscalationEnabled: false, primaryApprovers: [{ '@odata.type': '#microsoft.graph.singleUser', userId: APPROVER }], escalationApprovers: [] }] }
      : { isApprovalRequired: false, approvalMode: 'NoApproval', approvalStages: [] } },
    { '@odata.type': T('Expiration'), id: 'Expiration_Admin_Eligibility', isExpirationRequired: !eligibleForever, maximumDuration: 'P365D' },
    { '@odata.type': T('Expiration'), id: 'Expiration_Admin_Assignment', isExpirationRequired: true, maximumDuration: 'P180D' },
    { '@odata.type': T('Enablement'), id: 'Enablement_Admin_Assignment', enabledRules: ['Justification'] },
    ...notif,
  ];
}
const assignment = (roleDefinitionId, r, extra = {}) => ({ id: 'p_' + roleDefinitionId, policyId: 'p', roleDefinitionId, scopeId: '/', scopeType: 'DirectoryRole', policy: { id: 'p', rules: r, ...extra } });

// A fake Graph: answers by path, records every call.
function fakeGraph(overrides = {}) {
  const calls = [];
  const get = async (p, query, all) => {
    calls.push({ p, query, all });
    if (overrides[p]) return overrides[p](query);
    if (p === '/roleManagement/directory/roleDefinitions') {
      return { ok: true, status: 200, json: { value: [{ id: GA, displayName: 'Global Administrator' }, { id: GR, displayName: 'Global Reader' }, { id: SR, displayName: 'Security Reader' }] } };
    }
    if (p === '/policies/roleManagementPolicyAssignments') {
      const f = query.$filter;
      if (f.includes(`roleDefinitionId eq '${GA}'`)) {
        return { ok: true, status: 200, json: { value: [assignment(GA, rules({ hours: 'PT2H', approval: true, eligibleForever: false }), { lastModifiedDateTime: '2026-11-01T10:00:00Z', lastModifiedBy: { displayName: 'Admin One' } })] } };
      }
      return { ok: true, status: 200, json: { value: [assignment(GA, rules({ hours: 'PT2H', approval: true })), assignment(GR, rules()), assignment(SR, rules())] } };
    }
    if (p === `/directoryObjects/${APPROVER}`) return { ok: true, status: 200, json: { displayName: 'Approver Person' } };
    return { ok: false, status: 404, json: { error: { code: 'NotFound' } } };
  };
  return { get, calls };
}

test('refusal: groupId must be a GUID and not come with role; role must be a short string', () => {
  for (const bad of ['contoso-admins', GROUP + "' or 1 eq 1", '../x', 42]) {
    assert.match(String(pim.refusal({ groupId: bad })), /GUID/, String(bad));
  }
  assert.match(String(pim.refusal({ groupId: GROUP, role: 'Global Administrator' })), /not both/);
  assert.match(String(pim.refusal({ role: 'x'.repeat(300) })), /role must be/);
  assert.equal(pim.refusal({}), null);
  assert.equal(pim.refusal({ role: 'Global Administrator' }), null);
  assert.equal(pim.refusal({ groupId: GROUP }), null);
});

test('assignmentsQuery: documented filter and expand, and only a GUID ever reaches the filter', () => {
  assert.deepEqual(pim.assignmentsQuery(), {
    path: '/policies/roleManagementPolicyAssignments',
    query: { $filter: "scopeId eq '/' and scopeType eq 'DirectoryRole'", $expand: 'policy($expand=rules)' },
  });
  assert.equal(pim.assignmentsQuery({ roleId: GA }).query.$filter, `scopeId eq '/' and scopeType eq 'DirectoryRole' and roleDefinitionId eq '${GA}'`);
  assert.equal(pim.assignmentsQuery({ groupId: GROUP }).query.$filter, `scopeId eq '${GROUP}' and scopeType eq 'Group'`);
  assert.throws(() => pim.assignmentsQuery({ roleId: "x' or true" }));
  assert.throws(() => pim.assignmentsQuery({ groupId: 'x' }));
});

test('durationText reads ISO 8601 durations and passes anything else through', () => {
  assert.equal(pim.durationText('PT8H'), '8 hours');
  assert.equal(pim.durationText('PT1H30M'), '1 hour 30 minutes');
  assert.equal(pim.durationText('P180D'), '180 days');
  assert.equal(pim.durationText('P1Y'), '1 year');
  assert.equal(pim.durationText('weird'), 'weird');
  assert.equal(pim.durationText(null), 'not set');
});

test('no arguments: every Entra role, grouped by identical settings', async () => {
  const g = fakeGraph();
  const out = await pim.run({}, g.get);
  assert.ok(out.text, JSON.stringify(out));
  assert.match(out.text, /PIM settings for 3 Microsoft Entra roles/);
  // Global Reader and Security Reader share settings; GA is alone, so the
  // larger group comes first.
  assert.match(out.text, /== Settings 1: 2 roles ==\nRoles: Global Reader, Security Reader\nActivation maximum duration: 8 hours\nOn activation, require: MFA, justification/);
  assert.match(out.text, /== Settings 2: 1 role ==\nRoles: Global Administrator\nActivation maximum duration: 2 hours/);
  assert.match(out.text, /Stage 1 approvers: Approver Person \(user 11111111/);
  assert.match(out.text, /Eligible assignments: may be permanent/);
  assert.match(out.text, /Active assignments: must expire, at most 180 days/);
  assert.doesNotMatch(out.text, /secops@contoso\.com/, 'notifications only in the one-role view');
  // Every request is a GET through get(); nothing else is called.
  assert.deepEqual(g.calls.map((c) => c.p), ['/roleManagement/directory/roleDefinitions', '/policies/roleManagementPolicyAssignments', `/directoryObjects/${APPROVER}`]);
});

test('a role by name: matched against Graph\'s names, then shown in full', async () => {
  const g = fakeGraph();
  const out = await pim.run({ role: 'global administrator' }, g.get);
  assert.match(out.text, /PIM settings for the Microsoft Entra role Global Administrator\./);
  assert.match(out.text, /Approval to activate: required \(SingleStage, 1 stage\)/);
  assert.match(out.text, /times out after 1 day; approver must give a justification/);
  assert.match(out.text, /Eligible assignments: must expire, at most 365 days/);
  assert.match(out.text, /Activation - role activation alert: all emails, default recipients on, also to secops@contoso\.com/);
  assert.match(out.text, /Last changed: 2026-11-01T10:00:00Z by Admin One/);
  const sent = g.calls.find((c) => c.p === '/policies/roleManagementPolicyAssignments');
  assert.match(sent.query.$filter, new RegExp(`roleDefinitionId eq '${GA}'$`));
});

test('an unknown role name is refused with close matches, and no policy is read', async () => {
  const g = fakeGraph();
  const out = await pim.run({ role: 'Global' }, g.get);
  assert.match(out.error, /No Microsoft Entra role is named "Global"\. Close matches: Global Administrator, Global Reader\./);
  assert.equal(g.calls.some((c) => c.p === '/policies/roleManagementPolicyAssignments'), false);
});

test('a 403 comes back as the failed response with the scope to elevate', async () => {
  const g = fakeGraph({ '/policies/roleManagementPolicyAssignments': () => ({ ok: false, status: 403, json: { error: { code: 'Authorization_RequestDenied' } } }) });
  const out = await pim.run({}, g.get);
  assert.equal(out.failed.status, 403);
  assert.match(out.note, /RoleManagementPolicy\.Read\.Directory/);
  const grp = fakeGraph({ '/policies/roleManagementPolicyAssignments': () => ({ ok: false, status: 403, json: {} }) });
  assert.match((await pim.run({ groupId: GROUP }, grp.get)).note, /RoleManagementPolicy\.Read\.AzureADGroup/);
});

test('PIM for Groups: member then owner, with the group name', async () => {
  const g = fakeGraph({
    '/policies/roleManagementPolicyAssignments': () => ({ ok: true, status: 200, json: { value: [
      { ...assignment('owner', rules({ hours: 'PT1H' })), scopeId: GROUP, scopeType: 'Group' },
      { ...assignment('member', rules({ hours: 'PT4H' })), scopeId: GROUP, scopeType: 'Group' },
    ] } }),
    [`/groups/${GROUP}`]: () => ({ ok: true, status: 200, json: { displayName: 'Contoso Admins' } }),
  });
  const out = await pim.run({ groupId: GROUP }, g.get);
  assert.match(out.text, /PIM for Groups settings for Contoso Admins/);
  assert.match(out.text, /== Member ==\nActivation maximum duration: 4 hours[\s\S]*== Owner ==\nActivation maximum duration: 1 hour/);
  assert.equal(g.calls.some((c) => c.p === '/roleManagement/directory/roleDefinitions'), false);
});

test('approver ids from Graph are looked up only when they are GUIDs, and at most a few', () => {
  const stage = (ids) => ({ primaryApprovers: ids.map((userId) => ({ userId })) });
  const a = { policy: { rules: [{ id: 'Approval_EndUser_Assignment', setting: { approvalStages: [stage([APPROVER, '../../me', APPROVER.toUpperCase()])] } }] } };
  assert.deepEqual(pim.approverIds([a]), [APPROVER]);
});

// The tool as a tenant agent has it, with the Graph client stubbed.
function pimTool(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-pim-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profile = { id: 'p-tenant', name: 'tenant', cloud: 'commercial', tenant: 'contoso', workspace: path.join(dir, 'ws') };
  fs.mkdirSync(profile.workspace, { recursive: true });
  const store = { data: { profiles: [profile], activeCloud: 'commercial', mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  const a = new Assistant({ store, dataDir: dir, userDataDir: dir, cloudName: (c) => c });
  const g = fakeGraph();
  const methods = [];
  a.graph = {
    request: async (_p, method, p, opts) => { methods.push(method); return g.get(p, opts.query, false); },
    requestAll: async (_p, p, opts) => { methods.push('GET*'); return g.get(p, opts.query, true); },
  };
  const tool = (name, description, inputSchema, handler) => ({ name, description, inputSchema, handler });
  const tools = a._buildServer(profile, { tool, createSdkMcpServer: (cfg) => cfg }, 'approve', { left: 5 }, false, 'claude').tools;
  return { a, profile, pt: tools.find((x) => x.name === 'pim_role_settings'), methods };
}

test('the tool reads only with GET and returns the grouped text', async (t) => {
  const { pt, methods } = pimTool(t);
  const out = await pt.handler({});
  assert.notEqual(out.isError, true);
  assert.match(out.content[0].text, /PIM settings for 3 Microsoft Entra roles/);
  assert.ok(methods.every((m) => m === 'GET' || m === 'GET*'), methods.join(','));
  const bad = await pt.handler({ groupId: 'not-a-guid' });
  assert.equal(bad.isError, true);
});

test('pim_role_settings is a read that reaches outside, and a background run may call it', async (t) => {
  assert.deepEqual(toolAnnotations('pim_role_settings'), { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
  const { a, profile } = pimTool(t);
  const handlers = { onApprovalRequest: (d) => setImmediate(() => a.resolveApproval(d.id, false)), onText() {}, onTool() {}, onStatus() {} };
  const gate = a._canUseTool(profile, handlers, 'approve', new Set(), true, 'claude');
  const r = await gate('mcp__cockpit__pim_role_settings', { role: 'Global Administrator' }, { toolUseID: 't1' });
  assert.equal(r.behavior, 'allow');
});

// Code review follow-ups (2026-12-15).
test('an empty or blank role counts as left out', async () => {
  assert.equal(pim.refusal({ role: '' }), null);
  assert.equal(pim.refusal({ role: '   ', groupId: GROUP }), null);
  const out = await pim.run({ role: '' }, fakeGraph().get);
  assert.match(out.text, /PIM settings for 3 Microsoft Entra roles/);
});

test('when role names cannot be read, settings still come back labelled by id', async () => {
  const g = fakeGraph({ '/roleManagement/directory/roleDefinitions': () => ({ ok: false, status: 403, json: {} }) });
  const all = await pim.run({}, g.get);
  assert.match(all.text, /^NOTE: The role names could not be read \(HTTP 403\)/);
  assert.match(all.text, new RegExp(`Roles: role ${GA}`));
  const byId = await pim.run({ role: GA }, g.get);
  assert.match(byId.text, /PIM settings for the Microsoft Entra role role 62e90394/);
  const byName = await pim.run({ role: 'Global Administrator' }, g.get);
  assert.equal(byName.failed.status, 403);
  assert.match(byName.note, /role definition id/);
});

test('a partial list of role names never says a role does not exist', async () => {
  const g = fakeGraph({ '/roleManagement/directory/roleDefinitions': () => ({ ok: true, status: 200, json: { value: [{ id: GR, displayName: 'Global Reader' }], truncated: true } }) });
  const out = await pim.run({ role: 'Global Administrator' }, g.get);
  assert.match(out.error, /list is partial/);
});

test('fields Graph left out are reported as missing, not filled in', () => {
  const lines = pim.settingLines([
    { id: 'Expiration_Admin_Assignment', isExpirationRequired: true },
    { id: 'Approval_EndUser_Assignment', setting: { isApprovalRequired: true, approvalMode: 'SingleStage', approvalStages: [{ isEscalationEnabled: true, primaryApprovers: [{ '@odata.type': '#microsoft.graph.requestorManager', managerLevel: 1 }] }] } },
  ]).join('\n');
  assert.match(lines, /Active assignments: must expire, at most \(duration not returned\)/);
  assert.match(lines, /escalates after \(time not returned\)/);
  assert.match(lines, /Stage 1 approvers: the requestor's manager \(level 1\)/);
  assert.match(lines, /Eligible assignments: not returned/);
  const n = pim.notificationLines([{ id: 'Notification_Admin_EndUser_Assignment' }]).join('\n');
  assert.match(n, /Activation - role activation alert: level not returned, default recipients not returned/);
});

test('a 403 for a lost role gets no graph_elevate advice', async (t) => {
  const { a, pt } = pimTool(t);
  a.graph.requestAll = async () => ({ ok: false, status: 403, json: { error: { code: 'Authorization_RequestDenied', message: 'x' } } });
  const signin = require('../../src/signin');
  const real = signin.roleLoss;
  t.after(() => { signin.roleLoss = real; });
  signin.roleLoss = () => 'role';
  const lost = await pt.handler({ groupId: GROUP });
  assert.doesNotMatch(lost.content[0].text, /RoleManagementPolicy\.Read\.AzureADGroup/);
  signin.roleLoss = () => null;
  const consent = await pt.handler({ groupId: GROUP });
  assert.match(consent.content[0].text, /RoleManagementPolicy\.Read\.AzureADGroup/);
});

// Azure resource roles through ARM (scope). Shapes follow the samples on
// learn.microsoft.com/rest/api/authorization/role-management-policy-assignments/list-for-scope.
const SUB = '/subscriptions/0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const OWNER = '8e3af657-a8ff-443c-a75c-2fe8c4bcb635';
const READER = 'acdd72a7-3385-48ef-bd42-f606fba81ae7';
const CONTRIB = 'b24988ac-6180-42a0-ab88-20f7382dd24c';
function armRow(roleGuid, roleName, { hours = 'PT8H', approver } = {}) {
  const r = rules({ hours, approval: !!approver });
  if (approver) {
    const ap = r.find((x) => x.id === 'Approval_EndUser_Assignment');
    ap.setting.approvalStages[0].primaryApprovers = [{ id: approver, description: 'Platform Admins', isBackup: false, userType: 'Group' }];
  }
  return {
    name: 'pol_' + roleGuid,
    properties: {
      scope: SUB,
      roleDefinitionId: `${SUB}/providers/Microsoft.Authorization/roleDefinitions/${roleGuid}`,
      policyId: `${SUB}/providers/Microsoft.Authorization/roleManagementPolicies/pol`,
      effectiveRules: r.map(({ '@odata.type': _t, ...rest }) => ({ ...rest, ruleType: 'RoleManagementPolicy' + (rest.id.split('_')[0]) + 'Rule' })),
      policyAssignmentProperties: {
        scope: { id: SUB, displayName: 'Contoso Production', type: 'subscription' },
        roleDefinition: { id: roleGuid, displayName: roleName, type: 'BuiltInRole' },
        policy: { id: 'pol', lastModifiedBy: { displayName: 'Admin Two' }, lastModifiedDateTime: '2026-10-01T00:00:00Z' },
      },
    },
  };
}
function fakeArm(pages) {
  const calls = [];
  const getArm = async (p) => {
    calls.push(p);
    const i = calls.length - 1;
    return pages[i] || { ok: false, status: 500, json: {} };
  };
  return { getArm, calls };
}

test('scope: held to a subscription, resource group or management group', () => {
  for (const ok of [SUB, SUB + '/resourceGroups/rg-app.prod(1)', '/providers/Microsoft.Management/managementGroups/contoso-root']) {
    assert.equal(pim.refusal({ scope: ok }), null, ok);
  }
  for (const bad of [SUB + '/', SUB + '/resourceGroups/..', SUB + '/resourceGroups/a/b', SUB + '/resourceGroups/rg?x=1', SUB + '/resourceGroups/rg%2F..',
    '/subscriptions/x', 'subscriptions/' + SUB.split('/')[2], SUB + '/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm', 'https://evil.example' + SUB]) {
    assert.match(String(pim.refusal({ scope: bad })), /scope must be/, bad);
  }
  assert.match(String(pim.refusal({ scope: SUB, groupId: GROUP })), /not both/);
});

test('scope alone: every Azure role there, grouped, from one ARM list followed by nextLink', async () => {
  const { getArm, calls } = fakeArm([
    { ok: true, status: 200, json: { value: [armRow(OWNER, 'Owner', { hours: 'PT1H', approver: APPROVER })], nextLink: 'https://management.azure.com/next?page=2' } },
    { ok: true, status: 200, json: { value: [armRow(READER, 'Reader'), armRow(CONTRIB, 'Contributor')] } },
  ]);
  const out = await pim.run({ scope: SUB }, null, getArm);
  assert.deepEqual(calls, [SUB + '/providers/Microsoft.Authorization/roleManagementPolicyAssignments', 'https://management.azure.com/next?page=2']);
  assert.match(out.text, /PIM settings for 3 Azure roles at Contoso Production \(\/subscriptions\/0a1b2c3d[^)]*\), grouped by identical settings\. These are the effective settings at this scope\./);
  assert.match(out.text, /== Settings 1: 2 roles ==\nRoles: Contributor, Reader\nActivation maximum duration: 8 hours/);
  assert.match(out.text, /Roles: Owner\nActivation maximum duration: 1 hour[\s\S]*Stage 1 approvers: Platform Admins \(group 11111111/);
});

test('scope with a role: picked from the list by name or id, shown in full', async () => {
  const pages = () => [{ ok: true, status: 200, json: { value: [armRow(OWNER, 'Owner', { hours: 'PT1H' }), armRow(READER, 'Reader')] } }];
  const byName = await pim.run({ scope: SUB, role: 'owner' }, null, fakeArm(pages()).getArm);
  assert.match(byName.text, /PIM settings for the Azure role Owner at Contoso Production/);
  assert.match(byName.text, /== Owner \(8e3af657[^)]*\) ==\nActivation maximum duration: 1 hour/);
  assert.match(byName.text, /Activation - role activation alert: all emails/);
  assert.match(byName.text, /Last changed: 2026-10-01T00:00:00Z by Admin Two/);
  const byId = await pim.run({ scope: SUB, role: READER }, null, fakeArm(pages()).getArm);
  assert.match(byId.text, /Azure role Reader/);
  const none = await pim.run({ scope: SUB, role: 'Own' }, null, fakeArm(pages()).getArm);
  assert.match(none.error, /No Azure role named "Own" has PIM settings at .*Close matches: Owner\./);
});

test('scope: a 403 says graph_elevate does not apply; a failed page fails the whole list; the page cap says so', async () => {
  const denied = await pim.run({ scope: SUB }, null, fakeArm([{ ok: false, status: 403, json: { error: { code: 'AuthorizationFailed' } } }]).getArm);
  assert.equal(denied.failed.status, 403);
  assert.match(denied.note, /graph_elevate does not help here/);
  const hole = await pim.run({ scope: SUB }, null, fakeArm([
    { ok: true, status: 200, json: { value: [armRow(OWNER, 'Owner')], nextLink: 'https://management.azure.com/n2' } },
    { ok: false, status: 500, json: {} },
  ]).getArm);
  assert.equal(hole.failed.status, 500);
  const endless = Array.from({ length: pim.ARM_PAGES_MAX + 1 }, (_, i) => ({ ok: true, status: 200, json: { value: [armRow(OWNER, 'Owner')], nextLink: 'https://management.azure.com/n' + i } }));
  const capped = await pim.run({ scope: SUB }, null, fakeArm(endless).getArm);
  assert.match(capped.text, /The service stopped handing out pages, so this is NOT every role/);
});

test('armRules turns ARM approvers into the subjects the formatter reads', () => {
  const [r] = pim.armRules([{ id: 'Approval_EndUser_Assignment', setting: { isApprovalRequired: true, approvalStages: [{ primaryApprovers: [{ id: APPROVER, description: 'Jo', userType: 'User' }, { id: GROUP, description: 'Ops', userType: 'Group' }, { description: 'X', userType: 'Other' }], escalationApprovers: null }] } }]);
  assert.deepEqual(r.setting.approvalStages[0].primaryApprovers, [{ userId: APPROVER, description: 'Jo' }, { groupId: GROUP, description: 'Ops' }, { '@odata.type': 'Other', description: 'X' }]);
  assert.deepEqual(r.setting.approvalStages[0].escalationApprovers, []);
});

test('the tool sends the ARM read with its api-version, as a GET', async (t) => {
  const { a, pt } = pimTool(t);
  const seen = [];
  a.graph.request = async (_p, method, p, opts) => { seen.push({ method, p, opts }); return { ok: true, status: 200, json: { value: [armRow(OWNER, 'Owner')] } }; };
  const out = await pt.handler({ scope: SUB });
  assert.notEqual(out.isError, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, 'GET');
  assert.equal(seen[0].opts.resource, 'arm');
  assert.equal(seen[0].opts.apiVersion, '2020-10-01');
  const bad = await pt.handler({ scope: SUB + '/resourceGroups/..' });
  assert.equal(bad.isError, true);
  assert.equal(seen.length, 1, 'nothing sent for a refused scope');
});

// Code review follow-ups on the ARM read (2026-12-15).
test('scope: resource group names in any script are accepted, and still cannot add a segment', () => {
  assert.equal(pim.refusal({ scope: SUB + '/resourceGroups/rg-münchen' }), null);
  assert.equal(pim.refusal({ scope: SUB + '/resourceGroups/東京-rg' }), null);
  for (const bad of [SUB + '/resourceGroups/rg／x', SUB + '/resourceGroups/rg．', SUB + '/resourceGroups/rg.']) {
    assert.match(String(pim.refusal({ scope: bad })), /scope must be/, bad);
  }
});

test('scope with a full role definition id matches by its GUID', async () => {
  const getArm = fakeArm([{ ok: true, status: 200, json: { value: [armRow(OWNER, 'Owner')] } }]).getArm;
  const out = await pim.run({ scope: SUB, role: `${SUB}/providers/Microsoft.Authorization/roleDefinitions/${OWNER}` }, null, getArm);
  assert.match(out.text, /Azure role Owner/);
});

test('a row without effectiveRules is read from the scope\'s policy list, not reported as unset', async () => {
  const row = armRow(OWNER, 'Owner', { hours: 'PT3H' });
  const ruleList = row.properties.effectiveRules;
  delete row.properties.effectiveRules;
  const { getArm, calls } = fakeArm([
    { ok: true, status: 200, json: { value: [row] } },
    { ok: true, status: 200, json: { value: [{ id: row.properties.policyId, name: 'pol', properties: { rules: ruleList } }] } },
  ]);
  const out = await pim.run({ scope: SUB }, null, getArm);
  assert.equal(calls[1], SUB + '/providers/Microsoft.Authorization/roleManagementPolicies');
  assert.match(out.text, /Roles: Owner\nActivation maximum duration: 3 hours/);
});

test('rows without a role definition id keep their own names', async () => {
  const a1 = armRow(OWNER, 'First'); delete a1.properties.roleDefinitionId;
  const a2 = armRow(READER, 'Second', { hours: 'PT2H' }); delete a2.properties.roleDefinitionId;
  const out = await pim.run({ scope: SUB }, null, fakeArm([{ ok: true, status: 200, json: { value: [a1, a2] } }]).getArm);
  assert.match(out.text, /Roles: First\n/);
  assert.match(out.text, /Roles: Second\n/);
});
