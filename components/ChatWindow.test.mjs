import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { jiti, jitiJsx } from "../lib/__fixtures__/test-helpers.mjs";

// SSR assertions use markup, not the browser-only CSS module.
const css = registerHooks({ load: (url, context, next) => url.endsWith("/ChatMinimap.module.css")
  ? { shortCircuit: true, format: "module", source: "export default {}" } : next(url, context) });
const { buildChatGroups, retryPromptId, getChatMountRange, endedWithContextRoom, beginLocate, formatLocateError, uploadChatDrop, pickedFileItems,
  liveProcessSummary, latchedLiveProcessSummary, NewSessionCwdControl, NoticeShelf, noticeHoldHandlers, ChatWindow } = await jitiJsx.import("@/components/ChatWindow.tsx").finally(() => css.deregister());
const { I18nProvider } = await jitiJsx.import("@/hooks/useI18n");
const { partitionAssistantMessage, getMessageGroupBoundaries, isWaitingReply } = await jiti.import("@/lib/message-display.ts");
const { decideSearchScrollCommit, isLocateAbortError, loadOutlineEntry, OutlineLocateError, resolveActiveLocateEntryId,
  shouldAbortLocateOnLeafChange } = await jiti.import("@/lib/chat-outline-jump.ts");
const { MOUNTED_GROUP_LIMIT } = await jiti.import("@/lib/chat-lazy-load.ts");
const { enLocale } = await jiti.import("@/lib/i18n/messages/en.ts");
const { translateMessage } = await jiti.import("@/lib/i18n/format.ts");
const t = (key, vars) => translateMessage("en", key, { en: enLocale.messages }, vars);

/** Runs ChatWindow's real drop path with a fake upload endpoint and chat input. */
async function run(act, { cwd = "/project", response, upload } = {}) {
  const calls = { images: [], uploads: [], mentions: [], notices: [], refreshes: 0 };
  const scope = {
    uploadTargetRef: { current: { cwd, draftKey: "draft-1" } },
    onFilesChanged: () => { calls.refreshes++; },
    ownChatInputRef: {
      current: {
        addImages: (images) => calls.images.push(...images),
        insertText: (text) => calls.mentions.push(text),
      },
    },
    addNotice: (notice) => calls.notices.push([notice.type, notice.message]),
    t: (key, vars) => (vars ? `${key} ${JSON.stringify(vars)}` : key),
    upload: async (target, uploads, strategy) => {
      calls.uploads.push([target, uploads.map((file) => file.path), strategy]);
      return upload ? await upload() : response;
    },
  };
  scope.onDrop = (items) => uploadChatDrop(items, scope);
  scope.onAttachFiles = (files) => scope.onDrop(pickedFileItems(files));
  await act(scope);
  return calls;
}

const photo = new File(["x"], "photo.png", { type: "image/png" });
const report = new File(["x"], "report.pdf", { type: "application/pdf" });
const log = new File(["x"], "server.log", { type: "" });

test("the attach button sends picked files down the chat drop path", async () => {
  const calls = await run(
    (scope) => scope.onAttachFiles([photo, report, log]),
    { response: { status: 207, data: { uploaded: ["report.pdf"], skipped: ["server.log"] } } },
  );
  // Images attach to the prompt; the rest are uploaded never replacing a file, then mentioned.
  assert.deepEqual(calls.images, [photo]);
  assert.deepEqual(calls.uploads, [["/project", ["report.pdf", "server.log"], "skip"]]);
  assert.deepEqual(calls.mentions, ["report.pdf server.log "]);
  assert.deepEqual(calls.notices, [
    ["success", 'chat.dropUploaded {"count":1,"dir":"/project"}'],
    ["warning", 'chat.dropAlreadyExists {"names":"server.log","dir":"/project"}'],
  ]);
});

test("a drop without a working directory is an error and uploads nothing", async () => {
  const calls = await run((scope) => scope.onDrop([{ kind: "file", file: report }]), { cwd: null });
  assert.deepEqual(calls.uploads, []);
  assert.deepEqual(calls.mentions, []);
  assert.deepEqual(calls.notices, [["error", "chat.dropNeedsCwd"]]);
});

