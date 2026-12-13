// Admin commands. Run with:  npm run admin -- <command>
//
//   bans               list banned IP addresses
//   unban <ip>         remove a ban (use the address exactly as listed by "bans")
//   failed             list addresses with wrong-password attempts not yet banned
//   logout-all         sign out every device
import { config } from '../lib/config.js';
import { pool, q, migrate } from '../lib/db.js';
import { normalizeIp } from '../lib/auth.js';

if (!config.databaseUrl) {
  console.error('DATABASE_URL is not set.');
  process.exit(1);
}
await migrate();
const [cmd, arg] = process.argv.slice(2);

try {
  if (cmd === 'bans') {
    const { rows } = await q('SELECT ip, banned_at, attempts, user_agent FROM banned_ips ORDER BY banned_at DESC');
    if (!rows.length) console.log('No banned IPs.');
    for (const r of rows) console.log(`${r.ip}\tbanned ${r.banned_at.toISOString()}\t${r.attempts} attempts\t${r.user_agent || ''}`);
  } else if (cmd === 'unban' && arg) {
    const ip = arg.includes('/') ? arg : normalizeIp(arg);
    const { rowCount } = await q('DELETE FROM banned_ips WHERE ip = $1', [ip]);
    await q('DELETE FROM failed_logins WHERE ip = $1', [ip]);
    console.log(rowCount ? `Unbanned ${ip}. It takes effect within 5 seconds.` : `${ip} was not banned.`);
  } else if (cmd === 'failed') {
    const { rows } = await q('SELECT ip, count, last_at FROM failed_logins ORDER BY last_at DESC');
    if (!rows.length) console.log('No pending failed attempts.');
    for (const r of rows) console.log(`${r.ip}\t${r.count} wrong\tlast ${r.last_at.toISOString()}`);
  } else if (cmd === 'logout-all') {
    const { rowCount } = await q('DELETE FROM sessions');
    console.log(`Signed out ${rowCount} session(s).`);
  } else {
    console.log('Usage: npm run admin -- bans | unban <ip> | failed | logout-all');
    process.exitCode = 1;
  }
} finally {
  await pool.end();
}
