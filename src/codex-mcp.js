'use strict';
const { toolAnnotations } = require('./tool-classes');
const { textResult } = require('./values');
const { diag } = require('./diag-log');
const http = require('http');
const { randomUUID, timingSafeEqual } = require('crypto');
// The MCP SDK (and the zod it brings) is the single largest load in main.js's
// startup, and nothing here needs it until Codex opens a session, so it loads
// on first use (src/lazy.js).
const mcpSdk = require('./lazy').lazyValue(() => ({
  McpServer: require('@modelcontextprotocol/sdk/server/mcp.js').McpServer,
  StreamableHTTPServerTransport: require('@modelcontextprotocol/sdk/server/streamableHttp.js').StreamableHTTPServerTransport,
  isInitializeRequest: require('@modelcontextprotocol/sdk/types.js').isInitializeRequest,
}));

const SERVER = 'cockpit';
const MAX_BODY = 8 * 1024 * 1024;

function header(req, name) {
  const v = req.headers[String(name || '').toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}

function sendJson(res, status, body) {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function sameString(a, b) {
  const aa = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      reject(err);
    };
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > MAX_BODY) {
        const err = new Error('MCP request body is too large.');
        err.status = 413;
        fail(err);
        req.destroy();
      }
    });
    req.on('error', fail);
    req.on('end', () => {
      if (done) return;
      done = true;
      if (!raw.trim()) return resolve(undefined);
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('Invalid JSON-RPC payload.');
        err.status = 400;
        reject(err);
      }
    });
  });
}

function normalizeToolResult(result) {
  if (!result || typeof result !== 'object') return textResult(result == null ? '' : result);
  const out = { ...result };
  if (!Array.isArray(out.content)) {
    try {
      out.content = [{ type: 'text', text: JSON.stringify(result, null, 2) }];
    } catch {
      out.content = [{ type: 'text', text: String(result) }];
    }
  }
  return out;
}

class CodexMcpBridge {
  constructor({ host = '127.0.0.1' } = {}) {
    this.host = host;
    this.server = null;
    this.port = 0;
    this.runs = new Map(); // runId -> { token, tools, gate }
    this.sessions = new Map(); // mcp-session-id -> { runId, server, transport }
  }

