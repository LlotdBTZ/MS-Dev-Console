// The operator's own AWS and Google Cloud credential stores on this computer,
// and the guard kept over them while they exist.
//
// src/cloud-cli-env.js points every agent process at a profile's own folders,
// so the CLIs no longer USE the operator's ~/.aws, %APPDATA%\gcloud or ~/.boto.
// Two things it cannot do, because only moving the home folder would, and the
// operator chose a guard over that (docs/DECISIONS.md, 2026-12-14):
//
//   - stop an agent's file tools READING those files, static keys included;
//   - move the two stores the AWS tools use wherever their config points:
//     the AWS CLI's SSO token cache in %USERPROFILE%\.aws\sso\cache, which a
//     config naming the operator's own SSO start URL would reuse, and the AWS
//     .NET credential store in %LOCALAPPDATA%\AWSToolkit, which AWS Tools for
//     PowerShell (a ps_run) and the .NET SDK read on their own.
//
// So while a store exists: its folder is a private root the gate's file fence
// closes (Assistant._crossTenantRoots); the aws CLI is refused while the SSO
// cache holds anything, and AWS PowerShell while the .NET store exists; and
// main tells the operator once per new store. It is a guard, not isolation: a
// script using an AWS SDK, or a command built so no word of it names aws,
// still gets through, and Codex runs its own commands outside the gate
// altogether. A store that does not exist changes nothing.
//
// Pure apart from the filesystem, which is passed in.
'use strict';
const path = require('path');

// Each store: where it is, what to call it, and what it holds.
//   dir: true for a folder, which counts only when something is in it.
//
// On Windows gcloud keeps its files in %APPDATA%\gcloud and the AWS .NET store is
// in %LOCALAPPDATA%\AWSToolkit. On macOS and Linux gcloud uses $CLOUDSDK_CONFIG or
// ~/.config/gcloud, and there is no AWS .NET store (no AWSToolkit folder), so
// the 'aws-dotnet' entry simply never exists there. The .aws and .boto folders
// are the same on every OS.
function storeList(env, platform = process.platform) {
  const e = env && typeof env === 'object' ? env : {};
  const home = e.USERPROFILE || e.HOME || '';
  const local = e.LOCALAPPDATA || '';
  const roaming = e.APPDATA || '';
  const out = [];
  if (home) {
    out.push({ id: 'aws', label: 'AWS CLI configuration and credentials (.aws in your user folder)', path: path.join(home, '.aws'), dir: true });
    out.push({ id: 'boto', label: 'gsutil configuration (.boto in your user folder)', path: path.join(home, '.boto'), dir: false });
  }
  if (platform === 'win32') {
    if (local) out.push({ id: 'aws-dotnet', label: 'AWS .NET credential store (AWSToolkit in Local AppData)', path: path.join(local, 'AWSToolkit'), dir: true });
    if (roaming) out.push({ id: 'gcloud', label: 'gcloud configuration and credentials (gcloud in AppData)', path: path.join(roaming, 'gcloud'), dir: true });
  } else {
    const gcloud = e.CLOUDSDK_CONFIG || (home ? path.join(home, '.config', 'gcloud') : '');
    if (gcloud) out.push({ id: 'gcloud', label: 'gcloud configuration and credentials (gcloud in your .config folder)', path: gcloud, dir: true });
  }
  return out;
}

// Whether a path holds something: a file that exists, or a folder with at
// least one entry. A folder that exists but cannot be listed counts, so a
// permissions error errs towards guarding.
function holds(p, dir, fsMod) {
  try {
    const st = fsMod.statSync(p);
    if (!dir) return st.isFile();
    if (!st.isDirectory()) return false;
    try { return fsMod.readdirSync(p).length > 0; } catch { return true; }
  } catch {
    return false;
  }
}

