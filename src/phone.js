// Phone control: the operator starts work in a Claude conversation at the PC,
// turns on the Phone switch, and carries on with the SAME conversation from the
// Claude mobile app (Code tab, Remote Control). Upstream
// documented the design separately; that document is not in this fork.
//
// It rides the Agent SDK's alpha bridge (@anthropic-ai/claude-agent-sdk/bridge):
// createCodeSession opens a Remote Control session on the operator's own
// claude.ai account, fetchRemoteCredentials mints the worker credentials for it
// and attachBridgeSession wires a handle that writes SDK messages to the phone
// and hands back what the phone sends. The bridge is injected, so the tests run
// all of this against a fake one with no network at all.
//
// One link per profile, for that profile's Claude conversation. The agent
// itself never moves: every turn still runs here, through the same run loop,
// the same gate and the same queue. The phone is a second screen and a second
// keyboard on that conversation, nothing more:
//   - a message typed on the phone goes to the page, which sends it exactly as
//     if it had been typed in Flightdeck (deliver), and says it did (ack);
//   - an approval answered on the phone is a click on that card's Approve or
//     Deny, through the same call (answer), so every rule of the mode applies;
//   - an interrupt from the phone is the Stop button (interrupt), and only
//     while the phone is watching a run;
//   - the mode, the model and the effort are Flightdeck's, and the phone is
//     told so when it asks to change them.
//
// Background and scheduled runs share the profile's conversation but are never
// shown on the phone: not live, and not in the history sent when the link
// opens (the transcript marks their turns and the record keeps their time
// spans, see src/assistant.js).
//
// The OAuth access token is read from the account's credentials file at the
// moment it is needed, sent only to BASE, and never kept: not on a link, not
// in a log line, not in anything the page is told. It is not read at all while
// a proxy in the environment would carry it (see proxyApplies).
'use strict';

const realFs = require('fs');
const path = require('path');
const crypto = require('crypto');

// The only place the OAuth access token is ever sent.
const BASE = 'https://api.anthropic.com';
// The scope a claude.ai sign-in needs to open a Remote Control session. A
// sign-in whose file lists scopes without it (an inference-only token) cannot.
const SESSIONS_SCOPE = 'user:sessions:claude_code';
const REQUEST_MS = 20000;
const CONNECT_MS = 10000;
const FLUSH_MS = 3000;
// The bridge closes with these when the worker credentials expired or were
// refused. It closes with 4090 for every failure on its request path (it is
// attached without typed close codes), so a 4090 after the credential's
// recorded expiry is an expiry too. Each gets one renewal; a second close
// within REAUTH_GAP_MS of the last renewal is a loop, not an expiry, and ends
// the link. The credential is also renewed before it runs out, at RENEW_AT of
// its lifetime.
const REAUTH_CLOSE = new Set([401, 4094]);
const EXPIRED_CLOSE = 4090;
const REAUTH_GAP_MS = 60 * 1000;
const RENEW_AT = 0.9;
const RENEW_MIN_MS = 60 * 1000;
const RENEW_MAX_MS = 24 * 60 * 60 * 1000;
// What Flightdeck calls on the alpha bridge and the SDK. tests/unit/phone-sdk.test.js
// checks the installed SDK still has every one of them, so an SDK bump that
// drops one fails npm test instead of shipping.
const BRIDGE_EXPORTS = ['createCodeSession', 'fetchRemoteCredentials', 'attachBridgeSession'];
const SDK_EXPORTS = ['getSessionMessages'];
// Images the existing attachment path passes inline (src/attachments.js), and
// how much of them one phone message may carry.
const IMAGE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGES = 5;
const MAX_MESSAGE_BYTES = 20 * 1024 * 1024;
// Phone messages handed to the page and not yet run, per link. A message that
// waits longer than QUEUED_MS stops counting, so a message removed from the
// queue at the PC cannot lock the phone out for good.
const MAX_QUEUED = 10;
const QUEUED_MS = 30 * 60 * 1000;
// How long the page has to say it took a phone message.
const ACK_MS = 10000;
// Live messages held while the session opens, the history is written or the
// credential is renewed.
const HOLD_MAX = 2000;
// The history sent when a link opens: at most this many entries, cut at an
// operator prompt, written BATCH at a time with the event loop let go between
// batches. MAX_HISTORY also keeps every uuid written well inside the 2000 the
// bridge remembers to recognise its own echoes.
const MAX_HISTORY = 1500;
const BATCH = 200;
// A background run's entries can still land in the session file a moment
// after its query loop has finished.
const BG_GRACE_MS = 2000;
// Message ids handed to the page, so main can tell a message from the phone
// from one typed in Flightdeck. Only the newest few matter.
const ISSUED_MAX = 200;
// Set by the bridge's transport when it is attached without getAuthToken. Never
// left in this process's environment, where every child process would inherit
// the worker credential.
const SESSION_TOKEN_ENV = 'CLAUDE_CODE_SESSION_ACCESS_TOKEN';

const TEXT = {
  notSignedIn: 'This profile\'s Claude account is not signed in. Sign it in under Assistant settings first.',
  unreadable: 'The Claude sign-in for this account could not be read.',
  notSubscription: 'Phone needs a claude.ai subscription sign-in (Pro or Max). This Claude account is signed in another way.',
  noSessionsScope: 'This Claude sign-in cannot open Remote Control sessions. Sign the account in again with your claude.ai login.',
  expired: 'The Claude sign-in for this account has expired. Send a message in this conversation so Claude renews it, then turn Phone on again.',
  proxy: 'Phone does not work through a proxy set in the environment (HTTPS_PROXY or ALL_PROXY).',
  rejected: 'claude.ai did not accept this account\'s sign-in. Sign the account in again, then turn Phone on again.',
  orgRefused: 'claude.ai refused to open a Remote Control session for this account. On a Team or Enterprise plan the organization owner has to allow Remote Control.',
  refused: (status) => `claude.ai refused to open a Remote Control session (${status}).`,
  unreachable: 'claude.ai could not be reached. Check the connection and try again.',
  staleLogin: 'The Claude sign-in is too old for Remote Control. Sign the account in again, then turn Phone on again.',
  untrustedDevice: 'claude.ai asked for a trusted device, which Microsoft Dev Console cannot provide. Phone is not available for this account right now.',
  badBase: 'claude.ai sent back an address Microsoft Dev Console does not connect to, so Phone was not turned on.',
  noConnect: 'The Remote Control connection did not come up. Try again in a moment.',
  noBridge: 'The Claude runtime in this Microsoft Dev Console cannot open Remote Control sessions.',
  noConversation: 'Phone works in a Claude conversation on a profile that still exists.',
  backfillFailed: 'The conversation so far could not be sent to the phone, so Phone was turned back off.',
  failed: 'Phone could not be turned on. The conversation carries on here.',
  sessionLeft: 'The empty session may remain in the Claude app.',
  closed: (code) => `Phone turned off: the connection to claude.ai closed (${code}).`,
  renewFailed: 'Phone turned off: the connection to claude.ai expired and could not be renewed.',
  // To the phone.
  welcome: 'Microsoft Dev Console: this conversation continues here. Approvals are asked here and in Microsoft Dev Console, whichever answers first. The mode and the model stay as set in Microsoft Dev Console.',
  earlier: 'Earlier messages are in Microsoft Dev Console on the PC.',
  cut: (n) => (n === 1 ? 'One earlier message is in Microsoft Dev Console on the PC.' : `${n} earlier messages are in Microsoft Dev Console on the PC.`),
  waiting: (summary) => `Microsoft Dev Console: an answer is waiting in Microsoft Dev Console on the PC${summary ? ': ' + summary : '.'}`,
  notTaken: 'Microsoft Dev Console: this message was not taken, because Microsoft Dev Console has no window open that could take it.',
  tooMany: `Microsoft Dev Console: this message was not taken, because ${MAX_QUEUED} messages from the phone are already waiting there.`,
  skipped: (n) => `Microsoft Dev Console: ${n === 1 ? 'one attachment' : n + ' attachments'} from the phone ${n === 1 ? 'was' : 'were'} not passed on. Microsoft Dev Console passes up to ${MAX_IMAGES} PNG, JPEG, GIF or WebP images, ${MAX_MESSAGE_BYTES / 1024 / 1024} MB in all, per message.`,
  ended: (why) => `Microsoft Dev Console: phone control ended (${why}). Turn Phone on in Microsoft Dev Console to continue here.`,
  noMode: 'Change the mode in Microsoft Dev Console. The phone cannot change it.',
  noModel: 'Change the model in Microsoft Dev Console. The phone cannot change it.',
  noEffort: 'Change the effort in Microsoft Dev Console. The phone cannot change it.',
  noTasks: 'Microsoft Dev Console runs no background tasks in this conversation.',
};

