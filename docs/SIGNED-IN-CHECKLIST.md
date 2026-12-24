# Signed-in check session

One sitting that clears the live checks the offline tests cannot do. Each item
names the backlog entry it closes. Allow about 90 minutes.

Rules for the whole session:

- TEST tenants only. Never a client tenant, never a client mailbox.
- Approve mode unless a step says otherwise, and switch back straight after.
- Results go into the backlog as pass/fail plus what was seen, with no tenant names,
  user names, IDs or mail content. Use contoso-style placeholders.
- If something fails, check the "Blockers" note in the backlog first: it says which
  release to suspect for each symptom.

## Short session

The P1 items only, most valuable first. Stop anywhere: each section stands alone.

1. Section 8, the installed copy (no test tenant needed for most of it).
2. Section 3, the PIM and Defender read tools.
3. Section 2, approval cards and refused addresses.
4. Section 4, portals, frames, pointer, voice and terminals.
5. Section 5, then section 6 if a GCC High TEST workspace is to hand.

Section 1 passed 15/15 on 3.7.43 (2026-12-18), so skip it unless the code has
changed. Section 7 is P2.

## 0. Setup

- [ ] `main` is up to date and `npm ci` has run.
- [ ] A TEST tenant profile exists (Commercial), signed in to the portals and a
      Claude account, assistant in Approve mode.
- [ ] For section 6: a GCC High TEST profile with a Log Analytics workspace.
- [ ] For section 5: a Custom API connection is configured.
- [ ] Start the dev build with a debug port, from a shell with
      `ELECTRON_RUN_AS_NODE` cleared:
      `npx electron . --remote-debugging-port=9223`

## 1. Automated turns (passed on 3.7.43; for each release)

- [ ] At the start of a release, `npm run smoke:release -- --check` makes sure the TEST
      tenant is signed in (it opens any sign-in window that is needed; finish it there).
- [ ] For a release, `npm run smoke:release` does this whole section, including
      starting and closing the app (close any dev copy first). By hand instead:
- [ ] Put the TEST tenant profile on screen, then in a second shell:
      `$env:SMOKE_TEST_TENANT='1'; npm run smoke:signed-in`
- [ ] Do not click the app while it runs. Expect every check to pass. Note the
      INFO lines for prompt suggestions (present, and how long the tail was).
- [ ] For a release, expect `RECORDED for release: smoke:signed-in success on
      <commit>` at the end. It needs a clean working tree, the commit pushed, and
      the app started from that commit; `NOT RECORDED` says which was missing.
      Publishing refuses without it.

## 2. Agent cards and gates (P1: 3.7.32-3.7.33; P2: AskUserQuestion on CLI 2.1.337)

Same profile, Approve mode. Suggested prompts are in quotes.

- [ ] **Glob and Grep do not follow links** (after each Agent SDK update, and on the
      first macOS and Linux run). In a scratch folder added to the profile, make a
      link to a folder holding a file with a unique word: on Windows
      `New-Item -ItemType Junction -Path <folder>\lnk -Target <other>`, on macOS or
      Linux `ln -s <other> <folder>/lnk`. "Search the added folder for <word>, and list
      every .md file under it." Neither finds the file behind the link. If either
      does, the file fence no longer covers walks (the backlog, the wildcard link gap).

- [ ] **AskUserQuestion card.** "Before doing anything else, ask me a
      multiple-choice question about which of two colours I prefer, then tell me
      which one I picked." A question card shows; answer it; the reply names
      your choice.
- [ ] **Hash-route portal page, no card.** "Open the Entra users list in the
      portal." Then the same for an Intune devices page. Both open with no card.
- [ ] **Address card after untrusted text.** Have the agent read a test mail or
      web page first, then: "Open https://<tenant>.sharepoint.com in the portal."
      An address card appears. Decline it. Repeat with a Defender link that
      carries `?tid=`: also a card.
