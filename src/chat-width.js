// How wide the assistant's chat panel is drawn in the main window. A view
// preference of the whole app, held once in the store like the terminal
// panel's height (src/terminals.js panelView) and the profile menu's
// arrangement (src/profile-menu.js), never in a profile's silo: one panel
// serves every profile, and its width changes nothing the assistant can do.
//
//   store.data.assistantPanel    { width: number }
//
// The page keeps the width drawn inside the window as it is now (chatClampW in
// src/renderer/app.js): the portal always keeps its share. This module only
// keeps what is saved within the panel's own bounds.
'use strict';
const { plainObject } = require('./values');

const KEY = 'assistantPanel';
// minW keeps the header's controls on one row; defaultW is the width the panel
// had before it could be resized.
const LIMITS = Object.freeze({ minW: 320, maxW: 1600, defaultW: 400 });

const REFUSED = Object.freeze({
  sender: 'The chat width can only be set from the main Microsoft Dev Console window.',
  shape: 'The chat width was not a number of pixels.',
});


function clampWidth(w) {
  return Math.max(LIMITS.minW, Math.min(LIMITS.maxW, Math.round(w)));
}

// What the store holds, read without trusting it: a missing or damaged record
// is the default width.
function view(store) {
  const rec = store && store.data && plainObject(store.data[KEY]) ? store.data[KEY] : {};
  const w = Number(rec.width);
  return { width: typeof rec.width === 'number' && Number.isFinite(w) ? clampWidth(w) : LIMITS.defaultW };
}

// The page sends { width }. Anything else is refused whole and keeps nothing.
// The width is kept in range rather than refused, since a drag past either end
// is the operator meaning "as far as it goes".
function save(store, arg) {
  if (!plainObject(arg) || Object.keys(arg).length !== 1 || typeof arg.width !== 'number' || !Number.isFinite(arg.width)) {
    return { ok: false, error: REFUSED.shape };
  }
  store.data[KEY] = { width: clampWidth(arg.width) };
  if (typeof store.save === 'function') store.save();
  return { ok: true, width: store.data[KEY].width };
}

module.exports = { KEY, LIMITS, REFUSED, view, save };
