"use client";
import type { MessageKey, Translate } from "@/lib/i18n/types";
import { GeneratedImageResult, PendingGeneratedImage } from "./GeneratedImageResult";
import { ImageGenerationDialog } from "./ImageGenerationDialog";
import { agyDelegationLabel, toolPresentation } from "@/lib/tool-names";
import { hasSameTranscriptIdentity } from "@/lib/agent-session-helpers";
import { AGY_TODO_TOOL, splitAgyTodo, type AgyTodoPlan } from "@/lib/agy-todo";
import { encodeFilePathForApi, getFileName, joinFilePath } from "@/lib/file-paths";
import { getImageGenerationResult, imageToolDisplayKind, IMAGE_RESULT_TYPE, type ImageConfigView, type ImageGenerationRequest, type ImageGenerationResult } from "@/lib/image-generation";
import type { AttachedImage, Base64ImageAttachment } from "@/lib/image-attachments";
import { Component, Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type Dispatch, type HTMLAttributes, type ReactNode, type SetStateAction } from "react";
import type { AgentMessage, AssistantContentBlock, AssistantMessage, BashExecutionMessage, BlockingExtensionUiRequest, ExtensionUiRequest, SessionContext, SessionInfo, SessionTreeNode, ToolResultMessage, UserMessage } from "@/lib/types";
import { normalizeCustomPanelLines, stripAnsi } from "@/lib/ansi";
import type { ThinkingLevel } from "@/lib/thinking-level";
import type { ModelSelectorThinking } from "./ModelSelector";
import { splitNoticeLinks, splitNoticeText } from "@/lib/notice-text";
import { asBracketedPaste, toTerminalKeyData } from "@/lib/terminal-input";
import { applyTerminalModifiers, terminalExtraKeySequence, type TerminalExtraKey } from "@/lib/terminal-extra-keys";
import { TerminalExtraKeys, useTerminalExtraKeysVisible, useTerminalModifiers } from "./TerminalExtraKeys";
import { isImeComposing } from "@/lib/ime";
import { answeringModels, countToolCallBlocks, getAssistantErrorMessage, getDisplayableAssistantBlocks, hasTrailingFinalAnswer, isAbortedAssistantError, getMessageGroupBoundaries, isHiddenCustomMessage, isInRunSubagentNotification, isSubagentNotificationMessage, isWaitingReply, partitionAssistantMessage } from "@/lib/message-display";
import { BASH_STATUS_TYPE, collectToolResults, withBashCommands } from "@/lib/bash-status";
import { extractTurnWrittenFiles, type WrittenFile } from "@/lib/turn-written-files";
import { truncateStatusReason } from "@/lib/session-status";
import { TurnFilesContext } from "./TurnArtifacts";
import { findAskUserAnswers } from "@/lib/ask-user-answer";
import { extractTurnCreatedRoutines, type CreatedRoutine } from "@/lib/turn-routines";
import { summarizeTurnActivity, type TurnActivity } from "@/lib/turn-activity";
import { findQuoteInSegments } from "@/lib/quoted-selection";
import { SIDE_CHAT_TYPE } from "@/lib/side-chat";
import { scrollIntoScroller } from "./FileFindBar";
import type { FileReveal } from "./FileViewer";
import {
  classifyMissingChatEntry,
  decideSearchScrollCommit,
  getOutlineMountedRange,
  isLocateAbortError,
  loadOutlineEntry,
  nextOutlineTargetIndex,
  OutlineLocateError,
  resolveActiveLocateEntryId,
  shouldAbortLocateOnLeafChange,
} from "@/lib/chat-outline-jump";
import { AgyTodoChecklist, getModelDisplayName, hasAssistantAnswer, MessageNoticeContext, MessageView } from "./MessageView";
import { MarkdownBody, MarkdownSessionContext } from "./MarkdownBody";
import { ChatInput, getUserMessageDraftImages, getUserMessageText, subscribeMenuMaxHeight, type ChatInputHandle } from "./ChatInput";
import { DirectoryPicker } from "./DirectoryPicker";
import { isModalDialogOpen } from "./ModalDialog";
import { MenuCheck } from "./MenuCheck";
import { isMousePointer } from "@/lib/menu-flyout";
import { Icon } from "./Icons";
import { IconButton } from "./PanelViews";
import { ChatMinimap } from "./ChatMinimap";
import { MobileOutlineSync, type MobileOutlineView } from "./MobileChatNav";
import { AnsiText } from "./AnsiText";
import { ConfigButton } from "./SettingsUi";
import { RoutineApprovalCard } from "./RoutineApprovalCard";
import { LivePulseBeacon } from "./LivePulseBeacon";
import { useI18n } from "@/hooks/useI18n";
import { getForkSessionName } from "@/lib/session-display-title";
import { clearDraft, getDraft, getDraftEditTarget, setDraft, setDraftEditTarget } from "@/lib/draft-store";
import { skillExpansionToCommand } from "@/lib/slash-display";
import { formatDuration } from "@/lib/i18n/format";
import { assistantUsageTokens, useAgentSession, type AgentEndInfo, type AgentPhase, type BuiltinSlashCommandResult, type NoticeItem, type SessionData } from "@/hooks/useAgentSession";
import { useDragDrop } from "@/hooks/useDragDrop";
import { dropMentionText, splitDroppedItems, uploadFiles, type DroppedItem } from "@/lib/file-upload-client";
import { useIsMobile } from "@/hooks/useIsMobile";
import type { SessionStatsInfo } from "@/lib/pi-types";
import { AppUpdateNotice } from "./AppUpdateNotice";
import type { ToolEntry } from "@/lib/tool-presets";
import { findChatScrollAnchor, type ChatScrollPosition } from "@/lib/chat-scroll-position";
import { captureAnswerAnchor, captureReadingAnchor, restoreReadingAnchor, type ChatReadingAnchor } from "@/lib/chat-reading-anchor";
import { QuoteSelectionPopover } from "./QuoteSelectionPopover";
import { formatModelTiming, turnModelTiming } from "@/lib/model-timing";
import { claimDoneChime, SAME_COMPLETION_MS } from "@/lib/done-chime";
import {
  capturePrependScroll,
  captureScrollDistance,
  getMountedRange,
  isScrollAtTail,
  MOUNT_WINDOW_SHIFT,
  MOUNTED_GROUP_LIMIT,
  resolvePrependScrollTop,
  type PendingPrependScroll,
} from "@/lib/chat-lazy-load";

interface Props {
  session: SessionInfo | null;
  initialHistory?: Promise<SessionData | null>;
  searchTarget?: { sessionId: string; entryId: string; blockIndex?: number } | null;
  onSearchTargetHandled?: (target: { sessionId: string; entryId: string }) => void;
  initialScrollPosition?: ChatScrollPosition | null;
  onScrollPositionChange?: (sessionId: string, position: ChatScrollPosition) => void;
  sessionRunning?: boolean;
  newSessionCwd: string | null;
  homeDir?: string;
  newSessionDraftKey: string | null;
  onDraftChange?: (draftKey: string, value: string, imageCount: number) => void;
  /** Preserve the source tab when the user sends work or starts a fork. */
  onKeepTabOpen?: (sessionId: string) => void;
  onNewSessionCwdChange?: (cwd: string, opened?: boolean) => Promise<void>;
  onWorktreesChanged?: () => void;
  projectPaths?: string[];
  /** Project display names by root, shown in the new-session bar in place of the path. */
  projectNameByRoot?: ReadonlyMap<string, string>;
  worktreeInfo?: {
    forCwd: string;
    projectRoot: string;
    currentWorktreePath: string | null;
    worktrees: { path: string; branch: string | null; isMain: boolean }[];
  } | null;
  draftPersistenceWarning?: boolean;
  onAgentEnd?: (session?: SessionInfo | null, end?: AgentEndInfo) => void;
  onToolEnd?: (toolName: string) => void;
  onFilesChanged?: () => void;
  /** A turn card's Review: the panel's Changes view on this turn's files, at the session cwd. */
  onReviewTurnChanges?: (cwd: string) => void;
  onOpenDiff?: (filePath: string, cwd: string | undefined, sourceSessionId: string | null) => void;
  /** The last turn's written files (focused pane only) and this chat's cwd, for the Changes view's turn scope. */
  onTurnFilesChange?: (files: readonly string[], cwd: string | null) => void;
  onAttentionNeeded?: (request: BlockingExtensionUiRequest, session: SessionInfo | null) => void;
  onSessionCreated?: (session: SessionInfo, sourceDraftKey: string) => void;
  onSessionForked?: (newSessionId: string, sourceSessionId: string | null, session?: SessionInfo) => void;
  modelsRefreshKey?: number;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  isFocusedPane?: boolean;
  isVisiblePane?: boolean;
  onBranchDataChange?: (sessionId: string | null, tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: ((leafId: string | null, anchorEntryId?: string) => void) | undefined) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  onSystemToolsChange?: (tools: ToolEntry[] | null) => void;
  onSystemInfoLoaderChange?: (loader: (() => Promise<void>) | null) => void;
  onOutlineViewChange?: (view: MobileOutlineView | null) => void;
  onSessionStatsChange?: (stats: SessionStatsInfo | null) => void;
  onSessionStatsPanelOpen?: () => void;
  /** The stats panel is open for this pane: drives the pill's pressed state. */
  sessionStatsOpen?: boolean;
  onOpenFile?: (filePath: string, sourceSessionId: string | null, page?: number, reveal?: FileReveal) => void;
  onOpenSession?: (sessionId: string) => void;
  /** Pi's MCP extension points to `/mcp`, whose manager is the Settings > MCP page here. */
  onOpenMcpSettings?: () => void;
  /** Forks this chat into a side chat (lib/side-chat.ts) and sends `prompt` there; null leaf = the live one. */
  onAskInSideChat?: (prompt: string, sourceSessionId: string, leafId: string | null) => Promise<void>;
  quoteSelectionEnabled?: boolean;
  initialPrompt?: string;
  onInitialPromptConsumed?: (sessionId: string) => void;
  /** Completion sound state + controls, owned by AppShell so tasks finishing in
   *  a non-active workspace can still ring. */
  soundEnabled?: boolean;
  playDoneSound?: () => void;
  unlockAudio?: () => void;
  /** Keeps the completion sound's audio running until the returned release is called. */
  holdAudio?: () => () => void;
}

function ActivityPulse({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-label={label}
      className="flex h-[28px] items-center"
      style={{ marginBottom: 8 }}
    >
      <LivePulseBeacon size={12} />
    </div>
  );
}

/** A manual compaction while idle has no live turn to label, so it gets the live process row on its own. */
function CompactionActivity({ t }: { t: Translate }) {
  const [startTime] = useState(() => Date.now());
  return (
    <div
      role="status"
      aria-label={t("chat.compacting")}
      style={{ display: "flex", alignItems: "center", gap: 5, minHeight: 24, padding: "2px 0", marginBottom: 8, fontSize: 11, fontFamily: "var(--font-ui)" }}
    >
      <LivePulseBeacon size={12} />
      <ProcessLiveDuration startTime={startTime} t={t} />
      <span style={{ color: "var(--text-dim)" }}>·</span>
      <span style={{ color: "var(--text-muted)" }}>{t("chat.compacting")}</span>
    </div>
  );
}

const STREAM_SILENCE_SECONDS = 5;

/**
 * Shows how long the streaming assistant message has been unchanged. Some
 * upstreams (xAI Grok) send tool-call arguments in one chunk only after the
 * whole argument is generated, so a long argument otherwise looks like a hang.
 * Every flushed delta yields a new message object, which restarts the count.
 */
function StreamSilenceNotice({ message }: { message: AssistantMessage }) {
  const { t } = useI18n();
  const [silence, setSilence] = useState<{ message: AssistantMessage; seconds: number } | null>(null);
  useEffect(() => {
    const since = Date.now();
    const id = setInterval(() => {
      const seconds = Math.floor((Date.now() - since) / 1000);
      if (seconds >= STREAM_SILENCE_SECONDS) setSilence({ message, seconds });
    }, 1000);
    return () => clearInterval(id);
  }, [message]);

  if (silence?.message !== message) return null;
  return (
    <div
      role="status"
      aria-label={t("chat.agentWorking")}
      className="flex h-[28px] items-center gap-2"
      style={{ marginBottom: 8, fontSize: 11, color: "var(--text-dim)", fontVariantNumeric: "tabular-nums" }}
    >
      <LivePulseBeacon size={12} />
      {formatDuration(silence.seconds, t)}
    </div>
  );
}

const CHAT_COLUMN_PADDING = 16;

