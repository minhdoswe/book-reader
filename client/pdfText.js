// Turn a PDF page's positioned text fragments into readable paragraphs
// ("reflow"), so the text can be shown in any font and size.

import * as pdfjsLib from 'pdfjs-dist';

// copied from node_modules into public/vendor by scripts/copy-vendor.mjs
pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.mjs';
export { pdfjsLib };

export const EXTRACT_VERSION = 2; // bump to invalidate cached extractions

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

function itemsToLines(items) {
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
      cur = { text: '', x, y, size, xEnd: x, sizes: [] };
    }
    if (str) {
      // insert a space if there is a visible gap between fragments
      const gap = x - cur.xEnd;
      if (cur.text && gap > size * 0.15 && !/\s$/.test(cur.text) && !/^\s/.test(str)) cur.text += ' ';
      cur.text += str;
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
    l.text = l.text.replace(/\s+/g, ' ').trim();
  }
  return lines;
}

function joinLines(a, b) {
  // join hyphenated words split across lines: "explana-" + "tion"
  if (/[A-Za-z]-$/.test(a) && /^[a-z]/.test(b)) return a.slice(0, -1) + b;
  return `${a} ${b}`;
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
  const flush = () => { if (block) blocks.push(block); block = null; };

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
      block = { type: isHeading ? 'h' : 'p', text: l.text };
    } else {
      block.text = joinLines(block.text, l.text);
    }
  });
  flush();
  return blocks;
}

export async function extractPage(pdf, pageNum) {
  const page = await pdf.getPage(pageNum);
  const content = await page.getTextContent();
  return linesToBlocks(itemsToLines(content.items));
}
