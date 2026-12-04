// A usage limit is weather, not a verdict on the work.
//
// Three engines reach the same wall in three different shapes and Flightdeck
// used to read all three as "the run ended unexpectedly":
//
//   Claude  emits a structured rate_limit_event carrying the RESET TIME, and
//           may also stamp 'rate_limit' on an assistant message. Both were
//           dropped on the floor by the stream loop.
//   Codex   has one field, a free-text message. No status, no Retry-After, no
//           reset time anywhere in its event union. So the text can say THAT it
//           is a limit; it can never be trusted to say WHEN the window reopens.
//   Custom  is plain HTTP, so Retry-After is right there - and was parsed,
//           clamped to 30 seconds, slept on and then forgotten.
//
// This module is the one place that decides "that was a usage limit", what the
// reset time is if anything knows it, and how to say so to the operator. It is
// deliberately pure: no I/O, no clock beyond Date.now(), nothing to stub.
//
// WHAT IT WILL NOT DO. It never parses a duration out of provider prose. A
// reset time is taken only from a structured field - Claude's resetsAt, an HTTP
// Retry-After header - because a regex over an English sentence that a provider
// is free to reword is a number that will be wrong silently, and a wrong reset
// time is worse than none: it produces a hold that ends too early and a second
// failed run the operator did not ask for. Codex therefore gets a wait the
// OPERATOR sets, and the brief says plainly that the engine reported no reset
// information.
'use strict';
const { clip } = require('./values');

const ENGINE_LABEL = { claude: 'Claude', codex: 'Codex', custom: 'the Custom API provider' };

// The longest a profile may sit held waiting for a window to reopen before
// Flightdeck stops waiting and tells the operator instead. Operator decision 4.
const MAX_HOLD_MS = 2 * 60 * 60 * 1000;
// Below this a Retry-After is an ordinary burst throttle that the request-level
// retries already cover, not a spent quota worth holding the profile for.
const THROTTLE_MS = 60 * 1000;

