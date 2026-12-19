// Storage, backed by the server API (PostgreSQL + PDF files on disk).
// Same interface the reader used with browser storage before.

const enc = encodeURIComponent;

/** Show a message when a save fails; set by main.js. */
let onSaveError = () => {};
export function setSaveErrorHandler(fn) { onSaveError = fn; }

async function api(path, { allow404 = false, ...opts } = {}) {
  const res = await fetch(`/api/${path}`, { credentials: 'same-origin', ...opts });
  if (res.status === 401) {
    // session expired or signed out elsewhere: back to the login screen
    window.location.reload();
    throw new Error('not signed in');
  }
  if (res.status === 404 && allow404) return null;
  if (!res.ok) {
    const msg = await res.json().then((d) => d.error, () => '');
    throw new Error(msg || `server error ${res.status}`);
  }
  return res;
}

const sendJson = (path, method, body, extra = {}) =>
  api(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), ...extra });

/** Writes report failures to the user; the promise still rejects for callers that await it. */
function write(promise) {
  promise.catch((err) => { if (err.message !== 'not signed in') onSaveError(err); });
  return promise;
}

const withCover = (b) => b && ({ ...b, cover: b.hasCover ? `/api/books/${enc(b.id)}/cover` : null });

/** The table of contents DeepSeek builds on the server (see lib/toc.js). */
export const toc = {
  get: async (id) => (await api(`books/${enc(id)}/toc`)).json(),
  start: async (id, body) => (await sendJson(`books/${enc(id)}/toc`, 'POST', body)).json(),
};

/** The address the reader opens a book's PDF from (PDF.js fetches the parts it needs). */
export const fileUrl = (id) => `/api/books/${enc(id)}/file`;

export const db = {
  async get(store, id) {
    if (store === 'books') {
      const r = await api(`books/${enc(id)}`, { allow404: true });
      return r && withCover(await r.json());
    }
    if (store === 'files') {
      const r = await api(`books/${enc(id)}/file`, { allow404: true });
      return r && { id, blob: await r.blob() };
    }
    if (store === 'textcache') {
      const r = await api(`books/${enc(id)}/text`, { allow404: true });
      return r && r.json();
    }
    throw new Error(`unknown store ${store}`);
  },

  async getAll(store) {
    if (store !== 'books') throw new Error(`unknown store ${store}`);
    return (await (await api('books')).json()).map(withCover);
  },

  put(store, v) {
    if (store === 'books') {
      // the cover is only sent when it's new image data (not the URL we got back)
      const { cover, hasCover, hasFile, textVersion, ...rest } = v;
      const body = typeof cover === 'string' && cover.startsWith('data:') ? { ...rest, cover } : rest;
      const text = JSON.stringify(body);
      // keepalive lets progress saves finish even while the tab is closing
      return write(api(`books/${enc(v.id)}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: text, keepalive: text.length < 60000,
      }));
    }
    if (store === 'files') {
      return write(api(`books/${enc(v.id)}/file`, { method: 'PUT', headers: { 'Content-Type': 'application/pdf' }, body: v.blob }));
    }
    if (store === 'textcache') return write(sendJson(`books/${enc(v.id)}/text`, 'PUT', { v: v.v, pages: v.pages, outline: v.outline }));
    if (store === 'highlights') return write(sendJson(`highlights/${enc(v.id)}`, 'PUT', v));
    throw new Error(`unknown store ${store}`);
  },

  delete(store, id) {
    if (store === 'highlights') return write(api(`highlights/${enc(id)}`, { method: 'DELETE' }));
    throw new Error(`unknown store ${store}`);
  },

  async byBook(bookId) {
    return (await api(`books/${enc(bookId)}/highlights`)).json();
  },

  deleteBook(id) {
    return write(api(`books/${enc(id)}`, { method: 'DELETE' }));
  },
};

export const saveSettingsRemote = (data) => write(sendJson('settings', 'PUT', data, { keepalive: true }));

export async function logout() {
  const res = await fetch('/api/logout', { method: 'POST' }).catch(() => null);
  const { redirect } = (await res?.json().catch(() => null)) || {};
  // with single sign-on, also sign out of the login server
  if (redirect) window.location.assign(redirect);
  else window.location.reload();
}

export async function hashFile(file) {
  // Identify a book by content so re-importing the same PDF keeps its highlights.
  if (!crypto?.subtle) return `${file.name}-${file.size}`.replace(/[^\w.-]/g, '_').slice(0, 100);
  const buf = await file.slice(0, 2 * 1024 * 1024).arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buf);
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 24)}-${file.size}`;
}
