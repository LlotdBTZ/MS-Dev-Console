// Thin client for Microsoft Graph and Azure Resource Manager (ARM). Resolves the
// profile's token and cloud-correct host for the chosen resource, issues the
// request, and retries once on a 401 after forcing a fresh token. Graph paths
// may be relative ("/users") or absolute; ARM paths are relative under the
// management host and need an api-version.
'use strict';

// How long one Graph or ARM request may take before it is reported as timed
// out (see request). Two minutes: far beyond a normal call, which answers in
// well under a second, and long enough for a slow report or a large page.
const REQUEST_TIMEOUT_MS = 120 * 1000;

function buildUrl(endpoint, resource, pathOrUrl, { query, apiVersion } = {}) {
  let url;
  if (/^https?:\/\//i.test(pathOrUrl)) {
    url = new URL(pathOrUrl);
  } else {
    const p = pathOrUrl.startsWith('/') ? pathOrUrl : '/' + pathOrUrl;
    // ARM and the Logs query API take the path as given: neither has Graph's
    // /v1.0 prefix (the Logs path carries its own /v1).
    if (resource === 'arm' || resource === 'loganalytics') {
      url = new URL(endpoint + p);
    } else {
      const withVer = /^\/(v1\.0|beta)\//i.test(p) ? p : '/v1.0' + p;
      url = new URL(endpoint + withVer);
    }
  }
  if (resource === 'arm' && apiVersion && !url.searchParams.has('api-version')) {
    url.searchParams.set('api-version', apiVersion);
  }
  if (query && typeof query === 'object') {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}

class GraphClient {
  constructor(auth) {
    this.auth = auth;
  }

  // allowInteractive: pass false for anything the operator did not personally
  // aim at one tenant. A sweep across every profile that is allowed to prompt
  // raises a sign-in window per unsigned profile, and the Microsoft dialog does
  // not name the tenant it is for, so the operator is asked to authenticate to
  // something with no way to tell what. Silent-only turns that into a clean
  // "cannot read this one", which is a result rather than an interruption.
  //
  // beforeReplay: called before a 401 is answered by sending the request again,
  // with no arguments. A non-empty string it returns stops the replay, and the
  // 401 response comes back carrying that string as replayRefused. A write
  // whose permission can change while it runs uses it to check again first:
  // the replay mints a fresh token, which can silently re-sign-in a connection
  // switched off since the first attempt.
  //
  // An error thrown before the request could leave the machine - the token
  // could not be minted, or the URL could not be built - carries beforeSend:
  // true, so a caller can tell "nothing was sent" from "the request may have
  // been processed". afterRejected is also true when that happened on the 401
  // replay, where the first attempt was sent but rejected unprocessed.
  //
  // Those marks go on a new error for this caller, carrying the original's own
  // fields (code and the like) and the original as cause. The token broker is
  // single-flight, so callers that joined one failing fetch all receive the
  // same error object: marking it in place let a later caller's afterRejected
  // overwrite an earlier caller's, and word that caller's failure wrongly.
  //
  // joinInteractive is passed to the broker only when given (see getToken).
  //
  // refuseSend: called with no arguments once the token is in hand and
  // immediately before the request leaves, on every attempt. A non-empty string
  // it returns stops the request: nothing is sent, and the result is a status 0
  // failure carrying that string as sendRefused. A tenant write uses it because
  // the token itself can change what the request reaches: one fetched while a
  // Switch account chooser was open belongs to whichever tenant the chooser
  // landed in, and that is only known once the token is back.
  //
  // timeoutMs bounds the HTTP exchange itself (the token is fetched before it,
  // with the broker's own limits). Without one, a request to an endpoint that
  // accepted the connection and never answered held its caller - an agent
  // tool, the drift sweep, a config snapshot - until the platform gave up. A
  // timed-out call comes back as a status 0 failure with timedOut set. For a
  // write that is NOT "nothing happened": the request left, and Microsoft may
  // have applied it, so the message says to check before retrying.
  async request(profile, method, pathOrUrl, { query, body, headers, resource = 'graph', apiVersion, allowInteractive = true, joinInteractive, beforeReplay, refuseSend, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    const tokenOpts = { resource, allowInteractive };
    if (joinInteractive !== undefined) tokenOpts.joinInteractive = joinInteractive;
    const doit = async (forceFresh) => {
      let token;
      let endpoint;
      let url;
      try {
        // On a 401 retry, drop only the cached access token and re-mint it via a
        // silent refresh; do NOT clear() the profile (that would delete the durable
        // refresh tokens for this and sibling resources and force a re-sign-in).
        if (forceFresh) this.auth.invalidate(profile.id, resource);
        ({ token, endpoint } = await this.auth.getToken(profile, tokenOpts));
        url = buildUrl(endpoint, resource, pathOrUrl, { query, apiVersion });
      } catch (err) {
        const own = err && typeof err === 'object' ? err : {};
        const e = new Error(err instanceof Error ? err.message : String(err), { cause: err });
        Object.assign(e, own, { beforeSend: true, afterRejected: !!forceFresh });
        throw e;
      }
      // Security: the access token is only ever sent to the resolved Microsoft
      // endpoint. A relative path or a same-origin absolute URL (e.g. an
      // @odata.nextLink) is fine; anything else is refused so a prompt-injected
      // absolute URL cannot exfiltrate the bearer token to another host.
      if (new URL(url).origin !== new URL(endpoint).origin) {
        return {
          status: 0,
          ok: false,
          url,
          json: {
            error: {
              code: 'BlockedHost',
              message: `Refused to send the access token to ${new URL(url).origin}. It is only sent to the ${resource} endpoint ${new URL(endpoint).origin}. Use a relative path.`,
            },
          },
        };
      }
      const refused = typeof refuseSend === 'function' ? refuseSend() : null;
      if (typeof refused === 'string' && refused) {
        return { status: 0, ok: false, url, json: { error: { code: 'NotSent', message: refused } }, sendRefused: refused };
      }
      const init = {
        method: method.toUpperCase(),
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(headers || {}) },
      };
      if (body !== undefined && init.method !== 'GET' && init.method !== 'DELETE') {
        init.headers['Content-Type'] = 'application/json';
        init.body = typeof body === 'string' ? body : JSON.stringify(body);
      }
      init.signal = AbortSignal.timeout(timeoutMs);
      let r;
      let text;
      try {
        r = await fetch(url, init);
        text = await r.text();
      } catch (err) {
        if (!err || (err.name !== 'TimeoutError' && err.name !== 'AbortError')) throw err;
        const secs = Math.round(timeoutMs / 1000);
        const message = init.method === 'GET'
          ? `The ${resource} request did not answer within ${secs} seconds. Try again; if it keeps happening, the service may be degraded.`
          : `The ${resource} request did not answer within ${secs} seconds. It may or may not have been applied: read the current state before retrying, so the change is not made twice.`;
        return { status: 0, ok: false, url, timedOut: true, json: { error: { code: 'Timeout', message } } };
      }
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
      // Retry-After is how Graph says how long to wait on a 429 (and some 503s).
      // It used to be thrown away here, so a throttled caller had nothing to
      // back off by and a timed poll kept firing into the throttle at its normal
      // pace. Returned raw, as the header string or null. Read defensively:
      // fetch doubles in the tests often return no headers object at all.
      const retryAfter = r.headers && typeof r.headers.get === 'function' ? r.headers.get('retry-after') : null;
      return { status: r.status, ok: r.ok, json, url, retryAfter };
    };

    let res = await doit(false);
    if (res.status === 401) {
      const refused = typeof beforeReplay === 'function' ? beforeReplay() : null;
      if (typeof refused === 'string' && refused) return { ...res, replayRefused: refused };
      res = await doit(true);
    }
    // A 403 on the default Graph client often means the permission is simply not
    // in the Azure CLI client's set, which is fixed by Microsoft and cannot be
    // extended. If this tenant has consented elevated scopes, the same call may
    // succeed on that token, so try it once before reporting a failure. Guarded
    // on resource === 'graph', so the retry cannot recurse.
    if (res.status === 403 && resource === 'graph' && Array.isArray(profile.graphScopes) && profile.graphScopes.length) {
      // allowInteractive must be forwarded. Defaulting it back to true here meant
      // a caller that deliberately asked for silent-only got a Microsoft sign-in
      // window anyway on any 403 - and the sweep across every profile is exactly
      // such a caller, so the operator was asked to authenticate to a tenant the
      // dialog does not name.
      const elevated = await this.request(profile, method, pathOrUrl, { query, body, headers, resource: 'graphx', apiVersion, allowInteractive, joinInteractive, refuseSend });
      if (elevated.status !== 403) return elevated;
    }
    return res;
  }

  // Every page of a Graph collection, not just the first.
  //
  // request() returns one response, and a collection read that stops there
  // snapshots or judges whatever fitted on page one: 100 groups by default, or
  // 999 users at $top=999, with nothing to say the rest exist. This follows
  // @odata.nextLink until the collection ends. A next link is passed back
  // WITHOUT the query, because it already carries the first request's $select,
  // $filter and $top along with its skip token, and setting them again would
  // rewrite the link. It still goes through request(), so the same-origin check
  // there refuses a next link that points at any other host.
  //
  // Bounded by maxPages, so a server that never stops handing out links costs a
  // fixed number of reads. A walk stopped by the cap comes back ok, with the
  // rows read so far and json.truncated set: those rows are a sample, and a
  // caller must not judge or store them as the whole population. A page after
  // the first that fails ends the walk as a failure carrying that page's
  // response, because a list with a hole in it must not pass for a whole one.
  //
  // Anything that is not a collection (a singleton, or a first page that
  // failed) comes back exactly as request() returned it.
  async requestAll(profile, pathOrUrl, opts = {}, { maxPages = 50 } = {}) {
    const first = await this.request(profile, 'GET', pathOrUrl, opts);
    if (!first || !first.ok || !first.json || !Array.isArray(first.json.value)) return first;
    const { query, ...pageOpts } = opts || {};
    const value = first.json.value.slice();
    let next = first.json['@odata.nextLink'];
    let pages = 1;
    while (next) {
      if (pages >= maxPages) {
        return { ...first, json: { ...first.json, value, truncated: true }, pages };
      }
      const page = await this.request(profile, 'GET', String(next), pageOpts);
      pages += 1;
      if (!page || !page.ok) return { ...page, pages };
      if (!page.json || !Array.isArray(page.json.value)) {
        return {
          ...page,
          ok: false,
          pages,
          json: { error: { code: 'BadPage', message: `Page ${pages} of the collection carried no value array.` } },
        };
      }
      for (const row of page.json.value) value.push(row);
      next = page.json['@odata.nextLink'];
    }
    const json = { ...first.json, value, truncated: false };
    delete json['@odata.nextLink'];
    return { ...first, json, pages };
  }
}

module.exports = { GraphClient };
