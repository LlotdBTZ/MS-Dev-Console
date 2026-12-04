// Portal catalog - data only. Every URL verified against official Microsoft
// Learn documentation (endpoint lists, US Government service descriptions)
// on 2026-08-27 by an adversarial doc-check pass.
// urlTemplate placeholders: {tenant} is the profile tenant name. {spo} is the
// SharePoint host prefix, which main.js resolves from the tenant INITIAL
// onmicrosoft domain via Graph and caches on the profile. Never build a
// SharePoint host from a vanity domain: it yields a host that does not resolve.
// Until {spo} is known, `url` is used (Commercial has a documented redirect to
// the signed-in tenant).
'use strict';

const CLOUDS = [
  { id: 'commercial', name: 'Commercial', short: 'COM', login: 'login.microsoftonline.com', color: '#50a5ff' },
  { id: 'gcchigh', name: 'GCC High', short: 'GCCH', login: 'login.microsoftonline.us', color: '#ffb93c' },
];

// Azure leads: it is the most-used workload here. Order within a category
// follows each cloud's PORTALS array (Azure portal is listed before DevOps).
const CATEGORY_ORDER = [
  'Azure',
  'AI',
  'Microsoft 365',
  'Identity',
  'Endpoint & Devices',
  'Security',
  'Compliance',
  'Power Platform',
  'Other',
];

