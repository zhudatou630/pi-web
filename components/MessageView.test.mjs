import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { jitiJsx, makeJiti } from "../lib/__fixtures__/test-helpers.mjs";

const shimPath = fileURLToPath(new URL("../hooks/__fixtures__/react-hook-shim.mjs", import.meta.url));
const hooks = await import(shimPath);
const jitiTouchHook = makeJiti(import.meta.url, { moduleCache: false, alias: { react: shimPath } });
const {
  isMessageActionRevealPointer,
  isInteractiveTapTarget,
  isCompletedTouchTap,
  useTouchActionsOpen,
} = await jitiTouchHook.import("@/hooks/useTouchActionsOpen.ts");
const {
  MessageView, extractStreamedPatchArgument, fetchBashFullOutput, getModelDisplayName, shouldResetThinkingSource,
  SplitDiffFiles,
  ToolCallBlock,
  ThinkingBlock,
  getToolCallInputText,
  replaceUserMessageText,
  renderFullBlocks,
} = await jitiJsx.import("@/components/MessageView.tsx");
const { MarkdownSessionContext } = await jitiJsx.import("@/components/MarkdownBody.tsx");
const { I18nProvider } = await jitiJsx.import("@/hooks/useI18n");
const { partitionAssistantMessage, splitFinalAssistantBlocks } = await jitiJsx.import("@/lib/message-display");

const renderComponent = (component, props) => renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(component, props)));
const renderMsg = (message, overrides = {}) => renderComponent(MessageView, { message, ...overrides });

test("chat diff counts the visible page across files, not per file", () => {
  const file = (name, count) => ({ newPath: name, rows: Array.from({ length: count }, (_, i) => ({
    type: "line", left: { type: "empty", text: "" }, right: { type: "added", text: name + i },
  })) });
  const render = (count) => renderComponent(SplitDiffFiles, { files: [file("first", 399), file("second", count)] });
  const small = render(401);
  assert.match(small, /second400/);
  assert.doesNotMatch(small, /Show more/);
  const large = render(402);
  assert.match(large, /second0/);
  assert.doesNotMatch(large, /second1/);
  assert.match(large, /Showing 400 \/ 801 lines/);
});

test("Retry and Continue belong only to the partition carrying the provider error", () => {
  const recovery = { onRetry() {}, continuePrompt: "continue", onContinue() {} };
  const thinking = { type: "thinking", thinking: "Plan" };
  for (const partial of [false, true]) {
    const { processMessage, answerMessage } = partitionAssistantMessage({
      role: "assistant", stopReason: "error", errorMessage: "connection lost",
      content: partial ? [thinking, { type: "text", text: "partial" }] : [thinking],
    });
    const steps = renderMsg(processMessage, { isProcess: true, ...recovery });
    if (partial) assert.doesNotMatch(steps, /Retry|Continue/);
    const error = partial ? renderMsg(answerMessage, recovery) : steps;
    assert.match(error, /data-turn-error[\s\S]*>Retry<\/button>[\s\S]*Continue/);
  }
});

test("a truncated reply with thinking shows the output limit and Continue only under the partial answer", () => {
  const { processMessage, answerMessage } = partitionAssistantMessage({
    role: "assistant", stopReason: "length",
    content: [{ type: "thinking", thinking: "Plan" }, { type: "text", text: "Partial answer" }],
  });
  const recovery = { continuePrompt: "continue", onContinue() {} };
  const steps = renderMsg(processMessage, { isProcess: true, ...recovery });
  const answer = renderMsg(answerMessage, { isTurnEnd: true, ...recovery });
  assert.match(steps, /Thinking: Plan/);
  assert.doesNotMatch(steps, /output limit|turn-continue/);
  assert.match(answer, /Partial answer[\s\S]*cut off when it reached the model.*output limit/);
  assert.match(answer, /class="turn-continue"/);
});

test("stopped replies keep one footer through answer/process partitioning", () => {
  for (const content of [[], [{ type: "text", text: "Half an ans" }],
    [{ type: "thinking", thinking: "Plan" }],
    [{ type: "toolCall", toolCallId: "stopped-tool", toolName: "write", input: { path: "a.txt" }, rawInput: '{"path":"a.txt"' }]]) {
    const message = { role: "assistant", content, stopReason: "aborted", errorMessage: "Provider aborted its stream" };
    const parts = partitionAssistantMessage(message);
    const html = (parts.processMessage ? renderMsg(parts.processMessage, { isProcess: true }) : "")
      + renderMsg(parts.answerMessage, { isTurnEnd: true, modelName: "Test model", turnDurationSeconds: 12 });
    assert.equal((html.match(/data-answer-stopped/g) ?? []).length, 1);
    assert.match(html, /data-answer-footer[^>]*><span data-answer-stopped[^>]*>Stopped<\/span><span data-answer-model/);
    assert.doesNotMatch(html, /Provider aborted its stream/);
    assert.doesNotMatch(renderMsg(message, { isStreaming: true }), /data-answer-stopped/);
    assert.match(renderMsg(message), /data-answer-footer[^>]*><span data-answer-stopped[^>]*>Stopped/);
  }
  assert.doesNotMatch(renderMsg({ role: "assistant", content: [], stopReason: "error", errorMessage: "This operation was aborted" }), /data-answer-stopped/);
});

test("pending edit diffs are replaced by results and absent for calls that never ran", () => {
  const block = { type: "toolCall", toolCallId: "edit-preview", toolName: "edit", input: { path: "f", edits: [{ oldText: "old preview", newText: "new preview" }] } };
  const render = (props = {}) => renderComponent(ToolCallBlock, { block, defaultExpanded: true, ...props });
  assert.match(render(), /old preview[\s\S]*new preview/);
  assert.doesNotMatch(render(), /&quot;edits&quot;/);
  assert.doesNotMatch(render({ notRun: true }), /old preview|new preview/);
  assert.doesNotMatch(render({ block: { ...block, rawInput: "{}" } }), /new preview/);
  const result = { role: "toolResult", toolCallId: block.toolCallId, content: [{ type: "text", text: "Failed replacement" }], isError: true };
  assert.match(render({ result }), /Failed replacement/);
  assert.doesNotMatch(render({ result }), /new preview/);
  result.isError = false;
  result.details = { patch: "--- f\n+++ f\n@@ -1 +1 @@\n-old result\n+real result\n" };
  assert.match(render({ result }), /real result/);
  assert.match(render({ result }), />1<\/span>/);
  result.details.agy = { lineNumbersUnknown: true };
  const hidden = render({ result });
  assert.match(hidden, /real result/);
  assert.doesNotMatch(hidden, />1<\/span>/);
  assert.doesNotMatch(render({ result }), /new preview/);
});

test("running bash output uses the existing result body without losing its live indicator", () => {
  const message = { role: "bashExecution", command: "seq 2", output: "line-1\nline-2", timestamp: 100 };
  const render = (isStreaming) => renderComponent(MessageView, { message, isStreaming, expandOutput: true });
  const live = render(true);
  assert.match(live, /line-1\nline-2/);
  assert.match(live, /live-pulse/);
  const done = render(false);
  assert.match(done, /line-1\n/);
  assert.doesNotMatch(done, /live-pulse/);
});

