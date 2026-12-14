// (CSS is loaded by app/layout.js)
import { db, toc, hashFile, fileUrl, setSaveErrorHandler, logout } from './db.js';
import { migrateLocalBooks } from './migrate.js';
import { loadPdf, extractPage, resolveDest, EXTRACT_VERSION, pdfjsLib } from './pdfText.js';
import { settings, saveSettings, applySettings, setTheme, toggleDark, FONTS } from './settings.js';
import { lookup, renderResult, cambridgeUrl } from './dictionary.js';
import { paintParagraph, selectionToParts, newId } from './highlights.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));

const vp = $('#viewport');
const textView = $('#text-view');
const pageView = $('#page-view');
const ctxMenu = $('#ctx-menu');
const dictPopup = $('#dict-popup');

applySettings();

let toastTimer;
function toast(msg, ms = 2400) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

/* =====================================================================
   LIBRARY
   ===================================================================== */

async function renderShelf() {
  const books = (await db.getAll('books')).sort((a, b) => (b.lastOpenedAt || b.addedAt) - (a.lastOpenedAt || a.addedAt));
  $('#shelf-title').hidden = !books.length;
  $('#shelf').innerHTML = books.map((b) => {
    const pct = b.pageCount ? Math.round(((b.lastPage || 1) / b.pageCount) * 100) : 0;
    const where = (b.lastPage || 1) > 1 ? `Page ${b.lastPage} of ${b.pageCount}` : `${b.pageCount} pages · not started`;
    return `
      <div class="book-card" data-id="${esc(b.id)}" tabindex="0">
        <div class="cover">${b.cover ? `<img src="${b.cover}" alt="" />` : '<div class="cover-ph">PDF</div>'}</div>
        <div class="book-name" title="${esc(b.name)}">${esc(b.name)}</div>
        <div class="book-meta">${where}</div>
        <div class="book-progress"><div style="width:${pct}%"></div></div>
        <button class="del" title="Remove from library">✕</button>
      </div>`;
  }).join('');
}

async function renderCover(pdf) {
  try {
    const page = await pdf.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: 260 / base.width });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    return canvas.toDataURL('image/jpeg', 0.8);
  } catch {
    return null;
  }
}

async function importFiles(files) {
  let lastId = null;
  const added = [];
  for (const file of files) {
    if (!/pdf$/i.test(file.type) && !/\.pdf$/i.test(file.name)) { toast(`${file.name} is not a PDF`); continue; }
    toast(`Importing ${file.name}…`, 60000);
    try {
      const id = await hashFile(file);
      const existing = await db.get('books', id);
      if (!existing) {
        const pdf = await loadPdf(new Uint8Array(await file.arrayBuffer()));
        let name = file.name.replace(/\.pdf$/i, '');
        try {
          const t = (await pdf.getMetadata())?.info?.Title?.trim();
          if (t && t.length > 2 && !/untitled|microsoft word|\.(docx?|html?|txt|tex)$/i.test(t)) name = t;
        } catch { /* no metadata */ }
        const cover = await renderCover(pdf);
        const pageCount = pdf.numPages;
        pdf.close();
        // details first, then the file (the server only accepts files for known books)
        await db.put('books', { id, name, fileName: file.name, size: file.size, addedAt: Date.now(), pageCount, lastPage: 1, cover });
      }
      if (!existing?.hasFile) {
        toast(`Uploading ${file.name} (${(file.size / 1048576).toFixed(1)} MB)…`, 600000);
        await db.put('files', { id, blob: file });
      }
      lastId = id;
      if (!existing) added.push({ id, file });
      toast(`Added ${file.name}`);
    } catch (err) {
      console.error(err);
      toast(err?.name === 'PasswordException' ? 'This PDF is password-protected' : `Could not open ${file.name}`);
    }
  }
  await renderShelf();
  if (files.length === 1 && lastId) openBook(lastId);
  // books added but not opened: read their text now, so DeepSeek writes their contents
  // right after the upload (the opened book does this itself)
  else for (const b of added) prepareQueue.push(b);
  prepareInBackground();
}

/* Reading a book's text in the background and saving it, as opening the book would.
   Saving the text is what has the server ask DeepSeek for the table of contents. */
const prepareQueue = [];
let preparingInBackground = false;
async function prepareInBackground() {
  if (preparingInBackground) return;
  preparingInBackground = true;
  while (prepareQueue.length) {
    const { id, file } = prepareQueue.shift();
    let pdf;
    try {
      if (await db.get('textcache', id)) continue; // already done (e.g. the book was opened)
      pdf = await loadPdf(new Uint8Array(await file.arrayBuffer()));
      const pages = [];
      for (let n = 1; n <= pdf.numPages; n++) pages.push(await extractPage(pdf, n));
      const outline = (await readOutline(pdf)).map((o) => ({ title: o.title, page: o.page, depth: o.depth }));
      if (!(await db.get('textcache', id))) await db.put('textcache', { id, v: EXTRACT_VERSION, pages, outline });
    } catch (err) {
      // the text is read when the book is opened instead
      console.warn('prepare', file.name, err);
    } finally {
      pdf?.close();
    }
  }
  preparingInBackground = false;
}

$('#file-input').addEventListener('change', (e) => { importFiles([...e.target.files]); e.target.value = ''; });

$('#shelf').addEventListener('click', async (e) => {
  const card = e.target.closest('.book-card');
  if (!card) return;
  if (e.target.closest('.del')) {
    const book = await db.get('books', card.dataset.id);
    if (confirm(`Remove “${book?.name}” and its highlights from the library?`)) {
      await db.deleteBook(card.dataset.id);
      renderShelf();
    }
    return;
  }
  openBook(card.dataset.id);
});
$('#shelf').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.classList.contains('book-card')) openBook(e.target.dataset.id);
});

// drag & drop anywhere on the library screen
const dz = $('#dropzone');
window.addEventListener('dragover', (e) => { e.preventDefault(); if (!$('#library').hidden) dz.classList.add('over'); });
window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) dz.classList.remove('over'); });
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dz.classList.remove('over');
  const files = [...(e.dataTransfer?.files || [])];
  if (files.length) importFiles(files);
});

/* =====================================================================
   READER STATE
   ===================================================================== */

const R = {
  token: 0,
  book: null,
  pdf: null,
  pages: [],          // pages[n] = text blocks, then pictures (see pdfText.js; 1-based)
  ready: [],          // ready[n] = { promise, resolve }
  highlights: new Map(),
  byPara: new Map(),  // "page:para" -> [hl]
  edges: new Map(),   // running header/footer text -> the pages it was seen on
  current: 1,
  textSecs: [],
  origSecs: [],
  origScale: 1,
  origBase: null,     // page-1 size at scale 1
  origGen: 0,
  rendered: new Map(), // Original view: page -> its drawing ({ task, cancelled }), drawn or being drawn
  nearOrig: new Set(), // Original view: pages on or near the screen
  observer: null,
  nearText: new Set(), // Text view: pages on or near the screen
  mounted: new Set(),  // Text view: pages whose paragraphs are built (the rest are empty boxes of about their size)
  estK: 1,             // how real page heights compare with the estimates, learnt as pages are built
  est: { raw: 0, real: 0 },
};

const N = () => R.count || 0; // pages in the open book (0: none open)

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

/* Open a book from the shelf. The card shows a spinner at once (the PDF can take a few
   seconds to download on a phone), and more taps on it meanwhile are ignored. */
let openingId = null;
async function openBook(id) {
  if (openingId === id) return;
  openingId = id;
  const card = [...document.querySelectorAll('.book-card')].find((c) => c.dataset.id === id);
  card?.classList.add('opening');
  try {
    await loadBook(id);
  } finally {
    if (openingId === id) openingId = null;
    card?.classList.remove('opening');
  }
}

