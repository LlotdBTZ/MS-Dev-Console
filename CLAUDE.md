# Flightdeck (fork) - notes for Claude

Electron app (Windows) hosting Microsoft admin portals with an embedded agent per
profile. This fork's source was extracted from the installed 3.6.0 `app.asar`;
upstream's tests, release scripts and build tooling were not recoverable.

## Commands

- `npm start` - run from source. Data goes to `%APPDATA%\Flightdeck-Dev`, never the
  installed app's folder (set at the top of `src/main.js`).
- `npm run check` - syntax-check every `.js` under `src/` and `tests/`. Run it after
  every change, with `npm run lint` and `npm test`.
- `npm run lint` - ESLint, correctness rules only (undefined names, unused variables,
  unreachable code, duplicate keys or cases); see the reasons in `eslint.config.js`.
  Fix what it reports rather than disabling a rule; a deliberate exception gets an
  `eslint-disable-next-line` with a comment saying why.
- `npm test` - unit tests (`tests/unit/`, Node's built-in runner, no Electron). Add a
  test when changing a pure module's rules (tool-classes, tasks, ipc-guards, playbooks).
- `npm run smoke` - launches the app against a throwaway `FLIGHTDECK_DEV_ROOT` and drives
  it over CDP (IPC guards, popout, New profile sign-in fields, file panel, Playbook Center lists, long-conversation card, message search,
  profile menu run status, the AWS and Google Cloud clouds, console errors). Run it after changing
  `main.js`, either preload (`preload.js`, `no-passkeys-preload.js`) or the renderer;
  the PR check runs it too (see Version control). Never point it at real data.
- `npm run smoke:deb` - Linux only: checks an installed .deb from outside (renderers sandboxed,
  refused debugging port, window, no fault). The Portable check builds, installs and runs it
  on every PR; locally it needs the .deb installed with apt.
- `npm run smoke:signed-in` - drives an already running, signed-in copy (started with
  `--remote-debugging-port=9223`) through real agent turns: a reply, a read with no card,
  a declined approval card, the popout. Needs `SMOKE_TEST_TENANT=1` and a TEST tenant in
  Approve mode; run it after changing the agent turn loop or tool results. Do not click
  the app while it runs. On a clean tree whose commit is pushed, it posts its result as a
  `smoke:signed-in` commit status, and no release is published without a success there.
- `npm run smoke:release` - runs `smoke:signed-in` for a release in one command: starts the
  dev copy from this checkout (main's head, clean), opens the TEST tenant the operator
  chose, sets Claude and Approve mode, tests, records, restores the settings and quits.
  The operator chooses the tenant once, at a terminal (`-- --choose`); never choose it for
  them or write the choice file. `-- --try` tests any commit and records nothing.
  `-- --check` only checks the TEST tenant's Microsoft and Claude sign-ins and quits; run it
  FIRST in every release, before raising the version. A missing sign-in (often the app's
  own Microsoft connection, not a portal sign-in) makes it open the sign-in window and wait
  for the operator to finish it; never sign in for them.
- `npm run pack` / `npm run dist` - unpacked build / NSIS installer in `dist\` (never publish).
- `npm run dist:mac` / `npm run dist:linux` - macOS (dmg, zip) and Linux (AppImage, deb)
  installers; each runs only on its own OS, so the Release workflow's `desktop` job builds
  them. Not signed, not published yet (the backlog, macOS and Linux builds).
- Releases are built by the Release workflow (`.github/workflows/release.yml`), started by
  hand on main: `gh workflow run release.yml --ref main` checks and builds only (safe to
  run any time), `-f publish=true` also publishes the `package.json` version on this
  public repo, which installed copies update from (with no token: src/release-feed.js).
  The release scripts, the feed and `build.publish` in package.json must all name this
  repo; a unit test checks it, so a refresh from the private fork that brings its repo
  name back fails `npm test`. Order: `npm run smoke:release -- --check` (sign-ins ready;
  the operator finishes any window it opens), raise the version and add its
  CHANGELOG section (merged to main), `npm run smoke:release` on that main commit (Claude
  may run it when the operator asks for a release and has chosen the TEST tenant; it
  opens any sign-in that lapsed and waits for the operator), then the check-and-build run, then publish. Publishing refuses without a
  `smoke:signed-in` pass on the exact commit, with no override. It is outward-facing,
  so ask before it. `npm run release` (scripts/release.js, same gates) is the
  fallback when GitHub Actions is unavailable.
- `node scripts/vendor.js fetch` / `verify` - the speech-to-text files in `vendor\whisper`
  (not in git), fetched from the `vendor-whisper-*` prerelease and checked against PINS in
  `src/voice-engine.js`. Every build checks them.

See DEVELOPMENT.md for setup, debugging, and where the fork's changes live.
SECURITY.md is the threat model: what is protected, from whom, the controls and the
known gaps. Update it when a change adds a trust boundary, a listener, a way for
data to leave the machine, or a known gap.
docs/DECISIONS.md logs significant design decisions. It may not hold client data.

## Version control

Every change is tracked in git and pushed, so nothing lives only in a working tree.

- Do each piece of work on its own branch (`fix/...`, `feature/...`, `cleanup/...`),
  never directly on `main`. Branch from the branch the work builds on.
- When the work is done and `npm run check`, `npm run lint` and `npm test` pass, summarize the changes and ask
  the operator before committing. Then commit and push the branch to `origin`
  with `git push -u origin <branch>`.
- When a branch is complete, run `/code-review` on it, remediate its findings
  (re-running check, lint and test), then open the PR.
- This is a public repository. Playbooks beyond the format examples in
  `playbooks/`, client data and anything from the private fork's backlog never
  come into it. Never push to the original Flightdeck repo, which is someone
  else's.
- Before committing, check the diff for secrets, tokens and client data (names,
  tenant IDs, emails). Use placeholders such as contoso in comments and examples.
- PRs to `main` run `.github/workflows/pr-check.yml` (check, lint, test, smoke, both
  audits; docs-only PRs skip it) and `secret-scan.yml` (gitleaks, every PR). Look at both
  results before saying a PR is ready to merge.
- Leave `npm run smoke` to the PR check where you can: it opens windows on the operator's
  PC while they work. Ask before running it, or anything else that opens the app, locally.
- A change that reaches a tenant (a portal, Graph, Azure, sign-in) is done only when it
  has been tried on a TEST tenant. Until then it is an open P1 in the backlog with a step in
  docs/SIGNED-IN-CHECKLIST.md. While P1 live checks are open, say so before starting a
  new feature and suggest clearing them first; the operator decides.
- A bad release: follow docs/ROLLBACK.md. Pulling a release is outward-facing, so ask first.
- Dependency updates arrive with each public copy; Dependabot runs in the
  private fork, not here.
- After a branch is merged (and its branches deleted), remind the operator to run
  `/clear` before starting the next piece of work. Everything worth keeping is by
  then in git, the backlog and memory, and carrying a finished branch's session into
  the next one costs tokens on every turn. Claude cannot run `/clear` itself.

## Conventions

- Comments explain *why* in full sentences, and the code relies on them heavily
  (gate rules, residency, untrusted-text handling). Keep them accurate when
  changing code, and put a doc comment directly above the method it describes.
- `src/assistant.js` and `src/main.js` are too large. Put new pure logic in a module of its
  own, and when a change works in a self-contained part of either, move that part out
  first: verbatim, in its own commit, with a unit test (as `src/ps-read-only.js` and
  `src/path-rules.js` were). No big rewrite.
- User-facing strings are plain ASCII ("-" not em dashes) in the existing voice.
- Any new agent tool that writes must be added to `WRITING_TOOLS` in
  `src/tool-classes.js` (the one list assistant.js, handoff.js and codex-mcp.js
  share), and gated in `_canUseTool`. A tool that returns outside-written text
  belongs in `UNTRUSTED_SOURCE_TOOLS`. Adding or removing a tool also means updating
  the expected lists in `tests/unit/tool-server.test.js`, which fail on purpose so
  that each agent kind's tool list changes only by decision.
- IPC that changes operator state checks `fromMainWindow(e)`; the popped-out
  assistant renders agent-written text and must not reach those handlers. Only
  controls the popout itself shows stay open to it (see the comment at the top
  of `wireIpc` in `src/main.js`).
- CHANGELOG.md headings are parsed by the app (`src/changelog.js`) and need a real
  version: `## <version>  (<YYYY-MM-DD>)`. Don't add an "Unreleased" section.

## Task tracker (src/tasks.js)

The operator's TASKS.md lives outside the repo and is also written by their own
HTML board and a scheduled job. Every write is a local edit to one task, made
only if the file's hash still matches what was planned on. Agents add or append,
never delete, move, rename or tick a task; only the operator completes one.
Use a scratch TASKS.md when testing, never a real one.
