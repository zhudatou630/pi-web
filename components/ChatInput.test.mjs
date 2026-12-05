import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Script } from "node:vm";
import { createJiti } from "jiti";
import ts from "typescript";
import { readFile } from "node:fs/promises";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// === ChatInput.test.mjs ===
{
const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { ChatInput, scrollTextareaCaretIntoView, ModelErrorBanner, ModelScopeWarningBanner, canClearBuiltinCommandInput, canRestoreUserMessage, canRunBuiltinSlashCommandWhileStreaming, compressImageFile, filterSlashCommands, getSlashArgumentTarget, isCurrentSlashArgumentSnapshot, getUpwardMenuMaxHeight, getUserMessageText, getUserMessageDraftImages, isExactSlashCommand, modelSupportsImageInput, prependImageMentions, readPromptImageFile, replaceLinksWithMarkdown, shouldCompressImageFile } = await jiti.import("./ChatInput.tsx");
const { ModelSelector } = await jiti.import("./ModelSelector.tsx");

test("extension UI hides all composer menus and leaves their keys to the composer until it closes", () => {
  const text = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  const file = ts.createSourceFile("ChatInput.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function declaration(name) {
    function find(node) {
      if (ts.isVariableDeclaration(node) && node.name.getText(file) === name) return node.initializer;
      return ts.forEachChild(node, find);
    }
    return find(file);
  }
  for (const name of ["showHistoryMenu", "showSlashMenu", "showAtMenu"]) {
    const expression = new Script(declaration(name).getText(file));
    const scope = { extensionUiOpen: true, historyMenuOpen: true, slashMenuOpen: true, atMenuOpen: true, slashQuery: "", argumentItems: null };
    assert.equal(expression.runInNewContext(scope), false);
    scope.extensionUiOpen = false;
    assert.equal(expression.runInNewContext(scope), true, "the original menu state survives the overlay");
  }
  // Only the menus' own keys depend on them: a collapsed extension panel leaves the composer usable.
  const keydown = declaration("handleKeyDown").arguments[0].getText(file);
  assert.doesNotMatch(keydown, /extensionUiOpen|\b(?:history|slash|at)MenuOpen &&/);
  assert.match(text, /\[showSlashMenu\]/);
  assert.match(text, /\[showAtMenu, atQuery\]/);
  assert.match(text, /\{showHistoryMenu && inputHistory.length/);
  assert.match(text, /\{showSlashMenu && \(/);
  assert.match(text, /\{showAtMenu && atQuery/);
  const window = readFileSync(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
  assert.equal(window.match(/extensionUiOpen=\{extensionUiOpen\}/g).length, 2);
  // A collapsed dialog or panel, or a routine approval shown as a card, leaves the menus alone.
  assert.match(window, /const extensionUiOpen = Boolean\(\(extensionDialog && !routineApproval && !extensionDialogCollapsed\)\s*\|\| \(extensionCustomUi && !extensionCustomUiCollapsed\)\)/);
});

test("the live model selector reapplies the current model without changing form selectors", () => {
  const source = ts.createSourceFile("ModelSelector.tsx", readFileSync(new URL("./ModelSelector.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function findChoose(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "choose") return node.initializer;
    return ts.forEachChild(node, findChoose);
  }
  const script = new Script(`const isValue = (o) => o.modelId === value?.modelId && o.provider === value?.provider; (${ts.transpileModule(findChoose(source).getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText.trim().replace(/;$/, "")})(option)`);
  const calls = [];
  const option = { provider: "custom", modelId: "current" };
  const context = {
    option, value: option, isAutoSelection: false, setOpen: () => {},
    onChange: () => calls.push("change"), onReselect: () => calls.push("reselect"),
  };
  script.runInNewContext(context);
  assert.deepEqual(calls, ["reselect"]);
  script.runInNewContext({ ...context, onReselect: undefined });
  assert.deepEqual(calls, ["reselect"]);
  script.runInNewContext({ ...context, isAutoSelection: true });
  script.runInNewContext({ ...context, value: null });
  assert.deepEqual(calls, ["reselect", "change", "change"]);
  const chat = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  assert.match(chat, /onReselect=\{onModelChange\}/);
});
const { clearDraft, getDraft, mergeRestoredSubmissionDraft, mergeRestoredSubmissionText, rekeyDraft, setDraft } = await jiti.import("@/lib/draft-store.ts");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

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

test("only a dropped native text paste is recovered; images, HTML links and edits are left alone", () => {
  const text = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  const source = ts.createSourceFile("ChatInput.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function find(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "handlePaste") return node.initializer.arguments[0];
    return ts.forEachChild(node, find);
  }
  const script = new Script(ts.transpileModule(find(source).getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText);
  function paste({ text = "dictated", html = "", links = [], input = false, changed = false, prevented = false, connected = true, mounted = true, image = false } = {}) {
    const timers = [];
    const inserted = [];
    const states = [];
    const pendingPasteRef = { current: null };
    const ta = { value: "a draft", selectionStart: 2, selectionEnd: 5, isConnected: connected };
    const nativeEvent = { defaultPrevented: false };
    const handler = script.runInNewContext({
      compact: false, processImageFiles() {}, pendingPasteRef, textareaRef: { current: mounted ? ta : null },
      setTimeout(fn, delay) { assert.equal(delay, 0); timers.push(fn); },
      replaceTextareaRange(node, start, end, value) { inserted.push([start, end, value]); node.value = node.value.slice(0, start) + value + node.value.slice(end); },
      replaceLinksWithMarkdown, valueRef: { current: ta.value }, setValue(value) { states.push(value); },
      setCursorPosition() {}, setHistoryMenuOpen() {}, updateAtQuery() {}, requestAnimationFrame() {},
      DOMParser: class { parseFromString() { return {
        body: {}, querySelectorAll: () => links.map(([label, href]) => ({ textContent: label, getAttribute: () => href })),
        createRange: () => ({ setStart() {}, setEndBefore() {}, toString: () => "" }),
      }; } },
    });
    handler({
      clipboardData: { items: image ? [{ type: "image/png", getAsFile: () => ({}) }] : [], getData: (type) => type === "text/plain" ? text : html },
      currentTarget: ta, nativeEvent, preventDefault() { nativeEvent.defaultPrevented = true; },
    });
    if (input) pendingPasteRef.current = null;
    if (changed) ta.value = "newer edit";
    if (prevented) nativeEvent.defaultPrevented = true;
    timers.forEach((fn) => fn());
    return { inserted, states, prevented: nativeEvent.defaultPrevented };
  }
  assert.deepEqual(paste().inserted, [[2, 5, "dictated"]]);
  assert.deepEqual(paste().states, ["a dictatedft"]);
  assert.equal(paste().prevented, false);
  assert.deepEqual(paste({ html: "<b>dictated</b>" }).inserted, [[2, 5, "dictated"]]);
  for (const options of [{ input: true }, { changed: true }, { prevented: true }, { connected: false }, { mounted: false }, { text: "" }, { image: true }, { html: "<a>dictated</a>", links: [["dictated", "https://example.com"]] }]) {
    assert.deepEqual(paste(options).inserted, [], JSON.stringify(options));
  }
  assert.deepEqual(paste({ text: "large\n".repeat(5000), input: true }).inserted, []);
  assert.match(text, /onInput=\{\(\) => \{ pendingPasteRef\.current = null; \}\}/);
});

test("programmatic caret-at-end edits reveal overflowing text without moving mid-text selections", () => {
  for (const [start, end, expected] of [[10, 10, 600], [3, 3, 40], [3, 10, 40]]) {
    const ta = { value: "many\nlines", selectionStart: start, selectionEnd: end, scrollTop: 40, scrollHeight: 600 };
    scrollTextareaCaretIntoView(ta);
    assert.equal(ta.scrollTop, expected);
  }
  const source = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");

  for (const selection of ["position, position", "combined.length, combined.length", "ta.value.length, ta.value.length", "start + markdown.length, start + markdown.length", "start + cursorOffset, start + cursorOffset"]) {
    const location = source.lastIndexOf(`setSelectionRange(${selection});`);
    assert.ok(location >= 0);
    assert.match(source.slice(location, location + 160), /scrollTextareaCaretIntoView\(/);
  }
});

test("composer remeasures on clipped text and grows a capped draft after viewport resize", () => {
  const source = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  const start = source.indexOf("  const resizeTextarea =");
  const end = "  }, [resizeTextarea]);";
  const code = source.slice(start, source.indexOf(end, start) + end.length);
  const ta = {
    value: "long draft", style: {},
    get clientHeight() { return Math.min(Number.parseFloat(this.style.height), cap); },
    scrollHeight: 285,
  };
  let cap = 300;
  let computedMaxHeight = () => cap + "px";
  let observe;
  let dispose;
  const frames = new Map();
  let nextFrame = 0;
  const flushFrame = () => {
    const queued = [...frames.values()];
    frames.clear();
    queued.forEach((callback) => callback());
  };
  const window = new EventTarget();
  window.visualViewport = new EventTarget();
  new Script(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText).runInNewContext({
    textareaRef: { current: ta }, getComputedStyle: () => ({ maxHeight: computedMaxHeight() }),
    useCallback: (callback) => callback, useLayoutEffect: (callback) => callback(),
    useEffect: (callback) => { dispose = callback(); }, value: ta.value, fontSize: 14, window,
    ResizeObserver: class { constructor(callback) { observe = callback; } observe() {} disconnect() { observe = null; } },
    requestAnimationFrame: (callback) => { frames.set(++nextFrame, callback); return nextFrame; },
    cancelAnimationFrame: (id) => frames.delete(id),
  });
  const sameWidth = () => observe([{ contentRect: { width: 400 } }]);
  sameWidth();
  assert.deepEqual(ta.style, { height: "285px", overflowY: "hidden" });

  cap = 225;
  sameWidth();
  assert.deepEqual(ta.style, { height: "225px", overflowY: "auto" });

  window.visualViewport.dispatchEvent(new Event("resize"));
  flushFrame();
  cap = 300; // The app viewport token can change in the first frame.
  flushFrame();
  assert.deepEqual(ta.style, { height: "285px", overflowY: "hidden" });

  computedMaxHeight = () => "none";
  window.dispatchEvent(new Event("resize"));
  flushFrame();
  flushFrame();
  assert.deepEqual(ta.style, { height: "200px", overflowY: "auto" });
  dispose();
  window.dispatchEvent(new Event("resize"));
  assert.equal(frames.size, 0);
});

test("prepends quoted image paths to outgoing messages", () => {
  assert.equal(
    prependImageMentions("make the light warmer", [".pi/generated-images/old image.jpg"]),
    '@".pi/generated-images/old image.jpg" make the light warmer',
  );
  assert.equal(prependImageMentions("", [".pi/generated-images/old.jpg"]), "@.pi/generated-images/old.jpg");
});

test("follow-up shortcuts preserve newline, IME, mobile and completion behavior", () => {
  const source = ts.createSourceFile("ChatInput.tsx", readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function findHandler(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "handleKeyDown") {
      return node.initializer.arguments[0];
    }
    return ts.forEachChild(node, findHandler);
  }
  // Execute the component's actual callback without mounting the rest of the UI.
  const script = new Script(ts.transpileModule(findHandler(source).getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText);
  const cases = [
    ["Enter steers", {}, {}, "steer"],
    ["Alt+Enter follows up", { altKey: true }, {}, "followup"],
    ["idle Alt+Enter sends", { altKey: true }, { isStreaming: false }, "send"],
    ["Shift+Enter inserts a newline", { shiftKey: true }, {}, "native"],
    ["Shift+Enter sends when swapped", { shiftKey: true }, { isShiftEnterToSend: () => true }, "steer"],
    ["Enter inserts a newline when swapped", {}, { isShiftEnterToSend: () => true }, "native"],
    ["mobile Ctrl+Enter still sends when swapped", { ctrlKey: true }, { isMobile: true, isShiftEnterToSend: () => true }, "steer"],
    ["mobile Shift+Enter stays native when swapped", { shiftKey: true }, { isMobile: true, isShiftEnterToSend: () => true }, "native"],
    ["Alt+Shift+Enter keeps native behavior", { altKey: true, shiftKey: true }, {}, "native"],
    ["composition ref blocks sending", { altKey: true }, { isComposingRef: { current: true } }, "native"],
    ["native composition blocks sending", { altKey: true, nativeEvent: { isComposing: true } }, {}, "native"],
    ["IME keyCode blocks sending", { altKey: true, nativeEvent: { keyCode: 229 } }, {}, "native"],
    ["composition grace blocks sending", { altKey: true }, { lastCompositionEndAtRef: { current: 950 } }, "prevented"],
    ["mobile Alt+Enter keeps native behavior", { altKey: true }, { isMobile: true }, "native"],
    ["mobile composition grace cannot send", { altKey: true }, { isMobile: true, lastCompositionEndAtRef: { current: 950 } }, "native"],
    ["mobile Ctrl+Alt+Enter follows up", { altKey: true, ctrlKey: true }, { isMobile: true }, "followup"],
    ["mobile Cmd+Alt+Enter follows up", { altKey: true, metaKey: true }, { isMobile: true }, "followup"],
    ["mobile modified Enter respects composition grace", { altKey: true, ctrlKey: true }, { isMobile: true, lastCompositionEndAtRef: { current: 950 } }, "prevented"],
    ["Enter falls back to follow-up", {}, { onSteer: undefined }, "followup"],
    ["Alt+Enter falls back to steer", { altKey: true }, { onFollowUp: undefined }, "steer"],
    ["busy run without a queue explains the held Enter", {}, { onSteer: undefined, onFollowUp: undefined, value: "draft" }, "held+send"],
    ["busy run still runs streaming built-ins silently", {}, { onSteer: undefined, onFollowUp: undefined, value: "/copy" }, "send"],
    ["slash completion takes priority", { altKey: true }, { showSlashMenu: true, slashQuery: "help" }, "slash"],
    ["available built-in commands take priority", { altKey: true }, { showSlashMenu: true, slashQuery: "copy", value: "/copy", displayedSlashCommands: [{ name: "copy", source: "builtin", availableWhileStreaming: true }] }, "send"],
    ["Enter accepts an argument without sending", {}, { showSlashMenu: true, argumentItems: [{}], displayedSlashCommands: [] }, "argument"],
    ["Tab accepts an argument", { key: "Tab" }, { showSlashMenu: true, argumentItems: [{}], displayedSlashCommands: [] }, "argument"],
    ["an IME key does not accept an argument", { key: "Tab", nativeEvent: { isComposing: true } }, { showSlashMenu: true, argumentItems: [{}] }, "native"],
    ["Escape cancels even before the argument menu is visible", { key: "Escape" }, { argumentRequestRef: { current: new AbortController() } }, "closed"],
    ["Escape stops a streaming run", { key: "Escape" }, {}, "abort"],
    ["Escape leaves a waiting extension UI alone, including collapsed panels", { key: "Escape" }, { extensionUiWaiting: true }, "native"],
    ["file completion takes priority", { altKey: true }, { showAtMenu: true, atQuery: {} }, "file"],
    ["history selection takes priority", { altKey: true }, { showHistoryMenu: true }, "history"],
    ["empty input opens history", { key: "ArrowUp" }, { isStreaming: false }, "history menu"],
    ["empty input with attached skills pops last skill on Backspace", { key: "Backspace" }, { isStreaming: false, attachedSkillsRef: { current: ["tushare", "officecli"] } }, "skill:tushare"],
    ["typed input keeps native cursor movement", { key: "ArrowUp" }, { isStreaming: false, value: "draft" }, "native"],
    ["multiline input keeps native cursor movement", { key: "ArrowUp" }, { isStreaming: false, value: "first\nsecond" }, "native"],
  ];
  for (const [name, keys, state, expected] of cases) {
    let action = "native";
    const handler = script.runInNewContext({
      Date: { now: () => 1000 },
      COMPOSITION_END_ENTER_GRACE_MS: 100,
      isMobile: false, isStreaming: true,
      isShiftEnterToSend() { return false; },
      isComposingRef: { current: false }, lastCompositionEndAtRef: { current: 0 },
      attachedSkillsRef: { current: [] }, setAttachedSkills(next) { action = `skill:${next.join(",")}`; },
      showHistoryMenu: false, inputHistory: ["previous"], historyActiveIndex: 0,
      historyStashRef: { current: null }, setHistoryActiveIndex() {}, setHistoryMenuOpen() { action = "history menu"; },
      showSlashMenu: false, slashItemCount: 1, argumentItems: null, argumentRequestRef: { current: null }, displayedSlashCommands: [{}], slashActiveIndex: 0,
      showAtMenu: false, atQuery: null, atMatches: [{}], atActiveIndex: 0, setAtMenuOpen() {},
      onSteer() {}, onFollowUp() {}, onAbort() { action = "abort"; },
      extensionUiWaiting: false, imageMenuOpen: false, controlsMenuOpen: false, sendMenuOpen: false,
      sendQueued(mode) { action = mode; }, handleSend() { action = action === "held" ? "held+send" : "send"; },
      canQueueStreamingMessage: true, canRunBuiltinSlashCommandWhileStreaming, setSendHeld() { action = "held"; },
      applySlashCommand() { action = "slash"; },
      applySlashSuggestion() { action = "argument"; },
      argumentDismissedRef: { current: false }, closeArgumentMenu() { action = "closed"; },
      isExactSlashCommand, value: "", setSlashMenuOpen() {},
      applyAtCompletion() { action = "file"; },
      applyHistoryInput() { action = "history"; },
      ...state,
    });
    handler({
      key: "Enter", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false,
      nativeEvent: { isComposing: false, keyCode: 13 },
      preventDefault() { action = "prevented"; },
      ...keys,
    });
    assert.equal(action, expected, name);
  }
});

test("a ! draft is sent as a command for either queued delivery mode, never steering text", () => {
  const source = ts.createSourceFile("ChatInput.tsx", readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function find(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "sendQueued") return node.initializer.arguments[0];
    return ts.forEachChild(node, find);
  }
  const script = new Script(`(${ts.transpileModule(find(source).getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText.trim().replace(/;$/, "")})(mode)`);
  for (const mode of ["steer", "followup"]) {
    for (const command of ["!pwd", "!!pwd"]) {
      const calls = [];
      script.runInNewContext({
        mode, value: command, attachedImages: [], mentionedImages: [], quotes: [], attachedSkills: [], isEditing: false,
        exceedsAttachedImageSendLimit: () => false, buildComposerPrompt: (_skills, _quotes, text) => text, prependImageMentions,
        onAudioUnlock() {}, onBuiltinCommand: undefined, onPromptWithStreamingBehavior: undefined,
        onSend: (text) => calls.push(["command", text]), clearInput: () => calls.push(["clear"]),
        onSteer: () => calls.push(["steer"]), onFollowUp: () => calls.push(["followup"]),
      });
      assert.deepEqual(calls, [["clear"], ["command", command]]);
    }
  }
});

test("renders multiple attached skills from a saved draft as removable chips", () => {
  const draftKey = "test:multi-skill-chips";
  try {
    setDraft(draftKey, { value: "/skill:tushare /skill:officecli 生成估值表", images: [] });
    const html = renderToStaticMarkup(React.createElement(I18nProvider, null,
      React.createElement(ChatInput, { draftKey, isStreaming: false, onSend() {} })));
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
    const html = renderToStaticMarkup(React.createElement(I18nProvider, null,
      React.createElement(ChatInput, { draftKey, isStreaming: true, onSend() {}, onAbort() {}, onSteer() {}, onFollowUp() {} })));
    assert.match(html, /class="composer-send" aria-label="Send"/);
    assert.doesNotMatch(html, /aria-haspopup="menu" aria-expanded="false"/);
  } finally { clearDraft(draftKey); }
});

test("keeps the main composer compact in idle and streaming states", () => {
  for (const isStreaming of [false, true]) {
    const html = renderToStaticMarkup(React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {}, onAbort() {}, onSteer() {}, onFollowUp() {}, isStreaming,
      }),
    ));
    assert.match(html, /<textarea[^>]*rows="1"[^>]*min-height:24px;max-height:max\(200px, calc\(var\(--app-viewport-height, 100dvh\) \* 0\.3\)\)/);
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
    const html = renderToStaticMarkup(React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {}, onAbort() {}, onSteer() {}, onFollowUp() {}, isStreaming: true, draftKey,
      }),
    ));
    // A live run with a draft: quiet Stop and Follow-up, and the filled slot steers like Enter.
    assert.match(html, /class="chat-input-field-row"><textarea[\s\S]*?<\/textarea><div class="chat-input-actions is-queueing">/);
    assert.match(html, /class="composer-btn is-icon chat-input-queue-action" aria-label="Stop"/);
    // Steer and follow-up share one Send button: a click opens the choice, no extra icons or segment.
    assert.doesNotMatch(html, /aria-label="Follow-up"/);
    assert.match(html, /class="composer-send" aria-label="Send"[^>]*aria-haspopup="menu" aria-expanded="false"[^>]*><svg[^>]*><path d="M14 4h4.5A1.5 1.5 0 0 1 20 5.5v7A1.5 1.5 0 0 1 18.5 14H4"/);
    assert.doesNotMatch(html, /composer-btn-label/);
    assert.doesNotMatch(html, /--danger/);

    // Busy without a queue (bash / direct image run): the verb stays Stop so the draft survives.
    const busy = renderToStaticMarkup(React.createElement(I18nProvider, null,
      React.createElement(ChatInput, { onSend() {}, onAbort() {}, isStreaming: true, draftKey })));
    assert.doesNotMatch(busy, /chat-input-actions is-queueing/);
    assert.match(busy, /class="composer-send is-stop" aria-label="Stop"/);
  } finally {
    clearDraft(draftKey);
  }
});

test("shows context as a bare ring that gains its percentage and color past 70% (readings in the tooltip)", () => {
  const render = (percent, tokens) => renderToStaticMarkup(React.createElement(
    I18nProvider,
    null,
    React.createElement(ChatInput, {
      onSend() {},
      onAbort() {},
      isStreaming: false,
      contextUsage: { percent, contextWindow: 872000, tokens },
      cacheHitRate: 98,
      onOpenSessionStats() {},
    }),
  ));
  const low = render(17, 150000).match(/<button[^>]*data-top-panel-trigger="session"[\s\S]*?<\/button>/)?.[0];
  assert.ok(low);
  assert.match(low, /class="composer-btn chat-input-context"/);
  assert.match(low, /viewBox="0 0 16 16"/);
  assert.match(low, /stroke-dasharray="17 100"/);
  // At rest only the ring: no tokens, cache, timing or cost in the dock (docs/ui.md, Composer).
  assert.doesNotMatch(low, /<span>|<ellipse|chat-input-context-cache/);
  assert.match(low, /title="Context usage: 150k \/ 872k \(17\.0%\)[^"]*Avg cache hit rate: 98\.0%"/);
  const withCost = renderToStaticMarkup(React.createElement(
    I18nProvider,
    null,
    React.createElement(ChatInput, {
      onSend() {},
      onAbort() {},
      isStreaming: false,
      contextUsage: { percent: 17, contextWindow: 872000, tokens: 150000 },
      cacheHitRate: 98,
      sessionCost: 0.49,
      onOpenSessionStats() {},
    }),
  )).match(/<button[^>]*data-top-panel-trigger="session"[\s\S]*?<\/button>/)?.[0];
  assert.doesNotMatch(withCost, /\$0\.49<\/span>/);
  assert.match(withCost, /Cost: \$0\.49/);
  assert.match(low, /aria-controls="workspace-top-panel"/);
  assert.doesNotMatch(low, /Compact context/);

  assert.match(render(72, 628000), /class="composer-btn chat-input-context is-warning"[\s\S]*?<span>72%<\/span>/);
  assert.match(render(90, 785000), /class="composer-btn chat-input-context is-high"/);
});

test("groups model and effort on the dock and folds rare controls", () => {
  const html = renderToStaticMarkup(React.createElement(
    I18nProvider,
    null,
    React.createElement(ChatInput, {
      onSend() {},
      onAbort() {},
      isStreaming: false,
      modelThinking: { levels: () => ["low", "medium", "high"], levelFor: () => "high", onChange() {} },
      onToolPresetChange() {},
      onModelChange() {},
      model: { provider: "openai", modelId: "gpt-test" },
      modelList: [{ provider: "openai", id: "gpt-test", name: "GPT Test" }],
      contextUsage: { percent: 72, contextWindow: 500000, tokens: 360000 },
      onCompact() {},
    }),
  ));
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
  const source = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /chat-input-thinking|THINKING_LEVEL_DESC_KEYS|ThinkingIcon/);
  const render = (levels) => renderToStaticMarkup(React.createElement(
    I18nProvider,
    null,
    React.createElement(ChatInput, {
      onSend() {},
      onAbort() {},
      isStreaming: true,
      onModelChange() {},
      model: { provider: "openai", modelId: "gpt-test" },
      modelList: [{ provider: "openai", id: "gpt-test", name: "GPT Test" }],
      modelThinking: { levels: () => levels, levelFor: () => "high", onChange() {} },
      onToolPresetChange() {},
      onCompact() {},
    }),
  ));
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
      const html = renderToStaticMarkup(React.createElement(I18nProvider, null,
        React.createElement(ChatInput, { onSend() {}, onAbort() {}, isStreaming: false, draftKey }),
      ));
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
  const withoutGen = renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(ChatInput, { onSend() {}, onAbort() {}, isStreaming: false }),
  ));
  assert.match(withoutGen, /aria-label="Attach files"/);
  assert.doesNotMatch(withoutGen, /aria-label="Attach files \/ Generate image"/);
  assert.doesNotMatch(withoutGen, /aria-haspopup="menu"/);

  const withGen = renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(ChatInput, { onSend() {}, onAbort() {}, onOpenImageGeneration() {}, isStreaming: false }),
  ));
  assert.match(withGen, /aria-label="Attach files \/ Generate image"/);
  assert.match(withGen, /aria-haspopup="menu"/);
  assert.doesNotMatch(withGen, /<button[^>]*aria-label="Generate image"[^>]*class="inline-flex h-7 w-7/);
});

test("keeps queued subagent sessions inspectable without accepting input", () => {
  const html = renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(ChatInput, { onSend() {}, onAbort() {}, isStreaming: false, disabled: true }),
  ));

  assert.match(html, /<textarea[^>]*disabled=""[^>]*placeholder="Queued"/);
  assert.match(html, /<button[^>]*aria-label="Send"[^>]*disabled=""/);
});