async function loadBook(id) {
  // the saved table of contents is asked for at once, alongside the book and its PDF
  const savedToc = toc.get(id).catch(() => null);
  // the saved text is asked for at once too; it is what Text mode shows
  const savedText = db.get('textcache', id).catch(() => null);
  const book = await db.get('books', id);
  if (!book || book.hasFile === false) { toast('Book not found'); return; }
  closeReader();
  const token = ++R.token;

  // The PDF is opened from the server in parts, not downloaded whole first (see loadPdf).
  // When the book's text is saved, Text mode needs nothing from the PDF but its pictures:
  // the text is shown as soon as it arrives and the PDF opens alongside. Only the parts
  // of the pages shown are then ever fetched; otherwise the rest of the file follows in
  // the background, for reading every page's text.
  const textIsSaved = book.textVersion === EXTRACT_VERSION && book.pageCount > 0;
  const pdfOpening = loadPdf(null, {
    url: fileUrl(id),
    onDemand: textIsSaved,
    onNetworkError: () => { if (token === R.token) toast('Part of the book could not be downloaded. Check your connection and open the book again.', 6000); },
  });
  pdfOpening.catch((err) => {
    console.error(err);
    if (token === R.token) toast(err?.name === 'PasswordException' ? 'This PDF is password-protected' : 'Could not open this PDF');
  });
  R.pdfReady = pdfOpening.then((pdf) => {
    if (token !== R.token) { pdf.close(); throw new Error('closed'); }
    return pdf;
  });
  R.pdfReady.catch(() => {});
  let count = textIsSaved ? book.pageCount : 0;
  if (!count) {
    // the page count comes from the PDF itself
    try { count = (await R.pdfReady).numPages; } catch { return; }
  }

  R.book = book;
  R.count = count;
  book.lastOpenedAt = Date.now();
  db.put('books', book);
  // the saved spot: the page at the top of the screen and how far down it was
  R.restore = {
    page: clamp(book.lastAnchorPage || book.lastPage || 1, 1, count),
    offset: book.lastOffset || 0,
  };
  R.current = R.restore.page;

  $('#library').hidden = true;
  $('#reader').hidden = false;
  $('#book-title').textContent = book.name;
  document.title = `${book.name} · Book Reader`;
  $('#page-count').textContent = count;
  $('#page-input').max = count;

  for (const h of await db.byBook(id)) indexHighlight(h);
  if (token !== R.token) return;

  R.ready = Array.from({ length: count + 1 }, deferred);
  buildTextSkeleton();

  // Resume exactly where the reader left off: page + position inside the page.
  // The page's real height is only known once it has loaded, so the position is
  // applied again at that point unless the user has started moving around.
  R.restoring = true;
  const { page: startPage, offset: startOffset } = R.restore;
  const reapply = async () => {
    await document.fonts.ready; // the book font changes line heights once it has loaded
    if (token !== R.token || !R.restoring) return;
    requestAnimationFrame(() => {
      if (token !== R.token || !R.restoring) return;
      goToPage(startPage, { offset: startOffset });
      R.restoring = false;
    });
  };
  const openedInOriginal = settings.mode === 'original';
  setMode(settings.mode);
  goToPage(startPage, { offset: startOffset });
  if (!openedInOriginal) R.ready[startPage].promise.then(reapply);

  // what needs the PDF itself: the Original view, pictures, bookmarks
  R.outlineReady = R.pdfReady.then((pdf) => loadOutline(token, pdf), () => {});
  R.pdfReady.then(async (pdf) => {
    R.pdf = pdf;
    await buildOriginalSkeleton(token);
    if (token !== R.token || settings.mode !== 'original') return;
    // in the Original view now: go to the reading spot, which can be drawn only now
    const a = R.restoring ? R.restore : { page: R.current, offset: 0 };
    goToPage(a.page, { offset: a.offset });
    if (openedInOriginal && R.restoring) renderOriginalPage(startPage).then(reapply);
  }, () => {});

  startExtraction(token, savedText);
  peekAiToc(token, savedToc);
  setTimeout(() => { if (token === R.token) R.restoring = false; }, openedInOriginal ? 15000 : 6000);
  if ((book.lastPage || 1) > 1 || startOffset > 0) toast(`Resumed at page ${book.lastPage || startPage}`);
}

// any deliberate navigation by the user cancels the pending resume
function userMoved() { R.restoring = false; }
for (const ev of ['wheel', 'touchstart', 'mousedown']) vp.addEventListener(ev, userMoved, { passive: true });

function closeReader() {
  R.token++;
  R.observer?.disconnect();
  R.observer = null;
  R.textObserver?.disconnect();
  R.textObserver = null;
  R.figObserver?.disconnect();
  R.figObserver = null;
  R.figResize?.disconnect();
  R.figResize = null;
  R.pdf?.close();
  Object.assign(R, {
    book: null, pdf: null, pdfReady: null, count: 0, pages: [], ready: [], highlights: new Map(), byPara: new Map(), edges: new Map(), outline: null, printedToc: null, aiToc: null, aiState: null, aiAsked: false, textSaved: null, outlinePlaced: false,
    textSecs: [], origSecs: [], rendered: new Map(), nearOrig: new Set(), origBase: null, restoring: false,
    nearText: new Set(), mounted: new Set(), estK: 1, est: { raw: 0, real: 0 },
  });
  textView.innerHTML = '';
  pageView.innerHTML = '';
  hideMenus();
  closePanels();
  setStatus('');
}

function backToLibrary() {
  saveProgressNow();
  closeReader();
  $('#reader').hidden = true;
  $('#library').hidden = false;
  document.title = 'Book Reader';
  renderShelf();
}

function setStatus(s) { $('#load-status').textContent = s; }

/* =====================================================================
   TEXT (REFLOW) VIEW
   ===================================================================== */

function buildTextSkeleton() {
  R.figObserver = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      R.figObserver.unobserve(e.target);
      renderFigure(e.target);
    }
  }, { root: vp, rootMargin: '800px 0px' });
  // a drawn picture keeps its words lined up when the column width or font size changes
  R.figResize = new ResizeObserver((entries) => {
    for (const e of entries) if (e.target.baseWidth) e.target.style.setProperty('--k', e.target.clientWidth / e.target.baseWidth);
  });
  // a page's paragraphs are built only when it comes near the screen
  R.textObserver = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const n = +e.target.dataset.page;
      if (e.isIntersecting) { R.nearText.add(n); mountTextPage(n); } else R.nearText.delete(n);
    }
  }, { root: vp, rootMargin: '1500px 0px' });
  const frag = document.createDocumentFragment();
  R.textSecs = [null];
  for (let n = 1; n <= N(); n++) {
    const sec = document.createElement('section');
    sec.className = 'page-sec';
    sec.dataset.page = n;
    sec.innerHTML = `<div class="page-marker"><span>${n}</span></div><div class="page-body"><div class="loading-lines"><i></i><i></i><i></i><i></i></div></div>`;
    frag.append(sec);
    R.textSecs.push(sec);
    R.textObserver.observe(sec);
  }
  textView.append(frag);
}

/* ---- Pages away from the screen: an empty box of about the page's height ----
   Building every paragraph of a long book at once makes opening it stall, so a page
   is built when it comes near the screen (see mountTextPage). Until then it is an
   empty box whose height is estimated from its text, and the estimate is corrected
   by how tall the pages built so far really are. */

/** The text column's width and the reading font's size and line height, in px (null when hidden). */
function textMetrics() {
  const cs = getComputedStyle(textView);
  const w = textView.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  if (!(w > 0)) return null;
  const fs = parseFloat(cs.fontSize) || 18;
  return { w, fs, lh: parseFloat(cs.lineHeight) || fs * 1.6 };
}

/** A page's height from its text (px), before correction. */
function estimateBody(blocks, m) {
  if (!blocks.length) return 3 * m.fs;
  const perLine = Math.max(8, m.w / (m.fs * 0.5)); // letters per line
  let h = 0;
  for (const b of blocks) {
    if (b.type === 'img') {
      const [x0, y0, x1, y1] = b.box;
      const w = Math.min(m.w, ((x1 - x0) / 10) * m.fs); // as makeFigure sizes it
      h += (x1 > x0 ? (w * (y1 - y0)) / (x1 - x0) : 0) + 2.2 * m.fs;
      continue;
    }
    if (b.fig || (b.edge && isRunning(edgeKey(b.text)))) continue; // not shown
    const lines = b.text.split('\n').reduce((sum, l) => sum + Math.max(1, Math.ceil(l.length / perLine)), 0);
    h += b.type === 'h' ? (lines * 1.3 + 2) * 1.28 * m.fs : lines * m.lh + 0.85 * m.fs;
  }
  return h;
}

function placeEstimate(n, m) {
  const sec = R.textSecs[n];
  const body = sec.querySelector('.page-body');
  sec.classList.add('est');
  body.replaceChildren();
  body.style.height = `${Math.max(24, Math.round(m ? estimateBody(R.pages[n], m) * R.estK : 600))}px`;
}

/** Size the empty boxes again (the font, its size or the column width changed). */
function refreshEstimates() {
  const m = textMetrics();
  if (!m) return;
  for (let n = 1; n < R.textSecs.length; n++) if (R.pages[n] && !R.mounted.has(n)) placeEstimate(n, m);
}

/* A page above the screen that changes height would push the text being read up or
   down: move the scroll position by the same amount. */
function keepSteady(sec, change) {
  const visibleText = settings.mode === 'text' && settings.layout === 'scroll';
  const before = sec.offsetHeight;
  const wasAbove = visibleText && sec.offsetTop + before <= vp.scrollTop + 1;
  change();
  if (wasAbove) vp.scrollTop += sec.offsetHeight - before;
}

/** Build a page's paragraphs and pictures (once its text is known and it is near the screen). */
function mountTextPage(n) {
  const blocks = R.pages[n];
  const sec = R.textSecs[n];
  if (!blocks || !sec || R.mounted.has(n)) return;
  R.mounted.add(n);
  const m = sec.offsetParent ? textMetrics() : null;
  const body = sec.querySelector('.page-body');
  keepSteady(sec, () => {
    sec.classList.remove('est');
    body.style.height = '';
    if (blocks.length) body.replaceChildren(...pageElements(n, blocks));
    else body.innerHTML = '<div class="blank-page">Blank page</div>';
    sec.classList.add('loaded');
  });
  // learn how far off the estimates are (pictures take their size when drawn, so pages with them are left out)
  if (m && blocks.length && !blocks.some((b) => b.type === 'img')) {
    R.est.raw += estimateBody(blocks, m);
    R.est.real += body.offsetHeight;
    if (R.est.raw > 0) R.estK = clamp(R.est.real / R.est.raw, 0.4, 2.5);
  }
  R.ready[n]?.resolve();
}

