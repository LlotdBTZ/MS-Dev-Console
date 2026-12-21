// Which frames of a portal page the agent's portal tools may map and act in,
// and which frame a ref from the element map belongs to.
//
// Many Azure, Entra and Intune blades draw inside iframes. portal_snapshot,
// portal_click, portal_type and portal_scroll used to run in the top document
// only, so on those blades the agent saw the portal's header and menus and
// none of the controls the operator was looking at. current_page already reads
// every frame's text (combineFrameTexts in src/capture.js); this does the same
// for the element map and the actions.
//
// Every frame is checked on its own, and so is each frame around it: a frame
// is mapped or acted in only when its own address and every ancestor's pass
// isDrivableFrameUrl (src/capture.js): the top page's isDrivableUrl rule, plus
// the Azure portal's blade hosts. A portal can embed a frame from anywhere (a
// customer's API gateway, a sandbox host, about:blank), and the top page's
// address says nothing about who wrote it.
//
// What a frame's own script returns is not trusted either. A ref is only
// taken from a frame when it lies in the range that frame was given, so a
// frame cannot claim another frame's refs and steer a click there.
//
// Pure and Electron-free so it can be tested: main.js supplies the frames.
'use strict';

// The element map's size across all frames, as the top-document map has
// always been capped. When embedded frames on screen have elements of their
// own, the top document keeps at least MAIN_MAX of it and gives up the rest,
// so the portal's own menus cannot crowd the blade's controls out of the map.
// A page whose frames add nothing keeps the full MAP_MAX for its top document.
const MAP_MAX = 160;
const MAIN_MAX = 100;
// Refs from embedded frames start here, past anything the top document can
// have been given, so the top document can be mapped first with the whole
// budget and trimmed afterwards without renumbering anything.
const SUB_START = MAP_MAX;

// Reads a frame's property, treating a frame that throws (its render frame
// already disposed) as having nothing.
function prop(f, name) {
  try { return f[name]; } catch { return undefined; }
}

// How deep a frame may sit and still be checked. Portal pages nest a few
// levels; a frame deeper than this is refused rather than half checked.
const MAX_FRAME_DEPTH = 32;

// May the tools use this frame now? Not closed, and its own address and
// every ancestor's drivable. Fails closed: a frame whose properties throw
// (closed), whose parent cannot be read, or whose chain does not reach the
// top within MAX_FRAME_DEPTH is refused, so no ancestor goes unchecked.
function frameUsable(f, isDrivable) {
  let cur = f;
  for (let depth = 0; depth < MAX_FRAME_DEPTH; depth++) {
    if (!cur || prop(cur, 'detached')) return false;
    const url = prop(cur, 'url');
    if (url === undefined || !isDrivable(url)) return false;
    let parent;
    try { parent = cur.parent; } catch { return false; }
    // The top frame's parent is null; undefined means it could not be read.
    if (parent === null) return true;
    if (parent === undefined) return false;
    cur = parent;
  }
  return false;
}

// The frames to map, in ref order: the top frame first, then each embedded
// frame that frameUsable takes. A frame met twice is listed once.
function framesToMap(mainFrame, frames, isDrivable) {
  const out = [];
  const seen = new Set();
  const take = (f) => {
    if (!f || seen.has(f) || !frameUsable(f, isDrivable)) return;
    seen.add(f);
    out.push(f);
  };
  take(mainFrame);
  for (const f of Array.isArray(frames) ? frames : []) take(f);
  return out;
}

// The elements of one frame's result that it was entitled to give: a whole
// number ref in [start, start + limit), each ref once, at most limit of
// them. Anything else in what the frame returned is dropped.
function keepOwnRefs(result, start, limit) {
  const els = (result && Array.isArray(result.elements)) ? result.elements : [];
  const out = [];
  const seen = new Set();
  for (const el of els) {
    if (out.length >= limit) break;
    const ref = el && el.ref;
    if (!Number.isInteger(ref) || ref < start || ref >= start + limit || seen.has(ref)) continue;
    seen.add(ref);
    out.push(el);
  }
  return out;
}

// How many elements the embedded frames may add between them, given how
// many the top document has.
function subBudget(mainCount, { max = MAP_MAX, mainMax = MAIN_MAX } = {}) {
  return Math.max(0, max - Math.min(mainCount, mainMax));
}

// How many of its elements the top document keeps once the embedded frames
// have added subCount.
function mainKeep(mainCount, subCount, { max = MAP_MAX } = {}) {
  return Math.max(0, Math.min(mainCount, max - subCount));
}

// Builds one element map out of the frames' kept elements, and records which
// frame each ref belongs to. parts is [{ frame, host, elements }] in ref
// order, part 0 being the top frame (host ''); each part's elements have
// already been through keepOwnRefs, so no two parts' ranges overlap. The
// map's address and title are the tab's. An embedded frame's elements carry
// that frame's host, so the agent can tell a blade's control from the
// portal's own.
function mergeFrameMaps(parts, { url = '', title = '' } = {}) {
  const elements = [];
  const ranges = [];
  for (const p of Array.isArray(parts) ? parts : []) {
    const els = (p && Array.isArray(p.elements)) ? p.elements : [];
    if (!els.length) continue;
    let lo = Infinity;
    let hi = -Infinity;
    for (const el of els) {
      elements.push(p.host ? { ...el, frame: p.host } : el);
      if (el.ref < lo) lo = el.ref;
      if (el.ref > hi) hi = el.ref;
    }
    ranges.push({ from: lo, to: hi, frame: p.frame });
  }
  return { map: { url, title, elements }, ranges };
}

// The frame a ref was given out in, by the latest map, or null when no frame
// holds it (a ref from an older map, one trimmed from the map, or one the
// agent made up).
function frameForRef(ranges, ref) {
  const n = Number(ref);
  if (!Number.isInteger(n)) return null;
  for (const r of Array.isArray(ranges) ? ranges : []) {
    if (n >= r.from && n <= r.to) return r.frame;
  }
  return null;
}

// Is an embedded frame on screen, from what the probe in it measured? shown
// is the area of the frame's viewport that is visible in the top page, or -1
// when the page as a whole is hidden (a profile not on screen: its view does
// no rendering, so nothing could be measured). A hidden page's frames are
// all taken, as the top document is: the agent works background profiles
// too, and there it has no screen to match.
function frameOnScreen(shown) {
  const n = Number(shown);
  return n < 0 || n > 0;
}

// Out of the frames' scroll measurements ([{ frame, area, shown }] in ref
// order), the frame whose biggest scrolling panel is largest where it can be
// seen: a panel counts for no more than its frame shows of it. A tie keeps
// the earlier frame, so the top document wins when nothing embedded is
// bigger. Returns null when nothing scrolls anywhere on screen.
function frameToScroll(measures) {
  let best = null;
  let bestArea = 0;
  for (const m of Array.isArray(measures) ? measures : []) {
    let a = Number(m && m.area) || 0;
    if (m && m.shown !== undefined) {
      const s = Number(m.shown);
      if (!frameOnScreen(s)) continue;
      if (s > 0) a = Math.min(a, s);
    }
    if (a > bestArea) {
      bestArea = a;
      best = m.frame;
    }
  }
  return best;
}

module.exports = {
  MAP_MAX, MAIN_MAX, SUB_START,
  frameUsable, framesToMap, keepOwnRefs, subBudget, mainKeep, mergeFrameMaps, frameForRef, frameOnScreen, frameToScroll,
};
