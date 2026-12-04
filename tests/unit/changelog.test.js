// What's new reads the bundled CHANGELOG.md. This fork has no release feed, so
// nothing is fetched (src/changelog.js FEED_URL).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const changelog = require('../../src/changelog');

test('no release feed is configured, and fetching one makes no request', async () => {
  assert.equal(changelog.FEED_URL, null);
  let called = false;
  const got = await changelog.fetchReleases({ get: async () => { called = true; return []; } });
  assert.deepEqual(got, []);
  assert.equal(called, false);
});

test('the bundled CHANGELOG.md parses, newest version first', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', '..', 'CHANGELOG.md'), 'utf8');
  const entries = changelog.parse(text);
  assert.ok(entries.length > 0, 'no entries parsed: is every heading "## <version>  (<YYYY-MM-DD>)"?');
  const pkg = require('../../package.json');
  assert.equal(entries[0].version, pkg.version, 'the top CHANGELOG entry should be the package version');
});
