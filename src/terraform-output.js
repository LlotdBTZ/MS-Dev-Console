// What a terraform_run (and a workspace_run) returns to the model when the
// output is long.
//
// The old cut kept the first 12,000 characters and dropped the rest. Terraform
// writes the resource diffs first and its verdict LAST: the "Plan: 3 to add,
// 1 to change, 0 to destroy." line, "Apply complete!", and the Error: blocks
// all come at the end. So on a large plan the model read pages of attribute
// diffs and never saw the totals or the error, and ran again to find them.
//
// shape() puts the verdict first: the summary lines and every error block
// (each clipped), then the beginning and the end of the output with the
// middle left out and counted. Output that already fits is returned as it
// came. headTail() is the generic cut, also used for workspace_run.
//
// No Electron and no I/O; tests/unit/terraform-output.test.js drives it.
'use strict';

const TERRAFORM_MAX = 12000;
const ERROR_BLOCKS_MAX = 5;
const ERROR_BLOCK_CHARS = 1500;
// Summary lines brought to the front; the last ones are the run's verdict.
const SUMMARY_LINES_MAX = 5;

// The lines Terraform ends a run with, whatever the action.
// "Plan:" in any form: Terraform 1.5+ adds "N to import" (and newer versions
// other counts) in front of the add/change/destroy ones.
const SUMMARY_RE = /^(?:Plan: \d+ to |No changes\.|Apply complete!|Destroy complete!|Success! The configuration is valid|Terraform has been successfully initialized!|Changes to Outputs:)/;

/**
 * text cut to at most max characters, keeping its beginning and its end and
 * saying how much of the middle was left out. head is how much of the
 * beginning to keep; the rest of the budget goes to the end, where tools put
 * their results and errors.
 */
function headTail(text, max, head = Math.floor(max / 3)) {
  const s = String(text == null ? '' : text);
  if (s.length <= max) return s;
  // The marker counts toward max, so the result never exceeds it.
  const marker = (n) => `\n...[${n} characters left out of the middle]...\n`;
  const room = Math.max(0, max - marker(s.length).length);
  const keepHead = Math.max(0, Math.min(head, room));
  const keepTail = Math.max(0, room - keepHead);
  return s.slice(0, keepHead) + marker(s.length - keepHead - keepTail) + (keepTail ? s.slice(s.length - keepTail) : '');
}

/** The summary lines, in the order they appear: the last SUMMARY_LINES_MAX of them. */
function summaryLines(text) {
  return String(text || '').split(/\r?\n/).map((l) => l.replace(/^[\s│]+/, '').trimEnd()).filter((l) => SUMMARY_RE.test(l)).slice(-SUMMARY_LINES_MAX);
}

/**
 * The Error: blocks. Terraform draws a diagnostic in a box (a line starting
 * with ╷, each line inside starting with │, a closing ╵); without the box, an
 * error runs from its "Error:" line to the next blank pair, the next
 * diagnostic or the end. Both forms are read. At most ERROR_BLOCKS_MAX blocks,
 * each at most ERROR_BLOCK_CHARS.
 */
function errorBlocks(text) {
  const lines = String(text || '').split(/\r?\n/);
  const blocks = [];
  // Only the box's own prefix ("│ ") is removed, so Terraform's indentation
  // inside a diagnostic ("  with ...", "  on main.tf line ...") survives.
  const unbox = (l) => l.replace(/^\s*│ ?/, '').trimEnd();
  for (let i = 0; i < lines.length && blocks.length < ERROR_BLOCKS_MAX; i++) {
    const bare = unbox(lines[i]).trimStart();
    if (!/^Error: /.test(bare)) continue;
    const out = [bare];
    let blank = 0;
    let j = i + 1;
    for (; j < lines.length; j++) {
      const raw = lines[j];
      if (/^\s*╵/.test(raw)) break;
      const l = unbox(raw);
      if (/^\s*(Error|Warning): /.test(l)) break;
      if (!l) { if (++blank >= 2) break; } else blank = 0;
      out.push(l);
    }
    const block = out.join('\n').trim();
    // The same diagnostic printed twice is shown once.
    if (blocks.some((b) => b === block || b === block.slice(0, ERROR_BLOCK_CHARS - 3) + '...')) { i = j - 1; continue; }
    blocks.push(block.length > ERROR_BLOCK_CHARS ? block.slice(0, ERROR_BLOCK_CHARS - 3) + '...' : block);
    i = j - 1;
  }
  return blocks;
}

/**
 * Terraform output for the model. Fits: as it came. Too long: the summary and
 * the errors first, then the beginning and the end of the output, within max.
 */
function shape(text, { max = TERRAFORM_MAX } = {}) {
  const s = String(text == null ? '' : text);
  if (s.length <= max) return s;
  const summary = summaryLines(s);
  const errors = errorBlocks(s);
  const parts = [`[Terraform output was ${s.length} characters. Its result comes first; then the beginning and the end of the output.]`];
  if (summary.length) parts.push('Result:\n' + summary.join('\n'));
  if (errors.length) parts.push('Errors:\n' + errors.join('\n\n'));
  if (!summary.length && !errors.length) parts.push('Result: no summary line or error was found in the output.');
  const front = parts.join('\n\n') + '\n\n--- output ---\n';
  const budget = Math.max(1000, max - front.length);
  return front + headTail(s, budget, Math.floor(budget / 3));
}

module.exports = { shape, headTail, summaryLines, errorBlocks, TERRAFORM_MAX };
