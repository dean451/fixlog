import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshPool } from '../scripts/pool-for-tests.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, schemaSql } from '../src/app.js';
import { seed } from '../src/seed.js';

// Four units with unequal shares: 101 = 40%, 102 = 30%, 103 = 20%, 104 = 10%.
async function setup() {
  const pool = await freshPool();
  await pool.query(schemaSql);
  await seed(pool, 4);
  const app = await build({ pool, uploadDir: await mkdtemp(join(tmpdir(), 'b-')) });
  const user = async (email) => {
    const cookies = { sid: (await app.inject({ method: 'POST', url: '/auth/dev', payload: { email } })).cookies[0].value };
    return async (method, url, payload) => { const r = await app.inject({ method, url, payload, cookies }); return { code: r.statusCode, ...r.json() }; };
  };
  const [a, b, c, d] = [await user('a@x.com'), await user('b@x.com'), await user('c@x.com'), await user('d@x.com')];
  const shares = await a('PUT', '/orgs/hoa1/units', { units: [['Unit 101', 40], ['102', 30], ['unit 103', 20], ['Unit 104', 10]].map(([address, share_pct]) => ({ address, share_pct })) });
  assert.deepEqual([shares.code, shares.updated, shares.added], [200, 4, 0]);
  const soon = () => new Date(Date.now() + 36e5).toISOString();
  const meeting = async (extra = {}) => (await a('POST', '/orgs/hoa1/meetings', { title: 'M', starts_at: soon(), items: ['Budget', 'Pool'], ...extra })).id;
  const sign = (who, id, lot_id, extra = {}) => who('POST', `/meetings/${id}/proxy`, { lot_id, proxy_name: 'Ann', proxy_email: 'a@x.com', signature: 'An Owner', agree: true, ...extra });
  // The board signs everyone in. In these tests a unit is there by proxy if its proxy is on file, and otherwise by its owner.
  const checkin = async (id, lot_id) => a('POST', `/meetings/${id}/desk/checkin`, { lot_id, name: 'X', as: (await a('GET', `/meetings/${id}/desk`)).units.find(x => x.id === lot_id).proxy ? 'proxy' : 'owner' });
  const vote = (who, item, lot_id, choice) => who('POST', `/items/${item}/vote`, { lot_id, choice });
  return { app, pool, user, a, b, c, d, soon, meeting, sign, checkin, vote };
}

test('quorum is more than half of ownership, not of heads', async () => {
  const { a, b, c, d, meeting, checkin } = await setup();
  const id = await meeting();
  await a('POST', `/meetings/${id}/open`);
  await checkin(id, 'lot102');
  assert.equal((await checkin(id, 'lot103')).met, false); // 2 of 4 units and exactly 50%
  assert.equal((await checkin(id, 'lot104')).met, true); // 60%
});

