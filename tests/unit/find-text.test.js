// The match rule shared by the find bar and the search of past conversations
// (src/renderer/find-text.js).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const ft = require('../../src/renderer/find-text');

const slices = (text, query) => ft.findMatches(text, ft.normalizeFindQuery(query)).map(([a, b]) => text.slice(a, b));

test('matching is case-insensitive and returns offsets into the original text', () => {
  assert.deepEqual(slices('MFA, mfa and Mfa', 'mfa'), ['MFA', 'mfa', 'Mfa']);
  assert.deepEqual(ft.findMatches('abc abc', 'abc'), [[0, 3], [4, 7]]);
});

test('any run of whitespace matches any other, line breaks included', () => {
  assert.deepEqual(slices('the named\n\n  location policy', 'named location'), ['named\n\n  location']);
  assert.deepEqual(slices('named location', '  named   location '), ['named location']);
});

test('a character whose lower case is longer does not shift later offsets', () => {
  // U+0130 lower-cases to two code units; the match after it must still be
  // the word itself, and one at the very end must not run past the text.
  const text = 'İstanbul tenant';
  assert.equal('İ'.toLowerCase().length, 2);
  assert.deepEqual(slices(text, 'tenant'), ['tenant']);
  assert.equal(ft.foldCase(text).length, text.length);
  assert.deepEqual(slices('ÉTÉ İ Été', 'été'), ['ÉTÉ', 'Été']);
});

test('a query too short, or empty, finds nothing; limit caps the matches', () => {
  assert.equal(ft.normalizeFindQuery('a'), '');
  assert.equal(ft.normalizeFindQuery('a', 1), 'a');
  assert.deepEqual(ft.findMatches('aaaa', ''), []);
  assert.equal(ft.findMatches('ab ab ab ab', 'ab', 2).length, 2);
});
