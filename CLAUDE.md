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
  profile menu run status, console errors). Run it after changing
  `main.js`, either preload (`preload.js`, `no-passkeys-preload.js`) or the renderer.
  Never point it at real data.
- `npm run smoke:signed-in` - drives an already running, signed-in copy (started with
  `--remote-debugging-port=9223`) through real agent turns: a reply, a read with no card,
  a declined approval card, the popout. Needs `SMOKE_TEST_TENANT=1` and a TEST tenant in
  Approve mode; run it after changing the agent turn loop or tool results. Do not click
  the app while it runs.
- `npm run pack` / `npm run dist` - unpacked build / NSIS installer in `dist\` (never publish).
- `npm run release` - publishes the `package.json` version as a release on the private
  repo, which installed copies update from (scripts/release.js). Raise the version and add
  its CHANGELOG section first; it is outward-facing, so ask before running it, and try
  `npm run release -- --dry-run` first.

See DEVELOPMENT.md for setup, debugging, and where the fork's changes live.
docs/DECISIONS.md logs significant design decisions. It may not hold client data.

## Version control

Every change is tracked in git and pushed, so nothing lives only in a working tree.

- Do each piece of work on its own branch (`fix/...`, `feature/...`, `cleanup/...`),
  never directly on `main`. Branch from the branch the work builds on.
- When the work is done and `npm run check`, `npm run lint` and `npm test` pass, summarize the changes and ask
  the operator before committing. Then commit and push the branch to `origin`
  with `git push -u origin <branch>`.
- This is a public repository. Playbooks beyond the format examples in
  `playbooks/`, client data and anything from the private fork's backlog never
  come into it. Never push to the original Flightdeck repo, which is someone
  else's.
- Before committing, check the diff for secrets, tokens and client data (names,
  tenant IDs, emails). Use placeholders such as contoso in comments and examples.
- PRs to `main` run `.github/workflows/pr-check.yml` (check, lint, test, both audits;
  docs-only PRs skip it). Look at its result before saying a PR is ready to merge.

## Conventions

- Comments explain *why* in full sentences, and the code relies on them heavily
  (gate rules, residency, untrusted-text handling). Keep them accurate when
  changing code, and put a doc comment directly above the method it describes.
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
