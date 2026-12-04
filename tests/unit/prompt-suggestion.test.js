'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { promptSuggestion, MAX_SUGGESTION } = require('../../src/prompt-suggestion');

test('a plain suggestion comes back trimmed', () => {
  assert.strictEqual(promptSuggestion('  run it locally  '), 'run it locally');
});

test('newlines and control characters become single spaces', () => {
  assert.strictEqual(promptSuggestion('check the\nsign-in logs\r\n\tfor bob'), 'check the sign-in logs for bob');
  assert.strictEqual(promptSuggestion('a' + String.fromCharCode(0x2028) + 'b' + String.fromCharCode(7) + 'c'), 'a b c');
});

test('anything that is not a usable string is dropped', () => {
  for (const v of [undefined, null, 42, {}, ['x'], '', '   ', '\n\n']) {
    assert.strictEqual(promptSuggestion(v), '');
  }
});

test('a suggestion over the limit is dropped, not cut short', () => {
  assert.strictEqual(promptSuggestion('x'.repeat(MAX_SUGGESTION)), 'x'.repeat(MAX_SUGGESTION));
  assert.strictEqual(promptSuggestion('x'.repeat(MAX_SUGGESTION + 1)), '');
});

// THE TURN LOOP'S SIDE: the input is held open after the message so the CLI
// can send its suggestion, and is always closed again. Driven through the
// Claude path with a stand-in SDK that behaves as the bundled CLI was measured
// to: the suggestion comes after the result, and only while the input is open.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Assistant } = require('../../src/assistant');

function harness(t, { subtype = 'success', sendSuggestion = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-suggest-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profile = { id: 'p-dash', name: 'dash', cloud: 'commercial', kind: 'dashboard', workspace: path.join(dir, 'ws') };
  fs.mkdirSync(profile.workspace, { recursive: true });
  const store = { data: { profiles: [profile], activeCloud: 'commercial', mailboxes: [], claudeAccounts: [{ id: 'default', name: 'Default' }] }, save() {}, flush() {}, activeProfile: () => profile };
  const seen = { options: null, inputClosed: false, closedAfterMs: null };
  const sdk = {
    tool: (name, description, inputSchema, handler) => ({ name, description, inputSchema, handler }),
    createSdkMcpServer: (cfg) => cfg,
    query: ({ prompt, options }) => {
      seen.options = options;
      const it = (async function* () {
        assert.notStrictEqual(typeof prompt, 'string', 'the message goes as a stream');
        await prompt.next(); // the operator's message
        yield { type: 'system', subtype: 'init', session_id: 's1' };
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } };
        yield { type: 'result', subtype, session_id: 's1', result: 'ok' };
        const at = Date.now();
        // The CLI writes a suggestion only while its input is still open.
        const closed = prompt.next().then(() => 'closed');
        const first = await Promise.race([closed, new Promise((r) => setTimeout(() => r('open'), 50))]);
        if (first === 'open' && sendSuggestion) yield { type: 'prompt_suggestion', suggestion: '  check the\nsign-in logs ' };
        await closed;
        seen.inputClosed = true;
        seen.closedAfterMs = Date.now() - at;
      })();
      it.interrupt = async () => {};
      return it;
    },
  };
  const a = new Assistant({ store, dataDir: dir, userDataDir: dir, cloudName: (c) => c, loadEngineSdk: async () => sdk, sessionOnDisk: () => true });
  let done = null;
  const handlers = new Proxy({}, { get: (_o, k) => (k === 'then' ? undefined : k === 'onDone' ? (r) => { done = r; } : () => {}) });
  return { a, profile, seen, handlers, done: () => done };
}

test('a finished turn waits for the suggestion, passes it on tidied, and closes its input', async (t) => {
  const h = harness(t);
  await h.a.run(h.profile.id, 'hello', h.handlers, { engine: 'claude' });
  assert.strictEqual(h.seen.options.promptSuggestions, true);
  assert.strictEqual(h.seen.inputClosed, true);
  assert.strictEqual(h.done().suggestion, 'check the sign-in logs');
});

test('a turn that failed does not wait for a suggestion', async (t) => {
  const h = harness(t, { subtype: 'error_during_execution' });
  await h.a.run(h.profile.id, 'hello', h.handlers, { engine: 'claude' });
  assert.strictEqual(h.seen.inputClosed, true);
  assert.ok(h.seen.closedAfterMs < 1000, 'closed at once, not after the wait: ' + h.seen.closedAfterMs + ' ms');
  assert.strictEqual(h.done() && h.done().suggestion, undefined);
});

test('a background run asks for no suggestion and closes its input at once', async (t) => {
  const h = harness(t);
  await h.a.run(h.profile.id, 'hello', h.handlers, { engine: 'claude', background: true });
  assert.notStrictEqual(h.seen.options && h.seen.options.promptSuggestions, true);
  assert.strictEqual(h.seen.inputClosed, true);
  assert.ok(h.seen.closedAfterMs < 1000, 'closed at once: ' + h.seen.closedAfterMs + ' ms');
  assert.strictEqual(h.done() && h.done().suggestion, undefined);
});
