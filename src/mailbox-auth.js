// How a connected mailbox is presented to the token broker (graph-auth.js), and
// how the account that signs in for it is checked.
//
// main.js builds every mailbox auth profile here - for mail, the calendar read
// and calendar edits alike - from the STORED mailbox, never from what a caller
// hopes. The agent's mail tools take their login hint from here too, so the two
// cannot drift. It lives apart from main.js so it can be tested headless:
// main.js loads electron and cannot be.
'use strict';

// Every mailbox auth profile id is this prefix and the mailbox id.
const PROFILE_PREFIX = 'mbx-';

// A sign-in value, stored or returned by GET /me, trimmed; null when there is
// none, so whitespace can never pass for an account name.
function signInName(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  return s || null;
}

// The account a stored mailbox was connected with, as its auth profile carries
// it for the token broker's check: { upn, email }, each trimmed or null. Built
// here for main's profiles and the agent's alike, so the two cannot drift.
function mailboxExpect(mbx) {
  return { upn: signInName(mbx && mbx.upn), email: signInName(mbx && mbx.email) };
}

// The login_hint for a stored mailbox: its UPN, or its address when no UPN has
// been recorded, or null.
//
// The UPN first, because that is what Microsoft matches a hint against. MSAL's
// guidance takes login_hint from the account's username or upn claim, and
// Entra's email sign-in notes say a user "is prompted to sign in with UPN when
// directed to Microsoft Entra sign-in with login_hint=<non-UPN email>"
// (https://learn.microsoft.com/entra/identity/authentication/howto-authentication-use-email-signin#preview-limitations).
// connectMailbox stores the address as the mail attribute when there is one,
// so for an account whose mail differs from its UPN, hinting the address can
// make a silent sign-in fail that would otherwise succeed. A mailbox connected
// before UPNs were recorded is hinted with its address until a switch that
// checks who signed in records its UPN (recordUpn below).
function mailboxLoginHint(mbx) {
  const expect = mailboxExpect(mbx);
  return expect.upn || expect.email || null;
}

// mailboxes is the store's list, cloud the mailbox's cloud and id its id. The
// cloud is passed rather than read from the list because connectMailbox builds
// a profile before anything is stored, for the cloud the operator picked.
function mailboxAuthProfile(mailboxes, cloud, id) {
  const mbx = (Array.isArray(mailboxes) ? mailboxes : []).find((m) => m && m.id === id);
  return {
    id: PROFILE_PREFIX + id,
    cloud: cloud || 'commercial',
    // Sent on the silent prompt=none attempt only (see _authorize in
    // graph-auth.js). There it makes a silent sign-in fail when the mailbox's
    // own account is not the one signed in, instead of completing as whatever
    // other account the mailbox's session partition holds. Without it, a wrong
    // account picked once in a window was signed straight back in on every
    // retry with no picker shown. The interactive window carries no hint, and
    // any account can be picked there. connectMailbox has no stored mailbox
    // yet, so its sign-in carries no hint at all.
    loginHint: mbx ? mailboxLoginHint(mbx) : null,
    // The account this mailbox was connected with. The broker checks every
    // authorization of this profile against it, silent or in the window,
    // before storing anything (verifyMailboxAccount below), so no path - a
    // switch, the calendar feed, an agent's mail tool, or one added later -
    // can keep a token for another account under this mailbox's name. null for
    // connectMailbox, which has nothing stored to expect yet.
    expect: mbx ? mailboxExpect(mbx) : null,
    // mailWrite drives the OAuth scope (Mail.ReadWrite instead of Mail.Read).
    // The scope is NOT a capability boundary: Entra puts every scope a user has
    // consented to a client into every token that client issues (see scope() in
    // graph-auth.js), so once Mail.ReadWrite is consented, even a Mail.Read
    // request comes back able to write. The flags are what the read and write
    // paths actually check.
    mailWrite: !!(mbx && mbx.drafting === true),
    // Carried on the profile so the READ can enforce it rather than trusting its
    // caller to have filtered. The toggle is not a revocation - consent survives
    // it - so the check at the read is what keeps a switched-off calendar unread.
    calendarEnabled: !!(mbx && mbx.calendar === true),
    // Calendar edits need Calendar on as well, so the two flags can never read
    // as edits-on while reads are off. The calendar write path refuses unless
    // both are set here, and unless GET /me still returns calendarEditUserId,
    // the object id captured when edits were switched on.
    calendarEditEnabled: !!(mbx && mbx.calendar === true && mbx.calendarEdit === true),
    calendarEditUserId: (mbx && mbx.calendarEditUserId) || null,
  };
}

