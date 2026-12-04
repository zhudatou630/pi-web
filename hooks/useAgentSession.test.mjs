import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Script } from "node:vm";
import ts from "typescript";
import { CHAT_SCROLL_REATTACH_TOLERANCE, CHAT_SCROLL_TAIL_TOLERANCE, getLiveFollowAttached } from "../lib/chat-lazy-load.ts";

const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");
const chatWindowSource = await readFile(new URL("../components/ChatWindow.tsx", import.meta.url), "utf8");
const chatInputSource = await readFile(new URL("../components/ChatInput.tsx", import.meta.url), "utf8");
const appShellSource = await readFile(new URL("../components/AppShell.tsx", import.meta.url), "utf8");
const newAgentRouteSource = await readFile(new URL("../app/api/agent/new/route.ts", import.meta.url), "utf8");

test("render keys are adopted after merged reloads and retained, but not adopted, on context navigation", () => {
  const reload = source.slice(source.indexOf("  const loadSession ="), source.indexOf("  const fetchContextPage ="));
  assert.match(reload, /mergeLoadedHistory\(previous, incoming\)/);
  assert.match(reload, /carryMessageKeys\(\{ \.\.\.previous, aliases \}, merged\)/);
  assert.ok(reload.indexOf("mergeLoadedHistory(") < reload.indexOf("carryMessageKeys("));
  const context = source.slice(source.indexOf("  const fetchContextPage ="), source.indexOf("  // One request per older cursor"));
  assert.match(context, /if \(before\) \{\s*\/\/ Prepending preserves all aliases/);
  assert.match(context, /carryMessageKeys\(\{ \.\.\.previous, aliases \}, d.context, false\)/);
  assert.match(source, /messageRenderKeys\(entryIds, messages.length, messageKeyAliases\)/);
  assert.match(chatWindowSource, /const messageKey = messageKeys\[idx\]/);
  assert.equal((chatWindowSource.match(/key=\{`process-group-\$\{messageKeys\[firstIdx\]\}`\}/g) ?? []).length, 2);
  assert.doesNotMatch(chatWindowSource, /key=\{`process-group-\$\{entryIds/);
});

test("branch changes invalidate in-flight reloads and older pages before they can mix histories", () => {
  const load = source.slice(source.indexOf("  const loadSession ="), source.indexOf("  const fetchContextPage ="));
  const page = source.slice(source.indexOf("  const fetchContextPage ="), source.indexOf("  // One request per older cursor"));
  const navigate = source.slice(source.indexOf("  const handleLeafChange ="), source.indexOf("  const handleModelChange ="));
  assert.match(load, /if \(navigationPendingRef.current\) return null/);
  assert.match(page, /if \(before && navigationPendingRef.current\) return/);
  for (const request of [load, page]) {
    assert.match(request, /const branch = historyBranchRef.current/);
    assert.match(request, /historyBranchRef.current !== branch/);
    assert.ok(request.indexOf("historyBranchRef.current !== branch") < request.indexOf("setMessageKeyAliases("));
  }
  assert.match(navigate, /historyBranchRef.current \+= 1/);
  assert.ok(navigate.indexOf("historyBranchRef.current += 1") < navigate.indexOf("await sendAgentCommand"));
});

test("keeps the session event stream open through the idle grace window", () => {
  const finishSource = source.slice(
    source.indexOf("const finishPromptWithoutStream"),
    source.indexOf("const waitForPromptSettlement"),
  );
  const graceSource = source.slice(
    source.indexOf("const scheduleEventStreamClose"),
    source.indexOf("const finishPromptWithoutStream"),
  );
  const agentEndSource = source.slice(
    source.indexOf('case "agent_end"'),
    source.indexOf('case "agent_settled"'),
  );
  const agentStartSource = source.slice(
    source.indexOf('case "agent_start"'),
    source.indexOf('case "agent_end"'),
  );
  const agentSettledSource = source.slice(
    source.indexOf('case "agent_settled"'),
    source.indexOf('case "prompt_done"'),
  );
  const promptDoneSource = source.slice(
    source.indexOf('case "prompt_done"'),
    source.indexOf('case "prompt_error"'),
  );
  const sendSource = source.slice(
    source.indexOf("  const handleSend = useCallback"),
    source.indexOf("  const executeBash = useCallback"),
  );

  assert.match(source, /const EVENT_STREAM_IDLE_GRACE_MS = 30_000/);
  assert.match(graceSource, /setTimeout\(\(\) => void checkServerIdle\(\), EVENT_STREAM_IDLE_GRACE_MS\)/);
  // A parent waiting on background children keeps its stream for the final reply.
  assert.match(graceSource, /if \(data\.running && state\?\.subagentsActive\) \{\s*eventStreamGraceTimerRef\.current = setTimeout\(\(\) => void checkServerIdle\(\), EVENT_STREAM_IDLE_GRACE_MS\);\s*return;/);
  assert.match(graceSource, /fetch\(`\/api\/agent\/\$\{encodeURIComponent\(sid\)\}\?systemPrompt=0`\)/);
  assert.match(graceSource, /closeEvents\(\)/);
  assert.match(finishSource, /scheduleEventStreamClose\(sid\)/);
  assert.doesNotMatch(finishSource, /closeEvents\(\)/);
  assert.doesNotMatch(agentEndSource, /closeEvents\(\)/);
  assert.match(agentStartSource, /cancelEventStreamGrace\(\)/);
  assert.match(agentSettledSource, /scheduleEventStreamClose\(sid\)/);
  assert.match(agentSettledSource, /onAgentEnd\?\.\(\{ aborted: event\.aborted === true, subagentsActive: event\.subagentsActive === true \}\)/);
  assert.match(promptDoneSource, /notifyPromptStage\(runId, event\.aborted === true, event\.subagentsActive === true\)/);
  assert.match(promptDoneSource, /scheduleEventStreamClose\(sid\)/);
  assert.match(sendSource, /const definitivelyRejected = !promptRequestStarted/);
  assert.match(sendSource, /if \(!definitivelyRejected && sentSessionId\) \{[\s\S]*?waitForPromptSettlement/);
  assert.match(sendSource, /response\?\.subagentAction === "steered" \|\| response\?\.subagentAction === "resumed"/);
  assert.match(sendSource, /if \(managedSubagentPrompt && result\.sessionId\) \{[\s\S]*?rpcPromptPendingRef\.current = false;[\s\S]*?waitForPromptSettlement/);
  assert.match(sendSource, /restoreSubmission\(message, images, composerDraftKey\);[\s\S]*?if \(sentSessionId\) \{[\s\S]*?reconcileAgentState\(sentSessionId\);[\s\S]*?return;[\s\S]*?\}[\s\S]*?closeEvents\(\)/);
  assert.doesNotMatch(
    sendSource,
    /rpcPromptPendingRef\.current = false;\s*agentRunningRef\.current = false;\s*closeEvents\(\)/,
  );
});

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
  const helperSource = source.slice(
    source.indexOf("function handshakePhase"),
    source.indexOf("export interface CompactResultInfo"),
  ).replace("(runningTools: unknown): AgentPhase", "(runningTools)")
    .replace(" as { id: string; name: string }[] | undefined", "");
  const handshakePhase = new Function(`${helperSource}; return handshakePhase;`)();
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

test("a rejected submission preserves a different run reported by the server", () => {
  const reconcileSource = source.slice(
    source.indexOf("  const reconcileAgentState = useCallback"),
    source.indexOf("  // Recovery net for missed SSE events"),
  );

  assert.match(reconcileSource, /sessionIdRef\.current !== sid/);
  assert.match(reconcileSource, /if \(busy\) \{[\s\S]*?sdkAgentActiveRef\.current = Boolean\(state\.isStreaming\)/);
  assert.match(reconcileSource, /rpcPromptPendingRef\.current = Boolean\(state\.isPromptRunning\)/);
  assert.match(reconcileSource, /if \(!agentRunningRef\.current\) return;[\s\S]*?finishPromptWithoutStream/);
});

test("reconcile applies context usage before bailing out on a busy run", () => {
  const reconcileSource = source.slice(
    source.indexOf("  const reconcileAgentState = useCallback"),
    source.indexOf("  // Recovery net for missed SSE events"),
  );
  const usageIndex = reconcileSource.indexOf("applyContextUsage(state?.contextUsage");
  const busyIndex = reconcileSource.indexOf("if (busy)");
  assert.ok(usageIndex !== -1 && busyIndex !== -1 && usageIndex < busyIndex);
  assert.match(reconcileSource, /applyContextUsage\(state\?\.contextUsage, sid, runId, usageRequestId, state\?\.totalActiveMs\)/);
});

test("assistant message_end refreshes context usage without reloading the session", () => {
  const messageEndSource = source.slice(
    source.indexOf('case "message_end"'),
    source.indexOf('case "tool_execution_start"'),
  );
  assert.match(messageEndSource, /assistantUsageTokens\(normalized\)/);
  assert.match(messageEndSource, /keepContextUsage\(prev,/);
  assert.doesNotMatch(messageEndSource, /loadSession\(/);
  assert.match(source, /function assistantUsageTokens\(message: AgentMessage\)/);
  assert.match(source, /stopReason === "aborted" \|\| message\.stopReason === "error"/);
});

test("deduplicates a message_end already restored by reconnect history", () => {
  const messageEndSource = source.slice(
    source.indexOf('case "message_end"'),
    source.indexOf('case "tool_execution_start"'),
  );
  assert.match(messageEndSource, /hasTranscriptMessage\(prev, delivered\)/);
  assert.match(messageEndSource, /hasTranscriptMessage\(prev, normalized\)/);
  assert.match(source, /function hasTranscriptMessage\(messages: AgentMessage\[], message: AgentMessage\)/);
});

test("recognizes the same transcript message across history and live state", () => {
  const hookHelper = source.slice(
    source.indexOf("function hasTranscriptMessage"),
    source.indexOf("function assistantUsageTokens"),
  ).replace("(messages: AgentMessage[], message: AgentMessage): boolean", "(messages, message)")
    .replace("(message as typeof existing)", "message"); // strip the TS cast: the helper is evaluated as plain JS
  const chatHelper = chatWindowSource.slice(
    chatWindowSource.indexOf("function hasSameTranscriptIdentity"),
    chatWindowSource.indexOf("function hasFinalAssistantAnswer"),
  ).replace("(messages: AgentMessage[], message: AgentMessage): boolean", "(messages, message)");
  const getHelpers = new Function(`${hookHelper}${chatHelper}; return [hasTranscriptMessage, hasSameTranscriptIdentity];`);
  const [hasTranscriptMessage, hasSameTranscriptIdentity] = getHelpers();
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

test("does not show a silence notice beside an active process group", () => {
  assert.match(
    chatWindowSource,
    /streamState\.isStreaming && streamingAssistant && !streamingParts\.processMessage && !currentTurnHasVisibleOutput && \(\s*<StreamSilenceNotice/,
  );
  assert.match(
    chatWindowSource,
    /agentRunning && !hasStreamingContent && !currentTurnHasVisibleOutput && !streamingParts\.processMessage && \(\s*<ActivityPulse/,
  );
  assert.match(
    chatWindowSource,
    /bashRunning && !pendingBash && !currentTurnHasVisibleOutput && !streamingParts\.processMessage && \(\s*<ActivityPulse/,
  );
});
test("opening System or Tools lazily starts a dormant session without sending a prompt", () => {
  const loadSystemInfoSource = source.slice(
    source.indexOf("  const loadSystemInfo = useCallback"),
    source.indexOf("  const loadSlashCommands = useCallback"),
  );
  const loaderEffectSource = source.slice(
    source.indexOf("  useEffect(() => {\n    onSystemInfoLoaderChange"),
    source.indexOf("  useEffect(() => {\n    if (!onBranchDataChange) return;"),
  );

  assert.match(loadSystemInfoSource, /sessionIdRef\.current \?\? await ensureNewSession\(\)/);
  assert.doesNotMatch(loadSystemInfoSource, /promoteNewSession\(\)/);
  assert.match(loadSystemInfoSource, /sendAgentCommand<AgentStateResponse>\(sid, \{ type: "get_state" \}\)/);
  assert.match(loadSystemInfoSource, /loadTools\(sid\)/);
  assert.doesNotMatch(loadSystemInfoSource, /type: "prompt"/);
  assert.match(loadSystemInfoSource, /setSystemPrompt\(state\.systemPrompt \?\? ""\)/);
  assert.match(loaderEffectSource, /onSystemInfoLoaderChange\?\.\(loadSystemInfo\)/);
  assert.match(loaderEffectSource, /onSystemInfoLoaderChange\?\.\(null\)/);
  // The ⋯ session menu opens System / Tools through the info dialogs.
  assert.match(appShellSource, /onOpenSystem=\{\(\) => void openInfoDialog\("system"\)\}/);
  assert.match(appShellSource, /onOpenTools=\{\(\) => void openInfoDialog\("tools"\)\}/);
  assert.match(appShellSource, /systemInfoLoaderRef\.current/);
  assert.doesNotMatch(appShellSource, /systemPrompt !== null \|\| systemInfoLoading/);
  assert.match(appShellSource, /const loadId = \+\+systemInfoLoadIdRef\.current/);
  assert.match(appShellSource, /systemInfoLoadIdRef\.current === loadId/);
  assert.match(
    appShellSource,
    /handleSystemInfoLoaderChange[\s\S]*?systemInfoLoadIdRef\.current \+= 1;[\s\S]*?setSystemInfoLoading\(false\)/,
  );
});

test("a fresh session exposes context usage before its first prompt runs", () => {
  const ensureSource = source.slice(
    source.indexOf("  const ensureNewSession = useCallback"),
    source.indexOf("  // Opening the System or Tools panel"),
  );

  assert.match(newAgentRouteSource, /contextUsage: state\.contextUsage/);
  assert.match(ensureSource, /applyContextUsage\(result\.contextUsage, realId, usageRunId, usageRequestId\)/);
});

test("new-session promotion rekeys drafts before publishing the real session", () => {
  const promoteSource = source.slice(
    source.indexOf("  const promoteNewSession = useCallback"),
    source.indexOf("  const ensureNewSession = useCallback"),
  );

  assert.match(promoteSource, /draftKeyAliasesRef\.current\.set\(provisionalDraftKey, sid\)/);
  assert.match(promoteSource, /input\.rekeyDraft\(provisionalDraftKey, sid\)/);
  assert.ok(
    promoteSource.indexOf("input.rekeyDraft(provisionalDraftKey, sid)")
      < promoteSource.indexOf("onSessionCreated?.({"),
  );
  assert.match(promoteSource, /}, provisionalDraftKey\)/);
  assert.match(chatWindowSource, /draftKey=\{session\?\.id \?\? newSessionDraftKey \?\? undefined\}/);
});

test("a refused new session reports the server's reason, not a bare status", () => {
  const ensureSource = source.slice(
    source.indexOf("  const ensureNewSession = useCallback"),
    source.indexOf("  const loadSystemInfo = useCallback"),
  );

  assert.match(
    ensureSource,
    /if \(!res\.ok\) \{[\s\S]*?await res\.json\(\)\.catch\(\(\) => null\)[\s\S]*?typeof body\?\.error === "string" \? body\.error : `HTTP \$\{res\.status\}`/,
  );
  assert.doesNotMatch(ensureSource, /if \(!res\.ok\) throw new Error\(`HTTP \$\{res\.status\}`\)/);
});

test("fresh sessions use the preference while persisted and live sessions restore their selection", () => {
  const preferenceSource = source.slice(
    source.indexOf("  const setToolPresetState"),
    source.indexOf("  const scrollToBottom"),
  );
  const loadToolsSource = source.slice(
    source.indexOf("  const loadTools = useCallback"),
    source.indexOf("  const promoteNewSession"),
  );
  const changeSource = source.slice(
    source.indexOf("  const handleToolPresetChange = useCallback"),
    source.indexOf("  const handleScrollPositionChange"),
  );

  assert.match(
    preferenceSource,
    /const existingSessionId = session\?\.id;[\s\S]*?useLayoutEffect\(\(\) => \{\s*if \(!existingSessionId && \(!isNew \|\| sessionIdRef\.current\)\) return;\s*setToolPresetState\(getPreferredToolPreset\(\)\)/,
  );
  assert.match(source, /if \(agentState\?\.running\) \{\s*loadTools\(session\.id\)/);
  // An unpinned session follows settings.json and says so, instead of borrowing
  // whichever preset its resolved tools happen to match.
  assert.match(source, /sessionToolsPinnedRef\.current = d\.toolNames !== undefined/);
  assert.match(source, /d\.toolNames !== undefined \? getPresetFromToolNames\(d\.toolNames\) : CONFIGURED_TOOL_PRESET/);
  assert.match(source, /sessionToolsPinnedRef\.current \? getPresetFromTools\(tools\) : CONFIGURED_TOOL_PRESET/);
  assert.match(changeSource, /setPreferredToolPreset\(preset\)/);
  // Omitting toolNames retracts the pin instead of sending an empty override.
  assert.match(changeSource, /type: "set_tools",\s*\.\.\.\(toolNames !== undefined \? \{ toolNames \} : \{\}\),/);
  assert.match(changeSource, /sessionIdRef\.current = activeSessionId/);
  assert.doesNotMatch(loadToolsSource, /setPreferredToolPreset/);
});

test("existing-session prompts rely on the persisted tool selection", () => {
  const sendSource = source.slice(
    source.indexOf("  const handleSend = useCallback"),
    source.indexOf("  const executeBash = useCallback"),
  );
  const existingSessionPrompt = sendSource.slice(sendSource.indexOf("if (session)"));

  assert.match(existingSessionPrompt, /type: "prompt",\s*message,/);
  assert.doesNotMatch(existingSessionPrompt, /toolNames:/);
  assert.doesNotMatch(sendSource, /restoreSubmission, toolPreset\]\);/);
});

test("submission recovery updates live refs before a possible session rekey", () => {
  const restoreMethod = chatInputSource.slice(
    chatInputSource.indexOf("    restoreSubmission(text:"),
    chatInputSource.indexOf("    insertText(text:"),
  );

  assert.ok(
    restoreMethod.indexOf("valueRef.current = restoredDraft.value")
      < restoreMethod.indexOf("setValue((current) =>"),
  );
  assert.ok(
    restoreMethod.indexOf("attachedImagesRef.current = restoredImages")
      < restoreMethod.indexOf("setAttachedImages((current) =>"),
  );
});

test("stale fresh-session completion cannot replace the active composer", () => {
  const cwdChangeSource = appShellSource.slice(
    appShellSource.indexOf("  const handleCwdChange = useCallback"),
    appShellSource.indexOf("  const handleSelectSession = useCallback"),
  );
  const newSessionSource = appShellSource.slice(
    appShellSource.indexOf("  const handleNewSession = useCallback"),
    appShellSource.indexOf("  const handlePinSession = useCallback"),
  );
  const createdSource = appShellSource.slice(
    appShellSource.indexOf("  const handleSessionCreated = useCallback"),
    appShellSource.indexOf("  const handleAgentEnd = useCallback"),
  );

  assert.match(newSessionSource, /const draftKey = `new:\$\{sessionId\}:\$\{cwd\}`/);
  assert.match(newSessionSource, /activeNewSessionDraftKeyRef\.current = draftKey/);
  assert.match(createdSource, /activeNewSessionDraftKeyRef\.current !== sourceDraftKey/);
  assert.match(cwdChangeSource, /const currentFreshCwd = newSessionCwd \?\? activeCwd/);
  assert.match(
    cwdChangeSource,
    /currentProject === newProject\s*&& \(selectedSession !== null \|\| currentFreshCwd === cwd\)/,
  );
  // File tabs do not follow the sidebar project.
  assert.doesNotMatch(cwdChangeSource, /FileWorkspace|setFileTabs/);
  assert.match(
    appShellSource,
    /useLayoutEffect\(\(\) => \{\s*activeNewSessionDraftKeyRef\.current = focusedDraftKey;/,
  );
  assert.ok(
    createdSource.indexOf("activeNewSessionDraftKeyRef.current !== sourceDraftKey")
      < createdSource.indexOf("setSelectedSession(session)"),
  );
});

test("closed drafts are discarded by the tab owner while remounts preserve them", () => {
  const restoreSource = source.slice(
    source.indexOf("  const restoreSubmission = useCallback"),
    source.indexOf("  const sessionStats = useMemo"),
  );
  const mountSource = source.slice(
    source.indexOf("  // Load session on mount"),
    source.indexOf("  useEffect(() => {\n    onSystemPromptChange"),
  );
  const closeTabSource = appShellSource.slice(
    appShellSource.indexOf("  const handleCloseChatTab = useCallback"),
    appShellSource.indexOf("  const handleNewChatTab = useCallback"),
  );

  assert.match(restoreSource, /!sessionHookMountedRef\.current[\s\S]*?!newSessionPromotedRef\.current/);
  assert.doesNotMatch(mountSource, /clearDraft/);
  assert.match(closeTabSource, /closingTab\?\.kind === "draft"[\s\S]*?clearDraft\(closingTab\.newSessionDraftKey\)/);
});

test("streaming submissions cannot be stranded in an idle direct queue", () => {
  const queueSource = source.slice(
    source.indexOf("  // Let AgentSession.prompt decide atomically"),
    source.indexOf("  const handleAbortCompaction"),
  );

  assert.match(queueSource, /type: "prompt"/);
  assert.match(queueSource, /streamingBehavior: behavior/);
  assert.match(queueSource, /restore\(\);\s*if \(!isPromptRejectedError\(e\)\)/);
  assert.match(queueSource, /t\("chat.promptUnconfirmed"\)/);
  assert.doesNotMatch(queueSource, /type: "steer"/);
  assert.doesNotMatch(queueSource, /type: "follow_up"/);
});

test("built-in clone switches to the independent child session", () => {
  const builtinSource = source.slice(
    source.indexOf("  const handleBuiltinSlashCommand"),
    source.indexOf("  // Let AgentSession.prompt decide atomically"),
  );

  assert.match(builtinSource, /case "clone"/);
  assert.match(builtinSource, /type: "clone",\s+leafId: activeLeafId/);
  assert.match(builtinSource, /agentRunningRef\.current \|\| bashRunningRef\.current/);
  assert.match(builtinSource, /onSessionForked\?\.\(result\.newSessionId\)/);
});

test("post-accept prompt errors do not duplicate the user submission", () => {
  const promptErrorSource = source.slice(
    source.indexOf('case "prompt_error"'),
    source.indexOf('case "extension_error"'),
  );

  assert.match(promptErrorSource, /addNotice/);
  assert.doesNotMatch(promptErrorSource, /restoreSubmission/);
});

test("delegates event stream readiness and hides activity once the turn has output", () => {
  const ensureSource = source.slice(
    source.indexOf("const ensureEventsConnected"),
    source.indexOf("const respondToExtensionUi"),
  );

  assert.match(source, /new AgentEventConnection\(\{/);
  assert.match(source, /shouldMaintain: \(sid\)[\s\S]*?sessionIdRef\.current === sid/);
  assert.match(ensureSource, /eventConnectionRef\.current!\.ensureConnected\(sid\)/);
  assert.match(ensureSource, /eventConnectionRef\.current!\.maintain\(sid\)/);
  assert.match(chatWindowSource, /const hasStreamingContent = Boolean\(streamState\.streamingMessage\?\.content\.length\)/);
  assert.match(chatWindowSource, /streamState\.isStreaming && streamingParts\.answerMessage/);
  assert.match(chatWindowSource, /agentRunning && !hasStreamingContent && !currentTurnHasVisibleOutput/);
  assert.match(chatWindowSource, /if \(getDisplayableAssistantBlocks\(message\)\.length > 0 \|\| getAssistantErrorMessage\(message\)\) return true/);
});

test("uses one absolute agent-readiness deadline instead of a five-second transport deadline", () => {
  assert.match(source, /EVENT_STREAM_READY_TIMEOUT_MS = 60_000/);
  assert.doesNotMatch(source, /EVENT_STREAM_OPEN_TIMEOUT_MS/);
});

test("uses server pagination state instead of guessing from rendered rows", () => {
  const loadContextSource = source.slice(
    source.indexOf("const fetchContextPage = useCallback"),
    source.indexOf("const loadTools = useCallback"),
  );
  assert.match(source, /const \[hasEarlierMessages, setHasEarlierMessages\] = useState\(false\)/);
  assert.match(source, /setHasEarlierMessages\(d\.context\.hasMore\)/);
  assert.match(source, /setHistoryCursor\(d\.context\.oldestEntryId\)/);
  assert.match(loadContextSource, /setData\(\(prev\) => \{[\s\S]*messages: \[\.\.\.d\.context\.messages, \.\.\.prev\.context\.messages\]/);
  assert.match(chatWindowSource, /const oldestId = historyCursor/);
  assert.doesNotMatch(chatWindowSource, /const oldestId = entryIds\[0\]/);
  assert.match(chatWindowSource, /if \(!hasEarlierMessages\) return/);
  assert.match(chatWindowSource, /const hasMore = startIndex > 0 \|\| hasEarlierMessages/);
  assert.doesNotMatch(chatWindowSource, /rendered\.length >= visibleCount/);
});

test("connects a selected session when another browser reports it running", () => {
  assert.match(source, /sessionRunning\?: boolean/);
  assert.match(
    source,
    /if \(!session\?\.id \|\| !sessionRunning\) return;[\s\S]*?maintainEventsConnected\(session\.id\)/,
  );
  assert.match(source, /maintainEventsConnected\(session\.id\)/);
  assert.doesNotMatch(source, /void connectEvents\(/);
  assert.match(chatWindowSource, /sessionRunning\?: boolean/);
  assert.match(chatWindowSource, /session, sessionRunning, newSessionCwd/);
  assert.match(appShellSource, /runningSessionIds\.has\(selectedSession\.id\)/);
  assert.match(appShellSource, /onRunningSessionIdsChange=\{handleRunningSessionIdsChange\}/);
});

test("keeps one reducer-owned assistant partial and consumes Pi JSON deltas", () => {
  const connectedSource = source.slice(
    source.indexOf('case "connected"'),
    source.indexOf('case "agent_start"'),
  );
  const streamSource = source.slice(
    source.indexOf('case "message_start"'),
    source.indexOf('case "message_end"'),
  );
  const messageEndSource = source.slice(
    source.indexOf('case "message_end"'),
    source.indexOf('case "tool_execution_start"'),
  );

  assert.match(source, /streamReducer,[\s\S]*type ClientAssistantMessageEvent/);
  assert.doesNotMatch(source, /streamingMessageRef/);
  // A reconnect drops the pre-disconnect partial: it may have ended while events were lost.
  assert.match(connectedSource, /dispatch\(\{ type: event\.isStreaming === true \? "reconnect" : "end" \}\)/);
  assert.match(connectedSource, /setAgentPhase\(handshakePhase\(event\.runningTools\)\)/);
  assert.match(connectedSource, /event\.isStreaming === true/);
  assert.match(source, /dispatch\(\{ type: "resume" \}\)/);
  assert.doesNotMatch(
    source.slice(source.indexOf("// Load session on mount"), source.indexOf("if (agentState?.state)")),
    /dispatch\(\{ type: "start" \}\)/,
  );
  assert.match(connectedSource, /agentRunningRef\.current = true/);
  assert.match(streamSource, /msg\?\.role === "assistant"[\s\S]*dispatch\(\{ type: "snapshot", message: msg \}\)/);
  assert.match(streamSource, /event\.assistantMessageEvent as ClientAssistantMessageEvent/);
  assert.match(streamSource, /queueStreamDelta\(delta\)/);
  assert.match(source, /dispatch\(\{ type: "deltas", events \}\)/);
  assert.match(source, /if \(event\.type !== "message_update"\) flushStreamDeltas\(\)/);
  assert.match(streamSource, /delta\.type !== "toolcall_start" && delta\.type !== "toolcall_delta"/);
  assert.doesNotMatch(streamSource, /case "message_delta"/);
  assert.match(messageEndSource, /const completed = event\.message as AgentMessage/);
  assert.match(messageEndSource, /normalizeToolCalls\(completed\)/);
  assert.match(messageEndSource, /const completedAt = Date\.now\(\)/);
  assert.match(messageEndSource, /const settled = \{ \.\.\.normalized, completedAt \}/);
  assert.match(messageEndSource, /applyThinkingTimings\(settled, streamStateRef\.current\.streamingMessage, completedAt\)/);
  assert.match(messageEndSource, /dispatch\(\{ type: "end" \}\)/);
  assert.doesNotMatch(messageEndSource, /streamState\.streamingMessage/);
});

test("keeps tool progress out of the running phase display", () => {
  const updateSource = source.slice(
    source.indexOf('case "tool_execution_update"'),
    source.indexOf('case "tool_execution_end"'),
  );
  const phaseSource = updateSource.slice(updateSource.indexOf("setAgentPhase"));

  assert.doesNotMatch(phaseSource, /partialResult|progress/);
  assert.match(updateSource, /if \(existing\?\.name === nextName\) return prev/);
  assert.doesNotMatch(chatWindowSource, /latest\?\.progress|chat\.runningNamedTool/);
});

test("reconnects active shell output to its streaming tool call", () => {
  const updateSource = source.slice(
    source.indexOf('case "tool_execution_update"'),
    source.indexOf('case "tool_execution_end"'),
  );
  const endSource = source.slice(
    source.indexOf('case "tool_execution_end"'),
    source.indexOf('case "queue_update"'),
  );

  assert.match(updateSource, /toolPresentation\(name\)\.as === "bash" \|\| name === "powershell" \|\| name === "Agent"/);
  assert.match(updateSource, /setActiveToolResults/);
  assert.match(endSource, /setActiveToolResults[\s\S]*next\.delete\(id\)/);
  assert.match(chatWindowSource, /if \(!activeToolResults\.size\) return persistedToolResultsMap/);
  const renderer = chatWindowSource.slice(chatWindowSource.indexOf("const renderStreamingProcess ="), chatWindowSource.indexOf("const streamingTimeline ="));
  assert.match(renderer, /toolResults=\{liveToolResultsMap\}/);
  assert.ok(chatWindowSource.includes('renderStreamingProcess(streamingPlan.timeline, "streaming-process-view")'));
  assert.ok(chatWindowSource.includes("{streamingTimeline}"));
  assert.ok(chatWindowSource.includes("processViews.push(streamingTimeline)"));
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

test("plays the enabled sound once for each extension dialog", () => {
  assert.match(chatWindowSource, /soundedExtensionDialogIdRef = useRef<string \| null>\(null\)/);
  assert.match(
    chatWindowSource,
    /soundedExtensionDialogIdRef\.current === extensionDialog\.id/,
  );
  assert.match(chatWindowSource, /soundedExtensionDialogIdRef\.current = extensionDialog\.id/);
  assert.match(chatWindowSource, /playDoneSoundRef\.current\(\)/);
});

test("suppresses sounds and browser attention for the active subagent session", () => {
  const completionSource = appShellSource.slice(
    appShellSource.indexOf("  const handleAgentEnd = useCallback"),
    appShellSource.indexOf("  const handleAttentionNeeded = useCallback"),
  );
  const attentionSource = appShellSource.slice(
    appShellSource.indexOf("  const handleAttentionNeeded = useCallback"),
    appShellSource.indexOf("  const handleAutoName = useCallback"),
  );

  assert.match(chatWindowSource, /completionNotificationsEnabled = session\?\.relation\?\.kind !== "subagent"/);
  assert.match(chatWindowSource, /completionNotificationsEnabled && soundEnabledRef\.current/);
  assert.match(chatWindowSource, /!completionNotificationsEnabled[\s\S]*?!extensionDialog/);
  assert.match(completionSource, /targetSession\?\.relation\?\.kind === "subagent"\) return/);
  assert.match(attentionSource, /sourceSession\?\.relation\?\.kind === "subagent"\) return/);
});

test("routes blocking extension requests through deduplicated browser attention notifications", () => {
  const completionSource = appShellSource.slice(
    appShellSource.indexOf("  const handleAgentEnd = useCallback"),
    appShellSource.indexOf("  const handleAttentionNeeded = useCallback"),
  );
  const extensionRequestSource = source.slice(
    source.indexOf("  const handleExtensionUiRequest = useCallback"),
    source.indexOf("  const settleUiStage = useCallback"),
  );
  const attentionSource = appShellSource.slice(
    appShellSource.indexOf("  const handleAttentionNeeded = useCallback"),
    appShellSource.indexOf("  const handleAutoName = useCallback"),
  );

  assert.match(
    extensionRequestSource,
    /isBlockingExtensionUiRequest\(request\)[\s\S]*?onAttentionNeeded\?\.\(request\)/,
  );
  assert.match(chatWindowSource, /onAttentionNeeded, onSessionCreated/);
  assert.match(completionSource, /if \(!shouldShowBrowserNotification\(\)\) return/);
  assert.doesNotMatch(completionSource, /pushActive/);
  assert.match(completionSource, /tag: targetSession \? `pi-session-complete:\$\{targetSession\.id\}`/);
  assert.doesNotMatch(completionSource, /document\.visibilityState === "visible"/);
  assert.match(attentionSource, /shouldShowBrowserNotification\(\)/);
  assert.match(attentionSource, /claimExtensionAttentionNotification\(request, notifiedAttentionRequestIdsRef\.current\)/);
  assert.match(attentionSource, /tag: `pi-extension-ui:\$\{request\.id\}`/);
  assert.match(appShellSource, /onAttentionNeeded=\{handleAttentionNeeded\}/);
});

test("keeps live following cancellable when the user scrolls away from the tail", () => {
  const scrollHandlerSource = source.slice(
    source.indexOf("const handleScrollPositionChange"),
    source.indexOf("// Load session on mount"),
  );
  const scrollToBottomSource = source.slice(
    source.indexOf("const scrollToBottom"),
    source.indexOf("const currentModel"),
  );
  const scrollEffectSource = source.slice(
    source.indexOf("useLayoutEffect(() => {\n    if (messages.length > 0)"),
    source.indexOf("// Load model list"),
  );

  assert.doesNotMatch(source, /liveFollowFrameRef|scheduleLiveFollow/);
  assert.match(source, /const previousScrollTopRef = useRef\(0\)/);
  assert.match(source, /const wasAttached = isNearBottomRef\.current;[\s\S]*?const isAttached = getLiveFollowAttached\([\s\S]*?wasAttached,[\s\S]*?previousScrollTopRef\.current,[\s\S]*?scrollTop,[\s\S]*?clientHeight,[\s\S]*?scrollHeight/);
  assert.match(scrollHandlerSource, /const isAgentRunning = agentRunningRef\.current;[\s\S]*?isAgentRunning\s*\? CHAT_SCROLL_REATTACH_TOLERANCE\s*:\s*CHAT_SCROLL_TAIL_TOLERANCE/);
  assert.match(source, /previousScrollTopRef\.current = scrollTop/);
  assert.match(scrollToBottomSource, /const container = scrollContainerRef\.current;\s*if \(!container\) return;/);
  assert.match(scrollToBottomSource, /container\.scrollTo\(\{ top: Math\.max\(0, container\.scrollHeight - container\.clientHeight\), behavior \}\);\s*previousScrollTopRef\.current = container\.scrollTop;/);
  assert.doesNotMatch(scrollToBottomSource, /scrollIntoView/);
  assert.match(scrollEffectSource, /isNearBottomRef\.current[\s\S]*?scrollToBottom\("instant"\)/);
  assert.match(scrollEffectSource, /streamState\.streamingMessage/);
  assert.match(scrollHandlerSource, /!wasAttached && isAttached && isAgentRunning[\s\S]*?scrollToBottom\("instant"\)/);
  assert.match(source, /previousScrollTopRef\.current = container\.scrollTop;\s*container\.addEventListener\("scroll", handleScrollPositionChange/);
  assert.doesNotMatch(source, /SCROLL_BOTTOM_THRESHOLD|completionScrollAllowedRef|ignoreProgrammaticScrollUntilRef/);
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

test("restores an in-page session viewport without the default tail jump", () => {
  assert.match(source, /const initialScrollDoneRef = useRef\(Boolean\(opts\.deferInitialScroll\)\)/);
  assert.match(source, /const scrollToMessage = useCallback\(\(element: HTMLElement, viewportOffset = 16\)/);
  assert.match(source, /container\.scrollTop\s+- viewportOffset/);
  assert.match(chatWindowSource, /deferInitialScroll: Boolean\(pendingScrollRestore\)/);
  assert.match(chatWindowSource, /isScrollAtTail\(container\.scrollTop, container\.clientHeight, container\.scrollHeight\)/);
  assert.match(chatWindowSource, /findChatScrollAnchor\(/);
  assert.match(chatWindowSource, /locateHistoryEntryRef\.current\(position\.anchorEntryId, sessionId, controller\.signal\)/);
  assert.match(chatWindowSource, /loadOutlineEntry/);
  assert.doesNotMatch(chatWindowSource, /Number\.MAX_SAFE_INTEGER/);
  assert.match(chatWindowSource, /scrollToMessage\(element, position\.anchorOffset\)/);
  assert.match(chatWindowSource, /visibility: pendingScrollRestore \? "hidden" : undefined/);
  assert.match(chatWindowSource, /classifyMissingChatEntry/);
  assert.match(chatWindowSource, /getOutlineMountedRange/);
  assert.match(chatWindowSource, /t\("chat\.locateNotFound"\)/);
});

test("keeps sending and streaming on one tail-anchored layout", () => {
  const scrollEffectSource = source.slice(
    source.indexOf("useLayoutEffect(() => {\n    if (messages.length > 0)"),
    source.indexOf("// Load model list"),
  );

  assert.match(source, /pendingScrollToBottomRef\.current = true/);
  assert.match(scrollEffectSource, /pendingScrollToBottomRef\.current = false;[\s\S]*?scrollToBottom\("instant"\)/);
  assert.match(scrollEffectSource, /\[messages\.length, agentRunning, scrollToBottom, streamState\.streamingMessage\]/);
  assert.doesNotMatch(source, /promptAnchor|scrollUserMsgToTop|lastUserMsgRef/);
  assert.doesNotMatch(chatWindowSource, /promptAnchor|scrollUserMsgToTop|lastUserMsgRef/);
  assert.match(chatWindowSource, /if \(!wasFocused && isFocusedPane\)[\s\S]*?scrollToBottom\("instant"\)/);
});

test("keeps a detached viewport in place when streaming completes", () => {
  const scrollEffectSource = source.slice(
    source.indexOf("useLayoutEffect(() => {\n    if (messages.length > 0)"),
    source.indexOf("// Load model list"),
  );

  assert.match(scrollEffectSource, /else if \(isNearBottomRef\.current\) \{\s*scrollToBottom\("instant"\)/);
  assert.doesNotMatch(scrollEffectSource, /!agentRunningRef\.current|\|\|/);
  assert.match(source, /addEventListener\("scroll", handleScrollPositionChange/);
});

test("stop lifecycle uses run-owned dispatch and can abort server-confirmed runs", () => {
  const sendSource = source.slice(
    source.indexOf("  const handleSend = useCallback"),
    source.indexOf("  const executeBash = useCallback"),
  );
  const bashSource = source.slice(
    source.indexOf("  const executeBash = useCallback"),
    source.indexOf("  const handleAbort = useCallback"),
  );
  const abortSource = source.slice(
    source.indexOf("  const handleAbort = useCallback"),
    source.indexOf("  const handleFork = useCallback"),
  );

  assert.match(source, /dispatchPromptRun, resolveStopCommand/);
  assert.match(sendSource, /dispatchPromptRun\(\{/);
  assert.match(sendSource, /currentRunId: \(\) => promptRunIdRef\.current/);
  assert.match(sendSource, /status === "cancelled_after_dispatch"/);
  assert.match(sendSource, /waitForPromptSettlement\(result\.sessionId, promptRunId\)/);
  assert.match(bashSource, /dispatchBashRun\(\{/);
  assert.match(bashSource, /loadResults: async \(sid\) => \{/);
  assert.match(abortSource, /localUnsent/);
  assert.doesNotMatch(abortSource, /wasDispatched\(/);
  assert.doesNotMatch(sendSource, /isCancelled\(promptRunId\)\) \{[\s\S]*?abandonUnsentPrompt\(\);/);
});

test("queued subagent stop bypasses the ordinary running-prompt gate", () => {
  const abortSource = source.slice(
    source.indexOf("  const handleAbort = useCallback"),
    source.indexOf("  const handleFork = useCallback"),
  );
  assert.match(abortSource, /const queuedSubagent = session\?\.relation\?\.kind === "subagent" && session\.relation\.status === "queued"/);
  assert.match(abortSource, /if \(queuedSubagent && sid\) \{[\s\S]*?sendStop\("abort"\)/);
  assert.match(abortSource, /stopRequestPendingRef/);
});

test("visible idle panes stay subscribed and skip the prompt-complete close", () => {
  const graceSource = source.slice(
    source.indexOf("const scheduleEventStreamClose"),
    source.indexOf("const finishPromptWithoutStream"),
  );
  assert.match(graceSource, /visiblePaneRef\.current && sessionIdRef\.current === sid/);
  assert.match(graceSource, /closeEvents\(\)/);
  assert.match(source, /isVisiblePane = false/);
  assert.match(source, /buildAgentEventSourceUrl\(sid\)/);
  assert.doesNotMatch(source, /new EventSource\(`\/api\/agent\/\$\{encodeURIComponent\(sid\)\}\/events`\)/);
  assert.match(
    source,
    /const sid = session\?\.id \?\? sessionIdRef\.current \?\? null;\s*if \(!sid\) return;/,
  );
  const paneSource = source.slice(
    source.indexOf("if (!isVisiblePane) {"),
    source.indexOf("const respondToExtensionUi"),
  );
  assert.match(paneSource, /ensureConnected\(sid\)/);
  assert.doesNotMatch(paneSource, /reconnect\(sid\)/);
  assert.match(source, /if \(visiblePaneRef\.current\) \{[\s\S]*?refreshEventStream\(sid\)/);
});

test("tool preset recreation refreshes the event stream", () => {
  const toolsSource = source.slice(
    source.indexOf("const handleToolPresetChange"),
    source.indexOf("const scrollToMessage"),
  );
  assert.match(toolsSource, /recreated \|\| activeSessionId !== sid/);
  assert.match(
    toolsSource,
    /if \(activeSessionId !== sid\) \{[\s\S]*?closeEvents\(\);[\s\S]*?sessionIdRef\.current = activeSessionId/,
  );
  assert.match(toolsSource, /refreshEventStream\(activeSessionId\)/);
});

test("/auto-compact toggles from the live server value, not a local default", () => {
  const compactSource = source.slice(
    source.indexOf('case "auto-compact"'),
    source.indexOf('case "clone"'),
  );
  assert.ok(compactSource.length > 0, "expected an auto-compact command branch");
  // An idle session has no wrapper and reports no state, so a hard-coded default
  // would write the wrong toggle when settings.json already disabled it.
  assert.match(compactSource, /sendAgentCommand<AgentStateResponse>\(sid, \{ type: "get_state" \}\)/);
  assert.match(compactSource, /state\?\.autoCompactionEnabled === "boolean"/);
  assert.match(compactSource, /const next = !current/);
  assert.match(compactSource, /\{ type: "set_auto_compaction", enabled: next \}/);
  assert.match(compactSource, /setAutoCompactionEnabled\(next\)/);
});

test("the server's auto-compaction value is mirrored on load and reconcile", () => {
  assert.match(source, /if \(typeof state\?\.autoCompactionEnabled === "boolean"\) \{\s*setAutoCompactionEnabled\(state\.autoCompactionEnabled\);/);
  assert.match(source, /autoCompactionEnabled\?: boolean/);
});

test("changing a draft's cwd drops the runtime pre-warmed in the old cwd", () => {
  const resetSource = source.slice(
    source.indexOf("if (!isNew || warmCwdRef.current === newSessionCwd) return;"),
    source.indexOf("}, [isNew, newSessionCwd, cancelEventStreamGrace"),
  );
  assert.match(resetSource, /sessionIdRef\.current = null;/);
  assert.match(resetSource, /ensuringNewSessionRef\.current = null;/);
  assert.match(resetSource, /setSlashCommands\(\[\]\);/);
  const ensureSource = source.slice(
    source.indexOf("const ensureNewSession = useCallback"),
    source.indexOf("sessionIdRef.current = realId;"),
  );
  assert.match(ensureSource, /if \(warmCwdRef\.current !== cwd\) return null;/);
});
