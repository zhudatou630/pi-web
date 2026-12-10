import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { jiti, jitiJsx } from "../lib/__fixtures__/test-helpers.mjs";

const {
  moveModelEntry,
  modelDropIndex,
  sortModelEntries,
  removeModelEntries,
  selectModelEntry,
  diffModelOverride,
  findInvalidSamplingParams,
  validSamplingParams,
  hasModelCostDraftValue,
  mergeRuntimeModel,
  modelCostToDraft,
  parseCompleteModelCost,
  parseSamplingParamsDraft,
  serializeHeaderRows,
  setCompatBool,
  updateHeaderRow,
  withoutSavedSamplingParams,
  effectiveCompat,
  compatBoolChoice,
  setCompatBoolChoice,
  deepseekThinkingChoice,
  setDeepseekThinkingChoice,
  thinkingLevelState,
  setThinkingLevelState,
  applyCatalogPreset,
  applyCatalogPresetsById,
  validateCustomProviderId,
  filterAvailableOAuthProviders,
  filterAvailableApiKeyProviders,
  filterCatalogModels,
  canSaveModelsConfig,
} = await jiti.import("@/components/models-config-helpers.ts");

const { providerModelCount } = await jitiJsx.import("@/components/models/dialogs.tsx");
const { removeModelFromScope, writeEnabledModels } = await jitiJsx.import("@/components/ModelsConfig.tsx");
const { removePattern } = await jiti.import("@/lib/model-picker.ts");
const { requestJson } = await jiti.import("@/lib/fetch-json.ts");
const { I18nProvider } = await jitiJsx.import("@/hooks/useI18n.tsx");
const { ModelDetail } = await jitiJsx.import("@/components/models/ModelDetail.tsx");
const { ThinkingLevelMapEditor } = await jitiJsx.import("@/components/models/fields.tsx");
const markup = (Component, props) => renderToStaticMarkup(h(I18nProvider, null, h(Component, props)));

test("thinking controls follow the effective API and expose labelled choices", () => {
  const render = (api, reasoning) => markup(ModelDetail, { providerName: "p", provider: { api }, model: { id: "m", reasoning }, onChange() {} });
  assert.match(render("anthropic-messages", true), /aria-label="Claude adaptive thinking"/);
  assert.doesNotMatch(render("anthropic-messages", false), /Claude adaptive thinking/);
  assert.match(render("openai-completions", true), /aria-label="DeepSeek thinking format"/);
  assert.doesNotMatch(render("openai-responses", true), /DeepSeek thinking format|Claude adaptive thinking/);
  const map = markup(ThinkingLevelMapEditor, { value: { high: null }, onChange() {} });
  for (const label of ["Disabled", "Enabled", "Custom"]) assert.ok(map.includes(`>${label}<`));
});

test("the advanced summary counts sampling levels and flags an invalid per-level draft", () => {
  const render = (samplingParamsByThinkingLevel) => markup(ModelDetail, { providerName: "p", provider: { api: "openai-completions" }, model: { id: "m", reasoning: true, samplingParamsByThinkingLevel }, onChange() {} });
  assert.match(render({ off: { temperature: 0.7 }, high: { top_k: 20 } }), /Parameters by level: 2/);
  assert.match(render({ hihg: {} }), /Use a JSON object with one JSON object per thinking level/);
  assert.doesNotMatch(render(undefined), /Parameters by level/);
});

test("JSON requests encode writes and keep API, parse and shape errors distinct", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ saved: true }));
  assert.deepEqual(await requestJson("/fixture", "PUT", { on: false }), { saved: true });
  assert.deepEqual(fetch.mock.calls[0].arguments, ["/fixture", {
    method: "PUT", cache: "no-store", headers: { "Content-Type": "application/json" }, body: '{"on":false}',
  }]);
  await assert.rejects(requestJson("/fixture", "GET", undefined, data => "enabled" in data), /^Error: HTTP 200$/);
  fetch.mock.mockImplementationOnce(async () => Response.json({ error: "Refused" }, { status: 403 }));
  await assert.rejects(requestJson("/fixture"), /^Error: Refused$/);
  fetch.mock.mockImplementationOnce(async () => new Response("Bad gateway", { status: 502 }));
  await assert.rejects(requestJson("/fixture"), /^Error: HTTP 502$/);
});

