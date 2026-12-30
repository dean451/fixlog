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
