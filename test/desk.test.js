import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshPool } from '../scripts/pool-for-tests.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, schemaSql } from '../src/app.js';
import { seed } from '../src/seed.js';

async function setup({ items = ['Budget', 'Pool'], open = true } = {}) {
  const pool = await freshPool();
  await pool.query(schemaSql);
  await seed(pool, 4);
  const app = await build({ pool, uploadDir: await mkdtemp(join(tmpdir(), 'd-')) });
  const user = async (email) => {
    const cookies = { sid: (await app.inject({ method: 'POST', url: '/auth/dev', payload: { email } })).cookies[0].value };
    return async (method, url, payload) => { const r = await app.inject({ method, url, payload, cookies }); return { code: r.statusCode, ...r.json() }; };
  };
  const a = await user('a@x.com'), b = await user('b@x.com'); // lot101 (board), lot102; lots 103 and 104 have no owner on file
  const id = (await a('POST', '/orgs/hoa1/meetings', { title: 'M', items, starts_at: new Date(Date.now() + 36e5).toISOString() })).id;
  if (open) await a('POST', `/meetings/${id}/open`);
  const desk = (path, body, who = a) => who('POST', `/meetings/${id}/desk/${path}`, body);
  const arrive = (n, as = 'owner', name = 'Someone') => desk('checkin', { lot_id: `lot${n}`, as, name });
  const paper = (n, extra = {}) => desk('proxy', { lot_id: `lot${n}`, signature: 'Owner', proxy_name: 'Joe', signed_on: new Date().toISOString().slice(0, 10), ...extra });
  const view = () => a('GET', `/meetings/${id}`);
  const verify = async () => (await app.inject({ url: '/audit/verify' })).json();
  return { pool, a, b, id, desk, arrive, paper, view, verify };
}

test('a whole meeting can run from the desk with online voting off', async () => {
  const { a, desk, arrive, paper, view, verify, id } = await setup({ open: false });
  await a('PATCH', '/orgs/hoa1/rules', { online_voting: 'off' });
  const before = (await view()).items;
  assert.equal((await arrive(103)).code, 409); // not open yet
  assert.equal((await paper(104, { instructions: { [before[0].root_id]: 'no' } })).code, 201); // but paper proxies can come in early
  await a('POST', `/meetings/${id}/open`);
  assert.equal((await arrive(101)).code, 200);
  assert.equal((await arrive(103)).met, false); // half
  assert.equal((await desk('vote', { lot_id: 'lot103', votes: { [before[0].id]: 'yes' } })).code, 409); // no quorum
  assert.equal((await arrive(102, 'proxy')).code, 409); // no proxy on file
  assert.equal((await arrive(104, 'proxy', 'Joe')).met, true);
  assert.equal((await arrive(104, 'proxy', 'Joe')).code, 409); // twice

  const [budget, pool] = before.map(i => i.id);
  assert.equal((await desk('vote', { lot_id: 'lot102', votes: { [budget]: 'yes' } })).code, 409); // not here
  assert.equal((await desk('vote', { lot_id: 'lot104', votes: { [pool]: 'yes', [budget]: 'yes' } })).code, 409); // against instructions
  assert.deepEqual((await view()).items.map(i => i.voted_lots.length), [0, 0]); // and nothing half-saved
  assert.equal((await desk('vote', { lot_id: 'lot104', votes: { [pool]: 'yes', [budget]: 'no' } })).recorded, 2);
  for (const n of [101, 103]) assert.equal((await desk('vote', { lot_id: `lot${n}`, votes: { [budget]: 'yes' } })).code, 200);
  assert.equal((await desk('vote', { lot_id: 'lot103', votes: { [budget]: 'no', [pool]: 'no' } })).code, 409); // voted already
  assert.equal((await desk('vote', { lot_id: 'lot103', votes: {} })).code, 400);
  await a('POST', `/meetings/${id}/close`);
  const end = await view();
  assert.deepEqual(end.items.map(i => [i.units.yes, i.units.no, i.passed, i.online_votes]), [[2, 1, true, 0], [1, 0, false, 0]]);
  assert.equal((await arrive(102)).code, 409); // closed
  assert.deepEqual(await verify(), { ok: true });
});

test('paper proxies: deadline, dates, replacement and cancelling', async () => {
  const { pool, a, b, id, desk, arrive, paper, view } = await setup();
  const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  for (const x of [{ signature: '' }, { proxy_name: '' }, { signed_on: 'soon' }, { signed_on: '2026-02-31x' }, { signed_on: day(5) }, { proxy_email: 'bad' }, { scope: 'quorum', instructions: { x: 'yes' } }]) assert.equal((await paper(103, x)).code, 400, JSON.stringify(x));
  assert.equal((await paper(103, { signed_on: day(-400) })).code, 409);
  await b('POST', `/meetings/${id}/proxy`, { lot_id: 'lot102', proxy_name: 'A', proxy_email: 'a@x.com', signature: 'B', agree: true });
  assert.match((await paper(102)).error, /already holds/);
  assert.equal((await paper(102, { replace: true, proxy_email: 'Joe@x.com' })).code, 201);
  const p = (await view()).proxies;
  assert.deepEqual(p.map(x => [x.holder, x.source]), [['Joe', 'paper']]);
  const doc = await b('GET', `/proxies/${p[0].id}`);
  assert.deepEqual([doc.proxy.source, doc.proxy.owner, doc.intact], ['paper', 'Owner', true]);
  await pool.query('UPDATE meetings SET starts_at=$1 WHERE id=$2', [new Date(Date.now() - 1000).toISOString(), id]);
  assert.match((await paper(103)).error, /deadline/);
  assert.equal((await paper(103, { received_in_time: true })).code, 201);
  await arrive(103, 'proxy');
  assert.equal((await desk('proxy/cancel', { lot_id: 'lot103' })).code, 200);
  assert.equal((await view()).quorum.units_present, 0); // the proxy's attendance goes with it
});

