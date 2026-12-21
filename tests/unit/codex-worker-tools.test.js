// What a Codex subtask worker, and a restricted main run, can call, asked of the
// bundled codex binary itself.
//
// A worker's reach rests on Codex's own feature flags and config keys
// (CODEX_WORKER_FEATURES and CODEX_WORKER_AGENTS in src/subtasks.js), and those
// drift between Codex versions: 0.173.0 deprecated multi_agent and gave workers
// spawn_agent and five other agent tools that the old flags no longer removed.
// So this renders the worker's prompt with `codex debug prompt-input`, which
// makes no model call and needs no sign-in, under the settings a worker runs
// with (the same config keys, a read-only sandbox, approval never, web search
// off) and compares the tools it offers with allowlists. A tool a later version
// adds fails here until someone decides it is acceptable for a worker.
//
// Codex 0.173 delivers tools inside the prompt: top-level tools, and the tools
// nested in `exec` (a JavaScript sandbox that calls them), listed in its
// description. A control run with default settings must show exec_command, so a
// version that stops printing tools there fails instead of passing on an empty
// list. The cockpit MCP server is not running here, so its tools are not listed;
// they pass Flightdeck's gate anyway.
//
// It runs with a throwaway CODEX_HOME, so the developer's own Codex config and
// sign-in are never read. The restricted main run (read mode, background, the
// Mailboxes, Ticket and Dashboard agents) keeps the shell but must lose Codex's
// sub-agents, which an unrestricted run still has.
//
// Skipped when the platform's codex binary is not
// installed (npm install without optional dependencies).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { Assistant } = require('../../src/assistant');

// The tools a worker may see. Everything else the worker can reach is the
// cockpit server's, which goes through _canUseTool. Codex 0.176 dropped the
// synchronous request_user_input (its _async form stays), which only narrows
// what a worker can call; Flightdeck never relied on either.
const WORKER_TOP = ['functions.exec', 'functions.request_user_input_async', 'functions.send_message_to_user_async', 'functions.wait'];
// apply_patch is refused by the read-only sandbox; the MCP resource tools reach
// only the servers the worker is given (the cockpit); the clock reads the time.
const WORKER_NESTED = ['apply_patch', 'clock__curr_time', 'list_mcp_resource_templates', 'list_mcp_resources', 'read_mcp_resource'];

function codexBinary() {
  if (process.platform !== 'win32') return null; // the app ships for Windows only
  const pkg = process.arch === 'arm64' ? '@openai/codex-win32-arm64' : '@openai/codex-win32-x64';
  const triple = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  try {
    const exe = path.join(path.dirname(require.resolve(`${pkg}/package.json`)), 'vendor', triple, 'bin', 'codex.exe');
    return fs.existsSync(exe) ? exe : null;
  } catch {
    return null;
  }
}

// The config the app really builds, as --config overrides the way the Codex SDK
// passes an object: nested keys dotted, booleans bare. mcp_servers is left out
// because the cockpit server is not running here.
const MCP = { url: 'http://127.0.0.1:1/mcp', authorization: 'Bearer test' };
const proto = Assistant.prototype;
function overrides(config) {
  const args = [];
  for (const section of ['features', 'agents']) {
    for (const [k, v] of Object.entries(config[section] || {})) args.push('-c', `${section}.${k}=${v}`);
  }
  return args;
}
const workerConfig = () => proto._codexWorkerConfig.call(proto, MCP);
const mainConfig = (profile, mode, settings) => proto._codexConfig.call(proto, MCP, proto._codexRestricted.call(proto, profile, mode, settings));
const isAgentTool = (name) => name.startsWith('collaboration.');

function toolsOf(exe, home, extra) {
  const out = execFileSync(exe, [
    'debug', 'prompt-input',
    '-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"', '-c', 'web_search="disabled"',
    ...extra, 'hello',
  ], { encoding: 'utf8', timeout: 60000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CODEX_HOME: home } });
  const items = JSON.parse(out);
  const top = [];
  let execText = '';
  const walk = (tools, prefix) => {
    for (const t of tools || []) {
      if (t.tools) walk(t.tools, (prefix ? prefix + '.' : '') + t.name);
      else {
        top.push((prefix ? prefix + '.' : '') + t.name);
        if (t.name === 'exec') execText = t.description || '';
      }
    }
  };
  for (const item of items) if (item.tools) walk(item.tools, '');
  const nested = [...execText.matchAll(/^### `([^`]+)`/gm)].map((m) => m[1]);
  return { top: top.sort(), nested: nested.sort() };
}

const exe = codexBinary();

test('a Codex worker is offered no shell and no agents of its own', { skip: exe ? false : 'the bundled codex binary is not installed' }, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-worker-tools-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  // The control: without the worker's settings the shell is offered, so the
  // listing below is one this binary really prints.
  const open = toolsOf(exe, home, []);
  assert.ok(open.nested.includes('exec_command'), `cannot see this codex version's tools (default session: top ${open.top.join(', ') || 'none'}; nested ${open.nested.join(', ') || 'none'})`);

  const worker = toolsOf(exe, home, overrides(workerConfig()));
  assert.deepEqual(worker.top, [...WORKER_TOP].sort(), 'a worker\'s top-level Codex tools changed');
  assert.deepEqual(worker.nested, [...WORKER_NESTED].sort(), 'the tools a worker can call through exec changed');
});

test('a restricted Codex run is offered no agents of its own, an unrestricted one still is', { skip: exe ? false : 'the bundled codex binary is not installed' }, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-worker-tools-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const open = toolsOf(exe, home, overrides(mainConfig({}, 'approve', {})));
  assert.ok(open.top.some(isAgentTool), `an unrestricted run shows no agent tools, so this check sees nothing (top: ${open.top.join(', ')})`);

  const restricted = [
    [{}, 'read', {}],
    [{}, 'approve', { background: true }],
    [{ kind: 'email' }, 'approve', {}],
    [{ kind: 'ticket' }, 'approve', {}],
    [{ kind: 'dashboard' }, 'approve', {}],
  ];
  for (const [profile, mode, settings] of restricted) {
    const config = mainConfig(profile, mode, settings);
    assert.deepEqual(config.agents, { enabled: false }, `${profile.kind || 'tenant'}/${mode}/${JSON.stringify(settings)} is not restricted`);
  }
  const tools = toolsOf(exe, home, overrides(mainConfig({}, 'read', {})));
  assert.deepEqual(tools.top.filter(isAgentTool), [], 'a restricted run still offers Codex agent tools');
  // Restricted runs keep Codex's shell; the read-only sandbox limits it.
  assert.ok(tools.nested.includes('exec_command'), 'a restricted run lost the shell, which this change did not mean to do');
});
