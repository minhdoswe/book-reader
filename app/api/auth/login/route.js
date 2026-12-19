// GET /api/auth/login?next=/path → Keycloak's login page (or straight back, if already signed in there).
import { NextResponse } from 'next/server';
import { json } from '../../../../lib/api.js';
import { appUrl, beginLogin, flowCookie, ssoEnabled } from '../../../../lib/oidc.js';

export async function GET(req) {
  if (!ssoEnabled()) return json({ error: 'single sign-on is off' }, 404);
  try {
    const { url, cookie } = await beginLogin(req.nextUrl.searchParams.get('next'));
    const res = NextResponse.redirect(url, 303);
    res.cookies.set(flowCookie.name, cookie, flowCookie.options());
    return res;
  } catch (err) {
    console.error('[auth] login server unreachable:', err);
    return NextResponse.redirect(appUrl('/?auth_error=unreachable'), 303);
  }
}
