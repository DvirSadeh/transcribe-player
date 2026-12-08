// Tiny IndexedDB wrapper (also used by the service worker for shared files).
const DB_NAME = 'transcribe-player', VER = 1;
let dbp = null;
export function openDB() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, VER);
    r.onupgradeneeded = () => {
      const db = r.result;
      for (const s of ['settings', 'files', 'kv']) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s);
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
function tx(store, mode, fn) {
  return openDB().then(db => new Promise((res, rej) => {
    const t = db.transaction(store, mode); const s = t.objectStore(store);
    const out = fn(s);
    t.oncomplete = () => res(out && 'result' in out ? out.result : out);
    t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
  }));
}
export const dbGet = (store, key) => tx(store, 'readonly', s => s.get(key));
export const dbPut = (store, key, val) => tx(store, 'readwrite', s => { s.put(val, key); });
export const dbDel = (store, key) => tx(store, 'readwrite', s => { s.delete(key); });
export const dbAll = (store) => tx(store, 'readonly', s => s.getAll());
export const dbKeys = (store) => tx(store, 'readonly', s => s.getAllKeys());
export const dbClear = (store) => tx(store, 'readwrite', s => { s.clear(); });
