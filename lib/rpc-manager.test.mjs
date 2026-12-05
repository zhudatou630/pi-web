import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, rmdir, unlink, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager, createAgentSessionFromServices, createAgentSessionServices, createCodemodeExtension, ModelRuntime, SettingsManager, AgentSession } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";

// === rpc-manager.test.mjs ===
{
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper, withConfiguredBuiltInTools } = await jiti.import("./rpc-manager.ts");

test("configured sessions drop the host bash when defaultTools excludes it", () => {
  const active = ["bash", "web_enable", "Agent"];
  assert.deepEqual(withConfiguredBuiltInTools(active, []), ["web_enable", "Agent"]);
  assert.deepEqual(
    withConfiguredBuiltInTools(["read", "grep", "bash", "web_enable"], ["read", "grep"]),
    ["read", "grep", "web_enable"],
  );
  assert.deepEqual(
    withConfiguredBuiltInTools(["read", "bash", "edit", "write", "web_enable"], undefined),
    ["read", "bash", "edit", "write", "web_enable"],
  );
});

test("get_tools preserves the SDK tool definition fields", async () => {
  const original = { name: "read", description: "read files", parameters: { type: "object" }, promptGuidelines: ["inspect first"], sourceInfo: { source: "builtin" } };
  const wrapper = new AgentSessionWrapper({
    agent: { state: {} }, getAllTools: () => [original], getActiveToolNames: () => ["read"], dispose() {},
  });
  try {
    assert.deepEqual(await wrapper.send({ type: "get_tools" }), [{ ...original, active: true, declarationHidden: false }]);
  } finally { wrapper.destroy(); }
});

test("get_session_stats prefers session file token totals over SDK memory totals", async () => {
  const entries = [
    {
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        usage: {
          input: 120,
          output: 30,
          cacheRead: 10,
          cacheWrite: 5,
          totalTokens: 165,
          cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
        },
        timestamp: 1000,
      },
    },
  ];
  const wrapper = new AgentSessionWrapper({
    agent: { state: {} },
    sessionManager: { getEntries: () => entries, getSessionName: () => "Billed Session" },
    getSessionStats: () => ({
      tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
      cost: 0,
      userMessages: 1,
    }),
    dispose() {},
  });
  try {
    const stats = await wrapper.send({ type: "get_session_stats" });
    assert.deepEqual(stats.tokens, { input: 120, output: 30, cacheRead: 10, cacheWrite: 5, total: 165 });
    assert.equal(stats.sessionName, "Billed Session");
  } finally { wrapper.destroy(); }
});

test("auto-name returns the name set during startup without generating a replacement", async (t) => {
  const { POST } = await jiti.import("../app/api/sessions/[id]/auto-name/route.ts");
  const id = "already-named";
  let name;
  const previous = globalThis.__piSessions;
  t.after(() => { globalThis.__piSessions = previous; });
  globalThis.__piSessions = new Map([[id, {
    sessionFile: "unused.jsonl", isAlive: () => true,
    waitUntilReady: async () => { name = " Extension title "; },
    inner: { sessionManager: { getSessionName: () => name } },
  }]]);
  const response = await POST(null, { params: Promise.resolve({ id }) });
  assert.deepEqual(await response.json(), { title: "Extension title", usage: null });
});

test("fork_branch copies the selected assistant entry without replacing the source session", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-quoted-branch-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "source prompt", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "selected response" }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const selectedEntryId = manager.getLeafId();
  const sourceFile = manager.getSessionFile();
  let forkedFile;
  let disposed = false;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: {},
    agent: { state: {} },
    dispose() { disposed = true; },
  });

  try {
    const result = await wrapper.send({ type: "fork_branch", entryId: selectedEntryId });
    const sessions = await SessionManager.list(root, sessionDir);
    const forkedInfo = sessions.find((session) => session.id === result.newSessionId);
    assert.ok(forkedInfo);
    forkedFile = forkedInfo.path;
    const forkedManager = SessionManager.open(forkedFile, sessionDir);
    assert.equal(forkedManager.getEntry(forkedManager.getLeafId()).parentId, selectedEntryId);
    assert.match(forkedManager.getSessionName(), /^Fork: source prompt · [0-9a-f]{4}$/);
    assert.equal(manager.getLeafId(), selectedEntryId);
    assert.equal(disposed, false);

    // Without entryId, the copy runs through the current leaf.
    const leafCopy = await wrapper.send({ type: "fork_branch", name: "Fork: source" });
    const leafInfo = (await SessionManager.list(root, sessionDir)).find((session) => session.id === leafCopy.newSessionId);
    assert.ok(leafInfo);
    const leafCopyManager = SessionManager.open(leafInfo.path, sessionDir);
    // The name is a session_info entry appended right after the copied leaf.
    assert.equal(leafCopyManager.getEntry(leafCopyManager.getLeafId()).parentId, selectedEntryId);
    assert.equal(leafInfo.name, "Fork: source");
    await unlink(leafInfo.path);
    assert.equal(disposed, false);

    // A side chat: the header names the main session, and the copy ends on a hidden marker that reaches the model.
    const side = await wrapper.send({ type: "fork_branch", side: true, name: "Side: why" });
    const sideInfo = (await SessionManager.list(root, sessionDir)).find((session) => session.id === side.newSessionId);
    assert.ok(sideInfo);
    const sideManager = SessionManager.open(sideInfo.path, sessionDir);
    assert.deepEqual(sideManager.getHeader().piWebSide, { parentSessionId: manager.getSessionId() });
    const marker = sideManager.getEntry(sideManager.getLeafId());
    assert.equal(marker.type, "custom_message");
    assert.equal(marker.customType, "pi-web:side");
    assert.equal(marker.display, false);
    assert.equal(sideInfo.name, "Side: why");
    const context = sideManager.buildSessionContext().messages;
    assert.equal(context.at(-1).role, "custom");
    assert.match(JSON.stringify(context.at(-1).content), /side chat/);
    // The copied history is the parent's, byte for byte: the prompt prefix stays cacheable.
    assert.deepEqual(context.slice(0, -1), manager.buildSessionContext().messages);
    // A side chat of a side chat keeps the main session's id, and so does a plain fork of one.
    const sideWrapper = new AgentSessionWrapper({
      sessionId: sideManager.getSessionId(), sessionFile: sideInfo.path, sessionManager: sideManager,
      isStreaming: false, isCompacting: false, isBashRunning: false, extensionRunner: {}, agent: { state: {} }, dispose() {},
    });
    const nested = await sideWrapper.send({ type: "fork_branch", side: true, name: "Side: nested" });
    const plain = await sideWrapper.send({ type: "fork_branch", name: "Fork: of side" });
    // Message Fork (here before the first message, an empty copy) keeps the mark too.
    const firstEntryId = sideManager.getEntries().find((entry) => entry.type === "message").id;
    const messageFork = await sideWrapper.send({ type: "fork", entryId: firstEntryId });
    sideWrapper.destroy();
    const messageForkPath = (await SessionManager.list(root, sessionDir)).find((session) => session.id === messageFork.newSessionId)?.path
      ?? join(sessionDir, (await import("node:fs")).readdirSync(sessionDir).find((file) => file.includes(messageFork.newSessionId)));
    assert.deepEqual(SessionManager.open(messageForkPath, sessionDir).getHeader().piWebSide, { parentSessionId: manager.getSessionId() });
    await unlink(messageForkPath);
    const listed = await SessionManager.list(root, sessionDir);
    const nestedInfo = listed.find((session) => session.id === nested.newSessionId);
    const plainInfo = listed.find((session) => session.id === plain.newSessionId);
    assert.deepEqual(SessionManager.open(nestedInfo.path, sessionDir).getHeader().piWebSide, { parentSessionId: manager.getSessionId() });
    const plainManager = SessionManager.open(plainInfo.path, sessionDir);
    assert.deepEqual(plainManager.getHeader().piWebSide, { parentSessionId: manager.getSessionId() });
    assert.equal(plainManager.getEntry(plainManager.getLeafId()).type, "session_info");
    await unlink(plainInfo.path);
    await unlink(nestedInfo.path);
    await unlink(sideInfo.path);
    assert.equal(manager.getLeafId(), selectedEntryId);

    // A thinking level changed after the browser loaded its leaf is copied too (the browser does not reload).
    const thinkingId = manager.appendThinkingLevelChange("xhigh");
    const settingsSide = await wrapper.send({ type: "fork_branch", side: true, entryId: selectedEntryId, name: "Side: level" });
    const settingsPath = (await SessionManager.list(root, sessionDir)).find((session) => session.id === settingsSide.newSessionId).path;
    const settingsManager = SessionManager.open(settingsPath, sessionDir);
    assert.ok(settingsManager.getEntry(thinkingId));
    assert.equal(settingsManager.buildSessionContext().thinkingLevel, "xhigh");
    await unlink(settingsPath);
    // A viewed entry with messages after it still forks there.
    manager.appendMessage({ role: "user", content: "later", timestamp: Date.now() });
    const earlier = await wrapper.send({ type: "fork_branch", entryId: selectedEntryId, name: "Fork: earlier" });
    const earlierPath = (await SessionManager.list(root, sessionDir)).find((session) => session.id === earlier.newSessionId).path;
    const earlierManager = SessionManager.open(earlierPath, sessionDir);
    assert.equal(earlierManager.getEntry(earlierManager.getLeafId()).parentId, selectedEntryId);
    await unlink(earlierPath);
  } finally {
    wrapper.destroy();
    if (forkedFile) await unlink(forkedFile);
    if (sourceFile) await unlink(sourceFile);
    await rmdir(sessionDir);
    await rmdir(root);
  }
});

