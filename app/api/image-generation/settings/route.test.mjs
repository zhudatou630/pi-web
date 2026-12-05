import assert from "node:assert/strict";
import { makeJiti, makeTempDir, jsonReq, readJson } from "../../../../lib/__fixtures__/test-helpers.mjs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const testAgentDir = makeTempDir(after, "pi-web-image-settings-route-");
process.env.PI_CODING_AGENT_DIR = testAgentDir;

const jiti = makeJiti(import.meta.url, { moduleCache: false });
const { GET, PUT } = await jiti.import("./route.ts");
const { POST } = await jiti.import("./connections/route.ts");
const { GET: popupGET } = await jiti.import("../route.ts");
const { allowFileRoot } = await jiti.import("../../../../lib/file-access.ts");
const { executeImageGeneration } = await jiti.import("../../../../lib/image-generation-runtime.ts");

after(() => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
});

const put = (body) => PUT(jsonReq("/api/image-generation/settings", "PUT", body));
const get = async (cwd) => (await GET(jsonReq(`/api/image-generation/settings?${new URLSearchParams({ cwd })}`, "GET"))).json();
const settingsPath = join(testAgentDir, "images", "settings.json");
const storedSettings = async () => JSON.parse(await readFile(settingsPath, "utf8"));

async function writeSettings(value) {
  await mkdir(join(testAgentDir, "images"), { recursive: true });
  await writeFile(settingsPath, JSON.stringify(value));
}

test("settings route rejects enabling an unauthenticated connection", async () => {
  await writeSettings({ enabled: true, connections: { "grok-imagine": { enabled: false } } });

  assert.deepEqual(await readJson(await put({ connections: { "grok-imagine": { enabled: true } } })),
    [400, { error: "Image connection grok-imagine cannot be enabled without configured credentials" }]);
  const stored = (await storedSettings());
  assert.equal(stored.connections["grok-imagine"].enabled, false);
});

test("settings route saves an enabled default and rejects a disabled one", async () => {
  await writeSettings({
    enabled: true,
    connections: { "grok-imagine": { enabled: true }, "banana-2": { enabled: true } },
  });
  const saved = await put({ default: "banana-2" });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).defaultConnection, "banana-2");
  const invalid = await put({ default: "chatgpt-flare" });
  assert.equal(invalid.status, 400);
  assert.equal((await storedSettings()).default, "banana-2");
});

test("connections route rejects providers that are not in models.json", async () => {
  const response = await POST(jsonReq("/api/image-generation/settings/connections", "POST", {
    label: "Unlisted",
    provider: "not-in-models-json",
    model: "gpt-image-2.6-flare",
  }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "provider must reference a provider configured in models.json" });
});

test("settings route still reports disabled when settings are off", async () => {
  await writeSettings({ enabled: false });
  const response = await GET(new Request("http://localhost/api/image-generation/settings"));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).enabled, false);
});

test("a project setting wins over the image default both ways, and a missing file keeps the global state", async (t) => {
  const cwd = realpathSync(makeTempDir(t, "pi-web-image-project-"));
  const other = realpathSync(makeTempDir(t, "pi-web-image-other-"));
  allowFileRoot(cwd);
  allowFileRoot(other);
  // Legacy images.json means "on"; switching one project off must not turn it off globally.
  await rm(join(testAgentDir, "images"), { recursive: true, force: true });
  await writeFile(join(testAgentDir, "images.json"), JSON.stringify({
    connections: { "grok-imagine": { provider: "xai", model: "grok-imagine-image-2.0" } },
  }));
  t.after(() => rm(join(testAgentDir, "images.json"), { force: true }));

  const response = await put({ cwd, projectEnabled: false });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.enabled, true);
  assert.deepEqual(body.project, { root: cwd, enabled: false, overridden: true });

  const here = await get(cwd);
  const there = await get(other);
  assert.equal(here.project.enabled, false);
  assert.equal(there.project.enabled, true);
  // The composer button is hidden for this project.
  assert.deepEqual(await (await popupGET(new Request(`http://localhost/api/image-generation?cwd=${encodeURIComponent(cwd)}`))).json(), { available: false });
  // And the one execution path refuses it, for the model tool and the button alike.
  await assert.rejects(
    executeImageGeneration(testAgentDir, { prompt: "a cat" }, { cwd, sessionManager: { getBranch: () => [] }, modelRegistry: {} }),
    /disabled in this project/,
  );

  const restored = await (await put({ cwd, projectEnabled: true })).json();
  assert.deepEqual(restored.project, { root: cwd, enabled: true, overridden: false });
  assert.equal("projects" in (await storedSettings()), false);

  // With the default off, this project alone can switch generation on.
  await put({ enabled: false });
  const onlyHere = await (await put({ cwd, projectEnabled: true })).json();
  assert.equal(onlyHere.enabled, false);
  assert.deepEqual(onlyHere.project, { root: cwd, enabled: true, overridden: true });
  const elsewhere = await get(other);
  assert.equal(elsewhere.project.enabled, false);
  await assert.rejects(
    executeImageGeneration(testAgentDir, { prompt: "a cat" }, { cwd: other, sessionManager: { getBranch: () => [] }, modelRegistry: {} }),
    /disabled in this project/,
  );
});
