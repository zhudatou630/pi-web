import assert from "node:assert/strict";
import test from "node:test";
import { parseGeneratedSessionTitle as parse } from "./session-title.ts";

test("title cleanup preserves quoted words and hyphens, ignoring only ASCII in-word apostrophes", () => {
  for (const title of [
    '"foo" vs "bar"', "`foo` vs `bar`", "'foo' vs 'bar'", "'重试'和'停止'",
    "“重试”和“停止”", "「重试」和「停止」", "『重试』和『停止』",
    "Title-case the headings", "Title - Fix login",
  ]) assert.equal(parse(title), title);
  assert.equal(parse("'Don't retry'"), "Don't retry");
  assert.equal(parse('"Session title: \'npm\' and \'pnpm\'"'), "'npm' and 'pnpm'");
});

test("title cleanup handles labels, wrapping quotes and trailing punctuation in either order", () => {
  for (const raw of [
    '"Title: Fix login"', '"Fix login".', 'Title: "Fix login".', "Session title: Fix login!",
    "Title:\nFix login\nExplanation", 'Title:\r\n \r\n  "Fix login".', '"Title:\nFix login"',
  ]) assert.equal(parse(raw), "Fix login", raw);
  assert.equal(parse("标题：\n“修复登录”。"), "修复登录");
  assert.equal(parse('"标题：修复登录。"'), "修复登录");
});

test("title cleanup retains fenced JSON parsing, the character limit and validity checks", () => {
  assert.equal(parse('```json\n{"title":"Title: Fix login"}\n```'), "Fix login");
  assert.equal(parse("a" + "😀".repeat(80)), "a" + "😀".repeat(79));
  for (const raw of ["Title:\n   ", "标题：\n---", '"🚀".']) assert.throws(() => parse(raw), /usable session title/);
});
