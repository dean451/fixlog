import { randomUUID, randomInt, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import fstatic from '@fastify/static';
import { OAuth2Client } from 'google-auth-library';
import { toAnswer } from './occupancy.js';
import { DEMO_BOARD } from './seed.js';
import { countElection, METHODS, MAX_CANDIDATES } from './election.js';

const CHOICES = ['yes', 'no', 'abstain'];
const PCT = 1e6; // lots.weight is an ownership share in millionths of a percent, so shares like 0.9615% add up exactly
// What an agenda item needs to pass. Measured by ownership share, never by headcount.
// LEGAL (Texas): 'present' follows the default for nonprofit corporations (Business Organizations Code 22.159(b)), where
// abstaining or not voting has the effect of a no. The other two suit director removals and bylaw changes in bylaws that
// ask for a share of ALL owners. Which rule fits which item is for the bylaws, the declaration and an attorney to settle.
const RULES = {
  present: (yes, present) => yes * 2 > present,
  majority_all: (yes, present, total) => yes * 2 > total,
  two_thirds_all: (yes, present, total) => yes * 3 >= total * 2,
};

// Returns an error message, or null if the steps are usable: 1-5 percentages, each above 0 and lower than the one before.
// LEGAL (Texas): this only checks that the numbers make sense. Whether a reduced quorum is allowed at a reconvened
// meeting, how low it may go, and what notice it needs depend on the bylaws and Texas law (condominiums: Property Code
// ch. 81/82; other HOAs: ch. 209; nonprofits: Business Organizations Code ch. 22). Some bylaws also leave the decision
// to adjourn to the owners present, not the board. Have an attorney confirm the steps before a binding vote.
function quorumStepsError(steps) {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 5) return 'quorum_steps must be a list of 1 to 5 percentages';
  if (!steps.every(s => typeof s === 'number' && s > 0 && s <= 100)) return 'each quorum step must be a number above 0 and at most 100';
  if (steps.some((s, i) => i > 0 && s >= steps[i - 1])) return 'each quorum step must be lower than the one before it';
  return null;
}
const sameName = (s) => s.trim().toLowerCase().replace(/\s+/g, ' ');
const text = (s, max) => typeof s === 'string' && s.trim().length > 0 && s.trim().length <= max;
const email = (s) => { const e = String(s ?? '').trim().toLowerCase(); return /^[^\s@]+@[^\s@]+$/.test(e) && e.length <= 200 ? e : null; };
// undefined = not a valid date, null = none given
const date = (s) => { if (s === undefined || s === null || s === '') return null; const d = new Date(s); return typeof s === 'string' && !isNaN(d) ? d.toISOString() : undefined; };

