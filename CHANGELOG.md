# Flightdeck patch notes

Every released build, newest first, in the words an operator reads: what
changed and why it matters to the person using it, not commit subjects.

This file is the ONE source of truth for patch notes. It ships inside the
installer, so What's new and Patch history work with no network - which is the
normal case for GCC High and every other restricted environment this runs in.
The GitHub release notes are taken FROM this file at release time
(scripts/release.js), so the app and the release page cannot disagree.

Adding a release: put a new section at the TOP, shaped exactly like the ones
below - "## <version>  (<YYYY-MM-DD>)", two spaces before the parenthesis -
and write the body before cutting the build. scripts/release.js refuses to
publish a version this file has no section for.

A section with an empty body is a build that was published with no notes at
all. Those are kept rather than dropped: the version and the date are still
history, and the app says no notes were published for them.

## 3.7.47  (2026-12-23)

A stricter check on shell commands for restricted clients, updated assistant
libraries, and groundwork for macOS and Linux.

- While a client is restricted under Section 9.6, the check on the assistant's shell
  commands now reads them the way the shell does: case statements, here-documents,
  substitutions inside quotes, text piped into a shell, git and gh settings that run
  commands, xargs and more. Anything it cannot follow is refused as "a command this
  check could not follow". As a backstop, a guarded command written out anywhere in a
  shell command is refused too, so a commit message or PR description that quotes one
  is refused while the client is restricted. Unrestricted clients are not affected.
- The file check on the assistant's searches now also reads a folder written with ~,
  $HOME or %USERPROFILE%, so a search cannot reach a private folder that way.
- The Claude and Codex libraries the assistants run on are updated (Claude Agent SDK
  0.3.347, Codex SDK 0.177.4). Claude now asks before more kinds of shell command
  (ones with $, brackets, comments or several lines), so you may see a few more
  approval cards in Approve mode.
- Groundwork for macOS and Linux versions: the app's paths, terminals, sign-in tools
  and safety checks now work on both, and every change is tested on Linux. The macOS
  and Linux installers are built but not published yet; this release is Windows only.

## 3.7.46  (2026-12-21)

A tidier layout, a header that fits smaller windows, and two new ways to see where
your other profiles are.

- The assistant's mode (Approve changes, Auto-run, Read-only) is now next to Send
  instead of behind the settings gear, so you see it when you send. With Auto-run on,
  the picker and the message box are outlined in yellow; the Dashboard, Ticket Center
  and Mailboxes assistants cannot change anything, so they never show it. The message
  box also names the profile and cloud it will go to, for example "Ask Contoso (GCC
  High)...", instead of "this tenant".
- Attach and Dictate are small icon buttons. The microphone turns into a stop square
  while you talk and shows dots while it turns your words into text. The context meter
  appears once the window is half full; Compact is still always there.
- The explanation at the top of the Dashboard, Mailboxes, Playbook Center and Ticket
  Center is folded behind "About ...". The line saying meeting subjects stay hidden until
  you show them stays in view on the Dashboard.
- In the Playbook Center and the Ticket Center, when there is room (about 980 pixels
  beside the side panels), the list stays on the left and the open playbook or ticket
  shows on the right. Each scrolls on its own and the open one is highlighted. With
  less room, nothing changes: the list, then the item with a Back button.
- The tab strip under the top bar is shorter, which gives every portal 12 more pixels.
  Copy address and Open in your browser moved into a "..." menu.
- On a window about 1440 pixels wide or less, the Assistant button, back, forward,
  reload, Fill sign-in and the "..." button could be pushed off the right end of the top
  bar, and two cloud names wrapped onto two lines. The bar now tightens in steps so
  they stay in view, down to the smallest window; at the smallest sizes the Assistant
  button shows only its star and the profile name is shortened.
- Press Ctrl+Shift+P to switch profile from anywhere, including a portal page. It lists
  your recent profiles, the one you were just in first, with the cloud and whether an
  assistant is working, waiting or finished there. Enter switches, across clouds too.
  Like Ctrl+K, this key is taken from the portal pages, so an editor inside a portal
  (such as Cloud Shell) no longer receives Ctrl+Shift+P.
- When assistants are working in other profiles, the profile button shows a small grey
  count; hover over it to see which profiles. It does not light up the button: that
  still means something needs you.

## 3.7.45  (2026-12-21)

A link from one admin center to another now opens in a tab.

- In the Microsoft 365 admin center, choosing Exchange (or any other admin center)
  from All admin centers used to open a separate small window. It now opens as a
  new tab in the same profile, on the page the link points to.
- Sign-in and consent popups, and popups a page opens for itself, still open as
  windows, because they need to talk back to the page that opened them.
- A page that opens many links at once gets one tab a second, and a profile holds
  at most 12 of these tabs; past that, the link opens as a window as before.
- A tab opened this way reopens on the admin center's home page after a restart.

## 3.7.44  (2026-12-18)

Security fixes to the checks that decide what the assistant may do without
asking you. Please install this one promptly.

- A PowerShell command could hide a change behind an oddly written comment or
  piece of quoted text and be treated as a read, so it ran with no ticket and no
  approval card. A command that only looked like a read could also empty a file
  on this PC. Both are closed: anything the app cannot read with certainty now
  counts as a change.
- The check that blocks certain changes for clients in arrears could be misled
  in two of the same ways, and no longer can.
- A file search written with braces could get past the block on other profiles'
  files. Every form of the pattern is now checked.
- You may see a ticket asked for on a few PowerShell reads that did not need one
  before, when they are written in an unusual way or name a type other than a
  plain number, text or date.
- Behind the scenes: every code change now starts the app in a test on GitHub
  before it is merged, and every change is scanned for secrets.

## 3.7.43  (2026-12-18)

Security hardening for the installed app, and updated Electron and assistant
engines.

- Portal sign-ins are now encrypted on disk with your Windows account key, like
  saved passwords already were. A copy of the app's data folder (a backup, a
  synced or imaged profile) no longer carries usable sign-ins. Your current
  sign-ins carry over. Going back to 3.7.42 or older after installing this
  version signs every profile out, because older versions cannot read the
  encrypted sign-ins.
- The installed app can no longer be started as a plain Node program, have code
  loaded into it through NODE_OPTIONS, or have a debugger attached, and it
  refuses to start with a remote debugging port or with app files that were
  changed after install. Other programs on this PC can no longer use the app
  itself as a way into your tenant sessions. Running from source is unchanged.
- Electron 45.8.1: Chromium security fixes (Chromium 156.0.8078.157) and
  Node.js 24.24.0.
- Bundled engines updated: the Claude engine (Claude Code 2.1.345) and Codex
  0.176.0. Nothing should change in how they work. Codex helpers that read for
  the assistant can no longer use Codex's own "ask the user" tool, which
  Flightdeck never relied on.
- The popped-out assistant and the Microsoft sign-in window now state their
  sandbox setting outright instead of relying on Electron's default. Nothing
  changes on screen.
- Behind the scenes: releases are now built on GitHub from the exact code on
  main, and published only after the signed-in agent test has passed on that
  code. This is the first release made that way.

## 3.7.42  (2026-12-17)

The assistant can now work inside the portal's embedded panels, and can click
and type at a point on a screenshot when a control has no usable label.

- Panels inside frames: many Azure, Entra and Intune blades are drawn inside
  embedded frames, where the assistant used to see only the portal's menus.
  It can now list, click, type into and scroll the controls of those panels.
  Only frames from the portal's own panel host are used, and only the ones on
  screen, so panels the portal keeps hidden in the background are skipped.
- Clicking and typing at a point: for controls the assistant cannot reach by
  name (drawings, custom widgets, unlabelled buttons) or that ignore a scripted
  click, it can now click or type at a point on a screenshot it just took. The
  page sees a real click, without taking your mouse or focus. Before acting it
  checks what is actually under that point with the same rules as any other
  portal click, refuses password fields, and stops a click that would land
  anywhere else. In Approve mode the card shows the control that is really at
  that point, and an approval covers only that exact click.
- Approval, ticket, Read-only and background rules are unchanged for both.
- Security: the update check no longer uses a version of the semver library
  with a known slowdown flaw (GHSA-rfgr-cjwv-66j6).
- Not yet tried on a real tenant: working inside frames and clicking or typing
  at a point. Treat the first use of each as a trial.

## 3.7.41  (2026-12-16)

New read tools so the assistant drives the portal less, named project files,
and faster, clearer Terraform runs.

- PIM role settings in one read: the assistant can now tell you what activating
  a role requires (maximum duration, MFA, justification, ticket information,
  approval and who approves) and how long eligible and active assignments may
  last, without opening the PIM pages. It covers Microsoft Entra roles, PIM for
  Groups and Azure resource roles at a subscription, resource group or
  management group. For one role it also shows the notification settings and
  when the policy last changed.
- Defender advanced hunting: the assistant can run read-only advanced hunting
  queries for devices, vulnerabilities, security recommendations and alerts,
  instead of working through the Defender portal. It works in Commercial and
  GCC High. The first use on a tenant asks a Global Administrator to consent
  the ThreatHunting.Read.All permission.
- Named project files: right-click a file in the Files panel and choose "Name
  for the assistant..." to give it a short name, such as "tracker", and a note.
  When you mention that name, the assistant opens that file instead of searching
  for it. Only files in the profile's workspace or its added folders can be
  named, and naming one gives the assistant no new access.
- What you are looking at: when the assistant looks at the page on screen, it
  now reads the text first, including blades drawn inside frames, and takes a
  screenshot only when it needs to see the page or the page has little text.
  This keeps long conversations lighter.
- Terraform runs:
  - A long plan or apply now shows its result first (the totals and any
    errors), then the start and end of the output. Before, the totals and
    errors at the end of a large plan could be cut off.
  - Formatting and validating no longer need your Azure sign-in.
  - Plans and applies wait up to a minute for a locked state instead of failing
    at once.
  - Providers are kept in one shared folder on this PC, so a new work folder's
    init no longer downloads them again (about a third faster in testing).
- New playbook: Intune enrollment for existing AVD session hosts and PAW VMs.
  It finds Entra-joined hosts missing from Intune, brings them under Intune by
  the path Microsoft documents (replacing a host deployed with enrollment on),
  puts PAWs in their own device group and checks the result.
- Fixed: the AVD deployment playbooks fetched the session host setup package
  from the Commercial host. In GCC High, an AVD playbook asked for a file
  the Government host does not have, so its session hosts would fail to set
  up. Both now take the same package from the cloud's own host.
- The daily drift check now waits out Microsoft Graph throttling instead of
  reporting the throttled checks as unknown, and reads role members a few
  roles at a time.
- Not yet tried on a real tenant: the PIM and advanced hunting reads, named
  files in a real conversation, and the enrollment playbook. Treat the first
  use of each as a trial.

## 3.7.40  (2026-12-14)

AWS and Google Cloud join Microsoft in the cloud rail, with sign-in and read-only
assistant access per profile.

- Two new clouds, AWS and Google Cloud, sit beside Commercial and GCC High. Each
  profile in them gets its console pages: for AWS the Management Console, IAM,
  Identity Center, Security Hub, GuardDuty, CloudTrail, CloudWatch,
  Organizations and Billing; for Google Cloud the console, IAM, the Admin
  console, Security Command Center, Logs, resources and Billing.
- AWS profiles sign in to IAM Identity Center from the profile menu. Set the
  access portal start URL, region, account ID and role in Edit profile. The
  approval page opens in that profile's own browser session, and its sign-in
  is kept for that profile only, encrypted on this PC.
- Google Cloud profiles sign in through the Google Cloud CLI, which needs to be
  installed on this PC. Set the project ID in Edit profile. Google's page opens
  in the profile's own session and the code is passed to gcloud for you.
- The assistant on an AWS or Google Cloud profile can read its configuration and
  security state: EC2, IAM, CloudTrail, CloudWatch Logs, KMS, Config,
  Organizations, GuardDuty, Security Hub and S3 bucket settings on AWS, and
  Compute, IAM, Logging, Security Command Center, Cloud Asset Inventory, GKE,
  Cloud SQL and more on Google Cloud. It reads only, from a fixed list, and only
  the profile's own account or project. It never reads secrets, credentials or
  stored files, and it changes nothing in AWS or Google Cloud.
