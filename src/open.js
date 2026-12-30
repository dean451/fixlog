// Keeping costs down and records open: who gets paid, free resale packets and one-click export.
import { randomUUID, createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { zip, safeName } from './zip.js';

const text = (s, max) => typeof s === 'string' && s.trim().length > 0 && s.trim().length <= max;
const optional = (s, max) => s === undefined || s === null || (typeof s === 'string' && s.trim().length <= max);
const PERIODS = ['month', 'year', 'use', 'once'];

// What a resale certificate has to say. 'all': the same for every unit, so the last answers are offered again.
// LEGAL (Texas condominiums): this follows Property Code 82.157(a). Other states and other kinds of association ask for
// different things, and the list changes when the law does. Have an attorney check it and the first certificate.
const QUESTIONS = [
  ['dues', 'unit', 'Regular dues for this unit', 'The amount and how often, like $450 a month'],
  ['unpaid', 'unit', 'Unpaid dues and special assessments', 'What this unit owes today'],
  ['other_unpaid', 'unit', 'Anything else this unit owes the association', ''],
  ['alterations', 'unit', 'Changes to this unit, or its patio or parking, that break the governing documents', 'Only what the board knows about'],
  ['transfer_limits', 'all', 'Right of first refusal or other limits on selling', ''],
  ['projects', 'all', 'Large projects approved for the next 12 months', ''],
  ['reserves', 'all', 'Money in reserves', 'Include any set aside for a named project'],
  ['judgments', 'all', 'Unpaid court judgments against the association', ''],
  ['lawsuits', 'all', 'Lawsuits involving the association', 'What each one is about'],
  ['insurance', 'all', 'Insurance the association carries for owners', ''],
  ['code_notices', 'all', 'Government notices about health or building code problems', 'For this unit or the shared areas'],
  ['leasehold', 'all', 'Ground lease, if the land is leased', 'How long is left, and how it renews'],
  ['manager', 'all', 'Who manages the association', 'Name, mailing address and phone'],
];
const PAPERS = [['declaration', 'Declaration'], ['bylaws', 'Bylaws'], ['rules', 'Rules'], ['budget', 'Current operating budget'], ['balance', 'Balance sheet']];
const DAYS = 10; // LEGAL (Texas): 82.157(b) gives a condominium association until the 10th day after a written request

// Spreadsheets run a cell that starts like a formula, and these cells hold text that other people typed.
const cell = (v) => { const s = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : String(v), t = typeof v === 'string' && /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; return /[",\r\n]/.test(t) ? `"${t.replaceAll('"', '""')}"` : t; };
const csv = (cols, rows) => '\ufeff' + [cols, ...rows.map(r => cols.map(c => r[c]))].map(r => r.map(cell).join(',')).join('\r\n') + '\r\n';
const html = (s) => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

export async function registerOpen(app, { pool, me, access, audit, uploadDir }) {
  const q = async (s, p = []) => (await pool.query(s, p)).rows;
  const one = async (s, p) => (await q(s, p))[0];
  const bad = (r, c, e) => r.code(c).send({ error: e });
  const board = (req, reply) => access(req, reply, req.params.orgId, ['board']);
  const member = (req, reply) => access(req, reply, req.params.orgId);
  const download = (reply, name, entries) => reply.type('application/zip').header('cache-control', 'no-store')
    .header('content-disposition', `attachment; filename="download.zip"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))}`)
    .send(Readable.from(zip(entries), { objectMode: false }));

  // ---- Who gets paid. Every owner sees every line and every change. There is no "board only" here on purpose.
  const costFields = 'id, payee, purpose, amount_cents, period, paid_by, on_sale, document_id, ends_on, notes';
  app.get('/orgs/:orgId/costs', async (req, reply) => {
    if (!(await member(req, reply))) return;
    const org = req.params.orgId, docs = new Set((await q('SELECT id FROM documents WHERE org_id=$1 AND removed=false AND board_only=false', [org])).map(d => d.id));
    return { costs: (await q(`SELECT ${costFields} FROM costs WHERE org_id=$1 AND removed=false ORDER BY payee, purpose`, [org])).map(c => ({ ...c, document_id: docs.has(c.document_id) ? c.document_id : null })),
      changes: await q('SELECT id, cost_id, change, payee, purpose, amount_cents, period, paid_by, created_at FROM cost_changes WHERE org_id=$1 ORDER BY id DESC', [org]),
      units: (await q('SELECT id FROM lots WHERE org_id=$1', [org])).length };
  });
  async function cleanCost(b, org) {
    if (!text(b?.payee, 200) || !text(b.purpose, 300)) return { error: 'say who is paid and what for' };
    if (b.amount !== null && !(typeof b.amount === 'number' && b.amount >= 0 && b.amount <= 2e7)) return { error: 'enter an amount, or leave it empty if you do not know it yet' };
    if (!PERIODS.includes(b.period)) return { error: 'choose how often it is paid' };
    if (!['dues', 'owner'].includes(b.paid_by)) return { error: 'choose who pays it' };
    if (b.ends_on && !/^\d{4}-\d\d-\d\d$/.test(b.ends_on)) return { error: 'that contract date is not valid' };
    if (!optional(b.notes, 2000)) return { error: 'the notes are too long' };
    if (b.document_id && !(await one('SELECT id FROM documents WHERE id=$1 AND org_id=$2 AND removed=false AND board_only=false', [b.document_id, org]))) return { error: 'choose a document that owners can see' };
    return { v: [b.payee.trim(), b.purpose.trim(), b.amount === null ? null : Math.round(b.amount * 100), b.period, b.paid_by, b.on_sale === true, b.document_id || null, b.ends_on || null, b.notes?.trim() || null] };
  }
  const record = (org, id, change, v) => pool.query('INSERT INTO cost_changes (org_id,cost_id,change,payee,purpose,amount_cents,period,paid_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [org, id, change, ...v.slice(0, 5)]);
  const values = (c) => [c.payee, c.purpose, c.amount_cents, c.period, c.paid_by, c.on_sale, c.document_id, c.ends_on, c.notes];
  const cost = (req) => one('SELECT * FROM costs WHERE id=$1 AND org_id=$2 AND removed=false', [req.params.id, req.params.orgId]);
  app.post('/orgs/:orgId/costs', async (req, reply) => {
    const u = await board(req, reply); if (!u) return;
    const org = req.params.orgId, { error, v } = await cleanCost(req.body, org);
    if (error) return bad(reply, 400, error);
    const id = randomUUID();
    await pool.query('INSERT INTO costs (id,org_id,payee,purpose,amount_cents,period,paid_by,on_sale,document_id,ends_on,notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [id, org, ...v]);
    await record(org, id, 'added', v);
    await audit('cost_added', { org, title: `${v[0]}, ${v[1]}`, cents: v[2], by: u.id });
    return reply.code(201).send({ id });
  });
  app.put('/orgs/:orgId/costs/:id', async (req, reply) => {
    const u = await board(req, reply); if (!u) return;
    const org = req.params.orgId, old = await cost(req);
    if (!old) return bad(reply, 404, 'not found');
    const { error, v } = await cleanCost(req.body, org);
    if (error) return bad(reply, 400, error);
    await pool.query('UPDATE costs SET payee=$2, purpose=$3, amount_cents=$4, period=$5, paid_by=$6, on_sale=$7, document_id=$8, ends_on=$9, notes=$10 WHERE id=$1', [old.id, ...v]);
    if (v.slice(0, 5).some((x, n) => x !== values(old)[n])) await record(org, old.id, 'changed', v);
    await audit('cost_changed', { org, title: `${v[0]}, ${v[1]}`, was: values(old), now: v, by: u.id });
    return { ok: true };
  });
  app.delete('/orgs/:orgId/costs/:id', async (req, reply) => {
    const u = await board(req, reply); if (!u) return;
    const old = await cost(req);
    if (!old) return bad(reply, 404, 'not found');
    await pool.query('UPDATE costs SET removed=true WHERE id=$1', [old.id]);
    await record(old.org_id, old.id, 'removed', values(old));
    await audit('cost_removed', { org: old.org_id, title: `${old.payee}, ${old.purpose}`, by: u.id });
    return { ok: true };
  });

  // ---- Resale packets: what a buyer must be given when a unit is sold. Fixlog never charges for one, and has nowhere to
  // enter a fee for one, on purpose.
  // A packet belongs to the unit's owners. After a sale the next owners don't see it, since it says what the last ones owed.
  async function resaleFor(req, reply) {
    if (!(await me(req))) { bad(reply, 401, 'login required'); return {}; }
    const r = await one('SELECT r.*, l.address, l.good_standing, l.handover_at FROM resales r JOIN lots l ON l.id=r.lot_id WHERE r.id=$1', [req.params.id]), u = r && await me(req, r.org_id);
    const mine = !!u?.role && !(r.handover_at && new Date(r.created_at) < new Date(r.handover_at)) && !!(await one('SELECT lot_id FROM lot_owners WHERE lot_id=$1 AND email=$2', [r.lot_id, u.email]));
    if (!r || !(mine || u.role === 'board')) { bad(reply, 404, 'packet not found'); return {}; }
    return { u, r, mine };
  }
  const brief = ({ id, lot_id, address, status, note, created_at, due_at, issued_at }) => ({ id, lot_id, address, status, note, created_at, due_at, issued_at });
  app.get('/orgs/:orgId/resales', async (req, reply) => {
    const u = await member(req, reply); if (!u) return;
    const own = new Set((await q('SELECT lot_id FROM lot_owners WHERE email=$1', [u.email])).map(r => r.lot_id));
    const all = await q("SELECT r.*, l.address, l.handover_at FROM resales r JOIN lots l ON l.id=r.lot_id WHERE r.org_id=$1 AND r.status<>'cancelled' ORDER BY r.created_at DESC", [req.params.orgId]);
    const mine = (r) => own.has(r.lot_id) && !(r.handover_at && new Date(r.created_at) < new Date(r.handover_at));
    return { resales: all.filter(r => u.role === 'board' || mine(r)).map(r => ({ ...brief(r), mine: mine(r) })) };
  });
  app.post('/units/:id/resale', async (req, reply) => {
    if (!(await me(req))) return bad(reply, 401, 'login required');
    const lot = await one('SELECT * FROM lots WHERE id=$1', [req.params.id]), u = lot && await me(req, lot.org_id);
    const mine = !!u?.role && !!(await one('SELECT lot_id FROM lot_owners WHERE lot_id=$1 AND email=$2', [lot.id, u.email]));
    if (!lot || !(mine || u.role === 'board')) return bad(reply, 404, 'unit not found');
    if (!optional(req.body?.note, 1000)) return bad(reply, 400, 'the note is too long');
    // Asking twice finds the request that is already waiting.
    const open = (await q("SELECT id, created_at FROM resales WHERE lot_id=$1 AND status='requested'", [lot.id])).find(r => !(lot.handover_at && new Date(r.created_at) < new Date(lot.handover_at)));
    if (open) return { id: open.id, duplicate: true };
    const id = randomUUID(), now = Date.now();
    await pool.query('INSERT INTO resales (id,org_id,lot_id,user_id,note,created_at,due_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [id, lot.org_id, lot.id, u.id, req.body?.note?.trim() || null, new Date(now).toISOString(), new Date(now + DAYS * 864e5).toISOString()]);
    await audit('resale_requested', { org: lot.org_id, lot: lot.id, by: u.id });
    return reply.code(201).send({ id });
  });
  const saleFees = (org) => q("SELECT payee, purpose, amount_cents FROM costs WHERE org_id=$1 AND removed=false AND on_sale=true ORDER BY payee, purpose", [org]);
  app.get('/resales/:id', async (req, reply) => {
    const { u, r, mine } = await resaleFor(req, reply); if (!r) return;
    const view = { resale: { ...brief(r), mine }, certificate: r.doc ? JSON.parse(r.doc) : null, hash: r.doc_hash, intact: !r.doc || createHash('sha256').update(r.doc).digest('hex') === r.doc_hash };
    if (u.role !== 'board') return view;
    if (r.status !== 'requested') return view;
    const saved = await one('SELECT answers FROM resale_answers WHERE org_id=$1', [r.org_id]);
    return { ...view, form: { questions: QUESTIONS.map(([key, scope, label, hint]) => ({ key, scope, label, hint })), papers: PAPERS.map(([key, label]) => ({ key, label })), saved: saved ? JSON.parse(saved.answers) : { answers: {}, papers: {} }, fees: await saleFees(r.org_id),
      documents: await q('SELECT id, folder, title FROM documents WHERE org_id=$1 AND removed=false AND board_only=false ORDER BY folder, title', [r.org_id]),
      // Reminders for whoever fills it in. They are not copied into the certificate.
      behind: !r.good_standing, violations: (await q("SELECT title, created_at FROM tickets WHERE lot_id=$1 AND kind='violation' AND status<>'done'", [r.lot_id])).filter(t => !(r.handover_at && new Date(t.created_at) < new Date(r.handover_at))).map(t => t.title) } };
  });
  app.post('/resales/:id/issue', async (req, reply) => {
    const { u, r } = await resaleFor(req, reply); if (!r) return;
    if (u.role !== 'board') return bad(reply, 403, 'board only');
    if (r.status !== 'requested') return bad(reply, 409, 'this packet is already finished');
    const b = req.body ?? {}, missing = QUESTIONS.find(([k]) => !text(b.answers?.[k], 3000));
    if (missing) return bad(reply, 400, `answer "${missing[2]}" (write None if there is nothing)`);
    if (!text(b.name, 200) || b.confirm !== true) return bad(reply, 400, 'confirm the answers and type your name');
    const papers = [];
    for (const [key, label] of PAPERS) {
      const id = b.papers?.[key]; if (!id) { papers.push({ key, label, id: null }); continue; }
      const d = await one('SELECT id, title, filename, sha256 FROM documents WHERE id=$1 AND org_id=$2 AND removed=false AND board_only=false', [id, r.org_id]);
      if (!d) return bad(reply, 400, `choose the ${label.toLowerCase()} from documents that owners can see`);
      papers.push({ key, label, ...d });
    }
    const org = await one('SELECT name FROM orgs WHERE id=$1', [r.org_id]), at = new Date().toISOString();
    const doc = JSON.stringify({ id: r.id, association: org.name, unit: r.address, issued_at: at, approved_by: b.name.trim(), approved_email: u.email,
      answers: QUESTIONS.map(([key, , label]) => ({ key, label, answer: b.answers[key].trim() })), fees: await saleFees(r.org_id), papers });
    const hash = createHash('sha256').update(doc).digest('hex');
    const done = await q("UPDATE resales SET status='ready', issued_at=$1, doc=$2, doc_hash=$3 WHERE id=$4 AND status='requested' RETURNING id", [at, doc, hash, r.id]);
    if (!done.length) return bad(reply, 409, 'this packet is already finished');
    const keep = JSON.stringify({ answers: Object.fromEntries(QUESTIONS.filter(x => x[1] === 'all').map(([k]) => [k, b.answers[k].trim()])), papers: Object.fromEntries(papers.map(p => [p.key, p.id])) });
    await pool.query('INSERT INTO resale_answers (org_id,answers) VALUES ($1,$2) ON CONFLICT (org_id) DO UPDATE SET answers=EXCLUDED.answers', [r.org_id, keep]);
    await audit('resale_issued', { org: r.org_id, lot: r.lot_id, resale: r.id, doc: hash, by: u.id });
    return { ok: true };
  });
  app.post('/resales/:id/cancel', async (req, reply) => {
    const { u, r } = await resaleFor(req, reply); if (!r) return;
    if (r.status !== 'requested') return bad(reply, 409, 'this packet is already finished');
    await pool.query("UPDATE resales SET status='cancelled' WHERE id=$1", [r.id]);
    await audit('resale_cancelled', { org: r.org_id, lot: r.lot_id, by: u.id });
    return { ok: true };
  });
  const money = (c) => c === null ? 'Amount not known' : `$${(c / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
  const page = (c, hash) => `<!doctype html><html lang="en"><meta charset="utf-8"><title>Resale certificate, ${html(c.unit)}</title><style>body{font:16px/1.6 Georgia,serif;max-width:720px;margin:40px auto;padding:0 20px;color:#1b2533}h1{font-size:1.6rem;margin-bottom:0}h2{font-size:1rem;margin:22px 0 2px}p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}small{overflow-wrap:anywhere}</style>
<h1>Resale certificate</h1><p>${html(c.association)}
${html(c.unit)}
Issued ${new Date(c.issued_at).toLocaleDateString('en-US', { dateStyle: 'long' })}</p>
${c.answers.map(a => `<h2>${html(a.label)}</h2><p>${html(a.answer)}</p>`).join('\n')}
<h2>Fees due because of the sale</h2><p>${c.fees.map(f => html(`${f.payee}, ${f.purpose}: ${money(f.amount_cents)}`)).join('\n') || 'None'}</p>
<h2>Documents in this packet</h2><p>${c.papers.map(p => html(p.id ? `${p.label}: ${p.title}` : `${p.label}: not included`)).join('\n')}</p>
<h2>Approved for the association by</h2><p>${html(c.approved_by)}</p>
<h2>Charge for this packet</h2><p>None</p><p><br><small>Record ${html(c.id)}
Fingerprint ${html(hash)}</small></p></html>`;
  app.get('/resales/:id/packet.zip', async (req, reply) => {
    const { u, r, mine } = await resaleFor(req, reply); if (!r) return;
    if (r.status !== 'ready') return bad(reply, 409, 'this packet is not ready yet');
    const c = JSON.parse(r.doc);
    return download(reply, `${safeName(`Resale packet ${c.unit}`)}.zip`, (async function* () {
      yield { name: 'Resale certificate.html', text: page(c, r.doc_hash) };
      // Taking a document down later hides it but keeps the file, so an issued packet stays whole.
      for (const p of c.papers) if (p.id) yield { name: `${p.label} - ${safeName(p.filename)}`, path: join(uploadDir, 'documents', r.org_id, p.id) };
    })());
  });

  // ---- Export. It asks this same server for each page as the person who clicked, so it holds what they can already see and
  // nothing else: every privacy rule applies here without being written twice. How each unit voted is the one thing on
  // record that nobody gets, because the app never shows it to anyone.
  app.get('/orgs/:orgId/export.zip', async (req, reply) => {
    const u = await member(req, reply); if (!u) return;
    const org = req.params.orgId, isBoard = u.role === 'board', name = (await one('SELECT name FROM orgs WHERE id=$1', [org])).name;
    const headers = { cookie: req.headers.cookie };
    // Someone who loses access while the export runs, or a record that goes away, is left out. Anything else stops it.
    const get = async (url) => { const r = await app.inject({ method: 'GET', url, headers }); if (r.statusCode === 200) return r.json(); if ([403, 404].includes(r.statusCode)) return null; throw new Error(`export: ${url} answered ${r.statusCode}`); };
    const at = (path) => get(`/orgs/${encodeURIComponent(org)}/${path}`);
    await audit('data_exported', { org, by: u.id, via: isBoard ? 'board' : 'owner' });
    return download(reply, `${safeName(name)} ${new Date().toLocaleDateString('en-CA')}.zip`, (async function* () {
      const json = (file, data) => ({ name: `data/${file}.json`, text: JSON.stringify(data, null, 2) });
      yield { name: 'README.txt', text: [`${name}`, `Exported ${new Date().toISOString()} for ${u.email}`, '',
        isBoard ? 'Everything the board can see in Fixlog. It holds private details about owners, so keep it somewhere safe.' : 'Your own records, and everything the community shares with owners.', '',
        'The .csv files open in Excel, Numbers or Google Sheets. The data folder has the same records in full, for moving to other software. Photos, videos and documents are in files.', '',
        'Not included: how each unit voted. Fixlog does not show that to anyone. Vote totals are in the meetings.', ''].join('\r\n') };
      const community = await at('community');
      yield json('community', community);
      yield json('request-totals', await at('progress'));
      for (const [file, key] of [['announcements', 'announcements'], ['calendar', 'events'], ['house-rules', 'house_rules'], ['info', 'info_pages'], ['directory', 'units'], ['rules', 'rules']]) yield json(file === 'rules' ? 'voting-rules' : file, (await at(file))?.[key]);
      const costs = await at('costs');
      yield json('costs', costs);
      yield { name: 'costs.csv', text: csv(['payee', 'purpose', 'amount', 'period', 'paid_by', 'charged_on_sale', 'contract_ends', 'notes'], costs.costs.map(c => ({ ...c, amount: c.amount_cents === null ? '' : c.amount_cents / 100, charged_on_sale: c.on_sale, contract_ends: c.ends_on }))) };

      const repairs = await at('repairs');
      yield json('repairs', repairs);
      yield { name: 'repairs.csv', text: csv(['work', 'type', 'contractor', 'approved', 'visit', 'finished', 'cost', 'why_over'], [...repairs.active, ...repairs.finished].map(r => ({ work: r.summary, type: r.type, contractor: r.contractor, approved: r.approved_cents / 100, visit: r.visit_on, finished: r.finished_on, cost: r.final_cents === null ? '' : r.final_cents / 100, why_over: r.over_reason }))) };
      if (isBoard) yield json('contractors', (await at('contractors'))?.contractors);

      // Units: all of them for the board, otherwise the person's own.
      const ids = isBoard ? (await at('units')).units.map(x => x.id) : (await q('SELECT l.id, l.address FROM lots l JOIN lot_owners o ON o.lot_id=l.id WHERE l.org_id=$1 AND o.email=$2 ORDER BY l.address', [org, u.email])).map(x => x.id);
      const homes = [];
      for (const id of ids) { const h = await get(`/units/${encodeURIComponent(id)}/home`); if (h) homes.push(h); }
      yield json('units', homes);
      yield { name: 'units.csv', text: csv(['unit', 'share_percent', 'owners', 'current_on_dues', 'mailing_address', 'lives_there', 'residents'], homes.map(h => ({ unit: h.unit.address, share_percent: h.unit.share_pct, owners: h.owners.join('; '), current_on_dues: h.unit.good_standing, mailing_address: h.unit.mailing, lives_there: h.unit.occupancy, residents: h.occupants.map(o => o.name).join('; ') }))) };
      yield { name: 'people.csv', text: csv(['unit', 'name', 'relation', 'phone', 'email'], homes.flatMap(h => h.people.map(p => ({ ...p, unit: h.unit.address })))) };

      const accounts = [];
      for (const h of homes) { const d = await get(`/units/${encodeURIComponent(h.unit.id)}/dues`); if (d) accounts.push({ unit: h.unit.address, ...d }); }
      yield json('dues', accounts);
      yield { name: 'dues.csv', text: csv(['unit', 'square_feet', 'monthly_dues', 'balance', 'overdue', 'days_late'], accounts.map(a => ({ unit: a.unit, square_feet: a.sqft, monthly_dues: a.monthly_cents === null ? '' : a.monthly_cents / 100, balance: a.balance_cents / 100, overdue: a.overdue_cents / 100, days_late: a.days_late }))) };
      yield { name: 'ledger.csv', text: csv(['unit', 'date', 'type', 'amount', 'paid_by', 'reference', 'note', 'undone'], accounts.flatMap(a => a.entries.map(e => ({ unit: a.unit, date: e.on_date, type: e.kind, amount: e.amount_cents / 100, paid_by: e.method, reference: e.reference, note: e.note, undone: e.undone })))) };

      const threads = [];
      for (const t of [...(await at('tickets')).tickets, ...(await at('violations')).violations]) { const v = await get(`/tickets/${t.id}`); if (v) threads.push(v); }
      yield json('requests-and-violations', threads);
      yield { name: 'requests.csv', text: csv(['kind', 'title', 'unit', 'category', 'status', 'opened', 'finish_by', 'from', 'description'], threads.map(({ ticket: t }) => ({ kind: t.kind, title: t.title, unit: t.lot_address, category: t.category, status: t.status, opened: t.created_at, finish_by: t.kind === 'violation' ? t.due_at : t.fix_by, from: t.requester_name, description: t.description }))) };
      yield { name: 'messages.csv', text: csv(['request', 'sent', 'from', 'message', 'board_only'], threads.flatMap(v => v.messages.map(m => ({ request: v.ticket.title, sent: m.created_at, from: m.author, message: m.body, board_only: m.internal })))) };

      const meetings = [], proxies = [];
      for (const m of (await at('meetings')).meetings) { const v = await get(`/meetings/${m.id}`); if (v) meetings.push(v); }
      yield json('meetings', meetings);
      for (const p of await q('SELECT p.id FROM proxies p JOIN lots l ON l.id=p.lot_id WHERE l.org_id=$1 ORDER BY p.signed_at', [org])) { const v = await get(`/proxies/${p.id}`); if (v) proxies.push(v); }
      yield json('proxies', proxies);
      const resales = [];
      for (const r of (await at('resales')).resales) { const v = await get(`/resales/${r.id}`); if (v) resales.push({ resale: v.resale, certificate: v.certificate, fingerprint: v.hash }); }
      yield json('resale-packets', resales);
      if (isBoard) {
        const log = [];
        for (let next = await at('audit'); next; next = next.more ? await at(`audit?before=${next.entries.at(-1).id}`) : null) log.push(...next.entries);
        yield json('activity', log);
        yield { name: 'activity.csv', text: csv(['id', 'at', 'by', 'type', 'unit', 'meeting', 'title'], log) };
      }

      const documents = (await at('documents')).documents;
      yield json('documents', documents);
      for (const d of documents) yield { name: `files/documents/${safeName(d.folder)}/${safeName(d.filename)}`, path: join(uploadDir, 'documents', org, d.id) };
      for (const v of threads) for (const a of v.attachments) yield { name: `files/requests/${safeName(v.ticket.title)} ${v.ticket.id.slice(0, 8)}/${safeName(a.filename)}`, path: join(uploadDir, v.ticket.id, a.id) };
    })());
  });
}
