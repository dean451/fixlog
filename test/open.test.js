import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { freshPool } from '../scripts/pool-for-tests.js';
import { build, schemaSql } from '../src/app.js';
import { seed } from '../src/seed.js';
import { zip, safeName } from '../src/zip.js';

const O = '/orgs/hoa1';
// Reads a zip from its index, checking every checksum on the way.
function unzip(b) {
  const files = {}, end = b.length - 22;
  let at = b.readUInt32LE(end + 16);
  for (let n = b.readUInt16LE(end + 10); n > 0; n--) {
    const len = b.readUInt16LE(at + 28), name = b.toString('utf8', at + 46, at + 46 + len), from = b.readUInt32LE(at + 42), size = b.readUInt32LE(at + 24);
    const start = from + 30 + b.readUInt16LE(from + 26), body = b.subarray(start, start + size);
    assert.equal(crc32(body), b.readUInt32LE(at + 16), name);
    files[name] = body.toString();
    at += 46 + len + b.readUInt16LE(at + 30);
  }
  return files;
}
async function setup() {
  const pool = await freshPool(), dir = await mkdtemp(join(tmpdir(), 'o-'));
  await pool.query(schemaSql);
  await seed(pool, 4);
  const app = await build({ pool, uploadDir: dir });
  const user = async (email) => {
    const sid = (await app.inject({ method: 'POST', url: '/auth/dev', payload: { email } })).cookies[0].value;
    const call = async (method, url, payload, view) => { const r = await app.inject({ method, url, cookies: { sid, ...view && { view } }, payload }); return { ...(r.body ? r.json() : {}), code: r.statusCode }; };
    call.zip = async (url, view) => { const r = await app.inject({ url, cookies: { sid, ...view && { view } } }); return r.statusCode === 200 ? unzip(r.rawPayload) : r.statusCode; };
    call.send = async (url, name, body) => { const r = await app.inject({ method: 'POST', url, cookies: { sid }, headers: { 'content-type': 'multipart/form-data; boundary=x' }, payload: `--x\r\nContent-Disposition: form-data; name="f"; filename="${name}"\r\nContent-Type: application/pdf\r\n\r\n${body}\r\n--x--\r\n` }); assert.equal(r.statusCode, 201, r.body); return (r.json().received ?? r.json().receipt.received)[0].id; };
    return call;
  };
  const [ann, bob, cat] = [await user('ann@x.com'), await user('bob@x.com'), await user('cat@x.com')]; // ann runs the board
  const unit = async (u) => (await u('GET', '/me')).communities[0].lots[0].id;
  return { pool, app, dir, user, ann, bob, cat, bobs: await unit(bob), cats: await unit(cat) };
}
const fee = { payee: 'Acme', purpose: 'Draft fee', amount: 1.95, period: 'month', paid_by: 'owner' };

test('every owner sees who gets paid, and a price change or removal never happens quietly', async () => {
  const { ann, bob, user, pool } = await setup();
  await pool.query('DELETE FROM costs'); await pool.query('DELETE FROM cost_changes');
  assert.equal((await bob('POST', `${O}/costs`, fee)).code, 403);
  for (const wrong of [{ payee: '' }, { amount: -1 }, { amount: '2' }, { amount: undefined }, { period: 'week' }, { paid_by: 'x' }, { document_id: 'nope' }]) assert.equal((await ann('POST', `${O}/costs`, { ...fee, ...wrong })).code, 400);
  const { id } = await ann('POST', `${O}/costs`, fee);
  await ann('POST', `${O}/costs`, { ...fee, payee: 'Roofer', amount: null });
  assert.equal((await bob('PUT', `${O}/costs/${id}`, fee)).code, 403);
  await ann('PUT', `${O}/costs/${id}`, { ...fee, notes: 'same price' });
  await ann('PUT', `${O}/costs/${id}`, { ...fee, amount: 2.5 });
  let v = await bob('GET', `${O}/costs`);
  assert.deepEqual(v.costs.map(c => [c.payee, c.amount_cents]), [['Acme', 250], ['Roofer', null]]);
  assert.equal((await bob('DELETE', `${O}/costs/${id}`)).code, 403);
  await ann('DELETE', `${O}/costs/${id}`);
  v = await bob('GET', `${O}/costs`);
  assert.equal(v.costs.length, 1);
  assert.deepEqual(v.changes.filter(c => c.cost_id === id).map(c => [c.change, c.amount_cents]), [['removed', 250], ['changed', 250], ['added', 195]]);
  await seedOther(pool);
  assert.equal((await (await user('out@x.com'))('GET', '/orgs/other/costs')).code, 404);
});
const seedOther = (pool) => pool.query("INSERT INTO orgs (id,name,kind,created_by) VALUES ('other','Other','hoa','z')");

