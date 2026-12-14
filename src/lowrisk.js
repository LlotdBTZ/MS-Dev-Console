// Low-risk agreements: the one relaxation of Auto-run's per-change sign-off.
//
// Outside an agreement, Auto-run still raises an approval card for a change
// that needs one. For a short, named, low-sensitivity task - SharePoint pages
// and site content, creating a group and putting users in it - a card per
// change is the friction that makes an operator want the gates off altogether.
// So the agent may propose an agreement for ONE ticket, the operator approves
// it once, and requests on the fixed list below run without their own card.
// Every one of them is still recorded on the ticket with its real outcome, and
// the operator gets one summary of them all when the agreement ends.
//
// Everything that decides whether a request is on the list lives here, and it
// decides from the ACTUAL request - method, path, body - never from what the
// agent says it is doing. It fails closed: any path, host, body key or target
// this does not positively recognise is off the list and gets its normal card.
//
// This module is pure: no Graph, no Electron, no filesystem. Reads the checks
// need (is this member a user, is this site the one we created) come in as an
// injected reader so the rules can be tested without a tenant.
'use strict';

const crypto = require('crypto');

const MAX_CHANGES = 50;
const MAX_MS = 2 * 60 * 60 * 1000;
// How far a created site's createdDateTime may sit BEFORE the moment its
// create request was sent and still count as the site that request made.
// Clock skew between this PC and Microsoft, and nothing else. Kept to a
// minute: every minute more is a window in which a site someone else made
// (or a group's own site) at that URL passes as ours.
const CREATED_SKEW_MS = 60 * 1000;
// The only site templates a created site may use: a communication site or a
// team site. Anything else is a template the operator never saw named.
const SITE_TEMPLATES = ['sitepagepublishing', 'sts'];

// The Graph endpoint and SharePoint suffix of each cloud an agreement may be
// used in, from the shared table in src/clouds.js. Deliberately NOT graph-auth's
// cloudConfig: that falls back to Commercial for an unknown cloud, which is
// the right default for signing in and the wrong one for deciding where a
// relaxed gate applies. Here an unlisted cloud has no entry and cannot propose.
const { byCloud } = require('./clouds');
const GRAPH_HOSTS = byCloud('graph');
const SP_SUFFIX = byCloud('sharepointSuffix');

const OPERATIONS = [
  { id: 'group.create', label: 'Create security or Microsoft 365 groups (never role-assignable)' },
  { id: 'team.create', label: 'Create a team from a group created under this agreement' },
  { id: 'group.member.add', label: 'Add users to a permitted group' },
  { id: 'group.member.remove', label: 'Remove users from a permitted group' },
  { id: 'site.create', label: 'Create SharePoint sites' },
  { id: 'list.create', label: 'Create lists on a permitted site' },
  { id: 'listitem.create', label: 'Create list items on a permitted site' },
  { id: 'page.create', label: 'Create SharePoint pages on a permitted site' },
  { id: 'page.edit', label: 'Edit SharePoint pages on a permitted site' },
  { id: 'page.publish', label: 'Publish SharePoint pages on a permitted site' },
];
const OP_IDS = new Set(OPERATIONS.map((o) => o.id));
const opLabel = (id) => (OPERATIONS.find((o) => o.id === id) || { label: id }).label;

const END_TEXT = {
  ticket_done: 'The ticket was closed.',
  cap_changes: `It reached ${MAX_CHANGES} changes.`,
  cap_time: 'It reached its 2 hour limit.',
  failed: 'A change failed.',
  operator: 'The operator ended it.',
  stop: 'The operator pressed Stop.',
  mode: 'Auto-run was switched off.',
  dictated: 'A dictated message was sent, which runs in Approve mode.',
  profile: 'A different tenant profile was selected.',
  conversation: 'The conversation was switched or cleared.',
  account: 'The Claude account was switched.',
  // The Microsoft connection under the agreement changed. An agreement is a
  // capped, time-boxed relaxation granted for ONE tenant under one account; a
  // sign out or an account switch means the changes it still has left would be
  // spent somewhere the operator never approved, so it ends with the connection.
  signed_out: 'The profile was signed out of Microsoft.',
  account_switched: 'The profile was switched to another Microsoft account.',
  ticket_changed: 'The agent made a change under a different ticket.',
  record_failed: 'A change could not be written to the ticket.',
};

