// The book's table of contents, built by DeepSeek (see lib/toc.js).
//   GET  → { status: disabled | none | working | ready | failed, items?, error? }
//   POST { outline?, force? } → starts building it (once the book's text is cached)
import { json, withAuth, paramId, badId, notFound } from '../../../../../lib/api.js';
import { books } from '../../../../../lib/db.js';
import { tocState, startToc } from '../../../../../lib/toc.js';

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
  const outline = (Array.isArray(body.outline) ? body.outline : [])
    .slice(0, 3000)
    .filter((o) => o && typeof o.title === 'string' && Number.isInteger(o.page))
    .map((o) => ({ title: o.title.slice(0, 300), page: o.page, depth: Number.isInteger(o.depth) ? o.depth : 0 }));
  return json(await startToc(id, { outline, force: body.force === true }));
});