export async function registerGov(app, { pool, homes, me, access, communitiesOf, canCreate, googleClientId, demo, verifyGoogle, secureCookies, demoBid }) {
  const devMode = !googleClientId && process.env.NODE_ENV !== 'production';
  await app.register(fstatic, { root: fileURLToPath(new URL('../web/', import.meta.url)), wildcard: false,
    // Google's sign-in button needs to know which site it is on, and may open a popup that reports back here.
    setHeaders: (reply, path) => { if (path.endsWith('index.html')) reply.header('referrer-policy', 'no-referrer-when-downgrade').header('cross-origin-opener-policy', 'same-origin-allow-popups'); } });
  const q = async (s, p = []) => (await pool.query(s, p)).rows;
  const one = async (s, p) => (await q(s, p))[0];
  const bad = (r, c, e) => r.code(c).send({ error: e });

  // Hash-chained audit log: each entry commits to the previous one, so edits are detectable.
  // Appends run one at a time: two entries written at once would both link to the same predecessor and break the chain.
  // This queue covers one server process. Running several against one database would need a database lock instead.
  let auditTail = Promise.resolve();
  const audit = (type, detail) => {
    const run = auditTail.then(() => appendAudit(type, detail));
    auditTail = run.catch(() => {}); // a failed write must not block later ones; the caller still sees the error
    return run;
  };
  const appendAudit = async (type, detail) => {
    const last = await one('SELECT hash FROM audit ORDER BY id DESC LIMIT 1');
    const body = JSON.stringify({ ...detail, at: new Date().toISOString() }); // inside the hashed text, so the time can't be edited either
    const hash = createHash('sha256').update((last?.hash ?? '') + type + body).digest('hex');
    await pool.query('INSERT INTO audit (prev_hash,hash,type,detail) VALUES ($1,$2,$3,$4)', [last?.hash ?? null, hash, type, body]);
  };

  // Check-ins and votes are looked up and then written, so they run one at a time. Otherwise two desks (or a desk and a
  // phone) acting on the same unit at once could both pass the checks. Covers one server process, like the audit queue.
  let writeTail = Promise.resolve();
  const oneAtATime = (fn) => (req, reply) => {
    const run = writeTail.then(() => fn(req, reply));
    writeTail = run.catch(() => {});
    return run;
  };

  // Demo only: the first person to sign in runs the demo community, and everyone gets a free unit there, so there is
  // something to try. In a real community the board links people to units and names the next board.
  async function joinDemo(address, lead = true) {
    if (await one('SELECT id FROM occupants WHERE email=$1 AND removed_at IS NULL', [address])) return; // listed by an owner, so not one themselves
    if (lead) for (const o of await q('SELECT id FROM orgs WHERE created_by IS NULL'))
      if (!(await q('SELECT email FROM org_board WHERE org_id=$1', [o.id])).some(b => !DEMO_BOARD.includes(b.email))) await pool.query('INSERT INTO org_board (org_id,email) VALUES ($1,$2)', [o.id, address]);
    if (await one('SELECT lot_id FROM lot_owners WHERE email=$1', [address])) return;
    const taken = new Set((await q('SELECT lot_id FROM lot_owners')).map(r => r.lot_id));
    const lot = (await q('SELECT l.id FROM lots l JOIN orgs o ON o.id=l.org_id WHERE o.created_by IS NULL ORDER BY l.id')).find(l => !taken.has(l.id));
    if (lot) await pool.query('INSERT INTO lot_owners (lot_id,email) VALUES ($1,$2)', [lot.id, address]);
  }
  async function login(reply, address, name, join = joinDemo) {
    let u = await one('SELECT * FROM users WHERE email=$1', [address]);
    if (!u) {
      // Two first sign-ins at once must not make two accounts.
      const added = await q('INSERT INTO users (id,email,name) VALUES ($1,$2,$3) ON CONFLICT (email) DO NOTHING RETURNING id', [randomUUID(), address, name]);
      if (demo && added.length) await join(address);
      u = await one('SELECT * FROM users WHERE email=$1', [address]);
    }
    reply.setCookie('sid', u.id, { signed: true, httpOnly: true, path: '/', sameSite: 'lax', secure: secureCookies });
    return u;
  }
  const ownedLots = (u) => q('SELECT l.* FROM lots l JOIN lot_owners o ON o.lot_id=l.id WHERE o.email=$1 ORDER BY l.address', [u.email]);
  const owns = async (u, lotId) => !!(await one('SELECT lot_id FROM lot_owners WHERE lot_id=$1 AND email=$2', [lotId, u.email]));

  app.get('/config', async () => ({ googleClientId: googleClientId ?? null, devLogin: devMode, demo, ...(demo && devMode ? { bid: await demoBid() ?? null } : {}) }));
  // Checks Google's signature, that the token was made for this app, and that it has not expired.
  const google = new OAuth2Client(googleClientId);
  const verify = verifyGoogle ?? (async (idToken) => (await google.verifyIdToken({ idToken, audience: googleClientId })).getPayload());
  app.post('/auth/google', async (req, reply) => {
    if (!googleClientId) return bad(reply, 400, 'Google login not configured');
    if (typeof req.body?.credential !== 'string') return bad(reply, 400, 'credential is required');
    let p;
    try { p = await verify(req.body.credential); }
    catch (e) { req.log.warn({ reason: e.message.slice(0, 200) }, 'Google sign-in refused'); return bad(reply, 401, 'Google sign-in did not work. Please try again.'); }
    // Units and proxies are tied to email addresses, so an unverified address must never get in.
    if (!p.email || !p.email_verified) return bad(reply, 403, 'your Google email address is not verified');
    return login(reply, p.email.toLowerCase(), p.name ?? p.email);
  });
  app.post('/auth/dev', async (req, reply) => {
    if (!devMode) return bad(reply, 404, 'dev login disabled');
    // One tap to look around: 'board' always runs the demo community, 'owner' never does.
    const trying = req.body?.try;
    if (demo && ['board', 'owner', 'renter'].includes(trying)) {
      const u = await login(reply, `${trying}@example.com`, `Demo ${trying}`, (a) => trying === 'renter' ? null : joinDemo(a, false));
      if (trying === 'board') for (const o of await q('SELECT id FROM orgs WHERE created_by IS NULL'))
        if (!(await one('SELECT email FROM org_board WHERE org_id=$1 AND email=$2', [o.id, u.email]))) await pool.query('INSERT INTO org_board (org_id,email) VALUES ($1,$2)', [o.id, u.email]);
      return u;
    }
    const address = email(req.body?.email);
    if (!address) return bad(reply, 400, 'a valid email is required');
    return login(reply, address, req.body.name || address);
  });
  app.post('/auth/logout', async (req, reply) => { reply.clearCookie('sid', { path: '/' }).clearCookie('view', { path: '/' }); return { ok: true }; });
  app.get('/me', async (req, reply) => {
    const u = await me(req);
    if (!u) return bad(reply, 401, 'login required');
    return { user: u, communities: await communitiesOf(req, u), can_create: await canCreate() };
  });

  // Quorum: ownership share of checked-in lots (own or by proxy) vs. the requirement for the current step.
  // LEGAL: when only owners current on assessments may vote, a unit that is behind is left out of "present" but stays in
  // the total. That is the cautious reading, since it never makes quorum easier. Confirm it against the bylaws.
  // LEGAL: units that join by phone or video count the same as units in the room. Confirm the bylaws allow it.
  async function quorum(m) {
    const org = await one('SELECT * FROM orgs WHERE id=$1', [m.org_id]);
    const pct = JSON.parse(m.quorum_steps)[m.step], steps = JSON.parse(m.quorum_steps).length;
    const lots = await q('SELECT id, weight, good_standing FROM lots WHERE org_id=$1', [m.org_id]);
    const seats = new Map((await q('SELECT lot_id, method, remote FROM checkins WHERE meeting_id=$1', [m.id])).map(c => [c.lot_id, c]));
    const here = lots.filter(l => seats.has(l.id) && (l.good_standing || !org.require_current));
    const sum = a => a.reduce((s, l) => s + l.weight, 0);
    const present = sum(here), total = sum(lots);
    return {
      present, total, units_present: here.length, units_total: lots.length, units_proxy: here.filter(l => seats.get(l.id).method === 'proxy').length, units_remote: here.filter(l => seats.get(l.id).remote).length, equal_shares: lots.every(l => l.weight === lots[0].weight),
      required_pct: pct, more_than: org.quorum_strict,
      met: total > 0 && (org.quorum_strict ? present * 100 > total * pct : present * 100 >= total * pct),
      has_next_step: m.step + 1 < steps,
    };
  }
  // ---- Ballots. A yes/no item takes 'yes', 'no' or 'abstain'. An election takes 'abstain' or a list of candidate ids: in
  // order of preference for ranked choice, or up to one per seat for most-votes-wins.
  const rootsOf = async (items) => { const all = await q("SELECT * FROM candidates ORDER BY name, id"); return new Map(items.filter(i => i.kind === 'election').map(i => [i.root_id, all.filter(c => c.root_id === i.root_id)])); };
  // Items with the people standing, which is what checking a ballot needs.
  async function ballotItems(meetingId) {
    const items = await q('SELECT * FROM items WHERE meeting_id=$1 ORDER BY ord, title', [meetingId]), roots = await rootsOf(items);
    return items.map(i => ({ ...i, standing: (roots.get(i.root_id) ?? []).filter(c => c.status === 'standing') }));
  }
  // The ballot in the form it is stored and compared in, or null if it isn't a valid one for this item.
  function cleanChoice(item, c) {
    if (item.kind !== 'election') return CHOICES.includes(c) ? c : null;
    if (c === 'abstain') return c;
    if (!Array.isArray(c) || !c.length || new Set(c).size !== c.length || !c.every(id => item.standing.some(x => x.id === id))) return null;
    if (item.method === 'plurality' && c.length > item.seats) return null;
    return JSON.stringify(item.method === 'plurality' ? [...c].sort() : c);
  }
  // What the owner's proxy says for this item, or null if the holder decides. Anyone no longer standing is skipped, and
  // the rest move up. LEGAL: that is how a ranked ballot is normally read, but the proxy form should say so.
  function toldFor(proxy, item) {
    const t = proxy?.instructions[item.root_id];
    if (!t || item.kind !== 'election' || t === 'abstain') return t ?? null;
    return cleanChoice(item, t.filter(id => item.standing.some(c => c.id === id)));
  }
  const names = (item, choice) => !choice ? null : item.kind !== 'election' || choice === 'abstain' ? choice : choice.map(id => item.standing.find(c => c.id === id).name);
  // For the signed text of a proxy: names, not ids, so the document can be read on its own.
  const proxyItems = (items, scope, ins) => scope === 'quorum' ? [] : items.map(i => ({ title: i.title, choice: names(i, ins[i.root_id]), ...(i.kind === 'election' ? { method: i.method } : {}) }));

  async function countItem(item, valid) {
    const votes = await q('SELECT v.choice, l.weight FROM votes v JOIN lots l ON l.id=v.lot_id WHERE v.item_id=$1', [item.id]);
    const cands = item.standing.map(c => c.id), ballots = votes.filter(v => v.choice !== 'abstain').map(v => ({ weight: v.weight, picks: JSON.parse(v.choice) }));
    return { valid, ballots: ballots.length, abstained: votes.length - ballots.length, weight: ballots.reduce((s, b) => s + b.weight, 0),
      ...countElection({ method: item.method, seats: item.seats, candidates: cands, ballots }) };
  }
  async function results(m) {
    const qr = await quorum(m);
    const items = await q('SELECT * FROM items WHERE meeting_id=$1 ORDER BY ord, title', [m.id]), roots = await rootsOf(items);
    for (const i of items) {
      const votes = await q('SELECT v.choice, v.lot_id, v.source, l.weight FROM votes v JOIN lots l ON l.id=v.lot_id WHERE v.item_id=$1', [i.id]);
      i.voted_lots = votes.map(v => v.lot_id);
      i.online_votes = votes.filter(v => v.source === 'online').length;
      // An election shows no numbers until voting on it has ended, to the board included. A running count sways people who
      // have not voted yet, and watching it move gives away how each unit voted.
      if (i.kind === 'election') { i.candidates = roots.get(i.root_id); i.result = i.result ? JSON.parse(i.result) : null; continue; }
      i.tally = { yes: 0, no: 0, abstain: 0 };
      i.units = { yes: 0, no: 0, abstain: 0 };
      for (const v of votes) { i.tally[v.choice] += v.weight; i.units[v.choice]++; }
      i.passed = qr.met && RULES[i.rule](i.tally.yes, qr.present, qr.total);
    }
    return { quorum: qr, items, online_voting: (await one('SELECT online_voting FROM orgs WHERE id=$1', [m.org_id])).online_voting };
  }

  // This meeting plus every adjourned meeting it continues.
  async function lineage(m) {
    const ids = [m.id];
    for (let p = m.parent_id; p; p = (await one('SELECT parent_id FROM meetings WHERE id=$1', [p]))?.parent_id) ids.push(p);
    return ids;
  }
  // Live proxies that cover this meeting.
  // LEGAL (Texas): a proxy given for a meeting carries over to its adjourned continuations, as the signed text says.
  // Expiry is a setting. The default follows Business Organizations Code 22.160(c): 11 months unless the proxy says otherwise.
  async function liveProxies(m) {
    const covered = await lineage(m), now = Date.now();
    return (await q('SELECT p.*, l.address, l.weight FROM proxies p JOIN lots l ON l.id=p.lot_id WHERE p.revoked=false'))
      .filter(p => covered.includes(p.meeting_id) && new Date(p.expires_at) > now)
      .map(p => ({ ...p, instructions: JSON.parse(p.instructions) }));
  }
  const brief = (p) => ({ id: p.id, lot_id: p.lot_id, address: p.address, holder: p.proxy_name, scope: p.scope, instructions: p.instructions, signed_by: p.signature, signed_at: p.signed_at, source: p.source });
  // Why a proxy can't be filed right now, or null if it can. A set start time is the deadline; without one, opening is.
  function proxyClosed(m, org) {
    if (!['scheduled', 'open'].includes(m.status)) return `meeting is ${m.status}`;
    const started = m.starts_at ? Date.now() >= new Date(m.starts_at) : m.status === 'open';
    return org.proxies_before_start && started ? 'proxies had to be filed before the meeting started' : null;
  }
  // Ends the proxies covering this meeting for one lot. If the holder had already checked the unit in, that attendance
  // goes too, unless the unit has voted: a vote cast under a valid proxy stands.
  async function endProxies(m, lotId) {
    for (const mid of await lineage(m)) await pool.query('UPDATE proxies SET revoked=true WHERE lot_id=$1 AND meeting_id=$2', [lotId, mid]);
    const voted = await one('SELECT v.lot_id FROM votes v JOIN items i ON i.id=v.item_id WHERE i.meeting_id=$1 AND v.lot_id=$2 LIMIT 1', [m.id, lotId]);
    if (!voted) await pool.query("DELETE FROM checkins WHERE meeting_id=$1 AND lot_id=$2 AND method='proxy'", [m.id, lotId]);
  }

  // Lots this user may act for: their own (any co-owner can act, but a unit has one vote), plus lots they hold a proxy for.
  // LEGAL: co-owners who disagree are not detected. The first vote cast for the unit counts.
  async function actable(u, m) {
    const org = await one('SELECT * FROM orgs WHERE id=$1', [m.org_id]);
    const live = await liveProxies(m);
    const own = (await ownedLots(u)).filter(l => l.org_id === m.org_id)
      .map(l => { const p = live.find(x => x.lot_id === l.id); return { ...l, via: 'owner', given: p ? brief(p) : null }; });
    const seen = new Set(own.map(l => l.id)), held = [];
    for (const p of live.filter(x => x.proxy_email === u.email && !seen.has(x.lot_id)))
      held.push({ ...(await one('SELECT * FROM lots WHERE id=$1', [p.lot_id])), via: 'proxy', proxy: brief(p) });
    const ci = new Map((await q('SELECT lot_id, method, remote FROM checkins WHERE meeting_id=$1', [m.id])).map(c => [c.lot_id, c]));
    return [...own, ...held].map(l => ({ ...l, checked_in: ci.has(l.id), owner_here: ci.get(l.id)?.method === 'owner', remote: !!ci.get(l.id)?.remote, blocked: org.require_current && !l.good_standing }));
  }
  async function ctx(req, reply) {
    if (!(await me(req))) { bad(reply, 401, 'login required'); return {}; }
    const m = await one('SELECT * FROM meetings WHERE id=$1', [req.params.id]);
    const u = m && await me(req, m.org_id);
    if (!u?.role || (u.role === 'resident' && !u.proxy)) { bad(reply, 404, 'meeting not found'); return {}; }
    return { u, m };
  }

  app.get('/orgs/:orgId/meetings', async (req, reply) => {
    if (!(await access(req, reply, req.params.orgId, ['board', 'owner', 'proxy']))) return;
    return { meetings: await q('SELECT id, org_id, title, status, starts_at, parent_id FROM meetings WHERE org_id=$1 ORDER BY id', [req.params.orgId]) };
  });
  app.post('/orgs/:orgId/meetings', async (req, reply) => {
    const u = await boardOnly(req, reply); if (!u) return;
    const org = await one('SELECT * FROM orgs WHERE id=$1', [req.params.orgId]);
    const { title, quorum_steps = JSON.parse(org.quorum_steps), items = [] } = req.body ?? {};
    if (!text(title, 200)) return bad(reply, 400, 'title is required (200 characters at most)');
    const stepsError = quorumStepsError(quorum_steps);
    if (stepsError) return bad(reply, 400, stepsError);
    const startsAt = date(req.body.starts_at);
    if (startsAt === undefined) return bad(reply, 400, 'starts_at is not a valid date');
    if (!Array.isArray(items)) return bad(reply, 400, 'items must be a list');
    const agenda = items.map(i => typeof i === 'string' ? { title: i, rule: 'present', kind: 'motion' }
      : { title: i?.title, rule: i?.rule ?? 'present', kind: i?.kind ?? 'motion', ...(i?.kind === 'election' ? { method: i.method, seats: i.seats, candidates: i.candidates ?? [] } : {}) });
    if (agenda.length > 50 || !agenda.every(i => text(i.title, 300) && Object.hasOwn(RULES, i.rule))) return bad(reply, 400, 'items must be up to 50 agenda items of 1 to 300 characters, each with a known rule');
    // LEGAL: the counting method is fixed here, before anyone is nominated, so it can't be chosen to suit a candidate.
    for (const i of agenda) {
      if (!['motion', 'election'].includes(i.kind)) return bad(reply, 400, 'an item is a motion or an election');
      if (i.kind !== 'election') continue;
      if (!METHODS.includes(i.method)) return bad(reply, 400, 'choose how the election is counted');
      if (!Number.isInteger(i.seats) || i.seats < 1 || i.seats > MAX_CANDIDATES) return bad(reply, 400, `an election fills 1 to ${MAX_CANDIDATES} seats`);
      if (i.method === 'ranked' && i.seats !== 1) return bad(reply, 400, 'ranked choice fills one seat: use most votes wins for several');
      if (!Array.isArray(i.candidates) || i.candidates.length > MAX_CANDIDATES || !i.candidates.every(n => text(n, 100)) || new Set(i.candidates.map(sameName)).size !== i.candidates.length) return bad(reply, 400, `list up to ${MAX_CANDIDATES} candidates, each once`);
    }
    // LEGAL (Texas): creating a meeting here does not send notice. Owners' meetings have notice periods, delivery methods
    // and required content set by statute and the bylaws, and items left off the notice may not be open to a vote.
    const id = randomUUID();
    await pool.query('INSERT INTO meetings (id,org_id,title,quorum_steps,starts_at) VALUES ($1,$2,$3,$4,$5)', [id, req.params.orgId, title.trim(), JSON.stringify(quorum_steps), startsAt]);
    for (const [n, i] of agenda.entries()) {
      const itemId = randomUUID();
      await pool.query('INSERT INTO items (id,meeting_id,title,ord,rule,root_id,kind,method,seats) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [itemId, id, i.title.trim(), n, i.rule, itemId, i.kind, i.method ?? null, i.seats ?? null]);
      for (const name of i.candidates ?? []) await pool.query("INSERT INTO candidates (id,root_id,name,added_by,status) VALUES ($1,$2,$3,$4,'standing')", [randomUUID(), itemId, name.trim(), u.id]);
    }
    await audit('meeting_created', { id, by: u.id });
    return reply.code(201).send({ id });
  });

  // Everything one person may see about a meeting.
  async function meetingView(u, m) {
    const org = await one('SELECT * FROM orgs WHERE id=$1', [m.org_id]), isBoard = u.role === 'board';
    const { final, ...meeting } = m;
    // A finished meeting shows the results saved when it ended, so later changes to shares or owners can't rewrite them.
    const { quorum: qr, items, online_voting } = final ? JSON.parse(final) : await results(m);
    for (const i of items) if (i.candidates) i.candidates = i.candidates
      .filter(c => c.status !== 'proposed' || isBoard || c.added_by === u.id) // a name nobody has confirmed yet is not announced
      .map(c => ({ id: c.id, name: c.name, statement: c.statement, status: c.status, reason: c.reason, is_me: c.user_id === u.id }));
    return {
      meeting, quorum: qr, items, online_voting, can_nominate: ['board', 'owner'].includes(u.role), lots: await actable(u, m), association: org.name, proxy_closed: proxyClosed(m, org), proxy_months: org.proxy_months,
      is_board: isBoard, can_simulate: demo && isBoard,
      proxies: isBoard ? (await liveProxies(m)).map(brief).sort((a, b) => a.address.localeCompare(b.address, undefined, { numeric: true })) : null,
    };
  }
  app.get('/meetings/:id', async (req, reply) => {
    const { u, m } = await ctx(req, reply); if (!u) return;
    return meetingView(u, m);
  });
  // The same view for every meeting, for the pages that gather votes and proxies in one place. Adjourned meetings are left
  // out: their items and proxies carry on in the meeting that continues them.
  app.get('/orgs/:orgId/voting', async (req, reply) => {
    const u = await access(req, reply, req.params.orgId, ['board', 'owner', 'proxy']); if (!u) return;
    const meetings = [];
    for (const m of await q("SELECT * FROM meetings WHERE org_id=$1 AND status<>'adjourned' ORDER BY starts_at, id", [req.params.orgId])) meetings.push(await meetingView(u, m));
    return { meetings };
  });
  // Nobody signs themselves in: the board does it at the door, or from the call for people on the phone or video (see the desk below).

  const instructionsOk = (ins, scope, items) => ins !== null && typeof ins === 'object' && !Array.isArray(ins)
    && Object.entries(ins).every(([k, v]) => items.some(i => i.root_id === k && cleanChoice(i, v)))
    && !(scope === 'quorum' && Object.keys(ins).length);

  // An owner signs a proxy. The exact text they agreed to is stored with a fingerprint that also goes in the audit log.
  // LEGAL (Texas): a proxy must be in writing and executed by the member (Business Organizations Code 22.160(b)). Whether a
  // typed signature counts as signing for this association is an attorney question, so every proxy can also be printed
  // and signed on paper. Filing here is meant as filing with the Secretary; confirm the association accepts that.
  app.post('/meetings/:id/proxy', async (req, reply) => {
    const { u, m } = await ctx(req, reply); if (!u) return;
    const b = req.body ?? {}, org = await one('SELECT * FROM orgs WHERE id=$1', [m.org_id]);
    const lot = await one('SELECT * FROM lots WHERE id=$1 AND org_id=$2', [b.lot_id, m.org_id]);
    if (!lot || !(await owns(u, lot.id))) return bad(reply, 403, 'not your lot');
    const closed = proxyClosed(m, org);
    if (closed) return bad(reply, 409, closed);
    const holder = email(b.proxy_email);
    if (!holder) return bad(reply, 400, 'a valid proxy_email is required');
    if (holder === u.email) return bad(reply, 400, 'you cannot be your own proxy');
    if (!text(b.proxy_name, 200)) return bad(reply, 400, 'proxy_name is required');
    if (!text(b.signature, 200) || b.agree !== true) return bad(reply, 400, 'type your full name and tick the box to sign');
    const scope = b.scope ?? 'full', instructions = b.instructions ?? {};
    if (!['full', 'quorum'].includes(scope)) return bad(reply, 400, 'unknown scope');
    const items = await ballotItems(m.id);
    if (!instructionsOk(instructions, scope, items)) return bad(reply, 400, 'bad voting instructions');

    const id = randomUUID(), signed = new Date(), expires = new Date(signed);
    expires.setMonth(expires.getMonth() + org.proxy_months);
    const doc = JSON.stringify({
      id, association: org.name, unit: lot.address, owner: b.signature.trim(), owner_email: u.email,
      holder: b.proxy_name.trim(), holder_email: holder, meeting: m.title, meeting_starts: m.starts_at ? new Date(m.starts_at).toISOString() : null, scope,
      items: proxyItems(items, scope, instructions),
      signed_at: signed.toISOString(), expires_at: expires.toISOString(),
    });
    const hash = createHash('sha256').update(doc).digest('hex');
    // Replaces any earlier proxy that still covers this meeting, including one given before an adjournment.
    await endProxies(m, lot.id);
    await pool.query(`INSERT INTO proxies (id,lot_id,grantor_id,proxy_email,proxy_name,meeting_id,scope,instructions,signature,signed_at,expires_at,doc,doc_hash)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`, [id, lot.id, u.id, holder, b.proxy_name.trim(), m.id, scope, JSON.stringify(instructions), b.signature.trim(), signed.toISOString(), expires.toISOString(), doc, hash]);
    await audit('proxy_granted', { proxy: id, meeting: m.id, lot: lot.id, to: holder, by: u.id, doc: hash });
    return reply.code(201).send({ id });
  });
  // For the unit's owners, the person named, and the board (as the Secretary's file). Everyone else gets a plain 404.
  app.get('/proxies/:id', async (req, reply) => {
    if (!(await me(req))) return bad(reply, 401, 'login required');
    const p = await one('SELECT p.*, l.org_id FROM proxies p JOIN lots l ON l.id=p.lot_id WHERE p.id=$1', [req.params.id]);
    const u = await me(req, p?.org_id);
    const mine = p && await owns(u, p.lot_id);
    if (!p || !(mine || p.proxy_email === u.email || u.role === 'board')) return bad(reply, 404, 'proxy not found');
    const m = await one('SELECT status FROM meetings WHERE id=$1', [p.meeting_id]);
    return { proxy: JSON.parse(p.doc), hash: p.doc_hash, intact: createHash('sha256').update(p.doc).digest('hex') === p.doc_hash,
      active: !p.revoked && new Date(p.expires_at) > Date.now(), can_cancel: mine && !p.revoked && m.status !== 'closed', meeting_id: p.meeting_id };
  });
  // A proxy can be cancelled any time, even mid-meeting. Votes already cast under it stand.
  app.post('/meetings/:id/proxy/cancel', async (req, reply) => {
    const { u, m } = await ctx(req, reply); if (!u) return;
    if (!(await owns(u, req.body?.lot_id))) return bad(reply, 403, 'not your lot');
    if (!['scheduled', 'open'].includes(m.status)) return bad(reply, 409, `meeting is ${m.status}`);
    const p = (await liveProxies(m)).find(x => x.lot_id === req.body.lot_id);
    if (!p) return bad(reply, 404, 'no active proxy for that lot');
    await endProxies(m, p.lot_id);
    await audit('proxy_cancelled', { proxy: p.id, meeting: m.id, lot: p.lot_id, by: u.id });
    return { ok: true };
  });

  // ---- The sign-in sheet: the board acts for people who are in the room or sent paper, whether or not they have an account.
  // Everything records which board member entered it. LEGAL: the desk must check who people are, and that they own the
  // unit or hold its proxy. Keep the paper ballots and proxies: they are the originals, and these entries are the copy.
  const desk = (method, path, fn) => app[method](`/meetings/:id/desk${path}`, oneAtATime(async (req, reply) => {
    const { u, m } = await ctx(req, reply); if (!u) return;
    if (u.role !== 'board') return bad(reply, 403, 'board only');
    if (method === 'get') return fn({ u, m, reply });
    if (!['scheduled', 'open'].includes(m.status)) return bad(reply, 409, `meeting is ${m.status}`);
    const org = await one('SELECT * FROM orgs WHERE id=$1', [m.org_id]), b = req.body ?? {};
    const lot = await one('SELECT * FROM lots WHERE id=$1 AND org_id=$2', [b.lot_id, m.org_id]);
    if (!lot) return bad(reply, 404, 'unit not found');
    return fn({ u, m, b, org, lot, reply, proxy: (await liveProxies(m)).find(p => p.lot_id === lot.id),
      seat: await one('SELECT * FROM checkins WHERE meeting_id=$1 AND lot_id=$2', [m.id, lot.id]),
      votes: await q('SELECT v.* FROM votes v JOIN items i ON i.id=v.item_id WHERE i.meeting_id=$1 AND v.lot_id=$2', [m.id, lot.id]) });
  }));
  desk('get', '', async ({ m }) => {
    const org = await one('SELECT * FROM orgs WHERE id=$1', [m.org_id]);
    const owners = await q('SELECT o.lot_id, o.email, w.name FROM lot_owners o LEFT JOIN users w ON w.email=o.email');
    const people = await q("SELECT p.lot_id, p.name FROM people p JOIN lots l ON l.id=p.lot_id WHERE l.org_id=$1 AND p.relation='Owner' ORDER BY p.name", [m.org_id]);
    const seats = await q('SELECT * FROM checkins WHERE meeting_id=$1', [m.id]), live = await liveProxies(m), { final, ...meeting } = m;
    const votes = await q('SELECT v.item_id, v.lot_id, v.source FROM votes v JOIN items i ON i.id=v.item_id WHERE i.meeting_id=$1', [m.id]);
    const lots = await q('SELECT * FROM lots WHERE org_id=$1', [m.org_id]);
    return { meeting, quorum: await quorum(m), online_voting: org.online_voting, proxy_closed: proxyClosed(m, org),
      items: (await ballotItems(m.id)).map(i => ({ id: i.id, title: i.title, root_id: i.root_id, kind: i.kind, method: i.method, seats: i.seats, counted: !!i.result, candidates: i.standing.map(c => ({ id: c.id, name: c.name, status: c.status })) })),
      units: lots.sort((a, b) => a.address.localeCompare(b.address, undefined, { numeric: true })).map(l => {
        const seat = seats.find(s => s.lot_id === l.id), p = live.find(x => x.lot_id === l.id);
        // Which items a unit has voted on, never how.
        return { id: l.id, address: l.address, blocked: org.require_current && !l.good_standing, owners: owners.filter(o => o.lot_id === l.id).map(o => o.name && o.name !== o.email ? `${o.name} (${o.email})` : o.email),
          names: [...new Set([...owners.filter(o => o.lot_id === l.id && o.name && o.name !== o.email).map(o => o.name), ...people.filter(x => x.lot_id === l.id).map(x => x.name)])],
          seat: seat ? { method: seat.method, attendee: seat.attendee, desk: seat.desk, remote: seat.remote } : null, proxy: p ? brief(p) : null,
          voted: votes.filter(v => v.lot_id === l.id).map(v => v.item_id), desk_votes: votes.filter(v => v.lot_id === l.id && v.source === 'desk').length };
      }) };
  });
  desk('post', '/checkin', async ({ u, m, b, lot, reply, proxy, seat, votes }) => {
    if (m.status !== 'open') return bad(reply, 409, 'meeting is not open');
    if (!['owner', 'proxy'].includes(b.as)) return bad(reply, 400, 'say whether this is the owner or their proxy');
    if (!text(b.name, 200)) return bad(reply, 400, 'enter the name of the person signing in');
    if ((await one('SELECT require_current FROM orgs WHERE id=$1', [m.org_id])).require_current && !lot.good_standing) return bad(reply, 403, 'this unit is behind on assessments, so it cannot vote');
    if (b.as === 'proxy' && !proxy) return bad(reply, 409, 'no active proxy for this unit');
    // The one change allowed to an existing check-in: the owner turns up after their proxy did.
    if (seat && !(seat.method === 'proxy' && b.as === 'owner')) return bad(reply, 409, 'this unit is already signed in');
    if (seat) await pool.query('UPDATE checkins SET method=$1, user_id=$2, attendee=$3, desk=true, remote=$6 WHERE meeting_id=$4 AND lot_id=$5', ['owner', u.id, b.name.trim(), m.id, lot.id, b.remote === true]);
    else await pool.query('INSERT INTO checkins (meeting_id,lot_id,method,user_id,attendee,desk,remote) VALUES ($1,$2,$3,$4,$5,true,$6)', [m.id, lot.id, b.as, u.id, b.name.trim(), b.remote === true]);
    await audit('checkin', { meeting: m.id, lot: lot.id, by: u.id, via: b.as, desk: true, remote: b.remote === true || undefined, attendee: b.name.trim(), proxy: b.as === 'proxy' ? proxy.id : undefined, votes_already_cast: votes.length || undefined });
    return quorum(m);
  });
  desk('post', '/checkin/undo', async ({ u, m, lot, reply, seat, votes }) => {
    if (!seat) return bad(reply, 409, 'this unit is not signed in');
    if (votes.length) return bad(reply, 409, 'this unit has voted, so its sign-in stays');
    await pool.query('DELETE FROM checkins WHERE meeting_id=$1 AND lot_id=$2', [m.id, lot.id]);
    await audit('checkin_undone', { meeting: m.id, lot: lot.id, by: u.id, was: seat.method, attendee: seat.attendee });
    return quorum(m);
  });
  // A proxy signed on paper. A late entry is allowed only if the board member confirms the paper itself was on time.
  desk('post', '/proxy', async ({ u, m, b, org, lot, reply, proxy }) => {
    if (proxyClosed(m, org) && b.received_in_time !== true) return bad(reply, 409, 'the filing deadline has passed: confirm this was received before the meeting started');
    if (!text(b.signature, 200)) return bad(reply, 400, 'enter the name of the owner who signed');
    if (!text(b.proxy_name, 200)) return bad(reply, 400, 'enter the name of the proxy');
    const holder = b.proxy_email ? email(b.proxy_email) : '';
    if (holder === null) return bad(reply, 400, 'that email address is not valid');
    const signed = /^\d{4}-\d\d-\d\d$/.test(b.signed_on ?? '') ? new Date(`${b.signed_on}T12:00:00Z`) : null;
    if (!signed || isNaN(signed)) return bad(reply, 400, 'enter the date on the proxy');
    const expires = new Date(signed);
    expires.setMonth(expires.getMonth() + org.proxy_months);
    if (signed > Date.now() + 864e5) return bad(reply, 400, 'the date on the proxy is in the future');
    if (expires <= Date.now()) return bad(reply, 409, `this proxy is more than ${org.proxy_months} months old, so it has expired`);
    const scope = b.scope ?? 'full', instructions = b.instructions ?? {};
    if (!['full', 'quorum'].includes(scope)) return bad(reply, 400, 'unknown scope');
    const items = await ballotItems(m.id);
    if (!instructionsOk(instructions, scope, items)) return bad(reply, 400, 'bad voting instructions');
    // The latest proxy is the one that counts, and paper carries only a date, so a person has to decide.
    if (proxy && b.replace !== true) return bad(reply, 409, `${proxy.proxy_name} already holds a proxy for this unit: confirm that this one is newer`);
    const id = randomUUID();
    const doc = JSON.stringify({
      id, source: 'paper', association: org.name, unit: lot.address, owner: b.signature.trim(), owner_email: null, holder: b.proxy_name.trim(), holder_email: holder || null,
      meeting: m.title, meeting_starts: m.starts_at ? new Date(m.starts_at).toISOString() : null, scope,
      items: proxyItems(items, scope, instructions),
      signed_on: b.signed_on, entered_by: u.name || u.email, entered_at: new Date().toISOString(), expires_at: expires.toISOString(),
    });
    const hash = createHash('sha256').update(doc).digest('hex');
    await endProxies(m, lot.id);
    await pool.query(`INSERT INTO proxies (id,lot_id,grantor_id,proxy_email,proxy_name,meeting_id,scope,instructions,signature,signed_at,expires_at,doc,doc_hash,source)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'paper')`, [id, lot.id, u.id, holder, b.proxy_name.trim(), m.id, scope, JSON.stringify(instructions), b.signature.trim(), signed.toISOString(), expires.toISOString(), doc, hash]);
    await audit('proxy_entered', { proxy: id, meeting: m.id, lot: lot.id, to: b.proxy_name.trim(), by: u.id, doc: hash, replaced: proxy?.id });
    return reply.code(201).send({ id });
  });
  desk('post', '/proxy/cancel', async ({ u, m, lot, reply, proxy }) => { // the owner told the desk they are cancelling
    if (!proxy) return bad(reply, 404, 'no active proxy for this unit');
    await endProxies(m, lot.id);
    await audit('proxy_cancelled', { proxy: proxy.id, meeting: m.id, lot: lot.id, by: u.id, desk: true });
    return { ok: true };
  });
  // One paper ballot: every item marked on it, saved together or not at all.
  desk('post', '/vote', async ({ u, m, b, org, lot, reply, proxy, seat, votes }) => {
    if (m.status !== 'open') return bad(reply, 409, 'meeting is not open');
    if (!(await quorum(m)).met) return bad(reply, 409, 'no quorum: voting is blocked');
    if (!seat) return bad(reply, 409, 'check this unit in first');
    if (org.require_current && !lot.good_standing) return bad(reply, 403, 'this unit is behind on assessments, so it cannot vote');
    const items = await ballotItems(m.id);
    const marks = Object.entries(b.votes && typeof b.votes === 'object' ? b.votes : {}).map(([id, c]) => { const item = items.find(i => i.id === id); return [id, item && cleanChoice(item, c), item]; });
    if (!marks.length) return bad(reply, 400, 'mark at least one item');
    if (!marks.every(([, c]) => c)) return bad(reply, 400, 'that is not a valid ballot for one of the items');
    const byProxy = seat.method === 'proxy';
    if (byProxy && proxy?.scope === 'quorum') return bad(reply, 403, 'this proxy counts toward quorum only');
    for (const [id, choice, item] of marks) {
      const told = byProxy && toldFor(proxy, item);
      if (item.result) return bad(reply, 409, `voting on "${item.title}" has ended`);
      if (votes.some(v => v.item_id === id)) return bad(reply, 409, `this unit has already voted on "${item.title}"`);
      if (told && told !== choice) return bad(reply, 409, item.kind === 'election' ? `that is not how the owner's proxy says to vote on "${item.title}"` : `the owner's proxy says to vote ${told} on "${item.title}"`);
    }
    const args = [lot.id, u.id, byProxy];
    const rows = marks.map(([id, c]) => `($${args.push(id)},$1,$${args.push(c)},$2,$3,'desk')`);
    await pool.query(`INSERT INTO votes (item_id,lot_id,choice,cast_by,via_proxy,source) VALUES ${rows.join(',')}`, args);
    await audit('ballot_entered', { meeting: m.id, lot: lot.id, votes: Object.fromEntries(marks.map(([id, c]) => [id, c])), by: u.id, via: seat.method, proxy: byProxy ? proxy?.id : undefined });
    return { recorded: marks.length };
  });
  // Fixes a typing mistake. Only ballots typed in at the desk can be taken back, never a vote someone cast themselves.
  desk('post', '/vote/undo', async ({ u, m, lot, reply, votes }) => {
    const counted = new Set((await ballotItems(m.id)).filter(i => i.result).map(i => i.id));
    const mine = votes.filter(v => v.source === 'desk' && !counted.has(v.item_id));
    if (!mine.length) return bad(reply, 409, votes.some(v => v.source === 'desk') ? 'those votes have been counted, so they stay' : 'no desk ballot for this unit');
    for (const v of mine) await pool.query("DELETE FROM votes WHERE item_id=$1 AND lot_id=$2 AND source='desk'", [v.item_id, lot.id]);
    await audit('ballot_removed', { meeting: m.id, lot: lot.id, votes: Object.fromEntries(mine.map(v => [v.item_id, v.choice])), by: u.id });
    return { removed: mine.length };
  });

  // LEGAL (Texas): a nonprofit may take votes electronically only if its certificate of formation or bylaws allow it
  // (Business Organizations Code 22.160(d)); votes at a remote meeting need identity checks and a record (6.002(b)).
  // Get that settled before switching online_voting to 'binding'. 'trial' records votes but labels them as not binding.
  app.post('/items/:id/vote', oneAtATime(async (req, reply) => {
    const u = await me(req);
    if (!u) return bad(reply, 401, 'login required');
    const item = await one('SELECT * FROM items WHERE id=$1', [req.params.id]);
    if (!item) return bad(reply, 404, 'item not found');
    const m = await one('SELECT * FROM meetings WHERE id=$1', [item.meeting_id]);
    const { lot_id } = req.body ?? {}, full = (await ballotItems(m.id)).find(i => i.id === item.id);
    const choice = cleanChoice(full, req.body?.choice);
    if (!choice) return bad(reply, 400, 'bad choice');
    if (full.result) return bad(reply, 409, 'voting on this has ended');
    if (m.status !== 'open') return bad(reply, 409, 'meeting is not open');
    if ((await one('SELECT online_voting FROM orgs WHERE id=$1', [m.org_id])).online_voting === 'off') return bad(reply, 409, 'online voting is turned off');
    if (!(await quorum(m)).met) return bad(reply, 409, 'no quorum: voting is blocked');
    const lot = (await actable(u, m)).find(l => l.id === lot_id);
    if (!lot) return bad(reply, 403, 'you cannot act for that lot');
    if (lot.blocked) return bad(reply, 403, 'this unit is behind on assessments, so it cannot vote');
    if (!lot.checked_in) return bad(reply, 409, 'lot is not checked in');
    if (lot.proxy && lot.owner_here) return bad(reply, 409, 'the owner is at the meeting, so your proxy is not in use');
    if (lot.proxy?.scope === 'quorum') return bad(reply, 403, 'this proxy counts toward quorum only');
    const told = toldFor(lot.proxy, full);
    if (told && told !== choice) return bad(reply, 409, item.kind === 'election' ? 'that is not how the owner instructed you to vote' : `the owner instructed you to vote ${told}`);
    if (await one('SELECT 1 FROM votes WHERE item_id=$1 AND lot_id=$2', [item.id, lot.id])) return bad(reply, 409, 'lot already voted');
    await pool.query('INSERT INTO votes (item_id,lot_id,choice,cast_by,via_proxy) VALUES ($1,$2,$3,$4,$5)', [item.id, lot.id, choice, u.id, lot.via === 'proxy']);
    await audit('vote', { meeting: m.id, item: item.id, lot: lot.id, choice, by: u.id, via: lot.via, proxy: lot.proxy?.id });
    return { ok: true };
  }));

  // ---- Elections. Who is standing can change until the first ballot is cast, and then it holds still.
  // LEGAL: Fixlog does not check who may serve. Many bylaws want directors to own a unit, limit terms, or set a deadline
  // for nominations. The board has to check that, and anyone it takes off the ballot is shown with the reason.
  // LEGAL: ballots are not secret from the database. Other people never see how a unit voted, but the record exists, since
  // that is what makes a recount possible. If the bylaws call for secret ballots, use paper and enter only the outcome.
  const election = (method, path, table, fn) => app[method](path, oneAtATime(async (req, reply) => {
    if (!(await me(req))) return bad(reply, 401, 'login required');
    const cand = table === 'candidates' ? await one('SELECT * FROM candidates WHERE id=$1', [req.params.id]) : null;
    // The newest copy of the item: an adjournment makes another one with the same root.
    const copies = cand ? await q('SELECT i.*, m.status, m.org_id, m.step FROM items i JOIN meetings m ON m.id=i.meeting_id WHERE i.root_id=$1', [cand.root_id])
      : table === 'items' ? await q("SELECT i.*, m.status, m.org_id, m.step FROM items i JOIN meetings m ON m.id=i.meeting_id WHERE i.id=$1 AND i.kind='election'", [req.params.id]) : [];
    const item = copies.sort((a, b) => b.step - a.step)[0], u = item && await me(req, item.org_id);
    if (!['board', 'owner'].includes(u?.role)) return bad(reply, 404, 'election not found');
    if (!['scheduled', 'open'].includes(item.status)) return bad(reply, 409, `meeting is ${item.status}`);
    const board = u.role === 'board', locked = item.result || await one('SELECT v.item_id FROM votes v JOIN items i ON i.id=v.item_id WHERE i.root_id=$1 LIMIT 1', [item.root_id]);
    return fn({ u, board, item, cand, reply, b: req.body ?? {}, locked: locked ? 'voting has started, so the candidates cannot change' : null,
      log: (type, name) => audit(type, { meeting: item.meeting_id, item: item.id, title: name, by: u.id }) });
  }));
  election('post', '/items/:id/candidates', 'items', async ({ u, board, item, reply, b, locked, log }) => {
    if (locked) return bad(reply, 409, locked);
    // Once the meeting is open, nominations from the floor go through the board.
    if (!board && (!item.nominations_open || item.status !== 'scheduled')) return bad(reply, 409, 'nominations are closed');
    if (!text(b.name, 100)) return bad(reply, 400, 'enter the name to put on the ballot');
    if (b.statement !== undefined && b.statement !== '' && !text(b.statement, 2000)) return bad(reply, 400, 'a statement can be 2,000 characters at most');
    const all = (await q('SELECT * FROM candidates WHERE root_id=$1', [item.root_id])).filter(c => c.status !== 'removed');
    if (all.length >= MAX_CANDIDATES) return bad(reply, 409, `an election can have ${MAX_CANDIDATES} candidates at most`);
    if (all.some(c => sameName(c.name) === sameName(b.name))) return bad(reply, 409, 'that person has already been nominated');
    const self = b.self === true;
    if (self && all.some(c => c.user_id === u.id)) return bad(reply, 409, 'you are already standing');
    const id = randomUUID(), status = self || board ? 'standing' : 'proposed'; // someone named by a neighbor has to agree first
    await pool.query('INSERT INTO candidates (id,root_id,name,statement,user_id,added_by,status) VALUES ($1,$2,$3,$4,$5,$6,$7)', [id, item.root_id, b.name.trim(), (b.statement ?? '').trim(), self ? u.id : null, u.id, status]);
    await log(status === 'standing' ? 'candidate_added' : 'candidate_proposed', b.name.trim());
    return reply.code(201).send({ id, status });
  });
  election('post', '/candidates/:id/accept', 'candidates', async ({ board, cand, reply, locked, log }) => {
    if (!board) return bad(reply, 403, 'board only');
    if (locked) return bad(reply, 409, locked);
    if (cand.status !== 'proposed') return bad(reply, 409, 'this nomination has been dealt with');
    await pool.query("UPDATE candidates SET status='standing' WHERE id=$1", [cand.id]);
    await log('candidate_added', cand.name);
    return { ok: true };
  });
  election('post', '/candidates/:id/remove', 'candidates', async ({ u, board, cand, reply, b, locked, log }) => {
    const self = cand.user_id === u.id;
    if (!self && !board) return bad(reply, 403, 'only the candidate or the board can do that');
    if (locked) return bad(reply, 409, locked);
    if (cand.status === 'removed') return bad(reply, 409, 'already off the ballot');
    if (!self && !text(b.reason, 300)) return bad(reply, 400, 'give a reason: owners will see it');
    // A nomination nobody accepted was never public, so it just goes.
    if (cand.status === 'proposed') await pool.query('DELETE FROM candidates WHERE id=$1', [cand.id]);
    else await pool.query("UPDATE candidates SET status='removed', reason=$1 WHERE id=$2", [self ? 'Withdrew' : `Removed by the board: ${b.reason.trim()}`, cand.id]);
    await log('candidate_removed', cand.name);
    return { ok: true };
  });
  election('patch', '/candidates/:id', 'candidates', async ({ u, board, cand, reply, b, locked, log }) => {
    // The board may write for someone it added who has no account, never for a person who can write their own.
    if (cand.user_id ? cand.user_id !== u.id : !board) return bad(reply, 403, 'only the candidate can change this');
    if (locked) return bad(reply, 409, locked);
    if (typeof b.statement !== 'string' || b.statement.trim().length > 2000) return bad(reply, 400, 'a statement can be 2,000 characters at most');
    await pool.query('UPDATE candidates SET statement=$1 WHERE id=$2', [b.statement.trim(), cand.id]);
    await log('candidate_statement', cand.name);
    return { ok: true };
  });
  election('post', '/items/:id/nominations', 'items', async ({ board, item, reply, b, log }) => {
    if (!board) return bad(reply, 403, 'board only');
    if (typeof b.open !== 'boolean') return bad(reply, 400, 'open must be true or false');
    await pool.query('UPDATE items SET nominations_open=$1 WHERE id=$2', [b.open, item.id]);
    await log(b.open ? 'nominations_opened' : 'nominations_closed', item.title);
    return { ok: true };
  });
  // Ends voting on one election and shows the count, so the winner can be announced before the meeting closes.
  election('post', '/items/:id/count', 'items', async ({ board, item, reply, log }) => {
    if (!board) return bad(reply, 403, 'board only');
    const m = await one('SELECT * FROM meetings WHERE id=$1', [item.meeting_id]);
    if (m.status !== 'open') return bad(reply, 409, 'meeting is not open');
    if (item.result) return bad(reply, 409, 'already counted');
    if (!(await quorum(m)).met) return bad(reply, 409, 'no quorum: nothing can be decided');
    const full = (await ballotItems(m.id)).find(i => i.id === item.id), result = await countItem(full, true);
    if (!result.ballots && !result.abstained) return bad(reply, 409, 'nobody has voted yet');
    await pool.query('UPDATE items SET result=$1 WHERE id=$2', [JSON.stringify(result), item.id]);
    await log('election_counted', item.title);
    return { result };
  });

  // Demo only: check in random lots so quorum can be tested without a login per lot. The route does not exist on a real
  // server. These check-ins are marked 'simulated' and never cast votes.
  if (demo) app.post('/dev/meetings/:id/simulate', async (req, reply) => {
    const { u, m } = await ctx(req, reply); if (!u) return;
    if (u.role !== 'board') return bad(reply, 403, 'board only');
    if (m.status !== 'open') return bad(reply, 409, 'meeting is not open');
    const count = req.body?.count;
    if (!Number.isInteger(count) || count < 1) return bad(reply, 400, 'count must be a whole number of at least 1');
    const here = new Set((await q('SELECT lot_id FROM checkins WHERE meeting_id=$1', [m.id])).map(c => c.lot_id));
    const free = (await q('SELECT id FROM lots WHERE org_id=$1 AND good_standing=true', [m.org_id])).filter(l => !here.has(l.id));
    const picked = [];
    while (picked.length < count && free.length) picked.push(free.splice(randomInt(free.length), 1)[0].id);
    for (const lot of picked) {
      await pool.query('INSERT INTO checkins (meeting_id,lot_id,method,user_id) VALUES ($1,$2,$3,$4)', [m.id, lot, 'simulated', u.id]);
      await audit('checkin', { meeting: m.id, lot, by: u.id, via: 'simulated' });
    }
    return { checked_in: picked.length, quorum: await quorum(m) };
  });

  const boardAction = (name, fn) => app.post(`/meetings/:id/${name}`, oneAtATime(async (req, reply) => { // in the same queue as votes, so none lands after the count
    const { u, m } = await ctx(req, reply); if (!u) return;
    if (u.role !== 'board') return bad(reply, 403, 'board only');
    const out = await fn(m, req.body ?? {}, reply);
    if (out) await audit(name, { meeting: m.id, by: u.id });
    return out;
  }));
  const finish = async (m, status) => {
    if (status === 'closed') { // count any election still open; without quorum it is recorded as deciding nothing
      const { met } = await quorum(m);
      for (const i of await ballotItems(m.id)) if (i.kind === 'election' && !i.result) await pool.query('UPDATE items SET result=$1 WHERE id=$2', [JSON.stringify(await countItem(i, met)), i.id]);
    }
    return pool.query('UPDATE meetings SET status=$1, final=$2 WHERE id=$3', [status, JSON.stringify(await results(m)), m.id]);
  };
  boardAction('open', async (m, b, r) => m.status !== 'scheduled' ? bad(r, 409, 'not scheduled')
    : (await pool.query("UPDATE meetings SET status='open' WHERE id=$1", [m.id]), { ok: true }));
  boardAction('close', async (m, b, r) => m.status !== 'open' ? bad(r, 409, 'not open')
    : (await finish(m, 'closed'), { ok: true }));
  // No quorum? Adjourn: spawn the continuation meeting under the next (lower) quorum requirement.
  boardAction('adjourn', async (m, b, r) => {
    const qr = await quorum(m);
    if (m.status !== 'open') return bad(r, 409, 'not open');
    if (qr.met) return bad(r, 409, 'quorum is met; nothing to adjourn');
    if (!qr.has_next_step) return bad(r, 409, 'no further reduced-quorum step configured');
    const startsAt = date(b.starts_at);
    if (startsAt === undefined) return bad(r, 400, 'starts_at is not a valid date');
    const id = randomUUID();
    await pool.query('INSERT INTO meetings (id,org_id,title,quorum_steps,step,parent_id,starts_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [id, m.org_id, m.title.endsWith(' (adjourned)') ? m.title : `${m.title} (adjourned)`, m.quorum_steps, m.step + 1, m.id, startsAt]);
    // root_id ties each item to the original, so voting instructions on a proxy still apply at the continuation.
    for (const i of await q('SELECT * FROM items WHERE meeting_id=$1', [m.id])) if (!i.result) // an election already decided isn't run again
      await pool.query('INSERT INTO items (id,meeting_id,title,ord,rule,root_id,kind,method,seats,nominations_open) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', [randomUUID(), id, i.title, i.ord, i.rule, i.root_id, i.kind, i.method, i.seats, i.nominations_open]);
    await finish(m, 'adjourned');
    return { ok: true, next_meeting_id: id };
  });

  // Voting rules. Bylaws get amended, so these are settings, not code. They hold still while a meeting is open, and
  // finished meetings keep the results they ended with.
  // LEGAL: a setting here does not change the bylaws. It should follow an amendment that has already been adopted.
  const FLAGS = ['quorum_strict', 'proxies_before_start', 'require_current'];
  const rulesOf = (o) => ({ quorum_steps: JSON.parse(o.quorum_steps), online_voting: o.online_voting, proxy_months: o.proxy_months, ...Object.fromEntries(FLAGS.map(k => [k, o[k]])) });
  app.get('/orgs/:orgId/rules', async (req, reply) => {
    if (!(await access(req, reply, req.params.orgId, ['board', 'owner', 'proxy']))) return;
    return { rules: rulesOf(await one('SELECT * FROM orgs WHERE id=$1', [req.params.orgId])) };
  });
  app.patch('/orgs/:orgId/rules', async (req, reply) => {
    const u = await boardOnly(req, reply); if (!u) return;
    const org = await one('SELECT * FROM orgs WHERE id=$1', [req.params.orgId]);
    if (!org) return bad(reply, 404, 'org not found');
    if (await meetingOpen(org.id)) return bad(reply, 409, 'rules cannot change while a meeting is open');
    const from = rulesOf(org), to = { ...from, ...Object.fromEntries(Object.entries(req.body ?? {}).filter(([k]) => k in from)) };
    const stepsError = quorumStepsError(to.quorum_steps);
    if (stepsError) return bad(reply, 400, stepsError);
    if (!['off', 'trial', 'binding'].includes(to.online_voting)) return bad(reply, 400, 'online_voting must be off, trial or binding');
    if (!Number.isInteger(to.proxy_months) || to.proxy_months < 1 || to.proxy_months > 60) return bad(reply, 400, 'proxies must last 1 to 60 months');
    if (!FLAGS.every(k => typeof to[k] === 'boolean')) return bad(reply, 400, 'rules must be true or false');
    await pool.query('UPDATE orgs SET quorum_steps=$1, online_voting=$2, quorum_strict=$3, proxies_before_start=$4, require_current=$5, proxy_months=$6 WHERE id=$7',
      [JSON.stringify(to.quorum_steps), to.online_voting, to.quorum_strict, to.proxies_before_start, to.require_current, to.proxy_months, org.id]);
    await audit('rules_changed', { org: org.id, from, to, by: u.id });
    return { rules: to };
  });

  // Units: ownership shares, who owns what, and who is current on assessments. Board only, and every change is audited.
  const boardOnly = (req, reply, orgId = req.params.orgId) => access(req, reply, orgId, ['board']);
  const share = (p) => typeof p === 'number' && p > 0 && p <= 100 && Math.round(p * PCT) > 0 ? Math.round(p * PCT) : null;
  const unitKey = (s) => s.trim().toLowerCase().replace(/^unit\s+/, ''); // 'Unit 101' and '101' are the same unit
  const meetingOpen = (orgId) => one("SELECT id FROM meetings WHERE org_id=$1 AND status='open'", [orgId]);
  app.get('/orgs/:orgId/units', async (req, reply) => {
    if (!(await boardOnly(req, reply))) return;
    const owners = await q('SELECT * FROM lot_owners ORDER BY email');
    const lots = await q('SELECT * FROM lots WHERE org_id=$1', [req.params.orgId]);
    const living = await homes.inOrg(req.params.orgId), since = Date.now() - 365 * 864e5;
    const breaches = (await q("SELECT lot_id, created_at FROM tickets WHERE org_id=$1 AND kind='violation' AND (outcome IS NULL OR outcome<>'withdrawn')", [req.params.orgId])).filter(t => new Date(t.created_at) > since);
    return { units: lots.sort((a, b) => a.address.localeCompare(b.address, undefined, { numeric: true })).map(l => ({
      id: l.id, address: l.address, share_pct: l.weight / PCT, good_standing: l.good_standing, owners: owners.filter(o => o.lot_id === l.id).map(o => o.email),
      occupancy: l.occupancy, occupancy_at: l.occupancy_at, to_answer: toAnswer(l, living.filter(o => o.lot_id === l.id)), occupants: living.filter(o => o.lot_id === l.id).map(({ lot_id, ...o }) => o),
      mail_elsewhere: !!l.mailing, violations_year: breaches.filter(t => t.lot_id === l.id).length })) };
  });
  app.patch('/units/:id', async (req, reply) => {
    if (!(await me(req))) return bad(reply, 401, 'login required');
    const l = await one('SELECT * FROM lots WHERE id=$1', [req.params.id]);
    if (!l) return bad(reply, 404, 'unit not found');
    const u = await boardOnly(req, reply, l.org_id); if (!u) return;
    const b = req.body ?? {};
    let owners;
    if (b.owners !== undefined) {
      owners = Array.isArray(b.owners) && b.owners.length <= 20 ? [...new Set(b.owners.map(email))] : [null];
      if (owners.includes(null)) return bad(reply, 400, 'owners must be a list of email addresses');
    }
    const name = b.address === undefined ? null : text(b.address, 100) && b.address.trim();
    if (name === false) return bad(reply, 400, 'enter a name (100 characters at most)');
    if (name && (await q('SELECT id, address FROM lots WHERE org_id=$1', [l.org_id])).some(x => x.id !== l.id && unitKey(x.address) === unitKey(name))) return bad(reply, 409, 'another unit already has that name');
    if (b.good_standing !== undefined && typeof b.good_standing !== 'boolean') return bad(reply, 400, 'good_standing must be true or false');
    if (name && name !== l.address) {
      await pool.query('UPDATE lots SET address=$1 WHERE id=$2', [name, l.id]);
      await audit('unit_renamed', { lot: l.id, title: `${l.address} to ${name}`, by: u.id });
    }
    if (b.good_standing !== undefined && b.good_standing !== l.good_standing) {
      await pool.query('UPDATE lots SET good_standing=$1 WHERE id=$2', [b.good_standing, l.id]);
      await audit('unit_standing', { lot: l.id, good_standing: b.good_standing, by: u.id });
    }
    if (owners) {
      const before = (await q('SELECT email FROM lot_owners WHERE lot_id=$1', [l.id])).map(o => o.email), gone = before.filter(e => !owners.includes(e));
      await pool.query('DELETE FROM lot_owners WHERE lot_id=$1', [l.id]);
      for (const e of owners) await pool.query('INSERT INTO lot_owners (lot_id,email) VALUES ($1,$2)', [l.id, e]);
      // A sale: nobody who owned it still does. The next owner starts clean, without the last one's contacts or violations,
      // and has to say who lives there. A lease outlives a sale, so the people living there stay listed until they answer.
      if (before.length && gone.length === before.length) {
        await pool.query('DELETE FROM people WHERE lot_id=$1', [l.id]);
        await pool.query('UPDATE lots SET handover_at=$1, mailing=NULL, occupancy=NULL, occupancy_at=NULL WHERE id=$2', [new Date().toISOString(), l.id]);
      } else for (const e of gone) await pool.query('DELETE FROM people WHERE lot_id=$1 AND email=$2', [l.id, e]);
      await audit('unit_owners', { lot: l.id, owners, by: u.id });
    }
    return { ok: true };
  });
  // Adds units by name, for a community where every unit has an equal say. All shares are worked out again so they stay equal.
  // Where shares differ nobody can guess the new ones, so those communities list them (PUT, below).
  app.post('/orgs/:orgId/units', async (req, reply) => {
    const u = await boardOnly(req, reply); if (!u) return;
    const orgId = req.params.orgId, list = req.body?.units;
    if (await meetingOpen(orgId)) return bad(reply, 409, 'units cannot be added while a meeting is open');
    if (!Array.isArray(list) || !list.length || !list.every(x => text(x, 100))) return bad(reply, 400, 'list the units, each up to 100 characters');
    const lots = await q('SELECT * FROM lots WHERE org_id=$1', [orgId]), count = lots.length + list.length;
    if (count > 5000) return bad(reply, 400, 'a community can have 5000 units at most');
    if (lots.some(l => l.weight !== lots[0].weight)) return bad(reply, 409, 'units here have different shares, so add new ones under "Set ownership shares"');
    const known = new Set(lots.map(l => unitKey(l.address)));
    for (const x of list) { if (known.has(unitKey(x))) return bad(reply, 409, `${x.trim()} is listed twice or already here`); known.add(unitKey(x)); }
    const weight = Math.round(100 * PCT / count);
    for (const x of list) await pool.query('INSERT INTO lots (id,org_id,address,weight) VALUES ($1,$2,$3,$4)', [randomUUID(), orgId, x.trim(), weight]);
    await pool.query('UPDATE lots SET weight=$1 WHERE org_id=$2', [weight, orgId]);
    await audit('units_added', { org: orgId, title: `${list.length} unit${list.length > 1 ? 's' : ''}`, units: list.map(x => x.trim()), by: u.id });
    return reply.code(201).send({ added: list.length });
  });
  // Sets ownership shares in bulk, as listed in the declaration. Adds units that don't exist yet and never removes any.
  // All or nothing, and the shares of ALL units must come to 100%, so a typo or a missed line can't skew a vote.
  app.put('/orgs/:orgId/units', async (req, reply) => {
    const u = await boardOnly(req, reply); if (!u) return;
    const orgId = req.params.orgId, list = req.body?.units;
    if (!(await one('SELECT id FROM orgs WHERE id=$1', [orgId]))) return bad(reply, 404, 'org not found');
    if (await meetingOpen(orgId)) return bad(reply, 409, 'shares cannot change while a meeting is open');
    if (!Array.isArray(list) || !list.length || list.length > 5000) return bad(reply, 400, 'units must be a list');
    const wrong = list.findIndex(x => !text(x?.address, 100) || !share(x.share_pct));
    if (wrong >= 0) return bad(reply, 400, `line ${wrong + 1} needs a unit and a share between 0 and 100`);
    const next = new Map(list.map(x => [unitKey(x.address), x]));
    if (next.size !== list.length) return bad(reply, 400, 'the same unit is listed twice');
    const lots = await q('SELECT * FROM lots WHERE org_id=$1', [orgId]), known = new Set(lots.map(l => unitKey(l.address)));
    const total = list.reduce((s, x) => s + share(x.share_pct), 0) + lots.filter(l => !next.has(unitKey(l.address))).reduce((s, l) => s + l.weight, 0);
    if (Math.abs(total - 100 * PCT) > 0.05 * PCT) return bad(reply, 400, `shares for all units come to ${(total / PCT).toFixed(4)}%, not 100%`);
    for (const l of lots) if (next.has(unitKey(l.address))) await pool.query('UPDATE lots SET weight=$1 WHERE id=$2', [share(next.get(unitKey(l.address)).share_pct), l.id]);
    const added = list.filter(x => !known.has(unitKey(x.address)));
    for (const x of added) await pool.query('INSERT INTO lots (id,org_id,address,weight) VALUES ($1,$2,$3,$4)', [randomUUID(), orgId, x.address.trim(), share(x.share_pct)]);
    await audit('unit_shares', { org: orgId, units: list.map(x => [x.address.trim(), x.share_pct]), by: u.id });
    return { updated: list.length - added.length, added: added.length };
  });

  // The log in plain terms for the board, newest first. It says that a unit voted, never how: the page is for seeing who did
  // what, not for looking up a neighbor's vote.
  app.get('/orgs/:orgId/audit', async (req, reply) => {
    const u = await boardOnly(req, reply); if (!u) return;
    const org = req.params.orgId, before = Number(req.query.before) || Number.MAX_SAFE_INTEGER, PAGE = 50;
    const map = async (sql, p) => new Map((await q(sql, p)).map(r => [r.id, r]));
    const users = await map('SELECT id, name, email FROM users'), lots = await map('SELECT id, address FROM lots WHERE org_id=$1', [org]);
    const meetings = await map('SELECT id, title FROM meetings WHERE org_id=$1', [org]);
    const entries = [];
    for (const r of await q('SELECT id, type, detail FROM audit ORDER BY id DESC')) {
      const d = JSON.parse(r.detail), m = meetings.get(d.meeting ?? d.id), lot = lots.get(d.lot);
      if (r.id >= before || !(d.org === org || m || lot)) continue;
      if (entries.length === PAGE) return { entries, more: true };
      const who = users.get(d.by);
      entries.push({ id: r.id, type: r.type, at: d.at ?? null, by: who ? who.name || who.email : null, unit: lot?.address ?? null, meeting: m?.title ?? null, via: d.via ?? null, attendee: d.attendee ?? null, people: r.type === 'occupancy_set' ? d.people : undefined, to: d.to && r.type.startsWith('proxy') ? d.to : null, good_standing: d.good_standing ?? null, title: d.title ?? null });
    }
    return { entries, more: false };
  });
  app.get('/audit/verify', async () => {
    let prev = null;
    for (const r of await q('SELECT * FROM audit ORDER BY id')) {
      const h = createHash('sha256').update((prev ?? '') + r.type + r.detail).digest('hex');
      if (h !== r.hash || r.prev_hash !== prev) return { ok: false, broken_at: r.id };
      prev = r.hash;
    }
    return { ok: true };
  });
  return { audit };
}
