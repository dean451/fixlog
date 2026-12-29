import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshPool } from '../scripts/pool-for-tests.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, schemaSql } from '../src/app.js';
import { seed } from '../src/seed.js';

const DAY = 864e5, on = (n) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
async function setup() {
  const pool = await freshPool();
  await pool.query(schemaSql);
  await seed(pool, 4);
  const uploadDir = await mkdtemp(join(tmpdir(), 'd-')), app = await build({ pool, uploadDir });
  const as = async (email) => {
    const cookies = { sid: (await app.inject({ method: 'POST', url: '/auth/dev', payload: { email } })).cookies[0].value };
    return async (method, url, payload) => { const r = await app.inject({ method, url, payload, cookies }); return { ...r.json(), code: r.statusCode }; };
  };
  const board = await as('board@x.com'), ann = await as('ann@x.com'), bob = await as('bob@x.com');
  const file = async () => (await ann('POST', '/orgs/hoa1/tickets', { title: 'Fence is down' })).receipt;
  const later = (n) => app.escalate(new Date(Date.now() + n * DAY));
  return { app, pool, uploadDir, board, ann, bob, file, later };
}

test('answering or scheduling a request never stops its finish date', async () => {
  const { board, ann, file, later } = await setup();
  const { ticket_id: id, fix_by } = await file(), url = `/tickets/${id}`;
  assert.equal(fix_by.slice(0, 10), on(14));
  await board('POST', `${url}/messages`, { body: 'We are on it' });
  await board('PATCH', url, { status: 'scheduled' });
  assert.deepEqual(await later(13), []);
  assert.deepEqual(await later(16), [id]);
  assert.deepEqual(await later(17), []); // flagged once
  assert.equal((await ann('GET', url)).timeline.at(-1).detail, 'not finished by the date');

  const done = (await file()).ticket_id;
  await board('PATCH', `/tickets/${done}`, { status: 'done' });
  assert.deepEqual(await later(30), []);
});

test('a finish date moves only with a reason, in front of the person who reported it', async () => {
  const { board, ann, bob, file, later } = await setup();
  const id = (await file()).ticket_id, url = `/tickets/${id}`, move = (who, fix_by, reason) => who('POST', `${url}/fix-by`, { fix_by, reason });
  assert.equal((await move(ann, on(20), 'x')).code, 403);
  assert.equal((await move(bob, on(20), 'x')).code, 404);
  for (const [d, why] of [[on(20), ' '], [on(20)], [on(-3), 'x'], [on(500), 'x'], ['2027-02-31', 'x'], ['soon', 'x'], [undefined, 'x'], [on(14), 'same day']]) assert.equal((await move(board, d, why)).code, 400, `${d} ${why}`);

  await board('POST', `${url}/messages`, { body: 'Seen' });
  assert.deepEqual(await later(16), [id]);
  assert.equal((await move(board, on(20), 'Posts are on order')).code, 200);
  const e = (await ann('GET', url)).timeline.at(-1);
  assert.deepEqual([e.type, e.detail], ['finish_date_moved', `${on(14)} -> ${on(20)}: Posts are on order`]);
  assert.deepEqual(await later(19), []);
  assert.deepEqual(await later(22), [id]); // missing the new date is flagged again
  await board('PATCH', url, { status: 'done' });
  assert.equal((await move(board, on(30), 'x')).code, 409);
});

test('reopening goes back to the board and keeps the same finish date', async () => {
  const { pool, board, ann, bob, file } = await setup();
  const id = (await file()).ticket_id, url = `/tickets/${id}`, reopen = (who, reason) => who('POST', `${url}/reopen`, { reason });
  assert.equal((await reopen(ann, 'x')).code, 409); // still open
  const before = (await ann('GET', url)).ticket.fix_by;
  await board('PATCH', url, { status: 'done' });
  assert.equal((await reopen(bob, 'x')).code, 404);
  assert.equal((await reopen(ann, ' ')).code, 400);
  assert.equal((await reopen(ann, 'It fell over again')).code, 200);
  const v = await ann('GET', url);
  assert.deepEqual([v.ticket.status, v.ticket.fix_by, v.ticket.done_at, v.messages.at(-1).body], ['submitted', before, null, 'It fell over again']);
  assert.ok(new Date(v.ticket.due_at) > Date.now());
  assert.equal((await board('GET', '/orgs/hoa1/tickets')).tickets[0].unread, true);

  await board('PATCH', url, { status: 'done' });
  await pool.query('UPDATE tickets SET done_at=$1 WHERE id=$2', [new Date(Date.now() - 31 * DAY).toISOString(), id]);
  assert.match((await reopen(ann, 'Again')).error, /new request/);
});