const ENDS_WHEN = [
  'the ticket is closed',
  `${MAX_CHANGES} changes have been made, or 2 hours have passed`,
  'a change fails, or a change cannot be written to the ticket',
  'you press End or Stop, Auto-run is switched off, you send a dictated message (it runs in Approve mode), or you select a different tenant profile; opening the Dashboard, Ticket Center, Playbook Center or Mailboxes does not end it',
  'the conversation is switched or cleared, the Claude account is switched, the app restarts, or the agent works under another ticket',
];
// Every line here is enforced by the gate while the agreement is active in the
// conversation that proposed it: each of these waits for an approval card
// BEFORE it runs, or is refused outright.
const STILL_STOPS = [
  'every change not on the list above, before it runs: users, licences, roles, Conditional Access, apps, policies, Exchange, Intune',
  'any delete of a group, site, list, item or page',
  'PowerShell, shell commands, file edits and portal clicks, before they run',
  'Graph permission consent (graph_elevate), mail drafts and playbook overwrites',
  'batch requests, and any group or site not named on this card or created under this agreement',
];
const HOW_IT_WORKS =
  'For the operations listed, on the groups and sites listed (or ones created under this agreement), ' +
  'the agent makes the change without asking you first. Every one is still recorded on the ticket with what was sent and what the service returned, and they are made one at a time. ' +
  'Nobody reads them back to you as they happen: that is what you are agreeing to. ' +
  'Everything else that can change something waits for your approval before it runs, in this conversation. ' +
  'The agreement covers this Claude conversation only; another conversation on this profile keeps its usual gates. ' +
  'When the agreement ends you get one summary of every change and its result, and nothing else runs on this profile until you acknowledge it.';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEGMENT = /^[A-Za-z0-9._,$-]+$/;

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}

function siteIdPattern(cloud) {
  const suffix = SP_SUFFIX[cloud];
  if (!suffix) return null;
  const esc = suffix.replace(/\./g, '\\.');
  return new RegExp('^[a-z0-9-]+(\\.[a-z0-9-]+)*' + esc + ',[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12},[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', 'i');
}

// A SharePoint site URL in this cloud, canonical form (lowercase, no trailing
// slash), or null. Only a tenant root or /sites/x and /teams/x are accepted.
function canonSiteUrl(cloud, raw) {
  const suffix = SP_SUFFIX[cloud];
  if (!suffix || typeof raw !== 'string') return null;
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port || u.search || u.hash) return null;
  const host = u.hostname.toLowerCase();
  if (!host.endsWith(suffix) || !/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(host)) return null;
  const p = u.pathname.replace(/\/+$/, '');
  if (p !== '' && !/^\/(sites|teams)\/[A-Za-z0-9_-]+$/.test(p)) return null;
  return ('https://' + host + p).toLowerCase();
}

