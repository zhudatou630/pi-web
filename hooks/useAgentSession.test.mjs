import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { jitiJsx, makeTempDir, withAgentDir, writeJsonl } from "../lib/__fixtures__/test-helpers.mjs";
import * as hooks from "./__fixtures__/react-hook-shim.mjs";
import { handshakePhase, hasSameTranscriptIdentity, hasTranscriptMessage, recordShownNoticeId } from "../lib/agent-session-helpers.ts";

const { useAgentSession, readSessionHistory, keepContextUsage, keepQueuedMessages, normalizeQueuedMessages, isAgentStateBusy, isCurrentAgentRead, noticeReducer } = await jitiJsx.import("@/hooks/useAgentSession.ts");
const { getDraft, setDraft, getDraftEditTarget, setDraftEditTarget } = await jitiJsx.import("@/lib/draft-store.ts");
const { toClientAgentEvent } = await jitiJsx.import("@/lib/agent-event-wire.ts");
const tick = () => new Promise(setImmediate);
const identity = (key) => key;
const user = (content = "keep me", timestamp = 1) => ({ role: "user", content, timestamp });
const assistant = (timestamp = 2) => ({ role: "assistant", timestamp, content: [] });
const custom = (content, display = true) => ({ role: "custom", customType: "test", content, display, timestamp: Number(content) || 1 });
const image = { data: "aW1n", mimeType: "image/png" };
const attached = [{ ...image, previewUrl: "blob:test" }];
const deliveredImage = user([{ type: "text", text: "keep me" }, { type: "image", ...image }]);
const evt = (type, fields) => ({ type, ...fields });
const box = (method, id) => evt("extension_ui_request", { method, id });
const bash = (id = "A", startedAt = 10, output = id) => evt("bash_output", { id, startedAt, output, command: "pwd" });
const queue = (steering = [], followUp = []) => ({ steering, followUp });
const model = (provider, id) => ({ provider, id, name: id });
const selection = (modelId = "old") => ({ provider: "test", modelId });
const usage = (tokens) => ({ tokens, contextWindow: 100, percent: tokens });
const context = (messages = [], entryIds = [], patch) => ({ model: selection(), thinkingLevel: "medium", messages, entryIds, oldestEntryId: entryIds[0] ?? null, hasMore: false, ...patch });
const reply = (data) => Response.json({ success: true, data });
const error = (message = "refused", fields = {}, status = 409) => Response.json({ error: message, ...fields }, { status });
const rejection = (fields) => error("prompt refused", { code: "prompt_rejected", accepted: false, ...fields });
const status = (state, running = !!state) => ({ running, state });
const models = (modelList = [], extra) => Response.json({ models: {}, modelList, ...extra });
let nextId = 0;

function browser(t) {
  const sources = [], frames = new Map(), requests = [], restored = [], ends = [], attention = [];
  const window = new EventTarget(), document = new EventTarget();
  window.matchMedia = () => ({ matches: false });
  document.visibilityState = "visible";
  document.documentElement = { style: { setProperty() {} } };
  let frame = 0;
  class Source {
    readyState = 0;
    constructor(url) { this.url = url; sources.push(this); }
    emit(event) { if (event.type === "connected") this.readyState = 1; this.onmessage({ data: JSON.stringify(event) }); }
    close() { this.readyState = 2; }
  }
  const views = new Set();
  t.after(() => { for (const view of views) view.unmount(); });
  const globals = { window, document, EventSource: Source, requestAnimationFrame: (fn) => { frames.set(++frame, fn); return frame; }, cancelAnimationFrame: (id) => frames.delete(id) };
  for (const [key, value] of Object.entries(globals)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; });
  }
  for (const name of ["useState", "useRef", "useEffect", "useLayoutEffect", "useMemo", "useCallback", "useReducer"]) t.mock.method(React, name, hooks[name]);
  t.mock.method(React, "useContext", () => ({ t: identity }));
  t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1000 });
  const uid = ++nextId, sid = `s${uid}`, draftKey = `draft${uid}`, cwd = `/project-${uid}`;
  const server = {
    snapshot: { sessionId: sid, totalActiveMs: 0, tree: [], leafId: null, context: context() },
    status: status(), full: status(), models: () => models(), page: () => Response.json({ context: server.snapshot.context }),
    history: () => Response.json(server.snapshot), live: () => Response.json(server.status),
    agent: (full) => Response.json(full ? server.full : server.status),
    create: () => Response.json({ sessionId: sid }), command: () => reply({}),
  };
  const fetch = t.mock.method(globalThis, "fetch", async (path, init) => {
    const url = new URL(path, "https://test.invalid");
    const cmd = init?.body && JSON.parse(init.body);
    const kind = url.pathname.endsWith("/state") ? "live" : url.pathname.endsWith("/context") ? "page"
      : url.pathname.startsWith("/api/sessions/") ? "history" : url.pathname === "/api/models" ? "models"
      : url.pathname === "/api/agent/new" ? "create" : cmd ? "command" : "agent";
    requests.push({ kind, url, cmd });
    if (url.pathname === "/api/notes") return Response.json({ notes: [] });
    if (url.pathname === "/api/image-generation") return Response.json({});
    if (kind === "command") return server.command(cmd, url);
    if (kind === "agent") return server.agent(!url.searchParams.has("systemPrompt"));
    return server[kind](url);
  });
  const input = { current: { restoreSubmission: (...args) => restored.push(args), rekeyDraft() {} } };
  const mount = (options = {}) => {
    const props = { session: { id: sid, cwd }, newSessionCwd: null, newSessionDraftKey: null, chatInputRef: input,
      isVisiblePane: true, modelsRefreshKey: 0, onAgentEnd: (end) => ends.push(end), onAttentionNeeded: (request) => attention.push(request), ...options };
    const view = hooks.renderHook(useAgentSession, props);
    views.add(view);
    return Object.assign(view, { props, stop: () => { if (views.delete(view)) view.unmount(); }, update: (p) => view.rerender(Object.assign(props, p)) });
  };
  return { sid, draftKey, cwd, server, window, document, sources, frames, requests, restored, ends, attention, fetch, input, mount,
    get source() { return sources.at(-1); },
    cleanup: (view) => views.add(view),
    flush: async (ms = 0) => { if (ms) t.mock.timers.tick(ms); await tick(); for (const view of views) view.flush(); },
    paint: () => { for (const [id, fn] of [...frames]) { frames.delete(id); fn(); } for (const view of views) view.flush(); },
    emit(event) { this.source.emit(event); for (const view of views) view.flush(); },
    ready(fields) { this.emit(evt("connected", { leafId: server.snapshot.leafId, ...fields })); },
    online: () => window.dispatchEvent(new Event("online")),
    count: (kind) => requests.filter((r) => r.kind === kind).length,
    commands: () => requests.filter((r) => r.kind === "command").map((r) => r.cmd),
    transcript(messages, entryIds = messages.map((_, i) => String(i + 1)), patch) {
      server.snapshot = { ...server.snapshot, leafId: entryIds.at(-1) ?? null, context: context(messages, entryIds, patch) };
    },
  };
}

async function opened(t, options, arrange = () => {}) {
  const f = browser(t);
  arrange(f);
  const view = f.mount(options);
  if (f.source) f.ready();
  await f.flush();
  return Object.assign(f, { view, get: () => view.result });
}

function draft(f, options) {
  return f.mount({ session: null, newSessionCwd: f.cwd, newSessionDraftKey: f.draftKey, ...options });
}

function assertRestored(f, text = "keep me", images, key = f.sid) {
  assert.deepEqual(f.restored, [[text, images, key]]);
}

test("queue identity, usage identity, busy state and read fencing", () => {
  const q = queue(["a", ""], ["b"]), u = usage(42), read = { sid: "s", runId: 2, mountId: 3 };
  assert.deepEqual(normalizeQueuedMessages({ steering: [{ text: "a" }, {}], followUp: ["b"] }), q);
  assert.deepEqual(normalizeQueuedMessages(null), queue());
  assert.equal(keepQueuedMessages(q, structuredClone(q)), q);
  assert.notEqual(keepQueuedMessages(q, queue(["", "a"], ["b"])), q);
  assert.equal(keepContextUsage(u, usage(42)), u);
  assert.deepEqual(keepContextUsage(u, usage(5)), usage(5));
  assert.equal(isAgentStateBusy(status()), false);
  assert.equal(isAgentStateBusy(status({ isStreaming: true }, false)), false);
  for (const field of ["isStreaming", "isPromptRunning", "isCompacting"]) assert.equal(isAgentStateBusy(status({ [field]: true })), true);
  for (const [sid, run, mount, expected] of [["s", 2, 3, true], ["s", 1, 3, false], ["other", 2, 3, false], ["s", 2, 4, false]]) {
    assert.equal(isCurrentAgentRead(read, sid, run, mount), expected);
  }
});

test("transcript identity and pane-local bounded notice deduplication", () => {
  for (const matches of [hasSameTranscriptIdentity, hasTranscriptMessage]) {
    for (const [message, expected] of [[assistant(100), true], [assistant(101), false], [user("same time", 100), false], [{ role: "assistant", content: [] }, false]]) {
      assert.equal(matches([assistant(100)], message), expected);
    }
  }
  const left = new Set(), right = new Set();
  for (const pane of [left, right]) { assert.equal(recordShownNoticeId(pane, "startup"), true); assert.equal(recordShownNoticeId(pane, "startup"), false); }
  for (let i = 0; i < 200; i++) assert.equal(recordShownNoticeId(left, String(i)), true);
  assert.equal(left.size, 200);
  assert.equal(recordShownNoticeId(left, "startup"), true);
  assert.equal(recordShownNoticeId(right, "startup"), false);
  let state = { visible: [], pending: [] };
  for (const id of ["a", "b", "c", "d", "e", "f", "g"]) state = noticeReducer(state, { type: "add", notice: { id, message: id, type: "info" } });
  assert.deepEqual(state.pending.map(({ id }) => id), ["f", "g"]);
  assert.equal(state.visible[0].exiting, true);
  state = noticeReducer(state, { type: "remove", id: "a" });
  assert.equal(state.visible[0].exiting, true);
  assert.deepEqual(state.visible.map(({ id }) => id), ["b", "c", "d", "e", "f"]);
});

test("the notice countdown waits on a hidden page and survives closing another notice", async (t) => {
  const f = await opened(t);
  const show = (visibilityState) => { f.document.visibilityState = visibilityState; f.document.dispatchEvent(new Event("visibilitychange")); return f.flush(); };
  const shown = () => f.get().notices.filter(({ exiting }) => !exiting).map(({ message }) => message);
  for (const id of ["a", "b", "c"]) f.get().addNotice({ id, message: id });
  await f.flush();
  await f.flush(3000);
  await show("hidden"); await f.flush(60_000); await show("visible");
  assert.deepEqual(shown(), ["a", "b", "c"]);
  f.get().dismissNotice("b"); await f.flush();
  assert.deepEqual(shown(), ["a", "c"]);
  await f.flush(120);
  assert.deepEqual(f.get().notices.map(({ id }) => id), ["a", "c"]);
  await f.flush(1999);
  assert.deepEqual(shown(), ["a", "c"]);
  await f.flush(1);
  assert.deepEqual(shown(), ["c"]);
});

test("reconnects reload persisted steps and clear stale partials", async (t) => {
  const f = await opened(t), reads = f.count("history"), tools = [{ id: "c1", name: "bash" }];
  const partial = { ...assistant(), content: [{ type: "text", text: "stale" }] };
  f.emit(evt("agent_start"));
  for (const isStreaming of [true, true, false]) {
    f.emit(evt("message_start", { message: partial }));
    assert.ok(f.get().streamState.streamingMessage);
    f.ready({ isStreaming, runningTools: tools });
    assert.equal(f.get().streamState.streamingMessage, null);
    if (isStreaming) assert.deepEqual(f.get().agentPhase, { kind: "running_tools", tools });
  }
  f.get().sessionIdRef.current = null;
  f.ready();
  assert.equal(f.count("history"), reads + 3);
  for (const empty of [[], undefined]) assert.deepEqual(handshakePhase(empty), { kind: "waiting_model" });
});

