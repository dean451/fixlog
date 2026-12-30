// An empty database for one test: in memory, or a schema of its own on real Postgres (npm run test:pg).
import { randomUUID } from 'node:crypto';
import { newDb } from 'pg-mem';
import pg from 'pg';

const url = process.env.TEST_DATABASE_URL;
if (url && !new URL(url).pathname.endsWith('_test')) throw new Error('TEST_DATABASE_URL must name a database ending in _test');
export async function freshPool() {
  if (!url) return new (newDb().adapters.createPg().Pool)();
  const schema = `t_${randomUUID().replaceAll('-', '')}`, admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  return new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 4, allowExitOnIdle: true });
}
