// Every Microsoft endpoint Flightdeck uses, per cloud, in one table.
//
// The same hosts used to be typed out separately in graph-auth.js (sign-in,
// Graph, ARM, Exchange), azure-cli.js (the az cloud names and the Graph a CLI
// sign-in is proved against), lowrisk.js (Graph and SharePoint hosts for the
// relaxed gate), autofill.js (the sign-in pages a password may be typed into)
// and main.js (the storage resource). A host corrected in one place stayed
// wrong in the others. Each of those modules now derives its own table from
// this one.
//
// What this does NOT decide is what an unknown cloud means. That differs on
// purpose and stays with each caller: graph-auth signs in to commercial,
// lowrisk refuses to propose, autofill fills nowhere, azure-cli has no config.
// endpointsFor returns null for anything not listed, and each caller applies
// its own rule to that null.
//
// The clouds listed here must be exactly the Microsoft clouds portals.js
// offers; tests/unit/invariants.test.js holds the two together. AWS and GCP
// are clouds too, but not Microsoft's: see OTHER_PROVIDER_CLOUDS below.
'use strict';

const CLOUD_ENDPOINTS = Object.freeze({
  commercial: Object.freeze({
    authority: 'https://login.microsoftonline.com',
    graph: 'https://graph.microsoft.com',
    arm: 'https://management.azure.com',
    // The Azure Monitor Logs query API, which is also its token audience. The
    // query docs now show api.loganalytics.azure.com; api.loganalytics.io is
    // the audience the token is issued for and is documented as supported, so
    // host and audience stay the same string. See src/log-query.js.
    logAnalytics: 'https://api.loganalytics.io',
    exchange: 'https://outlook.office365.com',
    sharepointSuffix: '.sharepoint.com',
    // Every host whose sign-in page a saved password may be typed into.
    loginHosts: Object.freeze(['login.microsoftonline.com', 'login.microsoft.com', 'login.windows.net']),
    // Azure CLI's --cloud name and Terraform's ARM environment.
    azCloud: 'AzureCloud',
    armEnvironment: 'public',
  }),
  gcchigh: Object.freeze({
    authority: 'https://login.microsoftonline.us',
    graph: 'https://graph.microsoft.us',
    arm: 'https://management.usgovcloudapi.net',
    // Listed by Microsoft as the Azure Government counterpart of
    // api.loganalytics.io (compare-azure-government-global-azure).
    logAnalytics: 'https://api.loganalytics.us',
    exchange: 'https://outlook.office365.us',
    sharepointSuffix: '.sharepoint.us',
    loginHosts: Object.freeze(['login.microsoftonline.us']),
    azCloud: 'AzureUSGovernment',
    armEnvironment: 'usgovernment',
  }),
});

// What Terraform remote state authenticates to. The same resource in both
// clouds.
const STORAGE_RESOURCE = 'https://storage.azure.com/';

// The clouds of other providers that Flightdeck offers, each with its
// provider. They have no row in CLOUD_ENDPOINTS on purpose: none of the hosts
// above belong to them, so endpointsFor answers null for them and every
// Microsoft module applies its own rule for "not a Microsoft cloud". They are
// listed here, rather than only in portals.js, so a module that must refuse
// them (graph-auth.js, which falls back to Commercial for an id it does not
// know) can tell "another provider's cloud" from "an id nobody knows" without
// loading the portal catalog.
//
// The clouds listed here and in CLOUD_ENDPOINTS together must be exactly the
// clouds portals.js offers; tests/unit/invariants.test.js holds them together.
const OTHER_PROVIDER_CLOUDS = Object.freeze({
  aws: 'aws',
  gcp: 'gcp',
});

// Which provider runs a cloud: 'microsoft' for a cloud in CLOUD_ENDPOINTS,
// 'aws' or 'gcp' for theirs, and null for an id that is not a listed cloud.
function providerOf(cloudId) {
  if (typeof cloudId !== 'string') return null;
  if (Object.prototype.hasOwnProperty.call(CLOUD_ENDPOINTS, cloudId)) return 'microsoft';
  if (Object.prototype.hasOwnProperty.call(OTHER_PROVIDER_CLOUDS, cloudId)) return OTHER_PROVIDER_CLOUDS[cloudId];
  return null;
}

// Whether a cloud is one of another provider's, so nothing Microsoft may be
// asked for it. An unknown id is NOT one: each Microsoft module keeps its own
// rule for an id it does not know (see the note at the top of this file).
function isOtherProviderCloud(cloudId) {
  const p = providerOf(cloudId);
  return p !== null && p !== 'microsoft';
}

// The endpoints of one cloud, or null for an id that is not a listed cloud.
// An own-property check, so '__proto__' or 'constructor' is not a cloud.
function endpointsFor(cloudId) {
  return typeof cloudId === 'string' && Object.prototype.hasOwnProperty.call(CLOUD_ENDPOINTS, cloudId)
    ? CLOUD_ENDPOINTS[cloudId]
    : null;
}

// A table of one value per cloud, as { cloudId: value }, for a module that keeps
// a table of its own shape. It has no prototype, so table['constructor'] or
// table['__proto__'] is undefined, never something truthy that would pass a
// "is this a listed cloud" check.
function cloudTable(pick) {
  const out = Object.create(null);
  for (const [id, c] of Object.entries(CLOUD_ENDPOINTS)) out[id] = pick(c);
  return Object.freeze(out);
}

// One field of every cloud, as a cloudTable.
function byCloud(field) {
  return cloudTable((c) => c[field]);
}

module.exports = { CLOUD_ENDPOINTS, OTHER_PROVIDER_CLOUDS, STORAGE_RESOURCE, endpointsFor, byCloud, cloudTable, providerOf, isOtherProviderCloud };
