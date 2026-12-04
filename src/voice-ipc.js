// What main.js decides for push-to-talk voice and for the microphone.
//
// main.js loads Electron, so no test can require it. Every decision it makes
// for voice that does not need Electron lives here instead, where each branch
// is tested directly, and main.js keeps only the wiring: which window, which
// session, which channel. Upstream's media-policy and
// voice-engine tests held main.js to calling these (not in this fork).
//
// Voice does two things, both in the page: it jumps to a portal from the active
// cloud's catalog, and it puts dictated text into the assistant box for the
// operator to read and send. Main's part is to own the talk key in the main
// window, run the local engine, answer three IPC channels, keep the microphone
// policy on every session, and keep a dictated message out of Auto-run.
'use strict';

const { decideMedia } = require('./media-policy');
const { fromWindow } = require('./ipc-guards');
const { buildPrompt } = require('./voice-engine');
const { portalsForCloud } = require('./portals');

// The page sends 16 kHz mono signed 16-bit PCM and stops recording at 15 s.
// 512,000 bytes is 16 s of that: the cap, with room for the decoder running a
// little past it, and nowhere near the size of an arbitrary blob.
const SAMPLE_RATE = 16000;
const MAX_PCM_BYTES = 512000;

// The values state.voice may carry (contract K2).
const ENGINE_STATES = Object.freeze(['off', 'idle', 'starting', 'ready', 'failed']);
const MIC_ACCESS = Object.freeze(['granted', 'denied', 'restricted', 'not-determined', 'unknown']);

// Refusals are fixed text, so the page can word them and so nothing a caller
// sent, least of all audio or a transcript, can end up inside one. They read
// like the engine's own errors: lower case, no full stop.
const REFUSED = Object.freeze({
  sender: 'voice input only works in the Microsoft Dev Console windows',
  off: 'voice input is turned off',
  sampleRate: 'the recording was not 16 kHz audio',
  pcm: 'the recording was not 16-bit PCM audio',
  tooLong: 'the recording was longer than 16 seconds',
  failed: 'the recording could not be transcribed',
  noEngine: 'the voice engine is not available',
});

function attempt(fn) {
  try {
    fn();
  } catch { /* each step stands alone; one fault must not skip the next */ }
}

function errorOf(result) {
  return result && typeof result.error === 'string' && result.error ? result.error : REFUSED.noEngine;
}

// ------------------------------------------------------------ senders

// Whether an IPC event came from one of the given windows. main.js passes the
// main window and the popped-out assistant: the two windows that load the app
// page, and the only ones that record. Portal views and sign-in windows load no
// preload with a bridge (the passkey preload exposes nothing), so they should
// never reach a voice channel at all; this makes
// that a refusal rather than an assumption. Built on fromWindow, so a missing or
// destroyed window matches nothing.
function fromAnyWindow(windows, event) {
  return Array.isArray(windows) && windows.some((w) => fromWindow(w, event));
}

// ------------------------------------------------------------ microphone policy

// Chrome asks before a page may do any of these, and Electron does not ask:
//   - clipboard-read lets a focused page read whatever was copied last, and
//     operators copy client passwords and tokens;
//   - openExternal hands a URL for any registered Windows protocol to the OS,
//     with no prompt and no click needed, so a page could launch search-ms:
//     (Explorer showing a remote share) or an Office app on a remote file;
//   - geolocation tells the page where the operator is.
// The Web browser tab exists to hold any site at all, and a portal view or its
// popup can follow a link off Microsoft's hosts, so each of these is granted
// only to Flightdeck's own page and to https pages on a trusted host
// (trustedHosts in portals.js: the catalog portals, the sign-in hosts, Cloud
// Shell and Bastion, and their subdomains, such as ms.portal.azure.com).
// openExternal is further held to the few schemes the portals really hand off
// to: mail, phone, Teams, Office and the remote desktop clients.
const GUARDED = Object.freeze(['clipboard-read', 'openExternal', 'geolocation']);
const EXTERNAL_SCHEMES = Object.freeze(['mailto:', 'tel:', 'msteams:', 'ms-teams:', 'ms-word:', 'ms-excel:', 'ms-powerpoint:', 'ms-avd:', 'ms-rd:']);

