// The auto-updater (electron-updater 6.8.11) pins semver ~7.7.3, and every
// semver 7.x up to 7.8.5 has a ReDoS in range parsing (GHSA-rfgr-cjwv-66j6).
// package.json overrides it to ^7.8.6 for electron-updater only. This checks
// the override took, and that the five functions the updater calls
// (out/AppUpdater.js, out/providers/GitHubProvider.js) still answer the
// questions an update check asks of this app's own version numbers.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const pkg = require('../../package.json');
// The copy electron-updater itself loads, resolved from its own folder.
const updaterDir = path.dirname(require.resolve('electron-updater/package.json'));
const semver = require(require.resolve('semver', { paths: [updaterDir] }));
const semverVersion = require(require.resolve('semver/package.json', { paths: [updaterDir] })).version;

test('electron-updater loads a semver outside the advisory range', () => {
  assert.equal(pkg.overrides && pkg.overrides['electron-updater'] && pkg.overrides['electron-updater'].semver, '^7.8.6');
  const [maj, min, pat] = semverVersion.split('.').map(Number);
  assert.equal(maj, 7, semverVersion);
  assert.ok(min > 8 || (min === 8 && pat >= 6), `semver ${semverVersion} is in GHSA-rfgr-cjwv-66j6's range (7.0.0 - 7.8.5)`);
});

test('the functions an update check uses still answer for this app\'s versions', () => {
  assert.equal(semver.valid('3.7.41'), '3.7.41');
  assert.equal(semver.valid('v3.7.41'), '3.7.41');
  assert.equal(semver.valid('not-a-version'), null);
  assert.equal(semver.gt('3.7.41', '3.7.40'), true);
  assert.equal(semver.gt('3.7.40', '3.7.41'), false);
  assert.equal(semver.lte('3.7.41', '3.7.41'), true);
  assert.equal(semver.prerelease('3.7.41'), null);
  assert.deepEqual(semver.prerelease('3.8.0-beta.1'), ['beta', 1]);
  assert.deepEqual(['3.7.39', '3.7.41', '3.7.40'].sort(semver.rcompare), ['3.7.41', '3.7.40', '3.7.39']);
});

test('the semver the updater loads is a shipped package, not a dev one', () => {
  // The override moved the updater onto the top-level semver, which only dev
  // tools used before; marked dev, it would be left out of the installer and
  // the shipped-package audit, and the updater's require('semver') would fail.
  const lock = require('../../package-lock.json');
  const entry = lock.packages['node_modules/semver'];
  assert.ok(entry, 'no top-level semver in package-lock.json');
  assert.equal(entry.version, semverVersion, 'the updater loads the top-level copy');
  assert.notEqual(entry.dev, true, 'node_modules/semver is marked dev in package-lock.json');
  assert.notEqual(entry.devOptional, true);
});
