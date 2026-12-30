import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshPool } from '../scripts/pool-for-tests.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, schemaSql } from '../src/app.js';
import { seed } from '../src/seed.js';

// a = board and lot101, b = lot102, c = lot103, d = lot104, up to `units`
async function setup({ method = 'ranked', seats = 1, candidates = ['Ann', 'Bob', 'Cy'], units = 5, open = true } = {}) {
  const pool = await freshPool();
  await pool.query(schemaSql);
  await seed(pool, units);
  const app = await build({ pool, uploadDir: await mkdtemp(join(tmpdir(), 'e-')) });
  const user = async (email) => {
    const cookies = { sid: (await app.inject({ method: 'POST', url: '/auth/dev', payload: { email } })).cookies[0].value };
    return async (method, url, payload) => { const r = await app.inject({ method, url, payload, cookies }); return { code: r.statusCode, ...r.json() }; };
  };
  const who = {};
  for (const n of 'abcde') who[n] = await user(`${n}@x.com`);
  const made = await who.a('POST', '/orgs/hoa1/meetings', { title: 'M', items: ['Budget', { title: 'Board seat', kind: 'election', method, seats, candidates }], starts_at: new Date(Date.now() + 36e5).toISOString() });
  const id = made.id, view = async (w = who.a) => { const v = await w('GET', `/meetings/${id}`); return { ...v, el: v.items.find(i => i.kind === 'election') }; };
  const el = (await view()).el, ids = Object.fromEntries(el.candidates.map(c => [c.name[0], c.id]));
  const picks = (s) => s === 'abstain' ? s : [...s].map(x => ids[x]);
  if (open) await who.a('POST', `/meetings/${id}/open`);
  const enter = async (...lots) => { for (const n of lots) assert.equal((await who.a('POST', `/meetings/${id}/desk/checkin`, { lot_id: `lot${n}`, as: 'owner', name: 'X' })).code, 200); };
  const vote = (w, n, s) => who[w]('POST', `/items/${el.id}/vote`, { lot_id: `lot${n}`, choice: picks(s) });
  const paper = (n, s) => who.a('POST', `/meetings/${id}/desk/vote`, { lot_id: `lot${n}`, votes: { [el.id]: picks(s) } });
  const count = (w = who.a) => w('POST', `/items/${el.id}/count`);
  return { app, pool, user, ...who, id, el, ids, picks, view, enter, vote, paper, count, made };
}
const refused = async (r, code, re) => { const x = await r; assert.equal(x.code, code, JSON.stringify(x)); if (re) assert.match(x.error, re); };

test('a ranked election: online and paper ballots, hidden until counted, then fixed', async () => {
  const { app, a, b, id, el, ids, view, enter, vote, paper, count } = await setup();
  await refused(vote('a', 101, 'A'), 409, /quorum/);
  await enter(101, 102, 103, 104, 105);
  await refused(count(), 409, /nobody has voted/);
  for (const [s, w] of [['', 'a'], ['AA', 'a']]) await refused(vote(w, 101, s), 400);
  await refused(a('POST', `/items/${el.id}/vote`, { lot_id: 'lot101', choice: 'yes' }), 400);
  await refused(a('POST', `/items/${el.id}/vote`, { lot_id: 'lot101', choice: ['nobody'] }), 400);
  assert.equal((await vote('a', 101, 'AB')).code, 200);
  assert.equal((await vote('b', 102, 'A')).code, 200);
  await refused(vote('b', 102, 'B'), 409, /already voted/);
  assert.equal((await paper(103, 'BC')).code, 200);
  assert.equal((await paper(104, 'CB')).code, 200);
  const during = await view();
  assert.deepEqual([during.el.result, during.el.voted_lots.length, 'tally' in during.el], [null, 4, false]); // even the board sees no numbers
  await refused(count(b), 403);
  // A(2) B(1) C(1): B and C tie for last. B out: A2 C2. C out: A2 B2. Nobody wins, and Fixlog does not pick.
  assert.equal((await a('POST', `/meetings/${id}/desk/vote/undo`, { lot_id: 'lot104' })).code, 200);
  assert.equal((await paper(104, 'CB')).code, 200);
  assert.equal((await paper(105, 'CB')).code, 200);
  const { result } = await count(); // A2 C2 B1, then B's ballot moves to C
  assert.deepEqual([result.elected, result.rounds.length, result.ballots, result.valid], [[ids.C], 2, 5, true]);
  await refused(count(), 409, /already counted/);
  await refused(a('POST', `/meetings/${id}/desk/vote/undo`, { lot_id: 'lot105' }), 409, /counted/);
  await a('POST', `/meetings/${id}/close`);
  assert.deepEqual((await view(b)).el.result.elected, [ids.C]);
  assert.deepEqual((await app.inject({ url: '/audit/verify' })).json(), { ok: true });
});

