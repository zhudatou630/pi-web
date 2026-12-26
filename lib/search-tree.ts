import { compareFileNames } from "./file-tree-sort";

export interface SearchTreeNode {
  name: string;
  /** Full relative path of this node, e.g. "components/App.tsx" or "components". */
  path: string;
  isDir: boolean;
  children: SearchTreeNode[];
}

export type SearchTreeInput = string | { path: string; isDir: boolean };

/**
 * Fold flat search-result paths into a directory tree. By default directories
 * come before files and siblings are sorted alphabetically at every level;
 * pass `preserveOrder: true` when `items` are already ranked by relevance so
 * branches holding stronger hits stay at the top.
 */
export function buildSearchTree(
  items: readonly SearchTreeInput[],
  options?: { preserveOrder?: boolean },
): SearchTreeNode[] {
  const roots: SearchTreeNode[] = [];
  const byPath = new Map<string, SearchTreeNode>();
  for (const item of items) {
    const relative = typeof item === "string" ? item : item.path;
    const leafIsDir = typeof item === "string" ? false : item.isDir;
    if (!relative) continue;
    const segments = relative.split("/");
    let current = roots;
    let currentPath = "";
    for (let i = 0; i < segments.length; i++) {
      const isLast = i === segments.length - 1;
      currentPath = currentPath ? `${currentPath}/${segments[i]}` : segments[i];
      let node = byPath.get(currentPath);
      if (!node) {
        node = { name: segments[i], path: currentPath, isDir: !isLast || leafIsDir, children: [] };
        byPath.set(currentPath, node);
        current.push(node);
      } else if (!isLast || leafIsDir) {
        node.isDir = true;
      }
      current = node.children;
    }
  }
  if (!options?.preserveOrder) {
    const sort = (nodes: SearchTreeNode[]) => {
      nodes.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : compareFileNames(a.name, b.name)));
      nodes.forEach((n) => sort(n.children));
    };
    sort(roots);
  }
  return roots;
}
