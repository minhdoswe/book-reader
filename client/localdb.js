// Read-only access to the books that older versions of the app kept in the
// browser (IndexedDB). Used once, to move them to the server.

const DB_NAME = 'bookreader';

async function exists() {
  if (!('indexedDB' in window)) return false;
  if (!indexedDB.databases) return true; // can't tell; opening will just create an empty one
  return (await indexedDB.databases()).some((d) => d.name === DB_NAME);
}

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME);
    req.onupgradeneeded = () => {
      // didn't exist: abort so we don't leave an empty database behind
      req.transaction.abort();
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const wrap = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

export async function openLocal() {
  if (!(await exists())) return null;
  let idb;
  try { idb = await open(); } catch { return null; }
  const names = [...idb.objectStoreNames];
  if (!names.includes('books')) { idb.close(); return null; }
  const store = (name) => idb.transaction(name, 'readonly').objectStore(name);
  return {
    getAll: (name) => (names.includes(name) ? wrap(store(name).getAll()) : Promise.resolve([])),
    get: (name, id) => (names.includes(name) ? wrap(store(name).get(id)) : Promise.resolve(undefined)),
    byBook: (bookId) => (names.includes('highlights') ? wrap(store('highlights').index('bookId').getAll(bookId)) : Promise.resolve([])),
    close: () => idb.close(),
  };
}
