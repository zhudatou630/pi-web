import assert from "node:assert/strict";
import test from "node:test";
import { makeJiti } from "./__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);
const { isOutsideCwdPathQuery, lastPathSeparator, splitAtPath } = await jiti.import("./at-path.ts");
const { buildAtInsertText, extractAtQuery, filterPathEntries, narrowPathListing } = await jiti.import("./file-fuzzy.ts");

test("recognizes a token naming a directory to list instead of a query for the index", () => {
  for (const query of ["/", "/etc/ng", "~", "~/Dev/", "./src", ".", "..", "../lib", "src/../lib", "\\\\host\\share", "C:\\Users", "C:/Users"]) {
    assert.equal(isOutsideCwdPathQuery(query), true, query);
  }
  for (const query of ["", "src", "src/comp", "chat.tsx", "..foo", "a/.hidden", "~someone", "C:", "...", "..\\x"]) {
    assert.equal(isOutsideCwdPathQuery(query), false, query);
  }
});

test("every path query splits into a prefix and a begun segment; a backslash separates only in Windows syntax", () => {
  for (const query of ["~/Dev/ap", "~", ".", "..", "./src", "../other/", "/usr/lo", "/", "C:\\Users\\da", "C:/Users/da", "\\\\host\\share\\d", "x/../"]) {
    assert.ok(splitAtPath(query), query);
  }
  assert.deepEqual(splitAtPath("C:\\Users\\da"), { displayBase: "C:\\Users\\", namePrefix: "da" });
  assert.deepEqual(splitAtPath("\\\\host\\share\\d"), { displayBase: "\\\\host\\share\\", namePrefix: "d" });
  assert.deepEqual(splitAtPath(".."), { displayBase: "../", namePrefix: "" });
  assert.equal(splitAtPath("..\\x"), null);
  assert.equal(lastPathSeparator("..\\x"), -1);
  assert.equal(lastPathSeparator("src/app.ts"), 3);
});

test("a listing matches the begun segment by name only, folders first", () => {
  const entries = [
    { path: "./ChatInput.tsx", isDir: false },
    { path: "./nested.txt", isDir: false },
    { path: "./nested", isDir: true },
    { path: "./other", isDir: true },
  ];
  const paths = (segment) => filterPathEntries(entries, "./", segment).map((entry) => entry.path);
  assert.deepEqual(paths("nest"), ["./nested", "./nested.txt"]);
  assert.deepEqual(paths("put"), ["./ChatInput.tsx"]);
  assert.deepEqual(paths("chinput"), ["./ChatInput.tsx"]);
  assert.deepEqual(paths("zzz"), []);
  assert.deepEqual(paths(""), ["./nested", "./other", "./ChatInput.tsx", "./nested.txt"]);
  // The typed prefix never takes part: "." of "./" matches no name by itself.
  assert.deepEqual(filterPathEntries([{ path: "../sib/x", isDir: false }], "../sib/", "s"), []);
});

test("a listing shown while the next loads narrows within the same directory only", () => {
  const last = {
    query: "../sib",
    data: { entries: [{ path: "../sibling", isDir: true }, { path: "../sib.md", isDir: false }], truncated: false },
  };
  assert.deepEqual(narrowPathListing("../sibl", last), [{ path: "../sibling", isDir: true }]);
  assert.deepEqual(narrowPathListing("../SIB.MD", last), [{ path: "../sib.md", isDir: false }]);
  assert.deepEqual(narrowPathListing("../zzz", last), []);
  assert.deepEqual(narrowPathListing("../sibling/su", last), []);
  assert.deepEqual(narrowPathListing("../sibling/su", null), []);
});

test("a listed folder inserts under its typed prefix and drills on; spaces quote", () => {
  const dir = buildAtInsertText("../shared", true);
  assert.deepEqual(dir, { text: "@../shared/", cursorOffset: 11 });
  assert.equal(isOutsideCwdPathQuery(extractAtQuery(dir.text).query), true);
  assert.deepEqual(buildAtInsertText("../shared/app.ts", false), { text: "@../shared/app.ts ", cursorOffset: 18 });

  const quoted = buildAtInsertText("~/My Docs", true);
  assert.deepEqual(quoted, { text: '@"~/My Docs/"', cursorOffset: 12 });
  const next = extractAtQuery(quoted.text.slice(0, quoted.cursorOffset));
  assert.equal(next.query, "~/My Docs/");
  assert.equal(isOutsideCwdPathQuery(next.query), true);
  assert.equal(buildAtInsertText("~/My Docs/read me.md", false).text, '@"~/My Docs/read me.md" ');
});
