# Design decisions

Significant design and architecture decisions, newest first. Each entry says
what was decided, what else was considered, and why. The code comments at the
places named carry the detail.

## 2026-12-23 - The Section 9.6 guard's shell reading is best effort

**Decision.** The guard (`src/service-guard.js`) keeps its hand-written reader of
bash and zsh. Two rounds of fixes taught it case items, fish and wsl, quoted and
backtick substitutions, here-documents, ANSI-C strings, arithmetic and command
position, and it refuses as "unchecked" what it sees it cannot follow (an unclosed
case, a stray `)`, a nested escaped backtick, an ANSI-C escape it cannot decode, a
wsl option it does not know). After that round it is documented as best effort in
SECURITY.md rather than extended for each new spelling. Behind the reader sits a
backstop: a guarded command written out anywhere in a shell command's text is
refused as "unchecked" while a client is restricted, even where the reader found
no way it runs (`guardedText`). Where the reader must choose between reading
something strictly and as a guess, it reads strictly unless the program is known
not to be a shell. After round 5 (2026-12-23) further spellings are left to the
backstop rather than fixed one by one.

**Considered.** Fixing every spelling each review finds (every round so far found
more, and some fixes broke ordinary commands such as heredoc commit messages);
refusing any shell command with a construct the reader cannot model while a client
is restricted (would refuse most real scripts); a real shell parser (a larger change
of its own, still open).

**Why (backstop).** Each review round found another way text reaches a shell (a
process substitution, `git --config-env`, `printf` escapes, a here-string); matching
the command's own text catches every such spelling while the command is written
out, at the cost of refusing a commit message or PR body that quotes one, only while
a client is restricted.

**Why.** Refusing commands while a client is restricted is a backstop, not the only
control: in Approve mode every shell command raises a card the operator reads, and
graph_write and azure_write, which most changes go through, are read from their
method, path and body. Over-refusal in the reader blocks real work for restricted
clients, so each new fail-closed rule is weighed against ordinary commands.

## 2026-12-22 - The shell Terraform and AWS refusals stay best effort

**Decision.** The checks that refuse Terraform and the AWS CLI inside a shell command
(`shellInvokes` in `src/assistant.js`) keep reading the text with patterns. After the
POSIX review they look past wrappers, shell keywords, redirections, quoted
VAR= prefixes, eval, find -exec and command substitutions, failing closed where a
substitution could be the command word. They do not see a name held in a variable,
a backslash escape, a `${VAR:-default}`, an alias, a function or a script file, and
SECURITY.md lists that as a known gap.

**Considered.** Adding each new spelling as it was found (four review rounds in a row
found more), refusing every command whose program name is computed at run time
(would refuse `"$PYTHON" script.py` and `$EDITOR` in every mode), and a real shell
parser (a larger change of its own).

**Why.** It is a second line, not the gate: in Approve mode every shell command raises
a card, and `terraform_run` with the profile's isolated credentials is how Terraform is
meant to run. The Section 9.6 guard, which refuses in every mode, was fixed for
loops, conditions, redirections and nesting in the same PR, and fails closed when a
script nests too deeply to read.

## 2026-12-22 - macOS and Linux builds

**Decision.** Branch feature/cross-platform-foundation starts the ports. One module,
`src/platform.js`, answers "which OS is this" for the rest; features with a
Windows-only implementation say they are not available rather than fail. Installers
are built by a `desktop` job in the Release workflow, on GitHub's macOS (Apple Silicon:
dmg and zip) and Linux (x64: AppImage and deb) runners, after the Windows build job has
passed every gate, and kept as workflow artifacts (installer-mac, installer-linux) for a
week. They are not published: the publish job takes only the Windows files and does not
wait for the desktop job, so a failed macOS or Linux build never holds up a Windows
release. The macOS build is signed ad hoc (Apple Silicon runs nothing unsigned) and the
job verifies that signature; it is not signed with a Developer ID or notarized. Updates install themselves only on Windows and from a Linux
AppImage; an unsigned Mac build cannot (Squirrel.Mac checks the signature), so a Mac
copy is updated by hand. Voice input is Windows-only until there are pinned
whisper.cpp builds for the others. On Linux, a secret is stored only in a named secret
store (libsecret or KWallet); safeStorage's "basic_text" fallback counts as none. Unit
tests run on Linux in a new Portable check workflow, reporting without failing until
the Windows-path assumptions in the tests are fixed; Linux only, since macOS minutes
cost ten times as much.

**Considered.** One combined build job per OS running every gate (three times the
minutes, and the signed-in gate is per commit, not per OS). Shipping x64 Macs too (npm
installs only the host architecture's bundled claude and codex binaries, so an x64
build on an arm64 runner would ship without them). Disabling Chromium's sandbox for
the AppImage (refused: the sandbox is a control this app relies on).

**Why.** The operator asked for macOS and Linux versions and installers for all three.
The Windows gates stay the gate; the new jobs only build what that commit already
passed. Publishing a macOS or Linux build waits on the open items in the backlog: the
file fence and command gates reviewed for POSIX, and a real run on each OS.

## 2026-12-22 - The public copy publishes its own releases

**Decision.** This public repository publishes installers as its own GitHub releases, and
builds from it update from them, with no token. `FEED` in `src/release-feed.js`,
`build.publish` in package.json and `GH_REPO` in the three release scripts all name
`LlotdBTZ/MS-Dev-Console`, and a unit test fails if any of them names another repository,
so a refresh from the private fork cannot quietly bring its repository back. The
private-feed code (the gh token read) stays in place, switched off by `private: false`, so
refreshes merge with few conflicts. Releases keep every gate the private fork has, the
`smoke:signed-in` commit status included, recorded here by running `npm run smoke:release`
from this checkout.

**Alternatives considered.**
- No installer, build from source only: the previous state. It asks every user to build
  and to assemble the speech-to-text files by hand.