test("session replacement rejects active work and clone writes one reopenable child", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-clone-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "clone fixture", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "fixture response" }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const cloneLeafId = manager.getLeafId();
  manager.appendSessionInfo("source-only metadata");

  const sourceFile = manager.getSessionFile();
  let clonedFile;
  let releaseModelRefresh;
  let signalModelRefresh;
  const modelRefreshStarted = new Promise((resolve) => { signalModelRefresh = resolve; });
  const modelRefreshHeld = new Promise((resolve) => { releaseModelRefresh = resolve; });
  let releaseShutdown;
  let signalShutdown;
  const shutdownStarted = new Promise((resolve) => { signalShutdown = resolve; });
  const shutdownHeld = new Promise((resolve) => { releaseShutdown = resolve; });
  let finishPrompt;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    prompt: (_message, options) => new Promise((resolve) => {
      finishPrompt = resolve;
      options.preflightResult?.("started");
    }),
    modelRuntime: {
      getModel: () => undefined,
      refresh: async () => {
        signalModelRefresh();
        await modelRefreshHeld;
      },
    },
    extensionRunner: {
      emit: async () => {
        signalShutdown();
        await shutdownHeld;
        throw new Error("fixture shutdown failure");
      },
    },
    agent: { state: {} },
    dispose() {},
  });

  try {
    const modelChange = wrapper.send({ type: "set_model", provider: "test", modelId: "missing" });
    await modelRefreshStarted;
    await assert.rejects(
      wrapper.send({ type: "clone" }),
      /Cannot clone while another session command is running/,
    );
    releaseModelRefresh();
    await assert.rejects(modelChange, /Model not found/);

    await wrapper.send({ type: "prompt", message: "keep this run active" });
    await assert.rejects(
      wrapper.send({ type: "fork", entryId: manager.getLeafId() }),
      /Cannot fork while the session is running/,
    );
    assert.ok(finishPrompt);
    finishPrompt();
    await new Promise((resolve) => setImmediate(resolve));

    const firstClone = wrapper.send({ type: "clone", leafId: cloneLeafId });
    await shutdownStarted;
    await assert.rejects(
      wrapper.send({ type: "clone" }),
      /Session is being copied to a new session/,
    );
    let shutdownErrorLog = "";
    const originalConsoleError = console.error;
    console.error = (...args) => { shutdownErrorLog = args.join(" "); };
    let result;
    try {
      releaseShutdown();
      result = await firstClone;
    } finally {
      console.error = originalConsoleError;
    }
    assert.match(shutdownErrorLog, /clone succeeded, but source session shutdown failed/);

    const sessions = await SessionManager.list(root, sessionDir);
    const clonedInfo = sessions.find((session) => session.id === result.newSessionId);
    assert.ok(clonedInfo);
    clonedFile = clonedInfo.path;

    const cloned = SessionManager.open(clonedFile, sessionDir);
    assert.equal(cloned.getHeader().parentSession, sourceFile);
    assert.equal(cloned.getLeafId(), cloneLeafId);
    assert.deepEqual(cloned.buildSessionContext().messages, manager.buildSessionContext().messages);
  } finally {
    wrapper.destroy();
    if (clonedFile) await unlink(clonedFile);
    if (sourceFile) await unlink(sourceFile);
    await rmdir(sessionDir);
    await rmdir(root);
  }
});

