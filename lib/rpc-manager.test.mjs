import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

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

test("normal sessions preserve the active extension selection when restoring built-in tools", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const helperSource = source.slice(
    source.indexOf("function withExtensionTools"),
    source.indexOf("// ============================================================================", source.indexOf("function withExtensionTools")),
  );

  assert.match(helperSource, /getActiveToolNames\(\)/);
  assert.doesNotMatch(helperSource, /getAllTools\(\)/);
});


test("RPC session startup waits for readiness or a blocking startup UI before exposing the wrapper", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));
  const registerIndex = startupSource.indexOf("registerRpcWrapper(wrapper);");
  const readyIndex = startupSource.indexOf("await wrapper.waitForStateRead();");
  const persistIndex = startupSource.indexOf("await persistExplicitStartupPreferences(");
  const returnIndex = startupSource.indexOf("return { session: wrapper");
  assert.ok(registerIndex >= 0 && readyIndex > registerIndex);
  assert.ok(persistIndex > startupSource.indexOf("finishStartup: async () =>") && persistIndex < registerIndex);
  assert.ok(returnIndex > readyIndex);
});
test("RPC session startup preloads extension-registered providers before restoring models", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  assert.match(startupSource, /createAgentSessionServices\(/);
  assert.match(startupSource, /createAgentSessionFromServices\(/);
  assert.doesNotMatch(startupSource, /await createAgentSession\(/);
});

test("built-in subagents persist their selected resource policy", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const subagentSource = await readFile(new URL("./subagent-runtime.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  assert.match(subagentSource, /SessionManager\.create\(/);
  assert.match(subagentSource, /appendCustomEntry\(SUBAGENT_META_TYPE/);
  assert.match(subagentSource, /appendCustomEntry\(SUBAGENT_RESULT_TYPE/);
  assert.match(subagentSource, /dependencies\.registerSession\(inner, \{/);
  assert.match(subagentSource, /noExtensions: !profile\.loadExtensions/);
  assert.match(subagentSource, /noSkills: !profile\.loadSkills/);
  assert.match(subagentSource, /\.\.\.subagentToolOptions\(\{ tools: activeTools, allExtensionTools \}\)/);
  assert.match(subagentSource, /withSubagentExtensionTools\(profile\.tools, \[\.\.\.extensionToolNames, \.\.\.providerExtensionTools\]\)/);
  assert.match(subagentSource, /resourceSnapshot:/);
  assert.match(startupSource, /readSubagentSessionResources\(/);
  assert.match(startupSource, /resourceLoaderOptions: subagentResources/);
  assert.match(startupSource, /subagentPromptLoaderOptions\([\s\S]*subagentResources[\s\S]*sessionCwd[\s\S]*configCwd[\s\S]*agentDir[\s\S]*subagentMetadata\?\.worktreePath/);
  assert.match(startupSource, /noExtensions: !subagentResources\.loadExtensions/);
  assert.match(startupSource, /noSkills: !subagentResources\.loadSkills/);
  // A provider extension's tools join only once it passed validation.
  assert.match(startupSource, /\.\.\.subagentToolOptions\(subagentBuiltins!\.providerExtensions\.length > 0\n\s+\? \{ \.\.\.subagentResources, tools: \[\.\.\.subagentResources\.tools, \.\.\.\(subagentResources\.providerExtensionTools \?\? \[\]\)\] \}\n\s+: subagentResources\)/);
  assert.match(startupSource, /let toolsOption: string\[\] \| undefined;/);
  assert.match(source, /createSubagentController\(/);
  assert.match(source, /suppressCompletionNotifications: true/);
  assert.match(source, /suppressCompletionNotifications: Boolean\(subagentResources\)/);
  assert.match(startupSource, /createSubagentExtension\([\s\S]*?SUBAGENT_CONTROLLER\.extensionRuntime,[\s\S]*?\(\) => listSubagentProfiles\(sessionCwd\),[\s\S]*?isSubagentsEnabledForProject\(projectRoot\)/);
  assert.match(startupSource, /preferPiWebSubagentExtension\(base\)/);
});

test("running snapshots expose sessions with suppressed completion notifications", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const runningRouteSource = await readFile(new URL("../app/api/agent/running/route.ts", import.meta.url), "utf8");
  const sessionsRouteSource = await readFile(new URL("../app/api/sessions/route.ts", import.meta.url), "utf8");
  const snapshotSource = source.slice(
    source.indexOf("export function getCompletionNotificationSuppressedRpcSessionIds"),
    source.indexOf("// ----------------------------------------------------------------------------", source.indexOf("export function getCompletionNotificationSuppressedRpcSessionIds")),
  );

  assert.match(snapshotSource, /session\.isRunning\(\) && session\.hasSuppressedCompletionNotifications\(\)/);
  assert.match(runningRouteSource, /completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds\(\)/);
  assert.match(sessionsRouteSource, /completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds\(\)/);
  assert.match(snapshotSource, /new Set\(getPausedAutomaticFollowUps\(\)\)/);
  assert.match(runningRouteSource, /const subagentsActiveSessionIds = getSessionIdsWithUnsettledSubagents\(\)/);
  assert.match(runningRouteSource, /const runningSessionIds = getRunningRpcSessionIds\(\)/);
  assert.match(runningRouteSource, /subagentsActiveSessionIds,\s*runningSessionIds,/);
  assert.match(sessionsRouteSource, /subagentsActiveSessionIds: getSessionIdsWithUnsettledSubagents\(\)/);
  assert.match(sessionsRouteSource, /runningSessionIds: getRunningRpcSessionIds\(\)/);
});

test("RPC session startup resolves and passes the SDK-native enabled model scope", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));
  const resolveIndex = startupSource.indexOf("resolveVisibleModels(");
  const createIndex = startupSource.indexOf("createAgentSessionFromServices(");

  assert.ok(resolveIndex >= 0);
  assert.ok(createIndex > resolveIndex);
  assert.match(startupSource, /selectInitialModelScope\(/);
  assert.match(startupSource, /scopedModels: \[\.\.\.scope\.scopedModels\]/);
  assert.match(startupSource, /model: startupModel/);
  assert.match(startupSource, /thinkingLevel: initial\.thinkingLevel/);
});

test("RPC session startup treats only sessions with messages as continuing", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  assert.match(
    startupSource,
    /const hasExistingMessages = branch\.some\(\(entry\) => entry\.type === "message"\)/,
  );
  assert.match(startupSource, /const initial = hasExistingMessages/);
  assert.match(startupSource, /getLatestModelChange\(branch as unknown as SessionEntry\[\]\)/);
  assert.match(startupSource, /model: startupModel/);
  assert.doesNotMatch(startupSource, /const initial = sessionFile/);
  assert.doesNotMatch(startupSource, /sessionManager\.buildSessionContext\(\)/);
});

test("RPC session startup opens an existing session file only once and trusts its cwd", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));
  const routeSource = await readFile(new URL("../app/api/agent/[id]/route.ts", import.meta.url), "utf8");
  const eventRouteSource = await readFile(new URL("../app/api/agent/[id]/events/route.ts", import.meta.url), "utf8");
  const autoNameRouteSource = await readFile(new URL("../app/api/sessions/[id]/auto-name/route.ts", import.meta.url), "utf8");

  assert.match(startupSource, /cwdOverride === undefined \? takeCachedSessionForRpc\(sessionFile\) : undefined\)\s*\?\? SessionManager\.open\(sessionFile, dirname\(sessionFile\), cwdOverride\)/);
  assert.equal((startupSource.match(/SessionManager\.open\(/g) ?? []).length, 1);
  assert.match(startupSource, /const sessionCwd = sessionManager\.getCwd\(\)/);
  assert.match(startupSource, /projectTrustReloadOptions\(sessionCwd, agentDir\)/);
  assert.match(startupSource, /cwd: sessionCwd/);
  for (const route of [routeSource, eventRouteSource, autoNameRouteSource]) {
    assert.doesNotMatch(route, /SessionManager\.open\(/);
  }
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

test("RPC wrapper avoids per-chunk idle maintenance", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startSource = source.slice(
    source.indexOf("  start(): void"),
    source.indexOf("  beginExtensionBinding"),
  );

  assert.match(startSource, /IDLE_RESET_EVENT_TYPES\.has\(event\.type\)/);
  assert.doesNotMatch(startSource, /subscribe\(\(event: AgentEvent\) => \{\s*this\.resetIdleTimer\(\)/);
});

test("normal session teardown paths use graceful extension shutdown", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const deleteRouteSource = await readFile(new URL("./session-delete-operation.ts", import.meta.url), "utf8");
  const trustRouteSource = await readFile(new URL("../app/api/project-trust/route.ts", import.meta.url), "utf8");
  const idleSource = source.slice(
    source.indexOf("  private resetIdleTimer"),
    source.indexOf("  private persistBashOnlySession"),
  );
  const forkSource = source.slice(
    source.indexOf('case "fork"'),
    source.indexOf('case "clone"'),
  );
  const cloneSource = source.slice(
    source.indexOf('case "clone"'),
    source.indexOf('case "navigate_tree"'),
  );
  const replacementShutdownSource = source.slice(
    source.indexOf("  private async shutdownAfterSessionReplacement"),
    source.indexOf("  async send("),
  );

  assert.match(idleSource, /this\.shutdown\(\)/);
  assert.match(replacementShutdownSource, /await this\.shutdown\(\)/);
  assert.match(forkSource, /shutdownAfterSessionReplacement\("fork"\)/);
  assert.match(forkSource, /forkSessionBefore\(currentSessionFile, entryId,/);
  assert.match(forkSource, /cacheSessionPath\(newSessionId, path\)/);
  assert.match(cloneSource, /shutdownAfterSessionReplacement\("clone"\)/);
  assert.match(deleteRouteSource, /await reserveRpcSessionFileMutation\(affected\.map/);
  assert.match(trustRouteSource, /await destroyRpcSessionsForCwd\(result\.cwd\)/);
});

test("clone copies the requested leaf into a child session", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const cloneSource = source.slice(
    source.indexOf('case "clone"'),
    source.indexOf('case "navigate_tree"'),
  );

  assert.match(cloneSource, /typeof command\.leafId === "string"/);
  assert.match(cloneSource, /branchHasAssistant/);
  assert.match(cloneSource, /createBranchedSession\(leafId\)/);
  assert.match(cloneSource, /cacheSessionPath\(newSessionId, clonedPath\)/);
  assert.match(cloneSource, /invalidateSessionListCache\(\)/);
  assert.match(cloneSource, /return \{ cancelled: false, newSessionId \}/);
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

test("new-session route applies model scope during construction instead of follow-up commands", async () => {
  const source = await readFile(new URL("../app/api/agent/new/route.ts", import.meta.url), "utf8");

  assert.match(source, /initialModel: \{ provider, modelId \}/);
  assert.match(source, /thinkingLevel: explicitThinkingLevel/);
  assert.doesNotMatch(source, /session\.send\(\{ type: "set_model"/);
  assert.doesNotMatch(source, /session\.send\(\{ type: "set_thinking_level"/);
  assert.match(source, /model: state\.model/);
  assert.match(source, /thinkingLevel: state\.thinkingLevel/);
});

test("prompt routes mark only preflight failures as rejected", async () => {
  const existingRoute = await readFile(new URL("../app/api/agent/[id]/route.ts", import.meta.url), "utf8");
  const newRoute = await readFile(new URL("../app/api/agent/new/route.ts", import.meta.url), "utf8");

  for (const source of [existingRoute, newRoute]) {
    assert.match(source, /let promptAccepted = false/);
    assert.match(source, /await .*\.send\(/);
    assert.match(source, /promptAccepted = .*\.type === "prompt"/);
    assert.match(source, /commandType === "prompt" && !promptAccepted/);
  }
});

test("prompt preflight relies on Pi's transcript prompt state", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const promptSource = source.slice(
    source.indexOf('case "prompt"'),
    source.indexOf('case "abort"'),
  );

  assert.match(promptSource, /preflightResult: \(disposition\) =>/);
  assert.match(promptSource, /started = disposition === "started";[\s\S]*?if \(started\) \{[\s\S]*?this\.recordModelOnBranch\(\);[\s\S]*?acceptPreflight\(\)/);
  assert.doesNotMatch(promptSource, /applyExactSystemPrompt/);
  assert.doesNotMatch(promptSource, /requestedToolNames/);
});

test("RPC session startup persists explicit preferences without replaying setters", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  assert.match(startupSource, /persistExplicitStartupPreferences\(/);
  assert.match(startupSource, /modelDefaultChanged \|\| thinkingLevel\) invalidateModelsCache\(\)/);
});

test("custom extension UI receives the fixed headless terminal facade", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const customUiSource = source.slice(
    source.indexOf("private requestExtensionCustomUi"),
    source.indexOf("private requestExtensionUi"),
  );

  assert.match(customUiSource, /createHeadlessCustomUiTui\(/);
  assert.match(customUiSource, /width,/);
});

test("reloading a session invalidates the models cache", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const reloadSource = source.slice(
    source.indexOf('case "reload"'),
    source.indexOf('case "abort_compaction"'),
  );

  assert.match(reloadSource, /await this\.inner\.reload\(\)/);
  assert.match(reloadSource, /invalidateModelsCache\(\)/);
});

test("normal sessions restore persisted tool selections before loading resources", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));
  const registrationSource = source.slice(
    source.indexOf("function registerRpcWrapper"),
    source.indexOf("const SUBAGENT_CONTROLLER"),
  );

  assert.match(startupSource, /readSessionToolSelection\(sessionEntries\)/);
  assert.match(startupSource, /const selectedToolNames = subagentResources\?\.tools \?\? persistedToolNames \?\? requestedToolNames/);
  assert.match(startupSource, /appendSessionToolSelection\(sessionManager, requestedToolNames\)/);
  assert.ok(startupSource.indexOf("const chatOnly") < startupSource.indexOf("createAgentSessionServices("));
  // The chat-only prompt is resolved per run so a reload re-reads the context files.
  assert.match(startupSource, /createExactSystemPromptExtension\(readChatOnlySystemPrompt\)/);
  assert.match(startupSource, /loadProjectContextFiles\(\{ cwd: sessionCwd, agentDir \}\)/);
  assert.match(startupSource, /noContextFiles: true/);
  assert.match(startupSource, /const trustReloadOptions = subagentResources[\s\S]*?subagentLoadsResources[\s\S]*?projectTrustReloadOptions\(sessionCwd, agentDir\)/);
  assert.match(registrationSource, /if \(!wrapper\.isChatOnly\(\)\) wrapper\.beginExtensionBinding\(\)/);
});

test("crossing the Chat-only boundary persists and rebuilds the wrapper", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const switchSource = source.slice(
    source.indexOf("export async function setRpcSessionTools"),
    source.indexOf("export function getRunningRpcSessionIds"),
  );

  assert.match(switchSource, /!hasCurrentResourcePolicy\s*\|\| existing\.isChatOnly\(\) !== \(toolNames\.length === 0\)/);
  assert.match(switchSource, /appendSessionToolSelection\(existing\.inner\.sessionManager, toolNames\)/);
  assert.match(switchSource, /await existing\.shutdown\(\)/);
  assert.match(switchSource, /__recreate__\$\{randomUUID\(\)\}/);
  assert.match(switchSource, /sessionId: started\.realSessionId/);
});

test("get_session_stats returns fileStats.tokens so /session preserves billed antigravity token totals", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const statsSource = source.slice(
    source.indexOf('case "get_session_stats"'),
    source.indexOf('case "get_last_assistant_text"'),
  );
  assert.match(statsSource, /const fileStats = computeSessionStats\(/);
  assert.match(statsSource, /tokens:\s*fileStats\.tokens/);
});