for (const late of [200, 404, 500, "offline"]) test(`reconnect supplies the first history before a late mount: ${late}`, async (t) => {
  const f = browser(t), held = Promise.withResolvers();
  f.server.history = (url) => url.searchParams.has("force") ? held.promise : Response.json(f.server.snapshot);
  f.server.live = () => Response.json(status({ systemPrompt: "mount only", queuedMessages: queue(["later"]) }));
  const view = f.mount();
  assert.equal(view.result.loading, true);
  f.transcript([user("recovered")], ["fresh"]);
  f.ready(); await f.flush();
  assert.equal(view.result.loading, false);
  assert.deepEqual(view.result.entryIds, ["fresh"]);
  if (late === "offline") held.reject(new Error("offline"));
  else held.resolve(late === 200 ? Response.json({ ...f.server.snapshot, context: context() }) : error("late", {}, late));
  await f.flush();
  assert.equal(view.result.error, null);
  assert.deepEqual(view.result.entryIds, ["fresh"]);
  if (late === 200) {
    assert.equal(view.result.systemPrompt, "mount only");
    assert.deepEqual(view.result.queuedMessages, queue(["later"]));
  }
});

for (const boundary of ["session", "branch"]) test(`ignore a late history error after changing ${boundary}`, async (t) => {
  const f = await opened(t), held = Promise.withResolvers();
  f.server.history = () => held.promise;
  f.ready();
  if (boundary === "session") f.get().sessionIdRef.current = "other";
  else await f.get().handleNavigate("another-leaf");
  held.reject(new Error("stale")); await f.flush();
  assert.equal(f.get().error, null);
});

for (const pending of [true, false]) test(`direct open reuses the forced history (pending: ${pending}) and still reads live state`, async (t) => {
  const f = browser(t);
  f.transcript([user("linked")]);
  const initialHistory = readSessionHistory(f.sid, true);
  if (!pending) await initialHistory;
  const view = f.mount({ initialHistory });
  assert.equal(f.count("live"), 1);
  await f.flush(); f.ready(); await f.flush();
  assert.equal(f.count("history"), 1);
  assert.deepEqual(Object.fromEntries(f.requests[0].url.searchParams), { force: "1", deferThinking: "1", deferMedia: "1" });
  assert.deepEqual(view.result.messages, [user("linked")]);
  f.transcript([user("missed")]);
  f.online(); f.ready(); await f.flush();
  assert.equal(f.count("history"), 2);
  assert.deepEqual(view.result.messages, [user("missed")]);
  f.transcript([user("newer")]);
  view.result.retryLoadSession(); await f.flush();
  assert.equal(f.count("history"), 3);
  assert.deepEqual(view.result.messages, [user("newer")]);
});

test("idle first handshake catches another tab’s completed write before the catalog updates", async (t) => {
  const f = browser(t);
  f.transcript([user("linked")]);
  const session = f.server.snapshot.info = { id: f.sid, cwd: f.cwd, messageCount: 1 };
  const view = f.mount({ session, initialHistory: readSessionHistory(f.sid, true) });
  await f.flush();
  assert.equal(f.count("history"), 1);
  f.transcript([user("linked"), user("missed")]);
  f.ready({ isStreaming: false }); await f.flush();
  assert.equal(f.count("history"), 2);
  assert.deepEqual(view.result.messages, [user("linked"), user("missed")]);
});

for (const gap of ["streaming", "unknown leaf", "replaced stream"]) test(`first handshake refreshes direct history: ${gap}`, async (t) => {
  const f = browser(t);
  f.mount({ initialHistory: readSessionHistory(f.sid, true) });
  await f.flush();
  if (gap === "replaced stream") f.online();
  f.ready(gap === "unknown leaf" ? { leafId: undefined } : { isStreaming: gap === "streaming" }); await f.flush();
  assert.equal(f.count("history"), 2);
});

test("a slow mount history cannot attach its parallel state read to a later run", async (t) => {
  const f = browser(t), held = Promise.withResolvers();
  f.server.history = () => f.count("history") === 1 ? held.promise : Response.json(f.server.snapshot);
  f.server.live = () => Response.json(status({ systemPrompt: "old", isCompacting: true }));
  const view = f.mount();
  f.ready(); f.emit(evt("agent_start"));
  held.resolve(Response.json(f.server.snapshot)); await f.flush();
  assert.equal(view.result.systemPrompt, null);
  assert.equal(view.result.isCompacting, false);
});

test("a reconnect settles a run that ended offline at once; an older read never replaces newer history", async (t) => {
  const f = await opened(t), final = [user(), { ...assistant(), content: [{ type: "text", text: "final" }] }];
  f.emit(evt("agent_start")); f.transcript([user()]);
  const old = f.server.history(), held = Promise.withResolvers();
  f.server.history = () => held.promise; f.ready({ isStreaming: true });
  f.transcript(final); f.server.history = () => Response.json(f.server.snapshot);
  f.ready(); await f.flush();
  assert.equal(f.get().agentRunning, false);
  assert.deepEqual(f.ends, [{ aborted: false, failed: false, subagentsActive: false }]);
  held.resolve(old); await f.flush();
  assert.deepEqual(f.get().messages, final);
});

for (const phase of ["unsent prompt", "prompt in flight", "retry", "compaction"]) test(`a reconnect keeps a run that is not over: ${phase}`, async (t) => {
  const f = browser(t), post = Promise.withResolvers();
  f.server.command = (c) => c.type === "prompt" ? post.promise : reply({});
  const view = phase === "unsent prompt" ? draft(f) : f.mount();
  if (phase !== "unsent prompt") f.ready();
  await f.flush();
  if (phase.includes("prompt")) void view.result.handleSend("keep me");
  else { f.emit(evt("agent_start")); f.server.status = status({ [phase === "retry" ? "isPromptRunning" : "isCompacting"]: true }); }
  await f.flush(); f.ready(); await f.flush();
  assert.equal(view.result.agentRunning, true);
  assert.equal(f.count("agent"), phase.includes("prompt") ? 0 : 1);
  if (phase === "unsent prompt") assert.deepEqual(f.commands().map((c) => c.type), ["prompt"]);
});

test("page restoration replaces half-open visible streams; hidden online only reconciles; unmount removes listeners", async (t) => {
  const f = await opened(t);
  for (const [target, event] of [[f.window, "pageshow"], [f.document, "visibilitychange"], [f.window, "online"]]) {
    const old = f.source;
    target.dispatchEvent(new Event(event));
    assert.equal(old.readyState, 2);
    assert.notEqual(f.source, old);
    f.ready();
  }
  f.emit(evt("agent_start"));
  const count = f.sources.length;
  f.document.visibilityState = "hidden";
  f.window.dispatchEvent(new Event("pageshow")); f.online();
  assert.equal(f.sources.length, count);
  assert.equal(f.count("agent"), 1);
  f.view.stop(); f.document.visibilityState = "visible";
  for (const [target, event] of [[f.window, "pageshow"], [f.document, "visibilitychange"], [f.window, "online"]]) target.dispatchEvent(new Event(event));
  assert.equal(f.sources.length, count);
  assert.equal(f.count("agent"), 1);
});

test("a foreground outage spans 1 s retries and ends on open before agent readiness", async (t) => {
  const f = await opened(t);
  for (let i = 0; i < 3; i++) {
    f.source.onerror();
    await f.flush(i === 2 ? 999 : 1000);
    assert.equal(f.get().reconnecting, false);
  }
  await f.flush(1);
  assert.equal(f.get().reconnecting, true);
  f.source.onopen(); await f.flush(4000);
  assert.equal(f.get().reconnecting, false);
  f.source.onerror(); await f.flush(3000);
  assert.equal(f.get().reconnecting, true, "a disconnect before ready starts a new outage");
});

for (const boundary of ["hide", "switch", "close"]) test(`a foreground outage clears on ${boundary}`, async (t) => {
  const f = await opened(t);
  f.source.onerror(); await f.flush(2000);
  if (boundary === "hide") {
    f.document.visibilityState = "hidden";
    f.document.dispatchEvent(new Event("visibilitychange"));
    f.source.onerror();
  } else if (boundary === "switch") {
    f.server.command = ({ type }) => reply(type === "set_tools" ? { sessionId: "replacement" } : []);
    await f.get().handleToolPresetChange("full");
    assert.equal(f.get().sessionIdRef.current, "replacement");
  } else f.view.update({ isVisiblePane: false });
  await f.flush(3000);
  assert.equal(f.get().reconnecting, false);
  if (boundary === "hide") {
    f.document.visibilityState = "visible";
    f.document.dispatchEvent(new Event("visibilitychange"));
    await f.flush(2999); assert.equal(f.get().reconnecting, false);
    await f.flush(1); assert.equal(f.get().reconnecting, true);
    f.document.visibilityState = "hidden";
    f.document.dispatchEvent(new Event("visibilitychange"));
    await f.flush(); assert.equal(f.get().reconnecting, false);
  }
});

test("a returning page also shows the hint when its stream stays unanswered for 3 s", async (t) => {
  const f = await opened(t);
  const wake = () => f.document.dispatchEvent(new Event("visibilitychange"));
  f.online(); await f.flush(3000);
  assert.equal(f.get().reconnecting, false, "online alone is not a disconnect");
  wake(); await f.flush(2999);
  assert.equal(f.get().reconnecting, false);
  await f.flush(1);
  assert.equal(f.get().reconnecting, true);
  f.source.onopen(); await f.flush();
  assert.equal(f.get().reconnecting, false, "an answered stream is connected, even before the agent is ready");
  wake(); f.source.onopen(); await f.flush(3000);
  assert.equal(f.get().reconnecting, false);
});

test("first agent_end only ends the turn; retry and both compaction spellings preserve the prompt", async (t) => {
  const f = await opened(t);
  await f.get().handleSend("hello");
  f.view.update({ isVisiblePane: false });
  f.emit(evt("agent_start")); f.emit(evt("agent_end"));
  assert.equal(f.get().agentRunning, true);
  assert.equal(f.source.readyState, 1);
  assert.deepEqual(f.ends, []);
  f.emit(evt("auto_retry_start", { attempt: 1, maxAttempts: 3, errorMessage: "overloaded" }));
  assert.equal(f.get().retryInfo.attempt, 1);
  f.emit(evt("agent_start")); f.emit(evt("auto_retry_end"));
  assert.equal(f.get().retryInfo, null);
  for (const prefix of ["", "auto_"]) {
    f.emit(evt(`${prefix}compaction_start`)); assert.equal(f.get().isCompacting, true);
    f.emit(evt(`${prefix}compaction_end`, { result: { tokensBefore: 20, estimatedTokensAfter: 5 } }));
    assert.equal(f.get().compactResult.tokensBefore, 20);
    assert.equal(f.get().isCompacting, false);
  }
  for (const type of ["summarization_retry_attempt_start", "summarization_retry_finished", "compaction_end", "auto_compaction_end"]) {
    const event = evt("summarization_retry_scheduled", { attempt: 2, maxAttempts: 3, delayMs: 4000, errorMessage: "503 overloaded" });
    assert.deepEqual(toClientAgentEvent(event), event);
    f.emit(event); assert.deepEqual(f.get().retryInfo, { attempt: 2, maxAttempts: 3, errorMessage: "503 overloaded" });
    f.emit(evt(type)); assert.equal(f.get().retryInfo, null);
  }
  f.emit(evt("agent_settled")); assert.deepEqual(f.ends, []);
  f.emit(evt("prompt_done")); f.emit(evt("prompt_done"));
  assert.equal(f.get().agentRunning, false);
  assert.deepEqual(f.ends, [{ aborted: false, failed: false, subagentsActive: false }]);
  assert.equal(f.source.readyState, 1, "idle grace starts only after logical completion");
});