test("a failed file is reported and left out of the mentions", async () => {
  const calls = await run(
    (scope) => scope.onDrop([{ kind: "file", file: report }, { kind: "file", file: log }]),
    { response: { status: 207, data: { uploaded: ["server.log"], errors: [{ name: "report.pdf", error: "disk full" }] } } },
  );
  assert.deepEqual(calls.mentions, ["server.log "]);
  assert.deepEqual(calls.notices, [
    ["success", 'chat.dropUploaded {"count":1,"dir":"/project"}'],
    ["error", 'chat.dropFailed {"message":"report.pdf: disk full"}'],
  ]);
});

test("folder contents upload and yield one folder mention", async () => {
  const batch = [report, log].map((file) => ({ name: file.name, isFile: true, file: (ready) => ready(file) }));
  const entry = { name: "src", createReader: () => ({ readEntries: (ready) => ready(batch.splice(0)) }) };
  const calls = await run((scope) => scope.onDrop([{ kind: "folder", entry }]), {
    response: { status: 200, data: { uploaded: ["src/report.pdf", "src/server.log"] } },
  });
  assert.deepEqual(calls.uploads, [["/project", ["src/report.pdf", "src/server.log"], "skip"]]);
  assert.deepEqual(calls.mentions, ["src/ "]);
});

for (const target of [
  { cwd: "/other-project", draftKey: "draft-1" },
  { cwd: "/project", draftKey: "draft-2" },
  { cwd: "/project", draftKey: "session-2" },
]) {
  test(`delayed uploads do not mention files in a changed composer: ${JSON.stringify(target)}`, async () => {
    const delayed = Promise.withResolvers();
    const calls = await run(async (scope) => {
      const uploading = scope.onDrop([report, log].map((file) => ({ kind: "file", file })));
      await new Promise((resolve) => setImmediate(resolve));
      scope.uploadTargetRef.current = target;
      delayed.resolve({ status: 207, data: { uploaded: ["report.pdf"], skipped: ["server.log"] } });
      await uploading;
    }, { upload: () => delayed.promise });
    assert.deepEqual(calls.uploads, [["/project", ["report.pdf", "server.log"], "skip"]]);
    assert.deepEqual(calls.mentions, []);
    assert.deepEqual(calls.notices, [
      ["success", 'chat.dropUploaded {"count":1,"dir":"/project"}'],
      ["warning", 'chat.dropAlreadyExists {"names":"server.log","dir":"/project"}'],
    ]);
    assert.equal(calls.refreshes, 1);
  });
}

test("only successful writes request explorer refresh, not skipped files or failed uploads", async () => {
  for (const [response, expected] of [
    [{ status: 200, data: { uploaded: ["report.pdf"] } }, 1],
    [{ status: 207, data: { skipped: ["report.pdf"] } }, 0],
    [{ status: 207, data: { errors: [{ name: "report.pdf", error: "disk full" }] } }, 0],
    [{ status: 500, data: { error: "failed" } }, 0],
  ]) {
    const calls = await run((scope) => scope.onAttachFiles([report]), { response });
    assert.equal(calls.refreshes, expected);
  }
});

const hidden = () => ({ role: "custom", customType: "internal", display: false, content: "HIDDEN" });
const user = { role: "user", content: "QUESTION" };
const answer = { role: "assistant", content: [{ type: "text", text: "ANSWER" }], stopReason: "stop" };
const tool = (id, name, input = {}) => ({ type: "toolCall", toolCallId: id, toolName: name, input });
const batch = (...content) => ({ role: "assistant", stopReason: "toolUse", content });
const result = (toolCallId) => ({ role: "toolResult", toolCallId, content: [] });

function plan(messages, { live = false, streaming = false, waiting = false, locateEntryId = null, newer = 0 } = {}) {
  const entryIds = messages.map((_, index) => `entry-${index}`);
  const { groups, outlineTargetIndex } = buildChatGroups({
    messages, entryIds, locateEntryId, live, hasStreamingProcess: streaming,
    groupBoundaries: getMessageGroupBoundaries(messages, { openTail: live }),
    completedAssistantParts: messages.map((message, index) => message.role === "assistant"
      ? partitionAssistantMessage(message, { waiting: isWaitingReply(messages, index, waiting) }) : null),
    writtenFilesByAssistantIndex: new Map(), routinesByAssistantIndex: new Map(),
    persistedToolResultsMap: new Map(messages.filter((message) => message.role === "toolResult").map((message) => [message.toolCallId, message])),
  });
  const range = getChatMountRange(groups.length, outlineTargetIndex, newer, MOUNTED_GROUP_LIMIT);
  return { groups, range, outlineTargetIndex, mounted: groups.slice(range.startIndex, range.endIndex) };
}

