// A model server running on this computer, for a Custom API connection that
// points at one (http://localhost). The operator may give such a connection a
// start script and a stop script; the assistant panel then shows a button that
// runs them and a status read from the server itself.
//
// WHAT RUNS, AND WHO DECIDES. Only a script path the operator saved on the
// connection, from its settings dialog. The page asks main to start or stop a
// connection BY ID and never passes a path; the agent has no tool that reads,
// changes or runs either script; and the script runs with no arguments, so
// nothing typed in a conversation can reach its command line.
'use strict';
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

// How long the status check waits. A server that is up answers /models at
// once, even mid-generation: the HTTP side has its own threads.
const STATUS_TIMEOUT_MS = 3000;
// A start script may wait for the model to load before it exits; Bonsai's
// waits up to three minutes. Five is the ceiling for any of them.
const SCRIPT_TIMEOUT_MS = 5 * 60 * 1000;
const OUTPUT_CHARS = 600;

// How each kind of script is run. PowerShell with the profile skipped and the
// execution policy relaxed for this one process only, because a script the
// operator wrote on this machine is exactly what the policy is meant to allow
// and Windows' default would refuse every .ps1 here.
function commandFor(script) {
  const ext = path.extname(String(script || '')).toLowerCase();
  if (ext === '.ps1') return { file: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script] };
  if (ext === '.bat' || ext === '.cmd') return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/c', script] };
  if (ext === '.exe') return { file: script, args: [] };
  return null;
}

// 'running' when the server answers, 'loading' while it says it is still
// loading its model (llama.cpp answers 503 until then), 'stopped' when nothing
// is listening, and 'unresponsive' when something is listening but does not
// answer in time.
async function status(baseUrl, { fetchImpl = fetch, timeoutMs = STATUS_TIMEOUT_MS } = {}) {
  const url = String(baseUrl || '').replace(/\/+$/, '') + '/models';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { method: 'GET', signal: controller.signal });
    return res.status === 503 ? 'loading' : 'running';
  } catch (err) {
    return controller.signal.aborted ? 'unresponsive' : 'stopped';
  } finally {
    clearTimeout(timer);
  }
}

// Runs one script to completion. Resolves { ok, code, output } and never
// rejects: a script that fails is reported, not thrown, so the button always
// comes back.
function runScript(script, { execFileImpl = execFile, exists = fs.existsSync, timeoutMs = SCRIPT_TIMEOUT_MS } = {}) {
  const command = commandFor(script);
  if (!command) return Promise.resolve({ ok: false, code: null, output: 'The script must be a .ps1, .bat, .cmd or .exe file.' });
  if (!exists(script)) return Promise.resolve({ ok: false, code: null, output: `${script} does not exist.` });
  return new Promise((resolve) => {
    execFileImpl(command.file, command.args, { windowsHide: true, timeout: timeoutMs, cwd: path.dirname(script) }, (err, stdout, stderr) => {
      const output = (String(stdout || '') + String(stderr || '')).trim().slice(-OUTPUT_CHARS);
      if (!err) return resolve({ ok: true, code: 0, output });
      resolve({
        ok: false,
        code: typeof err.code === 'number' ? err.code : null,
        output: err.killed ? `The script did not finish within ${Math.round(timeoutMs / 60000)} minutes.` : (output || String(err.message || err)),
      });
    });
  });
}

module.exports = { status, runScript, commandFor, STATUS_TIMEOUT_MS, SCRIPT_TIMEOUT_MS };
