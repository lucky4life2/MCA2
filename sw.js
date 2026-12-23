// PWA service worker for the MCA site.
//
// This site's data (economy, congress, court, tasks, news, etc.) is loaded
// client-side from Supabase after each page load, so the HTML/CSS/JS shell
// can be cached and refreshed independently of that data. Strategy:
//   - Only same-origin GET requests are ever intercepted; everything else
//     (Supabase API/auth, esm.sh, Turnstile, mcstatus.io, and all non-GET
//     requests) is left untouched and goes straight to the network, so an
//     API or auth response can never be served from this cache.
//   - Static assets (JS/CSS/fonts/images/manifest) are
//     stale-while-revalidate: the cached copy is served immediately and
//     refreshed in the background, so repeat visits do not wait on the
//     network for files that rarely change.
//   - Navigations/HTML stay network-first with a cache fallback, so
//     visitors always get the latest shell when online, and something
//     usable when offline.
//   - The cache is bounded (MAX_CACHE_ENTRIES, oldest non-precache entries
//     trimmed first) so it cannot grow without limit.
// Bump this on any change to the cached set so old caches get cleared out.
const CACHE_NAME = 'mca-shell-v6';
const MAX_CACHE_ENTRIES = 120;

const PRECACHE_URLS = [
  '/',
  '/index.html',
  '/style.css',
  '/fonts/open-sans-latin.woff2',
  '/fonts/open-sans-latin-ext.woff2',
  '/nav.js',
  '/manifest.json',
  '/images/icon.ico',
  '/images/icons/icon-192.png',
  // /images/icons/icon-512.png is deliberately not precached: at ~164KB
  // it is the largest shell asset and only the install prompt needs it,
  // so it is fetched on demand instead of on every first visit.
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

const STATIC_ASSET_RE = /\.(?:js|css|woff2?|png|jpe?g|gif|svg|ico|webp|avif|json|webmanifest)$/i;

async function trimCache(cache) {
  const keys = await cache.keys();
  if (keys.length <= MAX_CACHE_ENTRIES) return;
  const precached = new Set(PRECACHE_URLS.map((u) => new URL(u, self.location.origin).href));
  let excess = keys.length - MAX_CACHE_ENTRIES;
  for (const request of keys) { // oldest first
    if (excess <= 0) break;
    if (precached.has(request.url)) continue;
    await cache.delete(request);
    excess--;
  }
}

function cacheable(response) {
  if (!response || !response.ok) return false;
  const cc = response.headers.get('Cache-Control') || '';
  return !/no-store/i.test(cc);
}

self.addEventListener('fetch', (event) => {
  const { request } = event;

  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // Cross-origin (Supabase API/auth included) is never intercepted or
  // cached — it goes straight to the network.
  if (url.origin !== self.location.origin) return;
  // The worker script itself must always revalidate (see _headers).
  if (url.pathname === '/sw.js') return;

  const isNavigation = request.mode === 'navigate' || /\.html$/i.test(url.pathname) || url.pathname === '/';
  if (!isNavigation && STATIC_ASSET_RE.test(url.pathname)) {
    // Stale-while-revalidate for static assets.
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(request);
      const refresh = fetch(request)
        .then(async (response) => {
          if (cacheable(response)) {
            try {
              await cache.put(request, response.clone());
              await trimCache(cache);
            } catch (e) { /* e.g. partial responses — serve fresh anyway */ }
          }
          return response;
        })
        .catch(() => null);
      if (cached) {
        event.waitUntil(refresh);
        return cached;
      }
      const fresh = await refresh;
      return fresh || Response.error();
    })());
    return;
  }

  // Navigations and anything else same-origin: network-first.
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (cacheable(response)) {
          const copy = response.clone();
          event.waitUntil(
            caches.open(CACHE_NAME)
              .then(async (cache) => { await cache.put(request, copy); await trimCache(cache); })
              .catch(() => {})
          );
        }
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(request);
        if (cached) return cached;
        if (request.mode === 'navigate') {
          const fallback = await caches.match('/index.html');
          if (fallback) return fallback;
        }
        return Response.error();
      })
  );
});

// Web push (sent by the push-notify edge function). The text comes from the
// server; the click only ever opens a page on this site.
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = {}; }
  const title = String(data.title || 'MyMCA').slice(0, 120);
  // Which part of the app a notification belongs to. The click opens that tab
  // and the app shows a small number on it until it is viewed.
  const TAB_BY_TITLE = { 'Marks received': 'activity', 'Order filled': 'activity', 'Dividend paid': 'home' };
  let url = typeof data.url === 'string' ? data.url : '/app.html';
  if (url === '/app.html' && TAB_BY_TITLE[title]) url = '/app.html?tab=' + TAB_BY_TITLE[title];
  event.waitUntil((async () => {
    await self.registration.showNotification(title, {
      body: String(data.body || '').slice(0, 240),
      icon: '/images/icons/icon-192.png',
      badge: '/images/icons/icon-192.png',
      data: { url }
    });
    await syncBadge();
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    wins.forEach(w => w.postMessage({ type: 'mymca-push' }));
  })());
});

// Red number on the Home Screen icon = notifications still sitting unread.
// Opening the app clears them (see app.page.js). Where the browser has no
// badge support this does nothing.
async function syncBadge() {
  try {
    if (!self.navigator || !self.navigator.setAppBadge) return;
    const n = (await self.registration.getNotifications()).length;
    if (n > 0) await self.navigator.setAppBadge(n);
    else await self.navigator.clearAppBadge();
  } catch (e) { /* badges are a nicety */ }
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(syncBadge());
  let target = '/app.html';
  try {
    const u = new URL(event.notification.data && event.notification.data.url, self.location.origin);
    if (u.origin === self.location.origin) target = u.pathname + u.search;
  } catch (e) { /* keep the default */ }
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if ('focus' in w && 'navigate' in w) { await w.focus(); return w.navigate(target); }
    }
    return self.clients.openWindow(target);
  })());
});
