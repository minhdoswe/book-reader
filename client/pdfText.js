// Turn a PDF page into something that reads like a book in any font and size
// ("reflow"): paragraphs in reading order with their bold/italic/superscript
// runs, line breaks, alignment and indents, plus every visible picture or
// drawing on the page as a box the reader draws from the PDF itself.
//
// Page data (one array per page):
//   text block: { type: 'p' | 'h', text, box: [x0, top, x1, bottom],
//                 s?: [[start, end, 'b' | 'i' | 'bi' | 'sup' | ...]],   bold / italic / superscript runs
//                 a?: 'c' | 'r' | 'q',  centred / right-aligned / quotation
//                 ind?: 1-3,           indent level
//                 bx?: 1,              inside a box or tinted panel on the page
//                 edge?: 1,            first/last line on the page (maybe a running header or footer)
//                 z?: 1.6,             a heading's size relative to the body text
//                 ln?: [[start, end, page, top] | [start, end, url]],   links (contents entries, notes, web)
//                 fig?: 1 }            shown by a picture instead (labels inside a drawing)
//   picture:    { type: 'img', box: [x0, y0, x1, y1] }
// Boxes are in PDF units (y grows upwards). Text lines inside a block are
// separated by '\n' where the book breaks the line (lists, poems, contents).
// Pictures come after the text blocks.

import * as pdfjsLib from 'pdfjs-dist';

// copied from node_modules into public/vendor by scripts/copy-vendor.mjs
pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.mjs';
export { pdfjsLib };

export const EXTRACT_VERSION = 6; // bump to invalidate cached extractions

/* ---------------------------------------------------------------------
   Opening a PDF from the server in parts (HTTP Range requests), so the
   page being read shows as soon as its bytes arrive instead of after the
   whole file. The app hands PDF.js the parts itself: PDF.js only fetches
   ranges on its own when the first response carries a Content-Length,
   and Next.js always drops that header from route responses.
   --------------------------------------------------------------------- */

const CHUNK = 256 * 1024;
const notSignedIn = () => { window.location.reload(); return new Error('not signed in'); };

/** Bytes [begin, end) of the file, retried a few times on a bad connection. */
async function fetchRange(url, begin, end, signal) {
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await fetch(url, { headers: { Range: `bytes=${begin}-${end - 1}` }, credentials: 'same-origin', signal });
      if (r.status === 401) throw notSignedIn();
      if (r.status !== 206) throw new Error(`HTTP ${r.status}`);
      return new Uint8Array(await r.arrayBuffer());
    } catch (err) {
      if (signal.aborted || attempt >= 3 || err.message === 'not signed in') throw err;
      await new Promise((res) => setTimeout(res, 500 * 2 ** attempt));
    }
  }
}

class ServerFile extends pdfjsLib.PDFDataRangeTransport {
  constructor(url, length, initial, onDemand, onError) {
    // with onDemand nothing more arrives in order: only the ranges PDF.js asks for
    super(length, initial, onDemand);
    this.url = url;
    this.ctrl = new AbortController();
    this.onError = onError;
  }

  requestDataRange(begin, end) {
    fetchRange(this.url, begin, end, this.ctrl.signal).then(
      (bytes) => this.onDataRange(begin, bytes),
      (err) => { if (!this.ctrl.signal.aborted) { console.warn('pdf range', begin, end, err); this.onError?.(err); } },
    );
  }

  /** The rest of the file in order, in the background (PDF.js still fetches what the screen needs first). */
  async streamFrom(from) {
    try {
      const r = await fetch(this.url, { headers: { Range: `bytes=${from}-` }, credentials: 'same-origin', signal: this.ctrl.signal });
      if (r.status !== 206) throw new Error(`HTTP ${r.status}`);
      const reader = r.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        this.onDataProgressiveRead(value);
      }
      this.onDataProgressiveDone();
    } catch (err) {
      // pages are then fetched one range at a time, as they are needed
      if (!this.ctrl.signal.aborted) console.warn('pdf download', err);
    }
  }

  abort() { this.ctrl.abort(); }
}

/**
 * Open a PDF from its bytes, or from the server by `url`, in parts. With `onDemand`
 * (the book's text is saved) only the parts of the pages shown are ever downloaded;
 * otherwise the rest of the file follows in the background, for reading every page.
 * `onNetworkError` is told when a part could not be fetched.
 */
export async function loadPdf(data, { url = null, onDemand = false, onNetworkError = null } = {}) {
  let src = { data };
  if (url) {
    const first = await fetch(url, { headers: { Range: `bytes=0-${CHUNK - 1}` }, credentials: 'same-origin' });
    if (first.status === 401) throw notSignedIn();
    if (!first.ok) throw new Error(`HTTP ${first.status}`);
    const total = first.status === 206 ? Number(/\/(\d+)\s*$/.exec(first.headers.get('Content-Range') || '')?.[1]) : NaN;
    const bytes = new Uint8Array(await first.arrayBuffer());
    if (total > bytes.length) {
      const range = new ServerFile(url, total, bytes, onDemand, onNetworkError);
      src = { range, rangeChunkSize: CHUNK, disableStream: onDemand, disableAutoFetch: onDemand };
      if (!onDemand) range.streamFrom(bytes.length);
    } else {
      src = { data: bytes }; // the whole file came at once (a small file, or the range was ignored)
    }
  }
  // fontExtraProperties keeps each font's name, which tells bold and italic apart
  const task = pdfjsLib.getDocument({ ...src, fontExtraProperties: true });
  const pdf = await task.promise;
  // pdf.js v6 dropped PDFDocumentProxy.destroy(); free the worker via the loading task
  pdf.close = () => task.destroy();
  return pdf;
}

