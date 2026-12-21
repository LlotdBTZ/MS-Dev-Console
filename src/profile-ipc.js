// The profile menu's and profile dialogs' channels: Microsoft sign-in per
// connection, the menu's order and hidden rows, Edit profile and New profile,
// typing a saved password into the sign-in page, and opening the workspace.
//
// Moved out of main.js's wireIpc. Everything it needs from main is passed in
// to wireProfileIpc, so the module loads no Electron and its rules can be
// tested with a fake ipcMain (tests/unit/profile-ipc.test.js). Every channel
// answers the main window only.
'use strict';
const profileMenu = require('./profile-menu');
const autofill = require('./autofill');
const awsSso = require('./aws-sso');
const gcloudSignin = require('./gcloud-signin');

// An AWS profile's Identity Center fields, as Edit profile sends them, checked
// one by one (src/aws-sso.js). An empty field clears its value; one that does
// not pass keeps the value the profile had and is named in the warning, so a
// typo never replaces a working setting. Only for a profile in an 'aws'
// cloud: on any other the fields are not on screen and nothing is kept.
const AWS_FIELDS = [
  ['awsStartUrl', 'access portal start URL', (v) => awsSso.checkStartUrl(v)],
  ['awsSsoRegion', 'region', (v) => (awsSso.REGION.test(v) ? v : null)],
  ['awsAccountId', 'account ID', (v) => (awsSso.ACCOUNT.test(v) ? v : null)],
  ['awsRoleName', 'role name', (v) => (awsSso.ROLE.test(v) ? v : null)],
];
function applyAwsFields(target, arg) {
  const refused = [];
  if (!target || target.cloud !== 'aws' || target.kind) return refused;
  for (const [key, label, check] of AWS_FIELDS) {
    if (arg[key] === undefined) continue;
    const raw = String(arg[key] || '').trim();
    if (!raw) { delete target[key]; continue; }
    const ok = check(raw);
    if (ok) target[key] = ok;
    else refused.push(label);
  }
  return refused;
}

// A Google Cloud profile's project ID (src/gcloud-signin.js), the same way:
// empty clears, a bad one keeps the earlier value and is named, and only on a
// profile in the 'gcp' cloud.
function applyGcpFields(target, arg) {
  if (!target || target.cloud !== 'gcp' || target.kind || arg.gcpProject === undefined) return [];
  const raw = String(arg.gcpProject || '').trim();
  if (!raw) { delete target.gcpProject; return []; }
  if (gcloudSignin.PROJECT.test(raw)) { target.gcpProject = raw; return []; }
  return ['project ID'];
}

