// Writes a zip as it goes, so a large export never has to fit in memory or on disk first. Files are stored as they are:
// photos, videos and PDFs are already compressed. Offsets past 4 GB use the zip64 form, which every current system opens.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { crc32 } from 'node:zlib';

const MAX32 = 0xffffffff;
// Names come from people, so nothing in them may climb out of the folder the zip is opened in, or upset Windows.
export const safeName = (s) => String(s ?? '').replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 100).replace(/^\.+|[. ]+$/g, '') || 'file';

// entries: an async iterable of { name, text } or { name, path }. A stored file that is missing is reported by name in
// missing-files.txt, so nobody takes an incomplete copy for a full one.
export async function* zip(entries, now = new Date()) {
  const time = now.getHours() << 11 | now.getMinutes() << 5 | now.getSeconds() >> 1;
  const day = Math.max(0, now.getFullYear() - 1980) << 9 | now.getMonth() + 1 << 5 | now.getDate();
  const index = [], used = new Set(), missing = [];
  let at = 0;
  async function* add({ name, text, path }) {
    const dot = name.lastIndexOf('.'), cut = dot > name.lastIndexOf('/') ? dot : name.length;
    let unique = name;
    for (let n = 2; used.has(unique.toLowerCase()); n++) unique = `${name.slice(0, cut)} (${n})${name.slice(cut)}`;
    let crc = 0, size = 0, body;
    if (path) {
      if (!(await stat(path).catch(() => null))?.isFile()) { missing.push(name); return; }
      for await (const c of createReadStream(path)) { crc = crc32(c, crc); size += c.length; }
      if (size >= MAX32) { missing.push(`${name} (too large)`); return; }
    } else { body = Buffer.from(text); crc = crc32(body); size = body.length; }
    used.add(unique.toLowerCase());
    const file = Buffer.from(unique), head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x800, 6); // names are UTF-8
    head.writeUInt16LE(time, 10); head.writeUInt16LE(day, 12); head.writeUInt32LE(crc, 14); head.writeUInt32LE(size, 18); head.writeUInt32LE(size, 22); head.writeUInt16LE(file.length, 26);
    index.push({ file, crc, size, at });
    at += 30 + file.length + size;
    yield Buffer.concat([head, file]);
    if (body) { yield body; return; }
    let sent = 0;
    for await (const c of createReadStream(path)) { sent += c.length; yield c; }
    if (sent !== size) throw new Error(`${name} changed while it was being copied`);
  }
  for await (const e of entries) yield* add(e);
  if (missing.length) yield* add({ name: 'missing-files.txt', text: `These files are on record but could not be copied:\r\n\r\n${missing.join('\r\n')}\r\n` });
  const start = at;
  for (const { file, crc, size, at: from } of index) {
    const big = from >= MAX32, h = Buffer.alloc(46 + file.length + (big ? 12 : 0));
    h.writeUInt32LE(0x02014b50, 0); h.writeUInt16LE(big ? 45 : 20, 4); h.writeUInt16LE(big ? 45 : 20, 6); h.writeUInt16LE(0x800, 8);
    h.writeUInt16LE(time, 12); h.writeUInt16LE(day, 14); h.writeUInt32LE(crc, 16); h.writeUInt32LE(size, 20); h.writeUInt32LE(size, 24);
    h.writeUInt16LE(file.length, 28); h.writeUInt16LE(big ? 12 : 0, 30); h.writeUInt32LE(big ? MAX32 : from, 42);
    file.copy(h, 46);
    if (big) { h.writeUInt16LE(1, 46 + file.length); h.writeUInt16LE(8, 48 + file.length); h.writeBigUInt64LE(BigInt(from), 50 + file.length); }
    at += h.length;
    yield h;
  }
  const length = at - start;
  if (index.length >= 0xffff || start >= MAX32) {
    const z = Buffer.alloc(76);
    z.writeUInt32LE(0x06064b50, 0); z.writeBigUInt64LE(44n, 4); z.writeUInt16LE(45, 12); z.writeUInt16LE(45, 14);
    z.writeBigUInt64LE(BigInt(index.length), 24); z.writeBigUInt64LE(BigInt(index.length), 32); z.writeBigUInt64LE(BigInt(length), 40); z.writeBigUInt64LE(BigInt(start), 48);
    z.writeUInt32LE(0x07064b50, 56); z.writeBigUInt64LE(BigInt(at), 64); z.writeUInt32LE(1, 72);
    yield z;
  }
  const end = Buffer.alloc(22), count = Math.min(index.length, 0xffff);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10); end.writeUInt32LE(Math.min(length, MAX32), 12); end.writeUInt32LE(Math.min(start, MAX32), 16);
  yield end;
}
