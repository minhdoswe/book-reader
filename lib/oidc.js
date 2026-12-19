// Sign-in through Keycloak (OpenID Connect: authorization code + PKCE).
// On when OIDC_ISSUER is set. Keycloak proves who you are; the app then starts its own
// session (lib/auth.js), the same one the password login uses.
import * as oidc from 'openid-client';
import { config } from './config.js';

export const CALLBACK_PATH = '/api/auth/callback';
const FLOW_COOKIE = 'br_oidc';
const FLOW_MINUTES = 10; // time to finish logging in at Keycloak

export const ssoEnabled = () => Boolean(config.oidc);

function settings() {
  if (!config.oidc) throw new Error('Single sign-on is off (OIDC_ISSUER is not set)');
  return config.oidc;
}

/** An absolute URL on this app's public address. */
export const appUrl = (path) => new URL(path, settings().appUrl);

// Keycloak's endpoints, fetched once. A failure isn't kept, so a Keycloak that was down
// is asked again on the next login.
let discovered;
function client() {
  const s = settings();
  discovered ??= oidc
    .discovery(new URL(s.issuer), s.clientId, s.clientSecret, undefined, {
      // plain http is only for a Keycloak on this machine during development
      execute: s.issuer.startsWith('http:') ? [oidc.allowInsecureRequests] : [],
    })
    .catch((err) => {
      discovered = undefined;
      throw err;
    });
  return discovered;
}

/** Where a login may return to: a path on this site, nothing else. */
export function safeReturnPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return '/';
  return value;
}

export const flowCookie = {
  name: FLOW_COOKIE,
  options: () => ({
    httpOnly: true,
    // Lax: the cookie has to come back on Keycloak's redirect, a cross-site navigation
    sameSite: 'lax',
    secure: settings().appUrl.startsWith('https:'),
    path: '/api/auth',
    maxAge: FLOW_MINUTES * 60,
  }),
};

/** Start a login: the Keycloak URL to send the browser to, and this attempt's cookie value. */
export async function beginLogin(returnTo) {
  const cfg = await client();
  const flow = {
    state: oidc.randomState(),
    verifier: oidc.randomPKCECodeVerifier(),
    nonce: oidc.randomNonce(),
    returnTo: safeReturnPath(returnTo),
  };
  const url = oidc.buildAuthorizationUrl(cfg, {
    redirect_uri: appUrl(CALLBACK_PATH).href,
    scope: 'openid',
    code_challenge: await oidc.calculatePKCECodeChallenge(flow.verifier),
    code_challenge_method: 'S256',
    state: flow.state,
    nonce: flow.nonce,
  });
  return { url: url.href, cookie: Buffer.from(JSON.stringify(flow)).toString('base64url') };
}

function readFlow(value) {
  if (!value || value.length > 2000) return null;
  try {
    const f = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (typeof f.state === 'string' && typeof f.verifier === 'string' && typeof f.nonce === 'string') {
      return { state: f.state, verifier: f.verifier, nonce: f.nonce, returnTo: safeReturnPath(f.returnTo) };
    }
  } catch { /* fall through */ }
  return null;
}

/**
 * Finish a login from Keycloak's redirect to CALLBACK_PATH. Checks state, PKCE, nonce and the
 * signed ID token. Returns where to go next; throws when anything doesn't check out.
 */
export async function finishLogin(search, cookie) {
  const flow = readFlow(cookie);
  if (!flow) throw new Error('no login in progress in this browser (expired, or started elsewhere)');
  const cfg = await client();
  // Built from APP_URL, not from the request: behind Caddy the request URL isn't the public
  // one, and the token request has to repeat the redirect_uri exactly.
  const current = new URL(CALLBACK_PATH + search, settings().appUrl);
  const tokens = await oidc.authorizationCodeGrant(cfg, current, {
    pkceCodeVerifier: flow.verifier,
    expectedState: flow.state,
    expectedNonce: flow.nonce,
  });
  const claims = tokens.claims();
  return { returnTo: flow.returnTo, user: String(claims?.preferred_username ?? claims?.sub ?? '?') };
}

/** Keycloak's logout page, which ends the single sign-on session and comes back to `returnPath`. */
export async function logoutUrl(returnPath) {
  const cfg = await client();
  return oidc.buildEndSessionUrl(cfg, { post_logout_redirect_uri: appUrl(returnPath).href }).href;
}
