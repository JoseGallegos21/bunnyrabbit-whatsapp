// Service worker de BunnyRabbit (app instalable).
// A propósito NO guarda en caché las páginas ni la API: siempre se ve lo más nuevo del servidor.
// Solo guarda la pantalla "Sin conexión" para cuando no hay internet.
const CACHE = 'br-offline-v1';
const ARCHIVOS = ['/offline.html', '/icons/icon-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ARCHIVOS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.mode !== 'navigate') return; // todo lo demás va directo a la red
  e.respondWith(fetch(e.request).catch(() => caches.match('/offline.html')));
});
