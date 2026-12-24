'use strict';
const {
  app,
  BrowserWindow,
  WebContentsView,
  ipcMain,
  Menu,
  session,
  shell,
  clipboard,
  dialog,
  screen,
  systemPreferences,
  Notification,
  crashReporter,
} = require('electron');
const path = require('path');
// An installed build refuses to start with Chromium's DevTools switches. The
// fuses turn off Node's --inspect (package.json build.electronFuses), but
// --remote-debugging-port and --remote-debugging-pipe are Chromium's and no
// fuse covers them: either would let another program read every portal
// session over CDP. There is deliberately no opt-in, since a variable or flag
// that allowed it would be open to the same program. Source runs keep them;
// the smoke tests drive `electron .` (see docs/DECISIONS.md, Electron fuses).
// Exits before the data folder is chosen, so a refused launch touches nothing.
if (app.isPackaged && (app.commandLine.hasSwitch('remote-debugging-port') || app.commandLine.hasSwitch('remote-debugging-pipe'))) {
  process.exit(1);
}
// Running from source (npm start / VS Code debug): keep this copy's data in its
// own folder so it never reads or writes the installed Flightdeck's profiles,
// vault, sign-in sessions or tokens, and so the two can run side by side (the
// single-instance lock below is keyed on this folder). Must run before
// anything touches userData.
//
// FLIGHTDECK_DEV_ROOT (source runs only, ignored by a packaged build) moves
// both the data folder and Documents under one throwaway folder. The smoke
// test (tests/smoke/app.smoke.js) uses it so a run starts from nothing and
// never reads or writes the developer's dev profiles, or the playbooks,
// tickets and workspaces under their real Documents (src/data-root.js).
if (!app.isPackaged) {
  const devRoot = process.env.FLIGHTDECK_DEV_ROOT;
  if (devRoot && path.isAbsolute(devRoot)) {
    app.setPath('userData', path.join(devRoot, 'userData'));
    app.setPath('documents', path.join(devRoot, 'Documents'));
  } else {
    app.setPath('userData', path.join(app.getPath('appData'), 'Flightdeck-Dev'));
  }
} else {
  // An installed build's data folder defaults to its product name, so the
  // rename to Microsoft Dev Console would have moved it to a new, empty
  // folder. Pinned to the folder the fork's builds have always used, so
  // profiles, sign-ins and the vault carry over. The same reason keeps
  // Documents\Flightdeck and the flightdeck-*.json file names.
  app.setPath('userData', path.join(app.getPath('appData'), 'Flightdeck Dev'));
}
// Crash dumps, kept on this machine only. A hard crash of any of the app's
// processes otherwise leaves no trace at all (see src/session-marker.js). The
// folder is pinned under userData so it follows the dev root and the installed
// copy's data folder, and set before start(), which reads it. uploadToServer is
// false and there is no submit URL: a dump can hold whatever was in memory -
// sign-in tokens, tenant data - so it never leaves the machine. Started as
// early as possible, so a crash during startup is caught too.
app.setPath('crashDumps', path.join(app.getPath('userData'), 'Crashpad'));
try { crashReporter.start({ uploadToServer: false }); } catch { /* diagnosis only; never block a launch */ }
const { unpackedPath, cmdConsoleLine } = require('./paths');
const { whichCommand, autoUpdateSupported, macMenuTemplate } = require('./platform');
const { consoleLaunch } = require('./terminal-launch');
const { CLOUDS, CATEGORY_ORDER, isGovCloud, portalsForCloud, findPortal, mediaHosts, trustedHosts, otherCloudOf, applyLocalPortals, builtinIds } = require('./portals');
const { portalForPopup, isPlainLink } = require('./popup-routing');
const { isOtherProviderCloud } = require('./clouds');
const cloudCliEnv = require('./cloud-cli-env');
const operatorStores = require('./operator-stores');
const { AwsSso, createFileStore: createAwsSsoStore } = require('./aws-sso');
const { writeFileAtomicSync } = require('./atomic-write');
const gcloudSignin = require('./gcloud-signin');
// One operator's private sites, read from the app-data folder and never from
// the packaged tree. Every entry is bound to one profile (src/local-portals.js).
const localPortals = require('./local-portals');
const { Store } = require('./store');
const { Vault } = require('./vault');
const { ensureWorkspace } = require('./workspace');
const { dataRootFor, otherDataRoots, moveFolders, migrateDataRoot } = require('./data-root');
const azureCli = require('./azure-cli');
// Which assistant account ids may name a folder under userData (src/account-dirs.js).
const accountDirs = require('./account-dirs');
const { GraphAuth, scopesFromToken } = require('./graph-auth');
const { GraphClient } = require('./graph-client');
const { mailboxAccessible, activeAccountOf, claudeAccountName, residencyRefusal } = require('./residency');
const silos = require('./silos'); // per-profile assistant settings
const profileMenu = require('./profile-menu'); // the profile menu's order and hidden rows, app-wide
const chatWidth = require('./chat-width'); // how wide the assistant's chat panel is drawn, app-wide
const favorites = require('./favorites'); // the operator's pinned pages, one list per cloud, never in the catalog
const terminals = require('./terminals'); // each profile's PowerShell and Bash terminals, in the panel under the blades
const customApis = require('./custom-apis');
// safeStorage through its async API (Electron 46 removes the sync one).
const { secretBox } = require('./secret-box');
const subtasks = require('./subtasks');
// Start, stop and status for a Custom API connection to a server on this
// computer. Connection ids whose script is running now, so one press is one run.
const localServer = require('./local-server');
const localServerRuns = new Set();
const limits = require('./limits'); // a spent allowance, told apart from a failure
const { mailboxAuthProfile, signInName, confirmSignIn, recordUpn } = require('./mailbox-auth');
// Who a connection is signed in as, what signing it out costs, and which 403s
// are a lost role rather than a missing consent (src/signin.js).
const signin = require('./signin');
const { fromWindow, samePage, fromAppFrame, lockNavigation, denyWindowOpen, createInflight } = require('./ipc-guards');
const calendar = require('./calendar');
// Calendar writes. This is the ONLY module allowed to load it: no agent may
// reach a write path, and tests/unit/invariants.test.js fails if any other file
// in src requires it.
const calendarWrite = require('./calendar-write');
const { PowerShellBridge } = require('./powershell');
const { Assistant } = require('./assistant');
const workingNotes = require('./notes'); // each profile's assistant working notes, and their editor
const taskTracker = require('./tasks'); // the operator's TASKS.md, on the Dashboard and to every agent
const { CodexMcpBridge } = require('./codex-mcp');
const { Playbooks, suiteSteps } = require('./playbooks');
const { Tickets } = require('./tickets');
const { Scheduler, runAgentVia } = require('./scheduler');
const baseline = require('./baseline');
const drift = require('./drift');
const { settleText, verifyCapture, isDrivableUrl, isDrivableFrameUrl, captureUrlAllowed, combineFrameTexts } = require('./capture');
const { makeShot, pointOnPage, keyEvent, SELECT_ALL, pointInFrame, frameIndex, frameChainOk } = require('./portal-pointer');
const { MAP_MAX, SUB_START, frameUsable, framesToMap, keepOwnRefs, subBudget, mainKeep, mergeFrameMaps, frameForRef, frameOnScreen, frameToScroll } = require('./portal-frames');
const pricing = require('./pricing');
const configbackup = require('./configbackup');
const autofill = require('./autofill');
// electron-updater loads when the first update check starts (after the window
// is up), not at startup, where it cost over 100 ms (src/lazy.js). A getter
// rather than a proxy: autoUpdater's methods use `this`.
const updater = require('./lazy').lazyValue(() => require('electron-updater').autoUpdater);
const { UpdateState, isNewer } = require('./updates');
// Installed for all users: updates arrive through Intune, never from here. See
// src/managed.js. Decided once, from the exe that is running.
const managed = require('./managed');
const MANAGED = managed.isManaged(process.execPath, process.env);
// What changed in each build, read from the CHANGELOG.md bundled in the
// installer. No network is needed for any of it; see src/changelog.js.
const changelog = require('./changelog');
const { placeWindow } = require('./geometry');
const { pickEvictions, protectedKeys, noteShown } = require('./viewreaper');
const { createDiagLog, createLayoutNoter, setDiagSink, diag, oneLine } = require('./diag-log');
const perfMetrics = require('./perf-metrics');
const { createSessionMarker, describePrevious, dumpsSince, dumpsToPrune } = require('./session-marker');
// Startup timing for flightdeck-perf.log (src/perf-metrics.js). Marked as the
// launch goes: every module above loaded, Electron ready, window made, page
// loaded, first state pushed.
const perfMarks = perfMetrics.createStartupMarks(() => performance.now());

// THE LAST LINE OF DEFENCE FOR THE MAIN PROCESS.
//
// Without these, an exception nothing caught showed Electron's own "A
// JavaScript error occurred in the main process" box - the full stack, file
// paths and all - and wrote nothing to flightdeck-errors.log, and a rejected
// promise nothing awaited went to a console a packaged build does not have.
// Either way the only trace an operator could send was a screenshot, or none.
//
// Both now go to the log through diag (held until main installs the sink, so
// a fault during startup is kept too), and the operator is told once per
// session, in fixed wording, that something went wrong and where it was
// written. The process keeps running, as it did under Electron's own box: the
// window and every profile's state are still there, and a restart is the
// operator's call.
let mainFaultNoticed = false;
function mainFault(kind, err) {
  const text = err && err.stack ? err.stack : String((err && err.message) || err);
  diag('main ' + kind + ': ' + oneLine(text, 4000));
  if (mainFaultNoticed) return;
  mainFaultNoticed = true;
  try {
    if (!app.isReady()) return;
    const parent = win && !win.isDestroyed() ? win : null;
    const opts = {
      type: 'error',
      title: 'Something went wrong',
      message: 'Part of the app hit an error it did not expect.',
      detail: 'It may keep working, but if something looks wrong, restart the app. The details are in flightdeck-errors.log in ' + app.getPath('userData') + '.',
    };
    (parent ? dialog.showMessageBox(parent, opts) : dialog.showMessageBox(opts)).catch(() => {});
  } catch { /* the log line above stands */ }
}
process.on('uncaughtException', (err) => mainFault('uncaught exception', err));
process.on('unhandledRejection', (reason) => mainFault('unhandled rejection', reason));

// ONE RULE FOR A HANDLER THAT THROWS.
//
// The convention for every ipcMain.handle channel: a refusal or a failure the
// handler expects is ANSWERED, as { error } or { ok: false, error } with a
// sentence for the operator. A throw is a fault. Before this, a fault reached
// the page as Electron's "Error invoking remote method '<channel>': Error:
// <raw message>", which pages showed as-is: file paths, store internals, and
// nothing in the log.
//
// Every handle channel is registered through this wrapper, here and in the
// *-ipc.js modules (they are handed this same ipcMain). A fault is logged with
// its stack, and the page still gets a REJECTION - every caller's control flow
// stays exactly as it was, so nothing that treated a rejection as failure now
// mistakes an answer for success - but its message is one plain line with any
// file path taken out.
function plainFault(err) {
  const raw = String((err && err.message) || err || 'unexpected error').split(/\r?\n/)[0];
  const cleaned = raw
    .replace(/[A-Za-z]:[\\/][^\s'",)]*/g, '(a file)')
    .replace(/(^|[\s'"(])\/(?:[^\s'",)/]+\/)+[^\s'",)]*/g, '$1(a file)')
    .slice(0, 300);
  return cleaned + ' (details are in flightdeck-errors.log)';
}
{
  const rawHandle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, fn) => rawHandle(channel, async (...args) => {
    try {
      return await fn(...args);
    } catch (err) {
      diag('ipc ' + channel + ' failed: ' + oneLine((err && err.stack) || err, 3000));
      // Deliberately a new error without `cause`: the page gets plainFault's
      // cleaned message, never the original's stack or paths.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(plainFault(err));
    }
  });
}
const { mapLimit } = require('./map-limit');
const { wireFilesIpc } = require('./files-ipc');
const { wireAccountIpc } = require('./account-ipc');
const { wireMailboxIpc } = require('./mailbox-ipc');
const { wirePlaybookIpc } = require('./playbook-ipc');
const { wireTicketIpc } = require('./ticket-ipc');
const { wireUpdatesIpc } = require('./updates-ipc');
const { wireProfileIpc } = require('./profile-ipc');
const { wireSettingsIpc } = require('./settings-ipc');
const { wireStageIpc, copyText: copyTextVia } = require('./stage-ipc');
// The context menus' copies, through the same Promise-safe helper as the stage's.
const copyText = (text) => copyTextVia(clipboard, text);
// The menus' "Open in browser" items, held to http and https (safeLink in
// src/terminals.js). A portal page writes its own links, and shell.openExternal
// hands any registered Windows protocol to the OS: a search-ms: or file: link
// opens Explorer on a remote share, which sends this PC's Windows sign-in to
// it, and an ms-word: link opens a remote document. The operator's click is
// not consent to that, because a link's text need not say where it goes.
// Anything else is dropped without a word; Copy link still offers it.
function openWebLink(url) {
  const href = terminals.safeLink(url);
  if (href) shell.openExternal(href).catch(() => {});
}
const { createTaskWatcher } = require('./task-watcher');
const { createServiceHealth, wireServiceHealthIpc } = require('./service-health');
const { FEED: RELEASE_FEED, readGhToken, feedWithToken, NO_TOKEN: RELEASE_NO_TOKEN } = require('./release-feed');
const { execFile, execFileSync, spawn } = require('child_process');
const fs = require('fs');
const { pathToFileURL } = require('url');
// Push-to-talk voice and the microphone policy. What main decides for them is
// in voice-ipc.js, which loads no Electron so it can be tested; main.js only
// wires it in.
const { VoiceEngine } = require('./voice-engine');
const {
  fromAnyWindow,
  mediaPermissionHandlers,
  createMicDenials,
  createMicAccess,
  PTT_RELEASED,
  talkKey,
  talkOff,
  talkBlur,
  dictatedMode,
  voiceView,
  setVoiceEnabled,
  warmVoice,
  transcribeVoice,
} = require('./voice-ipc');

// Must equal --banner-h in style.css exactly. They disagreed (94 vs 92), so the
// reserved strip and the painted banner were two pixels out of step.
const BANNER_H = 80;
// Must equal --bar-h in style.css AND titleBarOverlay.height: Windows reserves
// this strip for the caption, and the two disagreeing is a click offset.
const BAR_H = 44;

// The fork's own identity, equal to build.appId in package.json: the NSIS
// installer stamps that ID on the Start menu shortcut, and Windows groups the
// taskbar button and attributes toasts by it. Upstream's ID here made this
// copy share a taskbar group and notification identity with an installed
// upstream Flightdeck.
app.setAppUserModelId('com.llotdbtz.flightdeck.dev');

// AAD login heuristics can mistreat unknown embedded browsers - present as plain Chrome.
// Electron puts the app's own name and version in the agent, with the spaces
// taken out (MicrosoftDevConsole/3.7.0), which the regexes below would miss,
// so it is removed by its exact text as well; the old names stay for safety.
app.userAgentFallback = app.userAgentFallback
  .split(' ' + app.getName().split(' ').join('') + '/' + app.getVersion()).join('')
  .split(' ' + app.getName() + '/' + app.getVersion()).join('')
  .replace(/\sElectron\/\S+/i, '')
  .replace(/\sFlightdeck\/\S+/i, '')
  .replace(/\sflightdeck\/\S+/i, '');

// Chromium's Web Speech recognizer streams microphone audio to Google's speech
// service. Flightdeck's own page holds a microphone grant while voice input is
// on, and no permission handler can tell the Web Speech recognizer from the
// push-to-talk recorder: both arrive as the same 'media' request from the same
// file URL. So the recognizer is switched off outright, for every page in the
// app, and it has to be done here, before any renderer starts.
// UnprefixedSpeechRecognition removes SpeechRecognition and
// ScriptedSpeechRecognition removes webkitSpeechRecognition; speechSynthesis,
// which speaks through Windows on this PC, is untouched. Keep this the only
// switch of its kind: a second one would replace this list, not add to it.
// WebAuth is on the list for passkeys: it hides PublicKeyCredential in every
// frame, iframes included, so a sign-in page reads the app as unable to do
// passkeys. It does not stop a direct passkey request reaching Windows; the
// passkey preload does that (src/no-passkeys-preload.js, registered below).
app.commandLine.appendSwitch('disable-blink-features', 'ScriptedSpeechRecognition,UnprefixedSpeechRecognition,WebAuth');

// The microphone policy goes onto every session the moment it exists. Electron
// grants every permission to a session with no handler, so any session this
// missed - a portal partition, a sign-in window, a portal's popup - would let
// its pages open the microphone with nothing on screen. No session can exist
// before the app is ready, and this line runs while the module loads, before
// that. applyMediaPolicy is below, with the rest of the microphone code.
app.on('session-created', (ses) => {
  applyMediaPolicy(ses);
  applyNoPasskeys(ses);
});

// Passkeys are off in every session, for the same reason the microphone policy
// goes on every one: a portal partition, the browse partition, the Connect to
// Microsoft window and a portal's popups each load Microsoft's sign-in page,
// and any one that missed this would put Windows' passkey dialog over the app
// again. The preload exposes nothing to the page; see the file for why and how.
function applyNoPasskeys(ses) {
  try {
    ses.registerPreloadScript({ type: 'frame', id: 'no-passkeys', filePath: path.join(__dirname, 'no-passkeys-preload.js') });
  } catch (err) {
    // Already registered on this session, or this Electron cannot: either way
    // the session works as before, with passkeys on. Logged so it shows.
    try { appendDiag('passkey preload not registered: ' + oneLine((err && err.message) || err, 300)); } catch { /* logging must not raise */ }
  }
}

// A second launch hands itself to the first and leaves. It must EXIT here, not
// quit: app.quit() before 'ready' is asynchronous and 'ready' still fires, so
// the losing process used to run the whole startup body below against the live
// data (the store, the ticket repo, the first instance's voice engine) and
// flash a second window before it went. app.exit() before the main loop ends
// the process directly, and there is nothing of ours to clean up yet. The
// startup body also checks gotLock, so a change in quit timing cannot bring
// that back.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.exit(0);
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
}

let win = null;
let store = null;
let vault = null;

// The profile a call is about, resolved from an id.
//
// MODULE SCOPE ON PURPOSE. This used to be declared inside wireIpc(), and
// configOps in app.whenReady() closed over the name from a scope that never
// had it: config_snapshot, config_snapshots and config_diff each threw
// "profileFor is not defined" as soon as an agent called one. A ReferenceError
// from a read tool reads like a permission or consent problem, and an agent
// reported it as a blocked capability rather than a crash - so keep this
// reachable from every consumer rather than re-deriving it per closure.
//
// An unknown id falls back to the active profile rather than failing, so an
// older renderer that sends no id still gets an answer. That is for the page's
// own reads ONLY. It is never the answer for a path an agent's tools reach:
// those use profileById below.
const profileFor = (id) => (id && store.data.profiles.find((p) => p.id === id)) || store.activeProfile();
// The profile with exactly this id, or null - never the one on screen in its
// place. Every path an agent's tools reach resolves through this (the portal
// tools and the config snapshots). A run keeps going after its profile is
// deleted, and its tools look the id up again on every call: through the
// fallback above, config_snapshot read another tenant's configuration into
// that run and portal_click drove another tenant's signed-in portal, which a
// cloud switch could make a GCC High tenant. Module scope for the same reason
// as profileFor.
const profileById = (id) => silos.profileNamed(store, id);
let assistant = null;
// Profiles whose run main has accepted, from the moment startAssistantRun
// claims the profile until that run has reported how it ended (its release()).
// assistant.isBusy only answers once run() has registered the run, and that
// comes after the page lookup (up to 2.5 s) and after run()'s own set-up. Every
// guard that asks "is this profile busy" reads both, so a second send, a
// scheduler tick, a held resume or an engine switch cannot start a second run
// on the profile in that window.
const startingRuns = new Set();
const assistantBusy = (id) => !!assistant && (assistant.isBusy(id) || startingRuns.has(id));
let psBridge = null;
let graphAuth = null; // shared token broker (also used by the mailbox connections)
let graphClient = null; // shared Graph/mail client
let awsSso = null; // AWS Identity Center sign-in, per AWS profile (src/aws-sso.js)
let gcloud = null; // Google Cloud sign-in through gcloud, per Google Cloud profile (src/gcloud-signin.js)
// Where the Cloud SDK is, looked for once (status() asks on every state push,
// and the lookup walks PATH) and again each time the operator presses Sign in,
// so an SDK installed while the app runs is found.
let gcloudCommand;
function gcloudLocate(again = false) {
  // Off Windows a match must be a runnable file (a folder or a copy without the
  // execute bit is passed over); on Windows the .cmd and python.exe only need to exist.
  if (again || gcloudCommand === undefined) gcloudCommand = gcloudSignin.locate(process.env, process.platform === 'win32' ? fs.existsSync : gcloudSignin.executableCheck(fs));
  return gcloudCommand;
}
// This copy's folder under Documents for playbooks, tickets and workspaces
// (src/data-root.js), set at startup before anything uses it.
let DATA_ROOT = null;
let playbooks = null; // playbook catalog + on-disk repo (<DATA_ROOT>\Playbooks)
let tickets = null; // ticket repo (<DATA_ROOT>\Tickets)
// Why the ticket folder could not be created at startup, as a sentence for the
// board, or null. See Tickets.prepare.
let ticketRepoError = null;
let scheduler = null; // background ticket worker; off by default, see store.data.schedulerEnabled
const panel = { open: false, width: 400 }; // assistant panel dock (right side)
let asstWin = null; // the assistant popped out into its own window
let updateState = null; // what the banner chip reports; see src/updates.js
// Patch notes. patchNotesEntries is CHANGELOG.md parsed once; patchNotesCard is
// the first-open notice, computed once at startup and cleared the moment the
// operator has seen it. See the patch notes section below.
let patchNotesEntries = null;
let patchNotesCard = null;
let patchNotesFeed = null; // the releases feed: { at, entries }, at most one fetch in flight
let patchNotesFetch = null;
let voiceEngine = null; // local push-to-talk speech engine; see src/voice-engine.js
let pttLatch = PTT_RELEASED; // the main window's talk key; see talkKey in src/voice-ipc.js
// The chrome's real painted size, reported by the renderer. Seeded with the old
// constants so the first layout, before any report arrives, is what it always
// was. See viewBounds.
const chrome = { bannerH: BANNER_H, panelW: 0, filesW: 0, termH: 0 };
const filesPanel = { open: false, width: 320 }; // file explorer dock (left side)
// node-pty, loaded when the first terminal opens rather than at startup: most
// sessions never open one, and a broken install then costs the terminals only.
let ptyLib = null;
// Whether a terminal in the main window has the keyboard, as the page last
// said. While it does, the shell keeps its own line-editing keys (see
// leavesToTerminal in src/terminals.js and the main window's key hook).
let terminalFocused = false;
// Every profile's terminals (src/terminals.js). Output, an exit and an ending
// go to the main window alone, never to the popped-out assistant: that window
// renders agent-written text, and no terminal output is ever an agent's to see.
const profileTerminals = terminals.createTerminals({
  spawn: (file, args, opts) => loadPty().spawn(file, args, opts),
  // The environment the agent's own tools get for the profile: the operator's
  // own az login and ARM_* variables stripped, and the profile's isolated Azure
  // CLI folder set (or the empty one for a workspace). terminalEnv also drops
  // the operator's AZURE_* service principal and password variables and refuses
  // a profile whose Azure CLI folder could not be set. A profile with no tenant
  // gives its terminals their own folder rather than the agents' shared
  // azure-none. Without the assistant there is no such environment, and a
  // shell is refused rather than started as the operator's own az.
  env: (profile) => terminals.terminalEnv(assistant ? assistant._profileProcessEnv(profile) : null, {
    profile,
    ownAzureDir: (p) => terminals.ensureTerminalAzureDir(app.getPath('userData'), p.id),
    // Its AWS and gcloud folders likewise: the terminals' own, not the agent's.
    ownCloudDirs: (p) => {
      const dirs = cloudCliEnv.profileDirs(app.getPath('userData'), p.id, { terminal: true });
      if (!dirs) return null;
      try {
        fs.mkdirSync(dirs.aws, { recursive: true });
        fs.mkdirSync(dirs.gcloud, { recursive: true });
      } catch {
        return null;
      }
      return dirs;
    },
  }),
  isDir: (dir) => {
    try { return fs.statSync(dir).isDirectory(); } catch { return false; }
  },
  liveProfile: (id) => profileById(id),
  // Asked off the main thread: a PATH folder on a slow or gone drive must not
  // stall the window while the + menu is open.
  detect: () => (process.platform === 'win32' ? terminals.detectShells : terminals.detectShellsPosix)({
    env: process.env,
    exists: (file) => fs.promises.access(file).then(() => true, () => false),
    run: (file, args) => new Promise((resolve, reject) => {
      execFile(file, args, { encoding: 'buffer', timeout: 5000, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
    }),
  }),
  onData: (id, seq, data) => sendTerminal(terminals.EVENTS.data, { id, seq, data }),
  onExit: (id, exitCode) => {
    sendTerminal(terminals.EVENTS.exit, { id, exitCode });
    pushState();
  },
  onEnd: (ids, reason) => sendTerminal(terminals.EVENTS.ended, { ids, reason }),
});
// The operator's private sites that asked for their own top-bar button, after
// validation. Empty on any machine without the app-data file, which is why the
// markup carries no button of its own. See loadLocalPortals.
let localNav = [];
// Every local entry that passed validation, kept because the entries that
// carry an api block are also the operator's own applications: the token
// broker is told which resources exist, and each tenant agent is given the
// ones bound to ITS profile and no other. Empty on any machine without the
// app-data file, which is every machine but this operator's.
let localEntries = [];
// The accounting application in the operator's private config, and the profile
// it is bound to, whose sign-in carries every call Flightdeck makes to it on
// any profile's behalf. Null on every machine but this operator's, and then no
// time keeping control, measurement or review exists anywhere in the app.
function accountingHome() {
  const app = localPortals.allApiApps(localEntries).find((a) => a.kind === 'accounting');
  return app ? { app, profileId: app.profile } : null;
}
// Whether the private config holds the operator's support portal app. Tickets
// then carry and find support portal numbers (Assistant._portalTicketsText),
// and the Ticket Center shows them; on every other machine none of it exists.
function portalConfigured() {
  return localPortals.allApiApps(localEntries).some((a) => a.kind === 'portal');
}
// The profiles the accounting app is bound to: the scheduled accountant's.
// The tenant profiles in a Microsoft cloud. The background jobs that read a
// tenant through Graph (the drift sweep, the Message Center sweep) and the
// accounting schedule, whose application tokens come from the same Microsoft
// sign-in, walk these and never an AWS or Google Cloud profile: graph-auth
// refuses those, and such a profile would only show up as "not signed in" in
// every report.
function microsoftTenantProfiles() {
  return store.data.profiles.filter((p) => !p.kind && !isOtherProviderCloud(p.cloud));
}

function accountingAppProfileIds() {
  return microsoftTenantProfiles()
    .filter((p) => localPortals.apiApps(localEntries, p.id).some((a) => a.kind === 'accounting'))
    .map((p) => p.id);
}
// The profiles whose Edit profile dialog has time keeping switched on. The
// Ticket Center shows billing and time only on these profiles' tickets.
function timekeepingProfileIds() {
  if (!accountingHome()) return [];
  return store.data.profiles.filter((p) => !p.kind && p.timekeeping === true).map((p) => p.id);
}
const views = new Map(); // key: profileId:portalId -> {view, profileId, portalId, title, url, loading, error, manualFill}

const tabKey = (profileId, portalId) => `${profileId}:${portalId}`;

function partitionFor(profileId) {
  return `persist:profile-${profileId}`;
}

// General web browsing per profile uses a SEPARATE persistent partition, so
// sites visited there can never read the Microsoft admin session cookies.
function browsePartitionFor(profileId) {
  return `persist:browse-${profileId}`;
}

function cloudName(cloudId) {
  return CLOUDS.find((c) => c.id === cloudId)?.name || cloudId;
}

// Azure CLI uses one config directory by default, which is unsafe for a console
// that can hold several customer tenants at once. Every profile gets a private
// directory and Terraform is given only that directory, never the operator's
// ambient `%USERPROFILE%\\.azure` session.
function azureProfileConfig(profile) {
  const config = azureCli.config(profile, app.getPath('userData'));
  if (!config) return null;
  fs.mkdirSync(config.dir, { recursive: true });
  return config;
}

function azureAccount(profile) {
  const config = azureProfileConfig(profile);
  if (!config) return Promise.resolve({ error: 'This profile cannot use Azure CLI authentication.' });
  const command = azureCli.command();
  return new Promise((resolve) => {
    execFile(command.file, [...command.args, 'account', 'show', '--output', 'json'], {
      env: { ...process.env, ...config.env }, windowsHide: true, timeout: 30 * 1000, maxBuffer: 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) return resolve({ error: (stderr || err.message || 'Azure CLI is not signed in.').trim() });
      try { return resolve({ account: JSON.parse(stdout) }); }
      catch { return resolve({ error: 'Azure CLI returned an unreadable account record.' }); }
    });
  });
}

function azureStorageToken(profile) {
  const config = azureProfileConfig(profile);
  if (!config) return Promise.resolve({ error: 'This profile cannot use Azure CLI authentication.' });
  const command = azureCli.command();
  return new Promise((resolve) => {
    execFile(command.file, [...command.args, 'account', 'get-access-token', '--resource', azureCli.STORAGE_RESOURCE, '--output', 'json'], {
      env: { ...process.env, ...config.env }, windowsHide: true, timeout: 60 * 1000, maxBuffer: 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) return resolve({ error: (stderr || err.message || 'Azure CLI could not acquire an Azure Storage token.').trim() });
      try {
        const token = JSON.parse(stdout);
        return resolve(token && (token.expiresOn || token.expires_on) ? { ok: true } : { error: 'Azure CLI returned an unreadable Azure Storage token.' });
      } catch { return resolve({ error: 'Azure CLI returned an unreadable Azure Storage token.' }); }
    });
  });
}

// ---- Which Azure sign-in expired, before something fails because of it ------
// Flightdeck holds two credentials that both look like "Azure": the portal tab's
// browser session, and this profile's isolated Azure CLI home. Only the second
// one reaches Terraform, container builds and shell commands, and a client
// tenant's Conditional Access sign-in frequency kills it every 12 hours. Nothing
// used to say which had gone stale, so the operator signed in to the portal and
// nothing changed. Now the profile carries its CLI sign-in state on screen.
//
// Everything here is best effort and non-blocking. A render NEVER waits for az:
// serializeState reads the cache, and a probe that lands later pushes state
// again. A probe that cannot run leaves the state "unknown", which reads as
// unknown and blocks nothing.
const azureSignInCache = new Map(); // profileId -> { at, signIn, pending }
const AZURE_SIGNIN_PROBE_MS = 25 * 1000;
const AZURE_SIGNIN_SWITCH_FLOOR_MS = 30 * 1000;
let azureSignInShown = null;

// The same checks the Sign in tenant CLI console makes right after a sign-in
// (azure-cli.js signInProbes): a Graph token for every tenant profile, which is
// what proves the tenant sign-in, and a Storage token as a separate answer once
// an Azure target is bound. azureProfileConfig is deliberately NOT used: it
// creates the directory, and "there is no directory yet" is one of the things
// this has to be able to report.
function azureSignInProbe(profile) {
  let config = null;
  try { config = azureCli.config(profile, app.getPath('userData')); } catch { config = null; }
  if (!config) return Promise.resolve(azureCli.signInState({ unsupported: true }));
  let hasDir = false;
  try { hasDir = fs.statSync(config.dir).isDirectory(); } catch { hasDir = false; }
  if (!hasDir) return Promise.resolve(azureCli.signInState({ missingConfigDir: true }));
  const command = azureCli.command();
  // One resource after the other, never both at once: two az processes on one
  // profile share its MSAL token cache and contend for the lock on it, and
  // this runs in the background, where a second longer costs nothing.
  return (async () => {
    const results = {};
    for (const probe of azureCli.signInProbes(profile)) results[probe.key] = await azureTokenProbe(command, config, probe.resource);
    return azureCli.signInCheck(results);
  })();
}

// One `az account get-access-token` run, as the raw outcome signInState reads.
function azureTokenProbe(command, config, resource) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (raw) => { if (!settled) { settled = true; resolve(raw); } };
    let child = null;
    try {
      child = execFile(
        command.file,
        [...command.args, 'account', 'get-access-token', '--resource', resource, '--output', 'json'],
        { env: { ...process.env, ...config.env }, windowsHide: true, timeout: AZURE_SIGNIN_PROBE_MS, maxBuffer: 1024 * 1024 },
        (err, stdout, stderr) => {
          if (!err) return done({ stdout: String(stdout || '') });
          if (err.code === 'ENOENT') return done({ missingCli: true, failed: true, error: err.message });
          done({
            failed: true,
            timedOut: !!err.killed || err.signal === 'SIGTERM',
            stdout: String(stdout || ''), stderr: String(stderr || ''), error: err.message,
          });
        }
      );
    } catch (err) {
      return done({ missingCli: err && err.code === 'ENOENT', failed: true, error: err && err.message });
    }
    child.once('error', (err) => done({ missingCli: err && err.code === 'ENOENT', failed: true, error: err && err.message }));
  });
}

// Trusted for SIGN_IN_TTL_MS, and never past a token's own expiry instant: a
// cached "signed in until 10:49" stops being an answer at 10:49. That holds for
// the Storage answer a bound profile carries as much as for the Graph one.
function azureSignInFresh(rec, now) {
  if (!rec || !rec.signIn) return false;
  if (now - rec.at > azureCli.SIGN_IN_TTL_MS) return false;
  const lapsed = (s) => !!s && s.state === 'signed-in' && Number(s.expiresOn) > 0 && Number(s.expiresOn) <= now;
  return !lapsed(rec.signIn) && !lapsed(rec.signIn.storage);
}

function azureSignIn(profile, { quiet = false } = {}) {
  const id = profile && profile.id;
  if (!id || profile.kind || !azureCli.config(profile, app.getPath('userData'))) return null;
  const now = Date.now();
  // Profile switch: re-check, unless the answer was taken seconds ago, so that
  // flicking between two tenants does not spawn az on every click.
  if (azureSignInShown !== id) {
    azureSignInShown = id;
    const held = azureSignInCache.get(id);
    if (held && !held.pending && now - held.at > AZURE_SIGNIN_SWITCH_FLOOR_MS) azureSignInCache.delete(id);
  }
  // Sign-in prompts off: az is not run and there is no answer, but showing
  // this profile was still a switch, recorded above, so going back to the one
  // before re-checks it as any switch does.
  if (quiet) return null;
  const rec = azureSignInCache.get(id);
  if (rec && rec.pending) return rec.signIn;
  if (azureSignInFresh(rec, now)) return rec.signIn;
  const known = (rec && rec.signIn) || { state: 'checking' };
  const pending = azureSignInProbe(profile)
    .catch(() => azureCli.signInState({ failed: true, error: 'The Azure CLI sign-in check could not run.' }))
    .then((signIn) => {
      azureSignInCache.set(id, { at: Date.now(), signIn });
      try { pushState(); } catch { /* a state push must never break the check */ }
      return signIn;
    });
  azureSignInCache.set(id, { at: now, signIn: known, pending });
  return known;
}

// Called when a tool failed in a way that looks like this expiry, and after a
// sign-in or a target bind. Drops the cached answer so the next render re-probes.
function azureSignInStale(profile) {
  const id = typeof profile === 'string' ? profile : profile && profile.id;
  if (!id) return;
  const rec = azureSignInCache.get(id);
  if (rec && rec.pending) return;
  azureSignInCache.delete(id);
}

function azureProfileEnv(profile) {
  const config = azureProfileConfig(profile);
  return config ? { env: config.env, command: azureCli.command() } : null;
}

async function terraformAuth(profile) {
  const config = azureProfileConfig(profile);
  if (!config) return { error: 'This profile cannot use Azure CLI authentication.' };
  const current = await azureAccount(profile);
  if (current.error) return current;
  const checked = azureCli.verify(profile, current.account);
  if (!checked.ok) return { error: checked.error };
  const storage = await azureStorageToken(profile);
  if (storage.error) {
    azureSignInStale(profile);
    return { error: `The isolated Azure CLI session could not acquire a fresh Azure Storage token: ${storage.error} Use ${azureCli.SIGN_IN_CONTROL} for this profile and sign in again.` };
  }
  return {
    ok: true,
    env: {
      ...config.env,
      ARM_USE_CLI: 'true',
      ARM_USE_AZUREAD: 'true',
      ARM_TENANT_ID: checked.account.tenantId,
      ARM_SUBSCRIPTION_ID: checked.account.subscriptionId,
    },
    command: azureCli.command(),
    account: checked.account,
  };
}

function openAzureCli(profile) {
  const config = azureProfileConfig(profile);
  if (!config || profile.kind) return { error: 'Azure CLI authentication is available only for tenant profiles.' };
  // azure-cli.js builds the script: the tenant sign-in with no subscription
  // required, the Graph and Storage checks, and quoting that holds for every
  // quote character PowerShell reads, all testable without Electron.
  const script = azureCli.consoleScript(profile, config, azureCli.command());
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const launch = azureCli.windowsLaunch(encoded);
  if (!launch) return Promise.resolve({ error: 'Could not prepare the Azure CLI terminal command.' });
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(launch.file, launch.args, {
        env: { ...process.env, ...config.env },
        detached: false,
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (err) {
      resolve({ error: 'Could not open Azure CLI: ' + (err.message || String(err)) });
      return;
    }
    child.once('error', (err) => resolve({ error: 'Could not open Azure CLI: ' + (err.message || String(err)) }));
    child.once('close', (code) => {
      resolve(code === 0
        ? { ok: true }
        : { error: `Could not open Azure CLI: Windows console bootstrap exited with code ${code}.` });
    });
  });
}

async function captureAzureTarget(profile) {
  if (!profile || profile.kind) return { error: 'Azure targets can be bound only to tenant profiles.' };
  const current = await azureAccount(profile);
  if (current.error) return current;
  const checked = azureCli.validateProfileAccount(profile, current.account);
  if (checked.error) return checked;
  profile.azureTarget = checked.account;
  store.save();
  azureSignInStale(profile);
  pushState();
  return { ok: true, target: azureCli.view(profile).target };
}

// ---- Claude accounts (assistant login slots) ----
// Every account, the default included, is an isolated CLAUDE_CONFIG_DIR under
// app data holding its own .credentials.json, so switching accounts never
// crosses credentials, and nothing here signs the operator's own Claude Code
// in or out. Until 3.7.0 the default was ~/.claude itself, which is why it had
// no Sign out. The id often comes from the page, so only 'default' or a listed
// account's id names a folder (src/account-dirs.js); any other id gives null.
function claudeAccountDir(id) {
  return accountDirs.accountDir(app.getPath('userData'), 'claude', id, store.data.claudeAccounts);
}
function claudeSignedIn(id) {
  try {
    const dir = claudeAccountDir(id);
    return dir ? fs.existsSync(path.join(dir, '.credentials.json')) : false;
  } catch {
    return false;
  }
}
// The environment for ONE account, named by the run that uses it. There is no
// app-wide active account any more: each profile's silo names its own, and a
// run captures it at its start (src/silos.js runSettings). An id that is no
// longer listed was removed, and removing an account moved every silo that
// used it to the default, so the default is what that silo names now.
// CLAUDE_CONFIG_DIR is set either way, so a run never falls through to
// ~/.claude, nor to a CLAUDE_CONFIG_DIR this process inherited.
function claudeAccountEnv(id) {
  const dir = claudeAccountDir(id || 'default') || claudeAccountDir('default');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* the CLI makes its own config folder when it can */
  }
  return { CLAUDE_CONFIG_DIR: dir };
}
// The account list, with 'active' meaning the account of the silo the given
// profile uses (the active profile when none is named).
function claudeState(profile) {
  return {
    active: silos.accountOf(store, profile || store.activeProfile(), 'claude'),
    accounts: (store.data.claudeAccounts || []).map((a) => ({
      id: a.id,
      name: a.name,
      signedIn: claudeSignedIn(a.id),
      // Every account signs out, the default too. The default is the one that
      // cannot be removed, since profiles fall back to it.
      canSignOut: true,
      canRemove: a.id !== 'default',
    })),
  };
}
// macOS and Linux: a sign-in needs a person at a terminal, so it is started in
// one (src/terminal-launch.js picks it and builds the command). Windows has its
// own cmd.exe path above in each caller. extraEnv is only what the program needs
// beyond the usual environment, set in the command itself because a terminal
// emulator does not pass its parent's environment on.
function openSignInConsole(label, title, exe, args, extraEnv) {
  const has = (name) => {
    try { execFileSync(whichCommand(), [name], { stdio: 'ignore', timeout: 5000 }); return true; } catch { return false; }
  };
  const plan = consoleLaunch({ title, file: exe, args, env: extraEnv, has });
  if (!plan) {
    diag(label + ' sign-in: no terminal program was found to open it in');
    return;
  }
  spawn(plan.file, plan.args, { detached: true, stdio: 'ignore' })
    .on('error', (e) => diag(label + ' sign-in spawn failed:', e.message))
    .unref();
}
function signInClaude(id) {
  const dir = claudeAccountDir(id);
  // Only the default or a listed account names a folder, so any other id is
  // refused here, before anything is created.
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  // DISABLE_AUTOUPDATER: this console runs the Claude Code binary bundled with
  // the Agent SDK (detectClaudePath), and an interactive Claude Code updates
  // itself. Its updater renames the running binary to claude.exe.old.<time>
  // and installs the new version somewhere else, so the SDK's own copy was
  // gone after one sign-in and every assistant run then failed with "Claude
  // Code native binary not found". The bundled CLI is paired with the SDK and
  // must stay the version it shipped with (see bundledClaudePath).
  const env = { ...process.env, DISABLE_AUTOUPDATER: '1', CLAUDE_CONFIG_DIR: dir };
  // Open a console running claude; on first run in a fresh config dir it prompts
  // the OAuth login. The user completes it once, then closes the window. The
  // same binary the assistant runs, so an operator with no Claude Code of their
  // own can still sign in, and the sign-in is never done by a different version.
  const exe = detectClaudePath() || 'claude';
  try {
    if (process.platform === 'win32') {
      // One verbatim command line, for the reason given in signInCodex: node
      // would escape the quotes around a path with spaces in a way cmd.exe
      // does not read. cmdConsoleLine escapes what cmd would take as syntax in
      // the path (src/paths.js); a path it cannot put on a cmd line at all is
      // started directly, in a console of its own that closes when it exits.
      const line = cmdConsoleLine('Microsoft Dev Console - Claude sign in', exe);
      if (line) {
        spawn('cmd.exe', [line], {
          env,
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
          windowsVerbatimArguments: true,
        }).unref();
      } else {
        spawn(exe, [], { env, detached: true, stdio: 'ignore', windowsHide: false })
          .on('error', (e) => diag('claude sign-in spawn failed:', e.message))
          .unref();
      }
    } else {
      openSignInConsole('claude', 'Microsoft Dev Console - Claude sign in', exe, [], { DISABLE_AUTOUPDATER: '1', CLAUDE_CONFIG_DIR: dir });
    }
  } catch (e) {
    diag('claude sign-in spawn failed:', e.message);
  }
}

// ---- Codex accounts (assistant backup login slots) ----
// Codex reads config and auth from CODEX_HOME. Use app-owned dirs for every
// Codex account, including default, so embedded runs do not inherit unrelated
// global MCP servers or user config from ~/.codex. The id often comes from the
// page, so only 'default' or a listed account's id names a folder
// (src/account-dirs.js); any other id gives null.
function codexAccountDir(id) {
  return accountDirs.accountDir(app.getPath('userData'), 'codex', id, store.data.codexAccounts);
}
function codexSignedIn(id) {
  try {
    const dir = codexAccountDir(id);
    return dir ? fs.existsSync(path.join(dir, 'auth.json')) : false;
  } catch {
    return false;
  }
}
// An id that is no longer listed was removed, and removing an account moved
// every silo that used it to the default, so the default is what that silo
// names now. CODEX_HOME is set either way, so Codex never reads ~/.codex.
function codexAccountEnv(id) {
  const dir = codexAccountDir(id || 'default') || codexAccountDir('default');
  fs.mkdirSync(dir, { recursive: true });
  return { CODEX_HOME: dir };
}
function codexState(profile) {
  return {
    active: silos.accountOf(store, profile || store.activeProfile(), 'codex'),
    accounts: (store.data.codexAccounts || []).map((a) => ({
      id: a.id,
      name: a.name,
      signedIn: codexSignedIn(a.id),
      canSignOut: true,
      canRemove: a.id !== 'default',
    })),
  };
}

// A Custom API key, decrypted for the turn that uses it and kept nowhere else.
// Rejects when it does not decrypt; customApis.credentialsOf reports that as an
// unreadable key rather than a missing one. When Electron says the key was
// rotated, the same key is stored again under the new one, but only on the
// connection that still holds this exact ciphertext.
async function decryptCustomKey(encrypted) {
  const { value, reEncrypt } = await secretBox().decrypt(encrypted);
  if (reEncrypt) {
    secretBox().encrypt(value).then((fresh) => {
      const rec = customApis.ensure(store.data).find((x) => x.apiKey === encrypted);
      if (!rec) return;
      rec.apiKey = fresh;
      store.save();
    }).catch((err) => diag('custom api key re-encrypt failed:', (err && err.message) || err));
  }
  return value;
}
async function customApiKey(profile) {
  const key = silos.siloKey(store, profile || store.activeProfile());
  return customApis.credentials(store.data, key, decryptCustomKey);
}
// Everything a subtask worker can be, and what the assistant needs to run the ones
// this profile has turned on. See src/subtasks.js. A connection's key is decrypted
// here and goes no further than the turn that uses it.
function subtaskOptions() {
  return subtasks.options({ connections: customApis.ensure(store.data), claudeModels: subtasks.CLAUDE_MODELS });
}
function subtaskWorkersFor(profile) {
  const options = subtaskOptions();
  return subtasks.listOf(store, profile.id).map((id) => subtasks.resolve(id, options)).filter(Boolean).map((w) => {
    // The key is not decrypted here: this list also names the workers in the
    // tool's description and in the gate, which never need it. The run that
    // uses the worker loads it (subtask-run.js _subtaskTurn).
    if (w.kind === 'custom') return { ...w, customApi: null, loadCustomApi: () => customApis.credentialsById(store.data, w.connection, decryptCustomKey) };
    if (w.kind === 'codex') return { ...w, model: silos.get(store, profile).model.codex };
    return w;
  });
}
function customApiState(profile) {
  return customApis.state(store.data, silos.siloKey(store, profile || store.activeProfile()));
}
// THE CONTEXT WINDOW PROBE. A meter, never a gate.
//
// WHERE IT RUNS, and it matters: here in main, off two events - saving a
// connection, and a send on a connection that has not been probed within a day.
// Both call this WITHOUT AWAITING IT, so no turn ever waits on a model list.
// The turn in flight uses whatever is already cached, which on a brand new
// connection is nothing at all - the assumption, and today's behaviour exactly
// - and the answer lands in time for the next turn. A probe that fails, times
// out, 401s or returns nonsense records a zero, and zero means "assume", so a
// working connection cannot be made worse by it.
//
// THE KEY comes from customApiKey(), the same helper the send path already uses
// to decrypt through safeStorage, rather than from the store: one decryption
// path, one place that ever holds the plaintext. The probe puts it in an
// Authorization header and nothing else; it is never logged, echoed or stored.
const customApiProbing = new Set();
// Async because the key is decrypted asynchronously; callers still never await
// it, and it never rejects.
async function probeCustomApiWindow(profile, opts = {}) {
  let creds = null;
  try { creds = await customApiKey(profile); } catch { creds = null; }
  if (!creds || !creds.id || !creds.apiKey) return;
  if (!opts.force && !customApis.probeDue(creds)) return;
  // In flight per connection AND per settings. A connection re-saved with
  // another model or address while its first probe is still out gets a probe
  // of its own at once, rather than waiting on an answer about settings it no
  // longer has.
  const inFlight = creds.id + '\n' + creds.baseUrl + '\n' + creds.model;
  if (customApiProbing.has(inFlight)) return;
  customApiProbing.add(inFlight);
  const id = creds.id;
  Promise.resolve()
    .then(() => customApis.probeContextWindow(creds))
    .catch(() => 0)
    .then((window) => {
      // Recorded on EVERY outcome, including nothing found: the timestamp is
      // what stops a silent provider being asked again on every send. Only if
      // the connection still has the settings this probe asked about, though:
      // an answer for the old model is not written onto the new one.
      const changed = customApis.recordProbe(store.data, id, window, { baseUrl: creds.baseUrl, model: creds.model });
      store.save();
      if (changed) pushState();
    })
    .catch(() => {})
    .then(() => { customApiProbing.delete(inFlight); });
}
const CUSTOM_API_BUSY = 'Let the current assistant turn finish or stop it before changing Custom API connections.';
// The key is encrypted first, because safeStorage encrypts asynchronously and
// customApis.save is synchronous. A key the save then refuses (a bad address,
// say) is simply dropped; its ciphertext was never stored.
//
// The handler refuses a save while a turn runs, but a turn can start during
// the encrypt, so the profile and the busy check are asked again after it,
// with nothing awaited between them and the save.
async function saveCustomApi(profile, input) {
  const key = silos.siloKey(store, profile);
  const plain = customApis.keyText(input);
  let encrypted = '';
  if (plain) {
    try { encrypted = await secretBox().encrypt(plain); } catch (err) {
      return { ...customApiState(profile), error: (err && err.message) || 'Secure credential storage is unavailable on this PC.' };
    }
  }
  if (!silos.profileNamed(store, profile.id)) return { active: '', accounts: [], error: 'That profile no longer exists.' };
  if (assistant.isBusy(profile.id)) return { ...customApiState(profile), error: CUSTOM_API_BUSY };
  const saved = customApis.save(store.data, key, input, (text) => {
    if (text !== plain || !encrypted) throw new Error('Secure credential storage is unavailable on this PC.');
    return encrypted;
  });
  if (saved.error) return { ...customApiState(profile), error: saved.error };
  store.save();
  pushState();
  // Saved, so ask this provider what it can hold. Not awaited: the operator
  // gets their dialog back now, and the answer arrives on its own.
  probeCustomApiWindow(profile, { force: true });
  return customApiState(profile);
}
function signInCodex(id) {
  const dir = codexAccountDir(id);
  // Only the default or a listed account signs in, and no folder is created
  // for any other id.
  if (!dir) return;
  const env = { ...process.env, CODEX_HOME: dir };
  fs.mkdirSync(dir, { recursive: true });
  const exe = detectCodexPath() || 'codex';
  try {
    if (process.platform === 'win32') {
      // windowsVerbatimArguments and ONE hand-built command line, deliberately.
      // Passing ['/c','start',title,'cmd','/k',`"${exe}" login`] looks right and
      // cannot work: node quotes any argument containing spaces and escapes the
      // quotes already inside it as \" - a C-runtime convention that cmd.exe
      // does not understand. cmd then treats the whole "C:\...\codex.exe" WITH
      // its quotes as the program name and answers "is not recognized as an
      // internal or external command", naming a path that plainly exists.
      // Verbatim mode hands the line to cmd untouched, and the doubled outer
      // quotes around the /k command are cmd's own documented form for running
      // a quoted program with arguments. Those quotes do not cover the path in
      // cmd's first parse, so cmdConsoleLine escapes what it would take as
      // syntax there (src/paths.js); a path it cannot put on a cmd line at all
      // is started directly, in a console of its own that closes when it exits.
      const line = cmdConsoleLine('Microsoft Dev Console - Codex sign in', exe, ['login']);
      if (line) {
        spawn('cmd.exe', [line], {
          env,
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
          windowsVerbatimArguments: true,
        }).unref();
      } else {
        spawn(exe, ['login'], { env, detached: true, stdio: 'ignore', windowsHide: false })
          .on('error', (e) => diag('codex sign-in spawn failed:', e.message))
          .unref();
      }
    } else {
      openSignInConsole('codex', 'Microsoft Dev Console - Codex sign in', exe, ['login'], { CODEX_HOME: dir });
    }
  } catch (e) {
    diag('codex sign-in spawn failed:', e.message);
  }
}

// Create the on-disk workspace for a profile (best-effort, non-blocking).
function ensureProfileWorkspace(profile) {
  ensureWorkspace(profile, DATA_ROOT, cloudName(profile.cloud))
    .then(() => store.save())
    .catch((err) => diag('workspace init failed:', err.message));
}

// Give a profile its ticket project, the way it gets its workspace. A profile
// with no project has an agent holding ticket_create and nowhere to file, so
// this runs when a profile is created AND for every existing profile at
// startup. Idempotent, and keyed on profile id, so a rename does not mint a
// second one.
//
// The Playbook Center has no ticket tools and the Ticket Center is the hub that
// sees every spoke, so neither owns a project. Mailboxes does: ticket_from_email
// files into a project bound to that profile.
function ensureProfileProject(profile) {
  const owner = projectOwner(profile);
  if (!tickets || !owner) return;
  try {
    tickets.ensureProjectForProfile(owner);
  } catch (err) {
    diag('ticket project init failed:', err.message);
  }
}

// What a profile's project is keyed and named by, or null for a profile that
// owns none. Shared by the one-profile path above and the startup backfill,
// which hands every profile to the ticket store at once.
function projectOwner(profile) {
  if (!profile) return null;
  if (profile.kind && profile.kind !== 'email') return null;
  return { id: profile.id, name: profile.name, cloudLabel: profile.kind === 'email' ? '' : cloudName(profile.cloud) };
}

// ---------------------------------------------------------------- file explorer

// The explorer's roots, path checks, listing and preview live in
// src/files-ipc.js with its channels (wireFilesIpc in wireIpc below).

// SharePoint's hostname is built from the tenant's INITIAL onmicrosoft domain,
// which is frequently NOT the vanity domain an operator types into the profile.
// Substituting profile.tenant produced hosts like
// "https://entropex.io-admin.sharepoint.com" that resolve to nothing, which is
// why the SharePoint portal never opened. Ask the directory instead, and cache
// the answer on the profile with the tenant it was asked in, so this costs one
// call per sign-in tenant. A profile can move tenant (Switch account, or a
// follow of the portal session), and the host of the tenant it left must not
// go on opening: signin.recordTenantId drops the prefix on a move, and
// signin.cachedSpoPrefix refuses one resolved in another tenant.
async function resolveSpoPrefix(profile) {
  const cached = signin.cachedSpoPrefix(profile);
  if (cached) return cached;
  try {
    const askedIn = signin.tenantIdOf(profile.graphTenantId);
    const res = await graphClient.request(profile, 'GET', '/organization', { query: { $select: 'verifiedDomains' } });
    const org = res && res.ok && res.json && Array.isArray(res.json.value) ? res.json.value[0] : null;
    const domains = (org && org.verifiedDomains) || [];
    const initial =
      domains.find((d) => d.isInitial) ||
      domains.find((d) => /\.onmicrosoft\.(com|us)$/i.test(String(d.name || '')));
    const prefix = initial && String(initial.name || '').split('.')[0];
    if (!prefix) return null;
    // The request itself signs in when it has to, which records the tenant it
    // answered for. If that is not the tenant it was asked in, the profile moved
    // while it was in the air and the answer is for the tenant it left.
    const answeredIn = signin.tenantIdOf(profile.graphTenantId);
    if (askedIn && askedIn !== answeredIn) return null;
    profile.spoPrefix = prefix;
    if (answeredIn) profile.spoTenantId = answeredIn;
    else delete profile.spoTenantId;
    store.save();
    return prefix;
  } catch {
    return null; // stay on the documented redirect rather than guessing a host
  }
}

function resolvePortalUrl(portal, profile) {
  if (portal.urlTemplate) {
    // {spo} is the SharePoint host prefix, resolved from the directory. Falling
    // back to portal.url keeps Commercial on Microsoft's documented redirect,
    // which lands on the right tenant by itself.
    if (portal.urlTemplate.includes('{spo}')) {
      const spo = signin.cachedSpoPrefix(profile);
      return spo ? portal.urlTemplate.replace('{spo}', spo) : portal.url || null;
    }
    if (profile.tenant) return portal.urlTemplate.replace('{tenant}', profile.tenant.trim());
  }
  return portal.url || null;
}

// What a tab's portalId names: a catalog portal, or one of the cloud's
// favorites (src/favorites.js), which keep their own record and never enter
// PORTALS. Every path that resolves an open TAB comes through here. The agent's
// paths (listPortals, capturePortal, the prewarm and the voice jump) keep
// findPortal and portalsForCloud, so no tool lists, captures or jumps to a
// favorite.
//
// A favorite resolves only for a tenant profile of the cloud it is pinned in,
// the rule openPortalNew applies before it opens one. Here it holds for every
// tab path, so a favorite tab under the Dashboard, a Center or Mailboxes (a
// hand-edited store) is never selected, restored or reloaded into that
// workspace's partition: it does not resolve, and restoreProfileTabs drops it.
// The profile is the one whose tab is being resolved; without one, no favorite.
function portalFor(cloud, id, profile) {
  if (!favorites.isFavId(id)) return findPortal(cloud, id);
  if (!profile || profile.kind || profile.cloud !== cloud) return null;
  return favorites.asPortal(store, cloud, id);
}

// ---------------------------------------------------------------- state sync

// The playbook catalog and collections for the state push. playbooks.catalog()
// is memoized on a signature walk of the repo, but the walk itself stats every
// file, about 6 ms, and a portal navigation pushes state several times in a
// row. So the answer is reused for PB_STATE_MS. An operator action that
// changes the library (take shipped, revert a merge) clears it at once with
// playbooksChanged(); a file changed some other way, by the author agent or in
// an editor, shows on the first push after the window, within a second.
const PB_STATE_MS = 1000;
let pbStateMemo = null;
function playbookState() {
  if (!playbooks) return { catalog: [], collections: [] };
  const now = Date.now();
  if (pbStateMemo && now - pbStateMemo.at < PB_STATE_MS) return pbStateMemo;
  // One catalog read: collections() reuses its ids instead of repeating the
  // signature walk.
  const catalog = playbooks.catalog();
  const collections = playbooks.collections(new Set(catalog.flatMap((g) => g.items.map((i) => i.id))));
  pbStateMemo = { at: now, catalog, collections };
  return pbStateMemo;
}
function playbooksChanged() {
  pbStateMemo = null;
}

function serializeState() {
  const cloud = store.data.activeCloud;
  const profile = store.activeProfile();
  const emailMode = profile.kind === 'email';
  const playbookMode = profile.kind === 'playbook';
  const ticketMode = profile.kind === 'ticket';
  const dashboardMode = profile.kind === 'dashboard';
  const altMode = emailMode || playbookMode || ticketMode || dashboardMode;
  const tabsRec = normOpen(store.tabs(profile.id));
  const activeId = tabsRec.active; // tid
  const activeRec = activeId ? views.get(tabKey(profile.id, activeId)) : null;
  const activePortalId = activeRec ? activeRec.portalId : null;
  const openPortalIds = new Set(tabsRec.open.map((t) => t.portalId));
  const favTenantNames = altMode ? [] : tenantNamesOf(profile);

  // Catalog is per portal (drives the category dropdown and launch tiles).
  const catalog = portalsForCloud(cloud).map((p) => ({
    id: p.id,
    name: p.name,
    short: p.short || p.name,
    category: p.category,
    needsTenant: !!p.urlTemplate && !p.url,
    isOpen: openPortalIds.has(p.id),
    isActive: p.id === activePortalId,
  }));

  // Open tabs are per instance (drives the quick-switch chips). A portal open
  // more than once gets a 1-based instanceIndex so its chips read "Azure 1/2".
  const counts = new Map();
  for (const t of tabsRec.open) counts.set(t.portalId, (counts.get(t.portalId) || 0) + 1);
  const seen = new Map();
  const openTabs = tabsRec.open.map((t) => {
    const rec = views.get(tabKey(profile.id, t.tid));
    const portal = portalFor(cloud, t.portalId, profile);
    let instanceIndex = 0;
    if ((counts.get(t.portalId) || 0) > 1) {
      instanceIndex = (seen.get(t.portalId) || 0) + 1;
      seen.set(t.portalId, instanceIndex);
    }
    return {
      tid: t.tid,
      portalId: t.portalId,
      name: portal?.name || t.portalId,
      short: portal?.short || portal?.name || t.portalId,
      isActive: t.tid === activeId,
      loading: !!rec?.loading,
      hasError: !!rec?.error,
      instanceIndex,
      // The host Flightdeck refused this tab's microphone request, or null. A
      // web meeting or remote desktop that loses its microphone says nothing
      // itself, so the chip has to (contract K2).
      micBlocked: rec?.micBlocked || null,
    };
  });

  const pbState = playbookState();
  const pbCatalog = pbState.catalog;
  return {
    clouds: CLOUDS,
    activeCloud: cloud,
    vaultAvailable: vault ? vault.availableForScreen() : false,
    assistantOpen: panel.open,
    assistantPoppedOut: !!(asstWin && !asstWin.isDestroyed()),
    // The assistant settings of the profile on screen, held here so both
    // windows show the same ones and a run uses exactly what was shown. Every
    // tenant profile is its own silo; the Dashboard, the Centers and Mailboxes
    // share the workspace silo (src/silos.js). assistantSilos carries every
    // silo, keyed by silo, for anything that needs another profile's values.
    // assistantSeedPending asks the page, once, for what its localStorage held
    // before settings moved here.
    assistantSettings: { profileId: profile.id, ...silos.view(store, profile) },
    assistantSilos: Object.fromEntries(Object.keys(silos.ensure(store) || {}).map((k) => [k, silos.view(store, k)])),
    assistantSeedPending: store.data.profileAssistantSeed === 'pending',
    // How long Flightdeck may wait for an engine that reports a usage limit and
    // no reset time. Operator decision 5: a number they set, never one parsed
    // out of provider prose. Not per silo: it is a waiting policy, not an
    // engine, model, effort, mode or account.
    assistantLimitWaitMinutes: Number(store.data.assistantLimitWaitMinutes) || 0,
    // The one account the Dashboard, Mailboxes and calendar read mailboxes
    // under. The calendar follows THIS, not the shown profile's account, so
    // opening a tenant on another account never looks like an account switch.
    workspaceAccount: silos.accountOf(store, silos.WORKSPACE, 'claude'),
    filesOpen: filesPanel.open,
    claude: claudeState(profile),
    codex: codexState(profile),
    customApi: customApiState(profile),
    // A profile with sign-in prompts off is not probed, and its strip says
    // nothing about the CLI being signed out (see azure-cli.js view).
    azureCli: signin.promptsOff(profile)
      ? azureCli.view(profile, azureSignIn(profile, { quiet: true }), { quiet: true })
      : azureCli.view(profile, azureSignIn(profile)),
    emailMode,
    playbookMode,
    ticketMode,
    dashboardMode,
    // Which mailboxes could feed the Dashboard, so the pane can say "nothing is
    // switched on yet" rather than looking like an empty week.
    //
    // editState, canEdit and requiredAccountName are what the page may OFFER,
    // and why not, recomputed on every push so that switching Claude account
    // takes the create and edit dialogs away from a mailbox pinned to another
    // account at once. They never permit a write: calendar-write.js checks the
    // same things again on every request. See editView there.
    calendarMailboxes: (store.data.mailboxes || [])
      .filter((m) => m.calendar === true)
      .map((m) => ({
        id: m.id, org: m.org, email: m.email, cloud: m.cloud,
        ...calendarWrite.editView(m, store),
      })),
    // Only for the two views that draw them, the Ticket Center and the
    // Dashboard. Portal views push on every load, title and navigation event,
    // including hidden ones, and listing every ticket for a tenant screen that
    // never shows one was the costliest part of every push.
    ticketProjects: tickets && (ticketMode || dashboardMode) ? tickets.listProjects() : [],
    tickets: tickets && (ticketMode || dashboardMode) ? tickets.list({}) : [],
    // Why the ticket folder is missing, or null, so the board can say so
    // instead of looking like an empty repo.
    ticketRepoError,
    update: updateState ? updateState.snapshot() : null,
    // The first-open-after-an-update card, or null. Null the rest of the time,
    // and null for good once the operator has seen it, so this costs nothing on
    // the pushes that make up the other 99.9% of a session. The full history is
    // NOT here: it is 37KB of text and is asked for by the history view.
    patchNotes: patchNotesCard,
    // Push-to-talk voice (contract K2): the saved switch, the local engine's
    // state, and Windows' microphone privacy setting, asked only while voice is
    // on. See voiceView in voice-ipc.js.
    voice: voiceView({
      enabled: store.data.voiceEnabled,
      snapshot: voiceEngine ? voiceEngine.snapshot() : null,
      micAccess: () => micAccess.get(),
    }),
    schedulerEnabled: !!store.data.schedulerEnabled,
    schedulerLastRun: scheduler ? scheduler.lastRun : null,
    mailboxes: (store.data.mailboxes || []).map((m) => ({
      id: m.id, org: m.org, email: m.email, cloud: m.cloud, requiredAccount: m.requiredAccount || null,
      // The account this mailbox is checked against, so its row can name the
      // sign-in it holds without asking Graph on every push. A sign-in name, not
      // a secret, and the same one already shown as the address in most cases.
      upn: m.upn || '',
      drafting: m.drafting === true,
      calendar: m.calendar === true,
      // Missing on every mailbox connected before this switch existed, and
      // missing reads as off. Never on while Calendar itself is off.
      calendarEdit: m.calendar === true && m.calendarEdit === true,
    })),
    playbooks: pbCatalog,
    playbookCollections: pbState.collections,
    // Playbooks that are steps of a suite owning its members, listed inside
    // that suite rather than under their categories in the Library.
    playbookSuiteSteps: suiteSteps(pbState.collections),
    // Cloud-tenant profiles only. Kinded workspace profiles (Mailboxes, Playbook
    // Center) are cloud-independent and are reached from their banner buttons,
    // not the per-cloud switcher, so any profile with a kind is excluded here.
    profiles: store.data.profiles
      .filter((p) => p.cloud === cloud && !p.kind)
      // graphUpn is the account Flightdeck last confirmed this profile's
      // Microsoft token as, which is NOT username: username fills portal sign-in
      // pages and decides nothing about the token. Both are shown, so a profile
      // whose token is on another account says so instead of looking fine.
      // signInNotice is what the last session check found: the profile's portal
      // is signed in as another account, and Flightdeck either followed it or
      // could not because work is in flight. Null on every profile that agrees
      // with its own session, which is nearly always.
      .map((p) => ({ id: p.id, name: p.name, tenant: p.tenant || '', username: p.username || '', graphUpn: p.graphUpn || '', kind: p.kind || null, signInNotice: signInNotices.get(p.id) || null, autofillNotice: autofillNotices.get(p.id) || null })),
    // Cross-tenant view for the ticket board: every non-kinded profile across every
    // cloud, so a project owned by a profile in another cloud still gets a real
    // name instead of a raw profile id (the filtered `profiles` above only covers
    // the current cloud).
    ticketProfiles: store.data.profiles.filter((p) => !p.kind).map((p) => ({ id: p.id, name: p.name, cloud: p.cloud })),
    // Time keeping. Available only when the operator's private config holds an
    // accounting app, so a build without that file shows no control at all;
    // then on per profile, in Edit profile.
    accountingAvailable: !!accountingHome(),
    portalAvailable: portalConfigured(),
    accountingProfiles: timekeepingProfileIds(),
    // How the profile menu arranges `profiles` above: one order across every
    // cloud and the rows folded out of the normal list. A view preference of
    // the whole app, stored once, and read by that menu alone; a hidden profile
    // stays in `profiles`, `ticketProfiles` and everything else. Stale ids are
    // already dropped and new profiles already appended (src/profile-menu.js).
    profileMenu: profileMenu.view(store),
    // The terminals of the profile on screen, for the panel's tabs: ids and
    // titles, never output (src/terminals.js). Every other profile's terminals
    // keep running and are listed when that profile is on screen.
    terminals: profileTerminals.list(profile.id),
    // Whether the terminal panel is open, its height and whether its first-run
    // line was read: a view preference of the whole app, like profileMenu.
    terminalPanel: terminals.panelView(store),
    // How wide the chat panel is drawn: a view preference of the whole app too.
    assistantPanel: chatWidth.view(store),
    profile: {
      id: profile.id,
      name: profile.name,
      tenant: profile.tenant || '',
      timekeeping: profile.timekeeping === true,
      accountingClientId: profile.accountingClientId || null,
      accountingEngagementId: profile.accountingEngagementId || null,
      username: profile.username || '',
      graphUpn: profile.graphUpn || '',
      autofill: profile.autofill !== false,
      noSignInPrompts: profile.noSignInPrompts === true,
      hasPassword: !!vault?.hasPassword(profile.id),
      // A saved secret this build cannot decrypt. Surfaced so the UI can say so:
      // it is indistinguishable from a working one otherwise, and autofill just
      // quietly skips the password step.
      passwordUnreadable: !!vault?.unreadable(profile.id),
      workspace: profile.workspace || '',
      kind: profile.kind || null,
      signInNotice: signInNotices.get(profile.id) || null,
      // Autofill gave up on this profile's sign-in page. The operator has to
      // be told, because the alternative is a saved password that silently
      // stops working and a sign-in page that sits there doing nothing.
      autofillNotice: autofillNotices.get(profile.id) || null,
      // An AWS profile's Identity Center settings, which are not secret, and
      // where its sign-in stands. No token ever reaches the page.
      aws: profile.cloud === 'aws' && !profile.kind ? {
        startUrl: profile.awsStartUrl || '',
        region: profile.awsSsoRegion || '',
        accountId: profile.awsAccountId || '',
        roleName: profile.awsRoleName || '',
        signIn: awsSso ? awsSso.status(profile) : { state: 'signed-out' },
      } : null,
      // A Google Cloud profile's project and where its gcloud sign-in stands:
      // the signed-in account's address at most, never a token.
      gcp: profile.cloud === 'gcp' && !profile.kind ? {
        project: profile.gcpProject || '',
        signIn: gcloud ? gcloud.status(profile) : { state: 'signed-out' },
      } : null,
    },
    // The operator's private sites that carry their own top-bar button. Each
    // one is bound to a profile and is deliberately NOT in `catalog`: the
    // button is its only way in. Shown in every mode, because pressing one is
    // how the operator leaves a Center or the Dashboard for that profile.
    localNav: localNav.map((e) => ({
      id: e.id,
      name: e.name,
      short: e.short,
      profileId: e.profile,
      profileName: e.profileName,
      isActive: !altMode && e.profile === profile.id && e.id === activePortalId,
    })),
    catalog: altMode ? [] : catalog,
    // The operator's pinned pages in this cloud, for the Favorites button that
    // ends the category row, and its editor. Kept apart from `catalog`, so the
    // launch tiles, the command palette and a voice jump never offer one (see
    // src/favorites.js). null where the row is not drawn at all; an empty list
    // still draws the button, so the first favorite can be added.
    favorites: altMode ? null : favorites.view(store, cloud).map((f) => ({
      id: f.id,
      name: f.name,
      url: f.url,
      host: f.host,
      signedIn: f.signedIn,
      // The other cloud's name for a page of that cloud (pinned here on purpose,
      // and opened in the web browser session), for its row.
      otherCloud: favorites.cloudLabel(f),
      // The tenant a deep link names when it is not this profile's, for its row.
      otherTenant: favorites.otherTenant(f, favTenantNames),
      isOpen: openPortalIds.has(f.id),
      isActive: f.id === activePortalId,
    })),
    openTabs: altMode ? [] : openTabs,
    categoryOrder: CATEGORY_ORDER,
    activePortalId: altMode ? null : activePortalId || null,
    activeTid: altMode ? null : activeId || null,
    active: !altMode && activeRec
      ? {
          portalId: activeRec.portalId,
          name: portalFor(cloud, activeRec.portalId, profile)?.name || activeRec.portalId,
          url: activeRec.url || '',
          title: activeRec.title || '',
          loading: !!activeRec.loading,
          error: activeRec.error || null,
          isLogin: autofill.isLoginUrl(activeRec.url || '', profile.cloud),
          isBrowser: !!activeRec.browser,
          canGoBack: activeRec.view.webContents.navigationHistory.canGoBack(),
          canGoForward: activeRec.view.webContents.navigationHistory.canGoForward(),
        }
      : null,
  };
}

// The assistant can be popped out into its own window (the docked panel is only
// a quarter of the screen, which is cramped for long answers). Both windows run
// the same renderer, so anything the assistant view reacts to must reach both or
// the popout would silently stop updating.
function broadcast(channel, payload) {
  for (const w of [win, asstWin]) {
    if (w && !w.isDestroyed()) w.webContents.send(channel, payload);
  }
}

// A terminal's output, exit or ending, and the Ctrl+` toggle: to the main
// window only, unlike broadcast. The terminals are drawn there and nowhere
// else, and the popout renders agent-written text.
function sendTerminal(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// Ctrl+`, from the app page or a portal page. Opening the panel gives the
// keyboard to the app page first: pressed in a portal, the keys would
// otherwise go on to the portal's own view, whatever the page then focused.
// Whether this opens it is the page's last saved word (terminal-panel-set).
function toggleTerminalPanel() {
  if (!win || win.isDestroyed()) return;
  if (!terminals.panelView(store).open) win.webContents.focus();
  sendTerminal(terminals.EVENTS.toggle);
}

// node-pty from the unpacked copy beside app.asar (build.asarUnpack), never
// from inside the archive. Its native binaries cannot load from there, and it
// starts a worker thread and a helper process from its own folder by path, so
// every file it reaches must be a real file on disk. Required from the
// unpacked path, its own relative requires resolve there too. A no-op rewrite
// in development, where there is no archive. See src/paths.js. (Upstream's
// scripts/bundled-cli.js failed a build that lacked these files; this fork has
// no such check.)
function loadPty() {
  if (!ptyLib) ptyLib = require(unpackedPath(require.resolve('node-pty')));
  return ptyLib;
}

// A low-risk agreement belongs to the tenant profile and the conversation it
// was made in. Every route that changes either (the profile list, a cloud
// switch, a Claude account switch, add or removal) ends in a push, so each push
// hands the active profile to lowriskObserve. Opening the Dashboard, a Center
// or Mailboxes is not a profile switch there: those views are kinded profiles.
let pushStateFaultAt = 0;
function pushState() {
  try {
    const cur = store && assistant ? store.activeProfile() : null;
    if (cur && cur.id) assistant.lowriskObserve(cur);
  } catch (err) {
    // The push itself must go on, but this observer is what ends a low-risk
    // agreement when the operator leaves its profile, so a failure is logged:
    // an agreement that silently outlived its profile is the case to find.
    appendDiag('low-risk observe failed: ' + ((err && err.message) || err));
  }
  // The same routes end a phone link whose conversation or account moved.
  try { if (phone) phone.observe(); } catch {}
  // Nearly every listener, event and timer calls this, so one malformed
  // profile or tab record that makes serializeState throw would throw from all
  // of them at once and leave the page on the last state it was sent. That
  // push is skipped and logged instead, at most once a minute so a record that
  // stays bad cannot flood the log; the next push that serializes goes out.
  let s;
  try {
    s = serializeState();
  } catch (err) {
    const now = Date.now();
    if (now - pushStateFaultAt > 60000) {
      pushStateFaultAt = now;
      appendDiag('state push skipped: ' + oneLine((err && err.stack) || err, 2000));
    }
    return;
  }
  // Both windows, as broadcast does, except that the popout is never told
  // about the terminals: it draws none, and it renders agent-written text.
  if (win && !win.isDestroyed()) win.webContents.send('state', s);
  if (asstWin && !asstWin.isDestroyed()) asstWin.webContents.send('state', terminals.withoutTerminals(s));
}

// The folder watch behind the Dashboard's live tracker (src/task-watcher.js):
// it follows other writers, and comes back by itself after a watch fails.
const taskWatcher = createTaskWatcher({
  watch: (dir, listener) => fs.watch(dir, listener),
  configuredFile: () => taskTracker.configuredFile(store),
  onChange: () => { if (win && !win.isDestroyed()) win.webContents.send('tasks-changed'); },
  log: (line) => appendDiag(line),
});
function watchTaskTracker() {
  taskWatcher.arm();
}

// One diagnostics log beside the store, shared by renderer faults and layout
// changes. Trimmed from the FRONT once it passes the cap, so the newest lines -
// the ones matching whatever is being investigated - are the ones kept. Each
// line is a plain append and the trim runs only once the file reaches twice the
// cap: reading and rewriting the whole file for every line made a drag-resize
// cost a 256 KB read and write per step (src/diag-log.js).
let diagLog = null;
function appendDiag(line) {
  const stamped = new Date().toISOString() + ' ' + line;
  console.error(stamped);
  try {
    if (!diagLog) diagLog = createDiagLog(path.join(app.getPath('userData'), 'flightdeck-errors.log'), 262144);
    diagLog(stamped);
  } catch { /* logging a fault must never raise one */ }
}

// Whether the last session closed cleanly (src/session-marker.js). Only the
// instance holding the single-instance lock touches it: a second launch that
// hands itself over would otherwise read and replace the running one's marker.
let sessionMarker = null;
const KEEP_DUMPS = 20;

// The crash dumps Crashpad has written, as { name, path, mtimeMs }. Crashpad
// keeps them under reports\ on Windows; the whole folder is searched so a
// layout change does not hide them. Never throws.
function listCrashDumps() {
  const out = [];
  const walk = (dir, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 3) walk(p, depth + 1);
      else if (e.isFile() && /\.dmp$/i.test(e.name)) {
        try { out.push({ name: e.name, path: p, mtimeMs: fs.statSync(p).mtimeMs }); } catch {}
      }
    }
  };
  walk(app.getPath('crashDumps'), 0);
  return out;
}

// Logs how the previous session ended (when it did not close cleanly) and any
// crash dumps written since it started, prunes old dumps, then starts this
// session's marker. Runs once at startup, after the diagnostics sink exists.
function checkPreviousSession() {
  try {
    sessionMarker = createSessionMarker({ file: path.join(app.getPath('userData'), 'flightdeck-session.json'), version: app.getVersion() });
    const prev = sessionMarker.previous();
    const line = describePrevious(prev);
    if (line) appendDiag(line);
    const dumps = listCrashDumps();
    const fresh = dumpsSince(dumps, prev ? prev.startedAt : Date.now() - 24 * 60 * 60 * 1000);
    if (fresh.length) appendDiag(`crash reports: ${fresh.length} new since the previous session started, in ${app.getPath('crashDumps')}. They can hold sign-in tokens and tenant data: keep them on this machine.`);
    for (const d of dumpsToPrune(dumps, KEEP_DUMPS)) { try { fs.rmSync(d.path, { force: true }); } catch {} }
    sessionMarker.start();
  } catch (err) {
    appendDiag('session check failed: ' + oneLine((err && err.message) || err, 500));
  }
}

// The performance log: startup timing and periodic memory/CPU snapshots
// (src/perf-metrics.js). A file of its own, so a day of samples never pushes
// the error lines out of flightdeck-errors.log. Same front-trimmed appender.
let perfLog = null;
function appendPerf(lines) {
  const at = new Date().toISOString();
  try {
    if (!perfLog) perfLog = createDiagLog(path.join(app.getPath('userData'), 'flightdeck-perf.log'), 262144);
    for (const line of lines) perfLog(at + ' ' + line);
  } catch { /* a measurement must never raise a fault */ }
}

// Which page each renderer process draws, keyed by OS pid. Tabs are named by
// profile position and portal id only; a portal the operator added (local
// portals) is just "local portal", since its id may name a client. Never the
// profile name, tenant or URL: this log is meant to be shared.
function perfLabels() {
  const labels = new Map();
  const add = (wc, name) => {
    try {
      if (!wc || wc.isDestroyed()) return;
      const pid = wc.getOSProcessId();
      if (!pid) return;
      if (!labels.has(pid)) labels.set(pid, []);
      labels.get(pid).push(name);
    } catch { /* a page closing mid-sample is simply left out */ }
  };
  if (win && !win.isDestroyed()) add(win.webContents, 'app window');
  if (asstWin && !asstWin.isDestroyed()) add(asstWin.webContents, 'assistant popout');
  const builtin = new Set(Object.values(builtinIds()).flat());
  const order = store ? store.data.profiles.map((p) => p.id) : [];
  for (const rec of views.values()) {
    if (!rec.view) continue;
    const n = order.indexOf(rec.profileId) + 1;
    const portal = rec.browser ? 'browser' : builtin.has(rec.portalId) ? rec.portalId : 'local portal';
    add(rec.view.webContents, `tab: profile ${n || '?'} / ${portal}`);
  }
  return labels;
}

// The processes the app spawned (agents, PowerShell, terminals), which
// app.getAppMetrics does not include. One Win32_Process listing through
// PowerShell; resolves null rather than failing when it cannot be taken.
function listSpawnedProcesses() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(null);
    const cmd = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,PrivatePageCount | ConvertTo-Json -Compress';
    const child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd],
      { windowsHide: true, timeout: 20000, maxBuffer: 16 * 1024 * 1024 }, (err, out) => {
        if (err) return resolve(null);
        try { resolve({ rows: [].concat(JSON.parse(out)), self: child.pid }); } catch { resolve(null); }
      });
  });
}

// One snapshot to flightdeck-perf.log. Never throws and never awaited.
async function perfSnapshot() {
  try {
    const metrics = app.getAppMetrics();
    const eRows = perfMetrics.electronRows(metrics, perfLabels());
    const listed = await listSpawnedProcesses();
    const kids = listed
      ? perfMetrics.childRows(listed.rows, process.pid, new Set(metrics.map((m) => m.pid)), new Set([listed.self]))
      : null;
    // Tabs live now, and since the previous sample how many the reaper closed
    // and how many of those were opened again (each one a reload).
    const extra = `${views.size} portal tab${views.size === 1 ? '' : 's'} live, ` +
      `${reapStats.reaped} reclaimed, ${reapStats.reopened} reopened since last sample`;
    reapStats.reaped = 0;
    reapStats.reopened = 0;
    appendPerf(perfMetrics.snapshotLines(eRows, kids, extra));
  } catch (err) {
    appendPerf(['perf snapshot failed: ' + oneLine((err && err.message) || err, 500)]);
  }
}

// A store or vault write failed (see Store.flush). Called once per run of
// failures, so a disk that stays full raises one dialog, not one per change.
// Never awaited and never throws: it runs inside a flush.
function saveFailureNotice(what, reason) {
  appendDiag('save failure notice: ' + what + ' (' + reason + ')');
  try {
    if (!win || win.isDestroyed()) return;
    dialog.showMessageBox(win, {
      type: 'warning',
      title: 'Changes are not being saved',
      message: what + ' could not be saved to disk.',
      detail: 'Recent changes are kept only until the app closes. Free some disk space or close whatever is holding the file (a sync client or antivirus), then make the change again. Details are in flightdeck-errors.log in ' + app.getPath('userData') + '.',
    }).catch(() => { /* a closed window cannot show it; the log line stands */ });
  } catch { /* the log line above stands */ }
}

// ---------------------------------------------------------------- microphone and voice

// The app page, as the file URL that both of Flightdeck's windows load it from
// (win.loadFile and asstWin.loadFile). decideMedia compares a request's page
// against it, so only this page, and no other local file, is ever the app.
const APP_PAGE_URL = pathToFileURL(path.join(__dirname, 'renderer', 'index.html'));
// The Web browser tab's own start page, the one local file a portal view may
// navigate to (the web-contents-created handler below).
const BROWSER_START_URL = pathToFileURL(path.join(__dirname, 'renderer', 'browser-start.html')).href;
// The remote desktop web clients, the only other pages that may use the
// microphone. Taken from the catalog; see mediaHosts in portals.js.
const MIC_HOSTS = mediaHosts();
const mediaPolicySessions = new WeakSet();
const micDenials = createMicDenials();
// Windows' microphone setting as last shown to the page; voice-warm reads it
// again (contract K-MIC). See createMicAccess.
const micAccess = createMicAccess(() => systemPreferences.getMediaAccessStatus('microphone'));

// Whether an IPC event, or a page asking for a permission, belongs to one of
// Flightdeck's own two windows: the main window or the popped-out assistant.
function fromAppWindow(e) {
  return fromAnyWindow([win, asstWin], e);
}

// Installs the microphone policy on one session, once. Both handlers, always:
// a request handler alone still leaves permission checks answering yes. They
// also keep the clipboard, external apps and the location from pages off the
// catalog's hosts, and answer every other permission exactly as Electron would
// with none installed. What they decide is mediaPermissionHandlers in
// voice-ipc.js. trustedHosts is passed as the function, not its result: the
// default session gets this policy before loadLocalPortals runs, and the
// operator's own portals must count as soon as they join the catalog.
function applyMediaPolicy(ses) {
  if (!ses || mediaPolicySessions.has(ses)) return;
  mediaPolicySessions.add(ses);
  const handlers = mediaPermissionHandlers({
    isApp: (wc) => fromAppWindow({ sender: wc }),
    voiceEnabled: () => !!store && store.data.voiceEnabled === true,
    appPagePath: APP_PAGE_URL,
    allowHosts: MIC_HOSTS,
    trustedHosts,
    onDenied: noteMicDenied,
  });
  ses.setPermissionRequestHandler(handlers.request);
  ses.setPermissionCheckHandler(handlers.check);
}

// A page outside Flightdeck's own windows was refused the microphone. Marks
// the tab it belongs to and writes the diagnostics log, each once; see
// createMicDenials. host is a bare hostname, never a URL.
function noteMicDenied(wc, host) {
  let rec = null;
  for (const r of views.values()) {
    try {
      if (r.view.webContents === wc) {
        rec = r;
        break;
      }
    } catch { /* a view being torn down is not the one asking */ }
  }
  const what = micDenials.note(rec, host);
  if (what.log) appendDiag('media denied: ' + host);
  if (what.push) pushState();
}

// 'voice-ptt' goes to the main window only (contract K3). The popped-out
// assistant catches the talk key in its own page, so sending there too would
// start a second capture, or stop the first the moment it began.
function sendPtt(phase) {
  if (win && !win.isDestroyed()) win.webContents.send('voice-ptt', phase);
}

// 'voice-cue-hold' goes to the popped-out assistant only (contract K-CUE). It
// speaks the cues while the main window may be recording a spoken portal name,
// so it is told when the main window's talk key is held and when that ends.
// With no popout nothing is sent; the main window holds its own cues back.
function sendCueHold(on) {
  if (asstWin && !asstWin.isDestroyed()) asstWin.webContents.send('voice-cue-hold', on === true);
}

// Voice input was turned off: the hold in progress is cancelled, the latch is
// cleared, and the popout's cues are released. setVoiceEnabled calls this only
// for that cancel.
function cancelTalk() {
  const t = talkOff(pttLatch);
  pttLatch = t.latch;
  if (t.send) sendPtt(t.send);
  if (t.cueHold !== null) sendCueHold(t.cueHold);
}

// ---------------------------------------------------------------- updates

// This app is left open for days, and a check that fired only at launch meant
// an operator who never quits never learned an update existed.
// Hourly. Six hours meant an operator could sit a whole working day on a build
// that was already superseded, which for a tool that drives live tenants is the
// wrong default. The cost of the tick itself is one HTTPS request to the
// releases feed, and shouldCheck() below stops it stacking behind a slow feed
// or re-asking once a build is already downloaded.
const UPDATE_INTERVAL_MS = 60 * 60 * 1000;

// Whether this build has a release feed to check. electron-builder writes
// resources/app-update.yml only when package.json configures `publish`, which
// this copy now does: its own public GitHub releases (src/release-feed.js,
// published by scripts/release.js). runUpdateCheck sets the feed itself (with a
// token only for a private repository), so the file is the on switch here, not
// the source of the feed. A build without it (publish: null, or an unpackaged run) is
// treated as having no updates: no chip, no checks, rather than a chip that
// reads "Update check failed" every hour.
function hasUpdateFeed() {
  if (!app.isPackaged) return false;
  // Only where an update can install itself (src/platform.js): an unsigned Mac
  // build or a .deb would download one and fail to apply it.
  if (!autoUpdateSupported()) return false;
  try { return fs.existsSync(path.join(process.resourcesPath, 'app-update.yml')); } catch { return false; }
}

function startUpdates() {
  const supported = hasUpdateFeed();
  updateState = new UpdateState({ current: app.getVersion(), supported, managed: MANAGED });
  if (app.isPackaged && !supported && !MANAGED) appendDiag('updates: this build has no release feed (app-update.yml), so update checks are off');
  // autoUpdater does nothing in an unpackaged run. Saying so in the UI beats
  // reporting "up to date", which would be a lie, or reporting nothing, which
  // is how this went unnoticed across nine releases.
  //
  // A managed install stops here too, so nothing below ever runs: standard users
  // cannot write to Program Files, and the host's other users share this copy.
  if (MANAGED) appendDiag('updates: installed for all users, so updates are managed by the organization');
  if (!supported || MANAGED) return;

  const autoUpdater = updater();
  autoUpdater.autoDownload = true;
  // Kept on deliberately. The chip asks for a restart, but an operator who
  // ignores it still gets the update the next time they close the app.
  autoUpdater.autoInstallOnAppQuit = true;

  const push = () => { if (win && !win.isDestroyed()) pushState(); };
  // The error listener is REQUIRED: electron-updater emits 'error', and an
  // unhandled EventEmitter 'error' would take the main process down.
  // A transient failure is not worth a card. GitHub answers a check with a 504
  // often enough that the first one an operator ever saw was one, and the state
  // it left said the update path was broken when nothing was wrong with it. So
  // the first failure of a check is retried once, quietly, and only a second
  // failure reaches the operator. The full error goes to the log either way;
  // what reaches the screen is UpdateState's fixed wording, never the provider's
  // text, which carries response headers and cookies.
  autoUpdater.on('error', (err) => {
    const detail = (err && err.stack) || (err && err.message) || String(err);
    console.error('updater error:', detail);
    appendDiag('update check failed: ' + String((err && err.message) || err).split('\n')[0].slice(0, 300));
    if (updateRetry.armed) {
      updateRetry.armed = false;
      // Settle the state before waiting. Left at 'checking', shouldCheck()
      // would turn the retry away, and every hourly tick after it.
      updateState.retrying();
      push();
      updateRetry.timer = setTimeout(() => { updateRetry.timer = null; runUpdateCheck({ retry: true }); }, 20000);
      updateRetry.timer.unref?.();
      return; // nothing on screen yet: this may be a blip
    }
    updateState.failed(err);
    push();
  });
  autoUpdater.on('checking-for-update', () => { updateState.checking(); push(); });
  // The check got through, so disarm the quiet retry: an error after this is a
  // failed download, and that reaches the operator rather than freezing the chip
  // at "Downloading N%".
  autoUpdater.on('update-available', (info) => { updateRetry.armed = false; updateState.available(info || {}); push(); });
  autoUpdater.on('update-not-available', () => { updateRetry.armed = false; updateState.notAvailable(); push(); });
  autoUpdater.on('download-progress', (p) => { updateState.progress(p || {}); push(); });
  autoUpdater.on('update-downloaded', (info) => { updateState.downloaded(info || {}); push(); notifyUpdateReady(); });

  setTimeout(() => runUpdateCheck(), 4000);
  setInterval(() => runUpdateCheck(), UPDATE_INTERVAL_MS);
}

// Tell the operator a build is waiting, outside the app.
//
// The in-app chip only works on someone who is already looking at Flightdeck,
// and this app spends most of its life behind a browser or a terminal. So the
// moment a build is downloaded and installable, raise one desktop notification.
//
// Fired on DOWNLOADED rather than AVAILABLE on purpose: available means "we
// found one and started fetching it", which the operator can do nothing with,
// and would mean two interruptions per release. Downloaded is the first moment
// there is an action to offer. autoDownload is on, so the gap between the two
// is a download, not a decision.
//
// Never throws. A notification that cannot be shown is a missing convenience;
// an exception on the updater's event path would take the update flow with it.
function notifyUpdateReady() {
  const version = updateState && updateState.takeNotification();
  if (!version) return; // already announced this build, or nothing is ready
  try {
    if (!Notification.isSupported()) return;
    const n = new Notification({
      title: 'Microsoft Dev Console ' + version + ' is ready to install',
      body: 'Restart Microsoft Dev Console to apply it. If you would rather not stop now, it installs by itself the next time you close the app.',
    });
    n.on('click', () => {
      // They acted on it, so put them where the restart control is.
      if (!win || win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    });
    n.show();
  } catch (err) {
    appendDiag('update notification failed: ' + ((err && err.message) || err));
  }
}

// One pending quiet retry, shared by every caller. Armed for each new check so
// a blip costs nobody a card; cleared once a check gets through, so two real
// failures in a row still reach the operator.
const updateRetry = { armed: false, timer: null };

// Never throws and never rejects. A failed check is a chip that says why, not
// an unhandled rejection that takes something else down with it. The state is
// set by the 'error' event above; catching here only stops the rejection from
// escaping, which is why it does not duplicate the reporting.
function runUpdateCheck({ manual = false, retry = false } = {}) {
  if (!updateState || !updateState.supported || updateState.managed) return;
  if (!retry && updateRetry.timer) {
    if (!manual) return; // a retry is already pending; let it run
    // The operator asked directly, so check now instead of after the quiet
    // retry's wait. The button is live during that wait, and a press that did
    // nothing would be a lie.
    clearTimeout(updateRetry.timer);
    updateRetry.timer = null;
  }
  // The periodic tick defers to the state machine: no stacking checks behind a
  // slow feed, and nothing to learn once a build is downloaded. A manual check
  // is the operator asking directly, so it only defers to a check already
  // running.
  if (!manual && !updateState.shouldCheck()) return;
  // Armed only once a check really starts. A tick turned away above mid-download
  // would otherwise arm it for the download's own failure, which would then be
  // swallowed as a blip.
  if (!retry) updateRetry.armed = true;
  // Public releases are read with no token, so gh is never asked for one; the
  // feed is set once, and a download already running keeps its provider.
  // Releases on a private repository are read with the GitHub CLI's token,
  // fetched fresh for each check and never stored (src/release-feed.js). That
  // feed is set again only when the token changed, for the same reason.
  const tokenFor = RELEASE_FEED.private ? readGhToken({ execFile, log: (line) => appendDiag(line) }) : Promise.resolve('');
  tokenFor.then((token) => {
    if (RELEASE_FEED.private && !token) {
      updateRetry.armed = false;
      updateState.failed(new Error(RELEASE_NO_TOKEN));
      if (win && !win.isDestroyed()) pushState();
      return;
    }
    try {
      if (token !== updateFeedToken) {
        updater().setFeedURL(feedWithToken(token));
        updateFeedToken = token;
      }
      const p = updater().checkForUpdates();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (err) {
      updateState.failed(err);
      if (win && !win.isDestroyed()) pushState();
    }
  });
}
// The token the update feed was last set with (see runUpdateCheck), '' for a
// public feed, null until the feed is first set. Memory only.
let updateFeedToken = null;

// ---------------------------------------------------------------- patch notes

// What changed in this build, and in every build the operator skipped.
//
// The source is CHANGELOG.md, packed INSIDE the installer (package.json
// build.files). That is the design, not a convenience: Flightdeck is run in GCC
// High and other networks where github.com is not reachable at all, so the
// offline answer has to be the complete answer. The releases feed below only
// adds versions this build's file has never heard of.

// Six hours. The feed answers a question whose answer changes at most once a
// day, and every fetch is one request the operator did not ask for.
const PATCH_FEED_TTL_MS = 6 * 60 * 60 * 1000;

// Beside app.asar in a packaged run, beside src/ in a dev run. Both resolve to
// the same relative place, which is why it is packed at the root.
function patchNotesLoad() {
  if (patchNotesEntries) return patchNotesEntries;
  try {
    patchNotesEntries = changelog.parse(fs.readFileSync(path.join(__dirname, '..', 'CHANGELOG.md'), 'utf8'));
  } catch (err) {
    // A missing or unreadable file means no patch notes, never a failed start.
    appendDiag('patch notes: CHANGELOG.md unreadable: ' + ((err && err.message) || err));
    patchNotesEntries = [];
  }
  return patchNotesEntries;
}

// Decide, once per launch, whether this open is the first one after an update.
//
// The rules are in changelog.unseen and are deliberately conservative: a fresh
// install records where it started and shows NOTHING, because there is no
// before to compare against and a wall of history is not a welcome. A
// same-version restart shows nothing. A downgrade shows nothing and does not
// move the mark backwards, or coming back up would replay notes already read.
function startPatchNotes() {
  if (!store) return;
  const current = app.getVersion();
  const owed = changelog.unseen({
    entries: patchNotesLoad(),
    current,
    lastSeen: store.data.lastSeenVersion,
  });
  if (!owed.show) {
    patchNotesCard = null;
    // The only case that records anything: a machine that has never run
    // Flightdeck before. Every other "nothing to show" leaves the mark alone.
    if (!store.data.lastSeenVersion && changelog.versionOf(current)) {
      store.data.lastSeenVersion = current;
      store.save();
    }
    return;
  }
  patchNotesCard = { from: owed.from, to: owed.to, more: owed.more, entries: owed.entries };
}

// The operator has seen it. Cleared here rather than in the renderer for the
// same reason the update prompt is: the assistant popout reloads, and a
// renderer-owned "already shown" would bring the card back on every reload.
//
// Only ever moves FORWARD. A downgrade that marked itself seen would replay
// every note between the two builds the next time the operator updated.
function patchNotesSeen() {
  if (!store) return;
  patchNotesCard = null;
  const current = app.getVersion();
  if (!changelog.versionOf(current)) return;
  if (!store.data.lastSeenVersion || isNewer(current, store.data.lastSeenVersion)) {
    store.data.lastSeenVersion = current;
    store.save();
  }
}

function patchFeedCacheFile() {
  return path.join(app.getPath('userData'), 'flightdeck-patchnotes.json');
}

// The cached feed, re-cleaned on the way in. See changelog.normalize.
function patchFeedRead() {
  if (patchNotesFeed) return patchNotesFeed;
  try {
    const raw = JSON.parse(fs.readFileSync(patchFeedCacheFile(), 'utf8'));
    patchNotesFeed = { at: Number(raw && raw.at) || 0, entries: changelog.normalize(raw && raw.entries) };
  } catch {
    patchNotesFeed = null; // no cache yet, or an unreadable one: not an error
  }
  return patchNotesFeed;
}

function patchFeedWrite(entries) {
  patchNotesFeed = { at: Date.now(), entries };
  try {
    fs.writeFileSync(patchFeedCacheFile(), JSON.stringify(patchNotesFeed), { mode: 0o600 });
  } catch (err) {
    appendDiag('patch notes: feed cache not written: ' + ((err && err.message) || err));
  }
}

// Versions the bundled file has never heard of, fetched lazily when the history
// view is opened and NEVER at startup.
//
// Resolves to an array, always. Offline resolves to whatever was cached, or to
// nothing at all, and the UI shows the bundled list with no error card: on the
// networks this app lives on, no network is the normal condition and reporting
// it as a fault every time would train the operator to ignore real ones.
async function patchFeedEntries() {
  // No feed configured (the fork's case, see changelog.FEED_URL): return before
  // the cache is read, so notes an earlier build cached from upstream's feed
  // are never shown as this build's history.
  if (MANAGED || !changelog.FEED_URL) return [];
  const cached = patchFeedRead();
  if (cached && Date.now() - cached.at < PATCH_FEED_TTL_MS) return cached.entries;
  // One fetch at a time. Opening and closing the history view three times must
  // not put three requests on a slow link.
  if (!patchNotesFetch) {
    patchNotesFetch = changelog.fetchReleases()
      .then((entries) => {
        // An empty answer is a failure, not news: keep the cache we have rather
        // than replacing a good list with nothing.
        if (entries.length) patchFeedWrite(entries);
        return entries.length ? entries : (cached ? cached.entries : []);
      })
      .catch(() => (cached ? cached.entries : []))
      .finally(() => { patchNotesFetch = null; });
  }
  return patchNotesFetch;
}

// ---------------------------------------------------------------- view layout

function viewBounds() {
  // Portal views and the popout's 'closed' handler can still ask for a layout
  // while the app is shutting down, after the main window is gone. An empty
  // rectangle is harmless there; reading a null window throws in main.
  if (!win || win.isDestroyed()) return { x: 0, y: 0, width: 0, height: 0 };
  const [w, h] = win.getContentSize();
  // Reserve exactly each panel's CSS width. A smaller reservation (an earlier
  // percentage cap) let the native portal view slide over a panel's inner edge on
  // a narrow window and swallow clicks on that panel's own controls, e.g. the
  // Files close button.
  //
  // getContentSize and setBounds are in DIP, but the panels and the banner are
  // sized in CSS px, and those two units only agree while the renderer's zoom
  // factor is 1. A stray Ctrl+scroll over the app chrome zooms it, every CSS
  // dimension grows, the reservation does not, and the portal view creeps over
  // the panel's inner edge. It still LOOKS fine, because the native view is
  // drawn where the panel is not painted, but it eats the clicks on whatever
  // sits closest to that edge: the Files close and add buttons.
  // MEASURED, not assumed. This used to reserve space from three constants -
  // 92 for the banner, 400 and 320 for the panels - that had to agree with the
  // CSS by hand, and they cannot be kept in step. A border, a box-sizing rule,
  // or anything DPI does to the units moves the painted edge while the
  // reservation stays put, the native view creeps over the chrome, and it
  // silently eats every click on whatever sits nearest that edge. The bug is
  // invisible because the view is drawn where the chrome is not, so the control
  // still LOOKS painted and still answers elementFromPoint - only the OS-level
  // click is gone. That has now cost three separate hunts: the Files close
  // button, the Files add button, and the portal tab strip.
  //
  // The renderer measures the real thing and reports it. Constants remain only
  // as the value before the first report arrives.
  let z = 1;
  try { z = win.webContents.getZoomFactor() || 1; } catch {}
  const right = panel.open ? Math.ceil((chrome.panelW || panel.width) * z) : 0;
  const left = filesPanel.open ? Math.ceil((chrome.filesW || filesPanel.width) * z) : 0;
  const top = Math.ceil(chrome.bannerH * z);
  // The terminal panel docks under the blades, between the two side panels.
  // Only its measured height is reserved: it is 0 while the panel is closed.
  const bottom = Math.ceil((chrome.termH || 0) * z);
  const b = { x: left, y: top, width: Math.max(0, w - left - right), height: Math.max(0, h - top - bottom) };
  noteLayout(b, w, h, z);
  return b;
}

// Every layout the portal views are given, written to the diagnostics log when
// it changes, so the next "the buttons only work at the bottom" report can be
// answered from the log instead of from a console session with the operator.
// Only the SETTLED layout is written, half a second after the last change: a
// drag-resize changes the layout on every 'resize' step, and a line per step
// cost a log write each time and flooded the older lines out of the capped tail.
// geomLine() runs when the line is written, so it shows the settled geometry.
const layoutNoter = createLayoutNoter((line) => appendDiag(line), 500);
function noteLayout(b, w, h, z) {
  const m = { bannerH: chrome.bannerH, panelW: chrome.panelW, filesW: chrome.filesW, termH: chrome.termH || 0 };
  const sig = `${b.x},${b.y},${b.width},${b.height}|${w}x${h}|z${z}|${m.bannerH},${m.panelW},${m.filesW},${m.termH}`;
  layoutNoter(sig, () => `layout view=${b.x},${b.y} ${b.width}x${b.height} content=${w}x${h} zoom=${z} measured(banner=${m.bannerH} panel=${m.panelW} files=${m.filesW} terminals=${m.termH}) ${geomLine()}`);
}

// The window's own idea of where it is versus where its content area is, plus
// every display's scale factor. The phantom-caption bug (clicks near the top of
// the portal area behaving as title bar) survives the overlay re-assertion from
// 2.21.2, so the next suspect is a geometry disagreement between these numbers
// on the mixed-DPI monitor set - and this line is what shows it.
function geomLine() {
  try {
    const wb = win.getBounds();
    const cb = win.getContentBounds();
    const d = screen.getDisplayMatching(wb);
    const all = screen.getAllDisplays().map((x) => `${x.bounds.x},${x.bounds.y} ${x.bounds.width}x${x.bounds.height}@${x.scaleFactor}`).join(' | ');
    return `win=${wb.x},${wb.y} ${wb.width}x${wb.height} contentB=${cb.x},${cb.y} ${cb.width}x${cb.height} max=${win.isMaximized()} onDisplay@${d.scaleFactor} displays[${all}]`;
  } catch (err) {
    return 'geom-unavailable ' + (err && err.message);
  }
}

// True while any HTML overlay covers the portal. The renderer owns the set of
// open overlays and sends the single aggregate boolean, so this can never leak
// the way a ref-count does (re-opening an overlay is idempotent there).
let modalHidden = false;

function showActiveView() {
  // With no main window there is nothing to lay the portal views out in. The
  // popout's 'closed' handler and the reaper can both land here during teardown.
  if (!win || win.isDestroyed()) return;
  const profile = store.activeProfile();
  const tabsRec = store.tabs(profile.id);
  const activeKey = tabsRec.active ? tabKey(profile.id, tabsRec.active) : null;
  for (const [key, rec] of views) {
    const visible = key === activeKey && !rec.error && !modalHidden;
    // Looking at a tab counts as using it, which is what keeps the reaper off
    // it, and the use lasts until the tab is put away (src/viewreaper.js
    // noteShown), so the idle window starts when the operator left it.
    noteShown(rec, visible);
    rec.view.setVisible(visible);
    if (visible) rec.view.setBounds(viewBounds());
  }
}

// ---------------------------------------------------------------- portal ops (for the assistant)

function waitForLoad(wc, timeout = 15000) {
  return new Promise((resolve) => {
    if (!wc.isLoading()) return resolve();
    const done = () => { clearTimeout(t); wc.off('did-stop-loading', done); resolve(); };
    const t = setTimeout(done, timeout);
    wc.once('did-stop-loading', done);
  });
}

// Consecutive failed assertions per capture target, so a second failure can
// afford to send the model the actual image. The first failure is answered with
// text, which is a tenth of the tokens and usually enough; a model that got it
// wrong twice from text is not going to get it right from more text.
const captureMisses = new Map();
// Numbers the temporary views capturePortal makes, so each has a tab id of its
// own. See capturePortal for why that id must never be a tab's.
let captureSeq = 0;

function listPortals(profileId) {
  // Strict, like every path an agent's tools reach: see profileById.
  const profile = profileById(profileId);
  if (!profile) return [];
  return portalsForCloud(profile.cloud).map((p) => ({
    id: p.id,
    name: p.name,
    url: resolvePortalUrl(p, profile) || p.url || p.urlTemplate || '',
  }));
}

// Full-page screenshot via the debugger protocol (captures beyond the viewport,
// so long settings pages come out whole). Height capped to stay reasonable.
async function fullPageShot(wc) {
  const dbg = wc.debugger;
  let attached = false;
  try {
    if (!dbg.isAttached()) {
      dbg.attach('1.3');
      attached = true;
    }
    const metrics = await dbg.sendCommand('Page.getLayoutMetrics');
    const cs = metrics.cssContentSize || metrics.contentSize || { width: 1280, height: 2000 };
    const width = Math.min(Math.ceil(cs.width) || 1280, 2000);
    const height = Math.min(Math.ceil(cs.height) || 2000, 8000);
    const res = await dbg.sendCommand('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width, height, scale: 1 },
    });
    return Buffer.from(res.data, 'base64');
  } finally {
    if (attached) {
      try { dbg.detach(); } catch {}
    }
  }
}

// Screenshot an authenticated portal view. Ensures the view exists, optionally
// navigates it to a section URL, captures the full page, saves a PNG.
//
// `expect` is what the caller asserts will be on that page. It is checked here,
// in code, and a capture that fails the assertion comes back as an error.
//
// This exists because the tool used to return a path, a portal name, and the
// url it had just been asked to navigate to, and nothing else. The agent never
// saw the image and never saw the page, so a screenshot of the wrong blade was
// indistinguishable from a screenshot of the right one. The url was no help:
// portal blades are hash routes inside a single page app, so when a route is
// stale or the shell falls back to its default view, getURL() still reports the
// hash that was requested while the content is something else entirely.
// Write a screenshot into the profile's workspace (or the temp folder for a
// profile with none) and return its path. Asynchronous on purpose: a
// full-page PNG runs to megabytes, and a synchronous write on the main process
// froze every window and portal view until it finished.
async function screenshotFile(profile, name, data) {
  const dir = path.join(profile.workspace || app.getPath('temp'), 'screenshots');
  await fs.promises.mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  await fs.promises.writeFile(file, data);
  return file;
}

async function capturePortal(profileId, { portalId, url, expect } = {}) {
  if (!win || win.isDestroyed()) return { error: 'window not available' };
  // Strict: a deleted profile's run must not screenshot the tenant on screen.
  const profile = profileById(profileId);
  if (!profile) return { error: 'This profile was deleted, so there is no portal to capture. Nothing was captured from any other profile.' };
  const cloud = profile.cloud;
  // The url goes straight into a portal view, so it is never the other
  // cloud's. Which hosts it may be at all is captureUrlAllowed's call below
  // (a Microsoft admin host, or a local portal's own site), made once the
  // portal is known and before any view is created or navigated.
  if (url) {
    const crossed = crossCloudRefusal(profile, url);
    if (crossed) return { error: crossed };
  }

  const tabsRec = normOpen(store.tabs(profile.id));
  let portal = portalId ? findPortal(cloud, portalId) : null;
  let existing;
  if (portal) {
    existing = tabsRec.open.find((t) => t.portalId === portal.id);
  } else if (!portalId && tabsRec.active) {
    // No portalId given: capture the tab the user is actually looking at, even
    // when it is a second instance (active is a tid like "azure-portal#2").
    existing = tabsRec.open.find((t) => t.tid === tabsRec.active);
    if (existing) portal = findPortal(cloud, existing.portalId);
  }
  if (!portal) return { error: 'Specify a portalId (use portal_list to see options).' };
  // A deep link is held to the rule portal_navigate applies: https, on a
  // Microsoft admin host, or on a local portal's own site. This tool is not
  // gated, so it runs with no approval card in every attended mode, and it
  // hands the page's text back to the agent. Unchecked, a url named in a mail
  // body or a ticket could point the tenant's signed-in view at a file: path
  // (the shared ticket repository, which _touchesTicketRepo only guards for
  // tools that take a path), at this machine, or at a private address web_fetch
  // refuses, and read it back. Checked before any view is created or navigated,
  // so a refused call never touches the operator's open tab.
  const portalUrl = portal.local ? resolvePortalUrl(portal, profile) : null;
  if (url && !captureUrlAllowed(url, portalUrl)) {
    return {
      error: `Refused: ${hostOf(url) || 'that address'} is not an https Microsoft admin address${portal.local ? ' or this portal\'s own site' : ''}. Leave url out to capture the portal's own page.`,
    };
  }

  const tid = existing ? existing.tid : portal.id;
  let rec = views.get(tabKey(profile.id, tid));
  const createdForShot = !rec && !existing; // temporary view, destroy after capture
  // A temporary view gets a tab id that no tab can have: newTid only ever
  // makes "<portalId>" or "<portalId>#<n>". Under the portal's own tab key, a
  // tab the operator opened on this portal during the capture adopted the view
  // (openPortalNew takes over any view already under its key, which is how a
  // prewarmed view becomes a tab), then went blank when the capture destroyed
  // it. The number keeps two captures of one portal from sharing a view.
  const viewTid = createdForShot ? `${portal.id}#capture-${++captureSeq}` : tid;
  const key = tabKey(profile.id, viewTid);
  // Same directory lookup the interactive open does, so screenshotting the
  // SharePoint admin center works on a tenant it has not been opened on yet.
  if (!rec && !url && portal.urlTemplate && portal.urlTemplate.includes('{spo}') && !signin.cachedSpoPrefix(profile)) {
    await resolveSpoPrefix(profile);
  }
  const targetUrl = url || (rec ? null : resolvePortalUrl(portal, profile));
  if (!rec) {
    if (!targetUrl) return { error: `Portal "${portal.id}" needs a tenant name or an explicit url.` };
    rec = createView(profile, portal, targetUrl, viewTid);
  } else if (url) {
    rec.view.webContents.loadURL(url);
  }

  const wc = rec.view.webContents;
  await waitForLoad(wc);
  // Settle on the page's own content rather than a fixed pause, so a blade that
  // takes four seconds to render is captured rendered and one that takes two
  // hundred milliseconds is not waited on.
  const settled = await settleText(wc);
  // Checked again where the page actually ended up. An allowed address can
  // still redirect off the admin hosts (a forwarding link, a sign-in
  // redirect_uri), and the check above only saw the address that was asked
  // for. Nothing is saved and no text comes back from such a page.
  if (url && !captureUrlAllowed(wc.getURL(), portalUrl)) {
    const landed = hostOf(wc.getURL()) || 'an address that is not a web page';
    if (createdForShot) destroyView(key);
    return { error: `Refused: that url ended up at ${landed}, which is not a Microsoft admin host, so nothing was captured.` };
  }

  let png;
  try {
    png = await fullPageShot(wc);
  } catch {
    // fall back to a visible viewport capture
    try {
      rec.view.setBounds(viewBounds());
      rec.view.setVisible(true);
      await new Promise((r) => setTimeout(r, 250));
      png = (await wc.capturePage()).toPNG();
      showActiveView();
    } catch (e) {
      showActiveView();
      if (createdForShot) destroyView(key);
      return { error: 'capture failed: ' + e.message };
    }
  }

  // Async, so a multi-megabyte full-page PNG does not stall every window on
  // the main thread while it is written (screenshotFile below).
  const file = await screenshotFile(profile, `${portal.id}-${Date.now()}.png`, png);
  const capturedUrl = wc.getURL();
  const title = wc.getTitle();
  const check = verifyCapture({ url: capturedUrl, title, text: settled.text, expect });
  if (settled.evalBlocked) {
    check.problems.push('this portal blocks page text extraction, so the capture could not be checked against anything');
  }

  // The provenance sidecar. One JSON per PNG, written beside it, never a shared
  // index: the same shape as the ticket repo and the evidence store, for the
  // same reason. It is what lets capture_evidence stamp a record with where an
  // artifact actually came from instead of taking the agent's word for it. The
  // agent supplies the claim; this supplies the proof.
  const provenance = {
    path: file,
    portal: portal.name,
    portalId: portal.id,
    url: capturedUrl,
    title,
    captured: new Date().toISOString(),
    profile: profile.name,
    tenant: profile.tenant || '',
    expected: check.expected,
    checked: check.checked,
    verified: check.verified,
    problems: check.problems,
    // The settle result, because "the page never stopped changing" is the
    // difference between a capture that is merely unverified and one that
    // should not be relied on at all.
    settled: !settled.timedOut,
  };
  try {
    await fs.promises.writeFile(file + '.json', JSON.stringify(provenance, null, 2) + '\n');
  } catch (err) {
    // A missing sidecar downgrades the evidence record to unverified. It must
    // never cost the operator the capture itself.
    diag('provenance write failed:', err.message);
  }
  const missKey = profile.id + '|' + (url || portal.id);
  const misses = check.checked && !check.verified ? (captureMisses.get(missKey) || 0) + 1 : 0;
  if (misses) captureMisses.set(missKey, misses);
  else captureMisses.delete(missKey);

  const out = {
    path: file,
    portal: portal.name,
    url: capturedUrl,
    title,
    checked: check.checked,
    verified: check.verified,
    problems: check.problems,
    // Enough of the page for the agent to see where it actually landed, at
    // roughly a tenth the tokens of the image. This is the whole verification
    // budget in the normal case.
    text: (settled.text || '').slice(0, 1200),
  };
  // Second consecutive miss on the same target: send the image. Text already
  // failed to get this agent to the right page twice, so more text is not the
  // answer, and one downscaled JPEG is cheaper than an evidence pack built on
  // the wrong blade.
  if (misses >= 2) {
    try {
      let img = await wc.capturePage();
      if (img.getSize().width > 1200) img = img.resize({ width: 1200 });
      out.jpegBase64 = img.toJPEG(70).toString('base64');
    } catch { /* the text answer still stands */ }
  }
  // After the escalation capture, not before it: destroying the view first
  // leaves wc detached and the one image that would unstick the agent silently
  // never arrives.
  if (createdForShot) destroyView(key);
  return out;
}

// The page the user is currently looking at (the active portal view): url,
// title, visible text, and optionally a downscaled screenshot as base64.
async function activePage(profileId, { shot = false } = {}) {
  // Strict: see profileById. current_page already says no portal is open.
  const profile = profileById(profileId);
  if (!profile) return null;
  const tabsRec = store.tabs(profile.id);
  const rec = tabsRec.active ? views.get(tabKey(profile.id, tabsRec.active)) : null;
  if (!rec) return null;
  const wc = rec.view.webContents;
  // The text of every frame, not just the top document: many blades draw
  // inside iframes, and the top document alone is the portal's menus (see
  // combineFrameTexts in src/capture.js). A frame that refuses the read, or
  // has gone by the time it is asked, adds nothing.
  const READ_TEXT = 'document.body ? document.body.innerText : ""';
  // userGesture false, for every frame: reading text needs no gesture, and a
  // true one would hand each frame - a cross-origin iframe included - the
  // transient activation that unlocks pop-ups, fullscreen and clipboard writes.
  let mainText = '';
  try {
    mainText = await wc.executeJavaScript(READ_TEXT, false);
  } catch {
    /* portal may block eval; url/title still useful */
  }
  const frameTexts = [];
  try {
    const frames = (wc.mainFrame && wc.mainFrame.framesInSubtree) || [];
    for (const f of frames) {
      if (f === wc.mainFrame) continue;
      try { frameTexts.push(await f.executeJavaScript(READ_TEXT, false)); } catch { /* a frame that refuses adds nothing */ }
    }
  } catch { /* no frame tree: the top document's text stands */ }
  const text = combineFrameTexts(mainText, frameTexts);
  const info = { url: wc.getURL(), title: wc.getTitle(), text: text || '' };
  if (shot) Object.assign(info, await takeShot(rec, profile, 'current'));
  return info;
}

// Screenshot ids handed out for the pointer tools, one sequence for the app.
let pointerShotSeq = 0;

// A screenshot of what the view shows now, downscaled for the model's
// context, saved to the workspace, and recorded on rec as the picture the
// pointer tools (portal_click_at, portal_type_at) may take a point from: the
// latest one only, while it is fresh and the page is still at its address
// (pointOnPage, src/portal-pointer.js). Returns { jpegBase64, path, shotId,
// shotSize } or { captureError }.
async function takeShot(rec, profile, prefix) {
  const wc = rec.view.webContents;
  try {
    let img = await wc.capturePage();
    if (img.getSize().width > 1200) img = img.resize({ width: 1200 });
    // JPEG here, not PNG: this image rides into the model's context on every
    // call that attaches it, and JPEG is 5-10x smaller for portal UI at a
    // quality that stays fully readable. Document screenshots
    // (portal_screenshot) remain PNG since they go to disk, not into context.
    const jpg = img.toJPEG(70);
    const size = img.getSize();
    // The viewport in CSS pixels at the same moment, to map a point on the
    // picture back to the page. Read without a user gesture: it is a read.
    let css = null;
    try { css = await wc.executeJavaScript('[innerWidth, innerHeight]', false); } catch { /* no mapping: no shot id */ }
    const out = {
      jpegBase64: jpg.toString('base64'),
      path: await screenshotFile(profile, `${prefix}-${Date.now()}.jpg`, jpg),
    };
    if (Array.isArray(css) && css[0] > 0 && css[1] > 0) {
      rec.pointerShot = makeShot('s' + (++pointerShotSeq), { imgW: size.width, imgH: size.height, cssW: css[0], cssH: css[1], url: wc.getURL(), at: Date.now() });
      out.shotId = rec.pointerShot.id;
      out.shotSize = `${size.width} x ${size.height}`;
    }
    return out;
  } catch (e) {
    return { captureError: e.message };
  }
}

// ---------------------------------------------------------------- portal automation

// isDrivableUrl, the rule for which pages the assistant may drive (https on a
// Microsoft admin/login host that no customer writes), lives in src/capture.js
// so it can be tested without Electron.
function hostOf(u) {
  try { return new URL(u).hostname; } catch { return ''; }
}
// ADMIN_HOST takes both clouds' hosts for every profile, but a profile's
// partition holds only its own cloud's session. A GCC High profile sent to
// portal.azure.com lands on commercial sign-in, and whatever is typed there is
// a GCC High identity sent to a commercial endpoint. So wherever the agent
// picks the URL, the other cloud's hosts are refused. Returns the refusal, or
// '' when the URL is not another cloud's.
function crossCloudRefusal(profile, url) {
  const other = otherCloudOf(profile && profile.cloud, url);
  if (!other) return '';
  const own = cloudName(profile && profile.cloud);
  return `Refused: ${hostOf(url)} is a ${cloudName(other)} host and this profile is in ${own}. Use the ${own} portal from portal_list instead.`;
}
// A favorite that opens under the Web browser tab's rules (src/favorites.js:
// any page off this cloud's own Microsoft admin hosts) is never driven by the
// agent, whatever page it is on now. The host rule alone is not enough there:
// a favorite pinned on a Microsoft host of the other cloud's family, such as
// contoso.sharepoint.com under GCC High, passes isAdminHost, and its tab is
// the browse partition, which holds none of this profile's sign-in. Returns
// the refusal, or '' for any other tab.
function browseFavoriteRefusal(rec) {
  if (!rec || !rec.browser || !favorites.isFavId(rec.portalId)) return '';
  return 'Refused: this tab is a favorite that opens in the web browser session, and the assistant does not drive those. Open the portal from portal_list instead.';
}
function activeRecFor(profileId) {
  // Strict: every portal action goes through here, and a deleted profile's
  // run must never click, type or navigate in the tenant on screen. Each
  // caller already turns a missing view into an error. See profileById.
  const profile = profileById(profileId);
  if (!profile) return null;
  const tabsRec = store.tabs(profile.id);
  const rec = tabsRec.active ? views.get(tabKey(profile.id, tabsRec.active)) : null;
  // Assistant traffic is USE. Without this an agent could work a background
  // profile for an hour while the reaper counted that view as idle and pulled
  // the page out from under it.
  if (rec) rec.lastUsed = Date.now();
  return rec;
}

// The element map of one frame. start is the first ref this frame gives out
// and limit the most elements it may add: refs run on from frame to frame
// (see mapFrames), so a ref is a plain number that names one element in one
// frame.
const SNAPSHOT_JS = (start, limit) => `(function(){
  // A form field's value is what the operator typed, not what the field is
  // called, so it never becomes the label. An input has no inner text, so a
  // password box named only by aria-labelledby or a <label for> used to fall
  // through to its value, and the typed password reached the model as the
  // label right beside value "(hidden)". Such fields are named from
  // aria-labelledby or their labels instead, so the agent can still tell the
  // operator which box to fill. Only a submit, button or reset input shows its
  // value as its caption, so only those are labelled by it.
  function named(el){ var s='', ids=(el.getAttribute('aria-labelledby')||'').split(/\\s+/), i, n; for(i=0;i<ids.length;i++){ n=ids[i]&&document.getElementById(ids[i]); if(n) s+=' '+(n.textContent||''); } if(!s.trim() && el.labels){ for(i=0;i<el.labels.length;i++) s+=' '+(el.labels[i].textContent||''); } return s.trim(); }
  function label(el){ var tag=el.tagName.toLowerCase(), type=(el.getAttribute('type')||'').toLowerCase(); var entry=tag==='textarea'||tag==='select'||(tag==='input'&&['submit','button','reset'].indexOf(type)<0); var t=String(el.getAttribute('aria-label')||el.getAttribute('title')||el.getAttribute('placeholder')||el.innerText||(entry?'':el.value)||named(el)||el.name||'').replace(/\\s+/g,' ').trim(); return t.slice(0,90); }
  function vis(el){ var r=el.getBoundingClientRect(); return el.offsetParent!==null && r.width>0 && r.height>0 && r.bottom>-40 && r.top<innerHeight+600; }
  // Clear refs from earlier snapshots first: a stale data-cc-ref on a now-hidden
  // element would otherwise shadow the new numbering and hijack clicks.
  var old=document.querySelectorAll('[data-cc-ref]');
  for(var k=0;k<old.length;k++) old[k].removeAttribute('data-cc-ref');
  var sel='a[href], button, input, select, textarea, summary, [role=button], [role=tab], [role=menuitem], [role=menuitemcheckbox], [role=checkbox], [role=switch], [role=link], [onclick]';
  var nodes=Array.prototype.slice.call(document.querySelectorAll(sel));
  var out=[], ref=${Number(start) || 0}, LIMIT=${Number(limit) || 0};
  for(var i=0;i<nodes.length && out.length<LIMIT;i++){
    var el=nodes[i]; if(!vis(el)) continue;
    var tag=el.tagName.toLowerCase(); var type=(el.getAttribute('type')||'').toLowerCase();
    if(tag==='input' && type==='hidden') continue;
    el.setAttribute('data-cc-ref', String(ref));
    var item={ref:ref, tag:tag, text:label(el)};
    if(type) item.type=type;
    if(tag==='input'||tag==='textarea'||tag==='select'){ item.editable=true; item.value=(type==='password')?'(hidden)':String(el.value||'').slice(0,60); }
    out.push(item); ref++;
  }
  return { url: location.href, title: document.title, elements: out };
})();`;

// How much of an embedded frame's viewport is visible in the top page, in
// square pixels, or -1 when the page as a whole is hidden. Measured from
// inside the frame, since a cross-origin frame cannot see the iframe element
// that holds it: a full-viewport probe is watched by an IntersectionObserver,
// whose implicit root is the top page's viewport, clipped by every ancestor's
// overflow. A frame that is display:none, scrolled or moved off screen, or
// clipped away by its blade's container shows 0. A visibility:hidden iframe
// is not caught (the observer measures geometry, not paint). Nothing is
// measured in a hidden page: a hidden view does no rendering
// (backgroundThrottling), so the observer would never answer. An observer
// that has not answered within 400 ms counts as nothing shown.
const FRAME_SHOWN_JS = `new Promise(function(res){
  try {
    if (document.visibilityState === 'hidden') { res(-1); return; }
    var d = document.createElement('div');
    d.style.cssText = 'position:fixed;left:0;top:0;width:100%;height:100%;pointer-events:none;visibility:hidden;';
    (document.body || document.documentElement).appendChild(d);
    var done = false, io = null;
    var fin = function(a){ if (done) return; done = true; try { io && io.disconnect(); } catch (e) {} d.remove(); res(a); };
    io = new IntersectionObserver(function(es){ var r = es[0] && es[0].intersectionRect; fin(r ? Math.round(r.width * r.height) : 0); });
    io.observe(d);
    setTimeout(function(){ fin(0); }, 400);
  } catch (e) { res(0); }
})`;

// frameOnScreen's input for one frame; a frame that refuses counts as not
// shown. userGesture false: measuring needs none.
async function frameShown(f) {
  try {
    return Number(await f.executeJavaScript(FRAME_SHOWN_JS, false)) || 0;
  } catch {
    return 0;
  }
}

// A frame's host for the element map's group headings. Never throws.
function frameHost(f) {
  try { return hostOf(f.url); } catch { return ''; }
}

// The drivable embedded frames of rec's page (the top frame left out), in
// tree order. Never throws.
function embeddedFrames(rec) {
  const wc = rec.view.webContents;
  let main = null;
  let all = [];
  try {
    main = wc.mainFrame;
    all = (main && main.framesInSubtree) || [];
  } catch { /* no frame tree: the top frame alone */ }
  return { main, subs: framesToMap(main, all, isDrivableFrameUrl).filter((f) => f !== main) };
}

// The element map of the whole page: the top document, then every embedded
// frame on screen that frameUsable takes (its own address and every
// ancestor's drivable as a frame; see src/portal-frames.js). The top page
// itself has already passed isDrivableUrl in every caller.
//
// The top document is mapped first with the whole budget (refs from 0), the
// frames next (refs from SUB_START), and the top document is then cut to what
// the frames leave, so a page whose frames add nothing keeps all of its own.
// Only refs in the range a frame was given are taken from it (keepOwnRefs).
// Records on rec which frame each ref was given out in, so a click, a
// keystroke or a scroll to a ref runs in that frame and no other; a stale
// data-cc-ref from an older map is never looked up.
//
// userGesture false: mapping reads the page and tags elements, which needs no
// gesture, and a true one would hand each embedded frame the transient
// activation that unlocks pop-ups and clipboard writes (as in activePage).
// Throws when no frame could be mapped at all.
async function mapFrames(rec) {
  const wc = rec.view.webContents;
  const { main, subs } = embeddedFrames(rec);
  let firstError = null;
  let mainEls = [];
  let mainMapped = false;
  if (main && frameUsable(main, isDrivableFrameUrl)) {
    try {
      mainEls = keepOwnRefs(await main.executeJavaScript(SNAPSHOT_JS(0, MAP_MAX), false), 0, MAP_MAX);
      mainMapped = true;
    } catch (e) {
      firstError = e;
    }
  }
  // Frames off screen are left out: the portal keeps earlier blades alive in
  // hidden iframes, and their buttons would otherwise be mapped, clicked and
  // counted against the budget ahead of the blade the operator is on.
  const shown = await Promise.all(subs.map(frameShown));
  const parts = [];
  let start = SUB_START;
  let budget = subBudget(mainEls.length);
  let subCount = 0;
  for (let i = 0; i < subs.length && budget > 0; i++) {
    if (!frameOnScreen(shown[i])) continue;
    const f = subs[i];
    let els;
    try {
      els = keepOwnRefs(await f.executeJavaScript(SNAPSHOT_JS(start, budget), false), start, budget);
    } catch (e) {
      // A frame that refuses, or has gone by the time it is asked, adds
      // nothing; the rest of the page is still mapped.
      if (!firstError) firstError = e;
      continue;
    }
    if (!els.length) continue;
    parts.push({ frame: f, host: frameHost(f) || 'embedded frame', elements: els });
    subCount += els.length;
    budget -= els.length;
    // The next frame starts past every ref this one kept, so no two frames'
    // ranges can overlap whatever this frame returned.
    start = Math.max(...els.map((e) => e.ref)) + 1;
  }
  if (!mainMapped && !parts.length) {
    rec.refFrames = [];
    throw firstError || new Error('no part of this page could be mapped');
  }
  const top = { frame: main, host: '', elements: mainEls.slice(0, mainKeep(mainEls.length, subCount)) };
  const { map, ranges } = mergeFrameMaps([top, ...parts], { url: wc.getURL(), title: wc.getTitle() });
  rec.refFrames = ranges;
  return map;
}

// The frame the latest element map gave ref to, checked again now: it may
// have closed, or it or a frame around it may have navigated off a Microsoft
// admin host, since the map was made. Returns { frame } or { error }.
function frameOfRef(rec, ref) {
  const f = frameForRef(rec.refFrames, ref);
  if (!f) return { error: 'element not found; take a fresh snapshot' };
  if (!frameUsable(f, isDrivableFrameUrl)) {
    return { error: "Refused: that element's frame has closed or is no longer on a Microsoft admin portal. Take a fresh snapshot." };
  }
  return { frame: f };
}

async function portalSnapshot(profileId) {
  const rec = activeRecFor(profileId);
  if (!rec) return { error: 'No portal is open. Open one first.' };
  const browseFav = browseFavoriteRefusal(rec);
  if (browseFav) return { error: browseFav };
  const wc = rec.view.webContents;
  if (!isDrivableUrl(wc.getURL())) return { error: 'Portal automation is only allowed on Microsoft admin portals.' };
  try {
    return await mapFrames(rec);
  } catch (e) {
    return { error: 'snapshot failed: ' + e.message };
  }
}

async function portalNavigate(profileId, url) {
  const rec = activeRecFor(profileId);
  if (!rec) return { error: 'No portal is open.' };
  const browseFav = browseFavoriteRefusal(rec);
  if (browseFav) return { error: browseFav };
  if (!isDrivableUrl(url)) return { error: `Refused: ${hostOf(url) || 'that address'} is not an https address on a Microsoft admin portal.` };
  const crossed = crossCloudRefusal(store.data.profiles.find((p) => p.id === rec.profileId) || store.activeProfile(), url);
  if (crossed) return { error: crossed };
  // The old map's refs, and any screenshot's points, name the page being left.
  rec.refFrames = [];
  rec.pointerShot = null;
  rec.view.webContents.loadURL(url);
  await waitForLoad(rec.view.webContents);
  return { ok: true, url: rec.view.webContents.getURL() };
}

// After an action, wait only as long as the page actually needs: a short settle,
// then the full load wait only if the action started a navigation. The old fixed
// 450ms slept on every click and still under-waited real navigations.
async function settleAfterAction(wc) {
  await new Promise((res) => setTimeout(res, 200));
  if (wc.isLoading()) {
    await waitForLoad(wc, 5000);
    await new Promise((res) => setTimeout(res, 300)); // late paint
  }
}

// The refreshed element map is returned WITH each action result so the agent can
// chain actions without a separate portal_snapshot round trip per step.
async function freshElements(rec) {
  try {
    return await mapFrames(rec);
  } catch {
    return null;
  }
}

// Is this element navigation, or could it act? Returns a verdict the caller can
// refuse on. Narrow on purpose: role=menuitem is excluded because "Delete" is a
// menu item, and a link with role=button is a button wearing a link's clothes.
const NAV_CLASSIFY = `(function(el){
  var tag=el.tagName.toLowerCase();
  var role=(el.getAttribute('role')||'').toLowerCase();
  var type=(el.getAttribute('type')||'').toLowerCase();
  var href=el.getAttribute('href')||'';
  var acts = tag==='button' || role==='button' || role==='switch' || role==='checkbox'
    || role==='menuitem' || role==='menuitemcheckbox' || role==='radio' || role==='menuitemradio'
    || tag==='select' || tag==='textarea'
    || (tag==='input' && ['submit','button','checkbox','radio','reset','image'].indexOf(type)>=0);
  if(acts) return {nav:false, why:(role||tag)+(type?'['+type+']':'')+' can perform an action'};
  var navs = tag==='summary' || role==='tab' || role==='link' || role==='treeitem'
    || (tag==='a' && href && href.slice(0,11).toLowerCase()!=='javascript:');
  if(navs) return {nav:true, why:(role||tag)};
  return {nav:false, why:(role||tag)+' is not a recognised navigation element'};
})`;

// A typed value is navigation only in a box that FILTERS what is displayed.
// Anything else is entering data into a form.
const NAV_CLASSIFY_INPUT = `(function(el){
  var tag=el.tagName.toLowerCase();
  var type=(el.getAttribute('type')||'').toLowerCase();
  if(tag!=='input'&&tag!=='textarea') return {nav:false, why:tag+' is not a text field'};
  if(tag==='textarea') return {nav:false, why:'a textarea is data entry, not a filter'};
  if(type==='password') return {nav:false, why:'password field'};
  var hay=((el.getAttribute('aria-label')||'')+' '+(el.getAttribute('placeholder')||'')+' '+
           (el.getAttribute('name')||'')+' '+(el.getAttribute('title')||'')).toLowerCase();
  if(type==='search'||/\\b(search|filter|find)\\b/.test(hay)) return {nav:true, why:'search or filter box'};
  return {nav:false, why:'not a search or filter box, so typing here enters data'};
})`;

async function portalClick(profileId, ref, navOnly = false) {
  const rec = activeRecFor(profileId);
  if (!rec) return { ok: false, error: 'No portal is open.' };
  const browseFav = browseFavoriteRefusal(rec);
  if (browseFav) return { ok: false, error: browseFav };
  const wc = rec.view.webContents;
  if (!isDrivableUrl(wc.getURL())) return { ok: false, error: 'Automation only on Microsoft admin portals.' };
  // navOnly: the caller told the gate this click only navigates, so the page
  // checks that BEFORE clicking. Same evaluation, so nothing can change between
  // the verdict and the act.
  const js = `(function(){ var el=document.querySelector('[data-cc-ref="'+${JSON.stringify(String(ref))}+'"]'); if(!el) return {ok:false,error:'element not found; take a fresh snapshot'};
    if(${navOnly ? 'true' : 'false'}){ var v=${NAV_CLASSIFY}(el); if(!v.nav) return {ok:false, notNavigation:true, error:'Refused: this was called with intent "navigate" but the element is not navigation - '+v.why+'. Call it again with intent "change" and a ticket.'}; }
    el.scrollIntoView({block:'center'}); el.click(); return {ok:true, text:(el.innerText||el.value||'').replace(/\\s+/g,' ').trim().slice(0,90)}; })();`;
  const at = frameOfRef(rec, ref);
  if (at.error) return { ok: false, error: at.error };
  // Whatever the click does, a point read off an earlier screenshot may no
  // longer be over the same control.
  rec.pointerShot = null;
  try {
    const r = await at.frame.executeJavaScript(js, true);
    await settleAfterAction(wc);
    if (r && r.ok) r.page = await freshElements(rec);
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// MOVING THE VIEWPORT. Without this the agent can only ever act on what the
// snapshot happens to catch, and the snapshot deliberately keeps a window
// (bottom > -40, top < innerHeight + 600) so the map stays small enough to
// read. Everything past that on a long Intune or Purview blade was simply
// unreachable: no tool moved the page, so the agent could not know it was
// looking at the top of a list of forty settings.
//
// The hard part is that these portals do not scroll `window`. Azure, Intune and
// Purview render blades into nested overflow containers, so scrolling the
// document does nothing at all. This picks the element that is actually
// scrollable and biggest on screen, and reports what it did so the agent can
// tell "moved" from "already at the bottom" instead of scrolling forever.
//
// With measure set it scrolls nothing and reports the area of the panel it
// would move, so portalScroll can pick, across the page's frames, the one
// whose panel is the operator's (an embedded blade scrolls inside its frame).
const SCROLL_JS = (dir, ref, amount, measure = false) => `(function(){
  var REF=${JSON.stringify(ref === undefined || ref === null ? null : String(ref))};
  if(REF!==null){
    var t=document.querySelector('[data-cc-ref="'+REF+'"]');
    if(!t) return {ok:false,error:'element not found; take a fresh snapshot'};
    t.scrollIntoView({block:'center'});
    return {ok:true, moved:true, how:'brought ref '+REF+' into view'};
  }
  function scrollable(el){
    if(!el || el.nodeType!==1) return false;
    if(el.scrollHeight - el.clientHeight < 8) return false;
    var s=getComputedStyle(el), o=s.overflowY;
    return o==='auto'||o==='scroll'||el===document.scrollingElement;
  }
  // The biggest scrollable box actually on screen. Nested blades give several;
  // the largest visible one is the panel the operator is reading.
  var best=null, bestArea=0;
  var all=document.querySelectorAll('*');
  for(var i=0;i<all.length && i<4000;i++){
    var el=all[i]; if(!scrollable(el)) continue;
    var r=el.getBoundingClientRect();
    if(r.width<120||r.height<120) continue;
    if(r.bottom<0||r.top>innerHeight) continue;
    var a=Math.min(r.width,innerWidth)*Math.min(r.height,innerHeight);
    if(a>bestArea){ bestArea=a; best=el; }
  }
  var doc=document.scrollingElement||document.documentElement;
  if(!best) best = scrollable(doc) ? doc : null;
  if(${measure ? 'true' : 'false'}) return {ok:true, area: !best ? 0 : best===doc ? innerWidth*innerHeight : bestArea};
  if(!best) return {ok:true, moved:false, how:'nothing on this page scrolls', atTop:true, atBottom:true};
  var before=best.scrollTop;
  var page=Math.max(120, Math.round(best.clientHeight*0.85));
  var step=${JSON.stringify(String(dir))};
  var by=${amount ? Number(amount) : 0};
  if(step==='top') best.scrollTop=0;
  else if(step==='bottom') best.scrollTop=best.scrollHeight;
  else best.scrollTop = before + (step==='up'?-1:1)*(by||page);
  var after=best.scrollTop;
  return {
    ok:true, moved:after!==before, from:Math.round(before), to:Math.round(after),
    atTop:after<=0, atBottom:after+best.clientHeight>=best.scrollHeight-2,
    of:Math.round(best.scrollHeight-best.clientHeight),
    how:(best===doc?'the page':'the scrolling panel')
  };
})();`;

async function portalScroll(profileId, dir, ref, amount) {
  const rec = activeRecFor(profileId);
  if (!rec) return { ok: false, error: 'No portal is open.' };
  const browseFav = browseFavoriteRefusal(rec);
  if (browseFav) return { ok: false, error: browseFav };
  const wc = rec.view.webContents;
  if (!isDrivableUrl(wc.getURL())) return { ok: false, error: 'Automation only on Microsoft admin portals.' };
  // A ref is scrolled to in the frame the latest map gave it out in. Without
  // one, the frame is the one with the largest scrolling panel the operator
  // can see: each drivable frame is measured (which moves nothing, so it runs
  // without a user gesture), and an embedded frame counts only for the part
  // of it on screen, so a hidden earlier blade is never the one scrolled.
  let frame = null;
  if (ref !== undefined && ref !== null) {
    const at = frameOfRef(rec, ref);
    if (at.error) return { ok: false, error: at.error };
    frame = at.frame;
  } else {
    const { main, subs } = embeddedFrames(rec);
    const measures = [];
    const measure = async (f, shown) => {
      try {
        const m = await f.executeJavaScript(SCROLL_JS(dir, null, amount, true), false);
        measures.push({ frame: f, area: m && m.area, shown });
      } catch { /* a frame that refuses is not scrolled */ }
    };
    if (main && frameUsable(main, isDrivableFrameUrl)) await measure(main, undefined);
    const shown = await Promise.all(subs.map(frameShown));
    for (let i = 0; i < subs.length; i++) {
      if (frameOnScreen(shown[i])) await measure(subs[i], shown[i]);
    }
    frame = frameToScroll(measures) || main;
    // Checked again just before acting: the frame may have closed or moved
    // off an admin host while the others were measured. The top frame is
    // covered by the isDrivableUrl check above.
    if (!frame || (frame !== main && !frameUsable(frame, isDrivableFrameUrl))) {
      return { ok: false, error: 'The scrolling panel closed or left the Microsoft admin portal while it was measured. Try again.' };
    }
  }
  rec.pointerShot = null; // the page moves under any earlier screenshot
  try {
    const r = await frame.executeJavaScript(SCROLL_JS(dir, ref, amount), true);
    if (r && r.ok) {
      // Lazy lists render on scroll, so settle before mapping or the new rows
      // are missed and the agent concludes the page ended where it did not.
      await settleAfterAction(wc);
      r.page = await freshElements(rec);
    }
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function portalType(profileId, ref, text, navOnly = false) {
  const rec = activeRecFor(profileId);
  if (!rec) return { ok: false, error: 'No portal is open.' };
  const browseFav = browseFavoriteRefusal(rec);
  if (browseFav) return { ok: false, error: browseFav };
  const wc = rec.view.webContents;
  if (!isDrivableUrl(wc.getURL())) return { ok: false, error: 'Automation only on Microsoft admin portals.' };
  const js = `(function(){ var el=document.querySelector('[data-cc-ref="'+${JSON.stringify(String(ref))}+'"]'); if(!el) return {ok:false,error:'element not found; take a fresh snapshot'}; if((el.getAttribute('type')||'').toLowerCase()==='password') return {ok:false,error:'refused: will not type into a password field'};
    if(${navOnly ? 'true' : 'false'}){ var v=${NAV_CLASSIFY_INPUT}(el); if(!v.nav) return {ok:false, notNavigation:true, error:'Refused: this was called with intent "navigate" but '+v.why+'. Call it again with intent "change" and a ticket.'}; } var d=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value'); (d&&d.set?d.set:function(v){el.value=v}).call(el, ${JSON.stringify(String(text))}); el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); return {ok:true}; })();`;
  const at = frameOfRef(rec, ref);
  if (at.error) return { ok: false, error: at.error };
  rec.pointerShot = null; // a filtered list moves under any earlier screenshot
  try {
    const r = await at.frame.executeJavaScript(js, true);
    if (r && r.ok) {
      await settleAfterAction(wc); // search boxes filter lists as you type
      r.page = await freshElements(rec);
    }
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ---------------------------------------------------------------- pointer tools

// The pointer tools (portal_click_at, portal_type_at) send real mouse and
// keyboard events through the Chrome DevTools Protocol, as a person's input
// would arrive: trusted events, routed by the browser to whichever frame is
// under the point, cross-site frames included. Before anything is sent, the
// element under the point is found and judged in its own frame (hitTestPoint).
//
// The debugger is attached for one action and detached after it, so nothing
// stays attached between calls. Focus is emulated while it is attached, so the
// page takes keyboard input without the window being focused: the operator
// can keep typing elsewhere, and the view can be one not on screen.

// Runs fn with the view's debugger attached and every cross-site frame's
// session known (sessions: frame id -> session id). Returns what fn returns,
// or { ok: false, error }.
async function withPageDebugger(wc, fn) {
  const dbg = wc.debugger;
  if (dbg.isAttached()) {
    return { ok: false, error: 'The page is busy with another pointer action, or DevTools is open on it. Try again in a moment, or close DevTools.' };
  }
  try {
    dbg.attach('1.3');
  } catch (e) {
    return { ok: false, error: 'Could not reach the page: ' + e.message };
  }
  const sessions = new Map();
  const onMessage = (_e, method, params) => {
    if (method === 'Target.attachedToTarget' && params && params.targetInfo) sessions.set(params.targetInfo.targetId, params.sessionId);
  };
  dbg.on('message', onMessage);
  const send = (method, params = {}, sessionId) => dbg.sendCommand(method, params, sessionId);
  try {
    // A cross-site frame's target id is its frame id. Its session is reported
    // before this command returns (checked against Electron 45).
    await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    return await fn({ send, sessions });
  } catch (e) {
    return { ok: false, error: 'The page did not answer: ' + e.message };
  } finally {
    dbg.removeListener('message', onMessage);
    try { dbg.detach(); } catch { /* already gone with the page */ }
  }
}

// Run on the node under the point, in its own frame: the control it belongs
// to (the closest actionable ancestor, since the point usually lands on a
// label or an icon inside a button) and the same verdicts portal_click and
// portal_type reach for a ref. A field's typed value is never read: the label
// comes from aria-label, title, placeholder or visible text only.
const POINT_CONTROL = "a[href], button, input, select, textarea, summary, [role=button], [role=tab], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=checkbox], [role=radio], [role=switch], [role=link], [role=option], [role=treeitem], [onclick], [contenteditable]";
const POINT_JUDGE = `function(){
  var node=this, el=node && node.nodeType===1 ? node : (node && node.parentElement);
  if(!el) return {tag:'', label:'', clickNav:false, clickWhy:'there is nothing at that point', entry:false, typeNav:false, typeWhy:'there is nothing at that point'};
  var act=el.closest(${JSON.stringify(POINT_CONTROL)})||el;
  var tag=act.tagName.toLowerCase(), type=(act.getAttribute('type')||'').toLowerCase();
  var label=String(act.getAttribute('aria-label')||act.getAttribute('title')||act.getAttribute('placeholder')||act.innerText||'').replace(/\\s+/g,' ').trim().slice(0,90);
  var click=(${NAV_CLASSIFY})(act), typed=(${NAV_CLASSIFY_INPUT})(act);
  var entry=tag==='textarea' || (tag==='input' && ['submit','button','checkbox','radio','reset','image','file','range','color','hidden'].indexOf(type)<0) || !!act.isContentEditable;
  return {tag:tag, type:type, role:(act.getAttribute('role')||''), label:label, password:type==='password', entry:entry,
    clickNav:!!click.nav, clickWhy:click.why, typeNav:!!typed.nav, typeWhy:typed.why};
}`;

// Before the click: guard the frame of the control that was hit. The
// browser routes a real click by its own hit test, which can briefly
// disagree with the DOM's (a blade sliding in, a frame just laid out). The
// control was judged, and for intent "navigate" let through with no ticket
// and no card, on what the DOM said was there, so a click that lands on
// anything else in this frame must not act: a window capture listener, the
// first to see the event, cancels any trusted press, release or click whose
// target is outside the control before the page's own handlers run. It also
// records whether the click reached the control. POINT_DELIVERED reads that
// and removes the guard.
//
// A click the browser routes into a different frame altogether is not seen
// here and cannot be stopped. hitTestPoint runs again just before the click
// to keep that window as small as it can be; see docs/DECISIONS.md.
const POINT_WATCH = `function(){
  var el=this && this.nodeType===1 ? this : (this && this.parentElement);
  if(!el) return false;
  var act=el.closest(${JSON.stringify(POINT_CONTROL)})||el, w={got:false, blocked:false, types:['pointerdown','mousedown','pointerup','mouseup','click','auxclick','dblclick','contextmenu']};
  w.fn=function(e){
    if(!e.isTrusted) return;
    var inside=e.target && (act===e.target || (e.target.nodeType===1 || e.target.nodeType===3) && act.contains(e.target));
    if(inside){ if(e.type==='click') w.got=true; return; }
    w.blocked=true; e.preventDefault(); e.stopImmediatePropagation();
  };
  for(var i=0;i<w.types.length;i++) window.addEventListener(w.types[i], w.fn, true);
  // Belt and braces: the guard takes itself off after 15 s even if nothing
  // ever reads it, so a pointer action that died half way can never leave
  // the operator's own clicks in this frame cancelled.
  var self=this;
  w.timer=setTimeout(function(){ for(var j=0;j<w.types.length;j++) window.removeEventListener(w.types[j], w.fn, true); if(self.__flightdeckClick===w) delete self.__flightdeckClick; }, 15000);
  this.__flightdeckClick=w;
  return true;
}`;
const POINT_DELIVERED = `function(){
  var w=this && this.__flightdeckClick;
  if(!w) return {got:false, blocked:false};
  clearTimeout(w.timer);
  for(var i=0;i<w.types.length;i++) window.removeEventListener(w.types[i], w.fn, true);
  delete this.__flightdeckClick;
  return {got:w.got, blocked:w.blocked};
}`;

// After the click: is the keyboard focus now in the control that was hit,
// in a frame that has the focus (with focus emulated, the frame the browser
// would send keys to)?
const POINT_HAS_FOCUS = `function(){
  var el=this && this.nodeType===1 ? this : (this && this.parentElement), a=document.activeElement;
  if(!el||!a||!document.hasFocus()) return false;
  var act=el.closest('input, textarea, [contenteditable]')||el;
  return a===act || act.contains(a);
}`;

function urlHost(u) {
  try { return new URL(u).hostname; } catch { return ''; }
}

// What is under the point (x, y in the top page's CSS pixels), followed down
// through embedded frames. Refuses a point inside a frame that is not
// drivable, or under one that is not (frameChainOk), so the pointer reaches
// no further than the element map does. Returns the judgement of
// POINT_JUDGE with the frame's host, plus where to find the node again
// (_sid, _objectId; internal, never returned to the agent), or { error }.
async function hitTestPoint({ send, sessions }, x, y) {
  let sid;
  let px = x;
  let py = y;
  for (let depth = 0; depth < 8; depth++) {
    await send('DOM.getDocument', { depth: 0 }, sid);
    const frames = frameIndex(await send('Page.getFrameTree', {}, sid));
    const hit = await send('DOM.getNodeForLocation', { x: px, y: py, includeUserAgentShadowDOM: false, ignorePointerEventsNone: false }, sid);
    // The top level's root is the page itself; an embedded frame's session
    // has that frame as its root, and it was checked as a frame on the way in.
    if (!frameChainOk(frames, hit.frameId, depth ? isDrivableFrameUrl : isDrivableUrl, isDrivableFrameUrl)) {
      return { error: 'Refused: that point is inside a frame that is not on a Microsoft admin portal.' };
    }
    const host = depth || frames.get(hit.frameId).parentId !== undefined ? urlHost(frames.get(hit.frameId).url) : '';
    const { node } = await send('DOM.describeNode', { backendNodeId: hit.backendNodeId }, sid);
    if ((node.nodeName === 'IFRAME' || node.nodeName === 'FRAME') && node.frameId) {
      // A frame from another site: the point carries on in its own session,
      // moved into the frame's own coordinates.
      const child = sessions.get(node.frameId);
      if (!child) return { error: 'That point is on an embedded frame the pointer cannot see into. Try portal_snapshot and portal_click.' };
      const box = await send('DOM.getBoxModel', { backendNodeId: hit.backendNodeId }, sid);
      const size = await send('Runtime.evaluate', { expression: '[innerWidth, innerHeight]', returnByValue: true }, child);
      const v = (size && size.result && size.result.value) || [];
      const p = pointInFrame(box && box.model && box.model.content, px, py, v[0], v[1]);
      if (!p) return { error: 'That point is on the edge of an embedded frame, or the frame is drawn scaled. Pick a point well inside the control.' };
      const childFrames = frameIndex(await send('Page.getFrameTree', {}, child));
      const root = [...childFrames.values()].find((f) => f.parentId === undefined);
      if (!root || !isDrivableFrameUrl(root.url)) return { error: 'Refused: that point is inside a frame that is not on a Microsoft admin portal.' };
      px = p.x;
      py = p.y;
      sid = child;
      continue;
    }
    const obj = await send('DOM.resolveNode', { backendNodeId: hit.backendNodeId }, sid);
    const judged = await send('Runtime.callFunctionOn', { objectId: obj.object.objectId, functionDeclaration: POINT_JUDGE, returnByValue: true }, sid);
    const r = (judged && judged.result && judged.result.value) || {};
    return { ...r, frame: host, _sid: sid, _objectId: obj.object.objectId, _backendNodeId: hit.backendNodeId, _frameId: hit.frameId };
  }
  return { error: 'That point is inside too many nested frames.' };
}

// What the agent is told it hit: the control's tag, role and label, and the
// frame it is in. Page text, fenced by the tool like the element map.
function hitSummary(hit) {
  return {
    tag: hit.tag + (hit.type ? ':' + hit.type : '') + (hit.role ? ' role=' + hit.role : ''),
    label: hit.label || '',
    ...(hit.frame ? { frame: hit.frame } : {}),
  };
}

// A mouse click at (x, y), top-page CSS pixels: move, press, release. The
// browser routes it to whatever frame is there, as it would a person's.
async function sendClick(send, x, y) {
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
  }
}

// One key, down and up. A key that produces text (Enter) goes down as a
// keyDown carrying it, so the page sees the character too.
async function sendKey(send, ev) {
  const base = { key: ev.key, code: ev.code, windowsVirtualKeyCode: ev.windowsVirtualKeyCode, modifiers: ev.modifiers || 0 };
  await send('Input.dispatchKeyEvent', ev.text ? { type: 'keyDown', ...base, text: ev.text } : { type: 'rawKeyDown', ...base });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

// The checks every pointer action shares: an open, drivable portal tab that
// is not a browse favorite, and a point on its latest screenshot. pin is the
// approval the gate recorded for this exact call (see _pointerPins in
// assistant.js), or null. A point approved on a card is checked against the
// control the card showed (pinMismatch) instead of the screenshot's 2-minute
// age, since the card may have waited longer, up to POINTER_PIN_MAX_MS.
// Returns { rec, wc, pt, pin } or { error }.
function pointerTarget(profileId, args, pin = null) {
  const rec = activeRecFor(profileId);
  if (!rec) return { error: 'No portal is open.' };
  const browseFav = browseFavoriteRefusal(rec);
  if (browseFav) return { error: browseFav };
  const wc = rec.view.webContents;
  if (!isDrivableUrl(wc.getURL())) return { error: 'Automation only on Microsoft admin portals.' };
  const carded = !!(pin && pin.node);
  const pt = pointOnPage(rec.pointerShot, args, { url: wc.getURL(), now: Date.now(), maxAgeMs: carded ? POINTER_PIN_MAX_MS : undefined });
  if (pt.error) return { error: pt.error };
  return { rec, wc, pt, pin: carded ? pin : null };
}

// How long after its screenshot an approved point may still be clicked: the
// card may wait longer than the screenshot's own 2 minutes, but an operator
// away for longer is asked again on a fresh picture.
const POINTER_PIN_MAX_MS = 10 * 60 * 1000;

// What identifies the control under a point for "is it still the one on the
// card". node is the element itself: its frame and the browser's id for the
// node, which stays the same across debugger sessions for as long as the
// element lives, so two look-alike buttons are not confused. sig is what it
// showed: tag, type, role, label and frame.
function hitSig(hit) {
  return [hit.tag, hit.type, hit.role, hit.label, hit.frame].map((v) => String(v || '')).join('|');
}
function hitNode(hit) {
  return `${hit._frameId || ''}:${hit._backendNodeId || ''}`;
}

// Looks at a point before an approval card is raised, so the card can show
// the control actually there and not only the agent's label for it. Sends
// nothing to the page but the hit test. Returns { hit, pin: { sig, node } }
// for the gate to keep with the approval, or { error }.
async function portalPeekAt(profileId, args) {
  const t = pointerTarget(profileId, args);
  if (t.error) return { error: t.error };
  const out = await withPageDebugger(t.wc, async (api) => {
    const hit = await hitTestPoint(api, t.pt.x, t.pt.y);
    if (hit.error) return { error: hit.error };
    return { hit: hitSummary(hit), pin: { sig: hitSig(hit), node: hitNode(hit) } };
  });
  return out && out.error ? { error: out.error } : out;
}

// The refusal when the control under an approved point is not the element
// the card showed.
function pinMismatch(t, hit) {
  if (!t.pin || (t.pin.node === hitNode(hit) && t.pin.sig === hitSig(hit))) return null;
  return { ok: false, hit: hitSummary(hit), error: 'The control at that point is no longer the one shown on the approval card, so nothing was sent. Take a fresh screenshot and try again.' };
}

// After a pointer action: the page settles, and a fresh screenshot (with a
// new id) goes back with the result, so the agent sees what its click did
// and picks the next point on a current picture.
async function afterPointer(rec, profileId, out) {
  rec.pointerShot = null;
  // A fresh picture after anything that reached the page, a click that went
  // astray included; a refusal sent nothing, so the old picture would do,
  // but it is cleared too so every point is read off a picture taken after
  // the last thing the agent tried.
  if (!out || !(out.ok || out.sent)) return out;
  await settleAfterAction(rec.view.webContents);
  const profile = profileById(profileId);
  if (profile) Object.assign(out, await takeShot(rec, profile, 'pointer'));
  return out;
}

// Puts POINT_WATCH's guard on the control that was hit, then hit-tests the
// point again: if something else is there now, the guard comes off and
// nothing is sent. The guard comes off on every way out but success, which
// hands it to the caller, who must take it off with readGuard in a finally.
// Returns {} or { error }.
async function guardAndRecheck(api, pt, hit) {
  await api.send('Runtime.callFunctionOn', { objectId: hit._objectId, functionDeclaration: POINT_WATCH, returnByValue: true }, hit._sid);
  let again;
  try {
    again = await hitTestPoint(api, pt.x, pt.y);
  } catch (e) {
    await readGuard(api.send, hit);
    throw e;
  }
  if (again.error || again._sid !== hit._sid || again._backendNodeId !== hit._backendNodeId) {
    await readGuard(api.send, hit);
    return { error: 'The page changed under that point while it was being checked, so nothing was sent. Take a fresh screenshot.' };
  }
  return {};
}

// Takes the guard off and says whether the click reached the control and
// whether one was cancelled. { gone: true } when the control's page could not
// be asked: it was replaced, which a click that navigates does. Never throws.
async function readGuard(send, hit) {
  try {
    const r = await send('Runtime.callFunctionOn', { objectId: hit._objectId, functionDeclaration: POINT_DELIVERED, returnByValue: true }, hit._sid);
    return (r && r.result && r.result.value) || {};
  } catch {
    return { gone: true };
  }
}

// A refusal's reason, from the page's own attributes, goes to the agent
// inside the fenced control description rather than in the error text.
function refusedHit(hit, why) {
  return { ...hitSummary(hit), why: String(why || '').slice(0, 120) };
}

// portal_click_at: a real click at a point on the latest screenshot. With
// navOnly (intent "navigate", no ticket and no card), the control under the
// point must be one NAV_CLASSIFY calls navigation, judged in its own frame
// before the click is sent.
async function portalClickAt(profileId, args, navOnly = false, pin = null) {
  const t = pointerTarget(profileId, args, pin);
  if (t.error) return { ok: false, error: t.error };
  const out = await withPageDebugger(t.wc, async ({ send, sessions }) => {
    const hit = await hitTestPoint({ send, sessions }, t.pt.x, t.pt.y);
    if (hit.error) return { ok: false, error: hit.error };
    if (navOnly && !hit.clickNav) {
      return { ok: false, notNavigation: true, hit: refusedHit(hit, hit.clickWhy), error: 'Refused: this was called with intent "navigate" but the control at that point can act (see why below). Call it again with intent "change" and a ticket.' };
    }
    const changed = pinMismatch(t, hit);
    if (changed) return changed;
    const guard = await guardAndRecheck({ send, sessions }, t.pt, hit);
    if (guard.error) return { ok: false, hit: hitSummary(hit), error: guard.error };
    let started = false;
    let failure = null;
    let d = {};
    try {
      await send('Emulation.setFocusEmulationEnabled', { enabled: true });
      started = true;
      await sendClick(send, t.pt.x, t.pt.y);
    } catch (e) {
      failure = e;
    } finally {
      d = await readGuard(send, hit);
      await send('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
    }
    if (failure) {
      return started
        ? { ok: false, sent: true, hit: hitSummary(hit), error: 'The page stopped answering while the click was being sent, so it may or may not have happened. Look at the attached screenshot before trying again.' }
        : { ok: false, hit: hitSummary(hit), error: 'The page did not answer, so nothing was sent: ' + failure.message };
    }
    // The control's page was replaced straight after the click, which is
    // what a click that navigates does: sent, very likely worked, not
    // confirmed. Reported as done, with the screenshot to check, so the
    // agent does not repeat a click that already acted.
    if (d.gone) return { ok: true, unconfirmed: true, hit: hitSummary(hit) };
    // Not delivered: the click was sent, so the result says so and a fresh
    // screenshot goes back with it; the agent must look at what happened
    // before it tries again, not assume nothing did.
    if (!d.got) {
      return {
        ok: false, sent: true, hit: hitSummary(hit),
        error: d.blocked
          ? 'The click landed beside that control and was cancelled, so nothing in that frame acted on it. The page may still have been settling. Look at the attached screenshot before trying again.'
          : 'The click was sent, but that control did not receive it: something may have moved over it or the page was still settling. Look at the attached screenshot to see what happened before trying again.',
      };
    }
    return { ok: true, hit: hitSummary(hit) };
  });
  return afterPointer(t.rec, profileId, out);
}

// portal_type_at: click into the text field at a point, replace what it
// holds with text (unless append), then optionally press one key from the
// short list (keyEvent). Refused on a password field and on anything that is
// not a text field. With navOnly the field must be a search or filter box
// (NAV_CLASSIFY_INPUT) and the key Tab or Escape. The text goes in only when
// the click reached that field and the keyboard focus is in it, in a frame
// that has the focus.
const NAV_KEYS = new Set(['Tab', 'Escape']);
async function portalTypeAt(profileId, args, navOnly = false, pin = null) {
  const a = args || {};
  const key = a.key ? keyEvent(a.key) : null;
  if (a.key && !key) return { ok: false, error: 'That key is not one portal_type_at can press.' };
  // Enter can submit the form a "search" box sits in, and an arrow key can
  // pick an option in a combobox, so neither is navigation however the field
  // is labelled. With intent "navigate" only Tab and Escape, which move focus
  // or close a menu, may follow the text.
  if (navOnly && key && !NAV_KEYS.has(a.key)) {
    return { ok: false, notNavigation: true, error: `Refused: pressing ${a.key} can submit or choose something, so it is not navigation. Leave key out (search boxes filter as you type), or call it again with intent "change" and a ticket.` };
  }
  const t = pointerTarget(profileId, a, pin);
  if (t.error) return { ok: false, error: t.error };
  const out = await withPageDebugger(t.wc, async ({ send, sessions }) => {
    const hit = await hitTestPoint({ send, sessions }, t.pt.x, t.pt.y);
    if (hit.error) return { ok: false, error: hit.error };
    if (hit.password) return { ok: false, hit: hitSummary(hit), error: 'Refused: will not type into a password field.' };
    if (!hit.entry) return { ok: false, hit: hitSummary(hit), error: 'That point is not on a text field. Pick a point inside the field.' };
    if (navOnly && !hit.typeNav) {
      return { ok: false, notNavigation: true, hit: refusedHit(hit, hit.typeWhy), error: 'Refused: this was called with intent "navigate" but that field is not a search or filter box (see why below), so typing there enters data. Call it again with intent "change" and a ticket.' };
    }
    const changed = pinMismatch(t, hit);
    if (changed) return changed;
    const guard = await guardAndRecheck({ send, sessions }, t.pt, hit);
    if (guard.error) return { ok: false, hit: hitSummary(hit), error: guard.error };
    let started = false;
    let typed = false;
    let d = {};
    let guarded = true;
    const unguard = async () => {
      if (!guarded) return;
      guarded = false;
      d = await readGuard(send, hit);
    };
    try {
      await send('Emulation.setFocusEmulationEnabled', { enabled: true });
      started = true;
      await sendClick(send, t.pt.x, t.pt.y);
      await unguard();
      // Typing goes wherever the keyboard focus is, so it goes in only when
      // the click reached the field and the focus is in it, in a frame that
      // has the focus: a click the browser routed into another frame leaves
      // this frame's activeElement as it was, but takes the focus with it.
      const focus = d.got
        ? await send('Runtime.callFunctionOn', { objectId: hit._objectId, functionDeclaration: POINT_HAS_FOCUS, returnByValue: true }, hit._sid)
        : null;
      if (!(focus && focus.result && focus.result.value === true)) {
        return { ok: false, sent: true, hit: hitSummary(hit), error: 'The click did not put the cursor in that field, so nothing was typed. Look at the attached screenshot before trying again.' };
      }
      typed = true;
      if (a.append !== true) await sendKey(send, SELECT_ALL);
      if (a.text) await send('Input.insertText', { text: String(a.text) });
      if (key) await sendKey(send, key);
    } catch (e) {
      return started
        ? { ok: false, sent: true, hit: hitSummary(hit), error: (typed ? 'The page stopped answering while typing, so the field may hold part of the text.' : 'The page stopped answering after the click, so nothing was typed.') + ' Look at the attached screenshot before trying again.' }
        : { ok: false, hit: hitSummary(hit), error: 'The page did not answer, so nothing was sent: ' + e.message };
    } finally {
      await unguard();
      await send('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
    }
    return { ok: true, hit: hitSummary(hit) };
  });
  return afterPointer(t.rec, profileId, out);
}

// ---------------------------------------------------------------- shortcuts

function handleShortcut(input) {
  // Push-to-talk comes first, because it acts on key releases too, and every
  // shortcut below ignores those. Only while voice is on: with it off the key
  // is not claimed and nothing is sent, so the portals keep their own
  // Ctrl+Shift+Space (contract K-KEY).
  const ptt = talkKey(input, pttLatch, !!store && store.data.voiceEnabled === true);
  pttLatch = ptt.latch;
  if (ptt.send) sendPtt(ptt.send);
  if (ptt.cueHold !== null) sendCueHold(ptt.cueHold);
  if (ptt.handled) return true;
  if (input.type !== 'keyDown') return false;
  const ctrl = input.control || input.meta;
  const key = input.key.toLowerCase();
  const rec = activeViewRec();
  // Ctrl+` shows or hides the terminal panel from wherever the keyboard is: the
  // app chrome, a terminal, or a portal page.
  if (terminals.isToggleKey(input)) return toggleTerminalPanel(), true;
  if (ctrl && key === 'w') return closeActiveTab(), true;
  if (ctrl && key === 'k') return win.webContents.send('command-palette'), true;
  // The profile quick switch: the same palette, listing recent profiles. Taken here so it
  // works from a portal page too; the page only draws the list and asks main to switch.
  // Like Ctrl+K, it is claimed from the portals: a page with its own Ctrl+Shift+P (a
  // code editor's command palette) does not receive it.
  if (ctrl && input.shift && key === 'p') return win.webContents.send('profile-quick-switch'), true;
  if (ctrl && /^[1-9]$/.test(key)) return switchToOpenIndex(parseInt(key, 10) - 1), true;
  if (ctrl && key === 'tab') return cycleTab(input.shift ? -1 : 1), true;
  // With no portal on screen (the Dashboard and the other app panels), the page
  // refreshes what the panel shows instead; a panel with nothing to re-read
  // ignores it.
  if (key === 'f5' || (ctrl && key === 'r')) {
    if (rec) rec.view.webContents.reload();
    else win.webContents.send('panel-refresh');
    return true;
  }
  if (input.alt && key === 'arrowleft') return nav('back'), true;
  if (input.alt && key === 'arrowright') return nav('forward'), true;
  if (ctrl && (key === '=' || key === '+')) return zoom(0.5), true;
  if (ctrl && key === '-') return zoom(-0.5), true;
  if (ctrl && key === '0') return zoom(null), true;
  // The app shipped with no way to see a renderer fault. When the chrome
  // misbehaves the operator needs the console for the WINDOW, not for whichever
  // portal happens to be focused, so this deliberately targets win rather than
  // the active view. F12 alone is left to the portals, which are real browsers.
  if (ctrl && input.shift && key === 'i') return win.webContents.toggleDevTools(), true;
  // Operator escape hatch for the phantom-caption / dead-click-band bug: force
  // the caption overlay, jiggle every portal view's bounds so Chromium rebuilds
  // its input-routing data, and write a labeled geometry snapshot to the log.
  if (ctrl && input.shift && key === 'l') return layoutReset(), true;
  return false;
}

function layoutReset() {
  if (!win || win.isDestroyed()) return;
  try { win.setTitleBarOverlay({ color: '#0b0c0e', symbolColor: '#e6e6e6', height: BAR_H }); } catch {}
  // A same-rect setBounds is a no-op to Chromium, so nudge by one pixel and
  // put it back. This forces the view's hit-test region to be recomputed,
  // which is the part that goes stale when the window crosses monitors with
  // different scale factors.
  for (const [, rec] of views) {
    try {
      const b = rec.view.getBounds();
      rec.view.setBounds({ ...b, height: Math.max(1, b.height - 1) });
      rec.view.setBounds(b);
    } catch {}
  }
  showActiveView();
  appendDiag('layout-reset requested by operator ' + geomLine());
}

function zoom(delta) {
  // Ctrl+0 also resets the app chrome, not just the portal. A stray Ctrl+scroll
  // over the banner or a panel zooms the renderer, which grows every CSS
  // dimension while the portal view keeps its old bounds; this is the way back.
  if (delta === null) {
    try { win.webContents.setZoomLevel(0); } catch {}
    showActiveView(); // re-lay out against the restored zoom
  }
  const rec = activeViewRec();
  if (!rec) return;
  const wc = rec.view.webContents;
  wc.setZoomLevel(delta === null ? 0 : wc.getZoomLevel() + delta);
}

function activeViewRec() {
  const profile = store.activeProfile();
  const tabsRec = store.tabs(profile.id);
  return tabsRec.active ? views.get(tabKey(profile.id, tabsRec.active)) : null;
}

// ---------------------------------------------------------------- tabs/views

// A tab is an instance of a portal: { tid, portalId }. tid === portalId for the
// first (primary) instance so existing sessions and prewarmed views keep their
// keys; extra instances of the same portal get tid = "<portalId>#2", "#3", ...
// This lets the same portal be open more than once in one profile.
function normOpen(tabsRec) {
  tabsRec.open = (tabsRec.open || [])
    .map((t) => (typeof t === 'string' ? { tid: t, portalId: t } : t))
    .filter((t) => t && t.portalId && t.tid);
  return tabsRec;
}
function newTid(tabsRec, portalId) {
  if (!tabsRec.open.some((t) => t.tid === portalId)) return portalId;
  let n = 2;
  while (tabsRec.open.some((t) => t.tid === `${portalId}#${n}`)) n++;
  return `${portalId}#${n}`;
}

function createView(profile, portal, url, tid = portal.id) {
  const key = tabKey(profile.id, tid);
  // A view made again for a tab the reaper closed is the price of reaping: the
  // page reloads. Counted for flightdeck-perf.log (see reapStats).
  if (reapStats.closed.delete(key)) reapStats.reopened++;
  const view = new WebContentsView({
    webPreferences: {
      partition: portal.browser ? browsePartitionFor(profile.id) : partitionFor(profile.id),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false, // portals are admin consoles; skip the spellcheck overhead
      backgroundThrottling: true, // throttle timers/rendering in hidden portals to free CPU
    },
  });
  const rec = { view, profileId: profile.id, portalId: portal.id, tid, title: portal.name, url, loading: true, error: null, manualFill: null, browser: !!portal.browser, lastUsed: Date.now() };
  views.set(key, rec);
  if (!portal.browser) {
    rec.manualFill = autofill.attach(
      view.webContents,
      async () => {
        const p = store.data.profiles.find((x) => x.id === profile.id);
        if (!p) return null;
        return { username: p.username || '', password: await vault.getPassword(profile.id), autofill: p.autofill !== false };
      },
      // The gate that caps automatic sign-in submits is keyed by the PROFILE,
      // not by this view: views are destroyed and rebuilt by the reaper, by
      // selecting a tab and by a tab restore, and a per-view gate would hand
      // out a fresh automatic submit every time one came back. The cloud keeps
      // the saved credential to this profile's own cloud's sign-in page.
      { key: profile.id, cloud: profile.cloud, onNotice: (notice) => { if (setAutofillNotice(profile.id, notice)) pushState(); } },
    );
  }
  win.contentView.addChildView(view);
  view.setBounds(viewBounds());
  view.setVisible(false);

  const wc = view.webContents;
  wc.setWindowOpenHandler((details) => {
    // A link to another admin center (the "All admin centers" list, a card that
    // opens Intune from Entra) lands in a tab beside the others. Everything
    // else keeps the popup window, because a sign-in popup needs one: see
    // src/popup-routing.js for what counts. Only for a portal in the profile on
    // screen (a popup from a profile in the background stays a window, since
    // building a tab there would switch what that profile shows), and never
    // from a Web browser tab, whose pages are not portals.
    const target = !portal.browser && isPlainLink(details) && store.activeProfile().id === profile.id
      ? portalForPopup(profile.cloud, details.url, wc.getURL())
      : null;
    // A page script can call window.open in a loop, and a tab is a whole view,
    // far heavier than a popup. One tab per second per page, and no more than
    // MAX_LINK_TABS open in the profile; past either, the request falls back to
    // the popup window, which the operator can see and close.
    const now = Date.now();
    if (target && now - (rec.lastLinkTab || 0) >= 1000 && normOpen(store.tabs(profile.id)).open.length < MAX_LINK_TABS) {
      rec.lastLinkTab = now;
      // After the handler returns: it must answer 'deny' before a tab is built.
      setImmediate(() => openPortalAsTab(profile, target, details.url));
      return { action: 'deny' };
    }
    return {
      action: 'allow',
      overrideBrowserWindowOptions: { autoHideMenuBar: true, width: 620, height: 720 },
    };
  });
  wc.on('page-title-updated', (_e, title) => {
    rec.title = title;
    pushState();
  });
  const onNav = (_e, navUrl, ...rest) => {
    // did-navigate-in-page passes (event, url, isMainFrame, ...)
    if (rest.length && rest[0] === false) return;
    const was = rec.url;
    rec.url = navUrl;
    rec.error = null;
    pushState();
    // A navigation that LEFT the cloud's Microsoft login host is what a
    // completed portal sign-in looks like, and it is the moment the account
    // behind this profile's session can have changed. Only a portal view: a
    // browser tab runs in a different partition and signs nothing in here.
    if (!rec.browser && signin.completedSignIn(was, navUrl, authorityHostOf(profile.cloud))) {
      noticeSignIn(rec.profileId, 'a portal sign-in finished in this profile', { signedIn: true });
    }
  };
  wc.on('did-navigate', onNav);
  wc.on('did-navigate-in-page', onNav);
  wc.on('did-start-loading', () => {
    rec.loading = true;
    pushState();
  });
  wc.on('did-stop-loading', () => {
    rec.loading = false;
    pushState();
  });
  wc.on('did-fail-load', (_e, code, desc, failedUrl, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3 = aborted (redirects etc.)
    rec.loading = false;
    rec.error = { code, desc, url: failedUrl || rec.url };
    showActiveView();
    pushState();
  });
  wc.on('render-process-gone', (_e, details) => {
    // The portal, tab and reason only: the URL names the tenant.
    diag('portal process gone: ' + rec.portalId + ' tab ' + rec.tid + ', ' + details.reason + ' (exit ' + details.exitCode + ')');
    rec.error = { code: 0, desc: `Portal process gone (${details.reason})`, url: rec.url };
    showActiveView();
    pushState();
  });
  wc.on('before-input-event', (event, input) => {
    if (handleShortcut(input)) event.preventDefault();
  });
  // THE phantom-caption fix, after two releases of fixing the wrong layer.
  // Microsoft's portals ship as installable PWAs with window-controls-overlay
  // support, and their header CSS declares -webkit-app-region: drag. In a
  // normal browser tab that property is inert. Inside this frameless window,
  // Electron collects draggable regions from embedded WebContentsViews too,
  // offset by the view's bounds - so the PORTAL'S OWN TOP BAR registered as
  // this window's TITLE BAR. Result: the portal's search row ate every click,
  // double-clicking it un-maximized the window, and right-clicking it showed
  // the system Restore/Minimize/Close menu. It survived the caption-overlay
  // re-assertion (2.21.2) and the app-chrome drag-region confinement (2.21.4)
  // because the app's own chrome was never the source.
  //
  // User-origin CSS with !important outranks the page's styles, and dom-ready
  // fires again on every navigation so it holds across portal moves. A portal
  // page never has a legitimate claim on this window's caption.
  wc.on('dom-ready', () => {
    wc.insertCSS('* { -webkit-app-region: no-drag !important; app-region: no-drag !important; }', { cssOrigin: 'user' })
      .catch((err) => appendDiag('no-drag inject failed for ' + rec.portalId + ': ' + (err && err.message)));
  });
  wc.on('context-menu', (_e, params) => {
    const items = [
      { label: 'Back', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() },
      { label: 'Forward', enabled: wc.navigationHistory.canGoForward(), click: () => wc.navigationHistory.goForward() },
      { label: 'Reload', click: () => wc.reload() },
      { type: 'separator' },
    ];
    if (params.linkURL) {
      items.push(
        { label: 'Copy link', click: () => copyText(params.linkURL) },
        { label: 'Open link in browser', click: () => openWebLink(params.linkURL) },
        { type: 'separator' }
      );
    }
    if (params.selectionText) {
      items.push({ label: 'Copy', role: 'copy' }, { type: 'separator' });
    }
    items.push({ label: 'Copy page URL', click: () => copyText(rec.url || '') });
    Menu.buildFromTemplate(items).popup({ window: win });
  });

  // A favorite off the Microsoft admin hosts is a browser tab too (the browse
  // partition, no autofill, the address bar, no sign-in follow, all chosen by
  // portal.browser above), but it opens on its own page, not the start page.
  if (portal.browser && !portal.favorite) {
    wc.loadFile(path.join(__dirname, 'renderer', 'browser-start.html'));
  } else {
    wc.loadURL(url);
  }
  return rec;
}

// Open a portal, reusing an existing instance if one is already open (so
// clicking a portal that is already open just switches to it). Use
// openPortalNew to force a second instance.
function openPortal(portalId) {
  const profile = store.activeProfile();
  const tabsRec = normOpen(store.tabs(profile.id));
  const existing = tabsRec.open.find((t) => t.portalId === portalId);
  if (existing) return selectTab(existing.tid);
  openPortalNew(portalId);
}

// Always open a fresh instance of the portal.
async function openPortalNew(portalId) {
  const cloud = store.data.activeCloud;
  const profile = store.activeProfile();
  // A favorite opens only under a tenant profile of the cloud it is pinned in.
  // The Dashboard, the Centers and Mailboxes draw no Favorites button, but
  // 'open-portal' takes any id from the page, and under the Dashboard the cloud
  // selected can be GCC High while the Dashboard's own partition is Commercial.
  if (favorites.isFavId(portalId) && (profile.kind || profile.cloud !== cloud)) return;
  const portal = portalFor(cloud, portalId, profile);
  if (!portal) return;
  // A SharePoint host we have not resolved yet: ask the directory before
  // falling back, so GCC High (which has no documented redirect) still opens.
  if (portal.urlTemplate && portal.urlTemplate.includes('{spo}') && !signin.cachedSpoPrefix(profile)) {
    await resolveSpoPrefix(profile);
  }
  const url = resolvePortalUrl(portal, profile);
  if (!url) {
    win.webContents.send('need-tenant', { portalId, portalName: portal.name, profileId: profile.id });
    return;
  }
  const tabsRec = normOpen(store.tabs(profile.id));
  const tid = newTid(tabsRec, portalId);
  tabsRec.open.push({ tid, portalId });
  tabsRec.active = tid;
  store.save();
  if (!views.has(tabKey(profile.id, tid))) createView(profile, portal, url, tid);
  showActiveView();
  pushState();
}

// Tabs in one profile past which a page's link opens a popup window instead.
const MAX_LINK_TABS = 12;

// A new tab on `portal` at an address a page linked to, in the profile that page
// belongs to. Always a new instance, as a browser would: the link carries a
// page of its own, and loading it into a tab the operator already has open
// would throw away what they were doing there. The tab list stores only the
// portal, so after a restart the tab opens on the portal's home page, not on
// the page that was linked.
function openPortalAsTab(profile, portal, url) {
  if (!win || win.isDestroyed() || store.activeProfile().id !== profile.id) return;
  const tabsRec = normOpen(store.tabs(profile.id));
  const tid = newTid(tabsRec, portal.id);
  tabsRec.open.push({ tid, portalId: portal.id });
  tabsRec.active = tid;
  store.save();
  if (!views.has(tabKey(profile.id, tid))) createView(profile, portal, url, tid);
  showActiveView();
  pushState();
}

// ---------------------------------------------------------------- local (operator-private) sites

// Read the operator's local-portals.json out of app data, check it, and let
// the entries that pass in. Runs once at startup, after the profiles exist:
// every entry names the profile it opens under, and an entry naming a profile
// that is not here (or is in another cloud) is ignored entirely.
//
// A copy still sitting in src is a seed from an older build. It is copied to
// app data once and then never read again, and never deleted: in a packaged
// app it lives inside app.asar, which this must not touch.
function loadLocalPortals() {
  const { configured, notes } = localPortals.load({
    dir: app.getPath('userData'),
    seed: path.join(__dirname, localPortals.FILE_NAME),
  });
  const checked = localPortals.validate(configured, {
    clouds: CLOUDS.map((c) => c.id),
    categories: CATEGORY_ORDER,
    builtinIds: builtinIds(),
    profiles: store.data.profiles,
  });
  for (const line of [...notes, ...checked.notes]) appendDiag('local portals: ' + line);
  applyLocalPortals(checked.entries);
  localNav = localPortals.navEntries(checked.entries);
  localEntries = checked.entries;
  // The broker is told AFTER validation and from nowhere else, so an entry
  // that did not pass cannot have a token minted for it. It is called again
  // here on every load rather than once, so removing an app from the file
  // retires its tokens as well as its tools.
  if (graphAuth) graphAuth.setApps(localPortals.allApiApps(checked.entries));
}

// A local nav button was pressed. It always lands on the profile the entry is
// bound to, so the site opens in that profile's partition and under the
// Microsoft sign-in it already holds. If getting there costs something on the
// profile being left, the operator is told what ends and nothing happens
// unless they agree.
async function openLocalNav(entryId) {
  const entry = localNav.find((e) => e.id === entryId);
  if (!entry) return;
  const target = store.data.profiles.find((p) => p.id === entry.profile);
  // Checked at load, checked again here: a profile deleted since startup ends
  // the same way an unknown one does, with nothing opened.
  if (!target || target.kind || target.cloud !== entry.cloud) return;
  const current = store.activeProfile();
  const agreement = assistantAgreementActive(current.id);
  const plan = localPortals.switchPlan({
    entry,
    activeProfileId: current.id,
    activeProfileName: current.name,
    targetName: target.name,
    agreement,
    engine: assistant ? assistant.busyEngine(current.id) : null,
  });
  if (plan.confirm) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      buttons: ['Switch and open', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      title: 'Open ' + entry.name,
      message: plan.confirm,
      detail: entry.name + ' only ever opens under ' + target.name + ', so it uses the Microsoft sign-in that profile holds.',
    });
    if (response !== 0) return; // declined: change nothing
  }
  if (plan.needsSwitch) selectProfile(target.id);
  openPortal(entry.id);
}

// Whether a low-risk agreement is running on this profile right now. An ended
// agreement whose summary is still waiting is not one: it has already ended,
// and switching away costs it nothing.
function assistantAgreementActive(profileId) {
  try {
    const state = assistant ? assistant.lowriskState(profileId) : null;
    return !!(state && state.agreement && state.agreement.status === 'active');
  } catch {
    return false;
  }
}

function selectTab(tid) {
  const profile = store.activeProfile();
  const tabsRec = normOpen(store.tabs(profile.id));
  const entry = tabsRec.open.find((t) => t.tid === tid);
  if (!entry) return;
  tabsRec.active = tid;
  store.save();
  const key = tabKey(profile.id, tid);
  if (!views.has(key)) {
    const portal = portalFor(store.data.activeCloud, entry.portalId, profile);
    const url = portal && resolvePortalUrl(portal, profile);
    if (url) createView(profile, portal, url, tid);
  }
  showActiveView();
  pushState();
}

// Release background portal renderers nobody is using.
//
// Runs on a timer because the pressure builds silently: every open tab is a
// Chromium renderer, and before this nothing ever gave one back short of the
// operator closing the tab. Across a multi-day session on several tenants that
// ends in commit exhaustion, where Windows refuses allocations and the app
// appears to crash while leaving no crash behind.
//
// The decision itself lives in viewreaper.js so it can be tested without a
// packaged build; this only gathers the facts and carries out the verdict.
function reapViews() {
  if (!views.size) return;

  // An active tab is protected where losing it would break something: the
  // profile on screen, and any profile with a run in flight, since the
  // assistant drives portals through activeRecFor(profileId) and a background
  // profile can have an agent working in it right now.
  //
  // It is NOT protected merely for having been visited. That was the old rule,
  // and it meant every profile an operator opened kept one Chromium renderer
  // for the rest of the session, outside the MAX_VIEWS cap, so a day across ten
  // tenants walked the machine into commit exhaustion - the exact failure this
  // file exists to prevent. A background profile with nothing running reloads
  // its tab when the operator returns to it, which selectTab already handles.
  let activeKeys;
  try {
    const onScreen = store.activeProfile();
    activeKeys = protectedKeys(
      store.data.profiles.map((p) => ({ id: p.id, active: (store.tabs(p.id) || {}).active })),
      {
        onScreenId: onScreen && onScreen.id,
        // A run in flight protects its profile. protectedKeys counts anything it
        // cannot answer as busy, which is the safe direction here.
        isBusy: (id) => !!(assistant && assistant.busyEngine(id)),
        keyOf: tabKey,
      },
    );
  } catch (err) {
    // If the tab state cannot be read, protect everything rather than guess.
    appendDiag('view reap skipped, tab state unreadable: ' + ((err && err.message) || err));
    return;
  }

  const snapshot = [];
  for (const [key, rec] of views) {
    let loading = true; // a view we cannot inspect is treated as busy
    try { loading = rec.view.webContents.isLoading(); } catch {}
    snapshot.push({ key, lastUsed: rec.lastUsed || 0, loading, isProfileActive: activeKeys.has(key) });
  }

  const drop = pickEvictions(snapshot);
  if (!drop.length) return;
  appendDiag('reaping ' + drop.length + ' idle portal view(s) of ' + views.size + ': ' + drop.join(', '));
  for (const key of drop) {
    destroyView(key);
    reapStats.closed.add(key);
    reapStats.reaped++;
  }
}

// What reaping costs and saves, for flightdeck-perf.log: how many tabs the
// reaper closed, and how many of those the operator (or an agent) opened
// again, each of which reloaded its page. Counts since the last perf snapshot;
// `closed` holds the keys still closed, so a reopen is matched to its reap. A
// key leaves `closed` when reopened; one never reopened stays for the session,
// which is at most one entry per tab ever opened.
const reapStats = { reaped: 0, reopened: 0, closed: new Set() };

function destroyView(key) {
  const rec = views.get(key);
  if (!rec) return;
  views.delete(key);
  try {
    win.contentView.removeChildView(rec.view);
    rec.view.webContents.close();
  } catch (err) {
    diag('view close failed:', err.message);
  }
}

function closeTab(tid) {
  const profile = store.activeProfile();
  const tabsRec = normOpen(store.tabs(profile.id));
  const idx = tabsRec.open.findIndex((t) => t.tid === tid);
  const key = tabKey(profile.id, tid);
  if (idx < 0) {
    if (views.has(key)) destroyView(key);
    showActiveView();
    pushState();
    return;
  }
  const wasActive = tabsRec.active === tid;
  tabsRec.open.splice(idx, 1);
  if (views.has(key)) destroyView(key);
  if (wasActive) {
    const next = tabsRec.open[Math.min(idx, tabsRec.open.length - 1)];
    if (next) {
      store.save();
      selectTab(next.tid); // creates the neighbor's view if it was lazily restored
      return;
    }
    tabsRec.active = null;
  }
  store.save();
  showActiveView();
  pushState();
}

function closeActiveTab() {
  const tabsRec = normOpen(store.tabs(store.activeProfile().id));
  if (tabsRec.active) closeTab(tabsRec.active);
}

function cycleTab(dir) {
  const tabsRec = normOpen(store.tabs(store.activeProfile().id));
  if (tabsRec.open.length < 2) return;
  const i = tabsRec.open.findIndex((t) => t.tid === tabsRec.active);
  const next = tabsRec.open[(i + dir + tabsRec.open.length) % tabsRec.open.length];
  selectTab(next.tid);
}

// Switch to the Nth currently-open tab (Ctrl+1..9).
function switchToOpenIndex(idx) {
  const t = normOpen(store.tabs(store.activeProfile().id)).open[idx];
  if (t) selectTab(t.tid);
}

function nav(action) {
  const rec = activeViewRec();
  if (!rec) return;
  const wc = rec.view.webContents;
  if (action === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
  else if (action === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
  else if (action === 'reload') {
    if (rec.error) {
      rec.error = null;
      // A view that never reached a page goes back to its portal's address,
      // when its tab still resolves for the profile on screen.
      const profile = store.activeProfile();
      const portal = rec.url ? null : portalFor(store.data.activeCloud, rec.portalId, profile);
      const url = rec.url || (portal && resolvePortalUrl(portal, profile));
      if (url) wc.loadURL(url);
      showActiveView();
    } else wc.reload();
  } else if (action === 'stop') wc.stop();
  pushState();
}

// ---------------------------------------------------------------- cloud/profile

// Which workspace is on screen: Mailboxes ('email'), the Playbook Center
// ('playbook'), the Ticket Center ('ticket'), the Dashboard ('dashboard'), or
// a cloud's tenant workspace (null). store.activeProfile() reads the four
// flags, Dashboard first, so at most one may ever be true; setting all four
// together here is what guarantees it.
const VIEW_FLAGS = { email: 'emailActive', playbook: 'playbookActive', ticket: 'ticketActive', dashboard: 'dashboardActive' };
function setActiveView(kind) {
  for (const [k, flag] of Object.entries(VIEW_FLAGS)) store.data[flag] = k === kind;
}

function selectCloud(cloudId) {
  if (!CLOUDS.some((c) => c.id === cloudId)) return;
  setActiveView(null); // leaving Mailboxes, a Center or the Dashboard
  store.data.activeCloud = cloudId;
  ensureProfileWorkspace(store.ensureDefaultProfile(cloudId));
  store.save();
  restoreProfileTabs();
  showActiveView();
  pushState();
}

function selectProfile(profileId) {
  const profile = store.data.profiles.find((p) => p.id === profileId);
  if (!profile) return;
  if (profile.kind === 'email') {
    setActiveView('email'); // keep the current cloud; the Email agent overrides
    store.save();
    showActiveView();
    pushState();
    return;
  }
  setActiveView(null);
  store.data.activeCloud = profile.cloud;
  store.data.activeProfileByCloud[profile.cloud] = profileId;
  store.save();
  restoreProfileTabs();
  showActiveView();
  pushState();
  // The operator has come back to this profile, which is one of the three
  // moments its portal session is worth asking about. Event-driven and cheap:
  // it returns at once unless the profile actually holds a sign-in.
  noticeSignIn(profileId, 'this profile became the active one');
}

// The dedicated Email agent: a special profile (kind 'email') that holds the
// connected mailboxes and a comms-only assistant, walled off from the tenant
// admin profiles.
function ensureEmailProfile() {
  let em = store.data.profiles.find((p) => p.kind === 'email');
  if (!em) {
    em = { id: 'mailboxes', kind: 'email', name: 'Mailboxes', cloud: 'commercial', tenant: '', username: '', autofill: false, contextDirs: [] };
    store.data.profiles.push(em);
    ensureProfileWorkspace(em);
    store.save();
  }
  return em;
}

function openMailboxes() {
  ensureEmailProfile();
  setActiveView('email');
  store.save();
  showActiveView();
  pushState();
}

// The Dashboard: a cloud-neutral workspace (kind 'dashboard') that shows the
// operator's own day - their open tickets and their own calendar. Everything it
// displays comes from mailboxes the operator explicitly switched on in
// Mailboxes. For a mailbox with Calendar edits on, the page also writes the
// operator's own appointments, by hand, through main (writeCalendar and
// calendar-write.js). Its assistant still has no tenant access and no calendar
// access of any kind, read or write.
function ensureDashboardProfile() {
  let db = store.data.profiles.find((p) => p.kind === 'dashboard');
  if (!db) {
    db = { id: 'dashboard', kind: 'dashboard', name: 'Dashboard', cloud: 'commercial', tenant: '', username: '', autofill: false, contextDirs: [] };
    store.data.profiles.push(db);
    ensureProfileWorkspace(db);
    store.save();
  }
  return db;
}

function openDashboard() {
  ensureDashboardProfile();
  setActiveView('dashboard');
  store.save();
  showActiveView();
  pushState();
}

// Every calendar the operator has switched on, read through the per-profile
// token broker and merged for the pane by calendar.readAll, which is where the
// residency gate and the per-mailbox tagging live and are tested. The residency
// gate runs in that fetch path, before any mailbox is read: this is a Microsoft
// read that reaches no agent tool, so without it a mailbox pinned to another
// Claude account would be read under whatever account happened to be active.
//
// opts is { start: 'YYYY-MM-DD' or null for today, days: 1 to 14, windowUtc?:
// { start, end } }; callers that pass nothing get today and 8 days, as before.
// Anything else is refused whole rather than clamped or defaulted: a read of
// the wrong window still succeeds, and the page would draw it under the label
// of the week it asked for. windowUtc is the page's own idea of that window;
// when main's differs, the time zone changed under the running app and nothing
// is read (calendar.windowUtcMismatch says why).
//
// A mailbox whose read needs an interactive sign-in is left alone for a while
// rather than retried every poll (calendarReadBackoff). Flipping its Calendar
// switch, or a read that succeeds, clears the wait.
const calendarReadBackoff = calendar.createSignInBackoff();
// Mailboxes whose calendar read is still running, across polls: a read that
// outlives its cap is not started a second time (calendar.readAll).
const calendarReading = new Set();

async function readCalendars(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const days = o.days === undefined || o.days === null ? 8 : o.days;
  if (!Number.isInteger(days) || days < 1 || days > 14) {
    return { error: 'The calendar can show 1 to 14 days at a time.' };
  }
  let start = null;
  if (o.start !== undefined && o.start !== null) {
    const day = calendar.localDay(o.start);
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const TWO_YEARS_MS = 730 * 24 * 60 * 60 * 1000;
    if (!day || Math.abs(day.getTime() - today.getTime()) > TWO_YEARS_MS) {
      return { error: 'That calendar date is not a real date, or is more than two years from today.' };
    }
    start = o.start;
  }
  if (calendar.windowUtcMismatch(o.windowUtc, { start, days })) {
    return { error: calendar.TZ_MISMATCH_ERROR, tzMismatch: true };
  }

  const enabled = (store.data.mailboxes || []).filter((m) => m.calendar === true);
  return calendar.readAll(graphClient, enabled, {
    activeAccount: activeAccountOf(store),
    profileFor: (m) => mbxAuthProfile(m.cloud, m.id),
    accountNameFor: (id) => claudeAccountName(store, id),
    start,
    days,
    backoff: calendarReadBackoff,
    reading: calendarReading,
  });
}

// The Playbook Center: a cloud-neutral workspace (kind 'playbook') whose workspace
// IS the playbooks repo, so the file explorer roots there and the author agent
// reads/writes the repo directly.
function ensurePlaybookProfile() {
  let pb = store.data.profiles.find((p) => p.kind === 'playbook');
  if (!pb) {
    pb = { id: 'playbooks', kind: 'playbook', name: 'Playbook Center', cloud: 'commercial', tenant: '', username: '', autofill: false, contextDirs: [] };
    store.data.profiles.push(pb);
  }
  // The repo is the author agent's cwd, so it has to exist even if seeding failed.
  try { fs.mkdirSync(playbooks.repoPath(), { recursive: true }); } catch {}
  pb.workspace = playbooks.repoPath(); // always point at the current repo path
  store.save();
  return pb;
}

function openPlaybookCenter() {
  ensurePlaybookProfile();
  setActiveView('playbook');
  store.save();
  showActiveView();
  pushState();
}

// The Ticket Center: a cloud-neutral workspace (kind 'ticket') whose workspace IS
// the ticket repo, so the file explorer roots there and the orchestrator agent
// reads/writes tickets across every profile's projects from one place.
function ensureTicketProfile() {
  let tp = store.data.profiles.find((p) => p.kind === 'ticket');
  if (!tp) {
    tp = { id: 'tickets', kind: 'ticket', name: 'Ticket Center', cloud: 'commercial', tenant: '', username: '', autofill: false, contextDirs: [] };
    store.data.profiles.push(tp);
  }
  try { fs.mkdirSync(tickets.repoPath(), { recursive: true }); } catch {}
  tp.workspace = tickets.repoPath();
  store.save();
  return tp;
}

function openTicketCenter() {
  ensureTicketProfile();
  // activeProfile() checks dashboardActive FIRST, so leaving it set here once
  // left the Dashboard resolving as the active profile while ticketMode was
  // false: all three banner buttons read as dead until a cloud segment was
  // clicked. setActiveView clears it with the rest.
  setActiveView('ticket');
  store.save();
  showActiveView();
  pushState();
}

// Every mailbox auth profile, for mail, the calendar read and calendar edits,
// is built from the STORED mailbox by mailboxAuthProfile, which says what each
// field is for. Among them is loginHint: the stored UPN, or the stored address
// before a UPN is recorded, sent only on the silent prompt=none attempt so that
// attempt fails rather than signing in as another account. connectMailbox
// builds one before the mailbox is stored, so its sign-in carries no hint.
function mbxAuthProfile(cloud, id) {
  return mailboxAuthProfile(store.data.mailboxes, cloud, id);
}

// Connect a Microsoft 365 mailbox: sign in interactively on its own isolated
// partition, read the address, and store the connection. The UPN is stored
// beside the address because the two can differ, and the UPN is what later
// silent sign-ins for this mailbox are hinted with and checked against.
async function connectMailbox({ org, cloud, regulated } = {}) {
  const id = store.newId();
  const authProfile = mbxAuthProfile(cloud, id);
  try {
    await graphAuth.getToken(authProfile, { resource: 'mail', allowInteractive: true });
    const me = await graphClient.request(authProfile, 'GET', '/me', { resource: 'mail', query: { $select: 'mail,userPrincipalName,displayName' } });
    if (!me.ok) {
      graphAuth.clear(authProfile.id);
      const hint = me.status === 403 ? ' An admin in that org may need to approve read-only mail access (Mail.Read) once.' : '';
      return { ok: false, error: `Signed in, but reading the mailbox failed (HTTP ${me.status}).${hint} Nothing was saved.` };
    }
    const email = me.json.mail || me.json.userPrincipalName || '';
    const upn = signInName(me.json.userPrincipalName);
    // Pinned to the account the Mailboxes workspace is on: mailboxes are
    // connected there, and it is the workspace silo's account that reads them.
    const requiredAccount = regulated ? activeAccountOf(store) : null;
    const mbx = { id, org: String(org || '').trim() || email || 'Mailbox', email, upn, cloud: cloud || 'commercial', requiredAccount };
    store.data.mailboxes = [...(store.data.mailboxes || []), mbx];
    store.save();
    pushState();
    return { ok: true, mailbox: mbx };
  } catch (e) {
    graphAuth.clear(authProfile.id);
    return { ok: false, error: e.message || String(e) };
  }
}

// Layer 1, and the only place it can be thrown. Turning drafting on widens that
// one mailbox's OAuth scope to Mail.ReadWrite, so the cached read-only token is
// dropped and re-minted immediately, here, while the operator is looking at the
// switch they just flipped. Doing it lazily would surface the Microsoft consent
// window in the middle of an agent turn instead.
//
// If the consent is refused or fails, the flag goes back off. A mailbox must
// never be left reading as enabled while its token still cannot write: the
// agent would offer it as a target and every draft would 403.
//
// The window can be used to pick any account, and a Mail.ReadWrite token for
// another account would put the agent's drafts in that account's mailbox under
// this mailbox's name. So who signed in is checked against the stored mailbox
// (confirmSignIn), and a different or unreadable account fails the switch the
// same way a refused consent does. A match records the UPN if it was missing
// or has changed.
async function setMailboxDrafting(id, on) {
  const mbx = (store.data.mailboxes || []).find((m) => m.id === id);
  if (!mbx) return { ok: false, error: 'No such mailbox.' };
  const was = mbx.drafting === true;
  const want = !!on;
  if (was === want) return { ok: true, drafting: was };

  // Residency outranks the toggle here exactly as it does for the calendar.
  // Without this, drafting could be armed on a mailbox pinned to another Claude
  // account: no mail content crosses, because every read path still refuses it,
  // but a Mail.ReadWrite token and refresh token would be minted and persisted
  // for a regulated tenant from the wrong account, which is the thing
  // requiredAccount exists to prevent.
  if (want && !mailboxAccessible(mbx, activeAccountOf(store))) {
    return { ok: false, error: residencyRefusal(mbx, claudeAccountName(store, mbx.requiredAccount), 'enabling drafting') };
  }

  mbx.drafting = want;
  store.save();
  // The scope is baked into the cached token, so it is wrong either way now.
  // clearResource, never clear(): clear() drops every resource on the profile,
  // so flipping drafting also threw away this mailbox's calendar and calendar
  // edit refresh tokens. The next silent sign-in usually re-minted them, but
  // when it did not, the calendar simply stopped with nothing pointing back to
  // the drafting switch.
  graphAuth.clearResource('mbx-' + id, 'mail');

  if (!want) {
    // Switching off needs no consent. The next read mints a Mail.Read token.
    pushState();
    return { ok: true, drafting: false };
  }
  const authProfile = mbxAuthProfile(mbx.cloud, id);
  const fail = (error) => {
    mbx.drafting = false;
    store.save();
    graphAuth.clearResource('mbx-' + id, 'mail');
    pushState();
    return { ok: false, error };
  };
  try {
    await graphAuth.getToken(authProfile, { resource: 'mail', allowInteractive: true });
  } catch (e) {
    // The broker refused the account that signed in or could not tell which it
    // was, the window was closed or timed out, or the mailbox was switched off
    // or removed meanwhile. None of those is an approval an administrator could
    // give, so they get their own wording rather than the consent advice below.
    const refused = require('./mailbox-auth').switchFailureMessage('Drafting was not enabled', e);
    if (refused) return fail(refused);
    return fail(`Drafting was not enabled: ${e.message || e}. An administrator in that organisation may need to approve Mail.ReadWrite once.`);
  }
  const who = await confirmSignIn(graphClient, authProfile, 'mail', mbx, { failed: 'Drafting was not enabled', retry: 'Turn drafting on again' });
  if (who.error) return fail(who.error);
  if (recordUpn(mbx, who.upn)) store.save();
  pushState();
  return { ok: true, drafting: true };
}

// The Calendar and Calendar edits switches run one call at a time per mailbox,
// each switch on its own key. The other switch's changes are caught where they
// matter: an edits consent reads the mailbox again before recording anything.
const mailboxSwitches = createInflight();

// The calendar toggle is armed the same way as the drafting one: switching on
// asks Microsoft for Calendars.Read here, while the operator is looking at the
// switch they just flipped, rather than surfacing a consent window later in the
// middle of a render. If consent is refused the flag goes back off, so a mailbox
// is never left reading as enabled while its token cannot actually read a
// calendar. The stored flag, checked in calendar.read, is what keeps a
// switched-off calendar unread; the token scope is not a boundary (see scope()
// in graph-auth.js).
//
// Switching off calls clearResource, not clear(): calendar and mail are separate
// resources on the same profile, and clear() would sign this mailbox out of mail
// as well for no reason. It cannot be invalidate() either - that deliberately
// keeps the refresh token, which could still mint calendar tokens on demand, so
// the toggle would read as off while the capability stayed live.
//
// Calendar edits cannot outlive Calendar. Every path that leaves Calendar off -
// switching it off, a refused consent, or the wrong account - also switches
// edits off and drops their token, so the two flags can never read as edits on
// and reads off.
//
// The window can be used to pick any account, and a calendar token for another
// account would draw that account's day on the Dashboard under this mailbox's
// name. So who signed in is checked against the stored mailbox (confirmSignIn)
// before Calendar is reported on, and a different or unreadable account fails
// the switch like a refused consent. A match records the UPN if it was missing
// or has changed.
//
// One call per mailbox at a time. A second click while the consent window is
// up is refused rather than run, so it can neither open a second window nor
// switch the calendar underneath the one already open.
async function setMailboxCalendar(id, on) {
  // Flipping the switch is the operator acting on the calendar, so its reads
  // are tried again at once rather than after the sign-in wait.
  calendarReadBackoff.reset(id);
  return mailboxSwitches.run('calendar:' + id, () => applyMailboxCalendar(id, on), () => ({
    ok: false,
    error: 'Calendar for this mailbox is already being switched. Finish or close the Microsoft sign-in window, then try again.',
  }));
}

async function applyMailboxCalendar(id, on) {
  const mbx = (store.data.mailboxes || []).find((m) => m.id === id);
  if (!mbx) return { ok: false, error: 'No such mailbox.' };
  const was = mbx.calendar === true;
  const want = !!on;
  // Off is not a no-op while edit state lingers from before, however it got
  // there: the off path below is what clears it.
  const editState = mbx.calendarEdit === true || !!mbx.calendarEditUserId;
  if (was === want && (want || !editState)) return { ok: true, calendar: was };

  // Residency outranks the toggle, exactly as it does for the mail tools. Arming
  // a data path on a mailbox pinned to another Claude account is the thing
  // requiredAccount exists to prevent, so it is refused when the switch is
  // flipped and not only when something later tries to read.
  if (want && !mailboxAccessible(mbx, activeAccountOf(store))) {
    return { ok: false, error: residencyRefusal(mbx, claudeAccountName(store, mbx.requiredAccount), 'turning its calendar on') };
  }

  if (!want) {
    mbx.calendar = false;
    dropCalendarEdit(mbx);
    store.save();
    graphAuth.clearResource('mbx-' + id, 'calendar');
    pushState();
    return { ok: true, calendar: false };
  }

  mbx.calendar = true;
  store.save();
  const authProfile = mbxAuthProfile(mbx.cloud, id);
  const fail = (error) => {
    mbx.calendar = false;
    dropCalendarEdit(mbx);
    store.save();
    graphAuth.clearResource('mbx-' + id, 'calendar');
    pushState();
    return { ok: false, error };
  };
  try {
    await graphAuth.getToken(authProfile, { resource: 'calendar', allowInteractive: true });
  } catch (e) {
    // The broker refused the account that signed in or could not tell which it
    // was, the window was closed or timed out, or the mailbox was switched off
    // or removed meanwhile. None of those is an approval an administrator could
    // give, so they get their own wording rather than the consent advice below.
    const refused = require('./mailbox-auth').switchFailureMessage('Calendar was not enabled', e);
    if (refused) return fail(refused);
    return fail(`Calendar was not enabled: ${e.message || e}. An administrator in that organisation may need to approve read-only calendar access (Calendars.Read) once.`);
  }
  const who = await confirmSignIn(graphClient, authProfile, 'calendar', mbx, { failed: 'Calendar was not enabled', retry: 'Turn Calendar on again' });
  if (who.error) return fail(who.error);
  if (recordUpn(mbx, who.upn)) store.save();
  pushState();
  return { ok: true, calendar: true };
}

// Switches Calendar edits off for one mailbox and drops their token, touching
// nothing else: the 'calendar' and 'mail' entries for the mailbox live under
// other keys and survive. The caller saves the store.
function dropCalendarEdit(mbx) {
  mbx.calendarEdit = false;
  delete mbx.calendarEditUserId;
  graphAuth.clearResource('mbx-' + mbx.id, calendarWrite.RESOURCE);
}

// "Calendar edits": lets the Dashboard add, change and delete this mailbox
// owner's own appointments. Armed like the Calendar switch - consent is asked
// here, while the operator is looking at the switch - with three more checks,
// each for a failure that would otherwise surface much later with nothing
// pointing back to this switch:
//
//   - The issued token must actually carry Calendars.ReadWrite. A partial or
//     policy-limited consent can still issue a token, and without this check the
//     switch would read as on and the operator's first Save would 403.
//   - The account that signed in must be this mailbox, and that is checked
//     FIRST: a wrong account's token can also lack the write scope, and the
//     scope refusal would then send the operator to an administrator instead.
//     The silent attempt carries the stored UPN (or, before one is recorded,
//     the stored address) as login_hint, so a wrong account left in the
//     partition is not silently signed back in on a retry: the silent attempt
//     fails and the window opens. The window carries no hint - Microsoft does
//     not allow one with select_account - and any account can be picked in it.
//     So GET /me is compared with the stored mailbox by the one identity rule
//     (calendarWrite.editConsentDecision, which uses accountDecision), its
//     object id is recorded here with the UPN when that was missing or has
//     changed, and calendar-write.js requires GET /me to return that same id
//     before every write.
//   - Nothing is recorded until every check has passed, and a failure at any
//     step drops the calendarEdit token again, so a half-armed switch never
//     reads as on.
//
// Only the calendarEdit resource is ever cleared here. A refused WRITE consent
// must not take the calendar READ feed down with it, which is why this is a
// resource of its own rather than a wider scope on 'calendar'.
//
// One call per mailbox at a time, like the Calendar switch: a checkbox rebuilt
// while the consent window was up could otherwise start a second consent, and
// if that one failed after the first had succeeded, its failure path turned
// edits back off.
async function setMailboxCalendarEdit(id, on) {
  return mailboxSwitches.run('calendarEdit:' + id, () => applyMailboxCalendarEdit(id, on), () => ({
    ok: false,
    error: 'Calendar edits for this mailbox are already being switched. Finish or close the Microsoft sign-in window, then try again.',
  }));
}

async function applyMailboxCalendarEdit(id, on) {
  const mbx = (store.data.mailboxes || []).find((m) => m.id === id);
  if (!mbx) return { ok: false, error: 'No such mailbox.' };

  if (!on) {
    // Always, even when the flag already reads off: it costs nothing, and it
    // guarantees no calendarEdit token survives an off.
    dropCalendarEdit(mbx);
    store.save();
    pushState();
    return { ok: true, calendarEdit: false };
  }

  if (mbx.calendar === true && mbx.calendarEdit === true && mbx.calendarEditUserId) return { ok: true, calendarEdit: true };
  if (mbx.calendar !== true) return { ok: false, error: 'Turn Calendar on for this mailbox first. Calendar edits need it.' };
  if (!mailboxAccessible(mbx, activeAccountOf(store))) {
    return { ok: false, error: residencyRefusal(mbx, claudeAccountName(store, mbx.requiredAccount), 'turning on calendar edits') };
  }

  const fail = (error) => {
    const cur = (store.data.mailboxes || []).find((m) => m.id === id);
    if (cur) {
      dropCalendarEdit(cur);
      store.save();
    } else {
      graphAuth.clearResource('mbx-' + id, calendarWrite.RESOURCE);
    }
    pushState();
    return { ok: false, error };
  };

  // Start from nothing, so the token checked below is one minted by this sign-in
  // and not a leftover from an earlier one.
  graphAuth.clearResource('mbx-' + id, calendarWrite.RESOURCE);
  const authProfile = mbxAuthProfile(mbx.cloud, id);
  const changedMeanwhile = 'Calendar edits were not turned on: the mailbox changed while Microsoft was signing in. Check its Calendar switch and try again.';
  let token;
  try {
    ({ token } = await graphAuth.getToken(authProfile, { resource: calendarWrite.RESOURCE, allowInteractive: true }));
  } catch (e) {
    // Cleared while the window was up: Calendar was switched off or the mailbox
    // removed. That is not an approval an administrator could give.
    if (e && e.code === 'cleared') return fail(changedMeanwhile);
    // The broker refused the account that signed in or could not tell which it
    // was, or the window was closed or timed out. No administrator can fix
    // those either.
    const refused = require('./mailbox-auth').switchFailureMessage('Calendar edits were not turned on', e);
    if (refused) return fail(refused);
    return fail(`Calendar edits were not turned on: ${e.message || e}. An administrator in that organisation may need to approve calendar write access (Calendars.ReadWrite) once.`);
  }

  let me;
  try {
    me = await graphClient.request(authProfile, 'GET', '/me', {
      resource: calendarWrite.RESOURCE,
      query: { $select: 'id,mail,userPrincipalName' },
      allowInteractive: false,
    });
  } catch (e) {
    return fail(`Calendar edits were not turned on: could not confirm which account signed in (${e.message || e}).`);
  }
  // Who signed in, then what was granted, decided in calendar-write.js where it
  // is tested. The sign-in recorded is its userId, and the UPN recorded is the
  // one it returned, never anything read here directly.
  const decision = calendarWrite.editConsentDecision({ email: mbx.email, upn: mbx.upn, scopes: scopesFromToken(token), me });
  if (decision.error) return fail(decision.error);

  // Consent can sit open for minutes. Read the mailbox again before recording
  // anything: Calendar may have been switched off, the mailbox removed, or the
  // Claude account changed while the window was up.
  const cur = (store.data.mailboxes || []).find((m) => m.id === id);
  if (!cur || cur.calendar !== true || !mailboxAccessible(cur, activeAccountOf(store))) {
    return fail(changedMeanwhile);
  }
  cur.calendarEdit = true;
  cur.calendarEditUserId = decision.userId;
  recordUpn(cur, decision.upn);
  store.save();
  pushState();
  return { ok: true, calendarEdit: true };
}

// ---- Dashboard calendar edits: the only callers of calendar-write.js ----------

// One single-use create token per editor dialog, minted here in main so the
// renderer cannot choose its own. The ledger's states, and why a retry after
// an unknown outcome always runs the identical-event check, are described at
// createDraftLedger in calendar-write.js, which runs headless so it can be tested.
const calDrafts = calendarWrite.createDraftLedger();

// The mailbox is found by id in the STORE, and recheck() builds the context
// again from the store as it is when calendar-write.js is about to send.
function calendarEditCtx(mailboxId) {
  return calendarWrite.editContext(store, mailboxId, (m) => mbxAuthProfile(m.cloud, m.id));
}

async function getCalendarEvent({ mailboxId, eventId } = {}) {
  const ctx = calendarEditCtx(mailboxId);
  let res;
  try {
    res = await calendarWrite.getForEdit(graphClient, ctx, eventId);
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
  if (res && res.event) res.event = calendar.tagEvent(res.event, ctx.mbx);
  return res;
}

// No pushState: calendar data is not part of state. The page draws the returned
// event at once and re-reads the calendar itself.
async function writeCalendar(req) {
  if (!req || typeof req !== 'object') return { ok: false, error: 'Nothing to save.' };
  const ctx = calendarEditCtx(req.mailboxId);

  let res;
  try {
    res = await calendarWrite.write(graphClient, ctx, req, { now: new Date(), drafts: calDrafts });
  } catch (e) {
    // write() handles its own request failures and its own draft, so this is a
    // bug in it. Where it threw is unknown, so the outcome is too.
    const what = req.op === 'delete' ? 'deleted this' : 'saved this';
    const next = req.op === 'delete' ? 'deleting it again' : 'saving again';
    res = { ok: false, unknownOutcome: true, error: `Could not confirm whether Outlook ${what} (${e.message || e}). Check the calendar before ${next}.` };
  }
  if (res && res.event) res.event = calendar.tagEvent(res.event, ctx.mbx);
  if (res && res.current) res.current = calendar.tagEvent(res.current, ctx.mbx);
  return res;
}

// Asks first, the way deleting a profile does. Remove sits beside Sign out and
// looks like it, and it drops the org label, the Drafts, Calendar and Calendar
// edits switches and the sign-in, with no undo; Sign out keeps all of that.
async function removeMailbox(id) {
  const mbx = (store.data.mailboxes || []).find((m) => m.id === id);
  if (!mbx) return;
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['Remove', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    title: 'Remove mailbox',
    message: `Remove mailbox "${mbx.org || mbx.email || 'this mailbox'}"?`,
    detail: 'Its Drafts, Calendar and Calendar edits switches and its Microsoft sign-in are dropped, and connecting it again starts from scratch. To keep the mailbox and only drop the sign-in, use Sign out.',
  });
  if (response !== 0) return; // cancelled: change nothing
  // A second click, or another path, may have removed it while the box was
  // open. Whatever removed it already cleared the rest.
  if (!(store.data.mailboxes || []).some((m) => m.id === id)) return;
  store.data.mailboxes = (store.data.mailboxes || []).filter((m) => m.id !== id);
  store.save();
  calendarReadBackoff.reset(id);
  graphAuth.clear('mbx-' + id);
  // Logged like deleteProfile's clear: a failure here leaves the removed
  // mailbox's Microsoft sign-in cookies on disk, although the operator was told
  // the sign-in is dropped, and the log is the only place that can say so.
  const clearFailed = (err) => appendDiag('mailbox remove: sign-in data not cleared (' + ((err && err.message) || err) + ')');
  try {
    session.fromPartition('persist:profile-mbx-' + id).clearStorageData().catch(clearFailed);
  } catch (err) { clearFailed(err); }
  pushState();
}

// ---------------------------------------------------------- Microsoft sign-in
//
// Flightdeck holds its own Microsoft token per connection, minted from that
// connection's own browser session and refreshed silently from a persisted
// refresh token. Signing in to the browser, or to a portal tab, or to
// office.com, changes none of it. So when an operator moved their admin account
// to a new UPN and took Global Administrator off the old one, this app carried
// on as the old account: GET /me kept answering with it, Conditional Access
// reads came back 403 AccessDenied, sign-in logs came back 403
// Authentication_RequestFromUnsupportedUserRole, and nothing on screen said
// which account any of it was going out as. The only escape was removing the
// connection and adding it again, which also lost the mailbox's switches.
//
// Three things fix that, and they are per connection, never app-wide:
//
//   Show who is signed in.  Each connection reports the account Flightdeck
//     recorded for it and the account Graph answers with now, and says so when
//     the two differ. Reading this NEVER signs anything in: a connection holding
//     no token is reported as signed out rather than quietly re-authenticated,
//     so opening a panel can never raise a Microsoft window.
//   Sign out.  Drops that connection's tokens and the account cached for it, and
//     nothing else. The store record, a mailbox's Drafts, Calendar and Calendar
//     edits switches, the profile's settings and tabs all stay. The broker
//     retires each key before dropping it, so a fetch already in flight cannot
//     write its token back afterwards (see signOut in graph-auth.js).
//   Switch account.  Sign out, then open the Microsoft account chooser
//     (prompt=select_account, no login_hint - the only pairing Microsoft allows)
//     and keep whatever is picked, after the same central account check every
//     other sign-in passes through. A mailbox pinned to another Claude account,
//     or a chooser answered with an account that is not the mailbox's own, is
//     refused by the residency and account checks that already exist, in their
//     own wording. No second refusal is invented here.
//
// A connection is a TENANT profile (its own id) or a connected MAILBOX
// ('mbx-<id>'). Anything else - a deleted profile, a stale id, or a kinded
// workspace profile such as the Dashboard or a Center, which signs in to nothing
// - is refused and creates nothing, the way silos.profileNamed refuses one.

const UNKNOWN_CONNECTION = 'That connection no longer exists, so nothing was changed.';
const SWITCH_RUNNING = 'This connection is already switching Microsoft account. Finish or close the Microsoft sign-in window, then try again.';

// One sign-in action per connection at a time. A second click while the chooser
// is up is refused rather than queued: queued, it would open another Microsoft
// window the moment the first closed.
const signInActions = createInflight();

// Connection id -> the tenant id it was recorded in BEFORE its most recent
// sign-in, when that sign-in landed in a different one. This session only: it
// is a fact about an action the operator just took, and it is what turns
// "signed in as X" into "signed in as X, in a tenant this connection was not in
// before". A sign out drops it, because after one there is no sign-in to report
// anything about.
const tenantMoves = new Map();

// The Graph resources a connection's "who is this" read may use, best first.
// Only a resource the connection ALREADY holds is used, so looking never mints
// anything. ARM and Exchange are deliberately absent: /me does not live there.
const IDENTITY_RESOURCES = { tenant: ['graph', 'graphx'], mailbox: ['mail', 'calendar', 'calendarEdit'] };

// The connection an id names, or null for a refusal. Which ids are live, and
// why an unknown one must never fall back to the active profile, is decided in
// signin.js, which is pure so it can be tested. Only the auth profile is added here: a mailbox's
// comes from the STORED mailbox through the tested builder, exactly like every
// other mailbox sign-in, so this path cannot hold a different account to the one
// the switches and the calendar feed hold.
function signInTarget(id) {
  const t = signin.connectionTarget(store.data, id);
  if (!t) return null;
  return { ...t, profile: t.kind === 'mailbox' ? mbxAuthProfile(t.mbx.cloud, t.mailboxId) : t.profile };
}

// Who a connection is signed in as. Silent, and only on a resource it already
// holds: a look must never become a sign-in.
async function signInStatus(id, { switched = false } = {}) {
  const t = signInTarget(id);
  if (!t) return { ok: false, error: UNKNOWN_CONNECTION };
  // Residency outranks a look, exactly as it outranks a read of the mailbox
  // itself. This is a Microsoft read path in the main process that passes
  // through no agent tool, which is the case src/residency.js was lifted out to
  // cover: without this, a mailbox pinned to another Claude account had its
  // token refreshed and its account read under the wrong one.
  const refused = mailboxResidencyRefusal(t, 'reading its Microsoft sign-in');
  if (refused) return { ok: false, error: refused };
  const held = graphAuth.resourcesOf(t.id);
  const known = graphAuth.identityOf(t.id);
  let live = known ? known.upn || known.mail : null;
  // A connection the operator signed out is signed out, whatever is still
  // cached. Nothing may re-establish it but an interactive sign-in.
  let connected = held.length > 0 && !graphAuth.isSignedOut(t.id);
  let error = null;
  const resource = connected ? (IDENTITY_RESOURCES[t.kind].find((r) => held.includes(r)) || null) : null;
  if (resource) {
    try {
      const res = await graphClient.request(t.profile, 'GET', '/me', {
        resource,
        query: { $select: 'id,mail,userPrincipalName' },
        allowInteractive: false,
        // Never sit behind someone else's Microsoft window. A Calendar consent
        // can hold its key for three minutes, and the Mailboxes sweep asks one
        // row at a time, so joining it left every later row on its placeholder.
        joinInteractive: false,
      });
      if (res.ok) {
        const json = res.json || {};
        live = signInName(json.userPrincipalName) || signInName(json.mail) || live;
      } else {
        // A token exists and Microsoft refused the ACCOUNT behind it, which is
        // the whole failure this panel is for. A lost role is said so plainly;
        // anything else keeps its status, and neither carries the body. The
        // resource is named so the classifier can refuse anything that did not
        // come from Graph.
        const loss = signin.roleLoss(res, resource);
        error = loss ? signin.roleLossText(live || t.stored, loss, t.kind)
          : `Microsoft answered HTTP ${res.status} when asked which account this connection is signed in as.`;
      }
    } catch (e) {
      connected = false;
      error = signInReadFailure(e);
    }
  }
  // Both writes below happen AFTER an await, so the connection may have been
  // signed out, switched or removed while the read was in the air. An answer
  // about a sign-in that no longer exists must not be written back: it used to
  // put the old account into the identity cache after a sign out, and the panel
  // then reported a connection holding nothing as signed in as that account.
  const stillHeld = graphAuth.resourcesOf(t.id).length > 0 && !graphAuth.isSignedOut(t.id);
  if (live && stillHeld && resource) graphAuth.rememberIdentity(t.id, { userPrincipalName: live });
  // Recorded for a tenant profile only. A mailbox's stored UPN is the account it
  // is CHECKED against, and writing a different one here would silently repoint
  // the mailbox at whichever account answered - exactly what the identity rule
  // exists to stop. A mailbox gains its UPN only from a confirmed account
  // (recordConfirmedUpn), never from a read.
  let stored = t.stored;
  if (t.kind === 'tenant' && live && stillHeld && t.profile.graphUpn !== live) {
    t.profile.graphUpn = live;
    // The view is built from what is recorded NOW, not from the snapshot taken
    // before this write, or a connection would be reported as drifting from a
    // value this very call had just replaced.
    stored = live;
    store.save();
    pushState();
  }
  return {
    ok: true,
    id: t.id,
    label: t.label,
    kind: t.kind,
    // t.tenant and t.tenantId are both null for a mailbox, so neither tenant
    // rule can reach a mailbox connection. tenantWas is set only when this
    // session's sign-in for this connection landed in a different tenant than
    // the one recorded.
    ...signin.connectionView({
      stored, live, saved: t.saved,
      tenant: t.tenant, tenantId: t.tenantId, tenantWas: tenantMoves.get(t.id) || null, cloud: t.cloud,
      connected: connected && stillHeld, switched, error,
    }),
  };
}

// The residency refusal for a mailbox connection an action names, or null. The
// same three lines the mailbox switches use, so the wording cannot drift.
function mailboxResidencyRefusal(t, action) {
  if (!t || t.kind !== 'mailbox' || mailboxAccessible(t.mbx, activeAccountOf(store))) return null;
  return residencyRefusal(t.mbx, claudeAccountName(store, t.mbx.requiredAccount), action);
}

// Why the "who is this" read could not be made. Codes only, and the broker's own
// message: none of them carries a token or an auth code.
function signInReadFailure(e) {
  const code = e && e.code;
  if (code === 'sign-in-pending') return 'A Microsoft sign-in for this connection is still running, so it was not asked again.';
  if (code === 'wrong-account' || code === 'account-unconfirmed') return String((e && e.message) || '').trim();
  if (code === 'cleared') return 'This connection was signed out while it was being asked, so nothing is held for it.';
  return `Microsoft could not be asked which account this connection is signed in as (${(e && e.message) || e}).`;
}

function signOutConnection(id) {
  const t = signInTarget(id);
  if (!t) return { ok: false, error: UNKNOWN_CONNECTION };
  if (signInActions.busy('switch:' + t.id)) return { ok: false, error: SWITCH_RUNNING };
  const refused = mailboxResidencyRefusal(t, 'signing it out of Microsoft');
  if (refused) return { ok: false, error: refused };
  const { resources, persisted } = graphAuth.signOut(t.id);
  const powershell = endConnectionWork(t, 'signed_out');
  // A tenant profile signed out of its tenant ends its terminals: the operator
  // asked for the profile to stop acting on that tenant, and its shells hold
  // the profile's Azure CLI sign-in, which sign out leaves on disk.
  if (t.kind === 'tenant') profileTerminals.endProfile(t.id, 'signed_out');
  // In memory, and about a sign-in that no longer exists. The tenant RECORDED
  // for the profile is left alone: it is what a later sign-in into another
  // tenant is caught against.
  tenantMoves.delete(t.id);
  // Likewise the notice about which account the portal is signed in as: after a
  // sign out there is no Flightdeck sign-in for it to differ from, and the
  // operator has just been told everything that changed.
  setSignInNotice(t.id, null);
  signInProbedAt.delete(t.id);
  pushState();
  return {
    ok: true,
    id: t.id,
    resources,
    powershell,
    text: signin.signOutText({
      label: t.label,
      mailbox: t.kind === 'mailbox',
      resources,
      powershell,
      portalTabs: hasPortalTabs(t.id),
      azureCli: t.kind === 'tenant' && azureCliHeld(t.profile),
    }) + (persisted === false
      // The latch is held in memory, so this session stays signed out, but it
      // could not be written: after a restart the connection could sign in
      // silently again. Said plainly rather than promised away.
      ? ' The sign-out could not be saved to disk, so it lasts only until the app restarts. Sign out again after restarting, and check flightdeck-errors.log.'
      : ''),
  };
}

// Whether a tenant profile's isolated Azure CLI home may still hold a sign-in.
// Sign out leaves that credential alone, as it leaves the portal session, and
// Terraform and shell commands go on using it, so the message has to say so.
// Read from the last cached check and the directory only: a sign out answers at
// once and must not wait on az, and a probe that has not run proves nothing.
function azureCliHeld(profile) {
  let config = null;
  try { config = profile && !profile.kind ? azureCli.config(profile, app.getPath('userData')) : null; } catch { config = null; }
  if (!config) return false;
  let hasDir = false;
  try { hasDir = fs.statSync(config.dir).isDirectory(); } catch { hasDir = false; }
  const rec = azureSignInCache.get(profile.id);
  return azureCli.signInHeld(rec && rec.signIn, hasDir);
}

// Everything else that was running as the account this connection just stopped
// holding. Dropping the tokens was never enough on its own:
//
//   - The PowerShell session keeps its OWN credential. connectExchange and
//     connectGraph hand an access token to Connect-ExchangeOnline /
//     Connect-MgGraph, and the module holds the result for about an hour, so
//     ps_run went on making changes as the old account with isConnected as its
//     only gate - and the audit recorded them against a profile the operator
//     believed had moved.
//   - A low-risk agreement is a capped relaxation granted for ONE tenant under
//     one account. Its remaining changes must not be spendable in another.
//   - The agent's cached tenant shape is rendered into its prompt as live fact
//     for twelve hours.
//
// Returns what the PowerShell session was connected to, for the message.
function endConnectionWork(t, reason, { tenantChanged = false } = {}) {
  const powershell = psBridge ? psBridge.drop(t.id, 'This PowerShell session ended because the profile was signed out of Microsoft.') : [];
  // A mailbox has no agent of its own and no PowerShell session; only a tenant
  // profile carries an agreement, cached facts and consented scopes.
  if (t.kind === 'tenant' && assistant) {
    try {
      if (assistant.forgetTenant(t.id, reason, { tenantChanged })) store.save();
    } catch (err) {
      diag('forgetting the tenant failed:', err.message);
    }
  }
  // The calendar's per-mailbox sign-in wait is about a connection that no longer
  // exists, and the message it shows now names an action on this very row. Left
  // set, the operator pressed that action and the pane went on telling them to
  // press it for up to an hour.
  if (t.kind === 'mailbox') calendarReadBackoff.reset(t.mailboxId);
  return powershell;
}

// A switch, manual or automatic, that landed the profile in ANOTHER tenant.
// Consent is per tenant, so an elevated scope list recorded against the tenant
// this profile has just left means nothing in the one it landed in; dropped
// only when the tenant actually moved, so signing back in to the same tenant
// keeps it, or every switch would cost a Global Administrator's consent again.
//
// The profile's run is stopped too. Its reads, its object ids and any card it
// has up were all aimed at the tenant it left, and every write it sends from
// now on would carry the new tenant's token. Stop ends the low-risk agreement
// and settles the waiting cards as not answered, never as a rejection. The
// assistant also refuses such writes itself (see _tenantMoved in
// assistant.js), which covers a write that joined the chooser; this is what
// ends the run rather than leaving it to fail call by call. One helper for
// both paths, so they cannot drift. The automatic follow is held while work is
// live, so there it is belt and braces.
function tenantMovedWork(t, wasIn, nowIn) {
  if (!(wasIn && nowIn && wasIn !== nowIn && assistant)) return false;
  try {
    if (assistant.forgetTenant(t.id, 'account_switched', { tenantChanged: true })) store.save();
  } catch (err) {
    diag('forgetting the tenant failed:', err.message);
  }
  try {
    assistant.stop(t.id);
  } catch (err) {
    diag('stopping the run after a tenant move failed:', err.message);
  }
  return true;
}

// Whether this connection has portal views open. Sign out drops tokens, not the
// browser session those tabs run in, so the message has to say so rather than
// claim nothing can reach the tenant.
function hasPortalTabs(profileId) {
  for (const rec of views.values()) if (rec && rec.profileId === profileId) return true;
  return false;
}

async function switchConnectionAccount(id) {
  const t = signInTarget(id);
  if (!t) return { ok: false, error: UNKNOWN_CONNECTION };
  return signInActions.run('switch:' + t.id, () => applySwitchAccount(t), () => ({ ok: false, error: SWITCH_RUNNING }));
}

async function applySwitchAccount(t) {
  // Residency outranks this exactly as it outranks the mailbox switches: signing
  // a regulated mailbox in under another Claude account would mint and persist a
  // token for it, which is the thing requiredAccount exists to prevent. Its own
  // existing wording, no new refusal.
  if (t.kind === 'mailbox' && !mailboxAccessible(t.mbx, activeAccountOf(store))) {
    return { ok: false, error: residencyRefusal(t.mbx, claudeAccountName(store, t.mbx.requiredAccount), 'switching its Microsoft account') };
  }
  // Whatever the check last said about this connection is about to be answered
  // by the operator themselves.
  const wasStored = t.stored;
  setSignInNotice(t.id, null);
  signInProbedAt.delete(t.id);
  const failed = (error) => {
    pushState();
    // The sign-out already happened, whatever the chooser did afterwards, so the
    // operator is told that rather than left guessing what they still hold.
    return { ok: false, signedOut: true, error };
  };
  // Before the chooser, not after: the sign-out inside switchAccount happens the
  // moment it starts, and everything that was running as the old account has to
  // stop at that same moment rather than at whatever time the operator gets
  // round to answering the window.
  const wasIn = t.kind === 'tenant' ? signin.tenantIdOf(t.profile.graphTenantId) : null;
  endConnectionWork(t, 'account_switched');
  try {
    await graphAuth.switchAccount(t.profile, { resource: t.resource });
  } catch (e) {
    if (e && e.code === 'cleared') {
      return failed('The Microsoft account was not switched: this connection was removed or signed out while Microsoft was signing in, so nothing was kept.');
    }
    // The account picked in the chooser was refused, or could not be confirmed,
    // or the window was closed or timed out. Each already says what to do, and
    // no administrator can grant any of them, so none gets consent advice.
    const refused = require('./mailbox-auth').switchFailureMessage('The Microsoft account was not switched', e);
    if (refused) return failed(refused);
    return failed(`The Microsoft account was not switched: ${e.message || e}. This connection is signed out, so sign in again when you are ready.`);
  }
  // Landed in another tenant: forget it and stop the run. See tenantMovedWork.
  const nowIn = t.kind === 'tenant' ? signin.tenantIdOf(t.profile.graphTenantId) : null;
  tenantMovedWork(t, wasIn, nowIn);
  // Who it is now, read and recorded the one way every surface reads it. switched
  // tells the view this account IS the change the operator just asked for, so it
  // is not reported back to them as drift in the attention colour.
  const status = await signInStatus(t.id, { switched: true });
  // A tenant profile's identity change goes to both records, the same way an
  // automatic one does and the same way an engine change does. A mailbox is
  // held to its own account, so a switch there cannot move the identity at all
  // and has nothing to record.
  if (t.kind === 'tenant') {
    recordAccountSwitch(t.id, {
      from: wasStored,
      to: (status && status.ok && status.live) || null,
      reason: 'the operator switched account',
      automatic: false,
    });
  }
  pushState();
  return status.ok ? { ...status, switched: true } : status;
}

// ---- the agent's identity follows the profile's portal sign-in ------------
//
// THE INCIDENT, twice in one day. The operator moved his admin work to a new
// account, signed into the M365 admin center as that account in this profile's
// portal tab, and the agent went on answering as the old one - which by then
// held no directory roles, so every privileged read came back 403. It reported
// the mismatch correctly and could not fix it, and the control that does fix it
// was one menu away and he did not know it existed.
//
// The sign-in window already opens inside the profile's OWN session partition,
// so an authorization made there lands on whoever is signed into the portal.
// What was missing is that nothing ever re-checked: a refresh token renews
// forever, so Flightdeck could act as the old account indefinitely.
//
// So: NOTICE, cheaply and on events rather than a timer; FOLLOW when nothing is
// in flight; OFFER the one-click switch when something is; say so plainly
// either way; and write the change to both records. Mailboxes never follow -
// see followDecision and followSession, which each refuse one independently.

// Connection id -> the notice its last check produced, or nothing. In memory
// only: it is a fact about the session as it is now, and a stale one after a
// restart would be a claim nothing had checked.
const signInNotices = new Map();

// Connection id -> what autofill stopped doing on this profile's sign-in page,
// or nothing. Set by src/autofill.js when an attempt ends: the sign-in page
// asked for the saved password again (what a rejection looks like), or it kept
// coming back while autofill was filling it in. In memory only, like the
// sign-in notices above, and it holds only the fixed text from that module -
// no URL, no user name, and never anything from the vault.
const autofillNotices = new Map();

function setAutofillNotice(id, notice) {
  const had = autofillNotices.get(id) || null;
  if (!notice) {
    if (!had) return false;
    autofillNotices.delete(id);
    return true;
  }
  if (had && had.kind === notice.kind && had.text === notice.text) return false;
  autofillNotices.set(id, notice);
  return true;
}

// Connection id -> when its session was last asked who it is. Not a poll: this
// only stops three events arriving together from asking three times.
const signInProbedAt = new Map();
const PROBE_COOLDOWN_MS = 60_000;
// A COMPLETED SIGN-IN IS NOT THROTTLED AWAY. It is the one event that is a fact
// rather than a guess - the operator just signed in, in this profile's own
// session - and it is exactly the event the whole feature exists for. Holding
// it off for a minute because the profile happened to be selected a moment
// earlier would miss the incident: select the profile, sign in to the portal,
// nothing noticed. Only a burst of navigations from the one sign-in is
// collapsed.
const PROBE_BURST_MS = 5_000;

// Whether a message is held in the queue for this profile - the fourth of the
// four conditions that refuse an automatic switch. The queue is held by the
// usage-limit path, which owns its Map inside the assistant IPC registration,
// so it publishes the question here rather than the Map.
let heldQueueFor = () => false;

// The host name of a cloud's Microsoft login authority, from the broker's own
// cloud table, so this cannot disagree with it about which cloud is which.
function authorityHostOf(cloud) {
  try {
    return new URL(graphAuth.cloudConfig(cloud).authority).hostname.toLowerCase();
  } catch {
    return '';
  }
}

// The four holds, as the operator reads them. Three come from the agent, the
// fourth from the queue here.
function identityHoldFlags(profileId) {
  const held = assistant && typeof assistant.identityHold === 'function' ? assistant.identityHold(profileId) : {};
  return { ...held, queued: heldQueueFor(profileId) ? 'a message is held in the queue for this profile' : false };
}

function setSignInNotice(id, notice) {
  const had = signInNotices.get(id) || null;
  if (!notice) {
    if (!had) return false;
    signInNotices.delete(id);
    return true;
  }
  if (had && had.kind === notice.kind && had.text === notice.text) return false;
  signInNotices.set(id, notice);
  return true;
}

// Fire and forget. Every caller is an EVENT - a portal view finishing a
// navigation that looks like a completed sign-in, a profile becoming the active
// one, the profile menu opening - and none of them waits for the answer or is
// told when it fails.
function noticeSignIn(id, why, opts) {
  followPortalSignIn(id, why, opts).catch((e) => {
    // Never a card, never a dialog, never a retry. The operator's portal session
    // is not a login prompt, and a check they did not ask for must not be able
    // to interrupt them. Codes and messages only; no token reaches this.
    diag('the sign-in check could not run:', (e && e.message) || e);
  });
}

async function followPortalSignIn(id, why, { signedIn = false } = {}) {
  const t = signInTarget(id);
  // A MAILBOX NEVER FOLLOWS. Refused here as well as in the rule and in the
  // broker, so a caller added later cannot reach one by mistake.
  if (!t || t.kind !== 'tenant') return null;
  // A switch or a sign out the operator started outranks this entirely.
  if (signInActions.busy('switch:' + t.id)) return null;
  const last = signInProbedAt.get(t.id) || 0;
  if (Date.now() - last < (signedIn ? PROBE_BURST_MS : PROBE_COOLDOWN_MS)) return null;
  const connected = graphAuth.resourcesOf(t.id).length > 0 && !graphAuth.isSignedOut(t.id);
  // Nothing held, or signed out by the operator: there is no identity to
  // correct, and asking the session who it is would be the first half of
  // signing it back in behind their back.
  if (!connected) return null;
  // Nothing recorded to disagree with. This is the state an existing install is
  // in until its panel has been opened once; claiming a difference here would
  // be claiming one that has not been established.
  if (!t.stored) return null;
  // The rate limit is set here, once, and it covers BOTH questions below: a
  // profile is asked at most one pair per window however many events arrive.
  signInProbedAt.set(t.id, Date.now());
  const seen = await graphAuth.sessionAccount(t.profile);
  // Nothing could be read. In the state this feature exists for the operator
  // signed in as a second account in the SAME tab, so the partition now holds
  // two live sessions and a plain prompt=none answers SelectUserAccount rather
  // than a name. Ask the narrower question instead.
  if (!seen || !seen.upn) return askIfRecordedAccountLeft(t, connected);
  const decision = signin.followDecision({
    kind: t.kind,
    connected,
    signedOut: graphAuth.isSignedOut(t.id),
    stored: t.stored,
    session: seen.upn,
    flags: identityHoldFlags(t.id),
  });
  if (decision.action === 'none') {
    // Agreed, or nothing to say. A notice left from an earlier check would be
    // describing a disagreement that is over.
    if (decision.why === 'same-account' && setSignInNotice(t.id, null)) pushState();
    return decision;
  }
  if (decision.action === 'offer') {
    // Asked again, because the probe took a round trip: if the operator started
    // the switch themselves while it was in the air, offering it to them is
    // describing a disagreement they are already in the middle of ending.
    if (signInActions.busy('switch:' + t.id)) return decision;
    if (setSignInNotice(t.id, signin.followNotice(decision))) pushState();
    return decision;
  }
  return signInActions.run('switch:' + t.id, () => applyFollowAccount(t, decision, why), () => null);
}

// IS THE ACCOUNT FLIGHTDECK RECORDS STILL SIGNED IN HERE?
//
// The second question, asked only when the first could not read a name, and
// hinted with the recorded account so a partition holding several sessions can
// answer it. Still silent, still prompt=none, still `openid profile` only, so
// it is the same cost and the same nothing-kept as the first.
//
// It can produce exactly ONE outcome that says anything: an OFFER. An inference
// never moves a token - only a positively read, different account does that -
// and this reads no account at all, so it never names one.
//
// The three exclusions are ahead of it by construction: followPortalSignIn has
// already returned for a mailbox, for a signed-out connection and for a profile
// with nothing recorded, the broker refuses a signed-out connection again, and
// goneDecision refuses all three a third time.
async function askIfRecordedAccountLeft(t, connected) {
  // The operator is answering it themselves; a second round trip would be spent
  // to tell them what they are already doing.
  if (signInActions.busy('switch:' + t.id)) return null;
  const hinted = await graphAuth.sessionAccount(t.profile, { hint: t.stored });
  const gone = signin.goneDecision({
    kind: t.kind,
    connected,
    signedOut: graphAuth.isSignedOut(t.id),
    stored: t.stored,
    verdict: signin.hintedVerdict(t.stored, hinted),
  });
  if (gone.action === 'offer') {
    if (signInActions.busy('switch:' + t.id)) return gone;
    if (setSignInNotice(t.id, signin.followNotice(gone))) pushState();
    return gone;
  }
  // Still signed in here, so anything an earlier check said about this
  // connection is over.
  if (gone.why === 'same-account' && setSignInNotice(t.id, null)) pushState();
  return gone;
}

async function applyFollowAccount(t, decision, why) {
  // Asked AGAIN, immediately before committing. The probe took a round trip to
  // Microsoft, and a run, a card or a queued message can have arrived while it
  // was in the air. Re-checking here is what makes the four conditions a
  // guarantee rather than a snapshot.
  const holds = signin.followHolds(identityHoldFlags(t.id));
  if (holds.length) {
    const offered = { ...decision, action: 'offer', why: 'held', holds };
    if (setSignInNotice(t.id, signin.followNotice(offered))) pushState();
    return offered;
  }
  const wasIn = signin.tenantIdOf(t.profile.graphTenantId);
  try {
    await graphAuth.followSession(t.profile, { resource: t.resource });
  } catch {
    // Invisible and harmless, by contract: followSession mints the new sign-in
    // BEFORE it drops anything, so a failure here leaves every token exactly
    // where it was. No window was opened, no card is raised and nothing is
    // retried; the next event asks again.
    return null;
  }
  // Everything that was running as the account just left stops now, exactly as
  // it does for a switch the operator made: the PowerShell session that holds
  // its own credential, the cached tenant shape, and any low-risk agreement.
  // There can be no agreement here - one is a hold above - but this is the same
  // call, so the two paths cannot drift about what a changed account costs.
  endConnectionWork(t, 'account_switched');
  // Landed in another tenant: forget it and stop the run, exactly as a manual
  // switch does. See tenantMovedWork.
  const nowIn = signin.tenantIdOf(t.profile.graphTenantId);
  tenantMovedWork(t, wasIn, nowIn);
  // Who it is now, read and recorded the one way every surface reads it: the
  // central check ran inside the authorization above, and this is where
  // graphUpn moves. The probe's name is never written anywhere.
  const status = await signInStatus(t.id, { switched: true });
  const now = (status && status.ok && status.live) || decision.to;
  recordAccountSwitch(t.id, { from: decision.from, to: now, reason: why, automatic: true });
  setSignInNotice(t.id, signin.followNotice({ kind: 'followed', from: decision.from, to: now }));
  pushState();
  return { ...decision, action: 'followed', to: now };
}

// Both records get the identity change, from one call, the way an engine change
// is recorded. "Which account made this change" has to stay answerable across a
// switch, and the audit log is the machine's copy while the ticket is the one a
// person reads.
function recordAccountSwitch(profileId, e) {
  if (!assistant || typeof assistant.auditAccountSwitch !== 'function') return null;
  try {
    return assistant.auditAccountSwitch(profileId, e);
  } catch (err) {
    diag('recording the account change failed:', err.message);
    return null;
  }
}

// Warm the most-used portal in the background so its first open is instant.
// Creates the view (hidden, not added to the open-tabs list) if not present.
// Not on a profile with sign-in prompts off: with no session behind it, that
// hidden view would only load Microsoft's sign-in page, which nobody opened.
const PREWARM = ['azure-portal'];
function prewarmPortals() {
  const cloud = store.data.activeCloud;
  const profile = store.activeProfile();
  if (signin.promptsOff(profile)) return;
  for (const portalId of PREWARM) {
    const key = tabKey(profile.id, portalId);
    if (views.has(key)) continue;
    const portal = findPortal(cloud, portalId);
    if (!portal) continue;
    const url = resolvePortalUrl(portal, profile);
    if (url) createView(profile, portal, url); // stays hidden until opened
  }
}

// Recreate views for persisted tabs of the active profile (lazily: only active tab now).
function restoreProfileTabs() {
  const cloud = store.data.activeCloud;
  const profile = store.activeProfile();
  const tabsRec = normOpen(store.tabs(profile.id));
  tabsRec.open = tabsRec.open.filter((t) => portalFor(cloud, t.portalId, profile));
  if (tabsRec.active && !tabsRec.open.some((t) => t.tid === tabsRec.active)) {
    tabsRec.active = tabsRec.open.length ? tabsRec.open[tabsRec.open.length - 1].tid : null;
  }
  if (tabsRec.active) {
    const entry = tabsRec.open.find((t) => t.tid === tabsRec.active);
    const key = tabKey(profile.id, tabsRec.active);
    if (!views.has(key)) {
      const portal = portalFor(cloud, entry.portalId, profile);
      const url = resolvePortalUrl(portal, profile);
      if (url) createView(profile, portal, url, entry.tid);
      else tabsRec.active = null;
    }
  }
  store.save();
}

// The profile's terminals are held shut for the whole delete, from before the
// dialog until it has finished, been cancelled or failed. The profile still
// resolves until deleteProfile's last steps, across the awaits that clear its
// sessions, and a terminal opened in that gap would run on with the dying
// profile's folder and Azure CLI home and nothing left to end it.
async function deleteProfileHeld(profileId) {
  profileTerminals.hold(profileId);
  try {
    await deleteProfile(profileId);
  } finally {
    profileTerminals.release(profileId);
  }
}

async function deleteProfile(profileId) {
  const profile = store.data.profiles.find((p) => p.id === profileId);
  if (!profile) return;
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['Delete', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    title: 'Delete profile',
    message: `Delete profile "${profile.name}"?`,
    detail: 'This signs the profile out everywhere and permanently clears its cookies and cached data in Microsoft Dev Console.',
  });
  if (response !== 0) return; // cancelled: change nothing
  // Its phone link ends with it (src/phone.js).
  if (phone) phone.end(profileId, 'deleted');
  // THE PROFILE'S WORK ENDS FIRST, before anything it runs on is taken away.
  // A run on it kept going after the delete, and its tools look the id up
  // again on every call (they resolve strictly now, see profileById, so they
  // refuse rather than land on the tenant on screen). Stop also voids a
  // low-risk proposal and ends the agreement, and each engine settles the
  // run's open approval cards as it ends. forgetTenant drops the cached
  // tenant facts that would otherwise outlive the profile in memory.
  if (assistant) {
    try {
      assistant.stop(profileId);
      if (!profile.kind) assistant.forgetTenant(profileId, 'signed_out');
    } catch (err) {
      diag('ending the deleted profile\'s assistant work failed:', err.message);
    }
  }
  // Its PowerShell session holds its own Exchange / Graph credential for about
  // an hour and otherwise runs until the app quits. "Signs the profile out
  // everywhere" includes it, as sign out does (see endConnectionWork).
  if (psBridge) psBridge.drop(profileId, 'This PowerShell session ended because the profile was deleted.');
  // Its terminals too: each shell runs in the profile's folder with its Azure
  // CLI sign-in, both of which this delete is about to remove.
  profileTerminals.endProfile(profileId, 'deleted');
  if (profile.kind === 'email') store.data.emailActive = false;
  if (profile.kind === 'playbook') store.data.playbookActive = false;
  if (profile.kind === 'ticket') store.data.ticketActive = false;
  if (profile.kind === 'dashboard') store.data.dashboardActive = false;
  for (const [key, rec] of [...views]) {
    if (rec.profileId === profileId) destroyView(key);
  }
  // BOTH partitions. The Web browser tab has its own (browsePartitionFor), kept
  // apart so a site browsed there can never read the admin session cookies,
  // and the dialog's permanent clear covers its cookies too. Each has its own
  // try, so one that fails still leaves the other cleared.
  for (const part of [partitionFor(profileId), browsePartitionFor(profileId)]) {
    try {
      const ses = session.fromPartition(part);
      await ses.clearStorageData();
      await ses.clearCache();
    } catch (err) {
      diag(`profile data clear failed (${part}):`, err.message);
    }
  }
  vault.clear(profileId);
  // Also purge persisted refresh tokens (graph/arm/exchange/mail) so a deleted
  // profile leaves no durable, DPAPI-decryptable credential on disk - the dialog
  // promises a permanent clear, and these tokens mint access without the cookie.
  graphAuth.clear(profileId);
  // And its AWS Identity Center token, which AWS is asked to end.
  if (awsSso) awsSso.signOut(profileId).catch(() => {});
  // And its gcloud sign-in folder, whose credentials gcloud is asked to revoke.
  if (gcloud) gcloud.signOut({ id: profileId }).catch(() => {});
  // The same promise covers the profile's private Azure CLI home, where az
  // keeps its own token cache for the client's Azure.
  if (azureCli.removeConfig(profile, app.getPath('userData')) === false) {
    diag('profile Azure CLI data clear failed: the folder could not be removed (an open Azure CLI window can hold it).');
  }
  // And the Azure CLI folder its terminals had, for a profile with no tenant
  // (src/terminals.js), with any az sign-in made in one of them. Its
  // terminals ended above.
  if (terminals.removeTerminalAzureDir(app.getPath('userData'), profileId) === false) {
    diag('profile terminal Azure CLI data clear failed: the folder could not be removed.');
  }
  // And its AWS and Google Cloud CLI folders (src/cloud-cli-env.js), its
  // agents' and its terminals', with anything an aws or gcloud sign-in left there.
  if (cloudCliEnv.removeProfileDirs(app.getPath('userData'), profileId, fs) === false) {
    diag('profile AWS and Google Cloud CLI data clear failed: the folder could not be removed.');
  }
  // The assistant makes each folder once per run; a profile made again under
  // the same id (a Center's fixed id) must have its folders made again.
  if (assistant) assistant._cloudDirsMade.clear();
  // Its assistant working notes (src/notes.js) go too: the agent's own lines
  // about working on this profile, which the permanent clear covers and which
  // are read into no other profile's prompt. The conversations are kept, as
  // they always were, and each keeps the text it started with (its frame),
  // the notes digest of that moment included: a note taking effect only from
  // the next conversation is the rule (spec N5), and a conversation of a
  // fixed-id profile made again later (the Centers, Mailboxes, the Dashboard)
  // still holds what it said and read before, notes or not.
  if (assistant) workingNotes.remove(assistant.dataDir, profileId);
  // What main holds in memory about the profile's sign-ins goes with it.
  azureSignInCache.delete(profileId);
  signInProbedAt.delete(profileId);
  tenantMoves.delete(profileId);
  setSignInNotice(profileId, null);
  setAutofillNotice(profileId, null);
  autofill.forget(profileId);
  store.data.profiles = store.data.profiles.filter((p) => p.id !== profileId);
  // Again, now that the id resolves to nothing: belt and braces for a terminal
  // the hold above did not see coming.
  profileTerminals.endProfile(profileId, 'deleted');
  delete store.data.tabsByProfile[profileId];
  if (!profile.kind) silos.drop(store, profileId); // its assistant settings go with it
  if (store.data.activeProfileByCloud[profile.cloud] === profileId) {
    delete store.data.activeProfileByCloud[profile.cloud];
  }
  store.ensureDefaultProfile(store.data.activeCloud);
  store.save();
  restoreProfileTabs();
  showActiveView();
  pushState();
}

// ---------------------------------------------------------------- phone control
//
// A Claude conversation continued from the Claude mobile app (src/phone.js,
// upstream's phone-control design, not in this fork). main owns the
// wiring around the link: where the phone's conversation lives, which window
// takes what the phone sends, the answer path a phone approval goes through,
// and the switch's two channels.
const { PhoneControl, accountPaths } = require('./phone');
let phone = null;
const PHONE_WINDOW_ONLY = 'Phone control answers Microsoft Dev Console\'s own windows only.';

// A profile's Claude conversation as phone control sees it: the account's
// config folder and account record worked out from the very environment a
// Claude run on this profile gets (process.env with the account's
// CLAUDE_CONFIG_DIR over it, which every account, the default included, sets),
// and the engine the profile is on now.
// history reads the transcript, so it is asked for only when a link opens.
function phoneLocate(profileId, history) {
  const profile = silos.profileNamed(store, profileId);
  if (!profile || !assistant) return null;
  const c = assistant.phoneConversation(profile.id, { history });
  if (!c) return null;
  const where = accountPaths({ ...process.env, ...claudeAccountEnv(c.account) }, app.getPath('home'));
  return { ...c, ...where, engine: silos.get(store, profile).engine || 'claude', profileName: profile.name };
}

// The AWS Identity Center sign-in page for one profile (src/aws-sso.js): a
// window in the PROFILE'S OWN partition, so the sign-in AWS asks for (and any
// identity provider it hands over to) is that profile's session, never the
// operator's own browser or another profile's. Sandboxed with no Node, and no
// popups: the page only has to take an approval. Returns what signIn needs:
// { closed, close }.
function openAwsVerification(profileId, uri) {
  const page = new BrowserWindow({
    parent: win && !win.isDestroyed() ? win : undefined,
    width: 520,
    height: 700,
    title: 'Sign in to AWS',
    autoHideMenuBar: true,
    webPreferences: { partition: partitionFor(profileId), nodeIntegration: false, contextIsolation: true, sandbox: true },
  });
  page.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const closed = new Promise((resolve) => page.on('closed', resolve));
  page.loadURL(uri).catch(() => {});
  return { closed, close: () => { try { if (!page.isDestroyed()) page.destroy(); } catch { /* gone */ } } };
}

// Signs an AWS profile in from its profile menu. Only an AWS tenant profile;
// the answer is { ok, error? } with a fixed message, and the menu redraws from
// the state push either way.
async function awsSignInFor(profileId) {
  const profile = store.data.profiles.find((p) => p.id === profileId);
  if (!awsSso || !profile || profile.kind || profile.cloud !== 'aws') return { ok: false, error: 'That is not an AWS profile.' };
  const run = awsSso.signIn(profile, { openVerification: (uri) => openAwsVerification(profile.id, uri) });
  pushState();
  try {
    const r = await run;
    return { ok: true, persisted: r.persisted };
  } catch (err) {
    return { ok: false, error: (err && err.message) || 'The AWS sign-in failed.' };
  } finally {
    pushState();
  }
}

// Google's sign-in page for one Google Cloud profile (src/gcloud-signin.js),
// in the PROFILE'S OWN partition, sandboxed, with no popups, as the AWS page
// is. The code Google hands back for gcloud is read from the address of its
// code page (gcloudSignin.AUTHCODE_HOST) as the window is sent there, and the
// window is closed by signIn once gcloud has it. Only that host's code, with
// the same state as gcloud's link, is read (gcloudSignin.codeFromRedirect);
// every other page is ordinary sign-in browsing in the profile's session.
function openGcpPage(profileId, link, onCode) {
  const page = new BrowserWindow({
    parent: win && !win.isDestroyed() ? win : undefined,
    width: 520,
    height: 700,
    title: 'Sign in to Google Cloud',
    autoHideMenuBar: true,
    webPreferences: { partition: partitionFor(profileId), nodeIntegration: false, contextIsolation: true, sandbox: true },
  });
  page.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  let handed = false;
  const look = (url) => {
    if (handed) return;
    const code = gcloudSignin.codeFromRedirect(url, link);
    if (!code) return;
    handed = true;
    onCode(code);
  };
  page.webContents.on('will-redirect', (_e, url) => look(url));
  page.webContents.on('will-navigate', (_e, url) => look(url));
  page.webContents.on('did-navigate', (_e, url) => look(url));
  const closed = new Promise((resolve) => page.on('closed', resolve));
  page.loadURL(link).catch(() => {});
  return { closed, close: () => { try { if (!page.isDestroyed()) page.destroy(); } catch { /* gone */ } } };
}

async function gcpSignInFor(profileId) {
  const profile = store.data.profiles.find((p) => p.id === profileId);
  if (!gcloud || !profile || profile.kind || profile.cloud !== 'gcp') return { ok: false, error: 'That is not a Google Cloud profile.' };
  gcloudLocate(true);
  const run = gcloud.signIn(profile, { openPage: (link, onCode) => openGcpPage(profile.id, link, onCode) });
  pushState();
  try {
    const r = await run;
    return { ok: true, account: r.account };
  } catch (err) {
    return { ok: false, error: (err && err.message) || 'The Google Cloud sign-in failed.' };
  } finally {
    pushState();
  }
}

async function gcpSignOutFor(profileId) {
  const profile = store.data.profiles.find((p) => p.id === profileId);
  if (!gcloud || !profile || profile.kind || profile.cloud !== 'gcp') return { ok: false, error: 'That is not a Google Cloud profile.' };
  // Pushed as soon as the account is dropped (signOut does that before its
  // revoke), so the menu says "Signing out" at once, and again when done.
  const done = gcloud.signOut(profile);
  pushState();
  await done;
  pushState();
  return { ok: true };
}

// Which account each Google Cloud profile's folder holds, read once after
// launch (one gcloud call each, one at a time, behind the window). Only for a
// profile whose folder exists, so a launch with no Google Cloud sign-in runs
// no gcloud at all.
async function refreshGcloudStatus() {
  if (!gcloud || !gcloudLocate()) return;
  for (const profile of store.data.profiles.filter((p) => p.cloud === 'gcp' && !p.kind)) {
    const dir = gcloudSignin.signinDir(app.getPath('userData'), profile.id);
    if (dir && fs.existsSync(dir)) await gcloud.refresh(profile);
  }
  pushState();
}

async function awsSignOutFor(profileId) {
  const profile = store.data.profiles.find((p) => p.id === profileId);
  if (!awsSso || !profile || profile.kind || profile.cloud !== 'aws') return { ok: false, error: 'That is not an AWS profile.' };
  await awsSso.signOut(profile.id);
  pushState();
  return { ok: true };
}

// Tells the operator, once per store, that their own AWS or Google Cloud
// credentials are on this computer and what the assistants' guard over them
// does (src/operator-stores.js). Not shown to a throwaway copy
// (FLIGHTDECK_DEV_ROOT, which npm run smoke uses): a dialog there would sit
// over the window the smoke test drives, and the stores it would name are the
// developer's, not that copy's.
function noticeOperatorStores() {
  if (process.env.FLIGHTDECK_DEV_ROOT) return;
  const { stores } = operatorStores.present(process.env, fs);
  const { tell, remember } = operatorStores.noticeDecision(store.data.operatorStoreNotice, stores.map((s) => s.id));
  // A store is remembered as told only once the dialog has been shown: one
  // that failed, or had no window to show in, is told again next launch.
  const keep = (ids) => {
    if (JSON.stringify(ids) === JSON.stringify(store.data.operatorStoreNotice || [])) return;
    store.data.operatorStoreNotice = ids;
    store.save();
  };
  const untold = remember.filter((id) => !tell.includes(id));
  if (!tell.length || !win || win.isDestroyed()) return keep(untold);
  keep(untold);
  dialog.showMessageBox(win, {
    type: 'warning',
    title: 'Your own cloud credentials',
    message: 'Your own AWS or Google Cloud credentials are on this computer',
    detail: operatorStores.noticeText(stores.filter((s) => tell.includes(s.id))),
  }).then(() => keep(remember)).catch(() => {});
}

// Whether tenant data from a government cloud can be in the chat, so the
// switch says it would be stored in claude.ai too. The workspace views read
// across every project, so they count when any tenant profile does.
function phoneGov(profile) {
  // isGovCloud rather than "not Commercial", so an AWS or Google Cloud profile
  // is not described as holding government tenant data.
  const gov = (p) => !!p && !!p.cloud && isGovCloud(p.cloud);
  return profile.kind ? (store.data.profiles || []).some((p) => p && !p.kind && gov(p)) : gov(profile);
}

// The ONE window that shows the assistant: the popout while it is out, the
// main window otherwise. A message from the phone must be sent and queued once.
// A window whose page is gone or still loading has no listener for it, so the
// other one takes it; the page then says it took it (phone-ack).
function phoneWindowSend(payload) {
  const ready = (w) => !!w && !w.isDestroyed() && !!w.webContents && !w.webContents.isDestroyed() && !w.webContents.isLoading();
  const target = ready(asstWin) ? asstWin : ready(win) ? win : null;
  if (!target) return false;
  target.webContents.send('phone-event', payload);
  return true;
}

// A phone Allow or Deny goes through the very call a click on the card makes
// (assistant-approval), so every rule the gate applies to an answer applies to
// this one. Both windows then close the card.
function phoneAnswer(profileId, id, allow) {
  const r = assistant.approvalAnswer(String(id || ''), allow === true, '');
  if (r && !r.error) broadcast('phone-event', { type: 'approval', profileId, engine: 'claude', id, approved: allow === true, refused: r.refused || '' });
  return r;
}

function createPhone() {
  phone = new PhoneControl({
    loadBridge: () => import('@anthropic-ai/claude-agent-sdk/bridge'),
    loadSdk: () => import('@anthropic-ai/claude-agent-sdk'),
    locate: (profileId) => phoneLocate(profileId, false),
    conversation: (profileId) => phoneLocate(profileId, true),
    deliver: (profileId, m) => phoneWindowSend({ type: 'message', profileId, engine: 'claude', id: m.id, text: m.text, attachments: m.attachments }),
    answer: phoneAnswer,
    // The Stop button, pressed in the page that shows the assistant, so the
    // queue behind the run is cleared too. With no window, the run is stopped
    // here.
    interrupt: (profileId) => { if (!phoneWindowSend({ type: 'stop', profileId, engine: 'claude' })) assistant.stop(profileId); },
    onChange: (profileId, said) => broadcast('phone-event', { type: 'state', profileId, engine: 'claude', said: said || '' }),
    log: (line) => appendDiag('phone: ' + line),
  });
  assistant.setPhone(phone);
  // The switch, in both of Flightdeck's windows (the popout has the same
  // header). Nothing else may ask.
  ipcMain.handle('phone-state', (e, profileId) => {
    if (!fromAppWindow(e)) return { status: 'off', available: false, why: PHONE_WINDOW_ONLY };
    const where = phoneLocate(profileId, false);
    if (!where) return { profileId, status: 'off', reason: '', title: '', available: false, why: 'That profile no longer exists.', gov: false };
    const profile = silos.profileNamed(store, profileId);
    return { profileId: profile.id, ...phone.view(profile.id), ...phone.check(where.configDir), gov: phoneGov(profile) };
  });
  ipcMain.handle('phone-set', async (e, arg) => {
    if (!fromAppWindow(e)) return { error: PHONE_WINDOW_ONLY };
    const { profileId, on } = arg && typeof arg === 'object' ? arg : {};
    const profile = silos.profileNamed(store, profileId);
    if (!profile) return { error: 'That profile no longer exists.' };
    if (on !== true) {
      await phone.end(profile.id, 'operator');
      return { ok: true };
    }
    // Claude conversations only. The page shows no switch for Codex or the
    // Custom API, and a request for one is refused here as well.
    if ((silos.get(store, profile).engine || 'claude') !== 'claude') return { error: 'Phone works in Claude conversations only.' };
    return phone.start(profile.id);
  });
  // The page took a message from the phone (drawn, and sent or queued), or
  // could not. error is the class of what went wrong there, nothing more.
  ipcMain.on('phone-ack', (e, arg) => {
    if (!fromAppWindow(e)) return;
    const { profileId, id, ok, error } = arg && typeof arg === 'object' ? arg : {};
    phone.ack(String(profileId || ''), String(id || ''), ok === true, typeof error === 'string' ? error : '');
  });
}

// ---------------------------------------------------------------- context menu

function popupChipMenu(tid, x, y) {
  const profile = store.activeProfile();
  const entry = normOpen(store.tabs(profile.id)).open.find((t) => t.tid === tid);
  const portalId = entry ? entry.portalId : tid;
  const rec = views.get(tabKey(profile.id, tid));
  const cloud = store.data.activeCloud;
  const portal = portalFor(cloud, portalId, profile);
  // A tab that already is a favorite is not offered as one again.
  const isFav = favorites.isFavId(portalId);
  const pin = isFav ? null : favoritePrefill(cloud, rec);
  const template = [
    { label: portal ? (portal.favorite ? favorites.menuLabel(portal, favorites.otherTenant(portal, tenantNamesOf(profile))) : portal.name) : portalId, enabled: false },
    { type: 'separator' },
    { label: 'Open another', click: () => openPortalNew(portalId) },
    { label: 'Reload', enabled: !!rec, click: () => rec?.view.webContents.reload() },
    { label: 'Copy URL', enabled: !!rec?.url, click: () => copyText(rec.url) },
    { label: 'Open in browser', enabled: !!rec?.url, click: () => openWebLink(rec.url) },
    ...(isFav ? [] : [{ label: 'Add to Favorites...', enabled: !!pin, click: () => editFavorites({ cloud, prefill: pin }) }]),
    { type: 'separator' },
    { label: 'Close', enabled: true, click: () => closeTab(tid) },
  ];
  Menu.buildFromTemplate(template).popup({ window: win, x: Math.round(x), y: Math.round(y) });
}

// The category dropdown, as a native OS menu. Native menus render above the
// portal's native layer, so this is reliable where an HTML overlay raced with
// hiding the portal. A checkmark marks portals already open; "Open another"
// starts a second instance.
function popupCatMenu(cat, x, y) {
  // The Favorites button is not a catalog category: its menu is built from
  // the cloud's own favorites list (popupFavMenu).
  if (cat === favorites.GROUP) return popupFavMenu(x, y);
  const cloud = store.data.activeCloud;
  const profile = store.activeProfile();
  const openIds = new Set(normOpen(store.tabs(profile.id)).open.map((t) => t.portalId));
  const items = portalsForCloud(cloud).filter((p) => p.category === cat);
  if (!items.length) return;
  const another = [];
  const template = items.map((p) => {
    const isOpen = openIds.has(p.id);
    // A {spo} portal needs the directory lookup, not a typed tenant name, and it
    // resolves itself on open, so it is never labelled "needs tenant".
    const usesSpo = !!p.urlTemplate && p.urlTemplate.includes('{spo}');
    const needsTenant = !!p.urlTemplate && !usesSpo && !p.url && !profile.tenant;
    if (isOpen) another.push({ label: p.name, click: () => openPortalNew(p.id) });
    return {
      label: p.name + (needsTenant ? '  (needs tenant)' : ''),
      type: 'checkbox',
      checked: isOpen,
      click: () => openPortal(p.id),
    };
  });
  if (another.length) {
    template.push({ type: 'separator' }, { label: 'Open another', submenu: another });
  }
  const px = Number.isFinite(x) ? Math.max(0, Math.round(x)) : null;
  const py = Number.isFinite(y) ? Math.max(0, Math.round(y)) : null;
  Menu.buildFromTemplate(template).popup(px != null && py != null ? { window: win, x: px, y: py } : { window: win });
}

// ---------------------------------------------------------------- favorites

// The page a view is on, as a new favorite starts out: its address, when the
// favorites rules take it for this cloud and it is not a favorite already, and
// its title as the name. null when it cannot be pinned, which greys the item
// that offers it. The title is the page's own text, so it is cleaned as a name
// is and only ever shown as a field's value; nothing passes it to an agent.
function favoritePrefill(cloud, rec) {
  if (!rec || !rec.url) return null;
  // Without the parameters that carry a credential: a page just signed in to
  // can still have a code, a token or a signature in its address.
  const u = favorites.checkUrl(cloud, favorites.pinnable(rec.url));
  if (!u.ok) return null;
  if (favorites.view(store, cloud).some((f) => f.url === u.url)) return null;
  return { name: favorites.cleanName(rec.title || '', u.host), url: u.url };
}

// The names the tenant of a profile is known by, in lower case: the tenant it
// names (as profile-save keeps it, read back as a domain), the tenant its
// sign-in landed in, and the onmicrosoft domain of its SharePoint prefix. A
// favorite that links into a tenant none of these name says which on its menu
// item and its row in the editor (favorites.otherTenant). Empty for a
// workspace, which has no tenant.
function tenantNamesOf(profile) {
  if (!profile || profile.kind) return [];
  const names = signin.tenantDomainsOf(profile.tenant, profile.cloud);
  const id = signin.tenantIdOf(profile.graphTenantId);
  if (id) names.push(id);
  const spo = signin.cachedSpoPrefix(profile);
  if (spo) names.push(...signin.tenantDomainsOf(spo, profile.cloud));
  return names;
}

// Opens the favorites editor, a dialog in the main window's page. Sent only
// from main's own menus; the page answers through the favorites-* channels,
// which check everything again.
function editFavorites(payload) {
  if (win && !win.isDestroyed()) win.webContents.send('favorites-edit', payload);
}

// The Favorites button's dropdown: the cloud's favorites, checked when open and
// with "Open another" as the category menus have, then the ways to add one and
// to manage the list.
function popupFavMenu(x, y) {
  const profile = store.activeProfile();
  // The Dashboard, the Centers and Mailboxes draw no category row.
  if (profile.kind) return;
  const cloud = store.data.activeCloud;
  const openIds = new Set(normOpen(store.tabs(profile.id)).open.map((t) => t.portalId));
  const list = favorites.view(store, cloud);
  const known = tenantNamesOf(profile);
  const another = [];
  const template = list.map((f) => {
    const isOpen = openIds.has(f.id);
    const label = favorites.menuLabel(f, favorites.otherTenant(f, known));
    if (isOpen) another.push({ label, click: () => openPortalNew(f.id) });
    return { label, type: 'checkbox', checked: isOpen, click: () => openPortal(f.id) };
  });
  if (!list.length) template.push({ label: 'No favorites yet', enabled: false });
  if (another.length) template.push({ type: 'separator' }, { label: 'Open another', submenu: another });
  const here = favoritePrefill(cloud, activeViewRec());
  template.push(
    { type: 'separator' },
    { label: 'Add this page...', enabled: !!here, click: () => editFavorites({ cloud, prefill: here }) },
    { label: 'Add favorite...', click: () => editFavorites({ cloud }) },
    { label: 'Manage favorites...', enabled: list.length > 0, click: () => editFavorites({ cloud, manage: true }) },
  );
  const px = Number.isFinite(x) ? Math.max(0, Math.round(x)) : null;
  const py = Number.isFinite(y) ? Math.max(0, Math.round(y)) : null;
  Menu.buildFromTemplate(template).popup(px != null && py != null ? { window: win, x: px, y: py } : { window: win });
}

// A removed favorite leaves no tab behind in any tenant profile of its cloud:
// the list is shared by all of them, so any of them can have it open. A tab
// that was a profile's active one gives way to its neighbour, as closeTab does;
// the profile on screen gets that neighbour's view at once, and a background
// profile builds it when the operator returns (restoreProfileTabs). A view of
// it that no tab names goes too, and so does any in the Dashboard, a Center or
// Mailboxes: openPortalNew never opens a favorite there, so a tab or view of
// one there is a stray (a hand-edited store) and goes with the rest.
function closeFavoriteTabs(cloud, id) {
  const inCloud = new Set(store.data.profiles.filter((p) => p.kind || p.cloud === cloud).map((p) => p.id));
  for (const [key, rec] of [...views]) {
    if (rec.portalId === id && inCloud.has(rec.profileId)) destroyView(key);
  }
  for (const pid of inCloud) {
    const tabsRec = store.data.tabsByProfile[pid];
    if (!tabsRec) continue;
    normOpen(tabsRec);
    const keep = tabsRec.open.filter((t) => t.portalId !== id);
    if (keep.length === tabsRec.open.length) continue;
    if (tabsRec.open.some((t) => t.tid === tabsRec.active && t.portalId === id)) {
      const at = tabsRec.open.findIndex((t) => t.tid === tabsRec.active);
      const before = tabsRec.open.slice(0, at).filter((t) => t.portalId !== id).length;
      const next = keep[Math.min(before, keep.length - 1)];
      tabsRec.active = next ? next.tid : null;
    }
    tabsRec.open = keep;
  }
  store.save();
  restoreProfileTabs();
  showActiveView();
}

// ------------------------------------------------------- tenant config backup

// Take a point-in-time snapshot of one tenant's configuration.
//
// All reads, so it is safe on a schedule and safe immediately before a change.
// A section that cannot be read is recorded as failed WITH its reason rather
// than omitted: a snapshot that quietly drops what it could not see would later
// diff as though those objects never existed.
async function captureConfig(profile, { allowInteractive = false } = {}) {
  if (!graphClient || !profile) return { error: 'Graph is not available.' };
  if (!profile.workspace) return { error: 'This profile has no workspace to store a snapshot in.' };
  // Every page of every section, or the section is recorded as failed: see
  // configbackup.capture, which holds the reads so they can be tested apart
  // from Electron.
  const { sections, failed } = await configbackup.capture(graphClient, profile, { allowInteractive });
  const snapshot = {
    at: new Date().toISOString(),
    profile: profile.name,
    profileId: profile.id,
    tenant: profile.tenant || '',
    cloud: cloudName(profile.cloud),
    sections,
  };
  const prev = configbackup.latest(profile.workspace);
  const saved = configbackup.save(profile.workspace, snapshot);
  configbackup.prune(profile.workspace);
  // The delta against the previous snapshot is the half an operator acts on, so
  // it is computed here rather than left for a later call to discover.
  const delta = prev ? configbackup.diff(prev, saved ? { ...snapshot, id: saved.id } : snapshot) : null;
  return {
    id: saved ? saved.id : null,
    at: snapshot.at,
    file: saved ? saved.file : null,
    captured: Object.keys(sections).filter((k) => sections[k].ok).length,
    total: configbackup.SECTIONS.length,
    failed,
    delta,
  };
}

// ---------------------------------------------------------------- fleet drift

// How many directory roles' member lists the drift sweep reads at once.
const DRIFT_ROLE_MEMBER_CONCURRENCY = 4;
// The most the whole sweep may spend waiting out Graph throttling, across
// every tenant and read. The scheduler stops a sweep at 10 minutes, and a
// stopped sweep saves nothing for ANY tenant, so one heavily throttled tenant
// must not be able to wait the rest out. Past this, a throttled read is
// "unknown", as before the retry existed.
const DRIFT_THROTTLE_BUDGET_MS = 3 * 60 * 1000;

// signal: an AbortSignal from the scheduler, aborted when the sweep has run
// past its time. The Graph reads already in flight cannot be called back, but
// the sweep stops at the next tenant, and a sweep that was stopped saves no run
// and files no ticket: the scheduler has moved on, and a late finish would
// otherwise file tickets while the next background run is going.

async function runDriftSweep({ fileTickets = false, signal = null } = {}) {
  const stopped = () => !!(signal && signal.aborted);
  if (!graphClient) return { error: 'Graph is not available.' };
  const bl = baseline.loadBaseline(tickets ? tickets.repoPath() : null);
  const pr = pricing.loadPrices(tickets ? tickets.repoPath() : null);
  const profiles = microsoftTenantProfiles();
  const out = [];
  // Shared by every read in this sweep (see DRIFT_THROTTLE_BUDGET_MS).
  const throttleBudget = { ms: DRIFT_THROTTLE_BUDGET_MS };
  for (const p of profiles) {
    if (stopped()) return { error: 'The drift sweep was stopped because it ran too long.' };
    // Every read is independently optional. A profile that has never been
    // signed into yields nulls and evaluates to unknowns, which is the honest
    // answer rather than an error the operator has to interpret.
    // Silent only. A fleet sweep must never raise a sign-in window: it would
    // raise one per unsigned profile, and Microsoft's dialog does not say
    // which tenant it is asking for.
    //
    // A denied read is recorded with the scope it needs. Several checks depend
    // on permissions a tenant may never have consented, and "unknown" without
    // naming the missing scope leaves the operator with a gap and no next
    // step. graph_elevate consents these per tenant.
    const denied = new Map(); // scope -> reason seen
    // A 403 the signed-in ACCOUNT's roles caused is not a missing consent, and
    // recording it as one sent the operator to consent a scope that was already
    // there. It is kept apart, so the card can name the account and the Switch
    // account action instead (see src/signin.js).
    const roleDenied = new Set(); // Graph error code of each role refusal seen
    // maxPages, when given, reads every page of a collection up to that many
    // (see GraphClient.requestAll). The population checks judge the whole
    // tenant, and one page of it used to pass for all of it: 999 users, or a
    // hundred applications. A read stopped by the cap comes back with
    // truncated: true, which baseline.js treats as a sample.
    const get = async (path, opts, scope, maxPages) => {
      try {
        // A throttled read (429) is waited out and tried again, within a cap
        // and the sweep's shared budget (GraphClient.request retryThrottle),
        // instead of becoming a silent "unknown". The sweep's stop signal
        // ends a wait at once.
        const q = { ...(opts || {}), allowInteractive: false, retryThrottle: { signal, budget: throttleBudget } };
        const r = maxPages
          ? await graphClient.requestAll(p, path, q, { maxPages })
          : await graphClient.request(p, 'GET', path, q);
        if (r && r.ok) return r.json;
        // Both are recorded, never one instead of the other. A role refusal used
        // to suppress the missing-scope record for that check entirely, so a
        // tenant with a real consent gap AND a role problem lost the half it
        // could act on.
        const loss = signin.roleLoss(r, 'graph');
        if (loss) roleDenied.add(loss.code || '');
        if (r && (r.status === 403 || r.status === 401) && scope) {
          denied.set(scope, (r.json && r.json.error && r.json.error.code) || ('HTTP ' + r.status));
        }
        return null;
      } catch { return null; }
    };
    // Establish once whether this profile can be read at all, so the report can
    // say "not signed in" instead of showing seven identical unknowns with no
    // cause. This is the common case: a profile is far more often unsigned than
    // partially readable.
    let signedIn = true;
    try {
      await graphAuth.getToken(p, { resource: 'graph', allowInteractive: false });
    } catch {
      signedIn = false;
    }
    // Skip the reads entirely when there is no usable token: seven guaranteed
    // failures per profile is latency spent to learn what we already know.
    const facts = { profile: p.name, tenant: p.tenant || '' };
    // Directory roles, each with its full member list. $expand=members stops
    // at 20 members per role and gives no link to the rest, so the 21st holder
    // of a privileged role was never judged by admin-mfa. A role whose members
    // could not be read in full is left without a members array, which every
    // check already reads as "members unknown" rather than as nobody.
    const readRoles = async () => {
      const roles = await get('/directoryRoles', {}, 'RoleManagement.Read.Directory', 50);
      const rows = baseline.list(roles);
      if (!rows) return roles;
      // A few roles at a time, not every role at once: a tenant has dozens of
      // directory roles, and asking for all their members together is what
      // spends the tenant's Graph budget and draws the 429s.
      const withMembers = await mapLimit(rows, DRIFT_ROLE_MEMBER_CONCURRENCY, async (role) => {
        if (!role || !role.id) return role;
        const m = await get('/directoryRoles/' + encodeURIComponent(role.id) + '/members', {}, 'RoleManagement.Read.Directory', 50);
        const members = baseline.list(m);
        return members && !m.truncated ? { ...role, members } : role;
      });
      return { value: withMembers };
    };
    if (signedIn) {
      const [
        organization, subscribedSkus, userCount, conditionalAccessPolicies, securityDefaults,
        directoryRoles, disabledUsers, enabledUsers, mfaRegistration, authorizationPolicy,
        authenticationMethodsPolicy, applications,
      ] = await Promise.all([
        get('/organization'),
        get('/subscribedSkus'),
        get('/users/$count', { headers: { ConsistencyLevel: 'eventual' } }),
        get('/identity/conditionalAccess/policies', {}, 'Policy.Read.All'),
        get('/policies/identitySecurityDefaultsEnforcementPolicy', {}, 'Policy.Read.All'),
        readRoles(),
        get('/users', { query: { $filter: 'accountEnabled eq false', $select: 'id,displayName,userPrincipalName,assignedLicenses', $top: '999' } }, 'User.Read.All', 50),
        // signInActivity is what makes an account provably stale rather than
        // merely old, and it is the property most likely to be refused.
        // Graph serves at most 120 users a page when it is selected, so the
        // page cap is higher here to cover the same size of tenant.
        // createdDateTime lets the check leave out an account too new to
        // have signed in yet.
        get('/users', { query: { $filter: 'accountEnabled eq true', $select: 'id,displayName,userPrincipalName,createdDateTime,signInActivity', $top: '120' } }, 'AuditLog.Read.All', 400),
        get('/reports/authenticationMethods/userRegistrationDetails', { query: { $top: '999' } }, 'AuditLog.Read.All', 50),
        get('/policies/authorizationPolicy', {}, 'Policy.Read.All'),
        get('/policies/authenticationMethodsPolicy', {}, 'Policy.Read.AuthenticationMethod'),
        get('/applications', { query: { $select: 'id,displayName,appId,passwordCredentials,keyCredentials', $top: '999' } }, 'Application.Read.All', 50),
      ]);
      Object.assign(facts, {
        organization, subscribedSkus, userCount,
        conditionalAccessPolicies, securityDefaults, directoryRoles, disabledUsers,
        enabledUsers, mfaRegistration, authorizationPolicy, authenticationMethodsPolicy, applications,
        // The engine is pure and never reads a clock, so the two checks that
        // need "now" (stale accounts, expiring credentials) are given it here.
        now: Date.now(),
      });
    }
    // The same two reads the baseline already made, valued. Seats always,
    // dollars only for SKUs the operator has priced: see src/pricing.js.
    const money = signedIn
      ? pricing.evaluate({
        skus: baseline.normalizeSkus(facts.subscribedSkus),
        disabledUsers: baseline.list(facts.disabledUsers),
        disabledTruncated: !!(facts.disabledUsers && facts.disabledUsers.truncated),
        profileId: p.id,
        prices: pr.prices,
      })
      : null;
    out.push({
      ...baseline.evaluate(facts, bl.baseline),
      profileId: p.id,
      signedIn,
      missingScopes: [...denied.keys()].sort(),
      // One already-worded sentence, or null. It names the account the sweep
      // went out as, when one is known, because that is the fact the operator
      // cannot see anywhere else.
      roleLoss: roleDenied.size
        ? signin.roleLossText((graphAuth.identityOf(p.id) || {}).upn || null, { code: [...roleDenied].filter(Boolean)[0] || '' }, 'tenant')
        : null,
      money,
    });
  }
  const fleetMoney = pricing.summarize(out);
  // Seed the price template only when there is waste to price and no file yet.
  // Writing it unconditionally would drop a stray file into the ticket repo of
  // a fleet that has nothing to value; writing it here means the "needs a
  // price" line in the UI points at a file that actually exists. Never
  // overwrites, so an operator's edits are safe.
  if (!pr.exists && fleetMoney.unpriced.length && tickets) {
    try { pricing.writeTemplate(tickets.repoPath()); } catch (err) { diag('price template write failed:', err.message); }
  }
  const report = {
    at: new Date().toISOString(),
    baselineError: bl.error || null,
    priceError: pr.error || null,
    fleet: baseline.summarize(out),
    money: fleetMoney,
    results: out,
  };
  // The delta is computed against what is ALREADY on disk, so it has to be
  // read before this run is saved over the top of it.
  const userData = app.getPath('userData');
  // No `before`: this run is not on disk yet, so every stored run is older
  // than it and all of them are candidates for the per-profile comparison.
  const delta = drift.compareDeep(drift.history(userData), report);
  // Persist before returning. A run held only in the renderer vanishes on
  // navigation: no trend, nothing to hand a client, nothing to reason over
  // later. Failure to save must not lose the run the operator just waited for.
  if (stopped()) return { error: 'The drift sweep was stopped because it ran too long.' };
  const saved = drift.save(userData, report);
  drift.prune(userData);
  // Judged against the defaults because the operator's baseline could not be
  // read or parsed, a sweep can see regressions that are only overrides it
  // did not apply. The report still shows them, with baselineError, but none is
  // filed as a ticket until the baseline reads cleanly again.
  if (fileTickets && bl.error) diag('drift tickets not filed:', bl.error);
  const filed = fileTickets && !bl.error ? fileDriftRegressions(delta) : [];
  return { ...report, id: saved ? saved.id : undefined, delta, filed };
}

// Turn regressions into tickets in the affected tenant's own project.
//
// Only transitions reach here (see drift.compareDeep), so a standing failure
// never mints anything, even across a run where it briefly could not be read:
// this fires when a check that was passing stops passing, or is read for the
// first time and fails, which is an event, not a backlog. The driftKey dedupe
// is the belt for the cases transitions alone do not cover - a flapping check,
// or a tenant that goes dark and comes back still broken.
function fileDriftRegressions(delta) {
  if (!tickets || !delta || !Array.isArray(delta.regressions)) return [];
  const byProfile = new Map(tickets.listProjects().filter((p) => p.profile).map((p) => [p.profile, p]));
  const filed = [];
  for (const r of delta.regressions) {
    const project = byProfile.get(r.profileId);
    // A tenant with no project has nowhere to file. Every tenant profile gets
    // one at creation, so this is the profile deleted mid-sweep case: skip it
    // rather than dropping the finding into some other client's project.
    if (!project) continue;
    try {
      if (tickets.findOpenByDriftKey(r.key).length) continue;
      // Worded from what the regression knows: only a check actually seen
      // passing is described as passing (see drift.regressionLead).
      const ask =
        drift.regressionLead(r) + '\n\n' +
        `Check: ${r.title} (${r.check}, ${r.severity} severity, ${r.category})\n` +
        `Expected: ${r.expected}\n` +
        `Was: ${r.wasFound === null ? '(not recorded)' : r.wasFound}\n` +
        `Now: ${r.found === null ? '(not recorded)' : r.found}\n` +
        `Finding: ${r.finding}\n\n` +
        `Confirm the reading against the live tenant before acting on it: a sweep reads once and a transient Graph result can look like a change. ` +
        `If it is real, establish WHO changed it and when from the audit log before proposing a fix, because the change may have been deliberate.`;
      const t = tickets.create({
        project: project.id,
        title: `Drift: ${r.title} on ${r.profile}`,
        ask,
        priority: r.severity === 'high' ? 'high' : r.severity === 'low' ? 'low' : 'normal',
        source: 'drift',
        driftKey: r.key,
      });
      filed.push({ id: t.id, key: r.key, profile: r.profile, check: r.check });
    } catch (err) {
      // One tenant's filing failure must not cost the rest of the sweep.
      diag('drift ticket failed for ' + r.key + ':', err.message);
    }
  }
  if (filed.length) pushState();
  return filed;
}


function wireIpc() {
  // WHICH WINDOW MAY ASK. The popped-out assistant loads the same preload as
  // the main window (index.html?view=assistant), so every channel here is
  // reachable from it, and it renders agent-written text. A channel that
  // changes operator state, drives the live portal view or hands a file to
  // Windows answers the main window only, checked with fromMainWindow.
  //
  // The exceptions are the controls the popout itself shows: the assistant
  // panel's own header, composer and settings (send, stop, mode, model,
  // approval cards, context chips, attachments, the engine account and Custom
  // API pickers, the tenant CLI sign-in) and copy buttons in the log. Those
  // stay open to it on purpose; everything the popout hides (banner, stage,
  // file panel, terminals, dashboard, ticket and playbook centers) is refused.
  //
  // Some groups of channels are registered from their own modules (files-ipc,
  // account-ipc, mailbox-ipc, playbook-ipc, ticket-ipc, updates-ipc,
  // profile-ipc, settings-ipc, stage-ipc). Each is handed fromMainWindow and
  // keeps this same rule and its exceptions; its unit test drives every
  // handler from a stand-in for the popout.
  const fromMainWindow = (e) => fromWindow(win, e);
  // The terminals are listed for the main window only, as in pushState.
  ipcMain.handle('get-state', (e) => (fromMainWindow(e) ? serializeState() : terminals.withoutTerminals(serializeState())));
  // Switching cloud or profile ends a low-risk agreement on the profile being
  // left (see open-local-nav), and deleting one is final, so none of these may
  // come from the popout.
  ipcMain.on('select-cloud', (e, cloudId) => { if (fromMainWindow(e)) selectCloud(cloudId); });
  ipcMain.on('select-profile', (e, profileId) => { if (fromMainWindow(e)) selectProfile(profileId); });
  ipcMain.on('delete-profile', (e, profileId) => { if (fromMainWindow(e)) deleteProfileHeld(profileId); });
  // ---- mailboxes and the Dashboard calendar ---- (src/mailbox-ipc.js)
  wireMailboxIpc({
    ipcMain, fromMainWindow, openDashboard,
    mailboxes: { open: openMailboxes, connect: connectMailbox, setDrafting: setMailboxDrafting, setCalendar: setMailboxCalendar, setCalendarEdit: setMailboxCalendarEdit, remove: removeMailbox },
    calendar: { read: readCalendars, draftId: () => calDrafts.mint(), getEvent: getCalendarEvent, write: writeCalendar },
  });
  // ---- favorites, chat width, subtask workers ---- (src/settings-ipc.js)
  wireSettingsIpc({
    ipcMain, fromMainWindow, store, pushState, subtaskOptions, closeFavoriteTabs,
    showMessageBox: (opts) => dialog.showMessageBox(win, opts),
  });
  // Profile terminals (src/terminals.js, where every channel is tested). Main
  // window only, like the favorites channels (src/settings-ipc.js): the
  // popped-out assistant renders agent-written text, and a script that got into
  // it must not be able to open a shell, type into one or read what it printed. Every call is held
  // to the profile on screen, and the page only ever asks for 'powershell' or
  // 'bash': main picks the program from the shells it found. The sender must
  // also be the window's top frame showing exactly the app page, so a page
  // that got loaded into the window some other way is refused too.
  terminals.wireIpc(ipcMain, {
    fromMainWindow: (e) => fromMainWindow(e) && fromAppFrame(e, APP_PAGE_URL.href),
    registry: profileTerminals,
    activeProfile: () => store.activeProfile(),
    store,
    onChange: () => pushState(),
    setFocus: (on) => { terminalFocused = on; },
    // A link a shell printed opens in the operator's own browser, http and
    // https only (safeLink in src/terminals.js), never in a Flightdeck window.
    openExternal: (url) => { shell.openExternal(url).catch(() => {}); },
  });
  // ---- the stage ---- (src/stage-ipc.js: tabs, navigation, address bar, menus)
  wireStageIpc({
    ipcMain, fromMainWindow, clipboard, shell: { openExternal: openWebLink }, openPortal, openLocalNav, appendDiag, selectTab, closeTab, nav,
    activeViewRec, popupChipMenu, popupCatMenu, showActiveView,
    setModalHidden: (hidden) => { modalHidden = hidden; },
  });

  // ---- profiles ---- (src/profile-ipc.js: sign-in, profile menu, Edit profile, workspace)
  wireProfileIpc({
    ipcMain, fromMainWindow, store, vault, shell, pushState,
    signInStatus, noticeSignIn, signOutConnection, switchConnectionAccount,
    awsSignIn: awsSignInFor, awsSignOut: awsSignOutFor,
    gcpSignIn: gcpSignInFor, gcpSignOut: gcpSignOutFor,
    ensureProfileWorkspace, ensureProfileProject, setAutofillNotice, restoreProfileTabs, showActiveView, activeViewRec,
    showMessageBox: (opts) => dialog.showMessageBox(win, opts),
    diag: appendDiag,
  });

  // ---- file explorer ---- (src/files-ipc.js: roots, path checks, preview, open)
  wireFilesIpc({
    ipcMain, fromMainWindow, shell, filesPanel,
    activeProfile: () => store.activeProfile(),
    onPanelChange: () => { showActiveView(); pushState(); },
    onProfileChange: () => { store.save(); pushState(); },
  });

  // ---- assistant ----
  // The renderer names the profile it is acting on. Without it these all
  // answered for whatever profile happened to be active when the IPC arrived,
  // which is not necessarily the one the user was looking at when they clicked:
  // switching profiles during the await made the reply belong to someone else.
  // The renderer worked around that by discarding a mismatched history, which
  // stranded the profile it discarded.
  //
  // An unknown id falls back to the active profile rather than failing, so an
  // older renderer or a profile deleted mid-flight still gets a sane answer.
  // Declared at module scope (see profileFor above the Store), NOT here. It used
  // to live in this function, and configOps in app.whenReady() closed over a name
  // that was never in its scope - so config_snapshot, config_snapshots and
  // config_diff threw "profileFor is not defined" the moment an agent called
  // them, which reads like a permissions problem and is not one.
  const assistantTarget = (arg) => {
    const payload = typeof arg === 'string' ? { profileId: arg } : arg || {};
    return {
      profile: profileFor(payload.profileId),
      engine: ['claude', 'codex', 'custom'].includes(payload.engine) ? payload.engine : 'claude',
    };
  };

  // busyEngine names a run already going on the profile, so a window opened or
  // popped back in mid-run shows Stop and queues rather than sending into it:
  // the 'busy' events that tell an open window arrived before this one existed.
  //
  // The window is sent the conversation it shows, not the frame (the system
  // text with the working-notes digest in it, and the tool definitions) or
  // the Custom API call trace: no window reads either, the notes channels
  // answer the main window only, and the frame is most of the record.
  ipcMain.handle('assistant-history', (_e, arg) => {
    const { profile, engine } = assistantTarget(arg);
    const rec = { ...assistant.history(profile.id, engine) };
    delete rec.frame;
    delete rec.customTrace;
    return { profileId: profile.id, ...rec, engine, busyEngine: assistant.busyEngine(profile.id) };
  });

  // ---- waiting out a usage limit -----------------------------------------
  //
  // Flightdeck owns this wait, not the SDK. The SDK has its own
  // (autoContinueAtUsageLimit), and it is the wrong shape here: it holds the
  // run for hours, which means it holds the profile busy, the ticket claim, any
  // approval card and the low-risk agreement's two hour deadline with it - and
  // it collides head-on with the fifteen minute idle watchdog, which would kill
  // the wait as a wedged run. It also only exists on one of three engines.
  //
  // So the turn ENDS cleanly, and the request is re-sent when the window
  // reopens. Four rules, all of them the operator's decisions:
  //   1. A resumed turn runs in APPROVE mode, whatever mode it died in.
  //   2. It only happens by itself when nothing is in flight (resumeSafety).
  //   3. The engine is never switched automatically - that is a button.
  //   4. At most two hours, then the operator is told rather than switched.
  //
  // IN MEMORY ONLY, and that is deliberate rather than an omission: a hold must
  // not survive the app closing. Resuming a tenant change hours later, in a
  // process the operator started for something else, with nobody watching, is
  // the unattended-change hazard with extra steps. Close Flightdeck and the
  // wait is simply over; the unanswered request is still in the transcript.
  const holds = new Map(); // `${profileId}|${engine}` -> { timer, until, payload, limit }
  const holdKey = (profileId, engine) => `${profileId}|${engine}`;
  const holdBroadcast = (profileId, engine, p) => broadcast('assistant-hold', { profileId, engine, ...p });
  // `release` tells the page whether the window is believed open, so it can
  // send the messages it holds. Only when it is: Stop waiting and a handover
  // leave that engine's limit in force, and the page used to tell the cases
  // apart by matching this prose, which sent held messages into the shut
  // window. The offer goes back too, so the card can stay without its
  // countdown and the held messages keep their Send button.
  function cancelHold(profileId, engine, reason, { release = false } = {}) {
    const key = holdKey(profileId, engine);
    const rec = holds.get(key);
    if (!rec) return false;
    if (rec.timer) clearTimeout(rec.timer);
    holds.delete(key);
    holdBroadcast(profileId, engine, { phase: 'cancelled', reason: reason || 'cancelled', release: release === true, offer: rec.offer });
    return true;
  }
  // The attachments of the request a usage limit left unanswered, per profile
  // and engine, kept whether or not a hold was armed: a blocked or over-cap
  // offer never reaches `holds`, and those are exactly the cases where Hand to
  // gets pressed. The offer carries only the text, so without this the engine
  // taking over never saw a pasted screenshot. In memory only, like a hold, and
  // forgotten with it.
  const unanswered = new Map(); // holdKey -> attachments
  // Whether anything is held for this profile, whichever engine it waits on.
  // Published rather than the Map itself, so the identity check can ask the
  // fourth of its four questions - "is a message held in the queue" - without
  // this hold state leaving the closure that owns it.
  heldQueueFor = (profileId) => {
    for (const key of holds.keys()) {
      if (key.slice(0, key.lastIndexOf('|')) === profileId) return true;
    }
    return false;
  };
  // Every hold on a profile, whichever engine it was waiting on. Used by Stop,
  // by New conversation, by a handover and by a profile the operator has
  // started driving. Each of those also ends the unanswered request, so its
  // attachments can never be replayed onto a later one.
  function cancelHoldsFor(profileId, reason, opts) {
    let n = 0;
    for (const key of [...holds.keys()]) {
      if (key.slice(0, key.lastIndexOf('|')) === profileId) {
        n += cancelHold(profileId, key.slice(key.lastIndexOf('|') + 1), reason, opts) ? 1 : 0;
      }
    }
    for (const key of [...unanswered.keys()]) {
      if (key.slice(0, key.lastIndexOf('|')) === profileId) unanswered.delete(key);
    }
    return n;
  }

  ipcMain.on('assistant-send', async (_e, payload) => {
    // Resolved exactly, like startAssistantRun below: a send naming a profile
    // that was deleted must not cancel the holds of whichever profile is on
    // screen now. startAssistantRun refuses that send and says so.
    const profileId = payload && typeof payload === 'object' ? payload.profileId : null;
    const profile = profileId ? silos.profileNamed(store, profileId) : store.activeProfile();
    // The operator is driving again, so nothing fires behind their back.
    if (profile) cancelHoldsFor(profile.id, 'you sent a new message', { release: true });
    await startAssistantRun(payload, { replyTo: _e && _e.sender });
  });

  // One run, from wherever it came: the operator pressing Send, a held run
  // whose window has reopened, or an offered engine switch. All three need the
  // same event plumbing, the same busy guard and the same usage-limit handling,
  // and having three copies of it is how they drift.
  async function startAssistantRun(payload, opts = {}) {
    // main's silo for this profile is the truth, taken when the run is started
    // (silos.sendSettings). The page's model, effort and mode count only for a
    // queued message, and even then its mode is never looser than the silo's.
    const { text, engine: rawEngine, playbookId, attachments: attached, profileId } = typeof payload === 'string' ? { text: payload } : payload || {};
    const engine = ['claude', 'codex', 'custom'].includes(rawEngine) ? rawEngine : 'claude';
    // The most consequential of these: without the id, a profile switch between
    // pressing Send and this handler running would deliver the message to a
    // DIFFERENT tenant's agent.
    //
    // For the same reason a NAMED profile that no longer exists is refused
    // rather than falling back to the active one, the way every other write
    // path does (silos.profileNamed). A send drives tool calls against a
    // tenant, so the fallback that suits a history read would run a deleted
    // profile's queued instruction on whichever tenant is on screen. Only a
    // send that names no profile at all, from an older page, still falls back.
    const profile = profileId ? silos.profileNamed(store, profileId) : profileFor(profileId);
    if (!profile) {
      // No busy flag: busy tells the page to put the message back on its
      // queue, and this message has no profile left to be drained into.
      broadcast('assistant-event', { profileId, engine, type: 'error', message: 'That profile no longer exists; the message was not sent.' });
      return;
    }
    const send = (p) => {
      broadcast('assistant-event', { profileId: profile.id, engine, ...p });
    };
    // One run per profile. A silent return here would strand the renderer's
    // busy state (its queue drains on done/error), so answer with an error
    // event: the renderer puts the message back on its queue and waits for
    // this profile to be let go of (the 'busy' event) before sending it again.
    if (assistantBusy(profile.id)) {
      // Never drop the message. `busy` tells the renderer to put it back on the
      // queue instead of asking the user to retype what they already sent. It
      // goes to the window that sent it and no other: the answer names no
      // message, and a window that got another window's refusal re-queued its
      // own in-flight message, which could be the very turn that is running.
      const refusal = { profileId: profile.id, engine, type: 'error', busy: true, message: 'The assistant is still finishing the previous turn; your message is queued.' };
      if (opts.replyTo && !opts.replyTo.isDestroyed()) opts.replyTo.send('assistant-event', refusal);
      else send(refusal);
      return;
    }
    startingRuns.add(profile.id);
    // Let go once the run has reported how it ended or its promise has
    // settled, whichever comes first; from registration on, assistant.isBusy
    // answers for it. If nothing is running at that point (a run that ended
    // before it ever registered), the windows are told the profile is free,
    // because a send refused during the claim is waiting on exactly that.
    let claimed = true;
    const release = () => {
      if (!claimed) return;
      claimed = false;
      startingRuns.delete(profile.id);
      if (!assistant.isBusy(profile.id)) send({ type: 'busy', busy: false });
    };
    // Lightweight awareness of the page the user is on (url + title, no image).
    let page = null;
    try {
      page = await Promise.race([
        activePage(profile.id, { shot: false }),
        new Promise((r) => setTimeout(() => r(null), 2500)),
      ]);
    } catch {
      page = null;
    }
    // The profile's own silo, read now, after the page lookup above: model,
    // effort and mode for this engine, whatever the page sent. A dictated
    // message never runs in Auto-run: the page downgrades it too, and this is
    // the second of the two checks (contract K4, dictatedMode in
    // voice-ipc.js). run() adds the silo's accounts and captures it all.
    // First use of a connection, or a day since the last look. Deliberately NOT
    // awaited and deliberately BEFORE the settings are read: this turn runs on
    // what is cached now, and the probe's answer is for the next one. A turn
    // must never wait on a model list.
    if (engine === 'custom') probeCustomApiWindow(profile);
    // Guarded because the profile is claimed: a throw here (a Custom API key
    // that no longer decrypts) would otherwise hold the claim for good, and
    // every later send on this profile would be refused as busy.
    let settings;
    try {
      settings = { ...silos.sendSettings(store, profile, silos.sendPayload(payload, engine), dictatedMode), customApi: engine === 'custom' ? await customApiKey(profile) : null, page, playbookId, attachments: Array.isArray(attached) ? attached : [] };
    } catch (err) {
      send({ type: 'error', message: 'The assistant could not start this turn: ' + ((err && err.message) || String(err)) });
      release();
      return;
    }
    // A resumed or handed-over run NEVER runs in Auto-run, whatever the silo
    // says. Operator decision 1 for the resume; the same reasoning for the
    // switch, where the receiving engine may be the weakest in the fleet and
    // has just been handed a task it has no context for. Downgrading is the
    // only direction this is allowed to move: the mode is never upgraded.
    if (opts.forceApprove && settings.mode === 'auto') settings.mode = 'approve';
    // Tells run() to prepend the receiver-built continuity brief. See the
    // handover block in Assistant.run.
    if (opts.handoffFrom) settings.handoffFrom = opts.handoffFrom;
    // The id phone control gave a message typed on the phone (src/phone.js).
    // run() checks it was handed out for this profile before it treats the
    // turn as from the phone.
    if (payload && typeof payload === 'object' && typeof payload.phoneMsg === 'string' && payload.phoneMsg) settings.phoneMsg = payload.phoneMsg;
    // Every tool this run used, so the usage-limit offer can answer "did this
    // turn write anything" without the engines having to report it separately.
    const toolsUsed = [];
    assistant.run(
      profile.id,
      String(text || ''),
      {
        onText: (t) => send({ type: 'text', text: t }),
        onTool: (tool) => { toolsUsed.push(tool && tool.name); send({ type: 'tool', tool }); },
        onApprovalRequest: (descriptor) => send({ type: 'approval', descriptor }),
        onDone: (r) => {
          // A warning rides out on a turn that FINISHED: the allowance is nearly
          // gone, nothing failed, and the operator would rather know now than
          // discover it mid-build. It holds nothing and offers nothing.
          send({ type: 'done', ...r, ...(r && r.limit && r.limit.warning ? { limitNote: limits.describe(r.limit) } : {}) });
          // The author agent writes into the playbooks repo, so the Library is
          // stale the moment its run ends; push the fresh catalog. The
          // orchestrator and every tenant agent hold ticket tools, so the board
          // is stale for exactly the same reason: without this, minting three
          // tickets from the hub leaves the board still reading "No tickets yet"
          // because state.tickets is only recomputed by serializeState. Every
          // agent kind holds ticket tools (the Mailboxes agent has
          // ticket_from_email), so this is unconditional: once per finished
          // turn, not once per tool call.
          pushState();
          release();
        },
        onError: (m, extra) => {
          const limit = extra && extra.limit ? extra.limit : null;
          const offer = limit
            ? assistant.limitOffer(profile.id, { engine, limit, toolsUsed, mode: settings.mode, fixedWaitMs: limitFixedWaitMs() })
            : null;
          // The request that was never answered travels with the offer, so the
          // Hand-to button re-issues the exact text rather than the page having
          // to remember what it sent.
          if (offer) offer.text = String(text || '');
          // Its attachments stay in main, for the same button. See `unanswered`.
          if (offer) unanswered.set(holdKey(profile.id, engine), Array.isArray(attached) ? attached : []);
          send({ type: 'error', message: m, ...(extra || {}), ...(offer ? { offer } : {}) });
          // A failed turn still moves the profile's state - an agreement that
          // ended, a ticket that was written, a hold that is now offered - and
          // the panel has to say so. onDone already pushes; without this the
          // panel only caught up after the NEXT successful turn.
          pushState();
          if (offer) armHold(profile, engine, payload, offer, Number(opts.resumeTries) || 0);
          release();
        },
      },
      settings
    ).catch((err) => {
      // run() is async and can reject BEFORE its own try block: the prompt and
      // option construction reach into playbooks, tickets and the ledger. With
      // no handler here that was both an unhandled rejection and a turn where
      // neither onDone nor onError ever fired, so the renderer stayed busy
      // forever and every later message queued behind a turn already dead.
      send({ type: 'error', message: 'The assistant could not start this turn: ' + ((err && err.message) || String(err)) });
    }).finally(release);
  }

  // The operator's fixed wait for an engine that reports no reset time at all,
  // which in practice means Codex. Operator decision 5: a number they set, and
  // never a duration parsed out of provider prose, which would rot silently and
  // produce a resume into a window that is still shut. Zero means "do not wait
  // on this engine", which is a legitimate answer.
  function limitFixedWaitMs() {
    const mins = Number(store.data.assistantLimitWaitMinutes);
    if (!Number.isFinite(mins) || mins <= 0) return 0;
    return Math.min(120, Math.floor(mins)) * 60 * 1000;
  }

  // At most this many automatic resumes of one request before Flightdeck stops
  // and asks. A reset time can be wrong, a window can reopen and close again,
  // and a wait that re-arms itself every time it fails is a loop that waits all
  // night and reports nothing. Two is enough to ride out one bad estimate; past
  // that the operator is told rather than waited at.
  const MAX_AUTO_RESUMES = 2;

  // Set the timer, or say why there is not going to be one. Either way the
  // renderer gets the card: an offer the operator declines is still an offer
  // they were shown.
  function armHold(profile, engine, payload, offer, tries = 0) {
    cancelHold(profile.id, engine, 'superseded');
    if (tries >= MAX_AUTO_RESUMES) {
      holdBroadcast(profile.id, engine, {
        phase: 'offered',
        offer: { ...offer, canHold: false, blockers: [`Microsoft Dev Console already waited for this request ${tries} times and the window was still shut`] },
      });
      return;
    }
    if (!offer.canHold || !Number.isFinite(offer.holdMs)) {
      holdBroadcast(profile.id, engine, { phase: 'offered', offer });
      return;
    }
    const until = Date.now() + offer.holdMs;
    const timer = setTimeout(() => fireHold(profile.id, engine), Math.max(0, offer.holdMs));
    if (typeof timer.unref === 'function') timer.unref();
    holds.set(holdKey(profile.id, engine), { timer, until, payload, limit: offer.limit, offer, tries });
    holdBroadcast(profile.id, engine, { phase: 'held', until, offer });
  }

  // The window should be open. Re-check everything: hours have passed, and the
  // conditions that made this safe when the limit landed are exactly the ones
  // an operator can have changed in the meantime.
  function fireHold(profileId, engine) {
    const rec = holds.get(holdKey(profileId, engine));
    if (!rec) return;
    holds.delete(holdKey(profileId, engine));
    if (rec.timer) clearTimeout(rec.timer);
    const profile = store.data.profiles.find((p) => p.id === profileId);
    if (!profile) return;
    // Both of these release the page's queue: the reset time has come, so the
    // window is believed open, and what stops the resume is not the limit.
    if (assistantBusy(profileId)) {
      holdBroadcast(profileId, engine, { phase: 'cancelled', reason: 'the profile was busy when the window reopened, so nothing was re-sent', release: true });
      return;
    }
    const safety = assistant.resumeSafety(profileId, { engine, toolsUsed: [] });
    if (!safety.ok) {
      holdBroadcast(profileId, engine, { phase: 'cancelled', reason: 'not resumed automatically: ' + safety.blockers.join('; '), release: true });
      return;
    }
    holdBroadcast(profileId, engine, { phase: 'resuming', text: String((rec.payload && rec.payload.text) || ''), mode: 'approve', engine });
    // The try count travels with the request, so a window that reopens and is
    // shut again cannot re-arm forever. See MAX_AUTO_RESUMES.
    startAssistantRun({ ...rec.payload, profileId, engine }, { forceApprove: true, resumeTries: (rec.tries || 0) + 1 });
  }

  // Resume now, by hand, before the timer. Same path as the timer, same
  // re-checks: the button is impatience, not an override.
  ipcMain.on('assistant-hold-resume', (_e, arg) => {
    const { profile, engine } = assistantTarget(arg);
    if (!holds.has(holdKey(profile.id, engine))) return;
    fireHold(profile.id, engine);
  });

  ipcMain.on('assistant-limit-wait', (_e, minutes) => {
    const n = Number(minutes);
    const allowed = [0, 15, 30, 60, 120];
    if (!allowed.includes(n)) return;
    store.data.assistantLimitWaitMinutes = n;
    store.save();
    pushState();
  });

  ipcMain.on('assistant-hold-cancel', (_e, arg) => {
    const { profile, engine } = assistantTarget(arg);
    cancelHold(profile.id, engine, 'you cancelled the wait', { release: false });
  });

  // ---- the offered engine switch ------------------------------------------
  //
  // ONE action: move this profile's conversation to another engine and re-issue
  // the request that was never answered. It is offered and never automatic, and
  // it says plainly which engine is taking over - silent failover would move a
  // live tenant's work onto a different model without the operator knowing
  // which model made which change, which is the one thing the whole audit
  // record exists to prevent.
  //
  // The RECEIVER builds the brief, from Flightdeck's own record. The engine
  // that ran out of usage cannot summarise itself: any scheme where it does is
  // broken at exactly the moment it is needed (src/handoff.js).
  ipcMain.handle('assistant-switch-engine', async (_e, arg) => {
    const payload = arg && typeof arg === 'object' ? arg : {};
    const from = ['claude', 'codex', 'custom'].includes(payload.from) ? payload.from : 'claude';
    const to = ['claude', 'codex', 'custom'].includes(payload.to) ? payload.to : null;
    const profile = silos.profileNamed(store, payload.profileId);
    if (!profile) return { error: 'That profile no longer exists.' };
    if (!to || to === from) return { error: 'Pick a different engine to hand this over to.' };
    if (assistantBusy(profile.id)) return { error: 'The assistant is still finishing a turn on this profile.' };
    const text = String(payload.text || '').trim();
    if (!text) return { error: 'There is no unanswered request to hand over.' };
    if (to === 'custom' && !((await customApiKey(profile)) || {}).apiKey) {
      return { error: 'Set up a Custom API connection for this profile before handing work to it.' };
    }
    // The switch is a change of who is acting on this tenant, so it goes on the
    // record BEFORE the new engine starts, in both places a change is recorded.
    // Without this the audit trail gets worse at exactly the moment it needs to
    // be better.
    assistant.auditEngineSwitch(profile.id, { from, to, reason: payload.reason || 'usage limit' });
    // Read before the cancel below, which forgets it along with the hold.
    const attachments = unanswered.get(holdKey(profile.id, from)) || [];
    // The engine that ran out still has its limit in force, so the page keeps
    // anything queued behind it held rather than sending it there.
    cancelHoldsFor(profile.id, 'you handed the work to another engine', { release: false });
    // The panel follows, so the operator is not left typing into the engine
    // that just ran out.
    const set = silos.set(store, profile, { engine: to });
    if (!set.error) store.save();
    // The attachments come from main's copy of the unanswered request, never
    // from the page: the same files the operator sent, re-ingested the way a
    // resumed hold re-ingests them.
    await startAssistantRun(
      { ...payload, profileId: profile.id, engine: to, text, playbookId: payload.playbookId || assistant.lastPlaybook(profile.id), attachments },
      { forceApprove: true, handoffFrom: from }
    );
    pushState();
    return { ok: true, engine: to };
  });

  // Pick files from anywhere on disk for one message. They are copied into the
  // workspace when the message is sent, so nothing outside the profile's roots
  // is ever read directly.
  ipcMain.handle('assistant-attach', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: 'Attach files to this message',
      properties: ['openFile', 'multiSelections'],
    });
    if (canceled || !filePaths.length) return [];
    return filePaths.map((p) => {
      let size = 0;
      try { size = fs.statSync(p).size; } catch {}
      return { path: p, name: path.basename(p), size };
    });
  });

  // Pop the assistant into its own window. The docked panel is a quarter of the
  // screen, which is cramped for long answers and tables. Both windows load the
  // same renderer (view=assistant switches its layout) so all the assistant
  // logic and IPC is shared; the dock closes while it is out, so there is only
  // ever one live assistant view and the two cannot drift apart.
  ipcMain.on('assistant-popout', () => {
    // The popout needs the same off-screen guard as the main window (see
    // createWindow). Its saved rectangle is just as likely to sit on a monitor
    // above the primary, and while it is out the dock is closed, so a popout
    // opened where no display exists leaves the assistant unreachable: the
    // assistant button only brings that invisible window forward.
    const popoutSize = { width: 900, height: 900, minWidth: 460, minHeight: 420 };
    if (asstWin && !asstWin.isDestroyed()) {
      // A monitor unplugged while the popout is open strands it the same way.
      try {
        if (placeWindow(asstWin.getBounds(), screen.getAllDisplays(), popoutSize).x === undefined) asstWin.center();
      } catch {}
      asstWin.show();
      asstWin.focus();
      return;
    }
    const place = placeWindow(store.data.assistantWindow, screen.getAllDisplays(), popoutSize);
    asstWin = new BrowserWindow({
      width: place.width,
      height: place.height,
      x: place.x,
      y: place.y,
      minWidth: 460,
      minHeight: 420,
      title: 'Microsoft Dev Console Assistant',
      backgroundColor: '#0f1216',
      autoHideMenuBar: true,
      // sandbox is Electron's default since 20, stated so that this window,
      // which renders agent-written text through the same preload as the main
      // window, never depends on a default (tests/unit/invariants.test.js).
      webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    asstWin.setMenuBarVisibility(false);
    asstWin.loadFile(path.join(__dirname, 'renderer', 'index.html'), { query: { view: 'assistant' } });
    // Held to its own page like the main window, for the same reason: it
    // carries the same preload. And like it, it opens no windows.
    lockNavigation(asstWin.webContents, [APP_PAGE_URL.href + '?view=assistant']);
    denyWindowOpen(asstWin.webContents);
    watchAppPage(asstWin, 'assistant window');
    asstWin.on('close', () => {
      try { store.data.assistantWindow = asstWin.getNormalBounds(); store.flush(); } catch {}
    });
    asstWin.on('closed', () => {
      asstWin = null;
      // Hand the assistant back to the dock so it never vanishes entirely.
      panel.open = true;
      showActiveView();
      pushState();
    });
    // Free the width in the main window while the assistant lives elsewhere.
    panel.open = false;
    showActiveView();
    pushState();
  });

  ipcMain.on('assistant-popin', () => {
    if (asstWin && !asstWin.isDestroyed()) asstWin.close(); // 'closed' restores the dock
  });

  // Answers with what happened: { refused } when a low-risk summary holds the
  // profile, so the card says the approval was refused rather than "Approved".
  // A No on a request_approval card can carry the operator's note saying what
  // to do instead. Only text is passed on, and approvalAnswer keeps it only
  // for a No on a card that offered a note, so no other card can gain one.
  ipcMain.handle('assistant-approval', (_e, arg) => {
    const { id, approved, note } = arg || {};
    return assistant.approvalAnswer(String(id || ''), approved === true, typeof note === 'string' ? note : '');
  });
  // The operator's answer to a question card. Its own channel because the
  // answer is what was chosen or typed, not a yes or a no; the card itself is
  // raised, redrawn and settled by the same approval plumbing, and the gate
  // refuses this for a card of any other kind.
  ipcMain.handle('assistant-question', (_e, arg) => {
    const { id, answers } = arg || {};
    return assistant.questionAnswer(String(id || ''), { answers });
  });
  // Cards still waiting for a profile and engine, for a window that did not
  // draw them (the assistant popped out or back in).
  ipcMain.handle('assistant-pending-approvals', (_e, arg) => {
    const { profile, engine } = assistantTarget(arg);
    return { profileId: profile.id, engine, approvals: assistant.pendingApprovals(profile.id, engine) };
  });
  // The assistant settings are main's, per profile silo, so the docked panel
  // and the popout never disagree and a run uses what the operator saw. The
  // page names the profile it is showing; the change lands in that profile's
  // silo only (the workspace silo for the Dashboard, the Centers and
  // Mailboxes). Every window follows state.assistantSettings on each push.
  ipcMain.on('assistant-settings-set', (_e, arg) => {
    const { profileId, patch } = arg || {};
    // A write names a profile that exists, or nothing changes: never the
    // active profile in its place (silos.profileNamed).
    const profile = silos.profileNamed(store, profileId);
    if (!profile) return;
    const r = silos.set(store, profile, patch);
    // A refused value is pushed back, so a dropdown the operator just changed
    // shows what main kept rather than the value it refused. (The run already
    // used main's value; this only keeps the page honest.)
    if (r.error) { appendDiag('assistant settings refused: ' + oneLine(r.error, 300)); pushState(); return; }
    if (!r.changed.length) return;
    // Leaving Auto-run ends the low-risk agreement of THIS silo's profiles only.
    if (r.changed.includes('mode')) {
      const mode = silos.get(store, profile).mode;
      for (const id of silos.profilesOf(store, r.key)) assistant.lowriskMode(id, mode);
    }
    store.save();
    pushState(); // an account change reaches lowriskOwnerCheck here
  });
  // The page's one-time report of the settings its localStorage held before
  // they moved into main. Applied once; later reports are ignored.
  ipcMain.on('assistant-settings-seed', (_e, legacy) => {
    if (!silos.seed(store, legacy)) return;
    store.save();
    pushState();
  });
  ipcMain.handle('custom-api-state', (_e, profileId) => {
    const profile = silos.profileNamed(store, profileId);
    return profile ? customApiState(profile) : { active: '', accounts: [], error: 'That profile no longer exists.' };
  });
  ipcMain.handle('custom-api-save', (_e, arg) => {
    const profile = silos.profileNamed(store, arg && arg.profileId);
    if (!profile) return { active: '', accounts: [], error: 'That profile no longer exists.' };
    if (assistant.isBusy(profile.id)) return { ...customApiState(profile), error: CUSTOM_API_BUSY };
    return saveCustomApi(profile, (arg && arg.input) || {});
  });
  ipcMain.handle('custom-api-select', (_e, arg) => {
    const profile = silos.profileNamed(store, arg && arg.profileId);
    if (!profile) return { active: '', accounts: [], error: 'That profile no longer exists.' };
    if (assistant.isBusy(profile.id)) return { ...customApiState(profile), error: 'Let the current assistant turn finish or stop it before switching Custom API connections.' };
    const result = customApis.select(store.data, silos.siloKey(store, profile), String(arg && arg.id || ''));
    if (result.error) return { ...customApiState(profile), error: result.error };
    store.save();
    pushState();
    return customApiState(profile);
  });
  // The assistant panel's Start/Stop button. The page names a connection and
  // an action, never a path: the script is the one saved on that connection,
  // and only a connection to this computer has one (custom-apis.js).
  ipcMain.handle('custom-api-server', async (_e, arg) => {
    const id = String((arg && arg.id) || '');
    const connection = customApis.ensure(store.data).find((x) => x.id === id);
    if (!connection) return { error: 'That Custom API connection no longer exists.' };
    if (!customApis.isLoopbackUrl(connection.baseUrl)) return { error: 'Only a connection to a server on this computer can be started or stopped here.' };
    const action = arg && arg.action;
    if (action === 'status') return { state: await localServer.status(connection.baseUrl) };
    if (action !== 'start' && action !== 'stop') return { error: 'Unknown action.' };
    const script = action === 'start' ? connection.startScript : connection.stopScript;
    if (!script) return { error: `No ${action} script is set for ${connection.name}. Add one in the connection's settings.`, state: await localServer.status(connection.baseUrl) };
    if (localServerRuns.has(id)) return { error: `${connection.name} is already starting or stopping.` };
    localServerRuns.add(id);
    try {
      const run = await localServer.runScript(script);
      return { ...run, state: await localServer.status(connection.baseUrl) };
    } finally {
      localServerRuns.delete(id);
    }
  });
  ipcMain.handle('custom-api-remove', (_e, arg) => {
    const profile = silos.profileNamed(store, arg && arg.profileId);
    if (!profile) return { active: '', accounts: [], error: 'That profile no longer exists.' };
    if (assistant.isBusy(profile.id)) return { ...customApiState(profile), error: 'Let the current assistant turn finish or stop it before removing Custom API connections.' };
    const result = customApis.remove(store.data, String(arg && arg.id || ''));
    if (result.error) return { ...customApiState(profile), error: result.error };
    store.save();
    pushState();
    // Every profile that had chosen the removed connection is now on another
    // one, possibly another provider in another cloud, and the answer names
    // them, so the operator is told which profiles changed rather than finding
    // out on their next turn.
    return { ...customApiState(profile), moved: silos.movedText(store, 'custom', result.moved, result.toName) };
  });
  // These require an explicit, live tenant profile id. Unlike ordinary assistant
  // reads, a stale id never falls back to the active profile: opening a terminal
  // or binding an Azure subscription to the wrong customer would be consequential.
  const tenantProfileNamed = (id) => {
    const profile = store.data.profiles.find((p) => p && p.id === id && !p.kind);
    return profile || null;
  };
  ipcMain.handle('azure-cli-login', async (_e, profileId) => {
    const profile = tenantProfileNamed(profileId);
    if (!profile) return { error: 'That tenant profile is no longer available.' };
    const result = await openAzureCli(profile);
    azureSignInStale(profile);
    return result;
  });
  // The page asks for this after a sign-in window closes and after a bind, so
  // the strip stops saying "expired" the moment it is no longer true.
  ipcMain.handle('azure-cli-signin-check', async (_e, profileId) => {
    const profile = tenantProfileNamed(profileId);
    if (!profile) return { error: 'That tenant profile is no longer available.' };
    azureSignInStale(profile);
    const signIn = await azureSignInProbe(profile);
    azureSignInCache.set(profile.id, { at: Date.now(), signIn });
    pushState();
    return { ok: true, signIn: azureCli.signInView(signIn) };
  });
  ipcMain.handle('azure-cli-capture-target', async (_e, profileId) => {
    const profile = tenantProfileNamed(profileId);
    return profile ? captureAzureTarget(profile) : { error: 'That tenant profile is no longer available.' };
  });
  // Stop ends the WAIT as well as the run, and that is not a nicety: a hold
  // that outlived a Stop would re-send the very turn the operator just
  // cancelled, hours later, with nobody watching. Resolved here so the handler
  // below stays what it has always been - Stop reaches assistant.stop.
  const stopTargetOf = (arg) => {
    const { profile } = assistantTarget(arg);
    cancelHoldsFor(profile.id, 'you stopped the run');
    return profile.id;
  };
  ipcMain.on('assistant-stop', (_e, arg) => assistant.stop(stopTargetOf(arg)));
  // Low-risk agreements. Approve and decline answer ONLY a pending proposal
  // card, so a mis-wired button cannot approve some other change with them.
  // The profile falls back to the active one like the other channels, which
  // is safe here: End and a mode change only ever end an agreement, and an
  // acknowledgement must name the agreement id it is for.
  // Approve answers with what happened, so a card whose proposal an end
  // condition already voided (Stop, a mode change, a switch) can say why
  // nothing started. lowriskAnswer only ever answers a low-risk proposal id.
  ipcMain.handle('assistant-lowrisk-approve', (_e, id) => assistant.lowriskAnswer(String(id || ''), true));
  ipcMain.on('assistant-lowrisk-decline', (_e, id) => {
    assistant.lowriskAnswer(String(id || ''), false);
  });
  ipcMain.handle('assistant-lowrisk-end', (_e, profileId) => assistant.lowriskEnd(profileFor(profileId).id, 'operator'));
  ipcMain.handle('assistant-lowrisk-acknowledge', (_e, arg) => {
    const { profileId, agreementId } = arg || {};
    return assistant.lowriskAcknowledge(profileFor(profileId).id, String(agreementId || ''));
  });
  ipcMain.handle('assistant-lowrisk-state', (_e, profileId) => assistant.lowriskState(profileFor(profileId).id));
  ipcMain.on('assistant-lowrisk-mode', (_e, arg) => {
    const { profileId, mode } = arg || {};
    assistant.lowriskMode(profileFor(profileId).id, mode);
  });
  // A handle, so a refusal reaches the panel: reset keeps the current
  // conversation when it could not be read or archived, and the panel must not
  // then draw an empty one over it.
  ipcMain.handle('assistant-reset', (_e, arg) => {
    const { profile, engine } = assistantTarget(arg);
    // The held request belongs to the conversation being left behind.
    cancelHoldsFor(profile.id, 'you started a new conversation');
    return assistant.reset(profile.id, engine);
  });
  // The plan usage of the Claude account this profile uses (src/plan-usage.js):
  // percentages and reset times, nothing of the account's email or the
  // tenant. Open to the popped-out assistant on purpose, since the section is
  // part of the panel it shows. It reads only, and the module spaces requests
  // out, so a page that asked in a loop cannot start the CLI in a loop.
  ipcMain.handle('assistant-plan-usage', async (_e, arg) => {
    const { profile } = assistantTarget(arg);
    if (!assistant) return { available: false, reason: 'The assistant is not ready yet.' };
    try {
      return await assistant.planUsage(profile.id, { refresh: !!(arg && arg.refresh) });
    } catch (err) {
      return { available: false, reason: 'Could not read plan usage: ' + String((err && err.message) || err).slice(0, 200) };
    }
  });
  ipcMain.handle('assistant-conversations', (_e, arg) => {
    const { profile, engine } = assistantTarget(arg);
    return assistant.listConversations(profile.id, engine);
  });
  // The history picker's search box (src/conversation-search.js). Open to the
  // popped-out assistant, as the picker's list and load are: it is part of the
  // panel's own header, and it only reads the archives that list already
  // offers that window. A newer search from the same window supersedes an
  // older one still reading, so typing does not queue a full read of the
  // archive folder per keystroke.
  // The numbers only ever rise (one counter for every window), so a finished
  // search can never hand its number to a later one and wake a stale search
  // that was meant to stop. An entry goes when its window does: each popout is
  // a new window, and they would otherwise pile up for the life of the app.
  const searchSeq = new Map(); // webContents id -> number of its latest search
  let searchCounter = 0;
  ipcMain.handle('assistant-search-conversations', (e, arg) => {
    const { profile, engine } = assistantTarget(arg);
    const sender = e && e.sender;
    const id = sender ? sender.id : 0;
    const seq = ++searchCounter;
    if (sender && !searchSeq.has(id)) sender.once('destroyed', () => searchSeq.delete(id));
    searchSeq.set(id, seq);
    return assistant.searchConversations(profile.id, String((arg && arg.query) || ''), engine, {
      superseded: () => searchSeq.get(id) !== seq,
    });
  });
  ipcMain.handle('assistant-load-conversation', (_e, arg) => {
    // Accepts a bare name (older renderer) or { name, profileId, engine }.
    const { name, profileId } = typeof arg === 'string' ? { name: arg } : arg || {};
    const { profile, engine } = assistantTarget({ profileId, engine: arg && arg.engine });
    if (assistant.isBusy(profile.id)) return { error: 'The assistant is busy; stop it or let it finish first.' };
    // As assistant-history: the conversation, not its frame or call trace.
    const rec = assistant.loadConversation(profile.id, String(name || ''), engine);
    if (rec && typeof rec === 'object') { delete rec.frame; delete rec.customTrace; }
    return rec;
  });
  ipcMain.on('assistant-compact', (_e, arg) => {
    const { profile, engine } = assistantTarget(arg);
    const send = (p) => {
      broadcast('assistant-event', { profileId: profile.id, engine, ...p });
    };
    // A throw before compact's own try (reading or saving the history, the
    // account lookup) reached neither handler, so the panel's Compacting
    // indicator ran forever. It is ended here with an error instead.
    Promise.resolve().then(() => assistant.compact(profile.id, {
      onDone: (r) => send({ type: 'done', ...r }),
      onError: (m, extra) => send({ type: 'error', message: m, ...(extra || {}) }),
    }, engine)).catch((err) => {
      appendDiag('compact failed: ' + oneLine((err && err.stack) || err, 2000));
      send({ type: 'error', message: 'The conversation could not be compacted. See flightdeck-errors.log.' });
    });
  });
  // A profile's working notes (src/notes.js), opened and saved from the
  // editor in the assistant settings. Main window only, like the mailbox and
  // sign-in channels: the notes are read into every later conversation on the
  // profile, and the popped-out assistant renders agent-written text, so a
  // script that got into it must not be able to plant a standing instruction
  // there. The profile is resolved strictly, so a stale page cannot read or
  // write whichever profile is on screen, and a save is checked in the module
  // by the same rules the agent's tool meets, the secret filter included.
  ipcMain.handle('assistant-notes-read', (e, arg) => {
    if (!fromMainWindow(e)) return { ok: false, error: workingNotes.REFUSED.sender };
    const p = profileById(arg && arg.profileId);
    if (!p || !assistant) return { ok: false, error: workingNotes.REFUSED.profile };
    return workingNotes.editorRead(assistant.dataDir, p.id);
  });
  ipcMain.handle('assistant-notes-save', (e, arg) => {
    if (!fromMainWindow(e)) return { ok: false, error: workingNotes.REFUSED.sender };
    const p = profileById(arg && arg.profileId);
    if (!p || !assistant) return { ok: false, error: workingNotes.REFUSED.profile };
    return workingNotes.editorSave(assistant.dataDir, p.id, arg);
  });

  // The operator's task tracker (src/tasks.js), drawn on the Dashboard. Main
  // window only, like the calendar: completing a task or ticking a subtask is
  // the operator's own act, and the popout renders agent-written text.
  const tasksMainOnly = { ok: false, error: 'The task tracker can only be changed from the main Microsoft Dev Console window.' };
  ipcMain.handle('tasks-view', (e) => (fromMainWindow(e) ? taskTracker.view(taskTracker.configuredFile(store)) : { ok: false, error: 'The task tracker is only shown in the main Microsoft Dev Console window.' }));
  ipcMain.handle('tasks-choose', async (e) => {
    if (!fromMainWindow(e)) return tasksMainOnly;
    const current = taskTracker.configuredFile(store);
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: 'Choose your task tracker (TASKS.md)',
      defaultPath: current ? path.dirname(current) : undefined,
      properties: ['openFile'],
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (canceled || !filePaths.length) return taskTracker.view(current);
    const check = taskTracker.looksLikeTracker(filePaths[0]);
    if (!check.ok) return { ...taskTracker.view(current), error: check.error };
    store.data.taskTracker = { file: filePaths[0] };
    store.save();
    watchTaskTracker();
    return taskTracker.view(filePaths[0]);
  });
  ipcMain.handle('tasks-forget', (e) => {
    if (!fromMainWindow(e)) return tasksMainOnly;
    store.data.taskTracker = null;
    store.save();
    watchTaskTracker();
    return taskTracker.view(null);
  });
  ipcMain.handle('tasks-act', (e, req) => {
    if (!fromMainWindow(e)) return tasksMainOnly;
    return taskTracker.operatorAct(taskTracker.configuredFile(store), req, new Date());
  });
  // The operator's own HTML board beside the file, or the file itself.
  ipcMain.handle('tasks-open', async (e) => {
    if (!fromMainWindow(e)) return tasksMainOnly;
    const file = taskTracker.configuredFile(store);
    if (!file) return { ok: false, error: 'No task tracker is connected.' };
    const board = path.join(path.dirname(file), 'Dashboard.html');
    const target = fs.existsSync(board) ? board : file;
    const err = await shell.openPath(target);
    return err ? { ok: false, error: err } : { ok: true };
  });
  watchTaskTracker();

  ipcMain.handle('assistant-context', (_e, pid) => profileFor(pid).contextDirs || []);
  ipcMain.handle('assistant-add-context', async () => {
    const profile = store.activeProfile();
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: 'Add a folder as context (e.g. a Terraform repo)',
      properties: ['openDirectory'],
    });
    if (canceled || !filePaths.length) return profile.contextDirs || [];
    profile.contextDirs = Array.from(new Set([...(profile.contextDirs || []), ...filePaths]));
    store.save();
    pushState();
    return profile.contextDirs;
  });
  // Returns the updated list, like add does. As a fire-and-forget `send` this
  // raced the renderer's follow-up read on a different IPC path, so the chip
  // could be redrawn from the pre-removal list and the X looked broken.
  ipcMain.handle('assistant-remove-context', (_e, dir) => {
    const profile = store.activeProfile();
    profile.contextDirs = (profile.contextDirs || []).filter((d) => d !== dir);
    store.save();
    pushState();
    return profile.contextDirs;
  });

  ipcMain.on('assistant-panel', (_e, open) => {
    panel.open = !!open;
    showActiveView();
    pushState();
  });

  // ---- voice ----
  // Push-to-talk voice: the Voice input switch, a warm start as recording
  // begins, and transcription. Each channel answers only Flightdeck's own two
  // windows, the main window and the popped-out assistant, which are the pages
  // that record; every refusal, and what each channel does, is decided in
  // voice-ipc.js and tested there. Audio reaches the engine only through
  // VoiceEngine, over Node http to 127.0.0.1, and neither the audio nor the
  // transcript is logged or kept.
  const voiceCall = (e) => ({ fromApp: fromAppWindow(e), store, engine: voiceEngine, pushState, sendPtt: cancelTalk, micAccess });
  ipcMain.handle('voice-set-enabled', (e, on) => setVoiceEnabled(on, voiceCall(e)));
  ipcMain.on('voice-warm', (e) => warmVoice(voiceCall(e)));
  ipcMain.handle('voice-transcribe', (e, req) => transcribeVoice(req, voiceCall(e)));

  // ---- playbook center ---- (src/playbook-ipc.js)
  wirePlaybookIpc({
    ipcMain, fromMainWindow, openPlaybookCenter,
    playbooks: () => playbooks,
    onLibraryChanged: () => { playbooksChanged(); pushState(); },
  });

  // ---- ticket center and fleet drift ---- (src/ticket-ipc.js)
  wireTicketIpc({
    ipcMain, fromMainWindow, openTicketCenter, runDriftSweep, store, pushState,
    userData: app.getPath('userData'),
    tickets: () => tickets,
    profiles: () => store.data.profiles,
    assistant: () => assistant,
    graphAuth: () => graphAuth,
    scheduler: () => scheduler,
  });

  // ---- service health on the GCC High home screen ---- (src/service-health.js)
  // Read as the profile on screen, silently, from its own tenant's Graph.
  wireServiceHealthIpc({
    ipcMain, fromMainWindow,
    activeProfile: () => store.activeProfile(),
    health: createServiceHealth({
      graph: { request: (...args) => graphClient.request(...args) },
      windowDeclined: (err) => !!(graphAuth && graphAuth.windowDeclined(err)),
    }),
  });

  // ---- updates and patch notes ---- (src/updates-ipc.js)
  wireUpdatesIpc({
    ipcMain, fromMainWindow, pushState, runUpdateCheck, patchNotesLoad, patchFeedEntries, patchNotesSeen,
    updateState: () => updateState,
    appVersion: app.getVersion(),
    // Restarting to apply. quitAndInstall tears the windows down, so the store
    // is flushed first, or whatever changed since the last write is lost.
    beforeInstall: () => {
      try { store?.flush(); } catch {}
      // An update restart is a clean end. It may quit without 'will-quit'
      // reaching the handler below, so the marker is cleared here too.
      try { sessionMarker?.clear(); } catch {}
      try { psBridge?.stopAll(); } catch {}
      // A running whisper-server.exe holds its exe and DLLs open, and the update
      // installing on quit has to replace them.
      try { voiceEngine?.stop(); } catch {}
      // So does a terminal's shell, through node-pty's helpers.
      try { profileTerminals.endAll(); } catch {}
    },
    // isSilent false so the operator sees the installer if it needs anything;
    // isForceRunAfter true so the app comes back rather than just closing.
    quitAndInstall: () => updater().quitAndInstall(false, true),
  });

  // Renderer faults. Nothing caught these before, so a throw part way through
  // render() left the UI stale and unresponsive with no trace of why - the
  // shape of every "the page is frozen" report. Append to a log beside the
  // store, newest last, capped so it cannot grow without bound.
  //
  // Open to both windows, and the popout renders agent-written text, so what
  // arrives is bounded: each part is cut to one line of fixed length (a raw
  // newline could pose as a log line of its own), and the same fault repeated
  // within a minute - a render() that throws on every state push - is counted
  // rather than written each time, so it cannot push the scheduler, update and
  // voice lines out of the capped log.
  const rendererFaults = new Map(); // key -> { at, skipped }
  ipcMain.on('renderer-error', (_e, entry) => {
    const e = entry && typeof entry === 'object' ? entry : { message: String(entry) };
    const where = oneLine(e.where || 'renderer', 40);
    const message = oneLine(e.message || 'unknown error', 500);
    const source = e.source ? oneLine(`${e.source}:${e.line}:${e.column}`, 300) : '';
    const key = where + '|' + message + '|' + source;
    const now = Date.now();
    const seen = rendererFaults.get(key);
    if (seen && now - seen.at < 60000) { seen.skipped += 1; return; }
    const repeats = seen && seen.skipped ? `(and ${seen.skipped} more like it in the minute before)` : '';
    rendererFaults.delete(key);
    rendererFaults.set(key, { at: now, skipped: 0 });
    if (rendererFaults.size > 200) rendererFaults.delete(rendererFaults.keys().next().value);
    appendDiag([where, message, source, repeats, e.stack ? '| stack: ' + oneLine(e.stack, 3000) : ''].filter(Boolean).join(' '));
  });

  // The renderer measuring its own chrome. Bounded hard: these numbers position
  // a native view, and a nonsense one would put the portal somewhere the
  // operator cannot reach it at all.
  // Main window only: these sizes move and shrink the portal view, and the
  // terminal panel's height can take it down to nothing.
  ipcMain.on('chrome-metrics', (e, m) => {
    if (!fromMainWindow(e)) return;
    if (!m || typeof m !== 'object') return;
    const ok = (v) => Number.isFinite(v) && v >= 0 && v < 10000;
    // bannerH of 0 means the renderer has not laid out yet; keep what we have
    // rather than putting the view over the whole banner.
    if (ok(m.bannerH) && m.bannerH > 0) chrome.bannerH = Math.round(m.bannerH);
    if (ok(m.panelW)) chrome.panelW = Math.round(m.panelW);
    if (ok(m.filesW)) chrome.filesW = Math.round(m.filesW);
    if (ok(m.termH)) chrome.termH = Math.round(m.termH);
    showActiveView();
  });

  // ---- Claude and Codex accounts ---- (src/account-ipc.js)
  const accountDeps = { ipcMain, store, silos, pushState };
  wireAccountIpc({
    ...accountDeps, kind: 'claude', listKey: 'claudeAccounts', siloKey: 'claudeAccount', state: claudeState, signIn: signInClaude,
    accountDir: claudeAccountDir, credentialsFile: '.credentials.json', newName: 'Account', canRename: true,
  });
  wireAccountIpc({
    ...accountDeps, kind: 'codex', listKey: 'codexAccounts', siloKey: 'codexAccount', state: codexState, signIn: signInCodex,
    accountDir: codexAccountDir, credentialsFile: 'auth.json', newName: 'Codex account', canRename: false,
  });
}

// ---------------------------------------------------------------- window

// A crashed or hung page of Flightdeck's own (the main window or the popped-out
// assistant) used to leave a blank window, no log line, and nothing but a kill
// to recover. The page is reloaded, which redraws it from main's state, since
// main holds everything that matters. Only a few times in quick succession: a
// page that crashes on load would otherwise reload in a loop, and then the
// blank window plus the log lines are the honest result.
const PAGE_RELOAD_WINDOW_MS = 5 * 60 * 1000;
const PAGE_RELOAD_MAX = 3;
function watchAppPage(bw, label) {
  const crashes = [];
  bw.webContents.on('render-process-gone', (_e, details) => {
    diag(label + ' page gone: ' + details.reason + ' (exit ' + details.exitCode + ')');
    if (details.reason === 'clean-exit' || bw.isDestroyed()) return;
    const now = Date.now();
    while (crashes.length && now - crashes[0] > PAGE_RELOAD_WINDOW_MS) crashes.shift();
    crashes.push(now);
    if (crashes.length > PAGE_RELOAD_MAX) {
      diag(label + ' page crashed ' + crashes.length + ' times in five minutes; not reloading again');
      return;
    }
    try { bw.webContents.reload(); } catch (err) { diag(label + ' reload failed:', err.message); }
  });
  bw.on('unresponsive', () => diag(label + ' stopped responding'));
  bw.on('responsive', () => diag(label + ' is responding again'));
}

function createWindow() {
  // The saved rectangle used to go to BrowserWindow unchecked. On a docked
  // laptop that is not cosmetic: an external monitor sitting ABOVE the primary
  // means a window last placed there saves a negative y, and once that monitor
  // is unplugged the window opens off-screen with no title bar to grab. Even
  // docked, un-maximizing throws it onto the other screen, which looks exactly
  // like the app minimizing itself. placeWindow keeps the position only when
  // enough of the window would land somewhere the operator can reach it.
  const place = placeWindow(store.data.window, screen.getAllDisplays(), {
    width: 1440, height: 900, minWidth: 1000, minHeight: 640,
  });
  win = new BrowserWindow({
    width: place.width,
    height: place.height,
    x: place.x,
    y: place.y,
    minWidth: 1000,
    minHeight: 640,
    title: 'Microsoft Dev Console',
    backgroundColor: '#0b0c0e',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0b0c0e', symbolColor: '#e6e6e6', height: BAR_H },
    // macOS draws its three window buttons at the LEFT of the bar, not the
    // right. Centred in the bar here; the bar starts after them through
    // env(titlebar-area-x) in style.css, which is 0 on Windows and Linux.
    ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 14, y: Math.round((BAR_H - 16) / 2) } } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (place.maximized) win.maximize();
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // The window never leaves its own page. A file or a link dropped on it, or
  // any navigation the page did not mean, would otherwise load another page
  // here with the preload's whole bridge, and every check that asks only
  // which window called would pass it.
  lockNavigation(win.webContents, [APP_PAGE_URL.href]);
  // Windows signing out, restarting or shutting down can end the app without
  // a normal quit. Recorded, so the next launch says Windows ended it rather
  // than reporting a crash (src/session-marker.js).
  win.on('session-end', () => { try { sessionMarker?.ending('Windows sign-out, restart or shutdown'); } catch {} });
  // Nor does it open windows (src/ipc-guards.js denyWindowOpen).
  denyWindowOpen(win.webContents);
  watchAppPage(win, 'main window');

  win.webContents.on('before-input-event', (event, input) => {
    // A terminal with the keyboard keeps the shell's own line-editing keys,
    // which Flightdeck's shortcuts would otherwise take (Ctrl+R would reload
    // the portal behind the panel). See leavesToTerminal in src/terminals.js.
    if (terminalFocused && terminals.leavesToTerminal(input)) return;
    if (handleShortcut(input)) event.preventDefault();
  });
  // A page that reloads has no terminal with the keyboard until it says so.
  win.webContents.on('did-start-loading', () => { terminalFocused = false; });

  // A talk key held while another app or window takes focus is released where
  // this window never sees it. The capture is cancelled (contract K3) rather
  // than left recording until its cap. Moving between the page and a portal
  // view inside this window is not a blur, and keys there still arrive above.
  win.on('blur', () => {
    const t = talkBlur(pttLatch);
    pttLatch = t.latch;
    if (t.send) sendPtt(t.send);
    if (t.cueHold !== null) sendCueHold(t.cueHold);
  });

  // The app chrome is a fixed layout that the portal view is measured against,
  // so it must not be zoomable. Pinch zoom is disabled outright, and a
  // Ctrl+scroll (which Chromium applies before we see it) is undone on the next
  // tick, then the view is re-laid out. Without this the panels grow, the
  // reservation does not, and the portal view swallows clicks on the panel edge.
  win.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {});
  win.webContents.on('zoom-changed', () => {
    setTimeout(() => {
      try { if (win && !win.isDestroyed() && win.webContents.getZoomLevel() !== 0) win.webContents.setZoomLevel(0); } catch {}
      showActiveView();
    }, 0);
  });

  const onResize = () => showActiveView();
  win.on('resize', onResize);
  win.on('maximize', onResize);
  win.on('unmaximize', onResize);

  // Windows sizes the reserved caption strip for titleBarOverlay against the
  // scale factor of the display the window was on, and does NOT redo it when
  // the window moves to a display with a different one. The client area origin
  // then disagrees with where the page is painted, by roughly the caption
  // height, and every click lands that far from where it was aimed: a tab chip
  // answers only along its bottom edge, a control just under the banner is dead
  // while the row below it works, and a dropdown selects its neighbour or
  // nothing. It survives maximize and restore, because neither re-asserts the
  // overlay.
  //
  // There was no 'move' handler at all and the overlay was set once, at
  // construction. Re-assert it whenever the window moves or the display layout
  // changes. Debounced because 'move' fires continuously through a drag.
  let chromeTimer = null;
  const reassertChrome = () => {
    clearTimeout(chromeTimer);
    chromeTimer = setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      try {
        win.setTitleBarOverlay({ color: '#0b0c0e', symbolColor: '#e6e6e6', height: BAR_H });
      } catch (err) {
        appendDiag('titleBarOverlay reassert failed: ' + (err && err.message));
      }
      // Jiggle the views too: a same-rect layout is a no-op to Chromium, and
      // the input-routing data that goes stale on a monitor change is only
      // rebuilt when the bounds actually change. One pixel, put back.
      for (const [, rec] of views) {
        try {
          const b = rec.view.getBounds();
          rec.view.setBounds({ ...b, height: Math.max(1, b.height - 1) });
          rec.view.setBounds(b);
        } catch {}
      }
      showActiveView();
    }, 150);
  };
  win.on('move', reassertChrome);
  win.on('maximize', reassertChrome);
  win.on('unmaximize', reassertChrome);
  for (const ev of ['display-metrics-changed', 'display-added', 'display-removed']) {
    screen.on(ev, reassertChrome);
  }

  // THE definitive probe for the phantom-caption bug. This event fires only
  // when a right-click hits what the OS considers the window CAPTION. If the
  // operator right-clicks a dead zone and a line appears here, the OS caption
  // region provably covers that point, and the coordinates say by how much it
  // is displaced from the painted bar.
  win.on('system-context-menu', (_e, point) => {
    const cb = win.getContentBounds();
    appendDiag(`HTCAPTION right-click at screen=${point.x},${point.y} contentRel=${point.x - cb.x},${point.y - cb.y} ${geomLine()}`);
  });
  win.on('close', () => {
    const bounds = win.getNormalBounds();
    store.data.window = { ...bounds, maximized: win.isMaximized() };
    store.flush();
  });
  win.on('closed', () => {
    win = null;
    // Closing the main window means quitting. The popped-out assistant is a
    // separate top-level window, so left open it would keep window-all-closed
    // from firing: the app would run on with no main window, and a relaunch
    // would do nothing because second-instance only brings back the main
    // window. Closing it here, after the main window's bounds are saved, lets
    // the popout save its own bounds and the normal quit path run.
    if (asstWin && !asstWin.isDestroyed()) asstWin.close();
  });
}

// Harden windows the portals open (login popups etc.): no menu, keep chaining.
app.on('web-contents-created', (_e, wc) => {
  wc.on('did-create-window', (child) => {
    child.setMenuBarVisibility(false);
  });
  if (wc.getType() === 'window') {
    wc.setWindowOpenHandler(() => ({
      action: 'allow',
      overrideBrowserWindowOptions: { autoHideMenuBar: true },
    }));
  }
  wc.on('will-navigate', (event, url) => {
    // Block local-file navigation except the bundled browser start page, which
    // a Web browser tab goes back to. That page exactly (samePage), not any
    // file whose name merely contains its name.
    if (url.startsWith('file:') && !samePage(url, BROWSER_START_URL)) event.preventDefault();
  });
});

// No menu on Windows and Linux, as always. macOS needs one: without an Edit
// menu, Cmd+C, Cmd+V and Cmd+A do nothing in a text field, and Cmd+Q does not
// quit. The template has no View menu, so no reload or DevTools item
// (src/platform.js macMenuTemplate).
Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate(macMenuTemplate()) : null);

// The Claude Code binary the Agent SDK ships with, not the first `claude` on
// PATH. The SDK and its CLI are released as a pair, and the API refuses a new
// model to a CLI older than the one that knows it: Opus 5.5 was answered with
// "Claude Code 2.1.275 does not support this model; version 2.1.280 or newer is
// required", from an operator's own install that PATH put ahead of the 2.1.280
// Flightdeck carries. Every operator's PATH holds a different version, or none,
// so resolving through PATH meant each of them ran something untested.
function bundledClaudePath() {
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  try {
    const pkg = require.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`);
    // In-archive paths cannot be executed and fs reports them as present; see
    // bundledCodexPath and src/paths.js.
    const bin = unpackedPath(path.join(path.dirname(pkg), exe));
    if (fs.existsSync(bin)) return bin;
    // Claude Code's own updater renames the running binary to <exe>.old.<time>.
    // Flightdeck now launches it with DISABLE_AUTOUPDATER, but a copy renamed
    // before that (or by a Claude Code run outside Flightdeck) leaves exactly
    // this, and "binary not found" alone does not say how it happened.
    try {
      const renamed = fs.readdirSync(path.dirname(bin)).find((f) => f.startsWith(exe + '.old.'));
      if (renamed) diag(`claude: the bundled ${exe} is missing and ${renamed} sits beside it; Claude Code's updater renamed it. Rename it back to ${exe} (or reinstall) to restore the assistant.`);
    } catch { /* the folder itself is unreadable: nothing more to say */ }
    return undefined;
  } catch {
    return undefined;
  }
}

function detectClaudePath() {
  const bundled = bundledClaudePath();
  if (bundled) return bundled;
  // Only a development checkout installed without optional dependencies
  // lacks the bundled binary; an installed Claude Code is the fallback there.
  // Upstream's release script (scripts/bundled-cli.js) failed any build whose
  // packed tree lacked claude.exe or codex.exe. This fork has no such check, so
  // check a packaged build before relying on it; the same holds for
  // detectCodexPath.
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(cmd, ['claude'], { encoding: 'utf8', timeout: 5000, windowsHide: true }).split(/\r?\n/)[0].trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

function bundledCodexPath() {
  const target =
    process.platform === 'win32'
      ? (process.arch === 'arm64' ? ['@openai/codex-win32-arm64', 'aarch64-pc-windows-msvc', 'codex.exe'] : ['@openai/codex-win32-x64', 'x86_64-pc-windows-msvc', 'codex.exe'])
      : process.platform === 'darwin'
      ? (process.arch === 'arm64' ? ['@openai/codex-darwin-arm64', 'aarch64-apple-darwin', 'codex'] : ['@openai/codex-darwin-x64', 'x86_64-apple-darwin', 'codex'])
      : process.arch === 'arm64'
      ? ['@openai/codex-linux-arm64', 'aarch64-unknown-linux-musl', 'codex']
      : ['@openai/codex-linux-x64', 'x86_64-unknown-linux-musl', 'codex'];
  try {
    const pkg = require.resolve(`${target[0]}/package.json`);
    // In a packaged build require.resolve returns a path INSIDE app.asar, and
    // nothing can execute a binary from inside the archive - the spawn fails
    // with "is not recognized as an internal or external command". Worse, the
    // existsSync guard below does NOT catch it, because Electron patches fs to
    // report in-archive paths as present. Rewrite to the unpacked copy that
    // build.asarUnpack produces, THEN check. See src/paths.js.
    const exe = unpackedPath(path.join(path.dirname(pkg), 'vendor', target[1], 'bin', target[2]));
    return fs.existsSync(exe) ? exe : undefined;
  } catch {
    return undefined;
  }
}

function detectCodexPath() {
  const bundled = bundledCodexPath();
  if (bundled) return bundled;
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(cmd, ['codex'], { encoding: 'utf8', timeout: 5000, windowsHide: true }).split(/\r?\n/)[0].trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

perfMarks.mark('modules');
app.whenReady().then(() => {
  // The default session holds both of Flightdeck's own windows. The
  // session-created listener at the top of this file should already have
  // covered it; this names it explicitly, and applyMediaPolicy acts once per
  // session either way.
  applyMediaPolicy(session.defaultSession);
  // A second launch that lost the single-instance lock does none of the work
  // below: it would touch the first instance's store, ticket repo and voice
  // engine, and open a second window. See the lock at the top of this file.
  if (!gotLock) return;
  perfMarks.mark('ready');
  // Every module's diagnostics (src/diag-log.js diag) reach the log from here
  // on, including lines held from before this point: damaged assistant
  // settings rebuilt on load, a delegation naming a missing profile, a store
  // or vault that failed to flush.
  setDiagSink((line) => appendDiag(line));
  // How the previous session ended, and any crash dumps since, before this
  // session's marker replaces it (src/session-marker.js).
  checkPreviousSession();
  store = new Store(app.getPath('userData'));
  // No view until the data folder is settled; the launch view is chosen below,
  // once the Dashboard's workspace can be made.
  setActiveView(null);
  vault = new Vault(app.getPath('userData'));
  // A store or vault file that could not be read was kept aside and replaced
  // by its last good copy, or by nothing (src/durable-json.js). Only the
  // operator can tell whether what they now see is what they had, so it is
  // logged here and shown once the page has loaded.
  // A save that fails is otherwise only a log line, while the screen shows the
  // change as made. Each store says so once per run of failures (see
  // Store.flush); the dialog is not modal, so it cannot stop the operator
  // finishing what they were doing, and it names what will be lost.
  store.onFlushError = (reason) => saveFailureNotice('Settings, profiles and mailboxes', reason);
  vault.onFlushError = (reason) => saveFailureNotice('Saved passwords', reason);
  // A saved password is checked asynchronously the first time the screen asks
  // about it (Vault.unreadable), so one that turns out not to decrypt pushes
  // the state again and the profile shows its warning.
  vault.onUnreadable = () => pushState();
  // Whether this PC can encrypt is only known asynchronously (src/secret-box.js),
  // so vault.available starts false and every change of answer pushes the state
  // again, which enables or disables the profile dialog's sign-in email and
  // password fields. A "no" is asked again by later pushes (availableForScreen).
  vault.onAvailableChange = () => pushState();
  vault.checkAvailable();
  const startupNotices = [store.loadError, vault.loadError].filter(Boolean);
  for (const line of startupNotices) appendDiag('startup: ' + line);
  // This copy's own folder under Documents, moved over from the shared
  // Documents\Flightdeck once, before anything below touches a workspace, the
  // playbook library or the ticket store (src/data-root.js).
  DATA_ROOT = dataRootFor(app.getPath('documents'), { dev: !app.isPackaged });
  // A Documents folder that refuses the new root (Controlled Folder Access, an
  // offline redirected folder) used to throw out of here and end every launch
  // the same way. The move is built to be retried: until it completes, no
  // profile is repointed and dataRoot is not recorded, so the workspaces stay
  // where they were and the next launch tries again. The ticket folder under
  // the same root then fails to prepare below, and says why on the board.
  try {
    migrateDataRoot({ store, documentsDir: app.getPath('documents'), newRoot: DATA_ROOT, log: (line) => appendDiag(line) });
  } catch (err) {
    appendDiag('data folder: the move to ' + DATA_ROOT + ' could not start (' + ((err && err.code) || (err && err.message) || err) + '); it is retried at the next launch');
  }
  for (const p of store.data.profiles) ensureProfileWorkspace(p);
  // Every launch opens on the Dashboard rather than the last cloud used. It
  // holds no tenant sign-in, so starting there signs into nothing on its own,
  // and the operator picks a cloud from the rail when they need one. Here,
  // after DATA_ROOT, because a first launch creates the Dashboard profile and
  // its workspace.
  ensureDashboardProfile();
  setActiveView('dashboard');
  // After the profiles, because every local entry is bound to one of them, and
  // before the first window: the catalog and the banner are built from what
  // this leaves behind.
  loadLocalPortals();

  // Every authorization of a mailbox profile is checked against the account the
  // mailbox was connected with before the broker stores anything, whatever
  // asked for it: a switch, the calendar feed, or an agent's mail tool mid-turn.
  // A confirmed account's UPN is recorded, so a mailbox connected before UPNs
  // were kept gains one the next time any of its sign-ins succeeds.
  const { verifyMailboxAccount, recordConfirmedUpn } = require('./mailbox-auth');
  // AWS Identity Center sign-in. Its records are read from disk (and
  // decrypted) behind the window, and the profile menu catches up when they
  // arrive. The file is under userData, beside the Microsoft tokens.
  awsSso = new AwsSso({
    fetch: (url, init) => fetch(url, init),
    store: createAwsSsoStore({ file: path.join(app.getPath('userData'), 'aws-sso.json'), box: secretBox(), fs, write: writeFileAtomicSync }),
  });
  awsSso.load().then(() => pushState()).catch(() => {});
  // Google Cloud sign-in through the operator's gcloud, one folder per profile.
  // Every call runs with a fixed argument list (see src/gcloud-signin.js).
  gcloud = new gcloudSignin.GcloudSignIn({
    command: () => gcloudLocate(),
    run: (file, args, { env, timeout }) => new Promise((resolve) => {
      execFile(file, args, { env, timeout, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || '') }));
    }),
    spawn: (file, args, { env }) => spawn(file, args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }),
    removeDir: (dir) => fs.rmSync(dir, { recursive: true, force: true }),
    userDataDir: app.getPath('userData'),
  });
  graphAuth = new GraphAuth({
    persistPath: path.join(app.getPath('userData'), 'flightdeck-tokens.json'),
    verifyAccount: verifyMailboxAccount,
    onAccountConfirmed: (profile, me) => {
      if (recordConfirmedUpn(store.data.mailboxes, profile, me)) store.save();
    },
    // Which tenant each completed authorization actually landed in, from the
    // tid of our own id_token. Recorded on the tenant profile at the same
    // moment, and under the same conditions, as a confirmed UPN. A sign-in that
    // landed somewhere else than the tenant recorded is remembered for this
    // session, because that move is the fact the connection line reports: the
    // domains it used to compare are a guess, and the normal case - an admin on
    // the company vanity domain in a profile named by its onmicrosoft domain -
    // made that guess cry wolf every time.
    onTenantSeen: (profile, tenantId) => {
      const moved = signin.recordTenantId(store.data.profiles, profile, tenantId);
      if (!moved) return;
      if (moved.was && moved.was !== moved.now) tenantMoves.set(profile.id, moved.was);
      else tenantMoves.delete(profile.id);
      if (moved.changed) store.save();
    },
    // "Don't prompt me to sign in", read off the live profile record on every
    // token request, so ticking it applies to a run already under way. A
    // mailbox connection never matches: its sign-ins are its own.
    promptsOff: (id) => signin.promptsOffFor(store.data.profiles, id),
  });
  // The operator's own applications, registered on the broker the moment it
  // exists. loadLocalPortals ran before this (it must: every entry names a
  // profile), so the entries are already checked and waiting.
  graphAuth.setApps(localPortals.allApiApps(localEntries));
  graphClient = new GraphClient(graphAuth);
  // A session's environment is the one the agent's other tools get for the
  // profile, asked for when the session starts (the assistant exists by then).
  // No assistant, or no such profile, is no environment, which the bridge
  // refuses rather than starting PowerShell with the operator's own.
  psBridge = new PowerShellBridge({
    auth: graphAuth,
    store,
    cloudName,
    envFor: (profileId) => {
      const profile = store.data.profiles.find((p) => p.id === profileId);
      return assistant && profile ? assistant._profileProcessEnv(profile) : null;
    },
  });
  playbooks = new Playbooks({
    repoDir: path.join(DATA_ROOT, 'Playbooks'),
    builtinDir: path.join(__dirname, '..', 'playbooks'),
    version: app.getVersion(), // names the backup a first-run update leaves behind
    // Base snapshots for merging shipped fixes into edited playbooks. Not in
    // the repo: that is the author agent's workspace.
    stateDir: path.join(app.getPath('userData'), 'playbooks-shipped'),
  });
  // playbooks.seed() runs once the page has loaded; see did-finish-load below.
  tickets = new Tickets({
    repoDir: path.join(DATA_ROOT, 'Tickets'),
    counterPath: path.join(app.getPath('userData'), 'ticket-counter.json'),
    // The board is derived state. Every writer announces now, not just the
    // scheduler, so a ticket an agent mints mid-conversation appears on the
    // board as it is written instead of waiting for an unrelated event to push.
    // Guarded on the window because the startup project scan writes before
    // there is anything to push to.
    onWrite: () => { if (win && !win.isDestroyed()) pushState(); },
  });
  // The repo is under Documents, where Controlled Folder Access, an offline
  // redirected folder or a file in the way make creating it fail. That used to
  // throw out of this function before the window existed, leaving a process
  // with no window that still held the single-instance lock, so every relaunch
  // quit at once. prepare() never throws: the reason is logged and shown on
  // the board, and the rest of the app starts.
  const repo = tickets.prepare();
  if (!repo.ok) {
    ticketRepoError = 'The ticket folder ' + tickets.repoPath() + ' could not be created (' + repo.error + '), so no ticket can be saved. '
      + 'Windows Controlled Folder Access, an offline Documents folder or a file with that name can cause this. Fix it, then restart Microsoft Dev Console.';
    appendDiag('tickets: could not create ' + tickets.repoPath() + ' (' + repo.error + ')');
  } else {
    // Bring every existing profile into the tracker, not just ones created from
    // here on: a profile that predates the ticket system is otherwise the same
    // dead end as a brand new one. One project listing for all of them; one per
    // profile made this profiles x profiles file reads.
    const made = tickets.ensureProjectsForProfiles((store.data.profiles || []).map(projectOwner).filter(Boolean));
    for (const f of made.failed) diag('ticket project init failed:', f.error);
  }
  assistant = new Assistant({
    // The AWS and Google Cloud read tools' credentials, from the sign-ins
    // (src/aws-sso.js, src/gcloud-signin.js). Each throws a fixed sentence
    // when the profile is not signed in.
    cloudCredentials: {
      aws: (profile) => awsSso.credentials(profile),
      gcp: (profile) => gcloud.accessToken(profile),
    },
    auth: graphAuth,
    graph: graphClient,
    ps: psBridge,
    store,
    playbooks,
    tickets,
    cloudName,
    dataDir: path.join(app.getPath('userData'), 'assistant'),
    // The whole app data folder, so the file tools are fenced off every
    // profile's transcripts, the drift runs and the account credential stores.
    userDataDir: app.getPath('userData'),
    // Upstream's Documents\Flightdeck, the other fork copy's folder, and this
    // copy's own in-progress and set-aside move folders (which may hold a copy
    // of every tenant's tickets), closed to every profile's file tools
    // (src/data-root.js otherDataRoots, moveFolders).
    otherDataRoots: [...otherDataRoots(app.getPath('documents'), { dev: !app.isPackaged }), ...moveFolders(DATA_ROOT)],
    claudePath: detectClaudePath(),
    // The SDK resolves the binary itself via require.resolve, which in a
    // packaged build returns an in-archive path it cannot execute - the same
    // trap bundledCodexPath fixes. Hand it the unpacked path explicitly.
    codexPath: detectCodexPath(),
    // The operator's own applications this profile may reach. Bound per
    // profile by the entry itself, so a tenant agent on any other profile is
    // handed an empty list and is built no application tools at all.
    apps: (profileId) => localPortals.apiApps(localEntries, profileId),
    subtaskWorkers: (profile) => subtaskWorkersFor(profile),
    accountingHome,
    portalTickets: portalConfigured,
    portalOps: {
      list: listPortals,
      screenshot: capturePortal,
      current: activePage,
      snapshot: portalSnapshot,
      navigate: portalNavigate,
      click: portalClick,
      type: portalType,
      scroll: portalScroll,
      clickAt: portalClickAt,
      typeAt: portalTypeAt,
      peekAt: portalPeekAt,
    },
    // Tenant configuration snapshots. All reads, so the agent may take one
    // unattended; it is the rollback point a later change is measured against.
    // Resolved strictly (profileById): a deleted profile's run, background
    // runs included, must never read another tenant's configuration.
    configOps: {
      capture: (profileId, opts) => {
        const p = profileById(profileId);
        if (!p) return { error: 'This profile was deleted, so there is no tenant to snapshot. Nothing was read from any other profile.' };
        return captureConfig(p, opts);
      },
      list: (profileId) => {
        const p = profileById(profileId);
        return p && p.workspace ? configbackup.list(p.workspace) : [];
      },
      diff: (profileId, fromId, toId) => {
        const p = profileById(profileId);
        if (!p || !p.workspace) return null;
        const all = configbackup.list(p.workspace);
        if (!all.length) return null;
        const to = configbackup.read(p.workspace, toId || all[0].id);
        const from = configbackup.read(p.workspace, fromId || (all[1] && all[1].id));
        if (!to || !from) return null;
        return configbackup.diff(from, to);
      },
    },
    accountEnv: claudeAccountEnv,
    // Whether the account's config folder still holds a conversation's
    // session (src/account-dirs.js): the very folder its runs get.
    sessionOnDisk: (account, sessionId) => accountDirs.sessionOnDisk(
      accountPaths({ ...process.env, ...claudeAccountEnv(account) }, app.getPath('home')).configDir, sessionId),
    codexAccountEnv,
    terraformAuth,
    azureProfileEnv,
    azureSignInStale,
    codexMcpBridge: new CodexMcpBridge(),
    // Low-risk agreement state, to both assistant windows. See
    // lowrisk-contract.md for the shape.
    onLowrisk: (profileId, agreement) => broadcast('assistant-lowrisk', { profileId, agreement }),
    // A proposal voided or left by its run: both windows settle its card.
    onApprovalVoid: (profileId, engine, id, reason) => broadcast('assistant-event', { profileId, engine, type: 'approval-void', id, reason }),
    // A run took or let go of a profile, whoever started it: both windows
    // follow, so neither sends into a busy profile nor hides Stop for a run it
    // did not start (a handover, a background ticket run, the other window's).
    onBusy: (profileId, engine, busy) => broadcast('assistant-event', { profileId, engine, type: 'busy', busy }),
    onSubtask: (profileId, engine, subtask) => broadcast('assistant-event', { profileId, engine, type: 'subtask', subtask }),
  });
  createPhone();

  scheduler = new Scheduler({
    tickets,
    listProjects: () => tickets.listProjects(),
    // runAgentVia, not a hand-rolled promise. The previous wiring resolved on
    // BOTH onDone and onError, and the scheduler tells success from failure by
    // whether the promise rejects, so every failed background run was recorded
    // as done: "finished" in the status line, "outcome done" in the audit, and
    // the reason thrown away. See src/scheduler.js.
    runAgent: runAgentVia(assistant),
    isBusy: (profileId) => assistantBusy(profileId),
    activeProfileId: () => store.activeProfile().id,
    intervalMs: (store.data.schedulerIntervalMin || 15) * 60 * 1000,
    // A project bound to a profile that no longer resolves can never be worked,
    // so the scheduler skips it instead of no-opping on it every wakeup.
    profileExists: (profileId) => store.data.profiles.some((p) => p.id === profileId),
    // The Claude account a background run on this profile uses: the one its
    // silo names, exactly as silos.runSettings hands it to the run. A usage
    // limit then stands down that account's profiles only, not every profile.
    accountOf: (profileId) => silos.accountOf(store, profileId, 'claude'),
    // Which profiles an idle wakeup may run a Message Center sweep against.
    // Tenant profiles only: the intake tools are given to them alone, so
    // dispatching a sweep at the hub, Mailboxes or Playbook Center would spend
    // a run on an agent that holds none of them. The scheduler cannot work this
    // out itself, since it has no view of profile kinds, and it defaults to
    // sweeping nothing rather than guessing.
    // Microsoft tenant profiles only: an AWS or Google Cloud profile has no
    // Message Center and none of the intake tools.
    sweepProfiles: () => microsoftTenantProfiles().map((p) => p.id),
    accountingProfiles: accountingAppProfileIds,
    accountingScheduleFile: path.join(app.getPath('userData'), 'accounting-schedule.json'),
    // The daily fleet posture reading. fileTickets is the difference between
    // this and the operator pressing the button: an attended run shows the
    // delta and lets them decide, an unattended one has nobody to show it to,
    // so what it finds has to land somewhere that survives until morning.
    driftSweep: (signal) => runDriftSweep({ fileTickets: true, signal }),
    driftIntervalMs: (store.data.driftIntervalHours || 24) * 60 * 60 * 1000,
    // Used only when a run overruns its timeout: end the wedged turn so the
    // profile is not busy forever.
    stopAgent: (profileId) => assistant.stop(profileId),
    audit: (profileId, e) => assistant.auditBackgroundRun(profileId, e),
    // The board and the scheduler status line are both derived state, so push
    // once when a run is claimed and once when it settles.
    onChange: () => pushState(),
    // Previously unwired, so it defaulted to a no-op and every diagnostic the
    // scheduler produced was discarded: timeouts, parked tickets, failed runs.
    // An unattended run has nobody watching it, so this log is the only place
    // it can leave a trace.
    log: (line) => appendDiag('scheduler: ' + line),
  });
  // scheduler.setEnabled runs after the stale release; see did-finish-load below.

  // Push-to-talk voice. The engine is a helper process that starts on first use
  // or when voice is switched on, never here: most sessions never speak, and it
  // holds over 100 MB while it runs. What does run at every launch is the orphan
  // check, because a whisper-server.exe left behind by a crash keeps the engine
  // files open, and an update installing on quit could not replace them.
  voiceEngine = new VoiceEngine({
    // An exe inside app.asar cannot be started, and existsSync still reports it
    // present. build.asarUnpack puts the engine beside the archive, and
    // unpackedPath points there. See src/paths.js.
    dir: unpackedPath(path.join(__dirname, '..', 'vendor', 'whisper')),
    stateFile: path.join(app.getPath('userData'), 'voice-engine.json'),
    // The engine's lines are fixed text and numbers. It never logs audio, a
    // transcript, the prompt or its secret request path, and nothing is added
    // to them here.
    log: (line) => appendDiag('voice: ' + line),
    onChange: () => { if (win && !win.isDestroyed()) pushState(); },
  });
  voiceEngine.reapOrphan();

  wireIpc();
  createWindow();
  perfMarks.mark('window');
  // Each step after the first paint runs on its own. These run in an event
  // callback, outside the startup catch below, so one that threw used to skip
  // every step after it (patch notes, the reaper, the first push, the stale
  // claim release, the scheduler) and raise the error box. Now a failed step
  // is logged by name and the rest still run.
  const step = (name, fn) => {
    try { fn(); } catch (err) { appendDiag('startup step ' + name + ' failed: ' + oneLine((err && err.stack) || err, 2000)); }
  };
  win.webContents.once('did-finish-load', () => {
    step('restore tabs', restoreProfileTabs);
    step('show view', showActiveView);
    // Before the first push, so the very first state the renderer sees already
    // carries the update snapshot rather than a null it has to special-case.
    step('updates', startUpdates);
    // Same reason, and before any push: this is the open that has to show what
    // changed, so the decision is made before the page is told anything.
    step('patch notes', startPatchNotes);
    // Reclaim idle portal renderers. Deliberately NOT inside startUpdates: that
    // returns early when the app is unpackaged, and a dev session leaks views
    // exactly like a shipped one. Five minutes is a third of the 15-minute
    // idle window (src/viewreaper.js IDLE_MS), so a view goes within five
    // minutes of becoming eligible.
    setInterval(() => step('reap views', reapViews), 5 * 60 * 1000);
    // Refresh the session marker's last-alive time, so an unclean end is
    // placed within five minutes (src/session-marker.js).
    setInterval(() => step('session alive', () => sessionMarker && sessionMarker.alive()), 5 * 60 * 1000);
    perfMarks.mark('page');
    step('first push', pushState);
    perfMarks.mark('first push');
    // Startup timing, then a memory/CPU snapshot once the launch has settled
    // (restored tabs loaded, prewarm done) and every 15 minutes after, to
    // flightdeck-perf.log. 15 minutes keeps the PowerShell listing it takes
    // rare; the samples are for finding where the weight is, not monitoring.
    appendPerf([perfMarks.line()]);
    setTimeout(perfSnapshot, 60 * 1000);
    setInterval(perfSnapshot, 15 * 60 * 1000);
    // Prewarm shortly after first paint so it never delays the visible UI.
    setTimeout(() => step('prewarm', prewarmPortals), 1200);
    // Startup work that does not have to hold the window back. The shipped
    // playbook sync hashes every shipped file and its copies, and the stale
    // release reads every ticket. Run before the window, on a large install,
    // they kept anything from appearing for seconds. Run here, after the first
    // push, the page is already drawn while they work, and the push at the end
    // brings it whatever the sync changed.
    setImmediate(() => {
      // Shells are looked for only once the terminal panel is open: here when
      // it was left open, otherwise when it is opened (terminal-panel-set) or
      // its + is pressed. A launch with the panel closed reads no PATH folder
      // and runs no wsl.exe (src/terminals.js warm).
      step('terminals', () => { if (terminals.panelView(store).open) profileTerminals.warm(); });
      step('playbooks', () => { playbooks.seed(); playbooksChanged(); });
      step('operator stores', noticeOperatorStores);
      step('gcloud status', () => { refreshGcloudStatus().catch((err) => appendDiag('gcloud status failed: ' + oneLine((err && err.message) || err, 200))); });
      // A crash mid-run must not leave a ticket checked out forever.
      let released = !!ticketRepoError;
      step('stale claims', () => {
        if (ticketRepoError) return;
        const stale = tickets.prepare(2 * 60 * 60 * 1000);
        if (!stale.ok) appendDiag('tickets: could not release stale claims (' + stale.error + ')');
        released = true;
      });
      // Off by default: a scheduler that starts working the moment it exists
      // would spend the user's money without being asked. The saved toggle only
      // ever turns it on if the operator turned it on last time. After the
      // stale release, so it can never claim a ticket a crashed run still holds:
      // a release that threw leaves the scheduler off for this session.
      if (released) step('scheduler', () => scheduler.setEnabled(!!store.data.schedulerEnabled));
      else appendDiag('scheduler left off: stale ticket claims were not released');
      step('second push', pushState);
    });
    if (startupNotices.length) {
      dialog.showMessageBox(win, {
        type: 'warning',
        message: 'Microsoft Dev Console could not read some of its saved data',
        detail: startupNotices.join('\n\n') + '\n\nCheck your profiles, mailboxes and saved passwords. Nothing was deleted: the files are in ' + app.getPath('userData') + '.',
      }).catch(() => {});
    }
  });
}).catch((err) => {
  // Anything thrown above leaves no window, and a process with no window never
  // sees window-all-closed. It lived on holding the single-instance lock, so
  // every relaunch handed itself over and quit, and nothing appeared until the
  // process was killed in Task Manager. Say what failed and exit instead, so
  // the next launch starts clean. Once the window exists, the app is usable
  // and the failure is only logged.
  appendDiag('startup failed: ' + ((err && err.stack) || err));
  if (win) return;
  try { dialog.showErrorBox('Microsoft Dev Console could not start', String((err && err.message) || err) + '\n\nDetails are in flightdeck-errors.log in ' + app.getPath('userData') + '.'); } catch {}
  app.exit(1);
});

// A refresh token Microsoft rotated is encrypted asynchronously before it is
// written (graph-auth.js _sealPersisted). Quitting waits for any such write at
// most two seconds, and only while one is running, so the file does not keep
// the token it replaced.
let sealsQuitting = false;
app.on('before-quit', (e) => {
  if (sealsQuitting || !graphAuth || !graphAuth.hasPendingSeals()) return;
  sealsQuitting = true;
  e.preventDefault();
  Promise.race([graphAuth.flushPersisted(), new Promise((r) => setTimeout(r, 2000))]).catch(() => {}).then(() => app.quit());
});

// Phone control ends with the app: each link tells the phone, sends what it
// still holds and closes. Quitting waits for that at most two seconds, and
// only while a link is open.
let phoneQuitting = false;
app.on('before-quit', (e) => {
  if (phoneQuitting || !phone || !phone.count()) return;
  phoneQuitting = true;
  e.preventDefault();
  Promise.race([phone.endAll('quit'), new Promise((r) => setTimeout(r, 2000))]).catch(() => {}).then(() => app.quit());
});

// The GPU, network and utility processes Electron runs. One that dies takes
// part of the app with it (a GPU crash can blank every view), and the reason is
// the first thing a support request needs.
app.on('child-process-gone', (_e, details) => {
  diag('child process gone: ' + details.type + (details.name ? ' (' + details.name + ')' : '') + ', ' + details.reason + ' (exit ' + details.exitCode + ')');
});

// A clean quit: the next launch finds no marker and reports nothing. Last of
// the quit events, after before-quit's phone wait, so a quit that is still
// being held open is not counted as done.
app.on('will-quit', () => {
  try { sessionMarker?.clear(); } catch {}
});

app.on('window-all-closed', () => {
  store?.flush();
  psBridge?.stopAll();
  // Stopped here, and in update-restart, which quits without this event: a
  // leftover engine holds files an update on quit has to replace.
  try { voiceEngine?.stop(); } catch {}
  // Quitting ends every profile's terminals. A shell left behind would run on
  // as the operator with no window to show it, and hold files the same way.
  try { profileTerminals.endAll(); } catch {}
  app.quit();
});
