// Publishes a Microsoft Dev Console release to this public repository on
// GitHub, which is where installed copies look for updates (src/release-feed.js).
//
//   npm run release              build and publish the version in package.json
//   npm run release -- --dry-run  check everything and build, publish nothing
//   npm run release -- --ci       the Release workflow's build job: check and
//                                 build, then leave the files and notes in dist\
//                                 for its publish job (.github/workflows/release.yml)
//
// A dry run of a version already released still checks and builds (a warning,
// not a refusal), so main can be checked at any time; publishing it refuses.
//
// It refuses unless: the working tree is clean, on main, and level with
// origin/main; CHANGELOG.md has a heading for this version (the What's New
// card reads it); no release for this version exists yet; npm run
// smoke:signed-in passed on this commit (its commit status); npm run check,
// npm run lint and npm test pass; no package that ships in the installer has
// a high or critical advisory; and every installed package matches what the
// npm registry signed. Then it builds with npm run dist and creates release
// v<version> on LlotdBTZ/MS-Dev-Console with the installer, its blockmap and
// latest.yml (what electron-updater reads), and the CHANGELOG section as notes.
//
// Uses the GitHub CLI's own sign-in (gh), as the account that owns the repo:
// its token is read with `gh auth token --user <owner>` and given only to the
// gh calls below, never to the build, so a different active gh account (used
// for other work) cannot make the existence check or the publish go wrong.
// In the workflow (--ci) there is no gh sign-in: the job's read-only token comes
// in GH_TOKEN, is taken out of the environment at once so the build never sees
// it, and is given to the same gh calls.
'use strict';
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const signedInGate = require('./signed-in-gate');

const REPO_DIR = path.resolve(__dirname, '..');
const GH_REPO = 'LlotdBTZ/MS-Dev-Console';
const CI = process.argv.includes('--ci');
const DRY = process.argv.includes('--dry-run');
const NL = String.fromCharCode(10);
// The workflow's token, read before anything else runs and removed from the
// environment every child process inherits.
const CI_TOKEN = CI ? String(process.env.GH_TOKEN || '').trim() : '';
delete process.env.GH_TOKEN;

const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: REPO_DIR, encoding: 'utf8', stdio: opts.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'], env: opts.env || process.env });
const fail = (why) => { console.error('release: ' + why); process.exit(1); };
const step = (what) => console.log('release: ' + what);

// npm itself, run without a shell. On Windows npm is npm.cmd, which Node
// refuses to start without a shell (CVE-2024-27980), and starting it through
// one with an argument list makes Node print DEP0190 on every call. So npm's
// own CLI script is run with this Node instead: `npm run release` names it in
// npm_execpath. Run any other way, there is no npm to call, and it says so.
const NPM_CLI = process.env.npm_execpath || '';
if (!/^npm-cli\.c?js$/.test(path.basename(NPM_CLI)) || !fs.existsSync(NPM_CLI)) fail('run this with: npm run release');
const npm = (args, opts = {}) => run(process.execPath, [NPM_CLI, ...args], opts);

// npm's own error line when the registry request itself failed (a
// FETCH_ERROR, a network error, a 5xx), as opposed to a signature that is
// missing or invalid. The registry's attestations endpoint has answered a bare
// "OK" for electron-publish, which npm reports as FETCH_ERROR; a try minutes
// later passed (see SIGNATURE_RETRY_WAITS_S). The same pattern as the PR check's signature step
// (.github/workflows/pr-check.yml), held equal by tests/unit/invariants.test.js.
const TRANSIENT_SIGNATURE_ERRORS = '^npm (?:ERR!|error) code (?:FETCH_ERROR|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|E5\\d\\d)\\b';

// The waits between npm audit signatures tries, in seconds: about 7 minutes in
// all. The registry's bare "OK" outlasted 30 s and 60 s (PRs #142 and #153)
// and was gone minutes later. The same waits as the PR check's signature step,
// held equal by tests/unit/invariants.test.js.
const SIGNATURE_RETRY_WAITS_S = [60, 120, 240];
// npm's own fetch limits for each try, so a registry that hangs rather than
// answering costs at most about two minutes a try (npm's defaults are five
// minutes and two retries). The same flags as the PR check's step.
const SIGNATURE_FETCH_FLAGS = ['--fetch-timeout=60000', '--fetch-retries=1'];

