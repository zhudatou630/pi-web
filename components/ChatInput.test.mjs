import assert from "node:assert/strict";
import test from "node:test";
import { jitiJsx } from "../lib/__fixtures__/test-helpers.mjs";
import * as hooks from "../hooks/__fixtures__/react-hook-shim.mjs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const {
  ChatInput, buildSlashCommandLayout, canRecoverNativePaste, composerKeyIntent, focusTextareaEnd, measureComposerTextarea, moveListboxIndex,
  selectPromptImageFiles, scrollTextareaCaretIntoView, ModelErrorBanner, ModelScopeWarningBanner, canClearBuiltinCommandInput, canRestoreUserMessage, canRunBuiltinSlashCommandWhileStreaming,
  compressImageFile, filterSlashCommands, getSlashArgumentTarget, isCurrentSlashArgumentSnapshot, getAnchoredMenuMaxHeight, subscribeMenuMaxHeight, getUserMessageText, getUserMessageDraftImages,
  isExactSlashCommand, modelSupportsImageInput, pastedFiles, prependImageMentions, transcriptPageStep, readPromptImageFile, readPromptImageFiles, replaceLinksWithMarkdown, shouldCompressImageFile,
} = await jitiJsx.import("@/components/ChatInput.tsx");
const { BranchTreeList } = await jitiJsx.import("@/components/BranchNavigator.tsx");
const { ModelSelector } = await jitiJsx.import("@/components/ModelSelector.tsx");

const { clearDraft, getDraft, mergeRestoredSubmissionDraft, mergeRestoredSubmissionText, rekeyDraft, setDraft } = await jitiJsx.import("@/lib/draft-store.ts");
const { I18nProvider } = await jitiJsx.import("@/hooks/useI18n");

const noop = () => {};
const render = (component, props) => renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(component, props)));
const renderInput = (overrides = {}) => render(ChatInput, { onSend: noop, onAbort: noop, isStreaming: false, ...overrides });

test("slash names win over description hits and skills rank by their bare names", () => {
  const commands = [
    { name: "skill:photocopy", source: "skill", description: "Scan a page" },
    { name: "polish", source: "prompt", description: "Improve copy" },
    { name: "skill:copy-text", source: "skill", description: "Clipboard helper" },
    { name: "copy-last", source: "extension", description: "Clipboard helper" },
    { name: "copy", source: "builtin", description: "copy.description" },
  ];
  const t = (key) => key === "copy.description" ? "Clipboard helper" : key;
  const names = (query) => filterSlashCommands(commands, query, t).map((command) => command.name);
  assert.deepEqual(names("copy"), ["copy", "copy-last", "skill:copy-text", "skill:photocopy"]);
  assert.deepEqual(names("copy-text"), ["skill:copy-text"]);
  assert.deepEqual(names("skill:copy"), ["skill:copy-text"]);
  // Typing the prefix toward `/skill:` keeps the skills listed.
  assert.deepEqual(names("ski"), ["skill:copy-text", "skill:photocopy"]);
  assert.deepEqual(names("skill"), ["skill:copy-text", "skill:photocopy"]);
  assert.deepEqual(names("clipboard"), ["copy", "copy-last", "skill:copy-text"]);
  assert.deepEqual(names("improve"), ["polish"]);
  assert.deepEqual(names("missing"), []);
  assert.deepEqual(names(""), ["copy", "copy-last", "polish", "skill:copy-text", "skill:photocopy"]);
  assert.equal(commands[0].name, "skill:photocopy");
});

test("slash argument completion replaces the whole prefix, including prior words, and preserves the suffix", () => {
  const head = "  /déploy.prod  staging --dr";
  const text = head + "y-run\nnext line";
  const target = getSlashArgumentTarget(text, head.length);
  assert.deepEqual(target, { name: "déploy.prod", prefix: " staging --dr", start: "  /déploy.prod ".length, end: head.length });
  assert.equal(text.slice(0, target.start) + "prod --confirm " + text.slice(target.end), "  /déploy.prod prod --confirm y-run\nnext line");
  assert.equal(getSlashArgumentTarget("/mcp ", 5)?.prefix, "");
  assert.equal(getSlashArgumentTarget("/mcp", 4), null);
  assert.equal(getSlashArgumentTarget("/mcp\tlo", 7), null);
  assert.equal(getSlashArgumentTarget("\n/mcp lo", 8), null);
});

test("slash argument replies are stale after an edit, selection, draft switch, IME or abort", () => {
  const controller = new AbortController();
  const snapshot = { value: "/mcp lo", caret: 7, draftKey: "draft-a", signal: controller.signal };
  const textarea = { value: snapshot.value, selectionStart: 7, selectionEnd: 7 };
  const current = (el = textarea, draftKey = snapshot.draftKey, composing = false) =>
    isCurrentSlashArgumentSnapshot(snapshot, el, draftKey, composing);
  assert.equal(current(), true);
  assert.equal(current({ ...textarea, value: "/mcp li" }), false);
  assert.equal(current({ ...textarea, selectionStart: 6, selectionEnd: 6 }), false);
  assert.equal(current({ ...textarea, selectionEnd: 8 }), false);
  assert.equal(current(textarea, "draft-b"), false);
  assert.equal(current(textarea, "draft-a", true), false);
  controller.abort();
  assert.equal(current(), false);
});

test("bare addresses keep native paste, even when the browser normalizes the href", () => {
  const link = (label, href, occurrence = 0) => ({ label, href, occurrence });
  const url = "https://example.com";
  assert.equal(replaceLinksWithMarkdown(url, [link(url, url)]), null);
  assert.equal(replaceLinksWithMarkdown(`See ${url}`, [link(url, `${url}/`)]), null);
  assert.equal(replaceLinksWithMarkdown("me@example.com", [link("me@example.com", "mailto:me@example.com")]), null);
  assert.equal(
    replaceLinksWithMarkdown(`${url} [docs] ${url}`, [
      link(url, `${url}/`), link("[docs]", `${url}/a_(b)`), link(url, `${url}/other`, 1),
    ]),
    `${url} [\\[docs\\]](${url}/a_\\(b\\)) [${url}](${url}/other)`,
  );
});

test("text drops stay native; files from the fallback list and folders are intercepted", async (t) => {
  const { useDragDrop } = await jitiJsx.import("@/hooks/useDragDrop.ts");
  for (const name of ["useState", "useRef", "useCallback"]) t.mock.method(React, name, hooks[name]);
  const drops = [];
  const view = hooks.renderHook(() => useDragDrop((items) => drops.push(items)));
  const preventDefault = t.mock.fn();
  const text = { kind: "string", type: "text/plain" };
  const file = new File(["hello"], "hello.txt");
  const entry = { isDirectory: true };
  const folder = { kind: "file", webkitGetAsEntry: () => entry };
  view.result.handleDragEnter({ dataTransfer: { items: [folder] }, preventDefault: noop });
  view.flush();
  assert.equal(view.result.isDragOver, true);
  view.result.handleDrop({ dataTransfer: { items: [text], files: [] }, preventDefault });
  view.flush();
  assert.equal(view.result.isDragOver, false);
  assert.equal(preventDefault.mock.callCount(), 0);
  view.result.handleDrop({ dataTransfer: { items: [text], files: [file] }, preventDefault });
  view.result.handleDrop({ dataTransfer: { items: [folder], files: [] }, preventDefault });
  assert.equal(preventDefault.mock.callCount(), 2);
  assert.deepEqual(drops, [[{ kind: "file", file }], [{ kind: "folder", entry }]]);
});

