import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import ts from "typescript";
import { chromium } from "playwright";

// === MessageView.test.mjs ===
{
const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const {
  MessageView,
  SplitDiffFiles,
  ToolCallBlock,
  ThinkingBlock,
  getToolCallInputText,
  replaceUserMessageText,
  renderFullBlocks,
} = await jiti.import("./MessageView.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { splitFinalAssistantBlocks } = await jiti.import("@/lib/message-display");
const source = await readFile(new URL("./MessageView.tsx", import.meta.url), "utf8");

test("chat diff counts the visible page across files, not per file", () => {
  const file = (name, count) => ({ newPath: name, rows: Array.from({ length: count }, (_, i) => ({
    type: "line", left: { type: "empty", text: "" }, right: { type: "added", text: name + i },
  })) });
  const render = (count) => renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(SplitDiffFiles, { files: [file("first", 399), file("second", count)] })));
  const small = render(401);
  assert.match(small, /second400/);
  assert.doesNotMatch(small, /Show more/);
  const large = render(402);
  assert.match(large, /second0/);
  assert.doesNotMatch(large, /second1/);
  assert.match(large, /Showing 400 \/ 801 lines/);
});

test("stopped replies keep one footer through answer/process partitioning", async () => {
  const { partitionAssistantMessage } = await jiti.import("@/lib/message-display");
  for (const content of [[], [{ type: "text", text: "Half an ans" }],
    [{ type: "thinking", thinking: "Plan" }],
    [{ type: "toolCall", toolCallId: "stopped-tool", toolName: "write", input: { path: "a.txt" }, rawInput: '{"path":"a.txt"' }]]) {
    const message = { role: "assistant", content, stopReason: "aborted", errorMessage: "Provider aborted its stream" };
    const parts = partitionAssistantMessage(message);
    const html = (parts.processMessage ? renderMessage(parts.processMessage, { isProcess: true }) : "")
      + renderMessage(parts.answerMessage, { isTurnEnd: true, modelName: "Test model", turnDurationSeconds: 12 });
    assert.equal((html.match(/data-answer-stopped/g) ?? []).length, 1);
    assert.match(html, /data-answer-footer[^>]*><span data-answer-stopped[^>]*>Stopped<\/span><span data-answer-model/);
    assert.doesNotMatch(html, /Provider aborted its stream/);
    assert.doesNotMatch(renderMessage(message, { isStreaming: true }), /data-answer-stopped/);
    assert.match(renderMessage(message), /data-answer-footer[^>]*><span data-answer-stopped[^>]*>Stopped/);
  }
  assert.doesNotMatch(renderMessage({ role: "assistant", content: [], stopReason: "error", errorMessage: "This operation was aborted" }), /data-answer-stopped/);
});

test("pending edit diffs are replaced by results and absent for calls that never ran", () => {
  const block = { type: "toolCall", toolCallId: "edit-preview", toolName: "edit", input: { path: "f", edits: [{ oldText: "old preview", newText: "new preview" }] } };
  const render = (props = {}) => renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(ToolCallBlock, { block, defaultExpanded: true, ...props })));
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
  assert.match(source, /toolsNotRun=\{toolsNotRun \|\| message.stopReason === "aborted" \|\| message.stopReason === "error"\}/);
});

test("running bash output uses the existing result body without losing its live indicator", () => {
  const output = Array.from({ length: 25 }, (_, i) => `line-${i + 1}`).join("\n");
  const message = { role: "bashExecution", command: "seq 25", output, timestamp: 100 };
  const render = (isStreaming) => renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(MessageView, { message, isStreaming, expandOutput: true })));
  const live = render(true);
  assert.match(live, /line-25/);
  assert.doesNotMatch(live, /line-1\n/);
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
      const html = renderToStaticMarkup(React.createElement(I18nProvider, null,
        React.createElement(ThinkingBlock, { block: { type: "thinking", thinking: text }, blockIndex: 0 })));
      const body = html.match(/class="step-body"[^>]*>([\s\S]*?)<\/div>/)?.[1];
      assert.ok(body);
      const pieces = [...body.matchAll(/<span style="display:inline-block;width:100%;vertical-align:top">([\s\S]*?)<\/span>/g)];
      assert.equal(pieces.map((match) => match[1]).join(""), text);
      if (text.length > 16_000) assert.ok(pieces.length > 1);
    }
    assert.match(source, /<span key=\{index\} style=\{\{ display: "inline-block"/);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

function renderMessage(message, props = {}) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(MessageView, { message, ...props }),
    ),
  );
}

