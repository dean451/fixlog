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
async function setup({ units = 20, mail } = {}) {
  const pool = await freshPool();
  await pool.query(schemaSql);
  await seed(pool, units);
  const app = await build({ pool, uploadDir: await mkdtemp(join(tmpdir(), 'b-')), mail });
  const call = (cookies) => async (method, url, payload) => { const r = await app.inject({ method, url, payload, cookies }); return { code: r.statusCode, ...(r.headers['content-type']?.includes('json') ? r.json() : { body: r.body }) }; };
  const as = async (who) => call({ sid: (await app.inject({ method: 'POST', url: '/auth/dev', payload: typeof who === 'string' ? { email: who } : who })).cookies[0].value });
  return { app, pool, as, anyone: call() };
}
const ASK = { contractors: ['Acme', 'Best'], scope: 'Fix the pipe behind the wall', place: 'Building 2', due_on: day(5) };

test('a contractor sees the job, sends a price, is chosen, and books the visit, with only a link', async () => {
  const { as, anyone, app } = await setup(), board = await as('board@x.com'), ann = await as('ann@x.com');
  const t = (await ann('POST', `${O}/tickets`, { title: 'SECRET leak in my kitchen', description: 'PRIVATE', lot_id: (await ann('GET', '/me')).communities[0].lots[0].id })).receipt.ticket_id;
  const cookies = { sid: (await app.inject({ method: 'POST', url: '/auth/dev', payload: { email: 'ann@x.com' } })).cookies[0].value };
  const upload = async (name) => (await app.inject({ method: 'POST', url: `/tickets/${t}/attachments`, cookies, headers: { 'content-type': 'multipart/form-data; boundary=x' }, payload: `--x\r\ncontent-disposition: form-data; name="f"; filename="${name}"\r\ncontent-type: image/png\r\n\r\n${name}\r\n--x--\r\n` })).json().receipt.received[0].id;
  const shared = await upload('pipe.png'), kept = await upload('myface.png');

  for (const [change, why] of [[{ contractors: [] }, 'nobody'], [{ scope: ' ' }, 'no scope'], [{ due_on: day(-1) }, 'past'], [{ photos: ['nope'] }, 'not a photo here']]) assert.equal((await board('POST', `/tickets/${t}/bids`, { ...ASK, ...change })).code, 400, why);
  assert.equal((await ann('POST', `/tickets/${t}/bids`, ASK)).code, 404);
  assert.equal((await board('POST', `/tickets/${t}/bids`, { ...ASK, photos: [shared] })).sent.length, 2);
  assert.equal((await board('POST', `/tickets/${t}/bids`, ASK)).code, 409); // asked already
  const bids = async () => (await board('GET', `/tickets/${t}`)).repair.bids, [acme, best] = await bids();
  assert.deepEqual([acme.state, acme.opened], ['asked', false]);
  assert.ok(!JSON.stringify(await ann('GET', `/tickets/${t}`)).includes(acme.token));

  const seen = await anyone('GET', `/bids/${acme.token}`);
  assert.deepEqual([seen.state, seen.scope, seen.place, seen.photos.map(p => p.id)], ['asked', ASK.scope, 'Building 2', [shared]]);
  assert.ok(!/SECRET|PRIVATE|ann@|Unit 1|Best/.test(JSON.stringify(seen)));
  assert.equal((await anyone('GET', `/bids/${acme.token}/photos/${shared}`)).code, 200);
  assert.equal((await anyone('GET', `/bids/${acme.token}/photos/${kept}`)).code, 404);
  assert.equal((await anyone('GET', `/bids/${acme.token}x`)).code, 404);
  assert.equal((await bids())[0].opened, true);

  const price = (bid, amount) => anyone('POST', `/bids/${bid.token}/price`, { amount, summary: 'Replace the pipe', start_on: day(2) });
  assert.equal((await anyone('POST', `/bids/${acme.token}/visit`, { on: day(2) })).code, 409); // not chosen
  assert.equal((await price(acme, -5)).code, 400);
  assert.equal((await price(acme, 300)).code, 200);
  assert.equal((await price(acme, 420)).code, 200); // changed their mind: one price stands
  assert.equal((await anyone('POST', `/bids/${best.token}/decline`, { reason: 'Booked up' })).code, 200);
  const { jobs } = (await board('GET', `/tickets/${t}`)).repair;
  assert.deepEqual(jobs.map(j => [j.contractor, j.amount_cents]), [['Acme', 42000]]);
  assert.deepEqual((await bids()).map(b => [b.state, b.decline_reason]), [['priced', null], ['declined', 'Booked up']]);

  assert.equal((await board('POST', `/quotes/${jobs[0].id}/approve`, {})).approved, true);
  assert.equal((await price(acme, 900)).code, 409); // the price can't move once it is approved
  assert.equal((await anyone('GET', `/bids/${best.token}`)).state, 'closed');
  assert.equal((await anyone('POST', `/bids/${acme.token}/visit`, { on: day(-1) })).code, 400);
  assert.equal((await anyone('POST', `/bids/${acme.token}/visit`, { on: day(2), window: '9 to 11' })).code, 200);
  const after = await ann('GET', `/tickets/${t}`);
  assert.deepEqual([after.ticket.status, after.repair.jobs[0].visit_on], ['scheduled', day(2)]);
  assert.equal((await board('POST', `/jobs/${jobs[0].id}/finish`, { cost: 420, fixed: true })).code, 200);
  assert.equal((await anyone('GET', `/bids/${acme.token}`)).state, 'finished');
});

