// Blade favorites: the pages the operator pins to the Favorites button at the
// end of the blade category row, one list per cloud.
//
//   store.data.favorites    { commercial: [{ id, name, url }, ...], gcchigh: [...] }
//
// Keyed by CLOUDS id, as activeProfileByCloud is, and shared by every tenant
// profile in that cloud. It is a view preference like the profile menu
// (src/profile-menu.js), never an assistant setting: nothing in it changes what
// an agent can do, so it is held once in the store and not in a profile's silo
// (src/silos.js). The array order is the menu order.
//
// A favorite is NOT a portal. It never enters PORTALS and never goes through
// applyLocalPortals, because anything in the catalog feeds cloudHosts and from
// there trustedHosts, which hands that host and every subdomain of it the
// clipboard, openExternal and the location (src/voice-ipc.js), and makes the
// host "this cloud's own" for otherCloudOf. A github.com favorite put there
// would be trusted with the clipboard, and GitHub would turn into a Commercial
// host that every GCC High agent path refuses. So favorites keep their own
// record and main resolves their tabs through asPortal below, which only ever
// looks in the list of the cloud it is asked about. The agent's tools
// (portal_list, portal_screenshot, the voice jump) read the catalog and never
// see a favorite.
//
// How one opens is decided here too (opensSignedIn). A Microsoft admin page of
// the cloud on screen opens signed in, in the profile's own partition, like any
// portal. Everything else, GitHub included, opens under the Web browser tab's
// rules: the separate browse partition, no autofill, the address bar, and none
// of the trusted-host permissions. That includes the other cloud's portals: the
// operator may pin a .com page under GCC High and a .us page under Commercial
// (3.3.1), and such a page opens in the browse partition, never the profile's
// own, whose session belongs to its own cloud. Its row names the cloud.
//
// main owns the record and is the only writer. What the page sends is checked
// here in full before a byte of it is kept, and anything wrong is refused whole
// with the store left as it was.
//
// Pure: no Electron, no filesystem. main.js loads Electron and no test can
// require it, so the decisions live here where a headless test can reach
// them.
'use strict';

const crypto = require('crypto');
const { plainObject } = require('./values');
const { CLOUDS, PORTALS, otherCloudOf } = require('./portals');
const { SIGNIN_HOST, CUSTOMER_HOST, isAdminHost } = require('./capture');
// The sign-in hosts autofill fills on, login.windows.net among them, which
// capture.js's SIGNIN_HOST does not name. Pure, like the two above.
const { loginHostOf } = require('./autofill');

