// Which new-window requests from a portal page become a tab (src/popup-routing.js).
// The M365 admin center's "All admin centers" list opened Exchange in a loose
// popup window; a link to another admin center should be a tab, while sign-in
// and same-portal popups must stay real windows.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { portalForPopup, isPlainLink } = require('../../src/popup-routing');
const { PORTALS } = require('../../src/portals');

const M365 = 'https://admin.microsoft.com/Adminportal/Home';

test('a link to another admin center opens as that portal', () => {
  const p = portalForPopup('commercial', 'https://admin.exchange.microsoft.com/#/mailboxes', M365);
  assert.equal(p && p.id, 'exchange-admin');
  assert.equal(portalForPopup('commercial', 'https://entra.microsoft.com/', M365).id, 'entra');
});

test('the cloud decides which hosts are portals', () => {
  assert.equal(portalForPopup('gcchigh', 'https://portal.azure.us/', 'https://admin.microsoft.us/').id, 'azure-portal');
  assert.equal(portalForPopup('commercial', 'https://portal.azure.us/', M365), null);
});

test('sign-in, other sites and non-https stay popup windows', () => {
  for (const url of [
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=x',
    'https://contoso.sharepoint.com/sites/a',
    'https://evil.example/',
    'http://admin.exchange.microsoft.com/',
    'javascript:alert(1)',
    'not a url',
    '',
  ]) {
    assert.equal(portalForPopup('commercial', url, M365), null, url);
  }
});

test('a popup to the opener\'s own host stays a window', () => {
  assert.equal(portalForPopup('commercial', 'https://admin.microsoft.com/Print', M365), null);
});

test('a redirect host or a templated portal is never matched by host', () => {
  assert.equal(portalForPopup('commercial', 'https://go.microsoft.com/fwlink/?linkid=1', M365), null);
});

test('a host shared by several portals is ambiguous and left alone', () => {
  assert.equal(portalForPopup('aws', 'https://console.aws.amazon.com/iam/home', 'https://signin.aws.amazon.com/'), null);
});

test('an address that only looks like a portal host is not one', () => {
  for (const url of [
    'https://admin.exchange.microsoft.com@evil.example/',
    'https://admin.exchange.microsoft.com.evil.example/',
    'https://evil.example/admin.exchange.microsoft.com',
  ]) {
    assert.equal(portalForPopup('commercial', url, M365), null, url);
  }
});

test('host case and port do not change the match, a bad opener still routes', () => {
  assert.equal(portalForPopup('commercial', 'https://ADMIN.Exchange.Microsoft.com/x', M365).id, 'exchange-admin');
  assert.equal(portalForPopup('commercial', 'https://entra.microsoft.com/', '').id, 'entra');
  assert.equal(portalForPopup('commercial', 'https://entra.microsoft.com/', 'about:blank').id, 'entra');
});

test('only a plain link is routed; a popup with features or a name is not', () => {
  assert.equal(isPlainLink({ url: 'https://x/', disposition: 'foreground-tab', features: '', frameName: '' }), true);
  assert.equal(isPlainLink({ disposition: 'background-tab' }), true);
  assert.equal(isPlainLink({ disposition: 'new-window', features: 'width=500,height=600' }), false);
  assert.equal(isPlainLink({ disposition: 'foreground-tab', features: 'popup=yes' }), false);
  assert.equal(isPlainLink({ disposition: 'foreground-tab', frameName: 'consent' }), false);
});

// A catalog edit that gives two Microsoft portals one host would quietly send
// links to that host back to popup windows. List the shared hosts here so such
// an edit is a decision, not an accident. AWS and Google Cloud share by design.
test('no Microsoft cloud has two portals on one host', () => {
  for (const cloud of ['commercial', 'gcchigh']) {
    const seen = new Map();
    for (const p of PORTALS[cloud]) {
      if (p.urlTemplate) continue;
      const host = new URL(p.url).hostname.toLowerCase();
      assert.ok(!seen.has(host), `${cloud}: ${p.id} and ${seen.get(host)} share ${host}`);
      seen.set(host, p.id);
    }
  }
});
