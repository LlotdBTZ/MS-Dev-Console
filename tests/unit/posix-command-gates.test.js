// The shell checks on macOS and Linux, where the agent's shell is bash or zsh
// and PowerShell 7 runs Unix programs under some old alias names. Pure text in,
// answer out, so every case runs on every OS: the platform is an argument.
//   - ps_run's read-only check (src/ps-read-only.js): ls, cat, sort and write are
//     programs off Windows, not aliases.
//   - the Section 9.6 guard (src/service-guard.js) in bash mode: a guarded
//     command after a wrapper, a VAR=value prefix, eval or find -exec.
//   - the Terraform refusal (src/assistant.js shellInvokes): the same wrappers,
//     find -exec and $(which terraform).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { psIsReadOnly } = require('../../src/ps-read-only');
const guard = require('../../src/service-guard');
const { Assistant, SHELL_WRAPPERS } = require('../../src/assistant');

test('ps_run read-only: ls, cat, sort and write are Unix programs off Windows and are refused there', () => {
  for (const cmd of ['Get-Mailbox | sort -o /tmp/x', 'Get-Mailbox | sort Name', 'ls ~/.ssh; Get-Mailbox', 'cat /etc/hosts; Get-Mailbox', 'Get-Mailbox; write root hello']) {
    assert.equal(psIsReadOnly(cmd, { platform: 'linux' }), false, 'linux: ' + cmd);
    assert.equal(psIsReadOnly(cmd, { platform: 'darwin' }), false, 'darwin: ' + cmd);
  }
  // Windows keeps the aliases, and the rest of the list stays allowed everywhere.
  assert.equal(psIsReadOnly('Get-Mailbox | sort Name', { platform: 'win32' }), true);
  for (const platform of ['win32', 'linux', 'darwin']) {
    assert.equal(psIsReadOnly('Get-Mailbox | select Name | fl', { platform }), true, platform);
    assert.equal(psIsReadOnly('Get-Mailbox | Sort-Object Name', { platform }), true, platform);
  }
});

test('Section 9.6 in bash: a guarded az command after a wrapper, a prefix, eval or find -exec is caught', () => {
  const caught = [
    'sudo az ad user delete --id x',
    'sudo -u root /usr/local/bin/az role assignment delete --ids y',
    'doas az ad user delete --id x',
    'env A=1 az ad user delete --id x',
    'A=1 az ad user delete --id x',
    'eval az ad user delete --id x',
    'find . -name x -exec az ad user delete --id {} \\;',
    'xargs -n1 az ad user delete --id',
    'nohup az ad user update --id u --account-enabled false &',
    'timeout 30 az ad user delete --id x',
    // An option's value that looks like a command does not end the search.
    'sudo -u az az ad user delete --id x',
    // Wrappers that take a script as a string.
    "flock /tmp/l -c 'az ad user delete --id x'",
    "watch 'az ad user delete --id x'",
    "su -c 'az ad user delete --id x' root",
    "script -qc 'az ad user delete --id x' /dev/null",
    // A loop body, a condition, negation.
    'for u in a b; do az ad user delete --id $u; done',
    'if az ad user delete --id x; then :; fi',
    '! az ad user delete --id x',
    'while true; do az ad user delete --id x; break; done',
    // A redirection, or a quoted VAR= value, in front of the command.
    '>/dev/null az ad user delete --id x',
    '2> log az ad user delete --id x',
    'A="x y" az ad user delete --id x',
    // Other shells' -c.
    'dash -c "az ad user delete --id x"',
    'ksh -c "az ad user delete --id x"',
    'fish -c "az ad user delete --id x"',
  ];
  for (const command of caught) assert.equal((guard.classify('Bash', { command }) || {}).category, 'admin_access', command);
  // A mention is not a run.
  for (const command of ['echo az ad user list', 'git commit -m "az ad user list"', 'sudo ls', 'env | grep AZ', 'for f in *.json; do echo $f; done', '>out echo hi']) {
    assert.equal(guard.classify('Bash', { command }), null, command);
  }
  // But a guarded command written out anywhere is refused as unchecked, as the
  // shell reading is best effort (SECURITY.md): the backstop.
  for (const command of ['echo az ad user delete', 'git commit -m "az ad user delete"', "x='az ad user delete --id x'"]) {
    assert.equal((guard.classify('Bash', { command }) || {}).category, 'unchecked', command);
  }
});

