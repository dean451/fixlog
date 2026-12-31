import { rmSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, schemaSql } from './app.js';
import { openDatabase, StartupError } from './db.js';
import { seed } from './seed.js';
import { mailSettings } from './mail.js';
import { paySettings } from './pay.js';
import { demoCopies, MAX_DEMO_FILE } from './copies.js';

// --demo ignores the real database and sign-in, even when .env is loaded.
const demoOnly = process.argv.includes('--demo');
const { DATABASE_URL, GOOGLE_CLIENT_ID, COOKIE_SECRET, NODE_ENV } = demoOnly ? { NODE_ENV: process.env.NODE_ENV } : process.env;
const stop = (message) => { console.error(`\n${message}\n`); process.exit(1); };

// Only for permanent data: the demo never emails anyone.
let mail = null;
try { if (DATABASE_URL) mail = mailSettings(process.env); } catch (e) { stop(e.message); }
// Sample data is always a demo, wherever it runs, so every page says so and nobody takes it for a real community.
const isDemo = !DATABASE_URL;
// Test payments only, and only in the demo, so they never mix with real balances.
let pay = null;
try { pay = isDemo && NODE_ENV !== 'production' ? paySettings(process.env) : null; } catch (e) { stop(e.message); }
if (pay) console.log('Test bank payments are on. No real money moves.');
async function sampleData() {
  const { newDb } = await import('pg-mem'), pool = new (newDb().adapters.createPg().Pool)();
  await pool.query(schemaSql);
  await seed(pool, 40);
  return pool;
}

let app;
if (isDemo && !GOOGLE_CLIENT_ID && !pay) {
  // Each visitor gets a copy of their own. Test payments and Google sign-in are set up for one Fixlog, so those share one.
  console.log('Demo: every visitor gets a community of their own. It is cleared after an hour without use.');
  const dir = await mkdtemp(join(tmpdir(), 'fixlog-demo-')), secure = NODE_ENV === 'production', max = Number(process.env.DEMO_COPIES ?? 100);
  if (!Number.isInteger(max) || max < 1) stop('DEMO_COPIES in .env must be a whole number, such as 100.');
  const copies = await demoCopies({ dir, max, secure, spares: secure ? 10 : 2, make: async ({ secret, uploadDir }) =>
    build({ pool: await sampleData(), uploadDir, secret, logger: { level: 'warn' }, demo: true, devLogin: true, secureCookies: secure, maxFile: MAX_DEMO_FILE }) });
  setInterval(() => copies.each(async (a) => { await a.escalate(); await a.billDues(); }).catch(e => console.error(e)), 15 * 60 * 1000);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { rmSync(dir, { recursive: true, force: true }); process.exit(0); });
  app = { listen: (at) => new Promise((ok, no) => { copies.server.once('error', no); copies.server.listen(at, () => { console.log(`Fixlog is running on http://localhost:${at.port}`); ok(); }); }) };
} else {
  let pool;
  if (DATABASE_URL) {
    if (!COOKIE_SECRET || COOKIE_SECRET.length < 32) stop('Set COOKIE_SECRET in .env to at least 32 random characters. Without it, anyone could forge a sign-in.');
    try { ({ pool } = await openDatabase(DATABASE_URL)); } catch (e) { if (e instanceof StartupError) stop(e.message); throw e; }
    await pool.query(schemaSql); // a real database starts empty: the first person to sign in sets up a community
  } else {
    pool = await sampleData();
    console.log('Demo: sample data that resets on every restart. For permanent data, run: npm run db');
  }
  app = await build({ pool, uploadDir: process.env.UPLOAD_DIR ?? (DATABASE_URL ? './uploads' : './uploads/demo'), logger: true,
    secret: COOKIE_SECRET, googleClientId: GOOGLE_CLIENT_ID, mail, pay, demo: isDemo }); // sample data is a demo even with Google sign-in on
  setInterval(() => app.escalate().then(ids => ids.length && app.log.warn({ ids }, 'escalated')).catch(e => app.log.error(e)), 15 * 60 * 1000);
  setInterval(() => app.billDues().catch(e => app.log.error(e)), 15 * 60 * 1000); // posts dues when a month begins
  if (pay) setInterval(() => app.runPayments().catch(e => app.log.error(e)), 20 * 1000);
  if (mail) setInterval(() => app.sendAlerts().catch(e => app.log.error(e)), 60 * 1000);
}
// Real data stays on this computer until the server is set up for the internet (NODE_ENV=production, behind https).
// Without Google, anyone could sign in as anyone; with it, sign-ins would cross the network unencrypted.
const host = process.env.HOST ?? (DATABASE_URL && NODE_ENV !== 'production' ? 'localhost' : '0.0.0.0');
const port = Number(process.env.PORT ?? (process.argv.includes('--demo') ? 3001 : 3000));
// npm run update stops the Fixlog that runs from this folder, and this is how it finds it.
const pidFile = new URL('../.fixlog.pid', import.meta.url);
try { await app.listen({ port, host }); if (!demoOnly) await writeFile(pidFile, String(process.pid)); }
catch (e) { if (e.code === 'EADDRINUSE') stop(`Something is already running on port ${port}, probably an earlier Fixlog. Stop it first.`); throw e; }
