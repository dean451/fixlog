import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshPool } from '../scripts/pool-for-tests.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, schemaSql } from '../src/app.js';
import { seed } from '../src/seed.js';
import { localDay } from '../src/dues.js';

const O = '/orgs/hoa1', BOARD = ['board@x.com', 'two@x.com', 'three@x.com'];
async function setup() {
  const pool = await freshPool();
  await pool.query(schemaSql);
  await seed(pool);
  const app = await build({ pool, uploadDir: await mkdtemp(join(tmpdir(), 'j-')) });
  const as = async (email) => {
    const cookies = { sid: (await app.inject({ method: 'POST', url: '/auth/dev', payload: { email } })).cookies[0].value };
    return async (method, url, payload) => { const r = await app.inject({ method, url, payload, cookies }); return { code: r.statusCode, ...r.json() }; };
  };
  const board = await as(BOARD[0]); // first, because the first to sign in runs the demo community
  const [two, three, ann, bob] = await Promise.all([BOARD[1], BOARD[2], 'ann@x.com', 'bob@x.com'].map(as));
  assert.equal((await board('PUT', `${O}/board`, { emails: BOARD })).code, 200);
  const file = async (extra = {}) => (await ann('POST', `${O}/tickets`, { title: 'SECRET leak at my door', ...extra })).receipt.ticket_id;
  const quote = async (id, contractor, amount) => (await board('POST', `/tickets/${id}/quotes`, { contractor, amount, summary: 'Replace the broken pipe' })).id;
  return { board, two, three, ann, bob, file, quote };
}
const inDays = (n) => localDay(Date.now() + n * 864e5);

test('a repair goes from quotes to approval, a visit and a final cost', async () => {
  const { board, two, three, ann, bob, file, quote } = await setup();
  const id = await file(), a = await quote(id, 'Acme Plumbing', 350), b = await quote(id, 'Best Pipes', 500);
  let r = (await board('GET', `/tickets/${id}`)).repair;
  assert.deepEqual(r.jobs.map(j => [j.contractor, j.amount_cents, j.needed]).sort(), [['Acme Plumbing', 35000, 2], ['Best Pipes', 50000, 2]]);
  assert.deepEqual((await ann('GET', `/tickets/${id}`)).repair.jobs, []); // quotes stay with the board
  assert.equal((await board('POST', `/jobs/${a}/visit`, { on: inDays(2) })).code, 409);
  assert.equal((await board('POST', `/quotes/${a}/approve`, {})).approved, false);
  assert.equal((await board('POST', `/quotes/${a}/approve`, {})).approvals, 1); // pressing twice counts once
  assert.equal((await two('GET', `${O}/repairs`)).waiting.length, 2);
  assert.equal((await two('POST', `/quotes/${a}/approve`, {})).approved, true);
  assert.equal((await three('POST', `/quotes/${b}/approve`, {})).code, 409); // one quote for each job
  assert.equal((await board('DELETE', `/quotes/${a}`)).code, 409);
  assert.equal((await two('GET', `${O}/repairs`)).waiting.length, 0);
  assert.equal((await board('POST', `/jobs/${a}/visit`, { on: inDays(-1) })).code, 400);
  assert.equal((await board('POST', `/jobs/${a}/visit`, { on: inDays(2), window: '9 to 11 AM' })).code, 200);
  const seen = await ann('GET', `/tickets/${id}`);
  assert.equal(seen.ticket.status, 'scheduled');
  assert.deepEqual([seen.repair.jobs[0].contractor, seen.repair.jobs[0].visit_on, seen.repair.jobs[0].visit_window], ['Acme Plumbing', inDays(2), '9 to 11 AM']);
  assert.ok(!JSON.stringify(seen).includes('Best Pipes'));
  assert.equal((await board('PATCH', `/tickets/${id}`, { status: 'done' })).code, 409); // not without its cost
  assert.equal((await board('POST', `/jobs/${a}/finish`, { cost: 410, fixed: true })).code, 400); // over, with no reason
  assert.equal((await board('POST', `/jobs/${a}/finish`, { cost: 410, fixed: true, reason: 'A second valve was broken' })).code, 200);
  assert.equal((await ann('GET', `/tickets/${id}`)).ticket.status, 'done');
  const all = await bob('GET', `${O}/repairs`);
  assert.equal(all.spent_cents, 41000);
  assert.deepEqual([all.finished[0].summary, all.finished[0].approved_cents, all.finished[0].over_reason], ['Replace the broken pipe', 35000, 'A second valve was broken']);
  assert.ok(!/SECRET|ann@|ticket_id|waiting/.test(JSON.stringify(all))); // owners see the work, not who reported it
  assert.equal((await board('GET', `${O}/contractors`)).contractors.find(c => c.name === 'Acme Plumbing').paid_cents, 41000);
  // Reopened: the first cost stays, and more work can be added.
  await ann('POST', `/tickets/${id}/reopen`, { reason: 'Still leaking' });
  const c = await quote(id, 'acme plumbing', 0);
  assert.equal((await board('POST', `/quotes/${c}/approve`, {})).approved, true); // nothing to pay needs one approval
  await board('POST', `/jobs/${c}/finish`, { cost: 0, fixed: true });
  assert.equal((await bob('GET', `${O}/repairs`)).spent_cents, 41000);
  assert.equal((await board('GET', `${O}/contractors`)).contractors.length, 2); // the same name is the same contractor
});

