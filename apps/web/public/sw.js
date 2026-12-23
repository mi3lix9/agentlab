// The hub's service worker: the installed app's page and scripts, when this device keeps them (src/shared/api/kept.ts
// puts them there, checks them with the hub at every open and drops them), an offline page when the hub can't be
// reached, and its notifications. It keeps nothing itself, and never answers for the API.
const OFFLINE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agents</title><body style="font:16px -apple-system,system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;
margin:0;padding:16px;text-align:center;color-scheme:light dark"><div><h1 style="font-size:22px">The hub can't be reached</h1>
<p>Check your connection; it opens again by itself.</p><button onclick="location.reload()" style="font:inherit;padding:10px 18px">
Try again</button></div><script>addEventListener('online',()=>location.reload())</script>`;

// a changed worker takes over at once and reloads nothing: only a new app build does (src/lib/newVersion.ts)
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) =>
  e.waitUntil(Promise.all([self.clients.claim(), self.registration.navigationPreload?.enable()])),
);

// what the hub or its sign-in answers itself, never a page of the app
const NOT_A_PAGE = /^\/(?:api|cdn-cgi|oauth|health|_[^/]*|\.well-known)(?:\/|$)|\.[^/]*$/;

const keptPage = (url) =>
  NOT_A_PAGE.test(url.pathname) || url.searchParams.has('embed')
    ? undefined
    : caches.match('/kept/page', { cacheName: 'hub-page' });

// a page is the kept one, else the hub's, else the offline page; everything else goes straight to the network. Nothing
// kept, the browser asks for the page while this worker still starts (navigation preload): it costs the page nothing
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin === self.location.origin && url.pathname.startsWith('/assets/')) {
    e.respondWith(caches.match(e.request, { cacheName: 'hub-assets' }).then((kept) => kept ?? fetch(e.request)));
    return;
  }
  if (e.request.mode !== 'navigate') return;
  e.respondWith(
    Promise.resolve(keptPage(url))
      .then((kept) => kept ?? e.preloadResponse)
      .then((page) => page ?? fetch(e.request))
      .catch(() => new Response(OFFLINE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })),
  );
});

// one notification per case: a newer one for the same case (tag) replaces it; never the message itself
self.addEventListener('push', (e) => {
  const m = e.data ? e.data.json() : { title: 'Something needs you', body: '', url: '/', tag: 'hub' };
  const shown = self.registration.showNotification(m.title, {
    body: m.body,
    tag: m.tag,
    renotify: true,
    icon: '/apple-touch-icon.png',
    badge: '/favicon-32.png',
    data: { url: m.url },
  });
  const badge = navigator.setAppBadge && m.badge ? navigator.setAppBadge(m.badge) : Promise.resolve();
  e.waitUntil(Promise.all([shown, badge.catch(() => {})]));
});

// a tap opens the decision: in the hub's own window when one is open
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/', self.location.origin).href;
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      const win = wins.find((w) => new URL(w.url).origin === self.location.origin);
      return win ? win.navigate(url).then((w) => (w || win).focus()) : self.clients.openWindow(url);
    }),
  );
});