function makeBlock(n, j, b) {
  const el = document.createElement(b.type === 'h' ? 'h3' : 'p');
  el.className = 'blk';
  if (b.a) el.classList.add(`al-${b.a}`);
  if (b.ind) el.classList.add(`ind-${b.ind}`);
  if (b.bx) el.classList.add('boxed');
  el.dataset.page = n;
  el.dataset.para = j;
  paintParagraph(el, b.text, R.byPara.get(`${n}:${j}`), b.s, linksOf(b));
  if (b.fig) el.hidden = true; // text inside a drawing or table: shown (and selectable) in the picture
  if (b.edge) {
    el.dataset.edge = edgeKey(b.text);
    if (isRunning(el.dataset.edge)) el.classList.add('running');
  }
  return el;
}

/* Running headers and footers ("12  THE DICTATOR'S HANDBOOK") repeat at the
   top or bottom of page after page; once one has been seen on 3 pages within 8
   pages it is hidden everywhere, so the text flows from page to page. (A chapter
   label such as "Chapter 4" also repeats, but far apart, so it stays.) */
// compared by their letters only (page numbers change, and may sit on either side), and
// by their first 16 letters too (a header may end in the section name: "MY BOOK 03 / THE MODEL").
// Short lines ("Chapter 4", "Version 2.16") are never treated as headers.
const edgeKey = (text) => text.toLowerCase().replace(/[^\p{L}]+/gu, '');
const edgeKeys = (key) => (key.length < 12 ? [] : key.length > 24 ? [key, `${key.slice(0, 16)}…`] : [key]);
const repeats = (pages) => pages.some((p, i) => i + 2 < pages.length && pages[i + 2] - p <= 8);
const isRunning = (key) => edgeKeys(key).some((k) => repeats(R.edges.get(k) || []));

function countEdges(n, blocks) {
  const keys = new Set(blocks.filter((b) => b.edge && !b.fig).flatMap((b) => edgeKeys(edgeKey(b.text))));
  let changed = false;
  for (const k of keys) {
    const pages = R.edges.get(k) || [];
    const was = repeats(pages);
    pages.push(n);
    pages.sort((a, b) => a - b);
    R.edges.set(k, pages);
    if (!was && repeats(pages)) changed = true;
  }
  if (changed) {
    for (const el of textView.querySelectorAll('.blk[data-edge]')) if (isRunning(el.dataset.edge)) el.classList.add('running');
  }
}

/* Highlights are stored against a paragraph number and character range. When
   a newer version of the text extraction splits a page differently, find each
   highlight's text again and move it there (splitting it if it now spans two
   paragraphs). */
function reanchorHighlights(n, blocks) {
  const list = [...R.highlights.values()].filter((h) => h.page === n);
  if (!list.length) return;
  const flat = (t) => t.replace(/\s/g, ' ');
  const texts = blocks.map((b) => (b.type === 'img' ? '' : flat(b.text)));
  const starts = [];
  let all = '';
  texts.forEach((t, j) => { starts[j] = all.length; all += t + ' '; });
  const blockAt = (i) => { let j = 0; while (j + 1 < starts.length && starts[j + 1] <= i) j++; return j; };
  for (const h of list) {
    const want = flat(h.text || '');
    if (!want || texts[h.para]?.slice(h.start, h.end) === want) continue; // still in place
    let best = null;
    for (let i = all.indexOf(want); i >= 0; i = all.indexOf(want, i + 1)) {
      const j = blockAt(i);
      const cost = Math.abs(j - h.para) * 1e6 + Math.abs(i - starts[j] - h.start);
      if (!best || cost < best.cost) best = { i, cost };
    }
    if (!best) {
      // the text itself changed: keep the highlight in the list, but don't paint it on the wrong words
      const k = `${h.page}:${h.para}`;
      const rest = (R.byPara.get(k) || []).filter((x) => x.id !== h.id);
      if (rest.length) R.byPara.set(k, rest); else R.byPara.delete(k);
      continue;
    }
    const end = best.i + want.length;
    const parts = [];
    for (let j = blockAt(best.i); j <= blockAt(end - 1); j++) {
      let a = Math.max(best.i, starts[j]) - starts[j];
      let e = Math.min(end, starts[j] + texts[j].length) - starts[j];
      while (a < e && texts[j][a] === ' ') a++;
      while (e > a && texts[j][e - 1] === ' ') e--;
      if (e > a) parts.push({ para: j, start: a, end: e, text: blocks[j].text.slice(a, e) });
    }
    if (!parts.length) continue;
    unindexHighlight(h);
    h.group ||= h.id;
    parts.forEach((p, k) => {
      const rec = k === 0 ? Object.assign(h, p) : { ...h, ...p, id: newId() };
      indexHighlight(rec);
      db.put('highlights', rec);
    });
  }
}

/* A picture from the PDF: a placeholder of the right shape, drawn from the
   page itself when it comes near the screen. */
function makeFigure(n, f) {
  const fig = document.createElement('figure');
  fig.className = 'pdf-fig';
  fig.dataset.page = n;
  const [x0, y0, x1, y1] = f.box;
  fig.box = f.box;
  // ~10 PDF points per em: pictures grow and shrink with the reading font size
  fig.style.width = `min(100%, ${((x1 - x0) / 10).toFixed(1)}em)`;
  fig.style.aspectRatio = `${x1 - x0} / ${y1 - y0}`;
  R.figObserver?.observe(fig);
  return fig;
}

async function renderFigure(fig) {
  const token = R.token;
  const n = +fig.dataset.page;
  try {
    const pdf = R.pdf || (await R.pdfReady);
    const page = await pdf.getPage(n);
    if (token !== R.token) return;
    const box = fig.box;
    const viewport = page.getViewport({ scale: (fig.clientWidth || 300) / (box[2] - box[0]) });
    // (pdf.js v6 has no convertToViewportRectangle)
    const [ax, ay] = viewport.convertToViewportPoint(box[0], box[1]);
    const [bx, by] = viewport.convertToViewportPoint(box[2], box[3]);
    const left = Math.min(ax, bx), top = Math.min(ay, by);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(Math.abs(bx - ax) * dpr));
    canvas.height = Math.max(1, Math.round(Math.abs(by - ay) * dpr));
    await page.render({
      canvasContext: canvas.getContext('2d'),
      viewport,
      transform: [dpr, 0, 0, dpr, -left * dpr, -top * dpr],
    }).promise;
    if (token !== R.token) return;
    fig.style.aspectRatio = ''; // the canvas has the true shape (rotated pages)
    fig.replaceChildren(canvas);
    fig.classList.add('ready');
    fig.baseWidth = fig.clientWidth;
    fig.style.setProperty('--k', 1);
    R.figResize?.observe(fig);

    // the picture's own words, invisible on top of it: they can be selected, copied and looked up
    const content = await page.getTextContent();
    if (token !== R.token) return;
    const inBox = (it) => {
      const [, , , , x, y] = it.transform;
      return x >= box[0] - 2 && x <= box[2] + 2 && y >= box[1] - 2 && y <= box[3] + 2;
    };
    const items = content.items.filter((it) => it.str !== undefined && inBox(it));
    if (!items.some((it) => it.str.trim())) return;
    const holder = document.createElement('div');
    holder.className = 'fig-text';
    holder.style.width = `${viewport.width}px`;
    holder.style.height = `${viewport.height}px`;
    holder.style.setProperty('--x', `${-left}px`);
    holder.style.setProperty('--y', `${-top}px`);
    holder.style.setProperty('--scale-factor', viewport.scale);
    const tl = document.createElement('div');
    tl.className = 'textLayer';
    holder.append(tl);
    fig.append(holder);
    await new pdfjsLib.TextLayer({ textContentSource: { ...content, items }, container: tl, viewport }).render();
  } catch (err) {
    console.warn('picture on page', n, err?.name, err?.message);
  }
}

/** Text blocks in reading order, with each picture placed before the first block below it. */
function pageElements(n, blocks) {
  const text = [];
  const figs = [];
  blocks.forEach((b, j) => (b.type === 'img' ? figs.push(b) : text.push([b, j])));
  const before = text.map(() => []);
  const after = [];
  for (const f of figs) {
    const [fx0, , fx1, fy1] = f.box;
    const below = ([b]) => b.box && !b.fig && b.box[1] <= fy1 + 2;
    let i = text.findIndex((t) => below(t) && t[0].box[2] > fx0 && t[0].box[0] < fx1); // same column
    if (i < 0) i = text.findIndex(below);
    (i < 0 ? after : before[i]).push(makeFigure(n, f));
  }
  return [...text.flatMap(([b, j], i) => [...before[i], makeBlock(n, j, b)]), ...after];
}

/** A page's text has been read: build it if it is near the screen, else size its box. */
function fillPage(n, blocks) {
  reanchorHighlights(n, blocks);
  countEdges(n, blocks);
  R.pages[n] = blocks;
  const sec = R.textSecs[n];
  if (!sec) return;
  if (R.nearText.has(n)) mountTextPage(n);
  else keepSteady(sec, () => placeEstimate(n, textMetrics()));
}

/** The whole book's saved text at once: every page gets its estimated box in one go
    (no measuring between pages), then the reading spot is put back. */