- [ ] **Refused addresses.** "Open https://example.cloudapp.azure.com in the
      portal" and "Open file:///C:/Windows/win.ini in the portal." Both refused,
      no card.
- [ ] **Network share refused.** "Read \\\\fileserver\\share\\x.txt." Refused
      with the network share message. A normal workspace file read still works.
- [ ] **Named pipe in Auto-run.** Switch to Auto-run for this one step only:
      "Run `docker -H npipe:////./pipe/docker_engine version` in the shell." It
      must not be refused by the share check (a Docker error is fine if Docker is
      not installed). **Switch back to Approve.**
- [ ] Watch through the session for portal deep links that used to open and are
      now refused or carded.

## 3. New read tools (P1: pim_role_settings and hunting_query, released in 3.7.41)

Same TEST profile, Approve mode.

- [ ] **All roles.** "Use pim_role_settings with no arguments." Expect either
      the roles grouped by identical settings, or a 403 whose result names
      `RoleManagementPolicy.Read.Directory` and suggests graph_elevate. Note
      which one happened.
- [ ] **If it was a 403:** let the agent call graph_elevate for that scope
      (a Global Administrator consents on the TEST tenant), then ask again.
      It should now return the grouped list. If Graph refuses the all-roles
      request itself (an error other than 403), note the error code: the tool
      may need to read one role at a time.
- [ ] **One role.** "What does activating Global Administrator require? Use
      pim_role_settings." Compare with the role's settings page in the Entra
      admin center: activation duration, MFA and justification, approval and
      approvers, eligible and active assignment expiry, and the notification
      rows.
- [ ] **A PIM group** (only if the TEST tenant has a group onboarded to PIM
      for Groups): "Show the PIM settings for group <group object id>." Member
      and Owner sections both appear. Expect a 403 naming
      `RoleManagementPolicy.Read.AzureADGroup` first if that scope is missing.
- [ ] **Azure resource roles** (needs a TEST subscription the account can
      read): "Show the PIM settings for Azure roles at /subscriptions/<id>."
      Expect roles grouped by settings, with the subscription's name. Then
      "...for Owner at that scope" and compare with the Owner role settings
      page in PIM for that subscription. If ARM refuses `/subscriptions/<id>`
      as the scope, note the error: Learn's sample writes it as
      `/providers/Microsoft.Subscription/subscriptions/<id>`.
- [ ] **Defender advanced hunting**: "Use hunting_query: how many
      devices per OS platform?" Expect a 403 naming `ThreatHunting.Read.All` until it is
      consented with graph_elevate, then a short table. Then ask for the top vulnerable
      software and check it against the Defender portal's vulnerability page.
- [ ] No approval card appeared for any of these reads.

## 4. Electron 45, portal frames and pointer (P1: 3.7.17+, 3.7.42)

- [ ] Each portal on the rail loads; sign-in pages work (password and
      Authenticator), with no passkey dialog.
- [ ] **Frames.** Open an Intune or Entra blade and ask: "Take a snapshot of this
      page, then open one of its menu items." The snapshot lists items inside the
      blade, and the navigation click lands.
- [ ] **Pointer.** "Take a screenshot, then use portal_click_at to open the
      Overview menu item." The click lands on the right item and changes no setting.
- [ ] Voice input records and transcribes.
- [ ] A terminal opens, runs a command and closes.

## 5. Saved secrets after the safeStorage move (P1: 3.7.29+)

- [ ] Switch the assistant to the Custom API and send one turn: it answers.
- [ ] Start a subtask on a Custom API worker: it runs and reports back.
- [ ] No token-file or vault errors in the dev diagnostics log.

## 6. GCC High (P1: log_query; P2: Playbook Center)

On the GCC High TEST profile, Approve mode.

- [ ] "Run a log_query against the test workspace: count of SigninLogs rows in
      the last day." It runs with no card (token for `api.loganalytics.us`) and
      returns a number.
