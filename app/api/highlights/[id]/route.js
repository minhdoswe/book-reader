import { json, withAuth, paramId, badId, notFound } from '../../../../lib/api.js';
import { books, highlights } from '../../../../lib/db.js';

const COLORS = new Set(['yellow', 'green', 'blue', 'pink']);
const isInt = (n) => Number.isInteger(n) && n >= 0;

export const PUT = withAuth(async (req, ctx) => {
  const id = await paramId(ctx);
  if (!id) return badId();
  const h = await req.json();
  if (!h || h.id !== id || typeof h.bookId !== 'string' || !isInt(h.page) || !isInt(h.para)
    || !isInt(h.start) || !isInt(h.end) || h.end < h.start || typeof h.text !== 'string' || !COLORS.has(h.color)) {
    return json({ error: 'invalid highlight' }, 400);
  }
  if (!(await books.get(h.bookId))) return notFound();
  await highlights.put(h);
  return json({ ok: true });
});

export const DELETE = withAuth(async (req, ctx) => {
  const id = await paramId(ctx);
  if (!id) return badId();
  await highlights.remove(id);
  return json({ ok: true });
});