const median = (arr) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

const round = (v) => Math.round(v * 10) / 10;
const isSpace = (ch) => /\s/.test(ch);

/* ---------------------------------------------------------------------
   Lines. Each piece of text carries a parallel "style" string with one
   digit per character: bit 1 bold, bit 2 italic, bit 4 superscript.
   --------------------------------------------------------------------- */

const BOLD = 1, ITALIC = 2, SUP = 4;

// "ABCDEF+Inter-SemiBold", "MinionPro-BoldIt", "TimesNewRomanPS-ItalicMT"
const BOLD_NAME = /bold|black|heavy|semibold|demibold|extrabold|ultrabold/i;
const ITALIC_NAME = /italic|oblique|[-_,][A-Za-z]*It$/;

/** BOLD | ITALIC for each font on the page, from the font's name. In the browser a font
    arrives only once it has been loaded, so wait for it (briefly). */
async function fontStyles(page, items) {
  const names = [...new Set(items.map((it) => it.fontName).filter(Boolean))];
  const styles = new Map();
  const styleOf = (f) => {
    if (!f) return 0;
    const name = String(f.name || '');
    return (f.bold || f.black || BOLD_NAME.test(name) ? BOLD : 0) | (f.italic || ITALIC_NAME.test(name) ? ITALIC : 0);
  };
  await Promise.all(names.map((name) => new Promise((resolve) => {
    const done = (f) => { clearTimeout(timer); styles.set(name, styleOf(f)); resolve(); };
    const timer = setTimeout(() => done(null), 1500);
    try {
      if (page.commonObjs.has(name)) done(page.commonObjs.get(name));
      else page.commonObjs.get(name, done, () => done(null));
    } catch { done(null); }
  })));
  return styles;
}

/** Same as text.replace(/\s+/g, ' ').trim(), keeping the style string in step. */
function collapse(text, st) {
  let t = '', s = '';
  for (let i = 0; i < text.length; i++) {
    if (isSpace(text[i])) {
      if (t && !t.endsWith(' ')) { t += ' '; s += '0'; }
    } else {
      t += text[i];
      s += st[i];
    }
  }
  if (t.endsWith(' ')) { t = t.slice(0, -1); s = s.slice(0, -1); }
  return { text: t, st: s };
}

function itemsToLines(items, styleOf) {
  const lines = [];
  const drawn = new Map(); // text → positions, to drop text drawn twice (fake bold, shadows)
  let cur = null;
  const push = () => { if (cur && cur.text.trim()) lines.push(cur); cur = null; };
  for (const it of items) {
    if (it.str === undefined) continue;
    const [, , c, d, x, y] = it.transform;
    const size = Math.hypot(c, d) || it.height || 10;
    const str = it.str;
    if (str.trim()) {
      const at = drawn.get(str) || [];
      if (at.some(([px, py]) => Math.abs(px - x) < size * 0.3 && Math.abs(py - y) < size * 0.3)) {
        if (it.hasEOL) push();
        continue;
      }
      at.push([x, y]);
      drawn.set(str, at);
    }
    let sup = false;
    if (cur) {
      const smaller = size < cur.size * 0.85 && str.trim();
      // a big first letter (drop cap) drawn just before the lines beside it: those lines sit
      // higher than its baseline, but they are not superscript (see joinDropCaps)
      const afterDropCap = smaller && isDropCap(cur.text.trim()) && cur.size >= size * 1.8;
      if (smaller && !afterDropCap && y - cur.y > -size * 0.3 && y - cur.y < cur.size * 0.75) {
        sup = y - cur.y > cur.size * 0.2; // a footnote mark or exponent, part of this line
      } else if (Math.abs(y - cur.y) > size * 0.5) {
        // the line so far was only small text (it began with a footnote mark): adopt this baseline
        if (cur.size < size * 0.85 && cur.y - y > -cur.size && cur.y - y < size * 0.75) { cur.y = y; cur.size = size; } else push();
      }
    }
    if (!cur) cur = { text: '', st: '', x, y, size, xEnd: x, inkEnd: x, sizes: [], wide: 0, lead: 0 };
    if (str) {
      // insert a space if there is a visible gap between fragments
      const gap = x - cur.xEnd;
      // a wide gap between visible fragments (pdf.js may fill it with a space): table cells
      if (str.trim() && cur.text.trim() && x - cur.inkEnd > size * 1.5) { cur.wide++; if (cur.wide === 1) cur.lead = cur.text.trim().length; }
      if (cur.text && gap > size * 0.15 && !/\s$/.test(cur.text) && !/^\s/.test(str)) { cur.text += ' '; cur.st += '0'; }
      cur.text += str;
      cur.st += String(styleOf(it.fontName) | (sup ? SUP : 0)).repeat(str.length);
      cur.xEnd = Math.max(cur.xEnd, x + (it.width || 0));
      if (str.trim()) cur.inkEnd = Math.max(cur.inkEnd, x + (it.width || 0));
      if (str.trim() && !sup) cur.sizes.push(size);
    }
    if (it.hasEOL) push();
  }
  push();
  for (const l of lines) {
    l.size = median(l.sizes) || l.size;
    Object.assign(l, collapse(l.text, l.st));
    // the whole line is bold (a run-in heading such as "Day 1-2: Security Filter Chain")
    l.bold = /\S/.test(l.text) && [...l.st].every((ch, i) => l.text[i] === ' ' || (+ch & BOLD));
  }
  return lines;
}

