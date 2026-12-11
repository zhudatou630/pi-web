const CACHE_PREFIX = "pi-web";
const CACHE_VERSION = new URL(self.location.href).searchParams.get("v") || "dev";
const STATIC_CACHE = `${CACHE_PREFIX}-static-${CACHE_VERSION}`;
const OFFLINE_URL = "/offline.html";
const MANIFEST_URL = "/manifest.webmanifest";
const PRECACHE_URLS = [
  OFFLINE_URL,
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(STATIC_CACHE)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(`${CACHE_PREFIX}-`) && key !== STATIC_CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      // Older workers precached the manifest; its name is runtime configuration now.
      .then(() =>
        caches
          .open(STATIC_CACHE)
          .then((cache) => cache.delete(MANIFEST_URL, { ignoreSearch: true }))
          .catch(() => {
            // A leftover entry is never read again; a failed purge must not block activation.
          }),
      )
      .then(() => self.clients.claim()),
  );
});

// Bound time to headers only; a streamed body must never be cut off.
const NETWORK_TIMEOUT_MS = 8000;

async function fetchWithTimeout(request) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NETWORK_TIMEOUT_MS);
  try {
    return await fetch(request, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Session data and live agent traffic must always come from the local server.
  if (url.pathname.startsWith("/api/") || url.pathname === "/sw.js") return;

  // The manifest is runtime configuration. Bypass even entries left in an old
  // cache, including requests with a query string or navigation mode.
  if (url.pathname === MANIFEST_URL) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetchWithTimeout(request).catch(async () => {
        const fallback = await caches.match(OFFLINE_URL);
        return fallback ?? Response.error();
      }),
    );
    return;
  }

  if (url.pathname.startsWith("/_next/static/") || PRECACHE_URLS.includes(url.pathname)) {
    event.respondWith(cacheFirst(request, event));
  }
});

const DEFAULT_NOTIFICATION_ICON = "/icons/icon-192.png";

function resolveNotificationIcon(icon) {
  if (typeof icon !== "string" || !icon) return DEFAULT_NOTIFICATION_ICON;
  try {
    const candidate = new URL(icon, self.location.origin);
    if (
      candidate.origin === self.location.origin
      && (candidate.pathname.startsWith("/app-icons/") || candidate.pathname.startsWith("/icons/"))
    ) {
      return `${candidate.pathname}${candidate.search}`;
    }
  } catch {
    // Fall back to the stock icon when the payload value is malformed.
  }
  return DEFAULT_NOTIFICATION_ICON;
}

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    // Ignore malformed or missing push payloads.
  }
  const { title, body, url, tag, sentAt, icon } = payload;
  if (typeof title !== "string" || !title || typeof body !== "string" || !body) return;

  // iOS revokes the subscription if a push completes without a notification.
  event.waitUntil(showPushNotification(title, body, url, tag, sentAt, icon));
});

async function showPushNotification(title, body, url, tag, sentAt, icon) {
  const shownAt = Date.now();
  const timestamp = typeof sentAt === "number" && Number.isFinite(sentAt) && sentAt > 0 ? sentAt : undefined;
  const notificationIcon = resolveNotificationIcon(icon);
  const hasTag = typeof tag === "string" && tag;
  let renotify = true;
  if (hasTag) {
    try {
      const existing = await self.registration.getNotifications({ tag });
      renotify = !existing.some((notification) => {
        const previous = notification.data?.shownAt;
        return typeof previous === "number" && shownAt >= previous && shownAt - previous < 10000;
      });
    } catch {
      // Listing is optional; failure must not stop the notification iOS requires.
    }
  }
  return self.registration.showNotification(title, {
    body,
    icon: notificationIcon,
    badge: notificationIcon,
    data: { url: typeof url === "string" && url ? url : "/", shownAt },
    ...(timestamp !== undefined ? { timestamp } : {}),
    ...(hasTag ? { tag, renotify } : {}),
  });
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  const requestedUrl = typeof event.notification.data?.url === "string"
    ? event.notification.data.url
    : "/";
  let targetUrl = new URL("/", self.location.origin);
  try {
    const candidate = new URL(requestedUrl, self.location.origin);
    if (candidate.origin === self.location.origin) targetUrl = candidate;
  } catch {
    // Keep the root URL when notification data is malformed.
  }

  event.waitUntil(focusOrOpenWindow(targetUrl.href));
});

async function focusOrOpenWindow(targetUrl) {
  const windowClients = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  const exactClient = windowClients.find((client) => client.url === targetUrl);
  const candidates = exactClient
    ? [exactClient, ...windowClients.filter((client) => client !== exactClient)]
    : windowClients;

  for (const client of candidates) {
    try {
      const targetClient = client.url === targetUrl
        ? client
        : (await client.navigate(targetUrl)) ?? client;
      await targetClient.focus();
      return;
    } catch {
      // The window may have closed between matchAll and focus; try the next one.
    }
  }

  await self.clients.openWindow(targetUrl);
}

async function cacheFirst(request, event) {
  const cached = await caches.match(request);
  if (cached) return cached;

  // A cache miss must not wait on an upstream that never answers.
  const response = await fetchWithTimeout(request);
  if (response.ok && response.type === "basic") {
    const copy = response.clone();
    event.waitUntil(
      caches.open(STATIC_CACHE).then((cache) => cache.put(request, copy)).catch(() => {
        // A failed cache write costs a re-fetch, not a failed page load.
      }),
    );
  }
  return response;
}