test("model ordering preserves objects and drafts, accepts insertion slots, and sorts naturally", () => {
  const models = [{ id: "ten", name: "Model 10" }, { id: "two", name: "model 2" }, { id: "same", name: "Model 2" }];
  assert.deepEqual(sortModelEntries(models), [models[1], models[2], models[0]]);
  const moved = moveModelEntry(models, 0, modelDropIndex(0, 2, true));
  assert.deepEqual(moved, [models[1], models[2], models[0]]);
  assert.equal(moved[2], models[0], "row identity and focus key survive a move");
  assert.equal(modelDropIndex(2, 0, false), 0);
  assert.equal(modelDropIndex(0, 1, false), 0);
  assert.equal(moveModelEntry(models, 0, -1), null);
  assert.equal(moveModelEntry(models, 0, 3), null);
  assert.equal(moveModelEntry(models, 1, 1), null);
  assert.equal(models[0].id, "ten", "the saved draft is not mutated");
});

test("model selection toggles rows and adds inclusive ranges without moving the Shift anchor", () => {
  const empty = { indices: new Set(), anchor: null };
  const first = selectModelEntry(empty, 4, true);
  assert.deepEqual(first, { indices: new Set([4]), anchor: 4 });
  const toggled = selectModelEntry(first, 0, false);
  const anchored = selectModelEntry(toggled, 4, false);
  assert.deepEqual(anchored, { indices: new Set([0]), anchor: 4 });
  const backward = selectModelEntry(anchored, 2, true);
  assert.deepEqual(backward, { indices: new Set([0, 2, 3, 4]), anchor: 4 });
  assert.deepEqual(selectModelEntry(backward, 5, true), { indices: new Set([0, 2, 3, 4, 5]), anchor: 4 });
  assert.deepEqual(toggled, { indices: new Set([4, 0]), anchor: 0 });
  assert.deepEqual(empty.indices, new Set());
});

test("bulk removal matches descending single removals and keeps surviving slot identities", () => {
  const first = { id: "duplicate" };
  const middle = { id: "renamed", name: "Edited draft" };
  const last = { id: "duplicate" };
  const models = Object.freeze([first, middle, last, { id: "other" }]);
  const modelOverrides = { runtime: { name: "Unrelated override" } };
  const custom = Object.freeze({ models, modelOverrides, baseUrl: "https://api.example.com" });
  const sibling = { models: [{ id: "sibling" }] };
  const config = Object.freeze({ providers: Object.freeze({ custom, sibling }) });

  const next = removeModelEntries(config, "custom", [0, 3, 0, -1, 5, 1.5]);
  assert.deepEqual(next, removeModelEntries(removeModelEntries(config, "custom", [3]), "custom", [0]));
  assert.equal(next.providers.custom.models[0], middle);
  assert.equal(next.providers.custom.models[1], last);
  assert.equal(next.providers.custom.modelOverrides, modelOverrides);
  assert.equal(next.providers.sibling, sibling);
  assert.deepEqual(config.providers.custom.models, [first, middle, last, { id: "other" }]);
  const emptied = removeModelEntries(next, "custom", new Set([0, 1]));
  assert.equal(emptied.providers.custom.models, undefined);
  assert.equal(emptied.providers.custom.baseUrl, custom.baseUrl);
  assert.equal(removeModelEntries(emptied, "custom", [0]), emptied);
  assert.equal(removeModelEntries(config, "unknown", [0]), config);
  assert.equal(removeModelEntries(config, "custom", [NaN, 4]), config);
});

test("provider model counts use the existing singular/many key convention", async () => {
  const { getLocalePlugin } = await jiti.import("@/lib/i18n/registry.ts");
  const { translateMessage } = await jiti.import("@/lib/i18n/format.ts");
  const messages = Object.fromEntries(["en", "zh-CN"].map((locale) => [locale, getLocalePlugin(locale).messages]));
  for (const [count, english] of [[0, "0 models"], [1, "1 model"], [2, "2 models"]]) {
    assert.equal(providerModelCount((key, params) => translateMessage("en", key, messages, params), count), english);
    assert.equal(providerModelCount((key, params) => translateMessage("zh-CN", key, messages, params), count), `${count} 个模型`);
  }
});

