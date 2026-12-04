// Playbooks catalog - a versioned, user-visible best-practices repo on disk.
// Data + filesystem access only (no Electron), mirrors the shape of portals.js.
// The repo lives at Documents\Flightdeck\Playbooks; bundled defaults under
// <root>/playbooks seed it add-if-absent so user edits are never clobbered.
'use strict';
const fs = require('fs');
const { diag } = require('./diag-log');
const path = require('path');
const crypto = require('crypto');
const { writeFileAtomicSync } = require('./atomic-write');
const { localDate } = require('./local-date');

// Frontmatter is scalar key: value only (no nested YAML), so the parser is tiny
// and dependency-free. Everything richer (prereqs, WAF checklist, params detail)
// lives as Markdown in the body.
//
// An all-digit value is read as a number unless `numbers` is false. Tickets
// and projects pass false: their values are ids compared by identity, and a
// project id is also a file name, so "1042" read back as a number matched no
// listed project and "0042" read back as 42 named a file that does not exist.
function parseFrontmatter(text, { numbers = true } = {}) {
  const s = String(text || '');
  const m = /^---\s*\n([\s\S]*?)\n---\s*\n?/.exec(s);
  if (!m) return { meta: {}, body: s };
  const meta = {};
  for (const raw of m[1].split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf(':');
    if (i < 0) continue;
    const key = line.slice(0, i).trim();
    let val = line.slice(i + 1).trim();
    if (numbers && /^-?\d+$/.test(val)) val = Number(val);
    meta[key] = val;
  }
  return { meta, body: s.slice(m[0].length) };
}

// Top-level folders that are not playbook categories. 'collections' holds the
// suites (ordered programs of member playbooks) and is scanned separately.
// intune-exports holds the Intune policy JSON the gcch playbooks import verbatim. It
// is not a playbook category and must not be scanned as one.
const RESERVED = new Set(['DOCTRINE.md', '.git', '.gitignore', 'README.md', 'node_modules', 'collections', '.shipped', 'intune-exports']);
// Display order for known categories; unknown categories sort after, alphabetically.
const CATEGORY_ORDER = ['infra', 'identity', 'security', 'governance', 'endpoint', 'monitoring', 'ai', 'collab', 'docs', 'data'];
// How long a playbook file must have been untouched before its scan is cached.
// See _repoScan for why a just-written file can never be trusted to a signature.
const SETTLE_MS = 2000;

const DOCTRINE_FALLBACK =
  'Deployment doctrine: always follow Azure Landing Zones (ALZ) and apply the Well-Architected Framework (WAF) five pillars per workload. Integrate with existing IaC and resources; never greenfield over an existing estate.';

// Frontmatter carries comma-separated lists as a plain string. An absent key
// takes the caller's default; a present but empty one is a deliberate empty
// list, which matters for `clouds`: "clouds:" with nothing after it should not
// silently mean "both clouds".
function splitList(value, fallback) {
  if (value === undefined || value === null) return fallback.slice();
  const parts = String(value)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  // A key left blank means the same as one left out. Keeping "clouds:" with
  // nothing after it as an empty list would give two spellings of the same
  // thing, and an empty cloud list has no useful meaning: a playbook that runs
  // in no cloud is a playbook nobody can run.
  return parts.length ? parts : fallback.slice();
}

const { merge3, unifiedDiff } = require('./merge3');

const SHIPPED_MANIFEST = '.shipped.json';
// Held-back files the operator has already decided about. Kept out of the
// manifest because the manifest means one thing only - the hash we shipped -
// and an acknowledgement recorded there would read as "this is our copy" and
// let the next update silently overwrite their work.
const ACK_FILE = '.shipped-ack.json';
// Merges applied automatically and not yet reviewed: which version brought
// the change, and where the pre-merge copy was kept.
const MERGED_FILE = '.shipped-merged.json';
// Generated at build time from git by upstream's scripts/changes.js: per
// file, what changed in which version and why. Read from the builtin tree
// only. That script is not in this fork, so the shipped copy is frozen at
// 3.6.0 and playbook changes made here are not listed in it.
const CHANGES_FILE = 'CHANGES.json';

// The Intune policy exports the gcch playbooks import verbatim. Not a playbook
// category, but it must still be seeded into the operator's folder.
const EXPORTS_DIR = 'intune-exports';

// Manifest entries used to be bare hashes (2.25.1 and 2.26.0). They now carry
// the version that shipped the content, so the card can show only the changes
// newer than the copy the operator edited. Both shapes are read.
function manifestEntry(manifest, rel) {
  const v = manifest[rel];
  if (!v) return null;
  if (typeof v === 'string') return { hash: v, version: null };
  return { hash: v.hash, version: v.version || null };
}

function semverParts(v) {
  const m = String(v || '').match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [+m[1], +m[2], +m[3]] : null;
}

// Newer than, numerically: 1.10.0 is newer than 1.9.0. An entry with no
// parseable version is shown rather than hidden.
function semverGt(a, b) {
  const x = semverParts(a), y = semverParts(b);
  if (!x || !y) return true;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

// The ledger entries the operator has not got: those newer than the version
// that shipped the copy they edited. No known version means show everything.
function newerThan(entries, version) {
  if (!Array.isArray(entries)) return [];
  if (!version) return entries.slice();
  return entries.filter((e) => semverGt(e.version, version));
}

function sha(file) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch { return null; }
}

// A backup name that never destroys an existing backup.
//
// The name used to be <file>.pre-<version>.bak, fixed, and every writer copied
// straight over it. So the SECOND time a file was backed up at the same app
// version, the copy being preserved was overwritten by the content it was
// meant to protect the operator from, and their text existed nowhere on disk -
// while the tool still reported "the previous copy is <file>.pre-2.31.0.bak".
// A backup that can be silently replaced is not a backup.
function freeBackup(file, tag) {
  const first = file + '.pre-' + tag + '.bak';
  if (!fs.existsSync(first)) return first;
  for (let i = 2; i < 1000; i++) {
    const n = file + '.pre-' + tag + '-' + i + '.bak';
    if (!fs.existsSync(n)) return n;
  }
  return null;
}

