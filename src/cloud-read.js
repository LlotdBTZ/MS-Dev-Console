// The rules for aws_read and gcp_read: which requests are reads, which host
// each goes to, and the pin that holds a profile to its own AWS account or
// Google Cloud project. Pure: Assistant builds the tools around these, signs
// or authorizes the request, and sends it.
//
// ALLOW LISTS, NOT DENY LISTS. The operator decided the read tools call the
// REST APIs directly (docs/DECISIONS.md, 2026-12-14). A first version judged
// AWS actions by their verb (Describe, List, Get...) less a deny list, and any
// Google GET; review found how much that let through: EC2 user data through
// DescribeInstanceAttribute, Redshift and Cognito credentials, Lambda
// environment variables, Secret Manager's :access, Cloud Storage object
// content. So both providers now read only what is named here: services,
// actions and routes chosen for configuration and security posture, none of
// which returns a secret, a credential or a client's stored content. Anything
// else is refused, with the reason, before any credential is fetched.
//
// PINS. AWS role credentials are issued for the profile's own account, but
// they can still read what OTHER accounts share with it (an S3 bucket, a KMS
// key), so a request naming another account's ARN is refused, and S3 is asked
// to refuse a bucket this account does not own (x-amz-expected-bucket-owner).
// A Google account often sees many projects, so a Google request must name
// the profile's own project and nothing else: no other project, folder or
// organization anywhere in its path or query.
'use strict';

const { REGION } = require('./aws-sso');
const { PROJECT } = require('./gcloud-signin');

// ------------------------------------------------------------------ AWS

