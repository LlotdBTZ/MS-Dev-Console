// Which conversation a handoff brief is about (src/handoff.js threads) and a
// Claude session saved under another account (Assistant.run).
//
// The incident: the operator loaded an older conversation from history. Its
// session had been saved under a Claude account from before the data folder
// was set up again, so the run started a new session and, because the
// account differed, carried nothing. The model then asked for the handoff
// brief, whose newest turns were the conversation the operator had just left,
// and answered "put that in an email" about the wrong work.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const handoff = require('../../src/handoff');
const { Assistant } = require('../../src/assistant');

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-threads-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const note = (thread, ask, ts) => ({ ts, engine: 'claude', ask, did: 'answered ' + ask, tools: [], outcome: 'ok', untrusted: false, ...(thread ? { thread } : {}) });

test('appendNote keeps a well-formed thread id and drops anything else', (t) => {
  const dir = tmp(t);
  handoff.appendNote(dir, 'p1', { engine: 'claude', ask: 'a', did: 'b', thread: 'abc123def456' });
  handoff.appendNote(dir, 'p1', { engine: 'claude', ask: 'c', did: 'd', thread: '../../etc' });
  handoff.appendNote(dir, 'p1', { engine: 'claude', ask: 'e', did: 'f' });
  const notes = handoff.readNotes(dir, 'p1');
  assert.deepEqual(notes.map((n) => n.thread), ['abc123def456', undefined, undefined]);
});

test('summarize with threads sets other conversations apart, before the one the operator is in', () => {
  const hist = { engine: 'claude', messages: [
    { role: 'user', text: 'Export the contoso config', ts: 1 },
    { role: 'assistant', text: 'Here is the export summary', ts: 2 },
  ] };
  const notes = [note('aaaa1111', 'Export the contoso config', 2), note('bbbb2222', 'Status update for the other site', 5), note(null, 'an old untagged turn', 0)];
  const b = handoff.summarize(hist, { notes, threads: ['aaaa1111'] });
  const other = b.text.indexOf('OTHER CONVERSATIONS ON THIS PROFILE (2 turns');
  const mine = b.text.indexOf('THE CONVERSATION THE OPERATOR IS IN:');
  assert.ok(other >= 0 && mine > other, b.text);
  // The other conversations' asks are inside their section, before the line
  // that opens the operator's own conversation.
  for (const ask of ['Status update for the other site', 'an old untagged turn']) {
    const at = b.text.indexOf(ask);
    assert.ok(at > other && at < mine, ask);
  }
  // The operator's own turn and exchanges come after it.
  assert.ok(b.text.indexOf('WHAT ACTUALLY HAPPENED (1 turn') > mine);
  assert.ok(b.text.lastIndexOf('Here is the export summary') > mine);
  assert.match(b.text, /1 recorded turn, 2 turns from other conversations on this profile/);
});

