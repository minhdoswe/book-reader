// (CSS is loaded by app/layout.js)
import { db, hashFile, setSaveErrorHandler, logout } from './db.js';
import { migrateLocalBooks } from './migrate.js';
import { loadPdf, extractPage, EXTRACT_VERSION, pdfjsLib } from './pdfText.js';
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
      toast(`Added ${file.name}`);
    } catch (err) {
      console.error(err);
      toast(err?.name === 'PasswordException' ? 'This PDF is password-protected' : `Could not open ${file.name}`);
    }
  }
  await renderShelf();
  if (files.length === 1 && lastId) openBook(lastId);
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
  current: 1,
  textSecs: [],
  origSecs: [],
  origScale: 1,
  origBase: null,     // page-1 size at scale 1
  origGen: 0,
  rendered: new Set(),
  observer: null,
};

const N = () => R.pdf?.numPages || 0;

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

async function openBook(id) {
  const [book, file] = await Promise.all([db.get('books', id), db.get('files', id)]);
  if (!book || !file) { toast('Book not found'); return; }
  closeReader();
  const token = ++R.token;
  let pdf;
  try {
    pdf = await loadPdf(new Uint8Array(await file.blob.arrayBuffer()));
  } catch (err) {
    console.error(err);
    toast('Could not open this PDF');
    return;
  }
  if (token !== R.token) { pdf.close(); return; }

  R.book = book;
  R.pdf = pdf;
  book.lastOpenedAt = Date.now();
  db.put('books', book);
  // the saved spot: the page at the top of the screen and how far down it was
  R.restore = {
    page: clamp(book.lastAnchorPage || book.lastPage || 1, 1, pdf.numPages),
    offset: book.lastOffset || 0,
  };
  R.current = R.restore.page;

  $('#library').hidden = true;
  $('#reader').hidden = false;
  $('#book-title').textContent = book.name;
  document.title = `${book.name} · Book Reader`;
  $('#page-count').textContent = pdf.numPages;
  $('#page-input').max = pdf.numPages;

  for (const h of await db.byBook(id)) indexHighlight(h);

  R.ready = Array.from({ length: pdf.numPages + 1 }, deferred);
  buildTextSkeleton();
  await buildOriginalSkeleton();

  // Resume exactly where the reader left off: page + position inside the page.
  // The page's real height is only known once it has loaded, so the position is
  // applied again at that point unless the user has started moving around.
  R.restoring = true;
  const { page: startPage, offset: startOffset } = R.restore;
  setMode(settings.mode);
  goToPage(startPage, { offset: startOffset });
  startExtraction(token);
  const reapply = async () => {
    await document.fonts.ready; // the book font changes line heights once it has loaded
    if (token !== R.token || !R.restoring) return;
    requestAnimationFrame(() => {
      if (token !== R.token || !R.restoring) return;
      goToPage(startPage, { offset: startOffset });
      R.restoring = false;
    });
  };
  if (settings.mode === 'original') renderOriginalPage(startPage).then(reapply);
  else R.ready[startPage].promise.then(reapply);
  setTimeout(() => { if (token === R.token) R.restoring = false; }, 6000);
  if ((book.lastPage || 1) > 1 || startOffset > 0) toast(`Resumed at page ${book.lastPage || startPage}`);
}

// any deliberate navigation by the user cancels the pending resume
function userMoved() { R.restoring = false; }
for (const ev of ['wheel', 'touchstart', 'mousedown']) vp.addEventListener(ev, userMoved, { passive: true });

