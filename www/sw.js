// Cell Block V2 service worker — offline shell only.
// WebSocket (wss://) traffic is never intercepted: service workers only see
// http(s) fetches, and below we pass through anything that is not a
// same-origin GET, so live game traffic goes straight to the network.
//
// Strategy (v3): index.html / navigation requests are NETWORK-FIRST so a
// fresh deploy is picked up immediately (cache is only an offline fallback).
// Static assets (vendor JS, icons, manifest) are cache-first with background
// refresh. Old caches are deleted on activate.
const CACHE_NAME = "cell-block-v2-shell-v3";
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./vendor/three.min.js",
  "./manifest.json",
  "./icons/icon-192.png",
  "./icons/icon-512.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

function putInCache(request, response) {
  if (response && response.ok) {
    const copy = response.clone();
    caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
  }
  return response;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  // Only handle same-origin GET requests. Everything else — cross-origin,
  // non-GET, and any non-http(s) scheme — passes straight through untouched.
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.protocol !== "http:" && url.protocol !== "https:") return;
  if (url.origin !== self.location.origin) return;

  const isNavigation = request.mode === "navigate"
    || url.pathname.endsWith("/")
    || url.pathname.endsWith("/index.html");

  if (isNavigation) {
    // Network-first: always try the live client; cache only if offline.
    event.respondWith(
      fetch(request)
        .then((response) => putInCache(request, response))
        .catch(() => caches.match(request, { ignoreSearch: true })
          .then((cached) => cached || caches.match("./index.html", { ignoreSearch: true })))
    );
    return;
  }

  // Cache-first for static assets, refreshed in the background.
  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then((cached) => {
      const network = fetch(request)
        .then((response) => putInCache(request, response))
        .catch(() => cached);
      return cached || network;
    })
  );
});
