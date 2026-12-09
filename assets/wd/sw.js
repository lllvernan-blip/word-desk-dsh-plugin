/* 单词翻译练习台 · Service Worker（DSH 插件版） */
const CACHE = 'wtp-shell-v84';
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
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './content/manifest.json',
  './content/roots.json',
  './content/sensitive.json',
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

function networkFirst(req) {
  return fetch(req, { cache: 'no-cache' })
    .then((res) => {
      if (res && res.ok) caches.open(CACHE).then((c) => c.put(req, res.clone())).catch(() => {});
      return res;
    })
    .catch(() => caches.match(req).then((hit) => hit || Response.error()));
}

function cacheFirst(req) {
  return caches.match(req).then((hit) => {
    const net = fetch(req, { cache: 'no-cache' }).then((res) => {
      if (res && res.ok) caches.open(CACHE).then((c) => c.put(req, res.clone())).catch(() => {});
      return res;
    }).catch(() => null);
    return hit || net.then((res) => res || Response.error());
  });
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
    e.respondWith(cacheFirst(req));
    return;
  }
  const isNetFirst = req.mode === 'navigate'
    || (req.headers.get('accept') || '').includes('text/html')
    || url.pathname.includes('/content/')
    || /\/(app\.js|env\.js|styles\.css|scene\.js|scene\.css)$/.test(url.pathname);
  e.respondWith(isNetFirst ? networkFirst(req) : cacheFirst(req));
});
