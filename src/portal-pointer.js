// Rules for the agent's pointer tools, portal_click_at and portal_type_at:
// which screenshot a point may be taken from, how a point on it maps to the
// page, and which keys may be pressed.
//
// portal_click and portal_type act on a ref from the element map, and fire
// the click from script. That misses controls the map cannot see (a canvas, a
// custom widget, a control drawn without a role) and controls that ignore a
// scripted click. The pointer tools work the way a person does instead: the
// agent looks at a screenshot, picks a point, and a real mouse and keyboard
// event goes to the page at that point. What sits under the point is checked
// in the page before anything is sent (src/main.js, portalClickAt).
//
// A point is only as good as the picture it was read from. Blades slide in,
// lists load and pages scroll, so a point from an older picture can land on
// a different control. A point is therefore only taken from the latest
// screenshot of that tab, while it is fresh and the page is still at the
// address it showed. Every other portal action makes the picture stale.
//
// Pure and Electron-free so it can be tested: main.js supplies the view.
'use strict';

// How long a screenshot stays usable for picking a point.
const SHOT_MAX_AGE_MS = 120 * 1000;

// Records a screenshot for later points. imgW and imgH are the picture's
// size in pixels as the agent sees it, cssW and cssH the page viewport's in
// CSS pixels at the same moment, url the page's address then. Returns the
// record main.js keeps on the view.
function makeShot(id, { imgW, imgH, cssW, cssH, url, at }) {
  return { id: String(id), imgW, imgH, cssW, cssH, url: String(url || ''), at };
}

// Maps a point on a screenshot to the page, or explains why it cannot. shot
// is the view's latest record (or null), args the agent's { shot, x, y },
// page the view's address now and now the clock; maxAgeMs, when given,
// replaces SHOT_MAX_AGE_MS (a point approved on a card is checked against
// what the card showed instead of the clock). Returns { x, y } in the
// page's CSS pixels, whole pixels (DOM.getNodeForLocation takes integers;
// the centre of the screenshot pixel, rounded down), or { error }.
function pointOnPage(shot, args, { url, now, maxAgeMs = SHOT_MAX_AGE_MS }) {
  const a = args || {};
  if (!shot) return { error: 'No screenshot to pick a point from. Call current_page with screenshot: true, then use the id it gives.' };
  if (String(a.shot) !== shot.id) return { error: `That screenshot is no longer the latest one (the latest is ${shot.id}). Take a fresh one with current_page (screenshot: true) and pick the point on it.` };
  if (now - shot.at > (maxAgeMs === undefined ? SHOT_MAX_AGE_MS : maxAgeMs)) return { error: 'That screenshot is too old to click on. Take a fresh one with current_page (screenshot: true).' };
  if (String(url || '') !== shot.url) return { error: 'The page has moved on since that screenshot. Take a fresh one with current_page (screenshot: true).' };
  const x = Number(a.x);
  const y = Number(a.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { error: 'x and y must be numbers: pixels on the screenshot.' };
  if (x < 0 || y < 0 || x >= shot.imgW || y >= shot.imgH) return { error: `That point is outside the screenshot, which is ${shot.imgW} x ${shot.imgH} pixels.` };
  if (!(shot.imgW > 0 && shot.imgH > 0 && shot.cssW > 0 && shot.cssH > 0)) return { error: 'That screenshot has no size to map from. Take a fresh one.' };
  return {
    x: Math.floor((Math.floor(x) + 0.5) * (shot.cssW / shot.imgW)),
    y: Math.floor((Math.floor(y) + 0.5) * (shot.cssH / shot.imgH)),
  };
}

// The keys portal_type_at may press after typing, as Chrome DevTools
// Protocol key events. A short list on purpose: enough to submit a search,
// leave a field, close a menu or move through a list, and nothing that can
// run a browser command (no modifier combinations).
const KEYS = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
};
const KEY_NAMES = Object.keys(KEYS);

// The key event for a key name, or null for one that is not on the list.
function keyEvent(name) {
  return Object.prototype.hasOwnProperty.call(KEYS, name) ? KEYS[name] : null;
}

// Select-all before typing, so the field ends up holding the text and not
// the text appended to what was there. Control+A selects inside the focused
// field only.
const SELECT_ALL = { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 };

// Where a point lands inside an embedded frame, from the frame element's
// content box in the parent's coordinates (a CDP quad: eight numbers, the
// four corners clockwise from top left). The frame must be drawn upright and
// unscaled, as portal blades are; a rotated or scaled frame is refused
// rather than guessed at. innerW and innerH are the frame's own viewport size
// in its CSS pixels. Returns { x, y } inside the frame, or null.
function pointInFrame(quad, x, y, innerW, innerH) {
  if (!Array.isArray(quad) || quad.length !== 8 || !quad.every(Number.isFinite)) return null;
  const [x1, y1, x2, y2, x3, y3, x4, y4] = quad;
  const flat = (a, b) => Math.abs(a - b) < 0.5;
  if (!flat(y1, y2) || !flat(x2, x3) || !flat(y3, y4) || !flat(x4, x1)) return null;
  const w = x2 - x1;
  const h = y4 - y1;
  if (!(w > 0 && h > 0)) return null;
  if (Number.isFinite(innerW) && innerW > 0 && Math.abs(w - innerW) > 1.5) return null;
  if (Number.isFinite(innerH) && innerH > 0 && Math.abs(h - innerH) > 1.5) return null;
  // Whole pixels, as DOM.getNodeForLocation takes them.
  const fx = Math.floor(x - x1);
  const fy = Math.floor(y - y1);
  if (fx < 0 || fy < 0 || fx >= w || fy >= h) return null;
  return { x: fx, y: fy };
}

// The frames of one CDP frame tree as id -> { url, parentId }. A session's
// tree holds its own document's frame and every frame that renders in the
// same process; a frame from another site is a session of its own.
function frameIndex(tree) {
  const out = new Map();
  const walk = (node, parentId) => {
    if (!node || !node.frame) return;
    out.set(node.frame.id, { url: node.frame.url || '', parentId });
    for (const c of node.childFrames || []) walk(c, node.frame.id);
  };
  walk(tree && tree.frameTree, undefined);
  return out;
}

// May the pointer act in the frame frameId of this tree? Every frame from it
// up to the tree's root must be drivable: the root by rootOk (the top page's
// isDrivableUrl at the top level, isDrivableFrameUrl inside an embedded
// frame's own session), the rest by frameOk. A frame missing from the tree
// is refused.
function frameChainOk(frames, frameId, rootOk, frameOk) {
  let id = frameId;
  for (let depth = 0; depth < 32; depth++) {
    const f = frames.get(id);
    if (!f) return false;
    const last = f.parentId === undefined;
    if (!(last ? rootOk(f.url) : frameOk(f.url))) return false;
    if (last) return true;
    id = f.parentId;
  }
  return false;
}

module.exports = { SHOT_MAX_AGE_MS, makeShot, pointOnPage, KEY_NAMES, keyEvent, SELECT_ALL, pointInFrame, frameIndex, frameChainOk };