test('summarize with no threads, or an empty list, is the brief it always was', () => {
  const hist = { engine: 'claude', messages: [{ role: 'user', text: 'hello', ts: 1 }, { role: 'assistant', text: 'hi', ts: 2 }] };
  const notes = [note('aaaa1111', 'one', 1), note('bbbb2222', 'two', 2)];
  const plain = handoff.summarize(hist, { notes });
  assert.equal(handoff.summarize(hist, { notes, threads: [] }).text, plain.text);
  assert.equal(handoff.summarize(hist, { notes, threads: [null, ''] }).text, plain.text);
  assert.doesNotMatch(plain.text, /OTHER CONVERSATIONS/);
  assert.match(plain.text, /WHAT ACTUALLY HAPPENED \(2 turns/);
});

test('summarize says so when the conversation in front of the operator has no record', () => {
  const b = handoff.summarize({ engine: 'codex', messages: [] }, { notes: [note('bbbb2222', 'the other work', 1)], threads: ['aaaa1111'] });
  assert.equal(b.available, true);
  assert.match(b.text, /The conversation the operator is in has no stored record/);
  assert.match(b.text, /OTHER CONVERSATIONS ON THIS PROFILE \(1 turn/);
  assert.doesNotMatch(b.text, /THE CONVERSATION THE OPERATOR IS IN:/);
});

// The second incident: a 400-message conversation carried into a new session.
// The one-line EARLIER list ran the brief past its budget, the hard stop cut
// the end, and the most recent exchanges (the list the operator's "these"
// meant) never reached the model.
function longConversation(n) {
  const messages = [];
  for (let i = 0; i < n; i++) {
    messages.push({ role: i % 2 ? 'assistant' : 'user', text: `message ${i} about the contoso hardening work, with enough words to fill one line of the list`, ts: i + 1 });
  }
  messages[n - 1].text = 'The best-practice items are rows 54 to 69 of the tracker';
  return { engine: 'claude', thread: 'aaaa1111', messages };
}

test('a long conversation keeps its most recent exchanges inside the budget', () => {
  const notes = Array.from({ length: 40 }, (_, i) => note('bbbb2222', 'Sentinel incident sweep ' + i, i));
  const b = handoff.summarize(longConversation(397), { notes, threads: ['aaaa1111'] });
  assert.ok(b.text.length <= handoff.DEFAULT_BUDGET, String(b.text.length));
  assert.doesNotMatch(b.text, /brief truncated/);
  assert.match(b.text, /The best-practice items are rows 54 to 69 of the tracker/);
  assert.match(b.text, /MOST RECENT EXCHANGES/);
  assert.match(b.text, /older messages omitted to fit the budget/);
  // The newest of the one-line list are the ones kept.
  assert.match(b.text, /message 390 about/);
  assert.doesNotMatch(b.text, /\] message 0 about/);
  assert.match(b.text, /HOW TO USE THIS/);
});

test('a short conversation lists every earlier message, as before', () => {
  const b = handoff.summarize(longConversation(12), {});
  assert.match(b.text, /EARLIER \(6 messages/);
  assert.doesNotMatch(b.text, /omitted to fit/);
  assert.match(b.text, /\] message 0 about/);
});

// A run of the Claude path with a stand-in SDK whose query records what it
// was given and answers at once. A dashboard profile: no tenant to sign in to.
function runHarness(t, { mailboxes = [], kind = 'dashboard' } = {}) {
  const dir = tmp(t);
  const profile = { id: 'p-' + kind, name: kind, cloud: 'commercial', kind, workspace: path.join(dir, 'ws') };
  fs.mkdirSync(profile.workspace, { recursive: true });
  const store = { data: { profiles: [profile], activeCloud: 'commercial', mailboxes, claudeAccounts: [{ id: 'default', name: 'Default' }] }, save() {}, flush() {}, activeProfile: () => profile };
  const calls = [];
  const sdk = {
    tool: (name, description, inputSchema, handler) => ({ name, description, inputSchema, handler }),
    createSdkMcpServer: (cfg) => cfg,
    query: ({ prompt, options }) => {
      const call = { prompt, options };
      calls.push(call);
      const it = (async function* () {
        // The turn loop sends its message as a stream (see SUGGESTION WAITS
        // FOR AN OPEN INPUT in src/assistant.js), so the text is read off it
        // here, as the CLI would, and recorded as the prompt.
        if (typeof prompt !== 'string') {
          const first = await prompt.next();
          const content = first.value && first.value.message && first.value.message.content;
          call.prompt = typeof content === 'string' ? content
            : Array.isArray(content) ? content.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n') : '';
        }
        yield { type: 'system', subtype: 'init', session_id: 'new-session' };
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } };
        yield { type: 'result', subtype: 'success', session_id: 'new-session', result: 'ok' };
      })();
      it.interrupt = async () => {};
      return it;
    },
  };
  const a = new Assistant({ store, dataDir: dir, userDataDir: dir, cloudName: (c) => c, loadEngineSdk: async () => sdk, sessionOnDisk: () => true });
  const handlers = new Proxy({}, { get: (_o, k) => (k === 'then' ? undefined : () => {}) });
  return { a, dir, profile, calls, handlers };
}