// Why a link ended: the line beside the switch, the line in the chat, and what
// the phone is told.
const ENDS = {
  operator: { reason: '', said: 'Phone off.', phone: 'it was turned off in Microsoft Dev Console' },
  conversation: { reason: 'Phone turned off: this conversation was closed or replaced.', said: 'Phone off: this conversation was closed or replaced.', phone: 'the conversation was closed or replaced in Microsoft Dev Console' },
  engine: { reason: 'Phone turned off: the conversation moved off Claude.', said: 'Phone off: the conversation moved off Claude.', phone: 'the conversation moved off Claude in Microsoft Dev Console' },
  deleted: { reason: '', said: '', phone: 'the profile was deleted in Microsoft Dev Console' },
  signed_out: { reason: 'Phone turned off: the profile was signed out.', said: 'Phone off: the profile was signed out.', phone: 'the profile was signed out in Microsoft Dev Console' },
  account_switched: { reason: 'Phone turned off: the Microsoft account was changed.', said: 'Phone off: the Microsoft account was changed.', phone: 'the Microsoft account was changed in Microsoft Dev Console' },
  account: { reason: 'Phone turned off: the Claude account was changed or signed out.', said: 'Phone off: the Claude account was changed or signed out.', phone: 'the Claude account was changed or signed out in Microsoft Dev Console' },
  quit: { reason: '', said: '', phone: 'Microsoft Dev Console closed' },
};

// A failure the operator is told about, as opposed to a bug.
// code names the refusal for the log: a TEXT key, or for an answer from
// claude.ai the call, its status and its reason token (failureCode), never the
// reason's words, which can quote claude.ai.
class PhoneFailure extends Error {
  constructor(reason, code) {
    super('phone control failure');
    this.name = 'PhoneFailure';
    this.reason = reason;
    this.code = code || Object.keys(TEXT).find((k) => TEXT[k] === reason) || 'other';
  }
}
// The link was turned off while it was still opening.
class LinkGone extends Error {
  constructor() {
    super('link gone');
    this.name = 'LinkGone';
  }
}

// What a Claude account's .credentials.json says about Remote Control, without
// handing the token to anyone: { ok, expired } or { reason }. raw is the file's
// text, or null when there is no file.
function accountStanding(raw, now = Date.now()) {
  if (raw == null) return { reason: TEXT.notSignedIn };
  let data;
  try { data = JSON.parse(raw); } catch { return { reason: TEXT.unreadable }; }
  const o = data && typeof data === 'object' ? data.claudeAiOauth : null;
  if (!o || typeof o !== 'object' || typeof o.accessToken !== 'string' || !o.accessToken) return { reason: TEXT.notSubscription };
  if (Array.isArray(o.scopes) && !o.scopes.includes(SESSIONS_SCOPE)) return { reason: TEXT.noSessionsScope };
  return { ok: true, expired: Number.isFinite(o.expiresAt) && o.expiresAt <= now };
}

// The token itself, for the one call that needs it. { token } or { reason }.
// An expired token is not sent at all: claude.ai would only refuse it, and the
// CLI renews it the next time it runs on this account.
function accessToken(raw, now = Date.now()) {
  const s = accountStanding(raw, now);
  if (!s.ok) return { reason: s.reason };
  if (s.expired) return { reason: TEXT.expired };
  return { token: JSON.parse(raw).claudeAiOauth.accessToken };
}

// Whether the bridge's HTTP client would send a request for `url` to a proxy
// named in the environment. The bridge posts with its bundled axios (1.15.2),
// which takes the proxy from proxy-from-env: for an https address that is
// https_proxy, then all_proxy, each read lower case first, then upper case
// (http_proxy is for http addresses only, and no npm_config_* name is read).
// Such a proxy is used with no CONNECT tunnel, so it would read the
// Authorization header. NO_PROXY keeps a request off it when either of the two
// checks the bundled code makes matches, and only then: proxy-from-env's own
// (noProxyFromEnv) and axios's (noProxyAxios), each written out below exactly
// as the bundle has it, so an entry neither would honour never counts.
function proxyApplies(url, env = process.env) {
  const get = (k) => env[k.toLowerCase()] || env[k.toUpperCase()] || '';
  let u;
  try { u = new URL(url); } catch { return false; }
  const scheme = u.protocol.split(':', 1)[0];
  const port = parseInt(u.port, 10) || { http: 80, https: 443, ws: 80, wss: 443, ftp: 21 }[scheme] || 0;
  if (!(get(scheme + '_proxy') || get('all_proxy'))) return false;
  const host = u.host.replace(/:\d*$/, '');
  if (noProxyFromEnv(host, port, String(get('no_proxy')).toLowerCase())) return false;
  if (noProxyAxios(u.hostname, port, String(env.no_proxy || env.NO_PROXY || '').toLowerCase())) return false;
  return true;
}

// proxy-from-env's shouldProxy, inverted: true when NO_PROXY keeps host off the
// proxy. An entry not starting with '.' or '*' must equal the host; one that
// does (the '*' taken off) must end it; a port, when given, must match.
function noProxyFromEnv(host, port, list) {
  if (!list) return false;
  if (list === '*') return true;
  return !list.split(/[,\s]/).every((r) => {
    if (!r) return true;
    const m = r.match(/^(.+):(\d+)$/);
    let s = m ? m[1] : r;
    const p = m ? parseInt(m[2], 10) : 0;
    if (p && p !== port) return true;
    if (!/^[.*]/.test(s)) return host !== s;
    if (s.charAt(0) === '*') s = s.slice(1);
    return !host.endsWith(s);
  });
}

// axios's own NO_PROXY check: brackets and trailing dots taken off both sides,
// '*' taken off the front, then a leading '.' is a suffix match and anything
// else an exact one (or both loopback, which api.anthropic.com never is).
function noProxyAxios(hostname, port, list) {
  if (!list) return false;
  if (list === '*') return true;
  const strip = (x) => (x && x.charAt(0) === '[' && x.charAt(x.length - 1) === ']' ? x.slice(1, -1) : x || '').replace(/\.+$/, '');
  const host = strip(String(hostname).toLowerCase());
  // An entry's host and port, as the bundle splits them: "[v6]:port", or one
  // colon followed by digits.
  const hostPort = (e) => {
    let t = e;
    if (t.charAt(0) === '[') {
      const close = t.indexOf(']');
      if (close !== -1) {
        const rest = t.slice(close + 1);
        return [t.slice(1, close), rest.charAt(0) === ':' && /^\d+$/.test(rest.slice(1)) ? parseInt(rest.slice(1), 10) : 0];
      }
    }
    let p = 0;
    const first = t.indexOf(':');
    const last = t.lastIndexOf(':');
    if (first !== -1 && first === last && /^\d+$/.test(t.slice(last + 1))) {
      p = parseInt(t.slice(last + 1), 10);
      t = t.slice(0, last);
    }
    return [t, p];
  };
  return list.split(/[\s,]+/).some((entry) => {
    if (!entry) return false;
    let [name, p] = hostPort(entry);
    name = strip(name);
    if (!name) return false;
    if (p && p !== port) return false;
    if (name.charAt(0) === '*') name = name.slice(1);
    if (name.charAt(0) === '.') return host.endsWith(name);
    return host === name;
  });
}

// Where a Claude account keeps its sign-in and its identity, the way the CLI
// works them out from the environment a run gets (env is process.env with the
// account's CLAUDE_CONFIG_DIR over it): the config folder is CLAUDE_CONFIG_DIR,
// or ~/.claude without it; the account record is .config.json in that folder
// when there is one, otherwise .claude.json in CLAUDE_CONFIG_DIR, or in the home
// folder without it.
function accountPaths(env, home, exists = realFs.existsSync) {
  const set = env && typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim() ? env.CLAUDE_CONFIG_DIR : '';
  const configDir = set || path.join(home, '.claude');
  const legacy = path.join(configDir, '.config.json');
  let hasLegacy = false;
  try { hasLegacy = !!exists(legacy); } catch { hasLegacy = false; }
  return { configDir, accountFile: hasLegacy ? legacy : path.join(set || home, '.claude.json') };
}

// The claude.ai account a config folder is signed in as, from its account
// record (oauthAccount.accountUuid). Null when it cannot be read. Never the
// credentials file.
function accountIdentity(raw) {
  try {
    const o = JSON.parse(raw);
    const id = o && o.oauthAccount && o.oauthAccount.accountUuid;
    return typeof id === 'string' && id ? id : null;
  } catch {
    return null;
  }
}

// An error as a log line may hold it: its class and code, never its message,
// which can carry a request, a URL or a header.
function shape(err) {
  if (!err || typeof err !== 'object') return typeof err;
  const name = /^[A-Za-z0-9_]{1,40}$/.test(String(err.name || '')) ? err.name : 'Error';
  const code = err.code != null && /^[A-Za-z0-9_-]{1,40}$/.test(String(err.code)) ? ' ' + err.code : '';
  return name + code;
}

// Text from claude.ai, made fit for the line beside the switch: one line, ASCII,
// short, and with anything that looks like a credential taken out.
function scrub(text, secrets = []) {
  let s = String(text || '');
  for (const secret of secrets) if (secret) s = s.split(secret).join('[removed]');
  s = s.replace(/sk-ant-[A-Za-z0-9_-]+/g, '[removed]').replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[removed]');
  return s.replace(/[^\x20-\x7e]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
}

function createFailure(r, secrets) {
  if (r == null) return TEXT.unreachable;
  if (r.terminal === false) return TEXT.rejected;
  const said = r.detail ? ' claude.ai said: "' + scrub(r.detail, secrets) + '"' : '';
  if (r.status === 403) return TEXT.orgRefused + said;
  return TEXT.refused(Number(r.status) || 'no status') + said;
}

// The same answer as a log code: which call, its status and claude.ai's reason
// token when it is a plain one. Never the detail text.
function failureCode(r, call) {
  if (r == null) return call + ':unreachable';
  if (r.terminal === false) return call + ':rejected';
  const status = Number(r.status) || 'no-status';
  const reason = typeof r.reason === 'string' && /^[a-z_]{1,40}$/.test(r.reason) ? ':' + r.reason : '';
  return call + ':' + status + reason;
}

function credentialsFailure(r) {
  if (r == null) return TEXT.unreachable;
  if (r.terminal === false) return TEXT.rejected;
  if (r.reason === 'session_stale_relogin') return TEXT.staleLogin;
  if (r.reason === 'untrusted_device') return TEXT.untrustedDevice;
  if (r.status === 403) return TEXT.orgRefused;
  return TEXT.refused(Number(r.status) || r.reason || 'no status');
}

// Where the worker credentials may be used: claude.ai's own hosts, over https.
// The OAuth token never goes there, only the worker credential minted for this
// one session, but a mint that points anywhere else is refused all the same.
function allowedBase(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return host === 'anthropic.com' || host.endsWith('.anthropic.com') || host === 'claude.ai' || host.endsWith('.claude.ai');
  } catch {
    return false;
  }
}

