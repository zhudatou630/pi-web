import path from "node:path";
import { projectIdentityKey } from "./project-identity";
import type { SidebarFolderGroup } from "./sidebar-folder-groups";

export const MAX_SIDEBAR_FOLDER_GROUPS = 64;

/** Group roots are metadata, not trusted roots. Require specific absolute directories. */
export function folderGroupPathKey(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 1024 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
    || !path.isAbsolute(value) || (process.platform === "win32" && !/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(value))) return;
  const key = projectIdentityKey(value);
  if (path.parse(key).root !== key) return key;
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
