// Where Microsoft Dev Console looks for its own updates: the releases of this
// public repository on GitHub (published by the Release workflow or `npm run
// release`, see scripts/release.js).
//
// The releases are public, so a check sends no token at all (FEED.private is
// false, and main.js's runUpdateCheck then never asks gh for one). The token
// path below is kept as the private fork has it, so a refresh from that fork
// merges cleanly, and so a copy pointed at a private repository of its own
// only has to set private: true here and in package.json's build.publish.
//
// A private repository's releases need a token to read, and nothing secret is
// built into the installer. Instead the token is borrowed, at check time, from
// the GitHub CLI the operator is already signed in to (`gh auth token`, for the
// account that owns the releases; see readGhToken). It is
// held in memory only and handed straight to electron-updater through
// setFeedURL, which sends it to api.github.com and nowhere else.
//
// That holds through GitHub's redirect. A release asset download is answered
// with a redirect to another host (release-assets.githubusercontent.com), and
// the builder-util-runtime that electron-updater loads (its own nested copy,
// 9.7.0+) drops Authorization on any cross-origin redirect
// (GHSA-p2f4-r6v6-j797). The older copy electron-builder brings in at build
// time would forward it, and never ships. tests/unit/release-feed.test.js
// checks the copy the updater actually resolves.
//
// Never put it in process.env: electron-updater would also read GH_TOKEN from
// there, but every agent and terminal this app starts inherits the
// environment, and the fork already strips credentials out of those on
// purpose (src/assistant.js _profileProcessEnv, src/terminals.js).
//
// On a machine where gh is missing or signed out there is no token, and the
// update chip says so in one sentence (updates.js, NO_TOKEN) instead of
// reporting a failed check.
'use strict';

// Must match build.publish in package.json: that is the feed the installer is
// built with (app-update.yml), this is the one each check sets.
const FEED = Object.freeze({ provider: 'github', owner: 'LlotdBTZ', repo: 'MS-Dev-Console', private: false });
const NO_TOKEN = 'ERR_UPDATE_NO_GH_TOKEN';
const TIMEOUT_MS = 10 * 1000;

// A token is one word of letters, digits and underscores. Anything else (a
// prompt, an error printed to stdout) is not sent anywhere.
const TOKEN_RE = /^[A-Za-z0-9_]{20,255}$/;

// Runs one `gh auth token ...` and settles with { token } or { err, why }.
// Never rejects and never through a shell.
function ghToken(execFile, args, timeoutMs) {
  return new Promise((resolve) => {
    try {
      execFile('gh', args, { timeout: timeoutMs, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
        if (err) return resolve({ err, why: err.code === 'ENOENT' ? 'gh is not installed or not on PATH' : 'gh auth token failed' });
        const token = String(stdout || '').trim();
        if (!TOKEN_RE.test(token)) return resolve({ err: new Error('not a token'), why: 'gh auth token returned no usable token' });
        resolve({ token });
      });
    } catch (err) {
      resolve({ err, why: 'could not run gh (' + ((err && err.code) || 'error') + ')' });
    }
  });
}

// The token to read the releases with, or null when there is none. The token
// itself is never logged; only why there is none.
//
// The account that OWNS the releases is asked for first (`gh auth token
// --user <owner>`), whichever account the GitHub CLI has active. gh can hold
// several accounts and hands out the active one's token by default; once the
// operator switched the CLI to another account (for other work), every check
// got that account's token, GitHub answered 404 for a repository it cannot
// see, and the chip said the check failed. Only when the owner account is not
// signed in to gh (or gh predates --user) does it fall back to the active
// account, and the log says so, since that account may not see the releases.
//   execFile  child_process.execFile, or a stand-in
//   log       (line) => void, for the reason
//   owner     the account to ask for; the feed's owner by default
async function readGhToken({ execFile, log = () => {}, timeoutMs = TIMEOUT_MS, owner = FEED.owner }) {
  const own = await ghToken(execFile, ['auth', 'token', '--user', owner], timeoutMs);
  if (own.token) return own.token;
  if (own.err && own.err.code === 'ENOENT') {
    log('updates: no GitHub CLI token (' + own.why + ')');
    return null;
  }
  const active = await ghToken(execFile, ['auth', 'token'], timeoutMs);
  if (active.token) {
    log('updates: the GitHub CLI has no token for ' + owner + ', so its active account is used; if it cannot see the releases, run gh auth login as ' + owner);
    return active.token;
  }
  log('updates: no GitHub CLI token (' + active.why + ')');
  return null;
}

// The feed electron-updater's setFeedURL takes: with this check's token for a
// private repository, and with none for a public one, so a token can never be
// sent where it is not needed.
function feedWithToken(token) {
  return FEED.private ? { ...FEED, token } : { ...FEED };
}

module.exports = { FEED, NO_TOKEN, readGhToken, feedWithToken };
