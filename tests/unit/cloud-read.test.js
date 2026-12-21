// The AWS and Google Cloud read tools: request rules and pins
// (src/cloud-read.js), SigV4 signing (src/aws-sigv4.js), and aws_read and
// gcp_read end to end with fetch stubbed, so nothing leaves the machine.
// Credentials are AWS's documented example values and placeholders.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const cr = require('../../src/cloud-read');
const sigv4 = require('../../src/aws-sigv4');
const { Assistant } = require('../../src/assistant');

const EXAMPLE = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' };

test('SigV4 matches AWS\'s own worked examples', () => {
  const now = new Date('2015-08-30T12:36:00Z');
  // The IAM ListUsers example from AWS's Signature Version 4 documentation.
  const iam = sigv4.sign({ method: 'GET', host: 'iam.amazonaws.com', path: '/', query: { Action: 'ListUsers', Version: '2010-05-08' }, headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' }, region: 'us-east-1', service: 'iam', credentials: EXAMPLE, now });
  assert.equal(iam.signature, '5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7');
  // get-vanilla from AWS's SigV4 test suite.
  const v = sigv4.sign({ method: 'GET', host: 'example.amazonaws.com', path: '/', region: 'us-east-1', service: 'service', credentials: EXAMPLE, now });
  assert.equal(v.signature, '5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
  // A session token is signed and sent.
  const t = sigv4.sign({ method: 'GET', host: 'example.amazonaws.com', region: 'us-east-1', service: 'service', credentials: { ...EXAMPLE, sessionToken: 'tok' }, now });
  assert.equal(t.headers['x-amz-security-token'], 'tok');
  assert.match(t.headers.Authorization, /SignedHeaders=host;x-amz-date;x-amz-security-token/);
  assert.equal(sigv4.canonicalQuery({ b: 'x y', a: '1', 'c~': '*' }), 'a=1&b=x%20y&c~=%2A');
});

const ACCT = '123456789012';

test('aws_read reads only the listed actions, and builds hosts only from checked parts', () => {
  const ok = cr.awsRequest({ service: 'ec2', protocol: 'query', action: 'DescribeInstances', params: { MaxResults: 5 } }, 'us-east-1', ACCT);
  assert.equal(ok.host, 'ec2.us-east-1.amazonaws.com');
  assert.deepEqual(ok.query, { MaxResults: '5', Action: 'DescribeInstances', Version: '2016-11-15' });
  const iam = cr.awsRequest({ service: 'iam', protocol: 'query', action: 'ListUsers' }, 'eu-west-1', ACCT);
  assert.equal(iam.host, 'iam.amazonaws.com');
  assert.equal(iam.region, 'us-east-1');
  const json = cr.awsRequest({ service: 'cloudtrail', protocol: 'json', action: 'LookupEvents', body: { MaxResults: 5 } }, 'us-east-1', ACCT);
  assert.equal(json.method, 'POST');
  assert.equal(json.headers['x-amz-target'], 'com.amazonaws.cloudtrail.v20131101.CloudTrail_20131101.LookupEvents');
  assert.equal(json.headers['content-type'], 'application/x-amz-json-1.1');
  // Not on the list: writes, and the reads review found returning secrets,
  // credentials or stored content.
  for (const [service, protocol, action] of [
    ['ec2', 'query', 'TerminateInstances'], ['ec2', 'query', 'DescribeInstanceAttribute'], ['ec2', 'query', 'GetPasswordData'],
    ['ec2', 'query', 'GetLaunchTemplateData'], ['ec2', 'query', 'DescribeLaunchTemplateVersions'], ['ec2', 'query', 'GetConsoleOutput'],
    ['iam', 'query', 'CreateUser'], ['sts', 'query', 'AssumeRole'], ['sts', 'query', 'GetSessionToken'],
    ['redshift', 'query', 'GetClusterCredentials'], ['secretsmanager', 'json', 'GetSecretValue'], ['ssm', 'json', 'GetParameter'],
    ['ssm', 'json', 'GetCommandInvocation'], ['cognito-identity', 'json', 'GetCredentialsForIdentity'], ['glue', 'json', 'GetConnection'],
    ['kms', 'json', 'Decrypt'], ['logs', 'json', 'PutLogEvents'],
  ]) {
    assert.ok(cr.awsRequest({ service, protocol, action }, 'us-east-1', ACCT).error, `${service} ${action}`);
  }
  assert.ok(cr.awsRequest({ service: 'lambda', protocol: 'rest', path: '/2015-03-31/functions/fn' }, 'us-east-1', ACCT).error, 'no Lambda');
  assert.ok(cr.awsRequest({ service: 'ec2', protocol: 'query', action: 'DescribeInstances', region: 'evil.example' }, 'us-east-1', ACCT).error);
  assert.ok(cr.awsRequest({ service: 'ec2', protocol: 'query', action: 'DescribeInstances', params: { Action: 'TerminateInstances' } }, 'us-east-1', ACCT).error);
  assert.ok(cr.awsRequest({ service: 'ec2', protocol: 'query', action: 'DescribeInstances', params: { x: { nested: 1 } } }, 'us-east-1', ACCT).error);
  assert.match(cr.awsRequest({ service: 'ec2', protocol: 'query', action: 'DescribeInstances' }, 'us-east-1', '').error, /no AWS account ID/);
  assert.ok(cr.awsRequest({ service: 'ec2', protocol: 'soap' }, 'us-east-1', ACCT).error);
});

test('aws_read refuses another account\'s ARN, and pins S3 to the account\'s own buckets and settings', () => {
  assert.match(cr.awsRequest({ service: 'kms', protocol: 'json', action: 'DescribeKey', body: { KeyId: 'arn:aws:kms:us-east-1:999999999999:key/abc' } }, 'us-east-1', ACCT).error || '', /account 999999999999/);
  assert.equal(cr.awsRequest({ service: 'kms', protocol: 'json', action: 'DescribeKey', body: { KeyId: `arn:aws:kms:us-east-1:${ACCT}:key/abc` } }, 'us-east-1', ACCT).error, undefined);
  assert.match(cr.awsRequest({ service: 'iam', protocol: 'query', action: 'GetPolicy', params: { PolicyArn: 'arn:aws:iam::999999999999:policy/x' } }, 'us-east-1', ACCT).error || '', /account 999999999999/);
  // AWS-managed policies have no account in the ARN.
  assert.equal(cr.awsRequest({ service: 'iam', protocol: 'query', action: 'GetPolicy', params: { PolicyArn: 'arn:aws:iam::aws:policy/ReadOnlyAccess' } }, 'us-east-1', ACCT).error, undefined);
  const list = cr.awsRequest({ service: 's3', protocol: 'rest', path: '/' }, 'us-east-1', ACCT);
  assert.equal(list.headers['x-amz-expected-bucket-owner'], ACCT);
  const setting = cr.awsRequest({ service: 's3', protocol: 'rest', path: '/contoso-logs', query: { publicAccessBlock: '' } }, 'us-east-1', ACCT);
  assert.equal(setting.headers['x-amz-expected-bucket-owner'], ACCT);
  for (const q of [{ 'list-type': '2' }, {}, { publicAccessBlock: '', encryption: '' }, { acl: '' }]) {
    assert.ok(cr.awsRequest({ service: 's3', protocol: 'rest', path: '/contoso-logs', query: q }, 'us-east-1', ACCT).error, JSON.stringify(q));
  }
  for (const p of ['/contoso-logs/secret.txt', '/../x', '/a//b']) assert.ok(cr.awsRequest({ service: 's3', protocol: 'rest', path: p }, 'us-east-1', ACCT).error, p);
  assert.equal(cr.awsRequest({ service: 'guardduty', protocol: 'rest', method: 'POST', path: '/detector/abc123/findings', body: {} }, 'us-east-1', ACCT).method, 'POST');
  assert.ok(cr.awsRequest({ service: 'guardduty', protocol: 'rest', method: 'POST', path: '/detector/abc123/archive' }, 'us-east-1', ACCT).error);
  assert.ok(cr.awsRequest({ service: 'guardduty', protocol: 'rest', path: '/detector', body: { x: 1 } }, 'us-east-1', ACCT).error, 'a GET takes no body');
});

test('gcp_read reads listed services only, never stored content, and only the profile\'s project', () => {
  const P = 'contoso-prod';
  assert.deepEqual(cr.gcpRequest({ url: `https://compute.googleapis.com/compute/v1/projects/${P}/zones` }, P), { method: 'GET', url: `https://compute.googleapis.com/compute/v1/projects/${P}/zones`, body: '' });
  assert.equal(cr.gcpRequest({ url: `https://storage.googleapis.com/storage/v1/b?project=${P}` }, P).method, 'GET');
  assert.equal(cr.gcpRequest({ url: 'https://logging.googleapis.com/v2/entries:list', body: { resourceNames: [`projects/${P}`], pageSize: 5 } }, P).method, 'POST');
  for (const [input, why] of [
    [{ url: 'https://compute.googleapis.com/compute/v1/projects/fabrikam-prod/zones' }, /must name this profile|another project/],
    [{ url: `https://compute.googleapis.com/compute/v1/projects/${P}/zones?filter=projects/fabrikam-prod` }, /another project/],
    [{ url: `https://cloudresourcemanager.googleapis.com/v1/projects?project=${P}` }, /must name this profile/],
    [{ url: `https://cloudasset.googleapis.com/v1/organizations/123/assets?project=${P}` }, /must name this profile/],
    [{ url: `https://cloudasset.googleapis.com/v1/projects/${P}/assets?parent=organizations/123` }, /another project/],
    [{ url: `https://storage.googleapis.com/storage/v1/b/other-bucket/o?project=${P}` }, /bucket list|buckets only/],
    [{ url: `https://storage.googleapis.com/storage/v1/b/contoso-bucket/o/backup.sql?alt=media&project=${P}` }, /alt=media|content/],
    [{ url: `https://secretmanager.googleapis.com/v1/projects/${P}/secrets/db/versions/latest:access` }, /stored content/],
    [{ url: `https://compute.googleapis.com/compute/v1/projects/${P}/zones/us-east1-b/instances/vm1/serialPort` }, /stored content/],
    [{ url: `https://run.googleapis.com/v2/projects/${P}/locations/us-east1/services` }, /one of/],
    [{ url: `https://bigquery.googleapis.com/bigquery/v2/projects/${P}/datasets` }, /one of/],
    [{ url: `https://evil.example/projects/${P}` }, /one of/],
    [{ url: `http://compute.googleapis.com/compute/v1/projects/${P}/zones` }, /one of/],
    [{ url: `https://compute.googleapis.com.evil.example/projects/${P}` }, /one of/],
    [{ url: 'https://logging.googleapis.com/v2/entries:list', body: { resourceNames: [`projects/${P}`, 'projects/fabrikam-prod'] } }, /project only/],
    [{ url: 'https://logging.googleapis.com/v2/entries:list', body: { resourceNames: [`projects/${P}`], filter: 'logName="projects/fabrikam-prod/logs/x"' } }, /another project/],
    [{ url: `https://compute.googleapis.com/compute/v1/projects/${P}/zones`, body: { x: 1 } }, /every other read is a GET/],
  ]) {
    assert.match(cr.gcpRequest(input, P).error || '', why, JSON.stringify(input));
  }
  assert.match(cr.gcpRequest({ url: 'https://compute.googleapis.com/x' }, '').error, /no Google Cloud project/);
  assert.match(cr.gcpRequest({ url: 'https://compute.googleapis.com/compute/v1/projects/fabrikam%2Dprod/zones' }, P).error || '', /must name this profile|another project/);
});

test('reads of events, logs and findings count as outside text; configuration does not', () => {
  assert.equal(cr.awsReadsOutside({ protocol: 'json', action: 'LookupEvents' }), true);
  assert.equal(cr.awsReadsOutside({ protocol: 'json', action: 'FilterLogEvents' }), true);
  assert.equal(cr.awsReadsOutside({ protocol: 'rest', path: '/detector/abc/findings' }), true);
  assert.equal(cr.awsReadsOutside({ protocol: 'rest', path: '/findings' }), true);
  assert.equal(cr.awsReadsOutside({ protocol: 'query', action: 'DescribeInstances' }), false);
  assert.equal(cr.gcpReadsOutside({ url: 'https://logging.googleapis.com/v2/entries:list' }), true);
  assert.equal(cr.gcpReadsOutside({ url: 'https://securitycenter.googleapis.com/v1/projects/p/sources/-/findings' }), true);
  assert.equal(cr.gcpReadsOutside({ url: 'https://compute.googleapis.com/compute/v1/projects/p/zones' }), false);
});

test('S3 requests carry the body hash S3 requires, signed', () => {
  const s3 = sigv4.sign({ method: 'GET', host: 's3.us-east-1.amazonaws.com', path: '/', region: 'us-east-1', service: 's3', credentials: EXAMPLE });
  assert.equal(s3.headers['x-amz-content-sha256'], 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.match(s3.headers.Authorization, /SignedHeaders=host;x-amz-content-sha256;x-amz-date/);
});

function assistantWith(t, profile, cloudCredentials) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-cloudread-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  profile.workspace = path.join(dir, 'ws');
  fs.mkdirSync(profile.workspace, { recursive: true });
  const store = { data: { profiles: [profile], activeCloud: profile.cloud, mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  const a = new Assistant({ store, dataDir: dir, userDataDir: path.join(dir, 'ud'), cloudName: (c) => c, cloudCredentials });
  const tool = (name, description, inputSchema, handler) => ({ name, description, inputSchema, handler });
  const tools = a._buildServer(profile, { tool, createSdkMcpServer: (c) => c }, 'approve', { left: 5 }, false, 'claude').tools;
  return { a, byName: (n) => tools.find((x) => x.name === n) };
}

function stubFetch(t, respond) {
  const calls = [];
  const real = global.fetch;
  global.fetch = async (url, init) => { calls.push({ url, init }); return respond(url, init); };
  t.after(() => { global.fetch = real; });
  return calls;
}

test('aws_read signs with the profile\'s role credentials, sends nothing for a refused request, and never returns the credentials', async (t) => {
  const profile = { id: 'pa', name: 'Contoso', cloud: 'aws', awsSsoRegion: 'us-east-1', awsAccountId: '123456789012', awsRoleName: 'ReadOnly', awsStartUrl: 'https://contoso.awsapps.com/start' };
  const { byName } = assistantWith(t, profile, { aws: async () => ({ ...EXAMPLE, sessionToken: 'session-placeholder' }) });
  const calls = stubFetch(t, async () => ({ status: 200, text: async () => '<DescribeInstancesResponse/>' }));
  const r = await byName('aws_read').handler({ service: 'ec2', protocol: 'query', action: 'DescribeInstances' });
  assert.ok(!r.isError);
  assert.match(r.content[0].text, /HTTP 200\n<DescribeInstancesResponse\/>/);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /^https:\/\/ec2\.us-east-1\.amazonaws\.com\/\?Action=DescribeInstances&Version=2016-11-15$/);
  assert.match(calls[0].init.headers.Authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/ec2\/aws4_request/);
  assert.doesNotMatch(r.content[0].text, /AKIDEXAMPLE|session-placeholder|wJalr/);
  const refused = await byName('aws_read').handler({ service: 'ec2', protocol: 'query', action: 'TerminateInstances' });
  assert.equal(refused.isError, true);
  assert.equal(calls.length, 1, 'nothing sent');
});

test('aws_read and gcp_read say "not signed in" when there is no sign-in, and send nothing', async (t) => {
  const calls = stubFetch(t, async () => ({ status: 200, text: async () => '{}' }));
  const aws = assistantWith(t, { id: 'pa', name: 'C', cloud: 'aws', awsSsoRegion: 'us-east-1', awsAccountId: '123456789012' }, { aws: async () => { throw new Error('This profile is not signed in to AWS. Use Sign in to AWS in the profile menu.'); } });
  const r1 = await aws.byName('aws_read').handler({ service: 'ec2', protocol: 'query', action: 'DescribeRegions' });
  assert.equal(r1.isError, true);
  assert.match(r1.content[0].text, /not signed in to AWS/);
  const gcp = assistantWith(t, { id: 'pg', name: 'C', cloud: 'gcp', gcpProject: 'contoso-prod' }, { gcp: async () => { throw new Error('This profile is not signed in to Google Cloud.'); } });
  const r2 = await gcp.byName('gcp_read').handler({ url: 'https://compute.googleapis.com/compute/v1/projects/contoso-prod/zones' });
  assert.equal(r2.isError, true);
  assert.equal(calls.length, 0);
});

test('gcp_read sends the token only to googleapis.com, for the pinned project, and returns the body', async (t) => {
  const { byName } = assistantWith(t, { id: 'pg', name: 'C', cloud: 'gcp', gcpProject: 'contoso-prod' }, { gcp: async () => 'ya29.placeholder-token' });
  const calls = stubFetch(t, async () => ({ status: 403, text: async () => '{"error":{"code":403}}' }));
  const r = await byName('gcp_read').handler({ url: 'https://compute.googleapis.com/compute/v1/projects/contoso-prod/zones' });
  assert.equal(r.isError, true, 'a 403 is an error, never success');
  assert.match(r.content[0].text, /^HTTP 403/);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ya29.placeholder-token');
  assert.equal(calls[0].init.method, 'GET');
  await byName('gcp_read').handler({ url: 'https://compute.googleapis.com/compute/v1/projects/fabrikam-prod/zones' });
  await byName('gcp_read').handler({ url: 'https://evil.example/projects/contoso-prod' });
  assert.equal(calls.length, 1, 'the refused ones sent nothing, the token included');
});

test('Compute metadata and GKE masterAuth are removed from what gcp_read returns, and an unreadable body from those hosts is not returned', () => {
  const instance = { name: 'vm1', labels: { env: 'prod' }, metadata: { kind: 'compute#metadata', items: [{ key: 'startup-script', value: 'export DB_PASSWORD=placeholder' }] }, networkInterfaces: [{ network: 'default' }] };
  const out = cr.scrubGoogleResponse('https://compute.googleapis.com/compute/v1/projects/p/zones/z/instances/vm1', JSON.stringify(instance));
  assert.doesNotMatch(out, /startup-script|DB_PASSWORD/);
  assert.match(out, /"name": "vm1"/);
  assert.match(out, /1 field\(s\) removed/);
  const list = cr.scrubGoogleResponse('https://compute.googleapis.com/compute/v1/projects/p/aggregated/instances', JSON.stringify({ items: { 'zones/z': { instances: [instance, instance] } } }));
  assert.doesNotMatch(list, /startup-script/);
  const project = cr.scrubGoogleResponse('https://compute.googleapis.com/compute/v1/projects/p', JSON.stringify({ name: 'p', commonInstanceMetadata: { items: [{ key: 'ssh-keys', value: 'placeholder' }] } }));
  assert.doesNotMatch(project, /ssh-keys/);
  const cluster = cr.scrubGoogleResponse('https://container.googleapis.com/v1/projects/p/locations/l/clusters/c', JSON.stringify({ name: 'c', masterAuth: { clientKey: 'placeholder', password: 'placeholder' } }));
  assert.doesNotMatch(cluster, /clientKey|password/);
  assert.match(cr.scrubGoogleResponse('https://compute.googleapis.com/x', '<html>not json</html>'), /not returned/);
  // Other hosts are returned as they came.
  assert.equal(cr.scrubGoogleResponse('https://iam.googleapis.com/v1/projects/p/serviceAccounts', '{"metadata":"kept"}'), '{"metadata":"kept"}');
});

test('the security review\'s cases: Cloud Asset full content, and account IDs outside ARNs', () => {
  const P = 'contoso-prod';
  for (const url of [
    `https://cloudasset.googleapis.com/v1/projects/${P}/assets?contentType=RESOURCE`,
    `https://cloudasset.googleapis.com/v1/projects/${P}:searchAllResources?readMask=versionedResources`,
    `https://cloudasset.googleapis.com/v1/projects/${P}:searchAllResources?readMask=*`,
  ]) assert.ok(cr.gcpRequest({ url }, P).error, url);
  assert.equal(cr.gcpRequest({ url: `https://cloudasset.googleapis.com/v1/projects/${P}/assets?contentType=IAM_POLICY` }, P).method, 'GET');
  assert.equal(cr.gcpRequest({ url: `https://cloudasset.googleapis.com/v1/projects/${P}/assets` }, P).method, 'GET');
  for (const [service, protocol, action, extra] of [
    ['ec2', 'query', 'DescribeSnapshots', { params: { 'OwnerId.1': '999999999999' } }],
    ['ec2', 'query', 'DescribeSnapshots', { params: { 'RestorableBy.1': '999999999999' } }],
    ['ec2', 'query', 'DescribeImages', { params: { 'Owner.1': '999999999999' } }],
    ['logs', 'json', 'DescribeLogGroups', { body: { accountIdentifiers: ['999999999999'], includeLinkedAccounts: true } }],
  ]) {
    assert.match(cr.awsRequest({ service, protocol, action, ...extra }, 'us-east-1', ACCT).error || '', /account 999999999999/, `${service} ${action}`);
  }
  assert.equal(cr.awsRequest({ service: 'ec2', protocol: 'query', action: 'DescribeSnapshots', params: { 'OwnerId.1': ACCT } }, 'us-east-1', ACCT).error, undefined);
  assert.equal(cr.awsRequest({ service: 'ec2', protocol: 'query', action: 'DescribeImages', params: { 'Owner.1': 'self' } }, 'us-east-1', ACCT).error, undefined);
  // Organizations reads its member accounts by design.
  assert.equal(cr.awsRequest({ service: 'organizations', protocol: 'json', action: 'DescribeAccount', body: { AccountId: '999999999999' } }, 'us-east-1', ACCT).error, undefined);
});

test('the commit review\'s cases: account IDs in filter values, GKE node metadata, malformed encoding', () => {
  for (const [service, protocol, action, extra] of [
    ['ec2', 'query', 'DescribeSnapshots', { params: { 'Filter.1.Name': 'owner-id', 'Filter.1.Value.1': '999999999999' } }],
    ['guardduty', 'rest', null, { method: 'POST', path: '/detector/abc/findings', body: { findingCriteria: { criterion: { accountId: { eq: ['999999999999'] } } } } }],
    ['securityhub', 'rest', null, { method: 'POST', path: '/findings', body: { Filters: { AwsAccountId: [{ Value: '999999999999', Comparison: 'EQUALS' }] } } }],
  ]) {
    assert.match(cr.awsRequest({ service, protocol, action, ...extra }, 'us-east-1', ACCT).error || '', /account 999999999999/, `${service} ${action || extra.path}`);
  }
  assert.equal(cr.awsRequest({ service: 'ec2', protocol: 'query', action: 'DescribeSnapshots', params: { 'Filter.1.Name': 'owner-id', 'Filter.1.Value.1': ACCT } }, 'us-east-1', ACCT).error, undefined);
  const pool = cr.scrubGoogleResponse('https://container.googleapis.com/v1/projects/p/locations/l/clusters/c', JSON.stringify({ nodePools: [{ config: { metadata: { 'user-data': 'placeholder-secret' } } }] }));
  assert.doesNotMatch(pool, /user-data|placeholder-secret/);
  const P = 'contoso-prod';
  assert.match(cr.gcpRequest({ url: `https://secretmanager.googleapis.com/v1/projects/${P}/secrets/db/versions/latest%3Aaccess%ZZ` }, P).error || '', /malformed|stored content/);
  assert.match(cr.gcpRequest({ url: `https://compute.googleapis.com/compute/v1/projects/${P}/zones?filter=%E0%A4%A` }, P).error || '', /malformed/);
  assert.match(cr.gcpRequest({ url: `https://secretmanager.googleapis.com/v1/projects/${P}/secrets/db/versions/latest%3AACCESS` }, P).error || '', /stored content/);
});