test('most votes wins for two seats, closing counts it, and an abstention is not a vote', async () => {
  const { a, id, ids, view, enter, vote, paper } = await setup({ method: 'plurality', seats: 2 });
  await enter(101, 102, 103, 104);
  await refused(vote('a', 101, 'ABC'), 400); // two seats, three names
  for (const [n, s] of [[101, 'BA'], [102, 'B'], [103, 'AC'], [104, 'abstain']]) assert.equal((await paper(n, s)).code, 200);
  await a('POST', `/meetings/${id}/close`);
  const { result } = (await view()).el;
  assert.deepEqual([result.elected.sort(), result.ballots, result.abstained, result.totals[ids.C].units], [[ids.A, ids.B].sort(), 3, 1, 1]);
});

test('without quorum at the close, nobody is elected', async () => {
  const { a, pool, id, view, enter, paper } = await setup({ units: 5 });
  await enter(101, 102, 103);
  await paper(101, 'A');
  await pool.query("DELETE FROM checkins WHERE lot_id<>'lot101'");
  await a('POST', `/meetings/${id}/close`);
  assert.equal((await view()).el.result.valid, false);
});

test('nominations: yourself, a neighbor, the board, and who may change what', async () => {
  const { a, b, c, id, el, ids, view, enter, paper } = await setup({ open: false });
  const nominate = (w, body) => w('POST', `/items/${el.id}/candidates`, body);
  const me = await nominate(b, { name: 'Bea', statement: 'Hi', self: true });
  assert.deepEqual([me.code, me.status], [201, 'standing']);
  await refused(nominate(b, { name: 'Bea Two', self: true }), 409, /already standing/);
  await refused(nominate(c, { name: ' ann ' }), 409, /already been nominated/);
  const dee = await nominate(c, { name: 'Dee' });
  assert.equal(dee.status, 'proposed');
  const seen = async (w) => (await view(w)).el.candidates.map(x => x.name);
  assert.deepEqual([(await seen(b)).includes('Dee'), (await seen(c)).includes('Dee'), (await seen(a)).includes('Dee')], [false, true, true]);
  assert.ok(!JSON.stringify(await view(b)).includes('added_by')); // who proposed whom stays with the board's log
  await refused(b('POST', `/candidates/${dee.id}/accept`), 403);
  assert.equal((await a('POST', `/candidates/${dee.id}/accept`)).code, 200);
  await refused(c('PATCH', `/candidates/${me.id}`, { statement: 'x' }), 403);
  await refused(a('PATCH', `/candidates/${me.id}`, { statement: 'x' }), 403); // not even the board
  assert.equal((await b('PATCH', `/candidates/${me.id}`, { statement: 'Better' })).code, 200);
  await refused(a('POST', `/candidates/${ids.C}/remove`, {}), 400, /reason/);
  assert.equal((await a('POST', `/candidates/${ids.C}/remove`, { reason: 'Sold their unit' })).code, 200);
  assert.equal((await b('POST', `/candidates/${me.id}/remove`)).code, 200);
  assert.deepEqual((await view(c)).el.candidates.filter(x => x.status === 'removed').map(x => x.reason).sort(), ['Removed by the board: Sold their unit', 'Withdrew']);
  await refused(b('POST', `/items/${el.id}/nominations`, { open: false }), 403);
  await a('POST', `/items/${el.id}/nominations`, { open: false });
  await refused(nominate(c, { name: 'Late', self: true }), 409, /closed/);
  await a('POST', `/meetings/${id}/open`);
  assert.equal((await nominate(a, { name: 'From the floor' })).code, 201);
  await enter(101, 102, 103);
  await refused(paper(101, 'C'), 400); // taken off the ballot
  await paper(101, 'A');
  await refused(nominate(a, { name: 'Too late' }), 409, /voting has started/);
  await refused(a('POST', `/candidates/${ids.B}/remove`, { reason: 'x' }), 409, /voting has started/);
});