// Query APIs (Action in the query string): service -> { version, actions }.
const AWS_QUERY = Object.freeze({
  ec2: { version: '2016-11-15', actions: [
    'DescribeInstances', 'DescribeInstanceStatus', 'DescribeSecurityGroups', 'DescribeSecurityGroupRules', 'DescribeVpcs', 'DescribeSubnets',
    'DescribeRouteTables', 'DescribeNetworkAcls', 'DescribeNetworkInterfaces', 'DescribeInternetGateways', 'DescribeNatGateways', 'DescribeVpcEndpoints',
    'DescribeFlowLogs', 'DescribeVolumes', 'DescribeSnapshots', 'DescribeImages', 'DescribeKeyPairs', 'DescribeAddresses', 'DescribeRegions',
    'DescribeAvailabilityZones', 'DescribeTags', 'GetEbsEncryptionByDefault',
  ] },
  iam: { version: '2010-05-08', actions: [
    'ListUsers', 'ListRoles', 'ListGroups', 'ListPolicies', 'ListAttachedUserPolicies', 'ListAttachedRolePolicies', 'ListAttachedGroupPolicies',
    'ListUserPolicies', 'ListRolePolicies', 'ListGroupPolicies', 'ListGroupsForUser', 'ListAccessKeys', 'ListMFADevices', 'ListVirtualMFADevices',
    'ListSAMLProviders', 'ListOpenIDConnectProviders', 'ListInstanceProfiles', 'ListServerCertificates', 'ListAccountAliases',
    'GetUser', 'GetRole', 'GetGroup', 'GetPolicy', 'GetPolicyVersion', 'GetUserPolicy', 'GetRolePolicy', 'GetGroupPolicy', 'GetLoginProfile',
    'GetAccountSummary', 'GetAccountPasswordPolicy', 'GetCredentialReport', 'GetAccountAuthorizationDetails', 'GetAccessKeyLastUsed',
  ] },
  sts: { version: '2011-06-15', actions: ['GetCallerIdentity'] },
  rds: { version: '2014-10-31', actions: ['DescribeDBInstances', 'DescribeDBClusters', 'DescribeDBSnapshots', 'DescribeDBSubnetGroups'] },
  elasticloadbalancing: { version: '2015-12-01', actions: ['DescribeLoadBalancers', 'DescribeListeners', 'DescribeTargetGroups', 'DescribeLoadBalancerAttributes'] },
});
// JSON APIs (POST with X-Amz-Target "<prefix>.<action>"): service -> { prefix, version, actions }.
const AWS_JSON = Object.freeze({
  organizations: { prefix: 'AWSOrganizationsV20161128', version: '1.1', actions: [
    'DescribeOrganization', 'DescribeAccount', 'ListAccounts', 'ListRoots', 'ListOrganizationalUnitsForParent', 'ListAccountsForParent',
    'ListPolicies', 'DescribePolicy', 'ListTargetsForPolicy', 'ListPoliciesForTarget',
  ] },
  cloudtrail: { prefix: 'com.amazonaws.cloudtrail.v20131101.CloudTrail_20131101', version: '1.1', actions: [
    'LookupEvents', 'DescribeTrails', 'GetTrail', 'GetTrailStatus', 'GetEventSelectors', 'ListTrails',
  ] },
  logs: { prefix: 'Logs_20140328', version: '1.1', actions: ['DescribeLogGroups', 'DescribeLogStreams', 'DescribeMetricFilters', 'FilterLogEvents', 'GetLogEvents'] },
  kms: { prefix: 'TrentService', version: '1.1', actions: ['ListKeys', 'ListAliases', 'DescribeKey', 'GetKeyPolicy', 'GetKeyRotationStatus'] },
  config: { prefix: 'StarlingDoveService', version: '1.1', actions: [
    'DescribeConfigRules', 'DescribeComplianceByConfigRule', 'DescribeConfigurationRecorders', 'DescribeConfigurationRecorderStatus', 'GetComplianceDetailsByConfigRule',
  ] },
});
// REST APIs: service -> routes { method, path (RegExp over the path) }. The
// two POSTs are the findings reads, which GuardDuty and Security Hub only
// offer as POSTs. S3 is bucket-level configuration only, never a key list or
// an object (see awsRequest), with the bucket owner pinned.
const AWS_REST = Object.freeze({
  guardduty: [
    { method: 'GET', path: /^\/detector$/ },
    { method: 'GET', path: /^\/detector\/[a-z0-9]{1,300}$/ },
    { method: 'POST', path: /^\/detector\/[a-z0-9]{1,300}\/findings$/ },
    { method: 'POST', path: /^\/detector\/[a-z0-9]{1,300}\/findings\/get$/ },
  ],
  securityhub: [
    { method: 'GET', path: /^\/accounts$/ },
    { method: 'GET', path: /^\/standards\/get$/ },
    { method: 'POST', path: /^\/findings$/ },
  ],
  s3: [
    { method: 'GET', path: /^\/$/ },
    { method: 'GET', path: /^\/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, subresource: true },
  ],
});
// The bucket configuration S3 is asked for: one of these and nothing else.
const S3_SUBRESOURCES = new Set(['publicAccessBlock', 'policyStatus', 'encryption', 'versioning', 'logging', 'ownershipControls', 'location']);
// Global services: one endpoint, signed for us-east-1.
const GLOBAL = Object.freeze({ iam: 'iam.amazonaws.com', organizations: 'organizations.us-east-1.amazonaws.com' });
// Reads that bring outside-written text in: event history, log events and
// findings quote what users and attackers wrote (as log_query's rows do).
const AWS_OUTSIDE = new Set(['LookupEvents', 'FilterLogEvents', 'GetLogEvents', 'guardduty:findings', 'securityhub:findings']);

function awsEndpoint(service, region) {
  if (Object.prototype.hasOwnProperty.call(GLOBAL, service)) return { host: GLOBAL[service], region: 'us-east-1' };
  return { host: `${service}.${region}.amazonaws.com`, region };
}

