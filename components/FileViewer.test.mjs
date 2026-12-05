import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium } from "playwright";
import reactSyntaxHighlighter from "react-syntax-highlighter";
import { fileURLToPath } from "node:url";
import { jitiJsx } from "../lib/__fixtures__/test-helpers.mjs";

const { FileViewer, DiffView, hasTextPreview, sourceRendering } = await jitiJsx.import("@/components/FileViewer.tsx");
const { FileTextEditor } = await jitiJsx.import("@/components/FileTextEditor.tsx");
const { startFileDraft, getFileDraft, endFileDraft } = await jitiJsx.import("@/lib/file-drafts.ts");
const { I18nProvider } = await jitiJsx.import("@/hooks/useI18n.tsx");
const h = React.createElement;
const i18n = { t: key => key, locale: "en" };

// Effects run after rendering the imported component; no source is compiled or rewritten by the test.
function mount(render) {
  const react = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const states = [];
  let cursor, effects, dirty, tree;
  const slot = (make) => states[cursor++] ?? (states[cursor - 1] = make());
  const effect = (run, deps) => {
    const state = slot(() => ({}));
    if (!deps || !state.deps || deps.some((value, i) => value !== state.deps[i])) effects.push(() => {
      state.cleanup?.(); state.deps = deps; state.cleanup = run();
    });
  };
  const memo = (calculate, deps) => {
    const state = slot(() => ({}));
    if (!deps || !state.deps || deps.some((value, i) => value !== state.deps[i])) {
      state.value = calculate(); state.deps = deps;
    }
    return state.value;
  };
  const dispatcher = {
    useContext: () => i18n, useId: () => "editor-hint", useMemo: memo, useCallback: (fn, deps) => memo(() => fn, deps),
    useRef: current => slot(() => ({ current })), useEffect: effect, useLayoutEffect() {},
    useState(initial) {
      const state = slot(() => ({ value: typeof initial === "function" ? initial() : initial }));
      state.set ??= update => {
        const value = typeof update === "function" ? update(state.value) : update;
        if (!Object.is(value, state.value)) { state.value = value; dirty = true; }
      };
      return [state.value, state.set];
    },
  };
  function update(props) {
    do {
      cursor = 0; effects = []; dirty = false;
      const previous = react.H;
      react.H = dispatcher;
      try { tree = render(props); } finally { react.H = previous; }
      effects.forEach(run => run());
    } while (dirty);
    return tree;
  }
  return { update, close: () => { states.forEach(state => state.cleanup?.()); states.length = 0; } };
}

test("cached settings paint immediately and ignore an old scope's late reply and reload", async t => {
  const { useCachedResource } = await jitiJsx.import("@/hooks/useCachedResource.ts");
  const { getJson } = await jitiJsx.import("@/lib/settings-cache.ts");
  const pending = new Map();
  const fetch = t.mock.method(globalThis, "fetch", url => {
    const request = Promise.withResolvers();
    pending.set(url, request);
    return request.promise;
  });
  const settle = async (url, name) => {
    pending.get(url).resolve(Response.json({ name }));
    await new Promise(setImmediate);
  };
  const cached = getJson("/one");
  await settle("/one", "cached");
  await cached;
  const resource = mount(url => useCachedResource(url));
  t.after(() => resource.close());
  const first = resource.update("/one");
  assert.deepEqual([first.data.name, first.loading], ["cached", false]);
  resource.update("/two");
  await settle("/two", "current");
  await settle("/one", "stale");
  assert.equal(await first.reload(), undefined);
  assert.equal(fetch.mock.callCount(), 3);
  assert.equal(resource.update("/two").data.name, "current");
});

