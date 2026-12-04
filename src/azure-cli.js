// Azure CLI credentials must be private to a Flightdeck tenant profile. Azure
// CLI normally uses one user-wide config directory, which makes `az login` in
// one tenant silently become Terraform's credential in another.
'use strict';

const fs = require('fs');
const path = require('path');

// graphResource is the Microsoft Graph a profile's tenant CLI sign-in is proved
// against. It follows the profile's cloud, because a GCC High tenant's token
// must come from the US Government Graph and never from the commercial one.
// Derived from the shared table in src/clouds.js; an unknown cloud has no
// config (cloud() below returns null).
const { STORAGE_RESOURCE, cloudTable } = require('./clouds');
const CLOUDS = cloudTable((c) => Object.freeze({ azCloud: c.azCloud, armEnvironment: c.armEnvironment, graphResource: c.graph }));
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Where the Azure SDKs, Az PowerShell's environment credential, azd and
// Terraform read a service principal, a certificate or a password from. They
// are the operator's own, set for their own work, and no profile's terminal or
// agent child process gets them: a script there that reached for them would
// act as the operator. Shared by terminals.js and Assistant so the two strip
// the same names.
const AZURE_IDENTITY_VARS = Object.freeze([
  'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET', 'AZURE_TENANT_ID', 'AZURE_USERNAME', 'AZURE_PASSWORD',
  'AZURE_FEDERATED_TOKEN_FILE', 'AZURE_CLIENT_CERTIFICATE_PATH', 'AZURE_CLIENT_CERTIFICATE_PASSWORD',
]);

// Whether an environment variable carries the operator's own Azure identity:
// the service principal and password variables above, Terraform's ARM_* ones,
// or the operator's own az login folder (AZURE_CONFIG_DIR). An agent's child
// process drops all of them before its profile's own values are added.
function isOperatorAzureVar(key) {
  const name = String(key || '').toUpperCase();
  return name.startsWith('ARM_') || name === 'AZURE_CONFIG_DIR' || AZURE_IDENTITY_VARS.includes(name);
}
const TENANT_DOMAIN = /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

function cloud(profile) {
  return CLOUDS[profile && profile.cloud] || null;
}

function config(profile, userDataDir) {
  const spec = cloud(profile);
  const id = String(profile && profile.id || '');
  if (!spec || !/^[a-zA-Z0-9_-]+$/.test(id)) return null;
  const dir = path.join(userDataDir, 'azure-cli', id);
  return {
    dir,
    azCloud: spec.azCloud,
    env: { AZURE_CONFIG_DIR: dir, ARM_ENVIRONMENT: spec.armEnvironment },
  };
}