test("tool steps use per-call monotonic clocks and frozen SDK durations, not server timestamps", (t) => {
  t.mock.method(performance, "now", () => 10000);
  t.mock.method(Date, "now", () => 9000000);
  const message = { role: "assistant", timestamp: 9999999, completedAt: 9999999, content: [
    { type: "toolCall", toolCallId: "a", toolName: "bash", input: { command: "first" } },
    { type: "toolCall", toolCallId: "b", toolName: "bash", input: { command: "second" } },
  ] };
  const toolClocks = new Map([["a", { startedAt: 5000 }], ["b", { startedAt: 8000 }]]);
  const live = renderMessage(message, { toolClocks });
  assert.match(live, />5s</); assert.match(live, />2s</);
  const frozen = renderMessage(message, { toolClocks: new Map([["a", { durationMs: 4200 }], ["b", toolClocks.get("b")]]) });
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
    const active = renderMessage(message, { ...props, isProcess, activeQuestionId: block.toolCallId, onAnswer: async () => {} });
    assert.match(active, /<section class="question-card"/);
    assert.match(active, /Which plan\?/);
    assert.equal((active.match(/role="checkbox"/g) ?? []).length, 3);
    assert.match(active, /disabled=""[^>]*>Send/);
    assert.doesNotMatch(active, /data-step-card/);
    assert.match(active, /question-card-footer" data-export-exclude/);
    const answered = renderMessage(message, { ...props, isProcess, questionAnswers: new Map([[block.toolCallId, " Third \nFirst"]]) });
    assert.match(answered, />First</);
    assert.match(answered, />Third</);
    assert.doesNotMatch(answered, />Second<|role="checkbox"|<button/);
    assert.equal((answered.match(/question-card-badge is-chosen/g) ?? []).length, 2);
    const custom = renderMessage(message, { ...props, isProcess, questionAnswers: new Map([[block.toolCallId, "My own plan"]]) });
    assert.equal((custom.match(/question-card-option is-muted/g) ?? []).length, 3);
    assert.doesNotMatch(custom, /<button/);
  }
});

test("ask_user is non-interactive while streaming or pending and errors keep the ordinary tool view", () => {
  const block = { type: "toolCall", toolCallId: "q", toolName: "ask_user", input: {}, rawInput: '{"question":"Partial question","options":["First"' };
  const message = { role: "assistant", content: [block] };
  const pending = renderMessage(message, { isStreaming: true, activeQuestionId: "q", onAnswer: async () => {} });
  assert.match(pending, /Partial question/);
  assert.match(pending, />First</);
  assert.doesNotMatch(pending, /<button/);
  const result = { role: "toolResult", toolCallId: "q", content: [], details: { question: "Done?", options: ["Yes", "No"] } };
  const streaming = renderMessage(message, { isStreaming: true, toolResults: new Map([["q", result]]), activeQuestionId: "q", onAnswer: async () => {} });
  assert.match(streaming, /Done\?/);
  assert.doesNotMatch(streaming, /<button/);
  const failed = renderMessage(message, { toolResults: new Map([["q", { ...result, isError: true }]]) });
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
  const html = renderMessage({ role: "assistant", content: [{ type: "text", text: "Done" }] }, {
    createdRoutines: [{ id: "r1", name: "Created name", action: "created" }, { id: "r2", name: "New name", action: "updated" }],
  });
  assert.match(html, />Created name</);
  assert.match(html, />Updated · New name</);
  assert.match(html, /aria-label="Open routine New name"/);
});

test("renders generated image mentions as chips in user messages", () => {
  const html = renderMessage({
    role: "user",
    content: '@".pi/generated-images/old image.jpg" make the light warmer',
  }, { cwd: "/project" });
  assert.match(html, /<img/);
  assert.match(html, /make the light warmer/);
  assert.doesNotMatch(html, /@&quot;\.pi\/generated-images/);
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
  const live = renderMessage(message, { isStreaming: true, isProcess: true });
  assert.deepEqual(rows(live), rows(renderMessage(message, { isProcess: true })));
  assert.equal(rows(live).length, 1);
});

test("keeps the user send time out of the resting view", () => {
  const html = renderMessage({ role: "user", content: "hi", timestamp: Date.now() });
  assert.match(html, /data-user-time[^>]*opacity:0/);
});

