"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { useMenuDismiss } from "@/hooks/useMenuDismiss";
import { getFileDirectory, getFileName, getRelativeFilePath } from "@/lib/file-paths";
import type { GitFileStatus, GitFileStatusKind, GitStatusResponse } from "@/lib/git-types";
import { turnScopedChanges } from "@/lib/turn-changes";
import { FileExplorer, GIT_STATUS_KEYS, type FileExplorerHandle } from "./FileExplorer";
import { getFileIcon } from "./FileIcons";
import { MenuCheck } from "./MenuCheck";

/** The file panel's fixed views (docs/ui.md, File panel). Changes and Files follow the active
 * session's cwd (docked beside a file tab, that tab's: lib/panel-dock.ts); Notes are global. */
export type PanelView = "changes" | "files" | "notes";
export type ChangesScope = "uncommitted" | "turn";

export interface PanelWorktreeInfo {
  currentWorktreePath: string | null;
  worktrees: { path: string; branch: string | null; isMain: boolean }[];
}

function Chevron() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="2 3.5 5 6.5 8 3.5" />
    </svg>
  );
}

/** A text trigger with an anchored menu; the menu closes after a pick. */
export function TextMenu({ label, title, className, icon, children }: {
  label?: ReactNode;
  icon?: (open: boolean, toggle: () => void) => ReactNode;
  title?: string;
  className?: string;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useMenuDismiss(open, rootRef, close);
  return (
    <div ref={rootRef} className={`panel-text-menu${className ? ` ${className}` : ""}`}>
      {icon ? icon(open, () => setOpen((value) => !value)) : (
        <button type="button" className="panel-text-menu-trigger" title={title} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          {label}
          <Chevron />
        </button>
      )}
      {open && <div role="menu" className="menu-surface panel-text-menu-list">{children(close)}</div>}
    </div>
  );
}

function LineCounts({ additions = 0, deletions = 0 }: { additions?: number; deletions?: number }) {
  return (
    <span className="changes-counts">
      {additions > 0 && <span className="changes-plus">+{additions}</span>}
      {deletions > 0 && <span className="changes-minus">−{deletions}</span>}
    </span>
  );
}

// Status letter colors as in VS Code / Cursor source control (docs/ui.md, File panel › Changes).
const STATUS_COLORS: Record<GitFileStatusKind, string> = {
  modified: "var(--warning)",
  added: "var(--success)",
  untracked: "var(--success)",
  renamed: "var(--accent)",
  deleted: "var(--danger)",
  conflict: "var(--danger)",
};

const sum = (files: readonly GitFileStatus[], key: "additions" | "deletions") => files.reduce((total, file) => total + (file[key] ?? 0), 0);

/**
 * Uncommitted changes of `cwd`: one row per file (file icon, name, folder, +N −M, status letter), as
 * in VS Code / Cursor source control; a deleted file's name is struck through. The
 * "turn" scope keeps only the files the focused session's last turn wrote; numbers stay uncommitted.
 * `turnFiles` null: no turn scope here (another cwd than the focused chat's): only uncommitted, under
 * a plain title, so nothing here writes the remembered scope.
 */
export function ChangesView({ cwd, refreshKey, active, activePath, scope, onScopeChange, turnFiles, onOpenDiff, dockAction }: {
  cwd: string;
  /** Docked beside a diff: the file it shows, marked in the list. */
  activePath?: string;
  refreshKey: number;
  active: boolean;
  scope: ChangesScope;
  onScopeChange: (scope: ChangesScope) => void;
  turnFiles: readonly string[] | null;
  onOpenDiff: (filePath: string) => void;
  /** Docked: the column's collapse button, at the end of the head line. */
  dockAction?: ReactNode;
}) {
  const { t } = useI18n();
  const [status, setStatus] = useState<{ cwd: string; data: GitStatusResponse } | null>(null);
  const [failed, setFailed] = useState(false);

  // Fetched only while shown; the explorer's refresh triggers (run end, writes, focus) bump refreshKey.
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setFailed(false);
    fetch(`/api/git/status?${new URLSearchParams({ cwd })}`, { signal: controller.signal, cache: "no-store" })
      .then((response) => response.ok ? response.json() as Promise<GitStatusResponse> : Promise.reject(new Error(`HTTP ${response.status}`)))
      .then((data) => setStatus({ cwd, data }))
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [active, cwd, refreshKey]);

  const data = status?.cwd === cwd ? status.data : null;
  const all = data?.isGitRepository ? data.files : [];
  const turn = turnScopedChanges(all, turnFiles ?? [], cwd);
  const files = scope === "turn" ? turn.files : all;
  const headLabel = t(scope === "turn"
    ? files.length === 1 ? "changes.headerTurnOne" : "changes.headerTurn"
    : files.length === 1 ? "changes.headerAllOne" : "changes.headerAll", { count: files.length });

  let body: ReactNode;
  if (failed) body = <div role="alert" className="panel-view-empty is-error">{t("files.gitStatusFailed")}</div>;
  else if (!data) body = <div className="panel-view-empty">{t("chat.loadingFiles")}</div>;
  else if (!data.isGitRepository) body = <div className="panel-view-empty">{t("changes.notGit")}</div>;
  else if (scope === "turn" && !turnFiles?.length) body = <div className="panel-view-empty">{t("changes.noneTurn")}</div>;
  else if (files.length === 0 && scope === "uncommitted") body = <div className="panel-view-empty">{t("changes.none")}</div>;
  else {
    body = (
      <div className="changes-list">
        {files.map((file) => {
          const relative = getRelativeFilePath(file.filePath, cwd);
          const slash = relative.lastIndexOf("/");
          return (
            <button key={`${file.status}:${file.filePath}`} type="button" className="changes-row" title={file.filePath} aria-current={file.filePath === activePath || undefined} onClick={() => onOpenDiff(file.filePath)}>
              <span className="changes-row-icon">{getFileIcon(getFileName(file.filePath), 13)}</span>
              <span className="changes-row-name" data-deleted={file.status === "deleted" || undefined}>{getFileName(file.filePath)}</span>
              <span className="changes-row-dir">{slash > 0 ? relative.slice(0, slash) : ""}</span>
              <LineCounts additions={file.additions} deletions={file.deletions} />
              <span className="changes-row-status" title={t(GIT_STATUS_KEYS[file.status])} style={{ color: STATUS_COLORS[file.status] }}>{file.code}</span>
            </button>
          );
        })}
        {scope === "turn" && turn.omitted > 0 && (
          <div className="panel-view-note">{t("changes.turnOmitted", { count: turn.omitted })}</div>
        )}
      </div>
    );
  }

  return (
    <div className="panel-view">
      <div className="changes-head">
        {turnFiles ? <TextMenu label={<span className="panel-text-menu-label">{headLabel}</span>}>
          {(close) => (["uncommitted", "turn"] as const).map((value) => (
            <button key={value} type="button" role="menuitemradio" aria-checked={scope === value} onClick={() => { close(); onScopeChange(value); }}>
              {t(value === "turn" ? "changes.scopeTurn" : "changes.scopeAll")}
              <span className="panel-menu-meta">{value === "turn" ? turn.files.length : all.length}</span>
              <MenuCheck checked={scope === value} />
            </button>
          ))}
        </TextMenu> : <span className="changes-head-title">{headLabel}</span>}
        <span className="changes-head-end">
          {files.length > 0 && (
            <span title={t("changes.countsTitle")}>
              <LineCounts additions={sum(files, "additions")} deletions={sum(files, "deletions")} />
            </span>
          )}
          {dockAction}
        </span>
      </div>
      <div className="panel-view-scroll scroll-fade-block">{body}</div>
    </div>
  );
}

