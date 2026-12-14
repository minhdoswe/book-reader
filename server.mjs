// Custom server in front of Next.js. It:
//  1. works out the real client IP (Next.js alone trusts whatever
//     X-Forwarded-For a client sends, which would let an attacker dodge bans),
//  2. refuses every request from a banned IP,
//  3. passes the trusted IP and protocol to Next.js in x-bookreader-* headers.
import { createServer } from 'node:http';
import next from 'next';
import { config, checkConfig } from './lib/config.js';
import { migrate } from './lib/db.js';
import { clientIpFromNode, normalizeIp, isBanned } from './lib/auth.js';

checkConfig();
await migrate();

const dev = process.env.NODE_ENV !== 'production';
const server = createServer();
const app = next({ dev, httpServer: server, hostname: 'localhost', port: config.port });
const handle = app.getRequestHandler();
await app.prepare();

server.on('request', async (req, res) => {
  const ip = normalizeIp(clientIpFromNode(req, config.trustProxy));
  const proto = config.trustProxy
    ? String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim()
    : req.socket.encrypted ? 'https' : 'http';
  // never accept these from the outside
  delete req.headers['x-bookreader-ip'];
  delete req.headers['x-bookreader-proto'];
  req.headers['x-bookreader-ip'] = ip;
  req.headers['x-bookreader-proto'] = proto;

  try {
    if (await isBanned(ip, { useCache: true })) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('403 Forbidden: this IP address has been blocked.');
      return;
    }
  } catch (err) {
    console.error('[server] database error', err.message);
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('503: database unavailable');
    return;
  }
  handle(req, res);
});

server.listen(config.port, config.host, () => {
  console.log(`> Book Reader ready on http://localhost:${config.port} (${dev ? 'development' : 'production'})`);
  console.log(config.deepseekKey
    ? `> DeepSeek table of contents: on (model ${config.deepseekModel})`
    : '> DeepSeek table of contents: off (DEEPSEEK_API_KEY is not set)');
  if (config.trustProxy) console.log(`> Trusting ${config.trustProxy} reverse prox${config.trustProxy > 1 ? 'ies' : 'y'} for client IPs`);
});
