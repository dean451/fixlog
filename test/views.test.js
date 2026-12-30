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
  const app = await build({ pool, uploadDir: await mkdtemp(join(tmpdir(), 'w-')), ...opts });
  const as = (sid, view) => async (method, url, payload) => {
    const r = await app.inject({ method, url, cookies: { sid, ...(view && { view }) }, payload });
    return { ...(r.headers['content-type']?.includes('json') ? r.json() : {}), code: r.statusCode };
  };
  const sid = async (email) => (await app.inject({ method: 'POST', url: '/auth/dev', payload: { email } })).cookies[0].value;
  return { app, pool, as, sid };
}

test('in resident view a board member gets what an owner gets, and nothing more', async () => {
  const { as, sid } = await setup();
  const id = await sid('ann@x.com'), ann = as(id), resident = as(id, 'resident'), bobId = await sid('bob@x.com'), bob = as(bobId);
  const bobs = (await bob('GET', '/me')).communities[0].lots[0].id;
  const theirs = (await bob('POST', `${O}/tickets`, { title: 'Bob leak' })).receipt.ticket_id, own = (await ann('POST', `${O}/tickets`, { title: 'Ann leak' })).receipt.ticket_id;
  await ann('POST', `/tickets/${own}/messages`, { body: 'secret note', internal: true });
  const violation = (await ann('POST', `${O}/violations`, { lot_id: bobs, title: 'V', description: 'D', fix_by: soon })).id;

  const c = (await resident('GET', '/me')).communities[0];
  assert.deepEqual([c.role, c.can_board], ['owner', true]);
  assert.deepEqual((await ann('GET', '/me')).communities.map(x => [x.role, x.can_board]), [['board', true]]);
  assert.deepEqual((await resident('GET', `${O}/tickets`)).tickets.map(t => t.title), ['Ann leak']);
  assert.equal((await ann('GET', `${O}/tickets`)).tickets.length, 2);
  assert.equal((await resident('GET', `/tickets/${own}`)).messages.length, 0);
  const logged = (await ann('POST', `${O}/tickets`, { title: 'Phoned in', requester_name: 'Pat' })).receipt.ticket_id; // for someone else
  assert.equal((await resident('GET', `/tickets/${logged}`)).code, 404);
  assert.deepEqual((await resident('GET', `${O}/tickets`)).tickets.map(t => t.title), ['Ann leak']);
  assert.deepEqual([(await ann('GET', `/tickets/${logged}`)).ticket].map(t => [t.requester_name, t.requester_contact]), [['Pat', null]]);
  assert.deepEqual((await resident('GET', `${O}/violations`)).violations, []);
  assert.equal((await resident('GET', `${O}/community`)).board, null);
  for (const url of [`/tickets/${theirs}`, `/tickets/${violation}`, `/units/${bobs}/home`]) assert.equal((await resident('GET', url)).code, 404, url);
  for (const [m, url, b] of [['GET', `${O}/units`], ['GET', `${O}/audit`], ['POST', `${O}/announcements`, { title: 'x', body: 'y' }], ['PUT', `${O}/board`, { emails: ['z@x.com'] }], ['PATCH', `/units/${bobs}`, { owners: [] }], ['POST', `${O}/meetings`, { title: 'M' }]]) assert.equal((await resident(m, url, b)).code, 403, url);
});

test('the view cookie can never add access', async () => {
  const { as, sid } = await setup();
  await sid('ann@x.com');
  const bobId = await sid('bob@x.com');
  for (const view of ['board', 'resident', 'admin']) {
    const bob = as(bobId, view), c = (await bob('GET', '/me')).communities[0];
    assert.deepEqual([c.role, c.can_board], ['owner', false]);
    assert.equal((await bob('GET', `${O}/audit`)).code, 403);
  }
});

test('Google sign-in matches people by verified email and refuses the rest', async () => {
  const people = { ok: { email: 'Ann@X.com', email_verified: true, name: 'Ann' }, unverified: { email: 'ann@x.com', email_verified: false }, none: {} };
  const { app, pool } = await setup({ googleClientId: 'id', demo: false, verifyGoogle: async (t) => { if (!people[t]) throw new Error('bad signature'); return people[t]; } });
  await pool.query("INSERT INTO org_board (org_id,email) VALUES ('hoa1','ann@x.com')");
  const go = (credential) => app.inject({ method: 'POST', url: '/auth/google', payload: { credential } });
  assert.deepEqual([(await go('forged')).statusCode, (await go('unverified')).statusCode, (await go('none')).statusCode, (await go(5)).statusCode], [401, 403, 403, 400]);
  const r = await go('ok');
  const me = (await app.inject({ url: '/me', cookies: { sid: r.cookies[0].value } })).json();
  assert.deepEqual([me.user.email, me.communities.map(c => c.role)], ['ann@x.com', ['board']]);
  assert.equal((await app.inject({ method: 'POST', url: '/auth/dev', payload: { email: 'ann@x.com' } })).statusCode, 404);
  assert.equal((await app.inject({ url: '/' })).headers['cross-origin-opener-policy'], 'same-origin-allow-popups'); // Google's popup needs it
});

test('the sign-in cookie only travels over https in production', async () => {
  const sign = async (opts) => {
    const { app } = await setup({ googleClientId: 'id', verifyGoogle: async () => ({ email: 'ann@x.com', email_verified: true }), ...opts });
    return (await app.inject({ method: 'POST', url: '/auth/google', payload: { credential: 'ok' } })).cookies.find(c => c.name === 'sid');
  };
  const was = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    const c = await sign();
    assert.deepEqual([c.secure, c.httpOnly, c.sameSite], [true, true, 'Lax']);
    delete process.env.NODE_ENV;
    assert.equal((await sign()).secure, undefined); // plain http on your own computer still works
  } finally { if (was === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = was; }
});
