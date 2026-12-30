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
async function setup() {
  const pool = await freshPool();
  await pool.query(schemaSql);
  await seed(pool);
  const app = await build({ pool, uploadDir: await mkdtemp(join(tmpdir(), 'o-')) });
  const as = async (email) => {
    const cookies = { sid: (await app.inject({ method: 'POST', url: '/auth/dev', payload: { email } })).cookies[0].value };
    return async (method, url, payload) => { const r = await app.inject({ method, url, payload, cookies }); return { code: r.statusCode, ...(r.headers['content-type']?.includes('json') ? r.json() : {}) }; };
  };
  const board = await as('board@x.com'), ann = await as('ann@x.com'), bob = await as('bob@x.com');
  const unit = async (who) => (await who('GET', '/me')).communities[0].lots[0].id;
  const lives = (who, id, occupancy, ...occupants) => who('PUT', `/units/${id}/occupancy`, { occupancy, occupants });
  return { pool, as, board, ann, bob, lives, annUnit: await unit(ann), bobUnit: await unit(bob) };
}
const RITA = { name: 'Rita Renter', email: 'Rita@x.com', starts: day(-30), ends: day(300) };

test('an owner says once who lives there, and is never asked again', async () => {
  const { pool, board, ann, bob, lives, annUnit } = await setup();
  const ask = async () => (await ann('GET', '/me')).communities[0].lots[0].to_answer;
  assert.equal(await ask(), 'new');
  assert.equal((await ann('POST', `${O}/tickets`, { title: 'Leak' })).code, 201); // never in the way of a report
  assert.equal((await lives(bob, annUnit, 'owner')).code, 404); // not a neighbor's business
  for (const bad of ['', 'toString', undefined, ['owner']]) assert.equal((await lives(ann, annUnit, bad)).code, 400);
  assert.equal((await lives(ann, annUnit, 'owner')).code, 200);
  await pool.query("UPDATE lots SET occupancy_at='2020-01-01' WHERE id=$1", [annUnit]);
  assert.equal(await ask(), null); // years later too

  for (const [who, why] of [[undefined, 'nobody named'], [{ name: 'Rita', starts: day(0) }, 'no way to reach them'], [{ ...RITA, email: 'nope' }, 'bad email'], [{ ...RITA, starts: '' }, 'no start'],
    [{ ...RITA, starts: '2026-02-30' }, 'no such day'], [{ ...RITA, ends: day(-40) }, 'ends before it starts'], [{ ...RITA, ends: day(-1) }, 'already over'], [{ ...RITA, email: 'ann@x.com' }, 'the owner']])
    assert.equal((await lives(ann, annUnit, 'rented', ...who ? [who] : [])).code, 400, why);
  assert.equal((await lives(ann, annUnit, 'owner', RITA)).code, 400);
  assert.equal((await lives(ann, annUnit, 'rented', RITA)).code, 200);
  const u = (await board('GET', `${O}/units`)).units.find(x => x.id === annUnit);
  assert.deepEqual([u.occupancy, u.occupants[0].name, u.occupants[0].email], ['rented', 'Rita Renter', 'rita@x.com']);

  const seen = await bob('GET', `${O}/directory`); // neighbors get totals, never which unit
  assert.deepEqual(seen.occupancy, { rented: 1, unknown: 19 });
  assert.ok(!JSON.stringify(seen).includes('Rita'));
  assert.equal((await bob('GET', `/units/${annUnit}/home`)).code, 404);
  assert.ok((await board('GET', `${O}/audit`)).code === 200);

  await pool.query('UPDATE occupants SET ends=$1', [day(-1)]);
  assert.equal(await ask(), 'lease');
  assert.equal((await lives(board, annUnit, 'empty')).code, 200); // the board can record it too
  assert.equal(await ask(), null);
});

