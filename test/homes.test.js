import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshPool } from '../scripts/pool-for-tests.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, schemaSql } from '../src/app.js';
import { seed } from '../src/seed.js';

const O = '/orgs/hoa1', soon = new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10);
async function setup(opts = {}) {
  const pool = await freshPool();
  await pool.query(schemaSql);
  await seed(pool, 4);
  const app = await build({ pool, uploadDir: await mkdtemp(join(tmpdir(), 'h-')), ...opts });
  const as = (sid) => async (method, url, payload) => {
    const r = await app.inject({ method, url, cookies: { sid }, payload });
    return { ...(r.body ? r.json() : {}), code: r.statusCode };
  };
  const signIn = async (payload) => { const r = await app.inject({ method: 'POST', url: '/auth/dev', payload }); return r.cookies[0] ? as(r.cookies[0].value) : r.statusCode; };
  return { pool, app, signIn, user: (email) => signIn({ email }) };
}
// Board member ann, and owners of three different units.
async function people() {
  const s = await setup();
  const [ann, bob, cat] = [await s.user('ann@x.com'), await s.user('bob@x.com'), await s.user('cat@x.com')];
  const unit = async (u) => (await u('GET', '/me')).communities[0].lots[0].id;
  return { ...s, ann, bob, cat, bobs: await unit(bob), cats: await unit(cat) };
}

test('a household is private until someone ticks a box', async () => {
  const { ann, bob, cat, bobs } = await people();
  const id = (await bob('POST', `/units/${bobs}/people`, { name: 'Bob', phone: '555-1', email: 'bob@x.com' })).id;
  assert.deepEqual((await cat('GET', `${O}/directory`)).units, []);
  assert.equal((await cat('GET', `/units/${bobs}/home`)).code, 404);
  assert.equal((await ann('GET', `/units/${bobs}/home`)).people[0].phone, '555-1'); // the board can reach people
  assert.equal((await ann('PATCH', `/people/${id}`, { share_name: true })).code, 403);
  assert.equal((await cat('PATCH', `/people/${id}`, { share_name: true })).code, 404);
  assert.equal((await cat('DELETE', `/people/${id}`)).code, 404);
  assert.equal((await bob('PATCH', `/people/${id}`, { share_phone: true })).code, 400); // a number with no name
  assert.equal((await bob('PATCH', `/people/${id}`, { share_name: true, share_phone: true })).code, 200);
  for (const u of [ann, cat]) assert.deepEqual((await u('GET', `${O}/directory`)).units.map(x => x.people), [[{ name: 'Bob', relation: null, phone: '555-1', email: null }]]);
  assert.equal((await bob('PATCH', `/units/${bobs}/mailing`, { mailing: 'PO Box 1' })).code, 200);
  assert.equal((await ann('PATCH', `/units/${bobs}/mailing`, { mailing: 'x' })).code, 403);
});

test("a co-owner can't publish another co-owner's details", async () => {
  const { ann, bob, user, bobs } = await people();
  await ann('PATCH', `/units/${bobs}`, { owners: ['bob@x.com', 'bea@x.com'] });
  const bea = await user('bea@x.com');
  assert.equal((await bob('POST', `/units/${bobs}/people`, { name: 'Bea', email: 'bea@x.com', share_name: true })).code, 403);
  const id = (await bob('POST', `/units/${bobs}/people`, { name: 'Bea', email: 'BEA@x.com' })).id;
  assert.equal((await bob('PATCH', `/people/${id}`, { share_name: true })).code, 403);
  assert.equal((await bea('PATCH', `/people/${id}`, { share_name: true })).code, 200);
  const kid = (await bob('POST', `/units/${bobs}/people`, { name: 'Kit' })).id;
  assert.equal((await bob('PATCH', `/people/${kid}`, { email: 'bea@x.com', share_name: true })).code, 403);
});

