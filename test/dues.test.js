import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshPool } from '../scripts/pool-for-tests.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, schemaSql } from '../src/app.js';
import { split, standing, localDay } from '../src/dues.js';
import { seed } from '../src/seed.js';

const O = '/orgs/hoa1', month = localDay().slice(0, 7);
const later = (n, from = month) => { const [y, m] = from.split('-').map(Number); return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7); };
const daysAgo = (n) => localDay(Date.now() - n * 864e5);
async function setup() {
  const pool = await freshPool();
  await pool.query(schemaSql);
  await seed(pool, 4);
  const opts = { pool, uploadDir: await mkdtemp(join(tmpdir(), 'd-')) }, app = await build(opts);
  const as = async (email) => {
    const cookies = { sid: (await app.inject({ method: 'POST', url: '/auth/dev', payload: { email } })).cookies[0].value };
    return async (method, url, payload) => { const r = await app.inject({ method, url, payload, cookies }); return { ...r.json(), code: r.statusCode }; };
  };
  const board = await as('board@x.com'), ann = await as('ann@x.com'); // Unit 101 and Unit 102
  let n = 0;
  const enter = (lot, body) => board('POST', `/units/${lot}/ledger`, { on: localDay(), method: 'check', client_id: `c${++n}`, ...body });
  const size = (list = [700, 850, 1000, 1250]) => board('PUT', `${O}/sqft`, { units: list.map((sqft, i) => ({ address: `${101 + i}`, sqft })) });
  return { pool, opts, app, as, board, ann, enter, size };
}

test('splitting a total never loses or adds a cent', () => {
  assert.deepEqual(split(10000, [1, 1, 1]), [3334, 3333, 3333]);
  for (const [t, w] of [[1234567, [961500, 700100, 1200300, 5]], [100, [3, 3, 3, 3, 3, 3, 3]], [99999999, Array.from({ length: 104 }, (_, i) => 900000 + i * 1234)]]) assert.equal(split(t, w).reduce((a, b) => a + b, 0), t);
});

test('payments cover the oldest charge first, and undone entries do not count', () => {
  const e = (id, amount_cents, due_on, reverses) => ({ id, amount_cents, due_on, reverses });
  const owed = [e('a', 30000, '2027-01-01'), e('b', 30000, '2027-02-01'), e('c', 30000, '2027-03-01')];
  assert.deepEqual(standing([...owed, e('p', -45000, '2027-02-10')], '2027-02-12', 10), { balance_cents: 45000, overdue_cents: 15000, days_late: 11 });
  assert.equal(standing([...owed, e('p', -45000, '2027-02-10')], '2027-02-11', 10).overdue_cents, 0); // the last day of grace
  assert.deepEqual(standing([owed[0], e('p', -30000, '2027-01-03'), e('u', 30000, '2027-02-20', 'p')], '2027-02-20', 10), { balance_cents: 30000, overdue_cents: 30000, days_late: 50 });
  assert.deepEqual(standing([e('p', -500, '2027-01-01')], '2027-02-01', 0), { balance_cents: -500, overdue_cents: 0, days_late: 0 });
});

test('bigger units pay more, and each month is billed once', async () => {
  const { pool, opts, app, board, ann, size } = await setup();
  assert.match((await board('POST', `${O}/dues`, { method: 'sqft', rate: 0.4215, starts: month })).error, /square feet first for Unit 101/);
  assert.equal((await size()).updated, 4);
  const preview = await board('POST', `${O}/dues`, { method: 'sqft', rate: 0.4215, starts: month, preview: true });
  assert.deepEqual([preview.lowest_cents, preview.highest_cents, preview.total_cents], [29505, 52688, 29505 + 35828 + 42150 + 52688]);
  assert.equal((await board('GET', `${O}/dues`)).schedule, null); // a preview saves nothing
  assert.equal((await board('POST', `${O}/dues`, { method: 'sqft', rate: 0.4215, starts: month })).code, 201);
  assert.deepEqual((await board('GET', `${O}/dues`)).units.map(u => [u.monthly_cents, u.balance_cents]), [[29505, 29505], [35828, 35828], [42150, 42150], [52688, 52688]]);
  // The server was off for two months, then restarts. Running it again adds nothing.
  const then = new Date(`${later(2)}-15T12:00:00Z`).getTime();
  assert.equal(await app.billDues(then), 8);
  await build(opts);
  assert.deepEqual(await Promise.all([app.billDues(then), app.billDues(then)]), [0, 0]);
  assert.equal((await pool.query("SELECT id FROM ledger WHERE kind='dues'")).rows.length, 12);
  assert.equal((await ann('GET', '/units/lot102/dues')).monthly_cents, 35828);
  assert.equal((await ann('GET', '/units/lot102/dues')).today, localDay()); // the payment form uses it, since a browser may already be on tomorrow
});

