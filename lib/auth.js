// Password login, sessions and permanent IP bans. (Keycloak login: lib/oidc.js.)
import crypto from 'node:crypto';
import { config } from './config.js';
import { q } from './db.js';

export const SESSION_COOKIE = 'br_session';

/* ---------------- client IP ---------------- */

/** Expand an IPv6 address to 8 groups of 4 hex digits. */
function expandV6(ip) {
  const [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined ? (tail ? tail.split(':') : []) : null;
  const parts = t === null ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return parts.map((p) => p.padStart(4, '0').toLowerCase());
}

/**
 * Normalise an address for banning. IPv4 is kept as-is. IPv6 is reduced to its
 * /64 network, because one home or server usually gets a whole /64 and could
 * otherwise rotate through billions of addresses to get around a ban.
 */
export function normalizeIp(raw) {
  let ip = String(raw || '').trim().replace(/%.*$/, ''); // drop zone id
  if (!ip) return 'unknown';
  const v4mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (v4mapped) return v4mapped[1];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return ip;
  if (ip.includes(':')) {
    if (ip === '::1') return '::1';
    return `${expandV6(ip).slice(0, 4).join(':')}::/64`;
  }
  return ip;
}

/**
 * The real client address of a Node request. With `hops` trusted proxies in
 * front, the address is taken from the X-Forwarded-For entries those proxies
 * appended (counting from the right), so a client can't fake it.
 */
export function clientIpFromNode(req, hops) {
  const remote = req.socket?.remoteAddress || '';
  if (!hops) return remote;
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  const chain = [remote, ...xff.reverse()]; // nearest first
  return chain[Math.min(hops, chain.length - 1)];
}

/* ---------------- bans ---------------- */

// ip -> { banned, at }. Kept on globalThis so server.mjs and the bundled API
// routes share it: a ban made by the login route applies to the next request
// immediately. (Unbans from the admin command, another process, take ≤5 s.)
const banCache = (globalThis.__bookreaderBanCache ||= new Map());
const BAN_CACHE_MS = 5000;

export async function isBanned(ip, { useCache = false } = {}) {
  const c = banCache.get(ip);
  if (useCache && c && Date.now() - c.at < BAN_CACHE_MS) return c.banned;
  const { rowCount } = await q('SELECT 1 FROM banned_ips WHERE ip = $1', [ip]);
  banCache.set(ip, { banned: rowCount > 0, at: Date.now() });
  if (banCache.size > 10000) banCache.clear();
  return rowCount > 0;
}

/** Record a wrong password. Returns { banned, remaining }. */
export async function recordFailure(ip, userAgent) {
  const { rows } = await q(`
    INSERT INTO failed_logins (ip, count, last_at) VALUES ($1, 1, now())
    ON CONFLICT (ip) DO UPDATE SET count = failed_logins.count + 1, last_at = now()
    RETURNING count`, [ip]);
  const count = rows[0].count;
  if (count >= config.maxFailedAttempts) {
    await q(`INSERT INTO banned_ips (ip, attempts, user_agent) VALUES ($1, $2, $3)
             ON CONFLICT (ip) DO NOTHING`, [ip, count, String(userAgent || '').slice(0, 300)]);
    await q('DELETE FROM failed_logins WHERE ip = $1', [ip]);
    banCache.set(ip, { banned: true, at: Date.now() });
    console.warn(`[auth] banned ${ip} after ${count} wrong passwords`);
    return { banned: true, remaining: 0 };
  }
  return { banned: false, remaining: config.maxFailedAttempts - count };
}

export const clearFailures = (ip) => q('DELETE FROM failed_logins WHERE ip = $1', [ip]);

/* ---------------- password ---------------- */

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();

/** Constant-time comparison, so response timing doesn't leak the password. */
export function passwordMatches(input) {
  return crypto.timingSafeEqual(sha256(input), sha256(config.password));
}

/* ---------------- sessions ---------------- */

const tokenHash = (token) => sha256(token).toString('hex');

export async function createSession(ip, userAgent) {
  const token = crypto.randomBytes(32).toString('base64url');
  await q(`INSERT INTO sessions (token_hash, ip, user_agent, expires_at)
           VALUES ($1, $2, $3, now() + make_interval(days => $4))`,
  [tokenHash(token), ip, String(userAgent || '').slice(0, 300), config.sessionDays]);
  await q('DELETE FROM sessions WHERE expires_at < now()');
  return token;
}

export async function sessionValid(token) {
  if (!token || token.length > 200) return false;
  const { rowCount } = await q('SELECT 1 FROM sessions WHERE token_hash = $1 AND expires_at > now()', [tokenHash(token)]);
  return rowCount > 0;
}

export const deleteSession = (token) => q('DELETE FROM sessions WHERE token_hash = $1', [tokenHash(token || '')]);

export const sessionMaxAge = () => config.sessionDays * 24 * 60 * 60;

/**
 * Lax, not Strict: with single sign-on the session starts on Keycloak's redirect back, a
 * cross-site navigation, and a Strict cookie set there may not be sent on the next page.
 * Cross-site writes are still refused (withAuth checks the Origin header).
 */
export const sessionCookieOptions = (secure) => ({
  httpOnly: true,
  sameSite: 'lax',
  secure,
  path: '/',
  maxAge: sessionMaxAge(),
});
