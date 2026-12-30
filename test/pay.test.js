import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshPool } from '../scripts/pool-for-tests.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, schemaSql } from '../src/app.js';
import { localDay, nextMonth } from '../src/dues.js';
import { paySettings } from '../src/pay.js';
import { seed } from '../src/seed.js';

const O = '/orgs/hoa1', month = localDay().slice(0, 7), at = (m, d = '02') => new Date(`${m}-${d}T18:00:00Z`).getTime();
// Stands in for Stripe: just enough of it to pay, fail, return, repeat and drop the connection.
function fakeStripe() {
  const s = { intents: [], setup: 'succeeded', drop: null, made: 0, detached: [] }, seen = new Map();
  const lost = () => Object.assign(new Error('connection lost'), { type: 'StripeConnectionError' });
  return Object.assign(s, {
    customers: { create: async () => ({ id: `cus_${++s.made}` }) },
    checkout: { sessions: { create: async (p) => { s.session = p; return { id: `cs_${++s.made}`, url: 'https://checkout.test/x' }; },
      retrieve: async (id) => s.setup === 'open' ? { status: 'open' } : { status: 'complete', setup_intent: { status: s.setup, next_action: { verify_with_microdeposits: { hosted_verification_url: 'https://verify.test' } }, payment_method: { id: `pm_${id}`, us_bank_account: { bank_name: 'Test Bank', last4: '6789' } } } } } },
    paymentMethods: { detach: async (id) => { s.detached.push(id); } },
    paymentIntents: {
      list: async function* ({ customer }) { yield* s.intents.filter(i => i.customer === customer); },
      create: async (p, { idempotencyKey: k }) => {
        assert.deepEqual([p.allowed_payment_method_types, 'payment_method_types' in p], [['us_bank_account'], false]); // Stripe refuses the older name
        if (s.drop === 'before') throw lost();
        const i = seen.get(k) ?? { id: `pi_${++s.made}`, status: 'processing', latest_charge: { disputed: false, amount_refunded: 0 }, ...p };
        if (!seen.has(k)) { seen.set(k, i); s.intents.push(i); }
        if (s.drop === 'after') throw lost();
        return i;
      },
      retrieve: async (id) => s.intents.find(i => i.id === id),
      cancel: async (id) => { s.intents.find(i => i.id === id).status = 'canceled'; } } });
}
async function setup() {
  const pool = await freshPool(), stripe = fakeStripe();
  await pool.query(schemaSql);
  await seed(pool, 4);
  const app = await build({ pool, demo: true, uploadDir: await mkdtemp(join(tmpdir(), 'p-')), pay: { stripe, site: 'https://f.test' } });
  const as = async (email) => {
    const cookies = { sid: (await app.inject({ method: 'POST', url: '/auth/dev', payload: { email } })).cookies[0].value };
    return async (method, url, payload) => { const r = await app.inject({ method, url, payload, cookies }); return { ...r.json(), code: r.statusCode }; };
  };
  const board = await as('board@x.com'), ann = await as('ann@x.com'); // Unit 101 and Unit 102
  await board('POST', `${O}/dues`, { method: 'same', rate: 300, starts: month });
  const U = '/units/lot102', connect = async (who = ann) => { await who('POST', `${U}/pay/bank`, {}); return who('GET', `${U}/pay`); };
  let n = 0;
  const pay = (amount, client_id = `c${++n}`) => ann('POST', `${U}/pay`, { amount, client_id }), due = () => ann('GET', `${U}/dues`), view = () => ann('GET', `${U}/pay`);
  const recheck = async () => { await pool.query("UPDATE payments SET checked_at='2020-01-01T00:00:00Z'"); await app.runPayments(); };
  return { pool, app, stripe, as, board, ann, U, connect, pay, due, view, recheck };
}

test('only test keys are accepted, and only in the demo', async () => {
  assert.equal(paySettings({}), null);
  assert.throws(() => paySettings({ STRIPE_SECRET_KEY: 'sk_live_abc' }), /must be a test key/);
  assert.ok(paySettings({ STRIPE_SECRET_KEY: 'sk_test_abc' }).stripe);
  const pool = await freshPool(); await pool.query(schemaSql);
  await assert.rejects(build({ pool, demo: false, uploadDir: await mkdtemp(join(tmpdir(), 'p-')), pay: { stripe: {} } }), /only run in the demo/);
});

test('a payment counts only once the bank finishes, and two taps pay once', async () => {
  const { app, stripe, connect, pay, due, view } = await setup();
  assert.equal((await pay(300)).code, 409); // no bank yet
  assert.deepEqual((await connect()).bank, { name: 'Test Bank', last4: '6789', ready: true, waiting: false, verify_url: null });
  assert.deepEqual([stripe.session.mode, stripe.session.success_url], ['setup', 'https://f.test/#/unit/lot102/dues']);
  for (const bad of [0, 0.5, -5, 300.01, '300']) assert.equal((await pay(bad)).code, 400);
  await Promise.all([pay(300, 'tap'), pay(300, 'tap'), pay(300, 'other')]);
  assert.deepEqual(stripe.intents.map(i => [i.amount, i.confirm, i.off_session]), [[30000, true, true]]);
  assert.deepEqual([(await due()).balance_cents, (await view()).payments[0].status], [30000, 'processing']);
  stripe.intents[0].status = 'succeeded';
  await app.runPayments(); await app.runPayments();
  assert.deepEqual([(await due()).balance_cents, (await due()).entries.filter(e => e.method === 'ach').length], [0, 1]);
});