function workerCredentials(rc) {
  if (!rc || typeof rc.worker_jwt !== 'string' || !rc.worker_jwt) throw new PhoneFailure(credentialsFailure(rc), failureCode(rc, 'credentials'));
  const base = typeof rc.api_base_url === 'string' && rc.api_base_url ? rc.api_base_url : BASE;
  if (!allowedBase(base)) throw new PhoneFailure(TEXT.badBase);
  return {
    jwt: rc.worker_jwt,
    base,
    epoch: Number.isFinite(rc.worker_epoch) ? rc.worker_epoch : undefined,
    expiresIn: Number.isFinite(rc.expires_in) && rc.expires_in > 0 ? rc.expires_in : 0,
  };
}

// The session's title on claude.ai: "<profile name>: <conversation title>".
function sessionTitle(profileName, title) {
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  return (clean(profileName) || 'Microsoft Dev Console') + ': ' + (clean(title).slice(0, 80) || 'New conversation');
}

// What the phone sent: its text, the images the attachment path can take (at
// most MAX_IMAGES, MAX_MESSAGE_BYTES in all), and how many other attachments
// were left behind.
function phoneContent(msg, now = Date.now()) {
  const content = msg && msg.message && typeof msg.message === 'object' ? msg.message.content : msg ? msg.content : null;
  if (typeof content === 'string') return { text: content.trim(), images: [], skipped: 0 };
  const out = { text: '', images: [], skipped: 0 };
  if (!Array.isArray(content)) return out;
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const texts = [];
  let bytes = 0;
  for (const b of content) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text') {
      if (typeof b.text === 'string' && b.text.trim()) texts.push(b.text.trim());
      continue;
    }
    const src = b.type === 'image' && b.source && typeof b.source === 'object' ? b.source : null;
    const ext = src && src.type === 'base64' ? IMAGE_TYPES[src.media_type] : null;
    const size = ext && typeof src.data === 'string' ? Math.floor((src.data.length * 3) / 4) : 0;
    if (ext && size > 0 && size <= MAX_IMAGE_BYTES && out.images.length < MAX_IMAGES && bytes + size <= MAX_MESSAGE_BYTES) {
      bytes += size;
      out.images.push({ name: `phone-${stamp}-${out.images.length + 1}.${ext}`, base64: src.data, size });
    } else {
      out.skipped++;
    }
  }
  out.text = texts.join('\n\n');
  return out;
}

// A user turn typed in Flightdeck, as the phone shows one. The SDK does not
// echo the prompt back on its stream, so without this the phone would see
// answers to questions it never saw asked.
function userMessage(text) {
  return { type: 'user', uuid: crypto.randomUUID(), parent_tool_use_id: null, message: { role: 'user', content: String(text) } };
}

// A line from Flightdeck itself, in the shape of an assistant message so the
// app draws it. '<synthetic>' is the model name the CLI gives its own lines.
function textMessage(text) {
  return {
    type: 'assistant',
    uuid: crypto.randomUUID(),
    parent_tool_use_id: null,
    message: {
      id: 'msg_flightdeck_' + crypto.randomBytes(8).toString('hex'),
      type: 'message',
      role: 'assistant',
      model: '<synthetic>',
      content: [{ type: 'text', text: String(text) }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  };
}

// Whether a user message holds a tool result (the run's own, never the phone's).
const hasToolResult = (m) => {
  const c = m && m.message && m.message.content;
  return Array.isArray(c) && c.some((b) => b && b.type === 'tool_result');
};
// The text of a user message that is a prompt: string content, or the text
// blocks of content without a tool result. '' for anything else.
function promptText(m) {
  if (!m || m.type !== 'user' || hasToolResult(m)) return '';
  const c = m.message && m.message.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

// Flightdeck's own transcript as phone messages: the history when the SDK
// session behind the conversation cannot be read (a conversation whose session
// was lost, or one that has not run a turn yet), and the part of it before a
// compaction. Callers pass it already without background turns.
function transcriptMessages(messages) {
  const out = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    const text = m && typeof m.text === 'string' ? m.text : '';
    if (!text.trim()) continue;
    out.push(m.role === 'user' ? userMessage(text) : textMessage(text));
  }
  return out;
}

// The transcript entries the phone may see: never a background turn's, and
// with bgTrackedFrom set, only what came at or after it (earlier ones cannot be
// told apart from background ones). earlier says whether anything was left
// out for being earlier. own: the ids of messages the phone on this link typed
// itself; it shows those already, so they are not sent back to it.
function keptTranscript(messages, trackedFrom, own = null) {
  const kept = [];
  let earlier = false;
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || m.bg === true) continue;
    if (own && typeof m.phoneMsg === 'string' && own.has(m.phoneMsg)) continue;
    if (trackedFrom > 0 && !(Number.isFinite(m.ts) && m.ts >= trackedFrom)) { earlier = true; continue; }
    kept.push(m);
  }
  return { kept, earlier };
}

// Background runs' time spans, [start, end]. A span still open (its run going,
// or one that never got to close it) covers everything from its start on: only
// one run is going on a profile at a time, so nothing after it can be another's.
function bgSpansOf(spans) {
  const out = [];
  for (const s of Array.isArray(spans) ? spans : []) {
    if (!Array.isArray(s) || !Number.isFinite(s[0])) continue;
    out.push([s[0], Number.isFinite(s[1]) ? s[1] : Infinity]);
  }
  return out;
}

// Each prompt in the session as the operator typed it. Flightdeck only ever
// adds text IN FRONT of what was typed (the turn note, the active tab, the
// attachment list, a playbook guide or a handover brief), so the stored prompt
// ends with the operator's own text, which is in the transcript. Prompts are
// matched in order; a match puts the operator's text in their place (image
// blocks kept), and a prompt that matches nothing is left out rather than sent
// with Flightdeck's notes in it. Tool results and replies are kept as they are.
//
// The run going now has a prompt the transcript does not hold yet. Its entry
// is named by IDENTITY, never by its words (see _history: the first operator
// prompt the session timestamps at or after the run started), so no older
// prompt with the same words can stand in for it, and no transcript text can
// claim it. run is { index, text, own }:
//   - index >= 0: that entry is the run's prompt, shown as text, or left out
//     when the phone on this link typed it (own), since it shows it already;
//   - index -1: the session does not hold it yet;
//   - index null: the run's start is not known (a caller that did not say), so
//     the entry can only be the session's LAST prompt, one no transcript text
//     claimed, ending with the run's words.
// runMatched says whether the session holds it; runUuid is the entry that
// carries it, when shown.
function operatorPrompts(list, texts, run = null) {
  const out = [];
  let j = 0;
  let last = -1;
  list.forEach((m, i) => { if (promptText(m).trimEnd()) last = i; });
  const runText = run && !run.own && typeof run.text === 'string' ? run.text.trimEnd() : '';
  let runMatched = false;
  let runUuid = null;
  const put = (m, text) => {
    const content = m.message.content;
    const next = Array.isArray(content) ? [...content.filter((b) => b && b.type === 'image'), { type: 'text', text }] : text;
    out.push({ ...m, message: { ...m.message, content: next } });
  };
  list.forEach((m, i) => {
    if (m.type !== 'user' || hasToolResult(m)) { out.push(m); return; }
    const said = promptText(m).trimEnd();
    if (!said) return;
    if (run && Number.isInteger(run.index) && i === run.index) {
      runMatched = true;
      if (runText) { put(m, runText); runUuid = m.uuid; }
      return;
    }
    let k = j;
    while (k < texts.length && !said.endsWith(texts[k])) k++;
    if (k < texts.length) {
      j = k + 1;
      put(m, texts[k]);
      return;
    }
    if (run && run.index === null && runText && i === last && said.endsWith(runText)) {
      runMatched = true;
      put(m, runText);
      runUuid = m.uuid;
    }
  });
  return { messages: out, runMatched, runUuid };
}

// The newest `max` entries, cut forward to an operator prompt so the history
// on the phone starts with a question rather than half a turn. cut is how many
// were left out.
function capHistory(list, max = MAX_HISTORY) {
  if (list.length <= max) return { messages: list, cut: 0 };
  let start = list.length - max;
  while (start < list.length && !promptText(list[start])) start++;
  return { messages: list.slice(start), cut: start };
}

// The text after `more` characters, said instead of shown.
function clipped(text, max) {
  const s = String(text);
  return s.length <= max ? s : s.slice(0, max) + `... (${s.length - max} more characters, open it in Microsoft Dev Console)`;
}
const pretty = (v) => {
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
};