test('a withdrawn link stops working, and only its own board can withdraw it', async () => {
  const { as, anyone } = await setup(), board = await as('board@x.com'), ann = await as('ann@x.com');
  const t = (await ann('POST', `${O}/tickets`, { title: 'Leak' })).receipt.ticket_id;
  await board('POST', `/tickets/${t}/bids`, ASK);
  const [b] = (await board('GET', `/tickets/${t}`)).repair.bids;
  for (const who of [ann, anyone]) assert.ok([401, 404].includes((await who('DELETE', `/bids/${b.id}`)).code));
  assert.equal((await board('DELETE', `/bids/${b.id}`)).code, 200);
  assert.equal((await anyone('GET', `/bids/${b.token}`)).code, 404);
  assert.equal((await board('POST', `/tickets/${t}/bids`, ASK)).sent.length, 1); // can be asked again
});

test('contractors with an address on file are emailed their own link', async () => {
  const sent = [], { as } = await setup({ mail: { site: 'https://fix.test', send: async (to, subject, text) => { sent.push({ to, subject, text }); } } }), board = await as('board@x.com');
  await board('POST', `${O}/contractors`, { name: 'Acme', email: 'acme@x.com' });
  const t = (await board('POST', `${O}/tickets`, { title: 'SECRET leak' })).receipt.ticket_id;
  assert.deepEqual((await board('POST', `/tickets/${t}/bids`, ASK)).sent, [{ contractor: 'Acme', emailed: true }, { contractor: 'Best', emailed: false }]);
  assert.deepEqual(sent.map(m => m.to), ['acme@x.com']);
  assert.match(sent[0].text, /https:\/\/fix\.test\/#\/bid\/[\w-]{32}\n/);
  assert.doesNotMatch(sent[0].text + sent[0].subject, /SECRET/);
});

test('a report that can not wait is due in an hour, and a question never is', async () => {
  const { as } = await setup(), board = await as('board@x.com'), ann = await as('ann@x.com');
  const hours = (r) => Math.round((new Date(r.receipt.respond_by) - Date.now()) / 36e5);
  assert.equal(hours(await ann('POST', `${O}/tickets`, { title: 'Water pouring in', urgent: true })), 1);
  assert.equal(hours(await ann('POST', `${O}/tickets`, { title: 'Dirty wall' })), 48);
  assert.equal(hours(await ann('POST', `${O}/tickets`, { title: 'When is the pool open?', category: 'Something else', urgent: true })), 48);
  assert.equal((await board('GET', `${O}/tickets`)).tickets.filter(t => t.urgent).length, 1);
});

test('the demo: every person can sign in, and the contractor link follows the story', async () => {
  const { app, as, anyone } = await setup({ units: 40 }), role = async (who) => (await (await as({ try: who }))('GET', '/me')).communities.map(c => [c.name, c.role]);
  assert.deepEqual(await role('owner'), [['Cedar Bend Condos', 'owner']]);
  assert.deepEqual(await role('renter'), [['Cedar Bend Condos', 'resident']]);
  assert.deepEqual(await role('board'), [['Cedar Bend Condos', 'board']]);
  assert.equal((await anyone('GET', '/config')).bid.state, 'asked');
  const maya = await as({ try: 'owner' }), sam = await as({ try: 'board' });
  const t = (await maya('POST', `${O}/tickets`, { title: 'Leak', urgent: true })).receipt.ticket_id;
  await sam('POST', `/tickets/${t}/bids`, ASK);
  const { bid } = await anyone('GET', '/config');
  assert.equal(bid.ticket_id, t);
  await anyone('POST', `/bids/${bid.token}/price`, { amount: 420, summary: 'Fix it' });
  await sam('POST', `/quotes/${(await sam('GET', `/tickets/${t}`)).repair.jobs[0].id}/approve`, {}); // within what one member may approve
  assert.deepEqual((await anyone('GET', '/config')).bid, { ...bid, state: 'won' });
  const real = await build({ pool: (await setup()).pool, uploadDir: await mkdtemp(join(tmpdir(), 'b-')), demo: false });
  assert.equal((await real.inject('/config')).json().bid, undefined); // never outside the demo
  await app.close();
});
