// Repairs: from a request to a contractor, quotes, the board's approval, a visit, and what it cost in the end.
// The board sees every quote. The person who reported it sees the approved work. Every owner sees the approved work and
// its cost in the board's own wording, never the request, its unit or who reported it.
// LEGAL (Texas): whether a board may approve spending outside an open meeting, which spending needs one, and what a board
// member with an interest in a contractor must do, depend on the statute and the bylaws. Fixlog counts approvals and
// records them. It does not decide whether they were enough.
import { randomUUID } from 'node:crypto';
import { localDay } from './dues.js';
import { registerBids } from './bids.js';

const text = (s, max) => typeof s === 'string' && s.trim().length > 0 && s.trim().length <= max;
const optional = (s, max) => s === undefined || s === null || (typeof s === 'string' && s.trim().length <= max);
const cents = (n) => typeof n === 'number' && n >= 0 && n <= 2e7 ? Math.round(n * 100) : null;
const isDay = (s) => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) && !isNaN(new Date(s)) && new Date(s).toISOString().slice(0, 10) === s;
const usd = (c) => (c / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

export function registerRepairs(app, { pool, me, access, audit, log, alert, setStatus, isRepair, sendStored, mail }) {
  const q = async (s, p = []) => (await pool.query(s, p)).rows;
  const one = async (s, p) => (await q(s, p))[0];
  const bad = (reply, code, error) => reply.code(code).send({ error });
  // One change at a time, so two people pressing Approve together can't approve two quotes for the same job.
  let tail = Promise.resolve();
  const oneAtATime = (fn) => (req, reply) => { const run = tail.then(() => fn(req, reply)); tail = run.catch(() => {}); return run; };

  const boardOf = async (org) => (await q('SELECT email FROM org_board WHERE org_id=$1 ORDER BY email', [org])).map(r => r.email);
  const needed = (amount, limit, size) => amount <= limit ? 1 : Math.floor(size / 2) + 1;
  // Someone who has left the board no longer counts towards an approval that is still open.
  const approvers = async (job, emails) => (await q('SELECT email FROM job_approvals WHERE job_id=$1 ORDER BY created_at', [job.id])).map(r => r.email).filter(e => emails.includes(e));
  const active = (j) => j.approved_at && !j.finished_on && !j.cancelled_at;
  const activeJob = async (ticketId) => (await q('SELECT * FROM jobs WHERE ticket_id=$1', [ticketId])).find(active);

  const shown = (j) => ({ id: j.id, contractor: j.contractor, summary: j.summary, approved_cents: j.approved_at ? j.amount_cents : null, visit_on: j.visit_on, visit_window: j.visit_window,
    finished_on: j.finished_on, final_cents: j.final_cents, over_reason: j.over_reason, fixed: j.fixed, emergency: !!j.emergency });
  // What one request's page needs. u: the person looking.
  async function repairFor(t, u) {
    if (!isRepair(t)) return null;
    const jobs = (await q('SELECT * FROM jobs WHERE ticket_id=$1 ORDER BY created_at, id', [t.id])).filter(j => !j.cancelled_at);
    if (u.role !== 'board') {
      const list = jobs.filter(j => j.approved_at).map(shown);
      // Someone who rents sees who is coming and when. What it costs is for the owners, who pay for it.
      return { jobs: u.role === 'resident' ? list.map(({ approved_cents, final_cents, over_reason, ...j }) => j) : list };
    }
    const emails = await boardOf(t.org_id), { repair_limit_cents: limit } = await one('SELECT repair_limit_cents FROM orgs WHERE id=$1', [t.org_id]);
    const contractors = await q('SELECT * FROM contractors WHERE org_id=$1 ORDER BY name', [t.org_id]), list = [];
    for (const j of jobs) {
      const by = await approvers(j, emails), c = contractors.find(x => x.id === j.contractor_id);
      list.push({ ...shown(j), amount_cents: j.amount_cents, note: j.note, approvals: by, needed: needed(j.amount_cents, limit, emails.length), mine: by.includes(u.email), emergency_reason: j.emergency,
        phone: c?.phone ?? null, email: c?.email ?? null, insured_until: c?.insured_until ?? null });
    }
    return { jobs: list, bids: await bids.bidsFor(t.id), contractors: contractors.filter(c => !c.archived).map(({ name, trade }) => ({ name, trade })) };
  }

  // Loads the request (or a job and its request) for a board member. Everyone else gets the same answer as for a missing one.
  const load = (find) => async (req, reply) => {
    if (!(await me(req))) { bad(reply, 401, 'login required'); return {}; }
    const { job, t } = await find(req.params.id), u = t && await me(req, t.org_id);
    if (!t || u.role !== 'board') { bad(reply, 404, 'not found'); return {}; }
    if (!isRepair(t)) { bad(reply, 409, 'only a request for a repair can have quotes'); return {}; }
    return { u, t, job };
  };
  const ticketById = (id) => one('SELECT * FROM tickets WHERE id=$1', [id]);
  const onTicket = load(async (id) => ({ t: await ticketById(id) }));
  const onJob = load(async (id) => { const job = await one('SELECT * FROM jobs WHERE id=$1 AND cancelled_at IS NULL', [id]); return { job, t: job && await ticketById(job.ticket_id) }; });
  const note = (type, u, job, title) => audit(type, { org: job.org_id, id: job.id, by: u?.id, title });

  // The contractor with this name, added to the list if they are new.
  async function contractorNamed(org, name) {
    let c = (await q('SELECT * FROM contractors WHERE org_id=$1', [org])).find(x => x.name.toLowerCase() === name.toLowerCase());
    if (!c) await pool.query('INSERT INTO contractors (id,org_id,name) VALUES ($1,$2,$3)', [(c = { id: randomUUID(), name }).id, org, name]);
    else if (c.archived) await pool.query('UPDATE contractors SET archived=false WHERE id=$1', [c.id]);
    return c;
  }
  // u: the board member who typed it in, or null when the contractor sent it themselves.
  async function addQuote(t, c, { summary, price, note: words }, u) {
    const job = { id: randomUUID(), org_id: t.org_id };
    await pool.query('INSERT INTO jobs (id,org_id,ticket_id,contractor_id,contractor,summary,amount_cents,note,created_by,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
      [job.id, t.org_id, t.id, c.id, c.name, summary.trim(), price, words?.trim() || null, u?.id ?? 'contractor', new Date().toISOString()]);
    await note(u ? 'quote_added' : 'quote_received', u, job, `${c.name}, ${usd(price)}`);
    await alert(t.id, 'board', 'Quote to approve', u?.id);
    return job.id;
  }

  app.post('/tickets/:id/quotes', oneAtATime(async (req, reply) => {
    const { u, t } = await onTicket(req, reply); if (!t) return;
    const b = req.body ?? {}, amount = cents(b.amount);
    if (t.status === 'done') return bad(reply, 409, 'this request is done');
    if (!text(b.contractor, 200)) return bad(reply, 400, 'say who the quote is from (200 characters at most)');
    if (!text(b.summary, 140)) return bad(reply, 400, 'say what they will do (140 characters at most)');
    if (amount === null) return bad(reply, 400, 'enter the amount in dollars');
    if (!optional(b.note, 1000)) return bad(reply, 400, 'the note is too long (1000 characters at most)');
    const c = await contractorNamed(t.org_id, b.contractor.trim());
    return reply.code(201).send({ id: await addQuote(t, c, { summary: b.summary, price: amount, note: b.note }, u) });
  }));

  // A quote never changes once it is added, so nobody can approve one price and find another. Remove it and add a new one.
  app.delete('/quotes/:id', oneAtATime(async (req, reply) => {
    const { u, job } = await onJob(req, reply); if (!job) return;
    if (job.approved_at) return bad(reply, 409, 'this quote is already approved');
    await pool.query('UPDATE jobs SET cancelled_at=$1 WHERE id=$2', [new Date().toISOString(), job.id]);
    await note('quote_removed', u, job, `${job.contractor}, ${usd(job.amount_cents)}`);
    return { ok: true };
  }));

  app.post('/quotes/:id/approve', oneAtATime(async (req, reply) => {
    const { u, t, job } = await onJob(req, reply); if (!job) return;
    const emergency = req.body?.emergency;
    if (job.approved_at) return bad(reply, 409, 'this quote is already approved');
    if (t.status === 'done') return bad(reply, 409, 'this request is done');
    if (await activeJob(t.id)) return bad(reply, 409, 'another quote is already approved for this request');
    if (emergency !== undefined && !text(emergency, 500)) return bad(reply, 400, 'say why it can not wait (500 characters at most)');
    if (emergency && !t.urgent) return bad(reply, 409, 'mark the request urgent first');
    const now = new Date().toISOString(), title = `${job.contractor}, ${usd(job.amount_cents)}`, emails = await boardOf(t.org_id);
    const before = await approvers(job, emails);
    if (!before.includes(u.email)) {
      await pool.query('DELETE FROM job_approvals WHERE job_id=$1 AND email=$2', [job.id, u.email]);
      await pool.query('INSERT INTO job_approvals (job_id,email,created_at) VALUES ($1,$2,$3)', [job.id, u.email, now]);
      await note('quote_approval', u, job, title);
    }
    const { repair_limit_cents: limit } = await one('SELECT repair_limit_cents FROM orgs WHERE id=$1', [t.org_id]);
    const have = (await approvers(job, emails)).length, need = needed(job.amount_cents, limit, emails.length);
    if (!emergency && have < need) return { approved: false, approvals: have, needed: need };
    // An emergency is only recorded as one when it skipped approvals that were still missing.
    await pool.query('UPDATE jobs SET approved_at=$1, emergency=$2 WHERE id=$3', [now, have < need ? emergency.trim() : null, job.id]);
    await note(have < need ? 'repair_emergency' : 'repair_approved', u, job, have < need ? `${title}. ${emergency.trim()}` : title);
    await log(t.id, 'repair_approved', `${job.summary}, by ${job.contractor}`);
    await alert(t.id, 'board', have < need ? 'Approved as an emergency' : 'Quote approved', u.id);
    return { approved: true, approvals: have, needed: need };
  }));
  app.post('/quotes/:id/unapprove', oneAtATime(async (req, reply) => {
    const { u, job } = await onJob(req, reply); if (!job) return;
    if (job.approved_at) return bad(reply, 409, 'this quote is already approved');
    await pool.query('DELETE FROM job_approvals WHERE job_id=$1 AND email=$2', [job.id, u.email]);
    await note('quote_unapproved', u, job, `${job.contractor}, ${usd(job.amount_cents)}`);
    return { ok: true };
  }));

  const working = async (req, reply) => {
    const x = await onJob(req, reply);
    if (x.job && !active(x.job)) { bad(reply, 409, x.job.finished_on ? 'this work is already finished' : 'the board has not approved this quote yet'); return {}; }
    return x;
  };
  app.post('/jobs/:id/visit', oneAtATime(async (req, reply) => {
    const { u, t, job } = await working(req, reply); if (!job) return;
    const problem = await bookVisit(t, job, req.body ?? {}, u);
    return problem ? bad(reply, 400, problem) : { ok: true };
  }));
  // Returns what is wrong with it, or nothing once it is booked. u is null when the contractor books it.
  async function bookVisit(t, job, { on, window }, u) {
    if (!isDay(on) || on < localDay() || new Date(on) > Date.now() + 366 * 864e5) return 'choose a date from today to a year from now';
    if (!optional(window, 60)) return 'the time is too long (60 characters at most)';
    const at = window?.trim() || null, words = new Date(`${on}T12:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' }) + (at ? `, ${at}` : '');
    await pool.query('UPDATE jobs SET visit_on=$1, visit_window=$2 WHERE id=$3', [on, at, job.id]);
    await setStatus(t, 'scheduled', u ?? {}, { quiet: true });
    await log(t.id, 'visit_set', `${job.contractor}, ${words}`);
    await alert(t.id, 'owner', `${job.visit_on ? 'Visit moved to' : 'Visit on'} ${words}`, u?.id);
  }

  app.post('/jobs/:id/finish', oneAtATime(async (req, reply) => {
    const { u, t, job } = await working(req, reply); if (!job) return;
    const { cost, reason, fixed } = req.body ?? {}, final = cents(cost), over = final > job.amount_cents;
    if (final === null) return bad(reply, 400, 'enter what it cost in dollars');
    if (typeof fixed !== 'boolean') return bad(reply, 400, 'say whether it is fixed');
    if (over && !text(reason, 300)) return bad(reply, 400, 'it cost more than was approved, so say why (300 characters at most)');
    await pool.query('UPDATE jobs SET finished_on=$1, final_cents=$2, over_reason=$3, fixed=$4 WHERE id=$5', [localDay(), final, over ? reason.trim() : null, fixed, job.id]);
    await note('repair_finished', u, job, `${job.contractor}, ${usd(final)}${over ? `, over the ${usd(job.amount_cents)} approved` : ''}`);
    await log(t.id, 'repair_finished', `${job.summary}, ${usd(final)}`);
    if (fixed) await setStatus({ ...t, status: (await ticketById(t.id)).status }, 'done', u);
    else if (t.status === 'scheduled') await setStatus(t, 'acknowledged', u);
    return { ok: true };
  }));

  app.post('/jobs/:id/cancel', oneAtATime(async (req, reply) => {
    const { u, t, job } = await working(req, reply); if (!job) return;
    if (!text(req.body?.reason, 300)) return bad(reply, 400, 'say why (300 characters at most)');
    const reason = req.body.reason.trim();
    await pool.query('UPDATE jobs SET cancelled_at=$1 WHERE id=$2', [new Date().toISOString(), job.id]);
    await note('repair_cancelled', u, job, `${job.contractor}. ${reason}`);
    await log(t.id, 'repair_cancelled', `${job.contractor}. ${reason}`);
    if (t.status === 'scheduled') await setStatus(t, 'acknowledged', u);
    await alert(t.id, 'owner', 'The planned repair was cancelled', u.id);
    return { ok: true };
  }));

  // Every owner's view of the work. Board members also get what is waiting for approval, and links to each request.
  app.get('/orgs/:orgId/repairs', async (req, reply) => {
    const org = req.params.orgId, u = await access(req, reply, org); if (!u) return;
    const board = u.role === 'board', all = (await q('SELECT j.*, t.category, t.title, t.status FROM jobs j JOIN tickets t ON t.id=j.ticket_id WHERE j.org_id=$1 ORDER BY j.created_at DESC, j.id', [org])).filter(j => !j.cancelled_at);
    const row = (j) => ({ ...shown(j), type: j.category, ...(board ? { ticket_id: j.ticket_id } : {}) }), done = all.filter(j => j.finished_on), year = localDay().slice(0, 4);
    const out = { year, spent_cents: done.filter(j => j.finished_on.startsWith(year)).reduce((s, j) => s + j.final_cents, 0), committed_cents: all.filter(active).reduce((s, j) => s + j.amount_cents, 0),
      active: all.filter(active).map(row).sort((a, b) => (a.visit_on ?? '9').localeCompare(b.visit_on ?? '9')), finished: done.map(row).sort((a, b) => b.finished_on.localeCompare(a.finished_on)) };
    if (!board) return out;
    const emails = await boardOf(org), { repair_limit_cents: limit } = await one('SELECT repair_limit_cents FROM orgs WHERE id=$1', [org]), busy = new Set(all.filter(active).map(j => j.ticket_id)), waiting = [];
    for (const j of all.filter(j => !j.approved_at && j.status !== 'done' && !busy.has(j.ticket_id))) {
      const by = await approvers(j, emails);
      waiting.push({ ...row(j), title: j.title, amount_cents: j.amount_cents, approvals: by.length, needed: needed(j.amount_cents, limit, emails.length), mine: by.includes(u.email) });
    }
    return { ...out, waiting };
  });

  app.get('/orgs/:orgId/contractors', async (req, reply) => {
    if (!(await access(req, reply, req.params.orgId, ['board']))) return;
    const jobs = await q('SELECT contractor_id, final_cents, finished_on FROM jobs WHERE org_id=$1 AND finished_on IS NOT NULL', [req.params.orgId]);
    return { contractors: (await q('SELECT * FROM contractors WHERE org_id=$1 AND archived=false ORDER BY name', [req.params.orgId])).map(({ org_id, archived, ...c }) => {
      const mine = jobs.filter(j => j.contractor_id === c.id);
      return { ...c, jobs: mine.length, paid_cents: mine.reduce((s, j) => s + j.final_cents, 0) };
    }) };
  });
  const save = oneAtATime(async (req, reply) => {
    const org = req.params.orgId, id = req.params.id, u = await access(req, reply, org, ['board']); if (!u) return;
    const b = req.body ?? {}, all = await q('SELECT * FROM contractors WHERE org_id=$1', [org]);
    if (id && !all.some(c => c.id === id)) return bad(reply, 404, 'not found');
    if (!text(b.name, 200)) return bad(reply, 400, 'name is required (200 characters at most)');
    if (!['trade', 'phone', 'email'].every(k => optional(b[k], 200))) return bad(reply, 400, 'that is too long (200 characters at most)');
    if (b.insured_until && !isDay(b.insured_until)) return bad(reply, 400, 'that date is not valid');
    if (all.some(c => c.id !== id && !c.archived && c.name.toLowerCase() === b.name.trim().toLowerCase())) return bad(reply, 409, 'that contractor is already listed');
    const v = [b.name.trim(), b.trade?.trim() || null, b.phone?.trim() || null, b.email?.trim() || null, b.insured_until || null], key = id ?? randomUUID();
    if (id) await pool.query('UPDATE contractors SET name=$1, trade=$2, phone=$3, email=$4, insured_until=$5 WHERE id=$6', [...v, id]);
    else await pool.query('INSERT INTO contractors (id,org_id,name,trade,phone,email,insured_until) VALUES ($6,$7,$1,$2,$3,$4,$5)', [...v, key, org]);
    await audit(id ? 'contractor_changed' : 'contractor_added', { org, id: key, by: u.id, title: v[0] });
    return reply.code(id ? 200 : 201).send({ id: key });
  });
  app.post('/orgs/:orgId/contractors', save);
  app.put('/orgs/:orgId/contractors/:id', save);
  // Taken off the list, but kept on the jobs they did.
  app.delete('/orgs/:orgId/contractors/:id', oneAtATime(async (req, reply) => {
    const org = req.params.orgId, u = await access(req, reply, org, ['board']); if (!u) return;
    const [c] = await q('UPDATE contractors SET archived=true WHERE id=$1 AND org_id=$2 RETURNING *', [req.params.id, org]);
    if (!c) return bad(reply, 404, 'not found');
    await audit('contractor_removed', { org, id: c.id, by: u.id, title: c.name });
    return { ok: true };
  }));

  const bids = registerBids(app, { pool, audit, log, alert, sendStored, mail, repairs: { oneAtATime, load, ticketById, onTicket, activeJob, contractorNamed, addQuote, bookVisit, setStatus, cents } });
  return { repairFor, activeJob, oneAtATime, demoBid: bids.demoBid };
}