// Bring an app-owned tree up to the shipped version WITHOUT destroying anything
// the operator wrote.
//
// THE BUG THIS REPLACES. seed() only ever ADDED files, so a playbook folder that
// already existed never changed again. Every fix shipped after a user's first
// run was invisible to them: on this machine the running app was 2.25.0 while
// Documents/Flightdeck/Playbooks still held the 2026-08-29 originals, missing
// all 17 critical fixes - including the Exchange transport rule that, left
// enabled, bounces every outbound external mail. The remediation was landing in
// the repo and reaching nobody.
//
// The manifest is what makes updating safe. It records the hash of each file AS
// SHIPPED at the last seed, so a later run can tell "the operator edited this"
// from "this is just an older shipped version", which a plain content compare
// cannot. Unmodified files are refreshed; edited ones are left alone and named
// in the report.
//
// The awkward case is the FIRST run after this change, where there is no
// manifest and a differing file could be either. Rather than guess, the old file
// is copied aside to <name>.pre-<version>.bak and then replaced, so the operator
// keeps their content and the agent stops executing a stale playbook. Silently
// keeping it would leave known hazards live; silently overwriting would destroy
// work. Backing up does neither.
//
// EDITED IS NOT THE SAME AS HELD BACK. 2.26.0 reported every edited file as
// held back on every launch, with nothing newer shipped - it conflated "you
// changed this" with "an update is waiting". Now an edited file is only held
// back when a newer shipped copy exists that could not be applied.
//
// And most of those CAN be applied. Their edit and our fix nearly always touch
// different parts of the file, so a base-theirs-ours merge keeps both. The
// base is a snapshot, kept in stateDir, of whatever we last set the file to.
// The merge is deterministic; a conflict, or a missing base, is held back for
// a person. A merge writes their pre-merge copy beside the file first.
function syncShipped(src, dest, manifest, report, relBase, ctx) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    const rel = relBase ? relBase + '/' + entry.name : entry.name;
    if (entry.isDirectory()) { syncShipped(s, d, manifest, report, rel, ctx); continue; }

    const shippedHash = sha(s);
    const known = manifestEntry(manifest, rel);
    const record = () => { manifest[rel] = { hash: shippedHash, version: ctx.version }; };
    const snap = path.join(ctx.stateDir, rel);
    // The snapshot moves only when the repo copy is set to the shipped
    // content. While a file is edited it stays put: it is the base they
    // edited from, and the next merge depends on it.
    const snapshot = () => {
      try {
        if (sha(snap) !== shippedHash) { fs.mkdirSync(path.dirname(snap), { recursive: true }); fs.copyFileSync(s, snap); }
      } catch {}
    };

    if (!fs.existsSync(d)) {
      fs.copyFileSync(s, d);
      record(); snapshot();
      report.added.push(rel);
      continue;
    }

    const currentHash = sha(d);
    if (currentHash === shippedHash) {
      // Already current. Keep the version that shipped this content unless
      // the manifest does not know it (takeShipped, or a bare-hash entry).
      if (!known || known.hash !== shippedHash || !known.version) record();
      snapshot();
      continue;
    }

    if (known && currentHash === known.hash) {
      // Untouched since we shipped it, just older. Safe to update.
      fs.copyFileSync(s, d);
      record(); snapshot();
      report.updated.push(rel);
      continue;
    }

    if (!known) {
      // No manifest entry - the first run after the manifest was introduced.
      // Cannot tell an edit from an old shipped copy, so preserve theirs
      // beside the new one. If that copy cannot be made (no free backup name,
      // a locked file, a full disk) the file is held back exactly as a failed
      // merge backup is: overwriting it then would destroy the only copy of
      // whatever the operator wrote.
      const backup = freeBackup(d, ctx.version);
      try {
        if (!backup) throw new Error('no free backup name');
        fs.copyFileSync(d, backup);
      } catch {
        report.skipped.push(rel);
        ctx.reasons[rel] = 'backup-failed';
        continue;
      }
      report.backedUp.push(rel);
      fs.copyFileSync(s, d);
      record(); snapshot();
      report.updated.push(rel);
      continue;
    }

    // Edited locally.
    if (shippedHash === known.hash) { report.modified.push(rel); continue; } // nothing newer shipped
    if (ctx.ack[rel] === shippedHash) { report.skipped.push(rel); ctx.reasons[rel] = 'kept'; continue; }
    if (!fs.existsSync(snap)) { report.skipped.push(rel); ctx.reasons[rel] = 'no-base'; continue; }

    const read = (p) => fs.readFileSync(p, 'utf8');
    const ours = read(s);
    const m = merge3(read(snap), read(d), ours);
    if (!m.clean || !mergedLooksRight(m.text, ours, rel)) {
      report.skipped.push(rel);
      ctx.reasons[rel] = 'conflict';
      ctx.conflicts[rel] = m.conflicts || 1;
      continue;
    }
    const backup = freeBackup(d, 'merge-' + ctx.version);
    try {
      if (!backup) throw new Error('no free backup name');
      fs.copyFileSync(d, backup);
    } catch { report.skipped.push(rel); ctx.reasons[rel] = 'backup-failed'; continue; }
    writeFileAtomicSync(d, m.text);
    record(); snapshot();
    ctx.merged[rel] = { version: ctx.version, from: known.version || null, backup: path.basename(backup), hash: sha(d) };
    report.merged.push(rel);
  }
}

// A clean line merge can still produce something that is not a playbook. The
// one structural thing worth asserting is that it still parses and is still
// the same playbook; anything else is the operator's to judge on the card.
function mergedLooksRight(text, ours, rel) {
  if (!text) return false;
  if (!/\.md$/i.test(rel)) return true;
  const a = parseFrontmatter(text).meta || {};
  const b = parseFrontmatter(ours).meta || {};
  return !!a.id && a.id === b.id;
}

function readMeta(dir) {
  const file = path.join(dir, 'playbook.md');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const { meta, body } = parseFrontmatter(text);
  if (!meta.id) return null;
  let hasIac = false;
  try {
    hasIac = fs.readdirSync(dir).some((f) => /\.(tf|bicep)$/i.test(f));
  } catch {}
  return {
    id: String(meta.id),
    category: String(meta.category || path.basename(path.dirname(dir))),
    title: String(meta.title || meta.id),
    summary: String(meta.summary || ''),
    kind: String(meta.kind || 'operate'),
    // Facets. `clouds` defaults to both, because a playbook that says nothing
    // about a cloud restriction has none: narrowing on absence would silently
    // hide work the operator can do. `requires`/`produces` default to empty.
    clouds: splitList(meta.clouds, ['commercial', 'gcchigh']),
    requires: splitList(meta.requires, []),
    produces: splitList(meta.produces, []),
    source: String(meta.source || 'user'),
    version: typeof meta.version === 'number' ? meta.version : 0,
    updated: String(meta.updated || ''),
    params: String(meta.params || ''),
    tags: String(meta.tags || ''),
    hasIac,
    dir,
    body,
  };
}

// A suite: an ordered program of member playbooks run one by one with approval
// between members. Lives at collections/<id>/collection.md.
function readCollectionMeta(dir) {
  const file = path.join(dir, 'collection.md');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const { meta, body } = parseFrontmatter(text);
  if (!meta.id) return null;
  return {
    id: String(meta.id),
    title: String(meta.title || meta.id),
    summary: String(meta.summary || ''),
    kind: 'suite',
    source: String(meta.source || 'user'),
    version: typeof meta.version === 'number' ? meta.version : 0,
    updated: String(meta.updated || ''),
    tags: String(meta.tags || ''),
    members: String(meta.members || '').split(',').map((s) => s.trim()).filter(Boolean),
    // `owns-members: true` says the members are steps of this program rather
    // than playbooks anyone would pick on their own (the GCCH greenfield build's
    // 28 gcch-* steps). The Library then lists them inside the suite instead of
    // under their categories; see suiteSteps below. Absent means false, so every
    // suite written before the field existed keeps its members in the Library.
    ownsMembers: meta['owns-members'] === true || String(meta['owns-members'] || '').toLowerCase() === 'true',
    dir,
    body,
  };
}

