// PWA service worker for the MCA site.
//
// This site's data (economy, congress, court, tasks, news, etc.) is loaded
// client-side from Supabase after each page load, so the HTML/CSS/JS shell
// can be cached and refreshed independently of that data. Strategy:
//   - Only same-origin GET requests are ever intercepted; everything else
//     (Supabase, esm.sh, Turnstile, mcstatus.io, and all non-GET requests)
//     is left untouched and goes straight to the network.
//   - Network-first with a cache fallback, so visitors always get the
//     latest shell when online, and something usable when offline.
// Bump this on any change to the cached set so old caches get cleared out.
const CACHE_NAME = 'mca-shell-v5';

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
  '/images/icons/icon-512.png',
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

self.addEventListener('fetch', (event) => {
  const { request } = event;

  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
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
