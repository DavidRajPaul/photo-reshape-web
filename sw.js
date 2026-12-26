// Keeps a copy of the app so it opens without internet. Always tries the network
// first, so a new version shows up on the next visit. Photos are never stored here.
const VERSION = '7'; // set by "npm run version", together with every ?v= in the app
const CACHE = `reshape-studio-v${VERSION}`;
const CODE = ['style.css', 'js/app.js', 'js/canvas.js', 'js/filters.js', 'js/warp.js', 'js/skin.js', 'js/jpeg.js', 'js/renderer.js'];
const FILES = ['./', ...CODE.map((file) => `${file}?v=${VERSION}`), 'portrait.jpg', 'sample.jpg', 'manifest.webmanifest', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map(path => new Request(path, { cache: 'reload' })))));
});
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  // Only this app's old copies: other sites of the same owner share this storage.
  for (const name of await caches.keys()) if (name.startsWith('reshape-') && name !== CACHE) await caches.delete(name);
  await self.clients.claim();
})()));
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const fresh = await fetch(e.request, { cache: 'no-cache' });
      if (fresh.ok) await cache.put(e.request, fresh.clone()).catch(() => {});
      return fresh;
    } catch (error) {
      const kept = await cache.match(e.request, { ignoreSearch: true });
      if (kept) return kept;
      throw error;
    }
  })());
});