/** Project + worktree picker for where a new chat (or a routine) runs. */
export function NewSessionCwdControl({
  cwd,
  onChange,
  projectPaths,
  worktreeInfo,
  projectNameByRoot,
  placement = "below",
  onWorktreesChanged,
}: {
  cwd: string;
  /** `opened`: the user picked a folder with Open folder… (the new-session page lists it as a project). */
  onChange: (cwd: string, opened?: boolean) => Promise<void>;
  projectPaths: string[];
  /** "above": menus open upward and align right, for a composer toolbar (Routines). */
  placement?: "below" | "above";
  /** A worktree was created or removed: lists elsewhere (the Files view's menu) reload. */
  onWorktreesChanged?: () => void;
  projectNameByRoot?: ReadonlyMap<string, string>;
  worktreeInfo: {
    forCwd: string;
    projectRoot: string;
    currentWorktreePath: string | null;
    /** False for a repo subdirectory: no worktree choice there (docs/worktrees.md). */
    isTopLevel?: boolean;
    worktrees: { path: string; branch: string | null; isMain: boolean }[];
  } | null;
}) {
  const { t } = useI18n();
  const rootRef = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newBranch, setNewBranch] = useState<string | null>(null);
  const [menuError, setMenuError] = useState<string | null>(null);
  // The row asking before a remove; `dirty` once git refused it and only a force remove is left.
  const [confirmRemove, setConfirmRemove] = useState<{ path: string; dirty: boolean } | null>(null);
  const [refreshedWorktree, setRefreshedWorktree] = useState<typeof worktreeInfo>(null);
  const coversCwd = (info: typeof worktreeInfo) => !!info && (info.forCwd === cwd
    || info.projectRoot === cwd
    || info.currentWorktreePath === cwd
    || info.worktrees.some((wt) => wt.path === cwd));
  // The prop follows the sidebar's selected cwd, which can be another project (other pane or
  // tab) or not loaded yet; then look up this cwd's worktrees ourselves.
  const propCoversCwd = coversCwd(worktreeInfo);
  useEffect(() => {
    if (!branchMenuOpen && propCoversCwd) return;
    const controller = new AbortController();
    void fetch(`/api/worktrees?cwd=${encodeURIComponent(cwd)}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json() as { projectRoot?: string; currentWorktreePath?: string | null; isTopLevel?: boolean; worktrees?: NonNullable<typeof worktreeInfo>["worktrees"]; error?: string };
        if (!controller.signal.aborted && data.projectRoot && !data.error) {
          setRefreshedWorktree({ forCwd: cwd, projectRoot: data.projectRoot, currentWorktreePath: data.currentWorktreePath ?? null, isTopLevel: data.isTopLevel, worktrees: data.worktrees ?? [] });
        }
      })
      .catch(() => { /* Keep the last known list on a refresh failure. */ });
    return () => controller.abort();
  }, [branchMenuOpen, cwd, propCoversCwd]);
  const candidateWorktree = refreshedWorktree?.forCwd === cwd ? refreshedWorktree : worktreeInfo;
  const activeWorktree = coversCwd(candidateWorktree) ? candidateWorktree : null;

  // Two non-modal pickers, each with its own trigger: opened from the keyboard, focus goes to the
  // current row (or the first); Escape closes the open one and puts focus back on its trigger,
  // unless a field inside took the Escape first (the branch name cancels its edit).
  const projectTriggerRef = useRef<HTMLButtonElement>(null);
  const branchTriggerRef = useRef<HTMLButtonElement>(null);
  const projectMenuRef = useRef<HTMLDivElement>(null);
  const branchMenuRef = useRef<HTMLDivElement>(null);
  const [menuMaxHeight, setMenuMaxHeight] = useState<number>();
  useLayoutEffect(() => {
    const menu = (menuOpen ? projectMenuRef : branchMenuRef).current;
    if (menu) return subscribeMenuMaxHeight(menu, setMenuMaxHeight, placement);
  }, [menuOpen, branchMenuOpen, placement]);
  const focusMenuOnOpenRef = useRef(false);
  const focusNewWorktreeRef = useRef(false);
  const closeMenus = useCallback(() => {
    setMenuOpen(false);
    setBranchMenuOpen(false);
    setNewBranch(null);
    setMenuError(null);
    setConfirmRemove(null);
  }, []);
  const cancelNewBranch = () => {
    focusNewWorktreeRef.current = true;
    setNewBranch(null);
    setMenuError(null);
  };
  useEffect(() => {
    if (!menuOpen && !branchMenuOpen) return;
    if (focusMenuOnOpenRef.current) {
      focusMenuOnOpenRef.current = false;
      const menu = (menuOpen ? projectMenuRef : branchMenuRef).current;
      (menu?.querySelector<HTMLElement>("button[aria-current]:not(:disabled)") ?? menu?.querySelector<HTMLElement>("button:not(:disabled)"))?.focus();
    }
    const trigger = (menuOpen ? projectTriggerRef : branchTriggerRef).current;
    const onDocument = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setMenuOpen(false);
        setBranchMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeComposing(event) || isModalDialogOpen()) return;
      event.preventDefault();
      const focus = document.activeElement;
      closeMenus();
      if (!focus || focus === document.body || rootRef.current?.contains(focus)) trigger?.focus();
    };
    document.addEventListener("pointerdown", onDocument);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onDocument);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen, branchMenuOpen, closeMenus]);

  const worktrees = activeWorktree?.worktrees ?? [];
  // Exact draft cwd first; the server-resolved path only counts for the cwd it was looked up for.
  const currentWorktree = worktrees.find((w) => w.path === cwd)
    ?? (activeWorktree?.forCwd === cwd && activeWorktree.currentWorktreePath
      ? worktrees.find((w) => w.path === activeWorktree.currentWorktreePath)
      : undefined)
    ?? worktrees.find((w) => w.isMain);
  const currentBranch = currentWorktree ? (currentWorktree.branch ?? getFileName(currentWorktree.path)) : null;
  const displayProject = activeWorktree?.projectRoot ?? cwd;
  const projectLabel = projectNameByRoot?.get(displayProject) ?? getFileName(displayProject);
  // Inside a repo subdirectory the draft keeps its folder: nothing to switch, create or remove.
  const subdirectory = activeWorktree?.forCwd === cwd && activeWorktree.isTopLevel === false;
  const mainWorktree = worktrees.find((w) => w.isMain);
  const linkedWorktrees = worktrees.filter((w) => !w.isMain);
  const mainBranch = mainWorktree?.branch ?? t("sidebar.main");
  const menuPosition: CSSProperties = {
    maxHeight: menuMaxHeight,
    ...(placement === "above" ? { bottom: "calc(100% + 6px)", right: 0 } : { top: "calc(100% + 4px)", left: 0 }),
  };
  const runMenuAction = async (action: () => Promise<void>) => {
    setBusy(true);
    setMenuError(null);
    try { await action(); }
    catch (cause) { setMenuError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  const mutateWorktree = (method: "POST" | "DELETE", cwd: string, params: { branch: string } | { path: string; force: boolean }) => fetch("/api/worktrees", {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cwd, ...params }),
  });
  const createWorktree = () => {
    const branch = newBranch?.trim();
    if (!branch || busy || !activeWorktree) return;
    void runMenuAction(async () => {
      const response = await mutateWorktree("POST", activeWorktree.projectRoot, { branch });
      const data = await response.json().catch(() => ({})) as { path?: string; error?: string };
      if (!response.ok || !data.path) throw new Error(data.error ?? `HTTP ${response.status}`);
      await onChange(data.path);
      onWorktreesChanged?.();
      closeMenus();
    });
  };
  // Removes the checkout directory only (docs/worktrees.md); git refuses a dirty one until forced.
  const removeWorktree = (path: string, force: boolean) => {
    if (busy || !activeWorktree) return;
    void runMenuAction(async () => {
      const response = await mutateWorktree("DELETE", activeWorktree.projectRoot, { path, force });
      const data = await response.json().catch(() => ({})) as { error?: string; dirty?: boolean };
      if (!response.ok) {
        if (data.dirty && !force) { setConfirmRemove({ path, dirty: true }); return; }
        throw new Error(data.error ?? `HTTP ${response.status}`);
      }
      setConfirmRemove(null);
      const nextCwd = path === currentWorktree?.path ? activeWorktree.projectRoot : cwd;
      setRefreshedWorktree({ ...activeWorktree, forCwd: nextCwd, worktrees: worktrees.filter((wt) => wt.path !== path) });
      if (nextCwd !== cwd) await onChange(nextCwd);
      onWorktreesChanged?.();
    });
  };
  const choose = (path: string) => {
    if (path === cwd) return closeMenus();
    // Refused folders leave the menu open for another choice.
    void runMenuAction(async () => { await onChange(path); closeMenus(); });
  };
  const chevron = (
    <svg className="new-session-pick-chevron" width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
      <polyline points="2 3.5 5 6.5 8 3.5" />
    </svg>
  );

  return (
    <div ref={rootRef} className={`new-session-picks${placement === "above" ? "" : " is-below"}`}>
      <div className="new-session-pick-slot">
        <button
          type="button"
          className="new-session-pick"
          title={displayProject}
          aria-label={`${t("chat.changeWorkingDirectory")}: ${displayProject}`}
          aria-haspopup="dialog"
          aria-expanded={menuOpen}
          ref={projectTriggerRef}
          onClick={(event) => {
            focusMenuOnOpenRef.current = !menuOpen && event.detail === 0; // opened from the keyboard
            setMenuOpen((open) => !open);
            setBranchMenuOpen(false);
            setMenuError(null);
          }}
        >
          <span className="new-session-pick-label">{projectLabel}</span>
          {chevron}
        </button>
        {menuOpen && (
          <div
            role="dialog"
            aria-label={t("chat.changeWorkingDirectory")}
            ref={projectMenuRef}
            className="menu-surface new-session-pick-menu"
            style={menuPosition}
          >
            <div className="new-session-pick-list">
              {projectPaths.map((path) => {
                const isSelected = path === cwd || Boolean(activeWorktree?.projectRoot && path === activeWorktree.projectRoot);
                return (
                  <button
                    key={path}
                    type="button"
                    className="menu-surface-item"
                    aria-current={isSelected || undefined}
                    disabled={busy}
                    onClick={() => choose(path)}
                    title={path}
                  >
                    <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {projectNameByRoot?.get(path) ?? getFileName(path)}
                    </span>
                    <MenuCheck checked={isSelected} />
                  </button>
                );
              })}
            </div>
            <div role="separator" className="menu-surface-divider" />
            <button
              type="button"
              className="menu-surface-item"
              onClick={() => {
                setMenuOpen(false);
                setPickerOpen(true);
                setError(null);
              }}
            >
              {t("chat.openFolder")}
            </button>
            {menuError && <div className="new-session-pick-error" role="alert">{menuError}</div>}
          </div>
        )}
      </div>
      {currentBranch && !subdirectory && (
        <div className="new-session-pick-slot">
          <button
            type="button"
            className="new-session-pick is-secondary"
            title={currentWorktree?.path}
            aria-label={`${t("sidebar.switchWorktree")}: ${currentBranch}`}
            aria-haspopup="dialog"
            aria-expanded={branchMenuOpen}
            ref={branchTriggerRef}
            onClick={(event) => {
              focusMenuOnOpenRef.current = !branchMenuOpen && event.detail === 0; // opened from the keyboard
              setBranchMenuOpen((open) => !open);
              setMenuOpen(false);
              setNewBranch(null);
              setMenuError(null);
              setConfirmRemove(null);
            }}
          >
            <Icon size={12}>
              <path d="M6 3v12" /><rect x="15" y="3" width="6" height="6" /><rect x="3" y="15" width="6" height="6" /><path d="M18 9v9H9" />
            </Icon>
            <span className="new-session-pick-label">{currentBranch}</span>
            {chevron}
          </button>
          {branchMenuOpen && worktrees.length > 0 && (
            <div
              role="dialog"
              aria-label={t("sidebar.switchWorktree")}
              ref={branchMenuRef}
              className="menu-surface new-session-pick-menu"
              style={menuPosition}
            >
              {/* One flat list of checkouts by branch. Every row ends in the same slot: the check, or the
                  remove action over it on hover (always on touch, except the current row). */}
              <div className="new-session-pick-list">
                {[...(mainWorktree ? [mainWorktree] : []), ...linkedWorktrees].map((wt) => {
                  const isCurrent = wt.path === currentWorktree?.path;
                  if (confirmRemove?.path === wt.path) {
                    const { dirty } = confirmRemove;
                    return (
                      <div key={wt.path} role="alertdialog" aria-label={t("sidebar.removeWorktreeTitle", { path: wt.path })} className="wt-confirm-row">
                        <span>{t(dirty ? "sidebar.forceRemoveCheckout" : "sidebar.removeCheckoutConfirm")}</span>
                        <div className="project-confirm-actions">
                          <button type="button" autoFocus onClick={() => setConfirmRemove(null)}>{t("sidebar.cancel")}</button>
                          <button type="button" className="is-danger" disabled={busy} onClick={() => removeWorktree(wt.path, dirty)}>{t(dirty ? "sidebar.force" : "i18n.remove")}</button>
                        </div>
                      </div>
                    );
                  }
                  return (
                    <div key={wt.path} className="menu-surface-row">
                      <button
                        type="button"
                        className="menu-surface-item"
                        aria-current={isCurrent || undefined}
                        disabled={busy}
                        onClick={() => choose(wt.path)}
                        title={wt.path}
                        style={{ flex: 1 }}
                      >
                        <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {wt.branch ?? getFileName(wt.path)}
                        </span>
                      </button>
                      <span className="menu-check-slot">
                        <MenuCheck checked={isCurrent} />
                        {/* The main checkout cannot be removed. */}
                        {!wt.isMain && (
                          <button
                            type="button"
                            className="menu-surface-row-action is-danger"
                            disabled={busy}
                            onClick={() => setConfirmRemove({ path: wt.path, dirty: false })}
                            title={t("sidebar.removeWorktreeTitle", { path: wt.path })}
                            aria-label={t("sidebar.removeWorktreeTitle", { path: wt.path })}
                          >
                            <Icon size={13}>
                              <polyline points="3 6 5 6 21 6" />
                              <path d="M19 6l-1 16H6L5 6" />
                              <path d="M10 11v6M14 11v6" />
                              <path d="M9 6V3h6v3" />
                            </Icon>
                          </button>
                        )}
                      </span>
                    </div>
                  );
                })}
              </div>
              <div role="separator" className="menu-surface-divider" />
              {newBranch === null ? (
                <button
                  type="button"
                  className="menu-surface-item"
                  title={t("sidebar.createWorktreeTitle")}
                  // Back from a cancelled branch name (Escape, Cancel): focus returns here, not to the page.
                  ref={(button) => { if (button && focusNewWorktreeRef.current) { focusNewWorktreeRef.current = false; button.focus(); } }}
                  onClick={() => { setNewBranch(""); setConfirmRemove(null); }}
                >
                  {t("sidebar.newWorktree")}
                </button>
              ) : (
                <div style={{ padding: "2px 4px" }}>
                  <label className="sidebar-search-field">
                    <input
                      autoFocus
                      disabled={busy}
                      value={newBranch}
                      onChange={(event) => { setNewBranch(event.target.value); setMenuError(null); }}
                      onKeyDown={(event) => {
                        if (isImeComposing(event)) return;
                        if (event.key === "Enter") { event.preventDefault(); createWorktree(); }
                        if (event.key === "Escape") { event.preventDefault(); cancelNewBranch(); }
                      }}
                      placeholder={t("sidebar.branchName")}
                      aria-label={t("sidebar.branchName")}
                    />
                  </label>
                  <div className="project-confirm-actions" style={{ marginTop: 4 }}>
                    {/* A new branch starts from the main checkout's HEAD (docs/worktrees.md). */}
                    <span className="new-session-pick-meta" style={{ marginRight: "auto" }}>{t("chat.worktreeBase", { branch: mainBranch })}</span>
                    <button type="button" disabled={busy} onClick={cancelNewBranch}>{t("sidebar.cancel")}</button>
                    <button type="button" onClick={createWorktree} disabled={busy || !newBranch.trim()}>
                      {busy ? t("sidebar.creating") : t("sidebar.create")}
                    </button>
                  </div>
                </div>
              )}
              {menuError && <div className="new-session-pick-error" role="alert">{menuError}</div>}
            </div>
          )}
        </div>
      )}
      {pickerOpen && (
        <DirectoryPicker
          initialPath={cwd}
          busy={busy}
          error={error}
          onCancel={() => { setPickerOpen(false); setError(null); }}
          onSelect={(path) => {
            setBusy(true);
            setError(null);
            void onChange(path, true).then(
              () => setPickerOpen(false),
              (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
            ).finally(() => setBusy(false));
          }}
        />
      )}
    </div>
  );
}

function hasFinalAssistantAnswer(message: AgentMessage): boolean {
  if (message.role !== "assistant") return false;
  return hasTrailingFinalAnswer(message as AssistantMessage);
}

/** Only rule out compaction when the reply's own usage leaves ample room in the same model's window. */
export function endedWithContextRoom(message: AssistantMessage, contextWindow: number | undefined, activeModel: SessionContext["model"]): boolean {
  if (!contextWindow || contextWindow <= 0) return false;
  if (activeModel && ((message.model && message.model !== activeModel.modelId)
    || (message.provider && message.provider !== activeModel.provider))) return false;
  const usedTokens = assistantUsageTokens(message);
  return usedTokens !== null && contextWindow - usedTokens > Math.max(8_192, contextWindow * 0.2);
}

function isBashStatus(message: AgentMessage | undefined): boolean {
  return message?.role === "custom" && message.customType === BASH_STATUS_TYPE;
}

function findFinalAssistantIndex(messages: AgentMessage[], userIdx: number, endIdx: number): number {
  for (let candidateIdx = endIdx - 1; candidateIdx > userIdx; candidateIdx--) {
    // Work continued after this report; an earlier reply cannot end the later tool steps.
    if (isInRunSubagentNotification(messages[candidateIdx]) || isWaitingReply(messages, candidateIdx)) break;
    if (hasFinalAssistantAnswer(messages[candidateIdx])) return candidateIdx;
  }
  for (let candidateIdx = endIdx - 1; candidateIdx > userIdx; candidateIdx--) {
    if (messages[candidateIdx]?.role === "assistant") return candidateIdx;
  }
  return -1;
}

export function retryPromptId(messages: AgentMessage[], entryIds: string[], boundary: number) {
  const last = messages.at(-1);
  if (last?.role !== "assistant" || !getAssistantErrorMessage(last) || isAbortedAssistantError(last)) return;
  if (messages[boundary]?.role !== "user" || !entryIds[boundary]) return;
  // Check the whole turn, not just the error row: retrying could repeat a tool's side effects.
  for (let i = boundary + 1; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === "user" || message.role === "toolResult" || message.role === "bashExecution"
      || (message.role === "assistant" && message.content?.some((block) => block.type === "toolCall"))) return;
  }
  return entryIds[boundary];
}

function getUserInputText(message: AgentMessage): string | null {
  if (message.role !== "user") return null;
  const raw = typeof message.content === "string"
    ? message.content.trim()
    : message.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n")
      .trim();
  if (!raw) return null;
  return skillExpansionToCommand(raw) ?? raw;
}

function lastStreamingBlock(message: AssistantMessage | null | undefined): AssistantContentBlock | undefined {
  return message?.content.at(-1);
}

function isLiveProcessActivity(
  isLiveTail: boolean,
  isStreaming: boolean,
  streamingMessage: AssistantMessage | null,
  phase: AgentPhase,
  hasAnswer = false,
  isCompacting = false,
): boolean {
  if (!isLiveTail) return false;
  if (isCompacting) return true;
  if (phase?.kind === "running_tools") return true;
  const lastBlock = lastStreamingBlock(streamingMessage);
  if (isStreaming && (lastBlock?.type === "thinking" || lastBlock?.type === "toolCall")) {
    return true;
  }
  return !hasAnswer;
}

function imageStepLabel(name: string | null | undefined, args: unknown, t: Translate): string | null {
  if (!name) return null;
  const kind = imageToolDisplayKind(name, args);
  if (kind === "edit") return t("image.edit");
  if (kind === "generate") return t("image.generate");
  return null;
}

function liveProcessSummary(
  streamingMessage: AssistantMessage | null,
  phase: AgentPhase,
  toolResults: ReadonlyMap<string, ToolResultMessage>,
  t: Translate,
  isCompacting = false,
  persistedProcess?: AssistantMessage | null,
): string | null {
  if (isCompacting) return t("chat.compacting");
  if (phase?.kind === "running_tools") {
    const tool = phase.tools.at(-1);
    if (!tool?.name) return null;
    if (tool.name === AGY_TODO_TOOL) return t("chat.plan");
    if (tool.name === "agy_tool") {
      const matchesTool = (block: AssistantContentBlock) => block.type === "toolCall" && block.toolCallId === tool.id;
      const call = streamingMessage?.content.find(matchesTool) ?? persistedProcess?.content.find(matchesTool);
      const title = (call?.type === "toolCall" ? call.input?.title : undefined) ?? tool.label;
      const delegation = agyDelegationLabel(tool.name, title, toolResults.get(tool.id), t);
      if (delegation) return delegation;
      if (call?.type === "toolCall") {
        const label = toolPresentation(tool.name, call.input).label;
        if (label !== tool.name) return label;
      }
    }
    return imageStepLabel(tool.name, undefined, t) ?? tool.label ?? toolPresentation(tool.name).label;
  }
  const lastBlock = lastStreamingBlock(streamingMessage);
  if (lastBlock?.type === "thinking") return t("chat.thinking");
  if (lastBlock?.type === "toolCall") {
    if (lastBlock.toolName === AGY_TODO_TOOL) return t("chat.plan");
    return agyDelegationLabel(lastBlock.toolName, lastBlock.input?.title, toolResults.get(lastBlock.toolCallId), t)
      ?? imageStepLabel(lastBlock.toolName, lastBlock.input, t)
      ?? (lastBlock.toolName ? toolPresentation(lastBlock.toolName, lastBlock.input).label : null);
  }
  // The call moves to the transcript before its dispatch acknowledgement arrives.
  const lastPersistedBlock = !lastBlock ? lastStreamingBlock(persistedProcess) : undefined;
  return lastPersistedBlock?.type === "toolCall"
    ? agyDelegationLabel(lastPersistedBlock.toolName, lastPersistedBlock.input?.title, toolResults.get(lastPersistedBlock.toolCallId), t)
    : null;
}

type MessageSlot = {
  idx: number;
  options?: {
    keyPrefix?: string; messageOverride?: AgentMessage;
    isTurnEnd?: boolean; writtenFiles?: WrittenFile[]; createdRoutines?: CreatedRoutine[];
    turnDurationSeconds?: number; turnTiming?: string; isProcess?: boolean; steered?: boolean;
    answeredBy?: AssistantMessage[];
  };
};
type ChatGroup = MessageSlot | {
  kind: "process"; firstIdx: number; boundaryIdx: number; endIdx: number; finalAssistantIdx: number;
  processStartIdx: number; turnStartTime?: number; processDurationSeconds?: number;
  processMessages: MessageSlot[]; processToolCount: number; revealProcess: boolean; steered: boolean; isLiveTail: boolean;
  plan?: AgyTodoPlan;
  streamingOnly?: true;
};

function turnEndIndex(messages: readonly AgentMessage[], boundaries: ReadonlyMap<number, unknown>, start: number): number {
  let end = boundaries.has(start) ? start + 1 : start;
  while (end < messages.length && !boundaries.has(end)) end++;
  return end;
}

function assistantMessages(messages: readonly AgentMessage[], start: number, end?: number): AssistantMessage[] {
  return messages.slice(start, end).filter((message): message is AssistantMessage => message.role === "assistant");
}

export function buildChatGroups({ messages, groupBoundaries, entryIds, completedAssistantParts, locateEntryId,
  live, hasStreamingProcess, searchEntryId, searchBlock, writtenFilesByAssistantIndex,
  routinesByAssistantIndex, persistedToolResultsMap }: {
  messages: AgentMessage[];
  groupBoundaries: ReturnType<typeof getMessageGroupBoundaries>;
  entryIds: string[];
  completedAssistantParts: (ReturnType<typeof partitionAssistantMessage> | null)[];
  locateEntryId: string | null;
  live: boolean;
  hasStreamingProcess: boolean;
  searchEntryId?: string;
  searchBlock?: AssistantContentBlock;
  writtenFilesByAssistantIndex: ReadonlyMap<number, WrittenFile[]>;
  routinesByAssistantIndex: ReadonlyMap<number, CreatedRoutine[]>;
  persistedToolResultsMap: ReadonlyMap<string, ToolResultMessage>;
}) {
  let lastBoundaryIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (groupBoundaries.has(i)) { lastBoundaryIdx = i; break; }
  }

  const groups: ChatGroup[] = [];
  let lastAnswerIdx = -1;
  let outlineTargetIndex = -1;
  const markOutlineTarget = (slotEntryIds: Array<string | undefined>) => {
    outlineTargetIndex = nextOutlineTargetIndex(
      outlineTargetIndex,
      groups.length,
      slotEntryIds,
      locateEntryId,
    );
  };
  for (let idx = 0; idx < messages.length;) {
    const boundary = groupBoundaries.get(idx);
    const hasBoundary = boundary !== undefined;
    const hasAnchor = boundary?.anchor === true;
    const boundaryIdx = hasBoundary ? idx : -1;
    const notificationStartsProcess = boundaryIdx >= 0 && isSubagentNotificationMessage(messages[boundaryIdx]);
    const endIdx = turnEndIndex(messages, groupBoundaries, idx);
    const firstIdx = hasBoundary ? boundaryIdx : idx;
    const processStartIdx = notificationStartsProcess ? boundaryIdx : boundaryIdx + 1;

    const finalAssistantIdx = findFinalAssistantIndex(messages, boundaryIdx, endIdx);
    const isLiveTail = live && endIdx === messages.length && boundaryIdx === lastBoundaryIdx;

    if (finalAssistantIdx === -1 && !notificationStartsProcess) {
      for (let renderIdx = firstIdx; renderIdx < endIdx; renderIdx++) {
        if (isHiddenCustomMessage(messages[renderIdx])) continue;
        markOutlineTarget([entryIds[renderIdx]]);
        groups.push({ idx: renderIdx });
      }
      if (isLiveTail && hasStreamingProcess) {
        groups.push({ kind: "process", firstIdx, boundaryIdx, endIdx, finalAssistantIdx, processStartIdx,
          turnStartTime: boundary?.startedAt, processMessages: [], processToolCount: 0,
          revealProcess: false, steered: false, isLiveTail: true, streamingOnly: true });
      }
      idx = endIdx;
      continue;
    }

    if (hasAnchor) {
      markOutlineTarget([entryIds[boundaryIdx]]);
      groups.push({ idx: boundaryIdx });
    }

    const finalParts = completedAssistantParts[finalAssistantIdx];
    const finalAnswerMessage = finalParts?.answerMessage ?? null;
    const processEndIdx = finalAssistantIdx >= 0 ? finalAssistantIdx : endIdx - 1;

    const processMessages: MessageSlot[] = [];
    let plan: AgyTodoPlan | undefined;
    let lastPlan: { at: number; idx: number; message: AssistantMessage } | undefined;
    const processEntryIds: string[] = [];
    const promotedAnswers: { idx: number; message: AssistantMessage }[] = [];
    let processToolCount = 0;
    let revealProcess = false;
    let processStartTime: number | undefined;
    let processEndTime: number | undefined;

    for (let processIdx = processStartIdx; processIdx < endIdx; processIdx++) {
      const processMessage = messages[processIdx];
      // In-run reports belong to Steps even before the next assistant is saved.
      if (processIdx > processEndIdx && !isInRunSubagentNotification(processMessage)) continue;
      if (typeof processMessage.timestamp === "number" && Number.isFinite(processMessage.timestamp)) {
        processStartTime = processStartTime === undefined ? processMessage.timestamp : Math.min(processStartTime, processMessage.timestamp);
        processEndTime = processEndTime === undefined ? processMessage.timestamp : Math.max(processEndTime, processMessage.timestamp);
      }
      if (processMessage.role === "assistant" && typeof processMessage.completedAt === "number" && Number.isFinite(processMessage.completedAt)) {
        processEndTime = processEndTime === undefined ? processMessage.completedAt : Math.max(processEndTime, processMessage.completedAt);
      }
      if (processMessage.role === "custom") {
        // Not counted either: a turn whose only extra is a hidden message has no process details.
        if (isHiddenCustomMessage(processMessage)) continue;
        revealProcess ||= Boolean(locateEntryId && locateEntryId === entryIds[processIdx]);
        if (entryIds[processIdx]) processEntryIds.push(entryIds[processIdx]);
        processMessages.push({ idx: processIdx, options: { keyPrefix: "process", isProcess: true } });
        continue;
      }
      if (processMessage.role === "bashExecution") {
        // Shell cards between an extension anchor and its answer must not disappear into the fold.
        markOutlineTarget([entryIds[processIdx]]);
        groups.push({ idx: processIdx });
        continue;
      }
      if (processMessage.role !== "assistant") continue;
      const parts = completedAssistantParts[processIdx];
      if (processIdx !== finalAssistantIdx && parts?.answerMessage) {
        promotedAnswers.push({ idx: processIdx, message: parts.answerMessage });
      }
      const message = parts?.processMessage
        ?? (processMessage.stopReason === "length" && !parts?.answerMessage ? processMessage : null);
      if (!message) continue;
      const blocks = getDisplayableAssistantBlocks(message);
      const hasError = Boolean(getAssistantErrorMessage(message));
      if (blocks.length === 0 && !hasError && message.stopReason !== "length") continue;
      processToolCount += countToolCallBlocks(blocks);
      revealProcess ||= Boolean(
        locateEntryId
        && entryIds[processIdx] === locateEntryId
        && (!searchBlock || searchEntryId !== locateEntryId || blocks.includes(searchBlock)),
      );
      if (entryIds[processIdx]) processEntryIds.push(entryIds[processIdx]);
      const split = splitAgyTodo(message, persistedToolResultsMap);
      if (split.plan) {
        plan = split.plan;
        lastPlan = { at: processMessages.length, idx: processIdx, message };
      }
      if (split.timeline) {
        processMessages.push({ idx: processIdx, options: { keyPrefix: "process", messageOverride: split.timeline, isProcess: true } });
      }
    }
    // A live plan is pinned atop Steps; a settled turn shows its last update as one Plan row in place.
    if (lastPlan && !isLiveTail) {
      const timeline = splitAgyTodo(lastPlan.message, persistedToolResultsMap, true).timeline!;
      processMessages.splice(lastPlan.at, processMessages[lastPlan.at]?.idx === lastPlan.idx ? 1 : 0,
        { idx: lastPlan.idx, options: { keyPrefix: "process", messageOverride: timeline, isProcess: true } });
    }
    // A run cut by a steering message ends mid tool use with the steer as the next group;
    // it gets the same footer as a stopped turn instead of a bare header.
    const steered = !finalAnswerMessage && finalAssistantIdx >= 0 && !isLiveTail
      && (messages[finalAssistantIdx] as AssistantMessage).stopReason === "toolUse"
      && messages[endIdx]?.role === "user";
    // A turn a steer or a subagent report cut after its tool calls ends with their results.
    for (let resultIdx = processEndIdx + 1; resultIdx < endIdx; resultIdx++) {
      const result = messages[resultIdx];
      if (result.role === "toolResult" && typeof result.timestamp === "number" && Number.isFinite(result.timestamp)) {
        processEndTime = processEndTime === undefined ? result.timestamp : Math.max(processEndTime, result.timestamp);
      }
    }
    const turnStartTime = typeof boundary?.startedAt === "number" && Number.isFinite(boundary.startedAt)
      ? boundary.startedAt
      : processStartTime;
    const processDurationSeconds = elapsedProcessSeconds(turnStartTime ?? processStartTime, processEndTime);
    if (processMessages.length || plan || (isLiveTail && hasStreamingProcess)) {
      markOutlineTarget(processEntryIds);
      groups.push({ kind: "process", firstIdx, boundaryIdx, endIdx, finalAssistantIdx, processStartIdx,
        turnStartTime, processDurationSeconds, processMessages, processToolCount, revealProcess, steered, isLiveTail,
        plan: isLiveTail ? plan : undefined });
    }
    for (let imageIdx = firstIdx; imageIdx <= processEndIdx; imageIdx++) {
      const imageMessage = messages[imageIdx];
      if (imageMessage.role !== "toolResult" || imageMessage.isError || !getImageGenerationResult(imageMessage.details)) continue;
      markOutlineTarget([entryIds[imageIdx]]);
      groups.push({ idx: imageIdx });
    }

    for (const promoted of promotedAnswers) {
      markOutlineTarget([entryIds[promoted.idx]]);
      groups.push({ idx: promoted.idx, options: {
        keyPrefix: "promoted",
        messageOverride: promoted.message,
      } });
    }
    const turnReplies = finalAnswerMessage || steered ? assistantMessages(messages, processStartIdx, processEndIdx + 1) : [];
    const turnTiming = formatModelTiming(turnModelTiming(turnReplies))?.text;
    if (finalAnswerMessage) {
      if (endIdx === messages.length) lastAnswerIdx = finalAssistantIdx;
      markOutlineTarget([entryIds[finalAssistantIdx]]);
      groups.push({ idx: finalAssistantIdx, options: {
        isTurnEnd: true,
        messageOverride: finalAnswerMessage,
        writtenFiles: writtenFilesByAssistantIndex.get(finalAssistantIdx),
        createdRoutines: routinesByAssistantIndex.get(finalAssistantIdx),
        turnDurationSeconds: elapsedProcessSeconds(
          turnStartTime ?? processStartTime,
          (messages[finalAssistantIdx] as AssistantMessage).completedAt ?? messages[finalAssistantIdx].timestamp,
        ),
        turnTiming,
        answeredBy: answeringModels(turnReplies),
      } });
    }
    if (steered) {
      const steeredMessage = messages[finalAssistantIdx] as AssistantMessage;
      groups.push({ idx: finalAssistantIdx, options: {
        keyPrefix: "steered",
        isTurnEnd: true,
        steered: true,
        messageOverride: { ...steeredMessage, content: [] },
        turnDurationSeconds: processDurationSeconds,
        turnTiming,
        answeredBy: answeringModels(turnReplies),
      } });
    }
    if (finalAssistantIdx >= 0) {
      for (let renderIdx = finalAssistantIdx + 1; renderIdx < endIdx; renderIdx++) {
        const message = messages[renderIdx];
        if (isHiddenCustomMessage(message) || isInRunSubagentNotification(message)) continue;
        markOutlineTarget([entryIds[renderIdx]]);
        groups.push({ idx: renderIdx });
      }
    }
    idx = endIdx;
  }
  return { groups, lastBoundaryIdx, lastAnswerIdx, outlineTargetIndex };
}

export { liveProcessSummary, latchedLiveProcessSummary };

function latchedLiveProcessSummary(
  confirmed: string | null,
  active: boolean,
  latched: { current: string | null },
  fallback: string,
  override: string | null = null,
): string | null {
  if (!active) {
    latched.current = null;
    return null;
  }
  // Compaction temporarily masks the last step; don't latch it into the next request.
  if (override) return override;
  if (confirmed) latched.current = confirmed;
  return latched.current ?? fallback;
}

function elapsedProcessSeconds(start?: number, end?: number): number | undefined {
  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    end <= start
  ) {
    return undefined;
  }
  return Math.max(1, Math.round((end - start) / 1000));
}

/** What a settled turn did; its duration lives in the answer footer. Empty when no step fits a category. */
function formatTurnActivity(
  fileCount: number,
  activity: TurnActivity | undefined,
  t: Translate,
  /** Appended for turns without a footer, which would otherwise show no duration. */
  turnSeconds?: number,
): string {
  const count = (value: number | undefined, one: MessageKey, many: MessageKey) =>
    value ? t(value === 1 ? one : many, { count: value }) : null;
  const ran = [
    count(activity?.commands, "chat.activity.command", "chat.activity.commands"),
    count(activity?.scripts, "chat.activity.script", "chat.activity.scripts"),
  ].filter(Boolean).join(t("chat.activity.listSeparator"));
  const label = [
    count(fileCount, "chat.activity.changedFile", "chat.activity.changedFiles"),
    activity?.explored ? t("chat.activity.explored") : null,
    ran ? t("chat.activity.ran", { items: ran }) : null,
    activity?.researched ? t("chat.activity.researched") : null,
    count(activity?.subagents, "chat.activity.usedSubagent", "chat.activity.usedSubagents"),
    count(activity?.images, "chat.activity.generatedImage", "chat.activity.generatedImages"),
    count(activity?.tools, "chat.activity.usedTool", "chat.activity.usedTools"),
  ].filter(Boolean).join(" · ");
  if (label) return turnSeconds ? `${label} · ${formatDuration(turnSeconds, t)}` : label;
  if (!activity?.thought) return "";
  // A turn that only reasoned reads as one timed thought, like the thinking row it expands to.
  const thoughtSeconds = activity.thoughtSeconds || turnSeconds;
  return thoughtSeconds
    ? t("chat.activity.thoughtFor", { duration: formatDuration(thoughtSeconds, t) })
    : t("chat.activity.thought");
}

function ProcessLiveDuration({ startTime, t }: { startTime: number; t: Translate }) {
  const [elapsed, setElapsed] = useState(() => Math.max(0, Math.round((Date.now() - startTime) / 1000)));
  useEffect(() => {
    const id = setInterval(() => {
      setElapsed(Math.max(0, Math.round((Date.now() - startTime) / 1000)));
    }, 500);
    return () => clearInterval(id);
  }, [startTime]);

  return (
    <span style={{ fontSize: 11, color: "var(--text-muted)", fontVariantNumeric: "tabular-nums", flexShrink: 0 }}>
      {formatDuration(elapsed, t)}
    </span>
  );
}

const EMPTY_STRINGS: string[] = [];
const NOOP = () => {};

interface TurnAnchorProps {
  content: React.RefObject<HTMLDivElement | null>;
  following: React.RefObject<boolean>;
  scrollToMessage: (element: HTMLElement, offset?: number) => void;
  boundary: number;
  answer: number;
  streaming: boolean;
}

const turnRow = (idx: number) => `:scope > [data-slot-index="msg-${idx}"]`;
const openSteps = "[data-tail-process] .process-details-list";

// Layout effects run after React removes the streaming row and folds the steps.
class TurnScrollAnchor extends Component<TurnAnchorProps> {
  getSnapshotBeforeUpdate(prev: TurnAnchorProps) {
    const { content, following, streaming, answer } = this.props;
    if (following.current || answer < 0 || (prev.answer === answer && !(prev.streaming && !streaming))) return null;
    const root = content.current;
    const container = root?.closest<HTMLElement>(".chat-scroll-fade");
    if (!root || !container) return null;
    const prompt = root.querySelector(turnRow(prev.boundary));
    if (prompt && prompt.getBoundingClientRect().bottom > container.getBoundingClientRect().top) return null;
    const reply = root.querySelector(prev.streaming ? ':scope > [data-message-role="assistant"]' : turnRow(prev.answer));
    return captureAnswerAnchor(container, reply, root.querySelector(openSteps));
  }

  componentDidUpdate(_: TurnAnchorProps, _state: unknown, anchor: ReturnType<typeof captureAnswerAnchor>) {
    const { content, answer, boundary, scrollToMessage } = this.props;
    const root = content.current;
    if (!anchor || !root) return;
    const reply = root.querySelector<HTMLElement>(turnRow(answer));
    if (!reply) return;
    if (anchor.fromEnd) {
      const blocks = reply.querySelectorAll<HTMLElement>("[data-message-text]");
      const block = blocks[blocks.length - anchor.fromEnd];
      if (block) scrollToMessage(block, anchor.offset);
    } else if (!root.querySelector(openSteps)) {
      scrollToMessage(root.querySelector<HTMLElement>(turnRow(boundary)) ?? reply);
    }
  }

  render() { return null; }
}

function ProcessDetailsGroup({
  messageCount,
  toolCallCount,
  durationSeconds,
  startTime,
  defaultExpanded = false,
  reveal = false,
  isMobile = false,
  activeStepSummary = null,
  isStreaming = false,
  activityLabel = null,
  plan,
  isCompacting = false,
  children,
  t,
}: {
  messageCount: number;
  toolCallCount: number;
  /** Only for turns without a final answer; answered turns show it in the footer. */
  durationSeconds?: number;
  activityLabel?: string | null;
  plan?: AgyTodoPlan;
  isCompacting?: boolean;
  startTime?: number;
  defaultExpanded?: boolean;
  reveal?: boolean;
  isMobile?: boolean;
  activeStepSummary?: string | null;
  isStreaming?: boolean;
  children: ReactNode;
  t: Translate;
}) {
  const [manualExpansion, setManualExpansion] = useState<boolean | null>(null);
  const scrollBoxRef = useRef<HTMLDivElement>(null);
  const userScrolledUpRef = useRef(false);
  const isPanelOpen = (manualExpansion ?? defaultExpanded) || reveal;
  const step = plan?.current;
  // Same count as the settled Plan row; the checklist may scroll away, so the header keeps it open or not.
  const planLabel = isStreaming && !isCompacting && plan
    ? step ? `${plan.completed}/${plan.steps.length} · ${step.content}` : t("chat.planEmpty")
    : null;
  // A step is a tool call; thinking and notes are shown but not counted.
  const stepsUnit = t(toolCallCount === 1 ? "chat.step" : "chat.steps");
  const formattedDuration = durationSeconds !== undefined && durationSeconds > 0 ? formatDuration(durationSeconds, t) : null;
  const stepsLabel = activityLabel || (formattedDuration
    ? (toolCallCount > 0
      ? t("chat.workedForSteps", { duration: formattedDuration, count: toolCallCount, steps: stepsUnit })
      : t("chat.workedFor", { duration: formattedDuration }))
    : (toolCallCount > 0 ? `${toolCallCount} ${stepsUnit}` : t("chat.processDetails")));

  // Follow the live timeline unless the user is reading; a growing plan at the top shifts it too.
  useLayoutEffect(() => {
    if (!isPanelOpen) {
      userScrolledUpRef.current = false;
      return;
    }
    const box = scrollBoxRef.current;
    if (!box || userScrolledUpRef.current) return;
    if (box.scrollHeight <= box.clientHeight + 1) return;
    box.scrollTop = box.scrollHeight;
  }, [isPanelOpen, messageCount, toolCallCount, plan?.steps.length]);

  const handleBoxScroll = () => {
    const box = scrollBoxRef.current;
    if (!box) return;
    const isNearBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 20;
    userScrolledUpRef.current = !isNearBottom;
  };

  return (
    <div style={{ marginBottom: isPanelOpen ? 8 : 2 }}>
      <button
        type="button"
        aria-expanded={isPanelOpen}
        onClick={() => {
          userScrolledUpRef.current = true;
          setManualExpansion(!isPanelOpen);
        }}
        className="process-details-summary"
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 5,
          maxWidth: "100%",
          minHeight: 24,
          padding: "2px 0",
          border: "none",
          background: "none",
          cursor: "pointer",
          fontSize: 11,
          fontFamily: "var(--font-ui)",
          fontWeight: 400,
          textAlign: "left",
        }}
        title={isPanelOpen ? t("chat.collapseProcess") : t("chat.expandProcess")}
      >
        {isStreaming ? (
          <>
            <LivePulseBeacon size={12} />
            {startTime && <ProcessLiveDuration startTime={startTime} t={t} />}
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                minWidth: 0,
                fontSize: 11,
                color: "var(--text-muted)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {startTime && <span style={{ color: "var(--text-dim)" }}>·</span>}
              <span title={planLabel ?? undefined} style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", lineHeight: 1.35 }}>
                {planLabel || activeStepSummary || t("chat.thinking")}
              </span>
            </span>
          </>
        ) : (
          <span
            data-summary-label=""
            title={activityLabel ?? undefined}
            style={{
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              fontWeight: 400,
              color: "inherit",
              lineHeight: 1.35,
              transition: "color var(--motion-fast)",
            }}
          >
            {stepsLabel}
          </span>
        )}
        <svg
          width="10"
          height="10"
          viewBox="0 0 10 10"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinecap="square"
          strokeLinejoin="miter"
          className="transition-transform ease-out motion-reduce:transition-none"
          style={{
            flexShrink: 0,
            display: "block",
            transform: isPanelOpen ? "rotate(90deg)" : "none",
          }}
          aria-hidden="true"
        >
          <polyline points="3.5 2 6.5 5 3.5 8" />
        </svg>
      </button>
      {isPanelOpen && (
        <div
          ref={scrollBoxRef}
          onScroll={handleBoxScroll}
          className="process-details-list scroll-fade-block"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 1,
            // Bleed gutter so step hover fills can extend past the content column without being clipped.
            margin: "0 -8px",
            padding: "2px 8px 4px",
            maxHeight: isMobile ? 220 : 280,
            overflowY: "auto",
            overflowX: "hidden",
            overscrollBehavior: "contain",
            overflowAnchor: "none",
          }}
        >
          {plan && <AgyTodoChecklist plan={plan} />}
          {children}
        </div>
      )}
    </div>
  );
}

export const pickedFileItems = (files: File[]): DroppedItem[] => files.map((file) => ({ kind: "file", file }));

export async function uploadChatDrop(items: DroppedItem[], {
  uploadTargetRef, ownChatInputRef, onFilesChanged, addNotice, t, upload = uploadFiles,
}: {
  uploadTargetRef: { current: { cwd?: string | null; draftKey?: string | null } };
  ownChatInputRef: { current: Pick<ChatInputHandle, "addImages" | "insertText"> | null };
  onFilesChanged?: () => void;
  addNotice: (notice: Omit<NoticeItem, "id">) => void;
  t: Translate;
  upload?: typeof uploadFiles;
}) {
  const { cwd, draftKey } = uploadTargetRef.current;
  const isCurrent = () => uploadTargetRef.current.cwd === cwd && uploadTargetRef.current.draftKey === draftKey;
  try {
    const { images, files, failedFolders } = await splitDroppedItems(items);
    if (images.length && isCurrent()) ownChatInputRef.current?.addImages(images);
    if (failedFolders.length) addNotice({ type: "error", message: t("files.folderReadFailed", { names: failedFolders.join(", ") }) });
    if (!files.length) {
      if (!failedFolders.length && items.some((item) => item.kind === "folder")) addNotice({ type: "warning", message: t("files.noUploadableFiles") });
      return;
    }
    if (!cwd) {
      addNotice({ type: "error", message: t("chat.dropNeedsCwd") });
      return;
    }
    const { status, data } = await upload(cwd, files, "skip");
    if (status !== 200 && status !== 207) throw new Error(data.error ?? `HTTP ${status}`);
    const uploaded = data.uploaded ?? [];
    const skipped = data.skipped ?? [];
    const mentions = dropMentionText(files, [...uploaded, ...skipped]);
    if (mentions && isCurrent()) {
      ownChatInputRef.current?.insertText(mentions);
    }
    if (uploaded.length > 0) {
      onFilesChanged?.();
      addNotice({ type: "success", message: t("chat.dropUploaded", { count: uploaded.length, dir: cwd }) });
    }
    if (skipped.length > 0) {
      addNotice({ type: "warning", message: t("chat.dropAlreadyExists", { names: skipped.join(", "), dir: cwd }) });
    }
    for (const failure of data.errors ?? []) {
      addNotice({ type: "error", message: t("chat.dropFailed", { message: `${failure.name}: ${failure.error}` }) });
    }
  } catch (uploadError) {
    addNotice({ type: "error", message: t("chat.dropFailed", { message: uploadError instanceof Error ? uploadError.message : String(uploadError) }) });
  }
}

export function getChatMountRange(totalCount: number, outlineTargetIndex: number, unmountedNewerCount: number, mountLimit: number) {
  const range = outlineTargetIndex >= 0 ? getOutlineMountedRange(totalCount, outlineTargetIndex)
    : getMountedRange(totalCount, unmountedNewerCount, mountLimit);
  return { ...range, totalCount };
}

export function beginLocate(owner: { current: AbortController | null }): AbortController {
  owner.current?.abort();
  return owner.current = new AbortController();
}

export function formatLocateError(error: unknown, t: Translate, otherBranch = false): string {
  if (error instanceof OutlineLocateError) {
    if (error.reason === "stalled") return t("chat.locateHistoryStalled");
    if (error.reason === "load_failed") return t("chat.locateLoadFailed");
    if (error.reason === "exhausted" && otherBranch) return t("chat.locateOtherBranch");
  }
  return t("chat.locateNotFound");
}

/** Whether this page has already put the caret in a composer on load (#1978). */
let composerFocusedOnPageLoad = false;

export function ChatWindow({ session, initialHistory, homeDir, searchTarget, onSearchTargetHandled, initialScrollPosition, onScrollPositionChange, sessionRunning, newSessionCwd, newSessionDraftKey, onDraftChange, onKeepTabOpen, onNewSessionCwdChange, onWorktreesChanged, projectPaths = EMPTY_STRINGS, projectNameByRoot, worktreeInfo = null, draftPersistenceWarning = false, onAgentEnd, onToolEnd, onFilesChanged, onAttentionNeeded, onSessionCreated, onSessionForked, modelsRefreshKey, chatInputRef, isFocusedPane = false, isVisiblePane = isFocusedPane, onBranchDataChange, onSystemPromptChange, onSystemToolsChange, onSystemInfoLoaderChange, onOutlineViewChange, onSessionStatsChange, onSessionStatsPanelOpen, sessionStatsOpen, onOpenFile, onOpenSession, onOpenMcpSettings, onAskInSideChat, quoteSelectionEnabled = false, initialPrompt, onInitialPromptConsumed, soundEnabled = true, playDoneSound = NOOP, unlockAudio, holdAudio, onReviewTurnChanges, onOpenDiff, onTurnFilesChange }: Props) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const completionNotificationsEnabled = session?.relation?.kind !== "subagent";

  // Use the hook's completion callback so sound follows logical runs, not individual SSE stages.
  const playDoneSoundRef = useRef(playDoneSound);
  playDoneSoundRef.current = playDoneSound;
  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const ownChatInputRef = useRef<ChatInputHandle | null>(null);
  const setChatInputElement = useCallback((element: ChatInputHandle | null) => {
    const previous = ownChatInputRef.current;
    ownChatInputRef.current = element;
    if (!chatInputRef) return;
    if (element) chatInputRef.current = element;
    else if (chatInputRef.current === previous) chatInputRef.current = null;
  }, [chatInputRef]);
  // A page load puts the caret in the focused pane's composer once, as pi's TUI editor has the
  // keys from the start (#1978). Sessions opened later keep focus where it is (a new session
  // focuses its own composer in AppShell). Not on a phone or coarse pointer, whose keyboard would
  // cover the page, nor over focus that already moved.
  useEffect(() => {
    if (composerFocusedOnPageLoad || !isFocusedPane || !ownChatInputRef.current) return;
    composerFocusedOnPageLoad = true;
    if (isMobile || window.matchMedia?.("(pointer: coarse)").matches) return;
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if ((active && active !== document.body) || isModalDialogOpen()) return;
      ownChatInputRef.current?.focus();
    });
  });
  const soundedExtensionDialogIdRef = useRef<string | null>(null);
  const wrappedOnAgentEnd = useCallback((end: AgentEndInfo) => {
    if (completionNotificationsEnabled && soundEnabledRef.current && !end.aborted && !end.subagentsActive) {
      // Another page showing this session (or whose sidebar saw it finish) may have chimed already.
      const id = sessionRef.current?.id;
      if (!id || claimDoneChime([id], Date.now() - SAME_COMPLETION_MS).length > 0) playDoneSoundRef.current();
    }
    onAgentEnd?.(sessionRef.current, end);
  }, [completionNotificationsEnabled, onAgentEnd]);
  const wrappedOnAttentionNeeded = useCallback((request: BlockingExtensionUiRequest) => {
    onAttentionNeeded?.(request, sessionRef.current);
  }, [onAttentionNeeded]);
  const wrappedOnSessionForked = useCallback((newSessionId: string) => {
    onSessionForked?.(newSessionId, sessionRef.current?.id ?? null);
  }, [onSessionForked]);
  const openFileFromSession = useCallback((filePath: string, page?: number, reveal?: FileReveal) => {
    onOpenFile?.(filePath, sessionRef.current?.id ?? null, page, reveal);
  }, [onOpenFile]);
  const keepTabOpen = useCallback(() => {
    const sessionId = sessionRef.current?.id;
    if (sessionId) onKeepTabOpen?.(sessionId);
  }, [onKeepTabOpen]);

  const initialScrollPositionRef = useRef(searchTarget ? null : initialScrollPosition ?? null);
  const [pendingScrollRestore, setPendingScrollRestore] = useState<Extract<ChatScrollPosition, { atBottom: false }> | null>(() => {
    const position = initialScrollPositionRef.current;
    return position && !position.atBottom ? position : null;
  });
  const [restoreAnchorReady, setRestoreAnchorReady] = useState(false);
  // Branch panel click: switch branch (when needed), then scroll to the row's first message.
  const [pendingBranchJump, setPendingBranchJump] = useState<string | null>(null);
  const branchSessionId = session?.id ?? null;
  const branchDataChange = useCallback((tree: SessionTreeNode[], leafId: string | null, switchLeaf: ((leafId: string | null) => Promise<boolean>) | undefined) => {
    onBranchDataChange?.(branchSessionId, tree, leafId, switchLeaf ? async (targetLeafId, anchorEntryId) => {
      if (targetLeafId && !(await switchLeaf(targetLeafId))) return;
      if (anchorEntryId) setPendingBranchJump(anchorEntryId);
    } : undefined);
  }, [onBranchDataChange, branchSessionId]);

  const {
    data, loading, error, messages, activeToolResults, toolClocks, bashCommands, entryIds, liveUserEntryIds, messageKeys, historyCursor, hasEarlierMessages, streamState,
    agentRunning, sessionEnded, sessionDeleted, directImageRunning, bashRunning, pendingBash, modelNames, modelList, allModelList, providerNames, modelError, missingCwd, modelScopeWarnings, modelThinkingLevels, modelThinkingLevelMaps, thinkingLevelAfterSwitch, toolPreset, thinkingLevel,
    retryInfo, reconnecting, contextUsage, forkingEntryId,
    isCompacting, compactError, compactResult, displayModel: displayModelValue, modelSwitching, sessionStats,
    slashCommands, slashCommandsLoading, queuedMessages,
    notices, extensionDialog, extensionCustomUi, respondToExtensionUi, sendExtensionCustomInput, addNotice, dismissNotice, setNoticePaused,
    isAutoModelSelection,
    agentPhase,
    isNew, editEntryId, handleEditContent, cancelEdit,
    sessionIdRef, scrollContainerRef, isNearBottomRef,
    handleSend, handleRetry, handleDirectImageGeneration, abortDirectImageGeneration, handleAbort, handleFork, handleModelChange,
    retryLoadSession,
    handleCompact, handleSteer, handleFollowUp, handlePromptWithStreamingBehavior, handleAbortCompaction, dismissCompactError,
    handleRecallQueue, handleStopCommand,
    handleBuiltinSlashCommand,
    handleToolPresetChange, handleThinkingLevelChange, loadSlashCommands, loadArgumentCompletions,
    loadContext, isOlderPageRequested, activeLeafId, scrollToBottom, scrollToLatest, scrollToMessage, syncFollowAfterReflow,
  } = useAgentSession({
    session, initialHistory, sessionRunning, newSessionCwd, newSessionDraftKey, onAgentEnd: wrappedOnAgentEnd, onToolEnd, onAttentionNeeded: wrappedOnAttentionNeeded, onSessionCreated, onSessionForked: wrappedOnSessionForked,
    modelsRefreshKey, chatInputRef: ownChatInputRef, onBranchDataChange: onBranchDataChange ? branchDataChange : undefined, onSystemPromptChange, onSystemToolsChange, onSystemInfoLoaderChange, onSessionStatsPanelOpen,
    deferInitialScroll: Boolean(pendingScrollRestore),
    isVisiblePane,
  });
  // Pi Web's own approval card renders inline instead of the generic extension dialog.
  const routineApproval = extensionDialog?.method === "confirm" && extensionDialog.card?.kind === "routine" ? extensionDialog : null;
  const [extensionDialogCollapsed, setExtensionDialogCollapsed] = useState(false);
  const [extensionCustomUiCollapsed, setExtensionCustomUiCollapsed] = useState(false);
  // An expanded dialog or panel covers the composer's menus; collapsed, it leaves the composer alone.
  const extensionUiOpen = Boolean((extensionDialog && !routineApproval && !extensionDialogCollapsed)
    || (extensionCustomUi && !extensionCustomUiCollapsed));
  const extensionUiWaiting = Boolean(extensionDialog || extensionCustomUi);
  const sessionBusy = agentRunning || directImageRunning || bashRunning;
  // A side chat's divider sits above its first question, after the hidden marker.
  const sideChatStartIdx = useMemo(() => {
    let markerIdx = -1;
    for (let i = messages.length - 1; i >= 0 && markerIdx < 0; i--) {
      const message = messages[i];
      if (message.role === "custom" && message.customType === SIDE_CHAT_TYPE) markerIdx = i;
    }
    if (markerIdx < 0) return -1;
    return messages.findIndex((message, i) => i > markerIdx && message.role === "user");
  }, [messages]);
  // While this session's run is under way its chime may come with the phone
  // locked, where a suspended audio context cannot start again.
  useEffect(() => {
    if (!agentRunning || !holdAudio) return;
    return holdAudio();
  }, [agentRunning, holdAudio]);
  const handleActiveAbort = useCallback(() => {
    if (directImageRunning) return abortDirectImageGeneration();
    return handleAbort();
  }, [abortDirectImageGeneration, directImageRunning, handleAbort]);
  const liveProcessSummaryRef = useRef<string | null>(null);
  const cachePromptTokens = sessionStats
    ? sessionStats.tokens.input + sessionStats.tokens.cacheRead + sessionStats.tokens.cacheWrite
    : 0;
  const cacheHitRate = sessionStats && cachePromptTokens > 0
    ? (sessionStats.tokens.cacheRead / cachePromptTokens) * 100
    : null;
  const [pendingImage, setPendingImage] = useState<{ prompt: string; size?: string; width?: number; height?: number; previewUrl?: string } | null>(null);
  const isEmptyNew = isNew && messages.length === 0 && !streamState.isStreaming && !sessionBusy && pendingImage === null;
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [imageConfig, setImageConfig] = useState<ImageConfigView | null>(null);
  const [imageDialogOpen, setImageDialogOpen] = useState(false);
  const [imageEdit, setImageEdit] = useState<ImageGenerationResult | null>(null);
  const [imageSourceSeed, setImageSourceSeed] = useState<Base64ImageAttachment[]>([]);
  const [imageConfigRefreshKey, setImageConfigRefreshKey] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    // The image button follows the per-project switch, so ask for this session's cwd.
    const imageCwd = session?.cwd ?? newSessionCwd;
    fetch(`/api/image-generation${imageCwd ? `?cwd=${encodeURIComponent(imageCwd)}` : ""}`, { signal: controller.signal })
      .then(async (response) => {
        const body = await response.json() as { available?: boolean; config?: ImageConfigView };
        if (response.ok && body.available && body.config?.connections.length) setImageConfig(body.config);
        else {
          setImageConfig(null);
          setImageDialogOpen(false);
          setImageEdit(null);
        }
      })
      .catch((fetchError) => {
        if (!(fetchError instanceof DOMException && fetchError.name === "AbortError")) console.error("Failed to load image generation config:", fetchError);
      });
    return () => controller.abort();
  }, [imageConfigRefreshKey, modelsRefreshKey, session?.cwd, newSessionCwd]);

  const submitDirectImage = useCallback(async (request: ImageGenerationRequest, sourceImages: Base64ImageAttachment[]) => {
    keepTabOpen();
    let source: ImageGenerationResult | null = null;
    for (let i = messages.length - 1; i >= 0; i--) {
      const details = getImageGenerationResult((messages[i] as { details?: unknown }).details);
      if (details) { source = details; break; }
    }
    const cwd = session?.cwd ?? newSessionCwd;
    const targetPath = request.reference_images?.[0];
    const absoluteTarget = targetPath && (targetPath.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(targetPath) ? targetPath : cwd ? joinFilePath(cwd, targetPath) : targetPath);
    // The placeholder shows the first reference: an edited result is sent before any uploaded source.
    const sourceImage = absoluteTarget ? undefined : sourceImages[0];
    setPendingImage({
      prompt: request.prompt,
      size: request.size,
      width: sourceImage ? undefined : source?.width,
      height: sourceImage ? undefined : source?.height,
      previewUrl: sourceImage
        ? `data:${sourceImage.mimeType};base64,${sourceImage.data}`
        : absoluteTarget ? `/api/files/${encodeFilePathForApi(absoluteTarget)}?type=read` : undefined,
    });
    try {
      await handleDirectImageGeneration(request, sourceImages);
      // Source images may have been carried over from the composer; they have been used now.
      for (const image of sourceImages) ownChatInputRef.current?.removeAttachedImage(image.data);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      setPendingImage(null);
    }
  }, [addNotice, handleDirectImageGeneration, keepTabOpen, messages, newSessionCwd, session?.cwd]);

  const handleBuiltinCommandWithImageRefresh = useCallback(async (message: string): Promise<BuiltinSlashCommandResult> => {
    const side = message.trim().match(/^\/side(?:\s+([\s\S]*))?$/);
    if (side) {
      const fail = (error: string): BuiltinSlashCommandResult => {
        addNotice({ type: "error", message: error });
        return { handled: true, error };
      };
      const question = side[1]?.trim() ?? "";
      const sourceSessionId = sessionIdRef.current ?? session?.id;
      if (!question) return fail("Usage: /side <question>");
      if (!sourceSessionId || !onAskInSideChat) return fail("Send a message before opening a side chat");
      try {
        await onAskInSideChat(question, sourceSessionId, sessionBusy ? null : activeLeafId);
        return { handled: true };
      } catch (cause) {
        return fail(cause instanceof Error ? cause.message : String(cause));
      }
    }
    const result = await handleBuiltinSlashCommand(message);
    if (!("error" in result) && /^\/reload(?:\s|$)/.test(message.trim())) setImageConfigRefreshKey((value) => value + 1);
    return result;
  }, [activeLeafId, addNotice, handleBuiltinSlashCommand, onAskInSideChat, session?.id, sessionBusy, sessionIdRef]);
  const handleQuotedSideChat = useCallback(async (prompt: string) => {
    const sourceSessionId = sessionIdRef.current ?? session?.id;
    if (!sourceSessionId || !onAskInSideChat) throw new Error(t("chat.quoteForkFailed"));
    // During a run the server's live leaf is newer than the view's.
    await onAskInSideChat(prompt, sourceSessionId, sessionBusy ? null : activeLeafId);
  }, [activeLeafId, onAskInSideChat, session?.id, sessionBusy, sessionIdRef, t]);

  const initialPromptSentRef = useRef(false);
  useEffect(() => {
    if (loading || error || !initialPrompt || initialPromptSentRef.current) return;
    const targetSessionId = sessionIdRef.current ?? session?.id;
    if (!targetSessionId) return;
    initialPromptSentRef.current = true;
    onInitialPromptConsumed?.(targetSessionId);
    keepTabOpen();
    void handleSend(initialPrompt);
  }, [initialPrompt, loading, error, handleSend, onInitialPromptConsumed, keepTabOpen, session?.id, sessionIdRef]);

  useEffect(() => {
    if (
      !completionNotificationsEnabled
      || !extensionDialog
      || soundedExtensionDialogIdRef.current === extensionDialog.id
    ) return;
    soundedExtensionDialogIdRef.current = extensionDialog.id;
    playDoneSoundRef.current();
  }, [completionNotificationsEnabled, extensionDialog]);

  // --- Lazy-load historical messages ---
  // Mount at most MOUNTED_GROUP_LIMIT grouped nodes. Scroll-up either slides
  // that window toward older in-memory groups or fetches the next server page.
  const [unmountedNewerCount, setUnmountedNewerCount] = useState(0);
  const [mountLimit, setMountLimit] = useState(MOUNTED_GROUP_LIMIT);
  // Bumped when an older page settles, so the sentinel observer re-reads a sentinel still in view.
  const [sentinelCheck, setSentinelCheck] = useState(0);
  const sentinelRef = useRef<HTMLButtonElement>(null);
  const newerSentinelRef = useRef<HTMLDivElement>(null);
  const mountedRangeRef = useRef({ startIndex: 0, endIndex: 0, totalCount: 0 });
  // The element itself: a process row and its answer are sibling rows with one entry id.
  const pendingWindowAnchorRef = useRef<{ element: HTMLElement; anchorOffset: number } | null>(null);
  const messageContentRef = useRef<HTMLDivElement | null>(null);
  const pendingPrependScrollRef = useRef<PendingPrependScroll | null>(null);
  const readingAnchorRef = useRef<ChatReadingAnchor | null>(null);
  const loadingOlderRef = useRef(false);
  const outlineJumpControllerRef = useRef<AbortController | null>(null);
  const [pendingOutlineJump, setPendingOutlineJump] = useState<{
    entryId: string;
    signal: AbortSignal;
    resolve: () => void;
  } | null>(null);
  const restoreStartedRef = useRef(false);
  const previousLeafIdRef = useRef<string | null>(activeLeafId);
  const pendingScrollRestoreRef = useRef(pendingScrollRestore);
  pendingScrollRestoreRef.current = pendingScrollRestore;
  const [pendingSearchScroll, setPendingSearchScroll] = useState<Props["searchTarget"]>(null);
  const searchMessage = pendingSearchScroll?.entryId ? messages[entryIds.indexOf(pendingSearchScroll.entryId)] : undefined;
  const searchBlock = searchMessage?.role === "assistant"
    ? (pendingSearchScroll?.blockIndex === undefined
      ? searchMessage.content.find((block) => block.type === "text")
      : searchMessage.content[pendingSearchScroll.blockIndex])
    : undefined;
  const searchHistoryRef = useRef({ entryIds, historyCursor, hasEarlierMessages });
  searchHistoryRef.current = { entryIds, historyCursor, hasEarlierMessages };

  useLayoutEffect(() => {
    const sessionId = session?.id;
    const container = scrollContainerRef.current;
    const content = messageContentRef.current;
    if (!sessionId || !onScrollPositionChange || !container || !content) return;
    return () => {
      if (pendingScrollRestoreRef.current) return;
      if (isScrollAtTail(container.scrollTop, container.clientHeight, container.scrollHeight)) {
        onScrollPositionChange(sessionId, { atBottom: true });
        return;
      }
      const viewportTop = container.getBoundingClientRect().top;
      const candidates = Array.from(content.children).flatMap((element) => {
        if (!(element instanceof HTMLElement) || !element.dataset.entryId) return [];
        const rect = element.getBoundingClientRect();
        return [{ entryId: element.dataset.entryId, top: rect.top, bottom: rect.bottom }];
      });
      const anchor = findChatScrollAnchor(candidates, viewportTop);
      if (!anchor) return;
      onScrollPositionChange(sessionId, {
        atBottom: false,
        ...anchor,
        oldestEntryId: searchHistoryRef.current.historyCursor,
      });
    };
  }, [loading, onScrollPositionChange, scrollContainerRef, session?.id]);

  useEffect(() => {
    if (searchTarget) setPendingScrollRestore(null);
  }, [searchTarget]);

  const locateHistoryEntry = useCallback(async (entryId: string, sid: string, signal: AbortSignal) => {
    do {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      signal.throwIfAborted();
    } while (loadingOlderRef.current);
    loadingOlderRef.current = true;
    try {
      const history = searchHistoryRef.current;
      await loadOutlineEntry(entryId, {
        entryIds: history.entryIds,
        oldestEntryId: history.historyCursor,
        hasMore: history.hasEarlierMessages,
      }, (before) => loadContext(sid, activeLeafId, before, { signal }), signal);
    } finally {
      loadingOlderRef.current = false;
    }
  }, [activeLeafId, loadContext]);
  const locateHistoryEntryRef = useRef(locateHistoryEntry);
  locateHistoryEntryRef.current = locateHistoryEntry;

  const keepBoundedWindow = useCallback(() => {
    const range = mountedRangeRef.current;
    setUnmountedNewerCount(range.totalCount - range.endIndex);
    setMountLimit(MOUNTED_GROUP_LIMIT);
  }, []);

  const clearPendingHistoryScroll = useCallback(() => {
    pendingPrependScrollRef.current = null;
    pendingWindowAnchorRef.current = null;
  }, []);

  const startLocate = useCallback(() => {
    clearPendingHistoryScroll();
    const controller = beginLocate(outlineJumpControllerRef);
    setPendingOutlineJump(null);
    setPendingSearchScroll(null);
    return controller;
  }, [clearPendingHistoryScroll]);
  const releaseLocate = useCallback((controller: AbortController) => {
    if (outlineJumpControllerRef.current === controller) outlineJumpControllerRef.current = null;
  }, []);
  const resetToTailWindow = useCallback(() => {
    clearPendingHistoryScroll();
    setUnmountedNewerCount(0);
    setMountLimit(MOUNTED_GROUP_LIMIT);
  }, [clearPendingHistoryScroll]);

  useEffect(() => {
    const position = pendingScrollRestore;
    const sessionId = session?.id;
    if (!position || !sessionId || loading || (error && !data) || searchTarget || restoreStartedRef.current) return;
    restoreStartedRef.current = true;
    const controller = startLocate();

    const revealAfterRestoreCancel = () => {
      setRestoreAnchorReady(false);
      setPendingScrollRestore(null);
    };

    const locate = async () => {
      try {
        await locateHistoryEntryRef.current(position.anchorEntryId, sessionId, controller.signal);
        if (controller.signal.aborted) {
          revealAfterRestoreCancel();
          return;
        }
        setRestoreAnchorReady(true);
      } catch (error) {
        if (isLocateAbortError(error, controller.signal)) {
          revealAfterRestoreCancel();
          return;
        }
        scrollToBottom("instant");
        setPendingScrollRestore(null);
      }
    };

    void locate();
    return () => {
      controller.abort();
      releaseLocate(controller);
      // A cancelled restore must not leave the chat hidden.
      setPendingScrollRestore(null);
      setRestoreAnchorReady(false);
    };
  }, [data, error, loading, pendingScrollRestore, releaseLocate, scrollToBottom, searchTarget, session?.id, startLocate]);

  useLayoutEffect(() => {
    const position = pendingScrollRestore;
    const content = messageContentRef.current;
    if (!position || !content || searchTarget) return;
    const element = content.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(position.anchorEntryId)}"]`);
    if (element) {
      keepBoundedWindow();
      scrollToMessage(element, position.anchorOffset);
      setPendingScrollRestore(null);
      return;
    }
    if (restoreAnchorReady) {
      scrollToBottom("instant");
      setPendingScrollRestore(null);
    }
  }, [entryIds, keepBoundedWindow, pendingScrollRestore, restoreAnchorReady, scrollToBottom, scrollToMessage, searchTarget, mountLimit, unmountedNewerCount]);

  useEffect(() => {
    if (!searchTarget || loading) return;
    const controller = startLocate();
    const sid = searchTarget.sessionId;
    const locate = async () => {
      try {
        await locateHistoryEntryRef.current(searchTarget.entryId, sid, controller.signal);
        if (controller.signal.aborted) return;
        setPendingSearchScroll(searchTarget);
      } catch (error) {
        if (isLocateAbortError(error, controller.signal)) return;
        const reason = error instanceof OutlineLocateError && error.reason === "exhausted"
          ? classifyMissingChatEntry(searchTarget.entryId, data?.tree, activeLeafId)
          : "not_found";
        addNotice({ type: "warning", message: formatLocateError(error, t, reason === "other_branch") });
        onSearchTargetHandled?.(searchTarget);
      }
    };
    void locate();
    return () => {
      controller.abort();
      releaseLocate(controller);
    };
  }, [activeLeafId, addNotice, data?.tree, loading, onSearchTargetHandled, releaseLocate, searchTarget, startLocate, t]);

  useLayoutEffect(() => {
    const selector = pendingSearchScroll
      ? `[data-entry-id="${CSS.escape(pendingSearchScroll.entryId)}"]`
      : null;
    const element = selector
      ? scrollContainerRef.current?.querySelector<HTMLElement>(searchMessage?.role === "user" ? selector : `${selector} [data-search-target]`)
        ?? scrollContainerRef.current?.querySelector<HTMLElement>(selector)
      : null;
    const decision = decideSearchScrollCommit({
      pending: pendingSearchScroll ?? null,
      searchTarget: searchTarget ?? null,
      elementFound: Boolean(element),
    });
    if (decision === "ignore" || decision === "retry") return;
    if (decision === "clear-stale") {
      setPendingSearchScroll(null);
      return;
    }
    if (!element || !pendingSearchScroll) return;
    keepBoundedWindow();
    scrollToMessage(element);
    element.animate([
      { backgroundColor: "var(--bg-selected)" },
      { backgroundColor: "transparent" },
    ], { duration: 2500 });
    setPendingSearchScroll(null);
    onSearchTargetHandled?.(pendingSearchScroll);
  }, [entryIds, keepBoundedWindow, messages.length, mountLimit, pendingSearchScroll, searchTarget, searchMessage, scrollContainerRef, scrollToMessage, onSearchTargetHandled, unmountedNewerCount]);

  useEffect(resetToTailWindow, [resetToTailWindow, session?.id]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    if ((sessionBusy || streamState.isStreaming) && isScrollAtTail(container.scrollTop, container.clientHeight, container.scrollHeight)) {
      setUnmountedNewerCount(0);
    }
  }, [sessionBusy, streamState.isStreaming, scrollContainerRef]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) {
      setShowScrollBottom(false);
      return;
    }
    const updateScrollBottom = () => {
      const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
      setShowScrollBottom(unmountedNewerCount > 0 || distance > 160);
    };
    const content = messageContentRef.current;
    let contentWidth = content?.clientWidth ?? 0;
    const captureAnchor = () => {
      if (content) readingAnchorRef.current = captureReadingAnchor(container, content);
    };
    const onScroll = () => {
      updateScrollBottom();
      const pendingPrepend = pendingPrependScrollRef.current;
      if (pendingPrepend) {
        pendingPrepend.distance = captureScrollDistance(container.scrollHeight, container.scrollTop);
      }
      // Mid-animation the column may already be rewrapped but not yet corrected: leave that to the observer.
      if (content?.clientWidth === contentWidth) captureAnchor();
      if (outlineJumpControllerRef.current || unmountedNewerCount > 0) return;
      if (isScrollAtTail(container.scrollTop, container.clientHeight, container.scrollHeight)) {
        resetToTailWindow();
      }
    };
    // Nested scrollers (process details, tool output) move the anchored text without scrolling the chat.
    const onNestedScroll = (event: Event) => {
      if (event.target !== container && content?.clientWidth === contentWidth) captureAnchor();
    };
    updateScrollBottom();
    // Content can still grow after the first paint (web font swap, async
    // markdown/thinking content); stay pinned to the tail while following it.
    // A narrower/wider column (side panel, window resize) rewraps text: keep the line being read in place.
    const observer = new ResizeObserver(() => {
      const width = content?.clientWidth ?? 0;
      const reflowed = width !== contentWidth;
      contentWidth = width;
      if (isNearBottomRef.current) scrollToBottom("instant");
      else if (reflowed && readingAnchorRef.current) restoreReadingAnchor(container, readingAnchorRef.current);
      else captureAnchor();
      updateScrollBottom();
    });
    observer.observe(container);
    if (content) observer.observe(content);
    container.addEventListener("scroll", onScroll, { passive: true });
    container.addEventListener("scroll", onNestedScroll, { capture: true, passive: true });
    return () => {
      observer.disconnect();
      container.removeEventListener("scroll", onScroll);
      container.removeEventListener("scroll", onNestedScroll, { capture: true });
    };
  }, [isEmptyNew, isNearBottomRef, loading, resetToTailWindow, scrollContainerRef, scrollToBottom, session?.id, unmountedNewerCount]);

  // Sentinel trigger to slide the mounted window toward older in-memory
  // groups first; only then fetch the previous server page.
  const triggerLoadEarlier = useCallback(() => {
    if (loadingOlderRef.current || outlineJumpControllerRef.current) return;
    const container = scrollContainerRef.current;
    if (mountedRangeRef.current.startIndex > 0) {
      const content = messageContentRef.current;
      if (content && container) {
        const viewportTop = container.getBoundingClientRect().top;
        // The last row starting at or above the viewport top (else the first), as findChatScrollAnchor picks.
        // Never the sentinel itself: it stays on top after the shift, so its observer never fires again.
        let anchor: { element: HTMLElement; top: number } | null = null;
        for (const element of content.children) {
          if (!(element instanceof HTMLElement) || element === sentinelRef.current) continue;
          const top = element.getBoundingClientRect().top;
          if (anchor && top > viewportTop) break;
          anchor = { element, top };
        }
        pendingWindowAnchorRef.current = anchor && { element: anchor.element, anchorOffset: anchor.top - viewportTop };
      }
      // Shift by what is left in memory: an over-shift would take effect at the next prepend and jump.
      const { startIndex, endIndex, totalCount } = mountedRangeRef.current;
      setUnmountedNewerCount(totalCount - endIndex + Math.min(MOUNT_WINDOW_SHIFT, startIndex));
      setMountLimit(MOUNTED_GROUP_LIMIT);
      return;
    }
    if (!hasEarlierMessages) return;
    const oldestId = historyCursor;
    if (!oldestId) return;
    const sid = session?.id ?? sessionIdRef.current;
    if (!sid) return;
    // Already requested (in flight, or landed before the next cursor renders): no new page, so no scroll anchor either; a stale one would apply at the next message change.
    if (isOlderPageRequested(sid, activeLeafId, oldestId)) return;
    loadingOlderRef.current = true;
    const pendingPrepend = container
      ? capturePrependScroll(oldestId, container.scrollHeight, container.scrollTop)
      : null;
    pendingPrependScrollRef.current = pendingPrepend;
    void loadContext(sid, activeLeafId, oldestId).then((context) => {
      loadingOlderRef.current = false;
      if (context) {
        if ((context.messages.length === 0 || context.oldestEntryId === oldestId) && pendingPrependScrollRef.current === pendingPrepend) {
          pendingPrependScrollRef.current = null;
        }
        setSentinelCheck((count) => count + 1);
      } else if (pendingPrependScrollRef.current === pendingPrepend) {
        // A failed page leaves the sentinel for a click retry; a stale offset must not move a later message.
        pendingPrependScrollRef.current = null;
      }
    }, () => {
      loadingOlderRef.current = false;
      if (pendingPrependScrollRef.current === pendingPrepend) {
        pendingPrependScrollRef.current = null;
      }
    });
  }, [historyCursor, hasEarlierMessages, session, activeLeafId, isOlderPageRequested, loadContext, sessionIdRef, scrollContainerRef]);

  // IntersectionObserver on the sentinel div at the top of the message list.
  useEffect(() => {
    const sentinel = sentinelRef.current;
    const container = scrollContainerRef.current;
    if (!sentinel || !container) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.at(-1)?.isIntersecting) return;
        triggerLoadEarlier();
      },
      { root: container, threshold: 0 }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
    // An observer reports transitions only; observe() also reports the current state. Re-observe after each
    // window shift and loaded page, or a sentinel that never left the view stops loading (a failed page does
    // not re-observe, so it cannot retry in a loop).
  }, [triggerLoadEarlier, scrollContainerRef, unmountedNewerCount, sentinelCheck]);

  useEffect(() => {
    const sentinel = newerSentinelRef.current;
    const container = scrollContainerRef.current;
    if (!sentinel || !container) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.at(-1)?.isIntersecting || outlineJumpControllerRef.current) return;
        pendingPrependScrollRef.current = null;
        setUnmountedNewerCount((current) => Math.max(0, current - MOUNT_WINDOW_SHIFT));
      },
      { root: container, threshold: 0 },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [unmountedNewerCount, scrollContainerRef]);

  useLayoutEffect(() => {
    const anchor = pendingWindowAnchorRef.current;
    if (!anchor) return;
    if (anchor.element.isConnected) scrollToMessage(anchor.element, anchor.anchorOffset);
    pendingWindowAnchorRef.current = null;
  }, [unmountedNewerCount, scrollToMessage]);

  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const restoredTop = resolvePrependScrollTop(pendingPrependScrollRef.current, historyCursor, container.scrollHeight);
    if (restoredTop == null) return;
    container.scrollTop = restoredTop;
    pendingPrependScrollRef.current = null;
  }, [historyCursor, messages.length, scrollContainerRef]);
  useEffect(() => {
    if (!loading) onSessionStatsChange?.(sessionStats);
  }, [loading, sessionStats, onSessionStatsChange]);


  // Images attach to the prompt. Other files go through the file explorer's
  // upload into the working directory, never replacing a file already there,
  // and come back as path mentions. The composer's attach button takes the same
  // path, for phones that cannot drop files.
  const uploadTargetRef = useRef({ cwd: session?.cwd ?? newSessionCwd, draftKey: session?.id ?? newSessionDraftKey });
  uploadTargetRef.current = { cwd: session?.cwd ?? newSessionCwd, draftKey: session?.id ?? newSessionDraftKey };
  const onDrop = useCallback((items: DroppedItem[]) => uploadChatDrop(items, {
    uploadTargetRef, ownChatInputRef, addNotice, onFilesChanged, t,
  }), [addNotice, onFilesChanged, t]);
  const onAttachFiles = useCallback((files: File[]) => { void onDrop(pickedFileItems(files)); }, [onDrop]);

  const onPageTranscript = useCallback((step: -1 | 1) => {
    const container = scrollContainerRef.current;
    if (!container) return;
    container.scrollBy({ top: step * container.clientHeight * 0.9 });
    // Leave follow mode now: a streamed update can land before the scroll event and pull the view back down.
    if (step < 0) isNearBottomRef.current = isScrollAtTail(container.scrollTop, container.clientHeight, container.scrollHeight);
  }, [isNearBottomRef, scrollContainerRef]);

  const { isDragOver, handleDragEnter, handleDragOver, handleDragLeave, handleDrop } = useDragDrop(onDrop);

  const messageCwd = session?.cwd ?? newSessionCwd ?? undefined;
  const markdownSession = useMemo(() => ({ sessionId: session?.id ?? null, homeDir }), [session?.id, homeDir]);
  const turnFilesContext = useMemo(() => ({
    onOpenDiff: onOpenDiff ? (filePath: string) => onOpenDiff(filePath, messageCwd, session?.id ?? null) : undefined,
    onReview: onReviewTurnChanges && messageCwd ? () => onReviewTurnChanges(messageCwd) : undefined,
  }), [messageCwd, onOpenDiff, onReviewTurnChanges, session?.id]);
  const openGroupTail = agentRunning || streamState.isStreaming;
  const groupBoundaries = useMemo(
    () => getMessageGroupBoundaries(messages, { openTail: openGroupTail }),
    [messages, openGroupTail],
  );
  const persistedToolResultsMap = useMemo(() => collectToolResults(messages), [messages]);
  const liveToolResultsMap = useMemo(() => {
    if (!activeToolResults.size && !bashCommands.size) return persistedToolResultsMap;
    const map = withBashCommands(persistedToolResultsMap, bashCommands);
    for (const [id, partial] of activeToolResults) {
      if (!map.has(id)) map.set(id, partial);
    }
    return map;
  }, [activeToolResults, bashCommands, persistedToolResultsMap]);
  const questionState = useMemo(() => findAskUserAnswers(
    // While a history message is being edited, a send goes to that edit, not after the question.
    messages, persistedToolResultsMap, !sessionBusy && !isCompacting && !streamState.isStreaming && !loading && editEntryId === null,
  ), [messages, persistedToolResultsMap, sessionBusy, isCompacting, streamState.isStreaming, loading, editEntryId]);
  // The run goes on after its last reply: it waits for a command, or already streams what follows.
  // After a reload a delivered ending is only in the transcript.
  const tailWaiting = agentRunning && (bashCommands.size > 0 || isBashStatus(messages.at(-1))) && (agentPhase?.kind === "running_tools" || streamState.isStreaming);
  const completedAssistantParts = useMemo(() => messages.map((message, index) => (
    message.role === "assistant" ? partitionAssistantMessage(message, { waiting: isWaitingReply(messages, index, tailWaiting) }) : null
  )), [messages, tailWaiting]);
  const {
    writtenFilesByAssistantIndex,
    routinesByAssistantIndex,
    turnActivityByAssistantIndex,
    processTurnMetaByBoundary,
    lastTurnFiles,
  } = useMemo(() => {
    const filesByIndex = new Map<number, WrittenFile[]>();
    const routinesByIndex = new Map<number, CreatedRoutine[]>();
    const activityByIndex = new Map<number, TurnActivity>();
    const processByBoundary = new Map<number, { writtenFileCount: number; activity: TurnActivity }>();
    for (let idx = 0; idx < messages.length;) {
      const boundaryIdx = groupBoundaries.has(idx) ? idx : -1;
      const endIdx = turnEndIndex(messages, groupBoundaries, idx);
      const finalAssistantIdx = findFinalAssistantIndex(messages, boundaryIdx, endIdx);
      const hasAnswer = finalAssistantIdx >= 0 && completedAssistantParts[finalAssistantIdx]?.answerMessage;
      const turnMessages = assistantMessages(messages, boundaryIdx + 1, hasAnswer ? finalAssistantIdx + 1 : endIdx);
      if (turnMessages.length) {
        const turnBlocks = turnMessages.flatMap((message) => message.content);
        const writtenFiles = extractTurnWrittenFiles(turnBlocks, persistedToolResultsMap, messageCwd, homeDir);
        const activity = summarizeTurnActivity(turnMessages, persistedToolResultsMap);
        if (hasAnswer) {
          filesByIndex.set(finalAssistantIdx, writtenFiles);
          routinesByIndex.set(finalAssistantIdx, extractTurnCreatedRoutines(turnBlocks, persistedToolResultsMap));
          activityByIndex.set(finalAssistantIdx, activity);
        } else {
          processByBoundary.set(boundaryIdx, { writtenFileCount: writtenFiles.length, activity });
        }
      }
      idx = endIdx;
    }
    // "This turn": the files of the answer after the last group boundary (none while it runs).
    const lastBoundary = Math.max(-1, ...groupBoundaries.keys());
    const lastTurnFiles = [...filesByIndex].find(([index]) => index > lastBoundary)?.[1].map((file) => file.filePath) ?? [];
    return {
      writtenFilesByAssistantIndex: filesByIndex,
      routinesByAssistantIndex: routinesByIndex,
      turnActivityByAssistantIndex: activityByIndex,
      processTurnMetaByBoundary: processByBoundary,
      lastTurnFiles,
    };
  }, [completedAssistantParts, groupBoundaries, homeDir, messageCwd, messages, persistedToolResultsMap]);
  useEffect(() => { onTurnFilesChange?.(lastTurnFiles, messageCwd ?? null); }, [lastTurnFiles, messageCwd, onTurnFilesChange]);
  const inputHistory = useMemo(() => {
    const seen = new Set<string>();
    const history: string[] = [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const text = getUserInputText(messages[i]);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      history.push(text);
      if (history.length >= 50) break;
    }
    return history.reverse();
  }, [messages]);
  const outlineRevision = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === "user") return entryIds[i] ?? "";
    }
    return "";
  }, [entryIds, messages]);
  useEffect(() => {
    const previousLeafId = previousLeafIdRef.current;
    previousLeafIdRef.current = activeLeafId;
    if (!shouldAbortLocateOnLeafChange(previousLeafId, activeLeafId)) return;
    outlineJumpControllerRef.current?.abort();
    clearPendingHistoryScroll();
    if (pendingScrollRestoreRef.current) {
      setPendingScrollRestore(null);
      setRestoreAnchorReady(false);
    }
  }, [activeLeafId, clearPendingHistoryScroll]);
  useEffect(() => () => {
    outlineJumpControllerRef.current?.abort();
  }, [session?.id]);

  const jumpToOutlineEntry = useCallback(async (entryId: string) => {
    const sid = session?.id ?? sessionIdRef.current;
    if (!sid) return;
    const controller = startLocate();
    try {
      await locateHistoryEntry(entryId, sid, controller.signal);
      controller.signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
        setPendingOutlineJump({ entryId, signal: controller.signal, resolve });
      });
    } catch (error) {
      if (isLocateAbortError(error, controller.signal)) return;
      addNotice({ type: "warning", message: formatLocateError(error, t) });
    } finally {
      setPendingOutlineJump((current) => current?.signal === controller.signal ? null : current);
      releaseLocate(controller);
    }
  }, [addNotice, locateHistoryEntry, releaseLocate, session?.id, sessionIdRef, startLocate, t]);
  const quoteHighlightTimerRef = useRef<number | null>(null);
  const jumpToQuote = useCallback(async (entryId: string, text: string) => {
    await jumpToOutlineEntry(entryId);
    // A turn's collapsed steps and its answer can share one entry id: search them all.
    const elements = messageContentRef.current?.querySelectorAll<HTMLElement>(`[data-entry-id="${CSS.escape(entryId)}"]`) ?? [];
    const nodes: Text[] = [];
    for (const element of elements) {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) nodes.push(walker.currentNode as Text);
    }
    const found = findQuoteInSegments(nodes.map((node) => node.data), text);
    if (!found) return;
    const range = document.createRange();
    range.setStart(nodes[found.start[0]], found.start[1]);
    range.setEnd(nodes[found.end[0]], found.end[1]);
    if (scrollContainerRef.current) scrollIntoScroller(scrollContainerRef.current, range);
    if (typeof Highlight === "undefined") return;
    CSS.highlights.set("quote-source", new Highlight(range));
    if (quoteHighlightTimerRef.current !== null) window.clearTimeout(quoteHighlightTimerRef.current);
    quoteHighlightTimerRef.current = window.setTimeout(() => CSS.highlights.delete("quote-source"), 2000);
  }, [jumpToOutlineEntry, scrollContainerRef]);
  // Runs after the switched branch has committed, so the jump sees the new leaf and entries.
  useEffect(() => {
    if (!pendingBranchJump) return;
    setPendingBranchJump(null);
    void jumpToOutlineEntry(pendingBranchJump);
  }, [pendingBranchJump, jumpToOutlineEntry]);
  useLayoutEffect(() => {
    if (!pendingOutlineJump || pendingOutlineJump.signal.aborted) return;
    const element = messageContentRef.current?.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(pendingOutlineJump.entryId)}"]`);
    if (!element) return; // Retry on the next commit, not just a single rAF.
    keepBoundedWindow();
    scrollToMessage(element);
    pendingOutlineJump.resolve();
  }, [pendingOutlineJump, entryIds, keepBoundedWindow, messages.length, mountLimit, unmountedNewerCount, scrollToMessage]);

  const hasStreamingContent = Boolean(streamState.streamingMessage?.content.length);
  const currentTurnHasVisibleOutput = useMemo(() => {
    let boundaryIndex = -1;
    for (let index = messages.length - 1; index >= 0; index--) {
      if (groupBoundaries.has(index)) {
        boundaryIndex = index;
        break;
      }
    }
    const firstOutputIndex = boundaryIndex >= 0 && isSubagentNotificationMessage(messages[boundaryIndex])
      ? boundaryIndex
      : boundaryIndex + 1;
    for (let index = firstOutputIndex; index < messages.length; index++) {
      const message = messages[index];
      if (message.role === "custom" && !isHiddenCustomMessage(message)) return true;
      if (message.role !== "assistant") continue;
      if (getDisplayableAssistantBlocks(message).length > 0 || getAssistantErrorMessage(message)) return true;
    }
    return false;
  }, [messages, groupBoundaries]);
  const rawStreamingAssistant = streamState.streamingMessage?.role === "assistant"
    ? streamState.streamingMessage as AssistantMessage
    : null;
  // A reconnect history refresh can contain the same assistant message as the
  // live SSE snapshot. Render one source only while the two requests converge.
  const rawStreamingRole = rawStreamingAssistant?.role;
  const rawStreamingTimestamp = rawStreamingAssistant?.timestamp;
  const streamingMessagePersisted = useMemo(
    () => (rawStreamingRole
      ? hasSameTranscriptIdentity(messages, { role: rawStreamingRole, timestamp: rawStreamingTimestamp } as AgentMessage)
      : false),
    [messages, rawStreamingRole, rawStreamingTimestamp],
  );
  const streamingAssistant = rawStreamingAssistant && !streamingMessagePersisted
    ? rawStreamingAssistant
    : null;
  const streamingParts = streamingAssistant
    ? partitionAssistantMessage(streamingAssistant, { isStreaming: true })
    : { processMessage: null, answerMessage: null };
  // During final-answer text streaming, process blocks are already frozen and reference-stable;
  // cache their derived file count and activity summary instead of reparsing patches every frame.
  const liveProcessSummaryCacheRef = useRef<{
    blocks: readonly AssistantContentBlock[];
    timestamp: number | undefined;
    completedAt: number | undefined;
    boundaryIdx: number;
    messagesRef: readonly AgentMessage[];
    toolResultsRef: ReadonlyMap<string, ToolResultMessage>;
    cwd: string | undefined;
    homeDir: string | undefined;
    writtenFileCount: number;
    activity: TurnActivity;
  } | null>(null);
  if (!streamingParts.processMessage) {
    liveProcessSummaryCacheRef.current = null;
  }
  const getLiveProcessTurnMeta = (boundaryIdx: number, processMessage: AssistantMessage) => {
    const blocks = processMessage.content;
    const cached = liveProcessSummaryCacheRef.current;
    if (
      cached
      && cached.boundaryIdx === boundaryIdx
      && cached.timestamp === processMessage.timestamp
      && cached.completedAt === processMessage.completedAt
      && cached.messagesRef === messages
      && cached.toolResultsRef === persistedToolResultsMap
      && cached.cwd === messageCwd
      && cached.homeDir === homeDir
      && cached.blocks.length === blocks.length
      && cached.blocks.every((block, i) => block === blocks[i])
    ) {
      return cached;
    }
    const turnMessages = [...assistantMessages(messages, boundaryIdx + 1), processMessage];
    const next = {
      blocks,
      timestamp: processMessage.timestamp,
      completedAt: processMessage.completedAt,
      boundaryIdx,
      messagesRef: messages,
      toolResultsRef: persistedToolResultsMap,
      cwd: messageCwd,
      homeDir,
      writtenFileCount: extractTurnWrittenFiles(
        turnMessages.flatMap((message) => message.content),
        persistedToolResultsMap,
        messageCwd,
        homeDir,
      ).length,
      activity: summarizeTurnActivity(turnMessages, persistedToolResultsMap),
    };
    liveProcessSummaryCacheRef.current = next;
    return next;
  };

  // Stabilize streaming process message & plan references while process blocks are frozen during final-answer streaming.
  const streamingPlanCacheRef = useRef<{
    blocks: readonly AssistantContentBlock[];
    timestamp: number | undefined;
    completedAt: number | undefined;
    toolResultsRef: ReadonlyMap<string, ToolResultMessage>;
    plan: ReturnType<typeof splitAgyTodo>;
  } | null>(null);
  const streamingPlan = (() => {
    const cacheRef = streamingPlanCacheRef;
    if (!streamingParts.processMessage) {
      cacheRef.current = null;
      return null;
    }
    const pm = streamingParts.processMessage;
    const prev = cacheRef.current;
    if (
      prev
      && prev.timestamp === pm.timestamp
      && prev.completedAt === pm.completedAt
      && prev.toolResultsRef === liveToolResultsMap
      && prev.blocks.length === pm.content.length
      && prev.blocks.every((block, i) => block === pm.content[i])
    ) {
      return prev.plan;
    }
    const nextPlan = splitAgyTodo(pm, liveToolResultsMap);
    cacheRef.current = {
      blocks: pm.content,
      timestamp: pm.timestamp,
      completedAt: pm.completedAt,
      toolResultsRef: liveToolResultsMap,
      plan: nextPlan,
    };
    return nextPlan;
  })();

  const locateEntryId = resolveActiveLocateEntryId({
    outline: pendingOutlineJump
      ? { entryId: pendingOutlineJump.entryId, aborted: pendingOutlineJump.signal.aborted }
      : null,
    search: pendingSearchScroll
      ? { entryId: pendingSearchScroll.entryId, matchesTarget: pendingSearchScroll === searchTarget }
      : null,
    restore: pendingScrollRestore
      ? { entryId: pendingScrollRestore.anchorEntryId }
      : null,
  });
  // Only the presence of a streaming process changes the slot layout, not its text or tool output.
  const hasStreamingProcess = Boolean(streamingParts.processMessage);
  const searchEntryId = pendingSearchScroll?.entryId;
  const live = sessionBusy || streamState.isStreaming;
  const { groups, lastBoundaryIdx, lastAnswerIdx, outlineTargetIndex } = useMemo(() => buildChatGroups({
    messages, groupBoundaries, entryIds, completedAssistantParts, locateEntryId, live, hasStreamingProcess,
    searchEntryId, searchBlock, writtenFilesByAssistantIndex, routinesByAssistantIndex, persistedToolResultsMap,
  }), [messages, groupBoundaries, entryIds, completedAssistantParts, locateEntryId, live, hasStreamingProcess,
    searchEntryId, searchBlock, writtenFilesByAssistantIndex, routinesByAssistantIndex, persistedToolResultsMap]);

  const wasFocusedPaneRef = useRef(isFocusedPane);
  useLayoutEffect(() => {
    const wasFocused = wasFocusedPaneRef.current;
    wasFocusedPaneRef.current = isFocusedPane;
    if (!wasFocused && isFocusedPane) {
      if (sessionBusy && !showScrollBottom) {
        scrollToBottom("instant");
      }
    }
  }, [isFocusedPane, sessionBusy, showScrollBottom, scrollToBottom]);

  // Same gates as the composer's model change (isSessionLoading, isQueuedSubagent below).
  const thinkingEditable = (isNew || !loading) && !(session?.relation?.kind === "subagent" && session.relation.status === "queued") && Boolean(session || isNew);
  const modelThinking = useMemo<ModelSelectorThinking | undefined>(() => thinkingEditable ? {
    levels: (option) => modelThinkingLevels[`${option.provider}:${option.modelId}`],
    levelFor: (option) => option.provider === displayModelValue?.provider && option.modelId === displayModelValue.modelId
      ? thinkingLevel
      : thinkingLevelAfterSwitch(option.provider, option.modelId),
    mappedValue: (option, level) => modelThinkingLevelMaps[`${option.provider}:${option.modelId}`]?.[level],
    onChange: (provider, modelId, level) => {
      if (provider === displayModelValue?.provider && modelId === displayModelValue.modelId) void handleThinkingLevelChange(level as ThinkingLevel);
      else void handleModelChange(provider, modelId, level as ThinkingLevel);
    },
  } : undefined, [thinkingEditable, modelThinkingLevels, modelThinkingLevelMaps, displayModelValue, thinkingLevel, thinkingLevelAfterSwitch, handleThinkingLevelChange, handleModelChange]);

  const handleChatSend = useCallback(async (message: string, images?: AttachedImage[]) => {
    keepTabOpen();
    outlineJumpControllerRef.current?.abort();
    setPendingOutlineJump(null);
    setPendingSearchScroll(null);
    resetToTailWindow();
    await handleSend(message, images);
  }, [handleSend, keepTabOpen, resetToTailWindow]);

  const handleChatFork = useCallback((entryId: string, message: UserMessage) => {
    keepTabOpen();
    const source = sessionRef.current;
    return handleFork(entryId, source ? getForkSessionName(source, t("session.forkNamePrefix")) : undefined, async () => ({
      value: getUserMessageText(message),
      // Deferred media may fail independently of the fork; never lose the question's text.
      images: await getUserMessageDraftImages(message).catch(() => []),
    }), agentRunning || Boolean(sessionRunning) || isCompacting);
  }, [agentRunning, handleFork, isCompacting, keepTabOpen, sessionRef, sessionRunning, t]);

  const handleSteerWithSubmit = useCallback((message: string, images?: AttachedImage[]) => {
    keepTabOpen();
    return handleSteer(message, images);
  }, [handleSteer, keepTabOpen]);
  const handleFollowUpWithSubmit = useCallback((message: string, images?: AttachedImage[]) => {
    keepTabOpen();
    return handleFollowUp(message, images);
  }, [handleFollowUp, keepTabOpen]);
  const handlePromptWithStreamingBehaviorWithSubmit = useCallback((message: string, behavior: "steer" | "followUp", images?: AttachedImage[]) => {
    keepTabOpen();
    return handlePromptWithStreamingBehavior(message, behavior, images);
  }, [handlePromptWithStreamingBehavior, keepTabOpen]);

  const [forkFolderOpen, setForkFolderOpen] = useState(false);
  const [forkFolderBusy, setForkFolderBusy] = useState(false);
  const [forkFolderError, setForkFolderError] = useState<string | null>(null);
  const canForkMissingCwd = Boolean(missingCwd && session && !sessionBusy && !isCompacting && onSessionForked
    && session.relation?.kind !== "side" && session.relation?.kind !== "subagent");
  const forkIntoFolder = async (cwd: string) => {
    if (!session || !onSessionForked || forkFolderBusy) return;
    const sourceId = session.id;
    keepTabOpen();
    setForkFolderBusy(true);
    setForkFolderError(null);
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sourceId)}/fork`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, prefix: t("session.forkNamePrefix") }),
      });
      const result = await response.json() as { sessionId?: string; session?: SessionInfo; code?: string };
      if (!response.ok || !result.sessionId || !result.session) {
        setForkFolderError(t(result.code === "cwd-invalid" ? "chat.forkFolderInvalid"
          : result.code === "cwd-exists" ? "chat.forkFolderRestored" : "session.forkFailed"));
        return;
      }
      const draft = getDraft(sourceId);
      if (draft) {
        // A whole-session copy preserves the pending Edit's entry id.
        const editTarget = getDraftEditTarget(sourceId);
        if (editTarget) setDraftEditTarget(result.sessionId, editTarget);
        setDraft(result.sessionId, draft);
        clearDraft(sourceId);
        if (sessionRef.current?.id === sourceId) {
          ownChatInputRef.current?.clearDraftInput();
          cancelEdit();
        } else {
          setDraftEditTarget(sourceId, null);
        }
      }
      setForkFolderOpen(false);
      onSessionForked(result.sessionId, sourceId, result.session);
    } catch {
      setForkFolderError(t("session.forkFailed"));
    } finally {
      setForkFolderBusy(false);
    }
  };

  const isSessionLoading = !isNew && loading;
  const isQueuedSubagent = session?.relation?.kind === "subagent"
    && session.relation.status === "queued";
  // A turn that stopped on a provider error or the output limit offers one click to pick it back up.
  // A failed run records how its commands ended after the failed reply.
  const lastMessageIdx = messages.findLastIndex((message) => !isBashStatus(message));
  const lastMessage = messages[lastMessageIdx];
  const continuePrompt = session && !sessionEnded && !sessionBusy && !streamState.isStreaming && !isQueuedSubagent && lastMessage?.role === "assistant"
    ? (lastMessage.stopReason === "error" && !isAbortedAssistantError(lastMessage) ? t("chat.continuePromptError") : lastMessage.stopReason === "length" && hasAssistantAnswer(lastMessage) ? t("chat.continuePromptTruncated") : null)
    : null;
  const retryId = continuePrompt && !isCompacting && !editEntryId && !sessionRunning && !extensionDialog
    ? retryPromptId(messages, entryIds, lastBoundaryIdx) : undefined;
  const onRetry = retryId ? () => {
    keepTabOpen();
    void handleRetry(retryId, async (message) => ({
      value: getUserMessageText(message), images: await getUserMessageDraftImages(message),
    }));
  } : undefined;
  // A split process message may no longer carry usage.
  const truncatedWithRoom = lastMessage?.role === "assistant" && lastMessage.stopReason === "length"
    && endedWithContextRoom(lastMessage, contextUsage?.contextWindow, displayModelValue);
  const recoverTruncation = Boolean(session && !sessionEnded && !sessionBusy && !streamState.isStreaming && !isQueuedSubagent
    && lastMessage?.role === "assistant" && lastMessage.stopReason === "length" && !hasAssistantAnswer(lastMessage));
  const handleContinue = useCallback((prompt: string) => { void handleChatSend(prompt); }, [handleChatSend]);
  // The run ended in an error (same test as the sidebar's error state): one line above the composer
  // until the next message. The reason is the session list's; a fresh failure falls back to the reply's.
  const runError = session && !sessionBusy && !streamState.isStreaming && lastMessage?.role === "assistant"
    && lastMessage.stopReason === "error" && !isAbortedAssistantError(lastMessage)
    ? truncateStatusReason((session.lastError && session.lastError.at >= (lastMessage.timestamp ?? 0) ? session.lastError.message : "")
      || getAssistantErrorMessage(lastMessage) || "")
    : null;
  // Scrolls to the failed reply's error card and opens it (and its folded process group if needed).
  const viewErrorOutput = useCallback(() => {
    const root = messageContentRef.current;
    if (!root) return;
    const show = () => {
      const card = [...root.querySelectorAll<HTMLElement>("[data-turn-error]")].at(-1);
      card?.querySelector<HTMLButtonElement>('[data-step-trigger][aria-expanded="false"]')?.click();
      card?.scrollIntoView({ block: "center", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
    };
    // The failed reply ends the transcript: open its (last) process group, then take the last card.
    const lastGroup = [...root.querySelectorAll<HTMLButtonElement>(".process-details-summary")].at(-1);
    if (lastGroup?.getAttribute("aria-expanded") !== "false") show();
    else {
      lastGroup.click();
      requestAnimationFrame(() => { show(); });
    }
  }, []);

  const handleOpenImageGeneration = useCallback((sourceImages: Base64ImageAttachment[]) => {
    setImageEdit(null);
    setImageSourceSeed(sourceImages);
    setImageConfigRefreshKey((value) => value + 1);
    setImageDialogOpen(true);
  }, []);
  const handleForkMissingCwd = useCallback(() => {
    setForkFolderError(null);
    setForkFolderOpen(true);
  }, []);
  const showExtensionDialogBanner = Boolean(extensionDialog && !routineApproval);
  const showNewSessionCwdBanner = Boolean(isEmptyNew && newSessionCwd && onNewSessionCwdChange);
  const composerAttention = useMemo(() => {
    if (!showExtensionDialogBanner && runError === null && !showNewSessionCwdBanner) return null;
    return (
      <>
        {extensionDialog && !routineApproval && (
          <ExtensionDialog key={extensionDialog.id} request={extensionDialog} onRespond={respondToExtensionUi} onCollapsedChange={setExtensionDialogCollapsed} />
        )}
        {runError !== null && <RunErrorTray reason={runError} onViewOutput={viewErrorOutput} />}
        {/* New-session page: project and where it runs, as text menus above the composer. */}
        {isEmptyNew && newSessionCwd && onNewSessionCwdChange && (
          <NewSessionCwdControl
            cwd={newSessionCwd}
            onChange={onNewSessionCwdChange}
            projectPaths={projectPaths}
            projectNameByRoot={projectNameByRoot}
            worktreeInfo={worktreeInfo}
            onWorktreesChanged={onWorktreesChanged}
          />
        )}
      </>
    );
  }, [
    extensionDialog,
    isEmptyNew,
    newSessionCwd,
    onNewSessionCwdChange,
    onWorktreesChanged,
    projectNameByRoot,
    projectPaths,
    respondToExtensionUi,
    routineApproval,
    runError,
    showExtensionDialogBanner,
    showNewSessionCwdBanner,
    viewErrorOutput,
    worktreeInfo,
  ]);

  const chatInputElement = (
    <ChatInput
      ref={setChatInputElement}
      extensionUiOpen={extensionUiOpen}
      extensionUiWaiting={extensionUiWaiting}
      questionWaiting={Boolean(extensionDialog)}
      onPageTranscript={isEmptyNew ? undefined : onPageTranscript}
      isEditing={editEntryId !== null}
      onSend={handleChatSend}
      onOpenImageGeneration={imageConfig && !sessionEnded && !isSessionLoading && !sessionBusy && !isQueuedSubagent ? handleOpenImageGeneration : undefined}
      onAbort={handleActiveAbort}
      onSteer={agentRunning ? handleSteerWithSubmit : undefined}
      onFollowUp={agentRunning ? handleFollowUpWithSubmit : undefined}
      onPromptWithStreamingBehavior={agentRunning ? handlePromptWithStreamingBehaviorWithSubmit : undefined}
      isStreaming={sessionBusy || isQueuedSubagent}
      disabled={isQueuedSubagent || sessionEnded}
      model={isSessionLoading ? null : displayModelValue}
      isAutoModelSelection={isSessionLoading ? false : isAutoModelSelection}
      modelNames={modelNames}
      modelList={modelList}
      allModelList={allModelList}
      providerNames={providerNames}
      missingCwd={isSessionLoading ? null : missingCwd}
      onForkMissingCwd={canForkMissingCwd ? handleForkMissingCwd : undefined}
      modelError={isSessionLoading ? null : modelError}
      modelScopeWarnings={isSessionLoading ? EMPTY_STRINGS : modelScopeWarnings}
      onModelChange={isSessionLoading || isQueuedSubagent ? undefined : handleModelChange}
      modelSwitching={modelSwitching}
      onCompact={!isQueuedSubagent && (session || isNew) ? handleCompact : undefined}
      onAbortCompaction={handleAbortCompaction}
      isCompacting={isCompacting}
      compactError={compactError}
      onDismissCompactError={dismissCompactError}
      compactResult={compactResult}
      contextUsage={isSessionLoading ? null : contextUsage}
      cacheHitRate={isSessionLoading ? null : cacheHitRate}
      sessionCost={isSessionLoading ? null : sessionStats?.cost}
      modelTiming={isSessionLoading ? null : sessionStats?.timing}
      onOpenSessionStats={onSessionStatsPanelOpen}
      statsOpen={sessionStatsOpen}
      toolPreset={toolPreset}
      onToolPresetChange={!isQueuedSubagent && (session || isNew) ? handleToolPresetChange : undefined}
      modelThinking={modelThinking}
      retryInfo={retryInfo}
      reconnecting={reconnecting}
      queuedMessages={queuedMessages}
      inputHistory={inputHistory}
      onRecallQueue={handleRecallQueue}
      slashCommands={slashCommands}
      slashCommandsLoading={slashCommandsLoading}
      onLoadSlashCommands={loadSlashCommands}
      onLoadArgumentCompletions={loadArgumentCompletions}
      onBuiltinCommand={handleBuiltinCommandWithImageRefresh}
      onAudioUnlock={unlockAudio}
      draftKey={session?.id ?? newSessionDraftKey ?? undefined}
      onDraftChange={onDraftChange}
      draftPersistenceWarning={draftPersistenceWarning}
      cwd={session?.cwd ?? newSessionCwd}
      onAttachFiles={onAttachFiles}
      attention={composerAttention}
    />
  );
  const composerStack = chatInputElement;

  if (loading) {
    return (
      <div
        className="chat-content relative flex h-full min-w-0 flex-col overflow-hidden"
        style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
      >
        <div className="relative flex min-h-0 min-w-0 flex-1 items-center justify-center">
          <div className="text-sm text-text-muted">{t("chat.loadingSession")}</div>
        </div>
        <div className="relative shrink-0">
          {composerStack}
        </div>
      </div>
    );
  }

  // A failed background refresh keeps the loaded chat and its controls; the next reconcile retries.
  if (error && !data) {
    return (
      <div role="alert" className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
        <div className="text-sm text-text">{t("chat.loadSessionFailed")}</div>
        <div className="max-w-[480px] text-xs text-text-dim [overflow-wrap:anywhere]">{error}</div>
        {session && (
          <ConfigButton size="small" className="mt-2" onClick={retryLoadSession}>{t("chat.retryLoadSession")}</ConfigButton>
        )}
      </div>
    );
  }

  return (
    <MarkdownSessionContext.Provider value={markdownSession}>
    <MessageNoticeContext.Provider value={addNotice}>
    <TurnFilesContext.Provider value={turnFilesContext}>
    <div
      className="chat-content relative flex h-full min-w-0 flex-col overflow-hidden"
      style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onClick={(event) => {
        // Quote chips (composer and sent messages) carry their source entry; see QuoteCard.
        const chip = event.target instanceof Element ? event.target.closest<HTMLElement>(".quote-chip-body") : null;
        const { quoteSource, quoteFile, quoteLines, quoteText } = chip?.dataset ?? {};
        if (quoteFile) {
          const absolute = quoteFile.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(quoteFile) || !messageCwd ? quoteFile : joinFilePath(messageCwd, quoteFile);
          const [start, end = start] = (quoteLines ?? "").split("-").map(Number);
          onOpenFile?.(absolute, sessionIdRef.current ?? session?.id ?? null, undefined, start ? { start, end } : { text: quoteText ?? "" });
        } else if (quoteSource) void jumpToQuote(quoteSource, quoteText ?? "");
      }}
    >
      {isDragOver && (
        <div className="pointer-events-none absolute inset-2 z-50 flex animate-[fade-in_var(--motion-fast)_var(--ease-out)] items-center justify-center border border-[var(--text)] bg-[color-mix(in_srgb,var(--text)_6%,transparent)] text-[var(--text)]">
          <svg width="140" height="140" viewBox="0 0 140 140" fill="var(--bg)" stroke="currentColor" strokeWidth="1.8" xmlns="http://www.w3.org/2000/svg">
            {/* Any file can be dropped (images attach, other files upload), so show a generic document. */}
            <path d="M38 28 H82 L98 44 V114 H38Z" />
            <path d="M82 28 V44 H98" />
            <path d="M50 62 H86 M50 74 H86 M50 86 H86 M50 98 H72" />
          </svg>
        </div>
      )}

      <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <div
          className="notice-shelf-wrapper"
          style={{
            position: "absolute",
            inset: 0,
            zIndex: 40,
            display: "flex",
            alignItems: "flex-start",
            justifyContent: "flex-end",
            padding: `12px ${CHAT_COLUMN_PADDING}px`,
            overflowY: "auto",
            pointerEvents: "none",
          }}
        >
          <NoticeShelf notices={sessionEnded ? [...notices, { id: "session-ended", type: "info", message: t(sessionDeleted ? "chat.sessionDeleted" : "chat.sessionEnded") }] : notices} floating onPauseChange={setNoticePaused} onDismiss={dismissNotice} onOpenMcpSettings={onOpenMcpSettings} />
        </div>
        {imageDialogOpen && !sessionEnded && imageConfig && (
          <ImageGenerationDialog
            config={imageConfig}
            edit={imageEdit}
            initialSourceImages={imageSourceSeed}
            editPreviewUrl={imageEdit ? `/api/files/${encodeFilePathForApi(imageEdit.path.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(imageEdit.path) ? imageEdit.path : messageCwd ? joinFilePath(messageCwd, imageEdit.path) : imageEdit.path)}?type=read` : undefined}
            onClose={() => { setImageDialogOpen(false); setImageEdit(null); }}
            onSubmit={submitDirectImage}
          />
        )}
        {extensionCustomUi && (
          <ExtensionCustomPanel key={extensionCustomUi.id} request={extensionCustomUi} onInput={sendExtensionCustomInput} onCollapsedChange={setExtensionCustomUiCollapsed} />
        )}
        {!isEmptyNew && <>
        <div
          ref={scrollContainerRef}
          onClickCapture={(event) => {
            // Reading expanded content must not trigger ResizeObserver's tail follow.
            if (event.target instanceof Element && event.target.closest('button[aria-expanded], summary')) {
              isNearBottomRef.current = false;
            }
          }}
          onClick={(event) => {
            // Bubble after the Markdown toggle restores the clicked button's position.
            if (event.target instanceof Element && event.target.closest(':is(.markdown-code-action, .markdown-table-copy)[aria-pressed]')) {
              syncFollowAfterReflow(event.currentTarget);
            }
          }}
          className="chat-scroll-fade min-w-0 flex-1 overflow-x-hidden overflow-y-auto pt-4 pb-2 [scrollbar-width:none]"
          style={{
            overflowAnchor: "none",
            overscrollBehaviorY: "contain",
            visibility: pendingScrollRestore ? "hidden" : undefined,
          }}
        >
          <div style={{ minWidth: 0, padding: `0 ${CHAT_COLUMN_PADDING}px` }}>
            <div ref={messageContentRef} style={{ width: "100%", minWidth: 0, maxWidth: "var(--chat-content-max-width, 820px)", margin: "0 auto" }}>
            {(() => {
              const renderMessage = (idx: number, options: MessageSlot["options"] = {}): ReactNode => {
                const msg = options.messageOverride ?? messages[idx];
                if (isHiddenCustomMessage(msg)) return null;
                // An answer clicked on an ask_user card: the card shows it (Grok-style), no bubble.
                if (!options.messageOverride && questionState.cardAnswerIndexes.has(idx)) return null;
                const prevAssistantEntryId =
                  msg.role === "user" && idx > 0 && messages[idx - 1].role === "assistant"
                    ? entryIds[idx - 1]
                    : undefined;
                const imageResult = (msg.role === "toolResult" && !msg.isError)
                  || (msg.role === "custom" && msg.customType === IMAGE_RESULT_TYPE)
                  ? getImageGenerationResult(msg.details)
                  : null;
                const isVisible = groupBoundaries.has(idx) || msg.role === "assistant" || Boolean(imageResult);
                const keyPrefix = options.keyPrefix ?? "message";
                const messageKey = messageKeys[idx];
                const view = imageResult ? (
                  <GeneratedImageResult
                    key={`${keyPrefix}-image-${messageKey}`}
                    value={imageResult}
                    cwd={messageCwd}
                    onEdit={imageConfig && !sessionBusy && imageConfig.connections.some((connection) => connection.id === imageResult.connection && connection.capabilities.editing === true) ? (details) => { setImageEdit(details); setImageConfigRefreshKey((value) => value + 1); setImageDialogOpen(true); } : undefined}
                    onMention={imageConfig ? (path) => { ownChatInputRef.current?.mentionImage(path); } : undefined}
                    showPrompt={msg.role === "custom"}
                    createdAt={msg.timestamp}
                  />
                ) : (
                  <MessageView
                    key={`${keyPrefix}-view-${messageKey}`}
                    message={msg}
                    toolsNotRun={messages[idx].role === "assistant" && ["aborted", "error"].includes((messages[idx] as AssistantMessage).stopReason ?? "")}
                    modelName={options.isTurnEnd && msg.role === "assistant"
                      ? (options.answeredBy ?? [msg]).map((reply) => getModelDisplayName(reply.provider ?? "", reply.model ?? "", modelNames)).join(" → ")
                      : undefined}
                    toolResults={msg.role === "assistant"
                      && msg.content?.some((block) => block.type === "toolCall"
                        // A command goes on across a steer, which starts the next group.
                        && (bashCommands.has(block.toolCallId) || (idx > lastBoundaryIdx && activeToolResults.has(block.toolCallId))))
                      ? liveToolResultsMap : persistedToolResultsMap}
                    questionAnswers={questionState.answers}
                    activeQuestionId={questionState.activeQuestionId}
                    onAnswer={handleChatSend}
                    cwd={messageCwd}
                    onOpenFile={openFileFromSession}
                    onOpenSession={onOpenSession}
                    entryId={entryIds[idx]}
                    searchBlock={entryIds[idx] === pendingSearchScroll?.entryId ? searchBlock : undefined}
                    searchTarget={msg.role === "user" && entryIds[idx] === pendingSearchScroll?.entryId}
                    onFork={bashRunning || directImageRunning || sessionEnded || isNew || session?.relation?.kind === "subagent" ? undefined : handleChatFork}
                    forkEntryId={msg.role === "user" ? liveUserEntryIds.get(msg) : undefined}
                    forking={forkingEntryId === (entryIds[idx] ?? liveUserEntryIds.get(msg))}
                    prevAssistantEntryId={prevAssistantEntryId}
                    onEditContent={sessionBusy || sessionEnded || isCompacting ? undefined : handleEditContent}
                    onCancelEdit={cancelEdit}
                    isEditing={!!prevAssistantEntryId && editEntryId === prevAssistantEntryId}
                    isTurnEnd={options.isTurnEnd}
                    expandOutput={idx === lastMessageIdx}
                    sessionId={session?.id ?? sessionIdRef.current ?? undefined}
                    writtenFiles={options.writtenFiles}
                    latestTurn={idx > lastBoundaryIdx}
                    createdRoutines={options.createdRoutines}
                    turnDurationSeconds={options.turnDurationSeconds}
                    turnTiming={options.turnTiming}
                    isProcess={options.isProcess}
                    steered={options.steered}
                    continuePrompt={idx === lastMessageIdx ? continuePrompt ?? undefined : undefined}
                    onContinue={handleContinue}
                    onRetry={idx === lastMessageIdx && msg.role === "assistant" && getAssistantErrorMessage(msg) ? onRetry : undefined}
                    suggestCompact={idx !== lastMessageIdx || !truncatedWithRoom}
                    onCompact={idx === lastMessageIdx && recoverTruncation ? handleCompact : undefined}
                    isCompacting={isCompacting}
                    compactError={idx === lastMessageIdx && recoverTruncation ? compactError : undefined}
                    toolClocks={toolClocks}
                    bashCommands={bashCommands}
                    onStopCommand={handleStopCommand}
                  />
                );
                if (!isVisible) return view;
                return (
                  <div
                    key={`${keyPrefix}-${messageKey}`}
                    data-entry-id={entryIds[idx]}
                    data-slot-index={`msg-${idx}`}
                  >
                    {idx === sideChatStartIdx && (
                      <div role="separator" className="my-4 flex items-center gap-3 text-[11px] text-[var(--text-dim)]" style={{ fontFamily: "var(--font-ui)" }}>
                        <span className="h-px flex-1 bg-[var(--border)]" />
                        <span className="min-w-0 text-center">{t("chat.sideChatDivider")}</span>
                        <span className="h-px flex-1 bg-[var(--border)]" />
                      </div>
                    )}
                    {view}
                  </div>
                );
              };

              const renderStreamingProcess = (message: AssistantMessage, key: string) => (
                <MessageView
                  key={key}
                  message={message}
                  isStreaming
                  isProcess
                  toolResults={liveToolResultsMap}
                  questionAnswers={questionState.answers}
                  activeQuestionId={questionState.activeQuestionId}
                  onAnswer={handleChatSend}
                  cwd={messageCwd}
                  onOpenFile={openFileFromSession}
                  onOpenSession={onOpenSession}
                />
              );
              const streamingTimeline = streamingPlan?.timeline && renderStreamingProcess(streamingPlan.timeline, "streaming-process-view");

              const renderGroup = (group: ChatGroup) => {
                if (!("kind" in group)) return renderMessage(group.idx, group.options);
                const { firstIdx, boundaryIdx, endIdx, finalAssistantIdx, processStartIdx, processMessages,
                  revealProcess, steered, isLiveTail, streamingOnly } = group;
                const streamingProcess = isLiveTail ? streamingParts.processMessage : null;
                const turnStartTime = streamingOnly && !Number.isFinite(group.turnStartTime)
                  ? streamingProcess?.timestamp : group.turnStartTime;
                const processDurationSeconds = streamingOnly
                  ? elapsedProcessSeconds(turnStartTime, streamingProcess?.completedAt) : group.processDurationSeconds;
                const finalAnswerMessage = completedAssistantParts[finalAssistantIdx]?.answerMessage;
                let processToolCount = group.processToolCount;
                const processViews = processMessages.map(({ idx, options }) => renderMessage(idx, options));
                if (isLiveTail && streamingParts.processMessage) {
                  processToolCount += countToolCallBlocks(streamingParts.processMessage.content ?? []);
                  if (streamingTimeline) processViews.push(streamingTimeline);
                }

                const hasLiveAnswer = Boolean(finalAnswerMessage || streamingParts.answerMessage);
                const liveProcessActive = isLiveProcessActivity(
                  isLiveTail,
                  streamState.isStreaming,
                  streamingAssistant,
                  agentPhase,
                  hasLiveAnswer,
                  isCompacting,
                );
                // Once the answer streams every step has finished, so the header already says what the turn did.
                const answeringLive = !finalAnswerMessage && isLiveTail && Boolean(streamingParts.answerMessage) && !liveProcessActive;
                const activeStepSummary = latchedLiveProcessSummary(
                  streamingOnly
                    ? liveProcessSummary(streamingParts.processMessage, agentPhase, liveToolResultsMap, t, isCompacting)
                    : liveProcessSummary(streamingAssistant, agentPhase, liveToolResultsMap, t, isCompacting, completedAssistantParts[finalAssistantIdx]?.processMessage),
                  liveProcessActive,
                  liveProcessSummaryRef,
                  t("chat.thinking"),
                  isCompacting ? t("chat.compacting") : null,
                );
                let activityLabel: string | null = null;
                if (finalAnswerMessage) {
                  activityLabel = formatTurnActivity(
                    writtenFilesByAssistantIndex.get(finalAssistantIdx)?.length ?? 0,
                    turnActivityByAssistantIndex.get(finalAssistantIdx),
                    t,
                  );
                } else if (!streamingOnly && !liveProcessActive) {
                  const meta = isLiveTail && streamingParts.processMessage
                    ? getLiveProcessTurnMeta(boundaryIdx, streamingParts.processMessage)
                    : processTurnMetaByBoundary.get(boundaryIdx);
                  // An interrupted or failed turn has no footer, so its duration stays in the header.
                  activityLabel = formatTurnActivity(
                    meta?.writtenFileCount ?? 0,
                    meta?.activity,
                    t,
                    answeringLive || steered ? undefined : processDurationSeconds,
                  ) || null;
                }
                return (
                  <div
                    key={`process-group-${messageKeys[firstIdx]}`}
                    data-entry-id={streamingOnly ? undefined : entryIds[processStartIdx]}
                    data-tail-process={endIdx === messages.length ? "" : undefined}
                  >
                    <ProcessDetailsGroup
                      messageCount={streamingOnly ? 1 : processViews.length}
                      toolCallCount={processToolCount}
                      durationSeconds={!streamingOnly && (finalAnswerMessage || answeringLive || steered) ? undefined : processDurationSeconds}
                      activityLabel={activityLabel}
                      startTime={turnStartTime}
                      defaultExpanded={streamingOnly || (!finalAnswerMessage && endIdx === messages.length)}
                      reveal={revealProcess}
                      isMobile={isMobile}
                      plan={(isLiveTail ? streamingPlan?.plan : undefined) ?? group.plan}
                      isCompacting={isLiveTail && isCompacting}
                      activeStepSummary={activeStepSummary}
                      isStreaming={liveProcessActive}
                      t={t}
                    >
                      {processViews}
                    </ProcessDetailsGroup>
                  </div>
                );
              };
              // Count rendered groups, not raw live-turn messages: expanding the
              // window after a locate prepends content above the aligned target.
              const range = getChatMountRange(groups.length, outlineTargetIndex, unmountedNewerCount, mountLimit);
              const { startIndex, endIndex } = range;
              mountedRangeRef.current = range;
              const hasMore = startIndex > 0 || hasEarlierMessages;
              return (
                <>
                  {hasMore && (
                    <button
                      type="button"
                      ref={sentinelRef}
                      onClick={triggerLoadEarlier}
                      className="w-full cursor-pointer py-3 text-center text-xs text-text-muted transition-colors hover:text-text focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--text)]"
                    >
                      {t("chat.loadEarlier")}
                    </button>
                  )}
                  {groups.slice(startIndex, endIndex).map(renderGroup)}
                  {endIndex < groups.length && (
                    <div ref={newerSentinelRef} className="py-3 text-center text-xs text-text-muted" />
                  )}
                </>
              );
            })()}
            {!locateEntryId && !unmountedNewerCount && (
              <TurnScrollAnchor key={messageKeys[lastBoundaryIdx]} content={messageContentRef} following={isNearBottomRef}
                scrollToMessage={scrollToMessage} boundary={lastBoundaryIdx} answer={lastAnswerIdx}
                streaming={Boolean(streamState.isStreaming && streamingParts.answerMessage)} />
            )}
            {streamState.isStreaming && streamingParts.answerMessage && (
              <MessageView message={streamingParts.answerMessage} isStreaming toolResults={liveToolResultsMap} questionAnswers={questionState.answers} activeQuestionId={questionState.activeQuestionId} onAnswer={handleChatSend} cwd={messageCwd} onOpenFile={openFileFromSession} onOpenSession={onOpenSession} />
            )}
            {/* create_routine waits on this card, inline where its tool call is (like a permission prompt). */}
            {routineApproval?.card && (
              <RoutineApprovalCard
                key={routineApproval.id}
                card={routineApproval.card}
                onApprove={() => void respondToExtensionUi(routineApproval, { confirmed: true })}
                onDecline={() => void respondToExtensionUi(routineApproval, { cancelled: true })}
              />
            )}
            {streamState.isStreaming && streamingAssistant && !streamingParts.processMessage && !currentTurnHasVisibleOutput && (
              <StreamSilenceNotice message={streamingAssistant} />
            )}

            {agentRunning && !hasStreamingContent && !currentTurnHasVisibleOutput && !streamingParts.processMessage && (
              <ActivityPulse label={t("chat.agentWorking")} />
            )}

            {bashRunning && !pendingBash && !currentTurnHasVisibleOutput && !streamingParts.processMessage && (
              <ActivityPulse label={t("chat.agentWorking")} />
            )}

            {/* During a run the live process row already says "compacting"; this covers a manual /compact while idle. */}
            {isCompacting && !sessionBusy && !streamState.isStreaming && <CompactionActivity t={t} />}

            {pendingBash && (
              <MessageView
                key={pendingBash.startedAt}
                isStreaming
                message={{
                  role: "bashExecution",
                  command: pendingBash.command,
                  output: pendingBash.liveOutput ?? "",
                  excludeFromContext: pendingBash.excludeFromContext,
                  timestamp: pendingBash.startedAt,
                } as BashExecutionMessage}
                sessionId={session?.id ?? sessionIdRef.current ?? undefined}
                onOpenSession={onOpenSession}
                expandOutput
              />
            )}

            {pendingImage && (
              <PendingGeneratedImage prompt={pendingImage.prompt} size={pendingImage.size} width={pendingImage.width} height={pendingImage.height} previewUrl={pendingImage.previewUrl} />
            )}

            </div>
          </div>
        </div>
        {showScrollBottom && !pendingScrollRestore && (
          <button
            type="button"
            onClick={() => {
              outlineJumpControllerRef.current?.abort();
              setPendingOutlineJump(null);
              setPendingSearchScroll(null);
              resetToTailWindow();
              isNearBottomRef.current = true;
              requestAnimationFrame(scrollToLatest);
            }}
            className="absolute bottom-3 right-5 z-30 inline-flex h-7 w-7 items-center justify-center border border-[var(--border-strong)] bg-[var(--bg)] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] active:bg-[var(--bg-selected)] hover:text-[var(--text)] focus-visible:outline-2 focus-visible:outline-[var(--text)]"
            title={t("chat.scrollToBottom")}
            aria-label={t("chat.scrollToBottom")}
          >
            <Icon size={13}>
              <path d="m7 10 5 5 5-5" />
            </Icon>
          </button>
        )}
        {isMobile && isVisiblePane && (
          <MobileOutlineSync
            sessionId={session?.id ?? sessionIdRef.current}
            leafId={activeLeafId}
            outlineRevision={outlineRevision}
            scrollContainer={scrollContainerRef}
            contentContainer={messageContentRef}
            loadedEntryIds={entryIds}
            onJumpToEntry={jumpToOutlineEntry}
            onChange={onOutlineViewChange}
          />
        )}
        {!isVisiblePane || isMobile || pendingScrollRestore ? null : (
          <ChatMinimap
            sessionId={session?.id ?? sessionIdRef.current}
            leafId={activeLeafId}
            outlineRevision={outlineRevision}
            scrollContainer={scrollContainerRef}
            contentContainer={messageContentRef}
            loadedEntryIds={entryIds}
            onJumpToEntry={jumpToOutlineEntry}
          />
        )}
        </>}
      </div>

      {forkFolderOpen && (
        <DirectoryPicker
          busy={forkFolderBusy}
          error={forkFolderError}
          onCancel={() => setForkFolderOpen(false)}
          onSelect={(cwd) => void forkIntoFolder(cwd)}
        />
      )}
      {quoteSelectionEnabled && isVisiblePane && (
        <QuoteSelectionPopover
          messageContentRef={messageContentRef}
          scrollContainerRef={scrollContainerRef}
          ownChatInputRef={ownChatInputRef}
          onAskInSideChat={onAskInSideChat ? handleQuotedSideChat : undefined}
          extensionUiOpen={extensionUiOpen}
          unlockAudio={unlockAudio}
        />
      )}

      <div className="relative flex min-h-0 flex-col">
        {isEmptyNew && (
          // The new-session page: the Pi Web wordmark, then the update notice (when there is one).
          <div className="empty-hero-anchor mx-auto mb-6 select-none text-center" style={{ maxWidth: "var(--chat-content-max-width, 820px)", padding: "0 16px" }}>
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 82 32" width="82" height="32" fill="currentColor" role="img" aria-label="Pi Web" style={{ color: "var(--text)", display: "block", margin: "0 auto" }}>
              <path d="M0 0H24V16H16V8H0ZM0 8H8V16H16V24H8V32H0ZM24 16H32V32H24ZM44 16H46V26H44ZM46 26H48V32H46ZM48 22H50V26H48ZM50 26H52V32H50ZM52 16H54V26H52ZM60 16H68V18H60ZM58 18H60V30H58ZM60 22H66V24H60ZM60 30H68V32H60ZM72 16H80V18H74V22H80V24H74V30H80V32H72ZM80 18H82V22H80ZM80 24H82V30H80Z" />
            </svg>
            <AppUpdateNotice />
          </div>
        )}
        {composerStack}
      </div>
      {isEmptyNew && <div className="min-h-0 flex-1" />}
    </div>
    </TurnFilesContext.Provider>
    </MessageNoticeContext.Provider>
    </MarkdownSessionContext.Provider>
  );
}

export const MemoizedChatWindow = memo(ChatWindow);

// Toast 整体高度上限；文本区高度上限 = 整体上限 - 上下 padding(14*2) - 上下边框(1*2)
const NOTICE_MAX_HEIGHT_PX = 500;
const NOTICE_TEXT_MAX_HEIGHT_PX = NOTICE_MAX_HEIGHT_PX - 20;

function NoticeIcon({ type }: { type: NoticeItem["type"] }) {
  if (type === "success") {
    return (
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--success)" strokeWidth="2" strokeLinecap="square" strokeLinejoin="miter" style={{ flexShrink: 0, marginTop: 2 }}>
        <path d="M20 6 9 17l-5-5" />
      </svg>
    );
  }
  if (type === "error") {
    return (
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--danger)" strokeWidth="2" strokeLinecap="square" strokeLinejoin="miter" style={{ flexShrink: 0, marginTop: 2 }}>
        <circle cx="12" cy="12" r="10" />
        <line x1="15" y1="9" x2="9" y2="15" />
        <line x1="9" y1="9" x2="15" y2="15" />
      </svg>
    );
  }
  if (type === "warning") {
    return (
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--warning)" strokeWidth="2" strokeLinecap="square" strokeLinejoin="miter" style={{ flexShrink: 0, marginTop: 2 }}>
        <circle cx="12" cy="12" r="10" />
        <line x1="12" y1="8" x2="12" y2="12" />
        <line x1="12" y1="16" x2="12.01" y2="16" />
      </svg>
    );
  }
  return null;
}

/** Links in a notice (an MCP sign-in URL) open in a new tab, shown by host: sign-in URLs run to hundreds of characters. */
function NoticeText({ text }: { text: string }) {
  const { t } = useI18n();
  const withLinks = (value: string) => splitNoticeLinks(value).map((part, index) => {
    if (part.kind === "text") return part.text;
    const host = new URL(part.text).host;
    return <a key={index} href={part.text} target="_blank" rel="noopener noreferrer" title={part.text} className="notice-link">{t("chat.noticeOpenLink", { host })}</a>;
  });
  return splitNoticeText(text).map((part, partIndex) => part.kind === "text" ? (
    <Fragment key={partIndex}>{withLinks(part.text)}</Fragment>
  ) : (
    // A terminal QR code (`art`: rows touching, #755) or aligned bar/table block (`mono`: normal line spacing).
    <span
      key={partIndex}
      style={part.kind === "art"
        ? { display: "inline-block", verticalAlign: "top", margin: "4px 0", maxWidth: "100%", overflowX: "auto", whiteSpace: "pre", fontFamily: "var(--font-mono)", lineHeight: 1, color: "var(--text)" }
        : { display: "inline-block", verticalAlign: "top", maxWidth: "100%", overflowX: "auto", whiteSpace: "pre", fontFamily: "var(--font-mono)", color: "var(--text)" }}
    >
      {withLinks(part.text)}
    </span>
  ));
}

// ponytail: matches pi's English "Run /mcp to fix." text; a structured MCP status event would replace this.
const MCP_NOTICE_PATTERN = /^MCP servers need attention|\/mcp\b/;

/** A mouse over a notice or keyboard focus in it holds the countdown; a click or tap leaves focus too, but holds nothing. */
export function noticeHoldHandlers(id: string, setHeld: Dispatch<SetStateAction<string | null>>): HTMLAttributes<HTMLElement> {
  // The pointer may already rest on another notice.
  const release = () => setHeld((held) => held === id ? null : held);
  return {
    onPointerEnter: (event) => { if (isMousePointer(event)) setHeld(id); },
    onPointerLeave: (event) => { if (!event.currentTarget.querySelector(":focus-visible")) release(); },
    onFocus: (event) => { if (event.target.matches(":focus-visible")) setHeld(id); },
    onBlur: (event) => { if (!event.currentTarget.matches(":hover")) release(); },
  };
}

export function NoticeShelf({ notices, floating = false, onPauseChange, onDismiss, onOpenMcpSettings }: { notices: NoticeItem[]; floating?: boolean; onPauseChange: Dispatch<SetStateAction<string | null>>; onDismiss: (id: string) => void; onOpenMcpSettings?: () => void }) {
  const { t } = useI18n();
  if (notices.length === 0) return null;
  return (
    <div
      className="notice-shelf-root"
      style={{
        display: "flex",
        flexDirection: "column",
        // Right-anchored: every toast's right edge aligns here, widths extend leftward
        alignItems: "flex-end",
        marginBottom: floating ? 0 : 10,
      }}
    >
      {notices.map((notice, index) => (
        <div
          key={notice.id}
          className="notice-shelf-item"
          {...noticeHoldHandlers(notice.id, onPauseChange)}
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: 8,
            minHeight: 34,
            height: "auto",
            maxHeight: NOTICE_MAX_HEIGHT_PX,
            pointerEvents: "auto",
            marginBottom: index === notices.length - 1 ? 0 : 6,
            overflow: "hidden",
            border: "1px solid var(--border-strong)",
            background: "var(--bg)",
            color: "var(--text)",
            width: "fit-content",
            maxWidth: "min(100%, 540px)",
            fontSize: 12,
            lineHeight: 1.45,
            animation: notice.exiting
              ? "notice-shelf-out var(--motion-fast) var(--ease-out) forwards"
              : "notice-shelf-in var(--motion-base) var(--ease-out) backwards",
            padding: "8px 12px",
          }}
        >
          <NoticeIcon type={notice.type} />
          <span
            tabIndex={0}
            style={{ minWidth: 0, maxWidth: "100%", maxHeight: NOTICE_TEXT_MAX_HEIGHT_PX, overflowY: "auto", whiteSpace: "pre-line", wordBreak: "break-word" }}
          >
            <NoticeText text={notice.message} />
            {onOpenMcpSettings && MCP_NOTICE_PATTERN.test(splitNoticeLinks(notice.message).filter((part) => part.kind === "text").map((part) => part.text).join("")) && (
              <>
                {" "}
                <button type="button" onClick={onOpenMcpSettings} className="notice-link">
                  {t("mcp.openSettings")}
                </button>
              </>
            )}
          </span>
          {notice.id !== "session-ended" && (
            // The margins keep the 26px button inside the 17px text line.
            <IconButton title={t("i18n.close")} style={{ margin: "-4px -8px -5px 0" }} onClick={() => onDismiss(notice.id)}><path d="m6 6 12 12M18 6 6 18" /></IconButton>
          )}
        </div>
      ))}
    </div>
  );
}

/** "Error · reason · View output" above the composer; no retry (docs/ui.md, Session state). */
function RunErrorTray({ reason, onViewOutput }: { reason: string; onViewOutput: () => void }) {
  const { t } = useI18n();
  return (
    <div role="alert" className="composer-attention run-error-tray">
      <span className="run-error-tag">{t("chat.errorTag")}</span>
      <span className="run-error-reason" title={reason}>{reason}</span>
      <ConfigButton variant="ghost" size="small" onClick={onViewOutput}>{t("chat.viewOutput")}</ConfigButton>
    </div>
  );
}

type ExtensionDialogRequest = Extract<ExtensionUiRequest, { method: "select" | "confirm" | "input" | "editor" }>;

function getExtensionDialogSummary(request: ExtensionDialogRequest): string | undefined {
  if (request.method === "select" && request.options.length > 0) return stripAnsi(request.options[0]);
  if (request.method === "confirm") {
    const firstLine = stripAnsi(request.message).split("\n").find((line) => line.trim());
    return firstLine?.trim();
  }
  return undefined;
}

function ExtensionCollapsedBar({ title, summary, children, onExpand, style }: {
  title: string; summary?: string | null; children?: React.ReactNode; onExpand: () => void; style?: React.CSSProperties;
}) {
  const { t } = useI18n();
  return (
    <button type="button" onClick={onExpand} aria-expanded={false} className="popover-surface extension-collapsed-bar" style={style}>
      <span className="extension-collapsed-tag">{t("chat.extensionPending")}</span>
      <span className="extension-collapsed-title">{title}</span>
      {summary && <span className="extension-collapsed-summary">{summary}</span>}
      {children}
      <span className="extension-collapsed-action">{t("chat.extensionExpand")}</span>
    </button>
  );
}

export function ExtensionDialog({
  request,
  onRespond,
  onCollapsedChange,
}: {
  request: ExtensionDialogRequest;
  onRespond: (request: ExtensionDialogRequest, response: { value: string } | { confirmed: boolean } | { cancelled: true }) => void;
  onCollapsedChange: (collapsed: boolean) => void;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState(request.method === "editor" ? stripAnsi(request.prefill ?? "") : "");
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => onCollapsedChange(collapsed), [collapsed, onCollapsedChange]);
  const [now, setNow] = useState(() => Date.now());
  const focusFirstOption = useCallback((element: HTMLDivElement | null) => element?.focus(), []);
  const summary = getExtensionDialogSummary(request);
  const remainingSeconds = request.expiresAt === undefined
    ? null
    : Math.max(0, Math.ceil((request.expiresAt - now) / 1000));

  useEffect(() => {
    if (request.expiresAt === undefined) return;
    // The server closes expired requests via extension_ui_closed.
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [request.expiresAt]);

  const countdown = remainingSeconds !== null && (
    <span style={{ fontSize: 11, color: "var(--text-dim)", whiteSpace: "nowrap", flexShrink: 0 }}>
      {t("chat.extensionExpiresIn", { seconds: remainingSeconds })}
    </span>
  );

  const submitValue = () => {
    if (request.method === "confirm") {
      onRespond(request, { confirmed: true });
    } else {
      onRespond(request, { value });
    }
  };

  return (
    <div
      onKeyDown={(event) => {
        if (event.key !== "Escape" || isImeComposing(event)) return;
        event.preventDefault();
        event.stopPropagation();
        onRespond(request, { cancelled: true });
      }}
      // Docked above the composer, its width (docs/ui.md, Modal dialogs: pane-scoped, not modal).
      className="composer-attention"
    >
      {collapsed ? (
        <ExtensionCollapsedBar title={stripAnsi(request.title)} summary={summary} onExpand={() => setCollapsed(false)}>
          {countdown}
        </ExtensionCollapsedBar>
      ) : (
      <div
        role="dialog"
        aria-label={stripAnsi(request.title)}
        className="extension-dialog extension-dialog-docked"
      >
        <div className="extension-dialog-header">
          <div className="extension-dialog-heading">
            <strong>{stripAnsi(request.title)}</strong>
            <span>
              {t("chat.extensionRequest")}
              {countdown}
            </span>
          </div>
          <button
            type="button"
            className="ghost-icon-button"
            onClick={() => setCollapsed(true)}
            aria-expanded={true}
            title={t("chat.extensionCollapse")}
            aria-label={t("chat.extensionCollapse")}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
        </div>

        <div className="extension-dialog-body">
          {request.method === "confirm" && (
            <MarkdownBody>{stripAnsi(request.message)}</MarkdownBody>
          )}
          {request.method === "select" && (
            <div
              onKeyDown={(event) => {
                if (isImeComposing(event) || !["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft", "Home", "End"].includes(event.key)) return;
                const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[data-extension-option]"));
                const index = buttons.indexOf(event.target as HTMLElement);
                if (index < 0) return;
                event.preventDefault();
                const next = event.key === "Home" ? 0
                  : event.key === "End" ? buttons.length - 1
                  : (index + (event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
                buttons[next].focus({ preventScroll: true });
                buttons[next].scrollIntoView({ block: "nearest" });
              }}
              className="extension-options"
            >
              {request.options.map((option, index) => (
                <div
                  key={option}
                  role="button"
                  tabIndex={0}
                  data-extension-option
                  aria-label={stripAnsi(option)}
                  ref={index === 0 ? focusFirstOption : undefined}
                  className="extension-option"
                  onClick={() => onRespond(request, { value: option })}
                  onKeyDown={(event) => {
                    if (isImeComposing(event) || (event.key !== "Enter" && event.key !== " ")) return;
                    event.preventDefault();
                    onRespond(request, { value: option });
                  }}
                >
                  <div inert>
                    <MarkdownBody>{stripAnsi(option)}</MarkdownBody>
                  </div>
                </div>
              ))}
            </div>
          )}
          {request.method === "input" && (
            <input
              autoFocus
              className="models-input"
              value={value}
              placeholder={request.placeholder === undefined ? undefined : stripAnsi(request.placeholder)}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeComposing(e)) submitValue();
              }}
            />
          )}
          {request.method === "editor" && (
            <textarea
              autoFocus
              className="models-input extension-editor"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !isImeComposing(e)) submitValue();
              }}
            />
          )}
        </div>

        <div className="models-dialog-footer extension-dialog-footer">
          <span className="extension-dialog-hint">{t(request.method === "select" ? "chat.extensionHintSelect" : "chat.extensionHintEsc")}</span>
          <ConfigButton
            variant="secondary"
            autoFocus={request.method === "confirm" || (request.method === "select" && request.options.length === 0)}
            onClick={() => onRespond(request, { cancelled: true })}
          >
            {t("chat.cancel")}
          </ConfigButton>
          {request.method === "confirm" ? (
            <ConfigButton variant="primary" onClick={submitValue}>{t("chat.confirm")}</ConfigButton>
          ) : request.method !== "select" ? (
            <ConfigButton variant="primary" onClick={submitValue}>{t("chat.submit")}</ConfigButton>
          ) : null}
        </div>
      </div>
      )}
    </div>
  );
}

type ExtensionCustomRequest = Extract<ExtensionUiRequest, { method: "custom" }>;

export function ExtensionCustomPanel({
  request,
  onInput,
  onCollapsedChange,
}: {
  request: ExtensionCustomRequest;
  onInput: (request: ExtensionCustomRequest, data: string) => void;
  onCollapsedChange: (collapsed: boolean) => void;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const showExtraKeys = useTerminalExtraKeysVisible();
  const { modifiers, consumeModifiers, toggleModifier } = useTerminalModifiers();
  const sendExtraKey = (key: TerminalExtraKey) => onInput(request, terminalExtraKeySequence(key, consumeModifiers(), false));
  const sendInput = (data: string) => onInput(request, applyTerminalModifiers(data, consumeModifiers()));
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => onCollapsedChange(collapsed), [collapsed, onCollapsedChange]);
  const displayLines = normalizeCustomPanelLines(request.lines);
  const summary = displayLines.map(stripAnsi).find((line) => line.trim())?.trim();

  useEffect(() => {
    if (!collapsed) inputRef.current?.focus();
  }, [collapsed]);

  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 95,
        display: "flex",
        alignItems: collapsed ? "flex-start" : "center",
        justifyContent: "center",
        padding: 20,
        pointerEvents: "none",
      }}
    >
      {collapsed ? (
        <ExtensionCollapsedBar title={t("chat.extensionPanel")} summary={summary} onExpand={() => setCollapsed(false)}
          style={{ pointerEvents: "auto", maxWidth: "min(920px, 100%)" }} />
      ) : (
      <div
        role="dialog"
        onClick={(event) => {
          if (!(event.target as HTMLElement).closest("button")) inputRef.current?.focus();
        }}
        className="models-dialog extension-dialog extension-custom-panel"
        style={{
          pointerEvents: "auto",
          position: "relative",
          width: "min(920px, 100%)",
          maxHeight: "min(760px, 100%)",
        }}
      >
        <textarea
          ref={inputRef}
           aria-label={t("chat.extensionInput")}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          onKeyDown={(event) => {
            if (composingRef.current || isImeComposing(event)) return;
            const data = toTerminalKeyData(event);
            if (!data) return;
            event.preventDefault();
            event.stopPropagation();
            sendInput(data);
          }}
          onInput={(event) => {
            if (composingRef.current || event.nativeEvent.isComposing) return;
            const text = event.currentTarget.value;
            event.currentTarget.value = "";
            if (text) sendInput(text);
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            const input = event.currentTarget;
            queueMicrotask(() => {
              const text = input.value;
              input.value = "";
              if (text) sendInput(text);
            });
          }}
          onPaste={(event) => {
            event.preventDefault();
            const text = event.clipboardData.getData("text");
            if (text) sendInput(asBracketedPaste(text));
          }}
          style={{
            position: "absolute",
            width: 1,
            height: 1,
            padding: 0,
            border: 0,
            opacity: 0,
            pointerEvents: "none",
          }}
        />
        <div className="extension-dialog-header">
          <strong className="extension-dialog-title">{t("chat.extensionPanel")}</strong>
          <div className="extension-dialog-actions">
            <button
              type="button"
              className="ghost-icon-button"
              onClick={() => setCollapsed(true)}
              aria-expanded={true}
              title={t("chat.extensionCollapse")}
              aria-label={t("chat.extensionCollapse")}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
              <path d="m6 9 6 6 6-6" />
            </svg>
            </button>
            <ConfigButton
              variant="ghost"
              size="small"
              // Esc is pi's cancel key, the one extensions listen for (Ctrl+C missed those matching only
              // `escape`, #1974). One that ignores it stays open, so its keys go back to it.
              onClick={() => { onInput(request, "\x1b"); inputRef.current?.focus(); }}
            >
              {t("chat.close")}
            </ConfigButton>
          </div>
        </div>
        <pre className="extension-custom-output"
        >
          <AnsiText text={displayLines.join("\n")} cells />
        </pre>
        {showExtraKeys && <TerminalExtraKeys modifiers={modifiers} onKey={sendExtraKey} onToggleModifier={toggleModifier} />}
      </div>
      )}
    </div>
  );
}