test("auto-fold anchors the visible answer from its end, falling back only for visible steps", async () => {
  const { captureAnswerAnchor } = await jiti.import("@/lib/chat-reading-anchor.ts");
  const box = (top, bottom) => ({ getBoundingClientRect: () => ({ top, bottom }) });
  const viewport = box(100, 500);
  const reply = (...blocks) => ({ querySelectorAll: () => blocks });
  assert.deepEqual(captureAnswerAnchor(viewport, reply(box(30, 600), box(600, 700)), null), { fromEnd: 2, offset: -70 });
  assert.deepEqual(captureAnswerAnchor(viewport, reply(box(300, 700)), box(50, 300)), { fromEnd: 1, offset: 200 });
  assert.deepEqual(captureAnswerAnchor(viewport, null, box(50, 350)), { steps: true });
  assert.equal(captureAnswerAnchor(viewport, null, box(501, 700)), null);
});

test("only the last failed prompt with a saved id and no tool steps can be retried", () => {
  const failed = { ...answer, stopReason: "error", errorMessage: "503" };
  const call = batch(tool("write", "write"));
  assert.equal(retryPromptId([user, call, result("write"), user, failed], ["u", "a", "r", "next"], 3), "next");
  assert.equal(retryPromptId([user, failed], [], 0), undefined);
  for (const tail of [[failed, user, failed], [answer], [{ ...failed, stopReason: "length" }],
    [{ ...failed, errorMessage: "Request was aborted" }], [call, failed], [result("write"), failed],
    [{ role: "bashExecution" }, failed]]) {
    assert.equal(retryPromptId([user, ...tail], ["u"], 0), undefined);
  }
});

test("hidden rows do not consume mounted slots or change the IDs of real rows", () => {
  const tail = Array.from({ length: 60 }, hidden);
  for (const [messages, expected] of [[[user, answer, ...tail], [0, 1]], [[...tail, user, ...tail], [60]]]) {
    const { mounted, range } = plan(messages, { locateEntryId: `entry-${expected[0]}` });
    assert.deepEqual(mounted.map((slot) => slot.idx), expected);
    assert.deepEqual(range, { startIndex: 0, endIndex: expected.length, totalCount: expected.length });
  }
});

test("deep locate mounts the target and preserves its window when the locate commits", () => {
  const messages = [...Array.from({ length: 60 }, () => [user, answer]).flat(), user, ...Array.from({ length: 80 }, hidden)];
  const located = plan(messages, { live: true, locateEntryId: "entry-60" });
  assert.ok(located.mounted.some((group) => group.idx === 60));
  assert.equal(located.mounted.length, MOUNTED_GROUP_LIMIT);
  const settled = plan(messages, { live: true, newer: located.range.totalCount - located.range.endIndex });
  assert.deepEqual(settled.mounted, located.mounted);
  assert.deepEqual(settled.range, located.range);
});

test("ask_user and its lead-in stay outside Steps", () => {
  const clarification = { type: "text", text: "CLARIFICATION" };
  const question = tool("question", "ask_user", { question: "Which option?" });
  const bash = tool("bash", "bash", { command: "pwd" });
  const { groups: [, steps, final] } = plan([user, batch(bash, clarification, question), result("question")]);
  assert.deepEqual(steps.processMessages[0].options.messageOverride.content, [bash]);
  assert.deepEqual(final.options.messageOverride.content, [clarification, question]);
});

test("turn footers show model changes in order, ignoring empty stops and consecutive repeats", () => {
  const worked = { ...batch(tool("bash", "bash")), provider: "p", model: "worker" };
  const stopped = { role: "assistant", provider: "p", model: "other", stopReason: "aborted", content: [] };
  const answeredBy = (...messages) => plan([user, ...messages]).groups.at(-1).options.answeredBy.map((reply) => reply.model);
  assert.deepEqual(answeredBy(worked, result("bash"), stopped), ["worker"]);
  assert.deepEqual(answeredBy(worked, result("bash"), { ...stopped, content: answer.content }), ["worker", "other"]);
  assert.deepEqual(answeredBy(stopped), ["other"]);
  const done = { ...answer, provider: "p", model: "worker" };
  assert.deepEqual(answeredBy(worked, result("bash"), done), ["worker"]);
  const next = { ...batch(tool("read", "read")), provider: "p", model: "other" };
  assert.deepEqual(answeredBy(worked, result("bash"), next, result("read"), done), ["worker", "other", "worker"]);
});

