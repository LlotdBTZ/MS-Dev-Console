// Calling the operator's OWN applications - what may be asked of each one, and
// how the asking is bounded.
//
// These are not Microsoft endpoints. They are applications the operator wrote,
// deployed behind Microsoft Entra, and already manages the Azure resources of
// from Flightdeck. What was missing was any way to reach INSIDE them: an agent
// could fix a portal's sign-in and deploy it, then had to ask the operator to
// press Approve by hand, because it could not call the thing it had just
// shipped.
//
// WHICH applications, and where they live, is not here. The hosts, the
// audiences and the display names come from the operator's own private
// configuration (local-portals.json, app data, excluded from the packaged
// build). What IS here is the request contract for each KIND of application:
// which routes may be read and which named writes exist. That has to be in the
// product, because it is the thing being enforced, and a rule that lives in a
// configuration file is a rule anyone holding the file can widen.
//
// THE TOKEN. src/graph-auth.js mints one from the profile's already-signed-in
// session, as Flightdeck's own app registration, for the scope the entry names.
// Nothing here holds a credential, and nothing here decides which host a token
// may be sent to: the resource is registered from the operator's private
// local-portals.json and the broker refuses a resource that is not in it.
//
// ATTRIBUTION, which is the point of the whole design. Every token carries the
// signed-in person's UPN AND the Agent.Act scope. The application reads both and
// records "agent:flightdeck for user:<upn>" - an AGENT acted FOR a person, never
// the person acting directly. Filing a machine's action as a human's in an
// append-only audit log is the exact defect the accounting service fixed the day
// this was written; see app/actor.py there. Flightdeck's side of that bargain is
// to ask for the scope and never to pretend it is anything else.
//
// WHAT MAY BE ASKED. This module is NOT a general-purpose HTTP client with a
// token attached, and the difference is the whole safety argument:
//
//   * the application is chosen from the configured list by KIND, never by host.
//     A caller cannot name a URL, so a model that has read an untrusted ticket
//     cannot point one of these tokens at an address of its choosing.
//   * a read path must MATCH one of the patterns below, or one of the reads
//     the application's own checked action catalog lists (see below). It is an
//     allow-list of routes, not a filter over a free-form path, so a route
//     added to one of those apps is reachable from here only when somebody
//     adds it here, or the application publishes it in its catalog, on purpose.
//   * a write is not a path at all. Each one is a NAMED operation with a fixed
//     method, a fixed route and a checked body. The built-in list below is
//     short on purpose: approve an organization, open and comment on a portal
//     ticket, create and update a Daybook task, and accounting's bounded
//     draft-only operations.
//
// THE ACTION CATALOG, for accounting and the support portal. Everything else
// the operator can do in those two applications - sending an invoice,
// recording or matching a payment, reconciling, deleting - is reached through
// the catalog each application publishes about itself (see "The action
// catalog" below), not through a longer list here. That does not undo the
// argument above, and the reasons are specific:
//
//   * the catalog is read from the configured origin with the agent token, so
//     only the application itself can publish it, never a file or a model;
//   * a catalog is checked WHOLE before any of it is used. One operation with
//     a route outside the application's own API prefix, a method that is not
//     POST, PATCH or DELETE, an undeclared path parameter or a schema keyword
//     this module cannot enforce, and none of it is used;
//   * a call is still a named operation. The caller names it, its parameters
//     are typed and URL-encoded into a route the catalog fixed, and its body
//     is checked against the schema, with a field the schema does not name
//     refused rather than dropped;
//   * the assistant raises an approval card for every catalog operation in
//     every mode, Auto-run included, and a background run cannot call one.
//     That is enforced in src/assistant.js, not here, and it is the reason a
//     catalog may carry deletes and money at all.
'use strict';

// Must equal graph-auth's APP_PREFIX. It is duplicated rather than imported
// because graph-auth pulls in Electron and this module is loaded by tests and
// by the assistant alike. tests/unit/invariants.test.js asserts the two are
// equal, as it does for the calendar-edit resource.
const RESOURCE_PREFIX = 'app:';
// The broker resource ONE application is reached through. It is keyed on the
// entry's own key (cloud plus id), not on its kind: the configuration file is
// keyed by cloud, so two clouds can each hold an "accounting" application, and
// a token cache keyed on the kind alone would let whichever was registered last
// own the host the other's token is sent to.
const resourceFor = (app) => RESOURCE_PREFIX + String((app && app.key) || '');

// How long one call may take before it is given up on. An application of ours
// that is deploying, restarting or wedged must not hold an agent's turn open.
const TIMEOUT_MS = 30_000;
// Response text kept. These are JSON list endpoints over a small business: the
// cap is there so one unpaginated read cannot spend a whole context window.
const MAX_BODY = 60_000;

// ---------------------------------------------------------------------------
// The contracts
// ---------------------------------------------------------------------------
//
// One entry per application kind. `reads` is the allow-list of GET routes, each
// with the query parameters that route actually accepts; `writes` is the named
// operations, each with its method, its route and its body builder.
//
// The patterns are anchored and the id segments are typed (a SharePoint-shaped
// ticket id, a positive integer, a short slug), so "/invoices/{id}" cannot be
// spelled as "/invoices/../../secrets".

// A body is built from NAMED fields and nothing else. There is no path by
// which a caller's own object reaches one of these applications, so a field
// somebody invents cannot ride along with a write that was approved for what
// the card said it was.
function pick(args, fields) {
  const out = {};
  for (const f of fields) {
    const v = args ? args[f] : undefined;
    if (v === undefined || v === null || v === '') continue;
    out[f] = v;
  }
  return out;
}

const TICKET_ID = '[A-Za-z0-9_-]{1,64}';
const NUMERIC_ID = '[0-9]{1,12}';
const TASK_ID = '[A-Za-z0-9_-]{1,64}';
// A row id in the portal's organization table. Leading zeroes and 0 itself are
// not ids there, and the distinction matters because this one is not a path
// segment: it is sent as a NUMBER in the body, and Number('abc') is NaN, which
// JSON.stringify writes as null. A write whose id serialises to null is a write
// nobody can read back from the audit log, so it is refused here instead.
const ORG_ID = '[1-9][0-9]{0,11}';

// Where each application publishes its action catalog, and the API prefix
// every route in that catalog must start with. Only these two kinds publish
// one; the Daybook has no catalog and keeps its two named writes. The catalog
// path is also an ordinary contracted read below, so the agent can read the
// catalog itself with app_read before it guesses an operation.
const CATALOG_PATHS = {
  accounting: '/accounting/api/agent/operations',
  portal: '/api/agent/operations',
};
const API_PREFIX = {
  accounting: '/accounting/api/',
  portal: '/api/',
};

