// Where a new window asked for by a portal page should open: a tab of its own,
// or a real popup window. Pure, so the rules are tested without Electron.
//
// A portal page asks for a new window in two situations that look the same to
// Electron. One is a sign-in or consent popup, which needs a real window: the
// page that opened it waits on the popup through window.opener. The other is a
// plain link to another admin center (the "All admin centers" list in the
// Microsoft 365 admin center, a card that opens Intune from Entra), which the
// operator expects to land in a tab next to the others, not in a loose
// 620x720 window outside the tab bar.
//
// Only the second kind is routed to a tab, and only when the destination is
// unmistakable: an https page on the exact host of ONE portal in this cloud's
// catalog, and not the host of the page that asked. Anything else keeps the
// popup window, so a sign-in host, a SharePoint site, a print preview or a
// same-portal popup behaves as it always has.
'use strict';

const { PORTALS } = require('./portals');

function httpsHost(url) {
  let u;
  try { u = new URL(String(url)); } catch { return ''; }
  return u.protocol === 'https:' && u.hostname ? u.hostname.toLowerCase() : '';
}

// The catalog portal a popup to `url` should open as a tab, or null to leave it
// a window. openerUrl is the page asking. Portals whose address is a template
// (SharePoint admin) or a redirect (go.microsoft.com fwlink) are never matched
// by host: that host would stand for every link on it. A host shared by several
// portals (the AWS and Google Cloud consoles) is ambiguous, so it is left alone
// too; those pages open through their own links, not through this.
function portalForPopup(cloudId, url, openerUrl) {
  const host = httpsHost(url);
  if (!host) return null;
  if (host === httpsHost(openerUrl)) return null;
  const hits = (PORTALS[cloudId] || []).filter((p) => !p.urlTemplate && httpsHost(p.url) === host);
  return hits.length === 1 ? hits[0] : null;
}

// Whether the request is a plain link (an anchor with target=_blank, or a bare
// window.open(url)) and not a popup. A page that wants a popup says so with
// window features (width, height) or a window name it can reach again, and it
// usually waits on the result through window.opener. A tab made here has no
// opener, so those requests stay real windows.
function isPlainLink(details) {
  const d = details || {};
  return !d.features && !d.frameName && d.disposition !== 'new-window';
}

module.exports = { portalForPopup, isPlainLink };