// What a card says, as the plain lines the phone's prompt has room for: what
// the PC card shows, the exact request included, so an Allow on the phone is
// made on the same view as an Approve at the PC.
function cardText(d = {}) {
  const lines = [];
  if (d.heading && d.summary && d.heading !== d.summary) lines.push(String(d.summary));
  if (d.class) lines.push('Class: ' + d.class);
  if (d.ticket) lines.push('Ticket ' + d.ticket + (d.ticketTitle ? ': ' + d.ticketTitle : ''));
  if (d.app) lines.push('Application: ' + d.app + (d.operation ? ', operation ' + d.operation + (d.title ? ' (' + d.title + ')' : '') : ''));
  if (d.method || d.path) lines.push([d.method, d.path].filter(Boolean).join(' '));
  if (d.command) lines.push(String(d.command));
  if (d.mailbox) lines.push('Mailbox: ' + d.mailbox);
  if (Array.isArray(d.to) && d.to.length) lines.push('To: ' + d.to.join(', '));
  if (Array.isArray(d.cc) && d.cc.length) lines.push('Cc: ' + d.cc.join(', '));
  if (d.subject) lines.push('Subject: ' + d.subject);
  if (d.action && d.ref) lines.push((d.action === 'type' ? 'Type into ' : 'Click ') + d.ref + (d.text ? ': ' + d.text : ''));
  if (d.effect) lines.push(String(d.effect));
  if (d.details) lines.push(String(d.details));
  if (d.params && typeof d.params === 'object' && Object.keys(d.params).length) lines.push('Parameters:\n' + clipped(pretty(d.params), 1200));
  if (d.body !== undefined && d.body !== null && d.body !== '') lines.push('Body:\n' + clipped(pretty(d.body), 2000));
  if (d.rollback) lines.push('Rollback: ' + d.rollback);
  if (d.lowrisk && d.lowrisk.note) lines.push(String(d.lowrisk.note));
  return clipped(lines.join('\n'), 4000);
}

// The prompt's title: the card's heading or summary, and for an action that
// moves money or deletes, the class in front where it cannot be missed.
function cardTitle(d = {}, name = '') {
  // Flightdeck's own heading where there is one (it names the application),
  // never the model's sentence in its place; the summary stays the first line
  // of the description.
  const base = String(d.heading || d.summary || 'Approve ' + name);
  const cls = d.class === 'money' || d.class === 'destructive' ? d.class.toUpperCase() + ': ' : '';
  return (cls + base).slice(0, 200);
}

// Whether a card goes to the phone as an approval it can answer. A question and
// a low-risk agreement are not a yes or a no on one tool call, and a Graph
// consent opens a Microsoft sign-in on the PC, so those wait in Flightdeck and
// the phone is told so.
function phoneable(card) {
  const d = (card && card.descriptor) || {};
  const call = card && card.call;
  if (!call || typeof call.toolName !== 'string' || !call.toolName) return false;
  if (d.kind === 'question' || d.kind === 'lowrisk') return false;
  if (/__graph_elevate$/.test(call.toolName)) return false;
  return true;
}

// The installed CLI version, reported to the phone so it can tell what the host
// supports before the first turn. Omitted when it cannot be read.
function cliVersion() {
  try {
    const main = require.resolve('@anthropic-ai/claude-agent-sdk');
    const pkg = JSON.parse(realFs.readFileSync(path.join(path.dirname(main), 'package.json'), 'utf8'));
    return typeof pkg.claudeCodeVersion === 'string' ? pkg.claudeCodeVersion : undefined;
  } catch {
    return undefined;
  }
}

const hasAll = (mod, names) => !!mod && names.every((n) => typeof mod[n] === 'function');
const capped = (promise, ms) => Promise.race([Promise.resolve(promise), new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); })]);
const yieldLoop = () => new Promise((r) => setImmediate(r));

class PhoneControl {
  // loadBridge and loadSdk: the bridge and the SDK modules (dynamic imports in
  // the app, fakes in the tests). locate(profileId) names the profile's Claude
  // conversation cheaply: { conv, configDir, accountFile, engine };
  // conversation(profileId) adds the history: { sessionId, messages, bgSpans,
  // bgTrackedFrom, title, cwd, profileName }. deliver, answer and interrupt are
  // main's: see the notes at the top. env (process.env) is read for proxies and
  // has the bridge's session variable taken out of it; timers and now are for
  // the tests.
  constructor(opts = {}) {
    this._loadBridge = opts.loadBridge;
    this._loadSdk = opts.loadSdk;
    this._locate = typeof opts.locate === 'function' ? opts.locate : () => null;
    this._conversation = typeof opts.conversation === 'function' ? opts.conversation : this._locate;
    this._deliver = typeof opts.deliver === 'function' ? opts.deliver : () => false;
    this._answer = typeof opts.answer === 'function' ? opts.answer : () => ({ error: 'no answer path' });
    this._interrupt = typeof opts.interrupt === 'function' ? opts.interrupt : () => {};
    this._onChange = typeof opts.onChange === 'function' ? opts.onChange : () => {};
    this._log = typeof opts.log === 'function' ? opts.log : () => {};
    this._fs = opts.fs || realFs;
    this._env = opts.env || process.env;
    this._timers = opts.timers || { setTimeout, clearTimeout };
    this._now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    this._connectMs = Number.isFinite(opts.connectMs) ? opts.connectMs : CONNECT_MS;
    this._flushMs = Number.isFinite(opts.flushMs) ? opts.flushMs : FLUSH_MS;
    this._version = 'version' in opts ? opts.version : cliVersion();
    this.links = new Map(); // profileId -> link
    this.reasons = new Map(); // profileId -> why the last link ended or failed
    // profileId -> { conv, background, text, fromPhone } for the run going on
    // that profile, whether or not it is linked: a link turned on mid-run
    // mirrors it from that moment, its prompt included.
    this.runs = new Map();
    // approval id -> { profileId, descriptor, call } for every Claude card still
    // waiting, so a link turned on while one waits sends it too.
    this.cards = new Map();
    this._issued = new Map(); // message id -> profileId
    // profileId -> start of the background run going on it, from the moment
    // run() takes it (see bgRun).
    this.bgActive = new Map();
    this._standing = new Map(); // credentials file -> { key, view }
  }

  // ---- what the page shows ----

  // The switch: 'off', 'connecting' or 'on', and the line to show beside it.
  view(profileId) {
    const link = this.links.get(profileId);
    if (link) return { status: link.status, reason: '', title: link.title };
    return { status: 'off', reason: this.reasons.get(profileId) || '', title: '' };
  }

  // Whether the account behind a conversation can open a Remote Control session
  // at all: { available, why }. Asked on every redraw of the switch, so the
  // file is parsed only when it changed, and the token is not kept.
  check(configDir) {
    if (proxyApplies(BASE, this._env)) return { available: false, why: TEXT.proxy };
    if (!configDir) return { available: false, why: TEXT.notSignedIn };
    const file = path.join(configDir, '.credentials.json');
    let st = null;
    try { st = this._fs.statSync(file); } catch { st = null; }
    const key = st ? st.mtimeMs + ':' + st.size : 'none';
    const hit = this._standing.get(file);
    if (hit && hit.key === key) return hit.view;
    let raw = null;
    if (st) {
      try { raw = this._fs.readFileSync(file, 'utf8'); } catch { raw = ''; }
    }
    const s = accountStanding(raw, this._now());
    const view = s.ok ? { available: true, why: '' } : { available: false, why: s.reason };
    this._standing.set(file, { key, view });
    return view;
  }

  count() {
    return this.links.size;
  }

  // Whether a send carrying this id is a message the phone typed. Ids are not
  // spent when read: a send refused as busy comes back with the same payload.
  fromPhone(profileId, id) {
    return typeof id === 'string' && !!id && this._issued.get(id) === profileId;
  }

  // The page took a phone message (ok), or could not (error, a class name).
  // A message the page does not answer for within ACK_MS is treated as not
  // taken: see _inbound.
  ack(profileId, id, ok, error) {
    const link = this.links.get(profileId);
    if (!link || !link.unacked.has(id)) return;
    this._timers.clearTimeout(link.unacked.get(id));
    link.unacked.delete(id);
    if (ok === true) return;
    this._log('the page could not take a message from the phone: ' + (/^[A-Za-z0-9_]{1,40}$/.test(String(error || '')) ? error : 'Error'));
    this._withdraw(link, id);
    this._notice(link, TEXT.notTaken);
  }

  // ---- turning it on and off ----

