// log_query: a read-only KQL query against one Log Analytics workspace,
// through the Azure Monitor Logs query API.
//
// WHY A TOOL OF ITS OWN. Sentinel triage, incident work and most monitoring
// playbooks need KQL. azure_read cannot send it: Microsoft documents no Azure
// Resource Manager route for a workspace query, only the Logs query API on its
// own host (api.loganalytics.io, api.loganalytics.us in Azure Government) with
// its own token audience, and azure_read refuses any POST it does not know to
// be a read. So agents ran every query through az in the shell, which raises a
// card per query in Approve mode, is refused in a background run, and ran with
// no check at all in Auto-run. The query API only reads, so this is a read.
//
// Documented shape (learn.microsoft.com/azure/azure-monitor/logs/api/overview):
// POST /v1/workspaces/{workspaceId}/query, body { query, timespan }, no
// api-version; the answer is { tables: [{ name, columns: [{name, type}],
// rows: [[...]] }] }.
//
// What it returns is OUTSIDE-WRITTEN TEXT: sign-in user agents, command lines,
// mail subjects, alert descriptions. log_query is in UNTRUSTED_SOURCE_TOOLS for
// that reason (src/assistant.js).
'use strict';

// The workspace id the query API takes is the workspace's customerId, a GUID
// (properties.customerId on the ARM resource), not its name or resource id.
// Held to exactly that shape, so the id can never add a path segment.
const WORKSPACE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// An ISO 8601 duration such as PT12H, P1D or P7DT12H. The query API also takes
// start/end intervals, but a duration is all a sweep needs and is simple to
// hold to a shape.
const TIMESPAN_RE = /^P(?=\d|T\d)(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+S)?)?$/;

// KQL that reaches OUT. The query API cannot change the workspace, but these
// make the service contact an address the query names: externaldata and
// external_table read from storage URLs; every *_request plugin
// (http_request, http_request_post, sql_request, cosmosdb_sql_request and the
// rest) calls another service; and adx() queries an Azure Data Explorer
// cluster by URL, where a join can push local values into the remote query
// (cluster() and database() are how such a query addresses it). A query
// written after the model read a hostile log line could put tenant data into
// that address. A sweep never needs them, so they are refused rather than
// reasoned about.
//
// workspace(), app() and resource() stay allowed: they read other Log
// Analytics and Application Insights resources the signed-in operator can
// already read, send nothing out, and are how a multi-workspace sweep is
// written. arg() reads the tenant's own Azure Resource Graph.
//
// Matched case-insensitively on word boundaries, and the addressing functions
// only when called, so a column named "database" does not trip it; a query
// refused by mistake can be rewritten, a query let through by mistake cannot
// be taken back.
//
// The addressing functions FAIL CLOSED around comments. KQL lets a // comment
// sit between a function's name and its bracket ("adx // note" then "(...)"
// on the next line), and which characters end a comment (a lone carriage
// return, a Unicode line separator) is the query engine's to decide, not
// ours. So after the name, any run of characters that cannot continue an
// expression (spaces, line breaks of every kind, other separators) followed
// by a bracket OR by "//" is refused. A column named "database" followed by
// a comment is refused with it; that is rare and easy to rewrite. Comments
// are not stripped first, because // also appears inside the URL strings
// these calls take. The bare words above are matched wherever they appear,
// comments included.
const REACHES_OUT_RE = /\b(externaldata|external_table|\w*_request(?:_post)?)\b|\b(adx|cluster|database)[^\w(|,;=)\]'".]*(?:\(|\/\/)/i;

// Longest query accepted. Real sweep queries are a few hundred characters; a
// very long one is more likely pasted log text than a query.
const QUERY_MAX = 10000;

// What the model is handed back. Rows beyond the cap are counted, not shown,
// and every cell is clipped, so one wide column cannot fill the context.
const ROWS_DEFAULT = 200;
const ROWS_MAX = 1000;
const CELL_MAX = 500;
const TEXT_MAX = 60000;

/**
 * Why a call must not be sent, or null when it may. Checks the workspace id,
 * the query and the timespan, all before a token is minted.
 */
function refusal({ workspaceId, query, timespan } = {}) {
  if (typeof workspaceId !== 'string' || !WORKSPACE_ID_RE.test(workspaceId.trim())) {
    return 'workspaceId must be the workspace\'s customerId, a GUID (properties.customerId on the workspace, readable with azure_read), not its name or resource id.';
  }
  return kqlRefusal(query, { tool: 'log_query', reads: 'Log Analytics', also: ' workspace(), app() and resource() are allowed for other workspaces.' })
    || timespanRefusal(timespan);
}

