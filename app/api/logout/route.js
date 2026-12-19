import { json } from '../../../lib/api.js';
import { SESSION_COOKIE, deleteSession, sessionCookieOptions } from '../../../lib/auth.js';
import { logoutUrl, ssoEnabled } from '../../../lib/oidc.js';

// Ends this device's session. With single sign-on, `redirect` is Keycloak's logout page, which
// ends the Keycloak session too (otherwise the next visit would sign straight back in).
export async function POST(req) {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  if (token) await deleteSession(token).catch(() => {});
  let redirect;
  if (ssoEnabled()) {
    redirect = await logoutUrl('/?signed_out=1').catch((err) => {
      console.error('[auth] login server unreachable:', err);
      return '/?signed_out=1';
    });
  }
  const res = json({ ok: true, redirect });
  res.cookies.set(SESSION_COOKIE, '', { ...sessionCookieOptions(false), maxAge: 0 });
  return res;
}