function urlOf(u) {
  if (typeof u !== 'string' || !u) return null;
  try {
    return new URL(u);
  } catch {
    return null;
  }
}

// Whether a page is trusted with the GUARDED permissions. app says the asking
// webContents is one of Flightdeck's own windows; the page must then also be a
// local file, so an app window that somehow shows a web page is judged as that
// page. Any other page must be https on a trusted host or one of its
// subdomains, which a lookalike such as portal.azure.com.evil.example is not.
// Anything that does not parse is a refusal.
function trustedPage(app, details, hosts) {
  const page = urlOf(details && typeof details === 'object' ? details.requestingUrl : null);
  if (!page) return false;
  if (app && page.protocol === 'file:') return true;
  if (page.protocol !== 'https:') return false;
  const host = page.hostname.toLowerCase();
  const list = Array.isArray(hosts) ? hosts : [];
  return list.some((h) => typeof h === 'string' && h !== '' && (host === h.toLowerCase() || host.endsWith('.' + h.toLowerCase())));
}

// Whether an openExternal request names one of EXTERNAL_SCHEMES. Only a
// request carries the target; Electron never checks this permission.
function allowedExternal(details) {
  const target = urlOf(details && typeof details === 'object' ? details.externalURL : null);
  return !!target && EXTERNAL_SCHEMES.includes(target.protocol.toLowerCase());
}

// The two handlers main.js installs on every session.
//
// Electron grants every permission to a session that has no handler, and a
// handler, once installed, answers for every permission. So anything that is
// neither 'media' nor in GUARDED gets exactly the answer Electron gives with
// no handler (shell/browser/electron_permission_manager.cc, as read at v38.8.6
// and not re-read for the move to 45.3.4, where only display-capture is known
// to have changed): a request is granted, and a check is true for everything
// except 'deprecated-sync-clipboard-read'. Granting through the handler has the same
// side effects as the default grant, since both go through the same pending
// request code there. Keeping the rest of that table as it is keeps these
// handlers narrow.
//
// 'display-capture' (capturing the screen, a window or a tab) is refused for
// every page, the app's own included: nothing in Flightdeck captures a screen.
// Until Electron 45 these requests arrived as 'media' with no media types and
// decideMedia refused them for every host but the remote desktop clients. From
// 45 they arrive as 'display-capture', which would otherwise fall through to
// the default grant below and let any portal or browsed site ask to capture
// the screen.
//
// 'media' is decided by decideMedia and GUARDED by trustedPage, both always
// on details.requestingUrl. The check handler's origin argument alternates
// between 'file:///' and the full page URL for the app page, and a bare
// 'file:///' names no page at all, so it is never read.
//
// Electron holds a request open until its callback runs, so the callback runs
// exactly once and before anything else that could throw: a fault in the
// policy is a refusal, and a fault in the blocked-tab mark cannot leave a
// page's getUserMedia waiting forever.
function mediaPermissionHandlers({ isApp, voiceEnabled, appPagePath, allowHosts, trustedHosts, onDenied } = {}) {
  const ownPage = (wc) => {
    try {
      return typeof isApp === 'function' && isApp(wc) === true;
    } catch {
      return false;
    }
  };
  const decide = (app, mediaTypes, details) => {
    const d = details && typeof details === 'object' ? details : {};
    return decideMedia({
      isApp: app,
      voiceEnabled: typeof voiceEnabled === 'function' && voiceEnabled() === true,
      mediaTypes,
      requestingUrl: d.requestingUrl,
      appPagePath,
      allowHosts: typeof allowHosts === 'function' ? allowHosts() : allowHosts,
    });
  };

  // A trusted-host list that throws or is missing trusts no host.
  const guarded = (wc, details) => {
    try {
      return trustedPage(ownPage(wc), details, typeof trustedHosts === 'function' ? trustedHosts() : trustedHosts);
    } catch {
      return false;
    }
  };

  function request(wc, permission, callback, details) {
    if (permission === 'display-capture') {
      callback(false);
      return;
    }
    if (GUARDED.includes(permission)) {
      callback(guarded(wc, details) && (permission !== 'openExternal' || allowedExternal(details)));
      return;
    }
    if (permission !== 'media') {
      callback(true);
      return;
    }
    const app = ownPage(wc);
    let verdict;
    try {
      verdict = decide(app, details && details.mediaTypes, details);
    } catch {
      verdict = { allow: false, host: '' };
    }
    const allow = !!verdict && verdict.allow === true;
    callback(allow);
    // The app page refused (voice off, or not audio alone) is not a tab and
    // has nothing to mark.
    if (allow || app || typeof onDenied !== 'function') return;
    try {
      onDenied(wc, verdict.host);
    } catch { /* the refusal already stands; only the mark is lost */ }
  }

  function check(wc, permission, _origin, details) {
    // So navigator.permissions.query tells an untrusted page no, as well.
    if (permission === 'display-capture') return false;
    if (GUARDED.includes(permission)) return guarded(wc, details);
    if (permission !== 'media') return permission !== 'deprecated-sync-clipboard-read';
    try {
      return decide(ownPage(wc), [details && details.mediaType], details).allow === true;
    } catch {
      return false;
    }
  }

  return { request, check };
}

