import assert from "node:assert/strict";
import test, { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { createJiti } from "jiti";
import { makeJiti } from "./__fixtures__/test-helpers.mjs";
import { NextRequest } from "next/server.js";
import { safeLoginDestination } from "./web-auth-login-destination.ts";
import { AUTH_THROTTLE_RESET_AFTER_MS, getAuthRetryAfterMs, recordAuthFailure, recordAuthSuccess, retryAfterSeconds } from "./web-auth-throttle.ts";

// web-auth
const {
  isWebPasswordEnabled, isValidBasicAuthorization, isValidWebSessionToken, PI_WEB_SESSION_MAX_AGE,
} = await import("./web-auth.ts");

function authorization(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
}

test("enables password authentication only for a non-empty configured password", () => {
  assert.equal(isWebPasswordEnabled(undefined), false);
  assert.equal(isWebPasswordEnabled(""), false);
  assert.equal(isWebPasswordEnabled("secret"), true);
});

test("accepts only the fixed pi username and configured password", () => {
  assert.equal(isValidBasicAuthorization(authorization("pi", "secret"), "secret"), true);
  assert.equal(isValidBasicAuthorization(authorization("admin", "secret"), "secret"), false);
  assert.equal(isValidBasicAuthorization(authorization("pi", "wrong"), "secret"), false);
});

test("supports UTF-8 passwords and colons in the password", () => {
  const password = "口令:with:colons";
  assert.equal(isValidBasicAuthorization(authorization("pi", password), password), true);
});

test("rejects missing, malformed, and non-canonical authorization values", () => {
  const valid = authorization("pi", "secret");
  assert.equal(isValidBasicAuthorization(null, "secret"), false);
  assert.equal(isValidBasicAuthorization("Bearer token", "secret"), false);
  assert.equal(isValidBasicAuthorization("Basic !!!", "secret"), false);
  assert.equal(isValidBasicAuthorization(`${valid}!`, "secret"), false);
  assert.equal(isValidBasicAuthorization(
    `Basic ${Buffer.from("missing-separator", "utf8").toString("base64")}`,
    "secret",
  ), false);
});

test("does not authenticate when password protection is disabled", () => {
  assert.equal(isValidBasicAuthorization(authorization("pi", ""), ""), false);
  assert.equal(isValidBasicAuthorization(authorization("pi", "secret"), undefined), false);
});

test("creates signed sessions that expire and cannot be altered", () => {
  const now = Date.UTC(2026, 8, 7);
  const token = createWebSessionToken("secret", now, "a".repeat(32));
  assert.equal(isValidWebSessionToken(token, "secret", now), true);
  assert.equal(isValidWebSessionToken(token, "wrong", now), false);
  assert.equal(isValidWebSessionToken(`${token.slice(0, -1)}0`, "secret", now), false);
  assert.equal(isValidWebSessionToken(token, "secret", now + PI_WEB_SESSION_MAX_AGE * 1000), false);
});

// web-auth-login-destination
const origin = "https://localhost:32123";
test("login returns to same-origin paths, queries and hashes", () => {
  assert.equal(safeLoginDestination("/?session=abc", origin), `${origin}/?session=abc`);
  assert.equal(safeLoginDestination("/?cwd=%2Fhome%2Fpi#top", origin), `${origin}/?cwd=%2Fhome%2Fpi#top`);
});
test("login rejects URL-parser cross-origin tricks and malformed destinations", () => {
  for (const next of [null, "", "session", "https://evil.example/", "javascript:alert(1)", "//evil.example", "/\\evil.example", "/\\/evil.example", "/\t/evil.example", "/\n/evil.example", "/\r/evil.example", "/\\\tevil.example", "//["]) {
    assert.equal(safeLoginDestination(next, origin), "/", JSON.stringify(next));
  }
});

// web-auth-throttle
afterEach(() => recordAuthSuccess());
test("backoff doubles to 60s, outwaiting a block does not reset it, 5 idle minutes do", () => {
  recordAuthSuccess();
  let now = Date.now();
  for (const delay of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
    assert.equal(getAuthRetryAfterMs(now), 0);
    assert.equal(recordAuthFailure(now), delay);
    assert.equal(getAuthRetryAfterMs(now + 1), delay - 1);
    now += delay;
  }
  now += AUTH_THROTTLE_RESET_AFTER_MS;
  assert.equal(getAuthRetryAfterMs(now), 0);
  assert.equal(recordAuthFailure(now), 1000);
  recordAuthSuccess();
  assert.equal(getAuthRetryAfterMs(now), 0);
  assert.equal(retryAfterSeconds(1001), 2);
  assert.equal(retryAfterSeconds(1), 1);
});
test("independent module instances share Symbol.for state", async () => {
  const other = await import(`./web-auth-throttle.ts?instance=${Date.now()}`);
  recordAuthSuccess();
  recordAuthFailure();
  assert.ok(other.getAuthRetryAfterMs() > 0);
  other.recordAuthSuccess();
  assert.equal(getAuthRetryAfterMs(), 0);
});

const originalPassword = process.env.PI_WEB_PASSWORD;
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false, });
const { proxy } = await jiti.import("../proxy.ts");
const { createWebSessionToken } = await jiti.import("./web-auth.ts");
const { GET, POST } = await jiti.import("../app/api/web-auth/route.ts");