const CONTRACTS = {
  // FastAPI, Entra Easy Auth. Accounting computes every amount; the agent
  // writes only pending time, proposals, draft analysis, and owner notes.
  accounting: {
    reads: [
      { pattern: `^/accounting/api/clients$`, query: [], what: 'every client record' },
      { pattern: `^/accounting/api/engagements$`, query: [], what: 'engagements, with has_bank_override instead of any bank detail' },
      { pattern: `^/accounting/api/invoices$`, query: ['status', 'client'], what: 'invoices, filterable by status and client' },
      { pattern: `^/accounting/api/invoices/${NUMERIC_ID}$`, query: [], what: 'one invoice with its lines and payments' },
      { pattern: `^/accounting/api/expenses$`, query: [], what: 'expenses' },
      { pattern: `^/accounting/api/audit$`, query: ['limit'], what: 'the money audit log, newest first' },
      { pattern: `^/accounting/api/time$`, query: ['ticket_system', 'ticket_ref', 'engagement_id', 'period', 'limit'], what: 'approved and pending time entries' },
      { pattern: `^/accounting/api/time/summary$`, query: ['ticket_system', 'refs'], what: 'time totals for ticket references' },
      { pattern: `^/accounting/api/rollup$`, query: ['period', 'client'], what: 'deterministic retainer rollups' },
      { pattern: `^/accounting/api/receivables$`, query: [], what: 'unpaid invoices and interest posture' },
      { pattern: `^/accounting/api/service-state$`, query: ['client'], what: 'thresholds and service state' },
      { pattern: `^/accounting/api/notes$`, query: ['limit'], what: 'owner-facing accountant notes' },
      { pattern: `^${CATALOG_PATHS.accounting}$`, query: [], what: 'the action catalog: its app_action operations, their fields, and the reads it adds' },
    ],
    writes: {
      time_record: {
        method: 'POST', route: () => '/accounting/api/time',
        what: 'file measured agent time for operator review',
        effect: 'Creates a pending time entry; it cannot appear on an invoice until the operator approves it.',
        body: (args) => pick(args, ['client_id', 'engagement_id', 'ticket_system', 'ticket_ref', 'worked_on', 'minutes', 'billing_class', 'note', 'authority', 'measured_seconds', 'run_ref', 'started_at', 'ended_at']),
        required: ['client_id', 'engagement_id', 'ticket_system', 'ticket_ref', 'worked_on', 'minutes', 'billing_class', 'note', 'measured_seconds', 'run_ref', 'started_at', 'ended_at'],
      },
      time_propose: {
        method: 'POST', route: (args) => `/accounting/api/time/${args.entryId}/propose`,
        idField: 'entryId', idPattern: ORG_ID,
        what: 'propose a time reclassification',
        effect: 'Stores a proposal only; the operator approves or rejects it.',
        body: (args) => pick(args, ['billing_class', 'reason', 'run_ref', 'authority']),
        required: ['billing_class', 'reason', 'run_ref'],
      },
      close_draft: {
        method: 'POST', route: () => '/accounting/api/close/draft',
        what: 'draft a deterministic monthly close',
        effect: 'Creates draft invoices and statements only; no invoice is sent.',
        body: (args) => pick(args, ['period', 'client_id']), required: ['period'],
      },
      invoice_analysis: {
        method: 'POST', route: (args) => `/accounting/api/invoices/${args.invoiceId}/analysis`,
        idField: 'invoiceId', idPattern: ORG_ID,
        what: 'attach an internal invoice analysis',
        effect: 'Adds a private analysis to a draft invoice; it is never included in client mail.',
        body: (args) => pick(args, ['run_ref', 'markdown']), required: ['run_ref', 'markdown'],
      },
      owner_note: {
        method: 'POST', route: () => '/accounting/api/notes',
        what: 'file an owner-facing accountant note',
        effect: 'Adds an internal note only; no client is contacted.',
        body: (args) => pick(args, ['run_ref', 'kind', 'body', 'client_id']),
        required: ['run_ref', 'kind', 'body'],
      },
    },
  },
  // Entra Easy Auth. The one application here whose writes are ordinary
  // day-to-day work rather than a client-facing act.
  daybook: {
    reads: [
      { pattern: `^/api/tasks$`, query: ['status'], what: 'the task list' },
    ],
    writes: {
      task_create: {
        method: 'POST',
        route: () => '/api/tasks',
        what: 'create a Daybook task',
        effect: 'A new task appears in the operator\'s own Daybook. Nothing is emailed and no client sees it.',
        body: (args) => pick(args, ['title', 'notes', 'due', 'status']),
        required: ['title'],
      },
      task_update: {
        method: 'PATCH',
        route: (args) => `/api/tasks/${args.id}`,
        idField: 'id',
        idPattern: TASK_ID,
        what: 'update a Daybook task',
        effect: 'An existing task changes. Only the fields you pass are sent, so nothing else on the task moves.',
        body: (args) => pick(args, ['title', 'notes', 'due', 'status', 'done']),
        atLeastOne: ['title', 'notes', 'due', 'status', 'done'],
      },
    },
  },
  // Next.js, NextAuth, cookie sessions. Its bearer path is the other track's
  // work; until that lands these calls authenticate and are refused by the app
  // itself, which is reported as what it is rather than as a Flightdeck fault.
  //
  // THE AGENT REPLIES AS STAFF, NOT AS THE CLIENT. The bearer principal is the
  // operator's own identity in the operator's own tenant, so the portal's
  // adminDecision resolves it as an administrator and the ADMIN route is the
  // one it may use. That is why ticket_comment posts to
  // /api/admin/tickets/{id}/messages and not to the client route: the client
  // route stays a browser-session door, and a staff reply filed through it
  // would be attributed to whichever organization owns the thread. The two
  // repositories agree on method, path and body fields, and
  // upstream's tenant-changes test (not in this fork) pinned all three so they
  // could not drift apart in silence - a drift that shows up only as a 403 nobody can explain.
  portal: {
    reads: [
      { pattern: `^/api/admin/tickets$`, query: [], what: 'every ticket across organizations' },
      { pattern: `^/api/admin/tickets/${TICKET_ID}/mail$`, query: [], what: 'the outbound mail recorded for one ticket' },
      { pattern: `^/api/admin/tickets/${TICKET_ID}/messages$`, query: [], what: 'the thread on one ticket, operator view' },
      { pattern: `^/api/admin/orgs$`, query: [], what: 'organizations, approved and pending' },
      { pattern: `^${CATALOG_PATHS.portal}$`, query: [], what: 'the action catalog: its app_action operations, their fields, and the reads it adds' },
    ],
    writes: {
      org_approve: {
        method: 'PATCH',
        route: () => '/api/admin/orgs',
        idField: 'orgId',
        idPattern: ORG_ID,
        what: 'approve an organization, which lets its people see their tickets',
        // Said on the approval card, not buried here. The operator is agreeing
        // to a client being emailed, and an approval card that hides that is
        // the kind of card people learn to click through.
        //
        // RENAMING IS NOT PART OF THIS OPERATION and there is no argument for
        // it. The portal refuses a rename from an agent with a 403, and it is
        // right to: ticket isolation is keyed on the organization name, so a
        // rename silently detaches every ticket filed under the old label. An
        // argument that always fails is worse than no argument - the model
        // spends a turn on it and is told something that reads like a bug.
        effect: 'Approving an organization for the FIRST time emails its contact address to say so, and its people can then see that organization\'s tickets. This approves; it cannot rename. The portal refuses a rename from an agent, because ticket isolation is keyed on the name.',
        body: (args) => ({ id: Number(args.orgId) }),
        required: ['orgId'],
      },
      ticket_create: {
        method: 'POST',
        route: () => '/api/tickets',
        what: 'open a support ticket',
        effect: 'Opens a real ticket in the client-facing support portal. The portal emails an acknowledgement and writes the first message into the thread, so this is visible to the client.',
        body: (args) => pick(args, ['title', 'description', 'priority', 'category']),
        required: ['title', 'description'],
      },
      ticket_comment: {
        method: 'POST',
        route: (args) => `/api/admin/tickets/${args.ticketId}/messages`,
        idField: 'ticketId',
        idPattern: TICKET_ID,
        what: 'add a message to a ticket thread',
        effect: 'A reply is EMAILED to the client and appears in their thread. An internal note is not emailed and the client never sees it - pass internal: true when that is what you mean, because the two are not undoable into each other.',
        body: (args) => ({ body: String(args.body || ''), ...(args.internal === true ? { internal: true } : {}) }),
        required: ['body'],
      },
    },
  },
};

