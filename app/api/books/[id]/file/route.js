import fs from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { json, withAuth, paramId, badId, notFound } from '../../../../../lib/api.js';
import { books, pdfPath } from '../../../../../lib/db.js';

const MAX_BYTES = (Number(process.env.MAX_UPLOAD_MB) || 500) * 1024 * 1024;

// download the PDF, whole or in parts: the reader asks only for the bytes the page
// on screen needs (HTTP Range), so a book opens without waiting for the whole file
export const GET = withAuth(async (req, ctx) => {
  const id = await paramId(ctx);
  if (!id) return badId();
  const file = pdfPath(id);
  let stat;
  try { stat = fs.statSync(file); } catch { return notFound(); }
  const headers = {
    'Content-Type': 'application/pdf',
    'Accept-Ranges': 'bytes',
    // the id is derived from the file's content, so the file never changes; the ETag
    // lets the browser cache the parts it fetched and put them together
    'Cache-Control': 'private, max-age=31536000, immutable',
    ETag: `"${id}"`,
  };

  // one range only ("bytes=0-65535", "bytes=1000-", "bytes=-500"); anything else gets the whole file
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') || '');
  if (m && (m[1] || m[2])) {
    let start, end;
    if (m[1]) { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1; }
    else { start = Math.max(0, stat.size - Number(m[2])); end = stat.size - 1; } // the last N bytes
    if (start >= stat.size || start > end) {
      return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${stat.size}` } });
    }
    return new Response(Readable.toWeb(fs.createReadStream(file, { start, end })), {
      status: 206,
      headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': String(end - start + 1) },
    });
  }
  return new Response(Readable.toWeb(fs.createReadStream(file)), {
    headers: { ...headers, 'Content-Length': String(stat.size) },
  });
});

// upload the PDF (raw body). The book's details must be saved first.
export const PUT = withAuth(async (req, ctx) => {
  const id = await paramId(ctx);
  if (!id) return badId();
  if (!(await books.get(id))) return notFound();
  if (Number(req.headers.get('content-length') || 0) > MAX_BYTES) return json({ error: 'file too large' }, 413);
  if (!req.body) return json({ error: 'empty body' }, 400);

  const final = pdfPath(id);
  const tmp = `${final}.${process.pid}.${Date.now()}.part`;
  let size = 0;
  const limit = new Transform({
    transform(chunk, _enc, cb) {
      size += chunk.length;
      cb(size > MAX_BYTES ? new Error('too large') : null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(req.body), limit, fs.createWriteStream(tmp));
    const head = Buffer.alloc(5);
    const fd = fs.openSync(tmp, 'r');
    fs.readSync(fd, head, 0, 5, 0);
    fs.closeSync(fd);
    if (head.toString('latin1') !== '%PDF-') throw new Error('not a PDF');
    fs.renameSync(tmp, final);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    if (err.message === 'too large') return json({ error: 'file too large' }, 413);
    if (err.message === 'not a PDF') return json({ error: 'not a PDF file' }, 400);
    throw err;
  }
  await books.setHasFile(id);
  return json({ ok: true, size });
});
