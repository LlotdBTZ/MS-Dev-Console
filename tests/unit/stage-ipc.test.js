// The stage channels (src/stage-ipc.js) on a fake ipcMain: the address bar's
// URL rule, the popout refused on everything that drives the portal view, and
// the copy, menu and modal channels the popout is allowed.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { wireStageIpc, browserUrl } = require('../../src/stage-ipc');

const MAIN = { main: true };
const POPOUT = { main: false };

test('the address bar opens an address as typed, a host over https, anything else as a search', () => {
  assert.equal(browserUrl('https://contoso.example/a?b=1'), 'https://contoso.example/a?b=1');
  assert.equal(browserUrl('  HTTP://contoso.example  '), 'HTTP://contoso.example');
  assert.equal(browserUrl('contoso.example/path'), 'https://contoso.example/path');
  assert.equal(browserUrl('sub.contoso-1.example'), 'https://sub.contoso-1.example');
  assert.equal(browserUrl('conditional access policy'), 'https://duckduckgo.com/?q=conditional%20access%20policy');
  assert.equal(browserUrl('localhost'), 'https://duckduckgo.com/?q=localhost', 'a bare word is a search');
  assert.equal(browserUrl('javascript:alert(1)'), 'https://duckduckgo.com/?q=javascript%3Aalert(1)', 'no other scheme is opened');
  assert.equal(browserUrl('   '), null);
  assert.equal(browserUrl(null), null);
});

function setup() {
  const handlers = {};
  const ipcMain = { on: (ch, fn) => { handlers[ch] = fn; }, handle: (ch, fn) => { handlers[ch] = fn; } };
  const calls = [];
  const rec = (name, ret) => (...a) => { calls.push([name, ...a]); return ret; };
  let view = { url: 'https://portal.example/', browser: true, view: { webContents: { loadURL: rec('loadURL') } } };
  wireStageIpc({
    ipcMain,
    fromMainWindow: (e) => !!(e && e.main),
    clipboard: { writeText: rec('clipboard') },
    shell: { openExternal: rec('openExternal') },
    openPortal: rec('openPortal'),
    openLocalNav: (id) => { calls.push(['openLocalNav', id]); return id === 'bad' ? Promise.reject(new Error('boom')) : Promise.resolve(); },
    appendDiag: rec('diag'),
    selectTab: rec('selectTab'),
    closeTab: rec('closeTab'),
    nav: rec('nav'),
    activeViewRec: () => view,
    popupChipMenu: rec('chipMenu'),
    popupCatMenu: rec('catMenu'),
    showActiveView: rec('showActiveView'),
    setModalHidden: rec('setModalHidden'),
  });
  return { handlers, calls, setView: (v) => { view = v; } };
}

test('the popout cannot drive the portal view', () => {
  const { handlers, calls } = setup();
  handlers['open-portal'](POPOUT, 'entra');
  handlers['open-local-nav'](POPOUT, 'x');
  handlers['select-tab'](POPOUT, 't1');
  handlers['close-tab'](POPOUT, 't1');
  handlers['nav'](POPOUT, 'back');
  handlers['copy-url'](POPOUT);
  handlers['open-external'](POPOUT);
  handlers['browser-navigate'](POPOUT, 'contoso.example');
  assert.deepEqual(calls, []);
});

test('the main window drives tabs, navigation and the address bar', () => {
  const { handlers, calls } = setup();
  handlers['open-portal'](MAIN, 'entra');
  handlers['select-tab'](MAIN, 't1');
  handlers['close-tab'](MAIN, 't2');
  handlers['nav'](MAIN, 'reload');
  handlers['copy-url'](MAIN);
  handlers['open-external'](MAIN);
  handlers['browser-navigate'](MAIN, 'contoso.example');
  handlers['browser-navigate'](MAIN, '  ');
  assert.deepEqual(calls, [
    ['openPortal', 'entra'],
    ['selectTab', 't1'],
    ['closeTab', 't2'],
    ['nav', 'reload'],
    ['clipboard', 'https://portal.example/'],
    ['openExternal', 'https://portal.example/'],
    ['loadURL', 'https://contoso.example'],
  ]);
});

test('the address bar only drives a browser tab', () => {
  const { handlers, calls, setView } = setup();
  setView({ url: 'https://portal.example/', browser: false, view: { webContents: { loadURL: () => calls.push('loaded') } } });
  handlers['browser-navigate'](MAIN, 'contoso.example');
  setView(null);
  handlers['browser-navigate'](MAIN, 'contoso.example');
  handlers['copy-url'](MAIN);
  assert.deepEqual(calls, []);
});

test('a local nav that fails is logged, not lost', async () => {
  const { handlers, calls } = setup();
  handlers['open-local-nav'](MAIN, 'bad');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, [['openLocalNav', 'bad'], ['diag', 'local portals: could not open bad: boom']]);
});

test('copy, menus and the modal stay open to the popout', () => {
  const { handlers, calls } = setup();
  handlers['copy-text'](POPOUT, 42);
  handlers['popup-menu'](POPOUT, { menu: 'chip', x: 1, y: 2, tid: 't1' });
  handlers['popup-menu'](POPOUT, { menu: 'other', x: 1, y: 2 });
  handlers['cat-menu'](POPOUT, { cat: 'identity', x: 3, y: 4 });
  handlers['modal'](POPOUT, 1);
  assert.deepEqual(calls, [
    ['clipboard', '42'],
    ['chipMenu', 't1', 1, 2],
    ['catMenu', 'identity', 3, 4],
    ['setModalHidden', true],
    ['showActiveView'],
  ]);
});