// Registers the profile channels. The functions passed in are main.js's own
// sign-in, workspace and view handling; showMessageBox shows a dialog over the
// main window.
function wireProfileIpc({
  ipcMain, fromMainWindow, store, vault, shell, pushState,
  signInStatus, noticeSignIn, signOutConnection, switchConnectionAccount,
  awsSignIn = null, awsSignOut = null, gcpSignIn = null, gcpSignOut = null,
  ensureProfileWorkspace, ensureProfileProject, setAutofillNotice, restoreProfileTabs, showActiveView, activeViewRec,
  showMessageBox, diag = () => {},
}) {
  // Microsoft sign-in, per connection. Sender-checked like the mailbox channels
  // (src/mailbox-ipc.js) and for the same reason: the popped-out assistant
  // renders agent-written text, and a script that got into it must not be able to sign a tenant out,
  // open a Microsoft account chooser, or ask which account a tenant holds. An id
  // naming no live connection is refused by signInTarget, so a stale page cannot
  // act on whichever profile happens to be on screen.
  const signInMainOnly = { ok: false, error: 'Microsoft sign-in can only be changed from the main Microsoft Dev Console window.' };
  // Opening the profile menu is the third of the three moments the session is
  // worth asking about, and the status read is what the menu opening looks like
  // from here. The check is kicked off beside the answer, never inside it: the
  // panel must not wait on a probe, and a probe must not be able to fail the
  // read. It returns at once for every id that is not a connected tenant
  // profile, so the Mailboxes sweep costs nothing.
  ipcMain.handle('signin-status', (e, id) => {
    if (!fromMainWindow(e)) return signInMainOnly;
    const answer = signInStatus(id);
    noticeSignIn(id, 'the profile menu was opened');
    return answer;
  });
  ipcMain.handle('signin-signout', (e, id) => (fromMainWindow(e) ? signOutConnection(id) : signInMainOnly));
  ipcMain.handle('signin-switch', (e, id) => (fromMainWindow(e) ? switchConnectionAccount(id) : signInMainOnly));
  // AWS Identity Center sign-in for an AWS profile (src/aws-sso.js), from the
  // profile menu. Main window only, for the reason given above: a script in
  // the popout must not open a sign-in or sign a profile out.
  const awsMainOnly = { ok: false, error: 'AWS sign-in can only be changed from the main Microsoft Dev Console window.' };
  ipcMain.handle('aws-signin', (e, id) => (!fromMainWindow(e) ? awsMainOnly : awsSignIn ? awsSignIn(id) : { ok: false, error: 'AWS sign-in is not available.' }));
  ipcMain.handle('aws-signout', (e, id) => (!fromMainWindow(e) ? awsMainOnly : awsSignOut ? awsSignOut(id) : { ok: false, error: 'AWS sign-in is not available.' }));
  // Google Cloud sign-in for a Google Cloud profile (src/gcloud-signin.js), by
  // the same rule.
  const gcpMainOnly = { ok: false, error: 'Google Cloud sign-in can only be changed from the main Microsoft Dev Console window.' };
  ipcMain.handle('gcp-signin', (e, id) => (!fromMainWindow(e) ? gcpMainOnly : gcpSignIn ? gcpSignIn(id) : { ok: false, error: 'Google Cloud sign-in is not available.' }));
  ipcMain.handle('gcp-signout', (e, id) => (!fromMainWindow(e) ? gcpMainOnly : gcpSignOut ? gcpSignOut(id) : { ok: false, error: 'Google Cloud sign-in is not available.' }));
  // The profile menu's order and hidden rows, sent whole by the menu's edit
  // mode. Main window only, like the sign-in channels beside it: the menu lives
  // there, and the popped-out assistant renders agent-written text that has no
  // business rearranging it. Every id and flag is checked in profile-menu.js,
  // and a refused call keeps nothing and pushes nothing.
  ipcMain.handle('profile-menu-set', (e, arg) => {
    if (!fromMainWindow(e)) return { ok: false, error: profileMenu.REFUSED.sender };
    const r = profileMenu.save(store, arg);
    if (r.ok) pushState();
    return r;
  });
  // Only the main window draws Edit profile, New profile and Tenant name
  // needed. The popped-out assistant runs the same page and preload, and a
  // save from it could otherwise change any profile's tenant, sign-in,
  // password or sign-in prompts, as the favorites channels already refuse.
  // Checked before the argument is touched: destructuring a missing one in
  // the parameter list threw in main before this check could refuse it.
  //
  // The save itself is async (see saveProfile), and ipcMain.on does nothing
  // with the promise a listener returns, so a failure is caught and logged
  // here rather than left as an unhandled rejection with no context.
  ipcMain.on('profile-save', (e, arg) => {
    if (!fromMainWindow(e)) return;
    // Returned for the tests, which await the save; Electron ignores it.
    return saveProfile(arg).catch((err) => diag('profile save failed: ' + ((err && err.stack) || err)));
  });

  // Async because the password is encrypted asynchronously (src/vault.js). It
  // is awaited where it was written before, so the tabs restored below and any
  // sign-in page they load see the new password, not the one it replaced.
  async function saveProfile(arg) {
    let { id, name, tenant, cloud, username, autofill: autofillOn, password, removePassword, timekeeping, accountingClientId, accountingEngagementId, noSignInPrompts } = arg && typeof arg === 'object' ? arg : {};
    name = String(name || '').trim() || 'Profile';
    tenant = String(tenant || '').trim().replace(/\.onmicrosoft\.(com|us)$/i, '');
    username = String(username || '').trim();
    const accountingId = (value) => {
      const number = Number(value);
      return String(value || '').trim() && Number.isSafeInteger(number) && number > 0 ? number : null;
    };
    // The fields are only on screen for a profile with an accounting app, so a
    // save from anywhere else sends neither and must not clear a stored mapping.
    const setAccounting = (profile) => {
      if (timekeeping !== undefined) profile.timekeeping = timekeeping === true;
      if (accountingClientId !== undefined) profile.accountingClientId = accountingId(accountingClientId);
      if (accountingEngagementId !== undefined) profile.accountingEngagementId = accountingId(accountingEngagementId);
    };
    let target;
    if (id) {
      target = store.data.profiles.find((x) => x.id === id);
      if (target) {
        target.name = name;
        target.tenant = tenant;
        target.username = username;
        target.autofill = autofillOn !== false;
        setAccounting(target);
        // Sent only while the box is on screen, which it is not for a kinded
        // workspace, so a save that does not carry it leaves it as it was.
        if (noSignInPrompts !== undefined) target.noSignInPrompts = noSignInPrompts === true;
      }
    } else {
      target = { id: store.newId(), name, cloud: cloud || store.data.activeCloud, tenant, username, autofill: autofillOn !== false, noSignInPrompts: noSignInPrompts === true };
      store.data.profiles.push(target);
      store.data.activeProfileByCloud[target.cloud] = target.id;
      store.data.activeCloud = target.cloud;
    }
    // The AWS fields, after the profile exists so a new AWS profile keeps them.
    const awsRefused = applyAwsFields(target, arg && typeof arg === 'object' ? arg : {});
    const gcpRefused = applyGcpFields(target, arg && typeof arg === 'object' ? arg : {});
    if (gcpRefused.length) {
      showMessageBox({
        type: 'warning',
        message: 'The Google Cloud project ID was not saved',
        detail: (id ? 'It did not look right and kept its earlier value. ' : 'It did not look right and was left empty. ') + 'A project ID is 6 to 30 lower-case letters, digits and hyphens, starting with a letter, such as contoso-prod.',
      });
    }
    if (awsRefused.length) {
      showMessageBox({
        type: 'warning',
        message: 'Some AWS settings were not saved',
        detail: (id ? 'These did not look right and kept their earlier value: ' : 'These did not look right and were left empty: ') + awsRefused.join(', ') + '. The start URL is your AWS access portal address, such as https://contoso.awsapps.com/start; the region is like us-east-1; the account ID is 12 digits.',
      });
    }
    if (target) {
      ensureProfileWorkspace(target);
      ensureProfileProject(target);
      if (removePassword) vault.clear(target.id);
      else if (password) {
        try {
          await vault.setPassword(target.id, password);
        } catch (err) {
          // The vault's own message is a full sentence (src/secret-box.js),
          // so it is shown as it is, with a period added only if it lacks one.
          const why = String((err && err.message) || 'Windows credential encryption is unavailable.').trim();
          showMessageBox({
            type: 'error',
            message: 'Could not save the password',
            detail: (/[.!?]$/.test(why) ? why : why + '.') + ' The password was not stored.',
          });
        }
        // The profile may have been deleted while the password was encrypting.
        // What follows is about this profile, so a removed one is let go of.
        if (!store.data.profiles.includes(target)) target = null;
      }
    }
    // A SAVED PASSWORD JUST CHANGED, OR AUTOFILL WAS TURNED OFF. Either way
    // the operator has acted on what the notice told them, so the stopped
    // attempt is theirs to restart. This and the Fill sign-in button are the
    // only two operator actions that re-arm an automatic submit; everything
    // else that could once do it (a reload, a redirect, a rebuilt view) no
    // longer can.
    if (target && (password || removePassword || autofillOn === false)) {
      autofill.forget(target.id);
      if (setAutofillNotice(target.id, null)) pushState();
    }
    store.save();
    restoreProfileTabs();
    showActiveView();
    pushState();
  }

  // Types a saved password into the sign-in page on screen.
  ipcMain.on('fill-signin', (e) => {
    if (!fromMainWindow(e)) return;
    const rec = activeViewRec();
    if (rec?.manualFill) rec.manualFill();
  });

  ipcMain.on('open-workspace', (e) => {
    if (!fromMainWindow(e)) return;
    const profile = store.activeProfile();
    if (profile.workspace) shell.openPath(profile.workspace).catch(() => {});
  });
}

module.exports = { wireProfileIpc };
