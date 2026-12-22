import { randomUUID } from 'node:crypto';
// Demo data. Every unit gets the same placeholder share; real shares come from the declaration, on the Units page.
export async function seed(pool, units = 20) {
  if ((await pool.query('SELECT id FROM orgs')).rows.length) return;
  await pool.query("INSERT INTO orgs (id,name,kind,sla_hours,quorum_strict,proxies_before_start,require_current) VALUES ('hoa1','Demo HOA','hoa',48,true,true,true)");
  for (let n = 101; n < 101 + units; n++) await pool.query('INSERT INTO lots (id,org_id,address,weight) VALUES ($1,$2,$3,$4)', [`lot${n}`, 'hoa1', `Unit ${n}`, Math.round(1e8 / units)]);
  const id = randomUUID(), starts = new Date(Date.now() + 14 * 864e5);
  starts.setHours(19, 0, 0, 0);
  await pool.query('INSERT INTO meetings (id,org_id,title,quorum_steps,starts_at) VALUES ($1,$2,$3,$4,$5)', [id, 'hoa1', 'Annual Meeting', '[50,25]', starts.toISOString()]);
  for (const [n, t] of ['Approve 2027 budget', 'Elect Jane Smith to the board'].entries()) {
    const item = randomUUID();
    await pool.query('INSERT INTO items (id,meeting_id,title,ord,root_id) VALUES ($1,$2,$3,$4,$5)', [item, id, t, n, item]);
  }
}
