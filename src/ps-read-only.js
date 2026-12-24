// What a ps_run command does, judged from its text: psIsReadOnly says whether it
// only reads (so it needs no ticket and no card), and psInteractiveConnect
// refuses a sign-in that the hidden session cannot complete. Pure text in, answer
// out: nothing here runs anything. Used by the gate in src/assistant.js and
// covered by tests/unit/ps-read-only.test.js.
'use strict';

// A ps_run that only reads changes nothing, and ps_run's own description
// promises "Read cmdlets (Get-*) run freely". Requiring a ticket to answer
// "which mailboxes forward externally?" would mint a ticket per question -
// exactly the ticket-per-call sprawl the grouping rule exists to prevent.
//
// This is a SAFETY CLASSIFIER and it is FAIL CLOSED: whatever cannot be PROVED
// read-only is a change. Wrong in that direction costs a ticket and a card;
// wrong in the other direction is a real tenant write with no gate behind it.
//
// It used to decide from how each SEGMENT STARTED: split the text on | ; and
// newline, require every piece to begin with a read verb, and disqualify the
// whole command if a write-shaped word appeared anywhere in the RAW text. That
// reads the shape of the text instead of what the text invokes, so all of
// these were classified as tenant changes, and not one of them changes
// anything:
//
//   foreach ($m in $list) { Write-Output "== $m =="; Get-MailboxFolderStatistics -Identity $m }
//   Get-TransportRule | Where-Object {$_.Name -eq "Block-External-Forwarding"}
//   $m = Get-Mailbox a; $m.ProhibitSendQuota
//   (Get-OrganizationConfig).Identity
//
// The second one is the sharpest: "Block-E" matched the write list INSIDE a
// quoted value, so naming a rule disqualified reading it. An operator made to
// approve changes that never happened learns to dismiss the one card that
// matters, so this misclassification does not merely annoy - it spends the
// gate's credibility on nothing.
//
// So the command is now read for what it INVOKES. Comments and string
// literals are blanked first, because a word inside a quote is data and can
// never decide this again; $( ) subexpressions come back as code, because
// those really do run. What is left has to satisfy all of:
//
//   - every Verb-Noun token in it is a read cmdlet or a provably inert one
//   - every COMMAND POSITION holds an allowed cmdlet, a language keyword, or
//     an alias from the closed list below, which is what refuses every other
//     alias (rm, iex, sc, ogv), bare executables (az, git, .\x.ps1,
//     c:\tools\x.exe) and anything else a Verb-Noun scan cannot see
//   - nothing in it can reach past those tokens: no redirection to anything
//     but $null, no call operator, no dot-sourcing, no .NET static call, no
//     mutating method
//   - at least one token actually RETRIEVES something. That is what keeps a
//     ps_run out of the ticketed, card-raising change path without letting
//     `Write-Output "I checked it"` pass as a read of the tenant.
//
// Connect-* is still a change, as it was before: it establishes a session
// rather than reading anything, and it is not on any list below.

