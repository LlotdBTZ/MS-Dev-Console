// What a macOS or Linux build job of the Release workflow built, checked and
// listed:
//
//   node scripts/release-files.js mac     after npm run dist:mac
//   node scripts/release-files.js linux   after npm run dist:linux
//
// The Windows build is scripts/release.js, which also runs every gate (checks,
// audits, the signed-in test). These jobs run only after that one has passed, so
// they build and list; they never publish and hold no token. This checks that
// the build wrote each kind of file for the version in package.json, that the
// update manifest names this version, and writes dist/release-<platform>.json
// beside them in the job's artifact. The publish job does not read it yet: these
// builds are not published until the open items in the backlog are done.
//
// File names are found by extension, not spelled out: electron-builder names
// the architecture differently for each target (x86_64, amd64, arm64).
'use strict';
const fs = require('fs');
const path = require('path');

const REPO_DIR = path.resolve(__dirname, '..');

// What each platform must have, as [label, matcher]. A file counts only when
// its name carries the version, so a stale file from an earlier build is not
// taken for this one.
const REQUIRED = Object.freeze({
  mac: [['disk image', /\.dmg$/], ['zip', /\.zip$/]],
  linux: [['AppImage', /\.AppImage$/], ['deb package', /\.deb$/]],
});
const MANIFEST = Object.freeze({ mac: 'latest-mac.yml', linux: 'latest-linux.yml' });

// Every file to publish for the platform: the required kinds, their blockmaps,
// and the update manifest. Returns { files } or { error }.
function collect(platform, version, names, manifestText) {
  if (!REQUIRED[platform]) return { error: 'the platform is mac or linux' };
  const carries = (n) => n.includes('-' + version + '-') || n.includes('-' + version + '.');
  const files = [];
  for (const [label, re] of REQUIRED[platform]) {
    const found = names.filter((n) => re.test(n) && carries(n));
    if (!found.length) return { error: 'the build did not write a ' + label + ' for ' + version + '.' };
    files.push(...found);
    files.push(...names.filter((n) => found.some((f) => n === f + '.blockmap')));
  }
  const manifest = MANIFEST[platform];
  if (!names.includes(manifest)) return { error: 'the build did not write ' + manifest + '.' };
  if (!new RegExp('^version: ' + version.replace(/\./g, '\\.') + '\\s*$', 'm').test(manifestText || '')) return { error: manifest + ' does not describe version ' + version + '.' };
  files.push(manifest);
  return { files: [...new Set(files)] };
}

function main(platform) {
  const version = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8')).version;
  const dist = path.join(REPO_DIR, 'dist');
  const names = fs.existsSync(dist) ? fs.readdirSync(dist) : [];
  const manifest = MANIFEST[platform];
  const text = manifest && names.includes(manifest) ? fs.readFileSync(path.join(dist, manifest), 'utf8') : '';
  const r = collect(platform, version, names, text);
  if (r.error) {
    console.error('release-files: ' + r.error);
    process.exit(1);
  }
  // The commit is the one this run was started for, so the list says what it was built from.
  fs.writeFileSync(path.join(dist, 'release-' + platform + '.json'), JSON.stringify({ version, platform, commit: process.env.GITHUB_SHA || null, files: r.files }, null, 2) + '\n');
  console.log('release-files: ' + platform + ' ' + version + ': ' + r.files.join(', '));
}

if (require.main === module) main(process.argv[2]);

module.exports = { collect, REQUIRED, MANIFEST };
