// Smoke test: launches the real app from source and drives it over the Chrome
// DevTools Protocol. Run with `npm run smoke` (Windows, with a desktop session;
// on Linux under a display, as the Portable check runs it with xvfb-run).
//
// It starts from an empty throwaway folder (FLIGHTDECK_DEV_ROOT, see the top of
// src/main.js), so it never touches the developer's Flightdeck-Dev profiles or
// their real Documents\Flightdeck, and it signs in to nothing. The folder is
// removed afterwards unless SMOKE_KEEP=1 is set or a check failed.
//
// What it checks:
//   - the main window loads with its preload bridge, and neither window logs
//     an error or throws;
//   - the popped-out assistant opens, shows the assistant panel and hides the
//     banner, stage and file panel;
//   - every IPC channel that only the main window may use (see the comment at
//     the top of wireIpc in src/main.js) refuses the popout and still answers
//     the main window;
//   - the file panel opens from its toolbar button and lists the workspace, and
//     a file is named for the assistant from its right-click menu and forgotten;
//   - the Playbook Center library starts with its sections closed, opens one
//     on click and remembers it, and opens every matching section on search.
//   - the two-pane Playbook Center (list beside the open playbook, empty state,
//     marked row, Back hidden) and the narrow list-only layout;
//   - the AWS and Google Cloud clouds show their console pages, a profile
//     dialog and menu with no Microsoft sign-in, and no Microsoft service
//     health (measured on screen, not read off the hidden flag).
//
// Uses only Node built-ins (fetch, WebSocket; Node 22+). Prints flags and
// counts, never file contents.
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');
const PORT = Number(process.env.SMOKE_PORT) || 9229;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-smoke-'));
const SHOTS = path.join(ROOT, 'screenshots');
fs.mkdirSync(SHOTS, { recursive: true });
// Page discovery and the DevTools session come from ./cdp.js, shared with the
// signed-in smoke test.
const cdp = require('./cdp');
const { sleep } = cdp;

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass: !!pass });
  console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail ? '  - ' + detail : ''));
}

const targets = () => cdp.targets(PORT);
const findPage = (pred, timeoutMs) => cdp.findPage(PORT, pred, timeoutMs);
const attach = (target, label) => cdp.attach(target, label, SHOTS);

const state = (page, expr) => page.evaluate(`window.cockpit.getState().then((s) => ${expr})`);
const isMainOnly = (res) => !!(res && /main Microsoft Dev Console window/.test(res.error || ''));

