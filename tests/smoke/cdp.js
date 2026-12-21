// A minimal Chrome DevTools Protocol client for the smoke tests: list a
// running app's pages, find one, and attach to evaluate, screenshot and record
// console errors. Node built-ins only (fetch, WebSocket; Node 22+).
'use strict';
const fs = require('fs');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function targets(port) {
  try { return await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); } catch { return null; }
}

async function findPage(port, pred, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const hit = ((await targets(port)) || []).find((t) => t.type === 'page' && pred(t.url));
    if (hit) return hit;
    await sleep(400);
  }
  return null;
}

const isMain = (u) => u.startsWith('file:') && u.includes('index.html') && !u.includes('view=assistant');
const isPopout = (u) => u.includes('view=assistant');

// One page: evaluate (awaits promises, returns by value), shot (PNG into
// shotsDir), ready (waits for the preload bridge), and errors (every console
// error and uncaught exception the page has reported since attaching).
async function attach(target, label, shotsDir) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('could not attach to ' + label)); });
  let next = 0;
  const pending = new Map();
  const errors = [];
  // A page that goes away (the app crashed or was closed) fails every call still
  // waiting on it and every later one. Left unsettled, they would let Node run
  // out of work and exit 0, which reads as a pass.
  let closed = false;
  ws.onclose = () => {
    closed = true;
    for (const p of pending.values()) p.rej(new Error('the ' + label + ' page closed'));
    pending.clear();
  };
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) {
      const p = pending.get(d.id);
      pending.delete(d.id);
      if (d.error) p.rej(new Error(d.error.message)); else p.res(d.result);
      return;
    }
    if (d.method === 'Runtime.exceptionThrown') {
      const x = d.params.exceptionDetails;
      errors.push('exception: ' + String((x.exception && x.exception.description) || x.text).split('\n')[0]);
    }
    if (d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') {
      errors.push('console.error: ' + d.params.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 200));
    }
    if (d.method === 'Log.entryAdded' && d.params.entry.level === 'error') errors.push('log: ' + d.params.entry.text.slice(0, 200));
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    if (closed) { rej(new Error('the ' + label + ' page closed')); return; }
    const id = ++next;
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable').catch(() => {});
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(shotsDir, name + '.png');
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    return file;
  };
  const ready = () => evaluate(`new Promise((r) => { const t = () => (window.cockpit && document.readyState === 'complete') ? r() : setTimeout(t, 200); t(); })`);
  return { label, evaluate, shot, ready, errors, close: () => ws.close() };
}

// A pass/fail recorder that prints as it goes.
function checker() {
  const results = [];
  const check = (name, pass, detail) => {
    results.push({ name, pass: !!pass });
    console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail ? '  - ' + detail : ''));
    return !!pass;
  };
  const failed = () => results.filter((r) => !r.pass).length;
  const summary = () => `${results.length - failed()}/${results.length} checks passed`;
  return { check, failed, summary };
}

module.exports = { sleep, targets, findPage, attach, checker, isMain, isPopout };
