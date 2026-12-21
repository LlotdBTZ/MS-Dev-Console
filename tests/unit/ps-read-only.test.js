// Which ps_run commands count as reads (src/ps-read-only.js). A command that
// passes runs with no ticket and no approval card, so a wrong "yes" is a tenant
// change nobody approved. These pin both directions: the ordinary reads that must
// stay free, and each way a change has been or could be dressed up as a read.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { psIsReadOnly, psInteractiveConnect } = require('../../src/ps-read-only');

const reads = (list) => { for (const c of list) assert.equal(psIsReadOnly(c), true, 'should be a read: ' + c); };
const changes = (list) => { for (const c of list) assert.equal(psIsReadOnly(c), false, 'should be a change: ' + c); };

test('ordinary reads run free, whatever words their quoted text holds', () => {
  reads([
    'Get-Mailbox',
    'foreach ($m in $list) { Write-Output "== $m =="; Get-MailboxFolderStatistics -Identity $m }',
    'Get-TransportRule | Where-Object {$_.Name -eq "Block-External-Forwarding"}',
    '$m = Get-Mailbox a; $m.ProhibitSendQuota',
    '(Get-OrganizationConfig).Identity',
    "Get-TransportRule -Identity 'Remove-Mailbox x; Set-Mailbox y'",
    'Get-Mailbox # then Remove-Mailbox by hand',
    'gci c:\\temp | select Name',
    'Get-Mailbox a 2>$null',
  ]);
});

test('a write anywhere in the command makes it a change', () => {
  changes([
    'Set-Mailbox a -Audit $true',
    'Get-Mailbox a; Remove-Mailbox a',
    'Get-Mailbox a | Set-Mailbox -Audit $true',
    'Get-Mailbox a && Remove-Mailbox a',
    'Get-Mailbox a\nRemove-Mailbox a',
    'Write-Output "$(Remove-Mailbox a)"; Get-Mailbox',
    'Get-Mailbox | ForEach-Object { Remove-Mailbox $_ }',
    'Search-Mailbox a -DeleteContent',
    'Connect-ExchangeOnline',
  ]);
});

test('what runs without a Verb-Noun name is a change', () => {
  changes([
    'Get-Mailbox; rm -r c:\\x',
    'Get-Mailbox; iex $p',
    'Get-Mailbox; az group delete',
    'Get-Mailbox; .\\run.ps1',
    'Get-Mailbox; c:\\tools\\x.exe',
    '& $cmd; Get-Mailbox',
    'Get-Mailbox | ForEach-Object $block',
    'Get-Mailbox | ForEach-Object Delete',
    "Get-Mailbox | % { $_.'Delete'() }",
    'Get-Mailbox; [System.IO.File]::Delete("c:\\x")',
    '$ExecutionContext.InvokeCommand.InvokeScript("x"); Get-Mailbox',
  ]);
});

test('writing to a file or through a provider is a change', () => {
  changes([
    'Get-Mailbox > c:\\out.txt',
    'Get-Mailbox | Out-File c:\\out.txt',
    '$env:Path = "x"; Get-Mailbox',
    "${c:\\x.txt} = 'data'; Get-Mailbox",
  ]);
});

test('text that cannot be read to the end, or that retrieves nothing, is a change', () => {
  changes(['', '   ', null, 'Get-Mailbox "a', "Get-Mailbox 'a", 'Get-Mailbox <# a', 'Write-Output "I checked it"']);
  // PowerShell reads a typographic quote as a quote, so it would end this string
  // where an ASCII-only scan does not.
  changes(["Get-Mailbox 'a\u2019; Set-Mailbox x #'", 'Get-Mailbox \u00e9']);
  // A backtick cannot hide a name from the scan.
  changes(['Get-Mailbox; Rem`ove-Mailbox a']);
});

