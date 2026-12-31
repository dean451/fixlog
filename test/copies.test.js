import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newDb } from 'pg-mem';
import { build, schemaSql } from '../src/app.js';
import { seed } from '../src/seed.js';
import { demoCopies } from '../src/copies.js';

const O = '/orgs/hoa1';
async function setup(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'c-')), clock = { ahead: 0 };
  const copies = await demoCopies({ dir, spares: 1, now: () => Date.now() + clock.ahead, ...options, make: async ({ secret, uploadDir }) => {
    const pool = new (newDb().adapters.createPg().Pool)();
    await pool.query(schemaSql); await seed(pool, 40);
    return build({ pool, uploadDir, secret, demo: true, devLogin: true });
  } });
  await new Promise(ok => copies.server.listen(0, '127.0.0.1', ok));
  t.after(() => copies.close());
  const base = `http://127.0.0.1:${copies.server.address().port}`;
  const visitor = () => {
    const jar = new Map();
    const call = async (method, url, body) => {
      const r = await fetch(base + url, { method, headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}) }, body: body instanceof FormData ? body : body && JSON.stringify(body) });
      for (const c of r.headers.getSetCookie()) { const [, k, v] = c.match(/^([^=]+)=([^;]*)/); jar.set(k, v); }
      const text = await r.text();
      try { return { code: r.status, ...JSON.parse(text) }; } catch { return { code: r.status, text }; }
    };
    return Object.assign(call, { jar, begin: async (who = 'owner') => { const r = await call('POST', '/demo/start'); await call('POST', '/auth/dev', { try: who }); return r; } });
  };
  return { copies, visitor, clock, dir };
}

test('two visitors never see each other, even as the same person', async (t) => {
  const { visitor, copies } = await setup(t), a = visitor(), b = visitor();
  assert.equal((await a.begin()).code, 201);
  await b.begin();
  assert.equal(copies.size(), 2);
  const { receipt } = await a('POST', `${O}/tickets`, { title: 'only mine' });
  assert.ok((await a('GET', `${O}/tickets`)).tickets.some(x => x.title === 'only mine'));
  assert.ok(!(await b('GET', `${O}/tickets`)).tickets.some(x => x.title === 'only mine'));
  assert.equal((await b('GET', `/tickets/${receipt.ticket_id}`)).code, 404);
  const file = new FormData(); file.append('f', new Blob(['x'], { type: 'image/png' }), 'x.png');
  const sent = await a('POST', `/tickets/${receipt.ticket_id}/attachments`, file);
  assert.equal(sent.code, 201);
  // Someone else's sign-in, in another copy, is worth nothing.
  const mixed = visitor(); await mixed('POST', '/demo/start'); mixed.jar.set('sid', a.jar.get('sid'));
  assert.equal((await mixed('GET', '/me')).code, 401);
  assert.equal((await a('POST', '/demo/start')).code, 200); // asking again keeps the copy
  assert.ok((await a('GET', `${O}/tickets`)).tickets.some(x => x.title === 'only mine'));
  // A contractor link works in its own copy and nowhere else.
  const { bid } = await a('GET', '/config');
  assert.equal((await a('GET', `/bids/${bid.token}`)).code, 200);
  assert.equal((await b('GET', `/bids/${bid.token}`)).code, 404);
});

test('without a copy there is a first page and nothing to change', async (t) => {
  const { visitor, copies } = await setup(t), v = visitor();
  assert.match((await v('GET', '/')).text, /<title>/);
  const config = await v('GET', '/config');
  assert.deepEqual([config.demo, config.copies, config.copy, config.cleared, config.bid], [true, true, false, false, null]);
  for (const [url, body] of [['/auth/dev', { try: 'board' }], [`${O}/tickets`, { title: 'x' }], ['/communities', { name: 'x', units: ['1'] }]]) assert.equal((await v('POST', url, body)).code, 401, url);
  assert.equal((await v('GET', '/me')).code, 401);
  assert.equal(copies.size(), 0); // looking doesn't make one, so a crawler costs nothing
});

test('a copy is erased when it is left alone, when the visitor starts over, and to make room', async (t) => {
  const { visitor, copies, clock, dir } = await setup(t, { max: 2 }), a = visitor(), b = visitor(), c = visitor();
  await a.begin();
  await a('POST', `${O}/tickets`, { title: 'gone soon' });
  assert.equal((await a('POST', '/demo/reset')).code, 201);
  assert.equal((await a('GET', '/me')).code, 401);
  await a('POST', '/auth/dev', { try: 'owner' });
  assert.ok(!(await a('GET', `${O}/tickets`)).tickets.some(x => x.title === 'gone soon'));
  await b.begin();
  assert.equal((await c.begin()).code, 503); // full, and nobody is idle
  clock.ahead = 11 * 60e3;
  await b('GET', '/me');
  assert.equal((await c.begin()).code, 201); // the one left alone makes room
  assert.equal((await a('GET', '/config')).cleared, true);
  assert.match((await a('POST', `${O}/tickets`, { title: 'x' })).error, /cleared/);
  clock.ahead = 3 * 60 * 60e3;
  await copies.sweep();
  assert.equal(copies.size(), 0);
  await new Promise(ok => setTimeout(ok, 300));
  assert.ok((await readdir(dir)).length <= 2); // the lobby and a spare; every erased copy took its files with it
});

test('one visitor can not fill the server', async (t) => {
  const { visitor } = await setup(t, { maxWrites: 4, maxUploads: 3000 }), a = visitor();
  await a.begin();
  assert.equal((await a('POST', `${O}/tickets`, { title: 'x', description: 'y'.repeat(4000) })).code, 413);
  await a('POST', `${O}/tickets`, { title: 'x' });
  await a('POST', `${O}/tickets`, { title: 'x' });
  assert.equal((await a('POST', `${O}/tickets`, { title: 'x' })).code, 429);
  assert.equal((await a('GET', '/me')).code, 200); // looking around still works
});
