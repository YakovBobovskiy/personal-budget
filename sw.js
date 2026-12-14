const shellCache = 'personal-budget-shell-v1';
const shell = ['/', '/index.html', '/style.css', '/replica.js', '/app.js', '/account.js'];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(shellCache);
    await cache.addAll(shell.map(path => new Request(path, {cache: 'reload'})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith('personal-budget-shell-') && name !== shellCache) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin ||
      !shell.includes(url.pathname)) return;
  event.respondWith((async () => {
    const cache = await caches.open(shellCache);
    return (await cache.match(url.pathname)) || fetch(event.request);
  })());
});
