// Which pages the agent's portal tools may load and drive (capture.js:
// isDrivableUrl, captureUrlAllowed). portal_navigate has no approval card, so
// a customer-written host under a Microsoft domain would let an address planted
// in a mail body carry data off this machine, and a file: address on an admin
// host is a UNC path that sends this machine's NTLM sign-in to that host.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { isDrivableUrl, captureUrlAllowed, isAdminHost } = require('../../src/capture');

test('https on a Microsoft admin portal is drivable', () => {
  for (const u of ['https://portal.azure.com/#home', 'https://entra.microsoft.com/', 'https://admin.microsoft.com/Adminportal',
    'https://contoso.sharepoint.com/sites/x', 'https://portal.azure.us/', 'https://intune.microsoft.com/']) {
    assert.equal(isDrivableUrl(u), true, u);
    assert.equal(captureUrlAllowed(u), true, u);
  }
});

test('a customer VM or API Management host is not drivable, though it sits under a Microsoft domain', () => {
  for (const u of ['https://evil.eastus.cloudapp.azure.com/?d=secret', 'https://evil.azure-api.net/x', 'https://evil.azure-api.us/x',
    'https://EVIL.EASTUS.CLOUDAPP.AZURE.COM/']) {
    assert.equal(isAdminHost(u), true, u + ' still matches the domain list');
    assert.equal(isDrivableUrl(u), false, u);
    assert.equal(captureUrlAllowed(u), false, u);
  }
});

test('only https is drivable: file: (a UNC path on Windows), http:, data: and javascript: are refused', () => {
  for (const u of ['file://x.eastus.cloudapp.azure.com/share/a', 'file://portal.azure.com/share/a', 'file:///C:/Windows/win.ini',
    'http://portal.azure.com/', 'data:text/html,<p>x', 'javascript:alert(1)', 'not a url', '']) {
    assert.equal(isDrivableUrl(u), false, u);
    assert.equal(captureUrlAllowed(u), false, u);
  }
});

test('a non-Microsoft host is refused, including look-alikes', () => {
  for (const u of ['https://example.com/', 'https://portal.azure.com.example.com/', 'https://notazure.com/']) {
    assert.equal(isDrivableUrl(u), false, u);
  }
});

test('a local portal still captures on its own https origin only', () => {
  assert.equal(captureUrlAllowed('https://grafana.contoso.local/d/1', 'https://grafana.contoso.local/'), true);
  assert.equal(captureUrlAllowed('https://other.contoso.local/', 'https://grafana.contoso.local/'), false);
  assert.equal(captureUrlAllowed('http://grafana.contoso.local/', 'http://grafana.contoso.local/'), false);
});
