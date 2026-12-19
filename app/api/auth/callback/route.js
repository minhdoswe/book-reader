// GET /api/auth/callback: Keycloak sends the browser back here with a one-time code.
import { NextResponse } from 'next/server';
import { clientIp, isHttps, json } from '../../../../lib/api.js';
import { SESSION_COOKIE, createSession, sessionCookieOptions } from '../../../../lib/auth.js';
import { appUrl, finishLogin, flowCookie, ssoEnabled } from '../../../../lib/oidc.js';

export async function GET(req) {
  if (!ssoEnabled()) return json({ error: 'single sign-on is off' }, 404);
  let res;
  try {
    const { returnTo, user } = await finishLogin(req.nextUrl.search, req.cookies.get(flowCookie.name)?.value);
    const token = await createSession(clientIp(req), req.headers.get('user-agent'));
    res = NextResponse.redirect(appUrl(returnTo), 303);
    res.cookies.set(SESSION_COOKIE, token, sessionCookieOptions(isHttps(req)));
    console.log(`[auth] signed in as ${user} from ${clientIp(req)}`);
  } catch (err) {
    console.warn('[auth] sign-in failed:', err?.message || err);
    res = NextResponse.redirect(appUrl('/?auth_error=failed'), 303);
  }
  res.cookies.set(flowCookie.name, '', { ...flowCookie.options(), maxAge: 0 });
  return res;
}
