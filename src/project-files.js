// Named project files: a profile's own short names for the files its work
// keeps coming back to ("the tracker", "the handoff doc"), so the agent opens
// the file the operator means instead of searching the workspace for it.
//
// From the 2026-11-17 usage review: a profile with a hardening tracker
// spreadsheet and handoff documents left the agent to search the workspace
// each time the operator mentioned "the tracker".
//
// NAMING IS NOT ACCESS. A file can only be named while it lies inside the
// profile's workspace or one of its added folders, which the agent can
// already read, so naming one opens nothing new. A named file whose folder is
// later removed simply drops out of the prompt (it is kept in the list, marked
// unavailable, so adding the folder back restores it). Only the operator
// names files, from the Files panel in the main window (src/files-ipc.js):
// there is no agent tool for it, so a conversation that read hostile text
// cannot point a name at another file.
//
// Stored on the profile as projectFiles: [{ name, path, note }]. The name and
// note are the operator's words and go into the system prompt, so they are
// held to one short line of plain ASCII each.
//
// No Electron: files-ipc.js and the Assistant both call it, and the tests
// drive it directly.
'use strict';

const NAME_MAX = 40;
const NOTE_MAX = 200;
const FILES_MAX = 20;
// Letters, digits, spaces and a few joiners, starting with a letter or digit:
// what "tracker", "SSP draft" or "handoff (Q4)" need, and nothing that could
// look like markup or a quote in the prompt line.
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.()&'-]*$/;
// One line of printable ASCII.
const NOTE_RE = /^[\x20-\x7e]*$/;

/** A name or note with its spaces tidied: trimmed, runs of whitespace as one space. */
function tidy(s) {
  return typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '';
}

/** Why this name cannot be used, or null. */
function nameProblem(name) {
  const n = tidy(name);
  if (!n) return 'Give the file a short name, such as tracker.';
  if (n.length > NAME_MAX) return `A name is at most ${NAME_MAX} characters.`;
  if (!NAME_RE.test(n)) return 'A name uses letters, digits, spaces and - _ . ( ) & \' only, and starts with a letter or digit.';
  return null;
}

/** Why this note cannot be used, or null. An empty note is fine. */
function noteProblem(note) {
  const n = tidy(note);
  if (n.length > NOTE_MAX) return `A note is at most ${NOTE_MAX} characters.`;
  if (!NOTE_RE.test(n)) return 'A note is plain text: letters, digits and ordinary punctuation, no special characters.';
  return null;
}

/** The profile's named files, keeping only well-formed entries. */
function list(profile) {
  const raw = profile && Array.isArray(profile.projectFiles) ? profile.projectFiles : [];
  return raw.filter((f) => f && typeof f.path === 'string' && f.path && !nameProblem(f.name) && !noteProblem(f.note || ''))
    .map((f) => ({ name: tidy(f.name), path: f.path, note: tidy(f.note || '') }));
}

const samePath = (a, b) => a.toLowerCase() === b.toLowerCase();

/**
 * Name a file, or rename one already named (matched by path, ignoring case as
 * Windows does). `inRoots(path)` says whether the path lies in the profile's
 * workspace or an added folder; the caller has already checked that it is a
 * file. Returns { list } with the new list, or { error }.
 */
function add(profile, entry, inRoots) {
  const e = entry && typeof entry === 'object' ? entry : {};
  if (typeof e.path !== 'string' || !e.path) return { error: 'No file was given.' };
  if (!inRoots(e.path)) return { error: 'Only a file in this profile\'s workspace or one of its added folders can be named. Add its folder first.' };
  const why = nameProblem(e.name) || noteProblem(e.note || '');
  if (why) return { error: why };
  const name = tidy(e.name);
  const note = tidy(e.note || '');
  const current = list(profile);
  const clash = current.find((f) => f.name.toLowerCase() === name.toLowerCase() && !samePath(f.path, e.path));
  if (clash) return { error: `"${clash.name}" already names another file. Choose another name, or remove that one first.` };
  const at = current.findIndex((f) => samePath(f.path, e.path));
  if (at < 0 && current.length >= FILES_MAX) return { error: `A profile can name at most ${FILES_MAX} files. Remove one first.` };
  const next = current.slice();
  if (at >= 0) next[at] = { name, path: current[at].path, note };
  else next.push({ name, path: e.path, note });
  return { list: next };
}

/** The list without the file at this path. */
function remove(profile, filePath) {
  return list(profile).filter((f) => typeof filePath !== 'string' || !samePath(f.path, filePath));
}

/**
 * The system prompt's line for the named files the agent can reach now, or ''.
 * Built only from the stored list and the roots, never from the disk, so the
 * text stays the same for as long as neither changes (the prompt is rendered
 * once per conversation and compared for changes; see _frameFacets).
 */
function promptLine(profile, inRoots) {
  const named = list(profile).filter((f) => inRoots(f.path));
  if (!named.length) return '';
  const items = named.map((f) => `"${f.name}" = ${f.path}${f.note ? ' (' + f.note + ')' : ''}`);
  return `- Named project files: when the operator uses one of these names, they mean that file; open it with your file tools rather than searching for it. ${items.join('; ')}.\n`;
}

module.exports = { list, add, remove, promptLine, nameProblem, noteProblem, NAME_MAX, NOTE_MAX, FILES_MAX };
