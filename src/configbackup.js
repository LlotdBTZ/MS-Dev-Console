// Point-in-time snapshots of a tenant's configuration, and the diff between two.
//
// Two payoffs, and the second is the one that changes what the product can do.
//
// Rollback. Nothing in this app should write to a client tenant without a way
// back, and "a way back" means knowing exactly what the object looked like
// before. A remediation that cannot answer that is a remediation nobody should
// approve.
//
// Structural drift. The baseline sweep answers "does this check still pass".
// A snapshot diff answers a different and often more useful question: WHAT
// CHANGED. A check flipping tells you something moved; the diff tells you that
// someone added a group to the exclusions of one Conditional Access policy on
// Tuesday. The baseline cannot see that, because the check still passes.
//
// Stored per profile in that profile's own workspace, NOT in the app's
// userData. A snapshot is one tenant's configuration and belongs beside that
// tenant's other artifacts; the fleet drift store is the cross-tenant one and
// is deliberately kept apart.
//
// The diff is pure: snapshots in, delta out, no clock and no filesystem.
'use strict';
const { createTimestampedStore } = require('./timestamped-store');

const DIR = 'config-backup';

// What a snapshot captures. Each entry names the Graph path, the key the
// objects are matched on across snapshots, and whether a failed read is fatal
// to the snapshot as a whole.
//
// All reads. Nothing here changes tenant state, which is why a snapshot is safe
// to take on a schedule and safe to take before any remediation.
//
// Every collection is read to its last page (see capture), and groups and
// applications ask for 999 rows a page, the most Graph allows for both, so a
// large tenant costs a handful of reads rather than one per hundred objects.
//
// directoryRoles reads each role's members separately (members: true) rather
// than through $expand=members. Graph caps an expanded directoryObject
// relationship at 20 items and gives no next link for the rest, so a role with
// 25 holders would be recorded as having 20.
const SECTIONS = [
  { key: 'conditionalAccessPolicies', path: '/identity/conditionalAccess/policies', id: 'id', scope: 'Policy.Read.All' },
  { key: 'namedLocations', path: '/identity/conditionalAccess/namedLocations', id: 'id', scope: 'Policy.Read.All' },
  { key: 'authorizationPolicy', path: '/policies/authorizationPolicy', id: 'id', scope: 'Policy.Read.All' },
  { key: 'authenticationMethodsPolicy', path: '/policies/authenticationMethodsPolicy', id: 'id', scope: 'Policy.Read.AuthenticationMethod' },
  { key: 'adminConsentRequestPolicy', path: '/policies/adminConsentRequestPolicy', id: 'id', scope: 'Policy.Read.All' },
  { key: 'directoryRoles', path: '/directoryRoles', id: 'id', scope: 'RoleManagement.Read.Directory', members: true },
  { key: 'roleEligibility', path: '/roleManagement/directory/roleEligibilityScheduleInstances', id: 'id', scope: 'RoleManagement.Read.Directory' },
  { key: 'groups', path: '/groups', id: 'id', scope: 'Group.Read.All', query: { $select: 'id,displayName,description,securityEnabled,groupTypes,membershipRule,membershipRuleProcessingState,isAssignableToRole,visibility', $top: '999' } },
  { key: 'applications', path: '/applications', id: 'id', scope: 'Application.Read.All', query: { $select: 'id,appId,displayName,signInAudience,requiredResourceAccess,passwordCredentials,keyCredentials', $top: '999' } },
  { key: 'organization', path: '/organization', id: 'id', scope: null },
  { key: 'subscribedSkus', path: '/subscribedSkus', id: 'skuId', scope: null },
];

// Fields that change without anything meaningful changing. Kept in the stored
// snapshot, because it is evidence and evidence should be complete, but ignored
// by the diff. Without this every snapshot differs from the last and the
// feature is noise.
const VOLATILE = new Set([
  '@odata.context', '@odata.etag', '@odata.type', '@odata.count', '@odata.nextLink',
  'modifiedDateTime', 'lastModifiedDateTime', 'renewedDateTime', 'refreshTokensValidFromDateTime',
]);

