// Builds a Word .docx from structured blocks.
// Used by the assistant's make_docx tool to turn portal screenshots, tenant
// readings, and written analysis into a client-ready document.
//
// The block vocabulary is deliberately wide (tables, lists, callouts, code,
// key/value facts, page breaks, a table of contents) because a document is only
// as good as the structures the author can reach for. When the tool offered only
// headings, text, and images, agents faked tables with pipe characters and the
// result rendered as garbage in Word.
'use strict';
const fs = require('fs');
const path = require('path');
const { localDate } = require('./local-date');
const {
  Document, Packer, Paragraph, TextRun, HeadingLevel, ImageRun,
  Table, TableRow, TableCell, WidthType, BorderStyle, ShadingType,
  AlignmentType, Header, Footer, PageNumber, TableOfContents,
  convertInchesToTwip, LevelFormat, PageBreak, VerticalAlign,
} = require('docx');

// Palette: Azure-family blues so documents read as Microsoft consulting work.
const INK = '1B1F23';
const ACCENT = '0F5A9E';
const ACCENT_LIGHT = 'D9E7F5';
const MUTED = '5A6570';
const RULE = 'C9D2DA';
const BODY_FONT = 'Segoe UI';
const MONO_FONT = 'Consolas';

const HEADING = {
  1: HeadingLevel.HEADING_1,
  2: HeadingLevel.HEADING_2,
  3: HeadingLevel.HEADING_3,
  4: HeadingLevel.HEADING_4,
};

// ---------------------------------------------------------------- images

// Intrinsic pixel size, so an embedded screenshot keeps its aspect ratio.
// Returns null for anything that is not a PNG, JPEG or GIF. It used to call
// every unrecognised file a PNG, so an image block aimed at a ticket, a drift
// report or the app's store embedded that file's raw bytes in a client
// deliverable. The magic checks are the full signatures for the same reason.
function imageInfo(buf) {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) {
    return { type: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    // JPEG: walk the segment chain to the frame header that carries the size.
    // current_page now ships JPEG, so this path is the common one for
    // screenshots the user asked the assistant to look at.
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { type: 'jpg', height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      i += 2 + buf.readUInt16BE(i + 2);
    }
    return { type: 'jpg', width: 1200, height: 800 };
  }
  if (buf.length > 10 && /^GIF8[79]a$/.test(buf.slice(0, 6).toString('latin1'))) {
    return { type: 'gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  return null;
}

// ---------------------------------------------------------------- inline text

// Word refuses to open a document.xml that holds a character XML 1.0 forbids
// (every control character except tab, LF and CR, and the two noncharacters
// at the top of the BMP), and docx escapes markup but does not filter these.
// They do arrive: a vertical tab is Word's own manual line break in text pasted
// from Word or Outlook, and command output can carry ANSI color escapes. Without
// this the tool reports success for a file the client cannot open. A vertical
// tab or form feed becomes a newline, so a code block keeps the line break and
// prose turns it into a space as it does any newline; the rest are dropped.
function xmlSafe(s) {
  return String(s).replace(/[\u000B\u000C]/g, '\n').replace(/[\u0000-\u0008\u000E-\u001F\ufffe\uffff]/g, '');
}

// Cleans every string in the tool's input once, so no block type, table cell,
// label, caption or header can carry one of those characters through.
function xmlSafeDeep(v) {
  if (typeof v === 'string') return xmlSafe(v);
  if (Array.isArray(v)) return v.map(xmlSafeDeep);
  // Only plain objects are copied; anything else (a Buffer, say) passes through.
  if (v && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v))) {
    const o = {};
    for (const k of Object.keys(v)) o[k] = xmlSafeDeep(v[k]);
    return o;
  }
  return v;
}

// Light inline markdown so authors can emphasize without a markup engine:
// **bold**, *italic*, `code`. Anything else is literal.
function runs(text, base = {}) {
  const out = [];
  const re = /(\*\*[^*]+\*\*|\*[^*\n]+\*|`[^`\n]+`)/g;
  let last = 0;
  let m;
  // runs is exported and used on its own, so it cleans its input as well.
  const src = xmlSafe(text == null ? '' : text);
  while ((m = re.exec(src))) {
    if (m.index > last) out.push(new TextRun({ ...base, text: src.slice(last, m.index) }));
    const tok = m[0];
    if (tok.startsWith('**')) out.push(new TextRun({ ...base, text: tok.slice(2, -2), bold: true }));
    else if (tok.startsWith('`')) out.push(new TextRun({ ...base, text: tok.slice(1, -1), font: MONO_FONT, color: ACCENT }));
    else out.push(new TextRun({ ...base, text: tok.slice(1, -1), italics: true }));
    last = m.index + tok.length;
  }
  if (last < src.length) out.push(new TextRun({ ...base, text: src.slice(last) }));
  return out.length ? out : [new TextRun({ ...base, text: '' })];
}

