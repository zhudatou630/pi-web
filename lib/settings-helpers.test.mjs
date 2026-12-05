import assert from "node:assert/strict";
import test from "node:test";
import { makeJiti } from "./__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);

// settings-cache
const uncachedJiti = makeJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { getJson, peekJson, prefetchSettings, revalidateSettings, settingsUrls } = await uncachedJiti.import("./settings-cache.ts");

test("settings cache: joins in-flight GETs, remembers replies, prefetches only gaps, revalidates all", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const calls = [];
  let version = 0;
  globalThis.fetch = async (url) => {
    calls.push(url);
    const v = ++version;
    return { ok: true, status: 200, json: async () => ({ v }) };
  };

  assert.equal(peekJson(settingsUrls.webAuth), undefined);
  const [a, b] = await Promise.all([getJson(settingsUrls.webAuth), getJson(settingsUrls.webAuth)]);
  assert.equal(calls.length, 1, "concurrent GETs share one request");
  assert.equal(a, b);
  assert.deepEqual(peekJson(settingsUrls.webAuth), { ok: true, status: 200, data: { v: 1 } });

  calls.length = 0;
  prefetchSettings(null);
  assert.ok(!calls.includes(settingsUrls.webAuth), "prefetch skips cached URLs");
  assert.ok(calls.includes(settingsUrls.modelsConfig));
  assert.ok(!calls.some((url) => url.includes("cwd=")), "no project URLs without a cwd");
  await new Promise((resolve) => setImmediate(resolve));

  calls.length = 0;
  revalidateSettings();
  assert.ok(calls.includes(settingsUrls.webAuth), "close refetches every cached reply");
  await new Promise((resolve) => setImmediate(resolve));
  assert.notDeepEqual(peekJson(settingsUrls.webAuth).data, { v: 1 });
});

// settings-navigation
const {
  getLastSettingsSection,
  getLastSettingsSelection,
  setLastSettingsSection,
  setLastSettingsSelection,
} = await jiti.import("./settings-navigation.ts");

function createStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem(key) {
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      values.set(key, value);
    },
  };
}

test("restores the last settings section and falls back without a project", () => {
  const storage = createStorage();

  setLastSettingsSection("models", storage);
  assert.equal(getLastSettingsSection(null, storage), "models");

  setLastSettingsSection("skills", storage);
  assert.equal(getLastSettingsSection("/project", storage), "skills");
  assert.equal(getLastSettingsSection(null, storage), "general");

  setLastSettingsSection("agents", storage);
  assert.equal(getLastSettingsSection("/project", storage), "agents");
});

test("keeps project settings selections isolated by cwd", () => {
  const storage = createStorage();

  setLastSettingsSelection("skills", "/one/skill.md", "/project-one", storage);
  setLastSettingsSelection("skills", "/two/skill.md", "/project-two", storage);

  assert.equal(getLastSettingsSelection("skills", "/project-one", storage), "/one/skill.md");
  assert.equal(getLastSettingsSelection("skills", "/project-two", storage), "/two/skill.md");
  assert.equal(getLastSettingsSelection("skills", "/project-three", storage), null);
});

test("shares the models selection globally", () => {
  const storage = createStorage();
  const selection = JSON.stringify({ type: "provider", name: "custom" });

  setLastSettingsSelection("models", selection, "/project-one", storage);

  assert.equal(getLastSettingsSelection("models", "/project-two", storage), selection);
  assert.equal(getLastSettingsSelection("models", null, storage), selection);
});

test("ignores malformed and unavailable browser storage", () => {
  const malformed = createStorage({ "pi-web:settings-navigation": "{" });
  const unavailable = {
    getItem() { throw new Error("blocked"); },
    setItem() { throw new Error("blocked"); },
  };

  assert.equal(getLastSettingsSection("/project", malformed), "general");
  assert.equal(getLastSettingsSelection("plugins", "/project", malformed), null);
  assert.equal(getLastSettingsSection("/project", unavailable), "general");
  assert.doesNotThrow(() => setLastSettingsSection("plugins", unavailable));
  assert.doesNotThrow(() => setLastSettingsSelection("plugins", "key", "/project", unavailable));
});

// auto-session-title-preference
const { isAutoSessionTitleEnabled, setAutoSessionTitleEnabled } = await jiti.import("./auto-session-title-preference.ts");

function installWindow() {
  const store = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key),
    },
  };
}

test("defaults to enabled when no preference is stored", () => {
  installWindow();
  assert.equal(isAutoSessionTitleEnabled(), true);
});

test("persists the preference", () => {
  installWindow();
  setAutoSessionTitleEnabled(false);
  assert.equal(isAutoSessionTitleEnabled(), false);
  setAutoSessionTitleEnabled(true);
  assert.equal(isAutoSessionTitleEnabled(), true);
});

test("defaults to enabled when window is unavailable (SSR)", () => {
  const original = globalThis.window;
  delete globalThis.window;
  try {
    assert.equal(isAutoSessionTitleEnabled(), true);
  } finally {
    if (original !== undefined) globalThis.window = original;
  }
});

// thinking-expansion-preference
const {
  isThinkingExpandedByDefault,
  setThinkingExpandedByDefault,
  THINKING_EXPANDED_EVENT,
} = await jiti.import("./thinking-expansion-preference.ts");

function expansionPreferenceInstallWindow() {
  const store = new Map();
  const listeners = new Set();
  const fakeWindow = {
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key),
    },
    addEventListener: (_type, handler) => listeners.add(handler),
    removeEventListener: (_type, handler) => listeners.delete(handler),
    dispatchEvent: (event) => {
      for (const handler of listeners) handler(event);
      return true;
    },
  };
  globalThis.window = fakeWindow;
  return { fakeWindow, listeners };
}

test("defaults to collapsed when no preference is stored", () => {
  expansionPreferenceInstallWindow();
  assert.equal(isThinkingExpandedByDefault(), false);
});

test("persists the preference and notifies listeners on change", () => {
  expansionPreferenceInstallWindow();
  let notified = 0;
  globalThis.window.addEventListener(THINKING_EXPANDED_EVENT, () => notified++);

  setThinkingExpandedByDefault(true);
  assert.equal(isThinkingExpandedByDefault(), true);
  assert.equal(notified, 1);

  setThinkingExpandedByDefault(false);
  assert.equal(isThinkingExpandedByDefault(), false);
  assert.equal(notified, 2);
});

test("returns false when window is unavailable (SSR)", () => {
  const original = globalThis.window;
  delete globalThis.window;
  try {
    assert.equal(isThinkingExpandedByDefault(), false);
  } finally {
    if (original !== undefined) globalThis.window = original;
  }
});

test("blocked storage falls back to collapsed, and a change still applies to this page", () => {
  const { fakeWindow } = expansionPreferenceInstallWindow();
  let notified = 0;
  fakeWindow.addEventListener(THINKING_EXPANDED_EVENT, () => notified++);
  Object.defineProperty(fakeWindow, "localStorage", {
    get() { throw new DOMException("blocked", "SecurityError"); },
  });
  assert.equal(isThinkingExpandedByDefault(), false);
  assert.doesNotThrow(() => setThinkingExpandedByDefault(true));
  assert.equal(isThinkingExpandedByDefault(), true, "the switch and the behavior agree");
  assert.equal(notified, 1);
});
