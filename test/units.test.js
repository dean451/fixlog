import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshPool } from '../scripts/pool-for-tests.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, schemaSql } from '../src/app.js';
import { seed } from '../src/seed.js';

async function setup() {
  const pool = await freshPool();
  await pool.query(schemaSql);
  await seed(pool, 4);
  const app = await build({ pool, uploadDir: await mkdtemp(join(tmpdir(), 'u-')), openSignup: true });
  const as = async (email) => {
    const cookies = { sid: (await app.inject({ method: 'POST', url: '/auth/dev', payload: { email } })).cookies[0].value };
    return async (method, url, payload) => { const r = await app.inject({ method, url, payload, cookies }); return { ...r.json(), code: r.statusCode }; };
  };
  await as('board@x.com'); // runs the demo community
  const zoe = await as('zoe@x.com'), id = (await zoe('POST', '/communities', { name: 'Oak Hill', units: ['104'] })).id;
  return { pool, zoe, ann: await as('ann@x.com'), url: `/orgs/${id}/units`, org: `/orgs/${id}` };
}

test('a community that started with one unit can add the rest, all with equal shares', async () => {
  const { zoe, ann, url, org } = await setup(), names = Array.from({ length: 103 }, (_, i) => String(201 + i));
  const first = (await zoe('GET', url)).units[0];
  await zoe('PATCH', `/units/${first.id}`, { owners: ['zoe@x.com'] });
  assert.equal((await ann('POST', url, { units: ['1'] })).code, 404);
  for (const units of [undefined, [], [' '], [7], ['x'.repeat(101)]]) assert.equal((await zoe('POST', url, { units })).code, 400);
  for (const units of [['Unit 104'], ['5', ' unit 5']]) assert.equal((await zoe('POST', url, { units })).code, 409);
  assert.equal((await zoe('GET', url)).units.length, 1); // nothing was half added
  assert.deepEqual(await zoe('POST', url, { units: names }), { added: 103, code: 201 });
  const { units } = await zoe('GET', url);
  assert.equal(units.length, 104);
  assert.equal(new Set(units.map(u => u.share_pct)).size, 1);
  assert.ok(Math.abs(units.reduce((s, u) => s + u.share_pct, 0) - 100) < 0.001);
  assert.deepEqual(units.find(u => u.id === first.id).owners, ['zoe@x.com']);
  assert.equal((await zoe('GET', `${org}/audit`)).entries[0].title, '103 units');
});

test('units are not added when shares differ or a meeting is open', async () => {
  const { zoe, url, org } = await setup();
  await zoe('PUT', url, { units: [{ address: '104', share_pct: 60 }, { address: '105', share_pct: 40 }] });
  assert.match((await zoe('POST', url, { units: ['106'] })).error, /different shares/);
  await zoe('PUT', url, { units: [{ address: '104', share_pct: 50 }, { address: '105', share_pct: 50 }] });
  const { id } = await zoe('POST', `${org}/meetings`, { title: 'M', items: ['Budget'] });
  await zoe('POST', `/meetings/${id}/open`);
  assert.match((await zoe('POST', url, { units: ['106'] })).error, /meeting is open/);
});

test('the board can rename a unit, but not to a name in use', async () => {
  const { zoe, ann, url, org } = await setup();
  await zoe('POST', url, { units: ['105'] });
  const unit = (await zoe('GET', url)).units[0], rename = (who, address) => who('PATCH', `/units/${unit.id}`, { address });
  assert.equal((await rename(ann, 'Mine')).code, 404);
  for (const bad of ['', ' ', 5, null, 'x'.repeat(101)]) assert.equal((await rename(zoe, bad)).code, 400);
  assert.equal((await rename(zoe, 'unit 105')).code, 409);
  assert.equal((await rename(zoe, ' Unit 104 ')).code, 200); // the same unit under a tidier name
  assert.equal((await zoe('GET', url)).units.find(u => u.id === unit.id).address, 'Unit 104');
  const [entry] = (await zoe('GET', `${org}/audit`)).entries;
  assert.deepEqual([entry.type, entry.title], ['unit_renamed', '104 to Unit 104']);
});