test("fork persists the requested name in the new session", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-fork-name-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "answer" }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const firstUserId = manager.getBranch()[0].id;
  manager.appendMessage({ role: "user", content: "second", timestamp: Date.now() });
  const secondUserId = manager.getLeafId();
  const makeWrapper = () => new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: manager.getSessionFile(),
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: {},
    agent: { state: {} },
    dispose() {},
  });

  try {
    // History fork (file already flushed) and first-message fork (empty, written by the fallback).
    for (const entryId of [secondUserId, firstUserId]) {
      const wrapper = makeWrapper();
      const result = await wrapper.send({ type: "fork", entryId, name: "Fork: first" });
      wrapper.destroy();
      const info = (await SessionManager.list(root, sessionDir)).find((session) => session.id === result.newSessionId);
      assert.equal(info?.name, "Fork: first");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cancelled session replacement releases its lock", async () => {
  const manager = SessionManager.inMemory(tmpdir());
  let autoRetryEnabled = false;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    setAutoRetryEnabled: (enabled) => { autoRetryEnabled = enabled; },
    extensionRunner: {},
    agent: { state: {} },
    dispose() {},
  });

  try {
    assert.deepEqual(await wrapper.send({ type: "fork", entryId: "missing" }), { cancelled: true });
    await wrapper.send({ type: "set_auto_retry", enabled: true });
    assert.equal(autoRetryEnabled, true);
  } finally {
    wrapper.destroy();
  }
});

test("clone cancels an assistant-free branch without creating a file", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-clone-empty-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "no assistant yet", timestamp: Date.now() });
  const sourceFile = manager.getSessionFile();
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: { emit: async () => {} },
    agent: { state: {} },
    dispose() {},
  });

  try {
    assert.deepEqual(await wrapper.send({ type: "clone" }), { cancelled: true });
    // Pi >= 0.99 persists the source at its first user message; clone must add no second file.
    assert.equal((await SessionManager.list(root, sessionDir)).length, 1);
  } finally {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  }
});
}

// === rpc-manager-client-runtime.test.mjs ===
{
const jiti = createJiti(import.meta.url);
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { getModelToolEntries } = await jiti.import("./tool-declarations.ts");

function inner() {
  return {
    sessionId: "client-runtime-test", isStreaming: false, isCompacting: false, isBashRunning: false,
    agent: { state: { systemPrompt: "" } }, systemPrompt: "built prompt", extensionRunner: {},
    sessionManager: { getCwd: () => "/tmp", getEntries: () => [] }, getContextUsage: () => null,
    getSteeringMessages: () => [], getFollowUpMessages: () => [], dispose() {},
  };
}

test("get_state falls back before the first run but prefers a nonempty transcript prompt", async (t) => {
  const session = inner();
  const wrapper = new AgentSessionWrapper(session);
  t.after(() => wrapper.destroy());
  assert.equal((await wrapper.send({ type: "get_state" })).systemPrompt, "built prompt");
  session.agent.state.systemPrompt = "extension-modified transcript prompt";
  assert.equal((await wrapper.send({ type: "get_state" })).systemPrompt, "extension-modified transcript prompt");
});

test("get_state preserves exact Chat-only/profile projection, including empty text and reloads", async (t) => {
  for (const chatOnly of [true, false]) {
    const session = inner();
    session.agent.state.systemPrompt = "structured SDK prompt (not sent)";
    let exact = "context/profile only";
    const wrapper = new AgentSessionWrapper(session, { chatOnly, getExactSystemPrompt: () => exact });
    t.after(() => wrapper.destroy());
    assert.equal((await wrapper.send({ type: "get_state" })).systemPrompt, exact);
    exact = "";
    assert.equal((await wrapper.send({ type: "get_state" })).systemPrompt, "");
  }
});

test("RPC and extension navigation refuse streaming, compaction, shell and pending prompts", async (t) => {
  const session = inner();
  session.getActiveToolNames = () => [];
  session.navigateTree = () => assert.fail("must not mutate a busy tree");
  const wrapper = new AgentSessionWrapper(session);
  t.after(() => wrapper.destroy());
  const navigations = [
    () => wrapper.send({ type: "navigate_tree", targetId: "leaf" }),
    () => wrapper.createExtensionCommandContextActions().navigateTree("leaf"),
  ];
  for (const flag of ["isStreaming", "isCompacting", "isBashRunning"]) {
    session[flag] = true;
    for (const navigate of navigations) await assert.rejects(navigate(), /Cannot navigate while the session is running/);
    session[flag] = false;
  }
  let finish;
  session.prompt = (_message, options) => {
    options.preflightResult("started");
    return new Promise((resolve) => { finish = resolve; });
  };
  await wrapper.send({ type: "prompt", message: "extension command not yet streaming" });
  for (const navigate of navigations) await assert.rejects(navigate(), /Cannot navigate/);
  finish();
});

test("tool declarations use prepared descriptions/schemas and guard private SDK compatibility", () => {
  const original = { name: "read", description: "original", parameters: { type: "object" }, promptGuidelines: ["keep"] };
  const prepared = { ...original, description: "prepared", parameters: { type: "object", properties: { path: { type: "string" } } } };
  const session = { agent: { state: { tools: [prepared] } }, getActiveToolNames: () => ["read"], getAllTools: () => [original] };
  for (const value of [undefined, ["read"], new Set([123]), { has: () => true }]) {
    session._hiddenDeclarations = value;
    assert.equal(getModelToolEntries(session)[0].declarationHidden, false);
  }
  session._hiddenDeclarations = new Set(["read"]);
  const [tool] = getModelToolEntries(session);
  assert.equal(tool.description, "prepared");
  assert.equal(tool.parameters, prepared.parameters);
  assert.equal(tool.active, true);
  assert.equal(tool.declarationHidden, true);
  assert.equal(tool.promptGuidelines, original.promptGuidelines);
  Object.defineProperty(session, "_hiddenDeclarations", { get() { throw new Error("changed SDK"); } });
  assert.equal(getModelToolEntries(session)[0].declarationHidden, false);
  session.agent.state = {};
  assert.equal(getModelToolEntries(session)[0].description, "original");
});

test("installed SDK codemode only hides direct declarations without changing the active preset", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-declarations-"));
  const sessions = [];
  try {
    const faux = fauxProvider({ models: [{ id: "tools" }] });
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
    modelRuntime.registerNativeProvider(faux.provider);
    for (const mode of ["only", "on"]) {
      const services = await createAgentSessionServices({
        cwd: dir, agentDir: dir, modelRuntime,
        settingsManager: SettingsManager.inMemory({ defaultTools: ["+codemode"], codemode: { mode } }),
        resourceLoaderOptions: {
          noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
          extensionFactories: [createCodemodeExtension()],
        },
      });
      const { session } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(dir), model: faux.getModel("tools") });
      sessions.push(session);
      const wrapper = new AgentSessionWrapper(session);
      try {
        const tools = await wrapper.send({ type: "get_tools" });
        const codemode = tools.find((tool) => tool.name === "codemode");
        assert.ok(codemode.active);
        assert.equal(codemode.description, session.agent.state.tools.find((tool) => tool.name === "codemode").description);
        if (mode === "only") assert.notEqual(codemode.description, session.getToolDefinition("codemode").description);
        assert.deepEqual(tools.filter((tool) => tool.declarationHidden).map((tool) => tool.name).sort(), mode === "only" ? ["bash", "edit", "read", "write"] : []);
        assert.deepEqual(tools.filter((tool) => tool.active && !tool.declarationHidden).map((tool) => tool.name).sort(), mode === "only" ? ["codemode"] : ["bash", "codemode", "edit", "read", "write"]);
      } finally { wrapper.destroy(); }
    }
  } finally {
    sessions.forEach((session) => session.dispose());
    await rm(dir, { recursive: true, force: true });
  }
});

