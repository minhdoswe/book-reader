// Highlights are stored as character ranges inside a reflowed paragraph:
//   { id, bookId, page, para, start, end, text, color, group, createdAt }
// so they survive font/size changes.

const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Re-render a paragraph's text with its bold/italic/superscript runs (`spans`), its links
    (`links`: [start, end, page, top] inside the book, [start, end, url] to the web) and
    <mark> elements for its highlights. */
export function paintParagraph(el, text, hls, spans, links) {
  if (!hls?.length && !spans?.length && !links?.length) { el.textContent = text; return; }
  hls = hls || [];
  spans = spans || [];
  links = links || [];
  const cuts = new Set([0, text.length]);
  for (const h of hls) { cuts.add(Math.max(0, h.start)); cuts.add(Math.min(text.length, h.end)); }
  for (const [s, e] of [...spans, ...links]) { cuts.add(Math.max(0, s)); cuts.add(Math.min(text.length, e)); }
  const points = [...cuts].sort((a, b) => a - b);
  let html = '';
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i], b = points[i + 1];
    if (a >= b) continue;
    // newest highlight wins where they overlap
    let top = null;
    for (const h of hls) if (h.start <= a && h.end >= b && (!top || h.createdAt > top.createdAt)) top = h;
    const style = spans.find(([s, e]) => s <= a && e >= b)?.[2] || '';
    const link = links.find(([s, e]) => s <= a && e >= b);
    let seg = esc(text.slice(a, b));
    // style is 'b', 'i' or 'bi', optionally followed by ' sup'
    const [fmt, sup] = style === 'sup' ? ['', true] : [style.split(' ')[0], style.endsWith('sup')];
    if (sup) seg = `<sup>${seg}</sup>`;
    if (fmt.includes('i')) seg = `<i>${seg}</i>`;
    if (fmt.includes('b')) seg = `<b>${seg}</b>`;
    if (top) seg = `<mark class="hl c-${top.color}" data-hl="${top.id}">${seg}</mark>`;
    if (link) {
      seg = typeof link[2] === 'string'
        ? `<a class="pdf-link" href="${esc(link[2])}" target="_blank" rel="noopener noreferrer">${seg}</a>`
        : `<a class="pdf-link" href="#" data-page="${link[2]}" data-top="${link[3] ?? ''}">${seg}</a>`;
    }
    html += seg;
  }
  el.innerHTML = html;
}

function offsetIn(el, node, offset) {
  const r = document.createRange();
  r.setStart(el, 0);
  r.setEnd(node, offset);
  return r.toString().length;
}

/** Convert the current DOM selection into per-paragraph ranges. */
export function selectionToParts(root) {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return [];
  const range = sel.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return [];
  const parts = [];
  for (const el of root.querySelectorAll('.blk')) {
    if (el.hidden || el.classList.contains('running') || !range.intersectsNode(el)) continue;
    const len = el.textContent.length;
    let start = el.contains(range.startContainer) ? offsetIn(el, range.startContainer, range.startOffset) : 0;
    let end = el.contains(range.endContainer) ? offsetIn(el, range.endContainer, range.endOffset) : len;
    const txt = el.textContent;
    while (start < end && /\s/.test(txt[start])) start++;
    while (end > start && /\s/.test(txt[end - 1])) end--;
    if (start >= end) continue;
    parts.push({ el, page: +el.dataset.page, para: +el.dataset.para, start, end, text: txt.slice(start, end) });
  }
  return parts;
}

export const newId = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