test('ranked instructions on a proxy bind the holder, skip anyone who dropped out, and survive an adjournment', async () => {
  const { a, b, c, id, el, ids, picks, enter } = await setup({ units: 10, open: false });
  const give = (w, n, x) => w('POST', `/meetings/${id}/proxy`, { lot_id: `lot${n}`, proxy_name: 'Al', proxy_email: 'a@x.com', signature: 'S', agree: true, ...x });
  await refused(give(b, 102, { instructions: { [el.root_id]: picks('AA') } }), 400);
  await refused(give(b, 102, { instructions: { [el.root_id]: 'yes' } }), 400);
  const p = await give(b, 102, { instructions: { [el.root_id]: picks('CBA') } });
  assert.equal(p.code, 201);
  assert.deepEqual((await b('GET', `/proxies/${p.id}`)).proxy.items[1], { title: 'Board seat', choice: ['Cy', 'Bob', 'Ann'], method: 'ranked' });
  assert.equal((await give(c, 103, {})).code, 201);
  await a('POST', `/candidates/${ids.B}/remove`, { reason: 'Moved' });
  await a('POST', `/meetings/${id}/open`);
  const next = (await a('POST', `/meetings/${id}/adjourn`)).next_meeting_id;
  await a('POST', `/meetings/${next}/open`);
  const item = (await a('GET', `/meetings/${next}`)).items.find(i => i.kind === 'election');
  assert.deepEqual([item.method, item.seats, item.candidates.length, item.root_id], ['ranked', 1, 3, el.root_id]);
  for (const l of ['lot101', 'lot102', 'lot103']) assert.equal((await a('POST', `/meetings/${next}/desk/checkin`, { lot_id: l, as: l === 'lot101' ? 'owner' : 'proxy', name: 'X' })).code, 200);
  const vote = (l, s) => a('POST', `/items/${item.id}/vote`, { lot_id: l, choice: picks(s) });
  await refused(vote('lot102', 'AC'), 409, /instructed/);
  await refused(vote('lot102', 'C'), 409, /instructed/);
  await refused(a('POST', `/meetings/${next}/desk/vote`, { lot_id: 'lot102', votes: { [item.id]: picks('A') } }), 409, /proxy says/);
  assert.equal((await vote('lot102', 'CA')).code, 200);
  assert.equal((await vote('lot103', 'A')).code, 200); // no instructions, so their choice
});

test('an election has to be set up properly, and strangers cannot touch it', async () => {
  const { a, app, el, user } = await setup();
  const make = (x) => a('POST', '/orgs/hoa1/meetings', { title: 'N', items: [{ title: 'E', kind: 'election', method: 'plurality', seats: 1, ...x }] });
  for (const x of [{ method: 'coin' }, { seats: 0 }, { seats: 1.5 }, { method: 'ranked', seats: 2 }, { candidates: ['A', 'a '] }, { candidates: 'A' }, { kind: 'raffle' }]) await refused(make(x), 400);
  assert.equal((await make({})).code, 201);
  for (const u of [`/items/${el.id}/candidates`, `/items/${el.id}/count`, `/candidates/${el.candidates[0].id}/remove`]) assert.equal((await app.inject({ method: 'POST', url: u, payload: {} })).statusCode, 401);
  // z runs a different community, and every demo unit is taken, so z has no part in this one.
  const { id: org } = await a('POST', '/communities', { name: 'Other', units: ['1'] });
  assert.ok(org);
  assert.equal((await a('PUT', `/orgs/${org}/board`, { emails: ['a@x.com', 'z@x.com'] })).code, 200);
  const z = await user('z@x.com');
  assert.deepEqual((await z('GET', '/me')).communities.map(c => c.name), ['Other']);
  for (const u of [`/items/${el.id}/candidates`, `/items/${el.id}/count`, `/items/${el.id}/nominations`, `/candidates/${el.candidates[0].id}/remove`]) await refused(z('POST', u, { name: 'Z', reason: 'x', open: true }), 404);
  await refused(a('POST', '/items/nope/count'), 404);
});