test("a prompt on a branch without the runtime's model records it there; pi records the effort", async (t) => {
  const manager = SessionManager.inMemory("/tmp");
  manager.appendModelChange("claude", "opus");
  manager.appendThinkingLevelChange("medium");
  const user = manager.appendMessage({ role: "user", content: "q", timestamp: 1 });
  manager.appendModelChange("sub2api", "gpt"); // chosen on the abandoned branch
  manager.appendThinkingLevelChange("high");
  manager.branch(user); // in-session edit moves the leaf back
  const session = { ...inner(), sessionManager: manager, model: { provider: "sub2api", id: "gpt" }, thinkingLevel: "high" };
  const wrapper = new AgentSessionWrapper(session);
  t.after(() => wrapper.destroy());

  assert.deepEqual(wrapper.liveSelection(), { model: { provider: "sub2api", modelId: "gpt" }, thinkingLevel: "high" });
  wrapper.recordModelOnBranch();
  const context = manager.buildSessionContext();
  assert.deepEqual([context.model, context.thinkingLevel], [{ provider: "sub2api", modelId: "gpt" }, "medium"]);
  // pi 1.5.1 records the (clamped) thinking level on the branch with the prompt (#11451).
  const { importSdkFile } = await createJiti(import.meta.url).import("./builtin-extensions.ts");
  const { AgentSession } = await importSdkFile("core/agent-session.js");
  assert.equal(typeof AgentSession.prototype._recordThinkingLevel, "function");
  const count = manager.getEntries().length;
  wrapper.recordModelOnBranch();
  assert.equal(manager.getEntries().length, count, "already recorded: no duplicate entries");
});

test("a prompt records the branch model only when it starts a run", async (t) => {
  const manager = SessionManager.inMemory("/tmp");
  manager.appendModelChange("claude", "opus");
  const session = { ...inner(), sessionManager: manager, model: { provider: "sub2api", id: "gpt" } };
  const modelChanges = () => manager.getEntries().filter((entry) => entry.type === "model_change").length;
  let recordedWhenStarted;
  session.prompt = async (message, options) => {
    if (message === "started") {
      options.preflightResult("started");
      recordedWhenStarted = modelChanges(); // pi's _recordSelection() runs right after
    } else {
      options.preflightResult(message);
    }
  };
  const wrapper = new AgentSessionWrapper(session);
  t.after(() => wrapper.destroy());

  for (const disposition of ["handled", "queued"]) {
    await wrapper.send({ type: "prompt", message: disposition });
    assert.equal(modelChanges(), 1, `${disposition} prompt writes no model_change`);
  }
  await wrapper.send({ type: "prompt", message: "started", streamingBehavior: "steer" });
  assert.equal(recordedWhenStarted, 2);
});

test("RPC set_model during a streamed response changes only the next request and persists the effective choice", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-live-model-"));
  let wrapper;
  try {
    const faux = fauxProvider({ models: [{ id: "first" }, { id: "second" }] });
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
    modelRuntime.registerNativeProvider(faux.provider);
    const settingsManager = SettingsManager.inMemory();
    const services = await createAgentSessionServices({
      cwd: dir, agentDir: dir, modelRuntime, settingsManager,
      resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true },
    });
    const sessionManager = SessionManager.inMemory(dir);
    const { session } = await createAgentSessionFromServices({ services, sessionManager, model: faux.getModel("first"), tools: ["ls"] });
    wrapper = new AgentSessionWrapper(session);
    wrapper.start();
    const models = [];
    faux.setResponses([
      async (_context, _options, _state, model) => {
        models.push(model.id);
        assert.equal(session.isStreaming, true);
        const selected = await wrapper.send({ type: "set_model", provider: model.provider, modelId: "second" });
        assert.deepEqual(selected, { provider: model.provider, id: "second", thinkingLevel: session.thinkingLevel });
        return fauxAssistantMessage([fauxToolCall("ls", { path: "." })], { stopReason: "toolUse" });
      },
      (_context, _options, _state, model) => { models.push(model.id); return fauxAssistantMessage([fauxText("done")]); },
    ]);
    await session.prompt("list the directory");
    assert.deepEqual(models, ["first", "second"]);
    const answers = sessionManager.getEntries().filter((entry) => entry.type === "message" && entry.message.role === "assistant");
    assert.deepEqual(answers.map((entry) => entry.message.model), ["first", "second"]);
    assert.equal(settingsManager.getDefaultModel(), "second");
    const count = sessionManager.getEntries().length;
    wrapper.recordModelOnBranch();
    assert.equal(sessionManager.getEntries().length, count, "mid-run set_model already recorded the branch choice");
  } finally {
    wrapper?.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a message fork refuses an entry this runtime has not seen before asking extensions", async (t) => {
  let asked = false;
  const session = {
    ...inner(),
    sessionManager: { getCwd: () => "/tmp", getEntries: () => [], isPersisted: () => true, getEntry: () => undefined },
    extensionRunner: { hasHandlers: () => { asked = true; return true; } },
  };
  const wrapper = new AgentSessionWrapper(session);
  t.after(() => wrapper.destroy());
  // The copy reads the file, so an unseen entry would otherwise skip session_before_fork.
  await assert.rejects(wrapper.send({ type: "fork", entryId: "written-by-the-cli" }), /Invalid entry ID for forking/);
  assert.equal(asked, false);
});
}

