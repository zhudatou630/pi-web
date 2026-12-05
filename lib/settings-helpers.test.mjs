import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// === settings-cache.test.mjs ===
{
const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { getJson, peekJson, prefetchSettings, revalidateSettings, settingsUrls } = await jiti.import("./settings-cache.ts");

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
}

// === settings-navigation.test.mjs ===
{
const jiti = createJiti(import.meta.url);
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
}