// Cmdlet families that only retrieve. Format- and Out- used to be families
// here and are not any more - Format-Volume formats a disk and Out-File
// writes one - so the harmless members of those two are allowed by name.
const PS_READ_VERB = /^(get|test|measure|search|find|resolve|select|where|sort|group|compare|convertto|convertfrom|read)-/i;
// Read-shaped names that are not reads. Search-Mailbox -DeleteContent deletes
// mail; Read-Host stops an unattended run waiting for a human who is not there.
const PS_READ_SHAPED_WRITES = new Set(['search-mailbox', 'read-host']);
// Cmdlets that write to the console or shape a pipeline and touch nothing.
// Named one at a time on purpose: Write-EventLog and Tee-Object are absent
// because both write somewhere real.
const PS_INERT_CMDLETS = new Set([
  'write-output', 'write-host', 'write-verbose', 'write-debug', 'write-warning',
  'write-information', 'write-progress', 'write-error',
  'foreach-object', 'out-string', 'out-host', 'out-default', 'out-null',
  'format-table', 'format-list', 'format-wide', 'format-custom', 'format-hex',
  'join-path', 'split-path', 'join-string',
]);
// Aliases. `Get-Mailbox x | fl` and `Get-MgUser -All | select DisplayName` are
// the two commonest shapes in day-to-day Exchange and Graph work, and refusing
// every alias classed both of them as changes - a new false positive costs the
// operator exactly what the old one did.
//
// So: a CLOSED list, and every entry RESOLVES to a cmdlet that is then put
// through psCmdletAllowed like any other name. The allowance therefore cannot
// drift from the cmdlet lists - take format-list off the inert list and fl
// stops being allowed in the same move. An alias that is not on this list is
// refused exactly as before, including ogv (Out-GridView opens a window and
// blocks) and oh (Out-Host is allowed, but the alias is not on the list).
// `ge` is deliberately absent: it is not a PowerShell alias I can resolve, and
// an alias whose target cannot be proved is refused.
const PS_READ_ALIASES = new Map([
  ['fl', 'format-list'], ['ft', 'format-table'], ['fw', 'format-wide'], ['fc', 'format-custom'],
  ['select', 'select-object'], ['sort', 'sort-object'], ['group', 'group-object'],
  ['measure', 'measure-object'], ['where', 'where-object'], ['foreach', 'foreach-object'],
  ['echo', 'write-output'], ['write', 'write-output'],
  ['gm', 'get-member'], ['gci', 'get-childitem'], ['dir', 'get-childitem'], ['ls', 'get-childitem'],
  ['cat', 'get-content'], ['gc', 'get-content'], ['type', 'get-content'],
  ['gal', 'get-alias'], ['gcm', 'get-command'], ['gdr', 'get-psdrive'], ['gi', 'get-item'],
  ['gl', 'get-location'], ['gp', 'get-itemproperty'], ['gps', 'get-process'],
  ['gsv', 'get-service'], ['gu', 'get-unique'], ['sls', 'select-string'],
]);
// PowerShell 7 on macOS and Linux does not define the aliases whose names are
// ordinary Unix programs, so there the name runs that program instead: `sort -o
// file` writes a file, `write` messages a terminal. Four on the list above are
// among them. Off Windows they are not aliases here either, so they are refused
// like any other program (psIsReadOnly's platform).
const UNIX_NATIVE = new Set(['cat', 'ls', 'sort', 'write']);
const NO_NATIVE = new Set();
let nativeHere = process.platform === 'win32' ? NO_NATIVE : UNIX_NATIVE;
// The cmdlet a read alias stands for on this platform, or undefined.
function readAlias(lower) {
  return nativeHere.has(lower) ? undefined : PS_READ_ALIASES.get(lower);
}

// What proves the command asked the service something. The *-Object cmdlets
// measure and shape the pipeline rather than the tenant, so they do not count.
const PS_RETRIEVE_VERB = /^(get|test|measure|search|find|resolve|read)-/i;
// Language constructs allowed to stand where a command would. Deliberately
// short: function, filter, class, trap, data and using are all absent, because
// a read-back does not define anything.
const PS_KEYWORDS = new Set([
  'if', 'elseif', 'else', 'switch', 'default', 'foreach', 'for', 'while', 'do',
  'until', 'in', 'try', 'catch', 'finally', 'param', 'begin', 'process', 'end',
  'return', 'break', 'continue', 'throw', 'exit',
]);
// Method names that change something. A deny list, so it is the one part of
// this that is not provably complete - which is why a method call can only be
// reached at all after every other rule here has already passed. StartsWith,
// AddDays and the rest of the pure DateTime and string methods survive it.
// NewScriptBlock and GetNewClosure are here because each hands back a block
// that something can then run; NewScriptBlock builds it out of a string this
// scan has blanked, so what it would run is never seen at all.
const PS_MUTATING_METHOD = /^(set[a-z_]|delete|remove|save|update|create|write|move|copy|rename|kill|invoke|send|upload|download|purge|commit|encrypt|decrypt|truncate|disable|enable|put|post|patch|insert|drop|execute|connect|disconnect|import|export|load|store|apply|clear|flush|dispose|close|open|replace|add$|addrange|addmember|set$|start$|stop$|restart$|push$|pop$|sort$|reverse$|newscriptblock|getnewclosure)/i;
// Cmdlets that run a script block they are handed. What a LITERAL block runs is
// walked like any other code; what arrives in a variable, an expression or a
// name was decided somewhere this scan cannot see, so it is refused (see
// psCommandsOk). ForEach-Object is its own kind because it can also call a
// method by name, and Where-Object because its simplified comparison takes a
// value that is data, not a block.
const PS_BLOCK_RUNNERS = new Map([
  ['foreach-object', 'foreach'], ['where-object', 'where'],
  ['sort-object', 'value'], ['group-object', 'value'], ['select-object', 'value'],
  ['measure-object', 'value'], ['measure-command', 'value'],
]);
// The parameters that put Where-Object in its simplified comparison form. Once
// one is present, -FilterScript cannot bind at all, so a variable is a value.
const PS_WHERE_COMPARISON = new Set([
  'eq', 'ceq', 'ieq', 'ne', 'cne', 'ine', 'gt', 'cgt', 'igt', 'ge', 'cge', 'ige',
  'lt', 'clt', 'ilt', 'le', 'cle', 'ile', 'like', 'clike', 'ilike', 'notlike',
  'cnotlike', 'inotlike', 'match', 'cmatch', 'imatch', 'notmatch', 'cnotmatch',
  'inotmatch', 'contains', 'ccontains', 'icontains', 'notcontains', 'cnotcontains',
  'inotcontains', 'in', 'cin', 'iin', 'notin', 'cnotin', 'inotin', 'is', 'isnot',
  'not', 'value',
]);
// What psCodeOnly leaves where a string literal was. A space would do for every
// rule that only needs the string gone, but ForEach-Object 'Delete' calls the
// Delete method, so the walk has to know an argument stood there.
const PS_STRING_MARK = '\x01';

