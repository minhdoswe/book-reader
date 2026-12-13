import { withAuth, paramId, badId, notFound } from '../../../../../lib/api.js';
import { books } from '../../../../../lib/db.js';

export const GET = withAuth(async (req, ctx) => {
  const id = await paramId(ctx);
  if (!id) return badId();
  const cover = await books.cover(id);
  const m = cover?.match(/^data:(image\/[a-z+]+);base64,(.+)$/);
  if (!m) return notFound();
  return new Response(Buffer.from(m[2], 'base64'), {
    headers: { 'Content-Type': m[1], 'Cache-Control': 'private, max-age=86400' },
  });
});
