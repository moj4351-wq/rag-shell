const SHELL = 'airag-shell-v6';
const CDN = 'airag-cdn-v2';

const ASSETS = [
  './',
  './index.html',
  './app.js',
  './agent.js',
  './agent_tools.json',
  './worker.js',
  './styles.css',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL)
      .then((cache) => Promise.all(ASSETS.map((url) =>
        fetch(new Request(url, { cache: 'reload' })).then((response) => {
          if (!response.ok) throw new Error('Не удалось закэшировать ' + url);
          return cache.put(url, response);
        })
      )))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL && k !== CDN).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function isRuntimeCdn(url) {
  return url.hostname === 'cdn.jsdelivr.net'
    || url.hostname === 'huggingface.co'
    || url.hostname.endsWith('.huggingface.co')
    || url.hostname.endsWith('.hf.co');
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);

  if (url.origin === location.origin) {
    event.respondWith(
      caches.match(request, { ignoreSearch: true }).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          if (response.ok) {
            const copy = response.clone();
            event.waitUntil(caches.open(SHELL).then((cache) => cache.put(request, copy)).catch(() => {}));
          }
          return response;
        }).catch(() => caches.match('./index.html'));
      })
    );
    return;
  }

  if (isRuntimeCdn(url)) {
    event.respondWith((async () => {
      const cache = await caches.open(CDN);
      const cached = await cache.match(request, { ignoreVary: true });
      if (cached) return cached;
      const response = await fetch(request);
      if (response && response.ok && response.status === 200) {
        const copy = response.clone();
        event.waitUntil(cache.put(request, copy).catch(() => {}));
      }
      return response;
    })());
  }
});