test("preserves pasted HTML links as Markdown without changing plain text layout", () => {
  const link = (label, href, occurrence = 0) => ({ label, href, occurrence });

  assert.equal(
    replaceLinksWithMarkdown(
      "Jobs:\nEngineer\nEngineer\nDone",
      [link("Engineer", "https://example.com/1"), link("Engineer", "https://example.com/2", 1)],
    ),
    "Jobs:\n[Engineer](https://example.com/1)\n[Engineer](https://example.com/2)\nDone",
  );
  assert.equal(
    replaceLinksWithMarkdown("Read [this]", [link("[this]", "https://example.com/a_(b)")]),
    "Read [\\[this\\]](https://example.com/a_\\(b\\))",
  );
  assert.equal(
    replaceLinksWithMarkdown("Engineer and Engineer", [link("Engineer", "https://example.com/job", 1)]),
    "Engineer and [Engineer](https://example.com/job)",
  );
  assert.equal(replaceLinksWithMarkdown("plain text", [link("missing", "https://example.com")]), null);
});

test("programmatic caret-at-end edits reveal overflowing text without moving mid-text selections", () => {
  for (const [start, end, expected] of [[10, 10, 600], [3, 3, 40], [3, 10, 40]]) {
    const ta = { value: "many\nlines", selectionStart: start, selectionEnd: end, scrollTop: 40, scrollHeight: 600 };
    scrollTextareaCaretIntoView(ta);
    assert.equal(ta.scrollTop, expected);
  }
});

test("prepends quoted image paths to outgoing messages", () => {
  assert.equal(
    prependImageMentions("make the light warmer", [".pi/generated-images/old image.jpg"]),
    '".pi/generated-images/old image.jpg" make the light warmer',
  );
  assert.equal(prependImageMentions("", [".pi/generated-images/old.jpg"]), ".pi/generated-images/old.jpg");
});

test("renders multiple attached skills from a saved draft as removable chips", () => {
  const draftKey = "test:multi-skill-chips";
  try {
    setDraft(draftKey, { value: "/skill:tushare /skill:officecli 生成估值表", images: [] });
    const html = renderInput({ draftKey });
    assert.match(html, /class="skill-chip-strip"/);
    assert.match(html, /\/skill:tushare/);
    assert.match(html, /\/skill:officecli/);
    assert.match(html, /生成估值表/);
  } finally { clearDraft(draftKey); }
});

test("a running ! draft offers Send without a misleading steering menu", () => {
  const draftKey = "test:bash-busy";
  try {
    setDraft(draftKey, { value: "!pwd", images: [] });
    const html = renderInput({ draftKey, isStreaming: true, onSteer() {}, onFollowUp() {} });
    assert.match(html, /class="composer-send" aria-label="Send"/);
    assert.doesNotMatch(html, /aria-haspopup="menu" aria-expanded="false"/);
  } finally { clearDraft(draftKey); }
});

test("keeps the main composer compact in idle and streaming states", () => {
  for (const isStreaming of [false, true]) {
    const html = renderInput({ onSteer() {}, onFollowUp() {}, isStreaming });
    assert.match(html, /<textarea[^>]*rows="1"[^>]*min-height:24px;max-height:200px/);
    assert.match(html, /class="chat-input-composer"[\s\S]*class="chat-input-dock"/);
    assert.equal((html.match(/class="composer-send[" ]/g) ?? []).length, 1);
    assert.match(html, new RegExp(`class="composer-send${isStreaming ? " is-stop" : ""}" aria-label="${isStreaming ? "Stop" : "Send"}"`));
    if (isStreaming) {
      assert.doesNotMatch(html, /chat-input-actions is-queueing/);
      assert.match(html, /chat-input-queue-action/);
    } else {
      assert.doesNotMatch(html, /chat-input-queue-action/);
    }
  }

  const draftKey = "test:composer-streaming-intervene";
  try {
    setDraft(draftKey, { value: "wait", images: [] });
    const html = renderInput({ onSteer() {}, onFollowUp() {}, isStreaming: true, draftKey });
    // A live run with a draft: quiet Stop and Follow-up, and the filled slot steers like Enter.
    assert.match(html, /class="chat-input-field-row"><textarea[\s\S]*?<\/textarea><div class="chat-input-actions is-queueing">/);
    assert.match(html, /class="composer-btn is-icon chat-input-queue-action" aria-label="Stop"/);
    // Steer and follow-up share one Send button: a click opens the choice, no extra icons or segment.
    assert.doesNotMatch(html, /aria-label="Follow-up"/);
    assert.match(html, /class="composer-send" aria-label="Send"[^>]*aria-haspopup="menu" aria-expanded="false"[^>]*><svg[^>]*><path d="M14 4h6v10H4"/);
    assert.doesNotMatch(html, /composer-btn-label/);
    assert.doesNotMatch(html, /--danger/);

    // Busy without a queue (bash / direct image run): the verb stays Stop so the draft survives.
    const busy = renderInput({ isStreaming: true, draftKey });
    assert.doesNotMatch(busy, /chat-input-actions is-queueing/);
    assert.match(busy, /class="composer-send is-stop" aria-label="Stop"/);
  } finally {
    clearDraft(draftKey);
  }
});

test("shows context as a bare square ring that gains its percentage and color past 70% (readings in the tooltip)", () => {
  const render = (percent, tokens) => renderInput({ contextUsage: { percent, contextWindow: 872000, tokens }, cacheHitRate: 98, onOpenSessionStats() {} });
  const low = render(17, 150000).match(/<button[^>]*data-top-panel-trigger="session"[\s\S]*?<\/button>/)?.[0];
  assert.ok(low);
  assert.match(low, /class="composer-btn chat-input-context"/);
  const filled = (percent) => render(percent, percent * 8720).match(/pathLength="100" stroke-dasharray="([\d.]+) 100"/)?.[1];
  assert.deepEqual([0, 0.4, 17, 72, 100, 130].map(filled), ["0", "0.4", "17", "72", "100", "100"]);
  // At rest only the ring: no tokens, cache, timing or cost in the dock (docs/ui.md, Composer).
  assert.doesNotMatch(low, /<span>|<ellipse|chat-input-context-cache/);
  assert.match(low, /title="Context usage: 150k \/ 872k \(17\.0%\)[^"]*Avg cache hit rate: 98\.0%"/);
  const withCost = renderInput({
    contextUsage: { percent: 17, contextWindow: 872000, tokens: 150000 },
    cacheHitRate: 98,
    sessionCost: 0.49,
    onOpenSessionStats() {},
  }).match(/<button[^>]*data-top-panel-trigger="session"[\s\S]*?<\/button>/)?.[0];
  assert.doesNotMatch(withCost, /\$0\.49<\/span>/);
  assert.match(withCost, /Cost: \$0\.49/);
  assert.match(low, /aria-controls="workspace-top-panel"/);
  assert.doesNotMatch(low, /Compact context/);

  assert.match(render(72, 628000), /class="composer-btn chat-input-context is-warning"[\s\S]*?<span>72%<\/span>/);
  assert.match(render(90, 785000), /class="composer-btn chat-input-context is-high"/);
});

