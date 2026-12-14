'use strict';
// Shared by every renderer script: the element helpers, the state the
// pushes fill, whether this window is the popped-out assistant, the fault
// reporter, the overlay tracker and the press handler. Loaded first.
//
// One of the renderer scripts index.html loads in order (core.js first,
// app.js last). They are classic scripts sharing one global scope, so a name
// declared at the top of one is visible in the others. Code that runs while
// this file loads may only use names from this file or one loaded before it;
// functions called later, from events and state pushes, may use any.

const $ = (id) => document.getElementById(id);

// A new element with an optional class and text. text is set as textContent,
// never as HTML, so nothing passed here is ever parsed as markup.
function elem(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

// Keeps Tab inside a dialog. stops are its focusable controls in tab order.
// From the dialog itself, from anything outside it, or from a control that has
// just been disabled or hidden, Tab starts at the first stop and Shift+Tab at
// the last; at either end it wraps round. Anywhere else Tab is left to the
// browser. stop: also stop the event, for the capture-phase handlers that must
// keep the page's other key handlers out while their dialog is open.
function wrapTab(e, stops, { stop = false } = {}) {
  const i = stops.indexOf(document.activeElement);
  if (e.shiftKey ? i <= 0 : i < 0 || i === stops.length - 1) {
    e.preventDefault();
    if (stop) e.stopPropagation();
    (e.shiftKey ? stops[stops.length - 1] : stops[0]).focus();
  }
}
let state = null;
let modalCtx = null;

// This same renderer serves two windows. In the popout it shows ONLY the
// assistant, filling the window, so long answers get real width to read in.
// The portal views are native layers owned by the main window, so anything that
// resizes or hides them must stay a no-op here.
const POPOUT = new URLSearchParams(location.search).get('view') === 'assistant';
// The assistant engines, and the one to fall back to for a value that is not
// one of them (a stale dataset value, an event from an older build).
const ENGINES = ['claude', 'codex', 'custom'];
const engineOr = (v, fallback = 'claude') => (ENGINES.includes(v) ? v : fallback);

// This window had no error surface: no onerror, no unhandledrejection, and the
// app ships no devtools. render() runs top to bottom on every state push, so an
// exception part way through leaves the UI drawn but stale and unresponsive to
// everything after the throw - which from the operator's seat is a frozen page,
// with nothing anywhere to say why. Report both kinds of fault to main, which
// writes them to a log beside the store. Never let the reporter itself throw.
for (const [event, extract] of [
  ['error', (e) => ({ message: e.message, source: e.filename, line: e.lineno, column: e.colno, stack: e.error && e.error.stack })],
  ['unhandledrejection', (e) => ({ message: 'Unhandled rejection: ' + (e.reason && e.reason.message ? e.reason.message : String(e.reason)), stack: e.reason && e.reason.stack })],
]) {
  window.addEventListener(event, (e) => {
    try { window.cockpit.logError({ ...extract(e), where: POPOUT ? 'assistant-popout' : 'main-window' }); } catch {}
  });
}

// Overlays that cover the portal (which is a native layer above HTML) must hide
// the active portal view while open. The renderer tracks the set of open
// overlays by name and sends main a single aggregate boolean, so re-opening or
// double-closing an overlay can never leave the portal stuck hidden.
const openOverlays = new Set();
function setModal(name, on) {
  if (POPOUT) return; // this window has no portal underneath to uncover
  const was = openOverlays.size > 0;
  if (on) openOverlays.add(name); else openOverlays.delete(name);
  const now = openOverlays.size > 0;
  if (was !== now) window.cockpit.modal(now);
}

// The portal is a native layer above this HTML, and a click arriving while it
// holds focus can be consumed activating the renderer instead of reaching the
// button. So a press has to be taken from EITHER pointerdown or click,
// whichever survives, while still firing the action only once.
//
// The first attempt used a `handled` latch set on pointerdown and cleared in
// the click handler, and it stuck: these buttons HIDE THEMSELVES when pressed,
// so the synthesized click never lands on them, the latch is never cleared, and
// it sits true forever. The next press whose pointerdown the portal swallows
// then hits a stale latch and is eaten - which is why the Files close button
// kept needing a second press.
//
// Coalescing on time instead has no state to get stuck in. Whichever event
// arrives first acts; a second event for the same physical press falls inside
// the window and is ignored; and a genuine second press is always later than
// the window, so nothing can latch.
const PRESS_COALESCE_MS = 400;
function onPress(el, fn) {
  let last = 0;
  const fire = () => {
    const now = Date.now();
    if (now - last < PRESS_COALESCE_MS) return;
    last = now;
    fn();
  };
  el.addEventListener('pointerdown', (e) => { if (e.button === 0) fire(); });
  el.addEventListener('click', fire);
}