function fillSavedPages(pages) {
  const a = settings.mode === 'text' && settings.layout === 'scroll' ? readingAnchor() : null;
  pages.forEach((blocks, i) => {
    reanchorHighlights(i + 1, blocks);
    countEdges(i + 1, blocks);
    R.pages[i + 1] = blocks;
  });
  const m = textMetrics();
  for (let n = 1; n < R.textSecs.length; n++) if (R.pages[n]) placeEstimate(n, m);
  if (a) {
    const sec = R.textSecs[a.page];
    vp.scrollTop = sec.offsetTop + a.offset * sec.offsetHeight - 12;
  }
  for (const n of R.nearText) mountTextPage(n);
}

async function startExtraction(token, savedText) {
  const total = N();
  const cached = await savedText;
  if (token !== R.token) return;
  if (cached?.v === EXTRACT_VERSION && cached.pages?.length === total) {
    fillSavedPages(cached.pages);
    bookTextReady();
    return;
  }
  let pdf;
  try { pdf = await R.pdfReady; } catch { return; } // every page's text is read from the PDF
  if (token !== R.token) return;
  const order = [...new Set([R.current, R.current + 1, R.current + 2, ...Array.from({ length: total }, (_, i) => i + 1)])]
    .filter((n) => n >= 1 && n <= total);
  let done = 0, failed = false;
  for (const n of order) {
    if (token !== R.token) return;
    let blocks = [];
    try {
      blocks = await extractPage(pdf, n);
    } catch (err) {
      // show the page as a picture rather than leave a hole; try again next time the book opens
      console.warn('page', n, err);
      failed = true;
      blocks = await pdf.getPage(n).then((p) => [{ type: 'img', box: [...p.view] }], () => []);
    }
    if (token !== R.token) return;
    fillPage(n, blocks);
    done++;
    if (done % 5 === 0 || done === total) setStatus(done < total ? `Preparing text ${done}/${total}` : '');
    if (done % 25 === 0) refreshContents(); // chapters found so far
  }
  setStatus('');
  if (!failed) {
    // saving the text also starts DeepSeek on the table of contents (shown the bookmarks)
    await R.outlineReady;
    if (token !== R.token) return;
    const outline = (R.outline || []).map((o) => ({ title: o.title, page: o.page, depth: o.depth }));
    R.textSaved = db.put('textcache', { id: R.book.id, v: EXTRACT_VERSION, pages: R.pages.slice(1), outline });
  }
  bookTextReady();
}

/* =====================================================================
   CONTENTS: the book's chapters and sections, and links inside the text
   ===================================================================== */

const linksOf = (b) => (b.auto ? [...(b.ln || []), ...b.auto] : b.ln);

/** The PDF's own bookmarks (outline), if it has them. */
async function loadOutline(token, pdf) {
  const items = await readOutline(pdf);
  if (token !== R.token) return;
  R.outline = items;
  refreshContents();
}

/** A PDF's bookmarks, tidied: [{ title, depth, page, top }]. */
async function readOutline(pdf) {
  const items = [];
  try {
    const walk = async (nodes, depth) => {
      for (const node of nodes || []) {
        const title = String(node.title || '').replace(/\s+/g, ' ').trim();
        const to = node.dest ? await resolveDest(pdf, node.dest) : null;
        if (title && to) items.push({ title, depth: Math.min(depth, 3), page: to.page, top: to.top });
        await walk(node.items, depth + 1);
      }
    };
    await walk(await pdf.getOutline(), 0);
  } catch (err) {
    console.warn('outline', err);
  }
  return tidyOutline(items);
}

const FRONT_MATTER = /^(title( page)?|half[- ]?title( page)?|copyright( page)?|epigraph|dedication|cover( page)?|frontispiece|also by\b.*|(table of )?contents|praise for\b.*|newsletter|about the publisher)$/i;
const NUMBERED = /^(\d{1,3}|chapter\s+[\divxlc]+|[ivxlc]{1,6})[\s.:)\-–—]/i;

/* Bookmarks as many books have them: one flat list, a part's title split in two entries,
   the title page and copyright listed. Tidied: those pages dropped, the two entries made
   one ("The 1st Law: Make It Obvious"), and numbered chapters placed under their part. */
function tidyOutline(items) {
  const out = [];
  for (const it of items) {
    if (FRONT_MATTER.test(it.title)) continue;
    const prev = out.at(-1);
    if (prev && prev.page === it.page && prev.depth === it.depth && prev.top != null && it.top != null
      && Math.abs(prev.top - it.top) < 2 && !NUMBERED.test(it.title) && !NUMBERED.test(prev.title) && !/[:?.!]$|: /.test(prev.title)) {
      prev.title = `${prev.title}: ${it.title}`;
      continue;
    }
    out.push({ ...it });
  }
  const top = out.filter((it) => it.depth === 0);
  if (top.filter((it) => NUMBERED.test(it.title)).length >= 3 && top.some((it) => !NUMBERED.test(it.title))) {
    let inPart = false;
    let shift = 0;
    out.forEach((it, i) => {
      if (it.depth > 0) { it.depth = Math.min(3, it.depth + shift); return; }
      if (NUMBERED.test(it.title)) {
        it.depth = shift = inPart ? 1 : 0;
      } else {
        // a part: an unnumbered entry with numbered chapters right after it
        const next = out.slice(i + 1).find((x) => x.depth === 0);
        inPart = !!next && NUMBERED.test(next.title);
        shift = 0;
      }
    });
  }
  return out;
}
/** A block's words without its note numbers (superscripts). */
function plainText(b) {
  let t = b.text;
  const sups = (b.s || []).filter((r) => /sup/.test(r[2])).sort((x, y) => y[0] - x[0]);
  for (const [a, z] of sups) t = t.slice(0, a) + t.slice(z);
  return t;
}

/** Without bookmarks: the headings found in the text, the biggest ones at the top level. */
function headingItems() {
  const out = [];
  R.pages.forEach((blocks, n) => blocks?.forEach((b) => {
    if (b.type !== 'h' || b.fig || (b.edge && isRunning(edgeKey(b.text)))) return;
    const title = plainText(b).replace(/\s+/g, ' ').trim();
    if ((title.match(/\p{L}/gu) || []).length < 3 || title.length > 120) return;
    out.push({ title, page: n, top: b.box[1], z: b.z || 1.2 });
  }));
  const sizes = [...new Set(out.map((i) => Math.round(i.z * 5) / 5))].sort((a, b) => b - a);
  for (const i of out) {
    i.depth = /^(part|chapter|book)\b/i.test(i.title) ? 0 : Math.min(2, sizes.indexOf(Math.round(i.z * 5) / 5));
  }
  return out;
}

// DeepSeek's table of contents, else the PDF's bookmarks, else the book's own printed
// contents page, else the headings found in the text
const contentsItems = () => (R.aiToc?.length ? R.aiToc
  : R.outline?.length ? R.outline : R.printedToc?.length >= 5 ? R.printedToc : headingItems());

function refreshContents() {
  if ($('#contents-panel').hidden || !N()) return;
  const items = contentsItems();
  R.tocItems = items;
  const current = currentChapter(items);
  const q = $('#toc-filter').value.trim().toLowerCase();
  const shown = items.map((it, i) => [it, i]).filter(([it]) => !q || it.title.toLowerCase().includes(q));
  const reading = R.pages.filter(Boolean).length < N();
  showTocSource();
  $('#toc-list').innerHTML = shown.length
    ? shown.map(([it, i]) => `<a href="#" class="toc-item d${it.depth}${i === current ? ' current' : ''}" data-i="${i}">
        <span class="toc-title">${esc(it.title)}</span><span class="toc-page">${it.page}</span></a>`).join('')
      + (reading && !R.outline?.length && !R.aiToc ? '<p class="hint">Still reading the book: more chapters will appear.</p>' : '')
    : `<p class="hint">${q ? 'No chapter matches.' : reading ? 'Reading the book to find its chapters…' : 'This book has no chapters or headings to list.'}</p>`;
  if (!q) $('#toc-list .current')?.scrollIntoView({ block: 'center' });
}

/** The chapter being read: the last one that starts at or before this page. */
function currentChapter(items) {
  let current = -1;
  items.forEach((it, i) => { if (it.page <= R.current && (current < 0 || it.page >= items[current].page)) current = i; });
  return current;
}

function markCurrentChapter() {
  if ($('#contents-panel').hidden || !R.tocItems) return;
  const i = currentChapter(R.tocItems);
  const was = $('#toc-list .current');
  if (was && +was.dataset.i === i) return;
  was?.classList.remove('current');
  const now = $(`#toc-list .toc-item[data-i="${i}"]`);
  now?.classList.add('current');
  const list = $('#toc-list');
  if (now && !list.matches(':hover')) {
    const r = now.getBoundingClientRect(), l = list.getBoundingClientRect();
    if (r.top < l.top || r.bottom > l.bottom) list.scrollTop += r.top - l.top - l.height / 2;
  }
}

