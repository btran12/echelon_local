/*
 * Service worker for the Echelon dashboard.
 *
 * Strategy: network-first, cache only as an offline fallback. The dashboard is
 * useless without live data, and a cache-first shell would happily serve an old
 * app.js after a deploy, so nothing is ever served from cache while the network
 * is reachable.
 *
 * Cached: the page shell plus icons, so an installed app still opens (and says
 * it is offline) instead of showing the browser's error page.
 * Never touched: /api/*, /ws/*, /status, /events, non-GET, cross-origin (the
 * Kokoro CDN and the API Gateway).
 */
const CACHE = 'echelon-shell-v2';
const SHELL = [
  './',
  'index.html',
  'styles.css',
  'app.js',
  'trainer.js',
  'game-engine.js',
  'game-world.js',
  'game.js',
  'vendor/three.module.min.js',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // Individually, so a variant that serves assets from another path (the
    // local Python build keeps them under /static/) still installs.
    await Promise.allSettled(SHELL.map((url) => cache.add(url)));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name !== CACHE).map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

const isLiveData = (pathname) => pathname.startsWith('/api/')
  || pathname.startsWith('/ws/')
  || pathname === '/status'
  || pathname === '/events';

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isLiveData(url.pathname)) return;

  event.respondWith((async () => {
    try {
      const response = await fetch(request);
      // Skip redirects too: the PIN gate answers "/" with the login page, and
      // caching that under the dashboard URL would be a nasty surprise offline.
      if (response && response.ok && response.type === 'basic' && response.url === request.url) {
        const cache = await caches.open(CACHE);
        cache.put(request, response.clone()).catch(() => {});
      }
      return response;
    } catch (error) {
      const cached = await caches.match(request);
      if (cached) return cached;
      if (request.mode === 'navigate') {
        const shell = await caches.match(new URL('./', self.location).href)
          || await caches.match('index.html');
        if (shell) return shell;
      }
      throw error;
    }
  })());
});
