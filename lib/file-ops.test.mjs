import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createJiti } from "jiti";

// === file-access.test.mjs ===
{
// Loaded through jiti so the module's own extensionless imports resolve the way
// the app resolves them (tsconfig moduleResolution: "bundler"); bare
// `import("./path-security.ts")` only works while that file has no imports.
async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./path-security.ts");
}

test("rejects an existing path that escapes an allowed root through a symlink", async (t) => {
  const { isExistingPathWithinRoots, isPathWithinRoots } = await loadSubject();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-file-access-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const allowed = path.join(base, "allowed");
  const outside = path.join(base, "outside");
  fs.mkdirSync(allowed);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
  const link = path.join(allowed, "link");
  fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  const target = path.join(link, "secret.txt");
  const roots = new Set([allowed]);

  assert.equal(isPathWithinRoots(target, roots), true);
  assert.equal(isExistingPathWithinRoots(target, roots), false);
});
}

// === file-dirent.test.mjs ===
{
async function loadSubject() {
  return import("./file-dirent.ts");
}

test("uses Dirent types for regular files and directories", async () => {
  const { resolveDirentIsDirectory } = await loadSubject();
  const file = { isDirectory: () => false, isFile: () => true };
  const directory = { isDirectory: () => true, isFile: () => false };

  assert.equal(resolveDirentIsDirectory(file, "/unused/file"), false);
  assert.equal(resolveDirentIsDirectory(directory, "/unused/directory"), true);
});

test("falls back to stat when the Dirent type is unknown", async (t) => {
  const { resolveDirentIsDirectory } = await loadSubject();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-dirent-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directoryPath = path.join(root, "directory");
  fs.mkdirSync(directoryPath);

  const unknown = { isDirectory: () => false, isFile: () => false };
  assert.equal(resolveDirentIsDirectory(unknown, directoryPath), true);
});

test("follows directory symlinks and skips dangling symlinks", async (t) => {
  const { resolveDirentIsDirectory } = await loadSubject();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-dirent-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "target"));
  try {
    fs.symlinkSync("target", path.join(root, "directory-link"), "dir");
    fs.symlinkSync("missing", path.join(root, "dangling-link"), "file");
  } catch (error) {
    if (error?.code === "EPERM") {
      t.skip("Creating symbolic links requires additional privileges on this platform");
      return;
    }
    throw error;
  }

  const symlink = { isDirectory: () => false, isFile: () => false };
  assert.equal(
    resolveDirentIsDirectory(symlink, path.join(root, "directory-link")),
    true,
  );
  assert.equal(
    resolveDirentIsDirectory(symlink, path.join(root, "dangling-link")),
    null,
  );
});
}

// === file-manage.test.mjs ===
{
const { manageFile, fileMutationError } = await createJiti(import.meta.url).import("./file-manage.ts");
const del = { type: "delete", recursive: true };
const mkdir = (name) => ({ type: "mkdir", name });
const move = (directory) => ({ type: "move", directory });
const rename = (name) => ({ type: "rename", name });

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-manage-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(fs.realpathSync(temp), "project");
  fs.mkdirSync(root);
  const roots = new Set([root]);
  const at = (name) => path.join(root, name);
  return { root, roots, at, run: (name, operation) => manageFile(at(name), operation, roots) };
}

test("mkdir, rename and move never replace entries, including hard links of the same inode", async (t) => {
  const { at, run } = fixture(t);
  assert.equal(await run("", mkdir("one")), at("one"));
  await assert.rejects(() => run("", mkdir("one")), { code: "EEXIST" });
  await assert.rejects(() => run("", mkdir("a/b")), { status: 400 });
  fs.writeFileSync(at("file"), "keep");
  fs.linkSync(at("file"), at("hard"));
  fs.linkSync(at("file"), at("one/file"));
  await assert.rejects(() => run("file", rename("hard")), { status: 409 });
  await assert.rejects(() => run("file", move(at("one"))), { status: 409 });
  assert.equal(await run("file", rename("FILE")), at("FILE"));
  assert.equal(await run("FILE", rename("new")), at("new"));
  assert.equal(await run("new", move(at("one"))), at("one/new"));
  await assert.rejects(() => run("one", move(at("one"))), /into itself/);
  fs.mkdirSync(at("one/sub"));
  await assert.rejects(() => run("one", move(at("one/sub"))), /into itself/);
  await run("one", del);
  assert.equal(fs.existsSync(at("one")), false);
  assert.equal(fs.readFileSync(at("hard"), "utf8"), "keep");
});

