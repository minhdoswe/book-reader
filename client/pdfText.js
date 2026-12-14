// Turn a PDF page's positioned text fragments into readable paragraphs
// ("reflow"), so the text can be shown in any font and size. Bold and italic
// runs are kept as character ranges, and pictures are kept as boxes on the page
// that the reader draws from the PDF itself.
//
// Page data (one array per page):
//   text block: { type: 'p' | 'h', text, s?: [[start, end, 'b' | 'i' | 'bi']], box: [x0, top, x1, bottom], fig? }
//   picture:    { type: 'img', box: [x0, y0, x1, y1] }   (PDF units, y grows upwards)
// Pictures always come after the text blocks, so a text block's index (which
// highlights are stored against) does not depend on the pictures.

import * as pdfjsLib from 'pdfjs-dist';

// copied from node_modules into public/vendor by scripts/copy-vendor.mjs
pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.mjs';
export { pdfjsLib };

export const EXTRACT_VERSION = 3; // bump to invalidate cached extractions

export async function loadPdf(data) {
  const task = pdfjsLib.getDocument({ data });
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
   Text. Each piece of text carries a parallel "style" string with one code
   per character: '-' plain, 'b' bold, 'i' italic, 'x' bold italic.
   --------------------------------------------------------------------- */

const STYLE_CODE = { '': '-', b: 'b', i: 'i', bi: 'x' };
const SPAN_STYLE = { b: 'b', i: 'i', x: 'bi' };

/** 'b', 'i', 'bi' or '' for a text item's font (pdf.js reads it from the font name). */
function fontStyle(page, name, memo) {
  if (!memo.has(name)) {
    let s = '';
    try {
      if (page.commonObjs.has(name)) {
        const f = page.commonObjs.get(name);
        s = (f.bold || f.black ? 'b' : '') + (f.italic ? 'i' : '');
      }
    } catch { /* font not available: treat as plain */ }
    memo.set(name, s);
  }
  return memo.get(name);
}

/** Same as text.replace(/\s+/g, ' ').trim(), keeping the style string in step. */
function collapse(text, st) {
  let t = '', s = '';
  for (let i = 0; i < text.length; i++) {
    if (isSpace(text[i])) {
      if (t && !t.endsWith(' ')) { t += ' '; s += '-'; }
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
  let cur = null;
  for (const it of items) {
    if (it.str === undefined) continue;
    const [, , c, d, x, y] = it.transform;
    const size = Math.hypot(c, d) || it.height || 10;
    const str = it.str;
    const newLine = !cur || Math.abs(y - cur.y) > size * 0.5;
    if (newLine) {
      if (cur && cur.text.trim()) lines.push(cur);
      cur = { text: '', st: '', x, y, size, xEnd: x, sizes: [] };
    }
    if (str) {
      // insert a space if there is a visible gap between fragments
      const gap = x - cur.xEnd;
      if (cur.text && gap > size * 0.15 && !/\s$/.test(cur.text) && !/^\s/.test(str)) { cur.text += ' '; cur.st += '-'; }
      cur.text += str;
      cur.st += STYLE_CODE[styleOf(it.fontName)].repeat(str.length);
      cur.xEnd = Math.max(cur.xEnd, x + (it.width || 0));
      if (str.trim()) cur.sizes.push(size);
    }
    if (it.hasEOL) {
      if (cur.text.trim()) lines.push(cur);
      cur = null;
    }
  }
  if (cur && cur.text.trim()) lines.push(cur);
  for (const l of lines) {
    l.size = median(l.sizes) || l.size;
    Object.assign(l, collapse(l.text, l.st));
  }
  return lines;
}

function joinLines(a, b) {
  // join hyphenated words split across lines: "explana-" + "tion"
  if (/[A-Za-z]-$/.test(a.text) && /^[a-z]/.test(b.text)) return { text: a.text.slice(0, -1) + b.text, st: a.st.slice(0, -1) + b.st };
  return { text: `${a.text} ${b.text}`, st: `${a.st}-${b.st}` };
}

/** Style string → [[start, end, style]] ranges. A space between two words of the same style takes that style. */
function toSpans(text, st) {
  const s = st.split('');
  for (let i = 0; i < s.length; i++) {
    if (text[i] === ' ') s[i] = i > 0 && i < s.length - 1 && s[i - 1] === s[i + 1] ? s[i - 1] : '-';
  }
  const spans = [];
  let start = 0;
  for (let i = 1; i <= s.length; i++) {
    if (i < s.length && s[i] === s[start]) continue;
    if (s[start] !== '-') spans.push([start, i, SPAN_STYLE[s[start]]]);
    start = i;
  }
  return spans;
}

export function linesToBlocks(lines) {
  if (!lines.length) return [];

  // drop lone page numbers at the top/bottom
  const isPageNum = (l) => /^(page\s*)?[-–]?\s*\d{1,4}\s*[-–]?$/i.test(l.text) || /^[ivxlc]{1,6}$/i.test(l.text);
  if (lines.length > 1 && isPageNum(lines[lines.length - 1])) lines = lines.slice(0, -1);
  if (lines.length > 1 && isPageNum(lines[0])) lines = lines.slice(1);

  const bodySize = median(lines.map((l) => l.size));
  const gaps = [];
  for (let i = 1; i < lines.length; i++) {
    const g = lines[i - 1].y - lines[i].y;
    if (g > 0) gaps.push(g);
  }
  const lineGap = median(gaps) || bodySize * 1.2;
  const left = median(lines.map((l) => l.x));
  const right = Math.max(...lines.map((l) => l.xEnd));

  const blocks = [];
  let block = null;
  const flush = () => {
    if (!block) return;
    const { type, text, st, x0, x1, top, bottom } = block;
    const out = { type, text, box: [round(x0), round(top), round(x1), round(bottom)] };
    const spans = toSpans(text, st);
    if (spans.length) out.s = spans;
    blocks.push(out);
    block = null;
  };
  const extend = (l) => {
    block.x0 = Math.min(block.x0, l.x);
    block.x1 = Math.max(block.x1, l.xEnd);
    block.top = Math.max(block.top, l.y + l.size * 0.8);
    block.bottom = Math.min(block.bottom, l.y - l.size * 0.25);
  };

  lines.forEach((l, i) => {
    const isHeading = l.size > bodySize * 1.18 && l.text.length < 160;
    const prev = lines[i - 1];
    let breakHere = !block;
    if (prev && block) {
      const gap = prev.y - l.y;
      const sizeChange = Math.abs(l.size - prev.size) > bodySize * 0.15;
      const bigGap = gap > lineGap * 1.45 || gap < 0; // gap < 0: new column
      const indented = l.x > left + bodySize * 0.9 && l.x - left < bodySize * 6;
      const prevShort = prev.xEnd < right - bodySize * 3;
      const prevEndsSentence = /[.?!:;"”’)]$/.test(prev.text);
      breakHere = bigGap || sizeChange || (block.type === 'h') !== isHeading ||
        (indented && prevEndsSentence) || (prevShort && prevEndsSentence);
    }
    if (breakHere) {
      flush();
      block = { type: isHeading ? 'h' : 'p', text: l.text, st: l.st, x0: l.x, x1: l.xEnd, top: -Infinity, bottom: Infinity };
    } else {
      Object.assign(block, joinLines(block, l));
    }
    extend(l);
  });
  flush();
  return blocks;
}

/* ---------------------------------------------------------------------
   Pictures: follow the page's drawing commands to find where each image
   lands on the page.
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

const touches = (a, b, pad = 2) => a[0] <= b[2] + pad && b[0] <= a[2] + pad && a[1] <= b[3] + pad && b[1] <= a[3] + pad;
const union = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];

function imageBoxes(opList) {
  const OPS = pdfjsLib.OPS;
  const IMAGE = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject]);
  const DRAWS = new Set([OPS.constructPath, OPS.paintImageXObjectRepeat, OPS.paintImageMaskXObjectRepeat,
    OPS.paintImageMaskXObjectGroup, OPS.paintInlineImageXObjectGroup, OPS.shadingFill]);
  const { fnArray, argsArray } = opList;
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  const boxes = [];
  let drawn = false;
  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i];
    const args = argsArray[i];
    if (fn === OPS.save || fn === OPS.beginGroup) stack.push(ctm);
    else if (fn === OPS.restore || fn === OPS.endGroup || fn === OPS.paintFormXObjectEnd) ctm = stack.pop() ?? ctm;
    else if (fn === OPS.transform) ctm = mul(ctm, args);
    else if (fn === OPS.paintFormXObjectBegin) {
      stack.push(ctm);
      if (args?.[0]) ctm = mul(ctm, args[0]);
    } else if (IMAGE.has(fn)) {
      boxes.push(unitBox(ctm));
      drawn = true;
    } else if (DRAWS.has(fn)) drawn = true;
  }
  return { boxes, drawn };
}

function findFigures(opList, view, lines, blocks) {
  const { boxes, drawn } = imageBoxes(opList);
  // a page with no text at all (a full-page picture or scan): show the whole page
  if (!lines.length) return drawn ? [{ type: 'img', box: view.map(round) }] : [];

  // keep the part on the page, then merge pieces that touch (images are often drawn in strips)
  let figs = boxes
    .map((b) => [Math.max(b[0], view[0]), Math.max(b[1], view[1]), Math.min(b[2], view[2]), Math.min(b[3], view[3])])
    .filter((b) => b[2] > b[0] && b[3] > b[1]);
  for (let merged = true; merged;) {
    merged = false;
    for (let i = 0; i < figs.length && !merged; i++) {
      for (let j = i + 1; j < figs.length; j++) {
        if (touches(figs[i], figs[j])) { figs[i] = union(figs[i], figs[j]); figs.splice(j, 1); merged = true; break; }
      }
    }
  }

  const inside = (box, x, y, pad = 2) => x >= box[0] - pad && x <= box[2] + pad && y >= box[1] - pad && y <= box[3] + pad;
  figs = figs.filter((b) => {
    const w = b[2] - b[0], h = b[3] - b[1];
    if (w * h < 40 * 40 || Math.min(w, h) < 12) return false; // bullets, icons, rules
    // lots of text on top of it: a background or a scanned page whose text is shown anyway
    const textOnTop = lines
      .filter((l) => inside(b, (l.x + l.xEnd) / 2, l.y + l.size * 0.3))
      .reduce((n, l) => n + l.text.length, 0);
    return textOnTop <= 250;
  });

  // short text inside a picture (chart labels, captions drawn on it) is shown by the picture itself
  for (const b of blocks) {
    const [x0, top, x1, bottom] = b.box;
    if (b.text.length < 200 && figs.some((f) => inside(f, x0, top) && inside(f, x1, bottom))) b.fig = true;
  }
  return figs
    .sort((a, b) => b[3] - a[3])
    .map((b) => ({ type: 'img', box: b.map(round) }));
}

export async function extractPage(pdf, pageNum) {
  const page = await pdf.getPage(pageNum);
  try {
    let opList = null;
    try {
      // also loads the page's fonts, which tell bold and italic apart
      opList = await page.getOperatorList({ annotationMode: pdfjsLib.AnnotationMode.DISABLE });
    } catch (err) { console.warn('page drawing', pageNum, err); }
    const content = await page.getTextContent();
    const memo = new Map();
    const lines = itemsToLines(content.items, (name) => fontStyle(page, name, memo));
    const blocks = linesToBlocks(lines);
    if (opList) blocks.push(...findFigures(opList, page.view, lines, blocks));
    return blocks;
  } finally {
    page.cleanup(); // drop the decoded images; the reader draws pictures on demand
  }
}