test('Section 9.6 in bash: a guarded az command in a case item or fish --command is caught', () => {
  const caught = [
    'case $x in a) az ad user delete --id x;; esac',
    'case $x in\n  a) az ad user delete --id x ;;\nesac',
    'case $x in (a) az ad user delete --id x;; esac',
    'case $x in a|b) echo hi;; *) az ad user delete --id x;; esac',
    'case $x in a) (az ad user delete --id x);; esac',
    'if true; then case $y in a) az ad user delete --id x;; esac; fi',
    'x=$(case $y in a) az ad user delete --id x;; esac); echo $x',
    "fish --command 'az ad user delete --id x'",
    "fish --command='az ad user delete --id x'",
    "fish --comm 'az ad user delete --id x'",
    "fish --init-command 'az ad user delete --id x'",
    "fish -C 'az ad user delete --id x'",
  ];
  for (const command of caught) assert.equal((guard.classify('Bash', { command }) || {}).category, 'admin_access', command);
  for (const command of ['case $x in a) echo ok;; esac', "echo 'case x in a) b'", 'fish --command']) {
    assert.equal(guard.classify('Bash', { command }), null, command);
  }
});

test('Section 9.6 in bash: a case body is not ended early by an argument, and wsl, bash -c -- and backticks are read', () => {
  const D = 'az ad user delete --id x';
  const caught = [
    `case $x in a) echo esac;; b) ${D};; esac`,
    `case $x in a) printf %s esac;; b) ${D};; esac`,
    `case $x in a) echo };; b) ${D};; esac`,
    `case $x in a) echo ];; b) ${D};; esac`,
    `case $x in a) echo {;; b) ${D};; esac`,
    `case $x in a) echo \\(;; b) ${D};; esac`,
    `sleep 1 & case $x in a) ${D};; esac`,
    `bash -c -- "${D}"`,
    `bash -c -e "${D}"`,
    `wsl ${D}`,
    `wsl -e ${D}`,
    `wsl --exec ${D}`,
    `wsl -d Ubuntu -- ${D}`,
    `wsl -u root ${D}`,
    'echo `' + D + '`',
    'echo `case $x in a) ' + D + ';; esac`',
    `\\az ad user delete --id x`,
  ];
  for (const command of caught) assert.equal((guard.classify('Bash', { command }) || {}).category, 'admin_access', command);
  // A case body that never closes is a script the shell refuses; the reading
  // is not trusted either.
  assert.equal((guard.classify('Bash', { command: `case $x in a) ${D}` }) || {}).category, 'unchecked');
  const fine = [
    'echo }', 'echo \\(', 'echo {a,b}', 'wsl --install', 'wsl -l -v', 'echo `date`', 'bash -c -- "echo hi"',
    'sudo git commit -m "case in point"', '[[ -f x ]] && echo y',
    'echo ${x:-"a"} ${HOME}/x "${HOME}/y" ${x:-{a}}',
    "echo \"$(cat <<'E'\nnot (a) script; done\nE\n)\"",
    "git commit -m \"$(cat <<'EOF'\nfix: a thing (b); c\nEOF\n)\"",
    'echo "az ad user list" | grep az', 'git log --oneline | head -5', 'echo hi | sh',
    'git -c user.name=Contoso commit -m x', 'git -C repo status', 'git -c color.ui=false diff',
    'echo "${x:-\'a\'}"',
    "cat <<'EOF' | gh pr create --body-file -\n1) fixed the thing\nsee (closes #12)\nEOF",
    'diff <(cat a) <(cat b)', 'grep x <<< "$v"', 'git --git-dir=/r/.git log -1',
    // -C and --cached are not -c; a here-document for another program is read
    // as a guess; escapes printed into a loop or xargs are data.
    "git -C repo commit -F - <<'EOF'\nFix 1) the thing\nEOF", 'git --cached diff',
    "node <<'EOF'\nswitch (x) { case 1: break; }\nEOF",
    "python3 <<'EOF'\nmatch x:\n    case 1: pass\nEOF",
    "sudo tee /etc/x.conf <<'EOF'\na) b\nEOF",
    "printf '%s\\n' a b | while read x; do echo $x; done", "printf '%s\\n' a b | xargs -n1 echo",
    "sort <<'E'\nb) a\nE", 'git rebase -i HEAD~3', 'az ad user show --id "$(cat id.txt)"',
    // A literal [ does not hide a here-document; $[ ] is still arithmetic.
    "echo [ ; cat <<'E'\n)\nE", 'echo $[ 1 << 2 ]', 'echo $[ a[1] << 2 ]', 'echo $(( (1) << 2 ))', "bash -c 'echo hi'", "gh alias set co 'pr checkout'",
  ];
  for (const command of fine) assert.equal(guard.classify('Bash', { command }), null, command);
});