const isDropCap = (text) => /^[\p{L}\p{N}“"‘']{1,2}$/u.test(text);

/* A big first letter beside the paragraph (a drop cap) goes back onto the start of its
   word as an ordinary letter, in the style of the letter after it. The lines that run
   beside it start at the paragraph's left edge again, so the paragraph reads as one
   (not as an indented block between two others). */
function joinDropCaps(lines, bodySize) {
  for (const dc of [...lines]) {
    if (!isDropCap(dc.text) || dc.size < bodySize * 1.8) continue;
    const beside = lines.filter((l) => l !== dc && l.size <= dc.size * 0.6
      && l.x >= dc.xEnd - bodySize * 0.5 && l.x <= dc.xEnd + bodySize * 3
      && l.y <= dc.y + dc.size && l.y >= dc.y - bodySize * 1.5);
    if (!beside.length) continue;
    const target = beside.reduce((a, b) => (b.y > a.y ? b : a)); // the top line
    if (!/^\p{L}/u.test(target.text)) continue;
    target.text = dc.text + target.text;
    target.st = (target.st[0] || '0').repeat(dc.text.length) + target.st;
    for (const l of beside) {
      l.x = dc.x;
      // a slightly smaller or bigger first line (small caps) stays part of the paragraph
      if (Math.abs(l.size - bodySize) < bodySize * 0.3) l.size = bodySize;
    }
    lines.splice(lines.indexOf(dc), 1);
  }
}

/** Style string → [[start, end, style]] ranges. A space between two runs of the same style takes that style. */
function toSpans(text, st) {
  const s = st.split('');
  for (let i = 0; i < s.length; i++) {
    if (isSpace(text[i])) s[i] = i > 0 && i < s.length - 1 && s[i - 1] === s[i + 1] ? s[i - 1] : '0';
  }
  const name = (m) => [m & BOLD ? 'b' : '', m & ITALIC ? 'i' : '', m & SUP ? ' sup' : ''].join('').trim();
  const spans = [];
  let start = 0;
  for (let i = 1; i <= s.length; i++) {
    if (i < s.length && s[i] === s[start]) continue;
    if (s[start] !== '0') spans.push([start, i, name(+s[start])]);
    start = i;
  }
  return spans;
}

const LIST_MARK = /^[•●▪■◦‣∙○□►▸▶✓✔➢➤◆◇❖–—-]\s|^[•●▪■◦‣►▸▶➢➤◆❖]/u;
const NUMBERED = /^(\d{1,3}|[a-zA-Z]|[ivxIVX]{1,4})[.)]\s|^\(\w{1,3}\)\s/;
const ENDS_SENTENCE = /[.?!:;"”’)]$/;

export function linesToBlocks(lines, view = null) {
  if (!lines.length) return [];

  // drop lone page numbers at the top/bottom (not a big first letter: "I" is also a roman numeral)
  const typical = median(lines.map((l) => l.size));
  const isPageNum = (l) => l.size < typical * 1.4 && (/^(page\s*)?[-–]?\s*\d{1,4}\s*[-–]?$/i.test(l.text) || /^[ivxlc]{1,6}$/i.test(l.text));
  if (lines.length > 1 && isPageNum(lines[lines.length - 1])) lines = lines.slice(0, -1);
  if (lines.length > 1 && isPageNum(lines[0])) lines = lines.slice(1);

  const bodySize = median(lines.map((l) => l.size));
  joinDropCaps(lines, bodySize);
  const gaps = [];
  for (let i = 1; i < lines.length; i++) {
    const g = lines[i - 1].y - lines[i].y;
    if (g > 0) gaps.push(g);
  }
  const lineGap = median(gaps) || bodySize * 1.2;
  const pageMid = view ? (view[0] + view[2]) / 2 : null;

  // the column a line sits in: the lines that overlap it horizontally, on the whole page
  // (wide) or nearby only (local: text running around a picture is narrower there).
  // Lines that also reach across into a neighbour beside it (a title over two columns,
  // a heading over a row of cards) don't count.
  const colCache = new Map();
  const columnOf = (l, reach, sameLeft = false) => {
    const key = `${lines.indexOf(l)}:${reach}:${sameLeft}`;
    if (!colCache.has(key)) {
      const beside = lines.filter((o) => o !== l && Math.abs(o.y - l.y) < l.size && (o.xEnd <= l.x || o.x >= l.xEnd));
      let left = l.x, right = l.xEnd;
      for (const o of lines) {
        if (beside.some((b) => b.x < o.xEnd && o.x < b.xEnd)) continue;
        if (sameLeft && Math.abs(o.x - l.x) > bodySize * 1.5) continue;
        if (o.x < l.xEnd && l.x < o.xEnd && Math.abs(o.y - l.y) < lineGap * reach) {
          left = Math.min(left, o.x);
          right = Math.max(right, o.xEnd);
        }
      }
      colCache.set(key, { left, right });
    }
    return colCache.get(key);
  };
  const column = (l) => columnOf(l, 6);
  const wideColumn = (l) => columnOf(l, Infinity);
  // a deliberate line break: the line stops short although the next line's first word would
  // have fitted (measured against lines with the same left edge: the text inside a box is
  // narrower than the page), or it is much shorter than the column and the next line starts
  // with a capital (entries in a contents list, a list of names)
  const endsEarly = (prev, l) => {
    const perChar = (prev.xEnd - prev.x) / Math.max(1, prev.text.length);
    const word = l.text.split(' ')[0];
    const room = columnOf(prev, 3, true).right - prev.xEnd;
    if (room > bodySize * 1.2 && room > (word.length + 1) * perChar + bodySize * 0.3) return true;
    const wide = wideColumn(prev);
    return prev.xEnd < wide.right - (wide.right - wide.left) * 0.25 && /^[\p{Lu}\d]/u.test(l.text) &&
      !/[,;\-–—]$|\b(and|or|of|the|a|an|to|in|for|with|by|on|at)$/i.test(prev.text);
  };

  const blocks = [];
  let block = null;
  const flush = () => {
    if (!block) return;
    const { type, text, st, lines: ls, offs } = block;
    const x0 = Math.min(...ls.map((l) => l.x));
    const x1 = Math.max(...ls.map((l) => l.xEnd));
    const top = Math.max(...ls.map((l) => l.y + l.size * 0.8));
    const bottom = Math.min(...ls.map((l) => l.y - l.size * 0.25));
    const out = { type, text, box: [round(x0), round(top), round(x1), round(bottom)] };
    const spans = toSpans(text, st);
    if (spans.length) out.s = spans;

    // alignment and indent, measured against the column the block sits in
    const col = wideColumn(ls[0]);
    const colW = col.right - col.left;
    const mid = (l) => (l.x + l.xEnd) / 2;
    const centredOn = (c) => ls.every((l) => Math.abs(mid(l) - c) < Math.max(2, bodySize * 0.35) && l.xEnd - l.x < colW - bodySize * 2);
    const broken = text.includes('\n');
    const leftGap = x0 - col.left, rightGap = col.right - x1;
    if (colW > bodySize * 8 && (centredOn((col.left + col.right) / 2) || (pageMid !== null && centredOn(pageMid) && x1 - x0 < (view[2] - view[0]) * 0.7))) {
      if (leftGap > bodySize || ls.length === 1) out.a = 'c';
    } else if (ls.length === 1 && leftGap > colW * 0.35 && rightGap < bodySize * 3) {
      out.a = 'r'; // a signature, date or quotation credit
    } else if (ls.length >= 2 && !broken && leftGap > bodySize * 1.2 && rightGap > bodySize * 1.2) {
      out.a = 'q';
    } else {
      const lead = ls.length > 1 ? Math.min(...ls.slice(1).map((l) => l.x)) : x0;
      const indent = Math.min(lead, x0) - col.left;
      if (indent > bodySize * (ls.length > 1 || broken ? 1.5 : 2.5)) out.ind = Math.min(3, Math.max(1, Math.round(indent / (bodySize * 2))));
    }
    if (type === 'h') out.z = round(Math.max(...ls.map((l) => l.size)) / bodySize);
    blocks.push(out);
    out.lines = ls; // removed again before the page is returned
    out.offs = offs; // where each line starts in the text (also removed)
    block = null;
  };

  lines.forEach((l, i) => {
    const isHeading = l.size > bodySize * 1.18 && l.text.length < 160;
    const prev = lines[i - 1];
    let join = null; // ' ' or '\n' to continue the block, null for a new block
    if (prev && block) {
      const gap = prev.y - l.y;
      const sizeChange = Math.abs(l.size - prev.size) > bodySize * 0.15;
      const newColumn = gap < 0;
      // a paragraph that carries on at the top of the next column
      const carriesOn = newColumn && l.x > prev.x + bodySize && !ENDS_SENTENCE.test(prev.text) && /^\p{Ll}/u.test(l.text) && !sizeChange;
      const bigGap = gap > lineGap * 1.45 || (newColumn && !carriesOn);
      const indented = l.x > column(l).left + bodySize * 0.9 && l.x - column(l).left < bodySize * 6;
      const prevShort = prev.xEnd < column(prev).right - bodySize * 3;
      const prevEndsSentence = ENDS_SENTENCE.test(prev.text);
      const early = !carriesOn && endsEarly(prev, l);
      const item = LIST_MARK.test(l.text) || (NUMBERED.test(l.text) && (early || prevEndsSentence));
      // a bold line that stops short is a run-in heading ("Day 1-2: Security Filter Chain");
      // a full bold or small-caps first line is just the start of its paragraph
      const boldChange = (prev.bold && !l.bold && (early || prevShort)) || (l.bold && !prev.bold && endsEarly(l, lines[i + 1] || l));
      // the next line starts well to the left, or doesn't share any of the width: another block
      const elsewhere = !carriesOn && (l.x < prev.x - bodySize * 3 || l.x >= prev.xEnd || l.xEnd <= prev.x);
      const split = bigGap || sizeChange || (block.type === 'h') !== isHeading || item || boldChange || elsewhere ||
        (indented && prevEndsSentence && !carriesOn) || (prevShort && prevEndsSentence && !carriesOn);
      if (!split) {
        if (!early) join = ' ';
        else if (Math.abs(l.x - prev.x) < bodySize && !isHeading) join = '\n';
        else if (isHeading) join = ' ';
      }
    }
    if (join === null) {
      flush();
      block = { type: isHeading ? 'h' : 'p', text: l.text, st: l.st, lines: [l], offs: [0] };
    } else if (join === ' ' && /[A-Za-z]-$/.test(block.text) && /^[a-z]/.test(l.text)) {
      // a word hyphenated across lines: "explana-" + "tion"
      block.offs.push(block.text.length - 1);
      block.text = block.text.slice(0, -1) + l.text;
      block.st = block.st.slice(0, -1) + l.st;
      block.lines.push(l);
    } else {
      block.offs.push(block.text.length + 1);
      block.text += join + l.text;
      block.st += '0' + l.st;
      block.lines.push(l);
    }
  });
  flush();
  return readingOrder(blocks);
}

/** Content-stream order, except that a block moves up before a block that sits below it in the same column. */
function readingOrder(blocks) {
  const out = [];
  for (const b of blocks) {
    const i = out.findIndex((o) => o.box[0] < b.box[2] && b.box[0] < o.box[2] && o.box[1] < b.box[3] - 1);
    if (i < 0) out.push(b); else out.splice(i, 0, b);
  }
  return out;
}

/* ---------------------------------------------------------------------
   Pictures and drawings. The page is drawn small, the text is wiped out,
   and whatever visible marks are left are grouped into regions. Embedded
   images found in the drawing commands widen a region to the whole image.
   --------------------------------------------------------------------- */

// m × n for [a, b, c, d, e, f] matrices (apply n first, then m)
const mul = (m, n) => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];

