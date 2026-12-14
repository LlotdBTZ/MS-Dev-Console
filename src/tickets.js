// Ticket repo: a user-visible hub-and-spoke work tracker on disk.
// One markdown file per ticket so an agent updating one and the hub minting
// another never contend, matching the Playbooks repo pattern.
'use strict';
const fs = require('fs');
const path = require('path');
const playbooks = require('./playbooks');
const { slug } = require('./workspace');
const { writeFileAtomicSync } = require('./atomic-write');
const { diag } = require('./diag-log');
const { localDate } = require('./local-date');

// Every value in a ticket or project file is read as the string on disk. The
// shared parser turns an all-digit value into a number, and ids here are
// compared by identity: a profile named by client number got project "1042",
// its tickets read back with the number 1042, and nothing matched it, so the
// tickets vanished from every list, the scheduler never picked them, and every
// change on that profile was refused as bound to another. bgAttempts is the
// one count, and every reader already wraps it in Number(). Wrapped here, so
// every read in this file, and any added later, gets the same answer.
function parseFrontmatter(text) {
  return playbooks.parseFrontmatter(text, { numbers: false });
}

const STATUSES = ['pending', 'working', 'ready', 'blocked', 'closed'];
// Changes sits after Proposal and before the after-action report, because that
// is the order the work happens in: what was asked, what was found, what was
// proposed, what was actually DONE to the tenant, then the write-up. It is a
// running record like Findings and Log - see update().
const SECTION_NAMES = ['Ask', 'Findings', 'Proposal', 'Changes', 'After action', 'Log'];
// Every ticket id this repo mints has this shape. read() and _write() build a
// path by joining the id, so anything else must never get that far.
const ID_RE = /^FD-\d+$/;
// How long a ticket or project file must have been untouched before list()
// trusts its stat instead of reading it. Windows reports the same mtimeMs for
// back-to-back writes, so a stat taken right after a write cannot be trusted
// to change on the next one; the same rule as SETTLE_MS in src/playbooks.js.
const SETTLE_MS = 2000;

// A project id is a filename too, and unlike a ticket id the caller chooses it:
// an agent names it in ticket_project_create. Every tenant workspace sits
// beside the ticket repo, so "../../<workspace>/tenant-state" wrote a project
// stub over another tenant's ledger, which has no frontmatter id to protect
// it. One segment, starting with a letter or digit, the shape evidence.js
// allows for the same reason. Every id this app mints fits it: slug() output,
// "p" plus base36 profile ids, and the fallbacks ensureProjectForProfile joins
// from those.
const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function validProjectId(id) {
  return typeof id === 'string' && PROJECT_ID_RE.test(id) && !id.includes('..');
}

