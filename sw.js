/* TaskFlow PWA Service Worker — Caches static shell ONLY (never /api/*) */
'use strict';

var CACHE_NAME = 'taskflow-shell-v5';
var SHELL_ASSETS = [
  '/',
  '/privacy',
  '/manifest.webmanifest',
  '/css/tokens.css',
  '/css/base.css',
  '/css/layout.css',
  '/css/components.css',
  '/css/analytics.css',
  '/css/admin.css',
  '/js/theme-init.js',
  '/js/state.js',
  '/js/timer.js',
  '/js/tasks-ui.js',
  '/js/routines-ui.js',
  '/js/analytics-ui.js',
  '/js/admin-ui.js',
  '/js/auth-ui.js',
  '/js/app.js',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return Promise.all(
        SHELL_ASSETS.map(function (assetUrl) {
          return fetch(new Request(assetUrl, { cache: 'reload' })).then(function (res) {
            if (res && res.status === 200 && res.type === 'basic' && !res.redirected) {
              return cache.put(assetUrl, res);
            }
            return Promise.resolve();
          }).catch(function () {
            return Promise.resolve();
          });
        })
      );
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        if (key !== CACHE_NAME) {
          return caches.delete(key);
        }
        return Promise.resolve();
      }));
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (!req || req.method !== 'GET') return;

  var url;
  try {
    url = new URL(req.url);
  } catch (e) {
    return;
  }

  if (url.origin !== self.location.origin) return;

  // Never intercept or cache /api/* routes (OAuth, cloud workspace, Telegram webhooks)
  if (url.pathname.indexOf('/api/') === 0) return;

  var isNavigation = req.mode === 'navigate';

  event.respondWith(
    fetch(req).then(function (response) {
      if (response && response.status === 200 && response.type === 'basic' && !response.redirected) {
        var cacheKey = isNavigation
          ? (url.pathname === '/privacy' || url.pathname === '/privacy.html' ? '/privacy' : '/')
          : req;
        var copy = response.clone();
        var putPromise = caches.open(CACHE_NAME).then(function (cache) {
          return cache.put(cacheKey, copy).catch(function () {});
        });
        if (typeof event.waitUntil === 'function') {
          event.waitUntil(putPromise);
        }
      }

      // Fall back to cached shell on 5xx upstream errors
      if (response && response.status >= 500) {
        return caches.match(isNavigation ? (url.pathname.indexOf('/privacy') === 0 ? '/privacy' : '/') : req, { ignoreSearch: true })
          .then(function (cached) {
            return cached || response;
          });
      }
      return response;
    }).catch(function () {
      if (isNavigation) {
        var navKey = (url.pathname === '/privacy' || url.pathname === '/privacy.html') ? '/privacy' : '/';
        return caches.match(navKey, { ignoreSearch: true }).then(function (cached) {
          if (cached) return cached;
          return new Response('Offline — please reconnect to load TaskFlow.', {
            status: 503,
            statusText: 'Offline',
            headers: { 'Content-Type': 'text/plain; charset=utf-8' }
          });
        });
      }
      return caches.match(req, { ignoreSearch: true }).then(function (cached) {
        if (cached) return cached;
        return new Response('Offline', {
          status: 503,
          statusText: 'Offline',
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
      });
    })
  );
});
