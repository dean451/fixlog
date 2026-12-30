// npm run db        start the permanent database, creating it the first time
// npm run backup    save the database and uploaded files to backups/<date>
// npm run restore   put a backup back: npm run restore -- backups/<date>
// npm run google    turn on Google sign-in: npm run google -- <client id>, or off
// npm run test:pg   run the tests on real Postgres, in a database of their own
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, cpSync, existsSync, mkdirSync, readFileSync, openSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { openDatabase, StartupError } from '../src/db.js';

process.chdir(resolve(import.meta.dirname, '..'));
const [command, arg] = process.argv.slice(2);
const stop = (m) => { console.error(`\n${m}\n`); process.exit(1); };
const run = (args, opts = {}) => spawnSync('docker', args, { stdio: 'inherit', ...opts });
if (existsSync('.env')) process.loadEnvFile('.env'); // variables already set win over the file
const url = () => new URL(process.env.DATABASE_URL ?? stop('There is no permanent database yet. Run: npm run db'));
const dbName = () => url().pathname.slice(1);
const uploads = process.env.UPLOAD_DIR ?? './uploads';
const needDocker = () => { if (run(['info'], { stdio: 'ignore' }).status !== 0) stop("Docker isn't running. Open OrbStack or Docker Desktop, then try again."); };

function up() {
  needDocker();
  if (!existsSync('.env')) {
    // A new password would not open an existing database, so never invent one for it.
    if (run(['volume', 'inspect', 'fixlog_data'], { stdio: 'ignore' }).status === 0) stop('A Fixlog database already exists, but the .env file with its password is missing. Put that file back.');
    const secret = () => randomBytes(32).toString('hex'), password = secret();
    writeFileSync('.env', `# Private: the keys to your data. Never share or commit this file.\nPOSTGRES_PASSWORD=${password}\nDATABASE_URL=postgres://fixlog:${password}@127.0.0.1:5433/fixlog\nCOOKIE_SECRET=${secret()}\n`, { mode: 0o600, flag: 'wx' });
  }
  if (run(['compose', 'up', '-d', '--wait']).status !== 0) stop('The database did not start.');
  console.log('\nThe database is running. Start Fixlog with: npm start');
}
const stamp = () => new Date().toLocaleString('sv').replace(' ', '_').replaceAll(':', '-');
function backup(label) {
  needDocker();
  const dir = join('backups', stamp() + (label ?? '')), partial = `${dir}.partial`;
  mkdirSync(partial, { recursive: true, mode: 0o700 });
  const out = openSync(join(partial, 'database.dump'), 'w', 0o600);
  // The database first, then the files: a file added in between is only extra, never missing.
  const r = run(['compose', 'exec', '-T', 'db', 'pg_dump', '-U', 'fixlog', '-Fc', dbName()], { stdio: ['ignore', out, 'inherit'] });
  closeSync(out);
  if (r.status !== 0 || !statSync(join(partial, 'database.dump')).size) stop('The backup failed. Nothing was saved.');
  if (existsSync(uploads)) cpSync(uploads, join(partial, 'uploads'), { recursive: true, filter: (f) => resolve(f) !== resolve(uploads, 'demo') });
  renameSync(partial, dir); // only a finished backup gets its real name
  console.log(`Saved to ${dir}`);
  return dir;
}
async function restore() {
  const dump = arg && join(arg, 'database.dump');
  if (!dump || !existsSync(dump)) stop(`Say which backup, for example: npm run restore -- backups/${existsSync('backups') ? readdirSync('backups').filter(d => !d.endsWith('.partial')).sort().at(-1) ?? '<date>' : '<date>'}`);
  needDocker();
  // Holding the server's lock proves Fixlog is stopped, and keeps it from starting halfway through.
  const db = await openDatabase(url().href);
  console.log('Saving what is there now first.');
  backup('_before-restore');
  const file = openSync(dump, 'r');
  const r = run(['compose', 'exec', '-T', 'db', 'pg_restore', '-U', 'fixlog', '-d', dbName(), '--clean', '--if-exists', '--single-transaction', '--exit-on-error'], { stdio: [file, 'inherit', 'inherit'] });
  await db.close();
  if (r.status !== 0) stop('The restore failed, so nothing in the database was changed.');
  if (existsSync(join(arg, 'uploads'))) cpSync(join(arg, 'uploads'), uploads, { recursive: true });
  console.log(`Restored ${arg}.`);
}
async function test() {
  const admin = new pg.Client({ connectionString: url().href });
  await admin.connect();
  const name = `fixlog_${process.pid}_test`, target = url();
  target.pathname = `/${name}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const code = await new Promise(done => spawn(process.execPath, ['--test'], { stdio: 'inherit', env: { ...process.env, TEST_DATABASE_URL: target.href } }).on('close', done));
  await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
  await admin.end();
  process.exitCode = code;
}
async function google() {
  if (!existsSync('.env')) stop('Run this first: npm run db');
  const id = (arg ?? '').trim();
  if (id !== 'off' && !/^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(id)) stop('That is not a client ID. It ends in .apps.googleusercontent.com. (The client secret is not needed, so keep that to yourself.)\nExample: npm run google -- 1234567890-abc123.apps.googleusercontent.com');
  // New cookie secret: everyone is signed out, including anyone who got in through the test sign-in.
  const keep = readFileSync('.env', 'utf8').split('\n').filter(l => l.trim() && !/^(GOOGLE_CLIENT_ID|COOKIE_SECRET)=/.test(l));
  keep.push(`COOKIE_SECRET=${randomBytes(32).toString('hex')}`);
  if (id !== 'off') keep.push(`GOOGLE_CLIENT_ID=${id}`);
  writeFileSync('.env.new', keep.join('\n') + '\n', { mode: 0o600 });
  renameSync('.env.new', '.env');
  if (id === 'off') return console.log('Google sign-in is off. Restart Fixlog to use the test sign-in again.');
  console.log('Google sign-in is on. Restart Fixlog, then sign in.');
  const db = new pg.Client({ connectionString: url().href });
  try {
    await db.connect();
    const { rows } = await db.query('SELECT DISTINCT email FROM org_board ORDER BY email');
    if (rows.length) console.log(`\nBoard members must sign in with the Google account for one of these addresses:\n  ${rows.map(r => r.email).join('\n  ')}\nIf yours is not here, run "npm run google -- off", add it under Manage > Community, then turn Google on again.`);
  } catch { /* the database is off or still empty: nothing to list */ } finally { await db.end().catch(() => {}); }
}
const commands = { google, up, backup, restore, test };
try { await (commands[command] ?? (() => stop('Use up, backup, restore, google or test.')))(); }
catch (e) { if (e instanceof StartupError) stop(e.message); throw e; }
