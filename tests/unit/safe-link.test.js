// safeLink (src/terminals.js): the one rule for what the app hands to the
// operator's browser from text it did not write - a terminal's output, and a
// portal page's links through the "Open link in browser" and "Open in browser"
// menu items (openWebLink in main.js). shell.openExternal hands any registered
// Windows protocol to the OS, so only http and https get through.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { safeLink } = require('../../src/terminals');

test('http and https addresses pass, normalised by the URL parser', () => {
  assert.equal(safeLink('https://portal.azure.com/#home'), 'https://portal.azure.com/#home');
  assert.equal(safeLink('http://contoso.example'), 'http://contoso.example/');
});

test('every other scheme is refused, including the ones Windows opens on a share', () => {
  for (const u of ['file://attacker.example/share/x', 'search-ms:query=x&crumb=location:\\\\attacker.example\\s',
    'ms-word:ofe|u|https://attacker.example/x.docx', 'javascript:alert(1)', 'mailto:a@contoso.example',
    'data:text/html,x', 'not a url', '', null, 'https://' + 'a'.repeat(2048)]) {
    assert.equal(safeLink(u), null, String(u).slice(0, 60));
  }
});
