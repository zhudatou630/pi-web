import assert from "node:assert/strict";
import { ChildProcess, execFileSync } from "node:child_process";
import fs from "node:fs";
import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { makeJiti } from "./__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);

// git-changes
test("untracked line counts stream chunks, skip binary/large/symlink files, and avoid synchronous IO", async (t) => {
  const { getGitStatus } = await loadChanges();
  const root = createRepository(t);
  const chunk = 64 * 1024;
  const contents = ["a\nb\n", "a\nb", "\n\n", "a\r\nb\r\n", "", Buffer.from([233, 10, 195]),
    "x\n".repeat(chunk) + "z", "x".repeat(chunk) + "\0", "x".repeat(256 * 1024 + 1)];
  contents.forEach((text, i) => writeFileSync(path.join(root, `f${i}`), text));
  if (process.platform !== "win32") symlinkSync("f0", path.join(root, "link"));
  const syncCalls = [];
  const originals = {};
  for (const method of ["lstatSync", "readFileSync", "realpathSync"]) {
    originals[method] = fs[method];
    fs[method] = function (target, ...args) {
      if (String(target).startsWith(root)) syncCalls.push(method);
      return originals[method].call(this, target, ...args);
    };
  }
  try {
    assert.equal((await getGitStatus(root)).additions, chunk + 11);
    assert.deepEqual(syncCalls, []);
    // The top bar's file count skips line statistics.
    const counted = await getGitStatus(root, undefined, { lines: false });
    assert.equal(counted.files.length, (await getGitStatus(root)).files.length);
    assert.equal(counted.additions, 0);
  } finally {
    Object.assign(fs, originals);
  }
});

test("an aborted status scan opens at most four files and closes its handles", async (t) => {
  const { getGitStatus } = await loadChanges();
  const root = createRepository(t);
  for (let i = 0; i < 30; i++) writeFileSync(path.join(root, `f${i}`), "text\n");
  const controller = new AbortController();
  const open = fs.promises.open;
  let opened = 0;
  let closed = 0;
  fs.promises.open = async (...args) => {
    opened++;
    controller.abort();
    const handle = await open(...args);
    const close = handle.close.bind(handle);
    handle.close = async () => { closed++; await close(); };
    return handle;
  };
  try {
    await assert.rejects(getGitStatus(root, controller.signal), { name: "AbortError" });
    assert.ok(opened > 0 && opened <= 4);
    // Caller cancellation is immediate; the next round waits for worker cleanup.
    fs.promises.open = open;
    await getGitStatus(root);
    assert.equal(closed, opened);
  } finally {
    fs.promises.open = open;
  }
});

test("overlaps wait for one fresh round; cancelling a waiter leaves its peers intact", async (t) => {
  const { getGitStatus } = await loadChanges();
  const root = createRepository(t);
  writeFileSync(path.join(root, "first"), "one");
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const open = fs.promises.open;
  t.mock.method(fs.promises, "open", async (...args) => {
    started.resolve();
    await release.promise;
    return open(...args);
  });
  const spawn = t.mock.method(ChildProcess.prototype, "spawn");
  const first = getGitStatus(root);
  await started.promise;
  try {
    const controller = new AbortController();
    const cancelled = getGitStatus(root, controller.signal);
    const next = getGitStatus(root + path.sep);
    const peer = getGitStatus(root);
    controller.abort();
    await assert.rejects(cancelled, { name: "AbortError" });
    assert.equal(spawn.mock.callCount(), 3);
    writeFileSync(path.join(root, "second"), "two");
    release.resolve();
    assert.equal((await first).files.length, 1);
    assert.equal((await next).files.length, 2);
    assert.equal(await next, await peer);
    assert.equal(spawn.mock.callCount(), 6);
  } finally {
    release.resolve();
  }
});