// Which playbooks are steps of a suite rather than standalone picks: every
// suite listing them owns its members, and at least one suite lists them. A
// playbook also listed by a suite that does not own its members stays in the
// Library, because that suite treats it as general-purpose work (break-glass
// admins is in five suites and is still something an operator picks directly).
// Returns { playbookId: { suite, title } } naming the first owning suite, so
// the row can say where the step lives. Pure: takes the collections() list.
function suiteSteps(collections) {
  const owners = new Map(); // id -> first owning suite
  const shared = new Set(); // ids some non-owning suite lists
  for (const c of collections || []) {
    for (const id of c.members || []) {
      if (!c.ownsMembers) shared.add(id);
      else if (!owners.has(id)) owners.set(id, { suite: c.id, title: c.title });
    }
  }
  const out = {};
  for (const [id, where] of owners) if (!shared.has(id)) out[id] = where;
  return out;
}

// ---- Section splitting -------------------------------------------------
// A playbook body is a flat sequence of "## Heading" blocks, but the catalog has
// three structural generations and user-authored guides drift further, so
// nothing here may assume a fixed set. A playbook may have no Intent, may spell
// the WAF block "WAF / security notes" instead of "WAF checklist", and the
// Terraform-bearing ones add "ALZ placement" and "Terraform composition" and put
// "Tenant state ledger" AFTER "Steps". Missing sections are normal: callers ask
// for what they want and take what is there.
// Only level-2 headings split; "###" and deeper stay inside their parent, so a
// section always comes back whole.
function sections(body) {
  const out = {};
  let cur = null;
  let buf = [];
  const flush = () => {
    if (cur !== null) {
      const text = buf.join('\n').replace(/^\s*\n/, '').replace(/\s+$/, '');
      // A body that repeats a heading keeps both blocks, in order, rather than
      // silently losing the first one.
      out[cur] = out[cur] ? out[cur] + '\n\n' + text : text;
    }
    buf = [];
  };
  for (const line of String(body || '').split(/\r?\n/)) {
    const m = /^##[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line);
    if (m) {
      flush();
      cur = m[1].trim();
    } else if (cur !== null) {
      buf.push(line);
    }
  }
  flush();
  return out;
}

// Look a section up tolerantly: exact, then case-insensitive, then a loose word
// match so "WAF" finds "WAF / security notes" and "ledger" finds "Tenant state
// ledger". Returns { name, text } or null. Without this, every caller would have
// to know which structural generation it is holding.
function pickSection(map, name) {
  if (!map || !name) return null;
  const want = String(name).trim();
  if (Object.prototype.hasOwnProperty.call(map, want)) return { name: want, text: map[want] };
  const keys = Object.keys(map);
  const lower = want.toLowerCase();
  const ci = keys.find((k) => k.toLowerCase() === lower);
  if (ci) return { name: ci, text: map[ci] };
  const wantWords = lower.split(/[^a-z0-9]+/).filter(Boolean);
  if (!wantWords.length) return null;
  const loose = keys.find((k) => {
    const kw = k.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    return wantWords.every((w) => kw.includes(w));
  });
  return loose ? { name: loose, text: map[loose] } : null;
}

// ---- Relevance scoring -------------------------------------------------
// Deterministic, synchronous, and pure over the parsed catalog: no model call is
// involved in ranking. The agent gets a shortlist with an explainable score and
// judges for itself. A score the operator cannot explain is not usable at the
// moment it looks wrong, which is why every candidate carries `why`.

// Deliberately short. Words that only look like noise ("set" in "scale set",
// "new" in "new client onboarding", "run", "access") stay in.
const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'can', 'could', 'did', 'do', 'does',
  'for', 'from', 'had', 'has', 'have', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'me', 'my',
  'of', 'on', 'or', 'our', 'please', 'should', 'that', 'the', 'their', 'them', 'then', 'there', 'these',
  'this', 'those', 'to', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'who', 'why', 'will',
  'with', 'would', 'you', 'your',
]);

// Field weights, highest first: an id is the operator naming the thing outright,
// a title is the thing's own name, tags are curated keywords, a summary is prose
// that mentions many things in passing, and a category is only a neighbourhood.
const FIELD_WEIGHTS = [
  ['id', 1],
  ['title', 0.7],
  ['tags', 0.5],
  ['summary', 0.3],
  ['category', 0.15],
];
// Credit for a prefix match ("auth" against "authentication"): enough to break a
// tie, never enough to outrank a real hit in the same field.
const PARTIAL = 0.5;
const MIN_PREFIX = 4;
const DEFAULT_LIMIT = 8;
// A playbook the profile's cloud cannot run stays in the list, ranked below the
// runnable ones and labelled. Hiding it would read as "no such playbook", and
// the operator needs to know gws-to-m365-cutover exists and is commercial-only.
const CLOUD_DEMOTION = 0.4;
const CLOUD_LABELS = { commercial: 'Commercial', gcchigh: 'GCC High' };

// Plurals and the common verb endings, applied to BOTH sides so the pair always
// meets in the middle: "policies"/"policy", "blocked"/"block",
// "offboarding"/"offboard". Crude on purpose - a stemmer that is wrong the same
// way on both sides still matches.
function stem(t) {
  if (t.length > 4 && t.endsWith('ies')) return t.slice(0, -3) + 'y';
  if (t.length > 5 && /(?:ch|sh|s|x|z)es$/.test(t)) return t.slice(0, -2);
  if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) return t.slice(0, -1);
  if (t.length > 5 && t.endsWith('ing')) return t.slice(0, -3);
  if (t.length > 4 && t.endsWith('ed')) return t.slice(0, -2);
  return t;
}

// Every token in a field, plus the de-hyphenated join of each hyphenated run, so
// "break-glass" and "breakglass" index to the same place.
function fieldTokens(text) {
  const s = String(text || '').toLowerCase();
  const out = new Set();
  for (const m of s.match(/[a-z0-9]+(?:[-_/][a-z0-9]+)+/g) || []) out.add(stem(m.replace(/[-_/]/g, '')));
  for (const w of s.split(/[^a-z0-9]+/)) if (w) out.add(stem(w));
  return out;
}

// A query term is a concept, not a word: "break-glass" is ONE term whose forms
// are breakglass / break / glass. Keeping the parts as alternates of one term
// rather than as separate terms means a hyphen cannot inflate the divisor and
// starve the score. The alternates are worth less than the whole concept, or
// "ca-policy-baseline" would score a perfect 1 against every other playbook with
// "policy" in its id.
function queryTerms(query) {
  const s = String(query || '').toLowerCase();
  const terms = [];
  const seen = new Set();
  for (const raw of s.match(/[a-z0-9]+(?:[-_/][a-z0-9]+)*/g) || []) {
    const words = raw.split(/[-_/]/).filter(Boolean);
    const forms = [];
    const parts = [];
    const push = (f, w) => {
      const st = stem(f);
      if (!st || st.length < 2 || forms.some((x) => x.t === st)) return null;
      forms.push({ t: st, w });
      return st;
    };
    if (words.length > 1) push(words.join(''), 1);
    for (const p of words) {
      if (STOPWORDS.has(p)) continue;
      const st = push(p, words.length > 1 ? PARTIAL : 1);
      if (st) parts.push(st);
    }
    if (!forms.length) continue;
    const key = forms.map((f) => f.t).join('|');
    if (seen.has(key)) continue; // a word repeated in the query must not count twice
    seen.add(key);
    terms.push({ forms, parts, label: raw });
  }
  return terms;
}

