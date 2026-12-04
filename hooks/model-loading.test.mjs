import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Script } from "node:vm";
import ts from "typescript";
import { createJiti } from "jiti";
const { missingCwdFromBody } = await createJiti(import.meta.url).import("../lib/missing-cwd.ts");

const source = ts.createSourceFile(
  "useAgentSession.ts",
  await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
const nodes = [];
function visit(node) {
  nodes.push(node);
  ts.forEachChild(node, visit);
}
visit(source);
const loader = nodes.find((node) => ts.isVariableDeclaration(node) && node.name.getText(source) === "loadModels");
const defaultModelResolver = nodes.find((node) => ts.isFunctionDeclaration(node) && node.name?.getText(source) === "getDefaultDisplayModel");
const defaultThinkingResolver = nodes.find((node) => ts.isFunctionDeclaration(node) && node.name?.getText(source) === "resolveDefaultThinkingLevel");
const schedule = nodes.find((node) => ts.isVariableDeclaration(node) && node.name.getText(source) === "MODELS_RETRY_DELAYS_MS");
const effect = nodes.find((node) => ts.isCallExpression(node)
  && node.expression.getText(source) === "useEffect"
  && node.arguments[1]?.getText(source) === "[loadModels, modelsRefreshKey, draftVisible]");
const retry = effect.arguments[0].body.statements
  .filter(ts.isExpressionStatement)
  .map((statement) => statement.expression)
  .find(ts.isCallExpression);
function script(text) {
  return new Script(ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText);
}
const loadScript = script(`(${loader.initializer.arguments[0].getText(source)})`);
const defaultModelResolverScript = script(defaultModelResolver.getText(source));
const defaultThinkingResolverScript = script(defaultThinkingResolver.getText(source));
const retryScript = script(retry.getText(source));

function setup(fetchImpl) {
  const writes = [];
  const delays = [];
  const context = {
    Error, DOMException, missingCwdFromBody,
    controller: new AbortController(),
    newSessionCwd: "/project", session: null, isNew: true,
    modelsUrl: "/api/models?cwd=%2Fproject",
    modelsRefreshKey: 0,
    modelsRefreshKeyRef: { current: 0 },
    force: false,
    sessionIdRef: { current: null }, thinkingLevelOverrideRef: { current: null }, newSessionModelOverrideRef: { current: null },
    clampThinkingLevelTo: (_available, level) => level,
    fetch: fetchImpl,
    loadModelsWithClientCache: async (_key, load) => load(),
    MODELS_RETRY_DELAYS_MS: script(schedule.initializer.getText(source)).runInNewContext(),
    delay: async (ms) => { delays.push(ms); },
  };
  defaultModelResolverScript.runInNewContext(context);
  defaultThinkingResolverScript.runInNewContext(context);
  for (const name of ["ModelsMissingCwd", "ModelError", "ModelNames", "ModelScopeWarnings", "ModelThinkingLevels", "ModelThinkingLevelMaps", "ModelThinkingLevelPins", "ModelDefaultThinkingLevel", "RememberedThinkingLevels", "ModelList", "ProviderNames", "AllModelList", "NewSessionDefaultModel", "NewSessionModel", "PendingModel", "ThinkingLevel"]) {
    context[`set${name}`] = (value) => writes.push([name, value]);
  }
  context.loadModels = loadScript.runInNewContext(context);
  return { context, writes, delays, run: () => retryScript.runInNewContext(context) };
}

test("model-load failures stay visible through bounded retries and clear on recovery", async () => {
  for (const [fetchImpl, expected] of [
    [async () => { throw new TypeError("Failed to fetch"); }, "Failed to fetch"],
    [async () => Response.json({ error: "Access denied" }, { status: 403 }), "Access denied"],
    [async () => new Response("Unavailable", { status: 503 }), "Failed to load models (HTTP 503)"],
    [async () => ({ ok: true, json: async () => { throw new SyntaxError("Invalid JSON"); } }), "Invalid JSON"],
  ]) {
    const state = setup(fetchImpl);
    await state.run();
    assert.deepEqual(state.delays, [2_000, 5_000, 10_000]);
    assert.deepEqual(state.writes.filter(([name]) => name === "ModelError"), Array.from({ length: 4 }, () => ["ModelError", expected]));
  }

  let attempts = 0;
  const recovered = setup(async () => {
    if (++attempts === 1) throw new TypeError("Failed to fetch");
    return Response.json({
      models: { "custom:test": "Test" },
      modelList: [{ provider: "custom", id: "test", name: "Test" }],
      defaultModel: { provider: "custom", modelId: "test" },
      providerNames: { custom: "Custom Gateway" },
      thinkingLevelPins: { "custom/test": "high" },
    });
  });
  await recovered.run();
  assert.equal(attempts, 2);
  assert.deepEqual(recovered.delays, [2_000]);
  assert.deepEqual(recovered.writes.filter(([name]) => name === "ModelError"), [["ModelError", "Failed to fetch"], ["ModelError", null]]);
  assert.ok(recovered.writes.some(([name, value]) => name === "ProviderNames" && value.custom === "Custom Gateway"));
  assert.ok(recovered.writes.some(([name, value]) => name === "ModelList" && value[0].id === "test"));
  assert.ok(recovered.writes.some(([name, value]) => name === "NewSessionDefaultModel" && value.modelId === "test"));
  assert.ok(recovered.writes.some(([name, value]) => name === "ThinkingLevel" && value === "high"));
});

test("missing folders use their own banner state, not a model error", async () => {
  const state = setup(async () => Response.json({ error: "Gone", reason: "cwd-missing", cwd: "/removed" }, { status: 400 }));
  await state.run();
  assert.ok(state.writes.some(([name, value]) => name === "ModelsMissingCwd" && value === "/removed"));
  assert.ok(state.writes.filter(([name]) => name === "ModelError").every(([, value]) => value === null));
  state.context.fetch = async () => Response.json({ models: {}, modelList: [] });
  state.writes.length = 0;
  await state.run();
  assert.ok(state.writes.some(([name, value]) => name === "ModelsMissingCwd" && value === null));
  assert.ok(!state.writes.some(([name]) => name === "PromptMissingCwd"));
});

test("a successful repo fallback loads models and shows the missing-folder banner", async () => {
  const state = setup(async () => Response.json({
    models: { "custom:test": "Test" }, modelList: [{ provider: "custom", id: "test", name: "Test" }], missingCwd: "/removed",
  }));
  await state.run();
  assert.deepEqual(state.writes.filter(([name]) => name === "ModelsMissingCwd"), [["ModelsMissingCwd", "/removed"]]);
  assert.ok(state.writes.some(([name, value]) => name === "ModelList" && value[0].id === "test"));
  assert.deepEqual(state.delays, []);
});

test("non-empty project model scopes reset unavailable overrides; empty/failed loads preserve them", async () => {
  const selected = { provider: "old", modelId: "shared-id" };
  for (const [modelList, reset, allModelList] of [
    [[{ provider: "new", id: "shared-id" }], true], // Same id, different provider is unavailable.
    [[{ provider: "old", id: "shared-id" }], false],
    // Outside the enabledModels scope but available (e.g. the saved default): it stays.
    [[{ provider: "new", id: "shared-id" }], false, [{ provider: "new", id: "shared-id" }, { provider: "old", id: "shared-id" }]],
    [[], false],
    [undefined, false],
  ]) {
    const state = setup(async () => Response.json({
      models: {}, modelList, allModelList,
      defaultModel: { provider: "new", modelId: "shared-id" },
      defaultThinkingLevel: "medium",
    }));
    state.context.newSessionModelOverrideRef.current = selected;
    await state.run();
    assert.equal(state.context.newSessionModelOverrideRef.current, reset ? null : selected);
    assert.equal(state.writes.some(([name]) => name === "NewSessionModel"), reset);
    assert.equal(state.writes.some(([name]) => name === "PendingModel"), reset);
    if (reset) assert.ok(state.writes.some(([name, value]) => name === "ThinkingLevel" && value === "medium"));
  }
  const failed = setup(async () => { throw new Error("offline"); });
  failed.context.newSessionModelOverrideRef.current = selected;
  await failed.run();
  assert.equal(failed.context.newSessionModelOverrideRef.current, selected);
  assert.ok(!failed.writes.some(([name]) => name === "NewSessionModel"));
});

test("cancelling model loads prevents state writes and further retries", async () => {
  for (const status of [200, 403]) {
    const reading = Promise.withResolvers();
    const finishReading = Promise.withResolvers();
    const state = setup(async () => ({
      ok: status === 200, status,
      json: async () => {
        reading.resolve();
        await finishReading.promise;
        return status === 200 ? { models: {}, modelList: [] } : { error: "Access denied" };
      },
    }));
    const completed = state.run();
    await reading.promise;
    state.context.controller.abort();
    finishReading.resolve();
    await completed;
    assert.deepEqual(state.writes, []);
    assert.deepEqual(state.delays, []);
  }

  const late = setup(async () => ({
    ok: true,
    json: async () => {
      late.context.controller.abort();
      return { models: {}, modelList: [] };
    },
  }));
  await late.run();
  assert.deepEqual(late.writes, []);

  let attempts = 0;
  const waiting = setup(async () => { attempts++; throw new TypeError("Failed to fetch"); });
  waiting.context.delay = async () => waiting.context.controller.abort();
  await waiting.run();
  assert.equal(attempts, 1);
});
