import { clientIp, isHttps, json } from '../../../lib/api.js';
import {
  SESSION_COOKIE, isBanned, passwordMatches, recordFailure, clearFailures, createSession, sessionMaxAge,
} from '../../../lib/auth.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function POST(req) {
  const ip = clientIp(req);
  const ua = req.headers.get('user-agent');
  try {
    if (await isBanned(ip)) return json({ error: 'banned' }, 403);

    let body = {};
    try { body = await req.json(); } catch { /* empty or invalid body counts as a wrong password */ }
    const password = typeof body.password === 'string' ? body.password : '';

    if (password && passwordMatches(password)) {
      await clearFailures(ip);
      const token = await createSession(ip, ua);
      const res = json({ ok: true });
      res.cookies.set(SESSION_COOKIE, token, {
        httpOnly: true,
        sameSite: 'strict',
        secure: isHttps(req),
        path: '/',
        maxAge: sessionMaxAge(),
      });
      return res;
    }

    await sleep(800); // slow down guessing
    const { banned, remaining } = await recordFailure(ip, ua);
    if (banned) return json({ error: 'banned' }, 403);
    return json({ error: 'wrong password', remaining }, 401);
  } catch (err) {
    console.error('[login]', err);
    return json({ error: 'server error' }, 500);
  }
}
