// A book's table of contents, built by DeepSeek from the text the browser extracted.
//
// DeepSeek is not sent the whole book: only what a person would look at to write a
// contents list (the headings and heading-like lines of every page, the book's own
// printed contents pages, and the PDF's bookmarks), each tagged with its PDF page.
import { config } from './config.js';
import { bookToc, textCache, books } from './db.js';

const running = new Map(); // book id → promise of the build in progress

export const tocEnabled = () => !!config.deepseekKey;

/** Bookmarks as the browser sends them: [{ title, page, depth }]. */
export const cleanOutline = (list) => (Array.isArray(list) ? list : [])
  .slice(0, 3000)
  .filter((o) => o && typeof o.title === 'string' && Number.isInteger(o.page))
  .map((o) => ({ title: o.title.slice(0, 300), page: o.page, depth: Number.isInteger(o.depth) ? o.depth : 0 }));

/* DeepSeek is asked at most twice per book: when it is added, and once more the next
   time it is opened if that failed. A list it gives is kept for good. */
const MAX_TRIES = 2;
const hasList = (saved) => saved?.status === 'ready' && saved.items?.length > 0;
// rows saved before tries were counted had one try
const triesOf = (saved) => (saved ? saved.attempts ?? 1 : 0);
/** Whether DeepSeek will ever be asked about this book again. */
const canTry = (saved) => !hasList(saved) && triesOf(saved) < MAX_TRIES;
const withRetry = (saved) => ({ ...saved, retry: canTry(saved) });

/** Current state for a book: disabled | none | working | ready | failed (retry: whether
    DeepSeek will be asked again, the next time the book is opened). */
export async function tocState(bookId) {
  if (running.has(bookId)) return { status: 'working' };
  const saved = await bookToc.get(bookId);
  if (saved) return withRetry(saved);
  return { status: tocEnabled() ? 'none' : 'disabled' };
}

/** Ask DeepSeek for a book's contents if it may still be asked: called when the book's
    text is first saved (right after the upload), and when the book is opened while the
    first try failed or found nothing. Never once there is a list or after two tries.
    The result is saved; poll tocState for it. */
export async function startToc(bookId, { outline = [] } = {}) {
  if (!tocEnabled()) return { status: 'disabled' };
  if (running.has(bookId)) return { status: 'working' };
  // held from the first check, so two requests at once can never both ask DeepSeek
  running.set(bookId, null);
  let job = null;
  try {
    const saved = await bookToc.get(bookId);
    if (!canTry(saved)) return withRetry(saved);
    const cached = await textCache.get(bookId);
    if (!cached?.pages?.length) return { status: 'notext' };
    const book = await books.get(bookId);
    const attempts = triesOf(saved) + 1;
    console.log(`[toc] asking DeepSeek (${config.deepseekModel}) for the contents of "${book?.name}" (${cached.pages.length} pages, try ${attempts} of ${MAX_TRIES})`);
    job = build(book, cached.pages, outline)
      .then(({ items, model }) => {
        console.log(`[toc] "${book?.name}": ${items.length} entries from ${model}`);
        return bookToc.put(bookId, { status: 'ready', items, model, attempts });
      })
      .catch((err) => {
        console.error(`[toc] ${bookId}:`, err.message);
        return bookToc.put(bookId, { status: 'failed', error: err.message, attempts });
      })
      .finally(() => running.delete(bookId));
    running.set(bookId, job);
    return { status: 'working' };
  } finally {
    if (!job) running.delete(bookId);
  }
}

/* ---------------- what DeepSeek is shown ---------------- */

const CHAPTERISH = /^(chapter|part|book|section|appendix|lesson|unit|module|phase|step|day|week)\b|^(\d+(\.\d+)*|[IVXLC]+)[.):]?\s+\p{Lu}/iu;
const letters = (t) => t.toLowerCase().replace(/[^\p{L}]+/gu, '');
const oneLine = (t) => t.replace(/\s+/g, ' ').trim();

/** Share of the block's letters that are bold. */
function boldShare(b) {
  const len = b.text.replace(/\s/g, '').length || 1;
  let bold = 0;
  for (const [s, e, st] of b.s || []) if (/b/.test(st)) bold += b.text.slice(s, e).replace(/\s/g, '').length;
  return bold / len;
}

