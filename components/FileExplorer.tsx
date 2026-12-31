"use client";

import type { MessageKey } from "@/lib/i18n/types";
import { Icon } from "./Icons";
import React, { forwardRef, memo, useState, useCallback, useEffect, useImperativeHandle, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { iconStroke } from "./Icons";
import { getFileIcon, SidebarChevronGlyph } from "./FileIcons";
import {
  encodeFilePathForApi,
  getFileDirectory,
  getFileName,
  getRelativeFilePath,
  joinFilePath,
  normalizeFilePathSlashes,
} from "@/lib/file-paths";
import { readExpandedPaths, rememberExpandedPaths } from "@/lib/file-tree-expansion";
import { sortFileTreeSiblings } from "@/lib/file-tree-sort";
import type { GitFileStatus, GitFileStatusKind, GitStatusResponse } from "@/lib/git-types";
import { EXPLORER_RESULT_LIMIT, type FileIndexEntry } from "@/lib/file-fuzzy";
import { buildSearchTree, type SearchTreeNode } from "@/lib/search-tree";
import { useI18n } from "@/hooks/useI18n";
import { isImeComposing } from "@/lib/ime";
import { isModalDialogOpen } from "./ModalDialog";
import { checkUploadSize, droppedItems, pickedUploadFiles, splitDroppedItems, uploadFiles, uploadTopEntries, type UploadConflictStrategy, type UploadError, type UploadFile, type UploadResponse } from "@/lib/file-upload-client";

const TREE_ROW_DRAG = "application/x-pi-web-file-row";
// The row this page is dragging: a drag from another Pi Web window carries a path that names a file here.
let draggedTreePath: string | null = null;
type Translate = ReturnType<typeof useI18n>["t"];

interface FileEntry {
  name: string;
  isDir: boolean;
  size: number;
  modified: string;
}

interface FileNode {
  name: string;
  fullPath: string;
  isDir: boolean;
  size: number;
  children?: FileNode[];
  loaded?: boolean;
}

interface Props {
  cwd: string;
  onOpenFile: (filePath: string, fileName: string, options?: OpenFileOptions) => void;
  refreshKey?: number;
  /** False while hidden (kept mounted for its expansion): refreshKey bumps wait, then apply once. */
  active?: boolean;
  onAtMention?: (relativePath: string, isDir: boolean, sourceCwd?: string) => void;
  onAtMentions?: (relativePaths: string[], sourceCwd?: string) => void;
  onFileMutation?: (from: string, to?: string) => void;
  onUploadBusyChange?: (busy: boolean) => void;
  /** Whether the visible tree has an open folder, i.e. collapseAll() would change anything. */
  onCanCollapseChange?: (canCollapse: boolean) => void;
  /** The search field is open (the toolbar's search icon shows pressed). */
  onSearchOpenChange?: (open: boolean) => void;
  /** The head row above the tree (project/worktree menus, search, upload, refresh); the search field opens below it. */
  toolbar?: React.ReactNode;
  onOpenDirectory?: (path: string) => void;
  /** Docked beside an open file: that file's row stays marked. */
  activePath?: string;
  /** Expand to, select and scroll to `path` once the explorer shows `cwd`. */
  reveal?: { cwd: string; path: string; nonce: number; expandTarget?: boolean } | null;
  nameDescending?: boolean;
}

export interface FileExplorerHandle {
  openUploadPicker: (folder?: boolean) => void;
  openNewFolder: (anchor: HTMLElement) => void;
  collapseAll: () => void;
  focusSearch: () => void;
  /** The search icon: opens the field, or closes and clears it. */
  toggleSearch: () => void;
}

type UploadPhase = "idle" | "checking" | "uploading";

interface UploadSummary {
  directory: string;
  uploaded: string[];
  skipped: string[];
  errors: UploadError[];
}

interface PendingConflict {
  directory: string;
  files: UploadFile[];
  conflicts: string[];
  nonReplaceable: string[];
}

async function fetchEntries(dirPath: string): Promise<FileNode[]> {
  const encoded = encodeFilePathForApi(dirPath);
  const res = await fetch(`/api/files/${encoded}?type=list`);
  if (!res.ok) {
    let message = `Failed to load files (HTTP ${res.status})`;
    try {
      const data = await res.json() as { error?: string };
      if (data.error) message = data.error;
    } catch {
      // ignore non-JSON error bodies
    }
    throw new Error(message);
  }
  const data = await res.json() as { entries?: FileEntry[] };
  return (data.entries ?? []).map((e) => ({
    name: e.name,
    fullPath: joinFilePath(dirPath, e.name),
    isDir: e.isDir,
    size: e.size,
    children: e.isDir ? [] : undefined,
  }));
}

async function fetchGitStatus(cwd: string, signal: AbortSignal): Promise<GitStatusResponse> {
  // The tree shows status letters only; the Changes view reads the line counts.
  const params = new URLSearchParams({ cwd, lines: "0" });
  const res = await fetch(`/api/git/status?${params.toString()}`, { signal });
  if (!res.ok) throw new Error(`Failed to load Git status (HTTP ${res.status})`);
  return res.json() as Promise<GitStatusResponse>;
}

export const GIT_STATUS_KEYS: Record<GitFileStatusKind, MessageKey> = {
  modified: "files.modified",
  added: "files.added",
  deleted: "files.deleted",
  renamed: "files.renamed",
  untracked: "files.untracked",
  conflict: "files.conflict",
};

function GitStatusBadge({ status, t }: { status: GitFileStatus; t: Translate }) {
  return (
    <span
      title={t(GIT_STATUS_KEYS[status.status])}
      aria-label={t(GIT_STATUS_KEYS[status.status])}
      style={{
        width: 14,
        height: 14,
        flexShrink: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        // Color is for diffs and things that need you; the letter alone tells the kind.
        color: "var(--text-dim)",
        fontSize: 11,
      }}
    >
      {status.code}
    </span>
  );
}

function MentionIcon({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={iconStroke(size)} strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />
    </svg>
  );
}

/** The tree row's quick Mention: the @ and two text lines, wider than a square icon so it is an easier target. */
function MentionPathIcon() {
  return (
    <svg width={22} height={13} viewBox="0 0 40 24" fill="none" stroke="currentColor" strokeWidth={iconStroke(13)} strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />
      <path d="M28 9h10M28 15h7" />
    </svg>
  );
}

// How long the new-file dots and an all-success upload summary stay visible.
const UPLOAD_FEEDBACK_MS = 10_000;

function DismissButton({ onClick, title }: { onClick: () => void; title: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={title}
      className="file-row-action"
      style={{ flexShrink: 0 }}
    >
      <Icon size={13} strokeLinejoin={undefined}>
        <path d="m6 6 12 12" />
        <path d="m18 6-12 12" />
      </Icon>
    </button>
  );
}

type TreeContext = {
  cwd: string;
  onOpenFile: (filePath: string, fileName: string, options?: OpenFileOptions) => void;
  onAtMention?: (relativePath: string, isDir: boolean, sourceCwd?: string) => void;
  expandedPaths: Set<string>;
  onToggleExpanded: (fullPath: string, open: boolean) => void;
  onOpenDirectory?: (path: string) => void;
  refreshToken?: string;
  highlightedPaths: Set<string>;
  dropTargetPath: string | null;
  gitStatusByPath: Map<string, GitFileStatus>;
  changedDirectoryPaths: Set<string>;
  onFileMenu: (node: FileNode, x: number, y: number, anchor?: HTMLElement) => void;
  menuPath?: string;
  /** Same row feedback as sidebar session deletes: tint while confirming, dimmed while deleting. */
  deleteMark: { path: string; phase: "pending" | "deleting" } | null;
  /** Last "Reveal in explorer" target; the nonce re-scrolls a repeated request. */
  revealed: { path: string; nonce: number } | null;
  /** The file the panel shows beside this tree (docked): marked like a reveal and kept in view. */
  activePath?: string;
  nameDescending?: boolean;
  preserveOrder?: boolean;
  t: Translate;
};

const TREE_ROW_HEIGHT = 26;
const GROUP_ROWS = 100;

/** Small folders stay fully searchable. Expanded rows have variable height; reveal targets need a DOM row. */
export function groupTreeRows(nodes: FileNode[], ctx: Pick<TreeContext, "expandedPaths" | "activePath" | "revealed" | "menuPath">) {
  if (nodes.length <= 300) return null;
  const groups = [];
  for (let start = 0; start < nodes.length; start += GROUP_ROWS) {
    const rows = nodes.slice(start, start + GROUP_ROWS);
    const pinned = rows.some(({ fullPath, isDir }) => (isDir && ctx.expandedPaths.has(fullPath)) ||
      fullPath === ctx.activePath || fullPath === ctx.revealed?.path || fullPath === ctx.menuPath);
    groups.push({ rows, pinned });
  }
  return groups;
}

function renderTreeRows(nodes: FileNode[], depth: number, treeCtx: TreeContext) {
  const renderRow = (node: FileNode) => <TreeNode key={node.fullPath} node={node} depth={depth} treeCtx={treeCtx} />;
  const groups = groupTreeRows(nodes, treeCtx);
  if (!groups) return nodes.map(renderRow);
  return groups.map(({ rows, pinned }, index) => (
    <TreeRowGroup key={index} first={index === 0} pinned={pinned} count={rows.length}>
      {() => rows.map(renderRow)}
    </TreeRowGroup>
  ));
}

function TreeRowGroup({ first, pinned, count, children }: {
  first: boolean; pinned: boolean; count: number; children: () => React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(first);
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    const element = ref.current!;
    const observer = new IntersectionObserver(
      (entries) => setNear(entries[entries.length - 1].isIntersecting),
      { root: element.closest(".panel-view-scroll"), rootMargin: "800px 0px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const mounted = near || pinned || dragging;
  return (
    <div ref={ref} style={mounted ? undefined : { height: count * TREE_ROW_HEIGHT }}
      onDragStart={(event) => setDragging(!event.defaultPrevented)} onDragEnd={() => setDragging(false)}>
      {mounted && children()}
    </div>
  );
}

const TreeNode = memo(function TreeNodeInner({ node, depth, treeCtx }: { node: FileNode; depth: number; treeCtx: TreeContext }) {
  const { cwd, onOpenFile, onAtMention, expandedPaths, onToggleExpanded, onOpenDirectory, refreshToken,
    highlightedPaths, dropTargetPath, gitStatusByPath, changedDirectoryPaths, onFileMenu, deleteMark,
    revealed, activePath, nameDescending = false, preserveOrder = false, t } = treeCtx;
  const FolderName = onOpenDirectory && node.isDir ? "button" : "span";
  const open = node.isDir && !onOpenDirectory && expandedPaths.has(node.fullPath);
  const isRevealed = revealed?.path === node.fullPath || activePath === node.fullPath;
  const rowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (revealed?.path === node.fullPath) rowRef.current?.scrollIntoView({ block: "nearest" });
  }, [revealed, node.fullPath]);
  // The docked tree keeps the shown file's row in view (also when its folder opens).
  useEffect(() => {
    if (activePath === node.fullPath) rowRef.current?.scrollIntoView({ block: "nearest" });
  }, [activePath, node.fullPath]);
  // Long press opens the file menu on touch (iOS fires no contextmenu); same 400ms/10px as project rows.
  const longPressRef = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number } | null>(null);
  const longPressedRef = useRef(false);
  const cancelLongPress = () => {
    if (longPressRef.current) clearTimeout(longPressRef.current.timer);
    longPressRef.current = null;
  };
  const highlighted = highlightedPaths.has(node.fullPath);
  const markPhase = deleteMark?.path === node.fullPath ? deleteMark.phase : null;
  const normalizedPath = normalizeFilePathSlashes(node.fullPath);
  const gitStatus = gitStatusByPath.get(normalizedPath);
  const containsGitChanges = node.isDir && (
    gitStatus !== undefined || changedDirectoryPaths.has(normalizedPath)
  );
  const [children, setChildren] = useState<FileNode[]>(node.children ?? []);
  const sortedChildren = useMemo(
    () => (preserveOrder && children === node.children ? children : sortFileTreeSiblings(children, nameDescending)),
    [children, nameDescending, node.children, preserveOrder],
  );
  const [loaded, setLoaded] = useState(node.loaded ?? false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const loadChildren = useCallback(async (force = false) => {
    if (loaded && !force) return;
    setLoading(true);
    try {
      const entries = await fetchEntries(node.fullPath);
      setChildren(entries);
      setLoaded(true);
      setLoadError(null);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, [loaded, node.fullPath]);

  // Re-fetch children when the tree refreshes and the directory is open, also after a failed
  // listing; a folded one forgets its listing and loads afresh when opened again.
  useEffect(() => {
    if (refreshToken !== undefined && (loaded || loadError)) {
      if (open) loadChildren(true);
      else setLoaded(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshToken]);

  const handleClick = useCallback(() => {
    if (longPressedRef.current) {
      longPressedRef.current = false;
      return;
    }
    if (node.isDir) {
      if (onOpenDirectory) onOpenDirectory(node.fullPath);
      else onToggleExpanded(node.fullPath, !open);
    } else {
      onOpenFile(node.fullPath, node.name, { cwd, preview: true });
    }
  }, [cwd, node.isDir, node.fullPath, node.name, open, onOpenDirectory, onOpenFile, onToggleExpanded]);

  useEffect(() => {
    if (open && !loaded) void loadChildren();
  }, [loadChildren, loaded, open]);

  return (
    <div>
      <div
        ref={rowRef}
        aria-current={isRevealed ? "true" : undefined}
        className="file-tree-row"
        data-upload-directory={node.isDir ? node.fullPath : undefined}
        data-drop-target={node.isDir && dropTargetPath === node.fullPath ? "true" : undefined}
        data-delete-pending={markPhase === "pending" ? "true" : undefined}
        draggable
        onDragStart={(event) => {
          if ((event.target as Element).closest(".file-row-action")) { event.preventDefault(); return; }
          event.dataTransfer.setData(TREE_ROW_DRAG, node.fullPath);
          event.dataTransfer.effectAllowed = "move";
          draggedTreePath = node.fullPath;
        }}
        onDragEnd={() => { draggedTreePath = null; }}
        onClick={handleClick}
        onDoubleClick={(event) => {
          if (!node.isDir && !(event.target as HTMLElement).closest(".file-row-action")) {
            onOpenFile(node.fullPath, node.name, { cwd });
          }
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          if (longPressedRef.current) return;
          onFileMenu(node, event.clientX, event.clientY);
        }}
        onTouchStart={(event) => {
          if ((event.target as HTMLElement | null)?.closest(".file-row-action")) return;
          const { clientX: x, clientY: y } = event.touches[0];
          longPressedRef.current = false;
          cancelLongPress();
          longPressRef.current = {
            x,
            y,
            timer: setTimeout(() => {
              longPressedRef.current = true;
              longPressRef.current = null;
              onFileMenu(node, x, y);
              navigator.vibrate?.(15);
            }, 400),
          };
        }}
        onTouchMove={(event) => {
          const start = longPressRef.current;
          const touch = event.touches[0];
          if (start && (Math.abs(touch.clientX - start.x) > 10 || Math.abs(touch.clientY - start.y) > 10)) cancelLongPress();
        }}
        onTouchEnd={cancelLongPress}
        onTouchCancel={cancelLongPress}
        style={{
          position: "relative",
          display: "flex",
          alignItems: "center",
          gap: 4,
          paddingLeft: 2 + depth * 14,
          paddingRight: 6,
          height: TREE_ROW_HEIGHT,
          boxSizing: "border-box",
          cursor: "pointer",
          transition: "background var(--motion-fast)",
          opacity: markPhase === "deleting" ? 0.5 : 1,
          outline: node.isDir && dropTargetPath === node.fullPath
            ? "1px solid var(--text)"
            : undefined,
          outlineOffset: -1,
          userSelect: "none",
          WebkitTouchCallout: "none",
        }}
      >
        {/* The chevron is a folder's icon and shares the sidebar's glyph slot. Its ink is
            only ~4px wide, so centered it leaves a wider gap to the name than file icons
            do. Shifting it 4.5px right gives the same ~8.5px ink-to-name gap as file icons;
            the gap reads as belonging, the column offset does not. */}
        {node.isDir && onOpenDirectory ? (
          <span className="sidebar-section-gutter">
            <Icon size={13} strokeLinecap={undefined}>
              <path d="M3 19V5h7l2 3h9v11z" />
            </Icon>
          </span>
        ) : node.isDir ? (
          <span className="sidebar-section-gutter" style={{ paddingLeft: 9, boxSizing: "border-box" }}>
            <SidebarChevronGlyph open={open} />
          </span>
        ) : (
          <span className="sidebar-section-gutter file-tree-row-icon">
            {getFileIcon(node.name, 13)}
          </span>
        )}
        <FolderName
          type={FolderName === "button" ? "button" : undefined}
          className={FolderName === "button" ? "file-list-folder-name file-tree-row-name" : "file-tree-row-name"}
          style={{
            fontSize: 12,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            flex: 1,
          }}
          title={node.fullPath}
        >
          {node.name}
        </FolderName>
        {highlighted && (
          <span
            title={t("files.newlyUploaded")}
            aria-label={t("files.newlyUploaded")}
            style={{ width: 14, height: 14, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center" }}
          >
            <span style={{ width: 6, height: 6, background: "var(--accent)" }} />
          </span>
        )}
        {!node.isDir && gitStatus && (
          <span className="file-tree-row-git">
            <GitStatusBadge status={gitStatus} t={t} />
          </span>
        )}
        {containsGitChanges && (
          <span
            className="file-tree-row-git file-tree-row-git-dot"
            title={t("files.containsChangedFiles")}
            aria-label={t("files.containsChangedFiles")}
          >
            <span style={{ width: 6, height: 6, background: "var(--text-dim)" }} />
          </span>
        )}
        {loading && (
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="var(--text-dim)" strokeWidth="3" strokeLinecap="square">
            <path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4" />
          </svg>
        )}
        <span className="file-tree-row-actions">
            {onAtMention && (
              <button
                type="button"
                className="file-row-action is-wide"
                onClick={(e) => {
                  e.stopPropagation();
                  onAtMention(getRelativeFilePath(node.fullPath, cwd), node.isDir, cwd);
                }}
                title={t("files.insertPath")}
                aria-label={t("files.insertPath")}
              >
                <MentionPathIcon />
              </button>
            )}
            {!node.isDir && (
              <a
                draggable={false}
                href={`/api/files/${encodeFilePathForApi(node.fullPath)}?type=download`}
                download
                className="file-row-action"
                onClick={(e) => e.stopPropagation()}
                title={t("files.download")}
                aria-label={t("files.download")}
              >
                <Icon size={13}>
                  <path d="M21 15v6H3v-6" />
                  <polyline points="7 10 12 15 17 10" />
                  <line x1="12" y1="15" x2="12" y2="3" />
                </Icon>
              </a>
            )}
            <button type="button" className="file-row-action" aria-haspopup="menu" aria-label={t("files.rowActions")}
              onClick={(event) => {
                event.stopPropagation();
                const rect = event.currentTarget.getBoundingClientRect();
                onFileMenu(node, rect.left, rect.bottom, event.currentTarget);
              }}>
              <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <rect x="3.5" y="10.5" width="3" height="3" /><rect x="10.5" y="10.5" width="3" height="3" /><rect x="17.5" y="10.5" width="3" height="3" />
              </svg>
            </button>
        </span>
      </div>
      {open && (
        <div>
          {renderTreeRows(sortedChildren, depth + 1, treeCtx)}
          {children.length === 0 && loaded && (
            <div style={{ paddingLeft: 2 + (depth + 1) * 14, fontSize: 11, color: "var(--text-dim)", height: 22, display: "flex", alignItems: "center" }}>
              empty
            </div>
          )}
          {loadError && (
            <button
              type="button"
              onClick={() => void loadChildren(true)}
              title={loadError}
              style={{ marginLeft: (depth + 1) * 14, height: 22, padding: 0, border: 0, background: "none", color: "var(--danger)", cursor: "pointer", fontSize: 11 }}
            >
              {t("files.loadFailedRetry")}
            </button>
          )}
        </div>
      )}
    </div>
  );
});

/** The topmost file on screen in the search results: a folded folder hides its files. Without `expanded` all are open. */
export function firstShownFile(nodes: readonly FileNode[], expanded?: ReadonlySet<string>): FileNode | undefined {
  for (const node of nodes) {
    if (!node.isDir) return node;
    const file = !expanded || expanded.has(node.fullPath) ? firstShownFile(node.children ?? [], expanded) : undefined;
    if (file) return file;
  }
}

type OpenFileOptions = { sourceSessionId?: string | null; modeHint?: "diff"; cwd?: string; preview?: boolean };

/**
 * The listing to keep on screen (inert) instead of "Loading": another cwd's tree until this cwd's
 * arrives (from the first render after the switch, before the load effect runs), or this cwd's own
 * while it reloads. Null on a failed load or with nothing to show.
 */
export function staleExplorerTree<T extends { cwd: string; roots: readonly unknown[] }>(tree: T | null, cwd: string, loading: boolean, error: string | null): T | null {
  return tree && tree.roots.length > 0 && (tree.cwd !== cwd ? !error : loading) ? tree : null;
}

/**
 * What the explorer shows: the requested directory and refresh keys while active; hidden (kept mounted
 * for its expansion) it keeps the last shown one, so project switches and run-time refreshes request
 * nothing, and showing it again loads the latest once. Returns `shown` itself when nothing changes.
 */
export function shownExplorerTarget<T extends { cwd: string; refreshKey?: number; treeRefreshKey?: number }>(shown: T, requested: T, active: boolean): T {
  return active && (shown.cwd !== requested.cwd || shown.refreshKey !== requested.refreshKey || shown.treeRefreshKey !== requested.treeRefreshKey) ? requested : shown;
}

export const FileExplorer = forwardRef<FileExplorerHandle, Props>(function FileExplorer({
  cwd: requestedCwd,
  onOpenFile,
  refreshKey: requestedRefreshKey,
  active = true,
  onAtMention,
  onAtMentions,
  onFileMutation,
  onUploadBusyChange,
  onCanCollapseChange,
  onSearchOpenChange,
  toolbar,
  onOpenDirectory,
  reveal = null,
  nameDescending = false,
  activePath,
}, ref) {
  const { t } = useI18n();
  const listMode = Boolean(onOpenDirectory);
  // Coalesce project switches, run-time refreshes and reconnects until both page and panel are visible.
  const [visible, setVisible] = useState(true);
  const [requestedTreeRefreshKey, setTreeRefreshKey] = useState(0);
  const requested = { cwd: requestedCwd, refreshKey: requestedRefreshKey, treeRefreshKey: requestedTreeRefreshKey };
  const [shown, setShown] = useState(requested);
  const nextShown = shownExplorerTarget(shown, requested, active && visible);
  if (nextShown !== shown) setShown(nextShown);
  const { cwd, refreshKey, treeRefreshKey } = nextShown;
  // The listing and the cwd it belongs to. A cwd switch keeps the previous tree on screen (inert,
  // with its own open folders) until the new listing arrives: no "Loading" blink between projects.
  const [tree, setTree] = useState<{ cwd: string; roots: FileNode[] } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(new Set());
  const [highlightedPaths, setHighlightedPaths] = useState<Set<string>>(new Set());
  // The "newly uploaded" dot is transient; left on, it reads like a git change marker.
  useEffect(() => {
    if (highlightedPaths.size === 0) return;
    const timer = setTimeout(() => setHighlightedPaths(new Set()), UPLOAD_FEEDBACK_MS);
    return () => clearTimeout(timer);
  }, [highlightedPaths]);
  const [revealed, setRevealed] = useState<{ path: string; nonce: number } | null>(null);
  const [gitFiles, setGitFiles] = useState<GitFileStatus[]>([]);
  const [gitError, setGitError] = useState<string | null>(null);
  const [uploadPhase, setUploadPhase] = useState<UploadPhase>("idle");
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadSummary, setUploadSummary] = useState<UploadSummary | null>(null);
  // Skipped or failed files stay listed until dismissed.
  useEffect(() => {
    if (!uploadSummary || uploadSummary.skipped.length > 0 || uploadSummary.errors.length > 0) return;
    const timer = setTimeout(() => setUploadSummary(null), UPLOAD_FEEDBACK_MS);
    return () => clearTimeout(timer);
  }, [uploadSummary]);
  const [pendingConflict, setPendingConflict] = useState<PendingConflict | null>(null);
  const [fileMenu, setFileMenu] = useState<{ node: FileNode; x: number; y: number; confirm: boolean; edit?: "mkdir" | "rename"; anchor?: HTMLElement } | null>(null);
  const fileMenuRef = useRef<HTMLDivElement>(null);
  const [manageError, setManageError] = useState<string | null>(null);
  const [deletingPath, setDeletingPath] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  // The search field opens and closes with the toolbar's search icon (toggleSearch); Esc and × close it too.
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchMatches, setSearchMatches] = useState<FileIndexEntry[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const [searchExpanded, setSearchExpanded] = useState<Set<string>>(new Set());
  // Enter came before the results: open the first file once they are in.
  const openOnResultsRef = useRef(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const prevCwdRef = useRef<string | null>(null);
  const prevListModeRef = useRef(listMode);
  const gitStatusCwdRef = useRef<string | null>(null);
  const [dropTargetPath, setDropTargetPath] = useState<string | null>(null);
  const fileDragDepthRef = useRef(0);
  const uploadLockRef = useRef(false);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const refreshToken = `${refreshKey ?? 0}:${treeRefreshKey}`;
  const uploadBusy = uploadPhase !== "idle";
  const uploadBlocked = uploadBusy || pendingConflict !== null;
  const hasSearchQuery = searchQuery.trim().length > 0;

  // Reuse the cached, bounded file index used by the @ menu.
  // Only a manual refresh forces a rebuild: run-time refreshKey bumps (up to 1/s)
  // would re-walk large repos; the index's 10 s TTL covers agent edits.
  useEffect(() => {
    openOnResultsRef.current = false;
    const query = searchQuery.trim();
    if (!query) {
      setSearchMatches([]);
      setSearchLoading(false);
      setSearchError(false);
      return;
    }
    const controller = new AbortController();
    setSearchLoading(true);
    setSearchError(false);
    const timer = setTimeout(() => {
      fetch(`/api/file-index?cwd=${encodeURIComponent(cwd)}&q=${encodeURIComponent(query)}&limit=${EXPLORER_RESULT_LIMIT}&version=${treeRefreshKey}`, { signal: controller.signal })
        .then((response) => response.ok ? response.json() as Promise<{ matches?: FileIndexEntry[] }> : Promise.reject(new Error("Search failed")))
        .then((data) => setSearchMatches(data.matches ?? []))
        .catch(() => {
          if (!controller.signal.aborted) {
            setSearchMatches([]);
            setSearchError(true);
          }
        })
        .finally(() => { if (!controller.signal.aborted) setSearchLoading(false); });
    }, 150);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [cwd, treeRefreshKey, searchQuery]);

  // Results render as a tree; keep every directory that has matched children
  // expanded, while leaving standalone directory hits folded (opening one loads
  // its real directory contents) and preserving manual toggles while typing.
  useEffect(() => {
    if (searchMatches.length === 0) return;
    const dirs = new Set<string>();
    for (const entry of searchMatches) {
      const parts = entry.path.split("/");
      let path = "";
      for (let i = 0; i < parts.length - 1; i++) {
        path = path ? `${path}/${parts[i]}` : parts[i];
        dirs.add(joinFilePath(cwd, path));
      }
    }
    setSearchExpanded((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const dir of dirs) {
        if (!next.has(dir)) { next.add(dir); changed = true; }
      }
      return changed ? next : prev;
    });
  }, [cwd, searchMatches]);

  const searchRoots = useMemo(() => {
    const toFileNode = (node: SearchTreeNode): FileNode => ({
      name: node.name,
      fullPath: joinFilePath(cwd, node.path),
      isDir: node.isDir,
      size: 0,
      children: node.children.map(toFileNode),
      loaded: !node.isDir || node.children.length > 0,
    });
    return buildSearchTree(searchMatches, { preserveOrder: true }).map(toFileNode);
  }, [cwd, searchMatches]);

  const openFirstMatch = useCallback((expanded?: ReadonlySet<string>) => {
    const file = firstShownFile(searchRoots, expanded);
    if (file) onOpenFile(file.fullPath, file.name, { cwd, preview: true });
  }, [cwd, onOpenFile, searchRoots]);
  useEffect(() => {
    if (searchLoading || !openOnResultsRef.current) return;
    openOnResultsRef.current = false;
    // New results open every folder holding a match; searchExpanded only follows in the next render.
    openFirstMatch();
  }, [openFirstMatch, searchLoading]);

  const gitStatusByPath = useMemo(() => new Map(
    gitFiles.map((status) => [normalizeFilePathSlashes(status.filePath), status]),
  ), [gitFiles]);

  const changedDirectoryPaths = useMemo(() => {
    const directories = new Set<string>();
    const normalizedCwd = normalizeFilePathSlashes(cwd).replace(/\/$/, "");
    for (const status of gitFiles) {
      let directory = getFileDirectory(normalizeFilePathSlashes(status.filePath));
      while (directory === normalizedCwd || directory.startsWith(`${normalizedCwd}/`)) {
        directories.add(directory);
        if (directory === normalizedCwd) break;
        const parent = getFileDirectory(directory);
        if (parent === directory) break;
        directory = parent;
      }
    }
    return directories;
  }, [cwd, gitFiles]);

  const openFileMenu = useCallback((node: FileNode, x: number, y: number, anchor?: HTMLElement) => {
    setDeletingPath(null);
    setFileMenu({ node, x, y, anchor, confirm: false });
  }, []);

  const closeFileMenu = () => {
    fileMenu?.anchor?.focus();
    setFileMenu(null);
  };

  // Dismiss the file menu on outside press or Escape, like the sidebar's row menus.
  useEffect(() => {
    if (!fileMenu) return;
    if (fileMenu.anchor && !fileMenu.confirm && !fileMenu.edit) {
      fileMenuRef.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    }
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target as HTMLElement | null)?.closest(".file-context-menu")) setFileMenu(null);
    };
    // The menu takes the Escape (prevented) unless a layer above owns it: an open modal, an input
    // method, or a field that already handled it. Captured, as useMenuDismiss: the maximized panel's
    // restore also listens on document and may have registered first.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeComposing(event) || isModalDialogOpen()) return;
      event.preventDefault();
      if (document.activeElement === document.body || document.activeElement?.closest(".file-context-menu")) fileMenu.anchor?.focus();
      setFileMenu(null);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [fileMenu]);

  const deleteFile = useCallback(async (node: FileNode) => {
    setFileMenu(null);
    setManageError(null);
    // Stays dimmed until the refreshed listing drops the row, like session deletes.
    setDeletingPath(node.fullPath);
    try {
      // Only a confirmed folder may be removed recursively (the path may have become a folder meanwhile).
      const res = await fetch(`/api/files/${encodeFilePathForApi(node.fullPath)}${node.isDir ? "?recursive=1" : ""}`, { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      onFileMutation?.(node.fullPath);
      // The refresh drops the row well before this; a stale mark would dim a re-created file with the same path.
      setTimeout(() => setDeletingPath((current) => (current === node.fullPath ? null : current)), 2000);
    } catch (failure) {
      setDeletingPath(null);
      setManageError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setTreeRefreshKey((key) => key + 1);
    }
  }, [onFileMutation]);

  const confirmingPath = fileMenu?.confirm ? fileMenu.node.fullPath : null;
  const deleteMark = useMemo(() => confirmingPath
    ? { path: confirmingPath, phase: "pending" as const }
    : deletingPath ? { path: deletingPath, phase: "deleting" as const } : null, [confirmingPath, deletingPath]);

  const handleToggleExpanded = useCallback((fullPath: string, open: boolean) => {
    const next = new Set(expandedPaths);
    if (open) {
      next.add(fullPath);
    } else {
      // Folding a folder also forgets its open descendants, so reopening it shows one level.
      const prefix = `${normalizeFilePathSlashes(fullPath).replace(/\/$/, "")}/`;
      for (const path of next) {
        if (path === fullPath || normalizeFilePathSlashes(path).startsWith(prefix)) next.delete(path);
      }
    }
    setExpandedPaths(next);
    rememberExpandedPaths(cwd, [...next]);
  }, [cwd, expandedPaths]);

  const handleToggleSearchExpanded = useCallback((fullPath: string, open: boolean) => {
    setSearchExpanded((prev) => {
      const next = new Set(prev);
      if (open) next.add(fullPath); else next.delete(fullPath);
      return next;
    });
  }, []);

  const expandToDirectory = useCallback((directory: string, persistUnchanged = false) => {
    if (listMode) return;
    const root = normalizeFilePathSlashes(cwd).replace(/\/$/, "");
    setExpandedPaths((previous) => {
      const next = new Set(previous);
      for (let parent = normalizeFilePathSlashes(directory); parent.startsWith(root + "/") && parent.length > root.length + 1; parent = getFileDirectory(parent)) {
        next.add(parent);
      }
      if (next.size === previous.size && !persistUnchanged) return previous;
      rememberExpandedPaths(cwd, [...next]);
      return next;
    });
  }, [cwd, listMode]);

  const manage = useCallback(async (target: string, type: "mkdir" | "rename" | "move", body: { name: string } | { directory: string }) => {
    setFileMenu(null);
    setManageError(null);
    try {
      const res = await fetch(`/api/files/${encodeFilePathForApi(target)}?type=${type}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({})) as { path?: string; error?: string };
      if (!res.ok || !data.path) throw new Error(data.error ?? `HTTP ${res.status}`);
      const path = normalizeFilePathSlashes(data.path);
      if (type !== "mkdir") onFileMutation?.(target, path);
      if (prevCwdRef.current !== cwd) return;
      expandToDirectory(getFileDirectory(path));
      setSearchQuery("");
      setRevealed((previous) => ({ path, nonce: (previous?.nonce ?? 0) + 1 }));
    } catch (failure) {
      if (prevCwdRef.current === cwd) setManageError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setTreeRefreshKey((key) => key + 1);
    }
  }, [cwd, expandToDirectory, onFileMutation]);

  const applyUploadResult = useCallback((data: UploadResponse, directory: string) => {
    const uploaded = data.uploaded ?? [];
    const skipped = data.skipped ?? [];
    const errors = data.errors ?? [];
    setUploadSummary({ directory, uploaded, skipped, errors });

    if (uploaded.length > 0) {
      setHighlightedPaths(new Set(uploadTopEntries(uploaded).map((name) => joinFilePath(directory, name.replace(/\/$/, "")))));
      expandToDirectory(directory);
      // A search result may exclude the new files; show the full listing.
      setSearchQuery("");
      setTreeRefreshKey((key) => key + 1);
    }
  }, [expandToDirectory]);

  const performUpload = useCallback(async (
    files: UploadFile[],
    strategy: UploadConflictStrategy,
    directory: string,
  ) => {
    setPendingConflict(null);
    setUploadError(null);
    setUploadProgress(0);
    setUploadPhase("uploading");

    try {
      const { status, data } = await uploadFiles(directory, files, strategy, setUploadProgress);
      if (prevCwdRef.current !== cwd) return;
      if (status === 409 && data.conflicts?.length) {
        setPendingConflict({
          directory,
          files,
          conflicts: data.conflicts,
          nonReplaceable: data.nonReplaceable ?? [],
        });
        return;
      }
      if (status < 200 || status >= 300) {
        throw new Error(data.error ?? `Upload failed (HTTP ${status})`);
      }
      setUploadProgress(100);
      applyUploadResult(data, directory);
    } catch (uploadFailure) {
      if (prevCwdRef.current === cwd) {
        setUploadError(uploadFailure instanceof Error ? uploadFailure.message : String(uploadFailure));
      }
    } finally {
      setUploadPhase("idle");
    }
  }, [applyUploadResult, cwd]);

  const prepareUpload = useCallback(async (selection: UploadFile[] | Promise<UploadFile[]>, directory: string) => {
    if (uploadLockRef.current || uploadBusy || pendingConflict) return;
    uploadLockRef.current = true;
    setUploadSummary(null);
    setHighlightedPaths(new Set());
    setPendingConflict(null);
    setUploadError(null);
    setUploadProgress(0);
    setUploadPhase("checking");

    try {
      const files = await selection;
      if (prevCwdRef.current !== cwd) return;
      if (!files.length) { setUploadError(t("files.noUploadableFiles")); return; }
      checkUploadSize(files);
      const res = await fetch(
        `/api/files/${encodeFilePathForApi(directory)}?type=upload-check`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ paths: files.map((file) => file.path) }),
        },
      );
      const data = await res.json().catch(() => ({})) as UploadResponse;
      if (prevCwdRef.current !== cwd) return;
      if (!res.ok) throw new Error(data.error ?? `Upload check failed (HTTP ${res.status})`);

      if (data.conflicts?.length) {
        setPendingConflict({
          directory,
          files,
          conflicts: data.conflicts,
          nonReplaceable: data.nonReplaceable ?? [],
        });
        return;
      }

      await performUpload(files, "error", directory);
    } catch (uploadFailure) {
      if (prevCwdRef.current === cwd) {
        setUploadError(uploadFailure instanceof Error ? uploadFailure.message : String(uploadFailure));
      }
    } finally {
      uploadLockRef.current = false;
      setUploadPhase("idle");
    }
  }, [cwd, pendingConflict, performUpload, t, uploadBusy]);

  const handleUploadInput = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (files.length) void prepareUpload(pickedUploadFiles(files), cwd);
  }, [cwd, prepareUpload]);

  useImperativeHandle(ref, () => ({
    openUploadPicker(folder) {
      if (!uploadBlocked) (folder ? folderInputRef : uploadInputRef).current?.click();
    },
    openNewFolder(anchor) {
      const rect = anchor.getBoundingClientRect();
      const node = { fullPath: cwd, name: getFileName(cwd), isDir: true, size: 0 };
      // Right-aligned under the toolbar's Upload icon, like the Upload menu it came from (the form is at most 240px wide).
      setFileMenu({ node, x: rect.right - 242, y: rect.bottom, anchor, confirm: false, edit: "mkdir" });
    },
    collapseAll() {
      setExpandedPaths(new Set());
      rememberExpandedPaths(cwd, []);
    },
    focusSearch() {
      // Closed: the field mounts with autoFocus.
      if (!searchInputRef.current) setSearchOpen(true);
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    },
    toggleSearch() {
      if (!searchInputRef.current) { setSearchOpen(true); return; }
      setSearchQuery("");
      setSearchOpen(false);
    },
  }), [cwd, uploadBlocked]);

  useEffect(() => {
    onUploadBusyChange?.(uploadBlocked);
  }, [onUploadBusyChange, uploadBlocked]);

  const roots = tree?.cwd === cwd ? tree.roots : [];
  const staleTree = staleExplorerTree(tree, cwd, loading, error);
  const staleCwd = staleTree?.cwd;
  const staleExpanded = useMemo(() => staleCwd && !listMode ? new Set(readExpandedPaths(staleCwd)) : null, [staleCwd, listMode]);
  const displayRoots = staleTree?.roots ?? roots;
  const sortedDisplayRoots = useMemo(
    () => sortFileTreeSiblings(displayRoots, nameDescending),
    [displayRoots, nameDescending],
  );
  // Rename and confirmation keep the same menu anchor.
  const menuPath = fileMenu?.node.fullPath;
  const commonTreeCtx = useMemo(() => ({
    onOpenFile, onAtMention, highlightedPaths, dropTargetPath, gitStatusByPath, changedDirectoryPaths,
    onFileMenu: openFileMenu, menuPath, deleteMark, activePath, t,
  }), [activePath, changedDirectoryPaths, deleteMark, dropTargetPath, gitStatusByPath, highlightedPaths, menuPath, onAtMention, onOpenFile, openFileMenu, t]);
  const treeCtx = useMemo<TreeContext>(() => ({
    ...commonTreeCtx, cwd: staleCwd ?? cwd, expandedPaths: staleExpanded ?? expandedPaths,
    onToggleExpanded: handleToggleExpanded, onOpenDirectory, refreshToken, revealed, nameDescending,
  }), [commonTreeCtx, cwd, expandedPaths, handleToggleExpanded, nameDescending, onOpenDirectory, refreshToken, revealed, staleCwd, staleExpanded]);
  const searchTreeCtx = useMemo<TreeContext>(() => ({
    ...commonTreeCtx, cwd, expandedPaths: searchExpanded, onToggleExpanded: handleToggleSearchExpanded,
    revealed: null, preserveOrder: true,
  }), [commonTreeCtx, cwd, handleToggleSearchExpanded, searchExpanded]);
  const treeVisible = !hasSearchQuery;
  const canCollapse = treeVisible && expandedPaths.size > 0;
  useEffect(() => {
    onCanCollapseChange?.(canCollapse);
  }, [onCanCollapseChange, canCollapse]);
  useEffect(() => {
    onSearchOpenChange?.(searchOpen);
  }, [onSearchOpenChange, searchOpen]);

  useEffect(() => () => onUploadBusyChange?.(false), [onUploadBusyChange]);

  useEffect(() => {
    const cwdChanged = prevCwdRef.current !== cwd;
    const modeChanged = prevListModeRef.current !== listMode;
    prevCwdRef.current = cwd;
    prevListModeRef.current = listMode;

    if (!listMode && (cwdChanged || modeChanged)) {
      const restored = readExpandedPaths(cwd);
      setExpandedPaths(new Set(restored));
      rememberExpandedPaths(cwd, restored);
    }
    if (modeChanged || (listMode && cwdChanged)) setSearchQuery("");
    if (cwdChanged) {
      setHighlightedPaths(new Set());
      setRevealed(null);
      setUploadSummary(null);
      setPendingConflict(null);
      setUploadError(null);
      setFileMenu(null);
      setManageError(null);
      setDropTargetPath(null);
      fileDragDepthRef.current = 0;
    }

    setLoading(cwdChanged);
    if (cwdChanged) setError(null);
    let cancelled = false;
    fetchEntries(cwd)
      .then((entries) => {
        if (cancelled) return;
        setTree({ cwd, roots: entries });
        setError(null);
      })
      .catch((e) => { if (!cancelled) setError(e instanceof Error ? e.message : String(e)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [cwd, refreshKey, treeRefreshKey, listMode]);

  // Listings that failed offline load once the network is back.
  useEffect(() => {
    const syncVisibility = () => setVisible(document.visibilityState === "visible");
    const refresh = () => {
      syncVisibility();
      setTreeRefreshKey((key) => key + 1);
    };
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    window.addEventListener("online", refresh);
    return () => {
      window.removeEventListener("online", refresh);
      document.removeEventListener("visibilitychange", syncVisibility);
    };
  }, []);

  // Docked beside an open file: open the folders down to it, once per file (a later collapse sticks).
  useEffect(() => {
    if (activePath) expandToDirectory(getFileDirectory(normalizeFilePathSlashes(activePath)));
  }, [activePath, expandToDirectory]);

  // Waits for the sidebar to switch to the reveal's cwd; expanding a folder loads its children.
  // Declared after the cwd-change reset so a reveal arriving with a new cwd survives it.
  useEffect(() => {
    const root = normalizeFilePathSlashes(cwd).replace(/\/$/, "");
    if (!reveal || normalizeFilePathSlashes(reveal.cwd).replace(/\/$/, "") !== root) return;
    const path = normalizeFilePathSlashes(reveal.path);
    if (listMode) {
      setSearchQuery("");
      if (path.startsWith(`${root}/`)) setRevealed({ path, nonce: reveal.nonce });
      return;
    }
    if (!path.startsWith(`${root}/`)) return;
    // Search results replace the tree: show the tree so the revealed row is on screen.
    setSearchQuery("");
    expandToDirectory(reveal.expandTarget ? path : getFileDirectory(path), true);
    setRevealed({ path, nonce: reveal.nonce });
  }, [cwd, expandToDirectory, reveal, listMode]);

  // A brief locate mark, not a selection: same 2 s as the viewer's quote reveal.
  useEffect(() => {
    if (!revealed) return;
    const timer = setTimeout(() => setRevealed(null), 2000);
    return () => clearTimeout(timer);
  }, [revealed]);

  useEffect(() => {
    let cancelled = false;
    const cwdChanged = gitStatusCwdRef.current !== cwd;
    if (cwdChanged) {
      setGitFiles([]);
    }
    setGitError(null);
    const controller = new AbortController();
    fetchGitStatus(cwd, controller.signal)
      .then((status) => {
        if (!cancelled) {
          setGitFiles(status.isGitRepository ? status.files : []);
          gitStatusCwdRef.current = cwd;
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setGitError(error instanceof Error ? error.message : String(error));
        }
      });
    return () => { cancelled = true; controller.abort(); };
  }, [cwd, refreshKey, treeRefreshKey]);

  const showUploadFeedback = uploadBusy || pendingConflict !== null || uploadError !== null || uploadSummary !== null;

  const addUploadedFilesToChat = useCallback(() => {
    if (!uploadSummary || uploadSummary.uploaded.length === 0) return;
    onAtMentions?.(
      uploadTopEntries(uploadSummary.uploaded).map((name) => getRelativeFilePath(joinFilePath(uploadSummary.directory, name), cwd)),
      cwd,
    );
  }, [cwd, onAtMentions, uploadSummary]);

  const handleExplorerDragEnter = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.some((type) => type === "Files" || type === TREE_ROW_DRAG)) return;
    fileDragDepthRef.current += 1;
  }, []);

  const handleExplorerDragOver = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    const moving = event.dataTransfer.types.includes(TREE_ROW_DRAG);
    if (!moving && !event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    // Only directory rows carry this attribute: file rows and empty space use cwd for uploads.
    const row = (event.target as Element).closest<HTMLElement>("[data-upload-directory]");
    // A move goes onto a folder row or empty space; over a file row it would land in the root unexpectedly.
    const blocked = uploadBusy || pendingConflict || (moving && !row && (event.target as Element).closest(".file-tree-row"));
    event.dataTransfer.dropEffect = blocked ? "none" : moving ? "move" : "copy";
    setDropTargetPath(blocked ? null : row?.dataset.uploadDirectory ?? cwd);
  }, [cwd, pendingConflict, uploadBusy]);

  const handleExplorerDragLeave = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.some((type) => type === "Files" || type === TREE_ROW_DRAG)) return;
    fileDragDepthRef.current = Math.max(0, fileDragDepthRef.current - 1);
    if (fileDragDepthRef.current === 0) setDropTargetPath(null);
  }, []);

  const handleExplorerDrop = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    const moving = event.dataTransfer.types.includes(TREE_ROW_DRAG);
    if (!moving && !event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    fileDragDepthRef.current = 0;
    setDropTargetPath(null);
    if (uploadBusy || pendingConflict || uploadLockRef.current) return;
    // Resolve from the drop itself, never the previous dragover's (possibly stale) state.
    const row = (event.target as Element).closest<HTMLElement>("[data-upload-directory]");
    const directory = row?.dataset.uploadDirectory ?? cwd;
    if (moving) {
      const dragged = event.dataTransfer.getData(TREE_ROW_DRAG);
      if (dragged !== draggedTreePath) return;
      const source = normalizeFilePathSlashes(dragged);
      const target = normalizeFilePathSlashes(directory);
      // Same folder, itself or its own subfolder: nothing to do (the server refuses the last two as well).
      if (!source || (!row && (event.target as Element).closest(".file-tree-row"))
        || getFileDirectory(source) === target || target === source || target.startsWith(`${source}/`)) return;
      void manage(source, "move", { directory });
      return;
    }
    void prepareUpload(splitDroppedItems(droppedItems(event.dataTransfer), false).then(({ files, failedFolders }) => {
      // The explorer reports one result per drop: an unreadable folder stops it before anything is sent.
      if (failedFolders.length) throw new Error(t("files.folderReadFailed", { names: failedFolders.join(", ") }));
      return files;
    }), directory);
  }, [cwd, manage, pendingConflict, prepareUpload, t, uploadBusy]);

  return (
    <div
      style={{ minHeight: "100%", outline: dropTargetPath === cwd ? "1px solid var(--text)" : undefined, outlineOffset: -1 }}
      onDragEnter={handleExplorerDragEnter}
      onDragOver={handleExplorerDragOver}
      onDragLeave={handleExplorerDragLeave}
      onDrop={handleExplorerDrop}
    >
      <input ref={uploadInputRef} type="file" multiple hidden disabled={uploadBlocked} onChange={handleUploadInput} />
      <input ref={folderInputRef} type="file" {...{ webkitdirectory: "" }} multiple hidden disabled={uploadBlocked} onChange={handleUploadInput} />
      {showUploadFeedback && (
        <div style={{ padding: "2px 2px", borderBottom: "1px solid var(--border)" }}>
        {uploadBusy && (
          <div role="status" aria-live="polite" aria-label={uploadPhase === "checking" ? t("files.checking") : t("files.uploading", { progress: uploadProgress })} style={{ padding: "4px 4px 4px 0" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, minHeight: 14, color: "var(--text-muted)" }}>
              {uploadPhase === "checking" ? (
                <Icon size={12} strokeLinejoin={undefined} className="spinner">
                  <path d="M21 12a9 9 0 1 1-5.7-8.4" />
                </Icon>
              ) : (
                <Icon size={12}>
                  <path d="M12 16V4" />
                  <path d="m7 9 5-5 5 5" />
                  <path d="M5 20h14" />
                </Icon>
              )}
              {uploadPhase === "uploading" && <span style={{ fontSize: 11 }}>{uploadProgress}%</span>}
            </div>
            {uploadPhase === "uploading" && (
              <div style={{ height: 3, marginTop: 4, overflow: "hidden", background: "var(--border)" }}>
                <div className="transition-[width] ease-out motion-reduce:transition-none" style={{ width: `${uploadProgress}%`, height: "100%", background: "var(--text-muted)" }} />
              </div>
            )}
          </div>
        )}

        {pendingConflict && (
          <div role="alert" style={{ margin: "4px 4px 4px 0", padding: 7, border: "1px solid color-mix(in srgb, var(--warning) 55%, var(--border))", background: "color-mix(in srgb, var(--warning) 9%, var(--bg))" }}>
            <div style={{ fontSize: 11, color: "var(--text)", lineHeight: 1.35, overflowWrap: "anywhere" }}>
              {pendingConflict.conflicts.length === 1
                ? t("files.conflictSummaryOne", { files: pendingConflict.conflicts[0] })
                : t("files.conflictSummary", { count: pendingConflict.conflicts.length, files: pendingConflict.conflicts.join(", ") })}
            </div>
            {pendingConflict.nonReplaceable.length > 0 && (
              <div style={{ marginTop: 3, fontSize: 11, color: "var(--warning)", lineHeight: 1.35, overflowWrap: "anywhere" }}>
                {t("files.cannotReplace", { files: pendingConflict.nonReplaceable.join(", ") })}
              </div>
            )}
            <div style={{ display: "flex", gap: 5, marginTop: 7 }}>
              <button type="button" onClick={() => void performUpload(pendingConflict.files, "overwrite", pendingConflict.directory)} style={{ height: 22, padding: "0 7px", border: "none", background: "color-mix(in srgb, var(--danger) 12%, transparent)", color: "var(--danger)", cursor: "pointer", fontSize: 11, whiteSpace: "nowrap" }}>
                {t("files.replace")}
              </button>
              <button type="button" onClick={() => void performUpload(pendingConflict.files, "skip", pendingConflict.directory)} style={{ height: 22, padding: "0 7px", border: "none", background: "var(--bg-selected)", color: "var(--text)", cursor: "pointer", fontSize: 11, whiteSpace: "nowrap" }}>
                {t("files.skipExisting")}
              </button>
              <button type="button" onClick={() => setPendingConflict(null)} style={{ height: 22, padding: "0 7px", border: "none", background: "transparent", color: "var(--text-muted)", cursor: "pointer", fontSize: 11, whiteSpace: "nowrap" }}>
                {t("files.cancel")}
              </button>
            </div>
          </div>
        )}

        {uploadError && (
          <div role="alert" style={{ display: "flex", alignItems: "flex-start", gap: 6, padding: "3px 0", fontSize: 11, lineHeight: 1.35, color: "var(--danger)" }}>
            <span style={{ minWidth: 0, flex: 1, overflowWrap: "anywhere" }}>{uploadError}</span>
            <DismissButton onClick={() => setUploadError(null)} title={t("files.dismissError")} />
          </div>
        )}

        {uploadSummary && (
          <div aria-live="polite">
            <div style={{ display: "flex", alignItems: "center", gap: 2, height: 26, fontSize: 11 }}>
              <div style={{ minWidth: 0, flex: 1, display: "flex", alignItems: "center", gap: 8 }}>
                {uploadSummary.uploaded.length > 0 && (
                  <span style={{ display: "flex", alignItems: "center", gap: 4, color: "var(--text-muted)" }}>
                    <Icon size={12} stroke="var(--success)">
                      <path d="m5 12 4 4L19 6" />
                    </Icon>
                    <span>{t("files.uploadedCount", { count: uploadSummary.uploaded.length })}</span>
                  </span>
                )}
                {uploadSummary.skipped.length > 0 && (
                  <span style={{ display: "flex", alignItems: "center", gap: 4, color: "var(--text-muted)" }}>
                    <Icon size={12} strokeLinejoin={undefined}>
                      <circle cx="12" cy="12" r="9" />
                      <path d="M8 12h8" />
                    </Icon>
                    <span>{t("files.skippedCount", { count: uploadSummary.skipped.length })}</span>
                  </span>
                )}
                {uploadSummary.errors.length > 0 && (
                  <span style={{ display: "flex", alignItems: "center", gap: 4, color: "var(--text-muted)" }}>
                    <Icon size={12} stroke="var(--danger)">
                      <path d="M12 3 2.5 20h19L12 3Z" />
                      <path d="M12 9v4" />
                      <path d="M12 17h.01" />
                    </Icon>
                    <span>{t("files.failedCount", { count: uploadSummary.errors.length })}</span>
                  </span>
                )}
              </div>
              {uploadSummary.uploaded.length > 0 && onAtMentions && (
                <button
                  type="button"
                  onClick={addUploadedFilesToChat}
                  title={uploadSummary.uploaded.length === 1 ? t("files.addUploadedFile") : t("files.addAllUploadedFiles")}
                  aria-label={uploadSummary.uploaded.length === 1 ? t("files.addUploadedFile") : t("files.addAllUploadedFiles")}
                  className="file-row-action"
                  style={{ flexShrink: 0 }}
                >
                  <MentionIcon size={13} />
                </button>
              )}
              <DismissButton onClick={() => setUploadSummary(null)} title={t("files.dismissUploadResults")} />
            </div>
            {uploadSummary.errors.map((item) => (
              <div key={item.name} title={item.error} style={{ display: "flex", alignItems: "center", gap: 4, marginTop: 3, minWidth: 0, fontSize: 11, color: "var(--danger)" }}>
                <Icon size={12} style={{ flexShrink: 0 }}>
                  <circle cx="12" cy="12" r="9" />
                  <path d="M12 8v5" />
                  <path d="M12 17h.01" />
                </Icon>
                <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{item.name}</span>
              </div>
            ))}
          </div>
        )}
        </div>
      )}

      <div className="sidebar-search-container file-search-row">
        <div className="file-search-bar">{toolbar}</div>
        {searchOpen && (
        <div className="file-search-bar">
        <label className="sidebar-search-field">
          <Icon size={12} style={{ flexShrink: 0 }}>
            <circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" />
          </Icon>
          <input
            ref={searchInputRef}
            autoFocus
            className="file-search-input"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setSearchQuery("");
                setSearchOpen(false);
              } else if (event.key === "Enter" && !isImeComposing(event)) {
                if (searchLoading) openOnResultsRef.current = true;
                else openFirstMatch(searchExpanded);
              }
            }}
            placeholder={t("sidebar.searchFilesPlaceholder")}
            aria-label={t("sidebar.searchFiles")}
          />
          <button
            type="button"
            className="sidebar-search-clear"
            onClick={() => { setSearchQuery(""); setSearchOpen(false); }}
            title={t("sidebar.closeSearch")}
            aria-label={t("sidebar.closeSearch")}
          >
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
              <path d="M18 6 6 18" /><path d="m6 6 12 12" />
            </svg>
          </button>
        </label>
        </div>
        )}
        {hasSearchQuery && (
          <div style={{ paddingTop: 3 }}>
            {searchLoading && <div role="status" style={{ padding: "6px 2px", fontSize: 11, color: "var(--text-dim)" }}>{t("sidebar.searchingFiles")}</div>}
            {!searchLoading && searchError && <div role="alert" style={{ padding: "6px 2px", fontSize: 11, color: "var(--danger)" }}>{t("i18n.networkError")}</div>}
            {!searchLoading && !searchError && searchMatches.length === 0 && <div style={{ padding: "6px 2px", fontSize: 11, color: "var(--text-dim)" }}>{t("sidebar.noMatchingFiles")}</div>}
            {!searchLoading && !searchError && searchMatches.length > 0 && (
              <div>
                {searchRoots.map((node) => (
                  <TreeNode
                    key={`${searchQuery}:${node.fullPath}`}
                    node={node}
                    depth={0}
                    treeCtx={searchTreeCtx}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {fileMenu && createPortal(
        <div
          key={fileMenu.edit ?? (fileMenu.confirm ? "confirm" : "menu")}
          ref={fileMenuRef}
          role={fileMenu.confirm || fileMenu.edit ? undefined : "menu"}
          className="project-context-menu menu-surface file-context-menu"
          style={{
            left: Math.max(4, Math.min(fileMenu.x + 2, window.innerWidth - 254)),
            top: Math.max(4, Math.min(fileMenu.y + 2, window.innerHeight - 156)),
          }}
        >
          {fileMenu.edit ? (
            <form className="project-confirm" onSubmit={(event) => {
              event.preventDefault();
              const name = new FormData(event.currentTarget).get("name");
              if (typeof name === "string" && fileMenu.edit) void manage(fileMenu.node.fullPath, fileMenu.edit, { name });
            }}>
              <input name="name" className="file-name-input" aria-label={t("files.entryName")} placeholder={t("files.entryName")} required autoFocus
                defaultValue={fileMenu.edit === "rename" ? fileMenu.node.name : ""} onFocus={(event) => event.currentTarget.select()} />
              <div className="project-confirm-actions">
                <button type="button" onClick={closeFileMenu}>{t("files.cancel")}</button>
                <button type="submit" className="is-primary">{t(fileMenu.edit === "mkdir" ? "files.newFolder" : "files.rename")}</button>
              </div>
            </form>
          ) : fileMenu.confirm ? (
            <div role="alertdialog" aria-labelledby="delete-file-title" aria-describedby="delete-file-detail" className="project-confirm">
              <div id="delete-file-title">{t(fileMenu.node.isDir ? "files.deleteFolderConfirm" : "files.deleteConfirm")}</div>
              <div id="delete-file-detail" style={{ overflowWrap: "anywhere" }}>{getRelativeFilePath(fileMenu.node.fullPath, cwd)}</div>
              <div className="project-confirm-actions">
                <button type="button" autoFocus onClick={closeFileMenu}>{t("files.cancel")}</button>
                <button type="button" className="is-danger" onClick={() => void deleteFile(fileMenu.node)}>{t("files.delete")}</button>
              </div>
            </div>
          ) : (
            <>
              {onAtMention && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setFileMenu(null);
                    onAtMention(getRelativeFilePath(fileMenu.node.fullPath, cwd), fileMenu.node.isDir, cwd);
                  }}
                >
                  {t("files.insertPath")}
                </button>
              )}
              {fileMenu.node.isDir ? (
                <button type="button" role="menuitem" onClick={() => setFileMenu({ ...fileMenu, edit: "mkdir" })}>{t("files.newFolder")}</button>
              ) : (
                <a role="menuitem" href={`/api/files/${encodeFilePathForApi(fileMenu.node.fullPath)}?type=download`}
                  download onClick={() => setFileMenu(null)} style={{ textDecoration: "none" }}>
                  {t("files.download")}
                </a>
              )}
              <button type="button" role="menuitem" onClick={() => setFileMenu({ ...fileMenu, edit: "rename" })}>{t("files.rename")}</button>
              <div role="separator" className="menu-surface-divider" />
              <button
                type="button"
                role="menuitem"
                className="is-danger"
                onClick={() => setFileMenu((menu) => menu && { ...menu, confirm: true })}
              >
                {t("files.delete")}
              </button>
            </>
          )}
        </div>,
        document.body,
      )}

      {manageError && (
        <div role="alert" title={manageError} style={{ padding: "6px 6px", fontSize: 11, color: "var(--danger)", display: "flex", justifyContent: "space-between" }}>
          {t("files.operationFailed", { error: manageError })}
          <DismissButton onClick={() => setManageError(null)} title={t("files.dismissError")} />
        </div>
      )}

      {gitError && (
        <div role="alert" title={gitError} style={{ padding: "6px 6px", fontSize: 11, color: "var(--danger)" }}>
          {t("files.gitStatusFailed")}
        </div>
      )}

      {treeVisible && (
        <div style={{ padding: "2px 0" }}>
          {loading && !staleTree ? (
            <div style={{ padding: "8px 10px", fontSize: 11, color: "var(--text-dim)" }}>{t("chat.loadingFiles")}</div>
          ) : error ? (
            <div style={{ padding: "8px 10px", fontSize: 11, color: "var(--danger)" }}>{error}</div>
          ) : (
            // Keyed by the listing's cwd: the old tree keeps its rows while stale, the new one fades in.
            <div key={staleTree?.cwd ?? cwd} className="file-tree-roots" inert={staleTree ? true : undefined}>
              {renderTreeRows(sortedDisplayRoots, 0, treeCtx)}
            </div>
          )}
          {!loading && !error && !staleTree && roots.length === 0 && (
            <div style={{ padding: "8px 10px", fontSize: 11, color: "var(--text-dim)" }}>
              {t("files.noFiles")}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
