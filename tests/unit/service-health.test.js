// Service health for the GCC High home screen (src/service-health.js): the
// grouping of Microsoft's serviceHealthStatus values, the silent Graph read
// with its cache and failure reasons, and the IPC channel's limits.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { groupOf, labelOf, summarize, createServiceHealth, wireServiceHealthIpc, CACHE_MS } = require('../../src/service-health');

test('statuses group by what they mean for users; anything unfamiliar is an issue', () => {
  assert.equal(groupOf('serviceInterruption'), 'down');
  for (const s of ['serviceOperational', 'serviceRestored', 'verifyingService', 'postIncidentReviewPublished', 'falsePositive']) assert.equal(groupOf(s), 'ok', s);
  for (const s of ['serviceDegradation', 'investigating', 'restoringService', 'extendedRecovery', 'investigationSuspended']) assert.equal(groupOf(s), 'issue', s);
  for (const s of ['resolved', 'mitigated', 'confirmed', 'reported', 'unknownFutureValue', 'somethingNew', '', undefined]) assert.equal(groupOf(s), 'issue', String(s));
});

test('labels read as words, including values not seen before', () => {
  assert.equal(labelOf('serviceDegradation'), 'Service degradation');
  assert.equal(labelOf('extendedRecovery'), 'Extended recovery');
  assert.equal(labelOf('someNewValue'), 'Some new value');
  assert.equal(labelOf(''), 'Unknown');
});

test('summarize sorts each group by name and drops rows with no service', () => {
  const g = summarize([
    { service: 'Microsoft Teams', status: 'serviceDegradation' },
    { service: 'Exchange Online', status: 'serviceInterruption' },
    { service: 'SharePoint Online', status: 'serviceOperational' },
    { service: 'Microsoft Intune', status: 'serviceOperational' },
    { service: '', status: 'serviceInterruption' },
    null,
  ]);
  assert.deepEqual(g.down.map((x) => x.service), ['Exchange Online']);
  assert.deepEqual(g.issue.map((x) => [x.service, x.label]), [['Microsoft Teams', 'Service degradation']]);
  assert.deepEqual(g.ok.map((x) => x.service), ['Microsoft Intune', 'SharePoint Online']);
  assert.deepEqual(summarize(undefined), { down: [], issue: [], ok: [] });
});

function fakeGraph(pages) {
  const calls = [];
  return {
    calls,
    request: async (profile, method, url, opts) => {
      calls.push({ profile: profile.id, method, url, opts });
      const next = typeof pages === 'function' ? pages(url, calls.length) : pages.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  };
}
const P = { id: 'p1', name: 'Contoso GCCH', cloud: 'gcchigh' };

test('a read is silent, follows paging, and is cached per profile', async () => {
  let t = 1000;
  const graph = fakeGraph([
    { ok: true, status: 200, json: { value: [{ service: 'Exchange Online', status: 'serviceOperational' }], '@odata.nextLink': 'https://graph.microsoft.us/v1.0/next' } },
    { ok: true, status: 200, json: { value: [{ service: 'Microsoft Teams', status: 'serviceDegradation' }] } },
    { ok: true, status: 200, json: { value: [] } },
  ]);
  const h = createServiceHealth({ graph, windowDeclined: () => false, now: () => t });
  const r = await h.read(P);
  assert.equal(r.ok, true);
  assert.equal(r.total, 2);
  assert.equal(r.groups.issue[0].service, 'Microsoft Teams');
  assert.equal(graph.calls[0].url, '/admin/serviceAnnouncement/healthOverviews');
  assert.equal(graph.calls[0].method, 'GET');
  assert.ok(graph.calls.every((c) => c.opts.allowInteractive === false), 'never opens a sign-in window');
  assert.equal(graph.calls[1].url, 'https://graph.microsoft.us/v1.0/next');
  await h.read(P);
  assert.equal(graph.calls.length, 2, 'served from the cache');
  t += CACHE_MS + 1;
  await h.read(P);
  assert.equal(graph.calls.length, 3, 'read again once stale');
  await h.read(P, { refresh: true });
  assert.equal(graph.calls.length, 3 + 1, 'refresh skips the cache');
});

test('failures say why: no permission, signed out, or another error', async () => {
  const forbidden = createServiceHealth({ graph: fakeGraph([{ ok: false, status: 403, json: { error: { code: 'Forbidden' } } }]), windowDeclined: () => false });
  const f = await forbidden.read(P);
  assert.equal(f.reason, 'permission');
  assert.equal(f.permission, 'ServiceHealth.Read.All');

  const signedOut = new Error('interaction required');
  const declined = createServiceHealth({ graph: fakeGraph([signedOut]), windowDeclined: (e) => e === signedOut });
  assert.equal((await declined.read(P)).reason, 'signin');

  const never = Object.assign(new Error('AADSTS50058: A silent sign-in request was sent but no user is signed in.'), { code: 'unknown' });
  assert.equal((await createServiceHealth({ graph: fakeGraph([never]), windowDeclined: () => false }).read(P)).reason, 'signin', 'a profile never signed in');
  const coded = Object.assign(new Error('needs a sign-in'), { code: 'login_required' });
  assert.equal((await createServiceHealth({ graph: fakeGraph([coded]), windowDeclined: () => false }).read(P)).reason, 'signin');

  const other = createServiceHealth({ graph: fakeGraph([{ ok: false, status: 503, json: { error: { message: 'Service unavailable' } } }]), windowDeclined: () => false });
  const o = await other.read(P);
  assert.equal(o.reason, 'error');
  assert.match(o.message, /Service unavailable/);

  const thrown = createServiceHealth({ graph: fakeGraph([new Error('ETIMEDOUT')]), windowDeclined: () => false });
  assert.deepEqual([(await thrown.read(P)).reason, (await thrown.read(P)).message], ['error', 'ETIMEDOUT']);
});

test('the channel answers the main window, for a GCC High tenant profile only', async () => {
  const handlers = {};
  const ipcMain = { handle: (ch, fn) => { handlers[ch] = fn; } };
  let profile = P;
  const reads = [];
  wireServiceHealthIpc({
    ipcMain,
    fromMainWindow: (e) => !!(e && e.main),
    activeProfile: () => profile,
    health: { read: async (p, opts) => { reads.push([p.id, opts.refresh]); return { ok: true, groups: { down: [], issue: [], ok: [] }, total: 0 }; } },
  });
  const ask = (e, opts) => handlers['service-health'](e, opts);
  assert.match((await ask({ main: false })).error, /main Microsoft Dev Console window/);
  assert.equal(reads.length, 0);
  const r = await ask({ main: true }, { refresh: true });
  assert.equal(r.ok, true);
  assert.equal(r.profileId, 'p1');
  assert.deepEqual(reads, [['p1', true]]);
  for (const p of [{ id: 'c', cloud: 'commercial' }, { id: 'm', cloud: 'gcchigh', kind: 'email' }, null]) {
    profile = p;
    assert.equal((await ask({ main: true })).reason, 'unavailable', JSON.stringify(p));
  }
  assert.equal(reads.length, 1);
});