test("hints composer syntax only in the main input; a streaming run hints that Enter interjects", () => {
  for (const compact of [false, true]) {
    for (const isStreaming of [false, true]) {
      const html = renderToStaticMarkup(React.createElement(
        I18nProvider,
        null,
        React.createElement(ChatInput, {
          onSend() {}, onAbort() {}, onSteer() {}, onFollowUp() {}, compact, isStreaming,
        }),
      ));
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
    const html = renderToStaticMarkup(
      React.createElement(I18nProvider, null, React.createElement(ChatInput, {
        onSend() {}, onAbort() {}, onSteer() {}, onFollowUp() {}, isStreaming: true, draftKey,
      })),
    );

    assert.match(html, /aria-label="Send" title="Choose how to send \(Enter: steer · Alt\+Enter: follow-up\)" aria-keyshortcuts="Enter"/);

    // With only one delivery available, a click sends directly: no menu.
    const single = renderToStaticMarkup(
      React.createElement(I18nProvider, null, React.createElement(ChatInput, {
        onSend() {}, onAbort() {}, onSteer() {}, isStreaming: true, draftKey,
      })),
    );
    assert.match(single, /class="composer-send" aria-label="Steer" title="Deliver after the current step, without stopping the run \(Enter\)"/);
    assert.doesNotMatch(single, /aria-haspopup="menu" aria-expanded/);
  } finally {
    clearDraft(draftKey);
  }
});

test("renders the upstream model error", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ModelErrorBanner, {
        error: "Invalid models.json schema:\nproviders.custom.models.0.id must not be empty",
      }),
    ),
  );

  assert.match(html, /role="alert"/);
  assert.match(html, /Model error/);
  assert.match(html, /providers\.custom\.models\.0\.id must not be empty/);
});