function psCmdletAllowed(name) {
  if (PS_INERT_CMDLETS.has(name)) return true;
  if (PS_READ_SHAPED_WRITES.has(name)) return false;
  return PS_READ_VERB.test(name);
}

// Did this name actually ask the service for something? Shared by the token
// scan and the command-position walk, so an alias counts for exactly as much
// as the cmdlet it resolves to and no more.
function psIsRetrieval(name) {
  return PS_RETRIEVE_VERB.test(name) && !name.endsWith('-object');
}

// Everything a comment or a string literal says is inert: it is data, never an
// invocation. What is NOT inert is a $( ) subexpression inside a double-quoted
// string or a @" "@ here-string, which really does run, so those come back as
// code wrapped in the parentheses they already are. A comment becomes a space
// and a string becomes PS_STRING_MARK, so the walk can tell that an argument
// stood there. Returns null when the text cannot be scanned to the end - an
// unterminated string, a here-string with no terminator - because unparseable
// means unprovable means a change.
//
// The scan has to end every comment and string exactly where PowerShell does.
// Where it ends one later, whatever runs in between is out of sight: that is how
// "Get-Mailbox a=#b; Remove-Mailbox x" once counted as a read, since in an
// argument the # is an ordinary character. Which characters open a comment or a
// here-string depends on PowerShell's parsing mode, which this does not track, so
// one that stands anywhere but the plain start of a token (TOKEN_START) is not
// guessed at: the text is unreadable and the command a change. The price is a
// ticket for a read spelled oddly, such as $x=@'...'@ with no space.
const TOKEN_START = /[ \t\n;(,]/;
function psCodeOnly(source) {
  const text = source.replace(/\r\n/g, '\n');
  // A bare CR ends a line for PowerShell, and the other control characters are
  // whitespace to one side and not the other. No read-back needs one.
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(text)) return null;
  const n = text.length;
  // The end of the last backtick escape: the character before this position was
  // escaped, so it does not end a token even when it is a space or a newline.
  let escapedTo = -1;
  const atTokenStart = (at) => at === 0 || (at !== escapedTo && TOKEN_START.test(text[at - 1]));
  const stack = [{ kind: 'code', sub: false, depth: 0 }];
  let out = '';
  let i = 0;
  while (i < n) {
    const f = stack[stack.length - 1];
    const c = text[i];
    if (f.kind === 'code') {
      // Only a line continuation (a backtick standing alone at the end of a line)
      // is followed. Elsewhere a backtick escapes the next character in a word
      // but is an ordinary one in a parameter name, so in "-x`; rm x" the ;
      // still ends the command. It also cannot be used to split a cmdlet's name.
      if (c === '`' && !(text[i + 1] === '\n' && atTokenStart(i))) return null;
      // :name is a loop label, in which a quote is an ordinary character.
      if (c === ':' && !/[\w:\]]/.test(text[i - 1] || '') && !/\s/.test(text[i + 1] || ' ')) return null;
      if (c === '`') { out += ' '; i += 2; escapedTo = i; continue; }
      // --% passes the rest of the line on as it stands, quotes included, so no
      // quote after it opens a string.
      if (c === '-' && text.startsWith('--%', i)) return null;
      // ${any text} is a variable name, in which a quote or a # is a character.
      if (c === '$' && text[i + 1] === '{' && !/^\$\{\w+\}/.test(text.slice(i))) return null;
      if (c === '<' && text[i + 1] === '#') {
        if (!atTokenStart(i)) return null;
        const end = text.indexOf('#>', i + 2);
        if (end < 0) return null;
        out += ' '; i = end + 2; continue;
      }
      // # only opens a comment at the start of a token. Treating a # in the
      // middle of one as a comment would hide whatever followed it on the line.
      if (c === '#') {
        if (!atTokenStart(i)) return null;
        const nl = text.indexOf('\n', i);
        out += ' '; i = nl < 0 ? n : nl; continue;
      }
      if (c === '@' && (text[i + 1] === "'" || text[i + 1] === '"')) {
        if (!atTokenStart(i)) return null;
        const quote = text[i + 1];
        const open = /^[ \t]*\n/.exec(text.slice(i + 2));
        if (!open) return null;
        const body = i + 2 + open[0].length;
        // Only a terminator at the very start of a line ends it. An indented one
        // is still text.
        if (quote === "'") {
          const end = /(^|\n)'@/.exec(text.slice(body));
          if (!end) return null;
          out += PS_STRING_MARK; i = body + end.index + end[0].length; continue;
        }
        // The terminator can be the first line of the body, which is an empty
        // here-string; the scan below only looks for it after a newline.
        if (text.startsWith('"@', body)) { out += PS_STRING_MARK; i = body + 2; continue; }
        stack.push({ kind: 'here' });
        out += PS_STRING_MARK; i = body; continue;
      }
      if (c === "'") {
        let j = i + 1;
        for (;;) {
          const q = text.indexOf("'", j);
          if (q < 0) return null;
          if (text[q + 1] === "'") { j = q + 2; continue; }
          j = q + 1; break;
        }
        out += PS_STRING_MARK; i = j; continue;
      }
      if (c === '"') { stack.push({ kind: 'quote' }); out += PS_STRING_MARK; i++; continue; }
      if (c === '(') { f.depth++; out += c; i++; continue; }
      if (c === ')') {
        if (f.sub && f.depth === 0) { stack.pop(); out += ') '; i++; continue; }
        if (f.depth > 0) f.depth--;
        out += c; i++; continue;
      }
      out += c; i++; continue;
    }
    // Inside a double-quoted string or here-string.
    if (c === '`') { i += 2; continue; }
    if (f.kind === 'quote') {
      if (c === '"') {
        if (text[i + 1] === '"') { i += 2; continue; }
        stack.pop(); i++; continue;
      }
    } else if (c === '\n') {
      if (text.startsWith('"@', i + 1)) { stack.pop(); i += 3; continue; }
    }
    if (c === '$' && text[i + 1] === '{' && !/^\$\{[\w:]+\}/.test(text.slice(i))) return null;
    if (c === '$' && text[i + 1] === '(') {
      stack.push({ kind: 'code', sub: true, depth: 0 });
      out += ' ('; i += 2; continue;
    }
    i++;
  }
  // A string still open at the end of the text is a command nobody can read.
  return stack.length === 1 ? out : null;
}

