// A unit's own page (household, what neighbors may see, violations), and the community's directory, rules and info pages.
import { randomUUID } from 'node:crypto';
import { toAnswer } from './occupancy.js';

const text = (s, max) => typeof s === 'string' && s.trim().length > 0 && s.trim().length <= max;
const optional = (s, max) => s === undefined || s === null || (typeof s === 'string' && s.trim().length <= max);
const email = (s) => { const e = String(s ?? '').trim().toLowerCase(); return /^[^\s@]+@[^\s@]+$/.test(e) && e.length <= 200 ? e : null; };
const SHARES = ['share_name', 'share_phone', 'share_email'];
const byAddress = (a, b) => a.address.localeCompare(b.address, undefined, { numeric: true });

export async function registerHomes(app, { pool, homes, me, access, audit, log }) {
  const q = async (s, p = []) => (await pool.query(s, p)).rows;
  const one = async (s, p) => (await q(s, p))[0];
  const bad = (r, c, e) => r.code(c).send({ error: e });
  const board = (req, reply) => access(req, reply, req.params.orgId, ['board']);
  const member = (req, reply) => access(req, reply, req.params.orgId);
  const everyone = (req, reply) => access(req, reply, req.params.orgId, ['board', 'owner', 'resident']); // people who live here without owning, too

  // Loads a unit for its owners or the board. A neighbor gets the same answer as for a unit that doesn't exist.
  async function unitFor(req, reply, lotId = req.params.id) {
    if (!(await me(req))) { bad(reply, 401, 'login required'); return {}; }
    const lot = await one('SELECT * FROM lots WHERE id=$1', [lotId]), u = lot && await me(req, lot.org_id);
    const owners = lot ? (await q('SELECT email FROM lot_owners WHERE lot_id=$1 ORDER BY email', [lot.id])).map(r => r.email) : [];
    const mine = !!u && owners.includes(u.email);
    if (!lot || !(mine || u.role === 'board')) { bad(reply, 404, 'unit not found'); return {}; }
    return { u, lot, owners, mine };
  }
  // People with their own sign-in decide for themselves what neighbors see. A co-owner can't publish or change them.
  const theirs = (p, u, owners) => !!p.email && p.email !== u.email && owners.includes(p.email);

  app.get('/units/:id/home', async (req, reply) => {
    const { u, lot, owners, mine } = await unitFor(req, reply); if (!lot) return;
    const people = await q('SELECT id, name, relation, phone, email, share_name, share_phone, share_email FROM people WHERE lot_id=$1 ORDER BY name', [lot.id]);
    const occupants = await homes.inUnit(lot.id);
    return { unit: { id: lot.id, address: lot.address, share_pct: lot.weight / 1e6, good_standing: lot.good_standing, mailing: lot.mailing,
      occupancy: lot.occupancy, occupancy_at: lot.occupancy_at, to_answer: toAnswer(lot, occupants) }, occupants, owners, is_owner: mine,
      people: people.map(p => ({ ...p, can_edit: mine && !theirs(p, u, owners) })) };
  });
  app.patch('/units/:id/mailing', async (req, reply) => {
    const { u, lot, mine } = await unitFor(req, reply); if (!lot) return;
    if (!mine) return bad(reply, 403, 'only the owners can change this');
    if (!optional(req.body?.mailing, 300)) return bad(reply, 400, 'the address can be 300 characters at most');
    await pool.query('UPDATE lots SET mailing=$1 WHERE id=$2', [req.body?.mailing?.trim() || null, lot.id]);
    await audit('mailing_changed', { lot: lot.id, by: u.id });
    return { ok: true };
  });
  // Returns the cleaned person, or an error. Nothing is shared unless a box was ticked.
  function cleanPerson(b) {
    if (!text(b?.name, 100)) return { error: 'enter a name' };
    if (!optional(b.relation, 100) || !optional(b.phone, 50)) return { error: 'that is too long' };
    const address = b.email ? email(b.email) : null;
    if (b.email && !address) return { error: 'that email address is not valid' };
    const shares = SHARES.map(k => b[k] === true);
    if (!shares[0] && (shares[1] || shares[2])) return { error: 'to share a phone or email, share the name too' };
    return { p: [b.name.trim(), b.relation?.trim() || null, b.phone?.trim() || null, address, ...shares], email: address };
  }
  app.post('/units/:id/people', async (req, reply) => {
    const { u, lot, owners, mine } = await unitFor(req, reply); if (!lot) return;
    if (!mine) return bad(reply, 403, 'only the owners can change this');
    const c = cleanPerson(req.body);
    if (c.error) return bad(reply, 400, c.error);
    if (theirs(c, u, owners) && c.p.slice(4).includes(true)) return bad(reply, 403, 'they own this unit too, so only they can choose to share their details');
    const have = await q('SELECT id, email FROM people WHERE lot_id=$1', [lot.id]);
    if (have.length >= 20) return bad(reply, 409, 'a unit can list 20 people at most');
    if (c.email && have.some(p => p.email === c.email)) return bad(reply, 409, 'someone with that email is already listed');
    const id = randomUUID();
    await pool.query('INSERT INTO people (id,lot_id,name,relation,phone,email,share_name,share_phone,share_email) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [id, lot.id, ...c.p]);
    return reply.code(201).send({ id });
  });
  const person = (method, fn) => app[method]('/people/:id', async (req, reply) => {
    if (!(await me(req))) return bad(reply, 401, 'login required');
    const p = await one('SELECT * FROM people WHERE id=$1', [req.params.id]);
    if (!p) return bad(reply, 404, 'person not found');
    const { u, lot, owners, mine } = await unitFor(req, reply, p.lot_id); if (!lot) return;
    if (!mine) return bad(reply, 403, 'only the owners can change this');
    if (theirs(p, u, owners)) return bad(reply, 403, 'they own this unit too, so only they can change their details');
    return fn({ req, reply, u, p, lot, owners });
  });
  person('patch', async ({ req, reply, u, p, lot, owners }) => {
    const c = cleanPerson({ ...p, ...req.body });
    if (c.error) return bad(reply, 400, c.error);
    if (theirs(c, u, owners)) return bad(reply, 403, 'that email belongs to a co-owner');
    if (c.email && await one('SELECT id FROM people WHERE lot_id=$1 AND email=$2 AND id<>$3', [lot.id, c.email, p.id])) return bad(reply, 409, 'someone with that email is already listed');
    await pool.query('UPDATE people SET name=$1, relation=$2, phone=$3, email=$4, share_name=$5, share_phone=$6, share_email=$7 WHERE id=$8', [...c.p, p.id]);
    return { ok: true };
  });
  person('delete', async ({ p }) => { await pool.query('DELETE FROM people WHERE id=$1', [p.id]); return { ok: true }; });

  // Only what people chose to share, for the board too: this page is the one neighbors see.
  app.get('/orgs/:orgId/directory', async (req, reply) => {
    if (!(await member(req, reply))) return;
    const people = await q('SELECT p.*, l.address FROM people p JOIN lots l ON l.id=p.lot_id WHERE l.org_id=$1 AND p.share_name=true ORDER BY p.name', [req.params.orgId]);
    const units = new Map();
    for (const p of people) units.set(p.lot_id, { address: p.address, people: [...units.get(p.lot_id)?.people ?? [], { name: p.name, relation: p.relation, phone: p.share_phone ? p.phone : null, email: p.share_email ? p.email : null }] });
    // Totals only. Which units are rented is between their owners and the board.
    const homesBy = {};
    for (const l of await q('SELECT occupancy FROM lots WHERE org_id=$1', [req.params.orgId])) homesBy[l.occupancy ?? 'unknown'] = (homesBy[l.occupancy ?? 'unknown'] ?? 0) + 1;
    return { units: [...units.values()].sort(byAddress), occupancy: homesBy };
  });
  // Unit names alone, for saying which one a report is about.
  app.get('/orgs/:orgId/addresses', async (req, reply) => {
    if (!(await everyone(req, reply))) return;
    return { units: (await q('SELECT id, address FROM lots WHERE org_id=$1', [req.params.orgId])).sort(byAddress) };
  });

  // Rules in plain words, and short info pages (trash days, pool hours). The board writes both. Taking one down hides it:
  // see removable() in community.js.
  // LEGAL: these are summaries. The recorded documents are what binds, and the page says so.
  const pages = (path, table, fields, type) => {
    const read = (b) => fields.every(([k, max, needed]) => needed ? text(b?.[k], max) : optional(b?.[k], max)) ? fields.map(([k]) => b[k]?.trim() || null) : null;
    const cols = fields.map(f => f[0]), what = `fill in ${fields.filter(f => f[2]).map(f => f[0]).join(' and ')}, and keep them short enough`;
    app.get(`/orgs/:orgId/${path}`, async (req, reply) => {
      if (!(await everyone(req, reply))) return;
      return { [table]: await q(`SELECT id, ${cols.join(', ')} FROM ${table} WHERE org_id=$1 AND removed=false ORDER BY ${cols[0]}, title`, [req.params.orgId]) };
    });
    app.post(`/orgs/:orgId/${path}`, async (req, reply) => {
      const u = await board(req, reply); if (!u) return;
      const v = read(req.body); if (!v) return bad(reply, 400, what);
      const id = randomUUID();
      await pool.query(`INSERT INTO ${table} (id, org_id, ${cols.join(', ')}) VALUES ($1,$2,${cols.map((_, n) => `$${n + 3}`).join(',')})`, [id, req.params.orgId, ...v]);
      await audit(`${type}_added`, { org: req.params.orgId, title: req.body.title.trim(), by: u.id });
      return reply.code(201).send({ id });
    });
    app.put(`/orgs/:orgId/${path}/:id`, async (req, reply) => {
      const u = await board(req, reply); if (!u) return;
      const old = await one(`SELECT * FROM ${table} WHERE id=$1 AND org_id=$2 AND removed=false`, [req.params.id, req.params.orgId]);
      if (!old) return bad(reply, 404, 'not found');
      const v = read(req.body); if (!v) return bad(reply, 400, what);
      await pool.query(`UPDATE ${table} SET ${cols.map((c, n) => `${c}=$${n + 2}`).join(', ')} WHERE id=$1`, [old.id, ...v]);
      await audit(`${type}_changed`, { org: req.params.orgId, title: req.body.title.trim(), was: Object.fromEntries(cols.map(c => [c, old[c]])), by: u.id });
      return { ok: true };
    });
  };
  pages('house-rules', 'house_rules', [['topic', 60, true], ['title', 200, true], ['body', 5000, true], ['source', 200, false]], 'rule');
  pages('info', 'info_pages', [['title', 200, true], ['body', 5000, true]], 'info');

  // ---- Violations. Each is a request of kind 'violation' that the board opens about a unit, so photos, messages, board
  // notes and read marks all work the same way. The unit's owners can read and answer it; nobody else can.
  // LEGAL: this keeps a record and a conversation. It is not legal notice and it does not issue fines. Before an
  // association fines someone or charges for damage, the law and the declaration usually require written notice, time to
  // fix the problem and a chance at a hearing (Texas condominiums: Property Code 82.102). An attorney should set the steps.
  const when = (d) => { const t = /^\d{4}-\d\d-\d\d$/.test(d ?? '') ? new Date(`${d}T23:59:59Z`) : null; return t && !isNaN(t) ? t : null; };
  const past = (d) => d < Date.now() - 864e5; // a day of slack, because today ends later in some places than in others
  const violation = async (req, reply) => {
    if (!(await me(req))) { bad(reply, 401, 'login required'); return {}; }
    const t = await one("SELECT * FROM tickets WHERE id=$1 AND kind='violation'", [req.params.id]), u = t && await me(req, t.org_id);
    if (u?.role !== 'board') { bad(reply, 404, 'violation not found'); return {}; }
    return { u, t };
  };
  app.get('/orgs/:orgId/violations', async (req, reply) => {
    const u = await member(req, reply); if (!u) return;
    const all = await q("SELECT t.id, t.title, t.category, t.status, t.outcome, t.created_at, t.due_at, t.lot_id, l.address, l.occupancy, l.handover_at FROM tickets t JOIN lots l ON l.id=t.lot_id WHERE t.org_id=$1 AND t.kind='violation' ORDER BY t.created_at DESC", [req.params.orgId]);
    const mine = new Set((await q('SELECT lot_id FROM lot_owners WHERE email=$1', [u.email])).map(r => r.lot_id));
    const seen = new Map((await q('SELECT * FROM ticket_reads WHERE user_id=$1', [u.id])).map(r => [r.ticket_id, r.last_message_id])), unread = new Set();
    for (const m of await q('SELECT id, ticket_id, internal FROM messages WHERE user_id<>$1', [u.id])) if ((u.role === 'board' || !m.internal) && m.id > (seen.get(m.ticket_id) ?? 0)) unread.add(m.ticket_id);
    const own = (v) => mine.has(v.lot_id) && !(v.handover_at && new Date(v.created_at) < new Date(v.handover_at));
    return { violations: all.filter(v => u.role === 'board' || own(v)).map(({ handover_at, occupancy, ...v }) => ({ ...v, ...(u.role === 'board' ? { occupancy } : {}), mine: own({ ...v, handover_at }), unread: unread.has(v.id) })) };
  });
  app.post('/orgs/:orgId/violations', async (req, reply) => {
    const u = await board(req, reply); if (!u) return;
    const b = req.body ?? {}, orgId = req.params.orgId, fixBy = when(b.fix_by);
    const lot = await one('SELECT * FROM lots WHERE id=$1 AND org_id=$2', [b.lot_id, orgId]);
    if (!lot) return bad(reply, 400, 'choose a unit');
    if (!text(b.title, 200) || !text(b.description, 5000)) return bad(reply, 400, 'say what the problem is and what needs to happen');
    if (!fixBy || past(fixBy)) return bad(reply, 400, 'choose a date to fix it by, from today on');
    const rule = b.rule_id ? await one('SELECT * FROM house_rules WHERE id=$1 AND org_id=$2 AND removed=false', [b.rule_id, orgId]) : null;
    if (b.rule_id && !rule) return bad(reply, 400, 'that rule was not found');
    const report = b.report_id ? await one("SELECT id FROM tickets WHERE id=$1 AND org_id=$2 AND kind='request'", [b.report_id, orgId]) : null;
    if (b.report_id && !report) return bad(reply, 400, 'that report was not found');
    const id = randomUUID();
    // The rule is copied in as it reads today, so changing the rule later doesn't change what the owner was told.
    await pool.query(`INSERT INTO tickets (id,org_id,kind,title,description,status,requester_name,due_at,user_id,lot_id,category,rule_id,rule_text,report_id)
      VALUES ($1,$2,'violation',$3,$4,'acknowledged','The board',$5,$6,$7,$8,$9,$10,$11)`,
      [id, orgId, b.title.trim(), b.description.trim(), fixBy.toISOString(), u.id, lot.id, rule?.topic ?? 'Rules', rule?.id ?? null, rule ? `${rule.title}: ${rule.body}${rule.source ? ` (${rule.source})` : ''}` : null, report?.id ?? null]);
    await log(id, 'violation_opened', `fix by ${b.fix_by}`);
    await audit('violation_opened', { org: orgId, lot: lot.id, title: b.title.trim(), by: u.id });
    return reply.code(201).send({ id, owners: (await q('SELECT email FROM lot_owners WHERE lot_id=$1', [lot.id])).length });
  });
  app.post('/violations/:id/close', async (req, reply) => {
    const { u, t } = await violation(req, reply); if (!t) return;
    if (!['fixed', 'withdrawn'].includes(req.body?.outcome)) return bad(reply, 400, 'say whether it was fixed or withdrawn');
    if (t.status === 'done') return bad(reply, 409, 'already closed');
    await pool.query("UPDATE tickets SET status='done', outcome=$1 WHERE id=$2", [req.body.outcome, t.id]);
    await log(t.id, 'violation_closed', req.body.outcome);
    await audit('violation_closed', { org: t.org_id, lot: t.lot_id, title: t.title, outcome: req.body.outcome, by: u.id });
    return { ok: true };
  });
  app.post('/violations/:id/fix-by', async (req, reply) => {
    const { u, t } = await violation(req, reply); if (!t) return;
    const d = when(req.body?.fix_by);
    if (!d || past(d)) return bad(reply, 400, 'choose a date from today on');
    if (t.status === 'done') return bad(reply, 409, 'already closed');
    await pool.query('UPDATE tickets SET due_at=$1 WHERE id=$2', [d.toISOString(), t.id]);
    await log(t.id, 'fix_by_changed', req.body.fix_by);
    await audit('violation_date_changed', { org: t.org_id, lot: t.lot_id, title: t.title, by: u.id });
    return { ok: true };
  });
}