test("does not render an empty model error", () => {
  assert.equal(
    renderToStaticMarkup(
      React.createElement(I18nProvider, null, React.createElement(ModelErrorBanner, { error: null })),
    ),
    "",
  );
});

test("renders enabledModels scope warnings", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ModelScopeWarningBanner, {
        warnings: ['No models match pattern "ghost-gateway/*"'],
      }),
    ),
  );

  assert.match(html, /Model scope warning/);
  assert.match(html, /ghost-gateway/);
  assert.equal(
    renderToStaticMarkup(
      React.createElement(I18nProvider, null, React.createElement(ModelScopeWarningBanner, { warnings: [] })),
    ),
    "",
  );
});

test("keeps the model selector visible when a model error leaves no options", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onModelChange() {},
        isStreaming: false,
        modelError: "Invalid models.json schema",
        modelList: [],
        modelNames: {},
      }),
    ),
  );

  assert.match(html, />No models</);
  assert.match(html, /title="No available models"/);
});

test("renders the read-only tool preset as the active selection", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onToolPresetChange() {},
        isStreaming: false,
        toolPreset: "read-only",
      }),
    ),
  );

  assert.match(html, /title="Change tool preset: Read only"/);
  assert.match(html, />read-only<\/span>/);
});

test("renders the empty tool preset as chat-only in the toolbar", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onToolPresetChange() {},
        isStreaming: false,
        toolPreset: "none",
      }),
    ),
  );

  assert.match(html, /title="Change tool preset: Chat only"/);
  assert.match(html, />chat-only<\/span>/);
});