// Remove a profile's private Azure CLI home when the profile is deleted. az
// keeps its MSAL token cache there, a refresh token for the client's Azure,
// and the delete dialog promises the profile leaves nothing like that behind.
// Only ever <userData>/azure-cli/<id>: config() already refuses an id that
// could climb out, and the parent is checked again so nothing wider can go.
// Returns null when the profile has no Azure CLI home to remove, true once it
// is gone (a folder that was never made counts), and false when it could not
// be removed (an open az console can hold a file on Windows), so the caller
// can say so.
function removeConfig(profile, userDataDir) {
  const c = config(profile, userDataDir);
  if (!c || path.dirname(c.dir) !== path.join(userDataDir, 'azure-cli')) return null;
  try {
    fs.rmSync(c.dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

function loginTenant(profile) {
  const recorded = String(profile && profile.graphTenantId || '').trim();
  if (GUID.test(recorded)) return recorded;
  const named = String(profile && profile.tenant || '').trim();
  return GUID.test(named) || TENANT_DOMAIN.test(named) ? named : null;
}

function account(value) {
  if (!value || typeof value !== 'object') return null;
  const tenantId = String(value.tenantId || '').trim();
  const subscriptionId = String(value.id || value.subscriptionId || '').trim();
  const cloudName = String(value.environmentName || value.cloud || '').trim();
  if (!GUID.test(tenantId) || !GUID.test(subscriptionId) || !cloudName) return null;
  return { tenantId, subscriptionId, subscriptionName: String(value.name || value.subscriptionName || '').trim(), cloud: cloudName };
}

function target(profile) {
  const t = profile && profile.azureTarget;
  const parsed = account(t);
  return parsed && parsed.cloud === cloud(profile)?.azCloud ? parsed : null;
}

function validateProfileAccount(profile, value) {
  const actual = account(value);
  const spec = cloud(profile);
  if (!spec) return { error: 'This profile is not an Azure tenant profile.' };
  if (!actual) return { error: 'Azure CLI did not return a valid tenant and subscription.' };
  if (actual.cloud.toLowerCase() !== spec.azCloud.toLowerCase()) return { error: `Azure CLI is using ${actual.cloud}, but this profile requires ${spec.azCloud}.` };
  // The sign-in runs with --allow-no-subscriptions, so a tenant with no Azure
  // subscription gets az's "tenant level account", whose subscription id is the
  // tenant id. It serves Graph and directory commands, but Terraform cannot
  // deploy into it, so it is never an Azure target.
  if (actual.subscriptionId.toLowerCase() === actual.tenantId.toLowerCase()) {
    return { error: `This profile's tenant CLI sign-in has no Azure subscription selected, so there is no Azure target to bind. If the tenant has one, select it in the ${SIGN_IN_CONTROL} console with az account set --subscription, then bind again.` };
  }
  // The tenant a Graph sign-in recorded decides, as it does for az login in
  // loginTenant: profile-save strips the onmicrosoft suffix, so the typed tenant
  // is usually a domain prefix, and az reports only the GUID. Checking the typed
  // value alone let a CLI sign-in that landed in the operator's own tenant be
  // bound to a client profile, and Terraform then ran against it. With neither
  // a recorded id nor a GUID typed, there is nothing trusted to compare with.
  const recordedTenant = String(profile.graphTenantId || '').trim();
  if (GUID.test(recordedTenant)) {
    if (recordedTenant.toLowerCase() !== actual.tenantId.toLowerCase()) return { error: 'Azure CLI tenant does not match the tenant this profile signed in to.' };
    return { ok: true, account: actual };
  }
  const namedTenant = String(profile.tenant || '').trim();
  if (GUID.test(namedTenant) && namedTenant.toLowerCase() !== actual.tenantId.toLowerCase()) return { error: 'Azure CLI tenant does not match this profile\'s configured tenant ID.' };
  return { ok: true, account: actual };
}

function verify(profile, value) {
  const checked = validateProfileAccount(profile, value);
  if (checked.error) return checked;
  const pinned = target(profile);
  if (!pinned) return { error: `No Azure target is bound to this profile. Use ${SIGN_IN_CONTROL} for this profile, select the subscription, then choose Bind Azure target.` };
  const actual = checked.account;
  if (actual.tenantId.toLowerCase() !== pinned.tenantId.toLowerCase() || actual.subscriptionId.toLowerCase() !== pinned.subscriptionId.toLowerCase()) {
    return { error: `Azure CLI target differs from this profile's bound tenant or subscription. Use ${SIGN_IN_CONTROL} for this profile and select the bound target before Terraform runs.` };
  }
  return { ok: true, account: actual };
}

// ---- Which of the two Azure sign-ins expired -------------------------------
// Two different credentials both look like "signing in to Azure", and only one
// of them is this one:
//
//   1. The portal/browser session partition, refreshed by signing in to a
//      portal tab. Nothing in this file touches it.
//   2. This profile's ISOLATED AZURE CLI HOME (the AZURE_CONFIG_DIR above),
//      refreshed only by the Sign in tenant CLI control. Terraform, container
//      builds and every subprocess on a tenant profile use THIS one.
//
// Refreshing one does nothing for the other. A client tenant's Conditional
// Access sign-in frequency ends (2) on a schedule - 12 hours is common - and
// Azure CLI then fails every command with AADSTS70043. That raw error reached
// two agents and the operator three times in one day, and nothing in Flightdeck
// ever said which credential was stale or that there were two, so the operator
// signed in to the portal and refreshed the wrong one.
//
// So the family is recognised in ONE place and translated for both audiences.
const SIGN_IN_EXPIRED = /AADSTS70043|AADSTS50173|AADSTS50078|AADSTS50079|AADSTS700082|AADSTS700084|token[_\s-]?expired|invalid[_\s-]?grant|interaction[_\s-]?required|refresh token (?:has )?(?:expired|is invalid)/i;
// Never signed in at all. Tested only AFTER the expiry family, because az
// prints "Please run 'az login'" for an expired token as well as a missing one.
const SIGN_IN_ABSENT = /please run ['"`]?az login|az login --scope|not logged in|no subscription found|please run ['"`]?az account set/i;

// How long one sign-in check is trusted before it is run again. Five minutes:
// the probe spawns az (about a second) and a state push happens many times a
// minute, so re-probing per render is out; and an expiry that arrives mid
// session has to be on screen well before the operator's next Terraform run.
// The exact expiry INSTANT is carried in the state, so the countdown stays
// accurate between probes without spawning anything - the TTL bounds only how
// stale the ANSWER can be, not how stale the clock is.
const SIGN_IN_TTL_MS = 5 * 60 * 1000;
// An expiry inside this window is worth saying out loud: this operator's tenant
// re-expires every 12 hours, so "expires at 10:49" is actionable and "expired"
// on its own is already late.
const SIGN_IN_SOON_MS = 60 * 60 * 1000;
// The one control that renews credential (2). Named here so the label, the
// tool-failure translation and the operator-facing messages cannot drift apart
// from the button in index.html. It is a TENANT sign-in, not an Azure-only
// one: a Microsoft 365 tenant with no Azure subscription signs in through it
// too, for Graph and directory work in the shell.
const SIGN_IN_CONTROL = 'Sign in tenant CLI';

// What the agent is told, wherever this failure surfaces. The correct action is
// the FIRST sentence on purpose: both agents that hit this reasoned backwards
// from a raw AADSTS code, behaved correctly, and still spent a turn on it.
// There is deliberately NO workaround here, because there is none: the agents
// that refused to edit ARM around Terraform state and to skip a pre-push hook
// were right, and a message that hinted otherwise would make them wrong.
const SIGN_IN_BLOCKED = [
  'STOP AND ASK THE OPERATOR TO SIGN IN. This profile\'s Azure CLI sign-in has expired, only a human can renew it, and you cannot do it yourself.',
  '',
  'WHAT EXPIRED: the isolated Azure CLI credential Microsoft Dev Console keeps for THIS profile (its own AZURE_CONFIG_DIR). Terraform, container builds and every shell command on this profile use it. The tenant\'s Conditional Access sign-in frequency ends it on a schedule, often every 12 hours.',
  '',
  'WHAT DOES NOT FIX IT: signing in to an Azure portal tab. That refreshes a different credential - the browser session - and changes nothing here. Nor can you: az login cannot complete in this non-interactive shell, and device code sign-in is not a fallback, because Conditional Access in these tenants commonly blocks it outright.',
  '',
  'WHAT FIXES IT: the operator clicks "' + SIGN_IN_CONTROL + '" in the Microsoft Dev Console assistant control strip for this profile and completes the interactive browser sign-in. Then retry this tool.',
  '',
  'THERE IS NO WORKAROUND, AND YOU MUST NOT INVENT ONE. Do not edit Azure resources directly to route around Terraform state, do not skip a hook or a check that failed for this reason, and do not retry in a loop. Report the blocker, say plainly that the operator must sign in again, and stop.',
].join('\n');

// What one sign-in check asks this profile's CLI for, in order.
//
// Microsoft Graph, in the profile's own cloud, for EVERY tenant profile. That
// is what proves the tenant sign-in itself: every tenant has Graph, including a
// Microsoft 365 tenant with no Azure subscription, whose CLI sign-in exists
// for Graph and directory work. Asking only for Storage, as this once did,
// reported such a tenant as broken when its sign-in was fine.
//
// Azure Storage only once an Azure target is bound. It is what Terraform remote
// state needs and nothing else here does, and a tenant with no subscription can
// refuse it outright, so it is its own answer and never the sign-in's.
function signInProbes(profile) {
  const spec = cloud(profile);
  if (!spec || (profile && profile.kind)) return [];
  const probes = [{ key: 'graph', resource: spec.graphResource }];
  if (target(profile)) probes.push({ key: 'storage', resource: STORAGE_RESOURCE });
  return probes;
}

// One check's raw outcomes, keyed as signInProbes names them, classified one
// by one. The sign-in state IS the Graph answer; Storage rides along as a
// separate state, or null when it was not asked for.
function signInCheck(results) {
  const r = results && typeof results === 'object' ? results : {};
  return { ...signInState(r.graph), storage: r.storage ? signInState(r.storage) : null };
}

// Classify one `az account get-access-token --resource <resource>` run, for
// either resource signInProbes asks for.
//
// Pure: the caller spawns the process and hands the outcome here, which is what
// makes every classification testable against real az output shapes. `result`:
//   { stdout, stderr, error, failed, timedOut, missingCli, missingConfigDir,
//     unsupported }
//
// Anything this cannot place is 'unknown'. Unknown is never 'expired': a probe
// that could not run must not accuse a working sign-in.
function signInState(result) {
  const r = result && typeof result === 'object' ? result : {};
  if (r.unsupported) return { state: 'unknown', reason: 'unsupported', detail: 'This profile does not use Azure CLI authentication.' };
  if (r.missingConfigDir) return { state: 'unknown', reason: 'no-config-dir', detail: 'This profile has no isolated Azure CLI directory yet.' };
  if (r.missingCli) return { state: 'unknown', reason: 'no-cli', detail: 'The Azure CLI was not found on this computer.' };
  if (r.timedOut) return { state: 'unknown', reason: 'timeout', detail: 'The Azure CLI sign-in check did not finish in time.' };
  const text = [r.stdout, r.stderr, r.error].map((v) => String(v || '')).join('\n');
  if (!r.failed) {
    const expiresOn = signInExpiry(r.stdout);
    return expiresOn === null
      ? { state: 'unknown', reason: 'unreadable', detail: 'The Azure CLI returned a token record Microsoft Dev Console could not read.' }
      : { state: 'signed-in', reason: 'token', expiresOn, detail: '' };
  }
  const detail = firstLine(r.stderr || r.error || text);
  if (SIGN_IN_EXPIRED.test(text)) return { state: 'expired', reason: 'conditional-access', detail };
  if (SIGN_IN_ABSENT.test(text)) return { state: 'signed-out', reason: 'no-login', detail };
  return { state: 'unknown', reason: 'error', detail };
}

// Whether this CLI home may still hold a sign-in that reaches the tenant.
// Signing the profile out of Microsoft does not touch it, so the sign-out
// message asks this before it says what is out of reach. Only a check that saw
// the home signed out or expired says no: 'unknown' is a check that could not
// run, and 'checking' or no answer at all is no check yet, and neither proves
// anything. No directory means nothing was ever signed in here.
function signInHeld(signIn, hasDir) {
  if (!hasDir) return false;
  const state = signIn && typeof signIn === 'object' ? signIn.state : null;
  return state !== 'signed-out' && state !== 'expired';
}

// az prints local wall-clock time with no zone ("2026-09-22 10:49:31.000000"),
// and newer versions also carry expires_on as epoch seconds.
function signInExpiry(stdout) {
  let token = null;
  try { token = JSON.parse(String(stdout || '')); } catch { return null; }
  if (!token || typeof token !== 'object') return null;
  const epoch = Number(token.expires_on);
  if (Number.isFinite(epoch) && epoch > 0) return epoch * 1000;
  const text = String(token.expiresOn || '').trim();
  if (!text) return null;
  const parsed = Date.parse(/[TZ]|[+-]\d\d:?\d\d$/.test(text) ? text : text.replace(/\.\d+$/, ''));
  return Number.isFinite(parsed) ? parsed : null;
}

function firstLine(text) {
  const line = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0] || '';
  return line.slice(0, 300);
}

function clockTime(ms) {
  const d = new Date(ms);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

// The persistent line on the profile's control strip. Every 'unknown' wording
// is a fixed string rather than anything built from process output, so a probe
// that failed for an unrelated reason can never read as an expired sign-in.
function signInLabel(signIn, now = Date.now()) {
  const s = signIn && typeof signIn === 'object' ? signIn : {};
  const renew = `Use ${SIGN_IN_CONTROL}; an Azure portal tab refreshes a different credential and will not renew it.`;
  if (s.state === 'expired') return `This profile's Azure CLI sign-in has expired. ${renew}`;
  if (s.state === 'signed-out') return `This profile's Azure CLI is not signed in. ${SIGN_IN_CONTROL} before Terraform, container builds or shell commands.`;
  if (s.state === 'checking') return 'Checking this profile\'s Azure CLI sign-in...';
  if (s.state === 'signed-in') {
    // "Microsoft Graph" says which answer this line is: a bound profile also
    // carries a separate Azure Storage line, and the two must not read as one.
    const at = Number(s.expiresOn);
    if (!Number.isFinite(at) || at <= 0) return 'Azure CLI signed in to this tenant (Microsoft Graph).';
    const left = at - now;
    if (left <= 0) return `This profile's Azure CLI sign-in expired at ${clockTime(at)}. ${renew}`;
    if (left <= SIGN_IN_SOON_MS) return `Azure CLI signed in to this tenant (Microsoft Graph), expires at ${clockTime(at)} (${Math.max(1, Math.round(left / 60000))} min).`;
    return `Azure CLI signed in to this tenant (Microsoft Graph), expires at ${clockTime(at)}.`;
  }
  const unknown = {
    timeout: 'Azure CLI sign-in state unknown: the check timed out.',
    'no-cli': 'Azure CLI sign-in state unknown: the Azure CLI was not found.',
    'no-config-dir': 'Azure CLI sign-in state unknown: this profile has no Azure CLI directory yet.',
    unreadable: 'Azure CLI sign-in state unknown: the token record could not be read.',
    unsupported: '',
  };
  return Object.prototype.hasOwnProperty.call(unknown, s.reason) ? unknown[s.reason] : 'Azure CLI sign-in state unknown.';
}

// What the renderer receives. No token, no stdout, only a state, the instant it
// expires, one sentence and a tone.
function signInView(signIn, now = Date.now()) {
  const s = signIn && typeof signIn === 'object' ? signIn : { state: 'unknown' };
  const state = ['signed-in', 'signed-out', 'expired', 'checking'].includes(s.state) ? s.state : 'unknown';
  const raw = Number(s.expiresOn);
  const expiresOn = Number.isFinite(raw) && raw > 0 ? raw : null;
  const stale = state === 'expired' || (state === 'signed-in' && expiresOn !== null && expiresOn <= now);
  const soon = state === 'signed-in' && expiresOn !== null && expiresOn > now && expiresOn - now <= SIGN_IN_SOON_MS;
  return {
    state,
    expiresOn,
    label: signInLabel({ ...s, state }, now),
    detail: s.detail ? String(s.detail).slice(0, 300) : '',
    tone: stale ? 'bad' : (soon || state === 'signed-out') ? 'warn' : '',
    storage: storageView(s.storage),
  };
}

// The Azure Storage line a bound profile carries under its sign-in line. Like
// signInLabel, every wording is fixed, and a check that could not run is never
// called an expiry. A token az was asked for and refused ('error') is said
// plainly, because that is exactly the case where Terraform remote state will
// fail while the tenant sign-in itself is fine.
function storageView(storage) {
  if (!storage || typeof storage !== 'object') return null;
  const state = ['signed-in', 'signed-out', 'expired'].includes(storage.state) ? storage.state : 'unknown';
  const refused = state === 'unknown' && storage.reason === 'error';
  const unknown = {
    timeout: 'Azure Storage token state unknown: the check timed out.',
    'no-cli': 'Azure Storage token state unknown: the Azure CLI was not found.',
    'no-config-dir': 'Azure Storage token state unknown: this profile has no Azure CLI directory yet.',
    unreadable: 'Azure Storage token state unknown: the token record could not be read.',
  };
  let label;
  if (state === 'signed-in') label = 'Azure Storage token OK: Terraform remote state can authenticate.';
  else if (state === 'expired') label = `Azure Storage token refused because this profile's sign-in has expired. Use ${SIGN_IN_CONTROL}.`;
  else if (state === 'signed-out') label = `Azure Storage token unavailable: this profile's Azure CLI is not signed in. Use ${SIGN_IN_CONTROL}.`;
  else if (refused) label = 'Azure Storage token could not be acquired, so Terraform remote state will not work yet.';
  else label = Object.prototype.hasOwnProperty.call(unknown, storage.reason) ? unknown[storage.reason] : 'Azure Storage token state unknown.';
  return {
    state,
    label,
    detail: storage.detail ? String(storage.detail).slice(0, 300) : '',
    tone: state === 'expired' ? 'bad' : (state === 'signed-out' || refused) ? 'warn' : '',
  };
}

// Is this subprocess output the expired-CLI-sign-in failure, and if so, what do
// both audiences need to read? Used by terraform_run, acr_remote_build,
// workspace_run and ps_run, which are the four paths that carry this credential.
function signInFailure(text) {
  return SIGN_IN_EXPIRED.test(String(text || '')) ? SIGN_IN_BLOCKED : null;
}

// signIn is whatever the host last learned from signInState, or nothing at all
// in a host that does not check. Absent, unreadable or unrecognised all render
// as "unknown", never as expired.
//
// quiet: the profile has sign-in prompts off (signin.promptsOff), so the host
// does not check and no sign-in line is drawn at all. On a profile with no
// tenant to sign in to, "not signed in" was a standing nag to do something the
// operator had said they do not want. The controls stay, Sign in tenant CLI
// included, because pressing it is signing in on purpose.
function view(profile, signIn, { quiet = false } = {}) {
  const t = target(profile);
  const available = !!cloud(profile) && !profile.kind;
  return {
    available,
    target: t ? { tenantId: t.tenantId, subscriptionId: t.subscriptionId, subscriptionName: t.subscriptionName, cloud: t.cloud } : null,
    signIn: available && !quiet ? signInView(signIn) : null,
  };
}

// Electron inherits the PATH of the process that launched it, which on Windows
// is often older or narrower than an interactive PowerShell PATH. The MSI Azure
// CLI entry point is also a .cmd file, which execFile cannot launch directly.
// Resolve that wrapper to the bundled Python executable and invoke the CLI
// module without a shell. pathDir is still exposed for Terraform's AzureRM
// provider, which discovers `az` itself.
function command(env = process.env, platform = process.platform, exists = fs.existsSync) {
  if (platform !== 'win32') return { file: 'az', args: [], pathDir: null };
  const e = env || {};
  const pathValue = e.Path || e.PATH || e.path || '';
  const candidates = [];
  if (e.AZURE_CLI_PATH) candidates.push(String(e.AZURE_CLI_PATH));
  for (const dir of String(pathValue).split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(dir, 'az.exe'), path.join(dir, 'az.cmd'));
  }
  for (const base of [e.ProgramFiles, e['ProgramFiles(x86)']].filter(Boolean)) {
    candidates.push(path.join(base, 'Microsoft SDKs', 'Azure', 'CLI2', 'wbin', 'az.cmd'));
  }
  if (e.LOCALAPPDATA) candidates.push(path.join(e.LOCALAPPDATA, 'Programs', 'Azure CLI', 'wbin', 'az.cmd'));

  for (const candidate of candidates) {
    if (!candidate || !exists(candidate)) continue;
    const full = path.resolve(candidate);
    if (/\.cmd$/i.test(full)) {
      const python = path.resolve(path.dirname(full), '..', 'python.exe');
      if (exists(python)) return { file: python, args: ['-IBm', 'azure.cli'], pathDir: path.dirname(full) };
      continue;
    }
    return { file: full, args: [], pathDir: path.dirname(full) };
  }
  return { file: 'az', args: [], pathDir: null };
}

// A value inside a PowerShell single-quoted string. Windows PowerShell ends
// such a string at FIVE characters, not one: the ASCII apostrophe and the
// typographic single quotes U+2018 to U+201B. The console script travels as
// UTF-16 -EncodedCommand, so a profile name pasted from Word ("Bob<U+2019>s
// Clinic") reached the parser intact, and doubling only the ASCII apostrophe
// let it close the literal: the script failed to parse and az login never ran,
// and a crafted name ran statements of its own. PowerShell reads any doubled
// quote character as one literal character, so doubling each of the five
// keeps the value exactly.
function psEscape(value) {
  return String(value == null ? '' : value).replace(/['\u2018-\u201B]/g, (q) => q + q);
}

function psQuote(value) {
  return "'" + psEscape(value) + "'";
}

// The script the Sign in tenant CLI console runs, built here rather than in
// main.js so that what it asks az for can be tested without Electron.
//
// --allow-no-subscriptions is what makes this a TENANT sign-in: without it, az
// login fails outright in a Microsoft 365 tenant that has no Azure
// subscription, and every CLI-based Graph action for that tenant stays
// blocked. The sign-in is then proved the way signInProbes proves it in the
// background - Graph for every profile, Storage only once a target is bound -
// and each answer is printed on its own line, so a tenant with no subscription
// is not told its sign-in failed because Storage refused it.
function consoleScript(profile, config, command) {
  const spec = cloud(profile);
  const tenant = loginTenant(profile);
  const pathDir = command && command.pathDir;
  const probes = signInProbes(profile);
  const says = {
    graph: ['Microsoft Graph: this tenant CLI sign-in can reach Graph for the tenant.', 'Microsoft Graph: this sign-in could not acquire a Graph token for the tenant, so Graph and directory commands will fail.'],
    storage: ['Azure Storage: token acquired, so Terraform remote state can authenticate.', 'Azure Storage: no token could be acquired, so Terraform remote state will not work yet.'],
  };
  return [
    `$Host.UI.RawUI.WindowTitle = ${psQuote('Microsoft Dev Console tenant CLI - ' + String(profile && profile.name || ''))}`,
    `$env:AZURE_CONFIG_DIR = ${psQuote(config.dir)}`,
    `$env:ARM_ENVIRONMENT = ${psQuote(config.env.ARM_ENVIRONMENT)}`,
    ...(pathDir ? [`$env:Path = ${psQuote(pathDir + path.delimiter)} + $env:Path`] : []),
    `az cloud set --name ${spec.azCloud}`,
    'if ($LASTEXITCODE -ne 0) { Write-Error "Could not select the Microsoft Dev Console Azure cloud."; return }',
    'az account clear',
    tenant ? `az login --allow-no-subscriptions --tenant ${psQuote(tenant)}` : 'az login --allow-no-subscriptions',
    'if ($LASTEXITCODE -ne 0) { Write-Error "The tenant CLI sign-in did not complete."; return }',
    // One element per if/else: the lines are joined with semicolons, and a
    // semicolon between a closing brace and else is a PowerShell parse error.
    ...probes.flatMap((p) => [
      `az account get-access-token --resource ${p.resource} --output none`,
      `if ($LASTEXITCODE -eq 0) { Write-Host "${says[p.key][0]}" } else { Write-Warning "${says[p.key][1]}" }`,
    ]),
    'az account show --output table',
    `Write-Host "If this tenant has an Azure subscription for Terraform or container builds, select it with: az account set --subscription <subscription-id>, then return to Microsoft Dev Console and choose Bind Azure target. A tenant with no Azure subscription needs no bind."`,
  ].join('; ');
}

function windowsLaunch(encodedScript) {
  const encoded = String(encodedScript || '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  // A GUI Electron process has no console for powershell.exe to inherit.
  // Start-Process with an explicit normal window performs the ShellExecute
  // handoff that creates a visible console. Both scripts are encoded, so
  // profile data never enters a cmd.exe or PowerShell command string.
  const bootstrap = [
    `$p = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoLogo','-NoProfile','-NoExit','-EncodedCommand','${encoded}') -WindowStyle Normal -PassThru`,
    'if (-not $p) { exit 1 }',
  ].join('; ');
  return {
    file: 'powershell.exe',
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(bootstrap, 'utf16le').toString('base64')],
  };
}

module.exports = {
  CLOUDS, STORAGE_RESOURCE, AZURE_IDENTITY_VARS, isOperatorAzureVar, config, removeConfig, loginTenant, account, target, validateProfileAccount, verify, view, command, windowsLaunch,
  psEscape, psQuote, consoleScript,
  SIGN_IN_TTL_MS, SIGN_IN_SOON_MS, SIGN_IN_CONTROL, SIGN_IN_BLOCKED,
  signInProbes, signInCheck, signInState, signInHeld, signInExpiry, signInLabel, signInView, signInFailure,
};