test("extension wakeups keep completion and shell outside Steps and time only the new turn", () => {
  const oldAnswer = { ...answer, timestamp: 1000, completedAt: 2000 };
  const completion = { role: "custom", customType: "completion", display: true, content: "COMPLETION", timestamp: 3000 };
  const wakeup = { ...hidden(), timestamp: 3_603_000 };
  const shell = { role: "bashExecution", command: "pwd", output: "/tmp", timestamp: 4000 };
  const newAnswer = { ...answer, content: [{ type: "thinking", thinking: "work" }, ...answer.content], timestamp: 3_604_000, completedAt: 3_605_000 };
  for (const stretch of [[completion, shell, wakeup], [shell, completion, wakeup], [completion, wakeup, shell]]) {
    const { groups } = plan([user, oldAnswer, ...stretch, newAnswer]);
    const fold = groups.findIndex((group) => group.kind === "process");
    assert.deepEqual(groups.slice(2, fold).map(({ idx }) => stretch[idx - 2]), stretch.filter((msg) => msg !== wakeup));
    assert.deepEqual(groups[fold].processMessages.map(({ idx }) => idx), [5]);
    assert.equal(groups[fold + 1].options.turnDurationSeconds, 2);
  }
});

test("truncation rules out compaction only with room in the reply model's window", () => {
  const active = { provider: "p", modelId: "m" };
  const reply = { role: "assistant", provider: "p", model: "m", stopReason: "length",
    content: [{ type: "thinking", thinking: "reasoning" }], usage: { totalTokens: 8_192 } };
  assert.equal(endedWithContextRoom(reply, 16_384, active), false);
  assert.equal(endedWithContextRoom(reply, 16_385, active), true);
  const usage = { input: 10_000, output: 10_000, cacheRead: 50_000, cacheWrite: 10_000 };
  assert.equal(endedWithContextRoom({ ...reply, usage }, 100_000, active), false);
  assert.equal(endedWithContextRoom({ ...reply, usage: { ...usage, totalTokens: 79_999 } }, 100_000, active), true);
  for (const model of [{ ...active, provider: "other" }, { ...active, modelId: "other" }]) {
    assert.equal(endedWithContextRoom(reply, 100_000, model), false);
  }
  for (const window of [undefined, 0, -1]) assert.equal(endedWithContextRoom(reply, window, active), false);
  for (const usage of [undefined, { totalTokens: 0 }]) {
    assert.equal(endedWithContextRoom({ ...reply, usage }, 100_000, active), false);
  }
});

test("a hidden wakeup opens an empty process group with the same identity as its eventual persisted Steps", () => {
  const messages = [user, answer, hidden()];
  const live = plan(messages, { live: true, streaming: true });
  const group = live.mounted.at(-1);
  assert.equal(group.kind, "process");
  assert.equal(group.streamingOnly, true);
  assert.deepEqual(group.processMessages, []);
  assert.deepEqual(live.mounted.slice(0, -1).map((slot) => slot.idx), [0, 1]);
  const persisted = plan([...messages, { ...answer, content: [{ type: "thinking", thinking: "work" }, ...answer.content] }]);
  assert.equal(persisted.groups.find((item) => item.kind === "process").firstIdx, group.firstIdx);
});

test("in-run subagent reports stay with Steps before, during and after the next assistant", () => {
  const saved = batch(tool("saved", "bash"));
  const notice = { role: "custom", customType: "pi-web:subagent-notification", display: true, details: { delivery: "steer" }, content: "report" };
  const other = { role: "custom", customType: "extension", display: true, content: "other" };
  const messages = [user, saved, result("saved"), notice, other];
  const final = { ...answer, content: [{ type: "thinking", thinking: "NEXT" }, ...answer.content] };
  for (const [items, props, expected] of [
    [messages, { live: true }, [1, 3]], [messages, { live: true, streaming: true }, [1, 3]],
    [[...messages, final], {}, [1, 3, 4, 5]], [[user, answer, notice, saved], { live: true }, [2, 3]],
  ]) {
    const { groups } = plan(items, props);
    const folds = groups.filter((group) => group.kind === "process");
    assert.equal(folds.length, 1);
    assert.deepEqual(folds[0].processMessages.map(({ idx }) => idx), expected);
    assert.ok(!groups.some(({ idx }) => items[idx] === notice));
  }
});

