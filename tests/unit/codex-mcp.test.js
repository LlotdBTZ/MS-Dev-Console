// The Codex MCP bridge (src/codex-mcp.js), driven end to end by the MCP SDK's
// own client over loopback HTTP. It is the only place the app runs an MCP HTTP
// server, so an SDK upgrade (the advisories fixed in 1.32 were all about HTTP
// servers and clients) is checked here: a client with the run's token can list
// and call tools, every call goes through the gate, and a request without the
// token, or for a run that has ended, never reaches the SDK.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { z } = require('zod');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

const { CodexMcpBridge } = require('../../src/codex-mcp');

async function bridgeWith(t, { gate } = {}) {
  const bridge = new CodexMcpBridge();
  // Idle keep-alive sockets are dropped first: server.close waits for them
  // (Node's 5 s keep-alive), which would add seconds to every test.
  t.after(() => {
    if (bridge.server) bridge.server.closeAllConnections();
    return bridge.close();
  });
  const seen = [];
  const tools = [{
    name: 'ticket_list',
    description: 'List tickets.',
    inputSchema: { project: z.string().max(80), ids: z.array(z.string()).max(50).optional() },
    handler: async (input) => { seen.push(input); return { content: [{ type: 'text', text: 'tickets for ' + input.project }] }; },
  }];
  const run = await bridge.registerRun({ tools, gate });
  return { bridge, run, seen };
}

async function connect(t, run, headers) {
  const client = new Client({ name: 'test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(run.url), { requestInit: { headers } });
  await client.connect(transport);
  t.after(() => client.close());
  return client;
}

test('a client with the run token lists and calls tools through the gate', async (t) => {
  const gated = [];
  const gate = async (name, input) => { gated.push(name); return { behavior: 'allow', updatedInput: input }; };
  const { run, seen } = await bridgeWith(t, { gate });
  const client = await connect(t, run, { authorization: run.authorization });

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((x) => x.name), ['ticket_list']);
  assert.equal(tools[0].annotations.title, 'ticket_list');

  const res = await client.callTool({ name: 'ticket_list', arguments: { project: 'contoso' } });
  assert.equal(res.isError, undefined);
  assert.equal(res.content[0].text, 'tickets for contoso');
  assert.deepEqual(gated, ['mcp__cockpit__ticket_list']);
  assert.deepEqual(seen, [{ project: 'contoso' }]);
});

test('a denied call runs nothing, and an input outside its schema is refused', async (t) => {
  const gate = async () => ({ behavior: 'deny', message: 'Not in Read-only.' });
  const { run, seen } = await bridgeWith(t, { gate });
  const client = await connect(t, run, { authorization: run.authorization });

  const denied = await client.callTool({ name: 'ticket_list', arguments: { project: 'contoso' } });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /Not in Read-only/);

  const tooMany = await client.callTool({ name: 'ticket_list', arguments: { project: 'contoso', ids: Array.from({ length: 5000 }, (_, i) => String(i)) } });
  assert.equal(tooMany.isError, true);
  assert.deepEqual(seen, []);
});

test('no token, a wrong token, or an ended run never reaches the SDK', async (t) => {
  const { bridge, run } = await bridgeWith(t);
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } };
  const post = (headers) => fetch(run.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(init),
  });
  assert.equal((await post({})).status, 401);
  assert.equal((await post({ authorization: 'Bearer wrong' })).status, 401);
  bridge.unregisterRun(run.runId);
  assert.equal((await post({ authorization: run.authorization })).status, 404);
});
