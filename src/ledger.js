// Tenant state ledger: a per-tenant, high-level source of truth kept in the
// profile workspace as tenant-state.md.
//
// It records STRUCTURE and POSTURE (what groups exist and why, how data flows,
// what protections are in place, which features are licensed), never per-object
// mutations. "Finance-Admins grants privileged access to the finance app" is
// ledger material; "bob@contoso was added to Finance-Admins" is not.
//
// The skeleton is seeded so every tenant's ledger has the SAME sections. Before
// this the file only appeared once an agent happened to write one, so eight of
// nine tenants had none and the ones that existed had whatever shape that run
// invented, which made them impossible to compare or to consume reliably.
'use strict';
const fs = require('fs');
const { diag } = require('./diag-log');
const path = require('path');
const { localDate } = require('./local-date');

const LEDGER_FILE = 'tenant-state.md';

// The canonical sections. Documentation playbooks read these by name, so adding
// or renaming one is a contract change: update the docs playbooks with it.
const SECTIONS = [
  ['Identity', 'Domains, admin model, break-glass arrangement, privileged access approach (PIM, group-governed or direct).'],
  ['Groups', 'Security and role-assignable groups and WHAT EACH ONE IS FOR. Never record individual membership.'],
  ['Licensing', 'Subscriptions and license types in the tenant, and what they unlock (P1/P2, E5, Defender, Sentinel).'],
  ['Azure estate', 'Management group hierarchy, subscriptions and their purpose, landing zone placement.'],
  ['Network', 'Topology (hub-spoke or vWAN), address plan at a high level, egress path, private DNS, connectivity to on-premises.'],
  ['Workloads and data flows', 'What runs where, what data it holds, its classification, and how data moves between systems.'],
  ['Security posture', 'Protections actually in place: Conditional Access shape, Defender products, policy guardrails, protected actions.'],
  ['Logging and monitoring', 'Where logs land (workspace names and regions), retention, what is connected to Sentinel, alerting.'],
  ['Compliance program', 'Frameworks in scope (CMMC, NIST, FedRAMP, IL level), current posture, and known gaps.'],
  ['Backup and resilience', 'What is backed up, where, RTO/RPO commitments, DR approach.'],
  ['Constraints and notes', 'Cloud-specific limits (GCC High feature gaps), deliberate exceptions, and anything a future engineer must not undo.'],
  ['Change history', 'Dated one-line entries for significant POSTURE changes only, newest first.'],
];

function skeleton({ name = '', tenant = '', cloud = '', date } = {}) {
  const today = date || localDate();
  const head =
    `# ${name || tenant || 'Tenant'} state\n\n` +
    `High-level source of truth for this tenant. Structure and posture only:\n` +
    `what exists, what it is for, how it is protected. Never per-object changes.\n\n` +
    `- Tenant: ${tenant || '(unknown)'}\n` +
    `- Cloud: ${cloud || '(unknown)'}\n` +
    `- Last updated: ${today}\n\n` +
    `Update this file after any implementation or configuration change, and\n` +
    `verify a claim live before relying on it in a client document.\n`;
  const body = SECTIONS.map(([title, hint]) => `\n## ${title}\n\n_${hint}_\n\n(not yet documented)\n`).join('');
  return head + body;
}

// Create the ledger with its skeleton if it is not already there. Never touches
// an existing file: the agent's accumulated knowledge outranks the template.
function ensure(workspace, meta = {}) {
  if (!workspace) return { path: null, created: false };
  const file = path.join(workspace, LEDGER_FILE);
  try {
    if (fs.existsSync(file)) return { path: file, created: false };
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(file, skeleton(meta));
    return { path: file, created: true };
  } catch (err) {
    diag('ledger seed failed:', err.message);
    return { path: file, created: false, error: err.message };
  }
}

function read(workspace) {
  if (!workspace) return null;
  try {
    return fs.readFileSync(path.join(workspace, LEDGER_FILE), 'utf8');
  } catch {
    return null;
  }
}

