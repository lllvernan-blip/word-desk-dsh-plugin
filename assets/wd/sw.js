/* 单词场景练习台 · Service Worker（DSH 插件版） */
const CACHE = 'wtp-shell-v93';
const CORE = [
  './',
  './index.html',
  './styles.css',
  './env.js',
  './app.js',
  './scene.css',
  './scene.js',
  './words-core.js',
  './words.js',
  './roots-data.js',
  './manifest.webmanifest',
  './NOTICE.md',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './content/manifest.json',
  './content/roots.json',
  './content/sensitive.json',
  './content/examples.json',
  './content/pronunciation/read-past-v1.mp3',
  './content/pronunciation/read-present-v1.mp3',
  './content/pronunciation/record-noun-v1.mp3',
  './content/pronunciation/record-verb-v1.mp3',
  './audio-neural/index.json'
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(CORE.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('wtp-shell-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function fetchAndCache(req, event) {
  let cacheWrite;
  const network = fetch(req, { cache: 'no-cache' }).then((res) => {
    if (res && res.ok) {
      // Clone before returning the response: its consumer may read it while open waits.
      const copy = res.clone();
      cacheWrite = caches.open(CACHE).then((c) => c.put(req, copy));
    }
    return res;
  });
  // Register synchronously, including a cache-first hit that returns before fetch.
  event.waitUntil(network.then(() => cacheWrite).catch(() => {}));
  return network;
}

function networkFirst(req, event) {
  return fetchAndCache(req, event)
    .catch(() => caches.match(req).then((hit) => hit || Response.error()));
}

function cacheFirst(req, event) {
  const net = fetchAndCache(req, event).catch(() => null);
  return caches.match(req).then((hit) => hit || net.then((res) => res || Response.error()));
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); } catch { return; }
  if (pathname === new URL('./bridge.js', self.location.href).pathname) return;

  if (/\/content\/sensitive\.json$/.test(url.pathname)) {
    e.respondWith(cacheFirst(req, e));
    return;
  }
  const isNetFirst = req.mode === 'navigate'
    || (req.headers.get('accept') || '').includes('text/html')
    || url.pathname.includes('/content/')
    || /\/audio-neural\/index\.json$/.test(url.pathname)
    || /\/(app\.js|env\.js|styles\.css|scene\.js|scene\.css)$/.test(url.pathname);
  e.respondWith(isNetFirst ? networkFirst(req, e) : cacheFirst(req, e));
});
