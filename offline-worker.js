/* Shared editor assets only. Private files and drafts live in IndexedDB. */
'use strict';

const scope = self.registration.scope;
const cacheName = 'typstgit-editor-v1:' + scope;
const absolute = path => new URL(path, scope).href;
const shell = new Set([
  './', 'app.js', 'styles.css', 'working-state.js', 'project-tools.js', 'project-folders.js', 'typst-worker.js', 'grammar-worker.js',
].map(absolute));
const dependencies = [
  'https://cdn.jsdelivr.net/npm/monaco-editor@0.56.0/min/vs/',
  'https://cdn.jsdelivr.net/npm/@myriaddreamin/',
  'https://cdn.jsdelivr.net/gh/typst/typst-assets@',
  'https://packages.typst.org/preview/',
].map(absolute);
const allowed = url => dependencies.some(prefix => url.startsWith(prefix));

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

async function prepare(assets) {
  const urls = [...new Set(assets.map(absolute))];
  if (!urls.length || !urls.every(allowed)) throw new Error('Unknown editor dependency.');
  const cache = await caches.open(cacheName);
  const missing = await Promise.all(urls.map(async url => !await cache.match(url) && url));
  // A failed download must leave any previous working installation intact.
  await cache.addAll([...shell, ...missing.filter(Boolean)]);
}

self.addEventListener('message', event => {
  if (event.data?.type !== 'prepare' || !event.ports[0]) return;
  event.waitUntil(prepare(event.data.assets).then(
    () => event.ports[0].postMessage({ ready: true }),
    error => event.ports[0].postMessage({ error: error.message }),
  ));
});

async function respond(request, key) {
  // Prefer the live site for unversioned app files. Only the pinned editor
  // libraries, fonts and published Typst package versions are cache-first.
  if (!shell.has(key)) return await caches.match(key, { cacheName }) || fetch(request);
  try {
    const response = await fetch(request);
    if (response.ok) return response;
    return await caches.match(key, { cacheName }) || response;
  } catch (error) {
    const cached = await caches.match(key, { cacheName });
    if (cached) return cached;
    throw error;
  }
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || request.headers.has('Authorization')) return;
  const url = new URL(request.url);
  if (request.mode === 'navigate') {
    url.search = '';
    url.hash = '';
    if (url.href === absolute('index.html')) url.href = scope;
  }
  if (shell.has(url.href) || allowed(url.href)) event.respondWith(respond(request, url.href));
});
