// Known problems: what the board already knows is broken, so neighbors can see it, say "I have this too", and follow it
// instead of each filing the same report. A big one becomes a large project, with a budget, steps and dates.
// Requests join a problem, and the prices, visits and costs on them show up here, so nothing is typed twice.
// People who live here see only what the board wrote and how many people it affects. Never who reported it, or their unit.
// LEGAL (Texas): what a board writes about a defect can matter in a dispute, an insurance claim or a sale, and paying for
// a large project may need notice or a vote of the owners. Fixlog shows what the board enters. It does not check it.
import { randomUUID } from 'node:crypto';
import { localDay } from './dues.js';

const text = (s, max) => typeof s === 'string' && s.trim().length > 0 && s.trim().length <= max;
const optional = (s, max) => s === undefined || s === null || (typeof s === 'string' && s.trim().length <= max);
const isDay = (s) => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) && !isNaN(new Date(s)) && new Date(s).toISOString().slice(0, 10) === s;
const SHOWN_DAYS = 60; // how long a fixed problem stays on the list
export const PAID_FROM = ['Dues', 'Reserves', 'Special assessment', 'Insurance', 'Not decided yet'];

export function registerProblems(app, { pool, me, access, audit, log, alert, setStatus, isRepair, categoriesFor, getOrg, suggestType, endOfDay, oneAtATime }) {
  const EVERYONE = ['board', 'owner', 'resident'];
  const q = async (s, p = []) => (await pool.query(s, p)).rows;
  const one = async (s, p) => (await q(s, p))[0];
  const bad = (reply, code, error) => reply.code(code).send({ error });
  const active = (j) => j.approved_at && !j.finished_on && !j.cancelled_at;

  // Everything about these problems that any one person may see. u: the person looking.
  async function view(list, u, org) {
    if (!list.length) return [];
    const mine = (rows) => (id) => rows.filter(r => r.problem_id === id), board = u.role === 'board';
    const of = (table, order) => q(`SELECT x.* FROM ${table} x JOIN problems p ON p.id=x.problem_id WHERE p.org_id=$1 ORDER BY ${order}`, [org]).then(mine);
    const [people, steps, updates] = [await of('problem_people', 'x.created_at'), await of('problem_steps', 'x.pos'), await of('problem_updates', 'x.created_at DESC, x.id')];
    const tickets = mine(await q('SELECT t.id, t.title, t.status, t.on_behalf, t.problem_id, t.created_by_board, w.email FROM tickets t LEFT JOIN users w ON w.id=t.user_id WHERE t.org_id=$1 AND t.problem_id IS NOT NULL ORDER BY t.created_at', [org]));
    const jobs = (await q('SELECT j.*, t.problem_id FROM jobs j JOIN tickets t ON t.id=j.ticket_id WHERE j.org_id=$1 AND t.problem_id IS NOT NULL ORDER BY j.created_at, j.id', [org])).filter(j => !j.cancelled_at);
    const asked = new Set((await q('SELECT t.problem_id FROM bids b JOIN tickets t ON t.id=b.ticket_id WHERE b.org_id=$1 AND b.cancelled_at IS NULL AND t.problem_id IS NOT NULL', [org])).map(b => b.problem_id));
    return list.map(p => {
      const own = tickets(p.id), work = jobs.filter(j => j.problem_id === p.id), approved = work.filter(j => j.approved_at), now = approved.filter(active);
      const reported = own.filter(t => !t.created_by_board), who = new Set([...people(p.id).map(x => x.email), ...reported.map(t => t.on_behalf ? `call ${t.id}` : t.email)]);
      const visit = now.map(j => j.visit_on).filter(Boolean).sort()[0] ?? null;
      return {
        id: p.id, title: p.title, body: p.body, place: p.place, project: p.project, target_on: p.target_on, created_at: p.created_at, closed_at: p.closed_at,
        people: who.size, mine: who.has(u.email), reported: reported.some(t => !t.on_behalf && t.email === u.email),
        stage: p.closed_at ? 'fixed' : now.length ? 'booked' : asked.has(p.id) || work.some(j => !j.approved_at) ? 'prices' : 'looking', visit_on: visit,
        steps: steps(p.id).map(({ id, title, due_on, done_on }) => ({ id, title, due_on, done_on })), updates: updates(p.id).map(({ id, body, created_at }) => ({ id, body, created_at })),
        work: approved.map(j => ({ id: j.id, summary: j.summary, contractor: j.contractor, visit_on: j.visit_on, visit_window: j.visit_window, finished_on: j.finished_on, fixed: j.fixed, emergency: !!j.emergency, ...(u.role === 'resident' ? {} : { approved_cents: j.amount_cents, final_cents: j.final_cents, over_reason: j.over_reason }) })),
        // What it costs is for the people who pay for it.
        ...(u.role === 'resident' ? {} : { budget_cents: p.budget_cents === null ? null : Number(p.budget_cents), paid_from: p.paid_from,
          spent_cents: approved.filter(j => j.finished_on).reduce((s, j) => s + j.final_cents, 0), committed_cents: now.reduce((s, j) => s + j.amount_cents, 0) }),
        ...(board ? { requests: own.map(({ id, title, status }) => ({ id, title, status })) } : {}),
      };
    });
  }

  app.get('/orgs/:orgId/problems', async (req, reply) => {
    const org = req.params.orgId, u = await access(req, reply, org, EVERYONE); if (!u) return;
    const list = (await q('SELECT * FROM problems WHERE org_id=$1 ORDER BY created_at DESC, id', [org])).filter(p => p.project || !p.closed_at || Date.now() - new Date(p.closed_at) < SHOWN_DAYS * 864e5);
    return { problems: (await view(list, u, org)).sort((a, b) => !!a.closed_at - !!b.closed_at || b.people - a.people), paid_from: PAID_FROM };
  });

  // Loads a problem for someone who lives or owns there. The board list holds what only the board may do.
  const load = (roles, fn) => oneAtATime(async (req, reply) => {
    if (!(await me(req))) return bad(reply, 401, 'login required');
    const p = await one('SELECT * FROM problems WHERE id=$1', [req.params.id]), u = p && await me(req, p.org_id);
    return p && roles.includes(u?.role) ? fn(req, reply, p, u) : bad(reply, 404, 'not found');
  });
  const anyone = (fn) => load(EVERYONE, fn), boardOnly = (fn) => load(['board'], fn);
  const note = (type, u, p, title = p.title) => audit(type, { org: p.org_id, id: p.id, by: u.id, title });
  const linked = (p) => q('SELECT * FROM tickets WHERE problem_id=$1', [p.id]);

  app.get('/problems/:id', anyone(async (req, reply, p, u) => {
    const [problem] = await view([p], u, p.org_id);
    if (u.role !== 'board') return { problem };
    const loose = (await q("SELECT id, title, category FROM tickets WHERE org_id=$1 AND kind='request' AND status<>'done' AND problem_id IS NULL ORDER BY created_at DESC", [p.org_id]));
    return { problem, paid_from: PAID_FROM, loose: loose.filter(t => isRepair({ ...t, kind: 'request' })).map(({ id, title }) => ({ id, title })) };
  }));

  // The words and numbers the board can set. Returns what is wrong, or the cleaned-up values.
  function check(b) {
    if (!text(b.title, 120)) return 'say what is wrong in one line (120 characters at most)';
    if (!optional(b.body, 2000)) return 'that is too long (2000 characters at most)';
    if (!optional(b.place, 200)) return 'the place is too long (200 characters at most)';
    if (b.budget != null && !(typeof b.budget === 'number' && b.budget >= 0 && b.budget <= 1e8)) return 'enter the budget in dollars';
    if (b.paid_from != null && !PAID_FROM.includes(b.paid_from)) return 'choose where the money comes from';
    if (b.target_on && !isDay(b.target_on)) return 'that date is not valid';
    const project = b.project === true;
    return { project, values: [b.title.trim(), b.body?.trim() || null, b.place?.trim() || null, project, project && b.budget != null ? Math.round(b.budget * 100) : null, project ? b.paid_from ?? null : null, project ? b.target_on || null : null] };
  }
  async function join(p, t, u) {
    await pool.query('UPDATE tickets SET problem_id=$1 WHERE id=$2', [p.id, t.id]);
    await log(t.id, 'problem_joined', p.title);
    if (t.status === 'submitted') await setStatus(t, 'acknowledged', u); // telling them it is known is an answer
    await alert(t.id, 'owner', 'The board knows about this, and you can follow it', u.id);
  }
  const joinable = async (org, id) => { const t = await one('SELECT * FROM tickets WHERE id=$1 AND org_id=$2', [id, org]); return t && isRepair(t) ? t : null; };

  app.post('/orgs/:orgId/problems', oneAtATime(async (req, reply) => {
    const org = req.params.orgId, u = await access(req, reply, org, ['board']); if (!u) return;
    const b = req.body ?? {}, c = check(b), t = b.ticket_id ? await joinable(org, b.ticket_id) : null;
    if (typeof c === 'string') return bad(reply, 400, c);
    if (b.ticket_id && !t) return bad(reply, 404, 'request not found');
    if (t?.problem_id) return bad(reply, 409, 'this request is already part of a known problem');
    const p = { id: randomUUID(), org_id: org, title: c.values[0] };
    await pool.query('INSERT INTO problems (id,org_id,created_by,created_at,title,body,place,project,budget_cents,paid_from,target_on) VALUES ($8,$9,$10,$11,$1,$2,$3,$4,$5,$6,$7)', [...c.values, p.id, org, u.id, new Date().toISOString()]);
    await note(c.project ? 'project_added' : 'problem_added', u, p);
    if (t) await join(p, t, u);
    return reply.code(201).send({ id: p.id });
  }));
  app.put('/problems/:id', boardOnly(async (req, reply, p, u) => {
    const c = check(req.body ?? {});
    if (typeof c === 'string') return bad(reply, 400, c);
    await pool.query('UPDATE problems SET title=$1, body=$2, place=$3, project=$4, budget_cents=$5, paid_from=$6, target_on=$7 WHERE id=$8', [...c.values, p.id]);
    await note('problem_changed', u, p, c.values[0]);
    return { ok: true };
  }));

  app.post('/problems/:id/too', anyone(async (req, reply, p, u) => {
    if (p.closed_at) return bad(reply, 409, 'this is marked fixed. If it is not, report it again');
    if (!(await one('SELECT email FROM problem_people WHERE problem_id=$1 AND email=$2', [p.id, u.email])))
      await pool.query('INSERT INTO problem_people (problem_id,email,created_at) VALUES ($1,$2,$3)', [p.id, u.email, new Date().toISOString()]);
    return { people: (await view([p], u, p.org_id))[0].people };
  }));
  app.delete('/problems/:id/too', anyone(async (req, reply, p, u) => {
    await pool.query('DELETE FROM problem_people WHERE problem_id=$1 AND email=$2', [p.id, u.email]);
    return { people: (await view([p], u, p.org_id))[0].people };
  }));

  app.post('/problems/:id/updates', boardOnly(async (req, reply, p, u) => {
    if (!text(req.body?.body, 1000)) return bad(reply, 400, 'write the update (1000 characters at most)');
    await pool.query('INSERT INTO problem_updates (id,problem_id,body,created_at) VALUES ($1,$2,$3,$4)', [randomUUID(), p.id, req.body.body.trim(), new Date().toISOString()]);
    await note('problem_update', u, p);
    for (const t of await linked(p)) if (t.status !== 'done') await alert(t.id, 'owner', `Update from the board: ${req.body.body.trim().replace(/\s+/g, ' ').slice(0, 140)}`, u.id);
    return reply.code(201).send({ ok: true });
  }));
  // The whole list of steps at once. A step keeps its id, so its finish date is the day it was ticked, not the day of the last save.
  app.put('/problems/:id/steps', boardOnly(async (req, reply, p, u) => {
    const list = req.body?.steps;
    if (!Array.isArray(list) || list.length > 30) return bad(reply, 400, '30 steps at most');
    if (!list.every(s => s && text(s.title, 120) && (!s.due_on || isDay(s.due_on)))) return bad(reply, 400, 'each step needs a name (120 characters at most), and a real date if it has one');
    const old = new Map((await q('SELECT * FROM problem_steps WHERE problem_id=$1', [p.id])).map(s => [s.id, s]));
    await pool.query('DELETE FROM problem_steps WHERE problem_id=$1', [p.id]);
    for (const [n, s] of list.entries()) {
      const was = old.get(s.id);
      old.delete(s.id); // the same id twice is two steps
      await pool.query('INSERT INTO problem_steps (id,problem_id,pos,title,due_on,done_on) VALUES ($1,$2,$3,$4,$5,$6)', [was?.id ?? randomUUID(), p.id, n, s.title.trim(), s.due_on || null, s.done === true ? was?.done_on ?? localDay() : null]);
    }
    await note('project_steps', u, p);
    return { ok: true };
  }));

  app.post('/problems/:id/requests', boardOnly(async (req, reply, p, u) => {
    const t = await joinable(p.org_id, req.body?.ticket_id);
    if (!t) return bad(reply, 404, 'request not found');
    if (t.problem_id) return bad(reply, 409, 'this request is already part of a known problem');
    if (p.closed_at) return bad(reply, 409, 'this problem is marked fixed');
    await join(p, t, u);
    await note('problem_joined', u, p);
    return { ok: true };
  }));
  app.delete('/problems/:id/requests/:ticketId', boardOnly(async (req, reply, p, u) => {
    const [t] = await q('UPDATE tickets SET problem_id=NULL WHERE id=$1 AND problem_id=$2 RETURNING id', [req.params.ticketId, p.id]);
    if (!t) return bad(reply, 404, 'request not found');
    await log(t.id, 'problem_left', p.title);
    await note('problem_left', u, p);
    return { ok: true };
  }));
  // A piece of the work that needs a contractor. It is an ordinary request from the board, so prices, approval, the visit and
  // the cost go the way they always do. A project can have several under way at once.
  app.post('/problems/:id/work', boardOnly(async (req, reply, p, u) => {
    if (!text(req.body?.title, 140)) return bad(reply, 400, 'say what needs doing (140 characters at most)');
    if (p.closed_at) return bad(reply, 409, 'this problem is marked fixed');
    const id = randomUUID(), org = await getOrg(p.org_id), title = req.body.title.trim(), now = Date.now(), types = categoriesFor(org);
    const kind = suggestType(title, types), type = kind === 'Other' ? (await linked(p))[0]?.category ?? suggestType(p.title, types) : kind, by = p.target_on && p.target_on >= localDay() ? new Date(`${p.target_on}T12:00Z`).getTime() : now + org.fix_days * 864e5;
    await pool.query("INSERT INTO tickets (id,org_id,title,category,status,user_id,requester_name,requester_contact,due_at,fix_by,problem_id,created_by_board) VALUES ($1,$2,$3,$4,'acknowledged',$5,$6,$7,$8,$9,$10,true)",
      [id, p.org_id, title, type, u.id, u.name, u.email, new Date(now + org.sla_hours * 36e5).toISOString(), endOfDay(by).toISOString(), p.id]);
    await log(id, 'created', 'by the board');
    await note('project_work', u, p, `${p.title}: ${title}`);
    return reply.code(201).send({ id });
  }));

  // Marks it fixed, and closes every request that joined it, so everyone hears at once.
  app.post('/problems/:id/fix', boardOnly(async (req, reply, p, u) => {
    if (p.closed_at) return bad(reply, 409, 'this is already marked fixed');
    const open = (await linked(p)).filter(t => t.status !== 'done');
    for (const t of open) if ((await q('SELECT * FROM jobs WHERE ticket_id=$1', [t.id])).some(active)) return bad(reply, 409, 'a contractor is still booked for this. Finish or cancel that work first');
    await pool.query('UPDATE problems SET closed_at=$1 WHERE id=$2', [new Date().toISOString(), p.id]);
    for (const t of open) await setStatus(t, 'done', u);
    await note('problem_fixed', u, p);
    return { closed: open.length };
  }));
  app.post('/problems/:id/reopen', boardOnly(async (req, reply, p, u) => {
    if (!p.closed_at) return bad(reply, 409, 'this is still open');
    await pool.query('UPDATE problems SET closed_at=NULL WHERE id=$1', [p.id]);
    await note('problem_reopened', u, p);
    return { ok: true };
  }));

  return { problemOf: async (t) => t.problem_id ? await one('SELECT id, title, body, place, project FROM problems WHERE id=$1', [t.problem_id]) ?? null : null };
}
