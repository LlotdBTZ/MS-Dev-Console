// Publishes a Microsoft Dev Console release to the operator's private fork on
// GitHub, which is where installed copies look for updates (src/release-feed.js).
//
//   npm run release              build and publish the version in package.json
//   npm run release -- --dry-run  check everything and build, publish nothing
//
// It refuses unless: the working tree is clean, on main, and level with
// origin/main; CHANGELOG.md has a heading for this version (the What's New
// card reads it); no release for this version exists yet; npm run check,
// npm run lint and npm test pass; no package that ships in the installer has
// a high or critical advisory; and every installed package matches what the
// npm registry signed. Then it builds with npm run dist and creates release
// v<version> on LlotdBTZ/flightdeck with the installer, its blockmap and
// latest.yml (what electron-updater reads), and the CHANGELOG section as notes.
//
// Uses the GitHub CLI's own sign-in (gh), as the account that owns the repo:
// its token is read with `gh auth token --user <owner>` and given only to the
// gh calls below, never to the build, so a different active gh account (used
// for other work) cannot make the existence check or the publish go wrong.
'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO_DIR = path.resolve(__dirname, '..');
const GH_REPO = 'LlotdBTZ/flightdeck';
const DRY = process.argv.includes('--dry-run');
const NL = String.fromCharCode(10);

const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: REPO_DIR, encoding: 'utf8', stdio: opts.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'], shell: opts.shell || false, env: opts.env || process.env });
const fail = (why) => { console.error('release: ' + why); process.exit(1); };
const step = (what) => console.log('release: ' + what);

const pkg = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8'));
const version = pkg.version;
const tag = 'v' + version;
step('version ' + version + (DRY ? ' (dry run: nothing will be published)' : ''));

// 1. The source being released is exactly what is on origin/main.
if (run('git', ['status', '--porcelain']).trim()) fail('the working tree has changes; commit or stash them first.');
const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
if (branch !== 'main') fail('releases are built from main, and this is ' + branch + '.');
run('git', ['fetch', '--quiet', 'origin', 'main']);
if (run('git', ['rev-parse', 'HEAD']).trim() !== run('git', ['rev-parse', 'origin/main']).trim()) fail('main is not level with origin/main; pull or push first.');

// 2. The version has its own notes, and is not out already.
const changelog = fs.readFileSync(path.join(REPO_DIR, 'CHANGELOG.md'), 'utf8').split(NL);
const headAt = changelog.findIndex((l) => l.startsWith('## ' + version + '  ('));
if (headAt < 0) fail('CHANGELOG.md has no "## ' + version + '  (YYYY-MM-DD)" heading.');
let endAt = changelog.findIndex((l, i) => i > headAt && l.startsWith('## '));
if (endAt < 0) endAt = changelog.length;
const notes = changelog.slice(headAt + 1, endAt).join(NL).trim();
// gh as the repo's owner. Without this the active gh account is used, and when
// that is another account the "already exists" check below fails OPEN: a view
// it cannot see reads as "no such release", the build runs for minutes, and
// only the publish fails. So the owner's token is fetched first, and the repo
// must be readable with it before anything else happens.
const OWNER = GH_REPO.split('/')[0];
let ownerToken = '';
try { ownerToken = run('gh', ['auth', 'token', '--user', OWNER]).trim(); } catch { /* reported just below */ }
if (!/^[A-Za-z0-9_]{20,255}$/.test(ownerToken)) fail('the GitHub CLI has no token for ' + OWNER + '. Run: gh auth login (as ' + OWNER + ').');
const ghEnv = { ...process.env, GH_TOKEN: ownerToken };
try { run('gh', ['repo', 'view', GH_REPO, '--json', 'name'], { env: ghEnv }); } catch { fail(OWNER + '\'s GitHub CLI token cannot read ' + GH_REPO + '.'); }
let exists = true;
try { run('gh', ['release', 'view', tag, '--repo', GH_REPO, '--json', 'tagName'], { env: ghEnv }); } catch { exists = false; }
if (exists) fail('release ' + tag + ' already exists on ' + GH_REPO + '. Raise the version in package.json and CHANGELOG.md.');

// 3. Checks, then the build. A stray ELECTRON_RUN_AS_NODE (VS Code sets it)
// makes electron-builder's own Electron calls misbehave, so it is dropped.
step('npm run check');
run('npm', ['run', 'check'], { inherit: true, shell: true });
step('npm run lint');
run('npm', ['run', 'lint'], { inherit: true, shell: true });
step('npm test');
run('npm', ['test'], { inherit: true, shell: true });
// Supply-chain checks, a few seconds each, before minutes of building.
// --omit=dev limits the advisory check to what ships in the installer: the
// build tools' own advisories are fixed by upgrading them on a branch, not by
// blocking every release until then. The signature check covers every
// installed package, build tools included, since a tampered builder could
// alter the installer it writes.
step('npm audit (shipped packages)');
run('npm', ['audit', '--omit=dev', '--audit-level=high'], { inherit: true, shell: true });
step('npm audit signatures');
run('npm', ['audit', 'signatures'], { inherit: true, shell: true });
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
step('npm run dist');
fs.rmSync(path.join(REPO_DIR, 'dist'), { recursive: true, force: true });
run('npm', ['run', 'dist'], { inherit: true, shell: true, env });

// 4. What electron-updater needs, and that it describes this version.
const dist = path.join(REPO_DIR, 'dist');
const exe = 'Microsoft-Dev-Console-Setup-' + version + '.exe';
const files = [exe, exe + '.blockmap', 'latest.yml'].map((f) => path.join(dist, f));
for (const f of files) if (!fs.existsSync(f)) fail('the build did not write ' + path.basename(f) + '.');
const latest = fs.readFileSync(files[2], 'utf8');
if (!latest.includes('version: ' + version) || !latest.includes(exe)) fail('latest.yml does not describe ' + exe + '.');
step('built ' + exe + ' (' + Math.round(fs.statSync(files[0]).size / 1048576) + ' MB)');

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
