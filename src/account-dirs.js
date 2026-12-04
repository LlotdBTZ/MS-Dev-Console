// Where an assistant account's own config folder lives. Kept apart from
// main.js so it can be tested headless: main.js loads electron and cannot be.
'use strict';

const fs = require('fs');
const path = require('path');

// Each engine's account folders sit side by side under userData.
const FOLDERS = { claude: 'claude-accounts', codex: 'codex-accounts' };
// Real account ids are store.newId() values ('p' and base36) or 'default'.
// Nothing with a separator, a dot or a drive letter can pass.
const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,64}$/;

// The folder for one account, or null when the id names none.
//
// The id arrives from the page: the account channels create this folder (sign
// in), delete a credentials file in it (sign out) and delete the whole folder
// (remove). Joining any id under userData let '..' name the userData folder
// itself, which remove then deleted recursively - store, vault, token cache,
// transcripts - and '../..' reached the rest of Roaming AppData. The popped-out
// assistant renders agent-written text and has the same bridge, so a script
// that got into it was one call from that.
//
// So a folder is named only for an id that is a plain token AND a listed
// account of that engine. 'default' is the one exception: it always names its
// folder, because every profile without an account of its own falls back to
// it. Both engines keep the default under app data, so an embedded run never
// reads ~/.claude or ~/.codex, and signing the default in or out here never
// touches the operator's own Claude Code or Codex. (Until 3.7.0 Claude's
// default WAS ~/.claude, so it could not be signed out without signing out
// their Claude Code too.) The final containment check cannot fail for an id
// that passed the pattern; it is there so a later change to the pattern cannot
// quietly reopen the hole.
function accountDir(root, kind, id, accounts) {
  const folder = FOLDERS[kind];
  if (!folder || typeof root !== 'string' || !root) return null;
  if (typeof id !== 'string' || !ACCOUNT_ID.test(id)) return null;
  if (id !== 'default' && (!Array.isArray(accounts) || !accounts.some((a) => a && a.id === id))) {
    return null;
  }
  const base = path.resolve(root, folder);
  const dir = path.resolve(base, id);
  return path.dirname(dir) === base && path.basename(dir) === id ? dir : null;
}

// Whether a Claude account's config folder still holds a session: true, false,
// or null when that cannot be told (no folder named, an id that is not a plain
// token, a folder that cannot be read). The CLI keeps each session as
// projects/<the working folder, as it names it>/<id>.jsonl, and deletes one 30
// days after its last use (cleanupPeriodDays). Any project folder counts, so a
// session is never judged gone over how the CLI spells a folder name. Only a
// definite false stops a resume. A conversation on the default account from
// before 3.7.0 has its session in ~/.claude, which is not the default's folder
// any more, so it reads as gone and carries on in a new session with
// Flightdeck's own record of it.
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
function sessionOnDisk(configDir, sessionId, fsMod = fs) {
  if (typeof configDir !== 'string' || !configDir) return null;
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return null;
  const projects = path.join(configDir, 'projects');
  let dirs;
  try {
    dirs = fsMod.readdirSync(projects, { withFileTypes: true });
  } catch (err) {
    return err && err.code === 'ENOENT' ? false : null;
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    try { if (fsMod.statSync(path.join(projects, d.name, sessionId + '.jsonl')).isFile()) return true; } catch { /* not in this one */ }
  }
  return false;
}

// Renaming an account in its list, in place. Any account can be renamed, the
// default included: the default holds whichever login the operator signs into
// it, so a fixed name could describe the wrong person. The name is what every
// message about an account shows (residency refusals name the account a
// mailbox is pinned to, src/residency.js), so it is never blank and never
// another account's name in any case, which would leave the operator unable
// to tell which one a message means. Tabs, line breaks and runs of spaces
// become one space and a long name is cut, so a name always fits on its row.
// Returns { ok, name } or { error } with the list unchanged.
const ACCOUNT_NAME_MAX = 60;
function renameAccount(accounts, id, raw) {
  const acct = Array.isArray(accounts) && typeof id === 'string' && id ? accounts.find((a) => a && a.id === id) : null;
  if (!acct) return { error: 'That account is not set up.' };
  const name = (typeof raw === 'string' ? raw : '').replace(/[\x00-\x1f\x7f\s]+/g, ' ').trim().slice(0, ACCOUNT_NAME_MAX).trim();
  if (!name) return { error: 'Give the account a name.' };
  const taken = accounts.find((a) => a && a !== acct && typeof a.name === 'string' && a.name.trim().toLowerCase() === name.toLowerCase());
  if (taken) return { error: `Another account is already called "${taken.name.trim()}".` };
  acct.name = name;
  return { ok: true, name };
}

module.exports = { accountDir, sessionOnDisk, renameAccount, ACCOUNT_NAME_MAX };