/** Pages that look like a printed contents list: many lines ending in a page number. */
function isContentsPage(blocks) {
  let numbered = 0;
  let named = false;
  for (const b of blocks || []) {
    if (!b.text) continue;
    if (/^\s*(table of )?contents\s*$/i.test(b.text)) named = true;
    for (const line of b.text.split('\n')) if (/\S.*\s\.?\d{1,4}\s*$/.test(line) && line.length < 160) numbered++;
  }
  return named || numbered >= 6;
}

export function digest(pages, outline) {
  const n = pages.length;
  // short lines repeated on many pages are running headers and footers
  const seen = new Map();
  pages.forEach((blocks) => {
    const keys = new Set();
    for (const b of blocks || []) if (b.text && b.text.length < 120) keys.add(letters(b.text).slice(0, 40));
    for (const k of keys) if (k.length >= 4) seen.set(k, (seen.get(k) || 0) + 1);
  });
  const repeated = (t) => (seen.get(letters(t).slice(0, 40)) || 0) > Math.max(3, n * 0.05);

  const heads = [];
  pages.forEach((blocks, i) => {
    const p = i + 1;
    for (const b of blocks || []) {
      if (!b.text || b.type === 'img' || b.fig) continue;
      const t = oneLine(b.text);
      if (!t || t.length > 160 || repeated(t)) continue;
      const bold = boldShare(b) > 0.9;
      const kind = b.type === 'h' ? `H${b.z ? ` size ${Math.round(b.z * 10) / 10}x` : ''}`
        : bold && t.length < 120 ? 'bold'
          : CHAPTERISH.test(t) && t.length < 100 ? 'line'
            : null;
      if (!kind) continue;
      heads.push(`[p${p}] ${kind}${b.a === 'c' ? ', centred' : ''}: ${t}`);
    }
  });

  // the book's own contents pages, in full (they are near the front)
  const printed = [];
  let budget = 30000;
  pages.slice(0, Math.max(20, Math.ceil(n * 0.15))).forEach((blocks, i) => {
    if (budget <= 0 || !isContentsPage(blocks)) return;
    const text = (blocks || []).filter((b) => b.text && b.type !== 'img').map((b) => b.text).join('\n').slice(0, budget);
    budget -= text.length;
    printed.push(`--- PDF page ${i + 1} ---\n${text}`);
  });

  const marks = (outline || []).slice(0, 1500)
    .map((o) => `[p${o.page}] level ${o.depth ?? 0}: ${oneLine(String(o.title)).slice(0, 200)}`);

  // keep the request a sensible size: big headings first if there are very many lines
  let headText = heads.join('\n');
  if (headText.length > 120000) headText = heads.filter((l) => /\] H/.test(l)).join('\n').slice(0, 120000);

  return [
    `The book has ${n} PDF pages.`,
    marks.length ? `\n## PDF bookmarks (from the publisher)\n${marks.join('\n')}` : '\n## PDF bookmarks\n(none)',
    printed.length ? `\n## Printed contents pages (their page numbers are the book's printed numbers, NOT PDF pages)\n${printed.join('\n')}` : '\n## Printed contents pages\n(none found)',
    `\n## Headings and heading-like lines, in reading order, with the PDF page each is on\n${headText || '(none)'}`,
  ].join('\n');
}

