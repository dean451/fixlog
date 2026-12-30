// npm run update: gets the latest code, then restarts Fixlog. If anything fails before the restart, the Fixlog that is
// already running is left alone.
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const read = (cmd, ...args) => execFileSync(cmd, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: root, stdio: 'inherit' });
// npm is a script on Windows, so it is run through node rather than by name.
const npm = process.env.npm_execpath ? [process.execPath, process.env.npm_execpath] : ['npm'];
const stop = (message) => { console.error(`\n${message}\n`); process.exit(1); };

const branch = read('git', 'rev-parse', '--abbrev-ref', 'HEAD');
if (branch !== 'main') stop(`This folder is on "${branch}", not main. To switch, run: git checkout main`);
if (read('git', 'status', '--porcelain', '--untracked-files=no')) stop('Some of Fixlog\'s files were changed on this computer, so nothing was updated. To see which, run: git status');
const before = read('git', 'rev-parse', 'HEAD');
try { run('git', 'pull', '--ff-only', 'origin', 'main'); } catch { stop('Could not get the latest code. Fixlog was not restarted.'); }
try { run(...npm, 'install', '--no-audit', '--no-fund'); } catch { stop('Could not install what the new code needs. Fixlog was not restarted.'); }
const news = read('git', 'log', '--format=- %s', `${before}..HEAD`);
console.log(news ? `\nNew:\n${news}` : '\nAlready up to date.');

// Only this folder's own server, never the demo or some other program.
const folderOf = (pid) => { try { return read('lsof', '-a', '-p', pid, '-d', 'cwd', '-Fn').split('\n').find(l => l.startsWith('n'))?.slice(1); } catch { return null; } };
// Windows has neither ps nor lsof, so there the server's own note of its number is used, if it is still a node program.
function onWindows() {
  try {
    const pid = readFileSync(new URL('../.fixlog.pid', import.meta.url), 'utf8').trim();
    return /^\d+$/.test(pid) && /^"node\.exe"/i.test(read('tasklist', '/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH')) ? [pid] : [];
  } catch { return []; }
}
const running = process.platform === 'win32' ? onWindows() : read('ps', '-axo', 'pid=,command=').split('\n').map(l => l.trim().match(/^(\d+)\s+(.*)$/)).filter(Boolean)
  .filter(([, , command]) => /^\S*node\s.*\bsrc\/server\.js$/.test(command)).map(m => m[1]).filter(pid => folderOf(pid) === root);
const alive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
for (const pid of running) {
  console.log('Stopping the Fixlog that was running.');
  try { process.kill(Number(pid)); } catch { /* it stopped by itself */ }
  for (let n = 0; alive(pid) && n < 50; n++) await new Promise(r => setTimeout(r, 200));
  if (alive(pid)) stop('The old Fixlog did not stop. Press Ctrl+C in its terminal, then run: npm start');
}
if (running.length) await new Promise(r => setTimeout(r, 500)); // time for the database to notice it is gone
console.log('Starting Fixlog. Press Ctrl+C to stop it.');
const server = spawn(npm[0], [...npm.slice(1), 'start'], { cwd: root, stdio: 'inherit' });
process.on('SIGINT', () => {}); // Ctrl+C reaches the server too, so wait for it to finish
process.on('SIGTERM', () => server.kill());
server.on('exit', code => process.exit(code ?? 0));
