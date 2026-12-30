// Connects to the permanent database, and makes sure only one server uses it at a time: the audit log, check-ins and
// votes are queued in memory, so two servers on one database could break the audit chain or accept a vote twice.
import pg from 'pg';

const LOCK = 7236964; // any number, as long as it never changes
export class StartupError extends Error {}

async function holdLock(connectionString, onLost) {
  const client = new pg.Client({ connectionString, keepAlive: true });
  client.on('error', () => {}); // 'end' follows and is handled below
  try {
    await client.connect();
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK]);
    if (!rows[0].ok) throw new StartupError('Fixlog is already running on this database. Stop that one first.');
  } catch (e) { await client.end().catch(() => {}); throw e; }
  client.once('end', onLost);
  return client;
}

// exclusive: false is for tools that only read.
export async function openDatabase(connectionString, { log = console.error, exit = () => process.exit(1), exclusive = true } = {}) {
  let closing = false, client;
  // The database can go away for a moment, such as when Docker restarts. Take the lock again when it is back.
  const regain = async () => {
    if (closing) return;
    log('Lost the database. Trying to reconnect.');
    for (;;) {
      await new Promise(r => setTimeout(r, 1000));
      if (closing) return;
      try { client = await holdLock(connectionString, regain); return log('The database is back.'); }
      catch (e) { if (e instanceof StartupError) { log(e.message); return exit(); } }
    }
  };
  try { if (exclusive) client = await holdLock(connectionString, regain); }
  catch (e) {
    if (e instanceof StartupError) throw e;
    if (e.code === '28P01') throw new StartupError("The database refused the password in .env.");
    throw new StartupError(`Can't reach the database (${e.code ?? e.message}). Open OrbStack or Docker, then run: npm run db`);
  }
  const pool = new pg.Pool({ connectionString });
  pool.on('error', () => {}); // an idle connection dropped; the pool opens a new one when needed
  return { pool, close: async () => { closing = true; await pool.end(); await client?.end(); } };
}
