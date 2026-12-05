import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm, { Script } from "node:vm";
import ts from "typescript";
import { CHAT_SCROLL_REATTACH_TOLERANCE, CHAT_SCROLL_TAIL_TOLERANCE, getLiveFollowAttached } from "../lib/chat-lazy-load.ts";
import React from "react";
import { jiti, jitiJsx } from "../lib/__fixtures__/test-helpers.mjs";
import * as hooks from "./__fixtures__/react-hook-shim.mjs";
import { handshakePhase, hasSameTranscriptIdentity, hasTranscriptMessage, recordShownNoticeId } from "../lib/agent-session-helpers.ts";

// === useAgentSession.test.mjs ===
{
const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");
const chatWindowSource = await readFile(new URL("../components/ChatWindow.tsx", import.meta.url), "utf8");
const appShellSource = await readFile(new URL("../components/AppShell.tsx", import.meta.url), "utf8");

test("stopped and unsettled-family runs refresh the UI but never play the done sound or notify the browser", () => {
  const wrapper = chatWindowSource.slice(
    chatWindowSource.indexOf("  const wrappedOnAgentEnd = useCallback"),
    chatWindowSource.indexOf("  const wrappedOnAttentionNeeded"),
  ).replace("(end: AgentEndInfo)", "(end)");
  const browser = appShellSource.slice(
    appShellSource.indexOf("  const handleAgentEnd = useCallback"),
    appShellSource.indexOf("  const handleAttentionNeeded"),
  ).replace("(paneSession?: SessionInfo | null, end?: { aborted: boolean; subagentsActive?: boolean })", "(paneSession, end)");
  let sounds = 0;
  let notifications = 0;
  let refreshes = 0;
  const useCallback = (fn) => fn;
  const noop = () => {};
  const onAgentEnd = new Function("useCallback", "setRefreshKey", "setExplorerRefreshKey",
    "selectedSession", "isAutoSessionTitleEnabled", "shouldShowBrowserNotification",
    "deliverSessionNotification", "translate", "setFinishedWhileHidden", `${browser}; return handleAgentEnd;`)(
    useCallback, () => refreshes++, noop, null, () => false, () => true,
    () => notifications++, (key) => key, noop,
  );
  const end = new Function("useCallback", "completionNotificationsEnabled", "soundEnabledRef",
    "playDoneSoundRef", "onAgentEnd", "sessionRef", "claimDoneChime", "SAME_COMPLETION_MS", `${wrapper}; return wrappedOnAgentEnd;`)(
    useCallback, true, { current: true }, { current: () => sounds++ }, onAgentEnd, { current: { id: "s1" } },
    (ids) => ids, 3_000,
  );
  end({ aborted: true });
  assert.equal(refreshes, 1);
  assert.equal(sounds, 0);
  assert.equal(notifications, 0);
  end({ aborted: false, subagentsActive: true });
  assert.equal(refreshes, 2);
  assert.equal(sounds, 0);
  assert.equal(notifications, 0);
  end({ aborted: false, subagentsActive: false });
  assert.equal(refreshes, 3);
  assert.equal(sounds, 1);
  assert.equal(notifications, 1);
  assert.match(source, /onAgentEnd\?\.\(\{ aborted, subagentsActive \}\)/);
  assert.match(source, /finishPromptWithoutStream\(sid, runId, state\?\.lastRunAborted === true, state\?\.subagentsActive === true\)/);
});

test("every SSE handshake reloads missed history, whether the agent is busy or idle", () => {
  const connectedSource = source.slice(
    source.indexOf('case "connected":'),
    source.indexOf('case "agent_start":'),
  );
  const loads = [];
  const ref = { current: "session-a" };
  const handle = new Function(
    "event", "sessionIdRef", "loadSession", "dispatch", "cancelEventStreamGrace",
    "sdkAgentActiveRef", "agentRunningRef", "setAgentRunning", "setAgentPhase", "handshakePhase",
    "rpcPromptPendingRef = { current: false }", "promptRunIdRef = { current: 0 }",
    "setToolClocks = () => {}", "endedToolClocks = (clocks) => clocks",
    `switch (event.type) { ${connectedSource} }`,
  );
  const noop = () => {};
  const actions = [];
  const phases = [];
  const phaseOf = (tools) => ({ tools });
  for (const isStreaming of [true, true, false]) {
    handle({ type: "connected", isStreaming, runningTools: [{ id: "c1", name: "bash" }] }, ref,
      (sid) => loads.push(sid), (action) => actions.push(action.type), noop, {}, {}, noop,
      (phase) => phases.push(phase), phaseOf);
  }
  assert.deepEqual(loads, ["session-a", "session-a", "session-a"]);
  // A busy handshake drops the pre-disconnect partial instead of resuming it.
  assert.deepEqual(actions, ["reconnect", "reconnect", "end"]);
  assert.deepEqual(phases, [
    { tools: [{ id: "c1", name: "bash" }] },
    { tools: [{ id: "c1", name: "bash" }] },
  ]);
  ref.current = null;
  handle({ type: "connected", isStreaming: false }, ref, (sid) => loads.push(sid),
    noop, noop, {}, {}, noop, noop, phaseOf);
  assert.equal(loads.length, 3);
});

test("handshake phase shows tools already executing, else waits for the model", () => {
  assert.deepEqual(handshakePhase([{ id: "c1", name: "bash" }]), {
    kind: "running_tools",
    tools: [{ id: "c1", name: "bash" }],
  });
  assert.deepEqual(handshakePhase([]), { kind: "waiting_model" });
  assert.deepEqual(handshakePhase(undefined), { kind: "waiting_model" });
});

test("page restoration replaces a half-open visible stream and removes its listeners on cleanup", () => {
  const effectSource = source.slice(
    source.lastIndexOf("  useEffect(() => {", source.indexOf("    const reconnectView =")),
    source.indexOf("  }, [maintainEventsConnected, refreshEventStream]);")
      + "  }, [maintainEventsConnected, refreshEventStream]);".length,
  );
  const document = new EventTarget();
  document.visibilityState = "visible";
  const window = new EventTarget();
  const refreshed = [];
  let cleanup;
  new Function("useEffect", "document", "window", "sessionIdRef", "visiblePaneRef",
    "agentRunningRef", "eventStreamGraceActiveRef", "sessionPropIdRef", "sessionRunningRef",
    "maintainEventsConnected", "refreshEventStream", effectSource)(
    (effect) => { cleanup = effect(); }, document, window,
    { current: "session-a" }, { current: true }, {}, {}, {}, {},
    () => assert.fail("visible recovery must replace the old connection"),
    (sid) => refreshed.push(sid),
  );
  window.dispatchEvent(new Event("pageshow"));
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("online"));
  assert.deepEqual(refreshed, ["session-a", "session-a", "session-a"]);
  document.visibilityState = "hidden";
  window.dispatchEvent(new Event("pageshow"));
  assert.equal(refreshed.length, 3);
  cleanup();
  document.visibilityState = "visible";
  window.dispatchEvent(new Event("pageshow"));
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("online"));
  assert.equal(refreshed.length, 3);
});

test("recognizes the same transcript message across history and live state", () => {
  const history = [{ role: "assistant", timestamp: 100, content: [] }];
  assert.equal(hasTranscriptMessage(history, { role: "assistant", timestamp: 100, content: [] }), true);
  assert.equal(hasTranscriptMessage(history, { role: "assistant", timestamp: 101, content: [] }), false);
  assert.equal(hasTranscriptMessage(history, { role: "user", timestamp: 100, content: "same time" }), false);
  assert.equal(hasTranscriptMessage(history, { role: "assistant", content: [] }), false);
  assert.equal(hasSameTranscriptIdentity(history, { role: "assistant", timestamp: 100, content: [] }), true);
  assert.equal(hasSameTranscriptIdentity(history, { role: "assistant", timestamp: 101, content: [] }), false);
  assert.equal(hasSameTranscriptIdentity(history, { role: "user", timestamp: 100, content: "same time" }), false);
  assert.equal(hasSameTranscriptIdentity(history, { role: "assistant", content: [] }), false);
});

test("one paint publishes the latest partial per tool without resurrecting ended calls", async () => {
  const { stripTypeScriptTypes } = await import("node:module");
  const cases = source.slice(source.indexOf('case "tool_execution_update"'), source.indexOf('case "queue_update"'));
  let active = new Map();
  const frames = [];
  const scope = { pendingToolProgressRef: { current: new Map() }, toolProgressFrameRef: { current: null },
    toolPresentation: () => ({ as: "bash" }), requestAnimationFrame: (paint) => frames.push(paint),
    setActiveToolResults: (update) => { active = update(active); }, setAgentPhase() {}, setToolClocks() {}, onToolEnd() {},
  };
  const send = new Function(...Object.keys(scope), 'return ' + stripTypeScriptTypes(
    '(event) => { switch (event.type) {' + cases + '} };', { mode: 'transform' },
  ));
  const dispatch = send(...Object.values(scope));
  for (const [toolCallId, text] of [["a", "old"], ["b", "ended"], ["a", "latest"], ["c", "other"]]) {
    dispatch({ type: "tool_execution_update", toolName: "bash", toolCallId, partialResult: { content: [text] } });
  }
  dispatch({ type: "tool_execution_end", toolName: "bash", toolCallId: "b" });
  assert.equal(frames.length, 1);
  assert.equal(active.size, 0);
  frames[0]();
  assert.deepEqual([...active].map(([id, result]) => [id, result.content]), [["a", ["latest"]], ["c", ["other"]]]);
});

test("scrolling to latest during a reply immediately reattaches live follow", () => {
  assert.match(chatWindowSource, /isNearBottomRef\.current = true;\s*requestAnimationFrame\(scrollToLatest\);/);
  const callbacks = source.slice(source.indexOf("  const scrollToBottom ="), source.indexOf("  const currentModel ="))
    + source.slice(source.indexOf("  const handleScrollPositionChange ="), source.indexOf("  // Load session on mount"));
  const follow = source.slice(source.indexOf("useLayoutEffect(() => {\n    if (messages.length > 0)"), source.indexOf("  // A draft shows the default model"));
  const isNearBottomRef = { current: false };
  const scrolls = [];
  const container = {
    scrollTop: 100, scrollHeight: 1500, clientHeight: 500,
    scrollTo: ({ top, behavior }) => {
      scrolls.push([top, behavior]);
      if (behavior === "instant") container.scrollTop = top;
    },
  };
  let streamUpdate;
  const { scrollToLatest, handleScrollPositionChange } = new Script(ts.transpileModule(
    callbacks + follow + "\n({ scrollToLatest, handleScrollPositionChange });",
    { compilerOptions: { target: ts.ScriptTarget.ES2020 } },
  ).outputText).runInNewContext({
    useCallback: (callback) => callback, useLayoutEffect: (callback) => { streamUpdate = callback; },
    scrollContainerRef: { current: container }, previousScrollTopRef: { current: container.scrollTop },
    isNearBottomRef, agentRunningRef: { current: true }, messages: [{}], agentRunning: true, streamState: {},
    pendingScrollToBottomRef: { current: false }, initialScrollDoneRef: { current: true },
    getLiveFollowAttached, CHAT_SCROLL_REATTACH_TOLERANCE, CHAT_SCROLL_TAIL_TOLERANCE,
  });
  scrollToLatest();
  assert.equal(isNearBottomRef.current, true);
  container.scrollHeight = 2100;
  container.scrollTop = 300; // A smooth-scroll tick still far from the new tail.
  handleScrollPositionChange();
  assert.equal(isNearBottomRef.current, true);
  streamUpdate();
  assert.deepEqual(scrolls, [[1000, "smooth"], [1600, "instant"]]);
  container.scrollTop -= 250;
  handleScrollPositionChange();
  assert.equal(isNearBottomRef.current, false, "scrolling upward still detaches");
});
}

