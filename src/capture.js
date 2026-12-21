// Deciding whether a portal screenshot is of the page it claims to be.
//
// The bug this module exists for: portal_screenshot used to return a path, a
// portal name, and the url it had just been asked to navigate to. The agent
// never saw the image and never saw the page, so a capture of the wrong blade
// was indistinguishable from a capture of the right one. The url was no help
// either - portal blades are hash routes inside a single page app, so a stale
// or invalid route reports the hash that was REQUESTED while the shell renders
// its default view.
//
// The fix is not to show the model the picture and ask. That is expensive, and
// it is the same model grading its own homework immediately after getting it
// wrong. Instead the caller states what will be on the page BEFORE the capture
// happens, and that claim is tested here, in code. Committing first and being
// checked mechanically is a stronger guarantee than any after-the-fact look,
// and it costs a string comparison instead of an image round trip.
//
// Pure and Electron-free so it can be tested: main.js supplies the webContents.
'use strict';

// Hosts that mean the session bounced to a credential prompt. This is the most
// common wrong capture by a wide margin: the token expired, the portal
// redirected, and the PNG is a picture of a login form with none of the
// tenant's data anywhere on it.
const SIGNIN_HOST = /(^|\.)login\.(microsoftonline\.(com|us)|microsoft\.com|microsoftonline-p\.com)$/i;

// Allowlist of Microsoft admin/login hosts the assistant may drive. Automation
// (navigate/click/type) is refused anywhere else, so it can never act on a
// non-Microsoft site even if a link led there. It lives here rather than in
// main.js so the rule can be tested without Electron. main.js checks pages
// through isDrivableUrl below, which narrows this list to https and leaves out
// the hosts a customer writes, so every portal entry point checks the same rule.
const ADMIN_HOST =
  /(^|\.)(microsoft\.com|microsoftonline\.(com|us)|azure\.(com|us)|office\.com|office365\.us|sharepoint\.(com|us)|sharepoint-mil\.us|powerbi\.com|powerbigov\.us|powerapps\.us|powerautomate\.us|appsplatform\.us|dynamics\.com|cloud\.microsoft|microsoft\.us|apps\.mil|dev\.azure\.com|powerplatform\.microsoft\.(com|us)|azure-api\.(net|us)|windows365\.microsoft\.com)$/i;
function isAdminHost(u) {
  try {
    return ADMIN_HOST.test(new URL(u).hostname);
  } catch {
    return false;
  }
}

// Hosts under a Microsoft admin domain whose pages the customer writes in full:
// API Management gateways and developer portals (azure-api.net, and
// azure-api.us in government) and a virtual machine's public DNS name
// (cloudapp.azure.com). Any Azure customer can stand one up and serve anything
// from it, so ADMIN_HOST matching one says nothing about who wrote the page.
// favorites.js opens a favorite on one in the browse session, and
// isDrivableUrl keeps the agent's portal tools off them.
const CUSTOMER_HOST = /(^|\.)(azure-api\.(net|us)|cloudapp\.azure\.com)$/i;

// May the agent's portal tools (portal_navigate, and snapshot, click, type and
// scroll on the page a tab is showing) act on this address? Only https on a
// Microsoft admin host that is not a customer-written one.
//
// isAdminHost alone is not enough here. It reads only the host, so it took
// file://x.eastus.cloudapp.azure.com/share/a, which Windows opens as a UNC path
// and so sends this machine's NTLM sign-in to whoever runs that host, and it
// took any customer's VM or API gateway, so an address planted in a mail body
// could have portal_navigate (which has no approval card) carry tenant data
// off this machine in its query string and then hand the agent a page an
// attacker wrote as though it were a Microsoft portal.
function isDrivableUrl(url) {
  let u;
  try { u = new URL(String(url)); } catch { return false; }
  return u.protocol === 'https:' && ADMIN_HOST.test(u.hostname) && !CUSTOMER_HOST.test(u.hostname);
}

// Hosts the Azure portal serves blades from inside iframes (React views and
// extension blades under *.portal.azure.net). They are not admin hosts a tab
// or portal_navigate may open, but the blade the operator is working in is
// drawn there, so the portal tools may map and act inside such a frame when
// every frame around it is drivable too (frameUsable, src/portal-frames.js).
// Only https. Microsoft runs these hosts, but onboarded partner extensions
// are hosted there as well, so a frame here may hold partner-written UI: its
// labels are untrusted page text like any other (UNTRUSTED_SOURCE_TOOLS), and
// a click or typing in it is gated like one on the top page. See
// docs/DECISIONS.md (2026-12-17).
const PORTAL_FRAME_HOST = /(^|\.)portal\.azure\.net$/i;

// May the portal tools map and act inside an embedded frame at this address?
// What isDrivableUrl takes, and also an https Azure portal blade frame. Never
// used for the top page or for an address the agent asks to open: those go
// through isDrivableUrl alone.
function isDrivableFrameUrl(url) {
  if (isDrivableUrl(url)) return true;
  let u;
  try { u = new URL(String(url)); } catch { return false; }
  return u.protocol === 'https:' && PORTAL_FRAME_HOST.test(u.hostname);
}

