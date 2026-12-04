// Compliance evidence capture.
//
// The gov work (CMMC, IL5, NIST 800-53) is assessed against control ids, and an
// assessor asks the same question about every control: show me it was true, on a
// date, with something better than an assertion. Today that evidence is gathered
// by hand at report time, months after the work, from a tenant that has moved on.
//
// This records it at the moment the agent establishes it. One file per record,
// derived listings, no mutable index: the same shape as the ticket repo, and for
// the same reason. An agent capturing evidence in one profile and another
// capturing in a second must never contend, and a half-written index must never
// be able to lose records that are already on disk.
'use strict';
const fs = require('fs');
const path = require('path');

const DIR = 'evidence';
// Framework and control both become path segments, so they are restricted to
// what can only ever be one segment. This is the same hardening as the ticket
// id check: nothing today passes a hostile value, and the filesystem is not the
// place to find out that changed.
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// A Graph response can be large and can carry more of a tenant's directory than
// belongs in a client deliverable. Evidence is proof of a control's state, not a
// data export, so captured payloads are capped.
const MAX_DATA = 24000;
// How much of the per-control listing the review text keeps. The totals and
// gap lists after it are never clipped, however much evidence piles up.
const REVIEW_MAX = 6000;

function evidenceDir(workspace) {
  return path.join(workspace, DIR);
}

function safeSegment(value, what) {
  const s = String(value == null ? '' : value).trim();
  if (!SEGMENT_RE.test(s)) {
    throw new Error(`Refusing to write evidence: "${s}" is not a usable ${what}. Use letters, digits, dot, dash or underscore.`);
  }
  return s;
}

function slug(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
    .slice(0, 48) || 'record';
}

function clip(value) {
  if (value === undefined || value === null) return null;
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  if (text.length <= MAX_DATA) return text;
  return text.slice(0, MAX_DATA) + `\n...[truncated ${text.length - MAX_DATA} chars. Evidence records the control's state, not a full data export.]`;
}

// What an artifact's own sidecar says about how it was made.
//
// A screenshot written by the portal capture path gets a "<file>.json" beside
// it recording the url and title the browser actually reported, and whether the
// capture satisfied the assertion the agent made before taking it. Reading it
// here is what stops an evidence record asserting a page it never landed on:
// the agent supplies the claim, the capture path supplies the proof, and the
// two are recorded separately so an assessor can see which is which.
//
// An artifact with no sidecar is not a failure. It is a file from somewhere
// else - a PDF, an export, a screenshot taken by hand - and it is recorded as
// unverifiable rather than as verified or as broken.
function provenanceFor(artifact) {
  try {
    const p = JSON.parse(fs.readFileSync(artifact + '.json', 'utf8'));
    if (!p || typeof p !== 'object') return null;
    return {
      url: String(p.url || ''),
      title: String(p.title || ''),
      captured: String(p.captured || ''),
      expected: Array.isArray(p.expected) ? p.expected.map(String) : [],
      checked: !!p.checked,
      verified: !!p.verified,
      problems: Array.isArray(p.problems) ? p.problems.map(String) : [],
    };
  } catch {
    return null;
  }
}

