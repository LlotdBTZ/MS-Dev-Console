// Guards main.js puts in front of IPC handlers. They live apart from main.js so
// their behaviour can be tested headless: main.js loads electron and cannot be.
'use strict';

const path = require('path');

// Whether an IPC event came from the page in `win`. The calendar channels
// answer the main window only. Portal views load no preload with a bridge (the
// passkey preload exposes nothing), so only
// Flightdeck's own windows could reach them at all, but the popped-out
// assistant is one of those windows: it renders agent-written text and never
// shows the Dashboard or Mailboxes, so a script that got into it must find
// these calls refused rather than answered. A missing or destroyed window
// matches nothing, and neither does an event with no sender.
function fromWindow(win, event) {
  if (!win || typeof win.isDestroyed !== 'function' || win.isDestroyed()) return false;
  if (!event || !event.sender || !win.webContents) return false;
  return event.sender === win.webContents;
}

// Whether url is the local page pageHref names: both file: URLs of the same
// file, with the same query. The path is compared decoded and lowercased, as
// media-policy.js compares the app page, because Windows paths are
// case-insensitive and Chromium percent-encodes a file path its own way; the
// fragment is ignored, since moving to one does not change the document. A URL
// that does not parse, or a malformed escape, is never the page.
function samePage(url, pageHref) {
  let a;
  let b;
  try {
    a = new URL(url);
    b = new URL(pageHref);
  } catch {
    return false;
  }
  if (a.protocol !== 'file:' || b.protocol !== 'file:' || a.search !== b.search) return false;
  try {
    const key = (u) => (u.hostname || '').toLowerCase() + decodeURIComponent(u.pathname).toLowerCase();
    return key(a) === key(b);
  } catch {
    return false;
  }
}

// Whether an IPC event came from the top frame of a window showing the app
// page. fromWindow says which window sent it, but a window is not a page: a
// file or link dropped on the window, or a navigation nobody blocked, loads
// another page into the same webContents, preload and all, and its calls come
// from that same sender. The terminal channels ask this as well. A frame that
// has gone (null, or one Electron throws on when it is read) or is not the top
// one (it has a parent) matches nothing.
function fromAppFrame(event, pageHref) {
  try {
    const frame = event && event.senderFrame;
    if (!frame || frame.parent || typeof frame.url !== 'string') return false;
    return samePage(frame.url, pageHref);
  } catch {
    return false;
  }
}

// Keeps a window on its own page. Every navigation the page itself starts, and
// every redirect of one, is refused unless it lands on one of the pages
// allowed (samePage). Loads main asks for (loadFile, reload) raise neither
// event. Electron passes the address on the event and, deprecated, as the
// second argument; either is read.
function lockNavigation(wc, allowed) {
  const ok = (url) => typeof url === 'string' && allowed.some((href) => samePage(url, href));
  const guard = (event, url) => {
    const target = event && typeof event.url === 'string' ? event.url : url;
    if (!ok(target)) event.preventDefault();
  };
  wc.on('will-navigate', guard);
  wc.on('will-redirect', guard);
}

// The app page opens no windows, so its window opens none either: any
// window.open from it is denied. Called once the window exists, it replaces
// the allow every window is given as it is created (web-contents-created in
// main.js), which the portals' sign-in popups keep.
function denyWindowOpen(wc) {
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
}

// One call at a time per key. A second call for a key still running is
// refused, not queued: the switches this guards open a Microsoft sign-in window,
// and a queued call would open another one the moment the first closed, for a
// click made while the first window was still up. busyResult is returned
// instead, or called for it when it is a function.
function createInflight() {
  const running = new Set();
  return {
    busy: (key) => running.has(key),
    async run(key, fn, busyResult) {
      if (running.has(key)) return typeof busyResult === 'function' ? busyResult() : busyResult;
      running.add(key);
      try {
        return await fn();
      } finally {
        running.delete(key);
      }
    },
  };
}

// File types whose Windows default action RUNS them instead of opening them to
// be read. The Files panel hands a file to Windows so a .docx opens in Word and
// a .tf in the operator's editor, but for these that same call starts the
// file: a .js runs under WScript, a .cmd in a console, a .lnk starts whatever
// it points at, a .py under Python. The agent writes scripts into the
// workspace and an attached project folder can hold any of these, so a
// double-click meant to read one would run it as the operator, outside any
// approval card, ticket or audit line. ps1 opens in Notepad by default, but an
// operator may have associated it with PowerShell, and sh with Git Bash.
const RUNS_ON_OPEN = new Set([
  'exe', 'com', 'scr', 'pif', 'cpl', 'msi', 'msp', 'msc', 'msix', 'msixbundle', 'appx', 'appxbundle',
  'bat', 'cmd', 'js', 'jse', 'vbs', 'vbe', 'wsf', 'wsh', 'ws', 'hta', 'chm',
  'lnk', 'url', 'reg', 'jar', 'appref-ms', 'application', 'settingcontent-ms', 'library-ms', 'scf', 'diagcab',
  'ps1', 'py', 'pyw', 'sh',
]);

// Whether handing this file to Windows would run it. Windows drops trailing
// dots and spaces from a file name, so 'x.cmd.' and 'x.vbs ' open as the
// script they end in, and they are judged the same way. The extension is
// whatever follows the last dot, as Windows reads it: path.extname treats a
// name such as '.cmd' as a dotfile with no extension, but Windows runs it as a
// batch file. Anything that is not a path runs nothing.
function runsOnOpen(p) {
  if (typeof p !== 'string' || !p) return false;
  const name = path.win32.basename(p).replace(/[. ]+$/, '');
  const dot = name.lastIndexOf('.');
  return dot >= 0 && RUNS_ON_OPEN.has(name.slice(dot + 1).toLowerCase());
}

module.exports = { fromWindow, samePage, fromAppFrame, lockNavigation, denyWindowOpen, createInflight, runsOnOpen };
