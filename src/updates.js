// What the operator should be looking at, derived from electron-updater's
// events.
//
// electron-updater is an emitter with no memory: it reports what just happened,
// never what state the UI should be in. Holding that here, in a module with no
// Electron imports, is what makes the banner chip correct across a session that
// stays open for days, and testable without a packaged build.
//
// The rule the rest of the file exists to enforce: ONCE A BUILD IS DOWNLOADED
// IT IS INSTALLABLE, and nothing short of installing it may take that away.
// The periodic check six hours later correctly answers not-available, because
// the downloaded build IS the latest; letting that reset the chip to "up to
// date" would strand an update the operator still has to restart to apply.
'use strict';
const { FEED } = require('./release-feed');

// Numeric, not lexical. This app has shipped both 2.9.0 and 2.10.0, and a
// string compare puts 2.9.0 second, which would offer a downgrade as an update.
// A prerelease of numbers already running is not an upgrade; a prerelease of
// higher numbers is. Anything unparseable is not an update, because guessing
// wrong here means installing the wrong build.
function isNewer(candidate, current) {
  if (!candidate || !current) return false;
  const nums = (v) => String(v).split('-')[0].split('.').map((n) => Number(n));
  const a = nums(candidate);
  const b = nums(current);
  if (a.some((n) => !Number.isFinite(n)) || b.some((n) => !Number.isFinite(n))) return false;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x !== y) return x > y;
  }
  return false; // equal numbers: a prerelease of what we run is not an upgrade
}

function pct(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, Math.round(n)));
}

// One short sentence an operator can act on - never the raw error.
//
// electron-updater's HttpError message carries the ENTIRE response: status
// line, body, and every header, which includes GitHub's Set-Cookie. That was
// being rendered verbatim in the version menu, so a transient 504 put session
// cookies, stack traces and local paths on screen - and into any screenshot of
// it. Nothing below ever returns provider text: the only things that reach the
// operator are the fixed strings here.
//
// The detail is not lost; it goes to the console and the diagnostic log, where
// it belongs.
//
// What a 404 means depends on the feed (src/release-feed.js). A private
// repository answers 404, not 403, to an account that cannot see it, so there
// a 404 most often means the GitHub CLI is signed in as someone else, and that
// is what the operator can fix. A public feed sends no token, so a 404 there
// means there is no full release to read: none published yet, or the latest
// one marked a prerelease while a bad version is pulled (docs/ROLLBACK.md).
// Telling that user to sign in to gh would send them after a fix that does
// nothing.
const NOT_FOUND_REASON = FEED.private
  ? 'GitHub found no release this account can read. Updates need the GitHub CLI signed in as the account that owns the releases (check with gh auth status), then use Check for updates.'
  : 'GitHub has no published release to update from right now. Microsoft Dev Console will check again within the hour, or use Check for updates.';
const HTTP_REASON = [
  [/\b(50[0-9]|429)\b/, 'GitHub is not answering right now. Microsoft Dev Console will try again by itself, or use Check for updates.'],
  [/\b40[13]\b/, 'GitHub refused the request. If this keeps happening the releases repository may have changed.'],
  [/\b404\b/, NOT_FOUND_REASON],
];
const NETWORK_CODES = /\b(ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|CERT_|UNABLE_TO_VERIFY|self[- ]signed)\b/i;

function reasonFor(err) {
  const unknown = 'The update check failed. Try again with Check for updates.';
  if (!err) return unknown;
  const raw = typeof err === 'string' ? err : (err && (err.message || err.code)) || String(err);
  const text = String(raw);

  // No GitHub CLI token to read the private releases with (release-feed.js).
  // Not a failure of the feed: the fix is on this machine.
  if (/ERR_UPDATE_NO_GH_TOKEN/.test(text)) {
    return 'Updates come from your private GitHub releases. Sign in with the GitHub CLI (gh auth login), then use Check for updates.';
  }

  // A missing network is the common case on a laptop that moved, and it is not
  // worth a scary card: say it plainly.
  if (NETWORK_CODES.test(text) || /getaddrinfo|network|offline/i.test(text)) {
    return 'Microsoft Dev Console could not reach GitHub to check for updates. This is usually the network.';
  }
  // Only the status CODE is taken from the provider's text, never the text.
  // Several shapes reach here: "HttpError: 504 ...", "HTTP 404: latest.yml not
  // found", "statusCode=503". Matching one of them and falling through on the
  // others is how a 404 ends up reading as "failed for an unknown reason".
  const status = text.match(/(?:HttpError|HTTP|status(?:\s*code)?)\s*[:=]?\s*(\d{3})\b/i)
    || text.match(/\b([45]\d\d)\b(?=[^\d]*(?:Gateway|Server|Service|Bad|Forbidden|Not\s*Found|Too\s*Many))/i);
  const code = status ? status[1] : '';
  for (const [re, reason] of HTTP_REASON) if (re.test(code)) return reason;
  if (/Unable to find latest version|no published version|release exists/i.test(text)) {
    return HTTP_REASON[2][1];
  }
  return unknown;
}

