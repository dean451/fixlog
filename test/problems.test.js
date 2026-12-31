import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshPool } from '../scripts/pool-for-tests.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, schemaSql } from '../src/app.js';
import { seed } from '../src/seed.js';
import { localDay } from '../src/dues.js';

const O = '/orgs/hoa1', day = (n) => localDay(Date.now() + n * 864e5);
async function setup(units = 20) {
  const pool = await freshPool();
  await pool.query(schemaSql);
  await seed(pool, units);
  const app = await build({ pool, uploadDir: await mkdtemp(join(tmpdir(), 'p-')) });
  const as = async (who) => {
    const cookies = { sid: (await app.inject({ method: 'POST', url: '/auth/dev', payload: typeof who === 'string' ? { email: who } : who })).cookies[0].value };
    return async (method, url, payload) => { const r = await app.inject({ method, url, payload, cookies }); return { code: r.statusCode, ...r.json() }; };
  };
  const board = await as('board@x.com'), ann = await as('ann@x.com'), bob = await as('bob@x.com');
  const file = async (who, title) => (await who('POST', `${O}/tickets`, { title })).receipt.ticket_id;
  const list = async (who) => (await who('GET', `${O}/problems`)).problems;
  return { app, pool, as, board, ann, bob, file, list };
}

test('many reports of one problem: joined, counted, and closed together', async () => {
  const { app, board, ann, bob, file, list } = await setup();
  const a = await file(ann, 'SECRET gate broken by unit 1'), b = await file(bob, 'gate wont open');
  for (const [body, why] of [[{ title: ' ' }, 'no title'], [{ title: 'x'.repeat(121) }, 'too long'], [{ title: 'Gate', project: true, budget: -1 }, 'budget'], [{ title: 'Gate', project: true, target_on: 'soon' }, 'date']]) assert.equal((await board('POST', `${O}/problems`, body)).code, 400, why);
  assert.equal((await ann('POST', `${O}/problems`, { title: 'Mine' })).code, 403);
  assert.equal((await app.inject(`${O}/problems`)).statusCode, 401);
  const { id } = await board('POST', `${O}/problems`, { title: 'East gate is stuck', ticket_id: a });
  assert.equal((await board('POST', `${O}/problems`, { title: 'Again', ticket_id: a })).code, 409);
  assert.deepEqual((await board('GET', `/problems/${id}`)).loose.map(t => t.id), [b]);
  assert.equal((await board('POST', `/problems/${id}/requests`, { ticket_id: b })).code, 200);
  let [p] = await list(ann);
  assert.deepEqual([p.people, p.mine, p.reported, p.stage], [2, true, true, 'looking']);
  assert.ok(!/SECRET|wont|ann@|bob@|requests/.test(JSON.stringify(await list(bob)))); // the board's words only
  assert.equal((await ann('POST', `/problems/${id}/too`)).people, 2); // reporting it already counted
  assert.equal((await ann('GET', `/tickets/${a}`)).problem.title, 'East gate is stuck');
  assert.equal((await ann('GET', `/tickets/${a}`)).ticket.status, 'acknowledged');
  for (const [m, u, x] of [['PUT', `/problems/${id}`, { title: 'x' }], ['POST', `/problems/${id}/updates`, { body: 'x' }], ['PUT', `/problems/${id}/steps`, { steps: [] }], ['POST', `/problems/${id}/work`, { title: 'x' }], ['POST', `/problems/${id}/requests`, { ticket_id: a }], ['DELETE', `/problems/${id}/requests/${a}`], ['POST', `/problems/${id}/fix`], ['POST', `/problems/${id}/reopen`]])
    assert.equal((await ann(m, u, x)).code, 404, `${m} ${u}`);

  const { id: q } = await board('POST', `/tickets/${b}/quotes`, { contractor: 'Acme', summary: 'New motor', amount: 300 });
  assert.equal((await list(ann))[0].stage, 'prices');
  await board('POST', `/quotes/${q}/approve`, {});
  await board('POST', `/jobs/${q}/visit`, { on: day(2) });
  [p] = await list(ann);
  assert.deepEqual([p.stage, p.visit_on, p.committed_cents, p.work[0].contractor], ['booked', day(2), 30000, 'Acme']);
  assert.equal((await board('POST', `/problems/${id}/fix`)).code, 409); // someone is still booked
  await board('POST', `/jobs/${q}/finish`, { cost: 280, fixed: true });
  assert.equal((await board('POST', `/problems/${id}/fix`)).closed, 1); // the finished job closed the other one
  assert.equal((await ann('GET', `/tickets/${a}`)).ticket.status, 'done');
  assert.deepEqual([(await list(bob))[0].stage, (await list(bob))[0].spent_cents], ['fixed', 28000]);
  assert.equal((await bob('POST', `/problems/${id}/too`)).code, 409);
  assert.equal((await board('POST', `/problems/${id}/reopen`)).code, 200);
  assert.equal((await board('DELETE', `/problems/${id}/requests/${b}`)).code, 200);
  assert.equal((await ann('GET', `${O}/problems`)).problems[0].people, 1);
});

