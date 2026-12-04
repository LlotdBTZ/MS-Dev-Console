// log_query: the read-only KQL tool (src/log-query.js), its endpoint per
// cloud, the tool handler, and how the gate classifies it. Before it, agents
// ran KQL through az in the shell: a card per query in Approve mode, refused
// in a background run, unchecked in Auto-run.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const lq = require('../../src/log-query');
const { GraphAuth } = require('../../src/graph-auth');
const { GraphClient } = require('../../src/graph-client');
const { Assistant, readsOutsideText, toolAnnotations } = require('../../src/assistant');

const WS = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

test('refusal: the workspace id must be a GUID, so it can never add a path segment', () => {
  for (const bad of ['', 'law-contoso-prod-01', WS + '/../x', '../' + WS, WS + '?x=1', null, 42]) {
    assert.match(String(lq.refusal({ workspaceId: bad, query: 'T | take 1' })), /customerId/, String(bad));
  }
  assert.equal(lq.refusal({ workspaceId: WS, query: 'SigninLogs | take 1' }), null);
  assert.equal(lq.refusal({ workspaceId: WS.toUpperCase(), query: 'SigninLogs | take 1' }), null);
});

test('refusal: queries that make the service reach out are refused, whatever the case', () => {
  for (const q of [
    'externaldata (a:string) [@"https://contoso.blob.core.windows.net/x"]',
    'external_table("t")',
    'evaluate http_request("https://contoso.com")',
    'evaluate HTTP_REQUEST_POST("https://contoso.com")',
    'SigninLogs | union (ExternalData (a:string) ["https://x"])',
  ]) {
    assert.match(String(lq.refusal({ workspaceId: WS, query: q })), /Refused before it was sent/, q);
  }
  // A longer identifier that only contains the word is not refused.
  assert.equal(lq.refusal({ workspaceId: WS, query: 'T | project myexternaldata_col' }), null);
});

test('refusal: empty and oversized queries, and timespan shape', () => {
  assert.match(lq.refusal({ workspaceId: WS, query: '  ' }), /empty/);
  assert.match(lq.refusal({ workspaceId: WS, query: 'x'.repeat(lq.QUERY_MAX + 1) }), /limit/);
  for (const ok of ['PT12H', 'P1D', 'P7DT12H', 'PT30M', undefined, '']) assert.equal(lq.refusal({ workspaceId: WS, query: 'T', timespan: ok }), null, String(ok));
  for (const bad of ['12h', 'P', 'PT', 'P1W', '2026-11-01/2026-11-02', 7]) assert.match(String(lq.refusal({ workspaceId: WS, query: 'T', timespan: bad })), /ISO 8601/, String(bad));
});

test('queryPath and queryBody follow the documented shape', () => {
  assert.equal(lq.queryPath(' ' + WS.toUpperCase() + ' '), '/v1/workspaces/' + WS + '/query');
  assert.deepEqual(lq.queryBody({ query: 'T', timespan: 'P1D' }), { query: 'T', timespan: 'P1D' });
  assert.deepEqual(lq.queryBody({ query: 'T' }), { query: 'T' });
});

test('formatResult: one line per row, cells kept on one line, rows capped and counted', () => {
  const rows = Array.from({ length: 250 }, (_, i) => ['user' + i + '@contoso.com', 'line one\nline two | piped', { a: i }]);
  const out = lq.formatResult({ tables: [{ name: 'PrimaryResult', columns: [{ name: 'Upn' }, { name: 'Note' }, { name: 'Bag' }], rows }] });
  assert.equal(out.ok, true);
  const lines = out.text.split('\n');
  assert.equal(lines[0], 'Upn | Note | Bag');
  assert.equal(lines[1], 'user0@contoso.com | line one line two / piped | {"a":0}');
  assert.equal(lines.length, 1 + lq.ROWS_DEFAULT + 1);
  assert.match(lines[lines.length - 1], /250 rows; the first 200 are shown/);
  assert.match(lq.formatResult({ tables: [{ columns: [], rows: [] }] }).text, /\(0 rows\)/);
  assert.match(lq.formatResult({ tables: [{ columns: [{ name: 'a' }], rows: [[1]] }] }, { maxRows: 5000 }).text, /\(1 row\)/);
});

