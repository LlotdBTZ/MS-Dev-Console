// How the file fence (_touchesTicketRepo in src/assistant.js) reads a path: one
// comparable spelling, which spellings name another computer's share, what a glob
// can reach, and the real location behind links and 8.3 names. A path on another
// machine must be recognised from its text, never by opening it (see remoteUnc).
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// macOS and Linux differ from Windows in ways the fence has to follow (see the
// POSIX notes at absoluteFor, fileKey and posixRemote below). Read once: the
// app never changes OS while it runs, and a test of the other OS's rules runs on
// that OS (the Portable check runs these on Linux).
const POSIX = process.platform !== 'win32';
const CASE_SENSITIVE = process.platform === 'linux';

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

// The absolute form of raw against base, for realpath to canonicalise.
//
// On Windows that is path.resolve, which applies ".." to the text, as Windows
// itself does before opening a path. On macOS and Linux the system follows a
// symbolic link BEFORE applying the ".." after it: with ws/link pointing into
// the ticket repo, "ws/link/../FD-1.md" opens a file in the repo, while
// path.resolve made it "ws/FD-1.md" and the fence allowed it. So there the text
// is only joined, never normalised, and posixWalk (which follows each link in
// order, as the system does) decides where the ".." lands. A tool may still
// apply ".." to the text itself before opening, so the fence judges that
// reading too (posixResolve) and refuses when either reaches a protected root.
function absoluteFor(raw, base) {
  const b = base || process.cwd();
  if (!POSIX) return path.resolve(b, raw);
  if (raw.startsWith('/')) return raw;
  return (b.endsWith('/') ? b : b + '/') + raw;
}

// macOS and Linux: an absolute path resolved one part at a time, the way the
// system resolves it, as { path } or { remote }. Each part is looked at with
// lstat; a symbolic link is read and its target put in its place (an absolute
// target starts again from /), and ".." goes up from wherever the walk has got
// to. So a link followed by ".." lands where the system lands it.
//
// It is done here, not with realpath, for one reason: /net/<host> is an
// automounter path (autofs on Linux, macOS's /net -hosts map), and merely
// looking at it mounts that host. realpath would look, however the path got
// there: spelled out, through "..", or through a link in the workspace that
// points at it. The walk stops BEFORE looking at any /net/<host> and returns
// { remote } instead, which the fence refuses without touching it.
//
// A part that does not exist (or cannot be looked at) does NOT end the walk: it
// is taken as a folder that will be created, and the walk goes on. A Write
// creates the folders it needs, so "ws/new/../link/../x" becomes
// "ws/link/../x" on disk, and the link must still be followed; collapsing the
// rest as text would have skipped it. A link that cannot be read, or more than
// 40 of them (a loop the system refuses, ELOOP), leaves the path { unjudged }:
// the fence refuses it rather than guess.
//
// /net is matched as a whole part, before anything under it is looked at, and
// whether or not /net exists here: a link to /net/<host> on a machine without
// the automounter is harmless, on one with it the look is the mount.
const NET_DIR = process.platform === 'darwin' ? /^\/net$/i : /^\/net$/;
const AUTOMOUNT = process.platform === 'darwin' ? /^\/net\/[^/]+/i : /^\/net\/[^/]+/;
const MAX_LINKS = 40;
function posixWalk(abs) {
  let parts = String(abs).split('/').filter((x) => x !== '');
  let cur = '/';
  let links = 0;
  while (parts.length) {
    const seg = parts.shift();
    if (seg === '.') continue;
    if (seg === '..') { cur = path.posix.dirname(cur); continue; }
    if (NET_DIR.test(cur)) return { remote: [cur, seg, ...parts].join('/') };
    const next = cur === '/' ? '/' + seg : cur + '/' + seg;
    let st = null;
    try { st = fs.lstatSync(next); } catch { /* not there yet: a folder a Write would create */ }
    if (st && st.isSymbolicLink()) {
      // Read as bytes: a target that is not valid UTF-8 would come back with
      // U+FFFD in place of the bytes the system follows, and the walk would
      // follow a different, made-up name. Such a target is not judged.
      let target;
      try {
        const bytes = fs.readlinkSync(next, { encoding: 'buffer' });
        target = bytes.toString('utf8');
        if (!Buffer.from(target, 'utf8').equals(bytes)) return { unjudged: true };
      } catch { return { unjudged: true }; }
      if (++links > MAX_LINKS) return { unjudged: true };
      parts = [...target.split('/').filter((x) => x !== ''), ...parts];
      if (target.startsWith('/')) cur = '/';
      continue;
    }
    cur = next;
  }
  return { path: cur };
}

