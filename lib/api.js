// Helpers shared by the API route handlers.
import { NextResponse } from 'next/server';
import { SESSION_COOKIE, sessionValid } from './auth.js';
import { ID_RE } from './db.js';

/** Client IP, as determined by server.mjs (never taken from the client directly). */
export const clientIp = (req) => req.headers.get('x-bookreader-ip') || 'unknown';
export const isHttps = (req) => req.headers.get('x-bookreader-proto') === 'https';

export const json = (data, status = 200) =>
  NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

/** Reject cross-site writes (in addition to the SameSite=Strict cookie). */
function sameOrigin(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return true;
  const origin = req.headers.get('origin');
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.get('host');
  } catch {
    return false;
  }
}

/** Wrap a route handler: requires a signed-in session; turns errors into 500s. */
export function withAuth(handler) {
  return async (req, ctx) => {
    try {
      if (!sameOrigin(req)) return json({ error: 'cross-site request refused' }, 403);
      if (!(await sessionValid(req.cookies.get(SESSION_COOKIE)?.value))) return json({ error: 'not signed in' }, 401);
      return await handler(req, ctx);
    } catch (err) {
      console.error(`[api] ${req.method} ${req.nextUrl.pathname}`, err);
      return json({ error: 'server error' }, 500);
    }
  };
}

/** The [id] route parameter, or null if it isn't a valid id. */
export async function paramId(ctx) {
  const { id } = await ctx.params;
  return ID_RE.test(id) ? id : null;
}

export const badId = () => json({ error: 'invalid id' }, 400);
export const notFound = () => json({ error: 'not found' }, 404);
