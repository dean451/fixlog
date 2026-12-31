import { randomBytes, randomUUID } from 'node:crypto';
// Demo data. Every unit gets the same placeholder share; real shares come from the declaration, on the Units page.
// Two more board members in the demo, so approvals take more than one person. Nobody signs in as them.
export const DEMO_BOARD = ['lee@example.com', 'jo@example.com'];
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
    for (const [name, trade, phone, until] of [['Example Plumbing', 'Plumbing', '555-0151', 200], ['Example Pipe and Drain', 'Plumbing', '555-0152', -20], ['Example Electric', 'Electrical', '555-0153', 90], ['Example Fence Co.', 'Fences and gates', '555-0154', 300], ['Example Air and Heat', 'Heating and cooling', '555-0155', 160], ['Example Doors and Glass', 'Doors and windows', '555-0156', 240], ['Handy Neighbor Repairs', 'General repairs', '555-0157', null], ['Example Locksmith', 'Locks', '555-0158', 80], ['Example Siding and Paint', 'Siding and paint', '555-0159', 210], ['Hill Country Exteriors', 'Siding and paint', '555-0160', 330], ['Example Builders', 'General contractor', '555-0161', 120], ['Example Power Washing', 'Power washing', '555-0162', 60]]) {
      firms.set(name, randomUUID());
      await pool.query("INSERT INTO contractors (id,org_id,name,trade,phone,insured_until) VALUES ($1,'hoa1',$2,$3,$4,$5)", [firms.get(name), name, trade, phone, until === null ? null : on(until)]);
    }
    // Who lives where: most homes answered, a few are rented, and some still have to say.
    for (let n = 104; n < 101 + units; n++) if (n % 9) await pool.query('UPDATE lots SET occupancy=$1, occupancy_at=$2 WHERE id=$3', [n % 5 ? 'owner' : 'rented', at(-30), `lot${n}`]);
    for (let n = 105; n < 101 + units; n++) if (n % 9 && !(n % 5)) await pool.query("INSERT INTO occupants (id,lot_id,name,email,phone,starts,ends,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
      [randomUUID(), `lot${n}`, n === 105 ? 'Chris Bell' : `Example renter ${n}`, n === 105 ? 'renter@example.com' : null, '555-0170', on(-200), n === 110 ? on(-5) : on(165), at(-30)]);
    // The people a visitor can be. All of them are made up.
    for (const [id, mail, name] of [['demo-owner', 'owner@example.com', 'Maya Torres'], ['demo-board', 'board@example.com', 'Sam Rivera'], ['demo-renter', 'renter@example.com', 'Chris Bell'], ['demo-neighbor', 'neighbor@example.com', 'Pat Nguyen']])
      await pool.query('INSERT INTO users (id,email,name) VALUES ($1,$2,$3)', [id, mail, name]);
    for (const [lot, mail] of [['lot101', 'owner@example.com'], ['lot102', 'board@example.com'], ['lot118', 'neighbor@example.com']]) await pool.query('INSERT INTO lot_owners (lot_id,email) VALUES ($1,$2)', [lot, mail]);
    await pool.query("UPDATE lots SET occupancy='owner', occupancy_at=$1 WHERE id IN ('lot101','lot102','lot118')", [at(-30)]);
    for (const mail of DEMO_BOARD) await pool.query("INSERT INTO org_board (org_id,email) VALUES ('hoa1',$1)", [mail]);
    await pool.query("UPDATE orgs SET name='Cedar Bend Condos', repair_limit_cents=50000, about='A made-up community, so you can try everything. Nothing here is real, and it starts over when Fixlog restarts.' WHERE id='hoa1'");
    const NAMES = { 'demo-owner': ['Maya Torres', 'owner@example.com'], 'demo-renter': ['Chris Bell', 'renter@example.com'], 'demo-neighbor': ['Pat Nguyen', 'neighbor@example.com'], 'demo-board': ['Sam Rivera', 'board@example.com'] };
    const say = (t, who, body, n) => pool.query('INSERT INTO messages (ticket_id,user_id,body,created_at) VALUES ($1,$2,$3,$4)', [t, who, body, at(n)]);
    const happened = (t, type, detail, n) => pool.query('INSERT INTO events (ticket_id,type,detail,created_at) VALUES ($1,$2,$3,$4)', [t, type, detail, at(n)]);
    const requests = new Map();
    // ago: days since it was reported. jobs: [contractor, work, cents, how far it got, note, approved by].
    for (const { who = 'demo-neighbor', title, type, status, ago, lot = null, urgent = false, fix = 14, jobs = [], asked, talk = [], moved, renter, planned = false } of [
      { who: 'demo-owner', title: 'Water running down the wall in the Building 3 stairwell', type: 'Plumbing', status: 'scheduled', ago: 1, urgent: true,
        jobs: [['Example Plumbing', 'Fix the pipe in the Building 3 stairwell wall', 42000, { visit: 1, window: '8 to 10 AM' }]], talk: [['demo-board', 'We turned the water off to that wall and put up a wet floor sign. A plumber is coming tomorrow morning.', -.6]] },
      { who: 'demo-owner', title: 'Pool bathroom doors will not close or lock', type: 'Windows and doors', status: 'acknowledged', ago: 4,
        jobs: [['Example Doors and Glass', 'Replace both pool bathroom doors and locks', 118000, null, 'Can start Monday. Two year warranty.', ['lee@example.com']], ['Handy Neighbor Repairs', 'Rehang the old doors with new hinges', 64000, null, 'The frames are rusty, so this may not last.']],
        asked: { scope: 'Both pool bathroom doors are off their hinges and will not lock. Replace or repair the doors, hinges and locks.', place: 'Pool house, Building 1', to: ['Example Doors and Glass', 'Handy Neighbor Repairs'], wait: ['Example Locksmith'] } },
      { title: 'Siding on Building 4 is rotting by the stairs', type: 'Walls, siding and paint', status: 'acknowledged', ago: 12, fix: 75, moved: 'Too big for a quick fix. We are getting three prices first.',
        asked: { scope: 'About 60 feet of siding on the north face has soft, rotten boards. Replace the boards, seal and paint. Please check the framing behind it.', place: 'Building 4, north side', to: [], wait: ['Example Siding and Paint', 'Hill Country Exteriors', 'Example Builders'] } },
      { title: 'Fence around the dumpsters is falling over', type: 'Gates, fences and locks', status: 'scheduled', ago: 8, jobs: [['Example Fence Co.', 'Rebuild the fence around the dumpsters', 96000, { visit: 2, window: '9 to 11 AM' }]] },
      { who: 'demo-board', planned: true, title: 'Replace the front parking lot lights', type: 'Lighting', status: 'scheduled', ago: 16, fix: 60, jobs: [['Example Electric', 'Put in eight LED lights at the front lot', 184000, { visit: 6, window: '8 AM to 3 PM' }]] },
      { who: 'demo-renter', renter: 'Renter', title: 'Dog mess all over the path behind Building 3', type: 'Trash and cleaning', status: 'submitted', ago: .3 },
      { title: 'Drain is backing up outside Building 2', type: 'Drainage and standing water', status: 'done', ago: 9, urgent: true, jobs: [['Example Pipe and Drain', 'Clear the main drain by Building 2', 31500, { end: -9, cost: 31500 }]] },
      { title: 'Stone wall by the east gate is green and dirty', type: 'Walls, siding and paint', status: 'done', ago: 30, jobs: [['Example Power Washing', 'Power wash the stone on the east side', 68000, { end: -18, cost: 68000 }]] },
      { title: 'Walkway lights are out', type: 'Lighting', status: 'done', ago: 38, jobs: [['Example Electric', 'Replace six walkway lights', 54000, { end: -29, cost: 54000 }]] },
      { title: 'Attic AC line leaking above Unit 118', type: 'Heating and cooling', status: 'done', ago: 61, jobs: [['Example Air and Heat', 'Replace an attic AC drain line in Building 2', 39000, { end: -58, cost: 47500, why: 'Had to cut an access door into the attic first' }]] },
      { title: 'Water on the laundry floor', type: 'Water leak', status: 'done', ago: 84, jobs: [['Example Plumbing', 'Fix the laundry room drain', 28000, { end: -76, cost: 34500, why: 'A second valve was broken' }]] }]) {
      const t = randomUUID(), [name, mail] = NAMES[who], end = jobs[0]?.[3]?.end, at0 = -ago;
      await pool.query("INSERT INTO tickets (id,org_id,title,category,status,user_id,requester_name,requester_contact,created_at,due_at,fix_by,done_at,lot_id,urgent,from_resident,created_by_board) VALUES ($1,'hoa1',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)",
        [t, title, type, status, who, name, mail, at(at0), at(at0 + (urgent ? 1 / 24 : 2)), at(at0 + fix), status === 'done' ? at(end) : null, lot, urgent, renter ?? null, planned]);
      requests.set(title, t);
      await happened(t, 'created', 'via web', at0);
      if (moved) await happened(t, 'finish_date_moved', `${at(at0 + 14).slice(0, 10)} -> ${at(at0 + fix).slice(0, 10)}: ${moved}`, at0 + 1);
      for (const [from, body, n] of talk) await say(t, from, body, n);
      const made = new Map();
      for (const [firm, summary, cents, w, note, by = []] of jobs) {
        const id = randomUUID();
        made.set(firm, id);
        await pool.query("INSERT INTO jobs (id,org_id,ticket_id,contractor_id,contractor,summary,amount_cents,note,created_by,created_at,approved_at,visit_on,visit_window,finished_on,final_cents,over_reason,fixed) VALUES ($1,'hoa1',$2,$3,$4,$5,$6,$7,'contractor',$8,$9,$10,$11,$12,$13,$14,$15)",
          [id, t, firms.get(firm), firm, summary, cents, note ?? null, at(at0 * .8), w ? at(at0 * .7) : null, w?.visit ? on(w.visit) : null, w?.window ?? null, w?.end ? on(w.end) : null, w?.cost ?? null, w?.why ?? null, w?.end ? true : null]);
        for (const mail of by) await pool.query('INSERT INTO job_approvals (job_id,email,created_at) VALUES ($1,$2,$3)', [id, mail, at(-1)]);
        if (w) await happened(t, 'repair_approved', `${summary}, by ${firm}`, at0 * .7);
        if (w?.end) await happened(t, 'repair_finished', `${summary}, ${(w.cost / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' })}`, w.end);
      }
      if (asked) {
        const all = [...asked.to, ...asked.wait];
        await happened(t, 'bids_asked', `${all.length} contractors`, at0 * .9);
        for (const firm of all) await pool.query("INSERT INTO bids (id,org_id,ticket_id,contractor_id,contractor,token,scope,place,photos,due_on,created_at,opened_at,job_id) VALUES ($1,'hoa1',$2,$3,$4,$5,$6,$7,'[]',$8,$9,$10,$11)",
          [randomUUID(), t, firms.get(firm), firm, randomBytes(24).toString('base64url'), asked.scope, asked.place, on(5), at(at0 * .9), firm === asked.wait.at(-1) && all.length > 2 && asked.to.length === 0 ? null : at(at0 * .8), made.get(firm) ?? null]);
      }
    }
    // What the board has told everyone about. people: how many it affects. Each step: its day, its name, and whether it is done.
    for (const { id, title, body, place, ago, people, request, project = false, budget, from, target, steps = [], updates = [], fixed } of [
      { id: 'demo-siding', project: true, title: 'New siding for Building 4', body: 'The boards on the north side are soft and letting water in. We are replacing them before the framing goes too. The stairs stay open the whole time, and we will post here before any noisy work.', place: 'Building 4, north side', ago: 11, people: 11, request: ['Siding on Building 4 is rotting by the stairs'], budget: 48000, from: 'Reserves', target: 95,
        steps: [[-9, 'Look behind the boards to see how far the rot goes', true], [5, 'Get three prices'], [14, 'Owners talk about it at the annual meeting'], [35, 'Replace the boards on the stairs side'], [70, 'Replace the boards on the parking side'], [95, 'Seal and paint']],
        updates: [[-9, 'Good news: the framing is dry almost everywhere. Two short sections need new wood.'], [-3, 'Three contractors have been asked for a price. They have until next week.']] },
      { id: 'demo-lights', project: true, title: 'Brighter lights in the parking lots', body: 'The old lights keep failing, and people have told us they do not feel safe walking in at night. LED lights last longer and cost less to run.', place: 'Front lot, back lot and walkways', ago: 40, people: 9, request: ['Walkway lights are out', 'Replace the front parking lot lights'], budget: 6500, from: 'Dues', target: 45,
        steps: [[-29, 'Walkway lights', true], [6, 'Front parking lot'], [40, 'Back parking lot']], updates: [[-29, 'The walkways are done. The front lot is next.']] },
      { id: 'demo-pool', title: 'Pool bathroom doors will not close or lock', body: 'Both doors are off their hinges. Please use the bathroom in the clubhouse for now.', place: 'Pool house', ago: 4, people: 7, request: ['Pool bathroom doors will not close or lock'], updates: [[-2, 'We have two prices so far, and one more on the way.']] },
      { id: 'demo-fence', title: 'Fence around the dumpsters is falling over', body: 'Please keep children and cars away from it until it is rebuilt.', place: 'Behind Building 2', ago: 7, people: 5, request: ['Fence around the dumpsters is falling over'] },
      { id: 'demo-dogs', title: 'Dog mess on the paths', body: 'We are adding two more bag stations. Please pick up after your dog.', place: 'Behind Buildings 3 and 4', ago: 20, people: 6 },
      { id: 'demo-drain', title: 'Drain backing up outside Building 2', body: 'The main drain was blocked by roots. It has been cleared.', place: 'Building 2', ago: 9, people: 4, request: ['Drain is backing up outside Building 2'], fixed: -9 }]) {
      await pool.query("INSERT INTO problems (id,org_id,title,body,place,project,budget_cents,paid_from,target_on,created_by,created_at,closed_at) VALUES ($1,'hoa1',$2,$3,$4,$5,$6,$7,$8,'demo-board',$9,$10)",
        [id, title, body, place, project, budget ? budget * 100 : null, from ?? null, target ? on(target) : null, at(-ago), fixed ? at(fixed) : null]);
      for (const r of request ?? []) await pool.query('UPDATE tickets SET problem_id=$1 WHERE id=$2', [id, requests.get(r)]);
      for (let n = 0; n < people - (request?.length ? 1 : 0); n++) await pool.query('INSERT INTO problem_people (problem_id,email,created_at) VALUES ($1,$2,$3)', [id, `neighbor${n + 1}@example.com`, at(-ago + n / 8)]);
      for (const [n, [when, words, done]] of steps.entries()) await pool.query('INSERT INTO problem_steps (id,problem_id,pos,title,due_on,done_on) VALUES ($1,$2,$3,$4,$5,$6)', [randomUUID(), id, n, words, on(when), done ? on(when) : null]);
      for (const [n, words] of updates) await pool.query('INSERT INTO problem_updates (id,problem_id,body,created_at) VALUES ($1,$2,$3,$4)', [randomUUID(), id, words, at(n)]);
    }
    for (const [lot, title, body, ago, end] of [['lot110', 'Mattress left beside the dumpster', 'Please have it hauled away. Bulky items go out only on pickup day.', 5, null], ['lot125', 'Dog off its leash by the pool', 'Please keep your dog on a leash in shared areas.', 40, -33]]) {
      const id = randomUUID();
      await pool.query("INSERT INTO tickets (id,org_id,kind,title,description,status,outcome,requester_name,due_at,user_id,lot_id,category,created_at) VALUES ($1,'hoa1','violation',$2,$3,$4,$5,'The board',$6,'demo-board',$7,'Rules',$8)", [id, title, body, end ? 'done' : 'acknowledged', end ? 'fixed' : null, at(14 - ago), lot, at(-ago)]);
      await happened(id, 'violation_opened', `fix by ${at(14 - ago).slice(0, 10)}`, -ago);
    }
  }
  if (units >= 40) for (const [lot, name, relation, phone, mail] of [['lot139', 'Alex Kim', 'Owner', '555-0142', null], ['lot140', 'Robin Vega', 'Owner', null, 'robin@example.com']])
    await pool.query('INSERT INTO people (id,lot_id,name,relation,phone,email,share_name,share_phone,share_email) VALUES ($1,$2,$3,$4,$5,$6,true,$7,$8)', [randomUUID(), lot, name, relation, phone, mail, !!phone, !!mail]);
}