test('a violation reaches the owners, never the neighbors, and never names who reported it', async () => {
  const { ann, bob, cat, bobs } = await people();
  const rule = (await cat('GET', `${O}/house-rules`)).house_rules.find(r => r.topic === 'Pets');
  const report = (await cat('POST', `${O}/tickets`, { title: 'Loose dog', category: 'Report a rule violation', about_lot_id: bobs, rule_id: rule.id })).receipt.ticket_id;
  assert.equal((await bob('GET', `/tickets/${report}`)).code, 404);
  assert.equal((await ann('GET', `/tickets/${report}`)).ticket.about_lot_id, bobs);
  assert.equal((await cat('POST', `${O}/tickets`, { title: 'x', about_lot_id: bobs })).code, 400);

  const body = { lot_id: bobs, title: 'Dog off leash', description: 'Keep it on a leash.', rule_id: rule.id, report_id: report, fix_by: soon };
  assert.equal((await bob('POST', `${O}/violations`, body)).code, 403);
  for (const wrong of [{ fix_by: '2020-01-01' }, { fix_by: '2027-02-31x' }, { lot_id: 'nope' }, { rule_id: 'nope' }, { description: ' ' }]) assert.equal((await ann('POST', `${O}/violations`, { ...body, ...wrong })).code, 400);
  const id = (await ann('POST', `${O}/violations`, body)).id;
  assert.equal((await ann('GET', `/tickets/${report}`)).ticket.led_to, id);

  await ann('PUT', `${O}/house-rules/${rule.id}`, { topic: 'Pets', title: 'Changed', body: 'Different now' });
  const seen = await bob('GET', `/tickets/${id}`);
  assert.match(seen.ticket.rule_text, /Dogs on a leash/); // as it read that day
  assert.doesNotMatch(JSON.stringify(seen), /cat@x\.com|report_id|Loose dog/);
  assert.ok(!JSON.stringify(seen).includes(report));
  assert.deepEqual((await bob('GET', `${O}/violations`)).violations.map(v => [v.id, v.mine]), [[id, true]]);
  assert.deepEqual((await cat('GET', `${O}/violations`)).violations, []);
  for (const [m, u, p] of [['GET', `/tickets/${id}`], ['POST', `/tickets/${id}/messages`, { body: 'hi' }], ['POST', `/violations/${id}/close`, { outcome: 'fixed' }]]) assert.equal((await cat(m, u, p)).code, 404);
  assert.ok(!(await bob('GET', `${O}/tickets`)).tickets.some(t => t.id === id)); // not mixed in with requests

  await bob('POST', `/tickets/${id}/messages`, { body: 'It is on a leash now' });
  assert.equal((await ann('GET', `${O}/violations`)).violations[0].unread, true);
  await ann('POST', `/tickets/${id}/messages`, { body: 'Check with the neighbor', internal: true });
  assert.equal((await bob('GET', `/tickets/${id}`)).messages.length, 1);
  assert.equal((await bob('POST', `/violations/${id}/close`, { outcome: 'fixed' })).code, 404);
  assert.equal((await ann('PATCH', `/tickets/${id}`, { status: 'done' })).code, 409);
  assert.equal((await ann('POST', `/violations/${id}/fix-by`, { fix_by: soon })).code, 200);
  assert.equal((await ann('POST', `/violations/${id}/close`, { outcome: 'fixed' })).code, 200);
  assert.equal((await ann('POST', `/violations/${id}/close`, { outcome: 'withdrawn' })).code, 409);
});

test('a new owner starts clean, but adding a co-owner keeps the history', async () => {
  const { ann, bob, user, bobs, pool } = await people();
  const id = (await ann('POST', `${O}/violations`, { lot_id: bobs, title: 'Old', description: 'Fix', fix_by: soon })).id;
  await bob('POST', `/units/${bobs}/people`, { name: 'Bob', phone: '555-1' });
  await ann('PATCH', `/units/${bobs}`, { owners: ['bob@x.com', 'bea@x.com'] });
  const bea = await user('bea@x.com');
  assert.equal((await bea('GET', `/tickets/${id}`)).code, 200);
  await new Promise(r => setTimeout(r, 5));
  await ann('PATCH', `/units/${bobs}`, { owners: ['new@x.com'] });
  const buyer = await user('new@x.com');
  assert.equal((await buyer('GET', `/tickets/${id}`)).code, 404);
  assert.deepEqual((await buyer('GET', `${O}/violations`)).violations, []);
  assert.equal((await pool.query('SELECT id FROM people WHERE lot_id=$1', [bobs])).rows.length, 0);
  assert.equal((await bob('GET', `/tickets/${id}`)).code, 404);
  assert.equal((await ann('GET', `/tickets/${id}`)).code, 200);
});

test('only the board writes rules and info pages, and nothing crosses communities', async () => {
  const { ann, bob } = await people();
  for (const [path, key, body] of [['house-rules', 'house_rules', { topic: 'Pool', title: 'No glass', body: 'None' }], ['info', 'info_pages', { title: 'Gym', body: 'Open daily' }]]) {
    assert.equal((await bob('POST', `${O}/${path}`, body)).code, 403);
    assert.equal((await ann('POST', `${O}/${path}`, { ...body, body: '' })).code, 400);
    const id = (await ann('POST', `${O}/${path}`, body)).id;
    assert.ok((await bob('GET', `${O}/${path}`))[key].some(r => r.id === id));
    const other = (await ann('POST', '/communities', { name: `Oak ${path}`, units: ['1'] })).id;
    assert.equal((await ann('PUT', `/orgs/${other}/${path}/${id}`, body)).code, 404);
    for (const p of [path, 'directory', 'addresses', 'violations']) assert.equal((await bob('GET', `/orgs/${other}/${p}`)).code, 404);
    assert.equal((await bob('DELETE', `${O}/${path}/${id}`)).code, 403);
    assert.equal((await ann('DELETE', `${O}/${path}/${id}`)).code, 200);
    assert.ok(!(await bob('GET', `${O}/${path}`))[key].some(r => r.id === id));
  }
});

test('demo sign-in buttons give the right role, and only without Google', async () => {
  const { signIn } = await setup();
  const role = async (u) => (await u('GET', '/me')).communities[0].role;
  assert.equal(await role(await signIn({ try: 'owner' })), 'owner'); // even as the very first visitor
  assert.equal(await role(await signIn({ try: 'board' })), 'board');
  const google = await setup({ googleClientId: 'x', demo: true });
  assert.equal(await google.signIn({ try: 'board' }), 404);
  assert.equal((await google.app.inject({ url: '/config' })).json().devLogin, false);
});
