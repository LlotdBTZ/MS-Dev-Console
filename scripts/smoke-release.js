// npm run smoke:release - the signed-in release test as one command.
//
//   npm run smoke:release                test the release commit and record it
//   npm run smoke:release -- --choose    pick (or change) the TEST tenant
//   npm run smoke:release -- --try       test any commit, record nothing
//   npm run smoke:release -- --check     only check the sign-ins (and fix them)
//
// Run --check at the start of a release, before the version is raised: it
// starts the dev copy, opens the TEST tenant and checks its Microsoft and
// Claude sign-ins, offering to fix them, then quits without testing.
//
// It does what docs/SIGNED-IN-CHECKLIST.md section 1 asks of the operator:
// starts the dev copy from this checkout with a DevTools port, opens the TEST
// tenant's profile, puts its assistant on Claude in Approve mode, runs
// tests/smoke/signed-in.smoke.js (which posts the smoke:signed-in status that
// scripts/release.js requires), puts the assistant's settings back and quits
// the app. Because it starts the app itself, the code tested is the code
// checked out, which the test alone cannot tell.
//
// The one thing it never decides is which profile is a test tenant. The test
// runs real agent turns that read from that tenant, and the dev copy can hold
// client profiles too. The operator picks it once, at a terminal, and the
// choice is kept in the dev copy's data folder, never in git. It names the
// profile's id, its tenant and tenant id, and the domain of its signed-in
// account; if any of those later differ the choice no longer stands and it stops.
//
// A missing sign-in is not a stop. The Microsoft one the test needs is the
// app's own connection for the profile (profile menu > Switch Microsoft
// account), not a sign-in on a portal page, and it lapses between releases
// when nothing uses the TEST profile; so it opens that window itself and
// carries on once the operator has finished it. Likewise the Claude account's
// sign-in. The operator does the signing in; this only opens the window and
// waits. The account is then held to the choice as before: one from another
// tenant or organization stops it.
'use strict';
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline/promises');
const { accountDir } = require('../src/account-dirs');
const silos = require('../src/silos');

const REPO_DIR = path.resolve(__dirname, '..');
const CHOICE_FILE = 'smoke-test-tenant.json';
// The clouds whose tenants the test can drive: it makes a Graph read.
const CLOUDS = Object.freeze(['commercial', 'gcchigh']);

const upnDomain = (upn) => (String(upn || '').split('@')[1] || '').toLowerCase();

// The profiles that may be picked: Microsoft tenants only, never a workspace
// view (Mailboxes, Dashboard, the Centers) or an AWS or Google Cloud profile.
function candidates(store) {
  return ((store && store.profiles) || []).filter((p) => p && p.id && !p.kind && CLOUDS.includes(p.cloud));
}

// What is remembered about a picked profile.
function choiceOf(profile) {
  return { profileId: profile.id, cloud: profile.cloud, tenant: String(profile.tenant || ''), tenantId: String(profile.graphTenantId || ''), domain: upnDomain(profile.graphUpn) };
}

// Why a remembered choice no longer stands, or null. A profile can be edited,
// or signed in to another tenant, after it was picked, and the id alone would
// then point the test at a tenant nobody called a test one. The tenant id is the
// one the sign-in's own token named (src/signin.js), since one account can reach
// several tenants. A choice without it never stands: nothing could hold it.
function choiceProblem(choice, profile) {
  if (!choice || !choice.profileId) return 'no TEST tenant has been chosen yet';
  if (!profile) return 'the chosen TEST tenant profile no longer exists';
  if (profile.cloud !== choice.cloud || String(profile.tenant || '') !== choice.tenant) return 'the chosen profile now points at a different tenant';
  if (!choice.tenantId || !choice.domain) return 'the organization of the chosen TEST tenant is not known';
  if (String(profile.graphTenantId || '') !== choice.tenantId) return 'the chosen profile is now signed in to a different tenant';
  if (upnDomain(profile.graphUpn) !== choice.domain) return 'the chosen profile is now signed in to a different organization';
  return null;
}

// Exactly pinned packages whose installed version is not the pinned one, so a
// checkout that moved without npm ci cannot pass with the old engine.
function staleDeps(pkg, installedVersion) {
  const wanted = { ...pkg.dependencies, electron: (pkg.devDependencies || {}).electron };
  return Object.entries(wanted).filter(([name, v]) => v && installedVersion(name) !== v).map(([name]) => name);
}

// The settings that put a profile's assistant back as it was. A profile whose
// engine was never picked reads as null, which the app refuses to be set to,
// and it refuses a patch whole: the mode would be lost with it. So the engine
// is left on Claude there, and the mode still goes back.
function restorePatch(was) {
  return was.engine ? { engine: was.engine, mode: was.mode } : { mode: was.mode };
}

