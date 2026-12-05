import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React from "react";
import ts from "typescript";
import { renderToStaticMarkup } from "react-dom/server";
import reactSyntaxHighlighter from "react-syntax-highlighter";

// === FileViewer.test.mjs ===
{
const source = await readFile(new URL("./FileViewer.tsx", import.meta.url), "utf8");

test("the editor keeps native input, saves with Ctrl+S, and releases Tab on Escape", async () => {
  const { createJiti } = await import("jiti");
  const jiti = createJiti(import.meta.url);
  const { indentEdit, detectIndentUnit } = await jiti.import("../lib/text-editor.ts");
  const editor = await readFile(new URL("./FileTextEditor.tsx", import.meta.url), "utf8");
  const code = editor.replace(/^import .*$/gm, "").replace("export function", "function");
  const js = ts.transpileModule(code, { compilerOptions: { jsx: ts.JsxEmit.React } }).outputText;
  const writes = [];
  let saves = 0;
  const render = new Function("React", "document", "useMemo", "useRef", "useEffect", "useId", "setFileDraftText", "indentEdit", "detectIndentUnit", js + "\nreturn FileTextEditor;")(
    React, { execCommand: () => false }, (fn) => fn(), (current) => ({ current }), () => {}, () => "editor-hint",
    (_, value) => writes.push(value), indentEdit, detectIndentUnit,
  );
  const { props: { children: [hint, editorField] } } = render({ filePath: "/a", draft: { text: "a", original: "a", revision: 1 }, keyboardHint: "Escape releases Tab", onSave: () => { saves++; } });
  const { props } = editorField;
  assert.equal(props["aria-describedby"], hint.props.id);
  assert.equal(hint.props.children, "Escape releases Tab");
  assert.equal(props.defaultValue, "a");
  assert.equal(props.value, undefined);
  const textarea = {
    value: "a", selectionStart: 1, selectionEnd: 1,
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
    setRangeText(text, start, end) { this.value = this.value.slice(0, start) + text + this.value.slice(end); },
  };
  const key = (key, modifiers) => {
    let prevented = false;
    props.onKeyDown({ key, currentTarget: textarea, nativeEvent: {}, preventDefault: () => { prevented = true; }, stopPropagation() {}, ...modifiers });
    return prevented;
  };
  assert.equal(key("Tab"), true);
  assert.deepEqual(writes, ["a  "]);
  assert.equal(key("Escape"), true);
  assert.equal(key("Tab"), false);
  assert.equal(saves, 0);
  props.onFocus();
  assert.equal(key("Tab"), true);
  assert.equal(key("s", { ctrlKey: true }), true);
  assert.equal(saves, 1);
});

function previewHarness(name, filePath) {
  const file = ts.createSourceFile("FileViewer.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const functions = [name, "getFileApiUrl", "usePreviewUrl", "parseWatchVersion", "formatSize", "formatDuration"];
  const code = file.statements.filter((node) =>
    (ts.isFunctionDeclaration(node) && functions.includes(node.name?.text))
    || (ts.isVariableStatement(node) && node.declarationList.declarations.some((d) => d.name.getText(file) === "previewVersion")),
  ).map((node) => node.getText(file)).join("\n");
  let slots = [], cursor = 0, effects = [], dirty = false;
  let props = { filePath, watchEnabled: true };
  const document = new EventTarget();
  const sources = [];
  const changed = (previous, next) => !previous || next.some((value, i) => value !== previous[i]);
  const bindings = {
    React, document, MediaToolbar: "toolbar", ImagePreview: "image-preview", DOCX_PREVIEW_MAX_BYTES: 10 * 1024 * 1024,
    useI18n: () => ({ t: (key) => key }),
    getFileName: (path) => path.split("/").pop(), getFileExt: (path) => path.split(".").pop(),
    encodeFilePathForApi: (path) => path,
    fetch: async () => ({ json: async () => ({ size: 100 }) }),
    EventSource: class extends EventTarget {
      constructor() { super(); sources.push(this); }
      close() { this.closed = true; }
    },
    useState(initial) {
      const index = cursor++;
      slots[index] ??= { value: typeof initial === "function" ? initial() : initial };
      return [slots[index].value, (update) => {
        const next = typeof update === "function" ? update(slots[index].value) : update;
        if (!Object.is(next, slots[index].value)) { slots[index].value = next; dirty = true; }
      }];
    },
    useRef(value) { const index = cursor++; return slots[index] ??= { current: value }; },
    useMemo(calculate, deps) {
      const index = cursor++;
      if (changed(slots[index]?.deps, deps)) slots[index] = { value: calculate(), deps };
      return slots[index].value;
    },
    useEffect(effect, deps) {
      const index = cursor++;
      if (changed(slots[index]?.deps, deps)) effects.push(() => {
        slots[index]?.cleanup?.();
        slots[index] = { deps, cleanup: effect() };
      });
    },
  };
  const output = ts.transpileModule(`${code}\nreturn ${name};`, { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } }).outputText;
  const viewer = new Function(...Object.keys(bindings), output)(...Object.values(bindings));
  let tree;
  const render = () => {
    do {
      cursor = 0; dirty = false; effects = [];
      tree = viewer(props);
      effects.forEach((effect) => effect());
    } while (dirty);
  };
  const findMedia = (node) => {
    if (!node || typeof node !== "object") return;
    if (["img", "audio", "video", "iframe"].includes(node.type)) return node;
    for (const child of React.Children.toArray(node.props?.children)) {
      const found = findMedia(child);
      if (found) return found;
    }
  };
  return {
    async flush(nextProps) {
      props = { ...props, ...nextProps };
      render();
      await new Promise((resolve) => setImmediate(resolve));
      render();
      const media = findMedia(tree);
      return { src: media.props.src, key: media.key };
    },
    visible() { document.visibilityState = "visible"; document.dispatchEvent(new Event("visibilitychange")); },
    event(type, version) {
      const watch = sources.at(-1);
      assert.ok(!watch.closed);
      watch.dispatchEvent(new MessageEvent(type, { data: JSON.stringify({ version, size: 100 }) }));
    },
    unmount() { slots.forEach((slot) => slot.cleanup?.()); slots = []; },
  };
}

for (const [name, path] of [["ImageViewer", "image.png"], ["AudioViewer", "audio.mp3"], ["VideoViewer", "movie.mp4"], ["DocumentViewer", "report.pdf"], ["DocumentViewer", "report.docx"]]) {
  test(`${name} ${path} preserves its URL/key until the file changes, including hidden and reopened previews`, async () => {
    const viewer = previewHarness(name, path);
    const first = await viewer.flush();
    viewer.event("connected", "version-1");
    assert.deepEqual(await viewer.flush(), first, "first watch connection only refreshes metadata");
    viewer.visible();
    assert.deepEqual(await viewer.flush(), first, "returning to the page must not reset playback/reading");
    viewer.event("connected", "version-1");
    assert.deepEqual(await viewer.flush(), first, "unchanged reconnect must keep the React key");
    await viewer.flush({ watchEnabled: false });
    viewer.visible();
    assert.deepEqual(await viewer.flush(), first, "hidden mounted previews must not reload on visibility");
    await viewer.flush({ watchEnabled: true });
    viewer.event("connected", "version-1");
    assert.deepEqual(await viewer.flush(), first, "resuming an unchanged watch keeps its URL");
    viewer.event("connected", "version-2");
    const changed = await viewer.flush();
    assert.notEqual(changed.src, first.src, "a changed connected version reloads the preview");
    viewer.event("change", "version-3");
    const written = await viewer.flush();
    assert.notEqual(written.src, changed.src, "a live file change reloads the preview");
    viewer.event("connected", "version-3");
    assert.deepEqual(await viewer.flush(), written, "reconnect after a delivered change does not reload twice");
    viewer.unmount();
    assert.notEqual((await viewer.flush()).src, written.src, "reopening still gets a page-unique URL");
    viewer.unmount();
  });
}

test("lightweight source rows are skipped for highlighted, diff, and preview views", () => {
  // Execute the source-view calculations without mounting the file-fetching component.
  const file = ts.createSourceFile("FileViewer.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const viewer = file.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "TextFileViewer");
  const calculations = viewer.body.statements.filter((node) =>
    ts.isVariableStatement(node) && node.declarationList.declarations.some((declaration) =>
      ["isDelimitedTable", "viewerContent", "sourceLines", "language", "isHtml", "isMarkdown", "hasPreview", "effectiveDisplayMode", "useLightweightSource", "lightweightSourceLines"].includes(declaration.name.getText(file)),
    ),
  ).map((node) => node.getText(file)).join("\n");
  const chunking = file.statements.filter((node) =>
    (ts.isFunctionDeclaration(node) && node.name?.text === "chunkSourceLines")
    || (ts.isVariableStatement(node) && node.declarationList.declarations.some((declaration) => declaration.name.getText(file) === "SOURCE_CHUNK_LINES")),
  ).map((node) => node.getText(file)).join("\n");
  const { outputText } = ts.transpileModule(`
    return (data, displayMode, hasGitDiff = false, isDeletedDiff = false, wrapLines = false, filePath = "/tmp/file.txt") => {
      const getFileLanguage = () => "text";
      const isDelimitedTablePath = (path) => /\.(csv|tsv)$/i.test(path);
      const SOURCE_HIGHLIGHT_MAX_LINES = 1_000;
      const SOURCE_HIGHLIGHT_MAX_BYTES = 128 * 1024;
      const FILE_LINE_NUMBER_STYLE = {};
      ${chunking}
      ${calculations}
      return lightweightSourceLines && lightweightSourceLines.flatMap((chunk) => {
        // Rows are grouped so the browser can skip offscreen wrapped chunks.
        if (chunk.props.className !== "file-source-chunk" || chunk.props.children.length > SOURCE_CHUNK_LINES) throw new Error("bad chunk");
        return chunk.props.children;
      });
    };
  `, { compilerOptions: { jsx: ts.JsxEmit.React } });
  const render = new Function("React", "useMemo", outputText)(React, (calculate) => calculate());
  const large = { content: "line\n".repeat(1_000), language: "text" };

  assert.equal(render({ ...large, content: "line\n".repeat(999) }, "source"), null);
  assert.equal(render(large, "diff", true), null);
  assert.equal(render(large, "source", true, true), null);
  for (const language of ["html", "markdown"]) {
    assert.equal(render({ ...large, language }, "preview"), null);
  }
  // A CSV/TSV table previews a loaded prefix too; markdown waits for the whole file.
  assert.equal(render({ ...large, truncated: true }, "preview", false, false, false, "/tmp/data.csv"), null);
  assert.equal(render({ ...large, language: "markdown", truncated: true }, "preview").length, 1_001);
  for (const mode of ["source", "diff", "preview"]) {
    const rows = render(large, mode);
    assert.equal(rows.length, 1_001, `${mode} must retain its source fallback`);
    assert.equal(rows[0].props["data-line-number"], 1);
    const gutter = rows[0].props.children[0];
    assert.equal(gutter.props["data-line-number"], 1);
    assert.equal(gutter.props["aria-hidden"], "true");
    assert.equal(gutter.props.children, undefined);
    assert.equal(rows[0].props.children[1].props.children, "line");
  }
  assert.equal(render(large, "source", false, false, true)[0].props.children[1].props.style.whiteSpace, "pre-wrap");
  assert.equal(render({ content: "x", language: "text", size: 128 * 1024 + 1 }, "source").length, 1);
});

test("highlighted and bounded diff gutters stay pinned with matching line boxes", () => {
  const file = ts.createSourceFile("FileViewer.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const names = ["FILE_CODE_STYLE", "FILE_LINE_NUMBER_STYLE", "FILE_PINNED_LINE_NUMBER_STYLE", "FILE_DIFF_LINE_NUMBER_STYLE", "SOURCE_HIGHLIGHT_MAX_LINES", "SOURCE_HIGHLIGHT_MAX_BYTES"];
  const declarations = names.map((name) => file.statements.find((node) =>
    ts.isVariableStatement(node) && node.declarationList.declarations.some((d) => d.name.getText(file) === name),
  ).getText(file)).join("\n");
  const evaluate = (code, bindings = {}) => new Function(...Object.keys(bindings), ts.transpileModule(code, {
    compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
  }).outputText)(...Object.values(bindings));
  const [code, gutter, pinned, diffGutter, maxRows] = evaluate(`${declarations}\nreturn [${names.join(",")}];`);
  assert.equal(pinned.position, "sticky");
  assert.equal(pinned.left, 0);
  assert.equal(pinned.zIndex, 1);
  // Same surface as the code (no tinted strip or rule), opaque in both themes while pinned.
  assert.equal(pinned.background, "var(--bg)", "opaque surface follows both themes");
  assert.equal(pinned.borderRight, undefined);
  assert.equal(gutter.position, undefined, "large plain fallback remains unpinned");
  assert.equal(diffGutter.boxSizing, "border-box", "40px offsets include padding and borders");
  // Font sizes differ intentionally, but their line boxes must not drift at any chat zoom.
  const pixels = (value, offset) => evaluate(`return ${value.replace(/var\(--chat-font-size-offset, 0px\)/g, `${offset}px`).replaceAll("calc", "").replaceAll("px", "")};`);
  for (const offset of [-2, 0, 4]) assert.equal(pixels(gutter.lineHeight, offset), pixels(code.fontSize, offset) * code.lineHeight);

  let highlightedGutter;
  file.forEachChild(function visit(node) {
    if (ts.isJsxAttribute(node) && node.name.getText(file) === "lineNumberStyle") highlightedGutter = node.initializer.expression.getText(file);
    node.forEachChild(visit);
  });
  assert.equal(evaluate(`return ${highlightedGutter};`, { FILE_PINNED_LINE_NUMBER_STYLE: pinned }), pinned);
  assert.match(source, /overflow: "visible"/, "the viewer, not the pre, must own scrolling");

  const diffView = file.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "DiffView").getText(file);
  let pageState;
  const render = (rowCount, props = {}) => evaluate(`${declarations}\nreturn (${diffView})({ patch: "", split: false, ...props });`, {
    props,
    TextEncoder,
    DiffLineCode: "highlighted-code",
    React,
    useMemo: (fn) => fn(),
    useI18n: () => ({ t: (key) => key }),
    useState: (init) => [pageState ??= init, (next) => { pageState = next; }],
    diffMetadataLines: () => [],
    useLayoutEffect: () => {},
    useRef: () => ({ current: null }),
    parseUnifiedPatch: () => [{ rows: Array.from({ length: rowCount }, () => ({ type: "line", left: { type: "empty", text: "", lineNo: null }, right: { type: "added", text: "wide line", lineNo: 1 } })) }],
  });
  assert.equal(render(800).props.children[1].length, 800);
  assert.equal(render(800).props.children[2], false);
  for (const split of [false, true]) {
    pageState = undefined;
    for (const [expected, action] of [[400, "diff.showMore"], [800, "diff.showAll"], [1201, null]]) {
      const [, rows, footer] = render(1201, { split }).props.children;
      assert.equal(rows.length, expected);
      if (action) footer.props.children.find((child) => child?.props?.children === action).props.onClick();
      else assert.equal(footer, false);
    }
    assert.equal(render(1201, { split, patch: "next" }).props.children[1].length, 400);
  }
  const lineContent = (props, count = 1) => render(count, props).props.children[1][0].props.children[3].props.children;
  const highlightProps = { language: "typescript", prismReady: true, isDark: true, wrapLines: true };
  const wide = render(1, { ...highlightProps, split: true, wrapLines: false });
  assert.equal(wide.props.style.width, "100%");
  const [filler, addition] = wide.props.children[1][0].props.children;
  assert.equal(filler.props.children[0].props.children, null);
  assert.equal(addition.props.children[0].props.children, 1);
  assert.equal(addition.props.children[3].props.children.props.wrapLines, true);
  assert.equal(lineContent(highlightProps).type, "highlighted-code");
  assert.equal(lineContent(highlightProps).props.wrapLines, true);
  for (const props of [{ ...highlightProps, prismReady: false }, { ...highlightProps, language: "text" }, { ...highlightProps, patch: "x".repeat(128 * 1024 + 1) }, { ...highlightProps, patch: "中".repeat(50_000) }]) {
    assert.equal(lineContent(props), "wide line");
  }
  assert.equal(lineContent(highlightProps, maxRows + 1), "wide line");
  for (const rowCount of [maxRows, maxRows + 1]) {
    const tree = render(rowCount);
    assert.equal(tree.props.style.width, "max-content");
    const row = tree.props.children[1][0];
    assert.equal(row.props.style.minWidth, "100%");
    const [oldNumber, newNumber] = row.props.children;
    assert.equal(oldNumber.props.style.position, rowCount === maxRows ? "sticky" : undefined);
    assert.equal(newNumber.props.style.position, rowCount === maxRows ? "sticky" : undefined);
    if (rowCount === maxRows) {
      assert.equal(oldNumber.props.style.left, 0);
      assert.equal(newNumber.props.style.left, oldNumber.props.style.width);
    }
  }
});
}

// === FileViewer.state.test.mjs ===
{
const source = await readFile(new URL("./FileViewer.tsx", import.meta.url), "utf8");
const cssSource = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
const { Prism: SyntaxHighlighter } = reactSyntaxHighlighter;

function functionBlock(name, nextName) {
  const start = source.indexOf(`function ${name}(`);
  const end = nextName ? source.indexOf(`function ${nextName}(`, start) : source.length;
  assert.notEqual(start, -1, `${name} not found`);
  assert.notEqual(end, -1, `${nextName} not found after ${name}`);
  return source.slice(start, end);
}

for (const [name, nextName] of [
  ["ImageViewer", "formatDuration"],
  ["AudioViewer", "VideoViewer"],
  ["VideoViewer", "DocumentViewer"],
  ["DocumentViewer", "FileViewer"],
]) {
  test(`${name} pauses its watcher and synchronizes after connecting`, () => {
    const block = functionBlock(name, nextName);
    const guard = block.indexOf("if (!watchEnabled) return;");
    const eventSource = block.indexOf("new EventSource", guard);
    const synchronize = block.indexOf("synchronize(seen !== undefined && seen !== version);", eventSource);

    assert.ok(guard >= 0, "watchEnabled guard missing");
    assert.ok(eventSource > guard, "EventSource created before watchEnabled guard");
    assert.ok(synchronize > eventSource, "connected synchronization missing");
    // The first connect would load the file twice; a reconnect or resumed watch reloads only a changed file.
    assert.match(block, /if \(reload\) setBust/);
    assert.match(block, /seenVersionRef\.current = d\.version \?\? null;/);
    assert.match(block, /\}, \[[^\]]*watchEnabled[^\]]*\]\);/);
  });
}

