import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Script } from "node:vm";
import { createJiti } from "jiti";
import ts from "typescript";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFile } from "node:fs/promises";
import { MOUNTED_GROUP_LIMIT } from "../lib/chat-lazy-load.ts";

// === ChatWindow.attach-files.test.mjs ===
{
const jiti = createJiti(import.meta.url);
const { dropMentionText, splitDroppedItems } = await jiti.import("../lib/file-upload-client.ts");

const sourceText = readFileSync(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const source = ts.createSourceFile("ChatWindow.tsx", sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

/** Compiles one `const name = useCallback(<arrow>, deps)` from ChatWindow against the given scope. */
function chatWindowCallback(name, context) {
  function findCallback(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name) {
      return node.initializer.arguments[0];
    }
    return ts.forEachChild(node, findCallback);
  }
  return new Script(ts.transpileModule(findCallback(source).getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText).runInNewContext(context);
}

/** Runs ChatWindow's real drop path with a fake upload endpoint and chat input. */
async function run(act, { cwd = "/project", response, upload } = {}) {
  const calls = { images: [], uploads: [], mentions: [], notices: [], refreshes: 0 };
  const scope = {
    session: null,
    newSessionCwd: cwd,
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
    splitDroppedItems,
    dropMentionText,
    uploadFiles: async (target, uploads, strategy) => {
      calls.uploads.push([target, uploads.map((file) => file.path), strategy]);
      return upload ? await upload() : response;
    },
  };
  scope.onDrop = chatWindowCallback("onDrop", scope);
  scope.onAttachFiles = chatWindowCallback("onAttachFiles", scope);
  await act(scope);
  await new Promise((resolve) => setImmediate(resolve));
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
  assert.deepEqual(calls.mentions, ["@report.pdf @server.log "]);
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
  assert.deepEqual(calls.mentions, ["@server.log "]);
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
  assert.deepEqual(calls.mentions, ["@src/ "]);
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
}

// === ChatWindow.hidden-window.test.mjs ===
{
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const display = await jiti.import("../lib/message-display.ts");
const lazy = await jiti.import("../lib/chat-lazy-load.ts");
const outline = await jiti.import("../lib/chat-outline-jump.ts");
const modelTiming = await jiti.import("../lib/model-timing.ts");
const agyTodo = await jiti.import("../lib/agy-todo.ts");
const { agyDelegationLabel, toolPresentation } = await jiti.import("../lib/tool-names.ts");
const { imageToolDisplayKind } = await jiti.import("../lib/image-generation.ts");
const { enLocale } = await jiti.import("../lib/i18n/messages/en.ts");
const { translateMessage } = await jiti.import("../lib/i18n/format.ts");
const file = ts.createSourceFile("ChatWindow.tsx", readFileSync(new URL("./ChatWindow.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function find(node, predicate) {
  if (predicate(node)) return node;
  return ts.forEachChild(node, (child) => find(child, predicate));
}
// Execute the complete production grouping + mounted-window JSX, not a copied filter.
const renderBody = find(file, (node) => ts.isArrowFunction(node) && ts.isBlock(node.body)
  && node.body.statements.some((statement) => ts.isVariableStatement(statement)
    && statement.declarationList.declarations.some((declaration) => declaration.name.getText(file) === "renderGroup")));
assert.ok(renderBody);
const helpers = ["hasFinalAssistantAnswer", "findFinalAssistantIndex", "elapsedProcessSeconds", "isLiveProcessActivity", "lastStreamingBlock", "latchedLiveProcessSummary", "imageStepLabel", "liveProcessSummary", "formatTurnActivity"]
  .map((name) => find(file, (node) => ts.isFunctionDeclaration(node) && node.name?.text === name).getText(file)).join("\n");
const groupPlan = file.text.slice(file.text.indexOf("  const streamingPlan ="), file.text.indexOf("  const wasFocusedPaneRef"));
const code = ts.transpileModule(`${helpers}\n${groupPlan}\nreturn (${renderBody.getText(file)})();`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
}).outputText;

function render(messages, locate = null, overrides = {}) {
  const entryIds = messages.map((_, index) => `entry-${index}`);
  const mountedRangeRef = { current: null };
  const scope = {
    React, useMemo: (build) => build(), searchBlock: null, ...display, ...lazy, ...outline, ...modelTiming, ...agyTodo, messages, entryIds, messageKeys: entryIds, mountedRangeRef,
    // Leaf presentation is intentionally simple; grouping and slicing are real.
    groupBoundaries: display.getMessageGroupBoundaries(messages, { openTail: Boolean(overrides.agentRunning || overrides.streamState?.isStreaming) }),
    MessageView: ({ message, turnDurationSeconds }) => React.createElement("p", { "data-duration": turnDurationSeconds }, message.role === "bashExecution" ? `SHELL:${message.command}` : typeof message.content === "string" ? message.content : (message.content ?? []).map((block) => block.text ?? (block.toolName === "ask_user" ? block.input?.question : "") ?? "").join("")),
    ProcessDetailsGroup: ({ children }) => React.createElement("section", null, children),
    getImageGenerationResult: () => null, IMAGE_RESULT_TYPE: "image-result",
    agyDelegationLabel, toolPresentation, imageToolDisplayKind,
    getModelDisplayName: () => "model", modelNames: new Map(),
    messageCwd: "/project", imageConfig: null, sideChatStartIdx: -1,
    sessionBusy: false, sessionEnded: false, bashRunning: false, directImageRunning: false, liveUserEntryIds: new Map(),
    session: { id: "s1" }, sessionIdRef: { current: "s1" },
    streamState: { isStreaming: false }, streamingParts: {}, streamingAssistant: null,
    completedAssistantParts: messages.map((message) => message.role === "assistant" ? display.partitionAssistantMessage(message) : null),
    writtenFilesByAssistantIndex: new Map(), routinesByAssistantIndex: new Map(), turnActivityByAssistantIndex: new Map(), processTurnMetaByBoundary: new Map(), getLiveProcessTurnMeta: () => undefined,
    activeToolResults: new Map(), liveToolResultsMap: new Map(), persistedToolResultsMap: new Map(), toolClocks: new Map(), agentPhase: null,
    questionState: { answers: new Map(), activeQuestionId: null, cardAnswerIndexes: new Set() }, handleChatSend() {},
    liveProcessSummaryRef: { current: null }, isCompacting: false, isMobile: false,
    pendingOutlineJump: locate ? { entryId: locate, signal: { aborted: false } } : null,
    pendingSearchScroll: null, pendingScrollRestore: null, searchTarget: null,
    editEntryId: null, isNew: false, forkingEntryId: null, continuePrompt: null,
    recoverTruncation: false, compactError: null, openFileFromSession() {}, onOpenSession() {},
    handleChatFork() {}, handleEditContent() {}, cancelEdit() {}, handleContinue() {}, handleCompact() {},
    mountLimit: lazy.MOUNTED_GROUP_LIMIT, unmountedNewerCount: 0, hasEarlierMessages: false,
    sentinelRef: { current: null }, newerSentinelRef: { current: null }, triggerLoadEarlier() {},
    t: (key) => key, formatDuration: () => "", displayToolName: (name) => name,
    ...overrides,
  };
  const element = new Function(...Object.keys(scope), code)(...Object.values(scope));
  return { html: renderToStaticMarkup(element), range: mountedRangeRef.current, entryIds };
}
const hidden = () => ({ role: "custom", customType: "internal", display: false, content: "HIDDEN" });
const user = { role: "user", content: "QUESTION" };
const answer = { role: "assistant", content: [{ type: "text", text: "ANSWER" }], stopReason: "stop" };

test("creates JSX only for mounted slots, and routes partial output to the persisted active call", () => {
  const activeToolResults = new Map([["running", { content: "partial" }]]);
  const persistedToolResultsMap = new Map();
  const created = [];
  const messages = [...Array.from({ length: 60 }, () => [user, answer]).flat(), user,
    { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", toolCallId: "running", toolName: "bash", input: {} }] }];
  const { range } = render(messages, null, { sessionBusy: true, activeToolResults, liveToolResultsMap: activeToolResults, persistedToolResultsMap,
    React: { ...React, createElement(type, props, ...children) {
      if (props?.message) created.push(props);
      return React.createElement(type, props, ...children);
    } },
  });
  assert.equal(range.totalCount, messages.length);
  assert.equal(created.length, lazy.MOUNTED_GROUP_LIMIT);
  assert.ok(created.slice(0, -1).every((props) => props.toolResults === persistedToolResultsMap));
  assert.equal(created.at(-1).toolResults, activeToolResults);
});

test("finishing an outline jump during a running turn preserves the mounted window", () => {
  const messages = [
    ...Array.from({ length: 60 }, () => [user, answer]).flat(),
    user, ...Array.from({ length: 80 }, hidden),
  ];
  const running = { sessionBusy: true };
  const located = render(messages, "entry-60", running);
  const settled = render(messages, null, {
    ...running,
    unmountedNewerCount: located.range.totalCount - located.range.endIndex,
  });
  assert.deepEqual(settled.range, located.range);
  assert.equal(settled.html, located.html);
  assert.equal(settled.range.endIndex - settled.range.startIndex, lazy.MOUNTED_GROUP_LIMIT);
});

test("Q/A plus 60 hidden tail messages keeps the real answer in final mounted output", () => {
  const messages = [user, answer, ...Array.from({ length: 60 }, hidden)];
  const { html, range, entryIds } = render(messages);
  assert.match(html, /QUESTION/);
  assert.match(html, /ANSWER/);
  assert.match(html, /data-entry-id="entry-1"/);
  assert.doesNotMatch(html, /HIDDEN|chat.loadEarlier/);
  assert.deepEqual(range, { startIndex: 0, endIndex: 2, totalCount: 2 });
  assert.equal(messages.length, 62);
  assert.equal(entryIds.length, 62);
});

test("ask_user and preceding text stay outside the collapsed process group", () => {
  const message = { role: "assistant", content: [
    { type: "toolCall", toolCallId: "bash", toolName: "bash", input: { command: "pwd" } },
    { type: "text", text: "CLARIFICATION" },
    { type: "toolCall", toolCallId: "question", toolName: "ask_user", input: { question: "WHICH OPTION?" } },
  ] };
  const { html } = render([user, message, { role: "toolResult", toolCallId: "question", content: [] }]);
  assert.match(html, /CLARIFICATIONWHICH OPTION\?/);
  assert.doesNotMatch(html.match(/<section>[\s\S]*?<\/section>/)?.[0] ?? "", /CLARIFICATION|WHICH OPTION/);
  assert.match(html, /<\/section>[\s\S]*CLARIFICATIONWHICH OPTION\?/);
});

test("extension completion and shell cards stay between the old answer and the new process fold", () => {
  const oldAnswer = { ...answer, timestamp: 1000, completedAt: 2000 };
  const completion = { role: "custom", customType: "completion", display: true, content: "COMPLETION", timestamp: 3000 };
  const wakeup = { ...hidden(), timestamp: 3_603_000 };
  const shell = { role: "bashExecution", command: "pwd", output: "/tmp", timestamp: 4000 };
  const newAnswer = { ...answer, content: [{ type: "thinking", thinking: "work" }, { type: "text", text: "NEW ANSWER" }], timestamp: 3_604_000, completedAt: 3_605_000 };
  for (const stretch of [[completion, shell, wakeup], [shell, completion, wakeup], [completion, wakeup, shell]]) {
    const { html } = render([user, oldAnswer, ...stretch, newAnswer]);
    assert.match(html, /ANSWER[\s\S]*COMPLETION[\s\S]*<section>/);
    assert.match(html, /ANSWER[\s\S]*SHELL:pwd[\s\S]*<section>/);
    assert.match(html, /<\/section>[\s\S]*data-duration="2"[^>]*>NEW ANSWER/);
    assert.doesNotMatch(html.match(/<section>[\s\S]*?<\/section>/)?.[0] ?? "", /COMPLETION|SHELL|NEW ANSWER/);
    assert.doesNotMatch(html, /HIDDEN/);
  }
});

test("hidden-only wakeups have no visible row or ref and open their own streaming process", () => {
  const messages = [user, answer, hidden()];
  const liveMessage = { role: "assistant", content: [{ type: "thinking", thinking: "work" }], timestamp: 5000 };
  const { html, range } = render(messages, null, {
    agentRunning: true, sessionBusy: true, streamState: { isStreaming: true }, streamingAssistant: liveMessage,
    streamingParts: display.partitionAssistantMessage(liveMessage, { isStreaming: true }),
  });
  assert.match(html, /ANSWER[\s\S]*<section>/);
  assert.doesNotMatch(html, /HIDDEN|data-entry-id="entry-2"/);
  assert.deepEqual(range, { startIndex: 0, endIndex: 3, totalCount: 3 });
});

test("keeps in-run subagent reports in Steps before, during, and after the next assistant", () => {
  const saved = { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", toolCallId: "SAVED_CALL", toolName: "bash", input: {} }] };
  const notice = { role: "custom", customType: "pi-web:subagent-notification", display: true, details: { delivery: "steer" }, content: "IN_RUN_REPORT" };
  const other = { role: "custom", customType: "extension", display: true, content: "OTHER_CUSTOM" };
  const messages = [user, saved, { role: "toolResult", toolCallId: "SAVED_CALL", content: [] }, notice, other];
  const next = { role: "assistant", content: [{ type: "thinking", thinking: "NEXT_THOUGHT" }] };
  const running = {
    agentRunning: true, sessionBusy: true,
    MessageView: ({ message }) => React.createElement("p", null, Array.isArray(message.content)
      ? message.content.map((block) => block.toolCallId ?? block.thinking ?? block.text).join("") : message.content),
  };
  const waiting = render(messages, null, running).html;
  const streaming = render(messages, null, {
    ...running, streamState: { isStreaming: true }, streamingAssistant: next,
    streamingParts: display.partitionAssistantMessage(next, { isStreaming: true }),
  }).html;
  const history = render([...messages, { ...answer, content: [...next.content, ...answer.content] }], null, {
    MessageView: running.MessageView,
  }).html;
  for (const [html, steps] of [
    [waiting, /SAVED_CALL[\s\S]*IN_RUN_REPORT/],
    [streaming, /SAVED_CALL[\s\S]*IN_RUN_REPORT[\s\S]*NEXT_THOUGHT/],
    [history, /SAVED_CALL[\s\S]*IN_RUN_REPORT[\s\S]*NEXT_THOUGHT/],
  ]) {
    const folds = [...html.matchAll(/<section>([\s\S]*?)<\/section>/g)];
    assert.equal(folds.length, 1);
    assert.match(folds[0][1], steps);
    assert.equal((html.match(/IN_RUN_REPORT/g) ?? []).length, 1);
  }
  assert.match(waiting, /<\/section>[\s\S]*OTHER_CUSTOM/);
  assert.match(streaming, /<\/section>[\s\S]*OTHER_CUSTOM/);
  assert.match(history, /<\/section>[\s\S]*ANSWER/);

  // A pre-report reply must not send subsequent, already persisted tool calls outside Steps.
  const resumedTools = render([user, answer, notice, saved], null, running).html;
  assert.match(resumedTools, /<section>[\s\S]*IN_RUN_REPORT[\s\S]*SAVED_CALL[\s\S]*<\/section>/);
});

test("live turns pin their own latest plan; settled turns keep only the last update in place", () => {
  const toolBatch = (...content) => ({ role: "assistant", stopReason: "toolUse", content });
  const todo = (id, content) => ({ type: "toolCall", toolCallId: id, toolName: "agy_todo", input: { entries: [{ content, status: "in_progress" }] } });
  const command = (id) => ({ type: "toolCall", toolCallId: id, toolName: "agy_bash", input: { command: id } });
  const liveMessage = toolBatch(todo("snapshot-4", "Live step"));
  const plans = [];
  const { html } = render([
    user, toolBatch(todo("snapshot-1", "Old step"), command("command-1")),
    toolBatch(command("command-2"), todo("snapshot-2", "Settled step")), answer,
    user, toolBatch(todo("snapshot-3", "Previous live step")),
  ], "entry-5", {
    sessionBusy: true, streamState: { isStreaming: true }, streamingAssistant: liveMessage,
    streamingParts: display.partitionAssistantMessage(liveMessage, { isStreaming: true }),
    MessageView: ({ message }) => React.createElement("p", null, Array.isArray(message.content)
      ? message.content.map((block) => block.toolCallId ?? block.text).join(" ") : message.content),
    ProcessDetailsGroup: ({ plan, children, toolCallCount }) => {
      plans.push({ step: plan?.current.content, toolCallCount });
      return React.createElement("section", null, children);
    },
  });
  assert.deepEqual(plans, [{ step: undefined, toolCallCount: 2 }, { step: "Live step", toolCallCount: 0 }]);
  assert.match(html, /<section>[\s\S]*<p>command-1<\/p>[\s\S]*<p>command-2 snapshot-2<\/p>[\s\S]*<\/section>[\s\S]*ANSWER/);
  assert.doesNotMatch(html, /snapshot-[134]/);
});

test("live Steps confirm agy dispatch only after the matching result is acknowledged", () => {
  const call = (id, title) => ({ type: "toolCall", toolCallId: id, toolName: "agy_tool", input: { title } });
  const delegate = call("delegate", "agy subagent: Researcher");
  const other = call("other", "Ordinary tool");
  const batch = { role: "assistant", stopReason: "toolUse", content: [other, delegate] };
  const ack = { role: "toolResult", toolCallId: "delegate", content: [], details: { agy: { name: "invoke_subagent", status: "completed" } } };
  const running = (id, label) => ({ kind: "running_tools", tools: [{ id, name: "agy_tool", label }] });
  const waiting = { kind: "waiting_model" };
  const liveProcessSummaryRef = { current: null };
  const summary = (messages, agentPhase, streamingAssistant = null) => {
    const results = new Map(messages.filter((message) => message.role === "toolResult").map((result) => [result.toolCallId, result]));
    const { html } = render([user, ...messages], null, {
      agentRunning: true, sessionBusy: true, agentPhase, liveProcessSummaryRef,
      streamState: { isStreaming: Boolean(streamingAssistant) }, streamingAssistant,
      streamingParts: streamingAssistant ? display.partitionAssistantMessage(streamingAssistant, { isStreaming: true }) : {},
      liveToolResultsMap: results, persistedToolResultsMap: results,
      ProcessDetailsGroup: ({ activeStepSummary }) => React.createElement("section", null, activeStepSummary),
      t: (key, params) => translateMessage("en", key, { en: enLocale.messages }, params),
    });
    return html.match(/<section>(.*?)<\/section>/)?.[1];
  };
  assert.equal(summary([], null, batch), "agy subagent: Researcher");
  assert.equal(summary([batch], running("delegate")), "agy subagent: Researcher");
  assert.equal(summary([batch, { ...ack, toolCallId: "other" }], waiting), "agy subagent: Researcher");
  assert.equal(summary([batch, ack], waiting), "Delegated to Researcher");
  assert.equal(summary([batch, ack], running("other", "Ordinary tool")), "Ordinary tool");
  assert.equal(summary([batch, { ...ack, isError: true }], waiting), "agy subagent: Researcher");
  const webBatch = {
    role: "assistant",
    stopReason: "toolUse",
    content: [{ type: "toolCall", toolCallId: "ws", toolName: "agy_tool", input: { title: '"foo" on Web', kind: "search", query: "foo" } }],
  };
  assert.equal(summary([webBatch], running("ws", "agy tool")), "web_search");
});

test("ordinary no-answer turns skip hidden slots and preserve ids and locate-window bookkeeping", () => {
  const messages = [...Array.from({ length: 60 }, hidden), user, ...Array.from({ length: 60 }, hidden)];
  const { html, range } = render(messages, "entry-60");
  assert.match(html, /QUESTION/);
  assert.match(html, /data-entry-id="entry-60"/);
  assert.doesNotMatch(html, /HIDDEN|chat.loadEarlier/);
  assert.deepEqual(range, { startIndex: 0, endIndex: 1, totalCount: 1 });
});
}

// === ChatWindow.keep-tab-open.test.mjs ===
{
const source = ts.createSourceFile("ChatWindow.tsx", readFileSync(new URL("./ChatWindow.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const component = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "ChatWindow");
assert.ok(component?.body);
const callbackNames = [
  "keepTabOpen", "handleChatFork", "handleChatSend", "handleSteerWithSubmit",
  "handleFollowUpWithSubmit", "handlePromptWithStreamingBehaviorWithSubmit",
];
const declarations = callbackNames.map((name) => {
  const declaration = component.body.statements
    .filter(ts.isVariableStatement)
    .flatMap((statement) => [...statement.declarationList.declarations])
    .find((node) => node.name.getText(source) === name);
  assert.ok(declaration?.initializer, `Missing callback: ${name}`);
  return `const ${declaration.getText(source)};`;
});
function compile(text) {
  return new Script(ts.transpileModule(text, {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText);
}
const callbacksScript = compile(`(() => { ${declarations.join("\n")} return { ${callbackNames.join(", ")} }; })()`);

// Only model useCallback's dependency comparison. Each render has a fresh VM
// scope so a missing dependency really does retain the previous render's closure.
function callbackRenderer() {
  const slots = [];
  return (bindings) => {
    let index = 0;
    return callbacksScript.runInNewContext({
      ...bindings,
      useCallback(callback, deps) {
        const previous = slots[index];
        if (!previous || deps.length !== previous.deps.length || deps.some((dep, i) => !Object.is(dep, previous.deps[i]))) {
          slots[index] = { callback, deps };
        }
        return slots[index++].callback;
      },
    });
  };
}

function bindingsFor(events, overrides = {}) {
  return {
    sessionRef: { current: { id: "own-tab" } },
    session: { id: "stale-render" },
    selectedSession: { id: "globally-selected-tab" },
    sessionIdRef: { current: "other-runtime-id" },
    onKeepTabOpen: (id) => events.push(["keep", id]),
    handleFork() {}, handleSend() {}, handleSteer() {}, handleFollowUp() {},
    handlePromptWithStreamingBehavior() {}, agentRunning: false, sessionRunning: false, isCompacting: false,
    t: (key) => key,
    getForkSessionName: (source, prefix) => `${prefix}${source.id}`,
    outlineJumpControllerRef: { current: null },
    setPendingOutlineJump() {}, setPendingSearchScroll() {},
    setUnmountedNewerCount() {}, setMountLimit() {}, MOUNTED_GROUP_LIMIT: 80,
    requestAnimationFrame(callback) { callback(); },
    ...overrides,
  };
}

test("keepTabOpen reads its own tab ref on every call, including identity replacement and draft transitions", () => {
  const events = [];
  const bindings = bindingsFor(events);
  const { keepTabOpen } = callbackRenderer()(bindings);
  keepTabOpen();
  bindings.selectedSession = { id: "another-global-selection" };
  keepTabOpen();
  bindings.sessionRef.current = { id: "replacement-tab" };
  keepTabOpen();
  bindings.sessionRef.current = null;
  keepTabOpen();
  bindings.sessionRef.current = { id: "created-from-draft" };
  keepTabOpen();
  assert.deepEqual(events, [
    ["keep", "own-tab"], ["keep", "own-tab"],
    ["keep", "replacement-tab"], ["keep", "created-from-draft"],
  ]);
});

for (const hasCallback of [true, false]) {
  for (const session of [{ id: "own-tab" }, null]) {
    test(`fork preserves entry and promise (callback=${hasCallback}, draft=${session === null})`, async () => {
      const events = [];
      const promise = Promise.resolve("forked-session");
      const { handleChatFork } = callbackRenderer()(bindingsFor(events, {
        sessionRef: { current: session },
        onKeepTabOpen: hasCallback ? (id) => events.push(["keep", id]) : undefined,
        handleFork(entryId, name) { events.push(["fork", entryId, name]); return promise; },
      }));
      const result = handleChatFork("original-entry-id");
      assert.equal(result, promise);
      assert.deepEqual(events, [
        ...(hasCallback && session ? [["keep", "own-tab"]] : []),
        ["fork", "original-entry-id", session ? "session.forkNamePrefixown-tab" : undefined],
      ]);
      assert.equal(await result, "forked-session");
    });
  }
}

test("fork forwards failure through the original promise after keeping the source tab", async () => {
  const events = [];
  const error = new Error("fork failed");
  const promise = Promise.reject(error);
  const { handleChatFork } = callbackRenderer()(bindingsFor(events, {
    handleFork(entryId) { events.push(["fork", entryId]); return promise; },
  }));
  const result = handleChatFork("failed-entry");
  assert.equal(result, promise);
  await assert.rejects(result, (actual) => actual === error);
  assert.deepEqual(events, [["keep", "own-tab"], ["fork", "failed-entry"]]);
});

const images = [{ data: "aW1hZ2U=", mimeType: "image/png" }];
const entrances = [
  ["handleChatFork", "handleFork", ["entry-id"], ["entry-id", "session.forkNamePrefixown-tab"]],
  ["handleChatSend", "handleSend", ["ordinary message", images]],
  ["handleSteerWithSubmit", "handleSteer", ["steer message", images]],
  ["handleFollowUpWithSubmit", "handleFollowUp", ["follow-up message", images]],
  ["handlePromptWithStreamingBehaviorWithSubmit", "handlePromptWithStreamingBehavior", ["streaming steer", "steer", images]],
  ["handlePromptWithStreamingBehaviorWithSubmit", "handlePromptWithStreamingBehavior", ["streaming follow-up", "followUp", images]],
];
for (const [name, delegate, args, delegatedArgs = args] of entrances) {
  test(`${name} ${args[0]} keeps first, forwards arguments, and follows callback dependency changes`, async () => {
    const events = [];
    const promise = Promise.resolve("accepted");
    const bindings = bindingsFor(events, {
      [delegate](...received) {
        if (delegate === "handleFork") {
          assert.equal(received.pop(), false, "idle message forks use the replacement path");
          assert.equal(typeof received.pop(), "function", "message draft is recovered after fork succeeds");
        }
        assert.deepEqual(received, delegatedArgs);
        received.forEach((value, i) => assert.equal(value, delegatedArgs[i]));
        events.push(["work", delegate]);
        return promise;
      },
    });
    const render = callbackRenderer();
    const first = render(bindings);
    const unchanged = render(bindings);
    assert.equal(unchanged[name], first[name]);
    const firstResult = first[name](...args);
    if (name !== "handleChatSend") assert.equal(firstResult, promise);
    await firstResult;
    assert.deepEqual(events, [["keep", "own-tab"], ["work", delegate]]);

    events.length = 0;
    const updated = render({ ...bindings, onKeepTabOpen: (id) => events.push(["new-keep", id]) });
    await updated[name](...args);
    assert.deepEqual(events, [["new-keep", "own-tab"], ["work", delegate]]);

    events.length = 0;
    const withoutCallback = render({ ...bindings, onKeepTabOpen: undefined });
    await withoutCallback[name](...args);
    assert.deepEqual(events, [["work", delegate]]);
  });
}

test("ordinary send keeps immediately and delegates without a second scroll", async () => {
  const events = [];
  let finishSend;
  const pendingSend = new Promise((resolve) => { finishSend = resolve; });
  const frames = [];
  const bindings = bindingsFor(events, {
    handleSend(message, attached) {
      assert.equal(message, "send me");
      assert.equal(attached, images);
      events.push(["send"]);
      return pendingSend;
    },
    requestAnimationFrame(callback) { frames.push(callback); },
  });
  const result = callbackRenderer()(bindings).handleChatSend("send me", images);
  assert.deepEqual(events, [["keep", "own-tab"], ["send"]]);
  assert.equal(frames.length, 0);
  finishSend();
  await result;
  assert.equal(frames.length, 0);
  assert.deepEqual(events, [["keep", "own-tab"], ["send"]]);
});

// Locate the actual initial-prompt effect by its dependency, then execute it.
const initialPromptEffect = component.body.statements
  .filter(ts.isExpressionStatement)
  .map((statement) => statement.expression)
  .find((node) => ts.isCallExpression(node) && node.expression.getText(source) === "useEffect"
    && ts.isArrayLiteralExpression(node.arguments[1])
    && node.arguments[1].elements.some((dep) => ts.isIdentifier(dep) && dep.text === "initialPrompt"));
assert.ok(initialPromptEffect, "Missing initial prompt effect");
const initialPromptScript = compile(`(${initialPromptEffect.arguments[0].getText(source)})`);

test("initial prompt keeps the owning tab before automatic send, once and only when ready", () => {
  const events = [];
  const bindings = bindingsFor(events, {
    initialPrompt: "quoted question", initialPromptSentRef: { current: false },
    loading: false, error: null,
    onInitialPromptConsumed: (id) => events.push(["consumed", id]),
    handleSend: (message) => events.push(["send", message]),
  });
  const { keepTabOpen } = callbackRenderer()(bindings);
  const runEffect = (overrides = {}) => initialPromptScript.runInNewContext({ ...bindings, keepTabOpen, ...overrides })();
  runEffect({ loading: true });
  runEffect({ error: "load failed" });
  runEffect({ initialPrompt: "" });
  runEffect({ sessionIdRef: { current: null }, session: null });
  assert.deepEqual(events, []);
  assert.equal(bindings.initialPromptSentRef.current, false);
  runEffect();
  runEffect();
  assert.deepEqual(events, [
    ["consumed", "other-runtime-id"], ["keep", "own-tab"], ["send", "quoted question"],
  ]);
});
}

// === ChatWindow.locate.test.mjs ===
{
const {
  decideSearchScrollCommit,
  getOutlineMountedRange,
  isLocateAbortError,
  loadOutlineEntry,
  nextOutlineTargetIndex,
  resolveActiveLocateEntryId,
  shouldAbortLocateOnLeafChange,
} = await createJiti(import.meta.url).import("../lib/chat-outline-jump.ts");

const page = (ids, cursor, hasMore = true) => ({ entryIds: ids, oldestEntryId: cursor, hasMore });

function createSharedLocate() {
  let owner = null;
  let pendingOutline = null;
  let pendingSearch = null;
  let pendingRestore = null;
  let hidden = false;
  let handledSearch = null;

  const start = (kind, entryId) => {
    owner?.abort();
    const controller = new AbortController();
    owner = controller;
    if (kind !== "outline") pendingOutline = pendingOutline ? { ...pendingOutline, aborted: true } : null;
    if (kind !== "search") pendingSearch = null;
    if (kind === "search") pendingSearch = { entryId, matchesTarget: false };
    if (kind === "restore") {
      pendingRestore = { entryId };
      hidden = true;
    }
    return controller;
  };

  return {
    start,
    setOutlinePending(entryId, signal) {
      pendingOutline = { entryId, aborted: signal.aborted };
    },
    setSearchReady(entryId) {
      pendingSearch = { entryId, matchesTarget: true };
    },
    activeEntryId() {
      return resolveActiveLocateEntryId({
        outline: pendingOutline,
        search: pendingSearch,
        restore: pendingRestore,
      });
    },
    finishRestoreAbort(error, signal) {
      if (!isLocateAbortError(error, signal) && !signal.aborted) return false;
      pendingRestore = null;
      hidden = false;
      return true;
    },
    commitSearch(elementFound) {
      const decision = decideSearchScrollCommit({
        pending: pendingSearch,
        searchTarget: pendingSearch?.matchesTarget ? pendingSearch : null,
        elementFound,
      });
      if (decision === "commit") {
        handledSearch = pendingSearch.entryId;
        pendingSearch = null;
      }
      return decision;
    },
    snapshot() {
      return { pendingOutline, pendingSearch, pendingRestore, hidden, handledSearch };
    },
  };
}

test("branch switch abort reveals a hidden restore; initial leaf does not cancel it", async () => {
  const locate = createSharedLocate();
  const restoreController = locate.start("restore", "anchor");
  const running = (async () => {
    try {
      await loadOutlineEntry("anchor", page(["tail"], "tail"), async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return page(["anchor"], "anchor");
      }, restoreController.signal);
      return "ready";
    } catch (error) {
      return locate.finishRestoreAbort(error, restoreController.signal) ? "aborted" : "failed";
    }
  })();

  assert.equal(shouldAbortLocateOnLeafChange(null, "leaf-1"), false);
  assert.equal(locate.snapshot().hidden, true);
  assert.equal(locate.snapshot().pendingRestore.entryId, "anchor");

  if (shouldAbortLocateOnLeafChange("leaf-1", "leaf-2")) restoreController.abort();
  assert.equal(await running, "aborted");
  assert.equal(locate.snapshot().hidden, false);
  assert.equal(locate.snapshot().pendingRestore, null);
});

test("search retries until the target slot is committed and ignores aborted outline priority", async () => {
  const locate = createSharedLocate();
  const outlineController = locate.start("outline", "old-outline");
  locate.setOutlinePending("old-outline", outlineController.signal);

  const searchController = locate.start("search", "deep-assistant");
  outlineController.abort();
  locate.setOutlinePending("old-outline", outlineController.signal);
  assert.equal(locate.activeEntryId(), null);

  await loadOutlineEntry("deep-assistant", page(["user"], "user"), async () => page(["deep-assistant"], "deep-assistant"), searchController.signal);
  locate.setSearchReady("deep-assistant");
  assert.equal(locate.activeEntryId(), "deep-assistant");
  assert.equal(locate.commitSearch(false), "retry");
  assert.equal(locate.snapshot().handledSearch, null);
  assert.equal(locate.commitSearch(true), "commit");
  assert.equal(locate.snapshot().handledSearch, "deep-assistant");
});

test("live-tail slot marking mounts a deep assistant instead of the turn start", () => {
  const slots = [];
  let outlineTargetIndex = -1;
  const targetId = "assistant-70";
  for (let i = 0; i < 80; i++) {
    const id = i === 70 ? targetId : `m${i}`;
    outlineTargetIndex = nextOutlineTargetIndex(outlineTargetIndex, slots.length, [id], targetId);
    slots.push([id]);
  }
  const range = getOutlineMountedRange(slots.length, outlineTargetIndex);
  assert.equal(outlineTargetIndex, 70);
  assert.ok(range.startIndex <= 70 && range.endIndex > 70);
  assert.ok(range.endIndex - range.startIndex <= MOUNTED_GROUP_LIMIT);
  assert.ok(getOutlineMountedRange(slots.length, 0).endIndex <= 70);
});
}

// === ChatWindow.process-details.test.mjs ===
{
const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");

test("keeps one process group identity from streaming into the persisted assistant", async () => {
  assert.doesNotMatch(source, /key="streaming-process-group"/);
  const expressions = [...source.matchAll(/key=\{(`process-group-[^`]+`)\}/g)].map((match) => match[1]);
  assert.equal(expressions.length, 2);
  const [streamingKey, persistedKey] = expressions.map((expression) => (
    new Function("messageKeys", "firstIdx", `return ${expression};`)
  ));
  const { carryMessageKeys, messageRenderKeys } = await createJiti(import.meta.url).import("../lib/message-keys.ts");
  for (const entryIds of [[], ["anchor"]]) {
    const firstIdx = entryIds.length;
    const prompt = { role: "user", content: "question", timestamp: 1 };
    const previous = { messages: [...entryIds.map(() => prompt), prompt], entryIds, aliases: new Map() };
    const next = {
      messages: [...previous.messages, { role: "assistant", content: [{ type: "thinking", thinking: "plan" }], timestamp: 2 }],
      entryIds: [...entryIds, "prompt", "assistant"],
    };
    const liveKeys = messageRenderKeys(entryIds, previous.messages.length, previous.aliases);
    const savedKeys = messageRenderKeys(next.entryIds, next.messages.length, carryMessageKeys(previous, next));
    assert.notEqual(liveKeys[firstIdx], next.entryIds[firstIdx], "the prompt acquires a different entry id");
    assert.equal(streamingKey(liveKeys, firstIdx), persistedKey(savedKeys, firstIdx));
  }
});

test("live process turn meta cache reuses stable process blocks, invalidates on timing or block changes, and clears when turn ends", async () => {
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const { extractTurnWrittenFiles } = await jiti.import("../lib/turn-written-files.ts");
  const { summarizeTurnActivity } = await jiti.import("../lib/turn-activity.ts");

  const start = source.indexOf("  const liveProcessSummaryCacheRef = useRef<");
  const end = source.indexOf("  const streamingPlan =");
  assert.ok(start > 0 && end > start);
  const snippet = ts.transpileModule(
    `${source.slice(start, end)}\nreturn { getLiveProcessTurnMeta, cacheRef: liveProcessSummaryCacheRef };`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText;

  const ref = { current: null };
  const toolResults = new Map();
  let summarizeCalls = 0;
  const runRender = ({ messages, streamingParts, persistedToolResultsMap = toolResults, messageCwd = "/proj" }) => new Function(
    "useRef", "streamingParts", "messages", "persistedToolResultsMap", "messageCwd", "extractTurnWrittenFiles", "summarizeTurnActivity",
    snippet,
  )(
    () => ref,
    streamingParts,
    messages,
    persistedToolResultsMap,
    messageCwd,
    extractTurnWrittenFiles,
    (...args) => { summarizeCalls += 1; return summarizeTurnActivity(...args); },
  );

  const thinkingBlock = { type: "thinking", thinking: "plan" };
  const messages = [{ role: "user", content: "hi" }];
  const proc1 = { role: "assistant", content: [thinkingBlock], timestamp: 1_000, completedAt: 5_000 };
  const first = runRender({ messages, streamingParts: { processMessage: proc1 } }).getLiveProcessTurnMeta(0, proc1);
  assert.equal(summarizeCalls, 1);
  assert.equal(first.activity.thoughtSeconds, 4);

  // New processMessage wrapper & array with the exact same block references (typical during text streaming) hits cache.
  const procSame = { role: "assistant", content: [thinkingBlock], timestamp: 1_000, completedAt: 5_000 };
  const second = runRender({ messages, streamingParts: { processMessage: procSame } }).getLiveProcessTurnMeta(0, procSame);
  assert.equal(second, first);
  assert.equal(summarizeCalls, 1);

  // Updating completedAt or timestamp invalidates cache so fallback thinking duration refreshes.
  const procLater = { role: "assistant", content: [thinkingBlock], timestamp: 1_000, completedAt: 9_000 };
  const third = runRender({ messages, streamingParts: { processMessage: procLater } }).getLiveProcessTurnMeta(0, procLater);
  assert.notEqual(third, first);
  assert.equal(third.activity.thoughtSeconds, 8);
  assert.equal(summarizeCalls, 2);

  // Replacing a block invalidates cache.
  const procNewBlock = { role: "assistant", content: [{ ...thinkingBlock, thinking: "more" }], timestamp: 1_000, completedAt: 9_000 };
  const fourth = runRender({ messages, streamingParts: { processMessage: procNewBlock } }).getLiveProcessTurnMeta(0, procNewBlock);
  assert.notEqual(fourth, third);
  assert.equal(summarizeCalls, 3);

  // Clearing streamingParts.processMessage drops the cached entry.
  runRender({ messages, streamingParts: { processMessage: null } });
  assert.equal(ref.current, null);
});
}

// === ChatWindow.worktree-switcher.test.mjs ===
{
const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const controlStart = source.indexOf("function NewSessionCwdControl");
const controlEnd = source.indexOf("function hasFinalAssistantAnswer", controlStart);
assert.notEqual(controlStart, -1, "NewSessionCwdControl not found");
assert.notEqual(controlEnd, -1, "hasFinalAssistantAnswer not found after NewSessionCwdControl");
const control = source.slice(controlStart, controlEnd);

function find(root, predicate) {
  if (predicate(root)) return root;
  return ts.forEachChild(root, (child) => find(child, predicate));
}
function evaluate(expression, bindings) {
  const js = ts.transpileModule(`return (${expression});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(bindings), js)(...Object.values(bindings));
}

test("sidebar exports the same default and renamed project labels, and clearing a name restores the folder name", async () => {
  const sidebar = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
  const paths = await readFile(new URL("../lib/file-paths.ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(paths, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  const { getFileName } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);
  const parsed = ts.createSourceFile("SessionSidebar.tsx", sidebar, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const declaration = find(parsed, (node) => ts.isVariableDeclaration(node) && node.name.getText(parsed) === "projectNameByRoot");
  const workspaceProjects = [{ key: "repo", root: "/home/user/pi-web" }, { key: "win", root: "C:\\work\\research" }];
  const projectNames = new Map();
  const labels = () => evaluate(declaration.initializer.arguments[0].getText(parsed), { workspaceProjects, projectNames, getFileName })();
  assert.deepEqual([...labels()], [["/home/user/pi-web", "pi-web"], ["C:\\work\\research", "research"]]);
  projectNames.set("repo", "Web 项目");
  assert.equal(labels().get("/home/user/pi-web"), "Web 项目");
  projectNames.delete("repo");
  assert.equal(labels().get("/home/user/pi-web"), "pi-web");
});

test("cwd menu receives the exact sidebar order after reorder, including empty projects and resolved worktree roots", async () => {
  const sidebar = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
  const appShell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
  const parsed = ts.createSourceFile("SessionSidebar.tsx", sidebar, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const effect = find(parsed, (node) => ts.isCallExpression(node) && node.expression.getText(parsed) === "useEffect"
    && node.arguments[0].getText(parsed).includes("onProjectPathsChange"));
  assert.equal(effect.arguments[1].getText(parsed), "[onProjectPathsChange, menuProjects]");
  const menu = find(parsed, (node) => ts.isVariableDeclaration(node) && node.name.getText(parsed) === "menuProjects");
  const writes = [];
  const projects = [{ key: "empty", root: "/empty" }, { key: "repo", root: "/repo" }, { key: "other", root: "/other" }, { key: "archived", root: "/archived" }];
  for (const workspaceProjects of [projects, [projects[2], projects[3], projects[0], projects[1]]]) {
    // Projects living only in the archive are hidden from the sidebar, so the menu drops them too.
    const menuProjects = evaluate(menu.initializer.arguments[0].getText(parsed), {
      workspaceProjects, archivedOnlyProjectKeys: new Set(["archived"]),
    })();
    evaluate(effect.arguments[0].getText(parsed), {
      menuProjects, onProjectPathsChange: (paths) => writes.push(paths),
    })();
  }
  assert.deepEqual(writes, [["/empty", "/repo", "/other"], ["/other", "/empty", "/repo"]]);
  assert.match(appShell, /onProjectPathsChange=\{setProjectPaths\}/);
  assert.match(appShell, /projectPaths=\{projectPaths\}/);
  assert.match(source, /projectPaths=\{projectPaths\}/);
});

test("worktree menu refreshes on every open, retaining the last list on failure and ignoring closed-menu replies", async () => {
  const parsed = ts.createSourceFile("ChatWindow.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const effect = find(parsed, (node) => ts.isCallExpression(node) && node.expression.getText(parsed) === "useEffect"
    && node.arguments[0].getText(parsed).includes("/api/worktrees?cwd="));
  assert.equal(effect.arguments[1].getText(parsed), "[branchMenuOpen, cwd, propCoversCwd]");
  const writes = [];
  const calls = [];
  let response = Response.json({ projectRoot: "/root", currentWorktreePath: "/root/new", worktrees: [{ path: "/root/new", branch: "new" }] });
  const bindings = {
    AbortController, branchMenuOpen: false, cwd: "/root/new", propCoversCwd: true,
    fetch: async (url, options) => { calls.push([url, options]); return response; },
    setRefreshedWorktree: (data) => writes.push(data),
  };
  const open = () => evaluate(effect.arguments[0].getText(parsed), bindings)();
  assert.equal(open(), undefined);
  assert.equal(calls.length, 0);
  bindings.branchMenuOpen = true;
  let cleanup = open();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls[0][0], "/api/worktrees?cwd=%2Froot%2Fnew");
  assert.equal(writes[0].forCwd, "/root/new");
  assert.equal(writes[0].worktrees[0].branch, "new");
  cleanup();
  response = Response.json({ projectRoot: "/root", worktrees: [{ path: "/root/later", branch: "later" }] });
  cleanup = open();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 2);
  assert.equal(writes[1].worktrees[0].branch, "later");
  cleanup();
  response = Response.json({ error: "offline" }, { status: 503 });
  cleanup = open();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(writes.length, 2, "failure keeps the last successful list");
  cleanup();
  const late = Promise.withResolvers();
  bindings.fetch = () => late.promise;
  cleanup = open();
  cleanup(); // Closing or changing cwd aborts the request.
  late.resolve(Response.json({ projectRoot: "/stale", worktrees: [] }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(writes.length, 2);
  // Sidebar info belongs to another project (other pane/tab): look up this cwd with the menu closed.
  bindings.branchMenuOpen = false;
  bindings.propCoversCwd = false;
  bindings.fetch = async (url) => { calls.push([url]); return Response.json({ projectRoot: "/root", worktrees: [{ path: "/root/new", branch: "main" }] }); };
  cleanup = open();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(writes[2].worktrees[0].branch, "main");
  cleanup();
});

test("draft cwd validation uses stable project identity without rekeying/remounting or changing sibling drafts", async () => {
  const text = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
  const parsed = ts.createSourceFile("AppShell.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const declaration = find(parsed, (node) => ts.isVariableDeclaration(node) && node.name.getText(parsed) === "handleDraftCwdChange");
  const sameProject = { kind: "draft", id: "tab", newSessionDraftKey: "draft-key", newSessionCwd: "/old", projectKey: "/old" };
  const sibling = { ...sameProject, id: "sibling", newSessionDraftKey: "sibling-key" };
  let tabs = [sameProject, sibling];
  const writes = [];
  let validated = { cwd: "/root/worktree", projectKey: "stable-root-key", projectRoot: "/root" };
  const bindings = {
    fetch: async (_url, options) => {
      assert.deepEqual(JSON.parse(options.body), { cwd: "~/project" });
      return Response.json(validated);
    },
    setChatTabs: (update) => { tabs = update(tabs); },
    activeNewSessionDraftKeyRef: { current: "draft-key" },
    setNewSessionCwd: (cwd) => writes.push(["draft", cwd]), setActiveCwd: (cwd) => writes.push(["active", cwd]),
  };
  const change = evaluate(declaration.initializer.arguments[0].getText(parsed), bindings);
  await change("draft-key", "~/project");
  assert.deepEqual(tabs[0], { ...sameProject, newSessionCwd: "/root/worktree", projectKey: "stable-root-key" });
  assert.equal(tabs[1], sibling);
  assert.deepEqual(writes, [["draft", "/root/worktree"], ["active", "/root/worktree"]]);
  validated = { cwd: "/root/linked", projectRoot: "/root" }; // Root fallback for older replies.
  await change("draft-key", "~/project");
  assert.equal(tabs[0].projectKey, "/root");
  const beforeFailure = tabs;
  bindings.fetch = async () => Response.json({ error: "invalid directory" }, { status: 400 });
  const rejectChange = evaluate(declaration.initializer.arguments[0].getText(parsed), bindings);
  await assert.rejects(rejectChange("draft-key", "~/project"), /invalid directory/);
  assert.equal(tabs, beforeFailure);
  assert.doesNotMatch(declaration.getText(parsed), /rekeyDraft|setSessionKey|setNewSessionDraftId/);
});

test("draft chip prefers its own checkout over the sidebar's server-resolved one, and names a detached checkout", () => {
  const parsed = ts.createSourceFile("ChatWindow.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const pick = (name) => find(parsed, (node) => ts.isVariableDeclaration(node) && node.name.getText(parsed) === name).initializer.getText(parsed);
  const worktrees = [{ path: "/repo", branch: "main", isMain: true }, { path: "/repo-wt/feat", branch: "feat", isMain: false }, { path: "/repo-wt/det", branch: null, isMain: false }];
  const current = (cwd, activeWorktree) => evaluate(pick("currentWorktree"), { worktrees, cwd, activeWorktree });
  const sidebarOnMain = { forCwd: "/repo", currentWorktreePath: "/repo" };
  assert.equal(current("/repo-wt/feat", sidebarOnMain).branch, "feat");
  assert.equal(current("/repo/sub", sidebarOnMain).path, "/repo", "foreign server identity is ignored");
  assert.equal(current("/REPO-WT/FEAT", { forCwd: "/REPO-WT/FEAT", currentWorktreePath: "/repo-wt/feat" }).branch, "feat");
  const det = current("/repo-wt/det", sidebarOnMain);
  assert.equal(evaluate(pick("currentBranch"), { currentWorktree: det, getFileName: (p) => p.split("/").pop() }), "det");
});

test("a refused folder keeps the menu open on the old cwd with the reason, and picking again retries", async () => {
  const parsed = ts.createSourceFile("ChatWindow.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const choose = find(parsed, (node) => ts.isVariableDeclaration(node) && node.name.getText(parsed) === "choose").initializer.getText(parsed);
  const log = [];
  let reply = () => Promise.reject(new Error("Directory does not exist"));
  const bindings = {
    cwd: "/old",
    onChange: (path) => { log.push(["change", path]); return reply(); },
    closeMenus: () => log.push(["close"]),
    setBusy: (value) => log.push(["busy", value]),
    setMenuError: (value) => log.push(["error", value]),
  };
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    evaluate(choose, bindings)("/gone");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(log, [["busy", true], ["error", null], ["change", "/gone"], ["error", "Directory does not exist"], ["busy", false]]);
    log.length = 0;
    reply = () => Promise.resolve();
    evaluate(choose, bindings)("/gone");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(log, [["busy", true], ["error", null], ["change", "/gone"], ["close"], ["busy", false]]);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  // The reason renders inside whichever menu the pick came from.
  const pathMenu = control.slice(control.indexOf("{menuOpen &&"), control.indexOf("{branchMenuOpen &&"));
  const branchMenu = control.slice(control.indexOf("{branchMenuOpen &&"), control.indexOf("{pickerOpen &&"));
  for (const menu of [pathMenu, branchMenu]) assert.match(menu, /\{menuError && <div className="new-session-pick-error" role="alert">\{menuError\}<\/div>\}/);
});

test("Open folder… on the new-session page lists the folder as a project; other cwd changes do not", async () => {
  const text = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
  const parsed = ts.createSourceFile("AppShell.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const declaration = find(parsed, (node) => ts.isVariableDeclaration(node) && node.name.getText(parsed) === "handleDraftCwdChange");
  let pinned = ["/existing"];
  const bindings = {
    fetch: async () => Response.json({ cwd: "/new/sub", projectKey: "k", projectRoot: "/new" }),
    setChatTabs: () => {}, activeNewSessionDraftKeyRef: { current: "d" }, setNewSessionCwd: () => {}, setActiveCwd: () => {},
    handleUpdatePinnedCwds: (update) => { pinned = update(pinned); },
  };
  const change = evaluate(declaration.initializer.arguments[0].getText(parsed), bindings);
  await change("d", "/new/sub");
  assert.deepEqual(pinned, ["/existing"]);
  await change("d", "/new/sub", true);
  await change("d", "/new/sub", true);
  assert.deepEqual(pinned, ["/existing", "/new"]);
  assert.match(text, /\? \(cwd, opened\) => handleDraftCwdChange\(effectiveDraftKey, cwd, opened\)/);
});

test("the new-session page folds an open file panel and opens it again on leaving", async () => {
  const text = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
  const parsed = ts.createSourceFile("AppShell.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const effect = find(parsed, (node) => ts.isCallExpression(node) && node.expression.getText(parsed) === "useEffect"
    && node.arguments[1]?.getText(parsed) === "[newPageDraftKey]");
  assert.match(text, /const onNewSessionPage = mainView === "chat" && selectedSession === null && effectiveNewSessionCwd !== null && !isSplitActive;/);
  let open = true;
  const scope = {
    panelBeforeNewPageRef: { current: null },
    newPageDraftKeyRef: { current: null },
    panelOpenDraftKeysRef: { current: new Set() },
    filePersistenceRef: { get current() { return { open }; } },
    setRightPanelOpen: (value) => { open = typeof value === "function" ? value(open) : value; },
  };
  const run = (onPage, draftKey = "a") => evaluate(effect.arguments[0].getText(parsed), { ...scope, newPageDraftKey: onPage ? draftKey : null })();
  run(true);
  assert.equal(open, false, "entering folds the panel");
  run(true);
  assert.equal(open, false, "staying does not toggle");
  run(false);
  assert.equal(open, true, "leaving restores it");
  run(true);
  open = true; // opened on the page by the user
  run(false);
  assert.equal(open, true, "an explicit open on the page survives leaving");
  open = false;
  run(true);
  run(false);
  assert.equal(open, false, "a closed panel stays closed");
  run(true);
  open = true; // opened on the page, then switch to another tab and back
  run(false);
  run(true);
  assert.equal(open, true, "returning to a draft left with the panel open keeps it");
  run(false);
  run(true, "b");
  assert.equal(open, false, "another draft still starts folded");
  run(false);
  assert.equal(open, true, "leaving it restores the panel");
  open = false;
  run(true);
  run(false);
  // Sending the first prompt turns the page into its session: the panel stays folded.
  open = true;
  run(true);
  assert.match(text, /if \(panelBeforeNewPageRef\.current !== null\) panelBeforeNewPageRef\.current = false;\n    setNewSessionCwd\(null\);/);
  scope.panelBeforeNewPageRef.current = false;
  run(false);
  assert.equal(open, false, "the first prompt does not reopen the panel");
});
}
