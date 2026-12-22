import { randomUUID } from 'node:crypto';
export async function seed(pool) {
  if ((await pool.query('SELECT id FROM orgs')).rows.length) return;
  await pool.query("INSERT INTO orgs (id,name,kind,sla_hours) VALUES ('hoa1','Demo HOA','hoa',48)");
  for (let n = 101; n <= 120; n++) await pool.query('INSERT INTO lots (id,org_id,address) VALUES ($1,$2,$3)', [`lot${n}`, 'hoa1', `Unit ${n}`]);
  const id = randomUUID();
  await pool.query('INSERT INTO meetings (id,org_id,title,quorum_steps) VALUES ($1,$2,$3,$4)', [id, 'hoa1', 'Annual Meeting', '[50,25]']);
  for (const t of ['Approve 2027 budget', 'Elect Jane Smith to the board']) await pool.query('INSERT INTO items (id,meeting_id,title) VALUES ($1,$2,$3)', [randomUUID(), id, t]);
}