test("Provider ID errors appear only for invalid drafts and clear after correction", () => {
  const existingIds = new Set(["existing"]);
  for (const [customId, error, valid] of [
    ["", null, false], ["UPPER", "models.providerIdFormat", false],
    ["my-provider", null, true], ["bad/id", "models.providerIdFormat", false],
    ["-bad", "models.providerIdFormat", false], [" ", "models.providerIdFormat", false],
    ["existing", "models.providerIdTaken", false], ["existing-2", null, true],
    [" 9.my_provider-2 ", null, true],
  ]) {
    const state = validateCustomProviderId(customId, existingIds);
    assert.equal(state.customIdError, error, customId);
    assert.equal(state.customIdValid, valid, customId);
    assert.equal(state.trimmedId, customId.trim(), customId);
  }
});

test("provider searches match names and ids without exposing connected providers", () => {
  const oauthProviders = [
    { id: "fixture-subscription-id", name: "Friendly service", loggedIn: false },
    { id: "connected", name: "Friendly service", loggedIn: true },
  ];
  const apiKeyProviders = [
    { id: "fixture-subscription-id", displayName: "Friendly service", configured: false, unresolved: false },
    { id: "connected", displayName: "Friendly service", configured: true, unresolved: false },
    { id: "broken", displayName: "Friendly service", configured: false, unresolved: true },
  ];
  for (const query of [" FRIENDLY ", " FIXTURE-SUBSCRIPTION-ID ", "subscription", "  "]) {
    assert.deepEqual(filterAvailableOAuthProviders(oauthProviders, query), [oauthProviders[0]]);
    assert.deepEqual(filterAvailableApiKeyProviders(apiKeyProviders, query), [apiKeyProviders[0]]);
  }
  assert.deepEqual(filterAvailableOAuthProviders(oauthProviders, "missing"), []);
  assert.deepEqual(filterAvailableApiKeyProviders(apiKeyProviders, "missing"), []);
});

test("add-model search matches provider ids and qualified refs, retaining order", () => {
  const catalog = [
    { provider: "relay-a", id: "vendor/model", name: "Friendly model" },
    { provider: "relay-b", id: "vendor/model", name: "Friendly model" },
    { provider: "anthropic", id: "claude-test" },
  ];
  for (const [query, expected] of [
    [" RELAY-A ", [catalog[0]]], [" Relay-A/VENDOR ", [catalog[0]]],
    ["anthropic/claude", [catalog[2]]], ["vendor/model", catalog.slice(0, 2)],
    ["FRIENDLY", catalog.slice(0, 2)], ["claude", [catalog[2]]],
    ["relay-a friendly", [catalog[0]]], ["anthropic test", [catalog[2]]],
    ["  ", catalog], ["missing", []],
  ]) assert.deepEqual(filterCatalogModels(catalog, query), expected);
});

test("Save stays disabled after models.json loading fails, even with a draft", () => {
  assert.equal(canSaveModelsConfig({ saving: false, savedOk: false, loadError: null }), true);
  assert.equal(canSaveModelsConfig({ saving: false, savedOk: false, loadError: "Failed to read models.json" }), false);
  assert.equal(canSaveModelsConfig({ saving: true, savedOk: false, loadError: null }), false);
  assert.equal(canSaveModelsConfig({ saving: false, savedOk: true, loadError: null }), false);
});

test("custom model config exposes model headers and a developer-role choice", () => {
  const model = { id: "m", compat: { supportsStore: true } };
  assert.equal(compatBoolChoice(model, "supportsDeveloperRole"), "default");
  const off = setCompatBoolChoice(model, "supportsDeveloperRole", "off");
  assert.deepEqual(off.compat, { supportsStore: true, supportsDeveloperRole: false });
  assert.equal(compatBoolChoice(off, "supportsDeveloperRole"), "off");
  assert.deepEqual(setCompatBoolChoice(off, "supportsDeveloperRole", "default"), model);
  assert.equal(setCompatBoolChoice({ id: "m", compat: { supportsDeveloperRole: true } }, "supportsDeveloperRole", "default").compat, undefined);
});

test("adaptive thinking reads inherited compat and writes explicit per-model booleans", async () => {
  const provider = { compat: { forceAdaptiveThinking: true, other: "kept" } };
  const model = { id: "custom-claude", compat: { another: true } };
  assert.equal(effectiveCompat({}, model).forceAdaptiveThinking, undefined);
  assert.equal(effectiveCompat(provider, model).forceAdaptiveThinking, true);
  const off = setCompatBool(model, "forceAdaptiveThinking", false);
  assert.deepEqual(off.compat, { another: true, forceAdaptiveThinking: false });
  assert.equal(effectiveCompat(provider, off).forceAdaptiveThinking, false);
  assert.equal(effectiveCompat({}, setCompatBool(off, "forceAdaptiveThinking", true)).forceAdaptiveThinking, true);
  assert.deepEqual(model.compat, { another: true });
  assert.equal(provider.compat.forceAdaptiveThinking, true);
});