test('Section 9.6 in bash: substitutions in double quotes are read, and what cannot be followed is unchecked', () => {
  const D = 'az ad user delete --id x';
  const caught = [
    `case $x in a) echo if esac;; b) ${D};; esac`,
    `case $x in a) echo do esac;; b) ${D};; esac`,
    `case $x in a) \\if esac;; b) ${D};; esac`,
    'echo "`' + D + '`"',
    `echo "$(${D})"`,
    `echo "x $(echo ")"; ${D}) y"`,
    `echo "$(echo "$(${D})")"`,
    `echo "a"$(${D})`,
    `sudo sh -c "echo \\"$(${D})\\""`,
    `wsl ~ ${D}`,
    `wsl --distribution=Ubuntu ${D}`,
  ];
  for (const command of caught) assert.equal((guard.classify('Bash', { command }) || {}).category, 'admin_access', command);
  const unchecked = [
    'echo `echo \\`' + D + '\\``',
    `echo "$(case $y in a) ${D};; esac)"`,
    `wsl -d=Ubuntu ${D}`,
    `wsl --frobnicate ${D}`,
    // dash does not let single quotes hide a `}` in a double-quoted ${ }; bash does.
    `echo "\${x:-'}'}"; ${D}`,
    // bash -c -- 'script': the script is read in full, its stray ) included.
    `bash -c -- 'case $x in a) ${D};; esac) '`,
    // What git $( ) prints becomes git's own options; the backstop sees it.
    `git $(cat <<'E'\n-c\nalias.x=!${D}\nE\n) x`,
    "printf '\\x61z ad user delete --id x' | sh",
    // In double quotes a ${ }'s single quotes are text, and a $( ) in them runs.
    `echo "\${x:-'$(${D})'}"`,
    // A `)` that closes nothing is a syntax error: the reading went wrong.
    "printf '%s\\n' a) b",
    // The shell ends a backtick substitution at a backtick in quotes or a
    // comment; this reading does not.
    "echo `echo '`'; " + D + "; echo '`'`",
    'echo `echo "`"; ' + D + '; echo "`"`',
    "x=`echo $(echo ')`'); " + D + "; echo $(echo '`')`",
  ];
  // A `)` in a ${ } expansion, an ANSI-C string, a comment or a here-document
  // does not end a quoted $( ), and a here-document's lines are not commands
  // of the script around it (`esac` there does not end a case body).
  const stepped = [
    `echo "$(echo \${x:-)}; ${D})"`,
    `echo "$(echo \${x:-$(echo })}; ${D})"`,
    `echo "$(echo hi # )\n${D})"`,
    `echo "$(cat <<E\n)\nE\n${D})"`,
    `echo "$(cat <<'E'\n) ; done\nE\n)"; ${D}`,
    `echo "$(echo $'\\')'; ${D})"`,
    `echo $'\\')'; ${D}`,
    `case $x in a) cat <<E\nesac\nE\n;; b) ${D};; esac`,
    `case $x in a) function esac;; b) ${D};; esac`,
    // A here-document fed to a shell is a script.
    `bash <<'E'\n${D}\nE`,
    // A quoted `}` does not end a ${ } (bash prints `}` for ${x:-"}"}), and
    // a $( ) or backtick in one runs.
    `echo "$(echo "\${x:-"}"}"; ${D})"`,
    `echo \${x:-"}"}; ${D}`,
    `echo \${x:-'}'}; ${D}`,
    `echo \${x:-$(${D})}`,
    `echo \${x:-"$(${D})"}`,
    'echo ${x:-`' + D + '`}',
    `echo "\${x:-$(${D})}"`,
    // What a $( ) prints runs when it is the command word or eval or sh -c
    // takes it, so a here-document cat prints there is a script.
    `eval "$(cat <<'E'\n${D}\nE\n)"`,
    `sh -c "$(cat <<'E'\n${D}\nE\n)"`,
    `eval "$(echo "$(cat <<'E'\n${D}\nE\n)")"`,
    // What a statement prints into a pipe may run there.
    `echo "${D}" | sh`,
    `printf '%s\\n' "${D}" | bash`,
    `echo ${D} | cat | sh`,
    `echo "$(cat <<'E'\n${D}\nE\n)" | sh`,
    // git -c can make git run a shell command.
    `git -c alias.x="!${D}" x`,
    `sudo git -c alias.x="!${D}" x`,
    `git -c core.pager="${D}" log`,
    `git -c alias.x='!sh -c "$1"' x "${D}"`,
    `git -c x.y=1 commit -F - <<'M'\n${D}\nM`,
    // A process substitution runs what is written into it.
    `tee >(bash) <<'E'\n${D}\nE`,
    `cat > >(sh) <<'E'\n${D}\nE`,
    `bash < <(cat <<'E'\n${D}\nE\n)`,
    // Every -c of git is read, wherever it is, and --config-env and GIT_* too.
    `git --git-dir=/r/.git -c alias.x='!${D}' x`,
    `V='!${D}' git --config-env=alias.x=V x`,
    `GIT_PAGER="${D}" git log`,
    // A here-string is a shell's input.
    `bash <<< "${D}"`,
    // A wrapper or printf's format in front of what is printed into a shell.
    `env echo '${D}' | sh`,
    `command printf %s ${D} | sh`,
    // xargs and parallel take what is printed as their command's arguments.
    'echo ad user delete --id x | xargs az',
    'echo ' + Array.from({ length: 22 }, (_, i) => 'w' + i).join(' ') + ' az \\\nad user delete --id x | sh',
    // git rebase -x and gh alias set with ! or --shell run a shell command.
    `git rebase -x "${D}" HEAD~1`,
    `gh alias set x '!${D}'`,
    `gh alias set --shell x '${D}'`,
    `for i in 1; do echo ${D}; done | sh`,
  ];
  for (const command of stepped) assert.equal((guard.classify('Bash', { command }) || {}).category, 'admin_access', command);
  // Refused, by the reader or the backstop.
  const refused = [
    // A line continuation does not hide a command from the backstop, nor do
    // many words before it, a group or $( ) whose output runs, sort's
    // --compress-program, or options between bash -c and its script.
    '{ echo az \\\nad user delete --id x; } | sh',
    'eval "$(echo az \\\nad user delete --id x)"',
    "sort -S 1 --compress-program=sh <<'E'\naz \\\nad user delete --id x\nE",
    `bash -c -x -e 'case $x in a) ${D};; esac) '`,
    // Round 5. Each hides az from the backstop as a""z or \x61z, so the
    // reader itself must catch it.
    "$(printf '\\x61z') ad user delete --id x",
    "eval \"$(printf '\\x61z ad user delete --id x')\"",
    "gh alias set --shell x - <<'E'\na\"\"z ad user delete --id y\nE",
    "printf '%s ' ad user delete --id x | xargs a\"\"z",
    "echo ad user delete --id x | xargs -n 9 a\"\"z",
    "echo 'echo a\"\"z ad user delete --id x' | sh | sh",
    "python3 <<E\ns = 'it\\'s'\nt = \"$(a\"\"z ad user delete --id x)\"\nu = 'ok'\nE",
    "echo [ ; bash <<'E'\n: '\nE\na\"\"z ad user delete --id x\n: '",
    "kubectl exec -i pod -- sh <<'E'\ncase $x in a) a\"\"z ad user delete --id x;; esac)\nE",
    "sudo -is <<'E'\ncase $x in a) a\"\"z ad user delete --id x;; esac)\nE",
    "bash -c -eo pipefail 'case $x in a) a\"\"z ad user delete;; esac) '",
    "sort --co=sh <<'E'\na\"\"z ad user delete --id x\nE",
    "git rebase -ix 'a\"\"z ad user delete --id x' HEAD~2",
    // Printed text is read in full, not cut; xargs -p and -e take no value.
    "printf '%s' '" + 'x'.repeat(700) + "; a\"\"z ad user delete --id x' | sh",
    'echo ad user delete --id x | xargs -p a""z', 'echo ad user delete --id x | xargs -e a""z',
    // A $( ) inside arithmetic is a command again, where << is a here-document.
    "echo $[ $(bash <<'E'\na\"\"z ad user delete --id x\nE\n) ]",
    "echo $(( $(bash <<'E'\na\"\"z ad user delete --id x\nE\n) ))",
  ];
  for (const command of refused) assert.ok(guard.classify('Bash', { command }), command);
  for (const command of unchecked) assert.equal((guard.classify('Bash', { command }) || {}).category, 'unchecked', command);
  const fine = [
    'echo "$(date)"', 'echo "`date`"', 'echo "price \\$(5)"', 'wsl --list --verbose', 'wsl --install -d Ubuntu',
    'wsl -d Ubuntu ls', 'wsl ~', 'x=1; case $x in 1) echo one;; esac', 'git commit -m "fix: use $(nproc) jobs"',
    "git commit -m \"$(cat <<'M'\nfix: a) b\nM\n)\"", "cat > notes.txt <<'EOF'\nhello (world) case esac\nEOF\necho done",
    'cat <<-E\n\tx\n\tE\nls', "echo $'a\\'b'", 'f() { echo hi; }; f',
  ];
  for (const command of fine) assert.equal(guard.classify('Bash', { command }), null, command);
});

