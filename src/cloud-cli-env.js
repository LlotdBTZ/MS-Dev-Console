// AWS and Google Cloud credentials must be private to a Flightdeck profile,
// as Azure CLI's already are (src/azure-cli.js).
//
// The AWS CLI and SDKs read the operator's own keys from AWS_* variables and
// from %USERPROFILE%\.aws, and gcloud, gsutil and Google's client libraries
// read theirs from GOOGLE_*, CLOUDSDK_* and BOTO_* variables and from
// %APPDATA%\gcloud. Every agent child process and every terminal used to
// inherit all of that, on every profile, Microsoft ones included, so an agent
// that ran `aws` or `gcloud` (on Auto-run, with no card) acted as the operator
// in whatever account their own machine was signed in to.
//
// So the operator's variables are dropped, and each profile's processes are
// pointed at a folder of the profile's own (under userData, never the data
// folder, which can sit in OneDrive): AWS_CONFIG_FILE and
// AWS_SHARED_CREDENTIALS_FILE at files in <userData>/cloud-cli/<id>/aws, and
// CLOUDSDK_CONFIG, which also moves Google's application default credentials,
// at <userData>/cloud-cli/<id>/gcloud. Until a profile signs in there (phase 2
// of AWS and Google Cloud support), those folders are empty, so a credentialed
// call fails asking for a sign-in instead of reaching the operator's account.
//
// What this does NOT cover, because only moving the home folder (USERPROFILE,
// LOCALAPPDATA) would: the AWS CLI's SSO token cache in
// %USERPROFILE%\.aws\sso\cache, which it uses whatever AWS_CONFIG_FILE says,
// and the AWS .NET credential store in %LOCALAPPDATA%\AWSToolkit, which AWS
// Tools for PowerShell (so a ps_run) and the .NET SDK read. A process that
// named the operator's SSO start URL could reuse a cached token, and a .NET
// process could reach a stored profile. Recorded in the backlog; both need a
// per-profile home, or a check, before phase 2's sign-in.
//
// No Electron. The caller makes the folders; removeProfileDirs takes the
// filesystem as an argument, so a test can hand it a fake one.
'use strict';
const path = require('path');
const crypto = require('crypto');

// Variable families the CLIs and SDKs take credentials, accounts, projects or
// config locations from. Whole prefixes rather than a list of names: both
// providers add variables often (AWS_CONTAINER_CREDENTIALS_*, AWS_SSO_*,
// CLOUDSDK_AUTH_*, GOOGLE_IMPERSONATE_*), and a name missed here is a
// credential handed on. AWS_REGION and the like go with them; a profile's own
// region is phase 2's to set.
const OPERATOR_PREFIXES = Object.freeze(['AWS_', 'GOOGLE_', 'GCLOUD_', 'CLOUDSDK_']);
// gsutil's boto config, which can hold HMAC keys and an OAuth refresh token,
// and the metadata-server switches below, which are ours to set.
const OPERATOR_NAMES = Object.freeze(['BOTO_CONFIG', 'BOTO_PATH', 'NO_GCE_CHECK']);

// Whether an environment variable is the operator's AWS or Google Cloud
// configuration, which no profile's process may inherit.
function isOperatorCloudVar(key) {
  const name = String(key || '').toUpperCase();
  return OPERATOR_PREFIXES.some((p) => name.startsWith(p)) || OPERATOR_NAMES.includes(name);
}

// Shared by every process that serves no profile (the prompt suggestion's
// run, for one). A dot is not a character a plain id may hold, so no profile,
// whatever its id, can be handed this folder or have it removed with it.
const NO_PROFILE = '.none';

// The folder name for a profile id: the id itself when it is a plain one, as
// azure-cli.js requires, or a hash of it, so no id can climb out of the parent
// or name a device. A hashed folder still belongs to that one profile.
function folderId(profileId) {
  if (profileId === null || profileId === undefined || profileId === '') return NO_PROFILE;
  const raw = String(profileId);
  return /^[A-Za-z0-9_-]{1,128}$/.test(raw) ? raw : 'h' + crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32);
}

// The parents: the agents' folders, and the ones a workspace profile's
// terminals get instead (terminals.js terminalEnv). A workspace's agent (the
// Playbook author keeps Bash on Auto-run) must not find a sign-in the operator
// made in that workspace's terminal, which is why terminals there have their
// own Azure CLI folder too (azure-terminal).
const AGENT_PARENT = 'cloud-cli';
const TERMINAL_PARENT = 'cloud-cli-terminal';