test('a change waits for a month that is not billed, and never rewrites the past', async () => {
  const { app, board, ann, size } = await setup();
  await size();
  await board('POST', `${O}/dues`, { method: 'sqft', rate: 0.4, starts: month });
  for (const starts of [month, later(-1), 'soon', later(30)]) assert.equal((await board('POST', `${O}/dues`, { method: 'same', rate: 300, starts })).code, 400);
  await board('POST', `${O}/dues`, { method: 'same', rate: 999, starts: later(1) });
  await board('POST', `${O}/dues`, { method: 'share', rate: 1000.01, starts: later(1) }); // replaces the one above
  const mine = await ann('GET', '/units/lot102/dues');
  assert.deepEqual([mine.monthly_cents, mine.upcoming], [34000, [{ starts: later(1), cents: 25000 }]]);
  await app.billDues(new Date(`${later(1)}-15T12:00:00Z`).getTime());
  assert.deepEqual((await ann('GET', '/units/lot102/dues')).entries.map(e => e.amount_cents), [25000, 34000]);
  await size([800]); // a size alone changes no dues, but the board is told
  await board('POST', `${O}/dues`, { method: 'sqft', rate: 0.4, starts: later(2) });
  assert.deepEqual((await board('GET', `${O}/dues`)).outdated, []);
  await size([810]);
  assert.deepEqual((await board('GET', `${O}/dues`)).outdated, ['Unit 101']);
});

test('exact amounts have to cover every unit', async () => {
  const { board } = await setup();
  const list = (units) => board('POST', `${O}/dues`, { method: 'list', starts: month, units });
  const four = [101, 102, 103, 104].map((n, i) => ({ address: `Unit ${n}`, amount: 300.1 + i }));
  assert.match((await list(four.slice(1))).error, /Missing: Unit 101/);
  assert.match((await list([...four, four[0]])).error, /listed twice/);
  assert.match((await list([{ address: '999', amount: 5 }])).error, /no unit called 999/);
  assert.equal((await list(four)).total_cents, 30010 + 30110 + 30210 + 30310);
});

test('the board records payments, sees who is behind, and can undo a bounced check', async () => {
  const { app, board, ann, enter } = await setup();
  await enter('lot102', { kind: 'charge', amount: 600, on: daysAgo(45), note: 'Owed from before Fixlog' });
  const row = async () => (await board('GET', `${O}/dues`)).units.find(u => u.id === 'lot102');
  assert.deepEqual([(await row()).overdue_cents, (await row()).days_late], [60000, 45]);
  const body = { kind: 'payment', amount: 600, on: localDay(), method: 'check', reference: '1042', client_id: 'same' };
  const [a, b] = await Promise.all([1, 2].map(() => board('POST', '/units/lot102/ledger', body)));
  assert.deepEqual([a.id === b.id, [a, b].filter(x => x.duplicate).length], [true, 1]);
  assert.deepEqual([(await row()).balance_cents, (await row()).overdue_cents], [0, 0]);
  const undo = (id, reason = 'Check bounced') => board('POST', `/ledger/${encodeURIComponent(id)}/undo`, { reason });
  assert.equal((await undo(a.id, ' ')).code, 400);
  assert.equal((await undo(a.id)).code, 200);
  assert.equal((await undo(a.id)).code, 409);
  assert.deepEqual([(await row()).balance_cents, (await row()).days_late], [60000, 45]);
  assert.deepEqual((await ann('GET', '/units/lot102/dues')).entries.map(e => [e.kind, e.undone]).sort(), [['charge', false], ['payment', true], ['undo', false]]);
  for (const bad of [{ amount: 0 }, { amount: -5 }, { amount: '5' }, { on: daysAgo(-3) }, { on: '2026-02-30' }, { method: 'gold' }, { kind: 'dues' }, { client_id: '' }, { kind: 'credit' }]) assert.equal((await board('POST', '/units/lot102/ledger', { ...body, client_id: 'z', ...bad })).code, 400);
  assert.equal((await app.inject({ url: '/audit/verify' })).json().ok, true);
});

test('owners see only their own account, and never who is behind', async () => {
  const { ann, as, board, enter } = await setup();
  const { id } = await enter('lot101', { kind: 'payment', amount: 5 });
  for (const [m, u, p] of [['GET', `${O}/dues`], ['POST', `${O}/dues`, {}], ['PATCH', `${O}/dues`, {}], ['PUT', `${O}/sqft`, { units: [] }], ['POST', '/units/lot102/ledger', {}]]) assert.equal((await ann(m, u, p)).code, 403, `${m} ${u}`);
  assert.equal((await ann('GET', '/units/lot101/dues')).code, 404);
  assert.equal((await ann('POST', `/ledger/${encodeURIComponent(id)}/undo`, { reason: 'x' })).code, 404);
  // After a sale, the new owner sees one carried-over amount and not the last owner's payments.
  await enter('lot102', { kind: 'charge', amount: 100, note: 'Dues' });
  await enter('lot102', { kind: 'payment', amount: 40 });
  await new Promise(r => setTimeout(r, 5));
  await board('PATCH', '/units/lot102', { owners: ['new@x.com'] });
  const buyer = await as('new@x.com'), v = await buyer('GET', '/units/lot102/dues');
  assert.deepEqual([v.carried_cents, v.balance_cents, v.entries], [6000, 6000, []]);
  assert.equal((await ann('GET', '/units/lot102/dues')).code, 404);
});
