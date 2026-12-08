// Service worker: offline app shell + Web Share Target receiver.
const VERSION = 'tp-v3';
const SHELL = ['./', 'index.html', 'styles.css', 'app.js', 'db.js', 'youtube.js', 'engine-worklet.js', 'vendor/soundtouch.js',
  'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

function idbPut(key, val) {
  return new Promise((res, rej) => {
    const r = indexedDB.open('transcribe-player', 1);
    r.onupgradeneeded = () => { const db = r.result; for (const s of ['settings', 'files', 'kv']) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s); };
    r.onsuccess = () => { const t = r.result.transaction('kv', 'readwrite'); t.objectStore('kv').put(val, key); t.oncomplete = () => res(); t.onerror = () => rej(t.error); };
    r.onerror = () => rej(r.error);
  });
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    e.respondWith((async () => {
      try {
        const fd = await e.request.formData();
        const f = fd.get('audio');
        if (f && f.size) await idbPut('shared', { blob: f, name: f.name, type: f.type, ts: Date.now() });
        else {
          const txt = [fd.get('url'), fd.get('text'), fd.get('title')].filter(Boolean).join(' ');
          const m = txt.match(/https?:\/\/\S+/);
          if (m) await idbPut('shared', { url: m[0], ts: Date.now() });
        }
      } catch (err) { /* fall through to app */ }
      return Response.redirect(new URL('./?shared=1', self.registration.scope).href, 303);
    })());
    return;
  }
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // stale-while-revalidate for the app shell
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const key = url.pathname.endsWith('/') ? new URL('./', self.registration.scope).href : e.request;
    const hit = await cache.match(key, { ignoreSearch: true });
    const net = fetch(e.request).then((r) => { if (r.ok && r.type === 'basic') cache.put(key, r.clone()); return r; }).catch(() => null);
    return hit || (await net) || new Response('offline', { status: 503 });
  })());
});
