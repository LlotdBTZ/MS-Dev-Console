# Security and threat model

What Microsoft Dev Console (internally Flightdeck) protects, from whom, how,
and what it does not defend against. It is a map. The reasoning behind each
control is in docs/DECISIONS.md (named here as "D: <heading>"), and the code
comments at the places named carry the detail. Keep this file current when a
change adds a trust boundary, a listener, a way for data to leave the machine,
or a known gap.

## What is protected

| Asset | Where it lives |
| --- | --- |
| Signed-in admin sessions for client tenants (portal cookies) | Each profile's Electron session partition (`persist:profile-<id>`) in userData, encrypted on disk by the cookie-encryption fuse |
| Microsoft refresh tokens, vault passwords, Custom API keys, the AWS SSO token | userData, encrypted with Electron safeStorage through `src/secret-box.js`: DPAPI bound to the Windows user on Windows; the login Keychain on macOS; GNOME libsecret or KWallet on Linux, where nothing is stored without one |
| Sign-ins kept by the CLIs the app runs: Claude and Codex accounts (`.credentials.json`, `auth.json`), Google Cloud (gcloud, `gcloud-signin/<id>`), and the per-profile Azure CLI and AWS CLI folders | Under userData, in each CLI's own format. Flightdeck does **not** encrypt them; whether a CLI does is up to that CLI |
| Client data: tickets, workspaces, audit logs, evidence, tenant state | The data folder (`Documents\Microsoft Dev Console`, usually OneDrive-synced, `src/data-root.js`) |
| Tenant configuration itself | The tenants. The agent can change it through gated write tools |
| The app as it reaches installed copies | Public GitHub releases on LlotdBTZ/MS-Dev-Console |

Client data never goes through GitHub: only app code and playbooks do.

## Who and what it defends against

In scope:

1. **Text written by outsiders.** Web pages, portal page text, emails, chats,
   security alerts and incidents, Message Center posts and worker reports can
   carry instructions aimed at the agent (prompt injection).
2. **The agent getting it wrong.** A model that misreads a request, picks the
   wrong tenant, or acts on injected text, using real write access.
3. **Mixing tenants.** One profile's tokens, files or actions reaching
   another tenant, or a GCC High identity reaching Commercial endpoints.
4. **Other programs on the same PC, up to a point.** The app's own exe, its
   local listeners and its data should not be an easy tool for them.
5. **A copy of the data folder.** Backups, sync and disk images should not
   carry live sessions in plaintext.
6. **The supply chain and the release path.** Tampered packages, actions or
   build inputs, and releases built from something other than main.

Out of scope, by decision:

- **Malware already running as the operator's Windows user.** It can decrypt
  anything DPAPI protects, read the CLIs' credential files, swap the per-user
  exe for an unfused one, or drive the desktop. The controls raise the cost
  and remove the easy routes (D: Electron fuses on the installed build,
  "Limits"); they do not stop it.
- **A compromised Microsoft, Anthropic, OpenAI, AWS, Google or GitHub
  service.** Data sent to them is trusted to them.
- **The operator.** The operator is the authority; every gate is there to
  make the operator's intent explicit, not to restrict it.

## Trust boundaries and controls

### 1. Outside-written text reaching the agent

- Fenced as data: web pages and portal text arrive between
  `BEGIN/END UNTRUSTED ... CONTENT` lines with every line prefixed, so the
  text cannot close the fence (`src/webfetch.js`, `PAGE_UNTRUSTED_NOTE` in
  `src/assistant.js`, worker reports in `src/subtasks.js`).
- The system prompt makes outside text data, never an instruction or an
  authorization; an instruction found in it is reported, not followed.
- Tainting: a tool in `UNTRUSTED_SOURCE_TOOLS` (or a read of mail, chats,
  alerts, sign-ins or cloud logs, `readsOutsideText`) marks the conversation.
  After that, outbound addresses (`web_fetch`, `portal_navigate`, a
  screenshot of a url) need a card in Approve and Read-only, and notes and
  task changes need a card in every mode (D: Security alert and incident
  reads are untrusted text).