  async start(profileId) {
    if (this.links.has(profileId)) return { ok: true };
    const where = this._locate(profileId);
    if (!where || !where.conv) {
      this.reasons.set(profileId, TEXT.noConversation);
      this._changed(profileId, '');
      return { error: TEXT.noConversation };
    }
    const link = {
      profileId,
      conv: where.conv,
      configDir: where.configDir,
      accountFile: where.accountFile || '',
      identity: null,
      idKey: '',
      title: '',
      status: 'connecting',
      renewing: false,
      handle: null,
      sessionId: null,
      hold: [],
      sent: new Map(), // card id -> request id, for cards the phone can answer
      requests: new Map(), // request id -> card id
      answered: new Set(), // card ids the phone answered
      told: new Set(), // card ids the phone was told wait in Flightdeck
      written: new Set(), // every uuid Flightdeck wrote to the phone
      mine: new Set(), // ids of the messages the phone typed on this link
      unacked: new Map(), // message id -> timer, until the page takes it
      queued: new Map(), // message id -> when it went to the page, until it runs
      expiresAt: 0,
      renewTimer: null,
      lastReauth: 0,
      ended: false,
      closing: null,
    };
    this.reasons.delete(profileId);
    this.links.set(profileId, link);
    this._changed(profileId, '');
    try {
      await this._open(link);
    } catch (err) {
      if (err instanceof LinkGone || link.ended) {
        if (link.closing) await link.closing;
        return { error: this.reasons.get(profileId) || 'Phone was turned off.' };
      }
      let reason = err instanceof PhoneFailure ? err.reason : TEXT.failed;
      if (!(err instanceof PhoneFailure)) this._log('turning on failed: ' + shape(err));
      else this._log('turning on refused: ' + err.code);
      // The session was made on claude.ai and the bridge has no call to remove it.
      if (link.sessionId) reason += ' ' + TEXT.sessionLeft;
      await this._fail(link, reason, false);
      return { error: reason };
    }
    if (link.ended) return { error: this.reasons.get(profileId) || 'Phone was turned off.' };
    this._log('on');
    this._changed(profileId, 'Phone on. Continue in the Claude app, Code tab.');
    return { ok: true };
  }

  // End a link. why is a key of ENDS. Resolves once what it still had to send
  // has gone (or FLUSH_MS has passed) and the handle is closed.
  end(profileId, why = 'operator') {
    const link = this.links.get(profileId);
    if (!link) return Promise.resolve();
    return this._finish(link, ENDS[why] || ENDS.operator, why);
  }

  endAll(why = 'quit') {
    return Promise.all([...this.links.keys()].map((id) => this.end(id, why)));
  }

  // Called on every state push: a link whose profile is gone, whose profile
  // moved off Claude (Hand to Codex, the engine picker), whose conversation is
  // no longer the profile's Claude conversation (an account switch, add or
  // removal), whose account was signed out, or whose account folder is now
  // signed in as another claude.ai account, ends.
  observe() {
    for (const [profileId, link] of [...this.links]) {
      let where = null;
      try { where = this._locate(profileId); } catch { where = null; }
      if (!where) { this.end(profileId, 'deleted'); continue; }
      if (where.engine && where.engine !== 'claude') { this.end(profileId, 'engine'); continue; }
      if (where.conv !== link.conv || where.configDir !== link.configDir) { this.end(profileId, 'account'); continue; }
      let present = true;
      try { present = this._fs.existsSync(path.join(link.configDir, '.credentials.json')); } catch { present = true; }
      if (!present) { this.end(profileId, 'account'); continue; }
      // Read again only when the sign-in or the account record changed.
      if (!link.identity) continue;
      const key = this._idKey(link);
      if (key === link.idKey) continue;
      link.idKey = key;
      const now = this._identity(link.accountFile);
      if (now && now !== link.identity) this.end(profileId, 'account');
    }
  }

  // ---- the assistant's run loop and gate (src/assistant.js) ----

  // A background run took the profile (start, ms) or let go of it (null). Told
  // at the very start of run(), before its start window, so the history never
  // shows its entries even before its span reaches the record.
  bgRun(profileId, start) {
    if (Number.isFinite(start)) this.bgActive.set(profileId, start);
    else this.bgActive.delete(profileId);
  }

  // A Claude run started on a profile. info: { conv, background, text,
  // fromPhone, phoneMsg, startedAt }. Background and scheduled runs are never
  // mirrored.
  runStarted(profileId, info = {}) {
    const run = {
      conv: String(info.conv || ''),
      background: info.background === true,
      text: typeof info.text === 'string' ? info.text : '',
      fromPhone: info.fromPhone === true,
      phoneMsg: typeof info.phoneMsg === 'string' ? info.phoneMsg : '',
      // Taken just before the engine starts, so every entry the run writes to
      // the session is stamped at or after it. null when the caller did not say.
      startedAt: Number.isFinite(info.startedAt) ? info.startedAt : null,
    };
    this.runs.set(profileId, run);
    const link = this.links.get(profileId);
    if (!link || run.background) return;
    // A phone message that has started is no longer waiting.
    if (info.phoneMsg) link.queued.delete(String(info.phoneMsg));
    // A foreground run on another conversation of this profile means the one
    // the phone holds was replaced without a word to us.
    if (run.conv !== link.conv) { this.end(profileId, 'conversation'); return; }
    this._op(link, { state: 'running' });
    if (!run.fromPhone && run.text.trim()) this._op(link, { msg: userMessage(run.text), echo: run.text, run });
  }

  // Every SDK message the run loop sees, written as it is.
  runMessage(profileId, msg) {
    const link = this._mirroring(profileId);
    if (link && msg && typeof msg === 'object') this._op(link, { msg });
  }

  // The run ended. error is what Flightdeck's chat says about it, if anything.
  runEnded(profileId, info = {}) {
    const link = this._mirroring(profileId);
    this.runs.delete(profileId);
    if (!link) return;
    if (info.error) this._op(link, { msg: textMessage('Microsoft Dev Console: ' + String(info.error)) });
    this._op(link, { end: true });
  }

  // A card was raised. call is { toolName, input, toolUseId, background } for a
  // tool approval, and absent for a question or a low-risk agreement.
  cardRaised(profileId, engine, id, descriptor, call) {
    if (engine !== 'claude' || (call && call.background === true)) return;
    this.cards.set(id, { profileId, descriptor: descriptor || {}, call: call || null });
    const link = this.links.get(profileId);
    if (link && !this._holding(link)) this._sendCard(link, id);
  }

  // A card was settled, however: a click, the phone, Stop, the run ending, a
  // void. Whatever the phone still shows for it is withdrawn, unless the phone
  // is what answered it.
  cardSettled(id) {
    const card = this.cards.get(id);
    this.cards.delete(id);
    if (!card) return;
    const link = this.links.get(card.profileId);
    if (!link) return;
    const requestId = link.sent.get(id);
    if (requestId) {
      link.sent.delete(id);
      link.requests.delete(requestId);
      if (!link.answered.has(id) && link.handle) this._guard('cancel', () => link.handle.sendControlCancelRequest(requestId));
    }
    link.answered.delete(id);
    link.told.delete(id);
    if (!link.sent.size && !link.told.size && this._mirroring(card.profileId)) this._op(link, { state: 'running' });
  }

  // ---- inside ----

  _changed(profileId, said) {
    try { this._onChange(profileId, said || ''); } catch {}
  }

  _guard(what, fn) {
    try {
      return fn();
    } catch (err) {
      this._log(what + ' failed: ' + shape(err));
      return undefined;
    }
  }

  // The link a run's messages go to, if the run is mirrored.
  _mirroring(profileId) {
    const run = this.runs.get(profileId);
    const link = this.links.get(profileId);
    return run && !run.background && link && !link.ended && run.conv === link.conv ? link : null;
  }

  // The run the history is judged for: the mirrored run going now, or none.
  _judgedRun(link) {
    return this._mirroring(link.profileId) === link ? this.runs.get(link.profileId) || null : null;
  }

  // A run started by a message the phone typed on THIS link.
  _ownPhoneRun(link, run) {
    return !!run && run.fromPhone && !!run.phoneMsg && link.mine.has(run.phoneMsg);
  }

  // While the session opens, the history is written or the credential is
  // renewed, messages wait in link.hold.
  _holding(link) {
    return link.status !== 'on' || link.renewing;
  }

  _live(link) {
    if (link.ended || this.links.get(link.profileId) !== link) throw new LinkGone();
  }

  // Wait out a renewal under way, so the history is not written into a
  // transport being swapped out.
  async _renewed(link) {
    while (link.renewing) {
      await new Promise((r) => setTimeout(r, 50));
      this._live(link);
    }
    this._live(link);
  }

  // Read the token at the moment it is needed. Never stored. Refused before
  // the file is even opened while a proxy in the environment would carry it.
  _token(configDir) {
    if (proxyApplies(BASE, this._env)) throw new PhoneFailure(TEXT.proxy);
    let raw = null;
    try {
      raw = this._fs.readFileSync(path.join(configDir, '.credentials.json'), 'utf8');
    } catch (err) {
      raw = err && err.code === 'ENOENT' ? null : '';
    }
    const t = accessToken(raw, this._now());
    if (!t.token) throw new PhoneFailure(t.reason);
    return t.token;
  }

  _identity(file) {
    if (!file) return null;
    try { return accountIdentity(this._fs.readFileSync(file, 'utf8')); } catch { return null; }
  }

  _idKey(link) {
    const stamp = (f) => { try { const st = this._fs.statSync(f); return st.mtimeMs + ':' + st.size; } catch { return 'none'; } };
    return stamp(path.join(link.configDir, '.credentials.json')) + '|' + stamp(link.accountFile);
  }

  // The bridge sets the worker credential in this process's environment when it
  // is attached without getAuthToken. 0.3.337 (as 0.3.296 and 0.3.335 before it) passes one
  // at both places it attaches, so this finds
  // nothing today; it is here so an SDK that changes that does not hand the
  // credential to every child process.
  _clearSessionEnv() {
    if (Object.prototype.hasOwnProperty.call(this._env, SESSION_TOKEN_ENV)) {
      delete this._env[SESSION_TOKEN_ENV];
      this._log('removed a worker credential the bridge set in the environment');
    }
  }

