import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Script } from 'node:vm';

test('the scripts in the page have no syntax errors', async () => {
  const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
  const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  assert.ok(scripts.length > 0);
  for (const s of scripts) assert.doesNotThrow(() => new Script(s)); // read, never run
});

test('every page in the menu has an icon', async () => {
  const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
  const part = (name) => html.match(new RegExp(`const ${name}=\\{[\\s\\S]*?\\};`))[0];
  const { SECTIONS, ICONS } = new Script(`${part('SECTIONS')}${part('ICONS')}({ SECTIONS, ICONS })`).runInNewContext();
  const pages = Object.values(SECTIONS).flatMap(([, links]) => links.map(([page]) => page));
  assert.ok(pages.length > 10);
  assert.deepEqual(pages.filter(p => !ICONS[p]), []);
});

test('a server with sample data always says it is a demo, even one set up for the internet', async () => {
  const { spawn } = await import('node:child_process');
  const { mkdtemp } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const { createServer } = await import('node:net');
  const port = await new Promise(ok => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });
  const child = spawn(process.execPath, ['src/server.js', '--demo'], { cwd: new URL('..', import.meta.url), stdio: 'ignore', env: { ...process.env, NODE_ENV: 'production', PORT: String(port), HOST: '127.0.0.1', UPLOAD_DIR: await mkdtemp(join(tmpdir(), 'd-')) } });
  try {
    let config;
    for (let n = 0; n < 100 && !config; n++) { await new Promise(ok => setTimeout(ok, 100)); config = await fetch(`http://127.0.0.1:${port}/config`).then(r => r.json()).catch(() => undefined); }
    assert.equal(config?.demo, true);
    assert.deepEqual([config.copies, config.copy, config.bid], [true, false, null]); // everyone starts without a copy, in a lobby that shows nothing
  } finally { child.kill(); }
});
