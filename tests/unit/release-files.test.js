// The macOS and Linux build jobs' file check (scripts/release-files.js).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { collect } = require('../../scripts/release-files');

const MAC = [
  'Microsoft-Dev-Console-3.8.0-arm64.dmg', 'Microsoft-Dev-Console-3.8.0-arm64.dmg.blockmap',
  'Microsoft-Dev-Console-3.8.0-arm64.zip', 'Microsoft-Dev-Console-3.8.0-arm64.zip.blockmap',
  'latest-mac.yml', 'builder-debug.yml', 'mac-arm64',
];
const LINUX = [
  'Microsoft-Dev-Console-3.8.0-x86_64.AppImage', 'Microsoft-Dev-Console-3.8.0-amd64.deb', 'latest-linux.yml', 'linux-unpacked',
];

test('mac: the dmg and zip, their blockmaps and the manifest, nothing else', () => {
  const r = collect('mac', '3.8.0', MAC, 'version: 3.8.0\nfiles:\n');
  assert.deepEqual(r.files.sort(), MAC.filter((n) => /dmg|zip|latest-mac/.test(n)).sort());
});

test('linux: the AppImage, the deb and the manifest', () => {
  const r = collect('linux', '3.8.0', LINUX, 'version: 3.8.0\n');
  assert.deepEqual(r.files.sort(), ['Microsoft-Dev-Console-3.8.0-amd64.deb', 'Microsoft-Dev-Console-3.8.0-x86_64.AppImage', 'latest-linux.yml']);
});

test('a missing kind, a stale version and a wrong manifest are refused', () => {
  assert.match(collect('mac', '3.8.0', MAC.filter((n) => !n.endsWith('.zip') && !n.endsWith('.zip.blockmap')), 'version: 3.8.0').error, /zip/);
  assert.match(collect('mac', '3.8.1', MAC, 'version: 3.8.1').error, /disk image/);
  assert.match(collect('mac', '3.8.0', MAC, 'version: 3.7.9\n').error, /does not describe/);
  assert.match(collect('mac', '3.8.0', MAC.filter((n) => n !== 'latest-mac.yml'), '').error, /latest-mac\.yml/);
  assert.match(collect('linux', '3.8.0', LINUX.filter((n) => !n.endsWith('.deb')), 'version: 3.8.0').error, /deb/);
});

test('a version is matched exactly: 3.8.0 is not 3.8.01 and the dots are not wildcards', () => {
  assert.match(collect('mac', '3.8.0', MAC, 'version: 3.8.01\n').error, /does not describe/);
  assert.match(collect('mac', '3.8.0', MAC, 'version: 3x8x0\n').error, /does not describe/);
});

test('an unknown platform is refused', () => {
  assert.match(collect('win', '3.8.0', [], '').error, /mac or linux/);
});
