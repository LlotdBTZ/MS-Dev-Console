// Shared CSP-safe markdown renderer for the assistant chat and the playbook
// pages. No external libraries; everything is escaped before any HTML is
// assembled, so model output can never inject markup. Loaded as a plain script
// (globals) by the renderer, and require()-able by the node test suite.
'use strict';

function escHtml(s) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// Inline spans. Input is already HTML-escaped. Inline code is lifted out first
// so bold/italic markers inside backticks are left alone.
function mdInline(s) {
  const codes = [];
  s = s.replace(/`([^`]+)`/g, (m, c) => {
    codes.push('<code>' + c + '</code>');
    return '\u0001' + (codes.length - 1) + '\u0001';
  });
  s = s
    .replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*(?!\s)([^*\n]*[^*\s])\*/g, '$1<em>$2</em>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<span class="mdlink" title="$2">$1</span>');
  return s.replace(/\u0001(\d+)\u0001/g, (m, i) => codes[+i]);
}

// A GFM table separator row: | --- | :---: | --- |
function isTableSep(line) {
  const t = line.trim();
  if (!t.includes('-')) return false;
  const cells = t.replace(/^\|/, '').replace(/\|$/, '').split('|');
  return cells.length >= 1 && cells.every((c) => /^\s*:?-{2,}:?\s*$/.test(c) || /^\s*:?-:?\s*$/.test(c));
}

function splitRow(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

function mdToHtml(src) {
  if (!src) return '';
  // The placeholder control characters are internal; strip any that arrive in
  // the input so model output can never corrupt or duplicate lifted content.
  src = String(src).replace(/[\u0001\u0002]/g, '');
  // Fenced code first, on the raw text, so nothing inside is parsed.
  const fences = [];
  src = src.replace(/```[ \t]*([\w-]+)?\r?\n?([\s\S]*?)```/g, (m, lang, code) => {
    fences.push('<pre class="cb"><code>' + escHtml(code.replace(/\n$/, '')) + '</code></pre>');
    return '\n\u0002' + (fences.length - 1) + '\u0002\n';
  });

  const lines = escHtml(src).replace(/\r\n/g, '\n').split('\n');
  const out = [];
  // Nested lists: a stack of open lists; the current <li> stays open so a more
  // indented list nests inside it.
  const stack = []; // { type: 'ul'|'ol', indent, liOpen }
  let para = [];
  let pendingBlank = false;

  const flushPara = () => {
    if (!para.length) return;
    // Soft-wrapped prose joins with spaces; a line ending in two spaces keeps
    // its hard break.
    const html = para
      .map((l, i) => mdInline(l.replace(/\s+$/, '')) + (/\S {2,}$/.test(l) && i < para.length - 1 ? '<br>' : ''))
      .join(' ')
      .replace(/<br> /g, '<br>');
    out.push('<p>' + html + '</p>');
    para = [];
  };
  const closeOneList = () => {
    const top = stack.pop();
    if (top.liOpen) out.push('</li>');
    out.push('</' + top.type + '>');
  };
  const closeLists = () => { while (stack.length) closeOneList(); };
  const flushAll = () => { flushPara(); closeLists(); };

  const indentOf = (line) => line.match(/^[ \t]*/)[0].replace(/\t/g, '    ').length;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // Lifted code fence
    let m = trimmed.match(/^\u0002(\d+)\u0002$/);
    if (m) { flushAll(); pendingBlank = false; out.push(fences[+m[1]]); continue; }

    // Blank line: end a paragraph; a list survives one blank (loose list) and
    // closes only when non-list content follows.
    if (trimmed === '') {
      flushPara();
      if (stack.length) pendingBlank = true;
      else pendingBlank = false;
      continue;
    }

    // Table: a pipe row whose next line is a separator row with the SAME cell
    // count (GFM rule - prevents a prose line above a dashed rule being eaten).
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1]) && splitRow(trimmed).length > 1 && splitRow(lines[i + 1]).length === splitRow(trimmed).length) {
      flushAll();
      pendingBlank = false;
      const header = splitRow(trimmed);
      i += 1; // skip the separator
      const rows = [];
      // Data rows must lead with a pipe: prose that merely CONTAINS one
      // ("Use A | B afterwards.") is not part of the table.
      while (i + 1 < lines.length && lines[i + 1].trim().startsWith('|') && splitRow(lines[i + 1]).length >= 1 && lines[i + 1].trim() !== '') {
        rows.push(splitRow(lines[i + 1]));
        i += 1;
      }
      let t = '<div class="md-tablewrap"><table><thead><tr>';
      for (const h of header) t += '<th>' + mdInline(h) + '</th>';
      t += '</tr></thead><tbody>';
      for (const r of rows) {
        t += '<tr>';
        for (let c = 0; c < header.length; c++) t += '<td>' + mdInline(r[c] || '') + '</td>';
        t += '</tr>';
      }
      t += '</tbody></table></div>';
      out.push(t);
      continue;
    }

    // Horizontal rule (the model uses --- as a section break).
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) { flushAll(); pendingBlank = false; out.push('<hr>'); continue; }

    // Headings: chat headings render two steps down so they sit inside a bubble.
    if ((m = trimmed.match(/^(#{1,6})\s+(.*)$/))) {
      flushAll();
      pendingBlank = false;
      const level = Math.min(m[1].length + 2, 6);
      out.push('<h' + level + '>' + mdInline(m[2]) + '</h' + level + '>');
      continue;
    }

    // Blockquote: consecutive > lines become one quote.
    if (/^&gt;\s?/.test(trimmed)) {
      flushAll();
      pendingBlank = false;
      const quote = [trimmed.replace(/^&gt;\s?/, '')];
      while (i + 1 < lines.length && /^\s*&gt;\s?/.test(lines[i + 1])) {
        quote.push(lines[i + 1].trim().replace(/^&gt;\s?/, ''));
        i += 1;
      }
      const paras = quote.join('\n').split(/\n\s*\n/).map((p) => '<p>' + mdInline(p.replace(/\n/g, ' ')) + '</p>').join('');
      out.push('<blockquote>' + paras + '</blockquote>');
      continue;
    }

    // List item (unordered or ordered), nesting by indentation.
    if ((m = line.match(/^([ \t]*)([-*+]|\d+[.)])\s+(.*)$/))) {
      flushPara();
      pendingBlank = false;
      const indent = m[1].replace(/\t/g, '    ').length;
      const type = /[-*+]/.test(m[2]) ? 'ul' : 'ol';
      // Numbered steps keep their own numbers: an interrupting fence or table
      // closes the list, so the reopened one must continue where it left off.
      const num = type === 'ol' ? parseInt(m[2], 10) : 0;
      const openTag = type === 'ol' && num > 1 ? '<ol start="' + num + '">' : '<' + type + '>';
      while (stack.length && indent < stack[stack.length - 1].indent) closeOneList();
      const top = stack[stack.length - 1];
      if (!top || indent > top.indent) {
        out.push(openTag);
        stack.push({ type, indent, liOpen: false });
      } else if (top.type !== type) {
        closeOneList();
        out.push(openTag);
        stack.push({ type, indent, liOpen: false });
      }
      const cur = stack[stack.length - 1];
      if (cur.liOpen) out.push('</li>');
      out.push('<li>' + mdInline(m[3]));
      cur.liOpen = true;
      continue;
    }

    // Inside a list: an indented plain line continues the current item.
    if (stack.length && indentOf(line) > stack[stack.length - 1].indent) {
      pendingBlank = false;
      out.push('<br>' + mdInline(trimmed));
      continue;
    }

    // Non-list content after a blank closes any open lists.
    if (pendingBlank || stack.length) { closeLists(); pendingBlank = false; }
    para.push(line);
  }
  flushAll();
  return out.join('\n').replace(/\u0002(\d+)\u0002/g, (m, i) => fences[+i]);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { escHtml, mdInline, mdToHtml };
}
