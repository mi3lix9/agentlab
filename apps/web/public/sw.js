// The hub's service worker: an offline page when the hub can't be reached, and its notifications. It never caches the
// API (what waits on you is always asked fresh) nor the app itself (the hub sends that with its own cache rules).
const OFFLINE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agents</title><body style="font:16px -apple-system,system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;
margin:0;padding:16px;text-align:center;color-scheme:light dark"><div><h1 style="font-size:22px">The hub can't be reached</h1>
<p>Check your connection; it opens again by itself.</p><button onclick="location.reload()" style="font:inherit;padding:10px 18px">
Try again</button></div><script>addEventListener('online',()=>location.reload())</script>`;

// a changed worker takes over at once and reloads nothing: only a new app build does (src/lib/newVersion.ts)
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

// a page load that fails gets the offline page; everything else goes straight to the network
self.addEventListener('fetch', (e) => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(
    fetch(e.request).catch(() => new Response(OFFLINE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })),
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