// ---------------------------------------------------------------- tables

function cellBorders(color = RULE) {
  const side = { style: BorderStyle.SINGLE, size: 4, color };
  return { top: side, bottom: side, left: side, right: side };
}

function tableBlock(b) {
  const headers = Array.isArray(b.headers) ? b.headers : [];
  const rows = Array.isArray(b.rows) ? b.rows : [];
  const colCount = Math.max(headers.length, ...rows.map((r) => (Array.isArray(r) ? r.length : 0)), 1);
  const made = [];

  if (headers.length) {
    made.push(new TableRow({
      tableHeader: true, // repeats on every page when the table spans one
      children: Array.from({ length: colCount }, (_, i) => new TableCell({
        shading: { type: ShadingType.CLEAR, fill: ACCENT, color: 'auto' },
        borders: cellBorders(ACCENT),
        margins: { top: 80, bottom: 80, left: 120, right: 120 },
        verticalAlign: VerticalAlign.CENTER,
        children: [new Paragraph({
          spacing: { before: 0, after: 0 },
          children: [new TextRun({ text: String(headers[i] == null ? '' : headers[i]), bold: true, color: 'FFFFFF', size: 20 })],
        })],
      })),
    }));
  }

  rows.forEach((r, ri) => {
    const cells = Array.isArray(r) ? r : [r];
    made.push(new TableRow({
      children: Array.from({ length: colCount }, (_, i) => new TableCell({
        // Banding: alternate rows are tinted so wide tables stay readable.
        shading: ri % 2 === 1 ? { type: ShadingType.CLEAR, fill: 'F3F6F9', color: 'auto' } : undefined,
        borders: cellBorders(),
        margins: { top: 80, bottom: 80, left: 120, right: 120 },
        children: [new Paragraph({
          spacing: { before: 0, after: 0 },
          children: runs(cells[i] == null ? '' : String(cells[i]), { size: 20 }),
        })],
      })),
    }));
  });

  return new Table({
    rows: made,
    width: { size: 100, type: WidthType.PERCENTAGE },
    columnWidths: Array.isArray(b.widths) && b.widths.length === colCount ? b.widths : undefined,
  });
}

// ---------------------------------------------------------------- blocks

function caption(text) {
  return new Paragraph({
    spacing: { before: 60, after: 220 },
    alignment: AlignmentType.CENTER,
    children: [new TextRun({ text: String(text), italics: true, size: 18, color: MUTED })],
  });
}

// A heading at the block's level (2 when none is given).
function headingBlock(b, out) {
  out.push(new Paragraph({ text: String(b.text || ''), heading: HEADING[b.level || 2] || HeadingLevel.HEADING_2 }));
}

// A page break.
function pageBreakBlock(b, out) {
  out.push(new Paragraph({ children: [new PageBreak()] }));
}

// A table of contents on its own page; Word fills it in when the document is opened.
function tocBlock(b, out) {
  out.push(new Paragraph({ text: b.text || 'Contents', heading: HeadingLevel.HEADING_1 }));
  out.push(new TableOfContents('Contents', { hyperlink: true, headingStyleRange: '1-3' }));
  out.push(new Paragraph({ children: [new PageBreak()] }));
}

// A data table, with its caption or a gap after it.
function tableBlockWithCaption(b, out) {
  out.push(tableBlock(b));
  if (b.caption) out.push(caption(b.caption));
  else out.push(new Paragraph({ text: '', spacing: { after: 160 } }));
}

// A bulleted or numbered list.
function listBlock(b, out, ctx, type) {
  const items = Array.isArray(b.items) ? b.items : String(b.text || '').split('\n');
  // Without an instance, docx gives every numbered paragraph in the document
  // one numId, and Word then numbers separate lists as one continuous list,
  // so the second procedure in a report starts at 4 instead of 1. Each block
  // gets its own instance; nested items share their block's, so the lettering
  // inside a list still follows its parent. Bullets show no count and need none.
  const instance = type === 'numbers' ? ++ctx.numbersInstance : undefined;
  for (const it of items) {
    if (it == null || String(it).trim() === '') continue;
    // A leading "- " or tab marks a nested item, so authors can express depth.
    const raw = String(it);
    const nested = /^(\s{2,}|\t)/.test(raw);
    out.push(new Paragraph({
      numbering: type === 'bullets'
        ? { reference: 'fd-bullets', level: nested ? 1 : 0 }
        : { reference: 'fd-numbers', level: nested ? 1 : 0, instance },
      spacing: { before: 40, after: 40 },
      children: runs(raw.trim().replace(/^[-*]\s+/, '')),
    }));
  }
}

