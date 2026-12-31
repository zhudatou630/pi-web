import { execFile } from "child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "fs";
import { basename, dirname, join, resolve } from "path";
import { promisify } from "util";
import { allowFileRoot } from "./allowed-roots";
import { projectGitEnvironment } from "./host-environment";
import { samePath, toNativePath } from "./paths";
import { getGlobalSingleton } from "./server-singleton";

const execFileAsync = promisify(execFile);

// Project resolution: cwd → { projectRoot, branch }
//
// A worktree's `git rev-parse --git-common-dir` points at the *main* repo's
// .git directory, so its parent is the project root shared by all worktrees
// (a bare clone is its own root). Non-git directories resolve to themselves.
// Results are cached on globalThis (hot-reload safe) with a short TTL;
// add/remove worktree invalidates eagerly.

export interface ProjectInfo {
  projectRoot: string;
  /** Current branch of the cwd, null for non-git dirs or detached HEAD */
  branch: string | null;
  /** True when cwd is a linked worktree (not the main checkout) */
  isWorktree: boolean;
  /** True when cwd is the top-level directory of a checkout (main or linked).
   *  False for repo subdirectories and non-git dirs — the worktree switcher
   *  is only meaningful at the top level. */
  isTopLevel: boolean;
}

export interface WorktreeInfo {
  path: string;
  branch: string | null;
  isMain: boolean;
}

declare global {
  var __piProjectCache: Map<string, { info: ProjectInfo; expiresAt: number }> | undefined;
  var __piPendingProjects: Map<string, Promise<ProjectInfo>> | undefined;
}

const PROJECT_CACHE_TTL_MS = 60_000;

export function isEphemeralAgentWorktreePath(worktreePath: string): boolean {
  return basename(worktreePath).startsWith("pi-web-agent-");
}

function getProjectCache(): Map<string, { info: ProjectInfo; expiresAt: number }> {
  if (!globalThis.__piProjectCache) globalThis.__piProjectCache = new Map();
  return globalThis.__piProjectCache;
}

export function invalidateProjectCache(): void {
  // Replace, not clear: a lookup still running writes into the maps it started with.
  globalThis.__piProjectCache = new Map();
  globalThis.__piPendingProjects = new Map();
}

/** Large repositories can take minutes to check out; the default 10s is far too short. */
const WORKTREE_ADD_TIMEOUT_MS = 5 * 60_000;

export async function git(cwd: string, args: string[], timeout = 10_000): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    timeout,
    maxBuffer: 1024 * 1024,
    // Pin the message locale so error-text matching (e.g. the dirty-worktree
    // detection in the DELETE route) works regardless of system language.
    env: projectGitEnvironment(),
  });
  return stdout.trim();
}

export function realPathOrSelf(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

/**
 * The folder a repository's worktrees group under, from its common git dir.
 * A checkout's `.git` stands in that folder, and so does a bare repo that a
 * `.git` file beside it points at (`project/.bare`). Any other bare clone
 * (`parent/repo.git`) is its own root: its parent may hold other repositories,
 * whose worktrees would otherwise all land in one project.
 */
function repoRootFromCommonDir(commonDir: string): string {
  const parent = dirname(commonDir);
  if (basename(commonDir) === ".git") return parent;
  try {
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(join(parent, ".git"), "utf8"));
    if (match && samePath(realPathOrSelf(resolve(parent, match[1])), realPathOrSelf(commonDir))) return parent;
  } catch {
    // No `.git` file beside it (a `.git` directory belongs to another repo).
  }
  return commonDir;
}

/**
 * addWorktree() places worktrees in `<repoRoot>-worktrees/<dir>`. When such a
 * directory is missing or stranded without a working git pointer, group its
 * sessions under the main repo instead of letting them dangle as a phantom project.
 * The dir name is the sanitized branch name — close enough for display.
 */
