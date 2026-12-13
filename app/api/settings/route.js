// Reading settings: theme, font, size, spacing, layout, voice…
import { json, withAuth } from '../../../lib/api.js';
import { settings } from '../../../lib/db.js';

export const GET = withAuth(async () => json((await settings.get()) || {}));

export const PUT = withAuth(async (req) => {
  const text = await req.text();
  if (text.length > 50_000) return json({ error: 'too large' }, 413);
  const data = JSON.parse(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) return json({ error: 'invalid body' }, 400);
  await settings.put(data);
  return json({ ok: true });
});