// A fact panel: label and value pairs.
function factsBlock(b, out) {
  // A two-column borderless grid: the standard way report metadata reads.
  const items = Array.isArray(b.items) ? b.items : [];
  const noBorder = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
  const borders = { top: noBorder, bottom: noBorder, left: noBorder, right: noBorder };
  out.push(new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    columnWidths: [2600, 6800],
    rows: items.map((it) => new TableRow({
      children: [
        new TableCell({
          borders, margins: { top: 60, bottom: 60, left: 0, right: 120 },
          children: [new Paragraph({ spacing: { before: 0, after: 0 }, children: [new TextRun({ text: String(it.k == null ? '' : it.k), bold: true, size: 20, color: MUTED })] })],
        }),
        new TableCell({
          borders, margins: { top: 60, bottom: 60, left: 0, right: 0 },
          children: [new Paragraph({ spacing: { before: 0, after: 0 }, children: runs(it.v == null ? '' : String(it.v), { size: 20 }) })],
        }),
      ],
    })),
  }));
  out.push(new Paragraph({ text: '', spacing: { after: 160 } }));
}

// A callout, shaded by its tone (info, warning, risk).
function calloutBlock(b, out) {
  const tone = String(b.tone || 'info').toLowerCase();
  const fill = tone === 'warning' ? 'FDF2E2' : tone === 'risk' ? 'FBE9E7' : ACCENT_LIGHT;
  const edge = tone === 'warning' ? 'C77700' : tone === 'risk' ? 'B3261E' : ACCENT;
  const noBorder = { style: BorderStyle.NONE, size: 0, color: fill };
  out.push(new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [new TableRow({
      children: [new TableCell({
        shading: { type: ShadingType.CLEAR, fill, color: 'auto' },
        borders: { top: noBorder, bottom: noBorder, right: noBorder, left: { style: BorderStyle.SINGLE, size: 18, color: edge } },
        margins: { top: 140, bottom: 140, left: 180, right: 180 },
        children: [
          ...(b.label ? [new Paragraph({ spacing: { before: 0, after: 60 }, children: [new TextRun({ text: String(b.label).toUpperCase(), bold: true, size: 17, color: edge })] })] : []),
          new Paragraph({ spacing: { before: 0, after: 0 }, children: runs(b.text || '', { size: 20 }) }),
        ],
      })],
    })],
  }));
  out.push(new Paragraph({ text: '', spacing: { after: 160 } }));
}

// A code block in a monospace face.
function codeBlock(b, out) {
  const lines = String(b.text || '').replace(/\r\n/g, '\n').split('\n');
  const noBorder = { style: BorderStyle.NONE, size: 0, color: 'F5F7F9' };
  out.push(new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [new TableRow({
      children: [new TableCell({
        shading: { type: ShadingType.CLEAR, fill: 'F5F7F9', color: 'auto' },
        borders: { top: noBorder, bottom: noBorder, right: noBorder, left: { style: BorderStyle.SINGLE, size: 12, color: RULE } },
        margins: { top: 120, bottom: 120, left: 160, right: 160 },
        children: lines.map((l) => new Paragraph({
          spacing: { before: 0, after: 0 },
          children: [new TextRun({ text: l, font: MONO_FONT, size: 18 })],
        })),
      })],
    })],
  }));
  out.push(new Paragraph({ text: '', spacing: { after: 160 } }));
}

// An image from disk, scaled to the page; anything that is not a real image becomes a placeholder.
function imageBlock(b, out) {
  const imgPath = b.path;
  let data = null;
  let info = null;
  try {
    if (imgPath && fs.statSync(imgPath).isFile()) {
      data = fs.readFileSync(imgPath);
      info = imageInfo(data);
    }
  } catch {}
  // A file that is not a real image gets the same placeholder as a missing
  // one, so no other kind of file can be carried into a document this way.
  if (info && info.width > 0 && info.height > 0) {
    const maxW = b.widthPx || 620;
    const w = Math.min(maxW, info.width);
    const h = Math.round((info.height / info.width) * w);
    out.push(new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 160, after: b.caption ? 0 : 200 },
      children: [new ImageRun({ data, transformation: { width: w, height: h }, type: info.type })],
    }));
    if (b.caption) out.push(caption(b.caption));
  } else {
    out.push(new Paragraph({ children: [new TextRun({ text: `[missing image: ${imgPath}]`, italics: true, color: 'B3261E' })] }));
  }
}