test('a conversation whose session was saved under another Claude account carries its own record', async (t) => {
  const { a, dir, profile, calls, handlers } = runHarness(t);
  const account = a._noteAccount(profile.id);
  // The conversation loaded from history: a session from an account this
  // install does not have, and the profile's record ending with turns of the
  // conversation the operator had just left.
  a._save(profile.id, {
    sessionId: 'old-session', account: 'old-account', thread: 'aaaa1111',
    messages: [{ role: 'user', text: 'Export the contoso Sentinel config', ts: 1 }, { role: 'assistant', text: 'The export is ready in the work folder', ts: 2 }],
  }, 'claude', account);
  handoff.appendNote(dir, profile.id, { engine: 'claude', ask: 'Status of the new desktop hosts', did: 'Drafted the hosts status update', thread: 'bbbb2222' }, account);

  await a.run(profile.id, 'How do I put that into an email?', handlers, { engine: 'claude' });

  assert.equal(calls.length, 1);
  const { prompt, options } = calls[0];
  assert.equal(options.resume, undefined, 'the other account\'s session is not resumed');
  const text = typeof prompt === 'string' ? prompt : '';
  assert.match(text, /saved under a different Claude account/);
  assert.match(text, /Export the contoso Sentinel config/);
  const other = text.indexOf('OTHER CONVERSATIONS ON THIS PROFILE');
  const mine = text.indexOf('THE CONVERSATION THE OPERATOR IS IN:');
  const left = text.indexOf('Status of the new desktop hosts');
  assert.ok(other >= 0 && left > other && left < mine, 'the conversation left behind is set apart');
  assert.ok(text.indexOf('How do I put that into an email?') > mine);
  // The turn is recorded under the conversation's own thread.
  const last = handoff.readNotes(dir, profile.id, account).pop();
  assert.equal(last.thread, 'aaaa1111');
});

test('a conversation whose session is under this account and on disk resumes as before', async (t) => {
  const { a, profile, calls, handlers } = runHarness(t);
  const account = a._noteAccount(profile.id);
  a._save(profile.id, {
    sessionId: 'kept-session', account, thread: 'aaaa1111',
    messages: [{ role: 'user', text: 'earlier', ts: 1 }, { role: 'assistant', text: 'answer', ts: 2 }],
  }, 'claude', account);
  await a.run(profile.id, 'and then?', handlers, { engine: 'claude' });
  assert.equal(calls[0].options.resume, 'kept-session');
  assert.doesNotMatch(String(calls[0].prompt), /NEW SESSION/);
});

// A mail-capable profile's conversation from an account this install does not
// know. Which mailboxes that account could read is not on record, so a pin
// the run's account cannot satisfy keeps the record where it is.
async function unknownAccountRun(t, mailboxes) {
  const h = runHarness(t, { kind: 'email', mailboxes });
  const account = h.a._noteAccount(h.profile.id);
  h.a._save(h.profile.id, {
    sessionId: 'old-session', account: 'gone-account', thread: 'aaaa1111',
    messages: [{ role: 'user', text: 'Summarize the pinned inbox thread', ts: 1 }, { role: 'assistant', text: 'The thread says the audit moved', ts: 2 }],
  }, 'claude', account);
  await h.a.run(h.profile.id, 'Turn that into a reply', h.handlers, { engine: 'claude' });
  assert.equal(h.calls.length, 1);
  return String(h.calls[0].prompt);
}

test('a conversation from an unknown account is not carried while a mailbox is pinned to another account', async (t) => {
  const text = await unknownAccountRun(t, [{ id: 'm1', email: 'audit@contoso.com', requiredAccount: 'acct-regulated' }]);
  assert.match(text, /held by a different Claude account/);
  assert.match(text, /ask them to paste/);
  assert.doesNotMatch(text, /The thread says the audit moved/);
  assert.doesNotMatch(text, /CONTINUITY BRIEF/);
});