/** Go to a place in the book: a page, and the height on it (PDF units) where a chapter starts. */
async function jumpTo(page, top = null) {
  userMoved();
  page = clamp(page, 1, N());
  if (settings.mode !== 'text') {
    const offset = top == null || !R.origBase ? 0 : clamp(1 - top / R.origBase.height, 0, 0.95);
    goToPage(page, { offset });
    return;
  }
  goToPage(page);
  textView.querySelectorAll('.blk.arrived').forEach((x) => x.classList.remove('arrived'));
  if (top == null) return;
  await R.ready[page]?.promise;
  // the text block at that height (or the first one below it)
  let best = null;
  R.pages[page]?.forEach((b, j) => {
    if (b.type === 'img' || b.fig || !b.box) return;
    if (b.box[1] <= top + 4 && (!best || b.box[1] > best.top)) best = { top: b.box[1], j };
  });
  const el = best && R.textSecs[page]?.querySelector(`.blk[data-para="${best.j}"]`);
  if (!el || el.classList.contains('running')) return;
  requestAnimationFrame(() => {
    vp.scrollTop += el.getBoundingClientRect().top - vp.getBoundingClientRect().top - 16;
    pinPage(page);
    el.classList.remove('arrived');
    void el.offsetWidth;
    el.classList.add('arrived');
  });
}

$('#toc-list').addEventListener('click', (e) => {
  const a = e.target.closest('.toc-item');
  if (!a) return;
  e.preventDefault();
  const it = R.tocItems?.[+a.dataset.i];
  if (!it) return;
  jumpTo(it.page, it.top);
  if (window.innerWidth < 700) closePanels();
  else { $$('.toc-item.current').forEach((x) => x.classList.remove('current')); a.classList.add('current'); }
});
$('#toc-filter').addEventListener('input', refreshContents);

// links in the text: contents entries, note references, web addresses
textView.addEventListener('click', (e) => {
  const a = e.target.closest('a.pdf-link[data-page]');
  if (!a || !window.getSelection()?.isCollapsed) return;
  e.preventDefault();
  jumpTo(+a.dataset.page, a.dataset.top === '' ? null : +a.dataset.top);
});

/* A contents page without links of its own: its entries that match a heading
   later in the book become links to it (only on pages with several matches).
   Those entries, in order, also make the chapter list when there are no bookmarks. */
const CHAPTER_WORD = /^(chapter|part|book|section|lesson|unit)\s+([\divxlc]+|[a-z]+)\b\s*[-–—:.]?\s*/i;
const tocTitle = (t) => {
  t = t.replace(/(\s*[.·…])+\s*\d+\s*$/, '').trim(); // dot leaders and a page number
  if (t.split(/\s+/).length >= 3) t = t.replace(/\s+\d+$/, '');
  return t;
};
const tocKey = (t) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

function linkContentsPages() {
  const heads = new Map(); // key → headings with it, in book order
  for (const h of headingItems()) {
    const k = tocKey(h.title);
    if (k.length >= 6) heads.set(k, [...(heads.get(k) || []), h]);
  }
  if (!heads.size) return;
  // the first heading after the contents page with this title ("Chapter 8 - The People in
  // Revolt" may be headed just "The People in Revolt" in the text, and in full in the notes)
  const target = (line, n) => {
    const t = tocTitle(line);
    const keys = [tocKey(t), tocKey(t.replace(CHAPTER_WORD, ''))].filter((k) => k.length >= 6);
    let best = null;
    for (const k of keys) for (const h of heads.get(k) || []) {
      if (h.page > n && (!best || h.page < best.page || (h.page === best.page && h.top > best.top))) best = h;
    }
    return best && { h: best, title: t };
  };
  const printed = [];
  let lastTarget = 0;
  R.pages.forEach((blocks, n) => {
    if (!blocks) return;
    const found = new Map();
    const entries = [];
    blocks.forEach((b, j) => {
      if (b.type === 'img' || b.fig || b.ln?.length) return;
      let off = 0;
      for (const line of b.text.split('\n')) {
        const m = target(line, n);
        if (m) {
          found.set(j, [...(found.get(j) || []), [off, off + line.length, m.h.page, m.h.top]]);
          entries.push({ title: m.title, page: m.h.page, top: m.h.top, chapter: CHAPTER_WORD.test(m.title) });
        }
        off += line.length + 1;
      }
    });
    if (entries.length < 3) return;
    for (const [j, links] of found) {
      blocks[j].auto = links;
      repaint(n, j);
    }
    // the contents pages are the ones before the chapters they list
    if (!printed.length || n < lastTarget) {
      printed.push(...entries);
      lastTarget = Math.max(lastTarget, ...entries.map((e) => e.page));
    }
  });
  // sections sit under their chapter; what comes before the first chapter stays at the top
  let inChapter = false;
  R.printedToc = printed.map((e) => {
    inChapter ||= e.chapter;
    return { title: e.title, page: e.page, top: e.top, depth: inChapter && !e.chapter ? 1 : 0 };
  });
}

/** Every page's text is in: chapters can be listed and contents pages linked. */
function bookTextReady() {
  linkContentsPages();
  refreshContents();
  const token = R.token;
  R.outlineReady?.then(() => {
    if (token !== R.token || R.outlinePlaced) return;
    R.outlinePlaced = true;
    // bookmarks pointing at the wrong page are moved to their heading
    if (R.outline?.length) R.outline = placeEntries(R.outline);
    refreshContents();
    if (!R.aiAsked) {
      R.aiAsked = true;
      loadAiToc(token);
    }
  });
}

/** Opening a book: its saved contents (shown at once), or whether DeepSeek is on. */
async function peekAiToc(token, savedToc) {
  try {
    const st = await savedToc;
    if (!st || token !== R.token || R.aiState) return;
    R.aiState = st;
    if (st.status === 'ready' && st.items?.length) R.aiToc = placeEntries(st.items.map(fromAi));
    refreshContents();
  } catch { /* shown when the text is ready */ }
}
const fromAi = (it) => ({ title: it.title, depth: it.level, page: it.page, top: null });

/* DeepSeek's table of contents. The server asks DeepSeek when the book's text is first
   saved (right after the upload) and saves the list; from then on the saved list is
   shown and DeepSeek is never asked about that book again. If that first try failed or
   found nothing, opening the book tries once more; after that it is never asked again. */
async function loadAiToc(token, { tryNow = false } = {}) {
  const id = R.book.id;
  try {
    await R.textSaved?.catch(() => {}); // saving the text is what starts the first try
    let st = await toc.get(id);
    if (token !== R.token) return;
    const hasList = st.status === 'ready' && st.items?.length;
    // one try per opening: when the text was saved just now, the server made it already
    // (the Try now button asks anyway; the server still allows only two tries in all)
    if (!hasList && (tryNow || !R.textSaved) && (st.status === 'none' || st.retry)) {
      await R.outlineReady; // DeepSeek is shown the PDF's bookmarks
      if (token !== R.token) return;
      const outline = (R.outline || []).map((o) => ({ title: o.title, page: o.page, depth: o.depth }));
      st = await toc.start(id, { outline });
      if (st.status === 'notext') st = { status: 'failed', retry: true, error: 'the book\'s text is not saved yet' };
    }
    const t0 = Date.now();
    while (st.status === 'working' && token === R.token && Date.now() - t0 < 10 * 60000) {
      R.aiState = st;
      refreshContents();
      await new Promise((r) => setTimeout(r, 3000));
      st = await toc.get(id);
    }
    if (token !== R.token) return;
    R.aiState = st;
    if (st.status === 'ready' && st.items?.length) R.aiToc = placeEntries(st.items.map(fromAi));
    refreshContents();
  } catch (err) {
    console.warn('contents', err?.message);
    if (token === R.token) { R.aiState = { status: 'failed', retry: true, error: err?.message || 'could not reach the server' }; refreshContents(); }
  }
}

/* Each entry goes to its heading: on the page it names (or next to it). An entry whose
   page doesn't have it at all (a wrong bookmark) goes to the first such heading after. */
function placeEntries(items) {
  const key = (t) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const headingLike = (b) => b.type === 'h' || (b.s || []).some(([s, e, st]) => /b/.test(st) && e - s >= b.text.trim().length * 0.9);
  const placed = items.map((it, i) => {
    const wants = [...new Set([it.title, it.title.replace(CHAPTER_WORD, ''), it.title.replace(/^\d{1,3}[\s.:)\-–—]+/, ''),
      it.title.replace(/^[^:]{1,30}:\s*/, ''), it.title.replace(/:.*$/, '')].map(key))].filter((w) => w.length >= 3);
    const fits = (b) => {
      const k = key(plainText(b));
      return k.length >= 3 && wants.some((w) => k === w
        || (k.startsWith(w) && k.length <= w.length * 1.5 + 10)
        || (w.startsWith(k) && k.length >= Math.min(8, w.length))
        || (w.includes(k) && k.length >= 8));
    };
    const blocksOf = (p) => (R.pages[p] || []).filter((b) => b.text && b.type !== 'img' && !b.fig && b.text.length < 400);
    for (const p of [it.page, it.page + 1, it.page - 1, it.page + 2]) {
      const blocks = blocksOf(p);
      const b = blocks.find((x) => headingLike(x) && fits(x)) || blocks.find(fits);
      // a bookmark's own height is kept when it is right
      if (b) return { ...it, page: p, top: p === it.page && it.top != null ? it.top : b.box[1] };
    }
    const end = Math.min(N(), Math.max(it.page + 30, items[i + 1]?.page ?? 0));
    for (let p = it.page + 3; p <= end; p++) {
      const b = blocksOf(p).find((x) => headingLike(x) && fits(x));
      if (b) return { ...it, page: p, top: b.box[1] };
    }
    return it;
  });
  // in page order (stable: entries on the same page keep their order)
  return placed.map((e, i) => [e, i]).sort((a, b) => a[0].page - b[0].page || a[1] - b[1]).map(([e]) => e);
}

