import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import os, { tmpdir } from "node:os";
import path, { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createJiti } from "jiti";
import { newSessionCwdIsGone, newSessionCwdOf } from "./worktree-recovery.ts";

// === worktree.test.mjs ===
{
const execFileAsync = promisify(execFile);

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./worktree.ts");
}

async function git(cwd, args) {
  await execFileAsync("git", ["-C", cwd, ...args]);
}

const PROJECT_REV_PARSE_OUTPUT = "/repo/.git\n/repo/.git/worktrees/feature\n/linked\nfeature";

async function loadStubbedResolver(git) {
  const source = await readFile(new URL("./worktree.ts", import.meta.url), "utf8");
  const caches = source.slice(source.indexOf("function getProjectCache("), source.indexOf("/** Large repositories")).replace("export ", "");
  const resolver = source.slice(source.indexOf("export async function resolveProject("), source.indexOf("// Worktree operations")).replace("export ", "");
  const cache = new Map();
  const context = vm.createContext({
    __piProjectCache: cache,
    existsSync: () => true,
    join: path.join,
    lstatSync: () => undefined,
    inferRemovedWorktree: () => null,
    PROJECT_CACHE_TTL_MS: 60_000,
    git,
    toNativePath: (value) => value,
    realPathOrSelf: (value) => value,
    samePath: (a, b) => a === b,
    repoRootFromCommonDir: () => "/repo",
  });
  const { resolveProject, invalidateProjectCache } = vm.runInContext(ts.transpileModule(caches + resolver, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText + "\n({ resolveProject, invalidateProjectCache })", context);
  return { cache, context, resolveProject, invalidateProjectCache };
}

test("concurrent cold project lookups for the same cwd share one git call", async () => {
  const result = Promise.withResolvers();
  let calls = 0;
  const { cache, resolveProject } = await loadStubbedResolver(() => {
    calls++;
    return result.promise;
  });

  const first = resolveProject("/linked");
  const second = resolveProject("/linked");
  result.resolve(PROJECT_REV_PARSE_OUTPUT);
  const [firstInfo, secondInfo] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(firstInfo.projectRoot, "/repo");
  assert.equal(firstInfo, secondInfo);

  cache.clear();
  await resolveProject("/linked");
  assert.equal(calls, 2, "settled lookups no longer occupy an in-flight slot");
});

test("a lookup after invalidation never joins or caches one that started before it", async () => {
  const runs = [Promise.withResolvers(), Promise.withResolvers()];
  let calls = 0;
  const { cache, context, resolveProject, invalidateProjectCache } = await loadStubbedResolver(() => runs[calls++].promise);
  const before = resolveProject("/linked");
  invalidateProjectCache(); // e.g. the worktree was removed meanwhile
  const after = resolveProject("/linked");
  assert.equal(calls, 2, "the later lookup runs git itself");
  runs[0].resolve(PROJECT_REV_PARSE_OUTPUT);
  await before;
  assert.equal(cache.has("/linked"), true, "the stale lookup wrote into the map it started with");
  assert.equal(context.__piProjectCache.has("/linked"), false);
  runs[1].resolve(PROJECT_REV_PARSE_OUTPUT);
  await after;
  assert.equal(context.__piProjectCache.has("/linked"), true);
});

test("a rejected project lookup does not block the next request", async (t) => {
  const { cache, resolveProject } = await loadStubbedResolver(async () => PROJECT_REV_PARSE_OUTPUT);
  const cacheWrite = t.mock.method(cache, "set", () => { throw new Error("cache write failed"); });
  await assert.rejects(resolveProject("/linked"), /cache write failed/);
  cacheWrite.mock.restore();
  assert.equal((await resolveProject("/linked")).projectRoot, "/repo");
});

test("project cache excludes killed, timed-out and resource-starved git runs", async () => {
  let failure;
  let calls = 0;
  const { cache, resolveProject } = await loadStubbedResolver(async () => {
    calls++;
    if (failure) throw Object.assign(new Error("git failed"), failure);
    return PROJECT_REV_PARSE_OUTPUT;
  });
  for (const properties of [
    { killed: true, code: null, signal: "SIGTERM" },
    { signal: "SIGKILL", code: null },
    ...["EAGAIN", "EMFILE", "ENFILE", "ENOMEM", "EBUSY", "ETIMEDOUT"].map((code) => ({ code })),
  ]) {
    cache.clear();
    failure = properties;
    assert.equal((await resolveProject("/linked")).isWorktree, false);
    assert.equal(cache.has("/linked"), false, JSON.stringify(properties));
    failure = undefined;
    assert.equal((await resolveProject("/linked")).projectRoot, "/repo", "the very next request heals");
  }
  for (const properties of [{ code: 128 }, { code: 1 }, { code: "ENOENT" }]) {
    cache.clear();
    failure = properties;
    const fallback = await resolveProject("/linked");
    const before = calls;
    assert.equal(await resolveProject("/linked"), fallback);
    assert.equal(calls, before, "git refusals and missing git stay cached");
    assert.equal(cache.has("/linked"), true);
  }
});

test("main and linked worktrees share one canonical project root", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const repo = path.join(tempRoot, "repo");
  const linked = path.join(tempRoot, "linked");
  await execFileAsync("git", ["init", repo]);
  await git(repo, ["config", "user.name", "Pi Web Test"]);
  await git(repo, ["config", "user.email", "pi-web-test@example.invalid"]);
  await git(repo, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(repo, "README.md"), "# test\n");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "initial"]);
  await git(repo, ["worktree", "add", "-b", "feature/test", linked]);

  const { findCurrentWorktreePath, listWorktrees, resolveProject } = await loadSubject();
  const mainProject = await resolveProject(`${repo}${path.sep}`);
  const linkedProject = await resolveProject(linked);

  assert.equal(mainProject.isTopLevel, true);
  assert.equal(mainProject.isWorktree, false);
  assert.equal(linkedProject.isTopLevel, true);
  assert.equal(linkedProject.isWorktree, true);
  assert.equal(linkedProject.branch, "feature/test");
  assert.equal(mainProject.projectRoot, linkedProject.projectRoot);

  const worktrees = await listWorktrees(linked);
  const listedLinked = worktrees.find((worktree) => worktree.branch === "feature/test");
  assert.ok(listedLinked);
  assert.equal(findCurrentWorktreePath(worktrees, `${linked}${path.sep}`), listedLinked.path);
});

