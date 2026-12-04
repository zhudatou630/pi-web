export interface SidebarFolderGroup {
  root: string;
  /** Canonical project identity of root, computed on the server. */
  key: string;
}

/** A synthetic row, never a project key or an execution/filesystem path. */
export const folderGroupRowKey = (key: string) => `folder-group:${key}`;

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
