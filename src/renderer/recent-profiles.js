'use strict';
// The profile quick switch (Ctrl+Shift+P): which profiles it offers and in what
// order. Pure, so it is unit tested; the palette in app.js only draws what this
// returns and calls selectProfile with the id of the row chosen.
//
// The most recently used profile comes first, so with the box empty Enter goes
// back to the one the operator was just in, like alt-tab. A profile the operator
// hid from the profile menu is not offered here either: hiding it was a choice to
// take it out of the way.

const RECENT_PROFILES_MAX = 8;

// The recent list after `id` has just been used: it moves to the front, appears
// once, and the list is cut to `max`. Anything that is not a non-empty string is
// dropped, because the list is read back from localStorage and may hold anything.
function recordRecent(list, id, max = RECENT_PROFILES_MAX) {
  const rest = (Array.isArray(list) ? list : []).filter((x) => typeof x === 'string' && x && x !== id);
  const out = typeof id === 'string' && id ? [id, ...rest] : rest;
  return out.slice(0, max);
}

// The rows to show.
//   recent      ids, most recent first
//   profiles    [{ id, name, cloud }]: every tenant profile, in every cloud
//   currentId   the profile on screen
//   panelOpen   true while the Dashboard or a Center is showing: the profile on
//               screen is then not "where the operator is", so it is offered too
//   hidden      { id: true } for profiles hidden from the profile menu
//   query       what was typed; every word must appear in the name or cloud
//   cloudNames  { cloudId: 'GCC High' }
// Recent profiles first in recency order, then the rest in the list's own order.
function quickSwitchRows({ recent, profiles, currentId, panelOpen, hidden, query, cloudNames } = {}) {
  const hide = hidden || {};
  const names = cloudNames || {};
  const order = new Map((Array.isArray(recent) ? recent : []).map((id, i) => [id, i]));
  const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  const rows = [];
  (Array.isArray(profiles) ? profiles : []).forEach((p, i) => {
    if (!p || typeof p.id !== 'string' || !p.id) return;
    if (hide[p.id] === true) return;
    if (!panelOpen && p.id === currentId) return;
    const cloudName = names[p.cloud] || p.cloud || '';
    const hay = (String(p.name || '') + ' ' + cloudName).toLowerCase();
    if (!words.every((w) => hay.includes(w))) return;
    rows.push({ id: p.id, name: String(p.name || p.id), cloud: p.cloud || '', cloudName, recent: order.has(p.id), at: order.has(p.id) ? order.get(p.id) : Infinity, i });
  });
  rows.sort((a, b) => (a.at !== b.at ? (a.at < b.at ? -1 : 1) : a.i - b.i));
  return rows.map(({ at, i, ...row }) => row);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { RECENT_PROFILES_MAX, recordRecent, quickSwitchRows };
}