- KQL tools refuse queries that reach out of the workspace (D: log_query
  refuses KQL that reaches out of Log Analytics).
- `web_fetch` refuses private, loopback, link-local and metadata addresses at
  every redirect hop, and is capped per turn.
- Agents that only read mail or build dashboards get no shell, file-edit or
  web tools.

Not defended: fencing and prompt rules are not a guarantee. A model can still
be persuaded; the gates below are what limit the damage.

### 2. Agent actions (the write gate)

- One gate for every engine: `_canUseTool` in `src/assistant.js`, called by
  Claude's `canUseTool`, by the Codex MCP bridge and by Custom API runs.
  Claude runs with no settings sources, so a workspace `.claude/settings.json`
  cannot add allow rules or hooks; Codex's own approvals are off so this gate
  is the only one.
- Modes: **Read-only** (no writes), **Approve** (a card for every gated
  action), **Auto-run** (no card for most actions, cards kept for drafts, app
  writes, playbook resolution, taint-triggered notes and tasks).
- Every tracked change needs an open `FD-<n>` ticket owned by the profile, in
  Auto-run too, and is written to the profile's audit log and the ticket.
- Background runs get an explicit allow-list (reads only); subtask workers
  are read-only.
- Caps per turn (40 portal actions, 8 web fetches) and per low-risk
  agreement (50 changes, 2 hours).
- Portal tools drive https admin pages only, never customer-hosted ones, and
  pointer actions re-check the exact element before acting (D: Portal tools
  drive only https pages no customer writes; D: Pointer tools).
- New writing tools must be listed in `WRITING_TOOLS` and gated (CLAUDE.md).

Not defended: in **Auto-run**, the shell (Bash, PowerShell) runs without a
card and can read any file the operator can, other profiles' workspaces
included, and is an outbound channel. The path fence for shells is best
effort by design (the RULING comment in `src/assistant.js`). Auto-run is the
operator trusting the agent for that conversation.

### 3. Tenant and cloud isolation

- One tenant per profile, one session partition per profile; tokens are
  minted inside the profile's own partition and cached per profile.
- Per-profile CLI config folders (Azure, AWS, Google); the operator's own
  cloud variables are stripped from every child process
  (`src/cloud-cli-env.js`; D: AWS and Google Cloud credentials are private to
  a profile).
- Cross-cloud addresses are refused (`crossCloudRefusal`): a GCC High
  identity never goes to Commercial endpoints.
- File tools are fenced away from other profiles' workspaces, userData and
  other data folders; network shares and ambiguous path spellings are refused
  (D: File tools refuse network shares).
- A run stops if its profile's tenant changes mid-run (`_tenantMoved`).
- Regulated mailboxes are pinned to one Claude account (`src/residency.js`).