// The account IDs a request names: in an ARN anywhere in its parameters or
// body, and any value that is itself a 12-digit number, however deep and
// whatever its key. Judged by value, not key name: an EC2 filter names the
// owner as Filter.1.Value.1, GuardDuty and Security Hub filters as accountId
// and AwsAccountId criteria, and a key-name rule missed the first. A request
// naming any account but the profile's own is refused: role credentials can
// read what other accounts share, and the profile stands for one account.
// Organizations is exempt from the value rule (see awsRequest): reading its
// member accounts is what it is for.
function arnAccounts(value, { values = true } = {}) {
  let text = '';
  try { text = JSON.stringify(value); } catch { return ['(unreadable)']; }
  const out = [];
  for (const m of text.matchAll(/arn:aws[a-z-]*:[a-z0-9-]*:[a-z0-9-]*:(\d{12})?:/gi)) if (m[1]) out.push(m[1]);
  if (!values) return out;
  const walk = (v) => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (v && typeof v === 'object') { Object.values(v).forEach(walk); return; }
    const t = String(v).trim();
    if (/^\d{12}$/.test(t)) out.push(t);
  };
  walk(value);
  return out;
}

const ALLOWED_HELP = 'aws_read reads a fixed list of configuration and security reads (EC2, IAM, STS, RDS, ELB, Organizations, CloudTrail, CloudWatch Logs, KMS, Config, GuardDuty, Security Hub, S3 bucket settings). ';

// An aws_read input as one request, or { error }. Shapes:
//   query: { service, region?, protocol: 'query', action, params? }
//   json:  { service, region?, protocol: 'json', action, body? }
//   rest:  { service, region?, protocol: 'rest', method?, path, query?, body? }
// defaultRegion is the profile's Identity Center region; accountId its account.
function awsRequest(input, defaultRegion, accountId) {
  const a = input && typeof input === 'object' ? input : {};
  const service = String(a.service || '');
  const region = String(a.region || defaultRegion || '');
  if (!REGION.test(region)) return { error: 'region must be an AWS commercial region, such as us-east-1.' };
  if (!/^\d{12}$/.test(String(accountId || ''))) return { error: 'This profile has no AWS account ID set. Ask the operator to set one in Edit profile.' };
  const flat = (x) => {
    const out = {};
    for (const [k, v] of Object.entries(x && typeof x === 'object' ? x : {})) {
      if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') return null;
      out[String(k)] = String(v);
    }
    return out;
  };
  const foreign = (v) => arnAccounts(v, { values: service !== 'organizations' }).find((acct) => acct !== accountId);
  const ep = awsEndpoint(service, region);
  if (a.protocol === 'query') {
    const spec = Object.prototype.hasOwnProperty.call(AWS_QUERY, service) ? AWS_QUERY[service] : null;
    const action = String(a.action || '');
    if (!spec || !spec.actions.includes(action)) return { error: ALLOWED_HELP + `${service} ${action || '(no action)'} is not one of them.` + (spec ? ' ' + service + ' allows: ' + spec.actions.join(', ') + '.' : '') };
    const params = flat(a.params);
    if (!params) return { error: 'params must be a flat object of strings (Filter.1.Name style).' };
    for (const k of Object.keys(params)) if (/^(Action|Version)$/i.test(k)) return { error: 'Give the action in its own field, not in params.' };
    const other = foreign(params);
    if (other) return { error: `The request names account ${other}. This profile is pinned to account ${accountId}.` };
    return { method: 'GET', host: ep.host, path: '/', query: { ...params, Action: action, Version: spec.version }, headers: {}, body: '', region: ep.region, service, action };
  }
  if (a.protocol === 'json') {
    const spec = Object.prototype.hasOwnProperty.call(AWS_JSON, service) ? AWS_JSON[service] : null;
    const action = String(a.action || '');
    if (!spec || !spec.actions.includes(action)) return { error: ALLOWED_HELP + `${service} ${action || '(no action)'} is not one of them.` + (spec ? ' ' + service + ' allows: ' + spec.actions.join(', ') + '.' : '') };
    const value = a.body && typeof a.body === 'object' ? a.body : {};
    const other = foreign(value);
    if (other) return { error: `The request names account ${other}. This profile is pinned to account ${accountId}.` };
    let body;
    try { body = JSON.stringify(value); } catch { return { error: 'body must be a JSON object.' }; }
    return {
      method: 'POST', host: ep.host, path: '/', query: {}, body, region: ep.region, service, action,
      headers: { 'content-type': `application/x-amz-json-${spec.version}`, 'x-amz-target': `${spec.prefix}.${action}` },
    };
  }
  if (a.protocol === 'rest') {
    const routes = Object.prototype.hasOwnProperty.call(AWS_REST, service) ? AWS_REST[service] : null;
    const method = a.method === 'POST' ? 'POST' : 'GET';
    const p = String(a.path || '/');
    const route = routes && routes.find((r) => r.method === method && r.path.test(p));
    if (!route) return { error: ALLOWED_HELP + `${method} ${p} on ${service || '(no service)'} is not one of them.` };
    const query = flat(a.query);
    if (!query) return { error: 'query must be a flat object of strings.' };
    const headers = {};
    if (service === 's3') {
      if (route.subresource) {
        const keys = Object.keys(query);
        if (keys.length !== 1 || !S3_SUBRESOURCES.has(keys[0]) || query[keys[0]] !== '') {
          return { error: 'For a bucket, aws_read reads one setting: query {"<setting>": ""} with the setting one of ' + [...S3_SUBRESOURCES].join(', ') + '. It never lists keys or reads objects.' };
        }
      } else if (Object.keys(query).length) {
        return { error: 'The bucket list takes no query.' };
      }
      // S3 refuses the request when the bucket is another account's.
      headers['x-amz-expected-bucket-owner'] = accountId;
    }
    let body = '';
    if (method === 'POST') {
      const value = a.body && typeof a.body === 'object' ? a.body : {};
      const other = foreign(value);
      if (other) return { error: `The request names account ${other}. This profile is pinned to account ${accountId}.` };
      try { body = JSON.stringify(value); } catch { return { error: 'body must be a JSON object.' }; }
      headers['content-type'] = 'application/json';
    } else if (a.body !== undefined) {
      return { error: 'A GET takes no body.' };
    }
    const otherQ = foreign(query);
    if (otherQ) return { error: `The request names account ${otherQ}. This profile is pinned to account ${accountId}.` };
    const action = /findings/.test(p) ? `${service}:findings` : `${method} ${p}`;
    return { method, host: ep.host, path: p, query, headers, body, region: ep.region, service, action };
  }
  return { error: 'protocol must be query, json or rest.' };
}