// === rpc-manager-extension-ui.test.mjs ===
{
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper, getAwaitingInputRpcSessionIds } = await jiti.import("./rpc-manager.ts");
const { NO_TERMINAL_HANDOVER } = await jiti.import("./custom-ui-terminal.ts");
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

test("awaiting-input listing tolerates pre-HMR wrappers and keeps current waiting ids", () => {
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map([
    ["legacy", { sessionId: "legacy", isRunning: () => true }],
    ["waiting-key", { sessionId: "waiting", isAwaitingInput() { return this.sessionId === "waiting"; } }],
    ["idle", { sessionId: "idle", isAwaitingInput: () => false }],
    ["fallback", { isAwaitingInput: () => true }],
    ["duplicate", { sessionId: "waiting", isAwaitingInput: () => true }],
  ]);
  try {
    assert.deepEqual(getAwaitingInputRpcSessionIds(), ["waiting", "fallback"]);
  } finally {
    globalThis.__piSessions = previous;
  }
});

function setup(t, handler = async () => {}) {
  let ui;
  const errors = [];
  const inner = {
    sessionId: "extension-ui-test",
    isStreaming: false, isCompacting: false, isBashRunning: false, isIdle: true,
    sessionManager: { getCwd: () => "/tmp" },
    agent: { state: {}, abort() {}, steeringQueue: { messages: [] }, followUpQueue: { messages: [] } },
    clearQueue: () => ({ steering: [], followUp: [] }),
    abortRetry() {}, abortCompaction() {}, abortBranchSummary() {}, dispose() {},
    // Use the SDK's actual command dispatch and idle-agent abort paths.
    prompt: AgentSession.prototype.prompt,
    _tryExecuteExtensionCommand: AgentSession.prototype._tryExecuteExtensionCommand,
    abort: AgentSession.prototype.abort,
    waitForIdle: AgentSession.prototype.waitForIdle,
    _extensionRunner: {
      getCommand: () => ({ handler: () => handler(ui) }),
      createCommandContext: () => ({}),
      emitError: (error) => errors.push(error),
    },
    extensionRunner: {},
  };
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  ui = wrapper.createExtensionUiContext();
  const events = [];
  wrapper.onEvent((event) => events.push(event));
  return { wrapper, ui, events, errors };
}

test("startup TUI notifications replay with stable IDs after ordinary notices expire", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { wrapper, ui, events } = setup(t);
  wrapper.inner.bindExtensions = async ({ mode, uiContext }) => {
    assert.equal(mode, "tui");
    uiContext.notify("\x1b[31mReady\x1b[0m", "info");
    uiContext.notify("Ready", "info");
  };
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  ui.notify("Ordinary notice", "info");
  const live = events.filter((event) => event.method === "notify");
  assert.deepEqual(live.map((event) => event.message), ["Ready", "Ordinary notice"]);

  t.mock.timers.tick(2 * 60_000 + 1);
  const replay = [];
  wrapper.onEvent((event) => replay.push(event))();
  assert.deepEqual(replay, [live[0]]);
});

test("over-cap startup notifications still deliver live and do not consume diagnostic slots", async (t) => {
  const { wrapper, events } = setup(t);
  t.mock.method(console, "warn", () => {});
  wrapper.inner.bindExtensions = async ({ uiContext }) => {
    for (let i = 1; i <= 12; i += 1) uiContext.notify(`Startup note ${i}`, "info");
    wrapper.reportExtensionIssue({ type: "error", message: "Real startup diagnostic" });
  };
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();

  const liveMessages = events.filter((event) => event.method === "notify").map((event) => event.message);
  assert.equal(liveMessages.length, 13, "all 12 startup notices plus the diagnostic reached live listeners");
  assert.ok(liveMessages.includes("Startup note 12"));
  assert.ok(liveMessages.includes("Real startup diagnostic"));

  const replay = [];
  wrapper.onEvent((event) => replay.push(event))();
  const replayed = replay.filter((event) => event.method === "notify").map((event) => event.message);
  assert.equal(replayed.filter((m) => m.startsWith("Startup note")).length, 10, "replay retention is bounded to 10 startup notices");
  assert.ok(replayed.includes("Real startup diagnostic"), "diagnostic replay slot is preserved");
});

test("custom UI terminal handover reports an error and resolves without mounting", async (t) => {
  const { ui, events, wrapper } = setup(t);
  t.mock.method(console, "warn", () => {});
  assert.equal(await ui.custom((tui) => tui.stop()), undefined);
  assert.deepEqual(events.map(({ type, event, error }) => ({ type, event, error })), [
    { type: "extension_error", event: "custom_ui", error: NO_TERMINAL_HANDOVER },
  ]);
  assert.equal(wrapper.activeCustomUis.size, 0);
});

test("web extension colors remain palette ANSI while custom dialogs retain their plain theme", async (t) => {
  const { ui, wrapper, events } = setup(t);
  assert.equal(ui.theme.fg("accent", "link"), "\x1b[34mlink\x1b[39m");
  assert.equal(ui.theme.fg("error", "fail"), "\x1b[31mfail\x1b[39m");
  const pending = ui.custom((_tui, theme, _keys, done) => {
    assert.equal(theme.fg("accent", "plain"), "plain");
    done("ok");
    return { render: () => [] };
  });
  assert.equal(await pending, "ok");
  ui.setWidget("ignored", () => { throw new Error("widget factory must stay unused"); });
  assert.equal(events.some((event) => event.method === "setWidget"), false);
  wrapper.destroy();
});