// Whether the Claude account a profile uses is signed in, read from the files
// as src/main.js does (claudeSignedIn). Shown beside each profile in the list:
// two can share a name and an account, and only one be ready to test.
function claudeReady(dataDir, store, profile) {
  const dir = accountDir(dataDir, 'claude', silos.accountOf({ data: store }, profile, 'claude'), store.claudeAccounts);
  return !!dir && fs.existsSync(path.join(dir, '.credentials.json'));
}

// What the TEST profile still needs before the test can run: the app's
// Microsoft connection (signInStatus), and the Claude account it uses
// (claudeState). Each with what fixes it, named exactly, since "sign in" alone
// sent the operator to a portal page, which does not count.
//
// Only a clear "not connected" is something a sign-in window fixes. An error
// reading the status (Microsoft answering 5xx, a refused read, the network)
// with the connection still held is not: a switch would end the connection's
// work and, if the window were closed, leave it signed out. So that is a stop
// (what: 'error'), with the app's own words.
function signInGaps(ms, claude) {
  const gaps = [];
  const fix = 'profile menu > Switch Microsoft account, then finish the Microsoft window (a sign-in on a portal page does not count)';
  if (!ms || !ms.ok) gaps.push({ what: 'error', error: (ms && ms.error) || 'the app did not answer', fix });
  else if (!ms.connected) gaps.push({ what: 'microsoft', fix });
  else if (ms.error) gaps.push({ what: 'error', error: ms.error, fix });
  const accounts = (claude && claude.accounts) || [];
  const account = accounts.find((a) => a.id === (claude && claude.active));
  if (!account) gaps.push({ what: 'claude', fix: 'the assistant panel > Claude account: pick one and sign in' });
  else if (!account.signedIn) gaps.push({ what: 'claude', id: account.id, fix: 'the assistant panel > Claude account ' + (accounts.indexOf(account) + 1) + ' of ' + accounts.length + ' > Sign in' });
  return gaps;
}

module.exports = { candidates, choiceOf, choiceProblem, staleDeps, restorePatch, claudeReady, signInGaps };

if (require.main === module) main().catch((err) => { console.error('smoke:release: ' + ((err && err.message) || err)); process.exit(1); });