// Phrases that mean "you have spent your allowance". Kept narrow on purpose:
// everything here is about an ACCOUNT's budget over time.
const LIMIT_PHRASES = [
  /\busage limit\b/i,
  // No trailing \b: "rate_limit_error" is the single most common wording and an
  // underscore is a word character, so \b after "limit" would not match it.
  /\brate[ _-]?limit/i,
  /\bquota\b/i,
  /\btoo many requests\b/i,
  /\binsufficient[ _-]?quota\b/i,
  /\bout of (credits?|usage|tokens for)\b/i,
  /\bcredits? (exhausted|required|remaining)\b/i,
  /\b(weekly|daily|hourly|monthly|five[ -]?hour|5[ -]?hour|seven[ -]?day|7[ -]?day|plan|account|spend(ing)?) limit\b/i,
  /\byou(?:'ve| have)? (?:reached|hit|used up|exceeded)\b/i,
  /\blimit (?:reached|exceeded)\b/i,
  /\bupgrade (?:your )?plan\b/i,
  /\bresets? (?:at|in|on)\b/i,
  /\bhttp[ _]?429\b/i,
  /(^|[^0-9])429([^0-9]|$)/,
];

// Limits that are NOT usage limits, and would be a disastrous thing to hold a
// profile for: they are about one request's size or one run's shape, and they
// will fail identically in five hours. Every one of these words also appears in
// real usage-limit prose ("token limit", "limit reached"), so this list is
// checked FIRST and wins.
const NOT_USAGE = [
  /\bcontext (?:window|length|limit)\b/i,
  /\bmax(?:imum)?[ _-]?(?:output[ _-]?)?tokens\b/i,
  /\btoken limit\b/i,
  /\btoo (?:long|large)\b/i,
  /\bmaximum length\b/i,
  /\bmax[ _-]?turns\b/i,
  /\bstep (?:budget|limit|cap)\b/i,
  /\bmax[ _-]?budget\b/i,
  /\brate this\b/i,
];

// Does this text say an ACCOUNT ran out of allowance?
//
// Two hits required when the only evidence is a bare "429" or a lone "quota",
// because both appear in unrelated prose (a tool result quoting a status code,
// a Graph error about a mailbox quota). A phrase that can only mean an account
// budget - "usage limit", "too many requests" - stands on its own.
function looksLikeUsageLimit(text) {
  const t = String(text == null ? '' : text);
  if (!t.trim()) return false;
  for (const re of NOT_USAGE) if (re.test(t)) return false;
  const strong = /\busage limit\b|\btoo many requests\b|\brate[ _-]?limit|\binsufficient[ _-]?quota\b|\b(weekly|daily|hourly|monthly|five[ -]?hour|5[ -]?hour|seven[ -]?day|7[ -]?day|plan|account|spend(ing)?) limit\b|\bupgrade (?:your )?plan\b|\bout of (credits?|usage|tokens for)\b/i;
  if (strong.test(t)) return true;
  let hits = 0;
  for (const re of LIMIT_PHRASES) if (re.test(t)) hits++;
  return hits >= 2;
}

// A SPENT ALLOWANCE, which is a narrower thing than "a 429 happened".
//
// On the custom engine Flightdeck owns the loop, so it sees both the status and
// the body, and the two say different things. "Rate limited" and "too many
// requests" are what an ordinary BURST throttle says - the request arrived too
// fast, the next one in a second or two is fine, and the bounded retries plus
// the feed-the-model-and-carry-on path already handle it correctly. Treating
// that as a usage limit would end turns that used to finish.
//
// A spent allowance says something else: quota, credits, plan, billing, a named
// period. That is the one that does not come back for hours, and it is the one
// worth ending the turn and telling the operator about. The other structural
// signal is a Retry-After longer than the retry budget could ever cover, which
// the caller supplies.
function looksLikeSpentAllowance(text) {
  const t = String(text == null ? '' : text);
  if (!t.trim()) return false;
  for (const re of NOT_USAGE) if (re.test(t)) return false;
  // No bare 'billing', 'payment' or 'credit'. Low-tier OpenAI and Groq burst
  // throttles end with an upsell footer pointing at the billing page ("add a
  // payment method", "upgrade ... /settings/billing"), and those words alone
  // turned a 20 second per-minute throttle into a spent allowance that ended
  // the turn. The balance wordings below say the money is actually gone, in
  // either order ("insufficient balance", "balance is insufficient"), and a
  // bare mention of a balance field is not among them.
  return /\bquota\b|\busage limit\b|\bupgrade (?:your )?plan\b|\bout of (?:credits?|usage)\b|\binsufficient[ _-]?(?:credits?|balance|funds)\b|\bcredits? (?:exhausted|required|remaining)\b|\b(?:no|zero) (?:credits?|balance)\b|\bbalance (?:is )?(?:insufficient|exhausted|too low)\b|\b(?:weekly|daily|hourly|monthly|five[ -]?hour|5[ -]?hour|seven[ -]?day|7[ -]?day|plan|account|spend(?:ing)?|usage) limit\b|\bexceeded your (?:current|monthly|daily)\b/i.test(t);
}

// A resetsAt from the SDK is "a number" with no documented unit, and the
// control-request form of the same fact is an ISO string. Normalise all three
// rather than guessing once: anything below 1e12 is too small to be a
// millisecond epoch in this century, so it is seconds.
function resetMs(value) {
  if (value == null) return null;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
}

function record(engine, fields = {}) {
  return {
    kind: 'usage-limit',
    engine: ENGINE_LABEL[engine] ? engine : 'claude',
    source: fields.source || 'text',
    scope: fields.scope || null,
    resetsAt: resetMs(fields.resetsAt),
    detail: clip(fields.detail, 400),
    at: Number.isFinite(fields.at) ? fields.at : Date.now(),
  };
}

// Claude's structured event. `allowed_warning` is deliberately NOT a limit: the
// doc says the event fires whenever the info CHANGES, so a warning arrives
// before the wall and turning it into a hold would stop a run that still had
// turns left in it. It is returned as a warning so the operator can see it.
//
// EXTRA USAGE IS NOT THE WALL EITHER. A plan with extra usage enabled that runs
// past its window gets status 'rejected' with overageStatus 'allowed' (the CLI
// derives isUsingOverage from exactly that pair), and its requests keep
// succeeding, billed to extra usage. The CLI's own UI shows no error in that
// state. Reading the bare 'rejected' as the wall reported a turn that finished
// as a failed one, filed it as interrupted, and armed a hold that re-sent the
// same request at the operator's overage cost. So an overage the account is
// riding out is nothing, an overage that is itself nearly spent is a warning
// about the overage allowance, and only overageStatus 'rejected' (or no
// overage at all) is the wall. When the extra usage runs out, the CLI emits a
// changed event with overageStatus 'rejected', or an assistant 'rate_limit'
// error, and that is caught as before.
function fromRateLimitInfo(info, at) {
  if (!info || typeof info !== 'object') return null;
  const status = info.status === 'rejected' || info.status === 'allowed_warning' ? info.status : 'allowed';
  if (status === 'allowed') return null;
  const onOverage = info.isUsingOverage === true
    || (status === 'rejected' && (info.overageStatus === 'allowed' || info.overageStatus === 'allowed_warning'));
  if (onOverage) {
    if (info.overageStatus !== 'allowed_warning') return null;
    const warn = record('claude', {
      source: 'rate_limit_event',
      scope: 'overage',
      resetsAt: info.overageResetsAt != null ? info.overageResetsAt : info.resetsAt,
      at,
    });
    warn.warning = true;
    return warn;
  }
  const rec = record('claude', {
    source: 'rate_limit_event',
    scope: typeof info.rateLimitType === 'string' ? info.rateLimitType : null,
    resetsAt: info.resetsAt != null ? info.resetsAt : info.overageResetsAt,
    at,
  });
  rec.warning = status === 'allowed_warning';
  if (Number.isFinite(Number(info.utilization))) rec.utilization = Number(info.utilization);
  return rec;
}

// The 'rate_limit' value on SDKAssistantMessageError. It carries no reset time
// of its own, so the last rate_limit_event seen on this run supplies one when
// there was one.
function fromAssistantError(error, lastInfo, at) {
  if (error !== 'rate_limit') return null;
  const rec = record('claude', {
    source: 'assistant_error',
    scope: lastInfo && typeof lastInfo.rateLimitType === 'string' ? lastInfo.rateLimitType : null,
    resetsAt: lastInfo ? (lastInfo.resetsAt != null ? lastInfo.resetsAt : lastInfo.overageResetsAt) : null,
    at,
  });
  rec.warning = false;
  return rec;
}

// An OpenAI-compatible HTTP response. `retryAfter` is the header already parsed
// to milliseconds by the caller (src/assistant.js retryAfterMs), which is the
// value that used to be clamped to 30 seconds and thrown away.
//
// A 429 with no quota wording and no Retry-After, or one whose Retry-After is
// inside the retry budget, is a BURST THROTTLE and stays exactly what it was: a
// retryable blip the model can be told about and carry on from. Only a spent
// allowance becomes a usage limit.
function fromHttp(status, detail, retryAfter, at) {
  const code = Number(status) || 0;
  const text = String(detail || '');
  const longWait = Number.isFinite(retryAfter) && retryAfter > THROTTLE_MS;
  const quotaText = looksLikeSpentAllowance(text);
  // 402 is Payment Required, so it is a spent allowance whatever its body says
  // (DeepSeek's empty prepaid balance is a bare "Insufficient Balance"). It is
  // never a bad key, URL or model id, and reading it as one told the operator
  // to check the connection's settings and offered no other engine. It has no
  // Retry-After to hold on, so it holds only on a wait the operator set.
  if (code === 402) {
    // Falls through to the record below.
  } else if (code === 403 || code === 401) {
    // 401 and 403 are not retried at all, and are configuration failures
    // unless the body says otherwise - a bad key must never become a two hour
    // hold.
    if (!quotaText) return null;
  } else if (code !== 429) {
    if (!quotaText || !longWait) return null;
  } else if (Number.isFinite(retryAfter) && retryAfter <= THROTTLE_MS) {
    // A 429 whose Retry-After is inside the retry budget is a burst throttle
    // whatever its body says, which is the rule in the comment above. A spent
    // allowance does not come back within a minute, so it does not send a
    // Retry-After that short, and one that does is worth the retries.
    return null;
  } else if (!quotaText && !longWait) {
    return null;
  }
  const rec = record('custom', {
    source: Number.isFinite(retryAfter) ? 'retry_after' : 'text',
    resetsAt: Number.isFinite(retryAfter) && retryAfter >= 0 ? Date.now() + retryAfter : null,
    detail: text ? `HTTP ${code}: ${text}` : `HTTP ${code}`,
    at,
  });
  rec.warning = false;
  rec.status = code;
  return rec;
}

// The text form, for the two engines that can only ever offer text. Returns a
// record with NO reset time: see the header. `null` means "this is not a usage
// limit", which is the answer that keeps ordinary failures ordinary.
function fromText(engine, text, at) {
  if (!looksLikeUsageLimit(text)) return null;
  const rec = record(engine, { source: 'text', detail: text, at });
  rec.warning = false;
  return rec;
}

function pad(n) { return (n < 10 ? '0' : '') + n; }

// "in 3 h 12 min (about 18:42)". Local time, because the operator reads it and
// every other time in the panel is local.
function untilText(resetsAt, now) {
  const at = resetMs(resetsAt);
  if (at == null) return null;
  const ms = at - (Number.isFinite(now) ? now : Date.now());
  const when = new Date(at);
  const clock = pad(when.getHours()) + ':' + pad(when.getMinutes());
  if (ms <= 0) return 'now (the reset time has already passed, at ' + clock + ')';
  const mins = Math.round(ms / 60000);
  if (mins < 1) return 'in under a minute (about ' + clock + ')';
  if (mins < 60) return 'in ' + mins + ' min (about ' + clock + ')';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return 'in ' + h + ' h' + (m ? ' ' + m + ' min' : '') + ' (about ' + clock + ')';
}

const SCOPE_LABEL = {
  five_hour: 'the 5-hour window',
  seven_day: 'the 7-day window',
  seven_day_opus: 'the 7-day Opus window',
  seven_day_sonnet: 'the 7-day Sonnet window',
  seven_day_overage_included: 'the 7-day included-overage window',
  overage: 'the overage allowance',
};

// One sentence for the operator, and it must be distinguishable at a glance
// from "the run failed": the whole point of classifying this is that nothing is
// wrong with the work.
function describe(rec, now) {
  if (!rec) return '';
  const who = ENGINE_LABEL[rec.engine] || rec.engine;
  // Every sentence below STARTS with the label, and the Custom API one ("the
  // Custom API provider") is worded to sit mid-sentence, so capitalise it here
  // rather than change a label that reads right everywhere else.
  const Who = who ? String(who).charAt(0).toUpperCase() + String(who).slice(1) : who;
  const scope = rec.scope && SCOPE_LABEL[rec.scope] ? ' for ' + SCOPE_LABEL[rec.scope] : '';
  if (rec.warning) {
    const until = untilText(rec.resetsAt, now);
    return `${Who} is close to its usage limit${scope}` + (until ? `, which resets ${until}` : '') + '. Nothing has failed yet.';
  }
  const until = untilText(rec.resetsAt, now);
  const head = `${Who} has reached its usage limit${scope}, so this turn did not run. This is the account's allowance, not a problem with the work.`;
  if (until) return head + ` The window reopens ${until}.`;
  return head + ` ${Who} reported no reset time, so Microsoft Dev Console does not know when the window reopens.`;
}

// How long Flightdeck may hold for this limit, or null when it must not hold at
// all. Capped at MAX_HOLD_MS (decision 4). A limit with no reset time uses the
// operator's fixed wait (decision 5) and only when they set one.
function holdMs(rec, opts = {}) {
  if (!rec || rec.warning) return null;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const cap = Number.isFinite(opts.maxMs) && opts.maxMs > 0 ? opts.maxMs : MAX_HOLD_MS;
  const at = resetMs(rec.resetsAt);
  if (at != null) {
    const ms = at - now;
    if (ms <= 0) return 0;
    // Longer than the cap is NOT silently shortened into a resume that runs
    // into the same closed window. The caller is told it cannot hold.
    return ms > cap ? null : ms;
  }
  const fixed = Number(opts.fixedWaitMs);
  if (!Number.isFinite(fixed) || fixed <= 0) return null;
  return Math.min(fixed, cap);
}

// ---------------------------------------------------------------------------
// THE SHAPE OF AN ENDING, so the first real limit settles what nobody has seen.
// ---------------------------------------------------------------------------
//
// Everything above is built on a reading of two SDKs' type definitions, not on
// a limit anyone has watched arrive. Three things are still guesses: which
// message shape a real claude.ai limit produces in headless mode (a result
// message with a non-success subtype, or a thrown error), what a Codex limit
// says word for word, and whether any OpenAI-compatible gateway sends
// Retry-After on a spent quota rather than only on a burst. Guessing again next
// time is the failure mode this avoids.
//
// WHAT IS RECORDED IS THE SHAPE, NEVER THE CONTENT. No transcript text, no
// prompt, no tool argument, no URL, no account, no token. Provider error text
// is not logged either, because an error message is a place a path, a mailbox
// address or a bearer token can end up by accident. Instead the text is reduced
// to which members of a FIXED vocabulary it contained - a list written here, in
// this file, that cannot grow to include anything a tenant typed.
// Weighted towards the words that would tell us the classifier missed a real
// limit, because that is the row this log exists for: "you have used up your
// allowance for today" is exactly the kind of Codex wording that matches none
// of the phrases above it in this file, and a line saying only "try again"
// would not be enough to fix that.
const SHAPE_WORDS = [
  'usage', 'limit', 'quota', 'rate', '429', 'reset', 'retry', 'credit', 'plan',
  'billing', 'payment', 'too many', 'exceeded', 'upgrade', 'try again',
  'allowance', 'used up', 'remaining', 'balance', 'throttl', 'overage',
  'subscription', 'tier', 'concurrent', 'insufficient', 'weekly', 'daily',
  'session', 'thread', 'conversation', 'resume', 'expired', 'not found',
  'token', 'context', 'overload', 'capacity', 'unavailable', 'timeout', 'abort',
];

function vocabulary(text) {
  const t = String(text == null ? '' : text).toLowerCase();
  return SHAPE_WORDS.filter((w) => t.includes(w));
}

// Which FORM a reset time arrived in, which is the single most useful unknown:
// the SDK types it as "a number" with no unit and the control-request form of
// the same fact is an ISO string, so resetMs above has to guess from magnitude.
// One real observation replaces that guess.
function resetForm(value) {
  if (value == null) return 'absent';
  if (typeof value === 'string') return Number.isFinite(Date.parse(value)) ? 'iso' : 'unparsable';
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 'unparsable';
  return n < 1e12 ? 'seconds' : 'ms';
}

function tag(v) {
  // Only ever an enum-ish token from the provider's own vocabulary (a message
  // type, a subtype, an error code, an HTTP status). Clipped and stripped of
  // anything that could carry a path, an address or a separator.
  const s = String(v == null ? '' : v).replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 40);
  return s || '-';
}