for (const outcome of ["busy", "aborted", "failed", "children", "run", "session", "unmount", "http", "network"]) test(`reconcile from a missed terminal event: ${outcome}`, async (t) => {
  const f = await opened(t), pending = Promise.withResolvers();
  f.server.agent = (full) => full ? Response.json(status({ systemPrompt: "updated" })) : pending.promise;
  f.emit(evt("agent_start")); f.emit(evt("compaction_start")); f.online();
  const request = f.requests.at(-1);
  assert.equal(request.url.searchParams.get("systemPrompt"), "0");
  if (outcome === "run") { f.ready({ isStreaming: true }); f.emit(evt("agent_start")); }
  if (outcome === "session") f.get().sessionIdRef.current = "other";
  if (outcome === "unmount") f.view.stop();
  if (outcome === "network") pending.reject(new Error("offline"));
  else pending.resolve(outcome === "http" ? error("unavailable") : Response.json(status({ isPromptRunning: outcome === "busy", contextUsage: usage(3), lastRunAborted: outcome === "aborted", lastRunFailed: outcome === "failed", subagentsActive: outcome === "children" })));
  await f.flush();
  const idle = ["aborted", "failed", "children"].includes(outcome), accepted = idle || outcome === "busy";
  assert.equal(f.get().agentRunning, !idle);
  assert.equal(f.get().isCompacting, !accepted);
  assert.deepEqual(f.get().contextUsage, accepted ? usage(3) : null);
  assert.equal(f.count("agent"), idle ? 2 : 1);
  assert.deepEqual(f.ends, idle ? [{ aborted: outcome === "aborted", failed: outcome === "failed", subagentsActive: outcome === "children" }] : []);
  assert.equal(f.get().systemPrompt, idle ? "updated" : null);
  if (idle) { f.ready(); f.emit(evt("message_end", { message: assistant() })); assert.deepEqual(f.get().messages, []); }
});

test("an idle read cannot end a prompt whose POST is unanswered", async (t) => {
  const f = await opened(t), post = Promise.withResolvers();
  f.server.status = status({ lastRunFailed: true });
  f.server.command = () => post.promise;
  const sending = f.get().handleSend("keep me"); await f.flush();
  f.online(); await f.flush(15_000); f.ready(); await f.flush();
  assert.equal(f.get().agentRunning, true); assert.deepEqual(f.ends, []);
  post.resolve(reply({})); await sending;
  f.emit(evt("agent_start")); f.emit(evt("agent_settled")); f.emit(evt("prompt_done"));
  assert.deepEqual(f.ends.map((end) => end.failed), [false]);
});

for (const [during, text] of [["state", "hello"], ["history", "hello"], ["settlement poll", "/command"]]) test(`a run start voids an older idle read: ${during}`, async (t) => {
  const f = await opened(t), held = Promise.withResolvers();
  await f.get().handleSend(text); // Its prompt_done is lost, so a new run keeps this run id.
  f.server.status = status({ lastRunFailed: true });
  if (during === "history") f.server.history = () => held.promise.then(() => Response.json(f.server.snapshot));
  else f.server.agent = () => held.promise.then(() => Response.json(f.server.status));
  if (during === "settlement poll") await f.flush(800); else { f.online(); await f.flush(); }
  f.emit(evt("agent_start"));
  held.resolve(); await f.flush();
  assert.equal(f.get().agentRunning, true); assert.deepEqual(f.ends, []);
  if (during === "settlement poll") { await f.flush(600); assert.equal(f.ends.length, 1, "it keeps polling with fresh reads"); }
});

test("a run start voids an older delivery check, which leaves the prompt to the next one", async (t) => {
  const f = await opened(t), held = Promise.withResolvers();
  f.server.command = () => { throw new TypeError("offline"); };
  await f.get().handleSend("keep me");
  f.server.history = (url) => url.searchParams.has("force") ? held.promise : Response.json(f.server.snapshot);
  f.online(); await f.flush();
  f.ready({ isStreaming: true });
  held.resolve(Response.json(f.server.snapshot)); await f.flush();
  assert.deepEqual(f.restored, []); assert.deepEqual(f.ends, []); assert.equal(f.get().agentRunning, true);
  f.server.history = () => Response.json(f.server.snapshot);
  f.online(); await f.flush(); assertRestored(f);
});

test("parallel settlements of a returned prompt report one end, never a finished task", async (t) => {
  const f = await opened(t), held = Promise.withResolvers();
  f.server.status = status({ lastRunAborted: false, lastRunFailed: false });
  f.server.command = () => { throw new TypeError("offline"); };
  await f.get().handleSend("keep me");
  let reloads = 0;
  f.server.history = (url) => !url.searchParams.has("force") && ++reloads === 1 ? held.promise : Response.json(f.server.snapshot);
  f.online(); await f.flush(); assertRestored(f);
  f.ready(); await f.flush(); // Settles first, without the record of the returned prompt.
  held.resolve(Response.json(f.server.snapshot)); await f.flush(800);
  assert.equal(f.get().agentRunning, false); assertRestored(f);
  assert.deepEqual(f.ends, [{ aborted: true, failed: false, subagentsActive: false }]);
});

for (const [server, state] of [["no runtime", undefined], ["a runtime that ran nothing", {}]]) for (const [name, last, aborted, failed] of [
  ["error", { ...assistant(), stopReason: "error", errorMessage: "quota" }, false, true],
  ["abort text", { ...assistant(), stopReason: "error", errorMessage: "Request was aborted." }, true, true],
  ["finished", { ...assistant(), stopReason: "stop" }, false, false],
  ["cut off in a tool", { ...assistant(), stopReason: "toolUse" }, true, false],
  ["no reply", user("next", 3), true, false],
]) test(`the history tells how the run ended: ${server}, ${name}`, async (t) => {
  const f = await opened(t);
  f.server.status = status(state);
  f.emit(evt("agent_start"));
  f.transcript([user(), { ...assistant(), stopReason: "stop" }, last]);
  f.online(); await f.flush();
  assert.equal(f.get().agentRunning, false);
  assert.deepEqual(f.ends, [{ aborted, failed, subagentsActive: false }]);
});

test("terminal events carry a failed run to the page", async (t) => {
  const f = await opened(t);
  f.emit(evt("agent_start")); f.emit(evt("agent_settled", { failed: true }));
  await f.get().handleSend("hello"); f.emit(evt("prompt_done", { failed: true }));
  assert.deepEqual(f.ends.map((end) => end.failed), [true, true]);
});

test("only a reader who scrolled up asks for history down to the loaded end", async (t) => {
  const f = await opened(t, {}, (f) => f.transcript([user("1"), user("2")]));
  const anchor = () => f.requests.filter((r) => r.kind === "history").at(-1).url.searchParams.get("anchor");
  f.emit(evt("agent_start")); f.emit(evt("message_end", { message: assistant() })); f.emit(evt("agent_end"));
  assert.equal(anchor(), null);
  f.get().isNearBottomRef.current = false; f.emit(evt("agent_end"));
  assert.equal(anchor(), "2", "the last persisted entry, not the live tail");
});

test("an unsent prompt keeps an existing session reconnecting; a draft without a session opens no stream", async (t) => {
  const f = await opened(t);
  f.source.onerror();
  const sending = f.get().handleSend("keep me"); await f.flush();
  f.source.onerror(); await sending; f.view.flush();
  assertRestored(f); assert.equal(f.get().agentRunning, false); assert.deepEqual(f.commands(), []);
  const count = f.sources.length;
  await f.flush(1000); assert.equal(f.sources.length, count + 1);
  f.ready(); f.view.stop();

  f.server.create = () => { throw new TypeError("offline"); };
  const fresh = draft(f); await fresh.result.handleSend("keep me"); await f.flush(5000);
  assert.equal(f.sources.length, count + 1);
});

test("a session deleted elsewhere ends read-only on the reconnect that reports it", async (t) => {
  const f = await opened(t, {}, (f) => f.transcript([user()])), { messages } = f.get();
  f.server.history = () => error("gone", {}, 404);
  f.source.onerror(); await f.flush(1000);
  f.emit(evt("session_ended", { sessionId: f.sid, deleted: true }));
  const count = f.sources.length; await f.flush(5000);
  assert.equal(f.sources.length, count);
  assert.equal(f.get().sessionEnded && f.get().sessionDeleted, true);
  assert.equal(f.get().messages, messages);
});

for (const edge of ["same run", "new run", "session", "unmount", "404"]) test(`agent_end live reload fence: ${edge}`, async (t) => {
  const f = await opened(t), pending = Promise.withResolvers();
  f.server.agent = () => pending.promise;
  f.emit(evt("agent_start")); await f.get().handleSteer("queue me"); f.emit(evt("agent_end"));
  if (edge === "new run") f.emit(evt("agent_start"));
  if (edge === "session") f.get().sessionIdRef.current = "other";
  if (edge === "unmount") f.view.stop();
  pending.resolve(edge === "404" ? error("gone") : Response.json(status({ systemPrompt: "live", queuedMessages: queue(["queued"]), contextUsage: usage(12) })));
  await f.flush();
  assert.equal(f.get().systemPrompt, edge === "same run" ? "live" : null);
  assert.deepEqual(f.get().queuedMessages, edge === "same run" ? queue(["queued"]) : queue());
});

test("out-of-order usage fences only applied replies; active time merges by max and session", async (t) => {
  const f = await opened(t, {}, (f) => { f.transcript([user()]); f.server.snapshot.totalActiveMs = 20; });
  const delayed = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  f.server.agent = () => delayed.shift().promise;
  f.emit(evt("agent_start"));
  const [first, second, third] = delayed;
  f.emit(evt("agent_end")); f.emit(evt("agent_end")); f.emit(evt("agent_end"));
  third.resolve(error("offline")); second.resolve(Response.json(status({ contextUsage: usage(50), totalActiveMs: 22 })));
  await f.flush();
  first.resolve(Response.json(status({ contextUsage: usage(1), totalActiveMs: 30 })));
  await f.flush();
  assert.deepEqual(f.get().contextUsage, usage(50)); assert.equal(f.get().sessionStats.totalActiveMs, 30);
  f.get().setData({ ...f.server.snapshot, sessionId: "another", totalActiveMs: 25 }); f.view.flush();
  assert.equal(f.get().sessionStats.totalActiveMs, 25);
});

for (const response of ["network", "http", "compacting", "children", "idle", "streaming"]) test(`grace does not revive an unmounted stream: ${response}`, async (t) => {
  const f = await opened(t), hold = Promise.withResolvers();
  f.server.agent = () => hold.promise;
  f.emit(evt("agent_start")); f.view.update({ isVisiblePane: false }); f.emit(evt("agent_settled"));
  await f.flush(30_000);
  assert.equal(f.count("agent"), 1);
  f.view.stop();
  if (response === "network") hold.reject(new Error("offline"));
  else hold.resolve(response === "http" ? error() : Response.json(status({ isCompacting: response === "compacting", subagentsActive: response === "children", isStreaming: response === "streaming" }, response !== "idle")));
  await f.flush(); await f.flush(30_000);
  assert.equal(f.count("agent"), 1); assert.equal(f.source.readyState, 2); assert.equal(f.get().agentRunning, false);
});

