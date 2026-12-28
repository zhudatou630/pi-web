import assert from "node:assert/strict";
import { makeJiti, makeTempDir, jsonReq, readJson } from "../../../lib/__fixtures__/test-helpers.mjs";
import { mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after } from "node:test";
import { createServer } from "node:http";
import { ProjectTrustStore, SettingsManager } from "@earendil-works/pi-coding-agent";

const dir = makeTempDir(after, "pi-web-models-route-");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = dir;
after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
});
const jiti = makeJiti(import.meta.url);
const { PUT } = await jiti.import("./route.ts");
const { GET: getPicker, PUT: putPicker } = await jiti.import("./picker/route.ts");
const { POST } = await jiti.import("./test/route.ts");
const { GET } = await jiti.import("../models/route.ts");
const { allowFileRoot } = await jiti.import("@/lib/file-access.ts");
const { resolveVisibleModels } = await jiti.import("@/lib/model-scope.ts");
const { loadModelsWithCache, invalidateModelsCache } = await jiti.import("@/lib/models-cache.ts");
const put = (config) => PUT(jsonReq("/api/models-config", "PUT", config));

test("save names an invalid provider with 400 and keeps the original file until repaired or deleted", async () => {
  const modelsPath = join(dir, "models.json");
  const original = JSON.stringify({ providers: { good: { headers: {} } } });
  await writeFile(modelsPath, original);
  for (const entry of [{ api: "openai-completions" }, { models: [{ id: " " }] }, { oauth: "radius" }]) {
    const response = await put({ providers: { good: { headers: {} }, unfinished: entry } });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /Provider unfinished/);
    assert.equal(await readFile(modelsPath, "utf8"), original);
  }
  assert.equal((await put({ providers: { good: { headers: {} } } })).status, 200);
  assert.equal((await put({ providers: { unfinished: { baseUrl: "https://example.test" } } })).status, 200);
});

test("save refuses sampling params pi would refuse with 400, naming the model and field", async () => {
  const modelsPath = join(dir, "models.json");
  const original = JSON.stringify({ providers: { relay: { baseUrl: "https://example.test/v1", models: [{ id: "qwen" }] } } });
  await writeFile(modelsPath, original);
  for (const [field, value] of [["samplingParams", "{ bad"], ["samplingParamsByThinkingLevel", { off: 0.7 }], ["samplingParamsByThinkingLevel", { turbo: {} }]]) {
    const response = await put({ providers: { relay: { baseUrl: "https://example.test/v1", models: [{ id: "qwen", [field]: value }] } } });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, new RegExp(`${field} of relay/qwen`));
    assert.equal(await readFile(modelsPath, "utf8"), original);
  }
});

// All settings, credentials and trust records belong to this fixture.
test("clearing project rules keeps an unrestricted override; clearing global rules removes the key", async (t) => {
  const root = makeTempDir(t, "pi-model-scope-layers-");
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  await Promise.all([mkdir(agentDir), mkdir(join(cwd, ".pi"), { recursive: true })]);
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    delete globalThis.__piModelsConfigReadServices;
  });
  allowFileRoot(cwd);
  new ProjectTrustStore(agentDir).set(cwd, true);
  const globalPath = join(agentDir, "settings.json");
  const projectPath = join(cwd, ".pi", "settings.json");
  await writeFile(globalPath, JSON.stringify({ enabledModels: ["p/one"], defaultThinkingLevel: "low" }));
  await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { p: {
    api: "openai-completions", baseUrl: "https://example.invalid/v1", apiKey: "fixture",
    models: [{ id: "one" }, { id: "two" }],
  } } }));
  const available = ["one", "two"].map(id => ({ provider: "p", id, name: id }));
  const refs = state => state.visible.filter(model => model.provider === "p").map(model => model.id);
  const get = () => getPicker(new Request(`http://localhost/api/models-config/picker?cwd=${encodeURIComponent(cwd)}`));
  const clear = () => putPicker(jsonReq("/api/models-config/picker", "PUT", { cwd, patterns: [] }));

  // Verify the SDK contract, independently of the route's response document.
  await writeFile(projectPath, JSON.stringify({ enabledModels: [] }));
  let settings = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
  assert.deepEqual(settings.getEnabledModels(), []);
  assert.equal((await resolveVisibleModels({ getAvailable: async () => available }, settings.getEnabledModels())).visible.length, 2);

  await writeFile(projectPath, JSON.stringify({ enabledModels: ["gone/**"], defaultThinkingLevel: "high" }));
  assert.deepEqual(refs(await (await get()).json()), ["one", "two"]);
  let response = await clear();
  assert.equal(response.status, 200);
  let state = await response.json();
  assert.equal(state.source, "project");
  assert.deepEqual(state.patterns, []);
  assert.deepEqual(refs(state), ["one", "two"]);
  assert.deepEqual(JSON.parse(await readFile(projectPath, "utf8")), { enabledModels: [], defaultThinkingLevel: "high" });
  assert.deepEqual(JSON.parse(await readFile(globalPath, "utf8")).enabledModels, ["p/one"]);
  settings = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
  assert.deepEqual(settings.getEnabledModels(), []);
  assert.deepEqual(refs(await (await clear()).json()), ["one", "two"], "repeated clear keeps the project override");

  // Deleting the override is intentionally different from clearing its rules.
  await writeFile(projectPath, "{}");
  assert.deepEqual(SettingsManager.create(cwd, agentDir).getEnabledModels(), ["p/one"]);
  assert.deepEqual(refs(await (await get()).json()), ["one"]);
  await writeFile(globalPath, JSON.stringify({ enabledModels: ["gone/**"], defaultThinkingLevel: "low" }));
  assert.deepEqual(refs(await (await get()).json()), ["one", "two"]);
  response = await clear();
  assert.equal(response.status, 200);
  state = await response.json();
  assert.equal(state.source, "none");
  assert.deepEqual(refs(state), ["one", "two"]);
  assert.deepEqual(JSON.parse(await readFile(globalPath, "utf8")), { defaultThinkingLevel: "low" });
});

