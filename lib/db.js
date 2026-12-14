// PostgreSQL access. Used by the custom server (server.mjs) and the API routes.
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { config } from './config.js';

// BIGINT columns hold millisecond timestamps; return them as JS numbers, not strings
pg.types.setTypeParser(20, (v) => Number(v));

const g = globalThis;
export const pool = (g.__bookreaderPool ||= new pg.Pool({ connectionString: config.databaseUrl, max: 10 }));
export const q = (text, params) => pool.query(text, params);

/* PostgreSQL can't store the NUL character (U+0000) in text or JSON, and some PDFs have
   it in their text. It is dropped from names and highlights; in a book's text it becomes
   a zero-width space, also invisible, so the bold/italic and link positions still fit. */
const NUL = /\u0000/g;
const noNul = (s) => (typeof s === 'string' ? s.replace(NUL, '') : s);
const jsonNoNul = (v) => JSON.stringify(v, (_k, x) => (typeof x === 'string' ? x.replace(NUL, '\u200b') : x));

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS books (
    id               TEXT PRIMARY KEY,
    name             TEXT NOT NULL,
    file_name        TEXT,
    size             BIGINT,
    page_count       INTEGER,
    cover            TEXT,                    -- small JPEG data: URL
    has_file         BOOLEAN NOT NULL DEFAULT false,
    added_at         BIGINT NOT NULL,
    last_opened_at   BIGINT,
    last_page        INTEGER NOT NULL DEFAULT 1,
    last_anchor_page INTEGER,
    last_offset      DOUBLE PRECISION NOT NULL DEFAULT 0,
    last_read_at     BIGINT
  );

  CREATE TABLE IF NOT EXISTS highlights (
    id         TEXT PRIMARY KEY,
    book_id    TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    page       INTEGER NOT NULL,
    para       INTEGER NOT NULL,
    start_ch   INTEGER NOT NULL,
    end_ch     INTEGER NOT NULL,
    text       TEXT NOT NULL,
    color      TEXT NOT NULL,
    grp        TEXT,
    created_at BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS highlights_book ON highlights(book_id);

  CREATE TABLE IF NOT EXISTS text_cache (
    book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    pages   JSONB NOT NULL
  );

  CREATE TABLE IF NOT EXISTS book_toc (
    book_id    TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
    status     TEXT NOT NULL,                 -- ready | failed
    items      JSONB,                         -- [{ title, page, level }]
    model      TEXT,
    error      TEXT,
    attempts   INTEGER,                       -- times DeepSeek was asked (NULL: before this was counted)
    updated_at BIGINT NOT NULL
  );
  ALTER TABLE book_toc ADD COLUMN IF NOT EXISTS attempts INTEGER;

  CREATE TABLE IF NOT EXISTS settings (
    id   INTEGER PRIMARY KEY CHECK (id = 1),
    data JSONB NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,               -- sha256 of the cookie value
    ip         TEXT,
    user_agent TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL
  );

  CREATE TABLE IF NOT EXISTS failed_logins (
    ip      TEXT PRIMARY KEY,
    count   INTEGER NOT NULL,
    last_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS banned_ips (
    ip         TEXT PRIMARY KEY,
    banned_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    attempts   INTEGER NOT NULL,
    user_agent TEXT
  );
`;

export async function migrate() {
  await q(SCHEMA);
  fs.mkdirSync(path.join(config.dataDir, 'books'), { recursive: true });
}

/* ---------------- files ---------------- */

export const ID_RE = /^[A-Za-z0-9_.-]{1,100}$/;
export const pdfPath = (id) => path.join(config.dataDir, 'books', `${id}.pdf`);

/* ---------------- books ---------------- */

const toBook = (r) => r && ({
  id: r.id,
  name: r.name,
  fileName: r.file_name,
  size: r.size,
  pageCount: r.page_count,
  hasCover: r.has_cover ?? !!r.cover,
  hasFile: r.has_file,
  addedAt: r.added_at,
  lastOpenedAt: r.last_opened_at,
  lastPage: r.last_page,
  lastAnchorPage: r.last_anchor_page,
  lastOffset: r.last_offset,
  lastReadAt: r.last_read_at,
  // which version of the text extraction is saved (null: none), so the reader knows at
  // once whether it must read every page of the PDF or only the ones it shows
  textVersion: r.text_version ?? null,
});

const BOOK_COLS = `id, name, file_name, size, page_count, cover IS NOT NULL AS has_cover, has_file, added_at,
  last_opened_at, last_page, last_anchor_page, last_offset, last_read_at,
  (SELECT version FROM text_cache t WHERE t.book_id = books.id) AS text_version`;

const num = (v) => {
  const n = Number(v);
  return v === null || v === undefined || v === '' || !Number.isFinite(n) ? null : n;
};

export const books = {
  async list() {
    const { rows } = await q(`SELECT ${BOOK_COLS} FROM books ORDER BY COALESCE(last_opened_at, added_at) DESC`);
    return rows.map(toBook);
  },
  async get(id) {
    const { rows } = await q(`SELECT ${BOOK_COLS} FROM books WHERE id = $1`, [id]);
    return toBook(rows[0]) || null;
  },
  async cover(id) {
    const { rows } = await q('SELECT cover FROM books WHERE id = $1', [id]);
    return rows[0]?.cover || null;
  },
  async upsert(id, b) {
    const cover = typeof b.cover === 'string' && b.cover.startsWith('data:image/') && b.cover.length < 400_000 ? b.cover : null;
    await q(`
      INSERT INTO books (id, name, file_name, size, page_count, cover, added_at, last_opened_at,
                         last_page, last_anchor_page, last_offset, last_read_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      ON CONFLICT (id) DO UPDATE SET
        name             = EXCLUDED.name,
        file_name        = COALESCE(EXCLUDED.file_name, books.file_name),
        size             = COALESCE(EXCLUDED.size, books.size),
        page_count       = COALESCE(EXCLUDED.page_count, books.page_count),
        cover            = COALESCE(EXCLUDED.cover, books.cover),
        last_opened_at   = COALESCE(EXCLUDED.last_opened_at, books.last_opened_at),
        last_page        = EXCLUDED.last_page,
        last_anchor_page = EXCLUDED.last_anchor_page,
        last_offset      = EXCLUDED.last_offset,
        last_read_at     = COALESCE(EXCLUDED.last_read_at, books.last_read_at)`,
    [
      id, noNul(String(b.name || 'Untitled')).slice(0, 500), noNul(b.fileName) ?? null, num(b.size), num(b.pageCount), cover,
      num(b.addedAt) ?? Date.now(), num(b.lastOpenedAt), num(b.lastPage) ?? 1, num(b.lastAnchorPage),
      num(b.lastOffset) ?? 0, num(b.lastReadAt),
    ]);
    return this.get(id);
  },
  setHasFile: (id) => q('UPDATE books SET has_file = true WHERE id = $1', [id]),
  async remove(id) {
    await q('DELETE FROM books WHERE id = $1', [id]); // highlights + text cache cascade
    fs.rmSync(pdfPath(id), { force: true });
  },
};

/* ---------------- highlights ---------------- */

const toHl = (r) => ({
  id: r.id, bookId: r.book_id, page: r.page, para: r.para, start: r.start_ch, end: r.end_ch,
  text: r.text, color: r.color, group: r.grp, createdAt: r.created_at,
});

export const highlights = {
  async byBook(bookId) {
    const { rows } = await q('SELECT * FROM highlights WHERE book_id = $1 ORDER BY page, para, start_ch', [bookId]);
    return rows.map(toHl);
  },
  put: (h) => q(`
    INSERT INTO highlights (id, book_id, page, para, start_ch, end_ch, text, color, grp, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
    ON CONFLICT (id) DO UPDATE SET color = EXCLUDED.color, text = EXCLUDED.text,
      start_ch = EXCLUDED.start_ch, end_ch = EXCLUDED.end_ch, grp = EXCLUDED.grp`,
  [h.id, h.bookId, h.page, h.para, h.start, h.end, noNul(String(h.text)).slice(0, 20000), h.color, h.group ?? null, num(h.createdAt) ?? Date.now()]),
  remove: (id) => q('DELETE FROM highlights WHERE id = $1', [id]),
};

/* ---------------- extracted text cache ---------------- */

export const textCache = {
  async get(bookId) {
    const { rows } = await q('SELECT version, pages FROM text_cache WHERE book_id = $1', [bookId]);
    return rows[0] ? { id: bookId, v: rows[0].version, pages: rows[0].pages } : null;
  },
  put: (bookId, v, pages) => q(`
    INSERT INTO text_cache (book_id, version, pages) VALUES ($1, $2, $3)
    ON CONFLICT (book_id) DO UPDATE SET version = EXCLUDED.version, pages = EXCLUDED.pages`,
  [bookId, v, jsonNoNul(pages)]),
};

/* ---------------- table of contents (built by DeepSeek) ---------------- */

export const bookToc = {
  async get(bookId) {
    const { rows } = await q('SELECT status, items, model, error, attempts, updated_at FROM book_toc WHERE book_id = $1', [bookId]);
    const r = rows[0];
    return r ? { status: r.status, items: r.items, model: r.model, error: r.error, attempts: r.attempts, updatedAt: r.updated_at } : null;
  },
  put: (bookId, { status, items = null, model = null, error = null, attempts = null }) => q(`
    INSERT INTO book_toc (book_id, status, items, model, error, attempts, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (book_id) DO UPDATE SET status = EXCLUDED.status, items = EXCLUDED.items,
      model = EXCLUDED.model, error = EXCLUDED.error, attempts = EXCLUDED.attempts, updated_at = EXCLUDED.updated_at`,
  [bookId, status, items && jsonNoNul(items), model, error && String(error).slice(0, 500), attempts, Date.now()]),
};

/* ---------------- settings ---------------- */

export const settings = {
  async get() {
    const { rows } = await q('SELECT data FROM settings WHERE id = 1');
    return rows[0]?.data || null;
  },
  put: (data) => q('INSERT INTO settings (id, data) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data', [JSON.stringify(data)]),
};