- Releases without the signed-in gate (public commits differ from the private fork's, so
  the private fork's pass does not carry over): rejected, because a public installer reaches
  people the maintainer cannot ask to roll back.
- Removing the token code here: a smaller file, but every refresh from the private fork
  would conflict in it.

**Why.** An installer is what someone trying the app needs, and a public feed needs no
GitHub sign-in on their machine. Builds from this repository and the private fork share the
app ID and data folder, so installing one over the other replaces it and moves that copy to
the other feed; the maintainer keeps the private build on their own machine.

## 2026-12-21 - Layout pass: where the mode lives, two panes, a shorter header

**Decision.** Shipped in 3.7.46.
- The assistant's mode (Approve, Auto-run, Read-only) is a picker in the composer, not
  behind the settings gear. Auto-run is drawn in the warning colour, but only for agents
  that can change something (not the Dashboard, Ticket Center or Mailboxes). The tenant
  composer's placeholder names the profile and cloud.
- Each Center's intro paragraph is folded behind "About ...". The Dashboard's note on why
  meeting subjects are hidden stays in view, because it explains something that looks
  like a fault.
- The Playbook and Ticket Centers show the list beside the open item when the stage is
  980px or wider, and one at a time with Back below that. The width is the stage's, not
  the window's, because the assistant and Files panels take a large share of the window.
- The header is shorter, not one row: the portal strip is 36px (banner 80px) and Copy
  address and Open in browser sit in a "..." menu. Width tiers at the end of `style.css`
  keep the right-hand controls in view on narrow windows.
- Ctrl+Shift+P opens the palette as a recent-profiles switch (taken from portal pages, as
  Ctrl+K is). Other profiles whose assistant is simply working show as a grey count on the
  profile chip, which is deliberately not the attention dot.

**Alternatives considered.**
- A literal single-row header: the bar is the Windows title bar, fixed at 44px by the
  caption-buttons overlay, and the portal tabs do not fit beside the controls already there.
- A left icon rail for Files, Mailboxes and Terminals: it changes how main places the
  portal, which is too risky to do without seeing it.
- Layout remembered per profile: an audit found the panel open flags and widths drive
  portal placement in main, and the chat width is app-wide on purpose (`src/chat-width.js`).
  Switching profile leaves the panels as they are, so nothing is lost today.
- A new shortcut and overlay for the quick switch: the existing palette already has the
  input, the list and the portal-hiding overlay. Ctrl+Tab is taken by tab cycling.
- Lighting the chip for a working run: 3.7.26 left it off on purpose, since a run going
  needs nothing from the operator.

**Rationale.** The mode decides whether the next message can change a tenant, so it is
read at the moment of sending. The header work came from measuring, not guessing: at the
default 1440px window the controls overflowed the bar by 95px, because Windows draws the
caption buttons over its right edge (assumed 138px wide, not yet confirmed on a real
window). Every width tier was sized from the real page laid out at 12 widths from 1000
to 1920px. Nothing here has met a real window or a TEST tenant yet: the live checks are
open P1s in the backlog.

## 2026-12-21 - Links to another admin center open as tabs, other popups stay windows

**Decision.** A plain link (no window features or name) from a portal to the
exact https host of one other catalog portal opens a tab in the same profile,
at the linked address. Every other new-window request keeps the 620x720 popup.
One tab per second per page and at most 12 open tabs; past that, a window.

**Alternatives considered.** Send every popup to a tab (breaks sign-in and
consent popups, which need `window.opener`); reuse an open tab of the portal
(would navigate away from the operator's work).

**Rationale.** "All admin centers" opened Exchange in a loose window outside the
tab bar. Routing on a plain link to an unambiguous catalog host fixes that
without touching flows that wait on the popup. Restoring the deep link after a
restart is not done: the tab list stores the portal, not the address.

## 2026-12-18 - The PR check starts the app, secrets are scanned in CI, large files shrink by moves

**Decision.** The PR check runs the smoke test on GitHub's Windows runner. A
separate workflow runs gitleaks on every PR and push to main, docs included,
from a release binary checked against a pinned SHA-256. docs/ROLLBACK.md says
how to pull a release and go back. A change that reaches a tenant is done only
after a TEST tenant has seen it. `src/assistant.js` and `src/main.js` shrink by
moving self-contained parts out verbatim, starting with the PowerShell read-only
classifier (`src/ps-read-only.js`) and the fence's path rules
(`src/path-rules.js`).

**Why.** The smoke test ran only at release, after the merge, or on the
operator's PC, where its windows interrupt their work. The gitleaks hooks live
outside the repo, so a fresh clone has none. Releases had been going out faster
than their features met a real tenant. The classifier decides which commands
need no approval card and had almost no tests of its own.

**Alternatives considered.** Running the app tests in Docker, a VM or a hidden
Windows desktop: containers cannot show a Windows app, a VM is a second machine
to keep signed in, and the operator judged a hidden desktop not worth it. The
gitleaks GitHub Action: one more third party holding the job token, for one
command. Rewriting the two large files: the risk is in exactly the code that
guards tenants.

**Consequences.** Each code PR uses a little more of the Actions allowance, and
Windows minutes count double. The gitleaks version and hash are raised by hand.
Neither check blocks a merge: the plan has no required checks for a private repo.
`smoke:release` still needs the operator's PC and opens a window.

## 2026-12-18 - The signed-in release test is one command, its tenant chosen once

**Decision.** `npm run smoke:release` (`scripts/smoke-release.js`) starts the
dev copy from the checkout, opens the TEST tenant, sets Claude and Approve
mode, runs `smoke:signed-in`, puts the settings back and quits the app. The
operator chooses the TEST tenant once, at a terminal, confirming by typing
TEST; the choice (profile id, tenant, the tenant id from the sign-in's token,
the account's domain) is kept in the dev copy's data folder, not in git, and
stops standing if any of them changes. An unconfirmed Microsoft sign-in stops
it, and the test checks before every message that the chosen profile is on
screen, on Claude in Approve mode. It passes only once GitHub holds the result.
The gate is unchanged.

**Why.** By hand it was four steps and two windows for every release, which is
how it came to be skipped. Starting the app itself also closes a hole: the
test could not tell which code a running app had been started from, or that
its packages were older than package.json.

**Alternatives considered.** An override for the gate: the test is the only one
that shows approval cards work with a new engine. Running it in CI: that needs
a tenant's and a Claude account's sign-ins stored at GitHub. Choosing the
tenant by name or picking the first profile: the dev copy can hold client
profiles, and the test reads from whichever tenant it opens, so neither a
script nor an agent may choose.

**Consequences.** It needs the operator's PC, unlocked sign-ins and some Claude
usage, and it opens a window for a few minutes. An expired sign-in stops it.
The test tenant stays the dev copy's last-used profile, since going back would
open a client's tabs.

## 2026-12-17 - The installer stays unsigned

**Decision.** The installer and its updates stay unsigned: no signing
service, no certificate, and no `publisherName`, so electron-updater checks
only the sha512 in the release's own `latest.yml`. The risk this leaves is
accepted and stated in SECURITY.md: whoever can publish to the repo controls
the next update. The owner's GitHub account (strong 2FA, its tokens and
devices reviewed) and the release gates (D: Releases built in CI; D:
smoke:signed-in gates every release) are what guard it.

**Why.** Only the operator installs the app, on their own PC, so SmartScreen
reputation and endpoint rules for unsigned files do not apply, and updates
through electron-updater raise no SmartScreen prompt. Signing would add update
integrity only if the key sat outside the reach of whoever can publish. In CI
it cannot: the key would be a repo secret, and on the free plan for a private
repo there are no branch protections or required reviewers, so anyone who can
push to main can run a workflow that uses it. A key kept only on the
operator's PC would mean signing each installer by hand after the CI build
and regenerating `latest.yml` and the blockmap, undoing the CI release.

**Alternatives considered.** Azure Artifact Signing ($9.99 a month; open to
individuals in the US and Canada only): a monthly cost the operator does not
want for a personal tool, and the CI key-reach problem above still applies.
An OV certificate (about $220-$510 a year, key on a hardware token or cloud
HSM): cost, and awkward to use from CI. A self-signed certificate trusted on
the operator's PC: no cost, but the same key-reach problem, and a root
certificate added to Windows would let anyone holding its key sign software
that machine trusts.

**Reopen it when** someone else installs the app, it runs on a managed
machine whose endpoint rules may block unsigned executables, the repo goes
public (free signing programs such as SignPath Foundation are for open-source
projects), or GitHub's plan gains branch protection or environment reviewers
for this repo, which would let a CI key be kept from a mere push.

## 2026-12-17 - smoke:signed-in gates every release

**Decision.** No release is published unless `npm run smoke:signed-in` passed
on the exact commit being released. The test posts its result as a GitHub
commit status (context `smoke:signed-in`, description only "N/M checks
passed") on a clean working tree whose commit is on GitHub: `pending` when
it starts, then success or failure, so a run that is killed or hangs closes
the gate rather than leaving an earlier success standing; `scripts/release.js` reads the commit's statuses before
building and refuses unless the newest `smoke:signed-in` one is a success
(`scripts/signed-in-gate.js`). A dry run, or an unticked Publish, only warns.
There is no override. The Release workflow's token gains `statuses: read`.

**Why.** It is the only check that runs real agent turns (the gate, cards,
the popout, the bundled CLI), and it was skipped for 3.7.39 and 3.7.40 to
3.7.42, while the frames, pointer tools and fuses all change what a turn
touches. It cannot run in CI: it needs a signed-in test tenant and a Claude
account. A commit status carries its result to wherever the release runs,
local or CI, pinned to one commit, without a file committed after the fact.

**Alternatives considered.** A record file in the repo: committing it makes a
new commit the record does not describe. A tree hash instead of a commit: a
docs change would not need a re-run, but a status is simpler and exact. A
checklist step or a prompt in release.js: that is what was skipped. An
override flag: the point is that it cannot be skipped quietly; if one is ever
needed, it should be a decision of its own.

**Consequences.** Every commit that is released needs its own run, so a
docs-only commit merged after the run means running it again. The test cannot
see which code the running app was started from (the installed build refuses
the debugging port, so it is always a source run); the checklist says to
restart after pulling. The status is posted with the owner's gh token, and
holds no tenant data.

## 2026-12-17 - Releases built in CI, published only when asked

**Decision.** Releases are built by `.github/workflows/release.yml`, started
by hand on main. Its build job (Windows, read-only token) fetches the
speech-to-text files, checks them against the app's own pins, runs
`npm run smoke`, then `scripts/release.js --ci`: the same gates as a local
release, and the build. Its publish job (Linux, the only write token) runs only
when Publish was ticked, and creates the release at the commit that was built.
`npm run release` stays as the fallback. The speech-to-text files (not in git)
live as a zip on the `vendor-whisper-b5130` prerelease; `scripts/vendor.js`
fetches them and every build, local or CI, checks them with
`verifyEngineDir` against PINS in `src/voice-engine.js`, the check the app
runs at launch. This reverses the 2026-12-02 entry's rejection of building in
Actions; the PR check still builds nothing.

**Why.** A release built on the operator's PC carries whatever is on that PC:
a compromised machine, a stray local change in a gitignored file, or a
different `vendor\` would ship to every installed copy, and nothing records
what was built from what. Nothing checked `vendor\` at all before this (the
upstream build gate that did was not recovered). In CI each release comes from
a clean machine, from the commit on main, with a log, and smoke runs on a
machine that is not the developer's.

**Alternatives considered.** Rebuilding `vendor\` from the upstream downloads
on the runner: the Visual C++ runtime DLLs come from the machine's Visual
Studio, so the runner's would not match the pins. Tag-triggered releases: a
tag pushed by mistake would publish to every installed copy. Removing
`npm run release`: no way to release when Actions is down. Build provenance
attestations: not available for private repositories on this plan.

**Consequences.** About 15-20 billed Windows minutes per release (Windows
counts double on a private repo); the publish job runs on Linux. The vendor
prerelease must never become a full release (installed copies would read it as
the latest) and its asset is never replaced; a new whisper build gets a new tag
and new PINS. A dry run (`--dry-run`, or an unticked Publish) of a version
already released now builds with a warning, so main can be checked any time.
The installer is still unsigned, so integrity on install still rests on the
sha512 in `latest.yml` (see The installer stays unsigned).

## 2026-12-17 - Dependabot alerts and weekly version updates

**Decision.** Dependabot alerts are on for the repo (a repo setting, not in
git). `.github/dependabot.yml` opens weekly, grouped version-update PRs for npm
and GitHub Actions. Agent SDK patches, the Electron stack (electron,
electron-builder, electron-updater, @electron/*), other npm minor/patch updates
and the actions each get one PR. Agent SDK minors and every npm major come one
PR each: the Claude and Codex SDKs are 0.x, where a "minor" can break (codex-sdk
0.173 did), and a major is a deliberate upgrade. Every update waits 7
days after its release (`cooldown`). Dependabot security updates (automatic
PRs for alerts) stay off.

**Why.** `npm audit` runs only when a PR or release does, and it never sees
Chromium fixes: Electron sat at 45.6.1 while 45.7.0 and 45.8.0 shipped
Chromium security backports (bumped by hand in #171). The SHA-pinned actions
in pr-check.yml never move on their own. Alerts report new advisories as they
are published; version updates keep pins from going stale.

**Alternatives considered.** No cooldown (Dependabot's default is 3 days): a
hijacked npm release is usually pulled within days, and a week's delay costs
little against what the app holds. Ungrouped PRs: one per package each week,
each running the Windows PR check against the private repo's minutes. Security
updates on: the first scan's 27 alerts are all in build tools
(tar, minimatch, glob, semver under electron-builder), accepted in the
2026-12-02 entry (releases gate on shipped packages); their fixes are majors
the builder does not support, so the PRs would fail.

**Consequences.** Merging an agent SDK PR or an electron PR needs
`npm run smoke:signed-in` (and for electron, a packed build's fuses read back)
before the next release; the PR check runs no agent turn and builds nothing. The open build-tool alerts stay listed until electron-builder
moves to tar 8.

## 2026-12-17 - Electron fuses on the installed build

**Decision.** `build.electronFuses` in package.json sets the installed exe's
fuses at build time: run-as-Node, `NODE_OPTIONS` / `NODE_EXTRA_CA_CERTS` and
`--inspect` are off; cookie encryption, embedded asar integrity and
asar-only loading are on. `grantFileProtocolExtraPrivileges` stays on.
tests/unit/invariants.test.js pins the whole set. An installed build also
exits at once when started with `--remote-debugging-port` or
`--remote-debugging-pipe` (top of `src/main.js`), which are Chromium's and
covered by no fuse; there is no opt-in, and source runs keep them for the
smoke tests.

**Why.** The app holds sign-in sessions and tokens for client tenants. With
the default fuses its own exe was a ready tool for reaching them: started as
plain Node (`ELECTRON_RUN_AS_NODE`), with code loaded into it (`NODE_OPTIONS
--require`), or with a debugger attached (`--inspect`, or Chromium's remote
debugging port). app.asar could be edited, and Chromium kept portal cookies in
plaintext on disk (checked: a test cookie's value was readable in the Cookies
file), so any copy of the data folder (a backup, a synced or imaged profile)
carried live sessions.

**Limits.** This raises the bar; it does not stop a program already running
as the operator. Such a program can decrypt the cookies itself through DPAPI,
as infostealers do. The install is per-user (`perMachine: false`), so it can
also replace the exe with an unfused Electron of the same version. And asar
integrity covers app.asar only: the packages in `build.asarUnpack`
(`@modelcontextprotocol/sdk`, the agent SDKs, jszip, node-pty, vendor) load
from app.asar.unpacked, which nothing checks (see the backlog). Cookie encryption
protects copies of the data, not a live session on a compromised account.

**Checked on a packed build** against a throwaway data folder: each of the
three launch routes did nothing, a cookie was stored encrypted (`v10`), a
plaintext cookie written before the fuse was still read after it (so an
update keeps every sign-in), and an archive with one header byte changed was
refused at startup, as was a start with either debugging switch (before any
data folder was created). The agents are unaffected: claude.exe and codex.exe are
native binaries, and Codex reaches the app's tools over in-process HTTP, not
a Node child.

**Consequences.** Cookie encryption is one-way: a build without it cannot read
the encrypted cookies, so going back to an older version (or dropping the fuse)
signs every profile out. Smoke tests run the dev electron.exe, which has no
fuses, so a fuse change needs a packed build checked by hand.

**Alternatives considered.** Turning `grantFileProtocolExtraPrivileges` off:
the main window loaded blank (index.html failed with ERR_FILE_NOT_FOUND). Doing
it means serving the renderer from a custom protocol instead of `file://`
(see the backlog). Leaving cookie encryption off to keep downgrades possible: the
plaintext sessions are the bigger risk.

## 2026-12-17 - Pointer tools: real clicks and typing at a point on a screenshot

**Decision.** Two tenant-agent tools, `portal_click_at` and `portal_type_at`,
act at a point on the latest screenshot, sending trusted mouse and keyboard
events through the Chrome DevTools Protocol (`wc.debugger`, attached for one
action only, with focus emulated so the operator's focus is never taken). A
point is taken only from the tab's latest screenshot (an id from current_page
with `screenshot: true`, or from the last pointer action), at most 2 minutes
old, with the page still at its address; every other portal action makes the
picture stale (`src/portal-pointer.js`). Before sending, the node under the
point is found with `DOM.getNodeForLocation`, followed into cross-site frames
through their own sessions; every frame up to the top must pass the step-1
frame rules, and the control is judged in its own frame with the same
NAV_CLASSIFY / NAV_CLASSIFY_INPUT checks as portal_click and portal_type.
Password fields and non-fields are refused for typing, and with intent
"navigate" only Tab or Escape may follow the text (Enter can submit a form, an
arrow key can pick an option). Just before sending, the control's frame is
guarded (a window capture listener cancels any trusted press, release or click
whose target is outside the judged control) and the point is hit-tested again;
a different node there means nothing is sent. Delivery of a click and focus
for typing (in a frame that has the focus) are checked afterwards; a click
that went astray is reported as sent but not delivered, and one whose page was
replaced straight after (a click that navigates) as done but unconfirmed. The
guard comes off in a finally, and takes itself off after 15 s regardless. Every
pointer change the gate lets through is recorded against its exact arguments
(`_pointerPins`, like app_action's pins), and the tool refuses one with no
record. On a card, the point is hit-tested first, the card shows the control
actually there, and the record holds that element's identity (frame id and
the browser's node id) with its label; the approved call refuses if the
element under the point is not that one. An approved point is held to 10
minutes from its screenshot instead of 2, since the card may wait. Each
result returns a fresh screenshot and id. Gating is portal_click's: intent,
ticket, card, the per-turn cap, Read-only and background refusals.

**Alternatives considered.** `wc.sendInputEvent` (needs the window focused for
keyboard input, so it would take focus from the operator). Clicking by script
at `elementFromPoint` (not trusted, and cannot see into cross-site frames).
Gating every pointer click as a change (an approval card for every tab
switch). Matching iframe elements to WebFrameMain objects by URL (ambiguous).

**Rationale.** The element map misses controls drawn without a role, on a
canvas or in custom widgets, and some controls ignore a scripted click. A
person works from what they see, and so can the agent. The screenshot id and
the in-page checks keep a point from landing on something other than what the
agent looked at, or in a frame the map would not have shown. Known limits: the
browser routes the real click by its own hit test, which can briefly differ
from the DOM's. A misrouted click inside the judged control's frame is
cancelled; one routed into a different frame cannot be stopped from here and
is only reported (the re-check just before sending keeps that window small). The approval card shows the control's
tag and label, not a crop of the screenshot.

## 2026-12-17 - Portal tools map and act inside embedded frames, including Azure blade frames

**Decision.** portal_snapshot (and the map each action returns) covers the top
document and every embedded frame on screen whose own address, and every
ancestor's, passes `isDrivableFrameUrl` (`src/capture.js`). The top document
is mapped with refs from 0, frames with refs from 160; the top document gives
up all but 100 of its 160 only when frames add elements, and only refs in the
range a frame was given are taken from it. A frame counts as on screen when an
IntersectionObserver probe inside it sees part of its viewport in the top
page's (in a hidden view nothing renders, so all frames are taken). The map
lists frames' elements first under a heading per host, so clipping drops the
portal's menus before the blade. portal_click, portal_type and portal_scroll to
a ref run only in the frame the latest map gave that ref to, checked again
before acting; scrolling with no ref picks the largest panel on screen
(`src/portal-frames.js`, `mapFrames`/`frameOfRef` in `src/main.js`).
`isDrivableFrameUrl` is `isDrivableUrl` plus https frames under
`portal.azure.net`, where the Azure portal draws its React and extension
blades. That host is a frame rule only: the top page and portal_navigate still
use `isDrivableUrl`, which refuses it. Gating (intent, ticket, card, per-turn
cap, Read-only, background) is unchanged.

**Alternatives considered.** Map every frame regardless of host (a portal can
embed a customer's or a stranger's page). Add `portal.azure.net` to
`ADMIN_HOST` (would also let portal_navigate open it as a page, which nothing
needs). Ref strings naming the frame ("f2:15") instead of running numbers
(changes every tool's input and the agent's habits for no gain).

**Rationale.** Many Azure, Entra and Intune blades render in iframes, so the
map showed the portal's menus and none of the blade's controls, and the agent
could not reach them. current_page already read every frame's text. Each frame
is judged by its own address and its ancestors' because the top page's says
nothing about who wrote an embedded one. Hidden frames are left out because
the portal keeps earlier blades alive in hidden iframes, whose controls the
operator cannot see. Known limits: Microsoft hosts onboarded partner
extensions under `portal.azure.net`, so partner-written UI there can be
mapped and clicked (gated as everywhere, labels untrusted); a
`visibility:hidden` iframe is not detected as hidden; elements are still
clicked by script, not by trusted input; an action's result carries no
screenshot (later steps).

## 2026-12-15 - One shared Terraform provider cache, verified by lock file hashes

**Decision.** terraform_run sets `TF_PLUGIN_CACHE_DIR` to
`<userData>/terraform-plugin-cache` for every profile and folder, and removes
`TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE` from its environment. The 14
compositions' lock files were regenerated with `terraform providers lock
-platform=windows_amd64 -platform=linux_amd64` (no version changed), and a
test requires at least two `h1:` hashes per provider. The cache is set only when
`terraform version -json` reports 1.4 or later (earlier versions trusted a
cache entry without the lock-file check), and inits run one at a time, since
Terraform does not promise the cache is safe for concurrent writers. The
operator's own Terraform CLI config is left alone; it could relax the check,
and it is theirs.

**Alternatives considered.** A cache per profile; no cache.

**Rationale.** Every work folder's init downloaded the providers again (init
p50 11 s, p90 41 s over 30 days; 8 of 18 terraform_run failures were init or
provider downloads). Measured on a hub-and-spoke network composition, a fresh init took 38 s
without the cache and 24 s with a warm one; module downloads are the rest. A
provider binary is the same for every tenant and holds no credential, and
Terraform checks a cached provider against the folder's lock file hashes
before using it, which is why the relaxing variable is removed and why the
lock files need hashes for more than the platform they were written on. On
Windows Terraform copies providers out of the cache rather than linking them,
so this saves time and download, not disk.

## 2026-12-15 - current_page returns text first

**Decision.** `current_page` returns the page's address, title and visible text,
and attaches its screenshot only when the agent passes `screenshot: true` or
when the page has under 200 characters of readable text (a remote desktop
session in the browser, a canvas, a page still loading). The result says
whether a screenshot is attached (with its saved path) and how to get one.
The page is captured only when the picture will be attached. The text is now
read from every frame, not just the top document (`combineFrameTexts`,
`src/capture.js`): many blades draw inside iframes, and the top document
alone is the portal's menus, which would pass for readable text and leave
the agent with neither the blade nor its picture. The active-tab note on each
operator message says how to ask, and a Custom API connection without images
is not offered a screenshot it could never see.

**Alternatives considered.** Keeping the screenshot on every call; sending the
agent to portal_screenshot for pictures (it captures a named portal, saves a
PNG and can navigate first, which is not "what the operator is looking at").

**Rationale.** The 2026-12-15 usage review found 502 of 503 current_page calls
in 30 days carried an image, each costing far more context than the text with
it, while the text answers most "look at this" questions. A page whose text
cannot describe it still gets its picture without being asked.

## 2026-12-15 - Graph throttle retry is opt-in; the drift sweep opts in

**Decision.** `GraphClient.request` takes `retryThrottle`: a throttled GET
(429, or 503 with Retry-After) is waited out for as long as Retry-After asks,
capped at 30 s, at most twice; a stop signal ends a wait at once, and a
budget shared across requests bounds the waiting in all. `requestAll` passes it to every page. Only the drift sweep opts in;
it also reads directory role members four roles at a time (`src/map-limit.js`)
instead of all at once, and shares a 3-minute budget across the whole sweep:
the scheduler stops a sweep at 10 minutes and a stopped sweep saves nothing
for any tenant, so one throttled tenant must not wait the others out.

**Alternatives considered.** Retrying every Graph GET in the client.

**Rationale.** The sweep runs unattended and judged a throttled read as
"unknown", which could file a wrong drift ticket or miss a real one; its
unbounded role-member fan-out was the likeliest cause of the throttle. The
agent's tools do not opt in: they already report a throttle to the model with
the wait (`_formatResult`), and a silent 30 s retry inside a turn would hide
it. Writes are never retried by the client.

## 2026-12-15 - terraform_run: result first, offline actions without a sign-in

**Decision.** Long terraform_run output now leads with Terraform's result: the
summary lines (`Plan: ...`, `Apply complete!`, `No changes.`) and the Error:
blocks, then the beginning and the end of the output with the middle counted
and left out (`src/terraform-output.js`). The shaped output stays within 12,000
characters; with a sign-in or unknown-outcome note in front, one result is at
most 16,000 (before, 12,000 in all).
workspace_run keeps the beginning and the end of a long output too. `fmt` and
`validate` no longer wait on the profile's Azure CLI sign-in; they run with the
operator's cloud variables removed and no credentials added. `plan` and
`apply` wait 60 s on a locked state unless told otherwise, and every run sets
`TF_IN_AUTOMATION=1`.

**Alternatives considered.** A larger clip; returning only the summary with
the full output in a workspace file; `terraform show -json` counts.

**Rationale.** The old clip kept the first 12,000 characters, and Terraform
prints its totals and errors last, so a large plan reached the model without
them (2026-12-15 audit). Two `fmt` runs in 30 days failed on an expired
sign-in that the action never needed. A shared provider cache and the saved
plan flow are deferred (the backlog): the first needs lock files with hashes for
every platform and a machine with Terraform to try, the second is a policy
choice.

## 2026-12-15 - hunting_query: Defender advanced hunting as a KQL tool beside log_query

**Decision.** A tenant profile gets `hunting_query` (`src/hunting-query.js`): a
read-only KQL query through Microsoft Graph's `POST /security/runHuntingQuery`
(v1.0; Global, GCC High and DoD), returned as lines by log_query's formatter.
Its query checks are log_query's, moved into one shared function
(`kqlRefusal` in `src/log-query.js`), so the two KQL tools refuse exactly the
same reach-out functions. It reads outside-written text, so it is in
UNTRUSTED_SOURCE_TOOLS; it is allowed in background runs and subtask workers,
as log_query is. The tenant prompt's tool routing sends Defender questions to
it before the Defender portal.

**Alternatives considered.** Letting graph_read send this one POST; the
older Defender API (api.security.microsoft.com), which Microsoft is retiring
(no data after 2027-02-01); a tool per Defender page (devices,
vulnerabilities, recommendations).

**Rationale.** The 2026-12-15 usage review (counts only) found about 300
portal actions in the Defender portal, the largest share of portal driving
left, and no tool for any of it. Most of those pages are views over advanced
hunting tables, so one KQL tool answers them. A POST in graph_read would have
carried no query checks; a separate tool keeps the KQL rules in one place and
the hunting output marked as untrusted. The client waits 200 s, past the
service's three-minute limit, and the Graph client's elevated-scope retry now
keeps the caller's timeout.

## 2026-12-15 - Named project files: naming, not access, and operator only

**Decision.** The operator can give a file in a profile's workspace or added
folders a short name and an optional note ("tracker", "CMMC hardening
tracker") from the Files panel: right-click a file, then "Name for the
assistant...". The names go into the profile's system prompt as one line
(`src/project-files.js`), with a per-turn note when they change mid-
conversation. Stored on the profile as `projectFiles`; at most 20, names and
notes plain ASCII on one line. Tenant, AWS, Google Cloud and Playbook Center
prompts carry the line; the Mailboxes, Ticket Center and Dashboard agents do
not, since on the Custom API engine they have no file tools to open it with.

**Alternatives considered.** Letting a named file sit anywhere on disk and
granting the agent access to that one file; an agent tool to name files;
leaving it to working notes (notes_update).

**Rationale.** Naming a file the agent can already read opens nothing new, so
the feature adds no file access and no new path rule; a file outside the
profile's roots is refused with "Add its folder first". Granting per-file
access would have needed a new rule in every engine's file fence (Codex's
sandbox takes folders, not files). Only the operator names files, in the main
window: an agent tool would let a conversation that read hostile text point
"the tracker" at another file. Working notes are the agent's own words and
capped for size; a file's name is the operator's, and the Files panel is where
the file already is.

## 2026-12-15 - pim_role_settings: PIM role settings as one shaped read

**Decision.** A tenant profile gets `pim_role_settings` (`src/pim-settings.js`),
which reads PIM role settings through Microsoft Graph v1.0 and returns them as
plain lines: activation duration and requirements, approval and approvers,
eligible and active assignment expiry, and (for one role or group)
notifications and the last change. With no arguments it lists every Microsoft
Entra role grouped by identical settings; `role` gives one role in full,
`groupId` a group's PIM for Groups member and owner settings. GETs only, so it
is a read like `graph_read`: no card, allowed in background runs and subtask
workers, refused on AWS and Google Cloud profiles. Azure resource roles were
added the same day as a `scope` argument (a subscription, resource group or
management group): one ARM list, `roleManagementPolicyAssignments` at
api-version 2020-10-01, whose rows carry the role name and the effective rules
in the same rule ids as Graph's, so one formatter reads both. No $filter is
documented there, so a role is picked from the list in the app.

**Alternatives considered.** Leaving it to `graph_read`, which can reach the
same endpoints; a playbook that tells the agent which `graph_read` calls to
make.

**Rationale.** The 2026-11-17 usage review found portal screenshots and clicks
were most of the agents' tool use, and PIM settings were a named case. The
answer is spread across three collections (assignments, the policy's 17 rules,
role definitions) plus approver lookups, and the raw rules are large; agents
went to the portal instead. One call that does the joins costs one approval-free
step. Ids are held to GUIDs before they reach a `$filter` or a path, and a role
name is only compared with the names Graph returned, so nothing the model
passes is sent as filter text. Its output is the tenant's own configuration,
so it is not marked as untrusted text.

## 2026-12-14 - aws_read and gcp_read: allow lists of posture reads, pinned

**Decision.** An AWS profile gets `aws_read` and a Google Cloud profile
`gcp_read` (`src/cloud-read.js`), each only on its own provider's profiles, and
each reads only what is named there: for AWS, listed actions of EC2, IAM, STS,
RDS, ELB, Organizations, CloudTrail, CloudWatch Logs, KMS and Config, listed
routes of GuardDuty and Security Hub (their findings reads are POSTs), and S3
bucket settings; for Google, GETs on fifteen listed hosts plus Logging's
`entries:list`, never Secret Manager `:access`, `alt=media`, serial port
output or Cloud Asset full resource content, with Compute instance and project
metadata and GKE `masterAuth` stripped from what comes back (the Google
counterpart of EC2 user data, found by security review). AWS requests are signed in-app with SigV4 (`src/aws-sigv4.js`, checked
against AWS's published examples). Pins: an AWS request naming another
account, in an ARN or an owner/account field (Organizations excepted), is refused and S3 gets `x-amz-expected-bucket-owner`; a Google
request must name the profile's project in its path and no other project,
folder or organization anywhere (Cloud Storage: the bucket list only). Reads of
events, logs and findings mark the conversation as having read outside text.
Both run in background runs and subtask workers, as `azure_read` does.

**Alternatives considered.** Reads by verb (Describe, List, Get...) less a deny
list for AWS, and any GET for Google, which the first version did; a read/write
split by HTTP method for AWS.

**Rationale.** Code review of the first version found how much a deny list lets
through: EC2 user data (`DescribeInstanceAttribute`), Redshift and Cognito
credentials, Lambda environment variables, Secret Manager payloads, Cloud
Storage object content, and `?project=<own>` passing the Google pin on any
route. Both APIs are too large for a deny list to stay complete, so the tools
name what they read, chosen for configuration and security posture, and refuse
the rest with what is allowed. Role credentials can still read what other
accounts share with this one, so the AWS pin is a rule on the request too.

## 2026-12-14 - AWS profiles sign in to Identity Center in-app; Google through gcloud

**Decision.** An AWS profile signs in to IAM Identity Center with the device
authorization grant, run by Flightdeck over AWS's REST APIs (`src/aws-sso.js`:
RegisterClient, StartDeviceAuthorization, CreateToken, then GetRoleCredentials
for the profile's account and role). AWS's verification page opens in the
profile's own partition. The SSO token and client registration are kept per
profile, DPAPI-encrypted, in `<userData>/aws-sso.json`; role credentials stay in
memory. Hosts are built from a validated region only, the start URL must be on
awsapps.com, and the verification page opens only on AWS hosts or the start URL's
own. A Google Cloud profile signs in with `gcloud auth login --no-launch-browser`
under a `CLOUDSDK_CONFIG` of its own (`src/gcloud-signin.js`): Google's page opens
in the profile's partition and the code is read from the address of Google's code
page and handed to gcloud's stdin. That folder is `<userData>/gcloud-signin/<id>`,
deliberately not the `cloud-cli/<id>/gcloud` folder agent processes get, so no
agent shell can run gcloud as the client without a card; tokens come out only
through main (`gcloud auth print-access-token`), as the AWS token does. gcloud is
run through the SDK's bundled Python, never `gcloud.cmd`, as az is.

**Alternatives considered.** For AWS: access keys pasted into each profile; `aws
sso login` with a per-profile home for that one process. For Google: the
operator's own OAuth client; AWS only for now.

**Rationale.** `aws sso login` writes to one shared cache, so profiles signed in
that way would share tokens. Access keys are long-lived, which AWS advises
against. The in-app flow keeps each token with its profile, needs no AWS CLI, and
hands the REST read tools exactly what they need. For Google, `gcloud` already
honours `CLOUDSDK_CONFIG`, so it isolates per profile with no OAuth client to
register and maintain, at the cost of needing the Google Cloud CLI installed. The
operator has no client AWS accounts yet, so the AWS flow is tested against a fake
AWS only (the backlog).

## 2026-12-14 - The operator's own cloud stores are guarded, and read tools will use REST

**Decision.** Two operator choices for AWS/GCP phase 2. First, the operator's
own credential stores that a profile's folders cannot hide (`~/.aws`, including
the SSO token cache the AWS CLI uses whatever its config says; `~/.boto`;
`%LOCALAPPDATA%\AWSToolkit`, read by AWS Tools for PowerShell and the .NET
SDK; `%APPDATA%\gcloud`) are guarded while they exist (`src/operator-stores.js`):
the gate's file fence closes them (a path written with `~`, `%USERPROFILE%`,
`$env:...` or `$HOME` is judged both as written and expanded, since the CLI's
file tools expand only `~`, and `ps_run` now gets the same
best-effort shell check as Bash), the aws CLI is refused while the SSO cache
holds a token, AWS PowerShell while that cache holds one or the .NET store
exists (the .NET SDK reuses the SSO cache too), and main tells the operator once
per store, the SSO cache counting as its own, remembered only once the notice
has actually been shown. Second, the AWS and Google Cloud read tools will call
the providers' REST APIs directly, not the CLIs.

**Alternatives considered.** A per-profile USERPROFILE, HOME and LOCALAPPDATA
for every agent process; accepting the gap. For the read tools, running aws and
gcloud behind an allow-list of read verbs.

**Rationale.** A per-profile home would isolate the stores fully, but it also
moves git, ssh, npm and .NET configuration for every agent shell, and the
engines' own folders, which is a larger and riskier change for stores that do
not exist on the operator's PC today. The guard changes nothing while they are
absent, and it is honest about its limits: the command checks are best effort,
like the file fence for a shell (the RULING in `_touchesTicketRepo`), an SDK
script still reaches the SSO cache, and Codex runs its own commands outside the
gate, which the notice says. The guard keys on a store holding something, so an
empty folder costs nothing. REST keeps the gate's existing rule (a read is a GET,
or a named read-only query) and needs no CLI install; an allow-list of CLI verbs
would need maintaining as both CLIs grow.

## 2026-12-14 - AWS and Google Cloud credentials are private to a profile

**Decision.** `src/cloud-cli-env.js` drops every `AWS_*`, `GOOGLE_*`, `GCLOUD_*`
and `CLOUDSDK_*` variable, plus `BOTO_CONFIG` and `BOTO_PATH`, from each agent
child process (`_profileProcessEnv`, `_azureProcessEnv`), and points
`AWS_CONFIG_FILE`, `AWS_SHARED_CREDENTIALS_FILE` and `CLOUDSDK_CONFIG` at
`<userData>/cloud-cli/<profileId>`. It also turns off the EC2 and Compute
Engine metadata lookups. Terminals inherit this and are refused without the
folders; the PowerShell bridge now starts from `_profileProcessEnv` too (it
used to inherit everything, Azure secrets included); a deleted profile's folder
is removed. It applies to every profile, Microsoft ones included.

**Alternatives considered.** A list of known credential variable names;
isolating only AWS and Google Cloud profiles; moving the home folder
(`USERPROFILE`/`HOME`) for agent processes.

**Rationale.** Both providers add credential variables often, so a list would
miss the next one and hand it on; whole prefixes cost only the region
variables, which phase 2 sets per profile anyway. A Microsoft profile's shell
could run `aws` or `gcloud` as the operator just as easily, so isolating only
the new clouds would leave the old gap. A per-profile home would also move git,
npm and ssh configuration, so it waits until the one thing that needs it, the
AWS SSO token cache, is dealt with in phase 2 (the backlog). userData rather than
the data folder because the data folder can be in OneDrive, and these folders
will hold sign-in tokens.

The engines' own processes (the Claude CLI, Codex) get the isolated
environment too, because their shell tools inherit it. So Claude Code through
Bedrock or Vertex configured in the operator's own environment
(`CLAUDE_CODE_USE_BEDROCK`, `AWS_*`, `GOOGLE_*`) would stop authenticating.
Flightdeck runs Claude through claude.ai accounts (`CLAUDE_CONFIG_DIR`) and
offers neither, so that is accepted; supporting one would mean handing its
credentials to the engine without its shell, which the CLI does not offer. A
workspace profile's terminals get their own folders
(`<userData>/cloud-cli-terminal/<id>`), as they do for Azure, so a sign-in made
there never reaches the workspace's agent. A PowerShell session keeps the
environment it started with until the idle reaper ends it; nothing in it
changes during a run today, and phase 2's sign-in should end the profile's
session when it signs in.

## 2026-12-11 - AWS and Google Cloud are clouds with a provider, not a new profile layer

**Decision.** AWS and Google Cloud join the cloud rail as two more clouds
(`aws`, `gcp`), each tagged `provider` in `src/portals.js` CLOUDS and listed in
`src/clouds.js` OTHER_PROVIDER_CLOUDS (`providerOf`, `isOtherProviderCloud`).
Phase 1 gives them console pages only. Such a profile has no Microsoft sign-in,
and every Microsoft path refuses it on its own line: graph-auth's `cloudConfig`
throws `other-provider` instead of falling back to Commercial (and so does
`getToken`, before its cache); `_buildServer` leaves out MICROSOFT_TOOLS
(`src/tool-classes.js`) and the operator's `app_*` tools; the gate refuses them
in every mode; the prompt, modes text and doctrine name none of them; and the
drift sweep, Message Center sweep and accounting schedule walk
`microsoftTenantProfiles()` only. "Government cloud" is now the catalog's
`gov` flag (`isGovCloud`), not "anything but Commercial".

**Alternatives considered.** A `provider` field on the profile above `cloud`,
with the account or project in place of the tenant; refusing agent runs on
AWS/GCP profiles entirely until phase 2.

**Rationale.** Everything per-cloud (profiles, session partitions, portals,
favorites, the rail, the other-cloud URL refusal) already keyed on the cloud id,
so a cloud with a provider reused all of it, where a profile-level provider
would have touched every tenant-keyed module. The one dangerous default was
graph-auth's fall-back to Commercial for an id it does not know: on an AWS
profile it would have opened a Microsoft sign-in in that profile's session and
minted a token for whichever account answered. Refusing it there, and again in
the tool list and the gate, means no single later change can hand an AWS
profile a Microsoft path. The agent stays on those profiles because tickets,
notes, evidence, documents and portal automation work in any cloud.

## 2026-12-09 - Message search: one match rule, read on demand, open to the popout

**Decision.** The assistant's find bar (the conversation on screen) and the
search of past conversations (the history picker) share one match rule,
`src/renderer/find-text.js`: case-insensitive without changing string length,
any whitespace run matching any other, offsets into the original text. The find
bar reads a bubble across its formatting; the archive search strips markdown
that never shows (`visibleMarkdown`). Archives are read on demand, newest first,
with no text index, stopping at 30 results or 4 s, and a newer search from the
same window supersedes an older one. The `assistant-search-conversations` IPC
answers the popout too.

**Alternatives considered.** Electron's `findInPage` for the find bar; a
persistent full-text index of the archives; main-window-only search.

**Rationale.** `findInPage` searches the whole window (buttons, ticket and
playbook panels), not the chat. Two separate match rules made the search list
conversations the find bar then said had no matches (found in code review);
`toLowerCase` can lengthen a character and shift every offset after
it. An index is more stored copies of customer text to keep consistent, and
today's archives search in under 0.2 s. The picker's list and Load already
answer the popout and return the same transcripts, so refusing only the search
would protect nothing. The search stays inside `_archiveDir` for the profile,
engine and account on screen, so it never reaches another tenant's history.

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

**Decision.** The operator wanted to leave a long playbook run going in one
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

## 2026-11-19 - Suite steps are listed inside their suite

**Decision.** A suite can declare `owns-members: true`. A playbook is a suite
step when every suite listing it owns its members (`suiteSteps` in
`src/playbooks.js`); the Playbook Center leaves steps out of the categories, with
a note saying where they went. A search still finds them, and a per-viewer "Show
suite steps" switch lists them again. One build suite owned its members
(not in this public copy; `example-build` shows the field); it took a version bump to ship the field.
Released in 3.7.20. Since 3.7.21 the assistant's Playbooks popover follows the
same rule and switch (`renderPlaybookList` in `src/renderer/assistant-panel.js`),
where picking a lone step would otherwise run one step of a build out of order.

**Alternatives considered.**
- Hide playbooks by an id prefix: no file changes, but a naming
  convention would silently decide what the Library shows.
- Hide any playbook that is a member of a suite: almost every playbook is in one
  (one shared step was in five), so the Library would have emptied.
- A field on each step playbook: a version bump and update card per step for one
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
  as ideas in the backlog. (A list beside the open playbook shipped later; see
  2026-12-21, layout pass. The category sidebar and pinned playbooks are still ideas.)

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
