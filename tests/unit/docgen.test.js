// Word document blocks (src/docgen.js renderBlock): each block type renders
// to the elements it should, numbered lists restart, and an unknown type or a
// missing image degrades to text rather than failing the document.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Paragraph, Table, TableOfContents } = require('docx');

const { renderBlock } = require('../../src/docgen');

function render(blocks) {
  const out = [];
  const ctx = { numbersInstance: 0 };
  for (const b of blocks) renderBlock(b, out, ctx);
  return { out, ctx };
}
const kinds = (out) => out.map((x) => (x instanceof Table ? 'table' : x instanceof TableOfContents ? 'toc' : x instanceof Paragraph ? 'p' : 'other'));

test('each block type renders to the elements it should', () => {
  assert.deepEqual(kinds(render([{ type: 'heading', text: 'T' }]).out), ['p']);
  assert.deepEqual(kinds(render([{ type: 'pagebreak' }]).out), ['p']);
  assert.deepEqual(kinds(render([{ type: 'toc' }]).out), ['p', 'toc', 'p']);
  assert.deepEqual(kinds(render([{ type: 'table', columns: ['A'], rows: [['1']], caption: 'c' }]).out), ['table', 'p']);
  assert.deepEqual(kinds(render([{ type: 'facts', items: [{ k: 'a', v: 'b' }] }]).out), ['table', 'p']);
  assert.deepEqual(kinds(render([{ type: 'keyvalue', items: [] }]).out), ['table', 'p']);
  assert.deepEqual(kinds(render([{ type: 'callout', tone: 'risk', text: 'x' }]).out), ['table', 'p']);
  assert.deepEqual(kinds(render([{ type: 'note', text: 'x' }]).out), ['table', 'p']);
  assert.deepEqual(kinds(render([{ type: 'code', text: 'a\nb' }]).out), ['table', 'p']);
});

test('lists skip blank items, and each numbered list gets its own instance', () => {
  const { out, ctx } = render([
    { type: 'bullets', items: ['one', '', '  nested'] },
    { type: 'numbers', text: 'first\nsecond' },
    { type: 'numbers', items: ['again'] },
  ]);
  assert.equal(out.length, 5);
  assert.equal(ctx.numbersInstance, 2, 'two numbered lists, two instances: the second restarts at 1');
});

test('prose splits on blank lines, and an unknown or missing type is prose', () => {
  assert.equal(render([{ type: 'text', text: 'one\nstill one\n\ntwo' }]).out.length, 2);
  assert.equal(render([{ text: 'no type' }]).out.length, 1);
  assert.equal(render([{ type: 'something-new', text: 'x' }]).out.length, 1);
  assert.equal(render([{ type: 'constructor', text: 'x' }]).out.length, 1, 'a prototype name is not a block type');
  assert.equal(render([null]).out.length, 0);
});

test('a missing image becomes a placeholder line, not a failure', () => {
  const { out } = render([{ type: 'image', path: 'C:/no/such/file.png', caption: 'gone' }]);
  assert.deepEqual(kinds(out), ['p']);
  assert.match(JSON.stringify(out), /missing image/);
});
