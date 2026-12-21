// hunting_query: read-only Defender XDR advanced hunting through Graph
// (src/hunting-query.js). Shapes follow learn.microsoft.com/graph/api/
// security-security-runhuntingquery (v1.0); the data is invented.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const hq = require('../../src/hunting-query');
const lq = require('../../src/log-query');
const { Assistant, readsOutsideText, toolAnnotations } = require('../../src/assistant');

test('refusal: the same reach-out checks as log_query, and a duration-only timespan', () => {
  for (const q of [
    'externaldata (a:string) [@"https://contoso.blob.core.windows.net/x"]',
    'evaluate http_request("https://contoso.example")',
    'adx("https://contoso.kusto.windows.net/db").T | take 1',
    'DeviceInfo | join (cluster("contoso").database("db").T) on DeviceId',
  ]) {
    const why = hq.refusal({ query: q });
    assert.match(String(why), /hunting_query only reads Defender advanced hunting/, q);
    // The two KQL tools agree on every query.
    assert.ok(lq.refusal({ workspaceId: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', query: q }), q);
  }
  assert.equal(hq.refusal({ query: 'DeviceInfo | summarize count() by OSPlatform' }), null);
  assert.equal(hq.refusal({ query: 'AlertInfo | take 5', timespan: 'P7D' }), null);
  assert.match(String(hq.refusal({ query: 'AlertInfo', timespan: '2026-12-01T00:00:00Z' })), /ISO 8601 duration/);
  assert.match(String(hq.refusal({ query: '' })), /empty/);
  assert.match(String(hq.refusal({ query: 'x'.repeat(lq.QUERY_MAX + 1) })), /limit is/);
});

test('log_query still words its own refusals as before', () => {
  const why = lq.refusal({ workspaceId: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', query: 'externaldata (a:string) ["https://x"]' });
  assert.match(why, /log_query only reads Log Analytics; it never reaches out from it\. workspace\(\), app\(\) and resource\(\) are allowed/);
});

test('body uses the documented casing and sends Timespan only when given', () => {
  assert.deepEqual(hq.body({ query: 'Q' }), { Query: 'Q' });
  assert.deepEqual(hq.body({ query: 'Q', timespan: 'P1D' }), { Query: 'Q', Timespan: 'P1D' });
});

test('formatResult reads rows by the schema, whatever the key casing', () => {
  const json = {
    schema: [{ name: 'Timestamp', type: 'DateTime' }, { name: 'FileName', type: 'String' }],
    results: [
      { Timestamp: '2026-12-01T00:00:00Z', FileName: 'cmd.exe' },
      { timestamp: '2026-12-02T00:00:00Z', fileName: 'pwsh|x\nnext' },
      { Timestamp: '2026-12-03T00:00:00Z' },
    ],
  };
  const out = hq.formatResult(json);
  assert.equal(out.ok, true);
  assert.equal(out.text, 'Timestamp | FileName\n2026-12-01T00:00:00Z | cmd.exe\n2026-12-02T00:00:00Z | pwsh/x next\n2026-12-03T00:00:00Z | \n(3 rows)');
  assert.equal(hq.formatResult({ value: [] }).ok, false);
  const many = { schema: [{ name: 'n', type: 'Int' }], results: Array.from({ length: 250 }, (_, i) => ({ n: i })) };
  assert.match(hq.formatResult(many).text, /\(250 rows; the first 200 are shown/);
  assert.match(hq.formatResult(many, { maxRows: 5 }).text, /the first 5 are shown/);
});

// The tool as a tenant agent has it, with graph.request stubbed.
function huntingTool(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-hunting-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profile = { id: 'p-tenant', name: 'tenant', cloud: 'gcchigh', tenant: 'contoso', workspace: path.join(dir, 'ws') };
  fs.mkdirSync(profile.workspace, { recursive: true });
  const store = { data: { profiles: [profile], activeCloud: 'gcchigh', mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  const a = new Assistant({ store, dataDir: dir, userDataDir: dir, cloudName: (c) => c });
  const calls = [];
  let answer = { status: 200, ok: true, json: { schema: [{ name: 'DeviceName', type: 'String' }], results: [{ DeviceName: 'vm-contoso-01' }] } };
  a.graph = { request: async (...args) => { calls.push(args); return answer; } };
  const tool = (name, description, inputSchema, handler) => ({ name, description, inputSchema, handler });
  const tools = a._buildServer(profile, { tool, createSdkMcpServer: (cfg) => cfg }, 'approve', { left: 5 }, false, 'claude').tools;
  return { a, profile, ht: tools.find((x) => x.name === 'hunting_query'), calls, setAnswer: (v) => { answer = v; } };
}

test('hunting_query sends one Graph POST with the documented body and a long timeout', async (t) => {
  const { ht, calls } = huntingTool(t);
  const out = await ht.handler({ query: 'DeviceInfo | take 1', timespan: 'P1D' });
  assert.equal(calls.length, 1);
  const [, method, p, opts] = calls[0];
  assert.equal(method, 'POST');
  assert.equal(p, '/security/runHuntingQuery');
  assert.equal(opts.resource, undefined, 'the profile\'s own Graph endpoint, which is graph.microsoft.us in GCC High');
  assert.deepEqual(opts.body, { Query: 'DeviceInfo | take 1', Timespan: 'P1D' });
  assert.ok(opts.timeoutMs >= 180000, 'waits past the service\'s three-minute limit');
  assert.notEqual(out.isError, true);
  assert.equal(out.content[0].text, 'DeviceName\nvm-contoso-01\n(1 row)');
});

test('hunting_query refuses before sending, and a 403 names the permission', async (t) => {
  const { ht, calls, setAnswer } = huntingTool(t);
  const refused = await ht.handler({ query: 'externaldata (a:string) ["https://x"]' });
  assert.equal(refused.isError, true);
  assert.equal(calls.length, 0);
  setAnswer({ status: 403, ok: false, json: { error: { code: 'Forbidden', message: 'Missing scope' } } });
  const denied = await ht.handler({ query: 'AlertInfo | take 1' });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /ThreatHunting\.Read\.All/);
  setAnswer({ status: 400, ok: false, json: { error: { code: 'BadRequest', message: 'Query could not be parsed' } } });
  const bad = await ht.handler({ query: 'Nope | take 1' });
  assert.match(bad.content[0].text, /HTTP 400[\s\S]*could not be parsed/);
  assert.doesNotMatch(bad.content[0].text, /ThreatHunting/);
});

test('hunting_query is an untrusted, outside-reaching read that background runs may call', async (t) => {
  assert.equal(readsOutsideText('hunting_query', { query: 'T' }), true);
  assert.deepEqual(toolAnnotations('hunting_query'), { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
  const { a, profile } = huntingTool(t);
  const handlers = { onApprovalRequest: (d) => setImmediate(() => a.resolveApproval(d.id, false)), onText() {}, onTool() {}, onStatus() {} };
  const gate = a._canUseTool(profile, handlers, 'approve', new Set(), true, 'claude');
  assert.equal((await gate('mcp__cockpit__hunting_query', { query: 'DeviceInfo | take 1' }, { toolUseID: 't1' })).behavior, 'allow');
});

test('the tenant prompt routes Defender questions to hunting_query', (t) => {
  const { a, profile } = huntingTool(t);
  assert.match(a._systemContext(profile), /Microsoft Defender XDR \(devices, vulnerabilities, security recommendations, alerts, advanced hunting\): hunting_query, before the Defender portal\./);
});

test('the elevated-scope retry after a 403 keeps the caller\'s timeout', async () => {
  const { GraphClient } = require('../../src/graph-client');
  const seen = [];
  const auth = { getToken: async (_p, o) => ({ token: 't', endpoint: 'https://graph.microsoft.us', resource: o.resource }), invalidate() {} };
  const client = new GraphClient(auth);
  const real = client.request.bind(client);
  client.request = (profile, method, p, opts) => { seen.push(opts && opts.timeoutMs); return real(profile, method, p, opts); };
  const realFetch = global.fetch;
  global.fetch = async () => ({ status: 403, ok: false, headers: { get: () => null }, text: async () => '{"error":{"code":"Forbidden"}}' });
  try {
    await client.request({ id: 'p', cloud: 'gcchigh', graphScopes: ['ThreatHunting.Read.All'] }, 'POST', '/security/runHuntingQuery', { body: { Query: 'T' }, timeoutMs: 200000 });
  } finally { global.fetch = realFetch; }
  assert.deepEqual(seen, [200000, 200000]);
});

// Code review follow-ups (2026-12-15).
test('graph_write cannot carry a hunting query past the KQL checks: refused at the gate, before a card', async (t) => {
  for (const p of ['/security/runHuntingQuery', '/beta/security/runHuntingQuery', 'https://graph.microsoft.us/v1.0/security/runhuntingquery', '/security/microsoft.graph.security.runHuntingQuery', '/security/runHuntingQuery/', '/security%2FrunHuntingQuery']) {
    assert.equal(hq.isHuntingRoute(p), true, p);
  }
  for (const p of ['/security/alerts_v2', '/groups', null]) assert.equal(hq.isHuntingRoute(p), false, String(p));
  const { a, profile } = huntingTool(t);
  let cards = 0;
  const handlers = { onApprovalRequest: (d) => { cards++; setImmediate(() => a.resolveApproval(d.id, false)); }, onText() {}, onTool() {}, onStatus() {} };
  const gate = a._canUseTool(profile, handlers, 'auto', new Set(), false, 'claude');
  const r = await gate('mcp__cockpit__graph_write', { method: 'POST', path: '/security/runHuntingQuery', summary: 'x', ticket: 'FD-1', body: { Query: 'externaldata (a:string) ["https://x"]' } }, { toolUseID: 't1' });
  assert.equal(r.behavior, 'deny');
  assert.match(r.message, /Use hunting_query/);
  assert.equal(cards, 0);
});

test('a hunting timeout is worded as a read, not as a write that may have applied', async () => {
  const { GraphClient } = require('../../src/graph-client');
  const auth = { getToken: async () => ({ token: 't', endpoint: 'https://graph.microsoft.com' }), invalidate() {} };
  const client = new GraphClient(auth);
  const realFetch = global.fetch;
  global.fetch = async () => { const e = new Error('t'); e.name = 'TimeoutError'; throw e; };
  try {
    const read = await client.request({ id: 'p' }, 'POST', '/security/runHuntingQuery', { body: {}, readOnly: true, timeoutMs: 1000 });
    assert.match(read.json.error.message, /Try again/);
    const write = await client.request({ id: 'p' }, 'POST', '/groups', { body: {}, timeoutMs: 1000 });
    assert.match(write.json.error.message, /may or may not have been applied/);
  } finally { global.fetch = realFetch; }
});

test('a 403 with the scope already consented names the role, not graph_elevate', async (t) => {
  assert.match(hq.forbiddenNote(true), /already consented[\s\S]*do not call graph_elevate/);
  const { profile, ht, setAnswer } = huntingTool(t);
  profile.graphScopes = ['ThreatHunting.Read.All'];
  setAnswer({ status: 403, ok: false, json: { error: { code: 'Forbidden', message: 'x' } } });
  const out = await ht.handler({ query: 'AlertInfo | take 1' });
  assert.match(out.content[0].text, /already consented/);
});

test('only the rows shown are converted, and the count stays true', () => {
  const json = { schema: [{ name: 'n', type: 'Int' }], results: Array.from({ length: 5000 }, (_, i) => ({ n: i })) };
  const t = hq.toTables(json, 3);
  assert.equal(t.tables[0].rows.length, 3);
  assert.equal(t.tables[0].totalRows, 5000);
  assert.match(hq.formatResult(json, { maxRows: 3 }).text, /^n\n0\n1\n2\n\(5000 rows; the first 3 are shown/);
});

// Automated security review follow-ups (2026-12-15): spellings the request
// normalizes, and a hunting query inside a $batch.
test('the hunting route is matched on the path as it will be requested', () => {
  for (const p of ['/security/./runHuntingQuery', '/security//runHuntingQuery', '/v1.0/security/x/../runHuntingQuery',
    '/security/%2e/runHuntingQuery', '/security%2F%2FrunHuntingQuery', '/security/runHuntingQuery()', '\\security\\runHuntingQuery',
    'https://graph.microsoft.com//v1.0/security/runHuntingQuery?x=1', '/security/%252e/runHuntingQuery']) {
    assert.equal(hq.isHuntingRoute(p), true, p);
  }
  assert.equal(hq.isHuntingRoute('/security/alerts_v2'), false);
});

test('a $batch carrying a hunting query is refused, whatever the body\'s form', async (t) => {
  const inner = { requests: [{ id: '1', method: 'GET', url: '/me' }, { id: '2', method: 'POST', url: '/security/./runHuntingQuery', body: { Query: 'externaldata (a:string) ["https://x"]' } }] };
  assert.equal(hq.writesHuntingQuery('/$batch', inner), true);
  assert.equal(hq.writesHuntingQuery('/v1.0/$batch', JSON.stringify(inner)), true);
  assert.equal(hq.writesHuntingQuery('/$batch', '{not json runHuntingQuery'), true);
  assert.equal(hq.writesHuntingQuery('/$batch', { requests: [{ id: '1', method: 'POST', url: '/groups', body: {} }] }), false);
  assert.equal(hq.writesHuntingQuery('/groups', { note: 'runHuntingQuery' }), false, 'only a batch body is searched');
  const { a, profile } = huntingTool(t);
  let cards = 0;
  const handlers = { onApprovalRequest: (d) => { cards++; setImmediate(() => a.resolveApproval(d.id, false)); }, onText() {}, onTool() {}, onStatus() {} };
  const gate = a._canUseTool(profile, handlers, 'auto', new Set(), false, 'claude');
  const r = await gate('mcp__cockpit__graph_write', { method: 'POST', path: '/$batch', summary: 'x', ticket: 'FD-1', body: inner }, { toolUseID: 't1' });
  assert.equal(r.behavior, 'deny');
  assert.equal(cards, 0);
});

// Second automated security review (2026-12-15): a leading "//" and key
// casing in a $batch. The rule is now textual and fails closed.
test('the refusal holds against spellings a URL parser would resolve differently', () => {
  for (const p of ['//security%2FrunHuntingQuery', '//security/runHuntingQuery', '/%72unHuntingQuery', '/security/run%2548untingQuery', 'RUNHUNTINGQUERY']) {
    assert.equal(hq.isHuntingRoute(p), true, p);
  }
});

test('a $batch is searched as text, whatever its key casing or structure', () => {
  for (const body of [
    { Requests: [{ URL: '/security/runHuntingQuery', Body: { Query: 'T' } }] },
    { requests: [{ url: '/x', body: { nested: { url: '/security/RUNHUNTINGQUERY' } } }] },
    '{"requests":[{"url":"/security/\\u0072unHuntingQuery"}]}',
    { requests: [{ url: '/security/run%48untingQuery' }] },
  ]) {
    assert.equal(hq.writesHuntingQuery('/$batch', body), true, JSON.stringify(body));
  }
  for (const p of ['//$batch', '/%24batch', '/v1.0/$BATCH']) assert.equal(hq.writesHuntingQuery(p, { requests: [{ url: '/security/runHuntingQuery' }] }), true, p);
  assert.equal(hq.writesHuntingQuery('/$batch', { requests: [{ method: 'POST', url: '/groups', body: { displayName: 'x' } }] }), false);
});

// Third automated security review (2026-12-15): a malformed escape must not
// stop the rest of the text being decoded.
test('a malformed escape does not hide an encoded hunting name', () => {
  for (const p of ['%ZZ/security/run%48untingQuery', '/security/run%48untingQuery%', '/%E0%A4%A/run%2548unting%51uery', '%/%72%75%6e%48%75%6e%74%69%6e%67%51%75%65%72%79']) {
    assert.equal(hq.isHuntingRoute(p), true, p);
  }
  assert.equal(hq.writesHuntingQuery('/$batch', '%ZZ {"requests":[{"url":"/security/run%48untingQuery"}]}'), true);
  assert.equal(hq.writesHuntingQuery('%ZZ/%24batch', { requests: [{ url: '/security/runHuntingQuery' }] }), true);
});