// Record one piece of evidence. `source` is how it was established (a Graph
// call, a cmdlet, a portal screenshot) and is the part an assessor actually
// leans on, so it is required rather than optional.
function capture(workspace, { framework, control, summary, source, data, artifacts = [], tenant = '', cloud = '', now } = {}) {
  if (!workspace) throw new Error('Refusing to write evidence: this profile has no workspace.');
  const fw = safeSegment(framework, 'framework');
  const ctl = safeSegment(control, 'control id');
  const text = String(summary || '').trim();
  if (!text) throw new Error('Refusing to write evidence with no summary: a record nobody can read proves nothing.');
  const src = String(source || '').trim();
  if (!src) throw new Error('Refusing to write evidence with no source: how it was established is the part that makes it evidence.');

  // Artifacts are resolved against the workspace, because that is the agent's
  // cwd and a relative path it gives means a file there. This runs in the main
  // process, whose cwd is somewhere else, so an unresolved relative path would
  // miss the sidecar: a wrong-page capture would slip past the refusal below
  // and a good one would be filed as unverified, under a path nobody can open.
  // An absolute path is left as it is.
  const artifactList = (Array.isArray(artifacts) ? artifacts : [artifacts])
    .filter(Boolean)
    .map((a) => path.resolve(workspace, String(a)));
  // A path to nothing is refused before anything is written. It is a typo or a
  // shortened path, and filing it would put an exhibit in the pack that does
  // not exist, found by an assessor rather than by the agent that can fix it.
  const absent = artifactList.filter((a) => !fs.existsSync(a));
  if (absent.length) {
    throw new Error(
      `Refusing to record evidence: ${absent.length === 1 ? 'an attached artifact does' : 'attached artifacts do'} not exist: ${absent.join(', ')}. ` +
      'Attach the exact path portal_screenshot returned, or the full path of the exported file.'
    );
  }
  const stamp = (now || new Date()).toISOString();
  const dir = path.join(evidenceDir(workspace), fw, ctl);
  const base = stamp.replace(/[:.]/g, '-') + '-' + slug(text);
  const file = path.join(dir, base + '.json');
  const provenance = artifactList.map((a) => ({ artifact: a, ...(provenanceFor(a) || { missing: true }) }));
  // Three states, not two. A record with no artifacts rests on its `source`
  // alone and has no screenshot to verify, which is different from one whose
  // screenshot could not be checked. Collapsing those into a boolean is how a
  // coverage report ends up quietly counting unverifiable evidence as sound.
  // An artifact whose own capture record says it is of the wrong page is not
  // evidence of anything. Refused rather than flagged, because a flag is read
  // at report time, months later, by which point the tenant has moved on and
  // the screenshot cannot be retaken. Refusing puts the correction in front of
  // the agent while it is still standing at the page.
  //
  // Only a FAILED assertion is refused. An artifact with no provenance at all
  // is a file from somewhere else - an export, a PDF, a screenshot taken by
  // hand - and that is unverifiable, not wrong.
  const wrong = provenance.filter((p) => p.checked && p.verified === false);
  if (wrong.length) {
    const detail = wrong
      .map((p) => `${path.basename(p.artifact)} (${(p.problems || []).join('; ') || 'assertion failed'}; it landed on "${p.title || p.url}")`)
      .join(', ');
    throw new Error(
      `Refusing to record evidence: ${wrong.length === 1 ? 'an attached screenshot is' : 'attached screenshots are'} not of the page it was supposed to show. ${detail}. ` +
      'Navigate to the correct page, capture it again with the same expect, and record that instead.'
    );
  }
  const verified = !artifactList.length
    ? null
    : provenance.every((p) => p.verified === true);
  const record = {
    framework: fw,
    control: ctl,
    summary: text,
    source: src,
    captured: stamp,
    tenant: String(tenant || ''),
    cloud: String(cloud || ''),
    data: clip(data),
    artifacts: artifactList,
    verified,
    provenance,
  };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(record, null, 2) + '\n');
  return { ...record, file };
}

// The reply to a capture. It states the verification state at the one moment
// the agent can still act on it: an unverified exhibit found at report time
// cannot be retaken, one found now can.
function captureNote(rec) {
  const head = `Recorded evidence for ${rec.framework} ${rec.control} at ${rec.captured}`;
  if (rec.verified === true) return `${head}. Verified: every attached screenshot passed its capture assertion.`;
  if (rec.verified === null) return `${head}. It rests on its source alone; no artifact was attached.`;
  const weak = (rec.provenance || [])
    .filter((p) => p.verified !== true)
    .map((p) => `${path.basename(p.artifact)} (${p.missing ? 'no capture record' : !p.checked ? 'captured with no expect assertion' : 'not verified'})`);
  return `${head}, but the record is UNVERIFIED: ${weak.join(', ')}. ` +
    'If this control needs a verified exhibit, recapture the page with portal_screenshot and an expect, and record that.';
}

