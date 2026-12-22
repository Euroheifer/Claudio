const VERSION = 'claudio-shell-v11';
const SHELL = ['/', '/index.html', '/app.js', '/style.css', '/manifest.json', '/icon.svg', '/bg.webp',
  '/fonts/chakra-petch-latin-500-normal.woff2', '/fonts/chakra-petch-latin-600-normal.woff2',
  '/fonts/mr-dafoe-latin-400-normal.woff2'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
  );
  self.clients.claim();
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  // Network-first for API & WS upgrades; shell-cache for static assets.
  if (url.pathname.startsWith('/api/') || url.pathname === '/stream') return;
  if (e.request.method !== 'GET') return;

  e.respondWith(
    caches.match(e.request).then(hit => {
      if (hit) return hit;
      return fetch(e.request).then(res => {
        if (res.ok && new URL(e.request.url).origin === location.origin) {
          const copy = res.clone();
          caches.open(VERSION).then(c => c.put(e.request, copy));
        }
        return res;
      }).catch(() => hit);
    })
  );
});
