import assert from "node:assert/strict";
import test from "node:test";
import { shortenHomePath } from "./file-paths.ts";

test("shortens only the home folder and its descendants", () => {
  const home = "/home/alice";
  assert.equal(shortenHomePath(home, home), "~");
  assert.equal(shortenHomePath("/home/alice/project", home + "/"), "~/project");
  for (const other of ["/home/alice2", "/home/alice2/project", "/home/Alice/project"]) {
    assert.equal(shortenHomePath(other, home), other);
  }
  assert.equal(shortenHomePath(home), home);
  assert.equal(shortenHomePath(home, "/"), home);
});

test("Windows home shortening respects separator boundaries, case and UNC paths", () => {
  const home = "C:\\Users\\Alice\\";
  assert.equal(shortenHomePath("c:\\users\\alice\\code", home), "~/code");
  assert.equal(shortenHomePath("C:/Users/Alice/code", home), "~/code");
  assert.equal(shortenHomePath("C:\\Users\\Alice2", home), "C:\\Users\\Alice2");
  assert.equal(shortenHomePath("\\\\srv\\share\\alice\\code", "\\\\SRV\\share\\Alice"), "~/code");
});
