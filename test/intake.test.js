import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshPool } from '../scripts/pool-for-tests.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, schemaSql } from '../src/app.js';
import { seed } from '../src/seed.js';

const O = '/orgs/hoa1';
async function setup() {
  const pool = await freshPool(), sent = [];
  await pool.query(schemaSql);
  await seed(pool, 4);
  const app = await build({ pool, uploadDir: await mkdtemp(join(tmpdir(), 'i-')), mail: { site: 'https://f.test', send: async (to, subject) => sent.push(`${to}: ${subject}`) } });
  const as = async (email) => {
    const cookies = { sid: (await app.inject({ method: 'POST', url: '/auth/dev', payload: { email } })).cookies[0].value };
    return async (method, url, payload) => { const r = await app.inject({ method, url, payload, cookies }); return { ...r.json(), code: r.statusCode }; };
  };
  const board = await as('board@x.com'), ann = await as('ann@x.com'); // Unit 101 and Unit 102
  const { id, key } = await board('POST', `${O}/phone`, { name: 'Trial' });
  const call = async (payload, k = key) => { const r = await app.inject({ method: 'POST', url: '/intake/requests', payload, headers: k ? { authorization: `Bearer ${k}` } : {} }); return { ...r.json(), code: r.statusCode }; };
  const tickets = async () => (await board('GET', `${O}/tickets`)).tickets;
  return { app, pool, sent, board, ann, id, key, call, tickets };
}

test('an urgent call becomes an urgent request with a one hour deadline, and the board is emailed', async () => {
  const { app, sent, board, call, tickets } = await setup();
  const r = await call({ summary: 'Pipe burst\nunder the sink', details: 'Water is still running', caller_name: 'Ann', caller_phone: '555-0101', unit: 'apt. #102', category: 'plumbing', urgent: 'true' });
  assert.deepEqual([r.code, r.ok, r.urgent, r.reference.length], [201, true, true, 8]);
  const [t] = await tickets();
  assert.deepEqual([t.title, t.lot_address, t.category, t.urgent, t.channel, t.requester_name, t.requester_contact], ['Pipe burst under the sink', 'Unit 102', 'Plumbing', true, 'phone', 'Ann', '555-0101']);
  assert.match(t.description, /still running\n\nCall back: 555-0101$/);
  assert.ok(Math.abs(new Date(t.due_at) - Date.now() - 36e5) < 6e4);
  await app.sendAlerts();
  assert.deepEqual(sent, ['board@x.com: URGENT, by phone: Pipe burst under the sink']);
  assert.equal((await board('PATCH', `/tickets/${t.id}`, { urgent: false })).urgent, false);
  assert.equal((await board('GET', `/tickets/${t.id}`)).timeline.at(-1).type, 'urgent_changed');
});

test('what a caller says is never trusted with access, and unknown details are kept for the board', async () => {
  const { ann, call, tickets } = await setup();
  await call({ args: { summary: 'Gate stuck', unit: '102', caller_name: 'ann@x.com' } }); // wrapped, as some services send it
  await call({ summary: 'Noise', unit: '999', category: 'Ghosts' });
  const all = await tickets(), t = all.find(x => x.title === 'Noise');
  assert.deepEqual([t.lot_address, t.category, t.urgent, t.requester_name], [null, 'Other', false, 'A caller']);
  assert.match(t.description, /as the caller said it: 999/);
  assert.deepEqual((await ann('GET', `${O}/tickets`)).tickets, []); // her unit, but only the board sees it
  for (const x of all) assert.equal((await ann('GET', `/tickets/${x.id}`)).code, 404);
});

test('a key files requests for its own community and does nothing else', async () => {
  const { app, pool, board, ann, id, key, call, tickets } = await setup();
  for (const k of [null, 'nope', key + 'x']) assert.equal((await call({ summary: 'x' }, k)).code, 401);
  for (const p of [{}, { summary: '  ' }, { summary: { a: 1 } }]) assert.equal((await call(p)).code, 400);
  assert.equal((await app.inject({ url: `${O}/tickets`, headers: { authorization: `Bearer ${key}` } })).statusCode, 401);
  assert.ok(!JSON.stringify((await pool.query('SELECT * FROM intake_keys')).rows).includes(key));
  const list = await board('GET', `${O}/phone`);
  assert.deepEqual([list.services.map(s => s.name), 'key_hash' in list.services[0]], [['Trial'], false]);
  for (const [m, u] of [['GET', `${O}/phone`], ['POST', `${O}/phone`], ['DELETE', `${O}/phone/${id}`]]) assert.equal((await ann(m, u, m === 'POST' ? { name: 'x' } : undefined)).code, 403);
  assert.equal((await board('DELETE', `${O}/phone/${id}`)).code, 200);
  assert.equal((await board('DELETE', `${O}/phone/${id}`)).code, 404);
  assert.equal((await call({ summary: 'x' })).code, 401);
  assert.equal((await tickets()).length, 0);
});

test('a retried call makes one request, and a runaway agent is stopped', async () => {
  const { call, tickets } = await setup();
  const twice = await Promise.all([call({ summary: 'Leak' }), call({ summary: 'Leak' })]);
  assert.equal(new Set(twice.map(r => r.reference)).size, 1);
  assert.equal((await tickets()).length, 1);
  for (let i = 0; i < 59; i++) assert.equal((await call({ summary: `Call ${i}` })).code, 201);
  assert.equal((await call({ summary: 'One more' })).code, 429);
  assert.equal((await call({ summary: 'Leak' })).duplicate, true); // a retry is still answered
});
