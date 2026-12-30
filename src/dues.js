// What each unit owes: monthly dues, payments, and who is behind.
// Bank payments are in pay.js. Nothing here or there may ever hold a bank account number.
// The ledger is only ever added to. A mistake is undone by a second entry, so the history can't change quietly.
// LEGAL: the declaration decides how dues are split, and how they may be raised. This does the arithmetic and nothing more.
import { randomUUID } from 'node:crypto';

const ZONE = 'America/Chicago'; // dues are posted on the community's date, not the server's
const MAX = 1e8; // cents: a million dollars in one entry is a typo
const METHODS = ['sqft', 'share', 'same', 'list'];
const PAID = ['check', 'cash', 'bank', 'other'];
const text = (s, max) => typeof s === 'string' && s.trim().length > 0 && s.trim().length <= max;
const optional = (s, max) => s === undefined || s === null || (typeof s === 'string' && s.trim().length <= max);
const isDay = (s) => /^\d{4}-\d\d-\d\d$/.test(s ?? '') && !isNaN(new Date(`${s}T12:00:00Z`)) && new Date(`${s}T12:00:00Z`).toISOString().slice(0, 10) === s;
const isMonth = (s) => typeof s === 'string' && isDay(`${s}-01`);
const cents = (n) => typeof n === 'number' && n > 0 && Math.round(n * 100) > 0 && Math.round(n * 100) <= MAX ? Math.round(n * 100) : null;
const unitKey = (s) => s.trim().toLowerCase().replace(/^unit\s+/, ''); // same as in gov.js
const byAddress = (a, b) => a.address.localeCompare(b.address, undefined, { numeric: true });
export const localDay = (now = Date.now()) => new Date(now).toLocaleDateString('en-CA', { timeZone: ZONE });
export const nextMonth = (m) => { const [y, n] = m.split('-').map(Number); return n === 12 ? `${y + 1}-01` : `${y}-${String(n + 1).padStart(2, '0')}`; };
const daysBetween = (a, b) => Math.round((new Date(`${b}T12:00:00Z`) - new Date(`${a}T12:00:00Z`)) / 864e5);

