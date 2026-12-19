import { cookies } from 'next/headers';
import { SESSION_COOKIE, sessionValid } from '../lib/auth.js';
import { settings } from '../lib/db.js';
import { ssoEnabled } from '../lib/oidc.js';
import Login from './login.js';
import Reader from './reader.js';

export const dynamic = 'force-dynamic';

export default async function Page({ searchParams }) {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!(await sessionValid(token))) {
    if (!ssoEnabled()) return <Login />;
    // Back from the login server with a reason to stop here; else <Login sso> goes straight to it
    const params = await searchParams;
    const reason = 'signed_out' in params ? 'signed_out' : typeof params.auth_error === 'string' ? params.auth_error : null;
    return <Login sso reason={reason} />;
  }
  return <Reader initialSettings={await settings.get()} />;
}
