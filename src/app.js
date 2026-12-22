import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const schemaSql = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

const STATUSES = ['submitted', 'acknowledged', 'scheduled', 'done'];
const MAX_FILE = 25 * 1024 * 1024;

import { registerGov } from './gov.js';

export async function build({ pool, uploadDir = './uploads', logger = false, secret = 'dev-secret-change-me', googleClientId }) {
  const app = Fastify({ logger });
  await app.register(multipart, { limits: { fileSize: MAX_FILE, files: 10 } });
  await mkdir(uploadDir, { recursive: true });

  const log = (ticketId, type, detail) =>
    pool.query('INSERT INTO events (ticket_id, type, detail) VALUES ($1,$2,$3)', [ticketId, type, detail ?? null]);

  // Create a ticket. Returns a receipt the requester can keep.
  app.post('/orgs/:orgId/tickets', {
    schema: {
      body: {
        type: 'object',
        required: ['title'],
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 200 },
          description: { type: 'string', maxLength: 5000 },
          requester_name: { type: 'string', maxLength: 200 },
          requester_contact: { type: 'string', maxLength: 200 },
          channel: { type: 'string', enum: ['web', 'sms', 'voicemail', 'email'] },
        },
      },
    },
  }, async (req, reply) => {
    const { rows } = await pool.query('SELECT * FROM orgs WHERE id=$1', [req.params.orgId]);
    if (!rows.length) return reply.code(404).send({ error: 'org not found' });
    const org = rows[0];
    const id = randomUUID();
    const b = req.body;
    const due = new Date(Date.now() + org.sla_hours * 3600 * 1000);
    await pool.query(
      `INSERT INTO tickets (id, org_id, title, description, requester_name, requester_contact, channel, due_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, org.id, b.title, b.description ?? null, b.requester_name ?? null,
       b.requester_contact ?? null, b.channel ?? 'web', due.toISOString()]);
    await log(id, 'created', `via ${b.channel ?? 'web'}`);
    return reply.code(201).send({ receipt: { ticket_id: id, status: 'submitted', respond_by: due.toISOString(), attachments: 0 } });
  });

  // Upload photos/video. The receipt lists each file with a checksum as proof of arrival.
  app.post('/tickets/:id/attachments', async (req, reply) => {
    const t = await pool.query('SELECT id FROM tickets WHERE id=$1', [req.params.id]);
    if (!t.rows.length) return reply.code(404).send({ error: 'ticket not found' });
    const saved = [];
    try {
      for await (const part of req.files()) {
        const buf = await part.toBuffer();
        if (part.file.truncated) return reply.code(413).send({ error: `${part.filename} exceeds ${MAX_FILE} bytes` });
        const id = randomUUID();
        const sha256 = createHash('sha256').update(buf).digest('hex');
        const dir = join(uploadDir, req.params.id);
        await mkdir(dir, { recursive: true });
        const path = join(dir, id);
        await writeFile(path, buf);
        await pool.query(
          'INSERT INTO attachments (id, ticket_id, filename, mime, size, sha256, path) VALUES ($1,$2,$3,$4,$5,$6,$7)',
          [id, req.params.id, part.filename, part.mimetype, buf.length, sha256, path]);
        saved.push({ id, filename: part.filename, size: buf.length, sha256 });
      }
    } catch (e) {
      if (e.code === 'FST_REQ_FILE_TOO_LARGE') return reply.code(413).send({ error: 'file too large' });
      throw e;
    }
    if (!saved.length) return reply.code(400).send({ error: 'no files received' });
    await log(req.params.id, 'attachments_added', `${saved.length} file(s)`);
    return reply.code(201).send({ receipt: { ticket_id: req.params.id, received: saved } });
  });

  app.get('/tickets/:id', async (req, reply) => {
    const t = await pool.query('SELECT * FROM tickets WHERE id=$1', [req.params.id]);
    if (!t.rows.length) return reply.code(404).send({ error: 'ticket not found' });
    const a = await pool.query('SELECT id, filename, mime, size, sha256, created_at FROM attachments WHERE ticket_id=$1 ORDER BY created_at', [req.params.id]);
    const e = await pool.query('SELECT type, detail, created_at FROM events WHERE ticket_id=$1 ORDER BY id', [req.params.id]);
    return { ticket: t.rows[0], attachments: a.rows, timeline: e.rows };
  });

  app.get('/orgs/:orgId/tickets', async (req) => {
    const { status } = req.query;
    const q = status
      ? ['SELECT * FROM tickets WHERE org_id=$1 AND status=$2 ORDER BY created_at DESC', [req.params.orgId, status]]
      : ['SELECT * FROM tickets WHERE org_id=$1 ORDER BY created_at DESC', [req.params.orgId]];
    return { tickets: (await pool.query(...q)).rows };
  });

  app.patch('/tickets/:id', {
    schema: { body: { type: 'object', properties: { status: { type: 'string', enum: STATUSES }, owner: { type: 'string', maxLength: 200 } } } },
  }, async (req, reply) => {
    const t = await pool.query('SELECT * FROM tickets WHERE id=$1', [req.params.id]);
    if (!t.rows.length) return reply.code(404).send({ error: 'ticket not found' });
    const { status, owner } = req.body;
    if (status && status !== t.rows[0].status) {
      await pool.query('UPDATE tickets SET status=$1 WHERE id=$2', [status, req.params.id]);
      await log(req.params.id, 'status_changed', `${t.rows[0].status} -> ${status}`);
    }
    if (owner !== undefined && owner !== t.rows[0].owner) {
      await pool.query('UPDATE tickets SET owner=$1 WHERE id=$2', [owner, req.params.id]);
      await log(req.params.id, 'owner_assigned', owner);
    }
    return (await pool.query('SELECT * FROM tickets WHERE id=$1', [req.params.id])).rows[0];
  });

  // Escalation sweep: tickets still 'submitted' past their due time get flagged once.
  app.escalate = async (now = new Date()) => {
    const { rows } = await pool.query(
      `SELECT id FROM tickets WHERE status='submitted' AND escalated_at IS NULL AND due_at < $1`, [now.toISOString()]);
    for (const { id } of rows) {
      await pool.query('UPDATE tickets SET escalated_at=$1 WHERE id=$2', [now.toISOString(), id]);
      await log(id, 'escalated', 'no acknowledgment before SLA deadline');
    }
    return rows.map(r => r.id);
  };

  await registerGov(app, { pool, secret, googleClientId });
  return app;
}
