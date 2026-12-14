// Text extracted from the PDF (done in the browser), cached so a book opens fast on any device.
import { json, withAuth, paramId, badId, notFound } from '../../../../../lib/api.js';
import { books, textCache } from '../../../../../lib/db.js';
import { startToc, cleanOutline } from '../../../../../lib/toc.js';

export const GET = withAuth(async (req, ctx) => {
  const id = await paramId(ctx);
  if (!id) return badId();
  const cached = await textCache.get(id);
  return cached ? json(cached) : notFound();
});

export const PUT = withAuth(async (req, ctx) => {
  const id = await paramId(ctx);
  if (!id) return badId();
  if (!(await books.get(id))) return notFound();
  const { v, pages, outline } = await req.json();
  if (!Number.isInteger(v) || !Array.isArray(pages)) return json({ error: 'invalid body' }, 400);
  await textCache.put(id, v, pages);
  // a new book's text: DeepSeek writes its table of contents, once (nothing if it was
  // ever built). Awaited only until the build is under way, so the reader sees it working.
  await startToc(id, { outline: cleanOutline(outline) }).catch((err) => console.error('[toc]', err.message));
  return json({ ok: true });
});
