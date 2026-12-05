import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import fs, { mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import _fs_1, { mkdtemp, mkdir, rm, symlink, writeFile, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// === subagent-bridge.test.mjs ===
{
const jiti = createJiti(import.meta.url);
const { createSubagentBridge, createSubagentBridgeV2, installSubagentBridge } = await jiti.import("./subagent-bridge.ts");
const { createSubagentController } = await jiti.import("./subagent-runtime.ts");

function host({ sessionId = "parent", tools = ["read", "Agent"], header = {}, entries = [] } = {}) {
  const sessionManager = { getHeader: () => header, getEntries: () => entries, getSessionId: () => sessionId };
  return {
    cwd: "/project",
    isAlive: () => true,
    inner: {
      sessionManager,
      getActiveToolNames: () => tools,
      scopedModels: [{ model: { provider: "claude", id: "opus" } }],
      modelRuntime: { getAvailableSnapshot: () => [{ provider: "claude", id: "opus" }, { provider: "x", id: "y" }] },
    },
  };
}

const profiles = [
  { name: "explore", description: "Read code", enabled: true, inheritContext: false, model: "x/y" },
  { name: "off", description: "Disabled", enabled: false, inheritContext: false },
];

const run = { sessionId: "child", parentToolCallId: "call", profile: "explore", description: "d", status: "queued", runInBackground: false, createdAt: "t" };

test("both bridge versions install independently and follow the same Agent eligibility", (t) => {
  const meta = { type: "custom", customType: "pi-web:subagent", data: { version: 1, parentSessionId: "p", parentSessionPath: "/p" } };
  for (const [version, createBridge] of [[1, createSubagentBridge], [2, createSubagentBridgeV2]]) {
    const bridgeFor = (session) => createBridge({}, () => session, () => profiles);
    const bridge = bridgeFor(host());
    const key = Symbol.for(`pi-web.subagent-bridge.v${version}`);
    const previous = globalThis[key];
    t.after(() => {
      if (previous === undefined) delete globalThis[key];
      else globalThis[key] = previous;
    });
    installSubagentBridge(bridge);
    assert.equal(globalThis[key], bridge);
    assert.equal(bridge.version, version);
    assert.deepEqual(bridge.available("parent"), {
      profiles: [{ name: "explore", description: "Read code", model: "x/y", inheritContext: false }],
      models: ["claude/opus"],
    });
    assert.equal(bridgeFor(host({ tools: ["read"] })).available("parent"), null);
    assert.equal(bridgeFor(host({ header: { piWebSide: { parentSessionId: "main" } } })).available("parent"), null);
    assert.equal(bridgeFor(host({ entries: [meta] })).available("parent"), null);
    assert.equal(bridgeFor(undefined).available("parent"), null);
  }
  assert.equal(globalThis[Symbol.for("pi-web.subagent-bridge.v1")].version, 1);
});

test("bridged runs are foreground without the parent's signal, and resume keeps the child's title", async () => {
  const calls = [];
  const execution = { run, completion: Promise.resolve({ ...run, status: "completed", result: "done" }) };
  const controller = {
    extensionRuntime: {
      start: async (request) => { calls.push(["start", request]); return execution; },
      resume: async (request) => { calls.push(["resume", request]); return execution; },
    },
    wait: async (id) => (id === "child" ? { ...run, status: "completed", result: "the report" } : null),
  };
  const parent = host();
  const bridge = createSubagentBridge(controller, () => parent, () => profiles);

  const started = await bridge.start({ parentSessionId: "parent", parentToolCallId: "call", profile: "explore", task: "look", description: "d", model: "claude/opus", inputFiles: ["notes.md"], isolation: "worktree" });
  assert.equal(started.details.kind, "pi-web-subagent");
  assert.equal(started.details.sessionId, "child");
  const [, startRequest] = calls[0];
  assert.equal(startRequest.runInBackground, false);
  assert.equal(startRequest.signal, undefined);
  assert.equal(startRequest.parentContext.sessionManager, parent.inner.sessionManager);
  assert.equal(startRequest.model, "claude/opus");
  assert.equal(startRequest.inputFiles, undefined);
  assert.equal(startRequest.isolation, undefined);

  await bridge.resume({ parentSessionId: "parent", parentToolCallId: "call2", sessionId: "child", task: "more", description: "Ignored by v1" });
  assert.equal(calls[1][1].description, "");
  assert.equal(calls[1][1].runInBackground, false);

  assert.equal((await bridge.wait("child")).text, "the report");
  await assert.rejects(bridge.wait("nope"), /Unknown subagent/);

  const denied = createSubagentBridge(controller, () => host({ tools: [] }), () => profiles);
  await assert.rejects(denied.start({ parentSessionId: "parent", parentToolCallId: "c", profile: "explore", task: "t", description: "" }), /cannot start/);
});

test("bridge v2 forwards native start and resume options", async (t) => {
  const execution = { run: { ...run, runInBackground: true }, completion: Promise.resolve(run) };
  const start = t.mock.fn(async () => execution);
  const resume = t.mock.fn(async () => execution);
  const bridge = createSubagentBridgeV2({ extensionRuntime: { start, resume } }, () => host(), () => profiles);
  const inputFiles = ["notes.md", "docs/task.md"];
  await bridge.start({ parentSessionId: "parent", parentToolCallId: "call", profile: "explore", task: "look", description: "Review", inputFiles, isolation: "worktree" });
  const [startRequest] = start.mock.calls[0].arguments;
  assert.equal(startRequest.inputFiles, inputFiles);
  assert.equal(startRequest.isolation, "worktree");

  const request = { parentSessionId: "parent", parentToolCallId: "call2", sessionId: "child", task: "more" };
  await bridge.resume({ ...request, description: "New title" });
  await bridge.resume(request);
  await bridge.resume({ ...request, description: "" });
  assert.deepEqual(resume.mock.calls.map(({ arguments: [params] }) => params.description), ["New title", "", ""]);

  // Agent's own rules, shared rather than copied by callers
  await assert.rejects(bridge.start({ parentSessionId: "parent", parentToolCallId: "c", task: "t", description: "d" }), /subagent_type is required: general-purpose is disabled\. Available types: explore\./);
  const withDefault = createSubagentBridgeV2({ extensionRuntime: { start, resume } }, () => host(), () => [...profiles, { name: "General-Purpose", description: "All", enabled: true, inheritContext: false }]);
  await withDefault.start({ parentSessionId: "parent", parentToolCallId: "c", task: "t", description: "d" });
  assert.equal(start.mock.calls.at(-1).arguments[0].profile, "General-Purpose");
  await assert.rejects(bridge.resume({ ...request, model: "claude/opus" }), /resume keeps the subagent's model/);
  await assert.rejects(bridge.resume({ ...request, inputFiles: ["a.md"], isolation: "worktree" }), /create-only options: input_files, isolation/);
  assert.equal(resume.mock.callCount(), 3);
});

test("bridge v2 steers only a running child owned by an eligible parent", async (t) => {
  const previousRuns = globalThis.__piSubagentRuns;
  const child = { run: { ...run, parentSessionId: "parent", status: "running" } };
  globalThis.__piSubagentRuns = new Map([["child", child]]);
  t.after(() => { globalThis.__piSubagentRuns = previousRuns; });
  const steer = t.mock.fn(async () => {});
  const sessions = new Map([
    ["parent", host()],
    ["other", host({ sessionId: "other" })],
    ["ineligible", host({ sessionId: "ineligible", tools: ["read"] })],
    ["child", { isAlive: () => true, isRunning: () => true, inner: { steer } }],
  ]);
  const getSession = (id) => sessions.get(id);
  const controller = createSubagentController({ getSession });
  const runtimeSteer = t.mock.method(controller.extensionRuntime, "steer");
  const bridge = createSubagentBridgeV2(controller, getSession, () => profiles);
  const request = { parentSessionId: "parent", sessionId: "child", message: "  Focus on the tests.  " };

  await assert.rejects(bridge.steer({ ...request, parentSessionId: "ineligible" }), /cannot start/);
  assert.equal(runtimeSteer.mock.callCount(), 0);
  await assert.rejects(bridge.steer({ ...request, parentSessionId: "other" }), /does not belong to this parent/);
  assert.equal(steer.mock.callCount(), 0);
  assert.deepEqual(await bridge.steer(request), { text: "Steering message sent to child." });
  assert.deepEqual(runtimeSteer.mock.calls.at(-1).arguments, ["parent", "child", request.message]);
  assert.deepEqual(steer.mock.calls[0].arguments, ["Focus on the tests."]);

  child.run = { ...child.run, status: "completed" };
  await assert.rejects(bridge.steer(request), {
    message: "Subagent child already finished (completed), so the message was not delivered. Read its result with get_subagent_result, or continue it with Agent resume.",
  });
  assert.equal(steer.mock.callCount(), 1);
});

test("bridge v2 result names the parent's known subagents for a mistyped ID", async () => {
  const card = { type: "message", message: { role: "toolResult", details: { kind: "pi-web-subagent", sessionId: "child-123", description: "Review", profile: "explore" } } };
  const parent = host({ entries: [card] });
  const controller = createSubagentController({ getSession: (id) => (id === "parent" ? parent : undefined), resolveSessionPath: async () => null });
  const bridge = createSubagentBridgeV2(controller, (id) => (id === "parent" ? parent : undefined), () => profiles);
  await assert.rejects(bridge.result({ parentSessionId: "parent", sessionId: "child-12" }), /child-123/);
});

test("bridge v2 enforces ownership and does not consume a child that is still stopping", async (t) => {
  const previousRuns = globalThis.__piSubagentRuns;
  const child = { run: { ...run, parentSessionId: "parent", status: "running", runInBackground: true } };
  globalThis.__piSubagentRuns = new Map([["child", child]]);
  t.after(() => { globalThis.__piSubagentRuns = previousRuns; });
  const stop = Promise.withResolvers();
  t.after(stop.resolve);
  let aborts = 0;
  const sessions = new Map([
    ["parent", host()],
    ["other", host({ sessionId: "other" })],
    ["child", { isAlive: () => true, isRunning: () => true, inner: { abort() { aborts++; return stop.promise; } } }],
  ]);
  const getSession = (id) => sessions.get(id);
  const controller = createSubagentController({ getSession, resolveSessionPath: async () => null, abortSettleWaitMs: 5 });
  const consume = t.mock.method(controller.extensionRuntime, "consume");
  const bridge = createSubagentBridgeV2(controller, getSession, () => profiles);
  for (const method of ["result", "abort"]) {
    await assert.rejects(bridge[method]({ parentSessionId: "other", sessionId: "child" }), /does not belong to this parent/);
    await assert.rejects(bridge[method]({ parentSessionId: "parent", sessionId: "missing" }), /Subagent not found: missing/);
  }
  assert.equal(aborts, 0);
  // Parent Stop ends a result wait without consuming, so the report still reaches the next turn.
  const turn = new AbortController();
  setTimeout(() => turn.abort(), 20);
  await assert.rejects(bridge.result({ parentSessionId: "parent", sessionId: "child", waitMs: 5_000, signal: turn.signal }), /Result wait aborted/);
  assert.equal(consume.mock.callCount(), 0);
  const result = await bridge.abort({ parentSessionId: "parent", sessionId: "child" });
  assert.equal(result.text, "Stop requested for subagent child; it is still running. Its result will be delivered after it settles.");
  assert.equal(result.details.status, "running");
  assert.equal(aborts, 1);
  assert.equal(consume.mock.callCount(), 0);
});
}

// === subagent-input.test.mjs ===
{
const {
  appendSubagentInputFiles,
  loadSubagentInputFiles,
  MAX_SUBAGENT_INPUT_BYTES,
  MAX_SUBAGENT_INPUT_FILES,
  subagentInputByteLimit,
} = await createJiti(import.meta.url).import("./subagent-input.ts");

test("checks cumulative stat sizes before reading, then checks actual bytes for growth", async (t) => {
  const require = createRequire(import.meta.url);
  const jiti = createJiti(import.meta.url);
  const security = await jiti.import("./path-security.ts");
  const paths = await jiti.import("./paths.ts");
  const { outputText } = ts.transpileModule(fs.readFileSync(new URL("./subagent-input.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  });
  const exports = {};
  runInNewContext(outputText, { exports, TextDecoder, require(id) {
    if (id === "./path-security") return security;
    if (id === "./paths") return paths;
    return require(id);
  } });
  const { loadSubagentInputFiles } = exports;
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-subagent-input-size-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "a.txt"), "1234");
  await writeFile(join(cwd, "b.txt"), "5678");
  const read = fs.readFileSync;
  const reads = [];
  const mock = t.mock.method(fs, "readFileSync", (path, ...args) => {
    reads.push(path);
    return read(path, ...args);
  });
  assert.throws(() => loadSubagentInputFiles(cwd, ["a.txt", "b.txt"], 7), /7-byte total limit/);
  assert.deepEqual(reads, [join(cwd, "a.txt")]);
  reads.length = 0;
  assert.throws(() => loadSubagentInputFiles(cwd, ["a.txt"], 3), /3-byte total limit/);
  assert.deepEqual(reads, []);
  mock.mock.restore();
  t.mock.method(fs, "readFileSync", () => Buffer.from("grew after stat"));
  assert.throws(() => loadSubagentInputFiles(cwd, ["a.txt"], 4), /4-byte total limit/);
});

test("loads cwd-relative UTF-8 files and formats them as delegated user input", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-subagent-input-"));
  try {
    await mkdir(join(cwd, "docs"));
    await writeFile(join(cwd, "docs", "article.md"), "# Article\n\nEvidence.", "utf8");

    const files = loadSubagentInputFiles(cwd, ["docs/article.md"]);
    assert.deepEqual(files, [{ path: "docs/article.md", content: "# Article\n\nEvidence." }]);
    assert.equal(
      appendSubagentInputFiles("Analyze the argument.", files),
      "Analyze the argument.\n\n<documents>\n<document path=\"docs/article.md\">\n# Article\n\nEvidence.\n</document>\n</documents>",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("rejects files outside cwd, including symlink targets", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-subagent-input-cwd-"));
  const outside = await mkdtemp(join(tmpdir(), "pi-web-subagent-input-outside-"));
  try {
    const outsideFile = join(outside, "article.md");
    await writeFile(outsideFile, "Private", "utf8");
    await symlink(outsideFile, join(cwd, "linked.md"));

    assert.throws(() => loadSubagentInputFiles(cwd, [outsideFile]), /outside the session cwd/);
    assert.throws(() => loadSubagentInputFiles(cwd, ["linked.md"]), /outside the session cwd/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("rejects invalid UTF-8 and bounded input sets", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-subagent-input-"));
  try {
    await writeFile(join(cwd, "binary.txt"), Buffer.from([0xc3, 0x28]));
    await writeFile(join(cwd, "large.txt"), "x".repeat(MAX_SUBAGENT_INPUT_BYTES + 1), "utf8");

    assert.throws(() => loadSubagentInputFiles(cwd, ["binary.txt"]), /not valid UTF-8/);
    assert.throws(() => loadSubagentInputFiles(cwd, ["large.txt"]), /total limit/);
    assert.throws(
      () => loadSubagentInputFiles(cwd, Array(MAX_SUBAGENT_INPUT_FILES + 1).fill("binary.txt")),
      /at most/,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("the input limit follows the child model's context window, capped at the flat limit", async () => {
  assert.equal(subagentInputByteLimit(undefined), MAX_SUBAGENT_INPUT_BYTES);
  assert.equal(subagentInputByteLimit({ contextWindow: 0 }), MAX_SUBAGENT_INPUT_BYTES);
  assert.equal(subagentInputByteLimit({ contextWindow: 200_000 }), 200_000);
  assert.equal(subagentInputByteLimit({ contextWindow: 1_000_000 }), MAX_SUBAGENT_INPUT_BYTES);

  const cwd = await mkdtemp(join(tmpdir(), "pi-web-subagent-input-"));
  try {
    await writeFile(join(cwd, "a.txt"), "x".repeat(101), "utf8");
    assert.throws(() => loadSubagentInputFiles(cwd, ["a.txt"], 100), /100-byte total limit/);
    assert.equal(loadSubagentInputFiles(cwd, ["a.txt"], 101).length, 1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
}

// === subagent-prompt.test.mjs ===
{
const { buildSubagentPromptPlan, subagentPromptLoaderOptions } = await createJiti(import.meta.url).import("./subagent-prompt.ts");

test("a tool-free subagent uses only its profile as the exact system prompt", () => {
  const plan = buildSubagentPromptPlan({
    profileSystemPrompt: "Review carefully.",
    tools: [],
    task: "Inspect the parser.",
    inheritedParentContext: "Parent context",
  });

  assert.equal(plan.chatOnly, true);
  assert.equal(plan.exactSystemPrompt, "Review carefully.");
  assert.deepEqual(plan.appendSystemPrompt, ["Review carefully."]);
  assert.equal(plan.delegatedTask, "Inspect the parser.\n\nParent context");
});

test("a tool-enabled subagent retains inherited context in its appended system prompt", () => {
  const plan = buildSubagentPromptPlan({
    profileSystemPrompt: "Explore carefully.",
    tools: ["read"],
    task: "Inspect the parser.",
    inheritedParentContext: "Parent context",
  });

  assert.equal(plan.chatOnly, false);
  assert.equal(plan.exactSystemPrompt, undefined);
  assert.deepEqual(plan.appendSystemPrompt, ["Explore carefully.", "Parent context"]);
  assert.equal(plan.delegatedTask, "Inspect the parser.");
});

test("prompt loader discovers context only in append mode and suppresses prompt files", () => {
  const loader = (prompt, cwd = "/project") => subagentPromptLoaderOptions(prompt, cwd, "/project", "/agent");
  const append = loader({ appendSystemPrompt: ["Profile"] });
  assert.equal(append.noContextFiles, false);
  assert.deepEqual(append.appendSystemPrompt, ["Profile"]);
  assert.equal(append.systemPrompt, " ");
  assert.equal(append.systemPromptOverride("SYSTEM.md"), undefined);
  const exact = loader({ appendSystemPrompt: ["Profile"], exactSystemPrompt: "" }, "/worktree");
  assert.equal(exact.noContextFiles, true);
  assert.equal(exact.agentsFilesOverride, undefined);
  assert.deepEqual(exact.appendSystemPrompt, []);
  const isolated = loader({ appendSystemPrompt: [] }, "/worktree");
  assert.equal(isolated.noContextFiles, true);
  assert.equal(typeof isolated.agentsFilesOverride, "function");
  assert.deepEqual(isolated.appendSystemPrompt, []);
  const legacy = loader({ appendSystemPrompt: ["Profile"], discoverContextFiles: false });
  assert.equal(legacy.noContextFiles, true);
  assert.equal(legacy.agentsFilesOverride, undefined);
});

test("isolated checkout context discovery admits agentDir and worktree files, never ancestors above the worktree", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-subagent-prompt-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const parentTmp = join(root, "shared-tmp");
  const worktreeRoot = join(parentTmp, "wt-123");
  const nestedCwd = join(worktreeRoot, "packages", "web");
  await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(nestedCwd, { recursive: true })]);
  await writeFile(join(agentDir, "AGENTS.md"), "GLOBAL_AGENT_CONTEXT");
  await writeFile(join(parentTmp, "AGENTS.md"), "HOSTILE_TMP_CONTEXT");
  await writeFile(join(worktreeRoot, "AGENTS.md"), "WORKTREE_ROOT_CONTEXT");
  await writeFile(join(nestedCwd, "CLAUDE.md"), "WORKTREE_SUBDIR_CONTEXT");

  const options = subagentPromptLoaderOptions(
    { appendSystemPrompt: ["Profile"] },
    nestedCwd,
    "/original-project",
    agentDir,
    worktreeRoot,
  );
  const { agentsFiles } = options.agentsFilesOverride();
  const contents = agentsFiles.map((file) => file.content);
  assert.ok(contents.includes("GLOBAL_AGENT_CONTEXT"));
  assert.ok(contents.includes("WORKTREE_ROOT_CONTEXT"));
  assert.ok(contents.includes("WORKTREE_SUBDIR_CONTEXT"));
  assert.ok(!contents.includes("HOSTILE_TMP_CONTEXT"), "must not read context files above the worktree root");
});

test("replace prompt mode uses the profile as the exact system prompt", () => {
  const plan = buildSubagentPromptPlan({
    profileSystemPrompt: "You are a reviewer.",
    tools: ["read"],
    promptMode: "replace",
    task: "Review the parser.",
    inheritedParentContext: "Parent context",
  });

  assert.equal(plan.chatOnly, false);
  assert.equal(plan.exactSystemPrompt, "You are a reviewer.\n\nParent context");
  assert.deepEqual(plan.appendSystemPrompt, ["You are a reviewer.", "Parent context"]);
  assert.equal(plan.delegatedTask, "Review the parser.");
});

test("a resource-enabled tool-free subagent keeps the normal system prompt pipeline", () => {
  for (const resources of [
    { loadSkills: true, loadExtensions: false },
    { loadSkills: false, loadExtensions: true },
  ]) {
    const plan = buildSubagentPromptPlan({
      profileSystemPrompt: "Use loaded resources.",
      tools: [],
      ...resources,
      task: "Inspect the parser.",
      inheritedParentContext: "Parent context",
    });

    assert.equal(plan.chatOnly, false);
    assert.equal(plan.exactSystemPrompt, undefined);
    assert.deepEqual(plan.appendSystemPrompt, ["Use loaded resources.", "Parent context"]);
    assert.equal(plan.delegatedTask, "Inspect the parser.");
  }
});
}

// === subagent-queue.test.mjs ===
{
const { SubagentQueue } = await createJiti(import.meta.url).import("./subagent-queue.ts");

test("runs FIFO with a per-parent concurrency limit and drains after completion", async () => {
  const queue = new SubagentQueue();
  const events = [];
  let release;
  const first = queue.enqueue("parent", 1, () => new Promise((resolve) => { release = () => resolve("first"); }), (state) => events.push(["first", state]));
  const second = queue.enqueue("parent", 1, async () => "second", (state) => events.push(["second", state]));
  assert.deepEqual(events, [["first", "queued"], ["first", "running"], ["second", "queued"]]);
  release();
  assert.equal(await first.promise, "first");
  assert.equal(await second.promise, "second");
  assert.deepEqual(events, [
    ["first", "queued"], ["first", "running"], ["second", "queued"], ["second", "running"],
  ]);
});

test("cancels queued work without starting it", async () => {
  const queue = new SubagentQueue();
  let release;
  const first = queue.enqueue("parent", 1, () => new Promise((resolve) => { release = resolve; }), () => {});
  let started = false;
  let cancelled = false;
  const second = queue.enqueue("parent", 1, async () => { started = true; return "bad"; }, () => {}, () => { cancelled = true; });
  assert.equal(second.cancel(), true);
  assert.equal(cancelled, true);
  release();
  await first.promise;
  assert.equal(await second.promise, undefined);
  assert.equal(started, false);
});

test("a queued callback failure cannot leave orphan work in the queue", async () => {
  const queue = new SubagentQueue();
  let orphanRan = false;
  assert.throws(() => queue.enqueue("parent", 1, async () => { orphanRan = true; }, () => { throw new Error("disk full"); }), /disk full/);
  const next = queue.enqueue("parent", 1, async () => "next", () => {});
  assert.equal(await next.promise, "next");
  assert.equal(orphanRan, false);
});

test("a running callback failure rejects its item and lets the queue drain", async () => {
  const queue = new SubagentQueue();
  const broken = queue.enqueue("parent", 1, async () => assert.fail("must not run"), (state) => {
    if (state === "running") throw new Error("disk full");
  });
  await assert.rejects(broken.promise, /disk full/);
  assert.equal(await queue.enqueue("parent", 1, async () => "next", () => {}).promise, "next");
});

test("separate parents do not share the concurrency limit", async () => {
  const queue = new SubagentQueue();
  const running = [];
  let releaseA;
  let releaseB;
  queue.enqueue("a", 1, () => new Promise((resolve) => { running.push("a"); releaseA = resolve; }), () => {});
  queue.enqueue("b", 1, () => new Promise((resolve) => { running.push("b"); releaseB = resolve; }), () => {});
  assert.deepEqual(running, ["a", "b"]);
  releaseA("a");
  releaseB("b");
});
}

// === subagent-settings.test.mjs ===
{
const {
  isSubagentsEnabledForProject,
  readSubagentSettings,
  subagentProjectState,
  writeBuiltInSubagentsEnabled,
  writeProjectSubagentsEnabled,
} = await createJiti(import.meta.url).import("./subagent-settings.ts");

test("subagent settings default the built-in extension to enabled", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-subagent-settings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settingsPath = join(root, "agents", "settings.json");

  assert.deepEqual(readSubagentSettings(settingsPath), { builtInEnabled: true, maxConcurrent: 10 });
  assert.equal(isSubagentsEnabledForProject("/p", settingsPath), true);
});

test("subagent settings persist both states and preserve unrelated fields", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-subagent-settings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settingsPath = join(root, "agents", "settings.json");

  writeBuiltInSubagentsEnabled(true, settingsPath);
  assert.deepEqual(readSubagentSettings(settingsPath), { builtInEnabled: true, maxConcurrent: 10 });
  assert.equal(isSubagentsEnabledForProject("/p", settingsPath), true);
  const first = JSON.parse(await readFile(settingsPath, "utf8"));
  assert.deepEqual(first, { version: 1, builtInEnabled: true });

  await writeFile(settingsPath, JSON.stringify({ ...first, futureSetting: 3 }));
  writeBuiltInSubagentsEnabled(false, settingsPath);
  const second = JSON.parse(await readFile(settingsPath, "utf8"));
  assert.deepEqual(second, { version: 1, builtInEnabled: false, futureSetting: 3 });
});

test("a project setting wins over the global default in both directions", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-subagent-settings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settingsPath = join(root, "settings.json");
  const stored = async () => JSON.parse(await readFile(settingsPath, "utf8"));

  // Global on, one project off.
  writeProjectSubagentsEnabled("/chat", false, settingsPath);
  assert.deepEqual((await stored()).projects, { "/chat": false });
  assert.deepEqual(subagentProjectState("/chat", settingsPath), { root: "/chat", enabled: false, overridden: true });
  assert.equal(isSubagentsEnabledForProject("/code", settingsPath), true);

  // Global off: projects without a setting follow it, and one can still be switched on.
  writeBuiltInSubagentsEnabled(false, settingsPath);
  assert.equal(isSubagentsEnabledForProject("/code", settingsPath), false);
  writeProjectSubagentsEnabled("/lab", true, settingsPath);
  assert.deepEqual(subagentProjectState("/lab", settingsPath), { root: "/lab", enabled: true, overridden: true });
  // "/chat: off" now matches the default, so it no longer counts as a difference.
  assert.equal(subagentProjectState("/chat", settingsPath).overridden, false);

  // Switching a project to the default drops its entry.
  writeProjectSubagentsEnabled("/lab", false, settingsPath);
  writeProjectSubagentsEnabled("/chat", false, settingsPath);
  assert.equal("projects" in await stored(), false);
});

test("the older off-only list reads as project overrides and is rewritten on the next write", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-subagent-settings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settingsPath = join(root, "settings.json");
  await writeFile(settingsPath, JSON.stringify({ version: 1, builtInEnabled: true, disabledProjects: ["/old"] }));

  assert.equal(isSubagentsEnabledForProject("/old", settingsPath), false);
  writeProjectSubagentsEnabled("/new", false, settingsPath);
  const next = JSON.parse(await readFile(settingsPath, "utf8"));
  assert.deepEqual(next.projects, { "/old": false, "/new": false });
  assert.equal("disabledProjects" in next, false);
});

test("damaged settings fail closed and are not overwritten", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-subagent-settings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settingsPath = join(root, "settings.json");
  await writeFile(settingsPath, "{");

  assert.equal(isSubagentsEnabledForProject("/p", settingsPath), false);
  assert.throws(() => readSubagentSettings(settingsPath));
  assert.throws(() => writeBuiltInSubagentsEnabled(true, settingsPath));
  assert.equal(await readFile(settingsPath, "utf8"), "{");
});
}

// === subagent-usage.test.mjs ===
{
const fs = _fs_1;
const jiti = createJiti(import.meta.url, { interopDefault: false });
const sessionReader = await jiti.import("./session-reader.ts");
const { computeSessionStats } = await jiti.import("./session-stats.ts");
const { getSubagentUsage } = await jiti.import("./subagent-usage.ts");

function assistant(output, cost) {
  return JSON.stringify({
    type: "message",
    message: { role: "assistant", content: [], usage: { input: 0, output, cacheRead: 0, cacheWrite: 0, cost: { total: cost } } },
  });
}

test("sums only this parent's subagents and reparses a file only after it changes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-subagent-usage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mine = join(dir, "mine.jsonl");
  const other = join(dir, "other.jsonl");
  writeFileSync(mine, `${assistant(100, 0.5)}\n`);
  writeFileSync(other, `${assistant(999, 9)}\n`);
  const relation = (parentSessionId) => ({ kind: "subagent", parentSessionId, profile: "explore", description: "d", status: "completed" });
  const original = sessionReader.listAllSessions;
  t.after(() => { sessionReader.listAllSessions = original; });
  // jiti exposes the module namespace object shared with subagent-usage.ts.
  sessionReader.listAllSessions = async () => [
    { id: "a", path: mine, relation: relation("parent") },
    { id: "b", path: other, relation: relation("someone-else") },
    { id: "c", path: join(dir, "missing.jsonl"), relation: relation("parent") },
    { id: "parent", path: join(dir, "parent.jsonl") },
  ];

  const read = t.mock.method(fs, "readFile");
  syncBuiltinESMExports();
  t.after(() => { read.mock.restore(); syncBuiltinESMExports(); });
  const expected = { count: 2, tokens: 100, cost: 0.5 };
  assert.deepEqual(await getSubagentUsage("parent"), expected);
  assert.deepEqual(await getSubagentUsage("parent"), expected);
  assert.equal(read.mock.callCount(), 1);

  appendFileSync(mine, `${assistant(50, 0.25)}\n`);
  assert.deepEqual(await getSubagentUsage("parent"), { count: 2, tokens: 150, cost: 0.75 });
  assert.equal(read.mock.callCount(), 2);
});

test("bounded reads skip non-usage lines and match session stats", async (t) => {
  const usage = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 999, cost: { total: 0.25 } };
  const entries = [
    ...["assistant", "toolResult", "user", "custom"].map(role => ({ type: "message", message: { role, usage } })),
    ...["usage", "compaction", "branch_summary", "custom"].map(type => ({ type, usage })),
    { type: "usage", usage: { output: 3, cost: { output: 0.5 } } },
    { type: "message", message: { role: "user", content: "x".repeat(65536) } },
  ];
  const stats = computeSessionStats(entries);
  const lines = entries.map(e => JSON.stringify(e));
  const raw = [...lines, '{"usage":'].join("\n");
  const children = Array.from({ length: 9 }, (_, i) => ({ path: `mock:${i}`, relation: { kind: "subagent", parentSessionId: "p" } }));
  const original = sessionReader.listAllSessions;
  sessionReader.listAllSessions = async () => children;
  t.after(() => { sessionReader.listAllSessions = original; });
  t.mock.method(fs, "stat", async () => ({ size: raw.length, mtimeMs: 1 }));
  let active = 0, peak = 0;
  t.mock.method(fs, "readFile", async () => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return raw;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const parse = t.mock.method(JSON, "parse");
  assert.deepEqual(await getSubagentUsage("p"), { count: 9, tokens: 9 * stats.tokens.total, cost: 9 * stats.cost });
  assert.equal(peak, 4);
  assert.equal(parse.mock.calls.some(c => c.arguments[0] === lines.at(-1)), false);
});
}

// === subagent-worktree.test.mjs ===
{
const exec = promisify(execFile);
const {
  cleanupIsolatedWorktree,
  createIsolatedWorktree,
} = await createJiti(import.meta.url).import("./subagent-worktree.ts");
const { isEphemeralAgentWorktreePath } = await createJiti(import.meta.url).import("./worktree.ts");

async function git(cwd, ...args) {
  await exec("git", ["-C", cwd, ...args]);
}

test("isolated worktrees stay out of the user worktree list and keep dirty work as a branch", async () => {
  const repo = await mkdtemp(join(tmpdir(), "pi-web-agent-isolation-"));
  try {
    await git(repo, "init", "-q");
    await git(repo, "config", "user.email", "test@example.com");
    await git(repo, "config", "user.name", "Pi Web Test");
    await writeFile(join(repo, "README.md"), "parent\n");
    await git(repo, "add", "README.md");
    await git(repo, "commit", "-qm", "initial");

    const first = await createIsolatedWorktree(repo, "session-one");
    assert.equal(isEphemeralAgentWorktreePath(first.path), true);
    await writeFile(join(first.workPath, "child.txt"), "child\n");
    await assert.rejects(stat(join(repo, "child.txt")));

    const cleanup = await cleanupIsolatedWorktree(repo, first, "review login");
    assert.equal(cleanup.hasChanges, true);
    assert.ok(cleanup.branch);
    await assert.rejects(stat(first.path));
    const { stdout } = await exec("git", ["-C", repo, "show", `${cleanup.branch}:child.txt`]);
    assert.equal(stdout, "child\n");
    assert.equal(await readFile(join(repo, "README.md"), "utf8"), "parent\n");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("clean isolated worktrees are removed without leaving a branch", async () => {
  const repo = await mkdtemp(join(tmpdir(), "pi-web-agent-isolation-clean-"));
  try {
    await git(repo, "init", "-q");
    await git(repo, "config", "user.email", "test@example.com");
    await git(repo, "config", "user.name", "Pi Web Test");
    await writeFile(join(repo, "README.md"), "parent\n");
    await git(repo, "add", "README.md");
    await git(repo, "commit", "-qm", "initial");

    const copy = await createIsolatedWorktree(repo, "session-two");
    const cleanup = await cleanupIsolatedWorktree(repo, copy, "noop");
    assert.equal(cleanup.hasChanges, false);
    assert.equal(cleanup.branch, undefined);
    await assert.rejects(stat(copy.path));
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("failed commits preserve dirty isolated work instead of force deleting it", async () => {
  const repo = await mkdtemp(join(tmpdir(), "pi-web-agent-isolation-failed-commit-"));
  let copy;
  try {
    await git(repo, "init", "-q");
    await git(repo, "config", "user.email", "test@example.com");
    await git(repo, "config", "user.name", "Pi Web Test");
    await writeFile(join(repo, "README.md"), "parent\n");
    await git(repo, "add", "README.md");
    await git(repo, "commit", "-qm", "initial");

    copy = await createIsolatedWorktree(repo, "session-three");
    await writeFile(join(copy.workPath, "child.txt"), "child\n");
    await git(copy.workPath, "config", "user.name", "");
    await git(copy.workPath, "config", "user.email", "");

    const cleanup = await cleanupIsolatedWorktree(repo, copy, "cannot commit");
    assert.equal(cleanup.hasChanges, true);
    assert.equal(cleanup.cleanupError, "Could not commit checkout changes.");
    await stat(copy.path);
  } finally {
    if (copy) await rm(copy.path, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  }
});
}

// === subagent-worktree-cleanup.test.mjs ===
{
const exec = promisify(execFile);
const { cleanupIsolatedWorktree, createIsolatedWorktree } = await createJiti(import.meta.url).import("./subagent-worktree.ts");
const git = (cwd, ...args) => exec("git", ["-C", cwd, ...args]);

for (const failure of ["inspection", "branch"]) {
  test(`cleanup preserves the checkout after ${failure} failure without forwarding git errors`, async (t) => {
    const repo = await mkdtemp(join(tmpdir(), "pi-web-cleanup-safety-"));
    let worktree;
    t.after(async () => {
      if (worktree) await rm(worktree.path, { recursive: true, force: true });
      await rm(repo, { recursive: true, force: true });
    });
    await git(repo, "init", "-q");
    await git(repo, "config", "user.name", "Test");
    await git(repo, "config", "user.email", "test@example.com");
    await writeFile(join(repo, "initial"), "initial");
    await git(repo, "add", ".");
    await git(repo, "commit", "-qm", "initial");
    worktree = await createIsolatedWorktree(repo, "cleanup-safety");
    await writeFile(join(worktree.path, "child.txt"), "preserve me");
    if (failure === "inspection") {
      await writeFile(join(worktree.path, ".git"), "gitdir: /nonexistent-pi-web-test-git-dir\n");
    } else {
      // Even an already-committed clean checkout must survive failure to create its rescue branch.
      await git(worktree.path, "add", ".");
      await git(worktree.path, "commit", "-qm", "child commit");
      worktree.branch = "invalid branch";
    }
    const cleanup = await cleanupIsolatedWorktree(repo, worktree, "test");
    assert.equal(cleanup.cleanupError, failure === "inspection"
      ? "Could not inspect checkout changes." : "Could not preserve commits on a branch.");
    await stat(join(worktree.path, "child.txt"));
    assert.doesNotMatch(cleanup.cleanupError, /fatal:|--force/);
  });
}
}
