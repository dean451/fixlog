// Paying dues from a bank account (ACH), once or on autopay. TEST MODE ONLY: it refuses keys that can move real money, and
// runs only in the demo, so pretend payments never reach a real ledger. docs/payments.md lists what is left before it goes live.
// Bank details are typed into Stripe's own page. Fixlog holds Stripe's reference, the bank's name and the last four digits.
// Results are always read from Stripe itself, never taken from the browser. That also means no inbound webhook is needed.
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { localDay, nextMonth, standing } from './dues.js';

const RECHECK_DAYS = 100; // banks can take a payment back for about 60 days, so paid ones are looked at again until then
const text = (s, max) => typeof s === 'string' && s.trim().length > 0 && s.trim().length <= max;
const WHY = { insufficient_funds: 'There was not enough money in the account', account_closed: 'The bank account is closed', no_account: 'The bank could not find the account', debit_not_authorized: 'The bank says this payment was not allowed' };

export function paySettings(env) {
  const key = env.STRIPE_SECRET_KEY; if (!key) return null;
  if (!/^(sk|rk)_test_/.test(key)) throw new Error('STRIPE_SECRET_KEY must be a test key, starting with sk_test_ or rk_test_. Fixlog is not ready to move real money.');
  // The demo runs on this computer, so owners come back here even if SITE_URL names the real site.
  return { stripe: new Stripe(key, { timeout: 20000, maxNetworkRetries: 2 }), site: `http://localhost:${env.PORT ?? 3001}` };
}