const INSTRUCTIONS = `You write the table of contents for an e-book reader. The reader clicks an entry to jump to that place, so every entry must point at the PDF page where that heading really is.

You get, for one book: its PDF bookmarks (if any), its printed contents pages (if any), and every heading-like line found in its text, each tagged [pN] with its PDF page N.

Return JSON only, in this form:
{"toc":[{"t":"Chapter 1: The Rules of Politics","p":11,"l":0},{"t":"Three Political Dimensions","p":12,"l":1}]}
t = title, p = PDF page number, l = level (0 = part or chapter, 1 = section, 2 = subsection).

Rules:
- p must be the [pN] PDF page where the heading appears in the text. Printed contents pages use the book's printed page numbers, which are usually offset from PDF pages: use them only to understand the structure, then find each heading's [pN].
- Make it a tidy, nested contents list, not a flat dump. Level 0 holds the big divisions a reader navigates by: the parts if the book has parts (with their chapters at level 1), otherwise the chapters (with their sections at level 1). Example for a book in parts:
  {"t":"Introduction: My Story","p":8,"l":0}
  {"t":"The Fundamentals: Why Tiny Changes Make a Big Difference","p":15,"l":0}
  {"t":"Chapter 1: The Surprising Power of Atomic Habits","p":16,"l":1}
  {"t":"Chapter 2: How Your Habits Shape Your Identity","p":28,"l":1}
  {"t":"The 1st Law: Make It Obvious","p":51,"l":0}
  {"t":"Chapter 4: The Man Who Didn't Look Right","p":52,"l":1}
- A title split over two lines or two bookmarks at the same place is one entry ("The 1st Law" + "Make It Obvious" → "The 1st Law: Make It Obvious"). Write numbered chapters as "Chapter N: Title" when the book numbers them; don't invent numbers or labels the book doesn't use.
- Include front and back matter a reader would jump to (Preface, Foreword, Introduction, Conclusion, Appendix, Notes, Glossary, Bibliography, Index, Acknowledgments) at level 0. Leave out the cover, title page, copyright page, epigraph, dedication, "also by" and the contents page itself.
- PDF bookmarks, when given, show what the publisher listed, but they are often flat, split or point at the wrong page: build the hierarchy yourself, and check each page against the [pN] headings (use the page where the heading really is).
- Not headings: figure or table captions, chart labels, pull quotes, running headers, list items, bold words inside paragraphs, author names, page furniture.
- Titles as printed, tidied: join a chapter number to its title ("Chapter 1" + "The Rules of Politics" on the same page → "Chapter 1: The Rules of Politics"), repair broken spacing ("3 - D" → "3-D"), drop footnote numbers stuck to words, and write ALL-CAPS titles in Title Case.
- Entries in page order. At most 3 levels and 800 entries.
- If the book has no usable headings at all, return {"toc":[]}.`;

/* ---------------- the DeepSeek call ---------------- */

async function build(book, pages, outline) {
  const n = pages.length;
  const body = {
    model: config.deepseekModel,
    messages: [
      { role: 'system', content: INSTRUCTIONS },
      { role: 'user', content: `Book title: ${book?.name || 'unknown'}\n\n${digest(pages, outline)}\n\nReturn the JSON table of contents now.` },
    ],
    response_format: { type: 'json_object' },
    thinking: { type: 'disabled' },
    temperature: 0.1,
    max_tokens: 32000,
  };
  const res = await fetch(`${config.deepseekUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.deepseekKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(300000),
  });
  if (!res.ok) {
    const detail = await res.json().then((d) => d?.error?.message || '', () => '');
    const why = { 401: 'the DeepSeek API key was refused', 402: 'the DeepSeek account has no balance left', 429: 'DeepSeek is rate-limiting requests' }[res.status];
    throw new Error(why || `DeepSeek answered ${res.status}${detail ? `: ${detail}` : ''}`);
  }
  const data = await res.json();
  const choice = data.choices?.[0];
  if (choice?.finish_reason === 'length') throw new Error('the contents list was too long for one answer');
  let parsed;
  try {
    parsed = JSON.parse(choice?.message?.content || '');
  } catch {
    throw new Error('DeepSeek did not answer with a contents list');
  }
  return { items: clean(parsed?.toc, n), model: data.model || config.deepseekModel };
}

/** Only well-formed entries, on real pages, in page order. */
export function clean(list, pageCount) {
  if (!Array.isArray(list)) throw new Error('DeepSeek did not answer with a contents list');
  const out = [];
  const seen = new Set();
  for (const e of list) {
    const title = oneLine(String(e?.t ?? e?.title ?? '')).slice(0, 200);
    const page = Number(e?.p ?? e?.page);
    const level = Math.max(0, Math.min(2, Math.round(Number(e?.l ?? e?.level) || 0)));
    if (!title || !Number.isInteger(page) || page < 1 || page > pageCount) continue;
    const key = `${page}|${title.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ title, page, level });
  }
  // stable sort by page: the model's order is kept within a page
  return out.map((e, i) => [e, i]).sort((a, b) => a[0].page - b[0].page || a[1] - b[1]).map(([e]) => e).slice(0, 1000);
}
