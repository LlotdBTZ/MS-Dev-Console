// Shell detection on macOS and Linux (src/terminals.js detectShellsPosix):
// pwsh from PATH or its package folders, the login shell when it is bash or
// zsh, and a hostile $SHELL starting nothing.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const terminals = require('../../src/terminals');

const exists = (...files) => async (f) => files.includes(f);

test('a Mac with zsh and pwsh from Homebrew', async () => {
  const found = await terminals.detectShellsPosix({
    env: { SHELL: '/bin/zsh', PATH: '/usr/bin:/bin' },
    exists: exists('/bin/zsh', '/opt/homebrew/bin/pwsh'),
  });
  assert.equal(found.powershell.file, '/opt/homebrew/bin/pwsh');
  assert.equal(found.powershell.label, 'PowerShell 7');
  assert.equal(found.bash.file, '/bin/zsh');
  assert.equal(found.bash.label, 'Zsh');
  assert.deepEqual(found.bash.args, ['-l', '-i']);
  assert.equal(found.bash.kind, 'bash');
});

test('pwsh on PATH wins over the package folders; relative PATH entries are ignored', async () => {
  const found = await terminals.detectShellsPosix({
    env: { PATH: '.:bin:/home/a/tools:/usr/bin' },
    exists: exists('/home/a/tools/pwsh', '/usr/bin/pwsh', '/bin/bash'),
  });
  assert.equal(found.powershell.file, '/home/a/tools/pwsh');
  assert.equal(found.bash.label, 'Bash');
});

test('the login shell is used when it is bash or zsh and exists', async () => {
  const found = await terminals.detectShellsPosix({ env: { SHELL: '/usr/local/bin/bash' }, exists: exists('/usr/local/bin/bash', '/bin/zsh') });
  assert.equal(found.bash.file, '/usr/local/bin/bash');
});

test('a $SHELL that is not bash or zsh, or not absolute, is not started', async () => {
  for (const SHELL of ['/usr/bin/fish', 'bash', '/tmp/evil/bash;rm', '']) {
    const found = await terminals.detectShellsPosix({ env: { SHELL }, exists: async (f) => f === '/bin/bash' || f === SHELL });
    assert.equal(found.bash.file, '/bin/bash', 'SHELL=' + SHELL);
  }
});

test('nothing installed: nulls, with words that do not mention Git Bash or WSL', async () => {
  const found = await terminals.detectShellsPosix({ env: { PATH: '/usr/bin' }, exists: async () => false });
  assert.equal(found.powershell, null);
  assert.equal(found.bash, null);
  assert.doesNotMatch(found.noBash + found.noPowerShell, /WSL|Git Bash|PC/);
});

test('a check that throws counts as not there', async () => {
  const found = await terminals.detectShellsPosix({ env: {}, exists: async () => { throw new Error('boom'); } });
  assert.equal(found.bash, null);
});