// Whether an aws_read input brings outside-written text into the
// conversation: the allowed reads of event history, log events and findings.
// A request that will be refused reads nothing.
function awsReadsOutside(input) {
  const a = input && typeof input === 'object' ? input : {};
  if (a.protocol === 'rest') return /findings/.test(String(a.path || ''));
  return AWS_OUTSIDE.has(String(a.action || ''));
}

// ------------------------------------------------------------------ Google Cloud

// The services gcp_read may call: configuration and security posture. Not
// Cloud Run, Cloud Functions or App Engine, whose service reads return
// environment variables, nor BigQuery, whose reads include table data.
const GOOGLE_HOSTS = new Set([
  'compute.googleapis.com', 'cloudresourcemanager.googleapis.com', 'iam.googleapis.com', 'logging.googleapis.com',
  'securitycenter.googleapis.com', 'storage.googleapis.com', 'container.googleapis.com', 'sqladmin.googleapis.com',
  'cloudasset.googleapis.com', 'monitoring.googleapis.com', 'serviceusage.googleapis.com', 'cloudkms.googleapis.com',
  'dns.googleapis.com', 'secretmanager.googleapis.com', 'osconfig.googleapis.com',
]);
// Routes on those hosts that return content rather than configuration.
const GOOGLE_CONTENT = [
  /:access$/, // Secret Manager: the secret's payload
  /\/serialPort$|getSerialPortOutput/i, // Compute: a VM's console output
  /\/screenshot$/, // Compute: a VM's screen
];
// The POST reads, by host and path.
const POST_READS = Object.freeze([
  { host: 'logging.googleapis.com', path: '/v2/entries:list' },
]);

