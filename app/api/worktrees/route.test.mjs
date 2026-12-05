import assert from "node:assert/strict";
import { makeJiti } from "../../../lib/__fixtures__/test-helpers.mjs";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const jiti = makeJiti(import.meta.url);
const { GET } = await jiti.import("./route.ts");
const { invalidateProjectCache } = await jiti.import("../../../lib/worktree.ts");

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" });
const get = (cwd) => GET(new Request("http://localhost/api/worktrees?" + new URLSearchParams({ cwd })));

async function fixture(t) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "pi-web-worktrees-route-")));
  const allowed = join(temp, "allowed");
  globalThis.__piAllowedRootsCache = { roots: new Set([allowed]), expiresAt: Infinity };
  t.after(() => {
    delete globalThis.__piAllowedRootsCache;
    invalidateProjectCache();
    return rm(temp, { recursive: true, force: true });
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
  const missing = await get(linked);
  assert.equal(missing.status, 400);
  assert.deepEqual(await missing.json(), { error: "Directory does not exist: " + linked, reason: "cwd-missing", cwd: linked });
  const denied = await get(join(temp, "outside"));
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: "Access denied" });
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
  const vars = { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" };
  for (const [key, value] of Object.entries(vars)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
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

test("a missing descendant through an outward symlink is refused with 403", { skip: process.platform === "win32" }, async (t) => {
  const { allowed, temp } = await fixture(t);
  const outside = join(temp, "outside");
  await mkdir(outside);
  await symlink(outside, join(allowed, "escape"));

  const res = await get(join(allowed, "escape", "missing-child"));
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "Access denied" });
});
