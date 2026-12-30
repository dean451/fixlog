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
  if (units >= 40) for (const [lot, name, relation, phone, mail] of [['lot139', 'Alex Kim', 'Owner', '555-0142', null], ['lot140', 'Robin Vega', 'Owner', null, 'robin@example.com']])
    await pool.query('INSERT INTO people (id,lot_id,name,relation,phone,email,share_name,share_phone,share_email) VALUES ($1,$2,$3,$4,$5,$6,true,$7,$8)', [randomUUID(), lot, name, relation, phone, mail, !!phone, !!mail]);
}