export async function registerPay(app, { pool, me, access, audit, pay, demo }) {
  if (pay && !demo) throw new Error('Test payments only run in the demo.');
  const q = async (s, p = []) => (await pool.query(s, p)).rows;
  const one = async (s, p) => (await q(s, p))[0];
  const bad = (r, c, e) => r.code(c).send({ error: e });
  const stripe = pay?.stripe, iso = (t = Date.now()) => new Date(t).toISOString();
  // Everything that can start or settle a payment runs one at a time, so two taps can't both pay. One server process only.
  let tail = Promise.resolve();
  const inTurn = (fn) => { const run = tail.then(fn); tail = run.catch(() => {}); return run; };

  const bankOf = (user, org) => one('SELECT * FROM pay_banks WHERE user_id=$1 AND org_id=$2', [user, org]);
  const owns = async (lot, userId) => !!(await one('SELECT o.lot_id FROM lot_owners o JOIN users u ON u.email=o.email WHERE o.lot_id=$1 AND u.id=$2', [lot, userId]));
  const ACTIVE = "status IN ('new','processing')";
  const stopAutopay = async (lot, why, by = null) => {
    if ((await q('DELETE FROM autopay WHERE lot_id=$1 RETURNING lot_id', [lot.id])).length) await audit('autopay_off', { org: lot.org_id, lot: lot.id, title: why, by });
  };

  // ---- Talking to Stripe. Each step can be repeated safely, whatever was cut off before.
  // Finishes connecting a bank once the owner is done on Stripe's page.
  async function readBank(b) {
    if (!b?.session) return b;
    const s = await stripe.checkout.sessions.retrieve(b.session, { expand: ['setup_intent.payment_method'] });
    if (s.status === 'open') return b;
    const setup = s.setup_intent, m = setup?.payment_method;
    if (setup?.status === 'requires_action') { // the bank has to be confirmed with small deposits, which takes a day or two
      await pool.query('UPDATE pay_banks SET verify_url=$1 WHERE user_id=$2 AND org_id=$3', [setup.next_action?.verify_with_microdeposits?.hosted_verification_url ?? null, b.user_id, b.org_id]);
    } else if (setup?.status === 'succeeded' && m?.us_bank_account) {
      await pool.query('UPDATE pay_banks SET method=$1, bank_name=$2, last4=$3, session=NULL, verify_url=NULL WHERE user_id=$4 AND org_id=$5', [m.id, m.us_bank_account.bank_name, m.us_bank_account.last4, b.user_id, b.org_id]);
      await audit('bank_connected', { org: b.org_id, by: b.user_id });
      if (b.method && b.method !== m.id) await stripe.paymentMethods.detach(b.method).catch(() => {});
    } else if (setup?.status !== 'processing') await pool.query('UPDATE pay_banks SET session=NULL, verify_url=NULL WHERE user_id=$1 AND org_id=$2', [b.user_id, b.org_id]);
    return bankOf(b.user_id, b.org_id);
  }
  // Sends a payment that is written down but may not have reached Stripe. It looks there first: the key Stripe uses to
  // spot repeats is only promised for a day, and a retry could come later than that.
  async function sendPayment(p) {
    const b = await bankOf(p.user_id, p.org_id);
    const lot = await one('SELECT * FROM lots WHERE id=$1', [p.lot_id]);
    let intent = null;
    if (b) for await (const x of stripe.paymentIntents.list({ customer: b.customer, limit: 100 })) if (x.metadata?.payment === p.key) { intent = x; break; }
    if (!intent) {
      if (!b?.method || !(await owns(p.lot_id, p.user_id))) return finish(p, 'failed', 'The bank account was removed before the payment was sent');
      try {
        intent = await stripe.paymentIntents.create({ amount: p.amount_cents, currency: 'usd', customer: b.customer, payment_method: b.method, allowed_payment_method_types: ['us_bank_account'], confirm: true, off_session: true,
          description: `Dues, ${lot.address}`, metadata: { payment: p.key }, expand: ['latest_charge'] }, { idempotencyKey: p.key });
      } catch (e) {
        // Stripe answered no. Anything else, such as a lost connection, is left as it is and tried again.
        if (e.payment_intent?.id) intent = await stripe.paymentIntents.retrieve(e.payment_intent.id, { expand: ['latest_charge'] });
        else if (['StripeInvalidRequestError', 'StripeCardError'].includes(e.type)) { app.log.error(e); return finish(p, 'failed', 'The payment service would not accept it'); }
        else throw e;
      }
    }
    await pool.query("UPDATE payments SET intent=$1, status='processing' WHERE id=$2", [intent.id, p.id]);
    return settle({ ...p, intent: intent.id, status: 'processing' }, intent);
  }
  async function finish(p, status, reason = null) {
    await pool.query('UPDATE payments SET status=$1, reason=$2, done_at=$3 WHERE id=$4', [status, reason, iso(), p.id]);
    await audit(`payment_${status}`, { org: p.org_id, lot: p.lot_id, payment: p.id, cents: p.amount_cents, title: `$${(p.amount_cents / 100).toFixed(2)}`, by: p.user_id });
  }
  const post = (p, id, kind, amount, note, reverses = null) => pool.query("INSERT INTO ledger (id,org_id,lot_id,kind,amount_cents,on_date,due_on,method,note,user_id,created_at,reverses) VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING",
    [id, p.org_id, p.lot_id, kind, amount, localDay(), kind === 'payment' ? 'ach' : null, note, p.user_id, iso(), reverses]);
  // Brings a payment, and the ledger, in line with what Stripe says. The ledger ids are fixed, so repeating it adds nothing.
  async function settle(p, intent) {
    const charge = intent.latest_charge && typeof intent.latest_charge === 'object' ? intent.latest_charge : null, entry = `ach:${p.id}`;
    const lot = { id: p.lot_id, org_id: p.org_id };
    if (intent.status === 'succeeded') {
      await post(p, entry, 'payment', -p.amount_cents, null);
      if (p.status !== 'paid') await finish(p, 'paid');
      if (charge?.disputed) { // the bank took it back
        await post(p, `undo:${entry}`, 'undo', p.amount_cents, 'The bank returned this payment', entry);
        await finish(p, 'returned', 'The bank returned this payment');
        await stopAutopay(lot, 'the bank returned a payment');
      } else if ((charge?.amount_refunded ?? 0) > p.refunded_cents) {
        await post(p, `refund:${p.id}:${charge.amount_refunded}`, 'charge', charge.amount_refunded - p.refunded_cents, 'Refunded to the bank account');
        await pool.query('UPDATE payments SET refunded_cents=$1 WHERE id=$2', [charge.amount_refunded, p.id]);
      }
    } else if (['requires_payment_method', 'canceled', 'requires_action', 'requires_confirmation'].includes(intent.status)) {
      const e = intent.last_payment_error, code = e?.decline_code ?? e?.code;
      if (intent.status !== 'canceled') await stripe.paymentIntents.cancel(intent.id).catch(() => {}); // so it can never go through later
      await finish(p, 'failed', WHY[code] ?? WHY[charge?.failure_code] ?? 'The bank did not accept the payment');
      if (![code, charge?.failure_code].includes('insufficient_funds')) await stopAutopay(lot, 'a payment failed');
    }
    await pool.query('UPDATE payments SET checked_at=$1 WHERE id=$2', [iso(), p.id]);
  }

  // Writes a payment down before anything is sent, so a crash can't lose track of it. Returns an error message, or the payment.
  async function start(lot, userId, amount, id, month = null) {
    if (await one(`SELECT id FROM payments WHERE lot_id=$1 AND ${ACTIVE}`, [lot.id])) return { error: 'a payment for this unit is already on the way' };
    const p = { id, key: randomUUID(), org_id: lot.org_id, lot_id: lot.id, user_id: userId, amount_cents: amount, status: 'new', refunded_cents: 0, month };
    await pool.query("INSERT INTO payments (id,key,org_id,lot_id,user_id,amount_cents,status,month,created_at) VALUES ($1,$2,$3,$4,$5,$6,'new',$7,$8)", [id, p.key, p.org_id, p.lot_id, userId, amount, month, iso()]);
    await audit('payment_started', { org: lot.org_id, lot: lot.id, payment: id, cents: amount, via: month ? 'autopay' : 'owner', title: `$${(amount / 100).toFixed(2)}`, by: userId });
    return { p };
  }
  const balanceOf = async (lot) => standing(await q('SELECT * FROM ledger WHERE lot_id=$1', [lot]), localDay(), 0).balance_cents;
  const dueDay = async (org) => (await one('SELECT dues_day FROM orgs WHERE id=$1', [org])).dues_day;

  // Autopay collects one month's dues, once, on or after the due day. Never more than is owed, and never other charges:
  // those the owner pays by hand.
  async function autopay(now) {
    const today = localDay(now), month = today.slice(0, 7);
    for (const a of await q('SELECT a.lot_id, a.user_id, a.from_month, l.org_id FROM autopay a JOIN lots l ON l.id=a.lot_id')) {
      const lot = { id: a.lot_id, org_id: a.org_id }, id = `auto:${a.lot_id}:${month}`;
      if (!(await owns(a.lot_id, a.user_id))) { await stopAutopay(lot, 'they no longer own the unit'); continue; }
      if (a.from_month > month || Number(today.slice(8)) < await dueDay(a.org_id) || await one('SELECT id FROM payments WHERE id=$1', [id])) continue;
      const dues = await one('SELECT amount_cents FROM ledger WHERE id=$1', [`dues:${a.lot_id}:${month}`]); if (!dues) continue;
      const amount = Math.min(dues.amount_cents, await balanceOf(a.lot_id));
      if (amount > 0) await start(lot, a.user_id, amount, id, month); // if one is already on the way, this waits for it
    }
  }
  // One pass: collect what is due, send what is waiting, and check on the rest. One bad payment never holds up the others.
  async function pass(now) {
    await autopay(now);
    const old = iso(Date.now() - RECHECK_DAYS * 864e5), yesterday = iso(Date.now() - 864e5);
    for (const p of await q(`SELECT * FROM payments WHERE ${ACTIVE} OR (status='paid' AND created_at > $1 AND checked_at < $2)`, [old, yesterday]))
      try { await (p.intent ? settle(p, await stripe.paymentIntents.retrieve(p.intent, { expand: ['latest_charge'] })) : sendPayment(p)); } catch (e) { app.log.error(e); }
  }
  // now: only for collecting. The demo and the tests use it to skip ahead.
  app.decorate('runPayments', (now = Date.now()) => pay ? inTurn(() => pass(now)) : Promise.resolve());

  // ---- What an owner can do. Only for their own unit, and only with their own bank account. The board can't see bank
  // details, start a payment, or turn on autopay for someone.
  async function mine(req, reply, needPay = true) {
    if (!(await me(req))) { bad(reply, 401, 'login required'); return {}; }
    const lot = await one('SELECT * FROM lots WHERE id=$1', [req.params.id]), u = lot && await me(req, lot.org_id), owner = !!u?.role && await owns(lot.id, u.id);
    if (!lot || !(owner || u.role === 'board')) { bad(reply, 404, 'unit not found'); return {}; }
    if (needPay && !pay) { bad(reply, 409, 'bank payments are not set up'); return {}; }
    if (needPay && !owner) { bad(reply, 403, 'only the owners can do this'); return {}; }
    return { u, lot, owner };
  }
  app.get('/units/:id/pay', async (req, reply) => {
    const { u, lot, owner } = await mine(req, reply, false); if (!lot) return;
    if (!pay) return { on: false };
    let b = owner ? await bankOf(u.id, lot.org_id) : null;
    if (b?.session) b = await inTurn(async () => readBank(await bankOf(u.id, lot.org_id))).catch(e => { app.log.error(e); return b; });
    const a = await one('SELECT * FROM autopay WHERE lot_id=$1', [lot.id]);
    const list = (await q('SELECT * FROM payments WHERE lot_id=$1 ORDER BY created_at DESC', [lot.id])).filter(p => u.role === 'board' || !(lot.handover_at && new Date(p.created_at) < new Date(lot.handover_at)));
    return { on: true, is_owner: owner, bank: b && (b.method || b.session) ? { name: b.method ? b.bank_name : null, last4: b.method ? b.last4 : null, ready: !!b.method, waiting: !!b.session, verify_url: b.verify_url } : null,
      autopay: a ? { mine: a.user_id === u.id, from_month: a.from_month } : null, payments: list.slice(0, 12).map(({ id, amount_cents, status, reason, month, created_at }) => ({ id, amount_cents, status: status === 'new' ? 'processing' : status, reason, auto: !!month, created_at })) };
  });
  // Sends the owner to Stripe's page to connect a bank, or to replace the one they have.
  app.post('/units/:id/pay/bank', async (req, reply) => {
    const { u, lot } = await mine(req, reply); if (!lot) return;
    return inTurn(async () => {
      let b = await bankOf(u.id, lot.org_id);
      if (!b) {
        const c = await stripe.customers.create({ email: u.email, name: u.name || undefined });
        await pool.query('INSERT INTO pay_banks (user_id,org_id,customer) VALUES ($1,$2,$3)', [u.id, lot.org_id, c.id]);
        b = { customer: c.id };
      }
      const back = `${pay.site}/#/unit/${encodeURIComponent(lot.id)}/dues`;
      const s = await stripe.checkout.sessions.create({ mode: 'setup', currency: 'usd', customer: b.customer, allowed_payment_method_types: ['us_bank_account'], success_url: back, cancel_url: back });
      await pool.query('UPDATE pay_banks SET session=$1, verify_url=NULL WHERE user_id=$2 AND org_id=$3', [s.id, u.id, lot.org_id]);
      return { url: s.url };
    });
  });
  app.delete('/units/:id/pay/bank', async (req, reply) => {
    const { u, lot } = await mine(req, reply); if (!lot) return;
    return inTurn(async () => {
      const b = await bankOf(u.id, lot.org_id); if (!b?.method && !b?.session) return bad(reply, 404, 'no bank account is connected');
      if (b.method) await stripe.paymentMethods.detach(b.method);
      await pool.query('UPDATE pay_banks SET method=NULL, bank_name=NULL, last4=NULL, session=NULL, verify_url=NULL WHERE user_id=$1 AND org_id=$2', [u.id, lot.org_id]);
      for (const a of await q('SELECT a.lot_id FROM autopay a JOIN lots l ON l.id=a.lot_id WHERE a.user_id=$1 AND l.org_id=$2', [u.id, lot.org_id])) await stopAutopay({ id: a.lot_id, org_id: lot.org_id }, 'the bank account was removed', u.id);
      await audit('bank_removed', { org: lot.org_id, by: u.id });
      return { ok: true };
    });
  });
  app.post('/units/:id/pay', async (req, reply) => {
    const { u, lot } = await mine(req, reply); if (!lot) return;
    const b = req.body ?? {}, c = typeof b.amount === 'number' ? Math.round(b.amount * 100) : 0;
    if (!text(b.client_id, 100)) return bad(reply, 400, 'client_id is required, so sending twice pays once');
    const id = `pay:${lot.id}:${b.client_id}`;
    return inTurn(async () => {
      const again = await one('SELECT id FROM payments WHERE id=$1', [id]); if (again) return { id, duplicate: true };
      if (!(await bankOf(u.id, lot.org_id))?.method) return bad(reply, 409, 'connect a bank account first');
      const owed = await balanceOf(lot.id);
      if (c < 100 || c > owed) return bad(reply, 400, owed < 100 ? 'there is nothing to pay right now' : `enter an amount from $1.00 to $${(owed / 100).toFixed(2)}`);
      const { error, p } = await start(lot, u.id, c, id); if (error) return bad(reply, 409, error);
      try { await sendPayment(p); } catch (e) { app.log.error(e); } // it is written down, so the next pass tries again
      return reply.code(201).send({ id });
    });
  });
  app.put('/units/:id/pay/autopay', async (req, reply) => {
    const { u, lot } = await mine(req, reply); if (!lot) return;
    if (typeof req.body?.on !== 'boolean') return bad(reply, 400, 'on must be true or false');
    return inTurn(async () => {
      if (!req.body.on) { await stopAutopay(lot, 'turned off by an owner', u.id); return { ok: true }; }
      if (!(await bankOf(u.id, lot.org_id))?.method) return bad(reply, 409, 'connect a bank account first');
      const a = await one('SELECT user_id FROM autopay WHERE lot_id=$1', [lot.id]);
      if (a) return a.user_id === u.id ? { ok: true } : bad(reply, 409, 'another owner already pays for this unit with autopay');
      // Starts with the next due day, so turning it on never takes money the same day.
      const today = localDay(), month = today.slice(0, 7), from = Number(today.slice(8)) < await dueDay(lot.org_id) ? month : nextMonth(month);
      await pool.query('INSERT INTO autopay (lot_id,user_id,from_month,created_at) VALUES ($1,$2,$3,$4)', [lot.id, u.id, from, iso()]);
      await audit('autopay_on', { org: lot.org_id, lot: lot.id, by: u.id });
      return { ok: true };
    });
  });
  app.get('/orgs/:orgId/pay', async (req, reply) => {
    if (!(await access(req, reply, req.params.orgId, ['board']))) return;
    const org = req.params.orgId, moving = await q(`SELECT amount_cents FROM payments WHERE org_id=$1 AND ${ACTIVE}`, [org]);
    return { on: !!pay, autopay: (await q('SELECT a.lot_id FROM autopay a JOIN lots l ON l.id=a.lot_id WHERE l.org_id=$1', [org])).length, moving: moving.length, moving_cents: moving.reduce((s, p) => s + p.amount_cents, 0) };
  });
  // Test tool: bills the next month and collects autopay, without waiting for the date.
  if (demo) app.post('/dev/orgs/:orgId/next-dues', async (req, reply) => {
    if (!(await access(req, reply, req.params.orgId, ['board']))) return;
    if (!pay) return bad(reply, 409, 'bank payments are not set up');
    const last = (await q("SELECT on_date FROM ledger WHERE org_id=$1 AND kind='dues'", [req.params.orgId])).map(r => r.on_date).sort().at(-1); if (!last) return bad(reply, 409, 'set the monthly dues first');
    const month = nextMonth(last.slice(0, 7)), then = new Date(`${month}-${String(await dueDay(req.params.orgId)).padStart(2, '0')}T18:00:00Z`).getTime();
    await app.billDues(then); await app.runPayments(then);
    return { month };
  });
}