test('a renter reports problems and reads the news, and nothing more', async () => {
  const { as, board, ann, bob, lives, annUnit, bobUnit } = await setup();
  await lives(ann, annUnit, 'rented', RITA);
  const rita = await as('rita@x.com'), me = (await rita('GET', '/me')).communities[0];
  assert.deepEqual([me.role, me.can_board, me.lots, me.lives_in.map(l => l.id)], ['resident', false, [], [annUnit]]);

  for (const path of ['community', 'announcements', 'calendar', 'house-rules', 'info', 'tickets', 'addresses']) assert.equal((await rita('GET', `${O}/${path}`)).code, 200, path);
  for (const path of ['meetings', 'voting', 'violations', 'resales', 'costs', 'repairs', 'progress', 'directory', 'documents', 'units', 'dues', 'pay', 'audit', 'contractors', 'mailing-list', 'rules', 'export.zip'])
    assert.equal((await rita('GET', `${O}/${path}`)).code, 403, path);
  for (const path of ['home', 'dues', 'pay']) assert.equal((await rita('GET', `/units/${annUnit}/${path}`)).code, 404, path);
  const meeting = (await board('GET', `${O}/meetings`)).meetings[0].id;
  assert.equal((await rita('GET', `/meetings/${meeting}`)).code, 404);
  assert.equal((await rita('POST', `/meetings/${meeting}/proxy`, { lot_id: annUnit, proxy_email: 'bob@x.com' })).code, 404);
  assert.equal((await lives(rita, annUnit, 'owner')).code, 404);
  assert.ok([403, 404].includes((await rita('POST', `/units/${annUnit}/resale`, {})).code));
  assert.equal((await rita('POST', `${O}/announcements`, { title: 'x', body: 'y' })).code, 403);

  // About the home: its owner sees it too. A question or a shared area stays with the board.
  assert.equal((await rita('POST', `${O}/tickets`, { title: 'Not mine', lot_id: bobUnit })).code, 403);
  const file = async (b) => (await rita('POST', `${O}/tickets`, b)).receipt.ticket_id;
  const home = await file({ title: 'Kitchen leak', lot_id: annUnit }), shared = await file({ title: 'Trash everywhere' }), about = await file({ title: 'My landlord', category: 'Feedback', lot_id: annUnit });
  assert.deepEqual((await ann('GET', `${O}/tickets`)).tickets.map(t => [t.title, t.from_resident]), [['Kitchen leak', 'Renter']]);
  assert.equal((await bob('GET', `/tickets/${home}`)).code, 404);
  for (const id of [shared, about]) assert.equal((await ann('GET', `/tickets/${id}`)).code, 404);
  assert.equal((await board('GET', `${O}/tickets`)).tickets.filter(t => t.from_resident).length, 3);
  assert.equal((await board('GET', `/tickets/${shared}`)).ticket.from_units.length, 1);
  await rita('POST', `/tickets/${home}/messages`, { body: 'It is worse' });
  await ann('POST', `/tickets/${home}/messages`, { body: 'I called a plumber' });
  assert.deepEqual((await rita('GET', `/tickets/${home}`)).messages.map(m => [m.author_role, m.mine]), [['renter', true], ['owner', false]]);

  // Who is coming, never what it costs.
  const quote = (await board('POST', `/tickets/${home}/quotes`, { contractor: 'Acme', amount: 350, summary: 'New pipe' })).id;
  await board('POST', `/quotes/${quote}/approve`, {});
  assert.equal((await board('POST', `/jobs/${quote}/finish`, { cost: 350, fixed: true })).code, 200);
  const seen = await rita('GET', `/tickets/${home}`);
  assert.equal(seen.repair.jobs[0].contractor, 'Acme');
  assert.ok(!/350|35000/.test(JSON.stringify([seen.repair, seen.timeline])));
  assert.ok(/350/.test(JSON.stringify((await ann('GET', `/tickets/${home}`)).timeline)));

  // Moving out ends it.
  await lives(ann, annUnit, 'owner');
  assert.deepEqual((await rita('GET', '/me')).communities, []);
  assert.equal((await rita('GET', `/tickets/${home}`)).code, 404);
  assert.equal((await rita('GET', `${O}/announcements`)).code, 404);
  assert.equal((await ann('GET', `/tickets/${home}`)).code, 200);
});

test('a renter with a proxy can use it, and owning a unit always counts for more', async () => {
  const { as, ann, bob, lives, annUnit, board } = await setup();
  await lives(ann, annUnit, 'rented', RITA, { ...RITA, name: 'Bob', email: 'bob@x.com' });
  assert.equal((await bob('GET', '/me')).communities[0].role, 'owner');
  const rita = await as('rita@x.com'), meeting = (await board('GET', `${O}/meetings`)).meetings[0].id;
  assert.equal((await rita('GET', `${O}/meetings`)).code, 403);
  const signed = await ann('POST', `/meetings/${meeting}/proxy`, { lot_id: annUnit, proxy_email: 'rita@x.com', proxy_name: 'Rita', signature: 'Ann', agree: true });
  assert.ok(signed.code < 300, JSON.stringify(signed));
  assert.equal((await rita('GET', `${O}/meetings`)).code, 200);
  assert.equal((await rita('GET', `/meetings/${meeting}`)).lots.length, 1);
  assert.deepEqual([(await rita('GET', '/me')).communities[0].role, (await rita('GET', '/me')).communities[0].proxy], ['resident', true]);
  assert.equal((await rita('GET', `${O}/violations`)).code, 403);
});

test('a sale asks the new owner, and the people renting keep their access until then', async () => {
  const { as, board, ann, lives, annUnit } = await setup();
  await lives(ann, annUnit, 'rented', RITA);
  const rita = await as('rita@x.com'), old = (await rita('POST', `${O}/tickets`, { title: 'Old leak', lot_id: annUnit })).receipt.ticket_id;
  const cat = await as('cat@x.com');
  await board('PATCH', `/units/${annUnit}`, { owners: ['cat@x.com'] });
  const lot = (await cat('GET', '/me')).communities[0].lots.find(l => l.id === annUnit);
  assert.equal(lot.to_answer, 'new');
  assert.equal((await cat('GET', `/units/${annUnit}/home`)).occupants[0].name, 'Rita Renter');
  assert.equal((await cat('GET', `/tickets/${old}`)).code, 404); // from before they owned it
  assert.equal((await ann('GET', `/tickets/${old}`)).code, 404);
  assert.equal((await rita('GET', `/tickets/${old}`)).code, 200);
});