function closeReader() {
  R.token++;
  R.observer?.disconnect();
  R.observer = null;
  R.figObserver?.disconnect();
  R.figObserver = null;
  R.pdf?.close();
  Object.assign(R, {
    book: null, pdf: null, pages: [], ready: [], highlights: new Map(), byPara: new Map(),
    textSecs: [], origSecs: [], rendered: new Set(), origBase: null, restoring: false,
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
  const frag = document.createDocumentFragment();
  R.textSecs = [null];
  for (let n = 1; n <= N(); n++) {
    const sec = document.createElement('section');
    sec.className = 'page-sec';
    sec.dataset.page = n;
    sec.innerHTML = `<div class="page-marker"><span>${n}</span></div><div class="page-body"><div class="loading-lines"><i></i><i></i><i></i><i></i></div></div>`;
    frag.append(sec);
    R.textSecs.push(sec);
  }
  textView.append(frag);
}

function makeBlock(n, j, b) {
  const el = document.createElement(b.type === 'h' ? 'h3' : 'p');
  el.className = 'blk';
  el.dataset.page = n;
  el.dataset.para = j;
  paintParagraph(el, b.text, R.byPara.get(`${n}:${j}`), b.s);
  if (b.fig) el.hidden = true; // label inside a picture: the picture shows it
  return el;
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
    const page = await R.pdf.getPage(n);
    if (token !== R.token) return;
    const box = fig.box;
    const viewport = page.getViewport({ scale: (fig.clientWidth || 300) / (box[2] - box[0]) });
    const [ax, ay, bx, by] = viewport.convertToViewportRectangle(box);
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
  } catch (err) {
    console.warn('picture on page', n, err);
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

function fillPage(n, blocks) {
  R.pages[n] = blocks;
  const sec = R.textSecs[n];
  if (!sec) return;
  const visibleText = settings.mode === 'text' && settings.layout === 'scroll';
  const before = sec.offsetHeight;
  const wasAbove = visibleText && sec.offsetTop + before <= vp.scrollTop + 1;

  const body = sec.querySelector('.page-body');
  body.innerHTML = '';
  if (blocks.length) {
    body.append(...pageElements(n, blocks));
  } else {
    body.innerHTML = `<div class="no-text">This page has no selectable text (it may be a picture or a scanned page).
      <button class="btn" data-action="view-original">View original page</button></div>`;
  }
  sec.classList.add('loaded');
  // keep the reader's position steady when a page above the viewport grows/shrinks
  if (wasAbove) vp.scrollTop += sec.offsetHeight - before;
  R.ready[n]?.resolve();
}

async function startExtraction(token) {
  const total = N();
  const cached = await db.get('textcache', R.book.id);
  if (token !== R.token) return;
  if (cached?.v === EXTRACT_VERSION && cached.pages?.length === total) {
    cached.pages.forEach((blocks, i) => fillPage(i + 1, blocks));
    return;
  }
  const order = [...new Set([R.current, R.current + 1, R.current + 2, ...Array.from({ length: total }, (_, i) => i + 1)])]
    .filter((n) => n >= 1 && n <= total);
  let done = 0;
  for (const n of order) {
    if (token !== R.token) return;
    let blocks = [];
    try { blocks = await extractPage(R.pdf, n); } catch (err) { console.warn('page', n, err); }
    if (token !== R.token) return;
    fillPage(n, blocks);
    done++;
    if (done % 5 === 0 || done === total) setStatus(done < total ? `Preparing text ${done}/${total}` : '');
  }
  setStatus('');
  db.put('textcache', { id: R.book.id, v: EXTRACT_VERSION, pages: R.pages.slice(1) });
}

/* =====================================================================
   ORIGINAL (PDF) VIEW
   ===================================================================== */

function computeOrigScale() {
  const avail = Math.max(280, vp.clientWidth - 32);
  return Math.min(avail, 1000) / R.origBase.width;
}

async function buildOriginalSkeleton() {
  const p1 = await R.pdf.getPage(1);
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
    for (const e of entries) if (e.isIntersecting) renderOriginalPage(+e.target.dataset.page);
  }, { root: vp, rootMargin: '1000px 0px' });
  R.origSecs.slice(1).forEach((d) => R.observer.observe(d));
}

async function renderOriginalPage(n) {
  if (R.rendered.has(n) || !R.pdf) return;
  R.rendered.add(n);
  const gen = R.origGen;
  const token = R.token;
  const div = R.origSecs[n];
  try {
    const page = await R.pdf.getPage(n);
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
    await page.render({
      canvasContext: canvas.getContext('2d'),
      viewport,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
    }).promise;
    if (gen !== R.origGen || token !== R.token) return;

    const tl = document.createElement('div');
    tl.className = 'textLayer';
    div.replaceChildren(canvas, tl);
    await new pdfjsLib.TextLayer({ textContentSource: page.streamTextContent(), container: tl, viewport }).render();
  } catch (err) {
    if (gen === R.origGen) { console.warn('render page', n, err); R.rendered.delete(n); }
  }
}

function rescaleOriginal() {
  if (!R.pdf || !R.origBase) return;
  const scale = computeOrigScale();
  if (Math.abs(scale - R.origScale) < 0.01) return;
  const page = R.current;
  R.origScale = scale;
  R.origGen++;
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
  resizeTimer = setTimeout(rescaleOriginal, 200);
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
  $$('#mode-seg button').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  document.documentElement.dataset.mode = mode;
  hideMenus();
  if (R.pdf && anchor) requestAnimationFrame(() => goToPage(anchor.page, { offset: anchor.offset }));
}

/** The reading spot: the page at the top of the screen and how far down it the screen is (0–1). */
function readingAnchor() {
  if (!R.pdf) return null;
  const page = settings.layout === 'paged' ? R.current : pageAt(vp.scrollTop + 12);
  const sec = activeSecs()[page];
  if (!sec || !sec.offsetHeight) return { page, offset: 0 };
  return { page, offset: clamp((vp.scrollTop + 12 - sec.offsetTop) / sec.offsetHeight, 0, 0.98) };
}

function goToPage(n, { offset = 0 } = {}) {
  if (!R.pdf) return;
  n = clamp(Math.round(n) || 1, 1, N());
  setCurrent(n);
  if (settings.layout === 'paged') {
    for (const secs of [R.textSecs, R.origSecs]) secs.forEach((s, i) => s?.classList.toggle('current', i === n));
    if (settings.mode === 'original') renderOriginalPage(n);
  }
  const sec = activeSecs()[n];
  if (!sec) return;
  vp.scrollTop = settings.layout === 'paged' && offset <= 0 ? 0 : sec.offsetTop - 12 + offset * sec.offsetHeight;
}

function setCurrent(n) {
  R.current = n;
  const input = $('#page-input');
  if (document.activeElement !== input) input.value = n;
  $('#progress-bar').style.width = `${(n / N()) * 100}%`;
  saveProgress();
}

let saveTimer;
function saveProgress() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveProgressNow, 800);
}
function saveProgressNow() {
  clearTimeout(saveTimer);
  if (!R.book || !R.pdf) return;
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
    if (!R.pdf) return;
    if (settings.layout === 'scroll') {
      const n = pageAt(vp.scrollTop + vp.clientHeight * 0.3);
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
  if (el && block) paintParagraph(el, block.text, R.byPara.get(`${page}:${para}`), block.s);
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
  if (Date.now() - lastSaveError > 5000) toast(`Couldn't save to the server (${err.message}). Check your connection.`, 5000);
  lastSaveError = Date.now();
});

renderShelf().then(() => migrateLocalBooks(db, toast)).then((moved) => { if (moved) renderShelf(); });