const PORTALS = {
  commercial: [
    { id: 'm365-admin', name: 'Microsoft 365 admin center', url: 'https://admin.microsoft.com', category: 'Microsoft 365' },
    { id: 'exchange-admin', name: 'Exchange admin center', url: 'https://admin.exchange.microsoft.com', category: 'Microsoft 365' },
    // Documented generic redirect to the signed-in tenant's SPO admin site
    { id: 'sharepoint-admin', name: 'SharePoint admin center', url: 'https://go.microsoft.com/fwlink/?linkid=2185219', urlTemplate: 'https://{spo}-admin.sharepoint.com', category: 'Microsoft 365' },
    { id: 'teams-admin', name: 'Teams admin center', url: 'https://admin.teams.microsoft.com', category: 'Microsoft 365' },
    { id: 'm365-apps-admin', name: 'M365 Apps admin center', url: 'https://config.office.com', category: 'Microsoft 365' },
    { id: 'viva-engage-admin', name: 'Viva Engage admin center', url: 'https://engage.cloud.microsoft/main/admin', category: 'Microsoft 365' },
    { id: 'entra', name: 'Entra admin center', url: 'https://entra.microsoft.com', category: 'Identity' },
    { id: 'intune', name: 'Intune admin center', url: 'https://intune.microsoft.com', category: 'Endpoint & Devices' },
    { id: 'intune-education', name: 'Intune for Education', url: 'https://intuneeducation.portal.azure.com', category: 'Endpoint & Devices' },
    // media: true marks the remote desktop web clients, the only pages that may
    // use the microphone. See mediaHosts below.
    { id: 'windows365', name: 'Windows 365', url: 'https://windows365.microsoft.com', category: 'Endpoint & Devices', media: true },
    { id: 'avd', name: 'AVD web client', url: 'https://windows.cloud.microsoft/', category: 'Endpoint & Devices', media: true },
    { id: 'defender', name: 'Microsoft Defender portal', url: 'https://security.microsoft.com', category: 'Security' },
    { id: 'security-copilot', name: 'Security Copilot', url: 'https://securitycopilot.microsoft.com', category: 'Security' },
    { id: 'purview', name: 'Purview portal', url: 'https://purview.microsoft.com', category: 'Compliance' },
    { id: 'azure-portal', name: 'Azure portal', url: 'https://portal.azure.com', category: 'Azure' },
    { id: 'azure-devops', name: 'Azure DevOps', url: 'https://dev.azure.com', category: 'Azure' },
    { id: 'ai-foundry', name: 'Microsoft Foundry', url: 'https://ai.azure.com', category: 'AI' },
    { id: 'power-platform', name: 'Power Platform admin center', url: 'https://admin.powerplatform.microsoft.com', category: 'Power Platform' },
    { id: 'power-bi', name: 'Power BI service', url: 'https://app.powerbi.com', category: 'Power Platform' },
    { id: 'fabric', name: 'Microsoft Fabric', url: 'https://app.fabric.microsoft.com', category: 'Power Platform' },
    { id: 'm365-lighthouse', name: 'Microsoft 365 Lighthouse', url: 'https://lighthouse.microsoft.com', category: 'Other' },
    { id: 'partner-center', name: 'Partner Center', url: 'https://partner.microsoft.com/dashboard/home', category: 'Other' },
    { id: 'browser', name: 'Web browser', url: 'about:blank', category: 'Other', browser: true },
  ],
  gcchigh: [
    { id: 'm365-admin', name: 'Microsoft 365 admin center', url: 'https://portal.office365.us/adminportal/home', category: 'Microsoft 365' },
    { id: 'exchange-admin', name: 'Exchange admin center', url: 'https://admin.exchange.office365.us', category: 'Microsoft 365' },
    { id: 'sharepoint-admin', name: 'SharePoint admin center', urlTemplate: 'https://{spo}-admin.sharepoint.us', category: 'Microsoft 365' },
    { id: 'teams-admin', name: 'Teams admin center', url: 'https://admin.gov.teams.microsoft.us', category: 'Microsoft 365' },
    { id: 'teams-rooms-pro', name: 'Teams Rooms Pro Management', url: 'https://devices.gov.teams.microsoft.us', category: 'Microsoft 365' },
    { id: 'm365-apps-admin', name: 'M365 Apps admin center', url: 'https://config.office365.us', category: 'Microsoft 365' },
    { id: 'entra', name: 'Entra admin center', url: 'https://entra.microsoft.us', category: 'Identity' },
    { id: 'intune', name: 'Intune admin center', url: 'https://intune.microsoft.us', category: 'Endpoint & Devices' },
    { id: 'intune-company-portal', name: 'Intune Company Portal (web)', url: 'https://portal.manage.microsoft.us', category: 'Endpoint & Devices' },
    { id: 'avd', name: 'AVD web client', url: 'https://client.wvd.azure.us/arm/webclient/index.html', category: 'Endpoint & Devices', media: true },
    { id: 'defender', name: 'Microsoft Defender portal', url: 'https://security.microsoft.us', category: 'Security' },
    { id: 'purview', name: 'Purview portal', url: 'https://purview.microsoft.us', category: 'Compliance' },
    { id: 'azure-portal', name: 'Azure Government portal', url: 'https://portal.azure.us', category: 'Azure' },
    // Azure Government Foundry. The government docs give the portal endpoint as
    // https://ai.azure.us/nextgen and the region-support page gives the bare
    // host; the bare host is what a person types, and it lands on the portal.
    { id: 'ai-foundry', name: 'Microsoft Foundry', url: 'https://ai.azure.us', category: 'AI' },
    { id: 'power-platform', name: 'Power Platform admin center', url: 'https://high.admin.powerplatform.microsoft.us', category: 'Power Platform' },
    { id: 'power-apps-maker', name: 'Power Apps maker portal', url: 'https://make.high.powerapps.us', category: 'Power Platform' },
    { id: 'power-automate-maker', name: 'Power Automate maker portal', url: 'https://make.high.powerautomate.us', category: 'Power Platform' },
    { id: 'copilot-studio', name: 'Copilot Studio', url: 'https://high.powerva.microsoft.us', category: 'Power Platform' },
    { id: 'power-bi', name: 'Power BI service', url: 'https://app.high.powerbigov.us', category: 'Power Platform' },
    { id: 'browser', name: 'Web browser', url: 'about:blank', category: 'Other', browser: true },
  ],
};

// The ids this build ships, snapshotted before any operator entry can be
// added, so "collides with a built-in portal" keeps meaning the shipped
// catalog however many times applyLocalPortals runs.
const BUILTIN_IDS = Object.fromEntries(CLOUDS.map((c) => [c.id, (PORTALS[c.id] || []).map((p) => p.id)]));
function builtinIds() {
  return Object.fromEntries(Object.entries(BUILTIN_IDS).map(([cloud, ids]) => [cloud, [...ids]]));
}

