import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshPool } from '../scripts/pool-for-tests.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, schemaSql } from '../src/app.js';
import { mailSettings } from '../src/mail.js';
import { seed } from '../src/seed.js';

const DAY = 864e5, O = '/orgs/hoa1';
async function setup(on = true) {
  const pool = await freshPool(), sent = [], state = { fail: false };
  await pool.query(schemaSql);
  await seed(pool, 4);
  const mail = on ? { site: 'https://fix.test', send: async (to, subject, text) => { if (state.fail) throw new Error('mail is down'); sent.push({ to, subject, text }); } } : null;
  const app = await build({ pool, mail, uploadDir: await mkdtemp(join(tmpdir(), 'm-')) });
  const as = async (email) => {
    const cookies = { sid: (await app.inject({ method: 'POST', url: '/auth/dev', payload: { email } })).cookies[0].value };
    return async (method, url, payload) => { const r = await app.inject({ method, url, payload, cookies }); return { ...r.json(), code: r.statusCode }; };
  };
  const board = await as('board@x.com'), ann = await as('ann@x.com');
  await as('bob@x.com');
  const file = async (who = ann, extra = {}) => (await who('POST', `${O}/tickets`, { title: 'Fence is down', ...extra })).receipt.ticket_id;
  // Sends what is waiting, and returns it as "address: subject".
  const post = async (at) => { sent.length = 0; await app.sendAlerts(at); return sent.map(m => `${m.to}: ${m.subject}`).sort(); };
  return { app, pool, sent, state, as, board, ann, file, post };
}

test('each side hears about the other, and nobody about themselves', async () => {
  const { app, sent, board, ann, file, post } = await setup();
  const id = await file(), url = `/tickets/${id}`;
  assert.deepEqual(await post(), ['board@x.com: New request: Fence is down']);
  assert.match(sent[0].text, new RegExp(`https://fix.test/#/request/${id}\n`));
  assert.deepEqual(await post(), []); // once only

  await board('POST', `${url}/messages`, { body: 'Private: call Joe', internal: true });
  assert.deepEqual(await post(), []);
  await board('POST', `${url}/messages`, { body: 'Coming Tuesday' });
  assert.deepEqual(await post(), ['ann@x.com: The board replied: Fence is down']);
  assert.doesNotMatch(sent[0].text, /Tuesday/); // the message itself stays in Fixlog
  await ann('POST', `${url}/messages`, { body: 'Thanks' });
  assert.deepEqual(await post(), ['board@x.com: New message: Fence is down']);
  await board('PATCH', url, { status: 'done' });
  assert.match((await post())[0], /^ann@x.com: Marked done .*reopen/);
  await ann('POST', `${url}/reopen`, { reason: 'Fell again' });
  assert.deepEqual(await post(), ['board@x.com: Reopened: Fence is down']);
  await board('POST', `${url}/messages`, { body: 'On it' });
  await post();
  await app.escalate(new Date(Date.now() + 16 * DAY));
  assert.deepEqual(await post(), ['board@x.com: Overdue, not finished on time: Fence is down']);

  await file(board, { requester_name: 'Pat', requester_contact: 'pat@x.com' }); // the board member who logged it, and only them
  assert.deepEqual(await post(), []);
});

test('several updates make one email, and a title cannot break the subject line', async () => {
  const { sent, file, post } = await setup();
  await file(); await file(undefined, { title: 'Gate\r\nBcc: all@x.com' });
  assert.deepEqual(await post(), ['board@x.com: 2 updates from Demo HOA']);
  assert.match(sent[0].text, /New request: Gate Bcc: all@x.com\n/);
  await file(undefined, { title: 'Gate\r\nBcc: all@x.com' });
  assert.deepEqual(await post(), ['board@x.com: New request: Gate Bcc: all@x.com']);
});

test('a mail outage delays alerts, never blocks a request, and ends after three days', async () => {
  const { pool, state, file, post } = await setup();
  state.fail = true;
  assert.ok(await file());
  const at = (min) => new Date(Date.now() + min * 6e4);
  assert.deepEqual(await post(), []);
  state.fail = false;
  assert.deepEqual(await post(), []); // waits a little before trying again
  assert.deepEqual(await post(at(2)), ['board@x.com: New request: Fence is down']);

  await file();
  assert.deepEqual(await post(at(4 * 24 * 60)), []);
  assert.equal((await pool.query('SELECT id FROM mail_queue')).rows.length, 0);
});