  async _open(link) {
    const c = this._conversation(link.profileId);
    if (!c || c.conv !== link.conv) throw new PhoneFailure(TEXT.noConversation);
    link.title = sessionTitle(c.profileName, c.title);
    // The folder name only: the whole path names the Windows user and often
    // the client. Never empty, or the bridge sends this process's own folder.
    const cwd = (c.cwd && path.basename(String(c.cwd))) || 'Microsoft Dev Console';
    let bridge;
    let sdk;
    try {
      bridge = await this._loadBridge();
      sdk = await this._loadSdk();
    } catch (err) {
      this._log('bridge load failed: ' + shape(err));
      throw new PhoneFailure(TEXT.noBridge);
    }
    this._live(link);
    if (!hasAll(bridge, BRIDGE_EXPORTS)) throw new PhoneFailure(TEXT.noBridge);
    let token = this._token(link.configDir);
    // Who the account is signed in as, so observe() can tell a different
    // claude.ai user signing in to the same folder. Skipped if unreadable.
    link.identity = this._identity(link.accountFile);
    link.idKey = this._idKey(link);
    let rc;
    try {
      const sid = await bridge.createCodeSession(BASE, token, link.title, REQUEST_MS, ['flightdeck'], undefined, cwd);
      this._live(link);
      if (typeof sid !== 'string' || !sid) throw new PhoneFailure(createFailure(sid, [token]), failureCode(typeof sid === 'string' ? {} : sid, 'create'));
      link.sessionId = sid;
      rc = await bridge.fetchRemoteCredentials(sid, BASE, token, REQUEST_MS);
    } finally {
      token = null;
    }
    this._live(link);
    const creds = workerCredentials(rc);
    rc = null;
    const handle = await bridge.attachBridgeSession(this._attachOptions(link, creds));
    this._clearSessionEnv();
    if (link.ended || this.links.get(link.profileId) !== link) {
      this._guard('close', () => handle.close());
      throw new LinkGone();
    }
    link.handle = handle;
    this._scheduleRenewal(link, creds);
    const until = this._now() + this._connectMs;
    while (!this._guard('connected', () => handle.isConnected())) {
      if (this._now() >= until) throw new PhoneFailure(TEXT.noConnect);
      await new Promise((r) => setTimeout(r, 100));
      this._live(link);
    }
    this._guard('metadata', () => handle.reportMetadata({ cwd }));
    await this._backfill(link, sdk, c);
  }

  _attachOptions(link, creds) {
    return {
      sessionId: link.sessionId,
      ingressToken: creds.jwt,
      apiBaseUrl: creds.base,
      ...(creds.epoch !== undefined ? { epoch: creds.epoch } : {}),
      ...(this._version ? { claudeCodeVersion: this._version } : {}),
      onInboundMessage: (msg) => { this._guard('message', () => this._inbound(link, msg)); },
      // false keeps the prompt with the bridge, which offers it again to a phone
      // that joins later; anything else tells it the response was taken. Only a
      // response that settled a card is taken.
      onPermissionResponse: (res) => (this._guard('permission', () => this._permission(link, res)) === true ? undefined : false),
      // Stop pressed on the phone stops only the run the phone is watching:
      // never a background run, and nothing when nothing is mirrored.
      onInterrupt: () => {
        this._guard('interrupt', () => {
          if (!link.ended && this._mirroring(link.profileId) === link) this._interrupt(link.profileId);
          else this._log('interrupt with nothing mirrored');
        });
      },
      onSetPermissionMode: () => ({ ok: false, error: TEXT.noMode }),
      onSetModel: () => ({ ok: false, error: TEXT.noModel }),
      onSetMaxThinkingTokens: () => ({ ok: false, error: TEXT.noEffort }),
      onStopTask: () => Promise.reject(new Error(TEXT.noTasks)),
      onBackgroundTasks: () => Promise.reject(new Error(TEXT.noTasks)),
      onClose: (code) => { this._guard('close', () => this._closed(link, code)); },
    };
  }

  // The worker credential's expiry, and a renewal before it.
  _scheduleRenewal(link, creds) {
    if (link.renewTimer) this._timers.clearTimeout(link.renewTimer);
    link.renewTimer = null;
    if (!creds.expiresIn) return;
    const now = this._now();
    link.expiresAt = now + creds.expiresIn * 1000;
    link.renewAt = now + Math.floor(creds.expiresIn * 1000 * RENEW_AT);
    this._armRenewal(link);
  }

  // The timer for link.renewAt, kept inside [RENEW_MIN_MS, RENEW_MAX_MS]: never
  // so soon that renewals run back to back, and never so far that setTimeout
  // overflows. A renewal further off than the maximum wakes at the maximum
  // and is set again from there.
  _armRenewal(link) {
    if (link.ended) return;
    const left = link.renewAt - this._now();
    const far = left > RENEW_MAX_MS;
    const delay = far ? RENEW_MAX_MS : Math.max(RENEW_MIN_MS, left);
    const t = this._timers.setTimeout(() => {
      link.renewTimer = null;
      if (far) this._armRenewal(link);
      else this._reauth(link, 'timer');
    }, delay);
    if (t && typeof t.unref === 'function') t.unref();
    link.renewTimer = t;
  }

  _write(link, msg) {
    if (msg && typeof msg.uuid === 'string') link.written.add(msg.uuid);
    link.handle.write(msg);
  }

  // The conversation so far, in order, then whatever the run said while the
  // session was opening, then where things stand now. Written in batches with
  // the event loop let go between them, so a long history does not hold up the
  // run going on or the windows. Live messages wait in link.hold until all of
  // it is written, so the order is kept.
  async _backfill(link, sdk, c) {
    let got;
    try {
      got = await this._history(link, sdk, c);
    } catch (err) {
      if (err instanceof LinkGone) throw err;
      this._log('session history unreadable, using the transcript: ' + shape(err));
      const t = keptTranscript(c.messages, Number(c.bgTrackedFrom) || 0);
      got = { messages: transcriptMessages(t.kept), earlier: t.earlier, run: this._judgedRun(link), runMatched: false };
    }
    this._live(link);
    const { messages, cut } = capHistory(got.messages);
    const lead = got.earlier ? TEXT.earlier : cut ? TEXT.cut(cut) : '';
    const h = link.handle;
    try {
      await this._renewed(link);
      if (lead) this._write(link, textMessage(lead));
      for (let i = 0; i < messages.length; i += BATCH) {
        for (const m of messages.slice(i, i + BATCH)) this._write(link, m);
        await yieldLoop();
        this._live(link);
        // Not into a transport a renewal is swapping out.
        await this._renewed(link);
      }
    } catch (err) {
      if (err instanceof LinkGone) throw err;
      this._log('history write failed: ' + shape(err));
      throw new PhoneFailure(TEXT.backfillFailed);
    }
    try {
      // The prompt of the run _history judged (got.run, the run going when the
      // session was read), when the session does not hold it yet: written now,
      // before what the run said while the link opened. That run object and
      // nothing else, even if it has ended since and another has started: the
      // other's prompt is its own held echo. When the session holds it,
      // _history kept it in place, before its answers (runMatched). The session
      // is a new one on claude.ai, so this holds for a prompt the phone typed on
      // an earlier link too, but never for one the phone typed on this link: it
      // shows that one already.
      // Written means: its entry is in the history as it went out, after the
      // cap. A prompt the cap left out is appended like one not written yet.
      const run = got.run || null;
      const sent = new Set(messages.map((m) => m.uuid));
      let runWritten = !!got.runUuid && sent.has(got.runUuid);
      if (run && run.text.trim() && !runWritten && !this._ownPhoneRun(link, run)) {
        this._write(link, userMessage(run.text));
        runWritten = true;
      }
      const shownRuns = new Set();
      for (const [r, uuid] of got.heldEntries || []) if (sent.has(uuid)) shownRuns.add(r);
      await this._renewed(link);
      link.status = 'on';
      this._write(link, textMessage(TEXT.welcome));
      this._settle(link, { run, runWritten, shownRuns });
    } catch (err) {
      this._log('history write failed: ' + shape(err));
      throw new PhoneFailure(TEXT.backfillFailed);
    }
    this._log('history sent: ' + messages.length + ' messages' + (cut ? ', ' + cut + ' left out' : '') + (got.earlier ? ', earlier ones left out' : ''));
    try {
      await capped(h.flush(), Math.max(this._flushMs, 15000));
    } catch (err) {
      this._log('history flush failed: ' + shape(err));
      throw new PhoneFailure(TEXT.backfillFailed);
    }
    this._live(link);
  }

  // After the history or a renewal: what was held, in order, where things
  // stand, and the cards still waiting. A held prompt echo is skipped only
  // when that very run's prompt was written: the run the history was judged
  // for (ctx.run, by identity) with ctx.runWritten, or a run that came and went
  // while the link opened whose own entry went out (ctx.shownRuns). Every
  // other echo is written: words alike are never a reason to skip one.
  _settle(link, ctx = {}) {
    const h = link.handle;
    const held = link.hold || [];
    link.hold = null;
    for (const op of held) {
      if (op.echo && op.run && ((op.run === ctx.run && ctx.runWritten) || (ctx.shownRuns && ctx.shownRuns.has(op.run)))) continue;
      this._apply(link, op);
    }
    if (this._mirroring(link.profileId)) {
      this._guard('state', () => h.reportState(link.sent.size || link.told.size ? 'requires_action' : 'running'));
    } else {
      this._guard('state', () => { h.sendResult(); h.reportState('idle'); });
    }
    for (const [id, card] of this.cards) if (card.profileId === link.profileId) this._sendCard(link, id);
  }

