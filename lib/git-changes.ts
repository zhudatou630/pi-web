import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import { promisify } from "util";
import { TEXT_PREVIEW_MAX_BYTES } from "./file-types";
import { readOnlyGitEnvironment } from "./host-environment";
import type {
  GitFileDiffResponse,
  GitFileStatus,
  GitStatusResponse,
} from "./git-types";
import {
  classifyGitStatus,
  parseGitPorcelainV1,
  type GitPorcelainEntry,
} from "./git-status";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 10_000;
const GIT_STATUS_MAX_BUFFER = 8 * 1024 * 1024;

async function git(cwd: string, args: string[], { signal, maxBuffer = GIT_STATUS_MAX_BUFFER }: { signal?: AbortSignal; maxBuffer?: number } = {}): Promise<string> {
  signal?.throwIfAborted();
  // git diff HEAD can refresh the index even with optional locks disabled.
  const pending = execFileAsync("git", ["--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false", "-C", cwd, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer,
    signal,
    env: readOnlyGitEnvironment(),
  });
  // execFile can reject on abort before the process has actually exited.
  const closed = new Promise<void>((resolve) => pending.child.once("close", () => resolve()));
  try {
    return (await pending).stdout;
  } finally {
    await closed;
  }
}

async function findRepositoryRoot(cwd: string, signal?: AbortSignal): Promise<string | null> {
  try {
    return (await git(cwd, ["rev-parse", "--show-toplevel"], { signal })).replace(/\r?\n$/, "") || null;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

function realPathOrSelf(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function isEscapingRelative(relative: string): boolean {
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

/**
 * Map a repo-relative git path onto the explorer cwd's spelling so tree nodes
 * match. Containment uses realpath so a symlink cwd and git's toplevel still
 * agree. Files outside cwd are dropped.
 */
export function toCwdSpelledGitPath(
  cwd: string,
  repositoryRoot: string,
  gitRelativePath: string,
): string | null {
  return mapCwdGitPath(cwd, realPathOrSelf(cwd), realPathOrSelf(repositoryRoot), gitRelativePath);
}

function mapCwdGitPath(cwd: string, realCwd: string, realRoot: string, gitRelativePath: string): string | null {
  const absFromRoot = path.resolve(realRoot, gitRelativePath);
  const relFromCwd = path.relative(realCwd, absFromRoot);
  if (isEscapingRelative(relFromCwd)) return null;
  const cwdPrefix = cwd.replace(/[\\/]+$/, "") || cwd;
  if (!relFromCwd || relFromCwd === ".") return cwdPrefix;
  return `${cwdPrefix}/${relFromCwd.split(path.sep).join("/")}`;
}

function toRepoRelativePath(cwd: string, repositoryRoot: string, filePath: string): string | null {
  const realRoot = realPathOrSelf(repositoryRoot);
  const realCwd = realPathOrSelf(cwd);
  const resolvedFile = path.resolve(filePath);
  let rel = path.relative(realRoot, resolvedFile);
  if (isEscapingRelative(rel)) {
    const relFromCwd = path.relative(path.resolve(cwd), resolvedFile);
    if (isEscapingRelative(relFromCwd)) return null;
    rel = path.relative(realRoot, path.resolve(realCwd, relFromCwd));
  }
  if (isEscapingRelative(rel)) return null;
  return toGitPath(rel);
}

function toGitPath(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

async function readStatusEntries(repositoryRoot: string, pathspec?: string, signal?: AbortSignal): Promise<GitPorcelainEntry[]> {
  const args = [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ];
  if (pathspec) args.push("--", pathspec);
  const output = await git(repositoryRoot, args, { signal });
  return parseGitPorcelainV1(output);
}

type LineStats = { additions: number; deletions: number; paired?: boolean };

/** Tracked +/− per repo-relative path (a numstat-paired rename counts on its new path only, `paired`). */
async function readTrackedLineStats(repositoryRoot: string, cwd: string, signal: AbortSignal): Promise<Map<string, LineStats>> {
  const relativeCwd = toGitPath(path.relative(repositoryRoot, cwd));
  const pathspec = relativeCwd || ".";
  const stats = new Map<string, LineStats>();
  try {
    const output = await git(repositoryRoot, [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--numstat",
      "-z",
      "HEAD",
      "--",
      pathspec,
    ], { signal });
    // `-z`: "add\tdel\tpath\0", or "add\tdel\t\0old\0new\0" for a rename.
    const fields = output.split("\0");
    for (let i = 0; i < fields.length; i++) {
      const [added, deleted, ...name] = fields[i].split("\t");
      if (deleted === undefined) continue;
      let gitPath = name.join("\t");
      let paired = false;
      if (!gitPath) {
        gitPath = fields[i + 2] ?? "";
        i += 2;
        paired = true;
      }
      if (!gitPath) continue;
      // Binary files report "-": they have no line counts.
      stats.set(gitPath, { additions: Number(added) || 0, deletions: Number(deleted) || 0, ...(paired && { paired }) });
    }
  } catch {
    signal.throwIfAborted();
    // No HEAD yet, or git failed: no line counts.
  }
  return stats;
}

async function countUntrackedTextLines(filePath: string, buffer: Buffer, signal?: AbortSignal): Promise<number> {
  try {
    const stat = await fs.promises.lstat(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > TEXT_PREVIEW_MAX_BYTES || signal?.aborted) return 0;
    const handle = await fs.promises.open(filePath, "r");
    try {
      let read = 0;
      let lines = 0;
      let last = -1;
      while (read < stat.size && !signal?.aborted) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, stat.size - read), null);
        if (!bytesRead) break;
        const chunk = buffer.subarray(0, bytesRead);
        if (hasNullByte(chunk)) return 0;
        for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) lines++;
        last = chunk[bytesRead - 1];
        read += bytesRead;
      }
      return read ? lines + (last === 10 ? 0 : 1) : 0;
    } finally {
      await handle.close();
    }
  } catch {
    return 0;
  }
}

/** Adds each untracked text file's line count to its `additions`. */
async function countUntrackedLines(files: GitFileStatus[], signal?: AbortSignal): Promise<void> {
  let next = 0;
  // Four workers share libuv's default pool without queueing thousands of reads.
  await Promise.all(Array.from({ length: Math.min(4, files.length) }, async () => {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    while (next < files.length && !signal?.aborted) {
      const file = files[next++];
      if (file.status === "untracked") {
        file.additions = await countUntrackedTextLines(file.filePath, buffer, signal);
      }
      if (next % 1000 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }));
  signal?.throwIfAborted();
}

type Waiter = ReturnType<typeof Promise.withResolvers<GitStatusResponse>>;
class StatusRound {
  controller = new AbortController();
  waiters = new Set<Waiter>();
  next?: StatusRound;
}
const running = new Map<string, StatusRound>();

async function runRounds(key: string, cwd: string, lines: boolean, round: StatusRound) {
  for (;;) {
    running.set(key, round);
    try {
      const status = await scanGitStatus(cwd, round.controller.signal, lines);
      for (const waiter of round.waiters) waiter.resolve(status);
    } catch (error) {
      for (const waiter of round.waiters) waiter.reject(error);
    }
    if (!round.next?.waiters.size) break;
    round = round.next;
  }
  running.delete(key);
}

/**
 * `lines: false` skips the +/− line counts (numstat, untracked file reads) for a file count only;
 * otherwise each file carries its own uncommitted `additions`/`deletions` and the totals add them up.
 */
export async function getGitStatus(cwd: string, signal?: AbortSignal, { lines = true }: { lines?: boolean } = {}): Promise<GitStatusResponse> {
  signal?.throwIfAborted();
  cwd = path.resolve(cwd);
  const key = JSON.stringify([cwd, lines]);
  const active = running.get(key);
  const round = active ? (active.next ??= new StatusRound()) : new StatusRound();
  const waiter = Promise.withResolvers<GitStatusResponse>();
  round.waiters.add(waiter);
  const abort = () => {
    round.waiters.delete(waiter);
    waiter.reject(signal!.reason);
    if (!round.waiters.size && running.get(key) === round) round.controller.abort();
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (!active) void runRounds(key, cwd, lines, round);
  try {
    return await waiter.promise;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

async function scanGitStatus(cwd: string, signal: AbortSignal, lines: boolean): Promise<GitStatusResponse> {
  const repositoryRoot = await findRepositoryRoot(cwd, signal);
  signal.throwIfAborted();
  if (!repositoryRoot) {
    return {
      isGitRepository: false,
      repositoryRoot: null,
      files: [],
      additions: 0,
      deletions: 0,
    };
  }

  // Resolve once per request, not twice for each status/rename entry.
  const [realRoot, realCwd] = await Promise.all([repositoryRoot, cwd].map(async (p) =>
    fs.promises.realpath(p).catch(() => path.resolve(p))));
  signal?.throwIfAborted();
  const [status, stats] = await Promise.allSettled([
    readStatusEntries(repositoryRoot, undefined, signal),
    lines ? readTrackedLineStats(realRoot, realCwd, signal) : null,
  ]);
  if (status.status === "rejected") throw status.reason;
  if (stats.status === "rejected") throw stats.reason;
  const entries = status.value;
  const trackedLineStats = stats.value;
  const lineStatsByPath = new Map<string, LineStats>();
  for (const [gitPath, stats] of trackedLineStats ?? []) {
    const filePath = mapCwdGitPath(cwd, realCwd, realRoot, gitPath);
    if (filePath) lineStatsByPath.set(filePath, stats);
  }
  const statsFor = (filePath?: string): Partial<LineStats> => {
    if (!lines) return {};
    const { additions, deletions } = (filePath ? lineStatsByPath.get(filePath) : undefined) ?? { additions: 0, deletions: 0 };
    return { additions, deletions };
  };
  // A staged rename whose content was then rewritten no longer pairs in `diff HEAD`: numstat lists the
  // old path as D and the new one as A. Give the rename row the old path's deletions unless a row of its own has them.
  // Only tracked rows read numstat for their own path (`??` rows never do), and each old path is handed out once.
  const ownPaths = new Set(entries.flatMap((entry) =>
    entry.indexStatus === "?" ? [] : [mapCwdGitPath(cwd, realCwd, realRoot, entry.path)]));
  const consumedOldPaths = new Set<string>();
  // Copies keep the source file: it is not deleted.
  const isCopy = (entry: GitPorcelainEntry) => `${entry.indexStatus}${entry.worktreeStatus}`.includes("C");
  const renameStats = (filePath: string, entry: GitPorcelainEntry): Partial<LineStats> => {
    const own = statsFor(filePath);
    if (!lines || !entry.originalPath || isCopy(entry) || lineStatsByPath.get(filePath)?.paired) return own;
    const oldPath = mapCwdGitPath(cwd, realCwd, realRoot, entry.originalPath);
    if (!oldPath || ownPaths.has(oldPath) || consumedOldPaths.has(oldPath)) return own;
    const old = lineStatsByPath.get(oldPath);
    consumedOldPaths.add(oldPath);
    return old ? { additions: own.additions, deletions: (own.deletions ?? 0) + old.deletions } : own;
  };
  const files: GitFileStatus[] = [];
  for (let index = 0; index < entries.length; index++) {
    if (index % 1000 === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      signal?.throwIfAborted();
    }
    const entry = entries[index];
    let filePath = mapCwdGitPath(cwd, realCwd, realRoot, entry.path);
    const classified = classifyGitStatus(entry);
    // Renamed out of the cwd: the source left it. A copy out of it changed nothing here.
    if (!filePath && entry.originalPath && !isCopy(entry)) {
      filePath = mapCwdGitPath(cwd, realCwd, realRoot, entry.originalPath);
      if (filePath) {
        files.push({
          filePath,
          status: "deleted",
          code: "D",
          indexStatus: entry.indexStatus,
          worktreeStatus: entry.worktreeStatus,
          ...statsFor(filePath),
        });
        continue;
      }
    }
    if (!filePath) continue;
    files.push({
      filePath,
      ...classified,
      indexStatus: entry.indexStatus,
      worktreeStatus: entry.worktreeStatus,
      // `git rm --cached` lists a path twice (D and ??): numstat belongs to the tracked entry only.
      ...(classified.status === "untracked" ? statsFor() : renameStats(filePath, entry)),
    });
  }
  if (lines) await countUntrackedLines(files, signal);

  return {
    isGitRepository: true,
    repositoryRoot,
    files,
    additions: files.reduce((sum, file) => sum + (file.additions ?? 0), 0),
    deletions: files.reduce((sum, file) => sum + (file.deletions ?? 0), 0),
  };
}

function hasNullByte(content: Buffer): boolean {
  return content.includes(0);
}

function createAddedFilePatch(gitPath: string, content: string): string {
  const header = [
    `diff --git a/${gitPath} b/${gitPath}`,
    "new file mode 100644",
  ];
  if (content === "") return header.join("\n");
  const hasTrailingNewline = content.endsWith("\n");
  const lines = content.split("\n");
  if (hasTrailingNewline) lines.pop();
  const body = lines.map((line) => `+${line}`).join("\n");
  const noNewlineMarker = !hasTrailingNewline && lines.length > 0
    ? "\n\\ No newline at end of file"
    : "";
  return [
    ...header,
    "--- /dev/null",
    `+++ b/${gitPath}`,
    `@@ -0,0 +1,${lines.length} @@`,
    `${body}${noNewlineMarker}`,
  ].join("\n");
}

async function readStagedRenameSource(repositoryRoot: string, relativePath: string): Promise<string | undefined> {
  try {
    // Leave both paths in scope for rename detection, without scanning the worktree.
    const output = await git(repositoryRoot, ["diff", "--cached", "--no-ext-diff", "-M", "--name-status", "-z", "HEAD", "--"]);
    const fields = output.split("\0");
    for (let i = 0; i < fields.length - 1;) {
      const status = fields[i++][0];
      const source = fields[i++];
      if (status === "R" || status === "C") {
        const destination = fields[i++];
        if (status === "R" && destination === relativePath) return source;
      }
    }
  } catch {
    // No HEAD yet, or git failed: keep the path-scoped status.
  }
}

async function createTrackedFilePatch(
  repositoryRoot: string,
  relativePath: string,
  originalPath?: string,
): Promise<string | null> {
  const paths = originalPath && originalPath !== relativePath
    ? [originalPath, relativePath]
    : [relativePath];
  try {
    return await git(repositoryRoot, [
      "diff",
      "--no-color",
      "--no-ext-diff",
      // A nested checkout's own textconv driver would run a command just to show a preview.
      "--no-textconv",
      "--unified=3",
      "HEAD",
      "--",
      ...paths,
    ], { maxBuffer: TEXT_PREVIEW_MAX_BYTES * 4 });
  } catch {
    return null;
  }
}

/**
 * The file spelled through its nearest existing folder's real path, so a symlinked folder
 * inside the cwd and git's toplevel agree; a deleted file keeps its missing segments.
 */
function realSpelledPath(filePath: string): { existingDir: string; realPath: string } {
  const resolved = path.resolve(filePath);
  let dir = path.dirname(resolved);
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  return { existingDir: dir, realPath: path.join(realPathOrSelf(dir), path.relative(dir, resolved)) };
}

export async function getGitFileDiff(cwd: string, filePath: string): Promise<GitFileDiffResponse> {
  // The file's own repository, not the cwd's: a cwd may be a plain folder of several
  // repositories, or hold a nested checkout.
  const { existingDir, realPath } = realSpelledPath(filePath);
  const repositoryRoot = await findRepositoryRoot(existingDir) ?? await findRepositoryRoot(cwd);
  const relativePath = repositoryRoot ? toRepoRelativePath(cwd, repositoryRoot, realPath) : null;
  if (!repositoryRoot || !relativePath) return { supported: false };

  const resolvedFilePath = path.resolve(filePath);
  const entries = await readStatusEntries(repositoryRoot, relativePath);
  let entry = entries.find((candidate) => candidate.path === relativePath);
  if (!entry) return { supported: false };

  if (entry.indexStatus === "A" && classifyGitStatus(entry).status !== "conflict") {
    const originalPath = await readStagedRenameSource(repositoryRoot, relativePath);
    if (originalPath) entry = { ...entry, indexStatus: "R", originalPath };
  }

  const { status } = classifyGitStatus(entry);
  if (status === "deleted") {
    const patch = await createTrackedFilePatch(repositoryRoot, relativePath, entry.originalPath);
    if (!patch?.trim()) return { supported: false, status };
    return { supported: true, status, patch };
  }

  let patch: string;
  if (status === "untracked") {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(resolvedFilePath);
    } catch {
      return { supported: false, status };
    }
    if (!stat.isFile() || stat.size > TEXT_PREVIEW_MAX_BYTES) return { supported: false, status };
    const currentBuffer = fs.readFileSync(resolvedFilePath);
    if (hasNullByte(currentBuffer)) return { supported: false, status };
    const newContent = currentBuffer.toString("utf8");
    patch = createAddedFilePatch(relativePath, newContent);
  } else {
    const trackedPatch = await createTrackedFilePatch(repositoryRoot, relativePath, entry.originalPath);
    if (trackedPatch === null) {
      if (status !== "added") return { supported: false };
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(resolvedFilePath);
      } catch {
        return { supported: false, status };
      }
      if (!stat.isFile() || stat.size > TEXT_PREVIEW_MAX_BYTES) return { supported: false, status };
      const currentBuffer = fs.readFileSync(resolvedFilePath);
      if (hasNullByte(currentBuffer)) return { supported: false, status };
      const newContent = currentBuffer.toString("utf8");
      patch = createAddedFilePatch(relativePath, newContent);
    } else {
      patch = trackedPatch;
    }
  }

  if (!patch.trim()) return { supported: false, status };
  return { supported: true, status, patch };
}