// Stand-in for the provider endpoint. OpenCode's gateway answers 400 MissingSessionID when
// x-opencode-session is absent, so the probe must carry one.
const requests = [];
const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    requests.push({ session: req.headers["x-opencode-session"], stream: body.stream === true, authorization: req.headers.authorization, custom: req.headers["x-custom"], affinity: req.headers["x-session-affinity"] });
    // Same rejection OpenCode's gateway returns for an unrouted probe.
    if (!req.headers["x-opencode-session"]) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        type: "error",
        error: { type: "MissingSessionID", message: "Request is missing x-opencode-session and cannot be routed efficiently." },
      }));
      return;
    }
    const base = { id: "chatcmpl-test", object: "chat.completion", created: 0, model: "test-model" };
    if (body.stream !== true) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ...base,
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "OK" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    const send = (payload) => res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", ...payload })}\n\n`);
    send({ choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }] });
    send({
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
    res.write("data: [DONE]\n\n");
    res.end();
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

after(() => server.close());
const port = server.address().port;

const probe = (providerName, provider = {}) => POST(jsonReq("/api/models-config/test", "POST", {
    providerName,
    provider: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "test-key", ...provider },
    model: { id: "test-model", api: "openai-completions", input: ["text"], contextWindow: 8192, maxTokens: 1024 },
}));

test("an opencode probe sends a routing session id and succeeds", async () => {
  requests.length = 0;
  const response = await probe("opencode-go");
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.ok, true, body.error);
  assert.equal(requests.length, 1);
  assert.match(requests[0].session ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

test("each probe uses its own throwaway routing id", async () => {
  requests.length = 0;
  await probe("opencode-go");
  await probe("opencode-go");

  assert.equal(requests.length, 2);
  assert.ok(requests[0].session);
  assert.notEqual(requests[0].session, requests[1].session);
});

test("a model that asks for session affinity headers gets them", async () => {
  requests.length = 0;
  await probe("opencode-go", { compat: { sendSessionAffinityHeaders: true } });
  await probe("opencode-go");
  assert.equal(requests[0].affinity, requests[0].session);
  assert.equal(requests[1].affinity, undefined);
});

test("a custom OpenCode URL uses runtime auth and session preparation", async (t) => {
  const seen = [];
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const request = new Request(input, init);
    if (request.url.startsWith("https://opencode.ai/")) {
      seen.push(request);
      return fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: request.method, headers: request.headers, body: await request.text() });
    }
    return fetch(input, init);
  });
  const response = await probe("custom-gateway", { baseUrl: "https://opencode.ai/zen/go/v1", headers: { "X-Custom": "draft-header" } });
  const body = await response.json();
  assert.equal(body.ok, true, body.error);
  assert.equal(body.responseText, "OK");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers.get("authorization"), "Bearer test-key");
  assert.equal(seen[0].headers.get("x-custom"), "draft-header");
  assert.match(seen[0].headers.get("x-opencode-session") ?? "", /^[0-9a-f-]{36}$/);
});

