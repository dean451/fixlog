import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshPool } from '../scripts/pool-for-tests.js';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, schemaSql } from '../src/app.js';

test('the server notices when its code changed after it started', async () => {
  const pool = await freshPool();
  await pool.query(schemaSql);
  const codeDir = await mkdtemp(join(tmpdir(), 'code-'));
  await writeFile(join(codeDir, 'a.js'), 'one');
  const start = async () => build({ pool, codeDir, uploadDir: await mkdtemp(join(tmpdir(), 'v-')) });
  const version = async (app) => (await app.inject({ url: '/version' })).json();

  const app = await start();
  const before = await version(app);
  assert.equal(before.restart_needed, false);
  await writeFile(join(codeDir, 'notes.txt'), 'not code');
  assert.equal((await version(app)).restart_needed, false);
  await writeFile(join(codeDir, 'a.js'), 'two');
  assert.deepEqual(await version(app), { running: before.running, restart_needed: true });

  const restarted = await version(await start());
  assert.equal(restarted.restart_needed, false);
  assert.notEqual(restarted.running, before.running); // so pages still open from before know to refresh
});
