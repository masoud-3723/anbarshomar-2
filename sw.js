const CACHE_NAME = "anbarshomar2-shell-v2.2.0";
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./style.css?v=2.2.0",
  "./vendor/supabase.min.js?v=2.2.0",
  "./vendor/xlsx.full.min.js?v=2.2.0",
  "./logos.js?v=2.2.0",
  "./app.js?v=2.2.0",
  "./manifest.webmanifest",
  "./font.ttf",
  "./icon-180.png",
  "./icon-512.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET") return;
  if (url.hostname.includes("supabase.co")) return;
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(event.request)
        .then((resp) => {
          if (resp && resp.status === 200) {
            const copy = resp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return resp;
        })
        .catch(() => caches.match(event.request).then((m) => m || caches.match("./index.html")))
    );
  }
});
