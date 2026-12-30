// Requests taken over the phone by an outside answering service, such as an AI phone agent. Nothing here is specific to one
// service: anything that can send JSON with a secret header can use it (see docs/phone-agent.md).
// Each service gets a key of its own, which can file requests for one community and do nothing else. It can't read anything.
// A caller is never verified, so nothing a caller says gives anyone access: these requests are for the board only.
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { suggestType } from './types.js';

const PER_HOUR = 60; // for each key, so a leaked key or a looping agent can't bury the board
export const URGENT_HOURS = 1; // an urgent request is overdue without a reply this soon
const sha = (s) => createHash('sha256').update(s).digest('hex');
const clean = (v, max) => (typeof v === 'string' || typeof v === 'number') ? String(v).trim().slice(0, max) : '';
// "Apt. 101", "#101" and "unit 101" are all Unit 101.
const unitKey = (s) => s.toLowerCase().replace(/\b(unit|apartment|apt|suite|ste|number|no|lot|home|house)\b/g, '').replace(/[^a-z0-9]/g, '');

export async function registerIntake(app, { pool, access, audit, log, alert, getOrg, categoriesFor, endOfDay }) {
  const q = async (s, p = []) => (await pool.query(s, p)).rows;
  const board = (req, reply) => access(req, reply, req.params.orgId, ['board']);

  app.get('/orgs/:orgId/phone', async (req, reply) => {
    if (!(await board(req, reply))) return;
    return { services: await q('SELECT id, name, created_at, last_used_at FROM intake_keys WHERE org_id=$1 AND removed=false ORDER BY created_at', [req.params.orgId]) };
  });
  app.post('/orgs/:orgId/phone', async (req, reply) => {
    const u = await board(req, reply); if (!u) return;
    const name = clean(req.body?.name, 60), org = req.params.orgId;
    if (!name) return reply.code(400).send({ error: 'name the service' });
    const id = randomUUID(), key = `fixlog_${randomBytes(32).toString('base64url')}`;
    // Only a fingerprint is kept, so the key can't be read back out of the database or a backup.
    await pool.query('INSERT INTO intake_keys (id, org_id, name, key_hash, created_at) VALUES ($1,$2,$3,$4,$5)', [id, org, name, sha(key), new Date().toISOString()]);
    await audit('phone_added', { org, title: name, by: u.id });
    return reply.code(201).send({ id, key });
  });
  app.delete('/orgs/:orgId/phone/:id', async (req, reply) => {
    const u = await board(req, reply); if (!u) return;
    const [k] = await q('UPDATE intake_keys SET removed=true WHERE id=$1 AND org_id=$2 AND removed=false RETURNING name', [req.params.id, req.params.orgId]);
    if (!k) return reply.code(404).send({ error: 'not found' });
    await audit('phone_removed', { org: req.params.orgId, title: k.name, by: u.id });
    return { ok: true };
  });

  // One at a time, so the same call sent twice at once can't make two requests. Covers one server process, like the audit queue.
  let tail = Promise.resolve();
  app.post('/intake/requests', (req, reply) => { const run = tail.then(() => take(req, reply)); tail = run.catch(() => {}); return run; });
  // Errors are worded for the agent, which reads them and can ask the caller again.
  async function take(req, reply) {
    const no = (code, error) => reply.code(code).send({ ok: false, error });
    const key = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
    const [k] = key ? await q('SELECT * FROM intake_keys WHERE key_hash=$1 AND removed=false', [sha(key)]) : [];
    if (!k) return no(401, 'the key is missing or no longer valid');
    const b = req.body?.args && typeof req.body.args === 'object' ? req.body.args : req.body ?? {}; // some services wrap what they send
    const title = clean(b.summary, 200).replace(/\s+/g, ' ');
    if (!title) return no(400, 'summary is required: say in one line what the problem is');

    const now = Date.now(), org = await getOrg(k.org_id), print = `phone:${k.id}:${sha(JSON.stringify(b))}`;
    const recent = await q('SELECT id, client_id, urgent FROM tickets WHERE intake_key=$1 AND created_at > $2', [k.id, new Date(now - 36e5).toISOString()]);
    const done = (id, urgent, more = {}) => ({ ok: true, reference: id.slice(0, 8), urgent, ...more });
    const same = recent.find(t => t.client_id === print); // a retry after a dropped connection
    if (same) return done(same.id, same.urgent, { duplicate: true });
    if (recent.length >= PER_HOUR) return no(429, 'too many requests in the last hour: ask the caller to email the board');

    const urgent = b.urgent === true || /^(true|yes|1)$/i.test(clean(b.urgent, 5));
    const said = { name: clean(b.caller_name, 200), phone: clean(b.caller_phone, 50), unit: clean(b.unit, 100), type: clean(b.category, 60) };
    const matches = said.unit && unitKey(said.unit) ? (await q('SELECT id, address FROM lots WHERE org_id=$1', [org.id])).filter(l => unitKey(l.address) === unitKey(said.unit)) : [];
    const lot = matches.length === 1 ? matches[0] : null;
    const category = categoriesFor(org).find(c => c.toLowerCase() === said.type.toLowerCase()) ?? suggestType(title, categoriesFor(org));
    const description = [clean(b.details, 4000), said.phone && `Call back: ${said.phone}`, said.unit && !lot && `Unit, as the caller said it: ${said.unit}`].filter(Boolean).join('\n\n');
    const id = randomUUID(), due = new Date(now + (urgent ? Math.min(URGENT_HOURS, org.sla_hours) : org.sla_hours) * 36e5);
    await pool.query(`INSERT INTO tickets (id, org_id, title, description, requester_name, requester_contact, channel, created_at, due_at, lot_id, category, client_id, on_behalf, fix_by, urgent, intake_key)
      VALUES ($1,$2,$3,$4,$5,$6,'phone',$7,$8,$9,$10,$11,true,$12,$13,$14)`,
      [id, org.id, title, description || null, said.name || 'A caller', said.phone || null, new Date(now).toISOString(), due.toISOString(), lot?.id ?? null, category, print, endOfDay(now + org.fix_days * 864e5).toISOString(), urgent, k.id]);
    await pool.query('UPDATE intake_keys SET last_used_at=$1 WHERE id=$2', [new Date(now).toISOString(), k.id]);
    await log(id, 'created', `by phone, ${k.name}`);
    await alert(id, 'board', urgent ? 'URGENT, by phone' : 'New request by phone');
    return reply.code(201).send(done(id, urgent));
  }
}