// The stores that exist now, plus the two facts the command refusals need:
//   ssoCache    %USERPROFILE%\.aws\sso\cache holds a token
//   dotnetStore the AWS .NET store exists
//
// The SSO cache is also listed as a store of its own ('aws-sso'), inside the
// 'aws' one, so the operator is told when a token appears in a .aws folder
// they were already told about: from then on the aws CLI is refused, and the
// notice is what says why.
function present(env, fsMod, platform = process.platform) {
  const stores = storeList(env, platform).filter((s) => holds(s.path, s.dir, fsMod));
  const aws = stores.find((s) => s.id === 'aws');
  const ssoPath = aws ? path.join(aws.path, 'sso', 'cache') : '';
  const ssoCache = !!aws && holds(ssoPath, true, fsMod);
  if (ssoCache) stores.splice(stores.indexOf(aws) + 1, 0, { id: 'aws-sso', label: 'AWS SSO sign-in (the token cache in .aws\\sso\\cache)', path: ssoPath, dir: true });
  return { stores, ssoCache, dotnetStore: stores.some((s) => s.id === 'aws-dotnet') };
}

// AWS Tools for PowerShell, as a command names it: its modules, and the
// cmdlets that set up or read its credentials. A service cmdlet (Get-S3Bucket,
// Get-EC2Instance) loads the module on its own and is not caught here; the
// guard is best effort, as the file fence is for a shell (see the RULING in
// Assistant._touchesTicketRepo).
// Credentials? also catches the plural aliases AWSPowerShell still ships
// (Get-AWSCredentials, Clear-AWSCredentials).
const AWS_POWERSHELL = /\bAWS\.Tools\b|\bAWSPowerShell\b|-AWS(Credentials?|DefaultConfiguration|SSOToken|SSOSession)\b|\bInitialize-AWSDefault/i;

function namesAwsPowerShell(command) {
  return AWS_POWERSHELL.test(String(command || ''));
}

// What the agent is told, fixed text. It names the reason and what to do, and
// never the store's path, which the agent has no use for.
const REFUSED = Object.freeze({
  awsCli: 'The aws CLI is refused on this computer for now: its SSO token cache in your user folder holds a sign-in that is the operator\'s own, and aws reuses it whatever this profile\'s configuration says. Tell the operator what you would have run instead; do not try another way of reaching AWS.',
  awsPowerShell: 'AWS Tools for PowerShell is refused on this computer for now: it reads the operator\'s own AWS credential store and SSO sign-in whatever this profile\'s configuration says. Tell the operator what you would have run instead; do not try another way of reaching AWS.',
});

// The operator's notice: which stores, and what the guard does and does not do.
function noticeText(stores) {
  const names = stores.map((s) => '- ' + s.label).join('\n');
  return 'Microsoft Dev Console found your own cloud credentials on this computer:\n' + names + '\n\n' +
    'Assistants and terminals do not use them: each profile has its own AWS and Google Cloud folders. The assistants\' file tools cannot open them, ' +
    'the aws CLI is refused while an AWS SSO sign-in is cached here, and AWS Tools for PowerShell while that or the AWS .NET store is, because those two are read wherever a profile\'s configuration points.\n\n' +
    'This is a guard, not a wall: a script using an AWS SDK can still reach the SSO cache, and Codex runs its own commands outside these checks. ' +
    'Prefer the Claude engine for work near these accounts, and sign out of AWS SSO (aws sso logout) when you are not using it.';
}

// Whether to tell the operator, and what to remember. The notice comes once
// per store, not every launch: an operator who uses AWS SSO on purpose is told
// what the guard does and is not asked again. A store that goes away is
// forgotten, so one that comes back later is told about again.
//   seen     the store ids remembered from before (store.data.operatorStoreNotice)
//   current  the ids present now
// Returns { tell: ids new since last time, remember: the ids to keep }.
function noticeDecision(seen, current) {
  const was = new Set(Array.isArray(seen) ? seen.filter((x) => typeof x === 'string') : []);
  const now = Array.isArray(current) ? current : [];
  return { tell: now.filter((id) => !was.has(id)), remember: now.slice() };
}

module.exports = { storeList, present, namesAwsPowerShell, REFUSED, noticeText, noticeDecision };
