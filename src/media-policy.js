// Which pages may use the microphone.
//
// Electron grants every permission when a session has no handler, so without
// a policy any portal page, any site in the Web browser tab, and Chromium's own
// Web Speech (which streams audio to Google) could open the microphone with
// nothing on screen except the Windows taskbar icon. main.js installs handlers
// on every session and asks this function. It is kept pure, with no Electron
// in it, so every branch can be tested directly.
//
// Two kinds of page can get a yes:
//   - the app's own page, only while voice input is switched on, and only for
//     audio. That is the push-to-talk recorder and nothing else.
//   - the remote desktop web clients (AVD and Windows 365), which redirect the
//     local microphone into the session. Their hosts come from the catalog
//     entries marked media: true (see mediaHosts in portals.js).
// Everything else is denied, including anything this code cannot parse.
'use strict';

// A URL the check cannot read is not a URL it has approved, so every parse
// failure comes back as null and null is always a refusal.
function parse(u) {
  if (u instanceof URL) return u;
  if (typeof u !== 'string' || !u) return null;
  try {
    return new URL(u);
  } catch {
    return null;
  }
}

// The app page is compared by host and path only. The query is ignored because
// the popped-out assistant loads the same page with ?view=assistant. Windows
// paths are case-insensitive and Chromium percent-encodes spaces and anything
// else it likes, so both sides are decoded and lowercased before comparing. A
// malformed escape cannot be decoded, and that is a refusal, not a guess.
function fileKey(u) {
  try {
    return (u.hostname || '').toLowerCase() + decodeURIComponent(u.pathname).toLowerCase();
  } catch {
    return null;
  }
}

// appPagePath may be the file URL itself (a URL object or a file: string, as
// url.pathToFileURL gives it) or just its pathname, encoded or already decoded.
// A pathname carries no host, which is right for a page on a local disk.
function appPageKey(appPagePath) {
  if (appPagePath instanceof URL || (typeof appPagePath === 'string' && appPagePath.toLowerCase().startsWith('file:'))) {
    const u = parse(appPagePath);
    return u && u.protocol === 'file:' ? fileKey(u) : null;
  }
  if (typeof appPagePath !== 'string' || !appPagePath.startsWith('/')) return null;
  try {
    return decodeURIComponent(appPagePath).toLowerCase();
  } catch {
    return null;
  }
}

// Returns { allow, host }. host is the lowercase hostname of the requesting
// page, empty for file: pages and for URLs that did not parse; main.js puts it
// on the tab's microphone-blocked mark and in the diagnostic log line.
function decideMedia({ isApp, voiceEnabled, mediaTypes, requestingUrl, appPagePath, allowHosts } = {}) {
  const u = parse(requestingUrl);
  const host = u ? (u.hostname || '').toLowerCase() : '';
  if (!u) return { allow: false, host };

  if (isApp) {
    // Exactly one audio request. A page asking for the camera as well is not
    // the push-to-talk recorder, whatever else it is.
    const audioOnly = Array.isArray(mediaTypes) && mediaTypes.length === 1 && mediaTypes[0] === 'audio';
    if (voiceEnabled !== true || !audioOnly || u.protocol !== 'file:') return { allow: false, host };
    const want = appPageKey(appPagePath);
    const got = fileKey(u);
    return { allow: !!want && got === want, host };
  }

  // Plain http is refused even for an allowed host: anything on the network
  // path could otherwise serve a page that the allow-list trusts.
  if (u.protocol !== 'https:' || !host) return { allow: false, host };
  const list = allowHosts instanceof Set ? Array.from(allowHosts) : Array.isArray(allowHosts) ? allowHosts : [];
  const allowed = list.some((h) => typeof h === 'string' && h.toLowerCase() === host);
  return { allow: allowed, host };
}

module.exports = { decideMedia };
