// Which frames of a portal page the agent's portal tools map and act in
// (src/portal-frames.js). Blades drawn in iframes used to be invisible to
// portal_snapshot and out of reach of portal_click, portal_type and
// portal_scroll. Each frame is now mapped only when its own address and every
// ancestor's is drivable, only refs in its own range are taken from it, and
// an action runs only in the frame its ref was given out in.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { isDrivableUrl, isDrivableFrameUrl } = require('../../src/capture');
const {
  MAP_MAX, MAIN_MAX, SUB_START,
  frameUsable, framesToMap, keepOwnRefs, subBudget, mainKeep, mergeFrameMaps, frameForRef, frameOnScreen, frameToScroll,
} = require('../../src/portal-frames');
const { fmtSnapshot } = require('../../src/assistant');

const frame = (url, extra = {}) => ({ url, parent: null, ...extra });

test('the top frame comes first, then embedded frames on drivable addresses', () => {
  const top = frame('https://portal.azure.com/#home');
  const blade = frame('https://sandbox-1.reactblade.portal.azure.net/x', { parent: top });
  const intune = frame('https://intune.microsoft.com/blade', { parent: top });
  const stranger = frame('https://evil.example/', { parent: top });
  assert.deepEqual(framesToMap(top, [top, blade, stranger, intune], isDrivableFrameUrl), [top, blade, intune]);
});

test('an Azure portal blade host is drivable as a frame, and never as a page to open', () => {
  for (const u of ['https://sandbox-1.reactblade.portal.azure.net/x', 'https://portal.azure.net/', 'https://afd-v2.hosting.portal.azure.net/a']) {
    assert.equal(isDrivableFrameUrl(u), true, u);
    assert.equal(isDrivableUrl(u), false, u);
  }
  for (const u of ['http://x.reactblade.portal.azure.net/', 'https://vault1.vault.azure.net/', 'https://portal.azure.net.evil.example/',
    'https://evilportal.azure.net/', 'file://x.portal.azure.net/share', 'https://contoso.azure-api.net/', 'about:blank', '']) {
    assert.equal(isDrivableFrameUrl(u), false, u);
  }
  // Everything isDrivableUrl takes is drivable as a frame too.
  assert.equal(isDrivableFrameUrl('https://intune.microsoft.com/'), true);
});

test('a frame a customer or a stranger wrote is never mapped', () => {
  const top = frame('https://portal.azure.com/');
  const frames = [
    top,
    frame('https://contoso.azure-api.net/portal', { parent: top }),
    frame('https://vm1.eastus.cloudapp.azure.com/', { parent: top }),
    frame('https://evil.example/', { parent: top }),
    frame('about:blank', { parent: top }),
    frame('http://intune.microsoft.com/', { parent: top }),
    frame('', { parent: top }),
  ];
  assert.deepEqual(framesToMap(top, frames, isDrivableFrameUrl), [top]);
});

test('a drivable frame inside a frame that is not drivable is never mapped', () => {
  const top = frame('https://portal.azure.com/');
  const wrapper = frame('https://evil.example/', { parent: top });
  const inner = frame('https://intune.microsoft.com/', { parent: wrapper });
  const ok = frame('https://intune.microsoft.com/', { parent: top });
  const deep = frame('https://x.reactblade.portal.azure.net/', { parent: ok });
  assert.equal(frameUsable(inner, isDrivableFrameUrl), false);
  assert.equal(frameUsable(deep, isDrivableFrameUrl), true);
  assert.deepEqual(framesToMap(top, [top, wrapper, inner, ok, deep], isDrivableFrameUrl), [top, ok, deep]);
});