test('Section 9.6 in bash: case patterns, ANSI-C strings, arithmetic and here-documents are read as the shell does', () => {
  const D = 'az ad user delete --id x';
  const caught = [
    // `esac` after a pattern's `|` is a pattern, at any depth.
    `case $x in a|esac) ${D};; esac`,
    `sh -c "case \\$x in a|esac) ${D};; esac"`,
    `sudo bash -c "case \\$x in a|esac) echo;; b) ${D};; esac"`,
    `eval "case \\$x in a|esac) ${D};; esac"`,
    `case $x in a) echo;; (b) ${D};; esac`,
    // A command name spelled with ANSI-C escapes, and $'...' inside a word.
    `$'\\x61z' ad user delete --id x`,
    `$'\\141z' ad user delete --id x`,
    `$'\\u0061z' ad user delete --id x`,
    `echo a$'\\''; ${D}`,
    `bash -c "echo a\\$'\\\\''; ${D}"`,
    // << in arithmetic is a shift, not a here-document swallowing the rest.
    `echo $((1<<2))\ncase $x in a) ${D};; esac`,
    `(( y = 1 << 2 )); ${D}`,
    // A here-document fed to a shell is a script; an unquoted one runs its $( ).
    `sudo sh <<E\n${D}\nE`,
    `cat <<E\n$(${D})\nE`,
    // Any reader not known to take its input as text is assumed to run it,
    // and a body belongs to the command whose << opened it.
    `sudo -s <<'E'\n${D}\nE`, `su <<E\n${D}\nE`, `busybox sh <<'E'\n${D}\nE`, `ssh host <<'E'\n${D}\nE`,
    `X=1 bash <<'E'\n${D}\nE`,
    `sh <<'E' | cat\n$'\\x61z' ad user delete --id x\nE`,
    // A text reader that passes the text on (cat | sh) may run it too.
    `cat <<'E' | sh\n$'\\x61z' ad user delete --id x\nE`,
  ];
  for (const command of caught) assert.equal((guard.classify('Bash', { command }) || {}).category, 'admin_access', command);
  const fine = [
    // A quoted here-document is text, whatever it holds.
    "git commit -m \"$(cat <<'EOF'\nfix: handle `it's` case\nEOF\n)\"",
    "git commit -m \"$(cat <<'EOF'\nsee `#123`\nEOF\n)\"",
    "cat > a.md <<'EOF'\nRun `don't` x\nEOF",
    "X=1 cat <<'E'\nfix `it's`\nE", "git commit -F - <<'M'\nfix: a) b `it's`\nM",
    "tee notes.txt <<'E' >/dev/null\nhello (world) esac\nE", "cat <<'E' | grep x\nhello\nE",
    // ${ } with no quotes in it, in a quoted $( ).
    'echo "$(dirname "${BASH_SOURCE[0]}")"', 'cd "$(dirname "${0}")" && ls',
    'echo $((1<<2))', 'echo "$((1 << 2))"', 'case $x in a|b) echo hi;; esac',
    'case $x in\n  a) echo hi ;;\n  *) echo other ;;\nesac', "echo $'line\\none'", 'sudo git commit -m "fix a) b"',
  ];
  for (const command of fine) assert.equal(guard.classify('Bash', { command }), null, command);
  // An ANSI-C escape this does not decode is not trusted.
  assert.equal((guard.classify('Bash', { command: "$'\\xz' ad user delete --id x" }) || {}).category, 'unchecked');
});

