import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, rename, rm } from 'node:fs/promises';
import { createWriteStream, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';

export const schemaSql = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

const STATUSES = ['submitted', 'acknowledged', 'scheduled', 'done'];
// Categories depend on the kind of org, so the ticket engine itself stays generic.
const CATEGORIES = {
  hoa: HOA_TYPES,
  trades: ['Repair', 'Quote', 'Other'],
};
const categoriesFor = (org) => org.categories && org.categories !== JSON.stringify(OLD_TYPES) ? JSON.parse(org.categories) : CATEGORIES[org.kind] ?? ['Other'];
const typesFor = (org) => [...new Set([...categoriesFor(org), 'Other'])]; // owners aren't asked for a type: Fixlog suggests one and the board can change it
// Questions to the board travel the same road as repairs, so they get a receipt, a deadline and a conversation too.
const REPORT = 'Report a rule violation';
const TOPICS = ['Account or balance', 'Documents', 'Rules', REPORT, 'Approval for a change to my home', 'Meetings and voting', 'Feedback', 'Something else'];
const REOPEN_DAYS = 30; // after this, a problem that comes back is a new request
// A finish date covers the whole day, as in homes.js. SLACK keeps it from being missed while it is still that day in the US.
const endOfDay = (d) => new Date(`${new Date(d).toISOString().slice(0, 10)}T23:59:59Z`);
const SLACK = 12 * 36e5;
const MAX_FILE = 200 * 1024 * 1024; // phone videos pass 25 MB within seconds
// Types a browser may show in the page. Everything else is download-only, so an uploaded HTML or SVG file can't run here.
const INLINE = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/heic', 'image/heif', 'video/mp4', 'video/quicktime', 'video/webm']);

import { registerGov } from './gov.js';
import { registerCommunity } from './community.js';
import { registerHomes } from './homes.js';
import { registerOpen } from './open.js';
import { registerMail } from './mail.js';
import { registerIntake, URGENT_HOURS } from './intake.js';
import { registerDues } from './dues.js';
import { registerPay } from './pay.js';
import { registerRepairs } from './repairs.js';
import { registerProblems } from './problems.js';
import { occupancyStore, registerOccupancy, toAnswer, residentLabel } from './occupancy.js';
import { HOA_TYPES, OLD_TYPES, suggestType } from './types.js';

// Fingerprint of the server's code on disk.
function codeVersion(dir) {
  const h = createHash('sha256');
  for (const f of readdirSync(dir).filter(f => /\.(js|sql)$/.test(f)).sort()) h.update(f).update(readFileSync(join(dir, f)));
  return h.digest('hex').slice(0, 12);
}

export async function build({ pool, uploadDir = './uploads', logger = false, secret = 'dev-secret-change-me', googleClientId, maxFile = MAX_FILE, codeDir = import.meta.dirname, openSignup = process.env.OPEN_SIGNUP === '1',
  demo = !googleClientId && process.env.NODE_ENV !== 'production', verifyGoogle, mail = null, pay = null,
  devLogin = !googleClientId && process.env.NODE_ENV !== 'production', // sign-in without a password: only for a computer of your own, or a demo copy that holds nothing real
  secureCookies = process.env.NODE_ENV === 'production' }) { // production is behind https, so the sign-in must never travel without it
  const running = codeVersion(codeDir);
  const app = Fastify({ logger });
  await app.register(multipart, { limits: { fileSize: maxFile, files: 10 } });
  await app.register(cookie, { secret });
  await mkdir(uploadDir, { recursive: true });

  // The page is read from disk on every load, but server code only at startup. After an update without a restart the two
  // stop matching, so the page asks here and warns.
  app.get('/version', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    return { running, restart_needed: codeVersion(codeDir) !== running };
  });

  const rows = async (sql, p = []) => (await pool.query(sql, p)).rows;
  const homes = occupancyStore(pool);
  // What someone is in one community: 'board', 'owner', 'resident' (lives there and owns nothing, so requests, news and
  // rules), 'proxy' (only holds someone's proxy, so meetings and nothing else)
  // or null. There is no role that spans communities: every check has to name the community it is about.
  async function roleIn(u, orgId) {
    if ((await rows('SELECT email FROM org_board WHERE org_id=$1 AND email=$2', [orgId, u.email])).length) return 'board';
    if ((await rows('SELECT l.id FROM lots l JOIN lot_owners o ON o.lot_id=l.id WHERE l.org_id=$1 AND o.email=$2 LIMIT 1', [orgId, u.email])).length) return 'owner';
    if ((await homes.unitsOf(orgId, u.email)).length) return 'resident';
    return await holdsProxy(u, orgId) ? 'proxy' : null;
  }
  async function holdsProxy(u, orgId) {
    const held = await rows('SELECT p.expires_at FROM proxies p JOIN lots l ON l.id=p.lot_id WHERE l.org_id=$1 AND p.proxy_email=$2 AND p.revoked=false', [orgId, u.email]);
    return held.some(p => new Date(p.expires_at) > Date.now());
  }
  const { alert, announce, mailingList } = registerMail(app, { pool, homes, me: (req) => me(req), roleIn, mail });
  // Board members have two jobs, and pick which one they are doing. In resident view the server treats them as an ordinary
  // owner, so they see exactly what their neighbors would. The cookie can only take access away, never add it.
  const asResident = (req, role) => role === 'board' && req.cookies.view === 'resident' ? 'owner' : role;
  // The signed-in user, or null. Given a community, it includes their role there.
  const me = async (req, orgId) => {
    const c = req.cookies.sid && req.unsignCookie(req.cookies.sid);
    const u = c?.valid ? (await rows('SELECT id, email, name FROM users WHERE id=$1', [c.value]))[0] : null;
    if (!u || orgId === undefined) return u;
    const role = asResident(req, await roleIn(u, orgId));
    // An owner may give a proxy to the person who rents from them, who can then act at meetings as well.
    return { ...u, role, ...(role === 'resident' ? { proxy: await holdsProxy(u, orgId) } : {}) };
  };
  // The user, if they have one of these roles in the community. Otherwise it replies and returns null. An outsider gets the
  // same answer as for a community that does not exist. Residents are refused unless a page names them.
  const EVERYONE = ['board', 'owner', 'resident'];
  async function access(req, reply, orgId, roles = ['board', 'owner']) {
    const u = await me(req, orgId);
    if (u?.role && (roles.includes(u.role) || (u.proxy && roles.includes('proxy')))) return u;
    if (!u) reply.code(401).send({ error: 'login required' });
    else if (!u.role) reply.code(404).send({ error: 'community not found' });
    else reply.code(403).send({ error: roles.length === 1 ? 'board only' : 'owners only' });
    return null;
  }
  async function communitiesOf(req, u) {
    const list = [];
    for (const o of await rows('SELECT id, name FROM orgs ORDER BY name')) {
      const role = await roleIn(u, o.id);
      if (!role) continue;
      const lots = [];
      for (const l of await rows('SELECT l.* FROM lots l JOIN lot_owners w ON w.lot_id=l.id WHERE l.org_id=$1 AND w.email=$2 ORDER BY l.address', [o.id, u.email])) lots.push({ id: l.id, address: l.address, to_answer: toAnswer(l, await homes.inUnit(l.id)) });
      list.push({ ...o, role: asResident(req, role), can_board: role === 'board', lots,
        ...(role === 'resident' ? { lives_in: (await homes.unitsOf(o.id, u.email)).map(l => ({ id: l.id, address: l.address })), proxy: await holdsProxy(u, o.id) } : {}) });
    }
    return list;
  }
  // Setting up a community is open in the demo, on a server that has none yet, or when OPEN_SIGNUP=1.
  // demo: throwaway data, whichever way people sign in.
  const canCreate = async () => demo || openSignup || !(await rows('SELECT id FROM orgs LIMIT 1')).length;

  const getOrg = async (id) => (await pool.query('SELECT * FROM orgs WHERE id=$1', [id])).rows[0];
  // Loads a ticket for the person who filed it or a board member. What a resident reports about the home itself is open to
  // its owners too, since it is theirs to look after. A violation is open to the unit's owners instead, unless
  // it dates from before the unit changed hands. Anyone else gets the same 404 as for a missing ticket.
  async function ticketFor(req, reply) {
    if (!(await me(req))) { reply.code(401).send({ error: 'login required' }); return {}; }
    const t = (await pool.query('SELECT t.*, l.address AS lot_address, l.handover_at FROM tickets t LEFT JOIN lots l ON l.id=t.lot_id WHERE t.id=$1', [req.params.id])).rows[0];
    const u = t && await me(req, t.org_id);
    const theirs = async () => (t.kind !== 'violation' && t.user_id === u.id && !t.on_behalf)
      || (t.kind === 'violation' || t.from_resident) && !(t.handover_at && new Date(t.created_at) < new Date(t.handover_at)) && (await rows('SELECT lot_id FROM lot_owners WHERE lot_id=$1 AND email=$2', [t.lot_id, u.email])).length > 0;
    if (!t || !(u.role === 'board' || (u.role && await theirs()))) { reply.code(404).send({ error: 'ticket not found' }); return {}; }
    return { u, t };
  }

  // Requests from before finish dates existed get one too, counted from the day they were filed.
  for (const t of await rows("SELECT t.id, t.created_at, o.fix_days FROM tickets t JOIN orgs o ON o.id=t.org_id WHERE t.kind='request' AND t.status<>'done' AND t.fix_by IS NULL"))
    await pool.query('UPDATE tickets SET fix_by=$1 WHERE id=$2', [endOfDay(+new Date(t.created_at) + t.fix_days * 864e5).toISOString(), t.id]);

  const log = (ticketId, type, detail) =>
    pool.query('INSERT INTO events (ticket_id, type, detail) VALUES ($1,$2,$3)', [ticketId, type, detail ?? null]);

  // Streams uploaded files to disk under a temporary name and records each one only once it is complete, so a dropped
  // connection never leaves half a file behind. existing(sha256) may return a copy that is already there.
  async function saveUploads(req, dir, { existing, record }) {
    await mkdir(dir, { recursive: true });
    const refuse = (statusCode, message) => Object.assign(new Error(message), { statusCode }); // thrown, so cleanup runs before the reply
    const saved = [];
    let tmp, out;
    try {
      for await (const part of req.files()) {
        const id = randomUUID(), path = join(dir, id), sha = createHash('sha256');
        let size = 0;
        tmp = `${path}.part`;
        out = createWriteStream(tmp);
        await pipeline(part.file, async function* (src) {
          for await (const chunk of src) { sha.update(chunk); size += chunk.length; yield chunk; }
        }, out);
        if (part.file.truncated) throw refuse(413, `${part.filename} is too large`);
        if (!size) throw refuse(400, `${part.filename} arrived empty`);
        const sha256 = sha.digest('hex'), same = await existing?.(sha256);
        if (same) { await rm(tmp, { force: true }); saved.push({ ...same, duplicate: true }); continue; }
        await rename(tmp, path);
        await record({ id, filename: part.filename, mime: part.mimetype, size, sha256, path });
        saved.push({ id, filename: part.filename, size, sha256 });
      }
    } catch (e) {
      throw e.code === 'FST_REQ_FILE_TOO_LARGE' ? refuse(413, 'file is too large') : e;
    } finally {
      // Wait for the file to close first: an upload rejected at once may still be opening it, and would recreate it.
      if (out && !out.closed) await new Promise(done => out.destroy().once('close', done));
      if (tmp) await rm(tmp, { force: true }); // already renamed when the upload succeeded
    }
    return saved;
  }
  // Supports Range requests, which iPhones need to play video. A PDF can't be sandboxed or browsers refuse to show it, but
  // it never runs as part of this site.
  function sendStored(reply, path, { filename, mime }) {
    const pdf = mime === 'application/pdf', inline = pdf || INLINE.has(mime);
    reply.header('x-content-type-options', 'nosniff').header('content-security-policy', pdf ? "frame-ancestors 'none'" : "sandbox; default-src 'none'")
      .header('content-disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(filename).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))}`)
      .type(inline ? mime : 'application/octet-stream');
    return reply.sendFile(path, resolve(uploadDir), { contentType: false, cacheControl: false });
  }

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
          category: { type: 'string' },
          client_id: { type: 'string', maxLength: 100 },
          urgent: { type: 'boolean' },
          lot_id: { type: ['string', 'null'] },
          about_lot_id: { type: ['string', 'null'] },
          rule_id: { type: ['string', 'null'] },
          channel: { type: 'string', enum: ['web', 'sms', 'voicemail', 'email'] },
        },
      },
    },
  }, async (req, reply) => {
    const u = await access(req, reply, req.params.orgId, EVERYONE); if (!u) return;
    const org = await getOrg(req.params.orgId);
    if (req.body.client_id) {
      const dup = (await pool.query('SELECT * FROM tickets WHERE client_id=$1 AND user_id=$2', [req.body.client_id, u.id])).rows[0];
      if (dup) return reply.code(200).send({ receipt: { ticket_id: dup.id, status: dup.status, respond_by: new Date(dup.due_at).toISOString(), duplicate: true } });
    }
    const id = randomUUID();
    const b = { ...req.body, title: req.body.title.trim() };
    if (!b.title) return reply.code(400).send({ error: 'title is required' });
    const category = b.category ?? suggestType(b.title, categoriesFor(org));
    if (b.category !== undefined && ![...categoriesFor(org), ...TOPICS].includes(category)) return reply.code(400).send({ error: 'unknown category' });
    const board = u.role === 'board';
    if (b.lot_id) {
      const lot = (await pool.query('SELECT * FROM lots WHERE id=$1 AND org_id=$2', [b.lot_id, org.id])).rows[0];
      const mine = lot && ((await pool.query('SELECT lot_id FROM lot_owners WHERE lot_id=$1 AND email=$2', [lot.id, u.email])).rows.length > 0 || (u.role === 'resident' && (await homes.unitsOf(org.id, u.email)).some(l => l.id === lot.id)));
      if (!lot || (!board && !mine)) return reply.code(403).send({ error: 'not your lot' });
    }
    if (u.role === 'resident' && TOPICS.includes(category)) b.lot_id = null; // a question or a rule report stays between them and the board
    // A rule report can name any unit in the community. Only the board and the person reporting can see that.
    if ((b.about_lot_id || b.rule_id) && category !== REPORT) return reply.code(400).send({ error: 'only a rule report can name another unit or a rule' });
    if (b.about_lot_id && !(await rows('SELECT id FROM lots WHERE id=$1 AND org_id=$2', [b.about_lot_id, org.id])).length) return reply.code(400).send({ error: 'unit not found' });
    if (b.rule_id && !(await rows('SELECT id FROM house_rules WHERE id=$1 AND org_id=$2', [b.rule_id, org.id])).length) return reply.code(400).send({ error: 'rule not found' });
    // Only the board can file on someone else's behalf, such as logging a phone call.
    const channel = board ? b.channel ?? 'web' : 'web';
    const name = board && (b.requester_name || b.requester_contact) ? b.requester_name || b.requester_contact : u.name;
    const onBehalf = board && !!(b.requester_name || b.requester_contact);
    const contact = onBehalf ? b.requester_contact || null : u.email;
    const living = u.role === 'resident' ? await homes.unitsOf(org.id, u.email) : [];
    // Someone who says it can't wait gets the same short deadline as an urgent phone call. The board can take the mark off.
    const urgent = b.urgent === true && !TOPICS.includes(category);
    const due = new Date(Date.now() + (urgent ? Math.min(URGENT_HOURS, org.sla_hours) : org.sla_hours) * 3600 * 1000), fixBy = endOfDay(Date.now() + org.fix_days * 864e5);
    await pool.query(
      `INSERT INTO tickets (id, org_id, title, description, requester_name, requester_contact, channel, due_at, user_id, lot_id, category, client_id, about_lot_id, rule_id, on_behalf, fix_by, from_resident, urgent)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [id, org.id, b.title, b.description ?? null, name, contact, channel,
       due.toISOString(), u.id, b.lot_id || null, category, b.client_id ?? null, b.about_lot_id || null, b.rule_id || null, onBehalf, fixBy.toISOString(), living.length ? residentLabel((living.find(l => l.id === b.lot_id) ?? living[0]).occupancy) : null, urgent]);
    await log(id, 'created', `via ${channel}`);
    await alert(id, 'board', urgent ? 'URGENT' : TOPICS.includes(category) ? 'New question or report' : 'New request', u.id);
    if (living.length && b.lot_id) await alert(id, 'unit', 'Reported by the person living in your unit', u.id);
    return reply.code(201).send({ receipt: { ticket_id: id, status: 'submitted', respond_by: due.toISOString(), fix_by: fixBy.toISOString(), attachments: 0 } });
  });

  // Upload photos/video. The receipt lists each file with a checksum as proof of arrival.
  // Sending the same file to the same request again returns the first copy, which makes retrying safe.
  app.post('/tickets/:id/attachments', async (req, reply) => {
    const { u, t } = await ticketFor(req, reply); if (!t) return;
    const internal = u.role === 'board' && req.query.internal === '1';
    const dir = join(uploadDir, t.id);
    const saved = await saveUploads(req, dir, {
      existing: async (sha256) => (await pool.query('SELECT id, filename, size, sha256 FROM attachments WHERE ticket_id=$1 AND sha256=$2 AND internal=$3', [t.id, sha256, internal])).rows[0],
      record: (f) => pool.query('INSERT INTO attachments (id, ticket_id, filename, mime, size, sha256, path, user_id, internal) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [f.id, t.id, f.filename, f.mime, f.size, f.sha256, f.path, u.id, internal]),
    });
    if (!saved.length) return reply.code(400).send({ error: 'no files received' });
    const added = saved.filter(f => !f.duplicate).length;
    if (added && !internal) await log(t.id, 'attachments_added', `${added} file(s)`);
    return reply.code(201).send({ receipt: { ticket_id: t.id, received: saved } });
  });

  // The file itself, for whoever may see the request.
  app.get('/tickets/:id/attachments/:fileId', async (req, reply) => {
    const { u, t } = await ticketFor(req, reply); if (!t) return;
    const f = (await pool.query('SELECT * FROM attachments WHERE id=$1 AND ticket_id=$2', [req.params.fileId, t.id])).rows[0];
    if (!f || (f.internal && u.role !== 'board')) return reply.code(404).send({ error: 'file not found' });
    return sendStored(reply, `${t.id}/${f.id}`, f);
  });

  // Conversation. Internal notes are for the board and never reach the person who filed the request.
  app.post('/tickets/:id/messages', {
    schema: { body: { type: 'object', required: ['body'], properties: {
      body: { type: 'string', maxLength: 5000 }, internal: { type: 'boolean' }, client_id: { type: 'string', maxLength: 100 } } } },
  }, async (req, reply) => {
    const { u, t } = await ticketFor(req, reply); if (!t) return;
    const body = req.body.body.trim(), internal = req.body.internal === true, clientId = req.body.client_id ?? null;
    if (!body) return reply.code(400).send({ error: 'message is empty' });
    if (internal && u.role !== 'board') return reply.code(403).send({ error: 'board only' });
    if (clientId) {
      const dup = (await pool.query('SELECT id FROM messages WHERE client_id=$1 AND user_id=$2 AND ticket_id=$3', [clientId, u.id, t.id])).rows[0];
      if (dup) return { id: dup.id, duplicate: true };
    }
    const { rows } = await pool.query('INSERT INTO messages (ticket_id, user_id, body, internal, client_id) VALUES ($1,$2,$3,$4,$5) RETURNING id', [t.id, u.id, body, internal, clientId]);
    // A visible reply from the board is a response, so it stops the reply clock. The finish date keeps running.
    if (u.role === 'board' && !internal && t.user_id !== u.id && t.status === 'submitted') {
      await pool.query("UPDATE tickets SET status='acknowledged' WHERE id=$1", [t.id]);
      await log(t.id, 'status_changed', 'submitted -> acknowledged');
    }
    if (!internal) await (u.role === 'board' ? alert(t.id, 'owner', 'The board replied', u.id) : alert(t.id, 'board', 'New message', u.id));
    if (!internal && u.role !== 'board' && t.from_resident && t.user_id !== u.id) await alert(t.id, 'owner', 'The owner of your home replied', u.id);
    return reply.code(201).send({ id: rows[0].id });
  });
  app.post('/tickets/:id/read', {
    schema: { body: { type: 'object', required: ['last_message_id'], properties: { last_message_id: { type: 'integer', minimum: 0 } } } },
  }, async (req, reply) => {
    const { u, t } = await ticketFor(req, reply); if (!t) return;
    await pool.query(`INSERT INTO ticket_reads (user_id, ticket_id, last_message_id) VALUES ($1,$2,$3)
      ON CONFLICT (user_id, ticket_id) DO UPDATE SET last_message_id=EXCLUDED.last_message_id`, [u.id, t.id, req.body.last_message_id]);
    return { ok: true };
  });

  app.get('/tickets/:id', async (req, reply) => {
    const { u, t } = await ticketFor(req, reply); if (!t) return;
    const board = u.role === 'board';
    const a = await pool.query('SELECT a.id, a.filename, a.mime, a.size, a.sha256, a.internal, a.created_at, a.user_id, w.name AS author, w.email FROM attachments a LEFT JOIN users w ON w.id=a.user_id WHERE a.ticket_id=$1 ORDER BY a.created_at', [t.id]);
    const m = await pool.query('SELECT m.id, m.body, m.internal, m.created_at, m.user_id, w.name AS author, w.email FROM messages m LEFT JOIN users w ON w.id=m.user_id WHERE m.ticket_id=$1 ORDER BY m.id', [t.id]);
    const boardEmails = new Set((await rows('SELECT email FROM org_board WHERE org_id=$1', [t.org_id])).map(r => r.email));
    const visible = list => list.filter(r => board || !r.internal).map(({ user_id, email, ...r }) => ({ ...r, author_role: boardEmails.has(email) ? 'board' : t.from_resident && user_id === t.user_id ? t.from_resident.toLowerCase() : 'owner', mine: user_id === u.id }));
    const e = await pool.query('SELECT type, detail, created_at FROM events WHERE ticket_id=$1 ORDER BY id', [req.params.id]);
    const { handover_at, report_id, ...ticket } = t;
    if (board) {
      ticket.report_id = report_id;
      if (t.kind === 'request' && !TOPICS.includes(t.category)) ticket.types = [...new Set([...typesFor(await getOrg(t.org_id)), t.category])];
      if (!t.on_behalf) ticket.from_units = (await rows('SELECT l.address FROM lots l JOIN lot_owners o ON o.lot_id=l.id JOIN users w ON w.email=o.email WHERE l.org_id=$1 AND w.id=$2 ORDER BY l.address', [t.org_id, t.user_id])).map(r => r.address);
      if (t.from_resident) ticket.from_units = (await homes.unitsOf(t.org_id, (await rows('SELECT email FROM users WHERE id=$1', [t.user_id]))[0]?.email)).map(l => l.address);
      if (t.lot_id || t.about_lot_id) ticket.occupancy = (await rows('SELECT occupancy FROM lots WHERE id=$1', [t.about_lot_id ?? t.lot_id]))[0]?.occupancy ?? null;
      ticket.led_to = (await rows('SELECT id FROM tickets WHERE report_id=$1', [t.id]))[0]?.id ?? null;
    }
    if (t.about_lot_id) ticket.about_address = (await rows('SELECT address FROM lots WHERE id=$1', [t.about_lot_id]))[0]?.address;
    if (t.rule_id && t.kind === 'request') ticket.rule_title = (await rows('SELECT title FROM house_rules WHERE id=$1', [t.rule_id]))[0]?.title;
    return { ticket, attachments: visible(a.rows), messages: visible(m.rows), timeline: u.role === 'resident' ? e.rows.map(x => x.type === 'repair_finished' ? { ...x, detail: x.detail.replace(/, \$[\d,.]+$/, '') } : x) : e.rows, repair: await repairs.repairFor(t, u), problem: await problems.problemOf(t) };
  });

  app.get('/orgs/:orgId/categories', async (req, reply) => {
    const org = await getOrg(req.params.orgId);
    return org ? { categories: categoriesFor(org), topics: TOPICS } : reply.code(404).send({ error: 'org not found' });
  });

  // Owners only ever see their own requests, and what the people living in their units report about the home. The board sees all of them, or just its own with ?mine=1.
  app.get('/orgs/:orgId/tickets', async (req, reply) => {
    const u = await access(req, reply, req.params.orgId, EVERYONE); if (!u) return;
    const { status, mine } = req.query;
    const where = ['t.org_id=$1', "t.kind='request'"], args = [req.params.orgId];
    if (status) where.push(`t.status=$${args.push(status)}`);
    if (u.role !== 'board' || mine === '1') {
      const own = `t.user_id=$${args.push(u.id)}`, units = u.role !== 'owner' ? [] : (await pool.query('SELECT l.id, l.handover_at FROM lots l JOIN lot_owners w ON w.lot_id=l.id WHERE l.org_id=$1 AND w.email=$2', [req.params.orgId, u.email])).rows;
      where.push(`(${[own, ...units.map(l => `(t.from_resident IS NOT NULL AND t.lot_id=$${args.push(l.id)}${l.handover_at ? ` AND t.created_at>=$${args.push(new Date(l.handover_at).toISOString())}` : ''})`)].join(' OR ')})`);
    }
    if (u.role !== 'board') where.push('t.on_behalf=false'); // logged as the board for someone else
    const { rows } = await pool.query(
      `SELECT t.*, l.address AS lot_address FROM tickets t LEFT JOIN lots l ON l.id=t.lot_id
       WHERE ${where.join(' AND ')} ORDER BY t.created_at DESC`, args);
    // Unread = a message from someone else, newer than the last one this user has seen on that request.
    const latest = new Map(), seen = new Map();
    const others = (await pool.query('SELECT ticket_id, internal, MAX(id) AS id FROM messages WHERE user_id<>$1 GROUP BY ticket_id, internal', [u.id])).rows;
    for (const m of others) if (u.role === 'board' || !m.internal) latest.set(m.ticket_id, Math.max(latest.get(m.ticket_id) ?? 0, m.id));
    for (const r of (await pool.query('SELECT * FROM ticket_reads WHERE user_id=$1', [u.id])).rows) seen.set(r.ticket_id, r.last_message_id);
    return { tickets: rows.map(t => ({ ...t, unread: (latest.get(t.id) ?? 0) > (seen.get(t.id) ?? 0) })) };
  });

  // How requests are going, for every owner. Totals only: no titles, units, names or ids, because a title alone can give
  // away who wrote it. Questions and rule reports are one line, so nobody can tell that a report was made.
  app.get('/orgs/:orgId/progress', async (req, reply) => {
    if (!(await access(req, reply, req.params.orgId))) return;
    const all = await rows("SELECT id, category, status, created_at, due_at, fix_by, done_at FROM tickets WHERE org_id=$1 AND kind='request'", [req.params.orgId]);
    const moved = new Set((await rows("SELECT e.ticket_id FROM events e JOIN tickets t ON t.id=e.ticket_id WHERE t.org_id=$1 AND e.type='finish_date_moved'", [req.params.orgId])).map(e => e.ticket_id));
    const now = Date.now(), open = all.filter(t => t.status !== 'done');
    const late = (t) => (t.status === 'submitted' && new Date(t.due_at) < now) || new Date(t.fix_by) < now - SLACK;
    const types = new Map();
    for (const t of open) {
      const type = TOPICS.includes(t.category) ? 'Questions to the board' : t.category, n = types.get(type) ?? { type, open: 0, overdue: 0 };
      n.open++; if (late(t)) n.overdue++;
      types.set(type, n);
    }
    return { open: open.length, overdue: open.filter(late).length,
      moved: open.filter(t => moved.has(t.id)).length, // so putting dates off can't make the overdue count look good
      oldest_days: open.length ? Math.floor((now - Math.min(...open.map(t => +new Date(t.created_at)))) / 864e5) : null,
      done_30_days: all.filter(t => t.status === 'done' && t.done_at && now - new Date(t.done_at) < 30 * 864e5).length,
      types: [...types.values()].sort((a, b) => b.overdue - a.overdue || b.open - a.open || a.type.localeCompare(b.type)) };
  });

  // An open request always has a finish date. One that was closed before finish dates existed gets one when it opens again.
  const keepFixBy = async (t) => t.fix_by || pool.query('UPDATE tickets SET fix_by=$1 WHERE id=$2', [endOfDay(Date.now() + (await getOrg(t.org_id)).fix_days * 864e5).toISOString(), t.id]);

  let repairs, problems; // set below, once everything it needs exists
  async function setStatus(t, status, u, { quiet } = {}) {
    if (status === t.status) return;
    await pool.query('UPDATE tickets SET status=$1, done_at=$2 WHERE id=$3', [status, status === 'done' ? new Date().toISOString() : null, t.id]);
    if (t.status === 'done') await keepFixBy(t);
    await log(t.id, 'status_changed', `${t.status} -> ${status}`);
    const news = { scheduled: 'Scheduled', done: `Marked done (not fixed? You can reopen it for ${REOPEN_DAYS} days)` }[status];
    if (news && !quiet) await alert(t.id, 'owner', news, u.id);
  }

  app.patch('/tickets/:id', {
    schema: { body: { type: 'object', properties: { status: { type: 'string', enum: STATUSES }, owner: { type: 'string', maxLength: 200 }, urgent: { type: 'boolean' }, category: { type: 'string' } } } },
  }, async (req, reply) => {
    const { u, t } = await ticketFor(req, reply); if (!t) return;
    if (u.role !== 'board') return reply.code(403).send({ error: 'board only' });
    const { status, owner, urgent, category } = req.body;
    if (t.kind === 'violation') return reply.code(409).send({ error: 'a violation is closed from its own page' });
    if (category !== undefined && !(TOPICS.includes(t.category) ? [t.category] : typesFor(await getOrg(t.org_id))).includes(category)) return reply.code(400).send({ error: 'unknown category' });
    if (status === 'done' && await repairs.activeJob(t.id)) return reply.code(409).send({ error: 'enter what the repair cost to finish it' });
    if (status) await setStatus(t, status, u);
    if (owner !== undefined && owner !== t.owner) {
      await pool.query('UPDATE tickets SET owner=$1 WHERE id=$2', [owner, req.params.id]);
      await log(req.params.id, 'owner_assigned', owner);
    }
    if (category !== undefined && category !== t.category) {
      await pool.query('UPDATE tickets SET category=$1 WHERE id=$2', [category, t.id]);
      await log(t.id, 'type_changed', category);
    }
    if (urgent !== undefined && urgent !== t.urgent) {
      await pool.query('UPDATE tickets SET urgent=$1 WHERE id=$2', [urgent, t.id]);
      await log(t.id, 'urgent_changed', urgent ? 'yes' : 'no');
    }
    return (await pool.query('SELECT * FROM tickets WHERE id=$1', [req.params.id])).rows[0];
  });

  // Moving the finish date takes a reason, and the person who filed the request sees the old date, the new one and why.
  app.post('/tickets/:id/fix-by', async (req, reply) => {
    const { u, t } = await ticketFor(req, reply); if (!t) return;
    const no = (code, error) => reply.code(code).send({ error });
    if (u.role !== 'board') return no(403, 'board only');
    if (t.kind !== 'request') return no(409, 'a violation has its own date');
    if (t.status === 'done') return no(409, 'this request is already done');
    const { fix_by, reason } = req.body ?? {}, d = /^\d{4}-\d\d-\d\d$/.test(fix_by ?? '') ? new Date(`${fix_by}T23:59:59Z`) : null;
    // A day of slack, because today ends later in some places than in others.
    if (!d || isNaN(d) || d.toISOString().slice(0, 10) !== fix_by || d < Date.now() - 864e5 || d > Date.now() + 366 * 864e5) return no(400, 'choose a date from today to a year from now');
    if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 500) return no(400, 'say why the date is moving (500 characters at most)');
    const from = new Date(t.fix_by).toISOString().slice(0, 10);
    if (from === fix_by) return no(400, 'that is already the date');
    await pool.query('UPDATE tickets SET fix_by=$1, fix_escalated_at=NULL WHERE id=$2', [d.toISOString(), t.id]);
    await log(t.id, 'finish_date_moved', `${from} -> ${fix_by}: ${reason.trim()}`);
    await alert(t.id, 'owner', `Finish date moved to ${fix_by}`, u.id);
    return { ok: true };
  });

  // Done means the person who reported it agrees. Reopening starts a new reply deadline but keeps the same finish
  // date, so marking something done too early never buys more time.
  app.post('/tickets/:id/reopen', async (req, reply) => {
    const { u, t } = await ticketFor(req, reply); if (!t) return;
    const no = (code, error) => reply.code(code).send({ error });
    if (t.kind !== 'request') return no(409, 'a violation can not be reopened');
    if (t.status !== 'done') return no(409, 'this request is still open');
    if (t.done_at && Date.now() - new Date(t.done_at) > REOPEN_DAYS * 864e5) return no(409, `this was finished more than ${REOPEN_DAYS} days ago, so please send a new request`);
    const reason = req.body?.reason;
    if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 5000) return no(400, 'say what is still wrong');
    const due = new Date(Date.now() + (await getOrg(t.org_id)).sla_hours * 36e5).toISOString();
    const won = await rows("UPDATE tickets SET status='submitted', due_at=$1, escalated_at=NULL, fix_escalated_at=NULL, done_at=NULL WHERE id=$2 AND status='done' RETURNING id", [due, t.id]);
    if (!won.length) return no(409, 'this request is still open');
    await keepFixBy(t);
    await log(t.id, 'reopened');
    await pool.query('INSERT INTO messages (ticket_id, user_id, body) VALUES ($1,$2,$3)', [t.id, u.id, reason.trim()]);
    await alert(t.id, 'board', 'Reopened', u.id);
    return { ok: true };
  });

  // Escalation sweep. A request can miss two deadlines: an answer, then the finish date. Each is flagged once.
  app.escalate = async (now = new Date()) => {
    const { rows } = await pool.query(
      `SELECT id FROM tickets WHERE status='submitted' AND escalated_at IS NULL AND due_at < $1`, [now.toISOString()]);
    for (const { id } of rows) {
      await pool.query('UPDATE tickets SET escalated_at=$1 WHERE id=$2', [now.toISOString(), id]);
      await log(id, 'escalated', 'no reply by the deadline');
      await alert(id, 'board', 'Overdue, no reply yet');
    }
    const { rows: unfinished } = await pool.query(
      `SELECT id FROM tickets WHERE kind='request' AND status<>'done' AND fix_escalated_at IS NULL AND fix_by < $1`, [new Date(now - SLACK).toISOString()]);
    for (const { id } of unfinished) {
      await pool.query('UPDATE tickets SET fix_escalated_at=$1 WHERE id=$2', [now.toISOString(), id]);
      await log(id, 'escalated', 'not finished by the date');
      await alert(id, 'board', 'Overdue, not finished on time');
    }
    return [...new Set([...rows, ...unfinished].map(r => r.id))];
  };

  const { audit } = await registerGov(app, { pool, homes, me, access, communitiesOf, canCreate, googleClientId, demo, verifyGoogle, secureCookies, devLogin, demoBid: () => repairs.demoBid() });
  await registerCommunity(app, { pool, me, access, audit, announce, mailingList, canCreate, uploadDir, saveUploads, sendStored, categoriesFor });
  await registerIntake(app, { pool, access, audit, log, alert, getOrg, categoriesFor, endOfDay });
  await registerDues(app, { pool, me, access, audit });
  await registerPay(app, { pool, me, access, audit, pay, demo });
  registerOccupancy(app, { pool, me, audit, store: homes });
  const isRepair = (t) => t.kind === 'request' && !TOPICS.includes(t.category);
  repairs = registerRepairs(app, { pool, me, access, audit, log, alert, setStatus, sendStored, mail, isRepair });
  problems = registerProblems(app, { pool, me, access, audit, log, alert, setStatus, isRepair, categoriesFor, getOrg, suggestType, endOfDay, oneAtATime: repairs.oneAtATime });
  await registerHomes(app, { pool, homes, me, access, audit, log });
  await registerOpen(app, { pool, me, access, audit, uploadDir });
  return app;
}