test('formatResult: names tables when there are several, reports a partial error, rejects another shape', () => {
  const two = lq.formatResult({ tables: [{ name: 'A', columns: [{ name: 'x' }], rows: [[1]] }, { name: 'B', columns: [{ name: 'y' }], rows: [] }], error: { message: 'Partial query failure' } });
  assert.match(two.text, /^\[A\]/);
  assert.match(two.text, /\n\[B\]\n/);
  assert.match(two.text, /Partial query failure - the rows above may be incomplete/);
  assert.equal(lq.formatResult({ value: [] }).ok, false);
  assert.equal(lq.formatResult(null).ok, false);
});

test('the loganalytics resource has its own host and audience in each cloud, on the Azure CLI client', () => {
  const auth = new GraphAuth({});
  assert.equal(auth.endpoint('commercial', 'loganalytics'), 'https://api.loganalytics.io');
  assert.equal(auth.endpoint('gcchigh', 'loganalytics'), 'https://api.loganalytics.us');
  assert.equal(auth.scope({ cloud: 'gcchigh' }, 'loganalytics'), 'https://api.loganalytics.us/.default offline_access openid profile');
  assert.equal(auth.clientFor('loganalytics'), auth.clientFor('arm'));
});

test('GraphClient sends a loganalytics request to the query host, with no /v1.0 and no api-version', async (t) => {
  const seen = [];
  const realFetch = global.fetch;
  global.fetch = async (url, init) => { seen.push({ url, init }); return { status: 200, ok: true, headers: { get: () => null }, text: async () => '{"tables":[]}' }; };
  t.after(() => { global.fetch = realFetch; });
  const auth = { getToken: async () => ({ token: 't', endpoint: 'https://api.loganalytics.us' }), invalidate() {} };
  const client = new GraphClient(auth);
  const res = await client.request({ id: 'p1', cloud: 'gcchigh' }, 'POST', lq.queryPath(WS), { resource: 'loganalytics', body: { query: 'T' } });
  assert.equal(res.ok, true);
  assert.equal(seen[0].url, 'https://api.loganalytics.us/v1/workspaces/' + WS + '/query');
  assert.equal(seen[0].init.method, 'POST');
});