- AWS and Google Cloud profiles have no Microsoft sign-in, and the Microsoft
  tools (Graph, Azure, PowerShell, Terraform) are not offered on them.
- Your own AWS and Google Cloud credentials on this PC are no longer visible to
  the assistants or to terminals in the app, on any profile. In a terminal here,
  aws and gcloud no longer use your own sign-in; use a normal terminal for your
  own work. If such credentials are on this PC, the app tells you once what it
  does to keep the assistants away from them.
- The assistant's PowerShell (ps_run) now starts without your own credentials,
  and its commands get the same path checks as the shell's.
- Fixed: after you opened GCC High, its Microsoft 365 service health box stayed
  on the home screen of every other cloud.
- Not yet tried against a real AWS account or Google Cloud project: the
  sign-ins and reads have only been tested against stand-ins, so treat the
  first use of each as a trial.

## 3.7.39  (2026-12-09)

You can now search the assistant's messages.

- Find in this conversation: press Ctrl+F, or the magnifier in the assistant
  header, to open a find bar above the chat. It highlights every match and
  shows how many there are. Enter goes to the earlier match, Shift+Enter to the
  later one, and Esc closes it. It finds a phrase even when part of it is bold,
  and it counts new replies that arrive while it is open.
- Search past conversations: the Past conversations list now opens with a
  search box. It lists the conversations that mention your words, with a few
  lines around each match. Choosing one loads it and opens the find bar on the
  same words.
- The search only looks through what you and the assistant wrote, in the
  profile, engine and account on screen. It never reaches another tenant's
  conversations.
- A search through a very long history stops after the newest 30 matches or a
  few seconds, and says that older conversations were not searched.
- Bundled components are updated: the Claude engine, Electron 45.6.1 and Codex
  0.174.0. Nothing should change in how they work.

## 3.7.38  (2026-12-04)

The assistant checks Microsoft Learn before it answers, and shows you the page.

- When the assistant tells you how a Microsoft product works, a cmdlet's or
  Graph call's syntax or permissions, an API version, a licence requirement, a
  limit or the steps to set something up, it now looks it up in Microsoft Learn
  first and gives you the link. If Learn does not cover it, it says the answer
  is from memory. You should no longer need to ask whether it checked the
  official documentation.
- For PowerShell, Graph, Bicep and SDK code it starts from Microsoft's own
  code samples.
- The Mailboxes agent and the ticket orchestrator follow the same rule.
- This applies to conversations started after the update. A conversation that
  is already open keeps working as before until you start a new one.
- Codex is updated to 0.173.0. Codex's own helper agents are now turned off
  wherever the app cannot see or stop them: background workers, Read-only mode,
  background runs, and the Mailboxes, Ticket and Dashboard agents.
- Bundled components are updated: the Claude engine, Electron 45.6.0, the
  updater and the Word document builder. Nothing should change in how they
  work.

## 3.7.37  (2026-12-02)

Saved sign-in recovers on its own if Windows encryption was slow to start.

- If Windows credential encryption was not ready the moment the app started,
  New profile and Edit profile kept saying saved sign-in was "unavailable on
  this PC" until the app was restarted. The app now asks again, so the sign-in
  email and password fields come back once Windows is ready.
- A profile dialog opened right after the app starts no longer keeps its
  sign-in fields disabled; it updates as soon as the answer arrives.
- A bundled component (cross-spawn) is updated for a security advisory. The
  app never used the affected part, so nothing changes in how it works.

## 3.7.36  (2026-12-02)

Saved sign-in works again in New profile and Edit profile.

- Since 3.7.29 the profile dialog said saved sign-in was "unavailable on this
  PC" and would not let you type a sign-in email or password, on every PC.
  Encryption itself was fine; the dialog was reading a setting that no longer
  existed. The fields are back, and passwords are saved encrypted as before.
- Passwords you saved before 3.7.29 were not affected and still auto-fill.

## 3.7.35  (2026-11-30)

No more passkey pop-up when the app starts.

- Microsoft's sign-in page used to ask Windows for a passkey whenever a portal
  tab reloaded onto it, so the Windows passkey dialog came up over the app at
  every start. Passkeys are now turned off everywhere in the app: portal tabs,
  the Web browser tab, the Connect to Microsoft window and popups.
- Sign in with your password and Authenticator as before. If an account's
  default sign-in method is a passkey or Windows Hello, the sign-in page
  offers "other ways to sign in" instead of opening the dialog.
- Signing in with a passkey or security key is no longer possible in the app.

## 3.7.34  (2026-11-30)

The assistant now suggests what you might ask next.

- After a Claude reply, a suggested next message can show greyed out in the
  empty message box. Press Tab or the Right arrow to put it in the box, then
  edit it or press Enter to send. Nothing is sent until you send it, and it
  goes through the same approvals as anything you type: the suggestion is
  written from the conversation, which can include text from mail, logs and
  web pages, so read it before sending.
- It is dropped when a new run starts or you start a new conversation, and
  it stays with its own profile when you switch tenants. The engine does not
  suggest anything on the first turn of a conversation, after a turn that
  failed, or when your Claude plan is near its usage limit, and background
  runs never get one.
- Claude only for now; Codex and Custom API conversations have no
  suggestions. A turn with no suggestion takes up to 3 seconds longer to
  show as finished, while the app waits to see whether one is coming.

## 3.7.33  (2026-11-30)

Two more security fixes, both ways your Windows sign-in could have been sent
to another computer.

- The assistant's file tools no longer open files on another computer's
  network share (a path like \\server\share\file). Opening one sends this PC's
  Windows sign-in to that computer, and text in a mail or page could have
  named one. Shares under the profile's workspace or a folder added to the
  profile still work. If the assistant needs a file from somewhere else on a
  share, copy it into the workspace. Paths written in unusual ways that Windows
  could turn into a share (device paths starting \\.\ or \\?\, "." or ".."
  segments, extra slashes) are refused too, in shell commands as well, except
  a plain named pipe such as \\.\pipe\docker_engine.
- "Open link in browser" on a portal page's right-click menu, and "Open in
  browser" on a tab's menu, now open only web addresses (http and https).
  Other kinds of link, which could open Explorer on another computer's share
  or open a remote Office document, are ignored. "Copy link" still copies them.

## 3.7.32  (2026-11-30)

Security fixes for the assistant's portal tools. Text in a mail, ticket or web
page could have told the assistant to open an outside page in a tenant's
signed-in portal view, with no card, and send data to it in the address.

- The assistant now only opens and drives https pages on Microsoft admin
  hosts. It refuses a customer's own Azure VM (cloudapp.azure.com) or API
  gateway (azure-api.net), which sit under Microsoft domains but can serve
  anything. It also refuses file: addresses, which could have made Windows
  send your sign-in to another computer.
- In Approve and Read-only mode, opening a portal page off this cloud's own
  portals now shows the full address on a card first, the way a web fetch
  does. The card appears once the conversation has read mail, tickets or
  pages, or when the address has a query string. On the portals in the portal
  list it asks only when both are true. Auto-run and background runs are
  unchanged.

## 3.7.31  (2026-11-30)

Fixes for saved passwords and Microsoft sign-ins since 3.7.29 changed how they
are encrypted.

- If Windows credential encryption is not ready when the app starts, your saved
  Microsoft sign-ins are kept. Before, they could be deleted, and every tenant
  needed a new sign-in. Now the connection asks you to try again in a moment.
- A profile no longer shows "password unreadable" just because encryption was
  not ready yet at startup.
- A password save that fails no longer cancels an earlier save that worked.
- Quitting waits a moment for a just-renewed Microsoft sign-in to be saved, so
  the next launch does not start from an older one.
- Saving a Custom API connection cannot change it while an assistant turn is
  starting.
- Autofill no longer skips the sign-in page when the page adjusts its own
  address while loading.
- The "Could not save the password" message no longer repeats itself.

## 3.7.30  (2026-11-30)

Security updates for two libraries the assistant uses: the MCP library behind
the Codex connection, and the zod input checker. Both fix ways an oversized
request could use up memory. Flightdeck was already hard to reach this way,
because the Codex connection only accepts the app's own Codex process, but the
fixes are in now. Nothing changes in how you use the app.

## 3.7.29  (2026-11-30)

Saved passwords, Microsoft sign-ins and Custom API keys are now encrypted and
read through Windows' newer encryption interface, which the next Electron
version requires. Nothing you saved needs entering again, and everything should
work as before. Sign-in tokens now also stay encrypted in memory until they are
needed. If a saved password stops filling or a connection asks you to sign in
again after this update, please report it.

## 3.7.28  (2026-11-30)

Flightdeck now opens on the Dashboard every time it starts, instead of the
cloud you used last. Starting there signs into no tenant on its own; pick a
cloud from the rail when you need one, and it opens on that cloud's last
profile as before.

## 3.7.27  (2026-11-25)

The Ticket Center, Dashboard, Playbook Center and home page now fit beside the
assistant and Files panels instead of running under them. At a lower screen
resolution or in a smaller window, the right side of each ticket and heading used
to sit behind the chat, cut off and out of reach. The page now takes the space
between the panels and wraps to fit, and narrows as you widen the chat.

## 3.7.26  (2026-11-25)

You can now leave a long assistant run going in one tenant profile and work in
another without checking back on it. The profile menu says, under each profile
that is not on screen, whether its assistant is working, waiting for your
approval, finished or stopped. A run in Approve mode pauses at each approval
card, so a waiting card is highlighted, and the profile chip shows its
attention dot and "Approval waiting" until you answer it; hover over the chip to
see which profile. A finished or stopped run also lights the dot, and its note
clears once you open that profile's conversation. Each profile keeps its own
conversation and tenant as before; nothing is carried between them.

## 3.7.25  (2026-11-25)

Playbook library update (the library is not part of this public copy).

## 3.7.24  (2026-11-20)

Playbook library update (the library is not part of this public copy).

## 3.7.23  (2026-11-20)

Playbook library update (the library is not part of this public copy).

## 3.7.22  (2026-11-20)

Playbook library update (the library is not part of this public copy).

## 3.7.21  (2026-11-19)

The assistant's Playbooks list now works like the Playbook Center: a suite's
steps are listed inside their suite instead of under their categories, so the
list no longer offers one step of a build to run on its own by accident.
Search still finds them, labelled with the suite they belong to, and "Show
suite steps" in the Playbook Center lists them again in both places.

## 3.7.20  (2026-11-19)

The Playbook Center is easier to scan. Suites and each category now start
closed, showing how many playbooks they hold and the first few titles; click
one to open it, and it stays open next time. Searching or picking a phase
opens every section with a match. Each playbook is one compact row with its
phase, version and what it needs first, and the full summary shows when you
hover or search.

A suite's steps are now listed inside their suite, in run order, instead of
under their categories. Search still finds them, and "Show suite steps"
lists them under their categories again.

## 3.7.19  (2026-11-19)

Fixed: a failed Terraform run was written to the audit log and its ticket as
"FAILED 0", which said nothing about why it failed. It now records the exit
code, or that the run timed out and was stopped. A Terraform apply that fails
or times out is now recorded as an unknown outcome instead of a failure,
because Terraform may already have changed some resources before it stopped.
The assistant is told the same and runs a plan to see what is still pending
before it applies again. A failed plan, init, fmt or validate still shows as
failed, since those change nothing in the tenant.

## 3.7.18  (2026-11-18)

Fixed: update checks failing with "Update check failed" when the GitHub CLI
was switched to a different account. The app reads your private releases
with the GitHub CLI's sign-in, and it used whichever account was active. It
now always asks for the account that owns the releases, so switching the CLI
to another account for other work no longer stops updates. If that account
is not signed in at all, the message now says to check which account the
GitHub CLI is signed in as (gh auth status), instead of saying no release
was found.

## 3.7.17  (2026-11-18)

Built on a current, supported version of Electron (45, with Chromium 156), up
from version 38, which no longer received security fixes. Chromium is the
engine that shows every portal, so this brings its security and stability
fixes to all of them.