test('email stops for people who turn it off, leave, or never signed in', async () => {
  const { pool, as, board, ann, file, post } = await setup();
  await pool.query("INSERT INTO org_board (org_id,email) VALUES ('hoa1','stranger@x.com'),('hoa1','carl@x.com')");
  const carl = await as('carl@x.com');
  await file();
  assert.deepEqual(await post(), ['board@x.com: New request: Fence is down', 'carl@x.com: New request: Fence is down']);

  assert.deepEqual(await board('GET', '/alerts'), { code: 200, available: true, on: true, news: true, email: 'board@x.com' });
  assert.equal((await board('PUT', '/alerts', { on: 'no' })).code, 400);
  for (let i = 0; i < 2; i++) assert.equal((await board('PUT', '/alerts', { on: false })).on, false);
  await file();
  await pool.query("DELETE FROM org_board WHERE email='carl@x.com'"); // after it was queued
  assert.deepEqual(await post(), []);
  await board('PUT', '/alerts', { on: true });
  assert.equal((await carl('GET', '/alerts')).on, true);

  const id = await file();
  await post();
  await board('PATCH', `/tickets/${id}`, { status: 'scheduled' });
  await pool.query("DELETE FROM lot_owners WHERE email='ann@x.com'"); // sold the unit
  assert.deepEqual(await post(), []);
});

test('violations are never emailed, and nothing is queued while email is off', async () => {
  const { pool, board, post } = await setup();
  const lot = (await board('GET', `${O}/units`)).units[1].id, soon = new Date(Date.now() + 9 * DAY).toISOString().slice(0, 10);
  const { id } = await board('POST', `${O}/violations`, { lot_id: lot, title: 'V', description: 'D', fix_by: soon });
  await board('POST', `/tickets/${id}/messages`, { body: 'Please fix' });
  assert.deepEqual(await post(), []);
  assert.equal((await pool.query('SELECT id FROM mail_queue')).rows.length, 0);

  const off = await setup(false);
  await off.file();
  assert.equal((await off.pool.query('SELECT id FROM mail_queue')).rows.length, 0);
  assert.equal((await off.ann('GET', '/alerts')).available, false);
  assert.equal((await off.app.inject({ url: '/alerts' })).statusCode, 401);
});

test('half-finished email settings are refused with a reason', () => {
  const ok = { SMTP_URL: 'smtps://a:b@smtp.x.com', MAIL_FROM: 'F <f@x.com>', SITE_URL: 'https://f.x.com/' };
  assert.equal(mailSettings({}), null);
  assert.equal(mailSettings({ SITE_URL: 'https://f.x.com' }), null);
  assert.equal(mailSettings(ok).site, 'https://f.x.com');
  assert.throws(() => mailSettings({ ...ok, SITE_URL: '' }), /SITE_URL/);
  assert.throws(() => mailSettings({ ...ok, SMTP_URL: 'smtp.x.com' }), /full addresses/);
  assert.throws(() => mailSettings({ ...ok, SMTP_URL: 'https://smtp.x.com' }), /smtps/);
});