// Section titles an agent is expected to keep. Exported so tests and the
// documentation playbooks stay in step with the skeleton.
function sectionTitles() {
  return SECTIONS.map(([t]) => t);
}

// A short summary of the ledger for the agent's system prompt. Doctrine tells
// the agent to read this file, which means it depends on the agent choosing to,
// and it often does not until the third turn. A digest makes every first
// response informed instead.
//
// It is deliberately NOT the file: the point is to say what is known and what
// is missing, cheaply enough to sit in every prompt. The full read stays a tool
// call for when the agent needs the detail.
function digest(workspace, { recentChanges = 3 } = {}) {
  const raw = read(workspace);
  if (!raw) return null;
  // Agents and operators edit this file on Windows, and a PowerShell rewrite
  // such as Get-Content piped to Set-Content leaves it CRLF. Every line test
  // below expects a bare newline, so a CRLF file would read as all gaps.
  const text = raw.replace(/\r\n?/g, '\n');
  const titles = sectionTitles();
  const canonical = new Map(titles.map((t) => [t.toLowerCase(), t]));
  // Every "## " heading once, compared lowercased and trimmed. The same list
  // decides both what is canonical and what is extra, so a near-canonical
  // heading ("## Security Posture", "## Groups ") counts as its section rather
  // than landing in neither bucket and reading as a gap.
  const headings = [...text.matchAll(/^##[ \t]+(.+?)[ \t]*$/gm)]
    .map((m) => ({ index: m.index, title: m[1].trim() }));
  // Split on the canonical headings rather than any "## ", so a heading an
  // agent invented inside a section does not fragment it. The first heading
  // for each canonical title wins, and its body runs to the next canonical
  // heading in file order.
  const starts = [];
  for (const h of headings) {
    const t = canonical.get(h.title.toLowerCase());
    if (t && !starts.some((s) => s.title === t)) starts.push({ index: h.index, title: t });
  }
  const bodies = new Map();
  starts.forEach((s, i) => {
    const end = i + 1 < starts.length ? starts[i + 1].index : text.length;
    bodies.set(s.title, text.slice(s.index, end));
  });
  const documented = [];
  const missing = [];
  for (const t of titles) {
    const body = bodies.get(t);
    // A canonical section that is ABSENT is missing, not skipped. Skipping it
    // reported "no gaps" for a ledger that had drifted off the skeleton
    // entirely: one real file carried eight hand-written headings and one
    // canonical one, and the digest told the agent everything was documented
    // and there was nothing to fill in. An absent section is the strongest
    // form of gap there is.
    if (body === undefined) {
      missing.push(t);
      continue;
    }
    // The skeleton leaves an italic hint line under each heading; that is not
    // content. A section is documented once something other than the hint and
    // the placeholder is there.
    const meat = body
      .split('\n')
      .filter((l) => {
        const s = l.trim();
        if (!s) return false;
        if (s.startsWith('#')) return false; // the heading itself, and any the agent added
        if (/^_.*_$/.test(s)) return false; // the skeleton's italic hint
        return s !== '(not yet documented)';
      })
      .join(' ')
      .trim();
    (meat ? documented : missing).push(t);
  }
  const changes = [];
  const hist = bodies.get('Change history');
  if (hist) {
    for (const line of hist.split('\n')) {
      const l = line.trim();
      if (l.startsWith('- ') && l !== '- (none yet)') changes.push(l.slice(2).trim());
      if (changes.length >= recentChanges) break;
    }
  }
  // Headings the file carries that are not canonical. A ledger written freehand
  // still holds real knowledge, and reporting only the canonical view would
  // describe it as almost empty when it is not.
  const extra = headings
    .map((h) => h.title)
    .filter((h) => !canonical.has(h.toLowerCase()));
  return { documented, missing, changes, extra };
}

module.exports = { LEDGER_FILE, skeleton, ensure, read, sectionTitles, digest };