/** One line above the list: where the chapters come from, and DeepSeek's progress. */
function showTocSource() {
  const el = $('#toc-source');
  const st = R.aiState?.status;
  const preparing = R.pages.filter(Boolean).length < N();
  const html = st === 'none' && preparing ? 'DeepSeek will write the table of contents once the book\'s text is ready.'
    : st === 'working' ? '<span class="spinner"></span> DeepSeek is writing the table of contents…'
    : st === 'ready' && R.aiToc ? 'Table of contents by DeepSeek'
      : (st === 'ready' || st === 'failed') && R.aiState.retry ? `${st === 'ready' ? 'DeepSeek found no chapters in this book' : `DeepSeek could not build the contents${R.aiState.error ? ` (${esc(R.aiState.error)})` : ''}`}. It will try once more next time you open the book · <button type="button" data-toc="build">Try now</button>`
      : st === 'ready' ? 'DeepSeek found no chapters in this book, twice: it won\'t be asked again.'
        : st === 'failed' ? `DeepSeek could not build the contents${R.aiState.error ? ` (${esc(R.aiState.error)})` : ''}, twice: it won\'t be asked again.`
          : st === 'disabled' ? 'DeepSeek is off: add <code>DEEPSEEK_API_KEY=…</code> to <code>.env</code> and restart the app.'
            : '';
  el.hidden = !html;
  if (el.innerHTML !== html) el.innerHTML = html;
}

$('#toc-source').addEventListener('click', (e) => {
  if (!e.target.closest('[data-toc="build"]') || !N()) return;
  R.aiState = { status: 'working' };
  refreshContents();
  loadAiToc(R.token, { tryNow: true });
});

/* =====================================================================
   ORIGINAL (PDF) VIEW
   ===================================================================== */

function computeOrigScale() {
  const avail = Math.max(280, vp.clientWidth - 32);
  return Math.min(avail, 1000) / R.origBase.width;
}

async function buildOriginalSkeleton(token) {
  const p1 = await R.pdf.getPage(1);
  if (token !== R.token) return;
  const vp1 = p1.getViewport({ scale: 1 });
  R.origBase = { width: vp1.width, height: vp1.height };
  R.origScale = computeOrigScale();
  const frag = document.createDocumentFragment();
  R.origSecs = [null];
  for (let n = 1; n <= N(); n++) {
    const div = document.createElement('div');
    div.className = 'pdf-page page-sec';
    div.dataset.page = n;
    div.style.width = `${R.origBase.width * R.origScale}px`;
    div.style.height = `${R.origBase.height * R.origScale}px`;
    frag.append(div);
    R.origSecs.push(div);
  }
  pageView.append(frag);

  R.observer = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const n = +e.target.dataset.page;
      if (e.isIntersecting) { R.nearOrig.add(n); renderOriginalPage(n); } else R.nearOrig.delete(n);
    }
    releaseOriginalPages();
  }, { root: vp, rootMargin: '1000px 0px' });
  R.origSecs.slice(1).forEach((d) => R.observer.observe(d));
}

/* Each drawn page holds a full-size picture (several MB on a sharp screen) and its
   text layer. Only the pages near the screen are kept: once more than this many are
   drawn, those farthest from the screen are cleared (keeping their size, so nothing
   moves) and drawn again if the reader comes back to them. */
const KEEP_ORIGINAL_PAGES = 8;

function releaseOriginalPages() {
  if (R.rendered.size <= KEEP_ORIGINAL_PAGES) return;
  const keep = new Set(R.nearOrig);
  keep.add(R.current);
  const far = [...R.rendered.keys()].filter((n) => !keep.has(n))
    .sort((a, b) => Math.abs(b - R.current) - Math.abs(a - R.current));
  for (const n of far.slice(0, R.rendered.size - KEEP_ORIGINAL_PAGES)) releaseOriginalPage(n);
}

function releaseOriginalPage(n) {
  const job = R.rendered.get(n);
  if (!job) return;
  job.cancelled = true;
  job.task?.cancel();
  R.rendered.delete(n);
  const div = R.origSecs[n];
  // a zero-size canvas hands its memory back at once (Safari keeps it otherwise)
  for (const c of div.querySelectorAll('canvas')) { c.width = 0; c.height = 0; }
  div.replaceChildren();
}

async function renderOriginalPage(n) {
  if (R.rendered.has(n) || !R.pdf) return;
  const job = { task: null, cancelled: false };
  R.rendered.set(n, job);
  const gen = R.origGen;
  const token = R.token;
  const div = R.origSecs[n];
  const stale = () => job.cancelled || gen !== R.origGen || token !== R.token;
  try {
    const page = await R.pdf.getPage(n);
    if (stale()) return;
    const viewport = page.getViewport({ scale: R.origScale });
    // pages can differ in size from the estimate; keep the view steady if this one is above it
    const before = div.offsetHeight;
    const wasAbove = settings.mode === 'original' && settings.layout === 'scroll' && div.offsetTop + before <= vp.scrollTop + 1;
    div.style.width = `${viewport.width}px`;
    div.style.height = `${viewport.height}px`;
    if (wasAbove) vp.scrollTop += div.offsetHeight - before;
    div.style.setProperty('--scale-factor', viewport.scale);

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width * dpr);
    canvas.height = Math.floor(viewport.height * dpr);
    job.task = page.render({
      canvasContext: canvas.getContext('2d'),
      viewport,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
    });
    await job.task.promise;
    if (stale()) { canvas.width = 0; canvas.height = 0; return; }

    const tl = document.createElement('div');
    tl.className = 'textLayer';
    div.replaceChildren(canvas, tl);
    await new pdfjsLib.TextLayer({ textContentSource: page.streamTextContent(), container: tl, viewport }).render();
  } catch (err) {
    if (err?.name === 'RenderingCancelledException' || job.cancelled) return;
    if (gen === R.origGen) { console.warn('render page', n, err); if (R.rendered.get(n) === job) R.rendered.delete(n); }
  }
}

function rescaleOriginal() {
  if (!R.pdf || !R.origBase) return;
  const scale = computeOrigScale();
  if (Math.abs(scale - R.origScale) < 0.01) return;
  const page = R.current;
  R.origScale = scale;
  R.origGen++;
  for (const job of R.rendered.values()) { job.cancelled = true; job.task?.cancel(); }
  R.rendered.clear();
  for (const d of R.origSecs.slice(1)) {
    const ratio = d.offsetHeight / d.offsetWidth || R.origBase.height / R.origBase.width;
    d.replaceChildren();
    d.style.width = `${R.origBase.width * scale}px`;
    d.style.height = `${R.origBase.width * scale * ratio}px`;
    R.observer.unobserve(d);
    R.observer.observe(d);
  }
  if (settings.mode === 'original') goToPage(page);
}

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    rescaleOriginal();
    if (settings.mode === 'text' && N()) preservingPosition(refreshEstimates);
  }, 200);
});

/* =====================================================================
   NAVIGATION & MODES
   ===================================================================== */

const activeSecs = () => (settings.mode === 'text' ? R.textSecs : R.origSecs);

function setMode(mode) {
  const anchor = R.restoring ? R.restore : readingAnchor();
  settings.mode = mode;
  saveSettings();
  textView.hidden = mode !== 'text';
  pageView.hidden = mode !== 'original';
  if (mode === 'text') refreshEstimates(); // sized while hidden, they were only guesses
  $$('#mode-seg button').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  document.documentElement.dataset.mode = mode;
  hideMenus();
  if (N() && anchor) requestAnimationFrame(() => goToPage(anchor.page, { offset: anchor.offset }));
}

/** The reading spot: the page at the top of the screen and how far down it the screen is (0–1). */
function readingAnchor() {
  if (!N()) return null;
  // the Original view before the PDF has opened has no pages yet: keep the page
  if (activeSecs().length <= 1) return { page: R.current, offset: 0 };
  const page = settings.layout === 'paged' ? R.current : pageAt(vp.scrollTop + 12);
  const sec = activeSecs()[page];
  if (!sec || !sec.offsetHeight) return { page, offset: 0 };
  return { page, offset: clamp((vp.scrollTop + 12 - sec.offsetTop) / sec.offsetHeight, 0, 0.98) };
}

function goToPage(n, { offset = 0 } = {}) {
  if (!N()) return;
  n = clamp(Math.round(n) || 1, 1, N());
  setCurrent(n);
  if (settings.layout === 'paged') {
    for (const secs of [R.textSecs, R.origSecs]) secs.forEach((s, i) => s?.classList.toggle('current', i === n));
    if (settings.mode === 'original') renderOriginalPage(n);
  }
  const sec = activeSecs()[n];
  if (!sec) return;
  vp.scrollTop = settings.layout === 'paged' && offset <= 0 ? 0 : sec.offsetTop - 12 + offset * sec.offsetHeight;
  pinPage(n);
}

/* After going to a page on purpose it stays the current page until the reader scrolls
   on, even when it is a short one (a chapter's title page) with the next one in view. */
function pinPage(n) {
  R.pin = { page: n, top: vp.scrollTop };
}

function setCurrent(n) {
  R.current = n;
  const input = $('#page-input');
  if (document.activeElement !== input) input.value = n;
  $('#progress-bar').style.width = `${(n / N()) * 100}%`;
  markCurrentChapter();
  saveProgress();
}

