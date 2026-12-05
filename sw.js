// Bump CACHE when shell files change so old caches are removed on activate.
const CACHE = "pdf-tools-2026-12-05-5";
// OCR and encryption files are large, so they are cached on first use in their own cache,
// which survives releases. Rename LAZY when those vendored files change.
const LAZY = "pdf-tools-lazy-tess7-qpdf12.2";
const LAZY_PATHS = ["/vendor/tesseract/", "/vendor/qpdf/"];
const SHELL = [
  "./",
  "index.html",
  "styles.css",
  "app.js",
  "src/core.mjs",
  "src/pdfops.mjs",
  "vendor/pdf-lib/pdf-lib.esm.min.js",
  "vendor/pdfjs/pdf.min.mjs",
  "vendor/pdfjs/pdf.worker.min.mjs",
  "vendor/fflate/fflate.mjs",
  "vendor/fontkit/fontkit.umd.min.js",
  "vendor/fonts/DejaVuSans.ttf",
  "vendor/fonts/DejaVuSans-Bold.ttf",
  "manifest.webmanifest",
  "icons/icon.svg",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "icons/icon-maskable-512.png",
  "icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL.map((path) => new Request(path, { cache: "reload" }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("pdf-tools-") && k !== CACHE && k !== LAZY).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Same-origin GETs come from the cache, which refreshes in the background.
// Fonts and decoders that pdf.js loads on demand are cached on first use.
self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const key = url.origin + url.pathname;

  if (LAZY_PATHS.some((p) => url.pathname.includes(p))) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(LAZY);
        const cached = await cache.match(key);
        if (cached) return cached;
        const res = await fetch(key);
        if (res.ok) await cache.put(key, res.clone());
        return res;
      })(),
    );
    return;
  }

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match(key);
      const update = fetch(key, { cache: "no-cache" }).then((res) => {
        if (res.ok) cache.put(key, res.clone());
        return res;
      });
      if (cached) {
        event.waitUntil(update.catch(() => {}));
        return cached;
      }
      try {
        return await update;
      } catch (err) {
        if (req.mode === "navigate") {
          const shell = await cache.match(new URL("index.html", self.registration.scope).href);
          if (shell) return shell;
        }
        throw err;
      }
    })(),
  );
});
