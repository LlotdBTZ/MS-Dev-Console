// When the assistant panel suggests starting a new conversation
// (src/renderer/long-conversation.js).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const lc = require('../../src/renderer/long-conversation');

test('not due below the threshold, due at it', () => {
  assert.equal(lc.longConversationDue(0, null), false);
  assert.equal(lc.longConversationDue(lc.LONG_CONVERSATION_AT - 1, null), false);
  assert.equal(lc.longConversationDue(lc.LONG_CONVERSATION_AT, null), true);
  assert.equal(lc.longConversationDue(399, undefined), true);
});

test('after Not now it comes back only once the conversation has grown again', () => {
  const at = 160;
  assert.equal(lc.longConversationDue(at, at), false);
  assert.equal(lc.longConversationDue(at + lc.LONG_CONVERSATION_AGAIN - 1, at), false);
  assert.equal(lc.longConversationDue(at + lc.LONG_CONVERSATION_AGAIN, at), true);
});

test('a count that is not a number is never due', () => {
  for (const n of [undefined, null, NaN, '200']) assert.equal(lc.longConversationDue(n, null), false);
});

test('the wrap-up message is plain ASCII and keeps to this conversation', () => {
  assert.match(lc.WRAP_UP_PROMPT, /^[\x20-\x7e]+$/);
  assert.match(lc.WRAP_UP_PROMPT, /open ticket/);
  assert.match(lc.WRAP_UP_PROMPT, /do not add anything from other conversations/);
});
