import { getFileName, normalizeFilePathSlashes } from "./file-paths";

export interface SidebarFolderGroup {
  root: string;
  /** Canonical project identity of root, computed on the server. */
  key: string;
}

/** A synthetic row, never a project key or an execution/filesystem path. */
export const folderGroupRowKey = (key: string) => `folder-group:${key}`;

/**
 * Short display label per folder group: basename when unique, or the shortest
 * trailing path segments needed to tell duplicate basenames apart.
 */
export function folderGroupDisplayLabels(groups: readonly SidebarFolderGroup[]): Map<string, string> {
  const segmentsByKey = new Map<string, string[]>();
  const counts = new Map<string, number>();
  for (const group of groups) {
    const normalized = normalizeFilePathSlashes(group.root).replace(/\/+$/, "");
    const parts = normalized.split("/").filter(Boolean);
    segmentsByKey.set(group.key, parts);
    const base = getFileName(group.root);
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  const labels = new Map<string, string>();
  const duplicates = groups.filter((group) => (counts.get(getFileName(group.root)) ?? 0) > 1);
  for (const group of groups) {
    const base = getFileName(group.root);
    if ((counts.get(base) ?? 0) <= 1) {
      labels.set(group.key, base);
      continue;
    }
    const parts = segmentsByKey.get(group.key) ?? [];
    const peers = duplicates.filter((other) => other.key !== group.key && getFileName(other.root) === base);
    let depth = 2;
    let candidate = parts.slice(-depth).join("/");
    while (depth < parts.length && peers.some((other) => (segmentsByKey.get(other.key) ?? []).slice(-depth).join("/") === candidate)) {
      depth += 1;
      candidate = parts.slice(-depth).join("/");
    }
    labels.set(group.key, candidate || base);
  }
  return labels;
}

/** Group by existing project identities. Preserve input order within each group. */
export function groupSidebarProjects<T extends { key: string }>(
  projects: readonly T[], groups: readonly SidebarFolderGroup[], pinned: readonly string[],
): ({ project: T; group?: never } | { group: SidebarFolderGroup; projects: T[] })[] {
  if (!groups.length) return projects.map((project) => ({ project }));
  const rules = [...groups].sort((a, b) => b.key.length - a.key.length).map((group) => ({
    group,
    // The normalized server key starts with / on POSIX; win32 uses \ (including UNC).
    prefix: group.key + (group.key.startsWith("/") ? "/" : "\\"),
  }));
  const pinnedKeys = new Set(pinned);
  const buckets = new Map<string, T[]>();
  const pinnedRows: { project: T }[] = [];
  const ungroupedRows: { project: T }[] = [];
  for (const project of projects) {
    if (pinnedKeys.has(project.key)) {
      pinnedRows.push({ project });
      continue;
    }
    const rule = rules.find(({ group, prefix }) => project.key === group.key || project.key.startsWith(prefix));
    if (!rule) {
      ungroupedRows.push({ project });
      continue;
    }
    const bucket = buckets.get(rule.group.key);
    if (bucket) bucket.push(project);
    else buckets.set(rule.group.key, [project]);
  }
  // Stable group slots: dragging a member only changes its position inside its group.
  return [...pinnedRows, ...groups.flatMap((group) => {
    const projects = buckets.get(group.key);
    return projects ? [{ group, projects }] : [];
  }), ...ungroupedRows];
}
