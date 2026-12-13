import { cookies } from 'next/headers';
import { SESSION_COOKIE, sessionValid } from '../lib/auth.js';
import { settings } from '../lib/db.js';
import Login from './login.js';
import Reader from './reader.js';

export const dynamic = 'force-dynamic';

export default async function Page() {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!(await sessionValid(token))) return <Login />;
  return <Reader initialSettings={await settings.get()} />;
}
