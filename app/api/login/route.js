import { clientIp, isHttps, json } from '../../../lib/api.js';
import {
  SESSION_COOKIE, isBanned, passwordMatches, recordFailure, clearFailures, createSession, sessionCookieOptions,
} from '../../../lib/auth.js';
import { ssoEnabled } from '../../../lib/oidc.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function POST(req) {
  // With single sign-on the password login is off: Keycloak handles logins
  if (ssoEnabled()) return json({ error: 'log in through the login server' }, 404);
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
      res.cookies.set(SESSION_COOKIE, token, sessionCookieOptions(isHttps(req)));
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