test("mounted grace retries after 600 ms, keeps child work alive, then closes idle SSE", async (t) => {
  const f = await opened(t);
  f.server.agent = () => f.count("agent") === 1 ? error() : Response.json(f.server.status);
  f.emit(evt("agent_start")); f.view.update({ isVisiblePane: false }); f.emit(evt("agent_settled"));
  await f.flush(30_000); await f.flush(599); assert.equal(f.count("agent"), 1);
  f.server.status = status({ subagentsActive: true });
  await f.flush(1); assert.equal(f.count("agent"), 2); assert.equal(f.source.readyState, 1);
  f.server.status = status(); await f.flush(30_000); assert.equal(f.source.readyState, 2);
});

test("nested bash events keep codemode as the live step and still notify file changes", async (t) => {
  const ended = [];
  const f = await opened(t, { onToolEnd: (name) => ended.push(name) });
  f.ready({ isStreaming: true });
  f.emit(evt("tool_execution_start", { toolCallId: "script", toolName: "codemode" }));
  for (const suffix of ["start", "update", "end"]) {
    const event = toClientAgentEvent(evt(`tool_execution_${suffix}`, {
      toolCallId: "child", parentToolCallId: "script", toolName: "bash", partialResult: { content: ["output"] },
    }));
    if (event) f.emit(event);
    assert.deepEqual(f.get().agentPhase.tools.map((tool) => tool.name), ["codemode"]);
  }
  assert.deepEqual(ended, ["bash"]);
});

test("tool progress batches one paint, preserves labels and elapsed clocks, and drops completed or disconnected tools", async (t) => {
  const f = await opened(t);
  const tool = (suffix, id, props) => evt(`tool_execution_${suffix}`, { toolCallId: id, toolName: "bash", ...props });
  const start = toClientAgentEvent(tool("start", "a", { toolName: "agy_tool", args: { title: "pi agent: review", kind: "other", prompt: "long" } }));
  f.ready({ isStreaming: true }); f.emit(start);
  assert.deepEqual(f.get().agentPhase.tools.map((v) => v.label), ["pi agent: review"]);
  // A reconnect mid-call names the tool first, then replays its start.
  f.ready({ isStreaming: true, runningTools: [{ id: "a", name: "agy_tool" }] });
  f.emit({ ...start, elapsedMs: 5 }); f.emit(tool("start", "b"));
  assert.deepEqual(f.get().agentPhase.tools.map((v) => v.label), ["pi agent: review", "bash"]);
  for (const [id, value] of [["p", "old"], ["b", "ended"], ["p", "latest"], ["c", "other"]]) f.emit(tool("update", id, { partialResult: { content: [value] } }));
  f.emit(tool("end", "b", { durationMs: 215 })); assert.equal(f.frames.size, 1); assert.equal(f.get().activeToolResults.size, 0);
  f.paint(); assert.deepEqual([...f.get().activeToolResults].map(([id, result]) => [id, result.content]), [["p", ["latest"]], ["c", ["other"]]]);
  f.ready({ isStreaming: true });
  assert.deepEqual(f.get().agentPhase, { kind: "waiting_model" });
});

test("scroll to latest reattaches streaming follow immediately; scrolling up detaches", async (t) => {
  const f = await opened(t, { deferInitialScroll: true }), calls = [];
  const container = Object.assign(new EventTarget(), { scrollTop: 100, scrollHeight: 1500, clientHeight: 500, scrollTo({ top, behavior }) { calls.push([top, behavior]); if (behavior === "instant") this.scrollTop = top; } });
  f.get().scrollContainerRef.current = container;
  f.get().setMessages([user()]); f.view.flush();
  f.emit(evt("agent_start")); f.get().scrollToLatest();
  container.scrollHeight = 2100; container.scrollTop = 300; container.dispatchEvent(new Event("scroll"));
  assert.equal(f.get().isNearBottomRef.current, true);
  f.get().setMessages([user(), assistant()]); f.view.flush();
  assert.deepEqual(calls, [[1000, "smooth"], [1600, "instant"]]);
  container.scrollTop -= 250; container.dispatchEvent(new Event("scroll")); assert.equal(f.get().isNearBottomRef.current, false);
});

for (const pending of [false, true, "deleted", "session", "unmount"]) test(`shutdown keeps and recovers read-only history: ${pending}`, async (t) => {
  const f = await opened(t, {}, (f) => f.transcript([custom("one")], ["1"], { hasMore: true }));
  const held = Promise.withResolvers(), reads = f.count("history"), before = f.get().messages;
  if (pending === true) f.server.history = () => held.promise;
  f.transcript([custom("one"), custom("two")]); f.emit(evt("message_end", { message: custom("two") }));
  if (pending === true) await f.flush();
  f.transcript([custom("one"), custom("two"), custom("shutdown")], ["1", "2", "3"], { hasMore: true });
  f.server.history = () => pending === "deleted" ? error("gone", {}, 404) : ["session", "unmount"].includes(pending) ? held.promise : Response.json(f.server.snapshot);
  const source = f.source;
  f.emit(evt("session_ended", { sessionId: "unrelated" })); assert.equal(f.get().sessionEnded, false);
  f.emit(evt("session_ended", { sessionId: f.sid }));
  if (pending === "session") f.get().sessionIdRef.current = "other";
  if (pending === "unmount") f.view.stop();
  held.resolve(Response.json(f.server.snapshot)); await f.flush();
  assert.equal(f.get().sessionEnded, true); assert.equal(source.readyState, 2);
  if (["deleted", "session", "unmount"].includes(pending)) assert.equal(f.get().messages, before);
  else assert.deepEqual(f.get().entryIds, ["1", "2", "3"]);
  assert.equal(f.count("history"), reads + (pending === true ? 2 : 1));
  assert.equal(f.requests.filter((r) => r.kind === "history").at(-1).url.searchParams.get("anchor"), "1");
  source.emit(evt("agent_start")); f.online(); await f.flush(); assert.equal(f.get().agentRunning, false);
  assert.equal(f.count("command"), 0);
  if (pending === "deleted") { f.get().retryLoadSession(); await f.flush(); assert.equal(f.get().messages, before); }
});

test("ended-pane callers cannot post, but a second or reopened pane for the same session can", async (t) => {
  const f = await opened(t), other = f.mount({ isVisiblePane: false });
  f.emit(evt("session_ended", { sessionId: f.sid }));
  await f.get().handleModelChange("test", "new"); await f.get().handleThinkingLevelChange("high"); await f.get().handleToolPresetChange("full");
  await f.get().handleCompact(); await f.get().handleSend("text"); await f.get().handleFork("1"); await f.get().handleFork("1", undefined, undefined, true);
  await f.get().loadTools(f.sid); await f.get().handleBuiltinSlashCommand("/reload");
  assert.equal(await f.get().handleNavigate("1"), false); assert.deepEqual(f.commands(), []);
  assert.equal(f.get().thinkingLevel, "medium");
  f.server.command = () => reply({ provider: "test", id: "new" });
  await other.result.handleModelChange("test", "new");
  f.view.stop(); const reopened = f.mount(); f.ready(); await f.flush(); await reopened.result.handleSend("again");
  assert.deepEqual(f.commands().map((c) => c.type), ["set_model", "prompt"]);
});

for (const boundary of ["burst", "run", "branch", "session", "unmount"]) test(`idle refresh preserves loaded pages and fences stale history: ${boundary}`, async (t) => {
  const f = await opened(t, {}, (f) => f.transcript([custom("1"), custom("2")])), held = Promise.withResolvers(), reads = f.count("history");
  f.server.history = () => held.promise;
  f.emit(evt("message_end", { message: custom("hidden", false) })); await f.flush(); assert.equal(f.count("history"), reads);
  if (boundary === "burst") f.get().retryLoadSession();
  f.emit(evt("message_end", { message: custom("3", 1) })); await f.flush();
  if (boundary === "run") f.emit(evt("agent_start"));
  if (boundary === "branch") await f.get().handleNavigate("2");
  if (boundary === "session") f.get().sessionIdRef.current = "other";
  if (boundary === "unmount") f.view.stop();
  if (boundary === "burst") {
    f.emit(evt("message_end", { message: custom("4") })); f.emit(evt("message_end", { message: custom("5") }));
    await f.flush(); assert.equal(f.count("history"), reads + 2);
  }
  f.transcript([custom("2"), custom("3"), custom("4"), custom("5")], ["2", "3", "4", "5"], { hasMore: true });
  held.resolve(Response.json(f.server.snapshot)); f.server.history = () => Response.json(f.server.snapshot); await f.flush();
  assert.deepEqual(f.get().entryIds, boundary === "burst" ? ["1", "2", "3", "4", "5"] : ["1", "2"]);
  assert.equal(f.count("history"), reads + (boundary === "burst" ? 3 : 1));
});

test("older page requests share one cursor until render; failed, changed leaf or changed session can retry", async (t) => {
  const f = await opened(t), page = Promise.withResolvers(), pageContext = context([user()], ["C1"], { hasMore: true });
  f.server.page = () => page.promise;
  const load = (cursor, leaf = "leaf", sid = f.sid) => f.get().loadContext(sid, leaf, cursor);
  const first = load("C0"); assert.equal(load("C0"), first); assert.equal(f.get().isOlderPageRequested(f.sid, "leaf", "C0"), true);
  page.resolve(Response.json({ context: pageContext })); assert.deepEqual(await first, pageContext); assert.equal(load("C0"), first);
  f.view.flush(); assert.equal(f.get().isOlderPageRequested(f.sid, "leaf", "C0"), false);
  f.server.page = () => error();
  await load("C0"); await load("C1"); await load("C1");
  f.server.page = () => Promise.withResolvers().promise;
  load("C1"); load("C1", "other-leaf"); load("C1", "other-leaf", "other");
  assert.equal(f.count("page"), 7);
});

for (const outcome of ["success", "running", "image failure", "cancelled", "failed"]) test(`fork saves its draft before switching: ${outcome}`, async (t) => {
  const f = browser(t), copy = `copy-${f.sid}`, promoted = [], media = Promise.withResolvers();
  const view = f.mount({ onSessionForked: (id) => promoted.push([id, getDraft(id)]) }); f.ready(); await f.flush();
  f.server.command = () => outcome === "failed" ? error() : reply(outcome === "cancelled" ? { cancelled: true } : { newSessionId: copy });
  let reads = 0;
  const pending = view.result.handleFork("entry", "Fork of source", async () => ({ value: "try again", images: (++reads, await media.promise.catch(() => [])) }), outcome === "running");
  await f.flush(); assert.deepEqual(promoted, []);
  if (outcome === "image failure") media.reject(new Error("missing image")); else media.resolve([image]);
  await pending;
  assert.deepEqual(f.commands(), [{ ...(outcome === "running" ? { type: "fork_branch", before: true } : { type: "fork" }), entryId: "entry", name: "Fork of source" }]);
  if (["cancelled", "failed"].includes(outcome)) { assert.equal(reads, 0); assert.deepEqual(promoted, []); }
  else assert.deepEqual(promoted, [[copy, { value: "try again", images: outcome === "image failure" ? [] : [image] }]]);
});

function seedEdit(f) { setDraft(f.sid, { value: "draft", images: [] }); setDraftEditTarget(f.sid, "target"); }

test("edit selection follows successful restoration, survives remount, and is draft-keyed", async (t) => {
  const f = await opened(t, {}, seedEdit);
  assert.equal(f.get().editEntryId, "target");
  f.input.current.replaceMessage = async () => false;
  await f.get().handleEditContent(user(), "refused"); assert.equal(getDraftEditTarget(f.sid), "target");
  f.input.current.replaceMessage = async (_message, accept) => accept();
  await f.get().handleEditContent(user(), "new"); f.view.flush(); assert.equal(f.get().editEntryId, "new");
  const hold = Promise.withResolvers(); f.input.current.replaceMessage = async (_message, accept) => { await hold.promise; assert.equal(accept(), false); };
  const late = f.get().handleEditContent(user(), "late"); f.view.stop(); hold.resolve(); await late;
  const mounted = f.mount(); assert.equal(mounted.result.editEntryId, "new");
  setDraftEditTarget("other", "other-target"); mounted.result.cancelEdit(); assert.equal(getDraftEditTarget(f.sid), undefined); assert.equal(getDraftEditTarget("other"), "other-target");
  mounted.stop(); setDraft(f.sid, { value: "", images: [] }); setDraftEditTarget(f.sid, "stale"); assert.equal(f.mount().result.editEntryId, null);
});