/**
 * The query checks every KQL tool shares (log_query here, hunting_query in
 * src/hunting-query.js): not empty, not over QUERY_MAX, and nothing that
 * reaches out (REACHES_OUT_RE). One function, so the two tools can never
 * disagree about what a query may do. `tool`, `reads` and `also` only shape
 * the sentence the model is given.
 */
function kqlRefusal(query, { tool, reads, also = '' }) {
  if (typeof query !== 'string' || !query.trim()) return 'query is empty.';
  if (query.length > QUERY_MAX) return `The query is ${query.length} characters; the limit is ${QUERY_MAX}. Narrow it.`;
  const out = REACHES_OUT_RE.exec(query);
  if (out) {
    return `Refused before it was sent: the query uses ${out[1] || out[2] + '()'}, which makes the service contact an address in the query. ${tool} only reads ${reads}; it never reaches out from it.${also}`;
  }
  return null;
}

/** Why a timespan cannot be sent, or null. Absent or empty is fine. */
function timespanRefusal(timespan) {
  if (timespan !== undefined && timespan !== null && timespan !== '' && (typeof timespan !== 'string' || !TIMESPAN_RE.test(timespan))) {
    return 'timespan must be an ISO 8601 duration such as PT12H, P1D or P7D.';
  }
  return null;
}

/** The request path for a workspace id that passed refusal(). */
function queryPath(workspaceId) {
  return `/v1/workspaces/${workspaceId.trim().toLowerCase()}/query`;
}

/** The request body. A timespan is sent only when one was given. */
function queryBody({ query, timespan }) {
  return timespan ? { query, timespan } : { query };
}

function cell(v) {
  let s;
  if (v === null || v === undefined) s = '';
  else if (typeof v === 'object') { try { s = JSON.stringify(v); } catch { s = String(v); } }
  else s = String(v);
  // One line per row: a cell's own line breaks and pipes would break the
  // table. Every kind of break counts, not only \n: a lone \r or a Unicode
  // line or paragraph separator also starts a new line for some readers, and
  // log text is written by whoever caused the event.
  s = s.replace(/\r\n|[\r\n\u2028\u2029]/g, ' ').replace(/\|/g, '/');
  return s.length > CELL_MAX ? s.slice(0, CELL_MAX - 3) + '...' : s;
}

/**
 * The query API's answer as text the model can read: each table as a header
 * line and one line per row, columns separated by " | ". maxRows caps the
 * rows shown per table (default 200, at most 1000); what was left out is
 * counted. A body that is not the documented shape is returned as an error.
 */
function formatResult(json, { maxRows } = {}) {
  const cap = Number.isInteger(maxRows) && maxRows > 0 ? Math.min(maxRows, ROWS_MAX) : ROWS_DEFAULT;
  const tables = json && Array.isArray(json.tables) ? json.tables : null;
  if (!tables) return { ok: false, text: 'The query API answered without a tables array.' };
  const lines = [];
  for (const t of tables) {
    const cols = Array.isArray(t && t.columns) ? t.columns.map((c) => String((c && c.name) || '')) : [];
    const rows = Array.isArray(t && t.rows) ? t.rows : [];
    // A caller that converted only the rows it shows passes the real count.
    const total = t && Number.isInteger(t.totalRows) && t.totalRows >= rows.length ? t.totalRows : rows.length;
    if (tables.length > 1) lines.push(`[${String((t && t.name) || 'table')}]`);
    lines.push(cols.join(' | '));
    for (const r of rows.slice(0, cap)) lines.push((Array.isArray(r) ? r : []).map(cell).join(' | '));
    lines.push(total > cap
      ? `(${total} rows; the first ${cap} are shown. Narrow the query, or summarize, rather than raising maxRows.)`
      : `(${total} row${total === 1 ? '' : 's'})`);
  }
  // A partial error: the API returns the rows it has with an error beside them.
  if (json.error && typeof json.error === 'object') {
    lines.push('The query API also reported: ' + cell(json.error.message || json.error.code || 'an error') + ' - the rows above may be incomplete.');
  }
  let text = lines.join('\n');
  if (text.length > TEXT_MAX) text = text.slice(0, TEXT_MAX) + '\n[... cut at ' + TEXT_MAX + ' characters. Narrow the query.]';
  return { ok: true, text };
}

module.exports = { refusal, kqlRefusal, timespanRefusal, queryPath, queryBody, formatResult, ROWS_DEFAULT, ROWS_MAX, QUERY_MAX, WORKSPACE_ID_RE, TIMESPAN_RE };
