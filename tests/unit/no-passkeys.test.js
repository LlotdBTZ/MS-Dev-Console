// The passkey preload (src/no-passkeys-preload.js). It runs sandboxed in a
// page, so it is loaded here in a vm context with stand-ins for what the page
// would have: the main-world function it hands to contextBridge is captured
// and run against a fake CredentialsContainer.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'no-passkeys-preload.js'), 'utf8');

// Loads the preload and runs the function it sends to the main world, in a
// context that has a credentials container whose own get and create record
// what reached them. Returns that context and the record.
function loadPage({ bridgeThrows = false } = {}) {
  const reached = [];
  class CredentialsContainer {
    get(options) { reached.push(['get', options]); return Promise.resolve('native-get'); }
    create(options) { reached.push(['create', options]); return Promise.resolve('native-create'); }
  }
  let sent = null;
  const exposed = [];
  const ctx = {
    CredentialsContainer,
    PublicKeyCredential: function PublicKeyCredential() {},
    DOMException: class extends Error { constructor(message, name) { super(message); this.name = name; } },
    Promise,
    require: (name) => {
      assert.equal(name, 'electron', 'a sandboxed preload can require only electron');
      return {
        contextBridge: {
          executeInMainWorld: (script) => {
            if (bridgeThrows) throw new Error('not available');
            sent = script;
          },
          exposeInMainWorld: (...a) => exposed.push(a),
        },
        ipcRenderer: new Proxy({}, { get() { throw new Error('the passkey preload must not touch ipcRenderer'); } }),
      };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  if (sent) vm.runInContext('(' + sent.func.toString() + ')()', ctx);
  ctx.navigator = { credentials: new CredentialsContainer() };
  return { ctx, reached, sent, exposed };
}

test('the preload sends one function to the main world and exposes nothing', () => {
  const { sent, exposed } = loadPage();
  assert.ok(sent && typeof sent.func === 'function');
  assert.deepEqual(exposed, []);
});

test('PublicKeyCredential is gone, so a page reads passkeys as unsupported', () => {
  const { ctx } = loadPage();
  assert.equal(vm.runInContext('typeof PublicKeyCredential', ctx), 'undefined');
});

test('a passkey get or create fails at once with NotAllowedError and never reaches Windows', async () => {
  const { ctx, reached } = loadPage();
  for (const call of ['get', 'create']) {
    await assert.rejects(
      vm.runInContext(`navigator.credentials.${call}({ publicKey: { challenge: new Uint8Array(32) } })`, ctx),
      (err) => err.name === 'NotAllowedError',
    );
  }
  // A conditional (autofill) request carries publicKey too.
  await assert.rejects(
    vm.runInContext("navigator.credentials.get({ mediation: 'conditional', publicKey: {} })", ctx),
    (err) => err.name === 'NotAllowedError',
  );
  assert.deepEqual(reached, []);
});

test('every other credentials request goes through untouched', async () => {
  const { ctx, reached } = loadPage();
  assert.equal(await vm.runInContext('navigator.credentials.get({ password: true })', ctx), 'native-get');
  assert.equal(await vm.runInContext('navigator.credentials.get()', ctx), 'native-get');
  assert.equal(await vm.runInContext('navigator.credentials.create({ password: {} })', ctx), 'native-create');
  assert.deepEqual(reached.map((r) => r[0]), ['get', 'get', 'create']);
});

test('a bridge that cannot run the function leaves the page as it was rather than failing the load', () => {
  const { ctx, sent } = loadPage({ bridgeThrows: true });
  assert.equal(sent, null);
  assert.equal(vm.runInContext('typeof PublicKeyCredential', ctx), 'function');
});