test("rejects lexical and resolved Git paths and protected roots; mutates only the link", async (t) => {
  const { at, roots, run } = fixture(t);
  fs.mkdirSync(at("nested/session"), { recursive: true });
  roots.add(at("nested/session"));
  await assert.rejects(() => run("", del), { status: 403 });
  await assert.rejects(() => run("nested", rename("other")), { status: 403 });
  await assert.rejects(() => run("nested/session", del), { status: 403 });
  for (const name of [".GIT/HEAD", ".git. /HEAD", "nested/.gIt/data"]) {
    await assert.rejects(() => run(name, del), /Git metadata/);
    await assert.rejects(() => run(name, mkdir("bad")), /Git metadata/);
    await assert.rejects(() => run("nested", move(at(name))), /Git metadata/);
  }
  fs.mkdirSync(at(".git"));
  fs.writeFileSync(at(".git/HEAD"), "keep");
  fs.symlinkSync(at(".git"), at("alias"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(() => run("alias/HEAD", del), /Git metadata/);
  await assert.rejects(() => run("alias", mkdir("bad")), /Git metadata/);
  await run("alias", rename("renamed"));
  await run("renamed", del);
  assert.equal(fs.readFileSync(at(".git/HEAD"), "utf8"), "keep");
});

test("protects folders holding a checkout or a linked worktree, and needs recursive for folders", async (t) => {
  const { root, at, run } = fixture(t);
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
  git("init", "--quiet");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-m", "Initial");
  fs.mkdirSync(at("holding/deep"), { recursive: true });
  git("worktree", "add", "--detach", at("holding/deep/linked"));
  await assert.rejects(() => run("holding/deep/linked", del), /protected/);
  await assert.rejects(() => run("holding", del), /protected/); // found through `git worktree list`
  await assert.rejects(() => run("holding", rename("other")), /protected/);
  // Outside any repository (our `<repo>-worktrees/<branch>` layout): a direct child checkout.
  fs.mkdirSync(at("outside"));
  const sibling = fs.mkdtempSync(path.join(os.tmpdir(), "pi-manage-sibling-"));
  t.after(() => fs.rmSync(sibling, { recursive: true, force: true }));
  fs.mkdirSync(path.join(sibling, "branch"));
  fs.writeFileSync(path.join(sibling, "branch", ".git"), "gitdir: elsewhere");
  const siblingRoots = new Set([path.dirname(fs.realpathSync(sibling))]);
  await assert.rejects(() => manageFile(fs.realpathSync(sibling), del, siblingRoots), /protected/);

  fs.mkdirSync(at("plain/inner"), { recursive: true });
  await assert.rejects(() => run("plain", { type: "delete" }), { status: 409 });
  await run("plain", del);
  assert.equal(fs.existsSync(at("plain")), false);
  assert.equal(fileMutationError({ code: "EXDEV" }, "fallback").message, "Cannot move across filesystems");
});
}

// === file-upload.test.mjs ===
{
const jiti = createJiti(import.meta.url);
const loadSubject = () => jiti.import("./file-upload.ts");

test("validates upload paths, refusing traversal, Git metadata, duplicates and file/parent collisions", async () => {
  const { validateUploadPaths } = await loadSubject();
  assert.equal(validateUploadPaths(["one.txt", "parent/deep/two file.md"]), null);
  for (const name of ["../secret.txt", "folder\\secret.txt", "/file", "C:/file", "a//b", "a/./b", "a/", "a/.GIT/HEAD", ".git. /HEAD", "a/../b", ""]) {
    assert.match(validateUploadPaths([name]), /Invalid upload path/);
  }
  assert.match(validateUploadPaths(["a/b", "a/b"]), /Duplicate/);
  assert.match(validateUploadPaths(["a/b/c", "a/b"]), /also a folder/);
  assert.match(validateUploadPaths([]), /No files/);
});

test("finds conflicts and prevents replacing directories", async (t) => {
  const { inspectUploadTargets } = await loadSubject();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-upload-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.writeFileSync(path.join(root, "file.txt"), "old");
  fs.mkdirSync(path.join(root, "directory"));

  assert.deepEqual(
    inspectUploadTargets(root, ["new.txt", "file.txt", "directory"]),
    {
      conflicts: ["file.txt", "directory"],
      nonReplaceable: ["directory"],
      errors: [],
    },
  );
});

test("prevents replacing symbolic links", async (t) => {
  const { inspectUploadTargets } = await loadSubject();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-upload-link-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.writeFileSync(path.join(root, "file.txt"), "old");
  try {
    fs.symlinkSync("file.txt", path.join(root, "link.txt"));
  } catch (error) {
    if (error?.code === "EPERM") {
      t.skip("Creating symbolic links requires additional privileges on this platform");
      return;
    }
    throw error;
  }

  assert.deepEqual(
    inspectUploadTargets(root, ["link.txt"]),
    {
      conflicts: ["link.txt"],
      nonReplaceable: ["link.txt"],
      errors: [],
    },
  );
});

test("parses only supported conflict strategies", async () => {
  const { parseUploadConflictStrategy } = await loadSubject();

  assert.equal(parseUploadConflictStrategy(null), "error");
  assert.equal(parseUploadConflictStrategy("overwrite"), "overwrite");
  assert.equal(parseUploadConflictStrategy("skip"), "skip");
  assert.equal(parseUploadConflictStrategy("rename"), null);
});

test("async upload replacement preserves permissions regardless of umask", { skip: process.platform === "win32" }, async (t) => {
  const { writeUploadFile } = await loadSubject();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-upload-mode-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const destination = path.join(root, "file.txt");
  fs.writeFileSync(destination, "old");
  const originalUmask = process.umask();
  try {
    for (const [umask, mode] of [[0o022, 0o600], [0o077, 0o755]]) {
      process.umask(umask);
      fs.chmodSync(destination, mode);
      await writeUploadFile(destination, Buffer.from("new"), true);
      assert.equal(fs.statSync(destination).mode & 0o7777, mode);
    }
  } finally {
    process.umask(originalUmask);
  }
});

test("upload creation stays exclusive and overwrite refuses non-files and cleans up after async races", async (t) => {
  const { writeUploadFile } = await loadSubject();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-upload-race-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const destination = path.join(root, "file.txt");
  const outside = path.join(root, "outside.txt");
  fs.writeFileSync(outside, "keep");
  await writeUploadFile(destination, Buffer.from("old"), false);
  await assert.rejects(writeUploadFile(destination, Buffer.from("new"), false), { code: "EEXIST" });
  assert.equal(fs.readFileSync(destination, "utf8"), "old");
  for (const target of ["directory", "symlink", "write-error"]) {
    let checked = false;
    const recheck = () => {
      if (checked) return;
      checked = true;
      if (target === "write-error") throw new Error("write failed");
      fs.unlinkSync(destination);
      if (target === "directory") fs.mkdirSync(destination);
      else fs.symlinkSync(outside, destination);
    };
    await assert.rejects(writeUploadFile(destination, Buffer.from("new"), true, recheck), /Cannot replace|write failed/);
    assert.deepEqual(fs.readdirSync(root).sort(), ["file.txt", "outside.txt"]);
    assert.equal(fs.readFileSync(outside, "utf8"), "keep");
    if (target !== "write-error") {
      await assert.rejects(writeUploadFile(destination, Buffer.from("new"), true), /Cannot replace/);
      fs.rmSync(destination, { recursive: true });
      fs.writeFileSync(destination, "old");
    }
  }
});

test("replaces uploads through a same-directory temporary file", async (t) => {
  const { writeUploadFile } = await loadSubject();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-upload-replace-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const destination = path.join(root, "file.txt");
  fs.writeFileSync(destination, "old");

  await writeUploadFile(destination, Buffer.from("new"), true);

  assert.equal(fs.readFileSync(destination, "utf8"), "new");
  assert.deepEqual(fs.readdirSync(root), ["file.txt"]);
});
}

// === file-upload-client.test.mjs ===
{
const { checkUploadSize, dropMentionText, droppedItems, pickedUploadFiles, splitDroppedItems } =
  await createJiti(import.meta.url).import("./file-upload-client.ts");

const file = (name, type = "") => new File(["x"], name, { type });
const entry = (value) => ({ name: value.name, isFile: true, file: (ready) => ready(value) });
const folder = (name, ...batches) => ({
  name, isDirectory: true, createReader: () => ({ readEntries: (ready) => ready(batches.shift() ?? []) }),
});

test("captures a dropped directory, reads every batch and skips hidden entries", async () => {
  const photo = file("photo.png", "image/png");
  const notes = file("notes.md");
  const hidden = { name: ".git", isDirectory: true, createReader: () => assert.fail("hidden folder read") };
  const root = folder("my dir", [hidden, entry(file(".env")), folder("sub", [entry(photo)])], [entry(notes)]);
  const items = droppedItems({ items: [
    { kind: "file", webkitGetAsEntry: () => root },
    { kind: "file", getAsFile: () => photo },
  ] });
  const result = await splitDroppedItems(items);
  assert.deepEqual(result.images, [photo]);
  assert.deepEqual(result.files, [{ file: photo, path: "my dir/sub/photo.png" }, { file: notes, path: "my dir/notes.md" }]);
  assert.equal(dropMentionText(result.files, result.files.map(({ path }) => path)), '@"my dir/" ');
  assert.equal(dropMentionText(result.files, []), "");
});

test("an unreadable folder is left out whole while loose items still go", async () => {
  const photo = file("photo.png", "image/png");
  const doc = file("doc.txt");
  const broken = { name: "broken", isDirectory: true, createReader: () => ({ readEntries: (_ready, fail) => fail(new Error("denied")) }) };
  const items = droppedItems({ items: [
    { kind: "file", webkitGetAsEntry: () => broken },
    { kind: "file", getAsFile: () => photo },
    { kind: "file", getAsFile: () => doc },
  ] });
  const result = await splitDroppedItems(items);
  assert.deepEqual(result, { images: [photo], files: [{ file: doc, path: "doc.txt" }], failedFolders: ["broken"] });
});

test("folder picks filter dot segments and preflight rejects aggregate oversize", () => {
  const picked = (path) => Object.assign(file(path.split("/").at(-1)), { webkitRelativePath: path });
  const data = picked("root/sub/a.txt");
  const files = pickedUploadFiles([data, picked("root/.hidden/b.txt"), picked("root/sub/.env")]);
  assert.deepEqual(files, [{ file: data, path: "root/sub/a.txt" }]);
  Object.defineProperty(data, "size", { value: 100 * 1024 * 1024 });
  assert.doesNotThrow(() => checkUploadSize(files));
  assert.throws(() => checkUploadSize([...files, { file: file("b"), path: "b" }]), /100MB/);
});
}
