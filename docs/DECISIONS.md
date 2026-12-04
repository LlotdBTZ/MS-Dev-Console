# Design decisions

Significant design and architecture decisions, newest first. Each entry says
what was decided, what else was considered, and why. The code comments at the
places named carry the detail.

## 2026-12-04 - Ground answers in Microsoft Learn by rule, not by loading plugins

**Decision.** Agents do not load the operator's Claude Code plugins. Instead,
every engine block whose profile holds a Microsoft Learn tool carries one
documentation rule (`_docsRule` in `src/assistant.js`): look up a Microsoft fact
in Learn before stating it, give the Learn URL in the reply, and say an answer
is from memory and unverified when Learn does not cover it. It also names Learn's
code-sample search for PowerShell, Graph, Bicep and SDK code.
`tests/unit/docs-rule.test.js` holds the rule in place per engine and kind.

**Alternatives considered.** Loading the `microsoft-docs` and `azure` plugins
through the SDK, and a panel listing the operator's plugins in the Assistant tab.

**Rationale.** The problem was agents answering from memory until asked whether
they had checked the documentation. The `microsoft-docs` plugin's tool server is
the same `learn.microsoft.com/api/mcp` server every agent already has; what was
missing was an instruction saying when to use it, since the old line said only
which tool to try first. The `azure` plugin starts `@azure/mcp@latest` through
`npx` (an unpinned download at every start), signs in as the operator's own
Azure identity rather than the profile's tenant (getting around the per-profile
`az` sign-in and government-cloud residency), and ships hooks that run shell
commands. Loading plugins at all would mean turning filesystem settings sources
back on, which were removed because a workspace settings file could give itself
permission rules and hooks (see the comment on `settingSources` in
`_runOptions`). A plugin list in the Assistant tab would always be empty for
the same reason. Existing conversations keep the instructions they started
with, so the rule reaches new conversations only.

## 2026-12-02 - A PR check on GitHub Actions after all: Windows, no build, no secrets

**Decision.** `.github/workflows/pr-check.yml` runs `npm run check`, `lint`,
`test`, `npm audit --omit=dev --audit-level=high` and `npm audit signatures` on
each pull request to `main`, on `windows-latest`. It builds and publishes
nothing, has a read-only token and no secrets, uses `pull_request` (not
`pull_request_target`), pins actions to commit SHAs, skips the Electron
download and skips PRs that change only Markdown or `docs/`. This revises the
"No GitHub Actions" part of the release-gate entry below, at the operator's
request; releases still run locally through `npm run release`.