test("the editor keeps native input, saves with Ctrl+S, and releases Tab on Escape", (t) => {
  const path = "/a";
  startFileDraft(path, { text: "a", base: "1", returnMode: "source" });
  t.after(() => endFileDraft(path));
  let saves = 0;
  const { props: { children: [hint, { props }] } } = mount(FileTextEditor).update({
    filePath: path, draft: getFileDraft(path), keyboardHint: "Escape releases Tab", onSave: () => saves++,
  });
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
  assert.equal(getFileDraft(path).text, "a  ");
  assert.equal(key("Escape"), true);
  assert.equal(key("Tab"), false);
  props.onFocus();
  assert.equal(key("Tab"), true);
  assert.equal(saves, 0);
  assert.equal(key("s", { ctrlKey: true }), true);
  assert.equal(saves, 1);
});

function find(node, predicate) {
  if (!React.isValidElement(node)) return;
  if (predicate(node)) return node;
  for (const child of React.Children.toArray(node.props.children)) {
    const match = find(child, predicate);
    if (match) return match;
  }
}

for (const [filePath, tag] of [["image.png", "img"], ["audio.mp3", "audio"], ["movie.mp4", "video"], ["report.pdf", "iframe"], ["report.docx", "iframe"]]) {
  test(`${filePath} reuses its preview until a watched change, and gets a new URL on reopen`, async (t) => {
    const connections = [];
    class NativeWatch extends EventTarget {
      constructor() { super(); connections.push(this); }
      close() { this.closed = true; }
    }
    const previous = globalThis.EventSource;
    globalThis.EventSource = NativeWatch;
    const viewer = mount(props => {
      const element = FileViewer(props);
      return element.type(element.props).props.children;
    });
    t.after(() => { viewer.close(); globalThis.EventSource = previous; });
    t.mock.method(globalThis, "fetch", async () => ({ json: async () => ({ size: 100 }) }));
    const event = (type, version) => {
      assert.equal(connections.at(-1).closed, undefined);
      connections.at(-1).dispatchEvent(new MessageEvent(type, { data: JSON.stringify({ version, size: 100 }) }));
    };
    const read = async (watchEnabled = true) => {
      const props = { filePath, watchEnabled, sourceSessionId: "fixture", pdfPage: 3 };
      viewer.update(props);
      await new Promise(setImmediate);
      const tree = viewer.update(props);
      const node = find(tree, node => node.type === tag || (tag === "iframe" && typeof node.type === "function" && "sandbox" in node.props));
      const media = node.type === tag ? node : node.type(node.props);
      return [media.props.src, media.key, media.props.sandbox];
    };
    const first = await read();
    assert.match(first[0], /sessionId=fixture/);
    if (filePath.endsWith("pdf")) assert.ok(first[0].endsWith("#page=3"));
    if (filePath.endsWith("docx")) assert.equal(first[2], "allow-same-origin");
    event("connected", "v1");
    assert.deepEqual(await read(), first);
    event("connected", "v1");
    assert.deepEqual(await read(), first);
    assert.deepEqual(await read(false), first);
    assert.equal(connections.at(-1).closed, true);
    await read();
    event("connected", "v1");
    assert.deepEqual(await read(), first);
    event("connected", "v2");
    const reconnected = await read();
    assert.notEqual(reconnected[0], first[0]);
    event("change", "v3");
    const written = await read();
    assert.notEqual(written[0], reconnected[0]);
    event("connected", "v3");
    assert.deepEqual(await read(), written);
    viewer.close();
    assert.notEqual((await read())[0], written[0]);
  });
}

test("CSV/TSV preview a loaded prefix; HTML obeys its cap and Markdown needs a complete read", () => {
  const partial = { truncated: true, size: 6 * 1024 * 1024 }, oversized = { ...partial, size: 12 * 1024 * 1024 };
  for (const [language, delimited, data, expected] of [
    ["text", true, partial, true], ["html", false, partial, true], ["html", false, oversized, false],
    ["html", false, { ...oversized, truncated: false }, true], ["markdown", false, partial, false], ["markdown", false, null, true],
  ]) assert.equal(hasTextPreview(language, delimited, data), expected);
  for (const mode of ["diff", "preview", "source"]) assert.equal(sourceRendering(mode, false, false, 1_001, 12), "lightweight");
  assert.equal(sourceRendering("source", false, false, 1_000, 128 * 1024), "highlighted");
  assert.equal(sourceRendering("source", false, false, 1, 128 * 1024 + 1), "lightweight");
  assert.equal(sourceRendering("diff", true, false, 2_000, 0), null);
  assert.equal(sourceRendering("preview", false, true, 2_000, 0), null);
});

