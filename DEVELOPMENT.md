# Developing Flightdeck locally

Source in this fork was extracted from the installed Flightdeck 3.6.0 (`resources\app.asar`).
The upstream author's build scripts were not recoverable; the setup below was added here.

## One-time setup

1. Install Node.js (v22+, for the test runner's globs and the built-in WebSocket the smoke
   test uses; tested with v24 and v26) and VS Code.
2. `npm install`, then `npx install-electron --no`. The first pins every dependency to an
   exact version, Electron 45.8.1 included. Since Electron 42 the `electron` package no
   longer downloads its binary during install (a supply-chain hardening), so the second
   step fetches `node_modules\electron\dist\electron.exe`, which `npm run smoke` and the
   probes launch directly. `npm start` would also fetch it on first run.
3. `node scripts/vendor.js fetch` downloads the speech-to-text files (gitignored, ~69 MB)
   from the `vendor-whisper-b5130` prerelease (with `gh`, as the repo's owner) and checks
   each one against PINS in `src/voice-engine.js` before putting it in `vendor\whisper`.
   Only voice input needs them; everything else runs without, but a release build
   refuses to start without them.

## Run

| Command | What it does |
|---|---|
| `npm start` | Runs the app from source. |
| `npm run check` | Syntax-checks every file under `src/` and `tests/`. |
| `npm run lint` | ESLint with correctness rules only (`eslint.config.js` says which and why). The renderer scripts share one global scope, so the config gives each one the others' top-level names; the load-order rule is still caught only by `npm run smoke`. |
| `npm test` | Unit tests in `tests/unit/` (seconds, no window). |
| `npm run smoke` | Launches the app and drives it (about a minute; see Tests below). |
| `npm run pack` | Builds `dist\win-unpacked\Microsoft Dev Console.exe` (no installer). |
| `npm run dist` | Builds an NSIS installer in `dist\` (never publishes). |
| Release workflow | The usual way to release (after `npm run smoke:release` has passed on the commit, see Tests): `gh workflow run release.yml --ref main` (check and build only) or `-f publish=true` (and publish). Runs on GitHub's Windows machines: fetches and checks the speech-to-text files, runs `npm run smoke`, then `npm run release -- --ci` (the gates below and the build); a separate job with the only write token publishes. See `.github/workflows/release.yml`. |
| `npm run release` | The fallback when GitHub Actions is unavailable. Runs `check`, `lint`, `test`, `npm audit --omit=dev --audit-level=high`, `npm audit signatures` and `node scripts/vendor.js verify`, then builds and publishes the `package.json` version as a release on this repo, which installed copies update from. `-- --dry-run` builds without publishing. Needs `gh` signed in as the repo's owner (it need not be the active account; the script asks for the owner's token), a clean `main` level with origin, and a CHANGELOG section for the version. |

On GitHub, `.github/workflows/pr-check.yml` runs `check`, `lint`, `test` and both audits on
each pull request to `main` (Windows runner, no build, no secrets; docs-only PRs skip it).
It does not replace running them locally, nor `npm run smoke`, which needs a desktop.

In VS Code, press F5 and pick **Flightdeck: debug main process** (breakpoints in `src/*.js`),
or **Flightdeck: debug main + renderer** to also debug the UI in `src/renderer/`.
Restart the app after editing main-process files; for renderer files, Ctrl+R in the window reloads.

## Kept separate from the installed Flightdeck

| | Installed app | `npm start` | Built by `pack`/`dist` |
|---|---|---|---|
| Name shown | Flightdeck | Microsoft Dev Console | Microsoft Dev Console |
| Data folder (`%APPDATA%\…`) | `Flightdeck` | `Flightdeck-Dev` | `Flightdeck Dev` |
| App ID | upstream | — | `com.llotdbtz.flightdeck.dev` |
| Auto-update | from upstream releases | off | from this repo's public GitHub releases, with no token (src/release-feed.js) |

The fork is shown as **Microsoft Dev Console**: the window, installer, Start menu entry and every
message. Only the name on screen changed. These keep the old name, so existing data carries over and
upstream ports stay simple: the data folders above, the `flightdeck-*.json` files, the app ID, the
web-fetch user agent, the `Flightdeck / <profile>` source written into TASKS.md, and the
`[Flightdeck: ...]` markers in transcripts. A built copy's data folder is pinned to `Flightdeck Dev`
at the top of `src/main.js`, because by default it would follow the new name.

Playbooks, tickets and profile workspaces live in this copy's own folder under Documents, no longer
shared with upstream's `Documents\Flightdeck` (src/data-root.js):

| Copy | Folder |
|---|---|
| Installed build | `Documents\Microsoft Dev Console` |
| `npm start` | `Documents\Microsoft Dev Console (Dev)` |

On a machine where Documents is redirected to OneDrive, both are in the OneDrive Documents folder,
like upstream's. The first launch of a build with this copies what that copy had in
`Documents\Flightdeck` (its own profiles' workspaces, plus `Tickets` and `Playbooks`) into its new
folder, and repoints the profiles. It copies and never moves or deletes, so upstream keeps its files.

The `npm start` data folder is set at the top of `src/main.js`. Profiles, the password vault and
sign-ins are therefore not shared: sign in again in the dev copy (ideally with a test tenant).

## Where the fork's own changes live

| Area | Files |
|---|---|
| Task tracker: parsing, rules, guarded writes | `src/tasks.js` (pure apart from the file read/write at the edges) |
| Tracker IPC (main window only), folder watcher, F5/Ctrl+R panel refresh | `src/main.js` (`tasks-*` handlers, `watchTaskTracker`) |
| Renderer bridge | `src/preload.js` (`tasksView`, `tasksAct`, `onTasksChanged`, `onPanelRefresh`) |
| Dashboard Today / Projects / Archive views and editors | `src/renderer/task-board.js`, `app.js`, `index.html`, `style.css` |
| Agent tools `task_list` / `task_update`, approval card, residency check | `src/assistant.js` (`_taskTools`, the `isTasks` branch in `_canUseTool`) |

The connected tracker path is stored as `taskTracker.file` in the app store. To try the
feature, point it at a scratch `TASKS.md` with a couple of `## ` columns, not a real one.

## Renderer scripts

The page is several classic scripts that `index.html` loads in order: `core.js` (shared
helpers, `state`, `POPOUT`, the fault reporter), then one file per feature (`favorites.js`,
`patch-notes.js`, `calendar-grid.js`, `task-board.js`, `terminal-panel.js`,
`assistant-panel.js`, `voice-controls.js`, `phone-control.js`), then `app.js` last (the
render loop, Dashboard, centers, page wiring and the popout bootstrap). They share one global
scope, so a top-level name in one is visible in all of them.

The one rule: code that runs while a file loads (a top-level `addEventListener`, a call, a
constant computed from another) may only use names from that file or one loaded before it.
Code inside functions runs later and may use anything. Break the rule and the page throws a
`ReferenceError` at load, which `npm run smoke` reports as a console error in both windows.
Top-level `document`/`window` listeners also run in load order, so keep that in mind when a
handler stops propagation or reads `defaultPrevented`.

## Tests

Upstream's test suite was not recoverable; these are the fork's own. Both use only Node
built-ins, so they add no dependencies.

- `npm test` runs `tests/unit/*.test.js` with `node --test`: the shared tool classification
  (`src/tool-classes.js`, including that every classified tool is really registered), the
  Azure identity scrubbing, playbook seeding never overwriting an operator copy it could not
  back up, the task tracker rules, the IPC guard helpers, the changelog, the scheduler and
  docgen, and each IPC module moved out of `main.js` (on a fake `ipcMain`, checking every
  channel refuses the popout). `tool-server.test.js` pins the exact tools each agent kind
  gets and `gate.test.js` pins what the approval gate allows, refuses or holds in Approve
  mode; both build `Assistant` with no tenant, store or engine, so nothing is called. Nothing
  here loads Electron. Tests that need files make a temp folder and remove it.
- `npm run smoke` runs `tests/smoke/app.smoke.js`. It launches the real app from source
  with a DevTools port (`SMOKE_PORT`, default 9229), opens the popped-out assistant and checks
  that every main-window-only IPC channel refuses the popout and still answers the main
  window, that saved sign-in is available and New profile enables its sign-in email and
  password fields, that the file panel opens, that the Playbook Center Library and the assistant's
  Playbooks list collapse, search and hide suite steps as intended, that the long-conversation
  card appears and goes away as intended, that the find bar (Ctrl+F) marks, steps through and
  restores a conversation's text and the Past conversations search answers from both windows,
  that the profile menu and chip show another
  profile's assistant status (working, waiting for approval, finished, stopped) using a
  stand-in profile, and that neither window logs an error. Needs a desktop
  session. It sets `FLIGHTDECK_DEV_ROOT` to an empty temp folder (see the top of
  `src/main.js`), so it never touches `%APPDATA%\Flightdeck-Dev` or your real
  Documents folders, and signs in to nothing. The folder is deleted afterwards unless a
  check failed or `SMOKE_KEEP=1` is set; it holds screenshots and `main-process.log`.
  It requires saved sign-in to work (DPAPI, the macOS Keychain, a Linux keyring). On a
  Linux machine with no keyring (the Portable check's runner, WSL) set
  `SMOKE_EXPECT_VAULT=0`: it then checks that New profile says saved sign-in is
  unavailable and that no password is kept. Windows ignores it. On Linux the Portable
  check runs it on every PR under `xvfb-run`, with the sandbox on.

- `npm run smoke:deb` (Linux) checks the installed .deb from outside, as an installed
  build refuses the DevTools port the smoke test drives: every renderer runs sandboxed
  (seccomp on, through the setuid helper or user namespaces), a launch with `--remote-debugging-port` is refused, and a plain launch shows
  its window, logs no fault and quits. Run it after `sudo apt-get install ./dist/*.deb`,
  under a display; it uses a throwaway HOME. The Portable check builds, installs and runs
  it on every PR.

- `npm run smoke:signed-in` runs `tests/smoke/signed-in.smoke.js` against a copy that is
  already running and signed in, so the agent itself is exercised. Start the app with a debug
  port (`electron . --remote-debugging-port=9223`, with `ELECTRON_RUN_AS_NODE` cleared), sign
  in to a TEST tenant and a Claude account, put the assistant in Approve mode, then run it with
  `SMOKE_TEST_TENANT=1` set; it refuses to run otherwise. It sends a turn with no tools, a
  read-only `graph_read` (only a count is printed), a `request_approval` card that it answers
  No, and a message from the popout, then checks the bundled `claude.exe` is still in place.
  Each turn is added to that profile's conversation. Leave the app alone while it runs: a card
  clicked by hand changes what it sees. It is also the release gate: on a clean working tree
  whose commit is on GitHub, it posts a `smoke:signed-in` commit status (success or failure,
  with only the count of checks passed), and `scripts/release.js` will not publish a commit
  whose latest such status is not a success (`scripts/signed-in-gate.js`). It cannot tell
  which code the running app was started from, so restart the app after pulling.
- `npm run smoke:release` (`scripts/smoke-release.js`) is the usual way to run that test for a
  release. It checks that the checkout is main's head with a clean tree and up-to-date
  packages, starts the dev copy itself, opens the TEST tenant, sets Claude and Approve mode,
  runs the test, puts the assistant's settings back and quits the app. The first run asks
  which profile is the TEST tenant; the answer stays in `%APPDATA%\Flightdeck-Dev`, and it
  asks again if that profile later points at another tenant or organization. It never signs
  in by itself, but a missing sign-in no longer stops it: it opens the profile's Microsoft
  sign-in window (the app's own connection, the profile menu's Switch Microsoft account; a
  sign-in on a portal page does not count) or the Claude account's sign-in, waits up to five
  minutes for you to finish it, and carries on. `-- --check` does only that and quits: run it
  at the start of a release, before raising the version. `-- --choose` changes the tenant, and
  `-- --try` tests any commit and records nothing.

Run `npm run check`, `npm run lint` and `npm test` after every change, `npm run smoke` after changes to
`main.js`, either preload (`preload.js`, `no-passkeys-preload.js`) or the renderer, and `npm run smoke:signed-in` after changes to the
agent's turn loop or tool results.

On GitHub, the PR check runs `check`, `lint`, `test` and `smoke` on every PR that changes
more than docs, and the Secret scan workflow runs gitleaks on every PR and push to main.
To undo a bad release, see docs/ROLLBACK.md.

## Performance

- `flightdeck-perf.log`, beside `flightdeck-errors.log` in the data folder, gets a
  `perf startup` line at every launch (ms since process start for: modules loaded, Electron
  ready, window created, page loaded, first state push), then a memory/CPU snapshot one
  minute after launch and every 15 minutes: each Electron process labelled by window or tab,
  plus the processes the app spawned (agents, PowerShell, terminals) from one
  `Win32_Process` listing. Tabs are named by profile position and built-in portal id only, so
  the file can be shared. The logic is in `src/perf-metrics.js`. The snapshot's first line
  also counts portal tabs the reaper reclaimed and how many were reopened (each a reload)
  since the previous sample (`reapStats` in `src/main.js`).
- The view reaper (`src/viewreaper.js`) closes a portal tab put away for 15 minutes and
  holds at most 5 live, never the on-screen profile's active tab, a profile with a run in
  flight, or a page still loading. Idle time starts when a tab is put away (`noteShown`,
  called from `showActiveView`), not when it was shown. `tests/unit/viewreaper.test.js`
  pins the limits and rules.
- To compare startup between two branches, launch each a few times on a throwaway
  `FLIGHTDECK_DEV_ROOT` and read the `perf startup` line from its `userData` folder.
- Heavy dependencies load on first use, not at startup (`src/lazy.js`): zod, the MCP SDK,
  docx and electron-updater. `tests/unit/lazy-load.test.js` fails if a module `main.js` loads
  at startup requires one of them eagerly again, so reach for `lazyModule` / `lazyValue` when
  adding a large dependency. `lazyModule` is only for namespaces of plain functions (zod's `z`);
  an object whose methods use `this` gets a `lazyValue` getter instead.
- Renderer timers that read something (an IPC call or a request to Microsoft) skip their
  work while `document.hidden` and catch up from a `visibilitychange` handler. Minimizing the
  window does mark the page hidden. Main-process timers (scheduler, update checks, tab
  reaper, perf snapshots) run regardless, on purpose.
- To minimize or restore the app from a script, start it with `--inspect=<port>` as well and
  evaluate in the main process over the Node inspector:
  `process.getBuiltinModule('module').createRequire(process.execPath)('electron')` gives
  `BrowserWindow` (`process.mainModule` is undefined there, and Electron does not implement
  CDP's `Browser.setWindowBounds`).

## Notes

- Launching Electron from a VS Code terminal can fail with "Cannot read properties of
  undefined (reading 'isPackaged')": VS Code exports `ELECTRON_RUN_AS_NODE=1`, which makes
  `electron.exe` run `main.js` as plain Node. Clear it (`Remove-Item Env:ELECTRON_RUN_AS_NODE`)
  before `npm start`; the smoke test clears it for the app it launches.
- If every assistant run fails with "Claude Code native binary not found", look in
  `node_modules\@anthropic-ai\claude-agent-sdk-win32-x64\`: a `claude.exe.old.<number>` there
  means Claude Code's own updater renamed the bundled binary. Rename it back to `claude.exe`.
  Flightdeck now starts every Claude Code process with `DISABLE_AUTOUPDATER=1` so this should
  not recur, and the diagnostics log names the file if it does.

- `npmRebuild` is off: `node-pty` ships prebuilt binaries that work across Electron versions,
  so no Visual Studio / C++ toolchain is needed.
- Builds are unsigned, so Windows SmartScreen will warn on the installer.
