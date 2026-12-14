// Resolving paths that have to survive being packaged into an asar archive.
'use strict';

// A binary inside app.asar CANNOT be executed. The OS has no idea what the
// archive is, so the spawn fails with "is not recognized as an internal or
// external command" - naming a path that, to the reader, plainly exists.
//
// What makes this one nasty is that the obvious guard does not catch it.
// Electron patches fs so that fs.existsSync() returns TRUE for a file inside
// app.asar, so `existsSync(exe) ? exe : undefined` passes happily and hands the
// unusable path onward. And it cannot reproduce in development, where there is
// no archive at all and require.resolve returns a real directory - it appears
// only in a packaged build, which is the worst possible place to find it.
//
// electron-builder copies everything matched by build.asarUnpack into a sibling
// app.asar.unpacked tree. This rewrites a resolved path to point at that copy.
//
// Idempotent (an already-unpacked path has "." after app.asar, not a separator,
// so it does not match), a no-op in development, and it rewrites only the first
// occurrence so a path that happens to contain the string again is left alone.
function unpackedPath(p) {
  if (typeof p !== 'string') return p;
  return p.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
}

// One verbatim cmd.exe line that opens a console running exe with args and
// keeps it open afterwards (cmd /k), for a sign-in the operator finishes by
// hand. Returns null when exe cannot be put on such a line safely; the caller
// then starts it another way.
//
// cmd.exe reads the line twice. In the OUTER /c parse, the doubled quote in
// cmd /k ""EXE" ARGS" opens and closes at once, so EXE stands outside quotes
// there and any & | < > ^ ( ) in it is cmd syntax. The bundled binary lives
// under the per-user install, inside the Windows user folder, and a folder
// named R&D is legal: the console ran "C:\Users\R" and then "D\..." instead of
// the sign-in. A caret before each such character makes the outer parse keep
// it as a character. The INNER /k parse strips the outer pair of quotes and
// sees EXE quoted, so it needs nothing more. ARGS are the other way round,
// quoted outside and bare inside, so the inner parse is the one that consumes
// their carets. Either way, each character is escaped for the one parse that
// reads it bare.
//
// A % cannot be escaped like this: cmd expands %NAME% on a /c line before it
// looks at carets. A double quote cannot occur in a Windows path and would end
// the quoting. Either one gets null rather than a guess.
const CMD_SYNTAX = /[&|<>^()]/g;
function cmdConsoleLine(title, exe, args = []) {
  const parts = [exe, ...(Array.isArray(args) ? args : [])].map((v) => (typeof v === 'string' ? v : ''));
  if (!parts[0] || [String(title || ''), ...parts].some((v) => /[%"\r\n]/.test(v))) return null;
  const bare = (v) => v.replace(CMD_SYNTAX, '^$&');
  const tail = parts.slice(1).map(bare).join(' ');
  return `/c start "${title}" cmd /k ""${bare(parts[0])}"${tail ? ' ' + tail : ''}"`;
}

module.exports = { unpackedPath, cmdConsoleLine };