// How many pages capture will follow in one section before it gives up. At 999
// rows a page that is about fifty thousand groups or applications, far past
// any tenant this app manages, so hitting it means something is wrong rather
// than that the tenant is big.
const MAX_PAGES = 50;

// Snapshots are kept in a timestamped store (src/timestamped-store.js) in the
// profile's workspace, sixty by default.
const snapshots = createTimestampedStore({ dir: DIR, label: 'config backup', keep: 60 });
const backupDir = snapshots.dirOf;
const { save, list, read, latest, prune } = snapshots;

// ---------------------------------------------------------------------------
// capture
// ---------------------------------------------------------------------------

// Read every section of a snapshot through graphClient. Returns the sections
// and the list of the ones that failed; saving, pruning and diffing are the
// caller's.
//
// A section is stored as ok only when ALL of it was read. A later page that
// failed, a walk stopped by the page cap, or a role whose members could not be
// read each mark the whole section failed, with the reason. A partial list
// stored as complete would diff against the next snapshot as though every
// object past the break had been deleted or had just appeared, and the diff
// reports a failed section as unreadable instead of inventing either.
async function capture(graphClient, profile, { allowInteractive = false, maxPages = MAX_PAGES } = {}) {
  const sections = {};
  const failed = [];
  const fail = (def, error) => {
    sections[def.key] = { ok: false, error, scope: def.scope || null };
    failed.push({ key: def.key, error, scope: def.scope || null });
  };
  const why = (r) => (r && r.json && r.json.error && r.json.error.code) || ('HTTP ' + ((r && r.status) || 0));
  const readAll = async (path, query) => {
    const r = await graphClient.requestAll(profile, path, { query: query || undefined, allowInteractive }, { maxPages });
    if (!r || !r.ok) return { error: why(r) };
    if (r.json && r.json.truncated) return { error: 'truncated after ' + (r.pages || maxPages) + ' pages' };
    // Graph returns a collection as {value:[...]} and a singleton as the
    // object itself. Store whichever came back; the diff handles both.
    const body = r.json;
    return { value: body && Array.isArray(body.value) ? body.value : body };
  };
  for (const def of SECTIONS) {
    try {
      const got = await readAll(def.path, def.query);
      if (got.error) { fail(def, got.error); continue; }
      let value = got.value;
      if (def.members && Array.isArray(value)) {
        const roles = [];
        let broken = null;
        for (const role of value) {
          const id = role && role.id != null ? String(role.id) : '';
          if (!id) { roles.push(role); continue; }
          const m = await readAll('/directoryRoles/' + encodeURIComponent(id) + '/members');
          if (m.error || !Array.isArray(m.value)) {
            broken = 'members of ' + ((role && role.displayName) || id) + ': ' + (m.error || 'not a list');
            break;
          }
          roles.push({ ...role, members: m.value });
        }
        if (broken) { fail(def, broken); continue; }
        value = roles;
      }
      sections[def.key] = { ok: true, value };
    } catch (err) {
      fail(def, err.message);
    }
  }
  return { sections, failed };
}

// ---------------------------------------------------------------------------
// diff
// ---------------------------------------------------------------------------

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// Strip the fields that move on their own, recursively, so a diff reports
// intent rather than housekeeping.
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!isObj(value)) return value;
  const out = {};
  for (const k of Object.keys(value).sort()) {
    if (VOLATILE.has(k)) continue;
    out[k] = stable(value[k]);
  }
  return out;
}

const same = (a, b) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));

// Which leaf paths differ between two objects. Reported as dotted paths with
// both values, because "policy X changed" is not actionable and "policy X
// conditions.users.excludeGroups went from [A] to [A,B]" is.
function changedFields(before, after, prefix = '', out = []) {
  const a = stable(before);
  const b = stable(after);
  if (JSON.stringify(a) === JSON.stringify(b)) return out;
  if (!isObj(a) || !isObj(b)) {
    out.push({ field: prefix || '(value)', from: a === undefined ? null : a, to: b === undefined ? null : b });
    return out;
  }
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const p = prefix ? prefix + '.' + k : k;
    const av = a[k];
    const bv = b[k];
    if (JSON.stringify(av) === JSON.stringify(bv)) continue;
    if (isObj(av) && isObj(bv)) changedFields(av, bv, p, out);
    else out.push({ field: p, from: av === undefined ? null : av, to: bv === undefined ? null : bv });
  }
  return out;
}