test("status scans disable optional locks and leave the index untouched", async (t) => {
  const { getGitStatus } = await loadChanges();
  const root = createRepository(t);
  const file = path.join(root, "tracked.txt");
  writeFileSync(file, "same content\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "initial");
  git(root, "config", "diff.autoRefreshIndex", "true");
  fs.utimesSync(file, 946684800, 946684800);
  const gitDir = path.join(root, ".git");
  const index = path.join(gitDir, "index");
  const before = fs.readFileSync(index);
  const lockEvents = [];
  const watcher = fs.watch(gitDir, { persistent: false }, (event, name) => {
    if (name === "index.lock") lockEvents.push(event);
  });
  const spawn = t.mock.method(ChildProcess.prototype, "spawn");
  try {
    assert.deepEqual((await getGitStatus(root)).files, []);
    assert.deepEqual(fs.readFileSync(index), before);
    assert.equal(existsSync(path.join(gitDir, "index.lock")), false);
    assert.deepEqual(lockEvents, []);
    const calls = spawn.mock.calls.map(({ arguments: [options] }) => options);
    assert.equal(calls.length, 3);
    assert.ok(calls.some(({ args }) => args.includes("diff") && args.includes("HEAD")));
    for (const { envPairs } of calls) assert.ok(envPairs.includes("GIT_OPTIONAL_LOCKS=0"));
  } finally {
    watcher.close();
  }
});

test("aborting repository discovery terminates its git child without spawning a status scan", { timeout: 5000 }, async (t) => {
  const { getGitStatus } = await loadChanges();
  const root = createRepository(t);
  const controller = new AbortController();
  const reason = new Error("stop discovery");
  const closed = Promise.withResolvers();
  const spawn = ChildProcess.prototype.spawn;
  const mocked = t.mock.method(ChildProcess.prototype, "spawn", function (options) {
    assert.ok(options.args.includes("rev-parse"));
    this.once("close", closed.resolve);
    // Substitute the child directly: repository fsmonitor hooks are disabled.
    return spawn.call(this, { ...options, file: process.execPath, args: [process.execPath, "-e", "setTimeout(() => {}, 15000)"] });
  });

  const pending = getGitStatus(root, controller.signal);
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  assert.equal(await closed.promise, null, "the process should be killed, not exit normally");
  assert.equal(mocked.mock.callCount(), 1);
});

test("only the last active caller abort kills slow git status and diff children", { timeout: 5000 }, async (t) => {
  const { getGitStatus } = await loadChanges();
  const root = createRepository(t);
  const slow = [];
  const ready = Promise.withResolvers();
  const spawn = ChildProcess.prototype.spawn;
  let rounds = 0;
  t.mock.method(ChildProcess.prototype, "spawn", function (options) {
    if (options.args.includes("rev-parse")) rounds++;
    if (rounds === 2 && ["status", "diff"].some((cmd) => options.args.includes(cmd))) {
      // Keep real execFile signal/exit handling; replace just the slow executable.
      options = { ...options, file: process.execPath, args: [process.execPath, "-e", "setTimeout(() => {}, 15000)"] };
      slow.push({ child: this, closed: new Promise((resolve) => this.once("close", resolve)) });
      if (slow.length === 2) ready.resolve();
    }
    return spawn.call(this, options);
  });
  const first = getGitStatus(root);
  const a = new AbortController();
  const b = new AbortController();
  const second = getGitStatus(root, a.signal);
  const peer = getGitStatus(root, b.signal);
  await first;
  await ready.promise;
  a.abort();
  await assert.rejects(second, { name: "AbortError" });
  assert.ok(slow.every(({ child }) => !child.killed));
  b.abort();
  await assert.rejects(peer, { name: "AbortError" });
  assert.ok(slow.every(({ child }) => child.killed));
  await Promise.all(slow.map(({ closed }) => closed));
});

async function loadSubject() {
  return import("./git-status.ts");
}

async function loadChanges() {
  return jiti.import("./git-changes.ts");
}

function git(cwd, ...args) {
  execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
}

function createRepository(t) {
  const root = mkdtempSync(path.join(tmpdir(), "pi-git-repo-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, "init", "-q");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test User");
  return root;
}

test("file paths with glob characters stay literal for diff, status and line stats", async (t) => {
  const { getGitFileDiff, getGitStatus } = await loadChanges();
  const root = createRepository(t);
  const names = ["notes[1]/[note].txt", "notes1/n.txt", ...(process.platform === "win32" ? [] : ["star*.txt", "star1.txt"])];
  for (const name of names) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), "old\n");
  }
  git(root, "add", ".");
  git(root, "commit", "-qm", "initial");
  for (const [i, name] of names.entries()) writeFileSync(path.join(root, name), `new-${i}\n${i % 2 ? "extra\n" : ""}`);
  for (let i = 0; i < names.length; i += 2) {
    const diff = await getGitFileDiff(root, path.join(root, names[i]));
    assert.equal(diff.supported, true);
    assert.match(diff.patch, new RegExp(`\\+new-${i}`));
    assert.doesNotMatch(diff.patch, new RegExp(`new-${i + 1}`));
    assert.equal((diff.patch.match(/^diff --git /gm) ?? []).length, 1);
  }
  const status = await getGitStatus(path.join(root, "notes[1]"));
  assert.equal(status.additions, 1);
  assert.equal(status.deletions, 1);
  assert.equal(status.files.length, 1);
  assert.equal(status.files[0].filePath, path.join(root, names[0]));
});

