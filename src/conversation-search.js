// Searching a profile's past conversations for the history picker's search box
// (src/renderer/assistant-panel.js, openHistory). Pure apart from reading the
// archive folder it is handed, so the matching rules are unit-tested without
// Electron (tests/unit/conversation-search.test.js).
//
// WHAT IS SEARCHED. Only what the operator and the assistant said: each user and
// assistant message's text and its notices, the words the panel draws. Tool
// results, the frame and the Custom API call trace are not: they are most of a
// record, they hold text the tenant and outside sources wrote, and the picker
// would then offer conversations the operator never saw the words in.
//
// WHERE. Only the one archive folder the caller names. Assistant._archiveDir
// already holds that to the profile, engine and account on screen, so a search
// can never reach another tenant's or another account's history.
//
// COST. Archives are operator data that are never pruned, so a profile's folder
// only grows. The files are read asynchronously, newest first, one at a time, so
// the main process keeps answering while a search runs; the search stops at
// MAX_RESULTS matching conversations, at TIME_BUDGET_MS, or as soon as the
// caller says it was superseded by a newer search (the operator kept typing).
'use strict';

const fs = require('fs');
const path = require('path');
// The match rule is the find bar's own, so a conversation listed here opens
// with its words found on screen (src/renderer/find-text.js).
const findText = require('./renderer/find-text');

const MIN_QUERY = 2;
const MAX_QUERY = 200;
const MAX_RESULTS = 30;
const SNIPPETS_PER_CONVERSATION = 3;
const SNIPPET_RADIUS = 60;
const TIME_BUDGET_MS = 4000;
const ARCHIVE_NAME = /^\d+\.json$/;

// The query as matched (findText.normalizeQuery: whitespace collapsed, case
// folded), capped. Returns '' for one too short to be worth reading every
// archive for.
function normalizeQuery(q) {
  return findText.normalizeFindQuery(String(q == null ? '' : q).slice(0, MAX_QUERY * 4), MIN_QUERY).slice(0, MAX_QUERY).trim();
}

// An assistant reply as the panel draws it, roughly: the markdown markers that
// never show on screen (bold and code ticks, a link's address, heading and
// quote marks) are taken out, so a search does not list a conversation for
// words that only exist in the markup, or miss a phrase split by it.
function visibleMarkdown(text) {
  return String(text)
    .replace(/^```.*$/gm, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|`/g, '')
    .replace(/^\s{0,3}(#{1,6}|>)\s?/gm, '');
}

// The searchable words of one message, as the panel shows them: its text, then
// any notices (a provider failure it recovered from, a usage-limit wait). Only
// user and assistant messages; anything else in the record is not a message
// the operator read.
function messageText(m) {
  if (!m || (m.role !== 'user' && m.role !== 'assistant')) return '';
  let out = typeof m.text === 'string' ? m.text : '';
  if (m.role === 'assistant') out = visibleMarkdown(out);
  if (Array.isArray(m.notices)) {
    for (const n of m.notices) if (n && typeof n.text === 'string') out += '\n' + n.text;
  } else if (typeof m.notice === 'string') {
    out += '\n' + m.notice;
  }
  return out;
}

// A short window around one match ([start, end) in `text`), split so the
// renderer can mark the match with an element of its own rather than through
// HTML. Each part's whitespace is collapsed so a snippet is one line.
function snippetAt(text, start, end) {
  const flat = (x) => x.replace(/\s+/g, ' ');
  const from = Math.max(0, start - SNIPPET_RADIUS);
  const to = Math.min(text.length, end + SNIPPET_RADIUS);
  return {
    before: (from > 0 ? '...' : '') + flat(text.slice(from, start)),
    match: flat(text.slice(start, end)),
    after: flat(text.slice(end, to)) + (to < text.length ? '...' : ''),
  };
}

// How one conversation record matches: the number of matches across its
// messages and up to SNIPPETS_PER_CONVERSATION snippets, first ones first.
// Returns null when nothing matches. `query` must already be normalized.
function searchRecord(data, query) {
  if (!query || !data || !Array.isArray(data.messages)) return null;
  let hits = 0;
  const snippets = [];
  for (const m of data.messages) {
    const text = messageText(m);
    if (!text) continue;
    const found = findText.findMatches(text, query);
    hits += found.length;
    for (const [a, b] of found) {
      if (snippets.length >= SNIPPETS_PER_CONVERSATION) break;
      snippets.push({ role: m.role, ...snippetAt(text, a, b) });
    }
  }
  return hits ? { hits, snippets } : null;
}

// Search every archived conversation in `dir`, newest first.
//
// opts.superseded: a function that returns true once this search is no longer
// wanted; checked before each file. opts.now (tests) replaces Date.now.
// opts.title(data): what to call a conversation, the picker's own title rule.
//
// Returns { results, truncated, cancelled }: truncated says the search stopped
// at the result cap or the time budget with archives left unread, so the
// picker can say so rather than imply there is nothing more.
async function searchArchives(dir, rawQuery, opts = {}) {
  const query = normalizeQuery(rawQuery);
  const out = { results: [], truncated: false, cancelled: false };
  if (!query) return out;
  const superseded = typeof opts.superseded === 'function' ? opts.superseded : () => false;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const title = typeof opts.title === 'function' ? opts.title : () => '';
  let files;
  try {
    files = (await fs.promises.readdir(dir)).filter((f) => ARCHIVE_NAME.test(f));
  } catch {
    return out; // no archive folder yet: nothing archived on this profile
  }
  files.sort((a, b) => parseInt(b, 10) - parseInt(a, 10));
  const started = now();
  for (let i = 0; i < files.length; i++) {
    if (superseded()) { out.cancelled = true; return out; }
    if (out.results.length >= MAX_RESULTS || now() - started > TIME_BUDGET_MS) {
      out.truncated = true;
      break;
    }
    const f = files[i];
    let data;
    try {
      data = JSON.parse(await fs.promises.readFile(path.join(dir, f), 'utf8'));
    } catch {
      continue; // unreadable: the picker's list skips it too
    }
    const found = searchRecord(data, query);
    if (!found) continue;
    out.results.push({
      name: f,
      ts: parseInt(f, 10),
      title: String(title(data) || ''),
      count: Array.isArray(data.messages) ? data.messages.length : 0,
      resumable: !!data.sessionId,
      hits: found.hits,
      snippets: found.snippets,
    });
  }
  return out;
}

module.exports = {
  normalizeQuery, messageText, visibleMarkdown, searchRecord, searchArchives,
  MIN_QUERY, MAX_QUERY, MAX_RESULTS, SNIPPETS_PER_CONVERSATION, TIME_BUDGET_MS,
};
