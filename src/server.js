import pg from 'pg';
import { build, schemaSql } from './app.js';
import { seed } from './seed.js';

let pool;
if (process.env.DATABASE_URL) pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
else {
  const { newDb } = await import('pg-mem');
  pool = new (newDb().adapters.createPg().Pool)();
  console.log('No DATABASE_URL set: using an in-memory database (resets on restart).');
}
await pool.query(schemaSql);
await seed(pool, 104);
const app = await build({ pool, uploadDir: process.env.UPLOAD_DIR ?? './uploads', logger: true,
  secret: process.env.COOKIE_SECRET, googleClientId: process.env.GOOGLE_CLIENT_ID });
setInterval(() => app.escalate().then(ids => ids.length && app.log.warn({ ids }, 'escalated')), 15 * 60 * 1000);
await app.listen({ port: Number(process.env.PORT ?? 3000), host: '0.0.0.0' });
