// Highlights are stored as character ranges inside a reflowed paragraph:
//   { id, bookId, page, para, start, end, text, color, group, createdAt }
// so they survive font/size changes.

const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

/** Re-render a paragraph's text with <mark> elements for its highlights. */
export function paintParagraph(el, text, hls) {
  if (!hls || !hls.length) { el.textContent = text; return; }
  const cuts = new Set([0, text.length]);
  for (const h of hls) { cuts.add(Math.max(0, h.start)); cuts.add(Math.min(text.length, h.end)); }
  const points = [...cuts].sort((a, b) => a - b);
  let html = '';
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i], b = points[i + 1];
    if (a >= b) continue;
    // newest highlight wins where they overlap
    let top = null;
    for (const h of hls) if (h.start <= a && h.end >= b && (!top || h.createdAt > top.createdAt)) top = h;
    const seg = esc(text.slice(a, b));
    html += top ? `<mark class="hl c-${top.color}" data-hl="${top.id}">${seg}</mark>` : seg;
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
    if (!range.intersectsNode(el)) continue;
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
