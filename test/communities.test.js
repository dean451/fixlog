import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshPool } from '../scripts/pool-for-tests.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, schemaSql } from '../src/app.js';
import { seed } from '../src/seed.js';

const file = (name, content, type = 'application/pdf') => {
  const b = 'xBx';
  return { headers: { 'content-type': `multipart/form-data; boundary=${b}` }, payload: Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n${content}\r\n--${b}--\r\n`) };
};
async function setup({ demo = true, ...opts } = {}) {
  const pool = await freshPool();
  await pool.query(schemaSql);
  if (demo) await seed(pool, 4);
  const app = await build({ pool, uploadDir: await mkdtemp(join(tmpdir(), 'c-')), ...opts });
  const as = (cookies) => async (method, url, payload) => {
    const r = await app.inject({ method, url, cookies, ...(payload?.headers ? payload : { payload }) });
    let j = {}; try { j = r.json(); } catch { /* a file */ }
    return { ...j, code: r.statusCode, raw: r };
  };
  const user = async (email) => as({ sid: (await app.inject({ method: 'POST', url: '/auth/dev', payload: { email } })).cookies[0].value });
  return { pool, app, user, as };
}

test('two communities never see or run each other', async () => {
  const { user, pool } = await setup();
  const ann = await user('ann@x.com'), out = await user('zoe@x.com'); // ann runs the demo; zoe is only an owner there
  const id = (await out('POST', '/communities', { name: 'Oak Hill', units: ['1 Oak St', '2 Oak St'] })).id;
  assert.deepEqual((await out('GET', '/me')).communities.map(c => [c.name, c.role]), [['Demo HOA', 'owner'], ['Oak Hill', 'board']]);
  assert.deepEqual((await ann('GET', '/me')).communities.map(c => c.name), ['Demo HOA']);

  // Everything in Oak Hill, as its own board
  const o = `/orgs/${id}`, units = (await out('GET', `${o}/units`)).units;
  await out('PATCH', `/units/${units[0].id}`, { owners: ['kim@x.com'] });
  const meeting = (await out('POST', `${o}/meetings`, { title: 'First', items: ['Budget'] })).id;
  const ticket = (await out('POST', `${o}/tickets`, { title: 'Leak' })).receipt.ticket_id;
  await out('POST', `${o}/announcements`, { title: 'Hi', body: 'Hello' });
  assert.equal((await out('POST', `${o}/documents?folder=Rules`, file('Rules.pdf', 'text'))).code, 201);
  const doc = (await out('GET', `${o}/documents`)).documents[0].id;

  // Ann runs the demo community, which must count for nothing here.
  for (const u of ['', '/meetings', '/voting', '/rules', '/units', '/audit', '/tickets', '/announcements', '/documents', `/documents/${doc}`, '/calendar', '/community'].slice(1)) assert.equal((await ann('GET', o + u)).code, 404, u);
  for (const [m, u, b] of [['GET', `/meetings/${meeting}`], ['GET', `/meetings/${meeting}/desk`], ['POST', `/meetings/${meeting}/open`], ['GET', `/tickets/${ticket}`], ['PATCH', `/tickets/${ticket}`, { status: 'done' }],
    ['PATCH', `/units/${units[0].id}`, { owners: ['ann@x.com'] }], ['PATCH', `${o}/rules`, { online_voting: 'binding' }], ['PUT', `${o}/board`, { emails: ['ann@x.com'] }], ['PATCH', `${o}/community`, { name: 'Mine' }],
    ['POST', `${o}/tickets`, { title: 'x' }], ['POST', `${o}/announcements`, { title: 'x', body: 'x' }], ['DELETE', `${o}/documents/${doc}`], ['PUT', `${o}/units`, { units: [] }], ['POST', `${o}/meetings`, { title: 'x' }]]) assert.equal((await ann(m, u, b)).code, 404, `${m} ${u}`);
  // Nor can she reach across by naming her own community with someone else's record.
  assert.equal((await ann('GET', `/orgs/hoa1/documents/${doc}`)).code, 404);
  assert.equal((await ann('DELETE', `/orgs/hoa1/documents/${doc}`)).code, 404);
  assert.equal((await ann('POST', '/orgs/hoa1/tickets', { title: 'x', lot_id: units[0].id })).code, 403);
  assert.ok(!JSON.stringify(await ann('GET', '/orgs/hoa1/audit')).includes('Oak'));
  // Zoe runs Oak Hill, and is still only an owner in the demo.
  assert.equal((await out('GET', '/orgs/hoa1/units')).code, 403);
  assert.equal((await pool.query('SELECT * FROM org_board WHERE org_id=$1', [id])).rows.length, 1);
});

test('someone who only holds a proxy reaches the meeting and nothing else', async () => {
  const { user, pool } = await setup({ demo: false });
  const a = await user('a@x.com'), id = (await a('POST', '/communities', { name: 'C', units: ['1', '2'] })).id, o = `/orgs/${id}`;
  await a('PATCH', `/units/${(await a('GET', `${o}/units`)).units[0].id}`, { owners: ['a@x.com'] });
  const m = (await a('POST', `${o}/meetings`, { title: 'M', items: ['Budget'] })).id, lot = (await a('GET', '/me')).communities[0].lots[0].id;
  const p = await user('friend@x.com');
  assert.equal((await p('GET', `/meetings/${m}`)).code, 404);
  await a('PATCH', `${o}/rules`, { proxy_months: 3 });
  const proxy = (await a('POST', `/meetings/${m}/proxy`, { lot_id: lot, proxy_name: 'F', proxy_email: 'friend@x.com', signature: 'A', agree: true })).id;
  const doc = (await a('GET', `/proxies/${proxy}`)).proxy, months = (new Date(doc.expires_at) - new Date(doc.signed_at)) / 864e5;
  assert.ok(months > 88 && months < 93); // three months, as set
  assert.equal((await p('GET', '/me')).communities[0].role, 'proxy');
  for (const u of [`/meetings/${m}`, `${o}/meetings`, `${o}/voting`, `/proxies/${proxy}`]) assert.equal((await p('GET', u)).code, 200, u);
  for (const u of ['/tickets', '/documents', '/announcements', '/calendar', '/community', '/units', '/audit']) assert.equal((await p('GET', o + u)).code, 403, u);
  await pool.query('UPDATE proxies SET expires_at=$1', [new Date(0).toISOString()]);
  assert.equal((await p('GET', `/meetings/${m}`)).code, 404);
});

test('announcements, documents, calendar and contacts', async () => {
  const { user } = await setup();
  const a = await user('a@x.com'), b = await user('b@x.com'), o = '/orgs/hoa1';
  const news = async (who) => (await who('GET', `${o}/announcements`)).announcements;
  const start = await news(b);
  await b('POST', `${o}/announcements/read`, { last_id: Math.max(...start.map(x => x.id)) });
  const id = (await a('POST', `${o}/announcements`, { title: 'Pool', body: 'Closed', pinned: true })).id;
  assert.deepEqual((await news(b)).filter(x => x.is_new).map(x => x.title), ['Pool']);
  assert.equal((await news(a))[0].is_new, false); // not new to whoever wrote it
  for (const x of [{ title: '', body: 'x' }, { title: 'x', body: ' ' }]) assert.equal((await a('POST', `${o}/announcements`, x)).code, 400);
  assert.equal((await b('POST', `${o}/announcements`, { title: 'x', body: 'x' })).code, 403);
  assert.equal((await a('DELETE', `${o}/announcements/${id}`)).code, 200);
  assert.equal((await news(b)).length, start.length);

  await a('POST', `${o}/documents?folder=Rules`, file('House rules.pdf', 'pdf bytes'));
  await a('POST', `${o}/documents?folder=Contracts&board_only=1`, file('Bid.html', '<script>1</script>', 'text/html'));
  assert.equal((await a('POST', `${o}/documents?folder=`, file('x.pdf', 'x'))).code, 400);
  assert.equal((await b('POST', `${o}/documents?folder=Rules`, file('x.pdf', 'x'))).code, 403);
  const all = (await a('GET', `${o}/documents`)).documents, mine = (await b('GET', `${o}/documents`)).documents;
  assert.deepEqual([all.length, mine.map(d => d.title)], [2, ['House rules']]);
  const bid = all.find(d => d.board_only).id, shown = (await b('GET', `${o}/documents/${mine[0].id}`)).raw;
  assert.equal(shown.body, 'pdf bytes');
  assert.match(shown.headers['content-disposition'], /^inline/);
  assert.equal((await b('GET', `${o}/documents/${bid}`)).code, 404);
  assert.match((await a('GET', `${o}/documents/${bid}`)).raw.headers['content-disposition'], /^attachment/); // never runs here

  const at = (h) => new Date(Date.now() + h * 36e5).toISOString();
  assert.equal((await a('POST', `${o}/calendar`, { title: 'Party', starts_at: at(5), ends_at: at(2) })).code, 400);
  assert.equal((await a('POST', `${o}/calendar`, { title: 'Party', starts_at: 'soon' })).code, 400);
  assert.equal((await a('POST', `${o}/calendar`, { title: 'Party', starts_at: at(2), ends_at: at(5) })).code, 201);
  assert.ok((await b('GET', `${o}/calendar`)).events.some(e => e.title === 'Party'));

  assert.equal((await a('PATCH', `${o}/community`, { website: 'javascript:alert(1)' })).code, 400);
  assert.equal((await a('PATCH', `${o}/community`, { reply_hours: 0 })).code, 400);
  assert.equal((await a('PATCH', `${o}/community`, { people: [{ role: 'x' }] })).code, 400);
  assert.equal((await a('PATCH', `${o}/community`, { name: 'Elm Court', reply_hours: 24, categories: ['Lift', 'Other', 'Roof'], people: [{ name: 'Jo', role: 'Chair' }] })).code, 200);
  const c = await b('GET', `${o}/community`);
  assert.deepEqual([c.info.name, c.info.phone, c.people.map(p => p.name), c.board], ['Elm Court', '555-0100', ['Jo'], null]);
  assert.deepEqual((await b('GET', `${o}/categories`)).categories, ['Lift', 'Roof', 'Other']);
  const due = async (category) => (await b('POST', `${o}/tickets`, { title: 'x', category })).receipt;
  assert.ok(Math.abs(new Date((await due('Lift')).respond_by) - Date.now() - 24 * 36e5) < 6e4);
  assert.ok((await due('Account or balance')).ticket_id); // a question to the board is a request too
  assert.match((await b('POST', `${o}/tickets`, { title: 'x', category: 'Plumbing' })).error, /unknown/);

  assert.equal((await a('PUT', `${o}/board`, { emails: [] })).code, 400);
  assert.equal((await a('PUT', `${o}/board`, { emails: ['B@x.com'] })).code, 200); // hands over to b
  assert.equal((await a('GET', `${o}/units`)).code, 403);
  assert.equal((await b('GET', `${o}/units`)).code, 200);
  assert.deepEqual((await b('GET', '/audit/verify')).ok, true);
});

test('who may set up a community', async () => {
  const { pool, app, as } = await setup({ demo: false, googleClientId: 'x' }); // as in production: no development sign-in
  await pool.query("INSERT INTO users (id,email,name) VALUES ('u1','one@x.com','One'),('u2','two@x.com','Two')");
  const one = as({ sid: app.signCookie('u1') }), two = as({ sid: app.signCookie('u2') });
  assert.deepEqual([(await two('GET', '/me')).communities, (await two('GET', '/me')).can_create], [[], true]);
  for (const x of [{ name: '', units: ['1'] }, { name: 'A', units: [] }, { name: 'A', units: ['1', '1 '] }]) assert.equal((await one('POST', '/communities', x)).code, 400);
  assert.equal((await one('POST', '/communities', { name: 'A', units: ['1'] })).code, 201);
  assert.equal((await two('POST', '/communities', { name: 'B', units: ['1'] })).code, 403); // closed once the server has one
  assert.equal((await as({})('POST', '/communities', { name: 'B', units: ['1'] })).code, 401);
});
