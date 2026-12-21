// The operator's own Azure identity must never reach a profile's agent child
// process or terminal (azure-cli.isOperatorAzureVar, AZURE_IDENTITY_VARS).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const azureCli = require('../../src/azure-cli');
const terminals = require('../../src/terminals');

test('service principal, password and certificate variables are the operator\'s', () => {
  for (const name of ['AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET', 'AZURE_TENANT_ID', 'AZURE_USERNAME', 'AZURE_PASSWORD',
    'AZURE_FEDERATED_TOKEN_FILE', 'AZURE_CLIENT_CERTIFICATE_PATH', 'AZURE_CLIENT_CERTIFICATE_PASSWORD']) {
    assert.equal(azureCli.isOperatorAzureVar(name), true, name);
  }
});

test('Terraform ARM_* variables and the az login folder are the operator\'s, in any case', () => {
  for (const name of ['ARM_CLIENT_ID', 'arm_client_secret', 'ARM_SUBSCRIPTION_ID', 'AZURE_CONFIG_DIR', 'azure_config_dir']) {
    assert.equal(azureCli.isOperatorAzureVar(name), true, name);
  }
});

test('unrelated variables pass through', () => {
  for (const name of ['PATH', 'USERPROFILE', 'AZURE_SUBSCRIPTION_ID', 'AZURE_EXTENSION_DIR', 'ARMOR', '', undefined]) {
    assert.equal(azureCli.isOperatorAzureVar(name), false, String(name));
  }
});

test('terminals strip the same list the agents do', () => {
  assert.equal(terminals.AZURE_IDENTITY_VARS, azureCli.AZURE_IDENTITY_VARS);
  // A tenant profile's terminal is handed that profile's own az folder; the
  // operator's identity variables are dropped around it.
  // The AWS and gcloud folders the base always carries (src/cloud-cli-env.js).
  const base = { PATH: 'x', AZURE_CONFIG_DIR: 'C:\\data\\azure-cli\\p1', AZURE_CLIENT_SECRET: 'not-a-real-secret', AZURE_TENANT_ID: 'x',
    AWS_CONFIG_FILE: 'C:\\data\\cloud-cli\\p1\\aws\\config', AWS_SHARED_CREDENTIALS_FILE: 'C:\\data\\cloud-cli\\p1\\aws\\credentials', CLOUDSDK_CONFIG: 'C:\\data\\cloud-cli\\p1\\gcloud',
    GOOGLE_APPLICATION_CREDENTIALS: 'C:\\data\\cloud-cli\\p1\\gcloud\\application_default_credentials.json', BOTO_CONFIG: 'C:\\data\\cloud-cli\\p1\\gcloud\\boto' };
  const { env, error } = terminals.terminalEnv(base, {});
  assert.equal(error, undefined);
  assert.equal(env.PATH, 'x');
  assert.equal(env.AZURE_CONFIG_DIR, 'C:\\data\\azure-cli\\p1');
  assert.equal('AZURE_CLIENT_SECRET' in env, false);
  assert.equal('AZURE_TENANT_ID' in env, false);
});
