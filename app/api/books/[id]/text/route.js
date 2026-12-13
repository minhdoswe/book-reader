// Text extracted from the PDF (done in the browser), cached so a book opens fast on any device.
import { json, withAuth, paramId, badId, notFound } from '../../../../../lib/api.js';
import { books, textCache } from '../../../../../lib/db.js';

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
  const { v, pages } = await req.json();
  if (!Number.isInteger(v) || !Array.isArray(pages)) return json({ error: 'invalid body' }, 400);
  await textCache.put(id, v, pages);
  return json({ ok: true });
});
