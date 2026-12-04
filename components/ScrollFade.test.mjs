import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { chromium } from "playwright";

const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
const block = (selector) => css.slice(css.indexOf(selector)).match(/\{([^}]+)\}/)[1];
const fades = css.slice(css.indexOf("@supports (animation-timeline: scroll(self block))"), css.indexOf("/* react-markdown output styles */"));

test("scroll fades use zero-initialized lengths and guarded, 16px scroll timelines", () => {
  for (const edge of ["start", "end"]) {
    const property = block(`@property --scroll-fade-${edge}`);
    assert.match(property, /syntax: "<length>"/);
    assert.match(property, /inherits: false/);
    assert.match(property, /initial-value: 0px/);
    assert.match(css, new RegExp(`@keyframes scroll-fade-${edge} \\{\\s*from \\{ --scroll-fade-${edge}: ${edge === "start" ? "0px" : "16px"}; \\}\\s*to \\{ --scroll-fade-${edge}: ${edge === "start" ? "16px" : "0px"};`));
  }
  const active = block("@property --scroll-fade-active");
  assert.match(active, /syntax: "<number>"/);
  assert.match(active, /inherits: false/);
  assert.match(active, /initial-value: 0/);
  assert.match(css, /@keyframes scroll-fade-active \{\s*from, to \{ --scroll-fade-active: 1; \}/);
  assert.match(fades, /and \(animation-range: 0px 16px\)/);
  assert.match(fades, /animation-fill-mode: both/);
  assert.match(fades, /animation-range: 0px 16px, calc\(100% - 16px\) 100%, 0px calc\(100% \+ 9999px\)/);
  assert.match(fades, /animation-timeline: scroll\(self block\)/);
  assert.match(fades, /animation-timeline: scroll\(self inline\)/);
  for (const direction of ["bottom", "right"]) {
    assert.ok(fades.includes(`linear-gradient(to ${direction}, transparent, #000 calc(var(--scroll-fade-start) * var(--scroll-fade-active)), #000 calc(100% - var(--scroll-fade-end) * var(--scroll-fade-active)), transparent)`));
  }
  assert.equal(block(".chat-scroll-fade {"), "\n  mask-image: linear-gradient(to bottom, #000 calc(100% - 16px), transparent);\n");
});

test("code blocks scroll sideways like tables, with the same horizontal mask", () => {
  assert.match(fades, /\.markdown-code-block pre,\n  \.markdown-table-wrap \{\n    --scroll-fade-gutter: 0px;/);
  assert.match(fades, /\.markdown-code-block pre,\n      \.markdown-table-wrap \{ --scroll-fade-gutter: 5px; \}/);
  assert.match(block(".markdown-code-line-text {"), /white-space: pre;/);
  assert.doesNotMatch(block(".markdown-code-line-text {"), /wrap/);
});

test("scroll fades clear when overflow disappears via fit/wrap toggle or viewport resize", async (t) => {
  const browser = await chromium.launch().catch(() => null);
  if (!browser) return t.skip("no Playwright Chromium installed");
  t.after(() => browser.close());

  const page = await browser.newPage({ viewport: { width: 350, height: 800 }, deviceScaleFactor: 2 });
  const rawCss = css.replace(/@import[^;]+;/g, "");
  await page.setContent(`
    <!doctype html>
    <html><head><style>*, *::before, *::after { box-sizing: border-box; } body { margin: 0; padding: 12px; } ${rawCss}</style></head>
    <body>
      <div class="chat-content"><div class="markdown-body">
        <div id="t-fit" class="markdown-table-block"><div class="markdown-table-frame"><div class="markdown-table-wrap">
          <table><thead><tr><th>Model</th><th>Input</th><th>Output</th><th>Notes</th></tr></thead>
          <tbody><tr><td>claude-sonnet-4-6</td><td>$3/M</td><td>$15/M</td><td>Long description text that overflows a narrow mobile viewport</td></tr></tbody></table>
        </div></div></div>
        <div id="t-wide" class="markdown-table-block"><div class="markdown-table-frame"><div class="markdown-table-wrap">
          <table><thead><tr>${Array.from({ length: 16 }, (_, i) => `<th>C${i}</th>`).join("")}</tr></thead>
          <tbody><tr>${Array.from({ length: 16 }, (_, i) => `<td>V${i}</td>`).join("")}</tr></tbody></table>
        </div></div></div>
        <div id="c-wrap" class="markdown-code-block"><pre style="overflow-x:auto"><span class="markdown-code-line"><span class="markdown-code-line-text">const longLine = "a very long line of code that overflows a narrow mobile viewport";</span></span></pre></div>
      </div></div>
    </body></html>
  `);

  const read = async () => {
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    return page.evaluate(() => Object.fromEntries([
      ["fit", "#t-fit .markdown-table-wrap"],
      ["wide", "#t-wide .markdown-table-wrap"],
      ["code", "#c-wrap pre"],
    ].map(([id, sel]) => {
      const el = document.querySelector(sel);
      const cs = getComputedStyle(el);
      const active = parseFloat(cs.getPropertyValue("--scroll-fade-active"));
      const start = parseFloat(cs.getPropertyValue("--scroll-fade-start")) * active;
      const end = parseFloat(cs.getPropertyValue("--scroll-fade-end")) * active;
      return [id, { sw: el.scrollWidth, cw: el.clientWidth, active, start, end }];
    })));
  };

  // Scroll all three past 16px so scroll-fade-start finishes.
  await page.evaluate(() => {
    document.querySelector("#t-fit .markdown-table-wrap").scrollLeft = 40;
    document.querySelector("#t-wide .markdown-table-wrap").scrollLeft = 40;
    document.querySelector("#c-wrap pre").scrollLeft = 40;
  });
  const scrolled = await read();
  assert.equal(scrolled.fit.start, 16);
  assert.equal(scrolled.wide.start, 16);
  assert.equal(scrolled.code.start, 16);

  // Toggling fit & wrap clears blocks that now fit, while keeping fades on still-overflowing tables.
  await page.evaluate(() => {
    document.documentElement.toggleAttribute("data-table-fit", true);
    document.documentElement.toggleAttribute("data-code-wrap", true);
  });
  const fitted = await read();
  assert.equal(fitted.fit.sw, fitted.fit.cw);
  assert.equal(fitted.fit.start, 0);
  assert.equal(fitted.fit.end, 0);
  assert.equal(fitted.code.sw, fitted.code.cw);
  assert.equal(fitted.code.start, 0);
  assert.equal(fitted.code.end, 0);
  assert.ok(fitted.wide.sw > fitted.wide.cw);
  assert.equal(fitted.wide.start, 16);

  // Widening the viewport while fit stays on also clears the fade once overflow disappears.
  await page.setViewportSize({ width: 900, height: 800 });
  const widened = await read();
  assert.equal(widened.wide.sw, widened.wide.cw);
  assert.equal(widened.wide.active, 0);
  assert.equal(widened.wide.start, 0);
  assert.equal(widened.wide.end, 0);
});

test("both axes keep an opaque scrollbar strip", () => {
  assert.equal((fades.match(/linear-gradient\(#000, #000\)/g) ?? []).length, 2);
  assert.match(fades, /--scroll-fade-gutter: var\(--sidebar-scrollbar-gutter, 0px\)/);
  assert.match(fades, /mask-size: calc\(100% - var\(--scroll-fade-gutter\)\) 100%, var\(--scroll-fade-gutter\) 100%/);
  assert.match(fades, /mask-size: 100% calc\(100% - var\(--scroll-fade-gutter\)\), 100% var\(--scroll-fade-gutter\)/);
  assert.match(fades, /@supports selector\(::-webkit-scrollbar\)[\s\S]*@media \(pointer: fine\)[\s\S]*--scroll-fade-gutter: 5px/);
});

test("session and file lists opt in without masking the whole sidebar", async () => {
  const sidebar = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
  const panelViews = await readFile(new URL("./PanelViews.tsx", import.meta.url), "utf8");
  // One per grouping: the projects list and the status list.
  assert.equal((sidebar.match(/className="sidebar-list-scroll scroll-fade-block"/g) ?? []).length, 2);
  assert.match(sidebar, /ref=\{listScrollRef\}[\s\S]*?className="sidebar-list-scroll scroll-fade-block"/);
  // The file panel's Changes and Files lists.
  assert.equal((panelViews.match(/className="panel-view-scroll scroll-fade-block"/g) ?? []).length, 2);
});

test("table frame owns the border, not the masked scroller", () => {
  assert.match(block(".markdown-table-frame {"), /border: 1px solid var\(--border\)/);
  assert.match(block(".markdown-table-frame {"), /border-radius: var\(--ui-radius-md\)/);
  const wrap = css.match(/^\.markdown-table-wrap \{([^}]+)\}/m)[1];
  assert.match(wrap, /overflow-x: auto/);
  assert.doesNotMatch(wrap, /border|margin/);
});

test("menus portal to body, while the selection bar stays outside masks", async () => {
  for (const [file, classes] of [
    ["SessionSidebar.tsx", ["project-context-menu menu-surface"]],
    ["FileExplorer.tsx", ["project-context-menu menu-surface file-context-menu"]],
  ]) {
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const elements = [];
    const visit = (node) => {
      if (ts.isJsxElement(node)) elements.push(node);
      ts.forEachChild(node, visit);
    };
    visit(ast);
    const className = (element) => element.openingElement.attributes.properties
      .find((attr) => ts.isJsxAttribute(attr) && attr.name.getText(ast) === "className")?.initializer?.text;
    for (const name of classes) {
      const menus = elements.filter((element) => className(element) === name);
      assert.ok(menus.length, `${file}: ${name}`);
      // Sidebar-level project menus already sit outside the masked list.
      const portaled = menus.filter((element) => ts.isCallExpression(element.parent)
        && element.parent.expression.getText(ast) === "createPortal");
      assert.equal(portaled.length, 1, `${file}: ${name} needs its body portal`);
      assert.equal(portaled[0].parent.arguments[1].getText(ast), "document.body");
      if (file === "FileExplorer.tsx") {
        assert.match(portaled[0].getText(ast), /role="alertdialog"/);
        assert.match(portaled[0].getText(ast), /autoFocus/);
      }
    }
    const bar = elements.find((element) => className(element) === "sidebar-section-row sidebar-selection-bar");
    if (file === "SessionSidebar.tsx") {
      assert.ok(bar);
      for (let parent = bar.parent; parent; parent = parent.parent) {
        if (ts.isJsxElement(parent)) assert.ok(!className(parent)?.includes("scroll-fade-block"));
      }
      assert.match(source, /closest\("\.project-context-menu"\)/);
    } else {
      assert.match(source, /closest\("\.file-context-menu"\)/);
      assert.match(source, /event\.key === "Escape"/);
    }
  }
});

test("image export clears masks and animations in the clone and unfolds table and code frames", async () => {
  const source = await readFile(new URL("../lib/message-image.ts", import.meta.url), "utf8");
  const exportCss = source.slice(source.indexOf("const EXPORT_CSS"), source.indexOf("const SCROLLERS"));
  assert.match(exportCss, /mask-image:none!important;-webkit-mask-image:none!important;animation:none!important/);
  assert.match(exportCss, /\.markdown-table-frame,\.markdown-table-wrap,\.markdown-code-block\{width:max-content!important/);
  assert.match(exportCss, /\.markdown-code-block>\*\{width:auto!important\}/);
  assert.match(exportCss, /\.markdown-code-block \.markdown-code-line\{width:auto!important\}/);
  assert.match(source, /fontEmbedCSS: EXPORT_CSS \+ await buildFontEmbedCSS\(el\)/);
  assert.match(source, /const SCROLLERS = "\.markdown-table-wrap, \.markdown-code-block pre"/);
});
