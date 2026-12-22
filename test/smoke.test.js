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
  return { app, pool };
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
  const { app, pool } = await setup();

  const created = await app.inject({ method: 'POST', url: '/orgs/hoa1/tickets', payload: { title: 'Broken hose bib', requester_name: 'Dean' } });
  assert.equal(created.statusCode, 201);
  const id = created.json().receipt.ticket_id;

  const { body, headers } = multipartBody('hosebib.jpg', Buffer.alloc(2 * 1024 * 1024, 7));
  const up = await app.inject({ method: 'POST', url: `/tickets/${id}/attachments`, payload: body, headers });
  assert.equal(up.statusCode, 201);
  assert.equal(up.json().receipt.received[0].size, 2 * 1024 * 1024);
  assert.equal(up.json().receipt.received[0].sha256.length, 64);

  const patched = await app.inject({ method: 'PATCH', url: `/tickets/${id}`, payload: { status: 'acknowledged', owner: 'Manager' } });
  assert.equal(patched.json().status, 'acknowledged');

  const view = (await app.inject({ url: `/tickets/${id}` })).json();
  assert.equal(view.attachments.length, 1);
  assert.deepEqual(view.timeline.map(e => e.type), ['created', 'attachments_added', 'status_changed', 'owner_assigned']);

  // An unacknowledged ticket past its SLA gets escalated exactly once.
  const t2 = (await app.inject({ method: 'POST', url: '/orgs/hoa1/tickets', payload: { title: 'Leaking gate' } })).json().receipt.ticket_id;
  const later = new Date(Date.now() + 49 * 3600 * 1000);
  assert.deepEqual(await app.escalate(later), [t2]);
  assert.deepEqual(await app.escalate(later), []);
});

test('rejects bad input and missing records', async () => {
  const { app } = await setup();
  assert.equal((await app.inject({ method: 'POST', url: '/orgs/nope/tickets', payload: { title: 'x' } })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: '/orgs/hoa1/tickets', payload: {} })).statusCode, 400);
  assert.equal((await app.inject({ url: '/tickets/missing' })).statusCode, 404);
});
