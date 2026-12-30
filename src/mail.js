// Email alerts about requests. An alert is written to a queue in the database and sent within a minute, so a slow or broken
// mail service never holds up a request or loses an alert, and several updates for one person arrive as one email.
// LEGAL: these are a convenience, not notice. Violations, meetings and announcements are never emailed from here, so that
// nobody mistakes one for the notice that the law or the bylaws ask for.
import nodemailer from 'nodemailer';

const GIVE_UP = 3 * 864e5; // an alert older than this is no longer news
const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim();

// Reads the settings. Returns null when email is off, and throws when it is only half set up.
export function mailSettings({ SMTP_URL, MAIL_FROM, SITE_URL }) {
  if (!SMTP_URL && !MAIL_FROM) return null;
  const missing = Object.entries({ SMTP_URL, MAIL_FROM, SITE_URL }).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) throw new Error(`Email alerts also need ${missing.join(' and ')} in .env. See "Email alerts" in the README.`);
  let smtp, site;
  try { smtp = new URL(SMTP_URL); site = new URL(SITE_URL); } catch { throw new Error('SMTP_URL and SITE_URL in .env must be full addresses. See "Email alerts" in the README.'); }
  if (!['smtp:', 'smtps:'].includes(smtp.protocol)) throw new Error('SMTP_URL in .env must start with smtps:// or smtp://');
  if (!['http:', 'https:'].includes(site.protocol)) throw new Error('SITE_URL in .env must start with https:// (or http:// on your own computer)');
  // Never send the password or an alert unencrypted, except to a mail server on this computer.
  const local = ['localhost', '127.0.0.1'].includes(smtp.hostname);
  const transport = nodemailer.createTransport({ url: SMTP_URL, requireTLS: smtp.protocol === 'smtp:' && !local, connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000 });
  return { site: SITE_URL.replace(/\/+$/, ''), send: (to, subject, text) => transport.sendMail({ from: MAIL_FROM, to: { name: '', address: to }, subject, text }) };
}

export function registerMail(app, { pool, me, roleIn, mail }) {
  const q = async (s, p = []) => (await pool.query(s, p)).rows;

  // Queues one line about a request. to: 'board', or 'owner' for the person who filed it. Whoever did it (by) is left out.
  // Only people who have signed in get email, so nobody can point Fixlog at a stranger's address by typing it in.
  // An alert that can't be queued must not undo the thing it is about, so errors are logged and go no further.
  async function alert(ticketId, to, line, by) {
    if (!mail) return;
    try {
      const [t] = await q('SELECT id, org_id, title, kind, user_id, on_behalf FROM tickets WHERE id=$1', [ticketId]);
      if (t.kind !== 'request' || (to === 'owner' && t.on_behalf)) return; // on_behalf: whoever filed it was only taking a message
      const people = to === 'board' ? await q('SELECT u.id, u.email FROM users u JOIN org_board b ON b.email=u.email WHERE b.org_id=$1', [t.org_id])
        : await q('SELECT id, email FROM users WHERE id=$1', [t.user_id]);
      const now = new Date().toISOString();
      for (const p of people) if (p.id !== by)
        await pool.query('INSERT INTO mail_queue (email, org_id, ticket_id, audience, line, created_at, next_at) VALUES ($1,$2,$3,$4,$5,$6,$6)', [p.email, t.org_id, t.id, to, oneLine(`${line}: ${t.title}`), now]);
    } catch (e) { app.log.error(e, 'an email alert could not be queued'); }
  }

  // Sends what is waiting: one email per person and community. Returns how many went out.
  let sending = false;
  app.sendAlerts = async (now = new Date()) => {
    if (!mail || sending) return 0;
    sending = true;
    try {
      const drop = (list) => Promise.all(list.map(r => pool.query('DELETE FROM mail_queue WHERE id=$1', [r.id])));
      const off = new Set((await q('SELECT email FROM mail_off')).map(r => r.email)), groups = new Map();
      for (const r of await q('SELECT * FROM mail_queue WHERE next_at <= $1 ORDER BY id', [now.toISOString()])) {
        // Checked again now: someone may have left the board, sold their unit or turned email off since.
        const role = off.has(r.email) ? null : await roleIn({ email: r.email }, r.org_id);
        const old = now - new Date(r.created_at) > GIVE_UP;
        if (old) app.log.error({ tries: r.tries }, 'an email alert was dropped after three days of failing to send');
        if (old || !(role === 'board' || (role === 'owner' && r.audience === 'owner'))) { await drop([r]); continue; }
        const key = JSON.stringify([r.email, r.org_id]);
        groups.set(key, [...groups.get(key) ?? [], r]);
      }
      let sent = 0;
      for (const list of groups.values()) {
        const { email, org_id } = list[0], name = oneLine((await q('SELECT name FROM orgs WHERE id=$1', [org_id]))[0].name);
        const lines = [...new Map(list.map(r => [`${r.ticket_id} ${r.line}`, r])).values()];
        try {
          await mail.send(email, lines.length === 1 ? lines[0].line : `${lines.length} updates from ${name}`,
            `${name}\n\n${lines.map(r => `${r.line}\n${mail.site}/#/request/${r.ticket_id}`).join('\n\n')}\n\n--\nSent by Fixlog. Replies to this email are not read: answer in Fixlog instead.\nTurn these emails off: ${mail.site}/#/alerts\n`);
        } catch (e) {
          app.log.error({ reason: oneLine(e.message).slice(0, 200) }, 'email could not be sent; it will be tried again');
          for (const r of list) await pool.query('UPDATE mail_queue SET tries=tries+1, next_at=$1 WHERE id=$2', [new Date(+now + Math.min(2 ** r.tries, 60) * 6e4).toISOString(), r.id]);
          continue;
        }
        await drop(list);
        sent++;
      }
      return sent;
    } finally { sending = false; }
  };

  app.get('/alerts', async (req, reply) => {
    const u = await me(req);
    if (!u) return reply.code(401).send({ error: 'login required' });
    return { available: !!mail, on: !(await q('SELECT email FROM mail_off WHERE email=$1', [u.email])).length, email: u.email };
  });
  app.put('/alerts', async (req, reply) => {
    const u = await me(req);
    if (!u) return reply.code(401).send({ error: 'login required' });
    if (typeof req.body?.on !== 'boolean') return reply.code(400).send({ error: 'on must be true or false' });
    await pool.query(req.body.on ? 'DELETE FROM mail_off WHERE email=$1' : 'INSERT INTO mail_off (email) VALUES ($1) ON CONFLICT (email) DO NOTHING', [u.email]);
    return { on: req.body.on };
  });
  return alert;
}