async function main() {
  process.exitCode = 1; // until the end says otherwise
  const { sleep, targets, findPage, attach, isMain } = require('../tests/smoke/cdp');
  const gate = require('./signed-in-gate');
  const TRY = process.argv.includes('--try');
  // Checks and fixes the sign-ins only: records nothing, so it runs on any
  // commit and with changes in the tree.
  const CHECK = process.argv.includes('--check');
  const PORT = Number(process.env.SMOKE_PORT) || 9223;
  const say = (what) => console.log('smoke:release: ' + what);
  const git = (...args) => execFileSync('git', args, { cwd: REPO_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  // The same folders src/main.js gives a source run.
  const devRoot = process.env.FLIGHTDECK_DEV_ROOT;
  const dataDir = devRoot && path.isAbsolute(devRoot) ? path.join(devRoot, 'userData') : path.join(process.env.APPDATA || '', 'Flightdeck-Dev');
  const choicePath = path.join(dataDir, CHOICE_FILE);
  const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
  const store = readJson(path.join(dataDir, 'flightdeck-store.json'));
  if (!store) throw new Error('the dev copy has no profiles yet. Run npm start, add a profile for your TEST tenant, sign in, quit, then run this again.');

  let choice = readJson(choicePath);
  const profileNow = () => candidates(store).find((p) => p.id === (choice && choice.profileId));
  if (process.argv.includes('--choose') || choiceProblem(choice, profileNow())) {
    if (!process.argv.includes('--choose')) say(choiceProblem(choice, profileNow()) + '.');
    choice = await choose(candidates(store), (p) => claudeReady(dataDir, store, p));
    fs.writeFileSync(choicePath, JSON.stringify(choice, null, 2) + '\n');
    say('remembered on this PC only. Change it with: npm run smoke:release -- --choose');
    if (process.argv.includes('--choose')) { process.exitCode = 0; return; }
  }

  // The page is not told the tenant id, so the recorded one is compared here; a
  // move while the app runs is what signInStatus reports as tenant-changed.
  const recordedTenant = (profileNow() || {}).graphTenantId;

  // Before minutes of testing: a result for anything but main's head would not
  // open the release gate.
  if (!TRY && !CHECK) {
    git('fetch', '--quiet', 'origin', 'main');
    if (git('status', '--porcelain')) throw new Error('the working tree has changes. Commit or stash them, or use --try to test without recording.');
    if (git('rev-parse', 'HEAD') !== git('rev-parse', 'origin/main')) throw new Error('this checkout is not at origin/main, which is what a release is built from. Run: git checkout main, git pull. Or use --try to test without recording.');
    if (!gate.ownerToken()) throw new Error('the result could not be recorded: the GitHub CLI has no token for the repo owner. Run: gh auth login');
  }
  const stale = staleDeps(readJson(path.join(REPO_DIR, 'package.json')), (name) => (readJson(path.join(REPO_DIR, 'node_modules', name, 'package.json')) || {}).version);
  if (stale.length) throw new Error('installed packages do not match package.json (' + stale.join(', ') + '). Run: npm ci');
  const exe = path.join(REPO_DIR, 'node_modules', 'electron', 'dist', 'electron.exe');
  if (!fs.existsSync(exe)) throw new Error('the Electron binary is not installed. Run: npx install-electron --no');
  // Never attach to an app this did not start: its code is not known.
  if (await targets(PORT)) throw new Error('port ' + PORT + ' is already in use, probably by a dev copy you started. Close it, then run this again.');

  // VS Code's terminals set ELECTRON_RUN_AS_NODE, which would start plain Node.
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.SMOKE_NO_RECORD;
  say('starting the dev copy from ' + git('rev-parse', '--short', 'HEAD') + '. Leave its window alone until this finishes.');
  if (store.schedulerEnabled) say('note: background ticket work is switched on in the dev copy, so it may run meanwhile.');
  const child = spawn(exe, ['.', '--remote-debugging-port=' + PORT], { cwd: REPO_DIR, env, stdio: 'ignore' });
  let exited = false;
  const gone = new Promise((resolve) => { child.on('exit', () => { exited = true; resolve(); }); child.on('error', () => { exited = true; resolve(); }); });

  // Ctrl+C, or the app going away, ends the test and still cleans up: the test
  // process is ended, nothing more is asked of the app but to put the settings
  // back, and the commit's status stays pending, which keeps the gate closed.
  let halted = null;
  let halt;
  const halting = new Promise((_, rej) => { halt = (why) => { if (!halted) { halted = new Error(why); rej(halted); } }; });
  halting.catch(() => {});
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(sig, () => halt('stopped.'));
  gone.then(() => halt('the dev copy closed before the test finished.'));

  let page = null;
  let undo = null;
  let tester = null;
  let code = 1;
  const run = async () => {
    const target = await Promise.race([findPage(PORT, isMain, 60000), gone.then(() => null)]);
    if (!target) throw new Error(exited ? 'the dev copy closed at once. Another dev copy is probably open: close it, then run this again.' : 'the dev copy\'s window never appeared.');
    page = await attach(target, 'main', os.tmpdir());
    // Every step goes through here, so none runs after a halt and undoes undo.
    const ask = (expression) => { if (halted) throw halted; return page.evaluate(expression); };
    if (halted) throw halted;
    await page.ready();
    const until = async (what, ok, via = ask) => {
      for (let n = 0; n < 40; n++) { const st = await via('window.cockpit.getState()'); if (ok(st)) return st; await sleep(500); }
      throw new Error('the app did not ' + what + '.');
    };
    const id = JSON.stringify(choice.profileId);

    // Selecting another profile afterwards would open a client's tabs, so the
    // test tenant simply stays the dev copy's last-used profile.
    await ask(`window.cockpit.selectProfile(${id})`);
    const before = await until('open the TEST tenant', (st) => st.profile && st.profile.id === choice.profileId);
    const was = before.assistantSettings;
    const panelWasOpen = before.assistantOpen;
    const name = '"' + before.profile.name + '"';
    say('the TEST tenant is the profile ' + name + '.');

    // Asking makes the app read which account the sign-in belongs to now. Only a
    // confirmed answer counts: with an expired connection the agent could get a
    // token through the portal session instead, and that may be another account.
    const msNow = () => ask(`window.cockpit.signInStatus(${id})`);
    const claudeNow = () => ask(`window.cockpit.claudeState(${id})`);
    // Polls a page expression until it is truthy, for up to five minutes, the
    // time a Microsoft or Claude window can reasonably take.
    const waitFor = async (expression, ok = (v) => !!v) => {
      for (const end = Date.now() + 300000; Date.now() < end; await sleep(2000)) { const v = await ask(expression); if (ok(v)) return v; }
      return null;
    };
    let ms = await msNow();
    let claude = await claudeNow();
    let switched = false;
    for (const gap of signInGaps(ms, claude)) {
      if (gap.what === 'error') {
        throw new Error('could not read ' + name + '\'s Microsoft sign-in: ' + gap.error + ' Nothing was changed. Run this again; if it keeps happening: ' + gap.fix + '.');
      }
      if (gap.what === 'microsoft') {
        // The same action as the profile menu's Switch Microsoft account. It
        // resolves when the window is done; read from the page, not awaited
        // over DevTools, as it can take minutes.
        say(name + ' has no Microsoft connection in the app. Opening its Microsoft sign-in window now. Sign in there with the TEST tenant\'s own account: whichever account you pick becomes this profile\'s sign-in, and one from another tenant or organization stops the test (switch back the same way). Waiting up to 5 minutes.');
        await ask(`(window.__smokeSwitch = null, window.cockpit.signInSwitch(${id}).then((r) => { window.__smokeSwitch = r || { ok: false }; }, (e) => { window.__smokeSwitch = { ok: false, error: String((e && e.message) || e) }; }), true)`);
        const r = await waitFor('window.__smokeSwitch');
        if (!r || !r.ok) throw new Error('the Microsoft sign-in did not finish' + (r && r.error ? ': ' + r.error : ' within 5 minutes') + '. Run this again to retry, or by hand: ' + gap.fix + '.');
        ms = await msNow();
        if (signInGaps(ms, claude).some((g) => g.what !== 'claude')) throw new Error('the Microsoft window closed, but ' + name + ' still has no connection. By hand: ' + gap.fix + '.');
        switched = true;
        say('Microsoft connection made.');
      } else if (gap.id) {
        say(name + '\'s Claude account is signed out. Opening its Claude sign-in now: finish it in the browser or window that opens. Waiting up to 5 minutes.');
        await ask(`(window.cockpit.claudeSignin(${JSON.stringify(gap.id)}), true)`);
        const ready = await waitFor(`window.cockpit.claudeState(${id})`, (st) => !signInGaps(ms, st).some((g) => g.what === 'claude'));
        if (!ready) throw new Error('the Claude sign-in did not finish within 5 minutes. Run this again to retry, or by hand: ' + gap.fix + '.');
        claude = ready;
        say('Claude signed in.');
      } else {
        throw new Error(name + ' has no Claude account to test with. By hand: ' + gap.fix + '. If that is the wrong profile: npm run smoke:release -- --choose');
      }
    }
    const shown = ((await ask('window.cockpit.getState()')).profiles || []).find((p) => p.id === choice.profileId);
    // A switch just now recorded the account it landed on: its tenant id is
    // read back from the store (saved within a second of the change), not
    // taken from the one read before the app started, so a switch into
    // another tenant is caught here even if the app's own move check missed it.
    let tenantNow = recordedTenant;
    if (switched) {
      await sleep(1500);
      const saved = candidates(readJson(path.join(dataDir, 'flightdeck-store.json'))).find((p) => p.id === choice.profileId);
      tenantNow = saved ? saved.graphTenantId : '';
      if (!saved || String(tenantNow || '') !== choice.tenantId || upnDomain(saved.graphUpn) !== choice.domain) {
        throw new Error('the account just signed in to ' + name + ' is not the TEST tenant\'s (another tenant or organization). It is now this profile\'s sign-in: switch it back with ' + signInGaps({ ok: true, connected: false }, claude)[0].fix + '. If that account is right, pick the tenant again: npm run smoke:release -- --choose');
      }
    }
    const problem = ms.crossTenant && ms.crossTenant.reason === 'tenant-changed' ? 'the chosen profile\'s sign-in has moved to a different tenant' : choiceProblem(choice, shown && { ...shown, cloud: choice.cloud, graphTenantId: tenantNow });
    if (problem) throw new Error(problem + '. If that is right, pick it again: npm run smoke:release -- --choose');
    if (CHECK) {
      // The Microsoft connection was confirmed with Microsoft (signInStatus
      // reads /me). For Claude only the account's saved credentials are
      // looked at, as the app does; a Claude sign-in that lapsed while its
      // file stayed shows in the test's first turn.
      say(name + ' is ready: its Microsoft connection answered as the TEST tenant\'s account, and its Claude account has saved credentials (a lapsed Claude sign-in would show in the first test turn). Run the test with: npm run smoke:release');
      code = 0;
      return;
    }

    undo = async () => {
      await page.evaluate(`window.cockpit.assistantSettingsSet(${id}, ${JSON.stringify(restorePatch(was))})`);
      if (!panelWasOpen) await page.evaluate('window.cockpit.assistantPanel(false)');
      await until('put the assistant\'s settings back', (st) => st.assistantSettings.mode === was.mode && (!was.engine || st.assistantSettings.engine === was.engine), page.evaluate);
    };
    undo.to = (was.engine || 'no') + ' engine, ' + was.mode + ' mode';
    if (!panelWasOpen) await ask('window.cockpit.assistantPanel(true)');
    await ask(`window.cockpit.assistantSettingsSet(${id}, { engine: 'claude', mode: 'approve' })`);
    await until('switch the assistant to Claude in Approve mode', (st) => st.assistantOpen && st.assistantSettings.engine === 'claude' && st.assistantSettings.mode === 'approve');

    // The operator's choice is the statement SMOKE_TEST_TENANT=1 stands for, and
    // the test refuses if any other profile is on screen.
    if (halted) throw halted;
    tester = spawn(process.execPath, [path.join(REPO_DIR, 'tests', 'smoke', 'signed-in.smoke.js')], {
      cwd: REPO_DIR,
      stdio: 'inherit',
      env: { ...env, SMOKE_TEST_TENANT: '1', SMOKE_PORT: String(PORT), SMOKE_PROFILE_ID: choice.profileId, ...(TRY ? { SMOKE_NO_RECORD: '1' } : {}) },
    });
    const status = await new Promise((res, rej) => { tester.on('exit', (c) => res(c)); tester.on('error', rej); });
    if (halted) throw halted;
    if (status !== 0) return;
    // Passing is only useful to a release once GitHub holds it.
    if (!TRY && !gate.passed(gate.readStatuses(git('rev-parse', 'HEAD'), { ...process.env, GH_TOKEN: gate.ownerToken() }))) throw new Error('the checks passed, but the result is not recorded on GitHub (see NOT RECORDED above), so a release would still be refused.');
    code = 0;
  };
  try {
    const running = run();
    running.catch(() => {});
    await Promise.race([running, halting]);
  } catch (err) {
    code = 1;
    console.error('smoke:release: ' + err.message);
  } finally {
    if (tester && tester.exitCode === null) tester.kill();
    if (undo) {
      try { await undo(); } catch { say('could not put the assistant\'s settings back. They were: ' + undo.to + '.'); }
    }
    if (page) page.close();
    if (!exited) await quit(PORT, child, gone);
  }
  say(code === 0 ? (CHECK ? 'sign-ins ready.' : TRY ? 'passed (not recorded).' : 'passed and recorded.') : (CHECK ? 'sign-ins not ready.' : 'did not pass.'));
  process.exit(code);
}

// Asks the app to quit, so it saves what it holds, and ends the process this
// script started only if that has not worked after 15 seconds.
async function quit(port, child, gone) {
  try {
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    const ws = new WebSocket(webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('no browser connection')); });
    ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
  } catch { /* ended below */ }
  let timer;
  const late = new Promise((r) => { timer = setTimeout(() => r(true), 15000); });
  if (await Promise.race([gone, late])) child.kill();
  clearTimeout(timer);
}