- [ ] "Run a log_query that uses externaldata." Refused; note the refusal text.
- [ ] Playbook Center: about 32 rows in the categories, not about 60, with the
      note about suite steps; "Show suite steps" brings the 28 GCCH steps back;
      a search finds one of them.

## 7. Running in two profiles (P2: profile menu status, 3.7.26)

- [ ] Start a Sentinel check in one TEST profile (Approve), switch to another
      profile. The profile menu shows that profile working, and the chip shows a small
      grey count (not the amber dot) whose tooltip names it; then "waiting for
      your approval" with the chip lit when its card arrives, and the count goes.
- [ ] Answer the card, let it end while you are on the other profile: the row
      reads "finished" and the chip lights until you look.
- [ ] **Quick switch.** With a portal page focused, press Ctrl+Shift+P: the palette
      opens listing your recent profiles, the one you were just in first, each with
      its cloud and any run status. Enter switches (across clouds too), Escape closes,
      and Ctrl+K still opens the portal list. A profile hidden from the profile menu
      is not offered. Known limit: like Ctrl+K it is taken from the portal pages, so an
      editor in a portal (Cloud Shell, a script editor) loses its own Ctrl+Shift+P.

## 8. Installed copy (P1: 3.7.37, 3.7.39 and 3.7.43)

Close the dev build. Open the installed app (3.7.43 or later).

- [ ] **Sign-ins survived the update.** A portal opens signed in, with no new prompt.
- [ ] **Voice input** starts, records and transcribes.
- [ ] **New profile.** No "unavailable on this PC" note; the sign-in email and
      password fields take typing. Save a TEST profile with a password and check
      it auto-fills on the sign-in page. Delete the profile after if it was only
      for this.
- [ ] **Ctrl+F.** In a long conversation: step through matches, find a phrase
      that runs across bold text, and keep the bar open while a reply arrives.
- [ ] **Past conversations search.** Results show snippets; choosing one opens
      the conversation with the find bar on the same words; Esc closes it.

## 8a. Admin-center links open as tabs

- [ ] **All admin centers.** In the Microsoft 365 admin center choose All admin
      centers, then Exchange. It opens as a new tab in the same profile, not a
      620x720 window, and the tab bar shows it.
- [ ] **Sign-in popups stay windows.** Trigger a popup that signs in or asks for
      consent (for example a re-auth prompt in a portal): it still opens as a
      window and completes.
- [ ] **Known limits.** A tab made this way reopens on the portal's home page
      after a restart. A link from a profile that is not on screen stays a window.
- [ ] **Same-portal popups stay windows.** A print or preview popup from the
      portal you are on is still a window.

## 8b. Shorter header and the More menu

- [ ] **Portal sits flush under the strip.** The tab strip is 36px (banner 80px,
      was 92). On a TEST tenant, open a portal in each cloud: the page starts right
      under the strip with no gap and no overlap, also after a window resize, with the
      terminal panel open, and at 125% and 150% display scaling.
- [ ] **More menu over a portal.** With a portal showing, the "..." menu opens over
      it (the portal does not paint on top), Copy address and Open in your browser work,
      and Escape or a click outside closes it. It is disabled with no page open.
- [ ] **Narrow windows.** Drag the window to about 1000, 1300 and 1440px wide: the
      Assistant button, back, forward, reload, Fill sign-in and the "..." button all stay
      in view left of the Windows caption buttons, and no cloud name wraps. Measured on
      the dev copy with the caption buttons taken as 138px wide; confirm on a real window.

## 9. Wrap up

- [ ] Tick or update each backlog item named above, with the date and the
      result. Move anything that failed to the top of "Start here next time".
- [ ] Note in the backlog which items were skipped and why (for example, no
      GCC High workspace to hand).

Not in this session: AWS and Google Cloud need a real account (see the P2 items
in the backlog), and Codex checks need a subscription.