// an image is drawn into the unit square of the current transform
function unitBox(m) {
  const xs = [m[4], m[0] + m[4], m[2] + m[4], m[0] + m[2] + m[4]];
  const ys = [m[5], m[1] + m[5], m[3] + m[5], m[1] + m[3] + m[5]];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

const overlaps = (a, b, pad = 0) => a[0] <= b[2] + pad && b[0] <= a[2] + pad && a[1] <= b[3] + pad && b[1] <= a[3] + pad;
const union = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
const area = (b) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);

function mergeBoxes(boxes, pad) {
  boxes = boxes.map((b) => [...b]);
  for (let merged = true; merged;) {
    merged = false;
    for (let i = 0; i < boxes.length && !merged; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        if (overlaps(boxes[i], boxes[j], pad)) { boxes[i] = union(boxes[i], boxes[j]); boxes.splice(j, 1); merged = true; break; }
      }
    }
  }
  return boxes;
}

/** Where embedded images land on the page (PDF units). */
function imageBoxes(opList, view) {
  const OPS = pdfjsLib.OPS;
  const IMAGE = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject]);
  const { fnArray, argsArray } = opList;
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  const boxes = [];
  let inAnnotation = 0;
  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i];
    const args = argsArray[i];
    if (fn === OPS.save || fn === OPS.beginGroup) stack.push(ctm);
    else if (fn === OPS.restore || fn === OPS.endGroup || fn === OPS.paintFormXObjectEnd) ctm = stack.pop() ?? ctm;
    else if (fn === OPS.transform) ctm = mul(ctm, args);
    else if (fn === OPS.paintFormXObjectBegin) {
      stack.push(ctm);
      if (args?.[0]) ctm = mul(ctm, args[0]);
    } else if (fn === OPS.beginAnnotation) inAnnotation++;
    else if (fn === OPS.endAnnotation) inAnnotation--;
    else if (IMAGE.has(fn) && !inAnnotation) {
      const b = unitBox(ctm);
      const c = [Math.max(b[0], view[0]), Math.max(b[1], view[1]), Math.min(b[2], view[2]), Math.min(b[3], view[3])];
      if (c[2] > c[0] && c[3] > c[1]) boxes.push(c);
    }
  }
  return boxes;
}