// Splits a total by weight so the parts add up to exactly the total: leftover cents go to the largest fractions.
export function split(total, weights) {
  const sum = weights.reduce((s, w) => s + w, 0), exact = weights.map(w => total * w / sum), parts = exact.map(Math.floor);
  const order = exact.map((x, i) => [x - parts[i], i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let left = total - parts.reduce((s, p) => s + p, 0), n = 0; left > 0; left--, n++) parts[order[n][1]]++;
  return parts;
}

// Where a unit stands. Payments and credits pay off the oldest charges first.
// LEGAL: some associations must apply payments in a set order (Texas Property Code 209.0063). That matters once a ledger
// holds late fees, fines or attorney's fees, so have an attorney confirm the order before adding those.
export function standing(entries, today, grace) {
  const undone = new Set(entries.filter(e => e.reverses).map(e => e.reverses)), live = entries.filter(e => !e.reverses && !undone.has(e.id));
  let credit = -live.filter(e => e.amount_cents < 0).reduce((s, e) => s + e.amount_cents, 0), overdue = 0, since = null;
  for (const c of live.filter(e => e.amount_cents > 0).sort((a, b) => a.due_on.localeCompare(b.due_on))) {
    const used = Math.min(credit, c.amount_cents), owed = c.amount_cents - used;
    credit -= used;
    if (owed && daysBetween(c.due_on, today) > grace) { overdue += owed; since ??= c.due_on; }
  }
  return { balance_cents: entries.reduce((s, e) => s + e.amount_cents, 0), overdue_cents: overdue, days_late: since ? daysBetween(since, today) : 0 };
}

export async function registerDues(app, { pool, me, access, audit }) {
  const q = async (s, p = []) => (await pool.query(s, p)).rows;
  const one = async (s, p) => (await q(s, p))[0];
  const bad = (r, c, e) => r.code(c).send({ error: e });
  const board = (req, reply) => access(req, reply, req.params.orgId, ['board']);
  // Everything that changes money runs one at a time. Covers one server process, like the audit queue.
  let tail = Promise.resolve();
  const inTurn = (fn) => { const run = tail.then(fn); tail = run.catch(() => {}); return run; };

  // Newest first, so the first one that has started is the one in force.
  const schedules = async (org) => (await q('SELECT * FROM dues_schedules WHERE org_id=$1', [org])).map(s => ({ ...s, amounts: JSON.parse(s.amounts) })).sort((a, b) => b.starts.localeCompare(a.starts) || b.id - a.id);
  const inForce = (list, month) => list.find(s => s.starts <= month);
  // Still to come: one for each month, since setting the same month again replaces the earlier choice.
  const coming = (list, month) => list.filter((s, n) => s.starts > month && s.starts !== list[n - 1]?.starts).reverse();
  const lotsOf = async (org) => (await q('SELECT * FROM lots WHERE org_id=$1', [org])).sort(byAddress);

  // Posts each month's dues once it has begun, including months that began while the server was off. The id names the unit
  // and the month, so nothing can be billed twice.
  const post = async (now) => {
    const month = localDay(now).slice(0, 7);
    let posted = 0;
    for (const org of await q('SELECT id, dues_day FROM orgs')) {
      const list = await schedules(org.id); if (!list.length) continue;
      const have = new Set((await q("SELECT id FROM ledger WHERE org_id=$1 AND kind='dues'", [org.id])).map(r => r.id));
      const lots = new Set((await lotsOf(org.id)).map(l => l.id));
      for (let m = list.at(-1).starts; m <= month; m = nextMonth(m)) for (const [lot, amount] of Object.entries(inForce(list, m).amounts)) {
        const id = `dues:${lot}:${m}`;
        if (have.has(id) || !lots.has(lot)) continue;
        await pool.query("INSERT INTO ledger (id,org_id,lot_id,kind,amount_cents,on_date,due_on,created_at) VALUES ($1,$2,$3,'dues',$4,$5,$6,$7) ON CONFLICT DO NOTHING",
          [id, org.id, lot, amount, `${m}-01`, `${m}-${String(org.dues_day).padStart(2, '0')}`, new Date(now).toISOString()]);
        posted++;
      }
    }
    return posted;
  };
  app.decorate('billDues', (now = Date.now()) => inTurn(() => post(now)));

  app.get('/orgs/:orgId/dues', async (req, reply) => {
    if (!(await board(req, reply))) return;
    const org = await one('SELECT id, dues_day, dues_grace FROM orgs WHERE id=$1', [req.params.orgId]);
    const today = localDay(), month = today.slice(0, 7), list = await schedules(org.id), now = inForce(list, month), lots = await lotsOf(org.id);
    const entries = new Map(lots.map(l => [l.id, []]));
    for (const e of await q('SELECT * FROM ledger WHERE org_id=$1', [org.id])) entries.get(e.lot_id)?.push(e);
    const latest = coming(list, month).at(-1) ?? now;
    const brief = (s) => s && { starts: s.starts, method: s.method, rate: s.rate, total_cents: Object.values(s.amounts).reduce((a, b) => a + b, 0) };
    return { due_day: org.dues_day, grace_days: org.dues_grace, first_month: await firstMonth(org.id, month), schedule: brief(now) ?? null, upcoming: coming(list, month).map(brief),
      // Dues are fixed when they are set. These no longer match the unit's size, or the unit was added later.
      outdated: latest ? lots.filter(l => latest.amounts[l.id] === undefined || (latest.method === 'sqft' && latest.amounts[l.id] !== bySize(latest.rate, l.sqft))).map(l => l.address) : [],
      units: lots.map(l => ({ id: l.id, address: l.address, sqft: l.sqft, monthly_cents: now?.amounts[l.id] ?? null, good_standing: l.good_standing, ...standing(entries.get(l.id), today, org.dues_grace) })) };
  });

  // Square footage, for some units or all of them. Dues stay as they are until the board sets them again.
  app.put('/orgs/:orgId/sqft', async (req, reply) => {
    const u = await board(req, reply); if (!u) return;
    const list = req.body?.units, org = req.params.orgId;
    if (!Array.isArray(list) || !list.length || list.length > 5000) return bad(reply, 400, 'list the units and their square feet');
    const lots = new Map((await lotsOf(org)).map(l => [unitKey(l.address), l])), seen = new Set(), found = [];
    for (const [n, x] of list.entries()) {
      const lot = text(x?.address, 100) && lots.get(unitKey(x.address));
      if (!lot) return bad(reply, 400, `line ${n + 1}: there is no unit called ${String(x?.address ?? '').slice(0, 100)}`);
      if (!Number.isInteger(x.sqft) || x.sqft < 1 || x.sqft > 1e6) return bad(reply, 400, `line ${n + 1} needs square feet as a whole number`);
      if (seen.has(lot.id)) return bad(reply, 400, `${lot.address} is listed twice`);
      seen.add(lot.id); found.push([lot, x.sqft]);
    }
    for (const [lot, sqft] of found) await pool.query('UPDATE lots SET sqft=$1 WHERE id=$2', [sqft, lot.id]);
    await audit('sqft_changed', { org, units: found.map(([l, s]) => [l.address, l.sqft, s]), title: `${found.length} units`, by: u.id });
    return { updated: found.length };
  });

  // rate: millionths of a dollar for each square foot, so $0.4215 is exact.
  const bySize = (rate, sqft) => sqft ? Math.round(rate * sqft / 1e4) : null;
  // The first schedule may start this month. After this month is billed, a change has to wait for the next one.
  const firstMonth = async (org, month) => (await one("SELECT id FROM ledger WHERE org_id=$1 AND kind='dues' AND on_date=$2 LIMIT 1", [org, `${month}-01`])) ? nextMonth(month) : month;
  async function plan(org, b) {
    const month = localDay().slice(0, 7), first = await firstMonth(org, month), lots = await lotsOf(org);
    if (!METHODS.includes(b.method)) return { error: 'choose how dues are split' };
    if (!isMonth(b.starts) || b.starts < first) return { error: `dues can change from ${first} at the earliest, because earlier months are already billed or over` };
    if (b.starts > `${Number(month.slice(0, 4)) + 2}${month.slice(4)}`) return { error: 'that is more than two years away' };
    let amounts, rate = null;
    if (b.method === 'sqft') {
      rate = typeof b.rate === 'number' && b.rate > 0 && b.rate <= 1000 ? Math.round(b.rate * 1e6) : 0;
      if (!rate) return { error: 'enter the monthly price for each square foot' };
      const missing = lots.filter(l => !l.sqft);
      if (missing.length) return { error: `add square feet first for ${missing.slice(0, 5).map(l => l.address).join(', ')}${missing.length > 5 ? ` and ${missing.length - 5} more` : ''}` };
      amounts = lots.map(l => bySize(rate, l.sqft));
    } else if (b.method === 'list') {
      const given = new Map();
      if (!Array.isArray(b.units)) return { error: 'list each unit and what it pays' };
      for (const [n, x] of b.units.entries()) {
        const lot = text(x?.address, 100) && lots.find(l => unitKey(l.address) === unitKey(x.address)), c = cents(x?.amount);
        if (!lot) return { error: `line ${n + 1}: there is no unit called ${String(x?.address ?? '').slice(0, 100)}` };
        if (!c) return { error: `line ${n + 1} needs an amount in dollars` };
        if (given.has(lot.id)) return { error: `${lot.address} is listed twice` };
        given.set(lot.id, c);
      }
      const missing = lots.filter(l => !given.has(l.id));
      if (missing.length) return { error: `list every unit. Missing: ${missing.slice(0, 5).map(l => l.address).join(', ')}${missing.length > 5 ? ` and ${missing.length - 5} more` : ''}` };
      amounts = lots.map(l => given.get(l.id));
    } else {
      rate = cents(b.rate);
      if (!rate) return { error: b.method === 'share' ? 'enter the total for all units each month' : 'enter what each unit pays each month' };
      amounts = b.method === 'share' ? split(rate, lots.map(l => l.weight)) : lots.map(() => rate);
    }
    if (amounts.some(a => a < 1 || a > MAX)) return { error: 'that makes the dues for some units zero or far too high' };
    return { method: b.method, rate, starts: b.starts, amounts: Object.fromEntries(lots.map((l, n) => [l.id, amounts[n]])) };
  }
  // preview: true works everything out and saves nothing.
  app.post('/orgs/:orgId/dues', async (req, reply) => {
    const u = await board(req, reply); if (!u) return;
    const org = req.params.orgId;
    return inTurn(async () => {
      const p = await plan(org, req.body ?? {});
      if (p.error) return bad(reply, 400, p.error);
      const all = Object.values(p.amounts), was = inForce(await schedules(org), localDay().slice(0, 7));
      const result = { starts: p.starts, units: all.length, total_cents: all.reduce((a, b) => a + b, 0), lowest_cents: Math.min(...all), highest_cents: Math.max(...all), total_now_cents: was ? Object.values(was.amounts).reduce((a, b) => a + b, 0) : null };
      if (req.body.preview === true) return result;
      await pool.query('INSERT INTO dues_schedules (org_id,starts,method,rate,amounts,user_id,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [org, p.starts, p.method, p.rate, JSON.stringify(p.amounts), u.id, new Date().toISOString()]);
      await audit('dues_set', { org, starts: p.starts, method: p.method, rate: p.rate, amounts: p.amounts, title: `from ${p.starts}`, by: u.id });
      await post(Date.now());
      return reply.code(201).send(result);
    });
  });
  app.patch('/orgs/:orgId/dues', async (req, reply) => {
    const u = await board(req, reply); if (!u) return;
    const { due_day: d, grace_days: g } = req.body ?? {};
    if (!Number.isInteger(d) || d < 1 || d > 28) return bad(reply, 400, 'the due day must be from 1 to 28');
    if (!Number.isInteger(g) || g < 0 || g > 60) return bad(reply, 400, 'days before a unit counts as behind must be from 0 to 60');
    await pool.query('UPDATE orgs SET dues_day=$1, dues_grace=$2 WHERE id=$3', [d, g, req.params.orgId]);
    await audit('dues_settings', { org: req.params.orgId, due_day: d, grace_days: g, by: u.id });
    return { ok: true };
  });

  // One unit's account, for its owners and the board. Anyone else gets the same answer as for a unit that doesn't exist.
  app.get('/units/:id/dues', async (req, reply) => {
    if (!(await me(req))) return bad(reply, 401, 'login required');
    const lot = await one('SELECT * FROM lots WHERE id=$1', [req.params.id]), u = lot && await me(req, lot.org_id);
    const mine = !!u?.role && !!(await one('SELECT lot_id FROM lot_owners WHERE lot_id=$1 AND email=$2', [lot.id, u.email]));
    if (!lot || !(mine || u.role === 'board')) return bad(reply, 404, 'unit not found');
    const org = await one('SELECT dues_day, dues_grace FROM orgs WHERE id=$1', [lot.org_id]), today = localDay(), month = today.slice(0, 7);
    const list = await schedules(lot.org_id), now = inForce(list, month), all = await q('SELECT * FROM ledger WHERE lot_id=$1', [lot.id]);
    // New owners see what was carried over as one amount, not the last owners' payments.
    // LEGAL: who owes a balance from before a sale depends on the sale and the law. It is normally settled at closing.
    const before = u.role !== 'board' && lot.handover_at ? all.filter(e => new Date(e.created_at) < new Date(lot.handover_at)) : [];
    const hidden = new Set(before.map(e => e.id)), undone = new Set(all.filter(e => e.reverses).map(e => e.reverses));
    return { today, due_day: org.dues_day, sqft: lot.sqft, monthly_cents: now?.amounts[lot.id] ?? null, method: now?.method ?? null, rate: now?.method === 'share' ? null : now?.rate ?? null,
      upcoming: coming(list, month).filter(s => s.amounts[lot.id] !== undefined).map(s => ({ starts: s.starts, cents: s.amounts[lot.id] })), ...standing(all, today, org.dues_grace),
      carried_cents: before.length ? before.reduce((s, e) => s + e.amount_cents, 0) : null, is_board: u.role === 'board',
      entries: all.filter(e => !hidden.has(e.id)).sort((a, b) => b.on_date.localeCompare(a.on_date) || new Date(b.created_at) - new Date(a.created_at))
        .map(({ id, kind, amount_cents, on_date, method, reference, note, reverses }) => ({ id, kind, amount_cents, on_date, method, reference, note, reverses, undone: undone.has(id) })) };
  });

  // The board records a payment that already happened, a credit, or something else the unit owes.
  app.post('/units/:id/ledger', async (req, reply) => {
    if (!(await me(req))) return bad(reply, 401, 'login required');
    const lot = await one('SELECT * FROM lots WHERE id=$1', [req.params.id]);
    if (!lot) return bad(reply, 404, 'unit not found');
    const u = await access(req, reply, lot.org_id, ['board']); if (!u) return;
    const b = req.body ?? {}, c = cents(b.amount);
    if (!['payment', 'credit', 'charge'].includes(b.kind)) return bad(reply, 400, 'choose a payment, a credit or a charge');
    if (!c) return bad(reply, 400, 'enter an amount in dollars');
    if (!isDay(b.on) || b.on > localDay() || b.on < '2000-01-01') return bad(reply, 400, 'choose a date that is not in the future');
    if (b.kind === 'payment' ? !PAID.includes(b.method) : !text(b.note, 300)) return bad(reply, 400, b.kind === 'payment' ? 'choose how it was paid' : 'say what it is for');
    if (!optional(b.note, 300) || !optional(b.reference, 100)) return bad(reply, 400, 'that is too long');
    if (!text(b.client_id, 100)) return bad(reply, 400, 'client_id is required, so sending twice makes one entry');
    const id = `entry:${lot.id}:${b.client_id}`, amount = b.kind === 'charge' ? c : -c;
    return inTurn(async () => {
      if (await one('SELECT id FROM ledger WHERE id=$1', [id])) return { id, duplicate: true };
      await pool.query('INSERT INTO ledger (id,org_id,lot_id,kind,amount_cents,on_date,due_on,method,reference,note,user_id,created_at) VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,$11)',
        [id, lot.org_id, lot.id, b.kind, amount, b.on, b.kind === 'payment' ? b.method : null, b.reference?.trim() || null, b.note?.trim() || null, u.id, new Date().toISOString()]);
      await audit('ledger_added', { org: lot.org_id, lot: lot.id, entry: id, kind: b.kind, cents: amount, on: b.on, title: `${b.kind} of $${(c / 100).toFixed(2)}`, by: u.id });
      return reply.code(201).send({ id });
    });
  });
  // Undoes an entry, such as a check that bounced. Both stay on the record.
  app.post('/ledger/:id/undo', async (req, reply) => {
    if (!(await me(req))) return bad(reply, 401, 'login required');
    const e = await one('SELECT * FROM ledger WHERE id=$1', [req.params.id]), u = e && await me(req, e.org_id);
    if (u?.role !== 'board') return bad(reply, 404, 'entry not found');
    if (e.method === 'ach') return bad(reply, 409, 'this was a bank payment, so only the bank or a refund can undo it');
    if (e.kind === 'dues' || e.reverses) return bad(reply, 409, 'this entry cannot be undone. Add a credit or a charge instead');
    if (!text(req.body?.reason, 300)) return bad(reply, 400, 'say why');
    return inTurn(async () => {
      const made = await q("INSERT INTO ledger (id,org_id,lot_id,kind,amount_cents,on_date,due_on,note,user_id,created_at,reverses) VALUES ($1,$2,$3,'undo',$4,$5,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING id",
        [`undo:${e.id}`, e.org_id, e.lot_id, -e.amount_cents, localDay(), req.body.reason.trim(), u.id, new Date().toISOString(), e.id]);
      if (!made.length) return bad(reply, 409, 'this entry was already undone');
      await audit('ledger_undone', { org: e.org_id, lot: e.lot_id, entry: e.id, cents: e.amount_cents, title: `${e.kind} of $${(Math.abs(e.amount_cents) / 100).toFixed(2)}`, by: u.id });
      return { ok: true };
    });
  });

  await app.billDues();
}
