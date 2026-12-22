/* Dada Bucks service worker — app shell only.
   HTML is network-first so a fresh deploy always wins online; the cache
   is only the offline fallback. Versioned assets are stale-while-
   revalidate. Cross-origin requests (Supabase API/auth/realtime, fonts,
   CDN) are NEVER intercepted or cached. */
'use strict';
var VERSION = '20261222a';
var CACHE = 'dada-shell-' + VERSION;
var SHELL = [
  './', 'parent', 'kid', 'privacy', 'terms',
  'css/style.css?v=' + VERSION,
  'js/config.js?v=' + VERSION,
  'js/store.js?v=' + VERSION,
  'js/native.js?v=' + VERSION,
  'js/boot.js?v=' + VERSION,
  'js/auth.js?v=' + VERSION,
  'js/landing.js?v=' + VERSION,
  'js/parent.js?v=' + VERSION,
  'js/kid.js?v=' + VERSION,
  'manifest.webmanifest',
  'icons/icon-192.png?v=' + VERSION,
  'icons/icon-512.png?v=' + VERSION,
  'icons/icon-maskable-512.png?v=' + VERSION,
  'icons/apple-touch-icon.png?v=' + VERSION,
  'icons/buck.jpg?v=' + VERSION
];
self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE)
      .then(function (cache) { return cache.addAll(SHELL); })
      .then(function () { return self.skipWaiting(); })
  );
});
self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        return key === CACHE ? null : caches.delete(key);
      }));
    }).then(function () { return self.clients.claim(); })
  );
});
self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // Supabase etc: untouched
  var isNav = req.mode === 'navigate' ||
    (req.headers.get('accept') || '').indexOf('text/html') !== -1;
  if (isNav) {
    // Network-first: fresh HTML (and its new stamps) whenever online.
    event.respondWith(
      fetch(req).then(function (res) {
        var copy = res.clone();
        caches.open(CACHE).then(function (cache) { cache.put(req, copy); });
        return res;
      }).catch(function () {
        return caches.match(req, { ignoreSearch: true })
          .then(function (hit) { return hit || caches.match('./'); });
      })
    );
    return;
  }
  // Same-origin assets: serve cache instantly, refresh in background.
  event.respondWith(
    caches.match(req).then(function (hit) {
      var network = fetch(req).then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          caches.open(CACHE).then(function (cache) { cache.put(req, copy); });
        }
        return res;
      }).catch(function () { return hit; });
      return hit || network;
    })
  );
});