// A hostname as decideMedia reports it: lowercase letters, digits, dots and
// hyphens, or the brackets and colons of an IPv6 address. Anything else is not
// a host. A URL in particular is refused, because its path and query can carry
// tenant ids and tokens that do not belong in a log or on a tab.
function isHostname(h) {
  if (typeof h !== 'string' || !h || h.length > 253) return false;
  for (let i = 0; i < h.length; i++) {
    const c = h.charCodeAt(i);
    const ok = (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 46 || c === 45 || c === 58 || c === 91 || c === 93;
    if (!ok) return false;
  }
  return true;
}

// What to do when a page that is not Flightdeck's own is refused the
// microphone. The refusal would otherwise break a web meeting or a remote
// desktop with no error anywhere in the page, so it is made visible twice: on
// the tab, as micBlocked (contract K2), and in the diagnostics log. A page can
// ask again and again, so each is written once. The tab's mark changes, and
// state is pushed, only when that tab's blocked host changes; the log gets one
// line per host per launch. rec is the tab record the page belongs to, or null
// for a page in no tab, such as a portal's popup, which is logged but has
// nothing to mark.
function createMicDenials() {
  const logged = new Set();
  return {
    note(rec, host) {
      if (!isHostname(host)) return { push: false, log: false };
      const log = !logged.has(host);
      logged.add(host);
      if (!rec || typeof rec !== 'object' || rec.micBlocked === host) return { push: false, log };
      rec.micBlocked = host;
      return { push: true, log };
    },
  };
}

// ------------------------------------------------------------ the talk key

// Push-to-talk in the main window is Ctrl+Shift+Space, caught in main: main
// sees every key from the window's page and from every portal view, and
// preventDefault keeps the key from reaching either. The page is told only
// 'down', 'up' and 'cancel' (contract K3).
//
// latch.held: 'down' was sent, and neither 'up' nor 'cancel' has been since.
// latch.space: the Space press that sent 'down' has not been released.
//
// A held key repeats keyDown. A repeat must never start a capture or chop one
// in two, so only a fresh press sends 'down', and a second fresh press while
// held sends nothing. Releasing Space, Control or Shift ends the hold. If a
// modifier comes up first, Space is still down and still repeating, and those
// repeats would type spaces into whatever has focus, a portal page included,
// so they stay with push-to-talk until Space itself is released. A fresh Space
// press while that latch is set means the release went to another window: the
// hold is stale, so it is cancelled and the key is left to type as normal.
//
// voiceOn is the saved Voice input switch. While it is not a real true, main
// claims nothing and sends nothing (contract K-KEY): Ctrl+Shift+Space is a
// shortcut in the portals themselves (parameter hints in the Monaco query
// editors, select-all in Excel for the web), and an operator who never turned
// voice on must keep it. The latch is cleared too; turning voice off already
// sent 'cancel' for any hold in progress.
//
// Every result also carries cueHold (contract K-CUE): true when this step set
// the hold, false when it cleared it for any reason, null when the hold did
// not change. main forwards a true or false to the popped-out assistant, which
// then keeps its spoken cues quiet: the popout speaks, the main window records,
// and a cue said during a spoken portal name would be recorded into it.
const PTT_RELEASED = Object.freeze({ held: false, space: false });

function withCueHold(latch, result) {
  const wasHeld = !!(latch && typeof latch === 'object' && latch.held === true);
  const nowHeld = result.latch.held === true;
  return { ...result, cueHold: wasHeld === nowHeld ? null : nowHeld };
}

function talkKey(input, latch, voiceOn) {
  return withCueHold(latch, talkStep(input, latch, voiceOn));
}

function talkStep(input, latch, voiceOn) {
  if (voiceOn !== true) return { handled: false, send: null, latch: PTT_RELEASED };
  const was = latch && typeof latch === 'object' ? { held: latch.held === true, space: latch.space === true } : PTT_RELEASED;
  const i = input && typeof input === 'object' ? input : {};
  const space = i.code === 'Space';
  const repeat = i.isAutoRepeat === true;

  if (i.type === 'keyDown' && space) {
    if (i.control === true && i.shift === true && !i.alt && !i.meta) {
      if (repeat) return { handled: true, send: null, latch: was };
      if (was.held) return { handled: true, send: null, latch: { held: true, space: true } };
      return { handled: true, send: 'down', latch: { held: true, space: true } };
    }
    if (was.space) {
      if (repeat) return { handled: true, send: null, latch: was };
      return { handled: false, send: was.held ? 'cancel' : null, latch: PTT_RELEASED };
    }
    return { handled: false, send: null, latch: was };
  }

  if (i.type === 'keyUp') {
    const control = i.key === 'Control' || i.code === 'ControlLeft' || i.code === 'ControlRight';
    const shift = i.key === 'Shift' || i.code === 'ShiftLeft' || i.code === 'ShiftRight';
    if (was.held && (space || control || shift)) {
      return { handled: true, send: 'up', latch: { held: false, space: was.space && !space } };
    }
    if (space && was.space) return { handled: true, send: null, latch: PTT_RELEASED };
  }

  return { handled: false, send: null, latch: was };
}

// The main window lost focus. A key held at that moment is released where this
// window never sees it, so a hold in progress is cancelled rather than left
// recording until its cap, and the latch starts clean.
function talkBlur(latch) {
  const held = !!(latch && typeof latch === 'object' && latch.held === true);
  return withCueHold(latch, { send: held ? 'cancel' : null, latch: PTT_RELEASED });
}

// Voice input was turned off in settings. setVoiceEnabled sends 'cancel' for
// any hold in progress; the latch must be cleared at the same moment, or the
// popout's cues stay held until the next key happens to clear it.
function talkOff(latch) {
  return withCueHold(latch, { send: 'cancel', latch: PTT_RELEASED });
}

// ------------------------------------------------------------ sending

// Contract K4. A dictated message never runs in Auto-run. The operator reading
// the transcript before pressing Send is the only check that catches a
// mishearing, and Auto-run makes a change with no approval card, so a misheard
// name would reach the tenant unseen. The page applies the same downgrade;
// main applies it again, so a page that forgot, or a message queued and sent
// later, still cannot.
function dictatedMode(mode, dictated) {
  return dictated === true && mode === 'auto' ? 'approve' : mode;
}

// ------------------------------------------------------------ transcription

function isArrayBuffer(v) {
  return Object.prototype.toString.call(v) === '[object ArrayBuffer]';
}

// The recording as a Buffer over exactly its own bytes, without copying, or
// null for anything that is not an ArrayBuffer or a view of one. A typed array
// must never go through Buffer.from(view): that copies element VALUES, one
// byte each, and would turn Int16 samples into noise. A view with an offset
// contributes only its own window of the buffer underneath.
function pcmBytes(pcm) {
  if (isArrayBuffer(pcm)) return Buffer.from(pcm);
  if (ArrayBuffer.isView(pcm) && isArrayBuffer(pcm.buffer)) return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  return null;
}

// Contract K6: why a transcription request is refused, or null. In the
// contract's order: the sender, voice off, the sample rate, then the audio.
function transcribeRefusal(req, { fromApp, voiceEnabled } = {}) {
  if (fromApp !== true) return REFUSED.sender;
  if (voiceEnabled !== true) return REFUSED.off;
  const r = req && typeof req === 'object' ? req : {};
  if (r.sampleRate !== SAMPLE_RATE) return REFUSED.sampleRate;
  const bytes = pcmBytes(r.pcm);
  if (!bytes || bytes.length % 2 !== 0) return REFUSED.pcm;
  if (bytes.length > MAX_PCM_BYTES) return REFUSED.tooLong;
  return null;
}

// Whose words go into the engine's prompt. The prompt biases Whisper toward
// the names this operator is likely to say, so it holds one cloud's portal
// names and, for a tenant profile, that profile's own name and tenant: never
// another tenant's. A kinded profile (Mailboxes, the Playbook and Ticket
// Centers, the Dashboard) belongs to no tenant and to no cloud; its stored
// cloud is a placeholder. It gets the cloud the operator is working in and no
// profile words at all. So does an id that names no profile, rather than a
// guess at whose it was.
function promptTarget(profiles, profileId, activeCloud) {
  const list = Array.isArray(profiles) ? profiles : [];
  const p = typeof profileId === 'string' && profileId ? list.find((x) => x && x.id === profileId) : null;
  if (p && !p.kind) {
    return { cloud: p.cloud || activeCloud, profile: { name: p.name || '', tenant: p.tenant || '' } };
  }
  return { cloud: activeCloud, profile: null };
}

// ------------------------------------------------------------ state

// state.voice (contract K2). The engine's snapshot is passed through only when
// it holds a value the contract names. micAccess is Windows' own microphone
// privacy setting for desktop apps, read only while voice is on: with it off
// the recorder hears silence, and Whisper can turn silence into words. It is
// passed as a function so it is not asked for at all while voice is off.
function voiceView({ enabled, snapshot, micAccess } = {}) {
  const on = enabled === true;
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const state = ENGINE_STATES.includes(snap.state) ? snap.state : 'off';
  const error = typeof snap.error === 'string' && snap.error ? snap.error : null;
  let mic = null;
  if (on) {
    try {
      const value = typeof micAccess === 'function' ? micAccess() : micAccess;
      mic = MIC_ACCESS.includes(value) ? value : 'unknown';
    } catch {
      mic = 'unknown';
    }
  }
  return { enabled: on, state, error, micAccess: mic };
}

// ------------------------------------------------------------ the three channels

// 'voice-set-enabled' (contract K5), the Voice input switch.
//
// On saves the switch and pushes state, so the page shows it at once, then
// checks the engine files and starts the engine. It resolves { ok: true } once
// the engine is ready. It never transcribes a test clip: Whisper turns silence
// into a word (a 0.5 s silent clip came back as " You" after 3.5 s), so a clip
// proves nothing and costs seconds. When the engine cannot start, the switch
// stays on and the reason is in state.voice, so the operator sees why instead
// of a checkbox that quietly unticks itself.
//
// Off saves the switch, stops the engine, and cancels any capture the main
// window has open.
//
// Never rejects: every path resolves { ok: true } or { ok: false, error }.
async function setVoiceEnabled(on, { fromApp, store, engine, pushState, sendPtt } = {}) {
  if (fromApp !== true) return { ok: false, error: REFUSED.sender };
  const push = () => attempt(() => pushState());
  try {
    if (on !== true) {
      store.data.voiceEnabled = false;
      store.save();
      attempt(() => engine && engine.stop());
      attempt(() => sendPtt('cancel'));
      push();
      return { ok: true };
    }
    store.data.voiceEnabled = true;
    store.save();
    push();
    if (!engine) return { ok: false, error: REFUSED.noEngine };
    const verified = await engine.verify();
    if (!verified || verified.ok !== true) {
      push();
      return { ok: false, error: errorOf(verified) };
    }
    // The first file check of a launch hashes the model and can take a
    // noticeable time, and the switch may have been turned off during it. The
    // off call's stop() has already run by then, so starting now would leave
    // the engine running with voice off until the idle stop.
    if (!store.data || store.data.voiceEnabled !== true) {
      push();
      return { ok: false, error: REFUSED.off };
    }
    const started = await engine.ensureStarted();
    push();
    return started && started.ok === true ? { ok: true } : { ok: false, error: errorOf(started) };
  } catch {
    push();
    return { ok: false, error: REFUSED.noEngine };
  }
}

// Windows' microphone privacy setting as the page was last shown it.
// micAccess is read only when state is built, so an operator who fixes the
// setting and comes straight back would otherwise be refused from the stale
// value until something unrelated pushed state. get() is what serializeState
// reads, and it remembers what it returned. refresh() reads the setting again
// and says whether it differs from what the page was last shown; the push that
// follows goes through get() and records the new value.
function createMicAccess(read) {
  let shown = null;
  const now = () => {
    try {
      const v = typeof read === 'function' ? read() : null;
      return MIC_ACCESS.includes(v) ? v : 'unknown';
    } catch {
      return 'unknown';
    }
  };
  return {
    get() {
      shown = now();
      return shown;
    },
    refresh() {
      return now() !== shown;
    },
  };
}

// 'voice-warm': the page is about to record, so the engine starts now and the
// transcription does not also wait for a cold start. Only while voice is on.
// It is also the moment the page is about to rely on micAccess, so the setting
// is read again and state is pushed if it changed (contract K-MIC), whether or
// not the engine can start. Returns whether a start was asked for.
function warmVoice({ fromApp, store, engine, micAccess, pushState } = {}) {
  if (fromApp !== true || !store || !store.data || store.data.voiceEnabled !== true) return false;
  try {
    if (micAccess && micAccess.refresh() === true) pushState();
  } catch { /* a status that cannot be read or pushed must not stop the warm start */ }
  if (!engine) return false;
  try {
    Promise.resolve(engine.ensureStarted()).catch(() => {});
  } catch {
    return false;
  }
  return true;
}

// 'voice-transcribe' (contract K6). Refusals first, and none of them reaches
// the engine. Then the recording goes to the engine with the prompt for the
// bound profile. The answer is rebuilt with only the fields the contract names,
// and a fault anywhere becomes a fixed error: the transcript goes back to the
// page that asked for it and nowhere else, not to a log, not to the console,
// not into an error message.
async function transcribeVoice(req, { fromApp, store, engine } = {}) {
  const voiceEnabled = !!(store && store.data && store.data.voiceEnabled === true);
  const refused = transcribeRefusal(req, { fromApp, voiceEnabled });
  if (refused) return { ok: false, error: refused };
  try {
    const target = promptTarget(store.data.profiles, req.profileId, store.data.activeCloud);
    const prompt = buildPrompt(portalsForCloud(target.cloud), target.profile);
    const r = await engine.transcribe(pcmBytes(req.pcm), { prompt });
    if (r && r.ok === true && typeof r.text === 'string') return { ok: true, text: r.text };
    return { ok: false, error: r && typeof r.error === 'string' && r.error ? r.error : REFUSED.failed };
  } catch {
    return { ok: false, error: REFUSED.failed };
  }
}

module.exports = {
  SAMPLE_RATE,
  MAX_PCM_BYTES,
  ENGINE_STATES,
  MIC_ACCESS,
  REFUSED,
  PTT_RELEASED,
  fromAnyWindow,
  mediaPermissionHandlers,
  isHostname,
  createMicDenials,
  createMicAccess,
  talkKey,
  talkBlur,
  talkOff,
  dictatedMode,
  pcmBytes,
  transcribeRefusal,
  promptTarget,
  voiceView,
  setVoiceEnabled,
  warmVoice,
  transcribeVoice,
};