describe("web auth proxy", () => {
  beforeEach(() => recordAuthSuccess());

  before(() => { process.env.PI_WEB_PASSWORD = "secret"; });
  after(() => {
    recordAuthSuccess();
    if (originalPassword === undefined) delete process.env.PI_WEB_PASSWORD;
    else process.env.PI_WEB_PASSWORD = originalPassword;
  });

  function request(path, headers = {}) {
    return new NextRequest(`http://localhost${path}`, { headers: { Host: "localhost", ...headers }, });
  }

  it("redirects page navigation to the login page and preserves its query", () => {
    const response = proxy(request("/?session=abc"));
    assert.equal(response.status, 307);
    assert.equal(response.headers.get("location"), "http://localhost/login?next=%2F%3Fsession%3Dabc");
  });

  it("accepts a signed session for pages", () => {
    const token = createWebSessionToken("secret");
    const response = proxy(request("/", { Cookie: `pi_web_session=${token}` }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-middleware-next"), "1");
  });

  it("keeps Basic Auth compatibility for APIs but not pages", () => {
    const authorization = `Basic ${Buffer.from("pi:secret").toString("base64")}`;
    assert.equal(proxy(request("/api/sessions", { Authorization: authorization })).status, 200);
    assert.equal(proxy(request("/", { Authorization: authorization })).status, 307);
    assert.equal(proxy(request("/api/sessions")).status, 401);
  });

  it("leaves the login endpoint reachable without a session", () => {
    assert.equal(proxy(request("/login")).status, 200);
    assert.equal(proxy(request("/api/web-auth")).status, 200);
  });

  function basic(password) { return `Basic ${Buffer.from(`pi:${password}`).toString("base64")}`; }
  function login(password, cookie) {
    return new NextRequest("http://localhost/api/web-auth", {
      method: "POST",
      headers: { Host: "localhost", "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify({ password }),
    });
  }

  it("Basic and form failures block each other, including correct guesses and the GET oracle", async () => {
    assert.equal(proxy(request("/api/sessions", { Authorization: basic("guess") })).status, 401);
    assert.ok(getAuthRetryAfterMs() > 0);
    assert.equal((await POST(login("secret"))).status, 429);
    for (const path of ["/api/sessions", "/api/web-auth"]) {
      const response = proxy(request(path, { Authorization: basic("secret") }));
      assert.equal(response.status, 429);
      assert.equal(response.headers.get("retry-after"), "1");
      assert.equal(response.headers.get("cache-control"), "no-store");
    }
    recordAuthSuccess();
    assert.equal((await POST(login("guess"))).status, 401);
    assert.equal(proxy(request("/api/web-auth", { Authorization: basic("secret") })).status, 429);
  });

  it("GET web-auth guesses pass through the proxy throttle", async () => {
    const first = request("/api/web-auth", { Authorization: basic("guess") });
    assert.equal(proxy(first).status, 200);
    assert.deepEqual(await (await GET(first)).json(), { enabled: true, authenticated: false });
    assert.ok(getAuthRetryAfterMs() > 0);
    assert.equal(proxy(request("/api/web-auth", { Authorization: basic("guess-2") })).status, 429);
  });

  it("valid cookies bypass blocked guesses for APIs, auth status and form login", async () => {
    recordAuthFailure();
    const cookie = `pi_web_session=${createWebSessionToken("secret")}`;
    for (const path of ["/", "/api/sessions", "/api/web-auth"]) {
      assert.equal(proxy(request(path, { Authorization: basic("guess"), Cookie: cookie })).status, 200);
    }
    assert.deepEqual(await (await GET(request("/api/web-auth", { Cookie: cookie }))).json(), { enabled: true, authenticated: true });
    assert.equal((await POST(login("secret", cookie))).status, 200);
  });

  it("non-Basic headers are not guesses and Basic success never resets earlier failures", () => {
    assert.equal(proxy(request("/api/sessions", { Authorization: "Bearer token" })).status, 401);
    assert.equal(getAuthRetryAfterMs(), 0);
    recordAuthFailure(Date.now() - 2_000);
    assert.equal(proxy(request("/api/sessions", { Authorization: basic("secret") })).status, 200);
    assert.equal(proxy(request("/api/sessions", { Authorization: basic("guess") })).status, 401);
    assert.ok(getAuthRetryAfterMs() > 1_000);
  });

  it("concurrent form guesses cannot pass the gate before the body is read", async () => {
    const responses = await Promise.all([POST(login("guess")), POST(login("secret"))]);
    assert.deepEqual(responses.map((response) => response.status), [401, 429]);
  });

  it("lets an HTML preview's token paths through without the session cookie", () => {
    const token = "a".repeat(32);
    assert.equal(proxy(request(`/api/html-preview/${token}/docs/a.png`, { "Sec-Fetch-Site": "cross-site" })).status, 200);
    assert.equal(proxy(new NextRequest("http://localhost/api/html-preview", {
      method: "POST",
      headers: { Host: "localhost" },
    })).status, 401);
  });
});

// web-push
{
const webpush = (await import("web-push")).default;
const {
  createWebPushNotifier,
  localeText,
  PUSH_OPTIONS,
  PUSH_TTL_ALERT_SECONDS,
  PUSH_TTL_COMPLETION_SECONDS,
  pushTopicForTag,
  vapidSubject,
} = await createJiti(import.meta.url).import("./web-push.ts");

function makeEnvironment({ initialState = null, errorFor = () => null, notificationIcon = null } = {}) {
  let state = initialState;
  let saved = null;
  const sent = [];
  const env = {
    send: async (subscription, payload, vapidKeys, options) => {
      sent.push({ subscription, payload, vapidKeys, options });
      const error = errorFor(subscription);
      if (error) throw error;
    },
    loadState: () => state,
    saveState: (s) => { saved = s; },
    generateVapidKeys: () => ({ publicKey: "pub-key", privateKey: "priv-key" }),
    getNotificationIcon: () => notificationIcon,
  };
  return { notifier: createWebPushNotifier(env), sent, getSaved: () => saved };
}

const SUB_EN = { endpoint: "https://push.example.com/en", keys: { p256dh: "p256dh-en", auth: "auth-en" }, locale: "en" };
const SUB_ZH = { endpoint: "https://push.example.com/zh", keys: { p256dh: "p256dh-zh", auth: "auth-zh" }, locale: "zh-CN" };

test("generates and persists VAPID keys when no state exists", () => {
  const { notifier, getSaved } = makeEnvironment();
  assert.equal(notifier.getVapidPublicKey(), "pub-key");
  assert.deepEqual(getSaved(), { vapidKeys: { publicKey: "pub-key", privateKey: "priv-key" }, subscriptions: [], });
});

test("reuses persisted VAPID keys", () => {
  const { notifier } = makeEnvironment({
    initialState: { vapidKeys: { publicKey: "persisted-pub", privateKey: "persisted-priv" }, subscriptions: [] },
  });
  assert.equal(notifier.getVapidPublicKey(), "persisted-pub");
});

test("addSubscription upserts by endpoint and persists", () => {
  const { notifier, getSaved } = makeEnvironment();

  notifier.addSubscription(SUB_EN);
  notifier.addSubscription(SUB_ZH);
  notifier.addSubscription({ ...SUB_EN, locale: "zh-CN" });

  const saved = getSaved();
  assert.equal(saved.subscriptions.length, 2);
  const updated = saved.subscriptions.find((s) => s.endpoint === SUB_EN.endpoint);
  assert.equal(updated.locale, "zh-CN");
});

test("addSubscription persists even after getVapidPublicKey already saved", () => {
  const { notifier, getSaved } = makeEnvironment();
  notifier.getVapidPublicKey(); // first save
  notifier.addSubscription(SUB_EN);
  assert.equal(getSaved().subscriptions.length, 1);
});

test("removeSubscription deletes only the matching endpoint and skips writes when absent", () => {
  const { notifier, getSaved } = makeEnvironment({
    initialState: { vapidKeys: { publicKey: "pub", privateKey: "priv" }, subscriptions: [SUB_EN, SUB_ZH] },
  });

  notifier.removeSubscription("https://push.example.com/missing");
  assert.equal(getSaved(), null);

  notifier.removeSubscription(SUB_EN.endpoint);
  assert.deepEqual(getSaved().subscriptions.map((s) => s.endpoint), [SUB_ZH.endpoint]);
});

test("notifySessionComplete sends localized payloads with sentAt, TTL, and Topic", async (t) => {
  t.mock.method(Date, "now", () => 1700000000000);
  const { notifier, sent } = makeEnvironment();
  notifier.addSubscription(SUB_EN);
  notifier.addSubscription(SUB_ZH);

  await notifier.notifySessionComplete("session-1", "My session", false);

  assert.equal(sent.length, 2);
  const en = sent.find((s) => s.subscription.endpoint === SUB_EN.endpoint);
  const zh = sent.find((s) => s.subscription.endpoint === SUB_ZH.endpoint);
  const expectedTag = "pi-session-complete:session-1";
  const expectedTopic = pushTopicForTag(expectedTag);
  assert.deepEqual(JSON.parse(en.payload), {
    title: "My session",
    body: "Task finished.",
    url: "/?session=session-1",
    tag: expectedTag,
    sentAt: 1700000000000,
  });
  assert.deepEqual(JSON.parse(zh.payload), {
    title: "My session",
    body: "任务已完成。",
    url: "/?session=session-1",
    tag: expectedTag,
    sentAt: 1700000000000,
  });
  assert.deepEqual(en.options, { TTL: PUSH_TTL_COMPLETION_SECONDS, urgency: "high", topic: expectedTopic });
});

test("notify forwards custom TTL and logs non-404/410 errors without pruning", async (t) => {
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args.join(" ")));
  const { notifier, sent, getSaved } = makeEnvironment({
    errorFor: (subscription) => subscription.endpoint === SUB_ZH.endpoint ? { statusCode: 503 } : null,
  });
  notifier.addSubscription(SUB_EN);
  notifier.addSubscription(SUB_ZH);

  await notifier.notify(() => ({ title: "Alert", body: "Failed" }), "/?routines=r1", "pi-routine:r1", { ttlSeconds: PUSH_TTL_ALERT_SECONDS });

  assert.equal(sent[0].options.TTL, PUSH_TTL_ALERT_SECONDS);
  assert.equal(sent[0].options.topic, pushTopicForTag("pi-routine:r1"));
  assert.equal(getSaved().subscriptions.length, 2);
  assert.ok(logged.some((line) => line.includes("503")));
});

test("notify includes custom notification icon in payload and omits it for stock", async (t) => {
  t.mock.method(Date, "now", () => 1700000000000);
  const custom = makeEnvironment({ notificationIcon: "/app-icons/192.png?v=a1b2c3d4e5" });
  custom.notifier.addSubscription(SUB_EN);
  await custom.notifier.notifySessionComplete("session-1", "My session", false);
  assert.equal(JSON.parse(custom.sent[0].payload).icon, "/app-icons/192.png?v=a1b2c3d4e5");

  const stock = makeEnvironment({ notificationIcon: null });
  stock.notifier.addSubscription(SUB_EN);
  await stock.notifier.notifySessionComplete("session-1", "My session", false);
  assert.equal("icon" in JSON.parse(stock.sent[0].payload), false);
});

test("notifySessionComplete says a failed run stopped with an error", async (t) => {
  t.mock.method(Date, "now", () => 1700000000000);
  const { notifier, sent } = makeEnvironment();
  notifier.addSubscription(SUB_ZH);
  await notifier.notifySessionComplete("session-1", "First prompt", true);
  assert.deepEqual(JSON.parse(sent[0].payload), {
    title: "First prompt",
    body: "任务因出错而停止。",
    url: "/?session=session-1",
    tag: "pi-session-complete:session-1",
    sentAt: 1700000000000,
  });
});

test("notifySessionComplete prunes subscriptions dropped by the push service", async () => {
  const { notifier, sent, getSaved } = makeEnvironment({
    errorFor: (subscription) => subscription.endpoint === SUB_ZH.endpoint ? { statusCode: 410 } : null,
  });
  notifier.addSubscription(SUB_EN);
  notifier.addSubscription(SUB_ZH);
  await notifier.notifySessionComplete("session-1", "My session", false);
  assert.equal(sent.length, 2);
  const saved = getSaved();
  assert.deepEqual(saved.subscriptions.map((s) => s.endpoint), [SUB_EN.endpoint]);
});

test("localeText falls back to English for unknown locales", () => {
  assert.equal(localeText("zh-CN", "i18n.taskFinished"), "任务已完成。");
  assert.equal(localeText("ja", "i18n.taskFinished"), "Task finished.");
  assert.equal(localeText("en", "i18n.taskFailed"), "Task stopped with an error.");
});

test("push uses immediate urgency, bounded TTLs, and RFC 8030 Topic accepted by web-push", () => {
  assert.equal(PUSH_OPTIONS.urgency, "high");
  assert.equal(PUSH_OPTIONS.TTL, PUSH_TTL_COMPLETION_SECONDS);
  assert.equal(PUSH_TTL_COMPLETION_SECONDS, 3600);
  assert.equal(PUSH_TTL_ALERT_SECONDS, 86400);

  const topic = pushTopicForTag("pi-session-complete:550e8400-e29b-41d4-a716-446655440000");
  assert.match(topic, /^[A-Za-z0-9\-_]{1,32}$/);
  const keys = webpush.generateVAPIDKeys();
  const details = webpush.generateRequestDetails(
    { endpoint: "https://push.example.com/sub" },
    null,
    { vapidDetails: { subject: vapidSubject(), ...keys }, TTL: PUSH_OPTIONS.TTL, urgency: PUSH_OPTIONS.urgency, topic },
  );
  assert.equal(details.headers.Topic, topic);
  assert.equal(details.headers.TTL, PUSH_TTL_COMPLETION_SECONDS);
  assert.equal(details.headers.Urgency, "high");
});

test("vapidSubject defaults to a valid https URL, not mailto:localhost", () => {
  const subject = vapidSubject();
  assert.doesNotMatch(subject, /@localhost$/);
  assert.ok(subject.startsWith("https://") || subject.startsWith("mailto:"), subject);
});

test("DELETE /api/push/subscribe validates endpoint and removes matching subscription", async (t) => {
  const removed = [];
  const previous = globalThis.__piWebPushNotifier;
  globalThis.__piWebPushNotifier = Promise.resolve({ removeSubscription: (endpoint) => removed.push(endpoint) });
  t.after(() => { globalThis.__piWebPushNotifier = previous; });

  const { DELETE } = await makeJiti(import.meta.url).import("../app/api/push/subscribe/route.ts");
  const badJson = await DELETE(new Request("http://localhost/api/push/subscribe", { method: "DELETE", body: "{" }));
  assert.equal(badJson.status, 400);

  const badEndpoint = await DELETE(new Request("http://localhost/api/push/subscribe", {
    method: "DELETE",
    body: JSON.stringify({ endpoint: "http://insecure.example/sub" }),
  }));
  assert.equal(badEndpoint.status, 400);

  const ok = await DELETE(new Request("http://localhost/api/push/subscribe", {
    method: "DELETE",
    body: JSON.stringify({ endpoint: SUB_EN.endpoint }),
  }));
  assert.equal(ok.status, 200);
  assert.deepEqual(removed, [SUB_EN.endpoint]);
});
}