const patchOf = (lines, text = "wide line") => `--- a/file\n+++ b/file\n@@ -0,0 +1,${lines} @@\n${(`+${text}\n`).repeat(lines)}`;

test("diff pages retain bounded rows and sticky gutters in both layouts", () => {
  const props = { language: "typescript", prismReady: true };
  for (const split of [false, true]) {
    const diff = mount(DiffView);
    const render = (patch, extra) => diff.update({ ...props, patch, split, ...extra });
    const patch = patchOf(1_200);
    for (const [count, action] of [[400, "diff.showMore"], [800, "diff.showAll"], [1_201, null]]) {
      const [, rows, footer] = render(patch).props.children;
      assert.equal(rows.length, count);
      if (action) find(footer, node => node.props.children === action).props.onClick();
      else assert.equal(footer, false);
    }
    assert.equal(render(patchOf(1_201)).props.children[1].length, 400);
    assert.equal(render(patchOf(799)).props.children[2], false);
    for (const count of [1, 1_000, 1_001]) {
      const row = render(patchOf(count)).props.children[1][1];
      const line = split ? row.props.children[1] : row;
      const gutter = line.props.children[0];
      assert.equal(gutter.props.style.position, count < 1_000 ? "sticky" : undefined);
      if (count === 1) {
        assert.equal(gutter.props.style.left, 0);
        assert.equal(gutter.props.style.background, "var(--bg)");
        if (!split) assert.equal(line.props.children[1].props.style.left, gutter.props.style.width);
      }
    }
    for (const [patch, extra, expected] of [[patchOf(1), {}, "object"], [patchOf(1), { prismReady: false }, "string"], [patchOf(1), { language: "text" }, "string"], [patchOf(1, "中".repeat(50_000)), {}, "string"]]) {
      const line = find(render(patch, extra), node => node.props.className === "file-diff-line-content" && node.props.children !== "\u00a0");
      assert.equal(typeof line.props.children, expected);
    }
  }
});

test("Markdown table tokens render inline and terminal blocks have no bottom margin", async t => {
  const browser = await chromium.launch().catch(() => null);
  if (!browser) return t.skip("no Playwright Chromium installed");
  t.after(() => browser.close());
  const page = await browser.newPage();
  const html = renderToStaticMarkup(h(reactSyntaxHighlighter.Prism, { language: "markdown" }, "| A | B |\n| --- | --- |\n| x | y |"));
  await page.setContent(`${html}<div class="markdown-body"><ul><li><ul><li><div id="end">end</div></li></ul></li></ul></div>`);
  await page.addStyleTag({ path: fileURLToPath(new URL("../app/globals.css", import.meta.url)) });
  assert.equal(await page.locator("span.token.table").first().evaluate(node => getComputedStyle(node).display), "inline");
  assert.equal(await page.locator("#end").evaluate(node => getComputedStyle(node).marginBottom), "0px");
});

test("the document and native player markup retains its accessible defaults", () => {
  const render = path => renderToStaticMarkup(h(I18nProvider, null, h(FileViewer, { filePath: path })));
  assert.match(render("voice.mp3"), /<audio controls="" preload="metadata"/);
  assert.match(render("clip.mp4"), /<video controls="" playsInline="" preload="metadata"/);
  assert.match(render("report.docx"), /<iframe[^>]+sandbox="allow-same-origin"[^>]+title="Preview report.docx"/);
});
