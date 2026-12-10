import assert from "node:assert/strict";
import { makeJiti, makeTempDir, withEnv, readJson } from "../../../lib/__fixtures__/test-helpers.mjs";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const jiti = makeJiti(import.meta.url);
const { GET } = await jiti.import("./route.ts");
const { invalidateProjectCache } = await jiti.import("../../../lib/worktree.ts");

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" });
const get = (cwd) => GET(new Request("http://localhost/api/worktrees?" + new URLSearchParams({ cwd })));

async function fixture(t) {
  const temp = await realpath(makeTempDir(t, "pi-web-worktrees-route-"));
  const allowed = join(temp, "allowed");
  globalThis.__piAllowedRootsCache = { roots: new Set([allowed]), expiresAt: Infinity };
  t.after(() => {
    delete globalThis.__piAllowedRootsCache;
    invalidateProjectCache();
  });
  await mkdir(allowed);
  return { temp, allowed };
}

async function checkout(allowed) {
  const repo = join(allowed, "repo");
  const linked = join(allowed, "repo-worktrees", "feature");
  git(allowed, "init", "-q", repo);
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "initial");
  git(repo, "worktree", "add", "-qb", "feature", linked);
  return { repo, linked };
}

test("only allowed missing paths get a cwd-missing refusal", async (t) => {
  const { allowed, temp } = await fixture(t);
  const { repo, linked } = await checkout(allowed);
  git(repo, "worktree", "remove", linked);
  assert.deepEqual(await readJson(await get(linked)), [400, { error: "Directory does not exist: " + linked, reason: "cwd-missing", cwd: linked }]);
  assert.deepEqual(await readJson(await get(join(temp, "outside"))), [403, { error: "Access denied" }]);
});

test("worktrees reports live, stranded and plain folders separately", async (t) => {
  const { allowed } = await fixture(t);
  const { repo, linked } = await checkout(allowed);
  const live = await get(linked);
  assert.equal(live.status, 200);
  const liveBody = await live.json();
  assert.equal(liveBody.isGit, true);
  assert.equal(liveBody.projectRoot, repo);
  assert.equal(liveBody.currentWorktreePath, linked);
  assert.ok(!("removedWorktree" in liveBody));

  git(repo, "worktree", "remove", linked);
  await mkdir(linked, { recursive: true });
  const stranded = await get(linked);
  assert.equal(stranded.status, 200);
  const strandedBody = await stranded.json();
  assert.equal(strandedBody.isGit, false);
  assert.equal(strandedBody.removedWorktree, true);
  assert.equal(strandedBody.projectRoot, repo);
  assert.deepEqual(strandedBody.worktrees, []);

  const plain = await get(allowed);
  assert.equal(plain.status, 200);
  const plainBody = await plain.json();
  assert.equal(plainBody.isGit, false);
  assert.ok(!("removedWorktree" in plainBody));
});

test("a live worktree Git refuses is not removed, whether or not its repo can be listed", { skip: process.platform === "win32" }, async (t) => {
  const { allowed, temp } = await fixture(t);
  const { repo, linked } = await checkout(allowed);
  const globalConfig = join(temp, "gitconfig");
  await writeFile(globalConfig, "");
  await withEnv({ GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" }, async () => {
    for (const trustRepo of [false, true]) {
      if (trustRepo) git(repo, "config", "--global", "--add", "safe.directory", repo);
      invalidateProjectCache();
      const refused = await get(linked);
      assert.equal(refused.status, 200);
      const body = await refused.json();
      assert.equal(body.isGit, false);
      assert.equal(body.projectRoot, repo);
      assert.ok(!("removedWorktree" in body));
    }
  });
});

test("a missing descendant through an outward symlink is refused with 403", { skip: process.platform === "win32" }, async (t) => {
  const { allowed, temp } = await fixture(t);
  const outside = join(temp, "outside");
  await mkdir(outside);
  await symlink(outside, join(allowed, "escape"));

  assert.deepEqual(await readJson(await get(join(allowed, "escape", "missing-child"))), [403, { error: "Access denied" }]);
});

test("a repository subdirectory neither lists, allows nor mutates the enclosing repo's worktrees", async (t) => {
  const { allowed } = await fixture(t);
  const { repo, linked } = await checkout(allowed);
  const { DELETE, POST } = await jiti.import("./route.ts");
  const { getAllowedFileRoots, isExistingFilePathAllowed } = await jiti.import("../../../lib/file-access.ts");
  const mutate = async (handler, method, body) => (await handler(new Request("http://localhost/api/worktrees", {
    method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }))).status;
  const subdir = join(repo, "packages", "public");
  await mkdir(subdir, { recursive: true });
  // Only the subdirectory was opened as a workspace.
  globalThis.__piAllowedRootsCache = { roots: new Set([subdir]), expiresAt: Infinity };

  const [status, body] = await readJson(await get(subdir));
  assert.equal(status, 200);
  assert.equal(body.isGit, true);
  assert.equal(body.isTopLevel, false);
  assert.equal(body.currentWorktreePath, null);
  assert.deepEqual(body.worktrees, []);
  let roots = await getAllowedFileRoots();
  assert.equal(isExistingFilePathAllowed(repo, roots), false);
  assert.equal(isExistingFilePathAllowed(linked, roots), false);

  assert.equal(await mutate(POST, "POST", { cwd: subdir, branch: "escape" }), 403);
  assert.equal(await mutate(DELETE, "DELETE", { cwd: subdir, path: linked, force: true }), 403);
  roots = await getAllowedFileRoots();
  assert.equal(isExistingFilePathAllowed(repo, roots), false);
  assert.equal(existsSync(linked), true);
  assert.equal(existsSync(join(allowed, "repo-worktrees", "escape")), false);

  // The repository root itself still lists and allows its worktrees.
  globalThis.__piAllowedRootsCache = { roots: new Set([repo]), expiresAt: Infinity };
  const [, rootBody] = await readJson(await get(repo));
  assert.equal(rootBody.currentWorktreePath, repo);
  assert.equal(rootBody.worktrees.length, 2);
  assert.equal(isExistingFilePathAllowed(linked, await getAllowedFileRoots()), true);
});
