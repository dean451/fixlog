// npm run stripe: saves a Stripe test key in .env and checks that bank payments are switched on.
// The key is typed here, hidden, so it never ends up in the terminal's history or on screen.
import { readFile, writeFile, rename } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import Stripe from 'stripe';

const file = new URL('../.env', import.meta.url), next = new URL('../.env.new', import.meta.url);
const stop = (message) => { console.error(`\n${message}\n`); process.exit(1); };
console.log(`Get the key at https://dashboard.stripe.com/test/apikeys
Copy the secret key. It starts with sk_test_.`);
process.stdout.write('Paste it here, then press Enter (it stays hidden): ');
const ask = createInterface({ input: process.stdin, output: new Writable({ write: (chunk, enc, done) => done() }), terminal: process.stdin.isTTY });
const key = await new Promise(r => { ask.once('line', l => r(l.trim())); ask.once('close', () => r('')); });
ask.close(); console.log();
if (/^(sk|rk)_live_/.test(key)) stop('That is a live key, which can move real money. Nothing was saved. Turn on test mode in Stripe and copy the key there.');
if (/^pk_/.test(key)) stop('That is the publishable key. Copy the secret key, just below it.');
if (!/^(sk|rk)_test_\w+$/.test(key)) stop('That does not look like a test key. It should start with sk_test_. Nothing was saved.');

const stripe = new Stripe(key, { timeout: 20000, ...(process.env.STRIPE_TEST_PORT ? { host: 'localhost', port: process.env.STRIPE_TEST_PORT, protocol: 'http' } : {}) });
let problem = null;
try { // the same page an owner is sent to, opened and closed again
  const s = await stripe.checkout.sessions.create({ mode: 'setup', currency: 'usd', allowed_payment_method_types: ['us_bank_account'], success_url: 'http://localhost:3001', cancel_url: 'http://localhost:3001' });
  await stripe.checkout.sessions.expire(s.id).catch(() => {});
} catch (e) {
  if (e.type === 'StripeAuthenticationError') stop('Stripe did not accept that key. Nothing was saved.');
  if (e.type === 'StripeConnectionError') stop('Could not reach Stripe. Nothing was saved.');
  problem = e.message;
}
const old = await readFile(file, 'utf8').catch(e => { if (e.code === 'ENOENT') return ''; throw e; });
const lines = old.split('\n').filter(l => !/^\s*STRIPE_SECRET_KEY\s*=/.test(l));
while (lines.at(-1) === '') lines.pop();
await writeFile(next, [...lines, `STRIPE_SECRET_KEY=${key}`, ''].join('\n'), { mode: 0o600 });
await rename(next, file);
console.log('Saved in .env.');
if (problem) stop(`Bank payments are not ready in Stripe yet. It said: ${problem}
Turn on ACH Direct Debit at https://dashboard.stripe.com/test/settings/payment_methods, then run this again.`);
console.log('Stripe is ready. Now run: npm run demo\nThen open http://localhost:3001');
process.exit(0);
