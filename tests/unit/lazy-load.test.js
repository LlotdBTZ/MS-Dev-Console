// Heavy dependencies load on first use, not at startup (src/lazy.js).
//
// The startup saving holds only while nothing main.js loads at the top
// requires zod, docx or the MCP SDK eagerly again, which one ordinary-looking
// `const { z } = require('zod')` in any startup module would quietly undo. The
// first test runs in a fresh Node process, since this runner's own module
// cache already holds whatever other tests loaded.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { execFileSync } = require('child_process');

const { lazyModule, lazyValue } = require('../../src/lazy');

const REPO = path.join(__dirname, '..', '..');

test('loading the assistant, subtask and Codex modules loads none of zod, docx or the MCP SDK', () => {
  const script = `
    require('./src/assistant'); require('./src/subtask-run'); require('./src/codex-mcp');
    const heavy = Object.keys(require.cache)
      .filter((k) => /node_modules[\\\\/](zod|docx|@modelcontextprotocol)[\\\\/]|src[\\\\/]docgen\\.js$/.test(k))
      .map((k) => k.split(/node_modules[\\\\/]|src[\\\\/]/).pop().split(/[\\\\/]/)[0]);
    process.stdout.write(JSON.stringify([...new Set(heavy)]));
  `;
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const out = execFileSync(process.execPath, ['-e', script], { cwd: REPO, env, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out), [], 'a startup module loads a heavy dependency eagerly again');
});

test('the lazy zod stand-in builds and checks schemas like zod itself', () => {
  const z = lazyModule(() => require('zod').z);
  const shape = z.object({ name: z.string().min(1), n: z.number().optional() });
  assert.deepEqual(shape.parse({ name: 'contoso' }), { name: 'contoso' });
  assert.throws(() => shape.parse({ name: '' }));
  assert.equal('string' in z, true);
});

test('a lazy value is made once, on first use', () => {
  let made = 0;
  const get = lazyValue(() => { made += 1; return { made }; });
  assert.equal(made, 0);
  assert.equal(get(), get());
  assert.equal(made, 1);
});