const KEY = 'favorites';
// The category the button and its menu go by. No catalog category is called
// this, so popupCatMenu can tell the two apart by name.
const GROUP = 'Favorites';
const MAX = 50; // per cloud
const NAME_MAX = 80;
const SHORT_MAX = 24; // a tab chip's label, as the catalog's short names are
const URL_MAX = 4096;
// Every favorite id. A built-in portal id never starts with fav-, and
// local-portals.js refuses one that does, so portalFor in main can send a tab
// here by its id alone.
const ID_RE = /^fav-[a-z0-9]{8}$/;
const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
// The government clouds this build offers. Their Microsoft hosts end in .us or
// .mil, and a favorite only opens signed in on a host of its own cloud's family:
// otherCloudOf knows only the catalog's hosts, and says nothing about
// contoso.sharepoint.com under GCC High or contoso.sharepoint.us under
// Commercial. DoD would join this set if it comes back.
const GOV = new Set(['gcchigh']);
const GOV_HOST = /\.(us|mil)$/i;
// A bare address as the Web browser tab's address bar takes it (main.js,
// browser-navigate): a host with at least one dot, then a path, a query or a
// fragment. It is given https:// in front.
const BARE_RE = /^[\w-]+(\.[\w-]+)+([/?#].*)?$/;
// CUSTOMER_HOST (capture.js) names the hosts under a Microsoft admin domain
// whose pages the customer writes in full. A favorite on one opens in the
// browse session like any other site, never signed in as the profile with its
// saved sign-in attached and the agent allowed to drive it.
// Query and fragment parameters that carry a credential: an OAuth code or token
// handed back to a page, a client secret or password, a storage SAS signature,
// and an Azure Functions or API Management key. A page just signed in to still
// has some of these in its address, and "Add this page" offers that address.
// Kept in a favorite, one would sit in the store and go to the page with every
// state push, so they are taken off the address offered (pinnable) and an
// address that still carries one is refused. Compared in lower case.
const SECRET_PARAMS = new Set([
  'access_token', 'id_token', 'refresh_token', 'token', 'client_secret', 'password',
  'sig', 'api-key', 'apikey', 'subscription-key',
]);
// "code" is an ordinary name too (?code=US on a lookup page), and refusing it
// everywhere turned such pages away and had "Add this page" offer a different
// page. It counts as a credential when the address says so: beside the
// parameters an OAuth response carries, with the shape of an Entra sign-in code
// (0.A...), long enough to be an opaque code or key, or on an Azure Functions
// address, where ?code= is the function key.
const OAUTH_COMPANIONS = ['state', 'session_state', 'client_info', 'token_type', 'expires_in'];
const FUNCTIONS_HOST = /(^|\.)azurewebsites\.(net|us)$/i;
function codeIsSecret(value, ctx) {
  return ctx.oauth || ctx.functions || /^0\.a/i.test(value) || value.length >= 20;
}
// The tenant a portal deep link names: Azure portal, Entra and Intune links
// carry it at the start of the fragment (#@contoso.onmicrosoft.com/...).
const TENANT_LINK = /^#@([a-z0-9][a-z0-9.-]{0,252})(?=[/?]|$)/i;

// Refusals are fixed text, so nothing a caller sent can end up inside one. The
// only thing ever put into one is a cloud name, and that is taken from CLOUDS.
const REFUSED = Object.freeze({
  sender: 'Favorites can only be changed from the main Microsoft Dev Console window.',
  shape: 'The favorites change was not in the form Microsoft Dev Console sends.',
  cloud: 'Favorites are kept per cloud, and the change named no cloud this build offers.',
  name: 'A favorite\'s name has to be text.',
  url: 'Type the address of a page, such as https://github.com/org/repo.',
  long: 'That address is longer than ' + URL_MAX + ' characters.',
  https: 'Only an https address can be a favorite.',
  credentials: 'An address with a user name or password in it cannot be a favorite.',
  signin: 'A Microsoft sign-in page cannot be a favorite: its address holds a one-time sign-in. Pin the page you land on after signing in.',
  secret: 'An address with a sign-in code, a token, a key or a signature in it cannot be a favorite. Take that part off the address and try again.',
  unknown: 'That favorite is no longer in this cloud\'s list.',
  duplicate: 'That address is already a favorite.',
  full: 'This cloud already has ' + MAX + ' favorites. Remove one first.',
  order: 'The favorites order did not name each of this cloud\'s favorites exactly once.',
  id: 'Microsoft Dev Console could not make an id for the new favorite.',
});
// The name a row shows for a page of another cloud, by CLOUDS id.
const CLOUD_NAME = Object.freeze(Object.fromEntries(CLOUDS.map((c) => [c.id, c.name])));

function refuse(error) {
  return { ok: false, error };
}

const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// Records from the page must be plain (values.js plainObject): the IPC is a
// structured clone, which carries a Map, a Set or a Date across whole, and
// Object.keys of each is empty (see profile-menu.js).

// Exactly these keys, each its own property, and nothing else.
function exactly(arg, keys) {
  if (!plainObject(arg)) return false;
  const have = Object.keys(arg);
  return have.length === keys.length && keys.every((k) => own(arg, k));
}

// A cloud this build offers. A string compared against the CLOUDS ids, so
// '__proto__', 'constructor' and the removed 'dod' are not clouds.
function isCloud(cloud) {
  return typeof cloud === 'string' && CLOUDS.some((c) => c.id === cloud);
}

function isFavId(id) {
  return typeof id === 'string' && ID_RE.test(id);
}

// The name of one a=b part of a query, as a page reads it, in lower case.
function paramName(part) {
  const name = part.split('=')[0].replace(/\+/g, ' ');
  try {
    return decodeURIComponent(name).trim().toLowerCase();
  } catch {
    return name.trim().toLowerCase();
  }
}

// A query-shaped string (a=1&b=2, or a=1;b=2) without the parameters that carry
// a credential. Every other part is kept exactly as it was written, with the
// separator that followed it, so a string with nothing to drop comes back
// unchanged.
function dropSecrets(qs, where) {
  const tokens = qs.split(/([&;])/);
  const parts = [];
  for (let i = 0; i < tokens.length; i += 2) parts.push({ text: tokens[i], sep: tokens[i + 1] || '' });
  const names = new Set(parts.map((p) => paramName(p.text)));
  const ctx = { oauth: OAUTH_COMPANIONS.some((n) => names.has(n)), functions: !!(where && where.functions) };
  const kept = parts.filter((p) => {
    const n = paramName(p.text);
    if (SECRET_PARAMS.has(n)) return false;
    if (n === 'code') return !codeIsSecret(p.text.slice(p.text.indexOf('=') + 1 || p.text.length), ctx);
    return true;
  });
  return kept.map((p, i) => p.text + (i < kept.length - 1 ? (p.sep || '&') : '')).join('');
}

// The address with the credential parameters taken off its query and its
// fragment, as a string. A fragment is read as parameters from its first '?' on
// (a hash route such as #view/x?code=...), or whole when it has no '?' and is
// made of them (#access_token=...&token_type=Bearer). Unchanged when it has
// none, so an address is never rewritten for nothing.
function stripSecrets(u) {
  const out = new URL(u.href);
  // An Azure Functions address takes its function key as ?code=: on the
  // default host, or on any host routing under /api/ (Functions' prefix). A
  // sign-in callback path (/cb, /callback, /signin-oidc, /oauth2/..., /auth,
  // /redirect) receives an OAuth code even when no state rides with it.
  const where = {
    functions: FUNCTIONS_HOST.test(u.hostname.replace(/\.$/, '')) || /\/api\//i.test(u.pathname)
      || /\/(cb|callback|signin-[\w-]+|oauth2?|oauth2?callback|auth|redirect)(\/|$)/i.test(u.pathname),
  };
  const q = u.search.slice(1);
  if (q) {
    const kept = dropSecrets(q, where);
    if (kept !== q) out.search = kept ? '?' + kept : '';
  }
  const h = u.hash.slice(1);
  const at = h.indexOf('?');
  if (at >= 0) {
    // A fragment can start as parameters and carry a '?' later on
    // (#access_token=...&state=/home?x=1), so the part before the '?' is read
    // as parameters too when it holds any. A hash route's segments never name
    // a credential, so they pass through unchanged.
    const head = h.slice(0, at);
    const tail = h.slice(at + 1);
    const keptHead = head.includes('=') ? dropSecrets(head, where) : head;
    const keptTail = dropSecrets(tail, where);
    if (keptHead !== head || keptTail !== tail) out.hash = keptHead + (keptTail ? '?' + keptTail : '');
  } else if (h.includes('=')) {
    const kept = dropSecrets(h, where);
    if (kept !== h) out.hash = kept;
  }
  return out.href;
}

// The address "Add this page" offers for the page a view is on: its own, with
// the credential parameters taken off. normalizeUrl refuses an address that
// still carries one, so what is offered can be saved as it stands.
function pinnable(href) {
  let u;
  try {
    u = new URL(String(href));
  } catch {
    return String(href == null ? '' : href);
  }
  return stripSecrets(u);
}

// The tenant a portal deep link names (TENANT_LINK), in lower case, or '' for
// a link that names none.
function linkTenant(href) {
  let u;
  try {
    u = new URL(String(href));
  } catch {
    return '';
  }
  const m = TENANT_LINK.exec(u.hash);
  return m ? m[1].toLowerCase() : '';
}

// The tenant a favorite links into, when it is none of the names the profile on
// screen is known by (main gives them: the tenant it names, the one its sign-in
// landed in and its SharePoint prefix's), or ''. The list is shared by every
// profile in the cloud, so a deep link pinned under one client's profile shows
// under the next client's too, and opens in that profile's session. The menu
// and the editor name the tenant, so the operator can tell before opening it.
// A tenant with more than one domain can be named by one the profile is not
// known by; it is then named all the same, which is still true.
function otherTenant(f, known) {
  const t = f && typeof f.tenant === 'string' ? f.tenant : '';
  if (!t) return '';
  const names = (Array.isArray(known) ? known : []).map((n) => String(n || '').toLowerCase());
  return names.includes(t) ? '' : t;
}

// The address as it will be kept, or a refusal. https only: http would carry a
// signed-in session in the clear, and javascript:, data:, file:, blob:, about:
// and the rest have no business behind a button that opens a page. No user name
// or password in it, never a Microsoft sign-in page, whose address holds a
// one-time sign-in that is spent the moment it is used, and no credential
// carried as a parameter (SECRET_PARAMS).
function normalizeUrl(input) {
  if (typeof input !== 'string') return refuse(REFUSED.url);
  const raw = input.trim();
  if (!raw) return refuse(REFUSED.url);
  if (raw.length > URL_MAX) return refuse(REFUSED.long);
  let u;
  try {
    u = new URL(BARE_RE.test(raw) ? 'https://' + raw : raw);
  } catch {
    return refuse(REFUSED.url);
  }
  if (u.protocol !== 'https:') return refuse(REFUSED.https);
  // One dot at the end names the same host (portal.azure.com. is
  // portal.azure.com, and so is portal.azure.com%2e), but every rule after
  // this compares the host by name: otherCloudOf with the catalog's hosts and
  // isAdminHost with ADMIN_HOST, none of which ends in a dot. Left on, it took
  // the Commercial portal past the cloud rule under GCC High. So it comes off
  // before anything judges the host, and the address is kept without it. An
  // empty label left after that (a.., a..b, a lone dot) names no host.
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host.split('.').includes('')) return refuse(REFUSED.url);
  if (host !== u.hostname) {
    u.hostname = host;
    if (u.hostname !== host) return refuse(REFUSED.url);
  }
  if (u.username || u.password) return refuse(REFUSED.credentials);
  if (SIGNIN_HOST.test(host) || loginHostOf(u.href)) return refuse(REFUSED.signin);
  if (stripSecrets(u) !== u.href) return refuse(REFUSED.secret);
  if (u.href.length > URL_MAX) return refuse(REFUSED.long);
  return { ok: true, url: u.href, host };
}

// The URL rules, for a cloud already known to be one, and where the page will
// open. A page of the other cloud is kept (the operator pins .com pages under
// GCC High and .us pages under Commercial), but it never opens signed in: a
// profile's partition holds only its own cloud's session, so portal.azure.com
// there lands on Commercial sign-in inside a GCC High profile and could tangle
// its sign-in. otherCloud names that cloud: the one otherCloudOf places the
// host in, or for a Microsoft admin host otherCloudOf does not know, the one
// its domain family belongs to (.us and .mil for government). signedIn is
// opensSignedIn, worked out from the same reading.
function judge(cloud, input) {
  const n = normalizeUrl(input);
  if (!n.ok) return n;
  const gov = GOV_HOST.test(n.host);
  const admin = isAdminHost(n.url);
  let otherCloud = otherCloudOf(cloud, n.url) || '';
  if (!otherCloud && admin && GOV.has(cloud) !== gov) otherCloud = gov ? [...GOV][0] : 'commercial';
  const signedIn = !otherCloud && admin && !CUSTOMER_HOST.test(n.host) && GOV.has(cloud) === gov;
  return { ok: true, url: n.url, host: n.host, signedIn, otherCloud };
}

function checkUrl(cloud, input) {
  if (!isCloud(cloud)) return refuse(REFUSED.cloud);
  return judge(cloud, input);
}

// Whether a favorite opens signed in as the profile on screen, in its own
// partition with its saved sign-in: only on a Microsoft admin host (the list
// the agent's automation is held to) that is not one whose pages a customer
// writes (CUSTOMER_HOST), that otherCloudOf does not place in the other cloud,
// and whose domain family is this cloud's (.us and .mil for government,
// anything else for Commercial). Everything else opens in the separate browse
// partition, as the Web browser tab does.
function opensSignedIn(cloud, href) {
  if (!isCloud(cloud)) return false;
  let host;
  try {
    host = new URL(String(href)).hostname.toLowerCase();
  } catch {
    return false;
  }
  return isAdminHost(href) && !CUSTOMER_HOST.test(host) && otherCloudOf(cloud, href) === '' && GOV.has(cloud) === GOV_HOST.test(host);
}

// A name as it is kept and shown. "Add this page" fills it in from the page's
// own title, which the page controls, so control characters become spaces and
// format characters go: zero-width spaces and joiners, the bidi overrides and
// isolates that make text read in an order other than the one it is stored in,
// and the byte order mark. Runs of space collapse, and it is cut to NAME_MAX
// characters. A blank name is the host.
function cleanName(input, host) {
  let s = typeof input === 'string' ? input.slice(0, URL_MAX) : '';
  if (typeof s.toWellFormed === 'function') s = s.toWellFormed();
  s = s.replace(/\p{Cc}/gu, ' ').replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').trim();
  s = Array.from(s).slice(0, NAME_MAX).join('').trim();
  return s || String(host || '');
}

// The cloud's list as it is saved, read without trusting it. A record that is
// missing or damaged (hand-edited, or written by something else) reads as no
// favorites, and so does a list that is not a list.
function savedList(store, cloud) {
  const rec = store && store.data && plainObject(store.data[KEY]) ? store.data[KEY] : null;
  return rec && own(rec, cloud) && Array.isArray(rec[cloud]) ? rec[cloud] : [];
}

// The last reading of each cloud's list, keyed by what it was read from. Every
// state push reads the list, and so does every favorite tab's chip on it, and
// a portal load fires several pushes a second; checking fifty addresses again
// each time asks otherCloudOf to parse the whole catalog fifty times. The key
// is the saved list's text and the catalog's size, since otherCloudOf answers
// from the catalog and applyLocalPortals only ever adds to it, so a change to
// either is a new key and a fresh reading.
const memo = new Map();
const catalogSize = () => CLOUDS.map((c) => (PORTALS[c.id] || []).length).join(',');

// The cloud's favorites, as the menu, the editor and the tabs are given them.
// Never throws. Every entry is checked again by today's rules, so one that
// would be refused now (a damaged one, another cloud's address, a sign-in page,
// a repeat of an earlier id or address) is skipped rather than shown, and no
// more than MAX are read. Each call returns its own copies.
function view(store, cloud) {
  if (!isCloud(cloud)) return [];
  const list = savedList(store, cloud);
  let key = null;
  try { key = catalogSize() + '\n' + JSON.stringify(list); } catch { /* unreadable as text: read it the long way */ }
  const hit = key === null ? null : memo.get(cloud);
  if (hit && hit.key === key) return hit.out.map((f) => ({ ...f }));
  const out = [];
  const ids = new Set();
  const urls = new Set();
  // An index loop, so a hole in a sparse list is read as the nothing it is.
  for (let i = 0; i < list.length && out.length < MAX; i++) {
    const e = list[i];
    if (!plainObject(e) || !isFavId(e.id) || ids.has(e.id)) continue;
    const u = judge(cloud, e.url);
    if (!u.ok || urls.has(u.url)) continue;
    ids.add(e.id);
    urls.add(u.url);
    out.push({ id: e.id, name: cleanName(e.name, u.host), url: u.url, host: u.host, signedIn: u.signedIn, otherCloud: u.otherCloud, tenant: linkTenant(u.url) });
  }
  if (key !== null) memo.set(cloud, { key, out: out.map((f) => ({ ...f })) });
  return out;
}

// One favorite in the shape main's tab code takes a portal in, or null when this
// cloud's list does not hold it. Only that cloud's list is looked in, so a
// Commercial favorite's tab can never be resolved, shown or opened under GCC
// High. browser is what picks the partition, autofill and the address bar in
// createView; favorite tells it to load the address rather than the Web browser
// tab's start page.
function asPortal(store, cloud, id) {
  if (!isFavId(id)) return null;
  const f = view(store, cloud).find((x) => x.id === id);
  if (!f) return null;
  return {
    id: f.id,
    name: f.name,
    short: Array.from(f.name).slice(0, SHORT_MAX).join('').trim() || f.host,
    url: f.url,
    host: f.host,
    tenant: f.tenant,
    category: GROUP,
    favorite: true,
    browser: !f.signedIn,
    otherCloud: f.otherCloud,
  };
}

// A native menu label. Windows reads & in a menu label as the mark for its
// keyboard shortcut, and && as a plain &. other is the tenant the favorite
// links into when it is not the profile's (otherTenant), named after the host,
// and a page of the other cloud names that cloud (cloudLabel).
function menuLabel(f, other) {
  const tenant = typeof other === 'string' && other ? ', tenant ' + other : '';
  const cloud = cloudLabel(f) ? ', ' + cloudLabel(f) : '';
  return String((f && f.name) || '').replace(/&/g, '&&') + '  (' + String((f && f.host) || '') + cloud + tenant.replace(/&/g, '&&') + ')';
}

// The name of the other cloud a favorite's page belongs to, or ''. Only a
// cloud this build offers is named, so a damaged value names nothing.
function cloudLabel(f) {
  const c = f && typeof f.otherCloud === 'string' ? f.otherCloud : '';
  return c && Object.prototype.hasOwnProperty.call(CLOUD_NAME, c) ? CLOUD_NAME[c] : '';
}

// Writes the cloud's new list whole and keeps the other clouds' lists as they
// were. Only the clouds this build offers are kept in the record.
function write(store, cloud, list) {
  const rec = store.data && plainObject(store.data[KEY]) ? store.data[KEY] : null;
  const out = {};
  for (const c of CLOUDS) {
    if (c.id === cloud) out[c.id] = list.map((f) => ({ id: f.id, name: f.name, url: f.url }));
    else if (rec && own(rec, c.id) && Array.isArray(rec[c.id])) out[c.id] = rec[c.id];
  }
  store.data[KEY] = out;
  if (typeof store.save === 'function') store.save();
}

// Ids already used in any cloud, so a new one is new everywhere.
function usedIds(store) {
  const used = new Set();
  for (const c of CLOUDS) {
    for (const e of savedList(store, c.id)) if (plainObject(e) && typeof e.id === 'string') used.add(e.id);
  }
  return used;
}

function randomId() {
  const bytes = crypto.randomBytes(8);
  let s = 'fav-';
  for (const b of bytes) s += ID_CHARS[b % ID_CHARS.length];
  return s;
}

// The fields every change carries, checked the same way. Returns the cloud's
// current favorites alongside, or a refusal.
function begin(store, arg, keys) {
  if (!exactly(arg, keys)) return refuse(REFUSED.shape);
  if (!isCloud(arg.cloud)) return refuse(REFUSED.cloud);
  if (keys.includes('name') && typeof arg.name !== 'string') return refuse(REFUSED.name);
  const current = view(store, arg.cloud);
  if (keys.includes('id') && !(isFavId(arg.id) && current.some((f) => f.id === arg.id))) return refuse(REFUSED.unknown);
  return { ok: true, cloud: arg.cloud, current };
}

// { cloud, name, url }: a new favorite at the end of the cloud's list.
// opts.newId lets a test name the id; whatever it gives is held to ID_RE and
// must be new.
function add(store, arg, opts = {}) {
  const b = begin(store, arg, ['cloud', 'name', 'url']);
  if (!b.ok) return b;
  if (b.current.length >= MAX) return refuse(REFUSED.full);
  const u = judge(b.cloud, arg.url);
  if (!u.ok) return u;
  if (b.current.some((f) => f.url === u.url)) return refuse(REFUSED.duplicate);
  const make = typeof opts.newId === 'function' ? opts.newId : randomId;
  const used = usedIds(store);
  let id = null;
  for (let i = 0; i < 16 && !id; i++) {
    const next = make();
    if (isFavId(next) && !used.has(next)) id = next;
  }
  if (!id) return refuse(REFUSED.id);
  write(store, b.cloud, b.current.concat({ id, name: cleanName(arg.name, u.host), url: u.url }));
  return { ok: true, id };
}

// { cloud, id, name, url }: a favorite renamed or moved to another address, in
// the same place in the list.
function update(store, arg) {
  const b = begin(store, arg, ['cloud', 'id', 'name', 'url']);
  if (!b.ok) return b;
  const u = judge(b.cloud, arg.url);
  if (!u.ok) return u;
  if (b.current.some((f) => f.id !== arg.id && f.url === u.url)) return refuse(REFUSED.duplicate);
  const name = cleanName(arg.name, u.host);
  write(store, b.cloud, b.current.map((f) => (f.id === arg.id ? { id: f.id, name, url: u.url } : f)));
  return { ok: true };
}

// { cloud, id }. main closes the favorite's open tabs once this succeeds.
function remove(store, arg) {
  const b = begin(store, arg, ['cloud', 'id']);
  if (!b.ok) return b;
  write(store, b.cloud, b.current.filter((f) => f.id !== arg.id));
  return { ok: true };
}

// { cloud, order: [id, ...] }: the cloud's whole list in its new order. Every
// one of the cloud's favorites, each once, and nothing else, which is the
// profile menu's rule: an order that leaves one out or names one twice means the
// page is not showing what main holds, and whatever it asked for is a guess.
function order(store, arg) {
  const b = begin(store, arg, ['cloud', 'order']);
  if (!b.ok) return b;
  if (!Array.isArray(arg.order)) return refuse(REFUSED.order);
  const byId = new Map(b.current.map((f) => [f.id, f]));
  const next = [];
  const seen = new Set();
  // An index loop, not for...of, so a hole in a sparse array is read as the
  // undefined it is and refused, rather than skipped.
  for (let i = 0; i < arg.order.length; i++) {
    const id = arg.order[i];
    if (typeof id !== 'string' || !byId.has(id) || seen.has(id)) return refuse(REFUSED.order);
    seen.add(id);
    next.push(byId.get(id));
  }
  if (next.length !== b.current.length) return refuse(REFUSED.order);
  write(store, b.cloud, next);
  return { ok: true };
}

module.exports = {
  KEY, GROUP, MAX, NAME_MAX, URL_MAX, ID_RE, REFUSED,
  isFavId, normalizeUrl, checkUrl, opensSignedIn, cleanName, menuLabel, cloudLabel,
  pinnable, linkTenant, otherTenant,
  view, asPortal, add, update, remove, order,
};