// Is this bare word, standing where a command would, something allowed to run?
function psCommandWordOk(word, code, after, ctx) {
  const lower = word.toLowerCase();
  if (PS_KEYWORDS.has(lower)) return true;
  // An alias, judged by the cmdlet it resolves to rather than by being an
  // alias. Anything not on the closed list falls through and is refused.
  if (readAlias(lower)) return psCmdletAllowed(readAlias(lower));
  // A number or a range is a value, not an invocation. Spelled out rather than
  // "starts with a digit", so 7z.exe is not mistaken for one.
  if (/^\d+(\.\d+)?([eE][-+]?\d+)?([kmgtp]b)?[ld]?$/i.test(word)) return true;
  if (/^\d+\.\.\d+$/.test(word)) return true;
  // A hashtable key: a bare name immediately followed by =.
  if (ctx[ctx.length - 1] === 'hash' && /^[ \t]*=(?!=)/.test(code.slice(after))) return true;
  // A cmdlet, optionally qualified by the module it comes from. Anything with
  // a path, a drive or an extension in it fails this and is refused: that is
  // the clause that stops c:\tools\x.exe and .\run.ps1.
  const parts = word.split('\\');
  let name = null;
  if (parts.length === 1) name = parts[0];
  else if (parts.length === 2 && /^[A-Za-z][\w.]*$/.test(parts[0])) name = parts[1];
  if (!name || !/^[A-Za-z][A-Za-z0-9]*-[A-Za-z][A-Za-z0-9]*$/.test(name)) return false;
  return psCmdletAllowed(name.toLowerCase());
}

