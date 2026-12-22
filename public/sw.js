const VERSION = 'claudio-shell-v12';
const SHELL = ['/', '/index.html', '/app.js', '/engines.js', '/style.css', '/manifest.json', '/icon.svg', '/bg.webp',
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
  // 只管自己的静态文件。YouTube / Spotify 的脚本要每次拿最新的，API 和语音不缓存
  if (url.origin !== location.origin) return;
  if (/^\/(api|tts)\//.test(url.pathname) || url.pathname === '/stream') return;
  if (e.request.method !== 'GET') return;

  // 先问服务器：它就在本机，很快，而且程序更新后马上能看到新界面。连不上才用缓存
  e.respondWith(
    fetch(e.request).then(res => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(VERSION).then(c => c.put(e.request, copy));
      }
      return res;
    }).catch(async err => {
      const hit = await caches.match(e.request);
      if (hit) return hit;
      throw err;
    })
  );
});