// macOS and Linux: every reading of input that a tool might open, resolved, as
// { paths, remote }. The system's reading (posixWalk of the text as given,
// links before "..") and the textual one (".." applied to the text first, as a
// tool that normalises its argument would). remote is set when either reading
// would reach /net/<host>; then nothing was looked at past it. Not used on
// Windows.
// unjudged is set when either reading could not be followed (see posixWalk);
// paths still holds every reading that could be, so a caller that lets an
// unjudged path through (a shell's best-effort check) still judges those.
function posixResolve(input, base) {
  const raw = String(input == null ? '' : input);
  if (!POSIX || !raw) return { paths: [], remote: '', unjudged: false };
  const b = base || process.cwd();
  const paths = [];
  let unjudged = false;
  for (const abs of [absoluteFor(raw, b), path.posix.resolve(b, raw)]) {
    const r = posixWalk(abs);
    if (r.remote) return { paths: [], remote: r.remote, unjudged: false };
    if (r.unjudged) { unjudged = true; continue; }
    if (!paths.includes(r.path)) paths.push(r.path);
  }
  return { paths, remote: '', unjudged };
}

function realResolve(input, base) {
  const raw = mapLocalUnc(input);
  if (!raw) return '';
  let abs;
  // A relative argument belongs to the agent's cwd (the profile workspace),
  // never this process's cwd. absoluteFor ignores `base` when raw is already
  // absolute, so one call covers both branches.
  try { abs = absoluteFor(raw, base); } catch { return ''; }
  // macOS and Linux: the system's reading, walked (see posixWalk). A path that
  // would reach /net/<host> is returned as text, never looked at; the fence has
  // refused it already (posixResolve).
  if (POSIX) {
    const r = posixWalk(abs);
    return r.remote || r.path || abs;
  }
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
  try { abs = absoluteFor(raw, base); } catch { return ''; }
  const root = path.parse(abs).root;
  const rest = abs.slice(root.length);
  const parts = rest ? rest.split(POSIX ? /\/+/ : /[\\/]+/).filter(Boolean) : [];
  const cut = parts.findIndex((p) => GLOB_META.test(p));
  if (cut < 0) return realResolve(abs, base);
  // The literal head, joined without normalising on macOS and Linux, for the
  // reason at absoluteFor: a ".." in it must land where the system lands it.
  const head = cut === 0 ? root : POSIX ? root + parts.slice(0, cut).join('/') : path.join(root, ...parts.slice(0, cut));
  const real = realResolve(head, base) || head;
  return path.join(real, ...parts.slice(cut));
}

// Containment on a path-SEGMENT boundary. `includes` was the previous test, so
// a sibling directory called "Tickets-archive" matched the repo "Tickets" just
// as well as the repo itself did.
//
// Case is ignored, which on a case-sensitive file system (Linux) only ever
// finds MORE paths inside a root: right for closing one, wrong for OPENING one,
// where "WS" beside your own "ws" would count as yours. So a test that opens
// passes exact: true, which keeps case on Linux (macOS's usual APFS volume
// ignores case, like Windows).
function underPath(candidate, root, { exact = false } = {}) {
  const keep = exact && CASE_SENSITIVE;
  const c = keep ? String(candidate || '').replace(/\/+$/, '') : normPath(candidate);
  const r = keep ? String(root || '').replace(/\/+$/, '') : normPath(root);
  if (!c || !r) return false;
  return c === r || c.startsWith(r + '/');
}

// ---- macOS and Linux -------------------------------------------------------
//
// The identity of a file or folder, "<device>:<inode>", or '' when it cannot be
// read. Two spellings name the same folder exactly when their identities match,
// which the text cannot always tell: a macOS firmlink (/System/Volumes/Data/Users
// is /Users), a Linux bind mount, or a second mount of the same volume. Not
// asked on Windows, where the drive-letter spelling realpath returns is the
// one the fence was written for.
//
// lstat, not stat: the paths asked about have been walked already (posixWalk),
// so a link left in one is the last part of a path that could not be followed,
// and following it here could reach anything, /net/<host> included. Nothing
// under /net is ever looked at.
function fileKey(p) {
  if (!POSIX || typeof p !== 'string' || !p || AUTOMOUNT.test(p)) return '';
  try {
    const st = fs.lstatSync(p, { bigint: true });
    return st.dev + ':' + st.ino;
  } catch {
    return '';
  }
}

// The identities of p and of every folder above it that exists, as a Set: what
// p is inside, whatever it is called. A part that does not exist yet (a Write
// target) has no identity, and the folders above it still do.
function ancestorKeys(p) {
  const out = new Set();
  if (!POSIX || typeof p !== 'string' || !p.startsWith('/')) return out;
  let at = p;
  for (;;) {
    const k = fileKey(at);
    if (k) out.add(k);
    const up = path.posix.dirname(at);
    if (up === at) break;
    at = up;
  }
  return out;
}