for (const method of ["select", "confirm", "input", "editor", "custom"]) {
  test(`Stop unwinds a command waiting on ${method} and closes its UI`, async (t) => {
    let continued = false;
    let disposed = 0;
    const { wrapper, events, errors } = setup(t, async (ui) => {
      if (method === "custom") {
        await ui.custom(() => ({ render: () => ["Choose"], dispose: () => { disposed += 1; } }));
      } else {
        await ui[method]("Choose", method === "select" ? ["A", "B"] : "Details");
      }
      continued = true;
    });
    const sending = wrapper.send({ type: "prompt", message: "/choose" });
    await nextTurn();
    const request = events.find((event) => event.method === method);
    assert.ok(request);
    assert.equal(wrapper.isRunning(), true);

    await wrapper.send({ type: "abort" });
    await sending;
    await nextTurn();
    assert.equal(continued, false);
    assert.equal(wrapper.isRunning(), false);
    assert.equal(wrapper.pendingUiRequests.size, 0);
    assert.equal(wrapper.pendingUiResponses.size, 0);
    assert.equal(wrapper.activeCustomUis.size, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0].error, /cancelled by Stop/);
    assert.ok(events.some((event) => event.id === request.id && (event.type === "extension_ui_closed" || event.closed)));
    assert.ok(events.some((event) => event.type === "prompt_done"));
    assert.equal(disposed, method === "custom" ? 1 : 0);
    const replay = [];
    wrapper.onEvent((event) => replay.push(event))();
    assert.equal(replay.some((event) => event.id === request.id), false);

    const nextSending = wrapper.send({ type: "prompt", message: "/choose" });
    await nextTurn();
    const nextRequest = events.findLast((event) => event.method === method && !event.closed);
    assert.notEqual(nextRequest.id, request.id);
    if (method === "custom") wrapper.closeCustomUi(nextRequest.id, "A");
    else await wrapper.send({ type: "extension_ui_response", id: nextRequest.id, value: "A", confirmed: true });
    await nextSending;
    assert.equal(continued, true);
  });
}

test("normal cancel and caller abort keep UI defaults and notify all subscribers", async (t) => {
  const { wrapper, ui, events } = setup(t);
  const pending = ui.select("Choose", ["A"]);
  const request = events.at(-1);
  await wrapper.send({ type: "extension_ui_response", id: request.id, cancelled: true });
  assert.equal(await pending, undefined);
  assert.deepEqual(events.at(-1), { type: "extension_ui_closed", id: request.id });

  const controller = new AbortController();
  const confirm = ui.confirm("Confirm", "Continue?", { signal: controller.signal });
  controller.abort();
  assert.equal(await confirm, false);
  assert.equal(wrapper.pendingUiRequests.size, 0);
});

test("a dialog's timeout counts only as a positive deadline setTimeout can hold, as in pi's TUI", async (t) => {
  const { wrapper, ui, events } = setup(t);
  for (const timeout of [-1, 0, Infinity, Number.MAX_SAFE_INTEGER, Number.NaN]) {
    const pending = ui.select("Choose", ["A"], { timeout });
    const request = events.at(-1);
    assert.equal("timeout" in request || "expiresAt" in request, false, String(timeout));
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(wrapper.pendingUiRequests.has(request.id), true, `${timeout} waits for the person`);
    await wrapper.send({ type: "extension_ui_response", id: request.id, value: "A" });
    assert.equal(await pending, "A");
  }
  const pending = ui.confirm("Confirm", "Continue?", { timeout: 1 });
  const request = events.at(-1);
  assert.equal(request.timeout, 1);
  assert.equal(typeof request.expiresAt, "number");
  assert.equal(await pending, false);
});

test("awaiting input is a running run parked on a blocking dialog, never a notify or an idle session", async (t) => {
  let proceed;
  const { wrapper, events } = setup(t, async (ui) => {
    ui.notify("working");
    await new Promise((resolve) => { proceed = resolve; });
    await ui.confirm("\u001b[1mRun\u001b[0m the\n  migration?", "Details");
  });
  assert.equal(wrapper.isAwaitingInput(), false, "idle");
  assert.equal(wrapper.awaitingInputReason(), null);
  const sending = wrapper.send({ type: "prompt", message: "/choose" });
  await nextTurn();
  assert.equal(wrapper.isRunning(), true);
  assert.equal(wrapper.isAwaitingInput(), false, "a notify is not a dialog the run waits on");
  proceed();
  await nextTurn();
  const request = events.findLast((event) => event.method === "confirm");
  assert.equal(wrapper.isAwaitingInput(), true);
  // The sidebar's reason: the dialog title as one plain line.
  assert.equal(wrapper.awaitingInputReason(), "Run the migration?");
  await wrapper.send({ type: "extension_ui_response", id: request.id, confirmed: true });
  await sending;
  assert.equal(wrapper.isAwaitingInput(), false);
  assert.equal(wrapper.awaitingInputReason(), null);
});

test("status and array widgets follow the RPC fire-and-forget protocol", (t) => {
  const { ui, events } = setup(t);
  let factoryCalled = false;

  ui.setStatus("sync", "Ready");
  ui.setStatus("sync", undefined);
  ui.setWidget("summary", ["one", "two"], { placement: "belowEditor" });
  ui.setWidget("summary", undefined);
  ui.setWidget("factory", () => { factoryCalled = true; return {}; });

  const requests = events
    .filter((event) => event.method === "setStatus" || event.method === "setWidget")
    .map(({ id, ...event }) => {
      assert.equal(typeof id, "string");
      return event;
    });
  assert.deepEqual(requests, [
    { type: "extension_ui_request", method: "setStatus", statusKey: "sync", statusText: "Ready" },
    { type: "extension_ui_request", method: "setStatus", statusKey: "sync", statusText: undefined },
    { type: "extension_ui_request", method: "setWidget", widgetKey: "summary", widgetLines: ["one", "two"], widgetPlacement: "belowEditor" },
    { type: "extension_ui_request", method: "setWidget", widgetKey: "summary", widgetLines: undefined, widgetPlacement: undefined },
  ]);
  assert.equal(factoryCalled, false);
  assert.equal(events.some((event) => event.type === "extension_widgets"), false);
});

test("keepAlive subscribers keep idle runtime from disposal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const inner = {
    sessionId: "session-1",
    isBashRunning: false,
    isStreaming: false,
    isCompacting: false,
    extensionRunner: {},
    agent: { state: {} },
    subscribe: () => () => {},
    dispose() {},
  };
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  wrapper.start();
  const unsub = wrapper.onEvent(() => {}, true);
  t.mock.timers.tick(10 * 60 * 1000);
  await nextTurn();
  assert.equal(wrapper.isAlive(), true);
  unsub();
  t.mock.timers.tick(10 * 60 * 1000);
  await nextTurn();
  assert.equal(wrapper.isAlive(), false);
});

test("Stop cancels a custom UI factory that has not mounted yet", async (t) => {
  const { wrapper, ui, events } = setup(t);
  let finishFactory;
  let disposed = false;
  const pending = ui.custom(() => new Promise((resolve) => { finishFactory = resolve; }));
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await nextTurn();
  await wrapper.send({ type: "abort" });
  await rejected;
  finishFactory({ render: () => ["Late panel"], dispose: () => { disposed = true; } });
  await nextTurn();
  assert.equal(disposed, true);
  assert.equal(events.some((event) => event.method === "custom"), false);
  assert.equal(wrapper.activeCustomUis.size, 0);
  await assert.rejects(ui.select("Reopen after Stop", ["A"]), { name: "AbortError" });
});