// Prose, the default for any other type. Blank lines separate paragraphs.
function proseBlock(b, out) {
for (const para of String(b.text || '').split(/\n\s*\n/)) {
  if (!para.trim()) continue;
  out.push(new Paragraph({ children: runs(para.replace(/\n/g, ' ')) }));
}
}

// The renderer for each block type. A type not listed is prose.
const BLOCK_RENDERERS = {
  heading: headingBlock,
  pagebreak: pageBreakBlock,
  toc: tocBlock,
  table: tableBlockWithCaption,
  bullets: listBlock,
  numbers: listBlock,
  keyvalue: factsBlock,
  facts: factsBlock,
  callout: calloutBlock,
  note: calloutBlock,
  code: codeBlock,
  image: imageBlock,
};

// ctx is per document: it counts numbered lists so each one restarts at 1.
function renderBlock(b, out, ctx = { numbersInstance: 0 }) {
  if (!b) return;
  const type = String(b.type || 'text').toLowerCase();
  const render = Object.prototype.hasOwnProperty.call(BLOCK_RENDERERS, type) ? BLOCK_RENDERERS[type] : proseBlock;
  render(b, out, ctx, type);
}

// ---------------------------------------------------------------- cover page

function coverPage(title, meta) {
  const out = [];
  out.push(new Paragraph({ text: '', spacing: { before: 2200 } }));
  if (meta.classification) {
    out.push(new Paragraph({
      spacing: { after: 200 },
      children: [new TextRun({ text: String(meta.classification).toUpperCase(), bold: true, size: 18, color: 'B3261E' })],
    }));
  }
  out.push(new Paragraph({
    spacing: { after: 80 },
    children: [new TextRun({ text: title, bold: true, size: 56, color: ACCENT, font: BODY_FONT })],
  }));
  if (meta.subtitle) {
    out.push(new Paragraph({
      spacing: { after: 240 },
      children: [new TextRun({ text: String(meta.subtitle), size: 26, color: MUTED })],
    }));
  }
  out.push(new Paragraph({
    spacing: { before: 120, after: 240 },
    border: { bottom: { style: BorderStyle.SINGLE, size: 12, color: ACCENT } },
    children: [new TextRun({ text: '' })],
  }));
  const facts = [];
  if (meta.org) facts.push({ k: 'Prepared for', v: meta.org });
  if (meta.author) facts.push({ k: 'Prepared by', v: meta.author });
  facts.push({ k: 'Date', v: meta.date || localDate() });
  if (meta.tenant) facts.push({ k: 'Tenant', v: meta.tenant });
  if (meta.cloud) facts.push({ k: 'Cloud', v: meta.cloud });
  renderBlock({ type: 'keyvalue', items: facts }, out);
  out.push(new Paragraph({ children: [new PageBreak()] }));
  return out;
}

// ---------------------------------------------------------------- document

const NUMBERING = {
  config: [
    {
      reference: 'fd-bullets',
      levels: [
        // Written as escapes so this file stays pure ASCII; they render as the
        // standard Word bullet glyphs.
        { level: 0, format: LevelFormat.BULLET, text: '\u2022', alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 360, hanging: 220 } } } },
        { level: 1, format: LevelFormat.BULLET, text: '\u25E6', alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 720, hanging: 220 } } } },
      ],
    },
    {
      reference: 'fd-numbers',
      levels: [
        { level: 0, format: LevelFormat.DECIMAL, text: '%1.', alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 360, hanging: 220 } } } },
        { level: 1, format: LevelFormat.LOWER_LETTER, text: '%2.', alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 720, hanging: 220 } } } },
      ],
    },
  ],
};