Web pages can no longer ask to capture your screen. Nothing in the app needs
it, and the new Electron reports those requests in a way that would otherwise
have let any portal or website ask.

If the app ever closes unexpectedly - a crash, a forced end in Task Manager,
or Windows ending it when memory runs out - the next launch now notes it in
flightdeck-errors.log, with when it was last running. Windows signing out,
restarting or shutting down is noted as that, not as a crash. A crash also
leaves a crash report in the app's data folder, which stays on this computer:
it is never sent anywhere, since it can hold sign-in details.

## 3.7.16  (2026-11-18)

Open portal tabs use less memory. A tab you have not looked at for 15 minutes
(was 30) is set aside, and at most five stay loaded at once (was eight), so
the app holds roughly half as much memory for tabs at its busiest. A set-aside
tab keeps its place and your sign-in; it just reloads, in a few seconds, when
you go back to it. The tab you are looking at, one an agent is working in, and
one still loading are never set aside.

Fixed: a tab could be set aside almost as soon as you left it if you had
worked in it for a long time, because its idle time was counted from when you
opened it rather than from when you left it. It now counts from when you left.

The performance log also counts how many tabs were set aside and how many
you went back to, so these limits can be adjusted to how you actually work.

## 3.7.15  (2026-11-17)

The app does less while its window is minimized. Service health no longer
checks with Microsoft every minute while you are away, and the status of a
local AI server is no longer read every five seconds. Countdowns on the
assistant panel stop redrawing too. When the window comes back, each catches
up at once, so nothing is shown out of date. Scheduled jobs, update checks
and the performance log keep running as before. A popped-out assistant left
open keeps updating while the main window is minimized.

## 3.7.14  (2026-11-17)

The app opens faster: the window is ready about a third of a second sooner,
roughly 30% quicker than before. Parts that are only needed later - the
assistant's tool definitions, the Codex connection, Word document writing and
the update checker - now load the first time they are used instead of while
the app starts. The first agent run, Codex session or written document of a
session may take a moment longer as a result; everything after that is
unchanged.

## 3.7.13  (2026-11-17)

The app now keeps a performance log, flightdeck-perf.log, beside the errors
log. It records how long each stage of startup took, then a breakdown of
memory and CPU one minute after launch and every 15 minutes: the app window,
each open portal tab, and the assistant's agent, PowerShell and terminal
processes. It is there to find out where the app's weight actually is before
making it lighter. Tabs are named only by profile position and portal (for
example "profile 2 / entra"), never by profile name, tenant or address, so
the file can be shared as it is.

## 3.7.12  (2026-11-17)

The assistant can now run KQL queries against a Log Analytics workspace
directly, with a new read-only tool. Until now it ran every query through the
Azure CLI in a shell, so in Approve mode each query asked for approval, a
background run could not run them at all, and in Auto-run they ran
unchecked. Queries now read the workspace with no approval card, in the
background too, and come back as readable rows. Queries that would make the
service fetch from an outside address are refused before they are sent.

Playbooks that run evidence queries now use it, so those queries no longer
ask for approval one at a time.

Reading Sentinel incidents through Azure is now treated like reading
security alerts through Graph: their text may have been written by whoever
caused the alert, and the assistant handles it that way.

## 3.7.11  (2026-11-17)

Playbook library update (the library is not part of this public copy).

## 3.7.10  (2026-11-17)

A conversation that has run to about 150 messages now shows a card at the
end of the chat suggesting a fresh start. The assistant holds a long
conversation less well: older turns get compacted, and if its session has
to start again only part of the record is carried over.

The card has three buttons. Write a wrap-up first puts a message in the box
asking the assistant to record where the work stands on the ticket (and the
ledger or tracker, if that is where it is kept); nothing is sent until you
press Send. New conversation starts a new one, and the old one stays in Past
conversations. Not now hides the card until the conversation has grown by
another 100 messages.

## 3.7.9  (2026-11-17)

Loading a long conversation from history no longer loses its most recent
part. When the assistant had to start a new session for it, the record it
was given was cut off at the end once the conversation ran to a few hundred
messages, so the latest exchanges - usually the ones your next message is
about - never reached it. It then went looking for what you meant and could
pick up work from a different conversation on the same profile. The record
now always keeps the latest exchanges, and leaves out the oldest one-line
entries instead, saying how many.

When the assistant asks for the handoff brief and the other engine has
nothing to hand over, the brief now holds the conversation you are in. It
used to say that conversation had no record and list only the other
conversations on the profile.

## 3.7.8  (2026-11-16)

This release is about what happens when something goes wrong: a file that is
locked, a disk that is full, a process that crashes. Before, several of these
failed quietly, and a few failed in the unsafe direction.

An assistant on a tenant profile can no longer end up using your own Azure
CLI sign-in. If the profile's own Azure CLI folder could not be set up, az
fell back to the login on your computer, and on Auto-run that could run
without a card. It now gets an empty folder of its own and is asked to sign
in. Every profile's empty folder is separate, so a sign-in made in one never
reaches another.

Signing a connection out now holds. If the file that records sign-outs could
not be read, every connection was treated as signed in again; now every
connection with a saved sign-in goes through the account chooser once
instead. If the sign-out could not be saved, you are told it lasts only
until the app restarts.

Nothing is thrown away because a file could not be read for a moment, for
example while antivirus or OneDrive was holding it:
- New conversation and loading an older one keep the current conversation,
  and say so, when it cannot be read or archived.
- The handoff record, the drift baseline and a playbook revert no longer
  treat a locked file as an empty one.
- Settings and saved passwords that cannot be written show a warning, rather
  than looking saved and being gone after a restart.
- A drift sweep files no tickets while the baseline file cannot be read.

When the app itself hits an unexpected error, it is written to
flightdeck-errors.log and you see one short notice, instead of a box full of
code. A window that crashes reloads by itself. A background run that cannot
start is shown on the Ticket Center instead of the scheduler looking idle.

Smaller fixes:
- Buttons that could stay greyed out after a failed action now come back and
  say what went wrong.
- The assistant is told when a page it fetched was cut off part way, and
  when a file you attached could not be saved, so it can tell you.
- A PowerShell session that stops by itself now says why.
- A Codex error that merely mentions "auth" no longer ends the conversation
  and asks you to sign in again.
- Error messages no longer show file paths or raw responses from Microsoft or
  the accounting app.

## 3.7.7  (2026-11-16)

Loading an older conversation from history no longer gets you answers about
a different one. If the conversation had been saved under a Claude account
this install no longer uses (after the data folder was set up again), the
assistant started fresh and was told nothing about it. A follow-up such as
"put that in an email" was then answered from the most recent work on the
profile, which was often the conversation you had just left.

Now the assistant is given that conversation's own record when it starts
again, as it already was for a session Claude Code had deleted. The
exception is a conversation that may hold mail from a mailbox restricted to
one account. That covers a conversation from an account that could read such
a mailbox, and one from an account this install no longer knows, while any
mailbox is restricted to an account other than the one in use. Its record is
not passed to another account, and the assistant says it cannot see the
earlier part and asks you to paste it.

The handoff brief now also keeps conversations apart. Work from other
conversations on the profile is listed separately and labeled as not the
conversation you are in. Turns recorded before this release were not marked
with their conversation, so they are listed with the other work. The
conversation's own messages are still passed on as before.

The brief's heading also names the right engine now. When Claude asked for a
brief of its own earlier work, the heading called it "the Codex conversation".

## 3.7.6  (2026-11-16)

Assistant settings have a new Plan usage section. It shows how much of your
Claude plan you have used, the same figures as the usage panel in Claude Code:
the 5-hour session, the weekly allowance, any per-model weekly allowance and
extra usage, each with when it resets. Use it to see how close you are to a
limit before you start a long piece of work.

It shows the Claude account this profile uses. Checking takes a few seconds,
so it runs only while the section is open, and the answer is reused for two
minutes. After a Claude turn finishes, an open section checks again.
Refresh asks right away, at most once every 20 seconds. Codex and Custom API
accounts do not report plan usage, so the section is hidden for them.

## 3.7.5  (2026-11-16)

Opening Microsoft Dev Console no longer deletes anything. Each time it
started, 3.7.3 and 3.7.4 deleted a leftover copy of your playbooks from the
move to Documents\Microsoft Dev Console. OneDrive asked you to confirm that
delete, put the folder back when you did not, and the next start deleted it
again.

Leftover folders from the move are now moved, once, into a folder named
.set-aside inside Documents\Microsoft Dev Console, and nothing is deleted.
Moving is not deleting, so OneDrive has nothing to ask about. The assistant
cannot read .set-aside. Everything in it is a spare copy, so you can delete
it yourself whenever you like.

## 3.7.4  (2026-11-16)

A safety fix for the move to Documents\Microsoft Dev Console. The step that
finishes an interrupted copy now only acts on the folders a move can create:
Tickets, Playbooks, and your own profiles' workspaces. A folder with any other
name can no longer make it copy something else out of Documents\Flightdeck,
such as another tenant's workspace.

Copies in progress and copies set aside now sit in two folders of their own,
.moving and .set-aside, inside Documents\Microsoft Dev Console. The assistant
cannot read them, because they can hold every tenant's tickets. A default
playbook library set aside by 3.7.3 stays where 3.7.3 put it.

## 3.7.3  (2026-11-16)

A fix for the move to Documents\Microsoft Dev Console. On some PCs, OneDrive
or the antivirus was still scanning the copied playbooks when the move tried
to put them in place, so the playbook library was left behind and a fresh
default library appeared instead of yours.

This version puts your own playbooks back. The default library it finds in
their place is kept beside them, in a folder named Playbooks.set-aside with
the date, in case you changed anything in it. Nothing is deleted. The move
also waits a few seconds for OneDrive or the antivirus before giving up, so
this should not happen again.

## 3.7.2  (2026-11-16)

Microsoft Dev Console now keeps its playbooks, tickets and profile workspaces
in its own folder, Documents\Microsoft Dev Console, beside Flightdeck's
Documents\Flightdeck instead of inside it. The two apps no longer share one
ticket store and one playbook library. With OneDrive, the new folder is in
your OneDrive Documents folder, as Flightdeck's is.

The first time this version starts, it copies your workspaces, tickets and
playbooks from Documents\Flightdeck into the new folder and carries on from
there. Nothing is moved or deleted: Flightdeck keeps its own copy, and the
two copies are separate from then on.

## 3.7.1  (2026-11-16)

This build is now called Microsoft Dev Console: the window, the installer, the
Start menu and every message. Only the name changed. Your profiles, sign-ins,
saved passwords, tickets and playbooks stay where they were.

Updates now arrive the way they did in Flightdeck. The version chip at the top
right checks your private GitHub releases every hour, downloads a new build in
the background, and offers Restart to update. It reads those releases with the
GitHub CLI you are signed in to on this PC, so if updates say to sign in, run
gh auth login and press Check for updates.

The GCC High home screen shows Microsoft 365 service health for the tenant on
screen: which services are down, which have issues, and which are operational.
The first time, it asks for one-time permission in that tenant, and the card
lists the steps.

The Dashboard's task tracker keeps following TASKS.md after its folder is
deleted and recreated, which a sync client can do, instead of quietly
stopping. It also has a Disconnect button, which forgets the file without
changing it.

## 3.7.0  (2026-11-13)

The Default Claude account is now an account like the others. It has its own
sign-in inside Flightdeck, so it can be signed out and signed back in with the
same buttons, and it can hold whichever Claude login you want. It no longer
shares this computer's Claude Code sign-in, so signing in or out of one never
changes the other.

Any Claude account can now be renamed. Open the Claude accounts list, press
Rename on the row, type the new name and press Enter or Save. Default is now
called just Default unless you rename it.

After this update, Default shows as not signed in once. Press Sign in on its
row to sign it in again. Conversations on Default carry on: the next message
starts a new Claude session and brings the conversation along from
Flightdeck's own record. Other Claude accounts are unchanged.

## 3.6.0  (2026-11-06)

