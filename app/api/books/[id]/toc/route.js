// The book's table of contents, built by DeepSeek (see lib/toc.js).
//   GET  → { status: disabled | none | working | ready | failed, items?, error? }
//   POST { outline?, force? } → builds it if it was never built; with force, also builds
//        again after a failed or empty build. A finished list is never rebuilt.
import { json, withAuth, paramId, badId, notFound } from '../../../../../lib/api.js';
import { books } from '../../../../../lib/db.js';
import { tocState, startToc, cleanOutline } from '../../../../../lib/toc.js';

export const GET = withAuth(async (req, ctx) => {
  const id = await paramId(ctx);
  if (!id) return badId();
  return json(await tocState(id));
});

export const POST = withAuth(async (req, ctx) => {
  const id = await paramId(ctx);
  if (!id) return badId();
  if (!(await books.get(id))) return notFound();
  const body = await req.json().catch(() => ({}));
  return json(await startToc(id, { outline: cleanOutline(body.outline), force: body.force === true }));
});
