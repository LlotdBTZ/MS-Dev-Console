// The permission handlers every session gets (src/voice-ipc.js
// mediaPermissionHandlers): screen capture is refused for every page, and the
// microphone still follows the media policy.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { mediaPermissionHandlers } = require('../../src/voice-ipc');

const AVD = 'client.wvd.microsoft.com';
function handlers({ app = false, voice = true } = {}) {
  return mediaPermissionHandlers({
    isApp: () => app,
    voiceEnabled: () => voice,
    appPagePath: 'file:///C:/app/renderer/index.html',
    allowHosts: [AVD],
    trustedHosts: () => [AVD, 'portal.azure.com'],
    onDenied: () => {},
  });
}
const ask = (h, permission, details) => new Promise((resolve) => h.request({}, permission, resolve, details));

test('screen capture (display-capture, Electron 45+) is refused for every page, the remote desktop client included', async () => {
  for (const [opts, url] of [
    [{}, `https://${AVD}/arm/webclient/`],
    [{}, 'https://portal.azure.com/'],
    [{}, 'https://example.org/'],
    [{ app: true }, 'file:///C:/app/renderer/index.html'],
  ]) {
    const h = handlers(opts);
    assert.equal(await ask(h, 'display-capture', { requestingUrl: url, mediaTypes: ['video'] }), false, url);
    assert.equal(h.check({}, 'display-capture', url, { requestingUrl: url }), false, url);
  }
});

test('the microphone still follows the media policy', async () => {
  const h = handlers();
  assert.equal(await ask(h, 'media', { requestingUrl: `https://${AVD}/arm/webclient/`, mediaTypes: ['audio'] }), true, 'remote desktop client');
  assert.equal(await ask(h, 'media', { requestingUrl: 'https://example.org/', mediaTypes: ['audio'] }), false, 'any other site');
});

test('a permission outside the policy keeps Electron\'s default answer', async () => {
  const h = handlers();
  assert.equal(await ask(h, 'fullscreen', { requestingUrl: 'https://portal.azure.com/' }), true);
});
