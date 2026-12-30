import { build, schemaSql } from './app.js';
import { openDatabase, StartupError } from './db.js';
import { seed } from './seed.js';
import { mailSettings } from './mail.js';

const { DATABASE_URL, GOOGLE_CLIENT_ID, COOKIE_SECRET, NODE_ENV } = process.env;
const stop = (message) => { console.error(`\n${message}\n`); process.exit(1); };

let pool;
if (DATABASE_URL) {
  if (!COOKIE_SECRET || COOKIE_SECRET.length < 32) stop('Set COOKIE_SECRET in .env to at least 32 random characters. Without it, anyone could forge a sign-in.');
  try { ({ pool } = await openDatabase(DATABASE_URL)); } catch (e) { if (e instanceof StartupError) stop(e.message); throw e; }
} else {
  const { newDb } = await import('pg-mem');
  pool = new (newDb().adapters.createPg().Pool)();
  console.log('Demo: sample data that resets on every restart. For permanent data, run: npm run db');
}
// Only for permanent data: the demo never emails anyone.
let mail = null;
try { if (DATABASE_URL) mail = mailSettings(process.env); } catch (e) { stop(e.message); }
await pool.query(schemaSql);
if (!DATABASE_URL) await seed(pool, 40); // a real database starts empty: the first person to sign in sets up a community
const app = await build({ pool, uploadDir: process.env.UPLOAD_DIR ?? (DATABASE_URL ? './uploads' : './uploads/demo'), logger: true,
  secret: COOKIE_SECRET, googleClientId: GOOGLE_CLIENT_ID, mail,
  demo: !DATABASE_URL && NODE_ENV !== 'production' }); // sample data is a demo even with Google sign-in on
setInterval(() => app.escalate().then(ids => ids.length && app.log.warn({ ids }, 'escalated')).catch(e => app.log.error(e)), 15 * 60 * 1000);
setInterval(() => app.billDues().catch(e => app.log.error(e)), 15 * 60 * 1000); // posts dues when a month begins
if (mail) setInterval(() => app.sendAlerts().catch(e => app.log.error(e)), 60 * 1000);
// Real data stays on this computer until the server is set up for the internet (NODE_ENV=production, behind https).
// Without Google, anyone could sign in as anyone; with it, sign-ins would cross the network unencrypted.
const host = process.env.HOST ?? (DATABASE_URL && NODE_ENV !== 'production' ? 'localhost' : '0.0.0.0');
const port = Number(process.env.PORT ?? (process.argv.includes('--demo') ? 3001 : 3000));
try { await app.listen({ port, host }); }
catch (e) { if (e.code === 'EADDRINUSE') stop(`Something is already running on port ${port}, probably an earlier Fixlog. Stop it first.`); throw e; }