**Alternatives considered.** A Linux runner (half the minutes, but the unit
tests assume Windows path rules - `C:\` and UNC paths through Node's `path` -
and would fail there for reasons that are not bugs). Building the installer in
CI (paid minutes for something only a release needs). Running `npm run smoke`
(it needs a desktop session).

**Rationale.** A second, independent run of the same gates on every PR, which
catches a check skipped locally, at roughly a few Windows minutes per run. Windows
minutes count double against a private repo's included minutes, which is why
the job builds nothing and docs-only changes skip it.

## 2026-12-02 - Codex sub-agents off for workers and restricted runs; the binary itself is the test

**Decision.** With `@openai/codex-sdk` 0.173.0, subtask workers and restricted
main-assistant runs (read mode, background, the Mailboxes, Ticket and Dashboard
agents) run with `agents.enabled=false`, so Codex offers them none of its
`collaboration.*` tools (`spawn_agent` and five more). Workers get it through
`CODEX_WORKER_AGENTS` in `src/subtasks.js`; restricted runs through
`_codexConfig(mcp, restricted)`, where `_codexRestricted()` is the one rule the
sandbox setting also uses. Unrestricted runs keep sub-agents.
`tests/unit/codex-worker-tools.test.js` renders the prompt with
`codex debug prompt-input` (no model call, throwaway `CODEX_HOME`) and checks the
offered tools against allowlists built from the app's own config methods.

**Alternatives considered.** Holding the SDK at 0.154.0 (it stays behind on
fixes, and the flags would drift again at the next bump). Turning sub-agents off
for every run (unrestricted runs have had them since 0.154.0, where
`multi_agent` was on by default, and nothing showed harm). Checking tool names
by hand before each bump (missed the moment the flag was deprecated).

**Rationale.** 0.173.0 deprecated `multi_agent`, so the flag that kept workers
from spawning agents stopped working without any error. Flightdeck neither
shows, counts nor stops those agents, and nothing confirms they keep the
parent's read-only sandbox and network setting, so where the limits are the
point of the run they are removed. The test asks the shipped binary rather
than reading docs, includes a control run that must show the shell (so an empty
listing fails), and costs under a second. The restricted-run change came from
the automated security review of the worker fix (PR #115 -> PR #116).

## 2026-12-02 - Releases gate on shipped-package advisories and npm signatures, not build-tool advisories

**Decision.** `npm run release` (`scripts/release.js`) runs `npm run lint`,
`npm audit --omit=dev --audit-level=high` and `npm audit signatures` before the
build, and stops on any failure. Build-tool advisories are fixed on a branch
(electron-builder 26.0.12 -> 26.18.0, 16 advisories -> 7) and tracked in
the backlog. The `tar` 7.x advisories left are not forced away with an npm override.
No GitHub Actions. `gh repo set-default` points this clone at the fork.

**Alternatives considered.** A full `npm audit` gate (it would block every
release until electron-builder accepts tar 8). Overriding `tar` to 8.x (a major,
ESM-first version under a builder that declares `^7` and is not tested with
it). A GitHub Actions pipeline (paid Windows minutes on a private repo, for
checks the local hooks and release script already run).

**Rationale.** About 10 s against a build of minutes. Secrets were already
covered by the shared gitleaks pre-commit and pre-push hooks. What ships in the
installer is gated; build tools are checked by signature, since a tampered
builder could alter the installer it writes. The one place the Windows build
uses `tar` extracts a 7-Zip archive whose SHA-256 is pinned in app-builder-lib
and checked first. A 26.18.0 build of 3.7.37 had byte-identical app files to
the 26.0.12 build. `gh` resolved bare commands to the public upstream, which
CLAUDE.md forbids touching; `release.js` always names the repo, so it was safe,
but a bare `gh pr create` was not.

## 2026-12-02 - Vault availability: a kept flag filled asynchronously, checked in the UI

**Decision.** `Vault` keeps a plain boolean `available`, false until
`checkAvailable()` asks the secret box (`src/secret-box.js`) once at startup;
main pushes the state again when the answer changes (`src/main.js`, beside
`vault.onUnreadable`). `serializeState` reads `vault?.available === true`.
A smoke check opens New profile and requires the "unavailable on this PC" note
to be empty and the sign-in email and password fields enabled. Shipped in 3.7.36.

**Alternatives considered.** Making the state push await the box (every push
is synchronous and called from nearly every listener, so one async read would
ripple through all of them). A separate IPC call the dialog makes when it
opens (a second way to learn one fact, and the dialog would open with the
fields in the wrong state until it answered). Re-checking on a timer (the
answer does not change while the app runs; secret-box already keeps a true
answer for that reason).

**Rationale.** The 3.7.29 async move removed the sync `available` getter, and
the one read of it in main.js turned into `undefined`, so every PC showed saved
sign-in as unavailable for seven releases. Nothing failed loudly: lint does not
know class shapes, unit tests covered the vault but not what main read from it,
and the smoke run never opened the dialog. The flag keeps the push synchronous,
and the false-until-checked start only affects the first moment after launch.
The smoke check is the part that would have caught it, so it tests the screen,
not the property. Type checking main.js against vault.js would have too (the backlog,
raised to P2).

**Amended in 3.7.37.** A code review found the single startup check too
strict: the box keeps only a "yes", because a "no" may mean Windows encryption
was not ready yet, and a "no" kept by the vault lasted until a restart. So
`serializeState` now reads `vault.availableForScreen()`, which answers from the
flag at once and, while it is false, starts a fresh check at most every
`Vault.RECHECK_MS` (5 s), one at a time; `vault.onAvailableChange` pushes the
state when the answer changes. This is a re-check driven by pushes the app
already makes, not a timer, and a "yes" is still never re-asked. The dialog
also redraws its sign-in fields on every push while open (`renderVaultFields`),
so an answer that arrives after it opened is shown.

## 2026-11-30 - Passkeys off app-wide, through a preload that exposes nothing

**Decision.** Passkeys (WebAuthn) are off in every session the app creates.
`src/no-passkeys-preload.js`, registered as a frame preload on each session in
`applyNoPasskeys` (`src/main.js`, beside the microphone policy), runs one
function in the page's own world before its scripts: it deletes
`PublicKeyCredential` and makes `navigator.credentials.get/create` refuse any
request carrying `publicKey` with NotAllowedError, passing every other
credential request through. `WebAuth` is added to the existing
`disable-blink-features` switch, which hides `PublicKeyCredential` in iframes
the frame preload does not run in. Shipped in 3.7.35.

**Alternatives considered.** The Blink switch alone (a test showed a direct
`get({ publicKey })` still reached Windows; it only hides the interface).
`app.configureWebAuthn` and the `select-webauthn-*` events (macOS only). A CDP
virtual-authenticator environment on each portal view (a debugger attached to
every tab, at odds with DevTools and the smoke runs). Injecting a script after
navigation (runs after the page's own scripts, so too late). A per-profile
switch (not needed: the operator never signs in with a passkey).

**Rationale.** Microsoft's sign-in page started a passkey request whenever a
portal tab reloaded onto it, and Windows put its dialog over the app at every
start. Removing the interface makes the page offer other ways to sign in, and
refusing the call covers a page that asks without checking. Portal views loaded
no preload before this, and the rule that portal pages reach no IPC rests on
that; this preload never touches `ipcRenderer` and exposes nothing, so the rule
now reads "no preload with a bridge" (ipc-guards.js, mailbox-ipc.js,
voice-ipc.js). It is a nuisance filter, not a security boundary: a page can put
the originals back, which only brings its own prompt back.

## 2026-11-30 - Suggested next message: the SDK's own, held open for, never sent

**Decision.** The composer shows the Claude Agent SDK's `prompt_suggestion`
(`options.promptSuggestions`) as its placeholder after a foreground Claude
turn; Tab or Right arrow puts it in the box, and only the operator sends it.
Because the bundled CLI writes the suggestion only while its input is still
open after the result, every Claude turn now sends its message as a stream and
keeps it open until the suggestion arrives, for at most `SUGGESTION_WAIT_MS`
(3 s), closing at once for background runs and failed turns and always in
`finally`. The suggestion rides out on the done event, is kept to one line of
at most 200 characters (`src/prompt-suggestion.js`), and is not mirrored to
the phone.

**Alternatives considered.** A separate model call after each turn to write
the suggestion (works for every engine, but costs a request each turn where
the SDK's rides on the turn's prompt cache). Sending done first and the
suggestion as a later event (no wait, but done is deliberately sent only after
the profile is released, and a late event would need its own ordering rules).
Enter on an empty box sending the suggestion, as a shortcut. A 5 s wait.

**Rationale.** The first signed-in smoke run showed no suggestion on any turn;
a probe outside the app found the CLI exits as soon as a one-shot prompt's
turn ends, and sends one 0.8-2.1 s after the result when the input stays open,
including on a resumed session in a new process. 5 s was felt on every turn
the engine chose not to suggest, so the operator cut it to 3 s, which still
clears the slowest arrival measured. The suggestion is written from a
conversation that holds outside text (mail, logs, pages), so it is treated as
untrusted: it never sends itself, and once sent it meets every gate typed
words do.

## 2026-11-30 - File tools refuse network shares; ambiguous path spellings fail closed

**Decision.** The path guard (`_touchesTicketRepo` in `src/assistant.js`) never
resolves a path on another computer's share (`remoteUnc`). It judges the path as
a string instead: under a protected root it gets that root's refusal, under the
profile workspace or an added folder it is allowed, and anywhere else a file tool
is refused it. A shell token naming a plain share is let through unresolved. A
spelling whose real host its text does not settle (`uncAmbiguous`) is refused for
every tool, the shell included: any `\\.\` or `\\?\` path left after
`mapLocalUnc`, three or more leading separators, or a segment after the host that
is only dots and spaces or ends in a dot or space. The one exception is a shell
token that is exactly a named pipe (`NAMED_PIPE`). The menus' "Open in browser"
items pass only http and https (`openWebLink` in `src/main.js`).

**Alternatives considered.** Card every Read of a share instead of refusing it.
List the spellings that reach a share and refuse only those (shipped in #96, and
bypassed twice). Normalise each path the way Windows does and judge the result.
Let every ambiguous shell token through, as for plain shares (#97's first commit).

**Rationale.** Resolving `\\host\share\x` is itself the harm: realpath opens an
SMB connection from this process, and Windows offers the operator's NTLM sign-in
to that host. Read, Glob, Grep and LS run with no card in every mode, so one path
planted in a mail was enough. Windows rewrites `\\.\` paths before opening them
(`..` across the device name, trailing dots and spaces), so a list of bad
spellings stays one spelling behind, and copying Windows' normalisation exactly
is the same bet. `mapLocalUnc` already turns every legitimate form into a drive
path or a plain share, so refusing the rest costs nothing ordinary. The shell
gets the same rule because a dot-segment spelling of a local path can name the
ticket repo, which the shell's best-effort check used to catch by resolving it.
Named pipes are the one device path a command has an ordinary use for. Found by
the security review's follow-ups and two automated reviews of #95 and #96.

## 2026-11-30 - Portal tools drive only https pages no customer writes, and show outside addresses on a card

**Decision.** The agent's portal tools (portal_navigate, snapshot, click, type,
scroll, and portal_screenshot's url) act only on what `isDrivableUrl`
(`src/capture.js`) takes: https, a Microsoft admin host (`ADMIN_HOST`), and not a
host whose pages a customer writes (`CUSTOMER_HOST`: `*.cloudapp.azure.com`,
`*.azure-api.net/.us`, now shared with favorites). On top of that,
portal_navigate and a portal_screenshot given a url follow web_fetch's address
card in Approve and Read-only mode: a card with the full address once the
conversation has read outside text (`UNTRUSTED_SOURCE_TOOLS`) or when the address
has a query string. On the exact host of one of this cloud's catalog portals
(`isCatalogPortalHost`, `src/portals.js`) only both together raise it. Auto-run and
background runs are unchanged.

**Alternatives considered.** Gate every portal_navigate on a card (too many cards
for page-by-page navigation). Exempt every host under a catalog host, or the whole
cloud's hosts including sign-in. Allow only catalog hosts and drop the wider
`ADMIN_HOST` list (breaks tenant SharePoint and other admin pages the agent drives).

**Rationale.** Found in a whole-repo security review: `isAdminHost` read only the
host, so an address planted in a mail could have portal_navigate, with no card,
send tenant data in a query string to an attacker's Azure VM and then drive the
attacker's page, and a `file://<admin-host>/` address is a UNC path that leaks
the operator's NTLM sign-in. Favorites already knew these hosts were
customer-written. The catalog exemption keeps hash-route navigation in Azure,
Entra and Intune free, since an address there reaches only Microsoft. It is
exact-host only and leaves out the sign-in host, because an authorize URL hands
its `state` value to whatever `redirect_uri` an attacker's app names. Known cost:
deep links with a query string (Defender's `?tid=`) are carded after the
conversation reads outside text.

## 2026-11-30 - "Encryption unavailable" never deletes a stored secret

**Decision.** `src/secret-box.js` tells two decrypt failures apart: the PC
cannot decrypt right now (`isUnavailable`, error code
`SECRET_STORAGE_UNAVAILABLE`), and this secret will never decrypt. Only the
second may drop or flag a secret. On the first, a Microsoft refresh token stays
in the token file and the refresh fails as a transient `storage-unavailable`
error, with no sign-in window. The vault's "password unreadable" check does not
remember the answer and asks again. `decrypt` asks `available()` first, which also
initializes the encryptor before the startup decrypts. Quit waits up to 2 seconds
for a refresh token that is still being encrypted (`flushPersisted`).

**Alternatives considered.** Drop any token that fails to decrypt, as 3.7.29 did.
Retry the decrypt in a loop. Decrypt every token at load to find bad ones early.

**Rationale.** Found in the 3.7.31 code review: a slow encryptor at startup could
delete every saved sign-in for good, against the refresh path's rule that a
transient failure must not discard a good credential. Keeping a token that might
be readable costs nothing, and the next refresh tries it again. Decrypting all
tokens at load would put them back in memory, which 3.7.29 avoided on purpose.
Known limit: an entry that will never decrypt still counts as a held sign-in
until a refresh tries it (comment in `src/graph-auth.js`).

## 2026-11-30 - safeStorage through its async API; refresh tokens held encrypted

**Decision.** Electron 46 removes the sync `safeStorage` methods, so every secret
at rest now goes through `src/secret-box.js`, which uses only
`isAsyncEncryptionAvailable`, `encryptStringAsync` and `decryptStringAsync`.
Nothing on disk changes: data the sync methods wrote reads back through the async
one (checked on a real Electron 45.3.4 run), and a secret Electron flags with
`shouldReEncrypt` is stored again under the new key.
- Saved passwords (`src/vault.js`) and Custom API keys (`src/main.js`) are still
  decrypted on each use and never kept. Saving a password, or a key, is awaited
  where it used to happen synchronously, and a save that finishes after a later
  save or clear of the same profile is dropped.
- Microsoft refresh tokens (`src/graph-auth.js`) are now held in memory ENCRYPTED,
  as the file holds them, and decrypted when a refresh needs one. Before, the
  whole file was decrypted at startup. Holding ciphertext keeps every caller that
  only asks which connections have a token (the sign-out latch, clear,
  followSession) synchronous and unchanged. A new token is encrypted before it is
  written, and is not written if the connection was cleared meanwhile.

**Alternatives considered.**
- Decrypt the token file at startup and await it before anything signs in: one
  promise to wait on, but every sync caller of the token map would have had to
  wait too, or see an empty map and sign in interactively.
- Keep decrypted passwords and keys in memory to keep their callers sync: more
  plaintext held for the whole session, which the vault was written to avoid.

**Rationale.** The smallest change that leaves no sync call for Electron 46 and
keeps each secret's exposure the same or lower (refresh tokens are now decrypted
only when used). The new gaps an async encrypt opens, a slow encrypt landing
after a later change, are closed by checks and pinned by
`tests/unit/secret-box.test.js`.

## 2026-11-30 - Every launch opens on the Dashboard

**Decision.** Startup used to clear the view flags and land on the last cloud
used, so the app usually opened on GCC High. 3.7.28 opens it on the Dashboard
every time (the startup block in `src/main.js`, after the data folder is
settled, because a first launch creates the Dashboard profile and workspace).
Choosing a cloud from the rail still opens that cloud's last profile.

**Alternatives considered.**
- Remember the last view, Dashboard or cloud, across restarts: the operator
  asked for a fixed starting point, and restoring a tenant view at launch is
  what put a GCC High session on screen first.
- A setting for the launch view: no need for a second choice yet.

**Rationale.** The Dashboard holds no tenant sign-in, so starting there opens
no tenant session until the operator picks one, and it is the operator's
overview of the day.

## 2026-11-25 - Working across tenants: show background runs, keep one tenant per profile

**Decision.** The operator wanted to leave a Sentinel sweep running in one
tenant and work in another without the assistant carrying a conversation
across. The app already allowed that: each profile is bound to one tenant with
its own session partition, conversation and workspace; runs are tracked per
profile and keep going when another profile is on screen; and a profile whose
sign-in lands in another tenant has its run stopped and its replay cut. What
was missing was any sign of a background run outside its own profile, so a
run in Approve mode sat at its card unnoticed. 3.7.26 adds `profileRunStatus`
(src/renderer/assistant-panel.js): the profile menu says, for each profile not
on screen, whether its assistant is working, waiting for approval, finished
or stopped, and the profile chip lights for a waiting card or an unseen end.
It is derived in the window from the busy, card and attention state the
assistant button already used; main and the turn loop are unchanged.

**Alternatives considered.**
- Several tenants signed in within one profile (an MSP account, Lighthouse):
  removes the profile-tenant binding that the drift guards, file-path guards
  and frame rebuilds rest on.
- One conversation working across tenants: refused by design; a read-only,
  fleet-drift-style report would be the safe form if it is ever wanted.
- Two profiles on screen at once: UI and memory cost for a problem that was
  about noticing, not seeing.
- Windows notifications: left as an optional follow-up (the backlog).

**Rationale.** The isolation was already right; only the visibility was
missing. Fixing that in the renderer, from state the window already holds,
adds no path between tenants.

## 2026-11-25 - Sentinel triage v6 trades per-incident reads for batch reads, keeping every gate

**Decision.** The Sentinel playbook v6 (3.7.25), written by the operator from
real runs and copied into the repo from the installed app's Playbooks folder,
changes how a sweep reads, not what it may write:
- The check counts the open queue from the `SecurityIncident` table in KQL
  instead of paging the incidents API, whose full descriptions made a long
  backlog too large to read. The API is still the source when the oldest open
  incident is near the retention limit or the count must be exact, and the
  run says which source a count came from.
- Triage starts with two batch queries over the whole scope (alerts and
  entities, and how each rule's incidents were closed before) and sends
  independent reads in the same turn.
- Before a batch of closes, one list call supplies every incident's etag in
  place of a GET per incident. The etag makes a write against a changed
  incident fail; a refused write is read again and shown, never retried blind.
- When an incident only gained more alerts from the same rule on the same
  entities, it goes back for re-approval as a one-line delta with the revised
  comment, not the full proposal. Still-active incidents are closed last.
- After a sweep, tenant-state.md records known-good patterns verified against
  raw data (which workspace holds which tables, VPN and egress addresses,
  admin accounts, management agents), each marked observed or client-confirmed.

**Alternatives considered.**
- Keep a GET per incident before each close: slower on a dozen closes and adds
  nothing the etag check does not already enforce.
- Count only from the API: correct to the minute but unreadable for a large
  backlog, which is when the count matters most.
- Rediscover the tenant's patterns each run: the main cost of v5 sweeps.

**Rationale.** The time in a v5 sweep went on serial one-off queries and on
rediscovering what earlier runs had already established. v6 removes that
without relaxing a gate: evidence is still read in the run, empty results are
still proved, every write still needs approval and a current etag, and a
ledger pattern says what to verify, never what to conclude. The ledger lives
in the profile's workspace, outside the repo, so client details stay local.

## 2026-11-20 - In Auto-run, a quoted chat approval gates Sentinel triage writes

**Decision.** The Sentinel playbook (v5, 3.7.24) says that in a profile running in
Auto-run, where azure_write shows no card, each write (close, status or owner
change, comment, automation rule) needs the operator's chat approval of that
exact change for that exact incident, quoted on the sweep ticket before the
write. A general "go ahead" or approval of Part B does not count. The same
release lets tenant-state.md keep a dated, approximate noise rate for a
known-noisy rule, because that rate is the evidence for tuning it; queue counts
and incident numbers stay out. Both came from a real v4 run in Auto-run, which
closed correctly but left no record of the approval and wrote such a rate.

**Alternatives considered.**
- Force a card for Sentinel writes even in Auto-run: an app change to the gate
  in `_canUseTool` for one playbook's writes, and it overrides a mode the
  operator chose per profile. Switching that profile to Approve remains the
  operator's call (the backlog).
- Keep counts out of the ledger entirely: the next sweep would have no
  baseline for whether a noisy rule got better or worse.

**Rationale.** The playbook cannot add a card, but it can make the approval
explicit and auditable. The ticket quote turns "the operator approved" into
evidence a reviewer can check.

## 2026-11-20 - One Sentinel playbook: a read-only check, then triage on request

**Decision.** The operator's own "Sentinel alert check (signed-in tenant)"
playbook was merged into the built-in `sentinel-incident-triage` (v3, 3.7.22,
retitled "Sentinel alert check and incident triage"). Part A is the check: tenant,
workspaces, open incidents, recent alerts, alerts not in any incident, and
whether data is still arriving. It makes no writes and stops with no ticket when
nothing needs work. Part B, the existing triage, runs only when the operator says
to go on, and opens the sweep ticket only then. The id is unchanged, so installed
copies update in place; the operator deleted their copy of the check.

**Alternatives considered.**
- Keep two playbooks pointing at each other: a cleaner read-only routine, but the
  same discovery and incident-list steps written twice, and the check nearly
  always led into the sweep.
- Make the check a suite member before the sweep: suites run members in order
  without a decision point between them.

**Rationale.** The sweep already allowed a Reader-only pass that only proposes,
so a check-first playbook with an explicit stop matches it. The stop and the
per-write approval cards keep the read-only use safe.

## 2026-11-19 - Suite steps are listed inside their suite

**Decision.** A suite can declare `owns-members: true`. A playbook is a suite
step when every suite listing it owns its members (`suiteSteps` in
`src/playbooks.js`); the Playbook Center leaves steps out of the categories, with
a note saying where they went. A search still finds them, and a per-viewer "Show
suite steps" switch lists them again. Only the GCC High greenfield suite owned its
members (its 28 `gcch-*` playbooks, not in this public copy); the suite went to version 5 to ship the field.
Released in 3.7.20. Since 3.7.21 the assistant's Playbooks popover follows the
same rule and switch (`renderPlaybookList` in `src/renderer/assistant-panel.js`),
where picking a lone step would otherwise run one step of a build out of order.

**Alternatives considered.**
- Hide playbooks by the `gcch-` id prefix: no file changes, but a naming
  convention would silently decide what the Library shows.
- Hide any playbook that is a member of a suite: almost every playbook is in one
  (break-glass admins is in five), so the Library would have emptied.
- A field on each of the 28 playbooks: 28 version bumps and update cards for one
  fact that belongs to the suite.

**Rationale.** Whether a playbook is a standalone pick or a step of one program is
the suite's knowledge, so the suite says it. A playbook any non-owning suite also
lists stays in the Library, which keeps shared work findable.

## 2026-11-19 - Playbook Center sections start closed; rows are compact

**Decision.** The Library's suites and categories are collapsible and start
closed, with a count and the first few titles; which are open is remembered per
viewer (localStorage). A search or phase chip opens every section with a match.
Rows show title and chips on one line and a one-line summary, unclipped while a
search is active. Released in 3.7.20 (`renderPlaybookLibrary` in
`src/renderer/app.js`).

**Alternatives considered.**
- Keep full summaries always (an earlier CSS comment said never truncate them):
  only about six of 88 playbooks fit on a screen.
- A two-pane layout with a category sidebar, or pinned and recent playbooks: kept
  as ideas in the backlog.

**Rationale.** Summaries matter most when comparing a few candidates, which is
what a search produces, so that is where they show in full. Browsing needs to see
the shape of the catalog first.

## 2026-11-19 - A failed Terraform apply is recorded as an unknown outcome

**Decision.** `terraform_run` records a failure with Terraform's exit code as its
status, and a timeout as "timed out after N min and was stopped". A failed or
timed-out `apply` is recorded on the audit line and its ticket as UNKNOWN, and the
agent is told to run a plan before applying again. Every other action (init, fmt,
validate, plan) stays a plain FAILED, as does an apply whose executable was not
found. Released in 3.7.19 (`Assistant.terraformOutcome` in `src/assistant.js`).

**Alternatives considered.**
- Keep "FAILED 0": it named no cause, and on an apply it told the operator nothing
  changed when Terraform applies resources one at a time and may have changed some.
- Parse Terraform's output to list what was applied: more precise, but brittle
  across Terraform versions; a plan answers the same question reliably.
- Treat every failed action as unknown: init, fmt, validate and plan change nothing
  in the tenant, so that would raise false alarms.

**Rationale.** It follows the rule already used for a Graph or ARM write that threw
mid-flight (`_writeThrew`): an outcome that may have reached the tenant is never
worded as a failure, because the operator reads "FAILED" as "nothing happened".

## 2026-11-18 - Updates read the releases as their owner account in the GitHub CLI

**Decision.** The update check asks the GitHub CLI for the token of the account that
owns the releases (`gh auth token --user <owner>`) and falls back to the active
account only when the owner is not signed in, logging that it did. `npm run release`
runs its gh calls with the owner's token and stops before the build if that token
cannot read the repo. A 404 from GitHub now tells the operator to check
`gh auth status`. Released in 3.7.18 (`src/release-feed.js`, `scripts/release.js`).

**Alternatives considered.**
- Keep using the active account: it broke updates whenever the CLI was switched to
  another account for other work (the private repo answers 404 to that account).
- Build a token into the installer or store one in the app: puts a secret in every
  install; the borrowed, in-memory gh token avoids that.
- Ask the operator to switch accounts back: a fix that has to be remembered each time.

**Rationale.** The operator uses more than one GitHub account. Asking for the owner by
name makes the check independent of which one is active, and the release script's
early repo read turns a fail-open "already exists" check into a stop before minutes
of build.

## 2026-11-18 - ESLint with correctness rules only

**Decision.** `npm run lint` runs ESLint 10 with `@eslint/js` recommended rules minus
three this code breaks on purpose (no-useless-assignment, no-control-regex,
no-useless-escape; reasons in `eslint.config.js`). The renderer scripts share one
global scope, so the config hands each one the others' top-level names. No formatter.
Released in 3.7.17.

**Alternatives considered.**
- Style rules or a formatter: the code has its own consistent style, and rewriting it
  would bury real changes in noise.
- TypeScript checking: more value, much more work; recorded as P3 debt (`// @ts-check`
  on pure modules first).

**Rationale.** Catches undefined names, dead code and unused requires (it found and
removed some) without churning working code.

## 2026-11-18 - Electron 38 to 45, and screen capture refused for every page

**Decision.** Upgrade Electron 38.8.6 (out of support, open high advisories) to 45.3.4
(Chromium 156, Node 24). Because 45 reports screen capture as `display-capture` and the
permission handler grants permissions outside its policy, `display-capture` is now
refused for every page. Clipboard writes go through one helper (44 made them async).
`safeStorage` stayed on its deprecated sync methods (moved to the async API on
2026-11-30, see that entry). Released in 3.7.17.

**Alternatives considered.**
- Stay on 38: Chromium renders every portal, so unpatched engine bugs reach all of them.
- Rewrite on Tauri/Rust: on Windows that is WebView2, which is Chromium too, so no
  stability gain for a full rewrite.

**Rationale.** The operator ranked stability above speed. A supported engine gets
security fixes; the permission change keeps the upgrade from silently granting a new
capability.

## 2026-11-18 - Unclean exits and crash dumps are recorded, locally only

**Decision.** The app keeps `flightdeck-session.json` while running (refreshed every 5
minutes) and removes it on a clean quit or update restart; one left at launch is logged
as an unclean exit, unless Windows was signing out or shutting down. Electron's crash
reporter writes dumps to `userData\Crashpad` with `uploadToServer: false`; new dumps are
logged at the next launch and only the newest 20 are kept. Released in 3.7.17.

**Alternatives considered.**
- Upload crash reports (Sentry or similar): a dump can hold tokens and tenant data, and
  client data never leaves the machine.
- Log from a crash handler: the process that would log is the one that died.

**Rationale.** Hard crashes, forced ends and out-of-memory kills left no trace. A marker
plus local dumps shows they happened without sending anything anywhere.

## 2026-11-18 - Portal tabs: 15 minutes idle, 5 live, idle counted from when a tab is left

**Decision.** The view reaper closes a tab put away for 15 minutes (was 30) and keeps
at most 5 live (was 8). Idle time now starts when a tab is put away (`noteShown`), which
fixes tabs being reaped at the next sweep after a long stretch in them. Protected tabs
are unchanged. Perf snapshots count tabs reclaimed and reopened. Released in 3.7.16.

**Alternatives considered.**
- Wait for the operator's perf log first: the operator chose to tighten now and check
  the numbers against the reclaimed/reopened counts afterwards.
- Reap on memory pressure instead of fixed limits: Windows commit exhaustion arrives
  without a usable warning in Electron, which is what the reaper exists to prevent.
- Move PowerShell sessions to 15 minutes too: their 30 minutes is set by the ~1 hour
  token, and a reconnect costs the agent a turn where a tab reload costs seconds.

**Rationale.** Halves the renderer memory held at the cap (~1-1.6 GB to ~0.5-1 GB) at
the price of a few-second reload on returning to an old tab; the operator stays signed
in. The reopen count says if the window is too short for real use.

## 2026-11-17 - The window's background reads pause while it is hidden

**Decision.** Renderer timers that read something - service health (a request to
Microsoft when stale), the local AI server status (an IPC round trip every 5 s) - and the
countdown redraws skip their work while `document.hidden`, and catch up from a
`visibilitychange` handler when the window is shown. Main-process timers are unchanged.
Released in 3.7.15.

**Alternatives considered.**
- Pause from main on the window's `minimize` / `restore` events: misses a window that is
  fully covered, and needs an IPC message per timer.
- Also pause main-process timers: scheduled runs, update checks, the tab reaper and the
  performance log must keep going while the operator is away.
- Rely on Chromium's background throttling: it clamps timers to once a second, which does
  not stop a 5 s or 60 s interval.

**Rationale.** Per-document visibility covers minimized and covered windows alike, and
lets a popped-out assistant keep updating while the main window is minimized. Confirmed
against the running app before relying on it.

## 2026-11-17 - Heavy dependencies load on first use

**Decision.** zod, the MCP SDK, docx and electron-updater are loaded when first used
rather than with `main.js` (`src/lazy.js`): `lazyModule` (a proxy, so every `z.string()`
call site is unchanged) and `lazyValue` (a memoized getter, for `autoUpdater`, whose
methods use `this`). A unit test fails if a startup module loads them eagerly again.
Released in 3.7.14.

**Alternatives considered.**
- Rewrite each call site to a getter (`zod().string()`): 200+ noisy edits for no gain.
- A proxy for `autoUpdater` too: a method called through a proxy gets the proxy as `this`,
  so writes and private fields would break.
- Defer constructing `Assistant` and `CodexMcpBridge`: larger change; the classes
  themselves are cheap once their dependencies are deferred.
- Move to a lighter shell (Tauri, WebView2): per-tenant session partitions and embedded
  portal views are what Electron does well; months of work for less than this gained.

**Rationale.** Measured, these four were ~430 of ~510 ms spent loading code at launch and
none is needed before the window is up. The page became ready ~310 ms sooner (~1,065 ms to
~755 ms over three launches each). The cost is a one-time delay on each first use.

## 2026-11-17 - Measure before slimming: a performance log of its own

**Decision.** `flightdeck-perf.log` records startup stage timings and periodic per-process
memory/CPU snapshots, including the processes the app spawns (`src/perf-metrics.js`).
Released in 3.7.13.

**Alternatives considered.** Write to `flightdeck-errors.log` (a day of samples would push
real faults out of its tail); a dev-only switch (the installed copy, with real tenants
signed in, is the one worth measuring).

**Rationale.** Whether tabs, startup or agent processes are the weight decides which fix
is worth making. Tabs are named by profile position and built-in portal id, never by
profile name, tenant or URL, so the file can be shared for diagnosis.

## 2026-11-17 - KQL runs through its own read-only tool, log_query

**Decision.** Agents run KQL with a new tool, `log_query` (`src/log-query.js`),
which POSTs to the Azure Monitor Logs query API (`/v1/workspaces/{customerId}/query`)
on its own host and token audience: `api.loganalytics.io` in Commercial,
`api.loganalytics.us` in GCC High (`src/clouds.js`), signed in as the Azure CLI
client. It is a read: no approval card, allowed in background runs and subtask
workers, listed in `OUTSIDE_TOOLS`.

**Alternatives considered.**
- Keep KQL in the shell (`az monitor log-analytics query`): a card per query in
  Approve mode, refused in background runs, and unchecked in Auto-run.
- Send it through `azure_read`: Microsoft documents no ARM route for a
  workspace query, and `azure_read` refuses any POST it does not know to be a read.

**Rationale.** The query API cannot change anything, so it can be gated as a read,
and a tool of its own is the one place the query can be checked before it is sent.
The Sentinel incident triage playbook (v2) moved its KQL steps onto it.

## 2026-11-17 - log_query refuses KQL that reaches out of Log Analytics

**Decision.** `externaldata`, `external_table`, every `*_request` plugin, and
`adx()` / `cluster()` / `database()` are refused before a token is minted. The
addressing functions fail closed around comments: a name followed by separators
and then `(` or `//` is refused. `workspace()`, `app()`, `resource()` and `arg()`
stay allowed. Workspace id is held to a GUID and timespan to an ISO 8601 duration.

**Alternatives considered.** Allow everything (the API cannot write); strip
comments then match (`//` also appears inside the URLs these calls take); a full
KQL parser (heavy, and still not the service's own parser).

**Rationale.** A query written after the model read a hostile log line could put
tenant data into an outside address. A sweep never needs these, so they are
refused rather than reasoned about. False refusals can be rewritten; a query let
through cannot be taken back. Known limit: a denylist (see the backlog, debt).

## 2026-11-17 - azure_read refuses every ARM query route

**Decision.** `azure_read` refuses any path that runs a workspace or Application
Insights query through ARM (`.../query`, `.../api/query`, `.../search`), by any
method, judged on the path as it will be sent (after URL normalization and one
decode) - `armQueryRoute` in `src/assistant.js`.

**Alternatives considered.** Allow GET query routes as reads.

**Rationale.** Every KQL query must meet log_query's checks; a second route would
skip them.

## 2026-11-17 - Security alert and incident reads are untrusted text

**Decision.** `log_query` is in `UNTRUSTED_SOURCE_TOOLS`. An `azure_read` of
Sentinel (`Microsoft.SecurityInsights`), Defender for Cloud alerts or
`Microsoft.AlertsManagement`, or a Resource Graph body naming `securityresources`
or `alertsmanagementresources` (in any body shape; a string body that is not JSON
fails closed), marks the conversation as having read outside-written text.

**Alternatives considered.** Mark all of `azure_read` untrusted (most of ARM is the
tenant's own record, so that would over-mark).

**Rationale.** Log rows and alert text quote what users, devices and attackers
wrote, the same reason `graph_read` of alerts and incidents is marked.