test("the probe executes a command key exactly once", { skip: process.platform === "win32" }, async () => {
  const counter = join(dir, "command-runs");
  const response = await probe("opencode-go", { apiKey: `!printf x >> '${counter}'; printf test-key` });
  const body = await response.json();
  assert.equal(body.ok, true, body.error);
  assert.equal(await readFile(counter, "utf8"), "x");
});

test("the probe refuses invalid samplingParams and samplingParamsByThinkingLevel with 400", async () => {
  const badLevel = await POST(jsonReq("/api/models-config/test", "POST", {
    providerName: "opencode-go",
    provider: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "test-key" },
    model: {
      id: "test-model", api: "openai-completions", input: ["text"], contextWindow: 8192, maxTokens: 1024,
      samplingParamsByThinkingLevel: { hihg: { temperature: 0.5 } },
    },
  }));
  assert.equal(badLevel.status, 400);
  const badLevelBody = await badLevel.json();
  assert.equal(badLevelBody.ok, false);
  assert.match(badLevelBody.error, /samplingParamsByThinkingLevel/);

  const badParams = await POST(jsonReq("/api/models-config/test", "POST", {
    providerName: "opencode-go",
    provider: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "test-key" },
    model: {
      id: "test-model", api: "openai-completions", input: ["text"], contextWindow: 8192, maxTokens: 1024,
      samplingParams: "not-an-object",
    },
  }));
  assert.equal(badParams.status, 400);
  const badParamsBody = await badParams.json();
  assert.equal(badParamsBody.ok, false);
  assert.match(badParamsBody.error, /samplingParams/);
});

const get = (cwd) => GET(new Request("http://localhost/api/models?" + new URLSearchParams({ cwd })));

async function fixture(t) {
  const temp = await realpath(makeTempDir(t));
  const repo = join(temp, "repo");
  const removed = join(temp, "repo-worktrees", "feature");
  const roots = new Set([repo]);
  globalThis.__piAllowedRootsCache = { roots, expiresAt: Infinity };
  t.after(() => {
    delete globalThis.__piAllowedRootsCache;
    invalidateModelsCache();
  });
  await mkdir(join(repo, ".git"), { recursive: true });
  return { temp, repo, removed, roots };
}

test("removed worktree models come from the allowed repo without caching missingCwd on it", async (t) => {
  const { repo, removed, roots } = await fixture(t);
  const models = { "custom:test": "Repo Model" };
  await loadModelsWithCache(repo, async () => ({ models }));

  assert.deepEqual(await readJson(await get(removed)), [200, { models, missingCwd: removed }]);
  assert.deepEqual(await (await get(repo)).json(), { models });

  roots.delete(repo);
  roots.add(removed);
  assert.deepEqual(await readJson(await get(removed)), [400, { error: "Directory does not exist: " + removed, reason: "cwd-missing", cwd: removed }]);
});

test("a safe model-load failure retains the missing worktree cwd", async (t) => {
  const { repo, removed } = await fixture(t);
  const failure = Promise.reject(new Error("private provider configuration"));
  await failure.catch(() => {});
  globalThis.__piModelsCacheState.inFlight.set(repo, failure);
  t.after(() => globalThis.__piModelsCacheState.inFlight.delete(repo));

  const result = await get(removed);
  assert.equal(result.status, 200);
  const body = await result.json();
  assert.equal(body.missingCwd, removed);
  assert.match(body.modelError, /temporarily unavailable/);
  assert.deepEqual(body.modelList, []);
});

test("unauthorized paths never disclose existence or file type", async (t) => {
  const { temp, repo } = await fixture(t);
  const outsideMissing = join(temp, "outside-missing");
  const outsideFile = join(temp, "outside-file.txt");
  const outsideDir = join(temp, "outside-dir");
  await writeFile(outsideFile, "secret");
  await mkdir(outsideDir);

  for (const target of [outsideMissing, outsideFile, outsideDir]) {
    const res = await get(target);
    assert.equal(res.status, 403, `expected 403 for ${target}`);
    assert.deepEqual(await res.json(), { error: "Access denied" });
  }

  if (process.platform !== "win32") {
    const link = join(repo, "outlink");
    await symlink(outsideDir, link);
    assert.deepEqual(await readJson(await get(join(link, "does-not-exist"))), [403, { error: "Access denied" }]);
  }
});
