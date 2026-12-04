// Autofills saved credentials into Microsoft's sign-in pages only.
// Strict host allowlist: we never inject credentials into any other origin,
// so a page that merely looks like a login screen can't harvest them.
//
// The Microsoft (Entra) sign-in is a single-page flow: the email and password
// steps swap in without a full page load. So we inject a small watcher that
// fills each field as it appears (email, then password) rather than filling
// once on load. This is what makes it work on managed tenants, including GCC
// High and DoD, where the password step is an in-page transition.
//
// THE INCIDENT THIS FILE IS SHAPED BY. The watcher was installed on BOTH
// 'dom-ready' and 'did-navigate', and its only guard against filling twice was
// a flag on window.__ccFill, which lives in the page's JS context. Entra's
// password step is a real form POST, so a REJECTED password comes back as a
// brand new document: new context, no flag, visible empty password box. The
// watcher filled it and clicked Sign in again, Entra rejected it again, and
// that ran at one submit per round trip for as long as the tab sat there. Two
// consequences: every click moved the window's keyboard focus into the portal
// view, so the operator could not type in the assistant ("I click on the box
// then something unselects the textbox"), and a stale saved password was
// machine-gunned at Entra. Smart lockout counts failed attempts - the default
// threshold is ten in commercial tenants and THREE in US Government ones, and
// under pass-through auth every attempt reaches on-prem AD. An autofill bug
// that can lock an admin out of a client tenant is not a cosmetic bug.
//
// THE RULE NOW, in two layers:
//
//   1. PER ATTEMPT (the gate): one automatic submit per step, and a sign-in
//      page that comes back asking for the password again ENDS the attempt
//      instead of starting the next one. Only two things begin a new attempt:
//      the operator pressing Fill sign-in, and a sign-in that actually
//      completed. Both go through rearm() below.
//
//   2. OVER TIME (the budget): at most SUBMIT_CAP automatic password submits
//      per PROFILE per SUBMIT_WINDOW_MS, counted across every view of that
//      profile and across every attempt. rearm() cannot clear it. This is the
//      layer that bounds the shapes the gate alone does not: a portal that
//      bounces to the sign-in page and back re-arms the gate every round trip
//      (a dead session cookie or a Conditional Access block does exactly
//      that), and several views of one profile hitting the sign-in page in the
//      same few hundred milliseconds each ask the gate before any of them has
//      reported back. Only the operator clears the budget: pressing Fill
//      sign-in, or saving/removing the password (forget()).
'use strict';

// The sign-in hosts, by the profile's cloud. A saved credential belongs to one
// cloud's tenant, and a GCC High identity must never be sent to a commercial
// endpoint. A GCC High profile's partition holds no commercial session, so
// when it follows a commercial link it lands on commercial sign-in, and a
// single host list used to fill the saved UPN there and submit it, with the
// saved password loaded into that page's script as well. So each profile fills
// only on its own cloud's hosts, and a missing or unknown cloud fills nowhere.
// login.live.com is on no list: it is the consumer sign-in page, and a tenant
// admin's work credential never belongs there.
// The lists live in the shared table in src/clouds.js.
const LOGIN_HOSTS_BY_CLOUD = require('./clouds').byCloud('loginHosts');

// Every cloud's sign-in hosts together. Only the gate's bookkeeping uses this
// (noteNavigation, through loginHostOf): leaving any sign-in host is what a
// finished sign-in looks like, whichever cloud it was. Nothing is filled on
// the strength of it.
const LOGIN_HOSTS = new Set(Object.values(LOGIN_HOSTS_BY_CLOUD).flat());

// The sign-in host of url when it is one of this cloud's, or ''.
function cloudLoginHostOf(url, cloud) {
  const hosts = Object.prototype.hasOwnProperty.call(LOGIN_HOSTS_BY_CLOUD, cloud) ? LOGIN_HOSTS_BY_CLOUD[cloud] : [];
  try {
    const h = new URL(url).hostname.toLowerCase();
    return hosts.includes(h) ? h : '';
  } catch {
    return '';
  }
}

// Whether url is a sign-in page autofill would fill for a profile in this
// cloud. main.js offers the Fill sign-in button on it.
function isLoginUrl(url, cloud) {
  return cloudLoginHostOf(url, cloud) !== '';
}

