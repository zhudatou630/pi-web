import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { NextRequest } from "next/server.js";
import { makeJiti } from "../../../../lib/__fixtures__/test-helpers.mjs";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-at-path-")));
const project = path.join(base, "project");
const sibling = path.join(base, "sibling");
fs.mkdirSync(path.join(project, "src"), { recursive: true });
fs.mkdirSync(path.join(sibling, "sub"), { recursive: true });
fs.writeFileSync(path.join(sibling, "sub", "inner.ts"), "");
fs.writeFileSync(path.join(sibling, "note.md"), "");
fs.writeFileSync(path.join(sibling, "with space.txt"), "");
fs.writeFileSync(path.join(sibling, ".hidden"), "");
fs.mkdirSync(path.join(sibling, ".git"));
fs.writeFileSync(path.join(sibling, ".DS_Store"), "");
fs.symlinkSync(path.join(sibling, "sub"), path.join(sibling, "link"), "dir");
fs.symlinkSync(path.join(sibling, "nowhere"), path.join(sibling, "broken"), "file");
const big = path.join(base, "big");
fs.mkdirSync(big);
for (let i = 0; i < 250; i++) fs.writeFileSync(path.join(big, `file-${String(i).padStart(3, "0")}.txt`), "");
test.after(() => fs.rmSync(base, { recursive: true, force: true }));

const jiti = makeJiti(import.meta.url);
const { GET } = await jiti.import("./route.ts");
const { allowFileRoot } = await jiti.import("@/lib/file-access");
const { parseAtPath } = await jiti.import("@/lib/path-listing");
allowFileRoot(project);

async function browse(cwd, rawPath) {
  const url = new URL("http://localhost/api/file-index/browse");
  url.searchParams.set("cwd", cwd);
  if (rawPath !== undefined) url.searchParams.set("path", rawPath);
  const response = await GET(new NextRequest(url));
  return { status: response.status, body: await response.json() };
}

test("resolves the typed prefix against the cwd or home", () => {
  assert.deepEqual(parseAtPath("/home/me/project", "../other/ap"), { displayBase: "../other/", namePrefix: "ap", directory: path.resolve("/home/me/other") });
  assert.equal(parseAtPath("/home/me/project", "~/Dev/").directory, path.join(os.homedir(), "Dev"));
  assert.equal(parseAtPath("/home/me/project", "..").directory, path.resolve("/home/me"));
  assert.equal(parseAtPath("/home/me/project", "src"), null);
});

test("lists one directory's names, folders first, a folder link as a folder, .git and .DS_Store out", async () => {
  const { status, body } = await browse(project, "../sibling/");
  assert.equal(status, 200);
  assert.deepEqual(body, {
    entries: [
      { path: "../sibling/link", isDir: true },
      { path: "../sibling/sub", isDir: true },
      { path: "../sibling/.hidden", isDir: false },
      { path: "../sibling/note.md", isDir: false },
      { path: "../sibling/with space.txt", isDir: false },
    ],
    truncated: false,
  });
  assert.deepEqual((await browse(project, "../sib")).body.entries, [{ path: "../sibling", isDir: true }]);
  assert.deepEqual((await browse(project, "../sibling/ote")).body.entries, [{ path: "../sibling/note.md", isDir: false }]);
  assert.deepEqual((await browse(project, `${sibling}/sub/`)).body.entries, [{ path: `${sibling}/sub/inner.ts`, isDir: false }]);
});

test("a prefix that names nothing yet lists no entries, not an error", async () => {
  const empty = { status: 200, body: { entries: [], truncated: false } };
  assert.deepEqual(await browse(project, "../missing/"), empty);
  assert.deepEqual(await browse(project, "../sibling/note.md/"), empty);
  assert.deepEqual(await browse(project, "src"), empty);
});

test("caps a large directory and says so", async () => {
  const { body } = await browse(project, "../big/");
  assert.equal(body.entries.length, 200);
  assert.equal(body.truncated, true);
  assert.deepEqual((await browse(project, "../big/file-249")).body, { entries: [{ path: "../big/file-249.txt", isDir: false }], truncated: false });
});

test("refuses a cwd that is not an allowed session root, a missing path, and an over-long one", async () => {
  assert.equal((await browse("", "../sibling")).status, 400);
  assert.equal((await browse("relative/cwd", "../sibling")).status, 400);
  assert.equal((await browse(sibling, "./")).status, 403);
  assert.equal((await browse(project, undefined)).status, 400);
  assert.equal((await browse(project, `../sibling/${"x".repeat(600)}`)).status, 400);
});