test("groups model and effort on the dock and folds rare controls", () => {
  const html = renderInput({
    modelThinking: { levels: () => ["low", "medium", "high"], levelFor: () => "high", onChange() {} },
    onToolPresetChange() {},
    onModelChange() {},
    model: { provider: "openai", modelId: "gpt-test" },
    modelList: [{ provider: "openai", id: "gpt-test", name: "GPT Test" }],
    contextUsage: { percent: 72, contextWindow: 500000, tokens: 360000 },
    onCompact() {},
  });
  const attach = html.indexOf('aria-label="Attach files"');
  const model = html.indexOf(">GPT Test<");
  const effort = html.indexOf('class="model-selector-trigger-level">High<');
  const context = html.indexOf("360k / 500k");
  const more = html.indexOf("More controls");
  const send = html.indexOf('aria-label="Send"');
  assert.ok(send >= 0 && attach > send && model > attach && effort > model && context > effort && more > context);
  assert.doesNotMatch(html, />default<|>chat-only<|>Compact context/);
  assert.match(html, /class="chat-input-composer"[\s\S]*class="chat-input-dock"/);
});

test("effort rides on the model trigger and stays available while streaming", () => {
  const render = (levels) => renderInput({
    isStreaming: true,
    onModelChange() {},
    model: { provider: "openai", modelId: "gpt-test" },
    modelList: [{ provider: "openai", id: "gpt-test", name: "GPT Test" }],
    modelThinking: { levels: () => levels, levelFor: () => "high", onChange() {} },
    onToolPresetChange() {},
    onCompact() {},
  });
  const html = render(["low", "high"]);
  assert.match(html, /<button[^>]*role="combobox"(?![^>]*disabled)[^>]*>[\s\S]*?>GPT Test<\/span><span class="model-selector-trigger-level">High<\/span>/, "the toolbar uses the same display label as the menu");
  assert.doesNotMatch(render(["off"]), /model-selector-trigger-level/, "a model without effort levels shows its name only");
  assert.doesNotMatch(html, /Change tool preset/);
  assert.doesNotMatch(html, /Compact context/);
});

test("keeps Send the same bare glyph for empty, text, and image drafts", () => {
  const draftKey = "test:composer-send-appearance";
  try {
    for (const draft of [
      { value: "", images: [] },
      { value: "Hello", images: [] },
      { value: "", images: [{ data: "aW1hZ2U=", mimeType: "image/png" }] },
    ]) {
      clearDraft(draftKey);
      setDraft(draftKey, draft);
      const html = renderInput({ draftKey });
      const send = html.match(/<button[^>]*aria-label="Send"[\s\S]*?<\/button>/)?.[0];
      assert.ok(send);
      const empty = !draft.value && draft.images.length === 0;
      assert.equal(send.includes('disabled=""'), empty);
      assert.match(send, /class="composer-send"/);
      assert.match(send, /<svg width="13" height="13" viewBox="0 0 24 24"[^>]*stroke-width="2"/);
      assert.doesNotMatch(send, /composer-btn-label/);
      assert.match(html, /class="chat-input-composer"[\s\S]*class="chat-input-dock"/);
      const attach = html.match(/<button[^>]*aria-label="Attach files"[\s\S]*?<\/button>/)?.[0];
      assert.match(attach ?? "", /<svg width="13" height="13"[^>]*stroke-width="2"/);
    }
  } finally {
    clearDraft(draftKey);
  }
});

