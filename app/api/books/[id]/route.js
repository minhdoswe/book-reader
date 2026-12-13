import { json, withAuth, paramId, badId, notFound } from '../../../../lib/api.js';
import { books } from '../../../../lib/db.js';

export const GET = withAuth(async (req, ctx) => {
  const id = await paramId(ctx);
  if (!id) return badId();
  const book = await books.get(id);
  return book ? json(book) : notFound();
});

// create or update a book's details and reading progress
export const PUT = withAuth(async (req, ctx) => {
  const id = await paramId(ctx);
  if (!id) return badId();
  const body = await req.json();
  if (!body || typeof body !== 'object') return json({ error: 'invalid body' }, 400);
  return json(await books.upsert(id, body));
});

export const DELETE = withAuth(async (req, ctx) => {
  const id = await paramId(ctx);
  if (!id) return badId();
  await books.remove(id);
  return json({ ok: true });
});