const KINDS = Object.keys(CONTRACTS);

function contractFor(kind) {
  return Object.prototype.hasOwnProperty.call(CONTRACTS, kind) ? CONTRACTS[kind] : null;
}

// A pattern as a route a person (or a model) can read back: the anchors and the
// character classes go, the id segments become {id}. Used for the tool's own
// description AND for the refusal, so what a caller is told it may ask for is
// generated from the thing that decides, never written out twice.
function prettyRoute(pattern) {
  return pattern
    .replace(/^\^/, '')
    .replace(/\$$/, '')
    .split(NUMERIC_ID).join('{id}')
    .split(TICKET_ID).join('{id}');
}

// What the read tool tells the model it may ask for, built from the contracts
// themselves so the description cannot drift from what is enforced. Every
// route is a GET, and the tool's description says so once rather than on
// every line: the menu rides every request that carries the tool.
function readMenu(apps) {
  const lines = [];
  for (const app of Array.isArray(apps) ? apps : []) {
    const c = contractFor(app.kind);
    if (!c) continue;
    lines.push(`${app.kind} (${app.name}):`);
    for (const r of c.reads) {
      lines.push(`  ${prettyRoute(r.pattern)}${r.query.length ? ' ?' + r.query.join('&') : ''} - ${r.what}`);
    }
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

// Whether a read path is even shaped like a route, before any route is
// matched. Returns the refusal, or null. Shared by the contracted reads and
// the catalog's reads, so the two cannot come to disagree about what a path
// may look like.
function pathShapeError(path) {
  if (!path) return 'No path was given.';
  if (path.length > 512) return 'That path is too long to be one of these routes.';
  // A URL is refused BEFORE anything is matched. The host is not the caller's
  // to choose: it comes from the configured entry, and accepting an absolute
  // URL here would be the whole containment argument undone in one line.
  if (/^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith('//')) {
    return 'Give a path only, such as /api/tasks. The host comes from the configured application and cannot be named here.';
  }
  if (!path.startsWith('/')) return 'A path must start with /.';
  if (path.includes('?') || path.includes('#')) {
    return 'Put query parameters in the `query` argument, not in the path.';
  }
  if (/[\s\\]/.test(path) || path.includes('..') || path.includes('//')) {
    return 'That path is not a route on this application.';
  }
  return null;
}

// The query of one read, checked against the names that route accepts.
// Returns { query } or { error }.
function checkQuery(path, allowed, rawQuery) {
  const query = {};
  for (const [k, v] of Object.entries(rawQuery && typeof rawQuery === 'object' ? rawQuery : {})) {
    if (v === undefined || v === null || v === '') continue;
    if (!allowed.includes(k)) {
      return { error: `${path} takes ${allowed.length ? allowed.join(' and ') : 'no query parameters'}, not "${k}".` };
    }
    const value = String(v);
    if (value.length > 128 || /[\s&#?]/.test(value)) return { error: `The value for "${k}" is not one this route accepts.` };
    query[k] = value;
  }
  return { query };
}

// One read request, checked against the contract. Returns { path } or { error }.
// FAILS CLOSED and says why in words a model can act on, because the alternative
// - a generic refusal - is what makes an agent retry the same call five ways.
//
// A well-formed path that simply matches no contracted route comes back with
// `unlisted` set. That is the one refusal the caller may take to the
// application's action catalog, whose reads are the only other routes there
// are; a path refused for its SHAPE never goes any further.
function resolveRead(kind, rawPath, rawQuery) {
  const c = contractFor(kind);
  if (!c) return { error: `"${kind}" is not an application this build can talk to. Use one of: ${KINDS.join(', ')}.` };
  const path = typeof rawPath === 'string' ? rawPath.trim() : '';
  const shape = pathShapeError(path);
  if (shape) return { error: shape };
  const match = c.reads.find((r) => new RegExp(r.pattern).test(path));
  if (!match) {
    return {
      unlisted: true,
      error:
        `${path} is not a readable route on the ${kind} application. It reads only:\n` +
        c.reads.map((r) => '  GET ' + prettyRoute(r.pattern)).join('\n'),
    };
  }
  const q = checkQuery(path, match.query, rawQuery);
  if (q.error) return { error: q.error };
  return { path, query: q.query };
}

// One named write, checked. Returns { method, path, body } or { error }.
// The operation name is looked up in the contract, never assembled from the
// caller's words, so there is no spelling of these arguments that produces a
// route the contract does not carry.
function resolveWrite(kind, op, args = {}) {
  const c = contractFor(kind);
  if (!c) return { error: `"${kind}" is not an application this build can talk to.` };
  const spec = Object.prototype.hasOwnProperty.call(c.writes, op) ? c.writes[op] : null;
  if (!spec) return { error: `The ${kind} application has no "${op}" operation.` };
  if (spec.idField) {
    const id = args[spec.idField];
    if (typeof id !== 'string' && typeof id !== 'number') return { error: `${spec.idField} is required.` };
    if (!new RegExp(`^${spec.idPattern}$`).test(String(id))) return { error: `${spec.idField} "${id}" is not an id on this application.` };
  }
  for (const field of spec.required || []) {
    const v = args[field];
    if (v === undefined || v === null || v === '') return { error: `${field} is required for ${op}.` };
  }
  const body = spec.body ? spec.body(args) : undefined;
  // A PATCH that names nothing is not an update; it is a call that reads as
  // done and changed nothing, which is the worst outcome on a ticket log.
  if (spec.atLeastOne && body && !spec.atLeastOne.some((f) => Object.prototype.hasOwnProperty.call(body, f))) {
    return { error: `Give at least one of ${spec.atLeastOne.join(', ')} to change.` };
  }
  return { method: spec.method, path: spec.route(args), body, what: spec.what, effect: spec.effect || '' };
}

// ---------------------------------------------------------------------------
// The call
// ---------------------------------------------------------------------------

// Why a token could not be minted, in the operator's terms.
//
// The preauthorization these tokens depend on is TENANT configuration living
// outside this repository: each application exposes Agent.Act and names the
// Flightdeck client as a preauthorized application. Remove either and every one
// of these tools stops working with an opaque AADSTS error, which is exactly the
// failure that gets misdiagnosed as "the app is down". So it is named here.
function tokenFailure(kind, err) {
  const text = String((err && (err.message || err.code)) || err || '');
  if (/AADSTS65002|not\s*preauthorized|invalid_client|unauthorized_client/i.test(text)) {
    return (
      `Microsoft would not issue a token for the ${kind} application (${text.slice(0, 200)}). ` +
      'That is tenant configuration, not a fault in this application: its app registration must expose the Agent.Act scope and list the Flightdeck client as a preauthorized application. ' +
      'Tell the operator; retrying will not fix it.'
    );
  }
  if (err && err.code === 'app-not-configured') {
    return `No ${kind} application is configured for this profile, so there is nothing to call.`;
  }
  return `Could not get a token for the ${kind} application: ${text.slice(0, 300)}`;
}

// Issue one request. `auth` is the graph-auth broker; the resource is derived
// from the kind and the broker refuses one it has no registration for, so the
// token and the host can never come from different places.
//
// A 401 on a GET is retried exactly once with a freshly minted token, the way
// GraphClient does, because a token cached across a restart of the application
// behind Easy Auth is the ordinary cause of one.
//
// A WRITE IS NOT RETRIED. Retrying was unconditional on method, so a POST that
// came back 401 was sent a second time. Both of these applications reject the
// token before they do any work, so today the second send is harmless - but
// "harmless because of how the other side happens to be written" is not a
// property this module can keep. One middleware reordering on their side and
// the same line opens a client ticket twice, or emails a client the same reply
// twice, and neither is undoable. So the retry is GET only, and a write that
// meets a 401 comes back as a 401 with a line saying it was not re-sent and
// why. The caller can ask again, and then it is a decision somebody made.
//
// allowInteractive: false makes the token silent-only, for a call nobody aimed:
// the time-keeping reads and posts in assistant.js run at every run's start and
// end, unattended runs included, and sign in as the accounting app's home
// profile, so with the default they could raise a Microsoft sign-in window for
// a profile the operator was not even looking at. A profile with no usable
// token then fails as a token error, which those callers already handle.
async function call(auth, profile, app, { method, path, query, body, allowInteractive = true }) {
  const resource = resourceFor(app);
  const send = async (fresh) => {
    let token;
    let endpoint;
    try {
      if (fresh && typeof auth.invalidate === 'function') auth.invalidate(profile.id, resource);
      ({ token, endpoint } = await auth.getToken(profile, { resource, allowInteractive }));
    } catch (err) {
      // signInNeeded: a silent-only call that a sign-in window would have
      // answered (the broker's windowDeclined), so its caller can say whose
      // sign-in it needs rather than quote the token error alone.
      const signInNeeded = allowInteractive === false && typeof auth.windowDeclined === 'function' && auth.windowDeclined(err) === true;
      return { ok: false, status: 0, tokenError: tokenFailure(app.kind, err), ...(signInNeeded ? { signInNeeded } : {}) };
    }
    const url = new URL(endpoint.replace(/\/+$/, '') + path);
    for (const [k, v] of Object.entries(query || {})) url.searchParams.set(k, v);
    // The token goes to the configured origin and nowhere else. The path is
    // already checked, so this cannot fail today; it is here because a token
    // that reaches the wrong host is unrecoverable and this is the last place
    // to notice.
    if (url.origin !== new URL(endpoint).origin) {
      return { ok: false, status: 0, tokenError: `Refused to send the token anywhere but ${new URL(endpoint).origin}.` };
    }
    const init = {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    };
    if (body !== undefined && method !== 'GET') {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    init.signal = controller.signal;
    let res;
    let text = '';
    try {
      res = await fetch(url.toString(), init);
      text = await res.text();
    } catch (err) {
      clearTimeout(timer);
      const aborted = err && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
      return {
        ok: false,
        status: 0,
        url: url.toString(),
        error: aborted
          ? `${app.name} did not answer within ${Math.round(TIMEOUT_MS / 1000)} seconds.`
          : `Could not reach ${app.name}: ${String((err && err.message) || err).slice(0, 200)}`,
      };
    }
    clearTimeout(timer);
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { ok: res.ok, status: res.status, url: url.toString(), json, text };
  };
  let out = await send(false);
  if (out.status === 401) {
    if (method === 'GET') out = await send(true);
    else out.staleTokenNotRetried = true;
  }
  return out;
}

// What the agent reads back. One line saying what was asked and what happened,
// then the body. A failure says the status and keeps the application's own
// message, because "403 forbidden" from the portal and "403" from Entra mean
// entirely different things to whoever reads the transcript next.
function formatResult(app, { method, path }, res) {
  if (res.tokenError) return res.tokenError;
  if (res.error) return res.error;
  const head = `${method} ${app.name} ${path} -> HTTP ${res.status}`;
  const bodyText = res.json !== null && res.json !== undefined ? JSON.stringify(res.json, null, 2) : (res.text || '');
  const body = bodyText.length > MAX_BODY ? bodyText.slice(0, MAX_BODY) + `\n... [truncated at ${MAX_BODY} characters]` : bodyText;
  if (res.ok) return `${head}\n${body}`;
  return (
    `${head}\n${body}\n\n` +
    (res.status === 401 || res.status === 403
      ? 'The application refused this. A 401 or 403 here is the APPLICATION deciding, not Microsoft Dev Console: it means the bearer path, the audience or the agent scope is not accepted for this route. Report it; do not retry it a different way.'
      : 'This did not take effect.') +
    (res.staleTokenNotRetried
      ? '\n\nThis was a write, so it was NOT automatically re-sent with a fresh token: re-sending a write that may already have been carried out is not something this can decide for you. If the token was simply stale, asking again does the same thing once more - and with it a fresh approval card.'
      : '')
  );
}

// ---------------------------------------------------------------------------
// The action catalog
// ---------------------------------------------------------------------------
//
// Accounting and the support portal each publish, to the Flightdeck agent
// identity only, the complete list of what an agent may do inside them:
//
//   { "version": 1, "app": "accounting",
//     "operations": [ { name, title, method, path, params, body, class, effect } ],
//     "reads": [ { name, path, params, query, what } ] }
//
// The contract is shared with both applications (upstream's
// agent-operator parity design, not in this fork), and it
// is enforced here WHOLE: one operation that breaks it and the catalog is
// refused, because a catalog half-used is a catalog nobody reviewed. The
// alternative - skip the bad entry, use the rest - turns a typo in one
// application into an operation that silently vanished from the agent, or
// worse, one that is used with a check this module could not make.
//
// The body schemas are a small JSON Schema subset on purpose: small enough to
// validate here with no dependency, and every keyword in it is one this
// module actually enforces. A keyword outside the subset is refused rather
// than ignored, since an ignored "minimum" is a limit the card implies and
// nothing keeps.

// How long one application's catalog is trusted before it is read again.
// Long enough that a run of several actions reads it once, short enough that
// an operation the application adds or withdraws reaches the agent within
// minutes. An operation the agent names that is not in the copy in hand also
// forces one fresh read, so a new operation never waits out the full five.
const CATALOG_TTL_MS = 5 * 60 * 1000;
// A catalog is a few dozen operations with small schemas. The cap is there so
// a misbehaving endpoint cannot hand the main process a megabyte to validate.
const CATALOG_MAX_CHARS = 256_000;

const ACTION_CLASSES = ['change', 'money', 'client', 'destructive'];
const ACTION_METHODS = ['POST', 'PATCH', 'DELETE'];
const OPERATION_KEYS = ['name', 'title', 'method', 'path', 'params', 'body', 'class', 'effect'];
const READ_KEYS = ['name', 'path', 'params', 'query', 'what'];
const PARAM_KEYS = ['type', 'pattern', 'minimum', 'maximum'];
const SCHEMA_KEYWORDS = {
  object: ['type', 'properties', 'required', 'additionalProperties'],
  string: ['type', 'enum', 'maxLength', 'pattern', 'format'],
  integer: ['type', 'minimum', 'maximum'],
  number: ['type', 'minimum', 'maximum'],
  boolean: ['type'],
  array: ['type', 'items', 'maxItems'],
};
const SCALAR_TYPES = ['string', 'integer', 'number', 'boolean'];
const SNAKE_NAME = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// Field names that mean something to a JavaScript object rather than to the
// application. A body is rebuilt key by key from the caller's object, and an
// assignment to "__proto__" there would change the object instead of adding a
// field, so no catalog may declare one.
const RESERVED_FIELDS = new Set(['__proto__', 'constructor', 'prototype']);
// Every bound, in one place, so a refusal can say which one was passed.
const CATALOG_LIMITS = {
  operations: 250, reads: 100, name: 64, title: 120, effect: 600, what: 300,
  path: 256, params: 8, properties: 60, enumValues: 100, enumValue: 200,
  pattern: 300, query: 20, paramValue: 200, body: 100_000,
  maxLength: 1_000_000, maxItems: 10_000,
};
// Set on a catalog only by validateCatalog. resolveAction refuses any catalog
// without it, so a caller cannot hand it JSON straight off the wire.
const VALIDATED = Symbol('catalog-validated');

const own = (o, k) => o !== null && o !== undefined && Object.prototype.hasOwnProperty.call(o, k);
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const typeName = (v) => (v === null ? 'null' : Array.isArray(v) ? 'an array' : typeof v === 'object' ? 'an object' : `a ${typeof v}`);
const hasControl = (s) => /[\x00-\x1f\x7f]/.test(s);

function catalogPath(kind) {
  return own(CATALOG_PATHS, kind) ? CATALOG_PATHS[kind] : null;
}

// A path parameter's pattern, as the regular expression that checks a value.
// ANCHORED, or null: the pattern must begin with ^ and end with an unescaped $,
// and what is tested is the inside wrapped as ^(?:...)$, so an alternation
// such as ^a|b$ cannot match "b" at the end of something longer. A value that
// lands in a URL path must be the whole value the pattern describes.
function anchoredPattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length < 2 || pattern.length > CATALOG_LIMITS.pattern) return null;
  if (pattern[0] !== '^' || pattern[pattern.length - 1] !== '$') return null;
  let slashes = 0;
  for (let i = pattern.length - 2; i >= 1 && pattern[i] === '\\'; i--) slashes++;
  if (slashes % 2) return null;
  try { return new RegExp('^(?:' + pattern.slice(1, -1) + ')$'); } catch { return null; }
}

// A route template, checked and split. Every segment is a plain word or one
// {name} parameter; anything else (an empty segment, a dot segment, an escape,
// a query) is refused, which is what keeps a parameter value, once encoded,
// the only variable part of the route.
function parseTemplate(kind, path, where) {
  if (typeof path !== 'string' || !path) return { error: `${where} has no path.` };
  if (path.length > CATALOG_LIMITS.path) return { error: `${where} has a path longer than ${CATALOG_LIMITS.path} characters.` };
  const prefix = API_PREFIX[kind];
  if (!path.startsWith(prefix)) {
    return { error: `${where} has the path ${path}, which does not start with ${prefix}, the ${kind} application's API prefix.` };
  }
  const segments = [];
  const names = [];
  for (const part of path.split('/').slice(1)) {
    const m = /^\{([A-Za-z_][A-Za-z0-9_]{0,63})\}$/.exec(part);
    if (m) {
      if (RESERVED_FIELDS.has(m[1])) return { error: `${where} names a path parameter {${m[1]}}, which is not a usable name.` };
      if (names.includes(m[1])) return { error: `${where} names {${m[1]}} twice in its path.` };
      names.push(m[1]);
      segments.push({ param: m[1] });
    } else if (/^[A-Za-z0-9._~-]+$/.test(part) && part !== '.' && part !== '..') {
      segments.push({ literal: part });
    } else {
      return { error: `${where} has the path ${path}, with a segment that is neither a plain word nor a {name} parameter.` };
    }
  }
  return { segments, names };
}

// The params declaration of one operation or read, against the {name}
// segments its path actually has. Every segment declared, nothing declared
// that the path lacks, and each one an integer or an anchored-pattern string.
function checkParamDecl(raw, names, where) {
  const decl = raw === undefined || raw === null ? {} : raw;
  if (!isPlainObject(decl)) return { error: `${where} has params that are not an object.` };
  const keys = Object.keys(decl);
  if (keys.length > CATALOG_LIMITS.params) return { error: `${where} declares more than ${CATALOG_LIMITS.params} path parameters.` };
  for (const k of keys) {
    if (!names.includes(k)) return { error: `${where} declares the param "${k}", which is not a {${k}} segment of its path.` };
  }
  const out = {};
  for (const n of names) {
    if (!own(decl, n)) return { error: `${where} has {${n}} in its path, and params does not declare it.` };
    const p = decl[n];
    if (!isPlainObject(p)) return { error: `${where} declares the param "${n}" as something other than an object.` };
    for (const k of Object.keys(p)) {
      if (!PARAM_KEYS.includes(k)) return { error: `${where} param "${n}" uses "${k}", which a path parameter may not carry.` };
    }
    if (p.type === 'integer') {
      if (own(p, 'pattern')) return { error: `${where} param "${n}" is an integer with a pattern; only a string param takes one.` };
      for (const b of ['minimum', 'maximum']) {
        if (own(p, b) && !Number.isFinite(p[b])) return { error: `${where} param "${n}" has a ${b} that is not a number.` };
      }
      if (own(p, 'minimum') && own(p, 'maximum') && p.minimum > p.maximum) return { error: `${where} param "${n}" has a minimum above its maximum.` };
      out[n] = { type: 'integer' };
      if (own(p, 'minimum')) out[n].minimum = p.minimum;
      if (own(p, 'maximum')) out[n].maximum = p.maximum;
    } else if (p.type === 'string') {
      if (own(p, 'minimum') || own(p, 'maximum')) return { error: `${where} param "${n}" is a string with a minimum or maximum; only an integer param takes one.` };
      if (!anchoredPattern(p.pattern)) {
        return { error: `${where} param "${n}" is a string without an anchored pattern. Every string param declares one that starts with ^ and ends with $.` };
      }
      out[n] = { type: 'string', pattern: p.pattern };
    } else {
      return { error: `${where} param "${n}" has the type ${JSON.stringify(p.type)}; a path parameter is integer or string.` };
    }
  }
  return { params: out };
}

// One schema in the body subset, checked and copied. `level` is the depth of
// the object that holds it: 0 for the body itself, 1 for the one nested object
// the contract allows, whether that is a property or the items of an array.
function checkSchema(s, where, level) {
  if (!isPlainObject(s)) return { error: `${where} is not a schema object.` };
  const type = s.type;
  if (typeof type !== 'string' || !own(SCHEMA_KEYWORDS, type)) {
    return { error: `${where} has the type ${JSON.stringify(type)}; the schema subset allows ${Object.keys(SCHEMA_KEYWORDS).join(', ')}.` };
  }
  for (const k of Object.keys(s)) {
    if (!SCHEMA_KEYWORDS[type].includes(k)) {
      return { error: `${where} uses "${k}", which is not in the schema subset for ${type === 'integer' ? 'an' : 'a'} ${type}.` };
    }
  }
  const out = { type };
  if (type === 'object') {
    if (s.additionalProperties !== false) return { error: `${where} is an object without additionalProperties false.` };
    const props = s.properties === undefined ? {} : s.properties;
    if (!isPlainObject(props)) return { error: `${where} has properties that are not an object.` };
    const names = Object.keys(props);
    if (names.length > CATALOG_LIMITS.properties) return { error: `${where} has more than ${CATALOG_LIMITS.properties} properties.` };
    out.properties = {};
    for (const n of names) {
      if (!FIELD_NAME.test(n) || RESERVED_FIELDS.has(n)) return { error: `${where} has a property named ${JSON.stringify(n)}, which is not a usable field name.` };
      const child = props[n];
      const childType = isPlainObject(child) ? child.type : undefined;
      if (childType === 'object' && level >= 1) return { error: `${where}.${n} nests an object inside a nested object; the contract allows one level.` };
      const r = checkSchema(child, `${where}.${n}`, childType === 'object' ? level + 1 : level);
      if (r.error) return r;
      out.properties[n] = r.schema;
    }
    if (own(s, 'required')) {
      if (!Array.isArray(s.required)) return { error: `${where} has required that is not a list.` };
      const req = [];
      for (const n of s.required) {
        if (typeof n !== 'string' || !own(out.properties, n)) return { error: `${where} requires ${JSON.stringify(n)}, which is not one of its properties.` };
        if (req.includes(n)) return { error: `${where} requires "${n}" twice.` };
        req.push(n);
      }
      out.required = req;
    } else {
      out.required = [];
    }
    out.additionalProperties = false;
  } else if (type === 'string') {
    if (own(s, 'enum')) {
      if (!Array.isArray(s.enum) || !s.enum.length || s.enum.length > CATALOG_LIMITS.enumValues) {
        return { error: `${where} has an enum that is not a list of 1 to ${CATALOG_LIMITS.enumValues} values.` };
      }
      for (const v of s.enum) {
        if (typeof v !== 'string' || v.length > CATALOG_LIMITS.enumValue) return { error: `${where} has an enum value that is not a string of at most ${CATALOG_LIMITS.enumValue} characters.` };
      }
      if (new Set(s.enum).size !== s.enum.length) return { error: `${where} lists an enum value twice.` };
      out.enum = s.enum.slice();
    }
    if (own(s, 'maxLength')) {
      if (!Number.isInteger(s.maxLength) || s.maxLength < 0 || s.maxLength > CATALOG_LIMITS.maxLength) return { error: `${where} has a maxLength that is not a whole number from 0 to ${CATALOG_LIMITS.maxLength}.` };
      out.maxLength = s.maxLength;
    }
    if (own(s, 'pattern')) {
      if (typeof s.pattern !== 'string' || !s.pattern || s.pattern.length > CATALOG_LIMITS.pattern) return { error: `${where} has a pattern that is not a string of at most ${CATALOG_LIMITS.pattern} characters.` };
      try { new RegExp(s.pattern); } catch { return { error: `${where} has a pattern this build cannot compile.` }; }
      out.pattern = s.pattern;
    }
    if (own(s, 'format')) {
      if (s.format !== 'date') return { error: `${where} has the format ${JSON.stringify(s.format)}; the only format in the subset is "date".` };
      out.format = 'date';
    }
  } else if (type === 'integer' || type === 'number') {
    for (const b of ['minimum', 'maximum']) {
      if (own(s, b)) {
        if (!Number.isFinite(s[b])) return { error: `${where} has a ${b} that is not a number.` };
        out[b] = s[b];
      }
    }
    if (own(out, 'minimum') && own(out, 'maximum') && out.minimum > out.maximum) return { error: `${where} has a minimum above its maximum.` };
  } else if (type === 'array') {
    const items = s.items;
    const itemType = isPlainObject(items) ? items.type : undefined;
    if (!isPlainObject(items)) return { error: `${where} is an array without an items schema.` };
    if (itemType === 'array') return { error: `${where} is an array of arrays, which the subset does not allow.` };
    if (itemType === 'object' && level >= 1) return { error: `${where} holds objects inside a nested object; the contract allows one level.` };
    if (itemType !== 'object' && !SCALAR_TYPES.includes(itemType)) {
      return { error: `${where} has items of type ${JSON.stringify(itemType)}; array items are string, integer, number, boolean or one level of object.` };
    }
    const r = checkSchema(items, `${where}[]`, itemType === 'object' ? level + 1 : level);
    if (r.error) return r;
    out.items = r.schema;
    if (own(s, 'maxItems')) {
      if (!Number.isInteger(s.maxItems) || s.maxItems < 0 || s.maxItems > CATALOG_LIMITS.maxItems) return { error: `${where} has a maxItems that is not a whole number from 0 to ${CATALOG_LIMITS.maxItems}.` };
      out.maxItems = s.maxItems;
    }
  }
  return { schema: out };
}

// A short text field of an operation or read: present, a string, within its
// bound, and free of control characters, since each one is drawn on a card.
function checkText(value, max, where, field) {
  if (typeof value !== 'string' || !value.trim()) return `${where} has no ${field}.`;
  if (value.length > max) return `${where} has a ${field} longer than ${max} characters.`;
  if (hasControl(value)) return `${where} has a ${field} with control characters in it.`;
  return null;
}

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

// The whole catalog, checked against the contract. Returns { catalog } - a
// frozen copy holding only what was checked - or { error } naming the first
// thing wrong. Nothing of a refused catalog is used, not even the parts that
// were fine.
function validateCatalog(kind, json) {
  if (!catalogPath(kind)) return { error: `"${kind}" has no action catalog in this build.` };
  if (!isPlainObject(json)) return { error: 'the catalog is not a JSON object.' };
  if (json.version !== 1) return { error: `its version is ${JSON.stringify(json.version)}, and this build reads version 1 only.` };
  if (json.app !== kind) return { error: `it names the app ${JSON.stringify(json.app)}, but it was read from the ${kind} application.` };
  if (!Array.isArray(json.operations)) return { error: 'its operations are not a list.' };
  if (json.operations.length > CATALOG_LIMITS.operations) return { error: `it lists more than ${CATALOG_LIMITS.operations} operations.` };
  const rawReads = json.reads === undefined ? [] : json.reads;
  if (!Array.isArray(rawReads)) return { error: 'its reads are not a list.' };
  if (rawReads.length > CATALOG_LIMITS.reads) return { error: `it lists more than ${CATALOG_LIMITS.reads} reads.` };

  const operations = [];
  const opNames = new Set();
  for (let i = 0; i < json.operations.length; i++) {
    const o = json.operations[i];
    let where = `operation ${i + 1}`;
    if (!isPlainObject(o)) return { error: `${where} is not an object.` };
    for (const k of Object.keys(o)) {
      if (!OPERATION_KEYS.includes(k)) return { error: `${where} has "${k}", which is not a field of a catalog operation.` };
    }
    if (typeof o.name !== 'string' || o.name.length > CATALOG_LIMITS.name || !SNAKE_NAME.test(o.name)) {
      return { error: `${where} has the name ${JSON.stringify(o.name)}; a name is snake_case, at most ${CATALOG_LIMITS.name} characters.` };
    }
    where = `operation "${o.name}"`;
    if (opNames.has(o.name)) return { error: `${where} is listed twice; every operation name is unique.` };
    opNames.add(o.name);
    const textError = checkText(o.title, CATALOG_LIMITS.title, where, 'title') || checkText(o.effect, CATALOG_LIMITS.effect, where, 'effect');
    if (textError) return { error: textError };
    if (!ACTION_METHODS.includes(o.method)) return { error: `${where} has the method ${JSON.stringify(o.method)}; an operation is POST, PATCH or DELETE.` };
    if (!ACTION_CLASSES.includes(o.class)) return { error: `${where} has the class ${JSON.stringify(o.class)}; the class is one of ${ACTION_CLASSES.join(', ')}.` };
    const t = parseTemplate(kind, o.path, where);
    if (t.error) return { error: t.error };
    const p = checkParamDecl(o.params, t.names, where);
    if (p.error) return { error: p.error };
    let body = null;
    if (o.body !== undefined && o.body !== null) {
      if (!isPlainObject(o.body) || o.body.type !== 'object') return { error: `${where} has a body schema that is not an object schema.` };
      const b = checkSchema(o.body, `${where} body`, 0);
      if (b.error) return { error: b.error };
      body = b.schema;
    }
    operations.push({ name: o.name, title: o.title.trim(), method: o.method, path: o.path, params: p.params, body, class: o.class, effect: o.effect.trim() });
  }

  const reads = [];
  const readNames = new Set();
  for (let i = 0; i < rawReads.length; i++) {
    const r = rawReads[i];
    let where = `read ${i + 1}`;
    if (!isPlainObject(r)) return { error: `${where} is not an object.` };
    for (const k of Object.keys(r)) {
      if (!READ_KEYS.includes(k)) return { error: `${where} has "${k}", which is not a field of a catalog read.` };
    }
    if (typeof r.name !== 'string' || r.name.length > CATALOG_LIMITS.name || !SNAKE_NAME.test(r.name)) {
      return { error: `${where} has the name ${JSON.stringify(r.name)}; a name is snake_case, at most ${CATALOG_LIMITS.name} characters.` };
    }
    where = `read "${r.name}"`;
    if (readNames.has(r.name)) return { error: `${where} is listed twice; every read name is unique.` };
    readNames.add(r.name);
    const textError = checkText(r.what, CATALOG_LIMITS.what, where, 'what');
    if (textError) return { error: textError };
    const t = parseTemplate(kind, r.path, where);
    if (t.error) return { error: t.error };
    const p = checkParamDecl(r.params, t.names, where);
    if (p.error) return { error: p.error };
    const query = r.query === undefined ? [] : r.query;
    if (!Array.isArray(query) || query.length > CATALOG_LIMITS.query) return { error: `${where} has a query that is not a list of at most ${CATALOG_LIMITS.query} names.` };
    for (const q of query) {
      if (typeof q !== 'string' || !FIELD_NAME.test(q) || RESERVED_FIELDS.has(q)) return { error: `${where} has the query name ${JSON.stringify(q)}, which is not a usable name.` };
    }
    if (new Set(query).size !== query.length) return { error: `${where} names a query parameter twice.` };
    reads.push({ name: r.name, path: r.path, params: p.params, query: query.slice(), what: r.what.trim() });
  }

  const catalog = { version: 1, app: kind, operations, reads };
  Object.defineProperty(catalog, VALIDATED, { value: true });
  return { catalog: deepFreeze(catalog) };
}

function isValidated(kind, catalog) {
  return !!catalog && catalog[VALIDATED] === true && catalog.app === kind;
}

// A real calendar date in the one spelling the subset allows.
function isDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

// One value against its schema. Returns { value } - a fresh copy built from
// the checked parts - or { error } naming the field. Strings are passed
// through untouched, which is how money stays the decimal string accounting
// sent ("441.45") and never becomes a float on its way back.
function checkValue(s, v, at) {
  if (v === null || v === undefined) {
    return { error: `${at} is ${v === null ? 'null' : 'missing'}; it must be ${s.type === 'integer' || s.type === 'object' || s.type === 'array' ? 'an' : 'a'} ${s.type}.` };
  }
  switch (s.type) {
    case 'object': {
      if (!isPlainObject(v)) return { error: `${at} must be an object, not ${typeName(v)}.` };
      const out = {};
      for (const k of Object.keys(v)) {
        if (!own(s.properties, k)) {
          const fields = Object.keys(s.properties);
          return { error: `${at} has "${k}", which this operation's schema does not list, so it is refused rather than dropped. The fields are: ${fields.length ? fields.join(', ') : 'none'}.` };
        }
        if (v[k] === undefined) continue;
        const r = checkValue(s.properties[k], v[k], `${at}.${k}`);
        if (r.error) return r;
        out[k] = r.value;
      }
      for (const k of s.required) {
        if (!own(out, k)) return { error: `${at}.${k} is required.` };
      }
      return { value: out };
    }
    case 'string': {
      if (typeof v !== 'string') {
        return { error: `${at} must be a string, not ${typeName(v)}.` + (typeof v === 'number' ? ' An amount or id the schema types as a string is sent as one, such as "441.45".' : '') };
      }
      if (s.enum && !s.enum.includes(v)) return { error: `${at} must be one of ${s.enum.map((x) => JSON.stringify(x)).join(', ')}.` };
      if (own(s, 'maxLength') && [...v].length > s.maxLength) return { error: `${at} is longer than ${s.maxLength} characters.` };
      if (s.pattern && !new RegExp(s.pattern).test(v)) return { error: `${at} does not match the pattern ${s.pattern}.` };
      if (s.format === 'date' && !isDate(v)) return { error: `${at} must be a date written YYYY-MM-DD.` };
      return { value: v };
    }
    case 'integer':
    case 'number': {
      const ok = typeof v === 'number' && (s.type === 'integer' ? Number.isSafeInteger(v) : Number.isFinite(v));
      if (!ok) return { error: `${at} must be ${s.type === 'integer' ? 'an integer' : 'a number'}, not ${typeName(v)}${typeof v === 'number' ? ' ' + String(v) : ''}.` };
      if (own(s, 'minimum') && v < s.minimum) return { error: `${at} must be at least ${s.minimum}.` };
      if (own(s, 'maximum') && v > s.maximum) return { error: `${at} must be at most ${s.maximum}.` };
      return { value: v };
    }
    case 'boolean':
      if (typeof v !== 'boolean') return { error: `${at} must be true or false, not ${typeName(v)}.` };
      return { value: v };
    case 'array': {
      if (!Array.isArray(v)) return { error: `${at} must be a list, not ${typeName(v)}.` };
      if (own(s, 'maxItems') && v.length > s.maxItems) return { error: `${at} has more than ${s.maxItems} items.` };
      const out = [];
      for (let i = 0; i < v.length; i++) {
        const r = checkValue(s.items, v[i], `${at}[${i}]`);
        if (r.error) return r;
        out.push(r.value);
      }
      return { value: out };
    }
    default:
      return { error: `${at} has a schema this build cannot check.` };
  }
}

// One path parameter value against its declaration. Returns the value as it
// will be written into the route, or { error }.
function checkParamValue(spec, v, at) {
  if (spec.type === 'integer') {
    if (typeof v !== 'number' || !Number.isSafeInteger(v)) return { error: `${at} must be an integer, not ${typeName(v)}${typeof v === 'string' ? ' "' + v.slice(0, 40) + '"' : ''}.` };
    if (own(spec, 'minimum') && v < spec.minimum) return { error: `${at} must be at least ${spec.minimum}.` };
    if (own(spec, 'maximum') && v > spec.maximum) return { error: `${at} must be at most ${spec.maximum}.` };
    return { value: v };
  }
  if (typeof v !== 'string') return { error: `${at} must be a string, not ${typeName(v)}.` };
  if (!v || v.length > CATALOG_LIMITS.paramValue) return { error: `${at} must be 1 to ${CATALOG_LIMITS.paramValue} characters.` };
  // A dot segment is the one value URL encoding leaves alone that still
  // moves the route: the URL parser resolves /x/../y to /y before anything is
  // sent. No pattern is trusted to have excluded it.
  if (v === '.' || v === '..') return { error: `${at} is not a value this route accepts.` };
  if (!anchoredPattern(spec.pattern).test(v)) return { error: `${at} does not match ${spec.pattern}.` };
  return { value: v };
}

// ONE CATALOG OPERATION, resolved into the exact request. Returns
// { method, path, body, params, op } or { error }; an operation the catalog
// does not list also carries `unknown`, so the caller can read the catalog
// again once before it gives up on the name.
//
// Nothing the caller passes reaches the request unchecked: the route is the
// catalog's, the parameters are typed, pattern-checked and URL-encoded into
// it, and the body is rebuilt field by field from the schema. A parameter or
// field the catalog does not name is REFUSED, never dropped, because dropping
// it would send something other than what the caller asked for - and the
// caller would read the result as the thing it asked for.
function resolveAction(kind, catalog, name, params, body) {
  if (!isValidated(kind, catalog)) return { error: `There is no checked ${kind} catalog to resolve this against.` };
  const opName = typeof name === 'string' ? name.trim() : '';
  const op = catalog.operations.find((o) => o.name === opName) || null;
  if (!op) return { unknown: true, error: `The ${kind} application's catalog has no operation ${JSON.stringify(opName)}.` };

  const given = params === undefined || params === null ? {} : params;
  if (!isPlainObject(given)) return { error: `params for ${op.name} must be an object of its path parameters.` };
  const declared = Object.keys(op.params);
  for (const k of Object.keys(given)) {
    if (!own(op.params, k)) {
      return { error: `${op.name} has no path parameter "${k}"; it takes ${declared.length ? declared.join(', ') : 'none'}.` };
    }
  }
  const values = {};
  for (const k of declared) {
    if (given[k] === undefined || given[k] === null) return { error: `${op.name} needs the path parameter "${k}".` };
    const r = checkParamValue(op.params[k], given[k], `params.${k}`);
    if (r.error) return { error: `${op.name}: ${r.error}` };
    values[k] = r.value;
  }
  const path = op.path.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, k) => encodeURIComponent(String(values[k])));

  let sent;
  if (!op.body) {
    const empty = body === undefined || body === null || (isPlainObject(body) && !Object.keys(body).length);
    if (!empty) return { error: `${op.name} takes no body, so nothing may be sent with it.` };
    sent = undefined;
  } else {
    const r = checkValue(op.body, body === undefined || body === null ? {} : body, 'body');
    if (r.error) return { error: `${op.name}: ${r.error}` };
    sent = r.value;
    if (JSON.stringify(sent).length > CATALOG_LIMITS.body) return { error: `${op.name}: the body is larger than ${CATALOG_LIMITS.body} characters.` };
  }
  return { method: op.method, path, body: sent, params: values, op };
}

// ONE CATALOG READ. Returns { path, query, read } or { error }. The same shape
// rules as a contracted read, then a segment-by-segment match against the
// catalog's read routes: plain words equal, and each parameter segment a value
// its declaration accepts and that needs no escaping in a URL.
function resolveCatalogRead(kind, catalog, rawPath, rawQuery) {
  if (!isValidated(kind, catalog)) return { error: `There is no checked ${kind} catalog to resolve this against.` };
  const path = typeof rawPath === 'string' ? rawPath.trim() : '';
  const shape = pathShapeError(path);
  if (shape) return { error: shape };
  if (path.includes('%')) return { error: 'That path is not a route on this application.' };
  const parts = path.split('/').slice(1);
  for (const read of catalog.reads) {
    const t = parseTemplate(kind, read.path, 'read');
    if (t.error || t.segments.length !== parts.length) continue;
    const fits = t.segments.every((seg, i) => {
      const v = parts[i];
      if (seg.literal !== undefined) return seg.literal === v;
      const spec = read.params[seg.param];
      if (!spec || v === '.' || v === '..' || encodeURIComponent(v) !== v || v.length > CATALOG_LIMITS.paramValue) return false;
      if (spec.type === 'integer') {
        if (!/^(0|-?[1-9][0-9]{0,15})$/.test(v) || !Number.isSafeInteger(Number(v))) return false;
        return !(own(spec, 'minimum') && Number(v) < spec.minimum) && !(own(spec, 'maximum') && Number(v) > spec.maximum);
      }
      return anchoredPattern(spec.pattern).test(v);
    });
    if (!fits) continue;
    const q = checkQuery(path, read.query, rawQuery);
    if (q.error) return { error: q.error };
    return { path, query: q.query, read };
  }
  return { unlisted: true, error: `${path} is not one of the reads the ${kind} application's catalog lists.` };
}

// What the agent is shown when it names an operation the catalog lacks: every
// operation by name, class and title, one line each. The fields live in the
// catalog itself, which app_read returns whole.
function operationMenu(catalog) {
  const ops = catalog && Array.isArray(catalog.operations) ? catalog.operations : [];
  if (!ops.length) return '  (the catalog lists no operations)';
  return ops.map((o) => `  ${o.name} [${o.class}] ${o.method} ${o.path} - ${o.title}`).join('\n');
}

function catalogReadMenu(catalog) {
  const reads = catalog && Array.isArray(catalog.reads) ? catalog.reads : [];
  if (!reads.length) return '  (the catalog lists no further reads)';
  return reads.map((r) => `  GET ${r.path}${r.query.length ? ' ?' + r.query.join('&') : ''} - ${r.what}`).join('\n');
}

// Read one application's catalog and check it. Returns { catalog } or
// { error } in words for the agent; a refused catalog is never returned in
// part. Goes through call(), so it is the configured origin, the agent token
// and a GET, like every other read here.
async function fetchCatalog(auth, profile, app) {
  const kind = app && app.kind;
  const path = catalogPath(kind);
  const name = (app && app.name) || kind;
  if (!path) return { error: `The ${kind} application has no action catalog in this build.` };
  const res = await call(auth, profile, app, { method: 'GET', path });
  if (res.tokenError) return { error: res.tokenError };
  if (res.error) return { error: res.error };
  if (res.status === 404) {
    return { error: `${name} publishes no action catalog (GET ${path} answered 404), so it has no app_action operations and no further reads yet.` };
  }
  if (!res.ok) {
    return { error: `${name} did not return its action catalog: GET ${path} answered HTTP ${res.status}${res.text ? ' ' + String(res.text).slice(0, 200) : ''}.` };
  }
  if (typeof res.text === 'string' && res.text.length > CATALOG_MAX_CHARS) {
    return { error: `${name}'s action catalog was refused whole: it is larger than ${CATALOG_MAX_CHARS} characters.` };
  }
  if (res.json === null || res.json === undefined) return { error: `${name}'s action catalog was refused whole: it is not JSON.` };
  const v = validateCatalog(kind, res.json);
  if (v.error) return { error: `${name}'s action catalog was refused whole, so none of it can be used: ${v.error} Tell the operator; the application has to fix its catalog.` };
  return { catalog: v.catalog };
}

// A value as one stable string, keys sorted at every level, so two spellings
// of the same arguments compare equal. The assistant keys an approved action
// on it.
function canonicalJson(v) {
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
  if (isPlainObject(v)) {
    return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined)
      .map((k) => JSON.stringify(k) + ':' + canonicalJson(v[k])).join(',') + '}';
  }
  return v === undefined ? 'null' : JSON.stringify(v);
}

module.exports = {
  RESOURCE_PREFIX,
  resourceFor,
  KINDS,
  CONTRACTS,
  contractFor,
  readMenu,
  resolveRead,
  resolveWrite,
  call,
  formatResult,
  tokenFailure,
  MAX_BODY,
  CATALOG_PATHS,
  API_PREFIX,
  CATALOG_TTL_MS,
  ACTION_CLASSES,
  catalogPath,
  fetchCatalog,
  validateCatalog,
  resolveAction,
  resolveCatalogRead,
  operationMenu,
  catalogReadMenu,
  canonicalJson,
};