test('Section 9.6: a script nested past the depth limit is refused, not allowed', () => {
  assert.equal((guard.classify('Bash', { command: 'eval eval eval az ad user delete --id x' }) || {}).category, 'admin_access');
  for (const command of ['eval eval eval eval az ad user delete --id x', 'eval eval eval eval eval echo hi']) {
    assert.equal((guard.classify('Bash', { command }) || {}).category, 'unchecked', command);
  }
  assert.match(guard.refusalMessage({ category: 'unchecked', reason: 'x' }, 'suspended'), /could not follow/);
});

test('the two POSIX wrapper lists are in step (find is read by its -exec clauses instead)', () => {
  for (const w of guard.SH_WRAPPERS) {
    if (w === 'find') continue;
    assert.ok(SHELL_WRAPPERS.has(w), w + ' is a wrapper in service-guard.js but not in assistant.js');
  }
});

function gateFor(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-posix-gates-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const profile = { id: 'pt', name: 'Tenant', cloud: 'commercial', tenant: 'contoso', workspace: ws };
  const store = { data: { profiles: [profile], activeCloud: 'commercial', mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  const a = new Assistant({ store, dataDir: dir, userDataDir: dir, cloudName: (c) => c });
  const handlers = { onApprovalRequest: (d) => setImmediate(() => a.resolveApproval(d.id, false)), onText() {}, onTool() {}, onStatus() {} };
  const gate = a._canUseTool(profile, handlers, 'auto', new Set(), false, 'claude');
  return (command) => gate('Bash', { command }, { toolUseID: 't' });
}

test('Terraform through the shell is refused past the macOS and Linux wrappers', async (t) => {
  const call = gateFor(t);
  const refused = [
    'eval terraform plan',
    'zsh -c "terraform plan"',
    'doas terraform apply',
    'arch -x86_64 terraform plan',
    'caffeinate -i terraform apply',
    'stdbuf -oL terraform plan',
    'find infra -name main.tf -execdir terraform plan \\;',
    '$(which terraform) plan',
    '`command -v terraform` apply',
    '"$(which terraform)" plan',
    '/opt/homebrew/bin/terraform plan',
    // An option between the lookup and the name, and a substitution whose
    // expansion cannot be known.
    '$(which -a terraform | head -1) plan',
    '$(echo terraform) plan',
    '$(which terraform|head -1) plan',
    'sudo $(echo terraform) plan',
    'TF_LOG=1 $(echo terraform) plan',
    'time -p $(echo terraform) plan',
    '> out $(echo terraform) plan',
    '>/dev/null terraform apply',
    '2> /dev/null terraform apply',
    'A="x y" terraform apply',
    'A="x y" $(echo terraform) apply',
    '$(echo x) $(echo terraform) plan',
    'su root -c terraform',
    'dash -c terraform',
    'if terraform plan; then :; fi',
    'sudo -u x $(echo terraform) plan',
    'if $(echo terraform) plan; then :; fi',
    'time $(echo terraform) plan',
    '2>/dev/null $(echo terraform) plan',
    '$EMPTY $(echo terraform) plan',
    // Every -exec clause, not only the first.
    'find . -name x -exec echo {} \\; -exec terraform plan \\;',
    // An option's value after a wrapper.
    'sudo -u deploy terraform apply',
    'taskset 0x3 terraform plan',
  ];
  for (const command of refused) {
    const r = await call(command);
    assert.equal(r.behavior, 'deny', command);
    assert.match(r.message, /Terraform through Bash/, command);
  }
  for (const command of ['which terraform', 'ls infra/terraform', 'find . -name "*.tf"', 'git add infra/terraform/main.tf', 'echo $(echo terraform)', 'find infra/terraform -name "*.tf"', 'cd infra/terraform', 'echo $(echo x) $(echo terraform)']) {
    const r = await call(command);
    assert.ok(!(r.behavior === 'deny' && /Terraform through Bash/.test(r.message || '')), command);
  }
});

test('AWS CLI: a substitution after ! still counts as the program', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightdeck-posix-aws-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, '.aws', 'sso', 'cache'), { recursive: true });
  fs.writeFileSync(path.join(home, '.aws', 'sso', 'cache', 't.json'), 'placeholder');
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws);
  const profile = { id: 'pt', name: 'Tenant', cloud: 'commercial', tenant: 'contoso', workspace: ws };
  const store = { data: { profiles: [profile], activeCloud: 'commercial', mailboxes: [] }, save() {}, flush() {}, activeProfile: () => profile };
  const a = new Assistant({ store, dataDir: dir, userDataDir: dir, cloudName: (c) => c });
  a.storeEnv = { HOME: home, USERPROFILE: home };
  const handlers = { onApprovalRequest: (d) => setImmediate(() => a.resolveApproval(d.id, false)), onText() {}, onTool() {}, onStatus() {} };
  const gate = a._canUseTool(profile, handlers, 'auto', new Set(), false, 'claude');
  for (const command of ['! $(echo aws) s3 ls', 'aws s3 ls']) {
    const r = await gate('Bash', { command }, { toolUseID: 't' });
    assert.equal(r.behavior, 'deny', command);
  }
  const ok = await gate('Bash', { command: 'echo $(echo aws)' }, { toolUseID: 't' });
  assert.ok(!(ok.behavior === 'deny' && /aws/i.test(ok.message || '') && /SSO|sign-in|cache/i.test(ok.message || '')), 'an argument is not a run');
});

test('Section 9.6 in bash: a long command is read in bounded time', () => {
  // The backstop and the printed-text reading scan from each guarded word; a
  // long generated script or pasted log must not stall the check.
  const long = [
    'echo ' + 'az '.repeat(5000),
    'echo ' + 'az '.repeat(5000) + '| sh',
    Array.from({ length: 1000 }, (_, i) => 'az ad user show --id u' + i).join('\n'),
    "cat <<'E'\n" + 'az ad user list --query x\n'.repeat(10000) + 'E',
    'echo ' + 'bash -c '.repeat(500),
  ];
  for (const command of long) {
    const t = Date.now();
    guard.classify('Bash', { command });
    assert.ok(Date.now() - t < 5000, command.slice(0, 40));
  }
});
