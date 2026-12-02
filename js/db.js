// Everything is stored locally in IndexedDB. Nothing is ever uploaded.

const NAME = 'wonline-scanner';
const VERSION = 1;
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const r = indexedDB.open(NAME, VERSION);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('docs')) db.createObjectStore('docs', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('pages')) db.createObjectStore('pages', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.onblocked = () => reject(new Error('Database blocked by another tab'));
  });
  return dbp;
}

const done = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const finished = (t) => new Promise((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error('aborted')); });

async function os(store, mode = 'readonly') {
  const db = await open();
  return db.transaction(store, mode).objectStore(store);
}

export const db = {
  async docs() { return done((await os('docs')).getAll()); },
  async doc(id) { return done((await os('docs')).get(id)); },
  async putDoc(doc) { return done((await os('docs', 'readwrite')).put(doc)); },

  async page(id) { return done((await os('pages')).get(id)); },
  async pages(ids) { return Promise.all(ids.map((id) => this.page(id))); },
  async putPage(page) { return done((await os('pages', 'readwrite')).put(page)); },

  /** Write a document together with some of its pages atomically. */
  async save(doc, pages = [], removePageIds = []) {
    const d = await open();
    const t = d.transaction(['docs', 'pages'], 'readwrite');
    const ps = t.objectStore('pages');
    for (const p of pages) ps.put(p);
    for (const id of removePageIds) ps.delete(id);
    t.objectStore('docs').put(doc);
    return finished(t);
  },

  async deleteDoc(doc) {
    const d = await open();
    const t = d.transaction(['docs', 'pages'], 'readwrite');
    for (const id of doc.pageIds) t.objectStore('pages').delete(id);
    t.objectStore('docs').delete(doc.id);
    return finished(t);
  },

  async get(key, fallback = null) {
    try {
      const v = await done((await os('kv')).get(key));
      return v === undefined ? fallback : v;
    } catch (_) { return fallback; }
  },
  async set(key, value) { return done((await os('kv', 'readwrite')).put(value, key)); },
};