class UpdateState {
  constructor({ current, supported = false, managed = false, now = () => new Date().toISOString() } = {}) {
    this.current = String(current || '0.0.0');
    this.supported = !!supported;
    // Installed for all users (src/managed.js): updates arrive through Intune,
    // so this state is where the chip starts and where it stays. Every event
    // below returns first, though main never wires the updater up for one.
    this.managed = !!managed;
    this._now = now;
    this.state = this.managed ? 'managed' : 'idle';
    this.version = null;
    this.percent = 0;
    this.message = null;
    this.prompt = null;
    this.checkedAt = null;
    // The last version the operator was shown a notice for. Held here rather
    // than in the renderer because the assistant popout reloads, and a
    // renderer-owned "already shown" would prompt again on every reload.
    this._prompted = null;
    // The last version a DESKTOP notification was raised for. See
    // takeNotification: separate from _prompted because the two have different
    // lifecycles and only one of them interrupts the operator.
    this._notified = null;
    // What was on screen before the check in flight began. See retrying.
    this._settled = null;
  }

  // True while a downloaded build is waiting to be installed. Every event that
  // could otherwise walk the state backwards checks this first.
  _pending() {
    return this.state === 'ready' || this.state === 'installing';
  }

  checking() {
    if (this.managed || this._pending()) return;
    // Remember the answer this check replaces, so a check that fails quietly
    // can hand it back (see retrying).
    if (this.state === 'idle' || this.state === 'current' || this.state === 'error') {
      this._settled = { state: this.state, message: this.message };
    }
    this.state = 'checking';
    this.message = null;
  }

  // A check failed and main is retrying it quietly. The state goes back to the
  // last settled answer instead of staying at 'checking': shouldCheck() turns
  // away every check while one is in flight, so a state left at 'checking' also
  // turned away the retry and every hourly tick after it, and the chip read
  // "Checking..." until the app was restarted.
  retrying() {
    if (this.managed || this._pending()) return;
    const prior = this._settled || { state: 'idle', message: null };
    this.state = prior.state;
    this.message = prior.message;
  }

  available(info = {}) {
    if (this.managed || this._pending()) return;
    const version = info.version ? String(info.version) : null;
    // The feed offering what we already run is not news. electron-updater
    // filters this, but a state machine that trusts its inputs is one release
    // away from showing "update to 2.20.0" on 2.20.0.
    if (!isNewer(version, this.current)) {
      this.state = 'current';
      this.version = null;
      this.message = null;
      this.checkedAt = this._now();
      return;
    }
    this.state = 'available';
    this.version = version;
    this.percent = 0;
    this.message = null;
    this.checkedAt = this._now();
  }

  notAvailable() {
    if (this.managed || this._pending()) return;
    this.state = 'current';
    this.version = null;
    this.message = null;
    this.checkedAt = this._now();
  }

  progress(info = {}) {
    if (this.managed || this._pending()) return;
    this.state = 'downloading';
    this.percent = pct(info.percent);
    this.message = null;
  }

  downloaded(info = {}) {
    if (this.managed) return;
    const version = info.version ? String(info.version) : this.version;
    this.state = 'ready';
    this.version = version;
    this.percent = 100;
    this.message = null;
    this.checkedAt = this._now();
    // Ask to be shown once per version. A repeat event for the same build is
    // not a new thing to say; a newer build downloaded before the operator ever
    // restarted is.
    if (version && version !== this._prompted) {
      this.prompt = version;
      this._prompted = version;
    }
  }

  failed(err) {
    // A dropped connection is no reason to take an installable build away.
    if (this.managed || this._pending()) return;
    this.state = 'error';
    this.message = reasonFor(err);
  }

  // The operator chose to restart. Terminal: the app is going down.
  installing() {
    if (this.managed) return;
    this.state = 'installing';
    this.prompt = null;
  }

  acknowledgePrompt() {
    this.prompt = null;
  }

  // Claim the desktop notification for a ready build, at most once per version.
  //
  // This guard is load-bearing rather than tidy: the poll runs hourly, and a
  // build the operator has not restarted into stays in state 'ready' for as
  // long as they leave it. Without the claim, every tick would raise another
  // desktop notification for the same version - which does not make anyone
  // update sooner, it just teaches them that Flightdeck notifications are
  // noise, and then the one that matters gets dismissed too.
  //
  // Deliberately separate from `prompt`. The in-app chip can be acknowledged
  // and later re-shown as the UI sees fit; a desktop notification is a
  // one-shot interruption of whatever the operator is actually doing, so it
  // gets its own ledger and is never re-fired for a version already announced.
  takeNotification() {
    if (this.state !== 'ready') return null;
    if (!this.version || this.version === this._notified) return null;
    this._notified = this.version;
    return this.version;
  }

  // Gates the periodic timer. A tick while work is in flight stacks checks
  // behind a slow feed, and a tick after a build is downloaded has nothing left
  // to learn: the answer is already "restart to apply".
  shouldCheck() {
    if (!this.supported || this.managed) return false;
    return this.state === 'idle' || this.state === 'current' || this.state === 'error';
  }

  // Structured-cloned to the renderer on every state push, so it holds nothing
  // but plain data, and is a copy rather than the state itself.
  snapshot() {
    return {
      state: this.state,
      current: this.current,
      version: this.version,
      percent: this.percent,
      message: this.message,
      prompt: this.prompt,
      checkedAt: this.checkedAt,
      supported: this.supported,
      managed: this.managed,
    };
  }
}

module.exports = { UpdateState, isNewer };