export function inferRemovedWorktree(cwd: string): ProjectInfo | null {
  const parent = dirname(cwd);
  if (!parent.endsWith("-worktrees")) return null;
  const repoRoot = parent.slice(0, -"-worktrees".length);
  if (!repoRoot) return null;
  // Bare inference also needs config evidence: these names alone can be plain folders.
  let isRepo = existsSync(join(repoRoot, ".git"));
  if (!isRepo && ["HEAD", "objects", "refs"].every((name) => existsSync(join(repoRoot, name)))) {
    try {
      let inCore = false;
      for (const line of readFileSync(join(repoRoot, "config"), "utf8").split(/\r?\n/)) {
        if (/^\s*\[/.test(line)) inCore = /^\s*\[\s*core\s*\]\s*(?:[#;].*)?$/i.test(line);
        else if (inCore && /^\s*bare\s*=/i.test(line)) isRepo = /^\s*bare\s*=\s*true\s*(?:[#;].*)?$/i.test(line);
      }
    } catch {
      // Missing or unreadable config is not evidence of a bare repository.
    }
  }
  if (!isRepo) return null;
  return { projectRoot: realPathOrSelf(repoRoot), branch: basename(cwd), isWorktree: true, isTopLevel: true };
}

// A session listing can miss the cache for every cwd at once.
const projectSlots = getGlobalSingleton("__piProjectResolveSlots", () => ({
  available: 6, waiting: new Array<() => void>(),
}));

async function withProjectSlot(run: () => Promise<ProjectInfo>): Promise<ProjectInfo> {
  if (projectSlots.available) projectSlots.available--;
  else await new Promise<void>((start) => projectSlots.waiting.push(start));
  try {
    return await run();
  } finally {
    const next = projectSlots.waiting.shift();
    if (next) next();
    else projectSlots.available++;
  }
}

export async function resolveProject(cwd: string, runGit = git): Promise<ProjectInfo> {
  const cache = getProjectCache();
  const cached = cache.get(cwd);
  if (cached && cached.expiresAt > Date.now()) return cached.info;

  const pending = (globalThis.__piPendingProjects ??= new Map());
  const current = pending.get(cwd);
  if (current) return current;

  const task = withProjectSlot(() => resolveUncachedProject(cwd, cache, runGit))
    .finally(() => pending.delete(cwd));
  pending.set(cwd, task);
  return task;
}

async function resolveUncachedProject(cwd: string, cache: ReturnType<typeof getProjectCache>, runGit: typeof git): Promise<ProjectInfo> {
  let info: ProjectInfo;
  try {
    if (!existsSync(cwd)) {
      info = inferRemovedWorktree(cwd) ?? { projectRoot: cwd, branch: null, isWorktree: false, isTopLevel: false };
      cache.set(cwd, { info, expiresAt: Date.now() + PROJECT_CACHE_TTL_MS });
      return info;
    }
    const pathArgs = ["rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir", "--show-toplevel"];
    const out = await runGit(cwd, [...pathArgs, "--abbrev-ref", "HEAD"]).catch(async (error: { stderr?: string }) => {
      // Before the first commit HEAD names a branch but no revision, which fails the whole run.
      if (!error.stderr?.includes("ambiguous argument 'HEAD'")) throw error;
      return `${await runGit(cwd, pathArgs)}\n${await runGit(cwd, ["symbolic-ref", "--short", "HEAD"])}`;
    });
    const [commonDirRaw, gitDirRaw, toplevelRaw, ref] = out.split("\n").map((l) => l.trim());
    // Only the first three lines are paths — `ref` is a branch name and must
    // keep its forward slashes (`feature/foo`).
    const [commonDir, gitDir, toplevel] = [commonDirRaw, gitDirRaw, toplevelRaw].map(toNativePath);
    // git prints resolved (symlink-free) paths; normalize cwd the same way
    const realCwd = realPathOrSelf(cwd);
    // For a linked worktree, --git-dir differs from --git-common-dir.
    // Only collapse *worktree toplevels* into the main repo. A session whose
    // cwd is a subdirectory of a repo keeps its own project identity —
    // grouping subdirs under the repo root would change where new sessions
    // are created for existing users.
    const isTopLevel = samePath(toplevel, realCwd);
    const isWorktreeTopLevel = !samePath(gitDir, commonDir) && isTopLevel;
    const topLevelProjectRoot = isWorktreeTopLevel ? repoRootFromCommonDir(commonDir) : toplevel;
    info = {
      projectRoot: isTopLevel ? realPathOrSelf(topLevelProjectRoot) : cwd,
      branch: ref && ref !== "HEAD" ? ref : null,
      isWorktree: isWorktreeTopLevel,
      isTopLevel,
    };
  } catch (error) {
    info = { projectRoot: cwd, branch: null, isWorktree: false, isTopLevel: false };
    const { code, killed, signal } = error as { code?: unknown; killed?: boolean; signal?: unknown };
    // Spawn/read failures and kills are not git's answer; missing git is stable.
    if (killed || signal || (typeof code === "string" && code !== "ENOENT")) return info;
    try {
      if (!lstatSync(join(cwd, ".git"), { throwIfNoEntry: false })?.isDirectory()) {
        info = inferRemovedWorktree(cwd) ?? info;
      }
    } catch {
      // If the marker cannot be inspected, do not assume it belongs to another repo.
    }
  }

  cache.set(cwd, { info, expiresAt: Date.now() + PROJECT_CACHE_TTL_MS });
  return info;
}

// Worktree operations
//
// These take any directory inside the repo (a worktree, the main checkout, or
// a subdirectory) and resolve the main repo root themselves via the git
// common dir, so callers can pass session cwds directly.

/** Main repo root (parent of the shared .git dir, or a bare clone), or throws for non-git dirs */
async function getRepoRoot(cwd: string): Promise<string> {
  const commonDir = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return realPathOrSelf(repoRootFromCommonDir(toNativePath(commonDir)));
}

const pendingWorktreeListsByEpoch = new WeakMap<object, Map<string, Promise<WorktreeInfo[]>>>();

async function listUncachedWorktrees(cwd: string): Promise<WorktreeInfo[]> {
  const out = await git(cwd, ["worktree", "list", "--porcelain"]);
  const worktrees: WorktreeInfo[] = [];
  let current: (Partial<WorktreeInfo> & { prunable?: boolean }) | null = null;

  const flush = () => {
    if (current?.path) {
      // Prunable worktrees point at missing/broken gitdirs and cannot be
      // browsed or selected usefully. Also skip vanished paths even if git has
      // not marked them prunable yet.
      if (!current.prunable && existsSync(current.path) && !isEphemeralAgentWorktreePath(current.path)) {
        worktrees.push({
          path: current.path,
          branch: current.branch ?? null,
          isMain: worktrees.length === 0,
        });
      }
    }
    current = null;
  };

  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      flush();
      current = { path: toNativePath(line.slice("worktree ".length).trim()) };
    } else if (line.startsWith("branch ") && current) {
      current.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
    } else if (line.startsWith("prunable") && current) {
      current.prunable = true;
    } else if (line.trim() === "") {
      flush();
    }
  }
  flush();
  return worktrees;
}

export async function listWorktrees(cwd: string): Promise<WorktreeInfo[]> {
  // Coalesce concurrent identical lookups within the same project-cache epoch.
  const epoch = getProjectCache();
  let pending = pendingWorktreeListsByEpoch.get(epoch);
  if (!pending) {
    pending = new Map();
    pendingWorktreeListsByEpoch.set(epoch, pending);
  }
  const current = pending.get(cwd);
  if (current) return current;

  const task = listUncachedWorktrees(cwd).finally(() => pending.delete(cwd));
  pending.set(cwd, task);
  return task;
}

function findWorktreeByPath(worktrees: readonly WorktreeInfo[], candidate: string): WorktreeInfo | undefined {
  return worktrees.find((worktree) => samePath(worktree.path, candidate));
}

export function findCurrentWorktreePath(worktrees: readonly WorktreeInfo[], cwd: string): string | null {
  return findWorktreeByPath(worktrees, realPathOrSelf(cwd))?.path ?? null;
}

/**
 * Whether `cwd` is a repository root (main checkout, bare clone, `.bare`
 * project root) or a linked worktree's top level, not a subdirectory inside a
 * repository. `null` when `cwd` is outside Git (or Git cannot confirm it).
 */
export async function isWorktreeRoot(
  cwd: string,
  knownWorktrees?: readonly WorktreeInfo[],
): Promise<boolean | null> {
  let repoRoot: string;
  try {
    repoRoot = await getRepoRoot(cwd);
  } catch {
    return null;
  }
  const realCwd = realPathOrSelf(cwd);
  if (samePath(repoRoot, realCwd)) return true;
  try {
    const worktrees = knownWorktrees ?? await listWorktrees(cwd);
    return findCurrentWorktreePath(worktrees, realCwd) !== null;
  } catch {
    return null;
  }
}

function sanitizeBranchForDir(branch: string): string {
  return branch.replace(/[\/\\:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "");
}

export async function addWorktree(cwd: string, branch: string): Promise<{ path: string; branch: string }> {
  const trimmed = branch.trim();
  if (!trimmed) throw new Error("Branch name is required");

  const dirName = sanitizeBranchForDir(trimmed);
  if (!dirName) throw new Error(`Invalid branch name: ${branch}`);

  const repoRoot = await getRepoRoot(cwd);
  const baseDir = `${resolve(repoRoot)}-worktrees`;
  const worktreePath = join(baseDir, dirName);
  if (existsSync(worktreePath)) {
    throw new Error(`Directory already exists: ${worktreePath}`);
  }
  mkdirSync(baseDir, { recursive: true });

  // Reuse the branch if it already exists, otherwise create it. Creating it does
  // not fetch implicitly: the user's action should not silently hit the network,
  // so an existing remote-tracking branch is the start point when one is already
  // known locally, falling back to HEAD.
  let branchExists = false;
  try {
    await git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${trimmed}`]);
    branchExists = true;
  } catch {
    branchExists = false;
  }

  let remoteStart: string | null = null;
  if (!branchExists) {
    try {
      await git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${trimmed}`]);
      remoteStart = `refs/remotes/origin/${trimmed}`;
    } catch {
      remoteStart = null;
    }
  }

  try {
    if (branchExists) {
      // A large repository can spend far longer than 10s on checkout.
      await git(repoRoot, ["worktree", "add", "--", worktreePath, trimmed], WORKTREE_ADD_TIMEOUT_MS);
    } else if (remoteStart) {
      await git(repoRoot, ["worktree", "add", "-b", trimmed, "--", worktreePath, remoteStart], WORKTREE_ADD_TIMEOUT_MS);
    } else {
      await git(repoRoot, ["worktree", "add", "-b", trimmed, "--", worktreePath], WORKTREE_ADD_TIMEOUT_MS);
    }
  } catch (error) {
    throw new Error(extractGitError(error));
  }

  allowFileRoot(worktreePath);
  invalidateProjectCache();
  return { path: worktreePath, branch: trimmed };
}

export async function removeWorktree(cwd: string, worktreePath: string, force = false): Promise<void> {
  const worktrees = await listWorktrees(cwd);
  const target = findWorktreeByPath(worktrees, worktreePath);
  if (!target) throw new Error(`Not a worktree of this repository: ${worktreePath}`);
  if (target.isMain) throw new Error("Cannot remove the main worktree");

  try {
    await git(cwd, ["worktree", "remove", ...(force ? ["--force"] : []), target.path]);
  } catch (error) {
    throw new Error(extractGitError(error));
  }
  invalidateProjectCache();
}

function extractGitError(error: unknown): string {
  const stderr = (error as { stderr?: string }).stderr;
  if (typeof stderr === "string" && stderr.trim()) return stderr.trim();
  return error instanceof Error ? error.message : String(error);
}
