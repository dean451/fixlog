// Who lives in each unit. Every owner has to say, once for each unit, so the board knows which homes
// are owner-occupied and who to reach in the ones that aren't. The people listed can sign in as residents: they report
// problems and read the news and the rules, and nothing else.
// LEGAL (Texas): for associations under Property Code chapter 209, section 209.016 is understood to let them ask for the
// contact details of the people living there and the dates of the lease, and not for the lease itself, a rental
// application, a credit report, or a right to approve anyone. So Fixlog asks for no more than that. Condominiums fall
// under other chapters, and whether answering can be required depends on the documents. Have an attorney confirm both.
// Saying nothing never costs an owner a vote, a report or a way to pay: those stay open.
import { randomUUID } from 'node:crypto';
import { localDay } from './dues.js';

const KINDS = { owner: 'owner-occupied', rented: 'rented', other: 'someone else lives there', empty: 'empty' };
const text = (s, max) => typeof s === 'string' && s.trim().length > 0 && s.trim().length <= max;
const optional = (s, max) => s === undefined || s === null || (typeof s === 'string' && s.trim().length <= max);
const email = (s) => { const e = String(s ?? '').trim().toLowerCase(); return /^[^\s@]+@[^\s@]+$/.test(e) && e.length <= 200 ? e : null; };
const isDay = (s) => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) && !isNaN(new Date(s)) && new Date(s).toISOString().slice(0, 10) === s;

// What to ask an owner: 'new' when nobody has said, which comes before anything else, 'lease' when a lease on file has run
// out, which is only a reminder, or null. Once answered it is never asked again, until the unit is sold. A lease that ran
// out doesn't end anyone's access by itself either, since many go month to month.
export function toAnswer(lot, occupants) {
  if (!lot.occupancy) return 'new';
  return occupants.some(o => o.ends && o.ends < localDay()) ? 'lease' : null;
}
export const residentLabel = (occupancy) => occupancy === 'rented' ? 'Renter' : 'Resident';

export function occupancyStore(pool) {
  const q = async (s, p = []) => (await pool.query(s, p)).rows;
  return {
    // The units someone lives in without owning them.
    unitsOf: (orgId, address) => q('SELECT DISTINCT l.id, l.address, l.occupancy FROM lots l JOIN occupants o ON o.lot_id=l.id WHERE l.org_id=$1 AND o.email=$2 AND o.removed_at IS NULL ORDER BY l.address', [orgId, address]),
    inUnit: (lotId) => q('SELECT id, name, email, phone, starts, ends FROM occupants WHERE lot_id=$1 AND removed_at IS NULL ORDER BY created_at, id', [lotId]),
    inOrg: (orgId) => q('SELECT o.id, o.lot_id, o.name, o.email, o.phone, o.starts, o.ends FROM occupants o JOIN lots l ON l.id=o.lot_id WHERE l.org_id=$1 AND o.removed_at IS NULL ORDER BY o.created_at, o.id', [orgId]),
  };
}

export function registerOccupancy(app, { pool, me, audit, store }) {
  const bad = (reply, code, error) => reply.code(code).send({ error });
  let tail = Promise.resolve(); // one at a time, so two co-owners saving together can't list someone twice
  app.put('/units/:id/occupancy', (req, reply) => { const run = tail.then(() => save(req, reply)); tail = run.catch(() => {}); return run; });
  async function save(req, reply) {
    if (!(await me(req))) return bad(reply, 401, 'login required');
    const lot = (await pool.query('SELECT * FROM lots WHERE id=$1', [req.params.id])).rows[0], u = lot && await me(req, lot.org_id);
    const owners = lot ? (await pool.query('SELECT email FROM lot_owners WHERE lot_id=$1', [lot.id])).rows.map(r => r.email) : [];
    const mine = !!u && owners.includes(u.email);
    if (!lot || !(mine || u.role === 'board')) return bad(reply, 404, 'unit not found');
    const { occupancy, occupants = [] } = req.body ?? {}, lived = ['rented', 'other'].includes(occupancy);
    if (typeof occupancy !== 'string' || !Object.hasOwn(KINDS, occupancy)) return bad(reply, 400, 'say who lives there');
    if (!Array.isArray(occupants) || occupants.length > 20) return bad(reply, 400, 'list up to 20 people');
    if (lived && !occupants.length) return bad(reply, 400, 'add at least one person who lives there');
    if (!lived && occupants.length) return bad(reply, 400, 'only a unit someone else lives in can list people');
    const have = await store.inUnit(lot.id), list = [];
    for (const o of occupants) {
      const address = o?.email ? email(o.email) : null;
      if (!text(o?.name, 100)) return bad(reply, 400, 'every person needs a name');
      if (o.email && !address) return bad(reply, 400, 'that email address is not valid');
      if (!optional(o.phone, 50)) return bad(reply, 400, 'that phone number is too long');
      if (!address && !o.phone?.trim()) return bad(reply, 400, `add an email or a phone number for ${o.name.trim()}`);
      if (address && owners.includes(address)) return bad(reply, 400, `${address} owns this unit`);
      if (address && list.some(x => x.email === address)) return bad(reply, 400, `${address} is listed twice`);
      if ((o.starts && !isDay(o.starts)) || (o.ends && !isDay(o.ends))) return bad(reply, 400, 'that date is not valid');
      if (o.starts && o.ends && o.ends < o.starts) return bad(reply, 400, 'a lease can not end before it starts');
      if (occupancy === 'rented' && !o.starts) return bad(reply, 400, 'enter the day the lease starts');
      if (mine && o.ends && o.ends < localDay()) return bad(reply, 400, 'that lease has ended, so enter the new end date, or leave it empty for month to month');
      list.push({ id: have.find(x => x.id === o.id)?.id ?? null, name: o.name.trim(), email: address, phone: o.phone?.trim() || null, starts: o.starts || null, ends: o.ends || null });
    }
    const now = new Date().toISOString(), keep = new Set(list.map(x => x.id));
    for (const x of have) if (!keep.has(x.id)) await pool.query('UPDATE occupants SET removed_at=$1 WHERE id=$2', [now, x.id]);
    for (const x of list) {
      const v = [x.name, x.email, x.phone, x.starts, x.ends];
      if (x.id) await pool.query('UPDATE occupants SET name=$1, email=$2, phone=$3, starts=$4, ends=$5 WHERE id=$6', [...v, x.id]);
      else await pool.query('INSERT INTO occupants (name, email, phone, starts, ends, id, lot_id, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [...v, randomUUID(), lot.id, now]);
    }
    await pool.query('UPDATE lots SET occupancy=$1, occupancy_at=$2 WHERE id=$3', [occupancy, now, lot.id]);
    await audit('occupancy_set', { lot: lot.id, title: KINDS[occupancy], people: list.length, by: u.id });
    return { ok: true };
  }
}
