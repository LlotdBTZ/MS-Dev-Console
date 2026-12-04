// The fork's own Documents folder (src/data-root.js): the folder names, and
// the one-time copy from the shared Documents\Flightdeck, run on real temp
// folders. It copies and never moves, brings only this copy's workspaces,
// rewrites their stored paths, survives a copy cut short, and does nothing
// once done.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { dataRootFor, migrateDataRoot } = require('../../src/data-root');

function setup(t) {
  const docs = fs.mkdtempSync(path.join(os.tmpdir(), 'mdc-docs-'));
  t.after(() => fs.rmSync(docs, { recursive: true, force: true }));
  const old = path.join(docs, 'Flightdeck');
  const put = (rel, text) => { const f = path.join(old, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  put('Tickets/tickets/FD-1.md', 'ticket one');
  put('Playbooks/governance/p.md', 'playbook');
  put('gcc-high-contoso-p1/README.md', 'mine');
  put('gcc-high-contoso-p1/notes/n.md', 'notes');
  put('commercial-fabrikam-p9/README.md', 'someone else'); // another copy's profile
  const store = {
    saves: 0,
    data: { profiles: [
      { id: 'p1', workspace: path.join(old, 'gcc-high-contoso-p1') },
      { id: 'tk', kind: 'ticket', workspace: path.join(old, 'Tickets') },
      { id: 'p2', workspace: path.join(docs, 'Elsewhere', 'custom') }, // not under the old folder
      { id: 'p3' }, // no workspace yet
    ] },
    save() { this.saves++; },
  };
  return { docs, old, store, root: dataRootFor(docs) };
}

test('the installed and dev copies get their own folders beside upstream', () => {
  assert.equal(path.basename(dataRootFor('D')), 'Microsoft Dev Console');
  assert.equal(path.basename(dataRootFor('D', { dev: true })), 'Microsoft Dev Console (Dev)');
});

test('copies this copy\'s data over, leaves the old folder whole, and repoints the workspaces', (t) => {
  const { old, store, root } = setup(t);
  const logs = [];
  const r = migrateDataRoot({ store, documentsDir: path.dirname(old), newRoot: root, log: (l) => logs.push(l) });
  assert.equal(r.copied, 3, 'Tickets, Playbooks and the one workspace of ours');
  assert.equal(fs.readFileSync(path.join(root, 'Tickets/tickets/FD-1.md'), 'utf8'), 'ticket one');
  assert.equal(fs.readFileSync(path.join(root, 'Playbooks/governance/p.md'), 'utf8'), 'playbook');
  assert.equal(fs.readFileSync(path.join(root, 'gcc-high-contoso-p1/notes/n.md'), 'utf8'), 'notes');
  assert.equal(fs.existsSync(path.join(root, 'commercial-fabrikam-p9')), false, 'another copy\'s workspace stays put');
  assert.equal(fs.existsSync(path.join(old, 'gcc-high-contoso-p1/notes/n.md')), true, 'copied, not moved');
  assert.equal(fs.existsSync(path.join(old, 'Tickets/tickets/FD-1.md')), true);
  const [p1, tk, p2, p3] = store.data.profiles;
  assert.equal(p1.workspace, path.join(root, 'gcc-high-contoso-p1'));
  assert.equal(tk.workspace, path.join(root, 'Tickets'));
  assert.equal(p2.workspace, path.join(path.dirname(old), 'Elsewhere', 'custom'), 'a workspace outside the old folder is left alone');
  assert.equal(p3.workspace, undefined);
  assert.equal(store.data.dataRoot, root);
  assert.ok(store.saves >= 1);
  assert.ok(logs.every((l) => !/contoso|fabrikam/.test(l)), 'the log carries counts, not names');
});

test('once done it does nothing, and a later run never overwrites the new copy', (t) => {
  const { old, store, root } = setup(t);
  migrateDataRoot({ store, documentsDir: path.dirname(old), newRoot: root });
  fs.writeFileSync(path.join(root, 'Tickets/tickets/FD-1.md'), 'edited in the new folder');
  const again = migrateDataRoot({ store, documentsDir: path.dirname(old), newRoot: root });
  assert.equal(again.already, true);
  delete store.data.dataRoot; // even if the record were lost
  const third = migrateDataRoot({ store, documentsDir: path.dirname(old), newRoot: root });
  assert.equal(third.copied, 0);
  assert.equal(fs.readFileSync(path.join(root, 'Tickets/tickets/FD-1.md'), 'utf8'), 'edited in the new folder');
});

test('a copy cut short is redone, and a failed copy keeps the old path to retry', (t) => {
  const { old, store, root } = setup(t);
  fs.mkdirSync(path.join(root, 'Playbooks.copying', 'half'), { recursive: true }); // left by a crash
  const realCp = fs.cpSync;
  const fsImpl = { ...fs, cpSync: (src, dst, o) => { if (src.endsWith('gcc-high-contoso-p1')) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return realCp(src, dst, o); } };
  const r = migrateDataRoot({ store, documentsDir: path.dirname(old), newRoot: root, fsImpl });
  assert.equal(r.failed, 1);
  assert.equal(fs.existsSync(path.join(root, 'Playbooks.copying')), false);
  assert.equal(fs.readFileSync(path.join(root, 'Playbooks/governance/p.md'), 'utf8'), 'playbook');
  assert.equal(store.data.profiles[0].workspace, path.join(old, 'gcc-high-contoso-p1'), 'still the old, working path');
  assert.equal(store.data.dataRoot, undefined, 'not recorded as done, so the next launch retries');
  const retry = migrateDataRoot({ store, documentsDir: path.dirname(old), newRoot: root });
  assert.equal(retry.failed, 0);
  assert.equal(store.data.profiles[0].workspace, path.join(root, 'gcc-high-contoso-p1'));
  assert.equal(store.data.dataRoot, root);
});

// The installed 3.7.2's first launch: every Playbooks file copied, then the
// rename was refused (EPERM) for good, and the playbook library seeded a fresh
// default at the real name later in the same launch.
function failedRenameThenSeeded(t) {
  const s = setup(t);
  const realRename = fs.renameSync;
  const refuseOnce = { ...fs, renameSync: (a, b) => { if (a.endsWith(path.join('.moving', 'Playbooks'))) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' }); return realRename(a, b); } };
  const r = migrateDataRoot({ store: s.store, documentsDir: path.dirname(s.old), newRoot: s.root, fsImpl: refuseOnce, wait: () => {} });
  assert.equal(r.failed, 1);
  fs.mkdirSync(path.join(s.root, 'Playbooks', 'governance'), { recursive: true });
  fs.writeFileSync(path.join(s.root, 'Playbooks', 'governance', 'p.md'), 'fresh default'); // the seeding
  return s;
}

test('a rename refused for a moment is tried again', (t) => {
  const { old, store, root } = setup(t);
  const realRename = fs.renameSync;
  let refusals = 2;
  const waits = [];
  const flaky = { ...fs, renameSync: (a, b) => { if (a.endsWith(path.join('.moving', 'Playbooks')) && refusals-- > 0) throw Object.assign(new Error('busy'), { code: 'EPERM' }); return realRename(a, b); } };
  const r = migrateDataRoot({ store, documentsDir: path.dirname(old), newRoot: root, fsImpl: flaky, wait: (ms) => waits.push(ms) });
  assert.equal(r.failed, 0);
  assert.equal(waits.length, 2);
  assert.equal(fs.readFileSync(path.join(root, 'Playbooks/governance/p.md'), 'utf8'), 'playbook');
  assert.deepEqual([...store.data.dataRootCopied].sort(), ['Playbooks', 'Tickets', 'gcc-high-contoso-p1']);
});

test('after a failed rename, the default seeded in its place is set aside and the real library copied', (t) => {
  const { old, store, root } = failedRenameThenSeeded(t);
  const r = migrateDataRoot({ store, documentsDir: path.dirname(old), newRoot: root, wait: () => {}, now: () => Date.UTC(2026, 10, 16, 19, 30, 0) });
  assert.equal(r.healed, 1);
  assert.equal(fs.readFileSync(path.join(root, 'Playbooks/governance/p.md'), 'utf8'), 'playbook', 'the operator\'s library, not the default');
  assert.equal(fs.readFileSync(path.join(root, '.set-aside', 'Playbooks-displaced-20261116-193000', 'governance', 'p.md'), 'utf8'), 'fresh default', 'set aside, not deleted');
  assert.equal(fs.existsSync(path.join(root, '.moving', 'Playbooks')), false);
  assert.equal(store.data.dataRoot, root);
  assert.ok(store.data.dataRootCopied.includes('Playbooks'));
});

test('it still heals when a 3.7.2 restart had already recorded the move as done', (t) => {
  const { old, store, root } = failedRenameThenSeeded(t);
  migrateDataRoot({ store, documentsDir: path.dirname(old), newRoot: root, fsImpl: { ...fs, readdirSync: () => [] }, wait: () => {} }); // a run that does not heal, as 3.7.2 did
  assert.equal(store.data.dataRoot, root, 'recorded as done over the default');
  assert.equal(fs.readFileSync(path.join(root, 'Playbooks/governance/p.md'), 'utf8'), 'fresh default');
  const r = migrateDataRoot({ store, documentsDir: path.dirname(old), newRoot: root, wait: () => {} });
  assert.equal(r.already, true);
  assert.equal(r.healed, 1);
  assert.equal(fs.readFileSync(path.join(root, 'Playbooks/governance/p.md'), 'utf8'), 'playbook');
});

test('a stale unfinished copy beside a recorded one is set aside, never deleted or used', (t) => {
  const { old, store, root } = setup(t);
  migrateDataRoot({ store, documentsDir: path.dirname(old), newRoot: root, wait: () => {} });
  fs.writeFileSync(path.join(root, 'Tickets/tickets/FD-1.md'), 'edited after the move');
  fs.mkdirSync(path.join(root, 'Tickets.copying'), { recursive: true });
  const r = migrateDataRoot({ store, documentsDir: path.dirname(old), newRoot: root, wait: () => {} });
  assert.equal(r.healed, 0);
  assert.equal(fs.existsSync(path.join(root, 'Tickets.copying')), false);
  assert.equal(fs.readFileSync(path.join(root, 'Tickets/tickets/FD-1.md'), 'utf8'), 'edited after the move', 'a recorded copy is never replaced');
});

test('3.7.2\'s leftover "Playbooks.copying" beside a seeded default is still recovered', (t) => {
  const { old, store, root } = setup(t);
  migrateDataRoot({ store, documentsDir: path.dirname(old), newRoot: root, wait: () => {} });
  // Recreate the state 3.7.2 left: the copy under the old sibling name, a
  // default at the real name, and Playbooks not recorded as copied.
  fs.renameSync(path.join(root, 'Playbooks'), path.join(root, 'Playbooks.copying'));
  fs.mkdirSync(path.join(root, 'Playbooks', 'governance'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Playbooks', 'governance', 'p.md'), 'fresh default');
  store.data.dataRootCopied = store.data.dataRootCopied.filter((x) => x !== 'Playbooks');
  const r = migrateDataRoot({ store, documentsDir: path.dirname(old), newRoot: root, wait: () => {} });
  assert.equal(r.healed, 1);
  assert.equal(fs.readFileSync(path.join(root, 'Playbooks/governance/p.md'), 'utf8'), 'playbook');
  assert.equal(fs.existsSync(path.join(root, 'Playbooks.copying')), false);
  assert.deepEqual(fs.readdirSync(path.join(root, '.set-aside')).map((n) => n.replace(/-[0-9]{8}-[0-9]{6}.*/, '')).sort(), ['Playbooks-displaced', 'Playbooks.copying-leftover'], 'the default and the old leftover are both kept under .set-aside');
});

test('a planted name never chooses what is copied out of Documents\\Flightdeck', (t) => {
  const { old, store, root } = setup(t);
  migrateDataRoot({ store, documentsDir: path.dirname(old), newRoot: root, wait: () => {} });
  const before = fs.readdirSync(root).sort();
  // Another tenant's workspace in the old folder (not one of this store's
  // profiles), a name meaning the data folder itself, and junk under .moving.
  fs.mkdirSync(path.join(root, 'commercial-fabrikam-p9.copying'));
  fs.mkdirSync(path.join(root, '..copying'));
  fs.mkdirSync(path.join(root, '.moving', 'commercial-fabrikam-p9'), { recursive: true });
  fs.mkdirSync(path.join(root, '.moving', '..'), { recursive: true });
  const logs = [];
  const r = migrateDataRoot({ store, documentsDir: path.dirname(old), newRoot: root, wait: () => {}, log: (l) => logs.push(l) });
  assert.equal(r.healed, 0);
  assert.equal(fs.existsSync(path.join(root, 'commercial-fabrikam-p9')), false, 'the other tenant\'s workspace was not copied in');
  assert.equal(fs.readFileSync(path.join(root, 'Tickets/tickets/FD-1.md'), 'utf8'), 'ticket one', 'the data folder itself was not replaced');
  assert.deepEqual(fs.readdirSync(path.join(root, '.set-aside')).map((n) => n.replace(/-[0-9]{8}-[0-9]{6}.*/, '')).sort(), ['..copying-leftover', 'commercial-fabrikam-p9-leftover', 'commercial-fabrikam-p9.copying-leftover'], 'every refused name is moved into .set-aside, not deleted and not copied from');
  assert.equal(fs.existsSync(path.join(root, '.moving', 'commercial-fabrikam-p9')), false);
  assert.equal(fs.existsSync(path.join(root, 'commercial-fabrikam-p9.copying')), false);
  assert.ok(logs.some((l) => /ignored 3 unfinished copy name/.test(l)), logs.join(' | '));
  assert.deepEqual(fs.readdirSync(root).filter((x) => !x.startsWith('.')).sort(), before.filter((x) => !x.startsWith('.')), 'the real folders are untouched');
});

test('startup never deletes anything: leftovers, refused names and 3.7.3 set-asides are all moved into .set-aside', (t) => {
  const { old, store, root } = setup(t);
  migrateDataRoot({ store, documentsDir: path.dirname(old), newRoot: root, wait: () => {} });
  // What the installed copy had: a stale Playbooks.copying beside a recorded
  // Playbooks (3.7.3 deleted it at every launch and OneDrive kept restoring
  // it), and 3.7.3's set-aside default beside the real folders.
  fs.mkdirSync(path.join(root, 'Playbooks.copying', 'ai'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Playbooks.copying', 'ai', 'x.md'), 'stray copy');
  fs.mkdirSync(path.join(root, 'Playbooks.set-aside-20261116-191434', 'governance'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Playbooks.set-aside-20261116-191434', 'governance', 'p.md'), 'old default');
  fs.mkdirSync(path.join(root, 'stranger.copying'));
  const deletes = [];
  const fsImpl = { ...fs, rmSync: (p, o) => { deletes.push(p); return fs.rmSync(p, o); }, unlinkSync: (p) => { deletes.push(p); return fs.unlinkSync(p); }, rmdirSync: (p, o) => { deletes.push(p); return fs.rmdirSync(p, o); } };
  const logs = [];
  migrateDataRoot({ store, documentsDir: path.dirname(old), newRoot: root, fsImpl, wait: () => {}, log: (l) => logs.push(l), now: () => Date.UTC(2026, 10, 16, 20, 0, 0) });
  assert.deepEqual(deletes, [], 'no delete of any kind at startup');
  const aside = fs.readdirSync(path.join(root, '.set-aside')).sort();
  assert.deepEqual(aside, ['Playbooks.copying-leftover-20261116-200000', 'Playbooks.set-aside-20261116-191434-moved-20261116-200000', 'stranger.copying-leftover-20261116-200000']);
  assert.equal(fs.readFileSync(path.join(root, '.set-aside', 'Playbooks.copying-leftover-20261116-200000', 'ai', 'x.md'), 'utf8'), 'stray copy');
  assert.equal(fs.readFileSync(path.join(root, 'Playbooks/governance/p.md'), 'utf8'), 'playbook', 'the real library is untouched');
  assert.deepEqual(fs.readdirSync(root).filter((n) => /copying|set-aside-/.test(n)), [], 'nothing left beside the real folders');
  assert.ok(logs.some((l) => /moved 3 leftover folder\(s\) into .set-aside; nothing was deleted/.test(l)), logs.join(' | '));
  // And the next launch has nothing to do: no OneDrive prompt, no loop.
  const again = [];
  migrateDataRoot({ store, documentsDir: path.dirname(old), newRoot: root, fsImpl: { ...fsImpl, renameSync: (a, b) => { again.push(a); return fs.renameSync(a, b); } }, wait: () => {} });
  assert.deepEqual(again, [], 'a second launch moves nothing');
});

test('with no old folder it just creates the new one', (t) => {
  const docs = fs.mkdtempSync(path.join(os.tmpdir(), 'mdc-fresh-'));
  t.after(() => fs.rmSync(docs, { recursive: true, force: true }));
  const store = { data: { profiles: [{ id: 'p1' }] }, save() {} };
  const root = dataRootFor(docs, { dev: true });
  const r = migrateDataRoot({ store, documentsDir: docs, newRoot: root });
  assert.equal(r.copied, 0);
  assert.equal(fs.existsSync(root), true);
  assert.equal(store.data.dataRoot, root);
});