test("stranded folders group under their repository, but unrelated folders and own repositories do not", async (t) => {
  const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-stranded-")));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const repo = path.join(temp, "repo");
  const base = `${repo}-worktrees`;
  const missingPointer = path.join(base, "missing-pointer");
  const danglingPointer = path.join(base, "dangling-pointer");
  const plain = path.join(temp, "plain");
  const ownRepo = path.join(base, "own-repo");
  await execFileAsync("git", ["init", repo]);
  await git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "initial"]);
  await git(repo, ["worktree", "add", "-b", "missing-pointer", missingPointer]);
  await git(repo, ["worktree", "add", "-b", "dangling-pointer", danglingPointer]);
  await rm(path.join(missingPointer, ".git"));
  await rm(path.join(repo, ".git", "worktrees", "dangling-pointer"), { recursive: true });
  await mkdir(plain);
  await execFileAsync("git", ["init", ownRepo]);
  await writeFile(path.join(ownRepo, ".git", "HEAD"), "not a valid HEAD\n");

  const { resolveProject } = await loadSubject();
  for (const cwd of [missingPointer, danglingPointer]) {
    assert.deepEqual(await resolveProject(cwd), { projectRoot: repo, branch: path.basename(cwd), isWorktree: true, isTopLevel: true });
  }
  for (const cwd of [plain, ownRepo]) {
    assert.deepEqual(await resolveProject(cwd), { projectRoot: cwd, branch: null, isWorktree: false, isTopLevel: false });
  }
});

