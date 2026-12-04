import assert from "node:assert/strict";
import test from "node:test";
import { newSessionCwdIsGone, newSessionCwdOf } from "./worktree-recovery.ts";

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