test("DeepSeek thinking format is a default/on/off choice shown only for openai-completions", async () => {
  const model = { id: "ds", compat: { supportsStore: false } };
  assert.equal(deepseekThinkingChoice(model), "default");
  const on = setDeepseekThinkingChoice(model, "on");
  assert.deepEqual(on.compat, { supportsStore: false, thinkingFormat: "deepseek", requiresReasoningContentOnAssistantMessages: true });
  assert.equal(deepseekThinkingChoice(on), "on");
  const off = setDeepseekThinkingChoice(on, "off");
  assert.deepEqual(off.compat, { supportsStore: false, thinkingFormat: "openai", requiresReasoningContentOnAssistantMessages: false });
  assert.equal(deepseekThinkingChoice(off), "off");
  const zai = { compat: { thinkingFormat: "zai" } };
  assert.equal(deepseekThinkingChoice(zai), "off");
  assert.equal(setDeepseekThinkingChoice(zai, "off"), zai, "re-picking Off keeps a hand-written format");
  assert.deepEqual(setDeepseekThinkingChoice(off, "default"), model);
});

test("runtime override diff only keeps changed fields", () => {
  const runtime = {
    id: "gpt-6-astra",
    name: "GPT-6 Astra",
    reasoning: true,
    contextWindow: 272000,
    maxTokens: 128000,
  };
  assert.equal(diffModelOverride(runtime, { ...runtime, name: "GPT-6 Astra" }), undefined);
  assert.deepEqual(
    diffModelOverride(runtime, { ...runtime, contextWindow: 1050000 }),
    { contextWindow: 1050000 },
  );
  assert.deepEqual(
    mergeRuntimeModel(runtime, { contextWindow: 1050000 }).contextWindow,
    1050000,
  );
  assert.equal(mergeRuntimeModel(runtime, { name: "Custom" }).id, "gpt-6-astra");
  assert.deepEqual(
    mergeRuntimeModel(
      { ...runtime, cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } },
      { cost: { input: 9 } },
    ).cost,
    { input: 9, output: 2, cacheRead: 3, cacheWrite: 4 },
  );
});

test("editing a header preserves row order and stable identities", () => {
  const rows = [
    { id: 10, name: "X-First", value: "one" },
    { id: 11, name: "X-Second", value: "two" },
  ];
  const updated = updateHeaderRow(rows, 10, { name: "X-First-Edited" });

  assert.deepEqual(updated.map(({ id, name }) => ({ id, name })), [
    { id: 10, name: "X-First-Edited" },
    { id: 11, name: "X-Second" },
  ]);
  assert.deepEqual(serializeHeaderRows(updated), {
    "X-First-Edited": "one",
    "X-Second": "two",
  });
});

test("blank header drafts are omitted until they have a name", () => {
  const rows = [
    { id: 1, name: "X-Existing", value: "kept" },
    { id: 2, name: "", value: "draft value" },
  ];

  assert.deepEqual(serializeHeaderRows(rows), { "X-Existing": "kept" });
  assert.deepEqual(
    serializeHeaderRows(updateHeaderRow(rows, 2, { name: "X-Draft" })),
    { "X-Existing": "kept", "X-Draft": "draft value" },
  );
});

test("model cost drafts default blank prices to zero unless all are blank", () => {
  const complete = {
    input: "1.25",
    output: "10",
    cacheRead: "0.125",
    cacheWrite: "0",
  };
  assert.deepEqual(parseCompleteModelCost(complete), {
    input: 1.25,
    output: 10,
    cacheRead: 0.125,
    cacheWrite: 0,
  });
  assert.deepEqual(parseCompleteModelCost({ ...complete, input: "", cacheWrite: "" }), {
    input: 0,
    output: 10,
    cacheRead: 0.125,
    cacheWrite: 0,
  });
  assert.deepEqual(parseCompleteModelCost({ input: "1.25", output: "", cacheRead: "", cacheWrite: "" }), {
    input: 1.25,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  });
  assert.equal(parseCompleteModelCost(modelCostToDraft()), undefined);
  assert.equal(parseCompleteModelCost({ ...complete, output: "not-a-price" }), undefined);
  assert.equal(parseCompleteModelCost({ ...complete, output: "-1" }), undefined);
  assert.equal(hasModelCostDraftValue(modelCostToDraft()), false);
  assert.equal(hasModelCostDraftValue({ ...complete, cacheWrite: "" }), true);
});

