// Keeps a copy of the app so it opens without internet. Always tries the network
// first, so a new version shows up on the next visit. Photos are never stored here.
const CACHE = 'reshape-studio-v4';
const FILES = ['./', 'style.css', 'js/app.js', 'js/canvas.js', 'js/warp.js', 'js/skin.js', 'js/jpeg.js', 'js/renderer.js', 'portrait.jpg', 'sample.jpg', 'icons/icon-512.png', 'manifest.webmanifest', 'icons/icon-180.png', 'icons/icon-192.png'];

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)));
});
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const fresh = await fetch(e.request);
      if (fresh.ok) e.waitUntil(cache.put(e.request, fresh.clone()));
      return fresh;
    } catch (error) {
      const kept = await cache.match(e.request, { ignoreSearch: true });
      if (kept) return kept;
      throw error;
    }
  })());
});