test("replies that only wait for a command stay in Steps, in order, until the turn's real answer", () => {
  const status = { role: "custom", customType: "pi-web:bash-status", display: false, content: "" };
  const step = (id) => [batch(tool(id, "bash")), result(id)];
  const steps = (messages, props) => {
    const { groups } = plan(messages, props);
    const folds = groups.filter((group) => group.kind === "process");
    assert.equal(folds.length, 1);
    return [folds[0].processMessages.map(({ idx }) => idx), groups.filter((group) => group !== folds[0]).map(({ idx }) => idx)];
  };
  const waited = [user, ...step("a"), answer];
  assert.deepEqual(steps(waited, { live: true, waiting: true }), [[1, 3], [0]]);
  // The browser gets the status message only on a reload.
  assert.deepEqual(steps([...waited, ...step("b")], { live: true }), [[1, 3, 4], [0, 5]]);
  assert.deepEqual(steps([...waited, status, ...step("b"), answer, status, answer]), [[1, 3, 5, 7], [0, 9]]);
  // Stop while waiting: nothing follows, so the reply is the answer.
  assert.deepEqual(steps([...waited, status]), [[1], [0, 3]]);
});

test("live turns pin their latest plan, settled turns keep only their last update in place", () => {
  const todo = (id, content) => tool(id, "agy_todo", { entries: [{ content, status: "in_progress" }] });
  const command = (id) => tool(id, "agy_bash", { command: id });
  const { groups } = plan([
    user, batch(todo("old", "Old step"), command("command-1")),
    batch(command("command-2"), todo("settled", "Settled step")), answer,
    user, batch(todo("live", "Live step")),
  ], { live: true, streaming: true, locateEntryId: "entry-5" });
  const [settled, live] = groups.filter((group) => group.kind === "process");
  assert.equal(settled.plan, undefined);
  assert.deepEqual(settled.processMessages.flatMap(({ options }) => options.messageOverride.content.map((block) => block.toolCallId)),
    ["command-1", "command-2", "settled"]);
  assert.equal(live.plan.current.content, "Live step");
  assert.deepEqual(live.processMessages, []);
  assert.equal(live.revealProcess, true);
});

test("live Steps confirm agy dispatch only after the matching result is acknowledged", () => {
  const delegate = tool("delegate", "agy_tool", { title: "agy subagent: Researcher" });
  const other = tool("other", "agy_tool", { title: "Ordinary tool" });
  const message = batch(other, delegate);
  const ack = { ...result("delegate"), details: { agy: { name: "invoke_subagent", status: "completed" } } };
  const waiting = { kind: "waiting_model" };
  const latched = { current: null };
  for (const [phase, results, expected] of [
    [null, [], "agy sub-agent: Researcher"], [{ kind: "running_tools", tools: [{ id: "delegate", name: "agy_tool" }] }, [], "agy sub-agent: Researcher"],
    [waiting, [{ ...ack, toolCallId: "other" }], "agy sub-agent: Researcher"],
    [waiting, [ack], "Delegated to Researcher"], [waiting, [{ ...ack, isError: true }], "agy sub-agent: Researcher"],
  ]) {
    const summary = liveProcessSummary(message, phase, new Map(results.map((item) => [item.toolCallId, item])), t, false);
    assert.equal(latchedLiveProcessSummary(summary, true, latched, "Thinking"), expected);
  }
});

const history = (entryIds, oldestEntryId, hasMore = true) => ({ entryIds, oldestEntryId, hasMore });

