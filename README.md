# Flightdeck

A windowed desktop workspace for Microsoft admin portals across Commercial and GCC High clouds, with an embedded AI assistant per profile. It hosts every admin portal in one window, signs you in once per profile, keeps each customer tenant fully isolated, and puts a Claude Code assistant next to every tenant that can act through Microsoft Graph, Azure Resource Manager, and Exchange PowerShell with your approval.

This is a fork, shown in the app as **Microsoft Dev Console**, maintained by Joseph Muell. This public copy has the app's source; the maintainer's playbook library is not included, and the `playbooks` folder holds only a few format examples (see playbooks/README.md). The app is not made or endorsed by Microsoft.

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
        Agent["Profile assistant<br/>Claude Agent SDK + bundled Claude CLI"]
        Gate{"Approval gate"}
        Tools["Flightdeck tools<br/>Graph, ARM, Exchange PowerShell,<br/>portal automation, tickets, tasks"]
    end

    subgraph MS["Microsoft cloud: Commercial or GCC High"]
        Graph["Microsoft Graph"]
        ARM["Azure Resource Manager"]
        EXO["Exchange Online"]
        Learn["Microsoft Learn docs"]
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
    Main --- Data
    Tools --- Docs
```

## Portals and profiles

- All Microsoft admin portals in one app: Azure, Entra, Intune, Defender, Exchange, Purview, Teams, Power Platform, and more, grouped by category, for Commercial and GCC High.
- One sign-in per profile: sign in once in a profile and every portal in that cloud opens without signing in again. The session persists across restarts.
- Named, isolated profiles per customer tenant: cookies, cache, and sign-in are siloed so tenants never touch each other.
- Multiple instances of the same portal in per-instance tabs, with quick-switch chips.
- Tenant-specific portals resolve themselves. The SharePoint admin center host comes from the tenant's initial onmicrosoft domain, looked up from the directory and cached, because it is usually nothing like the vanity domain.
- A credential vault, encrypted with your Windows account key (DPAPI) and kept separate from the browser session, with autofill into Microsoft sign-in pages only.
- An isolated per-project web browser for looking things up without leaving the app.

## The AI assistant

Every profile has its own embedded Claude Code assistant that acts as the signed-in administrator for that tenant.

- Tools bound to your session: Microsoft Graph (read and write), Azure Resource Manager (read and write), live portal automation (screenshot, snapshot, navigate, click, type), and Exchange Online PowerShell and in-session Graph PowerShell for settings that live only there.
- Three modes, and the assistant is told which one is in force: read-only, approve (every change raises a card), and auto-run. In auto-run it can still stop and ask: an explicit approval request is gated in every mode, so when the assistant asks, it genuinely waits for your answer.
- Attach anything to a message: paste a screenshot straight into the composer, or attach a file from anywhere on disk. Attachments are copied into the profile workspace, so they stay readable, reusable, and inside the security boundary.
- Pop the assistant out into its own window when a quarter of the screen is too narrow for a long answer, and dock it back when you are done.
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
- Every deployment playbook ships a validated Terraform composition beside its guide: Azure Verified Modules where they exist, pinned to exact versions, with native resources where no module does. Each one takes a cloud setting that switches provider endpoints and default regions between Commercial and GCC High, so the same code serves both.
- Suites run an ordered program of playbooks end to end (CMMC, IL5, NIST 800-53), completing and verifying each member before the next.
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
- Saved passwords and connection tokens are encrypted with your Windows account key (DPAPI).
- Assistant changes are recorded in the profile's audit log.

## Requirements

- Windows 10 or Windows 11, 64-bit.
- For the AI assistant only: a Claude subscription. The assistant runs on the bundled Claude CLI using your own Claude sign-in; sign in once from inside the app. The portals and the vault work without it.
- To run a playbook's Terraform composition: Terraform 1.9 or newer on your PATH. Everything else works without it.
- Appropriate Microsoft admin roles in the tenants you manage. Flightdeck acts as the signed-in administrator; it never elevates your access.

## Install

This public copy publishes no releases. Build an installer from source:

1. Follow Build from source below, then run `npm run dist`.
2. Run the installer it writes to `dist` (`Microsoft-Dev-Console-Setup-<version>.exe`). It installs per-user (no admin rights needed) and adds Start menu and desktop shortcuts.
3. Launch it, create a profile for a tenant, and open a portal.

Builds are not code-signed, so Windows SmartScreen may warn that the publisher is unrecognized; choose More info then Run anyway. The fork installs as Microsoft Dev Console, with its own data folder (`%APPDATA%\Flightdeck Dev`), so it runs beside an installed upstream Flightdeck without sharing profiles or sign-ins.

## Updates

Installed copies update themselves from the maintainer's private GitHub releases, so a build from this public source cannot reach them: point `FEED` in src/release-feed.js at your own repository to use the updater. The version chip at the top right checks every hour, downloads a new build in the background and offers Restart to update. Because the repository is private, the app reads the releases with the GitHub CLI you are signed in to (`gh auth login`), as the account that owns the releases even when another gh account is active; it fetches the token at each check, keeps it in memory only, and never puts it in the environment the agents inherit (src/release-feed.js). Without a signed-in `gh`, the chip says so.

```mermaid
sequenceDiagram
    participant Chip as Version chip
    participant App as Main process
    participant GH as GitHub CLI (gh)
    participant Repo as Private releases
    loop Every hour
        Chip->>App: Check for an update
        App->>GH: Token for the account that owns the releases
        GH-->>App: Token, kept in memory only
        App->>Repo: Latest release?
        Repo-->>App: Version and installer
    end
    App->>Repo: Download the new build in the background
    App-->>Chip: Offer "Restart to update"
```

To publish a release, raise the version in `package.json`, add its section at the top of `CHANGELOG.md`, merge to `main`, and run `npm run release` (or `npm run release -- --dry-run` first). See scripts/release.js.

## Build from source

This repository is a fork whose source was extracted from the installed 3.6.0 app. The upstream test suite, release script and Terraform validation script were not recoverable; the fork has its own smaller tests. Requires Node.js 22+.

```
npm install
npm start                 # run from source (data kept in %APPDATA%\Flightdeck-Dev)
npm run check             # syntax-check every file under src/ and tests/
npm test                  # unit tests (Node's built-in runner)
npm run smoke             # launch the app against a throwaway folder and drive it
npm run pack              # unpacked "Flightdeck Dev" build in dist\win-unpacked
npm run dist              # NSIS installer in dist\
```

DEVELOPMENT.md has the full setup, the VS Code debug configurations, and how the dev copy is kept apart from an installed Flightdeck.

## License

MIT. See LICENSE.