// npm audit signatures, tried up to four times (SIGNATURE_RETRY_WAITS_S)
// while the failure is the registry's, and failing the release at once on
// anything else. Its output is captured to be judged, and printed as it was.
function auditSignatures() {
  const transient = new RegExp(TRANSIENT_SIGNATURE_ERRORS, 'm');
  const waits = SIGNATURE_RETRY_WAITS_S;
  for (let attempt = 0; ; attempt++) {
    const r = spawnSync(process.execPath, [NPM_CLI, 'audit', 'signatures', ...SIGNATURE_FETCH_FLAGS], { cwd: REPO_DIR, encoding: 'utf8' });
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    if (r.status === 0) return;
    if (attempt < waits.length && transient.test((r.stdout || '') + '\n' + (r.stderr || ''))) {
      step('the registry request failed, not a signature check; trying again in ' + waits[attempt] + ' s');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waits[attempt] * 1000);
      continue;
    }
    fail('npm audit signatures failed.');
  }
}

const pkg = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8'));
const version = pkg.version;
const tag = 'v' + version;
step('version ' + version + (DRY ? ' (dry run: nothing will be published)' : ''));

if (CI && process.env.GITHUB_ACTIONS !== 'true') fail('--ci is for the Release workflow (.github/workflows/release.yml); run npm run release here.');

// gh as the repo's owner. Without this the active gh account is used, and when
// that is another account the "already exists" check below fails OPEN: a view
// it cannot see reads as "no such release", the build runs for minutes, and
// only the publish fails. So the owner's token is fetched first, and the repo
// must be readable with it before anything else happens. In the workflow, the
// job's own token for this repo.
const OWNER = GH_REPO.split('/')[0];
let ownerToken = CI_TOKEN;
if (!CI) {
  try { ownerToken = run('gh', ['auth', 'token', '--user', OWNER]).trim(); } catch { /* reported just below */ }
}
// The local check is strict because `gh auth token` prints to stdout, and a
// prompt or an error there must never be sent as a token. The workflow's token
// comes straight from Actions, whose format GitHub changes (the job token did
// not fit the strict pattern on the first Release run), so there it only has to
// be one printable word of sane length; gh's own first call below proves it
// works. Neither message includes the token itself; the CI one gives its
// length. That the token is the job's own read-only one, and not a broader
// secret, is held by tests/unit/invariants.test.js.
if (CI) {
  if (!ownerToken) fail('the workflow gave no GH_TOKEN.');
  if (!/^[\x21-\x7e]{20,4096}$/.test(ownerToken)) fail('the workflow\'s GH_TOKEN is not one word of printable characters (' + ownerToken.length + ' characters).');
} else if (!/^[A-Za-z0-9_]{20,255}$/.test(ownerToken)) {
  fail('the GitHub CLI has no token for ' + OWNER + '. Run: gh auth login (as ' + OWNER + ').');
}
const ghEnv = { ...process.env, GH_TOKEN: ownerToken };
try { run('gh', ['repo', 'view', GH_REPO, '--json', 'name'], { env: ghEnv }); } catch { fail((CI ? 'the workflow token' : OWNER + '\'s GitHub CLI token') + ' cannot read ' + GH_REPO + '.'); }

// 1. The source being released is exactly what is on origin/main. The workflow
// checks out without keeping credentials, so it cannot fetch; it asks the API
// for main's head instead.
if (run('git', ['status', '--porcelain']).trim()) fail('the working tree has changes; commit or stash them first.');
const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
if (branch !== 'main') fail('releases are built from main, and this is ' + branch + '.');
const head = run('git', ['rev-parse', 'HEAD']).trim();
let mainHead;
if (CI) {
  mainHead = run('gh', ['api', 'repos/' + GH_REPO + '/commits/main', '--jq', '.sha'], { env: ghEnv }).trim();
} else {
  run('git', ['fetch', '--quiet', 'origin', 'main']);
  mainHead = run('git', ['rev-parse', 'origin/main']).trim();
}
if (head !== mainHead) fail('main is not level with origin/main; pull or push first' + (CI ? ' (main moved after this run started; run it again).' : '.'));

// 2. The version has its own notes, and is not out already.
const changelog = fs.readFileSync(path.join(REPO_DIR, 'CHANGELOG.md'), 'utf8').split(NL);
const headAt = changelog.findIndex((l) => l.startsWith('## ' + version + '  ('));
if (headAt < 0) fail('CHANGELOG.md has no "## ' + version + '  (YYYY-MM-DD)" heading.');
let endAt = changelog.findIndex((l, i) => i > headAt && l.startsWith('## '));
if (endAt < 0) endAt = changelog.length;
const notes = changelog.slice(headAt + 1, endAt).join(NL).trim();
let exists = true;
try { run('gh', ['release', 'view', tag, '--repo', GH_REPO, '--json', 'tagName'], { env: ghEnv }); } catch { exists = false; }
if (exists && DRY) step('warning: release ' + tag + ' already exists; checking and building anyway, since this is a dry run.');
else if (exists) fail('release ' + tag + ' already exists on ' + GH_REPO + '. Raise the version in package.json and CHANGELOG.md.');

