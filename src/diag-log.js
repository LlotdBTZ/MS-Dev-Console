// The diagnostics log (flightdeck-errors.log) and the layout line written to it.
//
// WHY THIS IS ITS OWN MODULE. appendDiag in main.js used to read the whole log,
// add one line and write the whole file back, trimmed to the cap, for every
// line. That was fine while lines were rare, but noteLayout writes one whenever
// the portal layout changes, and a window drag-resize changes it on every
// 'resize' event. Each step then paid a full read and rewrite of a 256 KB file
// on the main thread (about 2 ms, so some 130 ms of every second of dragging),
// and the flood of geometry lines pushed the scheduler, update and voice lines,
// the only trace an unattended run leaves, out of the tail. Both halves live
// here so a node test can hold them without loading Electron.
'use strict';

const fs = require('fs');

// An appender for one log file that keeps roughly the newest `cap` bytes.
//
// Each line is a plain append. The file is trimmed from the FRONT only when it
// grows past twice the cap: it is read once, the newest `cap` bytes are kept
// (cut forward to the next line boundary so the file starts on a whole line),
// and that is written back. So the rule stays "the newest lines are the ones
// kept", but a trim costs one rewrite per `cap` bytes of logging instead of one
// per line. Errors propagate; the caller decides that logging never raises.
function createDiagLog(file, cap = 262144) {
  const high = cap * 2;
  return function append(line) {
    fs.appendFileSync(file, line + '\n', { mode: 0o600 });
    if (fs.statSync(file).size <= high) return;
    const text = fs.readFileSync(file, 'utf8');
    let tail = text.slice(Math.max(0, text.length - cap));
    const nl = tail.indexOf('\n');
    // A single line longer than the cap has no boundary to cut at; keep it whole
    // rather than leave an empty log.
    if (nl >= 0 && nl < tail.length - 1) tail = tail.slice(nl + 1);
    fs.writeFileSync(file, tail, { mode: 0o600 });
  };
}

// Logs the settled layout, not every step on the way to it.
//
// note(sig, build) is called with the layout's signature every time a layout is
// computed. A new signature arms a trailing timer; further changes within
// `delayMs` re-arm it, so a drag-resize logs one line once the window settles,
// while a one-off change (a panel toggle, maximize, zoom) still logs within the
// delay. `build` makes the line when the timer fires, so parts read at that
// moment, like the window geometry, show the settled state. The line is kept
// rather than dropped because it is what answers a "the buttons only work at the
// bottom" report from the log.
function createLayoutNoter(write, delayMs = 500) {
  let lastSig = '';
  let timer = null;
  let build = null;
  return function note(sig, makeLine) {
    if (sig === lastSig) return;
    lastSig = sig;
    build = makeLine;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      const make = build;
      build = null;
      // A timer callback has no caller to catch for it, and a diagnostics line
      // must never raise a fault of its own (the window may be gone by now).
      try { write(make()); } catch { /* nothing to log it to */ }
    }, delayMs);
  };
}

// ONE DIAGNOSTICS SINK FOR EVERY MODULE.
//
// A failure written only with console.error is invisible in a packaged app: no
// console is attached, so a store or vault flush that failed, a token file that
// could not be written, or a drift ticket that was never filed left no trace
// anywhere an operator or a support request could find it. Modules call diag()
// instead. main installs the real writer (appendDiag, which also echoes to the
// console) with setDiagSink at startup; a line raised before that is held and
// handed over, and until a sink exists it also goes to the console.
//
// The held queue is bounded: a module that logged in a loop before main was
// ready (or in a process where main never installs a sink, such as a test)
// must not grow memory without limit. The oldest lines are dropped first.
const PENDING_MAX = 200;
let sink = null;
const pending = [];

function setDiagSink(fn) {
  sink = typeof fn === 'function' ? fn : null;
  if (!sink) return;
  while (pending.length) {
    try { sink(pending.shift()); } catch { /* logging must never raise */ }
  }
}

// Takes what console.error took: the parts are joined with spaces, an Error
// reads as its message.
function diag(...parts) {
  const text = parts.map((p) => (p instanceof Error ? p.message : String(p))).join(' ');
  if (sink) {
    try { sink(text); } catch { /* logging must never raise */ }
    return;
  }
  console.error(text);
  pending.push(text);
  if (pending.length > PENDING_MAX) pending.splice(0, pending.length - PENDING_MAX);
}

// Text from somewhere the log does not control (a stack trace, a message a
// page sent) made into one bounded line. Every log line is one line: a raw
// newline would let the text pose as a line of its own, and an unbounded one
// would push the lines that matter out of the capped log.
function oneLine(text, max = 2000) {
  const flat = String(text == null ? '' : text).replace(/\s*[\r\n]+\s*/g, ' | ');
  return flat.length > max ? flat.slice(0, max) + '...(' + (flat.length - max) + ' more)' : flat;
}

module.exports = { createDiagLog, createLayoutNoter, setDiagSink, diag, oneLine, PENDING_MAX };