test("a second locate aborts the first; search waits for the mounted slot", async () => {
  const owner = { current: null };
  const old = beginLocate(owner);
  const search = beginLocate(owner);
  assert.equal(owner.current, search);
  assert.equal(isLocateAbortError(old.signal.reason, old.signal), true);
  assert.equal(shouldAbortLocateOnLeafChange(null, "initial"), false);
  assert.equal(shouldAbortLocateOnLeafChange("initial", "branch"), true);
  const pending = { entryId: "deep", matchesTarget: true };
  await loadOutlineEntry("deep", history(["tail"], "tail"), async () => history(["deep"], "deep"), search.signal);
  assert.equal(resolveActiveLocateEntryId({ outline: { entryId: "old", aborted: old.signal.aborted }, search: pending, restore: null }), "deep");
  for (const [elementFound, expected] of [[false, "retry"], [true, "commit"]]) {
    assert.equal(decideSearchScrollCommit({ pending, searchTarget: pending, elementFound }), expected);
  }
});

test("locate errors distinguish exhausted branches, failed loads and stalled history", () => {
  for (const [reason, otherBranch, key] of [
    ["exhausted", true, "chat.locateOtherBranch"], ["exhausted", false, "chat.locateNotFound"],
    ["stalled", false, "chat.locateHistoryStalled"], ["load_failed", false, "chat.locateLoadFailed"],
  ]) assert.equal(formatLocateError(new OutlineLocateError(reason, "detail"), (key) => key, otherBranch), key);
  assert.equal(formatLocateError(new Error("unclassified"), (key) => key), "chat.locateNotFound");
});

const render = (component, props) => renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(component, props)));

test("the draft cwd chip prefers its own detached checkout and hides branch choices inside subdirectories", () => {
  const worktrees = [{ path: "/repo", branch: "main", isMain: true }, { path: "/linked", branch: null, isMain: false }];
  const worktreeInfo = { forCwd: "/repo", projectRoot: "/repo", currentWorktreePath: "/repo", worktrees };
  const props = { projectPaths: ["/repo"], projectNameByRoot: new Map([["/repo", "Renamed"]]), onChange: async () => {} };
  const html = render(NewSessionCwdControl, { ...props, cwd: "/linked", worktreeInfo });
  assert.match(html, /new-session-pick-label">Renamed/);
  assert.match(html, /new-session-pick-label">linked/);
  const sub = render(NewSessionCwdControl, { ...props, cwd: "/repo/sub", worktreeInfo: { ...worktreeInfo, forCwd: "/repo/sub", isTopLevel: false } });
  assert.doesNotMatch(sub, /is-secondary/);
});

test("a mouse over a notice or keyboard focus holds it; a click or tap does not", () => {
  let held = null;
  const setHeld = (next) => { held = typeof next === "function" ? next(held) : next; };
  const [a, b] = ["a", "b"].map((id) => noticeHoldHandlers(id, setHeld));
  const event = ({ pointerType = "mouse", keyboard = false, hovered = false } = {}) => ({
    nativeEvent: { pointerType }, target: { matches: () => keyboard },
    currentTarget: { matches: () => hovered, querySelector: () => keyboard ? {} : null },
  });
  a.onPointerEnter(event({ pointerType: "touch" })); a.onFocus(event());
  assert.equal(held, null, "tap");
  a.onPointerEnter(event()); a.onFocus(event());
  assert.equal(held, "a", "mouse");
  a.onPointerLeave(event());
  assert.equal(held, null, "clicked, then left");
  a.onFocus(event({ keyboard: true })); a.onPointerLeave(event({ keyboard: true }));
  assert.equal(held, "a", "keyboard focus outlasts the mouse");
  b.onPointerEnter(event()); a.onBlur(event());
  assert.equal(held, "b", "a's blur leaves b's hold");
});

test("each notice can be closed, except the permanent session-ended one", () => {
  const html = render(NoticeShelf, { onPauseChange() {}, onDismiss() {}, notices: ["n1", "n2", "session-ended"].map((id) => ({ id, type: "info", message: id })) });
  assert.equal((html.match(/<button[^>]*aria-label="Close"/g) ?? []).length, 2);
  assert.doesNotMatch(html.slice(html.indexOf("session-ended")), /<button/);
});

test("the new session page keeps its cwd picker and composer when there are no messages", () => {
  const html = render(ChatWindow, { session: null, newSessionCwd: "/repo", newSessionDraftKey: "draft", onNewSessionCwdChange: async () => {} });
  assert.match(html, /new-session-pick-label">repo/);
  assert.match(html, /<textarea/);
});