test('approval limits, emergencies, and people who leave the board', async () => {
  const { board, two, file, quote } = await setup();
  const { info } = await board('GET', `${O}/community`);
  assert.equal(info.repair_limit_cents, 0);
  assert.equal((await board('PATCH', `${O}/community`, { repair_limit_cents: -1 })).code, 400);
  await board('PATCH', `${O}/community`, { repair_limit_cents: 20000 });
  const small = await quote(await file(), 'Acme', 200), big = await quote(await file(), 'Acme', 200.01);
  assert.equal((await board('POST', `/quotes/${small}/approve`, {})).approved, true);
  await two('POST', `/quotes/${big}/approve`, {});
  await board('PUT', `${O}/board`, { emails: ['board@x.com', 'three@x.com', 'four@x.com'] });
  assert.equal((await board('POST', `/quotes/${big}/approve`, {})).approved, false); // the one who left no longer counts
  const id = await file(), rush = await quote(id, 'Acme', 900), why = { emergency: 'Water is running into the hall' };
  assert.equal((await board('POST', `/quotes/${rush}/approve`, why)).code, 409); // not marked urgent
  await board('PATCH', `/tickets/${id}`, { urgent: true });
  assert.equal((await board('POST', `/quotes/${rush}/approve`, why)).approved, true);
  assert.ok((await board('GET', `${O}/repairs`)).active.find(j => j.id === rush).emergency);
  assert.ok((await board('GET', `${O}/audit`)).entries.some(e => e.type === 'repair_emergency' && e.title.includes('Water is running')));
});

test('a visit that did not fix it, a cancelled repair, and who may do any of this', async () => {
  const { board, two, ann, file, quote } = await setup();
  const id = await file(), a = await quote(id, 'Acme', 90);
  for (const [m, u, b] of [['POST', `/tickets/${id}/quotes`, { contractor: 'Me', amount: 1, summary: 'x' }], ['POST', `/quotes/${a}/approve`, {}], ['DELETE', `/quotes/${a}`], ['POST', `/jobs/${a}/finish`, { cost: 1, fixed: true }], ['POST', `/jobs/${a}/cancel`, { reason: 'x' }]])
    assert.equal((await ann(m, u, b)).code, 404, u);
  for (const [m, u] of [['GET', `${O}/contractors`], ['POST', `${O}/contractors`]]) assert.equal((await ann(m, u, m === 'POST' ? { name: 'Me' } : undefined)).code, 403);
  for (const amount of [-1, '5', null, 3e7]) assert.equal((await board('POST', `/tickets/${id}/quotes`, { contractor: 'Acme', amount, summary: 'x' })).code, 400);
  const question = (await ann('POST', `${O}/tickets`, { title: 'When is the pool open?', category: 'Something else' })).receipt.ticket_id;
  assert.equal((await board('POST', `/tickets/${question}/quotes`, { contractor: 'Acme', amount: 1, summary: 'x' })).code, 409);
  await board('POST', `/quotes/${a}/approve`, {}); await two('POST', `/quotes/${a}/approve`, {});
  await board('POST', `/jobs/${a}/visit`, { on: inDays(0) });
  assert.equal((await board('POST', `/jobs/${a}/finish`, { cost: 90, fixed: false })).code, 200); // the look cost money, the leak is still there
  assert.equal((await ann('GET', `/tickets/${id}`)).ticket.status, 'acknowledged');
  const b = await quote(id, 'Acme', 400);
  await board('POST', `/quotes/${b}/approve`, {}); await two('POST', `/quotes/${b}/approve`, {});
  await board('POST', `/jobs/${b}/visit`, { on: inDays(3) });
  assert.equal((await board('POST', `/jobs/${b}/cancel`, {})).code, 400);
  assert.equal((await board('POST', `/jobs/${b}/cancel`, { reason: 'They never came' })).code, 200);
  const t = await ann('GET', `/tickets/${id}`);
  assert.equal(t.ticket.status, 'acknowledged');
  assert.equal(t.repair.jobs.length, 1);
  assert.ok(t.timeline.some(e => e.type === 'repair_cancelled' && e.detail.includes('They never came')));
  assert.equal((await board('PATCH', `/tickets/${id}`, { status: 'done' })).code, 200);
});