// Whether GET /me describes the account a stored mailbox was connected with.
// This is the one identity rule: the broker decides with it after every
// authorization of a mailbox profile (verifyMailboxAccount), every switch that
// turns a mailbox capability on decides with it again (confirmSignIn), and the
// Calendar edits consent decides with it before looking at scopes.
//
// stored is the mailbox ({ email, upn }), me the GET /me response selecting
// id, mail and userPrincipalName, and words the asker's own wording, for
// example { failed: 'Calendar was not enabled', retry: 'Turn Calendar on
// again' }. Returns { userId, upn } for the same account, where upn is the one
// /me returned or null, and otherwise { error, detail, reason }: error is
// "<failed>: <detail>", detail is the same advice without that prefix, and
// reason is 'unstored' (nothing to compare), 'unconfirmed' (/me unreadable) or
// 'mismatch' (another account).
//
// It exists because the window can be used to pick ANY account. A token minted
// for another account reads that account's calendar, or drafts into its
// mailbox, under this mailbox's name, with nothing on screen to say so. The
// same account is the stored UPN, or the stored address as either the mail or
// the UPN: a mailbox connected before UPNs were recorded stored only the
// address, which was the mail, or the UPN when there was no mail.
function accountDecision(stored, me, words) {
  const failed = (words && words.failed) || 'The sign-in was not accepted';
  const retry = (words && words.retry) || 'Try again';
  const refused = (detail, reason) => ({ error: `${failed}: ${detail}`, detail, reason });
  const email = signInName(stored && stored.email);
  const upn = signInName(stored && stored.upn);
  if (!email && !upn) {
    return refused('this mailbox has no stored address to check the sign-in against. Remove the mailbox and connect it again.', 'unstored');
  }
  const json = me && me.ok === true && me.json && typeof me.json === 'object' ? me.json : null;
  if (!json || typeof json.id !== 'string' || !json.id) {
    const status = me && typeof me.status === 'number' ? me.status : 0;
    return refused(`could not confirm which account signed in (HTTP ${status}).`, 'unconfirmed');
  }
  const lower = (v) => (v ? v.toLowerCase() : '');
  const gotMail = lower(signInName(json.mail));
  const gotUpn = lower(signInName(json.userPrincipalName));
  const same = (!!upn && gotUpn === lower(upn))
    || (!!email && (gotMail === lower(email) || gotUpn === lower(email)));
  if (!same) {
    // Named by UPN first on both sides: that is the name the Microsoft account
    // picker lists, so it is the one the operator can find and choose there.
    const who = signInName(json.userPrincipalName) || signInName(json.mail) || 'an account with no address';
    const pick = upn || email;
    return refused(`Microsoft signed in as ${who}, not ${pick}. ${retry} and choose ${pick} in the Microsoft window. If that window does not offer ${pick}, remove this mailbox and connect it again.`, 'mismatch');
  }
  return { userId: json.id, upn: signInName(json.userPrincipalName) };
}

// The wording of the broker's own refusals. The check runs inside whatever
// asked for the sign-in - a switch, the calendar feed, an agent's mail tool -
// so it names none of them.
const CHECK_WORDS = { failed: 'Nothing was kept from this Microsoft sign-in', retry: 'Sign in again' };

