import type { BranchPreview } from "@/lib/types";
import { stripAnsi } from "./ansi";
import { skillExpansionToCommand } from "./slash-display";
import { truncateText } from "./truncate-text";

// BranchNavigator still traverses recursively, so keep the response tree shallow.
export const MAX_PROJECTED_TREE_DEPTH = 200;
const MAX_BRANCH_PREVIEW_LENGTH = 40;

type ProjectableEntry = {
  id: string;
  type: string;
  timestamp: string;
  message?: unknown;
};

type ProjectableTreeNode = {
  entry: ProjectableEntry;
  children: ProjectableTreeNode[];
  compressedEntryIds?: string[];
  branchPreview?: BranchPreview;
  userTurns?: number;
};

function isUserEntry(entry: ProjectableEntry): boolean {
  return entry.type === "message" && isRecord(entry.message) && entry.message.role === "user";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function appendPreviewText(current: string, value: unknown, isUser: boolean): string {
  if (typeof value !== "string" || current.length > MAX_BRANCH_PREVIEW_LENGTH) return current;
  const text = isUser ? skillExpansionToCommand(value) ?? value : value;
  const normalized = stripAnsi(text).replace(/\s+/g, " ").trim();
  if (!normalized) return current;
  const separator = current ? " " : "";
  const prefix = current + separator;
  if (prefix.length >= MAX_BRANCH_PREVIEW_LENGTH + 1) {
    return prefix.slice(0, MAX_BRANCH_PREVIEW_LENGTH + 1);
  }
  const remaining = MAX_BRANCH_PREVIEW_LENGTH + 1 - prefix.length;
  return prefix + normalized.slice(0, remaining);
}

function previewForEntry(entry: ProjectableEntry): BranchPreview | undefined {
  if (entry.type !== "message" || !isRecord(entry.message) || typeof entry.message.role !== "string") {
    return undefined;
  }
  // Transcript system messages (Pi >= 0.86) carry the prompt text, not a turn.
  if (entry.message.role === "system") return undefined;

  const isUser = entry.message.role === "user";
  const content = entry.message.content;
  let text = "";
  let hasImage = false;
  if (typeof content === "string") {
    text = appendPreviewText(text, content, isUser);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === "image") hasImage = true;
      if (block.type === "text") text = appendPreviewText(text, block.text, isUser);
      if (text.length > MAX_BRANCH_PREVIEW_LENGTH) break;
    }
  }

  if (text.length > MAX_BRANCH_PREVIEW_LENGTH) {
    text = truncateText(text, MAX_BRANCH_PREVIEW_LENGTH) + "…";
  } else if (!text) {
    text = hasImage
      ? "[image]"
      : entry.message.role === "assistant"
        ? "[assistant]"
        : "message";
  }

  const role = entry.message.role === "user" || entry.message.role === "assistant"
    ? entry.message.role
    : undefined;
  return { entryId: entry.id, ...(role ? { role } : {}), text };
}

/**
 * Project the session tree into the shallow navigation tree sent to the client.
 * Keeps roots, branch points, and leaves while contracting single-child chains
 * without recursive traversal. Contracted entry IDs are attached to the next
 * visible node so the UI can still recognize an active leaf inside the chain.
 */
export function projectTreeForResponse(
  nodes: ProjectableTreeNode[]
): ProjectableTreeNode[] {
  const keep = new Set<ProjectableTreeNode>();
  const roots = new Set(nodes);
  const seen = new Set<ProjectableTreeNode>();
  const stack = [...nodes];

  while (stack.length > 0) {
    const node = stack.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);

    if (
      roots.has(node) ||
      node.children.length !== 1
    ) {
      keep.add(node);
    }

    for (const child of node.children) {
      stack.push(child);
    }
  }

  const cloneNode = (node: ProjectableTreeNode, compressedEntryIds?: string[], branchPreview?: BranchPreview, compressedUserTurns = 0): ProjectableTreeNode => {
    const { id, type, timestamp, message } = node.entry;
    return {
      ...node,
      entry: { id, type, timestamp, ...(type === "message" && isRecord(message) ? { message: { role: message.role } } : {}) },
      children: [],
      userTurns: compressedUserTurns + (isUserEntry(node.entry) ? 1 : 0),
      ...(compressedEntryIds?.length ? { compressedEntryIds } : {}),
      ...(branchPreview ? { branchPreview } : {}),
    };
  };
  const projectedRoots = nodes.map((node) => cloneNode(node, undefined, previewForEntry(node.entry)));
  const tasks = nodes.map((source, index) => ({
    source,
    projected: projectedRoots[index],
    depth: 1,
  }));

  const appendFlattenedKeptDescendants = (source: ProjectableTreeNode, projectedParent: ProjectableTreeNode) => {
    const pending = [{
      node: source,
      compressedEntryIds: [] as string[],
      branchPreview: undefined as BranchPreview | undefined,
      compressedUserTurns: 0,
    }];
    const flattenedSeen = new Set<ProjectableTreeNode>();

    while (pending.length > 0) {
      const { node, compressedEntryIds, branchPreview, compressedUserTurns } = pending.pop()!;
      if (flattenedSeen.has(node)) continue;
      flattenedSeen.add(node);
      const nextPreview = branchPreview ?? previewForEntry(node.entry);

      if (keep.has(node)) {
        projectedParent.children.push(cloneNode(node, compressedEntryIds, nextPreview, compressedUserTurns));
      }

      for (let i = node.children.length - 1; i >= 0; i--) {
        pending.push({
          node: node.children[i],
          compressedEntryIds: keep.has(node)
            ? []
            : [...compressedEntryIds, node.entry.id],
          branchPreview: keep.has(node) ? undefined : nextPreview,
          compressedUserTurns: keep.has(node)
            ? 0
            : compressedUserTurns + (isUserEntry(node.entry) ? 1 : 0),
        });
      }
    }
  };

  while (tasks.length > 0) {
    const { source, projected, depth } = tasks.pop()!;

    for (const sourceChild of source.children) {
      let child = sourceChild;

      if (depth >= MAX_PROJECTED_TREE_DEPTH) {
        appendFlattenedKeptDescendants(child, projected);
        continue;
      }

      const compressedEntryIds: string[] = [];
      let compressedUserTurns = 0;
      let branchPreview = previewForEntry(child.entry);
      while (!keep.has(child) && child.children.length === 1) {
        compressedEntryIds.push(child.entry.id);
        if (isUserEntry(child.entry)) compressedUserTurns++;
        child = child.children[0];
        branchPreview ??= previewForEntry(child.entry);
      }

      if (!keep.has(child)) {
        continue;
      }

      const projectedChild = cloneNode(child, compressedEntryIds, branchPreview, compressedUserTurns);
      projected.children.push(projectedChild);
      tasks.push({ source: child, projected: projectedChild, depth: depth + 1 });
    }
  }

  return projectedRoots;
}
