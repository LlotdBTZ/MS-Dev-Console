// Patch notes: what changed in each build, in the operator's words.
//
// CHANGELOG.md at the repo root is the ONE source of truth. It ships inside the
// installer, which is the whole point: Flightdeck runs in GCC High and other
// restricted networks where a call to github.com is the exception, not the
// rule. So What's new and Patch history are answered entirely from the bundled
// file, with no network, and the releases feed is an optional top-up that is
// allowed to fail silently.
//
// Nothing here imports Electron, so all of it is testable without a packaged
// build - the same reason src/updates.js is a separate module.
'use strict';

const { isNewer } = require('./updates');

// A section heading: "## 2.45.14  (2026-09-21)". The date is optional so a
// hand-written section is still read, but the version must lead, which is what
// keeps a "## Flightdeck 2.45.6" line INSIDE a body from being mistaken for a
// new section. Several of the backfilled bodies contain exactly that.
const HEADING = /^##[ \t]+(\d+(?:\.\d+)*(?:[-+][0-9A-Za-z][0-9A-Za-z.-]*)?)[ \t]*(?:\((\d{4}-\d{2}-\d{2})\))?[ \t]*$/;

// What the operator is shown, capped. These are display limits, not storage
// limits: the bundled file is ours and is not a threat, but the releases feed
// is text off the internet and a single release body can be any size at all.
const BODY_CAP = 4000;      // characters of one entry's body
const LIST_CAP = 200;       // entries in any merged list
const CARD_CAP = 12;        // versions shown on the first-open card

// Said instead of showing nothing at all. Eight of the existing 64 releases
// were published with no notes; their version and date are still history, so
// the section is kept and this stands in for the body.
const NO_NOTES = 'No notes were published for this build.';

// Plain ASCII, no control characters, capped. Everything that reaches the
// screen goes through this, including the bundled file: a rule that only
// applies to remote text is one refactor away from not applying at all.
//
// Newlines and tabs survive because the body is paragraphs and bullet lists.
// Nothing here makes text safe to inject as markup - the renderer sets
// textContent, never innerHTML - this only stops control characters,
// smart quotes and unbounded length from reaching a chip or a card.
function clean(value, cap = BODY_CAP) {
  let text = String(value == null ? '' : value);
  text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  text = text.replace(/[^\n\t\x20-\x7e]/g, '');
  // Collapse runs of blank lines so a pasted release body cannot pad the card
  // out of the window with whitespace alone.
  text = text.replace(/\n{3,}/g, '\n\n').trim();
  if (text.length > cap) text = text.slice(0, cap).trimEnd() + '\n[...]';
  return text;
}

// A version string, or null. Used on both the bundled headings and the feed's
// tag names, so "v2.45.14" and "2.45.14" are the same build.
function versionOf(value) {
  const m = String(value == null ? '' : value).trim().match(/^v?(\d+(?:\.\d+)*(?:[-+][0-9A-Za-z][0-9A-Za-z.-]*)?)$/);
  return m ? m[1] : null;
}

// Parse CHANGELOG.md. Order is preserved exactly as written - the file is
// newest first and nothing here re-sorts it, so a hand edit shows up as itself
// rather than being silently rearranged.
//
// A duplicate version is KEPT rather than dropped or merged: two sections for
// one tag is a mistake worth seeing, and dropping one would quietly lose notes.
//
// cap is the display cap and defaults to it. upstream's release-notes script
// (not in this fork) passed Infinity, because the release body is published whole and BODY_CAP only
// limits what the app puts on screen.
function parse(text, { cap = BODY_CAP } = {}) {
  const lines = String(text == null ? '' : text).replace(/\r\n/g, '\n').split('\n');
  const marks = [];
  lines.forEach((line, i) => {
    const m = line.match(HEADING);
    if (m) marks.push({ i, version: m[1], date: m[2] || '' });
  });
  return marks.map((h, k) => {
    const end = k + 1 < marks.length ? marks[k + 1].i : lines.length;
    return {
      version: h.version,
      date: h.date,
      body: clean(lines.slice(h.i + 1, end).join('\n'), cap),
      source: 'bundled',
    };
  });
}

// One version's section, for What's new and for the release-time note.
function sectionFor(entries, version) {
  const want = versionOf(version);
  if (!want) return null;
  return (entries || []).find((e) => e.version === want) || null;
}

// What the operator has not been shown yet, newest first.
//
// The rules, in the order they are checked:
//   - nothing recorded          a fresh install: there is no "before" to show
//   - same version              a restart, not an update
//   - not newer than recorded   a downgrade, or a version neither of us can parse
//   - otherwise                 every section in (lastSeen, current]
//
// Covers EVERY skipped version, not only the newest: an operator who was on
// 2.45.11 when 2.45.14 installed has missed three builds and wants all three.
function unseen({ entries, current, lastSeen, cap = CARD_CAP } = {}) {
  const cur = versionOf(current);
  const seen = versionOf(lastSeen);
  if (!cur) return { show: false, reason: 'no-version', entries: [], more: 0 };
  if (!seen) return { show: false, reason: 'first-run', entries: [], more: 0 };
  if (seen === cur) return { show: false, reason: 'same-version', entries: [], more: 0 };
  if (!isNewer(cur, seen)) return { show: false, reason: 'not-newer', entries: [], more: 0 };

  const owed = (entries || []).filter((e) => isNewer(e.version, seen) && !isNewer(e.version, cur));
  if (!owed.length) return { show: false, reason: 'no-notes', entries: [], more: 0 };
  const shown = owed.slice(0, Math.max(1, cap));
  return {
    show: true,
    reason: 'updated',
    from: seen,
    to: cur,
    entries: shown,
    more: owed.length - shown.length,
  };
}