// Walk the code and check what stands in every command position. A Verb-Noun
// scan alone cannot see `rm -r c:\x`, `iex $p` or `az group delete`, none of
// which contains a cmdlet token at all.
//
// Returns { ok, retrieves }. `retrieves` is here because an alias is the one
// way a command can read the tenant without a Verb-Noun token in it at all -
// `gci c:\temp | select Name` has none - so the walk is what sees it, and it
// counts only in a command position, where the alias is actually invoked.
//
// The walk also knows which command each argument belongs to, because a
// cmdlet in PS_BLOCK_RUNNERS runs what it is handed. A literal { } block is
// walked like any other code, so it is allowed; a variable, a parenthesised
// expression or (for ForEach-Object) a bare or quoted word is refused, because
// what it runs - a block built elsewhere, or a method called by name, as in
// ForEach-Object Delete - is not in the text at all. $true, $false and $null
// are values and nothing else. The price is that Select-Object -First $n now
// needs a ticket, which is the safe way round.
function psCommandsOk(code) {
  const REFUSED = { ok: false, retrieves: false };
  const isName = (c) => /[A-Za-z0-9_]/.test(c);
  const ctx = [];
  // The block-running command whose arguments are being read at each depth:
  // undefined before a command starts, null for any other command. A hashtable
  // belongs to the command it is an argument of, so @{e=$sb} handed to
  // Select-Object is judged as Select-Object's argument.
  const runners = [undefined];
  const runner = () => {
    for (let k = ctx.length; ; k--) {
      if (runners[k] !== undefined) return runners[k];
      if (k === 0 || ctx[k - 1] !== 'hash') return null;
    }
  };
  const open = (kind) => { ctx.push(kind); runners[ctx.length] = undefined; };
  const close = () => { runners.length = ctx.length; ctx.pop(); };
  // A variable or an expression handed to a block runner. Where-Object in its
  // simplified form binds it as a value to compare against, never as a block.
  const handsOver = () => {
    const r = runner();
    return !!r && !(r.kind === 'where' && r.compares);
  };
  let expect = true;
  let afterPipe = false;
  let retrieves = false;
  let i = 0;
  const n = code.length;
  while (i < n) {
    const c = code[i];
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    const piped = afterPipe;
    afterPipe = false;
    if (c === '\n' || c === ';' || c === '|') {
      runners[ctx.length] = undefined;
      afterPipe = c === '|';
      expect = true; i++; continue;
    }
    if (c === PS_STRING_MARK) {
      // A quoted word handed to ForEach-Object is a method name it will call.
      const r = runner();
      if (r && r.kind === 'foreach') return REFUSED;
      i++; continue;
    }
    if (c === '@' && code[i + 1] === '{') { open('hash'); expect = true; i += 2; continue; }
    if (c === '{') { open('block'); expect = true; i++; continue; }
    if (c === '}') {
      close();
      // Back among the arguments of the command the block was handed to, so
      // what follows is another argument, not a new command.
      expect = !runner(); i++; continue;
    }
    if (c === '(') {
      if (handsOver()) return REFUSED;
      open('paren'); expect = true; i++; continue;
    }
    if (c === ')') { close(); expect = true; i++; continue; }
    if (c === '=') { expect = true; i++; continue; }
    // A type literal or an index, never the start of a command.
    if (c === '[' || c === ']') { expect = false; i++; continue; }
    if (c === '$') {
      i++;
      let name;
      if (code[i] === '{') {
        const end = code.indexOf('}', i);
        if (end < 0) return REFUSED;
        // ${c:\x.txt} = 'data' writes a file. Only a plain name is allowed.
        name = code.slice(i + 1, end);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return REFUSED;
        i = end + 1;
      } else {
        const start = i;
        while (i < n && (isName(code[i]) || code[i] === ':')) i++;
        name = code.slice(start, i);
        // $env:Path = ..., $function:x = ..., $alias:rm = ... all write
        // through a provider from what looks like a plain assignment. A
        // read-back never needs to assign to a qualified name at all.
        if (name.includes(':') && /^[ \t]*=(?!=)/.test(code.slice(i))) return REFUSED;
      }
      if (!/^(true|false|null)$/i.test(name) && handsOver()) return REFUSED;
      expect = false; continue;
    }
    if (c === '.') {
      // A property or a method on the result of something. Dot-sourcing is
      // refused before this runs; .\run.ps1 in a command position is refused
      // here, because what follows the dot is not a name.
      if (expect && !/[A-Za-z_]/.test(code[i + 1] || '')) return REFUSED;
      i++;
      while (i < n && isName(code[i])) i++;
      expect = false; continue;
    }
    if (c === '-') {
      i++;
      const start = i;
      while (i < n && isName(code[i])) i++;
      const r = runner();
      if (r && r.kind === 'where' && PS_WHERE_COMPARISON.has(code.slice(start, i).toLowerCase())) r.compares = true;
      expect = false; continue;
    }
    if (/[A-Za-z0-9_\\]/.test(c)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_.\\:-]/.test(code[i])) i++;
      const word = code.slice(start, i);
      const lower = word.toLowerCase();
      if (expect) {
        if (!psCommandWordOk(word, code, i, ctx)) return REFUSED;
        const alias = readAlias(lower);
        if (alias && psIsRetrieval(alias)) retrieves = true;
        // After a pipe, foreach is the ForEach-Object alias; at the start of a
        // statement it is the loop keyword.
        const keyword = PS_KEYWORDS.has(lower) && !(piped && lower === 'foreach');
        const isKey = ctx[ctx.length - 1] === 'hash' && /^[ \t]*=(?!=)/.test(code.slice(i));
        if (!isKey) {
          const base = lower.split('\\').pop();
          const kind = keyword ? null : PS_BLOCK_RUNNERS.get(readAlias(base) || base);
          runners[ctx.length] = kind ? { kind, compares: false } : null;
        }
        expect = keyword;
        continue;
      }
      // A bare word handed to ForEach-Object is a method it will call by name.
      // A number is a value (-ThrottleLimit 5).
      const r = runner();
      if (r && r.kind === 'foreach' && !/^\d+$/.test(word)) return REFUSED;
      expect = PS_KEYWORDS.has(lower);
      continue;
    }
    // % and ? standing where a command goes are the ForEach-Object and
    // Where-Object aliases, so what follows them is their argument.
    if ((c === '%' || c === '?') && expect) {
      runners[ctx.length] = { kind: c === '%' ? 'foreach' : 'where', compares: false };
      expect = false; i++; continue;
    }
    // , ! + * / % ? : and the rest are operators. What a literal script block
    // handed to % or ? CONTAINS is still walked like any other block.
    i++;
  }
  return { ok: true, retrieves };
}

