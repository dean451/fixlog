import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshPool } from '../scripts/pool-for-tests.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, schemaSql } from '../src/app.js';
import { seed } from '../src/seed.js';

async function setup(opts = {}) {
  const pool = await freshPool();
  await pool.query(schemaSql);
  await seed(pool); // 20 lots, lot101..lot120
  const app = await build({ pool, uploadDir: await mkdtemp(join(tmpdir(), 'm-')), ...opts });
  const user = async (email) => ({ sid: (await app.inject({ method: 'POST', url: '/auth/dev', payload: { email } })).cookies[0].value });
  const call = (cookies, method, url, payload) => app.inject({ method, url, payload, cookies });
  const create = (c, body) => call(c, 'POST', '/orgs/hoa1/meetings', body);
  const openNew = async (c, body) => {
    const { id } = (await create(c, body)).json();
    await call(c, 'POST', `/meetings/${id}/open`);
    return id;
  };
  const adjourn = async (c, id, starts_at) => {
    const next = (await call(c, 'POST', `/meetings/${id}/adjourn`, { starts_at })).json().next_meeting_id;
    await call(c, 'POST', `/meetings/${next}/open`);
    return next;
  };
  return { app, pool, user, call, create, openNew, adjourn };
}
const verify = async (app) => (await app.inject({ url: '/audit/verify' })).json();

test('audit chain survives simultaneous check-ins and still detects edits', async () => {
  const { app, pool, user, call, openNew } = await setup();
  const users = [];
  for (let i = 0; i < 10; i++) users.push(await user(`u${i}@x.com`));
  const id = await openNew(users[0], { title: 'M' });
  const rs = await Promise.all(users.map((_, i) => call(users[0], 'POST', `/meetings/${id}/desk/checkin`, { lot_id: `lot${101 + i}`, as: 'owner', name: 'X' })));
  assert.ok(rs.every(r => r.statusCode === 200));
  assert.deepEqual(await verify(app), { ok: true });
  await pool.query("UPDATE audit SET detail='{}' WHERE id=4");
  assert.equal((await verify(app)).ok, false);
});

test('proxies carry through every adjournment, and a replacement ends the old one', async () => {
  const { user, call, openNew, adjourn } = await setup();
  const board = await user('a@x.com'), owner = await user('b@x.com'), old = await user('c@x.com'), next = await user('d@x.com');
  const soon = () => new Date(Date.now() + 36e5).toISOString();
  const m1 = await openNew(board, { title: 'M', quorum_steps: [50, 25, 10], starts_at: soon() });
  await call(owner, 'POST', `/meetings/${m1}/proxy`, { lot_id: 'lot102', proxy_email: 'c@x.com', proxy_name: 'C', signature: 'B Owner', agree: true });
  const m3 = await adjourn(board, await adjourn(board, m1, soon()), soon());
  const holds = async (c) => (await call(c, 'GET', `/meetings/${m3}`)).json().lots.some(l => l.id === 'lot102');
  assert.equal(await holds(old), true);
  assert.equal((await call(owner, 'POST', `/meetings/${m3}/proxy`, { lot_id: 'lot102', proxy_email: 'd@x.com', proxy_name: 'D', signature: 'B Owner', agree: true })).statusCode, 201);
  assert.equal(await holds(old), false);
  assert.equal(await holds(next), true);
  assert.equal((await call(board, 'GET', `/meetings/${m3}/desk`)).json().units.find(x => x.id === 'lot102').proxy.holder, 'D');
  assert.equal((await call(owner, 'POST', `/meetings/${m1}/proxy`, { lot_id: 'lot102', proxy_email: 'c@x.com', proxy_name: 'C', signature: 'B Owner', agree: true })).statusCode, 409); // adjourned
});

test('meeting creation validates input and keeps agenda order', async () => {
  const { user, call, create } = await setup();
  const board = await user('a@x.com'), owner = await user('b@x.com');
  for (const quorum_steps of [[], [0], [101], 'abc', ['50'], [null], [25, 50], [50, 50], [60, 50, 40, 30, 20, 10]]) {
    assert.equal((await create(board, { title: 'M', quorum_steps })).statusCode, 400, JSON.stringify(quorum_steps));
  }
  for (const body of [undefined, {}, { title: ' ' }, { title: 'M', items: [''] }, { title: 'M', items: 'x' }]) assert.equal((await create(board, body)).statusCode, 400);
  assert.equal((await create(owner, { title: 'M' })).statusCode, 403);
  const { id } = (await create(board, { title: 'M', quorum_steps: [60, 33.3], items: ['Zoning', 'Budget'] })).json();
  const v = (await call(board, 'GET', `/meetings/${id}`)).json();
  assert.equal(v.quorum.required_pct, 60);
  assert.deepEqual(v.items.map(i => i.title), ['Zoning', 'Budget']);
});

test('simulated attendance reaches quorum, for the board, in dev mode only', async () => {
  const { app, user, call, create, openNew } = await setup();
  const board = await user('a@x.com'), owner = await user('b@x.com');
  const sim = (c, id, count) => call(c, 'POST', `/dev/meetings/${id}/simulate`, { count });
  const closed = (await create(board, { title: 'Not open' })).json().id;
  assert.equal((await sim(board, closed, 5)).statusCode, 409);
  const id = await openNew(board, { title: 'M' });
  assert.equal((await sim(owner, id, 5)).statusCode, 403);
  for (const n of [0, 1.5, '5']) assert.equal((await sim(board, id, n)).statusCode, 400);
  assert.equal((await sim(board, id, 9)).json().quorum.met, false);
  assert.equal((await sim(board, id, 1)).json().quorum.met, false); // 10 of 20 is exactly half, and the rule is more than half
  assert.equal((await sim(board, id, 1)).json().quorum.met, true);
  assert.equal((await sim(board, id, 50)).json().checked_in, 9); // only the remaining lots
  assert.deepEqual(await verify(app), { ok: true });

  const google = await setup({ googleClientId: 'x' });
  assert.equal((await google.call({}, 'POST', '/dev/meetings/x/simulate', { count: 1 })).statusCode, 404);
  process.env.NODE_ENV = 'production';
  try {
    const prod = await setup();
    assert.equal((await prod.call({}, 'POST', '/dev/meetings/x/simulate', { count: 1 })).statusCode, 404);
  } finally { delete process.env.NODE_ENV; }
});
