import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { performance } from "node:perf_hooks";
import { createJiti } from "jiti";
import { fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

// === model-config-services.test.mjs ===
{
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createModelsConfigServices, getModelsConfigReadServices, shippedModels } = await jiti.import("./model-config-services.ts");
const { invalidateModelsCache } = await jiti.import("./models-cache.ts");
const { loadSkillsWithInstallInfo } = await jiti.import("./skills-service.ts");
const { DefaultResourceLoader, ProjectTrustStore } = await import("@earendil-works/pi-coding-agent");

// Every file and credential store belongs to this fixture, never ~/.pi.
test("settings read services cache and extension-free skills", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-settings-services-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const other = join(root, "other");
  await Promise.all([mkdir(agentDir), mkdir(cwd), mkdir(other)]);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  globalThis.__settingsFactoryCount = 0;
  const extension = join(agentDir, "slow.mjs");
  await writeFile(extension, `export default async function () {
    globalThis.__settingsFactoryCount++;
    if (globalThis.__settingsFactoryEntered) globalThis.__settingsFactoryEntered();
    if (globalThis.__settingsFactoryHang) await globalThis.__settingsFactoryHang;
    await new Promise(resolve => setTimeout(resolve, 40));
  }`);
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ extensions: [extension] }));
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    delete globalThis.__piModelsConfigReadServices;
    delete globalThis.__piShippedModelsCache;
    delete globalThis.__settingsFactoryCount;
    delete globalThis.__settingsFactoryHang;
    delete globalThis.__settingsFactoryEntered;
    await rm(root, { recursive: true, force: true });
  });

  await t.test("concurrent requests share one build; warm reads avoid factories", async () => {
    const start = performance.now();
    await createModelsConfigServices(cwd);
    const freshMs = performance.now() - start;
    const count = globalThis.__settingsFactoryCount;
    const [a, b] = await Promise.all([getModelsConfigReadServices(cwd), getModelsConfigReadServices(cwd)]);
    assert.equal(a, b);
    assert.equal(globalThis.__settingsFactoryCount, count + 1);
    const warmStart = performance.now();
    assert.equal(await getModelsConfigReadServices(cwd), a);
    console.log(`service timing: fresh=${freshMs.toFixed(1)}ms warm=${(performance.now() - warmStart).toFixed(1)}ms (one 40ms extension)`);
  });

  await t.test("concurrent getAvailable reads both see newly available auth", async () => {
    const { modelRuntime } = await getModelsConfigReadServices(cwd);
    const faux = fauxProvider({ provider: "concurrent-auth", models: [{ id: "model" }] });
    let authenticated = false;
    faux.provider.auth.apiKey.resolve = async () => {
      await new Promise(resolve => setImmediate(resolve));
      return authenticated ? { auth: {} } : undefined;
    };
    modelRuntime.registerNativeProvider(faux.provider);
    const refs = models => models.filter(model => model.provider === "concurrent-auth").map(model => model.id);
    assert.deepEqual(refs(await modelRuntime.getAvailable()), []);
    authenticated = true;
    const [first, second] = await Promise.all([modelRuntime.getAvailable(), modelRuntime.getAvailable()]);
    assert.deepEqual(refs(first), ["model"]);
    assert.deepEqual(refs(second), ["model"]);
    const rejected = modelRuntime.getAvailable(undefined, { signal: AbortSignal.abort() });
    const next = modelRuntime.getAvailable();
    await assert.rejects(rejected);
    assert.deepEqual(refs(await next), ["model"], "a failed read does not poison the queue");
  });

  await t.test("cwd, agentDir, trust, config files and explicit invalidation separate builds", async () => {
    let a = await getModelsConfigReadServices(cwd);
    assert.notEqual(await getModelsConfigReadServices(other), a);
    for (const file of ["models.json", "auth.json", "models-store.json", "settings.json"]) {
      const path = join(agentDir, file);
      await writeFile(path, file === "settings.json" ? JSON.stringify({ extensions: [extension], enabledModels: ["test/*"] }) : "{}");
      const b = await getModelsConfigReadServices(cwd);
      assert.notEqual(b, a, file);
      a = b;
    }
    invalidateModelsCache();
    const b = await getModelsConfigReadServices(cwd);
    assert.notEqual(b, a);
    await mkdir(join(cwd, ".pi"));
    await writeFile(join(cwd, ".pi", "settings.json"), "{}");
    const untrusted = await getModelsConfigReadServices(cwd);
    new ProjectTrustStore(agentDir).set(cwd, true);
    assert.notEqual(await getModelsConfigReadServices(cwd), untrusted);
    const secondAgent = join(root, "agent2");
    await mkdir(secondAgent);
    process.env.PI_CODING_AGENT_DIR = secondAgent;
    assert.notEqual(await getModelsConfigReadServices(cwd), b);
    process.env.PI_CODING_AGENT_DIR = agentDir;
  });

  await t.test("LRU is bounded and expired entries rebuild", async () => {
    for (let i = 0; i < 9; i++) {
      const dir = join(root, `cwd-${i}`);
      await mkdir(dir);
      await getModelsConfigReadServices(dir);
    }
    assert.equal(globalThis.__piModelsConfigReadServices.size, 8);
    const a = await getModelsConfigReadServices(cwd);
    for (const entry of globalThis.__piModelsConfigReadServices.values()) entry.expiresAt = 0;
    assert.notEqual(await getModelsConfigReadServices(cwd), a);
  });

  await t.test("timed-out factory is evicted and does not block a later build", async (t) => {
    invalidateModelsCache();
    let release;
    globalThis.__settingsFactoryHang = new Promise(resolve => { release = resolve; });
    const entered = new Promise(resolve => { globalThis.__settingsFactoryEntered = resolve; });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pending = getModelsConfigReadServices(cwd);
    const rejected = assert.rejects(pending, /timed out/);
    await entered;
    t.mock.timers.tick(30_000);
    await rejected;
    t.mock.timers.reset();
    delete globalThis.__settingsFactoryHang;
    delete globalThis.__settingsFactoryEntered;
    release();
    const services = await getModelsConfigReadServices(cwd);
    assert.ok(services.modelRuntime);
  });

  await t.test("invalidation detaches a pending build without poisoning its replacement", async () => {
    invalidateModelsCache();
    let release;
    globalThis.__settingsFactoryHang = new Promise(resolve => { release = resolve; });
    const entered = new Promise(resolve => { globalThis.__settingsFactoryEntered = resolve; });
    const pending = getModelsConfigReadServices(cwd);
    await entered;
    invalidateModelsCache();
    delete globalThis.__settingsFactoryHang;
    delete globalThis.__settingsFactoryEntered;
    const replacement = await getModelsConfigReadServices(cwd);
    release();
    assert.notEqual(await pending, replacement);
    assert.equal(await getModelsConfigReadServices(cwd), replacement);
  });

  await t.test("skills skip factories and still list disabled skills", async () => {
    for (const name of ["on", "off"]) {
      const dir = join(agentDir, "skills", name);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Test skill\n---\nTest\n`);
    }
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ extensions: [extension], skills: ["-skills/off/SKILL.md"] }));
    const beforeStart = performance.now();
    await new DefaultResourceLoader({ cwd, agentDir }).reload();
    const beforeMs = performance.now() - beforeStart;
    const count = globalThis.__settingsFactoryCount;
    const afterStart = performance.now();
    const result = await loadSkillsWithInstallInfo(cwd);
    console.log(`skills timing: before=${beforeMs.toFixed(1)}ms after=${(performance.now() - afterStart).toFixed(1)}ms (one 40ms extension)`);
    assert.equal(globalThis.__settingsFactoryCount, count);
    assert.equal(result.skills.find(skill => skill.name === "on")?.enabled, true);
    assert.equal(result.skills.find(skill => skill.name === "off")?.enabled, false);
  });

  await t.test("shippedModels caches warm reads and invalidates when models-store.json changes", async () => {
    const first = await shippedModels();
    const second = await shippedModels();
    assert.equal(first, second);
    await writeFile(join(agentDir, "models-store.json"), "{}");
    const third = await shippedModels();
    assert.notEqual(third, first);
  });
});

test("read routes share services while picker writes and auth mutations stay fresh", async () => {
  const picker = await readFile(new URL("../app/api/models-config/picker/route.ts", import.meta.url), "utf8");
  assert.match(picker.slice(picker.indexOf("export async function GET"), picker.indexOf("export async function PUT")), /getModelsConfigReadServices\(resolved.cwd\)/);
  assert.match(picker.slice(picker.indexOf("export async function PUT")), /createModelsConfigServices\(resolved.cwd\)/);
  for (const route of ["auth/providers", "models", "models-config/runtime", "models-config/discover"]) {
    const source = await readFile(new URL(`../app/api/${route}/route.ts`, import.meta.url), "utf8");
    assert.match(source, /getModelsConfigReadServices/);
    assert.doesNotMatch(source, /createModelsConfigServices/);
  }
  const plugins = await readFile(new URL("../app/api/plugins/route.ts", import.meta.url), "utf8");
  assert.match(plugins, /invalidateModelsCache\(\);\n\s*return NextResponse.json\(await readPlugins\(body.cwd\)\)/);
});
}

// === model-config-validation.test.mjs ===
{
const { InvalidProviderEntryError, validateProviderEntries } = await createJiti(import.meta.url).import("./model-config-validation.ts");

test("provider validation agrees with the SDK's catalog-independent composition rules", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-provider-validation-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cases = [
    [{ api: "openai-completions" }, "empty"],
    [{}, "empty"],
    [{ name: "Display only", models: [], modelOverrides: {} }, "empty"],
    [{ oauth: "radius" }, "oauthBaseUrl"],
    [{ modelOverrides: { m: { contextWindow: 1000 } } }, null],
    [{ headers: {} }, null],
    [{ compat: {} }, null],
    [{ apiKey: "TEST_ONLY_KEY" }, null],
    [{ authHeader: false }, null],
    [{ oauth: "radius", baseUrl: "https://example.test" }, null],
    [{ baseUrl: "https://example.test", api: "openai-completions", models: [{ id: "m" }] }, null],
  ];
  for (const [entry, reason] of cases) {
    const providers = { valid: { headers: {} }, relay: entry };
    if (reason) {
      assert.throws(() => validateProviderEntries(providers), (error) => (
        error instanceof InvalidProviderEntryError && error.provider === "relay" && error.reason === reason
      ));
    } else validateProviderEntries(providers);
    const modelsPath = join(dir, "models.json");
    await writeFile(modelsPath, JSON.stringify({ providers }));
    const runtime = await ModelRuntime.create({
      authPath: join(dir, "auth.json"), modelsPath, modelsStorePath: join(dir, "models-store.json"), refreshOnCreate: false,
    });
    if (reason) assert.match(runtime.getError() ?? "", /Provider.*relay/);
    else assert.equal(runtime.getError(), undefined);
  }
  assert.throws(() => validateProviderEntries({ relay: { models: [{ id: " " }] } }), /Provider relay/);
});
}

// === model-picker-route.test.mjs ===
{
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  allPatternsUnmatched,
  describeEnabledModels,
  enabledModelsWriteScope,
  normalizePatterns,
  patternsToStore,
  samePickerPatterns,
  unresolvedPatterns,
} = await jiti.import("./model-picker.ts");
const { resolveVisibleModels } = await jiti.import("./model-scope.ts");

test("unmatched rules use SDK semantics, including nested IDs, pins and a signed-out provider", async () => {
  const patterns = ["openai/**:high", "gateway/*", "gateway/**", "gateway/**:high", "missing-*"];
  const available = [{ provider: "gateway", id: "vendor/opus", name: "Opus", reasoning: true }];
  const snapshot = { getAvailable: async () => available };
  const matches = Object.fromEntries(await Promise.all(patterns.map(async pattern => {
    const scope = await resolveVisibleModels(snapshot, [pattern]);
    return [pattern, scope.scopedModels.map(({ model }) => ({ ref: `${model.provider}/${model.id}` }))];
  })));
  assert.deepEqual(unresolvedPatterns({ patterns, visible: ["gateway/vendor/opus"], matches }), ["openai/**:high", "gateway/*", "missing-*"]);
  assert.equal(allPatternsUnmatched({ "openai/**:high": [] }), true, "the final signed-out rule can be removed");
  assert.equal(allPatternsUnmatched(matches), false, "a still-matching scope cannot be emptied");
  assert.deepEqual((await resolveVisibleModels(snapshot, [patterns[0]])).visible, available, "fallback must not turn an unmatched rule into a match");
});

const source = await readFile(new URL("../app/api/models-config/picker/route.ts", import.meta.url), "utf8");

/**
 * The route is the only writer of `enabledModels`, so its decisions are worth
 * testing directly rather than through the panel that calls it.
 */
test("an empty pattern list deletes the key rather than storing an empty array", () => {
  assert.equal(patternsToStore([]), undefined);
  assert.equal(patternsToStore(["  ", ""]), undefined);
  assert.deepEqual(patternsToStore([" xai/grok-4.7 "]), ["xai/grok-4.7"]);
});

test("the write goes to the file that owns the key", () => {
  // A project-level key must be written back to the project, or the override
  // would be silently promoted to global on the next edit.
  assert.equal(enabledModelsWriteScope("project"), "project");
  assert.equal(enabledModelsWriteScope("global"), "global");
  assert.equal(enabledModelsWriteScope("none"), "global");
});

test("an unchanged write is detected so the route can skip it", () => {
  assert.equal(samePickerPatterns(["a", "b"], ["a", "b"]), true);
  assert.equal(samePickerPatterns([" a ", "b"], ["a", "b"]), true);
  assert.equal(samePickerPatterns(undefined, []), true);
  assert.equal(samePickerPatterns(["a"], ["a", "b"]), false);
  // Order is part of the stored document.
  assert.equal(samePickerPatterns(["b", "a"], ["a", "b"]), false);
});

test("an untrusted project is read-only and reports the scope it would write", () => {
  const doc = describeEnabledModels({
    globalPatterns: undefined,
    globalHasKey: false,
    projectPatterns: ["anthropic/*"],
    projectHasKey: true,
    projectWritable: false,
  });
  assert.equal(doc.source, "project");
  assert.equal(doc.readOnly, true);
  assert.equal(enabledModelsWriteScope(doc.source), "project");
  // Normalizing a stored list must not invent entries.
  assert.deepEqual(normalizePatterns(["anthropic/*"]), ["anthropic/*"]);
});

test("the panel state carries a credential-blind definition set and ambiguity", () => {
  // `defined` is what makes the orphan cascade safe: it is populated from
  // getModels(), which does not filter by credentials. If this ever switches to
  // the credential-aware call, a signed-out provider would look deleted.
  assert.match(source, /defined: modelRuntime\.getModels\(\)\.map\(/);
  assert.doesNotMatch(source, /defined: .*getAvailable/);
  assert.match(source, /scope\.ambiguous\.length > 0 \? \{ ambiguous: scope\.ambiguous \}/);
});

test("exact-entry edits receive SDK matches from one availability snapshot, without fallback models", () => {
  assert.match(source, /const available = await modelRuntime\.getAvailable\(\)/);
  assert.match(source, /const snapshot = \{ getAvailable: async \(\) => available \} as ModelRuntime/);
  assert.match(source, /resolveVisibleModels\(snapshot, \[pattern\]\)/);
  assert.match(source, /resolved\.scopedModels\.map/);
  assert.doesNotMatch(source, /resolved\.visible/);
});

test("the route does not swallow a resolution failure into an empty list", () => {
  // A failed resolve must surface as an error, never as "no models", which the
  // panel would render as an empty list and then let the user overwrite.
  assert.match(source, /catch \(error\) \{\n\s*return NextResponse\.json\(\{ error: error instanceof Error \? error\.message : String\(error\) \}, \{ status: 500 \}\)/);
});
}

// === model-scope.test.mjs ===
{
async function loadSubject() {
  try {
    const { createJiti } = await import("jiti");
    return createJiti(import.meta.url).import("./model-scope.ts");
  } catch {
    return import("./model-scope.ts");
  }
}

const { orderSelectorModels, resolveVisibleModels, selectInitialModelScope } = await loadSubject();

const MODELS = [
  { id: "claude-opus-5", provider: "anthropic", name: "Claude Opus 5" },
  { id: "claude-sonnet-5", provider: "anthropic", name: "Claude Sonnet 5" },
  { id: "claude-sonnet-4-6", provider: "anthropic", name: "Claude Sonnet 4.6" },
  { id: "claude-opus-4-8", provider: "acme-gateway", name: "Claude Opus 4.8 (Acme)" },
  { id: "claude-sonnet-5", provider: "acme-gateway", name: "Claude Sonnet 5 (Acme)" },
  { id: "gpt-5.6-sol", provider: "acme-gateway-openai", name: "GPT-5.6 (Acme)" },
];

const runtime = { getAvailable: async () => MODELS };

const refs = (result) => result.visible.map((m) => `${m.provider}/${m.id}`);

test("returns every available model when no patterns are configured", async () => {
  for (const patterns of [undefined, [], ["", "   "]]) {
    const result = await resolveVisibleModels(runtime, patterns);
    assert.deepEqual(refs(result), MODELS.map((m) => `${m.provider}/${m.id}`));
    assert.deepEqual(result.scopedModels, []);
    assert.deepEqual(result.warnings, []);
  }
});

test("forwards the startup deadline signal to availability checks with and without a scope", async () => {
  const { signal } = new AbortController();
  const cancellableRuntime = { getAvailable: async (provider, options) => {
    assert.equal(provider, undefined);
    assert.equal(options.signal, signal);
    return MODELS;
  } };
  for (const patterns of [undefined, ["anthropic/*"]]) {
    assert.ok((await resolveVisibleModels(cancellableRuntime, patterns, signal)).visible.length > 0);
  }
});

test("expands provider globs alongside exact references (#307)", async () => {
  const result = await resolveVisibleModels(runtime, [
    "anthropic/claude-sonnet-5",
    "anthropic/claude-opus-5",
    "acme-gateway/*",
    "acme-gateway-openai/*",
  ]);

  assert.deepEqual(refs(result).sort(), [
    "acme-gateway-openai/gpt-5.6-sol",
    "acme-gateway/claude-opus-4-8",
    "acme-gateway/claude-sonnet-5",
    "anthropic/claude-opus-5",
    "anthropic/claude-sonnet-5",
  ]);
  assert.deepEqual(result.warnings, []);
});

test("matches bare model id globs across providers without duplicates", async () => {
  const result = await resolveVisibleModels(runtime, ["*sonnet*"]);

  assert.deepEqual(refs(result).sort(), [
    "acme-gateway/claude-sonnet-5",
    "anthropic/claude-sonnet-4-6",
    "anthropic/claude-sonnet-5",
  ]);
});

test("an ambiguous bare exact model id enables every provider's match and is reported", async () => {
  // pi 1.3: `enabledModels` adds the model for each provider that offers it and warns.
  const result = await resolveVisibleModels(runtime, ["claude-sonnet-5", "anthropic/claude-opus-5"]);
  assert.deepEqual(result.ambiguous, ["claude-sonnet-5"]);
  assert.deepEqual(refs(result).sort(), [
    "acme-gateway/claude-sonnet-5",
    "anthropic/claude-opus-5",
    "anthropic/claude-sonnet-5",
  ]);
  assert.deepEqual(result.warnings, []);
});

test("accepts provider-qualified and unique bare exact model ids", async () => {
  const qualified = await resolveVisibleModels(runtime, ["acme-gateway/claude-sonnet-5"]);
  assert.deepEqual(refs(qualified), ["acme-gateway/claude-sonnet-5"]);

  const unique = await resolveVisibleModels(runtime, ["gpt-5.6-sol"]);
  assert.deepEqual(refs(unique), ["acme-gateway-openai/gpt-5.6-sol"]);
});

test("reports an ambiguous bare exact model id with a thinking suffix", async () => {
  const result = await resolveVisibleModels(runtime, ["claude-sonnet-5:high"]);
  assert.deepEqual(result.ambiguous, ["claude-sonnet-5:high"]);
  assert.deepEqual(refs(result).sort(), ["acme-gateway/claude-sonnet-5", "anthropic/claude-sonnet-5"]);
  assert.deepEqual(result.thinkingLevelPins, {
    "acme-gateway/claude-sonnet-5": "high",
    "anthropic/claude-sonnet-5": "high",
  });
});

test("keeps thinking-level suffixes out of the matched reference and reports them as pins", async () => {
  const pinned = await resolveVisibleModels(runtime, ["anthropic/*:high"]);
  assert.deepEqual(refs(pinned).sort(), [
    "anthropic/claude-opus-5",
    "anthropic/claude-sonnet-4-6",
    "anthropic/claude-sonnet-5",
  ]);
  assert.deepEqual(pinned.thinkingLevelPins, {
    "anthropic/claude-opus-5": "high",
    "anthropic/claude-sonnet-5": "high",
    "anthropic/claude-sonnet-4-6": "high",
  });

  const single = await resolveVisibleModels(runtime, ["acme-gateway/claude-opus-4-8:low"]);
  assert.deepEqual(refs(single), ["acme-gateway/claude-opus-4-8"]);
  assert.deepEqual(single.thinkingLevelPins, { "acme-gateway/claude-opus-4-8": "low" });
});

test("leaves models without a pinned thinking level unpinned", async () => {
  const result = await resolveVisibleModels(runtime, ["anthropic/claude-opus-5:high", "acme-gateway/*"]);

  assert.deepEqual(result.thinkingLevelPins, { "anthropic/claude-opus-5": "high" });
});

test("keeps models that matched and stays quiet about leftover unmatched globs", async () => {
  const result = await resolveVisibleModels(runtime, [
    "anthropic/claude-opus-5",
    "retired-provider/old-model-*",
    "ghost-gateway/*",
  ]);

  assert.deepEqual(refs(result), ["anthropic/claude-opus-5"]);
  assert.deepEqual(result.warnings, []);
});

test("keeps unmatched exact and malformed glob warnings when another model matches", async () => {
  const result = await resolveVisibleModels(runtime, [
    "anthropic/claude-opus-5",
    "typo-model",
    "ghost-gateway/*:bogus",
  ]);

  assert.deepEqual(refs(result), ["anthropic/claude-opus-5"]);
  assert.deepEqual(result.warnings, [
    'No models match pattern "typo-model"',
    'No models match pattern "ghost-gateway/*:bogus"',
  ]);
});

test("falls back to all available models when nothing matches at all", async () => {
  const result = await resolveVisibleModels(runtime, ["ghost-gateway/*"]);

  assert.deepEqual(refs(result), MODELS.map((m) => `${m.provider}/${m.id}`));
  assert.equal(result.warnings.length, 1);
  assert.deepEqual(result.scopedModels, []);
  assert.deepEqual(result.thinkingLevelPins, {});
});

test("selects the saved scoped default and applies its thinking pin", async () => {
  const scope = await resolveVisibleModels(runtime, [
    "anthropic/claude-opus-5:high",
    "acme-gateway/*:low",
  ]);
  const initial = selectInitialModelScope(scope, {
    defaultModel: { provider: "acme-gateway", modelId: "claude-sonnet-5" },
  });

  assert.equal(`${initial.model.provider}/${initial.model.id}`, "acme-gateway/claude-sonnet-5");
  assert.equal(initial.thinkingLevel, "low");
  assert.equal(initial.scopedModels.length, 3);
});

test("uses the saved default without creating a synthetic scope when unconfigured", async () => {
  const scope = await resolveVisibleModels(runtime, undefined);
  const initial = selectInitialModelScope(scope, {
    defaultModel: { provider: "acme-gateway-openai", modelId: "gpt-5.6-sol" },
  });

  assert.equal(`${initial.model.provider}/${initial.model.id}`, "acme-gateway-openai/gpt-5.6-sol");
  assert.equal(initial.thinkingLevel, undefined);
  assert.deepEqual(initial.scopedModels, []);
});

test("uses resolver order when the saved default is outside the enabled scope", async () => {
  const scope = await resolveVisibleModels(runtime, [
    "anthropic/claude-opus-5:high",
    "anthropic/claude-sonnet-5:low",
  ]);
  const initial = selectInitialModelScope(scope, {
    defaultModel: { provider: "acme-gateway-openai", modelId: "gpt-5.6-sol" },
  });

  assert.equal(`${initial.model.provider}/${initial.model.id}`, "anthropic/claude-opus-5");
  assert.equal(initial.thinkingLevel, "high");
});

test("applies a requested scoped model pin unless thinking was explicitly overridden", async () => {
  const scope = await resolveVisibleModels(runtime, ["anthropic/*:high"]);
  const requestedModel = { provider: "anthropic", modelId: "claude-sonnet-5" };

  assert.equal(
    selectInitialModelScope(scope, { requestedModel }).thinkingLevel,
    "high",
  );
  assert.equal(
    selectInitialModelScope(scope, { requestedModel, thinkingLevel: "low" }).thinkingLevel,
    "low",
  );
  assert.equal(
    selectInitialModelScope(scope, { requestedModel, thinkingLevel: "off" }).thinkingLevel,
    "off",
  );
});

test("an explicit model may lie outside the enabled scope, as pi's --model; an unavailable one is refused", async () => {
  const scope = await resolveVisibleModels(runtime, ["anthropic/*:high"]);
  assert.deepEqual(scope.available.map((m) => m.id), MODELS.map((m) => m.id));

  const outside = selectInitialModelScope(scope, {
    requestedModel: { provider: "acme-gateway", modelId: "claude-sonnet-5" },
  });
  assert.equal(`${outside.model.provider}/${outside.model.id}`, "acme-gateway/claude-sonnet-5");
  assert.equal(outside.thinkingLevel, undefined, "the scope's :high pin is not the outside model's");
  assert.equal(outside.scopedModels.length, 3, "the scope itself is unchanged");

  assert.throws(
    () => selectInitialModelScope(scope, { requestedModel: { provider: "acme-gateway", modelId: "missing" } }),
    /Model is not available: acme-gateway\/missing/,
  );
});

test("orders the selector like pi's /model, keeping models.json order", async () => {
  // Registry order: a models.json provider lists its models in file order.
  const registry = [
    { id: "zeta-flagship", provider: "zz-gateway", name: "Zeta Flagship" },
    { id: "alpha-cheap", provider: "zz-gateway", name: "Alpha Cheap" },
    { id: "gpt-5.6-sol", provider: "acme", name: "GPT-5.6" },
    { id: "deepseek-v4", provider: "acme", name: "DeepSeek V4" },
  ];
  const registryRuntime = { getAvailable: async () => registry };
  const ordered = (scope) => orderSelectorModels(scope).map((m) => `${m.provider}/${m.id}`);

  // Unscoped: grouped by provider id, never sorted by name.
  assert.deepEqual(ordered(await resolveVisibleModels(registryRuntime, undefined)), [
    "acme/gpt-5.6-sol",
    "acme/deepseek-v4",
    "zz-gateway/zeta-flagship",
    "zz-gateway/alpha-cheap",
  ]);
  // A scope keeps the enabledModels order.
  assert.deepEqual(
    ordered(await resolveVisibleModels(registryRuntime, ["zz-gateway/alpha-cheap", "acme/*", "zeta-flagship"])),
    ["zz-gateway/alpha-cheap", "acme/gpt-5.6-sol", "acme/deepseek-v4", "zz-gateway/zeta-flagship"],
  );
});
}