test("renders the compact composer with the standard Send button and no session controls", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        isStreaming: false,
        compact: true,
      }),
    ),
  );

  assert.match(html, /<textarea/);
  assert.match(html, /aria-label="Send"/);
  assert.match(html, /class="composer-send" aria-label="Send"/);
  assert.equal((html.match(/<button\b/g) ?? []).length, 1);
  assert.doesNotMatch(html, /type="file"|Attach files|Change tool preset/);
});

test("shows and locks the optimistic model while a switch is pending", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onModelChange() {},
        isStreaming: false,
        model: { provider: "deepseek", modelId: "deepseek-v4-flash" },
        modelList: [{ provider: "deepseek", id: "deepseek-v4-flash", name: "DeepSeek V4 Flash" }],
        modelSwitching: true,
      }),
    ),
  );

  assert.match(html, /title="Switching model"/);
  assert.match(html, /aria-busy="true"/);
  assert.match(html, /disabled=""/);
  assert.match(html, />DeepSeek V4 Flash</);
  assert.match(html, /animation:spin 0\.8s linear infinite/);
});

test("renders the toolbar model as a plain dock button without a chip icon", () => {
  const html = renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(ModelSelector, {
    options: [{ provider: "openai", modelId: "gpt-test", name: "GPT Test" }],
    value: { provider: "openai", modelId: "gpt-test" }, onChange() {},
  })));
  assert.match(html, /class="composer-btn model-selector-trigger"/);
  assert.match(html, />GPT Test<\/span><\/button>/);
  assert.doesNotMatch(html, /<rect x="4" y="4" width="16" height="16"/);
});