const CELL = 4; // px

/** Draw the page, wipe out its text, and map the visible marks that remain. */
async function inkMap(page, items) {
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: 640 / Math.max(base.width, base.height) });
  const W = Math.ceil(viewport.width), H = Math.ceil(viewport.height);
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  await page.render({ canvasContext: ctx, viewport }).promise;
  const px = ctx.getImageData(0, 0, W, H).data;

  // the paper colour: the most common colour on the page
  const hist = new Map();
  for (let i = 0; i < px.length; i += 28) {
    const k = ((px[i] >> 3) << 10) | ((px[i + 1] >> 3) << 5) | (px[i + 2] >> 3);
    hist.set(k, (hist.get(k) || 0) + 1);
  }
  let bgKey = 0, best = -1;
  for (const [k, v] of hist) if (v > best) { best = v; bgKey = k; }
  const bg = [((bgKey >> 10) & 31) * 8 + 4, ((bgKey >> 5) & 31) * 8 + 4, (bgKey & 31) * 8 + 4];

  const ink = new Uint8Array(W * H);
  const tint = new Uint8Array(W * H); // any colour other than the paper, however light (panel backgrounds)
  for (let p = 0, i = 0; p < W * H; p++, i += 4) {
    const diff = Math.abs(px[i] - bg[0]) + Math.abs(px[i + 1] - bg[1]) + Math.abs(px[i + 2] - bg[2]);
    ink[p] = diff > 36 ? 1 : 0;
    tint[p] = diff > 10 ? 1 : 0;
  }
  // wipe out the text: every text fragment's box (ascenders, descenders, italic overhang)
  const masked = new Uint8Array(W * H);
  for (const it of items) {
    if (!it.str || !it.str.trim()) continue;
    const [a, b, c, d, e, f] = it.transform;
    const size = Math.hypot(c, d) || it.height || 10;
    const ul = Math.hypot(a, b) || 1, vl = Math.hypot(c, d) || 1;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const s of [-0.12 * size, (it.width || 0) + 0.12 * size]) {
      for (const t of [-0.35 * size, 1.05 * size]) {
        const [vx, vy] = viewport.convertToViewportPoint(e + (a / ul) * s + (c / vl) * t, f + (b / ul) * s + (d / vl) * t);
        x0 = Math.min(x0, vx); y0 = Math.min(y0, vy); x1 = Math.max(x1, vx); y1 = Math.max(y1, vy);
      }
    }
    for (let y = Math.max(0, Math.floor(y0)); y < Math.min(H, Math.ceil(y1)); y++) {
      for (let x = Math.max(0, Math.floor(x0)); x < Math.min(W, Math.ceil(x1)); x++) { ink[y * W + x] = 0; masked[y * W + x] = 1; }
    }
  }
  const cw = Math.ceil(W / CELL), ch = Math.ceil(H / CELL);
  const cellInk = new Uint16Array(cw * ch), cellMask = new Uint16Array(cw * ch), cellTint = new Uint16Array(cw * ch);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const k = ((y / CELL) | 0) * cw + ((x / CELL) | 0);
      cellInk[k] += ink[y * W + x];
      cellMask[k] += masked[y * W + x];
      cellTint[k] += tint[y * W + x];
    }
  }
  const cells = cellInk.map((v) => (v >= 2 ? 1 : 0));
  const textCells = cellMask.map((v) => (v > (CELL * CELL) / 2 ? 1 : 0));
  // evenly tinted cells (text wiped out counts as tinted when it sits on a tint: decided by neighbours later)
  const tintCells = cellTint.map((v, k) => (v >= (CELL * CELL * 3) / 4 && !textCells[k] ? 1 : 0));
  return { viewport, W, H, px, ink, bg, cw, ch, cells, textCells, tintCells };
}

