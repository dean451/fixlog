import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshPool } from '../scripts/pool-for-tests.js';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, schemaSql } from '../src/app.js';
import { seed } from '../src/seed.js';
import { HOA_TYPES, OLD_TYPES, suggestType } from '../src/types.js';

async function setup(opts = {}) {
  const pool = await freshPool();
  await pool.query(schemaSql);
  await seed(pool);
  const uploadDir = await mkdtemp(join(tmpdir(), 'r-'));
  const app = await build({ pool, uploadDir, ...opts });
  const as = async (email) => {
    const cookies = { sid: (await app.inject({ method: 'POST', url: '/auth/dev', payload: { email } })).cookies[0].value };
    return (method, url, payload, headers) => app.inject({ method, url, payload, headers, cookies });
  };
  const board = await as('board@x.com'), ann = await as('ann@x.com'), bob = await as('bob@x.com');
  const file = async (who, extra = {}) => (await who('POST', '/orgs/hoa1/tickets', { title: 'Hose bib', ...extra })).json().receipt.ticket_id;
  return { app, uploadDir, board, ann, bob, file };
}
const send = (who, url, content, { name = 'a.jpg', type = 'image/jpeg' } = {}) => who('POST', url, Buffer.concat([
  Buffer.from(`--B\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`),
  content, Buffer.from('\r\n--B--\r\n')]), { 'content-type': 'multipart/form-data; boundary=B' });

test('photos come back byte for byte, to the right people only', async () => {
  const { app, board, ann, bob, file } = await setup();
  const id = await file(ann), url = `/tickets/${id}/attachments`;
  const photo = Buffer.from(Array.from({ length: 300000 }, (_, i) => i % 251));
  const got = (await send(ann, url, photo)).json().receipt.received[0];
  for (const who of [ann, board]) {
    const r = await who('GET', `${url}/${got.id}`);
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers['content-type'], 'image/jpeg');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.ok(r.rawPayload.equals(photo));
  }
  assert.equal((await bob('GET', `${url}/${got.id}`)).statusCode, 404);
  assert.equal((await app.inject({ url: `${url}/${got.id}` })).statusCode, 401);
  assert.equal((await ann('GET', `/tickets/${await file(ann)}/attachments/${got.id}`)).statusCode, 404); // another request
  const part = await ann('GET', `${url}/${got.id}`, undefined, { range: 'bytes=10-19' });
  assert.equal(part.statusCode, 206);
  assert.ok(part.rawPayload.equals(photo.subarray(10, 20)));

  const html = (await send(ann, url, Buffer.from('<script>1</script>'), { name: 'x"é.html', type: 'text/html' })).json().receipt.received[0];
  const r = await ann('GET', `${url}/${html.id}`);
  assert.equal(r.headers['content-type'], 'application/octet-stream');
  assert.match(r.headers['content-disposition'], /^attachment/);
});

test('retries never duplicate, and bad uploads leave nothing behind', async () => {
  const { uploadDir, ann, file } = await setup({ maxFile: 1000 });
  const id = await file(ann, { client_id: 'k1' });
  assert.equal(await file(ann, { client_id: 'k1' }), id);
  assert.equal((await ann('GET', '/orgs/hoa1/tickets')).json().tickets.length, 1);

  const url = `/tickets/${id}/attachments`;
  const first = (await send(ann, url, Buffer.from('photo'))).json().receipt.received[0];
  const again = (await send(ann, url, Buffer.from('photo'))).json().receipt.received[0];
  assert.deepEqual([again.id, again.duplicate], [first.id, true]);
  assert.equal((await send(ann, url, Buffer.alloc(5000, 1))).statusCode, 413);
  assert.equal((await send(ann, url, Buffer.alloc(0))).statusCode, 400);
  assert.deepEqual(await readdir(join(uploadDir, id)), [first.id]);
  assert.equal((await ann('GET', `/tickets/${id}`)).json().attachments.length, 1);

  for (let i = 0; i < 2; i++) await ann('POST', `/tickets/${id}/messages`, { body: 'Any news?', client_id: 'm1' });
  assert.equal((await ann('GET', `/tickets/${id}`)).json().messages.length, 1);
});