  async start() {
    if (this.server && this.port) return;
    this.server = http.createServer((req, res) => {
      this._handle(req, res).catch((err) => {
        diag('codex mcp bridge failed:', err && err.message ? err.message : err);
        sendJson(res, err.status || 500, { error: err.message || String(err) });
      });
    });
    this.server.on('clientError', (_err, socket) => {
      try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch {}
    });
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, this.host, () => {
        this.server.off('error', reject);
        // A server error after listen has no promise to reject, and an
        // 'error' event with no listener is thrown as an uncaught exception
        // in main. It is logged; a run whose bridge failed fails its own
        // requests and says so.
        this.server.on('error', (err) => diag('codex mcp bridge server error:', err && err.message ? err.message : err));
        this.port = this.server.address().port;
        resolve();
      });
    });
  }

  async registerRun({ tools, gate }) {
    await this.start();
    const runId = randomUUID();
    const token = randomUUID() + randomUUID();
    this.runs.set(runId, { token, tools: Array.isArray(tools) ? tools : [], gate });
    return {
      runId,
      url: `http://${this.host}:${this.port}/codex-mcp/${runId}`,
      authorization: `Bearer ${token}`,
    };
  }

  unregisterRun(runId) {
    this.runs.delete(runId);
    const toClose = [];
    for (const [sessionId, rec] of this.sessions) {
      if (rec.runId === runId) {
        this.sessions.delete(sessionId);
        toClose.push(rec);
      }
    }
    for (const rec of toClose) {
      try { rec.transport.close().catch(() => {}); } catch {}
      try { rec.server.close().catch(() => {}); } catch {}
    }
  }

  async close() {
    for (const runId of [...this.runs.keys()]) this.unregisterRun(runId);
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.port = 0;
    await new Promise((resolve) => srv.close(resolve));
  }

  _runFor(req) {
    let pathname = '';
    try { pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname; } catch {}
    const m = /^\/codex-mcp\/([^/]+)$/.exec(pathname);
    if (!m) return { error: 'Not found.', status: 404 };
    const run = this.runs.get(m[1]);
    if (!run) return { error: 'Codex MCP run is no longer active.', status: 404 };
    if (!sameString(header(req, 'authorization'), `Bearer ${run.token}`)) {
      return { error: 'Unauthorized.', status: 401 };
    }
    return { runId: m[1], run };
  }

  _makeServer(run) {
    const mcp = new (mcpSdk().McpServer)({ name: SERVER, version: '1.0.0' });
    for (const t of run.tools) {
      mcp.registerTool(
        t.name,
        {
          description: t.description || '',
          inputSchema: t.inputSchema || {},
          // Without these, the MCP defaults make every tool look destructive
          // and open-world, and a client that cannot ask a human then refuses
          // all of them - which is exactly what Codex did to ticket_list.
          annotations: { title: t.name, ...toolAnnotations(t.name) },
        },
        async (args, extra) => {
          const input = args || {};
          // The request's own abort signal. It fires when Codex cancels a call
          // it has stopped waiting for, or when the run's session closes. The
          // gate is handed it so the approval card that call raised is settled
          // with it; a card left live could be approved into a change whose
          // result goes back on a request nobody is reading.
          const signal = extra && extra.signal;
          try {
            const decision = run.gate
              ? await run.gate(`mcp__${SERVER}__${t.name}`, input, { signal })
              : { behavior: 'allow', updatedInput: input };
            if (!decision || decision.behavior === 'deny') {
              return textResult((decision && decision.message) || 'Tool call was denied.', true);
            }
            // An allow that lands after the cancel runs nothing: the caller has
            // already been told this call did not complete.
            if (signal && signal.aborted) {
              return textResult('This call was cancelled before it ran, so nothing was done.', true);
            }
            return normalizeToolResult(await t.handler(decision.updatedInput || input));
          } catch (err) {
            return textResult(err && err.message ? err.message : err, true);
          }
        }
      );
    }
    return mcp;
  }

  async _handle(req, res) {
    const found = this._runFor(req);
    if (found.error) return sendJson(res, found.status, { error: found.error });
    const { runId, run } = found;
    const sessionId = header(req, 'mcp-session-id');

    if (req.method === 'POST') {
      const body = await readJson(req);
      let rec = sessionId ? this.sessions.get(sessionId) : null;
      if (sessionId && !rec) return sendJson(res, 404, { error: 'Unknown MCP session.' });
      if (!rec) {
        if (!mcpSdk().isInitializeRequest(body)) return sendJson(res, 400, { error: 'MCP session has not been initialized.' });
        const mcp = this._makeServer(run);
        const transport = new (mcpSdk().StreamableHTTPServerTransport)({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => {
            this.sessions.set(sid, { runId, server: mcp, transport });
          },
          enableJsonResponse: true,
        });
        transport.onclose = () => {
          if (transport.sessionId) this.sessions.delete(transport.sessionId);
        };
        await mcp.connect(transport);
        rec = { runId, server: mcp, transport };
      } else if (rec.runId !== runId) {
        return sendJson(res, 404, { error: 'MCP session belongs to another run.' });
      }
      return rec.transport.handleRequest(req, res, body);
    }

    if (req.method === 'GET' || req.method === 'DELETE') {
      if (!sessionId) return sendJson(res, 400, { error: 'Mcp-Session-Id header is required.' });
      const rec = this.sessions.get(sessionId);
      if (!rec || rec.runId !== runId) return sendJson(res, 404, { error: 'Unknown MCP session.' });
      return rec.transport.handleRequest(req, res);
    }

    res.writeHead(405, { allow: 'GET, POST, DELETE' });
    res.end();
  }
}

module.exports = { CodexMcpBridge, normalizeToolResult };
