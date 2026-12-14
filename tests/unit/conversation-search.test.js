// Searching past conversations from the history picker (src/conversation-search.js).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cs = require('../../src/conversation-search');

function archiveDir(records) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-search-'));
  for (const [name, data] of Object.entries(records)) {
    fs.writeFileSync(path.join(dir, name), typeof data === 'string' ? data : JSON.stringify(data));
  }
  return dir;
}

test('a query is collapsed, lower-cased and must be at least two characters', () => {
  assert.equal(cs.normalizeQuery('  Conditional   Access '), 'conditional access');
  assert.equal(cs.normalizeQuery('a'), '');
  assert.equal(cs.normalizeQuery(null), '');
  assert.equal(cs.normalizeQuery('x'.repeat(500)).length, cs.MAX_QUERY);
});

test('only user and assistant words are searched, with their notices', () => {
  assert.equal(cs.messageText({ role: 'tool', text: 'secret' }), '');
  assert.equal(cs.messageText({ role: 'system', text: 'frame' }), '');
  assert.match(cs.messageText({ role: 'assistant', text: 'a', notice: 'usage limit' }), /usage limit/);
  assert.match(cs.messageText({ role: 'assistant', text: 'a', notices: [{ at: 0, text: 'provider failed' }] }), /provider failed/);
});

test('searchRecord counts every match, case-insensitive, and keeps the first snippets', () => {
  const data = { messages: [
    { role: 'user', text: 'Check the MFA policy for contoso' },
    { role: 'assistant', text: 'The mfa policy is on.\nMFA is required for admins. mfa again.' },
    { role: 'tool', text: 'mfa mfa mfa' },
  ] };
  const r = cs.searchRecord(data, 'mfa');
  assert.equal(r.hits, 4);
  assert.equal(r.snippets.length, cs.SNIPPETS_PER_CONVERSATION);
  assert.equal(r.snippets[0].role, 'user');
  assert.equal(r.snippets[0].match, 'MFA'); // the original case is shown
  assert.equal(r.snippets[0].before, 'Check the ');
  // A snippet is one line, whatever the message's line breaks were.
  for (const s of r.snippets) assert.doesNotMatch(s.before + s.match + s.after, /\n/);
});

test('a match across a line break is found, and a long message is trimmed around it', () => {
  const r = cs.searchRecord({ messages: [{ role: 'user', text: 'x'.repeat(300) + ' named\nlocation ' + 'y'.repeat(300) }] }, 'named location');
  assert.equal(r.hits, 1);
  assert.ok(r.snippets[0].before.startsWith('...'));
  assert.ok(r.snippets[0].after.endsWith('...'));
  assert.equal(cs.searchRecord({ messages: [{ role: 'user', text: 'nothing here' }] }, 'mfa'), null);
  assert.equal(cs.searchRecord({}, 'mfa'), null);
});

test('markdown that never shows on screen is not searched, and cannot split a phrase', () => {
  const data = { messages: [{ role: 'assistant', text: 'See the **named** location in [the policy](https://contoso.example/secretword)' }] };
  assert.equal(cs.searchRecord(data, 'named location').hits, 1);
  assert.equal(cs.searchRecord(data, 'secretword'), null);
  assert.equal(cs.searchRecord(data, 'the policy').hits, 1);
  // A user's own words are drawn as typed, so they are searched as typed.
  assert.equal(cs.searchRecord({ messages: [{ role: 'user', text: 'a **b**' }] }, '**b**').hits, 1);
});

test('snippets keep the original text around a match after a lengthening character', () => {
  const r = cs.searchRecord({ messages: [{ role: 'user', text: 'İstanbul office tenant' }] }, 'tenant');
  assert.equal(r.snippets[0].match, 'tenant');
  assert.equal(r.snippets[0].before, 'İstanbul office ');
});

test('searchArchives returns matching conversations newest first and skips what it cannot read', async () => {
  const dir = archiveDir({
    '1000.json': { messages: [{ role: 'user', text: 'old mailbox question' }] },
    '3000.json': { sessionId: 's', messages: [{ role: 'user', text: 'new Mailbox rule' }, { role: 'assistant', text: 'done' }] },
    '2000.json': { messages: [{ role: 'user', text: 'unrelated' }] },
    '4000.json': '{not json',
    'index.json': { '1000.json': { title: 'mailbox' } }, // the picker's index is not a conversation
  });
  const r = await cs.searchArchives(dir, 'mailbox', { title: (d) => d.messages[0].text });
  assert.deepEqual(r.results.map((x) => x.name), ['3000.json', '1000.json']);
  assert.equal(r.results[0].resumable, true);
  assert.equal(r.results[0].count, 2);
  assert.equal(r.results[0].title, 'new Mailbox rule');
  assert.equal(r.truncated, false);
});

test('searchArchives reads nothing for a short query or a missing folder', async () => {
  assert.deepEqual((await cs.searchArchives(os.tmpdir(), 'a')).results, []);
  assert.deepEqual((await cs.searchArchives(path.join(os.tmpdir(), 'fd-no-such-folder-' + Date.now()), 'mailbox')).results, []);
});

test('searchArchives stops at the result cap and says it did', async () => {
  const records = {};
  for (let i = 1; i <= cs.MAX_RESULTS + 5; i++) records[i + '.json'] = { messages: [{ role: 'user', text: 'tenant ' + i }] };
  const r = await cs.searchArchives(archiveDir(records), 'tenant');
  assert.equal(r.results.length, cs.MAX_RESULTS);
  assert.equal(r.truncated, true);
  assert.equal(r.results[0].name, (cs.MAX_RESULTS + 5) + '.json');
});

test('searchArchives stops at the time budget, and when a newer search supersedes it', async () => {
  const dir = archiveDir({
    '1.json': { messages: [{ role: 'user', text: 'tenant one' }] },
    '2.json': { messages: [{ role: 'user', text: 'tenant two' }] },
  });
  let t = 0;
  const slow = await cs.searchArchives(dir, 'tenant', { now: () => (t += cs.TIME_BUDGET_MS) });
  assert.equal(slow.truncated, true);
  assert.ok(slow.results.length < 2);
  const gone = await cs.searchArchives(dir, 'tenant', { superseded: () => true });
  assert.equal(gone.cancelled, true);
  assert.deepEqual(gone.results, []);
});
