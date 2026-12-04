// Deterministic three-way merge of a text file, line by line.
//
// base is the copy we last set the file to, theirs is the operator's edited
// copy, ours is what we ship now. Where only one side changed a passage that
// side wins; where both made the same change it is taken once; where they
// disagree the whole merge is a conflict and no text is produced. Nothing here
// is a model, so nothing can be invented - the price is that a passage both
// sides touched is handed to a person rather than resolved by guessing, and
// for a playbook that can lock a tenant out that is the right price.
//
// This is classic diff3: align base against each side by longest common
// subsequence, walk the base, and treat every line matched on BOTH sides as a
// stable anchor. The runs between anchors are the chunks to reconcile.
'use strict';

function splitLines(s) { return String(s).replace(/\r\n/g, '\n').split('\n'); }

// LCS alignment of a against b: for each index of a, the matching index in b
// or -1. Playbooks are a few hundred lines, so the quadratic table is cheap
// and a dependency would cost more than it saves.
function align(a, b) {
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const map = new Int32Array(n).fill(-1);
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { map[i] = j; i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  return map;
}

function same(x, y) {
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

function merge3(baseText, theirsText, oursText) {
  const base = splitLines(baseText);
  const theirs = splitLines(theirsText);
  const ours = splitLines(oursText);
  const mt = align(base, theirs);
  const mo = align(base, ours);

  const out = [];
  let conflicts = 0;
  const resolve = (b, t, o) => {
    if (same(t, b)) out.push(...o);       // the operator left it alone: take ours
    else if (same(o, b)) out.push(...t);  // we left it alone: take theirs
    else if (same(t, o)) out.push(...t);  // both made the same change
    else conflicts++;                     // both changed it differently
  };

  let ib = 0, it = 0, io = 0;
  for (let i = 0; i < base.length; i++) {
    if (mt[i] < 0 || mo[i] < 0) continue; // not an anchor: stays inside the chunk
    resolve(base.slice(ib, i), theirs.slice(it, mt[i]), ours.slice(io, mo[i]));
    out.push(base[i]);
    ib = i + 1; it = mt[i] + 1; io = mo[i] + 1;
  }
  resolve(base.slice(ib), theirs.slice(it), ours.slice(io));

  if (conflicts) return { clean: false, text: null, conflicts };
  // The file keeps the operator's line endings: it is their copy being updated.
  const eol = /\r\n/.test(String(theirsText)) ? '\r\n' : '\n';
  return { clean: true, text: out.join(eol), conflicts: 0 };
}

// A unified diff, for showing a change to somebody rather than applying it.
// Same alignment as the merge, so what the agent reads and what the merge
// reasons about cannot disagree. Changed runs only, with a little context: a
// whole playbook printed line by line buries the three lines that differ, and
// the agent pays for every one of them.
function unifiedDiff(before, after, { context = 3, maxLines = 400 } = {}) {
  const A = String(before).replace(/\r\n/g, '\n').split('\n');
  const B = String(after).replace(/\r\n/g, '\n').split('\n');
  const map = align(A, B);
  const rows = [];
  let j = 0;
  for (let i = 0; i < A.length; i++) {
    if (map[i] < 0) { rows.push({ t: '-', s: A[i] }); continue; }
    while (j < map[i]) rows.push({ t: '+', s: B[j++] });
    rows.push({ t: ' ', s: A[i] });
    j = map[i] + 1;
  }
  while (j < B.length) rows.push({ t: '+', s: B[j++] });

  const keep = new Set();
  rows.forEach((r, i) => {
    if (r.t === ' ') return;
    for (let k = Math.max(0, i - context); k <= Math.min(rows.length - 1, i + context); k++) keep.add(k);
  });
  const out = [];
  let last = -1, changed = 0;
  for (let i = 0; i < rows.length; i++) {
    if (!keep.has(i)) continue;
    if (last >= 0 && i > last + 1) out.push('...');
    out.push(rows[i].t + rows[i].s);
    if (rows[i].t !== ' ') changed++;
    last = i;
  }
  const truncated = out.length > maxLines;
  return {
    text: (truncated ? out.slice(0, maxLines).concat(['... diff truncated at ' + maxLines + ' lines; read the file for the rest']) : out).join('\n'),
    changed,
    truncated,
  };
}

module.exports = { merge3, unifiedDiff };
