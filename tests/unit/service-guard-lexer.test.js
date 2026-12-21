// The service guard (src/service-guard.js) reads a PowerShell script for what it
// invokes, so a string it ends later than PowerShell does would hide a command.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { classifyPowerShell } = require('../../src/service-guard');

const BLOCKED = 'Disable-OrganizationCustomization; Set-AdminAuditLogConfig -UnifiedAuditLogIngestionEnabled $false';

test('a guarded change behind a here-string or a bare carriage return is still seen', () => {
  assert.ok(classifyPowerShell(BLOCKED), 'the change itself is guarded');
  assert.ok(classifyPowerShell("Write-Output @'\n '@ \"\n'@; " + BLOCKED + ' #"'));
  assert.ok(classifyPowerShell('Get-Mailbox a #b\r' + BLOCKED));
  assert.equal(classifyPowerShell("Write-Output @'\n" + BLOCKED + "\n'@"), null, 'inside the here-string it is only text');
});
