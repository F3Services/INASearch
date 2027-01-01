/*
 * Offline-first app-shell Service Worker for hosted INASearch.
 *
 * Corpus shards and search projections live in IndexedDB (`INASearchStandalone`).
 * This worker caches the HTML shell so https://inasearch.pages.dev/ loads
 * offline and reads already-pulled Brotli payloads directly from IndexedDB.
 */
"use strict";

const SHELL_CACHE = "inasearch-shell-v4";
const SHELL_URLS = ["./", "./index.html"];

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then(cache => cache.addAll(SHELL_URLS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key !== SHELL_CACHE).map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", event => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // API and corpus bundle requests use network directly; IndexedDB stores synced shards.
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/corpus/")) return;

  const isNavigation = request.mode === "navigate" || url.pathname === "/" || url.pathname === "/index.html";
  if (!isNavigation) return;

  event.respondWith(
    fetch(request)
      .then(response => {
        if (response && response.ok) {
          const clone = response.clone();
          void caches.open(SHELL_CACHE).then(cache => cache.put("./index.html", clone)).catch(() => {});
        }
        return response;
      })
      .catch(async () => {
        const cache = await caches.open(SHELL_CACHE);
        return (await cache.match(request)) || (await cache.match("./index.html")) || (await cache.match("./"));
      })
  );
});