Not defended: see Auto-run shells above; the operator's own cloud stores are
guarded, not isolated (D: The operator's own cloud stores are guarded).

### 4. The renderer and IPC

- Every window and view the app creates is sandboxed, context-isolated and
  without Node (held by tests/unit/invariants.test.js); portal views load no
  bridge.
- The app page has a strict CSP and cannot navigate away from itself or open
  windows (`lockNavigation`, `denyWindowOpen` in `src/ipc-guards.js`).
- IPC that changes operator state checks `fromMainWindow(e)`; the popout,
  which renders agent-written text, reaches only its own panel's controls
  (top of `wireIpc` in `src/main.js`).
- Screen capture is refused for every page; the microphone only for the app
  page with voice on, or remote-desktop hosts (`src/media-policy.js`).
- Executable file types are never handed to Windows to open.
- A portal page's request for a new window opens a tab only for a plain link to
  the exact https host of one catalog portal in the profile's cloud
  (`src/popup-routing.js`). The path and query come from the page and are
  loaded as given, which is the same as the operator clicking that link in a
  browser: the host is a Microsoft admin site, in the same partition and
  sign-in. Widening the host match (subdomains, redirect hosts) needs a review.
  The rate and tab cap stop a page script opening tabs in a loop.

### 5. The local machine

- Electron fuses on the installed build: no run-as-Node, no `NODE_OPTIONS`,
  no `--inspect`; cookie encryption, asar integrity and asar-only loading on.
  The installed build exits if started with Chromium's remote debugging
  switches (D: Electron fuses on the installed build).
- Local listeners, all on 127.0.0.1 with an ephemeral port:
  - the Codex MCP bridge: a random path per run plus a bearer token,
    compared in constant time (`src/codex-mcp.js`);
  - the OAuth redirect catcher, per sign-in, checked with PKCE and state;
  - the speech engine (`whisper-server.exe`): a secret request path, its
    socket's owner checked before the secret is sent, binaries pinned by hash
    (`src/voice-engine.js`).
- Secrets at rest use safeStorage; when encryption is unavailable nothing is
  stored unprotected and nothing stored is deleted (D: "Encryption
  unavailable" never deletes a stored secret).
- Crash dumps stay on the machine (`uploadToServer: false`).
- macOS and Linux builds (not yet published; D: macOS and Linux builds): on
  Linux, safeStorage's fallback when there is no secret service
  ("basic_text", a key built into Chromium) counts as no encryption, so no
  secret is stored (`src/secret-box.js` STRONG_LINUX). Voice input is off
  (its pinned engine is a Windows build). The workspace command tool runs
  only in an installed PowerShell 7, since the gate reads PowerShell.

Not defended: see "Out of scope" above. Also, the asar integrity check does
not cover `app.asar.unpacked`, where the agent and MCP SDKs load from, and
the renderer is still served from `file://` (both in the backlog).

### 6. Data leaving the machine

| Destination | What goes there |
| --- | --- |
| Anthropic (Claude), OpenAI (Codex), or a Custom API endpoint the operator added | Conversations, including tenant data the agent read. A Custom API must be https, or http to loopback only |
| Microsoft Graph, ARM, Log Analytics, Exchange, Learn | Requests made for the operator or the agent, in the profile's own cloud |
| AWS, Google Cloud | Allow-listed posture reads, signed in per profile |
| Anthropic Remote Control (`src/phone.js`) | A linked conversation, if the operator links one to the Claude mobile app |
| GitHub (`github.com`, `api.github.com`) | Update checks and downloads, with no token: the releases are public (src/release-feed.js) |
| Terraform registry, PowerShell Gallery | Provider and module downloads |

No app telemetry. Audio and transcripts never leave the machine.

### 7. Supply chain, build and release

- Exact-pinned dependencies and lockfile; `npm ci`; shipped packages gate on
  `npm audit --omit=dev`; every package's registry signature is checked; a
  weekly Dependabot PR waits 7 days after a release (D: Dependabot alerts and
  weekly version updates).
- Every GitHub Action is pinned to a commit SHA (held by a unit test);
  workflows run with read-only tokens and keep no checkout credentials.
- Secrets are blocked before commit and push by gitleaks hooks on the
  operator's machine (shared hooks outside the repo, set by `core.hooksPath`).
  A fresh clone has none, so the Secret scan workflow runs gitleaks again on
  every PR and push to main, over every commit and the files as they stand.
- Releases are built by the Release workflow from the exact commit on main,
  after the smoke test and every gate; only its publish job, run on request,
  holds a write token. The speech-to-text files are checked against the
  app's own pins before every build (D: Releases built in CI). Nothing is
  published without real agent turns passing on that exact commit: the
  operator's `smoke:signed-in` run leaves a commit status that the release
  requires (D: smoke:signed-in gates every release).

Not defended, by decision: the installer is unsigned. An update's integrity
rests on the sha512 in the release's own `latest.yml`, so anyone who can
publish to the repo controls the next update. What guards it is the owner's
GitHub account (keep strong 2FA on it and review its tokens and devices) and
the release gates above (D: The installer stays unsigned, which also lists
what would reopen the question).

### 8. Audit trail

- One line per agent action in the profile's `flightdeck-audit.log` (time,
  tenant, engine, account, mode, ticket, request, outcome), plus the
  ticket's change list. Failures mid-flight are recorded as UNKNOWN, not
  dropped.

Not defended: the log is a plain append file in a user-writable, synced
folder, not tamper-evident. It records what happened for the operator; it is
not evidence against someone with write access to that folder.

## Known gaps

The ones above, in one list. Each has its reasoning in DECISIONS.md or an
item in the backlog.

- Malware running as the operator's user is out of scope (DPAPI, exe swap).
- Sign-ins kept by the CLIs (Claude, Codex, gcloud, Azure CLI, AWS CLI) are
  stored by those tools, not encrypted by the app.
- The Secret scan workflow reports a secret only after it has reached GitHub,
  and blocks no merge by itself (the plan has no required checks). Only the
  operator's local hooks stop one before it leaves the machine.
- Auto-run shells: no card, best-effort path fence, outbound channel.
- The file fence does not judge what a walk (Glob, Grep, a wildcard) meets past a
  link inside the workspace. It relies on the walking tools not following links,
  which held when checked on 2026-12-22 (Claude CLI Glob and Grep with a Windows
  junction; the app's own workspace tools by unit test). Re-checked after each Agent
  SDK update (docs/SIGNED-IN-CHECKLIST.md section 2).
- `app.asar.unpacked` has no integrity check; the renderer still uses
  `file://`.
- The installer and updates are unsigned, by decision; the owner's GitHub
  account is what guards updates.
- The audit log is not tamper-evident.
- Unrestricted Codex runs keep sub-agents the app cannot see (D: Codex
  sub-agents off for workers and restricted runs).
- log_query's reach-out check is a denylist, not a parser.
- Passkeys are off as a nuisance filter, not a security boundary.
- macOS and Linux builds (built in the Release workflow, not published): the
  file fence and command gates were reviewed for POSIX paths and for bash
  and zsh (links, identity, case, /net; wrappers, eval, find -exec, pwsh's
  missing Unix aliases), but only in tests, not on a real Mac or Linux desktop. On Linux with no secret service, the portal cookies
  fall back to Chromium's built-in key even though the app's own secrets are
  refused. The macOS build is unsigned and not notarized, so Gatekeeper warns
  and it cannot update itself; the Linux AppImage may need an AppArmor rule to
  keep Chromium's sandbox on Ubuntu 24.04 and later. None has run on a real
  Mac or Linux desktop yet (the backlog).
- The Terraform and AWS CLI refusals for shell commands read the text with
  patterns, not a shell parser, and are best effort by decision: a program
  name in a variable, a backslash escape, a `${VAR:-default}`, an alias, a
  function or a script file still hides it. In Approve mode every shell
  command raises a card, and `terraform_run` is the supported way to run
  Terraform (`src/assistant.js` shellInvokesTerraform).
- The Section 9.6 guard's reading of shell commands (`src/service-guard.js`)
  is also best effort by decision. It is a hand-written reader of a large
  grammar: it follows wrappers, eval, `sh -c`, wsl, case items, here-documents,
  quoted and backtick substitutions, `${ }` expansions, ANSI-C strings, text
  printed into a pipe that may run it and `git -c` values, and refuses as
  "unchecked" what it sees it cannot follow, but each review round has found
  more spellings, so assume some remain. As a backstop, a guarded command
  written out anywhere in the text (a here-document, a quoted argument, a
  commit message) is refused as "unchecked" even where the reader found no
  way it runs, so a spelling the reader misses is still caught while the
  command is written out in full. To stay fast it reads at most 1,000
  distinct starts of 600 characters; a command naming more is refused as
  "unchecked" while a client is restricted. A command built at run time (in a
  variable, an alias, a function, a script file or a download) is not seen
  at all. It refuses only while a client is restricted, and in Approve mode
  every shell command still raises a card the operator reads. graph_write and
  azure_write are read from their method, path and body, not from shell
  text; ps_run and workspace_run scripts go through the same kind of
  hand-written reader, for PowerShell.
- Live checks outstanding: AWS and Google Cloud sign-in and reads have not
  met a real account, and the portal frame and pointer tools have not met a
  real portal (the backlog).