test('owners see which board members opened their details, and neighbors do not', async () => {
  const { ann, bob, cat, bobs } = await setup();
  assert.deepEqual((await bob('GET', `/units/${bobs}/home`)).lookups, []);
  const seen = await ann('GET', `/units/${bobs}/home`);
  assert.equal(seen.lookups, null);
  await ann('GET', `/units/${bobs}/home`); // the same hour counts once
  await cat('GET', `/units/${bobs}/home`); // refused, so nothing was seen
  assert.equal((await ann.zip(`${O}/export.zip`))['README.txt'].includes('private'), true);
  const { lookups } = await bob('GET', `/units/${bobs}/home`);
  assert.deepEqual(lookups.map(l => [l.what, l.by]), [['export', 'ann@x.com'], ['page', 'ann@x.com']]);
  await ann('PATCH', `/units/${bobs}`, { owners: ['new@x.com'] }); // sold
});

const answers = Object.fromEntries(['dues', 'unpaid', 'other_unpaid', 'alterations', 'transfer_limits', 'projects', 'reserves', 'judgments', 'lawsuits', 'insurance', 'code_notices', 'leasehold', 'manager'].map(k => [k, k === 'unpaid' ? 'Owes <b>$12</b>' : 'None']));
test('a resale packet is free, private to the owners and the board, and fixed once issued', async () => {
  const { ann, bob, cat, user, bobs, pool, app } = await setup();
  const doc = await ann.send(`${O}/documents?folder=Rules`, 'by laws.pdf', 'the bylaws'), secret = await ann.send(`${O}/documents?folder=Rules&board_only=1`, 'secret.pdf', 'secret');
  assert.equal((await cat('POST', `/units/${bobs}/resale`, {})).code, 404);
  const { id } = await bob('POST', `/units/${bobs}/resale`, { note: 'Closing in May' });
  assert.equal((await bob('POST', `/units/${bobs}/resale`, {})).id, id); // asking twice is one request
  assert.equal((await cat('GET', `/resales/${id}`)).code, 404);
  assert.deepEqual((await cat('GET', `${O}/resales`)).resales, []);
  assert.equal((await bob('GET', `/resales/${id}`)).form, undefined);
  assert.equal((await bob('GET', `/resales/${id}/packet.zip`)).code, 409);
  const form = (await ann('GET', `/resales/${id}`)).form;
  assert.deepEqual(form.questions.map(x => x.key), Object.keys(answers));
  assert.equal(form.fees[0].purpose, 'Transfer fee');
  const send = (b) => ann('POST', `/resales/${id}/issue`, { answers, papers: { bylaws: doc }, name: 'Ann', confirm: true, ...b });
  assert.equal((await bob('POST', `/resales/${id}/issue`, { answers, name: 'Bob', confirm: true })).code, 403);
  for (const wrong of [{ answers: { ...answers, reserves: ' ' } }, { confirm: false }, { name: '' }, { papers: { bylaws: secret } }]) assert.equal((await send(wrong)).code, 400);
  assert.deepEqual((await Promise.all([send(), send()])).map(r => r.code).sort(), [200, 409]);
  await ann('DELETE', `${O}/documents/${doc}`); // the packet keeps its copy
  const files = await bob.zip(`/resales/${id}/packet.zip`);
  assert.equal(files['Bylaws - by laws.pdf'], 'the bylaws');
  const cert = files['Resale certificate.html'];
  assert.match(cert, /Charge for this packet<\/h2><p>None/);
  assert.match(cert, /Transfer fee: \$150\.00/);
  assert.match(cert, /Declaration: not included/);
  assert.ok(cert.includes(`Issued ${new Date().toLocaleDateString('en-US', { dateStyle: 'long' })}`)); // the local day, not UTC's
  assert.ok(!cert.includes('<b>'));
  assert.equal(await cat.zip(`/resales/${id}/packet.zip`), 404);
  assert.equal((await bob('GET', `/resales/${id}`)).intact, true);
  // The next packet starts from the shared answers, never from another unit's debts.
  const next = (await bob('POST', `/units/${bobs}/resale`, {})).id, saved = (await ann('GET', `/resales/${next}`)).form.saved.answers;
  assert.equal(saved.reserves, 'None'); assert.equal(saved.unpaid, undefined);
  assert.equal((await bob('POST', `/resales/${next}/cancel`)).code, 200);
  // Sold: the new owner sees neither the packet nor who looked.
  await ann('PATCH', `/units/${bobs}`, { owners: ['new@x.com'] });
  const neu = await user('new@x.com');
  assert.equal((await neu('GET', `/resales/${id}`)).code, 404);
  assert.deepEqual((await neu('GET', `${O}/resales`)).resales, []);
  assert.deepEqual((await neu('GET', `/units/${bobs}/home`)).lookups, []);
  assert.equal((await bob('GET', `/resales/${id}`)).code, 404);
  assert.equal((await app.inject('/audit/verify')).json().ok, true);
  const { doc: issued } = (await pool.query('SELECT doc FROM resales WHERE id=$1', [id])).rows[0];
  await pool.query('UPDATE resales SET doc=$1 WHERE id=$2', [issued.replace('None', 'Nil'), id]);
  assert.equal((await ann('GET', `/resales/${id}`)).intact, false);
});