test("long user bubbles fold behind a toggle instead of scrolling inside", async () => {
  const html = renderMessage({ role: "user", content: "hi" });
  assert.match(html, /class="user-bubble-clip" style="max-height:min\(400px, 50svh\)"/);
  assert.doesNotMatch(html, /user-bubble-toggle/, "the toggle appears only once overflow is measured");
  assert.doesNotMatch(html, /overflow-y:auto/);
  const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  assert.match(css, /@media \(max-width: 640px\) \{\s*\.user-bubble-row \{ max-width: min\(85%, 580px\); \}/);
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
      const html = renderToStaticMarkup(React.createElement(
        I18nProvider,
        null,
        React.createElement(ThinkingBlock, {
          block: { type: "thinking", thinking: "**Independent reasoning**\n\nDetailed second line." },
          blockIndex: 2,
          duration: 3,
        }),
      ));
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
  const html = renderMessage({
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
    const html = renderMessage(message, { toolResults: new Map([["bash-1", result]]) });
    if (expected) assert.ok(html.includes(`>${expected}</`));
    if (durationMs === 2_000 || durationMs === 0) assert.doesNotMatch(html, />8s</);
  }
  const html = renderMessage({ ...message, timestamp: undefined, completedAt: undefined }, {
    toolResults: new Map([["bash-1", { role: "toolResult", toolCallId: "bash-1", durationMs: 2_000, content: [] }]]),
  });
  assert.match(html, />2s</);
});

test("shows per-thinking durations from block start and end times", () => {
  const html = renderMessage({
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
  const html = renderMessage({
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
  const html = renderMessage({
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
      const html = renderMessage({ ...message, content }, { searchBlock });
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
  const html = renderMessage({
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
      const html = renderMessage({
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
  const html = renderMessage(message, { isTurnEnd: true, modelName: "GPT-6 Astra", turnDurationSeconds: 47 });
  assert.match(html, /data-answer-footer[\s\S]*data-answer-model[^>]*>GPT-6 Astra<\/span>[\s\S]*data-answer-duration[\s\S]*47s[\s\S]*data-answer-time[\s\S]*title="Copy message"/);
  assert.equal((html.match(/GPT-6 Astra/g) ?? []).length, 1);
  assert.doesNotMatch(html, /data-answer-footer[^]*?\$0\.08/);
  const stepHtml = renderMessage(message, { isProcess: true });
  assert.doesNotMatch(stepHtml, /\$0\.08/);
  assert.doesNotMatch(stepHtml, /data-answer-footer/);
  const fallbackHtml = renderMessage(message, { isTurnEnd: true });
  assert.match(fallbackHtml, /data-answer-footer[\s\S]*data-answer-model[^>]*>hidden-model<\/span>/);
  assert.doesNotMatch(fallbackHtml, /47s|\$0\.08/);
  assert.match(html, /data-message-role="assistant"[^>]*class="is-turn-end"/);
  assert.doesNotMatch(source, /toLocale(?:Date|Time)?String\(\[\]/, "dates follow the app locale, not the browser's");
  assert.match(html, /title="Copy message"/);
  assert.ok(html.includes(new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })));
  assert.doesNotMatch(html, /opacity:0|hidden-model|246 in|267 out|\$0\.0774/);

  for (const props of [{ isTurnEnd: false }, { isTurnEnd: true, isStreaming: true }]) {
    const processHtml = renderMessage(message, { ...props, modelName: "GPT-6 Astra" });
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
  const html = renderMessage({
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

  const mirrored = renderMessage({ role: "assistant", content: [{ ...block, toolName: "agy_tool" }] }, {
    toolResults: new Map([[block.toolCallId, result]]),
  });
  const { ToolIcon } = await jiti.import("./ToolIcon.tsx");
  assert.ok(mirrored.includes(renderToStaticMarkup(React.createElement(ToolIcon, { toolName: "Agent", size: 12 }))));

  const ordinaryHtml = renderMessage({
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
  const render = (props = {}) => renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(ToolCallBlock, { block, result, defaultExpanded: true, onOpenSession() {}, ...props })));
  assert.match(render(), />Delegated to Researcher</);
  assert.match(render(), /class="step-tag">flash</);
  for (const outcome of [undefined, { ...result, details: {} }, { ...result, details: { agy: { name: "invoke_subagent", status: "in_progress" } } }, { ...result, isError: true }]) {
    const html = render({ result: outcome });
    assert.match(html, />agy subagent: Researcher</);
    assert.doesNotMatch(html, /Delegated to|Waiting|Completed|Open sub-agent session/);
    if (outcome?.isError) assert.match(html, /class="is-error"/);
  }
  assert.match(render(), />Model<[\s\S]*flash[\s\S]*>Task<[\s\S]*Check the parser/);
  assert.doesNotMatch(render(), /Open sub-agent session/);
  const legacyHtml = render({ block: { ...block, input: { title: "agy subagent: task", task: "Check the parser" } } });
  assert.match(legacyHtml, />Delegated to an agy subagent</);
  assert.doesNotMatch(legacyHtml, /class="step-tag"/);
});

test("agy command headers keep the original tool name on hover without a source badge", () => {
  const html = renderMessage({ role: "assistant", content: [{ type: "toolCall", toolCallId: "cmd", toolName: "agy_bash", input: { command: "ls" } }] });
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
    const html = renderMessage({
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
  const html = renderMessage({ role: "assistant", content: [block] }, { cwd: "/repo", onOpenFile: () => {} });
  assert.match(html, /direction:rtl;color:var\(--text-dim\)"><bdi>components\/deep\/<\/bdi>/);
  assert.match(html, /color:var\(--text-muted\)">File\.tsx<\/span>/);
  assert.match(html, /data-step-action=""[^>]*title="\/repo\/components\/deep\/File\.tsx"/);
});

test("prefers a search pattern over its directory", () => {
  const block = { type: "toolCall", toolCallId: "grep-1", toolName: "grep", input: { pattern: "fooBar", path: "/repo/src" } };
  const html = renderMessage({ role: "assistant", content: [block] }, { cwd: "/repo", onOpenFile: () => {} });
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
  const html = renderMessage({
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
  const html = renderMessage({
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
  const html = renderMessage({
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
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [{ type: "text", text: "Select this response" }],
  }, { entryId: "assistant-entry" });

  assert.match(html, /data-message-role="assistant"/);
  assert.match(html, /data-entry-id="assistant-entry"/);
});

test("renders a complete SDK skill expansion as a compact command", () => {
  const html = renderMessage({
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
  const html = renderMessage({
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
  const htmlWithoutQuote = renderMessage({ role: "user", content: withoutQuote }, { cwd: "/project" });
  assert.match(htmlWithoutQuote, /\/skill:review/);
  assert.match(htmlWithoutQuote, /<img/);
  assert.match(htmlWithoutQuote, /inspect the layout/);
  assert.doesNotMatch(htmlWithoutQuote, /@&quot;\.pi\/generated-images/);

  const withQuote = [
    '<skill name="review" location="/skills/review/SKILL.md">\nReferences are relative to /skills/review.\n\nReview.\n</skill>',
    '<quote>\nsection A\n</quote>\n\n@".pi/generated-images/chart.png" compare with quote',
  ].join("\n\n");
  const htmlWithQuote = renderMessage({ role: "user", content: withQuote }, { cwd: "/project" });
  assert.match(htmlWithQuote, /section A/);
  assert.match(htmlWithQuote, /<img/);
  assert.match(htmlWithQuote, /compare with quote/);
});

test("preserves literal </skill> inside user arguments when rendering and editing", () => {
  const content = [
    '<skill name="review" location="/skills/review/SKILL.md">\nReferences are relative to /skills/review.\n\nReview the supplied files.\n</skill>',
    "Why did this fail?\n</skill>",
  ].join("\n\n");
  const html = renderMessage({ role: "user", content });
  assert.match(html, /\/skill:review/);
  assert.match(html, /Why did this fail\?/);
  assert.match(html, /&lt;\/skill&gt;/);
  assert.doesNotMatch(html, /Review the supplied files/);
});

test("does not collapse incomplete skill-looking user text", () => {
  const html = renderMessage({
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
  const html = renderMessage({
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
  const html = renderMessage({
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
  const html = renderMessage(message);

  assert.match(html, /<button[^>]*aria-expanded="false"/);
  // The same centered marker as routine runs and cache refreshes (docs/ui.md), with a compact count.
  assert.match(html, /class="chat-marker" data-compaction=""/);
  assert.ok(html.includes('<span class="chat-marker-text">Compacted</span><span class="chat-marker-meta">· 123.5K tokens</span>'));
  assert.doesNotMatch(html, /Ship the parser fix|summarized|File context|lib\/read\.ts|lib\/changed\.ts/);
  assert.doesNotMatch(renderMessage({ ...message, details: undefined }), /tokens|·/);
  // The summary mounts only in the expanded panel.
  assert.match(source, /\{expanded && children && <div className="chat-marker-panel">/);
});

test("renders subagent notifications as a compact collapsed step", () => {
  const html = renderMessage({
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
  const custom = (props) => renderMessage({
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
  assert.match(header(folded), /data-step-trigger="" aria-expanded="false"/);
  assert.match(header(folded), /class="step-label">extension</);
  assert.match(header(folded), /class="step-preview">a message with details</);
  assert.match(folded, /data-step-action=""/);
  // Body and details mount only once opened.
  assert.doesNotMatch(folded, /markdown-custom-message|Show details|a\.ts/);
  assert.match(source, /\{expanded && \(\s*<div className="step-body"[\s\S]*?className="markdown-custom-message"[\s\S]*?\{hasDetails && \(/);
});

test("renders assistant image answers instead of leaving a blank final answer", () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "YWJj" } };
  const mixed = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "vision",
    content: [{ type: "text", text: "Here is the screenshot" }, image],
  });
  assert.match(mixed, /Here is the screenshot/);
  assert.match(mixed, /<button[^>]+aria-label="Preview image"[^>]*>/);
  assert.match(mixed, /<img[^>]+src="data:image\/png;base64,YWJj"/);

  const onlyImage = renderMessage({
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
  const render = (defaultExpanded, details) => renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(ToolCallBlock, { block, result: { ...result, details }, defaultExpanded })));
  for (const expanded of [false, true]) {
    const html = render(expanded, { imageUnsupportedByModel: "text-model" });
    assert.match(html, /<img[^>]*>[\s\S]*text-model does not support images/);
    assert.equal(html.split("saw a placeholder").length - 1, 1);
    assert.doesNotMatch(render(expanded, {}), /saw a placeholder/);
  }
});

test("a streaming apply_patch shows its patch text, never the JSON wrapper", async () => {
  const { extractStreamedPatchArgument } = await jiti.import("./MessageView.tsx");
  assert.equal(extractStreamedPatchArgument(undefined), undefined);
  assert.equal(extractStreamedPatchArgument(""), undefined);
  assert.equal(extractStreamedPatchArgument("{\"pat"), undefined);
  assert.equal(extractStreamedPatchArgument("{\"patch\":\"*** Begin Patch\\n*** Update File: a.ts"), undefined);
  assert.equal(extractStreamedPatchArgument("{\"patch\":\"line\\"), undefined);
  assert.equal(extractStreamedPatchArgument("{\"patch\":\"a\\nb\\\"c\"}"), 'a\nb"c');
});

test("names an unconfigured model by its bare id", async () => {
  const { getModelDisplayName } = await jiti.import("./MessageView.tsx");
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

test("agy_read renders bitmap image previews via /api/files with sessionId without duplicating embedded images", () => {
  const renderRead = (path, result, props = {}) => renderToStaticMarkup(React.createElement(
    I18nProvider,
    null,
    React.createElement(ToolCallBlock, {
      block: { type: "toolCall", toolCallId: "r1", toolName: "agy_read", input: { path } },
      result,
      cwd: "/repo",
      sessionId: "sess-1",
      ...props,
    }),
  ));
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
  const collapsed = renderToStaticMarkup(React.createElement(
    I18nProvider,
    null,
    React.createElement(ToolCallBlock, { block, result }),
  ));
  assert.match(collapsed, />web_search</);
  assert.doesNotMatch(collapsed, /on Web/);
  // Query appears once in preview, not duplicated in the label.
  assert.equal((collapsed.match(/market timing/g) ?? []).length, 1);

  const expanded = renderToStaticMarkup(React.createElement(
    I18nProvider,
    null,
    React.createElement(ToolCallBlock, { block, result, defaultExpanded: true }),
  ));
  assert.match(expanded, /<dt[^>]*>query<\/dt>/);
  assert.match(expanded, /<dt[^>]*>domain<\/dt>/);
  assert.doesNotMatch(expanded, /<dt[^>]*>title<\/dt>/);
  assert.doesNotMatch(expanded, /<dt[^>]*>kind<\/dt>/);

  // When only internal title/kind exist, skip the empty <dl> block entirely.
  const emptyArgs = renderToStaticMarkup(React.createElement(
    I18nProvider,
    null,
    React.createElement(ToolCallBlock, {
      block: { type: "toolCall", toolCallId: "t2", toolName: "agy_tool", input: { title: "Think", kind: "think" } },
      result,
      defaultExpanded: true,
    }),
  ));
  assert.doesNotMatch(emptyArgs, /data-tool-fields/);
});

test("completed agy_edit falls back to recorded multi-edit hunks when ACP supplies no patch", () => {
  const html = renderToStaticMarkup(React.createElement(
    I18nProvider,
    null,
    React.createElement(ToolCallBlock, {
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
    }),
  ));
  assert.match(html, /data-chat-diff-layout=/);
  assert.match(html, /drop-me/);
  assert.match(html, /add-me/);
  assert.match(html, /diff omitted: 50000 chars/);
});

test("collapsed ToolCallBlock keeps command copyable while expanded view shows full multi-block results and streamed patches", () => {
  const bashProps = {
    block: { type: "toolCall", toolCallId: "b1", toolName: "bash", input: { command: "echo secret-cmd" } },
    result: {
      role: "toolResult",
      toolCallId: "b1",
      content: [{ type: "text", text: "first line" }, { type: "text", text: "second line" }],
      isError: false,
    },
  };
  const folded = renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(ToolCallBlock, bashProps)));
  assert.match(folded, /Copy command/);
  assert.doesNotMatch(folded, /first line/);
  assert.doesNotMatch(folded, /second line/);

  const expanded = renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(ToolCallBlock, { ...bashProps, defaultExpanded: true })));
  assert.match(expanded, /first line/);
  assert.match(expanded, /second line/);

  const patchBlock = {
    type: "toolCall",
    toolCallId: "p1",
    toolName: "apply_patch",
    input: {},
    rawInput: '{"patch":"*** Begin Patch\\n*** Update File: a.ts\\n@@\\n-old\\n+new\\n*** End Patch"}',
  };
  const foldedPatch = renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(ToolCallBlock, { block: patchBlock })));
  assert.doesNotMatch(foldedPatch, /data-chat-diff-layout/);
  const expandedPatch = renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(ToolCallBlock, { block: patchBlock, defaultExpanded: true })));
  assert.match(expandedPatch, /data-chat-diff-layout/);
  assert.match(expandedPatch, /old/);
  assert.match(expandedPatch, /new/);
});
}

// === MessageView.mount.test.mjs ===
{
// A headless Playwright Chromium; skipped where none is installed. No app server or session files are used.
const browser = await chromium.launch().catch(() => null);
test("mounted thinking keeps its full DOM and scroll when the same message becomes deferred", {
  skip: browser ? false : "no Playwright Chromium installed",
}, async (t) => {
  t.after(() => browser.close());
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();

  // Use the installed React DOM renderer, not a simulated hook lifecycle.
  const require = createRequire(import.meta.url);
  const modules = await Promise.all([
    ["react", "react", "react.development.js"],
    ["react-dom", "react-dom", "react-dom.development.js"],
    ["react-dom/client", "react-dom", "react-dom-client.development.js"],
    ["scheduler", "scheduler", "scheduler.development.js"],
  ].map(async ([name, pkg, file]) => `${JSON.stringify(name)}: (module, exports, require) => {
    ${await readFile(join(dirname(require.resolve(`${pkg}/package.json`)), "cjs", file), "utf8")}
  }`));
  await page.addScriptTag({ content: `
    const process = { env: { NODE_ENV: "development" } };
    const modules = { ${modules.join(",")} }, cache = {};
    function require(name) {
      if (!cache[name]) { const module = cache[name] = { exports: {} }; modules[name](module, module.exports, require); }
      return cache[name].exports;
    }
    window.React = require("react");
    window.ReactDOMClient = require("react-dom/client");
  ` });

  const source = await readFile(new URL("./MessageView.tsx", import.meta.url), "utf8");
  const ast = ts.createSourceFile("MessageView.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const names = new Set(["MAX_THINKING_CACHE_ENTRIES", "thinkingContentCache", "loadThinkingContent", "ThinkingText", "ThinkingBlock"]);
  const components = ast.statements.filter((node) => (
    ts.isFunctionDeclaration(node) ? names.has(node.name?.text)
      : ts.isVariableStatement(node) && node.declarationList.declarations.some((declaration) => names.has(declaration.name.getText(ast)))
  )).map((node) => node.getText(ast)).join("\n");
  // message-display imports stripAnsi from ansi: inline both, since a plain script tag cannot import.
  const helpers = await Promise.all(["../lib/ansi.ts", "../lib/message-display.ts"].map((path) => readFile(new URL(path, import.meta.url), "utf8")));
  const code = ts.transpileModule(`${helpers.join("\n")}\n${components}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React },
  }).outputText.replace(/^import .*$/gm, "").replace(/^export /gm, "");
  await page.addScriptTag({ content: `
    const { memo, useState, useRef, useEffect, useMemo } = React;
    const useI18n = () => ({ t: (key) => key });
    const isThinkingExpandedByDefault = () => true, THINKING_EXPANDED_EVENT = "thinking-preference";
    const ThinkingIcon = () => null, StepDuration = () => null, StepCollapseRail = () => null;
    const ReactMarkdown = ({ children }) => children;
    ${code}
    window.ThinkingBlock = ThinkingBlock;
  ` });

  const result = await page.evaluate(async () => {
    window.IS_REACT_ACT_ENVIRONMENT = true;
    const box = document.createElement("div");
    box.style = "height:200px;width:700px;overflow:auto;font:14px/20px sans-serif";
    document.body.append(box);
    const root = ReactDOMClient.createRoot(box);
    const pending = [];
    window.fetch = (url) => new Promise((resolve) => pending.push({ url, resolve }));
    const update = (props) => React.act(() => root.render(React.createElement(ThinkingBlock, {
      key: "inherited-message-key", sessionId: "session", blockIndex: 0, ...props,
    })));
    let full = "Already streamed thinking line.\n".repeat(1500);
    await update({ block: { type: "thinking", thinking: full } });
    full += "Latest streamed suffix.";
    await update({ block: { type: "thinking", thinking: full } });
    const body = box.querySelector(".step-body");
    const height = box.scrollHeight;
    box.scrollTop = 1500;
    const deferred = { type: "thinking", thinking: "Already streamed thinking line.", deferred: true };
    await update({ entryId: "saved-entry", block: deferred });
    const persisted = {
      sameBody: body === box.querySelector(".step-body"),
      fullText: body.textContent === full,
      sameHeight: box.scrollHeight === height,
      scrollTop: box.scrollTop,
      fetches: pending.length,
    };
    await update({ entryId: "saved-entry", block: { ...deferred } });
    const reloaded = body.textContent === full;

    // A real entry change still clears old text and waits for the delayed request.
    await update({ entryId: "other-entry", block: deferred });
    const changed = { text: body.textContent, fetches: pending.length };
    await React.act(async () => {
      pending[0].resolve({ ok: true, json: async () => ({ thinking: "Other entry full thinking." }) });
    });
    const fetched = body.textContent;

    // Neither a new session nor a different block may inherit the cached text.
    await update({ sessionId: "other-session", entryId: "other-entry", block: deferred });
    const sessionChanged = { text: body.textContent, fetches: pending.length };
    await update({ sessionId: "other-session", entryId: "other-entry", blockIndex: 1, block: deferred });
    await React.act(async () => {
      pending[1].resolve({ ok: true, json: async () => ({ thinking: "Stale block zero." }) });
    });
    const blockChanged = { text: body.textContent, fetches: pending.length };
    await React.act(async () => {
      pending[2].resolve({ ok: true, json: async () => ({ thinking: "Block one full thinking." }) });
    });
    const finalText = body.textContent;
    await React.act(() => root.unmount());
    return { persisted, reloaded, changed, fetched, sessionChanged, blockChanged, finalText };
  });
  assert.deepEqual(result.persisted, { sameBody: true, fullText: true, sameHeight: true, scrollTop: 1500, fetches: 0 });
  assert.equal(result.reloaded, true);
  assert.deepEqual(result.changed, { text: "i18n.loadingThinking", fetches: 1 });
  assert.equal(result.fetched, "Other entry full thinking.");
  assert.deepEqual(result.sessionChanged, { text: "i18n.loadingThinking", fetches: 2 });
  assert.deepEqual(result.blockChanged, { text: "i18n.loadingThinking", fetches: 3 });
  assert.equal(result.finalText, "Block one full thinking.");
});
}
