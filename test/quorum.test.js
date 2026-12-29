import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshPool } from '../scripts/pool-for-tests.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, schemaSql } from '../src/app.js';

test('quorum shrinks on adjournment; proxies count; votes weighted', async () => {
  const pool = await freshPool();
  await pool.query(schemaSql);
  await pool.query("INSERT INTO orgs (id,name,kind) VALUES ('o','O','hoa')");
  for (let i = 1; i <= 4; i++) await pool.query('INSERT INTO lots (id,org_id,address) VALUES ($1,$2,$3)', [`l${i}`, 'o', `U${i}`]);
  await pool.query("INSERT INTO meetings (id,org_id,title,quorum_steps) VALUES ('m1','o','M','[75,25]')");
  await pool.query("INSERT INTO items (id,meeting_id,title,root_id) VALUES ('i1','m1','Budget','i1')");
  const app = await build({ pool, uploadDir: await mkdtemp(join(tmpdir(), 'u-')) });
  const user = async (email) => {
    const r = await app.inject({ method: 'POST', url: '/auth/dev', payload: { email } });
    return { sid: r.cookies[0].value };
  };
  const call = (c, method, url, payload) => app.inject({ method, url, payload, cookies: c });
  const a = await user('a@x.com'), b = await user('b@x.com'); // a is board (first user); lots l1, l2

  await call(a, 'POST', '/meetings/m1/open');
  await call(a, 'POST', '/meetings/m1/checkin', { lot_id: 'l1' });
  await call(b, 'POST', '/meetings/m1/checkin', { lot_id: 'l2' });
  assert.equal((await call(a, 'GET', '/meetings/m1')).json().quorum.met, false); // 2/4 < 75%
  assert.equal((await call(a, 'POST', '/items/i1/vote', { lot_id: 'l1', choice: 'yes' })).statusCode, 409);

  const adj = (await call(a, 'POST', '/meetings/m1/adjourn')).json();
  const m2 = adj.next_meeting_id;
  await call(a, 'POST', `/meetings/${m2}/open`);
  await call(b, 'POST', `/meetings/${m2}/proxy`, { lot_id: 'l2', proxy_email: 'a@x.com', proxy_name: 'A', signature: 'B Owner', agree: true });
  await call(a, 'POST', `/meetings/${m2}/checkin`, { lot_id: 'l1' });
  await call(a, 'POST', `/meetings/${m2}/checkin`, { lot_id: 'l2' }); // proxy
  const view = (await call(a, 'GET', `/meetings/${m2}`)).json();
  assert.equal(view.quorum.required_pct, 25);
  assert.equal(view.quorum.present, 2);
  assert.equal(view.quorum.met, true);
  const item = view.items[0].id;
  assert.equal((await call(a, 'POST', `/items/${item}/vote`, { lot_id: 'l1', choice: 'yes' })).statusCode, 200);
  assert.equal((await call(a, 'POST', `/items/${item}/vote`, { lot_id: 'l2', choice: 'no' })).statusCode, 200);
  assert.equal((await call(a, 'POST', `/items/${item}/vote`, { lot_id: 'l1', choice: 'no' })).statusCode, 409); // double vote
  assert.equal((await call(b, 'POST', `/items/${item}/vote`, { lot_id: 'l1', choice: 'no' })).statusCode, 403); // not b's lot
  assert.deepEqual((await app.inject({ url: '/audit/verify' })).json(), { ok: true });
});