// May portal_screenshot load this url? Only an address isDrivableUrl takes
// (https on a Microsoft admin host no customer writes), or, for an operator's
// local portal, an https address on that portal's own origin (portalUrl),
// which keeps deep links into it working.
//
// portal_screenshot is not a gated tool: it runs with no approval card in every
// attended mode and returns the page's text to the agent. Without this rule a
// url planted in a mail body or a ticket could load a file: path (the shared
// ticket repository sits beside the workspace, and _touchesTicketRepo only
// guards tools that take a path), this machine, or a private or metadata
// address that web_fetch refuses, all inside the tenant's signed-in session.
// https is required even on an admin host because file:, data:, javascript:
// and http: have no business in a screenshot of a signed-in portal.
function captureUrlAllowed(url, portalUrl = null) {
  let u;
  try { u = new URL(String(url)); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  if (isDrivableUrl(u.href)) return true;
  if (!portalUrl) return false;
  try {
    const own = new URL(String(portalUrl));
    return own.protocol === 'https:' && own.origin === u.origin;
  } catch {
    return false;
  }
}

// Below this much text the page had almost certainly not finished rendering.
// A settled Azure blade carries its nav rail and breadcrumbs at minimum.
const MIN_TEXT = 40;

// Wait for the page's own content to stop changing.
//
// waitForLoad resolves on did-stop-loading, which on an Azure portal blade is
// the moment the single page app's shell finished loading, not the moment the
// blade rendered. The fixed 800ms pause that used to follow it was a guess, and
// a guess is wrong often enough to capture spinners and skeleton loaders. Poll
// the text and stop when it holds still.
async function settleText(wc, { quietMs = 400, timeout = 8000, pollMs = 120, now = Date.now, sleep } = {}) {
  const wait = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const started = now();
  let last = null;
  let stableSince = 0;
  while (now() - started < timeout) {
    let text;
    try {
      text = await wc.executeJavaScript('document.body ? document.body.innerText : ""', true);
    } catch {
      // A portal that refuses eval can never settle by this measure. Fall back
      // to the old fixed pause; the caller still has url and title to work from
      // and is told the text was unavailable rather than simply empty.
      await wait(800);
      return { text: '', evalBlocked: true, timedOut: false };
    }
    if (text === last) {
      if (!stableSince) stableSince = now();
      if (now() - stableSince >= quietMs) return { text, evalBlocked: false, timedOut: false };
    } else {
      last = text;
      stableSince = 0;
    }
    await wait(pollMs);
  }
  return { text: last || '', evalBlocked: false, timedOut: true };
}

// Did the capture land on the page the caller said it would?
function verifyCapture({ url, title, text, expect } = {}) {
  const problems = [];
  const hay = ((title || '') + '\n' + (text || '')).toLowerCase();
  let signin = false;
  try { signin = SIGNIN_HOST.test(new URL(String(url)).host); } catch { /* not a url we can judge */ }
  if (signin) problems.push('the portal redirected to a sign-in page, so this is a picture of a login prompt');
  // Only when it is not a sign-in page: a login form is short too, and two
  // problems describing one cause reads as two faults to fix.
  if (!signin && (!text || text.trim().length < MIN_TEXT)) {
    problems.push('the page rendered almost no text, so it had probably not finished loading');
  }
  const wants = (Array.isArray(expect) ? expect : expect ? [expect] : [])
    .map((w) => String(w == null ? '' : w).trim())
    .filter(Boolean);
  for (const w of wants) {
    if (!hay.includes(w.toLowerCase())) problems.push(`the page does not contain "${w}"`);
  }
  return {
    // No assertion means nothing was checked, which is NOT the same as passing.
    // An evidence record built on an unchecked capture must not be able to
    // claim it was verified, so the two are reported separately rather than
    // collapsed into one boolean.
    checked: wants.length > 0,
    verified: wants.length > 0 && problems.length === 0,
    expected: wants,
    problems,
  };
}

// current_page's text, from every frame of the page. Many Azure, Entra and
// Intune blades draw inside iframes, and the top document's innerText alone
// is the portal's header and menus, which says nothing about the blade the
// operator is looking at. The top document keeps at most mainMax characters
// when frames have text of their own, so the menus cannot crowd the blade
// out; each frame's text is added once (a frame repeated in the tree, or a
// frame whose text the top document already shows, adds nothing), and the
// whole is cut at max.
function combineFrameTexts(mainText, frameTexts, { max = 6000, mainMax = 2500 } = {}) {
  const clean = (t) => (typeof t === 'string' ? t.trim() : '');
  const main = clean(mainText);
  const frames = [];
  const seen = new Set([main]);
  for (const t of Array.isArray(frameTexts) ? frameTexts : []) {
    const c = clean(t);
    if (!c || seen.has(c) || main.includes(c)) continue;
    seen.add(c);
    frames.push(c);
  }
  const head = frames.length && main.length > mainMax ? main.slice(0, mainMax) + '\n...[portal page text truncated]' : main;
  let text = [head, ...frames].filter(Boolean).join('\n\n');
  if (text.length > max) text = text.slice(0, max) + '\n...[truncated]';
  return text;
}

module.exports = { combineFrameTexts, SIGNIN_HOST, MIN_TEXT, ADMIN_HOST, CUSTOMER_HOST, isAdminHost, isDrivableUrl, isDrivableFrameUrl, captureUrlAllowed, settleText, verifyCapture };
