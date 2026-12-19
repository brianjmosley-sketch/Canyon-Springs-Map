// Keeps the app shell on the phone so the map opens with no signal.
// Bump VERSION whenever app.js, index.html or the map image changes.
const VERSION = 'cs-map-v10';
const SHELL = ['./', 'index.html', 'app.js', 'data.js', 'firebase.js', 'leaflet.js', 'leaflet.css', 'map.webp',
  'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png', 'fonts/figtree.woff2', 'fonts/fraunces.woff2'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

// Page and app code: try the network first (3 s), fall back to the saved copy.
// Big static files (map image, libraries, icons): saved copy first.
const FRESH = /\/($|index\.html$|app\.js$|data\.js$|manifest\.webmanifest$)/;
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  // Only the app's own page and code get this treatment. Other files in the repo (firestore.rules, README.md)
  // load straight from the network so they open as plain files, not as the app.
  const scope = new URL(self.registration.scope).pathname;
  if (req.mode === 'navigate' && !(url.pathname === scope || url.pathname === scope + 'index.html')) return;
  if (req.mode === 'navigate' || FRESH.test(url.pathname)) {
    e.respondWith((async () => {
      const cache = await caches.open(VERSION);
      try {
        const res = await Promise.race([fetch(req), new Promise((_, rej) => setTimeout(() => rej(new Error('slow')), 3000))]);
        if (res && res.ok) cache.put(req.mode === 'navigate' ? 'index.html' : req, res.clone());
        return res;
      } catch {
        return (await cache.match(req.mode === 'navigate' ? 'index.html' : req, { ignoreSearch: true })) || (await cache.match('index.html')) || Response.error();
      }
    })());
    return;
  }
  e.respondWith(caches.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
    return res;
  })));
});