// The releases feed, turned into entries. The payload is the GitHub releases
// API array; anything that is not a published release of a parseable version is
// dropped rather than guessed at.
//
// Every field is cleaned here, at the boundary, because this is the only text
// in the app that comes from outside the installer.
function fromReleases(payload) {
  const list = Array.isArray(payload) ? payload : [];
  const out = [];
  for (const r of list) {
    if (!r || typeof r !== 'object') continue;
    if (r.draft === true || r.prerelease === true) continue;
    const version = versionOf(r.tag_name) || versionOf(r.name);
    if (!version) continue;
    const date = /^\d{4}-\d{2}-\d{2}/.test(String(r.published_at || '')) ? String(r.published_at).slice(0, 10) : '';
    out.push({ version, date, body: clean(r.body), source: 'releases' });
    if (out.length >= LIST_CAP) break;
  }
  return out;
}

// Entries that have already been through fromReleases once and were then
// written to disk, read back and cleaned AGAIN.
//
// Re-cleaning a cache we wrote ourselves looks redundant and is not: the cache
// is a plain file in the app-data folder, its contents came off the internet,
// and between the write and the read it is only as trustworthy as the disk. The
// cost is a regex over a few kilobytes on one click.
function normalize(list) {
  const out = [];
  for (const e of Array.isArray(list) ? list : []) {
    if (!e || typeof e !== 'object') continue;
    const version = versionOf(e.version);
    if (!version) continue;
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(e.date || '')) ? String(e.date) : '';
    out.push({ version, date, body: clean(e.body), source: 'releases' });
    if (out.length >= LIST_CAP) break;
  }
  return out;
}

// Bundled first, feed second, newest first, one entry per version.
//
// The bundled entry always wins. It shipped inside the installer that is
// running, so it is the one thing here that is known to describe this build,
// and it is not text off the internet.
function merge(bundled, remote, { cap = LIST_CAP } = {}) {
  const byVersion = new Map();
  for (const e of remote || []) if (e && e.version && !byVersion.has(e.version)) byVersion.set(e.version, e);
  for (const e of bundled || []) if (e && e.version) byVersion.set(e.version, e);
  const all = [...byVersion.values()];
  all.sort((a, b) => (isNewer(a.version, b.version) ? -1 : isNewer(b.version, a.version) ? 1 : 0));
  return all.slice(0, cap);
}

// An https GET that resolves to a parsed JSON body, or null. It NEVER rejects
// and it never throws: offline is the normal case here, not an error, and an
// unhandled rejection on this path would be a crash caused by a network the
// operator was never promised.
function httpsJson(url, { timeoutMs = 6000, maxBytes = 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => { if (!done) { done = true; resolve(value); } };
    try {
      const https = require('https');
      const req = https.get(url, {
        headers: {
          // GitHub refuses a request with no user agent.
          'User-Agent': 'Flightdeck',
          Accept: 'application/vnd.github+json',
        },
        timeout: timeoutMs,
      }, (res) => {
        if (res.statusCode !== 200) { res.resume(); return finish(null); }
        let size = 0;
        const chunks = [];
        res.on('data', (c) => {
          size += c.length;
          if (size > maxBytes) { req.destroy(); return finish(null); }
          chunks.push(c);
        });
        res.on('end', () => {
          try { finish(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { finish(null); }
        });
        res.on('error', () => finish(null));
      });
      req.on('timeout', () => { req.destroy(); finish(null); });
      req.on('error', () => finish(null));
    } catch {
      finish(null);
    }
  });
}

// The GitHub releases feed whose notes top up the bundled CHANGELOG.md. This
// fork publishes no releases, and upstream's feed describes upstream's builds,
// not this one, so there is none: What's new shows only the bundled file. Set
// this to a releases API URL (.../releases?per_page=100) if the fork ever
// publishes its own.
const FEED_URL = null;

// The optional top-up. Resolves to an array, empty when there is no network,
// no feed, or nothing usable in it - never to an error, and never to a reason
// the UI has to explain. Offline shows the bundled list and says nothing,
// because on the networks this app lives on, offline is not a fault.
async function fetchReleases({ url = FEED_URL, get = httpsJson, timeoutMs = 6000 } = {}) {
  if (!url) return [];
  try {
    const payload = await get(url, { timeoutMs });
    return fromReleases(payload);
  } catch {
    return [];
  }
}

module.exports = {
  parse,
  clean,
  versionOf,
  sectionFor,
  unseen,
  fromReleases,
  normalize,
  merge,
  fetchReleases,
  httpsJson,
  HEADING,
  BODY_CAP,
  LIST_CAP,
  CARD_CAP,
  NO_NOTES,
  FEED_URL,
};