test("renders the shared field model selector as a disabled gray control", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ModelSelector, {
        options: [{ provider: "openai", modelId: "gpt-5.6-sol", name: "GPT-5.6 Sol" }],
        value: null,
        onChange() {},
        onClear() {},
        emptyLabel: "Parent default",
        ariaLabel: "Model override",
        disabled: true,
        variant: "field",
      }),
    ),
  );

  assert.match(html, /aria-label="Model override"/);
  // The field is Select's trigger (70a71b107): its gray disabled look comes from `.select-trigger:disabled`.
  assert.match(html, /<button[^>]*disabled=""[^>]*class="select-trigger"|<button[^>]*class="select-trigger"[^>]*disabled=""/);
  assert.match(html, /class="select-trigger-label">Parent default</);
  assert.match(html, /class="select-trigger-chevron"/);
  assert.match(readFileSync(new URL("../app/settings.css", import.meta.url), "utf8"), /\.select-trigger:disabled \{\s*background: var\(--bg-panel\);/);
});

test("caps an upward menu to the visible space above its anchor", () => {
  assert.equal(getUpwardMenuMaxHeight(343, 36), 299);
  assert.equal(getUpwardMenuMaxHeight(40, 36), 0);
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

test("paste, attach and drop share the prompt reader and retain attachment limits", async () => {
  const text = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  const source = ts.createSourceFile("ChatInput.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function findCallback(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "processImageFiles") return node.initializer.arguments[0];
    return ts.forEachChild(node, findCallback);
  }
  const reads = [];
  let attached = [];
  const scope = {
    compact: false,
    MAX_ATTACHED_IMAGES: 10,
    MAX_ATTACHED_IMAGE_BYTES: 10 * 1024 * 1024,
    attachedImagesRef: { current: attached },
    pendingImageCountRef: { current: 0 },
    imageProcessEpochRef: { current: 0 },
    readPromptImageFile: async (file) => { reads.push(file); return { data: file.name, mimeType: file.type }; },
    URL: { createObjectURL: (file) => file.name },
    revokeImagePreview() { assert.fail("no accepted preview should be revoked"); },
    setAttachedImages: (update) => { attached = update(attached); },
  };
  const processFiles = new Script(ts.transpileModule(findCallback(source).getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText).runInNewContext(scope);
  const screenshot = { name: "scan.png", size: 2 * 1024 * 1024, type: "image/png" };
  const atLimit = { name: "limit.png", size: 10 * 1024 * 1024, type: "image/png" };
  await processFiles([
    { ...atLimit, size: atLimit.size + 1 },
    { name: "report.pdf", size: 100, type: "application/pdf" },
    screenshot, atLimit,
    ...Array(10).fill(screenshot),
  ]);
  assert.equal(reads.length, 10);
  assert.equal(reads[0], screenshot);
  assert.equal(reads[1], atLimit);
  assert.equal(attached.length, 10);
  assert.equal(scope.pendingImageCountRef.current, 0);
  assert.match(text, /addImages\(files: File\[\]\)\s*\{\s*processImageFiles\(files\)/);
  assert.match(text, /const handlePaste =[\s\S]*?processImageFiles\(files\)/);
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
  globalThis.fetch = async (url) => {
    assert.equal(url, "/api/sessions/s/entries/u1/tool-result-image?blockIndex=0");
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
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onCompact() {},
        isStreaming: false,
        compactError: error,
      }),
    ),
  );

  assert.match(html, /role="alert"/);
  assert.match(html, /Compaction failed: OpenAI API error/);
  assert.match(html, /&lt;html&gt;request forbidden&lt;\/html&gt;/);
  assert.match(html, /white-space:pre-wrap/);
  assert.ok(html.indexOf('role="alert"') < html.indexOf("<textarea"));
});

test("a compact error can be dismissed when the composer is given a handler", () => {
  const render = (props) => renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onCompact() {},
        isStreaming: false,
        compactError: "Nothing to compact (session too small)",
        ...props,
      }),
    ),
  );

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
      const html = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(ChatInput, {
            onSend() {},
            onAbort() {},
            isStreaming: false,
            isAutoModelSelection: true,
            model: modelId ? { provider: "custom", modelId } : null,
            modelList,
            draftKey,
          }),
        ),
      );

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
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(ChatInput, {
          onSend() {},
          onAbort() {},
          isStreaming: false,
          draftKey,
        }),
      ),
    );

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
  const html = renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(ChatInput, {
      onSend() {}, onAbort() {}, isStreaming: false, isCompacting: true,
      onAbortCompaction() {}, queuedMessages: { steering: [], followUp: ["parked"] }, onRecallQueue() {},
      contextUsage: { tokens: 1000, contextWindow: 10000, percent: 10 },
    }),
  ));
  assert.doesNotMatch(html, /<fieldset[^>]*disabled/);
  assert.doesNotMatch(html, /<textarea[^>]*disabled/);
  assert.match(html, /Messages will queue until compaction finishes/);
  // No extra status UI: the composer only says where new messages go.
  assert.doesNotMatch(html, /chat-input-feedback|live-pulse-beacon|compacting</);
  assert.match(html, /aria-label="Recall to input"/);
});

