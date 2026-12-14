'use strict';
// The documentation rule (Assistant#_docsRule) in each engine's standing block.
// Agents used to be told only which Learn tool to try first, never to look a
// Microsoft fact up before stating it, so they answered from memory until the
// operator asked whether they had checked. These tests hold the rule in every
// engine block whose profile holds a Learn tool, keep it out of the ones that
// hold none, and keep each block naming only the tools that kind really has.

const test = require('node:test');
const assert = require('node:assert');
const { Assistant } = require('../../src/assistant');

function assistant() {
  const a = Object.create(Assistant.prototype);
  // The Codex block lists application writes when a profile has apps; none here.
  a._appsFor = () => [];
  return a;
}

const KINDS = [undefined, 'playbook', 'email', 'ticket', 'dashboard'];
const label = (kind) => kind || 'tenant';

function block(a, engine, kind) {
  const profile = kind ? { kind } : {};
  if (engine === 'claude') return a._claudeRuntimeContext(profile);
  if (engine === 'codex') return a._codexRuntimeContext(profile);
  return a._customRuntimeContext(profile, {});
}

const WHEN = 'look it up in Microsoft Learn rather than answering from memory';
const CITE = 'give the Learn URL you relied on in your reply';
const UNVERIFIED = 'say the answer is from memory and unverified';

// Which kinds hold a Learn tool, per engine (see the comment on _docsRule).
const HAS_LEARN = {
  claude: (kind) => kind !== 'dashboard',
  codex: (kind) => kind !== 'dashboard',
  custom: (kind) => !kind || kind === 'playbook',
};

for (const engine of ['claude', 'codex', 'custom']) {
  for (const kind of KINDS) {
    test(`${engine} / ${label(kind)}: documentation rule ${HAS_LEARN[engine](kind) ? 'present' : 'absent'}`, () => {
      const text = block(assistant(), engine, kind);
      if (HAS_LEARN[engine](kind)) {
        assert.ok(text.includes(WHEN), 'says to look Microsoft facts up before stating them');
        assert.ok(text.includes(CITE), 'says to cite the Learn URL');
        assert.ok(text.includes(UNVERIFIED), 'says to flag an answer Learn does not cover');
        assert.strictEqual(text.split('- Documentation:').length - 1, 1, 'states the rule once');
      } else {
        assert.ok(!text.includes('- Documentation:'), 'no rule where no Learn tool is held');
      }
    });
  }
}

test('Claude and Codex name the Learn MCP tools, including code-sample search', () => {
  const a = assistant();
  for (const engine of ['claude', 'codex']) {
    for (const kind of [undefined, 'playbook', 'email', 'ticket']) {
      const text = block(a, engine, kind);
      for (const tool of ['microsoft_docs_search', 'microsoft_docs_fetch', 'microsoft_code_sample_search']) {
        assert.ok(text.includes(tool), `${engine} / ${label(kind)} names ${tool}`);
      }
      assert.ok(!text.includes('microsoft_learn_search'), `${engine} / ${label(kind)} does not name the Custom API tool`);
    }
  }
});

test('the Custom API engine names only its own Learn search', () => {
  const text = block(assistant(), 'custom', undefined);
  assert.ok(text.includes('microsoft_learn_search'));
  assert.ok(!text.includes('microsoft_docs_search'));
  assert.ok(!text.includes('WebSearch'));
});

test('a page reader and web search are named only where the kind holds them', () => {
  const a = assistant();
  // The Mailboxes agent and the orchestrator have neither web_fetch nor, on
  // Claude, WebSearch, so the rule must not send them looking for either.
  for (const engine of ['claude', 'codex']) {
    for (const kind of ['email', 'ticket']) {
      const text = block(a, engine, kind);
      assert.ok(!text.includes('web_fetch'), `${engine} / ${kind} does not name web_fetch`);
      assert.ok(!text.includes('WebSearch'), `${engine} / ${kind} does not name WebSearch`);
    }
  }
  assert.ok(block(a, 'claude', undefined).includes('WebSearch'));
  assert.ok(!block(a, 'codex', undefined).includes('WebSearch to find'), 'Codex has web search off');
  assert.ok(block(a, 'codex', 'playbook').includes('Web search is off in this run'));
});
