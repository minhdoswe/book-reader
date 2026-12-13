import { json, withAuth, paramId, badId } from '../../../../../lib/api.js';
import { highlights } from '../../../../../lib/db.js';

export const GET = withAuth(async (req, ctx) => {
  const id = await paramId(ctx);
  if (!id) return badId();
  return json(await highlights.byBook(id));
});
