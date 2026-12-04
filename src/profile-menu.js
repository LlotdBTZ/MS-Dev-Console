// The profile menu's arrangement: the order its rows come in, and which rows
// are folded away out of the normal list.
//
// It is a view preference of the whole app, held ONCE in the store, never in a
// profile's silo (src/silos.js): nothing about a profile's engine, model,
// effort, mode or accounts is here, and nothing here changes what a profile
// can do. A hidden profile keeps its sign-ins, its scheduled background runs,
// its tickets and its delegation, and every other list in the app still shows
// it. Only the menu that the profile chip opens reads this record.
//
//   store.data.profileMenu    { order: [profileId, ...], hidden: { [profileId]: true } }
//
// One order for every cloud rather than one per cloud: the menu only ever
// shows one cloud's profiles, so what matters is where each profile sits
// relative to the others in its own cloud, and one list holds that for all of
// them. The page sends the whole list back when the operator moves a row, and
// the rows of the clouds not on screen keep the places they had in it.
//
// main owns the record and is the only one that writes it. What the page sends
// is checked here in full before a byte of it is kept: an order that names
// every tenant profile in this install once and nothing else, a hidden set of
// only those ids, and a real true or false for every hidden flag. Anything else
// is refused whole and changes nothing, so a stale page or a malformed call can
// never leave a half-written record.
//
// Pure: no Electron, no filesystem. main.js loads Electron and no test can
// require it, so the decisions live here where a headless test can
// reach them.
'use strict';
const { plainObject } = require('./values');

const KEY = 'profileMenu';

// Refusals are fixed text, so nothing a caller sent can end up inside one.
const REFUSED = Object.freeze({
  sender: 'The profile menu can only be arranged from the main Microsoft Dev Console window.',
  shape: 'The profile menu arrangement was not an order and a hidden set.',
  order: 'The profile menu order was not a list of profile ids.',
  unknown: 'The profile menu arrangement named a profile this install does not have.',
  duplicate: 'The profile menu order named the same profile twice.',
  incomplete: 'The profile menu order left out a profile this install has.',
  hidden: 'The profile menu hidden set was not a set of profile ids.',
  flag: 'The profile menu hidden set held a value that was not true or false.',
});

// The tenant profiles, in the order the store lists them, which is the order
// they were made in. Kinded workspace profiles (the Dashboard, Mailboxes, the
// Ticket Center and the Playbook Center) are never in the menu, so an id of one
// is as foreign to this record as an id that names nothing at all.
function tenantIds(store) {
  const list = store && store.data && Array.isArray(store.data.profiles) ? store.data.profiles : [];
  const out = [];
  for (const p of list) {
    if (p && typeof p.id === 'string' && p.id && !p.kind) out.push(p.id);
  }
  return out;
}

// What the store holds, read without trusting it. A record that is missing or
// damaged (hand-edited, or written by something else) reads as no arrangement
// at all, which is the menu exactly as it was before this existed: every
// profile shown, in the order they were made.
function saved(store) {
  const rec = store && store.data && plainObject(store.data[KEY]) ? store.data[KEY] : null;
  const order = rec && Array.isArray(rec.order) ? rec.order.filter((id) => typeof id === 'string' && id) : [];
  const hidden = new Set();
  if (rec && plainObject(rec.hidden)) {
    for (const id of Object.keys(rec.hidden)) if (rec.hidden[id] === true) hidden.add(id);
  }
  return { order, hidden };
}

// The arrangement as the page is given it, on every state push.
//
// The order covers every tenant profile in every cloud, once each. An id the
// saved order names that is no longer a profile - one deleted since - is
// skipped, and a profile the saved order does not name - one made since - goes
// to the end, so a new profile always turns up last in its cloud's menu. The
// hidden set likewise names only profiles that still exist.
function view(store) {
  const ids = tenantIds(store);
  const known = new Set(ids);
  const s = saved(store);
  const order = [];
  const placed = new Set();
  for (const id of s.order) {
    if (known.has(id) && !placed.has(id)) { placed.add(id); order.push(id); }
  }
  for (const id of ids) {
    if (!placed.has(id)) { placed.add(id); order.push(id); }
  }
  const hidden = {};
  for (const id of s.hidden) if (known.has(id)) hidden[id] = true;
  return { order, hidden };
}

function refuse(error) {
  return { ok: false, error };
}

// Checks what the page sent: { order: [profileId, ...], hidden: { [profileId]: boolean } }.
//
// The order is the whole order: every tenant profile this install has, in every
// cloud, once each. The page is pushed that full list (view() above) and sends
// it back with its own cloud's rows moved, so an order that leaves a profile out
// - an empty one included - is not an arrangement the page could have meant. It
// may never name something that is not there, name a profile twice, or leave
// one out, since each means the page is not showing what main holds and
// whatever it asked for is a guess. A profile made between the push and the
// click cannot happen from the page, whose menu is modal and closes for New
// profile; were it to happen some other way, the refusal puts the menu back to
// main's record, which already lists the new profile, and the operator moves
// the row again.
//
// A false flag is accepted and kept as nothing: not hidden is the default, and
// the record only ever holds the profiles that are.
function check(store, arg) {
  if (!plainObject(arg)) return refuse(REFUSED.shape);
  for (const k of Object.keys(arg)) {
    if (k !== 'order' && k !== 'hidden') return refuse(REFUSED.shape);
  }
  if (!Array.isArray(arg.order)) return refuse(REFUSED.order);
  if (!plainObject(arg.hidden)) return refuse(REFUSED.hidden);
  const known = new Set(tenantIds(store));
  const order = [];
  const seen = new Set();
  // An index loop, not for...of, so a hole in a sparse array is read as the
  // undefined it is and refused, rather than skipped.
  for (let i = 0; i < arg.order.length; i++) {
    const id = arg.order[i];
    if (typeof id !== 'string' || !known.has(id)) return refuse(REFUSED.unknown);
    if (seen.has(id)) return refuse(REFUSED.duplicate);
    seen.add(id);
    order.push(id);
  }
  // Every id in it is known and none is there twice, so it names every profile
  // exactly when it is as long as the list of them.
  if (order.length !== known.size) return refuse(REFUSED.incomplete);
  const hidden = {};
  for (const id of Object.keys(arg.hidden)) {
    if (!known.has(id)) return refuse(REFUSED.unknown);
    const flag = arg.hidden[id];
    if (typeof flag !== 'boolean') return refuse(REFUSED.flag);
    if (flag) hidden[id] = true;
  }
  return { ok: true, record: { order, hidden } };
}

// Checks and, only when every part of it passes, keeps it. The caller pushes
// state on success, as it does for every other setting.
function save(store, arg) {
  const r = check(store, arg);
  if (!r.ok) return r;
  store.data[KEY] = r.record;
  if (typeof store.save === 'function') store.save();
  return { ok: true };
}

module.exports = { KEY, REFUSED, view, check, save };