// A refusal the broker throws. message stands on its own, for callers that show
// it as it is (an agent's tool result, the calendar feed); detail is the same
// advice without the leading "Nothing was kept ..." clause, for a caller that
// puts its own prefix in front (see accountRefusalMessage).
function checkFailure(detail, code) {
  const e = new Error(`${CHECK_WORDS.failed}: ${detail}`);
  e.code = code;
  e.detail = detail;
  return e;
}

// The account check graph-auth runs after EVERY authorization of a profile
// that carries expect, silent or interactive, before anything is stored: main
// passes it to GraphAuth as verifyAccount. accessToken is the token the
// authorization just issued; graphEndpoint is the Graph host of the profile's
// cloud; get is graph-auth's own GET, so the request goes out the way its token
// requests do.
//
// Returns the confirmed account { id, mail, userPrincipalName }, or null when
// the profile names no account to expect, in which case nothing is requested.
// Throws, so the broker keeps nothing: code 'wrong-account' with the advice
// accountDecision gives when another account signed in, or code
// 'account-unconfirmed' when /me could not be read. The switches check again
// with confirmSignIn, because a switch can be served from a refresh token with
// no authorization at all.
//
// The authorization that got here is already spent - its code cannot be used
// twice - so a refusal costs the operator another sign-in, possibly another
// trip through the window. A throttled or briefly unavailable Graph (429, 5xx,
// a dropped connection, no answer within ACCOUNT_CHECK_TIMEOUT_MS) is not a
// reason to throw that away, so those are asked again, up to
// ACCOUNT_CHECK_RETRIES more times, waiting as long as Retry-After asks but no
// more than ACCOUNT_CHECK_MAX_WAIT_MS. If Microsoft still is not answering,
// the refusal says so and to try again shortly: it is not something an
// administrator could fix. sleep is injectable so the tests do not wait.
const ACCOUNT_CHECK_TIMEOUT_MS = 15_000;
const ACCOUNT_CHECK_RETRIES = 2;
const ACCOUNT_CHECK_MAX_WAIT_MS = 5_000;

function retryWaitMs(retryAfter, attempt) {
  // Number(null) and Number('') are 0, which would retry at once; only a
  // header that actually names seconds counts.
  const seconds = typeof retryAfter === 'string' && retryAfter.trim() ? Number(retryAfter) : NaN;
  const asked = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 1000 * (attempt + 1);
  return Math.min(asked, ACCOUNT_CHECK_MAX_WAIT_MS);
}

async function verifyMailboxAccount(profile, accessToken, { graphEndpoint, get, sleep } = {}) {
  const expect = mailboxExpect(profile && profile.expect);
  if (!expect.upn && !expect.email) return null;
  const wait = typeof sleep === 'function' ? sleep : (ms) => new Promise((r) => setTimeout(r, ms));
  const url = `${graphEndpoint}/v1.0/me?$select=id,mail,userPrincipalName`;
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' };
  let me = null;
  let lastFailure = null;
  for (let attempt = 0; attempt <= ACCOUNT_CHECK_RETRIES; attempt++) {
    let retryAfter = null;
    try {
      me = await get(url, headers, { timeoutMs: ACCOUNT_CHECK_TIMEOUT_MS });
      const status = me && typeof me.status === 'number' ? me.status : 0;
      if (!(status === 429 || status >= 500)) break;
      lastFailure = `HTTP ${status}`;
      retryAfter = me.retryAfter;
    } catch (e) {
      me = null;
      lastFailure = (e && e.name === 'TimeoutError') ? 'no answer' : (e && e.message) || String(e);
    }
    if (attempt === ACCOUNT_CHECK_RETRIES) {
      throw checkFailure(`Microsoft is not answering the check of which account signed in (${lastFailure}). Try again shortly.`, 'account-unconfirmed');
    }
    await wait(retryWaitMs(retryAfter, attempt));
  }
  const decision = accountDecision(expect, me, CHECK_WORDS);
  if (decision.error) throw checkFailure(decision.detail, decision.reason === 'mismatch' ? 'wrong-account' : 'account-unconfirmed');
  return { id: decision.userId, mail: signInName(me.json.mail), userPrincipalName: decision.upn };
}