// The tool as a tenant agent has it, with graph.request stubbed.
function logQueryTool(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-logquery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profile = { id: 'p-tenant', name: 'tenant', cloud: 'gcchigh', tenant: 'contoso', workspace: path.join(dir, 'ws') };
  fs.mkdirSync(profile.workspace, { recursive: true });
  const store = { data: { profiles: [profile], activeCloud: 'gcchigh', mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  const a = new Assistant({ store, dataDir: dir, userDataDir: dir, cloudName: (c) => c });
  const calls = [];
  let answer = { status: 200, ok: true, json: { tables: [{ name: 'PrimaryResult', columns: [{ name: 'n' }], rows: [[3]] }] } };
  a.graph = { request: async (...args) => { calls.push(args); return answer; } };
  const tool = (name, description, inputSchema, handler) => ({ name, description, inputSchema, handler });
  const tools = a._buildServer(profile, { tool, createSdkMcpServer: (cfg) => cfg }, 'approve', { left: 5 }, false, 'claude').tools;
  const lt = tools.find((x) => x.name === 'log_query');
  return { lt, tools, calls, setAnswer: (v) => { answer = v; } };
}

test('log_query sends a valid query as a loganalytics POST and shapes the answer', async (t) => {
  const { lt, calls } = logQueryTool(t);
  const out = await lt.handler({ workspaceId: WS, query: 'SecurityAlert | count', timespan: 'P1D' });
  assert.equal(calls.length, 1);
  const [, method, p, opts] = calls[0];
  assert.equal(method, 'POST');
  assert.equal(p, '/v1/workspaces/' + WS + '/query');
  assert.equal(opts.resource, 'loganalytics');
  assert.deepEqual(opts.body, { query: 'SecurityAlert | count', timespan: 'P1D' });
  assert.notEqual(out.isError, true);
  assert.match(out.content[0].text, /^n\n3\n\(1 row\)$/);
});

test('log_query refuses before any request, and passes a service error through as an error', async (t) => {
  const { lt, calls, setAnswer } = logQueryTool(t);
  const refused = await lt.handler({ workspaceId: 'law-contoso-prod-01', query: 'T' });
  assert.equal(refused.isError, true);
  const out = await lt.handler({ workspaceId: WS, query: 'externaldata (a:string) ["https://x"]' });
  assert.equal(out.isError, true);
  assert.equal(calls.length, 0, 'nothing is sent for a refused call');
  setAnswer({ status: 400, ok: false, json: { error: { code: 'BadArgumentError', message: 'Failed to resolve table' } } });
  const bad = await lt.handler({ workspaceId: WS, query: 'Nope | take 1' });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /HTTP 400[\s\S]*Failed to resolve table/);
});

test('log_query reads outside-written text, and so do azure_read reads of Sentinel', () => {
  assert.equal(readsOutsideText('log_query', { workspaceId: WS, query: 'T' }), true);
  const ws = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.OperationalInsights/workspaces/w';
  assert.equal(readsOutsideText('azure_read', { path: ws + '/providers/Microsoft.SecurityInsights/incidents' }), true);
  assert.equal(readsOutsideText('azure_read', { path: ws + '/providers/microsoft.securityinsights' }), true);
  assert.equal(readsOutsideText('azure_read', { path: ws.replace('Microsoft.OperationalInsights', 'Microsoft.OperationalInsights') + '/providers/Microsoft%2ESecurityInsights/incidents' }), true);
  // The rest of ARM is the tenant's own record.
  assert.equal(readsOutsideText('azure_read', { path: ws }), false);
  assert.equal(readsOutsideText('azure_read', { path: '/subscriptions/s/resourceGroups' }), false);
  assert.equal(readsOutsideText('azure_read', { path: { toString: null } }), false);
});

test('log_query is announced as a read that reaches outside', () => {
  const a = toolAnnotations('log_query');
  assert.equal(a.readOnlyHint, true);
  assert.equal(a.openWorldHint, true);
});

test('a background run may call log_query, as it may azure_read, and not the shell', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-logquery-bg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profile = { id: 'pt', name: 'Tenant', cloud: 'commercial', tenant: 'contoso', workspace: path.join(dir, 'ws') };
  fs.mkdirSync(profile.workspace, { recursive: true });
  const store = { data: { profiles: [profile], activeCloud: 'commercial', mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  const a = new Assistant({ store, dataDir: dir, userDataDir: dir, cloudName: (c) => c });
  const handlers = { onApprovalRequest: (d) => setImmediate(() => a.resolveApproval(d.id, false)), onText() {}, onTool() {}, onStatus() {} };
  const gate = a._canUseTool(profile, handlers, 'approve', new Set(), true, 'claude');
  const q = await gate('mcp__cockpit__log_query', { workspaceId: WS, query: 'T | take 1' }, { toolUseID: 't1' });
  assert.equal(q.behavior, 'allow');
  const shell = await gate('Bash', { command: 'az monitor log-analytics query -w x --analytics-query "T"' }, { toolUseID: 't2' });
  assert.equal(shell.behavior, 'deny');
});

// Security review follow-up: the cross-service functions and every *_request
// plugin reach out too; workspace(), app(), resource() and arg() do not.
test('refusal: adx() and its addressing, and every *_request plugin, are refused', () => {
  for (const q of [
    'adx("https://contoso.kusto.windows.net/db").T | take 1',
    'SigninLogs | join (cluster("contoso").database("db").T) on UserPrincipalName',
    'T | join kind=inner (database ("db").T) on x',
    'evaluate sql_request("Server=tcp:contoso.database.windows.net", "select 1")',
    'evaluate cosmosdb_sql_request("AccountEndpoint=https://contoso.documents.azure.com", "select 1")',
  ]) {
    assert.match(String(lq.refusal({ workspaceId: WS, query: q })), /Refused before it was sent/, q);
  }
  for (const ok of [
    'union workspace("law-contoso-prod-02").SecurityAlert, SecurityAlert | take 1',
    'app("contoso-app").requests | take 1',
    'resource("/subscriptions/s/resourceGroups/rg").AzureActivity | take 1',
    'arg("").Resources | take 1',
    'AzureDiagnostics | project database_name_s, Category',
    'T | extend database = "x"',
  ]) {
    assert.equal(lq.refusal({ workspaceId: WS, query: ok }), null, ok);
  }
});

test('azure_read refuses ARM query routes, so KQL only goes through log_query', async (t) => {
  const { armQueryRoute } = require('../../src/assistant');
  const ws = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.OperationalInsights/workspaces/w';
  for (const p of [ws + '/query', ws + '/api/query', ws + '/search', ws + '/api%2Fquery',
    '/subscriptions/s/resourceGroups/rg/providers/microsoft.insights/components/c/api/query?query=x']) {
    assert.equal(armQueryRoute(p), true, p);
  }
  for (const p of [ws, ws + '/providers/Microsoft.SecurityInsights/incidents', ws + '/tables/SigninLogs']) {
    assert.equal(armQueryRoute(p), false, p);
  }
  // And the handler refuses before any request, by GET as well as POST.
  const { tools, calls } = logQueryTool(t);
  const azureRead = tools.find((x) => x.name === 'azure_read');
  for (const method of ['GET', 'POST']) {
    const out = await azureRead.handler({ path: ws + '/api/query', apiVersion: '2017-10-01', method, query: { query: 'externaldata (a:string) ["https://x"]' } });
    assert.equal(out.isError, true);
    assert.match(out.content[0].text, /Use log_query/);
  }
  assert.equal(calls.length, 0, 'nothing is sent for a refused query route');
});

test('azure_read of Defender for Cloud and Azure Monitor alerts, or their Resource Graph tables, reads outside text', () => {
  const sub = '/subscriptions/s';
  assert.equal(readsOutsideText('azure_read', { path: sub + '/providers/Microsoft.Security/alerts' }), true);
  assert.equal(readsOutsideText('azure_read', { path: sub + '/providers/Microsoft.Security/locations/centralus/alerts/a1' }), true);
  assert.equal(readsOutsideText('azure_read', { path: sub + '/providers/Microsoft.AlertsManagement/alerts' }), true);
  assert.equal(readsOutsideText('azure_read', { method: 'POST', path: '/providers/Microsoft.ResourceGraph/resources', body: { query: 'SecurityResources | where type == "microsoft.security/locations/alerts"' } }), true);
  assert.equal(readsOutsideText('azure_read', { method: 'POST', path: '/providers/Microsoft.ResourceGraph/resources', body: { query: 'alertsmanagementresources | take 5' } }), true);
  // Other security settings and ordinary Resource Graph queries are the tenant's own record.
  assert.equal(readsOutsideText('azure_read', { path: sub + '/providers/Microsoft.Security/pricings' }), false);
  assert.equal(readsOutsideText('azure_read', { method: 'POST', path: '/providers/Microsoft.ResourceGraph/resources', body: { query: 'resources | where type =~ "microsoft.network/virtualnetworks"' } }), false);
});

// Security review follow-up: a // comment between the name and its bracket
// must not hide the call.
test('refusal: a comment between adx, cluster or database and its bracket does not hide the call', () => {
  for (const q of [
    'adx // note\n("https://contoso.kusto.windows.net/db").T | take 1',
    'T | join (cluster //a\n //b\n ("contoso").database("db").T) on x',
    'T | join (database\t// x\r\n(  "db").T) on x',
    'ADX//\n("https://contoso.kusto.windows.net/db").T',
  ]) {
    assert.match(String(lq.refusal({ workspaceId: WS, query: q })), /Refused before it was sent/, JSON.stringify(q));
  }
  // Which characters end a comment is the engine's call, so a comment after
  // the name fails closed whatever ends it: a lone carriage return, the
  // Unicode line and paragraph separators, NEL.
  for (const end of ['\r', ' ', ' ', '\u0085']) {
    const q = 'adx //x' + end + '("https://contoso.kusto.windows.net/db").T';
    assert.match(String(lq.refusal({ workspaceId: WS, query: q })), /Refused before it was sent/, JSON.stringify(q));
    const q2 = 'adx' + end + '("https://contoso.kusto.windows.net/db").T';
    assert.match(String(lq.refusal({ workspaceId: WS, query: q2 })), /Refused before it was sent/, JSON.stringify(q2));
  }
  // The price of failing closed: a column named database with a comment after
  // it is refused too, and is rewritten without the comment.
  assert.match(String(lq.refusal({ workspaceId: WS, query: 'T | project database // the db name\n| take 1' })), /Refused/);
  // A column named database used normally, and // in a URL string, are fine.
  for (const ok of ['T | project database, x | take 1', 'T | where database == "db"', 'T | summarize count() by database', 'T | where Url has "https://contoso.com/a" | take 1']) {
    assert.equal(lq.refusal({ workspaceId: WS, query: ok }), null, ok);
  }
});

// Security review follow-up: the query-route check judges the path as it will
// be sent, after URL normalization, and the outside-text check reads a string
// body as well as an object.
test('armQueryRoute sees through dot segments, backslashes and escapes', () => {
  const { armQueryRoute } = require('../../src/assistant');
  const ws = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.OperationalInsights/workspaces/w';
  for (const p of [
    ws + '/./query',
    ws + '/x/../query',
    ws + '/x/%2e%2e/api/query',
    ws.replace(/\//g, String.fromCharCode(92)) + String.fromCharCode(92) + 'query',
    ws + '/api' + String.fromCharCode(92) + 'query',
    ws + '/%2E/search',
    'https://management.usgovcloudapi.net' + ws + '/./api/query?query=x',
    ws + '/query#frag',
  ]) {
    assert.equal(armQueryRoute(p), true, p);
  }
  for (const p of [ws, ws + '/x/../tables', ws + '/providers/Microsoft.SecurityInsights/incidents', '/subscriptions/s/resourceGroups']) {
    assert.equal(armQueryRoute(p), false, p);
  }
});

test('a Resource Graph body sent as a JSON string, or naming the table anywhere, still marks the conversation', () => {
  const path = '/providers/Microsoft.ResourceGraph/resources';
  assert.equal(readsOutsideText('azure_read', { method: 'POST', path, body: JSON.stringify({ query: 'securityresources | take 1' }) }), true);
  assert.equal(readsOutsideText('azure_read', { method: 'POST', path, body: { options: {}, query: 'Resources', facets: [{ expression: 'alertsmanagementresources' }] } }), true);
  assert.equal(readsOutsideText('azure_read', { method: 'POST', path, body: '{"query":"resources | take 1"}' }), false);
  // A JSON escape cannot hide the name, and a body that cannot be read fails closed.
  assert.equal(readsOutsideText('azure_read', { method: 'POST', path, body: '{"query":"security\\u0072esources | take 1"}' }), true);
  assert.equal(readsOutsideText('azure_read', { method: 'POST', path, body: '"alertsmanagement\\u0072esources"' }), true);
  assert.equal(readsOutsideText('azure_read', { method: 'POST', path, body: '{not json' }), true);
  const loop = {}; loop.self = loop;
  assert.equal(readsOutsideText('azure_read', { method: 'POST', path, body: loop }), true);
  // An ordinary body, and an empty one, are not marked.
  assert.equal(readsOutsideText('azure_read', { method: 'POST', path, body: '' }), false);
  assert.equal(readsOutsideText('azure_read', { method: 'POST', path, body: { query: 'resources | take 1' } }), false);
});

// Wrap-up follow-up: a cell that carries any kind of line break (a lone \r, or
// U+2028 / U+2029) is kept on its row, as \n and \r\n already were.
test('formatResult keeps every row on one line, whatever line break a cell carries', () => {
  const json = { tables: [{ name: 'PrimaryResult', columns: [{ name: 'a' }, { name: 'b' }], rows: [['x\ry', 'p\u2028q\u2029r'], ['m\r\nn', 'o\np|s']] }] };
  const { ok, text } = lq.formatResult(json);
  assert.equal(ok, true);
  assert.deepEqual(text.split(/\r\n|[\r\n\u2028\u2029]/), ['a | b', 'x y | p q r', 'm n | o p/s', '(2 rows)']);
});
