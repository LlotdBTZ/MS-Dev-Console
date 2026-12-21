// The pointer tools' rules (src/portal-pointer.js): a point is only taken
// from the latest, fresh screenshot of a page still at the address it showed,
// it maps to the page's CSS pixels, only a short list of keys can be pressed,
// and a point is followed into an embedded frame only when the frame is drawn
// upright and unscaled and every frame up to the top is drivable.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { isDrivableUrl, isDrivableFrameUrl } = require('../../src/capture');
const { SHOT_MAX_AGE_MS, makeShot, pointOnPage, KEY_NAMES, keyEvent, SELECT_ALL, pointInFrame, frameIndex, frameChainOk } = require('../../src/portal-pointer');
const { WRITING_TOOLS, DESTRUCTIVE_TOOLS } = require('../../src/tool-classes');

const URL1 = 'https://portal.azure.com/#view/a';
const shot = makeShot('s7', { imgW: 1200, imgH: 600, cssW: 1600, cssH: 800, url: URL1, at: 1000 });

test('a point on the latest screenshot maps to the page in CSS pixels', () => {
  // Whole CSS pixels: the centre of the screenshot pixel, rounded down.
  assert.deepEqual(pointOnPage(shot, { shot: 's7', x: 0, y: 0 }, { url: URL1, now: 2000 }), { x: 0, y: 0 });
  assert.deepEqual(pointOnPage(shot, { shot: 's7', x: 600, y: 300 }, { url: URL1, now: 2000 }), { x: 800, y: 400 });
  assert.deepEqual(pointOnPage(shot, { shot: 's7', x: 599.7, y: 299.2 }, { url: URL1, now: 2000 }), { x: 799, y: 399 });
});

test('a point is refused on no screenshot, an older one, a stale one, or a page that moved on', () => {
  assert.match(pointOnPage(null, { shot: 's7', x: 1, y: 1 }, { url: URL1, now: 2000 }).error, /No screenshot/);
  assert.match(pointOnPage(shot, { shot: 's6', x: 1, y: 1 }, { url: URL1, now: 2000 }).error, /no longer the latest/);
  assert.match(pointOnPage(shot, { shot: 's7', x: 1, y: 1 }, { url: URL1, now: 1000 + SHOT_MAX_AGE_MS + 1 }).error, /too old/);
  assert.match(pointOnPage(shot, { shot: 's7', x: 1, y: 1 }, { url: URL1 + '/b', now: 2000 }).error, /moved on/);
});

test('a point approved on a card is not held to the screenshot clock', () => {
  const late = 1000 + SHOT_MAX_AGE_MS + 60 * 1000;
  assert.match(pointOnPage(shot, { shot: 's7', x: 1, y: 1 }, { url: URL1, now: late }).error, /too old/);
  assert.deepEqual(pointOnPage(shot, { shot: 's7', x: 600, y: 300 }, { url: URL1, now: late, maxAgeMs: Infinity }), { x: 800, y: 400 });
  // Everything else still holds for an approved point.
  assert.match(pointOnPage(shot, { shot: 's6', x: 1, y: 1 }, { url: URL1, now: late, maxAgeMs: Infinity }).error, /no longer the latest/);
  assert.match(pointOnPage(shot, { shot: 's7', x: 1, y: 1 }, { url: URL1 + '/b', now: late, maxAgeMs: Infinity }).error, /moved on/);
});

test('a point off the screenshot, or not a number, is refused', () => {
  for (const [x, y] of [[-1, 5], [5, -1], [1200, 5], [5, 600], ['a', 5], [NaN, 5], [Infinity, 5]]) {
    assert.ok(pointOnPage(shot, { shot: 's7', x, y }, { url: URL1, now: 2000 }).error, `${x},${y}`);
  }
  const flat = makeShot('s8', { imgW: 1200, imgH: 600, cssW: 0, cssH: 800, url: URL1, at: 1000 });
  assert.match(pointOnPage(flat, { shot: 's8', x: 1, y: 1 }, { url: URL1, now: 2000 }).error, /no size/);
});

test('only the short list of keys can be pressed, and none carries a modifier', () => {
  assert.deepEqual(KEY_NAMES, ['Enter', 'Tab', 'Escape', 'ArrowDown', 'ArrowUp']);
  for (const k of KEY_NAMES) {
    assert.equal(keyEvent(k).key, k);
    assert.ok(!keyEvent(k).modifiers, k);
  }
  for (const k of ['Delete', 'F5', 'a', 'constructor', '__proto__', '', undefined]) assert.equal(keyEvent(k), null, String(k));
  // Select-all before typing is Control+A and nothing else.
  assert.equal(SELECT_ALL.modifiers, 2);
  assert.equal(SELECT_ALL.key, 'a');
});