// The message a switch fails with when the broker refused the account behind
// its sign-in (codes 'wrong-account' and 'account-unconfirmed'), or null for
// any other error, which the switch words itself. prefix is the switch's own,
// such as 'Calendar was not enabled'. The broker's refusal already says what to
// do, and no administrator can fix it, so the switch's consent-failure advice
// is not added, and the broker's own leading clause is dropped so the message
// has one prefix and ends in one full stop.
function accountRefusalMessage(prefix, err) {
  if (!err || (err.code !== 'wrong-account' && err.code !== 'account-unconfirmed')) return null;
  const detail = (typeof err.detail === 'string' && err.detail.trim()) || String(err.message || '').trim() || 'could not confirm which account signed in';
  const text = `${prefix}: ${detail}`;
  return text.endsWith('.') ? text : `${text}.`;
}

// The message a mailbox switch fails with when its sign-in ended for a reason
// no administrator caused, or null for any other error, which the switch words
// itself with its consent advice. prefix is the switch's own. Covers the
// account refusals above, a window the operator closed or left for three
// minutes, and a connection cleared mid-sign-in because the mailbox was
// switched off or removed from another window. One prefix, one full stop.
function switchFailureMessage(prefix, err) {
  const refused = accountRefusalMessage(prefix, err);
  if (refused) return refused;
  const code = err && err.code;
  if (code === 'window_closed') return `${prefix}: the Microsoft sign-in window was closed before sign-in finished. Nothing was changed.`;
  if (code === 'timeout') return `${prefix}: the Microsoft sign-in did not finish in time. Nothing was changed.`;
  if (code === 'cleared') return `${prefix}: the mailbox was switched off or removed while Microsoft was signing in, so nothing was kept.`;
  return null;
}

// What main does with a confirmed account (graph-auth's onAccountConfirmed):
// records its UPN on the stored mailbox the profile belongs to, when missing or
// different, so a mailbox connected before UPNs were kept gains one the next
// time any of its sign-ins succeeds. Returns whether anything changed.
function recordConfirmedUpn(mailboxes, profile, me) {
  const pid = profile && typeof profile.id === 'string' ? profile.id : '';
  if (!pid.startsWith(PROFILE_PREFIX)) return false;
  const id = pid.slice(PROFILE_PREFIX.length);
  const mbx = (Array.isArray(mailboxes) ? mailboxes : []).find((m) => m && m.id === id);
  return recordUpn(mbx, me && me.userPrincipalName);
}

// Asks who signed in, on the resource whose token was just minted, and decides
// with accountDecision. Silent only: User.Read is in every mailbox scope string,
// so that token can always answer, and this must never open a second window.
// graph is a GraphClient and profile the mailbox auth profile. The switches run
// it even though the broker checks every authorization, because a switch can
// be served from a refresh token that no authorization in this session minted.
async function confirmSignIn(graph, profile, resource, stored, words) {
  let me;
  try {
    me = await graph.request(profile, 'GET', '/me', { resource, query: { $select: 'id,mail,userPrincipalName' }, allowInteractive: false });
  } catch (e) {
    const failed = (words && words.failed) || 'The sign-in was not accepted';
    return { error: `${failed}: could not confirm which account signed in (${(e && e.message) || e}).` };
  }
  return accountDecision(stored, me, words);
}

// Records on the stored mailbox the UPN GET /me returned, when there is one and
// it differs from what is stored, so later silent sign-ins are hinted with it.
// Returns whether anything changed. The caller saves the store.
function recordUpn(mbx, upn) {
  const name = signInName(upn);
  if (!mbx || typeof mbx !== 'object' || !name || mbx.upn === name) return false;
  mbx.upn = name;
  return true;
}

module.exports = {
  signInName, mailboxExpect, mailboxLoginHint, mailboxAuthProfile, accountDecision, confirmSignIn, recordUpn,
  verifyMailboxAccount, recordConfirmedUpn, accountRefusalMessage, switchFailureMessage,
};