function matchTerm(term, tokens) {
  let best = 0;
  for (const f of term.forms) if (tokens.has(f.t) && f.w > best) best = f.w;
  if (best === 1) return 1;
  // The components all present separately IS the whole concept: a query for
  // "break-glass" against a field that says "break glass" is a full match.
  if (term.parts.length > 1 && term.parts.every((p) => tokens.has(p))) return 1;
  if (best) return best;
  for (const f of term.forms) {
    if (f.t.length < MIN_PREFIX) continue;
    for (const t of tokens) {
      if (t.length < MIN_PREFIX) continue;
      if ((t.startsWith(f.t) || f.t.startsWith(t)) && f.w * PARTIAL > best) best = f.w * PARTIAL;
    }
  }
  return best;
}

function squash(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

// Score one playbook against pre-parsed query terms. Returns null when nothing
// matched, so the caller never has to filter zeroes. Normalising by the number
// of query terms is what stops a long question inflating a weak match: matching
// one word out of six is one sixth of a match, not a whole one.
function itemFields(item) {
  return {
    id: fieldTokens(item.id),
    title: fieldTokens(item.title),
    tags: fieldTokens(item.tags),
    summary: fieldTokens(item.summary),
    category: fieldTokens(item.category),
  };
}

// How rare each query term is across the catalog, 0..1. Without this, a common
// word carries the same weight as a precise one, and a strong field match on the
// common word wins: "quarantine policy" ranked azure-policy-cmmc-il5 first,
// because "policy" hit its ID at full weight while "quarantine" only reached
// email-security-baseline's tags. "policy", "access" and "management" appear all
// over a Microsoft admin catalog and carry almost no signal; "quarantine" and
// "dkim" carry nearly all of it.
function termIdf(items, terms) {
  const n = items.length || 1;
  const fieldsFor = items.map((m) => itemFields(m));
  return terms.map((term) => {
    let df = 0;
    for (const f of fieldsFor) {
      if (matchTerm(term, f.id) || matchTerm(term, f.title) || matchTerm(term, f.tags) || matchTerm(term, f.summary) || matchTerm(term, f.category)) df++;
    }
    // Normalised so a term in every playbook approaches 0 and a term in one
    // approaches 1. Never exactly 0: a common word still breaks ties.
    return Math.max(0.05, Math.log((n + 1) / (df + 1)) / Math.log(n + 1));
  });
}

function scoreItem(item, terms, exactId, idf) {
  if (exactId && squash(item.id) === exactId) return { score: 1, why: 'exact id match' };
  const fields = itemFields(item);
  let total = 0;
  let possible = 0;
  const hits = new Map(); // field -> matched query words, for `why`
  for (let i = 0; i < terms.length; i++) {
    const term = terms[i];
    const weight = idf ? idf[i] : 1;
    possible += weight;
    let best = 0;
    let bestField = null;
    for (const [name, fw] of FIELD_WEIGHTS) {
      const m = matchTerm(term, fields[name]);
      if (!m) continue;
      const w = fw * m;
      if (w > best) {
        best = w;
        bestField = name;
      }
    }
    if (!bestField) continue;
    total += best * weight;
    if (!hits.has(bestField)) hits.set(bestField, []);
    hits.get(bestField).push(term.label);
  }
  if (!hits.size) return null;
  // Normalise by the ACHIEVABLE total, not the term count: a query carrying one
  // rare word and three filler words should score on the rare word.
  return {
    score: Math.min(1, total / (possible || terms.length)),
    why: [...hits.entries()].map(([f, ts]) => `${f}: ${ts.join(', ')}`).join('; '),
  };
}

class Playbooks {
  constructor({ repoDir, builtinDir, version = '0', stateDir }) {
    this.repoDir = repoDir;
    this.builtinDir = builtinDir;
    this.version = String(version); // names the backup a first-run update leaves behind
    // Base snapshots for merging. Kept out of the repo by default in the app
    // (userData), because the repo is the author agent's workspace and a
    // mirror of every playbook there would double what it greps.
    this.stateDir = stateDir || path.join(repoDir, '.shipped');
    this._builtinVer = null; // Map(id -> version) from the immutable builtin tree
    this._builtinColVer = null; // same, for the shipped suites
    this._repoCache = null; // { sig, list } memoized repo scan
    this._colCache = null; // { sig, list } memoized collections scan
    this._doctrineText = null; // doctrine markdown, read once
    this._changes = null; // shipped CHANGES.json files map, read once
  }

  repoPath() { return this.repoDir; }

  // Bring the repo up to the shipped tree. Files the operator edited are kept
  // and reported in the return value as skipped, so heldBack() can tell them
  // which fixes did not reach them; authored playbooks are never looked at.
  // DOCTRINE.md is the one exception: it is app-owned and always overwritten.
  seed() {
    try {
      fs.mkdirSync(this.repoDir, { recursive: true });
      const doctrineDest = path.join(this.repoDir, 'DOCTRINE.md');
      const doctrineSrc = path.join(this.builtinDir, 'DOCTRINE.md');
      // The doctrine is app-owned (the ALZ/WAF contract every agent follows), so
      // it ALWAYS tracks the shipped copy - unlike playbooks, which are add-if-
      // absent so user edits survive. Do not hand-edit the repo copy.
      if (fs.existsSync(doctrineSrc)) fs.copyFileSync(doctrineSrc, doctrineDest);
      // Builtin playbooks and suites track the shipped copy, exactly like the
      // doctrine above. They used to be add-if-absent, which meant a fix could
      // never reach anyone who had already run the app once: the agent kept
      // executing whatever shipped on the day of install. syncShipped updates
      // what the operator has not edited and leaves what they have.
      const manifestPath = path.join(this.repoDir, SHIPPED_MANIFEST);
      const manifest = this._readManifest();
      const report = { added: [], updated: [], skipped: [], backedUp: [], modified: [], merged: [] };
      const ctx = {
        stateDir: this.stateDir,
        version: this.version,
        ack: this._readAck(),
        merged: this._readMerged(),
        reasons: {},   // rel -> why a pending update was not applied
        conflicts: {}, // rel -> conflicting hunks, when that is the reason
      };

      for (const cat of fs.readdirSync(this.builtinDir, { withFileTypes: true })) {
        if (!cat.isDirectory() || RESERVED.has(cat.name)) continue;
        const srcCat = path.join(this.builtinDir, cat.name);
        for (const pb of fs.readdirSync(srcCat, { withFileTypes: true })) {
          if (!pb.isDirectory()) continue;
          syncShipped(path.join(srcCat, pb.name), path.join(this.repoDir, cat.name, pb.name),
            manifest, report, cat.name + '/' + pb.name, ctx);
        }
      }
      // Suites too. These were worse than the playbooks: the whole folder was
      // copied only when absent, so a suite never gained even a NEW file.
      // The Intune policy exports. RESERVED keeps them out of the CATEGORY scan
      // above - they are not playbooks - but that same check made the seeder skip
      // them entirely, so they shipped inside the installer and never reached the
      // operator folder the agent actually works in. Copied here explicitly, whole
      // tree including MANIFEST.json, and tracked by the manifest like everything
      // else so an edited export is reported rather than silently overwritten.
      const srcExports = path.join(this.builtinDir, EXPORTS_DIR);
      if (fs.existsSync(srcExports)) {
        syncShipped(srcExports, path.join(this.repoDir, EXPORTS_DIR), manifest, report, EXPORTS_DIR, ctx);
      }

      const srcCol = path.join(this.builtinDir, 'collections');
      if (fs.existsSync(srcCol)) {
        for (const col of fs.readdirSync(srcCol, { withFileTypes: true })) {
          if (!col.isDirectory()) continue;
          syncShipped(path.join(srcCol, col.name), path.join(this.repoDir, 'collections', col.name),
            manifest, report, 'collections/' + col.name, ctx);
        }
      }

      // Atomic, because a manifest truncated by a kill part way through would
      // make every file look unknown on the next run and back them all up.
      // A failed write is logged rather than thrown: the files themselves are
      // already in place, and the next seed rebuilds the entries it missed.
      try { writeFileAtomicSync(manifestPath, JSON.stringify(manifest, null, 2)); } catch (err) {
        diag('playbooks manifest write failed:', err.message);
      }
      if (report.merged.length) this._writeMerged(ctx.merged);
      report.reasons = ctx.reasons;
      report.conflicts = ctx.conflicts;
      this.lastSeed = report;
      if (report.updated.length || report.skipped.length || report.merged.length) {
        diag('playbooks seeded: ' + report.added.length + ' added, ' + report.updated.length
          + ' updated, ' + report.merged.length + ' merged, ' + report.skipped.length + ' held back, '
          + report.modified.length + ' edited locally with nothing pending, '
          + report.backedUp.length + ' backed up');
      }
      return report;
    } catch (err) {
      diag('playbooks seed failed:', err.message);
      return null;
    } finally {
      // These have to run on BOTH paths, and used to run on neither that
      // mattered: they sat after the catch block, unreachable whenever seed
      // succeeded and returned. It went unnoticed because seed runs once at
      // boot with the caches still empty. takeShipped re-seeds mid-session,
      // where a stale scan would leave the operator reading the old file.
      this._repoCache = null; // seeding may have added folders
      this._colCache = null;
      this._doctrineText = null; // the doctrine may have been refreshed from the builtin
    }
  }

  // ---------------------------------------------------------------- held back
  //
  // A playbook the operator edited is never overwritten by an update, which is
  // right, but silence about it is not: the fix we shipped does not reach them
  // and nothing says so. The quiet case that matters is a customized CA
  // playbook missing the self-exclusion fix that stops a mid-rollout lockout.
  //
  // The seed report is the accurate signal. The existing updateAvailable flag
  // is not: it compares frontmatter version numbers, and a content fix does not
  // always bump one, so it reads false on exactly the files that changed most.

  _ackPath() { return path.join(this.repoDir, ACK_FILE); }

  _readAck() {
    try { return JSON.parse(fs.readFileSync(this._ackPath(), 'utf8')) || {}; } catch { return {}; }
  }

  _writeAck(ack) {
    try { writeFileAtomicSync(this._ackPath(), JSON.stringify(ack, null, 2)); return true; } catch (err) {
      diag('playbooks ack write failed:', err.message);
      return false;
    }
  }

  // rel comes from the renderer, so it is checked rather than trusted: it must
  // stay inside both trees and name a file we actually ship.
  _resolveRel(rel) {
    const clean = String(rel || '').split(path.sep).join('/');
    if (!clean || clean.includes('..') || clean.startsWith('/') || /^[a-zA-Z]:/.test(clean)) return null;
    const mine = path.join(this.repoDir, clean);
    const shipped = path.join(this.builtinDir, clean);
    if (!fs.existsSync(shipped)) return null;
    return { rel: clean, mine, shipped };
  }

  _readManifest() {
    try { return JSON.parse(fs.readFileSync(path.join(this.repoDir, SHIPPED_MANIFEST), 'utf8')) || {}; } catch { return {}; }
  }

  _readMerged() {
    try { return JSON.parse(fs.readFileSync(path.join(this.repoDir, MERGED_FILE), 'utf8')) || {}; } catch { return {}; }
  }

  _writeMerged(recs) {
    try { writeFileAtomicSync(path.join(this.repoDir, MERGED_FILE), JSON.stringify(recs, null, 2)); return true; } catch (err) {
      diag('playbooks merge record write failed:', err.message);
      return false;
    }
  }

  // The ledger is shipped content in the immutable builtin tree, several hundred
  // KB, and the held-back card asks for it on every state push while the Center
  // is open. Read and parsed once; a failed read is not remembered, so it is
  // tried again next time.
  _readChanges() {
    if (this._changes) return this._changes;
    try {
      this._changes = JSON.parse(fs.readFileSync(path.join(this.builtinDir, CHANGES_FILE), 'utf8')).files || {};
      return this._changes;
    } catch { return {}; }
  }

  _describe(r) {
    const meta = readMeta(path.dirname(r.mine)) || {};
    let updated = '';
    try { updated = localDate(fs.statSync(r.mine).mtime); } catch {}
    return {
      rel: r.rel,
      id: meta.id || path.basename(path.dirname(r.rel)),
      title: meta.title || path.basename(path.dirname(r.rel)),
      category: r.rel.split('/')[0],
      editedOn: updated,
    };
  }

  // Two lists for the card. held: a newer shipped copy exists and could not be
  // applied (a conflict, or no base to merge from), minus anything already
  // decided about - an acknowledgement is stored against the shipped hash it
  // was about, so a LATER shipped change re-raises the notice instead of being
  // swallowed by a decision made about different content. merged: applied
  // automatically and not yet reviewed. Both carry the change ledger entries
  // newer than the copy the operator edited, so the card can say why.
  heldBack() {
    const last = this.lastSeed || {};
    const reasons = last.reasons || {};
    const conflicts = last.conflicts || {};
    const ack = this._readAck();
    const manifest = this._readManifest();
    const changes = this._readChanges();

    const held = [];
    for (const rel of last.skipped || []) {
      const r = this._resolveRel(rel);
      if (!r) continue;
      const shippedHash = sha(r.shipped);
      if (ack[r.rel] && ack[r.rel] === shippedHash) continue;
      const known = manifestEntry(manifest, r.rel);
      held.push({
        ...this._describe(r),
        reason: reasons[rel] || 'conflict',
        conflicts: conflicts[rel] || 0,
        // The version their copy came from, so the agent can say how far
        // behind it is rather than guess from the size of the diff.
        from: (known && known.version) || null,
        changes: newerThan(changes[r.rel], known && known.version),
      });
    }

    const merged = [];
    const recs = this._readMerged();
    for (const rel of Object.keys(recs)) {
      const r = this._resolveRel(rel);
      if (!r || !fs.existsSync(r.mine)) continue;
      const m = recs[rel] || {};
      merged.push({
        ...this._describe(r),
        version: m.version || '',
        backup: m.backup || '',
        changes: newerThan(changes[r.rel], m.from),
      });
    }
    return { held, merged };
  }

  // WHICH STATE A FILE IS ACTUALLY IN, from the app's own lists.
  //
  // _resolveRel checks a path: inside the tree, and something we ship. That is
  // not the same question as "is anybody waiting on a decision about this
  // file", and everything downstream used to conflate the two. So use_shipped
  // would replace a playbook that had no pending update at all - months of
  // local tuning reverted from one mistyped path in a batch of otherwise
  // genuine recommendations - and a merged file was diffed and described as
  // though it were held back. Every reader and every action now keys off this.
  //
  // 'held'   a newer shipped copy exists and could not be applied
  // 'merged' a shipped fix was merged in automatically, not yet reviewed
  // 'none'   a real playbook, but nothing is waiting on it
  // 'unknown' not a playbook path we ship
  updateState(rel) {
    const r = this._resolveRel(rel);
    if (!r) return { state: 'unknown', rel: String(rel || '') };
    const { held, merged } = this.heldBack();
    const h = held.find((x) => x.rel === r.rel);
    if (h) return { state: 'held', rel: r.rel, entry: h };
    const m = merged.find((x) => x.rel === r.rel);
    if (m) return { state: 'merged', rel: r.rel, entry: m };
    return { state: 'none', rel: r.rel };
  }

  // Why a file could not be merged, in words. The bare token reached the agent
  // as "reason no-base", which says nothing about what it means or what it
  // implies for the diff that follows.
  static reasonText(reason) {
    return {
      conflict: 'your edit and the shipped change touch the same lines, so no merge could keep both without guessing',
      'no-base': 'there is no record of which shipped version your copy started from, so no three-way merge was possible - the diff below may show ordinary shipped drift as well as your edit',
      'backup-failed': 'a backup of your copy could not be written, and your file is never replaced or merged without one',
      kept: 'you already chose to keep your version of this file',
    }[reason] || String(reason || 'unknown');
  }

  // What is waiting on a decision, written for the author agent rather than
  // for the card: the file, why it could not be applied, what the shipped
  // change was FOR (from the generated change ledger), and how big it is.
  // Without the ledger the agent is judging a diff with no idea what problem
  // the shipped edit was solving.
  updateSummary() {
    const { held, merged } = this.heldBack();
    const line = (h, kind) => {
      const why = (h.changes || []).map((c) => '      ' + (c.version ? c.version + ' ' : '') + c.subject + (c.body ? ' - ' + c.body : '')).join('\n');
      const d = this.changeDiff(h.rel);
      const state = kind === 'held'
        ? 'HELD BACK - ' + Playbooks.reasonText(h.reason)
          + (h.conflicts ? ` (${h.conflicts} colliding passage${h.conflicts > 1 ? 's' : ''})` : '')
          + (h.from ? `\n    your copy came from ${h.from}; this app is ${this.version}` : '')
        : `MERGED in ${h.version}, awaiting review`;
      return `  ${h.rel}\n    ${h.title} (${h.id})\n    state: ${state}`
        + (d ? `\n    ${d.changed} changed lines` : '')
        + (why ? `\n    what the shipped change was for:\n${why}` : '\n    (no change history recorded for this file)');
    };
    return {
      held: held.map((h) => line(h, 'held')),
      merged: merged.map((m) => line(m, 'merged')),
      counts: { held: held.length, merged: merged.length },
    };
  }

  // THE diff for a file, whichever kind it is, resolved from its state rather
  // than from which call happened to return something truthy.
  //
  // Both call sites used to be written `updateDiff(rel) || mergedDiffText(rel)`,
  // and updateDiff was never null for a real path, so mergedDiffText was dead
  // code. A merged file was therefore shown mine-vs-shipped under the held-back
  // legend, which renders the customisation the merge deliberately KEPT as a
  // line the update wants to delete - the exact inverse of what happened, and
  // an argument for reverting a merge that had already preserved both sides.
  changeDiff(rel) {
    const st = this.updateState(rel);
    if (st.state === 'held') {
      const d = this.heldBackDiff(st.rel);
      if (!d) return null;
      return { kind: 'held', ...unifiedDiff(d.mine, d.shipped) };
    }
    if (st.state === 'merged') {
      const d = this.mergedDiff(st.rel);
      if (!d) return null;
      return { kind: 'merged', ...unifiedDiff(d.before, d.after) };
    }
    return null;
  }

  // The proposed change for a HELD BACK file: their copy against the shipped
  // copy. Null for anything else, so a file nobody is waiting on cannot be
  // rendered as a pending update.
  updateDiff(rel) {
    const d = this.changeDiff(rel);
    return d && d.kind === 'held' ? d : null;
  }

  // The same, for a file that was merged automatically: what the merge did.
  mergedDiffText(rel) {
    const d = this.changeDiff(rel);
    return d && d.kind === 'merged' ? d : null;
  }

  // THE LOCAL EDIT AND THE SHIPPED CHANGE, SEPARATELY.
  //
  // A held-back mine-vs-shipped diff mixes two independent things - what the
  // operator changed, and every shipped change since the version their copy
  // came from - and marks neither. On a playbook a few releases behind that is
  // two lines of theirs inside two hundred lines of ordinary drift, and the
  // agent is being asked to say what the local edit was for. The base snapshot
  // that merge3 already used to decide this file conflicts answers both halves
  // exactly, so it is no longer withheld.
  updateParts(rel) {
    const st = this.updateState(rel);
    if (st.state !== 'held') return null;
    const r = this._resolveRel(st.rel);
    const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
    const base = read(path.join(this.stateDir, st.rel));
    if (base === null) return null; // the 'no-base' case: there is nothing to split against
    return {
      yours: unifiedDiff(base, read(r.mine) || ''),
      ours: unifiedDiff(base, read(r.shipped) || ''),
    };
  }

  mergedDiff(rel) {
    const r = this._resolveRel(rel);
    if (!r) return null;
    const rec = this._readMerged()[r.rel];
    if (!rec || !rec.backup) return null;
    const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
    return { rel: r.rel, before: read(path.join(path.dirname(r.mine), rec.backup)), after: read(r.mine) };
  }

  // Refuse an action the file's state does not support, rather than reporting
  // success for something that did nothing. keep_mine on a merged file used to
  // return ok while leaving our change in their file and the notice up, and
  // accept_merge on a held-back file used to return ok while the withheld fix
  // stayed withheld - both told the operator the matter was settled.
  _requireState(rel, allowed, hint) {
    const st = this.updateState(rel);
    if (allowed.includes(st.state)) return st;
    const why = {
      unknown: 'that is not a playbook file this app ships.',
      none: 'nothing is waiting on that playbook: no update was held back and no merge needs review. Call playbook_updates for the files that are actually pending.',
      held: 'that playbook has a HELD BACK update, not a merge awaiting review.',
      merged: 'that playbook was MERGED automatically; it is not held back.',
    }[st.state];
    return { error: 'Not applicable - ' + why + (hint ? ' ' + hint : '') };
  }

  // Reviewed and accepted: the merge stands, the notice goes.
  dismissMerge(rel) {
    const st = this._requireState(rel, ['merged'], 'Use keep_mine or use_shipped for a held-back file.');
    if (st.error) return { ok: false, error: st.error };
    const r = this._resolveRel(st.rel);
    const recs = this._readMerged();
    if (recs[r.rel]) { delete recs[r.rel]; this._writeMerged(recs); }
    return { ok: true };
  }

  // Put their pre-merge copy back. This is "keep mine" by another route, so it
  // is acknowledged the same way - otherwise the next launch would merge it
  // again and undo what they just did.
  revertMerge(rel) {
    const st = this._requireState(rel, ['merged'], 'Use keep_mine or use_shipped for a held-back file.');
    if (st.error) return { ok: false, error: st.error };
    const r = this._resolveRel(st.rel);
    const recs = this._readMerged();
    const rec = recs[r.rel];
    if (!rec || !rec.backup) return { ok: false, error: 'No merge to revert for that file.' };
    const backup = path.join(path.dirname(r.mine), rec.backup);
    if (!fs.existsSync(backup)) return { ok: false, error: 'The pre-merge copy ' + rec.backup + ' is no longer there.' };
    try {
      // The merge landed at launch; the agent's whole job is editing these
      // same files, so the window between the merge and this decision is a
      // working session. Restoring the pre-merge copy over the top used to
      // throw away everything written since, with no copy kept anywhere -
      // the one destructive action here that made no backup at all.
      let kept = '';
      const name = freeBackup(r.mine, 'revert-' + this.version);
      // A missing file has nothing to keep. Any other failure stops the
      // revert: going on would overwrite the session's edits with no copy,
      // the exact loss this step was added to prevent.
      try { fs.copyFileSync(r.mine, name); kept = path.basename(name); } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          diag('playbook revert: current copy could not be kept:', err && (err.code || err.message));
          return { ok: false, error: 'The current copy of ' + r.rel + ' could not be kept first, so nothing was reverted.' };
        }
      }
      fs.copyFileSync(backup, r.mine);
      const ack = this._readAck();
      ack[r.rel] = sha(r.shipped);
      this._writeAck(ack);
      delete recs[r.rel];
      this._writeMerged(recs);
      this.seed();
      return { ok: true, backup: kept };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  }

  heldBackDiff(rel) {
    const r = this._resolveRel(rel);
    if (!r) return null;
    const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
    return { rel: r.rel, mine: read(r.mine), shipped: read(r.shipped) };
  }

  // Take the shipped copy, keeping theirs beside it. Never a silent overwrite:
  // the operator asked for this one, and the backup is what makes saying yes
  // safe. Re-seeding afterwards is what re-records the manifest hash, so the
  // file stops being reported as held back.
  takeShipped(rel) {
    const st = this._requireState(rel, ['held', 'merged']);
    if (st.error) return { ok: false, error: st.error };
    const r = this._resolveRel(st.rel);
    try {
      let backup = '';
      if (fs.existsSync(r.mine)) {
        backup = freeBackup(r.mine, this.version);
        fs.copyFileSync(r.mine, backup);
      }
      fs.mkdirSync(path.dirname(r.mine), { recursive: true });
      fs.copyFileSync(r.shipped, r.mine);
      const ack = this._readAck();
      if (ack[r.rel]) { delete ack[r.rel]; this._writeAck(ack); }
      const recs = this._readMerged();
      if (recs[r.rel]) { delete recs[r.rel]; this._writeMerged(recs); }
      this.seed(); // re-records the manifest hash and clears the memoized scans
      return { ok: true, backup: backup ? path.basename(backup) : '' };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  }

  keepMine(rel) {
    // Held back only. On a merged file this writes an ack nothing reads, while
    // our change stays in their file and the notice stays up - three false
    // claims on one card. revert_merge is the action that state supports.
    const st = this._requireState(rel, ['held'], 'To undo an automatic merge and keep your version, use revert_merge.');
    if (st.error) return { ok: false, error: st.error };
    const r = this._resolveRel(st.rel);
    const ack = this._readAck();
    ack[r.rel] = sha(r.shipped);
    return this._writeAck(ack)
      ? { ok: true }
      : { ok: false, error: 'Could not record that decision.' };
  }

  _scan(rootDir) {
    const out = [];
    let cats;
    try { cats = fs.readdirSync(rootDir, { withFileTypes: true }); } catch { return out; }
    for (const cat of cats) {
      if (!cat.isDirectory() || RESERVED.has(cat.name)) continue;
      const catDir = path.join(rootDir, cat.name);
      let items;
      try { items = fs.readdirSync(catDir, { withFileTypes: true }); } catch { continue; }
      for (const it of items) {
        if (!it.isDirectory()) continue;
        const meta = readMeta(path.join(catDir, it.name));
        if (meta) out.push(meta);
      }
    }
    return out;
  }

  // A cheap stand-in for the repo's contents: the folder names plus, per playbook,
  // the folder mtime (catches added/removed files, which drive hasIac) and the
  // playbook.md mtime and size (catches edits). Stats only, no file reads.
  // Returns { sig, newest } or null when the repo is unreadable.
  _repoSignature() {
    let cats;
    try { cats = fs.readdirSync(this.repoDir, { withFileTypes: true }); } catch { return null; }
    const parts = [];
    let newest = 0;
    for (const cat of cats) {
      if (!cat.isDirectory() || RESERVED.has(cat.name)) continue;
      const catDir = path.join(this.repoDir, cat.name);
      let items;
      try { items = fs.readdirSync(catDir, { withFileTypes: true }); } catch { continue; }
      for (const it of items) {
        if (!it.isDirectory()) continue;
        const dir = path.join(catDir, it.name);
        let d, f;
        try {
          d = fs.statSync(dir);
          f = fs.statSync(path.join(dir, 'playbook.md'));
        } catch { continue; }
        newest = Math.max(newest, d.mtimeMs, f.mtimeMs);
        parts.push(`${cat.name}/${it.name}:${d.mtimeMs}:${f.mtimeMs}:${f.size}`);
      }
    }
    return { sig: parts.join('|'), newest };
  }

  // Parsed repo playbooks, memoized behind the signature. A full scan reads and
  // parses every playbook.md and catalog() runs on every state push, so without
  // this the Library re-read the whole repo on each UI update.
  // The cache is only kept once every file has been quiet for SETTLE_MS: Windows
  // reports the same mtimeMs for back-to-back writes, so a signature taken right
  // after a write (the author agent's, or the user's in an editor) cannot be
  // trusted to change on the next one. Waiting for the files to settle means a
  // cached signature is always older than any later write.
  _repoScan() {
    const s = this._repoSignature();
    if (s && this._repoCache && this._repoCache.sig === s.sig) return this._repoCache.list;
    const list = this._scan(this.repoDir);
    this._repoCache = s && Date.now() - s.newest > SETTLE_MS ? { sig: s.sig, list } : null;
    return list;
  }

  catalog() {
    const all = this._repoScan();
    const byCat = new Map();
    for (const m of all) {
      if (!byCat.has(m.category)) byCat.set(m.category, []);
      // strip body from the list payload; the picker/Library only need meta
      const { body, ...rest } = m;
      byCat.get(m.category).push(rest);
    }
    const order = (c) => {
      const i = CATEGORY_ORDER.indexOf(c);
      return i < 0 ? CATEGORY_ORDER.length : i;
    };
    return [...byCat.entries()]
      .sort((a, b) => order(a[0]) - order(b[0]) || a[0].localeCompare(b[0]))
      .map(([category, items]) => ({
        category,
        items: items
          .map((it) => ({ ...it, updateAvailable: this.builtinVersion(it.id) > it.version }))
          .sort((a, b) => a.title.localeCompare(b.title)),
      }));
  }

  // Ranked shortlist for a natural-language query. Same scan catalog() uses, so
  // this costs nothing extra on a warm cache and stays testable: no filesystem
  // reads of its own, no model call, same answer every time for the same query.
  // Returns [{ id, title, kind, category, clouds, summary, score, why }].
  find(query, opts = {}) {
    const terms = queryTerms(query);
    if (!terms.length) return [];
    const cloud = opts.cloud || null;
    const cloudLabel = cloud ? CLOUD_LABELS[cloud] || cloud : '';
    const limit = Number.isFinite(opts.limit) && opts.limit > 0 ? Math.floor(opts.limit) : DEFAULT_LIMIT;
    const exactId = squash(query);
    const items = this._repoScan();
    // Computed once per query over the whole catalog, so rarity is measured
    // against what actually exists rather than guessed at.
    const idf = termIdf(items, terms);
    const out = [];
    for (const m of items) {
      const hit = scoreItem(m, terms, exactId, idf);
      if (!hit) continue;
      let { score, why } = hit;
      // Demoted and labelled, never dropped.
      if (cloud && Array.isArray(m.clouds) && m.clouds.length && !m.clouds.includes(cloud)) {
        score *= CLOUD_DEMOTION;
        why += ` (NOT available in ${cloudLabel}; runs in ${m.clouds.map((c) => CLOUD_LABELS[c] || c).join(', ')})`;
      }
      out.push({
        id: m.id,
        title: m.title,
        kind: m.kind,
        category: m.category,
        clouds: m.clouds.slice(),
        summary: m.summary,
        score: Math.round(score * 1000) / 1000,
        why,
      });
    }
    return out.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit);
  }

  // The section map of one playbook's guide, or null when the id is unknown.
  sections(id) {
    const m = this._repoScan().find((x) => x.id === id);
    return m ? sections(m.body) : null;
  }

  read(id) {
    const m = this._repoScan().find((x) => x.id === id);
    if (!m) return null;
    let files = [];
    try {
      files = fs.readdirSync(m.dir, { withFileTypes: true }).filter((f) => f.isFile()).map((f) => f.name);
    } catch {}
    return { meta: { ...m, body: undefined }, body: m.body, dir: m.dir, files };
  }

  // The builtin tree ships inside the app and never changes at runtime, so its
  // id -> version map is built from a single scan. catalog() asks for a builtin
  // version per item; before this that meant re-scanning the whole builtin tree
  // once per playbook in the list, on every state push.
  _builtinVersions() {
    if (!this._builtinVer) {
      this._builtinVer = new Map(this._scan(this.builtinDir).map((m) => [m.id, m.version]));
    }
    return this._builtinVer;
  }
  builtinVersion(id) { return this._builtinVersions().get(id) || 0; }
  localVersion(id) {
    const m = this._repoScan().find((x) => x.id === id);
    return m ? m.version : 0;
  }

  // Suites live under collections/<id>/collection.md, cached behind the same
  // settle rule as the playbook scan (collections() rides in every state push).
  _collectionsSignature() {
    const root = path.join(this.repoDir, 'collections');
    let dirs;
    try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch { return { sig: '', newest: 0 }; }
    const parts = [];
    let newest = 0;
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      try {
        const f = fs.statSync(path.join(root, d.name, 'collection.md'));
        newest = Math.max(newest, f.mtimeMs);
        parts.push(`${d.name}:${f.mtimeMs}:${f.size}`);
      } catch { continue; }
    }
    return { sig: parts.join('|'), newest };
  }

  _collectionsScan() {
    const s = this._collectionsSignature();
    if (this._colCache && this._colCache.sig === s.sig) return this._colCache.list;
    const root = path.join(this.repoDir, 'collections');
    const list = [];
    let dirs = [];
    try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch {}
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const meta = readCollectionMeta(path.join(root, d.name));
      if (meta) list.push(meta);
    }
    this._colCache = Date.now() - s.newest > SETTLE_MS ? { sig: s.sig, list } : null;
    return list;
  }

  // Builtin suite versions, from the immutable shipped tree (read once).
  _builtinCollectionVersions() {
    if (!this._builtinColVer) {
      this._builtinColVer = new Map();
      const root = path.join(this.builtinDir, 'collections');
      let dirs = [];
      try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch {}
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
        const m = readCollectionMeta(path.join(root, d.name));
        if (m) this._builtinColVer.set(m.id, m.version);
      }
    }
    return this._builtinColVer;
  }

  // Suite list for the Library and picker. `missing` flags member ids that do
  // not resolve to a playbook in the catalog, so a broken suite is visible.
  // Pass `knownIds` when the caller already has the catalog (serializeState
  // does), so this never repeats the repo signature walk in the same push.
  collections(knownIds) {
    const known = knownIds || new Set(this._repoScan().map((m) => m.id));
    return this._collectionsScan()
      .map((c) => {
        const { body, ...rest } = c;
        return {
          ...rest,
          missing: c.members.filter((id) => !known.has(id)),
          updateAvailable: (this._builtinCollectionVersions().get(c.id) || 0) > c.version,
        };
      })
      .sort((a, b) => a.title.localeCompare(b.title));
  }

  readCollection(id) {
    const c = this._collectionsScan().find((x) => x.id === id);
    if (!c) return null;
    return { meta: { ...c, body: undefined }, body: c.body, dir: c.dir };
  }

  // Read once: the doctrine is prepended to every assistant system prompt.
  doctrine() {
    if (this._doctrineText === null) {
      this._doctrineText = DOCTRINE_FALLBACK;
      for (const p of [path.join(this.repoDir, 'DOCTRINE.md'), path.join(this.builtinDir, 'DOCTRINE.md')]) {
        try {
          this._doctrineText = fs.readFileSync(p, 'utf8');
          break;
        } catch {}
      }
    }
    return this._doctrineText;
  }
}

module.exports = { parseFrontmatter, sections, pickSection, newerThan, suiteSteps, Playbooks };