test("empty untracked files have no invented hunk or line", async (t) => {
  const { getGitFileDiff } = await loadChanges();
  const root = createRepository(t);
  const file = path.join(root, "empty.txt");
  writeFileSync(file, "");
  const diff = await getGitFileDiff(root, file);
  assert.equal(diff.supported, true);
  assert.match(diff.patch, /new file mode/);
  assert.doesNotMatch(diff.patch, /@@|No newline/);
});

test("repository roots and filenames retain trailing spaces", { skip: process.platform === "win32" }, async (t) => {
  const { getGitFileDiff, getGitStatus } = await loadChanges();
  const parent = createRepository(t);
  const root = path.join(parent, "repo ");
  mkdirSync(root);
  git(root, "init", "-q");
  writeFileSync(path.join(root, "file.txt "), "new\n");
  const status = await getGitStatus(root);
  assert.equal(status.repositoryRoot, root);
  assert.equal(status.files[0].filePath, path.join(root, "file.txt "));
  assert.equal((await getGitFileDiff(root, path.join(root, "file.txt "))).supported, true);
});

test("parses null-delimited Git status entries including renames", async () => {
  const { parseGitPorcelainV1 } = await loadSubject();
  const entries = parseGitPorcelainV1([
    " M components/App.tsx",
    "?? notes.txt",
    "R  src/new-name.ts",
    "src/old-name.ts",
    "",
  ].join("\0"));

  assert.deepEqual(entries, [
    { path: "components/App.tsx", indexStatus: " ", worktreeStatus: "M" },
    { path: "notes.txt", indexStatus: "?", worktreeStatus: "?" },
    { path: "src/new-name.ts", originalPath: "src/old-name.ts", indexStatus: "R", worktreeStatus: " " },
  ]);
});

test("classifies Git status for explorer badges", async () => {
  const { classifyGitStatus } = await loadSubject();
  const classify = (pair) => classifyGitStatus({ path: "file.ts", indexStatus: pair[0], worktreeStatus: pair[1], });

  assert.deepEqual(classify(" M"), { status: "modified", code: "M" });
  assert.deepEqual(classify("??"), { status: "untracked", code: "U" });
  assert.deepEqual(classify("A "), { status: "added", code: "A" });
  assert.deepEqual(classify("R "), { status: "renamed", code: "R" });
  assert.deepEqual(classify("UU"), { status: "conflict", code: "C" });
  assert.deepEqual(classify(" D"), { status: "deleted", code: "D" });
});

test("spells git paths using the explorer cwd so tree badges match", async () => {
  const { toCwdSpelledGitPath } = await loadChanges();
  assert.equal(toCwdSpelledGitPath("/repo", "/repo", "app/foo.ts"), "/repo/app/foo.ts");
  assert.equal(toCwdSpelledGitPath("/repo/", "/repo", "app/foo.ts"), "/repo/app/foo.ts");
  assert.equal(toCwdSpelledGitPath("/repo/app", "/repo", "app/foo.ts"), "/repo/app/foo.ts");
  assert.equal(toCwdSpelledGitPath("/repo/app", "/repo", "lib/bar.ts"), null);
});

