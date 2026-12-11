import assert from "node:assert/strict";
import test from "node:test";

const listeners = new Map();
globalThis.self = {
  location: {
    href: "https://pi.test/sw.js?v=test",
    origin: "https://pi.test",
  },
  addEventListener: (type, listener) => listeners.set(type, listener),
  clients: null,
};

await import("./sw.js");

function dispatchNotificationClick(data) {
  let pending;
  let closed = false;
  listeners.get("notificationclick")({
    notification: {
      data,
      close: () => { closed = true; },
    },
    waitUntil: (promise) => { pending = promise; },
  });
  return { pending, wasClosed: () => closed };
}

function dispatchPush(payload, clients, getNotifications = async () => []) {
  let pending;
  const shown = [];
  self.clients = {
    matchAll: async () => clients,
    openWindow: async () => assert.fail("push must not open windows"),
  };
  self.registration = {
    getNotifications,
    showNotification: async (title, options) => { shown.push({ title, options }); },
  };
  listeners.get("push")({
    data: { json: () => payload },
    waitUntil: (promise) => { pending = promise; },
  });
  return { pending, shown };
}

test("push always shows a notification, even when a window is visible", async () => {
  const event = dispatchPush(
    {
      title: "Session complete",
      body: "Task finished.",
      url: "/?session=session-1",
      tag: "pi-session-complete:session-1",
    },
    [
      { url: "https://pi.test/?session=other", visibilityState: "hidden" },
      { url: "https://pi.test/?session=session-1", visibilityState: "visible" },
    ],
  );
  await event.pending;

  assert.equal(event.shown.length, 1);
  const shownAt = event.shown[0].options.data.shownAt;
  assert.equal(typeof shownAt, "number");
  assert.deepEqual(event.shown, [{
    title: "Session complete",
    options: {
      body: "Task finished.",
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
      data: { url: "/?session=session-1", shownAt },
      tag: "pi-session-complete:session-1",
      renotify: true,
    },
  }]);
});

test("push quietly replaces a recent same-tag notification but alerts for older or invalid timestamps", async () => {
  const tag = "pi-session-complete:session-1";
  const payload = { title: "Complete", body: "Done", url: "/?session=session-1", tag };
  for (const [age, expected] of [[600, false], [9999, false], [10000, true], [60000, true], [-1, true], [NaN, true]]) {
    const now = Date.now();
    const originalNow = Date.now;
    Date.now = () => now;
    try {
      const event = dispatchPush(payload, [], async (options) => {
        assert.deepEqual(options, { tag });
        return [{ tag, data: { shownAt: now - age } }];
      });
      await event.pending;
      assert.equal(event.shown.length, 1, "iOS requires a display for every push");
      assert.equal(event.shown[0].options.renotify, expected, `age ${age}`);
      assert.equal(event.shown[0].options.icon, "/icons/icon-192.png");
      assert.equal(event.shown[0].options.badge, "/icons/icon-192.png");
    } finally { Date.now = originalNow; }
  }
  for (const listing of [async () => [{ data: {} }], async () => { throw new Error("unavailable"); }]) {
    const event = dispatchPush(payload, [], listing);
    await event.pending;
    assert.equal(event.shown[0].options.renotify, true);
  }
  const noTag = dispatchPush({ title: "Notice", body: "Done" }, [], () => assert.fail("untagged notices need no lookup"));
  await noTag.pending;
  assert.equal(noTag.shown.length, 1);
  assert.equal(noTag.shown[0].options.renotify, undefined);
  assert.equal(noTag.shown[0].options.data.url, "/");
});

for (const order of [["push", "page"], ["page", "push"]]) {
  test(`completion notifications alert once for ${order.join(" then ")}`, async (t) => {
    const { showBrowserNotification } = await import("../lib/browser-notifications.ts");
    let now = 100000;
    t.mock.method(Date, "now", () => now);
    const shown = [];
    const tray = new Map();
    const tag = "pi-session-complete:session-1";
    const payload = { title: "Complete", body: "Done", url: "/?session=session-1", tag };
    const registration = {
      async getNotifications(options) {
        assert.deepEqual(options, { tag });
        return tray.has(tag) ? [tray.get(tag)] : [];
      },
      async showNotification(title, options) {
        shown.push({ title, ...options });
        tray.set(options.tag, options);
      },
    };
    self.registration = registration;
    const page = () => showBrowserNotification({ ...payload, sessionUrl: payload.url, onClick() {} }, {
      getServiceWorkerRegistration: async () => registration,
      createWindowNotification: () => assert.fail("service worker owns delivery"),
    });
    for (const delivery of order) {
      if (delivery === "page") assert.equal(await page(), "service-worker");
      else {
        let pending;
        listeners.get("push")({ data: { json: () => payload }, waitUntil: (promise) => { pending = promise; } });
        await pending;
      }
      now += 600;
    }
    assert.deepEqual(shown.map((notice) => notice.renotify), [true, false]);
    assert.equal(shown.length, 2, "both deliveries still display, including every iOS push");
    for (const notice of shown) {
      assert.equal(notice.tag, tag);
      assert.equal(notice.icon, "/icons/icon-192.png");
      assert.equal(notice.badge, "/icons/icon-192.png");
      assert.equal(notice.data.url, payload.url);
      assert.equal(typeof notice.data.shownAt, "number");
    }
    now += 10000;
    await page();
    assert.equal(shown[2].renotify, true, "a later completion alerts again");
  });
}