// === ended-session-actions.test.mjs ===
{
const { AgentCommandError } = await jiti.import("@/lib/agent-client.ts");
const file = ts.createSourceFile("hook.ts", await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
function callback(name, scope, sourceFile = file) {
  const find = (node) => ts.isVariableDeclaration(node) && node.name.getText(sourceFile) === name ? node.initializer.arguments[0] : ts.forEachChild(node, find);
  const js = ts.transpileModule(`return (${find(sourceFile).getText(sourceFile)});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function("scope", `with(scope) { ${js} }`)(scope);
}
const ref = (current) => ({ current });
function pane() {
  const posts = [], selections = [];
  const scope = {
    endedSessionRef: ref(null), sessionIdRef: ref("saved"), AgentCommandError, t: (key) => key,
    postAgentCommand: async (sid, command) => { posts.push([sid, command]); return {}; },
    isCompacting: false, setIsCompacting() {}, setCompactError() {}, setCompactResult() {},
    readCompactResult() {}, promoteNewSession() {}, loadSession() {},
    isNew: false, setThinkingLevel: (value) => selections.push(value),
    setPreferredToolPreset: (value) => selections.push(value), getToolNamesForPreset: () => ["read"],
    setToolPresetState: (value) => selections.push(value),
    bashRunningRef: ref(false), agentRunningRef: ref(false), sessionRunningRef: ref(false),
    navigationPendingRef: ref(false), historyBranchRef: ref(0),
    console: { error() {} },
  };
  scope.sendAgentCommand = callback("sendAgentCommand", scope);
  return { scope, posts, selections, run: (name, ...args) => callback(name, scope)(...args) };
}
test("a stale ended-pane action cannot send any agent RPC, while another/reopened view can", async () => {
  const ended = pane(), other = pane();
  ended.scope.endedSessionRef.current = "saved";
  for (const type of ["set_model", "set_thinking_level", "set_tools", "compact", "navigate_tree", "prompt", "reload", "fork", "fork_branch", "get_state"]) {
    await assert.rejects(ended.scope.sendAgentCommand("saved", { type }), { status: 409 });
  }
  assert.deepEqual(ended.posts, []);
  await other.scope.sendAgentCommand("saved", { type: "set_model" });
  assert.equal(other.posts.length, 1);
  const reopened = pane();
  await reopened.scope.sendAgentCommand("saved", { type: "prompt" });
  assert.equal(reopened.posts.length, 1, "there is no session-id-wide ban");
});
test("pane-header RPCs cannot bypass the ended-view gate, which resets when the view is reopened", async () => {
  const shell = ts.createSourceFile("shell.tsx", await readFile(new URL("../components/AppShell.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const posts = [];
  const cache = new Map([["saved", { onLeafChange: undefined }]]);
  const send = callback("sendAgentCommand", { branchDataCacheRef: ref(cache), translate: (key) => key, postAgentCommand: async (...args) => posts.push(args) }, shell);
  for (const type of ["fork_branch", "set_cache_keepalive"]) await assert.rejects(send("saved", { type }), /chat.sessionEnded/);
  assert.deepEqual(posts, []);
  cache.set("saved", { onLeafChange() {} });
  await send("saved", { type: "fork_branch" });
  assert.equal(posts.length, 1);
});

test("actual compact/model/thinking/tools/navigation handlers are inert after shutdown", async () => {
  const p = pane(); p.scope.endedSessionRef.current = "saved";
  await p.run("handleCompact");
  await p.run("handleModelChange", "provider", "model");
  await p.run("handleThinkingLevelChange", "high");
  await p.run("handleToolPresetChange", "full");
  assert.equal(await p.run("handleLeafChange", "old-branch"), false);
  assert.deepEqual(p.posts, []);
  assert.deepEqual(p.selections, [], "read-only controls cannot change optimistic or persisted preferences");
});
}

// === extension-notices.test.mjs ===
{
test("notice replay deduplication is pane-local and bounded, not shared between split panes", () => {
  const left = new Set();
  const right = new Set();
  assert.equal(recordShownNoticeId(left, "startup"), true);
  assert.equal(recordShownNoticeId(left, "startup"), false);
  assert.equal(recordShownNoticeId(right, "startup"), true);
  assert.equal(recordShownNoticeId(right, "startup"), false);
  for (let i = 0; i < 200; i++) assert.equal(recordShownNoticeId(left, String(i)), true);
  assert.equal(left.size, 200);
  assert.equal(recordShownNoticeId(left, "startup"), true, "evicted after exceeding bound");
  assert.equal(recordShownNoticeId(right, "startup"), false, "independent pane keeps its own set");
});
}

// === extension-shutdown.test.mjs ===
{
const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");
const file = ts.createSourceFile("hook.ts", source, ts.ScriptTarget.Latest, true);
function find(node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(file) === "handleAgentEvent") return node.initializer.arguments[0];
  return ts.forEachChild(node, find);
}
const js = ts.transpileModule(`return (${find(file).getText(file)});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const ref = (current) => ({ current });
function pane(sid) {
  const calls = [];
  const scope = {
    sessionIdRef: ref(sid), endedSessionRef: ref(null), localAppendSeqRef: ref(0), promptRunIdRef: ref(0),
    historyBranchRef: ref(0), navigationPendingRef: ref(false), idleMessageReadRef: ref({ dirty: false }),
    loadSession: () => calls.push("final-history-read"),
    rpcPromptPendingRef: ref(true), sdkAgentActiveRef: ref(true), bashRunningRef: ref(false),
    eventConnectionRef: ref({ close: () => calls.push("close") }),
    setLoading() {}, setError() {},
    setSessionEnded: (value) => calls.push(["ended", value]), cancelEventStreamGrace: () => calls.push("cancelGrace"),
    settleUiStage: () => calls.push("settle"), setBashRunning() {}, setPendingBash() {}, setIsCompacting() {},
    setQueuedMessages() {}, setExtensionDialogs() {}, setExtensionCustomUis() {},
    flushStreamDeltas() {}, unconfirmedPromptsRef: ref(new Map()),
  };
  return { scope, calls, event: new Function("scope", `with(scope) { ${js} }`)(scope) };
}
test("explicit exit marks only its pane read-only, cancels reconnect/grace, and ignores late events", () => {
  const left = pane("left"), right = pane("right");
  const ended = { type: "session_ended", sessionId: "left" };
  right.event(ended); assert.deepEqual(right.calls, []);
  left.event(ended);
  assert.equal(left.scope.endedSessionRef.current, "left");
  assert.ok(left.calls.some((call) => Array.isArray(call) && call[0] === "ended" && call[1]));
  assert.ok(left.calls.includes("close"));
  assert.ok(left.calls.includes("final-history-read"));
  const count = left.calls.length;
  left.event(ended); left.event({ type: "connected", isStreaming: true }); left.event({ type: "agent_start" });
  assert.equal(left.calls.length, count);
  assert.equal(right.scope.endedSessionRef.current, null);
});
}

// === fork-draft.test.mjs ===
{
async function callback(path, name, scope) {
  const file = ts.createSourceFile(path, await readFile(new URL(path, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function find(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === name) return node.initializer.arguments[0];
    return ts.forEachChild(node, find);
  }
  return new Function("scope", `with(scope) { return ${ts.transpileModule(`(${find(file).getText(file)})`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText} }`)(scope);
}
const message = { role: "user", content: "try again" }, image = { data: "aW1n", mimeType: "image/png" };
for (const scenario of ["success", "running", "image failure", "cancelled", "failed"]) test(`message fork draft: ${scenario}`, async () => {
  const events = [], media = Promise.withResolvers();
  const fork = await callback("./useAgentSession.ts", "handleFork", {
    bashRunningRef: { current: false }, sessionIdRef: { current: "source" }, setForkingEntryId() {}, addNotice() {}, t: (v) => v,
    sendAgentCommand: async (sid, cmd) => {
      assert.equal(sid, "source");
      assert.deepEqual(cmd, { ...(scenario === "running" ? { type: "fork_branch", before: true } : { type: "fork" }), entryId: "entry", name: "Fork of source" });
      if (scenario === "failed") throw new Error("failed");
      return scenario === "cancelled" ? { cancelled: true } : { newSessionId: "copy" };
    },
    setDraft: (id, draft) => events.push(["draft", id, draft]), onSessionForked: (id) => events.push(["switch", id]),
  });
  let imageReads = 0;
  const click = await callback("../components/ChatWindow.tsx", "handleChatFork", {
    keepTabOpen() {}, sessionRef: { current: {} }, t: (v) => v, getForkSessionName: () => "Fork of source", handleFork: fork,
    agentRunning: scenario === "running", sessionRunning: false, isCompacting: false,
    getUserMessageText: (m) => { assert.equal(m, message); return "try again"; },
    getUserMessageDraftImages: (m) => { assert.equal(m, message); imageReads++; return media.promise; },
  });
  const pending = click("entry", message);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, [], "must not switch before deferred images settle");
  if (scenario === "image failure") media.reject(new Error("missing image")); else media.resolve([image]);
  await pending;
  if (["cancelled", "failed"].includes(scenario)) { assert.deepEqual(events, []); assert.equal(imageReads, 0); }
  else assert.deepEqual(events, [["draft", "copy", { value: "try again", images: scenario === "image failure" ? [] : [image] }], ["switch", "copy"]]);
});
}

// === history-edit.test.mjs ===
{
const { missingCwdFromBody } = await jiti.import("@/lib/missing-cwd.ts");
const { PromptRunGate, dispatchPromptRun } = await jiti.import("@/lib/prompt-run-control.ts");
const files = {};
for (const [key, path] of Object.entries({ hook: "./useAgentSession.ts", input: "../components/ChatInput.tsx", view: "../components/MessageView.tsx", window: "../components/ChatWindow.tsx" })) {
  const text = await readFile(new URL(path, import.meta.url), "utf8");
  files[key] = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}
function find(root, predicate) {
  if (predicate(root)) return root;
  return ts.forEachChild(root, (child) => find(child, predicate));
}
function evaluate(text, bindings) {
  const js = ts.transpileModule(`return (${text});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(bindings), js)(...Object.values(bindings));
}
function callback(file, name, bindings) {
  const declaration = find(files[file], (node) => ts.isVariableDeclaration(node) && node.name.getText(files[file]) === name);
  assert.ok(declaration, name);
  return evaluate(declaration.initializer.arguments[0].getText(files[file]), bindings);
}
const ref = (current) => ({ current });
const noop = () => {};

function editHarness(key = "session") {
  const targets = new Map();
  let editId = null;
  let restored = true;
  const bindings = {
    composerDraftKey: key, composerDraftKeyRef: ref(key), session: { id: key },
    getDraftEditTarget: (key) => targets.get(key),
    setDraftEditTarget: (key, id) => id ? targets.set(key, id) : targets.delete(key),
    setEditEntryId: (id) => { editId = id; },
    sessionHookMountedRef: ref(true), addNotice: noop,
    opts: { chatInputRef: ref({ replaceMessage: async (_message, accept) => restored && accept() }) },
  };
  bindings.setEdit = callback("hook", "setEdit", bindings);
  return {
    bindings, targets, editId: () => editId, setRestoreResult: (value) => { restored = value; },
    edit: callback("hook", "handleEditContent", bindings), cancel: callback("hook", "cancelEdit", bindings),
  };
}

test("edit selection waits for successful restoration; cancel clears only the draft-keyed target", async () => {
  const state = editHarness();
  const message = { role: "user", content: "original" };
  await state.edit(message, "previous-assistant");
  assert.equal(state.targets.get("session"), "previous-assistant");
  state.setRestoreResult(false);
  await state.edit(message, "other-target");
  assert.equal(state.editId(), "previous-assistant", "a refused prefill cannot replace the target");
  state.targets.set("other-draft", "other-target");
  state.cancel();
  assert.equal(state.editId(), null);
  assert.deepEqual([...state.targets], [["other-draft", "other-target"]]);

  const late = Promise.withResolvers();
  state.bindings.opts.chatInputRef.current.replaceMessage = async (_message, accept) => await late.promise && accept();
  const editing = state.edit(message, "late-target");
  state.bindings.composerDraftKeyRef.current = "different-draft";
  late.resolve(true);
  await editing;
  assert.equal(state.targets.has("session"), false);
});

test("pending edit follows its saved draft on remount, but a cleared draft drops the target", () => {
  const effect = find(files.hook, (node) => ts.isCallExpression(node) && node.expression.getText(files.hook) === "useLayoutEffect"
    && node.arguments[0].getText(files.hook).includes("setDraftEditTarget(composerDraftKey, null)"));
  const state = editHarness();
  state.targets.set("session", "target-a");
  state.targets.set("other", "target-b");
  let hasDraft = true;
  const bindings = { ...state.bindings, getDraft: () => hasDraft ? { value: "draft", images: [] } : null };
  const mount = () => evaluate(effect.arguments[0].getText(files.hook), bindings)();
  mount();
  assert.equal(state.editId(), "target-a");
  bindings.composerDraftKey = "other";
  mount();
  assert.equal(state.editId(), "target-b");
  hasDraft = false;
  mount();
  assert.equal(state.editId(), null);
  assert.deepEqual([...state.targets], [["session", "target-a"]]);
});

function sendHarness() {
  const state = editHarness();
  const calls = [];
  const restored = [];
  let messages = [];
  const bindings = {
    ...state.bindings, console: { error: noop },
    agentRunningRef: ref(false), endedSessionRef: ref(null), bashRunningRef: ref(false),
    handleNavigateRef: ref(async (id) => { calls.push(["navigate", id]); return true; }),
    restoreSubmission: (...args) => restored.push(args),
    executeBashRef: ref(async (command) => calls.push(["bash", command])),
    promptRunIdRef: ref(0), cancelEventStreamGrace: noop, rpcPromptPendingRef: ref(false),
    setMessages: (update) => { messages = update(messages); calls.push(["messages", messages.length]); },
    localAppendSeqRef: ref(0), optimisticUserMessageKeyRef: ref(null), optimisticUserMessageRef: ref(null), userMessageKey: () => "key",
    setAgentRunning: noop, setAgentPhase: noop, dispatch: noop, pendingScrollToBottomRef: ref(false),
    unconfirmedPromptsRef: ref(new Map()), queuedMessages: { steering: [], followUp: [] },
    pendingPromptRef: ref(null), loadedHistoryRef: ref({ messages: [], entryIds: [] }), historyBranchRef: ref(0), promptRunGateRef: ref(new PromptRunGate()), dispatchPromptRun,
    isNew: false, sessionIdRef: ref("session"), isPromptRejectedError: () => true,
    missingCwdFromBody, setPromptMissingCwd: noop,
    ensureEventsConnected: async () => calls.push(["connect"]),
    sendAgentCommand: async (_sid, command) => { calls.push([command.type, command.message]); return {}; },
    waitForPromptSettlement: noop, reconcileAgentState: noop, closeEvents: noop,
  };
  state.targets.set("session", "previous-assistant");
  return { ...state, bindings, calls, restored, messages: () => messages, send: () => callback("hook", "handleSend", bindings) };
}

test("busy or failed navigation restores the submission and retains the target before any dispatch", async () => {
  for (const outcome of ["busy", "cancelled", "missing-handler"]) {
    const state = sendHarness();
    if (outcome === "busy") state.bindings.agentRunningRef.current = true;
    if (outcome === "cancelled") state.bindings.handleNavigateRef.current = async () => false;
    if (outcome === "missing-handler") state.bindings.handleNavigateRef.current = undefined;
    const images = [{ data: "image", mimeType: "image/png" }];
    await state.send()("edited", images);
    assert.deepEqual(state.calls, []);
    assert.deepEqual(state.restored, [["edited", images, "session"]]);
    assert.equal(state.targets.get("session"), "previous-assistant");
  }
});

test("navigation precedes optimistic append, slash prompt and bash; refused prompt keeps the draft, not atomicity", async () => {
  for (const message of ["edited", "/compact", "!pwd"]) {
    const state = sendHarness();
    await state.send()(message);
    assert.deepEqual(state.calls[0], ["navigate", "previous-assistant"]);
    assert.equal(state.targets.has("session"), false);
    assert.deepEqual(state.calls.at(-1), message === "!pwd" ? ["bash", "pwd"] : ["prompt", message]);
    assert.deepEqual(state.restored, []);
  }
  const refused = sendHarness();
  refused.bindings.sendAgentCommand = async () => { throw new Error("prompt refused"); };
  await refused.send()("keep this");
  assert.deepEqual(refused.calls[0], ["navigate", "previous-assistant"]);
  assert.deepEqual(refused.messages(), []);
  assert.deepEqual(refused.restored, [["keep this", undefined, "session"]]);
  assert.equal(refused.targets.has("session"), false, "successful navigation is not rolled back");
});

test("missing-cwd refusals preserve drafts and use the folder banner for send, steer and follow-up", async () => {
  for (const behavior of [null, "steer", "followUp"]) {
    const state = sendHarness();
    state.targets.clear();
    const folders = [];
    const notices = [];
    state.bindings.setPromptMissingCwd = (cwd) => folders.push(cwd);
    state.bindings.addNotice = (notice) => notices.push(notice);
    state.bindings.sendAgentCommand = async () => { throw Object.assign(new Error("Gone"), { reason: "cwd-missing", cwd: "/removed" }); };
    if (behavior) await callback("hook", "sendStreamingPrompt", state.bindings)("keep this", behavior);
    else await state.send()("keep this");
    assert.deepEqual(folders, ["/removed"]);
    assert.deepEqual(notices, []);
    assert.equal(state.restored.length, 1);
  }
});

test("all steer/follow-up entrances restore pending edits rather than queue them", async () => {
  const state = sendHarness();
  const streaming = callback("hook", "sendStreamingPrompt", state.bindings);
  const bindings = { sendStreamingPrompt: streaming };
  const images = [{ data: "image", mimeType: "image/png" }];
  await callback("hook", "handleSteer", bindings)("edit", images);
  await callback("hook", "handleFollowUp", bindings)("edit", images);
  await bindings.sendStreamingPrompt("edit", "steer", images);
  await bindings.sendStreamingPrompt("edit", "followUp", images);
  assert.deepEqual(state.calls, []);
  assert.equal(state.restored.length, 4);
  for (const restored of state.restored) assert.deepEqual(restored, ["edit", images, "session"]);
  assert.equal(state.targets.get("session"), "previous-assistant");
});

test("replaceMessage returns false for occupied or stale composers and true only after text/media restore", async () => {
  const method = find(files.input, (node) => ts.isMethodDeclaration(node) && node.name.getText(files.input) === "replaceMessage");
  for (const refusal of ["text", "skill", "image", "pending-image", "typed-late", "key-changed", "unmounted", null]) {
    const media = Promise.withResolvers();
    const writes = [];
    const bindings = {
      textareaRef: ref(null), valueRef: ref(refusal === "text" ? "my draft" : ""),
      attachedImagesRef: ref(refusal === "image" ? [{}] : []), pendingImageCountRef: ref(refusal === "pending-image" ? 1 : 0),
      draftKeyRef: ref("session"), imageProcessEpochRef: ref(0),
      attachedSkillsRef: ref(refusal === "skill" ? ["ponytail"] : []), setAttachedSkills: noop,
      quotesRef: ref([]), setQuotes: noop,
      splitComposerDraft: (text) => ({ skills: [], quotes: [], message: text }),
      joinComposerDraft: (_skills, _quotes, text) => text,
      canRestoreUserMessage: (value, images, pending) => !value.trim() && !images && !pending,
      getUserMessageText: (message) => message.content,
      getUserMessageDraftImages: () => media.promise, draftImagesToAttachedImages: (images) => images,
      setValue: (value) => writes.push(value), setAtQuery: noop, setHistoryMenuOpen: noop,
      setAttachedImages: (update) => writes.push(update([])), revokeImagePreview: noop,
      setDraft: (key, draft) => writes.push([key, draft]), requestAnimationFrame: noop,
    };
    const replace = evaluate(`({ ${method.getText(files.input)} }).replaceMessage`, bindings);
    const result = replace({ content: "history" }, () => { writes.push("target"); return true; });
    if (refusal === "typed-late") bindings.valueRef.current = "new text";
    if (refusal === "key-changed") bindings.draftKeyRef.current = "other";
    if (refusal === "unmounted") bindings.imageProcessEpochRef.current++;
    const images = [{ data: "image", mimeType: "image/png" }];
    media.resolve(images);
    assert.equal(await result, refusal === null, refusal);
    if (refusal) assert.deepEqual(writes, []);
    else {
      assert.equal(writes[0], "target", "arm the edit before the draft is written");
      assert.equal(bindings.valueRef.current, "history");
      assert.equal(bindings.attachedImagesRef.current, images);
      assert.deepEqual(writes.at(-1), ["session", { value: "history", images }]);
    }
  }
});

test("history edit UI has no click navigation or draft-clearing cancel, and bypasses composer shortcuts", async () => {
  const view = files.view.getFullText();
  const window = files.window.getFullText();
  assert.doesNotMatch(view, /onNavigate/);
  assert.match(view, /onClick=\{\(\) => onEditContent!\(editTarget, prevAssistantEntryId!\)\}/);
  assert.match(view, /onClick=\{onCancelEdit\}/);
  const { MessageView } = await jitiJsx.import("@/components/MessageView.tsx");
  const props = { message: { role: "user", content: "draft" }, isEditing: false };
  assert.equal(MessageView.compare(props, { ...props, isEditing: true }), false);
  assert.match(window, /isEditing=\{!!prevAssistantEntryId && editEntryId === prevAssistantEntryId\}/);
  assert.match(window, /isEditing=\{editEntryId !== null\}/);
  assert.equal(await callback("input", "runBuiltinCommand", { isEditing: true })("/compact"), false);
  for (const mode of ["steer", "followup"]) callback("input", "sendQueued", { isEditing: true })(mode);
});
}

// === idle-extension-message.test.mjs ===
{
const { mergeLoadedHistory } = await jiti.import("@/lib/chat-history-merge.ts");
const { isHiddenCustomMessage } = await jiti.import("@/lib/message-display.ts");
const file = ts.createSourceFile("hook.ts", await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
function find(root, predicate) { if (predicate(root)) return root; return ts.forEachChild(root, (child) => find(child, predicate)); }
const js = (code) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
function callback(name, scope) {
  const node = find(file, (n) => ts.isVariableDeclaration(n) && n.name.getText(file) === name);
  return new Function("scope", `with(scope) { ${js(`return (${node.initializer.arguments[0].getText(file)});`)} }`)(scope);
}
const clause = find(file, (n) => ts.isCaseClause(n) && n.expression.getText(file) === '"message_end"');
const eventHandler = new Function("scope", `with(scope) { ${js(`return (event) => { switch(event.type) { ${clause.getText(file)} } };`)} }`);
const tick = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
const ref = (current) => ({ current });
const custom = (text, display = true) => ({ role: "custom", customType: "watcher", content: text, display, timestamp: text.length });
function fixture() {
  const server = { messages: [custom("one"), custom("two"), custom("three")], entryIds: ["1", "2", "3"], hold: false, held: [], reads: 0, deleted: false, requests: [] };
  const previous = { messages: server.messages.slice(), entryIds: server.entryIds.slice(), oldestEntryId: "1", hasMore: true };
  const writes = { history: previous };
  const scope = {
    sessionHookMountedRef: ref(true), endedSessionRef: ref(null), navigationPendingRef: ref(false), historyBranchRef: ref(0), sessionIdRef: ref("s"),
    promptRunIdRef: ref(0), contextUsageRequestIdRef: ref(0), localAppendSeqRef: ref(0), loadedHistoryRef: ref(previous),
    agentRunningRef: ref(false), bashRunningRef: ref(false), modelSwitchPendingRef: ref(false), modelSelectionVersionRef: ref(0), modelSelectionAppliedIdRef: ref(0), sessionToolsPinnedRef: ref(false),
    idleMessageReadRef: ref({ sid: "", dirty: false, reading: false }), mergeLoadedHistory, isHiddenCustomMessage,
    rpcPromptPendingRef: ref(false), sdkAgentActiveRef: ref(false),
    eventConnectionRef: ref({ close() {} }),
    setSessionEnded(value) { writes.ended = value; }, cancelEventStreamGrace() {}, settleUiStage() {},
    setBashRunning() {}, setPendingBash() {}, setIsCompacting() {}, setQueuedMessages() {}, setExtensionDialogs() {}, setExtensionCustomUis() {},
    setLoading() {}, setError() {}, setMessageKeyAliases() {}, deliveredUserRef: ref(null), setLiveUserEntryIds() {},
    setData(value) { writes.data = typeof value === "function" ? value(writes.data) : value; },
    setActiveLeafId(value) { writes.leaf = value; }, setMessages(value) { writes.messages = value; }, setEntryIds(value) { writes.ids = value; },
    setHistoryCursor() {}, setHasEarlierMessages() {}, setToolPresetState() {}, setCurrentModelOverride() {}, applyContextUsage() {},
    CONFIGURED_TOOL_PRESET: "configured", carryMessageKeys: () => new Map(),
    async fetch(url, init) {
      server.reads++;
      server.requests.push([url, init?.method ?? "GET"]);
      if (server.deleted) return { status: 404, ok: false };
      const anchor = new URL(url, "http://test").searchParams.get("anchor");
      const at = anchor ? server.entryIds.indexOf(anchor) : -1;
      const start = at >= 0 ? at : Math.max(0, server.entryIds.length - 2);
      const context = { messages: server.messages.slice(start), entryIds: server.entryIds.slice(start), oldestEntryId: server.entryIds[start], hasMore: true };
      const response = { ok: true, json: async () => ({ context, sessionId: "s", leafId: server.entryIds.at(-1), tree: [] }) };
      if (server.hold) { const gate = Promise.withResolvers(); server.held.push(gate); await gate.promise; }
      return response;
    },
  };
  scope.loadSession = callback("loadSession", scope);
  scope.refreshIdleMessages = callback("refreshIdleMessages", scope);
  const event = eventHandler(scope);
  const post = (id, message) => { server.entryIds.push(id); server.messages.push(message); event({ type: "message_end", message }); };
  const end = () => callback("handleAgentEvent", scope)({ type: "session_ended", sessionId: "s" });
  return { scope, server, writes, post, end };
}
for (const pending of [false, true]) {
  test(`shutdown recovers the final custom message (${pending ? "idle HTTP already pending" : "same event batch"}) without runtime RPC`, async () => {
    const f = fixture();
    f.server.hold = pending;
    f.post("4", custom("visible immediately before shutdown"));
    if (pending) await tick();
    // session_shutdown can append another message without any SSE reaching the page.
    f.server.messages.push(custom("written by session_shutdown")); f.server.entryIds.push("5");
    f.server.hold = false;
    f.end();
    if (pending) f.server.held.shift().resolve();
    await tick();
    assert.equal(f.writes.ended, true);
    assert.deepEqual(f.writes.ids, ["1", "2", "3", "4", "5"]);
    assert.equal(f.writes.leaf, "5");
    assert.deepEqual(f.writes.messages.slice(-2).map((message) => message.content), ["visible immediately before shutdown", "written by session_shutdown"]);
    assert.ok(f.server.requests.every(([url, method]) => url.startsWith("/api/sessions/s?") && method === "GET"));
    assert.equal(f.server.reads, pending ? 2 : 1, "queued idle refresh is superseded by one final read");
  });
}
test("a file deleted by shutdown preserves the existing transcript even on a subsequent read", async () => {
  const f = fixture();
  await f.scope.loadSession("s");
  const before = f.writes.messages;
  f.server.deleted = true;
  f.end(); await tick();
  assert.equal(f.writes.messages, before);
  await f.scope.loadSession("s", true, true);
  assert.equal(f.writes.messages, before);
  assert.equal(f.writes.ended, true);
});
for (const boundary of ["session", "unmount"]) {
  test(`the final read stays isolated after ${boundary}`, async () => {
    const f = fixture(); f.server.hold = true;
    f.end();
    if (boundary === "session") f.scope.sessionIdRef.current = "another";
    else f.scope.sessionHookMountedRef.current = false;
    f.server.held.shift().resolve(); await tick();
    assert.equal(f.writes.messages, undefined);
  });
}

test("visible idle custom messages merge real ids/leaf without dropping loaded pages or duplicating events", async () => {
  const f = fixture();
  f.post("4", custom("four")); await tick();
  assert.deepEqual(f.writes.ids, ["1", "2", "3", "4"]);
  assert.equal(f.writes.leaf, "4");
  assert.equal(f.writes.messages.length, 4);
  await f.scope.refreshIdleMessages("s");
  assert.equal(f.writes.messages.length, 4);
  const reads = f.server.reads;
  f.post("5", custom("hidden", false)); await tick();
  assert.equal(f.server.reads, reads);
  f.post("6", custom("truthy", 1)); await tick();
  assert.equal(f.writes.ids.at(-1), "6");
});
test("an older forced snapshot is fenced; a burst during the idle read shares exactly one follow-up", async () => {
  const f = fixture(); f.server.hold = true;
  const stale = f.scope.loadSession("s", true);
  f.post("4", custom("four")); await tick();
  f.post("5", custom("five")); f.post("6", custom("six"));
  assert.equal(f.server.reads, 2);
  f.server.held.shift().resolve(); await stale;
  assert.equal(f.writes.messages, undefined, "pre-event snapshot did not apply");
  f.server.hold = false;
  f.server.held.shift().resolve(); await tick();
  assert.equal(f.server.reads, 3);
  assert.deepEqual(f.writes.ids, ["1", "2", "3", "4", "5", "6"]);
});
for (const boundary of ["run", "branch", "session", "unmount"]) {
  test(`idle read does not land across ${boundary}`, async () => {
    const f = fixture(); f.server.hold = true;
    f.post("4", custom("four")); await tick();
    if (boundary === "run") { f.scope.agentRunningRef.current = true; f.scope.promptRunIdRef.current++; }
    if (boundary === "branch") f.scope.historyBranchRef.current++;
    if (boundary === "session") f.scope.sessionIdRef.current = "other";
    if (boundary === "unmount") f.scope.sessionHookMountedRef.current = false;
    f.server.held.shift().resolve(); await tick();
    assert.equal(f.writes.messages, undefined);
  });
}
test("the real session route extends its tail to the loaded anchor, but not across a branch", async () => {
  const source = await readFile(new URL("../app/api/sessions/[id]/route.ts", import.meta.url), "utf8");
  const start = source.indexOf("    let tail =");
  const end = source.indexOf("    const context", start);
  const branch = Array.from({ length: 2500 }, (_, i) => ({ id: String(i) }));
  const run = new Function("rawTail", "searchParams", "sm", "leafId", `${js(source.slice(start, end))}; return tail;`);
  const sm = { getBranch: (leaf) => { assert.equal(leaf, "live-leaf"); return branch; } };
  assert.equal(run(200, new URLSearchParams({ anchor: "100" }), sm, "live-leaf"), 2400);
  assert.equal(run(200, new URLSearchParams({ anchor: "other-branch" }), sm, "live-leaf"), 200);
});

test("bash and navigation defer idle refresh instead of exposing a duplicate pending command", async () => {
  const f = fixture(); f.scope.bashRunningRef.current = true;
  f.post("4", custom("four")); await tick(); assert.equal(f.server.reads, 0);
  f.scope.bashRunningRef.current = false; f.scope.navigationPendingRef.current = true;
  await f.scope.refreshIdleMessages("s"); assert.equal(f.server.reads, 0);
  f.scope.navigationPendingRef.current = false;
  await f.scope.refreshIdleMessages("s");
  assert.equal(f.writes.ids.at(-1), "4");
});
}

// === new-session-switch.test.mjs ===
{
// A fresh composer's first send while the user switches away (#1146): unmounting
// closes the event stream, but the prompt must still reach the new session.
const { PromptRunGate, dispatchPromptRun } = await jiti.import("@/lib/prompt-run-control.ts");
const path = "./useAgentSession.ts";
const file = ts.createSourceFile(path, await readFile(new URL(path, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function find(root, predicate) {
  if (predicate(root)) return root;
  return ts.forEachChild(root, (child) => find(child, predicate));
}
function evaluate(text, bindings) {
  const js = ts.transpileModule(`return (${text});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(bindings), js)(...Object.values(bindings));
}
function callback(name, bindings) {
  const declaration = find(file, (node) => ts.isVariableDeclaration(node) && node.name.getText(file) === name);
  assert.ok(declaration, name);
  return evaluate(declaration.initializer.arguments[0].getText(file), bindings);
}
const ref = (current) => ({ current });
const noop = () => {};
const settle = async () => { for (let index = 0; index < 5; index++) await new Promise((resolve) => setImmediate(resolve)); };

// The composer's connection waiter is the only thing a test controls: unmounting
// closes it the way closeEvents() does, and a real failure rejects it while mounted.
function sendHarness({ mounted, creation = false, visible = true }) {
  const calls = [];
  const creating = Promise.withResolvers();
  const waiter = Promise.withResolvers();
  const sessionHookMountedRef = ref(mounted);
  const sessionIdRef = ref(null);
  const bindings = {
    composerDraftKey: "new:draft", composerDraftKeyRef: ref("new:draft"), getDraftEditTarget: noop, handleNavigateRef: ref(undefined),
    setEdit: noop, endedSessionRef: ref(null), agentRunningRef: ref(false), bashRunningRef: ref(false), executeBashRef: ref(undefined),
    restoreSubmission: (text) => calls.push(["restore", text]),
    promptRunIdRef: ref(0), cancelEventStreamGrace: noop, rpcPromptPendingRef: ref(false),
    setMessages: noop, localAppendSeqRef: ref(0), optimisticUserMessageKeyRef: ref(null), optimisticUserMessageRef: ref(null), userMessageKey: () => "key",
    setAgentRunning: noop, setAgentPhase: noop, dispatch: noop, pendingScrollToBottomRef: ref(false),
    unconfirmedPromptsRef: ref(new Map()), queuedMessages: { steering: [], followUp: [] },
    pendingPromptRef: ref(null), loadedHistoryRef: ref({ messages: [], entryIds: [] }), historyBranchRef: ref(0), promptRunGateRef: ref(new PromptRunGate()), dispatchPromptRun,
    isNew: true, newSessionCwd: "/project", newSessionModel: null, session: null,
    sessionIdRef, ensuringNewSessionRef: ref(null), sessionHookMountedRef,
    ensureNewSession: async () => { calls.push(["create"]); sessionIdRef.current = "s1"; return "s1"; },
    setPendingModel: noop, setThinkingLevel: noop,
    ensureEventsConnected: (sid) => { calls.push(["connect", sid]); return waiter.promise; },
    sendAgentCommand: async (sid, command) => { calls.push([command.type, sid]); return {}; },
    promoteNewSession: () => calls.push(["promote"]), addNotice: (notice) => calls.push(["notice", notice.message]),
    waitForPromptSettlement: noop, reconcileAgentState: noop, closeEvents: noop, isPromptRejectedError: () => false,
    missingCwdFromBody: () => null, setPromptMissingCwd: noop,
    newSessionModelOverrideRef: ref(null), contextUsageRequestIdRef: ref(0), thinkingLevelOverrideRef: ref(null),
    toolPreset: "default", getToolNamesForPreset: () => undefined, sessionToolsPinnedRef: ref(false),
    warmCwdRef: ref("/project"), visiblePaneRef: ref(visible),
    eventConnectionRef: ref({ ensureConnected: async (sid) => { calls.push(["create-connect", sid]); } }),
    handleEventStreamError: noop, applyContextUsage: noop, setNewSessionDefaultModel: noop,
    invalidateModelsClientCache: noop,
    fetch: async () => { calls.push(["create"]); return creating.promise; },
  };
  if (creation) bindings.ensureNewSession = callback("ensureNewSession", bindings);
  const handleSend = callback("handleSend", bindings);
  return {
    calls,
    send: () => handleSend("first message"),
    unmount: () => {
      sessionHookMountedRef.current = false;
      if (calls.some(([type]) => type === "connect")) waiter.reject(Object.assign(new Error("closed"), { status: "closed" }));
    },
    finishCreation: () => creating.resolve({ ok: true, json: async () => ({ sessionId: "s1" }) }),
    finishConnection: () => waiter.resolve(),
    fail: (message) => waiter.reject(new Error(message)),
  };
}

test("unmounting during session creation does not reconnect SSE but still sends the first prompt", async () => {
  const state = sendHarness({ mounted: true, creation: true });
  const sending = state.send();
  await settle();
  assert.deepEqual(state.calls, [["create"]]);
  state.unmount();
  state.finishCreation();
  await sending;
  assert.deepEqual(state.calls, [["create"], ["prompt", "s1"], ["promote"]]);
});

test("visible mounted composers still connect after creation; hidden composers do not auto-connect", async () => {
  for (const visible of [true, false]) {
    const state = sendHarness({ mounted: true, creation: true, visible });
    const sending = state.send();
    await settle();
    state.finishCreation();
    state.finishConnection();
    await sending;
    assert.equal(state.calls.some(([type]) => type === "create-connect"), visible);
    assert.deepEqual(state.calls.filter(([type]) => type === "prompt"), [["prompt", "s1"]]);
  }
});

test("a first prompt is posted without waiting for the stream once the composer has unmounted", async () => {
  const state = sendHarness({ mounted: false });
  await state.send();
  assert.deepEqual(state.calls.map(([type]) => type), ["create", "prompt", "promote"]);
});

test("unmounting while the stream connects still posts the first prompt", async () => {
  const state = sendHarness({ mounted: true });
  const sending = state.send();
  await settle();
  assert.equal(state.calls[1][0], "connect");
  state.unmount();
  await sending;
  assert.deepEqual(state.calls.filter(([type]) => type === "prompt"), [["prompt", "s1"]]);
  assert.equal(state.calls.some(([type]) => type === "restore"), false);
});

test("a connection error while still mounted surfaces and the prompt is not sent", async () => {
  const state = sendHarness({ mounted: true });
  const sending = state.send();
  await settle();
  state.fail("stream refused");
  await sending;
  assert.equal(state.calls.some(([type]) => type === "prompt"), false);
  assert.deepEqual(state.calls.filter(([type]) => type === "notice"), [["notice", "stream refused"]]);
  assert.equal(state.calls.some(([type]) => type === "restore"), true);
});
}

// === older-page-request.test.mjs ===
{
const path = "./useAgentSession.ts";
const file = ts.createSourceFile(path, await readFile(new URL(path, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function find(root, predicate) {
  if (predicate(root)) return root;
  return ts.forEachChild(root, (child) => find(child, predicate));
}
function evaluate(text, bindings) {
  const js = ts.transpileModule(`return (${text});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(bindings), js)(...Object.values(bindings));
}
// The first argument of `const <name> = useCallback(fn, deps)`.
function callback(name, bindings) {
  const declaration = find(file, (node) => ts.isVariableDeclaration(node) && node.name.getText(file) === name);
  assert.ok(declaration, name);
  return evaluate(declaration.initializer.arguments[0].getText(file), bindings);
}
const cursorReset = find(file, (node) => ts.isCallExpression(node) && node.expression.getText(file) === "useEffect"
  && node.arguments[0].getText(file).includes("olderPageRef.current = null")).arguments[0].getText(file);

function harness() {
  const olderPageRef = { current: null };
  const calls = [];
  const resolvers = [];
  const fetchContextPage = (sid, leafId, before) => {
    calls.push(`${sid}/${leafId}/${before}`);
    const { promise, resolve } = Promise.withResolvers();
    resolvers.push(resolve);
    return promise;
  };
  const isOlderPageRequested = callback("isOlderPageRequested", { olderPageRef });
  const loadContext = callback("loadContext", { fetchContextPage, isOlderPageRequested, olderPageRef });
  return {
    calls, loadContext, isOlderPageRequested,
    land: (index, context) => resolvers[index](context),
    renderCursor: (historyCursor) => evaluate(cursorReset, { olderPageRef, historyCursor })(),
  };
}

test("an older cursor is fetched once until another cursor renders; a failed page can be asked again", async () => {
  const h = harness();
  const page = { oldestEntryId: "C1", hasMore: true, messages: [], entryIds: ["e1"] };
  const first = h.loadContext("s", "leaf", "C0");
  // A stale report before React renders the landed cursor shares the request.
  assert.equal(h.loadContext("s", "leaf", "C0"), first);
  assert.deepEqual(h.calls, ["s/leaf/C0"]);
  assert.equal(h.isOlderPageRequested("s", "leaf", "C0"), true);

  h.land(0, page);
  assert.deepEqual(await first, page);
  assert.equal(h.loadContext("s", "leaf", "C0"), first, "landed but not rendered yet");
  h.renderCursor("C0");
  assert.equal(h.calls.length, 1, "the page is not fetched again while its cursor is still current");
  h.renderCursor("C1");
  assert.equal(h.isOlderPageRequested("s", "leaf", "C0"), false);
  h.loadContext("s", "leaf", "C0");
  assert.equal(h.calls.length, 2, "a cursor a reload brings back can be asked for again");

  const failed = h.loadContext("s", "leaf", "C1");
  h.land(2, undefined);
  assert.equal(await failed, undefined);
  h.loadContext("s", "leaf", "C1");
  assert.equal(h.calls.length, 4, "a failed page is retried");

  h.loadContext("s", "other-leaf", "C1");
  h.loadContext("t", "leaf", "C1");
  assert.equal(h.calls.length, 6, "another session or leaf is a separate request");
});
}

// === retry-banner.test.mjs ===
{
const { toClientAgentEvent } = await jiti.import("@/lib/agent-event-wire.ts");
const source = ts.createSourceFile("hook.ts", await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const clauses = [];
function visit(node) {
  if (ts.isCaseClause(node) && /^("(?:agent_start|agent_end|auto_retry_start|auto_retry_end|summarization_retry_.*|auto_compaction_end|compaction_end)")$/.test(node.expression.getText(source))) clauses.push(node.getText(source));
  ts.forEachChild(node, visit);
}
visit(source);
function setup() {
  let banner;
  const handle = vm.runInNewContext(ts.transpileModule(`(event) => { switch(event.type) { ${clauses.join("\n")} } }`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText, {
    setRetryInfo: (value) => { banner = value; }, setIsCompacting() {}, setCompactError() {}, setCompactResult() {}, readCompactResult() {},
    sessionIdRef: { current: null }, agentRunningRef: { current: true }, sdkAgentActiveRef: { current: true },
    promptRunIdRef: { current: 0 }, rpcPromptPendingRef: { current: false },
    cancelEventStreamGrace() {}, setAgentRunning() {}, setAgentPhase() {}, dispatch() {},
  });
  return { handle, banner: () => banner };
}
test("turn retries still show only during backoff, not during the retried response", () => {
  const h = setup();
  h.handle({ type: "agent_end", willRetry: true });
  h.handle({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "overloaded" });
  assert.deepEqual({ ...h.banner() }, { attempt: 1, maxAttempts: 3, errorMessage: "overloaded" });
  h.handle({ type: "agent_start" });
  assert.equal(h.banner(), null);
  h.handle({ type: "auto_retry_end", success: true, attempt: 1 });
  assert.equal(h.banner(), null);
});

for (const end of ["summarization_retry_attempt_start", "summarization_retry_finished", "compaction_end", "auto_compaction_end"]) {
  test(`summarizer wait crosses the wire and clears on ${end}`, () => {
    const h = setup();
    const event = { type: "summarization_retry_scheduled", attempt: 2, maxAttempts: 3, delayMs: 4000, errorMessage: "503 overloaded" };
    assert.deepEqual(toClientAgentEvent(event), event);
    h.handle(event);
    assert.deepEqual({ ...h.banner() }, { attempt: 2, maxAttempts: 3, errorMessage: "503 overloaded" });
    h.handle({ type: end });
    assert.equal(h.banner(), null);
  });
}
}

// === send-recovery.test.mjs ===
{
const { PromptRunGate, dispatchPromptRun } = await jiti.import("@/lib/prompt-run-control.ts");
const { userMessageKey, userMessageReceiptKey } = await jiti.import("@/lib/prompt-recovery.ts");
const file = ts.createSourceFile("hook.ts", await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
function find(root, predicate) {
  if (predicate(root)) return root;
  return ts.forEachChild(root, (child) => find(child, predicate));
}
function callback(name, bindings) {
  const node = find(file, (n) => ts.isVariableDeclaration(n) && n.name.getText(file) === name);
  assert.ok(node, name);
  const js = ts.transpileModule(`return (${node.initializer.arguments[0].getText(file)});`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  return new Function(...Object.keys(bindings), js)(...Object.values(bindings));
}
const ref = (current) => ({ current });
const noop = () => {};
const images = [{ data: "aW1hZ2U=", mimeType: "image/png", previewUrl: "blob:test" }];
function harness() {
  let messages = [];
  const restored = [], notices = [];
  const bindings = {
    console: { error: noop }, composerDraftKey: "sending-tab", getDraftEditTarget: noop,
    agentRunningRef: ref(false), endedSessionRef: ref(null), bashRunningRef: ref(false), sessionIdRef: ref("session"),
    promptRunIdRef: ref(0), rpcPromptPendingRef: ref(false), sdkAgentActiveRef: ref(false),
    promptRunGateRef: ref(new PromptRunGate()), pendingPromptRef: ref(null),
    unconfirmedPromptsRef: ref(new Map()), queuedMessages: { steering: [], followUp: [] }, setQueuedMessages: noop, loadedHistoryRef: ref({ messages: [], entryIds: [] }), historyBranchRef: ref(0),
    setMessages: (update) => { messages = update(messages); }, localAppendSeqRef: ref(0),
    optimisticUserMessageKeyRef: ref(null), optimisticUserMessageRef: ref(null), pendingScrollToBottomRef: ref(false),
    isNew: false, session: { id: "session" }, sessionHookMountedRef: ref(true),
    cancelEventStreamGrace: noop, setAgentRunning: noop, setAgentPhase: noop, setRetryInfo: noop, dispatch: noop,
    setPromptMissingCwd: noop, missingCwdFromBody: () => null, closeEvents: noop,
    ensureEventsConnected: async () => {}, dispatchPromptRun, userMessageKey, userMessageReceiptKey,
    sendAgentCommand: async () => { throw new TypeError("Failed to fetch"); },
    isPromptRejectedError: () => false, restoreSubmission: (...args) => restored.push(args),
    addNotice: (notice) => notices.push(notice), t: (key) => key,
    waitForPromptSettlement: noop, reconcileAgentState: noop, loadSession: async () => {},
    settleUiStage: noop, flushStreamDeltas: noop, notifyPromptStage: noop, onAgentEnd: noop, scheduleEventStreamClose: noop,
    fetch: async () => ({ ok: true, json: async () => ({ context: { messages: [], entryIds: [] } }) }),
  };
  // The recovery callback is added by the fix; the baseline still exercises the real send/settlement paths.
  if (file.getFullText().includes("const recoverUnconfirmedPrompt =")) bindings.recoverUnconfirmedPrompt = callback("recoverUnconfirmedPrompt", bindings);
  return { bindings, restored, notices, messages: () => messages,
    send: (text = "keep me") => callback("handleSend", bindings)(text, images),
    finish: () => callback("finishPromptWithoutStream", bindings)("session", 1),
    queue: (behavior) => callback("sendStreamingPrompt", bindings)("keep me", behavior, images),
    event: (event) => callback("handleAgentEvent", bindings)(event),
  };
}

test("ambiguous normal send restores text and images only after idle verification, never resends", async () => {
  const h = harness();
  await h.send();
  assert.equal(h.restored.length, 0);
  await h.finish();
  assert.deepEqual(h.restored, [["keep me", images, "sending-tab"]]);
  assert.equal(h.notices.at(-1).type, "warning");
  assert.deepEqual(h.messages(), [], "the unsent optimistic bubble is removed");
});

test("parked acknowledgements remove only the optimistic bubble, not a delivered one", async () => {
  for (const delivered of [false, true]) {
    const h = harness();
    h.bindings.sendAgentCommand = async () => {
      if (delivered) h.bindings.optimisticUserMessageKeyRef.current = null;
      return { queued: true };
    };
    await h.send();
    assert.equal(h.messages().length, delivered ? 1 : 0);
    assert.equal(h.bindings.rpcPromptPendingRef.current, false);
    assert.deepEqual(h.restored, []);
  }
});

test("a parked prompt recalled after a lost POST reply is not returned twice", async () => {
  const h = harness();
  await h.send();
  h.event({ type: "queue_update", steering: ["keep me"], followUp: [] });
  h.event({ type: "prompt_done" });
  await h.finish();
  assert.deepEqual(h.restored, []);
});

test("a queue receipt before a lost POST reply prevents a false restore", async () => {
  const h = harness();
  h.bindings.sendAgentCommand = async () => {
    h.event({ type: "queue_update", steering: ["keep me"], followUp: [] });
    throw new Error("proxy HTML instead of JSON");
  };
  await h.send(); await h.finish();
  assert.deepEqual(h.restored, []);
});

test("another tab starting a run, or replaying an existing queue, does not prove our prompt arrived", async () => {
  for (const event of [{ type: "agent_start" }, { type: "queue_update", steering: ["keep me"], followUp: [] }]) {
    const h = harness();
    h.bindings.queuedMessages = { steering: ["keep me"], followUp: [] };
    await h.send();
    h.event(event);
    await h.finish();
    assert.equal(h.restored.length, 1);
  }
});

test("a late terminal event restarts idle verification after the initial settlement poll expired", async () => {
  const h = harness();
  const polls = [];
  h.bindings.waitForPromptSettlement = (...args) => polls.push(args);
  await h.send();
  h.event({ type: "prompt_done" });
  assert.deepEqual(polls, [["session", 1], ["session", 1]]);
  await h.finish();
  assert.equal(h.restored.length, 1);
});

test("ambiguous steer and follow-up immediately restore to the sending draft", async () => {
  for (const behavior of ["steer", "followUp"]) {
    const h = harness();
    await h.queue(behavior);
    assert.deepEqual(h.restored, [["keep me", images, "sending-tab"]]);
    assert.equal(h.notices.at(-1).type, "warning");
  }
});

test("a new matching persisted user entry proves delivery, an old identical entry does not", async () => {
  for (const landed of [false, true]) {
    const h = harness();
    const message = { role: "user", content: [{ type: "text", text: "keep me" }, { type: "image", data: images[0].data, mimeType: "image/png" }] };
    h.bindings.loadedHistoryRef.current = { messages: [message], entryIds: ["old"] };
    h.bindings.fetch = async () => ({ ok: true, json: async () => ({ context: { messages: landed ? [message, { ...message, content: [{ type: "text", text: "keep me" }, { type: "image", source: { type: "url", url: "/deferred-image" } }] }] : [message], entryIds: landed ? ["old", "new"] : ["old"] } }) });
    // callbacks capture fetch when created, just as a mounted hook does.
    if (h.bindings.recoverUnconfirmedPrompt) h.bindings.recoverUnconfirmedPrompt = callback("recoverUnconfirmedPrompt", h.bindings);
    await h.send();
    await h.finish();
    assert.equal(h.restored.length, landed ? 0 : 1);
  }
});

test("persisting a previous same-text SSE append is not proof of a later send", async () => {
  const h = harness();
  const prior = { role: "user", content: [{ type: "text", text: "keep me" }, { type: "image", data: images[0].data, mimeType: "image/png" }] };
  const anchor = { role: "assistant", content: [] };
  h.bindings.loadedHistoryRef.current = { messages: [anchor, prior], entryIds: ["anchor"] };
  h.bindings.fetch = async () => ({ ok: true, json: async () => ({ context: { messages: [anchor, prior], entryIds: ["anchor", "previous-user"] } }) });
  h.bindings.recoverUnconfirmedPrompt = callback("recoverUnconfirmedPrompt", h.bindings);
  await h.send(); await h.finish();
  assert.equal(h.restored.length, 1);
});

test("failed history read returns a warning, and late finishes cannot alter a newer run", async () => {
  const h = harness();
  h.bindings.fetch = async () => { throw new Error("offline"); };
  if (h.bindings.recoverUnconfirmedPrompt) h.bindings.recoverUnconfirmedPrompt = callback("recoverUnconfirmedPrompt", h.bindings);
  await h.send();
  h.bindings.promptRunIdRef.current = 2;
  await h.finish();
  assert.equal(h.restored.length, 0);
  h.bindings.promptRunIdRef.current = 1;
  await h.finish();
  assert.equal(h.restored.length, 1);
  assert.equal(h.notices.at(-1).type, "warning");
});

test("the run's own user message_end proves delivery even when history later lacks it", async () => {
  const h = harness();
  await h.send();
  h.bindings.agentRunningRef.current = false; // receipt is read before the reducer; skip rendering here
  h.event({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "keep me" }, { type: "image", data: images[0].data, mimeType: "image/png" }] } });
  await h.finish();
  assert.deepEqual(h.restored, []);
});

test("Stop during a POST that then fails still verifies and returns the prompt", async () => {
  const h = harness();
  h.bindings.sendAgentCommand = async () => {
    h.bindings.promptRunGateRef.current.cancel(1); // the user pressed Stop meanwhile
    throw new TypeError("Failed to fetch");
  };
  await h.send();
  assert.equal(h.restored.length, 0, "nothing is returned before the server is idle");
  await h.finish();
  assert.deepEqual(h.restored, [["keep me", images, "sending-tab"]]);
});

test("a late parked ACK after Recall + resend leaves the newer run's state alone", async () => {
  const h = harness();
  h.bindings.sendAgentCommand = async () => {
    // Recall + resend happened while this reply was in flight.
    h.bindings.promptRunIdRef.current = 2;
    h.bindings.rpcPromptPendingRef.current = true;
    h.bindings.optimisticUserMessageKeyRef.current = "newer";
    return { queued: true };
  };
  await h.send();
  assert.equal(h.bindings.rpcPromptPendingRef.current, true);
  assert.equal(h.bindings.optimisticUserMessageKeyRef.current, "newer");
  assert.equal(h.messages().length, 0, "the recalled prompt's own bubble is dropped");
});
}

// === session-active-time.test.mjs ===
{
const text = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");
const source = ts.createSourceFile("hook.ts", text, ts.ScriptTarget.Latest, true);
function callback(name, bindings) {
  let found;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name) found = node.initializer.arguments[0];
    ts.forEachChild(node, visit);
  }
  visit(source);
  const js = ts.transpileModule(`return (${found.getText(source)});`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  return new Function(...Object.keys(bindings), js)(...Object.values(bindings));
}

test("active time merges only the same session, with either live or snapshot leading", () => {
  for (const override of [null, { sessionId: "one" }]) {
    for (const [snapshot, live, expected] of [
      [100, { sessionId: "one", value: 200 }, 200],
      [300, { sessionId: "one", value: 200 }, 300],
      [100, { sessionId: "two", value: 900 }, 100],
      [100, null, 100],
      [undefined, null, undefined],
    ]) {
      const data = { sessionId: "one", totalActiveMs: snapshot, context: { messages: [] } };
      const messages = [{}];
      const mergedSessionStats = callback("mergedSessionStats", {
        hasSessionStatsOverride: Boolean(override),
        data,
        messages,
        mergeSessionStats: () => ({ tokens: { total: 1 } }),
      })();
      const stats = callback("sessionStats", {
        data,
        liveActiveTime: live, sessionStatsOverride: override, contextUsage: null,
        messages, sessionIdRef: { current: "one" }, session: { id: "one" },
        mergedSessionStats,
      })();
      assert.equal(stats.totalActiveMs, expected);
    }
  }
});

test("live timing follows session/run/mount guards and only grows, even without context usage", () => {
  const updates = [];
  const bindings = {
    sessionHookMountedRef: { current: true }, sessionIdRef: { current: "one" },
    promptRunIdRef: { current: 2 }, contextUsageAppliedIdRef: { current: 0 },
    setLiveActiveTime: (value) => updates.push(value), setContextUsage: () => {},
  };
  const apply = callback("applyContextUsage", bindings);
  apply(undefined, "one", 2, 1, 200);
  apply(undefined, "two", 2, 2, 900);
  apply(undefined, "one", 1, 2, 900);
  apply(undefined, "one", 2, 1, 900); // out-of-order request ids are fine: the value merges by max
  apply(undefined, "one", 2, 3, 500); // an older, smaller live value never lowers it
  bindings.sessionHookMountedRef.current = false;
  apply(undefined, "one", 2, 4, 1200);
  const final = updates.reduce((prev, update) => typeof update === "function" ? update(prev) : update, null);
  assert.equal(updates.length, 3);
  assert.deepEqual(final, { sessionId: "one", value: 900 });
  assert.match(text, /applyContextUsage\(state\?\.contextUsage, sid, runId, usageRequestId, state\?\.totalActiveMs\)/);
  assert.ok(text.includes('?systemPrompt=0'));
});
}

// === session-start-dialog.test.mjs ===
{
const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");
const file = ts.createSourceFile("hook.ts", source, ts.ScriptTarget.Latest, true);
function callback(name, scope) {
  function find(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === name) return node.initializer.arguments[0];
    return ts.forEachChild(node, find);
  }
  const js = ts.transpileModule(`return (${find(file).getText(file)});`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  return new Function("scope", `with(scope) { ${js} }`)(scope);
}
const ref = (current) => ({ current });
function fixture() {
  const calls = [];
  const ready = Promise.withResolvers();
  const scope = {
    startupRefreshRef: ref(null), sessionHookMountIdRef: ref(1), sessionHookMountedRef: ref(true),
    sessionIdRef: ref("s"), endedSessionRef: ref(null), modelSelectionVersionRef: ref(0),
    modelSwitchPendingRef: ref(false), modelSelectionAppliedIdRef: ref(0),
    newSessionModelOverrideRef: ref(null), thinkingLevelOverrideRef: ref(null),
    promptRunIdRef: ref(0), contextUsageRequestIdRef: ref(0),
    setExtensionDialogs: (update) => calls.push(["dialogs", update([{ id: "dialog" }])]),
    sendAgentCommand: async (sid, cmd) => {
      calls.push(["command", sid, cmd]);
      if (cmd.type === "get_state") return ready.promise;
      if (cmd.type === "get_commands") return { commands: ["late-command"] };
      return { startupPending: true };
    },
    loadTools: async () => calls.push(["tools"]),
    console: { error: (...args) => calls.push(["error", ...args]) },
  };
  for (const name of ["setSlashCommands", "setSystemPrompt", "setAutoCompactionEnabled", "applyContextUsage",
    "setCurrentModelOverride", "setPendingModel", "setNewSessionDefaultModel", "setNewSessionModel", "setThinkingLevel", "invalidateModelsClientCache"]) {
    scope[name] = (...args) => calls.push([name, ...args]);
  }
  scope.refreshStartupState = callback("refreshStartupState", scope);
  return { scope, calls, ready, respond: callback("respondToExtensionUi", scope) };
}
const finalState = { model: { provider: "late", id: "model" }, thinkingLevel: "high", systemPrompt: "after dialogs", autoCompactionEnabled: true };
const tick = () => new Promise(setImmediate);

test("answering startup UI removes the dialog immediately and coalesces a full-ready refresh through subsequent dialogs", async () => {
  const f = fixture();
  await f.respond({ id: "dialog" }, { confirmed: true });
  assert.deepEqual(f.calls[0], ["dialogs", []]);
  const read = f.calls.find(([type, , cmd]) => type === "command" && cmd.type === "get_state");
  assert.equal(read[2].waitUntilReady, true);
  assert.ok(!f.calls.some(([type]) => type === "setThinkingLevel"));
  await f.respond({ id: "second" }, { confirmed: true });
  assert.equal(f.calls.filter(([type, , cmd]) => type === "command" && cmd.type === "get_state").length, 1);
  f.ready.resolve(finalState);
  await tick();
  assert.deepEqual(f.calls.find(([type]) => type === "setCurrentModelOverride"), ["setCurrentModelOverride", { provider: "late", modelId: "model" }]);
  assert.ok(f.calls.some(([type, value]) => type === "setThinkingLevel" && value === "high"));
  assert.ok(f.calls.some(([type, value]) => type === "setSystemPrompt" && value === "after dialogs"));
  assert.deepEqual(f.calls.find(([type]) => type === "setSlashCommands"), ["setSlashCommands", ["late-command"]]);
  assert.ok(f.calls.some(([type]) => type === "tools"));
  assert.equal(f.scope.startupRefreshRef.current, null);
});

for (const changed of ["session", "mount", "selection"]) {
  test(`late startup refresh cannot overwrite a newer ${changed}`, async () => {
    const f = fixture();
    const reading = f.scope.refreshStartupState("s");
    if (changed === "session") f.scope.sessionIdRef.current = "other";
    if (changed === "mount") f.scope.sessionHookMountIdRef.current++;
    if (changed === "selection") f.scope.modelSelectionVersionRef.current++;
    f.ready.resolve(finalState);
    await reading;
    assert.ok(!f.calls.some(([type]) => type === "setCurrentModelOverride" || type === "setThinkingLevel"));
  });
}

test("ordinary extension UI answers do not trigger startup refreshes", async () => {
  const f = fixture();
  f.scope.sendAgentCommand = async () => ({ startupPending: false });
  f.scope.refreshStartupState = () => assert.fail("not startup UI");
  await f.respond({ id: "dialog" }, { cancelled: true });
});

test("startup custom input also refreshes final state without blocking further keystrokes", async () => {
  const f = fixture();
  await callback("sendExtensionCustomInput", f.scope)({ id: "custom" }, "\r");
  assert.ok(f.calls.some(([type, , cmd]) => type === "command" && cmd.type === "get_state" && cmd.waitUntilReady));
  f.ready.resolve(finalState);
  await tick();
});
}

// === bash-command.test.mjs ===
{
const { dispatchBashRun } = await jiti.import("@/lib/prompt-run-control.ts");
const { AgentCommandError, EXTENSION_REPORTED_CODE } = await jiti.import("@/lib/agent-client.ts");
const file = ts.createSourceFile("hook.ts", await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
function find(root, name) {
  if (ts.isVariableDeclaration(root) && root.name.getText(file) === name) return root;
  return ts.forEachChild(root, (child) => find(child, name));
}
function callback(name, bindings) {
  const node = find(file, name);
  const js = ts.transpileModule(`return (${node.initializer.arguments[0].getText(file)});`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  return new Function(...Object.keys(bindings), js)(...Object.values(bindings));
}
const noop = () => {};
function setup() {
  const ready = Promise.withResolvers();
  const calls = [], restored = [], notices = [];
  const bindings = {
    agentRunningRef: { current: false }, bashRunningRef: { current: false }, bashAbortRequestedRef: { current: false },
    bashRunRef: { current: { id: null, settled: true } }, bashRecoveryIdRef: { current: 0 },
    endedSessionRef: { current: false }, idleMessageReadRef: { current: { dirty: false } }, refreshIdleMessages: noop,
    localAppendSeqRef: { current: 0 },
    sessionIdRef: { current: null }, session: null, ensureNewSession: async () => "new-session",
    ensureEventsConnected: async (sid) => { calls.push(["connect", sid]); await ready.promise; },
    sendAgentCommand: async (sid, command) => calls.push(["send", sid, command]),
    loadSession: async (sid) => calls.push(["load", sid]), promoteNewSession: noop,
    setPendingBash: noop, setBashRunning: noop, dispatchBashRun,
    restoreSubmission: (...args) => restored.push(args), composerDraftKey: "original-draft",
    addNotice: (notice) => notices.push(notice), t: (key) => key, console: { error: noop }, AgentCommandError, EXTENSION_REPORTED_CODE,
  };
  return { bindings, ready, calls, restored, notices, run: () => callback("executeBash", bindings)("pwd", false) };
}

test("busy ! input is explicitly refused with a notice and kept in the original draft", async () => {
  for (const flag of ["agentRunningRef", "bashRunningRef"]) {
    const h = setup();
    h.bindings[flag].current = true;
    await callback("handleSend", h.bindings)("!!pwd");
    assert.deepEqual(h.calls, []);
    assert.deepEqual(h.restored, [["!!pwd", undefined, "original-draft"]]);
    assert.deepEqual(h.notices, [{ type: "warning", message: "chat.bashBusy" }]);
  }
});

test("snapshots replace output and an old identical command's late snapshot is ignored", () => {
  let pending = { id: "current", command: "pwd", startedAt: 1, excludeFromContext: false };
  const handle = callback("handleAgentEvent", {
    flushStreamDeltas: noop, unconfirmedPromptsRef: { current: new Map() }, promptRunIdRef: { current: 0 }, endedSessionRef: { current: false },
    bashRunningRef: { current: true }, bashRunRef: { current: { id: "current", settled: false } }, sessionIdRef: { current: "observed" },
    setPendingBash: (update) => { pending = update(pending); }, stripAnsi: (text) => text,
  });
  handle({ type: "bash_output", id: "current", command: "pwd", startedAt: 2, output: "first" });
  handle({ type: "bash_output", id: "current", command: "pwd", startedAt: 2, output: "second" });
  assert.equal(pending.liveOutput, "second");
  assert.equal(pending.startedAt, 1);
  handle({ type: "bash_output", id: "old", command: "pwd", startedAt: 0, output: "old" });
  assert.equal(pending.liveOutput, "second");
});

test("an idle observer adopts another browser's snapshots and replaces its pending card with persisted history", async () => {
  const delayed = [], history = [];
  let pending = null, running = false, reads = 0, loads = 0, idleRefreshes = 0, serverRunning = true;
  const bindings = {
    sessionIdRef: { current: "observed" }, endedSessionRef: { current: null }, localAppendSeqRef: { current: 0 },
    bashRunningRef: { current: false }, bashRecoveryIdRef: { current: 0 },
    bashRunRef: { current: { id: null, settled: true } },
    idleMessageReadRef: { current: { sid: "observed", dirty: false } },
    refreshIdleMessages: () => { idleRefreshes++; bindings.idleMessageReadRef.current.dirty = false; },
    flushStreamDeltas: noop, unconfirmedPromptsRef: { current: new Map() }, promptRunIdRef: { current: 0 },
    setBashRunning: (value) => { running = value; },
    setPendingBash: (value) => { pending = typeof value === "function" ? value(pending) : value; },
    stripAnsi: (text) => text, BASH_STATE_RECONCILE_MS: 1000,
    delay: () => new Promise((resolve) => delayed.push(resolve)),
    fetch: async () => { reads++; return { ok: true, json: async () => ({ state: { isBashRunning: serverRunning } }) }; },
    loadSession: async () => { loads++; history.splice(0, history.length, { role: "bashExecution", command: "pwd", output: "persisted output" }); },
  };
  bindings.waitForBashSettlement = callback("waitForBashSettlement", bindings);
  bindings.resumeBash = callback("resumeBash", bindings);
  const handle = callback("handleAgentEvent", bindings);
  const snapshot = { type: "bash_output", id: "other-browser", command: "pwd", startedAt: 10, output: "first" };
  const poll = async () => { assert.ok(delayed.length); delayed.shift()(); await new Promise((resolve) => setImmediate(resolve)); };

  for (const invalid of [{ ...snapshot, id: 1 }, { ...snapshot, output: null }, { ...snapshot, startedAt: "10" }, { ...snapshot, startedAt: NaN }]) handle(invalid);
  assert.equal(running, false);
  handle(snapshot);
  assert.equal(running, true, "a snapshot starts observation even without a local send or remount");
  assert.equal(pending.liveOutput, "first");
  handle({ ...snapshot, output: "second" });
  handle({ ...snapshot, id: "old", output: "wrong command" });
  assert.equal(pending.liveOutput, "second");
  assert.equal(delayed.length, 1, "chunks do not restart the settlement poll");
  await poll();
  assert.equal(reads, 1);
  assert.equal(loads, 0);
  assert.equal(running, true);
  serverRunning = false;
  bindings.idleMessageReadRef.current.dirty = true;
  await poll();
  assert.equal(running, false);
  assert.equal(bindings.bashRunningRef.current, false);
  assert.equal(pending, null);
  assert.deepEqual(history, [{ role: "bashExecution", command: "pwd", output: "persisted output" }]);
  assert.equal(loads, 1);
  assert.equal(idleRefreshes, 1, "idle extension messages deferred during bash are resumed");
  handle({ ...snapshot, output: "late output" });
  assert.equal(pending, null, "late snapshots must not resurrect a settled command");
  assert.equal(delayed.length, 0);
  handle({ ...snapshot, id: "next-command", startedAt: 20, output: "new output" });
  assert.equal(running, true);
  assert.equal(pending.id, "next-command");
  await poll();
  assert.equal(running, false);
  assert.equal(pending, null);
});

for (const oldWait of ["sleeping", "status", "history"]) {
  test(`an observer follows B without seeing idle after A, fencing A's ${oldWait} wait`, async () => {
    const delayed = [], persisted = [], history = [];
    const stale = Promise.withResolvers();
    let pending = null, running = false, serverRunning = true, reads = 0, loads = 0;
    const bindings = {
      sessionIdRef: { current: "observed" }, endedSessionRef: { current: null }, localAppendSeqRef: { current: 0 },
      bashRunningRef: { current: false }, bashRecoveryIdRef: { current: 0 }, bashRunRef: { current: { id: null, settled: true } },
      idleMessageReadRef: { current: { dirty: false } }, refreshIdleMessages: noop,
      flushStreamDeltas: noop, unconfirmedPromptsRef: { current: new Map() }, promptRunIdRef: { current: 0 },
      setBashRunning: (value) => { running = value; },
      setPendingBash: (value) => { pending = typeof value === "function" ? value(pending) : value; },
      stripAnsi: (text) => text, BASH_STATE_RECONCILE_MS: 1000,
      delay: () => new Promise((resolve) => delayed.push(resolve)),
      fetch: async () => {
        const isBashRunning = serverRunning;
        if (++reads === 1 && oldWait === "status") await stale.promise;
        return { ok: true, json: async () => ({ state: { isBashRunning } }) };
      },
      loadSession: async () => {
        const snapshot = [...persisted];
        if (++loads === 1 && oldWait === "history") await stale.promise;
        history.splice(0, history.length, ...snapshot);
      },
    };
    bindings.waitForBashSettlement = callback("waitForBashSettlement", bindings);
    bindings.resumeBash = callback("resumeBash", bindings);
    const handle = callback("handleAgentEvent", bindings);
    const tick = () => new Promise((resolve) => setImmediate(resolve));
    const poll = async () => { assert.ok(delayed.length); delayed.shift()(); await tick(); };
    const snapshot = (id, startedAt, output) => ({ type: "bash_output", id, command: "same command", startedAt, output });

    handle(snapshot("A", 100, "A live"));
    persisted.push({ role: "bashExecution", output: "A result" });
    if (oldWait !== "sleeping") {
      serverRunning = false;
      await poll();
    }
    serverRunning = true; // A's idle interval is over before the observer can settle it.
    const oldGeneration = bindings.bashRecoveryIdRef.current;
    handle(snapshot("B", 200, "B live"));
    assert.equal(pending.id, "B");
    assert.equal(pending.liveOutput, "B live");
    assert.equal(pending.startedAt, 200, "B has its own card identity, not A's start time");
    assert.ok(bindings.bashRecoveryIdRef.current > oldGeneration);
    if (oldWait === "sleeping") await poll();
    else { stale.resolve(); await tick(); }
    assert.equal(pending.id, "B", "A's late status/read must not clear B");
    assert.equal(running, true);
    assert.deepEqual(history, persisted, "A's result is shown through persisted history while B runs");
    handle(snapshot("A", 100, "late A"));
    handle(snapshot("B", 200, "B later"));
    assert.equal(pending.liveOutput, "B later");
    assert.equal(delayed.length, 1, "only B's settlement loop remains active");
    await poll(); // Still busy, but now it is B, not A.
    assert.equal(pending.id, "B");
    persisted.push({ role: "bashExecution", output: "B result" });
    serverRunning = false;
    await poll();
    assert.equal(pending, null);
    assert.equal(running, false);
    assert.deepEqual(history, persisted);
    handle(snapshot("A", 100, "very late A"));
    handle(snapshot("B", 200, "late B"));
    assert.equal(pending, null, "neither finished command can be resurrected");
  });
}

test("a local A response cannot settle or clear a newer observed B", async () => {
  const h = setup();
  const response = Promise.withResolvers();
  let pending = null, running = false;
  Object.assign(h.bindings, {
    sessionIdRef: { current: "new-session" },
    sendAgentCommand: async () => response.promise,
    setPendingBash: (value) => { pending = typeof value === "function" ? value(pending) : value; },
    setBashRunning: (value) => { running = value; },
    flushStreamDeltas: noop, unconfirmedPromptsRef: { current: new Map() }, promptRunIdRef: { current: 0 }, stripAnsi: (text) => text,
    waitForBashSettlement: () => { h.bindings.bashRecoveryIdRef.current++; },
  });
  h.ready.resolve();
  const sending = h.run();
  await new Promise((resolve) => setImmediate(resolve));
  const handle = callback("handleAgentEvent", h.bindings);
  const id = h.bindings.bashRunRef.current.id;
  handle({ type: "bash_output", id, command: "pwd", startedAt: 100, output: "A" });
  handle({ type: "bash_output", id: "B", command: "pwd", startedAt: 200, output: "B" });
  assert.equal(pending.id, "B");
  response.resolve();
  await sending;
  assert.equal(pending.id, "B");
  assert.equal(running, true);
  assert.equal(h.bindings.bashRunRef.current.settled, false);
});

test("a first ! command waits for SSE, and Stop during connection restores without sending", async () => {
  for (const stop of [false, true]) {
    const h = setup();
    const running = h.run();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(h.calls, [["connect", "new-session"]]);
    h.bindings.bashAbortRequestedRef.current = stop;
    h.ready.resolve();
    await running;
    assert.equal(h.calls.some((call) => call[0] === "send"), !stop);
    assert.deepEqual(h.restored, stop ? [["!pwd", undefined, "original-draft"]] : []);
  }
});

test("an SSE failure refuses the command rather than stranding an extension dialog", async () => {
  const h = setup();
  const running = h.run();
  h.ready.reject(new Error("connection failed"));
  await running;
  assert.equal(h.calls.some((call) => call[0] === "send"), false);
  assert.equal(h.notices.length, 1);
  assert.deepEqual(h.restored, [["!pwd", undefined, "original-draft"]]);
});

test("a handler error already reported by the runner only restores the draft", async () => {
  const h = setup();
  h.ready.resolve();
  h.bindings.sendAgentCommand = async () => { throw new AgentCommandError("hook failed", 500, EXTENSION_REPORTED_CODE); };
  await h.run();
  assert.deepEqual(h.notices, []);
  assert.deepEqual(h.restored, [["!pwd", undefined, "original-draft"]]);
});
}

// === client-runtime.test.mjs ===
{
const { applyToolClockEvent, endedToolClocks } = await jiti.import("@/lib/tool-clock.ts");
const { toolPresentation } = await jiti.import("@/lib/tool-names.ts");

const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");
const between = (start, end) => source.slice(source.indexOf(start), source.indexOf(end));
function evaluate(code, bindings, result = "") {
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(bindings), `${js}\n${result}`)(...Object.values(bindings));
}
const noop = () => {};
const ref = (current) => ({ current });
const useCallback = (fn) => fn;

function uiHarness() {
  let dialogs = [];
  let panels = [];
  let clocks = new Map();
  const bindings = {
    useCallback, t: (key) => key, isBlockingExtensionUiRequest: () => false, addNotice: noop,
    onAttentionNeeded: noop, opts: {},
    setExtensionDialogs: (update) => { dialogs = update(dialogs); },
    setExtensionCustomUis: (update) => { panels = update(panels); },
    sessionIdRef: ref("session"), loadSession: noop, dispatch: noop,
    cancelEventStreamGrace: noop, sdkAgentActiveRef: ref(false), rpcPromptPendingRef: ref(false),
    agentRunningRef: ref(false), setAgentRunning: noop, setAgentPhase: noop, setRetryInfo: noop, handshakePhase: noop,
    promptRunIdRef: ref(0),
    setToolClocks: (update) => { clocks = typeof update === "function" ? update(clocks) : update; },
    applyToolClockEvent, endedToolClocks, toolPresentation, setActiveToolResults: noop, onToolEnd: noop,
    pendingToolProgressRef: ref(new Map()),
  };
  const request = evaluate(between("  const handleExtensionUiRequest", "  const flushStreamDeltas"), bindings, "return handleExtensionUiRequest;");
  const event = (event) => evaluate(`switch (event.type) { ${between('      case "connected":', '      case "agent_start":')} ${between('      case "tool_execution_start":', '      case "queue_update":')} ${between('      case "extension_ui_closed":', '\n    }\n  }, [addNotice, opts.chatInputRef, applyContextUsage')} }`, { ...bindings, event });
  return { request, event, bindings, dialogs: () => dialogs, panels: () => panels, clocks: () => clocks };
}

test("tool events freeze SDK durations until results arrive and reconnect replays only running clocks", (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const ui = uiHarness();
  ui.event({ type: "tool_execution_start", toolCallId: "first", toolName: "bash" });
  now = 6000;
  ui.event({ type: "tool_execution_start", toolCallId: "second", toolName: "read" });
  ui.event({ type: "tool_execution_end", toolCallId: "second", toolName: "read", durationMs: 1200 });
  assert.deepEqual([...ui.clocks()], [["first", { startedAt: 1000 }], ["second", { durationMs: 1200 }]]);
  ui.event({ type: "connected", isStreaming: true });
  assert.deepEqual([...ui.clocks()], [["second", { durationMs: 1200 }]]);
  now = 50000;
  ui.event({ type: "tool_execution_start", toolCallId: "first", toolName: "bash", elapsedMs: 37400 });
  assert.deepEqual(ui.clocks().get("first"), { startedAt: 12600 });
});

test("custom panels queue by id, update in place, and closing any id removes only that request", () => {
  const ui = uiHarness();
  const first = { method: "custom", id: "a", lines: ["first"] };
  const second = { method: "custom", id: "b", lines: ["second"] };
  ui.request(first);
  ui.request(second);
  const update = { ...second, lines: ["updated"] };
  ui.request(update);
  assert.deepEqual(ui.panels(), [first, update]);
  ui.request({ ...second, closed: true });
  assert.deepEqual(ui.panels(), [first]);
  ui.event({ type: "extension_ui_closed", id: "a" });
  assert.deepEqual(ui.panels(), []);
});

test("reconnect drops closed requests but retains live dialog objects and FIFO order on replay", () => {
  const ui = uiHarness();
  const stale = { method: "input", id: "stale" };
  const live = { method: "input", id: "live", prefill: "original" };
  ui.request(stale);
  ui.request(live);
  ui.request({ method: "custom", id: "stale-panel" });
  ui.request({ method: "custom", id: "live-panel" });
  ui.event({ type: "connected", isStreaming: false, pendingExtensionUiIds: ["live", "live-panel"] });
  assert.equal(ui.dialogs()[0], live);
  ui.request({ ...live, prefill: "must not reset input" });
  assert.equal(ui.dialogs()[0], live);
  assert.equal(ui.dialogs().length, 1);
  assert.deepEqual(ui.panels().map((panel) => panel.id), ["live-panel"]);
  ui.event({ type: "connected", isStreaming: false }); // Older server: leave live requests alone.
  assert.equal(ui.dialogs()[0], live);
  ui.event({ type: "connected", isStreaming: false, pendingExtensionUiIds: [] });
  assert.deepEqual(ui.dialogs(), []);
  assert.deepEqual(ui.panels(), []);
});

test("both navigation callers block busy sessions and only switch after successful navigation", async () => {
  const calls = [];
  let result = {};
  const bindings = {
    useCallback, endedSessionRef: ref(null), bashRunningRef: ref(false), agentRunningRef: ref(false), sessionRunningRef: ref(false),
    isCompacting: false, navigationPendingRef: ref(false), idleMessageReadRef: ref({ dirty: false }), refreshIdleMessages: noop, historyBranchRef: ref(0), handleNavigateRef: ref(null), sessionIdRef: ref("session"), sessionHookMountedRef: ref(true),
    sendAgentCommand: async () => { calls.push("navigate"); if (result instanceof Error) throw result; return result; },
    setActiveLeafId: (id) => calls.push(["leaf", id]), loadContext: async () => { calls.push("context"); return {}; },
    addNotice: () => calls.push("error"),
  };
  const code = between("  const handleLeafChange", "  const handleModelChange");
  const make = () => evaluate(code, bindings, "return [handleLeafChange, handleNavigate];");
  for (const flag of ["bashRunningRef", "agentRunningRef", "sessionRunningRef", "isCompacting"]) {
    if (flag === "isCompacting") bindings[flag] = true;
    else bindings[flag].current = true;
    for (const navigate of make()) assert.equal(await navigate("leaf"), false);
    assert.deepEqual(calls, []);
    assert.equal(bindings.historyBranchRef.current, 0);
    if (flag === "isCompacting") bindings[flag] = false;
    else bindings[flag].current = false;
  }
  const [navigate, alias] = make();
  assert.equal(navigate, alias);
  for (const outcome of [new Error("server refused"), { cancelled: true }, { aborted: true }]) {
    result = outcome;
    assert.equal(await navigate("leaf"), false);
    assert.ok(!calls.includes("context"));
    assert.ok(!calls.some(Array.isArray));
    calls.length = 0;
  }
  result = {};
  const branch = bindings.historyBranchRef.current;
  assert.equal(await navigate("leaf"), true);
  assert.equal(bindings.historyBranchRef.current, branch + 1);
  assert.deepEqual(calls, ["navigate", ["leaf", "leaf"], "context"]);
  for (const stale of ["session", "unmount", "no-context", "no-session", "concurrent"]) {
    calls.length = 0;
    bindings.sessionIdRef.current = stale === "no-session" ? null : "session";
    bindings.sessionHookMountedRef.current = stale !== "unmount";
    bindings.navigationPendingRef.current = stale === "concurrent";
    bindings.sendAgentCommand = async () => {
      calls.push("navigate");
      if (stale === "session") bindings.sessionIdRef.current = "other";
      return {};
    };
    bindings.loadContext = async () => undefined;
    assert.equal(await make()[0]("leaf"), false, stale);
    if (stale !== "no-context") assert.ok(!calls.some(Array.isArray), stale);
  }
});

test("context usage fences applied replies, not failed newer requests, and checks session/run/mount", () => {
  const values = [];
  const bindings = {
    useCallback, sessionHookMountedRef: ref(true), sessionIdRef: ref("session"), promptRunIdRef: ref(1),
    contextUsageAppliedIdRef: ref(0), keepContextUsage: (_prev, next) => next,
    setContextUsage: (update) => values.push(update(null)),
  };
  const apply = evaluate(between("  const applyContextUsage", "  const loadSession"), bindings, "return applyContextUsage;");
  apply(undefined, "session", 1, 2); // Newer non-usage/failed reply must not fence a good older one.
  apply({ tokens: 10 }, "session", 1, 1);
  apply({ tokens: 30 }, "session", 1, 3);
  apply({ tokens: 20 }, "session", 1, 2);
  apply({ tokens: 40 }, "other-session", 1, 4);
  apply({ tokens: 50 }, "session", 0, 5);
  bindings.sessionHookMountedRef.current = false;
  apply({ tokens: 60 }, "session", 1, 6);
  bindings.sessionHookMountedRef.current = true;
  bindings.contextUsageAppliedIdRef.current = 6; // mount invalidates all earlier reads
  apply({ tokens: 60 }, "session", 1, 6);
  assert.deepEqual(values, [{ tokens: 10 }, { tokens: 30 }]);
  assert.match(source, /contextUsageAppliedIdRef\.current = \+\+contextUsageRequestIdRef\.current/);
  const messageEnd = between('      case "message_end":', '      case "tool_execution_start":');
  assert.doesNotMatch(messageEnd, /fetch\(/, "assistant usage must not add GET requests");
});

test("SSE run starts fence external runs without changing the local prompt's run id", () => {
  const ui = uiHarness();
  const code = `switch ("agent_start") { ${between('      case "agent_start":', '      case "agent_end":')} }`;
  ui.bindings.rpcPromptPendingRef.current = true;
  evaluate(code, ui.bindings);
  assert.equal(ui.bindings.promptRunIdRef.current, 0);
  ui.bindings.rpcPromptPendingRef.current = false;
  evaluate(code, ui.bindings);
  assert.equal(ui.bindings.promptRunIdRef.current, 1);
  ui.bindings.sdkAgentActiveRef.current = false;
  ui.event({ type: "connected", isStreaming: true });
  assert.equal(ui.bindings.promptRunIdRef.current, 2);
  ui.event({ type: "connected", isStreaming: true });
  assert.equal(ui.bindings.promptRunIdRef.current, 2, "reconnect to the same active run is not a new run");
});

for (const outcome of ["busy", "idle", "run", "session", "unmount", "remount", "http", "network"]) {
  test(`reconcile uses lightweight status and refreshes the prompt only after settling: ${outcome}`, async () => {
    const urls = [];
    const prompts = [];
    let settled = 0;
    const bindings = {
      useCallback, agentRunningRef: ref(true), sessionIdRef: ref("session"), promptRunIdRef: ref(1),
      contextUsageRequestIdRef: ref(0), sessionHookMountIdRef: ref(1), sessionHookMountedRef: ref(true),
      setIsCompacting: noop, setQueuedMessages: noop, normalizeQueuedMessages: noop,
      setAutoCompactionEnabled: noop, applyContextUsage: noop,
      setSystemPrompt: (prompt) => prompts.push(prompt),
      finishPromptWithoutStream: async () => { settled++; bindings.agentRunningRef.current = false; },
      fetch: async (url) => {
        urls.push(url);
        if (urls.length === 1) return { ok: true, json: async () => ({ running: true, state: { isStreaming: outcome === "busy" } }) };
        assert.equal(settled, 1, "full prompt reads must not delay UI settlement");
        if (outcome === "run") bindings.promptRunIdRef.current++;
        if (outcome === "session") bindings.sessionIdRef.current = "other";
        if (outcome === "unmount") bindings.sessionHookMountedRef.current = false;
        if (outcome === "remount") bindings.sessionHookMountIdRef.current++;
        if (outcome === "network") throw new Error("offline");
        return { ok: outcome !== "http", json: async () => ({ state: { systemPrompt: "fresh prompt" } }) };
      },
    };
    const reconcile = evaluate(between("  const reconcileAgentState", "  // Recovery net"), bindings, "return reconcileAgentState;");
    await reconcile("session");
    assert.deepEqual(urls, outcome === "busy"
      ? ["/api/agent/session?systemPrompt=0"]
      : ["/api/agent/session?systemPrompt=0", "/api/agent/session"]);
    assert.deepEqual(prompts, outcome === "idle" ? ["fresh prompt"] : []);
    assert.equal(settled, outcome === "busy" ? 0 : 1);
  });
}

test("agent_end ignores late state reads across run/session/unmount/remount boundaries", async () => {
  const code = between('      case "agent_end":', '      case "agent_settled":');
  for (const stale of ["run", "session", "unmount", "remount", "http"]) {
    let finish;
    const writes = [];
    const bindings = {
      agentRunningRef: ref(true), setAgentPhase: noop, setRetryInfo: noop, dispatch: noop,
      sessionIdRef: ref("session"), promptRunIdRef: ref(1), contextUsageRequestIdRef: ref(0),
      sessionHookMountIdRef: ref(1), sessionHookMountedRef: ref(true), loadSession: noop,
      fetch: () => new Promise((resolve) => { finish = resolve; }),
      applyContextUsage: () => writes.push("usage"), setSystemPrompt: () => writes.push("prompt"),
      setQueuedMessages: () => writes.push("queue"), normalizeQueuedMessages: noop,
    };
    evaluate(`switch ("agent_end") { ${code} }`, bindings);
    if (stale === "run") bindings.promptRunIdRef.current++;
    if (stale === "session") bindings.sessionIdRef.current = "other";
    if (stale === "unmount") bindings.sessionHookMountedRef.current = false;
    if (stale === "remount") bindings.sessionHookMountIdRef.current++;
    finish({ ok: stale !== "http", json: async () => ({ state: { contextUsage: {}, systemPrompt: "old" } }) });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(writes, [], stale);
  }
});

function eventStreamGraceHarness(t, loadSession = noop) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const bindings = {
    useCallback, sessionHookMountedRef: ref(true), visiblePaneRef: ref(false), sessionIdRef: ref("session"),
    eventStreamGraceTimerRef: ref(null), eventStreamGraceGenerationRef: ref(0), eventStreamGraceActiveRef: ref(false),
    sdkAgentActiveRef: ref(false), rpcPromptPendingRef: ref(false), agentRunningRef: ref(false),
    setAgentRunning: noop, setAgentPhase: noop, setIsCompacting: noop,
    toolProgressFrameRef: ref(null), pendingToolProgressRef: ref(new Map()),
    streamDeltaFrameRef: ref(null), pendingStreamDeltasRef: ref([]), bashRecoveryIdRef: ref(0),
    promptRunIdRef: ref(1), optimisticUserMessageKeyRef: ref(null),
    recoverUnconfirmedPrompt: noop, loadSession, settleUiStage: noop, notifyPromptStage: noop, onAgentEnd: noop,
    EVENT_STREAM_IDLE_GRACE_MS: 30_000, PROMPT_SETTLE_POLL_MS: 600,
    setTimeout: t.mock.fn(setTimeout), clearTimeout,
    fetch: t.mock.fn(async () => { throw new Error("offline"); }), closeEvents: t.mock.fn(),
  };
  bindings.cancelEventStreamGrace = evaluate(between("  const cancelEventStreamGrace", "  const closeEvents"), bindings, "return cancelEventStreamGrace;");
  bindings.scheduleEventStreamClose = evaluate(between("  const scheduleEventStreamClose", "  const recoverUnconfirmedPrompt"), bindings, "return scheduleEventStreamClose;");
  const finish = evaluate(between("  const finishPromptWithoutStream", "  const waitForPromptSettlement"), bindings, "return finishPromptWithoutStream;");
  const unmount = evaluate(between("    return () => {\n      sessionHookMountedRef.current = false;", "    // eslint-disable-next-line react-hooks/exhaustive-deps\n  }, []);"), bindings);
  const advance = async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { bindings, finish, unmount, advance };
}

for (const fails of [false, true]) {
  test(`late prompt history ${fails ? "failure" : "success"} after unmount cannot restart grace timers or polling`, async (t) => {
    const history = Promise.withResolvers();
    const enteredHistory = Promise.withResolvers();
    const f = eventStreamGraceHarness(t, () => { enteredHistory.resolve(); return history.promise; });
    const pending = f.finish("session", 1);
    const settled = fails ? assert.rejects(pending, /history failed/) : pending;
    await enteredHistory.promise;
    f.unmount();
    if (fails) history.reject(new Error("history failed"));
    else history.resolve();
    await settled;
    assert.equal(f.bindings.setTimeout.mock.callCount(), 0);
    assert.equal(f.bindings.eventStreamGraceTimerRef.current, null);
    assert.equal(f.bindings.eventStreamGraceActiveRef.current, false);
    await f.advance(30_000);
    await f.advance(600);
    assert.equal(f.bindings.fetch.mock.callCount(), 0);
  });
}

test("mounted grace retries server failures every 600ms, but unmount cancels the retry", async (t) => {
  const f = eventStreamGraceHarness(t);
  f.bindings.scheduleEventStreamClose("session");
  await f.advance(30_000);
  await f.advance(600);
  assert.equal(f.bindings.fetch.mock.callCount(), 2);
  assert.deepEqual(f.bindings.setTimeout.mock.calls.map(({ arguments: args }) => args[1]), [30_000, 600, 600]);
  f.unmount();
  await f.advance(30_000);
  assert.equal(f.bindings.fetch.mock.callCount(), 2);
  assert.equal(f.bindings.setTimeout.mock.callCount(), 3);
  assert.equal(f.bindings.eventStreamGraceTimerRef.current, null);
});

for (const outcome of ["network", "http", "compacting", "children", "idle", "streaming"]) {
  test(`in-flight grace ${outcome} response after unmount cannot retry or revive the stream`, async (t) => {
    const f = eventStreamGraceHarness(t);
    const response = Promise.withResolvers();
    f.bindings.fetch.mock.mockImplementation(() => response.promise);
    f.bindings.scheduleEventStreamClose("session");
    await f.advance(30_000);
    f.unmount();
    if (outcome === "network") response.reject(new Error("offline"));
    else response.resolve({ ok: outcome !== "http", status: 503, json: async () => ({
      running: outcome !== "idle", state: { isCompacting: outcome === "compacting", subagentsActive: outcome === "children", isStreaming: outcome === "streaming" },
    }) });
    await f.advance(600);
    await f.advance(30_000);
    assert.equal(f.bindings.fetch.mock.callCount(), 1);
    assert.equal(f.bindings.setTimeout.mock.callCount(), 1);
    assert.equal(f.bindings.eventStreamGraceTimerRef.current, null);
    assert.equal(f.bindings.eventStreamGraceActiveRef.current, false);
    assert.equal(f.bindings.agentRunningRef.current, false);
    assert.equal(f.bindings.closeEvents.mock.callCount(), 1, "only cleanup closes the stream");
  });
}

test("a running catch-all tool keeps its title as the live step label", () => {
  const ui = uiHarness();
  let phase = null;
  ui.bindings.setAgentPhase = (update) => { phase = update(phase); };
  ui.event({ type: "tool_execution_start", toolCallId: "a", toolName: "agy_tool", args: { title: "pi agent: review", kind: "other" } });
  ui.event({ type: "tool_execution_start", toolCallId: "b", toolName: "bash", args: { command: "ls" } });
  assert.deepEqual(phase.tools.map((tool) => tool.label), ["pi agent: review", "bash"]);
  // reconnect: the handshake lists the tool without a label, then the start is replayed
  phase = { kind: "running_tools", tools: [{ id: "a", name: "agy_tool" }] };
  ui.event({ type: "tool_execution_start", toolCallId: "a", toolName: "agy_tool", args: { title: "pi agent: review", kind: "other" } });
  assert.deepEqual(phase.tools, [{ id: "a", name: "agy_tool", label: "pi agent: review" }]);
});
}

// === compact-command.test.mjs ===
{
const { recalledQueuedPrompts } = await jiti.import("@/lib/queued-messages.ts");
const { mergeRecalledPromptTexts } = await jiti.import("@/lib/draft-store.ts");
const file = ts.createSourceFile("hook.ts", await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
function find(root, predicate) {
  if (predicate(root)) return root;
  return ts.forEachChild(root, (child) => find(child, predicate));
}
function callback(name, bindings) {
  const node = find(file, (n) => ts.isVariableDeclaration(n) && n.name.getText(file) === name);
  assert.ok(node, name);
  const js = ts.transpileModule(`return (${node.initializer.arguments[0].getText(file)});`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  return new Function(...Object.keys(bindings), js)(...Object.values(bindings));
}
const noop = () => {};
function setup() {
  const calls = [], notices = [], restored = [], timers = [];
  const request = Promise.withResolvers();
  let compacting = false;
  const bindings = {
    sessionIdRef: { current: "scratch" }, isCompacting: false,
    setIsCompacting: (value) => { compacting = value; },
    setCompactError: (value) => calls.push(["error", value]), setCompactResult: noop,
    sendAgentCommand: async (_sid, command) => { calls.push(command); return request.promise; },
    loadSession: async (...args) => { assert.deepEqual(args, ["scratch"], "background refresh must keep the composer mounted"); calls.push("reload"); }, promoteNewSession: () => calls.push("promote"),
    readCompactResult: (value) => value, composerDraftKey: "sending-draft",
    restoreSubmission: (...args) => restored.push(args), addNotice: (notice) => notices.push(notice),
    setTimeout: (fn) => timers.push(fn),
  };
  bindings.handleCompact = callback("handleCompact", bindings);
  return { bindings, request, calls, notices, restored, timers, compacting: () => compacting };
}

test("/compact detaches the whole request, leaving the composer and Stop usable", async () => {
  const h = setup();
  const command = callback("handleBuiltinSlashCommand", h.bindings);
  const result = await Promise.race([command("/compact keep decisions"), new Promise((_, reject) => setTimeout(() => reject(new Error("blocked by compaction POST")), 100))]);
  assert.deepEqual(result, { handled: true, action: "compact" });
  assert.equal(h.compacting(), true);
  assert.deepEqual(h.calls.find((call) => call?.type === "compact"), { type: "compact", customInstructions: "keep decisions" });
  assert.deepEqual(h.notices, [], "the compact result banner owns feedback, not a premature success notice");
  h.request.resolve({ tokensBefore: 10 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.compacting(), false);
  assert.ok(h.calls.includes("reload"));
  assert.ok(h.calls.includes("promote"));
});

test("detached compact failure restores the original command after its caller clears input", async () => {
  const h = setup();
  const compact = h.bindings.handleCompact({ customInstructions: "keep decisions", restoreCommand: "/compact keep decisions" });
  h.request.reject(new Error("summary failed")); await compact;
  assert.deepEqual(h.restored, []);
  for (const fn of h.timers) fn();
  assert.deepEqual(h.restored, [["/compact keep decisions", undefined, "sending-draft"]]);
  assert.equal(h.compacting(), false);
});

test("Recall and Stop share text/image restoration into the originating draft", () => {
  const h = setup();
  const restore = callback("restoreRecalledQueue", { ...h.bindings, recalledQueuedPrompts, mergeRecalledPromptTexts });
  const image = { data: "aW1hZ2U=", mimeType: "image/png" };
  restore({ steering: [{ text: "first", images: [image] }], followUp: [{ text: "second", images: [] }] });
  assert.deepEqual(h.restored, [["first\n\nsecond", [{ ...image, previewUrl: "" }], "sending-draft"]]);
});
}

const { useAgentSession } = await jitiJsx.import("@/hooks/useAgentSession.ts");
const model = (provider, id) => ({ provider, id, name: id });
const models = (modelList = [], extra = {}) => Response.json({ models: {}, modelList, ...extra });
const flushTasks = () => new Promise(setImmediate);
let draft = 0;
function modelDraft(t, load) {
  for (const name of ["useState", "useRef", "useEffect", "useLayoutEffect", "useMemo", "useCallback", "useReducer"]) {
    t.mock.method(React, name, hooks[name]);
  }
  t.mock.method(React, "useContext", () => ({ t: (key) => key }));
  const window = new EventTarget(), document = new EventTarget();
  Object.assign(globalThis, { window, document });
  const fetch = t.mock.method(globalThis, "fetch", (url) => { assert.match(url, /^\/api\/models\?/); return load(); });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const props = { session: null, newSessionCwd: `/project-${++draft}`, newSessionDraftKey: null, modelsRefreshKey: 0 };
  const view = hooks.renderHook(useAgentSession, props);
  let mounted = true;
  const unmount = () => { if (mounted) view.unmount(); mounted = false; };
  t.after(() => { unmount(); delete globalThis.window; delete globalThis.document; });
  const flush = async (ms = 0) => { if (ms) t.mock.timers.tick(ms); await flushTasks(); if (mounted) view.flush(); };
  return { view, fetch, flush, unmount, refresh: () => view.rerender({ ...props, modelsRefreshKey: ++props.modelsRefreshKey }) };
}

for (const [load, expected] of [
  [() => { throw new TypeError("Failed to fetch"); }, "Failed to fetch"],
  [() => Response.json({ error: "Access denied" }, { status: 403 }), "Access denied"],
  [() => new Response("Unavailable", { status: 503 }), "Failed to load models (HTTP 503)"],
  [() => ({ ok: true, json: () => { throw new SyntaxError("Invalid JSON"); } }), "Invalid JSON"],
]) test(`model errors are visible through bounded retries: ${expected}`, async (t) => {
  const f = modelDraft(t, load);
  for (const [i, ms] of [0, 2000, 5000, 10000].entries()) {
    await f.flush(ms);
    assert.equal(f.fetch.mock.callCount(), i + 1);
    assert.equal(f.view.result.modelError, expected);
  }
  await f.flush(20000);
  assert.equal(f.fetch.mock.callCount(), 4);
});

test("model errors clear on recovery and load the default model, provider name and pinned thinking", async (t) => {
  let attempts = 0;
  const f = modelDraft(t, () => ++attempts === 1 ? Response.error() : models([model("custom", "test")], {
    defaultModel: { provider: "custom", modelId: "test" }, providerNames: { custom: "Custom Gateway" }, thinkingLevelPins: { "custom/test": "high" },
  }));
  await f.flush();
  assert.ok(f.view.result.modelError);
  await f.flush(2000);
  assert.equal(f.view.result.modelError, null);
  assert.equal(f.view.result.providerNames.custom, "Custom Gateway");
  assert.equal(f.view.result.modelList[0].id, "test");
  assert.equal(f.view.result.displayModel.modelId, "test");
  assert.equal(f.view.result.thinkingLevel, "high");
});

for (const fallback of [false, true]) test(`missing cwd has its own banner (fallback=${fallback})`, async (t) => {
  let missing = true;
  const f = modelDraft(t, () => !missing ? models() : fallback ? models([model("custom", "test")], { missingCwd: "/removed" })
    : Response.json({ error: "Gone", reason: "cwd-missing", cwd: "/removed" }, { status: 400 }));
  await f.flush();
  assert.equal(f.view.result.missingCwd, "/removed");
  assert.equal(f.view.result.modelError, null);
  if (fallback) assert.equal(f.view.result.modelList[0].id, "test");
  missing = false;
  f.refresh();
  await f.flush();
  assert.equal(f.view.result.missingCwd, null);
});

for (const [label, list, reset, allModelList] of [
  ["different provider", [model("new", "same")], true], ["same model", [model("old", "same")], false],
  ["outside scope", [model("new", "same")], false, [model("old", "same"), model("new", "same")]],
  ["empty", [], false], ["missing", null, false], ["failed", false, false],
]) test(`draft model choice vs refreshed scope: ${label}`, async (t) => {
  let response = () => models();
  const f = modelDraft(t, () => response());
  await f.flush();
  await f.view.result.handleModelChange("old", "same");
  f.view.flush();
  response = () => list === false ? Response.error() : models(list ?? undefined, {
    defaultModel: { provider: "new", modelId: "same" }, defaultThinkingLevel: "medium", allModelList, ...(list === null && { modelList: undefined }),
  });
  f.refresh();
  await f.flush();
  assert.deepEqual(f.view.result.newSessionModel, reset ? null : { provider: "old", modelId: "same" });
  if (reset) assert.equal(f.view.result.thinkingLevel, "medium");
});

for (const status of [200, 403, 503]) test(`unmount during a model request/retry (${status}) prevents further attempts`, async (t) => {
  const pending = Promise.withResolvers();
  const f = modelDraft(t, () => status === 503 ? Response.error() : { ok: status === 200, status, json: () => pending.promise });
  await f.flush();
  f.unmount();
  pending.resolve(status === 200 ? { models: {}, modelList: [] } : { error: "Access denied" });
  await flushTasks();
  await f.flush(20000);
  assert.equal(f.fetch.mock.callCount(), 1);
});

// === model-switching.test.mjs ===
{
const { mergeLoadedHistory } = await jiti.import("@/lib/chat-history-merge.ts");

const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");

const file = ts.createSourceFile("hook.ts", source, ts.ScriptTarget.Latest, true);
function callback(name, scope) {
  function find(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === name) return node.initializer.arguments[0];
    return ts.forEachChild(node, find);
  }
  return new Function("scope", `with(scope) { return ${ts.transpileModule(`(${find(file).getText(file)})`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText} }`)(scope);
}
const compile = (scope) => callback("handleModelChange", scope);
for (const busy of ["agent", "bash", "idle"]) for (const fails of [false, true]) {
  test(`${busy} model switch ${fails ? "recovers a lost response" : "syncs the effective choice"} without replacing live history`, async () => {
    const calls = [], selected = { provider: "faux", id: "new", thinkingLevel: "off" };
    const scope = {
      isNew: false, endedSessionRef: { current: null }, sessionIdRef: { current: "s" }, sessionHookMountedRef: { current: true }, modelSwitchPendingRef: { current: false }, modelSelectionVersionRef: { current: 0 },
      agentRunningRef: { current: busy === "agent" }, bashRunningRef: { current: busy === "bash" }, currentModelOverride: null,
      setCurrentModelOverride: (v) => calls.push(["model", v]), setModelSwitching() {}, setThinkingLevel: (v) => calls.push(["level", v]),
      loadSession: async () => calls.push(["reload"]), addNotice: (v) => calls.push(["notice", v]), t: (key) => key, console: { error() {} },
      sendAgentCommand: async (_sid, cmd) => {
        if (cmd.type === "get_state") return { model: selected, thinkingLevel: "off" };
        if (fails) throw new Error("lost response");
        return selected;
      },
    };
    await compile(scope)("faux", "new");
    assert.equal(calls.some(([type]) => type === "reload"), busy === "idle");
    if (busy !== "idle") {
      assert.deepEqual(calls.filter(([type]) => type === "model").at(-1)[1], { provider: "faux", modelId: "new" });
      assert.ok(calls.some(([type, value]) => type === "level" && value === "off"));
    }
    assert.equal(scope.modelSwitchPendingRef.current, false);
  });
}

function historyRace() {
  const older = { role: "user", content: "older", timestamp: 1 };
  const previous = { role: "user", content: "previous", timestamp: 2 };
  const recovered = { role: "user", content: "recovered on reconnect", timestamp: 3 };
  const history = Promise.withResolvers(), liveState = Promise.withResolvers(), command = Promise.withResolvers();
  const snapshot = { sessionId: "s", leafId: "3", context: {
    model: { provider: "faux", modelId: "old" }, thinkingLevel: "high",
    messages: [previous, recovered], entryIds: ["2", "3"], oldestEntryId: "2", hasMore: true,
  } };
  const ref = (current) => ({ current });
  const state = { override: null, thinkingLevel: "medium", messages: [older, previous], data: null, reads: [] };
  const scope = {
    isNew: false, currentModelOverride: null, sessionIdRef: ref("s"), sessionHookMountedRef: ref(true),
    endedSessionRef: ref(null), navigationPendingRef: ref(false), historyBranchRef: ref(0), promptRunIdRef: ref(1),
    contextUsageRequestIdRef: ref(0), localAppendSeqRef: ref(0), modelSwitchPendingRef: ref(false), modelSelectionVersionRef: ref(0), modelSelectionAppliedIdRef: ref(0),
    agentRunningRef: ref(true), bashRunningRef: ref(false), sessionToolsPinnedRef: ref(false),
    loadedHistoryRef: ref({ messages: [older, previous], entryIds: ["1", "2"], oldestEntryId: "1", hasMore: false }),
    mergeLoadedHistory, CONFIGURED_TOOL_PRESET: "configured", carryMessageKeys: () => new Map(),
    setCurrentModelOverride: (value) => { state.override = typeof value === "function" ? value(state.override) : value; },
    setThinkingLevel: (value) => { state.thinkingLevel = value; },
    setData: (value) => { state.data = typeof value === "function" ? value(state.data) : value; }, setMessages: (value) => { state.messages = typeof value === "function" ? value(state.messages) : value; },
    setEntryIds: (value) => { state.entryIds = value; }, setModelSwitching() {}, setLoading() {}, setError() {},
    setMessageKeyAliases() {}, setActiveLeafId() {}, setHistoryCursor() {}, setHasEarlierMessages() {}, setToolPresetState() {},
    deliveredUserRef: ref(null), setLiveUserEntryIds() {},
    applyContextUsage() {}, setSystemPrompt() {}, setQueuedMessages() {}, addNotice() {}, t: (key) => key,
    sendAgentCommand: async () => command.promise,
    fetch: async (url) => {
      state.reads.push(url);
      return url.endsWith("/state") ? liveState.promise : history.promise;
    },
  };
  scope.loadSession = callback("loadSession", scope);
  const switchModel = () => callback("handleModelChange", scope)("faux", "new");
  const finishSwitch = () => command.resolve({ provider: "faux", id: "new", thinkingLevel: "off" });
  const finishHistory = (response = { ok: true, json: async () => snapshot }) => history.resolve(response);
  return { scope, state, snapshot, recovered, switchModel, finishSwitch, finishHistory, liveState };
}

for (const order of ["read before switch", "read during switch", "response during switch"]) {
  test(`${order}: stale model/thinking cannot replace the selection, but history still merges`, async () => {
    const f = historyRace();
    const read = order === "read during switch" ? null : f.scope.loadSession("s");
    const switching = f.switchModel();
    const pendingRead = read ?? f.scope.loadSession("s");
    if (order === "response during switch") {
      f.finishHistory();
      await pendingRead;
      assert.deepEqual(f.state.override, { provider: "faux", modelId: "new" });
      assert.equal(f.state.thinkingLevel, "medium", "a pending switch also fences historical thinking");
    }
    f.finishSwitch();
    await switching;
    assert.equal(f.scope.modelSwitchPendingRef.current, false);
    f.finishHistory();
    await pendingRead;
    assert.deepEqual(f.state.override ?? f.state.data.context.model, { provider: "faux", modelId: "new" });
    assert.equal(f.state.thinkingLevel, "off");
    assert.deepEqual(f.state.entryIds, ["1", "2", "3"]);
    assert.equal(f.state.messages.at(-1), f.recovered);
    assert.equal(f.state.reads.length, 1, "switching mid-run must not reload history");
  });
}

test("a delayed includeState response cannot restore the pre-switch thinking level", async () => {
  const f = historyRace();
  const read = f.scope.loadSession("s", false, true);
  f.finishHistory();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.state.reads.length, 2, "the live-state read is now pending");
  const switching = f.switchModel();
  f.finishSwitch();
  await switching;
  f.liveState.resolve({ ok: true, json: async () => ({ running: true, state: { thinkingLevel: "high" } }) });
  await read;
  assert.deepEqual(f.state.override, { provider: "faux", modelId: "new" });
  assert.equal(f.state.thinkingLevel, "off");
});

test("history requested after a completed switch still aligns canonical model and thinking", async () => {
  const f = historyRace();
  const switching = f.switchModel();
  f.finishSwitch();
  await switching;
  f.snapshot.context.model = { provider: "faux", modelId: "new" };
  f.snapshot.context.thinkingLevel = "low";
  f.finishHistory();
  await f.scope.loadSession("s");
  assert.equal(f.state.override, null, "fresh history may clear the optimistic override");
  assert.deepEqual(f.state.data.context.model, { provider: "faux", modelId: "new" });
  assert.equal(f.state.thinkingLevel, "low");
});

for (const [busy, reader, missing = false] of [
  ["idle", "loadSession"], ["agent", "loadSession"], ["bash", "loadSession"],
  ["idle", "fetchContextPage"], ["idle", "loadSession", true],
]) {
  test(`${busy}/${reader}${missing ? "/404" : ""}: a fresh read clears the override before an older model snapshot returns`, async () => {
    const f = historyRace();
    f.scope.agentRunningRef.current = busy === "agent";
    f.scope.bashRunningRef.current = busy === "bash";
    const fresh = Promise.withResolvers();
    const originalFetch = f.scope.fetch;
    f.scope.fetch = (url) => {
      if (f.state.reads.length === 0) return originalFetch(url);
      f.state.reads.push(url);
      return fresh.promise;
    };
    const oldRead = callback(reader, f.scope)("s", missing ? true : undefined);
    const switching = f.switchModel();
    f.finishSwitch();
    const freshRead = busy === "idle" ? switching : switching.then(() => f.scope.loadSession("s"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.state.reads.length, 2, "idle switch reloads itself; running switch uses the later reconciliation read");
    const current = { ...f.snapshot, context: { ...f.snapshot.context, model: { provider: "faux", modelId: "new" }, thinkingLevel: "off" } };
    fresh.resolve({ ok: true, json: async () => current });
    await freshRead;
    assert.equal(f.state.override, null);
    assert.deepEqual(f.state.data.context.model, current.context.model);
    f.finishHistory(missing ? { status: 404, ok: false } : undefined);
    await oldRead;
    assert.equal(f.state.override, null);
    assert.deepEqual(f.state.override ?? f.state.data.context.model, current.context.model);
    assert.equal(f.state.data.context.thinkingLevel, "off");
    assert.equal(f.state.thinkingLevel, "off");
    assert.deepEqual(f.state.entryIds, reader === "fetchContextPage" ? ["2", "3"] : ["1", "2", "3"]);
    assert.equal(f.state.messages.at(-1), f.recovered);
  });
}

for (const pending of ["history", "live-state"]) test(`within one selection version, an older ${pending} response cannot overwrite a newer accepted model/thinking snapshot`, async () => {
  const f = historyRace();
  const originalFetch = f.scope.fetch;
  f.scope.fetch = (url) => url.endsWith("/state") ? f.liveState.promise
    : f.state.reads.length === 0 ? originalFetch(url) : Promise.resolve({
      ok: true, json: async () => ({ ...f.snapshot, context: { ...f.snapshot.context, model: { provider: "faux", modelId: "new" }, thinkingLevel: "off" } }),
    });
  const oldRead = f.scope.loadSession("s", false, true);
  if (pending === "live-state") {
    f.finishHistory();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.state.data.context.model.modelId, "old", "R1 history applied before its live-state read stalled");
  }
  await f.scope.loadSession("s");
  assert.equal(f.state.override, null);
  assert.equal(f.state.data.context.model.modelId, "new");
  f.finishHistory();
  f.liveState.resolve({ ok: true, json: async () => ({ running: true, state: { thinkingLevel: "high" } }) });
  await oldRead;
  assert.equal(f.state.data.context.model.modelId, "new");
  assert.equal(f.state.data.context.thinkingLevel, "off");
  assert.equal(f.state.thinkingLevel, "off");
});
}