test('an export holds what that person can see, and never how anyone voted', async () => {
  const { ann, bob, cat, bobs, cats, pool, app, dir } = await setup();
  await bob('POST', `/units/${bobs}/people`, { name: '=HYPERLINK("x")', phone: '555-BOB' });
  await cat('POST', `/units/${cats}/people`, { name: 'Cat', phone: '555-CAT' });
  const t = (await bob('POST', `${O}/tickets`, { title: 'Leak: a/b', description: 'Bobs leak' })).receipt.ticket_id;
  const photo = await bob.send(`/tickets/${t}/attachments`, 'pic.pdf', 'bobs photo');
  await cat('POST', `${O}/tickets`, { title: 'Cats secret' });
  await ann('POST', `/tickets/${t}/messages`, { body: 'board note', internal: true });
  await ann.send(`${O}/documents?folder=Rules&board_only=1`, 'secret.pdf', 'board secret');
  await ann('PATCH', `${O}/rules`, { online_voting: 'binding', require_current: false });
  const m = (await ann('GET', `${O}/meetings`)).meetings[0].id;
  await pool.query("INSERT INTO votes (item_id,lot_id,choice,cast_by) SELECT id,$1,'no','VOTED-HERE' FROM items WHERE meeting_id=$2 AND kind='motion'", [cats, m]);
  await pool.query("INSERT INTO proxies (id,lot_id,grantor_id,proxy_email,proxy_name,meeting_id,scope,instructions,signature,signed_at,expires_at,doc,doc_hash) VALUES ('p1',$1,'x','z@x.com','Zed',$2,'full','{}','Cat',now(),now(),$3,'h')", [cats, m, JSON.stringify({ holder: 'ZED-HOLDS' })]);

  const own = await bob.zip(`${O}/export.zip`), mine = Object.values(own).join('\n');
  for (const yes of ['555-BOB', 'Bobs leak', 'bobs photo', 'Bank draft fee']) assert.ok(mine.includes(yes), yes);
  for (const no of ['555-CAT', 'Cats secret', 'board note', 'board secret', 'cat@x.com', 'VOTED-HERE', 'ZED-HOLDS']) assert.ok(!mine.includes(no), no);
  assert.equal(own['data/activity.json'], undefined);
  assert.ok(own['people.csv'].includes(`"'=HYPERLINK(""x"")"`)); // a spreadsheet must not run it
  assert.ok(Object.keys(own).some(n => /^files\/requests\/Leak_ a_b .*\/pic\.pdf$/.test(n)));

  const all = await ann.zip(`${O}/export.zip`), full = Object.values(all).join('\n');
  for (const yes of ['555-BOB', '555-CAT', 'Cats secret', 'board note', 'board secret', 'ZED-HOLDS']) assert.ok(full.includes(yes), yes);
  assert.ok(!full.includes('VOTED-HERE') && !full.includes('cast_by'));
  assert.ok(all['data/activity.json'].includes('data_exported'));
  const asOwner = Object.values(await ann.zip(`${O}/export.zip`, 'resident')).join('\n');
  assert.ok(!asOwner.includes('555-CAT') && !asOwner.includes('board note'));
  assert.equal((await app.inject(`${O}/export.zip`)).statusCode, 401);

  await rm(join(dir, t, photo));
  assert.match((await bob.zip(`${O}/export.zip`))['missing-files.txt'], /pic\.pdf/);
});

test('zip names are safe and never collide', async () => {
  assert.equal(safeName('../../etc/passwd'), '_.._etc_passwd');
  assert.equal(safeName('...'), 'file');
  const parts = [];
  for await (const c of zip([{ name: 'a/x.txt', text: '1' }, { name: 'a/X.txt', text: '2' }, { name: 'ü.txt', text: '' }])) parts.push(c);
  assert.deepEqual(unzip(Buffer.concat(parts)), { 'a/x.txt': '1', 'a/X (2).txt': '2', 'ü.txt': '' });
});