// [{ path, key }] for p and each existing folder above it, nearest first, for
// matching a pattern whose literal head names one of them by another spelling.
function ancestorsWithKeys(p) {
  const out = [];
  if (!POSIX || typeof p !== 'string' || !p.startsWith('/')) return out;
  let at = p;
  for (;;) {
    const k = fileKey(at);
    if (k) out.push({ path: at, key: k });
    const up = path.posix.dirname(at);
    if (up === at) break;
    at = up;
  }
  return out;
}

// An automounter path that names another computer: /net/<host>/... (autofs on
// Linux, and macOS's /net -hosts map). Merely resolving one mounts that host's
// exports, so it is judged as a string, never opened, like a Windows share
// (remoteUnc). Returns the path as given, or ''. Never on Windows.
function posixRemote(input) {
  if (!POSIX) return '';
  const raw = String(input == null ? '' : input);
  return /^\/+net\/+[^/]+/.test(raw) ? raw : '';
}

// Whether a /net path (posixRemote's, or posixWalk's remote) carries a "." or
// ".." segment, or the host is one. It is judged as text and never opened, so
// such a segment would make it read as under a share folder it actually leaves
// ("/net/nas/share/../../otherhost"). Refused whole, like an ambiguous Windows
// share path (uncAmbiguous).
function netAmbiguous(p) {
  return String(p || '').split('/').filter((x) => x !== '').some((x) => x === '.' || x === '..');
}

// Whether a pattern climbs with ".." after a wildcard ("ws/*/../x"). On macOS
// and Linux the wildcard may match a symbolic link and ".." then leaves from
// wherever that link points, which no reading of the text can follow, so the
// fence refuses it rather than guessing. On Windows ".." is applied to the text,
// and the existing pattern matching is right there.
//
// Braces are not counted as a wildcard: a brace pattern is expanded first
// (expandBraces) and each pattern it stands for judged, so a ".." inside one
// is seen there, and "${env:APPDATA}/../x" is a variable, not a wildcard.
//
// After the wildcard, a segment counts as ".." when it could match ".." in a
// glob engine: ".." itself, an escaped "\.\.", a class like "[.][.]", or any
// segment made only of dots, "?", "*", escapes and classes that has two or
// more characters and a dot or is "??" (".?", "?.", ".*"). That refuses a few
// patterns that are harmless (".*" for hidden files after a wildcard) rather
// than guess which of them an engine expands to "..". A single "*" or "**" is
// ordinary and allowed.
//
// Whether a segment could match "..": it unescapes to "..", or the glob
// matcher the fence itself uses (globSegTest, precise and loose) matches ".."
// with it, or it is made only of dots, "?", escapes and classes. A segment of
// only "*" (one or "**") is the exception: glob engines never match "." or ".."
// with a bare star, and refusing it would refuse every "*/*" pattern. Braces in
// the segment are expanded first and each alternative asked on its own:
// globSegTest's loose pass reads a brace group as "anything", which would make
// "*.{md,txt}" look like it could be "..".
const WILDCARD = /[*?[]/;
const DOT_LIKE = /^[.?*\\[\]!]{2,}$/;
function couldBeDotDot(seg) {
  if (/^\*+$/.test(seg)) return false;
  if (seg.replace(/\\(.)/g, '$1') === '..') return true;
  if (DOT_LIKE.test(seg) && (seg.includes('.') || seg === '??')) return true;
  if (seg.includes('{')) {
    const each = expandBraces(seg);
    // Too many alternatives to ask about: counted as able to match.
    if (!each) return true;
    // Only when expansion changed something: a "{" that opens no group (inside
    // a class, "[.{].", or unclosed) is an ordinary character, and the segment
    // goes on to the matcher below like any other.
    const alts = each.filter((alt) => alt !== seg);
    if (alts.length) return alts.some(couldBeDotDot);
  }
  return GLOB_META.test(seg) && globSegTest(seg.toLowerCase(), '..');
}
function dotDotAfterWildcard(input) {
  if (!POSIX) return false;
  const segs = String(input || '').split('/');
  const wild = segs.findIndex((x) => WILDCARD.test(x));
  return wild >= 0 && segs.slice(wild + 1).some(couldBeDotDot);
}

module.exports = {
  pathSegments, OBJECT_MANAGER_ROOT, mapLocalUnc, remoteUnc, uncAmbiguous, NAMED_PIPE, GLOB_META, globReaches, expandBraces, expandHomeRefs, realResolve, globResolve, underPath,
  POSIX, fileKey, ancestorKeys, ancestorsWithKeys, posixRemote, netAmbiguous, posixResolve, dotDotAfterWildcard,
};