test('a sign-in the hidden session cannot finish is refused with the way that works', () => {
  assert.match(psInteractiveConnect('Connect-IPPSSession'), /Purview portal/);
  assert.match(psInteractiveConnect('connect-sposervice -Url https://contoso-admin.sharepoint.com'), /SharePoint admin center/);
  assert.match(psInteractiveConnect('Connect-MicrosoftTeams'), /Teams admin center/);
  assert.match(psInteractiveConnect('Connect-AzAccount'), /azure_read/);
  assert.match(psInteractiveConnect('Connect-ExchangeOnline'), /ps_connect_exchange/);
  assert.match(psInteractiveConnect('Connect-MgGraph -Scopes User.Read.All'), /ps_connect_graph/);
  // A token was handed over, or the name is only mentioned.
  assert.equal(psInteractiveConnect('Connect-ExchangeOnline -AccessToken $t'), null);
  assert.equal(psInteractiveConnect('Get-Mailbox # not Connect-AzAccount'), null);
  assert.equal(psInteractiveConnect("Write-Output 'Connect-AzAccount'"), null);
  assert.equal(psInteractiveConnect(''), null);
});

// Each of these ran a Remove-Mailbox while the check read it as comment or string
// text (found in review, 2026-12-18). PowerShell's own parser sees two commands in
// every one. The scan must end comments and strings where PowerShell does, or
// refuse to guess.
test('a comment or string that ends sooner for PowerShell than it looks hides nothing', () => {
  changes([
    // In an argument, # after these is an ordinary character.
    'Get-Mailbox a=#b; Remove-Mailbox x',
    'Get-Mailbox $a=#b; Remove-Mailbox x',
    'Get-Mailbox a` #b; Remove-Mailbox x',
    'Get-Mailbox a`\n#b; Remove-Mailbox x',
    // In a parameter name a backtick escapes nothing, and in a label a quote is
    // an ordinary character.
    'Get-Mailbox -x`; rm x',
    "Get-Mailbox :b'\nRemove-Mailbox x #'",
    "Get-Mailbox `--%,'\nRemove-Mailbox x #'",
    'Get-Mailbox a<#b; Remove-Mailbox x #>',
    'Get-Mailbox a` <#b; Remove-Mailbox x #>',
    // A bare carriage return ends a line.
    'Get-Mailbox a\rrm x',
    'Get-Mailbox a #b\rRemove-Mailbox x',
    // An indented terminator does not end a here-string.
    'Get-Mailbox @\'\n \'@ "\n\'@; Remove-Mailbox x #"',
    'Get-Mailbox @"\n "@ \'\n"@; Remove-Mailbox x #\'',
    // a@' is a word and then an ordinary string, not a here-string.
    "Get-Mailbox a@'\n' ; Remove-Mailbox x ; Get-Mailbox '\n'@",
    // A variable named a", and text passed on as it stands after --%.
    'Get-Mailbox "${a"}"; Remove-Mailbox x #"',
    "Get-Mailbox --% '\nRemove-Mailbox x #'",
  ]);
});

test('a cast that runs a constructor is a change; a plain value type is not', () => {
  changes([
    "[System.IO.StreamWriter]'c:\\x.txt'; Get-Mailbox",
    "[System.IO.StreamWriter]$w = 'c:\\x.txt'; Get-Mailbox",
    "'c:\\x.txt' -as [System.IO.StreamWriter]; Get-Mailbox",
    "'c:\\x.txt' -as 'System.IO.StreamWriter'; Get-Mailbox",
    "[ System.IO.StreamWriter ]'c:\\x.txt'; Get-Mailbox",
    "[scriptblock]'Remove-Mailbox x'; Get-Mailbox",
    "[ValidateScript({ $true })]$x = 1; Get-Mailbox",
  ]);
  reads([
    "[int]$n = '5'; Get-Mailbox -ResultSize 5",
    "[string[]]$a = 'a'; Get-Mailbox",
    "(Get-Mailbox)[0]",
    "$d = '2026-01-01' -as [datetime]; Get-Mailbox",
    'Get-Mailbox | Select-Object Name, @{n="GB"; e={ [double]$_.Size }}',
  ]);
});

test('comments and here-strings in their usual places still read', () => {
  reads([
    'Get-Mailbox a # a note\r\nGet-Mailbox b',
    '# a note\nGet-Mailbox a',
    '<# a\n note #> Get-Mailbox a',
    "Get-Mailbox @'\nRemove-Mailbox x\n'@",
    'Get-Mailbox "${name} of ${env:X}"',
    'Get-Mailbox `\n  -ResultSize 5',
  ]);
});