test("thinking levels show what pi offers, not how the map spells it", () => {
  // No entry: pi offers off..high and hides xhigh/max (getSupportedThinkingLevels).
  assert.deepEqual(
    ["off", "minimal", "high", "xhigh", "max"].map((level) => thinkingLevelState(undefined, level)),
    ["supported", "supported", "supported", "unsupported", "unsupported"],
  );
  const map = { off: "none", minimal: null, xhigh: "xhigh", max: "ultra" };
  assert.deepEqual(
    ["off", "minimal", "low", "xhigh", "max"].map((level) => thinkingLevelState(map, level)),
    ["custom", "unsupported", "supported", "supported", "custom"],
  );
  // Supported writes the shortest map that means it; unsupported is always an explicit null.
  assert.equal(setThinkingLevelState({ high: null }, "high", "supported"), undefined);
  assert.deepEqual(setThinkingLevelState(undefined, "xhigh", "supported"), { xhigh: "xhigh" });
  assert.deepEqual(setThinkingLevelState(undefined, "low", "unsupported"), { low: null });
  assert.deepEqual(setThinkingLevelState({ off: "none" }, "off", "custom"), { off: "none" });
  assert.deepEqual(setThinkingLevelState({ off: null }, "off", "custom"), { off: "off" });
  // A built-in override must write it: pi merges the override map over the shipped one.
  assert.deepEqual(setThinkingLevelState({ low: null }, "low", "supported", true), { low: "low" });
  // ...except "off", which pi would send as an effort value.
  assert.equal(setThinkingLevelState({ off: "none" }, "off", "supported", true), undefined);


});

test("Fill all applies each model's answer by id and counts what neither source knows", () => {
  const known = { id: "a", reasoning: true };
  const same = { id: "b", contextWindow: 10 };
  const unknown = { id: "c" };
  const skipped = { id: "d" };
  const result = applyCatalogPresetsById([known, same, unknown, skipped], new Map([
    ["a", { exactMatches: 1, preset: { contextWindow: 200 } }],
    ["b", { exactMatches: 1, preset: { contextWindow: 10 } }],
    ["c", { exactMatches: 0, preset: {} }],
  ]));
  assert.deepEqual(result.models, [{ id: "a", reasoning: true, contextWindow: 200 }, same, unknown, skipped]);
  assert.equal(result.models[1], same, "an unchanged model keeps its object (row key)");
  assert.deepEqual([result.updated, result.unmatched], [1, 1]);
  assert.deepEqual(result.replaced, [[known, result.models[0]]]);
  // Only pi's shipped model matched: still known (it answers with a compat set).
  assert.equal(applyCatalogPresetsById([{ id: "x" }], new Map([["x", { exactMatches: 0, preset: { reasoning: true, compat: {} } }]])).unmatched, 0);
});

test("catalog fill matches the source, keeping the display name and what the source does not know", () => {
  const user = {
    id: "claude",
    name: "My Opus",
    reasoning: true,
    contextWindow: 100,
    headers: { "X-Kept": "1" },
    thinkingLevelMap: { high: null },
    compat: { supportsStore: true, forceAdaptiveThinking: false, thinkingFormat: "deepseek" },
  };
  const filled = applyCatalogPreset(user, {
    name: "Claude Opus",
    reasoning: true,
    contextWindow: 200,
    thinkingLevelMap: { off: null, xhigh: "xhigh" },
    compat: { forceAdaptiveThinking: true },
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  });
  assert.deepEqual(filled.model, {
    ...user,
    contextWindow: 200,
    thinkingLevelMap: { off: null, xhigh: "xhigh" },
    // The whole thinking compat follows pi's model; other compat keys stay.
    compat: { supportsStore: true, forceAdaptiveThinking: true },
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  });
  assert.equal(filled.changedCount, 4);
  // pi's defaults (null map, empty compat) clear stale thinking settings.
  assert.deepEqual(applyCatalogPreset(user, { thinkingLevelMap: null, compat: {} }).model.compat, { supportsStore: true });
  assert.equal(applyCatalogPreset(user, { thinkingLevelMap: null }).model.thinkingLevelMap, undefined);
  // A source that says "no reasoning" turns it off and leaves thinking alone.
  const plain = applyCatalogPreset(user, { reasoning: false, thinkingLevelMap: null });
  assert.equal(plain.model.reasoning, undefined);
  assert.deepEqual(plain.model.thinkingLevelMap, { high: null });
  // Same values in another key order are not a change.
  assert.equal(applyCatalogPreset(
    { id: "m", reasoning: true, compat: { forceAdaptiveThinking: true, supportsStore: true } },
    { compat: { forceAdaptiveThinking: true } },
  ).changedCount, 0);
  assert.equal(applyCatalogPreset({ id: "m", name: "" }, { name: "Model" }).model.name, "Model");
});

