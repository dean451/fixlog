// Email: alerts about requests, and announcements the board chooses to email. Each is written to a queue in the database and sent within a minute, so a slow or broken
// mail service never holds up a request or loses an alert, and several updates for one person arrive as one email.
// LEGAL: these are a convenience, not notice. Violations and meetings are never emailed from here, and an emailed
// announcement says that it is not legal notice, so that nobody mistakes one for what the law or the bylaws ask for.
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

export function registerMail(app, { pool, homes, me, roleIn, mail }) {
  const q = async (s, p = []) => (await pool.query(s, p)).rows;

  // Queues one line about a request. to: 'board', 'owner' for the person who filed it, or 'unit' for the owners of the unit
  // it is about. Whoever did it (by) is left out.
  // Only people who have signed in get email, so nobody can point Fixlog at a stranger's address by typing it in.
  // An alert that can't be queued must not undo the thing it is about, so errors are logged and go no further.
  async function alert(ticketId, to, line, by) {
    if (!mail) return;
    try {
      const [t] = await q('SELECT id, org_id, title, kind, user_id, on_behalf FROM tickets WHERE id=$1', [ticketId]);
      if (t.kind !== 'request' || (to === 'owner' && t.on_behalf)) return; // on_behalf: whoever filed it was only taking a message
      const people = to === 'board' ? await q('SELECT u.id, u.email FROM users u JOIN org_board b ON b.email=u.email WHERE b.org_id=$1', [t.org_id])
        : to === 'unit' ? await q('SELECT u.id, u.email FROM users u JOIN lot_owners o ON o.email=u.email JOIN tickets t ON t.lot_id=o.lot_id WHERE t.id=$1', [t.id])
          : await q('SELECT id, email FROM users WHERE id=$1', [t.user_id]);
      const now = new Date().toISOString();
      for (const p of people) if (p.id !== by)
        await pool.query('INSERT INTO mail_queue (email, org_id, ticket_id, audience, line, created_at, next_at) VALUES ($1,$2,$3,$4,$5,$6,$6)', [p.email, t.org_id, t.id, to, oneLine(`${line}: ${t.title}`), now]);
    } catch (e) { app.log.error(e, 'an email alert could not be queued'); }
  }

  // Everyone an announcement can reach. Nobody asks to be added: signing in once is enough, and leaving the community ends
  // it. waiting: people on record who have never signed in, so the board knows who still has to be told another way.
  async function mailingList(orgId) {
    const members = [...new Set([...await q('SELECT email FROM org_board WHERE org_id=$1', [orgId]), ...await q('SELECT o.email FROM lot_owners o JOIN lots l ON l.id=o.lot_id WHERE l.org_id=$1', [orgId]), ...await homes.inOrg(orgId)].map(r => r.email).filter(Boolean))].sort();
    const known = new Set((await q('SELECT email FROM users')).map(r => r.email)), off = new Set((await q('SELECT email FROM news_off')).map(r => r.email));
    return { available: !!mail, to: members.filter(e => known.has(e) && !off.has(e)), off: members.filter(e => known.has(e) && off.has(e)), waiting: members.filter(e => !known.has(e)) };
  }
  // Queues one email for each person, so nobody sees anyone else's address. Returns how many.
  async function announce(orgId, id, title) {
    const { to } = await mailingList(orgId), now = new Date().toISOString();
    for (const e of to) await pool.query("INSERT INTO mail_queue (email, org_id, ticket_id, announcement_id, audience, line, created_at, next_at) VALUES ($1,$2,'',$3,'news',$4,$5,$5)", [e, orgId, id, oneLine(title), now]);
    await pool.query('UPDATE announcements SET emailed_to=$1 WHERE id=$2', [to.length, id]);
    return to.length;
  }

  // Sends what is waiting: one email per person and community, and announcements on their own. Returns how many went out.
  let sending = false;
  app.sendAlerts = async (now = new Date()) => {
    if (!mail || sending) return 0;
    sending = true;
    try {
      const drop = (list) => Promise.all(list.map(r => pool.query('DELETE FROM mail_queue WHERE id=$1', [r.id])));
      const off = new Set((await q('SELECT email FROM mail_off')).map(r => r.email)), newsOff = new Set((await q('SELECT email FROM news_off')).map(r => r.email)), groups = new Map();
      for (const r of await q('SELECT * FROM mail_queue WHERE next_at <= $1 ORDER BY id', [now.toISOString()])) {
        // Checked again now: someone may have left the board, sold their unit or turned email off since.
        const news = r.announcement_id !== null, role = (news ? newsOff : off).has(r.email) ? null : await roleIn({ email: r.email }, r.org_id);
        const old = now - new Date(r.created_at) > GIVE_UP;
        if (old) app.log.error({ tries: r.tries }, 'an email alert was dropped after three days of failing to send');
        if (old || !(role === 'board' || (['owner', 'resident'].includes(role) && r.audience !== 'board'))) { await drop([r]); continue; }
        const key = JSON.stringify([r.email, r.org_id, r.announcement_id]);
        groups.set(key, [...groups.get(key) ?? [], r]);
      }
      let sent = 0;
      for (const list of groups.values()) {
        const { email, org_id } = list[0], name = oneLine((await q('SELECT name FROM orgs WHERE id=$1', [org_id]))[0].name);
        const news = list[0].announcement_id === null ? null : (await q('SELECT title, body FROM announcements WHERE id=$1 AND removed=false', [list[0].announcement_id]))[0];
        if (list[0].announcement_id !== null && !news) { await drop(list); continue; } // taken down before it went out
        const lines = [...new Map(list.map(r => [`${r.ticket_id} ${r.line}`, r])).values()];
        try {
          if (news) await mail.send(email, `${name}: ${oneLine(news.title)}`,
            `${news.title}\n\n${news.body}\n\n${mail.site}/#/announcements\n\n--\nSent to everyone in ${name} by its board, through Fixlog. Replies to this email are not read.\nThis is news, not legal notice.\nTurn these emails off: ${mail.site}/#/alerts\n`);
          else await mail.send(email, lines.length === 1 ? lines[0].line : `${lines.length} updates from ${name}`,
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
    return { available: !!mail, on: !(await q('SELECT email FROM mail_off WHERE email=$1', [u.email])).length, news: !(await q('SELECT email FROM news_off WHERE email=$1', [u.email])).length, email: u.email };
  });
  app.put('/alerts', async (req, reply) => {
    const u = await me(req);
    if (!u) return reply.code(401).send({ error: 'login required' });
    const sent = Object.entries({ on: 'mail_off', news: 'news_off' }).filter(([k]) => req.body?.[k] !== undefined);
    if (!sent.length || sent.some(([k]) => typeof req.body[k] !== 'boolean')) return reply.code(400).send({ error: 'on and news must be true or false' });
    for (const [k, table] of sent) await pool.query(req.body[k] ? `DELETE FROM ${table} WHERE email=$1` : `INSERT INTO ${table} (email) VALUES ($1) ON CONFLICT (email) DO NOTHING`, [u.email]);
    return Object.fromEntries(sent.map(([k]) => [k, req.body[k]]));
  });
  return { alert, announce, mailingList };
}