// One flat record. `ending` is how the turn finished from Flightdeck's point of
// view; everything else is what the engine actually put on the wire.
function shape(fields = {}) {
  const out = {
    engine: ENGINE_LABEL[fields.engine] ? fields.engine : 'claude',
    ending: tag(fields.ending || 'unknown'),
    // Did the classifier in this file recognise it? The whole point of the log
    // is the rows where this is false and something limit-shaped is present.
    classified: fields.classified === true,
    warning: fields.warning === true,
  };
  if (fields.messageType) out.msgType = tag(fields.messageType);
  if (fields.subtype) out.subtype = tag(fields.subtype);
  if (fields.assistantError) out.assistantError = tag(fields.assistantError);
  if (fields.status != null) out.status = tag(fields.status);
  if (fields.rateLimitStatus) out.rlStatus = tag(fields.rateLimitStatus);
  if (fields.rateLimitType) out.rlType = tag(fields.rateLimitType);
  if ('resetsAt' in fields) out.resetForm = resetForm(fields.resetsAt);
  if (fields.retryAfterForm) out.retryAfterForm = tag(fields.retryAfterForm);
  if (fields.text != null) {
    const words = vocabulary(fields.text);
    out.words = words.length ? words.join('+') : 'none';
    // Length is shape, not content, and it separates "a sentence" from "a stack
    // trace" when the words alone are ambiguous.
    out.textLen = String(fields.text).length;
  }
  return out;
}