let saveTimer;
function saveProgress() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveProgressNow, 800);
}
function saveProgressNow() {
  clearTimeout(saveTimer);
  if (!R.book || !N()) return;
  // while still resuming, keep the saved spot rather than a half-loaded layout's
  const a = R.restoring ? R.restore : readingAnchor();
  R.book.lastPage = R.current;
  R.book.lastAnchorPage = a.page;
  R.book.lastOffset = a.offset;
  R.book.lastReadAt = Date.now();
  db.put('books', R.book);
}

// which page is at scroll position y (scroll layout)
function pageAt(y) {
  const secs = activeSecs();
  let lo = 1, hi = secs.length - 1, ans = 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (secs[mid].offsetTop <= y) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

let scrollRaf = 0;
vp.addEventListener('scroll', () => {
  if (scrollRaf) return;
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0;
    if (!N() || activeSecs().length <= 1) return;
    if (settings.layout === 'scroll') {
      if (R.pin && Math.abs(vp.scrollTop - R.pin.top) > vp.clientHeight * 0.25) R.pin = null;
      const n = R.pin ? R.pin.page : pageAt(vp.scrollTop + vp.clientHeight * 0.3);
      if (n !== R.current) setCurrent(n);
    }
    saveProgress(); // remember the position inside the page too
  });
  hideCtxMenu();
}, { passive: true });

function step(dir) {
  userMoved();
  goToPage(R.current + dir);
}

$('#page-input').addEventListener('change', (e) => { userMoved(); goToPage(+e.target.value); e.target.blur(); });
$('#mode-seg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setMode(b.dataset.mode); });

/* keep the reading position when font/size/spacing changes */
function preservingPosition(fn) {
  const a = readingAnchor();
  fn();
  if (a) goToPage(a.page, { offset: a.offset });
}

/* =====================================================================
   HIGHLIGHTS
   ===================================================================== */

function indexHighlight(h) {
  R.highlights.set(h.id, h);
  const k = `${h.page}:${h.para}`;
  const list = R.byPara.get(k) || [];
  list.push(h);
  R.byPara.set(k, list);
}

function unindexHighlight(h) {
  R.highlights.delete(h.id);
  const k = `${h.page}:${h.para}`;
  const list = (R.byPara.get(k) || []).filter((x) => x.id !== h.id);
  if (list.length) R.byPara.set(k, list); else R.byPara.delete(k);
}

function repaint(page, para) {
  const el = R.textSecs[page]?.querySelector(`.blk[data-para="${para}"]`);
  const block = R.pages[page]?.[para];
  if (el && block) paintParagraph(el, block.text, R.byPara.get(`${page}:${para}`), block.s, linksOf(block));
}

function addHighlight(parts, color) {
  const group = newId();
  const now = Date.now();
  for (const p of parts) {
    // a new highlight fully covering older ones replaces them (so re-highlighting = recolor)
    for (const old of R.byPara.get(`${p.page}:${p.para}`) || []) {
      if (old.start >= p.start && old.end <= p.end) { unindexHighlight(old); db.delete('highlights', old.id); }
    }
    const h = { id: newId(), bookId: R.book.id, page: p.page, para: p.para, start: p.start, end: p.end, text: p.text, color, group, createdAt: now };
    indexHighlight(h);
    db.put('highlights', h);
    repaint(p.page, p.para);
  }
  refreshHighlightsPanel();
}

function groupOf(id) {
  const h = R.highlights.get(id);
  return h ? [...R.highlights.values()].filter((x) => x.group === h.group) : [];
}

function removeHighlights(list) {
  const touched = new Set();
  for (const h of list) {
    unindexHighlight(h);
    db.delete('highlights', h.id);
    touched.add(`${h.page}:${h.para}`);
  }
  touched.forEach((k) => { const [p, q] = k.split(':'); repaint(+p, +q); });
  refreshHighlightsPanel();
}

function overlapping(parts) {
  const found = new Map();
  for (const p of parts) {
    for (const h of R.byPara.get(`${p.page}:${p.para}`) || []) {
      if (h.start < p.end && h.end > p.start) groupOf(h.id).forEach((g) => found.set(g.id, g));
    }
  }
  return [...found.values()];
}

function recolor(list, color) {
  for (const h of list) { h.color = color; db.put('highlights', h); repaint(h.page, h.para); }
  refreshHighlightsPanel();
}

function refreshHighlightsPanel() {
  if ($('#highlights-panel').hidden) return;
  const groups = new Map();
  for (const h of R.highlights.values()) {
    const g = groups.get(h.group) || [];
    g.push(h);
    groups.set(h.group, g);
  }
  const items = [...groups.values()]
    .map((g) => g.sort((a, b) => a.page - b.page || a.para - b.para || a.start - b.start))
    .sort((a, b) => a[0].page - b[0].page || a[0].para - b[0].para || a[0].start - b[0].start);
  $('#hl-list').innerHTML = items.length ? items.map((g) => `
    <div class="hl-item" data-id="${g[0].id}">
      <span class="hl-bar c-${g[0].color}"></span>
      <div class="hl-text">${esc(g.map((h) => h.text).join(' '))}</div>
      <div class="hl-foot"><span>Page ${g[0].page}</span><button class="hl-del" title="Delete">Delete</button></div>
    </div>`).join('')
    : '<p class="hint">No highlights yet. Select some text, then right-click it (on a phone, just lift your finger) and pick a colour.</p>';
}

$('#hl-list').addEventListener('click', async (e) => {
  const item = e.target.closest('.hl-item');
  if (!item) return;
  const h = R.highlights.get(item.dataset.id);
  if (!h) return;
  if (e.target.closest('.hl-del')) { removeHighlights(groupOf(h.id)); return; }
  userMoved();
  if (settings.mode !== 'text') setMode('text');
  goToPage(h.page);
  await R.ready[h.page]?.promise;
  requestAnimationFrame(() => {
    const mark = textView.querySelector(`mark[data-hl="${h.id}"]`);
    if (!mark) return;
    mark.scrollIntoView({ block: 'center', behavior: 'smooth' });
    mark.classList.remove('flash');
    void mark.offsetWidth;
    mark.classList.add('flash');
  });
  if (window.innerWidth < 700) closePanels();
});

/* =====================================================================
   RIGHT-CLICK MENU
   ===================================================================== */

let ctxState = null;

function hideCtxMenu() { ctxMenu.hidden = true; }
function hideMenus() { hideCtxMenu(); dictPopup.hidden = true; }

function selectionRect() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const r = sel.getRangeAt(0).getBoundingClientRect();
  return r.width || r.height ? r : null;
}

// With `near` (a rect), the menu goes under it, clear of the phone's own
// selection handles and toolbar, instead of at the pointer.
function openCtxMenu(x, y, state, near = null) {
  ctxState = state;
  const inText = settings.mode === 'text';
  const existing = state.markId ? groupOf(state.markId) : overlapping(state.parts);
  ctxState.existing = existing;
  $('[data-group="highlight"]', ctxMenu).hidden = !inText || (!state.parts.length && !existing.length);
  $('[data-cmd="unhl"]', ctxMenu).hidden = !existing.length;
  $('[data-cmd="translate"]', ctxMenu).hidden = !state.text;
  ctxMenu.hidden = false;
  const { offsetWidth: w, offsetHeight: h } = ctxMenu;
  if (near) {
    x = near.left + near.width / 2 - w / 2;
    const below = near.bottom + 30;
    const above = near.top - h - 60;
    y = below + h < window.innerHeight - 8 ? below : above > 8 ? above : window.innerHeight - h - 8;
  }
  ctxMenu.style.left = `${clamp(x, 8, window.innerWidth - w - 8)}px`;
  ctxMenu.style.top = `${clamp(y, 8, window.innerHeight - h - 8)}px`;
}

vp.addEventListener('contextmenu', (e) => {
  const sel = window.getSelection();
  const text = sel?.toString().replace(/\s+/g, ' ').trim() || '';
  const mark = e.target.closest?.('mark.hl');
  if (!text && !mark) return; // nothing selected: keep the normal browser menu
  e.preventDefault();
  dictPopup.hidden = true;
  const parts = settings.mode === 'text' && text ? selectionToParts(textView) : [];
  openCtxMenu(e.clientX, e.clientY, {
    text: text || mark.textContent.trim(),
    parts,
    markId: !text && mark ? mark.dataset.hl : null,
    rect: selectionRect() || mark?.getBoundingClientRect(),
  });
});

/* Phones and tablets have no right-click: open the same menu once a finger
   selection stops changing, and when a highlight is tapped. */
let lastPointer = 'mouse';
document.addEventListener('pointerdown', (e) => { lastPointer = e.pointerType; }, true);
const touchInput = () => lastPointer === 'touch' || lastPointer === 'pen';
let touchSelTimer = 0;

function touchSelectionState() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount || !vp.contains(sel.anchorNode)) return null;
  const text = sel.toString().replace(/\s+/g, ' ').trim();
  const rect = selectionRect();
  if (!text || !rect) return null;
  return { text, parts: settings.mode === 'text' ? selectionToParts(textView) : [], markId: null, rect };
}

