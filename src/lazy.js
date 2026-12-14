// Loading heavy dependencies on first use instead of at startup.
//
// WHY. Everything main.js requires is loaded before Electron is ready, so it
// all sits between the double-click and the window. Measured on a dev machine,
// three of ~70 requires cost ~430 of ~510 ms: zod and the MCP SDK (pulled in by
// assistant.js, subtask-run.js and codex-mcp.js), docx (the write-document
// tool) and electron-updater. None of them is needed until an agent runs, a
// document is written or an update check starts, all of which happen after
// the window is up. flightdeck-perf.log's "perf startup" line shows the effect.
'use strict';

/**
 * A stand-in for a module namespace whose real module loads the first time a
 * property is read from it, so `const z = lazyModule(() => require('zod').z)`
 * keeps every `z.string()` call site unchanged.
 *
 * Only for namespaces of plain functions (zod's z): a method reached through
 * the proxy is called with `this` set to the proxy, so a class instance whose
 * methods read or write `this` (electron-updater's autoUpdater) must not be
 * wrapped this way; use lazyValue and call it where the object is used.
 */
function lazyModule(load) {
  const get = lazyValue(load);
  return new Proxy({}, {
    get: (_t, key) => get()[key],
    has: (_t, key) => key in get(),
  });
}

/** A memoized getter: make() runs once, on the first call. */
function lazyValue(make) {
  let done = false;
  let value;
  return () => {
    if (!done) { value = make(); done = true; }
    return value;
  };
}

module.exports = { lazyModule, lazyValue };
