import assert from "node:assert/strict";
import test from "node:test";
import { jitiJsx } from "../lib/__fixtures__/test-helpers.mjs";

const { createFindCache } = await jitiJsx.import("@/components/FileFindBar.tsx");

test("queries reuse the DOM index until mutation, root change or close", async () => {
  let walks = 0, mutated = false;
  const node = data => ({ data, parentElement: { closest() { return null; } } });
  const main = { text: node("abc") }, aside = { text: node("other") };
  const previous = Object.fromEntries(["NodeFilter", "MutationObserver", "document"].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, {
    NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1 },
    MutationObserver: class {
      observe() {}
      disconnect() {}
      takeRecords() { return mutated ? (mutated = false, [{}]) : []; }
    },
    document: {
      createTreeWalker(root) { walks++; let node = root.text; return { nextNode() { const current = node; node = null; return current; } }; },
      createRange: () => ({ setStart(node, start) { this.node = node; this.start = start; }, setEnd(_, end) { this.end = end; }, toString() { return this.node.data.slice(this.start, this.end); } }),
    },
  });
  try {
    const cache = createFindCache();
    const search = (query, root = main) => [cache.find(root, query).map(String), walks];
    const results = [search("A"), search("bc")];
    main.text.data = "new"; mutated = true;
    results.push(search("new"));
    main.text = node("replaced"); mutated = true;
    results.push(search("placed"), search("other", aside));
    cache.clear();
    results.push(search("other", aside));
    assert.deepEqual(results, [[["a"], 1], [["bc"], 1], [["new"], 2], [["placed"], 3], [["other"], 4], [["other"], 5]]);
  } finally { Object.assign(globalThis, previous); }
});
