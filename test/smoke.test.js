import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newDb } from 'pg-mem';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, schemaSql } from '../src/app.js';

async function setup() {
  const { Pool } = newDb().adapters.createPg();
  const pool = new Pool();
  await pool.query(schemaSql);
  await pool.query("INSERT INTO orgs (id,name,kind,sla_hours) VALUES ('hoa1','Test HOA','hoa',48)");
  const app = await build({ pool, uploadDir: await mkdtemp(join(tmpdir(), 'up-')) });
  await pool.query("INSERT INTO lots (id,org_id,address) VALUES ('l1','hoa1','Unit 1'),('l2','hoa1','Unit 2'),('l3','hoa1','Unit 3')");
  // Sign-in order matters: the first user is the board, and each user gets the next free lot.
  const as = async (email) => {
    const r = await app.inject({ method: 'POST', url: '/auth/dev', payload: { email } });
    const cookies = { sid: r.cookies[0].value };
    return (opts) => app.inject({ ...opts, cookies });
  };
  return { app, pool, as };
}

function multipartBody(filename, content) {
  const boundary = 'xBOUNDARYx';
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/jpeg\r\n\r\n`),
    content,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

test('ticket lifecycle: create, upload photo, track, escalate', async () => {
  const { app, as } = await setup();
  const board = await as('board@x.com');

  const created = await board({ method: 'POST', url: '/orgs/hoa1/tickets', payload: { title: 'Broken hose bib', requester_name: 'Dean' } });
  assert.equal(created.statusCode, 201);
  const id = created.json().receipt.ticket_id;

  const { body, headers } = multipartBody('hosebib.jpg', Buffer.alloc(2 * 1024 * 1024, 7));
  const up = await board({ method: 'POST', url: `/tickets/${id}/attachments`, payload: body, headers });
  assert.equal(up.statusCode, 201);
  assert.equal(up.json().receipt.received[0].size, 2 * 1024 * 1024);
  assert.equal(up.json().receipt.received[0].sha256.length, 64);

  const patched = await board({ method: 'PATCH', url: `/tickets/${id}`, payload: { status: 'acknowledged', owner: 'Manager' } });
  assert.equal(patched.json().status, 'acknowledged');

  const view = (await board({ url: `/tickets/${id}` })).json();
  assert.equal(view.attachments.length, 1);
  assert.deepEqual(view.timeline.map(e => e.type), ['created', 'attachments_added', 'status_changed', 'owner_assigned']);

  // An unacknowledged ticket past its SLA gets escalated exactly once.
  const t2 = (await board({ method: 'POST', url: '/orgs/hoa1/tickets', payload: { title: 'Leaking gate' } })).json().receipt.ticket_id;
  const later = new Date(Date.now() + 49 * 3600 * 1000);
  assert.deepEqual(await app.escalate(later), [t2]);
  assert.deepEqual(await app.escalate(later), []);
});

test('rejects bad input and missing records', async () => {
  const { as } = await setup();
  const board = await as('board@x.com');
  assert.equal((await board({ method: 'POST', url: '/orgs/nope/tickets', payload: { title: 'x' } })).statusCode, 404);
  assert.equal((await board({ method: 'POST', url: '/orgs/hoa1/tickets', payload: {} })).statusCode, 400);
  assert.equal((await board({ method: 'POST', url: '/orgs/hoa1/tickets', payload: { title: '  ' } })).statusCode, 400);
  assert.equal((await board({ method: 'POST', url: '/orgs/hoa1/tickets', payload: { title: 'x', category: 'Nope' } })).statusCode, 400);
  assert.equal((await board({ url: '/tickets/missing' })).statusCode, 404);
});

test('requests are private to the person who filed them and the board', async () => {
  const { app, as } = await setup();
  const board = await as('board@x.com'), ann = await as('ann@x.com'), bob = await as('bob@x.com'); // lots l1, l2, l3
  const list = '/orgs/hoa1/tickets';
  const file = (who, payload) => who({ method: 'POST', url: list, payload });

  const made = await file(ann, { title: 'Hose bib', category: 'Plumbing', lot_id: 'l2', requester_name: 'Someone else', channel: 'sms' });
  assert.equal(made.statusCode, 201);
  const url = `/tickets/${made.json().receipt.ticket_id}`;
  const t = (await ann({ url })).json().ticket;
  assert.deepEqual([t.category, t.lot_address, t.requester_contact, t.requester_name, t.channel], ['Plumbing', 'Unit 2', 'ann@x.com', 'ann@x.com', 'web']);

  assert.equal((await file(ann, { title: 'x', lot_id: 'l3' })).statusCode, 403); // Bob's lot
  assert.equal((await file(board, { title: 'Called in', lot_id: 'l3', channel: 'voicemail', requester_name: 'Bob' })).statusCode, 201);
  assert.equal((await file(bob, { title: 'Gate', lot_id: null })).statusCode, 201); // common area

  const { body, headers } = multipartBody('a.jpg', Buffer.from('x'));
  const upload = { method: 'POST', url: `${url}/attachments`, payload: body, headers };
  const patch = { method: 'PATCH', url, payload: { status: 'done' } };
  for (const req of [{ url: list }, { method: 'POST', url: list, payload: { title: 'x' } }, { url }, upload, patch]) {
    assert.equal((await app.inject(req)).statusCode, 401, `signed out: ${req.method ?? 'GET'} ${req.url}`);
  }
  for (const req of [{ url }, upload, patch]) assert.equal((await bob(req)).statusCode, 404);
  assert.equal((await ann(patch)).statusCode, 403);
  assert.equal((await ann(upload)).statusCode, 201);
  assert.equal((await board(patch)).statusCode, 200);

  const titles = async (who, q = '') => (await who({ url: list + q })).json().tickets.map(x => x.title).sort();
  assert.deepEqual(await titles(ann), ['Hose bib']);
  assert.deepEqual(await titles(bob), ['Gate']);
  assert.deepEqual(await titles(board), ['Called in', 'Gate', 'Hose bib']);
  assert.deepEqual(await titles(board, '?mine=1'), ['Called in']);
  assert.deepEqual(await titles(board, '?status=done'), ['Hose bib']);
});