test("Stop before custom UI initialization does not invoke the factory", async (t) => {
  const { wrapper, ui } = setup(t);
  let invoked = false;
  const pending = ui.custom(() => { invoked = true; return { render: () => [] }; });
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await wrapper.send({ type: "abort" });
  await rejected;
  assert.equal(invoked, false);
});
}

// === rpc-manager-fork-guard.test.mjs ===
{
const { AgentSessionWrapper } = await createJiti(import.meta.url).import("./rpc-manager.ts");
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-web-fork-guard-"));
  const dir = join(root, "sessions");
  await mkdir(dir);
  t.after(() => rm(root, { recursive: true, force: true }));
  const manager = SessionManager.create(root, dir);
  const first = manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
  manager.appendMessage({ role: "assistant", content: [], api: "test", provider: "test", model: "test", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 2 });
  let ui;
  const asked = [];
  const dialogs = [];
  const runner = {
    hasHandlers: () => true,
    async emit(event) {
      if (event.type !== "session_before_fork") return;
      asked.push(event);
      try { return { cancel: !await ui.confirm("Guard", "Copy?") }; } catch { /* pi swallows hook errors */ }
    },
  };
  const inner = {
    sessionId: manager.getSessionId(), sessionFile: manager.getSessionFile(), sessionManager: manager,
    isStreaming: false, isCompacting: false, isBashRunning: false,
    agent: { state: {}, steeringQueue: { messages: [] }, followUpQueue: { messages: [] } },
    extensionRunner: runner,
    async bindExtensions(bindings) { await tick(); ui = bindings.uiContext; },
    async abort() {}, clearQueue: () => ({ steering: [], followUp: [] }),
    getActiveToolNames: () => [], setActiveToolsByName() {},
    async navigateTree() { return { cancelled: !await ui.confirm("Tree", "Move?") }; },
    async compact() { return ui.confirm("Compact", "Compact?"); },
    dispose() {},
  };
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  wrapper.beginExtensionBinding();
  wrapper.onEvent((event) => { if (event.method === "confirm") dialogs.push(event); });
  const nextDialog = async () => {
    for (let i = 0; !dialogs.length && i < 100; i++) await tick();
    assert.ok(dialogs.length, "extension must have UI once bound");
    return dialogs.shift();
  };
  return { wrapper, inner, manager, first, asked, nextDialog, files: () => readdir(dir) };
}
for (const type of ["fork", "clone"]) {
  test(`${type} asks a bound guard outside the copy lock; Stop cancels instead of approving`, async (t) => {
    const s = await fixture(t);
    await s.wrapper.send({ type: "abort" });
    const copying = s.wrapper.send({ type, entryId: s.first, leafId: s.manager.getLeafId() });
    await s.nextDialog();
    assert.equal(s.wrapper.sessionReplacement, null);
    await s.wrapper.send({ type: "abort" });
    assert.deepEqual(await copying, { cancelled: true, ...(type === "clone" ? { byExtension: true } : {}) });
    assert.equal((await s.files()).length, 1);
    assert.equal(s.asked[0].position, type === "fork" ? "before" : "at");
  });
  test(`${type} rechecks busy state after an extension dialog`, async (t) => {
    const s = await fixture(t);
    const copying = s.wrapper.send({ type, entryId: s.first, leafId: s.manager.getLeafId() });
    const dialog = await s.nextDialog();
    s.inner.isStreaming = true;
    await s.wrapper.send({ type: "extension_ui_response", id: dialog.id, confirmed: true });
    await assert.rejects(copying, /while the session is running/);
    assert.equal((await s.files()).length, 1);
  });
}
for (const type of ["navigate_tree", "compact"]) {
  test(`${type} renews the extension UI controller after Stop`, async (t) => {
    const s = await fixture(t);
    await s.wrapper.send({ type: "abort" });
    const operation = s.wrapper.send({ type, targetId: s.first });
    const dialog = await s.nextDialog();
    await s.wrapper.send({ type: "extension_ui_response", id: dialog.id, confirmed: false });
    assert.deepEqual(await operation, type === "compact" ? false : { cancelled: true });
  });
}
}

// === rpc-manager-lease.test.mjs ===
{
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { POST } = await jiti.import("../app/api/agent/[id]/lease/route.ts");
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

function wrapper(t) {
  const inner = {
    sessionId: "lease-test", isBashRunning: false, isStreaming: false, isCompacting: false,
    extensionRunner: {}, agent: { state: {} }, subscribe: () => () => {}, dispose() {},
  };
  const session = new AgentSessionWrapper(inner);
  t.after(() => session.destroy());
  session.start();
  return session;
}

test("a renewal resets the one idle clock; expiry is one timeout after the last renewal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const session = wrapper(t);
  t.mock.timers.tick(500_000);
  assert.equal(session.renewIdleTimer(), true);
  t.mock.timers.tick(599_999);
  await nextTurn();
  assert.equal(session.isAlive(), true);
  t.mock.timers.tick(1);
  await nextTurn();
  assert.equal(session.isAlive(), false);
  assert.equal(session.renewIdleTimer(), false, "cannot revive a closing/disposed wrapper");
});

test("renewals cannot move Stop's forced deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const session = wrapper(t);
  session.inner.isStreaming = true;
  session.forceShutdownOnIdle = true;
  session.resetIdleTimer();
  const timer = session.idleTimer;
  t.mock.timers.tick(300_000);
  assert.equal(session.renewIdleTimer(), false);
  assert.equal(session.idleTimer, timer);
  t.mock.timers.tick(300_000);
  await nextTurn();
  assert.equal(session.isAlive(), false);
});

test("lease route only renews an existing wrapper, never creates a runtime or lease record", async (t) => {
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map();
  t.after(() => { globalThis.__piSessions = previous; });
  const renew = (id) => POST(new Request(`http://localhost/api/agent/${id}/lease`, { method: "POST" }), { params: Promise.resolve({ id }) });
  assert.equal((await (await renew("missing")).json()).renewed, 0);
  assert.equal(globalThis.__piSessions.size, 0);
  let calls = 0;
  globalThis.__piSessions.set("live", { isAlive: () => true, resetIdleTimer() { calls++; } });
  assert.equal((await (await renew("live")).json()).renewed, 1);
  assert.equal(calls, 1);
  assert.equal(globalThis[Symbol.for("@calmabacus/pi-web/session-liveness-leases/v1")], undefined);
});
}

