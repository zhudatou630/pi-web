import path from "node:path";
import { projectIdentityKey } from "./project-identity";
import type { SidebarFolderGroup } from "./sidebar-folder-groups";

export const MAX_SIDEBAR_FOLDER_GROUPS = 64;

/**
 * Group roots are metadata, not trusted roots. Require specific absolute directories
 * and normalize `.`/`..` and trailing separators while preserving original casing.
 */
export function normalizeFolderGroupRoot(
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (typeof value !== "string" || value.length > 1024 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) return;
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  if (!pathApi.isAbsolute(value)) return;
  if (platform === "win32" && !/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/]+)/i.test(value)) return;
  const normalized = pathApi.normalize(value);
  const rootLength = pathApi.parse(normalized).root.length;
  let end = normalized.length;
  while (end > rootLength && normalized[end - 1] === pathApi.sep) end--;
  const clean = normalized.slice(0, end);
  if (clean.length <= rootLength || pathApi.parse(clean).root === clean) return;
  if (platform === "win32" && !/^(?:[a-z]:\\|\\\\[^\\]+\\[^\\]+\\)/i.test(clean)) return;
  return clean;
}

export function folderGroupPathKey(
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const root = normalizeFolderGroupRoot(value, platform);
  return root ? projectIdentityKey(root, platform) : undefined;
}

export function isSidebarFolderGroups(value: unknown): value is SidebarFolderGroup[] {
  if (!Array.isArray(value) || value.length > MAX_SIDEBAR_FOLDER_GROUPS) return false;
  const keys = new Set<string>();
  return value.every((group: unknown) => {
    if (!group || typeof group !== "object" || !("root" in group) || !("key" in group)) return false;
    const key = folderGroupPathKey(group.root);
    if (!key || key !== group.key || keys.has(key)) return false;
    keys.add(key);
    return true;
  });
}