// Casting text to a type runs that type's constructor: [System.IO.StreamWriter]'x'
// empties the file x with no cmdlet and no method in sight. So only these plain
// value types may be named, written [int] or [string[]]; any other bracketed name,
// an attribute or a generic type included, is refused. -as takes its type from a
// string or a variable too, so it must be followed by one of these in brackets.
const PS_VALUE_TYPES = new Set(['string', 'char', 'bool', 'switch', 'byte', 'int', 'int32', 'int64', 'long',
  'uint32', 'uint64', 'double', 'single', 'float', 'decimal', 'datetime', 'timespan', 'guid', 'version',
  'array', 'hashtable', 'ordered', 'pscustomobject', 'psobject', 'object', 'void',
  'system.string', 'system.int32', 'system.int64', 'system.boolean', 'system.datetime', 'system.guid']);
function psTypesOk(code) {
  for (const m of code.matchAll(/\[\s*([A-Za-z_][^\s[\](),]*)\s*(?:\[\s*\]\s*)?(\]?)/g)) {
    if (!m[2] || !PS_VALUE_TYPES.has(m[1].toLowerCase())) return false;
  }
  return !/-as\b(?!\s*\[\s*[A-Za-z_])/i.test(code);
}

// platform is where the PowerShell session runs (the bridge's pwsh runs on
// this computer), for the aliases above that are programs off Windows.
function psIsReadOnly(command, { platform = process.platform } = {}) {
  const was = nativeHere;
  nativeHere = platform === 'win32' ? NO_NATIVE : UNIX_NATIVE;
  try {
    return psIsReadOnlyHere(command);
  } finally {
    nativeHere = was;
  }
}

function psIsReadOnlyHere(command) {
  const raw = String(command || '').trim();
  if (!raw) return false;
  // The bridge hands PowerShell real UTF-8 (src/powershell.js), and PowerShell's
  // tokenizer reads the typographic quotes as quotes: U+2018 to U+201B open and
  // close a single-quoted string, U+201C to U+201E a double-quoted one. The
  // scan below knows only the ASCII pair, so in 'a<U+2019>; Set-Mailbox x the
  // string ends, for PowerShell, well before where the scan thinks, and the
  // Set-Mailbox runs unseen. A read-back never needs them, so any command that
  // holds one is a change.
  if (/[\u2018-\u201e]/.test(raw)) return false;
  // The scan uses this control character to mark where a string stood, so one
  // already in the text would be read as a string that is not there.
  if (raw.includes(PS_STRING_MARK)) return false;
  let code = psCodeOnly(raw);
  if (code === null) return false;
  // Outside a string or a comment, a read-back is ASCII. Past it, JavaScript
  // and PowerShell disagree about which characters are whitespace - U+FEFF is
  // whitespace to a \s and not to PowerShell, U+0085 the other way round - and
  // that decides whether a # opens a comment, so each side can read a
  // different command out of the same text. Inside a string or a comment the
  // characters are data, and an accented name there is still a read.
  if (/[^\x00-\x7f]/.test(code)) return false;
  // && and || chain pipelines in PowerShell 7. They are separators, not the
  // call operator, so they are turned into one before & is refused outright.
  code = code.replace(/&&/g, ' ; ').replace(/\|\|/g, ' ; ');
  // Redirection to $null DISCARDS the output - it writes nothing, and 2>$null
  // on a read-back is routine. Any stream number and the *> form, but the
  // target has to be exactly $null: every other target is a file, and the
  // refusal below still catches it because nothing was stripped. A stream
  // number has to be a single digit standing on its own, so 12>$null is not
  // stripped and is therefore refused, which is the safe way round.
  code = code.replace(/(?<![\w.])([1-6]|\*)?>>?[ \t]*\$null\b/gi, ' ');
  // The walk needs to see where a string stood; every other rule here only
  // needs it gone.
  const marked = code;
  code = code.split(PS_STRING_MARK).join(' ');
  // A member named at run time - $_.'Delete'() or $_.$m() - calls a method
  // the method scan below never sees a name for. The lookbehind keeps a range
  // such as 1..$n, which is not a member at all.
  if (new RegExp('(?<!\\.)\\.[$' + PS_STRING_MARK + ']').test(marked)) return false;
  // The engine's own invocation surface: $ExecutionContext.InvokeCommand turns
  // any string into a block that runs, and $Host can end or drive the session.
  // A read-back needs neither.
  if (/\$\{?(?:executioncontext|host)\b/i.test(code)) return false;
  // Ways out of everything the token rules below describe.
  if (/[<>]/.test(code)) return false;                        // > >> 2> to a FILE
  if (/&/.test(code)) return false;                           // the call operator
  if (/::/.test(code)) return false;                          // a .NET static call
  if (/(^|[\s;{}()|=,])\.(\s|$)/.test(code)) return false;    // dot-sourcing
  if (/\.\s*[A-Za-z_]\w*\s*[-+*/%]?=(?!=)/.test(code)) return false; // property assignment
  // A script block can also arrive as a VARIABLE, and then nothing in the text
  // says what it runs: ForEach-Object $sb, Where-Object -FilterScript $sb,
  // $list.ForEach($sb), | % $sb. Whatever is in $sb was classified when it was
  // written down, but not here, where it is handed to something that will run
  // it - so this is unprovable and therefore a change.
  if (/(?:foreach-object|where-object|measure-command|foreach|where)\s+(?:-[A-Za-z]+\s+)?\$/i.test(code)) return false;
  if (/[%?]\s*\$/.test(code)) return false;
  if (/\.\s*(?:foreach|where)\s*\(\s*\$/i.test(code)) return false;
  // The .ForEach and .Where methods run a LITERAL block safely, since the walk
  // reads what is in it. Anything else - .ForEach('Delete'), which calls
  // Delete on every item, or .ForEach(($sb)) - runs what the text does not say.
  if (/\.\s*(?:foreach|where)\s*\((?!\s*\{)/i.test(code)) return false;
  const call = /\.\s*([A-Za-z_]\w*)\s*\(/g;
  let m = call.exec(code);
  while (m) {
    if (PS_MUTATING_METHOD.test(m[1])) return false;
    m = call.exec(code);
  }
  // Every Verb-Noun token, wherever in the command it sits - an argument, an
  // assignment, a script block, a subexpression. The lookbehind stops a noun
  // being read as a verb halfway through a longer hyphenated word. A verb is
  // letters only, which is true of every approved PowerShell verb and is what
  // keeps a bare GUID argument from reading as a cmdlet; a hyphenated name
  // with digits in its verb is still refused when it stands where a command
  // goes, which is the only place it could run.
  const cmdlet = /(?<![\w-])([A-Za-z]+-[A-Za-z][A-Za-z0-9]*)/g;
  let retrieves = false;
  let t = cmdlet.exec(code);
  while (t) {
    const name = t[1].toLowerCase();
    if (!psCmdletAllowed(name)) return false;
    if (psIsRetrieval(name)) retrieves = true;
    t = cmdlet.exec(code);
  }
  if (!psTypesOk(code)) return false;
  const walk = psCommandsOk(marked);
  if (!walk.ok) return false;
  // Something has to have been RETRIEVED, by a cmdlet or by an alias standing
  // where a command goes. This is also how a command with no cmdlet in it at
  // all fails - a bare string, a script path, an alias that is not on the list.
  return retrieves || walk.retrieves;
}

// A sign-in that ps_run cannot complete. The session is a hidden
// -NonInteractive pwsh, and the only credentials it holds are the tokens
// ps_connect_exchange and ps_connect_graph put there. Any other Connect-*
// either waits for a prompt nobody can see until the 180 second timeout, which
// resets the session and drops the Exchange and Graph connections with it, or
// raises a system account picker that is not tied to this profile, where the
// wrong client's account is one click away. So these are refused before they
// reach pwsh, with the path that does work. Several playbooks were written
// naming these cmdlets, and the refusal is what keeps a playbook from walking
// the agent into one. Returns the refusal text, or null for anything else.
const PS_NO_CONNECT = [
  [/\bConnect-IPPSSession\b/i, 'Security and Compliance PowerShell (Connect-IPPSSession) is not available in Microsoft Dev Console: there is no profile-bound connection for it, and an interactive sign-in cannot complete in this shell. Use the Microsoft Purview portal through portal automation, or graph_read where Graph covers the setting.'],
  [/\bConnect-(SPOService|PnPOnline)\b/i, 'SharePoint Online PowerShell (Connect-SPOService, Connect-PnPOnline) is not available in Microsoft Dev Console: there is no profile-bound connection for it, and an interactive sign-in cannot complete in this shell. Use graph_read (/admin/sharepoint/settings, /sites) or the SharePoint admin center through portal automation.'],
  [/\bConnect-MicrosoftTeams\b/i, 'Teams PowerShell (Connect-MicrosoftTeams) is not available in Microsoft Dev Console: there is no profile-bound connection for it, and an interactive sign-in cannot complete in this shell. Use graph_read where Graph covers the setting, or the Teams admin center through portal automation.'],
  [/\bConnect-AzAccount\b/i, 'Az PowerShell (Connect-AzAccount) is not authenticated in Microsoft Dev Console and cannot sign in from this shell. Use azure_read and azure_write for Azure Resource Manager.'],
];
function psInteractiveConnect(command) {
  const raw = String(command || '');
  // Comments and quoted text are data, so a command that only mentions one of
  // these is not refused. Text that cannot be scanned is matched as written,
  // which refuses too much rather than too little.
  const code = psCodeOnly(raw) ?? raw;
  for (const [re, text] of PS_NO_CONNECT) if (re.test(code)) return text;
  if (/\bConnect-ExchangeOnline\b/i.test(code) && !/-AccessToken\b/i.test(code)) {
    return 'Connect-ExchangeOnline cannot sign in from this shell. Call ps_connect_exchange instead: it connects this profile with a token from the signed-in session and the right cloud environment, then run the Exchange cmdlets with ps_run.';
  }
  if (/\bConnect-MgGraph\b/i.test(code) && !/-AccessToken\b/i.test(code)) {
    return 'Connect-MgGraph cannot sign in from this shell. Call ps_connect_graph instead: it connects this profile with a token from the signed-in session, then run Invoke-MgGraphRequest or the Mg cmdlets with ps_run.';
  }
  return null;
}

module.exports = { psIsReadOnly, psInteractiveConnect };