test('a frame whose ancestors cannot all be checked is refused', () => {
  const top = frame('https://portal.azure.com/');
  // Nested past the depth limit: the walk never reaches the top.
  let f = top;
  for (let i = 0; i < 40; i++) f = frame('https://intune.microsoft.com/', { parent: f });
  assert.equal(frameUsable(f, isDrivableFrameUrl), false);
  // A parent that cannot be read, or is missing rather than null.
  const badParent = { url: 'https://intune.microsoft.com/', get parent() { throw new Error('disposed'); } };
  assert.equal(frameUsable(badParent, isDrivableFrameUrl), false);
  assert.equal(frameUsable({ url: 'https://intune.microsoft.com/' }, isDrivableFrameUrl), false);
  // A shallow chain to the top is fine.
  assert.equal(frameUsable(frame('https://intune.microsoft.com/', { parent: top }), isDrivableFrameUrl), true);
});

test('a closed frame, a frame whose properties throw, and a frame met twice are left out', () => {
  const top = frame('https://entra.microsoft.com/');
  const gone = frame('https://intune.microsoft.com/a', { detached: true, parent: top });
  const disposed = { get url() { throw new Error('Render frame was disposed'); }, parent: top };
  const twice = frame('https://intune.microsoft.com/b', { parent: top });
  assert.equal(frameUsable(disposed, isDrivableFrameUrl), false);
  assert.equal(frameUsable(null, isDrivableFrameUrl), false);
  assert.deepEqual(framesToMap(top, [top, gone, disposed, twice, twice, top], isDrivableFrameUrl), [top, twice]);
});

test('a top page off the admin hosts is not mapped, and neither is anything under it', () => {
  const top = frame('https://evil.example/');
  const inner = frame('https://portal.azure.com/', { parent: top });
  assert.deepEqual(framesToMap(top, [top, inner], isDrivableFrameUrl), []);
});

test('no frames at all gives an empty list', () => {
  assert.deepEqual(framesToMap(null, undefined, isDrivableUrl), []);
});

test('only refs in the range a frame was given are taken from it', () => {
  const r = { elements: [
    { ref: 160, tag: 'button' }, { ref: 3, tag: 'button' }, { ref: 161, tag: 'a' }, { ref: 161, tag: 'a' },
    { ref: 200, tag: 'a' }, { ref: '162', tag: 'a' }, { ref: 162.5, tag: 'a' }, null, { ref: 163, tag: 'a' },
  ] };
  assert.deepEqual(keepOwnRefs(r, 160, 10).map((e) => e.ref), [160, 161, 163]);
  // At most limit of them, whatever the frame returned.
  assert.deepEqual(keepOwnRefs(r, 160, 2).map((e) => e.ref), [160, 161]);
  assert.deepEqual(keepOwnRefs(null, 0, 10), []);
  assert.deepEqual(keepOwnRefs({ elements: 'x' }, 0, 10), []);
});

test('the top document keeps the whole budget unless frames add elements', () => {
  assert.equal(SUB_START, MAP_MAX);
  // Frames may take what the top document has past MAIN_MAX, and no more.
  assert.equal(subBudget(160), MAP_MAX - MAIN_MAX);
  assert.equal(subBudget(40), MAP_MAX - 40);
  assert.equal(subBudget(0), MAP_MAX);
  // Frames that added nothing leave the top document all of its elements.
  assert.equal(mainKeep(160, 0), 160);
  assert.equal(mainKeep(160, 60), 100);
  assert.equal(mainKeep(40, 100), 40);
  assert.equal(mainKeep(0, 160), 0);
});

test('maps merge in ref order, embedded elements name their frame, and each ref maps to its frame', () => {
  const top = frame('https://portal.azure.com/');
  const blade = frame('https://intune.microsoft.com/blade', { parent: top });
  const { map, ranges } = mergeFrameMaps([
    { frame: top, host: '', elements: [{ ref: 0, tag: 'a', text: 'Menu' }, { ref: 1, tag: 'button', text: 'Search' }] },
    { frame: blade, host: 'intune.microsoft.com', elements: [{ ref: 160, tag: 'button', text: 'Save' }] },
  ], { url: 'https://portal.azure.com/#x', title: 'Home' });
  assert.equal(map.url, 'https://portal.azure.com/#x');
  assert.equal(map.title, 'Home');
  assert.deepEqual(map.elements.map((e) => [e.ref, e.frame]), [[0, undefined], [1, undefined], [160, 'intune.microsoft.com']]);
  assert.equal(frameForRef(ranges, 0), top);
  assert.equal(frameForRef(ranges, 1), top);
  assert.equal(frameForRef(ranges, 160), blade);
  // A ref trimmed from the top document, or never given, reaches no frame.
  assert.equal(frameForRef(ranges, 2), null);
  assert.equal(frameForRef(ranges, 161), null);
  assert.equal(frameForRef(ranges, '160'), blade);
  assert.equal(frameForRef(ranges, 1.5), null);
  assert.equal(frameForRef(ranges, 'x'), null);
  assert.equal(frameForRef(undefined, 0), null);
});