test('proxies: signed, on time, and limited to what the owner allowed', async () => {
  const { app, pool, a, b, c, d, soon, meeting, sign, checkin, vote } = await setup();
  const id = await meeting();
  const items = (await a('GET', `/meetings/${id}`)).items;
  for (const extra of [{ agree: false }, { signature: ' ' }, { proxy_name: '' }, { proxy_email: 'nope' }, { proxy_email: 'b@x.com' }, { scope: 'x' }, { instructions: { nope: 'yes' } }, { instructions: { [items[0].root_id]: 'maybe' } }, { scope: 'quorum', instructions: { [items[0].root_id]: 'no' } }]) {
    assert.equal((await sign(b, id, 'lot102', extra)).code, 400, JSON.stringify(extra));
  }
  assert.equal((await sign(b, id, 'lot103')).code, 403);
  const p = await sign(b, id, 'lot102', { instructions: { [items[0].root_id]: 'no' } });
  assert.equal(p.code, 201);
  assert.equal((await sign(c, id, 'lot103', { scope: 'quorum' })).code, 201);

  // The copy: owner, holder and board can read it. Others can't.
  const copy = await b('GET', `/proxies/${p.id}`);
  assert.deepEqual([copy.proxy.unit, copy.proxy.holder, copy.proxy.items[0].choice, copy.proxy.items[1].choice, copy.active, copy.intact], ['Unit 102', 'Ann', 'no', null, true, true]);
  assert.equal((await d('GET', `/proxies/${p.id}`)).code, 404);
  assert.equal((await d('GET', `/meetings/${id}`)).proxies, null);
  assert.equal((await a('GET', `/meetings/${id}`)).proxies.length, 2);

  // Instructions and limits still hold at the adjourned meeting.
  await a('POST', `/meetings/${id}/open`);
  const next = (await a('POST', `/meetings/${id}/adjourn`, { starts_at: soon() })).next_meeting_id;
  await a('POST', `/meetings/${next}/open`);
  for (const l of ['lot102', 'lot103']) assert.equal((await checkin(next, l)).code, 200);
  const now = (await a('GET', `/meetings/${next}`)).items;
  assert.equal((await vote(a, now[0].id, 'lot102', 'yes')).code, 409); // told to vote no
  assert.equal((await vote(a, now[0].id, 'lot102', 'no')).code, 200);
  assert.equal((await vote(a, now[1].id, 'lot102', 'yes')).code, 200); // left to the holder
  assert.equal((await vote(a, now[0].id, 'lot103', 'yes')).code, 403); // quorum only

  // Cancelling: the unit that voted stays counted, the one that only attended does not.
  for (const [who, l] of [[b, 'lot102'], [c, 'lot103']]) assert.equal((await who('POST', `/meetings/${next}/proxy/cancel`, { lot_id: l })).code, 200);
  assert.equal((await a('GET', `/meetings/${next}`)).quorum.units_present, 1);
  assert.equal((await vote(a, now[1].id, 'lot103', 'yes')).code, 403);
  assert.equal((await b('GET', `/proxies/${p.id}`)).active, false);

  // Too late, or expired.
  await pool.query('UPDATE meetings SET starts_at=$1 WHERE id=$2', [new Date(Date.now() - 1000).toISOString(), next]);
  assert.match((await sign(d, next, 'lot104')).error, /before the meeting started/);
  const undated = await meeting({ starts_at: null });
  assert.equal((await sign(d, undated, 'lot104')).code, 201);
  await a('POST', `/meetings/${undated}/open`);
  assert.equal((await sign(c, undated, 'lot103')).code, 409);
  await pool.query('UPDATE proxies SET expires_at=$1 WHERE lot_id=$2', [new Date(Date.now() - 1000).toISOString(), 'lot104']);
  assert.equal((await a('POST', `/meetings/${undated}/desk/checkin`, { lot_id: 'lot104', name: 'Ann', as: 'proxy' })).code, 409);
  assert.deepEqual((await app.inject({ url: '/audit/verify' })).json(), { ok: true });
});

test('a unit behind on assessments cannot attend or vote, but still counts in the total', async () => {
  const { a, b, meeting, sign, checkin, vote } = await setup();
  const id = await meeting();
  await sign(b, id, 'lot102');
  await a('POST', `/meetings/${id}/open`);
  await a('PATCH', '/units/lot102', { good_standing: false });
  for (const as of ['owner', 'proxy']) assert.equal((await a('POST', `/meetings/${id}/desk/checkin`, { lot_id: 'lot102', name: 'X', as })).code, 403); // owner and proxy holder alike
  assert.equal((await checkin(id, 'lot101')).met, false); // 40% of everyone, not 40/70
  await a('PATCH', '/units/lot102', { good_standing: true });
  assert.equal((await checkin(id, 'lot102')).met, true);
  const item = (await a('GET', `/meetings/${id}`)).items[0].id;
  await a('PATCH', '/units/lot102', { good_standing: false }); // falls behind mid-meeting: quorum goes with it
  assert.equal((await a('GET', `/meetings/${id}`)).quorum.met, false);
  assert.equal((await vote(b, item, 'lot102', 'yes')).code, 409);
});

test('co-owners share one vote', async () => {
  const { a, b, user, meeting, checkin, vote } = await setup();
  assert.equal((await a('PATCH', '/units/lot102', { owners: ['b@x.com', 'Spouse@X.com'] })).code, 200);
  const spouse = await user('spouse@x.com');
  assert.deepEqual((await spouse('GET', '/me')).communities[0].lots.map(l => l.id), ['lot102']); // no extra dev lot
  const id = await meeting();
  await a('POST', `/meetings/${id}/open`);
  for (const [l, code] of [['lot101', 200], ['lot102', 200], ['lot102', 409]]) assert.equal((await checkin(id, l)).code, code); // two people, one unit
  const v = await a('GET', `/meetings/${id}`);
  assert.equal(v.quorum.units_present, 2);
  assert.equal((await vote(spouse, v.items[0].id, 'lot102', 'yes')).code, 200);
  assert.equal((await vote(b, v.items[0].id, 'lot102', 'no')).code, 409);
});