test("CSV/TSV files preview as a table while truncated, ahead of the source fallback", () => {
  const block = functionBlock("TextFileViewer", null);
  const start = block.indexOf("  const hasPreview = ");
  const statement = block.slice(start, block.indexOf(";\n", start) + 1);
  const hasPreview = new Function("data", "isHtml", "isMarkdown", "isDelimitedTable", "HTML_PREVIEW_MAX_BYTES", `${statement}\nreturn hasPreview;`);
  const cap = 10 * 1024 * 1024;
  const partial = { truncated: true, size: 6 * 1024 * 1024 };
  // A truncated table previews its prefix; HTML previews whole up to the cap; markdown waits.
  assert.equal(hasPreview(partial, false, false, true, cap), true);
  assert.equal(hasPreview(partial, true, false, false, cap), true);
  assert.equal(hasPreview({ ...partial, size: cap + 1 }, true, false, false, cap), false);
  assert.equal(hasPreview({ truncated: false, size: cap + 1 }, true, false, false, cap), true);
  assert.equal(hasPreview(partial, false, true, false, cap), false);
  assert.equal(hasPreview({ truncated: false, size: 1 }, false, true, false, cap), true);
  const branch = block.indexOf(") : isDelimitedTable && effectiveDisplayMode === \"preview\" ? (");
  assert.notEqual(branch, -1);
  assert.ok(branch < block.indexOf(") : useLightweightSource ? ("), "table branch must come before the source fallback");
  assert.match(block.slice(branch, branch + 400), /<DelimitedTable[\s\S]*complete=\{!data\?\.truncated\}[\s\S]*scrollRef=\{contentRef\}/);
});

test("markdown table tokens stay inline despite Tailwind's table utility", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      SyntaxHighlighter,
      { language: "markdown" },
      "| Name | Desc |\n| --- | --- |\n| A | first |",
    ),
  );

  assert.match(html, /class="token table[ "]/);
  assert.match(cssSource, /span\.token\.table\s*\{[^}]*display:\s*inline;/);
});
}
