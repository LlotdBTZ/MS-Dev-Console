# Flightdeck

A windowed desktop workspace for Microsoft admin portals across Commercial and GCC High clouds, plus AWS and Google Cloud consoles, with an embedded AI assistant per profile. It hosts every admin portal in one window, signs you in once per profile, keeps each customer tenant fully isolated, and puts an assistant (Claude, OpenAI Codex, or a model of your choice) next to every tenant that can act through Microsoft Graph, Azure Resource Manager, and Exchange PowerShell with your approval.

**Download:** [the latest Windows installer](https://github.com/LlotdBTZ/MS-Dev-Console/releases/latest). See Install below.

This is a fork, shown in the app as **Microsoft Dev Console**, maintained by Joseph Muell. Development happens in a private fork; this public copy is refreshed from it after each published release (the version is in `package.json`, the changes in CHANGELOG.md). It has the app's full source, but the maintainer's playbook library is not included: the `playbooks` folder holds only a few format examples (see playbooks/README.md). The app is not made or endorsed by Microsoft.

Based on [Flightdeck](https://github.com/jadenentropex/flightdeck-releases) by Jaden Mickley, used under the MIT license. The original work and its copyright remain his; this fork's changes are listed in CHANGELOG.md and DEVELOPMENT.md.

## How it fits together

One Electron app hosts the portals and an assistant for each profile. The main process owns every sign-in, token and file; the assistant reaches a tenant only through the app's own tools, and every tool call passes the approval gate first.

```mermaid
flowchart LR
    You(["You"])

    subgraph App["Microsoft Dev Console (Electron)"]
        direction TB
        subgraph Window["Main window"]
            Portals["Admin portal tabs<br/>Azure, Entra, Intune, Defender, ..."]
            Panel["Assistant panel"]
            Side["Dashboard, file explorer,<br/>Playbook Center, Mailboxes"]
        end
        Popout["Popped-out assistant<br/>(optional window)"]
        Main["Main process<br/>sign-in broker, vault, settings"]
        Agent["Profile assistant<br/>Claude, Codex or Custom API engine"]
        Gate{"Approval gate"}
        Tools["Flightdeck tools<br/>Graph, ARM, Exchange PowerShell,<br/>portal automation, tickets, tasks"]
    end

    subgraph MS["Microsoft cloud: Commercial or GCC High"]
        Graph["Microsoft Graph"]
        ARM["Azure Resource Manager"]
        EXO["Exchange Online"]
        Learn["Microsoft Learn docs"]
    end

    subgraph Other["AWS or Google Cloud"]
        Reads["Posture reads<br/>(read-only, own account or project)"]
    end

    subgraph Disk["Your PC"]
        Data["%APPDATA%\Flightdeck Dev<br/>settings, encrypted vault"]
        Docs["Documents\Microsoft Dev Console<br/>workspaces, playbooks, audit logs"]
    end

    You --> Portals
    You --> Panel
    Panel <--> Main
    Popout <--> Main
    Main --> Agent
    Agent --> Gate --> Tools
    Gate -. "approval card" .-> Panel
    Tools --> Graph
    Tools --> ARM
    Tools --> EXO
    Agent --> Learn
    Tools --> Reads
    Main --- Data
    Tools --- Docs
```

## Portals and profiles

- All Microsoft admin portals in one app: Azure, Entra, Intune, Defender, Exchange, Purview, Teams, Power Platform, and more, grouped by category, for Commercial and GCC High.
- One sign-in per profile: sign in once in a profile and every portal in that cloud opens without signing in again. The session persists across restarts.
- Named, isolated profiles per customer tenant: cookies, cache, and sign-in are siloed so tenants never touch each other.
- AWS and Google Cloud sit beside Commercial and GCC High. An AWS profile opens the Management Console, IAM, Identity Center, Security Hub, GuardDuty, CloudTrail, CloudWatch, Organizations and Billing, and signs in to IAM Identity Center from the profile menu. A Google Cloud profile opens the console, IAM, the Admin console, Security Command Center, Logs and Billing, and signs in through the Google Cloud CLI. Each sign-in is kept for that profile only. (Not yet tried against a real AWS account or Google Cloud project.)
- Multiple instances of the same portal in per-instance tabs, with quick-switch chips.
- Tenant-specific portals resolve themselves. The SharePoint admin center host comes from the tenant's initial onmicrosoft domain, looked up from the directory and cached, because it is usually nothing like the vanity domain.
- A credential vault, encrypted with your Windows account key (DPAPI) and kept separate from the browser session, with autofill into Microsoft sign-in pages only.
- An isolated per-project web browser for looking things up without leaving the app.

## The AI assistant

Every profile has its own embedded assistant that acts as the signed-in administrator for that tenant.

- Three engines, chosen per profile: Claude (the bundled Claude CLI, with your Claude sign-in), OpenAI Codex (bundled, so work can carry on when Claude's usage limits are reached), or a Custom API connection to an OpenAI-compatible endpoint over https, or a local model server such as Ollama on this PC. Every engine gets the same tools through the same approval gate, and a conversation can be handed to another engine with its context.

- Tools bound to your session: Microsoft Graph (read and write), Azure Resource Manager (read and write), live portal automation (screenshot, snapshot, navigate, click, type, including inside Azure blade frames), and Exchange Online PowerShell and in-session Graph PowerShell for settings that live only there.
- Read tools that save driving the portal: KQL against a Log Analytics workspace (Sentinel included), Defender advanced hunting (Commercial and GCC High), and a PIM role's activation and assignment rules in one read. On AWS and Google Cloud profiles the assistant reads configuration and security state from a fixed list, only in the profile's own account or project, and changes nothing there.
- Three modes, and the assistant is told which one is in force: read-only, approve (every change raises a card), and auto-run. In auto-run it can still stop and ask: an explicit approval request is gated in every mode, so when the assistant asks, it genuinely waits for your answer.
- Attach anything to a message: paste a screenshot straight into the composer, or attach a file from anywhere on disk. Attachments are copied into the profile workspace, so they stay readable, reusable, and inside the security boundary.
- Pop the assistant out into its own window when a quarter of the screen is too narrow for a long answer, and dock it back when you are done.
- Find in a conversation with Ctrl+F, and search past conversations from the Past conversations list. Search only reads the profile, engine and account on screen, never another tenant's conversations.
- Push-to-talk voice for dictation and portal jumps, transcribed on this PC by a bundled whisper.cpp engine: audio and transcripts never leave the machine.
- Pick up a Claude conversation on your phone: a Phone switch links it to the Claude mobile app (with a claude.ai Pro or Max sign-in). Approval cards show on the phone too, and the profile's mode and every rule still apply. While it is on, the conversation is stored in your claude.ai account; background runs never go to the phone.
- Messages you send while it is working are queued in order and fire as soon as the turn finishes; nothing is dropped.
- Conversation history per profile: start a fresh conversation without losing the old one, and reopen any past conversation from the archive, resuming it where the session allows.
- Session context meter and one-click Compact to summarize and shrink a long conversation, plus per-message timestamps and a live thinking indicator.
- Model and effort controls: choose the Claude model (Default, Opus, Sonnet, Fable, Haiku) and the reasoning effort (Default through Max).
- Grounded in Microsoft Learn: the assistant looks Microsoft facts up in the official Microsoft Learn documentation service before stating them, cites the page it relied on, and says when an answer is from memory instead.
- Multiple Claude accounts: keep separate, isolated Claude sign-ins and switch between them.

### What happens when the assistant calls a tool

Every tool call goes through the same gate, in every mode. Tenant isolation is checked first, so not even Auto-run can reach another tenant's files. The diagram is simplified: the gate also checks open tickets, low-risk agreements and outside text the conversation has read (see `_canUseTool` in `src/assistant.js`).

```mermaid
flowchart TD
    Call["Assistant asks to use a tool"] --> Iso{"Touches another tenant,<br/>a network share or<br/>the app's private data?"}
    Iso -- yes --> Deny["Refused, with the reason"]
    Iso -- no --> BG{"Unattended<br/>background run?"}
    BG -- yes --> List{"On the short<br/>background allow-list?"}
    List -- yes --> Run
    List -- no --> Deny
    BG -- no --> Read{"Only reads?"}
    Read -- yes --> Run["Tool runs"]
    Read -- "no, it changes something" --> Mode{"Mode"}
    Mode -- "Read-only" --> Deny
    Mode -- Approve --> Card["Approval card<br/>shows the exact change"]
    Mode -- "Auto-run" --> Always{"Email, client system,<br/>or an explicit question?"}
    Always -- yes --> Card
    Always -- no --> Change["Change runs"]
    Card -- Approve --> Change
    Card -- Decline --> Deny
    Change --> Audit["Recorded in the<br/>profile's audit log"]
```

## Documents

- The assistant builds client-ready Word documents: a cover page, a running header with the classification marking, page numbers, and a table of contents.
- Real Word structure rather than hand-drawn text: tables with repeating header rows, bullet and numbered lists, fact panels, callouts for findings and risks, code blocks, and captioned screenshots.
- Compliance reports carry portal screenshots as evidence, captioned with what they show and when they were captured.

## Tenant state ledger

Each tenant workspace keeps `tenant-state.md`, a high-level record of what exists, what it is for, and how it is protected.

- Fixed sections (identity, groups, licensing, Azure estate, network, workloads and data flows, security posture, logging, compliance, backup, constraints, change history) so tenants are comparable, seeded automatically and never overwriting what is already there.
- Every playbook is wired to it: documentation playbooks read it before gathering and verify live before citing, deployments update it after the change, and reviews enrich it from what they discover.
- Structure and posture only. It records that a group grants privileged access to a system, not that one person joined it.

## File explorer and context

- A VS Code-style file explorer docked on the left, rooted at each profile's workspace plus any project folders you attach.
- Attached folders become context the assistant can read and edit, so it can work directly in a Terraform or Bicep repo you point it at.
- Files open in their real application: a .docx opens in Word, a .pdf in your PDF reader.

## Task tracker (this fork)

The Dashboard can show your personal task tracker: a `TASKS.md` markdown file you keep outside Flightdeck, connected under **My tasks**.

- Columns are the file's `## ` headers; a task is a top-level checkbox with a bold title, with metadata (`- obj: ...`), detail lines (`> ...`) and subtasks indented under it.
- **Today** shows open work beside the meetings from a `calendar.json` next to the tracker, if one is there. **Projects** groups tasks as cards. **Archive** lists finished work.
- From the Dashboard you can tick subtasks, complete a task (it is stamped and moved to your Done column), and edit a task's fields.
- Every assistant gets `task_list` and `task_update`. Agents can add a task or add to an existing one. They never delete, move, rename or check off a task: when one looks finished they tag it `#likely-done` for you to confirm.
- `task_update` is refused in Read-only mode and in background runs. Once a conversation has read outside text (mail, tickets, web pages, the tracker itself), every call shows an approval card with the exact lines first. Agent-written values that look like secrets are refused.
- Every write is a small edit to one task, and it is refused if the file changed on disk since it was read, so edits from your own board or a scheduled job are never overwritten.

## Mailboxes workspace

- A dedicated, cloud-neutral Mailboxes workspace, reached from the banner and walled off from the tenant admin agents.
- Connect your own Microsoft 365 mailboxes across organizations for read-only search and reading.
- Every mailbox stays connected across restarts (refresh tokens are stored encrypted), and regulated mailboxes can be bound to a specific Claude account for data residency.
- The read-only mail tools are also available inside every tenant agent, residency-gated, so you can ask about your own connected mail from anywhere without it touching the tenant.

## Playbook Center

A cloud-neutral workspace, reached from the banner, for a versioned library of best-practice deployment and operations playbooks that the assistant can run against the current tenant.

- Categorized, searchable library (Infra, Identity, Security, Governance, Endpoint, Monitoring, AI, Collaboration, Documentation). Selecting a playbook fills an editable directive you review before sending; the full guide is attached to the run.
- In the maintainer's library, every deployment playbook ships a validated Terraform composition beside its guide: Azure Verified Modules where they exist, pinned to exact versions, with native resources where no module does. Each one takes a cloud setting that switches provider endpoints and default regions between Commercial and GCC High, so the same code serves both.
- Suites run an ordered program of playbooks end to end, completing and verifying each member before the next.
- Always-on doctrine: every deployment follows Azure Landing Zone architecture and applies the Well-Architected Framework five pillars per workload, and integrates with existing infrastructure-as-code and live resources instead of greenfielding over an existing estate.
- A real, user-visible repo at `Documents\Microsoft Dev Console\Playbooks`, seeded with built-in defaults that never overwrite your edits. Files a shipped playbook gains later are delivered into folders you already have.
- A purpose-built author agent, grounded in Microsoft Learn, that creates, updates, and refreshes playbooks. It authors files only and has no tenant tools.

## Data residency and security

Each profile is its own silo. Two profiles never share cookies, a sign-in, a workspace or an assistant conversation, even when both point at the same cloud.

```mermaid
flowchart LR
    subgraph A["Profile: Contoso (Commercial)"]
        direction TB
        SA["Browser session<br/>persist:profile-A"]
        WA["Workspace folder<br/>+ tenant-state.md, audit log"]
        AA["Assistant + its conversations"]
    end
    subgraph B["Profile: Fabrikam (GCC High)"]
        direction TB
        SB["Browser session<br/>persist:profile-B"]
        WB["Workspace folder<br/>+ tenant-state.md, audit log"]
        AB["Assistant + its conversations"]
    end
    AA --> CA["login.microsoftonline.com<br/>graph.microsoft.com"]
    AB --> CB["login.microsoftonline.us<br/>graph.microsoft.us"]
    AA x--x WB
    AB x--x WA
```

- Per-tenant siloing: each profile has its own isolated session partition, so tenants stay separated.
- The assistant uses only Flightdeck's own tools; it does not inherit your personal claude.ai cloud connectors, so a GCC High tenant's data never routes through a commercial connector.
- Tokens are only ever sent to the resolved Microsoft endpoint; the assistant refuses to send a token to any other host.
- File access is confined to the profile's roots. Opening, reading, and attaching all enforce it, and attachments are copied inside rather than read in place.
- Interactive and device-code sign-ins are refused inside the shell: they cannot complete there, and every credential path goes through the app's own broker.
- Profiles, tenants, mailbox connections, playbooks, and window state are stored on your PC: settings under `%APPDATA%\Flightdeck Dev`, and playbooks, tickets and workspaces under `Documents\Microsoft Dev Console` (with OneDrive, in your OneDrive Documents folder).
- Saved passwords and connection tokens are encrypted with your Windows account key (DPAPI), and so are the portal sign-in cookies on disk.
- Assistant changes are recorded in the profile's audit log.
- While a client is past due, under a suspension notice or suspended (Section 9.6 of the client agreement), the assistant refuses changes to that tenant's retention, audit, legal hold and administrator access, in any mode and whoever asks (src/service-guard.js). Graph and Azure writes are read from their method, path and body; shell commands are read the way the shell does, best effort by decision, with a backstop that refuses a guarded command written anywhere in the command (SECURITY.md, known gaps). The operator can still make the change in the portal.
- The installed app is locked down at build time: it cannot be started as plain Node, have code injected through `NODE_OPTIONS`, or have a debugger attached (`--inspect`), it refuses to start with Chromium's remote debugging switches, and it refuses an `app.asar` that has been edited.
- Every window and view is sandboxed and context-isolated, without Node, and a unit test holds that.

SECURITY.md is the threat model: what is protected, from whom, the controls at each boundary, and the known gaps, including the ones accepted by decision.

## Requirements

- Windows 10 or Windows 11, 64-bit. macOS (Apple Silicon) and Linux (x64 AppImage and .deb) builds are made by the Release workflow and tested on Linux in CI, but are not published yet: they wait for a first run on a real Mac and Linux desktop.
- For the AI assistant only, one of: a Claude subscription (the bundled Claude CLI, signed in once from inside the app), an OpenAI account for Codex, or a Custom API endpoint. The portals and the vault work without any of them. The phone link needs a claude.ai Pro or Max sign-in.
- For Google Cloud profiles: the Google Cloud CLI (gcloud) installed on this PC.
- For updates: the GitHub CLI (`gh`) signed in as the account that owns the release repository (see Updates). A build from this public copy has no release feed until you point it at your own.
- To run a playbook's Terraform composition: Terraform 1.9 or newer on your PATH. Everything else works without it.
- Appropriate Microsoft admin roles in the tenants you manage. Flightdeck acts as the signed-in administrator; it never elevates your access.

## Install

**[Download the latest installer](https://github.com/LlotdBTZ/MS-Dev-Console/releases/latest)** (Windows, x64).

1. On the release page, under Assets, download `Microsoft-Dev-Console-Setup-<version>.exe`.
2. Run it. It installs per-user (no admin rights needed) and adds Start menu and desktop shortcuts.
3. Launch it, create a profile for a tenant, and open a portal. From then on it updates itself (see Updates).

To build the installer yourself instead, follow Build from source below (including the speech-to-text files), then run `npm run dist` and run the installer it writes to `dist`.

Builds are unsigned by decision (docs/DECISIONS.md, The installer stays unsigned), so Windows SmartScreen may warn that the publisher is unrecognized on first install; choose More info then Run anyway. The fork installs as Microsoft Dev Console, with its own data folder (`%APPDATA%\Flightdeck Dev`), so it runs beside an installed upstream Flightdeck without sharing profiles or sign-ins.

Going back to an older version is not supported once a build with encrypted cookies (after 3.7.42) is installed: a build without that encryption cannot read them, so every profile would be signed out.

## Updates

Installed copies update themselves from this repository's public GitHub releases (src/release-feed.js). The version chip at the top right checks every hour, downloads a new build in the background and offers Restart to update. The releases are public, so a check sends no token and needs no GitHub sign-in.

To update from a repository of your own instead, change `FEED` in src/release-feed.js and `build.publish` in package.json together (a unit test checks that they agree). For a private repository set `private: true` in both: the app then reads the releases with the GitHub CLI you are signed in to (`gh auth login`), as the account that owns them, fetching the token at each check, keeping it in memory only, and never putting it in the environment the agents inherit.

```mermaid
sequenceDiagram
    participant Chip as Version chip
    participant App as Main process
    participant Repo as Public releases
    loop Every hour
        Chip->>App: Check for an update
        App->>Repo: Latest release?
        Repo-->>App: Version and installer
    end
    App->>Repo: Download the new build in the background
    App-->>Chip: Offer "Restart to update"
```

### Publishing a release

This is how the maintainer releases this public copy, after each refresh from the private fork. The scripts name this repository (`GH_REPO` in scripts/release.js, scripts/signed-in-gate.js and scripts/vendor.js). To release from your own copy, change those, `FEED` in src/release-feed.js and `build.publish` in package.json.

Releases are built on GitHub's machines by the Release workflow (`.github/workflows/release.yml`), started by hand, and published only when asked. Nothing is published unless real agent turns passed on that exact commit.

```mermaid
flowchart TD
    Pre["npm run smoke:release -- --check:<br/>the TEST tenant is signed in<br/>(it opens any sign-in that lapsed)"] --> Bump
    Bump["Raise the version in package.json,<br/>add its CHANGELOG.md section,<br/>merge to main"] --> Signed["Run npm run smoke:release<br/>on that commit (TEST tenant)"]
    Signed --> Status["It posts a smoke:signed-in<br/>commit status on GitHub"]
    Status --> Check["Release workflow, Publish unticked:<br/>check and build only"]
    Check --> Pub["Release workflow, Publish ticked"]
    Pub --> Build["Build job (read-only token):<br/>speech-to-text files checked against pins,<br/>smoke test, lint, unit tests, audits,<br/>registry signatures, signed-in status, build"]
    Build --> Publish["Publish job (the only write token):<br/>creates the release at that commit"]
    Publish --> Installed["Installed copies update<br/>at their next hourly check"]
```

```
gh workflow run release.yml --ref main                  # check and build only, publishes nothing
gh workflow run release.yml --ref main -f publish=true  # and publish
```

`npm run smoke:release` starts the dev copy, runs real agent turns against your signed-in test tenant and quits again. It runs on your PC, because the sign-ins are there, and leaves its result as a commit status that the release requires; there is no override. It asks which profile is the test tenant once. `npm run release` (scripts/release.js) runs the same gates locally and is the fallback when GitHub Actions is unavailable.

## Build from source

This repository is a fork whose source was extracted from the installed 3.6.0 app. The upstream test suite, release script and Terraform validation script were not recoverable; the fork has its own tests. Requires Node.js 22+ (CI uses 26).

```
npm install
npx install-electron --no       # the Electron binary (npm install no longer fetches it)
node scripts/vendor.js verify   # speech-to-text files, checked against the app's pins (see below)
npm start                       # run from source (data kept in %APPDATA%\Flightdeck-Dev)
npm run check                   # syntax-check every file under src/ and tests/
npm run lint                    # ESLint, correctness rules only
npm test                        # unit tests (Node's built-in runner)
npm run smoke                   # launch the app against a throwaway folder and drive it
npm run smoke:signed-in         # real agent turns on a running, signed-in TEST tenant
npm run smoke:release           # the same for a release: starts the app, tests, records, quits
npm run smoke:release -- --check  # only check the TEST tenant's sign-ins (opens any that lapsed)
npm run smoke:deb               # Linux: check an installed .deb from outside
npm run pack                    # unpacked build in dist\win-unpacked
npm run dist                    # NSIS installer in dist\
```

### Speech-to-text files

Voice input runs a local whisper.cpp engine whose files (about 69 MB) are not in git. `npm start` runs without them, with voice input unavailable, but an installed build refuses to start unless `vendor\whisper` holds exactly the pinned files. `node scripts/vendor.js fetch` downloads them from the `vendor-whisper-b5130` prerelease on this repository (with `gh` signed in) and checks them. To put them together yourself instead:

1. From whisper.cpp release [b5130](https://github.com/ggml-org/whisper.cpp/releases/tag/b5130), `whisper-bin-x64.zip`: `whisper-server.exe` and the whisper and ggml DLLs listed in `ENGINE_DLLS` in src/voice-engine.js.
2. From the Microsoft Visual C++ redistributable 14.44.35211.0 (x64): `msvcp140.dll`, `vcruntime140.dll`, `vcruntime140_1.dll` and `vcomp140.dll`.
3. The model [`ggml-base.en-q5_1.bin`](https://huggingface.co/ggerganov/whisper.cpp/blob/main/ggml-base.en-q5_1.bin).
4. A `manifest.json` beside them: `{ "files": { "<file name>": { "sha256": "<hash>" }, ... } }`, one entry per file.

Put nothing else in the folder. Every file has to match its size and SHA-256 in `PINS` in src/voice-engine.js; `node scripts/vendor.js verify` checks them all, as the app does at every launch.

DEVELOPMENT.md has the full setup, the VS Code debug configurations, and how the dev copy is kept apart from an installed Flightdeck.

## How changes ship

In the private fork, where development happens:

- Every change is made on its own branch and merged to `main` through a pull request, after a code review.
- Each pull request runs the PR check on Windows: syntax, lint, unit tests, the smoke test (the app started and driven on the runner), an advisory audit of the packages that ship, and npm registry signatures. The Portable check runs the unit tests and the smoke test on Linux as well, and builds, installs and checks the Linux .deb (its renderers sandboxed, the debugging port refused). Docs-only changes skip both; the secret scan runs on every PR.
- Dependencies are pinned to exact versions. Dependabot opens weekly, grouped update PRs (and reports new advisories), each waiting 7 days after a release before it is proposed. Agent SDK minors and every major come on their own. This public copy has no Dependabot of its own: updated dependencies arrive with each refresh.
- Every GitHub Action is pinned to a commit, workflows run with read-only tokens, gitleaks hooks on the maintainer's machine block secrets before a commit or push, and a gitleaks workflow scans every push to main and every PR (here too).
- Releases are built in CI and gated as described in Publishing a release. Design decisions and their reasons are logged in docs/DECISIONS.md; the backlog is kept in the private fork.

## License

MIT. See LICENSE.
