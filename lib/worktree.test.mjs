import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { tmpdir } from "node:os";
import path from "node:path";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { newSessionCwdIsGone, newSessionCwdOf } from "./worktree-recovery.ts";
import { makeJiti } from "./__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);

// worktree
const execFileAsync = promisify(execFile);

async function loadSubject() { return jiti.import("./worktree.ts"); }

async function git(cwd, args) { await execFileAsync("git", ["-C", cwd, ...args]); }

async function stubResolver(t, run) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-web-resolver-")));
  t.after(() => { invalidateProjectCache(); return rm(cwd, { recursive: true, force: true }); });
  invalidateProjectCache();
  const repo = join(cwd, "repo");
  const output = [join(repo, ".git"), join(repo, ".git", "worktrees", "feature"), cwd, "feature"].join("\n");
  return { cwd, repo, cache: globalThis.__piProjectCache, resolveProject: () => resolveProject(cwd, () => run(output)) };
}

test("concurrent cold project lookups for the same cwd share one git call", async (t) => {
  const result = Promise.withResolvers();
  let calls = 0;
  const { cache, resolveProject, repo } = await stubResolver(t, (output) => {
    calls++;
    return result.promise.then(() => output);
  });

  const first = resolveProject();
  const second = resolveProject();
  result.resolve();
  const [firstInfo, secondInfo] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(firstInfo.projectRoot, repo);
  assert.equal(firstInfo, secondInfo);

  cache.clear();
  await resolveProject();
  assert.equal(calls, 2, "settled lookups no longer occupy an in-flight slot");
});

test("project resolution runs at most six git calls across distinct cwds", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-resolver-"));
  t.after(() => { invalidateProjectCache(); return rm(root, { recursive: true, force: true }); });
  const cwds = Array.from({ length: 14 }, (_, i) => join(root, String(i)));
  await Promise.all(cwds.map((cwd) => mkdir(cwd)));
  let active = 0;
  let peak = 0;
  const runGit = async (cwd) => {
    peak = Math.max(peak, ++active);
    await new Promise(setImmediate);
    active--;
    return [cwd, cwd, cwd, "main"].join("\n");
  };
  const projects = await Promise.all(cwds.map((cwd) => resolveProject(cwd, runGit)));
  assert.equal(peak, 6);
  assert.ok(projects.every((project) => project.branch === "main"));
});

test("a lookup after invalidation never joins or caches one that started before it", async (t) => {
  const runs = [Promise.withResolvers(), Promise.withResolvers()];
  let calls = 0;
  const { cwd, cache, resolveProject } = await stubResolver(t, (output) => runs[calls++].promise.then(() => output));
  const before = resolveProject();
  invalidateProjectCache(); // e.g. the worktree was removed meanwhile
  const after = resolveProject();
  assert.equal(calls, 2, "the later lookup runs git itself");
  runs[0].resolve();
  await before;
  assert.equal(cache.has(cwd), true, "the stale lookup wrote into the map it started with");
  assert.equal(globalThis.__piProjectCache.has(cwd), false);
  runs[1].resolve();
  await after;
  assert.equal(globalThis.__piProjectCache.has(cwd), true);
});

test("a rejected project lookup does not block the next request", async (t) => {
  const { cache, resolveProject, repo } = await stubResolver(t, async (output) => output);
  const cacheWrite = t.mock.method(cache, "set", () => { throw new Error("cache write failed"); });
  await assert.rejects(resolveProject(), /cache write failed/);
  cacheWrite.mock.restore();
  assert.equal((await resolveProject()).projectRoot, repo);
});

test("project cache excludes killed, timed-out and resource-starved git runs", async (t) => {
  let failure;
  let calls = 0;
  const { cwd, cache, resolveProject, repo } = await stubResolver(t, async (output) => {
    calls++;
    if (failure) throw Object.assign(new Error("git failed"), failure);
    return output;
  });
  for (const properties of [
    { killed: true, code: null, signal: "SIGTERM" },
    { signal: "SIGKILL", code: null },
    ...["EAGAIN", "EMFILE", "ENFILE", "ENOMEM", "EBUSY", "ETIMEDOUT"].map((code) => ({ code })),
  ]) {
    cache.clear();
    failure = properties;
    assert.equal((await resolveProject()).isWorktree, false);
    assert.equal(cache.has(cwd), false, JSON.stringify(properties));
    failure = undefined;
    assert.equal((await resolveProject()).projectRoot, repo, "the very next request heals");
  }
  for (const properties of [{ code: 128 }, { code: 1 }, { code: "ENOENT" }]) {
    cache.clear();
    failure = properties;
    const fallback = await resolveProject();
    const before = calls;
    assert.equal(await resolveProject(), fallback);
    assert.equal(calls, before, "git refusals and missing git stay cached");
    assert.equal(cache.has(cwd), true);
  }
});

test("a repository with no commit yet is a checkout top level on its branch", async (t) => {
  const repo = await realpath(await mkdtemp(join(tmpdir(), "pi-web-unborn-")));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await git(repo, ["init", "--initial-branch=feature/start"]);
  await mkdir(join(repo, "src"));
  const { resolveProject } = await loadSubject();
  const info = { projectRoot: repo, branch: "feature/start", isWorktree: false, isTopLevel: true };
  assert.deepEqual(await resolveProject(repo), info);
  assert.deepEqual(await resolveProject(join(repo, "src")), { ...info, projectRoot: join(repo, "src"), isTopLevel: false });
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

// worktree-inference
const { invalidateProjectCache, resolveProject } = await jiti.import("./worktree.ts");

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

// worktree-recovery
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

test("isWorktreeRoot tells repository and worktree roots from subdirectories and non-git folders", async (t) => {
  const tempRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-root-")));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const repo = path.join(tempRoot, "repo");
  const linked = path.join(tempRoot, "linked");
  const plain = path.join(tempRoot, "plain");
  await execFileAsync("git", ["init", "-q", repo]);
  await git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "initial"]);
  await git(repo, ["worktree", "add", "-qb", "feature", linked]);
  await mkdir(path.join(repo, "nested", "dir"), { recursive: true });
  await mkdir(path.join(linked, "nested"), { recursive: true });
  await mkdir(plain);

  const { isWorktreeRoot } = await loadSubject();
  assert.equal(await isWorktreeRoot(repo), true);
  assert.equal(await isWorktreeRoot(linked), true);
  assert.equal(await isWorktreeRoot(path.join(repo, "nested", "dir")), false);
  assert.equal(await isWorktreeRoot(path.join(linked, "nested")), false);
  assert.equal(await isWorktreeRoot(path.join(repo, ".git")), false);
  assert.equal(await isWorktreeRoot(plain), null);
});