export function IconButton({ title, onClick, disabled, pressed, expanded, style, children }: { title: string; onClick: () => void; disabled?: boolean; pressed?: boolean; expanded?: boolean; style?: CSSProperties; children: ReactNode }) {
  return (
    <button type="button" className="ghost-icon-button" title={title} aria-label={title} aria-pressed={pressed} aria-expanded={expanded} aria-haspopup={expanded !== undefined ? "menu" : undefined} onClick={onClick} disabled={disabled} style={style}>
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>
    </button>
  );
}

/** The project tree of `cwd` with search, project/worktree switch, collapse, upload and refresh. */
export function FilesView({ cwd, active, refreshKey, onRefresh, explorerRef, onOpenFile, onAtMention, onAtMentions, onFileMutation, reveal, worktreeInfo, projects, projectRoot, homeCwd, onShowFolder, activePath, dockAction }: {
  cwd: string;
  /** Shown (full size or docked) in an open panel; hidden, refreshes wait until it is shown. */
  active: boolean;
  /** Docked beside an open file: that file's row stays marked. */
  activePath?: string;
  refreshKey: number;
  onRefresh: () => void;
  explorerRef: RefObject<FileExplorerHandle | null>;
  onOpenFile: (filePath: string, fileName: string, options?: { modeHint?: "diff"; cwd?: string; preview?: boolean }) => void;
  onAtMention?: (relativePath: string, isDir: boolean, sourceCwd?: string) => void;
  onAtMentions?: (relativePaths: string[], sourceCwd?: string) => void;
  onFileMutation?: (from: string, to?: string) => void;
  reveal: { cwd: string; path: string; nonce: number; expandTarget?: boolean } | null;
  worktreeInfo: PanelWorktreeInfo | null;
  /** The sidebar's projects; null hides the project menu (a docked column follows its tab). */
  projects?: { root: string; name: string }[] | null;
  /** The project `cwd` belongs to, marked in the menu. */
  projectRoot?: string | null;
  /** The focused chat's cwd: while the tree shows another folder, one button goes back to it. */
  homeCwd?: string | null;
  onShowFolder: (path: string) => void;
  /** Docked: the column's collapse button, at the end of the head line (no name: the strip has it). */
  dockAction?: ReactNode;
}) {
  const { t } = useI18n();
  const [uploadBusy, setUploadBusy] = useState(false);
  const [canCollapse, setCanCollapse] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [nameDescending, setNameDescending] = useState(false);
  const [listView, setListView] = useState(false);
  const [location, setLocation] = useState({ root: cwd, directory: cwd, revealNonce: 0 });
  const newReveal = reveal?.cwd === cwd && reveal.nonce !== location.revealNonce ? reveal : null;
  if (location.root !== cwd || newReveal) {
    const target = newReveal && listView
      ? newReveal.expandTarget ? newReveal.path : getFileDirectory(newReveal.path)
      : undefined;
    setLocation({
      root: cwd,
      directory: target && getRelativeFilePath(target, cwd) !== target ? target : cwd,
      revealNonce: newReveal?.nonce ?? location.revealNonce,
    });
  }
  const directory = listView && location.root === cwd ? location.directory : cwd;
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (listView && scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [directory, listView]);
  const openDirectory = useCallback((path: string) => {
    if (uploadBusy) return;
    setLocation((current) => ({ ...current, directory: getRelativeFilePath(path, cwd) !== path ? path : cwd }));
  }, [cwd, uploadBusy]);
  const listReveal = useMemo(() => {
    if (!listView || reveal?.cwd !== cwd) return null;
    const target = reveal.expandTarget ? reveal.path : getFileDirectory(reveal.path);
    return target === directory ? { ...reveal, cwd: directory } : null;
  }, [listView, cwd, directory, reveal]);
  // The dock follows the project, even when a file was opened several folders deep.
  const openListFile: typeof onOpenFile = useCallback((path, name, options) => onOpenFile(path, name, { ...options, cwd }), [cwd, onOpenFile]);
  const worktrees = worktreeInfo && worktreeInfo.worktrees.length > 1 ? worktreeInfo.worktrees : null;
  const current = worktrees?.find((worktree) => worktree.path === worktreeInfo?.currentWorktreePath);
  const currentProject = projects?.find((project) => project.root === projectRoot);
  const toolbar = (
    <>
      {projects && (
        <TextMenu
          className="files-worktree-menu"
          title={t("files.switchProjectTitle", { path: cwd })}
          label={<span className="panel-text-menu-label">{currentProject?.name ?? getFileName(cwd)}</span>}
        >
          {(close) => projects.map((project) => (
            <button key={project.root} type="button" role="menuitemradio" aria-checked={project === currentProject} title={project.root}
              onClick={() => { close(); if (project !== currentProject) onShowFolder(project.root); }}>
              <span className="panel-text-menu-label">{project.name}</span>
              <MenuCheck checked={project === currentProject} />
            </button>
          ))}
        </TextMenu>
      )}
      {worktrees && (
        <TextMenu
          className="files-worktree-menu"
          title={current ? t("sidebar.switchWorktreeTitle", { path: current.path }) : t("sidebar.switchWorktree")}
          label={<span className="panel-text-menu-label">{current ? current.branch ?? getFileName(current.path) : "…"}</span>}
        >
          {(close) => worktrees.map((worktree) => (
            <button key={worktree.path} type="button" role="menuitemradio" aria-checked={worktree === current} title={worktree.path}
              onClick={() => { close(); if (worktree !== current) onShowFolder(worktree.path); }}>
              <span className="panel-text-menu-label">{worktree.branch ?? getFileName(worktree.path)}</span>
              <MenuCheck checked={worktree === current} />
            </button>
          ))}
        </TextMenu>
      )}
      {homeCwd && homeCwd !== cwd && (
        <IconButton title={t("files.backToChatFolder", { name: getFileName(homeCwd) })} onClick={() => onShowFolder(homeCwd)} style={{ color: "var(--accent)" }}>
          <polyline points="9 14 4 9 9 4" /><path d="M20 20v-7a4 4 0 0 0-4-4H4" />
        </IconButton>
      )}
      {listView && directory !== cwd && (
        <IconButton title={t("files.parentFolder", { path: getRelativeFilePath(directory, cwd) })} disabled={uploadBusy} onClick={() => openDirectory(getFileDirectory(directory))}>
          <path d="M6 11l6-6 6 6M12 5v14" />
        </IconButton>
      )}
      <span className="file-toolbar-spacer" />
      <IconButton title={t("sidebar.searchFiles")} pressed={searchOpen} onClick={() => explorerRef.current?.toggleSearch()}>
        <circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" />
      </IconButton>
      <IconButton title={t(listView ? "files.switchToTreeView" : "files.switchToListView")} disabled={uploadBusy} onClick={() => {
        openDirectory(cwd);
        setListView((current) => !current);
      }}>
        {listView ? <path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" /> : <path d="M4 4v14h4M4 10h4m4 0h8m-8 8h8" />}
      </IconButton>
      <IconButton title={t(nameDescending ? "files.nameAscending" : "files.nameDescending")} onClick={() => setNameDescending((descending) => !descending)}>
        <path d="M4 6h10M4 12h7M4 18h4M19 6v12" />
        <path d={nameDescending ? "m16 15 3 3 3-3" : "m16 9 3-3 3 3"} />
      </IconButton>
      {!listView && canCollapse && (
        <IconButton title={t("sidebar.collapseAll")} onClick={() => explorerRef.current?.collapseAll()}>
          <polyline points="7 20 12 15 17 20" /><polyline points="7 4 12 9 17 4" />
        </IconButton>
      )}
      <TextMenu className="files-upload-menu" icon={(open, toggle) => (
        <IconButton title={t("files.uploadFiles")} disabled={uploadBusy} expanded={open} onClick={toggle}>
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m17 8-5-5-5 5" /><path d="M12 3v12" />
        </IconButton>
      )}>
        {(close) => <>
          <button type="button" role="menuitem" onClick={() => { close(); explorerRef.current?.openUploadPicker(); }}>{t("files.uploadFiles")}</button>
          <button type="button" role="menuitem" onClick={() => { close(); explorerRef.current?.openUploadPicker(true); }}>{t("files.uploadFolder")}</button>
          <div role="separator" className="menu-surface-divider" />
          <button type="button" role="menuitem" onClick={(event) => {
            const anchor = event.currentTarget.closest(".panel-text-menu")?.querySelector<HTMLElement>("[aria-expanded]");
            close();
            if (anchor) explorerRef.current?.openNewFolder(anchor);
          }}>{t("files.newFolder")}</button>
        </>}
      </TextMenu>
      <IconButton title={t("sidebar.refreshExplorer")} onClick={onRefresh}>
        <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /><path d="M3 3v5h5" />
      </IconButton>
      {dockAction}
    </>
  );
  return (
    <div className="panel-view">
      <div className="panel-view-scroll scroll-fade-block" ref={scrollRef}>
        <FileExplorer
          ref={explorerRef}
          cwd={directory}
          onOpenFile={listView ? openListFile : onOpenFile}
          onOpenDirectory={listView ? openDirectory : undefined}
          active={active}
          refreshKey={refreshKey}
          onAtMention={onAtMention}
          onAtMentions={onAtMentions}
          onFileMutation={onFileMutation}
          onUploadBusyChange={setUploadBusy}
          onCanCollapseChange={setCanCollapse}
          onSearchOpenChange={setSearchOpen}
          toolbar={toolbar}
          nameDescending={nameDescending}
          reveal={listView ? listReveal : reveal}
          activePath={activePath}
        />
      </div>
    </div>
  );
}

/** The tab row's "+": terminal and browser tabs, or a file through the Files view's search. */
export function PanelAddMenu({ onOpenTerminal, onOpenBrowser, onOpenFile }: {
  onOpenTerminal?: () => void;
  onOpenBrowser: () => void;
  onOpenFile?: () => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  // Portaled to <body>: the panel's `contain: paint` clips a menu that opens past its left edge
  // (narrow panel). Near the right edge it opens leftwards.
  const [position, setPosition] = useState<CSSProperties>({});
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useMenuDismiss(open, rootRef, close, menuRef);
  const item = (action: () => void) => () => { close(); action(); };
  const toggle = () => {
    const rect = rootRef.current?.getBoundingClientRect();
    if (rect) setPosition(rect.left + 200 > window.innerWidth
      ? { position: "fixed", top: rect.bottom + 2, left: "auto", right: window.innerWidth - rect.right }
      : { position: "fixed", top: rect.bottom + 2, left: rect.left });
    setOpen((value) => !value);
  };
  return (
    <div ref={rootRef} className="panel-add-menu">
      <button type="button" className="workspace-header-action" title={t("panel.open")} aria-label={t("panel.open")} aria-haspopup="menu" aria-expanded={open} onClick={toggle}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 5v14M5 12h14" />
        </svg>
      </button>
      {open && createPortal(
        <div ref={menuRef} role="menu" className="menu-surface panel-text-menu-list" style={position}>
          {onOpenTerminal && <button type="button" role="menuitem" onClick={item(onOpenTerminal)}>{t("panel.terminal")}</button>}
          <button type="button" role="menuitem" onClick={item(onOpenBrowser)}>{t("panel.browser")}</button>
          {onOpenFile && <button type="button" role="menuitem" onClick={item(onOpenFile)}>{t("panel.openFile")}</button>}
        </div>,
        document.body,
      )}
    </div>
  );
}