/** Groups of marks that are close together, as cell rectangles [x0, y0, x1, y1). */
function inkGroups({ cw, ch, cells }) {
  const seen = new Uint8Array(cw * ch);
  const out = [];
  for (let i = 0; i < cells.length; i++) {
    if (!cells[i] || seen[i]) continue;
    seen[i] = 1;
    const stack = [i];
    let x0 = cw, y0 = ch, x1 = 0, y1 = 0;
    while (stack.length) {
      const k = stack.pop();
      const x = k % cw, y = (k - x) / cw;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= cw || ny >= ch) continue;
          const j = ny * cw + nx;
          if (cells[j] && !seen[j]) { seen[j] = 1; stack.push(j); }
        }
      }
    }
    out.push([x0, y0, x1 + 1, y1 + 1]);
  }
  return mergeBoxes(out, 0);
}

/** How a region's marks look: how much of it is covered, whether only its rim is, and whether it is one colour. */
function regionLook(map, r) {
  const { cw, cells, textCells, W, px, ink, bg } = map;
  let cellsIn = 0, inked = 0, inner = 0, innerInked = 0, textInRegion = 0;
  for (let y = r[1]; y < r[3]; y++) {
    for (let x = r[0]; x < r[2]; x++) {
      const k = y * cw + x;
      if (textCells[k]) { textInRegion++; continue; }
      cellsIn++;
      inked += cells[k];
      if (x >= r[0] + 2 && x < r[2] - 2 && y >= r[1] + 2 && y < r[3] - 2) { inner++; innerInked += cells[k]; }
    }
  }
  // the most common mark colour, and how many marks are close to it
  const samples = [];
  const colours = new Map();
  for (let y = r[1] * CELL; y < Math.min(map.H, r[3] * CELL); y += 2) {
    for (let x = r[0] * CELL; x < Math.min(W, r[2] * CELL); x += 2) {
      const p = y * W + x;
      if (!ink[p]) continue;
      const i = p * 4;
      samples.push(i);
      const k = ((px[i] >> 3) << 10) | ((px[i + 1] >> 3) << 5) | (px[i + 2] >> 3);
      colours.set(k, (colours.get(k) || 0) + 1);
    }
  }
  let topKey = 0, best = -1;
  for (const [k, v] of colours) if (v > best) { best = v; topKey = k; }
  const c = [((topKey >> 10) & 31) * 8 + 4, ((topKey >> 5) & 31) * 8 + 4, (topKey & 31) * 8 + 4];
  const same = samples.filter((i) => Math.abs(px[i] - c[0]) + Math.abs(px[i + 1] - c[1]) + Math.abs(px[i + 2] - c[2]) <= 36).length;
  return {
    fill: cellsIn ? inked / cellsIn : 0,
    rimOnly: inner > 0 ? innerInked / inner < 0.03 : true,
    oneColour: samples.length ? same / samples.length > 0.8 : true,
    textCover: textInRegion / Math.max(1, (r[2] - r[0]) * (r[3] - r[1])),
    bg,
  };
}

/** Text laid out as a table: rows of cells separated by wide gaps, three rows or more. */
function textTables(lines) {
  if (!lines.length) return [];
  const bodySize = median(lines.map((l) => l.size));
  // rows: lines on one baseline (cells the PDF stores one by one) or a line with wide gaps in it
  const rows = [];
  for (const l of [...lines].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const row = rows.find((r) => Math.abs(r.y - l.y) < l.size * 0.3);
    if (row) row.cells.push(l); else rows.push({ y: l.y, cells: [l] });
  }
  const cellsOf = (r) => r.cells.length > 1 ? r.cells.length : r.cells[0].wide + 1;
  const isRow = (r) => {
    const n = cellsOf(r);
    if (n < 2) return false;
    const first = [...r.cells].sort((a, b) => a.x - b.x)[0];
    if (r.cells.length === 1 && first.lead <= 4) return false; // "1.   text": a list
    if (r.cells.length === 2 && r.cells.every((c) => c.text.length > 35 && !c.wide)) return false; // two columns of prose
    return true;
  };
  const out = [];
  let run = [];
  const close = () => {
    if (run.length >= 3) {
      out.push(run.flatMap((r) => r.cells).reduce((b, l) => union(b, [l.x, l.y - l.size * 0.35, l.xEnd, l.y + l.size]), [Infinity, Infinity, -Infinity, -Infinity]));
    }
    run = [];
  };
  for (const r of rows) {
    const prev = run[run.length - 1];
    if (isRow(r) && (!prev || prev.y - r.y < bodySize * 4)) run.push(r);
    else { close(); if (isRow(r)) run.push(r); }
  }
  close();
  return out;
}

