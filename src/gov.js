import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import fstatic from '@fastify/static';
import { OAuth2Client } from 'google-auth-library';

export async function registerGov(app, { pool, secret, googleClientId }) {
  await app.register(cookie, { secret });
  await app.register(fstatic, { root: fileURLToPath(new URL('../web/', import.meta.url)), wildcard: false });
  const q = async (s, p = []) => (await pool.query(s, p)).rows;
  const one = async (s, p) => (await q(s, p))[0];
  const bad = (r, c, e) => r.code(c).send({ error: e });

  // Hash-chained audit log: each entry commits to the previous one, so edits are detectable.
  const audit = async (type, detail) => {
    const last = await one('SELECT hash FROM audit ORDER BY id DESC LIMIT 1');
    const body = JSON.stringify(detail);
    const hash = createHash('sha256').update((last?.hash ?? '') + type + body).digest('hex');
    await pool.query('INSERT INTO audit (prev_hash,hash,type,detail) VALUES ($1,$2,$3,$4)', [last?.hash ?? null, hash, type, body]);
  };

  async function login(reply, email, name) {
    let u = await one('SELECT * FROM users WHERE email=$1', [email]);
    if (!u) {
      const first = !(await one('SELECT id FROM users LIMIT 1'));
      const id = randomUUID();
      await pool.query('INSERT INTO users (id,email,name,role) VALUES ($1,$2,$3,$4)', [id, email, name, first ? 'board' : 'owner']);
      const lot = await one('SELECT id FROM lots WHERE owner_user_id IS NULL ORDER BY id LIMIT 1'); // dev: auto-assign a free lot
      if (lot) await pool.query('UPDATE lots SET owner_user_id=$1 WHERE id=$2', [id, lot.id]);
      u = await one('SELECT * FROM users WHERE id=$1', [id]);
    }
    reply.setCookie('sid', u.id, { signed: true, httpOnly: true, path: '/', sameSite: 'lax' });
    return u;
  }
  const me = async (req) => {
    const c = req.cookies.sid && req.unsignCookie(req.cookies.sid);
    return c?.valid ? one('SELECT * FROM users WHERE id=$1', [c.value]) : null;
  };

  app.get('/config', async () => ({ googleClientId: googleClientId ?? null, devLogin: !googleClientId && process.env.NODE_ENV !== 'production' }));
  app.post('/auth/google', async (req, reply) => {
    if (!googleClientId) return bad(reply, 400, 'Google login not configured');
    const t = await new OAuth2Client(googleClientId).verifyIdToken({ idToken: req.body.credential, audience: googleClientId });
    const p = t.getPayload();
    return login(reply, p.email, p.name ?? p.email);
  });
  app.post('/auth/dev', async (req, reply) => {
    if (googleClientId || process.env.NODE_ENV === 'production') return bad(reply, 404, 'dev login disabled');
    return login(reply, req.body.email, req.body.name || req.body.email);
  });
  app.post('/auth/logout', async (req, reply) => { reply.clearCookie('sid', { path: '/' }); return { ok: true }; });
  app.get('/me', async (req, reply) => {
    const u = await me(req);
    if (!u) return bad(reply, 401, 'login required');
    return { user: u, lots: await q('SELECT * FROM lots WHERE owner_user_id=$1', [u.id]) };
  });

  // Quorum: weight of checked-in lots (own or by proxy) vs. the requirement for the current step.
  async function quorum(m) {
    const steps = JSON.parse(m.quorum_steps);
    const total = +(await one('SELECT SUM(weight) s FROM lots WHERE org_id=$1', [m.org_id])).s;
    const present = +((await one('SELECT SUM(l.weight) s FROM checkins c JOIN lots l ON l.id=c.lot_id WHERE c.meeting_id=$1', [m.id])).s ?? 0);
    return { present, total, required_pct: steps[m.step], met: present * 100 >= total * steps[m.step], has_next_step: m.step + 1 < steps.length };
  }
  // Lots this user may act for: their own, plus lots where they hold a live proxy covering this meeting.
  async function actable(u, m) {
    const own = await q('SELECT *, $2 AS via FROM lots WHERE owner_user_id=$1', [u.id, 'owner']);
    const prox = await q(
      `SELECT l.*, $3 AS via FROM lots l JOIN proxies p ON p.lot_id=l.id
       WHERE p.proxy_email=$1 AND p.revoked=false AND (p.meeting_id IS NULL OR p.meeting_id=$2 OR p.meeting_id=$4)`,
      [u.email, m.id, 'proxy', m.parent_id ?? '']);
    const seen = new Set(own.map(l => l.id));
    const lots = [...own, ...prox.filter(l => !seen.has(l.id))];
    const ci = await q('SELECT lot_id FROM checkins WHERE meeting_id=$1', [m.id]);
    return lots.map(l => ({ ...l, checked_in: ci.some(c => c.lot_id === l.id) }));
  }
  async function ctx(req, reply) {
    const u = await me(req);
    if (!u) { bad(reply, 401, 'login required'); return {}; }
    const m = await one('SELECT * FROM meetings WHERE id=$1', [req.params.id]);
    if (!m) { bad(reply, 404, 'meeting not found'); return {}; }
    return { u, m };
  }

  app.get('/orgs/:orgId/meetings', async (req, reply) => {
    if (!(await me(req))) return bad(reply, 401, 'login required');
    return { meetings: await q('SELECT * FROM meetings WHERE org_id=$1 ORDER BY id', [req.params.orgId]) };
  });
  app.post('/orgs/:orgId/meetings', async (req, reply) => {
    const u = await me(req);
    if (u?.role !== 'board') return bad(reply, 403, 'board only');
    const { title, quorum_steps = [50, 25], items = [] } = req.body;
    const id = randomUUID();
    await pool.query('INSERT INTO meetings (id,org_id,title,quorum_steps) VALUES ($1,$2,$3,$4)', [id, req.params.orgId, title, JSON.stringify(quorum_steps)]);
    for (const t of items) await pool.query('INSERT INTO items (id,meeting_id,title) VALUES ($1,$2,$3)', [randomUUID(), id, t]);
    await audit('meeting_created', { id, by: u.id });
    return reply.code(201).send({ id });
  });

  app.get('/meetings/:id', async (req, reply) => {
    const { u, m } = await ctx(req, reply); if (!u) return;
    const items = await q('SELECT * FROM items WHERE meeting_id=$1 ORDER BY title', [m.id]);
    for (const i of items) {
      i.tally = { yes: 0, no: 0, abstain: 0 };
      for (const r of await q('SELECT v.choice, SUM(l.weight) w FROM votes v JOIN lots l ON l.id=v.lot_id WHERE v.item_id=$1 GROUP BY v.choice', [i.id])) i.tally[r.choice] = +r.w;
      i.passed = i.tally.yes > i.tally.no;
      i.voted_lots = (await q('SELECT lot_id FROM votes WHERE item_id=$1', [i.id])).map(r => r.lot_id);
    }
    return { meeting: m, quorum: await quorum(m), items, lots: await actable(u, m), is_board: u.role === 'board' };
  });
  app.post('/meetings/:id/checkin', async (req, reply) => {
    const { u, m } = await ctx(req, reply); if (!u) return;
    if (m.status !== 'open') return bad(reply, 409, 'meeting is not open');
    const lot = (await actable(u, m)).find(l => l.id === req.body.lot_id);
    if (!lot) return bad(reply, 403, 'you cannot act for that lot');
    if (!lot.checked_in) {
      await pool.query('INSERT INTO checkins (meeting_id,lot_id,method,user_id) VALUES ($1,$2,$3,$4)', [m.id, lot.id, lot.via, u.id]);
      await audit('checkin', { meeting: m.id, lot: lot.id, by: u.id, via: lot.via });
    }
    return quorum(m);
  });
  app.post('/meetings/:id/proxy', async (req, reply) => {
    const { u, m } = await ctx(req, reply); if (!u) return;
    const lot = await one('SELECT * FROM lots WHERE id=$1 AND owner_user_id=$2', [req.body.lot_id, u.id]);
    if (!lot) return bad(reply, 403, 'not your lot');
    const email = String(req.body.proxy_email ?? '').trim().toLowerCase();
    if (!email.includes('@')) return bad(reply, 400, 'proxy_email required');
    await pool.query('UPDATE proxies SET revoked=true WHERE lot_id=$1 AND meeting_id=$2', [lot.id, m.id]);
    await pool.query('INSERT INTO proxies (id,lot_id,grantor_id,proxy_email,meeting_id) VALUES ($1,$2,$3,$4,$5)', [randomUUID(), lot.id, u.id, email, m.id]);
    await audit('proxy_granted', { meeting: m.id, lot: lot.id, to: email, by: u.id });
    return { ok: true };
  });
  app.post('/items/:id/vote', async (req, reply) => {
    const u = await me(req);
    if (!u) return bad(reply, 401, 'login required');
    const item = await one('SELECT * FROM items WHERE id=$1', [req.params.id]);
    if (!item) return bad(reply, 404, 'item not found');
    const m = await one('SELECT * FROM meetings WHERE id=$1', [item.meeting_id]);
    const { lot_id, choice } = req.body;
    if (!['yes', 'no', 'abstain'].includes(choice)) return bad(reply, 400, 'bad choice');
    if (m.status !== 'open') return bad(reply, 409, 'meeting is not open');
    if (!(await quorum(m)).met) return bad(reply, 409, 'no quorum: voting is blocked');
    const lot = (await actable(u, m)).find(l => l.id === lot_id);
    if (!lot) return bad(reply, 403, 'you cannot act for that lot');
    if (!lot.checked_in) return bad(reply, 409, 'lot is not checked in');
    if (await one('SELECT 1 FROM votes WHERE item_id=$1 AND lot_id=$2', [item.id, lot.id])) return bad(reply, 409, 'lot already voted');
    await pool.query('INSERT INTO votes (item_id,lot_id,choice,cast_by,via_proxy) VALUES ($1,$2,$3,$4,$5)', [item.id, lot.id, choice, u.id, lot.via === 'proxy']);
    await audit('vote', { item: item.id, lot: lot.id, choice, by: u.id, via: lot.via });
    return { ok: true };
  });

  const boardAction = (name, fn) => app.post(`/meetings/:id/${name}`, async (req, reply) => {
    const { u, m } = await ctx(req, reply); if (!u) return;
    if (u.role !== 'board') return bad(reply, 403, 'board only');
    const out = await fn(m, u, reply);
    if (out) await audit(name, { meeting: m.id, by: u.id });
    return out;
  });
  boardAction('open', async (m, u, r) => m.status !== 'scheduled' ? bad(r, 409, 'not scheduled')
    : (await pool.query("UPDATE meetings SET status='open' WHERE id=$1", [m.id]), { ok: true }));
  boardAction('close', async (m, u, r) => m.status !== 'open' ? bad(r, 409, 'not open')
    : (await pool.query("UPDATE meetings SET status='closed' WHERE id=$1", [m.id]), { ok: true }));
  // No quorum? Adjourn: spawn the continuation meeting under the next (lower) quorum requirement.
  boardAction('adjourn', async (m, u, r) => {
    const qr = await quorum(m);
    if (m.status !== 'open') return bad(r, 409, 'not open');
    if (qr.met) return bad(r, 409, 'quorum is met; nothing to adjourn');
    if (!qr.has_next_step) return bad(r, 409, 'no further reduced-quorum step configured');
    const id = randomUUID();
    await pool.query('INSERT INTO meetings (id,org_id,title,quorum_steps,step,parent_id) VALUES ($1,$2,$3,$4,$5,$6)',
      [id, m.org_id, `${m.title} (adjourned)`, m.quorum_steps, m.step + 1, m.id]);
    for (const i of await q('SELECT * FROM items WHERE meeting_id=$1', [m.id])) await pool.query('INSERT INTO items (id,meeting_id,title) VALUES ($1,$2,$3)', [randomUUID(), id, i.title]);
    await pool.query("UPDATE meetings SET status='adjourned' WHERE id=$1", [m.id]);
    return { ok: true, next_meeting_id: id };
  });

  app.get('/audit/verify', async () => {
    let prev = null;
    for (const r of await q('SELECT * FROM audit ORDER BY id')) {
      const h = createHash('sha256').update((prev ?? '') + r.type + r.detail).digest('hex');
      if (h !== r.hash || r.prev_hash !== prev) return { ok: false, broken_at: r.id };
      prev = r.hash;
    }
    return { ok: true };
  });
}