An agent can now hand a read-only task to a different model and get a report
back, so Claude can oversee DeepSeek, or any engine can use a cheaper model for
reading work. Workers read this tenant and report. They cannot change anything:
any change stays with the agent that asked, under its own mode and cards.

It is off until you turn it on. Open the assistant settings and tick the models
this profile may use under Subtask workers; each one says which company receives
the tenant data. On a government profile Flightdeck warns you first. A card shows
you the task before it goes: every time in Approve and Read-only, and the first
time a conversation uses a worker in Auto-run. Every subtask also shows in the
chat: who received the data and how it went, and it opens to the task and report.

A profile with no workers works exactly as it did. A worker reading mail or
tickets means its report is treated as untrusted text, so the agent checks it
before acting. Stop ends the workers too, and a worker gets 10 minutes.

## 3.5.0  (2026-11-06)

Every release now includes an Intune package, so Flightdeck can be deployed to
pooled Azure Virtual Desktop hosts through Intune. docs/INTUNE.md has the
first-time setup, and each new release is a package upload and a version
change in Intune.

A copy installed for all users never updates itself. Its version chip says
updates are managed by your organization, and What's new shows only what is
in that build. An update waits for a host where nobody has Flightdeck open, so
nobody is closed out of it mid-session.

The per-user install is unchanged and keeps updating itself.

## 3.4.2  (2026-11-03)

The assistant chat can be made wider or narrower. Drag its left edge, the one
beside the portal: left for a wider chat, right for a narrower one.
Double-click the edge to go back to the usual width. The width is kept when
you restart, and the portal always keeps room of its own: in a smaller window
the chat draws narrower, and it comes back to your width when the window
grows again. The popped-out assistant is a window you size as before.

## 3.4.1  (2026-10-28)

A Claude conversation left alone for a month works again. Claude Code deletes
a session 30 days after its last use, and the default Claude account's folder
is shared with your own Claude Code, so such a conversation failed on every
message, from the PC and from the phone, with "No conversation found with
session ID". Flightdeck now sees that the session is gone, starts a new one,
and hands the agent its own record of the conversation so far, so you carry
on where you left off. The same happens when Claude reports the session
missing part way. When Phone cannot be turned on, Flightdeck's diagnostic log
now records which refusal it was.

## 3.4.0  (2026-10-28)

