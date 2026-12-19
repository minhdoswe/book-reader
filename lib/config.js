// Server configuration from environment variables (.env in development).
import path from 'node:path';

const int = (v, d) => (v === undefined || v === '' ? d : Number.parseInt(v, 10));

export const config = {
  databaseUrl: process.env.DATABASE_URL || '',
  password: process.env.APP_PASSWORD || '',
  port: int(process.env.PORT, 3000),
  host: process.env.HOST || '0.0.0.0',
  // where PDF files are stored
  dataDir: path.resolve(/* turbopackIgnore: true */ process.env.DATA_DIR || './data'),
  // How many reverse proxies (Caddy, nginx, Cloudflare…) sit in front of this server.
  // 0 = browsers connect directly. If wrong, bans hit the wrong address.
  trustProxy: int(process.env.TRUST_PROXY, 0),
  // wrong passwords from one IP before it is banned forever
  maxFailedAttempts: int(process.env.MAX_FAILED_ATTEMPTS, 3),
  sessionDays: int(process.env.SESSION_DAYS, 90),
  // DeepSeek builds each book's table of contents (optional: without a key the app
  // lists the PDF's bookmarks or the headings it finds)
  deepseekKey: process.env.DEEPSEEK_API_KEY || '',
  deepseekModel: process.env.DEEPSEEK_MODEL || 'deepseek-flash',
  deepseekUrl: (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, ''),
  // Single sign-on through Keycloak (lib/oidc.js). null = password login.
  oidc: process.env.OIDC_ISSUER?.trim()
    ? {
      issuer: process.env.OIDC_ISSUER.trim(),
      clientId: process.env.OIDC_CLIENT_ID?.trim() || 'bookreader',
      clientSecret: process.env.OIDC_CLIENT_SECRET?.trim() || '',
      appUrl: (process.env.APP_URL?.trim() || '').replace(/\/+$/, ''),
    }
    : null,
};

export function checkConfig() {
  const problems = [];
  if (!config.databaseUrl) problems.push('DATABASE_URL is not set (e.g. postgres://user:pass@localhost:5432/bookreader).');
  if (config.oidc) {
    if (!config.oidc.clientSecret) problems.push('OIDC_ISSUER is set, so OIDC_CLIENT_SECRET must be set too.');
    if (!/^https?:\/\//.test(config.oidc.appUrl)) problems.push('OIDC_ISSUER is set, so APP_URL must be set too (e.g. https://books.example.com).');
  } else if (!config.password) problems.push('APP_PASSWORD is not set (or set OIDC_ISSUER to log in through Keycloak).');
  else if (config.password.length < 10) problems.push('APP_PASSWORD must be at least 10 characters.');
  if (problems.length) {
    console.error(`\nCannot start:\n  - ${problems.join('\n  - ')}\nSet them in .env (development) or the environment (production).\n`);
    process.exit(1);
  }
}
