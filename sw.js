const CACHE_VERSION = "v2.2.11";
const STATIC_CACHE = "anbarshomar2-static-" + CACHE_VERSION;
const SHELL_CACHE = "anbarshomar2-shell-" + CACHE_VERSION;

const STATIC_ASSETS = [
  "./vendor/supabase.min.js",
  "./vendor/xlsx.full.min.js",
  "./logos.js",
  "./font.ttf",
  "./icon-180.png",
  "./icon-512.png",
  "./manifest.webmanifest"
];
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./style.css?v=2.2.11",
  "./app.js?v=2.2.11"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    Promise.all([
      caches.open(STATIC_CACHE).then((c) => c.addAll(STATIC_ASSETS)),
      caches.open(SHELL_CACHE).then((c) => c.addAll(SHELL_ASSETS))
    ]).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((k) => k !== STATIC_CACHE && k !== SHELL_CACHE).map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET") return;
  if (url.hostname.includes("supabase.co")) return;
  if (url.origin !== self.location.origin) return;

  const isStatic =
    url.pathname.includes("/vendor/") ||
    url.pathname.endsWith("/logos.js") ||
    url.pathname.endsWith("/font.ttf") ||
    url.pathname.endsWith(".png") ||
    url.pathname.endsWith(".webmanifest");

  if (isStatic) {
    // Cache-First: NEVER re-download 1.2 MB of unchanged libraries over LTE!
    event.respondWith(
      caches.match(event.request).then((cached) => {
        if (cached) return cached;
        return fetch(event.request).then((resp) => {
          if (resp && resp.status === 200) {
            const copy = resp.clone();
            caches.open(STATIC_CACHE).then((c) => c.put(event.request, copy));
          }
          return resp;
        });
      })
    );
    return;
  }

  // Stale-While-Revalidate for index.html / app.js / style.css: open instantly!
  event.respondWith(
    caches.match(event.request).then((cached) => {
      const network = fetch(event.request)
        .then((resp) => {
          if (resp && resp.status === 200 && resp.type === "basic") {
            const copy = resp.clone();
            caches.open(SHELL_CACHE).then((c) => c.put(event.request, copy));
          }
          return resp;
        })
        .catch(() => cached || caches.match("./index.html"));
      return cached || network;
    })
  );
});