- Terminals for each profile. The >_ button in the toolbar, or Ctrl+`
  (backquote), opens a panel under the blades with PowerShell and Bash
  terminals for the profile on screen. PowerShell is PowerShell 7 when it is
  installed, otherwise Windows PowerShell; Bash is Git Bash, or WSL's bash when
  there is no Git Bash. Use + for a new tab and drag the panel's top edge to
  resize it. A terminal starts in the profile's folder. In a tenant profile it
  has that profile's own Azure CLI sign-in, so az (and Terraform through it)
  acts as that profile; Az PowerShell, Microsoft Graph PowerShell and azd keep
  your own sign-ins. A workspace's terminals (Playbook Center, Tickets) get an
  Azure CLI folder of their own that starts signed out. It is a normal shell
  running as you: it starts in that folder but is not confined to it. Each
  profile keeps its own terminals, which keep running while you work in
  another profile. Closing a tab ends its shell; deleting or signing out the
  profile, or quitting Flightdeck, ends them all. The assistant never sees
  these terminals. Ctrl+click a web link printed in one to open it in your
  default browser.
- Pick up a Claude conversation on your phone. A Phone switch in the
  assistant's header links the conversation to the Claude app on your phone
  (Code tab), so you can start work at the PC, walk away and carry on from the
  phone in the same conversation. The phone shows the conversation so far, and
  the agent keeps its full context. A message typed on the phone runs in
  Flightdeck like one typed at the PC, marked as from the phone. Approval cards
  show on the phone as well; the first answer wins, and Allow on the phone is
  exactly Approve at the PC, so the profile's mode and every rule still apply.
  Questions and consents wait for you in Flightdeck. Stop on the phone stops
  the run it is showing; the phone cannot change the mode, model or effort.
  For Claude conversations with a claude.ai Pro or Max sign-in (Team and
  Enterprise need the owner to allow Remote Control). While the switch is on,
  the conversation, including tool results and the context Flightdeck adds to
  each message, is stored in your claude.ai account. Background and scheduled
  runs are never sent to the phone. The link ends when you turn the switch
  off, start or open another conversation, move it to another engine, change
  or sign out an account, delete the profile, or quit; turn it on again after
  a restart. In a conversation from before this version, the phone shows
  messages from the update on. Phone does not work through a proxy set in the
  environment (HTTPS_PROXY or ALL_PROXY).

## 3.3.1  (2026-10-15)

Favorites can hold the other cloud's pages: pin a Commercial (.com) page under
GCC High and a GCC High (.us) page under Commercial. Such a page opens in that
profile's web browser session, never its signed-in portal session, so the two
clouds' sign-ins never mix, and its menu item and editor row name its cloud.
The two lists stay separate.

## 3.3.0  (2026-10-13)

- Read while the assistant works. The chat follows new output only while you
  are at the end of it. Scroll up and it stays where you put it while the run
  goes on; a Jump to latest button (New output below once more has arrived)
  takes you back, and scrolling to the end follows again. Sending a message or
  opening a conversation still goes to the end. The same holds in the
  popped-out assistant.
- Favorites in the blades. A Favorites button at the end of the blade row
  holds your own pinned pages, such as a code repository or a documentation
  page, kept apart from the Microsoft portals. Add the page you are on, type a
  name and address, or rename, reorder and remove them from Manage favorites; a
  tab's right-click menu can pin it too. Commercial and GCC High keep separate
  lists, each shared by every profile in that cloud. A Microsoft admin page of
  the same cloud opens signed in like any portal; anything else opens like the
  Web browser tab, in its own browser session, and the assistant cannot drive
  it. A link into another tenant's portal names that tenant in the menu, and
  an address with a sign-in code, a token or a key in it is never pinned.
- "Don't prompt me to sign in". A profile with no tenant to sign in to can now
  be told never to open a Microsoft sign-in on its own: tick it under Saved
  sign-in in Edit current profile. The assistant then gets a plain message
  instead of a sign-in window, and the Azure CLI reminder goes away. Switch
  Microsoft account, or signing in inside a portal tab, still signs in when you
  mean to.
- Saving the "Tenant name needed" dialog no longer clears the profile's saved
  sign-in email or turns Auto-fill back on, and it shows whether a password is
  saved.

## 3.2.1  (2026-10-12)

Claude Sonnet 5.5 is in the model picker for the Claude engine, beside Sonnet 5,
which stays for plans that do not offer the newer model yet. The Claude runtime
built into Flightdeck is updated so that it recognises Sonnet 5.5.

## 3.2.0  (2026-09-27)

Assistants read less, understand more, and keep what they learn, on every
engine.

- Clearer instructions. The standing instructions every assistant reads were
  rewritten: about 40 percent shorter for a tenant profile, written plainly
  with their reasons, and sixteen places where they contradicted each other or
  what Flightdeck actually does are fixed. Each tool now states the approval it
  needs in words that are true in every mode.
- Instructions that stay put. A conversation keeps the same standing
  instructions from its first message to its last, so the model provider can
  reuse its cache instead of reading the whole conversation again every turn.
  The date, the mode and the model arrive in a short note on each message,
  with anything that changed since the conversation began, such as a change
  in the tenant's recorded state or in the client's standing. Before this, a
  mode switched in the middle of a Claude conversation never reached the
  model.
- Tools on demand on the Custom API engine. A Custom API assistant receives
  its everyday tools in full and a one-line index of the rest, which it loads
  when it needs one. The first request of a turn is about half the size it
  was. Every tool still goes through the same approval rules.
- Working notes. Each profile keeps short working notes: your preferences and
  the lessons learned, written by the assistant when you correct it or when it
  finds the fix for something that failed. They are read at the start of every
  conversation on that profile, on every engine, and you can read and edit
  them from the profile. Secrets are refused. Once a conversation has read
  outside content such as mail or a web page, every note needs your approval,
  and nothing is written in Read-only mode or in background runs.
- Custom API answers stream. A slow model is no longer cut off at three
  minutes while it is still writing: a request ends only when it goes silent,
  and Stop ends it at once.
- Custom API assistants answer a greeting or a question about themselves
  without calling tools, and can say which model is running.

Measured on a fixed set of read-only tasks against 3.1.0: the first request
of each turn is 5 percent smaller on Claude and 55 percent smaller on the
Custom API engine, total input is 8 and 41 percent smaller, and at every turn
boundary the standing instructions are now served from the provider's cache.

## 3.1.0  (2026-09-25)

An assistant can now do in an operator's own applications what the operator can
do in their web pages, not only read them and write drafts. An application that
publishes a catalog of its actions (records, statuses, payments, matches,
client messages and deletes) gets a new assistant tool, app_action, that can
run any action in that catalog. Credentials and secrets are never in a catalog.

Every action is yours to approve, in every mode, Auto-run included. The card
names the application, the action, what it does, and the exact values it will
send, and its heading says when the action moves money, reaches a client or
deletes something. Flightdeck checks the values against the catalog before the
card appears and sends exactly what you approved, nothing else. Actions are
refused in Read-only mode and in scheduled or unattended runs, and each one is
tracked on a ticket and in the audit log.

Assistants can also read everything a catalog lists, so they see what the
application shows you before proposing a change. A catalog that breaks the
contract is refused whole, and an application with no catalog works exactly as
before. None of this appears unless the operator's private configuration binds
an application to the profile.

## 3.0.1  (2026-09-25)

Tickets for an operator's own support portal now carry the portal's ticket
number as a standard, on every engine and every agent. A ticket made for a
portal ticket stores its number when it is created, an agent that can see a
ticket can link it to its portal number (including on tickets in a project
delegated to it), and asking for "support ticket 20" finds the ticket by that
number instead of by searching text. The Ticket Center shows the number on each
ticket and finds it from the search box. None of this appears unless the
operator's private configuration includes a support portal.

## 3.0.0  (2026-09-25)

Flightdeck 3.0.0 is a reliability and security release. A full review of the
app found 196 real problems; this release fixes all 156 that were Flightdeck's
to fix, each with a test that fails without the fix, and adds four features.

The things you will notice first:

- Decisions come as one question. When an assistant needs your call, it now
  works out what it recommends and asks a single yes or no on the approval
  card, on every engine, instead of listing options for you to compose an
  answer from. Declining lets you type a note, such as "use a different
  mailbox", which goes back to the assistant so it can revise and ask again.
- The profile menu can be arranged. The pencil beside PROFILES lets you drag
  or move profiles into any order and hide the ones you rarely use. Hidden
  profiles stay one click away, and nothing else in the app changes.
- PIM activation now requires a justification by default, not an approver.
  Approval is an opt-in a client asks for, with approvers they name. Existing
  approval on a tenant is never switched off without asking you.
- The Intune Local Admin Membership export is no longer imported as it is,
  because it carries the source tenant's group. A replicable copy fills in
  this tenant's group at import time instead.
- The Azure CLI button is now "Sign in tenant CLI" and works for Microsoft 365
  tenants that have no Azure subscription.
- Portal, mailbox and browser session cookies are now encrypted on disk.
  Nobody is signed out.

Security and data residency:

- A mailbox marked Regulated is read only by Claude on its pinned account.
  Codex and Custom API are refused, and a handover to them leaves out what
  Claude read from it.
- Assistants can no longer read another profile's workspace, conversations or
  credential files with the file tools, in any mode.
- The assistant no longer receives a password you typed into a portal form.
  Pages off Microsoft's hosts can no longer read your clipboard, see your
  location or launch Windows apps.
- A saved sign-in is filled only on your profile's own cloud's login page, and
  the assistant cannot drive a profile into the other cloud's portals.
- In Approve and Read-only mode, a web fetch after the conversation has read
  mail, tickets or web pages shows you the full address first.
- Access tokens no longer appear in PowerShell script block logs.
- Changing a Custom API connection to another host requires its API key again.

Reliability:

- A damaged settings, password or conversation file is kept aside and
  recovered from the last good copy instead of being replaced.
- Stop now ends the run on every engine and withdraws its approval cards; a
  late Approve does nothing.
- New conversation on one engine no longer stops the other engine's run.
- If a profile is deleted or moves tenant while its assistant works, the run
  stops instead of acting on whichever profile is on screen.
- Two runs can no longer start on one profile at once.
- A usage limit pauses background work only for profiles on that account.
- Background runs never pop up sign-in windows.
- Accepting an offered switch to another engine no longer fails.
- Idle PowerShell sessions close after 30 minutes to free memory.
- The app opens faster, stays responsive as ticket history grows, and a second
  launch brings the open window forward.

Tickets, reports and drift:

- Ticket text with its own headings is no longer deleted on the next update.
- Read-only commands no longer add "applied" lines to tickets.
- Word documents: numbered lists restart at 1, hidden control characters no
  longer break the file, only real images are embedded, and an existing
  document is never overwritten.
- Config snapshots and the drift sweep read every page on large tenants, and
  an unreadable check reports unknown instead of passing or filing a ticket.
- A write whose connection dropped is logged as OUTCOME UNKNOWN so it is
  checked before any retry.

Assistant and engines:

- Custom API: workspace edits keep $ escapes exactly, a runaway regex search
  stops after 10 seconds, large pasted screenshots no longer fill the context,
  long Terraform and ACR runs return their result, per-minute rate limits are
  retried, and an out-of-credit provider shows as a usage limit.
- Queued messages run in the stricter of the mode they were typed in and the
  profile's current mode, and wait while any run is going.
- Hand to another engine carries the files and images of the request.
- Starting a suite from the Playbook library sends the suite's program to the
  assistant again. A fault in building that prompt dropped it silently, so the
  run got only your message.

Playbooks were corrected where they would have failed or done the wrong
thing. Steps now use only what Flightdeck can actually run (no Teams,
SharePoint or Security and Compliance PowerShell session exists, and those
connects are refused at once).

Also fixed: the popped-out assistant (closing, docking, off-screen windows),
voice input toggling, update checks that stuck at Checking, Escape and focus in
popovers, file double-click in the Files panel, and a missing border on the
Custom API effort levels. Conversation history and handoff notes are now kept
per Claude account; history saved under a non-default account before this
update shows when the profile is on the default account.

## 2.46.2  (2026-09-24)

A model you run on this computer can now be started and stopped from the
assistant panel. A Custom API connection to http://localhost has two new
optional settings, Start script and Stop script: the full path to a .ps1,
.bat, .cmd or .exe that starts or stops your model server. Once a start script
is set, a button beside the accounts gear shows whether the server is running,
loading or stopped - read from the server itself every few seconds - and
starts or stops it with one click. Stopping a local model frees the memory and
graphics memory it holds while you are not using it.

The scripts are yours alone: they are set in the connection's settings, run
with no arguments, and the assistant has no way to read, change or run them. A
connection to a remote provider cannot be given one, and one that is moved to
a remote provider loses its scripts.

A message sent while the local server is stopped now says at once that nothing
is running at that address and how to start it, instead of retrying for a
while and ending on "the connection failed".

## 2.46.1  (2026-09-24)

You can now add as many Custom API connections as you like. Adding one could
silently replace the connection you were using instead: the connection list
refreshes whenever Flightdeck's window regains focus, and each refresh filled
the form back in with the connection in use, including which connection Save
would write to. Pressing New, switching to a browser to copy the API key and
coming back therefore turned the new connection into an edit of the current
one. A form you have started - with New, with Edit, or by typing - now stays
exactly as you left it until you save it, and only an untouched form follows
the connection in use.

Refinements to applications an operator runs for their own business, which
stay inactive unless that operator's private configuration enables them.

## 2.46.0  (2026-09-24)

A Custom API connection can now use the reasoning effort its provider offers,
up to DeepSeek's Max. Each connection lists the effort levels it accepts, which
you tick in Assistant settings, and the effort picker offers exactly those, so
a level the provider would reject is never sent. The status line names the
effort a turn is running at. At the higher levels a single answer can think
for many minutes, so those turns wait up to ten minutes for a reply instead
of timing out, and a slow answer is not retried and paid for twice. The
model's reasoning is handed back to it between tool calls within a turn, as
DeepSeek requires, and dropped between turns.

A Custom API connection can now point at a model running on this computer.
The base URL may be http://localhost, http://127.0.0.1 or http://[::1], so a
local server such as llama.cpp or Ollama works without a certificate. Every
other address still has to be HTTPS, and a plain-HTTP address on any other
host is refused when you save it and never contacted.

Groundwork for applications an operator runs for their own business, bound to
a profile by that operator's private configuration file. Nothing appears and
nothing changes unless that file enables it.

## 2.45.33  (2026-09-23)

A Custom API assistant can now use the context its connection actually has.
Runs on a DeepSeek connection were stopping with CONTEXT FULL after one or two
large reads, even though the provider reports a window of over a million
tokens. 2.45.30 taught Flightdeck the window, but only for how much of the
conversation it replays: the limit on how big one request may get stayed at
a fixed 320,000 characters, about 80,000 tokens, for every connection. That
limit is what was ending the runs, at under 8 per cent of the window.

The limit now follows the window, taking the same share of it the old number
took of the 128,000 tokens Flightdeck assumes when a provider says nothing.
A million-token connection gets room for about 650,000 tokens in one request;
a connection that reports no window keeps exactly the limit it had. The rest
of the window stays free for the model's answer and for estimates running
long. A window you set by hand still wins, so setting a smaller one remains
the way to keep an expensive model cheap.

When a run does fill up, the notice now says how big the request budget was
and which window it came from, so a mismatch with what you configured shows
on the screen that reports it.

## 2.45.32  (2026-09-22)

Opus 5.5 works. It was refused with "Claude Code 2.1.275 does not support this
model; version 2.1.280 or newer is required", because the assistant was not
running the Claude runtime Flightdeck ships with. It ran the first Claude Code
it found installed on the computer, and on a machine with an older one, that
older one ran instead. The runtime that knows Opus 5.5 was sitting unused.

The assistant now always runs the runtime built into Flightdeck, so every
operator is on the same, tested version whatever else is installed. Signing
in to a Claude account uses it too, which means signing in no longer needs
Claude Code installed at all.

If a model ever needs a newer runtime than the one inside Flightdeck, the
assistant now says to update Flightdeck, instead of passing on advice to
update a Claude Code you may not have.

## 2.45.31  (2026-09-22)

Claude Opus 5.5 is in the model picker, and it is what a new profile starts
on. It is the newest Opus: the same million-token memory as Opus 5, at a lower
price.

Your profiles keep the model they are set to. Nothing moved to Opus 5.5 on its
own; pick it per profile in Assistant settings. Opus 5 stays in the list,
because not every Claude plan can run the newer model yet, and a profile whose
account cannot is told so and pointed back at the picker.

One thing to know when you switch: left on Provider default effort, Opus 5.5
thinks at Medium, where Opus 5 thought at High. That is deliberate and often
enough, but for long agentic work set the profile to High or Xhigh to keep
what you had.

The assistant engine is updated to the current Claude runtime, which is what
knows Opus 5.5 at all: its full context window, its effort levels and its
pricing. The previous runtime would have treated it as an unknown model.

A profile that carried Codex's None effort over to Claude now runs at
Provider default instead of sending Claude a level it does not have. Opus 5.5
will not switch thinking off, so that would have failed there.

## 2.45.30  (2026-09-22)

A Custom API assistant remembers more of the conversation, on connections
that can afford it. It was replaying the last 24 messages and compressing
everything older, whatever the provider could hold - so a 50-message
conversation sitting at 47 per cent of its window had already lost half its
history with half the room unused.

Flightdeck now asks the provider how big its window is, rather than assuming
128,000 for everyone. Several publish it and one connection here reports
260,000, more than double what was assumed. How much conversation is replayed
is worked out from the window actually in play and what the provider says it
has already spent, measured against the real size of the messages: a
conversation of long messages replays fewer, one of short replies replays
more. There is a floor so a small window still gets a usable conversation and
a ceiling so a very large one does not quietly cost a fortune.

A provider that publishes nothing behaves exactly as it did before, down to
the same 24 messages. You can also set the window by hand per connection when
you know it and the provider will not say.

One screenshot can no longer crowd out the conversation. The image limit was
larger than the whole per-turn budget, so a single picture could force the
assistant to discard real history to make room for it. It is now half the
budget by construction, which still carries a full portal screenshot.

## 2.45.29  (2026-09-22)

An agent can now ask what it is allowed to file into, instead of guessing.
ticket_projects lists the projects it may use, how many tickets each one
holds, and what it may do in each.

Until now ticket_list was the only way to look, and it lists TICKETS: a
project that exists and is empty, and a project that does not exist, both
answered "No tickets match". An assistant told it had been given access to a
colleague's queue could not confirm or deny that without writing a ticket
into that client's real queue to find out - which is not a free thing to do
to settle a question, and it was right to refuse.

The delegation tag on a listed ticket also said "you may comment, not work
it", which reads as though filing is barred too. It now says what is allowed
as well as what is not: create and comment, but not close or reassign.

A project is only listed to an agent that may actually file into it. A
project name is a client name, so nothing enumerates your estate to an
assistant that cannot work in it.

## 2.45.28  (2026-09-22)

Configuration snapshots work again. config_snapshot, config_snapshots and
config_diff each failed the moment an assistant called one, because the code
behind them reached for a helper that was defined somewhere it could not see.
They are reads, so nothing was ever at risk - but the failure did not look
like a crash, and at least one assistant reported snapshots as a capability it
did not have, in a list beside real permission problems, where it read like
another one of them.

## 2.45.27  (2026-09-22)

A profile has two Azure sign-ins, and Flightdeck never said which one had run
out. Signing in to an Azure portal tab refreshes one credential. Terraform,
container builds and every shell command on that profile use a different one -
the profile's own isolated Azure CLI. When a tenant expires it, often every 12
hours under a conditional access sign-in frequency, everything that uses it
failed with a raw AADSTS70043, and signing in to the portal changed nothing.

Three things are different. The sign-in state is now shown on the profile,
with the time it runs out, so you see it before a job fails rather than after.
Any tool that hits an expired sign-in now says so in those words, and says to
use the Sign in Azure CLI control - the assistant is told the same thing, that
it cannot renew it, that a portal tab will not renew it, and that there is no
workaround to look for. And the two controls are named apart: Sign in Azure
CLI signs in, Bind Azure target binds a subscription and signs in nothing.

Nothing re-authenticates by itself. Conditional access asks for a person on
purpose, and a state Flightdeck cannot read is reported as unknown rather than
dressed up as expired.

## 2.45.26  (2026-09-22)

The assistant can now reach Entropex's own applications, not just the Azure
resources behind them. On a profile configured for it, it can read the support
portal, the accounting service and Daybook, and make a short list of changes:
approve an organization, open or comment on a support ticket, create or update
a Daybook task. Sending an invoice, marking one paid, reconciliation and
deletes of any kind are not built and are not reachable.

It signs in as you. There is no secret anywhere: the token is minted from the
session you are already signed in to, and it carries an agent scope alongside
your identity, so those applications record that an agent acted FOR you rather
than filing it as something you did yourself. Only the account the app
registration is assigned to can obtain one at all.

Every one of those changes raises an approval card and needs a ticket, in every
mode including Auto-run. Auto-run is permission to act on a tenant unattended;
it was never permission to email somebody's client without being seen. The card
names the application, the exact request and what it does in the world, and is
pinned to the host it was approved against - if configuration moves in between,
the call is refused rather than sent somewhere else.

Reads are confined to a list of known routes per application. The address
cannot be chosen by the assistant, only the route, and a failed write is never
retried on its own.

## 2.45.25  (2026-09-21)

An agent can now hand work to another team. If you delegate one profile to
another, the delegating agent may open a ticket in the other profile's projects
and comment on the ones already there, instead of telling you to do it by hand.
The case it was built for: a client request arrives in the support portal, and
the agent that reads it is not the agent that owns that tenant.

It is off until you ask for it. With nothing delegated, every profile behaves
exactly as it does today, down to the wording of the refusals.

What a delegate may do is deliberately narrow. It can open a ticket, turn a
client's email into one, and comment. It cannot close, reopen, move the status,
claim, release or reassign - that is the owning team's call, and the two are
separate gates rather than one setting. It also cannot track a change to its own
tenant against another team's ticket.

It can never cross clouds, whatever you delegate. A Commercial profile is
refused a GCC High or DoD project even if you put one on the list, because a
ticket says things about the tenant it is for. The check runs when the ticket is
filed rather than when the list is saved, so a list written before a profile's
cloud changed is still refused, and an unknown cloud is refused too.

Every delegated ticket says so on the ticket itself, naming the agent that filed
it and on whose behalf, and so does every delegated comment - otherwise the
receiving team picks up work with no idea where it came from. Delegated tickets
appear in the delegating agent's own list, marked as belonging to the other
project, so it can see what is already there instead of filing duplicates into a
queue it cannot read.

There is no settings page for this yet. To turn it on, close Flightdeck and add
a "ticketDelegates" entry to flightdeck-store.json mapping the delegating
profile's id to the profile ids it may file for. Anything in it that is not a
real tenant profile is ignored with a line in the diagnostics.

## 2.45.24  (2026-09-21)

The Dashboard calendar is bigger, in both directions. The pane was capped at
1240 pixels wide and centred, so on a large monitor roughly 800 pixels went to
empty margin on either side while the grid it was protecting sat squeezed in the
middle. The cap is now 1800, and all of it goes to the calendar and the ticket
column: the paragraph at the top does not stretch with it, because a line of
text 1700 pixels wide is harder to read, not easier.

And a half-hour meeting is no longer clipped. Each 30 minutes was 22 pixels
tall, which left about 20 pixels to hold both a title and a time, so a 10:30 to
11am block was cut off mid-word. Thirty minutes is 30 pixels now, an hour is 60,
and short meetings have room for what they say.

## 2.45.23  (2026-09-21)

A Custom API agent could go blind in the middle of real work and carry on
anyway. When a turn outgrew its budget, Flightdeck replaced old tool results
with a one-line stub to make room - but it walked forward from the oldest and
the only thing it ever spared was your original message, so it eventually took
the answer to the call the assistant had just made. Worse, the stub is about
110 characters, so replacing a short result with it made the request BIGGER
while still counting as progress: a turn full of small results would stub every
single one and grow. An agent working on a live app reported that even an
eleven-character "exit code 0" came back as dropped, and it stopped issuing
calls on its own judgement rather than keep changing a repository it could no
longer verify. Nothing in Flightdeck told it, and nothing told you.

Three things now hold. The results of the calls the assistant just made are
never taken, so it can always read its own latest work. Only a replacement that
genuinely saves space is made, and the biggest result goes first - one
60,000-character file read is spent instead of destroying forty small results
to save the same room. And when a turn truly cannot fit, the run STOPS and says
so, in the panel: what was shortened, that the recent results were kept whole
and nothing was removed, and that anything after the last verified step is
unverified because the calls were real and may already have changed the tenant.
It is not asked for a summary it cannot produce, the turn is recorded as
interrupted so the next one reads it as cut off, and the notice is saved with
the conversation.

Two smaller things went with it. A provider rejection for length used to send
you to check the base URL, key and model id - settings that were never the
problem - and now says the context filled. And a screenshot can be larger than
the whole turn budget on its own, so one carried image is now spent before
older results are destroyed to buy room it had to free anyway.

## 2.45.22  (2026-09-21)

Asking you a question works. It never has. When the assistant put a multiple
choice question on screen and you picked an answer, the card said "Answered"
and the answer was thrown away one line after it arrived - so the assistant was
handed an error about its own configuration, decided the tool was broken, and
asked you the same question again as plain text. The card was telling the truth
about your click and nothing else. Both halves are fixed: the answer now
reaches the assistant, and 2.45.21 and earlier were wrong every single time.

A run that is waiting on you is no longer treated as a run that has stalled.
Any card left on screen for fifteen minutes - a question, an approval, a
consent - killed the work underneath it, and you came back, answered, and found
the run gone with a message saying the assistant had sent nothing. The
fifteen-minute watchdog exists to catch an assistant that has stopped talking,
not to put a clock on you, so it now waits as long as a card is waiting.

The read-back acknowledgement is gone, in every mode including Auto-run. There
is no card, no banner, no "one change at a time", and nothing is ever refused
for want of an acknowledgement. What replaces it is what was always underneath
it: every change is written onto its ticket automatically, as it happens, with
what was sent and what the service actually returned, and a change that fails
says so there. What you lose is the forced pause that made the assistant prove
the last change landed before making the next one. That pause did catch real
failures. You asked for it gone and it is gone; the record is not.

Low-risk agreements no longer read anything back either, and the approval card
now says so in as many words rather than promising a check that would not
happen. They are otherwise unchanged and in two places stricter than they read:
the agreement still ends the moment the fiftieth change lands rather than when
a fifty-first is attempted, it still ends if a change cannot be written to its
ticket, and it still makes agreed changes strictly one at a time.

Two smaller consequences worth knowing. A profile's Microsoft sign-in now has
four conditions that stop it following your portal session automatically
instead of five, the dropped one being "a change here has not been read back".
And automatic resume after a usage limit keeps a durable guard, rebuilt on
whether the run changed anything at all - the old one depended on the gate, and
the obvious replacement turned out never to fire. Any acknowledgement left
waiting on disk from an older build is cleared on first start.

## 2.45.21  (2026-09-21)

The read-back acknowledgement is gone from Approve and Read-only mode. You
approve every change as it happens there, so being asked to acknowledge it
afterwards was the same question twice, and a consent grant could leave a
profile refusing further changes. Auto-run keeps it exactly as it was: nobody is
watching there, and a change that quietly did not land is what it exists to
catch. If the assistant verifies a change anyway, that still goes on the ticket.

Autofill is fixed properly, including two faults 2.45.20 introduced. Editing a
profile that had a saved password threw, so the very recovery the warning told
you to use did nothing and the profile edit was never saved. A sign-in where the
password box appears on the same page was left filled but never submitted, or
not filled at all. And it could still resubmit: a portal that bounced to sign-in
and back re-armed every time, and each open tab on a profile had its own
watcher. There is now one budget per profile, shared by every tab, that a
navigation cannot reset, set to two attempts - under the three-strike lockout
used by US Government tenants, and still leaving you one try of your own.
Measured: a portal bounce ten times over went from ten submits to two, and one
press of Fill sign-in from two attempts to one.

## 2.45.20  (2026-09-21)

Two faults that made the app unusable, both found in live client work.

A Custom API turn failed outright whenever the assistant called several tools at
once and one of them returned a screenshot. The picture was inserted in the
middle of the answers, and this API shape requires the answers to follow their
calls unbroken, so the provider rejected the whole request. Nothing was missing,
it was out of order, and it happened every time because the assistant reads the
screen first. Screenshots now follow the whole batch, and every call is
guaranteed an answer however the turn ends - stopped, interrupted, or at its step
limit - so a batch can no longer be left half answered.

Autofill could resubmit a saved password over and over. A rejected sign-in gave
a fresh page, the once-only guard reset with it, and the password was filled and
submitted again, which stole focus back from whatever you were typing and, far
worse, counted another failed attempt against the account. It now submits once,
stops dead when a sign-in is rejected, and tells you the saved password was
refused and that autofill has stopped so the account is not locked out. Only you
can start it again, or a sign-in that works.

## 2.45.19  (2026-09-21)

The assistant follows the account you are signed in as. Sign in to a portal in a
profile as someone else and, if nothing is in flight, Flightdeck re-acquires its
own Microsoft sign-in for that profile as the same account and says so on the
profile chip and in the profile menu. Until now it kept renewing the token it
already had, so it could keep acting as an account that had since lost its roles
- which is exactly what happened, twice, with privileged reads failing for no
visible reason.

It will not switch under you. A run in flight, an unverified change waiting, a
low-risk agreement, a card waiting for an answer, or a held message all stop it,
and you get the mismatch and a one-click switch instead, so a run cannot start
as one account and finish as another. Mailboxes never follow: they keep their
own account and their residency pinning. The change is written to the audit log
and the open ticket, so which account made a change survives a switch.

Where two accounts are signed in to the same portal session, Microsoft will not
answer silently who is who. Flightdeck then checks only whether the account it
believes it is using has gone, and if so says so and offers the switch, naming
no account it did not actually read. Nothing is ever switched on an inference.

And a stale-identity or lost-role message now names the control and where it is,
instead of describing the problem and leaving you to find it.

## 2.45.18  (2026-09-21)

Every engine now reads a web page the same way, through Flightdeck's own
web_fetch. The assistant's built-in fetch is switched off, because it runs on
this machine and none of the address rules applied to it: it could reach
127.0.0.1, where the voice engine listens, or a cloud metadata address that
hands out tokens. Leaving it on would have made those rules real for Codex and
Custom API connections and merely a preference for Claude. Web search is
unchanged - it is answered on Anthropic's side and fetches nothing from here -
so the shape is search to find a source, then web_fetch to read it.

## 2.45.17  (2026-09-21)

Three things the assistant could not do, or did wrongly.

Read-only PowerShell is no longer mistaken for a tenant change. A loop, a
Write-Output beside a read, a variable assignment, a parenthesised property, a
pipeline into fl or select, a write-shaped word inside a quoted string, or
2>$null all used to arm the one-change-at-a-time gate and then block the next
real change, so operators were acknowledging changes that never happened. The
classifier now decides from what a command actually invokes, and still refuses
anything it cannot prove: a write hidden after a read, a write inside a loop,
iex, a redirect to a file, and aliases for things that write.

Questions the assistant asks now reach you. It would call for a structured
question, Flightdeck would hand the call straight back unanswered, and the run
would stall on an answer that could never come - with no card drawn at all in
Auto-run. Questions now appear as a card with each option as a button, a
free-text box for an answer that is not on the list, and the answer goes back to
the run in the same turn. When a question cannot be shown, the assistant is told
so rather than left waiting.

Custom API connections can read a public web page. They had no web access at
all, so an agent asked to check a published figure could only say it could not.
Every address is checked before the connection and again on each redirect, so
loopback, private ranges and cloud metadata endpoints are refused; no cookie,
authorization header or tenant token is ever sent; and page text comes back
fenced as untrusted data. The chip says which host was fetched, never the query
string. Not available to unattended runs, nor to the email, ticket and dashboard
agents. There is still no web search: the assistant will say what it could not
verify rather than assert a figure.

## 2.45.16  (2026-09-21)

A failed update check now says one short thing you can act on. GitHub answered
a routine check with a 504 and Flightdeck printed the entire error into the
version menu: the response body, every header including GitHub session cookies,
the stack, and local file paths, which then travelled into a screenshot.
Nothing the provider sends reaches the screen now; the detail goes to the log.
A single transient failure is also retried quietly twenty seconds later, so a
blip no longer raises a card claiming the update path is broken when it is not.

## 2.45.15  (2026-09-21)

Flightdeck now tells you what changed. Reopen it after an update and a card
shows the notes for every build you skipped, not just the newest one. The
version chip is a menu: check for updates, what is new in this build, and the
full patch history, newest first. History works with no network, because the
notes ship inside the app; it quietly fills in older builds from the releases
page when it can reach it. Every release from 1.0.0 onwards is there.

## 2.45.14  (2026-09-21)

A usage limit no longer kills the work: the turn says what happened and when the window reopens, queued messages are held rather than fired into a closed window, and a card offers waiting with a countdown or handing the work to another engine by name. Nothing switches engine by itself. Scheduled tickets go back in the queue instead of being parked as blocked. The audit line and ticket record now name the engine that made each change. The unverified-change gate survives a restart and shows itself, with an honest way out recorded as unverified.

## 2.45.13  (2026-09-21)

The Custom API engine can now hold a long job: it remembers its own tool calls across turns, survives throttling and dropped connections, explains argument mistakes, and has a context meter and compaction. The doctrine is lighter on every request with all safety sections intact. The change_ack read-back is now checked rather than taken on trust, on every engine. Background portal pages are no longer pinned for the whole session.

## 2.45.12  (2026-09-20)

Low-risk agreements are held back on the Custom API engine until its harness is stronger. Stop now works on that engine: it was throwing, so the conversation was never archived or cleared. A run that hits its step limit now reports itself as incomplete instead of finished. Also includes 2.45.11: private per-machine nav buttons bound to one profile, kept out of the repo and out of the installer, and workspace file tools now require a ticket.

## 2.45.10  (2026-09-19)

Flightdeck 2.45.10 fixes Terraform init for resumed agent conversations.

- Automatically passes a root-local backend.hcl when terraform_run init is called without backendConfigFiles.
- Keeps explicit backendConfigFiles support for fresh Claude, Codex, and Custom API sessions.
- Verifies the real Anthropic Claude SDK receives the updated Terraform schema.
- Adds regression coverage for the exact old-schema reconfigure call observed on FD-98.
- Validated with the complete automated regression suite and packaged-artifact inspection.

## 2.45.9  (2026-09-19)

Flightdeck 2.45.9 fixes Custom API identity and execution controls and completes Terraform backend initialization support.

- Shows the selected Custom API model instead of a stale Mercury fallback.
- Grounds Custom API responses in the configured provider and model identity.
- Only enables reasoning effort for connections that support reasoning_effort.
- Adds root-confined backendConfigFiles support to terraform_run init, including backend.hcl workflows.
- Validated with the complete automated regression suite and packaged-artifact inspection.

## 2.45.8  (2026-09-19)

Adds multiple named OpenAI-compatible Custom API connections with per-profile selection, encrypted credentials, isolated conversation history, optional reasoning and vision support, repository tools, Microsoft Learn search, longer tool runs, ACR remote builds, and full Flightdeck tenant tooling. Fixes Azure CLI windows that failed to appear, gives every Commercial and GCC High profile its own Azure CLI environment across Claude, Codex, Custom API, and Terraform processes, validates Azure Storage authentication before Terraform starts, and routes all engines through the ticketed Terraform runner with targeting, variable files, saved plans, and practical timeouts.

## 2.45.7  (2026-09-18)

Adds ticketed Azure Container Registry remote builds for Custom API and Codex agents, fixes packaged Azure CLI discovery for Terraform and profile authentication, and preserves Commercial/GCC High profile isolation throughout build and Terraform execution.

## 2.45.6  (2026-09-18)

## Flightdeck 2.45.6

- Fixes Azure CLI opening as a headless PowerShell process by explicitly creating a visible Windows console host.
- Titles each terminal with its Flightdeck profile so simultaneous tenant sessions remain distinguishable.
- Preserves per-profile Azure CLI credential directories and maps Commercial to AzureCloud/public and GCC High to AzureUSGovernment/usgovernment.
- Prefers a recorded Entra tenant GUID or valid tenant domain for az login; free-text profile labels no longer become invalid tenant arguments.

## 2.45.5  (2026-09-18)

## Flightdeck 2.45.5

- Restores cross-engine context automatically when a fresh Custom API conversation begins with a referential follow-up such as do it, retry, continue, or go ahead.
- Places the bounded durable handoff ahead of unrelated current-page context so agents continue the actual outstanding task.
- Separates Custom API conversation archives from Claude archives.
- Records Custom API turns under the correct engine name in durable handoff history.

## 2.45.4  (2026-09-18)

## Flightdeck 2.45.4

- Adds current Codex model selection for GPT-6 Astra and GPT-5.6 Sol, Terra, and Luna, with model-specific reasoning effort choices.
- Gives embedded Codex the same isolated Terraform lifecycle tool as Custom API agents, including Flightdeck approval gates and profile-bound Azure authentication.
- Makes Azure CLI launch failures observable and shows Azure login/target progress and errors directly beside the controls.
- Preserves a separate Azure CLI config, cloud, tenant, and bound subscription for every tenant profile.

## 2.45.3  (2026-09-18)

- Added GPT-5.3-Codex model selection with supported reasoning strengths.
- Fixed Custom API handoff, tool completion, reasoning effort, and text attachment handling.
- Custom API now returns a final status after tool-heavy runs instead of failing without an answer.

## 2.45.2  (2026-09-18)

Adds profile-isolated Azure CLI authentication and verified Terraform Azure targets.

## 2.45.1  (2026-09-18)

Defaults the Inception Custom API connection to Mercury 2.5.

## 2.45.0  (2026-09-18)

Flightdeck 2.45.0 production release. Adds a secure Custom API engine for OpenAI-compatible providers, including Inception, with API keys encrypted in Windows secure storage. Adds a restricted Terraform tool for custom agents with workspace containment, ticket tracking, approval gates, audit records, and plan-based read-back after apply.

## 2.44.3  (2026-09-18)

Flightdeck 2.44.3 production release. Adds per-connection Microsoft sign-out/switch controls, clearer account/tenant warnings, and role-loss 403 handling.

## 2.44.2  (2026-09-17)

Fixes Codex sign-in opening a Claude Code console: an engine you just chose is no longer undone by a screen update, and the accounts popover keeps the engine it was opened for.

## 2.44.1  (2026-09-17)

Every assistant setting is now separate per profile: engine, model, effort, mode, and the Claude and Codex account. Workspace views (Dashboard, Ticket Center, Playbook Center, Mailboxes) keep their own settings and share one account.

## 2.44.0  (2026-09-17)

Calendar edits for your own appointments, push-to-talk voice (portal jumps and dictation, transcribed locally), and a low-risk agreement that relaxes per-change sign-off in Auto-run for a fixed list of group and SharePoint changes. Plus sign-in hardening, current model picker, and review fixes.

## 2.43.1  (2026-09-16)

Fixes for 2.43.0 and 2.42.0.

BACKGROUND RUNS
- A scheduled run that FAILED was recorded as having succeeded: the status line read "finished", the audit line read "outcome done", the ticket went quietly back to pending, and the reason was thrown away. Failures are now reported as failures, with the reason, in the status line, the audit line and the log.
- The scheduler's diagnostics were never wired to anything, so timeouts, parked tickets and failed runs left no trace at all. They now reach the error log.
- The status line said "null" for the intake and fleet drift sweeps, which belong to no single ticket.

DASHBOARD
- The Dashboard was given the full tenant tool set by mistake, including Graph write, PowerShell, portal automation and shell, along with a prompt telling it that it was the signed-in administrator. It now has no tenant access at all: it reads tickets and nothing else.
- Opening Mailboxes, the Playbook Center or the Ticket Center while the Dashboard was open did nothing, and those buttons stayed dead until you clicked a cloud.
- A failed calendar read retried forever and showed only "Reading...". It now tells you what went wrong.
- Switching Claude account left the previous account's calendar on screen. Cached events are dropped when the account or the feeding mailboxes change.
- With more than one mailbox feeding the pane, every row names its mailbox even while subjects are hidden.

THE ASSISTANT
- A run could end itself over its own notes: any tool result that merely mentioned a lost connection counted as one. It now requires evidence that the result is actually a failure.
- Stop did nothing for the first seconds of a run, and could not stop a compact at all. A stopped compact also left the next unrelated error reported as "Stopped."
- A wedged run held the profile busy until the app was restarted. A run now ends itself after 15 minutes of complete silence.

MAILBOXES AND PRIVACY
- Drafting could be switched on for a mailbox pinned to another Claude account. It is now refused, matching the calendar toggle.
- A read that asked not to prompt could still raise a Microsoft sign-in window that named no tenant.
- Conversation history is kept per Claude account. Existing conversations stay exactly where they are.
- History, handoff notes, settings and the error log are written owner-only.

## 2.43.0  (2026-09-16)

Calendar, on a new Dashboard blade.

Your own day, read from a mailbox you switch on in Mailboxes. Nothing is on by default.

- New Calendar toggle on each mailbox. Switching it on asks Microsoft once for read-only calendar access. Switching it off drops the calendar sign-in and leaves your mail connection untouched.
- New DASHBOARD button in the banner: eight days, all-day items, and a filter for optional and recurring meetings.
- Meeting subjects are hidden by default and unhide for the session only. The blade stays on screen while you are sharing a tenant portal, so the default shows that the time is taken without naming who it is with.
- A mailbox pinned to another Claude account for data residency is refused, both at the switch and at every read.

Known: the calendar consent has not been exercised against a live mailbox yet. If your tenant refuses it, the toggle rolls back and names the permission an administrator needs to approve.

## 2.42.0  (2026-09-15)

Fixes a failure where an assistant run could keep going after Flightdeck had lost contact with it.

- If the agent started a background task, its turn ended and the background job then woke it again, every tenant tool came back "Stream closed" and stayed that way. One real run spent an hour in that state, and Stop could not end it. Background tasks are now off, Stop can kill a run outright, and a run that sees the failure ends itself with a clear message.
- Nothing escaped the approval gate during that window: only trivially safe commands ran locally, and every call needing a real permission decision was refused.

## 2.41.0  (2026-09-03)

Two fixes for agents working in GCC High.

- Exchange PowerShell: ps_connect_exchange failed with AADSTS65002, a preauthorization refusal, because the Exchange token was requested as the Azure CLI client. Exchange Online is a first-party resource, so which client may hold a token for it is Microsoft's decision and no consent or elevation can change it. Flightdeck now asks as the client the ExchangeOnlineManagement module itself uses. Existing profiles re-authorize silently against their current session.
- Playbooks: the library folder is now readable on every run, not only after you pick a playbook from the list. An agent that found its own playbook could previously read the guide and then be denied the files that guide told it to open.

## 2.40.0  (2026-09-03)

Fixes a bug that blocked every tenant-changing action for operators running the Codex engine.

- Codex: writes are unblocked again. Since 2.39.0, graph_write, azure_write, portal actions and PowerShell were refused before reaching Microsoft, with "MCP tool call requires approval, but approval policy is never", even after the change had been approved on a Flightdeck card. The setting meant to permit them was not a real setting and parsed into nothing. Flightdeck's own approval gate is unchanged and still raises every card.
- Portals: Microsoft Foundry added under a new AI group. ai.azure.com in Commercial, ai.azure.us in GCC High.

## 2.39.0  (2026-09-03)

Fixes Codex runs being blocked before they start.

A Codex run in Auto-run mode refused every cockpit tool with 'MCP tool call requires approval, but approval policy is never' - including read-only ones like the ticket list, playbook search and the handoff brief. Nothing could run.

Flightdeck was never telling Codex what its tools do. Without that, the MCP standard assumes the worst of every tool - that it changes things and reaches outside - so Codex asked for approval on all of them and had no way to be answered.

Each tool now describes itself honestly: the reads say they read, tools that write to your own machine or mailbox say so without claiming to be destructive, and the ones that genuinely change a tenant are marked as such. Flightdeck's own approval card is still what stops those - the description is advice to the client, not the control.

## 2.38.0  (2026-09-02)

Fixes shipped library files not being copied into your Playbooks folder (the library is not part of this public copy).

## 2.37.0  (2026-09-02)

Moving around a portal no longer counts as changing it.

Expanding a section, opening a tab, following a left-nav link or typing into a search box altered nothing, but still demanded a ticket, an approval card and a verified read-back. That is now exempt: portal clicks and typing take an intent, and navigation needs none of it.

The safeguards, because 'this is only navigation' is a claim:
- It defaults to change. Omit the intent, or pass something unrecognised, and you get the full ticket-and-approval treatment. The exemption has to be asked for.
- The claim is checked in the page, in the same step that would otherwise have clicked. A button, toggle, checkbox, menu item, select or javascript link called 'navigation' is refused with the reason, not clicked. Typing counts only in a box that filters what is shown, never a form field and never a password field.
- Anything the classifier does not recognise is treated as a change, so an unfamiliar control fails closed rather than open.

## 2.36.0  (2026-09-02)

Playbook library update (the library is not part of this public copy).

## 2.34.0  (2026-09-02)

An already-correct setting now costs nothing.

Building on the change gate in 2.33.0: the agent is told to read a setting's current value BEFORE writing it, and not to write when it already matches what the playbook asks for. Nothing is changed, so nothing needs acknowledging, and the step is still verified by the read.

This matters most on a tenant that is already partly configured. The gate arms on the call rather than on whether anything actually differed, so without this rule a redundant write would still cost a full acknowledgement, one per setting that was already right.

A step whose setting was already correct is still reported as done, never skipped silently: "already at the source value, confirmed by read" is the honest outcome, and on an existing tenant it is often most of the run.

## 2.33.0  (2026-09-02)

Verification between changes, and scrolling.

- ONE CHANGE AT A TIME. After any change to a tenant, the next one is refused until the agent has read that setting back from the service and you have acknowledged what it found. The acknowledgement says what was changed, what the tenant actually returned, and what is now different for users, and it lands on the ticket. It holds in auto mode, and the agent cannot clear its own gate. Built for greenfield builds, where thirty changes land in sequence and nothing else made anyone look in between.
- Agents can scroll a portal page. The element map only ever covered about one screen, so on a long Intune or Purview blade everything below the fold was unreachable and invisible.

## 2.32.0  (2026-09-02)

Agents can now scroll an admin portal page.

- The element map an agent works from only covered about one screen, and nothing moved the viewport, so on a long Intune or Purview blade every setting below the fold was unreachable and invisible. portal_scroll takes down, up, top, bottom, or brings a known element into view, and it handles the nested scrolling panels Azure, Intune and Purview actually use rather than the page itself.
- It changes nothing, so it needs no ticket and no approval. Scheduled background runs still cannot touch your live portal view.
- It tells the agent when the page did not move, so it stops instead of scrolling the same list forever.

## 2.31.0  (2026-09-02)

The Playbook Center agent can now read a held-back playbook update and recommend what to do about it, with your approval required in every mode.

- It sees what is waiting, why the update could not be applied, and what the shipped change was for.
- The diff is split into what was changed on this machine and what we changed since, so a two-line tenant customisation is not lost inside ordinary drift.
- It recommends keep mine, use shipped, accept the merge, or undo the merge. Nothing happens until you approve, including in auto-run. A scheduled run cannot do it at all.
- Backups are never written over, and undoing an automatic merge now keeps whatever was written since it landed.

## 2.30.0  (2026-09-02)

Playbook library update (the library is not part of this public copy).

## 2.29.0  (2026-09-02)

Every change to a tenant is now tracked in a ticket. graph_write, azure_write, ps_run, portal_click, portal_type and graph_elevate take the ticket the work belongs to, and a change without a valid open ticket in that profile's project is refused before the approval card is raised, in every mode. The card now shows the ticket, its title, what the ticket proposes, which change in the sequence this is, and how to roll it back. Every change, including one you reject, is written into the ticket. Read-only PowerShell still runs without a ticket. Also fixes the Codex context meter, which read 100% on a two-message conversation, and 40 more playbooks remediated and adversarially audited.

## 2.28.0  (2026-09-01)

Playbook library update (the library is not part of this public copy).

## 2.27.0  (2026-09-01)

Shipped playbook fixes now merge into playbooks you edited when the changes do not overlap: your previous copy is kept beside the file and the result is listed in Playbook Center for review, with a revert. When they do overlap the file is held back with the reason, and every held-back or merged file now lists what changed and why, generated from the change history. Fixes 2.26.0 reporting an edited file as held back when nothing newer had shipped. The Playbook Center agent can file tickets for playbook work, into its own project only.

## 2.26.0  (2026-09-01)

Playbook Center now tells you when an update was held back because you edited a playbook, shows the diff, and lets you take the shipped version (yours is backed up first) or keep yours.

## 2.25.1  (2026-09-01)

Playbook updates now actually reach you.

Until this release, the playbook library only ever gained NEW files. A playbook that already existed on your machine was never updated again, and a suite never gained even a new file - so every fix shipped after your first run stayed invisible, and the assistant kept executing whatever version was current on the day you installed.

Builtin playbooks and suites now track the shipped copy, the way the doctrine already did. Anything you edited yourself is kept and reported rather than overwritten. On this first update, where an older shipped file and your own edit cannot be told apart, your version is saved beside the new one as <name>.pre-2.25.1.bak.

## 2.25.0  (2026-09-01)

App fixes

- The assistant engine is now per profile. It was a single global setting, so choosing Codex in one tenant switched every other profile too - and because transcripts are stored per engine, that swapped the visible conversation out from under whoever was mid-task elsewhere.
- Codex no longer refuses reads that actually succeeded. Its prompt claimed every cockpit tool was approval-gated, which is false - only the tools that change something raise a card. Sitting next to an approval policy of never, that read as do not bother, so Codex would call the cross-engine handoff, receive the brief, and then report it as blocked.
- Update checks now run hourly instead of every six hours, and when a build is downloaded and ready you get a desktop notification. Once per version - it will not nag you every hour about a build you have not restarted into yet. Clicking it brings Flightdeck forward, where the restart control is.

## 2.24.0  (2026-09-01)

Handoff, layers 2 and 3.

The assistant now records every completed turn - on both Claude and Codex - into one shared per-profile note: what was asked, what was answered, which tools ran, and which of them WROTE. It is written by the app rather than the model, because an engine that has run out of usage cannot summarize itself, and it survives New conversation.

assistant_handoff now also surfaces the state that outlives any conversation: the open tickets for the profile and the tenant-state ledger, with the instruction to read the ticket rather than a summary of a conversation about it.

Why it matters: a transcript records that the assistant SAID it disabled 14 guests. The note records that graph_write actually ran twice on a turn that was then cut off - so the engine picking up knows there is something to go and verify.

## 2.23.0  (2026-09-01)

Cross-engine handoff.

HANDOFF. When one assistant engine runs out of usage mid-task, the other can now pick up. The receiving engine reads the previous engine's conversation itself and builds a brief - the request that was never answered, the recent exchanges, and a compressed trace of what came before - rather than replaying a transcript that would fill its context window. It is presented as history to verify, not as fact, because the previous engine may have been interrupted part way through a change.

## 2.22.3  (2026-09-01)

Codex now actually launches.

2.22.2 fixed the binary path but Codex still failed with the same error. Two further faults: the Windows sign-in built a command line cmd.exe could not parse (node escapes embedded quotes in a way cmd does not understand), and the Codex SDK resolved the binary to an in-archive path of its own accord, which no path fix on our side could reach. Both corrected, and the sign-in command was verified running the binary end to end.

## 2.22.2  (2026-09-01)

Fixes Codex failing to launch in 2.22.1.

The bundled Codex binary was resolved to a path inside the app archive, which no operating system can execute - launching it failed with 'is not recognized as an internal or external command'. The binary itself shipped correctly; only the path was wrong. Now resolved to the unpacked copy.

If you installed 2.22.1 and Codex would not start, this is that fix.

## 2.22.1  (2026-09-01)

Codex as a secondary assistant engine.

- Adds OpenAI Codex alongside Claude as an assistant provider, so work can continue when Claude usage limits are reached. Accounts are managed the same way Claude accounts are, per provider.
- First use surfaces the engine choice rather than hiding it behind the settings gear.
- Each engine keeps its own conversation history and its own unsent draft per profile, so switching providers never puts one provider's half-written message in front of the other.

## 2.22.0  (2026-09-01)

Adds Codex as a backup assistant engine alongside Claude.

- Switch between Claude and Codex from the existing assistant controls.
- Sign in to isolated Codex account slots from Flightdeck.
- Use the same Flightdeck tools and approval gates with either engine.
- Keep Claude and Codex conversations and session state separate.
- Package the Codex runtime with the Windows installer.

After updating, select Codex as the Engine and use the assistant account menu for the one-time Codex sign-in.

## 2.21.5  (2026-08-31)

Fixes the dead click band at the top of portal pages - for real this time.

Microsoft's admin portals declare their own title-bar drag regions for PWA window-controls-overlay mode, and inside Flightdeck's frameless window those registered as the actual window caption: clicks on the portal's search row vanished, double-clicking it un-maximized the window, and right-clicking it showed the system menu. Flightdeck now neutralizes drag regions in every portal page, on every navigation.

Also restores dragging the window by the whole top bar (2.21.4 had confined it to the logo while the app's own chrome was under suspicion - it was innocent).

## 2.21.4  (2026-08-31)

Targets the dead click band near the top of portal pages on multi-monitor, mixed-DPI setups.

- The window drag region is confined to the brand mark in the top-left, so a misplaced OS caption region can no longer cover a window-wide band. Drag the window by the logo.
- Portal view input regions are refreshed whenever the window is maximized, restored, or changes displays.
- Ctrl+Shift+L forces a layout reset and writes a geometry snapshot to the diagnostics log.
- Right-clicking a dead area now records exactly where the OS believes the title bar is, so the next report of this pins the cause.

## 2.21.3  (2026-08-31)

Playbook library update (the library is not part of this public copy).

## 2.21.2  (2026-08-31)

Fixes clicks landing above where they were aimed.

If you drag the window between monitors with different display scaling, Windows does not resize the reserved caption strip, and the client area ends up offset from where the page is painted. Clicks then land about a title-bar height above the target: portal tabs respond only along their bottom edge, controls just under the banner are dead while the row below works, and dropdowns select the wrong item or nothing.

The caption overlay is now re-asserted whenever the window moves or the display layout changes.

Also: the app measures its own chrome instead of reserving space from hard-coded constants, and every portal layout is written to flightdeck-errors.log so this class of problem can be diagnosed from the log.

## 2.21.1  (2026-08-31)

Assistant fixes and a resizable message box.

- A message sent from the popped-out assistant is no longer missing when you dock it again. The transcript is re-read on the transition, carrying across a reply still streaming and anything queued behind it.
- A half-written message no longer follows you between profiles. Each tenant keeps its own draft.
- The Files panel close button no longer needs a second press.
- The message box is resizable: drag the divider above it, double-click to reset. The height is remembered.

## 2.21.0  (2026-08-31)

Agent-drafted email, behind two independent layers.

- An agent can draft an email into a mailbox you name. It creates a draft and nothing else; there is no send path.
- Layer 1: a per-mailbox Drafts switch on the Mailboxes page, off by default. The OAuth scope follows it, so a mailbox that is off holds a read-only token and cannot be written to at all.
- Layer 2: every draft raises an approval card showing the mailbox, recipients, subject and full body. It appears in auto-run mode too; read-only mode refuses, and a background run never drafts.
- If you have not said which mailbox, the agent has to ask. It is refused before a card is raised, so you never approve an email whose destination is undecided.
- Replies are drafted into the original thread.

Also in this release, from 2.20.1: saved window position is validated against connected displays, so undocking cannot strand the window off-screen.

## 2.20.0  (2026-08-31)

## 2.10.1  (2026-08-29)

## 2.10.0  (2026-08-29)

## 2.8.1  (2026-08-29)

## 2.8.0  (2026-08-29)

## 2.7.0  (2026-08-29)

## 2.0.2  (2026-08-28)

Your connected mailboxes are now readable from any assistant, not just the Mailboxes workspace. Regulated mailboxes stay locked to their assigned Claude account.

## 2.0.1  (2026-08-28)

Fixes a startup crash in the 2.0.0 build and preserves saved passwords during migration from CloudCockpit.

## 2.0.0  (2026-08-28)

Rebrand from CloudCockpit to Flightdeck. Existing CloudCockpit installs keep their data; the new Flightdeck app migrates your profiles, mailbox connections, sign-ins, and history on first launch.

## 1.14.4  (2026-08-28)

Assistant shows a session context-usage meter (how full the context is, not cost) and a Compact button to shrink the conversation's context.

## 1.14.3  (2026-08-28)

Assistant now uses only its scoped tenant/mailbox tools (never your personal claude.ai connectors), knows the current date and time, timestamps each message, and shows rotating thinking words in the chat.

## 1.14.2  (2026-08-28)

Email agent now searches all connected mailboxes and resolves a mailbox by org name, email, or domain (e.g. contoso.com). Auto-updates from earlier 1.14.x.

## 1.14.1  (2026-08-28)

## 1.14.0  (2026-08-28)
