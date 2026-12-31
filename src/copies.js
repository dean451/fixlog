// The demo gives every visitor a community of their own, so nobody ever sees what a stranger typed, and nothing anyone does
// lasts. A copy is a whole Fixlog with its own data in memory, found by a cookie, and it is thrown away when it is not used.
// Someone without a copy is shown the first page by the lobby, which holds no one's data and accepts nothing.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { mkdir, rm } from 'node:fs/promises';

const MB = 1024 * 1024, COOKIE = 'fixlog_demo';
export const MAX_DEMO_FILE = 10 * MB;

// make({ secret, uploadDir }) builds one Fixlog, with sample data. dir holds the uploads and must be empty.
export async function demoCopies({ make, dir, max = 100, idle = 60 * 60e3, spares = 3, secure = false, log = console, maxWrites = 2000, maxUploads = 60 * MB, now = () => Date.now() }) {
  const copies = new Map(), ready = [];
  // Its own secret, so a sign-in from one copy means nothing in another.
  const makeOne = async () => { const id = randomBytes(24).toString('base64url'), uploadDir = join(dir, id); await mkdir(uploadDir, { recursive: true }); const app = await make({ secret: randomBytes(32).toString('hex'), uploadDir }); await app.ready(); return { id, app, uploadDir, made: now(), used: now(), writes: 0, uploaded: 0, busy: 0 }; };
  // One at a time, first come first served: made side by side, a crowd would all wait for the slowest.
  let tail = Promise.resolve();
  const fresh = () => { const next = tail.then(makeOne); tail = next.catch(() => {}); return next; };
  const discard = async (c) => { copies.delete(c.id); await c.app.close().catch(() => {}); await rm(c.uploadDir, { recursive: true, force: true }); };

  const lobby = await fresh();
  // A few are made ahead, one at a time, so a visitor doesn't wait. The sample dates are relative, so an old spare is replaced.
  let filling = null, closed = false;
  const fill = () => filling ??= (async () => { while (!closed && !waiting && ready.length < spares && copies.size + ready.length < max) ready.push(await fresh()); })().catch(e => log.error(e)).finally(() => { filling = null; });
  let starting = 0, waiting = 0;
  async function start() {
    if (copies.size + starting >= max) {
      const [oldest] = [...copies.values()].filter(c => !c.busy && now() - c.used > 10 * 60e3).sort((a, b) => a.used - b.used);
      if (!oldest) return null;
      await discard(oldest);
    }
    starting++;
    try {
      let c = ready.shift();
      while (c && now() - c.made > 6 * 36e5) { await discard(c); c = ready.shift(); }
      if (!c) { waiting++; try { c = await fresh(); } finally { waiting--; } } // spares can wait until nobody else is
      c.used = now();
      copies.set(c.id, c);
      return c;
    } finally { starting--; if (!closed) setImmediate(fill); }
  }
  async function sweep() { for (const c of [...copies.values()]) if (!c.busy && now() - c.used > idle) await discard(c); }

  const cookieOf = (req) => (req.headers.cookie ?? '').split(';').map(x => x.trim()).find(x => x.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  const send = (res, code, body, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers }); res.end(JSON.stringify(body)); };
  const given = (c) => ({ 'set-cookie': `${COOKIE}=${c.id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${secure ? '; Secure' : ''}` });

  async function handle(req, res) {
    const path = req.url.split('?')[0], had = cookieOf(req), c = copies.get(had), reading = ['GET', 'HEAD'].includes(req.method);
    if (path === '/config' && reading) {
      if (c) c.used = now();
      const config = (await (c ?? lobby).app.inject('/config')).json();
      return send(res, 200, { ...config, ...(c ? {} : { bid: null }), copies: true, copy: !!c, cleared: !!had && !c });
    }
    if (req.method === 'POST' && ['/demo/start', '/demo/reset'].includes(path)) {
      req.resume();
      if (c && path === '/demo/start') return send(res, 200, { ok: true }, given(c));
      if (c) await discard(c);
      const mine = await start();
      return mine ? send(res, 201, { ok: true }, given(mine)) : send(res, 503, { error: 'The demo is full right now. Please try again in a few minutes.' });
    }
    if (!c) {
      if (reading) return lobby.app.routing(req, res);
      return send(res, 401, { error: 'Your copy of the demo was cleared. You can start a new one.' }, { connection: 'close' });
    }
    c.used = now();
    if (!reading) {
      const size = Number(req.headers['content-length'] ?? 0);
      if (++c.writes > maxWrites) return send(res, 429, { error: 'That is a lot for one demo. Press Start over to go on.' }, { connection: 'close' });
      if (req.headers['transfer-encoding']) return send(res, 411, { error: 'the size of the request is missing' }, { connection: 'close' });
      if ((c.uploaded += size) > maxUploads) return send(res, 413, { error: 'The demo has room for only a few photos. Press Start over to go on.' }, { connection: 'close' });
    }
    c.busy++;
    res.once('close', () => { c.busy--; });
    c.app.routing(req, res);
  }
  const server = createServer((req, res) => handle(req, res).catch(e => { log.error(e); if (!res.headersSent) send(res, 500, { error: 'something went wrong' }); else res.destroy(); }));
  fill();
  const timer = setInterval(() => sweep().catch(e => log.error(e)), 60e3);
  timer.unref();
  return {
    server, sweep, size: () => copies.size,
    each: async (fn) => { for (const c of [...copies.values()]) if (copies.has(c.id)) await fn(c.app); }, // for work done on a clock
    close: async () => { closed = true; clearInterval(timer); server.closeAllConnections?.(); server.close(); await filling; for (const c of [lobby, ...ready.splice(0), ...copies.values()]) await discard(c); },
  };
}