// A section boundary is a level-2 heading naming one of SECTION_NAMES, and
// nothing else is. Section text is free text: agents write markdown with
// headings of their own, and ask text arrives from email bodies. Every "## "
// line used to open a section, but only SECTION_NAMES are ever written back,
// so the next write to the ticket silently dropped whatever sat under a
// heading the store did not write, a whole After action report included.
// The operator's support portal numbers its tickets (#20), and a Flightdeck
// ticket made for one carries that number in portalTicketRef. People and agents
// write the number every way there is - "20", "#20", "portal #20", "support
// ticket 20" - so every door normalizes it the same way here, and "support
// ticket 20" always finds the same ticket. Returns the bare reference, '' for
// none, or null for something that is not one.
function portalRef(value) {
  let ref = String(value == null ? '' : value).trim();
  ref = ref.replace(/^(?:(?:the\s+)?support\s+portal|support|portal)\s*/i, '');
  ref = ref.replace(/^(?:ticket|tkt)\s*/i, '').replace(/^(?:no\.?|number)\s*/i, '').replace(/^#\s*/, '').trim();
  if (!ref) return '';
  return /^[A-Za-z0-9_-]{1,64}$/.test(ref) ? ref : null;
}

function sectionHeading(line) {
  const m = /^##\s+(.+?)\s*$/.exec(line);
  return m && SECTION_NAMES.includes(m[1]) ? m[1] : null;
}

function splitSections(body) {
  const out = {};
  let current = null;
  for (const line of String(body || '').split(/\r?\n/)) {
    const name = sectionHeading(line);
    if (name) { current = name; out[current] = ''; continue; }
    if (current) out[current] += (out[current] ? '\n' : '') + line;
  }
  for (const k of Object.keys(out)) out[k] = out[k].trim();
  return out;
}

// The other half of the same rule. A line inside section text that reads as
// one of the store's own headings would, on the next read, end the section it
// belongs to and open that one: text could replace the Ask, or plant lines in
// Changes, which only recordChange may write and whose count the approval card
// shows. So such a line is demoted one level on its way to disk. It still
// renders as a heading and stays in the section that owns it, and a three-hash
// line never matches, so text already demoted is left alone by every later
// write.
function escapeHeadings(text) {
  return String(text).split('\n').map((line) => (sectionHeading(line) ? '#' + line : line)).join('\n');
}

function joinSections(sections) {
  return SECTION_NAMES
    .filter((n) => (sections[n] || '').trim())
    .map((n) => `## ${n}\n\n${escapeHeadings(sections[n].trim())}\n`)
    .join('\n');
}

const TICKET_KEYS = ['id', 'project', 'title', 'status', 'priority', 'billingClass', 'portalTicketRef', 'billingAuthority', 'created', 'updated', 'source', 'claimedBy', 'claimedAt', 'blockedReason', 'emailMessageId', 'serviceMessageId', 'driftKey', 'bgAttempts', 'bgLastAttempt'];
const PROJECT_KEYS = ['id', 'title', 'profile', 'status', 'opened'];

// A frontmatter value is caller text, and a line break in one would end its
// line early and let the rest write keys of its own: a project title of
// "x", newline, "profile: victim", newline, "---" rebound the project to
// another profile. Ticket and project files both go through here, so a field
// added to either later cannot skip the collapse.
function oneLine(v) {
  return String(v).replace(/[\r\n]+/g, ' ');
}

function fm(meta, order = TICKET_KEYS) {
  const lines = order
    .filter((k) => meta[k] !== undefined && meta[k] !== null && meta[k] !== '')
    .map((k) => `${k}: ${oneLine(meta[k])}`);
  return `---\n${lines.join('\n')}\n---\n\n`;
}

class Tickets {
  // `onWrite` fires after any change that reached disk. The board is derived
  // state - the renderer draws whatever the last state push carried - and the
  // scheduler was the only writer that announced itself. So a ticket an agent
  // minted mid-conversation did not reach the board until some unrelated event
  // happened to push: the operator asked for three tickets, the agent answered
  // "Created FD-9, FD-10, FD-11", and the board did not move. From that seat a
  // board that never reacts is indistinguishable from a dead one.
  //
  // It lives here rather than on each of the nine ticket tools for the reason
  // _matchBySourceId is shared: a tenth writer must not be able to reintroduce
  // this by copying the pattern slightly wrong. Every write goes through
  // _write() or createProject(), so both announce and nothing else has to.
  constructor({ repoDir, counterPath, onWrite = () => {} }) {
    this.repoDir = repoDir;
    this.counterPath = counterPath;
    this.onWrite = onWrite;
    // Parsed frontmatter of each ticket and project file, keyed by filename,
    // with the size and mtime it was read at. list() and listProjects() run on
    // state pushes, which the portal views fire several times a second while a
    // page loads, and reading every file each time grew with every ticket ever
    // filed. See _scanMeta.
    this._ticketMeta = new Map();
    this._projectMeta = new Map();
  }

  // The hook reaches into the renderer, which can be gone, mid-quit, or
  // throwing. A ticket is already on disk by the time this runs, so a failure
  // to announce it must never be allowed to look like a failure to write it.
  _announce() {
    try { this.onWrite(); } catch {}
  }

  repoPath() { return this.repoDir; }
  _ticketsDir() { return path.join(this.repoDir, 'tickets'); }
  _projectsDir() { return path.join(this.repoDir, 'projects'); }

  ensureRepo() {
    fs.mkdirSync(this._ticketsDir(), { recursive: true });
    fs.mkdirSync(this._projectsDir(), { recursive: true });
  }

  // Startup's use of the repo, which must never throw. The repo lives under
  // Documents, where Controlled Folder Access, an offline redirected folder or
  // a file sitting where the folder belongs make mkdir fail. Thrown out of
  // app.whenReady, that stopped the window from ever being created, and the
  // windowless process kept the single-instance lock, so relaunching did
  // nothing. The failure is returned instead, for main to log and to show on
  // the board. Given maxAgeMs, it also frees tickets a crashed run left checked
  // out, which writes and so can fail the same way.
  prepare(maxAgeMs) {
    try {
      this.ensureRepo();
      const released = maxAgeMs ? this.releaseStale(maxAgeMs) : 0;
      return { ok: true, released };
    } catch (err) {
      return { ok: false, error: String(err.code || err.message || err) };
    }
  }

  // The frontmatter of every file in `names` under `dir`, reading only files
  // whose size or mtime moved since they were last read. A file written within
  // SETTLE_MS is read every time and not cached, so a quick rewrite that keeps
  // its size and mtime is still seen; entries for files that are gone are
  // dropped. The repo is a plain folder the operator can edit or sync, so an
  // edit made outside Flightdeck shows on the next list like any other.
  _scanMeta(dir, names, cache, parse) {
    const now = Date.now();
    const seen = new Set(names);
    for (const name of cache.keys()) if (!seen.has(name)) cache.delete(name);
    const out = [];
    for (const name of names) {
      const file = path.join(dir, name);
      let st;
      try { st = fs.statSync(file); } catch { cache.delete(name); continue; }
      const hit = cache.get(name);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
        if (hit.meta) out.push(hit.meta);
        continue;
      }
      let meta = null;
      // A ticket is the record of a change to a tenant, so one that drops off
      // the board is logged by name. The cache below remembers the miss
      // against the file's mtime, so this is once per change to the file, not
      // once per listing.
      try { meta = parse(fs.readFileSync(file, 'utf8'), file); } catch (err) {
        diag('ticket skipped, could not be read: ' + name + ' (' + ((err && (err.code || err.message)) || err) + ')');
      }
      if (meta) Object.freeze(meta);
      if (now - st.mtimeMs > SETTLE_MS) cache.set(name, { mtimeMs: st.mtimeMs, size: st.size, meta });
      else cache.delete(name);
      if (meta) out.push(meta);
    }
    return out;
  }

  // Floored at the highest id on disk, so a deleted or corrupt counter can
  // never hand out an id that already exists.
  nextId() {
    let counter = 0;
    try { counter = JSON.parse(fs.readFileSync(this.counterPath, 'utf8')).n || 0; } catch {}
    let maxSeen = 0;
    for (const f of this._ticketFiles()) {
      const m = /^FD-(\d+)\.md$/.exec(f);
      if (m) maxSeen = Math.max(maxSeen, Number(m[1]));
    }
    const n = Math.max(counter, maxSeen) + 1;
    try {
      fs.mkdirSync(path.dirname(this.counterPath), { recursive: true });
      writeFileAtomicSync(this.counterPath, JSON.stringify({ n }));
    } catch {}
    return 'FD-' + n;
  }

  _ticketFiles() {
    try { return fs.readdirSync(this._ticketsDir()).filter((f) => /^FD-\d+\.md$/.test(f)); } catch (err) {
      if (!err || err.code !== 'ENOENT') diag('ticket folder unreadable:', (err && (err.code || err.message)) || err);
      return [];
    }
  }

  createProject({ id, title, profile, status = 'active' }) {
    // Refused before anything touches the disk, including ensureRepo. The
    // dirname check is the same rule said a second way, so a later change to
    // the pattern cannot quietly let a separator through.
    const file = validProjectId(id) ? path.join(this._projectsDir(), id + '.md') : null;
    if (!file || path.dirname(file) !== this._projectsDir()) {
      return { error: `Invalid project id ${JSON.stringify(oneLine(id === undefined ? '' : id))}. Use one short name of letters, digits, dot, dash or underscore that starts with a letter or digit, for example ccm-migration.` };
    }
    this.ensureRepo();
    // If the project file exists, return its meta unchanged. A project's Scope
    // is hand-edited by the operator and must survive repeated createProject calls.
    // This makes the method idempotent and safe to call on every startup.
    if (fs.existsSync(file)) {
      try {
        const { meta } = parseFrontmatter(fs.readFileSync(file, 'utf8'));
        if (meta.id) return { id: String(meta.id), title: String(meta.title || meta.id), profile: String(meta.profile || ''), status: String(meta.status || 'active'), opened: String(meta.opened || '') };
      } catch {}
    }
    // What is returned is what is on disk, so a caller checking the binding in
    // memory sees the same profile listProjects() will read back.
    const meta = {
      id,
      title: oneLine(title || id),
      profile: profile === undefined || profile === null ? profile : oneLine(profile),
      status: oneLine(status),
      opened: localDate(),
    };
    writeFileAtomicSync(file, fm(meta, PROJECT_KEYS) + '## Scope\n\n(not yet described)\n');
    this._projectMeta.delete(id + '.md');
    // Only on the branch that actually wrote. The early return above is the
    // idempotent path, taken for every profile on every startup, and announcing
    // there would be a push storm rather than a refresh.
    this._announce();
    return meta;
  }

  // Every profile whose agent can file a ticket needs a project bound to it, or
  // that agent has nowhere to file and the operator meets a dead end on a fresh
  // install. Called when a profile is created and again on startup, so it must
  // be idempotent.
  //
  // Keyed on the profile ID, never the name: a project id is derived from the
  // name, so matching on the name would mint a SECOND project every time the
  // operator renamed a profile. One project per profile, made once, and the
  // operator is free to rename or add more afterwards.
  //
  // `projects` is the current project list, when the caller already has one.
  // It is updated in place with any project made here, so a caller working
  // through many profiles still sees each id it has just taken.
  ensureProjectForProfile({ id, name, cloudLabel }, projects = this.listProjects()) {
    if (!id) return null;
    const existing = projects.find((p) => p.profile === id);
    if (existing) return existing;
    // Profile names collide (two clouds each get a "Default"), and a project id
    // is the filename, so fall back to the cloud and then to the profile id,
    // which is unique by construction.
    const taken = new Set(projects.map((p) => p.id));
    const base = slug(name) || 'project';
    let pid = base;
    if (taken.has(pid) && cloudLabel) pid = `${base}-${slug(cloudLabel)}`;
    if (taken.has(pid)) pid = `${base}-${id}`;
    const made = this.createProject({
      id: pid,
      title: cloudLabel ? `${name} (${cloudLabel})` : String(name || pid),
      profile: id,
    });
    projects.push({ ...made });
    return made;
  }

  // The startup backfill: every profile's project, with ONE project listing
  // for the whole set. One ensureProjectForProfile per profile listed every
  // project file each time, so startup did profiles x profiles file reads
  // before the window could open. Each profile is still tried on its own, so
  // one failure does not stop the rest.
  ensureProjectsForProfiles(owners) {
    const projects = this.listProjects();
    const out = { projects: [], failed: [] };
    for (const owner of owners || []) {
      try {
        out.projects.push(this.ensureProjectForProfile(owner, projects));
      } catch (err) {
        out.failed.push({ id: owner && owner.id, error: err.message || String(err) });
      }
    }
    return out;
  }

  listProjects() {
    let files = [];
    try { files = fs.readdirSync(this._projectsDir()).filter((f) => f.endsWith('.md')); } catch { return []; }
    const metas = this._scanMeta(this._projectsDir(), files, this._projectMeta, (text) => {
      const { meta } = parseFrontmatter(text);
      return meta.id ? { id: String(meta.id), title: String(meta.title || meta.id), profile: String(meta.profile || ''), status: String(meta.status || 'active'), opened: String(meta.opened || '') } : null;
    });
    return metas.map((m) => ({ ...m })).sort((a, b) => a.title.localeCompare(b.title));
  }

  readProject(id) {
    if (!validProjectId(id)) return null;
    try {
      const { meta, body } = parseFrontmatter(fs.readFileSync(path.join(this._projectsDir(), id + '.md'), 'utf8'));
      return { meta, body };
    } catch { return null; }
  }

  // Intake sources keep their own id field. They are deliberately NOT one
  // shared column: an Outlook message id and a Message Center post id are
  // different namespaces, and collapsing them would let a value from one
  // source dedupe against a ticket minted from the other.
  create({ project, title, ask = '', priority = 'normal', source = 'human', emailMessageId = '', serviceMessageId = '', driftKey = '', portalTicketRef = '' }) {
    this.ensureRepo();
    const now = new Date().toISOString();
    const meta = {
      id: this.nextId(), project, title, status: 'pending', priority,
      created: now, updated: now, source, emailMessageId, serviceMessageId, driftKey,
    };
    const ref = portalRef(portalTicketRef);
    if (ref) meta.portalTicketRef = ref;
    const sections = { Ask: ask, Log: `- ${now.slice(0, 10)} created (${source})` };
    this._write(meta.id, meta, sections);
    return meta;
  }

  // Require a real value on both sides: two tickets with no id for this source
  // both have '' (and undefined === undefined), so a naive equality check would
  // match one of those on an empty/missing lookup. The guard on the argument
  // already stops that in practice, but the comparison itself should not
  // depend on it. Shared by every intake finder so a new source cannot
  // reintroduce that bug by copying the pattern slightly wrong.
  _matchBySourceId(field, value) {
    if (!value) return [];
    return this.list({}).filter((m) => m[field] && m[field] === value);
  }

  _findBySourceId(field, value) {
    return this._matchBySourceId(field, value)[0] || null;
  }

  findByEmailId(messageId) {
    return this._findBySourceId('emailMessageId', messageId);
  }

  // Every ticket minted from one message, oldest id first, for the same reason
  // findAllByServiceMessageId exists. A mail id collides across tenants far
  // less often than a Message Center id, but it is still reachable here: the
  // connected mailboxes are shared across profiles by design, so two profiles
  // can each file a ticket from the same message. A scoped caller must walk
  // these and take the first it can see, rather than gating only the first
  // match and minting a duplicate when that one belongs to another profile.
  findAllByEmailId(messageId) {
    return this._matchBySourceId('emailMessageId', messageId);
  }

  // Every ticket carrying one support portal number, oldest id first. A portal
  // ticket may be split across several Flightdeck tickets, so this is a list.
  // GLOBAL like the other finders: a scoped caller gates each hit through its
  // own visibility check before saying anything about it.
  findAllByPortalRef(value) {
    const ref = portalRef(value);
    return ref ? this._matchBySourceId('portalTicketRef', ref) : [];
  }

  // Record which support portal ticket this one belongs to, and say so in its
  // log. Only this field and one log line change, which is why a team that may
  // only comment on a ticket may still link it. A ticket already linked to a
  // different number keeps it unless `replace` is set: only the owning team
  // may move a ticket from one portal ticket to another.
  linkPortal(id, value, { replace = false } = {}) {
    const ref = portalRef(value);
    if (!ref) return { error: 'A support portal ticket number is 1 to 64 letters, numbers, _ or -, such as 20.' };
    const t = this.read(id);
    if (!t) return { error: 'No such ticket.' };
    if (t.meta.portalTicketRef === ref) return { meta: t.meta, unchanged: true };
    if (t.meta.portalTicketRef && !replace) {
      return { error: `${id} is already linked to support portal ticket #${t.meta.portalTicketRef}. Only the team that owns ${id} can change that.` };
    }
    const was = t.meta.portalTicketRef;
    const r = this.update(id, { portalTicketRef: ref });
    if (r.error) return r;
    this.comment(id, was ? `re-linked from support portal ticket #${was} to #${ref}` : `linked to support portal ticket #${ref}`);
    return { meta: this.read(id).meta };
  }

  // The Message Center equivalent. Note this is a GLOBAL lookup over every
  // ticket in the shared repo, exactly like findByEmailId, so a caller that is
  // scoped to one profile MUST gate the hit through its own visibility check
  // before disclosing anything about it. That matters more here than for mail:
  // a Message Center post carries the SAME id in every tenant that received it,
  // so a cross-tenant collision is the normal case rather than a rare one.
  findByServiceMessageId(messageId) {
    return this._findBySourceId('serviceMessageId', messageId);
  }

  // EVERY ticket minted from a post, oldest id first. A scoped caller needs
  // this rather than findByServiceMessageId: because the id is identical in
  // every tenant that received the post, the single-result finder routinely
  // returns some OTHER client's ticket, which the caller cannot see. Checking
  // visibility on only that one answers "no existing ticket" and mints a fresh
  // duplicate on every sweep. Walk the matches and take the first one the
  // caller can actually see instead.
  findAllByServiceMessageId(messageId) {
    return this._matchBySourceId('serviceMessageId', messageId);
  }

  // Baseline drift. The key is "<profileId>:<checkId>", so unlike a Message
  // Center id it is already tenant-scoped and cannot collide across clients.
  //
  // OPEN tickets only, and that is the whole point of it existing. Drift is
  // ticketed on transitions, which mostly dedupe themselves: a check cannot
  // regress twice without being fixed in between. Mostly is not always. A check
  // that flaps ok -> drift -> unknown -> drift, or a tenant that goes dark and
  // comes back still broken, reaches the filing path more than once for what is
  // one unresolved problem. Matching open tickets collapses those onto the
  // ticket already sitting on the board, while a regression that recurs months
  // after being genuinely closed still mints a fresh one, because that is a new
  // event and the closed ticket is the record of the old one.
  findOpenByDriftKey(key) {
    return this._matchBySourceId('driftKey', key).filter((m) => m.status !== 'closed');
  }

  _write(id, meta, sections) {
    // The id becomes a filename, so refuse anything that is not one this repo
    // mints. Hardening: nothing reaches here with a caller-supplied id today.
    if (!ID_RE.test(String(id))) throw new Error(`Refusing to write ticket with invalid id "${id}".`);
    const file = path.join(this._ticketsDir(), id + '.md');
    // Replaced whole through a temp file. A ticket is the record of what was
    // done to a tenant, and an in-place write killed part way through left it
    // without its frontmatter, so read() and list() lost it altogether.
    writeFileAtomicSync(file, fm(meta) + joinSections(sections));
    this._ticketMeta.delete(id + '.md');
    this._announce();
    return file;
  }

  read(id) {
    if (!ID_RE.test(String(id))) return null;
    const file = path.join(this._ticketsDir(), id + '.md');
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
    const { meta, body } = parseFrontmatter(text);
    return { meta: { ...meta, id: String(meta.id), file }, sections: splitSections(body), body };
  }

  // Frontmatter only, from the stat-checked cache: the sections read() splits
  // out were thrown away here anyway. Each result is a copy, so a caller that
  // changes one cannot change what the next caller is handed.
  list({ project, profile, status } = {}) {
    const byProfile = profile ? new Set(this.listProjects().filter((p) => p.profile === profile).map((p) => p.id)) : null;
    const metas = this._scanMeta(this._ticketsDir(), this._ticketFiles(), this._ticketMeta, (text, file) => {
      const { meta } = parseFrontmatter(text);
      return { ...meta, id: String(meta.id), file };
    });
    const out = [];
    for (const meta of metas) {
      if (project && meta.project !== project) continue;
      if (byProfile && !byProfile.has(meta.project)) continue;
      if (status && meta.status !== status) continue;
      out.push({ ...meta });
    }
    return out.sort((a, b) => Number(String(a.id).slice(3)) - Number(String(b.id).slice(3)));
  }

  // `opts.resetAttempts` clears the background attempt counter unconditionally.
  // `opts.resetAttemptsOnStatusChange` clears it only when the status moves, and
  // is what the operator's UI edits pass: a status change is a human deciding the
  // ticket's fate, where a priority or title edit is not. An agent's ticket_update
  // passes neither, or a background run could zero its own retry cap and loop
  // forever.
  update(id, patch = {}, opts = {}) {
    const cur = this.read(id);
    if (!cur) return { error: 'No ticket ' + id };
    const meta = { ...cur.meta };
    const sections = { ...cur.sections };

    if (patch.status !== undefined) {
      if (!STATUSES.includes(patch.status)) {
        return { error: `Unknown status "${patch.status}". Use one of: ${STATUSES.join(', ')}.` };
      }
      // Guard must validate what will actually be persisted, not what fallback logic might suggest.
      // Distinguish "key absent from patch" from "key present but empty".
      let after;
      if (patch.sections && Object.prototype.hasOwnProperty.call(patch.sections, 'After action')) {
        after = patch.sections['After action'];
      } else {
        after = sections['After action'];
      }
      if (patch.status === 'closed' && !String(after || '').trim()) {
        return { error: 'Cannot close without an After action report. Write what was done, what changed, and how it was verified.' };
      }
      // Similar guard for blockedReason: check presence, not truthiness.
      let reason;
      if (patch.blockedReason !== undefined) {
        reason = patch.blockedReason;
      } else {
        reason = meta.blockedReason;
      }
      if (patch.status === 'blocked' && !String(reason || '').trim()) {
        return { error: 'Cannot set blocked without blockedReason: name what it is waiting on.' };
      }
      meta.status = patch.status;
      if (patch.status !== 'working') { delete meta.claimedBy; delete meta.claimedAt; }
      if (patch.status !== 'blocked') delete meta.blockedReason;
    }
    // Reassigning a ticket to another project is how the hub routes work
    // between spokes. Validate the target exists first, so a typo cannot
    // orphan a ticket into a project with no owner.
    if (patch.project !== undefined) {
      const proj = this.listProjects().find((p) => p.id === patch.project);
      if (!proj) return { error: `No project "${patch.project}". Check the id, or create the project first.` };
      meta.project = patch.project;
    }
    for (const k of ['priority', 'title', 'blockedReason']) {
      if (patch[k] !== undefined) meta[k] = patch[k];
    }
    if (patch.billingClass !== undefined) {
      if (!['retainer', 'project', 'out_of_scope', 'non_billable'].includes(patch.billingClass)) {
        return { error: 'Unknown billing class.' };
      }
      meta.billingClass = patch.billingClass;
    }
    if (patch.portalTicketRef !== undefined) {
      const ref = portalRef(patch.portalTicketRef);
      if (ref === null) return { error: 'A support portal ticket number is 1 to 64 letters, numbers, _ or -, such as 20.' };
      if (ref) meta.portalTicketRef = ref;
      else delete meta.portalTicketRef;
    }
    if (patch.billingAuthority !== undefined) {
      const authority = String(patch.billingAuthority || '').trim();
      if (authority.length > 500) return { error: 'Billing authority is too long.' };
      if (authority) meta.billingAuthority = authority;
      else delete meta.billingAuthority;
    }
    for (const [name, text] of Object.entries(patch.sections || {})) {
      if (!SECTION_NAMES.includes(name)) continue;
      // Findings and Log are a running record; everything else is authoritative
      // and replaced, so a stale proposal can never linger under a new one.
      if (name === 'Findings' || name === 'Log' || name === 'Changes') {
        sections[name] = [sections[name], String(text).trim()].filter(Boolean).join('\n');
      } else {
        sections[name] = String(text).trim();
      }
    }
    // The background attempt counter is spent effort, not history: once a
    // ticket reaches ready or closed the work is done, and a human editing the
    // ticket has looked at it. Leaving the count at the cap meant a ticket the
    // scheduler had parked as blocked, then unblocked by hand, was re-parked
    // after ONE further background run.
    const movedTo = meta.status !== cur.meta.status ? meta.status : null;
    // resetAttemptsOnStatusChange is what the operator's board and Dashboard
    // edits pass. A STATUS change is a human deciding the ticket's fate -
    // unblocking one the scheduler parked is the case this exists for. A priority
    // or title edit is not, and resetting on those quietly handed the scheduler
    // three fresh attempts at a ticket every time someone re-ranked it.
    const statusChanged = movedTo !== null;
    const reset = opts.resetAttempts === true || (opts.resetAttemptsOnStatusChange === true && statusChanged);
    if (reset || movedTo === 'ready' || movedTo === 'closed') {
      delete meta.bgAttempts;
      delete meta.bgLastAttempt;
    }
    meta.updated = new Date().toISOString();
    this._write(id, meta, sections);
    return { ok: true, meta };
  }

  // `opts.keepAttempts` preserves the background attempt counter. The scheduler
  // claims on the agent's behalf before every unattended run and passes it, as
  // does a claim made from inside a background run: without that the counter is
  // zeroed on each wakeup and the retry cap never fires. An attended claim is a
  // human picking the ticket up, so it clears the count.
  claim(id, agent, opts = {}) {
    const cur = this.read(id);
    if (!cur) return { error: 'No ticket ' + id };
    if (cur.meta.status === 'closed') {
      return { error: 'Cannot claim a closed ticket. It must be reopened explicitly first.' };
    }
    if (cur.meta.claimedBy && cur.meta.claimedBy !== agent) {
      return { error: `Already checked out by ${cur.meta.claimedBy} since ${cur.meta.claimedAt}.` };
    }
    const meta = { ...cur.meta, status: 'working', claimedBy: agent, claimedAt: new Date().toISOString(), updated: new Date().toISOString() };
    // Clear blockedReason when moving from blocked to working.
    if (meta.blockedReason) delete meta.blockedReason;
    if (!opts.keepAttempts) { delete meta.bgAttempts; delete meta.bgLastAttempt; }
    this._write(id, meta, cur.sections);
    return { ok: true, meta };
  }

  release(id) {
    const cur = this.read(id);
    if (!cur) return { error: 'No ticket ' + id };
    const meta = { ...cur.meta, updated: new Date().toISOString() };
    delete meta.claimedBy;
    delete meta.claimedAt;
    if (meta.status === 'working') meta.status = 'pending';
    this._write(id, meta, cur.sections);
    return { ok: true, meta };
  }

  // Count what the background scheduler has spent on this ticket. A ticket the
  // agent never moves to ready or blocked returns to pending after the stale
  // window and is picked again immediately, forever, appending to Findings each
  // cycle. The count lives in frontmatter so it survives a restart, and the
  // scheduler uses it to stop trying.
  noteAttempt(id) {
    const cur = this.read(id);
    if (!cur) return { error: 'No ticket ' + id };
    const attempts = Number(cur.meta.bgAttempts || 0) + 1;
    const meta = { ...cur.meta, bgAttempts: attempts, bgLastAttempt: new Date().toISOString() };
    this._write(id, meta, cur.sections);
    return { ok: true, attempts };
  }

  // Give an attempt back. The counter is incremented BEFORE the run, because
  // that is the only moment at which a crash is still counted; so a wakeup that
  // turned out not to be an attempt at all - the engine's allowance was spent
  // and the work was never tried - has to hand its count back afterwards.
  // Without this, three usage limits park a ticket nobody has looked at, with a
  // reason that blames the work.
  //
  // Never below zero, and the last-attempt stamp is left alone: it is a record
  // of when the scheduler last woke on this ticket, which is still true.
  undoAttempt(id) {
    const cur = this.read(id);
    if (!cur) return { error: 'No ticket ' + id };
    const attempts = Math.max(0, Number(cur.meta.bgAttempts || 0) - 1);
    const meta = { ...cur.meta, bgAttempts: attempts };
    this._write(id, meta, cur.sections);
    return { ok: true, attempts };
  }

  // A crash mid-run must not strand a ticket as permanently checked out.
  releaseStale(maxAgeMs) {
    let n = 0;
    for (const meta of this.list({ status: 'working' })) {
      const at = Date.parse(meta.claimedAt || '');
      if (!at || Date.now() - at > maxAgeMs) { this.release(meta.id); n++; }
    }
    return n;
  }

  comment(id, text) {
    return this.update(id, { sections: { Log: `- ${localDate()} ${String(text).replace(/\s+/g, ' ').trim()}` } });
  }

  // One line per change made to the tenant under this ticket.
  //
  // Every tenant change is required to name a ticket, so this is the record the
  // operator actually reads afterwards: flightdeck-audit.log is a file in one
  // profile's workspace, which nobody opens and which says nothing about what
  // the change was FOR. Written by the same call that writes that log, so the
  // two can never disagree about what happened.
  //
  // A REJECTED change is recorded too. What the agent proposed and the operator
  // refused is a decision about this work, and losing it means the next agent
  // proposes it again with no idea it was already turned down.
  // WHICH ENGINE MADE IT is part of the line, because a ticket can now be
  // worked by Claude, by Codex and by a Custom API provider in that order - one
  // engine reaching its usage limit is the ordinary reason for the switch. A
  // Changes section that does not say which model made which change cannot
  // answer the first question anyone asks when one of them turns out wrong.
  // Optional, so a caller that has no engine to name simply writes the line it
  // always wrote.
  recordChange(id, { engine = '', tool = '', operation = '', summary = '', outcome = '' } = {}) {
    const one = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const who = one(engine);
    const line = ['-', new Date().toISOString(), who ? '[' + who + ']' : '', one(tool), one(operation), '-', one(summary), '-', one(outcome)]
      .filter(Boolean).join(' ');
    return this.update(id, { sections: { Changes: line } });
  }

  // How many changes have already been made under this ticket, so an approval
  // card can say which one in the sequence the operator is looking at.
  changeCount(id) {
    const t = this.read(id);
    if (!t) return 0;
    return String(t.sections.Changes || '').split('\n').filter((l) => l.trim().startsWith('- ')).length;
  }
}

module.exports = { Tickets, STATUSES, SECTION_NAMES, splitSections, joinSections, portalRef };