const lineBox = (l) => [l.x, l.y - l.size * 0.2, l.xEnd, l.y + l.size * 0.75];
/** The whole line lies inside the box. */
const lineIn = (box, l, pad = 3) => {
  const b = lineBox(l);
  return b[0] >= box[0] - pad && b[2] <= box[2] + pad && b[1] >= box[1] - pad && b[3] <= box[3] + pad;
};

async function findGraphics(page, opList, items, lines, blocks) {
  const view = page.view;
  const pageArea = area(view);
  const images = opList ? imageBoxes(opList, view) : [];
  const map = await inkMap(page, items);
  const { viewport } = map;
  const toPdf = (r) => {
    const [ax, ay] = viewport.convertToPdfPoint(r[0] * CELL, r[1] * CELL);
    const [bx, by] = viewport.convertToPdfPoint(r[2] * CELL, r[3] * CELL);
    return [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
  };
  const groups = inkGroups(map).map((r) => ({ r, box: toPdf(r) }));

  // a page with no text: show the whole page if there is anything to see on it
  if (!lines.length) {
    return groups.some((g) => area(g.box) > 16) ? { figs: [view.map(round)], panels: [] } : { figs: [], panels: [] };
  }

  const figs = [];
  const panels = []; // boxes and tinted panels around text: the text stays text
  const small = []; // marks too small to stand alone (arrows, connectors): they join a drawing they touch
  for (const { r, box } of groups) {
    const w = box[2] - box[0], h = box[3] - box[1];
    const textIn = lines.filter((l) => overlaps(lineBox(l), box));
    if (w < 8 || h < 8 || w * h < 30 * 30 || (h < 14 && w / h > 15) || (w < 14 && h / w > 15)) {
      if (!textIn.length) small.push(box); // rules, bullets, arrows
      continue;
    }
    const chars = textIn.reduce((n, l) => n + l.text.length, 0);
    // a scanned page whose recognised text is shown anyway
    if (chars > 100 && images.some((im) => area(im) > pageArea * 0.8 && overlaps(im, box))) continue;
    if (chars) {
      const look = regionLook(map, r);
      // a border or tint around text (a panel, a code chip, a highlighted word): the text stays text
      if (look.rimOnly || (look.fill > 0.8 && look.oneColour) || look.textCover > 0.45) {
        if (area(box) < pageArea * 0.6) panels.push(box);
        continue;
      }
    }
    if (!chars && (Math.min(w, h) < 16 || w * h < 40 * 40)) { small.push(box); continue; } // slivers of outlines
    // the whole image, not only the part that differs from the paper
    let full = box;
    for (const im of images) if (overlaps(im, box)) full = union(full, im);
    figs.push(full);
  }
  // tables laid out with spacing only
  for (const t of textTables(lines)) figs.push(t);

  // light tinted panels behind text (too faint to count as marks)
  for (const r of inkGroups({ cw: map.cw, ch: map.ch, cells: map.tintCells })) {
    const box = toPdf(r);
    const w = box[2] - box[0], h = box[3] - box[1];
    if (w < 40 || h < 16 || area(box) > pageArea * 0.6) continue;
    if (figs.some((f) => overlaps(f, box)) || panels.some((p) => overlaps(p, box))) continue;
    // mostly tinted (not a scatter of light marks) and holding text
    let tinted = 0;
    for (let y = r[1]; y < r[3]; y++) for (let x = r[0]; x < r[2]; x++) tinted += map.tintCells[y * map.cw + x] | map.textCells[y * map.cw + x];
    if (tinted / ((r[2] - r[0]) * (r[3] - r[1])) < 0.85) continue;
    if (lines.some((l) => lineIn(box, l))) panels.push(box);
  }

  // arrows and connectors that touch a drawing are part of it (and may join two parts into one)
  let joined = mergeBoxes(figs, 2);
  for (const m of small) {
    const i = joined.findIndex((b) => overlaps(b, m, 8) && m[0] >= b[0] - (b[2] - b[0]) * 0.2 && m[2] <= b[2] + (b[2] - b[0]) * 0.2);
    if (i >= 0) joined[i] = union(joined[i], m);
  }
  // short labels right next to a drawing (axis ticks, chart titles) belong to it;
  // two rounds: labels further out line up with labels already taken in (an axis, then its title)
  let boxes = mergeBoxes(joined, 2);
  const blockOf = new Map(blocks.flatMap((b) => b.lines.map((l) => [l, b])));
  for (let round = 0; round < 2; round++) {
    const base = boxes.map((b) => [...b]);
    for (const l of lines) {
      if (l.text.length > 30 || (blockOf.get(l)?.text.length ?? 0) > 60) continue;
      const lb = lineBox(l);
      const beside = (b) => lb[1] < b[3] && b[1] < lb[3] && b[0] - lb[2] < 48 && lb[0] - b[2] < 48; // level with it, close
      const near = (b) => overlaps(b, lb, l.size * 1.5);
      const i = base.findIndex((b) => (beside(b) || near(b)) && !lineIn(b, l, 0));
      if (i >= 0) boxes[i] = union(boxes[i], lb);
    }
    boxes = mergeBoxes(boxes, 2);
  }
  const merged = boxes.map((b) => [
    Math.max(view[0], b[0] - 2), Math.max(view[1], b[1] - 2), Math.min(view[2], b[2] + 2), Math.min(view[3], b[3] + 2),
  ]);
  return { figs: merged.map((b) => b.map(round)), panels };
}

/** Fallback without a canvas (tests): embedded images only. */
function imageFigures(opList, view) {
  return mergeBoxes(imageBoxes(opList, view), 2)
    .filter((b) => area(b) >= 30 * 30 && Math.min(b[2] - b[0], b[3] - b[1]) >= 8)
    .map((b) => b.map(round));
}

/** Short blocks in the top or bottom band of the page: maybe running headers and footers
    (the reader hides the ones that repeat). */
function markEdges(blocks, view) {
  const h = view[3] - view[1];
  const text = blocks.filter((b) => !b.fig);
  if (text.length < 2) return;
  for (const b of text) {
    if (b.lines.length > 2 || b.text.length >= 150) continue;
    if (b.box[3] > view[3] - h * 0.12 || b.box[1] < view[1] + h * 0.1) b.edge = 1;
  }
}

/** Where a link destination points: { page, top } (top in PDF units, or null). */
export async function resolveDest(pdf, dest) {
  try {
    if (typeof dest === 'string') dest = await pdf.getDestination(dest);
    if (!Array.isArray(dest) || !dest.length) return null;
    const ref = dest[0];
    const page = (Number.isInteger(ref) ? ref : await pdf.getPageIndex(ref)) + 1;
    const kind = dest[1]?.name;
    const top = kind === 'XYZ' ? dest[3] : kind === 'FitH' || kind === 'FitBH' ? dest[2] : null;
    return { page, top: typeof top === 'number' ? round(top) : null };
  } catch {
    return null;
  }
}

/** The page's link areas, as character ranges of the text they cover. */
async function addLinks(pdf, page, blocks) {
  let annots = [];
  try { annots = await page.getAnnotations(); } catch { return; }
  for (const a of annots) {
    if (a.subtype !== 'Link' || !a.rect) continue;
    let target = null;
    if (a.dest) {
      const d = await resolveDest(pdf, a.dest);
      if (d) target = [d.page, d.top];
    } else if (typeof a.url === 'string' && /^(https?:|mailto:)/i.test(a.url)) target = [a.url];
    if (!target) continue;
    const r = [Math.min(a.rect[0], a.rect[2]), Math.min(a.rect[1], a.rect[3]), Math.max(a.rect[0], a.rect[2]), Math.max(a.rect[1], a.rect[3])];
    for (const b of blocks) {
      b.lines.forEach((l, k) => {
        const mid = l.y + l.size * 0.3;
        if (mid < r[1] - 1 || mid > r[3] + 1 || r[2] <= l.x || r[0] >= l.xEnd) return;
        // the part of the line under the link, widened to whole words
        const start = b.offs[k];
        const end = Math.min(start + l.text.length, k + 1 < b.offs.length ? b.offs[k + 1] : b.text.length);
        const w = l.xEnd - l.x || 1;
        let s = start + Math.floor(Math.max(0, (r[0] - l.x) / w) * (end - start));
        let e = start + Math.ceil(Math.min(1, (r[2] - l.x) / w) * (end - start));
        while (s > start && !isSpace(b.text[s - 1])) s--;
        while (e < end && !isSpace(b.text[e])) e++;
        while (s < e && isSpace(b.text[s])) s++;
        if (e > s) (b.ln ||= []).push([s, e, ...target]);
      });
    }
  }
}

export async function extractPage(pdf, pageNum) {
  const page = await pdf.getPage(pageNum);
  try {
    let opList = null;
    try {
      // also loads the page's fonts, which tell bold and italic apart
      opList = await page.getOperatorList();
    } catch (err) { console.warn('page drawing', pageNum, err); }
    const content = await page.getTextContent();
    const styles = await fontStyles(page, content.items);
    const lines = itemsToLines(content.items, (name) => styles.get(name) || 0);
    const blocks = linesToBlocks(lines, page.view);

    let figs = [], panels = [];
    if (typeof document !== 'undefined') {
      try {
        ({ figs, panels } = await findGraphics(page, opList, content.items, lines, blocks));
      } catch (err) {
        console.warn('page pictures', pageNum, err);
        if (opList) figs = imageFigures(opList, page.view);
      }
    } else if (opList) {
      figs = imageFigures(opList, page.view);
    }

    const allIn = (box, b) => b.lines.every((l) => lineIn(box, l));
    for (const b of blocks) {
      if (figs.some((f) => allIn(f, b))) b.fig = 1; // drawn by the picture, which keeps it selectable
      else if (panels.some((p) => allIn(p, b))) {
        b.bx = 1;
        if (b.a === 'q') delete b.a; // the box already sets it apart
      }
    }
    markEdges(blocks, page.view);
    await addLinks(pdf, page, blocks);
    for (const b of blocks) { delete b.lines; delete b.offs; }
    figs.sort((a, b) => b[3] - a[3]);
    return [...blocks, ...figs.map((box) => ({ type: 'img', box }))];
  } finally {
    page.cleanup(); // drop the decoded images; the reader draws pictures on demand
  }
}