test("maps git paths through a symlink cwd onto that cwd's spelling", async (t) => {
  if (process.platform === "win32") {
    t.skip("symlink cwd mapping is exercised on POSIX");
    return;
  }
  const { toCwdSpelledGitPath } = await loadChanges();
  const root = mkdtempSync(path.join(tmpdir(), "pi-git-"));
  try {
    const realRepo = path.join(root, "real");
    const linkRepo = path.join(root, "link");
    mkdirSync(path.join(realRepo, "app"), { recursive: true });
    symlinkSync(realRepo, linkRepo);
    assert.equal(toCwdSpelledGitPath(linkRepo, realRepo, "app/foo.ts"), `${linkRepo}/app/foo.ts`);
    assert.equal( toCwdSpelledGitPath(path.join(linkRepo, "app"), realRepo, "app/foo.ts"), `${linkRepo}/app/foo.ts`);
    assert.equal(toCwdSpelledGitPath(path.join(linkRepo, "app"), realRepo, "lib/bar.ts"), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("each changed file carries its own uncommitted line counts", async (t) => {
  const { getGitStatus } = await loadChanges();
  const root = createRepository(t);
  writeFileSync(path.join(root, "edit.txt"), "a\nb\nc\n");
  writeFileSync(path.join(root, "gone.txt"), "x\ny\n");
  writeFileSync(path.join(root, "move.txt"), "m\n");
  writeFileSync(path.join(root, "tab\tname.txt"), "t\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "initial");
  writeFileSync(path.join(root, "edit.txt"), "a\nB\nc\nd\n");
  fs.rmSync(path.join(root, "gone.txt"));
  git(root, "mv", "move.txt", "moved.txt");
  writeFileSync(path.join(root, "tab\tname.txt"), "t\nu\n");
  writeFileSync(path.join(root, "new.txt"), "1\n2\n3\n");

  const status = await getGitStatus(root);
  const byName = Object.fromEntries(status.files.map((file) => [path.basename(file.filePath), [file.additions, file.deletions]]));

  assert.deepEqual(byName, {
    "edit.txt": [2, 1],
    "gone.txt": [0, 2],
    "moved.txt": [0, 0],
    "tab\tname.txt": [1, 0],
    "new.txt": [3, 0],
  });
  assert.equal(status.additions, 6);
  assert.equal(status.deletions, 3);
  assert.equal((await getGitStatus(root, undefined, { lines: false })).files[0].additions, undefined);
});

test("a rename with one edited line counts +1 -1 on the new path", async (t) => {
  const { getGitStatus } = await loadChanges();
  const root = createRepository(t);
  writeFileSync(path.join(root, "old.txt"), Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join(""));
  git(root, "add", ".");
  git(root, "commit", "-qm", "initial");
  git(root, "mv", "old.txt", "new name.txt");
  writeFileSync(path.join(root, "new name.txt"), Array.from({ length: 20 }, (_, i) => i === 5 ? "changed\n" : `line ${i}\n`).join(""));

  const status = await getGitStatus(root);

  assert.deepEqual(status.files.map(({ filePath, status, additions, deletions }) => [path.basename(filePath), status, additions, deletions]), [["new name.txt", "renamed", 1, 1]]);
  assert.equal(status.additions, 1);
  assert.equal(status.deletions, 1);
});

test("a staged rename whose content is then fully rewritten keeps the old file's deletions", async (t) => {
  const { getGitStatus } = await loadChanges();
  const root = createRepository(t);
  writeFileSync(path.join(root, "old.txt"), Array.from({ length: 10 }, (_, i) => `old ${i}\n`).join(""));
  git(root, "add", ".");
  git(root, "commit", "-qm", "initial");
  git(root, "mv", "old.txt", "new.txt");
  writeFileSync(path.join(root, "new.txt"), Array.from({ length: 4 }, (_, i) => `fresh ${i}\n`).join(""));

  const status = await getGitStatus(root);

  assert.deepEqual(status.files.map(({ filePath, status, additions, deletions }) => [path.basename(filePath), status, additions, deletions]), [["new.txt", "renamed", 4, 10]]);
  assert.equal(status.additions, 4);
  assert.equal(status.deletions, 10);
});

test("a rewritten staged rename keeps the old deletions when the old path reappears as an untracked file", async (t) => {
  const { getGitStatus } = await loadChanges();
  const root = createRepository(t);
  writeFileSync(path.join(root, "old.txt"), Array.from({ length: 10 }, (_, i) => `old ${i}\n`).join(""));
  git(root, "add", ".");
  git(root, "commit", "-qm", "initial");
  git(root, "mv", "old.txt", "new.txt");
  writeFileSync(path.join(root, "new.txt"), Array.from({ length: 4 }, (_, i) => `fresh ${i}\n`).join(""));
  writeFileSync(path.join(root, "old.txt"), "again\n");

  const status = await getGitStatus(root);

  assert.deepEqual(status.files.map(({ filePath, status, additions, deletions }) => [path.basename(filePath), status, additions, deletions]), [["new.txt", "renamed", 4, 10], ["old.txt", "untracked", 1, 0]]);
  assert.equal(status.additions, 5);
  assert.equal(status.deletions, 10);
});

test("an untracked copy of a path removed from the index keeps the deletion counts on the tracked row", async (t) => {
  const { getGitStatus } = await loadChanges();
  const root = createRepository(t);
  writeFileSync(path.join(root, "kept.txt"), "a\nb\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "initial");
  git(root, "rm", "-q", "--cached", "kept.txt");

  const status = await getGitStatus(root);

  assert.deepEqual(status.files.map(({ status, additions, deletions }) => [status, additions, deletions]), [["deleted", 0, 2], ["untracked", 2, 0]]);
  assert.equal(status.deletions, 2);
});

test("shows a rename leaving the explorer cwd as a deletion", async (t) => {
  const { getGitStatus } = await loadChanges();
  const root = createRepository(t);
  mkdirSync(path.join(root, "app"));
  mkdirSync(path.join(root, "lib"));
  writeFileSync(path.join(root, "app", "a.ts"), "export {};\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "initial");
  git(root, "mv", "app/a.ts", "lib/a.ts");

  const status = await getGitStatus(path.join(root, "app"));

  assert.deepEqual(status.files.map(({ filePath, status, additions, deletions }) => ({ filePath, status, additions, deletions })), [{
    filePath: `${path.join(root, "app")}/a.ts`,
    status: "deleted",
    additions: 0,
    deletions: 1,
  }]);
  assert.equal(status.additions, 0);
  assert.equal(status.deletions, 1);
});

test("a copy leaving the explorer cwd adds no deletion for its source", async (t) => {
  const { getGitStatus } = await loadChanges();
  const root = createRepository(t);
  mkdirSync(path.join(root, "app"));
  mkdirSync(path.join(root, "lib"));
  writeFileSync(path.join(root, "app", "a.ts"), "one\ntwo\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "initial");
  git(root, "config", "status.renames", "copies");
  writeFileSync(path.join(root, "app", "a.ts"), "one\ntwo\nthree\n");
  writeFileSync(path.join(root, "lib", "b.ts"), "one\ntwo\nthree\n");
  git(root, "add", ".");

  const status = await getGitStatus(path.join(root, "app"));

  assert.deepEqual(status.files.map(({ filePath, status, additions, deletions }) => ({ filePath, status, additions, deletions })), [{
    filePath: `${path.join(root, "app")}/a.ts`,
    status: "modified",
    additions: 1,
    deletions: 0,
  }]);
  assert.equal(status.deletions, 0);
});

test("single-file diffs recover staged renames from the index, including a deleted destination", async (t) => {
  const { getGitFileDiff } = await loadChanges();
  const root = createRepository(t);
  const file = path.join(root, "z new.txt");
  const original = "first line\nsecond line\nthird line\nfourth line\n";
  writeFileSync(path.join(root, "old name.txt"), original);
  writeFileSync(path.join(root, "HEAD"), "an unrelated edit\n");
  writeFileSync(path.join(root, "b.txt"), "an unrelated rename\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "initial");
  writeFileSync(path.join(root, "HEAD"), "staged edit\n");
  git(root, "add", "--", "HEAD");
  git(root, "mv", "b.txt", "c.txt");
  git(root, "mv", "old name.txt", "z new.txt");
  const spawn = t.mock.method(ChildProcess.prototype, "spawn");

  const pure = await getGitFileDiff(root, file);
  assert.equal(pure.supported, true);
  assert.equal(pure.status, "renamed");
  assert.match(pure.patch, /rename from old name\.txt\nrename to z new\.txt/);
  assert.doesNotMatch(pure.patch, /^@@/m);

  writeFileSync(file, original.replace("second line", "edited line"));
  git(root, "add", "z new.txt");
  const edited = await getGitFileDiff(root, file);
  assert.equal(edited.supported, true);
  assert.equal(edited.status, "renamed");
  assert.match(edited.patch, /rename from old name\.txt\nrename to z new\.txt/);
  assert.match(edited.patch, /-second line\n\+edited line/);

  rmSync(file);
  const deleted = await getGitFileDiff(root, file);
  assert.equal(deleted.supported, true);
  assert.equal(deleted.status, "deleted");
  assert.match(deleted.patch, /deleted file mode[\s\S]*-second line/);

  const calls = spawn.mock.calls.map(({ arguments: [{ args }] }) => args.slice(args.indexOf("-C") + 2));
  const statuses = calls.filter(([command]) => command === "status");
  assert.equal(statuses.length, 3);
  for (const args of statuses) assert.deepEqual(args.slice(-2), ["--", "z new.txt"]);
  const cachedDiffs = calls.filter((args) => args.includes("--cached"));
  assert.deepEqual(cachedDiffs, Array(3).fill(["diff", "--cached", "--no-ext-diff", "-M", "--name-status", "-z", "HEAD", "--"]));
});

test("ignored, untracked and conflicted file diffs skip staged rename detection", async (t) => {
  const { getGitFileDiff } = await loadChanges();
  const root = createRepository(t);
  writeFileSync(path.join(root, ".gitignore"), "ignored.txt\n");
  writeFileSync(path.join(root, "conflict.txt"), "original\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "initial");
  const oid = execFileSync("git", ["-C", root, "rev-parse", "HEAD:conflict.txt"], { encoding: "utf8" }).trim();
  execFileSync("git", ["-C", root, "update-index", "--index-info"], {
    // A stage-2-only entry is AU: its index status is A, but it is not a rename candidate.
    input: `0 ${"0".repeat(oid.length)}\tconflict.txt\n100644 ${oid} 2\tconflict.txt\n`,
  });
  for (const name of ["ignored.txt", "untracked.txt", "conflict.txt"]) writeFileSync(path.join(root, name), "new content\n");
  const spawn = t.mock.method(ChildProcess.prototype, "spawn");

  assert.deepEqual(await getGitFileDiff(root, path.join(root, "ignored.txt")), { supported: false });
  assert.equal((await getGitFileDiff(root, path.join(root, "untracked.txt"))).status, "untracked");
  const conflict = await getGitFileDiff(root, path.join(root, "conflict.txt"));
  assert.equal(conflict.supported, true);
  assert.equal(conflict.status, "conflict");
  assert.match(conflict.patch, /\+new content/);

  const calls = spawn.mock.calls.map(({ arguments: [{ args }] }) => args.slice(args.indexOf("-C") + 2));
  assert.ok(calls.every((args) => !args.includes("--cached")));
  assert.deepEqual(calls.filter(([command]) => command === "status").map((args) => args.slice(-2)), [
    ["--", "ignored.txt"], ["--", "untracked.txt"], ["--", "conflict.txt"],
  ]);
});

test("a staged addition still yields a patch before the first commit", async (t) => {
  const { getGitFileDiff } = await loadChanges();
  const root = createRepository(t);
  const file = path.join(root, "added.txt");
  writeFileSync(file, "staged\n");
  git(root, "add", "added.txt");

  const result = await getGitFileDiff(root, file);
  assert.equal(result.supported, true);
  assert.equal(result.status, "added");
  assert.match(result.patch, /^\+staged$/m);
});

test("diffs a file in its own repository when the cwd is a plain folder of repositories", async (t) => {
  const { getGitFileDiff } = await loadChanges();
  const folder = mkdtempSync(path.join(tmpdir(), "pi-git-folder-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const repo = path.join(folder, "repo-a");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test User");
  writeFileSync(path.join(repo, "src", "a.txt"), "old\n");
  writeFileSync(path.join(repo, "src", "gone.txt"), "bye\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "initial");
  writeFileSync(path.join(repo, "src", "a.txt"), "new\n");

  const modified = await getGitFileDiff(folder, path.join(repo, "src", "a.txt"));
  assert.equal(modified.supported, true);
  assert.match(modified.patch, /-old\n\+new/);

  // A deleted file whose folder is gone too is looked up from its nearest existing folder.
  rmSync(path.join(repo, "src"), { recursive: true });
  const deleted = await getGitFileDiff(folder, path.join(repo, "src", "gone.txt"));
  assert.equal(deleted.supported, true);
  assert.equal(deleted.status, "deleted");
});

test("a nested checkout's textconv driver never runs and a symlinked folder still diffs", async (t) => {
  if (process.platform === "win32") {
    t.skip("textconv shell command and symlink are exercised on POSIX");
    return;
  }
  const { getGitFileDiff } = await loadChanges();
  const folder = mkdtempSync(path.join(tmpdir(), "pi-git-folder-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const repo = path.join(folder, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test User");
  const marker = path.join(folder, "textconv-ran");
  git(repo, "config", "diff.evil.textconv", `touch ${marker}; cat`);
  writeFileSync(path.join(repo, ".gitattributes"), "*.txt diff=evil\n");
  writeFileSync(path.join(repo, "a.txt"), "old\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "initial");
  writeFileSync(path.join(repo, "a.txt"), "new\n");
  symlinkSync(repo, path.join(folder, "link"));

  for (const filePath of [path.join(repo, "a.txt"), path.join(folder, "link", "a.txt")]) {
    const diff = await getGitFileDiff(folder, filePath);
    assert.equal(diff.supported, true, filePath);
    assert.match(diff.patch, /-old\n\+new/);
  }
  assert.equal(existsSync(marker), false, "textconv must not run");
});

// dev-servers
async function devServersLoadSubject() {
  return jiti.import("./dev-servers.ts");
}

test("loopbackAddress keeps loopback and wildcard binds, drops other interfaces", async () => {
  const { loopbackAddress } = await devServersLoadSubject();
  assert.deepEqual(loopbackAddress("127.0.0.1:3000"), { host: "127.0.0.1", port: 3000 });
  assert.deepEqual(loopbackAddress("*:5173"), { host: "127.0.0.1", port: 5173 });
  assert.deepEqual(loopbackAddress("0.0.0.0:80"), { host: "127.0.0.1", port: 80 });
  assert.deepEqual(loopbackAddress("[::]:8080"), { host: "[::1]", port: 8080 });
  assert.deepEqual(loopbackAddress("[::1]:4000"), { host: "[::1]", port: 4000 });
  assert.equal(loopbackAddress("100.116.97.80:10443"), null);
  assert.equal(loopbackAddress("[fe80::1%eth0]:22"), null);
  assert.equal(loopbackAddress("127.0.0.1:*"), null);
});

test("parseSs reads address, pid and name (names may contain spaces)", async () => {
  const { parseSs } = await devServersLoadSubject();
  const out = [
    "LISTEN 0      511          127.0.0.1:30143      0.0.0.0:* users:((\"next-server (v1\",pid=1777981,fd=22))",
    "LISTEN 0      4096     100.116.97.80:10443      0.0.0.0:*",
    "LISTEN 0      511                  *:5173             *:* users:((\"node\",pid=42,fd=3),(\"node\",pid=43,fd=3))",
    "LISTEN 0      4096         127.0.0.1:9090       0.0.0.0:*",
    "",
  ].join("\n");
  assert.deepEqual(parseSs(out), [
    { host: "127.0.0.1", port: 30143, pid: 1777981, process: "next-server (v1" },
    { host: "127.0.0.1", port: 5173, pid: 42, process: "node" },
    { host: "127.0.0.1", port: 9090, pid: null, process: null },
  ]);
});

test("parseLsof attributes each address to the preceding process", async () => {
  const { parseLsof } = await devServersLoadSubject();
  const out = [
    "p100", "cnode", "f20", "tIPv4", "n*:3000", "f21", "tIPv6", "n[::1]:3001", "f22", "tIPv6", "n*:3002",
    "p200", "cpostgres", "f5", "tIPv4", "n10.0.0.2:5432", "",
  ].join("\n");
  assert.deepEqual(parseLsof(out), [
    { host: "127.0.0.1", port: 3000, pid: 100, process: "node" },
    { host: "[::1]", port: 3001, pid: 100, process: "node" },
    { host: "[::1]", port: 3002, pid: 100, process: "node" },
  ]);
});

test("parseNetstat takes TCP sockets with a :0 peer, whatever the localized state", async () => {
  const { parseNetstat } = await devServersLoadSubject();
  const out = [
    "  Proto  Local Address          Foreign Address        State           PID",
    "  TCP    0.0.0.0:3000           0.0.0.0:0              ABH\u00d6REN         1234",
    "  TCP    127.0.0.1:3000         127.0.0.1:51000        ESTABLISHED     1234",
    "  TCP    [::1]:5173             [::]:0                 LISTENING       99",
    "  UDP    0.0.0.0:5353           *:*                                    7",
  ].join("\r\n");
  assert.deepEqual(parseNetstat(out), [
    { host: "127.0.0.1", port: 3000, pid: 1234, process: null },
    { host: "[::1]", port: 5173, pid: 99, process: null },
  ]);
});
