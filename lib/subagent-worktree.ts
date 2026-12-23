import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { toNativePath } from "./paths";
import { allowFileRoot } from "./allowed-roots";
import { isExistingPathWithinRoots } from "./path-security";
import { projectGitEnvironment } from "./host-environment";

const execFileAsync = promisify(execFile);

export interface IsolatedWorktree {
  path: string;
  workPath: string;
  branch: string;
  baseSha: string;
}

export interface IsolatedWorktreeCleanup {
  hasChanges: boolean | "unknown";
  branch?: string;
  cleanupError?: string;
}

async function git(cwd: string, args: string[], timeout = 10_000): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    timeout,
    maxBuffer: 1024 * 1024,
    env: projectGitEnvironment(),
  });
  return stdout.trim();
}

function realPathOrSelf(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

/** Detached copy in tmpdir. Does not appear under `<repo>-worktrees/`. */
export async function createIsolatedWorktree(
  cwd: string,
  agentId: string,
  /** The branch any changes are kept on; defaults to `pi-web-agent-<id>`. Routines name their own. */
  branch = `pi-web-agent-${agentId.slice(0, 8)}`,
): Promise<IsolatedWorktree> {
  const baseSha = await git(cwd, ["rev-parse", "HEAD"]);
  const topLevel = toNativePath(await git(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel"]));
  const subdir = relative(realPathOrSelf(topLevel), realPathOrSelf(cwd));
  const suffix = randomUUID().slice(0, 8);
  const worktreePath = join(tmpdir(), `pi-web-agent-${agentId.slice(0, 8)}-${suffix}`);
  try {
    await git(cwd, ["worktree", "add", "--detach", worktreePath, "HEAD"], 30_000);
  } catch (error) {
    try { await removeWorktree(cwd, worktreePath); } catch { /* preserve the original failure */ }
    throw error;
  }
  const workPath = subdir ? join(worktreePath, subdir) : worktreePath;
  // HEAD may hold a link here that leaves the checkout, whatever the folder is in the working tree.
  if (!isExistingPathWithinRoots(workPath, new Set([worktreePath]))) {
    try { await removeWorktree(cwd, worktreePath); } catch { /* preserve the refusal */ }
    throw new Error(`Cannot isolate ${cwd}: at HEAD it is missing or links outside the repository`);
  }
  // Only the session's own folder: a subfolder run must not expose the rest of the checkout.
  allowFileRoot(workPath);
  return {
    path: worktreePath,
    workPath,
    branch,
    baseSha,
  };
}

async function removeWorktree(cwd: string, worktreePath: string): Promise<void> {
  try {
    await git(cwd, ["worktree", "remove", "--force", worktreePath], 15_000);
  } catch {
    await git(cwd, ["worktree", "prune"], 5_000);
    if (existsSync(worktreePath)) throw new Error(`Failed to remove isolated worktree: ${worktreePath}`);
  }
}

export async function cleanupIsolatedWorktree(
  cwd: string,
  worktree: IsolatedWorktree,
  description: string,
  commitPrefix = "pi-web-agent",
): Promise<IsolatedWorktreeCleanup> {
  if (!existsSync(worktree.path)) return { hasChanges: "unknown" };
  let hasChanges = false;
  let branch: string | undefined;
  let cleanupError = "Could not inspect checkout changes.";
  try {
    const status = await git(worktree.path, ["status", "--porcelain"]);
    hasChanges = Boolean(status);
    if (status) {
      cleanupError = "Could not commit checkout changes.";
      await git(worktree.path, ["add", "-A"]);
      await git(worktree.path, ["commit", "--no-verify", "-m", `${commitPrefix}: ${description.slice(0, 200)}`]);
    } else {
      const currentSha = await git(worktree.path, ["rev-parse", "HEAD"]);
      if (currentSha === worktree.baseSha) {
        cleanupError = "Could not remove temporary checkout.";
        await removeWorktree(cwd, worktree.path);
        return { hasChanges: false };
      }
      hasChanges = true;
    }

    cleanupError = "Could not preserve commits on a branch.";
    let branchName = worktree.branch;
    try {
      await git(worktree.path, ["branch", branchName]);
    } catch {
      branchName = `${worktree.branch}-${Date.now()}`;
      await git(worktree.path, ["branch", branchName]);
    }
    branch = branchName;
    cleanupError = "Could not remove temporary checkout.";
    await removeWorktree(cwd, worktree.path);
    return { hasChanges: true, branch };
  } catch {
    // A failed inspection must not force-remove work whose state is unknown.
    if (!existsSync(worktree.path)) return branch ? { hasChanges, branch } : { hasChanges: "unknown" };
    return {
      hasChanges,
      ...(branch ? { branch } : {}),
      cleanupError,
    };
  }
}
