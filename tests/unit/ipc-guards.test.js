// The checks main.js puts in front of IPC handlers (src/ipc-guards.js).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { fromWindow, samePage, runsOnOpen } = require('../../src/ipc-guards');

function fakeWindow({ destroyed = false } = {}) {
  const webContents = { id: 1 };
  return { webContents, isDestroyed: () => destroyed };
}

test('fromWindow answers only events sent by that window', () => {
  const main = fakeWindow();
  const popout = fakeWindow();
  assert.equal(fromWindow(main, { sender: main.webContents }), true);
  assert.equal(fromWindow(main, { sender: popout.webContents }), false);
  assert.equal(fromWindow(main, {}), false);
  assert.equal(fromWindow(main, null), false);
  assert.equal(fromWindow(null, { sender: main.webContents }), false);
  const gone = fakeWindow({ destroyed: true });
  assert.equal(fromWindow(gone, { sender: gone.webContents }), false);
});

test('samePage compares file URLs case-insensitively, query included, fragment ignored', () => {
  const page = 'file:///D:/GitHub/FlightDeck/src/renderer/index.html';
  assert.equal(samePage('file:///d:/github/flightdeck/src/renderer/index.html#x', page), true);
  assert.equal(samePage('file:///D:/GitHub/FlightDeck/src/renderer/index.html?view=assistant', page), false);
  assert.equal(samePage('https://example.com/index.html', page), false);
  assert.equal(samePage('not a url', page), false);
});

test('runsOnOpen flags scripts and programs Windows would run, not documents', () => {
  for (const p of ['C:\\w\\run.cmd', 'C:\\w\\setup.EXE', 'C:\\w\\x.js', 'C:\\w\\x.ps1', 'C:\\w\\trailing.bat. ']) {
    assert.equal(runsOnOpen(p), true, p);
  }
  for (const p of ['C:\\w\\report.docx', 'C:\\w\\main.tf', 'C:\\w\\notes.md', 'C:\\w\\noext', '', null]) {
    assert.equal(runsOnOpen(p), false, String(p));
  }
});