// Parse the request exactly as it will be sent. Returns { error } or
// { method, path, version, segs, body }. `path` is the canonical path the
// caller must send in place of what the agent wrote, so what was checked and
// what goes on the wire cannot differ.
function normalizeRequest(cloud, method, rawPath, rawBody) {
  const host = GRAPH_HOSTS[cloud];
  if (!host) return { error: 'this cloud has no low-risk agreements' };
  const m = String(method || '').toUpperCase();
  if (!['POST', 'PATCH', 'PUT', 'DELETE'].includes(m)) return { error: 'not a write method' };
  if (typeof rawPath !== 'string' || !rawPath) return { error: 'no path' };
  // No whitespace, percent-encoding, backslashes, query, fragment, colon
  // addressing or anything outside printable ASCII: each is a way for one
  // string to mean a different resource to Graph than it does to a regex.
  if (/[^\x21-\x7e]|[%\\#?]/.test(rawPath)) return { error: 'the path carries characters the list does not accept' };
  let rest;
  if (/^https?:/i.test(rawPath)) {
    if (rawPath.slice(0, host.length + 1).toLowerCase() !== host + '/') return { error: 'the request is not addressed to this profile\'s own Graph endpoint' };
    rest = rawPath.slice(host.length);
  } else {
    rest = rawPath.startsWith('/') ? rawPath : '/' + rawPath;
  }
  if (rest.includes(':')) return { error: 'the path carries characters the list does not accept' };
  const parts = rest.split('/').slice(1);
  if (!parts.length || parts.some((s) => !s || s === '.' || s === '..' || !SEGMENT.test(s))) {
    return { error: 'the path is not in a form the list accepts' };
  }
  let version = 'v1.0';
  let segs = parts;
  if (/^(v1\.0|beta)$/i.test(parts[0])) {
    version = parts[0].toLowerCase();
    segs = parts.slice(1);
  }
  if (!segs.length) return { error: 'the path names no resource' };
  const path = '/' + version + '/' + segs.join('/');
  try {
    if (new URL(host + path).pathname !== path) return { error: 'the path is not in a form the list accepts' };
  } catch { return { error: 'the path is not in a form the list accepts' }; }
  let body = null;
  if (rawBody !== undefined && rawBody !== null) {
    let parsed = rawBody;
    if (typeof rawBody === 'string') {
      if (!rawBody.trim()) parsed = null;
      else {
        try { parsed = JSON.parse(rawBody); } catch { return { error: 'the body is not JSON' }; }
      }
    }
    if (parsed !== null) {
      // A JSON round trip, so the object sent is the object checked: no
      // getters, no prototypes, no duplicate keys resolved differently.
      try { parsed = JSON.parse(JSON.stringify(parsed)); } catch { return { error: 'the body is not JSON' }; }
      if (!isPlainObject(parsed)) return { error: 'the body is not a JSON object' };
    }
    body = parsed;
  }
  return { method: m, path, version, segs, body, host };
}

function onlyKeys(obj, allowed) {
  return Object.keys(obj).every((k) => allowed.includes(k));
}
const optString = (v) => v === undefined || typeof v === 'string';
const optBool = (v) => v === undefined || typeof v === 'boolean';

function groupBodyOk(b) {
  if (!isPlainObject(b)) return 'a group create needs a body';
  if (!onlyKeys(b, ['displayName', 'description', 'mailNickname', 'mailEnabled', 'securityEnabled', 'groupTypes', 'visibility', 'isAssignableToRole'])) {
    return 'the group body carries a field the list does not accept (member or owner binds, dynamic rules and the like are not on it)';
  }
  if (b.isAssignableToRole !== undefined && b.isAssignableToRole !== false) return 'a role-assignable group is never on the list';
  if (typeof b.displayName !== 'string' || !b.displayName.trim() || typeof b.mailNickname !== 'string' || !b.mailNickname.trim()) return 'the group needs displayName and mailNickname';
  if (!optString(b.description) || !optBool(b.mailEnabled) || !optBool(b.securityEnabled)) return 'the group body has a field of the wrong type';
  if (b.visibility !== undefined && !['Public', 'Private', 'HiddenMembership'].includes(b.visibility)) return 'unknown group visibility';
  const types = b.groupTypes === undefined ? [] : b.groupTypes;
  if (!Array.isArray(types)) return 'groupTypes must be a list';
  if (types.length === 0) {
    if (b.securityEnabled !== true || b.mailEnabled !== false) return 'a security group needs securityEnabled true and mailEnabled false';
  } else if (types.length === 1 && types[0] === 'Unified') {
    if (b.mailEnabled !== true) return 'a Microsoft 365 group needs mailEnabled true';
  } else {
    return 'only security groups and Microsoft 365 groups are on the list (no dynamic membership)';
  }
  return null;
}

const PAGE_KEYS = ['@odata.type', 'name', 'title', 'description', 'pageLayout', 'promotionKind', 'showComments', 'showRecommendedPages', 'thumbnailWebUrl', 'titleArea', 'canvasLayout'];
function pageBodyOk(b, create) {
  if (!isPlainObject(b)) return 'a page body is required';
  if (!onlyKeys(b, PAGE_KEYS)) return 'the page body carries a field the list does not accept';
  if (create && b['@odata.type'] !== '#microsoft.graph.sitePage') return 'a page create must be a #microsoft.graph.sitePage';
  if (!create && b['@odata.type'] !== undefined && b['@odata.type'] !== '#microsoft.graph.sitePage') return 'a page edit must be a #microsoft.graph.sitePage';
  return null;
}

// Classify the SHAPE of a graph_write request. Returns
//   { onList: true, op, method, path, body, group?, member?, site?, webUrl?, operation }
//   { onList: false, reason }
// Targets are not checked here (see evaluate); only whether this request is
// one of the listed operations at all.
function classify(cloud, { method, path, body } = {}) {
  const n = normalizeRequest(cloud, method, path, body);
  if (n.error) return { onList: false, reason: n.error };
  const s = n.segs;
  const k = s.map((x) => x.toLowerCase());
  const out = (op, extra = {}) => ({ onList: true, op, method: n.method, path: n.path, body: n.body, operation: n.method + ' ' + n.path, ...extra });
  const no = (reason) => ({ onList: false, reason });
  const sitePat = siteIdPattern(cloud);
  const hostRe = n.host.replace(/[.]/g, '\\.');

  if (k.includes('$batch')) return no('batch requests are not on the list');

  // POST /groups
  if (n.method === 'POST' && k.length === 1 && k[0] === 'groups') {
    const bad = groupBodyOk(n.body);
    if (bad) return no(bad);
    // The nickname and kind are kept so a Microsoft 365 group's own site can
    // never be mistaken for a site this agreement created (see evaluate).
    const unified = Array.isArray(n.body.groupTypes) && n.body.groupTypes.length === 1;
    return out('group.create', { target: n.body.displayName, nickname: n.body.mailNickname.trim().toLowerCase(), unified });
  }
  // POST /teams from a group
  if (n.method === 'POST' && k.length === 1 && k[0] === 'teams') {
    const b = n.body;
    if (!isPlainObject(b) || Object.keys(b).length !== 2 || !onlyKeys(b, ['template@odata.bind', 'group@odata.bind'])) return no('a team create must carry only the standard template and a group bind');
    const tpl = new RegExp('^' + hostRe + "/(v1\\.0|beta)/teamsTemplates\\('standard'\\)$");
    const grp = new RegExp('^' + hostRe + "/(v1\\.0|beta)/groups\\('([0-9a-f-]{36})'\\)$", 'i');
    if (typeof b['template@odata.bind'] !== 'string' || !tpl.test(b['template@odata.bind'])) return no('a team create must use the standard template on this cloud');
    const gm = typeof b['group@odata.bind'] === 'string' ? grp.exec(b['group@odata.bind']) : null;
    if (!gm || !GUID.test(gm[2])) return no('a team create must bind a group by id on this cloud');
    return out('team.create', { group: gm[2].toLowerCase(), target: gm[2].toLowerCase() });
  }
  // POST /groups/{id}/members/$ref
  if (n.method === 'POST' && k.length === 4 && k[0] === 'groups' && GUID.test(s[1]) && k[2] === 'members' && k[3] === '$ref') {
    const b = n.body;
    if (!isPlainObject(b) || Object.keys(b).length !== 1 || typeof b['@odata.id'] !== 'string') return no('a member add must carry only @odata.id');
    const um = new RegExp('^' + hostRe + '/(v1\\.0|beta)/users/([0-9a-f-]{36})$', 'i').exec(b['@odata.id']);
    if (!um || !GUID.test(um[2])) return no('a member add must name a user by id (/users/{id}) on this cloud');
    return out('group.member.add', { group: s[1].toLowerCase(), member: um[2].toLowerCase(), target: s[1].toLowerCase() });
  }
  // DELETE /groups/{id}/members/{id}/$ref
  if (n.method === 'DELETE' && k.length === 5 && k[0] === 'groups' && GUID.test(s[1]) && k[2] === 'members' && GUID.test(s[3]) && k[4] === '$ref') {
    if (n.body !== null) return no('a member remove carries no body');
    return out('group.member.remove', { group: s[1].toLowerCase(), member: s[3].toLowerCase(), target: s[1].toLowerCase() });
  }
  // POST /beta/sites (site creation is a beta API)
  if (n.method === 'POST' && k.length === 1 && k[0] === 'sites') {
    if (n.version !== 'beta') return no('site creation is only on the list through /beta/sites');
    const b = n.body;
    if (!isPlainObject(b)) return no('the site body carries a field the list does not accept');
    // Who owns the site is not the agent's to choose under an agreement, and
    // the card never shows it: any owner field at all is off the list.
    if (Object.keys(b).some((key) => /owner/i.test(key))) return no('a site create under an agreement may not name an owner');
    if (!onlyKeys(b, ['name', 'webUrl', 'locale', 'shareByEmailEnabled', 'description', 'template'])) return no('the site body carries a field the list does not accept');
    if (b.shareByEmailEnabled !== undefined && b.shareByEmailEnabled !== false) return no('sharing by email is not on the list');
    const url = canonSiteUrl(cloud, b.webUrl);
    if (!url || !/\/(sites|teams)\//.test(url)) return no('the site webUrl must be a /sites/ or /teams/ URL on this cloud\'s SharePoint');
    if (typeof b.name !== 'string' || !optString(b.description) || !optString(b.locale)) return no('the site body has a field of the wrong type');
    // Named, and one of two, so the summary can say exactly what was made.
    if (!SITE_TEMPLATES.includes(b.template)) return no('a site create must name its template as sitepagepublishing or sts');
    return out('site.create', { webUrl: url, template: b.template, target: `${url} (template ${b.template})` });
  }
  // Everything else under /sites/{site id}
  if (k[0] === 'sites' && k.length >= 3) {
    if (!sitePat || !sitePat.test(s[1])) return no('site operations are only on the list by full site id (host,siteId,webId)');
    const site = s[1].toLowerCase();
    if (n.method === 'POST' && k.length === 3 && k[2] === 'lists') {
      const b = n.body;
      if (!isPlainObject(b) || !onlyKeys(b, ['displayName', 'description', 'list', 'columns'])) return no('the list body carries a field the list does not accept');
      if (typeof b.displayName !== 'string' || !optString(b.description)) return no('a list needs a displayName');
      if (b.list !== undefined && (!isPlainObject(b.list) || !onlyKeys(b.list, ['template', 'contentTypesEnabled']))) return no('the list settings carry a field the list does not accept');
      if (b.columns !== undefined && (!Array.isArray(b.columns) || !b.columns.every(isPlainObject))) return no('columns must be a list of objects');
      return out('list.create', { site, target: site });
    }
    if (n.method === 'POST' && k.length === 5 && k[2] === 'lists' && GUID.test(s[3]) && k[4] === 'items') {
      const b = n.body;
      if (!isPlainObject(b) || Object.keys(b).length !== 1 || !isPlainObject(b.fields)) return no('a list item create must carry only fields');
      return out('listitem.create', { site, target: site });
    }
    if (n.method === 'POST' && k.length === 3 && k[2] === 'pages') {
      const bad = pageBodyOk(n.body, true);
      return bad ? no(bad) : out('page.create', { site, target: site });
    }
    if (n.method === 'PATCH' && k.length === 5 && k[2] === 'pages' && GUID.test(s[3]) && k[4] === 'microsoft.graph.sitepage') {
      const bad = pageBodyOk(n.body, false);
      return bad ? no(bad) : out('page.edit', { site, target: site });
    }
    if (n.method === 'POST' && k.length === 6 && k[2] === 'pages' && GUID.test(s[3]) && k[4] === 'microsoft.graph.sitepage' && k[5] === 'publish') {
      if (n.body !== null && !(isPlainObject(n.body) && Object.keys(n.body).length === 0)) return no('a publish carries no body');
      return out('page.publish', { site, target: site });
    }
  }
  return no('this request is not one of the operations on the low-risk list');
}

// Is a classified request allowed under THIS agreement? Checks the operation
// type was on the card and the target is one the operator named or one the
// agreement created. `read(path, query)` is an async Graph GET returning
// { ok, json }. Returns { ok: true } or { ok: false, reason }.
async function evaluate(rec, cls, read) {
  if (!rec || rec.status !== 'active') return { ok: false, reason: 'no active agreement' };
  if (!cls || !cls.onList) return { ok: false, reason: (cls && cls.reason) || 'not on the list' };
  if (!rec.operations.includes(cls.op)) return { ok: false, reason: 'that operation type was not on the approval card' };
  const safeRead = async (p, q) => {
    try { return await read(p, q); } catch { return null; }
  };
  // The URL slug a Microsoft 365 group created under this agreement gets its
  // own site at. Such a site is the group's, never one this agreement created.
  const groupSlugs = () => new Set([...rec.createdGroupInfo.values()].map((g) => g.nickname).filter(Boolean));
  const slugOf = (url) => url.slice(url.lastIndexOf('/') + 1);
  switch (cls.op) {
    case 'group.create':
      return { ok: true };
    case 'site.create':
      if (groupSlugs().has(slugOf(cls.webUrl))) {
        return { ok: false, reason: 'that URL is where a group created under this agreement gets its own site' };
      }
      return { ok: true };
    case 'team.create':
      return rec.createdGroups.has(cls.group) ? { ok: true } : { ok: false, reason: 'a team may only be made from a group created under this agreement' };
    case 'group.member.add':
    case 'group.member.remove': {
      if (!rec.createdGroups.has(cls.group) && !rec.namedGroups.has(cls.group)) {
        return { ok: false, reason: 'that group is not on the approval card and was not created under this agreement' };
      }
      // Users only, confirmed by the directory rather than by the URL segment
      // the agent chose: a /users/{id} bind is not proof the id is a user.
      const r = await safeRead('/directoryObjects/' + cls.member, { $select: 'id' });
      const j = r && r.ok ? r.json || {} : null;
      if (!j || j['@odata.type'] !== '#microsoft.graph.user' || String(j.id || '').toLowerCase() !== cls.member) {
        return { ok: false, reason: 'the member could not be confirmed as a user' };
      }
      return { ok: true };
    }
    default: {
      if (!cls.site) return { ok: false, reason: 'no site' };
      if (rec.siteIds.has(cls.site)) return { ok: true };
      const notPermitted = { ok: false, reason: 'that site is not on the approval card and was not created under this agreement' };
      if (!rec.pendingSites.size) return notPermitted;
      // A site the agreement asked Microsoft to create becomes a target only
      // once Flightdeck has confirmed it itself. Site creation is asynchronous
      // (202 and an operation to poll), and the webUrl in the request proves
      // nothing: an existing site can live at that URL. So read the site AT
      // that URL, and accept it only if it resolves to this very site id,
      // was created no earlier than the create request was sent (less
      // CREATED_SKEW_MS for clock skew, backwards only), and is not the site
      // of a group created under this agreement.
      let unreadable = null;
      for (const [url, sentAt] of [...rec.pendingSites]) {
        const u = new URL(url);
        const r = await safeRead('/sites/' + u.hostname + ':' + u.pathname, { $select: 'id,webUrl,createdDateTime' });
        const j = r && r.ok ? r.json || null : null;
        const id = j ? String(j.id || '').toLowerCase() : '';
        if (!j || !id) { unreadable = url; continue; }
        const created = Date.parse(j.createdDateTime || '');
        if (canonSiteUrl(rec.cloud, j.webUrl) !== url || !Number.isFinite(created) || created < sentAt - CREATED_SKEW_MS) {
          // A site that was already there (or one Graph will not date) is
          // never this agreement's creation, however long anyone waits.
          rec.pendingSites.delete(url);
          rec.rejectedSiteUrls.add(url);
          continue;
        }
        if (id !== cls.site) continue; // confirmed as new, but it is another site
        // A Microsoft 365 group made under this agreement gets a site of its
        // own, provisioned about when it is made, so it can sit at this URL
        // with a fresh createdDateTime. That site belongs to the group and is
        // never counted as created here: by its URL slug, and by reading each
        // such group's site. A read that fails cannot rule it out, so the
        // write waits rather than trusting it.
        let groupSite = groupSlugs().has(slugOf(url));
        let groupUnread = null;
        for (const [gid, g] of rec.createdGroupInfo) {
          if (groupSite || !g.unified) continue;
          const gr = await safeRead('/groups/' + gid + '/sites/root', { $select: 'id,webUrl' });
          const gj = gr && gr.ok ? gr.json || null : null;
          if (!gj || !gj.id) { groupUnread = gid; continue; }
          if (String(gj.id).toLowerCase() === id || canonSiteUrl(rec.cloud, gj.webUrl) === url) groupSite = true;
        }
        if (groupSite) {
          rec.pendingSites.delete(url);
          rec.rejectedSiteUrls.add(url);
          continue;
        }
        if (groupUnread) {
          return {
            ok: false,
            refuse: true,
            reason: `Refused under the low-risk agreement: the site of group ${groupUnread}, created under this agreement, could not be read, so Microsoft Dev Console cannot rule out that ${url} is that group's site. ` +
              'Wait a minute for the group\'s site to finish provisioning, then retry this write.',
          };
        }
        rec.pendingSites.delete(url);
        rec.siteIds.add(cls.site);
        rec.createdSiteIds.add(cls.site);
        return { ok: true };
      }
      if (unreadable) {
        // Cannot tell yet whether this is the site being created, so the write
        // is refused outright rather than sent on with a normal card.
        return {
          ok: false,
          refuse: true,
          reason: `Refused under the low-risk agreement: the site being created at ${unreadable} could not be confirmed yet. ` +
            'Site creation finishes in the background. Wait for it to finish, read the site with graph_read at that URL to get its full site id, then retry this write by that id.',
        };
      }
      return notPermitted;
    }
  }
}

// Check a proposal's arguments and confirm every named group and site against
// the tenant. Returns { error } or { task, reason, operations, groups, sites }.
async function resolveProposal(cloud, input, read) {
  if (!GRAPH_HOSTS[cloud]) return { error: 'Low-risk agreements are only available on Commercial and GCC High profiles.' };
  const a = input || {};
  const task = typeof a.task === 'string' ? a.task.trim() : '';
  if (!task) return { error: 'Say what the task is in `task`: one sentence.' };
  const ops = Array.isArray(a.operations) ? [...new Set(a.operations)] : [];
  if (!ops.length || !ops.every((o) => OP_IDS.has(o))) {
    return { error: 'operations must be a non-empty list drawn from: ' + [...OP_IDS].join(', ') + '. Nothing else can be agreed.' };
  }
  const groupsIn = a.groups === undefined ? [] : a.groups;
  const sitesIn = a.sites === undefined ? [] : a.sites;
  if (!Array.isArray(groupsIn) || groupsIn.length > 20) return { error: 'groups must be a list of at most 20 group object ids.' };
  if (!Array.isArray(sitesIn) || sitesIn.length > 10) return { error: 'sites must be a list of at most 10 site ids or site URLs.' };
  const safeRead = async (p, q) => {
    try { return await read(p, q); } catch { return null; }
  };
  const groups = [];
  for (const g of groupsIn) {
    if (typeof g !== 'string' || !GUID.test(g)) return { error: `Groups are named by object id; "${g}" is not one. Look it up with graph_read first.` };
    const r = await safeRead('/groups/' + g.toLowerCase(), { $select: 'id,displayName,isAssignableToRole' });
    const j = r && r.ok ? r.json || {} : null;
    if (!j || String(j.id || '').toLowerCase() !== g.toLowerCase()) return { error: `Group ${g} could not be read from the tenant, so it cannot go on the card.` };
    // null is how Graph reports a group made before the property existed,
    // which cannot be role-assignable. Missing or true is refused.
    if (!Object.prototype.hasOwnProperty.call(j, 'isAssignableToRole') || (j.isAssignableToRole !== false && j.isAssignableToRole !== null)) {
      return { error: `Group ${j.displayName || g} is role-assignable (or its status could not be confirmed), so it can never be in a low-risk agreement.` };
    }
    if (!groups.some((x) => x.id === g.toLowerCase())) groups.push({ id: g.toLowerCase(), displayName: String(j.displayName || g) });
  }
  const sitePat = siteIdPattern(cloud);
  const sites = [];
  for (const ref of sitesIn) {
    let readPath = null;
    if (typeof ref === 'string' && sitePat.test(ref)) {
      readPath = '/sites/' + ref.toLowerCase();
    } else {
      const url = canonSiteUrl(cloud, ref);
      if (!url) return { error: `Sites are named by full site id (host,siteId,webId) or by their https URL on this cloud's SharePoint; "${ref}" is neither.` };
      const u = new URL(url);
      readPath = '/sites/' + u.hostname + (u.pathname && u.pathname !== '/' ? ':' + u.pathname : '');
    }
    const r = await safeRead(readPath, { $select: 'id,webUrl,displayName' });
    const j = r && r.ok ? r.json || {} : null;
    const id = j ? String(j.id || '').toLowerCase() : '';
    if (!j || !sitePat.test(id)) return { error: `Site ${ref} could not be read from the tenant, so it cannot go on the card.` };
    if (!sites.some((x) => x.id === id)) sites.push({ id, webUrl: String(j.webUrl || ''), displayName: String(j.displayName || j.webUrl || id) });
  }
  return { task, reason: typeof a.reason === 'string' ? a.reason : '', operations: ops, groups, sites };
}

// A digest of a request body exactly as it goes on the wire, so the handler can
// tell the request the gate checked from any other with the same method and
// path. undefined and null are the same thing: no body.
function bodyDigest(body) {
  const text = body === undefined || body === null ? 'null' : JSON.stringify(body);
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function formatLeft(ms) {
  const m = Math.max(0, Math.floor(ms / 60000));
  const h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}m` : `${m}m`;
}

// The agreements themselves, one per profile at most, in memory only: an app
// restart ends every agreement by construction.
class LowRiskAgreements {
  constructor({ now = () => Date.now(), onChange = () => {}, setTimer = (fn, ms) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t; }, clearTimer = (t) => clearTimeout(t) } = {}) {
    this.now = now;
    this.onChange = onChange;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.recs = new Map();
    this._seq = 0;
  }

  _emit(profileId) {
    try { this.onChange(profileId, this.publicState(profileId)); } catch {}
  }

  get(profileId) {
    return this.recs.get(profileId) || null;
  }

  // The active agreement, or null. Ends an expired one on the way, so the time
  // cap holds even if the timer never fired (a suspended machine).
  active(profileId) {
    const rec = this.recs.get(profileId);
    if (!rec || rec.status !== 'active') return null;
    if (this.now() >= rec.deadline) {
      this.end(profileId, 'cap_time');
      return null;
    }
    return rec;
  }

  // The ended agreement whose summary still waits for the operator, or null.
  blocked(profileId) {
    const rec = this.recs.get(profileId);
    if (rec && rec.status === 'active' && this.now() >= rec.deadline) this.end(profileId, 'cap_time');
    const r = this.recs.get(profileId);
    return r && r.status === 'ended' ? r : null;
  }

  activate(profileId, spec) {
    if (this.recs.has(profileId)) return { error: 'This profile already has a low-risk agreement.' };
    const start = this.now();
    const rec = {
      id: `lr-${++this._seq}-${start}`,
      profileId,
      status: 'active',
      // The one conversation (engine, account and conversation generation)
      // that proposed it. Only that conversation may use it; see assistant.js.
      owner: String(spec.owner || ''),
      engine: spec.engine === 'codex' || spec.engine === 'custom' ? spec.engine : 'claude',
      ticket: spec.ticket,
      ticketTitle: spec.ticketTitle || spec.ticket,
      task: spec.task,
      cloud: spec.cloud,
      cloudLabel: spec.cloudLabel || spec.cloud,
      operations: spec.operations.slice(),
      groups: spec.groups.slice(),
      sites: spec.sites.slice(),
      namedGroups: new Set(spec.groups.map((g) => g.id)),
      siteIds: new Set(spec.sites.map((x) => x.id)),
      createdGroups: new Set(),
      // group id -> { nickname, unified } for groups created under it, so a
      // Microsoft 365 group's own site is never taken for a created site.
      createdGroupInfo: new Map(),
      createdSiteIds: new Set(),
      // webUrl -> when its create request was sent. Not yet a target: see
      // evaluate. A URL moves to siteIds once confirmed, or to rejectedSiteUrls
      // when the site found there predates the request.
      pendingSites: new Map(),
      rejectedSiteUrls: new Set(),
      startedAt: start,
      deadline: start + MAX_MS,
      changes: [],
      endedAt: null,
      endReason: null,
      timer: null,
    };
    rec.timer = this.setTimer(() => this.end(profileId, 'cap_time'), MAX_MS);
    this.recs.set(profileId, rec);
    this._emit(profileId);
    return { rec };
  }

  end(profileId, reason) {
    const rec = this.recs.get(profileId);
    if (!rec || rec.status !== 'active') return false;
    rec.status = 'ended';
    rec.endedAt = this.now();
    rec.endReason = END_TEXT[reason] ? reason : 'operator';
    if (rec.timer) { try { this.clearTimer(rec.timer); } catch {} rec.timer = null; }
    this._emit(profileId);
    return true;
  }

  // The profiles that have an agreement record, in any state. A copy, so a
  // caller that ends agreements while walking it cannot disturb the walk.
  profileIds() {
    return [...this.recs.keys()];
  }

  endAllExcept(keepProfileId, reason) {
    for (const id of [...this.recs.keys()]) if (id !== keepProfileId) this.end(id, reason);
  }

  acknowledge(profileId, agreementId) {
    const rec = this.recs.get(profileId);
    if (!rec) return { error: 'There is no agreement to acknowledge.' };
    if (rec.status !== 'ended') return { error: 'The agreement is still active; end it first.' };
    if (agreementId !== rec.id) return { error: 'That agreement is no longer the one on this profile.' };
    this.recs.delete(profileId);
    this._emit(profileId);
    return { ok: true };
  }

  // A change is about to run under the agreement. Returns its number, or null
  // when the cap is already reached (and ends the agreement).
  beginChange(profileId, { op, operation, summary, target }) {
    const rec = this.active(profileId);
    if (!rec) return null;
    if (rec.changes.length >= MAX_CHANGES) {
      this.end(profileId, 'cap_changes');
      return null;
    }
    const n = rec.changes.length + 1;
    rec.changes.push({
      n, op, opLabel: opLabel(op), operation: operation || '', summary: summary || '', target: target || '',
      at: this.now(), result: 'pending', status: null,
    });
    this._emit(profileId);
    return n;
  }

  _change(rec, n) {
    return rec ? rec.changes.find((c) => c.n === n) || null : null;
  }

  changeResult(profileId, agreementId, n, { ok, status, createdGroupId, createdGroupNickname, createdGroupUnified, createdSiteUrl, createdSentAt } = {}) {
    const rec = this.recs.get(profileId);
    if (!rec || rec.id !== agreementId) return;
    const c = this._change(rec, n);
    if (!c) return;
    c.result = ok ? 'applied' : 'failed';
    c.status = typeof status === 'number' ? status : null;
    if (ok) {
      if (createdGroupId && GUID.test(createdGroupId)) {
        rec.createdGroups.add(createdGroupId.toLowerCase());
        rec.createdGroupInfo.set(createdGroupId.toLowerCase(), { nickname: String(createdGroupNickname || '').toLowerCase(), unified: createdGroupUnified === true });
      }
      // Only an accepted create (201, or 202 for the asynchronous one) can
      // lead to a site, and even then it is only pending: nothing the
      // response carries makes the site a target. evaluate confirms it.
      if (createdSiteUrl && (status === 201 || status === 202) && Number.isFinite(createdSentAt)
        && !rec.rejectedSiteUrls.has(createdSiteUrl)) {
        rec.pendingSites.set(createdSiteUrl, createdSentAt);
      }
    }
    this._emit(profileId);
    if (!ok) this.end(profileId, 'failed');
    // THE CAP ENDS IT WHEN THE 50th CHANGE LANDS, not when a 51st is tried.
    // beginChange checks the cap BEFORE it pushes, so on its own it can only
    // fire on an attempted 51st, and an agreement that stops naturally at 50
    // would sit active with its whole remaining time budget and no summary.
    // Here the result of the last permitted change is in, which is exactly the
    // moment the operator should be shown the summary.
    else if (rec.changes.length >= MAX_CHANGES) this.end(profileId, 'cap_changes');
  }

  publicState(profileId) {
    const rec = this.recs.get(profileId);
    if (!rec) return null;
    const now = this.now();
    return {
      id: rec.id,
      profileId: rec.profileId,
      engine: rec.engine,
      status: rec.status,
      ticket: rec.ticket,
      ticketTitle: rec.ticketTitle,
      task: rec.task,
      cloud: rec.cloud,
      cloudLabel: rec.cloudLabel,
      operations: rec.operations.map((id) => ({ id, label: opLabel(id) })),
      groups: rec.groups.map((g) => ({ ...g })),
      sites: rec.sites.map((x) => ({ ...x })),
      created: { groups: [...rec.createdGroups], sites: [...rec.createdSiteIds], pendingSites: [...rec.pendingSites.keys()] },
      startedAt: rec.startedAt,
      deadline: rec.deadline,
      maxChanges: MAX_CHANGES,
      changeCount: rec.changes.length,
      chipText: `Low-risk: ${rec.changes.length} of ${MAX_CHANGES} changes, ${formatLeft(rec.deadline - now)} left`,
      endedAt: rec.endedAt,
      endReason: rec.endReason,
      endReasonText: rec.endReason ? END_TEXT[rec.endReason] : null,
      changes: rec.changes.map((c) => ({ ...c })),
    };
  }

  // One plain line per change for the ticket log when the agreement ends.
  summaryText(profileId) {
    const rec = this.recs.get(profileId);
    if (!rec) return '';
    const lines = rec.changes.map((c) => `#${c.n} ${c.operation}${c.op === 'site.create' && c.target ? ' ' + c.target : ''} ${c.result}${typeof c.status === 'number' ? ' ' + c.status : ''}`);
    return `Low-risk agreement ${rec.id} ended: ${END_TEXT[rec.endReason] || ''} ${rec.changes.length} change(s). ` + lines.join('; ');
  }
}

module.exports = {
  LowRiskAgreements, classify, evaluate, resolveProposal, normalizeRequest, canonSiteUrl, bodyDigest, CREATED_SKEW_MS, SITE_TEMPLATES,
  OPERATIONS, OP_IDS, END_TEXT, ENDS_WHEN, STILL_STOPS, HOW_IT_WORKS, GRAPH_HOSTS, MAX_CHANGES, MAX_MS, formatLeft,
};