for (const scenario of ["busy", "cancelled", "rejected", "edited", "/compact", "!pwd"]) test(`history edit navigates before submitting or restores the draft: ${scenario}`, async (t) => {
  const f = await opened(t, {}, seedEdit);
  if (scenario === "busy") f.view.update({ sessionRunning: true });
  f.server.command = (c) => c.type === "navigate_tree" && scenario === "cancelled" ? reply({ cancelled: true }) : c.type === "prompt" && scenario === "rejected" ? rejection() : reply({});
  const message = ["/compact", "!pwd"].includes(scenario) ? scenario : "edited";
  const images = scenario === "rejected" ? attached : undefined;
  await f.get().handleSend(message, images); await f.flush();
  assert.deepEqual(f.commands().map((c) => c.type), scenario === "busy" ? [] : scenario === "cancelled" ? ["navigate_tree"] : ["navigate_tree", message.startsWith("!") ? "bash" : "prompt"]);
  assert.equal(getDraftEditTarget(f.sid), ["busy", "cancelled"].includes(scenario) ? "target" : undefined);
  if (["busy", "cancelled", "rejected"].includes(scenario)) { assertRestored(f, message, images && [image]); assert.deepEqual(f.get().messages, []); }
  else assert.deepEqual(f.restored, []);
});

const failedReply = { ...assistant(), stopReason: "error", errorMessage: "503" };
async function readPrompt(message) {
  const { getUserMessageText, getUserMessageDraftImages } = await jitiJsx.import("@/components/ChatInput.tsx");
  return { value: getUserMessageText(message), images: await getUserMessageDraftImages(message) };
}

for (const outcome of ["sent", "cancelled", "rejected"]) test(`Retry branches once and never restores over the draft: ${outcome}`, async (t) => {
  const skill = '<skill name="review" location="/s/SKILL.md">\nReferences are relative to /s.\n\nBody\n</skill>\n\nthe diff';
  const prompt = user([{ type: "text", text: skill }, { type: "image", ...image }]);
  const f = await opened(t, {}, (f) => f.transcript([prompt, failedReply], ["u", "a"]));
  setDraft(f.sid, { value: "typed meanwhile", images: [] });
  f.server.page = () => Response.json({ context: context() });
  f.server.command = (c) => c.type === "navigate_tree" ? reply({ cancelled: outcome === "cancelled" })
    : outcome === "rejected" ? rejection() : reply({});
  const retry = () => f.get().handleRetry("u", readPrompt);
  await Promise.all([retry(), retry()]);
  await f.flush();
  const expected = [{ type: "navigate_tree", targetId: "u" }];
  if (outcome !== "cancelled") {
    assert.equal(f.requests.find((r) => r.kind === "page").url.searchParams.get("before"), "u");
    expected.push({ type: "prompt", message: "/skill:review the diff", images: [{ type: "image", ...image }] });
  }
  assert.deepEqual(f.commands(), expected);
  assert.deepEqual(f.restored, []);
  assert.equal(getDraft(f.sid).value, "typed meanwhile");
  assert.equal(f.get().editEntryId, null);
});

for (const busy of [false, true]) test(`Continue and composer sends cannot race Retry navigation (another run: ${busy})`, async (t) => {
  const f = await opened(t, {}, (f) => f.transcript([user(), failedReply], ["u", "a"]));
  const hold = Promise.withResolvers();
  f.server.page = () => hold.promise;
  const retry = f.get().handleRetry("u", readPrompt);
  await f.flush();
  assert.equal(f.count("page"), 1);
  setDraft(f.sid, { value: "typed meanwhile", images: [] });
  await f.get().handleSend("chat.continuePromptError");
  assert.deepEqual(f.restored, []);
  assert.equal(getDraft(f.sid).value, "typed meanwhile");
  // ChatInput clears a submitted draft before calling handleSend.
  setDraft(f.sid, { value: "", images: [] });
  await f.get().handleSend("my draft", attached);
  assertRestored(f, "my draft", [image]);
  assert.deepEqual(f.commands().map((c) => c.type), ["navigate_tree"]);
  if (busy) f.emit(evt("agent_start"));
  hold.resolve(Response.json({ context: context() }));
  await retry;
  assert.deepEqual(f.commands().filter((c) => c.type === "prompt").map((c) => c.message), busy ? [] : ["keep me"]);
});

test("Retry reloads server history if another tab completes a run during the context read", async (t) => {
  const f = await opened(t, {}, (f) => f.transcript([user(), failedReply], ["u", "a"]));
  const hold = Promise.withResolvers();
  f.server.page = () => hold.promise;
  const retry = f.get().handleRetry("u", readPrompt);
  await f.flush();
  assert.equal(f.count("page"), 1);
  f.emit(evt("agent_start"));
  f.transcript([user("other tab"), assistant()], ["other", "done"]);
  f.emit(evt("agent_end"));
  f.emit(evt("agent_settled"));
  hold.resolve(Response.json({ context: context() }));
  await retry;
  await f.flush();
  assert.deepEqual(f.commands().map((c) => c.type), ["navigate_tree"]);
  assert.equal(f.get().activeLeafId, "done");
  assert.deepEqual(f.get().messages, f.server.snapshot.context.messages);
});

for (const failReload of [false, true]) test(`Retry context failure blocks sends until the current server branch loads (reload fails: ${failReload})`, async (t) => {
  const parent = user("prior");
  const f = await opened(t, {}, (f) => f.transcript([parent, user(), failedReply], ["p", "u", "a"]));
  const hold = Promise.withResolvers();
  f.server.page = () => error("context failed", {}, 500);
  f.server.history = () => hold.promise;
  const retry = f.get().handleRetry("u", readPrompt);
  await f.flush();
  await f.get().handleSend("blocked");
  assertRestored(f, "blocked");
  f.transcript([parent], ["p"]);
  hold.resolve(failReload ? error("reload failed", {}, 503) : Response.json(f.server.snapshot));
  await retry;
  await f.flush();
  assert.ok(f.get().notices.some((n) => n.type === "error" && n.message.includes("500")));
  if (failReload) {
    assert.equal(f.get().data, null);
    assert.match(f.get().error, /503/);
    await f.get().handleSend("still blocked");
    f.server.history = () => Response.json(f.server.snapshot);
    f.get().retryLoadSession();
    await f.flush();
  }
  assert.deepEqual(f.commands().map((c) => c.type), ["navigate_tree"]);
  assert.equal(f.get().activeLeafId, "p");
  assert.deepEqual(f.get().messages, [parent]);
  assert.deepEqual(f.get().entryIds, ["p"]);
  await f.get().handleSend("new prompt");
  assert.equal(f.commands().at(-1).message, "new prompt");
});

test("an idle custom message during Retry resync refreshes history and unlocks sending", async (t) => {
  const f = await opened(t, {}, (f) => f.transcript([user(), failedReply], ["u", "a"]));
  const hold = Promise.withResolvers();
  f.server.page = () => error("context failed", {}, 500);
  f.server.history = () => hold.promise;
  const retry = f.get().handleRetry("u", readPrompt);
  await f.flush();
  const message = custom("extension");
  f.transcript([message], ["ext"]);
  f.server.history = () => Response.json(f.server.snapshot);
  f.emit(evt("message_end", { message }));
  hold.resolve(Response.json({ ...f.server.snapshot, context: context(), leafId: null }));
  await retry;
  await f.flush();
  assert.deepEqual(f.get().messages, [message]);
  assert.equal(f.get().activeLeafId, "ext");
  await f.get().handleSend("new prompt");
  assert.equal(f.commands().at(-1).message, "new prompt");
});

for (const edge of ["missing image", "session", "new turn", "busy"]) test(`Retry rechecks the failed prompt after loading images: ${edge}`, async (t) => {
  const deferred = { type: "image", source: { type: "url", url: "/image" } };
  const prompt = edge === "missing image" ? user([...deliveredImage.content, deferred]) : deliveredImage;
  const f = await opened(t, {}, (f) => f.transcript([prompt, failedReply], ["u", "a"]));
  const hold = Promise.withResolvers();
  f.server.agent = () => error();
  const retry = f.get().handleRetry("u", async (message) => { await hold.promise; return readPrompt(message); });
  if (edge === "session") f.get().sessionIdRef.current = "elsewhere";
  if (edge === "new turn") { f.get().setMessages((messages) => [...messages, user("new")]); f.view.flush(); }
  if (edge === "busy") f.emit(evt("agent_start"));
  hold.resolve(); await retry; await f.flush();
  assert.deepEqual(f.commands(), []);
  if (edge === "missing image") assert.ok(f.get().notices.some((notice) => notice.message === "files.imageLoadError"));
});

test("all streaming entrances preserve pending edits; missing cwd is a banner on every dispatch path", async (t) => {
  const f = await opened(t, {}, seedEdit);
  const actions = () => [f.get().handleSteer, f.get().handleFollowUp, (text, images) => f.get().handlePromptWithStreamingBehavior(text, "steer", images), (text, images) => f.get().handlePromptWithStreamingBehavior(text, "followUp", images)];
  for (const action of actions()) await action("keep me", attached);
  assert.equal(f.restored.length, 4); assert.deepEqual(f.commands(), []); assert.equal(getDraftEditTarget(f.sid), "target");
  f.get().cancelEdit(); f.server.command = () => rejection({ reason: "cwd-missing", cwd: "/removed" });
  for (const action of [...actions(), f.get().handleSend]) {
    f.restored.length = 0; await action("keep me", attached); await f.flush();
    assertRestored(f, "keep me", [image]); assert.equal(f.get().missingCwd, "/removed"); assert.deepEqual(f.get().notices, []);
  }
});

for (const boundary of ["agent", "bash", "sidebar", "compact", "cancelled", "aborted", "error", "concurrent", "no-context", "session", "unmount", "success"]) test(`navigation admission and result: ${boundary}`, async (t) => {
  let navigate;
  const f = await opened(t, { onBranchDataChange: (_tree, _leaf, callback) => { navigate = callback; } });
  if (boundary === "agent") f.emit(evt("agent_start"));
  if (boundary === "bash") f.emit(bash());
  if (boundary === "sidebar") f.view.update({ sessionRunning: true });
  if (boundary === "compact") f.emit(evt("compaction_start"));
  const blocked = ["agent", "bash", "sidebar", "compact"].includes(boundary), hold = Promise.withResolvers();
  f.server.command = () => hold.promise;
  const moving = navigate("target");
  if (blocked || boundary === "concurrent") assert.equal(await f.get().handleNavigate("other"), false);
  if (boundary === "session") f.get().sessionIdRef.current = "elsewhere";
  if (boundary === "unmount") f.view.stop();
  if (boundary === "no-context") f.server.page = () => error();
  hold.resolve(boundary === "error" ? error() : reply({ cancelled: boundary === "cancelled", aborted: boundary === "aborted" }));
  assert.equal(await moving, ["success", "concurrent"].includes(boundary));
  assert.equal(f.count("command"), blocked ? 0 : 1);
  if (!blocked) assert.deepEqual(f.commands()[0], { type: "navigate_tree", targetId: "target" });
});