test('older requests get a finish date, and the board sets how long new ones have', async () => {
  const { pool, uploadDir, board, ann, file } = await setup();
  const [open, done] = [(await file()).ticket_id, (await file()).ticket_id];
  await board('PATCH', `/tickets/${done}`, { status: 'done' });
  await pool.query('UPDATE tickets SET fix_by=NULL, done_at=NULL, created_at=$1', [new Date(Date.now() - 40 * DAY).toISOString()]);
  const app = await build({ pool, uploadDir }); // the next start
  assert.deepEqual((await pool.query('SELECT id FROM tickets WHERE fix_by IS NOT NULL')).rows, [{ id: open }]);
  assert.equal((await ann('GET', `/tickets/${open}`)).ticket.fix_by.slice(0, 10), on(-26));
  assert.ok((await app.escalate()).includes(open));
  await ann('POST', `/tickets/${done}/reopen`, { reason: 'Still broken' });
  assert.equal((await ann('GET', `/tickets/${done}`)).ticket.fix_by.slice(0, 10), on(14));

  for (const n of [0, 366, 1.5, '7']) assert.equal((await board('PATCH', '/orgs/hoa1/community', { fix_days: n })).code, 400);
  assert.equal((await board('PATCH', '/orgs/hoa1/community', { fix_days: 7 })).code, 200);
  assert.equal((await file()).fix_by.slice(0, 10), on(7));
});

test('violations keep their own dates', async () => {
  const { board, later } = await setup();
  const lot = (await board('GET', '/orgs/hoa1/units')).units[0].id;
  const { id } = await board('POST', '/orgs/hoa1/violations', { lot_id: lot, title: 'V', description: 'D', fix_by: on(3) });
  assert.deepEqual(await later(40), []);
  assert.equal((await board('POST', `/tickets/${id}/fix-by`, { fix_by: on(9), reason: 'x' })).code, 409);
  await board('POST', `/violations/${id}/close`, { outcome: 'fixed' });
  assert.equal((await board('POST', `/tickets/${id}/reopen`, { reason: 'x' })).code, 409);
});

test('every owner sees how many requests are open and overdue, and nothing about whose they are', async () => {
  const { app, pool, board, ann, bob, file } = await setup(), url = '/orgs/hoa1/progress';
  const { code, ...none } = await bob('GET', url);
  assert.deepEqual(none, { open: 0, overdue: 0, moved: 0, oldest_days: null, done_30_days: 0, types: [] });
  const make = async (category) => (await ann('POST', '/orgs/hoa1/tickets', { title: 'Secret title', category })).receipt.ticket_id;
  const age = (id, col, days) => pool.query(`UPDATE tickets SET ${col}=$1 WHERE id=$2`, [new Date(Date.now() - days * DAY).toISOString(), id]);
  const [noReply, unfinished, moved, , done, longDone] = [await make('Plumbing'), await make('Plumbing'), await make('Electrical'), await make('Report a rule violation'), await file(), await file()];
  await age(noReply, 'due_at', 1);
  await board('PATCH', `/tickets/${unfinished}`, { status: 'scheduled' });
  await age(unfinished, 'fix_by', 2); await age(unfinished, 'created_at', 16);
  await board('POST', `/tickets/${moved}/fix-by`, { fix_by: on(30), reason: 'Parts' });
  for (const d of [done, longDone]) await board('PATCH', `/tickets/${d.ticket_id}`, { status: 'done' });
  await age(longDone.ticket_id, 'done_at', 31);
  const lot = (await board('GET', '/orgs/hoa1/units')).units[0].id;
  await board('POST', '/orgs/hoa1/violations', { lot_id: lot, title: 'V', description: 'D', fix_by: on(3) }); // not a request

  const seen = await bob('GET', url);
  assert.deepEqual(seen, { code: 200, open: 4, overdue: 2, moved: 1, oldest_days: 16, done_30_days: 1,
    types: [{ type: 'Plumbing', open: 2, overdue: 2 }, { type: 'Electrical', open: 1, overdue: 0 }, { type: 'Questions to the board', open: 1, overdue: 0 }] });
  assert.deepEqual(await board('GET', url), seen);
  assert.equal((await app.inject({ url })).statusCode, 401);
  await pool.query("INSERT INTO orgs (id,name,kind) VALUES ('other','Other','hoa')");
  assert.equal((await bob('GET', '/orgs/other/progress')).code, 404);
});