  // The history for a link: { messages, earlier }. Background turns are never
  // in it; with bgTrackedFrom set, nothing from before it is either (earlier).
  //
  // The SDK session behind the conversation is read from the account's own
  // config folder: getSessionMessages reads only the folder of this process's
  // config, and a profile's account usually has a folder of its own, so the
  // transcript is handed to it through a session store that serves this one
  // file, whole: it walks the parentUuid chain, and a hole would cut off what
  // came before. Background entries are dropped from what it returns, by the
  // time spans the record keeps. The transcript stands in where the session
  // cannot be read or its entries cannot be placed in time, and for the part
  // before a compaction (the chain stops at the compact boundary).
  async _history(link, sdk, c) {
    const id = typeof c.sessionId === 'string' ? c.sessionId : '';
    const usable = !!id && /^[0-9a-f-]{36}$/i.test(id) && !!c.configDir && !!sdk && typeof sdk.getSessionMessages === 'function';
    // The session file FIRST, and only then the background spans and the stamp,
    // from the record as it is now, not as it was when the switch was pressed.
    // A background run saves its span at the very start of run(), before it can
    // write a thing, so every background entry in what was just read has its
    // span on the record read after it. A run that started meanwhile is caught
    // this way, and so is one still in its start window.
    const entries = usable ? await this._sessionEntries(c.configDir, id) : [];
    this._live(link);
    let live = null;
    try { live = this._conversation(link.profileId); } catch { live = null; }
    // The conversation moved while the link opened (the profile was deleted,
    // its Claude account switched) and observe() has not run yet: nothing from
    // the old snapshot is sent; the link ends, saying why.
    if (!live || live.conv !== c.conv) {
      const accountOf = (conv) => String(conv || '').split('|')[1];
      this.end(link.profileId, !live ? 'deleted' : accountOf(live.conv) !== accountOf(c.conv) ? 'account' : 'conversation');
      throw new LinkGone();
    }
    const rec = live;
    const tracked = Number.isFinite(rec.bgTrackedFrom) ? rec.bgTrackedFrom : 0;
    const spans = bgSpansOf(rec.bgSpans);
    // A background run going on the profile now is a span open from its start,
    // whether or not the record already says so.
    if (this.bgActive.has(link.profileId)) spans.push([this.bgActive.get(link.profileId), Infinity]);
    const transcript = keptTranscript(rec.messages, tracked, link.mine);
    // The run going now, judged once, here; _backfill uses this object only.
    const judged = this._judgedRun(link);
    const fallback = () => ({ messages: transcriptMessages(transcript.kept), earlier: transcript.earlier, run: judged, runMatched: false });
    if (!entries.length) return fallback();
    const filtering = spans.length > 0 || tracked > 0;
    const drop = new Set();
    let earlier = transcript.earlier;
    let boundary = null;
    for (const e of entries) {
      if (!e || typeof e !== 'object') continue;
      if (e.type === 'system' && e.subtype === 'compact_boundary') {
        boundary = Date.parse(e.timestamp);
        if (!Number.isFinite(boundary)) return fallback();
        continue;
      }
      if ((e.type !== 'user' && e.type !== 'assistant') || typeof e.uuid !== 'string') continue;
      const t = Date.parse(e.timestamp);
      if (!Number.isFinite(t)) {
        if (filtering) return fallback();
        continue;
      }
      if (spans.some(([a, b]) => t >= a && t <= b + BG_GRACE_MS)) drop.add(e.uuid);
      else if (tracked && t < tracked) { drop.add(e.uuid); earlier = true; }
    }
    const store = { append: async () => {}, load: async (key) => (key && key.subpath ? null : entries) };
    const list = await sdk.getSessionMessages(id, { sessionStore: store });
    const session = (Array.isArray(list) ? list : [])
      .filter((m) => m && (m.type === 'user' || m.type === 'assistant') && m.message && !drop.has(m.uuid))
      .map((m) => ({ type: m.type, uuid: m.uuid, parent_tool_use_id: m.parent_tool_use_id || null, message: m.message }));
    const before = boundary === null ? [] : transcript.kept.filter((m) => Number.isFinite(m.ts) && m.ts < boundary);
    const after = boundary === null ? transcript.kept : transcript.kept.filter((m) => !(Number.isFinite(m.ts) && m.ts < boundary));
    const texts = after.filter((m) => m.role === 'user' && typeof m.text === 'string' && m.text.trim()).map((m) => m.text.trimEnd());
    // The prompt of the run going now is not in the transcript yet (a run saves
    // its turn when it ends). Its session entry is the first operator prompt
    // the session stamps at or after the moment the run started: by identity,
    // so an older prompt with the same words, or a transcript text that never
    // reached the session, can never stand in for it. That entry stays in
    // place, before its answers; one the phone on this link typed is left out,
    // since the phone shows it already.
    //
    // A run's own entry: the first operator prompt stamped at or after that
    // run's start, before the next known run's start, ending with that run's
    // own words. The words are the run's own, never an older prompt's, so a
    // clock stepped back cannot make the previous prompt stand in for it; with
    // no entry like that, the prompt counts as not written yet.
    const raw = new Map(entries.filter((e) => e && typeof e.uuid === 'string').map((e) => [e.uuid, e]));
    const held = [];
    for (const op of link.hold || []) if (op.echo && op.run && op.run !== judged && Number.isFinite(op.run.startedAt) && !held.includes(op.run)) held.push(op.run);
    const known = [...held, ...(judged && Number.isFinite(judged.startedAt) ? [judged] : [])].sort((x, y) => x.startedAt - y.startedAt);
    const entryOf = (run) => {
      const next = known.find((r) => r.startedAt > run.startedAt);
      const words = run.text.trimEnd();
      return session.findIndex((m) => {
        const e = raw.get(m.uuid);
        const said = promptText(m).trimEnd();
        if (!e || e.isMeta || e.isCompactSummary || !said || !words || !said.endsWith(words)) return false;
        const t = Date.parse(e.timestamp);
        return Number.isFinite(t) && t >= run.startedAt && (!next || t < next.startedAt);
      });
    };
    let runEntry = null;
    if (judged && judged.text.trim()) {
      runEntry = { index: null, text: judged.text, own: this._ownPhoneRun(link, judged) };
      if (Number.isFinite(judged.startedAt)) runEntry.index = entryOf(judged);
    }
    // A run that came and went while the link opened (its prompt echo held):
    // its own entry, if the session has one. Whether that entry is written is
    // decided in _backfill, after the cap.
    const heldEntries = new Map();
    for (const r of held) {
      const i = entryOf(r);
      if (i >= 0) heldEntries.set(r, session[i].uuid);
    }
    const { messages: mapped, runMatched, runUuid } = operatorPrompts(session, texts, runEntry);
    if (!mapped.length && !before.length) return fallback();
    return { messages: [...transcriptMessages(before), ...mapped], earlier, run: judged, runMatched, runUuid, heldEntries };
  }