for (const race of ["unmount during create", "unmount during SSE", "startup error", "visible", "hidden", "stop unsent"]) test(`first draft prompt and readiness: ${race}`, async (t) => {
  const f = browser(t), created = Promise.withResolvers(), promoted = [];
  f.server.create = () => created.promise;
  const view = draft(f, { isVisiblePane: race !== "hidden", onSessionCreated: (session) => promoted.push(session.id) });
  const sending = view.result.handleSend("keep me", attached);
  if (race === "unmount during create") view.stop();
  created.resolve(Response.json({ sessionId: f.sid })); await f.flush();
  assert.equal(f.sources.length, race === "unmount during create" ? 0 : 1);
  if (race === "unmount during SSE") view.stop();
  else if (race === "startup error") f.emit(evt("startup_error", { errorMessage: "stream refused" }));
  else if (race !== "unmount during create") {
    assert.deepEqual(f.commands(), []);
    if (race === "stop unsent") await view.result.handleAbort();
    f.ready();
  }
  await sending; await f.flush();
  if (["startup error", "stop unsent"].includes(race)) {
    assertRestored(f, "keep me", [image], f.draftKey); assert.deepEqual(f.commands(), []); assert.deepEqual(view.result.messages, []);
  } else {
    assert.deepEqual(f.commands().map((c) => c.type), ["prompt"]); assert.deepEqual(promoted, [f.sid]); assert.deepEqual(f.restored, []);
  }
});

test("warming an idle draft only opens SSE when visible", async (t) => {
  const f = browser(t), hidden = draft(f, { isVisiblePane: false });
  await hidden.result.loadSlashCommands(); assert.equal(f.sources.length, 0); hidden.stop();
  const visible = draft(f); await visible.result.loadSlashCommands(); assert.equal(f.sources.length, 1);
});

for (const outcome of ["none", "old entry", "new entry", "previous SSE append", "queue after reply", "queue before reply", "old queue", "external start", "user SSE", "history failure", "stopped POST", "late terminal"]) test(`ambiguous delivery never resends: ${outcome}`, async (t) => {
  const f = await opened(t, {}, (f) => { if (["old entry", "new entry"].includes(outcome)) f.transcript([deliveredImage], ["old"]); });
  if (outcome === "previous SSE append") { f.emit(evt("agent_start")); f.emit(evt("message_end", { message: deliveredImage })); f.get().setAgentRunning(false); f.view.flush(); }
  if (outcome === "old queue") f.emit(evt("queue_update", queue(["keep me"])));
  const post = Promise.withResolvers();
  f.server.command = (c) => c.type === "prompt" ? post.promise : reply({});
  const sending = f.get().handleSend("keep me", attached); await f.flush();
  if (outcome === "queue before reply") f.emit(evt("queue_update", queue(["keep me"])));
  if (outcome === "stopped POST") await f.get().handleAbort();
  post.reject(new TypeError("Failed to fetch")); await sending;
  assert.deepEqual(f.restored, []);
  if (["queue after reply", "old queue"].includes(outcome)) f.emit(evt("queue_update", queue(["keep me"])));
  if (outcome === "queue after reply") {
    f.server.command = () => reply(queue([{ text: "keep me", images: [image] }]));
    await f.get().handleRecallQueue(); f.emit(evt("prompt_done"));
  }
  if (outcome === "external start") f.emit(evt("agent_start"));
  if (outcome === "user SSE") f.emit(evt("message_end", { message: deliveredImage }));
  if (outcome === "previous SSE append") f.transcript([deliveredImage], ["previous"]);
  if (outcome === "new entry") f.transcript([deliveredImage, user([{ type: "text", text: "keep me" }, { type: "image", source: { type: "url", url: "/deferred" } }])], ["old", "new"]);
  if (outcome === "history failure") f.server.history = () => { throw new Error("offline"); };
  if (outcome === "late terminal") {
    f.server.status = status({ isPromptRunning: true });
    await f.flush(800); await f.flush(20_001); assert.deepEqual(f.restored, []);
    f.emit(evt("prompt_done")); f.server.status = status();
  }
  await f.flush(800);
  if (outcome === "queue after reply") assertRestored(f, "keep me", [image]);
  else if (["new entry", "queue before reply", "user SSE"].includes(outcome)) assert.deepEqual(f.restored, []);
  else { assertRestored(f, "keep me", [image]); assert.equal(f.get().notices.at(-1).type, "warning"); }
  assert.equal(f.commands().filter((cmd) => cmd.type === "prompt").length, 1);
  if (outcome === "none") { assert.deepEqual(f.get().messages, []); assert.deepEqual(f.ends.map((end) => end.aborted), [true], "an undelivered prompt is no finished task"); }
});

for (const edge of ["queued", "delivered", "new run"]) test(`queued ACK rolls back only its own optimistic bubble: ${edge}`, async (t) => {
  const f = await opened(t), post = Promise.withResolvers();
  f.server.command = (c) => c.type === "prompt" && c.message === "keep me" ? post.promise : reply({});
  const sending = f.get().handleSend("keep me"); await f.flush();
  if (edge === "delivered") f.emit(evt("message_end", { message: user() }));
  if (edge === "new run") { f.emit(evt("prompt_done")); await f.get().handleRecallQueue(); await f.get().handleSend("newer"); }
  post.resolve(reply({ queued: true })); await sending; f.view.flush();
  assert.deepEqual(f.get().messages.map((m) => m.content), edge === "queued" ? [] : [edge === "delivered" ? "keep me" : "newer"]);
  assert.equal(f.get().agentRunning, edge === "new run"); assert.deepEqual(f.restored, []);
});

test("ambiguous steer and follow-up restore immediately, and use atomic prompt streaming behavior", async (t) => {
  const f = await opened(t); f.server.command = () => { throw new TypeError("offline"); };
  for (const [behavior, send] of [["steer", f.get().handleSteer], ["followUp", f.get().handleFollowUp]]) {
    f.restored.length = 0; await send("keep me", attached); f.view.flush(); assertRestored(f, "keep me", [image]);
    assert.equal(f.get().notices.at(-1).type, "warning"); assert.equal(f.commands().at(-1).streamingBehavior, behavior);
  }
});

for (const boundary of ["normal", "session", "unmount", "model", "custom", "ordinary"]) test(`blocking startup UI uses one full-ready refresh: ${boundary}`, async (t) => {
  const f = await opened(t), ready = Promise.withResolvers();
  f.server.command = ({ type, waitUntilReady }) => type === "get_state" && waitUntilReady ? ready.promise
    : reply(type === "get_commands" ? { commands: [{ name: "late-command" }] } : type === "get_tools" ? []
      : type === "set_model" ? { provider: "test", id: "choice", thinkingLevel: "off" } : { startupPending: boundary !== "ordinary" });
  const confirm = box("confirm", "first"), customPanel = box("custom", "first");
  if (boundary === "custom") {
    f.emit(customPanel); await f.get().sendExtensionCustomInput(customPanel, "\r"); await f.get().sendExtensionCustomInput(customPanel, "more");
  } else {
    f.emit(confirm); assert.equal(f.get().extensionDialog.id, "first");
    const answer = f.get().respondToExtensionUi(confirm, { confirmed: true }); f.view.flush();
    assert.equal(f.get().extensionDialog, null); await answer;
    const second = box("confirm", "second"); f.emit(second); await f.get().respondToExtensionUi(second, { confirmed: true });
  }
  assert.ok(f.attention.length);
  assert.equal(f.commands().filter((c) => c.type === "get_state" && c.waitUntilReady).length, boundary === "ordinary" ? 0 : 1);
  assert.equal(f.get().thinkingLevel, "medium");
  if (boundary === "session") f.get().sessionIdRef.current = "new-session";
  if (boundary === "unmount") f.view.stop();
  if (boundary === "model") { f.emit(evt("agent_start")); await f.get().handleModelChange("test", "choice"); }
  ready.resolve(reply({ model: { provider: "test", id: "ready" }, thinkingLevel: "high", systemPrompt: "after dialogs", contextUsage: usage(5) })); await f.flush();
  const applies = boundary === "normal" || boundary === "custom";
  assert.deepEqual(f.get().currentModel, selection(applies ? "ready" : boundary === "model" ? "choice" : "old"));
  assert.equal(f.get().thinkingLevel, applies ? "high" : boundary === "model" ? "off" : "medium");
  if (applies) {
    assert.equal(f.get().systemPrompt, "after dialogs"); assert.deepEqual(f.get().slashCommands, [{ name: "late-command" }]);
    assert.equal(f.commands().at(-1).type, "get_tools");
  }
});

for (const stage of ["headers", "body"]) test(`panel move timeout during ${stage} discards the queued Enter`, async (t) => {
  const f = await opened(t), held = Promise.withResolvers(), panel = box("custom", "p");
  f.emit(panel);
  f.server.command = () => stage === "headers" ? held.promise : { ok: true, status: 200, json: () => held.promise };
  const key = (data) => f.get().sendExtensionCustomInput(panel, data);
  const move = key("\x1b[B");
  void key("\r");
  assert.equal(f.commands().length, 1);
  const signal = f.fetch.mock.calls.at(-1).arguments[1].signal;
  signal.addEventListener("abort", () => held.reject(signal.reason), { once: true });
  await f.flush();
  f.server.command = () => reply({});
  await f.flush(15_000);
  assert.equal(signal.aborted, true);
  await move;
  assert.deepEqual(f.commands(), [{ type: "extension_ui_input", id: "p", data: "\x1b[B" }]);
});

for (const end of ["custom", "closed", "replay", "unmount"]) test(`discard queued panel keys on ${end}`, async (t) => {
  const f = await opened(t), held = Promise.withResolvers(), panel = box("custom", "p");
  f.emit(panel);
  f.server.command = () => held.promise;
  const first = f.get().sendExtensionCustomInput(panel, "a");
  void f.get().sendExtensionCustomInput(panel, "b");
  if (end === "custom") f.emit({ ...panel, closed: true });
  if (end === "closed") f.emit(evt("extension_ui_closed", { id: panel.id }));
  if (end === "replay") f.ready({ pendingExtensionUiIds: [] });
  if (end === "unmount") f.view.stop();
  f.server.command = () => reply({});
  held.resolve(reply({ startupPending: true })); await first; await f.flush();
  assert.equal(f.commands().filter((c) => c.type === "extension_ui_input").length, 1);
  assert.equal(f.commands().some((c) => c.type === "get_state" && c.waitUntilReady), end !== "unmount");
});

test("extension UI reconnect retains live objects and FIFO while clearing closed requests", async (t) => {
  const f = await opened(t);
  f.emit(box("confirm", "a")); f.emit(box("confirm", "b")); f.emit(box("confirm", "c"));
  f.emit(box("custom", "x")); f.emit(box("custom", "y"));
  const a = f.get().extensionDialog;
  f.ready({ pendingExtensionUiIds: ["a", "c", "y"] });
  f.emit({ ...box("confirm", "a"), title: "replay" }); assert.equal(f.get().extensionDialog, a);
  f.emit(evt("extension_ui_closed", { id: "a" })); assert.equal(f.get().extensionDialog.id, "c");
  assert.equal(f.get().extensionCustomUi.id, "y");
  f.emit(box("custom", "z")); f.emit({ ...box("custom", "y"), title: "updated" });
  assert.equal(f.get().extensionCustomUi.title, "updated");
  f.emit({ ...box("custom", "z"), closed: true }); f.emit(evt("extension_ui_closed", { id: "y" })); assert.equal(f.get().extensionCustomUi, null);
});

