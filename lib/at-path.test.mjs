import assert from "node:assert/strict";
import test from "node:test";
import { makeJiti } from "./__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);
const { isOutsideCwdPathQuery, lastPathSeparator, splitAtPath } = await jiti.import("./at-path.ts");
const { buildAtInsertText, extractAtQuery, filterPathEntries, narrowPathListing, nextAtQuery } = await jiti.import("./file-fuzzy.ts");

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
  // Equal-score names match the file explorer's locale-independent natural/pinyin order.
  assert.deepEqual(
    filterPathEntries([
      { path: "./上海电气", isDir: true },
      { path: "./奥普特", isDir: true },
      { path: "./file10", isDir: false },
      { path: "./file2", isDir: false },
      { path: "./qs_research", isDir: true },
    ], "./", "").map((entry) => entry.path),
    ["./qs_research", "./奥普特", "./上海电气", "./file2", "./file10"],
  );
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

test("a picked folder inserts under its typed prefix and drills on without the @; spaces quote", () => {
  // What the composer does with a folder row picked for the @ token ending `draft`.
  const pick = (draft, path) => {
    const token = extractAtQuery(draft);
    const { text, cursorOffset } = buildAtInsertText(path, true, token.quoted);
    const before = draft.slice(0, token.start);
    const caret = before.length + cursorOffset;
    const value = before + text;
    return { value, caret, query: nextAtQuery({ ...token, folder: { before, inserted: text.slice(0, cursorOffset) } }, value, caret) };
  };

  const dir = pick("see @../sh", "../shared");
  assert.equal(dir.value, "see ../shared/");
  assert.equal(dir.query.start, 4);
  assert.equal(dir.query.query, "../shared/");
  assert.equal(isOutsideCwdPathQuery(dir.query.query), true);
  // Typing on narrows it; a space, an edit of the folder or of the text before it ends it.
  const typed = nextAtQuery(dir.query, "see ../shared/ap", 16);
  assert.equal(typed.query, "../shared/ap");
  assert.equal(nextAtQuery(typed, "see ../shared/ap ", 17), null);
  assert.equal(nextAtQuery(typed, "see ../shared", 13), null);
  assert.equal(nextAtQuery(typed, "sea ../shared/ap", 16), null);
  assert.equal(nextAtQuery(null, "see ../shared/", 14), null);
  assert.equal(nextAtQuery(typed, "see ../shared/ @li", 18).query, "li");

  const quoted = pick("@~/My", "~/My Docs");
  assert.equal(quoted.value, '"~/My Docs/"');
  assert.equal(quoted.caret, 11);
  assert.equal(quoted.query.query, "~/My Docs/");
  assert.equal(quoted.query.quoted, true);
  assert.equal(nextAtQuery(quoted.query, quoted.value, 12), null);
});

test("a picked file closes its token, and a backspace over the space continues it", () => {
  assert.deepEqual(buildAtInsertText("../shared/app.ts", false), { text: "../shared/app.ts ", cursorOffset: 17 });
  assert.equal(buildAtInsertText("~/My Docs/read me.md", false).text, '"~/My Docs/read me.md" ');
  assert.equal(buildAtInsertText("/export", false).text, '"/export" ');
  const file = { start: 4, query: "", quoted: false, folder: { before: "see ", inserted: "src/app.ts" } };
  assert.equal(nextAtQuery(file, "see src/app.ts", 14).query, "src/app.ts");
  assert.equal(nextAtQuery(file, "see src/app.t", 13), null);
  assert.equal(nextAtQuery(file, "see src/app.ts x", 16), null);
});