test("runtime override diffs never write SDK-ignored keys", () => {
  const runtime = {
    id: "gemini-3.8-flash",
    name: "Gemini 3.8 Flash",
    api: "antigravity-api",
    reasoning: true,
  };

  // `api` exists on the edited entry (the editor renders it) but the SDK does
  // not merge it from modelOverrides, so it must not become a diff.
  assert.equal(diffModelOverride(runtime, { ...runtime, api: "openai-responses", baseUrl: "https://model.invalid" }), undefined);
  assert.deepEqual(diffModelOverride(runtime, { ...runtime, name: "Renamed" }), { name: "Renamed" });
});

test("samplingParams drafts: objects pass, blank deletes, anything else blocks save", () => {
  assert.deepEqual(parseSamplingParamsDraft('{"instructions":"x","n":1,"b":true,"o":{"k":[1]}}'),
    { instructions: "x", n: 1, b: true, o: { k: [1] } });
  assert.equal(parseSamplingParamsDraft("  "), undefined);
  for (const bad of ["[1]", "null", "3", '"s"', "{bad"]) assert.equal(parseSamplingParamsDraft(bad), bad);
  assert.equal(findInvalidSamplingParams({ p: { models: [{ id: "m", samplingParams: { a: 1 } }] } }), undefined);
  const bad = (field) => ({ model: "p/m", field });
  assert.deepEqual(findInvalidSamplingParams({ p: { models: [{ id: "m", samplingParams: "{bad" }] } }), bad("samplingParams"));
  assert.deepEqual(findInvalidSamplingParams({ p: { modelOverrides: { m: { samplingParams: "[1]" } } } }), bad("samplingParams"));
  for (const malformed of [undefined, null, [], { p: null }, { p: { models: [null], modelOverrides: [] } }]) {
    assert.equal(findInvalidSamplingParams(malformed), undefined);
  }
  assert.deepEqual(findInvalidSamplingParams({ p: { models: null, modelOverrides: { m: { samplingParams: null } } } }), bad("samplingParams"));
});

test("samplingParamsByThinkingLevel: an object of pi thinking levels, each a JSON object", () => {
  const field = "samplingParamsByThinkingLevel";
  assert.equal(validSamplingParams(field, undefined), true);
  assert.equal(validSamplingParams(field, {}), true);
  assert.equal(validSamplingParams(field, { off: { temperature: 0.7 }, max: { top_k: 20, extra: { a: [1] } } }), true);
  for (const value of ["{bad", "[]", null, [], 3, { off: 0.7 }, { high: [] }, { high: null }, { hihg: { top_k: 1 } }, { auto: {} }]) {
    assert.equal(validSamplingParams(field, value), false, JSON.stringify(value));
  }
  assert.deepEqual(parseSamplingParamsDraft('{"low":{"top_p":0.9}}'), { low: { top_p: 0.9 } });
  assert.deepEqual(findInvalidSamplingParams({ p: { models: [{ id: "m", samplingParamsByThinkingLevel: { off: 1 } }] } }), { model: "p/m", field });
  assert.deepEqual(findInvalidSamplingParams({ p: { modelOverrides: { m: { samplingParamsByThinkingLevel: "{" } } } }), { model: "p/m", field });
  assert.equal(findInvalidSamplingParams({ p: { models: [{ id: "m", samplingParams: {}, samplingParamsByThinkingLevel: { high: {} } }] } }), undefined);
});

