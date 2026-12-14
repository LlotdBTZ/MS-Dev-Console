// The one rule for what counts as a match when searching assistant messages,
// shared by the find bar (assistant-panel.js, in the page) and the search of
// past conversations (src/conversation-search.js, in main). The two used to
// match differently, so a conversation the history search listed could open
// with a find bar that said No matches. Pure, so tests/unit/find-text.test.js
// covers it.
//
// THE RULE. Case-insensitive, and any run of whitespace (line breaks included)
// matches any other run, so "named location" finds "named\nlocation". Offsets
// returned are always offsets into the ORIGINAL text, so a caller can mark or
// slice exactly the characters that matched.
'use strict';

// Lower-case without changing the length. String#toLowerCase can: a dotted
// capital I (U+0130) becomes two code units, and every offset after it would
// then point one character off in the original text, which marked the wrong
// words and could make a split run past the end of a text node. A character
// whose lower case is a different length is compared as it is.
function foldCase(s) {
  const str = String(s);
  // ASCII lower-cases one for one, so most text takes the fast path.
  if (!/[^\x20-\x7e\s]/.test(str)) return str.toLowerCase();
  let out = '';
  for (const ch of str) {
    const l = ch.toLowerCase();
    out += l.length === ch.length ? l : ch;
  }
  return out;
}

// A query as matched: whitespace collapsed and folded. '' for one too short to
// search for.
function normalizeFindQuery(q, min = 2) {
  const s = foldCase(String(q == null ? '' : q).replace(/\s+/g, ' ').trim());
  return s.length >= min ? s : '';
}

// Every match of `query` (already normalized) in `text`, as [start, end)
// offsets into `text`, in order and not overlapping. `limit` caps how many.
function findMatches(text, query, limit = Infinity) {
  const out = [];
  if (!query) return out;
  const src = String(text);
  // The text with each whitespace run collapsed to one space, folded, and a
  // map from each of its positions back to a position in `src`.
  const folded = foldCase(src);
  let flat = '';
  const map = [];
  for (let i = 0; i < src.length; i++) {
    if (/\s/.test(src[i])) {
      if (flat.endsWith(' ')) continue;
      flat += ' ';
    } else {
      flat += folded[i];
    }
    map.push(i);
  }
  let from = 0;
  while (out.length < limit) {
    const at = flat.indexOf(query, from);
    if (at < 0) break;
    // A normalized query neither starts nor ends with a space, so both ends
    // land on real characters of `src`.
    const end = at + query.length;
    out.push([map[at], map[end - 1] + 1]);
    from = end;
  }
  return out;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { foldCase, normalizeFindQuery, findMatches };
}
