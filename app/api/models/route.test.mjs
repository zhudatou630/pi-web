import assert from "node:assert/strict";
import { makeJiti } from "../../../lib/__fixtures__/test-helpers.mjs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const jiti = makeJiti(import.meta.url);
const { GET } = await jiti.import("./route.ts");
const { loadModelsWithCache, invalidateModelsCache } = await jiti.import("../../../lib/models-cache.ts");
const get = (cwd) => GET(new Request("http://localhost/api/models?" + new URLSearchParams({ cwd })));

async function fixture(t) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "pi-web-models-route-")));
  const repo = join(temp, "repo");
  const removed = join(temp, "repo-worktrees", "feature");
  const roots = new Set([repo]);
  globalThis.__piAllowedRootsCache = { roots, expiresAt: Infinity };
  t.after(() => {
    delete globalThis.__piAllowedRootsCache;
    invalidateModelsCache();
    return rm(temp, { recursive: true, force: true });
  });
  await mkdir(join(repo, ".git"), { recursive: true });
  return { temp, repo, removed, roots };
}

test("removed worktree models come from the allowed repo without caching missingCwd on it", async (t) => {
  const { repo, removed, roots } = await fixture(t);
  const models = { "custom:test": "Repo Model" };
  await loadModelsWithCache(repo, async () => ({ models }));

  const result = await get(removed);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { models, missingCwd: removed });
  assert.deepEqual(await (await get(repo)).json(), { models });

  roots.delete(repo);
  roots.add(removed);
  const denied = await get(removed);
  assert.equal(denied.status, 400);
  assert.deepEqual(await denied.json(), { error: "Directory does not exist: " + removed, reason: "cwd-missing", cwd: removed });
});

test("a safe model-load failure retains the missing worktree cwd", async (t) => {
  const { repo, removed } = await fixture(t);
  const failure = Promise.reject(new Error("private provider configuration"));
  await failure.catch(() => {});
  globalThis.__piModelsCacheState.inFlight.set(repo, failure);
  t.after(() => globalThis.__piModelsCacheState.inFlight.delete(repo));

  const result = await get(removed);
  assert.equal(result.status, 200);
  const body = await result.json();
  assert.equal(body.missingCwd, removed);
  assert.match(body.modelError, /temporarily unavailable/);
  assert.deepEqual(body.modelList, []);
});

test("unauthorized paths never disclose existence or file type", async (t) => {
  const { temp, repo } = await fixture(t);
  const outsideMissing = join(temp, "outside-missing");
  const outsideFile = join(temp, "outside-file.txt");
  const outsideDir = join(temp, "outside-dir");
  await writeFile(outsideFile, "secret");
  await mkdir(outsideDir);

  for (const target of [outsideMissing, outsideFile, outsideDir]) {
    const res = await get(target);
    assert.equal(res.status, 403, `expected 403 for ${target}`);
    assert.deepEqual(await res.json(), { error: "Access denied" });
  }

  if (process.platform !== "win32") {
    const link = join(repo, "outlink");
    await symlink(outsideDir, link);
    const escapedMissing = await get(join(link, "does-not-exist"));
    assert.equal(escapedMissing.status, 403);
    assert.deepEqual(await escapedMissing.json(), { error: "Access denied" });
  }
});