// Every record on disk, newest first. Derived by scanning rather than read from
// an index, so a record that exists is always found.
function list(workspace, { framework, control } = {}) {
  if (!workspace) return [];
  const root = evidenceDir(workspace);
  const out = [];
  let frameworks = [];
  try {
    frameworks = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  for (const fw of frameworks) {
    if (framework && fw !== framework) continue;
    let controls = [];
    try {
      controls = fs.readdirSync(path.join(root, fw), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      continue;
    }
    for (const ctl of controls) {
      if (control && ctl !== control) continue;
      let files = [];
      try {
        files = fs.readdirSync(path.join(root, fw, ctl)).filter((f) => f.endsWith('.json'));
      } catch {
        continue;
      }
      for (const f of files) {
        const file = path.join(root, fw, ctl, f);
        try {
          const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
          out.push({ ...rec, file });
        } catch {
          // A corrupt record must not hide the good ones next to it.
        }
      }
    }
  }
  return out.sort((a, b) => String(b.captured).localeCompare(String(a.captured)));
}

// What a report needs: which controls have evidence, how fresh it is, and which
// of the controls in scope have none. The last part is the useful half, because
// a coverage report that only lists what exists reads as complete.
function coverage(workspace, { framework, controls = [] } = {}) {
  const records = list(workspace, { framework });
  const byControl = new Map();
  for (const r of records) {
    if (!byControl.has(r.control)) byControl.set(r.control, []);
    byControl.get(r.control).push(r);
  }
  const covered = [];
  for (const [control, recs] of byControl.entries()) {
    covered.push({
      control,
      count: recs.length,
      latest: recs[0].captured,
      summary: recs[0].summary,
      // A control whose only evidence is an unchecked screenshot is not covered
      // in the way a coverage report implies. Surfacing it per control is the
      // point: an assessor pack that silently mixes verified and unverified
      // records is worse than one that is honestly short.
      unverified: recs.filter((r) => r.verified === false).length,
    });
  }
  covered.sort((a, b) => a.control.localeCompare(b.control));
  const missing = controls.filter((c) => !byControl.has(c)).sort();
  return {
    framework: framework || null,
    covered,
    missing,
    total: records.length,
    unverified: records.filter((r) => r.verified === false).length,
  };
}

// The review text for coverage(). Each control line says how many of its
// records are unverified, and after the clipped listing come the lines that
// must survive any amount of evidence: controls with nothing at all, and the
// unverified total with the controls that rest on nothing else. A report that
// read those controls as evidenced would be the pack that silently mixes
// verified and unverified records that coverage() exists to prevent.
function formatCoverage(cov, max = REVIEW_MAX) {
  const lines = cov.covered.map((c) => {
    const flag = !c.unverified ? '' : c.unverified === c.count ? `, all ${c.unverified} unverified` : `, ${c.unverified} unverified`;
    return `${c.control}: ${c.count} record(s)${flag}, latest ${c.latest} - ${c.summary}`;
  });
  let body = lines.join('\n');
  if (body.length > max) body = body.slice(0, max) + `\n...[truncated ${body.length - max} chars]`;
  let tail = '';
  if (cov.missing.length) tail += `\n\nNO evidence yet for: ${cov.missing.join(', ')}`;
  if (cov.unverified > 0) {
    tail += `\n\n${cov.unverified} record(s) are unverified (an artifact with no capture record, or a screenshot taken with no expect assertion). Do not present a control resting only on them as evidenced.`;
    const only = cov.covered.filter((c) => c.unverified > 0 && c.unverified === c.count).map((c) => c.control);
    if (only.length) tail += `\nControls that rest only on unverified evidence: ${only.join(', ')}`;
  }
  return (body || 'No evidence captured yet.') + tail;
}

module.exports = { DIR, MAX_DATA, evidenceDir, capture, captureNote, list, coverage, formatCoverage };