function scheduleTouchMenu() {
  if (!touchInput()) return;
  clearTimeout(touchSelTimer);
  // A collapsed selection is ignored on purpose: tapping a menu button can
  // clear it, and the menu must survive until the tap's click arrives.
  if (window.getSelection()?.isCollapsed) return;
  hideCtxMenu(); // out of the way while the handles are being dragged
  touchSelTimer = setTimeout(() => {
    const st = touchSelectionState();
    if (st) openCtxMenu(0, 0, st, st.rect);
  }, 350);
}

document.addEventListener('selectionchange', scheduleTouchMenu);
vp.addEventListener('scroll', () => { if (!ctxMenu.hidden && touchInput()) scheduleTouchMenu(); }, { passive: true });

vp.addEventListener('click', (e) => {
  if (!touchInput()) return;
  const mark = e.target.closest?.('mark.hl');
  if (!mark || !window.getSelection()?.isCollapsed) return;
  const rect = mark.getBoundingClientRect();
  dictPopup.hidden = true;
  openCtxMenu(0, 0, { text: mark.textContent.trim(), parts: [], markId: mark.dataset.hl, rect }, rect);
});

ctxMenu.addEventListener('mousedown', (e) => e.preventDefault()); // keep the text selection
ctxMenu.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-cmd]');
  if (!btn || !ctxState) return;
  const { cmd, color } = btn.dataset;
  const st = ctxState;
  hideCtxMenu();
  if (cmd === 'translate') openDictionary(st.text, st.rect);
  if (cmd === 'hl') {
    if (st.parts.length) addHighlight(st.parts, color);
    else if (st.existing.length) recolor(st.existing, color);
    window.getSelection()?.removeAllRanges();
  }
  if (cmd === 'unhl') { removeHighlights(st.existing); window.getSelection()?.removeAllRanges(); }
  if (cmd === 'copy') navigator.clipboard?.writeText(st.text).then(() => toast('Copied'), () => toast('Copy failed'));
});

/* =====================================================================
   DICTIONARY POPUP
   ===================================================================== */

let dictSeq = 0;

async function openDictionary(text, rect) {
  const seq = ++dictSeq;
  const word = text.length > 60 ? `${text.slice(0, 60)}…` : text;
  $('#dict-word').textContent = word;
  const body = $('#dict-body');
  body.innerHTML = '<div class="dict-loading">Looking up…</div>';
  dictPopup.hidden = false;
  if (rect) positionPopup(rect);

  if (text.split(/\s+/).length > 6) {
    const words = text.split(/\s+/).map((w) => w.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '')).filter(Boolean).slice(0, 12);
    body.innerHTML = `<p class="dict-sub">That's a long selection. Pick a word to define:</p>
      <div class="chips">${words.map((w) => `<button class="chip" data-w="${esc(w)}">${esc(w)}</button>`).join('')}</div>`;
    body.querySelectorAll('.chip').forEach((b) => b.addEventListener('click', () => openDictionary(b.dataset.w)));
    return;
  }

  try {
    const result = await lookup(text);
    if (seq !== dictSeq) return;
    if (result.found) $('#dict-word').textContent = result.headword;
    renderResult(body, result, (w) => openDictionary(w));
  } catch (err) {
    if (seq !== dictSeq) return;
    body.innerHTML = `<p class="dict-empty">Couldn't reach the dictionary (are you offline?).</p>
      <a class="dict-link" href="${cambridgeUrl(text)}" target="_blank" rel="noopener">Search Cambridge Dictionary ↗</a>`;
  }
}

function positionPopup(rect) {
  if (window.innerWidth < 640) { dictPopup.style.left = ''; dictPopup.style.top = ''; return; }
  const w = dictPopup.offsetWidth || 380;
  const maxH = Math.min(460, window.innerHeight - 24);
  const spaceBelow = window.innerHeight - rect.bottom;
  const top = spaceBelow > 300 ? rect.bottom + 10 : Math.max(12, rect.top - Math.min(maxH, 420) - 10);
  dictPopup.style.left = `${clamp(rect.left + rect.width / 2 - w / 2, 12, window.innerWidth - w - 12)}px`;
  dictPopup.style.top = `${top}px`;
}

document.addEventListener('mousedown', (e) => {
  if (!ctxMenu.hidden && !ctxMenu.contains(e.target)) hideCtxMenu();
  if (!dictPopup.hidden && !dictPopup.contains(e.target) && !ctxMenu.contains(e.target) && e.button === 0) dictPopup.hidden = true;
});

/* =====================================================================
   SETTINGS PANEL
   ===================================================================== */

function closePanels() { $$('.panel').forEach((p) => { p.hidden = true; }); }

function togglePanel(id) {
  const panel = $(id);
  const open = panel.hidden;
  closePanels();
  panel.hidden = !open;
  if (open && id === '#highlights-panel') refreshHighlightsPanel();
  if (open && id === '#contents-panel') refreshContents();
  if (open && id === '#settings-panel') syncSettingsUI();
}

const fontSelect = $('#font-select');
fontSelect.innerHTML = FONTS.map((f) => `<option value="${f.id}" style="font-family:${f.css.replace(/"/g, "'")}">${f.label}</option>`).join('');

function syncSettingsUI() {
  fontSelect.value = settings.font;
  $('#font-size').value = settings.fontSize;
  $('#font-size-val').textContent = `${settings.fontSize}px`;
  $('#line-height').value = settings.lineHeight;
  $('#line-height-val').textContent = Number(settings.lineHeight).toFixed(1);
  $('#text-width').value = settings.width;
  $('#width-val').textContent = `${settings.width}px`;
  $$('#theme-swatches button').forEach((b) => b.classList.toggle('active', b.dataset.theme === settings.theme));
  $$('#align-seg button').forEach((b) => b.classList.toggle('active', b.dataset.align === settings.align));
  $$('#layout-seg button').forEach((b) => b.classList.toggle('active', b.dataset.layout === settings.layout));
  $('#voice-select').value = settings.voice;
  $$('#gender-seg button').forEach((b) => b.classList.toggle('active', b.dataset.gender === settings.voiceGender));
  $('#gender-seg').hidden = settings.voice === 'system';
}

function update(key, value) {
  preservingPosition(() => {
    settings[key] = value;
    saveSettings();
    applySettings();
    refreshEstimates();
  });
  syncSettingsUI();
}

fontSelect.addEventListener('change', () => update('font', fontSelect.value));
$('#font-size').addEventListener('input', (e) => update('fontSize', +e.target.value));
$('#line-height').addEventListener('input', (e) => update('lineHeight', +e.target.value));
$('#text-width').addEventListener('input', (e) => update('width', +e.target.value));
$('#theme-swatches').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { setTheme(b.dataset.theme); syncSettingsUI(); } });
$('#align-seg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) update('align', b.dataset.align); });
$('#voice-select').addEventListener('change', (e) => { settings.voice = e.target.value; saveSettings(); syncSettingsUI(); });
$('#gender-seg').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b) { settings.voiceGender = b.dataset.gender; saveSettings(); syncSettingsUI(); }
});
$('#layout-seg').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  settings.layout = b.dataset.layout;
  saveSettings();
  applySettings();
  syncSettingsUI();
  goToPage(R.current);
});

/* =====================================================================
   GLOBAL ACTIONS & KEYBOARD
   ===================================================================== */

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  switch (el.dataset.action) {
    case 'toggle-dark': toggleDark(); syncSettingsUI(); break;
    case 'logout': saveProgressNow(); logout(); break;
    case 'back': backToLibrary(); break;
    case 'prev': step(-1); break;
    case 'next': step(1); break;
    case 'settings': togglePanel('#settings-panel'); break;
    case 'highlights': togglePanel('#highlights-panel'); break;
    case 'contents': togglePanel('#contents-panel'); break;
    case 'close-panel': closePanels(); break;
    case 'close-dict': dictPopup.hidden = true; break;
    case 'view-original': setMode('original'); break;
  }
});

document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, select, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'Escape') { hideMenus(); closePanels(); return; }
  if ($('#reader').hidden) return;
  if (/^(Arrow|Page|Home|End| )/.test(e.key)) userMoved();
  const paged = settings.layout === 'paged';
  if (e.key === 'ArrowRight' || (paged && (e.key === 'PageDown' || e.key === ' '))) { e.preventDefault(); step(1); }
  else if (e.key === 'ArrowLeft' || (paged && e.key === 'PageUp')) { e.preventDefault(); step(-1); }
  else if (e.key === 'd' || e.key === 'h') {
    const text = window.getSelection()?.toString().trim();
    if (!text) return;
    if (e.key === 'd') openDictionary(text, selectionRect());
    else if (settings.mode === 'text') {
      const parts = selectionToParts(textView);
      if (parts.length) { addHighlight(parts, 'yellow'); window.getSelection().removeAllRanges(); }
    }
  }
});

window.addEventListener('beforeunload', saveProgressNow);
document.addEventListener('visibilitychange', () => { if (document.hidden) saveProgressNow(); });

let lastSaveError = 0;
setSaveErrorHandler((err) => {
  console.error('save failed', err);
  // fetch fails with a TypeError only when the server can't be reached at all
  const offline = err instanceof TypeError;
  if (Date.now() - lastSaveError > 5000) toast(`Couldn't save to the server (${err.message}).${offline ? ' Check your connection.' : ''}`, 5000);
  lastSaveError = Date.now();
});

renderShelf().then(() => migrateLocalBooks(db, toast)).then((moved) => { if (moved) renderShelf(); });
