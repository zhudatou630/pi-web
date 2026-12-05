import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { chromium } from "playwright";

const findBar = await readFile(new URL("./FileFindBar.tsx", import.meta.url), "utf8");

test("queries reuse the DOM index until mutation, root change or close", async (t) => {
  const browser = await chromium.launch().catch(() => null);
  if (!browser) return t.skip("no Playwright Chromium installed");
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent("<main><p>abc</p></main><aside>other</aside>");
  const helpers = findBar.slice(findBar.indexOf("const MAX_MATCHES"), findBar.indexOf("export function scrollIntoScroller"));
  await page.addScriptTag({ content: ts.transpile(helpers.replace("export function", "function"), { target: ts.ScriptTarget.ES2022 }) });
  const result = await page.evaluate(async () => {
    const root = document.querySelector("main");
    let walks = 0;
    const walk = document.createTreeWalker.bind(document);
    document.createTreeWalker = (...args) => { walks++; return walk(...args); };
    const cache = createFindCache();
    const search = (q, el = root) => [cache.find(el, q).map(String), walks];
    const results = [search("A"), search("bc")];
    root.firstChild.firstChild.data = "new";
    await Promise.resolve();
    results.push(search("new"));
    root.innerHTML = "<p>replaced</p>";
    results.push(search("placed"), search("other", document.querySelector("aside")));
    cache.clear();
    results.push(search("other", document.querySelector("aside")));
    return results;
  });
  assert.deepEqual(result, [[["a"], 1], [["bc"], 1], [["new"], 2], [["placed"], 3], [["other"], 4], [["other"], 5]]);
});