function indexSection(entries, idKey) {
  const map = new Map();
  const arr = Array.isArray(entries) ? entries : entries === undefined || entries === null ? [] : [entries];
  for (const e of arr) {
    if (!isObj(e)) continue;
    const id = e[idKey] != null ? String(e[idKey]) : null;
    if (id) map.set(id, e);
  }
  return map;
}

// What changed between two snapshots, section by section.
//
// A section that could not be READ in either snapshot is reported as unreadable
// rather than as everything having been deleted. That distinction is the whole
// difference between a useful report and a false alarm the operator learns to
// ignore: a consent that lapsed would otherwise look like someone deleted every
// Conditional Access policy overnight.
function diff(before, after) {
  const sections = [];
  const totals = { added: 0, removed: 0, changed: 0, unreadable: 0 };

  for (const def of SECTIONS) {
    const b = before && before.sections ? before.sections[def.key] : undefined;
    const a = after && after.sections ? after.sections[def.key] : undefined;
    const bMissing = !b || b.ok === false;
    const aMissing = !a || a.ok === false;
    // Missing on BOTH sides is not a finding. Either the section was never
    // captured, or a permission has been absent the whole time and the operator
    // already knows. Reporting it would put a line per unread section into every
    // single diff, which is precisely the noise that makes people stop reading
    // these. A persistent gap belongs in the snapshot's own capture report, not
    // in a report about what changed.
    if (bMissing && aMissing) continue;
    // Missing on exactly one side IS a finding: visibility was gained or lost
    // between the two runs, and that is worth knowing on its own.
    if (bMissing || aMissing) {
      totals.unreadable += 1;
      sections.push({
        key: def.key,
        unreadable: true,
        reason: aMissing
          ? 'not readable in the newer snapshot' + (a && a.error ? ': ' + a.error : '')
          : 'not readable in the older snapshot' + (b && b.error ? ': ' + b.error : ''),
        added: [], removed: [], changed: [],
      });
      continue;
    }
    const bi = indexSection(b.value, def.id);
    const ai = indexSection(a.value, def.id);
    const added = [];
    const removed = [];
    const changed = [];
    for (const [id, obj] of ai) {
      if (!bi.has(id)) { added.push({ id, name: nameOf(obj) }); continue; }
      const prev = bi.get(id);
      if (same(prev, obj)) continue;
      changed.push({ id, name: nameOf(obj), fields: changedFields(prev, obj) });
    }
    for (const [id, obj] of bi) if (!ai.has(id)) removed.push({ id, name: nameOf(obj) });
    added.sort(byName); removed.sort(byName); changed.sort(byName);
    totals.added += added.length;
    totals.removed += removed.length;
    totals.changed += changed.length;
    sections.push({ key: def.key, unreadable: false, added, removed, changed });
  }

  return {
    from: before ? { id: before.id || null, at: before.at || null } : null,
    to: after ? { id: after.id || null, at: after.at || null } : null,
    totals,
    // Sections with nothing in them are dropped from the report but counted in
    // totals, so a quiet diff reads as quiet rather than as a wall of empty
    // headings.
    sections: sections.filter((s) => s.unreadable || s.added.length || s.removed.length || s.changed.length),
  };
}

function nameOf(o) {
  if (!isObj(o)) return '';
  return String(o.displayName || o.name || o.skuPartNumber || o.id || '');
}
const byName = (x, y) => String(x.name).localeCompare(String(y.name)) || String(x.id).localeCompare(String(y.id));

module.exports = { DIR, SECTIONS, VOLATILE, MAX_PAGES, backupDir, save, list, read, latest, prune, capture, diff, stable, changedFields };