test("expanded thinking renders exact text in stable, independently laid out pieces", () => {
  const previousWindow = globalThis.window;
  try {
    globalThis.window = { localStorage: { getItem: () => "true" } };
    for (const text of ["short thought", "x".repeat(40_000), `${"x".repeat(8_000)}\n\n\r\n${"中💡".repeat(8_000)}`]) {
      const html = renderComponent(ThinkingBlock, { block: { type: "thinking", thinking: text }, blockIndex: 0 });
      const body = html.match(/class="step-body"[^>]*>([\s\S]*?)<\/div>/)?.[1];
      assert.ok(body);
      const pieces = [...body.matchAll(/<span style="display:inline-block;width:100%;vertical-align:top">([\s\S]*?)<\/span>/g)];
      assert.equal(pieces.map((match) => match[1]).join(""), text);
      if (text.length > 16_000) assert.ok(pieces.length > 1);
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("tool steps use per-call monotonic clocks and frozen SDK durations, not server timestamps", (t) => {
  t.mock.method(performance, "now", () => 10000);
  t.mock.method(Date, "now", () => 9000000);
  const message = { role: "assistant", timestamp: 9999999, completedAt: 9999999, content: [
    { type: "toolCall", toolCallId: "a", toolName: "bash", input: { command: "first" } },
    { type: "toolCall", toolCallId: "b", toolName: "bash", input: { command: "second" } },
  ] };
  const toolClocks = new Map([["a", { startedAt: 5000 }], ["b", { startedAt: 8000 }]]);
  const live = renderMsg(message, { toolClocks });
  assert.match(live, />5s</); assert.match(live, />2s</);
  const frozen = renderMsg(message, { toolClocks: new Map([["a", { durationMs: 4200 }], ["b", toolClocks.get("b")]]) });
  assert.match(frozen, />4s</); assert.match(frozen, />2s</);
  const props = { message, toolClocks };
  assert.equal(MessageView.compare(props, { ...props, toolClocks: new Map(toolClocks).set("unrelated", { startedAt: 1 }) }), true);
  assert.equal(MessageView.compare(props, { ...props, toolClocks: new Map(toolClocks).set("a", { durationMs: 4200 }) }), false);
});

test("renders ask_user cards in answer and process views, and only selected options after an answer", () => {
  const block = { type: "toolCall", toolCallId: "question-1", toolName: "ask_user", input: {} };
  const message = { role: "assistant", content: [block] };
  const details = { question: "Which plan?", options: ["First", "Second", "Third"], multi_select: true };
  const props = { toolResults: new Map([[block.toolCallId, { role: "toolResult", toolCallId: block.toolCallId, content: [], details }]]) };
  for (const isProcess of [false, true]) {
    const active = renderMsg(message, { ...props, isProcess, activeQuestionId: block.toolCallId, onAnswer: async () => {} });
    assert.match(active, /<section class="question-card"/);
    assert.match(active, /Which plan\?/);
    assert.equal((active.match(/role="checkbox"/g) ?? []).length, 3);
    assert.match(active, /disabled=""[^>]*>Send/);
    assert.doesNotMatch(active, /data-step-card/);
    assert.match(active, /question-card-footer" data-export-exclude/);
    const answered = renderMsg(message, { ...props, isProcess, questionAnswers: new Map([[block.toolCallId, " Third \nFirst"]]) });
    assert.match(answered, />First</);
    assert.match(answered, />Third</);
    assert.doesNotMatch(answered, />Second<|role="checkbox"|<button/);
    assert.equal((answered.match(/question-card-badge is-chosen/g) ?? []).length, 2);
    const custom = renderMsg(message, { ...props, isProcess, questionAnswers: new Map([[block.toolCallId, "My own plan"]]) });
    assert.equal((custom.match(/question-card-option is-muted/g) ?? []).length, 3);
    assert.doesNotMatch(custom, /<button/);
  }
});

test("ask_user is non-interactive while streaming or pending and errors keep the ordinary tool view", () => {
  const block = { type: "toolCall", toolCallId: "q", toolName: "ask_user", input: {}, rawInput: '{"question":"Partial question","options":["First"' };
  const message = { role: "assistant", content: [block] };
  const pending = renderMsg(message, { isStreaming: true, activeQuestionId: "q", onAnswer: async () => {} });
  assert.match(pending, /Partial question/);
  assert.match(pending, />First</);
  assert.doesNotMatch(pending, /<button/);
  const result = { role: "toolResult", toolCallId: "q", content: [], details: { question: "Done?", options: ["Yes", "No"] } };
  const streaming = renderMsg(message, { isStreaming: true, toolResults: new Map([["q", result]]), activeQuestionId: "q", onAnswer: async () => {} });
  assert.match(streaming, /Done\?/);
  assert.doesNotMatch(streaming, /<button/);
  const failed = renderMsg(message, { toolResults: new Map([["q", { ...result, isError: true }]]) });
  assert.match(failed, /data-step-card/);
  assert.doesNotMatch(failed, /question-card/);
});

test("memoized messages update when their question answer, active state or send callback changes", () => {
  const message = { role: "assistant", content: [{ type: "toolCall", toolCallId: "q", toolName: "ask_user", input: {} }] };
  const props = { message, questionAnswers: new Map([["q", null]]) };
  assert.equal(MessageView.compare(props, { ...props, questionAnswers: new Map([["q", "Yes"]]) }), false);
  assert.equal(MessageView.compare(props, { ...props, questionAnswers: new Map([["q", null], ["other", "No"]]) }), true);
  assert.equal(MessageView.compare(props, { ...props, activeQuestionId: "q" }), false);
  assert.equal(MessageView.compare(props, { ...props, onAnswer: async () => {} }), false);
});

test("routine chips retain created names and label updates", () => {
  const html = renderMsg({ role: "assistant", content: [{ type: "text", text: "Done" }] }, {
    createdRoutines: [{ id: "r1", name: "Created name", action: "created" }, { id: "r2", name: "New name", action: "updated" }],
  });
  assert.match(html, />Created name</);
  assert.match(html, />Updated · New name</);
  assert.match(html, /aria-label="Open routine New name"/);
});

test("renders generated image mentions as chips in user messages", () => {
  const html = renderMsg({
    role: "user",
    content: '@".pi/generated-images/old image.jpg" make the light warmer',
  }, { cwd: "/project" });
  assert.match(html, /<img/);
  assert.match(html, /make the light warmer/);
  assert.doesNotMatch(html, /@&quot;\.pi\/generated-images/);
});

test("renders plain generated image paths as chips and leaves other file names as text", () => {
  for (const path of [".pi/generated-images/old.jpg", '".pi/generated-images/old image.jpg"']) {
    const html = renderMsg({ role: "user", content: `${path} make the light warmer` }, { cwd: "/project" });
    assert.match(html, /<img/);
    assert.match(html, /make the light warmer/);
    assert.doesNotMatch(html, /&quot;/);
  }
  for (const content of ["compare photo.png with docs/a.png", "x/.pi/generated-images/a.png", ".pi/generated-images/../../a.png", "assets/icon@2x.png compare"]) {
    const html = renderMsg({ role: "user", content }, { cwd: "/project" });
    assert.doesNotMatch(html, /<img/);
    assert.ok(html.includes(content), content);
  }
});

test("streams the same step rows the settled message keeps", () => {
  // GPT/Grok encrypted reasoning: thinking_start with no summary, then a tool call.
  const content = [
    { type: "thinking", thinking: "", thinkingSignature: "enc" },
    { type: "toolCall", toolCallId: "call-1", toolName: "bash", input: { command: "ls" } },
    { type: "text", text: "" },
  ];
  const message = { role: "assistant", provider: "openai", model: "gpt-test", content };
  const rows = (html) => html.match(/data-step-card=""|data-message-text=""/g) ?? [];
  const live = renderMsg(message, { isStreaming: true, isProcess: true });
  assert.deepEqual(rows(live), rows(renderMsg(message, { isProcess: true })));
  assert.equal(rows(live).length, 1);
});

test("keeps the user send time and actions closed at rest and pins actions while forking or editing", () => {
  const resting = renderMsg({ role: "user", content: "hi", timestamp: Date.now() });
  assert.match(resting, /data-message-role="user"/);
  assert.match(resting, /data-user-time=/);
  assert.doesNotMatch(resting, /data-actions-open/);
  assert.doesNotMatch(resting, /data-pinned/);
  const forking = renderMsg({ role: "user", content: "hi", timestamp: Date.now() }, {
    entryId: "e1",
    onFork: () => {},
    forking: true,
  });
  assert.match(forking, /class="message-action-group" data-pinned=""/);
  const editing = renderMsg({ role: "user", content: "hi", timestamp: Date.now() }, {
    isEditing: true,
    onCancelEdit: () => {},
  });
  assert.match(editing, /class="message-action-group" data-pinned=""/);
});

test("touch message action reveal handles hybrid input devices and full tap/ghost-click/dismiss event chain", () => {
  // Hybrid input coverage: touch everywhere, tablet mouse primary click, touchscreen laptop latestTurn.
  assert.equal(isMessageActionRevealPointer("touch", true), true);
  assert.equal(isMessageActionRevealPointer("touch", false), true);
  assert.equal(isMessageActionRevealPointer("touch", true, { latestTurn: true }), true);
  assert.equal(isMessageActionRevealPointer("touch", false, { latestTurn: true }), false);
  assert.equal(isMessageActionRevealPointer("pen", false), true);
  assert.equal(isMessageActionRevealPointer("pen", true), false);
  assert.equal(isMessageActionRevealPointer("mouse", true, { button: 0 }), false);
  assert.equal(isMessageActionRevealPointer("mouse", false, { button: 0 }), true);
  assert.equal(isMessageActionRevealPointer("mouse", false, { button: 2 }), false);
  assert.equal(isMessageActionRevealPointer("mouse", false, { button: 0, latestTurn: true }), false);

  const start = { pointerId: 1, x: 100, y: 200, timeStamp: 1000, hadSelection: false };
  assert.equal(isCompletedTouchTap(start, { pointerId: 1, x: 106, y: 207, timeStamp: 1200, hasSelection: false }), true);
  assert.equal(isCompletedTouchTap(start, { pointerId: 2, x: 100, y: 200, timeStamp: 1200, hasSelection: false }), false);
  assert.equal(isCompletedTouchTap(start, { pointerId: 1, x: 112, y: 200, timeStamp: 1200, hasSelection: false }), false);
  assert.equal(isCompletedTouchTap(start, { pointerId: 1, x: 100, y: 200, timeStamp: 1600, hasSelection: false }), false);
  assert.equal(isCompletedTouchTap(start, { pointerId: 1, x: 100, y: 200, timeStamp: 1200, hasSelection: true }), false);
  assert.equal(isCompletedTouchTap({ ...start, hadSelection: true }, { pointerId: 1, x: 100, y: 200, timeStamp: 1200, hasSelection: false }), false);
  assert.equal(isCompletedTouchTap(null, { pointerId: 1, x: 100, y: 200, timeStamp: 1200, hasSelection: false }), false);

  const prevElement = globalThis.Element;
  const prevNode = globalThis.Node;
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  class FakeNode {
    constructor(parent = null) { this.parentElement = parent; }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
  }
  class FakeElement extends FakeNode {
    constructor(tag, parent = null, classes = []) {
      super(parent);
      this.tag = tag;
      this.classes = classes;
    }
    matches(selector) {
      return selector.split(",").map((s) => s.trim()).some((part) => (
        part.startsWith(".") ? this.classes.includes(part.slice(1)) : part === this.tag
      ));
    }
    closest(selector) {
      if (this.matches(selector)) return this;
      for (let cur = this.parentElement; cur; cur = cur.parentElement) {
        if (cur.matches(selector)) return cur;
      }
      return null;
    }
  }
  const docListeners = new Map();
  let selectionCollapsed = true;
  let fineHover = false;
  try {
    globalThis.Node = FakeNode;
    globalThis.Element = FakeElement;
    globalThis.window = {
      matchMedia: () => ({ matches: fineHover }),
      getSelection: () => ({ isCollapsed: selectionCollapsed }),
    };
    globalThis.document = {
      addEventListener(type, fn) { docListeners.set(type, fn); },
      removeEventListener(type, fn) { if (docListeners.get(type) === fn) docListeners.delete(type); },
    };

    const outside = new FakeElement("div");
    const root = new FakeElement("div", outside);
    const bubble = new FakeElement("div", root, ["user-bubble-row"]);
    const paragraph = new FakeElement("p", bubble);
    const plainText = new FakeNode(paragraph);
    const link = new FakeElement("a", paragraph);
    const linkText = new FakeNode(link);
    const footer = new FakeElement("div", root, ["user-message-footer"]);
    const button = new FakeElement("button", footer);
    const icon = new FakeElement("svg", button);
    const quote = new FakeElement("div", bubble, ["quote-chip-body"]);
    const menu = new FakeElement("div", outside, ["message-action-menu"]);
    const menuItem = new FakeElement("button", menu);

    assert.equal(isInteractiveTapTarget(plainText, root), false);
    assert.equal(isInteractiveTapTarget(paragraph, root), false);
    assert.equal(isInteractiveTapTarget(linkText, root), true);
    assert.equal(isInteractiveTapTarget(icon, root), true);
    assert.equal(isInteractiveTapTarget(quote, root), true);

    const rootRef = { current: root };
    const view = hooks.renderHook(
      (opts) => useTouchActionsOpen(rootRef, opts),
      { hitScopeSelector: ".user-bubble-row, .user-message-footer", keepOpenSelector: ".message-action-menu" },
    );
    const pointer = (target, overrides = {}) => ({
      isPrimary: true, pointerType: "touch", button: 0, pointerId: 1,
      clientX: 40, clientY: 50, timeStamp: 1000, target, ...overrides,
    });
    const click = (target, detail = 1) => {
      const ev = { target, detail, prevented: false, stopped: false,
        preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
      view.result.touchRevealProps.onClickCapture(ev);
      return ev;
    };

    // 1. Scroll (>10px) and text selection do not open actions.
    assert.equal(view.result.actionsOpen, false);
    view.result.touchRevealProps.onPointerDown(pointer(paragraph));
    view.result.touchRevealProps.onPointerUp(pointer(paragraph, { clientY: 80, timeStamp: 1100 }));
    view.flush();
    assert.equal(view.result.actionsOpen, false);
    selectionCollapsed = false;
    view.result.touchRevealProps.onPointerDown(pointer(paragraph));
    view.result.touchRevealProps.onPointerUp(pointer(paragraph, { timeStamp: 1100 }));
    view.flush();
    assert.equal(view.result.actionsOpen, false);
    selectionCollapsed = true;

    // 2. Tap on footer reveals actions and blocks any synthetic ghost click on a newly enabled button.
    view.result.touchRevealProps.onPointerDownCapture();
    view.result.touchRevealProps.onPointerDown(pointer(footer));
    view.result.touchRevealProps.onPointerUp(pointer(footer, { timeStamp: 1100 }));
    view.flush();
    assert.equal(view.result.actionsOpen, true);
    const ghostClick = click(button, 1);
    assert.equal(ghostClick.prevented, true);
    assert.equal(ghostClick.stopped, true);

    // 3. A real next tap starts with pointerdown, clears the guard, and lets the button click through.
    view.result.touchRevealProps.onPointerDownCapture();
    docListeners.get("pointerdown")?.(pointer(button));
    view.result.touchRevealProps.onPointerDown(pointer(button, { pointerId: 2 }));
    view.result.touchRevealProps.onPointerUp(pointer(button, { pointerId: 2, timeStamp: 1300 }));
    view.flush();
    const realClick = click(button, 1);
    assert.equal(realClick.prevented, false);
    assert.equal(view.result.actionsOpen, true);

    // 4. Tapping inside a portaled menu keeps it open; tapping outside or root's empty left margin closes it.
    docListeners.get("pointerdown")?.(pointer(menuItem));
    view.flush();
    assert.equal(view.result.actionsOpen, true);
    docListeners.get("pointerdown")?.(pointer(root));
    view.flush();
    assert.equal(view.result.actionsOpen, false);

    // 5. Tablet with mouse (fineHover=false, pointerType="mouse", button=0) can also reveal actions.
    view.result.touchRevealProps.onPointerDownCapture();
    view.result.touchRevealProps.onPointerDown(pointer(paragraph, { pointerType: "mouse", button: 0 }));
    view.result.touchRevealProps.onPointerUp(pointer(paragraph, { pointerType: "mouse", button: 0, timeStamp: 1100 }));
    view.flush();
    assert.equal(view.result.actionsOpen, true);
    view.unmount();
  } finally {
    if (prevElement === undefined) delete globalThis.Element; else globalThis.Element = prevElement;
    if (prevNode === undefined) delete globalThis.Node; else globalThis.Node = prevNode;
    if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;
  }
});

test("long user bubbles fold behind a toggle instead of scrolling inside", () => {
  const html = renderMsg({ role: "user", content: "hi" });
  assert.match(html, /class="user-bubble-clip" style="max-height:min\(400px, 50svh\)"/);
  assert.doesNotMatch(html, /user-bubble-toggle/, "the toggle appears only once overflow is measured");
  assert.doesNotMatch(html, /overflow-y:auto/);
});

test("updates a reused message when its written files change", () => {
  const props = { message: { role: "assistant", content: [] } };
  assert.equal(MessageView.compare(props, props), true);
  assert.equal(MessageView.compare(props, { ...props, writtenFiles: [{ path: "/tmp/result.txt" }] }), false);
  assert.equal(MessageView.compare(props, { ...props, isProcess: true }), false);
});

test("previews the first thinking line and reveals the full text with the saved default", () => {
  const previousWindow = globalThis.window;
  try {
    for (const expanded of [false, true]) {
      globalThis.window = { localStorage: { getItem: () => String(expanded) } };
      const html = renderComponent(ThinkingBlock, {
        block: { type: "thinking", thinking: "**Independent reasoning**\n\nDetailed second line." },
        blockIndex: 2,
        duration: 3,
      });
      assert.match(html, new RegExp(`aria-expanded="${expanded}"`));
      assert.equal((html.match(/>[^<]*Independent reasoning[^<]*</g) ?? []).length, 1);
      assert.equal(html.includes("Detailed second line."), expanded);
      assert.match(html, /aria-label="Thinking: /);
      assert.match(html, /3s/);
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("shows thinking duration from completedAt minus start, not the previous message", () => {
  const html = renderMsg({
    role: "assistant",
    provider: "test",
    model: "test-model",
    timestamp: 1_000,
    completedAt: 6_000,
    content: [{ type: "thinking", thinking: "Plan the charts" }],
  });
  assert.match(html, />5s</);
  assert.doesNotMatch(html, />0s</);
});

test("prefers per-tool recorded durations, including zero, and falls back for old or invalid history", () => {
  const message = {
    role: "assistant", provider: "test", model: "test", timestamp: 1_000, completedAt: 5_000,
    content: [{ type: "toolCall", toolCallId: "bash-1", toolName: "bash", input: { command: "ls" } }],
  };
  for (const [durationMs, expected] of [[2_000, "2s"], [undefined, "8s"], [NaN, "8s"], [-1, "8s"], [Infinity, "8s"], [0, null]]) {
    const result = { role: "toolResult", toolCallId: "bash-1", timestamp: 13_000, durationMs, content: [] };
    const html = renderMsg(message, { toolResults: new Map([["bash-1", result]]) });
    if (expected) assert.ok(html.includes(`>${expected}</`));
    if (durationMs === 2_000 || durationMs === 0) assert.doesNotMatch(html, />8s</);
  }
  const html = renderMsg({ ...message, timestamp: undefined, completedAt: undefined }, {
    toolResults: new Map([["bash-1", { role: "toolResult", toolCallId: "bash-1", durationMs: 2_000, content: [] }]]),
  });
  assert.match(html, />2s</);
});

test("shows per-thinking durations from block start and end times", () => {
  const html = renderMsg({
    role: "assistant",
    provider: "test",
    model: "test-model",
    timestamp: 1_000,
    completedAt: 189_000,
    durationMs: 188_000, // Whole-response time must not replace client per-block thinking timing.
    content: [
      { type: "thinking", thinking: "First thought", startedAt: 1_000, endedAt: 4_000 },
      { type: "thinking", thinking: "Second thought", startedAt: 4_000, endedAt: 9_000 },
    ],
  });
  assert.match(html, />3s</);
  assert.match(html, />5s</);
  assert.doesNotMatch(html, />188s</);
});

test("shows tool duration from the tool result minus generation end", () => {
  const html = renderMsg({
    role: "assistant",
    provider: "test",
    model: "test-model",
    timestamp: 1_000,
    completedAt: 5_000,
    content: [{ type: "toolCall", toolCallId: "bash-1", toolName: "bash", input: { command: "mkdir x" } }],
  }, {
    toolResults: new Map([
      ["bash-1", { role: "toolResult", toolCallId: "bash-1", timestamp: 8_000, content: [{ type: "text", text: "ok" }] }],
    ]),
  });
  assert.match(html, />3s</);
  assert.doesNotMatch(html, />7s</);
});

test("shows deferred thinking previews without loading the full content", () => {
  const html = renderMsg({
    role: "assistant",
    content: [{ type: "thinking", thinking: "Historical first line", deferred: true }],
  });
  assert.match(html, />Historical first line<\/span>/);
  assert.match(html, /aria-expanded="false"/);
});

test("marks only the matched text block after splitting thinking and the final answer", () => {
  const message = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "" },
      { type: "thinking", thinking: "Thinking about the result" },
      { type: "text", text: "Process text" },
      { type: "toolCall", toolCallId: "read-1", toolName: "read", input: {} },
      { type: "text", text: "First answer" },
      { type: "text", text: "Matched pi-cwd-spark answer" },
    ],
  };
  const { processBlocks, answerBlocks } = splitFinalAssistantBlocks(message);
  for (const index of [2, 4, 5]) {
    const searchBlock = message.content[index];
    for (const content of [processBlocks, answerBlocks]) {
      const html = renderMsg({ ...message, content }, { searchBlock });
      assert.equal((html.match(/data-search-target="true"/g) ?? []).length, content.includes(searchBlock) ? 1 : 0);
      if (content.includes(searchBlock)) {
        assert.match(html, new RegExp(`data-search-target="true">(?:(?!data-message-text)[\\s\\S])*${searchBlock.text}`));
      }
    }
  }
});

test("keeps streamed tool input out of collapsed markup", () => {
  const block = {
    type: "toolCall",
    toolCallId: "call-write-1",
    toolName: "write",
    input: {},
    rawInput: '{"path":"/tmp/file","content":"secret-stream-fragment',
  };
  const html = renderMsg({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [block],
  }, { isStreaming: true });

  assert.match(html, /write/);
  assert.match(html, /Generating parameters/);
  assert.doesNotMatch(html, /secret-stream-fragment/);
  assert.equal(getToolCallInputText(block), block.rawInput);
});

test("omits model labels, usage and copy footers from assistant replies", () => {
  for (const isStreaming of [false, true]) {
    for (const content of [
      [{ type: "text", text: "Visible reply" }],
      [{ type: "toolCall", toolCallId: "read-usage", toolName: "read", input: { path: "/tmp/example" } }],
    ]) {
      const html = renderMsg({
        role: "assistant",
        provider: "openai",
        model: "test-model",
        content,
        usage: { input: 246, output: 267, cacheRead: 61568, cacheWrite: 10, cost: { total: 0.0774 } },
      }, { isStreaming });
      assert.doesNotMatch(html, /test-model|title="Copy message"/);
      assert.match(html, content[0].type === "text" ? /Visible reply/ : /read/);
      assert.doesNotMatch(html, /246 in|267 out|cache R|cache W|\$0\.0774|Estimated token count| t\/s/);
      assert.doesNotMatch(html, /data-message-role="assistant"[^>]*class="is-turn-end"/);
    }
  }
});

test("restores copy and time only on a completed final answer", () => {
  const timestamp = Date.now();
  const message = {
    role: "assistant",
    provider: "openai",
    model: "hidden-model",
    content: [{ type: "text", text: "Final answer" }],
    timestamp,
    usage: { input: 246, output: 267, cacheRead: 0, cacheWrite: 0, cost: { total: 0.0774 } },
  };
  const html = renderMsg(message, { isTurnEnd: true, modelName: "GPT-6 Astra", turnDurationSeconds: 47 });
  assert.match(html, /data-answer-footer[\s\S]*data-answer-model[^>]*>GPT-6 Astra<\/span>[\s\S]*data-answer-duration[\s\S]*47s[\s\S]*data-answer-time[\s\S]*title="Copy message"/);
  assert.equal((html.match(/GPT-6 Astra/g) ?? []).length, 1);
  assert.doesNotMatch(html, /data-answer-footer[^]*?\$0\.08/);
  const stepHtml = renderMsg(message, { isProcess: true });
  assert.doesNotMatch(stepHtml, /\$0\.08/);
  assert.doesNotMatch(stepHtml, /data-answer-footer/);
  const fallbackHtml = renderMsg(message, { isTurnEnd: true });
  assert.match(fallbackHtml, /data-answer-footer[\s\S]*data-answer-model[^>]*>hidden-model<\/span>/);
  assert.doesNotMatch(fallbackHtml, /47s|\$0\.08/);
  assert.match(html, /data-message-role="assistant"[^>]*class="is-turn-end"/);
  assert.match(html, /title="Copy message"/);
  assert.ok(html.includes(new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })));
  assert.doesNotMatch(html, /opacity:0|hidden-model|246 in|267 out|\$0\.0774/);

  for (const props of [{ isTurnEnd: false }, { isTurnEnd: true, isStreaming: true }]) {
    const processHtml = renderMsg(message, { ...props, modelName: "GPT-6 Astra" });
    assert.doesNotMatch(processHtml, /data-answer-model|GPT-6 Astra|hidden-model|data-answer-footer|title="Copy message"|font-size:10px/);
  }
});

test("renders subagents as standard tool calls with only an extra session button", async () => {
  const block = {
    type: "toolCall",
    toolCallId: "call-agent-1",
    toolName: "Agent",
    input: {
      subagent_type: "Explore",
      prompt: "Find the parser",
      description: "Find parser",
    },
  };
  const result = {
    role: "toolResult",
    toolCallId: block.toolCallId,
    content: [{ type: "text", text: "Parser is in lib/parser.ts" }],
    details: {
      kind: "pi-web-subagent",
      sessionId: "child-session",
      profile: "Explore",
      description: "Find parser",
      status: "completed",
      runInBackground: false,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  };
  const html = renderMsg({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [block],
  }, {
    toolResults: new Map([[block.toolCallId, result]]),
    onOpenSession() {},
  });

  assert.match(html, /data-step-card=""/);
  assert.match(html, />Agent</);
  assert.match(html, />Explore</);
  assert.match(html, /aria-label="Open sub-agent session"/);
  assert.doesNotMatch(html, />completed</);
  assert.doesNotMatch(html, />Find parser</);

  const mirrored = renderMsg({ role: "assistant", content: [{ ...block, toolName: "agy_tool" }] }, {
    toolResults: new Map([[block.toolCallId, result]]),
  });
  const { ToolIcon } = await jitiJsx.import("@/components/ToolIcon.tsx");
  assert.ok(mirrored.includes(renderToStaticMarkup(React.createElement(ToolIcon, { toolName: "Agent", size: 12 }))));

  const ordinaryHtml = renderMsg({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [{ ...block, toolCallId: "call-extension-1", toolName: "extension_tool" }],
  }, {
    toolResults: new Map(),
    onOpenSession() {},
  });
  assert.doesNotMatch(ordinaryHtml, /Open sub-agent session/);
});

test("agy's built-in delegation names the role and shows the model and task without a child-session link", () => {
  const block = { type: "toolCall", toolCallId: "delegate", toolName: "agy_tool", input: { title: "agy subagent: Researcher", task: "Check the parser", type: "research", model: "flash" } };
  const result = { role: "toolResult", content: [], details: { agy: { name: "invoke_subagent", status: "completed" } } };
  const render = (props = {}) => renderComponent(ToolCallBlock, { block, result, defaultExpanded: true, onOpenSession() {}, ...props });
  assert.match(render(), />Delegated to Researcher</);
  assert.match(render(), /class="step-tag">flash</);
  const longTask = render({ defaultExpanded: false, block: { ...block, input: { ...block.input, task: `${"t".repeat(119)}😀 tail` } } });
  assert.match(longTask, new RegExp(`class="step-preview">${"t".repeat(119)}<`));
  for (const outcome of [undefined, { ...result, details: {} }, { ...result, details: { agy: { name: "invoke_subagent", status: "in_progress" } } }, { ...result, isError: true }]) {
    const html = render({ result: outcome });
    assert.match(html, />agy sub-agent: Researcher</);
    assert.doesNotMatch(html, /Delegated to|Waiting|Completed|Open sub-agent session/);
    if (outcome?.isError) assert.match(html, /class="is-error"/);
  }
  assert.match(render(), />Model<[\s\S]*flash[\s\S]*>Task<[\s\S]*Check the parser/);
  assert.doesNotMatch(render(), /Open sub-agent session/);
  const legacyHtml = render({ block: { ...block, input: { title: "agy subagent: task", task: "Check the parser" } } });
  assert.match(legacyHtml, />Delegated to an agy sub-agent</);
  assert.doesNotMatch(legacyHtml, /class="step-tag"/);
});

test("agy command headers keep the original tool name on hover without a source badge", () => {
  const html = renderMsg({ role: "assistant", content: [{ type: "toolCall", toolCallId: "cmd", toolName: "agy_bash", input: { command: "ls" } }] });
  assert.match(html, /title="agy_bash">bash</);
  assert.doesNotMatch(html, />agy</);
});

test("keeps pending and successful tools neutral while retaining error emphasis", () => {
  const block = {
    type: "toolCall", toolCallId: "read-style", toolName: "read",
    input: { path: "src/example.ts" },
  };
  for (const state of ["pending", "generating", "success", "error"]) {
    const result = state === "success" || state === "error" ? {
      role: "toolResult", toolCallId: block.toolCallId,
      isError: state === "error", content: [{ type: "text", text: "tool-result-payload" }],
    } : undefined;
    const html = renderMsg({
      role: "assistant",
      content: [{ ...block, ...(state === "generating" ? { rawInput: '{"path":' } : {}) }],
    }, {
      isStreaming: state === "generating",
      toolResults: new Map(result ? [[block.toolCallId, result]] : []),
    });
    if (state === "error") {
      assert.match(html, /data-step-card="" class="is-error"/);
      assert.match(html, /color:var\(--danger\)/);
    } else {
      assert.match(html, /data-step-card=""><div class="step-head">/);
      assert.doesNotMatch(html, /--success|--danger|is-error/);
    }
    const preview = state === "generating" ? "Generating parameters" : "src/example.ts";
    assert.ok(html.includes(preview));
    assert.doesNotMatch(html, /font-mono/); // Paths and status text are UI, not code.
    assert.doesNotMatch(html, /tool-result-payload/); // Still collapsed by default.
  }
});

test("shows tool paths cwd-relative with the directory clipped before the file name", () => {
  const block = { type: "toolCall", toolCallId: "read-path", toolName: "read", input: { path: "/repo/components/deep/File.tsx" } };
  const html = renderMsg({ role: "assistant", content: [block] }, { cwd: "/repo", onOpenFile: () => {} });
  assert.match(html, /direction:rtl;color:var\(--text-dim\)"><bdi>components\/deep\/<\/bdi>/);
  assert.match(html, /color:var\(--text-muted\)">File\.tsx<\/span>/);
  assert.match(html, /data-step-action=""[^>]*title="\/repo\/components\/deep\/File\.tsx"/);
});

test("prefers a search pattern over its directory", () => {
  const block = { type: "toolCall", toolCallId: "grep-1", toolName: "grep", input: { pattern: "fooBar", path: "/repo/src" } };
  const html = renderMsg({ role: "assistant", content: [block] }, { cwd: "/repo", onOpenFile: () => {} });
  assert.match(html, />fooBar</);
  assert.doesNotMatch(html, /font-mono/); // Collapsed rows stay in the UI face.
  assert.doesNotMatch(html, /data-step-action/);
});

const COMPLETE_SKILL_EXPANSION = `<skill name="review" location="/skills/review/SKILL.md">
References are relative to /skills/review.

Review the supplied files.
</skill>

src/main.ts`;

test("renders a provider error when the assistant message has no content", () => {
  const html = renderMsg({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [],
    stopReason: "error",
    errorMessage: "OpenAI API error (403): <html>request forbidden</html>",
  });

  assert.match(html, /role="alert"/);
  assert.match(html, /Error: OpenAI API error \(403\)/);
  assert.match(html, /&lt;html&gt;request forbidden&lt;\/html&gt;/);
});

test("renders a collapsed step-card for provider error when in process mode", () => {
  const html = renderMsg({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [],
    stopReason: "error",
    errorMessage: "Internal error during token generation\nDetailed stack trace here",
  }, { isProcess: true });

  assert.match(html, /data-step-card=""/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /aria-controls="[^"]+"/);
  assert.match(html, />Model error<\/span>/);
  assert.match(html, /Internal error during token generation/);
  assert.doesNotMatch(html, /Detailed stack trace here/);
});

test("renders partial assistant content before the provider error", () => {
  const html = renderMsg({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [{ type: "text", text: "Partial response" }],
    stopReason: "error",
    errorMessage: "Connection closed",
  });

  assert.match(html, /Partial response/);
  assert.match(html, /Error: Connection closed/);
});

test("marks persisted assistant messages with their source entry", () => {
  const html = renderMsg({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [{ type: "text", text: "Select this response" }],
  }, { entryId: "assistant-entry" });

  assert.match(html, /data-message-role="assistant"/);
  assert.match(html, /data-entry-id="assistant-entry"/);
});

test("renders a complete SDK skill expansion as a compact command", () => {
  const html = renderMsg({
    role: "user",
    content: COMPLETE_SKILL_EXPANSION,
  });

  assert.match(html, /\/skill:review/);
  assert.match(html, /src\/main\.ts/);
  assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /Review the supplied files/);
});

test("renders multiple expanded skills as separate compact pills", () => {
  const multi = [
    '<skill name="tushare" location="/skills/tushare/SKILL.md">\nReferences are relative to /skills/tushare.\n\nFetch market data.\n</skill>',
    '<skill name="officecli" location="/skills/officecli/SKILL.md">\nReferences are relative to /skills/officecli.\n\nGenerate spreadsheet.\n</skill>',
    "导出沪深300报表",
  ].join("\n\n");
  const html = renderMsg({
    role: "user",
    content: multi,
  });

  assert.match(html, /\/skill:tushare/);
  assert.match(html, /\/skill:officecli/);
  assert.match(html, /导出沪深300报表/);
  assert.equal((html.match(/aria-expanded="false"/g) ?? []).length, 2);
  assert.doesNotMatch(html, /Fetch market data/);
  assert.doesNotMatch(html, /Generate spreadsheet/);
});

test("renders image mentions inside expanded skill arguments both with and without quotes", () => {
  const withoutQuote = [
    '<skill name="review" location="/skills/review/SKILL.md">\nReferences are relative to /skills/review.\n\nReview.\n</skill>',
    '@".pi/generated-images/chart.png" inspect the layout',
  ].join("\n\n");
  const htmlWithoutQuote = renderMsg({ role: "user", content: withoutQuote }, { cwd: "/project" });
  assert.match(htmlWithoutQuote, /\/skill:review/);
  assert.match(htmlWithoutQuote, /<img/);
  assert.match(htmlWithoutQuote, /inspect the layout/);
  assert.doesNotMatch(htmlWithoutQuote, /@&quot;\.pi\/generated-images/);

  const withQuote = [
    '<skill name="review" location="/skills/review/SKILL.md">\nReferences are relative to /skills/review.\n\nReview.\n</skill>',
    '<quote>\nsection A\n</quote>\n\n@".pi/generated-images/chart.png" compare with quote',
  ].join("\n\n");
  const htmlWithQuote = renderMsg({ role: "user", content: withQuote }, { cwd: "/project" });
  assert.match(htmlWithQuote, /section A/);
  assert.match(htmlWithQuote, /<img/);
  assert.match(htmlWithQuote, /compare with quote/);
});

test("preserves literal </skill> inside user arguments when rendering and editing", () => {
  const content = [
    '<skill name="review" location="/skills/review/SKILL.md">\nReferences are relative to /skills/review.\n\nReview the supplied files.\n</skill>',
    "Why did this fail?\n</skill>",
  ].join("\n\n");
  const html = renderMsg({ role: "user", content });
  assert.match(html, /\/skill:review/);
  assert.match(html, /Why did this fail\?/);
  assert.match(html, /&lt;\/skill&gt;/);
  assert.doesNotMatch(html, /Review the supplied files/);
});

test("does not collapse incomplete skill-looking user text", () => {
  const html = renderMsg({
    role: "user",
    content: '<skill name="review" location="/skills/review/SKILL.md">\nordinary user text',
  });

  assert.match(html, /ordinary user text/);
  assert.doesNotMatch(html, /aria-expanded/);
});

test("keeps attached images when restoring a compact command for editing", () => {
  const image = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "QUJDRA==" },
  };
  const restored = replaceUserMessageText({
    role: "user",
    content: [{ type: "text", text: COMPLETE_SKILL_EXPANSION }, image],
  }, "/skill:review src/main.ts");

  assert.deepEqual(restored.content, [
    { type: "text", text: "/skill:review src/main.ts" },
    image,
  ]);
});

test("renders user-message images as buttons that open a larger preview", () => {
  const html = renderMsg({
    role: "user",
    content: [
      { type: "text", text: "inspect this" },
      { type: "image", data: "YWJj", mimeType: "image/png" },
    ],
    timestamp: Date.now(),
  });

  assert.match(html, /<button[^>]+aria-label="Preview image"[^>]*>/);
  assert.match(html, /<img[^>]+src="data:image\/png;base64,YWJj"/);
});

test("renders custom-message images as buttons that open a larger preview", () => {
  const html = renderMsg({
    role: "custom",
    customType: "extension",
    content: [{ type: "image", data: "YWJj", mimeType: "image/png" }],
    timestamp: Date.now(),
  });

  assert.match(html, /<button[^>]+aria-label="Preview image"[^>]*>/);
  assert.match(html, /<img[^>]+src="data:image\/png;base64,YWJj"/);
});

test("collapses the compaction summary to its title and token count, as pi's TUI does (#1026)", () => {
  const summary = "## Goal\n\nShip the parser fix.\n\n<read-files>\nlib/read.ts\n</read-files>\n\n<modified-files>\nlib/changed.ts\n</modified-files>";
  const message = {
    role: "custom",
    customType: "compaction",
    content: summary,
    display: true,
    details: { tokensBefore: 123456, firstKeptEntryId: "kept0001" },
  };
  const html = renderMsg(message);

  assert.match(html, /<button[^>]*aria-expanded="false"/);
  // The same centered marker as routine runs and cache refreshes (docs/ui.md), with a compact count.
  assert.match(html, /class="chat-marker" data-compaction=""/);
  assert.ok(html.includes('<span class="chat-marker-text">Compacted</span><span class="chat-marker-meta">· 123.5K tokens</span>'));
  assert.doesNotMatch(html, /Ship the parser fix|summarized|File context|lib\/read\.ts|lib\/changed\.ts/);
  assert.doesNotMatch(renderMsg({ ...message, details: undefined }), /tokens|·/);
});

test("renders subagent notifications as a compact collapsed step", () => {
  const html = renderMsg({
    role: "custom",
    customType: "pi-web:subagent-notification",
    content: "## First result\nFull result body",
    display: true,
    details: {
      kind: "pi-web-subagent-wave",
      sessionIds: ["one", "two", "three"],
    },
  });

  assert.match(html, /data-step-card=""/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /3 sub-agent results ready/);
  assert.doesNotMatch(html, /markdown-subagent-notification/);
  assert.doesNotMatch(html, /pi-web:subagent-notification|First result|Full result body|Show details/);
});

test("renders a displayed custom message as a folded step row", () => {
  const custom = (props) => renderMsg({
    role: "custom",
    customType: "extension",
    display: true,
    timestamp: Date.now(),
    ...props,
  });
  // The header's first button is the toggle and holds the type; copy is a sibling step action.
  const header = (html) => html.slice(0, html.indexOf("</button>"));

  const folded = custom({ content: [{ type: "text", text: "a message with details" }], details: { files: ["a.ts"] } });
  assert.match(folded, /data-step-card=""/);
  assert.match(header(folded), /data-step-trigger=""/);
  assert.match(header(folded), /aria-expanded="false"/);
  assert.match(header(folded), /class="step-label">extension</);
  assert.match(header(folded), /class="step-preview">a message with details</);
  // The 140-unit cut lands inside an emoji: drop it whole.
  const emojiCut = custom({ content: [{ type: "text", text: `${"x".repeat(139)}😀 tail` }] });
  assert.match(header(emojiCut), new RegExp(`class="step-preview">${"x".repeat(139)}…<`));
  assert.match(folded, /data-step-action=""/);
  // Body and details mount only once opened.
  assert.doesNotMatch(folded, /markdown-custom-message|Show details|a\.ts/);
});

test("renders assistant image answers instead of leaving a blank final answer", () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "YWJj" } };
  const mixed = renderMsg({
    role: "assistant",
    provider: "openai",
    model: "vision",
    content: [{ type: "text", text: "Here is the screenshot" }, image],
  });
  assert.match(mixed, /Here is the screenshot/);
  assert.match(mixed, /<button[^>]+aria-label="Preview image"[^>]*>/);
  assert.match(mixed, /<img[^>]+src="data:image\/png;base64,YWJj"/);

  const onlyImage = renderMsg({
    role: "assistant",
    provider: "openai",
    model: "vision",
    content: [{ type: "image", data: "YWJj", mimeType: "image/png" }],
  });
  assert.match(onlyImage, /<img[^>]+src="data:image\/png;base64,YWJj"/);
  assert.doesNotMatch(onlyImage, /data-message-text/);
});

test("read image cards explain the model placeholder beneath both image sizes", () => {
  const block = { type: "toolCall", toolCallId: "read-img", toolName: "read", input: { path: "image.png" } };
  const result = { role: "toolResult", toolCallId: block.toolCallId, content: [{ type: "image", data: "YWJj", mimeType: "image/png" }] };
  const render = (defaultExpanded, details) => renderComponent(ToolCallBlock, { block, result: { ...result, details }, defaultExpanded });
  for (const expanded of [false, true]) {
    const html = render(expanded, { imageUnsupportedByModel: "text-model" });
    assert.match(html, /<img[^>]*>[\s\S]*text-model does not support images/);
    assert.equal(html.split("saw a placeholder").length - 1, 1);
    assert.doesNotMatch(render(expanded, {}), /saw a placeholder/);
  }
});

test("a streaming apply_patch shows its patch text, never the JSON wrapper", () => {
  assert.equal(extractStreamedPatchArgument(undefined), undefined);
  assert.equal(extractStreamedPatchArgument(""), undefined);
  assert.equal(extractStreamedPatchArgument("{\"pat"), undefined);
  assert.equal(extractStreamedPatchArgument("{\"patch\":\"*** Begin Patch\\n*** Update File: a.ts"), undefined);
  assert.equal(extractStreamedPatchArgument("{\"patch\":\"line\\"), undefined);
  assert.equal(extractStreamedPatchArgument("{\"patch\":\"a\\nb\\\"c\"}"), 'a\nb"c');
});

test("names an unconfigured model by its bare id", () => {
  assert.equal(getModelDisplayName("xai", "grok-4.7", {}), "grok-4.7");
  assert.equal(getModelDisplayName("openrouter", "anthropic/claude-x", {}), "claude-x");
  assert.equal(getModelDisplayName("xai", "grok-4.7", { "xai:grok-4.7": "Grok 4.7" }), "Grok 4.7");
});

test("paints █ runs as currentColor cells so LCD AA cannot stripe them", () => {
  assert.equal(renderFullBlocks("plain"), "plain");
  const html = (text) => renderToStaticMarkup(React.createElement("pre", null, renderFullBlocks(text)));
  assert.match(html("calendar ████░░░░ 36%"), /background-color:currentColor/);
  assert.match(html("calendar ████░░░░ 36%"), /color:transparent">████</);
  assert.match(html("calendar ████░░░░ 36%"), />░░░░ /);
  assert.match(html("████ done"), /^<pre><span[^>]*><span style="color:transparent">████<\/span><\/span> done<\/pre>$/);
  assert.match(html("start █"), /start <span[^>]*><span style="color:transparent">█<\/span><\/span><\/pre>$/);
  assert.match(html("█ a █"), /transparent">█<\/span><\/span> a <span/);
});

test("tool cards open and preview ~/ paths under the session home", () => {
  const html = renderComponent(MarkdownSessionContext.Provider, {
    value: { sessionId: "sess-1", homeDir: "/home/alex" },
    children: React.createElement(ToolCallBlock, {
      block: { type: "toolCall", toolCallId: "r1", toolName: "read", input: { path: "~/foo.png" } },
      result: { role: "toolResult", toolCallId: "r1", content: [] },
      cwd: "/repo", sessionId: "sess-1", onOpenFile() {},
    }),
  });
  assert.match(html, /data-step-action=""[^>]*title="\/home\/alex\/foo\.png"/);
  assert.match(html, /\/api\/files\/home\/alex\/foo\.png\?type=read&amp;sessionId=sess-1/);
});

test("agy_read renders bitmap image previews via /api/files with sessionId without duplicating embedded images", () => {
  const renderRead = (path, result, props = {}) => renderComponent(ToolCallBlock, {
    block: { type: "toolCall", toolCallId: "r1", toolName: "agy_read", input: { path } },
    result,
    cwd: "/repo",
    sessionId: "sess-1",
    ...props,
  });
  const okText = { role: "toolResult", toolCallId: "r1", content: [{ type: "text", text: "Read /tmp/v5/v5grid3.png" }], isError: false };
  const collapsed = renderRead("/tmp/v5/v5grid3.png", okText);
  assert.match(collapsed, /image-gallery-image is-thumb/);
  assert.match(collapsed, /\/api\/files\/tmp\/v5\/v5grid3\.png\?type=read&amp;sessionId=sess-1/);

  const expanded = renderRead("/tmp/v5/v5grid3.png", okText, { defaultExpanded: true });
  assert.match(expanded, /image-gallery-image is-figure/);

  // Non-bitmap (.svg), UNC paths, errored, or pending reads must not synthesize an image preview.
  assert.doesNotMatch(renderRead("/tmp/v5/icon.svg", okText), /image-gallery-image/);
  assert.doesNotMatch(renderRead("//server/share/v5grid3.png", okText), /image-gallery-image/);
  assert.doesNotMatch(renderRead("\\\\server\\share\\v5grid3.png", okText), /image-gallery-image/);
  assert.doesNotMatch(renderRead("/tmp/v5/v5grid3.png", { ...okText, isError: true }), /image-gallery-image/);
  assert.doesNotMatch(renderRead("/tmp/v5/v5grid3.png", undefined), /image-gallery-image/);

  // Embedded image blocks keep precedence and are not duplicated by path preview.
  const withEmbedded = {
    role: "toolResult",
    toolCallId: "r1",
    content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }],
    isError: false,
  };
  const embeddedHtml = renderRead("/tmp/v5/v5grid3.png", withEmbedded);
  assert.equal((embeddedHtml.match(/image-gallery-image/g) ?? []).length, 1);
  assert.doesNotMatch(embeddedHtml, /\/api\/files\//);
});

test("agy_tool cleans legacy search_web headers and hides internal title/kind fields when expanded", () => {
  const block = {
    type: "toolCall",
    toolCallId: "ws1",
    toolName: "agy_tool",
    input: {
      query: '"market timing" OR "CPPI"',
      domain: "example.com",
      title: '"\\"market timing\\" OR \\"CPPI\\"" on Web',
      kind: "search",
    },
  };
  const result = { role: "toolResult", toolCallId: "ws1", content: [{ type: "text", text: "Results" }], isError: false };
  const collapsed = renderComponent(ToolCallBlock, { block, result });
  assert.match(collapsed, />web_search</);
  assert.doesNotMatch(collapsed, /on Web/);
  // Query appears once in preview, not duplicated in the label.
  assert.equal((collapsed.match(/market timing/g) ?? []).length, 1);

  const expanded = renderComponent(ToolCallBlock, { block, result, defaultExpanded: true });
  assert.match(expanded, /<dt[^>]*>query<\/dt>/);
  assert.match(expanded, /<dt[^>]*>domain<\/dt>/);
  assert.doesNotMatch(expanded, /<dt[^>]*>title<\/dt>/);
  assert.doesNotMatch(expanded, /<dt[^>]*>kind<\/dt>/);

  // When only internal title/kind exist, skip the empty <dl> block entirely.
  const emptyArgs = renderComponent(ToolCallBlock, {
    block: { type: "toolCall", toolCallId: "t2", toolName: "agy_tool", input: { title: "Think", kind: "think" } },
    result,
    defaultExpanded: true,
  });
  assert.doesNotMatch(emptyArgs, /data-tool-fields/);
});

test("completed agy_edit falls back to recorded multi-edit hunks when ACP supplies no patch", () => {
  const html = renderComponent(ToolCallBlock, {
    block: {
      type: "toolCall",
      toolCallId: "me1",
      toolName: "agy_edit",
      input: {
        path: "/repo/a.ts",
        edits: [
          { oldText: "drop-me", newText: "" },
          { oldText: "", newText: "add-me" },
        ],
      },
    },
    result: { role: "toolResult", toolCallId: "me1", content: [{ type: "text", text: "Edited /repo/a.ts\n(diff omitted: 50000 chars)" }], isError: false },
    defaultExpanded: true,
  });
  assert.match(html, /data-chat-diff-layout=/);
  assert.match(html, /drop-me/);
  assert.match(html, /add-me/);
  assert.match(html, /diff omitted: 50000 chars/);
});

test("ToolCallBlock previews the command and expands to show full multi-block results and streamed patches", () => {
  const bashProps = {
    block: { type: "toolCall", toolCallId: "b1", toolName: "bash", input: { command: "echo secret-cmd" } },
    result: {
      role: "toolResult",
      toolCallId: "b1",
      content: [{ type: "text", text: "first line" }, { type: "text", text: "second line" }],
      isError: false,
    },
  };
  const folded = renderComponent(ToolCallBlock, bashProps);
  assert.match(folded, /echo secret-cmd/);
  assert.doesNotMatch(folded, /data-step-action/);
  assert.doesNotMatch(folded, /first line/);
  assert.doesNotMatch(folded, /second line/);

  const expanded = renderComponent(ToolCallBlock, { ...bashProps, defaultExpanded: true });
  assert.match(expanded, /first line/);
  assert.match(expanded, /second line/);

  const patchBlock = {
    type: "toolCall",
    toolCallId: "p1",
    toolName: "apply_patch",
    input: {},
    rawInput: '{"patch":"*** Begin Patch\\n*** Update File: a.ts\\n@@\\n-old\\n+new\\n*** End Patch"}',
  };
  const foldedPatch = renderComponent(ToolCallBlock, { block: patchBlock });
  assert.doesNotMatch(foldedPatch, /data-chat-diff-layout/);
  const expandedPatch = renderComponent(ToolCallBlock, { block: patchBlock, defaultExpanded: true });
  assert.match(expandedPatch, /data-chat-diff-layout/);
  assert.match(expandedPatch, /old/);
  assert.match(expandedPatch, /new/);
});

test("bash full output validates the response, preserving an intentionally empty result", async () => {
  const url = "/api/agent/test/bash-output?path=output.log";
  for (const [response, expected] of [
    [Response.json({ success: true, data: { output: "full\noutput" } }), { output: "full\noutput" }],
    [Response.json({ success: true, data: { output: "" } }), { output: "" }],
    [Response.json({ success: true }), { error: "chat.bashFullUnavailable" }],
    [Response.json({ error: "file gone" }, { status: 404 }), { error: "chat.bashFullUnavailable" }],
    [new Response("<html>proxy error</html>", { status: 502 }), { error: "chat.bashFullUnavailable" }],
    [new Response("too large", { status: 413 }), { error: "chat.bashFullTooLarge" }],
  ]) {
    assert.deepEqual(await fetchBashFullOutput(url, async (path) => { assert.equal(path, url); return response; }), expected);
  }
  assert.deepEqual(await fetchBashFullOutput(url, async () => { throw new TypeError("Failed to fetch"); }), { error: "chat.bashFullUnavailable" });
});

test("truncated shell cards show either download and load actions or the unsaved reason", () => {
  const message = { role: "bashExecution", command: "seq", output: "tail", exitCode: 0, truncated: true };
  const props = { sessionId: "test", expandOutput: true };
  const saved = renderMsg({ ...message, fullOutputPath: "/tmp/full.log" }, props);
  assert.match(saved, /role="status"/);
  assert.match(saved, /download=1/);
  assert.match(saved, /<button[^>]*class="meta-link"/);
  const unsaved = renderMsg({ ...message, fullOutputError: "disk full" }, props);
  assert.match(unsaved, /role="status"[^>]*>[^<]*disk full/);
  assert.doesNotMatch(unsaved, /download=1|<button[^>]*class="meta-link"/);
});

test("streamed thinking survives assignment of its persisted entry ID, not a new source", () => {
  const streamed = { sessionId: "session", blockIndex: 0 };
  const saved = { ...streamed, entryId: "saved-entry" };
  assert.equal(shouldResetThinkingSource(streamed, saved), false);
  assert.equal(shouldResetThinkingSource(saved, { ...saved }), false);
  for (const next of [streamed, { ...saved, entryId: "other" }, { ...saved, blockIndex: 1 }, { ...saved, sessionId: "other" }]) {
    assert.equal(shouldResetThinkingSource(saved, next), true);
  }
});

test("message action menus clamp within the viewport and flip above near the bottom edge", async () => {
  const { computeActionMenuPosition } = await jitiJsx.import("@/components/MessageActionMenu.tsx");
  assert.deepEqual(
    computeActionMenuPosition({
      trigger: { top: 100, bottom: 122, left: 40, right: 62 },
      menu: { width: 150, height: 62 },
      viewport: { width: 800, height: 600 },
    }),
    { top: 126, left: 40 },
  );
  assert.deepEqual(
    computeActionMenuPosition({
      trigger: { top: 560, bottom: 582, left: 320, right: 342 },
      menu: { width: 150, height: 62 },
      viewport: { width: 390, height: 600 },
    }),
    { top: 494, left: 232 },
  );
});

test("assistant answer footer renders export-excluded menu triggers for copy and export image", () => {
  const html = renderMsg(
    { role: "assistant", content: [{ type: "text", text: "Hello world" }], timestamp: 1700000000000 },
    { isTurnEnd: true },
  );
  assert.match(html, /data-export-exclude=""[^>]*><button[^>]*aria-haspopup="menu"[^>]*title="Copy message"/);
  assert.match(html, /data-export-exclude=""[^>]*><button[^>]*aria-haspopup="menu"[^>]*title="Export as image"/);
});

test("a missing diff side is named as a new or deleted file", () => {
  const rows = [{ type: "line", left: { lineNo: 1, text: "x", type: "context" }, right: { lineNo: 1, text: "x", type: "context" } }];
  const html = (...files) => renderComponent(SplitDiffFiles, { files: files.map((file) => ({ ...file, rows })), defaultSplit: true });
  const both = html({ newPath: "added.ts" }, { oldPath: "gone.ts" });
  assert.match(both, /New file/);
  assert.match(both, /added\.ts/);
  assert.match(both, /Deleted file/);
  assert.match(both, /gone\.ts/);
  assert.doesNotMatch(both, /Before|After/);
  const unnamed = html({}, {});
  assert.match(unnamed, /Before/);
  assert.match(unnamed, /After/);
  assert.doesNotMatch(unnamed, /New file|Deleted file/);
});