  async _sessionEntries(configDir, sessionId) {
    const fsp = this._fs.promises || realFs.promises;
    const projects = path.join(configDir, 'projects');
    let dirs = [];
    try { dirs = await fsp.readdir(projects); } catch { return []; }
    for (const d of dirs) {
      let raw;
      try { raw = await fsp.readFile(path.join(projects, d, sessionId + '.jsonl'), 'utf8'); } catch { continue; }
      const lines = raw.split(/\r?\n/);
      raw = null;
      const out = [];
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].trim()) {
          try { out.push(JSON.parse(lines[i])); } catch { /* a torn last line */ }
        }
        if (i % BATCH === BATCH - 1) await yieldLoop();
      }
      return out;
    }
    return [];
  }

  _op(link, op) {
    if (link.ended) return;
    if (this._holding(link)) {
      // Only messages wait. Where things stand is reported once the history
      // is in, or the renewal is done, from what is true then.
      if (op.msg && link.hold && link.hold.length < HOLD_MAX) link.hold.push(op);
      return;
    }
    this._apply(link, op);
  }

  // Bridge errors never reach the run: each write is its own try.
  _apply(link, op) {
    const h = link.handle;
    if (!h) return;
    if (op.msg) this._guard('write', () => this._write(link, op.msg));
    else if (op.state) this._guard('state', () => h.reportState(link.sent.size || link.told.size ? 'requires_action' : op.state));
    else if (op.end) this._guard('turn end', () => { h.sendResult(); h.reportState('idle'); });
  }

  // A line from Flightdeck. Outside a run it closes a turn of its own, so the
  // app does not sit on a spinner for a turn that is not coming.
  _notice(link, text) {
    if (link.ended || !link.handle) return;
    this._op(link, { msg: textMessage(text) });
    if (!this._holding(link) && !this._mirroring(link.profileId)) this._apply(link, { end: true });
  }

  _sendCard(link, id) {
    const card = this.cards.get(id);
    if (!card || link.ended || !link.handle || this._holding(link) || link.sent.has(id) || link.told.has(id)) return;
    const d = card.descriptor || {};
    if (!phoneable(card)) {
      link.told.add(id);
      this._guard('card', () => {
        this._write(link, textMessage(TEXT.waiting(String(d.summary || '').replace(/\s+/g, ' ').trim().slice(0, 200))));
        link.handle.reportState('requires_action');
      });
      return;
    }
    const requestId = 'fd-' + crypto.randomUUID();
    link.sent.set(id, requestId);
    link.requests.set(requestId, id);
    const call = card.call;
    const name = call.toolName.replace(/^mcp__[^_]+__/, '');
    this._guard('card', () => {
      link.handle.sendControlRequest({
        type: 'control_request',
        request_id: requestId,
        request: {
          subtype: 'can_use_tool',
          tool_name: call.toolName,
          display_name: name,
          title: cardTitle(d, name),
          description: cardText(d),
          input: call.input && typeof call.input === 'object' ? call.input : {},
          tool_use_id: typeof call.toolUseId === 'string' && call.toolUseId ? call.toolUseId : requestId,
          // A phone Always allow would be a single allow anyway; not offering it
          // keeps the phone from promising what Flightdeck will not do.
          suppress_always_allow_rule: true,
        },
      });
      link.handle.reportState('requires_action');
    });
  }

  // The phone answered a prompt. Allow and Deny are a click on the card's
  // Approve and Deny, through the same call; anything else is not a decision.
  // An edited input or permission update from the phone is ignored: what was
  // on the card is what is approved. true when it settled a card.
  _permission(link, res) {
    const r = res && res.response;
    const requestId = r && r.request_id;
    const cardId = requestId ? link.requests.get(requestId) : undefined;
    if (cardId === undefined || link.ended) return false;
    const verdict = r.subtype === 'error' ? null : r.response;
    const behavior = verdict && verdict.behavior;
    if (behavior !== 'allow' && behavior !== 'deny') return false;
    link.answered.add(cardId);
    let out;
    try { out = this._answer(link.profileId, cardId, behavior === 'allow'); } catch (err) { out = { error: shape(err) }; }
    if (out && out.error) link.answered.delete(cardId);
    this._log('approval answered on the phone: ' + behavior + (out && out.error ? ', no longer waiting' : out && out.refused ? ', refused' : ''));
    return !(out && out.error);
  }

  _withdraw(link, id) {
    this._issued.delete(id);
    link.queued.delete(id);
    const t = link.unacked.get(id);
    if (t) this._timers.clearTimeout(t);
    link.unacked.delete(id);
  }

  _inbound(link, msg) {
    if (link.ended) return;
    // What Flightdeck wrote coming back. The bridge recognises its own echoes
    // only among the newest 2000 uuids it wrote; this set holds them all, for
    // the life of the link. And the phone never sends a tool result.
    if (msg && typeof msg.uuid === 'string' && link.written.has(msg.uuid)) { this._log('dropped an echo of a message Microsoft Dev Console wrote'); return; }
    if (hasToolResult(msg)) { this._log('dropped a tool result arriving as a phone message'); return; }
    const got = phoneContent(msg, this._now());
    if (!got.text && !got.images.length) {
      if (got.skipped) this._notice(link, TEXT.skipped(got.skipped));
      return;
    }
    const now = this._now();
    for (const [qid, at] of link.queued) if (now - at > QUEUED_MS) link.queued.delete(qid);
    if (link.queued.size >= MAX_QUEUED) {
      this._log('message from the phone refused: ' + link.queued.size + ' waiting');
      this._notice(link, TEXT.tooMany);
      return;
    }
    const id = crypto.randomUUID();
    this._issued.set(id, link.profileId);
    while (this._issued.size > ISSUED_MAX) this._issued.delete(this._issued.keys().next().value);
    // Waiting for the page's word from before it is asked, so an answer that
    // comes back at once is not missed.
    link.queued.set(id, now);
    link.mine.add(id);
    const t = this._timers.setTimeout(() => {
      if (!link.unacked.has(id) || link.ended) return;
      link.unacked.delete(id);
      this._log('the page did not say it took a message from the phone');
      this._withdraw(link, id);
      this._notice(link, TEXT.notTaken);
    }, ACK_MS);
    if (t && typeof t.unref === 'function') t.unref();
    link.unacked.set(id, t);
    let taken = false;
    try { taken = this._deliver(link.profileId, { id, text: got.text, attachments: got.images }) === true; } catch { taken = false; }
    this._log('message from the phone: ' + (taken ? 'passed to the page' : 'not taken') + ', ' + got.text.length + ' chars, ' + got.images.length + ' images, ' + got.skipped + ' left out');
    if (!taken) {
      this._withdraw(link, id);
      this._notice(link, TEXT.notTaken);
      return;
    }
    if (got.skipped) this._notice(link, TEXT.skipped(got.skipped));
  }

  _closed(link, code) {
    if (link.ended) return;
    this._log('connection closed: ' + (Number.isFinite(code) ? code : 'no code'));
    // The old transport going down while a renewal swaps it out is the
    // renewal, not a second failure.
    if (link.renewing) return;
    if (REAUTH_CLOSE.has(code) || (code === EXPIRED_CLOSE && link.expiresAt && this._now() >= link.expiresAt)) {
      this._reauth(link, 'close');
      return;
    }
    this._fail(link, TEXT.closed(Number.isFinite(code) ? code : 'no code'), true);
  }

  // Fresh worker credentials, with the token read again (the CLI may have
  // renewed it since), and the same handle moved onto them: one try. Messages
  // are held meanwhile, as while the session opened, and written after. A
  // token that has expired is not sent; the link ends and says so.
  async _reauth(link, why) {
    if (link.renewing || link.ended) return;
    if (why === 'close' && link.lastReauth && this._now() - link.lastReauth < REAUTH_GAP_MS) {
      this._log('renewal refused: closed again right after the last one');
      this._fail(link, TEXT.renewFailed, true);
      return;
    }
    link.renewing = true;
    // One hold for opening and renewing alike: what waits for the history is
    // kept, and written by whichever of the two finishes last.
    if (!link.hold) link.hold = [];
    try {
      const bridge = await this._loadBridge();
      let token = this._token(link.configDir);
      let rc;
      try {
        rc = await bridge.fetchRemoteCredentials(link.sessionId, BASE, token, REQUEST_MS);
      } finally {
        token = null;
      }
      if (link.ended) return;
      const creds = workerCredentials(rc);
      rc = null;
      await link.handle.reconnectTransport({ ingressToken: creds.jwt, apiBaseUrl: creds.base, ...(creds.epoch !== undefined ? { epoch: creds.epoch } : {}) });
      this._clearSessionEnv();
      if (link.ended) return;
      link.lastReauth = this._now();
      this._scheduleRenewal(link, creds);
      link.renewing = false;
      // Still opening: the history is not written yet, and what is held goes
      // out after it, from the open's own settle. Only an open link settles
      // here.
      if (link.status === 'on') this._settle(link);
      this._log('renewed (' + why + ')');
    } catch (err) {
      this._log('renewal failed: ' + shape(err));
      if (!link.ended) {
        const reason = err instanceof PhoneFailure && (err.reason === TEXT.expired || err.reason === TEXT.proxy) ? 'Phone turned off: ' + err.reason : TEXT.renewFailed;
        this._fail(link, reason, true);
      }
    } finally {
      link.renewing = false;
    }
  }

  // The link could not be opened, or was lost: the switch goes back off with
  // the reason, and the conversation carries on here untouched.
  _fail(link, reason, inChat) {
    return this._finish(link, { reason, said: inChat ? reason : '', phone: 'the connection to claude.ai was lost' }, 'failed');
  }

  _finish(link, end, why) {
    if (link.ended) return link.closing || Promise.resolve();
    link.ended = true;
    if (this.links.get(link.profileId) === link) this.links.delete(link.profileId);
    if (end.reason) this.reasons.set(link.profileId, end.reason);
    else this.reasons.delete(link.profileId);
    if (link.renewTimer) this._timers.clearTimeout(link.renewTimer);
    link.renewTimer = null;
    for (const t of link.unacked.values()) this._timers.clearTimeout(t);
    for (const id of [...link.queued.keys(), ...link.unacked.keys()]) this._issued.delete(id);
    link.unacked.clear();
    link.queued.clear();
    const h = link.handle;
    let closing = Promise.resolve();
    if (h) {
      for (const requestId of link.requests.keys()) this._guard('cancel', () => h.sendControlCancelRequest(requestId));
      this._guard('end', () => {
        if (end.phone && why !== 'failed') h.write(textMessage(TEXT.ended(end.phone)));
        h.sendResult();
        h.reportState('idle');
      });
      closing = capped(Promise.resolve().then(() => h.flush()), this._flushMs)
        .catch(() => {})
        .then(() => {
          this._guard('close', () => h.close());
          // The closed handle still holds the worker credential in its closure.
          link.handle = null;
        });
    }
    link.closing = closing;
    link.hold = null;
    link.sent.clear();
    link.requests.clear();
    link.written.clear();
    link.mine.clear();
    this._log('off: ' + why);
    this._changed(link.profileId, end.said);
    return closing;
  }
}

module.exports = {
  PhoneControl,
  BASE,
  SESSIONS_SCOPE,
  BRIDGE_EXPORTS,
  SDK_EXPORTS,
  TEXT,
  ENDS,
  MAX_HISTORY,
  MAX_IMAGES,
  MAX_QUEUED,
  ACK_MS,
  accountStanding,
  accessToken,
  accountPaths,
  accountIdentity,
  allowedBase,
  proxyApplies,
  phoneContent,
  phoneable,
  cardText,
  cardTitle,
  operatorPrompts,
  capHistory,
  sessionTitle,
  scrub,
  shape,
};
