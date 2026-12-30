import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshPool } from '../scripts/pool-for-tests.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, schemaSql } from '../src/app.js';
import { seed } from '../src/seed.js';

test('voting gathers every meeting, and the audit log never shows how a unit voted', async () => {
  const pool = await freshPool();
  await pool.query(schemaSql);
  await seed(pool, 3);
  const app = await build({ pool, uploadDir: await mkdtemp(join(tmpdir(), 'l-')) });
  const user = async (email) => {
    const cookies = { sid: (await app.inject({ method: 'POST', url: '/auth/dev', payload: { email } })).cookies[0].value };
    return async (method, url, payload) => { const r = await app.inject({ method, url, payload, cookies }); return { code: r.statusCode, ...r.json() }; };
  };
  const a = await user('a@x.com'), b = await user('b@x.com');
  assert.equal((await app.inject({ url: '/orgs/hoa1/voting' })).statusCode, 401);
  const meeting = async (title, items) => (await a('POST', '/orgs/hoa1/meetings', { title, items, quorum_steps: [60, 10], starts_at: new Date(Date.now() + 36e5).toISOString() })).id;

  const first = await meeting('One', ['Budget']), second = await meeting('Two', ['Pool']);
  await a('POST', `/meetings/${first}/open`);
  const next = (await a('POST', `/meetings/${first}/adjourn`, { starts_at: new Date(Date.now() + 72e5).toISOString() })).next_meeting_id;
  const ids = (await b('GET', '/orgs/hoa1/voting')).meetings.map(v => v.meeting.id);
  assert.ok(ids.includes(next) && ids.includes(second) && !ids.includes(first)); // the continuation stands in for it

  await a('POST', `/meetings/${second}/open`);
  for (const lot of ['lot101', 'lot102']) assert.equal((await a('POST', `/meetings/${second}/desk/checkin`, { lot_id: lot, as: 'owner', name: 'X' })).code, 200);
  const view = async (who) => (await who('GET', '/orgs/hoa1/voting')).meetings.find(v => v.meeting.id === second);
  assert.equal((await b('POST', `/items/${(await view(b)).items[0].id}/vote`, { lot_id: 'lot102', choice: 'no' })).code, 200);
  const seen = await view(b);
  assert.deepEqual([seen.items[0].voted_lots, seen.lots.map(l => l.id), seen.proxies], [['lot102'], ['lot102'], null]); // own units only, no proxy list
  assert.ok((await view(a)).proxies);

  assert.equal((await b('GET', '/orgs/hoa1/audit')).code, 403);
  const { entries, more } = await a('GET', '/orgs/hoa1/audit');
  assert.equal(more, false);
  assert.deepEqual([entries[0].type, entries[0].unit, entries[0].meeting, entries[0].by], ['vote', 'Unit 102', 'Two', 'b@x.com']);
  assert.ok(entries.every(e => e.at) && !JSON.stringify(entries).includes('"no"'));

  for (let i = 0; i < 60; i++) await a('PATCH', '/units/lot103', { good_standing: i % 2 === 1 }); // units start out current, so each one is a change
  const p1 = await a('GET', '/orgs/hoa1/audit'), p2 = await a('GET', `/orgs/hoa1/audit?before=${p1.entries.at(-1).id}`);
  assert.deepEqual([p1.entries.length, p1.more, p2.more], [50, true, false]);
  assert.equal(p2.entries.length, 10 + entries.length);
  assert.deepEqual((await app.inject({ url: '/audit/verify' })).json(), { ok: true });
});
