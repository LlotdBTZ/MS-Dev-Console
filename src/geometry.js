// Where the window should open, given what it saved and what monitors exist now.
//
// The saved rectangle used to be handed to BrowserWindow unchecked. On a docked
// laptop that is not cosmetic: this machine's two external monitors sit ABOVE
// the primary, so a window last placed there saves y=-1156. Undock, and that
// rectangle is nowhere. The window opens off-screen with no title bar to grab
// and no way back except editing the store by hand.
//
// Kept free of Electron imports so the placement rules can be tested against a
// real monitor layout rather than only discovered on someone's desk.
'use strict';

// How much of the window has to land on a connected display for the saved
// position to be worth honouring. This is not "is it visible at all" - a
// one-pixel sliver is visible and useless. It is "can the operator grab it and
// drag it back", so the slice has to be big enough to hold a piece of the title
// bar.
const MIN_VISIBLE_W = 240;
const MIN_VISIBLE_H = 140;

// The top strip of the window is the part that matters for grabbing it: the
// window has no native frame, so its 44 px bar (BAR_H in main.js) is the only
// drag region and holds the caption buttons. A window can overlap a display by
// a large area and still be unreachable when that area is its bottom and the
// bar is above the screen, which is exactly what a window straddling down from
// a monitor above the primary saves.
const TITLE_STRIP_H = 44;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function overlapArea(a, b) {
  if (!a || !b) return 0;
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

function placeWindow(saved, displays, defaults = {}) {
  const dw = defaults.width || 1440;
  const dh = defaults.height || 900;
  const minW = defaults.minWidth || 0;
  const minH = defaults.minHeight || 0;
  const areas = Array.isArray(displays) ? displays.map((d) => d && d.workArea).filter(Boolean) : [];

  // Size first, and independently of position: a saved size stays useful even
  // when the monitor it was saved on is gone.
  let width = num(saved && saved.width) || dw;
  let height = num(saved && saved.height) || dh;
  if (areas.length) {
    // Never larger than the biggest display can show, or the window's own edges
    // hang past the screen and its controls go with them.
    width = Math.min(width, Math.max(...areas.map((a) => a.width)));
    height = Math.min(height, Math.max(...areas.map((a) => a.height)));
  }
  // The window enforces its own minimums; handing it less is a disagreement
  // between the saved state and the constructor, resolved here rather than
  // silently by Electron.
  width = Math.max(width, minW);
  height = Math.max(height, minH);

  const out = { width, height, maximized: !!(saved && saved.maximized) };

  const x = num(saved && saved.x);
  const y = num(saved && saved.y);
  if (x === null || y === null || !areas.length) {
    // Leaving x and y off is how Electron is asked to centre on the primary
    // display, which is the right answer whenever the saved spot cannot be
    // trusted. Undefined rather than absent so the shape is predictable.
    out.x = undefined;
    out.y = undefined;
    return out;
  }

  const rect = { x, y, width, height };
  // The whole height of the title strip has to land on one display, with at
  // least MIN_VISIBLE_W of its width, so the operator has something to drag.
  const stripH = Math.min(height, TITLE_STRIP_H);
  const strip = { x, y, width, height: stripH };
  const barOn = (a) => strip.y >= a.y && strip.y + stripH <= a.y + a.height
    && overlapArea(strip, a) >= MIN_VISIBLE_W * stripH;
  const grabbable = areas.some((a) => barOn(a) && overlapArea(rect, a) >= MIN_VISIBLE_W * MIN_VISIBLE_H);
  out.x = grabbable ? x : undefined;
  out.y = grabbable ? y : undefined;
  return out;
}

module.exports = { placeWindow, overlapArea, MIN_VISIBLE_W, MIN_VISIBLE_H, TITLE_STRIP_H };
