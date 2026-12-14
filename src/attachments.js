// Per-message attachments: a pasted screenshot, or a file picked from anywhere
// on disk.
//
// Everything attached is COPIED into <workspace>/attachments/ first. That single
// rule buys three things: the file lands inside the profile's roots so the
// existing fs tools and Files panel can reach it without widening the security
// boundary, it survives the turn (a pasted screenshot can be embedded into a
// document later), and the agent gets a real path it can Read.
//
// Images are additionally sent inline as image content blocks, so the model sees
// a screenshot immediately instead of spending a tool call opening it.
'use strict';
const fs = require('fs');
const { diag } = require('./diag-log');
const path = require('path');

const DIR = 'attachments';
// Formats the Anthropic Messages API accepts as image blocks.
const INLINE_IMAGE = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
// Sending a very large image wastes context for no benefit; the copy on disk
// stays full quality and the agent can always Read it.
const MAX_INLINE_BYTES = 3.5 * 1024 * 1024;

function safeName(name) {
  const base = path.basename(String(name || 'file')).replace(/[^\w.\- ]+/g, '_').trim();
  return base || 'file';
}

// Never overwrite: a second screenshot pasted in the same second still lands.
function uniquePath(dir, name) {
  const ext = path.extname(name);
  const stem = path.basename(name, ext);
  let candidate = path.join(dir, name);
  let n = 2;
  while (fs.existsSync(candidate)) candidate = path.join(dir, `${stem}-${n++}${ext}`);
  return candidate;
}

// items: [{ path }] for a picked file, or [{ name, base64 }] for a paste.
// Returns [{ name, path, mime, inline }] for what actually landed. The array
// also carries `failed`: the names of the items that did not land. A file that
// silently went missing meant the message went out without it and neither the
// operator nor the agent knew; promptNote now names them so the agent can say.
function ingest(workspace, items = []) {
  const out = [];
  out.failed = [];
  if (!workspace) return out;
  const dir = path.join(workspace, DIR);
  for (const it of items) {
    if (!it) continue;
    let dest = null;
    try {
      fs.mkdirSync(dir, { recursive: true });
      if (it.base64) {
        dest = uniquePath(dir, safeName(it.name || 'pasted.png'));
        fs.writeFileSync(dest, Buffer.from(it.base64, 'base64'));
      } else if (it.path && fs.existsSync(it.path)) {
        const st = fs.statSync(it.path);
        if (st.isDirectory()) continue; // a folder belongs in context dirs, not here
        dest = uniquePath(dir, safeName(path.basename(it.path)));
        fs.copyFileSync(it.path, dest);
      } else {
        if (it.path) out.failed.push(safeName(path.basename(it.path)) + ' (no longer there)');
        continue;
      }
      const ext = path.extname(dest).toLowerCase();
      const mime = INLINE_IMAGE[ext] || null;
      const size = fs.statSync(dest).size;
      out.push({ name: path.basename(dest), path: dest, mime, inline: !!mime && size <= MAX_INLINE_BYTES, size });
    } catch (err) {
      diag('attachment failed:', err.message);
      out.failed.push(safeName(it.name || (it.path && path.basename(it.path)) || 'file') + ' (' + (err.code || 'could not be copied') + ')');
      // A write that failed part way leaves a partial file in the workspace,
      // which the Files panel would show as if it were the attachment.
      if (dest) { try { fs.unlinkSync(dest); } catch {} }
    }
  }
  return out;
}

// Content blocks for the ones worth sending inline, read at send time.
function imageBlocks(attachments = []) {
  const blocks = [];
  for (const a of attachments) {
    if (!a.inline) continue;
    try {
      blocks.push({
        type: 'image',
        source: { type: 'base64', media_type: a.mime, data: fs.readFileSync(a.path).toString('base64') },
      });
    } catch (err) {
      diag('attachment read failed:', err.message);
    }
  }
  return blocks;
}

// The line that tells the agent what came with the message. Even inlined images
// get their path named, so the agent can cite or embed the file later.
// engine, because "you can Read them" names a tool the Custom API path does not
// have: that engine gets attachment_read and the workspace tools instead, and
// telling it to call Read is telling it to spend a step on a refusal.
function promptNote(attachments = [], engine = 'claude') {
  const failed = Array.isArray(attachments.failed) ? attachments.failed : [];
  const lost = failed.length
    ? `[The user tried to attach ${failed.length}${attachments.length ? ' more' : ''} file${failed.length > 1 ? 's' : ''} that could not be saved, so ${failed.length > 1 ? 'they are' : 'it is'} NOT available to you: ${failed.join(', ')}. Tell the user, so they can attach ${failed.length > 1 ? 'them' : 'it'} again.]\n\n`
    : '';
  if (!attachments.length) return lost;
  const lines = attachments.map((a) => {
    const what = a.inline ? 'shown above' : a.mime ? 'image' : 'file';
    return `- ${a.name} (${what}): ${a.path}`;
  });
  const how = engine === 'custom'
    ? 'They are saved in this workspace. Read one with attachment_read, passing the exact path below (there is no Read tool on this connection)'
    : 'They are saved in this workspace and you can Read them';
  return (
    `[The user attached ${attachments.length} file${attachments.length > 1 ? 's' : ''}. ` +
    `${how}:\n${lines.join('\n')}]\n\n` + lost
  );
}

module.exports = { ingest, imageBlocks, promptNote, DIR, INLINE_IMAGE, MAX_INLINE_BYTES };