test('an announcement can be emailed to everyone, and nobody has to ask to be on the list', async () => {
  const { app, pool, sent, state, as, board, ann, post } = await setup();
  const [unit] = (await board('GET', `${O}/units`)).units;
  await pool.query("INSERT INTO lot_owners (lot_id,email) VALUES ($1,'new@x.com')", [unit.id]);
  await as('stranger@x.com');
  await pool.query("DELETE FROM lot_owners WHERE email='stranger@x.com'"); // signed in, but not part of this community
  let list = await board('GET', `${O}/mailing-list`);
  assert.ok(list.available && list.to.includes('ann@x.com') && list.to.includes('board@x.com'));
  assert.ok(list.waiting.includes('new@x.com') && !JSON.stringify(list).includes('stranger'));
  assert.equal((await ann('GET', `${O}/mailing-list`)).code, 403);
  assert.equal((await ann('POST', `${O}/announcements`, { title: 'x', body: 'y', email: true })).code, 403);

  await board('POST', `${O}/announcements`, { title: 'Quiet', body: 'Not emailed' });
  assert.deepEqual(await post(), []);
  await as('new@x.com'); // signing in is all it takes
  const r = await board('POST', `${O}/announcements`, { title: 'Water off\r\nBcc: evil@x.com', body: 'From 9 to 12.', email: true });
  list = await board('GET', `${O}/mailing-list`);
  assert.equal(r.emailed, list.to.length);
  const got = await post();
  assert.equal(got.length, list.to.length);
  assert.ok(got.includes('new@x.com: Demo HOA: Water off Bcc: evil@x.com'));
  assert.ok(sent.every(m => typeof m.to === 'string' && m.text.includes('From 9 to 12.') && !list.to.some(e => e !== m.to && m.text.includes(e))));
  assert.deepEqual(await post(), []);
  assert.equal((await board('GET', `${O}/announcements`)).announcements[0].emailed_to, r.emailed);
  assert.equal('emailed_to' in (await ann('GET', `${O}/announcements`)).announcements[0], false);

  // Turning announcements off leaves request alerts on. One taken down before it goes out is not sent.
  assert.equal((await ann('PUT', '/alerts', { news: false })).code, 200);
  const { on, news } = await ann('GET', '/alerts');
  assert.deepEqual([on, news], [true, false]);
  const two = await board('POST', `${O}/announcements`, { title: 'Two', body: 'b', email: true });
  assert.ok(!(await post()).some(x => x.startsWith('ann@')));
  const three = await board('POST', `${O}/announcements`, { title: 'Three', body: 'b', email: true });
  await pool.query('UPDATE announcements SET removed=true WHERE id=$1', [three.id]);
  assert.deepEqual(await post(), []);
  state.fail = true;
  await board('POST', `${O}/announcements`, { title: 'Four', body: 'b', email: true });
  assert.deepEqual(await post(), []);
  state.fail = false;
  assert.equal((await post(new Date(Date.now() + 5 * 6e4))).length, two.emailed); // tried again
});

test('emailing everyone is refused while email is not set up', async () => {
  const { board } = await setup(false);
  assert.equal((await board('GET', `${O}/mailing-list`)).available, false);
  assert.equal((await board('POST', `${O}/announcements`, { title: 'x', body: 'y', email: true })).code, 409);
  assert.ok(!(await board('GET', `${O}/announcements`)).announcements.some(a => a.title === 'x'));
});

test('people who rent get the news, and their owner hears when something is wrong at home', async () => {
  const { sent, as, board, ann, post } = await setup();
  const unit = (await ann('GET', '/me')).communities[0].lots[0].id;
  await ann('PUT', `/units/${unit}/occupancy`, { occupancy: 'rented', occupants: [{ name: 'Rita', email: 'rita@x.com', starts: '2026-01-01' }] });
  const rita = await as('rita@x.com');
  await post();
  const id = (await rita('POST', `${O}/tickets`, { title: 'Kitchen leak', lot_id: unit })).receipt.ticket_id;
  assert.deepEqual(await post(), ['ann@x.com: Reported by the person living in your unit: Kitchen leak', 'board@x.com: New request: Kitchen leak']);
  await rita('POST', `${O}/tickets`, { title: 'Trash by the gate' });
  assert.deepEqual(await post(), ['board@x.com: New request: Trash by the gate']); // shared areas are between them and the board
  await board('POST', `/tickets/${id}/messages`, { body: 'Coming Tuesday' });
  assert.deepEqual(await post(), ['rita@x.com: The board replied: Kitchen leak']);
  await board('POST', `${O}/announcements`, { title: 'Water off', body: 'Tuesday', email: true });
  assert.ok((await post()).some(m => m.startsWith('rita@x.com:')));
  await ann('PUT', `/units/${unit}/occupancy`, { occupancy: 'owner' });
  await board('POST', `${O}/announcements`, { title: 'Water on', body: 'Fixed', email: true });
  assert.ok(!(await post()).some(m => m.startsWith('rita@x.com:'))); // moved out
});