// === rpc-session-info.test.mjs ===
{
const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  moduleCache: false,
});
const { getRpcSessionInfos } = await jiti.import("./rpc-manager.ts");

function makeRuntimeSession({ id, filePath, running, entries }) {
  const timestamp = "2026-08-12T01:02:03.000Z";
  const manager = {
    getHeader: () => ({ type: "session", id, cwd: "/tmp/runtime-cwd", timestamp }),
    getEntries: () => entries,
    getSessionFile: () => filePath,
    getSessionName: () => undefined,
  };
  return {
    isAlive: () => true,
    isRunning: () => running,
    inner: { sessionManager: manager },
    get sessionId() { return id; },
    get sessionFile() { return filePath; },
    get cwd() { return "/tmp/runtime-cwd"; },
  };
}

test("lists an accepted new prompt before its session file exists", (t) => {
  const previousRegistry = globalThis.__piSessions;
  const timestamp = "2026-08-12T01:02:04.000Z";
  const visible = makeRuntimeSession({
    id: "visible-runtime",
    filePath: join(tmpdir(), "pi-web-missing-runtime-session.jsonl"),
    running: true,
    entries: [{
      type: "message",
      id: "u1",
      parentId: null,
      timestamp,
      message: {
        role: "user",
        content: [{ type: "text", text: "first" }, { type: "text", text: "prompt" }],
      },
    }],
  });
  const emptyEnsureSession = makeRuntimeSession({
    id: "empty-runtime",
    filePath: join(tmpdir(), "pi-web-missing-empty-session.jsonl"),
    running: false,
    entries: [],
  });
  globalThis.__piSessions = new Map([
    ["visible-runtime", visible],
    ["empty-runtime", emptyEnsureSession],
  ]);
  t.after(() => {
    globalThis.__piSessions = previousRegistry;
  });

  const infos = getRpcSessionInfos();

  assert.equal(infos.length, 1);
  assert.equal(infos[0].id, "visible-runtime");
  assert.equal(infos[0].firstMessage, "first prompt");
  assert.equal(infos[0].messageCount, 1);
  assert.equal(infos[0].transient, true);
});

test("keeps an idle runtime visible once its JSONL file exists", (t) => {
  const previousRegistry = globalThis.__piSessions;
  const dir = mkdtempSync(join(tmpdir(), "pi-web-runtime-session-"));
  const filePath = join(dir, "session.jsonl");
  writeFileSync(filePath, "persisted\n");
  globalThis.__piSessions = new Map([["persisted-runtime", makeRuntimeSession({
    id: "persisted-runtime",
    filePath,
    running: false,
    entries: [],
  })]]);
  t.after(() => {
    globalThis.__piSessions = previousRegistry;
    rmSync(dir, { recursive: true, force: true });
  });

  const infos = getRpcSessionInfos();

  assert.equal(infos.length, 1);
  assert.equal(infos[0].transient, false);
});

test("lists queued subagents from the live run registry", (t) => {
  const previousRegistry = globalThis.__piSessions;
  const previousRuns = globalThis.__piSubagentRuns;
  globalThis.__piSessions = new Map();
  globalThis.__piSubagentRuns = new Map([[
    "queued-subagent",
    {
      run: {
        sessionId: "queued-subagent",
        sessionPath: "/tmp/queued-subagent.jsonl",
        parentSessionId: "parent-session",
        parentToolCallId: "tool-call",
        profile: "explore",
        description: "Inspect queued",
        task: "Inspect files",
        runInBackground: true,
        status: "queued",
        createdAt: "2026-08-12T01:02:04.000Z",
      },
    },
  ]]);
  t.after(() => {
    globalThis.__piSessions = previousRegistry;
    globalThis.__piSubagentRuns = previousRuns;
  });

  const [info] = getRpcSessionInfos();

  assert.equal(info.id, "queued-subagent");
  assert.equal(info.relation.status, "queued");
});

test("lists a subagent's effective live model and thinking instead of recorded settings", (t) => {
  const previousRegistry = globalThis.__piSessions;
  const timestamp = "2026-08-12T01:02:04.000Z";
  const runtime = makeRuntimeSession({
    id: "live-child", filePath: "", running: true,
    entries: [
      { type: "custom", customType: "pi-web:subagent", id: "meta", parentId: null, timestamp,
        data: { version: 1, parentSessionId: "parent", parentSessionPath: "/tmp/parent.jsonl", profile: "explore", description: "Inspect" } },
      { type: "thinking_level_change", id: "thinking", parentId: "meta", timestamp, thinkingLevel: "low" },
      { type: "message", id: "u1", parentId: "thinking", timestamp, message: { role: "user", content: "Inspect files" } },
    ],
  });
  runtime.inner.model = { provider: "live", id: "current" };
  runtime.inner.thinkingLevel = "high";
  globalThis.__piSessions = new Map([["live-child", runtime]]);
  t.after(() => { globalThis.__piSessions = previousRegistry; });

  const [info] = getRpcSessionInfos();
  assert.equal(info.relation.status, "running");
  assert.deepEqual(info.relation.model, { provider: "live", id: "current" });
  assert.equal(info.relation.thinkingLevel, "high");
  runtime.inner.thinkingLevel = "off";
  assert.equal(getRpcSessionInfos()[0].relation.thinkingLevel, "off");
});

test("collapses skill expansions in transient session-list previews", (t) => {
  const previousRegistry = globalThis.__piSessions;
  const skillPrompt = `<skill name="review" location="/tmp/SKILL.md">
References are relative to /tmp.

${"large body\n".repeat(1000)}</skill>

src/main.ts`;
  const runtime = makeRuntimeSession({
    id: "skill-runtime",
    filePath: join(tmpdir(), "pi-web-missing-skill-session.jsonl"),
    running: true,
    entries: [{
      type: "message",
      id: "u1",
      parentId: null,
      timestamp: "2026-08-12T01:02:04.000Z",
      message: { role: "user", content: skillPrompt },
    }],
  });
  globalThis.__piSessions = new Map([["skill-runtime", runtime]]);
  t.after(() => {
    globalThis.__piSessions = previousRegistry;
  });

  const [info] = getRpcSessionInfos();
  assert.equal(info.firstMessage, "/skill:review src/main.ts");
});
}
