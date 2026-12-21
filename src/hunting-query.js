// hunting_query: a read-only advanced hunting query in Microsoft Defender XDR,
// through Microsoft Graph's runHuntingQuery action.
//
// WHY A TOOL OF ITS OWN. The 2026-12-15 usage review found the Defender portal
// was the largest share of portal driving left: about 300 screenshots, clicks
// and snapshots on Advanced hunting, the device inventory, the vulnerability
// inventories and the security recommendations. There was no tool for any of
// it: graph_read sends only GET, and runHuntingQuery is a POST. Most of those
// pages are views over advanced hunting tables, so one KQL tool answers them.
//
// Documented shape (learn.microsoft.com/graph/api/security-security-
// runhuntingquery, v1.0, read 2026-12-15): POST /security/runHuntingQuery with
// { Query, Timespan }; Timespan is optional ISO 8601 and the service looks
// back 30 days without one. The answer is { schema: [{ name, type }],
// results: [{ <column>: value }] }. Available in the Global service, US
// Government L4 (GCC High) and L5 (DoD), not in China. Least-privileged
// delegated permission: ThreatHunting.Read.All. Limits (Graph security API
// overview): up to 100,000 rows, 50 MB, three minutes per request, and a
// per-tenant CPU quota that answers 429 when it is spent.
//
// THE QUERY CHECKS ARE log_query's (kqlRefusal in src/log-query.js), so the
// two KQL tools refuse exactly the same reach-out functions. Only a duration
// is accepted as the timespan, as for log_query.
//
// What it returns is OUTSIDE-WRITTEN TEXT: command lines, file names, mail
// subjects, alert titles. hunting_query is in UNTRUSTED_SOURCE_TOOLS for that
// reason (src/assistant.js).
'use strict';
const lq = require('./log-query');

const PATH = '/security/runHuntingQuery';
// The API gives up at three minutes; the client waits a little longer so the
// service's own timeout error is what comes back, not a bare client timeout.
const TIMEOUT_MS = 200 * 1000;

/** Why the call must not be sent, or null. Checked before a token is minted. */
function refusal({ query, timespan } = {}) {
  return lq.kqlRefusal(query, { tool: 'hunting_query', reads: 'Defender advanced hunting' })
    || lq.timespanRefusal(timespan);
}

/** The request body, with the documented casing. A timespan only when given. */
function body({ query, timespan }) {
  return timespan ? { Query: query, Timespan: timespan } : { Query: query };
}

/**
 * The answer in log_query's table shape, so one formatter serves both. Row
 * values are read by the schema's column names; Learn's own examples spell
 * the row keys in two casings, so a key that does not match exactly is
 * looked up without regard to case. Null when the body is not the documented
 * shape.
 */
function toTables(json, limit = Infinity) {
  if (!json || !Array.isArray(json.schema) || !Array.isArray(json.results)) return null;
  const columns = json.schema.map((c) => ({ name: String((c && (c.name || c.Name)) || ''), type: c && (c.type || c.Type) }));
  // Only the rows that will be shown are converted: the service can return
  // 100,000 of them. totalRows keeps the count the summary line reports.
  const rows = json.results.slice(0, limit).map((r) => {
    const row = r && typeof r === 'object' ? r : {};
    const lower = new Map(Object.keys(row).map((k) => [k.toLowerCase(), k]));
    return columns.map((c) => {
      if (Object.prototype.hasOwnProperty.call(row, c.name)) return row[c.name];
      const k = lower.get(c.name.toLowerCase());
      return k === undefined ? null : row[k];
    });
  });
  return { tables: [{ name: 'results', columns, rows, totalRows: json.results.length }] };
}

/** The answer as text the model can read, or why it could not be read. */
function formatResult(json, opts = {}) {
  const cap = Number.isInteger(opts.maxRows) && opts.maxRows > 0 ? Math.min(opts.maxRows, lq.ROWS_MAX) : lq.ROWS_DEFAULT;
  const t = toTables(json, cap);
  if (!t) return { ok: false, text: 'The hunting API answered without a schema and results.' };
  return lq.formatResult(t, opts);
}

