// Asking contractors for a price. The board writes what the job is and picks who to ask, and each contractor gets a
// private link: they see the job, send a price or say no, and book the visit if they are chosen. No account.
// A link shows only what the board wrote and the photos it picked. Never who reported the problem, their unit, their
// messages, or what anyone else would charge.
import { randomBytes, randomUUID } from 'node:crypto';
import { localDay } from './dues.js';

const text = (s, max) => typeof s === 'string' && s.trim().length > 0 && s.trim().length <= max;
const optional = (s, max) => s === undefined || s === null || (typeof s === 'string' && s.trim().length <= max);
const isDay = (s) => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) && !isNaN(new Date(s)) && new Date(s).toISOString().slice(0, 10) === s;

export function registerBids(app, { pool, audit, log, alert, repairs, sendStored, mail }) {
  const { oneAtATime, load, ticketById, onTicket, activeJob, contractorNamed, addQuote, bookVisit, cents } = repairs;
  const q = async (s, p = []) => (await pool.query(s, p)).rows;
  const one = async (s, p) => (await q(s, p))[0];
  const bad = (reply, code, error) => reply.code(code).send({ error });

  const onBid = load(async (id) => { const b = await one('SELECT * FROM bids WHERE id=$1 AND cancelled_at IS NULL', [id]); return { job: b, t: b && await ticketById(b.ticket_id) }; });

  // Where a bid stands, for the board and for the contractor.
  async function stateOf(b) {
    const job = b.job_id && await one('SELECT * FROM jobs WHERE id=$1', [b.job_id]), t = await one('SELECT id, status FROM tickets WHERE id=$1', [b.ticket_id]);
    if (job?.approved_at && !job.cancelled_at) return { state: job.finished_on ? 'finished' : 'won', job };
    if (job?.approved_at) return { state: 'closed', job };
    if (t.status === 'done' || await activeJob(t.id)) return { state: job && !job.cancelled_at ? 'lost' : 'closed', job };
    if (job && !job.cancelled_at) return { state: 'priced', job };
    return { state: b.declined_at ? 'declined' : 'asked' };
  }

  async function bidsFor(ticketId) {
    const list = [];
    for (const b of await q('SELECT * FROM bids WHERE ticket_id=$1 AND cancelled_at IS NULL ORDER BY created_at, id', [ticketId])) {
      const c = await one('SELECT phone, email FROM contractors WHERE id=$1', [b.contractor_id]);
      list.push({ id: b.id, contractor: b.contractor, token: b.token, due_on: b.due_on, opened: !!b.opened_at, decline_reason: b.decline_reason, phone: c?.phone ?? null, email: c?.email ?? null, state: (await stateOf(b)).state });
    }
    return list;
  }

  app.post('/tickets/:id/bids', oneAtATime(async (req, reply) => {
    const { u, t } = await onTicket(req, reply); if (!t) return;
    const { contractors, scope, place, due_on, photos = [] } = req.body ?? {}, today = localDay();
    if (t.status === 'done') return bad(reply, 409, 'this request is done');
    if (await activeJob(t.id)) return bad(reply, 409, 'a quote is already approved for this request');
    if (!Array.isArray(contractors) || !contractors.length || contractors.length > 10 || !contractors.every(c => text(c, 200))) return bad(reply, 400, 'choose who to ask, ten at most');
    if (!text(scope, 1000)) return bad(reply, 400, 'say what needs doing (1000 characters at most)');
    if (!optional(place, 200)) return bad(reply, 400, 'the place is too long (200 characters at most)');
    if (!isDay(due_on) || due_on < today || new Date(due_on) > Date.now() + 120 * 864e5) return bad(reply, 400, 'choose a day to answer by, within four months');
    const mine = new Set((await q('SELECT id FROM attachments WHERE ticket_id=$1 AND internal=false', [t.id])).map(a => a.id));
    if (!Array.isArray(photos) || photos.length > 20 || !photos.every(id => mine.has(id))) return bad(reply, 400, 'one of those photos is not on this request');
    const org = await one('SELECT name FROM orgs WHERE id=$1', [t.org_id]), open = await q('SELECT contractor_id FROM bids WHERE ticket_id=$1 AND cancelled_at IS NULL', [t.id]), sent = [];
    for (const name of new Map(contractors.map(c => [c.trim().toLowerCase(), c.trim()])).values()) {
      const c = await contractorNamed(t.org_id, name);
      if (open.some(b => b.contractor_id === c.id)) continue; // already has a link
      const token = randomBytes(24).toString('base64url');
      await pool.query('INSERT INTO bids (id,org_id,ticket_id,contractor_id,contractor,token,scope,place,photos,due_on,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
        [randomUUID(), t.org_id, t.id, c.id, c.name, token, scope.trim(), place?.trim() || null, JSON.stringify(photos), due_on, new Date().toISOString()]);
      let emailed = false;
      if (mail && c.email) try {
        await mail.send(c.email, `${org.name} would like a price from you`.replace(/\s+/g, ' '), `${org.name} would like a price for this job:\n\n${scope.trim()}\n\nSee it and answer here, by ${due_on}. You don't need an account.\n${mail.site}/#/bid/${token}\n\nThis link is only for ${c.name}.\n`);
        emailed = true;
      } catch (e) { app.log.error({ reason: String(e.message).slice(0, 200) }, 'a contractor could not be emailed'); }
      sent.push({ contractor: c.name, emailed });
    }
    if (!sent.length) return bad(reply, 409, 'they have all been asked already');
    await audit('bids_asked', { org: t.org_id, id: t.id, by: u.id, title: sent.map(s => s.contractor).join(', ') });
    await log(t.id, 'bids_asked', `${sent.length} contractor${sent.length > 1 ? 's' : ''}`);
    if (t.status === 'submitted') await repairs.setStatus(t, 'acknowledged', u);
    return reply.code(201).send({ sent });
  }));
  app.delete('/bids/:id', oneAtATime(async (req, reply) => {
    const { u, job: b } = await onBid(req, reply); if (!b) return;
    await pool.query('UPDATE bids SET cancelled_at=$1 WHERE id=$2', [new Date().toISOString(), b.id]);
    await audit('bid_withdrawn', { org: b.org_id, id: b.ticket_id, by: u.id, title: b.contractor });
    return { ok: true };
  }));

  // ---- What the contractor sees and does. The link is the only key, so a wrong or withdrawn one is simply not found.
  const withLink = (fn) => oneAtATime(async (req, reply) => {
    reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer');
    const b = await one('SELECT * FROM bids WHERE token=$1 AND cancelled_at IS NULL', [req.params.token]);
    return b ? fn(req, reply, b, await stateOf(b)) : bad(reply, 404, 'this link is not in use any more');
  });
  app.get('/bids/:token', withLink(async (req, reply, b, { state, job }) => {
    if (!b.opened_at) await pool.query('UPDATE bids SET opened_at=$1 WHERE id=$2', [new Date().toISOString(), b.id]);
    const org = await one('SELECT name, address, phone, email FROM orgs WHERE id=$1', [b.org_id]), t = await one('SELECT category, urgent FROM tickets WHERE id=$1', [b.ticket_id]), files = JSON.parse(b.photos);
    return { state, association: org, contractor: b.contractor, scope: b.scope, place: b.place, type: t.category, urgent: t.urgent, due_on: b.due_on, today: localDay(),
      photos: files.length ? (await q('SELECT id, mime, filename FROM attachments WHERE ticket_id=$1 AND internal=false', [b.ticket_id])).filter(f => files.includes(f.id)) : [],
      yours: job && !job.cancelled_at ? { amount_cents: job.amount_cents, summary: job.summary, note: job.note, visit_on: job.visit_on, visit_window: job.visit_window } : null };
  }));
  app.get('/bids/:token/photos/:fileId', withLink(async (req, reply, b) => {
    const f = JSON.parse(b.photos).includes(req.params.fileId) && await one('SELECT * FROM attachments WHERE id=$1 AND ticket_id=$2 AND internal=false', [req.params.fileId, b.ticket_id]);
    return f ? sendStored(reply, `${b.ticket_id}/${f.id}`, f) : bad(reply, 404, 'file not found');
  }));
  // Sending a price again replaces the first one, and any approval it had, so nobody approves one price and gets another.
  app.post('/bids/:token/price', withLink(async (req, reply, b, { state, job }) => {
    const { amount, summary, note, start_on } = req.body ?? {}, price = cents(amount);
    if (!['asked', 'priced', 'declined'].includes(state)) return bad(reply, 409, 'this job is no longer open for prices');
    if (price === null) return bad(reply, 400, 'enter your price in dollars');
    if (!text(summary, 140)) return bad(reply, 400, 'say what you will do (140 characters at most)');
    if (!optional(note, 900)) return bad(reply, 400, 'the note is too long (900 characters at most)');
    if (start_on && (!isDay(start_on) || start_on < localDay())) return bad(reply, 400, 'choose a start day from today on');
    if (job) await pool.query('UPDATE jobs SET cancelled_at=$1 WHERE id=$2', [new Date().toISOString(), job.id]);
    const from = start_on && `Can start ${new Date(`${start_on}T12:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' })}.`;
    const id = await addQuote({ id: b.ticket_id, org_id: b.org_id }, { id: b.contractor_id, name: b.contractor }, { summary, price, note: [from, note?.trim()].filter(Boolean).join(' ') }, null);
    await pool.query('UPDATE bids SET job_id=$1, declined_at=NULL, decline_reason=NULL WHERE id=$2', [id, b.id]);
    return { ok: true };
  }));
  app.post('/bids/:token/decline', withLink(async (req, reply, b, { state }) => {
    if (state !== 'asked') return bad(reply, 409, 'you have already answered');
    if (!optional(req.body?.reason, 300)) return bad(reply, 400, 'the reason is too long (300 characters at most)');
    await pool.query('UPDATE bids SET declined_at=$1, decline_reason=$2 WHERE id=$3', [new Date().toISOString(), req.body?.reason?.trim() || null, b.id]);
    await alert(b.ticket_id, 'board', `${b.contractor} can't do it`);
    return { ok: true };
  }));
  app.post('/bids/:token/visit', withLink(async (req, reply, b, { state, job }) => {
    if (state !== 'won') return bad(reply, 409, 'the board has not chosen your price');
    const problem = await bookVisit(await one('SELECT * FROM tickets WHERE id=$1', [b.ticket_id]), job, req.body ?? {}, null);
    if (problem) return bad(reply, 400, problem);
    await alert(b.ticket_id, 'board', `${b.contractor} booked the visit`);
    return { ok: true };
  }));

  // Demo only: the link a visitor playing the contractor should see next.
  async function demoBid() {
    let found;
    for (const b of await q('SELECT * FROM bids WHERE cancelled_at IS NULL ORDER BY created_at DESC, id')) {
      const { state, job } = await stateOf(b), rank = state === 'won' && !job.visit_on ? 3 : state === 'asked' ? 2 : 1;
      if (!found || rank > found.rank) found = { rank, token: b.token, ticket_id: b.ticket_id, state };
    }
    return found && { token: found.token, ticket_id: found.ticket_id, state: found.state };
  }
  return { bidsFor, demoBid };
}