// A private build may add operator-specific sites without putting those URLs
// in the shared portal catalog. Nothing is read from disk here: the file lives
// in the app-data folder, never in the packaged tree, and main validates it
// through src/local-portals.js and hands the survivors in at startup. Read
// that file for why the source of truth moved.
//
// A nav entry joins the catalog DATA so findPortal can resolve its tab, its
// view and its chip like any other portal, but portalsForCloud filters it back
// out, so it never reaches the strip, the category menus, the launch tiles,
// the command palette or a voice jump. Its own top-bar button is the only way
// in. An entry without nav keeps the original behaviour of appearing in its
// cloud's catalog.
function applyLocalPortals(entries) {
  const applied = [];
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || !e.id || !e.url) continue;
    const list = PORTALS[e.cloud];
    if (!list || list.some((p) => p.id === e.id)) continue;
    list.push({
      id: e.id,
      name: e.name,
      short: e.short || e.name,
      url: e.url,
      category: e.category,
      local: true,
      nav: e.nav === true,
      profile: e.profile || null,
    });
    applied.push(e.id);
  }
  return applied;
}

// Compact labels for the banner strip; full names stay in tooltips and tiles.
const SHORT = {
  'm365-admin': 'M365 Admin',
  'exchange-admin': 'Exchange',
  'sharepoint-admin': 'SharePoint',
  'teams-admin': 'Teams',
  'teams-rooms-pro': 'Teams Rooms',
  'm365-apps-admin': 'M365 Apps',
  'viva-engage-admin': 'Viva Engage',
  owa: 'Outlook Web',
  entra: 'Entra',
  intune: 'Intune',
  'intune-education': 'Intune EDU',
  'intune-company-portal': 'Company Portal',
  windows365: 'Windows 365',
  avd: 'AVD',
  defender: 'Defender',
  'security-copilot': 'Sec Copilot',
  purview: 'Purview',
  'azure-portal': 'Azure',
  'azure-devops': 'DevOps',
  'ai-foundry': 'Foundry',
  'power-platform': 'Power Platform',
  'power-apps-maker': 'Power Apps',
  'power-automate-maker': 'Power Automate',
  'copilot-studio': 'Copilot Studio',
  'power-bi': 'Power BI',
  fabric: 'Fabric',
  'm365-lighthouse': 'Lighthouse',
  'partner-center': 'Partner Center',
  browser: 'Browser',
};

function portalsForCloud(cloudId) {
  const list = PORTALS[cloudId] || [];
  return list
    // A nav entry has its own top-bar button and is deliberately absent from
    // every launch surface this feeds. See applyLocalPortals.
    .filter((p) => p.nav !== true)
    .map((p, i) => ({ ...p, short: p.short || SHORT[p.id] || p.name, _i: i }))
    .sort(
      (a, b) =>
        CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category) ||
        a._i - b._i
    )
    .map(({ _i, ...p }) => p);
}

function findPortal(cloudId, portalId) {
  return (PORTALS[cloudId] || []).find((p) => p.id === portalId) || null;
}

// The hosts allowed to use the microphone, taken from the entries marked
// media: true in every cloud. Windows App in a web browser redirects the local
// microphone into the remote session
// (https://learn.microsoft.com/windows-app/compare-platforms-features#redirection),
// so denying these pages would quietly break a remote meeting or dictation
// inside the desktop. Every other portal and the Web browser tab are denied.
//
// Taken from the catalog rather than typed out a second time, so a URL change
// here moves the allow-list with it. Which host actually asks for the
// microphone at runtime is unverified; a wrong host shows up as a
// microphone-blocked mark on the tab, not as a silent failure.
function mediaHosts() {
  const hosts = [];
  for (const cloud of CLOUDS) {
    for (const p of PORTALS[cloud.id] || []) {
      if (p.media !== true || !p.url) continue;
      const host = new URL(p.url).hostname.toLowerCase();
      if (!hosts.includes(host)) hosts.push(host);
    }
  }
  return hosts;
}