test('items pass by their own rule, and finished results never change', async () => {
  const { a, b, c, d, meeting, checkin, vote } = await setup();
  const rules = ['present', 'majority_all', 'two_thirds_all'];
  assert.equal((await a('POST', '/orgs/hoa1/meetings', { title: 'M', items: [{ title: 'x', rule: 'toString' }] })).code, 400);
  const run = async (yes, others) => {
    const id = await meeting({ items: rules.map(r => ({ title: r, rule: r })) });
    await a('POST', `/meetings/${id}/open`);
    for (const [, l] of [...yes, ...others]) await checkin(id, l);
    for (const i of (await a('GET', `/meetings/${id}`)).items) for (const [who, l] of yes) assert.equal((await vote(who, i.id, l, 'yes')).code, 200);
    return id;
  };
  const passed = async (id) => (await a('GET', `/meetings/${id}`)).items.map(i => i.passed);
  const A = [a, 'lot101'], B = [b, 'lot102'], C = [c, 'lot103'], D = [d, 'lot104'];
  const first = await run([A], [C]); // yes 40 of 60 present
  assert.deepEqual(await passed(first), [true, false, false]);
  assert.deepEqual(await passed(await run([A], [B, D])), [false, false, false]); // exactly half of those present
  assert.deepEqual(await passed(await run([A, C], [])), [true, true, false]); // 60%
  const last = await run([A, B], []); // 70%
  assert.deepEqual(await passed(last), [true, true, true]);

  const swap = { units: [['Unit 101', 10], ['Unit 102', 10], ['Unit 103', 40], ['Unit 104', 40]].map(([address, share_pct]) => ({ address, share_pct })) };
  assert.equal((await a('PUT', '/orgs/hoa1/units', swap)).code, 409); // meetings still open
  for (const m of (await a('GET', '/orgs/hoa1/meetings')).meetings) if (m.status === 'open') await a('POST', `/meetings/${m.id}/close`);
  assert.equal((await a('PUT', '/orgs/hoa1/units', swap)).code, 200);
  assert.deepEqual(await passed(last), [true, true, true]);
  assert.equal((await a('GET', `/meetings/${last}`)).quorum.present, 70e6);
});

test('unit changes are checked and board only', async () => {
  const { a, b } = await setup();
  const put = (units) => a('PUT', '/orgs/hoa1/units', { units });
  assert.match((await put([{ address: 'Unit 101', share_pct: 45 }])).error, /105\.0000%/);
  assert.equal((await put([{ address: 'Unit 101', share_pct: '40' }])).code, 400);
  assert.equal((await put([{ address: '101', share_pct: 20 }, { address: 'Unit 101', share_pct: 20 }])).code, 400);
  assert.deepEqual((await put([{ address: 'Unit 101', share_pct: 39.0385 }, { address: 'Unit 105', share_pct: 0.9615 }])).added, 1);
  assert.equal((await a('PATCH', '/units/lot101', { owners: ['bad'] })).code, 400);
  for (const [m, u, p] of [['GET', '/orgs/hoa1/units'], ['PUT', '/orgs/hoa1/units', { units: [] }], ['PATCH', '/units/lot102', { good_standing: true }]]) assert.equal((await b(m, u, p)).code, 403);
});

test('the board can change the rules, but not during a meeting', async () => {
  const { a, b, c, meeting, sign, checkin, vote } = await setup();
  const set = (body) => a('PATCH', '/orgs/hoa1/rules', body);
  assert.equal((await b('PATCH', '/orgs/hoa1/rules', { online_voting: 'binding' })).code, 403);
  for (const bad of [{ online_voting: 'maybe' }, { quorum_strict: 'no' }, { quorum_steps: [] }]) assert.equal((await set(bad)).code, 400);
  assert.equal((await set({ online_voting: 'off', quorum_strict: false, proxies_before_start: false, require_current: false, quorum_steps: [50, 10] })).code, 200);

  const id = await meeting({ starts_at: null });
  await a('POST', `/meetings/${id}/open`);
  assert.equal((await set({ online_voting: 'binding' })).code, 409);
  assert.equal((await sign(c, id, 'lot103')).code, 201); // proxies now allowed after the start
  await a('PATCH', '/units/lot102', { good_standing: false });
  assert.equal((await checkin(id, 'lot102')).code, 200);
  assert.equal((await checkin(id, 'lot103')).met, true); // exactly 50% is now enough
  const v = await a('GET', `/meetings/${id}`);
  assert.equal(v.online_voting, 'off');
  assert.match((await vote(b, v.items[0].id, 'lot102', 'yes')).error, /turned off/);
  await a('POST', `/meetings/${id}/close`);
  await set({ online_voting: 'binding', quorum_strict: true });
  const after = await a('GET', `/meetings/${id}`);
  assert.deepEqual([after.online_voting, after.quorum.met], ['off', true]); // finished meetings keep their rules
});