test('a top frame with nothing mapped still lets the blades be mapped', () => {
  const blade = frame('https://intune.microsoft.com/blade');
  const { map, ranges } = mergeFrameMaps([
    { frame: null, host: '', elements: [] },
    { frame: blade, host: 'intune.microsoft.com', elements: [{ ref: 160, tag: 'button', text: 'Save' }] },
  ], { url: 'https://portal.azure.com/#y', title: 'Tab' });
  assert.equal(map.url, 'https://portal.azure.com/#y');
  assert.equal(map.elements.length, 1);
  assert.equal(frameForRef(ranges, 160), blade);
});

test('a frame is on screen when part of it shows, or when the whole page is hidden', () => {
  assert.equal(frameOnScreen(1200), true);
  assert.equal(frameOnScreen(-1), true);
  assert.equal(frameOnScreen(0), false);
  assert.equal(frameOnScreen(undefined), false);
  assert.equal(frameOnScreen('x'), false);
});

test('the frame to scroll is the biggest panel on screen, and the top one on a tie', () => {
  const top = frame('top');
  const a = frame('a');
  const b = frame('b');
  assert.equal(frameToScroll([{ frame: top, area: 100 }, { frame: a, area: 500, shown: 900 }, { frame: b, area: 300, shown: 900 }]), a);
  assert.equal(frameToScroll([{ frame: top, area: 500 }, { frame: a, area: 500, shown: 900 }]), top);
  // A hidden frame is never scrolled, however big its panel.
  assert.equal(frameToScroll([{ frame: top, area: 100 }, { frame: a, area: 9000, shown: 0 }]), top);
  // A frame counts only for the part of it on screen.
  assert.equal(frameToScroll([{ frame: top, area: 400 }, { frame: a, area: 9000, shown: 300 }]), top);
  // In a hidden page every frame counts at full size.
  assert.equal(frameToScroll([{ frame: top, area: 400 }, { frame: a, area: 9000, shown: -1 }]), a);
  assert.equal(frameToScroll([{ frame: top, area: 0 }, { frame: a, shown: 10 }]), null);
  assert.equal(frameToScroll([]), null);
});

test('the element map lists frames first under a heading, then the top page', () => {
  const text = fmtSnapshot({ title: 'T', url: 'https://portal.azure.com/', elements: [
    { ref: 0, tag: 'a', text: 'Menu' },
    { ref: 160, tag: 'button', text: 'Save', frame: 'x.reactblade.portal.azure.net' },
    { ref: 161, tag: 'input', type: 'text', editable: true, value: 'v', frame: 'x.reactblade.portal.azure.net' },
    { ref: 170, tag: 'a', text: 'Next', frame: 'intune.microsoft.com' },
  ] });
  assert.deepEqual(text.split('\n'), [
    'T | https://portal.azure.com/',
    '-- in frame x.reactblade.portal.azure.net --',
    '[160] button "Save"',
    '[161] input:text value="v" (editable)',
    '-- in frame intune.microsoft.com --',
    '[170] a "Next"',
    '-- top page --',
    '[0] a "Menu"',
  ]);
  // A page with no frame elements reads as it always did.
  assert.equal(fmtSnapshot({ title: 'T', url: 'u', elements: [{ ref: 0, tag: 'a', text: 'Menu' }] }), 'T | u\n[0] a "Menu"');
});