// One line, key=value, greppable, ASCII. Deliberately not JSON: this is read by
// a person asking one question, and a torn line must stay readable.
function diagLine(rec, at) {
  const ts = new Date(Number.isFinite(at) ? at : Date.now()).toISOString();
  const parts = [];
  for (const [k, v] of Object.entries(rec || {})) parts.push(k + '=' + String(v));
  return '[' + ts + '] ' + parts.join(' ') + '\n';
}

// Is this ending worth a line at all? A clean success is not: it answers no
// question and a line per turn would bury the rows that do.
//
// A WARNING IS worth one, and that is the cheapest part of this: allowed_warning
// carries resetsAt and arrives BEFORE the wall, so the form of the reset time -
// the biggest single unknown - can be settled without anyone ever hitting a
// limit at all.
function worthRecording(rec) {
  if (!rec) return false;
  if (rec.classified || rec.warning) return true;
  return rec.ending !== 'ok';
}

module.exports = {
  looksLikeUsageLimit,
  looksLikeSpentAllowance,
  shape,
  diagLine,
  resetForm,
  vocabulary,
  worthRecording,
  SHAPE_WORDS,
  fromRateLimitInfo,
  fromAssistantError,
  fromHttp,
  fromText,
  describe,
  untilText,
  holdMs,
  resetMs,
  ENGINE_LABEL,
  MAX_HOLD_MS,
  THROTTLE_MS,
};
