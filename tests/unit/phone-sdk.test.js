// The phone link calls a few functions on the Agent SDK and its alpha bridge
// (src/phone.js BRIDGE_EXPORTS, SDK_EXPORTS). An SDK bump that drops one would
// otherwise only show up when someone tries to link a phone.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const phone = require('../../src/phone');

test('the installed Agent SDK has every function the phone link calls', async () => {
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  for (const name of phone.SDK_EXPORTS) assert.equal(typeof sdk[name], 'function', `claude-agent-sdk no longer exports ${name}`);
});

test('the installed SDK bridge has every function the phone link calls', async () => {
  const bridge = await import('@anthropic-ai/claude-agent-sdk/bridge');
  for (const name of phone.BRIDGE_EXPORTS) assert.equal(typeof bridge[name], 'function', `claude-agent-sdk/bridge no longer exports ${name}`);
});