test("integrates image generation into the image button menu instead of a standalone toolbar button", () => {
  const withoutGen = renderInput();
  assert.match(withoutGen, /aria-label="Attach files"/);
  assert.doesNotMatch(withoutGen, /aria-label="Attach files \/ Generate image"/);
  assert.doesNotMatch(withoutGen, /aria-haspopup="menu"/);

  const withGen = renderInput({ onOpenImageGeneration() {} });
  assert.match(withGen, /aria-label="Attach files \/ Generate image"/);
  assert.match(withGen, /aria-haspopup="menu"/);
  assert.doesNotMatch(withGen, /<button[^>]*aria-label="Generate image"[^>]*class="inline-flex h-7 w-7/);
});

test("keeps queued subagent sessions inspectable without accepting input", () => {
  const html = renderInput({ disabled: true });

  assert.match(html, /<textarea[^>]*disabled=""[^>]*placeholder="Queued"/);
  assert.match(html, /<button[^>]*aria-label="Send"[^>]*disabled=""/);
});

test("hints composer syntax only in the main input; a streaming run hints that Enter interjects", () => {
  for (const compact of [false, true]) {
    for (const isStreaming of [false, true]) {
      const html = renderInput({ onSteer() {}, onFollowUp() {}, compact, isStreaming });
      const textarea = html.match(/<textarea\b[^>]*>/)?.[0];
      assert.ok(textarea);
      // The side chat asks a question; the @ / ! syntax hint belongs to the main input.
      if (compact) assert.match(textarea, /placeholder="Ask about the selection…"/);
      else if (isStreaming) assert.match(textarea, /placeholder="Running: what you send joins this turn"/);
      else assert.match(textarea, /placeholder="@ for files\u2009·\u2009\/ for commands and skills\u2009·\u2009! for shell"/);
      assert.match(textarea, /aria-label="[^"]+"/);
    }
  }
});

test("names both delivery shortcuts on the run-time send button", () => {
  const draftKey = "test:follow-up-tooltip";
  try {
    setDraft(draftKey, { value: "queue next", images: [] });
    const html = renderInput({ onSteer() {}, onFollowUp() {}, isStreaming: true, draftKey });

    assert.match(html, /aria-label="Send" title="Choose how to send \(Enter: steer · Alt\+Enter: follow-up\)" aria-keyshortcuts="Enter"/);

    // With only one delivery available, a click sends directly: no menu.
    const single = renderInput({ onSteer() {}, isStreaming: true, draftKey });
    assert.match(single, /class="composer-send" aria-label="Steer" title="Deliver after the current step, without stopping the run \(Enter\)"/);
    assert.doesNotMatch(single, /aria-haspopup="menu" aria-expanded/);
  } finally {
    clearDraft(draftKey);
  }
});

test("an unanswered extension question keeps the draft and disables Send, never Stop", (t) => {
  const draftKey = "test:question-waiting";
  setDraft(draftKey, { value: "my answer", images: [] });
  t.after(() => clearDraft(draftKey));
  const button = (html, label) => html.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`))[0];
  const run = { onSteer() {}, onFollowUp() {}, isStreaming: true, questionWaiting: true };
  for (const props of [run, { ...run, onFollowUp: undefined }, { questionWaiting: true }]) {
    const html = renderInput({ draftKey, ...props });
    assert.match(html, />my answer<\/textarea>/);
    const send = button(html, props.onSteer && !props.onFollowUp ? "Steer" : "Send");
    assert.match(send, /title="Answer the question above first"/);
    assert.match(send, /disabled=""/);
    if (props.isStreaming) assert.doesNotMatch(button(html, "Stop"), /disabled|inert/);
  }
  // Without a draft the slot is Stop as usual; a custom() panel alone holds nothing.
  assert.doesNotMatch(button(renderInput(run), "Stop"), /disabled/);
  assert.doesNotMatch(button(renderInput({ ...run, draftKey, questionWaiting: false, extensionUiWaiting: true }), "Send"), /disabled/);
});

test("renders the upstream model error", () => {
  const html = render(ModelErrorBanner, { error: "Invalid models.json schema:\nproviders.custom.models.0.id must not be empty" });

  assert.match(html, /role="alert"/);
  assert.match(html, /Model error/);
  assert.match(html, /providers\.custom\.models\.0\.id must not be empty/);
});

test("does not render an empty model error", () => {
  assert.equal(
    render(ModelErrorBanner, { error: null }),
    "",
  );
});

test("renders enabledModels scope warnings", () => {
  const html = render(ModelScopeWarningBanner, { warnings: ['No models match pattern "ghost-gateway/*"'] });

  assert.match(html, /Model scope warning/);
  assert.match(html, /ghost-gateway/);
  assert.equal(
    render(ModelScopeWarningBanner, { warnings: [] }),
    "",
  );
});

test("keeps the model selector visible when a model error leaves no options", () => {
  const html = renderInput({ onModelChange() {}, modelError: "Invalid models.json schema", modelList: [], modelNames: {} });

  assert.match(html, />No models</);
  assert.match(html, /title="No available models"/);
});

test("renders the read-only tool preset as the active selection", () => {
  const html = renderInput({ onToolPresetChange() {}, toolPreset: "read-only" });

  assert.match(html, /title="Change tool preset: Read only"/);
  assert.match(html, />read-only<\/span>/);
});

test("renders the empty tool preset as chat-only in the toolbar", () => {
  const html = renderInput({ onToolPresetChange() {}, toolPreset: "none" });

  assert.match(html, /title="Change tool preset: Chat only"/);
  assert.match(html, />chat-only<\/span>/);
});

test("renders the compact composer with the standard Send button and no session controls", () => {
  const html = renderInput({ compact: true });

  assert.match(html, /<textarea/);
  assert.match(html, /aria-label="Send"/);
  assert.match(html, /class="composer-send" aria-label="Send"/);
  assert.equal((html.match(/<button\b/g) ?? []).length, 1);
  assert.doesNotMatch(html, /type="file"|Attach files|Change tool preset/);
});

test("shows and locks the optimistic model while a switch is pending", () => {
  const html = renderInput({
    onModelChange() {},
    model: { provider: "deepseek", modelId: "deepseek-v4-flash" },
    modelList: [{ provider: "deepseek", id: "deepseek-v4-flash", name: "DeepSeek V4 Flash" }],
    modelSwitching: true,
  });

  assert.match(html, /title="Switching model"/);
  assert.match(html, /aria-busy="true"/);
  assert.match(html, /disabled=""/);
  assert.match(html, />DeepSeek V4 Flash</);
  assert.match(html, /class="spinner"/);
});

test("renders the toolbar model as a plain dock button without a chip icon", () => {
  const html = render(ModelSelector, {
    options: [{ provider: "openai", modelId: "gpt-test", name: "GPT Test" }],
    value: { provider: "openai", modelId: "gpt-test" },
    onChange() {},
  });
  assert.match(html, /class="composer-btn model-selector-trigger"/);
  assert.match(html, />GPT Test<\/span><\/button>/);
  assert.doesNotMatch(html, /<rect x="4" y="4" width="16" height="16"/);
});

test("renders the shared field model selector as a disabled gray control", () => {
  const html = render(ModelSelector, {
    options: [{ provider: "openai", modelId: "gpt-5.6-sol", name: "GPT-5.6 Sol" }],
    value: null,
    onChange() {},
    onClear() {},
    emptyLabel: "Parent default",
    ariaLabel: "Model override",
    disabled: true,
    variant: "field",
  });

  assert.match(html, /aria-label="Model override"/);
  // The field is Select's trigger (70a71b107): its gray disabled look comes from `.select-trigger:disabled`.
  assert.match(html, /<button[^>]*disabled=""[^>]*class="select-trigger"|<button[^>]*class="select-trigger"[^>]*disabled=""/);
  assert.match(html, /class="select-trigger-label">Parent default</);
  assert.match(html, /class="select-trigger-chevron"/);
});

test("caps an anchored menu to the visible space on the side it opens", (t) => {
  assert.equal(getAnchoredMenuMaxHeight(343, 36), 299);
  assert.equal(getAnchoredMenuMaxHeight(40, 36), 0);

  const original = globalThis.window;
  t.after(() => { globalThis.window = original; });
  globalThis.window = {
    innerHeight: 722, addEventListener() {}, removeEventListener() {},
    getComputedStyle: () => ({ overflowY: "hidden" }),
  };
  const parent = { parentElement: null, clientTop: 0, clientHeight: 660, getBoundingClientRect: () => ({ top: 40 }) };
  const menu = { parentElement: parent, getBoundingClientRect: () => ({ top: 418, bottom: 500 }) };
  const heights = [];
  subscribeMenuMaxHeight(menu, (height) => heights.push(height), "below")();
  subscribeMenuMaxHeight(menu, (height) => heights.push(height), "above")();
  assert.deepEqual(heights, [274, 452]); // the clipping parent ends at 700, before the viewport
});

test("failed and aborted image reads leave successful attachments in input order", async (t) => {
  const readers = [];
  const original = globalThis.FileReader;
  t.after(() => { globalThis.FileReader = original; });
  globalThis.FileReader = class { readAsDataURL() { readers.push(this); } };
  const files = ["a.png", "b.png", "c.png", "d.png"].map((name) => new File([name], name, { type: "image/png" }));
  const batch = readPromptImageFiles(files);
  readers[3].result = "data:image/png;base64,ZA==";
  readers[3].onload();
  readers[2].onabort();
  readers[1].onerror();
  readers[0].result = "data:image/png;base64,YQ==";
  readers[0].onload();
  assert.deepEqual(await batch, {
    images: [
      { file: files[0], image: { data: "YQ==", mimeType: "image/png" } },
      { file: files[3], image: { data: "ZA==", mimeType: "image/png" } },
    ],
    failed: ["b.png", "c.png"],
  });
});

test("prompt attachments preserve original bytes unless they reach pi's encoded-byte ceiling", async () => {
  const originals = {
    FileReader: globalThis.FileReader,
    createImageBitmap: globalThis.createImageBitmap,
    document: globalThis.document,
  };
  let readerData;
  let bitmapCalls = 0;
  let closed = 0;
  const canvas = {
    getContext: () => ({ fillRect() {}, drawImage() {} }),
    toDataURL: () => "data:image/jpeg;base64,COMPRESSED",
  };
  globalThis.FileReader = class {
    readAsDataURL() {
      this.result = `data:image/png;base64,${readerData}`;
      this.onload();
    }
  };
  globalThis.createImageBitmap = async () => {
    bitmapCalls++;
    return { width: 6000, height: 3000, close() { closed++; } };
  };
  globalThis.document = { createElement: () => canvas };

  try {
    // Large screenshots keep their bytes, dimensions, alpha and real MIME type, even with a wrong extension.
    for (const [head, type] of [
      ["iVBORw0KGgoAAAANSUhEUg==", "image/png"],
      ["/9j/4AAQSkZJRg==", "image/jpeg"],
      ["UklGRiQAAABXRUJQVlA4", "image/webp"],
      ["R0lGODlh", "image/gif"],
    ]) {
      readerData = head + "A".repeat(4 * 1024 * 1024 - head.length);
      assert.deepEqual(await readPromptImageFile({ size: 3 * 1024 * 1024, type: "image/unknown" }), {
        data: readerData, mimeType: type,
      });
    }
    readerData = "A".repeat(4.5 * 1024 * 1024 - 4);
    assert.equal((await readPromptImageFile({ size: readerData.length * 3 / 4, type: "image/png" })).data, readerData);
    assert.equal(bitmapCalls, 0);

    // Queueing and autoResize:false bypass pi's resizer, so keep a fallback at its byte ceiling, including GIFs.
    for (const [size, type] of [[4.5 * 1024 * 1024 * 3 / 4, "image/png"], [10 * 1024 * 1024, "image/gif"]]) {
      readerData = "A".repeat(Math.ceil(size / 3) * 4);
      assert.deepEqual(await readPromptImageFile({ size, type }), { data: "COMPRESSED", mimeType: "image/jpeg" });
    }
    assert.equal(bitmapCalls, 2);
    assert.equal(closed, 2);
    assert.equal(canvas.width, 2000);
    assert.equal(canvas.height, 1000);
  } finally {
    Object.assign(globalThis, originals);
  }
});

test("image-generation references still compress over 1 MiB, preserving small images and GIFs", async () => {
  assert.equal(shouldCompressImageFile({ size: 1024 * 1024, type: "image/png" }), false);
  assert.equal(shouldCompressImageFile({ size: 1024 * 1024 + 1, type: "image/png" }), true);
  assert.equal(shouldCompressImageFile({ size: 2 * 1024 * 1024, type: "image/gif" }), false);

  const originals = {
    FileReader: globalThis.FileReader,
    createImageBitmap: globalThis.createImageBitmap,
    document: globalThis.document,
  };
  let bitmapCalls = 0;
  let closed = false;
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ fillStyle: "", fillRect() {}, drawImage() {} }),
    toDataURL: () => "data:image/jpeg;base64,COMPRESSED",
  };

  let readerData = "ORIGINAL";
  globalThis.FileReader = class {
    readAsDataURL() {
      this.result = `data:image/png;base64,${readerData}`;
      this.onload();
    }
  };
  globalThis.createImageBitmap = async () => {
    bitmapCalls += 1;
    return { width: 2048, height: 1024, close() { closed = true; } };
  };
  globalThis.document = { createElement: () => canvas };

  try {
    assert.deepEqual(await compressImageFile({ size: 1024, type: "image/png" }), {
      data: "ORIGINAL",
      mimeType: "image/png",
    });
    assert.deepEqual(await compressImageFile({ size: 2 * 1024 * 1024, type: "image/png" }), {
      data: "COMPRESSED",
      mimeType: "image/jpeg",
    });
    assert.equal(bitmapCalls, 1);
    // A PNG saved as .jpg must be sent with its real type.
    readerData = "iVBORw0KGgoAAAANSUhEUg==";
    assert.equal((await compressImageFile({ size: 1024, type: "image/jpeg" })).mimeType, "image/png");
    readerData = "/9j/4AAQSkZJRg==";
    assert.equal((await compressImageFile({ size: 1024, type: "image/png" })).mimeType, "image/jpeg");
    readerData = "UklGRiQAAABXRUJQVlA4";
    assert.equal((await compressImageFile({ size: 1024, type: "image/png" })).mimeType, "image/webp");
    assert.equal(canvas.width, 2000);
    assert.equal(canvas.height, 1000);
    assert.equal(closed, true);
  } finally {
    globalThis.FileReader = originals.FileReader;
    globalThis.createImageBitmap = originals.createImageBitmap;
    globalThis.document = originals.document;
  }
});

test("recognizes exact slash commands for one-Enter submission", () => {
  const builtin = { name: "copy", description: "", source: "builtin" };
  assert.equal(isExactSlashCommand("/copy", builtin), true);
  assert.equal(isExactSlashCommand("  /copy  ", builtin), true);
  assert.equal(isExactSlashCommand("/co", builtin), false);
  assert.equal(isExactSlashCommand("/copy extra", builtin), false);
  assert.equal(isExactSlashCommand("/copy", { ...builtin, source: "extension" }), false);
});

test("clears a completed built-in only while its submitted input is unchanged", () => {
  assert.equal(canClearBuiltinCommandInput("/copy", 0, "/copy"), true);
  assert.equal(canClearBuiltinCommandInput("new follow-up", 0, "/copy"), false);
  assert.equal(canClearBuiltinCommandInput("/copy", 1, "/copy"), false);
});

test("keeps only read-only built-ins available while a run is active", () => {
  assert.equal(canRunBuiltinSlashCommandWhileStreaming("/copy"), true);
  assert.equal(canRunBuiltinSlashCommandWhileStreaming("/session"), true);
  assert.equal(canRunBuiltinSlashCommandWhileStreaming("/compact"), false);
  assert.equal(canRunBuiltinSlashCommandWhileStreaming("/reload"), false);
});

test("restores text and base64 images when editing a user message", async () => {
  const message = {
    role: "user",
    content: [
      { type: "text", text: "Review this image @src/example.ts " },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" } },
    ],
  };

  assert.equal(getUserMessageText(message), "Review this image @src/example.ts ");
  assert.deepEqual(await getUserMessageDraftImages(message), [
    { data: "AQID", mimeType: "image/png" },
  ]);
});

test("restores legacy flat image entries when editing a user message", async () => {
  const message = {
    role: "user",
    content: [
      { type: "image", data: "AQID", mimeType: "image/jpeg" },
    ],
  };

  assert.deepEqual(await getUserMessageDraftImages(message), [
    { data: "AQID", mimeType: "image/jpeg" },
  ]);
});

test("restores deferred URL images when editing a user message", async () => {
  const originalFetch = globalThis.fetch;
  const originalFileReader = globalThis.FileReader;
  globalThis.FileReader = class {
    async readAsDataURL(blob) {
      this.result = `data:${blob.type};base64,${Buffer.from(await blob.arrayBuffer()).toString("base64")}`;
      this.onload();
    }
  };
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "/api/sessions/s/entries/u1/tool-result-image?blockIndex=0");
    assert.deepEqual(init, { mode: "same-origin", redirect: "error" });
    return new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "image/png" } });
  };
  try {
    const message = {
      role: "user",
      content: [{ type: "image", source: { type: "url", media_type: "image/png", url: "/api/sessions/s/entries/u1/tool-result-image?blockIndex=0" } }],
    };
    assert.deepEqual(await getUserMessageDraftImages(message), [{ data: "AQID", mimeType: "image/png" }]);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.FileReader = originalFileReader;
  }
});

test("does not restore a historical message over a pending image attachment", () => {
  assert.equal(canRestoreUserMessage("", 0, 0), true);
  assert.equal(canRestoreUserMessage("", 1, 0), false);
  assert.equal(canRestoreUserMessage("", 0, 1), false);
  assert.equal(canRestoreUserMessage("draft", 0, 0), false);
});

test("restores a cleared submission using the queued React state", () => {
  let value = "failed submission";
  const updates = [
    () => "",
    (current) => mergeRestoredSubmissionText("failed submission", current),
  ];

  for (const update of updates) value = update(value);

  assert.equal(value, "failed submission");
  assert.equal(
    mergeRestoredSubmissionText("failed submission", "new draft"),
    "failed submission\n\nnew draft",
  );
  assert.equal(
    mergeRestoredSubmissionText("failed submission", "failed submission"),
    "failed submission\n\nfailed submission",
  );
});

test("keeps a failed first submission recoverable across a composer remount", () => {
  const image = { data: "AQID", mimeType: "image/png" };
  const restored = mergeRestoredSubmissionDraft(
    "failed submission",
    [image],
    "",
    [],
  );

  assert.deepEqual(restored, {
    value: "failed submission",
    images: [image],
  });
  assert.deepEqual(
    mergeRestoredSubmissionDraft("failed submission", [image], "new draft", []),
    {
      value: "failed submission\n\nnew draft",
      images: [image],
    },
  );
});

test("preserves duplicate image attachments when restoring a submission", () => {
  const image = { data: "AQID", mimeType: "image/png" };
  const restored = mergeRestoredSubmissionDraft("", [image, image], "", [image]);

  assert.deepEqual(restored.images, [image, image, image]);
});

test("keeps restored images above the per-message send limit", () => {
  const submitted = Array.from({ length: 8 }, (_, index) => ({
    data: `AQID${index}`,
    mimeType: "image/png",
  }));
  const current = Array.from({ length: 5 }, (_, index) => ({
    data: `BAUG${index}`,
    mimeType: "image/png",
  }));
  const restored = mergeRestoredSubmissionDraft("queued", submitted, "draft", current);
  assert.equal(restored.images.length, 13);
  assert.equal(restored.images[0].data, submitted[0].data);
  assert.equal(restored.images[12].data, current[4].data);
});

test("moves a provisional new-session draft to the real session key", () => {
  const provisionalKey = "new:/tmp/rekey-test";
  const sessionKey = "session-rekey-test";
  clearDraft(provisionalKey);
  clearDraft(sessionKey);
  setDraft(provisionalKey, { value: "queued while preflight ran", images: [] });

  assert.deepEqual(rekeyDraft(provisionalKey, sessionKey), {
    value: "queued while preflight ran",
    images: [],
  });
  assert.equal(getDraft(provisionalKey), null);
  assert.deepEqual(getDraft(sessionKey), {
    value: "queued while preflight ran",
    images: [],
  });

  clearDraft(sessionKey);
});

test("rekey keeps a synchronously restored draft when React state is still empty", () => {
  const provisionalKey = "new:/tmp/rekey-race";
  const sessionKey = "session-rekey-race";
  clearDraft(provisionalKey);
  clearDraft(sessionKey);
  setDraft(provisionalKey, { value: "restored before state flush", images: [] });

  assert.deepEqual(
    rekeyDraft(provisionalKey, sessionKey, { value: "", images: [] }),
    { value: "restored before state flush", images: [] },
  );
  assert.equal(getDraft(provisionalKey), null);
  assert.deepEqual(getDraft(sessionKey), {
    value: "restored before state flush",
    images: [],
  });

  clearDraft(sessionKey);
});

test("renders compact errors above the input as a wrapping alert", () => {
  const error = "Compaction failed: OpenAI API error (403): <html>request forbidden</html>";
  const html = renderInput({ onCompact() {}, compactError: error });

  assert.match(html, /role="alert"/);
  assert.match(html, /Compaction failed: OpenAI API error/);
  assert.match(html, /&lt;html&gt;request forbidden&lt;\/html&gt;/);
  assert.match(html, /white-space:pre-wrap/);
  assert.ok(html.indexOf('role="alert"') < html.indexOf("<textarea"));
});

test("a compact error can be dismissed when the composer is given a handler", () => {
  const render = (props) => renderInput({ onCompact() {}, compactError: "Nothing to compact (session too small)", ...props });

  assert.match(render({ onDismissCompactError() {} }), /aria-label="Dismiss compaction error"/);
  assert.doesNotMatch(render({}), /Dismiss compaction error/);
});

test("modelSupportsImageInput warns only when modality info is known and lacks image", () => {
  const modelList = [
    { id: "text-only", name: "Text Only", provider: "ollama", input: ["text"] },
    { id: "vision", name: "Vision", provider: "anthropic", input: ["text", "image"] },
    { id: "unknown", name: "Unknown", provider: "custom", input: undefined },
  ];

  assert.equal(modelSupportsImageInput({ provider: "ollama", modelId: "text-only" }, modelList), false);
  assert.equal(modelSupportsImageInput({ provider: "anthropic", modelId: "vision" }, modelList), true);
  // Unknown modality info never blocks the user.
  assert.equal(modelSupportsImageInput({ provider: "custom", modelId: "unknown" }, modelList), true);
  // Model missing from the list is treated as unknown.
  assert.equal(modelSupportsImageInput({ provider: "x", modelId: "missing" }, modelList), true);
  assert.equal(modelSupportsImageInput(null, modelList), true);
  assert.equal(modelSupportsImageInput({ provider: "ollama", modelId: "text-only" }, undefined), true);
});

test("renders image warnings for known text-only defaults without an explicit model selection", () => {
  const draftKey = "new:/tmp/image-warning-default";
  const modelList = [
    { id: "text-only", name: "Text Only", provider: "custom", input: ["text"] },
    { id: "vision", name: "Vision", provider: "custom", input: ["text", "image"] },
    { id: "unknown", name: "Unknown", provider: "custom" },
  ];
  setDraft(draftKey, {
    value: "Describe this image",
    images: [{ data: "aW1hZ2U=", mimeType: "image/png" }],
  });

  try {
    for (const [modelId, warningExpected] of [["text-only", true], ["vision", false], ["unknown", false], [null, false]]) {
      const html = renderInput({ isAutoModelSelection: true, model: modelId ? { provider: "custom", modelId } : null, modelList, draftKey });

      assert.match(html, /<img/);
      assert.equal(html.includes("Images may not be sent"), warningExpected, `default model: ${modelId}`);
      if (warningExpected) {
        assert.match(html, /The selected model \(Text Only\) does not support image input/);
        assert.match(html, /aria-label="Close"/);
        assert.doesNotMatch(html, /aria-label="Dismiss"/);
        assert.ok(html.indexOf('role="alert"') < html.indexOf("<textarea"));
      }
    }
  } finally {
    clearDraft(draftKey);
  }
});

test("keeps over-limit restored images in the composer and blocks send", () => {
  const draftKey = "new:/tmp/too-many-restored-images";
  const images = Array.from({ length: 11 }, (_, index) => ({
    data: Buffer.from(`img${index}`).toString("base64"),
    mimeType: "image/png",
  }));
  setDraft(draftKey, { value: "recalled queue", images });

  try {
    const html = renderInput({ draftKey });

    assert.equal((html.match(/<img/g) ?? []).length, 11);
    assert.match(html, /Too many images to send/);
    assert.match(html, /This draft has 11 images/);
    assert.match(html, /disabled=""/);
    assert.ok(html.indexOf("Too many images to send") < html.indexOf("<textarea"));
  } finally {
    clearDraft(draftKey);
  }
});

test("manual compaction leaves the composer editable, labels parked rows and exposes Stop", () => {
  const html = renderInput({
    isCompacting: true,
    onAbortCompaction() {},
    queuedMessages: { steering: [], followUp: ["parked"] },
    onRecallQueue() {},
    contextUsage: { tokens: 1000, contextWindow: 10000, percent: 10 },
  });
  assert.doesNotMatch(html, /<fieldset[^>]*disabled/);
  assert.doesNotMatch(html, /<textarea[^>]*disabled/);
  assert.match(html, /Messages will queue until compaction finishes/);
  // No extra status UI: the composer only says where new messages go.
  assert.doesNotMatch(html, /chat-input-feedback|live-pulse-beacon|compacting</);
  assert.match(html, /aria-label="Recall to input"/);
});

test("keeps queued prompts as a quiet row inside the composer card", () => {
  const one = renderInput({ isStreaming: true, queuedMessages: { steering: ["dsdfdf"], followUp: [] }, onRecallQueue() {} });
  const composer = one.match(/class="chat-input-composer"[\s\S]*class="chat-input-dock"/)?.[0] ?? "";
  assert.match(composer, /class="chat-input-queue"/);
  assert.match(composer, />steer<\/span>/);
  assert.match(composer, />dsdfdf<\/span>/);
  assert.doesNotMatch(composer, /queued ·/);
  assert.doesNotMatch(one, />Recall to input</);
  assert.match(one, /aria-label="Recall to input"/);
  assert.doesNotMatch(one, /text-transform:\s*uppercase/i);

  const two = renderInput({ isStreaming: true, queuedMessages: { steering: ["a"], followUp: ["b"] }, onRecallQueue() {} });
  assert.match(two, /queued · 2/);
  assert.match(two, /chat-input-queue-header/);
  assert.match(two, />follow-up<\/span>/);
});

test("the dock ends in the ring, a near-full line above", () => {
  const render = (percent) => renderInput({
    onCompact() {},
    contextUsage: { percent, contextWindow: 1000000, tokens: percent * 10000 },
    onOpenSessionStats() {},
  });
  const html = render(40);
  const dockHtml = html.slice(html.indexOf('class="chat-input-dock'));
  // The left side holds only choices (+, model, thinking); Agents live in the top bar.
  assert.ok(dockHtml.indexOf("chat-input-dock-spacer") < dockHtml.indexOf("chat-input-context"));
  assert.doesNotMatch(dockHtml, /Agents/);
  assert.doesNotMatch(html, /run-error-tray/);
  // Near full (85%+): one line above the composer with a Compact action.
  const full = render(90);
  assert.match(full, /class="composer-attention run-error-tray"[\s\S]*?90%[\s\S]*?Compact/);
});
test("uses the rendered slash command order for selection indices", () => {
  const dormant = {
    name: "skill:alpha",
    description: "Dormant skill",
    source: "skill",
  };
  const active = {
    name: "skill:beta",
    description: "Active skill",
    source: "skill",
  };
  const builtin = {
    name: "compact",
    description: "Compact",
    source: "builtin",
  };

  const layout = buildSlashCommandLayout(
    [dormant, active, builtin],
    { alpha: true, beta: false },
  );

  assert.deepEqual(
    layout.commands.map((command) => command.name),
    ["compact", "skill:beta", "skill:alpha"],
  );
  assert.deepEqual(
    layout.groups.flatMap((group) => group.items.map((item) => item.index)),
    [0, 1, 2],
  );
});

test("search keeps an exact dormant skill ahead of an active prefix match", () => {
  const commands = [
    { name: "skill:review", description: "Review", source: "skill" },
    { name: "skill:review-pr", description: "Review a PR", source: "skill" },
  ];
  const matches = filterSlashCommands(commands, "review", (key) => key);
  const layout = buildSlashCommandLayout(matches, { review: true }, "review");
  assert.deepEqual(layout.commands.map((command) => command.name), ["skill:review", "skill:review-pr"]);
  assert.deepEqual(layout.groups[0].items.map((item) => item.index), [0, 1]);
});

test("disabled composer renders a disabled fieldset covering all controls and a locked model picker", () => {
  const props = { disabled: true, onSend: noop, onAbort: noop, isStreaming: false,
    model: { provider: "p", modelId: "m" }, modelList: [{ provider: "p", id: "m", name: "Model" }],
    onModelChange: noop, onThinkingLevelChange: noop, onToolPresetChange: noop, onCompact: noop,
  };
  const html = renderInput(props);
  assert.match(html, /^<fieldset disabled=""/);
  assert.match(html, /<button[^>]*role="combobox"[^>]*disabled=""/);
  assert.ok(html.indexOf('aria-label="Change reasoning level"') < html.lastIndexOf("</fieldset>"));
  assert.ok(html.includes('aria-label="More controls"'));
  const live = renderInput({ ...props, disabled: false });
  assert.doesNotMatch(live, /^<fieldset disabled/);
  assert.doesNotMatch(live, /<button[^>]*role="combobox"[^>]*disabled/);
});
test("ended branch panels keep their rows but disable them when no navigation action is provided", () => {
  const tree = ["a", "b"].map((id) => ({ entry: { type: "message", id, parentId: null, message: { role: "user", content: id, timestamp: 1 } }, children: [] }));
  const html = render(BranchTreeList, { tree, activeLeafId: "a", hasSession: true });
  const buttons = html.match(/<button\b[^>]*>/g);
  assert.equal(buttons.length, 2);
  assert.ok(buttons.every((button) => button.includes('disabled=""')));
  const live = render(BranchTreeList, { tree, activeLeafId: "a", hasSession: true, onLeafChange: noop });
  assert.doesNotMatch(live, /<button[^>]*disabled/);
});

test("imperative focus puts the caret at the end of restored text without scrolling the chat", () => {
  const ta = { value: "restored draft 中文", scrollTop: 0, scrollHeight: 600,
    focus: (options) => assert.deepEqual(options, { preventScroll: true }),
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
  };
  focusTextareaEnd(null);
  focusTextareaEnd(ta);
  assert.deepEqual([ta.selectionStart, ta.selectionEnd, ta.scrollTop], [ta.value.length, ta.value.length, 600]);
});

test("completion arrows wrap for suggestions and clamp for history", () => {
  for (const [index, step, count, wrap, expected] of [
    [0, -1, 3, true, 2], [2, 1, 3, true, 0], [1, 1, 3, true, 2],
    [0, -1, 3, false, 0], [2, 1, 3, false, 2], [5, -1, 2, false, 0], [1, 1, 0, true, 0],
  ]) assert.equal(moveListboxIndex(index, step, count, wrap), expected);
});

test("send-key intent preserves newline, mobile modifiers and IME handling", () => {
  for (const [event, sendKey, composing, elapsed, expected] of [
    [{}, "enter", false, 200, [true, false, false]],
    [{ shiftKey: true }, "enter", false, 200, [false, false, false]],
    [{ shiftKey: true }, "shiftEnter", false, 200, [true, false, false]],
    [{}, "shiftEnter", false, 200, [false, false, false]],
    [{}, "ctrlEnter", false, 200, [false, false, false]],
    [{ ctrlKey: true }, "ctrlEnter", false, 200, [true, false, false]],
    [{ metaKey: true, shiftKey: true }, "ctrlEnter", false, 200, [false, false, false]],
    [{ nativeEvent: { keyCode: 229 } }, "enter", false, 200, [true, true, false]],
    [{ nativeEvent: { isComposing: true } }, "enter", false, 200, [true, true, false]],
    [{}, "enter", true, 200, [true, true, false]],
    [{}, "enter", false, 5, [true, false, true]],
    [{ key: "Tab" }, "enter", false, 200, [false, false, false]],
  ]) {
    const intent = composerKeyIntent({ key: "Enter", shiftKey: false, nativeEvent: { isComposing: false }, ...event }, sendKey, composing, elapsed);
    assert.deepEqual(Object.values(intent), expected);
  }
});

test("a phone sends on Enter only once Enter is chosen there; Settings shows the mode in effect (#2016)", async (t) => {
  const { effectiveSendKey, getStoredSendKey, setSendKey } = await jitiJsx.import("@/lib/send-key-preference.ts");
  assert.equal(effectiveSendKey(null, false), "enter");
  assert.equal(effectiveSendKey(null, true), "ctrlEnter");
  assert.equal(effectiveSendKey("enter", true), "enter");
  assert.equal(effectiveSendKey("shiftEnter", false), "shiftEnter");

  const stored = new Map();
  const previous = globalThis.window;
  globalThis.window = { localStorage: { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) } };
  t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; });
  assert.equal(getStoredSendKey(), null);
  // The old switch: only its `true` was a choice; `false` was also its default.
  stored.set("pi-shift-enter-to-send", "false");
  assert.equal(getStoredSendKey(), null);
  stored.set("pi-shift-enter-to-send", "true");
  assert.equal(getStoredSendKey(), "shiftEnter");
  setSendKey("enter");
  assert.equal(stored.get("pi-send-key"), "enter");
  assert.equal(getStoredSendKey(), "enter");
  const enterOnPhone = composerKeyIntent({ key: "Enter", shiftKey: false, nativeEvent: { isComposing: false } }, effectiveSendKey(getStoredSendKey(), true), false, 200);
  assert.equal(enterOnPhone.send, true);
});

test("a paste attaches its files; beside text only images", () => {
  const image = { type: "image/png" }, pdf = { type: "application/pdf" };
  const paste = (files, text = "") => pastedFiles({
    items: [{ kind: "string", type: "text/plain" }, ...files.map((file) => ({ kind: "file", getAsFile: () => file }))], getData: () => text,
  });
  assert.deepEqual(paste([pdf]), [pdf]);
  assert.deepEqual(paste([image, pdf, null]), [image, pdf]);
  assert.deepEqual(paste([image, pdf], "cells"), [image]);
  assert.deepEqual(paste([pdf], "cells"), []);
});

test("page keys scroll the transcript unless modified or the draft overflows", () => {
  const step = (event, scrollHeight = 24) => transcriptPageStep({ key: "PageUp", currentTarget: { scrollHeight, clientHeight: 24 }, ...event });
  assert.equal(step(), -1);
  assert.equal(step({ key: "PageDown" }), 1);
  assert.equal(step({ key: "ArrowUp" }), 0);
  for (const modifier of ["shiftKey", "ctrlKey", "metaKey", "altKey"]) assert.equal(step({ [modifier]: true }), 0);
  assert.equal(step({}, 25), 0);
});

test("native paste recovery leaves edits, a detached textarea and prevented paste alone", () => {
  const ta = { value: "draft", isConnected: true };
  assert.equal(canRecoverNativePaste(ta, ta, "draft", false), true);
  for (const args of [[ta, ta, "old", false], [ta, null, "draft", false], [ta, ta, "draft", true],
    [{ ...ta, isConnected: false }, ta, "draft", false]]) assert.equal(canRecoverNativePaste(...args), false);
});

test("composer textarea caps at 200px and shrinks back when cleared", () => {
  let heightSets = 0;
  let contentHeight = 285;
  const style = {
    overflowY: "",
    _height: "",
    get height() { return this._height; },
    set height(v) { heightSets += 1; this._height = v; },
  };
  const textarea = {
    style,
    value: "long draft",
    get scrollHeight() { return style._height === "auto" ? contentHeight : Math.max(contentHeight, 200); },
  };
  measureComposerTextarea(textarea);
  assert.deepEqual({ height: style.height, overflowY: style.overflowY }, { height: "200px", overflowY: "auto" });

  // Already capped and overflowing: skip collapsing to auto so the caret stays in view.
  const setsBefore = heightSets;
  measureComposerTextarea(textarea);
  assert.equal(heightSets, setsBefore);

  // Clearing the draft always shrinks back to single-line height.
  textarea.value = "";
  contentHeight = 24;
  measureComposerTextarea(textarea);
  assert.deepEqual({ height: style.height, overflowY: style.overflowY }, { height: "24px", overflowY: "hidden" });
});

test("prompt image selection reserves slots and rejects oversized and non-image files", () => {
  const limit = 10 * 1024 * 1024;
  const atLimit = { type: "image/png", size: limit };
  const small = { type: "image/webp", size: 12 };
  const files = [{ ...atLimit, size: limit + 1 }, { type: "application/pdf", size: 12 }, atLimit, small, small];
  assert.deepEqual(selectPromptImageFiles(files, 8), [atLimit, small]);
  assert.deepEqual(selectPromptImageFiles(files, 10), []);
});