test('conversation: replies acknowledge, notes stay internal, unread is tracked', async () => {
  const { app, board, ann, bob, file } = await setup();
  const id = await file(ann), url = `/tickets/${id}`;
  const unread = async (who) => (await who('GET', '/orgs/hoa1/tickets')).json().tickets.find(t => t.id === id).unread;

  assert.equal((await board('POST', `${url}/messages`, { body: 'Ask the plumber', internal: true })).statusCode, 201);
  const note = (await send(board, `${url}/attachments?internal=1`, Buffer.from('quote'))).json().receipt.received[0];
  let v = (await ann('GET', url)).json();
  assert.deepEqual([v.messages.length, v.attachments.length, v.ticket.status, await unread(ann)], [0, 0, 'submitted', false]);
  assert.deepEqual(v.timeline.map(e => e.type), ['created']);
  assert.equal((await ann('GET', `${url}/attachments/${note.id}`)).statusCode, 404);
  assert.equal((await board('GET', url)).json().messages.length, 1);

  await board('POST', `${url}/messages`, { body: 'Plumber comes Tuesday' });
  v = (await ann('GET', url)).json();
  assert.equal(v.ticket.status, 'acknowledged');
  assert.deepEqual([v.messages[0].body, v.messages[0].author_role, v.messages[0].mine], ['Plumber comes Tuesday', 'board', false]);
  assert.equal(await unread(ann), true);
  await ann('POST', `${url}/read`, { last_message_id: v.messages[0].id });
  assert.equal(await unread(ann), false);
  await ann('POST', `${url}/messages`, { body: 'Thanks' });
  assert.deepEqual([await unread(ann), await unread(board)], [false, true]);

  assert.equal((await ann('POST', `${url}/messages`, { body: 'x', internal: true })).statusCode, 403);
  assert.equal((await ann('POST', `${url}/messages`, { body: '  ' })).statusCode, 400);
  assert.equal((await bob('POST', `${url}/messages`, { body: 'x' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: `${url}/messages`, payload: { body: 'x' } })).statusCode, 401);
});

test('a type is suggested from the words, and only from the list this community uses', async () => {
  for (const [words, type] of [['Water leaking under the kitchen sink', 'Water leak'], ['Toilet is clogged', 'Plumbing'], ['Roof leaking over unit 12', 'Roof and gutters'], ['Light out by the stairs', 'Lighting'], ['Front gate stuck open', 'Gates, fences and locks'],
    ['Smells like gas in the hallway', 'Fire and life safety'], ['Big puddle by building 3', 'Drainage and standing water'], ['Dumpster overflowing', 'Trash and cleaning'], ['Car parked in my spot', 'Parking and towing'], ['Loose railing on the second floor', 'Stairs, railings and walkways'],
    ['Water heater not working', 'Plumbing'], ['AC is blowing warm air', 'Heating and cooling'], ['Tree branch about to fall', 'Landscaping and trees'], ['Sprinklers run all night', 'Landscaping and trees'], ['Pool is green', 'Pool and shared areas'], ['Roaches in the laundry room', 'Pests and animals'], ['Mailbox lock broken', 'Mailboxes and packages'],
    ['Window will not close', 'Windows and doors'], ['Paint peeling near the entrance', 'Walls, siding and paint'], ['No power in half the kitchen', 'Electrical'], ['Fence around the dumpsters is rotting', 'Gates, fences and locks'], ['Trash piled up by the fence', 'Trash and cleaning'], ['Decorative stone needs to be powerwashed', 'Walls, siding and paint'], ['Something strange happened', 'Other'], ['Important: plants look sad', 'Other']]) assert.equal(suggestType(words, HOA_TYPES), type, words);
  assert.equal(suggestType('Pool is green', ['Plumbing', 'Other']), 'Other');
  for (const t of HOA_TYPES) assert.ok(t.length <= 60);
  // Saving settings without touching the list keeps the usual one, so later improvements still arrive.
  const { board } = await setup(), c = '/orgs/hoa1/community', types = async () => (await board('GET', c)).json().info.categories;
  assert.equal((await board('PATCH', c, { categories: OLD_TYPES })).statusCode, 200);
  assert.deepEqual(await types(), HOA_TYPES);
  await board('PATCH', c, { categories: ['Boats'] });
  assert.deepEqual(await types(), ['Boats', 'Other']);
});

test('an owner reports in one line, and the board sees their unit and picks the type', async () => {
  const { ann, board, file } = await setup();
  const id = await file(ann, { title: 'Water leaking under the kitchen sink' });
  const t = (await board('GET', `/tickets/${id}`)).json().ticket;
  assert.deepEqual([t.category, t.lot_id, t.from_units.length > 0, t.types.includes('Plumbing')], ['Water leak', null, true, true]);
  assert.equal((await board('PATCH', `/tickets/${id}`, { category: 'Nonsense' })).statusCode, 400);
  assert.equal((await board('PATCH', `/tickets/${id}`, { category: 'Plumbing' })).json().category, 'Plumbing');
  assert.equal((await ann('PATCH', `/tickets/${id}`, { category: 'Other' })).statusCode, 403);
  const seen = (await ann('GET', `/tickets/${id}`)).json().ticket;
  assert.deepEqual([seen.types, seen.from_units], [undefined, undefined]);
});