function loginHostOf(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return LOGIN_HOSTS.has(h) ? h : '';
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------- the gate
//
// Everything that decides whether a saved password may be SUBMITTED lives
// here, in plain data, so it can be tested without a browser and so there is
// exactly one place to read when asking "what could possibly submit again".
//
// The gate is keyed by profile and login host, NOT by view. Views are
// destroyed and re-created constantly - the view reaper collects idle ones,
// selecting a tab rebuilds one, a tab restore builds a fresh set - and a gate
// that lived on the view would hand out a new automatic submit every time one
// was rebuilt. Nothing secret is in it: counters, a stop reason, a document
// tick and the id of the view that submitted. The password is never read into
// this module's state at all; it goes straight from the vault into the
// injected script and nowhere else.
const gates = new Map();

// How many injections carrying a live automatic-submit permission one attempt
// may hand out before the gate gives up. This is a FUSE, not the mechanism:
// the mechanism is the page reporting its one submit back (noteResult), and
// with that working a wrong password costs exactly one submit. The fuse only
// decides what happens if that report is ever lost - bounded and stopped,
// rather than a loop.
//
// It is TWO. Smart lockout's default threshold is ten failed attempts in a
// commercial tenant and THREE in a US Government one, and this app is used
// against GCC High and DoD tenants, so the worst case an attempt can produce
// has to stay UNDER three. Two does; the four it used to be did not, and the
// comment that used to sit here claimed otherwise.
const GRANT_FUSE = 2;

// How long a granted automatic click stays live inside one document, how long
// the probe watches a fresh login document for the password step to come back,
// and how long a lent report channel (see the refresh branch of watcherScript)
// stays open. A grant that expires unused reports 'none' and disarms itself,
// so no click can ever happen that was not reported first.
const GRANT_MS = 8000;
const PROBE_MS = 8000;
const ADOPT_MS = 4000;

// ------------------------------------------------------------- the budget
//
// The gate above bounds ONE attempt. This bounds TIME, per profile, across
// every view and every attempt, and rearm() cannot touch it.
//
// SUBMIT_CAP is TWO for the same reason GRANT_FUSE is: the US Government smart
// lockout threshold is three failed attempts, so the most automatic submits
// this app may produce in a window has to stay under three. Two leaves the
// operator one attempt of their own before anything locks.
//
// A charge is taken BEFORE the permission is handed to a page - that is what
// makes several views of one profile share the cap instead of each getting a
// grant while the others' reports are still in flight - and handed back only
// when the page reports that it did NOT submit a password. A charge whose page
// never answered (the document was carried off) stays spent: erring towards
// not submitting is the whole point.
const SUBMIT_CAP = 2;
const SUBMIT_WINDOW_MS = 10 * 60 * 1000;
const budgets = new Map();

function newBudget() {
  return { seq: 0, charges: [] };
}

function budgetFor(key) {
  const id = String(key || '');
  let b = budgets.get(id);
  if (!b) {
    b = newBudget();
    budgets.set(id, b);
  }
  return b;
}

function budgetPrune(b, now) {
  const t = typeof now === 'number' ? now : Date.now();
  b.charges = b.charges.filter((c) => c.at > t - SUBMIT_WINDOW_MS);
  return b;
}

function budgetSpent(b, now) {
  budgetPrune(b, now);
  return b.charges.length >= SUBMIT_CAP;
}

function budgetCharge(b, now) {
  const t = typeof now === 'number' ? now : Date.now();
  budgetPrune(b, t);
  b.seq += 1;
  b.charges.push({ id: b.seq, at: t });
  return b.seq;
}

function budgetRefund(b, id) {
  if (!id) return;
  b.charges = b.charges.filter((c) => c.id !== id);
}

// The operator acted: they pressed Fill sign-in, or they saved or removed the
// password. Nothing automatic reaches this.
function budgetClear(key) {
  budgets.delete(String(key || ''));
}

// What the operator reads. All three texts say what was OBSERVED, not what it
// means: a page that asks for the password again is what a rejection looks
// like, but it is also what an expired password and some challenges look like,
// and telling somebody their password is wrong when it is not sends them to
// reset a working credential. None of them can carry a secret: they are
// constants.
const STOP_NOTICES = {
  'password-asked-again': {
    kind: 'autofill-stopped',
    short: 'Autofill stopped',
    text: 'Autofill stopped: the Microsoft sign-in page asked for the password again right after Microsoft Dev Console filled in this profile\'s saved one, which is what a rejected password looks like. Microsoft Dev Console has not tried again, so repeated failed attempts cannot lock the account out. Update the saved password in Edit profile, then press Fill sign-in to try once.',
  },
  'too-many-sign-in-pages': {
    kind: 'autofill-stopped',
    short: 'Autofill stopped',
    text: 'Autofill stopped: the Microsoft sign-in page kept coming back while Microsoft Dev Console was filling it in, so Microsoft Dev Console stopped rather than submit the saved password again and risk locking the account out. Sign in by hand, or press Fill sign-in to try once.',
  },
  'submit-cap-reached': {
    kind: 'autofill-stopped',
    short: 'Autofill stopped',
    text: 'Autofill stopped: Microsoft Dev Console has used the two automatic sign-in submits it allows one profile in ten minutes and the sign-in still has not finished, so it stopped rather than try a third time and risk locking the account out. Sign in by hand, or press Fill sign-in to try once.',
  },
};

function newGate() {
  return {
    emailSubmits: 0, // automatic email-step submits made in this attempt
    passSubmits: 0, // automatic password-step submits made in this attempt
    grants: 0, // injections handed a live automatic-submit permission
    stopped: '', // '' while the attempt is live, else why it ended
    doc: 0, // main-frame commits seen on this host, so a document is probed once
    probedDoc: -1,
    submitDoc: -1, // the document the one automatic password submit went into
    submitView: '', // the view that made it, so only that view's probe is believed
  };
}

// The gate for one profile on one login host. A profile with several portal
// tabs open shares ONE gate per host, because the thing being protected is the
// account, not the tab.
function gateFor(key, host) {
  const id = String(key || '') + '|' + String(host || '');
  let g = gates.get(id);
  if (!g) {
    g = newGate();
    gates.set(id, g);
  }
  return g;
}

// THE SINGLE OWNER OF "THIS ATTEMPT MAY SUBMIT AGAIN".
//
// Nothing else in this file or anywhere else clears `stopped` or zeroes the
// counters. It has exactly two callers, and both are the operator or the
// truth: manualFill() (they pressed Fill sign-in) and a navigation that LEFT
// the login host (the sign-in completed). A reload, a redirect, a re-render, a
// re-created view, a second tab, a new document after a rejection - none of
// them reach here, which is why none of them can start the loop again.
//
// It does NOT touch the budget. "We left the login host" is not proof a
// sign-in succeeded - a portal that bounces out to sign-in and back produces
// exactly that navigation on every round trip - so the re-arm it grants is
// still bounded over time by the cap.
function rearm(g, why) {
  g.emailSubmits = 0;
  g.passSubmits = 0;
  g.grants = 0;
  g.stopped = '';
  g.doc = 0;
  g.probedDoc = -1;
  g.submitDoc = -1;
  g.submitView = '';
  return { rearmed: true, why: String(why || ''), notice: null };
}

// The same decision for every login host this profile has a gate on, because
// an attempt spans the hosts the sign-in flow walks through.
function rearmAll(key, why) {
  const prefix = String(key || '') + '|';
  for (const [id, g] of gates) {
    if (id.startsWith(prefix)) rearm(g, why);
  }
  return { rearmed: true, why: String(why || ''), notice: null };
}

// What an install on a login page is allowed to do. Pure with respect to
// credentials - it is told only WHETHER a username and password exist - and it
// may end the attempt (the fuse, the cap), which it reports as a notice rather
// than telling anyone itself.
function planInstall(g, opts) {
  const o = opts || {};
  if (g.stopped) return { action: 'none', reason: g.stopped, notice: null };
  if (!o.autofillOn) return { action: 'none', reason: 'autofill-off', notice: null };
  if (!o.hasUsername && !o.hasPassword) return { action: 'none', reason: 'no-credentials', notice: null };
  // The attempt has spent its one automatic password submit. From here the
  // view is only WATCHED: if the sign-in page comes back asking for the
  // password again, that ends the attempt. Nothing is filled and nothing is
  // clicked on this path.
  if (g.passSubmits > 0) {
    // Not in the document the submit went into: that page still has the
    // password box on it, filled in, and waiting for the click to land.
    // Watching it would be watching our own work.
    if (g.doc <= g.submitDoc) return { action: 'none', reason: 'submitted-here', notice: null };
    // Only the view that submitted may report a rejection. Another view of the
    // same profile that reaches an ordinary sign-in page would see an empty
    // password box and call it a rejection of a password it never sent, and
    // the operator would be told their saved password looks rejected when
    // nothing of the sort happened.
    const vid = o.viewId === undefined ? g.submitView : String(o.viewId);
    if (vid !== g.submitView) return { action: 'none', reason: 'other-view', notice: null };
    if (g.probedDoc === g.doc) return { action: 'none', reason: 'already-watching', notice: null };
    return { action: 'probe', reason: 'password-already-submitted', notice: null };
  }
  // The rolling per-profile cap. It is checked here, before anything is
  // injected, and it is the one bound that a re-arm cannot lift.
  if (o.capSpent) {
    g.stopped = 'submit-cap-reached';
    return { action: 'none', reason: g.stopped, notice: STOP_NOTICES[g.stopped] };
  }
  if (g.grants >= GRANT_FUSE) {
    g.stopped = 'too-many-sign-in-pages';
    return { action: 'none', reason: g.stopped, notice: STOP_NOTICES[g.stopped] };
  }
  return {
    action: 'fill',
    reason: 'armed',
    // One automatic submit per step per attempt. The email step is capped too:
    // a rejected username re-renders the same way a rejected password does.
    allowEmailSubmit: g.emailSubmits === 0,
    allowPassSubmit: !!o.hasPassword,
    notice: null,
  };
}

// What the page reported. 'email' and 'password' are submits the page made and
// then disarmed itself for; 'password-again' is the probe seeing the password
// step return after we had already submitted one; 'refresh' is a second
// install landing in a document that already has a watcher, which is not a new
// grant; 'none' is a grant that expired without filling anything.
function noteResult(g, result, viewId) {
  const r = String(result || '');
  const vid = viewId === undefined ? g.submitView : String(viewId);
  // ANY report hands the grant back, because a report is proof the page
  // disarmed itself for that step: say() clears the step it reports before it
  // resolves, and a step can be submitted at most once per document. That
  // leaves the fuse counting exactly the grants whose fate is unknown - the
  // ones a navigation carried off before they answered - which is the only
  // case the fuse is for.
  if (r === 'refresh' || r === 'none' || r === 'email') {
    if (g.grants > 0) g.grants -= 1;
  }
  if (r === 'refresh' || r === 'none') return { notice: null };
  if (r === 'email') {
    g.emailSubmits += 1;
    return { notice: null };
  }
  if (r === 'password') {
    g.passSubmits += 1;
    g.submitDoc = g.doc;
    g.submitView = String(viewId === undefined ? '' : viewId);
    return { notice: null };
  }
  if (r === 'password-again') {
    // Only believable as the end of an attempt we ourselves submitted into,
    // from the view that submitted it.
    if (g.passSubmits < 1 || g.stopped || vid !== g.submitView) return { notice: null };
    g.stopped = 'password-asked-again';
    return { notice: STOP_NOTICES[g.stopped] };
  }
  return { notice: null };
}

// A main-frame commit. Returns whether it ended the attempt by SUCCEEDING -
// leaving the login host is what a completed sign-in looks like from here, and
// it is the same test the sign-in follower makes. It re-arms the gate, and
// only the gate: the budget outlives it, because a portal that bounces to the
// sign-in page and back produces this navigation on every round trip.
function noteNavigation(key, fromUrl, toUrl) {
  const fromHost = loginHostOf(fromUrl);
  const toHost = loginHostOf(toUrl);
  if (fromHost && !toHost && toUrl) {
    rearmAll(key, 'signed-in');
    return { rearmed: true, notice: null, cleared: true };
  }
  if (toHost) {
    const g = gateFor(key, toHost);
    g.doc += 1;
    // A hop between two Microsoft login hosts is still the same attempt, so an
    // attempt that has already ended cannot be restarted by landing on the
    // other host's gate.
    if (fromHost && fromHost !== toHost) {
      const prev = gateFor(key, fromHost);
      if (prev.stopped && !g.stopped) g.stopped = prev.stopped;
      if (prev.passSubmits > g.passSubmits) {
        g.passSubmits = prev.passSubmits;
        // The submit came with us. Without this the document we have just
        // landed on is the FIRST unprobed one on the new host, so a federated
        // bounce that legitimately shows a password box would be read as a
        // rejection of a password that was accepted.
        g.submitDoc = g.doc;
        g.submitView = prev.submitView;
      }
    }
  }
  return { rearmed: false, notice: null, cleared: false };
}

// ---------------------------------------------------------------- the page
//
// Installs a MutationObserver (once per document) that fills the email then
// the password as each appears. Per document it may click at most once per
// step, it disarms that step the moment it does, and every click is reported
// back before it happens: the click is scheduled 160 ms later, the report is
// sent now.
//
// A click is only ever made while a REPORT CHANNEL IS LIVE, which is what
// makes "one grant, one accounted click" true. The channel is the promise
// executeJavaScript is waiting on, and it resolves once - so after the email
// step reports, the watcher can still FILL an in-page password step but cannot
// press anything until a second injection lends it a fresh channel (the
// refresh branch below). That is the GCC High / DoD flow the header describes,
// and it is the one the first version of this gate broke: say() used to clear
// both steps' permissions, and the observer was never installed at all when
// the first tick already had something to report.
function watcherScript(username, password, allowEmailSubmit, allowPassSubmit) {
  return `(function () {
    var U = ${JSON.stringify(username || '')};
    var P = ${JSON.stringify(password || '')};
    function passBox() { return document.querySelector('input[type=password][name=passwd], input[type=password]'); }
    function emailBox() { return document.querySelector('input[name=loginfmt], input[type=email]'); }
    function vis(el) { return !!el && el.offsetParent !== null && !el.disabled; }
    if (window.__ccFill) {
      // A second injection into a document that already has a watcher. It may
      // only NARROW what that watcher may do, never widen it, so a re-install
      // can never hand back a permission the page has already spent.
      var W = window.__ccFill;
      W.U = U; W.P = P;
      W.AE = W.AE && ${allowEmailSubmit ? 'true' : 'false'};
      W.AP = W.AP && ${allowPassSubmit ? 'true' : 'false'};
      if (typeof W.adopt !== 'function') return 'refresh';
      // The password step is on screen, the watcher still holds its one
      // automatic submit, and the channel it would report on is spent. Lend it
      // this injection's channel so the click can be accounted for. Nothing is
      // lent when there is nothing to submit right now: holding a channel open
      // over a navigation is how a grant goes unanswered.
      if (W.AP && !W.passSent && vis(passBox())) {
        return new Promise(function (resolve) {
          W.adopt(resolve);
          setTimeout(function () { W.say('none'); }, ${ADOPT_MS});
          W.tick();
        });
      }
      W.tick();
      return 'refresh';
    }
    var S = window.__ccFill = {
      U: U, P: P,
      AE: ${allowEmailSubmit ? 'true' : 'false'},
      AP: ${allowPassSubmit ? 'true' : 'false'},
      emailDone: false, passDone: false,
      emailSent: false, passSent: false,
      report: null,
    };
    function say(v) {
      var r = S.report;
      if (!r) return;
      S.report = null;
      // Clear the step being reported, and only that step: clearing both is
      // what stopped the in-page password step from ever being submitted.
      // 'none' is the grant expiring, which disarms everything.
      if (v === 'email') { S.AE = false; }
      else if (v === 'password') { S.AP = false; }
      else { S.AE = false; S.AP = false; }
      r(v);
    }
    S.say = say;
    S.adopt = function (r) {
      var old = S.report;
      S.report = r;
      if (old) old('refresh');
    };
    function setVal(el, val) {
      var d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
      (d && d.set ? d.set : function (v) { el.value = v; }).call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    function clickNext() {
      var b = document.querySelector('#idSIButton9') ||
              document.querySelector('button[type=submit]') ||
              document.querySelector('input[type=submit]');
      if (b) setTimeout(function () { b.click(); }, 160);
    }
    S.tick = function () {
      var pass = passBox();
      if (S.P && vis(pass)) {
        if (!S.passDone && !pass.value) { S.passDone = true; setVal(pass, S.P); }
        if (S.passDone && !S.passSent && S.AP && S.report) {
          S.passSent = true;
          say('password'); clickNext();
        }
        if (S.passDone) return;
      }
      var email = emailBox();
      if (S.U && vis(email)) {
        if (!S.emailDone && !email.value) { S.emailDone = true; setVal(email, S.U); }
        if (S.emailDone && !S.emailSent && S.AE && S.report) {
          S.emailSent = true;
          say('email'); clickNext();
        }
      }
    };
    return new Promise(function (resolve) {
      S.report = resolve;
      // The observer goes in BEFORE the first tick. It used to go in after,
      // and returned early if that tick had already reported - so on the
      // ordinary page, where the email box is present at injection, the
      // watcher was dead before the password step ever swapped in.
      S.obs = new MutationObserver(function () { S.tick(); });
      S.obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
      setTimeout(function () { say('none'); }, ${GRANT_MS});
      setTimeout(function () { try { S.obs.disconnect(); } catch (e) {} }, 120000);
      S.tick();
    });
  })();`;
}

// Watches a login document that arrived AFTER this attempt already submitted
// its one password, and answers one question: did the password step come back?
// It fills nothing, clicks nothing, reads no page data beyond whether a
// visible empty password box exists, and returns one of two fixed strings.
//
// It looks only for Entra's own sign-in field (name=passwd) and gives up the
// moment a new-password field is on the page: "Update your password" shows an
// empty current-password box, and calling that a rejection tells the operator
// their saved password looks wrong when Entra has simply asked them to change
// it.
function probeScript() {
  return `(function () {
    return new Promise(function (resolve) {
      var obs = null;
      var done = false;
      function fin(v) {
        if (done) return;
        done = true;
        try { if (obs) obs.disconnect(); } catch (e) {}
        resolve(v);
      }
      function look() {
        if (document.querySelector('input[name=newPassword], input[name=confirmNewPassword], input[name=NewPassword], input[name=ConfirmNewPassword]')) return fin('none');
        var p = document.querySelector('input[type=password][name=passwd]');
        if (p && p.offsetParent !== null && !p.disabled && !p.value) fin('password-again');
      }
      look();
      if (done) return;
      obs = new MutationObserver(look);
      obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
      setTimeout(function () { fin('none'); }, ${PROBE_MS});
    });
  })();`;
}

// One-shot fill of whichever step is visible, for the manual "Fill sign-in"
// button. It takes the document's watcher OUT of the automatic path first -
// the operator is driving now - so the observer cannot add a second click
// behind this one. It returns what it did, and the caller RECORDS that: one
// press has to cost one attempt, not one now and another automatic one on the
// page Entra answers with.
function manualScript(username, password) {
  return `(function () {
    var U = ${JSON.stringify(username || '')};
    var P = ${JSON.stringify(password || '')};
    function setVal(el, val) {
      var d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
      (d && d.set ? d.set : function (v) { el.value = v; }).call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    function vis(el) { return el && el.offsetParent !== null && !el.disabled; }
    function clickNext() {
      var b = document.querySelector('#idSIButton9') ||
              document.querySelector('button[type=submit]') ||
              document.querySelector('input[type=submit]');
      if (b) setTimeout(function () { b.click(); }, 160);
    }
    if (window.__ccFill) {
      var S = window.__ccFill;
      S.AE = false; S.AP = false; S.emailDone = true; S.passDone = true;
      S.emailSent = true; S.passSent = true;
      try { if (S.report) { var r = S.report; S.report = null; r('none'); } } catch (e) {}
    }
    var pass = document.querySelector('input[type=password][name=passwd], input[type=password]');
    if (P && vis(pass) && !pass.value) { setVal(pass, P); clickNext(); return 'password'; }
    var email = document.querySelector('input[name=loginfmt], input[type=email]');
    if (U && vis(email) && !email.value) { setVal(email, U); clickNext(); return 'email'; }
    return 'none';
  })();`;
}

// After the email step goes in, Entra may swap the password step into the SAME
// document. No navigation fires, so nothing re-installs by itself, and the
// watcher has no live channel to report a click on. We look again, a few times
// and then stop. Each look is a cheap injection that returns immediately
// unless the password step is actually on screen, which is what keeps a
// charged permission from sitting open across a navigation.
const INPAGE_TRIES = [400, 1100, 2300];

let viewSeq = 0;

// Attach automatic fill to a portal's webContents.
// getCreds() -> { username, password, autofill } | null, or a promise of it
// (called lazily so an updated password is picked up without recreating the
// view; main's decrypts the saved password asynchronously, src/vault.js).
// opts.key   -> the profile this view belongs to; the gate and the budget are
//               keyed by it, so they survive the view being destroyed and
//               rebuilt, and they are shared by every view of the profile.
// opts.cloud -> the profile's cloud. Only that cloud's sign-in hosts are
//               filled (see LOGIN_HOSTS_BY_CLOUD); without it, none are.
// opts.onNotice(notice | null) -> told when autofill stops for this profile,
//               and told null when an attempt is re-armed. Never carries a
//               credential: the notices are constants in this file.
function attach(wc, getCreds, opts) {
  const o = typeof opts === 'function' ? { onNotice: opts } : opts || {};
  const key = String(o.key || '');
  const cloud = typeof o.cloud === 'string' ? o.cloud : '';
  viewSeq += 1;
  const viewId = String(o.viewId || 'v' + viewSeq);
  const tell = typeof o.onNotice === 'function' ? o.onNotice : null;
  let lastUrl = '';
  let docSeq = 0; // main-frame commits THIS view has seen
  let inPageSeq = -1; // the document we have already scheduled in-page looks for

  function announce(notice) {
    if (!tell) return;
    try {
      tell(notice);
    } catch {
      /* the caller's business; never let it break a page load */
    }
  }

  function gone() {
    return typeof wc.isDestroyed === 'function' && wc.isDestroyed();
  }

  function scheduleInPage(seq) {
    if (inPageSeq === seq) return;
    inPageSeq = seq;
    for (const ms of INPAGE_TRIES) {
      const t = setTimeout(() => {
        if (seq !== docSeq || gone()) return; // the document was carried off
        install();
      }, ms);
      // Never a reason to hold the process open: if the app is closing, the
      // page it would look at is closing with it.
      if (t && typeof t.unref === 'function') t.unref();
    }
  }

  async function install() {
    const url = wc.getURL();
    const host = cloudLoginHostOf(url, cloud);
    if (!host) return;
    // The password is decrypted asynchronously. If the page moved on or the
    // view closed while it was, this attempt is for a document that is gone.
    const seq0 = docSeq;
    const creds = await getCreds();
    // docSeq is what says the document changed. The URL is checked by host,
    // not exactly: a sign-in page that rewrites its own query or hash with
    // history.replaceState while it loads is still the same document, and an
    // exact match skipped its fill on every try.
    if (!creds || seq0 !== docSeq || gone() || cloudLoginHostOf(wc.getURL(), cloud) !== host) return;
    const g = gateFor(key, host);
    const budget = budgetFor(key);
    const plan = planInstall(g, {
      autofillOn: creds.autofill !== false,
      hasUsername: !!creds.username,
      hasPassword: !!creds.password,
      viewId,
      // Read here, spent below, with nothing awaited in between: that is what
      // stops two views of one profile from both being told "yes" before
      // either of them has reported back.
      capSpent: budgetSpent(budget),
    });
    if (plan.notice) announce(plan.notice);
    if (plan.action === 'none') return;
    if (plan.action === 'probe') {
      g.probedDoc = g.doc;
      let res = '';
      try {
        res = await wc.executeJavaScript(probeScript(), false);
      } catch {
        return; // the document went away; nothing was filled and nothing clicked
      }
      const out = noteResult(g, res, viewId);
      if (out.notice) announce(out.notice);
      return;
    }
    // The permission is counted BEFORE it is handed out - against the attempt
    // (the fuse) and against the profile's rolling budget - and it is only
    // handed back when the page says it did not submit a password. A grant
    // lost to a navigation stays spent: erring towards not submitting is the
    // whole point.
    const charge = plan.allowPassSubmit ? budgetCharge(budget) : 0;
    g.grants += 1;
    const seq = docSeq;
    let res = '';
    try {
      res = await wc.executeJavaScript(
        watcherScript(creds.username, creds.password, plan.allowEmailSubmit, plan.allowPassSubmit),
        true,
      );
    } catch {
      return; // CSP or timing; the manual Fill button still works
    }
    if (charge && res !== 'password') budgetRefund(budget, charge);
    const out = noteResult(g, res, viewId);
    if (out.notice) announce(out.notice);
    if (res === 'email') scheduleInPage(seq);
  }

  function onNavigate(_e, url) {
    docSeq += 1;
    const moved = noteNavigation(key, lastUrl, String(url || ''));
    lastUrl = String(url || '');
    // A completed sign-in is the one event that clears the stop, so it clears
    // what the operator was told about it too.
    if (moved.cleared) announce(null);
    install();
  }

  wc.on('dom-ready', () => {
    lastUrl = wc.getURL();
    install();
  });
  wc.on('did-navigate', onNavigate);

  // Manual trigger: fill the current step and submit, once, regardless of
  // autofill. This is the deliberate operator action that starts a new
  // attempt, so it is one of the two callers of rearm() and the only thing
  // besides forget() that clears the rolling budget.
  return async function manualFill() {
    const url = wc.getURL();
    const host = cloudLoginHostOf(url, cloud);
    if (!host) return;
    // As install(): a page that moved on during the decrypt is not filled.
    const seq0 = docSeq;
    const creds = await getCreds();
    if (!creds || (!creds.username && !creds.password)) return;
    if (seq0 !== docSeq || gone() || cloudLoginHostOf(wc.getURL(), cloud) !== host) return;
    rearmAll(key, 'manual-fill');
    budgetClear(key);
    announce(null);
    const g = gateFor(key, host);
    const budget = budgetFor(key);
    const charge = creds.password ? budgetCharge(budget) : 0;
    const seq = docSeq;
    let res = '';
    try {
      res = await wc.executeJavaScript(manualScript(creds.username, creds.password), true);
    } catch {
      return;
    }
    if (charge && res !== 'password') budgetRefund(budget, charge);
    // The press is RECORDED. Without this the gate still believed it had its
    // automatic submit in hand, so the page Entra answered the operator's one
    // deliberate try with was filled and submitted again: one press, two
    // failed attempts, and three presses lock a US Government account.
    const out = noteResult(g, res, viewId);
    if (out.notice) announce(out.notice);
    // The press put the user name in, so the password step is next and it may
    // well be an in-page one. Look for it even if this document was already
    // looked at: the operator has just asked for an attempt.
    if (res === 'email') {
      inPageSeq = -1;
      scheduleInPage(seq);
    }
  };
}

// Forget a profile's gates and its rolling budget. Called when the operator
// saves a new password: they have changed the thing that was rejected, so the
// attempt they are about to make is a new one. Still an operator action, still
// not automatic.
function forget(key) {
  const prefix = String(key || '') + '|';
  for (const id of [...gates.keys()]) {
    if (id.startsWith(prefix)) gates.delete(id);
  }
  budgetClear(key);
}

module.exports = {
  attach,
  isLoginUrl,
  loginHostOf,
  forget,
  // Exported for the tests: the decision logic, with no browser in sight.
  gateFor,
  newGate,
  planInstall,
  noteResult,
  noteNavigation,
  rearm,
  rearmAll,
  budgetFor,
  budgetSpent,
  budgetCharge,
  budgetRefund,
  budgetClear,
  watcherScript,
  probeScript,
  manualScript,
  STOP_NOTICES,
  GRANT_FUSE,
  SUBMIT_CAP,
  SUBMIT_WINDOW_MS,
  INPAGE_TRIES,
};
