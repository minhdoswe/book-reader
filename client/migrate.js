// One-time move of books saved in this browser (by the older, browser-only
// version of the app) to the server, with their highlights, text and progress.
// The browser copy is left untouched.
import { openLocal } from './localdb.js';

const FLAG = 'bookreader.migratedToServer';

export async function migrateLocalBooks(db, toast) {
  if (localStorage.getItem(FLAG)) return 0;
  const local = await openLocal().catch(() => null);
  if (!local) { localStorage.setItem(FLAG, 'nothing'); return 0; }

  try {
    const onServer = new Set((await db.getAll('books')).map((b) => b.id));
    const todo = (await local.getAll('books')).filter((b) => !onServer.has(b.id));
    if (!todo.length) { localStorage.setItem(FLAG, 'done'); return 0; }

    const ok = window.confirm(
      `${todo.length} book${todo.length > 1 ? 's are' : ' is'} saved only in this browser (from before the server).\n\n`
      + 'Upload to the server with highlights and reading progress?',
    );
    localStorage.setItem(FLAG, ok ? 'done' : 'declined');
    if (!ok) return 0;

    let moved = 0;
    for (const book of todo) {
      const file = await local.get('files', book.id);
      if (!file?.blob) continue;
      toast(`Uploading “${book.name}” (${moved + 1}/${todo.length})…`, 120000);
      await db.put('books', book); // includes the cover image data
      await db.put('files', { id: book.id, blob: file.blob });
      for (const h of await local.byBook(book.id)) await db.put('highlights', h);
      const text = await local.get('textcache', book.id);
      if (text?.pages) await db.put('textcache', text);
      moved++;
    }
    toast(`Moved ${moved} book${moved === 1 ? '' : 's'} to the server`);
    return moved;
  } catch (err) {
    console.error('migration failed', err);
    localStorage.removeItem(FLAG); // try again next time
    toast('Could not move your browser books to the server. Will retry next time.');
    return 0;
  } finally {
    local.close();
  }
}