for (const edge of ["normal", "stop", "SSE failure", "reported", "newer bash"]) test(`local shell admission and recovery: ${edge}`, async (t) => {
  const f = browser(t), view = draft(f), hold = Promise.withResolvers();
  f.server.command = (c) => c.type !== "bash" ? reply({}) : edge === "reported" ? error("hook failed", { code: "extension_reported" }, 500) : hold.promise;
  const sending = view.result.handleSend("!pwd"); await f.flush();
  assert.deepEqual(f.commands(), []);
  if (edge === "stop") await view.result.handleAbort();
  if (edge === "SSE failure") f.emit(evt("startup_error", { errorMessage: "connection failed" }));
  else f.ready();
  await f.flush();
  if (edge === "newer bash") { const { id } = f.commands()[0]; f.emit(bash(id, 10)); f.emit(bash("B", 20)); }
  hold.resolve(reply({})); await sending; await f.flush();
  assert.equal(f.commands().some((c) => c.type === "bash"), !["stop", "SSE failure"].includes(edge));
  if (["stop", "SSE failure", "reported"].includes(edge)) assertRestored(f, "!pwd", undefined, f.draftKey);
  else assert.deepEqual(f.restored, []);
  if (edge === "reported") assert.deepEqual(view.result.notices, []);
  if (edge === "newer bash") { assert.equal(view.result.bashRunning, true); assert.equal(view.result.pendingBash.id, "B"); }
});

test("a restored background bash run requests its live output even before the sidebar reports it", async (t) => {
  const f = await opened(t, { isVisiblePane: false }, (f) => { f.server.status = status({ isBashRunning: true }); });
  assert.equal(f.get().bashRunning, true);
  assert.equal(f.sources.length, 1);
  f.ready(); f.emit(bash()); assert.equal(f.get().pendingBash.liveOutput, "A");
});

for (const stage of ["sleeping", "status", "history"]) test(`remote bash replaces only older output and fences its ${stage} wait`, async (t) => {
  const f = await opened(t), held = Promise.withResolvers();
  for (const bad of [{ id: 1 }, { startedAt: "10" }, { startedAt: null }, { output: null }]) f.emit({ ...bash(), ...bad });
  assert.equal(f.get().bashRunning, false);
  f.emit(bash()); f.emit(bash("A", 10, "latest")); f.emit(bash("old", 5));
  assert.equal(f.get().pendingBash.liveOutput, "latest");
  await f.get().handleSend("!!pwd"); assertRestored(f, "!!pwd"); f.view.flush(); assert.equal(f.get().notices.at(-1).message, "chat.bashBusy");
  const history = () => Response.json(f.server.snapshot);
  const first = { role: "bashExecution", command: "pwd", output: "A result" }, second = { ...first, output: "B result" };
  f.transcript([first]);
  if (stage === "status") f.server.agent = () => held.promise;
  if (stage === "history") f.server.history = () => held.promise;
  if (stage !== "sleeping") await f.flush(1_000);
  f.server.agent = () => Response.json(f.server.status); f.server.history = history; f.server.status = status({ isBashRunning: true });
  f.emit(bash("B", 20)); held.resolve(stage === "status" ? Response.json(status()) : history()); await f.flush();
  f.emit(bash("A", 10)); assert.equal(f.get().pendingBash.startedAt, 20); assert.equal(f.get().pendingBash.liveOutput, "B");
  assert.deepEqual(f.get().messages, [first]);
  await f.flush(1_000); assert.equal(f.get().bashRunning, true);
  const reads = f.count("history"); f.emit(evt("message_end", { message: custom("idle") })); await f.flush(); assert.equal(f.count("history"), reads);
  f.server.status = status(); f.transcript([first, second, custom("idle")]); await f.flush(1_000);
  f.emit(bash("B", 20)); f.emit(bash("A", 10)); assert.equal(f.get().pendingBash, null); assert.equal(f.get().bashRunning, false);
  assert.deepEqual(f.get().messages, [first, second, custom("idle")]);
});

for (const action of ["clear_queue", "abort", "abort_bash", "late abort"]) test(`queue recall restores ordered text/images once: ${action}`, async (t) => {
  const f = await opened(t), hold = Promise.withResolvers();
  if (action === "abort_bash") f.emit(bash());
  else if (action === "abort") f.emit(evt("agent_start"));
  f.emit(evt("queue_update", queue(["first"], ["second"])));
  const recalled = queue([{ text: "first", images: [image] }], ["second"]);
  if (action === "late abort") {
    f.server.command = ({ type }) => type === "prompt" ? hold.promise : reply(f.commands().filter((c) => c.type === "abort").length > 1 ? recalled : queue());
    const sending = f.get().handleSend("stop me"); await f.flush(); await f.get().handleAbort(); hold.resolve(reply({})); await sending;
    assert.deepEqual(f.commands().map((c) => c.type), ["prompt", "abort", "abort"]);
  } else {
    f.server.command = () => reply(recalled);
    await (action === "clear_queue" ? f.get().handleRecallQueue() : f.get().handleAbort());
    assert.deepEqual(f.commands(), [{ type: action }]);
  }
  f.view.flush(); assertRestored(f, "first\n\nsecond", [image]);
  assert.deepEqual(f.get().queuedMessages, action === "abort_bash" ? queue(["first"], ["second"]) : queue());
});

test("builtin /compact detaches from the composer and restores failed input on the next tick", async (t) => {
  const f = await opened(t), hold = Promise.withResolvers(); f.server.command = (c) => c.type === "compact" ? hold.promise : reply({});
  assert.deepEqual(await f.get().handleBuiltinSlashCommand("/compact keep decisions"), { handled: true, action: "compact" });
  f.view.flush(); assert.equal(f.get().isCompacting, true); assert.equal(f.get().loading, false); assert.deepEqual(f.get().notices, []);
  await f.get().handleAbortCompaction();
  assert.deepEqual(f.commands(), [{ type: "compact", customInstructions: "keep decisions" }, { type: "abort_compaction" }]);
  hold.resolve(error("summary failed")); await f.flush();
  assert.deepEqual(f.restored, []); assert.equal(f.get().compactError, "summary failed"); assert.equal(f.get().isCompacting, false);
  await f.flush(1); assertRestored(f, "/compact keep decisions");
});

test("builtins preserve no-session errors, dispatch arguments, busy gates and unknown command fallthrough", async (t) => {
  const f = await opened(t), command = (text) => f.get().handleBuiltinSlashCommand(text);
  f.get().sessionIdRef.current = null;
  for (const [name, suffix] of [["compact", " to compact"], ["reload", " to reload"], ["name", " to name"], ["clone", " to clone"], ["bug", " to report"], ["session", ""], ["copy", ""], ["auto-compact", ""]]) {
    assert.deepEqual(await command(`/${name}`), { handled: true, error: `No active session${suffix}` });
  }
  assert.deepEqual(await command("/constructor"), { handled: false }); assert.deepEqual(await command("hello"), { handled: false });
  assert.deepEqual(f.commands(), []); f.get().sessionIdRef.current = f.sid;
  f.emit(evt("agent_start")); assert.match((await command("/clone")).error, /Cannot clone/); assert.match((await command("/bug")).error, /Cannot report/);
  f.emit(evt("agent_settled")); await f.flush();
  f.server.command = ({ type }) => reply({ get_state: { autoCompactionEnabled: false }, clone: { newSessionId: "copy" }, bug_report: { delivery: "upload", id: "report" } }[type]);
  assert.match((await command("/name")).error, /Usage/); assert.match((await command("/name  new name  ")).message, /new name/);
  assert.equal((await command("/session")).action, "openSessionStats");
  assert.match((await command("/auto-compact")).message, /enabled/); assert.match((await command("/clone")).message, /Cloned/);
  assert.match((await command("/bug   details")).message, /report/); assert.match((await command("/reload")).message, /Reloaded/);
  assert.deepEqual(f.commands().slice(0, 7), [{ type: "set_session_name", name: "new name" }, { type: "get_session_stats" }, { type: "get_state" }, { type: "set_auto_compaction", enabled: true }, { type: "clone", leafId: null }, { type: "bug_report", hint: "details" }, { type: "reload" }]);
  assert.deepEqual(f.commands().slice(7).map((c) => c.type), ["get_tools", "get_commands"]);
});

for (const [load, expected] of [
  [() => { throw new TypeError("Failed to fetch"); }, "Failed to fetch"], [() => error("Access denied"), "Access denied"],
  [() => new Response("Unavailable", { status: 503 }), "Failed to load models (HTTP 503)"],
  [() => ({ ok: true, json: () => { throw new SyntaxError("Invalid JSON"); } }), "Invalid JSON"],
]) test(`model failures retry with visible errors: ${expected}`, async (t) => {
  const f = browser(t); f.server.models = load; const view = draft(f);
  for (const [i, ms] of [0, 2000, 5000, 10000].entries()) { await f.flush(ms); assert.equal(f.count("models"), i + 1); assert.equal(view.result.modelError, expected); }
  await f.flush(20000); assert.equal(f.count("models"), 4);
});

for (const mode of ["network", "missing", "fallback"]) test(`models recover errors and resolve default/pinned effort: ${mode}`, async (t) => {
  const f = browser(t), list = [model("test", "current")];
  const pick = { defaultModel: selection("current"), providerNames: { test: "Gateway" }, thinkingLevelPins: { "test/current": "high" } };
  f.server.models = () => mode === "network" ? Response.error() : mode === "fallback" ? models(list, { missingCwd: "/removed" }) : error("Gone", { reason: "cwd-missing", cwd: "/removed" });
  const view = draft(f); await f.flush();
  assert.equal(view.result.missingCwd, mode === "network" ? null : "/removed");
  if (mode === "network") assert.ok(view.result.modelError); else assert.equal(view.result.modelError, null);
  if (mode === "fallback") assert.deepEqual(view.result.modelList, list);
  f.server.models = () => models(list, pick);
  if (mode === "network") await f.flush(2000); else { view.update({ modelsRefreshKey: 1 }); await f.flush(); }
  assert.equal(view.result.modelError, null); assert.equal(view.result.missingCwd, null); assert.deepEqual(view.result.displayModel, pick.defaultModel);
  assert.equal(view.result.providerNames.test, "Gateway"); assert.equal(view.result.thinkingLevel, "high");
});

for (const scope of ["different provider", "same model", "outside scope", "empty", "missing", "failed"]) test(`a selected draft model survives incomplete scope refreshes: ${scope}`, async (t) => {
  const f = browser(t), view = draft(f); await f.flush(); await view.result.handleModelChange("old", "same"); view.flush();
  const fresh = model("test", "same"), old = model("old", "same");
  f.server.models = () => scope === "failed" ? Response.error() : models(scope === "same model" ? [old] : ["different provider", "outside scope"].includes(scope) ? [fresh] : [], {
    defaultModel: selection("same"), defaultThinkingLevel: "medium", ...(scope === "missing" ? { modelList: undefined } : scope === "outside scope" ? { allModelList: [old, fresh] } : {}),
  });
  view.update({ modelsRefreshKey: 1 }); await f.flush();
  assert.deepEqual(view.result.newSessionModel, scope === "different provider" ? null : { provider: "old", modelId: "same" });
  if (scope === "different provider") assert.equal(view.result.thinkingLevel, "medium");
});

for (const code of [200, 403, 503]) test(`unmounted model read/retry stops at ${code}`, async (t) => {
  const f = browser(t), hold = Promise.withResolvers();
  f.server.models = () => code === 503 ? Response.error() : hold.promise;
  const view = draft(f); await f.flush(); view.stop(); hold.resolve(code === 200 ? models() : error());
  await f.flush(); await f.flush(20_000); assert.equal(f.count("models"), 1);
});

for (const busy of ["agent", "bash", "idle"]) for (const failure of [false, true]) test(`model switch canonical selection and reload strategy: ${busy}/${failure}`, async (t) => {
  const f = await opened(t), reads = f.count("history");
  if (busy === "agent") f.emit(evt("agent_start"));
  if (busy === "bash") f.emit(bash());
  f.server.snapshot.context = context([], [], { model: selection("new"), thinkingLevel: "off" });
  const selected = { provider: "test", id: "new", thinkingLevel: "off" };
  f.server.command = ({ type }) => type === "get_state" ? reply({ model: selected, thinkingLevel: "off" }) : failure ? error("lost response") : reply(selected);
  await f.get().handleModelChange("test", "new"); await f.flush();
  assert.deepEqual(f.get().currentModel, selection("new")); assert.equal(f.get().thinkingLevel, "off"); assert.equal(f.get().modelSwitching, false);
  assert.equal(f.count("history"), reads + (busy === "idle" ? 1 : 0));
});