// The operator names the TEST tenant, at a terminal and twice over. Refused
// without one, so neither a script nor an agent can make the choice.
async function choose(list, ready) {
  if (!process.stdin.isTTY) throw new Error('choosing the TEST tenant needs you at a terminal. Run: npm run smoke:release -- --choose');
  if (!list.length) throw new Error('the dev copy has no Microsoft tenant profile. Run npm start, add your TEST tenant and sign in first.');
  console.log('\nWhich profile is your TEST tenant? The test reads from it with real agent turns,\nso never pick a client\'s.\n');
  list.forEach((p, i) => console.log(`  ${i + 1}. ${p.name} (${p.cloud === 'gcchigh' ? 'GCC High' : 'Commercial'}${p.graphUpn ? ', ' + p.graphUpn : ''}) - ${!upnDomain(p.graphUpn) || !p.graphTenantId ? 'NOT READY: no Microsoft sign-in yet' : ready(p) ? 'ready' : 'NOT READY: signed out of Claude'}`));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const picked = list[Number(await rl.question('\nNumber: ')) - 1];
    if (!picked) throw new Error('nothing was chosen.');
    if (!upnDomain(picked.graphUpn) || !picked.graphTenantId) throw new Error('that profile has never been signed in to Microsoft here, so its organization is not known. Sign in to it with npm start first.');
    if ((await rl.question(`Type TEST to confirm that "${picked.name}" is not a client's tenant: `)).trim() !== 'TEST') throw new Error('nothing was chosen.');
    return choiceOf(picked);
  } finally {
    rl.close();
  }
}
