/*
 * Service worker: caches ONLY the app shell (HTML/CSS/JS/icons) so the app opens instantly
 * and shows a clear "offline" message without a connection.
 * It never touches API requests (other origin), so no financial data is stored on the device.
 */
'use strict';
const VERSION = 'e889525923ed';
const CACHE = 'finance-shell-' + VERSION;
const SHELL = ['./', './index.html', './app.css', './charts.js', './app.js', './config.js', './register.js',
  './manifest.webmanifest', './icons/icon-192.png', './icons/icon-512.png', './icons/apple-touch-icon.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE)
    .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('finance-shell-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // API and anything external: straight to network

  if (req.mode === 'navigate') {
    // Network first so updates show up; fall back to the cached shell offline.
    event.respondWith(fetch(req).catch(() => caches.match('./index.html')));
    return;
  }
  event.respondWith(caches.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req)));
});