// 2a. Real agent turns passed on this exact commit. npm run smoke:signed-in
// needs a signed-in test tenant, so it runs on the operator's machine and
// leaves its result as a commit status (scripts/signed-in-gate.js). Asked
// before minutes of building; a dry run only warns, so main can be checked
// at any time. There is no override: 3.7.40 to 3.7.42 went out without it.
let statuses = [];
let readFailed = false;
try { statuses = signedInGate.readStatuses(head, ghEnv); } catch { readFailed = true; }
if (readFailed) {
  const why = 'could not read the commit statuses of ' + head.slice(0, 7) + ' (the workflow needs statuses: read)';
  if (DRY) step('warning: ' + why + '; a publish would refuse.');
  else fail(why + '.');
} else if (!signedInGate.passed(statuses)) {
  if (DRY) step('warning: ' + signedInGate.refusal(statuses, head));
  else fail(signedInGate.refusal(statuses, head));
} else {
  step(signedInGate.CONTEXT + ' passed on ' + head.slice(0, 7) + ' (' + (signedInGate.latest(statuses).description || 'success') + ')');
}

// 3. Checks, then the build. A stray ELECTRON_RUN_AS_NODE (VS Code sets it)
// makes electron-builder's own Electron calls misbehave, so it is dropped.
step('npm run check');
npm(['run', 'check'], { inherit: true });
step('npm run lint');
npm(['run', 'lint'], { inherit: true });
step('npm test');
npm(['test'], { inherit: true });
// Supply-chain checks, a few seconds each, before minutes of building.
// --omit=dev limits the advisory check to what ships in the installer: the
// build tools' own advisories are fixed by upgrading them on a branch, not by
// blocking every release until then. The signature check covers every
// installed package, build tools included, since a tampered builder could
// alter the installer it writes.
step('npm audit (shipped packages)');
npm(['audit', '--omit=dev', '--audit-level=high'], { inherit: true });
step('npm audit signatures');
auditSignatures();
// The speech-to-text files are not in git, so nothing else checks what goes
// into the installer from vendor\: the same pins the app checks at launch.
step('vendor files');
run(process.execPath, [path.join(REPO_DIR, 'scripts', 'vendor.js'), 'verify'], { inherit: true });
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
step('npm run dist');
fs.rmSync(path.join(REPO_DIR, 'dist'), { recursive: true, force: true });
npm(['run', 'dist'], { inherit: true, env });

// 4. What electron-updater needs, and that it describes this version.
const dist = path.join(REPO_DIR, 'dist');
const exe = 'Microsoft-Dev-Console-Setup-' + version + '.exe';
const files = [exe, exe + '.blockmap', 'latest.yml'].map((f) => path.join(dist, f));
for (const f of files) if (!fs.existsSync(f)) fail('the build did not write ' + path.basename(f) + '.');
const latest = fs.readFileSync(files[2], 'utf8');
if (!latest.includes('version: ' + version) || !latest.includes(exe)) fail('latest.yml does not describe ' + exe + '.');
step('built ' + exe + ' (' + Math.round(fs.statSync(files[0]).size / 1048576) + ' MB)');

// The workflow's build job publishes nothing: its token is read-only. It leaves
// the notes and what was built for the publish job, which runs only when the
// operator ticked Publish, and creates the release at this exact commit.
if (CI) {
  fs.writeFileSync(path.join(dist, 'release-notes.md'), notes + NL);
  fs.writeFileSync(path.join(dist, 'release.json'), JSON.stringify({ version, tag, commit: head, files: files.map((f) => path.basename(f)) }, null, 2) + NL);
  step('built for the publish job: ' + files.map((f) => path.basename(f)).join(', ') + (DRY ? ' (dry run: the publish job will not run)' : ''));
  process.exit(0);
}

if (DRY) {
  step('dry run: would create ' + tag + ' on ' + GH_REPO + ' with ' + files.map((f) => path.basename(f)).join(', '));
  process.exit(0);
}

// 5. Publish. The notes go through a file, so nothing in them is read by a shell.
const notesFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mdc-release-')), 'notes.md');
fs.writeFileSync(notesFile, notes + NL);
step('creating release ' + tag + ' on ' + GH_REPO);
run('gh', ['release', 'create', tag, ...files, '--repo', GH_REPO, '--target', 'main', '--title', 'Microsoft Dev Console ' + version, '--notes-file', notesFile], { inherit: true, env: ghEnv });
fs.rmSync(path.dirname(notesFile), { recursive: true, force: true });
step('done. Installed copies pick it up at their next check (hourly), or from Check for updates.');