test("keeps queued prompts as a quiet row inside the composer card", () => {
  const one = renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(ChatInput, {
      onSend() {}, onAbort() {}, isStreaming: true,
      queuedMessages: { steering: ["dsdfdf"], followUp: [] },
      onRecallQueue() {},
    }),
  ));
  const composer = one.match(/class="chat-input-composer"[\s\S]*class="chat-input-dock"/)?.[0] ?? "";
  assert.match(composer, /class="chat-input-queue"/);
  assert.match(composer, />steer<\/span>/);
  assert.match(composer, />dsdfdf<\/span>/);
  assert.doesNotMatch(composer, /queued ·/);
  assert.doesNotMatch(one, />Recall to input</);
  assert.match(one, /aria-label="Recall to input"/);
  assert.doesNotMatch(one, /text-transform:\s*uppercase/i);

  const two = renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(ChatInput, {
      onSend() {}, onAbort() {}, isStreaming: true,
      queuedMessages: { steering: ["a"], followUp: ["b"] },
      onRecallQueue() {},
    }),
  ));
  assert.match(two, /queued · 2/);
  assert.match(two, /chat-input-queue-header/);
  const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
  assert.match(css, /\.chat-input-queue \{[^}]*max-height: min\(180px,[^}]*overflow-y: auto;/);
  assert.match(css, /\.chat-input-queue-header \{[^}]*position: sticky;/);
  assert.match(two, />follow-up<\/span>/);
});