// A profile's own AWS and gcloud folders, under userDataDir: the agents' ones,
// or with terminal: true its terminals'. null without a userDataDir: the
// caller then fails closed (see isolate).
function profileDirs(userDataDir, profileId, { terminal = false } = {}) {
  if (typeof userDataDir !== 'string' || !userDataDir) return null;
  const base = path.join(userDataDir, terminal ? TERMINAL_PARENT : AGENT_PARENT, folderId(profileId));
  return { base, aws: path.join(base, 'aws'), gcloud: path.join(base, 'gcloud') };
}

// The variables that point the CLIs at a profile's folders and keep them off
// the machine's own cloud identity.
//
// GOOGLE_APPLICATION_CREDENTIALS and BOTO_CONFIG point at files in the
// profile's gcloud folder rather than being left unset. Unset, Google's client
// libraries look for application default credentials in %APPDATA%\gcloud (not
// all of them honour CLOUDSDK_CONFIG), and gsutil and boto read %USERPROFILE%\.boto,
// so removing the operator's values alone would hand the operator's files back.
// Named, a library reads only that file and fails when it is not there. The
// ADC path is where `gcloud auth application-default login` writes under this
// CLOUDSDK_CONFIG, so a profile's own sign-in will be found there.
//
// The metadata-server switches matter on a
// computer that is itself an EC2 or Compute Engine VM, whose instance role
// every SDK would otherwise pick up as a last resort:
//   AWS_EC2_METADATA_DISABLED            AWS CLI and SDKs
//   CLOUDSDK_CORE_CHECK_GCE_METADATA     gcloud's core/check_gce_metadata
//   NO_GCE_CHECK                         Google's auth libraries
function isolatedVars(dirs) {
  return {
    AWS_CONFIG_FILE: path.join(dirs.aws, 'config'),
    AWS_SHARED_CREDENTIALS_FILE: path.join(dirs.aws, 'credentials'),
    AWS_EC2_METADATA_DISABLED: 'true',
    CLOUDSDK_CONFIG: dirs.gcloud,
    GOOGLE_APPLICATION_CREDENTIALS: path.join(dirs.gcloud, 'application_default_credentials.json'),
    BOTO_CONFIG: path.join(dirs.gcloud, 'boto'),
    BOTO_PATH: path.join(dirs.gcloud, 'boto'),
    CLOUDSDK_CORE_CHECK_GCE_METADATA: 'false',
    NO_GCE_CHECK: 'true',
  };
}

// env, with the operator's AWS and Google Cloud variables removed and the
// profile's own folders in their place. Changes env in place and returns it.
// With no folders (no userDataDir), the variables still point somewhere that
// holds nothing: a folder under the system temp directory, never the default
// locations the CLIs would fall back to.
function isolate(env, dirs, tmpDir) {
  for (const key of Object.keys(env)) if (isOperatorCloudVar(key)) delete env[key];
  const use = dirs || profileDirs(path.join(tmpDir, 'flightdeck-cloud-none'), null);
  Object.assign(env, isolatedVars(use));
  return env;
}

// When a profile is deleted: its AWS and gcloud folders go with it, the
// agents' and its terminals', as its Azure CLI folders do, because the delete
// dialog promises it leaves no sign-in behind. A hashed id's folders are that
// profile's own and go too. null: no profile id, so no folder of its own;
// true: gone, or never were; false: one could not be removed (a CLI still
// running in it can hold a file).
function removeProfileDirs(userDataDir, profileId, fsMod) {
  if (typeof profileId !== 'string' || !profileId || typeof userDataDir !== 'string' || !userDataDir) return null;
  let ok = true;
  for (const terminal of [false, true]) {
    const dirs = profileDirs(userDataDir, profileId, { terminal });
    if (!dirs || path.basename(dirs.base) === NO_PROFILE) return null;
    try {
      fsMod.rmSync(dirs.base, { recursive: true, force: true });
    } catch {
      ok = false;
    }
  }
  return ok;
}

module.exports = { NO_PROFILE, removeProfileDirs, OPERATOR_PREFIXES, OPERATOR_NAMES, isOperatorCloudVar, folderId, profileDirs, isolatedVars, isolate };