test('corrections, owners arriving after their proxy, and limits of the desk', async () => {
  const { a, b, id, desk, arrive, view, verify } = await setup();
  const [budget, pool] = (await view()).items.map(i => i.id);
  for (const [m, u, x] of [['GET', 'desk'], ['POST', 'desk/checkin', { lot_id: 'lot102', as: 'owner', name: 'x' }], ['POST', 'desk/vote', { lot_id: 'lot102', votes: {} }]]) assert.equal((await b(m, `/meetings/${id}/${u}`, x)).code, 403);
  await b('POST', `/meetings/${id}/proxy`, { lot_id: 'lot102', proxy_name: 'A', proxy_email: 'a@x.com', signature: 'B', agree: true });
  await arrive(101); await arrive(102, 'proxy');
  await arrive(103); await arrive(104);
  assert.equal((await desk('checkin/undo', { lot_id: 'lot104' })).units_present, 3);
  assert.equal((await arrive(102, 'owner', 'Bea')).code, 200); // owner turns up
  assert.match((await a('POST', `/items/${budget}/vote`, { lot_id: 'lot102', choice: 'yes' })).error, /owner is at the meeting/);
  assert.equal((await b('POST', `/items/${budget}/vote`, { lot_id: 'lot102', choice: 'no' })).code, 200); // online, by the owner

  assert.equal((await desk('vote', { lot_id: 'lot102', votes: { [pool]: 'yes' } })).code, 200);
  assert.equal((await desk('vote/undo', { lot_id: 'lot102' })).removed, 1); // only the desk ballot
  assert.deepEqual((await view()).items.map(i => i.voted_lots), [['lot102'], []]);
  assert.equal((await desk('vote/undo', { lot_id: 'lot102' })).code, 409);
  assert.equal((await desk('checkin/undo', { lot_id: 'lot102' })).code, 409); // has voted
  await a('PATCH', '/units/lot104', { good_standing: false });
  assert.equal((await arrive(104)).code, 403);
  const d = await a('GET', `/meetings/${id}/desk`);
  assert.deepEqual(d.units.map(x => [x.id, x.blocked, x.seat?.attendee ?? null, x.voted.length]), [['lot101', false, 'Someone', 0], ['lot102', false, 'Bea', 1], ['lot103', false, 'Someone', 0], ['lot104', true, null, 0]]);
  assert.ok(!JSON.stringify(d).includes('"choice"')); // the desk sees who has voted, not how
  assert.deepEqual(await verify(), { ok: true });
});

test('two desks acting on the same unit at once: one wins cleanly', async () => {
  const { desk, arrive, view, verify } = await setup();
  assert.deepEqual((await Promise.all([arrive(103), arrive(103), arrive(103)])).map(r => r.code).sort(), [200, 409, 409]);
  await arrive(101); await arrive(102);
  const { items } = await view();
  const ballots = await Promise.all(['yes', 'no'].map(c => desk('vote', { lot_id: 'lot103', votes: Object.fromEntries(items.map(i => [i.id, c])) })));
  assert.deepEqual(ballots.map(r => r.code).sort(), [200, 409]);
  assert.deepEqual((await view()).items.map(i => i.voted_lots.length), [1, 1]);
  assert.deepEqual(await verify(), { ok: true });
});

test('only the board signs people in, and people on the call count and vote', async () => {
  const { a, b, id, desk, view, verify } = await setup();
  assert.equal((await b('POST', `/meetings/${id}/checkin`, { lot_id: 'lot102' })).code, 404); // owners have no way to do it themselves
  assert.equal((await desk('checkin', { lot_id: 'lot102', as: 'owner', name: 'Bea', remote: true }, b)).code, 403);
  await b('POST', `/meetings/${id}/proxy`, { lot_id: 'lot102', proxy_name: 'Ann', proxy_email: 'a@x.com', signature: 'B', agree: true });
  assert.equal((await desk('checkin', { lot_id: 'lot102', as: 'proxy', name: 'Ann' })).units_proxy, 1);
  const q = await desk('checkin', { lot_id: 'lot102', as: 'owner', name: 'Bea', remote: true }); // the owner dials in after all
  assert.deepEqual([q.units_present, q.units_proxy, q.units_remote], [1, 0, 1]);
  for (const n of [101, 103]) await desk('checkin', { lot_id: `lot${n}`, as: 'owner', name: 'X' });
  const mine = await b('GET', `/meetings/${id}`);
  assert.deepEqual(mine.lots.map(l => [l.checked_in, l.remote]), [[true, true]]);
  assert.equal((await b('POST', `/items/${mine.items[0].id}/vote`, { lot_id: 'lot102', choice: 'yes' })).code, 200);
  assert.deepEqual((await view()).items[0].voted_lots.includes('lot102'), true);
  const { units } = await a('GET', `/meetings/${id}/desk`);
  assert.ok(units.every(x => x.names.every(n => !n.includes('@')))); // names only: this is what gets printed
  assert.deepEqual(await verify(), { ok: true });
});