// THE graph_write REFUSAL FAILS CLOSED. Matching the hunting route by parsing
// the path invited parser differentials: whatever the check resolved
// differently from graph-client's buildUrl or from Graph itself (a leading
// "//" read as a host, an escape decoded once more by the service) was a way
// past it. No legitimate Graph WRITE path contains "runHuntingQuery", so the
// rule is textual: the name in any case, in the path as written or
// percent-decoded (each escape on its own, round after round), is refused.
// The same for a $batch: a path that names $batch in any form has its whole
// body searched as text, whatever its structure or key casing. A refusal
// costs a rewrite; a hunting query let through skips every check refusal()
// makes.
const HUNTING_NAME_RE = /runhuntingquery/i;
const BATCH_NAME_RE = /\$batch/i;

// How many rounds of percent-decoding are tried. Each round decodes every
// escape once, so this covers an escape of an escape of an escape.
const DECODE_ROUNDS = 5;

/**
 * The text and each round of decoding it. Every %XX escape is decoded on its
 * own and a malformed one is left as it is: decodeURIComponent gives up on
 * the WHOLE string at the first bad escape, which let "%ZZ" in front of an
 * encoded name keep the name from ever being decoded.
 */
function forms(text) {
  const out = [text];
  let s = text;
  for (let k = 0; k < DECODE_ROUNDS; k++) {
    const next = s.replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
    if (next === s) break;
    out.push(next);
    s = next;
  }
  return out;
}

/** Whether a Graph path names the hunting action, in any spelling. */
function isHuntingRoute(p) {
  return typeof p === 'string' && forms(p).some((x) => HUNTING_NAME_RE.test(x));
}

/**
 * Whether a Graph write could run a hunting query: its own path names the
 * action, or its path names $batch and its body names the action anywhere.
 * graph_write refuses what this matches, so every hunting query passes
 * refusal() above.
 */
function writesHuntingQuery(p, body) {
  if (isHuntingRoute(p)) return true;
  if (typeof p !== 'string' || !forms(p).some((x) => BATCH_NAME_RE.test(x))) return false;
  let text;
  if (typeof body === 'string') text = body;
  else {
    try { text = JSON.stringify(body === undefined ? null : body); } catch { return true; }
  }
  // A JSON escape (\u0072unHuntingQuery) is resolved by parsing a string body.
  const parsed = [];
  if (typeof body === 'string') { try { parsed.push(JSON.stringify(JSON.parse(body))); } catch {} }
  return [text, ...parsed].some((t) => forms(t).some((x) => HUNTING_NAME_RE.test(x)));
}

/**
 * A note for a 403. With ThreatHunting.Read.All already consented on this
 * profile, consenting again cannot help, so the note names the role instead
 * of sending the agent to graph_elevate.
 */
function forbiddenNote(scopeConsented = false) {
  if (scopeConsented) {
    return 'ThreatHunting.Read.All is already consented for this profile, so the refusal is most likely the account\'s access to Defender data: Microsoft names Security Reader, Global Reader, Security Administrator and Global Administrator as roles that grant read access to advanced hunting. Tell the operator which account is signed in and that it needs one of them; do not call graph_elevate again.';
  }
  return 'Advanced hunting through Microsoft Graph needs the delegated permission ThreatHunting.Read.All, and the signed-in account needs access to Defender data (Microsoft names Security Reader, Global Reader, Security Administrator and Global Administrator as roles that grant read access to advanced hunting). If the error is a missing permission rather than a missing role, graph_elevate with scope ThreatHunting.Read.All adds it; then call hunting_query again.';
}

module.exports = { refusal, body, toTables, formatResult, forbiddenNote, isHuntingRoute, writesHuntingQuery, PATH, TIMEOUT_MS };
