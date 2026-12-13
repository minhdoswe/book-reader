import { json } from '../../../lib/api.js';
import { SESSION_COOKIE, deleteSession } from '../../../lib/auth.js';

export async function POST(req) {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  if (token) await deleteSession(token).catch(() => {});
  const res = json({ ok: true });
  res.cookies.set(SESSION_COOKIE, '', { httpOnly: true, sameSite: 'strict', path: '/', maxAge: 0 });
  return res;
}