test("the dock ends in the ring, a near-full line above", () => {
  const render = (percent) => renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(ChatInput, {
      onSend() {}, onAbort() {}, isStreaming: false, onCompact() {},
      contextUsage: { percent, contextWindow: 1000000, tokens: percent * 10000 },
      onOpenSessionStats() {},
    })));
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
}

// === ChatInput.dormancy.test.mjs ===
{
const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { buildSlashCommandLayout, filterSlashCommands } = await jiti.import("./ChatInput.tsx");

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
}

// === ChatInput.extension-editor.test.mjs ===
{
const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
const file = ts.createSourceFile("ChatInput.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const methods = {};
function visit(node) {
  if (ts.isMethodDeclaration(node) && ["setText", "pasteText"].includes(node.name.getText(file))) {
    const name = node.name.getText(file);
    methods[name] = ts.transpileModule(`function ${node.getText(file)}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  }
  ts.forEachChild(node, visit);
}
visit(file);
function fixture(value = "old draft", withTextarea = true) {
  const edits = [];
  const textarea = { value, selectionStart: 2, selectionEnd: 5 };
  const scope = {
    textareaRef: { current: withTextarea ? textarea : null }, valueRef: { current: value },
    setValue(next) { scope.value = next; }, setCursorPosition() {}, setAtQuery() {},
    replaceTextareaRange(ta, start, end, text) {
      edits.push({ start, end, text });
      ta.value = ta.value.slice(0, start) + text + ta.value.slice(end);
      ta.selectionStart = ta.selectionEnd = start + text.length;
    },
  };
  return { scope, textarea, edits, ...Object.fromEntries(Object.entries(methods).map(([name, js]) => [name, new Function("scope", `with (scope) { ${js}; return ${name}; }`)(scope)])) };
}

test("extension replacement replaces all text in one native edit, including empty and long drafts", () => {
  const f = fixture("x".repeat(100000));
  f.setText("first");
  f.setText("last");
  f.setText("");
  assert.deepEqual(f.edits, [{ start: 0, end: 100000, text: "first" }, { start: 0, end: 5, text: "last" }, { start: 0, end: 4, text: "" }]);
  assert.equal(f.scope.value, "");
  assert.equal(f.scope.valueRef.current, "");
});

test("paste inserts verbatim at selection and empty paste leaves the selection alone", () => {
  const f = fixture("abcdef");
  f.pasteText("");
  assert.equal(f.edits.length, 0);
  assert.equal(f.textarea.selectionEnd, 5);
  f.pasteText("ONE");
  f.pasteText("TWO");
  assert.equal(f.scope.value, "abONETWOf");
});

test("editor calls before textarea mounting retain the last text and exact paste", () => {
  const f = fixture("old", false);
  f.setText("new");
  f.pasteText("!");
  assert.equal(f.scope.value, "new!");
});
}

// === ChatInput.focus.test.mjs ===
{
const { getDraft, setDraft, holdIssuedCommand, clearDraft } = await createJiti(import.meta.url).import("../lib/draft-store.ts");
const file = ts.createSourceFile("input.tsx", readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let command, effect;
function visit(node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(file) === "runBuiltinCommand") command = node.initializer.arguments[0];
  if (ts.isCallExpression(node) && node.expression.getText(file) === "useLayoutEffect" && node.arguments[1]?.getText(file) === "[builtinCommandPending]") effect = node.arguments[0];
  ts.forEachChild(node, visit);
}
visit(file);
const compile = (node, scope) => new Function("scope", `with(scope) { return ${ts.transpileModule(`(${node.getText(file)})`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText} }`)(scope);
function setup(focused = true) {
  const listeners = new Map(), body = {}, other = {};
  const document = { body, activeElement: body, querySelector: () => null, addEventListener: (k, fn) => listeners.set(k, fn), removeEventListener: (k) => listeners.delete(k) };
  let disabled = false, focuses = 0;
  const textarea = { isConnected: true, value: "/compact", selectionStart: 2, selectionEnd: 5, selectionDirection: "backward",
    focus: (options) => { assert.equal(disabled, false); assert.deepEqual(options, { preventScroll: true }); document.activeElement = textarea; focuses++; },
    setSelectionRange: (start, end, direction) => { textarea.selectionStart = start; textarea.selectionEnd = end; textarea.selectionDirection = direction; },
  };
  document.activeElement = focused ? textarea : other;
  const pending = Promise.withResolvers();
  const scope = { document, textareaRef: { current: textarea }, builtinCommandPending: false, builtinCommandPendingRef: { current: false }, builtinCommandFocusRef: { current: null },
    isEditing: false, attachedImages: [], quotes: [], attachedSkills: [], attachedImagesRef: { current: [] }, valueRef: { current: "/compact" },
    draftKeyRef: { current: undefined }, getBuiltinSlashCommand: () => true, holdIssuedCommand,
    canClearBuiltinCommandInput: () => false, clearInput() {}, onBuiltinCommand: () => pending.promise,
    setBuiltinCommandPending: (value) => { scope.builtinCommandPending = value; },
  };
  let cleanup;
  const commit = () => { cleanup?.(); disabled = scope.builtinCommandPending; if (disabled && document.activeElement === textarea) document.activeElement = body; cleanup = compile(effect, scope)(); };
  return { document, textarea, other, scope, commit, run: compile(command, scope), pending, listeners, focuses: () => focuses };
}
test("an issued built-in is absent from storage until the command finishes", async () => {
  const c = setup();
  const stored = new Map();
  const previous = globalThis.window;
  globalThis.window = { sessionStorage: { getItem: (key) => stored.get(key), setItem: (key, value) => stored.set(key, value), removeItem: (key) => stored.delete(key) } };
  const key = "builtin-session";
  try {
    c.scope.draftKeyRef.current = key;
    setDraft(key, { value: "/compact", images: [] });
    const request = c.run("/compact");
    assert.equal(stored.size, 0);
    assert.equal(getDraft(key).value, "/compact");
    c.pending.resolve({ handled: true, error: "rejected" });
    await request;
    assert.equal(JSON.parse(stored.get(`pi-chat-draft:${key}`)).value, "/compact");
  } finally {
    clearDraft(key);
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
});

test("unlock restores focus and selection only after the enabling commit, including a failed command", async () => {
  const c = setup(); const request = c.run("/compact"); c.commit();
  c.textarea.selectionStart = c.textarea.selectionEnd = 0;
  c.pending.reject(new Error("failed")); await assert.rejects(request, /failed/);
  assert.equal(c.focuses(), 0); c.commit();
  assert.equal(c.document.activeElement, c.textarea);
  assert.deepEqual([c.textarea.selectionStart, c.textarea.selectionEnd, c.textarea.selectionDirection], [2, 5, "backward"]);
  c.document.activeElement = c.document.body; c.commit(); assert.equal(c.focuses(), 1);
});
for (const scenario of ["pointer", "tab", "focus moved", "modal", "unmounted", "not focused"]) test(`unlock does not steal focus: ${scenario}`, async () => {
  const c = setup(scenario !== "not focused"); const request = c.run("/compact"); c.commit();
  if (scenario === "pointer") c.listeners.get("pointerdown")({ target: c.document.body });
  if (scenario === "tab") c.listeners.get("keydown")({ key: "Tab" });
  if (scenario === "focus moved") { c.document.activeElement = c.other; c.listeners.get("focusin")({ target: c.other }); c.document.activeElement = c.document.body; }
  if (scenario === "modal") c.document.querySelector = () => ({});
  if (scenario === "unmounted") c.textarea.isConnected = false;
  c.pending.resolve({ handled: true }); await request; c.commit(); assert.equal(c.focuses(), 0);
});
}

// === ChatInput.readonly.test.mjs ===
{
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, jsx: { runtime: "automatic" } });
const { ChatInput } = await jiti.import("./ChatInput.tsx");
const { BranchTreeList } = await jiti.import("./BranchNavigator.tsx");
const { I18nProvider } = await jiti.import("../hooks/useI18n.tsx");
const noop = () => {};
function render(component, props) {
  return renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(component, props)));
}
test("disabled composer renders a disabled fieldset covering all controls and a locked model picker", () => {
  const props = { disabled: true, onSend: noop, onAbort: noop, isStreaming: false,
    model: { provider: "p", modelId: "m" }, modelList: [{ provider: "p", id: "m", name: "Model" }],
    onModelChange: noop, onThinkingLevelChange: noop, onToolPresetChange: noop, onCompact: noop,
  };
  const html = render(ChatInput, props);
  assert.match(html, /^<fieldset disabled=""/);
  assert.match(html, /<button[^>]*role="combobox"[^>]*disabled=""/);
  assert.ok(html.indexOf('aria-label="Change reasoning level"') < html.lastIndexOf("</fieldset>"));
  assert.ok(html.includes('aria-label="More controls"'));
  const live = render(ChatInput, { ...props, disabled: false });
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
}
