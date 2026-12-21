// How the file fence (_touchesTicketRepo in src/assistant.js) reads a path: one
// comparable spelling, which spellings name another computer's share, what a glob
// can reach, and the real location behind links and 8.3 names. A path on another
// machine must be recognised from its text, never by opening it (see remoteUnc).
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

function normPath(s) {
  return String(s || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

// Split a normalised path into comparable segments ("c:", "users", "jaden").
function pathSegments(p) {
  const n = normPath(p);
  return n ? n.split('/') : [];
}

// Hosts that name THIS machine in a UNC path. The loopback range is matched as
// a range rather than just 127.0.0.1, because every address in it resolves to
// the same local shares.
const UNC_LOCAL_HOSTS = (() => {
  const s = new Set(['localhost', '::1', '[::1]', '0:0:0:0:0:0:0:1', '.']);
  try {
    const h = String(os.hostname() || '').toLowerCase();
    if (h) { s.add(h); s.add(h.split('.')[0]); }
  } catch {}
  const cn = String(process.env.COMPUTERNAME || '').toLowerCase();
  if (cn) s.add(cn);
  return (host) => s.has(host) || /^127(\.\d{1,3}){3}$/.test(host);
})();

// Windows names the very same file through the loopback ADMINISTRATIVE share:
// \\localhost\C$\..., \\127.0.0.1\C$\..., \\<this machine>\C$\..., and the
// \\?\UNC\ spelling of each. That share is reachable from a non-elevated
// process, and fs.realpathSync.native canonicalises such a path but KEEPS the
// UNC spelling, so the containment compare was measuring "//localhost/c$/..."
// against "c:/users/..." and missing every time - a complete read and write of
// the repo through one alternate spelling. Map a local administrative share
// back to its drive form before anything else looks at the string. A UNC path
// to another machine is returned untouched rather than mangled; remoteUnc and
// uncAmbiguous below judge it, and the guard refuses it to file tools.
//
// The object manager names the same file too. \\?\GLOBALROOT\??\C:\..., its
// \\.\ twin, GLOBALROOT\GLOBAL??\ and GLOBALROOT\DosDevices\ all open exactly
// what C:\... opens, and so does any nesting of them. Their "??" is a literal,
// but it is also a glob metacharacter, so a pattern spelled this way was
// matched segment by segment against "c:" and never reached the repo. Strip
// the whole chain back to the verbatim prefix it began with, and then the
// verbatim prefix itself off a drive letter: realpath cannot canonicalise a
// bare "\\?\C:\", so a wildcard straight after it hid the drive the same way.
const OBJECT_MANAGER_CHAIN = /^[\\/]{2}[?.][\\/]+(?:globalroot[\\/]+(?:\?\?|global\?\?|dosdevices)[\\/]+)+/i;
// Whatever still goes through GLOBALROOT after that (\Device\HarddiskVolumeN,
// a symbolic link object) names a file by a route this guard cannot map back
// to a drive path. No agent needs one, so it is refused, not guessed at.
const OBJECT_MANAGER_ROOT = /^[\\/]{2}[?.][\\/]+globalroot(?:[\\/]|$)/i;
function mapLocalUnc(input) {
  let raw = String(input == null ? '' : input);
  if (!raw) return '';
  if (OBJECT_MANAGER_CHAIN.test(raw)) raw = '\\\\?\\' + raw.replace(OBJECT_MANAGER_CHAIN, '');
  raw = raw.replace(/^[\\/]{2}[?.][\\/]+(?=[A-Za-z]:)/, '');
  // \\?\UNC\host\share\... and \\.\UNC\host\share\... ARE \\host\share\...
  const devUnc = /^[\\/]{2}[?.][\\/]unc[\\/]/i;
  if (devUnc.test(raw)) raw = '\\\\' + raw.replace(devUnc, '');
  const m = /^[\\/]{2}([^\\/]+)[\\/]([A-Za-z])\$(?:[\\/](.*))?$/.exec(raw);
  if (!m || !UNC_LOCAL_HOSTS(m[1].toLowerCase())) return raw;
  return m[2] + ':\\' + (m[3] || '');
}

// A path on ANOTHER machine's share, normalised as a string, or '' for
// anything else: a drive path, a relative path, a local share (mapLocalUnc and
// UNC_LOCAL_HOSTS), a \\?\ or \\.\ device path, which stays on this machine,
// and a spelling uncAmbiguous rejects, which the caller must refuse on its
// own (so a ".." here never meets normalize). Pure string work, never the file system:
// the point is to judge such a path without touching it. See hits in
// _touchesTicketRepo.
function remoteUnc(input) {
  const raw = mapLocalUnc(input);
  if (uncAmbiguous(input)) return '';
  const m = /^[\\/]{2}([^\\/]+)(?:[\\/]|$)/.exec(raw);
  if (!m) return '';
  const host = m[1].toLowerCase();
  if (host === '?' || host === '.' || UNC_LOCAL_HOSTS(host)) return '';
  try { return path.win32.normalize(raw); } catch { return raw; }
}

// A share or device path whose host cannot be read off its text, so it is
// refused whole rather than guessed at (see hits in _touchesTicketRepo).
// Windows normalises a \\.\ path itself before opening it, and Node's resolve
// does much the same, so "\\.\X\..\UNC\host\share" opens \\host\share although
// its text names the local device namespace, and a third leading separator or
// a ".." after the host moves the host too. Windows also trims a trailing dot
// or space from a segment, so "UNC." and ".. " count as "UNC" and "..".
//
// This FAILS CLOSED rather than listing the spellings that reach a share,
// because that list was wrong twice. mapLocalUnc has already turned every
// ordinary form into a drive path (\\?\C:\..., the local admin shares) or a
// plain \\host\... share (the exact \\?\UNC\ spelling), and no agent needs
// any other. So a path is ambiguous when, as given or as mapped:
//   - it starts with three or more separators;
//   - it is a \\ path with any segment after the host that is only dots and
//     spaces, or that ends in a dot or a space;
//   - as mapped, it STILL starts with \\.\ or \\?\ (a device path of any
//     kind: a pipe, a volume, a device name, or a spelling routed back to UNC).
// Asked of the text as given AND as mapLocalUnc maps it: the tool opens the
// text as given, and mapLocalUnc strips "\\.\" ahead of a drive letter, so
// "\\.\C:\..\UNC\host\share" maps to an innocent-looking C:\UNC\... while
// Windows applies the ".." to the device form and opens \\host\share.
// The GLOBALROOT routes are refused before this is asked (OBJECT_MANAGER_ROOT).
// Pure string work, like remoteUnc.
function uncAmbiguous(input) {
  const raw = String(input == null ? '' : input);
  const mapped = mapLocalUnc(raw);
  if (/^[\\/]{2}[?.](?:[\\/]|$)/.test(mapped)) return true;
  return uncAmbiguousText(raw) || uncAmbiguousText(mapped);
}
// Exactly one named pipe, \\.\pipe\<name> in either separator: one segment
// after "pipe", not starting with a dot, not ending in a dot or a space, so it
// cannot climb or be trimmed into anything else. The one device path a shell
// command has an ordinary use for (see hits in _touchesTicketRepo).
const NAMED_PIPE = /^[\\/]{2}\.[\\/]pipe[\\/][^\\/.\s](?:[^\\/]*[^\\/.\s])?$/i;
function uncAmbiguousText(raw) {
  if (/^[\\/]{3,}/.test(raw)) return true;
  if (!/^[\\/]{2}/.test(raw)) return false;
  return raw.split(/[\\/]+/).slice(2).some((s) => /^[.\s]+$/.test(s) || /[.\s]$/.test(s));
}

// Glob metacharacters. A pattern is not a path: realpath cannot canonicalise a
// literal "T*ckets", so the walk-up below re-attaches the wildcard tail and a
// plain segment compare misses the repo entirely.
const GLOB_META = /[*?[\]{}]/;

// Match ONE pattern segment against one real segment, both already lowercased.
// Translate the glob forms a real matcher honours - `*`, `?`, `[abc]`, `[!a-z]`
// and `{a,b}` - rather than declaring any bracketed segment a match for
// everything: "C:\...\a[1]\b{2}\c.md" is a perfectly ordinary set of Windows
// filenames, and calling those wildcards-that-match-anything denied a path that
// has nothing to do with the repo. An unbalanced bracket is a literal, which is
// what the glob libraries do too.
function globSegTest(seg, real) {
  if (!GLOB_META.test(seg)) return seg === real;
  // `loose` collapses every class and brace group to "any run of characters".
  // The precise pass runs first so an ordinary bracketed filename stays a
  // filename; the loose pass is the safety net for a construct this does not
  // parse the way the real matcher would (a nested brace, say). It keeps the
  // LITERAL context either way, which is what stops it degenerating into
  // "matches everything" and denying unrelated paths.
  const xlate = (s, loose) => {
    let out = '';
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '*') { out += '[^/]*'; continue; }
      if (ch === '?') { out += '[^/]'; continue; }
      if (ch === '[') {
        const close = s.indexOf(']', i + 1);
        if (close > i + 1) {
          if (loose) { out += '[^/]*'; i = close; continue; }
          let body = s.slice(i + 1, close);
          if (body[0] === '!') body = '^' + body.slice(1);
          out += '[' + body.replace(/\\/g, '\\\\') + ']';
          i = close;
          continue;
        }
      }
      if (ch === '{') {
        const close = s.indexOf('}', i + 1);
        if (close > i) {
          if (loose) { out += '[^/]*'; i = close; continue; }
          out += '(?:' + s.slice(i + 1, close).split(',').map((a) => xlate(a, false)).join('|') + ')';
          i = close;
          continue;
        }
      }
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    return out;
  };
  const test = (loose) => {
    try { return new RegExp('^' + xlate(seg, loose) + '$').test(real); } catch { return true; }
  };
  return test(false) || (/[[{]/.test(seg) && test(true));
}

// The patterns a brace pattern stands for: "{a/b,c}/*" is "a/b/*" and "c/*". The
// fence splits a pattern on slashes, so a group that spans one, or that holds a
// "..", has to be opened first: "{Documents/Tickets,zz}" compared piece by piece
// matches nothing. Groups nest. Returns null past BRACE_MAX patterns, which the
// fence refuses rather than judging only some of them.
const BRACE_MAX = 256;
function expandBraces(pattern) {
  const done = [];
  const todo = [String(pattern || '')];
  while (todo.length) {
    if (done.length + todo.length > BRACE_MAX) return null;
    const s = todo.pop();
    let group = null;
    for (let open = s.indexOf('{'); open >= 0 && !group; open = s.indexOf('{', open + 1)) {
      let depth = 0;
      const cuts = [open];
      for (let k = open; k < s.length; k++) {
        if (s[k] === '{') depth++;
        else if (s[k] === ',' && depth === 1) cuts.push(k);
        else if (s[k] === '}' && --depth === 0) { cuts.push(k); group = { open, close: k, cuts }; break; }
      }
    }
    if (!group) { done.push(s); continue; }
    for (let k = 1; k < group.cuts.length; k++) {
      todo.push(s.slice(0, group.open) + s.slice(group.cuts[k - 1] + 1, group.cuts[k]) + s.slice(group.close + 1));
    }
  }
  return done;
}

// True when a wildcard pattern could expand ONTO the repo directory or anything
// under it. Walk the pattern's segments against the repo's: a wildcard segment
// matches any one segment, "**" matches any number of them, and the moment the
// whole repo path has been consumed the pattern is at or inside the repo.
function globReaches(patSegs, repoSegs) {
  if (!patSegs.length || !repoSegs.length) return false;
  const dead = new Set();
  const go = (i, j) => {
    if (j >= repoSegs.length) return true;
    if (i >= patSegs.length) return false;
    const key = i + ':' + j;
    if (dead.has(key)) return false;
    const seg = patSegs[i];
    let ok = false;
    if (seg.includes('**')) {
      for (let k = j; k <= repoSegs.length && !ok; k++) ok = go(i + 1, k);
    } else if (globSegTest(seg, repoSegs[j])) {
      ok = go(i + 1, j + 1);
    }
    if (!ok) dead.add(key);
    return ok;
  };
  return go(0, 0);
}

// Turn a path argument into the real, canonical absolute path it will actually
// open. Lowercasing and flipping separators was never enough:
//   - an ABSOLUTE argument can still climb out and back in
//     ("...\Flightdeck\Playbooks\..\Tickets\tickets\FD-7.md"), which only
//     path.resolve collapses - path.isAbsolute short-circuited that before,
//   - a Windows 8.3 short name (C:\Users\me\DOCUME~1\...) names the same
//     directory under a completely different string,
//   - a junction or symlink created inside the profile workspace can point
//     straight at the repo,
//   - the loopback admin share names it with no drive letter at all.
// Only realpath collapses the middle two, and realpath throws on a path that
// does not exist yet (a Write target, a Glob pattern), so walk up to the
// nearest EXISTING ancestor, canonicalise that, and re-attach the tail.
// A path written relative to the operator's home or an app-data folder, as
// a model or a shell writes it: a leading ~, %USERPROFILE%, %LOCALAPPDATA%,
// %APPDATA% or %HOME%, $env:NAME or $HOME. The file fence resolves a path
// against the workspace, so "~/.aws/credentials" read as a folder named "~"
// there and reached no protected root, while the Claude CLI expands ~ itself
// and the shells expand the variables. Expanded here first, from env, so the
// fence judges the path that will actually be opened. Anything else, and a
// variable env does not have, is returned as it was.
const HOME_REF = /^(?:~(?=[\\/]|$)|%(USERPROFILE|LOCALAPPDATA|APPDATA|HOME)%|\$env:(USERPROFILE|LOCALAPPDATA|APPDATA|HOME)\b|\$\{env:(USERPROFILE|LOCALAPPDATA|APPDATA|HOME)\}|\$\{?HOME\}?(?=[\\/]|$))/i;
function expandHomeRefs(input, env) {
  if (typeof input !== 'string') return input;
  const m = HOME_REF.exec(input);
  if (!m) return input;
  const e = env && typeof env === 'object' ? env : {};
  const home = e.USERPROFILE || e.HOME || '';
  const name = (m[1] || m[2] || m[3] || 'HOME').toUpperCase();
  const value = name === 'HOME' || name === 'USERPROFILE' ? home : e[name] || '';
  return value ? value + input.slice(m[0].length) : input;
}

function realResolve(input, base) {
  const raw = mapLocalUnc(input);
  if (!raw) return '';
  let abs;
  // A relative argument belongs to the agent's cwd (the profile workspace),
  // never this process's cwd; path.resolve ignores `base` when raw is already
  // absolute, so one call covers both branches.
  try { abs = path.resolve(base || process.cwd(), raw); } catch { return ''; }
  const tail = [];
  let head = abs;
  for (;;) {
    try {
      const real = mapLocalUnc(fs.realpathSync.native(head));
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {}
    const parent = path.dirname(head);
    if (!parent || parent === head) return abs;
    tail.push(path.basename(head));
    head = parent;
  }
}

// Same job for a string that carries glob metacharacters: canonicalise the
// literal head (so an 8.3 alias or a junction in the head is still seen) and
// leave the wildcard tail alone for globReaches to match segment-wise.
function globResolve(input, base) {
  const raw = mapLocalUnc(input);
  if (!raw) return '';
  let abs;
  try { abs = path.resolve(base || process.cwd(), raw); } catch { return ''; }
  const root = path.parse(abs).root;
  const rest = abs.slice(root.length);
  const parts = rest ? rest.split(/[\\/]+/).filter(Boolean) : [];
  const cut = parts.findIndex((p) => GLOB_META.test(p));
  if (cut < 0) return realResolve(abs, base);
  const head = cut === 0 ? root : path.join(root, ...parts.slice(0, cut));
  const real = realResolve(head, base) || head;
  return path.join(real, ...parts.slice(cut));
}

// Containment on a path-SEGMENT boundary. `includes` was the previous test, so
// a sibling directory called "Tickets-archive" matched the repo "Tickets" just
// as well as the repo itself did.
function underPath(candidate, root) {
  const c = normPath(candidate);
  const r = normPath(root);
  if (!c || !r) return false;
  return c === r || c.startsWith(r + '/');
}

module.exports = { pathSegments, OBJECT_MANAGER_ROOT, mapLocalUnc, remoteUnc, uncAmbiguous, NAMED_PIPE, GLOB_META, globReaches, expandBraces, expandHomeRefs, realResolve, globResolve, underPath };