for (const edge of ["before switch", "during switch", "while pending", "fresh history", "old history", "old context page", "old 404", "late live state", "same-version live state"]) test(`model selection fencing: ${edge}`, async (t) => {
  const f = await opened(t, {}, (f) => f.transcript([user("old"), assistant()], ["1", "2"]));
  const read = Promise.withResolvers(), live = Promise.withResolvers(), command = Promise.withResolvers(), reads = f.count("history");
  const old = Response.json({ ...f.server.snapshot, context: context([assistant(), user("recovered", 3)], ["2", "3"], { hasMore: true, thinkingLevel: "high" }) });
  f.server.history = () => read.promise; f.server.live = () => live.promise; f.server.command = () => command.promise;
  f.server.status = status({ isStreaming: true });
  f.emit(evt("agent_start"));
  const issueOld = () => edge === "old context page" ? f.get().loadContext(f.sid, null) : ["old 404", "late live state", "same-version live state"].includes(edge) ? f.get().retryLoadSession() : f.ready();
  f.server.page = () => read.promise;
  if (!["during switch", "fresh history"].includes(edge)) issueOld();
  if (edge.endsWith("live state")) { read.resolve(old); await f.flush(); }
  const changing = edge === "same-version live state" ? Promise.resolve() : f.get().handleModelChange("test", "new");
  if (edge === "during switch") issueOld();
  if (edge === "while pending") {
    read.resolve(old); await f.flush(); assert.deepEqual(f.get().currentModel, selection("new")); assert.equal(f.get().thinkingLevel, "medium");
  }
  command.resolve(reply({ provider: "test", id: "new", thinkingLevel: "off" })); await changing;
  if (["fresh history", "old history", "old context page", "old 404", "same-version live state"].includes(edge)) {
    f.transcript([user("old"), assistant(), user("recovered", 3)], ["1", "2", "3"], { model: selection("new"), thinkingLevel: "off" });
    f.server.history = () => Response.json(f.server.snapshot); f.ready(); await f.flush();
  }
  if (edge === "old 404") read.resolve(error("gone", {}, 404));
  else if (edge === "old context page") read.resolve(Response.json({ context: context([assistant(), user("recovered", 3)], ["2", "3"], { thinkingLevel: "high" }) }));
  else read.resolve(old);
  live.resolve(Response.json(status({ thinkingLevel: "high" }))); await f.flush();
  assert.deepEqual(f.get().currentModel, selection("new")); assert.equal(f.get().thinkingLevel, "off");
  assert.equal(f.get().entryIds.at(-1), "3");
  if (["before switch", "during switch", "while pending"].includes(edge)) assert.equal(f.count("history"), reads + 1);
});

test("the history route expands a tail to the loaded anchor only on the current branch", async (t) => {
  await withAgentDir(async (dir) => {
    const { GET } = await jitiJsx.import("@/app/api/sessions/[id]/route.ts");
    const { cacheSessionPath } = await jitiJsx.import("@/lib/session-reader.ts");
    const id = crypto.randomUUID(), timestamp = new Date().toISOString();
    const entries = Array.from({ length: 2500 }, (_, i) => ({ type: "message", id: String(i), parentId: i ? String(i - 1) : null, timestamp, message: user(`row ${i}`, i) }));
    const header = { type: "session", version: 3, id, timestamp, cwd: dir };
    const other = { ...entries[0], id: "other", parentId: null };
    const path = writeJsonl(join(makeTempDir(t), "history.jsonl"), [header, other, ...entries]);
    cacheSessionPath(id, path);
    for (const [anchor, expected] of [["100", 2400], ["other", 200]]) {
      const res = await GET(new Request(`http://test/api/sessions/${id}?anchor=${anchor}`), { params: Promise.resolve({ id }) });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).context.messages.length, expected);
    }
  });
});

for (const edge of ["text", "skill", "image", "typed late", "key changed", "unmounted", "success"]) test(`composer restores a history edit only into the still-empty sending draft: ${edge}`, async (t) => {
  const { ChatInput, canRestoreUserMessage } = await jitiJsx.import("@/components/ChatInput.tsx");
  assert.equal(canRestoreUserMessage("", 0, 1), false);
  const f = browser(t), ref = { current: null }, media = Promise.withResolvers();
  t.mock.method(React, "useSyncExternalStore", (_sub, read) => read());
  t.mock.method(React, "useId", () => "test-id");
  t.mock.method(React, "useImperativeHandle", (ref, create) => hooks.useLayoutEffect(() => { ref.current = create(); return () => { ref.current = null; }; }));
  if (["text", "skill", "image"].includes(edge)) setDraft(f.draftKey, { value: edge === "text" ? "occupied" : edge === "skill" ? "/skill:local\n" : "", images: edge === "image" ? [image] : [] });
  f.server.agent = () => media.promise;
  const props = { draftKey: f.draftKey, onSend() {}, toolPreset: "configured" };
  const view = hooks.renderHook((props) => ChatInput.type.render(props, ref), props);
  let mounted = true;
  const stop = () => { if (mounted) view.unmount(); mounted = false; };
  f.cleanup({ unmount: stop, flush: () => { if (mounted) view.flush(); } });
  const accepted = t.mock.fn(() => { assert.notEqual(getDraft(f.draftKey)?.value, "history"); return true; });
  const picture = edge === "success" ? image : { source: { type: "url", url: "/media" } };
  const pending = ref.current.replaceMessage(user([{ type: "text", text: "history" }, { type: "image", ...picture }]), accepted);
  if (edge === "typed late") ref.current.setText("typed");
  if (edge === "key changed") view.rerender({ ...props, draftKey: "another" });
  if (edge === "unmounted") stop();
  media.resolve(new Response(Buffer.from(image.data, "base64"), { headers: { "content-type": image.mimeType } }));
  assert.equal(await pending, edge === "success");
  assert.equal(accepted.mock.callCount(), edge === "success" ? 1 : 0);
  if (edge === "success") assert.deepEqual(getDraft(f.draftKey), { value: "history", images: [image] });
});

function findElement(node, predicate) {
  if (Array.isArray(node)) return node.map((child) => findElement(child, predicate)).find(Boolean);
  if (React.isValidElement(node)) return predicate(node.props) ? node.props : findElement(node.props.children, predicate);
}

async function chatBrowser(t) {
  const css = registerHooks({ load: (url, context, next) => url.endsWith(".module.css")
    ? { shortCircuit: true, format: "module", source: "export default {};" } : next(url, context) });
  t.after(() => css.deregister());
  const { ChatWindow } = await jitiJsx.import("@/components/ChatWindow.tsx");
  const f = browser(t);
  f.document.documentElement.classList = { toggle() {} };
  f.document.querySelectorAll = () => [{ removeAttribute() {} }];
  f.document.querySelector = () => null;
  const session = { id: f.sid, cwd: f.cwd, name: "Task", firstMessage: "Hello" };
  const ctx = Object.assign(new URLSearchParams(), { t: identity, locale: "en", replace() {}, parentRenderTree: { data: {} } });
  t.mock.method(React, "useContext", () => ctx);
  t.mock.method(React, "use", () => undefined);
  t.mock.method(React, "useSyncExternalStore", (_sub, read, server) => (server ?? read)());
  return { f, session, ChatWindow };
}

test("ChatWindow publishes a timing-only change to the stats store", async (t) => {
  const { f, session, ChatWindow } = await chatBrowser(t);
  const { computeSessionStats } = await jitiJsx.import("@/lib/session-stats.ts");
  f.server.snapshot.stats = computeSessionStats([]);
  const publish = t.mock.fn();
  f.cleanup(hooks.renderHook(ChatWindow, { session, isFocusedPane: true, onSessionStatsChange: publish }));
  f.ready(); await f.flush();
  const before = publish.mock.calls.at(-1).arguments[0];
  const timing = { ...before.timing, calls: 1, ttftMs: 250 };
  f.server.snapshot.stats.timing = timing;
  f.ready(); await f.flush();
  assert.deepEqual(publish.mock.calls.at(-1).arguments[0], { ...before, timing });
});

test("completion always refreshes AppShell, but only a settled, non-aborted run chimes and notifies", async (t) => {
  const { f, session, ChatWindow } = await chatBrowser(t), playDoneSound = t.mock.fn(), notified = [];
  const notification = class { static permission = "granted"; constructor(title, { body }) { notified.push([title, body]); } };
  f.window.Notification = globalThis.Notification = notification;
  t.after(() => { delete globalThis.Notification; });
  let renderingShell = false;
  for (const effect of ["useEffect", "useLayoutEffect"]) t.mock.method(React, effect, (...args) => { if (!renderingShell) hooks[effect](...args); });
  const { AppShell } = await jitiJsx.import("@/components/AppShell.tsx");
  // Render the shell's real event bindings without starting its unrelated workspace effects.
  const app = hooks.renderHook(() => { renderingShell = true; try { return AppShell(); } finally { renderingShell = false; } });
  const sidebar = () => findElement(app.result, (p) => p.onSelectSession);
  sidebar().onSelectSession(session, true); app.flush();
  f.document.visibilityState = "hidden";
  const chat = findElement(app.result, (p) => p.onAgentEnd && p.session?.id === f.sid);
  const before = app.result;
  chat.onSessionStatsChange({ sessionId: f.sid, contextUsage: usage(50) });
  chat.onBranchDataChange(f.sid, [], "leaf", () => {});
  app.flush();
  assert.equal(app.result, before, "chat metadata does not render the shell while the panel is closed");
  const onAgentEnd = t.mock.fn(chat.onAgentEnd);
  const view = hooks.renderHook(ChatWindow, { ...chat, onAgentEnd, playDoneSound });
  f.cleanup(view); f.ready(); await f.flush();
  let expected = 0;
  for (const end of [{ aborted: true, failed: true }, { subagentsActive: true }, {}, { failed: true }]) {
    const refresh = sidebar().refreshKey;
    f.emit(evt("agent_start")); f.emit(evt("agent_settled", end)); app.flush();
    assert.equal(sidebar().refreshKey, refresh + 1);
    assert.deepEqual(onAgentEnd.mock.calls.at(-1).arguments[1], { aborted: !!end.aborted, failed: !!end.failed, subagentsActive: !!end.subagentsActive });
    if (!end.aborted && !end.subagentsActive) expected += 1;
    assert.equal(playDoneSound.mock.callCount(), expected);
    assert.equal(notified.length, expected);
  }
  assert.deepEqual(notified, [["Task", "i18n.taskFinished"], ["Task", "i18n.taskFailed"]]);
  const { onForkSession } = findElement(app.result, (p) => p.onToggleCacheKeepalive);
  f.emit(evt("session_ended", { sessionId: f.sid })); app.flush();
  onForkSession(); await f.flush(); app.flush();
  assert.equal(findElement(app.result, (p) => p.onToggleCacheKeepalive).error, "chat.sessionEnded");
  assert.equal(f.commands().some((c) => c.type === "fork_branch"), false);
  chat.onBranchDataChange(f.sid, [], null, () => {});
  onForkSession(); await f.flush(); assert.equal(f.commands().at(-1).type, "fork_branch");
});

test("visible idle session reopens its event stream across StrictMode effect remount", async (t) => {
  const f = await opened(t);
  assert.equal(f.sources.length, 1);
  f.view.remountEffects();
  await f.flush();
  assert.equal(f.sources.length, 2);
  assert.equal(Boolean(f.source.closed), false);
});