test("push passes valid sentAt as notification timestamp and ignores invalid ones", async () => {
  const withTime = dispatchPush({
    title: "Digest",
    body: "Task finished.",
    url: "/?session=session-1",
    tag: "pi-routine:r1",
    sentAt: 1700000000000,
  }, []);
  await withTime.pending;
  assert.equal(withTime.shown[0].options.timestamp, 1700000000000);

  for (const sentAt of [undefined, 0, -5, "1700000000000", NaN]) {
    const withoutTime = dispatchPush({ title: "Digest", body: "Done", sentAt }, []);
    await withoutTime.pending;
    assert.equal("timestamp" in withoutTime.shown[0].options, false);
  }
});

test("push follows a valid same-origin custom icon and falls back for invalid ones", async () => {
  const custom = dispatchPush({
    title: "Session complete",
    body: "Task finished.",
    icon: "/app-icons/192.png?v=a1b2c3d4e5",
  }, []);
  await custom.pending;
  assert.equal(custom.shown[0].options.icon, "/app-icons/192.png?v=a1b2c3d4e5");
  assert.equal(custom.shown[0].options.badge, "/app-icons/192.png?v=a1b2c3d4e5");

  for (const badIcon of [
    "",
    42,
    "https://evil.example/app-icons/192.png?v=abc",
    "//evil.example/app-icons/192.png",
    "javascript:alert(1)",
    "/api/sessions",
  ]) {
    const fallback = dispatchPush({ title: "Notice", body: "Done", icon: badIcon }, []);
    await fallback.pending;
    assert.equal(fallback.shown[0].options.icon, "/icons/icon-192.png", String(badIcon));
    assert.equal(fallback.shown[0].options.badge, "/icons/icon-192.png", String(badIcon));
  }
});

test("push ignores malformed payloads", async () => {
  const event = dispatchPush(
    { title: "", body: 42 },
    [],
  );
  await event.pending;

  assert.deepEqual(event.shown, []);
});

test("notification click focuses an existing client at the session URL", async () => {
  const calls = [];
  const focusedClient = {
    url: "https://pi.test/?session=session-1",
    focus: async () => { calls.push("focus"); },
    navigate: async () => assert.fail("exact client should not navigate"),
  };
  self.clients = {
    matchAll: async () => [focusedClient],
    openWindow: async () => assert.fail("existing client should be reused"),
  };

  const event = dispatchNotificationClick({ url: "/?session=session-1" });
  await event.pending;

  assert.equal(event.wasClosed(), true);
  assert.deepEqual(calls, ["focus"]);
});

test("notification click navigates an existing client to the session", async () => {
  const calls = [];
  const navigatedClient = {
    focus: async () => { calls.push("focus"); },
  };
  const existingClient = {
    url: "https://pi.test/?session=other-session",
    navigate: async (url) => {
      calls.push(["navigate", url]);
      return navigatedClient;
    },
    focus: async () => assert.fail("the navigated client should be focused"),
  };
  self.clients = {
    matchAll: async () => [existingClient],
    openWindow: async () => assert.fail("existing client should be reused"),
  };

  const event = dispatchNotificationClick({ url: "/?session=session-1" });
  await event.pending;

  assert.deepEqual(calls, [
    ["navigate", "https://pi.test/?session=session-1"],
    "focus",
  ]);
});

test("notification click opens a window and rejects cross-origin targets", async () => {
  const opened = [];
  self.clients = {
    matchAll: async () => [],
    openWindow: async (url) => { opened.push(url); },
  };

  const event = dispatchNotificationClick({ url: "https://example.com/redirect" });
  await event.pending;

  assert.deepEqual(opened, ["https://pi.test/"]);
});