const STYLES = {
  default: {
    document: {
      run: { font: BODY_FONT, size: 21, color: INK },
      paragraph: { spacing: { line: 288, before: 0, after: 140 } },
    },
    title: {
      run: { font: BODY_FONT, size: 52, bold: true, color: ACCENT },
      paragraph: { spacing: { after: 240 } },
    },
    heading1: {
      run: { font: BODY_FONT, size: 30, bold: true, color: ACCENT },
      paragraph: { spacing: { before: 360, after: 140 }, border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: RULE } } },
    },
    heading2: {
      run: { font: BODY_FONT, size: 25, bold: true, color: INK },
      paragraph: { spacing: { before: 280, after: 120 } },
    },
    heading3: {
      run: { font: BODY_FONT, size: 22, bold: true, color: ACCENT },
      paragraph: { spacing: { before: 220, after: 100 } },
    },
    heading4: {
      run: { font: BODY_FONT, size: 21, bold: true, italics: true, color: MUTED },
      paragraph: { spacing: { before: 200, after: 80 } },
    },
  },
};

// Where a new document named `base` goes in `dir`: base.docx if that is free,
// otherwise the first free base-2.docx, base-3.docx and so on. An existing
// document is never replaced. The agent cannot know whether the operator has
// edited the earlier file by hand since it was written, and the default name
// "report" makes two unrelated requests collide, so a revision always gets a
// new name and the caller reports the one actually used.
function freeDocPath(dir, base) {
  const first = path.join(dir, base + '.docx');
  if (!fs.existsSync(first)) return first;
  for (let i = 2; i < 1000; i++) {
    const n = path.join(dir, base + '-' + i + '.docx');
    if (!fs.existsSync(n)) return n;
  }
  throw new Error('There are already 1000 documents named ' + base + ' in this workspace. Choose a different filename.');
}

// blocks: heading | text | bullets | numbers | table | image | code | callout |
//         keyvalue | pagebreak | toc
async function makeDocx({ title, blocks = [], outPath, meta = {} }) {
  // Clean copies from here on; the output path is left as the caller gave it.
  title = xmlSafeDeep(title);
  blocks = xmlSafeDeep(Array.isArray(blocks) ? blocks : []);
  meta = xmlSafeDeep(meta || {});
  const body = [];
  const wantCover = meta.cover !== false && !!title;
  if (!wantCover && title) body.push(new Paragraph({ text: title, heading: HeadingLevel.TITLE }));
  const ctx = { numbersInstance: 0 };
  for (const b of blocks) renderBlock(b, body, ctx);

  const headerText = meta.headerText || title || '';
  const classification = meta.classification ? String(meta.classification).toUpperCase() : '';

  const header = new Header({
    children: [new Paragraph({
      spacing: { after: 0 },
      border: { bottom: { style: BorderStyle.SINGLE, size: 4, color: RULE } },
      children: [
        new TextRun({ text: headerText, size: 17, color: MUTED }),
        ...(classification ? [new TextRun({ text: '   |   ' + classification, size: 17, bold: true, color: 'B3261E' })] : []),
      ],
    })],
  });

  const footer = new Footer({
    children: [new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 0 },
      border: { top: { style: BorderStyle.SINGLE, size: 4, color: RULE } },
      children: [
        new TextRun({ text: 'Page ', size: 17, color: MUTED }),
        new TextRun({ children: [PageNumber.CURRENT], size: 17, color: MUTED }),
        new TextRun({ text: ' of ', size: 17, color: MUTED }),
        new TextRun({ children: [PageNumber.TOTAL_PAGES], size: 17, color: MUTED }),
      ],
    })],
  });

  const sections = [];
  if (wantCover) {
    // The cover carries no header or footer, the way a real report title page does.
    sections.push({
      properties: { page: { margin: { top: convertInchesToTwip(1), bottom: convertInchesToTwip(1), left: convertInchesToTwip(1), right: convertInchesToTwip(1) } } },
      children: coverPage(title, meta),
    });
  }
  sections.push({
    properties: {
      page: {
        margin: { top: convertInchesToTwip(1), bottom: convertInchesToTwip(1), left: convertInchesToTwip(1), right: convertInchesToTwip(1) },
      },
    },
    headers: { default: header },
    footers: { default: footer },
    children: body.length ? body : [new Paragraph({ text: '' })],
  });

  const doc = new Document({
    styles: STYLES,
    numbering: NUMBERING,
    // Word recalculates the table of contents and page counts when the file is
    // opened; without this a TOC renders as an empty placeholder.
    features: { updateFields: true },
    sections,
  });
  const buffer = await Packer.toBuffer(doc);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, buffer);
  return outPath;
}

// renderBlock is exported for tests/unit/docgen.test.js.
module.exports = { makeDocx, imageInfo, runs, freeDocPath, renderBlock };