async function run(main, restore) {
  await main.ready();
  await sleep(4000); // the first state push and the portal view
  check('main window loads with the bridge', await main.evaluate('typeof window.cockpit === "object"'));
  const before = await main.evaluate('window.cockpit.getState()');
  // Every launch opens on the Dashboard, whatever cloud was used last (the
  // startup block in main.js).
  check('main: launch opens on the Dashboard', !!(before && before.dashboardMode));
  console.log('screenshot:', await main.shot('01-main'));

  // Saved sign-in on a PC that can encrypt (Windows DPAPI). 3.7.29 left
  // vaultAvailable always false, so New profile showed "unavailable on this
  // PC" and disabled the sign-in email and password fields. The answer is
  // async, so it is waited for (up to 10 s) before the dialog is opened.
  let vaultOn = false;
  for (const until = Date.now() + 10000; !vaultOn && Date.now() < until; await sleep(250)) {
    vaultOn = await main.evaluate('window.cockpit.getState().then((s) => !!(s && s.vaultAvailable))');
  }
  const dialog = await main.evaluate(`(() => {
    openModal({ mode: 'new' });
    const out = { note: document.getElementById('vault-note').textContent, user: document.getElementById('f-user').disabled, pass: document.getElementById('f-pass').disabled };
    closeModal();
    return out;
  })()`);
  // The vault must be on: Windows has DPAPI and macOS the Keychain, and a
  // Linux desktop has its keyring. Only where the run says there is none
  // (SMOKE_EXPECT_VAULT=0: the Linux CI runner, or WSL), as secret-box.js then
  // refuses Chromium's basic_text, must the dialog say so instead and keep
  // its fields off. Asked for, not inferred from the state, so a vault that
  // breaks cannot pass as a missing keyring; Windows ignores it.
  const mustHaveVault = process.platform === 'win32' || process.env.SMOKE_EXPECT_VAULT !== '0';
  if (mustHaveVault) {
    check('main: saved sign-in is available and New profile enables its fields', vaultOn === true && !dialog.note && !dialog.user && !dialog.pass, JSON.stringify({ vaultOn, ...dialog }));
  } else {
    check('main: with no keyring, New profile says so and keeps the sign-in fields off', !!dialog.note && dialog.user && dialog.pass, JSON.stringify({ vaultOn, ...dialog }));
  }

  // The popped-out assistant.
  await main.evaluate('window.cockpit.assistantPopout()');
  restore.push(() => main.evaluate('window.cockpit.assistantPopin()'));
  const popTarget = await findPage(cdp.isPopout, 15000);
  check('popout window opens', !!popTarget);
  if (!popTarget) return null;
  const pop = await attach(popTarget, 'popout');
  await pop.ready();
  await sleep(2500);

  const ui = await pop.evaluate(`(() => {
    const shown = (id) => { const el = document.getElementById(id); if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).display !== 'none'; };
    return { popout: document.body.classList.contains('popout'), assistant: shown('assistant'), composer: shown('asst-form'),
      setup: (document.body.innerText || '').includes('Choose an engine'), banner: shown('banner'), stage: shown('stage'), files: shown('files') };
  })()`);
  // A fresh profile has no engine yet, so the panel shows engine setup rather
  // than the composer; either is the assistant panel working.
  check('popout shows the assistant panel', ui.popout && ui.assistant && (ui.composer || ui.setup), JSON.stringify(ui));
  check('popout hides banner, stage and file panel', !ui.banner && !ui.stage && !ui.files);
  check('popout can still read state', await state(pop, '!!(s && s.profile)'));
  // Every renderer script loaded, in both windows (index.html loads them in
  // order; see "Renderer scripts" in DEVELOPMENT.md). One function from each.
  const RENDERER_FNS = ['elem', 'favList', 'pnVersion', 'calFmtMinutes', 'tasksRefresh', 'termToken', 'currentEngine', 'voiceBinding', 'phoneTip', 'renderServiceHealth', 'render'];
  const loaded = `${JSON.stringify(RENDERER_FNS)}.filter((n) => typeof window[n] !== 'function')`;
  const missingMain = await main.evaluate(loaded);
  const missingPop = await pop.evaluate(loaded);
  check('every renderer script loaded in both windows', missingMain.length === 0 && missingPop.length === 0, JSON.stringify({ missingMain, missingPop }));
  console.log('screenshot:', await pop.shot('02-popout'));

  // Channels the popout must find refused.
  const roots = await pop.evaluate('window.cockpit.fsRoots()');
  check('popout: fsRoots refused', Array.isArray(roots) && roots.length === 0);
  check('popout: fsRead refused', isMainOnly(await pop.evaluate('window.cockpit.fsRead("C:/Windows/win.ini")')));
  check('popout: fsOpen refused', isMainOnly(await pop.evaluate('window.cockpit.fsOpen("C:/Windows/win.ini")')));
  check('popout: projectFilesAdd refused', isMainOnly(await pop.evaluate('window.cockpit.projectFilesAdd({ path: "C:/Windows/win.ini", name: "x" })')));
  check('popout: projectFilesRemove refused', isMainOnly(await pop.evaluate('window.cockpit.projectFilesRemove("C:/Windows/win.ini")')));
  check('popout: projectFiles lists nothing', ((await pop.evaluate('window.cockpit.projectFiles()')) || []).length === 0);
  check('popout: ticketUpdate refused', isMainOnly(await pop.evaluate('window.cockpit.ticketUpdate("smoke-no-such-ticket", { priority: "low" })')));
  check('popout: playbookKeepMine refused', isMainOnly(await pop.evaluate('window.cockpit.playbookKeepMine("smoke/no-such-file.md")')));
  check('popout: mailboxDrafting refused', isMainOnly(await pop.evaluate('window.cockpit.mailboxDrafting("smoke-no-such-mailbox", true)')));
  check('popout: calendarRead refused', isMainOnly(await pop.evaluate('window.cockpit.calendarRead({ days: 99 })')));
  check('popout: calendarDraftId refused', (await pop.evaluate('window.cockpit.calendarDraftId()')) === null);
  const popHealth = await pop.evaluate('window.cockpit.serviceHealth()');
  check('popout: serviceHealth refused', isMainOnly(popHealth), JSON.stringify(popHealth));
  check('popout: favoritesAdd refused', isMainOnly(await pop.evaluate('window.cockpit.favoritesAdd({ cloud: "commercial", name: "Smoke", url: "https://learn.microsoft.com/" })')));
  check('popout: assistantWidthSet refused', isMainOnly(await pop.evaluate('window.cockpit.assistantWidthSet(500)')));
  // Reads the popout is allowed: the update notice and the playbook cards.
  const popNotes = await pop.evaluate('window.cockpit.patchNotes()');
  check('popout: patchNotes answers', !!(popNotes && popNotes.current && Array.isArray(popNotes.entries) && popNotes.entries.length));
  check('popout: playbooksHeldBack answers', await pop.evaluate('window.cockpit.playbooksHeldBack().then((r) => !!r && Array.isArray(r.held) && Array.isArray(r.merged))'));
  // Plan usage is part of the panel, so the popout may ask. The throwaway root
  // has no signed-in Claude account, so the answer is usually "not available";
  // either shape will do, as long as it is an answer and not a throw. The
  // second ask must come from main's cache, not start the CLI again.
  const planAsk = `window.cockpit.assistantPlanUsage(null, false).then((v) => ({ ok: !!v && typeof v.available === 'boolean' && (v.available ? Array.isArray(v.rows) : typeof v.reason === 'string'), at: v && v.at, reason: v && v.reason }))`;
  const plan1 = await pop.evaluate(planAsk);
  check('popout: assistantPlanUsage answers', plan1 && plan1.ok, JSON.stringify(plan1));
  const t0 = Date.now();
  const plan2 = await pop.evaluate(planAsk);
  check('popout: assistantPlanUsage answers again from the cache', plan2 && plan2.ok && plan2.at === plan1.at && Date.now() - t0 < 2000);
  // The section draws an answer: made-up figures, no account involved. A fresh
  // root shows engine setup, which hides the settings blade, so setup is set
  // aside for the screenshot and put back after it.
  await pop.evaluate(`(() => {
    const panel = document.getElementById('assistant');
    window.__smokePlan = { onboarding: panel.classList.contains('onboarding'), setupHidden: document.getElementById('asst-onboarding').hidden, controlsHidden: document.getElementById('asst-controls').hidden };
    panel.classList.remove('onboarding');
    document.getElementById('asst-onboarding').hidden = true;
    document.getElementById('asst-controls').hidden = false;
    const sec = document.getElementById('asst-plan');
    sec.hidden = false; sec.open = true;
  })()`);
  // Opening the section asks main (answered from the cache above); that
  // answer is let land first, so it does not draw over the sample.
  await sleep(1500);
  const planDrawn2 = await pop.evaluate(`(() => {
    const sec = document.getElementById('asst-plan');
    const soon = Date.now() + 3600e3, later = Date.now() + 3 * 86400e3;
    drawPlanUsage({ available: true, plan: 'Enterprise', at: Date.now(), stale: false, extra: { used: 2.5, limit: 100, currency: 'USD', pct: 3 }, rows: [
      { key: 'five_hour', label: 'Session (5hr)', pct: 49, resetsAt: soon },
      { key: 'seven_day', label: 'Weekly (7 day)', pct: 86, resetsAt: later },
      { key: 'model:Sample', label: 'Weekly Sample', pct: 0, resetsAt: later } ] });
    sec.scrollIntoView();
    return { rows: sec.querySelectorAll('.asst-plan-row').length, high: sec.querySelectorAll('.asst-plan-row.high').length, head: document.getElementById('asst-plan-head').textContent };
  })()`);
  check('popout: plan usage section draws its rows', planDrawn2.rows === 4 && planDrawn2.high === 1 && /Session 49%, Weekly 86%/.test(planDrawn2.head), JSON.stringify(planDrawn2));
  console.log('screenshot:', await pop.shot('02b-plan-usage'));
  await pop.evaluate(`(() => {
    const was = window.__smokePlan;
    document.getElementById('assistant').classList.toggle('onboarding', was.onboarding);
    document.getElementById('asst-onboarding').hidden = was.setupHidden;
    document.getElementById('asst-controls').hidden = was.controlsHidden;
    document.getElementById('asst-plan').open = false;
  })()`);

  // Fire-and-forget channels: refused means the state does not move.
  const sched0 = !!before.schedulerEnabled;
  restore.push(() => main.evaluate(`window.cockpit.schedulerEnable(${sched0})`));
  await pop.evaluate(`window.cockpit.schedulerEnable(${!sched0})`);
  await sleep(800);
  check('popout: schedulerEnable refused', (await state(main, '!!s.schedulerEnabled')) === sched0);

  const cloud0 = before.activeCloud;
  const otherCloud = (before.clouds || []).map((c) => c.id).find((id) => id !== cloud0);
  if (otherCloud) {
    await pop.evaluate(`window.cockpit.selectCloud(${JSON.stringify(otherCloud)})`);
    await sleep(1500);
    check('popout: selectCloud refused', (await state(main, 's.activeCloud')) === cloud0);
  }
  const curProfile = before.profile && before.profile.id;
  // Edit profile from the popout: refused means the name does not change.
  if (curProfile) {
    const name0 = before.profile.name;
    await pop.evaluate(`window.cockpit.profileSave({ id: ${JSON.stringify(curProfile)}, name: "Smoke renamed", tenant: "", username: "" })`);
    await sleep(800);
    check('popout: profileSave refused', (await state(main, 's.profile && s.profile.name')) === name0);
  }
  const other = (before.profiles || []).find((p) => p.id !== curProfile);
  if (other) {
    await pop.evaluate(`window.cockpit.selectProfile(${JSON.stringify(other.id)})`);
    await sleep(1200);
    check('popout: selectProfile refused', (await state(main, 's.profile && s.profile.id')) === curProfile);
  }
  const portal = (before.catalog || []).find((p) => !p.isOpen && !p.needsTenant);
  if (portal) {
    const tabs0 = (before.openTabs || []).length;
    await pop.evaluate(`window.cockpit.openPortal(${JSON.stringify(portal.id)})`);
    await sleep(1500);
    check('popout: openPortal refused', (await state(main, '(s.openTabs || []).length')) === tabs0);
  }

  // The same channels still answer the main window. A brand-new data folder has
  // no profile workspace until a cloud is chosen (selectCloud creates the
  // default profile and its folder), so switching away and back from the main
  // window both proves selectCloud answers it and gives the file checks below
  // something to list.
  if (otherCloud) {
    await main.evaluate(`window.cockpit.selectCloud(${JSON.stringify(otherCloud)})`);
    await sleep(1500);
    check('main: selectCloud answers', (await state(main, 's.activeCloud')) === otherCloud);
    await main.evaluate(`window.cockpit.selectCloud(${JSON.stringify(cloud0)})`);
    await sleep(1500);
  }
  // A saved password goes through safeStorage's async API (src/secret-box.js,
  // src/vault.js): it is stored, reads back (no unreadable warning), never
  // reaches the vault file as plaintext, and a removal clears it.
  const pw = await state(main, 's.profile && { id: s.profile.id, name: s.profile.name, tenant: s.profile.tenant, username: s.profile.username }');
  if (pw && pw.id) {
    const plain = 'smoke-pw-' + Date.now();
    await main.evaluate(`window.cockpit.profileSave(${JSON.stringify({ ...pw, password: plain })})`);
    await sleep(1500);
    const saved = await state(main, 's.profile && { has: s.profile.hasPassword, unreadable: s.profile.passwordUnreadable }');
    let onDisk = '';
    try { onDisk = fs.readFileSync(path.join(ROOT, 'userData', 'flightdeck-vault.json'), 'utf8'); } catch { onDisk = ''; }
    // With no keyring (a Linux runner, see the New profile check above) the
    // vault refuses to keep it, and it must not reach the disk either.
    if (mustHaveVault) {
      check('main: a saved password is stored, readable, and encrypted on disk', !!(saved && saved.has && !saved.unreadable && onDisk.includes(pw.id) && !onDisk.includes(plain)), JSON.stringify(saved));
    } else {
      check('main: with no keyring, a password is not kept, on disk or off', !!(saved && !saved.has && !onDisk.includes(plain)), JSON.stringify(saved));
    }
    await main.evaluate(`window.cockpit.profileSave(${JSON.stringify({ ...pw, removePassword: true })})`);
    await sleep(1200);
    check('main: removing the password clears it', (await state(main, 's.profile && s.profile.hasPassword')) === false);
  }
  // The engine account channels (src/account-ipc.js), on this throwaway
  // data folder: add an account to the profile on screen, see it selected,
  // remove it, and see the profile moved back to the default.
  for (const kind of ['claude', 'codex']) {
    const pid = before.profile && before.profile.id;
    const added = await main.evaluate(`window.cockpit.${kind}Add('Smoke test', ${JSON.stringify(pid)})`);
    const made = added && Array.isArray(added.accounts) ? added.accounts.find((a) => a.name === 'Smoke test') : null;
    check(`main: ${kind}Add creates and selects an account`, !!made && added.active === made.id, JSON.stringify(added && { active: added.active, n: added.accounts && added.accounts.length }));
    if (made && kind === 'claude') {
      // Claude accounts can be renamed (3.7.0); a clash with another name is refused.
      const renamed = await main.evaluate(`window.cockpit.claudeRename(${JSON.stringify(made.id)}, 'Smoke renamed', ${JSON.stringify(pid)})`);
      check('main: claudeRename renames the account',
        renamed && !renamed.error && renamed.accounts.some((a) => a.id === made.id && a.name === 'Smoke renamed'), JSON.stringify(renamed && renamed.error));
      const clash = await main.evaluate(`window.cockpit.claudeRename(${JSON.stringify(made.id)}, 'default', ${JSON.stringify(pid)})`);
      check('main: claudeRename refuses a name another account has', !!(clash && clash.error), JSON.stringify(clash && clash.error));
      const def = (renamed && renamed.accounts || []).find((a) => a.id === 'default');
      check('main: the default Claude account can sign out', !!def && def.canSignOut === true && def.canRemove === false);
    }
    if (made) {
      const removed = await main.evaluate(`window.cockpit.${kind}Remove(${JSON.stringify(made.id)}, ${JSON.stringify(pid)})`);
      check(`main: ${kind}Remove removes it and moves the profile to the default`,
        removed && !removed.accounts.some((a) => a.id === made.id) && removed.active === 'default', JSON.stringify(removed && { active: removed.active, moved: removed.moved }));
    }
  }
  // Each workspace view from the main window: exactly one mode is on, and a
  // cloud segment turns them all off again (setActiveView in main.js).
  const modes = '[s.emailMode, s.playbookMode, s.ticketMode, s.dashboardMode].map(Boolean)';
  for (const [open, idx] of [['openMailboxes', 0], ['openPlaybookCenter', 1], ['openTicketCenter', 2], ['openDashboard', 3]]) {
    await main.evaluate(`window.cockpit.${open}()`);
    await sleep(1200);
    const on = await state(main, modes);
    check(`main: ${open} shows only its own view`, on.filter(Boolean).length === 1 && on[idx] === true, JSON.stringify(on));
  }
  await main.evaluate(`window.cockpit.selectCloud(${JSON.stringify(cloud0)})`);
  await sleep(1200);
  check('main: a cloud segment leaves every workspace view', (await state(main, modes)).every((m) => m === false));
  // Service health heads the GCC High home screen (src/service-health.js). This
  // throwaway profile is signed in to nothing, so the section says to sign in;
  // the commercial home screen has no section at all.
  const cloudNow = await state(main, 's.activeCloud');
  const shRead = `(() => { const b = document.getElementById('svc-health'); return b ? { shown: !b.hidden && !document.getElementById('welcome').hidden, text: b.textContent } : null; })()`;
  await main.evaluate(`window.cockpit.selectCloud('gcchigh')`);
  let sh = null;
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    sh = await main.evaluate(shRead);
    if (sh && sh.shown && /Sign in|could not be read/.test(sh.text)) break;
  }
  check('main: the GCC High home screen shows service health', !!(sh && sh.shown && /Microsoft 365 service health/.test(sh.text)), sh && sh.text.slice(0, 90));
  check('main: a signed-out profile is told to sign in, not shown a window', !!(sh && /Sign in to this profile/.test(sh.text)), sh && sh.text.slice(0, 140));
  await main.evaluate(`window.cockpit.selectCloud('commercial')`);
  await sleep(1200);
  // Measured, not read off the hidden flag: #svc-health's display: flex once
  // beat the attribute, so the flag said hidden while GCC High's section
  // stayed on the commercial home screen.
  check('main: the commercial home screen has no service health', await main.evaluate(`(() => { const b = document.getElementById('svc-health'); return b.hidden && b.getBoundingClientRect().height === 0; })()`));
  await main.evaluate(`window.cockpit.selectCloud(${JSON.stringify(cloudNow)})`);
  await sleep(1200);
  let mainRoots = [];
  for (let i = 0; i < 20 && !mainRoots.length; i++) {
    mainRoots = await main.evaluate('window.cockpit.fsRoots()');
    if (!mainRoots.length) await sleep(500);
  }
  // The rest change nothing: a path outside the project, ids that do not
  // exist, the current value.
  check('main: fsRoots answers', Array.isArray(mainRoots) && mainRoots.length > 0);
  const mainRead = await main.evaluate('window.cockpit.fsRead("C:/Windows/win.ini")');
  check('main: fsRead reaches the project check', !!(mainRead && mainRead.error === 'Outside the project.'));
  check('main: ticketUpdate passes the window check', !isMainOnly(await main.evaluate('window.cockpit.ticketUpdate("smoke-no-such-ticket", { priority: "low" }).catch((e) => ({ thrown: String(e) }))')));
  check('main: playbookKeepMine passes the window check', !isMainOnly(await main.evaluate('window.cockpit.playbookKeepMine("smoke/no-such-file.md")')));
  const drafting = await main.evaluate('window.cockpit.mailboxDrafting("smoke-no-such-mailbox", true)');
  check('main: mailboxDrafting reaches the mailbox check', !!(drafting && drafting.error === 'No such mailbox.'), JSON.stringify(drafting));
  const calRead = await main.evaluate('window.cockpit.calendarRead({ days: 99 })');
  check('main: calendarRead reaches the range check', !!(calRead && /1 to 14 days/.test(calRead.error || '')), JSON.stringify(calRead));
  check('main: calendarDraftId answers', typeof (await main.evaluate('window.cockpit.calendarDraftId()')) === 'string');
  // A favorite added and removed from the main window (src/settings-ipc.js),
  // on the cloud on screen, shows in the state and leaves again.
  const favCloud = await state(main, 's.activeCloud');
  const favAdded = await main.evaluate(`window.cockpit.favoritesAdd({ cloud: ${JSON.stringify(favCloud)}, name: "Smoke", url: "https://learn.microsoft.com/" })`);
  await sleep(500);
  check('main: favoritesAdd adds to the state', !!(favAdded && favAdded.ok) && (await state(main, `(s.favorites || []).some((f) => f.id === ${JSON.stringify(favAdded && favAdded.id)})`)), JSON.stringify(favAdded));
  if (favAdded && favAdded.ok) {
    const favRemoved = await main.evaluate(`window.cockpit.favoritesRemove({ cloud: ${JSON.stringify(favCloud)}, id: ${JSON.stringify(favAdded.id)} })`);
    await sleep(500);
    check('main: favoritesRemove removes it', !!(favRemoved && favRemoved.ok) && !(await state(main, `(s.favorites || []).some((f) => f.id === ${JSON.stringify(favAdded.id)})`)));
  }
  check('main: driftLatest answers', (await main.evaluate('window.cockpit.driftLatest().then((r) => r === null || typeof r === "object")')) === true);
  await main.evaluate(`window.cockpit.schedulerEnable(${sched0})`);
  await sleep(500);
  check('main: schedulerEnable accepted', (await state(main, '!!s.schedulerEnabled')) === sched0);

  // The file panel, through its toolbar button as a user opens it.
  await main.evaluate("document.getElementById('files-toggle').click()");
  restore.push(async () => { if (await main.evaluate('!document.getElementById("files").hidden')) await main.evaluate("document.getElementById('files-toggle').click()"); });
  await sleep(1500);
  const panel = await main.evaluate(`(() => { const el = document.getElementById('files'); const r = el.getBoundingClientRect(); return { shown: r.width > 0 && !el.hidden, rows: el.querySelectorAll('.tree-row').length }; })()`);
  check('main: file panel opens and lists the workspace', panel.shown && panel.rows > 0, JSON.stringify(panel));
  check('main: state reports the panel open', await state(main, '!!s.filesOpen'));
  // Naming a file for the assistant (src/project-files.js): outside the
  // project is refused; a file in the workspace is named through the row's
  // right-click menu and the form, listed, then forgotten again.
  const outsideName = await main.evaluate('window.cockpit.projectFilesAdd({ path: "C:/Windows/win.ini", name: "x" })');
  check('main: projectFilesAdd refuses a file outside the project', !!(outsideName && outsideName.error === 'Outside the project.'), JSON.stringify(outsideName));
  const wsRoot = mainRoots[0] && mainRoots[0].path;
  const smokeFile = wsRoot ? path.join(wsRoot, 'smoke-named-file.txt') : null;
  if (smokeFile) {
    fs.writeFileSync(smokeFile, 'smoke');
    restore.push(async () => { try { fs.rmSync(smokeFile); } catch {} });
    restore.push(async () => { await main.evaluate(`window.cockpit.projectFilesRemove(${JSON.stringify(smokeFile)})`); });
    // Reopen the panel so the tree lists the new file.
    await main.evaluate("document.getElementById('files-toggle').click()");
    await sleep(500);
    await main.evaluate("document.getElementById('files-toggle').click()");
    await sleep(1500);
    const menu = await main.evaluate(`(() => {
      const row = [...document.querySelectorAll('#file-tree .tree-row')].find((r) => r.title.endsWith('smoke-named-file.txt'));
      if (!row) return { row: false };
      const r = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 5 }));
      const m = document.getElementById('file-menu');
      return { row: true, items: m ? [...m.querySelectorAll('button')].map((b) => b.textContent) : [] };
    })()`);
    check('main: a file row\'s right-click offers Explorer and naming', menu.row && menu.items.join('|') === 'Show in Explorer|Name for the assistant...', JSON.stringify(menu));
    await main.evaluate("[...document.querySelectorAll('#file-menu button')].find((b) => b.textContent.startsWith('Name')).click()");
    await sleep(600);
    await main.evaluate(`(() => {
      const f = document.getElementById('name-file-form');
      const [n, note] = f.querySelectorAll('input');
      n.value = 'smoke tracker'; note.value = 'smoke test file';
      f.querySelector('.nf-save').click();
    })()`);
    await sleep(1000);
    const named = await main.evaluate(`(() => ({ form: !document.getElementById('name-file-form').hidden, rows: [...document.querySelectorAll('#named-files .nf-name')].map((x) => x.textContent) }))()`);
    check('main: the named file is listed above the tree', !named.form && named.rows.includes('smoke tracker'), JSON.stringify(named));
    console.log('screenshot:', await main.shot('03-files-named'));
    const forget = await main.evaluate("(() => { const x = [...document.querySelectorAll('#named-files .nf-x')].find((b) => /smoke tracker/.test(b.getAttribute('aria-label'))); if (x) x.click(); return !!x; })()");
    await sleep(1000);
    const after = await main.evaluate('window.cockpit.projectFiles()');
    check('main: forgetting the name removes it', forget && !after.some((f) => f.name === 'smoke tracker'), JSON.stringify(after));
  } else {
    check('main: a workspace root to name a file in', false, JSON.stringify(mainRoots));
  }
  console.log('screenshot:', await main.shot('03-files'));
  await main.evaluate("document.getElementById('files-toggle').click()");
  await sleep(600);
  await pop.evaluate('window.cockpit.filesPanel(true)');
  await sleep(800);
  check('popout: filesPanel refused', (await state(main, '!!s.filesOpen')) === false);

  // The Playbook Center library: sections start closed, a click opens one, a
  // search opens every section with a match. The open-section memory is put
  // back afterwards so the throwaway profile's state does not leak into a rerun.
  await main.evaluate("document.getElementById('playbook-toggle').click()");
  restore.push(async () => { if (await state(main, '!!s.playbookMode')) await main.evaluate("document.getElementById('playbook-toggle').click()"); });
  await sleep(1500);
  const pbc = await main.evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const list = document.getElementById('pbc-list');
    const search = document.getElementById('pbc-search');
    const saved = localStorage.getItem('pbcOpenSections');
    localStorage.removeItem('pbcOpenSections');
    search.value = ''; search.dispatchEvent(new Event('input'));
    const all = document.querySelector('#pbc-phase-filter .tk-filter-chip');
    if (all) all.click();
    await wait(200);
    const heads = list.querySelectorAll('.pbc-sec-head');
    const out = { heads: heads.length, closedRows: list.querySelectorAll('.pbc-row').length };
    const firstCat = [...heads].find((h) => !/suites/i.test(h.textContent));
    if (firstCat) firstCat.click();
    await wait(200);
    out.openedRows = list.querySelectorAll('.pbc-row').length;
    out.remembered = (localStorage.getItem('pbcOpenSections') || '').includes('cat:');
    search.value = 'example'; search.dispatchEvent(new Event('input'));
    await wait(300);
    out.searchRows = list.querySelectorAll('.pbc-row').length;
    out.searchClosedHeads = list.querySelectorAll('.pbc-sec-head:not(.open)').length;
    return out;
  })()`);
  check('main: playbook library starts with every section closed', pbc.heads > 1 && pbc.closedRows === 0, JSON.stringify(pbc));
  check('main: clicking a section opens it and is remembered', pbc.openedRows > 0 && pbc.remembered);
  check('main: a search opens every section with a match', pbc.searchRows > 0 && pbc.searchClosedHeads === 0);
  // Suite steps (the example build's example-step-* playbooks) are listed inside their
  // suite: absent from the categories with every cloud showing, back with the
  // switch ticked, and still found by a search. Every control is put back after.
  const steps = await main.evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const list = document.getElementById('pbc-list');
    const search = document.getElementById('pbc-search');
    const cloud = document.getElementById('pbc-cloud-chk');
    const box = document.getElementById('pbc-steps-chk');
    const savedSteps = localStorage.getItem('pbcShowSuiteSteps');
    const flip = async (el, v) => { if (el.checked !== v) { el.checked = v; el.dispatchEvent(new Event('change')); } await wait(200); };
    search.value = ''; search.dispatchEvent(new Event('input'));
    await flip(cloud, false); await flip(box, false);
    const deploy = [...document.querySelectorAll('#pbc-phase-filter .tk-filter-chip')].find((b) => /^deploy/.test(b.textContent));
    if (deploy) deploy.click();
    await wait(200);
    const out = { hiddenSteps: list.querySelectorAll('.pbc-step').length, note: /suite steps? (is|are) listed inside/.test(list.textContent) };
    await flip(box, true);
    out.shownSteps = list.querySelectorAll('.pbc-step').length;
    await flip(box, false);
    search.value = 'example-step'; search.dispatchEvent(new Event('input'));
    await wait(300);
    out.searchSteps = list.querySelectorAll('.pbc-step').length;
    search.value = ''; search.dispatchEvent(new Event('input'));
    document.querySelector('#pbc-phase-filter .tk-filter-chip').click();
    await flip(cloud, true);
    if (savedSteps === null) localStorage.removeItem('pbcShowSuiteSteps'); else localStorage.setItem('pbcShowSuiteSteps', savedSteps);
    return out;
  })()`);
  check('main: suite steps are left out of the categories, with a note', steps.hiddenSteps === 0 && steps.note, JSON.stringify(steps));
  check('main: Show suite steps lists them in the categories', steps.shownSteps > 0);
  check('main: a search still finds suite steps', steps.searchSteps > 0);
  // The assistant's Playbooks popover follows the same rule and switch. Drawn
  // by calling its renderer, so this needs no signed-in assistant.
  const popSteps = await main.evaluate(`(() => {
    const list = document.getElementById('pb-list');
    const box = document.getElementById('pbc-steps-chk');
    const saved = localStorage.getItem('pbcShowSuiteSteps');
    const flip = (v) => { if (box.checked !== v) { box.checked = v; box.dispatchEvent(new Event('change')); } };
    const stepRows = () => [...list.querySelectorAll('.pop-action')].filter((b) => / - step in /.test(b.textContent)).length;
    flip(false);
    renderPlaybookList('');
    const out = { hidden: stepRows(), note: !!list.querySelector('.pb-note') };
    renderPlaybookList('example-step');
    out.searched = stepRows();
    flip(true);
    renderPlaybookList('');
    out.switched = stepRows();
    flip(false);
    if (saved === null) localStorage.removeItem('pbcShowSuiteSteps'); else localStorage.setItem('pbcShowSuiteSteps', saved);
    list.textContent = '';
    return out;
  })()`);
  check('main: the Playbooks popover leaves suite steps out, with a note', popSteps.hidden === 0 && popSteps.note, JSON.stringify(popSteps));
  check('main: the Playbooks popover finds steps by search and by the switch', popSteps.searched > 0 && popSteps.switched > 0);
  console.log('screenshot:', await main.shot('04-playbooks-search'));
  await main.evaluate(`(() => { const s = document.getElementById('pbc-search'); s.value = ''; s.dispatchEvent(new Event('input')); })()`);
  await sleep(300);
  console.log('screenshot:', await main.shot('05-playbooks'));
  // The stage's pages end at the side panels instead of running under them.
  // The panels are fixed overlays; with the stage at full width a centred page
  // slid under the chat as soon as the window was narrower than a wide monitor.
  // Measured by showing both panels in this page only, so main's open state,
  // and with it the portal layout, is never touched; both are put back as found.
  const beside = await main.evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const asst = document.getElementById('assistant');
    const files = document.getElementById('files');
    const was = { asst: asst.hidden, files: files.hidden };
    asst.hidden = false; files.hidden = false;
    await wait(100);
    const s = document.getElementById('stage').getBoundingClientRect();
    const a = asst.getBoundingClientRect();
    const f = files.getBoundingClientRect();
    asst.hidden = was.asst; files.hidden = was.files;
    return { stageL: Math.round(s.left), stageR: Math.round(s.right), filesR: Math.round(f.right), asstL: Math.round(a.left) };
  })()`);
  check('main: the stage ends at the assistant and Files panels', beside.stageR <= beside.asstL + 1 && beside.stageL >= beside.filesR - 1, JSON.stringify(beside));
  // The two-pane layout (app.js applySplit). The wide state is forced here, by the
  // class the page's own resize observer sets, so this tests the pane logic
  // whatever size the window happens to have: with the list beside the item both
  // panes show, an empty item says so, a click opens the row and marks it, and
  // Back is hidden. The narrow layout is then checked as it was.
  const twoPane = await main.evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const vis = (el) => !!el && !el.hidden && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0;
    const $ = (id) => document.getElementById(id);
    const search = $('pbc-search');
    const wasWide = document.body.classList.contains('stage-wide');
    const out = {};
    try {
      document.body.classList.add('stage-wide');
      if (typeof closePlaybookDetail === 'function') closePlaybookDetail();
      applyPlaybookSplit();
      await wait(150);
      out.bothShown = vis($('pbc-browse')) && vis($('pbc-detail'));
      out.emptyShown = vis(document.querySelector('#pbc-detail .split-empty'));
      search.value = 'example'; search.dispatchEvent(new Event('input'));
      await wait(300);
      const row = document.querySelector('#pbc-list .pbc-row[data-id]');
      out.hasRow = !!row;
      if (row) {
        const id = row.dataset.id;
        row.click();
        await wait(700);
        out.titled = $('pbc-d-title').textContent.length > 0;
        const sel = document.querySelector('#pbc-list .pbc-row.selected');
        out.selected = !!sel && sel.dataset.id === id;
        out.listStays = vis($('pbc-browse'));
        out.emptyGone = !vis(document.querySelector('#pbc-detail .split-empty'));
        out.backHidden = getComputedStyle($('pbc-back')).display === 'none';
      }
      closePlaybookDetail();
      document.body.classList.remove('stage-wide');
      applyPlaybookSplit();
      out.narrowListOnly = vis($('pbc-browse')) && !vis($('pbc-detail'));
    } finally {
      search.value = ''; search.dispatchEvent(new Event('input'));
      document.body.classList.toggle('stage-wide', wasWide);
      applyPlaybookSplit();
    }
    return out;
  })()`);
  check('main: two-pane Playbook Center shows the list beside an empty item', twoPane.bothShown && twoPane.emptyShown, JSON.stringify(twoPane));
  check('main: two-pane Playbook Center opens a row beside the list, marked, with Back hidden', twoPane.hasRow && twoPane.titled && twoPane.selected && twoPane.listStays && twoPane.emptyGone && twoPane.backHidden, JSON.stringify(twoPane));
  check('main: narrow Playbook Center still shows the list alone', twoPane.narrowListOnly, JSON.stringify(twoPane));
  await main.evaluate("localStorage.removeItem('pbcOpenSections'); document.getElementById('playbook-toggle').click()");
  await sleep(800);

  // The profile quick switch (Ctrl+Shift+P): the palette opens in profiles mode with its own
  // label, lists profiles (or says there are none), and Ctrl+K still opens it in portals mode.
  // Nothing is chosen, so no profile is switched.
  const quick = await main.evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const $ = (id) => document.getElementById(id);
    const out = {};
    openPalette('profiles');
    await wait(200);
    out.profilesOpen = !$('palette-backdrop').hidden;
    out.profilesLabel = $('palette-input').placeholder;
    out.profilesRows = document.querySelectorAll('#palette-list .pal-item').length;
    out.profilesEmptyNote = !!document.querySelector('#palette-list .pal-empty');
    closePalette();
    openPalette();
    await wait(200);
    out.portalsLabel = $('palette-input').placeholder;
    out.portalsRows = document.querySelectorAll('#palette-list .pal-item').length;
    closePalette();
    out.closed = $('palette-backdrop').hidden;
    return out;
  })()`);
  check('main: the profile quick switch opens the palette in profiles mode', quick.profilesOpen && /profile/i.test(quick.profilesLabel) && (quick.profilesRows > 0 || quick.profilesEmptyNote), JSON.stringify(quick));
  check('main: Ctrl+K still opens the palette for portals', /portal/i.test(quick.portalsLabel) && quick.portalsRows > 0 && quick.closed, JSON.stringify(quick));

  // The long-conversation card (src/renderer/long-conversation.js), drawn on
  // the conversation on screen by setting its count, so no long record has to
  // be seeded. Nothing is sent and no conversation is started.
  const long = await main.evaluate(`(() => {
    const c = getConvo(activePid, activeEngine);
    const was = { n: c.msgCount, d: c.longDismissedAt };
    const input = document.getElementById('asst-input');
    const draft = input.value;
    input.value = '';
    c.msgCount = LONG_CONVERSATION_AT - 2; c.longDismissedAt = null;
    renderLongCard(activePid, activeEngine);
    const early = !!c.el.querySelector('.long-card');
    c.msgCount = LONG_CONVERSATION_AT;
    renderLongCard(activePid, activeEngine);
    const card = c.el.querySelector('.long-card');
    const out = { early, shown: !!card, last: !!card && c.el.lastElementChild === card,
      label: card ? card.querySelector('.ap-label').textContent : '', buttons: card ? card.querySelectorAll('button').length : 0 };
    if (card) {
      card.querySelector('.btn-primary').click();
      out.filled = input.value === WRAP_UP_PROMPT;
      card.querySelector('.btn-primary').click(); // the box has text now: refused, with a note
      out.kept = input.value === WRAP_UP_PROMPT && !card.querySelector('.limit-why').hidden;
      Array.from(card.querySelectorAll('button')).find((b) => b.textContent === 'Not now').click();
      out.dismissed = !c.el.querySelector('.long-card');
      renderLongCard(activePid, activeEngine);
      out.staysAway = !c.el.querySelector('.long-card');
    }
    input.value = draft;
    c.msgCount = was.n; c.longDismissedAt = was.d;
    return out;
  })()`);
  check('main: long-conversation card waits for the threshold', long.early === false, JSON.stringify(long));
  check('main: long-conversation card shows at the end of the log', long.shown && long.last && long.buttons === 3 && /about \d+ messages/.test(long.label), long.label);
  check('main: wrap-up fills an empty box only', long.filled === true && long.kept === true);
  check('main: Not now removes the card until the conversation grows', long.dismissed === true && long.staysAway === true);

  // Find in this conversation (the find bar in assistant-panel.js), on two
  // messages drawn into the conversation on screen and removed afterwards.
  // Nothing is sent or saved. In the popout, which is where the assistant is
  // on screen while the smoke runs (the main window's panel is hidden then).
  const found = await pop.evaluate(`(async () => {
    const c = getConvo(activePid, activeEngine);
    const before = c.el.children.length;
    const key = (target, k, extra) => target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...extra }));
    addMsg(activePid, 'user', 'Smoke: check the Zebra policy', activeEngine);
    addMsg(activePid, 'assistant', 'The **zebra** policy is on, and zebra rules apply.', activeEngine);
    const added = Array.from(c.el.children).slice(before);
    const texts = added.map((m) => m.querySelector('.bubble').innerHTML);
    if (document.activeElement) document.activeElement.blur(); // the keyboard nowhere in particular
    key(document, 'f', { ctrlKey: true });
    const input = document.getElementById('asst-find-input');
    const out = { opened: !document.getElementById('asst-find').hidden && document.activeElement === input };
    input.value = 'ZEBRA';
    runFind();
    out.marks = c.el.querySelectorAll('mark.find-hit').length;
    out.count = document.getElementById('asst-find-count').textContent;
    out.curLast = find.cur === find.hits.length - 1;
    key(input, 'Enter');
    out.stepped = find.cur === find.hits.length - 2 && c.el.querySelectorAll('mark.find-hit.cur').length === 1;
    // A phrase across formatting ("**zebra** policy") is one match, marked
    // in two pieces.
    input.value = 'zebra   policy';
    runFind();
    out.across = find.hits.length === 2 && find.hits.some((h) => h.length === 2);
    // A message added while the bar is open is counted too, without a keypress.
    addMsg(activePid, 'user', 'one more zebra policy', activeEngine);
    added.push(c.el.lastElementChild);
    texts.push(c.el.lastElementChild.querySelector('.bubble').innerHTML);
    await new Promise((res) => setTimeout(res, 700));
    out.refreshed = find.hits.length === 3 && document.getElementById('asst-find-count').textContent.endsWith('of 3');
    input.value = 'no such words';
    runFind();
    out.none = document.getElementById('asst-find-count').textContent;
    input.value = 'zebra';
    runFind();
    key(input, 'Escape');
    out.closed = document.getElementById('asst-find').hidden && !c.el.querySelector('mark.find-hit');
    out.restored = added.every((m, i) => m.querySelector('.bubble').innerHTML === texts[i]);
    for (const m of added) m.remove();
    $('asst-empty').hidden = c.el.children.length > 0;
    return out;
  })()`);
  check('popout: Ctrl+F opens the find bar', found.opened === true, JSON.stringify(found));
  check('popout: find marks every match, case-insensitive, newest first', found.marks === 3 && found.count === '3 of 3' && found.curLast, JSON.stringify(found));
  check('popout: Enter steps to the earlier match', found.stepped === true);
  check('popout: a phrase across bold text is one match', found.across === true, JSON.stringify(found));
  check('popout: a message added while find is open is counted', found.refreshed === true, JSON.stringify(found));
  check('popout: find says when nothing matches', found.none === 'No matches', found.none);
  check('popout: Escape closes find and puts the messages back as they were', found.closed === true && found.restored === true, JSON.stringify(found));

  // Search past conversations: the throwaway profile has no archives, so the
  // answer is empty, from both windows (the picker is part of the popout too),
  // and the picker says so rather than showing a stale list.
  const searchAsk = 'window.cockpit.assistantSearchConversations("smoke words", activePid, activeEngine)';
  const mainSearch = await main.evaluate(searchAsk);
  const popSearch = await pop.evaluate(searchAsk);
  check('main and popout: past-conversation search answers', !!mainSearch && Array.isArray(mainSearch.results) && !!popSearch && Array.isArray(popSearch.results), JSON.stringify({ mainSearch, popSearch }));
  await main.evaluate("document.getElementById('asst-history').click()");
  await sleep(400);
  await main.evaluate("(() => { const s = document.getElementById('hist-search'); s.value = 'smoke words'; s.dispatchEvent(new Event('input')); })()");
  await sleep(900);
  const picker = await main.evaluate(`(() => ({
    focused: document.activeElement === document.getElementById('hist-search'),
    head: document.getElementById('hist-head').textContent,
    status: document.getElementById('hist-status').textContent,
  }))()`);
  await main.evaluate("closeHistory()");
  check('main: the history picker searches from its box', picker.head === 'No matches' && /mentions "smoke words"/.test(picker.status), JSON.stringify(picker));

  // The suggested next message (renderSuggestion in assistant-panel.js), set
  // on the conversation on screen as a finished turn would set it. Nothing is
  // sent: Tab only fills the box, and the box is put back afterwards.
  const sugg = await main.evaluate(`(() => {
    const c = getConvo(activePid, activeEngine);
    const input = document.getElementById('asst-input');
    const draft = input.value;
    const base = input.placeholder;
    const tab = () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    input.value = 'typed';
    c.suggestion = 'check the sign-in logs';
    renderSuggestion();
    const out = { shown: input.placeholder.startsWith('check the sign-in logs') && input.classList.contains('suggested') };
    out.tabWithText = tab() === true && input.value === 'typed'; // not taken over typed words
    input.value = '';
    out.tabTaken = tab() === false && input.value === 'check the sign-in logs' && !c.suggestion;
    out.restored = input.placeholder === base && !input.classList.contains('suggested');
    c.suggestion = 'again';
    setBusy(activePid, true, activeEngine);
    out.runClears = !c.suggestion && input.placeholder === base;
    setBusy(activePid, false, activeEngine);
    input.value = draft;
    return out;
  })()`);
  check('main: a suggested next message shows in the empty box and Tab fills it', sugg.shown && sugg.tabWithText && sugg.tabTaken && sugg.restored, JSON.stringify(sugg));
  check('main: a run starting drops the suggestion', sugg.runClears === true, JSON.stringify(sugg));

  // A run in a profile that is not on screen shows in the profile switcher
  // (profileRunStatus in src/renderer/assistant-panel.js). Drawn in the page
  // with a stand-in profile and conversation, so nothing is sent, no run starts
  // and main is never asked; everything added is removed again.
  const runStatus = await main.evaluate(`(() => {
    const id = 'smoke-bg-profile';
    const profiles0 = state.profiles;
    state.profiles = (profiles0 || []).concat([{ id, name: 'Smoke background', tenant: 'contoso.onmicrosoft.com', username: '' }]);
    const c = getConvo(id, 'claude');
    const out = { onScreen: profileRunStatus(state.profile.id) };
    const rowText = () => { renderProfileList(); const r = document.querySelector('#profile-list .pp-item[data-id="' + id + '"]'); return r ? { text: r.textContent, attn: r.classList.contains('attn') } : null; };
    setBusy(id, true, 'claude');
    out.working = profileRunStatus(id);
    out.workingChip = document.getElementById('profile-chip').classList.contains('attn');
    profileRunRender();
    const badge = () => document.querySelector('#profile-chip .pc-run');
    out.workingBadge = badge() ? badge().textContent : null;
    out.workingTitle = /Assistant working in: Smoke background/.test(document.getElementById('profile-chip').title);
    out.workingChipAfterRender = document.getElementById('profile-chip').classList.contains('attn');
    const card = document.createElement('div');
    card.className = 'approval'; card.dataset.id = 'smoke-card';
    c.el.appendChild(card);
    out.approval = profileRunStatus(id);
    out.approvalRow = rowText();
    profileRunRender();
    out.approvalChip = document.getElementById('profile-chip').classList.contains('attn');
    out.approvalBadge = badge() ? badge().textContent : null;
    card.classList.add('resolved');
    setBusy(id, false, 'claude');
    c.lastEnd = 'done'; c.attention = true;
    out.done = profileRunStatus(id);
    out.doneRow = rowText();
    c.lastEnd = 'error';
    out.error = profileRunStatus(id);
    c.attention = false;
    out.cleared = profileRunStatus(id);
    c.el.remove(); convos.delete(convoKey(id, 'claude'));
    state.profiles = profiles0;
    profileRunRender();
    renderProfileList();
    out.chipAfter = document.getElementById('profile-chip').classList.contains('attn');
    out.badgeAfter = badge() ? badge().textContent : null;
    return out;
  })()`);
  check('main: the profile on screen has no background status', runStatus.onScreen === null, JSON.stringify(runStatus));
  check('main: a background run shows as working, without lighting the chip', runStatus.working === 'working' && runStatus.workingChip === false);
  check('main: a working run in another profile shows a quiet count on the chip, without lighting it', runStatus.workingBadge === '1' && runStatus.workingTitle === true && runStatus.workingChipAfterRender === false, JSON.stringify(runStatus));
  check('main: the count goes when the run needs an answer or ends', runStatus.approvalBadge === null && runStatus.badgeAfter === null, JSON.stringify(runStatus));
  check('main: a waiting card shows in the switcher and lights the chip', runStatus.approval === 'approval' && !!runStatus.approvalRow && runStatus.approvalRow.attn && /waiting for your approval/.test(runStatus.approvalRow.text) && runStatus.approvalChip === true);
  check('main: a run that ended unseen says finished or stopped, and clears once seen', runStatus.done === 'done' && /finished/.test((runStatus.doneRow || {}).text || '') && runStatus.error === 'error' && runStatus.cleared === null && runStatus.chipAfter === false);

  // AWS and Google Cloud (phase 1). Selecting the cloud makes its Default
  // profile, which has no tabs yet, so the welcome tiles show and no console
  // page is loaded. Last, because it leaves another cloud on screen.
  for (const cloud of ['aws', 'gcp']) {
    await main.evaluate(`window.cockpit.selectCloud(${JSON.stringify(cloud)})`);
    let s = null;
    for (const until = Date.now() + 10000; Date.now() < until; await sleep(250)) {
      s = await main.evaluate('window.cockpit.getState()');
      if (s && s.activeCloud === cloud && !s.dashboardMode && Array.isArray(s.catalog) && s.catalog.some((p) => p.id === cloud + '-console')) break;
    }
    const ui = await main.evaluate(`(() => {
      const seg = [...document.querySelectorAll('#cloud-rail .cloud-seg')].map((b) => b.textContent);
      openModal({ mode: 'new' });
      const gone = (id) => { const el = document.getElementById(id); return el.hidden && el.getBoundingClientRect().height === 0; };
      const out = { seg, label: document.getElementById('f-tenant-label').textContent, signinHidden: gone('f-signin-group'), eyebrow: document.getElementById('modal-eyebrow').textContent, awsFields: !gone('f-aws-group'), gcpFields: !gone('f-gcp-group') };
      closeModal();
      renderProfileSignIn();
      out.signin = document.getElementById('pp-signin').textContent;
      out.switchOff = document.getElementById('pp-switch').disabled && document.getElementById('pp-signout').disabled;
      out.switchText = document.getElementById('pp-switch').textContent;
      out.head = document.getElementById('pp-signin-head').textContent;
      // Visited after GCC High, whose service health must not follow it here.
      out.noHealth = gone('svc-health');
      return out;
    })()`);
    const catalog = (s && s.catalog) || [];
    console.log('screenshot:', await main.shot('07-' + cloud));
    check(`main: the ${cloud} cloud shows its console pages and no Microsoft portal`, s && s.activeCloud === cloud && catalog.some((p) => p.id === cloud + '-console') && !catalog.some((p) => p.id === 'azure-portal' || p.id === 'entra'), JSON.stringify({ active: s && s.activeCloud, n: catalog.length }));
    check(`main: the ${cloud} profile dialog asks for its own id and hides the Microsoft sign-in`, ui.seg.length === 4 && /Account name|Organization name/.test(ui.label) && ui.signinHidden === true, JSON.stringify(ui));
    // An AWS profile offers AWS sign-in instead (src/aws-sso.js); a fresh
    // Default profile has no Identity Center settings, so it says to add them
    // and its buttons are off.
    if (cloud === 'aws') {
      check('main: the aws profile menu offers AWS sign-in, not set up yet', /AWS sign-in/.test(ui.head) && /Not set up/.test(ui.signin) && /Sign in to AWS/.test(ui.switchText) && ui.switchOff === true && ui.awsFields === true, JSON.stringify(ui));
    } else {
      // Google Cloud signs in through gcloud (src/gcloud-signin.js); a fresh
      // Default profile has no project, so it says to add one, buttons off.
      check('main: the gcp profile menu offers Google Cloud sign-in, not set up yet', /Google Cloud sign-in/.test(ui.head) && /Not set up/.test(ui.signin) && /Sign in to Google Cloud/.test(ui.switchText) && ui.switchOff === true && ui.awsFields === false && ui.gcpFields === true, JSON.stringify(ui));
    }
    check(`main: the ${cloud} home screen has no Microsoft service health`, ui.noHealth === true && !/cloud cloud/i.test(ui.eyebrow), JSON.stringify({ noHealth: ui.noHealth, eyebrow: ui.eyebrow }));
  }
  return pop;
}

(async () => {
  if (await targets()) {
    console.error(`Port ${PORT} is already serving DevTools. Close whatever uses it, or set SMOKE_PORT.`);
    process.exit(2);
  }
  const exe = path.join(REPO, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  // Since Electron 42, npm install no longer downloads the binary; say how to
  // get it rather than fail on a spawn error.
  if (!fs.existsSync(exe)) {
    console.error('The Electron binary is not installed (' + exe + '). Run: npx install-electron --no');
    process.exit(2);
  }
  // VS Code (an Electron app) exports ELECTRON_RUN_AS_NODE to its terminals,
  // which would make electron run main.js as plain Node with no app object.
  const env = { ...process.env, FLIGHTDECK_DEV_ROOT: ROOT };
  delete env.ELECTRON_RUN_AS_NODE;
  const logFile = path.join(ROOT, 'main-process.log');
  const log = fs.openSync(logFile, 'w');
  const child = spawn(exe, ['.', `--remote-debugging-port=${PORT}`], { cwd: REPO, env, stdio: ['ignore', log, log] });
  let exited = null;
  child.on('exit', (code) => { exited = code; });

  let main = null;
  let pop = null;
  const restore = [];
  try {
    const mainTarget = await findPage(cdp.isMain, 45000);
    if (!mainTarget) throw new Error(`the main window never appeared (exit code ${exited}); see ${logFile}`);
    main = await attach(mainTarget, 'main');
    pop = await run(main, restore);
  } catch (err) {
    check('smoke run completed', false, err.message);
  } finally {
    for (const undo of restore.reverse()) { try { await undo(); } catch {} }
    await sleep(800);
    for (const page of [main, pop]) if (page) check(`${page.label}: no console errors or exceptions`, page.errors.length === 0, page.errors.slice(0, 5).join(' | '));
    for (const page of [main, pop]) if (page) page.close();
    try { child.kill(); } catch {}
    await sleep(2000);
    const failed = results.filter((r) => !r.pass).length;
    console.log(`\n${results.length - failed}/${results.length} checks passed`);
    if (failed || process.env.SMOKE_KEEP === '1') {
      console.log('Kept for inspection (screenshots, main-process.log): ' + ROOT);
    } else {
      for (let i = 0; i < 5; i++) {
        try { fs.rmSync(ROOT, { recursive: true, force: true }); break; } catch { await sleep(1000); }
      }
    }
    process.exit(failed ? 1 : 0);
  }
})();
