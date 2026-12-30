// Each community's own pages: announcements, documents, calendar, contacts and setup. Nothing here is specific to one
// community or one state; whatever differs between them is a setting.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

const text = (s, max) => typeof s === 'string' && s.trim().length > 0 && s.trim().length <= max;
const optional = (s, max) => s === undefined || s === null || (typeof s === 'string' && s.trim().length <= max);
const email = (s) => { const e = String(s ?? '').trim().toLowerCase(); return /^[^\s@]+@[^\s@]+$/.test(e) && e.length <= 200 ? e : null; };
const date = (s) => { const d = new Date(s); return typeof s === 'string' && s && !isNaN(d) ? d.toISOString() : null; };
const INFO = { address: 300, phone: 50, email: 200, emergency: 200, website: 300, about: 5000 };

export async function registerCommunity(app, { pool, me, access, audit, announce, mailingList, canCreate, uploadDir, saveUploads, sendStored, categoriesFor }) {
  const q = async (s, p = []) => (await pool.query(s, p)).rows;
  const one = async (s, p) => (await q(s, p))[0];
  const bad = (r, c, e) => r.code(c).send({ error: e });
  const board = (req, reply) => access(req, reply, req.params.orgId, ['board']);
  const member = (req, reply) => access(req, reply, req.params.orgId);
  const everyone = (req, reply) => access(req, reply, req.params.orgId, ['board', 'owner', 'resident']); // people who live here without owning, too

  // Whoever sets a community up is its first board member. Units start with equal shares; the Units page changes that.
  app.post('/communities', async (req, reply) => {
    const u = await me(req);
    if (!u) return bad(reply, 401, 'login required');
    if (!(await canCreate())) return bad(reply, 403, 'new communities are closed on this server');
    const { name, units } = req.body ?? {};
    if (!text(name, 200)) return bad(reply, 400, 'name is required (200 characters at most)');
    if (!Array.isArray(units) || !units.length || units.length > 5000 || !units.every(x => text(x, 100))) return bad(reply, 400, 'list 1 to 5000 units, each up to 100 characters');
    const list = units.map(x => x.trim());
    if (new Set(list.map(x => x.toLowerCase())).size !== list.length) return bad(reply, 400, 'the same unit is listed twice');
    const id = randomUUID();
    await pool.query("INSERT INTO orgs (id,name,kind,created_by) VALUES ($1,$2,'hoa',$3)", [id, name.trim(), u.id]);
    for (const x of list) await pool.query('INSERT INTO lots (id,org_id,address,weight) VALUES ($1,$2,$3,$4)', [randomUUID(), id, x, Math.round(1e8 / list.length)]);
    await pool.query('INSERT INTO org_board (org_id,email) VALUES ($1,$2)', [id, u.email]);
    await audit('community_created', { org: id, title: name.trim(), by: u.id });
    return reply.code(201).send({ id });
  });

  const infoOf = (o) => ({ name: o.name, reply_hours: o.sla_hours, fix_days: o.fix_days, repair_limit_cents: o.repair_limit_cents, categories: categoriesFor(o), ...Object.fromEntries(Object.keys(INFO).map(k => [k, o[k]])) });
  app.get('/orgs/:orgId/community', async (req, reply) => {
    const u = await everyone(req, reply); if (!u) return;
    const o = await one('SELECT * FROM orgs WHERE id=$1', [req.params.orgId]);
    return { info: infoOf(o), people: await q('SELECT name, role, phone, email FROM contacts WHERE org_id=$1 ORDER BY ord', [o.id]),
      board: u.role === 'board' ? (await q('SELECT email FROM org_board WHERE org_id=$1 ORDER BY email', [o.id])).map(r => r.email) : null };
  });
  app.patch('/orgs/:orgId/community', async (req, reply) => {
    const u = await board(req, reply); if (!u) return;
    const o = await one('SELECT * FROM orgs WHERE id=$1', [req.params.orgId]), b = req.body ?? {}, to = { ...infoOf(o) };
    for (const k of Object.keys(to)) if (b[k] !== undefined) to[k] = b[k];
    if (!text(to.name, 200)) return bad(reply, 400, 'name is required (200 characters at most)');
    for (const [k, max] of Object.entries(INFO)) { if (!optional(to[k], max)) return bad(reply, 400, `${k} is too long (${max} characters at most)`); to[k] = to[k]?.trim() || null; }
    if (to.email && !email(to.email)) return bad(reply, 400, 'that email address is not valid');
    if (to.website && !/^https?:\/\/[^\s]+$/i.test(to.website)) return bad(reply, 400, 'the website must start with http:// or https://');
    if (!Number.isInteger(to.reply_hours) || to.reply_hours < 1 || to.reply_hours > 720) return bad(reply, 400, 'reply time must be 1 to 720 hours');
    if (!Number.isInteger(to.fix_days) || to.fix_days < 1 || to.fix_days > 365) return bad(reply, 400, 'time to finish must be 1 to 365 days');
    if (!Number.isInteger(to.repair_limit_cents) || to.repair_limit_cents < 0 || to.repair_limit_cents > 1e8) return bad(reply, 400, 'the amount one board member can approve must be 0 to 1,000,000 dollars');
    if (!Array.isArray(to.categories) || to.categories.length > 40 || !to.categories.every(c => text(c, 60))) return bad(reply, 400, 'list up to 40 request types, each up to 60 characters');
    const categories = [...new Set([...to.categories.map(c => c.trim()).filter(c => c !== 'Other'), 'Other'])]; // always a way out of the list
    if (b.people !== undefined && !(Array.isArray(b.people) && b.people.length <= 50 && b.people.every(p => text(p?.name, 100) && ['role', 'phone', 'email'].every(k => optional(p[k], 200))))) return bad(reply, 400, 'each contact needs a name');
    await pool.query('UPDATE orgs SET name=$1, sla_hours=$2, categories=$3, address=$4, phone=$5, email=$6, emergency=$7, website=$8, about=$9, fix_days=$10, repair_limit_cents=$11 WHERE id=$12',
      [to.name.trim(), to.reply_hours, JSON.stringify(categories) === JSON.stringify(categoriesFor({ kind: o.kind })) ? null : JSON.stringify(categories), ...Object.keys(INFO).map(k => to[k]), to.fix_days, to.repair_limit_cents, o.id]);
    if (b.people) {
      await pool.query('DELETE FROM contacts WHERE org_id=$1', [o.id]);
      for (const [n, p] of b.people.entries()) await pool.query('INSERT INTO contacts (org_id,ord,name,role,phone,email) VALUES ($1,$2,$3,$4,$5,$6)', [o.id, n, p.name.trim(), p.role?.trim() || null, p.phone?.trim() || null, p.email?.trim() || null]);
    }
    await audit('community_changed', { org: o.id, by: u.id });
    return { ok: true };
  });
  app.put('/orgs/:orgId/board', async (req, reply) => {
    const u = await board(req, reply); if (!u) return;
    const list = Array.isArray(req.body?.emails) && req.body.emails.length <= 50 ? [...new Set(req.body.emails.map(email))] : [null];
    if (list.includes(null)) return bad(reply, 400, 'list the email addresses of the board');
    if (!list.length) return bad(reply, 400, 'a community needs at least one board member');
    const orgId = req.params.orgId, from = (await q('SELECT email FROM org_board WHERE org_id=$1', [orgId])).map(r => r.email);
    // Add before removing, so the community is never without a board.
    for (const e of list.filter(e => !from.includes(e))) await pool.query('INSERT INTO org_board (org_id,email) VALUES ($1,$2)', [orgId, e]);
    for (const e of from.filter(e => !list.includes(e))) await pool.query('DELETE FROM org_board WHERE org_id=$1 AND email=$2', [orgId, e]);
    await audit('board_changed', { org: orgId, from, to: list, by: u.id });
    return { emails: list };
  });

  // Announcements. "New" means posted since this person last opened the list.
  app.get('/orgs/:orgId/announcements', async (req, reply) => {
    const u = await everyone(req, reply); if (!u) return;
    const seen = (await one('SELECT last_id FROM announcement_reads WHERE user_id=$1 AND org_id=$2', [u.id, req.params.orgId]))?.last_id ?? 0;
    const rows = await q('SELECT a.id, a.title, a.body, a.pinned, a.emailed_to, a.created_at, a.user_id, w.name AS author FROM announcements a LEFT JOIN users w ON w.id=a.user_id WHERE a.org_id=$1 AND a.removed=false ORDER BY a.id DESC', [req.params.orgId]);
    return { announcements: rows.sort((a, b) => b.pinned - a.pinned || b.id - a.id).map(({ user_id, emailed_to, ...a }) => ({ ...a, ...(u.role === 'board' ? { emailed_to } : {}), is_new: a.id > seen && user_id !== u.id })) };
  });
  app.post('/orgs/:orgId/announcements', async (req, reply) => {
    const u = await board(req, reply); if (!u) return;
    const { title, body, pinned = false, email: send = false } = req.body ?? {};
    if (!text(title, 200)) return bad(reply, 400, 'title is required (200 characters at most)');
    if (!text(body, 10000)) return bad(reply, 400, 'write the announcement (10,000 characters at most)');
    if (typeof pinned !== 'boolean' || typeof send !== 'boolean') return bad(reply, 400, 'pinned and email must be true or false');
    if (send && !(await mailingList(req.params.orgId)).available) return bad(reply, 409, 'email is not set up on this server yet');
    const { id } = await one('INSERT INTO announcements (org_id,title,body,pinned,user_id) VALUES ($1,$2,$3,$4,$5) RETURNING id', [req.params.orgId, title.trim(), body.trim(), pinned, u.id]);
    const emailed = send ? await announce(req.params.orgId, id, title.trim()) : null;
    await audit(send ? 'announcement_emailed' : 'announcement_posted', { org: req.params.orgId, title: send ? `${title.trim()} (${emailed} people)` : title.trim(), by: u.id });
    return reply.code(201).send({ id, emailed });
  });
  app.get('/orgs/:orgId/mailing-list', async (req, reply) => {
    if (!(await board(req, reply))) return;
    return mailingList(req.params.orgId);
  });
  app.post('/orgs/:orgId/announcements/read', async (req, reply) => {
    const u = await everyone(req, reply); if (!u) return;
    const last = req.body?.last_id;
    if (!Number.isInteger(last) || last < 0) return bad(reply, 400, 'last_id is required');
    await pool.query('INSERT INTO announcement_reads (user_id,org_id,last_id) VALUES ($1,$2,$3) ON CONFLICT (user_id,org_id) DO UPDATE SET last_id=EXCLUDED.last_id', [u.id, req.params.orgId, last]);
    return { ok: true };
  });

  // Things the board can take down. They are hidden, not erased, so the record survives.
  const removable = (path, table, type) => app.delete(`/orgs/:orgId/${path}/:id`, async (req, reply) => {
    const u = await board(req, reply); if (!u) return;
    const row = await one(`SELECT id, title FROM ${table} WHERE id=$1 AND org_id=$2 AND removed=false`, [req.params.id, req.params.orgId]);
    if (!row) return bad(reply, 404, 'not found');
    await pool.query(`UPDATE ${table} SET removed=true WHERE id=$1`, [row.id]);
    await audit(type, { org: req.params.orgId, title: row.title, by: u.id });
    return { ok: true };
  });
  removable('announcements', 'announcements', 'announcement_removed');
  removable('documents', 'documents', 'document_removed');
  removable('calendar', 'calendar', 'event_removed');
  removable('house-rules', 'house_rules', 'rule_removed');
  removable('info', 'info_pages', 'info_removed');

  // Documents. Board-only ones are left out of the list and the download for everyone else.
  app.get('/orgs/:orgId/documents', async (req, reply) => {
    const u = await member(req, reply); if (!u) return;
    const rows = await q('SELECT id, folder, title, filename, size, board_only, created_at FROM documents WHERE org_id=$1 AND removed=false ORDER BY folder, title', [req.params.orgId]);
    return { documents: rows.filter(d => u.role === 'board' || !d.board_only) };
  });
  app.post('/orgs/:orgId/documents', async (req, reply) => {
    const u = await board(req, reply); if (!u) return;
    const orgId = req.params.orgId, { folder, board_only } = req.query;
    if (!text(folder, 100)) return bad(reply, 400, 'choose a folder');
    const received = await saveUploads(req, join(uploadDir, 'documents', orgId), {
      // Sending the same file to the same folder again finds the first copy, so retrying after a lost connection is safe.
      existing: (sha256) => one('SELECT id, filename, size, sha256 FROM documents WHERE org_id=$1 AND folder=$2 AND sha256=$3 AND board_only=$4 AND removed=false', [orgId, folder.trim(), sha256, board_only === '1']),
      record: async (f) => {
        const title = f.filename.replace(/\.[^.]+$/, '').slice(0, 200) || f.filename;
        await pool.query('INSERT INTO documents (id,org_id,folder,title,filename,mime,size,sha256,board_only,user_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
          [f.id, orgId, folder.trim(), title, f.filename, f.mime, f.size, f.sha256, board_only === '1', u.id]);
        await audit('document_added', { org: orgId, title, by: u.id });
      },
    });
    return received.length ? reply.code(201).send({ received }) : bad(reply, 400, 'no files received');
  });
  app.get('/orgs/:orgId/documents/:id', async (req, reply) => {
    const u = await member(req, reply); if (!u) return;
    const d = await one('SELECT * FROM documents WHERE id=$1 AND org_id=$2 AND removed=false', [req.params.id, req.params.orgId]);
    if (!d || (d.board_only && u.role !== 'board')) return bad(reply, 404, 'document not found');
    return sendStored(reply, `documents/${d.org_id}/${d.id}`, d);
  });

  app.get('/orgs/:orgId/calendar', async (req, reply) => {
    if (!(await everyone(req, reply))) return;
    return { events: await q('SELECT id, title, starts_at, ends_at, place, details FROM calendar WHERE org_id=$1 AND removed=false ORDER BY starts_at', [req.params.orgId]) };
  });
  app.post('/orgs/:orgId/calendar', async (req, reply) => {
    const u = await board(req, reply); if (!u) return;
    const { title, place, details } = req.body ?? {}, starts = date(req.body?.starts_at), ends = req.body?.ends_at ? date(req.body.ends_at) : null;
    if (!text(title, 200)) return bad(reply, 400, 'title is required (200 characters at most)');
    if (!starts || (req.body.ends_at && !ends)) return bad(reply, 400, 'enter a valid date and time');
    if (ends && ends <= starts) return bad(reply, 400, 'the end must be after the start');
    if (!optional(place, 200) || !optional(details, 2000)) return bad(reply, 400, 'place or details are too long');
    const id = randomUUID();
    await pool.query('INSERT INTO calendar (id,org_id,title,starts_at,ends_at,place,details) VALUES ($1,$2,$3,$4,$5,$6,$7)', [id, req.params.orgId, title.trim(), starts, ends, place?.trim() || null, details?.trim() || null]);
    await audit('event_added', { org: req.params.orgId, title: title.trim(), by: u.id });
    return reply.code(201).send({ id });
  });
}