test('a point moves into an upright, unscaled frame, and nowhere else', () => {
  const quad = [100, 100, 500, 100, 500, 400, 100, 400];
  assert.deepEqual(pointInFrame(quad, 130, 170, 400, 300), { x: 30, y: 70 });
  // A frame placed at a fraction of a pixel still gives whole pixels.
  assert.deepEqual(pointInFrame([100.5, 100.5, 500.5, 100.5, 500.5, 400.5, 100.5, 400.5], 130, 170, 400, 300), { x: 29, y: 69 });
  // Outside the frame, or on its far edge.
  assert.equal(pointInFrame(quad, 99, 170, 400, 300), null);
  assert.equal(pointInFrame(quad, 500, 170, 400, 300), null);
  // Scaled: the box on screen is not the frame's own viewport size.
  assert.equal(pointInFrame(quad, 130, 170, 800, 600), null);
  // Rotated or skewed.
  assert.equal(pointInFrame([100, 100, 500, 120, 480, 420, 80, 400], 130, 170), null);
  assert.equal(pointInFrame(null, 1, 1), null);
  assert.equal(pointInFrame([1, 2, 3], 1, 1), null);
});

test('a frame is acted in only when it and every frame above it is drivable', () => {
  const tree = { frameTree: { frame: { id: 'top', url: 'https://portal.azure.com/' }, childFrames: [
    { frame: { id: 'blade', url: 'https://x.reactblade.portal.azure.net/' }, childFrames: [{ frame: { id: 'deep', url: 'https://intune.microsoft.com/' } }] },
    { frame: { id: 'evil', url: 'https://evil.example/' }, childFrames: [{ frame: { id: 'inner', url: 'https://intune.microsoft.com/' } }] },
  ] } };
  const frames = frameIndex(tree);
  assert.equal(frames.size, 5);
  assert.equal(frameChainOk(frames, 'top', isDrivableUrl, isDrivableFrameUrl), true);
  assert.equal(frameChainOk(frames, 'deep', isDrivableUrl, isDrivableFrameUrl), true);
  assert.equal(frameChainOk(frames, 'evil', isDrivableUrl, isDrivableFrameUrl), false);
  assert.equal(frameChainOk(frames, 'inner', isDrivableUrl, isDrivableFrameUrl), false);
  assert.equal(frameChainOk(frames, 'missing', isDrivableUrl, isDrivableFrameUrl), false);
  // The top page is judged by the page rule: a blade host is never a page.
  const bladeTop = frameIndex({ frameTree: { frame: { id: 'b', url: 'https://x.reactblade.portal.azure.net/' } } });
  assert.equal(frameChainOk(bladeTop, 'b', isDrivableUrl, isDrivableFrameUrl), false);
  // Inside an embedded frame's own session its root is judged as a frame.
  assert.equal(frameChainOk(bladeTop, 'b', isDrivableFrameUrl, isDrivableFrameUrl), true);
  assert.equal(frameIndex(null).size, 0);
});

test('the pointer tools write, and can take something away from a tenant', () => {
  for (const t of ['portal_click_at', 'portal_type_at']) {
    assert.ok(WRITING_TOOLS.has(t), t);
    assert.ok(DESTRUCTIVE_TOOLS.has(t), t);
  }
});

test('a pointer approval runs only the exact call it was given for, once, and lapses', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { Assistant } = require('../../src/assistant');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-pointer-pin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profile = { id: 'p1', name: 'Contoso', cloud: 'commercial', tenant: 'contoso.onmicrosoft.com', workspace: dir };
  const store = { data: { profiles: [profile], mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  const a = new Assistant({ store, dataDir: dir, userDataDir: dir, cloudName: (c) => c });
  const TOOL = 'mcp__cockpit__portal_click_at';
  const call = { shot: 's3', x: 10, y: 20, label: 'Save', intent: 'change', ticket: 'FD-1' };
  a._pinPointer(profile, TOOL, call, { sig: 'button|Save', node: 'F:42' });
  // Another point, another screenshot, another ticket or another tool: no record.
  assert.equal(a._takePointerPin(profile, TOOL, { ...call, x: 11 }), null);
  assert.equal(a._takePointerPin(profile, TOOL, { ...call, shot: 's4' }), null);
  assert.equal(a._takePointerPin(profile, TOOL, { ...call, ticket: 'FD-2' }), null);
  assert.equal(a._takePointerPin(profile, 'mcp__cockpit__portal_type_at', call), null);
  // The label is not part of it: it is not sent.
  const pin = a._takePointerPin(profile, TOOL, { ...call, label: 'Something else' });
  assert.equal(pin.node, 'F:42');
  // Used once.
  assert.equal(a._takePointerPin(profile, TOOL, call), null);
  // Lapsed.
  a._pinPointer(profile, TOOL, call, { unattended: true });
  for (const p of a._pointerPins.values()) p.at -= 11 * 60 * 1000;
  assert.equal(a._takePointerPin(profile, TOOL, call), null);
});