test("a dead upstream cannot hang navigation or a static-asset miss", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const previous = globalThis.caches;
  t.after(() => { globalThis.caches = previous; });
  const fallback = new Response("offline");
  globalThis.caches = { match: async (request) => request === "/offline.html" ? fallback : undefined };
  const signals = [];
  t.mock.method(globalThis, "fetch", (_request, { signal }) => new Promise((_resolve, reject) => {
    signals.push(signal);
    signal.addEventListener("abort", () => reject(signal.reason));
  }));
  let navigation;
  listeners.get("fetch")({
    request: { url: "https://pi.test/", method: "GET", mode: "navigate" },
    respondWith: (response) => { navigation = response; },
  });
  const asset = assert.rejects(dispatchStaticFetch().response, { name: "AbortError" });
  await Promise.resolve();
  assert.equal(signals.length, 2);
  t.mock.timers.tick(7999);
  assert.ok(signals.every((signal) => !signal.aborted));
  t.mock.timers.tick(1);
  assert.equal(await navigation, fallback);
  await asset;

  t.mock.method(globalThis, "fetch", async (_request, { signal }) => {
    signals.push(signal);
    return new Response("headers arrived");
  });
  assert.equal(await (await dispatchStaticFetch().response).text(), "headers arrived");
  t.mock.timers.tick(8000);
  assert.equal(signals.at(-1).aborted, false, "the timeout does not abort a body after headers arrive");
});

function dispatchStaticFetch() {
  let response;
  const writes = [];
  listeners.get("fetch")({
    request: { url: "https://pi.test/_next/static/chunk.js", method: "GET" },
    respondWith: (promise) => { response = promise; },
    waitUntil: (promise) => writes.push(promise),
  });
  return { response, writes };
}

for (const cacheOperation of ["open", "put"]) {
  test(`a static miss responds before cache.${cacheOperation} finishes`, async (t) => {
    const previousCaches = globalThis.caches;
    t.after(() => { globalThis.caches = previousCaches; });
    const response = { ok: true, type: "basic", clone: () => ({}) };
    t.mock.method(globalThis, "fetch", async () => response);
    globalThis.caches = {
      match: async () => undefined,
      open: () => cacheOperation === "open" ? new Promise(() => {}) : Promise.resolve({ put: () => new Promise(() => {}) }),
    };
    const event = dispatchStaticFetch();
    let timer;
    try {
      assert.equal(await Promise.race([
        event.response,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("response blocked on cache write")), 500); }),
      ]), response);
      assert.equal(event.writes.length, 1);
    } finally {
      clearTimeout(timer);
    }
  });
}

test("a failed background cache write does not reject the static response", async (t) => {
  const previousCaches = globalThis.caches;
  t.after(() => { globalThis.caches = previousCaches; });
  const response = { ok: true, type: "basic", clone: () => ({}) };
  t.mock.method(globalThis, "fetch", async () => response);
  globalThis.caches = { match: async () => undefined, open: async () => ({ put: async () => { throw new Error("quota"); } }) };
  const event = dispatchStaticFetch();
  assert.equal(await event.response, response);
  await Promise.all(event.writes);
});

test("install precaches offline assets but not the runtime manifest", async (t) => {
  const previousCaches = globalThis.caches;
  t.after(() => { globalThis.caches = previousCaches; });
  let precached;
  globalThis.caches = { open: async () => ({ addAll: async (urls) => { precached = urls; } }) };
  self.skipWaiting = async () => {};
  let pending;
  listeners.get("install")({ waitUntil: (promise) => { pending = promise; } });
  await pending;
  assert.deepEqual(precached, [
    "/offline.html",
    "/icons/icon-192.png",
    "/icons/icon-512.png",
    "/icons/apple-touch-icon.png",
  ]);
});

test("manifest requests bypass the worker, with query strings and in navigation mode", () => {
  for (const path of ["/manifest.webmanifest", "/manifest.webmanifest?v=old"]) {
    for (const mode of ["cors", "navigate"]) {
      let responded = false;
      listeners.get("fetch")({
        request: { url: `https://pi.test${path}`, method: "GET", mode },
        respondWith: () => { responded = true; },
        waitUntil: () => {},
      });
      assert.equal(responded, false, `${mode} ${path} must reach the network`);
    }
  }
});

test("activate purges the manifest an earlier worker cached, query variants included", async (t) => {
  const previous = { caches: globalThis.caches, clients: self.clients };
  t.after(() => { globalThis.caches = previous.caches; self.clients = previous.clients; });
  const deleted = [];
  globalThis.caches = {
    keys: async () => [],
    open: async (name) => ({ delete: async (url, options) => { deleted.push([name, url, options]); return true; } }),
  };
  self.clients = { claim: async () => {} };
  let pending;
  listeners.get("activate")({ waitUntil: (promise) => { pending = promise; } });
  await pending;
  assert.deepEqual(deleted, [["pi-web-static-test", "/manifest.webmanifest", { ignoreSearch: true }]]);
});
