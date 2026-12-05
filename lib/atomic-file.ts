import { randomUUID } from "crypto";
import { chmodSync, lstatSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { basename, dirname, join } from "path";
import lockfile, { type LockOptions } from "proper-lockfile";

export const STORE_LOCK_OPTIONS = {
  realpath: false,
  retries: { retries: 10, factor: 2, minTimeout: 25, maxTimeout: 500 },
  onCompromised() {},
};

/** A custom compromise handler lets the editor check that it still holds the lock before writing. */
export async function withFileLock<T>(
  path: string, { ignoreReleaseError, ...options }: LockOptions & { ignoreReleaseError?: boolean },
  operation: (checkLock: () => void) => T,
): Promise<Awaited<T>> {
  let compromised: Error | undefined;
  const onCompromised = options.onCompromised;
  const release = await lockfile.lock(path, onCompromised ? {
    ...options,
    onCompromised(error) { compromised = error; onCompromised(error); },
  } : options);
  try {
    return await operation(() => { if (compromised) throw compromised; });
  } finally {
    const released = release();
    await (ignoreReleaseError ? released.catch(() => undefined) : released);
  }
}

export function readJsonObjectSync(path: string, invalidObjectMessage: string, allowEmpty = false): Record<string, unknown> {
  const text = readFileSync(path, "utf8");
  const value: unknown = JSON.parse(allowEmpty ? text.replace(/^\uFEFF/, "").trim() || "{}" : text);
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(invalidObjectMessage);
  return value as Record<string, unknown>;
}

export function writeJsonAtomicSync(path: string, value: unknown, {
  mode = 0o600, followSymlinks = false, indent = 2 as number | string, newline = false,
} = {}): void {
  writePrivateFileAtomicSync(path, JSON.stringify(value, null, indent) + (newline ? "\n" : ""), mode, { followSymlinks });
}

/**
 * Replace a file atomically without exposing credentials through default
 * process permissions. The caller must create the parent directory first.
 * Follow file symlinks only for user config, never for unchecked project paths.
 */
export function writePrivateFileAtomicSync(
  path: string, contents: string | Buffer, mode = 0o600,
  options: { followSymlinks?: boolean } = {},
): void {
  if (options.followSymlinks) {
    let isLink = false;
    try { isLink = lstatSync(path).isSymbolicLink(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (isLink) {
      try { path = realpathSync(path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          throw new Error(`Refusing to overwrite dangling symlink: ${path}`, { cause: error });
        }
        throw error;
      }
    }
  }
  const dir = dirname(path);
  const tempPath = join(dir, `.${basename(path)}-${randomUUID()}.tmp`);
  let operationFailed = false;

  try {
    writeFileSync(tempPath, contents, {
      ...(typeof contents === "string" ? { encoding: "utf8" as const } : {}),
      flag: "wx",
      mode,
      flush: true,
    });
    chmodSync(tempPath, mode);
    renameSync(tempPath, path);
  } catch (error) {
    operationFailed = true;
    throw error;
  } finally {
    try {
      unlinkSync(tempPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !operationFailed) {
        throw error;
      }
    }
  }
}