test('"I have this too" counts each person once and can be taken back', async () => {
  const { board, ann, bob, list } = await setup();
  const { id } = await board('POST', `${O}/problems`, { title: 'Lights are out' });
  assert.equal((await list(ann))[0].people, 0);
  await ann('POST', `/problems/${id}/too`); await ann('POST', `/problems/${id}/too`);
  assert.equal((await bob('POST', `/problems/${id}/too`)).people, 2);
  assert.equal((await bob('DELETE', `/problems/${id}/too`)).people, 1);
  assert.deepEqual([(await list(ann))[0].mine, (await list(bob))[0].mine], [true, false]);
});

test('a large project: budget, steps, updates, and more than one job at a time', async () => {
  const { board, ann, list } = await setup();
  const plan = { title: 'New siding', project: true, budget: 48000, paid_from: 'Reserves', target_on: day(90) }, { id } = await board('POST', `${O}/problems`, plan);
  assert.equal((await board('PUT', `/problems/${id}/steps`, { steps: [{ title: '' }] })).code, 400);
  await board('PUT', `/problems/${id}/steps`, { steps: [{ title: 'Inspect', done: true }, { title: 'Replace', due_on: day(30) }] });
  let [p] = await list(ann);
  assert.deepEqual(p.steps.map(s => [s.title, s.due_on, s.done_on]), [['Inspect', null, localDay()], ['Replace', day(30), null]]);
  await board('PUT', `/problems/${id}/steps`, { steps: p.steps.map(s => ({ ...s, done: true })).reverse() });
  assert.deepEqual((await list(ann))[0].steps.map(s => s.id), p.steps.map(s => s.id).reverse()); // a step keeps its identity
  await board('POST', `/problems/${id}/updates`, { body: 'The framing is dry.' });
  for (const [title, price] of [['North side siding', 90], ['South side siding', 80]]) {
    const { id: t } = await board('POST', `/problems/${id}/work`, { title });
    assert.equal((await board('GET', `/tickets/${t}`)).ticket.category, 'Walls, siding and paint');
    const { id: q } = await board('POST', `/tickets/${t}/quotes`, { contractor: 'Acme', summary: title, amount: price });
    await board('POST', `/quotes/${q}/approve`, {});
  }
  [p] = await list(ann);
  assert.deepEqual([p.budget_cents, p.committed_cents, p.people, p.updates[0].body], [4800000, 17000, 0, 'The framing is dry.']); // work the board planned is not a person affected
  await board('PUT', `/problems/${id}`, { ...plan, project: false });
  assert.equal((await list(ann))[0].budget_cents, null);
});

test('the demo has known problems and projects, and a renter sees no costs', async () => {
  const { as } = await setup(40), owner = await as({ try: 'owner' }), renter = await as({ try: 'renter' });
  const { problems } = await owner('GET', `${O}/problems`), siding = problems.find(p => p.id === 'demo-siding');
  assert.deepEqual([problems.filter(p => p.project).length, siding.people, siding.stage, siding.steps.length], [2, 11, 'prices', 6]);
  assert.deepEqual([problems.find(p => p.id === 'demo-pool').mine, problems.find(p => p.id === 'demo-pool').people], [true, 7]);
  const seen = await renter('GET', `${O}/problems`);
  assert.ok(seen.problems.length > 4 && !/cents|paid_from":"R|over_reason/.test(JSON.stringify(seen)));
  assert.equal((await renter('POST', '/problems/demo-pool/too')).people, 8);
});