test('a lost connection never pays twice', async () => {
  const { pool, app, stripe, connect, pay, due } = await setup();
  await connect();
  stripe.drop = 'before'; assert.equal((await pay(100)).code, 201);
  assert.equal(stripe.intents.length, 0);
  stripe.drop = 'after'; await app.runPayments(); // Stripe took it, but the answer never came back
  stripe.drop = null; await app.runPayments();
  assert.equal(stripe.intents.length, 1);
  // Even when Stripe has forgotten the key, it is found by looking.
  await pool.query("UPDATE payments SET status='new', intent=NULL, key='changed'");
  stripe.intents[0].metadata.payment = 'changed'; stripe.intents[0].status = 'succeeded';
  await app.runPayments();
  assert.deepEqual([stripe.intents.length, (await due()).balance_cents], [1, 20000]);
});

test('failed and returned payments are owed again, and autopay stops when it should', async () => {
  const { app, stripe, ann, U, board, connect, pay, due, view, recheck } = await setup();
  await connect(); await ann('PUT', `${U}/pay/autopay`, { on: true });
  const fail = async (code) => { await pay(300); Object.assign(stripe.intents.at(-1), { status: 'requires_payment_method', last_payment_error: { code } }); await app.runPayments(); };
  await fail('insufficient_funds');
  assert.deepEqual([(await due()).balance_cents, (await view()).payments[0].reason, !!(await view()).autopay], [30000, 'There was not enough money in the account', true]);
  assert.equal(stripe.intents[0].status, 'canceled');
  await fail('account_closed');
  assert.equal((await view()).autopay, null);
  await ann('PUT', `${U}/pay/autopay`, { on: true });
  await pay(300); stripe.intents.at(-1).status = 'succeeded'; await app.runPayments();
  const entry = (await due()).entries.find(e => e.method === 'ach');
  assert.equal((await board('POST', `/ledger/${encodeURIComponent(entry.id)}/undo`, { reason: 'x' })).code, 409);
  stripe.intents.at(-1).latest_charge.disputed = true; // weeks later, the bank takes it back
  await recheck(); await recheck();
  const d = await due();
  assert.deepEqual([d.balance_cents, d.entries.filter(e => e.kind === 'undo').length, (await view()).payments[0].status, (await view()).autopay], [30000, 1, 'returned', null]);
});

test('autopay takes one month of dues, once, and nothing else', async () => {
  const { app, stripe, ann, board, U, connect } = await setup();
  await connect(); await ann('PUT', `${U}/pay/autopay`, { on: true });
  await board('POST', `${U}/ledger`, { kind: 'charge', amount: 75, on: localDay(), note: 'Gate remote', client_id: 'x' });
  await app.runPayments();
  assert.equal(stripe.intents.length, 0); // turning it on takes nothing the same day
  const next = nextMonth(month);
  await app.billDues(at(next)); await app.runPayments(at(next));
  stripe.intents[0].status = 'succeeded';
  await app.runPayments(at(next)); await app.runPayments(at(next, '20'));
  assert.deepEqual(stripe.intents.map(i => i.amount), [30000]); // not the older month, and not the $75
  const after = nextMonth(next);
  await app.billDues(at(after)); await board('POST', `${U}/ledger`, { kind: 'payment', amount: 600, on: localDay(), method: 'check', client_id: 'y' });
  await app.runPayments(at(after));
  assert.deepEqual(stripe.intents.map(i => i.amount), [30000, 7500]); // a check covered the rest, so it takes only what is owed
});

test('nobody can use or see another person\'s bank, and a sale ends autopay', async () => {
  const { app, stripe, as, ann, board, U, connect } = await setup();
  await connect(); await ann('PUT', `${U}/pay/autopay`, { on: true });
  const seen = await board('GET', `${U}/pay`);
  assert.deepEqual([seen.bank, seen.is_owner, seen.autopay.mine], [null, false, false]);
  for (const [m, u, p] of [['POST', '/pay', { amount: 5, client_id: 'z' }], ['POST', '/pay/bank', {}], ['DELETE', '/pay/bank'], ['PUT', '/pay/autopay', { on: false }]]) assert.equal((await board(m, U + u, p)).code, 403);
  assert.equal((await ann('GET', '/units/lot101/pay')).code, 404);
  assert.equal((await ann('GET', `${O}/pay`)).code, 403);
  await board('PATCH', U, { owners: ['new@x.com'] });
  const next = nextMonth(month);
  await app.billDues(at(next)); await app.runPayments(at(next));
  assert.equal(stripe.intents.length, 0);
  const buyer = await as('new@x.com'), v = await buyer('GET', `${U}/pay`);
  assert.deepEqual([v.bank, v.autopay, v.payments], [null, null, []]);
});

test('a bank can be confirmed later, replaced and removed', async () => {
  const { stripe, ann, U, connect, view } = await setup();
  stripe.setup = 'open'; assert.deepEqual([(await connect()).bank.ready, (await view()).bank.waiting], [false, true]);
  stripe.setup = 'requires_action'; assert.equal((await view()).bank.verify_url, 'https://verify.test');
  stripe.setup = 'succeeded'; assert.equal((await view()).bank.ready, true);
  await ann('PUT', `${U}/pay/autopay`, { on: true });
  await connect(); assert.equal(stripe.detached.length, 1); // the old one is let go
  assert.equal((await ann('DELETE', `${U}/pay/bank`)).code, 200);
  assert.deepEqual([(await view()).bank, (await view()).autopay, stripe.detached.length], [null, null, 2]);
});