// The resource containers a string names: projects/<id>, folders/<id>,
// organizations/<id>.
function containers(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/\b(projects|folders|organizations)\/([^/?&#\s"']+)/g)) out.push(`${m[1]}/${m[2]}`);
  return out;
}

// A decoded string, or null when it does not decode. A request whose path or
// query does not decode is refused (gcpRequest): falling back to the raw text
// would judge a different string from the one Google reads.
const decodeOrNull = (s) => { try { return decodeURIComponent(s); } catch { return null; } };

// A gcp_read input as one request, or { error }. { url, body? }. project is
// the profile's own project, which the request must name, alone.
function gcpRequest(input, project) {
  const a = input && typeof input === 'object' ? input : {};
  if (!PROJECT.test(String(project || ''))) return { error: 'This profile has no Google Cloud project set. Ask the operator to set one in Edit profile.' };
  let u;
  try { u = new URL(String(a.url || '')); } catch { return { error: 'url must be a full https address on a googleapis.com service.' }; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port || !GOOGLE_HOSTS.has(u.hostname)) {
    return { error: 'url must be https on one of: ' + [...GOOGLE_HOSTS].join(', ') + '.' };
  }
  const own = `projects/${project}`;
  const pathText = decodeOrNull(u.pathname);
  const queryValues = [...u.searchParams.values()];
  if (pathText === null || queryValues.some((v) => decodeOrNull(v) === null)) return { error: 'The url has a malformed percent-encoding, so it was not sent.' };
  // Both spellings, any case: what the URL says and what it decodes to.
  if (GOOGLE_CONTENT.some((re) => re.test(pathText) || re.test(u.pathname) || re.test(pathText.toLowerCase()))) return { error: 'That route returns stored content (a secret, console output or a screen), which gcp_read does not read.' };
  if (u.searchParams.get('alt') === 'media') return { error: 'gcp_read reads configuration, never object or file content (alt=media).' };
  const post = POST_READS.find((r) => r.host === u.hostname && r.path === u.pathname);
  if (post) {
    const body = a.body && typeof a.body === 'object' ? a.body : {};
    const names = Array.isArray(body.resourceNames) ? body.resourceNames : [];
    if (!names.length || names.some((n) => n !== own)) return { error: `entries:list must name this profile's project only: "resourceNames": ["${own}"].` };
    if (body.projectIds !== undefined) return { error: 'Use resourceNames, not projectIds.' };
    let text;
    try { text = JSON.stringify(body); } catch { return { error: 'body must be a JSON object.' }; }
    if (containers(text).some((c) => c !== own)) return { error: `The request names another project, folder or organization. This profile is pinned to ${project}.` };
    return { method: 'POST', url: u.href, body: text };
  }
  if (a.body !== undefined) return { error: 'gcp_read sends a body only to Logging entries:list; every other read is a GET.' };
  // Cloud Storage: the bucket list for the project, and nothing under a bucket
  // (whose owner the request cannot prove).
  if (u.hostname === 'storage.googleapis.com') {
    if (u.pathname !== '/storage/v1/b' || u.searchParams.getAll('project').join(',') !== project) {
      return { error: `On Cloud Storage gcp_read lists this project's buckets only: https://storage.googleapis.com/storage/v1/b?project=${project}.` };
    }
    return { method: 'GET', url: u.href, body: '' };
  }
  // Cloud Asset Inventory can return a resource's full content, Compute
  // metadata included, through contentType=RESOURCE or a search's
  // versionedResources. Policy content (IAM, org and access policies,
  // relationships) and plain names are allowed; full resource content is not.
  if (u.hostname === 'cloudasset.googleapis.com') {
    const ct = u.searchParams.getAll('contentType').concat(u.searchParams.getAll('content_type'));
    if (ct.some((v) => !/^(IAM_POLICY|ORG_POLICY|ACCESS_POLICY|RELATIONSHIP)$/.test(v))) {
      return { error: 'On Cloud Asset Inventory gcp_read reads names and policy content only: contentType IAM_POLICY, ORG_POLICY, ACCESS_POLICY or RELATIONSHIP, never RESOURCE.' };
    }
    const masks = u.searchParams.getAll('readMask').concat(u.searchParams.getAll('read_mask')).join(',');
    if (/versionedResources|\*/.test(masks)) return { error: 'On Cloud Asset Inventory gcp_read does not read versionedResources, which carry full resource content.' };
  }
  // Everywhere else the project is named in the path, and no other container
  // is named in the path or any query value (parent=, name=, filter=, ...).
  const inPath = containers(pathText);
  if (!inPath.includes(own)) return { error: `The path must name this profile's project, ${own}, so the read stays inside it.` };
  if (u.searchParams.has('project')) return { error: 'Name the project in the path, not as project=.' };
  const named = [...inPath];
  for (const v of queryValues) named.push(...containers(decodeOrNull(v)));
  if (named.some((c) => c !== own)) return { error: `The request names another project, folder or organization. This profile is pinned to ${project}.` };
  return { method: 'GET', url: u.href, body: '' };
}

// Fields that hold stored content inside an otherwise ordinary configuration
// read, removed from the response before the model sees it: a Compute
// instance's metadata (startup-script, ssh-keys and whatever else a client
// keeps there, often secrets, as EC2 user data is), a project's
// commonInstanceMetadata, and a GKE cluster's masterAuth (legacy client keys
// and passwords). Removed by name at any depth on the hosts that return them.
const GOOGLE_STRIP = Object.freeze({
  // commonInstanceMetadata is the API's name for the project-wide metadata;
  // commonMetadata is removed too, in case a version names it so.
  'compute.googleapis.com': ['metadata', 'commonInstanceMetadata', 'commonMetadata'],
  // A node pool's nodeConfig.metadata is instance metadata, as on Compute.
  'container.googleapis.com': ['masterAuth', 'metadata'],
});

// The response body with GOOGLE_STRIP's fields removed, as text. Only for the
// hosts listed; any other host's body is returned as it came. A body from a
// listed host that is not JSON is not returned at all: it cannot be checked.
function scrubGoogleResponse(url, text) {
  let host = '';
  try { host = new URL(String(url)).hostname; } catch { return text; }
  const keys = Object.prototype.hasOwnProperty.call(GOOGLE_STRIP, host) ? GOOGLE_STRIP[host] : null;
  if (!keys || !String(text || '').trim()) return text;
  let value;
  try { value = JSON.parse(text); } catch { return '(The response could not be read as JSON, so it was not returned: it may hold instance metadata, which gcp_read does not read.)'; }
  let removed = 0;
  const walk = (v) => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (!v || typeof v !== 'object') return;
    for (const k of Object.keys(v)) {
      if (keys.includes(k)) { delete v[k]; removed++; } else walk(v[k]);
    }
  };
  walk(value);
  return JSON.stringify(value, null, 1) + (removed ? `\n[${removed} field(s) removed: ${keys.join(', ')} hold stored content (startup scripts, keys, credentials), which gcp_read does not read]` : '');
}

// Whether a gcp_read brings outside-written text into the conversation: log
// entries and Security Command Center findings, and Monitoring alerts.
function gcpReadsOutside(input) {
  let u;
  try { u = new URL(String((input && input.url) || '')); } catch { return true; }
  return /^(logging|securitycenter)\./.test(u.hostname) || /findings|entries|alertPolicies|incidents/i.test(u.pathname);
}

// A response for the model: the body as text, cut to a size a turn can hold,
// with the cut said in words. Never the request's credentials.
const MAX_CHARS = 60000;
function shapeResponse(status, text) {
  const body = String(text || '');
  const cut = body.length > MAX_CHARS;
  return {
    ok: status >= 200 && status < 300,
    text: `HTTP ${status}\n` + (cut ? body.slice(0, MAX_CHARS) + `\n[cut at ${MAX_CHARS} of ${body.length} characters: narrow the request, or page with the API's own token]` : body),
  };
}

module.exports = { awsRequest, awsReadsOutside, gcpRequest, gcpReadsOutside, scrubGoogleResponse, shapeResponse, AWS_QUERY, AWS_JSON, AWS_REST, GOOGLE_HOSTS, GLOBAL };