test('a conversation from an unknown account is carried when no pin could have applied to it', async (t) => {
  const text = await unknownAccountRun(t, [{ id: 'm1', email: 'shared@contoso.com' }]);
  assert.match(text, /saved under a different Claude account/);
  assert.match(text, /The thread says the audit moved/);
});

// The heading names what the brief holds. Claude calling assistant_handoff is
// handed Codex's conversation, which can be empty, and a brief of Claude's own
// turns was headed "the Codex conversation".
test('a brief with no transcript is headed by the engines that ran its turns', () => {
  const b = handoff.summarize({ engine: 'codex', messages: [] }, { engine: 'codex', notes: [note('aaaa1111', 'first', 1), note('aaaa1111', 'second', 2)], threads: ['aaaa1111'] });
  assert.match(b.text, /^HANDOFF BRIEF - the recorded work on this profile \(Claude\)$/m);
  assert.doesNotMatch(b.text, /Codex conversation/);
});

test('a brief with a transcript is still headed by that conversation\'s engine', () => {
  const b = handoff.summarize({ engine: 'codex', messages: [{ role: 'user', text: 'hi', ts: 1 }, { role: 'assistant', text: 'hello', ts: 2 }] }, { notes: [note(null, 'x', 1)] });
  assert.match(b.text, /^HANDOFF BRIEF - the Codex conversation for this profile$/m);
});

test('the closing note does not claim the record came from a different engine', () => {
  const b = handoff.summarize({ engine: 'claude', messages: [{ role: 'user', text: 'hi', ts: 1 }] }, {});
  assert.doesNotMatch(b.text, /different engine/);
  assert.match(b.text, /earlier work on\s+this profile, by this engine or another/);
});

// The same incident's second step: the new session called assistant_handoff,
// which was handed only the other engine's (empty) conversation and said the
// operator's conversation had no stored record, above the other
// conversations' turns. It now carries the caller's own saved conversation.
test('assistant_handoff with nothing from the other engine carries the caller\'s own conversation', (t) => {
  const { a, dir, profile } = runHarness(t);
  const account = a._noteAccount(profile.id);
  a._save(profile.id, {
    sessionId: 's1', account, thread: 'aaaa1111',
    messages: [{ role: 'user', text: 'Which tracker items are only best practice?', ts: 1 }, { role: 'assistant', text: 'Rows 54 to 69 are best practice', ts: 2 }],
  }, 'claude', account);
  handoff.appendNote(dir, profile.id, { engine: 'claude', ask: 'Sweep the Sentinel incidents', did: 'Closed five incidents', thread: 'bbbb2222' }, account);

  const b = a._handoffBrief(profile, 'claude');
  assert.doesNotMatch(b.text, /has no stored record/);
  assert.match(b.text, /^HANDOFF BRIEF - the Claude conversation for this profile$/m);
  const other = b.text.indexOf('OTHER CONVERSATIONS ON THIS PROFILE');
  const mine = b.text.indexOf('THE CONVERSATION THE OPERATOR IS IN:');
  assert.ok(other >= 0 && b.text.indexOf('Sweep the Sentinel incidents') > other && b.text.indexOf('Sweep the Sentinel incidents') < mine);
  assert.ok(b.text.lastIndexOf('Rows 54 to 69 are best practice') > mine);
});

test('assistant_handoff still prefers the other engine\'s conversation when it has one', (t) => {
  const { a, profile } = runHarness(t);
  const account = a._noteAccount(profile.id);
  a._save(profile.id, { sessionId: 's1', account, thread: 'aaaa1111', messages: [{ role: 'user', text: 'claude side', ts: 1 }] }, 'claude', account);
  a._save(profile.id, { sessionId: 't1', thread: 'cccc3333', messages: [{ role: 'user', text: 'codex side request', ts: 2 }] }, 'codex');
  const b = a._handoffBrief(profile, 'claude');
  assert.match(b.text, /codex side request/);
  assert.doesNotMatch(b.text, /claude side/);
});