test("bare clones group their worktrees under the clone, not the folder holding them (#1049)", async (t) => {
  const tempRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-bare-")));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const source = path.join(tempRoot, "source");
  await execFileAsync("git", ["init", source]);
  await git(source, ["config", "user.name", "Pi Web Test"]);
  await git(source, ["config", "user.email", "pi-web-test@example.invalid"]);
  await git(source, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(source, "README.md"), "# test\n");
  await git(source, ["add", "README.md"]);
  await git(source, ["commit", "-m", "initial"]);

  // parent/repo1.git/worktree1 and parent/repo2.git/worktree1
  const parent = path.join(tempRoot, "parent");
  for (const name of ["repo1.git", "repo2.git"]) {
    await git(tempRoot, ["clone", "--bare", source, path.join(parent, name)]);
    await git(path.join(parent, name), ["worktree", "add", "-b", "worktree1", path.join(parent, name, "worktree1")]);
  }
  // The `.bare` layout: project/.git is a file pointing at project/.bare.
  const project = path.join(tempRoot, "project");
  await git(tempRoot, ["clone", "--bare", source, path.join(project, ".bare")]);
  await writeFile(path.join(project, ".git"), "gitdir: ./.bare\n");
  await git(project, ["worktree", "add", "-b", "feature", path.join(project, "feature")]);

  const { addWorktree, invalidateProjectCache, resolveProject } = await loadSubject();
  for (const name of ["repo1.git", "repo2.git"]) {
    const clone = path.join(parent, name);
    const linked = await resolveProject(path.join(clone, "worktree1"));
    assert.equal(linked.isWorktree, true);
    assert.equal(linked.projectRoot, clone);
    assert.equal((await resolveProject(clone)).projectRoot, clone);
  }
  assert.equal((await resolveProject(path.join(project, "feature"))).projectRoot, project);

  // A new worktree goes beside that clone, and its sessions stay grouped once the folder is gone.
  const created = await addWorktree(path.join(parent, "repo1.git"), "created");
  assert.equal(created.path, path.join(parent, "repo1.git-worktrees", "created"));
  assert.equal((await resolveProject(created.path)).projectRoot, path.join(parent, "repo1.git"));
  await rm(created.path, { recursive: true, force: true });
  invalidateProjectCache();
  assert.equal((await resolveProject(created.path)).projectRoot, path.join(parent, "repo1.git"));
});
}

// === worktree-inference.test.mjs ===
{
const { invalidateProjectCache, resolveProject } = await createJiti(import.meta.url).import("./worktree.ts");

test("removed worktree inference requires core.bare=true, not just HEAD/objects/refs", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "pi-web-inference-"));
  t.after(() => { invalidateProjectCache(); return rm(temp, { recursive: true, force: true }); });
  const root = join(temp, "repo.git");
  const removed = `${root}-worktrees/removed`;
  await mkdir(join(root, "objects"), { recursive: true });
  await mkdir(join(root, "refs"));
  await writeFile(join(root, "HEAD"), "ref: refs/heads/main\n");
  const check = async (expected) => {
    invalidateProjectCache();
    const info = await resolveProject(removed);
    assert.equal(info.isWorktree, expected);
    assert.equal(info.isTopLevel, expected);
    assert.equal(info.projectRoot, expected ? root : removed);
  };
  await check(false); // Ordinary folders with Git-looking names, without config.
  for (const config of ["[core]\n bare = false\n", "[remote]\n bare = true\n", "[core]\n[other]\n bare = true\n"]) {
    await writeFile(join(root, "config"), config);
    await check(false);
  }
  await writeFile(join(root, "config"), "[core]\n repositoryformatversion = 0\n bare = true\n");
  // Read-only Git validation of the fixture; no init/clone/config writes.
  const { stdout } = await promisify(execFile)("git", ["-C", root, "rev-parse", "--is-bare-repository"]);
  assert.equal(stdout.trim(), "true");
  await check(true);
  await writeFile(join(root, "config"), " \t[ CoRe ] \r\n \tBaRe \t= \tTrUe \t; comment\r\n[remote]\nbare = false\n");
  await check(true);
  await rm(join(root, "refs"), { recursive: true });
  await check(false); // Config alone is not sufficient either.
});
}

// === worktree-recovery.test.mjs ===
{
test("new sessions recover only the removed cwd, asking for a folder if the root is unknown", () => {
  const repo = "/repo";
  const removed = "/repo-worktrees/removed";
  const live = "/repo-worktrees/live";
  for (const [cwd, marker, root, target, gone] of [
    [removed, removed, repo, repo, false],
    [removed, removed, removed, removed, true],
    [removed, removed, undefined, removed, true],
    [removed, removed, null, removed, true],
    [live, removed, repo, live, false],
    [live, null, repo, live, false],
    [null, removed, repo, null, false],
    [null, null, null, null, false],
  ]) {
    assert.equal(newSessionCwdOf(cwd, marker, root), target);
    assert.equal(newSessionCwdIsGone(cwd, marker, root), gone);
  }
});
}
