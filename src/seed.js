import { randomUUID } from 'node:crypto';
// Demo data. Every unit gets the same placeholder share; real shares come from the declaration, on the Units page.
export async function seed(pool, units = 20) {
  if ((await pool.query('SELECT id FROM orgs')).rows.length) return;
  await pool.query("INSERT INTO orgs (id,name,kind,sla_hours,quorum_strict,proxies_before_start,require_current) VALUES ('hoa1','Demo HOA','hoa',48,true,true,true)");
  for (let n = 101; n < 101 + units; n++) await pool.query('INSERT INTO lots (id,org_id,address,weight) VALUES ($1,$2,$3,$4)', [`lot${n}`, 'hoa1', `Unit ${n}`, Math.round(1e8 / units)]);
  const contact = (n, name, role, phone, email) => pool.query('INSERT INTO contacts (org_id,ord,name,role,phone,email) VALUES ($1,$2,$3,$4,$5,$6)', ['hoa1', n, name, role, phone, email]);
  await contact(0, 'Sam Rivera', 'President', null, 'president@example.com');
  await contact(1, 'Lee Chen', 'Treasurer', null, 'treasurer@example.com');
  await pool.query("UPDATE orgs SET address='100 Example Street', phone='555-0100', email='office@example.com', emergency='555-0199', about='This is a demo community. The board can change everything on this page.' WHERE id='hoa1'");
  for (const [t, b] of [['Welcome to Fixlog', 'Report problems, ask the board a question, and vote, all from here.'], ['Water off Tuesday morning', 'The water will be off from 9 to 12 while a valve is replaced. Please fill a jug beforehand.']]) await pool.query('INSERT INTO announcements (org_id,title,body) VALUES ($1,$2,$3)', ['hoa1', t, b]);
  await pool.query('INSERT INTO calendar (id,org_id,title,starts_at,place) VALUES ($1,$2,$3,$4,$5)', [randomUUID(), 'hoa1', 'Bulk trash pickup', new Date(new Date(Date.now() + 5 * 864e5).setHours(8, 0, 0, 0)).toISOString(), 'By the front gate']);
  const id = randomUUID(), starts = new Date(Date.now() + 14 * 864e5);
  starts.setHours(19, 0, 0, 0);
  await pool.query('INSERT INTO meetings (id,org_id,title,quorum_steps,starts_at) VALUES ($1,$2,$3,$4,$5)', [id, 'hoa1', 'Annual Meeting', '[50,25]', starts.toISOString()]);
  const budget = randomUUID(), seat = randomUUID();
  await pool.query('INSERT INTO items (id,meeting_id,title,ord,root_id) VALUES ($1,$2,$3,0,$1)', [budget, id, 'Approve 2027 budget']);
  await pool.query("INSERT INTO items (id,meeting_id,title,ord,root_id,kind,method,seats) VALUES ($1,$2,$3,1,$1,'election','ranked',1)", [seat, id, 'Elect one board member']);
  for (const [name, statement] of [['Jane Smith', 'I would like us to fix the drainage before we repaint anything.'], ['Omar Haddad', 'Lower dues, and a budget everyone can read.'], ['Priya Nair', 'Eight years on a school board. I answer my email.']])
    await pool.query("INSERT INTO candidates (id,root_id,name,statement,added_by,status) VALUES ($1,$2,$3,$4,'demo','standing')", [randomUUID(), seat, name, statement]);
  for (const [topic, title, body, source] of [['Pets', 'Dogs on a leash', 'Keep dogs on a leash in shared areas, and pick up after them.', 'Sample rule 4'], ['Noise', 'Quiet hours', 'Keep noise down from 10 PM to 8 AM.', 'Sample rule 7'], ['Parking', 'One space per unit', 'Park in your own space. Guests use the marked guest spaces for up to 48 hours.', 'Sample rule 9'], ['Exterior', 'Ask before you change the outside', 'Windows, doors, satellite dishes and patio covers need board approval first.', 'Sample rule 12']])
    await pool.query('INSERT INTO house_rules (id,org_id,topic,title,body,source) VALUES ($1,$2,$3,$4,$5,$6)', [randomUUID(), 'hoa1', topic, title, body, source]);
  for (const [title, body] of [['Trash and recycling', 'Trash goes out Monday and Thursday. Recycling goes out Tuesday.'], ['Pool', 'Open 9 AM to 10 PM. No glass by the water.']])
    await pool.query('INSERT INTO info_pages (id,org_id,title,body) VALUES ($1,$2,$3,$4)', [randomUUID(), 'hoa1', title, body]);
  for (const [payee, purpose, cents, period, paid_by, on_sale] of [['Example Management Co.', 'Managing the community', 230000, 'month', 'dues', false], ['Example Management Co.', 'Bank draft fee', 195, 'month', 'owner', false], ['Green Lawn Service', 'Landscaping', 120000, 'month', 'dues', false], ['Example Insurance', 'Building insurance', null, 'year', 'dues', false], ['Example Management Co.', 'Transfer fee', 15000, 'once', 'owner', true]]) {
    const c = randomUUID();
    await pool.query('INSERT INTO costs (id,org_id,payee,purpose,amount_cents,period,paid_by,on_sale) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [c, 'hoa1', payee, purpose, cents, period, paid_by, on_sale]);
    await pool.query("INSERT INTO cost_changes (org_id,cost_id,change,payee,purpose,amount_cents,period,paid_by) VALUES ('hoa1',$1,'added',$2,$3,$4,$5,$6)", [c, payee, purpose, cents, period, paid_by]);
  }
  if (units >= 40) { // more companies, and prices that went up during the year, so the charts have something to show
    for (const [payee, purpose, cents] of [['Example Water Utility', 'Water and sewer', 185000], ['Example Waste Service', 'Trash pickup', 64000], ['Example Pool Service', 'Pool care', 42000], ['Example Pest Control', 'Pest control', 16000]]) {
      const c = randomUUID();
      await pool.query("INSERT INTO costs (id,org_id,payee,purpose,amount_cents,period,paid_by) VALUES ($1,'hoa1',$2,$3,$4,'month','dues')", [c, payee, purpose, cents]);
      await pool.query("INSERT INTO cost_changes (org_id,cost_id,change,payee,purpose,amount_cents,period,paid_by) VALUES ('hoa1',$1,'added',$2,$3,$4,'month','dues')", [c, payee, purpose, cents]);
    }
    const monthsAgo = n => new Date(new Date().getFullYear(), new Date().getMonth() - n, 10).toISOString();
    for (const [purpose, was, n] of [['Managing the community', 205000, 7], ['Water and sewer', 172000, 3]]) {
      const c = (await pool.query("SELECT * FROM costs WHERE org_id='hoa1' AND purpose=$1", [purpose])).rows[0];
      await pool.query('UPDATE cost_changes SET amount_cents=$1, created_at=$2 WHERE cost_id=$3', [was, monthsAgo(14), c.id]);
      await pool.query("INSERT INTO cost_changes (org_id,cost_id,change,payee,purpose,amount_cents,period,paid_by,created_at) VALUES ('hoa1',$1,'changed',$2,$3,$4,'month','dues',$5)", [c.id, c.payee, purpose, c.amount_cents, monthsAgo(n)]);
    }
  }
  if (units >= 40) { // three months of dues by square footage. The charges are posted when the server starts.
    const months = [2, 1, 0].map(n => { const d = new Date(); return new Date(Date.UTC(d.getFullYear(), d.getMonth() - n, 1)).toISOString().slice(0, 7); }), amounts = {};
    for (let n = 101; n < 101 + units; n++) { const sqft = [720, 850, 980, 1240][n % 4]; amounts[`lot${n}`] = Math.round(sqft * 38); await pool.query('UPDATE lots SET sqft=$1 WHERE id=$2', [sqft, `lot${n}`]); }
    await pool.query("INSERT INTO dues_schedules (org_id,starts,method,rate,amounts,created_at) VALUES ('hoa1',$1,'sqft',380000,$2,$3)", [months[0], JSON.stringify(amounts), new Date().toISOString()]);
    for (const [lot, cents] of Object.entries(amounts)) for (const [i, m] of months.entries()) if (!(lot === 'lot107' || (lot === 'lot118' && i))) // these two fell behind
      await pool.query("INSERT INTO ledger (id,org_id,lot_id,kind,amount_cents,on_date,due_on,method,created_at) VALUES ($1,'hoa1',$2,'payment',$3,$4,$4,'check',$5)", [`entry:${lot}:demo${i}`, lot, -cents, `${m}-01`, new Date().toISOString()]);
  }
  if (units >= 40) { // repairs at every stage: finished ones, one booked, and one with quotes to compare
    const at = n => new Date(Date.now() + n * 864e5).toISOString(), on = n => new Date(Date.now() + n * 864e5).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }), firms = new Map();
    for (const [name, trade, phone, until] of [['Example Plumbing', 'Plumbing', '555-0151', 200], ['Example Pipe and Drain', 'Plumbing', '555-0152', -20], ['Example Electric', 'Electrical', '555-0153', 90], ['Example Fence Co.', 'Fences and gates', '555-0154', 300]]) {
      firms.set(name, randomUUID());
      await pool.query("INSERT INTO contractors (id,org_id,name,trade,phone,insured_until) VALUES ($1,'hoa1',$2,$3,$4,$5)", [firms.get(name), name, trade, phone, on(until)]);
    }
    // Who lives where: most homes answered, a few are rented, and some still have to say.
    for (let n = 104; n < 101 + units; n++) if (n % 9) await pool.query('UPDATE lots SET occupancy=$1, occupancy_at=$2 WHERE id=$3', [n % 5 ? 'owner' : 'rented', at(-30), `lot${n}`]);
    for (let n = 105; n < 101 + units; n++) if (n % 9 && !(n % 5)) await pool.query("INSERT INTO occupants (id,lot_id,name,email,phone,starts,ends,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
      [randomUUID(), `lot${n}`, n === 105 ? 'Demo renter' : `Example renter ${n}`, n === 105 ? 'renter@example.com' : null, '555-0170', on(-200), n === 110 ? on(-5) : on(165), at(-30)]);
    await pool.query("INSERT INTO users (id,email,name) VALUES ('demo-neighbor','neighbor@example.com','Demo neighbor')");
    for (const [title, type, status, ago, jobs] of [
      ['Pool pump is leaking', 'Water leak', 'acknowledged', 3, [['Example Plumbing', 'Replace the pool pump seal', 48000, null, 'Can come this week. One year warranty.'], ['Example Pipe and Drain', 'Replace the whole pool pump', 129000, null, 'Two weeks for the part.']]],
      ['Gate will not close', 'Gates, fences and locks', 'scheduled', 6, [['Example Fence Co.', 'Rehang the front gate', 36000, { visit: 2, window: '9 to 11 AM' }]]],
      ['Walkway lights are out', 'Lighting', 'done', 20, [['Example Electric', 'Replace six walkway lights', 54000, { end: -9, cost: 54000 }]]],
      ['Water on the laundry floor', 'Water leak', 'done', 34, [['Example Plumbing', 'Fix the laundry room drain', 28000, { end: -25, cost: 34500, why: 'A second valve was broken' }]]]]) {
      const t = randomUUID();
      await pool.query("INSERT INTO tickets (id,org_id,title,category,status,user_id,requester_name,requester_contact,created_at,due_at,fix_by,done_at) VALUES ($1,'hoa1',$2,$3,$4,'demo-neighbor','Demo neighbor','neighbor@example.com',$5,$6,$7,$8)",
        [t, title, type, status, at(-ago), at(2 - ago), at(14 - ago), status === 'done' ? at(jobs[0][3].end) : null]);
      await pool.query("INSERT INTO events (ticket_id,type,detail) VALUES ($1,'created','via web')", [t]);
      for (const [firm, summary, cents, w, note] of jobs)
        await pool.query("INSERT INTO jobs (id,org_id,ticket_id,contractor_id,contractor,summary,amount_cents,note,created_by,created_at,approved_at,visit_on,visit_window,finished_on,final_cents,over_reason,fixed) VALUES ($1,'hoa1',$2,$3,$4,$5,$6,$7,'demo-neighbor',$8,$9,$10,$11,$12,$13,$14,$15)",
          [randomUUID(), t, firms.get(firm), firm, summary, cents, note ?? null, at(1 - ago), w ? at(2 - ago) : null, w?.visit ? on(w.visit) : null, w?.window ?? null, w?.end ? on(w.end) : null, w?.cost ?? null, w?.why ?? null, w?.end ? true : null]);
    }
  }
  if (units >= 40) for (const [lot, name, relation, phone, mail] of [['lot139', 'Alex Kim', 'Owner', '555-0142', null], ['lot140', 'Robin Vega', 'Owner', null, 'robin@example.com']])
    await pool.query('INSERT INTO people (id,lot_id,name,relation,phone,email,share_name,share_phone,share_email) VALUES ($1,$2,$3,$4,$5,$6,true,$7,$8)', [randomUUID(), lot, name, relation, phone, mail, !!phone, !!mail]);
}