// Microsoft pages a catalog portal takes the operator into that no catalog
// entry names, and that paste into a remote session from the clipboard: Azure
// Cloud Shell runs in a frame from ux.console, and an Azure Bastion session
// opens in its own page under bastion (bst-<id>.bastion.azure.com). A page is
// judged on its own host, not the portal around it, so without these the
// clipboard would be refused inside Cloud Shell and a Bastion session.
const SESSION_HOSTS = Object.freeze({
  commercial: Object.freeze(['ux.console.azure.com', 'bastion.azure.com']),
  gcchigh: Object.freeze(['ux.console.azure.us', 'bastion.azure.us']),
});

// One cloud's own hosts: its sign-in host, its SESSION_HOSTS and every https
// catalog portal's host, the operator's local portals included once they are
// applied. The Web browser entry adds nothing. A cloud this build does not
// offer has none. Read from the catalog each time rather than typed out, so a
// portal added here moves every list built on this with it.
function cloudHosts(cloudId) {
  const hosts = [];
  const cloud = CLOUDS.find((c) => c.id === cloudId);
  if (!cloud) return hosts;
  const add = (u) => {
    try {
      const url = new URL(u);
      const host = url.hostname.toLowerCase();
      if (url.protocol === 'https:' && host && !hosts.includes(host)) hosts.push(host);
    } catch { /* not a URL, so not a host */ }
  };
  add('https://' + cloud.login + '/');
  for (const h of SESSION_HOSTS[cloud.id] || []) add('https://' + h + '/');
  for (const p of PORTALS[cloud.id] || []) if (p.url) add(p.url);
  return hosts;
}

// The hosts trusted with the permissions a page could otherwise use against
// the operator without a word on screen: reading the clipboard, handing a URL
// to a Windows app, and the location (see mediaPermissionHandlers in
// voice-ipc.js). They are every cloud's own hosts, because the sites the Web
// browser tab holds are exactly the ones that must not be trusted. A fresh
// array each call, so a caller that edits the list cannot widen the next one.
function trustedHosts() {
  const hosts = [];
  for (const cloud of CLOUDS) {
    for (const h of cloudHosts(cloud.id)) if (!hosts.includes(h)) hosts.push(h);
  }
  return hosts;
}

// The id of the OTHER cloud a URL belongs to, for a profile in cloudId, or ''
// when it belongs to the profile's own cloud or to neither. A URL belongs to
// a cloud when its host is, or is under, one of that cloud's own hosts, so
// ms.portal.azure.com is commercial. A profile's partition holds only its own
// cloud's session, so a GCC High profile sent to portal.azure.com lands on
// commercial sign-in, where anything typed is a GCC High identity sent to a
// commercial endpoint. main.js refuses those URLs to the agent. A profile in a
// cloud this build does not offer owns no host, so every catalog host is
// another cloud's to it.
function otherCloudOf(cloudId, url) {
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
  if (!host) return '';
  const under = (list) => list.some((h) => host === h || host.endsWith('.' + h));
  if (under(cloudHosts(cloudId))) return '';
  const other = CLOUDS.find((c) => c.id !== cloudId && under(cloudHosts(c.id)));
  return other ? other.id : '';
}

// Whether a URL is https on the exact host of one of this cloud's catalog
// portals (the operator's local portals included once applied). The assistant
// gate uses it to tell a portal page Microsoft (or the operator) runs from any
// other page under a Microsoft domain: a query string or path sent to a
// catalog portal reaches only that portal, while contoso.sharepoint.com, a
// customer VM or an API gateway can be a stranger's server. Exact hosts only,
// never "under": the sign-in host is left out on purpose, because an
// authorize URL there hands its state parameter to whatever redirect_uri an
// attacker's app registration names.
function isCatalogPortalHost(cloudId, url) {
  let u;
  try { u = new URL(String(url)); } catch { return false; }
  if (u.protocol !== 'https:' || !u.hostname) return false;
  const host = u.hostname.toLowerCase();
  return (PORTALS[cloudId] || []).some((p) => {
    try {
      const own = new URL(p.url);
      return own.protocol === 'https:' && own.hostname.toLowerCase() === host;
    } catch {
      return false;
    }
  });
}

module.exports = { CLOUDS, PORTALS, CATEGORY_ORDER, portalsForCloud, findPortal, mediaHosts, trustedHosts, otherCloudOf, isCatalogPortalHost, applyLocalPortals, builtinIds };