test("override samplingParamsByThinkingLevel strips saved keys per level, edits and clears", () => {
  const saved = { samplingParamsByThinkingLevel: { high: { top_k: 20 } } };
  // Catalog merged per level over a base that also set high.temperature and low.
  const runtime = withoutSavedSamplingParams({ id: "g", samplingParamsByThinkingLevel: { high: { top_k: 20, temperature: 1 }, low: { top_p: 0.5 } } }, saved);
  assert.deepEqual(runtime.samplingParamsByThinkingLevel, { high: { temperature: 1 }, low: { top_p: 0.5 } });
  assert.equal(withoutSavedSamplingParams({ id: "g", samplingParamsByThinkingLevel: { high: { top_k: 20 } } }, saved).samplingParamsByThinkingLevel, undefined);
  const shown = mergeRuntimeModel(runtime, saved);
  const edited = { high: { top_k: 40 } };
  assert.deepEqual(diffModelOverride(runtime, { ...shown, samplingParamsByThinkingLevel: edited }, saved), { samplingParamsByThinkingLevel: edited });
  assert.equal(diffModelOverride(runtime, { ...shown, samplingParamsByThinkingLevel: undefined }, saved), undefined);
});

test("override samplingParams survive later edits, clear cleanly, and keep unmanaged keys", () => {
  const saved = { samplingParams: { instructions: "x" }, samplingParamsByThinkingLevel: { high: { t: 1 } } };
  // The catalog already merged the saved override.
  const runtime = withoutSavedSamplingParams({ id: "g", name: "G", samplingParams: { instructions: "x" } }, saved);
  assert.equal(runtime.samplingParams, undefined);
  const shown = mergeRuntimeModel(runtime, saved);
  assert.deepEqual(diffModelOverride(runtime, { ...shown, name: "G2" }, saved),
    { ...saved, name: "G2" });
  const cleared = diffModelOverride(runtime, { ...shown, samplingParams: undefined }, saved);
  assert.deepEqual(cleared, { samplingParamsByThinkingLevel: { high: { t: 1 } } });
  assert.equal(mergeRuntimeModel(runtime, cleared).samplingParams, undefined);
  assert.deepEqual(diffModelOverride({ name: "G" }, { name: "G" }, { id: "g", name: "Old", custom: true }), { custom: true });
});

function panel(t, document, respond = () => Response.json(document)) {
  const writes = [], errors = [];
  t.mock.method(globalThis, "fetch", async (_, request) => {
    if (request?.method === "PUT") writes.push(JSON.parse(request.body));
    return respond(request?.method ?? "GET");
  });
  const saveScope = async (update) => Boolean(await writeEnabledModels("/fixture", update, { t: key => key, setError: value => errors.push(value), onWrite() {} }));
  return { writes, errors, saveScope };
}

const singleModel = { source: "none", patterns: [], readOnly: false, visible: [{ provider: "p", id: "one" }], matches: {}, pins: {}, defined: ["p/one"] };

test("switching off the only model without enabledModels reports the keep-one warning and writes nothing", async (t) => {
  const state = panel(t, singleModel);
  await state.saveScope(document => removeModelFromScope(document, "p/one"));
  assert.deepEqual(state.errors, ["models.keepOneModel"]);
  assert.deepEqual(state.writes, []);
});

test("an existing wholly unmatched rule still permits explicit removal", async (t) => {
  const state = panel(t, { ...singleModel, source: "global", patterns: ["gone/**"], matches: { "gone/**": [] } });
  assert.equal(await state.saveScope(current => removePattern(current.patterns, "gone/**")), true);
  assert.deepEqual(state.writes, [{ cwd: "/fixture", patterns: [] }]);
});

for (const failingMethod of ["GET", "PUT"]) {
  test(`enabled-models switch reports HTTP 502 for a non-JSON ${failingMethod} response`, async (t) => {
    const state = panel(t, singleModel, (method) => method === failingMethod
      ? new Response("<h1>Bad gateway</h1>", { status: 502 }) : Response.json(singleModel));
    assert.equal(await state.saveScope(() => ["p/one", "p/two"]), false);
    assert.equal(state.errors.at(-1), "HTTP 502");
    assert.equal(state.writes.length, failingMethod === "GET" ? 0 : 1);
  });
}

test("enabled-models switch keeps its special message for untrusted projects", async (t) => {
  const state = panel(t, singleModel, (method) => method === "PUT"
    ? Response.json({ code: "untrusted", error: "Project is not trusted" }, { status: 403 }) : Response.json(singleModel));
  assert.equal(await state.saveScope(() => ["p/one", "p/two"]), false);
  assert.equal(state.errors.at(-1), "models.scopeReadOnly");
});
