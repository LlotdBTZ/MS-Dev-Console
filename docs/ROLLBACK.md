# Rolling back a release

For when a published version is bad. Installed copies check for updates hourly,
download a new version by themselves and install it when the app closes, so do
step 1 first and look for the cause afterwards.

What shapes these steps:

- **The updater only moves forward.** Pulling a release stops copies that do not
  have it yet. It does not move a copy that does back: that takes step 3 or 4.
- **A version number is used once.** A copy already on 3.7.50 never installs
  another 3.7.50, so a fix always gets a higher number.
- **Do not delete the release or its tag.** Marking it a prerelease has the same
  effect on updates, can be undone, and keeps the record.

In the examples 3.7.50 is the bad version and 3.7.49 the last good one.

## 1. Stop it spreading

```powershell
gh release edit v3.7.50 --repo LlotdBTZ/MS-Dev-Console --prerelease
gh api repos/LlotdBTZ/MS-Dev-Console/releases/latest --jq .tag_name
```

The second command must print the last good version. The updater reads that same
"latest" release, which leaves prereleases out.

To undo: `gh release edit v3.7.50 --repo LlotdBTZ/MS-Dev-Console --prerelease=false --latest`

## 2. A copy that has downloaded it but not installed it

The version chip says it is ready to install. Closing the app normally would
install it, so:

1. End Microsoft Dev Console in Task Manager (End task), not with its close button.
   This stops any assistant run in progress.
2. Delete the folder `%LOCALAPPDATA%\flightdeck-dev-updater\pending`.
3. Start the app again. After step 1 its next check finds nothing newer.

## 3. Ship the fix (the usual way back)

1. On a branch, undo the bad change: `git revert -m 1 <merge commit>` for a merged PR.
2. Raise the version above the bad one and add its CHANGELOG section, saying what
   was wrong and what was undone.
3. Merge it, then release as usual: `npm run smoke:release`, the check-and-build
   run, then publish. The gates have no override, for a rollback either.

Copies on the bad version and on the good one both update to it.

## 4. Go back by hand (when the app is unusable now)

Do step 1 first, or the older copy updates itself back within the hour.

1. Close the app, then copy `%APPDATA%\Flightdeck Dev` somewhere else on the same
   PC. It holds sign-ins and client data: never put the copy in git, GitHub or a chat.
2. Download the last good installer and run it:

   ```powershell
   gh release download v3.7.49 --repo LlotdBTZ/MS-Dev-Console --pattern '*.exe' --dir "$env:TEMP\mdc-rollback"
   ```

3. Start it and check the version in the version menu, that profiles are there and
   that one portal opens signed in.

**Going below 3.7.43 signs every profile out of its portals.** 3.7.43 began
encrypting cookies, which an older version cannot read (docs/DECISIONS.md, cookie
encryption). Expect to sign in again everywhere, or prefer step 3.

Delete the copied data folder once the app is working.

## 5. Afterwards

- Note in the backlog what broke, which gate missed it, and the test or live check
  that would have caught it. Add that check.
- If a sign-in, token or client data was exposed, pulling the release is not
  enough: revoke the sign-ins and tokens involved first.

## Status

Written 2026-12-18 from the updater's code and settings. Not rehearsed yet: the
first real use, or a practice run of step 4, should correct anything that differs.
