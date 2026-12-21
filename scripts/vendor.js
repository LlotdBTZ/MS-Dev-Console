// The speech-to-text files the installer ships in vendor\whisper (whisper.cpp's
// server and DLLs, the Visual C++ runtime and the model, about 69 MB). They are
// not in git. Their sizes and SHA-256 hashes are: PINS in src/voice-engine.js,
// which the app checks at every launch. This script holds a build to the same
// check (verifyEngineDir, not a copy of it), so neither a local build nor the
// Release workflow can ship files the app would then refuse to run.
//
//   node scripts/vendor.js verify   check vendor\whisper against PINS
//   node scripts/vendor.js fetch    download the files, check them, then put
//                                   them in vendor\whisper
//
// fetch reads one zip from a prerelease on the private repo (VENDOR_TAG),
// through the GitHub CLI's own sign-in, or GH_TOKEN in the Release workflow.
// A prerelease, because installed copies read only the latest full release
// (src/release-feed.js; electron-updater asks for /releases/latest, which
// never names a prerelease), so it is never offered as an update. The zip is
// unpacked into a temporary folder and checked there; vendor\whisper is
// replaced only when every file matches.
'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { verifyEngineDir } = require('../src/voice-engine');

const REPO_DIR = path.resolve(__dirname, '..');
const GH_REPO = 'LlotdBTZ/flightdeck';
const VENDOR_DIR = path.join(REPO_DIR, 'vendor', 'whisper');
const WINDOWS_TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');

// Named for the whisper.cpp build in PINS. Changing PINS means uploading a new
// zip under a new tag and changing this, never replacing the asset in place, so
// an older commit still fetches the files it was built with.
const VENDOR_TAG = 'vendor-whisper-b5130';

// Downloads the zip into a fresh temporary folder, unpacks it there, checks it,
// and only then swaps it in. Windows' own tar (bsdtar, in System32) reads zip
// files; it is named by its full path because Git's GNU tar, which cannot, is
// often earlier on PATH. The workflow and the operator's machine are both
// Windows.
//
// gh downloads as the repo's owner, as scripts/release.js does: the operator has
// several gh accounts, and the active one may not see the private repo. In the
// workflow GH_TOKEN is already the job's token and is used as it is.
function ownerEnv() {
  if (process.env.GH_TOKEN) return process.env;
  const owner = GH_REPO.split('/')[0];
  let token = '';
  try { token = execFileSync('gh', ['auth', 'token', '--user', owner], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } catch { /* reported just below */ }
  if (!/^[A-Za-z0-9_]{20,255}$/.test(token)) throw new Error('the GitHub CLI has no token for ' + owner + '. Run: gh auth login (as ' + owner + ').');
  return { ...process.env, GH_TOKEN: token };
}

async function fetchVendor() {
  const env = ownerEnv();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mdc-vendor-'));
  try {
    execFileSync('gh', ['release', 'download', VENDOR_TAG, '--repo', GH_REPO, '--pattern', VENDOR_TAG + '.zip', '--dir', tmp], { stdio: 'inherit', env });
    const out = path.join(tmp, 'x');
    fs.mkdirSync(out);
    execFileSync(WINDOWS_TAR, ['-xf', path.join(tmp, VENDOR_TAG + '.zip'), '-C', out], { stdio: 'inherit' });
    await verifyEngineDir(path.join(out, 'whisper'));
    fs.rmSync(VENDOR_DIR, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(VENDOR_DIR), { recursive: true });
    fs.cpSync(path.join(out, 'whisper'), VENDOR_DIR, { recursive: true });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main(cmd) {
  if (cmd === 'fetch') await fetchVendor();
  else if (cmd !== 'verify') throw new Error('usage: node scripts/vendor.js verify|fetch');
  const n = await verifyEngineDir(VENDOR_DIR);
  console.log('vendor: vendor\\whisper matches the pins in src/voice-engine.js (' + n + ' files)');
}

if (require.main === module) {
  main(process.argv[2]).catch((err) => {
    console.error('vendor: ' + err.message + (process.argv[2] === 'verify' ? '. Run: node scripts/vendor.js fetch' : ''));
    process.exit(1);
  });
}

module.exports = { VENDOR_TAG, VENDOR_DIR };
