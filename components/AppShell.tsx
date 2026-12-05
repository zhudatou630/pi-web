"use client";

import { useState, useCallback, useRef, useEffect, useLayoutEffect, useMemo, useSyncExternalStore, Fragment } from "react";
import { isImeComposing } from "@/lib/ime";
import { errorMessage } from "@/lib/errors";
import { useRouter, useSearchParams } from "next/navigation";
import dynamic from "next/dynamic";
import { deleteRefusalText, SessionSidebar } from "./SessionSidebar";
import { ChatWindow } from "./ChatWindow";
import { ChatTabBar, type SessionMarkers } from "./ChatTabBar";
import {
  openSessionInNewTab,
  openSessionPreview,
  pinSessionTab,
  revealSessionPane,
  switchSessionInPlace,
  chatTabPane,
  chatTabsInPane,
  mergeChatTabPanes,
  openDraftInTabs,
  closeChatTab,
  closeChatTabs,
  moveChatTab,
  getDraftTabTitle,
  chatTabMountKey,
  chatTabCwd,
  promoteDraftToSession,
  mergeCatalogRow,
  type ChatPane,
  type ChatTabItem,
} from "@/lib/chat-tab-state";
import type { ChatScrollPosition } from "@/lib/chat-scroll-position";
import type { ContextBreakdown } from "@/lib/context-breakdown";
import { FileViewer, type FileReveal, type FileSelectionAttachment } from "./FileViewer";
import { DirectoryPicker } from "./DirectoryPicker";
import { ConfigButton } from "./SettingsUi";
import { TabBar, type Tab } from "./TabBar";
import { FILE_TABS_KEY, fileTabChanges, getAdjacentTabId, mergeFileViewerStates, movePanelTab, openFileTab, orderPanelTabs, PANEL_TAB_ORDER_KEY, pinFileTab, replacePanelTabId, restoreFileTabs, restorePanelTabOrder, serializeFileTabs, saveFileViewerState } from "./file-tab-state";
import { ProjectTrustDialog } from "./ProjectTrustDialog";
import { BranchNavigator, BranchTreeList, hasSessionBranches } from "./BranchNavigator";
import { SessionMenu } from "./SessionMenu";
import { AgentsTopBarButton } from "./TopBarContext";
import { hasBlockedSession } from "@/lib/session-status";
import { ChangesView, FilesView, PanelAddMenu, type ChangesScope, type PanelView, type PanelWorktreeInfo } from "./PanelViews";
import type { FileExplorerHandle } from "./FileExplorer";
import { InfoDialog } from "./InfoDialog";
import { MobileOutlineList, type MobileOutlineView } from "./MobileChatNav";
import { SystemPromptPanel } from "./SystemPromptPanel";
import { ToolDefinitionsDialog } from "./ToolDefinitionsPanel";
import { AgentSessionPanel } from "./AgentSessionPanel";
import { ContextMeter } from "./ContextMeter";
const loadSettingsPanel = () => import("./SettingsPanel").then((m) => m.SettingsPanel);
const loadRoutinesView = () => import("./RoutinesView").then((m) => m.RoutinesView);
const loadNotesView = () => import("./NotesView").then((m) => m.NotesView);
const SettingsPanel = dynamic(loadSettingsPanel, { ssr: false });
const RoutinesView = dynamic(loadRoutinesView, { ssr: false });
const NotesView = dynamic(loadNotesView, { ssr: false });

function prefetchSettings(cwd: string | null) {
  void loadSettingsPanel().catch(() => {});
  prefetchSettingsData(cwd);
}

function prefetchSidebarRoutines(event: React.SyntheticEvent) {
  if (event.target instanceof Element && event.target.closest("button.sidebar-nav-item[aria-pressed]")) {
    void loadRoutinesView().catch(() => {});
  }
}

const prefetchNotes = () => { void loadNotesView().catch(() => {}); };

// xterm (~80 KB gzip) loads only once a terminal tab exists; the placeholder is
// the panel's own dark surface, so opening one does not flash the light theme.
const TerminalPanel = dynamic(() => import("./TerminalPanel").then((module) => module.TerminalPanel), {
  ssr: false,
  loading: () => <div className="terminal-panel" />,
});
import { newTerminalTab, restoreTerminalTabs, TERMINAL_TABS_KEY, type TerminalTab } from "./terminal-tab-state";
import { useI18n } from "@/hooks/useI18n";
import { useConfirm } from "@/hooks/useConfirm";
import { dropFileDrafts, endFileDraft, getFileDraft, isFileDraftDirty, moveFileDrafts } from "@/lib/file-drafts";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useTheme } from "@/hooks/useTheme";
import { useViewportHeight } from "@/hooks/useViewportHeight";
import { useResizablePanel } from "@/hooks/useResizablePanel";
import { useAudio } from "@/hooks/useAudio";
import { useOpenSessionLeases } from "@/hooks/useOpenSessionLeases";
import { copyText } from "@/lib/clipboard";
import { sendAgentCommand as postAgentCommand } from "@/lib/agent-client";
import type { CacheKeepaliveStatus } from "@/lib/cache-keepalive";
import { encodeFilePathForApi, getFileName, getRelativeFilePath, joinFilePath, normalizeFilePathSlashes } from "@/lib/file-paths";
import { CHAT_WORKSPACE_STORAGE_KEY, restoreChatWorkspace, serializeChatWorkspace } from "@/lib/chat-workspace-state";
import { getForkSessionName, getSessionDisplayTitle } from "@/lib/session-display-title";
import { getSideChatName } from "@/lib/side-chat";
import { countFaviconUnread, syncFaviconBadge } from "@/lib/favicon-badge";
import { claimDoneChime } from "@/lib/done-chime";
import { downloadBlob, prefersShareSheet, shareProducedFile } from "@/lib/save-file";
import { buildAtMentionText, buildFileAtMentionsText } from "@/lib/file-fuzzy";
import {
  claimExtensionAttentionNotification,
  shouldShowBrowserNotification,
  showBrowserNotification,
  subscribeNotificationPermission,
} from "@/lib/browser-notifications";
import { setupPushSubscription } from "@/lib/push-client";

function pathForChatMention(path: string, sourceCwd?: string, targetCwd?: string | null): string {
  if (!sourceCwd || !targetCwd) return path;
  const source = normalizeFilePathSlashes(sourceCwd).replace(/\/$/, "");
  const target = normalizeFilePathSlashes(targetCwd).replace(/\/$/, "");
  if (source === target || path.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(path)) return path;
  return joinFilePath(sourceCwd, path);
}
import { getInitialNavigation, withoutCwdParameter } from "@/lib/initial-navigation";
import { missingCwdFromBody } from "@/lib/missing-cwd";
import type { MessageKey } from "@/lib/i18n/types";
import { clearDraft, discardSessionDraft, getDraft, rekeyDraft } from "@/lib/draft-store";
import { workspaceKeyOf } from "@/lib/workspace-key";
import { shouldAdoptSessionCwd } from "@/lib/explorer-cwd";
import { PINNED_CWDS_STORAGE_KEY, loadPinnedCwds, savePinnedCwds } from "@/lib/pinned-cwds";
import {
  getDefaultRightPanelWidth,
  getChatSplitRatioBounds,
  getRightPanelMaxWidth,
  getSidebarMaxWidth,
  getPanelTransitionMs,
  CHAT_SPLIT_MIN_WIDTH,
  isPanelResizing,
  PANEL_RESIZE_END_EVENT,
  RIGHT_PANEL_FALLBACK_WIDTH,
  RIGHT_PANEL_MAX_WIDTH,
  RIGHT_PANEL_MIN_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from "@/lib/panel-layout";
import { CopyGlyph } from "./CopyGlyph";
import type { BlockingExtensionUiRequest, SessionInfo, SessionTreeNode } from "@/lib/types";
import type { ProjectTrustStatus } from "@/lib/api-types";
import type { ChatInputHandle } from "./ChatInput";
import type { SessionStatsInfo } from "@/lib/pi-types";
import { formatModelTiming } from "@/lib/model-timing";
import type { FileViewerState } from "@/lib/file-viewer-state";
import { PRESET_READ_ONLY, type ToolEntry } from "@/lib/tool-presets";
import { indexSessionFamilies, summarizeSubagents, unnamedSideChatNumbers } from "@/lib/session-family";
import { panelChangesScope, panelDockFor, panelDockToggleWidth, panelViewCwd, panelWorktreeFetchCwd, panelWorktreeInfo } from "@/lib/panel-dock";
import { isAutoSessionTitleEnabled } from "@/lib/auto-session-title-preference";
import { getLastSettingsSection, type SettingsSection } from "@/lib/settings-navigation";
import { prefetchSettings as prefetchSettingsData } from "@/lib/settings-cache";
import { formatTokensK } from "@/lib/token-display";
import { iconStroke } from "./iconStroke";
import { isModalDialogOpen } from "./ModalDialog";
import { BrowserPanel, BROWSER_TAB_ID, type BrowserState } from "./BrowserPanel";
import { parsePreviewTarget, PREVIEW_OPEN_EVENT } from "@/lib/preview-target";
import { OPEN_ROUTINE_EVENT } from "@/lib/routine-events";

const BROWSER_TAB_KEY = "pi-web:browser-tab";
const PANEL_VIEW_KEY = "pi-web:panel-view";

function restoreBrowserTab(raw: string | null): { url: string; active: boolean; open: boolean } | null {
  try {
    const saved: unknown = JSON.parse(raw ?? "null");
    if (!saved || typeof saved !== "object" || typeof (saved as { url?: unknown }).url !== "string") return null;
    const { url, active, open } = saved as { url: string; active?: unknown; open?: unknown };
    return { url, active: active === true, open: open === true };
  } catch {
    return null;
  }
}

type SessionCopyField = "file" | "id" | "projectDir" | "gitBranch" | "gitWorktree";

const PANEL_DOCK_KEY = "pi-web:panel-dock";
const PANEL_DOCK_WIDTH = 220;
const PANEL_DOCK_STRIP_WIDTH = 20;
/** Below this panel width the docked list starts hidden (the viewer would get too narrow). */
const PANEL_DOCK_MIN_WIDTH = 600;
// A right/middle press (or ctrl-click) on a tab strip acts on that tab (context menu, close);
// only a primary press moves focus to the group.
const isPrimaryPointerPress = (event: React.PointerEvent) => event.button === 0 && !event.ctrlKey;

/**
 * Android's system Back as a close request for a non-dialog overlay (the phone drawer, the
 * full-screen file panel), through Chromium's CloseWatcher, the mechanism <dialog> already gets
 * (docs/ui.md, Modal dialogs). It adds no history entries, so the URL (session, split) and
 * forward/back stay as they are; without CloseWatcher (Firefox) Back still navigates. Returns the
 * cleanup.
 */
function watchCloseRequest(onClose: () => void): () => void {
  const Watcher = (window as unknown as { CloseWatcher?: new () => { onclose: (() => void) | null; destroy: () => void } }).CloseWatcher;
  if (!Watcher) return () => {};
  const watcher = new Watcher();
  watcher.onclose = onClose;
  return () => watcher.destroy();
}

// Below the inline breakpoint of app/globals.css the file panel covers the chat: full screen on
// phones (max-width: 640px), an overlay with a scrim at 641–959px. Back and Escape close it there.
const PANEL_OVERLAY_QUERY = "(max-width: 959px)";
const subscribePanelOverlay = (onChange: () => void) => {
  const query = window.matchMedia(PANEL_OVERLAY_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
};
const getPanelOverlay = () => window.matchMedia(PANEL_OVERLAY_QUERY).matches;
const getServerPanelOverlay = () => false;

const PANEL_VIEW_KEYS: Record<PanelView, MessageKey> = {
  changes: "panel.changes",
  files: "panel.files",
  notes: "panel.notes",
};

const AGENT_PANEL_WIDTH = 420;
// Built-in and mirrored tools that never change a file; any other tool may (#1144).
const READ_ONLY_TOOL_NAMES = new Set([...PRESET_READ_ONLY, "agy_read", "agy_todo"]);
const EXPLORER_REFRESH_MS = 1000;
const MOUNTED_FILE_VIEWERS = 3;
const BRANCH_PANEL_WIDTH = 520;
const SESSION_PANEL_WIDTH = 400;
const DRAFT_TABS_STORAGE_KEY = "pi-chat-draft-tabs";

function filenameFromContentDisposition(header: string | null): string | null {
  if (!header) return null;
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (encoded?.[1]) {
    try {
      return decodeURIComponent(encoded[1]);
    } catch {
      return encoded[1];
    }
  }
  return /filename="([^"]+)"/i.exec(header)?.[1] ?? null;
}

function parkedNewSessionDraftKey(cwd: string): string {
  return `parked-new:${cwd}`;
}

function forgetRequestedCwd(router: ReturnType<typeof useRouter>): void {
  const search = window.location.search.replace(/^\?/, "");
  const next = withoutCwdParameter(search);
  if (next !== search) router.replace(`${window.location.pathname}${next ? `?${next}` : ""}`, { scroll: false });
}

export function AppShell() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [initialNavigation] = useState(() => getInitialNavigation(searchParams));
  const [requestedCwdDismissed, setRequestedCwdDismissed] = useState(false);
  const openRecoveryComposerRef = useRef(false);
  const { locale, t: translate } = useI18n();
  const confirm = useConfirm();
  const isMobile = useIsMobile();
  const panelIsOverlay = useSyncExternalStore(subscribePanelOverlay, getPanelOverlay, getServerPanelOverlay);
  useViewportHeight();
  // Keep browser/PWA theme-color aligned with the workspace header even when
  // Settings is closed and no other useTheme subscriber is mounted.
  useTheme();

  // Subscribe to push once notification permission is granted — including
  // grants made later from Chrome site controls rather than our own prompt.
  useEffect(() => subscribeNotificationPermission((permission) => {
    if (permission === "granted") void setupPushSubscription(locale);
  }), [locale]);
  // Audio ownership lives here (not in ChatWindow) so the completion tone can
  // also fire for tasks finishing in a non-active workspace whose ChatWindow
  // is not mounted. ChatWindow receives the audio callbacks as props.
  const { soundEnabled, onSoundToggle, playDoneSound, unlockAudio, holdAudio, soundEnabledRef } = useAudio();
  const [quoteSelectionEnabled, setQuoteSelectionEnabled] = useState(true);
  useEffect(() => {
    try {
      setQuoteSelectionEnabled(localStorage.getItem("pi-quote-selection-enabled") !== "false");
    } catch {
      // Browser storage is best-effort.
    }
  }, []);
  const handleQuoteSelectionChange = useCallback((enabled: boolean) => {
    setQuoteSelectionEnabled(enabled);
    try {
      localStorage.setItem("pi-quote-selection-enabled", String(enabled));
    } catch {
      // Keep the current page usable when storage is unavailable.
    }
  }, []);
  const notifiedAttentionRequestIdsRef = useRef(new Set<string>());
  const handleBackgroundTaskDone = useCallback((completedSessionIds: string[], since: number) => {
    if (!soundEnabledRef.current) return;
    const openTabSessionIds = new Set(
      chatTabsRef.current
        .filter((tab) => tab.kind === "session" && tab.session)
        .map((tab) => tab.session!.id),
    );
    // An open tab's ChatWindow chimes for its own session.
    const unmounted = completedSessionIds.filter((id) => !openTabSessionIds.has(id));
    if (unmounted.length > 0 && claimDoneChime(unmounted, since).length > 0) {
      playDoneSound();
    }
  }, [playDoneSound, soundEnabledRef]);
  const [selectedSession, setSelectedSession] = useState<SessionInfo | null>(null);
  const [sessionCatalog, setSessionCatalog] = useState<SessionInfo[]>([]);
  const [catalogLoaded, setCatalogLoaded] = useState(false);
  const handleSessionsChange = useCallback((sessions: SessionInfo[]) => {
    setSessionCatalog(sessions);
    setCatalogLoaded(true);
  }, []);
  const [projectPaths, setProjectPaths] = useState<string[]>([]);
  const [pinnedCwds, setPinnedCwds] = useState<string[]>(() => loadPinnedCwds());
  const [projectNameByRoot, setProjectNameByRoot] = useState<ReadonlyMap<string, string>>(() => new Map());
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.storageArea === window.localStorage && (event.key === PINNED_CWDS_STORAGE_KEY || event.key === null)) setPinnedCwds(loadPinnedCwds());
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  const handleUpdatePinnedCwds = useCallback((update: (paths: string[]) => string[]) => {
    // Apply to the stored list, not this tab's copy: another tab may have added a path since.
    const latest = loadPinnedCwds();
    const next = update(latest);
    if (next.length !== latest.length || next.some((path, index) => path !== latest[index])) savePinnedCwds(next);
    setPinnedCwds(next);
  }, []);
  const [homeDir, setHomeDir] = useState("");
  const [worktreeInfo, setWorktreeInfo] = useState<{
    forCwd: string;
    projectRoot: string;
    currentWorktreePath: string | null;
    isTopLevel?: boolean;
    worktrees: { path: string; branch: string | null; isMain: boolean }[];
  } | null>(null);
  const sessionsWithSelection = useMemo(() => {
    if (!selectedSession) return sessionCatalog;
    return [
      ...sessionCatalog.filter((session) => session.id !== selectedSession.id),
      selectedSession,
    ];
  }, [selectedSession, sessionCatalog]);
  // One family pass per session list, shared by the top bar, every pane's dock and the Agents panel.
  const sessionFamilies = useMemo(() => indexSessionFamilies(sessionsWithSelection), [sessionsWithSelection]);
  const activeSessionFamily = selectedSession ? sessionFamilies.get(selectedSession.id) ?? null : null;
  const [runningSessionIds, setRunningSessionIds] = useState<Set<string>>(() => new Set());
  const handleRunningSessionIdsChange = useCallback((ids: Set<string>) => {
    setRunningSessionIds((previous) => {
      if (previous.size === ids.size && [...ids].every((id) => previous.has(id))) return previous;
      return ids;
    });
  }, []);
  const [sessionMarkers, setSessionMarkers] = useState<SessionMarkers>(() => ({ unread: new Set(), awaitingInput: new Set(), error: new Set(), subagentsActive: new Set() }));
  // The sidebar keeps each set's identity until it changes, so reference equality suffices.
  const handleSessionMarkersChange = useCallback((markers: SessionMarkers) => {
    setSessionMarkers((previous) => previous.unread === markers.unread && previous.awaitingInput === markers.awaitingInput && previous.error === markers.error
      && previous.subagentsActive === markers.subagentsActive ? previous : markers);
  }, []);
  // On-screen sessions that finished while the page was hidden also count toward the favicon badge.
  const [finishedWhileHidden, setFinishedWhileHidden] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    const clearIfSeen = () => {
      if (!shouldShowBrowserNotification()) setFinishedWhileHidden((previous) => previous.size ? new Set() : previous);
    };
    document.addEventListener("visibilitychange", clearIfSeen);
    window.addEventListener("focus", clearIfSeen);
    return () => {
      document.removeEventListener("visibilitychange", clearIfSeen);
      window.removeEventListener("focus", clearIfSeen);
    };
  }, []);
  useEffect(() => {
    syncFaviconBadge(
      sessionMarkers.awaitingInput.size,
      sessionMarkers.error.size,
      countFaviconUnread(sessionMarkers.unread, finishedWhileHidden, sessionMarkers.error),
    );
  }, [finishedWhileHidden, sessionMarkers]);
  // The temporary id distinguishes consecutive fresh composers in one cwd.
  const [newSessionCwd, setNewSessionCwd] = useState<string | null>(null);
  const [newSessionDraftId, setNewSessionDraftId] = useState("initial");
  const activeNewSessionDraftKeyRef = useRef<string | null>(null);
  /** The panel's open state when the new-session page folded it; null off that page. */
  const panelBeforeNewPageRef = useRef<boolean | null>(null);
  const newPageDraftKeyRef = useRef<string | null>(null);
  // Drafts left with the file panel open: going back to one keeps the panel instead of folding it.
  const panelOpenDraftKeysRef = useRef(new Set<string>());
  const [initialCwdStatus, setInitialCwdStatus] = useState<"idle" | "validating" | "ready" | "error">(
    () => initialNavigation.requestedCwd ? "validating" : "idle",
  );
  const [initialCwdError, setInitialCwdError] = useState<string | null>(null);
  const [recoveryPickerOpen, setRecoveryPickerOpen] = useState(false);
  const [recoveryPickerBusy, setRecoveryPickerBusy] = useState(false);
  const [recoveryPickerError, setRecoveryPickerError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  // A worktree created or removed on the new-session page: the sidebar reloads its worktree list.
  const bumpSidebarRefresh = useCallback(() => setRefreshKey((key) => key + 1), []);
  const [sessionKey, setSessionKey] = useState(0);
  const sessionScrollPositionsRef = useRef(new Map<string, ChatScrollPosition>());
  const handleSessionScrollPositionChange = useCallback((sessionId: string, position: ChatScrollPosition) => {
    sessionScrollPositionsRef.current.set(sessionId, position);
  }, []);

  // Chat Tabs & Split View State
  const [chatTabs, setChatTabs] = useState<ChatTabItem[]>([]);
  const mountedTabKeys = useRef(new Set<string>());
  const trackMountedTab = useCallback((element: HTMLDivElement | null) => {
    if (!element) return;
    const key = element.dataset.mountKey!;
    mountedTabKeys.current.add(key);
    return () => { mountedTabKeys.current.delete(key); };
  }, []);
  const [draftTabsRestored, setDraftTabsRestored] = useState(false);
  const [chatWorkspaceRestored, setChatWorkspaceRestored] = useState(false);
  const [draftTabsPersistenceFailed, setDraftTabsPersistenceFailed] = useState(false);
  const chatTabsRef = useRef<ChatTabItem[]>([]);
  chatTabsRef.current = chatTabs;
  // The sidebar reload supplies server metadata for the selection and background tabs alike.
  const selectedSessionId = selectedSession?.id;
  useEffect(() => {
    const selected = selectedSessionId && sessionCatalog.find((row) => row.id === selectedSessionId);
    if (selected) setSelectedSession((prev) => prev?.id === selected.id ? mergeCatalogRow(prev, selected) : prev);
  }, [selectedSessionId, sessionCatalog]);
  useEffect(() => {
    const byId = new Map(sessionCatalog.map((row) => [row.id, row]));
    setChatTabs((prev) => {
      let changed = false;
      const next = prev.map((tab) => {
        const full = tab.kind === "session" && byId.get(tab.id);
        if (!full) return tab;
        const session = mergeCatalogRow(tab.session, full);
        const title = getSessionDisplayTitle(full);
        const projectKey = session?.projectKey ?? full.cwd;
        if (session === tab.session && title === tab.title && projectKey === tab.projectKey) return tab;
        changed = true;
        return { ...tab, title, session, projectKey };
      });
      return changed ? next : prev;
    });
  }, [sessionCatalog]);
  const [activeChatTabId, setActiveChatTabId] = useState<string | null>(null);
  const activeChatTabIdRef = useRef<string | null>(null);
  activeChatTabIdRef.current = activeChatTabId;
  const [splitChatTabId, setSplitChatTabId] = useState<string | null>(null);
  const splitChatTabIdRef = useRef<string | null>(null);
  splitChatTabIdRef.current = splitChatTabId;
  const [activeChatPane, setActiveChatPane] = useState<"primary" | "secondary">("primary");
  const activeChatPaneRef = useRef<"primary" | "secondary">("primary");
  activeChatPaneRef.current = activeChatPane;
  const isSplitActiveRef = useRef(false);
  const canSplitChatRef = useRef(false);
  const [chatSplitRatio, setChatSplitRatio] = useState<number>(0.5);
  const chatPanesContainerRef = useRef<HTMLDivElement>(null);
  const splitHeaderRef = useRef<HTMLDivElement>(null);
  const splitDragRef = useRef<{ pointerId: number; ratio: number } | null>(null);
  // Width lives in a ref: a per-pixel state update re-rendered the whole app on every panel-resize frame.
  const chatPanesWidthRef = useRef(CHAT_SPLIT_MIN_WIDTH);
  const splitHandleRef = useRef<HTMLDivElement>(null);
  const [chatPanesWide, setChatPanesWide] = useState(true);
  const openSessionLeaseIds = useMemo(() => {
    if (chatTabs.length === 0) return selectedSession?.id ? [selectedSession.id] : [];
    return chatTabs.flatMap((tab) => (tab.kind === "session" && tab.session ? [tab.session.id] : []));
  }, [chatTabs, selectedSession?.id]);
  useOpenSessionLeases(openSessionLeaseIds);
  const handleDraftChange = useCallback((draftKey: string, value: string, imageCount: number) => {
    const dirty = Boolean(value.trim() || imageCount > 0);
    const title = getDraftTabTitle(value, translate("i18n.newSession"));
    setChatTabs((tabs) => {
      let changed = false;
      const next = tabs.map((tab) => {
        if (tab.kind !== "draft" || tab.newSessionDraftKey !== draftKey || (tab.dirty === dirty && tab.title === title)) return tab;
        changed = true;
        return { ...tab, dirty, title };
      });
      return changed ? next : tabs;
    });
  }, [translate]);

  useEffect(() => {
    try {
      const raw = window.sessionStorage.getItem(DRAFT_TABS_STORAGE_KEY);
      const stored = raw ? JSON.parse(raw) as Array<{ draftKey: string; cwd: string | null; title: string }> : [];
      const restored = stored.flatMap((item): ChatTabItem[] => {
        if (typeof item?.draftKey !== "string" || typeof item?.title !== "string") return [];
        const draft = getDraft(item.draftKey);
        if (!draft) return [];
        return [{
          id: `draft:${item.draftKey}`,
          kind: "draft",
          title: getDraftTabTitle(draft.value, item.title),
          session: null,
          newSessionCwd: typeof item.cwd === "string" ? item.cwd : null,
          newSessionDraftKey: item.draftKey,
          projectKey: typeof item.cwd === "string" ? item.cwd : null,
          dirty: true,
        }];
      });
      if (restored.length > 0) {
        setChatTabs((tabs) => [...tabs, ...restored.filter((item) => !tabs.some((tab) => tab.id === item.id))]);
        if (!initialNavigation.sessionId && !initialNavigation.requestedCwd) {
          const first = restored[0];
          setActiveChatTabId((current) => current ?? first.id);
          setSelectedSession(null);
          setNewSessionCwd(first.newSessionCwd);
          activeNewSessionDraftKeyRef.current = first.newSessionDraftKey;
        }
      }
    } catch {
      // Session storage is best-effort.
    }
    setDraftTabsRestored(true);
  }, [initialNavigation.requestedCwd, initialNavigation.sessionId]);

  useEffect(() => {
    if (!draftTabsRestored) return;
    const stored = chatTabs.flatMap((tab) => (
      tab.kind === "draft" && tab.dirty && tab.newSessionDraftKey
        ? [{ draftKey: tab.newSessionDraftKey, cwd: tab.newSessionCwd, title: tab.title }]
        : []
    ));
    if (stored.length === 0) {
      try { window.sessionStorage.removeItem(DRAFT_TABS_STORAGE_KEY); } catch { /* no drafts to recover */ }
      setDraftTabsPersistenceFailed(false);
      return;
    }
    try {
      window.sessionStorage.setItem(DRAFT_TABS_STORAGE_KEY, JSON.stringify(stored));
      setDraftTabsPersistenceFailed(false);
    } catch {
      setDraftTabsPersistenceFailed(true);
    }
  }, [chatTabs, draftTabsRestored]);
  const [searchTarget, setSearchTarget] = useState<{ sessionId: string; entryId: string; blockIndex?: number } | null>(null);
  const handleSearchTargetHandled = useCallback((target: { sessionId: string; entryId: string }) => {
    setSearchTarget((current) => current === target ? null : current);
  }, []);
  const [explorerRefreshKey, setExplorerRefreshKey] = useState(0);
  const [settingsSection, setSettingsSection] = useState<SettingsSection | null>(null);
  // Routines are a main-area view, a peer of the chat (docs/routines.md). Once opened the
  // view stays mounted while hidden, so an unsaved routine survives a trip to a session.
  // `?routines` / `?routines=<id>` reopen the view after a reload or from a notification.
  const [mainView, setMainView] = useState<"chat" | "routines">(() => initialNavigation.routines !== null ? "routines" : "chat");
  const [routinesOpened, setRoutinesOpened] = useState(() => initialNavigation.routines !== null);
  const [routineOpenRequest, setRoutineOpenRequest] = useState<{ id: string } | null>(() => initialNavigation.routines ? { id: initialNavigation.routines } : null);
  /** The address of the Routines page being shown: the list, or one routine. */
  const showRoutinesInUrl = useCallback((routineId: string | null) => {
    router.replace(routineId ? `?routines=${encodeURIComponent(routineId)}` : "?routines", { scroll: false });
  }, [router]);
  const closeRoutines = useCallback(() => {
    setMainView("chat");
    // Back in the chat, the address names its session again (RoutinesView names its own page).
    router.replace(selectedSessionId ? `?session=${encodeURIComponent(selectedSessionId)}` : window.location.pathname, { scroll: false });
  }, [router, selectedSessionId]);
  // A chat's created-routine chip asks to show that routine (lib/routine-events.ts).
  useEffect(() => {
    const open = (event: Event) => {
      const id = (event as CustomEvent<{ id?: unknown }>).detail?.id;
      if (typeof id !== "string") return;
      setMainView("routines");
      setRoutinesOpened(true);
      setRoutineOpenRequest({ id });
    };
    window.addEventListener(OPEN_ROUTINE_EVENT, open);
    return () => window.removeEventListener(OPEN_ROUTINE_EVENT, open);
  }, []);
  const [routinesHeaderSlot, setRoutinesHeaderSlot] = useState<HTMLElement | null>(null);
  const [modelsRefreshKey, setModelsRefreshKey] = useState(0);
  const [projectTrust, setProjectTrust] = useState<ProjectTrustStatus | null>(null);
  const [projectTrustDialogOpen, setProjectTrustDialogOpen] = useState(false);
  const [projectTrustBusy, setProjectTrustBusy] = useState(false);
  const [projectTrustError, setProjectTrustError] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const desktopSidebarOpenRef = useRef(true);
  const [rightPanelOpen, setRightPanelOpen] = useState(false);
  const [fileWatchEnabled, setFileWatchEnabled] = useState(false);
  const [mobileSidebarReady, setMobileSidebarReady] = useState(false);
  const sidebarWidthRef = useRef(SIDEBAR_DEFAULT_WIDTH);
  const rightPanelWidthRef = useRef(RIGHT_PANEL_FALLBACK_WIDTH);
  const getResponsiveRightPanelWidth = useCallback(
    () => typeof window === "undefined"
      ? RIGHT_PANEL_FALLBACK_WIDTH
      : getDefaultRightPanelWidth(window.innerWidth),
    [],
  );
  const getResponsiveSidebarMaxWidth = useCallback(
    () => typeof window === "undefined"
      ? SIDEBAR_MAX_WIDTH
      : getSidebarMaxWidth({
        viewportWidth: window.innerWidth,
        rightPanelOpen,
        rightPanelWidth: rightPanelWidthRef.current,
      }),
    [rightPanelOpen],
  );
  const getResponsiveRightPanelMaxWidth = useCallback(
    () => typeof window === "undefined"
      ? RIGHT_PANEL_MAX_WIDTH
      : getRightPanelMaxWidth({
        viewportWidth: window.innerWidth,
        sidebarOpen,
        sidebarWidth: sidebarWidthRef.current,
      }),
    [sidebarOpen],
  );
  const sidebarResizer = useResizablePanel({
    ariaLabel: translate("layout.resizeSidebar"),
    cssVariable: "--sidebar-width",
    defaultWidth: SIDEBAR_DEFAULT_WIDTH,
    getMaxWidth: getResponsiveSidebarMaxWidth,
    growthDirection: "right",
    maxWidth: SIDEBAR_MAX_WIDTH,
    minWidth: SIDEBAR_MIN_WIDTH,
    storageKey: "pi-sidebar-width",
    widthRef: sidebarWidthRef,
  });
  const rightPanelResizer = useResizablePanel({
    ariaLabel: translate("layout.resizeFilePanel"),
    cssVariable: "--right-panel-width",
    defaultWidth: RIGHT_PANEL_FALLBACK_WIDTH,
    getDefaultWidth: getResponsiveRightPanelWidth,
    getMaxWidth: getResponsiveRightPanelMaxWidth,
    growthDirection: "left",
    maxWidth: RIGHT_PANEL_MAX_WIDTH,
    minWidth: RIGHT_PANEL_MIN_WIDTH,
    storageKey: "pi-right-panel-width",
    widthRef: rightPanelWidthRef,
  });
  const reclampSidebarWidth = sidebarResizer.reclampWidth;
  const reclampRightPanelWidth = rightPanelResizer.reclampWidth;
  // On mobile the sidebar is an overlay drawer; hide it by default so the chat
  // is visible on load. Runs once the breakpoint resolves after hydration.
  // Mobile drawer actions never overwrite the desktop preference.
  useEffect(() => {
    setSidebarOpen(isMobile ? false : desktopSidebarOpenRef.current);
  }, [isMobile]);
  useEffect(() => {
    setMobileSidebarReady(true);
  }, []);
  useEffect(() => {
    if (!rightPanelOpen) return;
    reclampSidebarWidth();
    reclampRightPanelWidth();
  }, [reclampRightPanelWidth, reclampSidebarWidth, rightPanelOpen]);
  // Connecting the file watcher (EventSource + git diff) during the open
  // animation is a common source of dropped frames. Wait until the panel
  // has settled, then enable live updates.
  useEffect(() => {
    if (!rightPanelOpen) {
      setFileWatchEnabled(false);
      return;
    }

    const panel = rightPanelResizer.panelRef.current;
    let enabled = false;
    const enable = () => {
      if (enabled) return;
      enabled = true;
      setFileWatchEnabled(true);
    };
    if (typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      enable();
      return;
    }

    const onTransitionEnd = (event: TransitionEvent) => {
      if (event.target !== panel) return;
      if (event.propertyName === "width" || event.propertyName === "min-width" || event.propertyName === "transform") {
        enable();
      }
    };
    panel?.addEventListener("transitionend", onTransitionEnd);
    const timeout = window.setTimeout(enable, getPanelTransitionMs(rightPanelWidthRef.current) + 80);
    return () => {
      panel?.removeEventListener("transitionend", onTransitionEnd);
      window.clearTimeout(timeout);
    };
  }, [rightPanelOpen, rightPanelResizer.panelRef]);
  const chatInputRef = useRef<ChatInputHandle | null>(null);
  const newComposerFocusKeyRef = useRef<string | null>(null);
  const [pendingQuotePrompt, setPendingQuotePrompt] = useState<{ sessionId: string; text: string } | null>(null);
  const handlePendingQuotePromptConsumed = useCallback((sessionId: string) => {
    setPendingQuotePrompt((current) => current?.sessionId === sessionId ? null : current);
  }, []);
  const topBarRef = useRef<HTMLDivElement>(null);
  // Branch navigator state — populated by ChatWindow via onBranchDataChange
  const [branchTree, setBranchTree] = useState<SessionTreeNode[]>([]);
  const [branchActiveLeafId, setBranchActiveLeafId] = useState<string | null>(null);
  const [historyMenuOpen, setHistoryMenuOpen] = useState(false);
  const [historyExporting, setHistoryExporting] = useState(false);
  const [sessionForking, setSessionForking] = useState(false);
  const forkInFlightRef = useRef(false);
  const [historyExportError, setHistoryExportError] = useState<string | null>(null);
  const [historyShareReady, setHistoryShareReady] = useState(false);
  const historyExportRunRef = useRef(0);
  const [cacheKeepalive, setCacheKeepalive] = useState<CacheKeepaliveStatus | null>(null);
  const [cacheKeepalivePending, setCacheKeepalivePending] = useState(false);
  const branchDataCacheRef = useRef<Map<string, { tree: SessionTreeNode[]; activeLeafId: string | null; onLeafChange: ((leafId: string | null, anchorEntryId?: string) => void) | undefined }>>(new Map());
  const previousBranchSessionIdsRef = useRef(new Set<string>());
  useEffect(() => {
    const openSessionIds = new Set(openSessionLeaseIds);
    // Only evict removed sessions: a child can report new branches before chatTabs catches up.
    for (const sessionId of previousBranchSessionIdsRef.current) {
      if (!openSessionIds.has(sessionId)) branchDataCacheRef.current.delete(sessionId);
    }
    previousBranchSessionIdsRef.current = openSessionIds;
  }, [openSessionLeaseIds]);
  const [, refreshBranchControls] = useState(0);
  const sendAgentCommand = useCallback(async <T = unknown>(sid: string, command: Record<string, unknown>): Promise<T> => {
    const view = branchDataCacheRef.current.get(sid);
    if (view && !view.onLeafChange) throw new Error(translate("chat.sessionEnded"));
    return postAgentCommand<T>(sid, command);
  }, [translate]);
  const cacheKeepaliveSessionId = historyMenuOpen && selectedSession && !selectedSession.transient ? selectedSession.id : null;
  useEffect(() => {
    setCacheKeepalive(null);
    if (!cacheKeepaliveSessionId) return;
    let cancelled = false;
    sendAgentCommand<CacheKeepaliveStatus>(cacheKeepaliveSessionId, { type: "get_cache_keepalive" })
      .then((status) => { if (!cancelled) setCacheKeepalive(status); })
      .catch(() => { /* the row stays hidden */ });
    return () => { cancelled = true; };
  }, [cacheKeepaliveSessionId, sendAgentCommand]);
  const branchLeafChangeFnRef = useRef<((leafId: string | null, anchorEntryId?: string) => void) | null>(null);
  const sessionHasBranches = hasSessionBranches(branchTree);

  // Session-keyed metadata caches — enables instant flicker-free switching between split panes and tabs
  const sessionStatsCacheRef = useRef<Map<string, SessionStatsInfo>>(new Map());
  const contextUsageCacheRef = useRef<Map<string, { percent: number | null; contextWindow: number; tokens: number | null }>>(new Map());

  const handleBranchDataChange = useCallback((sessionId: string | null, tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: ((leafId: string | null, anchorEntryId?: string) => void) | undefined) => {
    if (sessionId) {
      branchDataCacheRef.current.set(sessionId, { tree, activeLeafId, onLeafChange });
      refreshBranchControls((version) => version + 1);
    }
    if (sessionId !== activeSessionIdRef.current) return;
    setBranchTree(tree);
    setBranchActiveLeafId(activeLeafId);
    branchLeafChangeFnRef.current = onLeafChange ?? null;
  }, []);

  const handleBranchLeafChange = useCallback((leafId: string | null, anchorEntryId?: string) => {
    branchLeafChangeFnRef.current?.(leafId, anchorEntryId);
  }, []);

  const [systemPrompt, setSystemPrompt] = useState<string | null>(null);
  const [systemTools, setSystemTools] = useState<ToolEntry[] | null>(null);
  const [systemInfoLoading, setSystemInfoLoading] = useState(false);
  const systemInfoLoaderRef = useRef<(() => Promise<void>) | null>(null);
  const systemInfoLoadIdRef = useRef(0);
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);
  const filePanelToggleRef = useRef<HTMLButtonElement>(null);
  const agentsAnchorRef = useRef<HTMLElement | null>(null);
  const topPanelRef = useRef<HTMLDivElement>(null);

  const handleSystemPromptChange = useCallback((prompt: string | null) => {
    setSystemPrompt(prompt);
    setSystemInfoLoading(false);
  }, []);

  const handleSystemToolsChange = useCallback((tools: ToolEntry[] | null) => {
    setSystemTools(tools);
  }, []);

  const handleSystemInfoLoaderChange = useCallback((loader: (() => Promise<void>) | null) => {
    systemInfoLoadIdRef.current += 1;
    systemInfoPromiseRef.current = null;
    systemInfoLoaderRef.current = loader;
    setSystemInfoLoading(false);
  }, []);

  // Session stats (tokens + cost) — populated by ChatWindow, displayed in top bar
  const [sessionStats, setSessionStats] = useState<SessionStatsInfo | null>(null);
  const activeSessionIdRef = useRef<string | null>(selectedSession?.id ?? null);
  activeSessionIdRef.current = selectedSession?.id ?? null;
  const handleSessionStatsChange = useCallback((stats: SessionStatsInfo | null) => {
    if (stats === null) return;
    if (stats.sessionId) {
      sessionStatsCacheRef.current.set(stats.sessionId, stats);
    }
    setSessionStats(stats);
  }, []);
  const [copiedSessionField, setCopiedSessionField] = useState<SessionCopyField | null>(null);
  const sessionCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleCopySessionField = useCallback((field: SessionCopyField, value: string) => {
    void copyText(value).then(() => {
      if (sessionCopyTimerRef.current) clearTimeout(sessionCopyTimerRef.current);
      setCopiedSessionField(field);
      sessionCopyTimerRef.current = setTimeout(() => setCopiedSessionField(null), 1400);
    }, () => {});
  }, []);

  useEffect(() => {
    return () => {
      if (sessionCopyTimerRef.current) clearTimeout(sessionCopyTimerRef.current);
    };
  }, []);

  // Context usage — populated by ChatWindow, displayed in top bar
  const [contextUsage, setContextUsage] = useState<{ percent: number | null; contextWindow: number; tokens: number | null } | null>(null);
  const handleContextUsageChange = useCallback((usage: { percent: number | null; contextWindow: number; tokens: number | null } | null) => {
    if (usage === null) return;
    if (activeSessionIdRef.current) {
      contextUsageCacheRef.current.set(activeSessionIdRef.current, usage);
    }
    setContextUsage(usage);
  }, []);

  const syncSessionMetadata = useCallback((sessionId: string) => {
    setSessionStats(sessionStatsCacheRef.current.get(sessionId) ?? null);
    setContextUsage(contextUsageCacheRef.current.get(sessionId) ?? null);
    const cachedBranches = branchDataCacheRef.current.get(sessionId);
    setBranchTree(cachedBranches?.tree ?? []);
    setBranchActiveLeafId(cachedBranches?.activeLeafId ?? null);
    // A split pane that is already showing does not report again when it gains focus.
    branchLeafChangeFnRef.current = cachedBranches?.onLeafChange ?? null;
  }, []);

  useEffect(() => {
    if (!selectedSession) {
      setSessionStats(null);
      setContextUsage(null);
      return;
    }
    syncSessionMetadata(selectedSession.id);
  }, [selectedSession, syncSessionMetadata]);

  // Single active panel — only one dropdown open at a time
  const [activeTopPanel, setActiveTopPanel] = useState<"agents" | "branches" | "session" | "outline" | null>(null);
  // Each pane's dock has its own Agents button: the panel lists the family of the session that
  // opened it, not whichever pane happens to be focused (a keyboard Enter does not move focus).
  const [agentsSessionId, setAgentsSessionId] = useState<string | null>(null);
  const agentsFamily = agentsSessionId ? sessionFamilies.get(agentsSessionId) ?? null : null;
  // Seen here until the session list carries `failureSeen`; other devices get it from that list.
  const [seenFailedAgentIds, setSeenFailedAgentIds] = useState<ReadonlySet<string>>(() => new Set());
  const markFailedAgentsSeen = useCallback((ids: readonly string[]) => {
    if (!ids.length) return;
    setSeenFailedAgentIds((current) => new Set([...current, ...ids]));
    void fetch("/api/sessions", {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ seenFailedAgents: ids.slice(0, 100) }),
    }).catch(() => {});
  }, []);
  const [infoDialog, setInfoDialog] = useState<"system" | "tools" | null>(null);
  // Subagent totals shown beside, never folded into, the parent's own usage.
  const [subagentUsage, setSubagentUsage] = useState<{ sessionId: string; count: number; tokens: number; cost: number } | null>(null);
  const subagentUsageRootId = activeTopPanel === "session"
    && activeSessionFamily?.subagents.length
    && activeSessionFamily.root.id === selectedSession?.id
    ? selectedSession.id
    : null;
  // Refetch when a subagent row changes (new run, or a running one wrote more).
  const subagentUsageKey = subagentUsageRootId
    ? activeSessionFamily!.subagents.map((session) => `${session.id}:${session.modified}`).join()
    : "";
  useEffect(() => {
    if (!subagentUsageRootId) return;
    let cancelled = false;
    void fetch(`/api/sessions/${encodeURIComponent(subagentUsageRootId)}/subagent-usage`, { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((usage) => {
        if (!cancelled && usage) setSubagentUsage({ sessionId: subagentUsageRootId, ...usage });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [subagentUsageRootId, subagentUsageKey]);
  // Context composition, fetched only while the session panel is open. The last result per
  // session is kept so reopening shows segments at once while a refresh runs.
  const contextBreakdownCacheRef = useRef<Map<string, ContextBreakdown>>(new Map());
  const [contextBreakdown, setContextBreakdown] = useState<{ sessionId: string; value: ContextBreakdown } | null>(null);
  const contextBreakdownSessionId = activeTopPanel === "session" ? selectedSession?.id ?? null : null;
  // Reported usage changes once per model response, which is when the composition changes too.
  const contextBreakdownKey = contextUsage?.tokens ?? null;
  useEffect(() => {
    if (!contextBreakdownSessionId) return;
    const cached = contextBreakdownCacheRef.current.get(contextBreakdownSessionId);
    if (cached) setContextBreakdown({ sessionId: contextBreakdownSessionId, value: cached });
    let cancelled = false;
    void fetch(`/api/sessions/${encodeURIComponent(contextBreakdownSessionId)}/context-breakdown`, { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((value: ContextBreakdown | null) => {
        if (!value) return;
        contextBreakdownCacheRef.current.set(contextBreakdownSessionId, value);
        if (!cancelled) setContextBreakdown({ sessionId: contextBreakdownSessionId, value });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [contextBreakdownSessionId, contextBreakdownKey]);
  const [outlineView, setOutlineView] = useState<MobileOutlineView | null>(null);
  // `bottom` (distance from the viewport bottom) replaces `top` for panels that open upward.
  const [topPanelPos, setTopPanelPos] = useState<{ top?: number; bottom?: number; left: number; width: number } | null>(null);

  const closeTopPanel = useCallback((restoreFocus = false) => {
    const panel = activeTopPanel;
    setActiveTopPanel(null);
    if (!restoreFocus || !panel) return;
    requestAnimationFrame(() => {
      // A pick in the Agents panel can move focus to the other pane, leaving the anchor inert or unmounted.
      const anchor = panel === "agents" ? agentsAnchorRef.current : null;
      const trigger = anchor?.isConnected && !anchor.closest("[inert]")
        ? anchor
        : [...document.querySelectorAll<HTMLElement>(`[data-top-panel-trigger="${panel}"]`)]
          .find((candidate) => !candidate.closest("[inert]"));
      (trigger ?? sidebarToggleRef.current)?.focus();
    });
  }, [activeTopPanel]);

  useEffect(() => {
    if (!sessionHasBranches) {
      setActiveTopPanel((panel) => panel === "branches" ? null : panel);
    }
  }, [sessionHasBranches]);

  useEffect(() => {
    if (!agentsFamily?.subagents.length) {
      setActiveTopPanel((panel) => panel === "agents" ? null : panel);
    }
  }, [agentsFamily?.subagents.length]);

  const handleOutlineViewChange = useCallback((view: MobileOutlineView | null) => {
    setOutlineView(view);
    if (!view) setActiveTopPanel((panel) => panel === "outline" ? null : panel);
  }, []);

  const toggleTopPanel = useCallback((panel: "agents" | "branches" | "session" | "outline") => {
    if (isMobile) setSidebarOpen(false);
    setActiveTopPanel((cur) => cur === panel ? null : panel);
  }, [isMobile]);

  // One in-flight load, shared by the menu's prefetch and an explicit open.
  const systemInfoPromiseRef = useRef<Promise<void> | null>(null);
  const loadSystemInfo = useCallback((): Promise<void> => {
    const load = systemInfoLoaderRef.current;
    if (!load) return Promise.resolve();
    if (systemInfoPromiseRef.current) return systemInfoPromiseRef.current;
    const loadId = ++systemInfoLoadIdRef.current;
    setSystemInfoLoading(true);
    const promise: Promise<void> = load().catch((error) => {
      console.error("Failed to load system information:", error);
    }).finally(() => {
      if (systemInfoPromiseRef.current === promise) systemInfoPromiseRef.current = null;
      if (systemInfoLoadIdRef.current === loadId) setSystemInfoLoading(false);
    });
    systemInfoPromiseRef.current = promise;
    return promise;
  }, []);

  const [infoPending, setInfoPending] = useState<"system" | "tools" | null>(null);
  const infoRequestRef = useRef(0);

  // Opens only once the data is loaded, so the dialog animates in with its content already there
  // (like settings) instead of showing "loading" and then swapping. The menu stays open with a
  // spinner on the item while it waits.
  const openInfoDialog = useCallback(async (panel: "system" | "tools") => {
    const requestId = ++infoRequestRef.current;
    const ready = panel === "system" ? systemPrompt !== null : systemTools !== null;
    if (!ready) {
      setInfoPending(panel);
      await loadSystemInfo();
      if (infoRequestRef.current !== requestId) return; // menu closed, or superseded meanwhile
      setInfoPending(null);
    }
    if (isMobile) setSidebarOpen(false);
    setActiveTopPanel(null);
    setHistoryMenuOpen(false);
    setInfoDialog(panel);
  }, [isMobile, loadSystemInfo, systemPrompt, systemTools]);

  const openSessionStatsPanel = useCallback(() => {
    if (isMobile) setSidebarOpen(false);
    setActiveTopPanel((cur) => cur === "session" ? null : "session");
  }, [isMobile]);

  const handleSidebarToggle = useCallback(() => {
    if (isMobile) {
      setActiveTopPanel(null);
    }
    setSidebarOpen((open) => {
      const next = !open;
      if (!isMobile) desktopSidebarOpenRef.current = next;
      return next;
    });
  }, [isMobile]);

  const dismissMobileSidebar = useCallback(() => {
    setSidebarOpen(false);
    requestAnimationFrame(() => sidebarToggleRef.current?.focus());
  }, []);

  useEffect(() => {
    if (!isMobile || !sidebarOpen || !mobileSidebarReady) return;
    const frame = requestAnimationFrame(() => {
      const panel = sidebarResizer.panelRef.current;
      panel?.querySelector<HTMLElement>('[aria-current="page"], button:not(:disabled)')?.focus();
    });
    // Bubbling on window, the last stop: a menu inside the drawer takes its Escape first.
    const handleKeyDown = (event: KeyboardEvent) => {
      // An input method takes its Escape to close the candidate list.
      if (event.key !== "Escape" || event.defaultPrevented || isImeComposing(event) || isModalDialogOpen()) return;
      event.preventDefault();
      dismissMobileSidebar();
    };
    window.addEventListener("keydown", handleKeyDown);
    const stopWatching = watchCloseRequest(dismissMobileSidebar);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown", handleKeyDown);
      stopWatching();
    };
  }, [dismissMobileSidebar, isMobile, mobileSidebarReady, sidebarOpen, sidebarResizer.panelRef]);

  const handleRightPanelToggle = useCallback(() => {
    if (isMobile) {
      setSidebarOpen(false);
      setActiveTopPanel(null);
    }
    setRightPanelOpen((open) => !open);
  }, [isMobile]);

  const closeRightPanel = useCallback((restoreFocus = false) => {
    setRightPanelOpen(false);
    // The toggle may be unmounted (the Routines page on phones): ⋯ is the fallback.
    if (restoreFocus) requestAnimationFrame(() => (filePanelToggleRef.current ?? document.querySelector<HTMLElement>("[data-session-menu-trigger]"))?.focus());
  }, []);

  // Full screen (phones) or an overlay (641–959px), followed across the breakpoint: focus moves in,
  // and Escape and Back close it before they leave the app. Escape bubbles to window last, so a
  // menu, find bar or field inside the panel takes it first (preventDefault).
  const filePanelCoversChat = rightPanelOpen && panelIsOverlay;
  useEffect(() => {
    if (!filePanelCoversChat) return;

    const focusFrame = requestAnimationFrame(() => {
      rightPanelResizer.panelRef.current
        ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
        ?.focus();
    });
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeComposing(event) || isModalDialogOpen()) return;
      event.preventDefault();
      closeRightPanel(true);
    };
    window.addEventListener("keydown", handleKeyDown);
    const stopWatching = watchCloseRequest(() => closeRightPanel(true));
    return () => {
      cancelAnimationFrame(focusFrame);
      window.removeEventListener("keydown", handleKeyDown);
      stopWatching();
    };
  }, [closeRightPanel, filePanelCoversChat, rightPanelResizer.panelRef]);

  useEffect(() => {
    setHistoryMenuOpen(false);
    setHistoryExportError(null);
    setHistoryShareReady(false);
    historyExportRunRef.current += 1; // a late export result belongs to the previous session
  }, [isMobile, selectedSession?.id, newSessionDraftId]);

  useEffect(() => {
    if (activeTopPanel) setHistoryMenuOpen(false);
  }, [activeTopPanel]);

  // Layout effect: a switched panel must never paint one frame at the previous panel's position.
  useLayoutEffect(() => {
    if (!activeTopPanel || !topBarRef.current) return;
    const update = () => {
      const topBarRect = topBarRef.current!.getBoundingClientRect();
      // Agents and (on desktop) branches/session float under their trigger; other panels are full-width sheets.
      if (activeTopPanel === "agents" || activeTopPanel === "session" || (!isMobile && activeTopPanel === "branches")) {
        // Session's trigger is the composer's stats pill (one per chat pane; the clicked one is focused).
        // The collapsed session title shares the trigger name but is not the pill.
        const triggerSelector = `[data-top-panel-trigger="${activeTopPanel}"]`;
        const anchor = activeTopPanel === "agents"
          ? agentsAnchorRef.current
          : document.activeElement?.closest<HTMLElement>(triggerSelector)
            ?? document.querySelector<HTMLElement>(`${triggerSelector}:not([data-collapsed-session-title])`);
        const wantedWidth = activeTopPanel === "agents" ? AGENT_PANEL_WIDTH : activeTopPanel === "session" ? SESSION_PANEL_WIDTH : BRANCH_PANEL_WIDTH;
        const panelWidth = Math.min(wantedWidth, (typeof window !== "undefined" ? window.innerWidth : 800) - 16);
        if (anchor) {
          const rect = anchor.getBoundingClientRect();
          // A trigger in the lower half (the composer pill) opens upward from the pill itself (a tall draft must
          // not push it to the top), right-aligned to the composer box and never wider than it.
          if (rect.top > window.innerHeight / 2) {
            const box = (anchor.closest(".chat-input-composer") ?? anchor).getBoundingClientRect();
            const width = Math.min(panelWidth, box.width);
            setTopPanelPos({ bottom: window.innerHeight - rect.top + 4, left: box.right - width, width });
            return;
          }
          const left = Math.max(8, Math.min(rect.right - panelWidth, window.innerWidth - panelWidth - 8));
          setTopPanelPos({ top: rect.bottom + 4, left, width: panelWidth });
          return;
        }
        const idealLeft = topBarRect.right - panelWidth - 8;
        const left = Math.max(8, Math.min(idealLeft, (typeof window !== "undefined" ? window.innerWidth : 800) - panelWidth - 8));
        const top = topBarRect.bottom + 4;
        setTopPanelPos({ top, left, width: panelWidth });
        return;
      }
      // Phone sheets are cards too: inset 8px from the screen edges, 4px under the bar.
      setTopPanelPos({ top: topBarRect.bottom + 4, left: topBarRect.left + 8, width: topBarRect.width - 16 });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(topBarRef.current);
    window.addEventListener("resize", update);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [activeTopPanel, isMobile]);

  useEffect(() => {
    if (!activeTopPanel) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (topPanelRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest("[data-top-panel-trigger]")) return;
      closeTopPanel();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isImeComposing(event) && !isModalDialogOpen()) {
        event.preventDefault();
        event.stopPropagation();
        closeTopPanel(true);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [activeTopPanel, closeTopPanel]);

  // File tabs are one list for the window: the panel never follows the sidebar's project.
  // A few recent viewers stay mounted (mountedFileTabIds); workspace terminals stay mounted until closed.
  const [fileTabs, setFileTabs] = useState<Tab[]>([]);
  const [activeFileTabId, setActiveFileTabId] = useState<string | null>(null);
  const latestFileViewerStatesRef = useRef(new Map<string, { viewerRevision: number; viewerState: FileViewerState }>());
  const filePersistenceRef = useRef({ tabs: fileTabs, activeTabId: activeFileTabId, open: rightPanelOpen });
  filePersistenceRef.current = { tabs: fileTabs, activeTabId: activeFileTabId, open: rightPanelOpen };
  const [terminalTabs, setTerminalTabs] = useState<TerminalTab[]>([]);
  const [browserPage, setBrowserPage] = useState<BrowserState | null>(null);
  const [panelMaximized, setPanelMaximized] = useState(false);
  const [terminalActionsSlot, setTerminalActionsSlot] = useState<HTMLDivElement | null>(null);
  const [panelTabsRestored, setPanelTabsRestored] = useState(false);
  const [panelTabOrder, setPanelTabOrder] = useState<string[]>([]);
  // The fixed views show while no content tab is active (activeFileTabId null); see docs/ui.md, File panel.
  // Files first: browsing the tree is the common reason to open the panel; Review links still open Changes.
  const [panelView, setPanelView] = useState<PanelView>("files");
  const [filesViewMounted, setFilesViewMounted] = useState(false);
  // Docked list beside an open file (Cursor / VS Code Agents): null = follow the panel width.
  const [panelDockPref, setPanelDockPref] = useState<boolean | null>(() => {
    if (typeof window === "undefined") return null;
    try {
      const stored = window.localStorage.getItem(PANEL_DOCK_KEY);
      return stored === null ? null : stored === "true";
    } catch {
      return null;
    }
  });
  const [changesScope, setChangesScope] = useState<ChangesScope>("uncommitted");
  const filesExplorerRef = useRef<FileExplorerHandle>(null);
  const panelTabs = useMemo<Tab[]>(() => orderPanelTabs([
    ...fileTabs,
    ...terminalTabs.map((tab) => ({
      id: tab.id,
      label: getFileName(tab.cwd) || tab.cwd,
      filePath: tab.cwd,
      kind: "terminal" as const,
      closing: Boolean(tab.closing),
    })),
    ...(browserPage ? [{
      id: BROWSER_TAB_ID,
      label: parsePreviewTarget(browserPage.url)?.host ?? translate("browser.title"),
      filePath: browserPage.url,
      kind: "browser" as const,
    }] : []),
  ], panelTabOrder), [fileTabs, terminalTabs, browserPage, panelTabOrder, translate]);

  useEffect(() => {
    try {
      const saved = restoreTerminalTabs(window.sessionStorage.getItem(TERMINAL_TABS_KEY));
      const files = restoreFileTabs(window.sessionStorage.getItem(FILE_TABS_KEY));
      setTerminalTabs(saved.tabs);
      setFileTabs(files.tabs);
      const browser = restoreBrowserTab(window.sessionStorage.getItem(BROWSER_TAB_KEY));
      setPanelTabOrder(restorePanelTabOrder(window.sessionStorage.getItem(PANEL_TAB_ORDER_KEY)));
      // An active terminal keeps the panel; otherwise the active file tab does.
      const active = saved.activeId ? saved : { activeId: files.activeTabId, open: files.open };
      const view = (() => {
        try { return JSON.parse(window.sessionStorage.getItem(PANEL_VIEW_KEY) ?? "null") as { view?: unknown; open?: unknown } | null; } catch { return null; }
      })();
      if (view?.view === "files" || view?.view === "changes" || view?.view === "notes") {
        setPanelView(view.view);
      }
      if (active.activeId) {
        setActiveFileTabId(active.activeId);
        setRightPanelOpen(active.open);
      } else if (view?.open === true && !browser?.active) {
        setRightPanelOpen(true);
      }
      if (browser) {
        setBrowserPage({ url: browser.url, id: 0 });
        // File and terminal restore drop ids they do not know, so the browser tab restores its own focus.
        if (browser.active) {
          setActiveFileTabId(BROWSER_TAB_ID);
          setRightPanelOpen(browser.open);
        }
      }
    } catch { /* storage is optional */ }
    setPanelTabsRestored(true);
  }, []);

  useEffect(() => {
    if (!panelTabsRestored) return;
    try {
      window.sessionStorage.setItem(TERMINAL_TABS_KEY, JSON.stringify({
        tabs: terminalTabs.map(({ id, cwd }) => ({ id, cwd })),
        activeId: activeFileTabId,
        open: rightPanelOpen,
      }));
    } catch { /* storage is optional */ }
  }, [terminalTabs, activeFileTabId, rightPanelOpen, panelTabsRestored]);

  useEffect(() => {
    if (!panelTabsRestored) return;
    try {
      window.sessionStorage.setItem(PANEL_VIEW_KEY, JSON.stringify({ view: panelView, open: rightPanelOpen && activeFileTabId === null }));
    } catch { /* storage is optional */ }
  }, [panelView, activeFileTabId, rightPanelOpen, panelTabsRestored]);

  useEffect(() => {
    if (!panelTabsRestored) return;
    try {
      if (browserPage) {
        window.sessionStorage.setItem(BROWSER_TAB_KEY, JSON.stringify({
          url: browserPage.url,
          active: activeFileTabId === BROWSER_TAB_ID,
          open: rightPanelOpen,
        }));
      } else window.sessionStorage.removeItem(BROWSER_TAB_KEY);
    } catch { /* storage is optional */ }
  }, [browserPage, activeFileTabId, rightPanelOpen, panelTabsRestored]);

  // Keep the order complete: new tabs land at the end, closed ones drop out (a reopened file appends again).
  useEffect(() => {
    if (!panelTabsRestored) return;
    const ids = panelTabs.map((tab) => tab.id);
    setPanelTabOrder((order) => order.length === ids.length && order.every((id, index) => id === ids[index]) ? order : ids);
    try {
      window.sessionStorage.setItem(PANEL_TAB_ORDER_KEY, JSON.stringify(ids));
    } catch { /* storage is optional */ }
  }, [panelTabs, panelTabsRestored]);

  const persistFileTabs = useCallback(() => {
    if (!panelTabsRestored) return;
    const current = filePersistenceRef.current;
    try {
      window.sessionStorage.setItem(FILE_TABS_KEY, serializeFileTabs({
        ...current,
        tabs: mergeFileViewerStates(current.tabs, latestFileViewerStatesRef.current),
      }));
    } catch { /* storage is optional */ }
  }, [panelTabsRestored]);

  useEffect(() => {
    if (!panelTabsRestored) return;
    for (const tabId of latestFileViewerStatesRef.current.keys()) {
      if (!fileTabs.some((tab) => tab.id === tabId)) latestFileViewerStatesRef.current.delete(tabId);
    }
    persistFileTabs();
  }, [fileTabs, activeFileTabId, rightPanelOpen, panelTabsRestored, persistFileTabs]);

  useEffect(() => {
    // Re-register after child mounts so every viewer reports before we persist.
    window.addEventListener("pagehide", persistFileTabs);
    return () => window.removeEventListener("pagehide", persistFileTabs);
  }, [persistFileTabs, fileTabs, activeFileTabId]);

  const handleFileViewerStateChange = useCallback((
    tabId: string,
    viewerRevision: number,
    viewerState: FileViewerState,
  ) => {
    const liveTab = filePersistenceRef.current.tabs.find((tab) => tab.id === tabId);
    if (liveTab && (liveTab.viewerRevision ?? 0) === viewerRevision) {
      latestFileViewerStatesRef.current.set(tabId, { viewerRevision, viewerState });
    }
    setFileTabs((prev) => saveFileViewerState(prev, tabId, viewerRevision, viewerState));
  }, []);

  const [activeCwd, setActiveCwd] = useState<string | null>(null);
  // Read by handleOpenFile at call time: a cwd dependency gave every chat a new onOpenFile on each
  // project follow and re-rendered all their Markdown (most of a tab switch's follow cost).
  const activeCwdRef = useRef(activeCwd);
  activeCwdRef.current = activeCwd;
  const getFocusedChatCwd = useCallback(() => {
    const focusedTabId = isSplitActiveRef.current && activeChatPaneRef.current === "secondary"
      ? splitChatTabIdRef.current
      : activeChatTabIdRef.current;
    const focusedTab = chatTabsRef.current.find((tab) => tab.id === focusedTabId);
    if (focusedTab?.kind === "session") return focusedTab.session?.cwd ?? null;
    if (focusedTab?.kind === "draft") return focusedTab.newSessionCwd;
    return selectedSession?.cwd ?? newSessionCwd ?? activeCwd;
  }, [activeCwd, newSessionCwd, selectedSession?.cwd]);

  // Same @mention format as the chat input's @ autocomplete, so the agent's
  // read tool resolves it the same way (it strips the @ prefix).
  const handleAtMention = useCallback((relativePath: string, isDir: boolean, sourceCwd?: string) => {
    const path = pathForChatMention(relativePath, sourceCwd, getFocusedChatCwd());
    chatInputRef.current?.insertText(buildAtMentionText(path, isDir));
    setPanelMaximized(false);
    if (isMobile) { setRightPanelOpen(false); setSidebarOpen(false); }
  }, [getFocusedChatCwd, isMobile]);

  const handleAtMentions = useCallback((relativePaths: string[], sourceCwd?: string) => {
    const targetCwd = getFocusedChatCwd();
    const mentions = buildFileAtMentionsText(
      relativePaths.map((path) => pathForChatMention(path, sourceCwd, targetCwd)),
    );
    if (mentions) chatInputRef.current?.insertText(mentions);
    setPanelMaximized(false);
    if (isMobile) { setRightPanelOpen(false); setSidebarOpen(false); }
  }, [getFocusedChatCwd, isMobile]);

  // A note into the focused composer; a panel covering the chat steps aside so the text shows.
  const handleInsertNote = useCallback((text: string) => {
    chatInputRef.current?.insertText(text);
    setPanelMaximized(false);
    if (panelIsOverlay) setRightPanelOpen(false);
    if (isMobile) setSidebarOpen(false);
  }, [isMobile, panelIsOverlay]);

  const handleFileAttach = useCallback((attachment: FileSelectionAttachment) => {
    const { relativePath, text, startLine, endLine, sourceCwd } = attachment;
    chatInputRef.current?.addQuote({
      text,
      file: pathForChatMention(relativePath, sourceCwd, getFocusedChatCwd()),
      ...(startLine ? { lines: startLine === endLine ? `${startLine}` : `${startLine}-${endLine}` } : {}),
    });
    // Show the composer that just received the quote.
    setPanelMaximized(false);
    if (isMobile) { setRightPanelOpen(false); setSidebarOpen(false); }
  }, [getFocusedChatCwd, isMobile]);

  const initialSessionId = initialNavigation.sessionId;
  const activeProjectKeyRef = useRef<string | null>(null);

  // Suppresses sessionKey bump in handleCwdChange during the initial URL restore
  const suppressCwdBumpRef = useRef(false);

  useEffect(() => {
    const requestedCwd = initialNavigation.requestedCwd;
    if (!requestedCwd || requestedCwdDismissed) return;

    const controller = new AbortController();
    setInitialCwdStatus("validating");
    setInitialCwdError(null);

    let missing = false;
    void fetch("/api/cwd/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: requestedCwd }),
      signal: controller.signal,
    })
      .then(async (response) => {
        const data = await response.json().catch(() => ({})) as { cwd?: string; error?: string };
        if (!response.ok || !data.cwd) {
          missing = missingCwdFromBody(data) !== null;
          throw new Error(data.error ?? `HTTP ${response.status}`);
        }

        // The sidebar will notify us when it adopts this cwd. Avoid remounting
        // the just-created empty chat during that initial synchronization.
        suppressCwdBumpRef.current = true;
        const draftId = `initial:${requestedCwd}`;
        setNewSessionDraftId(draftId);
        activeNewSessionDraftKeyRef.current = `new:${draftId}:${data.cwd}`;
        setNewSessionCwd(data.cwd);
        setInitialCwdStatus("ready");
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (missing) forgetRequestedCwd(router);
        setInitialCwdError(error instanceof Error ? error.message : String(error));
        setInitialCwdStatus("error");
      });

    return () => controller.abort();
  }, [initialNavigation.requestedCwd, requestedCwdDismissed, router]);

  useEffect(() => {
    if ((initialCwdStatus === "validating" || initialCwdStatus === "error") && panelIsOverlay) {
      setRightPanelOpen(false);
    }
  }, [initialCwdStatus, panelIsOverlay, panelTabsRestored]);

  // The file panel and sidebar follow the shown session or draft, whichever path showed it (tab
  // switch, sidebar click, open in new tab, routine/subagent link); browsing another project in the
  // sidebar meanwhile lasts until the next switch. Same rule as a sidebar click (lib/explorer-cwd.ts),
  // with project identity from the shown cwd's worktree list: activeProjectKeyRef already names the
  // new session's project by now.
  const shownCwd = selectedSession?.cwd ?? newSessionCwd;
  const shownKey = selectedSession ? `session:${selectedSession.id}` : newSessionCwd ? `draft:${newSessionCwd}` : null;
  // Adjusted during render: the sidebar's project and the Files view switch in the tab switch's own
  // commit (a passive effect landed ~0.7 s later in a headless check, the old project showing
  // meanwhile). Cheap since handleOpenFile no longer depends on activeCwd (see activeCwdRef).
  const [followedShownKey, setFollowedShownKey] = useState<string | null>(null);
  if (shownKey && shownCwd && followedShownKey !== shownKey) {
    setFollowedShownKey(shownKey);
    const shownWorktrees = worktreeInfo?.forCwd === activeCwd ? worktreeInfo : null;
    if (selectedSession ? shouldAdoptSessionCwd({
      sessionCwd: shownCwd,
      selectedCwd: activeCwd,
      sessionProjectKey: selectedSession.projectRoot ?? shownCwd,
      selectedProjectKey: shownWorktrees?.projectRoot,
      worktrees: shownWorktrees?.worktrees,
    }) : shownCwd !== activeCwd) setActiveCwd(shownCwd);
  }

  const handleCwdChange = useCallback((
    cwd: string | null,
    projectRoot?: string | null,
    projectKey?: string | null,
  ) => {
    const currentFreshCwd = newSessionCwd ?? activeCwd;
    setActiveCwd(cwd);
    // Skip if cwd is null (initial mount).
    if (!cwd) return;
    const newProject = projectKey ?? projectRoot ?? cwd;
    const currentProject = activeProjectKeyRef.current
      ?? (selectedSession ? workspaceKeyOf(selectedSession) : null);
    activeProjectKeyRef.current = newProject;

    if (openRecoveryComposerRef.current) {
      openRecoveryComposerRef.current = false;
      const draftId = crypto.randomUUID?.() ?? `recovery-${Date.now()}`;
      const draftKey = `new:${draftId}:${cwd}`;
      setNewSessionDraftId(draftId);
      setNewSessionCwd(cwd);
      setChatTabs((tabs) => openDraftInTabs(tabs, cwd, draftKey, translate("i18n.newSession")).tabs);
      setActiveChatTabId(`draft:${draftKey}`);
      return;
    }

    // Keep the project identity in sync during the initial URL restore without
    // remounting the just-created or restored chat.
    if (suppressCwdBumpRef.current) {
      suppressCwdBumpRef.current = false;
      return;
    }
    // The server may hydrate a normalized key after a custom cwd is already
    // active. Updating identity for the exact same cwd is not a user switch.
    if (currentFreshCwd === cwd && currentProject !== newProject) return;
    // In multi-tab mode, changing directory in the sidebar only navigates the
    // sidebar's browsing context (activeCwd) without hijacking or replacing
    // the user's active conversation tabs.
    if (typeof chatTabsRef !== "undefined" && chatTabsRef.current?.length > 0) return;
    // Existing sessions stay open when the worktree selector moves within the
    // same project. A fresh composer must remount when its effective cwd moves,
    // otherwise its already-created runtime would keep sending to the old cwd.
    if (
      currentProject === newProject
      && (selectedSession !== null || currentFreshCwd === cwd)
    ) {
      return;
    }
    // Close any session that belongs to a different project — it no longer
    // matches the selected project directory.
    const previousDraftKey = activeNewSessionDraftKeyRef.current;
    if (previousDraftKey && currentFreshCwd) {
      rekeyDraft(previousDraftKey, parkedNewSessionDraftKey(currentFreshCwd));
    }
    const draftId = typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const draftKey = `new:${draftId}:${cwd}`;
    rekeyDraft(parkedNewSessionDraftKey(cwd), draftKey);
    setNewSessionDraftId(draftId);
    activeNewSessionDraftKeyRef.current = draftKey;
    setSelectedSession(null);
    setNewSessionCwd((prev) => {
      if (prev && prev !== cwd) return null;
      return prev;
    });
    setSessionKey((k) => k + 1);
    setBranchTree([]);
    setBranchActiveLeafId(null);
    setSystemPrompt(null);
    setSystemTools(null);
    setSystemInfoLoading(false);
    setActiveTopPanel(null);
    router.replace(typeof window !== "undefined" ? window.location.pathname : "/", { scroll: false });
  }, [activeCwd, newSessionCwd, router, selectedSession, translate]);

  const handleSelectSession = useCallback((session: SessionInfo, isRestore = false, entryId?: string, blockIndex?: number, pinned = false, inPlace = false) => {
    setMainView("chat");
    setSearchTarget(entryId ? { sessionId: session.id, entryId, blockIndex } : null);
    const activeDraftKey = activeNewSessionDraftKeyRef.current;
    const activeDraftCwd = newSessionCwd ?? (selectedSession === null ? activeCwd : null);
    // Park the draft only when no tab holds it (the tab-less fallback composer).
    // Draft tabs survive sidebar clicks now and must keep their storage key.
    if (
      activeDraftKey && activeDraftCwd
      && !chatTabsRef.current.some((tab) => tab.id === `draft:${activeDraftKey}`)
    ) {
      rekeyDraft(activeDraftKey, parkedNewSessionDraftKey(activeDraftCwd));
    }
    activeNewSessionDraftKeyRef.current = null;
    // Chat tabs do not own the file reader. Opening another session must not
    // clear file tabs or collapse the right panel; project-scoped cleanup stays
    // in handleCwdChange when the sidebar actually switches workspace.
    if (session.projectKey) activeProjectKeyRef.current = session.projectKey;
    // Re-clicking the already-open session must not remount the chat and
    // re-run the full load/positioning cycle. Only skip when the effective
    // cwd context already matches — otherwise a pending cwd move still needs
    // the full re-select flow.
    if (!isRestore && selectedSession) {
      const sameProject =
        workspaceKeyOf(selectedSession) === workspaceKeyOf(session);
      if (selectedSession.id === session.id && sameProject) {
        // Explicit pin of the active session only flips the tab flag — no remount.
        if (pinned) setChatTabs((prev) => pinSessionTab(prev, session.id));
        if (isMobile) setSidebarOpen(false);
        return;
      }
    }
    setNewSessionCwd(null);
    if (typeof syncSessionMetadata === "function") {
      syncSessionMetadata(session.id);
    }
    setSelectedSession(session);
    const pane = isSplitActiveRef.current ? activeChatPaneRef.current : "primary";
    const reveal = revealSessionPane(chatTabsRef.current, session.id, pane);
    setChatTabs((prev) => {
      if (inPlace && !isRestore && !pinned) {
        const currentTabId = pane === "secondary" ? splitChatTabIdRef.current : activeChatTabIdRef.current;
        return switchSessionInPlace(prev, currentTabId, session, pane).tabs;
      }
      return (isRestore || pinned
        ? openSessionInNewTab(prev, session, pane)
        : openSessionPreview(prev, session, pane)
      ).tabs;
    });
    if (reveal.activeChatTabId !== undefined) setActiveChatTabId(reveal.activeChatTabId);
    if (reveal.splitChatTabId !== undefined) setSplitChatTabId(reveal.splitChatTabId);
    setActiveChatPane(reveal.pane);
    setSessionKey((k) => k + 1);
    setBranchTree([]);
    setBranchActiveLeafId(null);
    branchLeafChangeFnRef.current = null;
    setSystemPrompt(null);
    setSystemTools(null);
    setSystemInfoLoading(false);
    // On mobile, collapse the overlay drawer so the chat is revealed after pick.
    if (isMobile && !isRestore) setSidebarOpen(false);
    if (isRestore) {
      // Suppress the redundant sessionKey bump that would come from the
      // onCwdChange effect firing after setSelectedCwd in the sidebar
      suppressCwdBumpRef.current = true;
    }
    // Skip router.replace when restoring from URL — the param is already correct
    // and calling replace in production Next.js triggers a Suspense remount loop
    if (!isRestore) {
      router.replace(`?session=${encodeURIComponent(session.id)}`, { scroll: false });
    }
  }, [activeCwd, router, isMobile, newSessionCwd, selectedSession, syncSessionMetadata]);

  const handleNewSession = useCallback((sessionId: string, cwd: string) => {
    setMainView("chat");
    const draftKey = `new:${sessionId}:${cwd}`;
    newComposerFocusKeyRef.current = draftKey;
    rekeyDraft(parkedNewSessionDraftKey(cwd), draftKey);
    activeNewSessionDraftKeyRef.current = draftKey;
    setNewSessionDraftId(sessionId);
    setSelectedSession(null);
    setNewSessionCwd(cwd);
    if (typeof openDraftInTabs === "function") {
      const isSplit = isSplitActiveRef.current;
      const isSecondary = isSplit && activeChatPaneRef.current === "secondary";
      const draftId = `draft:${draftKey}`;
      setChatTabs((prev) => openDraftInTabs(prev, cwd, draftKey, translate("i18n.newSession"), isSecondary ? "secondary" : "primary").tabs);
      if (isSecondary) {
        setSplitChatTabId(draftId);
      } else {
        setActiveChatTabId(draftId);
      }
    }
    setSessionKey((k) => k + 1);
    setBranchTree([]);
    setBranchActiveLeafId(null);
    setSystemPrompt(null);
    setSystemTools(null);
    setSystemInfoLoading(false);
    setActiveTopPanel(null);
    if (isMobile) setSidebarOpen(false);
    router.replace(typeof window !== "undefined" ? window.location.pathname : "/", { scroll: false });
  }, [router, isMobile, translate]);

  // Every explicit open shares selection cleanup, pane routing and mobile navigation.
  const handlePinSession = useCallback((session: SessionInfo) => {
    handleSelectSession(session, false, undefined, undefined, true);
  }, [handleSelectSession]);

  const handleSwitchFamilySession = useCallback((session: SessionInfo) => {
    handleSelectSession(session, false, undefined, undefined, false, true);
  }, [handleSelectSession]);

  /** Opens a session by id: in place within its family (sub-agent links), or as a normal pick (routine runs). */
  const handleOpenSession = useCallback(async (sessionId: string, inPlace = true) => {
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { cache: "no-store" });
      const data = await response.json() as { info?: SessionInfo; error?: string };
      if (!response.ok || !data.info) throw new Error(data.error ?? `HTTP ${response.status}`);
      if (inPlace) handleSwitchFamilySession(data.info);
      else handleSelectSession(data.info);
    } catch (error) {
      console.error("[pi-web] failed to open session:", error instanceof Error ? error.message : error);
    }
  }, [handleSelectSession, handleSwitchFamilySession]);

  // Called by ChatWindow when a new session gets its real id from pi
  const handleSessionCreated = useCallback((session: SessionInfo, sourceDraftKey: string) => {
    setRefreshKey((k) => k + 1);
    setChatTabs((prev) => {
      const { tabs: nextTabs, newTabId } = promoteDraftToSession(prev, `draft:${sourceDraftKey}`, session);
      setActiveChatTabId((curr) => (curr === `draft:${sourceDraftKey}` ? newTabId : curr));
      setSplitChatTabId((curr) => (curr === `draft:${sourceDraftKey}` ? newTabId : curr));
      return nextTabs;
    });
    if (activeNewSessionDraftKeyRef.current !== sourceDraftKey) return;
    activeNewSessionDraftKeyRef.current = null;
    // The page became this session: keep the panel as the page left it, do not pop it open.
    if (panelBeforeNewPageRef.current !== null) panelBeforeNewPageRef.current = false;
    setNewSessionCwd(null);
    setSelectedSession(session);
    router.replace(`?session=${encodeURIComponent(session.id)}`, { scroll: false });
  }, [router]);

  const deliverSessionNotification = useCallback(({
    targetSession,
    title,
    body,
    tag,
  }: {
    targetSession: SessionInfo | null;
    title: string;
    body: string;
    tag?: string;
  }) => {
    if (!("Notification" in window) || Notification.permission !== "granted") return;

    const sessionUrl = targetSession ? `/?session=${encodeURIComponent(targetSession.id)}` : "/";
    void showBrowserNotification({
      title,
      body,
      sessionUrl,
      tag,
      onClick: () => {
        window.focus();
        if (targetSession) handlePinSession(targetSession);
      },
    });
  }, [handlePinSession]);

  const handleSessionRenamed = useCallback((sessionId: string, title: string) => {
    setRefreshKey((key) => key + 1);
    setSelectedSession((current) => current?.id === sessionId ? { ...current, name: title } : current);
    setChatTabs((prev) => prev.map((tab) => (tab.id === sessionId && tab.kind === "session" ? {
      ...tab,
      title,
      session: tab.session ? { ...tab.session, name: title } : tab.session,
    } : tab)));
    setSessionStats((current) => current?.sessionId === sessionId ? { ...current, sessionName: title } : current);
  }, []);

  const handleAutoNameRef = useRef<(options?: { sessionId?: string }) => Promise<void>>(undefined);
  const namingSessionIdsRef = useRef<Set<string>>(new Set());

  const handleAgentEnd = useCallback((paneSession?: SessionInfo | null, end?: { aborted: boolean; subagentsActive?: boolean }) => {
    // The sidebar's reload merges the selected session's new row into it
    // (the sessionCatalog effect), so no list fetch of its own here.
    setRefreshKey((k) => k + 1);
    setExplorerRefreshKey((k) => k + 1);
    const targetSession = paneSession ?? selectedSession;

    // Silent auto-name in the background on the first completed turn if untitled
    if (
      isAutoSessionTitleEnabled() &&
      targetSession &&
      targetSession.id &&
      !targetSession.name &&
      targetSession.relation?.kind !== "subagent" &&
      !namingSessionIdsRef.current.has(targetSession.id)
    ) {
      const targetId = targetSession.id;
      setTimeout(() => {
        void handleAutoNameRef.current?.({ sessionId: targetId });
      }, 350);
    }

    if (targetSession?.relation?.kind === "subagent") return;
    if (end?.aborted || end?.subagentsActive) return;
    if (!shouldShowBrowserNotification()) return;
    if (targetSession) {
      const id = targetSession.id;
      setFinishedWhileHidden((previous) => previous.has(id) ? previous : new Set(previous).add(id));
    }

    deliverSessionNotification({
      targetSession,
      title: targetSession?.name ?? translate("i18n.sessionComplete"),
      body: translate("i18n.taskFinished"),
      tag: targetSession ? `pi-session-complete:${targetSession.id}` : "pi-session-complete",
    });
  }, [deliverSessionNotification, selectedSession, translate]);

  const handleAttentionNeeded = useCallback((
    request: BlockingExtensionUiRequest,
    sourceSession: SessionInfo | null,
  ) => {
    if (sourceSession?.relation?.kind === "subagent") return;
    if (!shouldShowBrowserNotification()) return;
    if (!claimExtensionAttentionNotification(request, notifiedAttentionRequestIdsRef.current)) return;

    deliverSessionNotification({
      targetSession: sourceSession,
      title: translate("i18n.attentionNeeded"),
      body: request.method === "custom"
        ? translate("i18n.extensionInputNeeded")
        : request.title,
      tag: `pi-extension-ui:${request.id}`,
    });
  }, [deliverSessionNotification, translate]);

  const handleAutoName = useCallback(async (options?: { sessionId?: string }) => {
    const sessionId = options?.sessionId;
    if (!sessionId) return;
    if (namingSessionIdsRef.current.has(sessionId)) return;
    namingSessionIdsRef.current.add(sessionId);

    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/auto-name`, {
        method: "POST",
      });
      const body = (await response.json().catch(() => ({}))) as { title?: string; error?: string };
      if (!response.ok || !body.title) {
        throw new Error(body.error || `HTTP ${response.status}`);
      }

      handleSessionRenamed(sessionId, body.title.trim());
    } catch (error) {
      console.warn("[pi-web] silent auto-name failed:", error instanceof Error ? error.message : error);
    } finally {
      namingSessionIdsRef.current.delete(sessionId);
    }
  }, [handleSessionRenamed]);
  handleAutoNameRef.current = handleAutoName;

  // A manual refresh also re-reads a docked column's worktrees; run-time refreshes do not.
  const [dockWorktreeEpoch, setDockWorktreeEpoch] = useState(0);
  const handleExplorerRefresh = useCallback(() => {
    setExplorerRefreshKey((k) => k + 1);
    setDockWorktreeEpoch((epoch) => epoch + 1);
  }, []);
  const handleWorktreesChanged = useCallback(() => {
    bumpSidebarRefresh();
    setDockWorktreeEpoch((epoch) => epoch + 1);
  }, [bumpSidebarRefresh]);

  // The tree reloads as a run writes and when the window regains focus (#1144):
  // at most one reload a second, shared by every chat pane. No watcher, no polling.
  const explorerRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestExplorerRefresh = useCallback(() => {
    if (explorerRefreshTimerRef.current) return;
    explorerRefreshTimerRef.current = setTimeout(() => {
      explorerRefreshTimerRef.current = null;
      setExplorerRefreshKey((k) => k + 1);
    }, EXPLORER_REFRESH_MS);
  }, []);
  const handleToolEnd = useCallback((toolName: string) => {
    if (!READ_ONLY_TOOL_NAMES.has(toolName)) requestExplorerRefresh();
  }, [requestExplorerRefresh]);
  useEffect(() => {
    window.addEventListener("focus", requestExplorerRefresh);
    return () => {
      window.removeEventListener("focus", requestExplorerRefresh);
      if (explorerRefreshTimerRef.current) clearTimeout(explorerRefreshTimerRef.current);
      explorerRefreshTimerRef.current = null;
    };
  }, [requestExplorerRefresh]);

  const handleSessionForked = useCallback((newSessionId: string, sourceSessionId?: string | null, forkedInfo?: Partial<SessionInfo>, focusSessionId = sourceSessionId, besideSource = false) => {
    const sourceTab = chatTabsRef.current.find((tab) => tab.id === (sourceSessionId ?? selectedSession?.id));
    const sourceSession = sourceSessionId ? sourceTab?.session : selectedSession;
    const shouldFocus = !sourceSessionId || activeSessionIdRef.current === focusSessionId;
    const sourcePane = isSplitActiveRef.current && sourceTab ? chatTabPane(sourceTab) : "primary";
    // A side chat opens in the other pane (splitting if needed), so the source stays in view.
    const pane = besideSource && shouldFocus && sourceTab && canSplitChatRef.current
      ? (sourcePane === "primary" ? "secondary" : "primary")
      : sourcePane;
    const forkedSession: SessionInfo = {
      ...(sourceSession ?? { path: "", cwd: "", created: "", modified: "", messageCount: 0, firstMessage: "" }),
      id: newSessionId,
      transient: false,
      ...forkedInfo,
    };

    setRefreshKey((k) => k + 1);
    setChatTabs((prev) => openSessionInNewTab(prev, forkedSession, pane).tabs);
    if (!shouldFocus) return;

    activeNewSessionDraftKeyRef.current = null;
    setSessionKey((k) => k + 1);
    setNewSessionCwd(null);
    // A copy into another folder moves the sidebar and explorer to that folder.
    if (forkedSession.cwd && sourceSession && forkedSession.cwd !== sourceSession.cwd) setActiveCwd(forkedSession.cwd);
    setSelectedSession(forkedSession);
    if (pane === "secondary") setSplitChatTabId(newSessionId);
    else setActiveChatTabId(newSessionId);
    setActiveChatPane(pane);
    router.replace(`?session=${encodeURIComponent(newSessionId)}`, { scroll: false });
  }, [router, selectedSession]);

  /** Agents panel: a side chat not yet open opens beside the current chat (another pane, or a tab on phones). */
  const handleSelectFamilySession = useCallback((session: SessionInfo) => {
    // A pick is the panel's answer, like a menu's: close it.
    closeTopPanel(true);
    const besideId = activeSessionIdRef.current;
    if (session.relation?.kind !== "side" || !besideId || chatTabsRef.current.some((tab) => tab.id === session.id)) {
      handleSwitchFamilySession(session);
      return;
    }
    handleSessionForked(session.id, besideId, session, besideId, true);
  }, [closeTopPanel, handleSessionForked, handleSwitchFamilySession]);

  const handleAskInSideChat = useCallback(async (
    prompt: string,
    sourceSessionId: string,
    leafId: string | null,
  ) => {
    const name = getSideChatName(prompt, translate("session.sideNamePrefix"));
    setChatTabs((tabs) => pinSessionTab(tabs, sourceSessionId));
    const result = await sendAgentCommand<{ newSessionId?: string }>(sourceSessionId, {
      type: "fork_branch",
      side: true,
      ...(leafId ? { entryId: leafId } : {}),
      name,
    });
    if (!result?.newSessionId) throw new Error(translate("chat.quoteForkFailed"));
    setPendingQuotePrompt({ sessionId: result.newSessionId, text: prompt });
    // Known before the next list refresh, so the Agents panel shows it at once (a nested one keeps the main session).
    const sourceRelation = chatTabsRef.current.find((tab) => tab.id === sourceSessionId)?.session?.relation;
    const relation = sourceRelation?.kind === "side" ? sourceRelation : { kind: "side" as const, parentSessionId: sourceSessionId };
    handleSessionForked(result.newSessionId, sourceSessionId, { name, parentSessionId: sourceSessionId, relation }, sourceSessionId, true);
  }, [handleSessionForked, translate, sendAgentCommand]);

  const handleSessionDeleted = useCallback((sessionId: string) => {
    discardSessionDraft(sessionId);
    setRefreshKey((k) => k + 1);

    // Any open tab pointing to the deleted session is closed immediately
    setChatTabs((prev) => {
      const exists = prev.some((t) => t.id === sessionId);
      if (!exists) return prev;
      const { tabs: nextTabs, nextActiveTabId, nextSplitTabId } = closeChatTab(
        prev,
        sessionId,
        activeChatTabIdRef.current ?? "",
        splitChatTabIdRef.current,
      );

      if (nextTabs.length === 0) {
        const draftId = typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
        const effectiveCwd = activeCwd;
        const fallbackDraftKey = effectiveCwd ? `new:${draftId}:${effectiveCwd}` : `draft:${draftId}`;
        const draftRes = openDraftInTabs([], effectiveCwd ?? null, fallbackDraftKey, translate("i18n.newSession"));
        setActiveChatTabId(draftRes.tabId);
        setSplitChatTabId(null);
        setActiveChatPane("primary");
        setSelectedSession(null);
        setNewSessionCwd(effectiveCwd ?? null);
        router.replace(typeof window !== "undefined" ? window.location.pathname : "/", { scroll: false });
        return draftRes.tabs;
      }

      setActiveChatTabId(nextActiveTabId);
      setSplitChatTabId(nextSplitTabId);
      if (!nextSplitTabId && activeChatPaneRef.current === "secondary") {
        setActiveChatPane("primary");
      }

      const targetId = activeChatPaneRef.current === "secondary" && nextSplitTabId
        ? nextSplitTabId
        : nextActiveTabId;
      const targetTab = nextTabs.find((t) => t.id === targetId);
      if (targetTab?.kind === "session" && targetTab.session) {
        setSelectedSession(targetTab.session);
        setNewSessionCwd(null);
        router.replace(`?session=${encodeURIComponent(targetTab.session.id)}`, { scroll: false });
      } else if (targetTab?.kind === "draft") {
        setSelectedSession(null);
        setNewSessionCwd(targetTab.newSessionCwd);
        router.replace(typeof window !== "undefined" ? window.location.pathname : "/", { scroll: false });
      }

      return nextTabs;
    });

    if (activeSessionIdRef.current === sessionId) {
      setBranchTree([]);
      setBranchActiveLeafId(null);
      setSystemPrompt(null);
      setSystemTools(null);
      setSystemInfoLoading(false);
      setActiveTopPanel(null);
    }
  }, [activeCwd, router, translate]);

  // A side chat shown in place of its main session goes back to it, as the Main agent row does;
  // one beside it (split or own tab) just closes.
  const handleDeleteSideChat = useCallback(async (session: SessionInfo, root: SessionInfo) => {
    const title = session.name || session.firstMessage || session.id.slice(0, 12);
    if (!await confirm(translate("agentSwitcher.deleteSideChatConfirm", { title }), { danger: true, confirmLabel: translate("sidebar.delete") })) return;
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE" });
      const data = await response.json().catch(() => ({})) as { deletedSessionIds?: string[]; error?: string; code?: string };
      if (!response.ok) throw new Error(deleteRefusalText(translate, data));
      const deletedIds = data.deletedSessionIds ?? [session.id];
      if (activeSessionIdRef.current === session.id && !chatTabsRef.current.some((tab) => tab.id === root.id)) {
        for (const id of deletedIds) discardSessionDraft(id);
        handleSwitchFamilySession(root);
        setRefreshKey((key) => key + 1);
      } else {
        for (const id of deletedIds) handleSessionDeleted(id);
      }
    } catch (error) {
      void confirm(`${translate("sidebar.deleteFailed")}\n${error instanceof Error ? error.message : String(error)}`, { alert: true });
    }
  }, [confirm, handleSessionDeleted, handleSwitchFamilySession, translate]);

  const updateChatSplitRatio = useCallback(({ clientX, pointerId }: React.PointerEvent<HTMLDivElement>) => {
    const container = chatPanesContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0) return;
    const bounds = getChatSplitRatioBounds(rect.width);
    const ratio = Math.max(bounds.min, Math.min(bounds.max, (clientX - rect.left) / rect.width));
    splitDragRef.current = { pointerId, ratio };
    const width = `${ratio * 100}%`;
    container.style.gridTemplateColumns = `${width} 0 minmax(0, 1fr)`;
    if (splitHeaderRef.current) splitHeaderRef.current.style.width = width;
    splitHandleRef.current?.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
  }, []);

  const handleSplitResizeStart = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.isPrimary || e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    updateChatSplitRatio(e);
  }, [updateChatSplitRatio]);

  const handleSplitResizeMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (splitDragRef.current?.pointerId === e.pointerId) updateChatSplitRatio(e);
  }, [updateChatSplitRatio]);

  const handleSplitResizeEnd = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = splitDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    splitDragRef.current = null;
    setChatSplitRatio(drag.ratio);
  }, []);

  const handleSplitResizeKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    const bounds = getChatSplitRatioBounds(chatPanesWidthRef.current);
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      const direction = e.key === "ArrowLeft" ? -1 : 1;
      setChatSplitRatio((ratio) => Math.max(bounds.min, Math.min(bounds.max, ratio + direction * 0.05)));
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      setChatSplitRatio(e.key === "Home" ? bounds.min : bounds.max);
    }
  }, []);

  const titledChatTabs = useMemo(() => {
    const byId = new Map(chatTabs.flatMap((tab) => tab.session ? [[tab.session.id, tab.session] as const] : []));
    for (const session of sessionCatalog) byId.set(session.id, session);
    const numbers = unnamedSideChatNumbers([...byId.values()]);
    return chatTabs.map((tab) => {
      const root = tab.session ? tab.session.projectRoot ?? tab.session.cwd : tab.newSessionCwd;
      return {
        ...tab,
        ...(numbers.has(tab.id) && { title: translate("chat.unnamedSideChat", { number: numbers.get(tab.id)! }) }),
        ...(root && { projectName: projectNameByRoot.get(root) ?? getFileName(root) }),
      };
    });
  }, [chatTabs, projectNameByRoot, sessionCatalog, translate]);
  const primaryTabs = useMemo(() => chatTabsInPane(titledChatTabs, "primary"), [titledChatTabs]);
  const secondaryTabs = useMemo(() => chatTabsInPane(titledChatTabs, "secondary"), [titledChatTabs]);

  const primaryTab = useMemo(() => {
    return primaryTabs.find((t) => t.id === activeChatTabId) ?? primaryTabs[0] ?? null;
  }, [primaryTabs, activeChatTabId]);

  const secondaryTab = useMemo(() => {
    return splitChatTabId ? chatTabs.find((t) => t.id === splitChatTabId) ?? null : null;
  }, [chatTabs, splitChatTabId]);

  const canSplitChat = !isMobile && chatPanesWide;
  const isSplitActive = Boolean(canSplitChat && splitChatTabId && secondaryTab && activeChatTabId !== splitChatTabId);

  isSplitActiveRef.current = isSplitActive;
  canSplitChatRef.current = canSplitChat;
  const primaryPaneHasFocus = !isSplitActive || activeChatPane === "primary";

  const focusChatTab = useCallback((tab: ChatTabItem, pane: "primary" | "secondary") => {
    setActiveChatPane(pane);
    if (tab.kind === "session" && tab.session) {
      activeNewSessionDraftKeyRef.current = null;
      if (activeSessionIdRef.current !== tab.session.id) {
        syncSessionMetadata(tab.session.id);
        setSystemPrompt(null);
        setSystemTools(null);
        setSystemInfoLoading(false);
        setActiveTopPanel(null);
      }
      setSelectedSession(tab.session);
      setNewSessionCwd(null);
      router.replace(`?session=${encodeURIComponent(tab.session.id)}`, { scroll: false });
      return;
    }

    activeNewSessionDraftKeyRef.current = tab.newSessionDraftKey;
    setSelectedSession(null);
    setNewSessionCwd(tab.newSessionCwd);
    setSessionStats(null);
    setContextUsage(null);
    setBranchTree([]);
    setBranchActiveLeafId(null);
    branchLeafChangeFnRef.current = null;
    setSystemPrompt(null);
    setSystemTools(null);
    setSystemInfoLoading(false);
    setActiveTopPanel(null);
    router.replace(typeof window !== "undefined" ? window.location.pathname : "/", { scroll: false });
  }, [router, syncSessionMetadata]);

  useEffect(() => {
    if (chatWorkspaceRestored || !catalogLoaded || !draftTabsRestored) return;
    try {
      if (!initialNavigation.requestedCwd) {
        const restored = restoreChatWorkspace(window.sessionStorage.getItem(CHAT_WORKSPACE_STORAGE_KEY), sessionCatalog, initialNavigation.sessionId);
        if (restored?.tabs.length) {
          // Legacy draft metadata may predate workspace storage; never discard a recoverable draft.
          const ids = new Set(restored.tabs.map((tab) => tab.id));
          const drafts = chatTabsRef.current.filter((tab) => tab.kind === "draft" && tab.dirty && !ids.has(tab.id));
          const tabs = [...restored.tabs, ...drafts];
          setChatTabs(tabs);
          setActiveChatTabId(restored.activeId);
          setSplitChatTabId(restored.splitId);
          setActiveChatPane(restored.focusedPane);
          setChatSplitRatio(restored.splitRatio);
          const focusedId = restored.focusedPane === "secondary" ? restored.splitId : restored.activeId;
          const focused = tabs.find((tab) => tab.id === focusedId);
          if (focused) {
            suppressCwdBumpRef.current = true;
            setSelectedSession(focused.session);
            setNewSessionCwd(focused.newSessionCwd);
            activeNewSessionDraftKeyRef.current = focused.newSessionDraftKey;
            if (!initialNavigation.sessionId && initialNavigation.routines === null && focused.session) {
              router.replace(`?session=${encodeURIComponent(focused.session.id)}`, { scroll: false });
            }
          }
        }
      }
    } catch { /* storage is optional */ }
    setChatWorkspaceRestored(true);
  }, [catalogLoaded, chatWorkspaceRestored, draftTabsRestored, initialNavigation, router, sessionCatalog]);

  useEffect(() => {
    if (!chatWorkspaceRestored) return;
    try {
      window.sessionStorage.setItem(CHAT_WORKSPACE_STORAGE_KEY, serializeChatWorkspace({ tabs: chatTabs, activeId: activeChatTabId, splitId: splitChatTabId, focusedPane: activeChatPane, splitRatio: chatSplitRatio }));
    } catch { /* layout storage is best-effort; draft storage has its own warning */ }
  }, [chatWorkspaceRestored, chatTabs, activeChatTabId, splitChatTabId, activeChatPane, chatSplitRatio]);

  const handleFocusPane = useCallback((pane: "primary" | "secondary") => {
    const targetTab = pane === "secondary" ? secondaryTab : primaryTab;
    if (targetTab) focusChatTab(targetTab, pane);
  }, [focusChatTab, primaryTab, secondaryTab]);

  useLayoutEffect(() => {
    const container = chatPanesContainerRef.current;
    if (!container) return;
    const update = (width: number) => {
      chatPanesWidthRef.current = width;
      // Crossing the split threshold re-renders the app (and can close a split): settle it on release.
      if (!isPanelResizing()) setChatPanesWide(width >= CHAT_SPLIT_MIN_WIDTH);
      if (width < CHAT_SPLIT_MIN_WIDTH) return;
      const bounds = getChatSplitRatioBounds(width);
      setChatSplitRatio((ratio) => Math.max(bounds.min, Math.min(bounds.max, ratio)));
      // The width is not state, so keep the split handle's aria range current here.
      splitHandleRef.current?.setAttribute("aria-valuemin", String(Math.round(bounds.min * 100)));
      splitHandleRef.current?.setAttribute("aria-valuemax", String(Math.round(bounds.max * 100)));
    };
    update(container.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => update(entry.contentRect.width));
    observer.observe(container);
    const onResizeEnd = () => update(container.getBoundingClientRect().width);
    window.addEventListener(PANEL_RESIZE_END_EVENT, onResizeEnd);
    return () => {
      observer.disconnect();
      window.removeEventListener(PANEL_RESIZE_END_EVENT, onResizeEnd);
    };
  }, []);

  useEffect(() => {
    if (!splitChatTabId || canSplitChat) return;
    const retainedTab = activeChatPane === "secondary" ? secondaryTab : primaryTab;
    setChatTabs((tabs) => mergeChatTabPanes(tabs, retainedTab?.id ?? null));
    setSplitChatTabId(null);
    if (!retainedTab) {
      setActiveChatPane("primary");
      return;
    }
    setActiveChatTabId(retainedTab.id);
    focusChatTab(retainedTab, "primary");
  }, [activeChatPane, canSplitChat, focusChatTab, primaryTab, secondaryTab, splitChatTabId]);

  const handleSelectPrimaryTab = useCallback((id: string) => {
    const tab = chatTabs.find((candidate) => candidate.id === id);
    if (!tab) return;
    setActiveChatTabId(id);
    focusChatTab(tab, "primary");
  }, [chatTabs, focusChatTab]);

  const handleSelectSecondaryTab = useCallback((id: string) => {
    const tab = chatTabs.find((candidate) => candidate.id === id);
    if (!tab) return;
    setSplitChatTabId(id);
    focusChatTab(tab, "secondary");
  }, [chatTabs, focusChatTab]);

  const handleSelectChatTab = useCallback((tabId: string) => {
    setMainView("chat");
    const tab = chatTabs.find((candidate) => candidate.id === tabId);
    if (!tab) return;

    const pane = isSplitActive ? chatTabPane(tab) : "primary";
    if (pane === "secondary") setSplitChatTabId(tabId);
    else setActiveChatTabId(tabId);
    focusChatTab(tab, pane);
  }, [chatTabs, focusChatTab, isSplitActive]);

  const handleMoveChatTab = useCallback((tabId: string, targetPane: ChatPane, beforeTabId: string | null) => {
    const prev = chatTabsRef.current;
    const source = prev.find((tab) => tab.id === tabId);
    const result = moveChatTab(prev, tabId, targetPane, beforeTabId, activeChatTabId, splitChatTabId);
    if (!source || result.tabs === prev) return;
    setChatTabs(result.tabs);
    if (chatTabPane(source) === targetPane) return; // reorder: selection and focus stay put
    setActiveChatTabId(result.nextActiveTabId);
    setSplitChatTabId(result.nextSplitTabId);
    const moved = result.tabs.find((tab) => tab.id === tabId);
    if (moved) focusChatTab(moved, result.nextSplitTabId ? targetPane : "primary");
  }, [activeChatTabId, focusChatTab, splitChatTabId]);

  // Returns false when the tab stays open for now: an unsent draft asks first and closes on OK.
  const handleCloseChatTab = useCallback(function closeTab(tabId: string, confirmed = false): boolean {
    const closingTab = chatTabsRef.current.find((tab) => tab.id === tabId);
    if (closingTab?.kind === "draft" && closingTab.newSessionDraftKey) {
      const draft = getDraft(closingTab.newSessionDraftKey);
      const hasContent = closingTab.dirty || Boolean(draft && (draft.value.trim() || draft.images.length > 0));
      if (hasContent && !confirmed) {
        void confirm(translate("chatTabs.discardDraft"), { danger: true, confirmLabel: translate("common.discard") }).then((ok) => { if (ok) closeTab(tabId, true); });
        return false;
      }
      clearDraft(closingTab.newSessionDraftKey);
    }
    // From the committed tabs, not inside a setChatTabs updater: the router call and the setters
    // below are side effects, and an updater may run during a later render (React warns there).
    const { tabs: nextTabs, nextActiveTabId, nextSplitTabId } = closeChatTab(
      chatTabsRef.current,
      tabId,
      activeChatTabId ?? "",
      splitChatTabId,
    );

    if (nextTabs.length === 0) {
      const draftId = typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      const effectiveCwd = activeCwd;
      const defaultDraftKey = `new:${draftId}:${effectiveCwd ?? ""}`;
      rekeyDraft(parkedNewSessionDraftKey(effectiveCwd ?? ""), defaultDraftKey);
      activeNewSessionDraftKeyRef.current = defaultDraftKey;
      setNewSessionDraftId(draftId);

      const draftRes = openDraftInTabs([], effectiveCwd, defaultDraftKey, translate("i18n.newSession"));
      setChatTabs(draftRes.tabs);
      setActiveChatTabId(draftRes.tabId);
      setSplitChatTabId(null);
      setActiveChatPane("primary");
      setSelectedSession(null);
      setNewSessionCwd(effectiveCwd);
      router.replace(typeof window !== "undefined" ? window.location.pathname : "/", { scroll: false });
      return true;
    }

    setChatTabs(nextTabs);
    setActiveChatTabId(nextActiveTabId);
    setSplitChatTabId(nextSplitTabId);

    if (!nextSplitTabId && activeChatPane === "secondary") {
      setActiveChatPane("primary");
    }

    const targetId = (activeChatPane === "secondary" && nextSplitTabId) ? nextSplitTabId : nextActiveTabId;
    const targetTab = nextTabs.find((t) => t.id === targetId) ?? nextTabs.find((t) => t.id === nextActiveTabId);
    if (targetTab?.kind === "session" && targetTab.session) {
      setSelectedSession(targetTab.session);
      setNewSessionCwd(null);
      router.replace(`?session=${encodeURIComponent(targetTab.session.id)}`, { scroll: false });
    } else if (targetTab?.kind === "draft") {
      setSelectedSession(null);
      setNewSessionCwd(targetTab.newSessionCwd);
      router.replace(typeof window !== "undefined" ? window.location.pathname : "/", { scroll: false });
    }
    return true;
  }, [activeChatPane, activeChatTabId, activeCwd, confirm, router, splitChatTabId, translate]);

  // Batch close from a tab's context menu. The caller always leaves at least one tab in the group,
  // so there is no empty-workspace fallback here; only the focused pane needs re-pointing.
  const handleCloseChatTabs = useCallback(function closeTabs(tabIds: string[], confirmed = false): boolean {
    const closing = chatTabsRef.current.filter((tab) => tabIds.includes(tab.id));
    const unsent = closing.filter((tab) => {
      if (tab.kind !== "draft" || !tab.newSessionDraftKey) return false;
      const draft = getDraft(tab.newSessionDraftKey);
      return tab.dirty || Boolean(draft && (draft.value.trim() || draft.images.length > 0));
    });
    if (unsent.length > 0 && !confirmed) {
      void confirm(translate("chatTabs.discardDrafts", { count: unsent.length }), { danger: true, confirmLabel: translate("common.discard") }).then((ok) => { if (ok) closeTabs(tabIds, true); });
      return false;
    }
    for (const tab of closing) {
      if (tab.kind === "draft" && tab.newSessionDraftKey) clearDraft(tab.newSessionDraftKey);
    }
    const result = closeChatTabs(chatTabsRef.current, tabIds, activeChatTabId ?? "", splitChatTabId);
    setChatTabs(result.tabs);
    setActiveChatTabId(result.nextActiveTabId);
    setSplitChatTabId(result.nextSplitTabId);
    const focusedId = activeChatPane === "secondary" ? splitChatTabId : activeChatTabId;
    if (focusedId && tabIds.includes(focusedId)) {
      const pane = activeChatPane === "secondary" && result.nextSplitTabId ? "secondary" : "primary";
      const target = result.tabs.find((tab) => tab.id === (pane === "secondary" ? result.nextSplitTabId : result.nextActiveTabId));
      if (target) focusChatTab(target, pane);
    }
    return true;
  }, [activeChatPane, activeChatTabId, confirm, focusChatTab, splitChatTabId, translate]);

  const handleNewChatTab = useCallback((pane?: "primary" | "secondary") => {
    setMainView("chat");
    const openInSecondary = isSplitActive && (
      pane === "secondary" || (pane !== "primary" && activeChatPane === "secondary")
    );
    const effectiveCwd = chatTabCwd(openInSecondary ? secondaryTab : primaryTab) ?? activeCwd;
    const draftId = typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const draftKey = `new:${draftId}:${effectiveCwd ?? ""}`;
    newComposerFocusKeyRef.current = draftKey;
    rekeyDraft(parkedNewSessionDraftKey(effectiveCwd ?? ""), draftKey);
    activeNewSessionDraftKeyRef.current = draftKey;
    setNewSessionDraftId(draftId);

    const { tabs: nextTabs, tabId } = openDraftInTabs(
      chatTabs,
      effectiveCwd,
      draftKey,
      translate("i18n.newSession"),
      openInSecondary ? "secondary" : "primary",
    );
    setChatTabs(nextTabs);
    if (openInSecondary) {
      setSplitChatTabId(tabId);
      setActiveChatPane("secondary");
    } else {
      setActiveChatTabId(tabId);
      setActiveChatPane("primary");
    }
    setSelectedSession(null);
    setNewSessionCwd(effectiveCwd);
    router.replace(typeof window !== "undefined" ? window.location.pathname : "/", { scroll: false });
  }, [activeChatPane, activeCwd, chatTabs, isSplitActive, primaryTab, router, secondaryTab, translate]);

  // `opened` (Open folder… on the new-session page) also lists the folder as a project, like the
  // sidebar's former Add project: it stays as an empty project row until its first chat.
  const handleDraftCwdChange = useCallback(async (draftKey: string | null, cwd: string, opened = false) => {
    const res = await fetch("/api/cwd/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd }),
    });
    const data = await res.json() as { cwd?: string; projectKey?: string; projectRoot?: string; error?: string };
    if (!res.ok || !data.cwd) throw new Error(data.error ?? `HTTP ${res.status}`);
    const nextCwd = data.cwd;
    const projectKey = data.projectKey ?? data.projectRoot ?? nextCwd;
    if (opened) {
      const root = data.projectRoot ?? nextCwd;
      handleUpdatePinnedCwds((paths) => paths.includes(root) ? paths : [...paths, root]);
    }
    if (draftKey) {
      setChatTabs((tabs) => tabs.map((tab) => (
        tab.kind === "draft" && tab.newSessionDraftKey === draftKey
          ? { ...tab, newSessionCwd: nextCwd, projectKey }
          : tab
      )));
    }
    // A slow change (e.g. creating a worktree) may finish after the user left this draft.
    if (!draftKey || activeNewSessionDraftKeyRef.current === draftKey) {
      setNewSessionCwd(nextCwd);
      setActiveCwd(nextCwd);
    }
  }, [handleUpdatePinnedCwds]);

  // Split right (VS Code's Split & Move): the current tab moves into a new right pane and the left
  // pane shows its neighbour. A lone tab stays and the right pane opens a new session instead.
  // Ending the split is closing or moving the right pane's tabs; there is no merge button.
  const handleSplitRight = useCallback(() => {
    if (isSplitActive || !canSplitChat || !activeChatTabId) return;
    if (chatTabs.length > 1) {
      handleMoveChatTab(activeChatTabId, "secondary", null);
    } else {
      const draftId = typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      const effectiveCwd = activeCwd;
      const draftKey = `new:${draftId}:${effectiveCwd ?? ""}`;
      rekeyDraft(parkedNewSessionDraftKey(effectiveCwd ?? ""), draftKey);
      activeNewSessionDraftKeyRef.current = draftKey;
      newComposerFocusKeyRef.current = draftKey;
      setNewSessionDraftId(draftId);

      const { tabs: nextTabs, tabId } = openDraftInTabs(
        chatTabs,
        effectiveCwd,
        draftKey,
        translate("i18n.newSession"),
        "secondary",
      );
      setChatTabs(nextTabs);
      setSplitChatTabId(tabId);
      setActiveChatPane("secondary");
      setSelectedSession(null);
      setNewSessionCwd(effectiveCwd);
      router.replace(typeof window !== "undefined" ? window.location.pathname : "/", { scroll: false });
    }
  }, [activeChatTabId, activeCwd, canSplitChat, chatTabs, handleMoveChatTab, isSplitActive, router, translate]);

  /** Tab context menu, split only: every tab returns to one pane; the focused pane's tab stays shown. */
  const handleMergePanes = useCallback(() => {
    const retainedTab = activeChatPane === "secondary" ? secondaryTab : primaryTab;
    setChatTabs((tabs) => mergeChatTabPanes(tabs, retainedTab?.id ?? null));
    setSplitChatTabId(null);
    setActiveChatPane("primary");
    if (retainedTab) {
      setActiveChatTabId(retainedTab.id);
      focusChatTab(retainedTab, "primary");
    }
  }, [activeChatPane, focusChatTab, primaryTab, secondaryTab]);

  /** Sidebar row dropped on the right half: open (or move) that session into the right pane. */
  const handleOpenSessionInSplit = useCallback((session: SessionInfo) => {
    setMainView("chat");
    const existing = chatTabsRef.current.find((tab) => tab.id === session.id);
    if (existing) {
      if (chatTabPane(existing) === "secondary" && splitChatTabId) handleSelectSecondaryTab(existing.id);
      else handleMoveChatTab(existing.id, "secondary", null);
      return;
    }
    activeNewSessionDraftKeyRef.current = null;
    setChatTabs((prev) => openSessionInNewTab(prev, session, "secondary").tabs);
    setSplitChatTabId(session.id);
    setActiveChatPane("secondary");
    setSessionKey((k) => k + 1);
    setNewSessionCwd(null);
    setSelectedSession(session);
    router.replace(`?session=${encodeURIComponent(session.id)}`, { scroll: false });
  }, [handleMoveChatTab, handleSelectSecondaryTab, router, splitChatTabId]);

  // What is being dragged toward the chat area's split drop zone: a chat tab or a sidebar row.
  const [chatDrag, setChatDrag] = useState<{ tabId: string } | { session: SessionInfo } | null>(null);
  const [splitDropHover, setSplitDropHover] = useState(false);
  const handleTabDragChange = useCallback((tabId: string | null) => {
    setChatDrag(tabId ? { tabId } : null);
    setSplitDropHover(false);
  }, []);
  const handleSessionDragChange = useCallback((session: SessionInfo | null) => {
    setChatDrag(session ? { session } : null);
    setSplitDropHover(false);
  }, []);
  // The zone covers the half the dragged item would move to; none when that changes nothing.
  const draggedTab = chatDrag && "tabId" in chatDrag ? chatTabs.find((tab) => tab.id === chatDrag.tabId) : undefined;
  const splitDropSide: "left" | "right" | null = !chatDrag || !canSplitChat || mainView !== "chat"
    ? null
    : "session" in chatDrag
      ? "right"
      : !draggedTab
        ? null
        : isSplitActive && chatTabPane(draggedTab) === "secondary"
          ? "left"
          : chatTabs.length > 1 ? "right" : null;
  const handleSplitDrop = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    const drag = chatDrag;
    setChatDrag(null);
    setSplitDropHover(false);
    if (!drag || !splitDropSide) return;
    if ("session" in drag) handleOpenSessionInSplit(drag.session);
    else handleMoveChatTab(drag.tabId, splitDropSide === "left" ? "primary" : "secondary", null);
  }, [chatDrag, handleMoveChatTab, handleOpenSessionInSplit, splitDropSide]);

  // A transition starts from the current frame's timestamp, so a heavy commit in the same task
  // (new viewer/terminal mount) swallows the start of the open animation. Mount first, open
  // after that frame has painted.
  const openRightPanelAfterRender = useCallback(() => {
    requestAnimationFrame(() => requestAnimationFrame(() => setRightPanelOpen(true)));
  }, []);

  const handleOpenFile = useCallback((
    filePath: string,
    fileName: string,
    options?: { sourceSessionId?: string | null; modeHint?: "diff"; cwd?: string; page?: number; preview?: boolean },
  ) => {
    const sourceSessionId = options?.sourceSessionId;
    const modeHint = options?.modeHint;
    const tabId = `file:${filePath}`;
    // Resolved now, not inside the queued updater, which may run after a later cwd change.
    const cwd = options?.cwd ?? activeCwdRef.current ?? undefined;
    const currentTabs = filePersistenceRef.current.tabs;
    const isReplaceablePreview = (tab: Tab) => Boolean(tab.preview && (!tab.filePath || !getFileDraft(tab.filePath)));
    const replacedPreviewId = options?.preview && !currentTabs.some((tab) => tab.id === tabId)
      ? currentTabs.find(isReplaceablePreview)?.id : undefined;
    if (replacedPreviewId) setPanelTabOrder((order) => replacePanelTabId(order, replacedPreviewId, tabId));
    setFileTabs((prev) => openFileTab(
      prev.map((tab) => tab.preview && tab.filePath && getFileDraft(tab.filePath) ? { ...tab, preview: false } : tab),
      {
        fileName,
        filePath,
        cwd,
        modeHint,
        sourceSessionId,
        preview: options?.preview,
        ...(options?.page !== undefined ? { page: options.page } : {}),
        tabId,
      },
    ));
    setActiveFileTabId(tabId);
    openRightPanelAfterRender();
    // On mobile the file panel is full-screen; close the drawer so it shows.
    if (isMobile) setSidebarOpen(false);
  }, [isMobile, openRightPanelAfterRender]);

  const handleOpenTerminal = useCallback((cwd: string) => {
    const existing = terminalTabs.find((tab) => tab.cwd === cwd);
    const tab = existing ?? newTerminalTab(cwd);
    if (!existing) setTerminalTabs((tabs) => [...tabs, tab]);
    setActiveFileTabId(tab.id);
    openRightPanelAfterRender();
    if (isMobile) setSidebarOpen(false);
  }, [terminalTabs, isMobile, openRightPanelAfterRender]);

  // No `url`: show the tab as it is. A `url` (even the current one) loads it again.
  const handleOpenBrowser = useCallback((url?: string) => {
    setBrowserPage((page) => url === undefined ? page ?? { url: "", id: 0 } : { url, id: (page?.id ?? 0) + 1 });
    setActiveFileTabId(BROWSER_TAB_ID);
    openRightPanelAfterRender();
    if (isMobile) setSidebarOpen(false);
  }, [isMobile, openRightPanelAfterRender]);

  // Local addresses in chat (MarkdownBody) open here.
  useEffect(() => {
    const open = (event: CustomEvent<string>) => {
      event.preventDefault();
      handleOpenBrowser(event.detail);
    };
    window.addEventListener(PREVIEW_OPEN_EVENT, open);
    return () => window.removeEventListener(PREVIEW_OPEN_EVENT, open);
  }, [handleOpenBrowser]);

  // The whole panel (any tab) covers the page; phones already show it full screen.
  const panelCoversPage = panelMaximized && !isMobile && rightPanelOpen;
  useEffect(() => {
    if (!panelCoversPage) return;
    const restore = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isModalDialogOpen()) return;
      // Esc belongs to the shell (vim, less) and to text fields.
      if (event.target instanceof Element && event.target.closest(".xterm, input, textarea, select, [contenteditable]")) return;
      event.preventDefault(); // restoring is this Escape; the 641–959px overlay stays open
      setPanelMaximized(false);
    };
    document.addEventListener("keydown", restore);
    return () => document.removeEventListener("keydown", restore);
  }, [panelCoversPage]);

  const handleTerminalClosed = (tab: TerminalTab) => {
    const replacement = tab.closing === "restart" ? newTerminalTab(tab.cwd) : null;
    const adjacentTabId = getAdjacentTabId(panelTabs, tab.id);
    if (replacement) setPanelTabOrder((order) => replacePanelTabId(order, tab.id, replacement.id));
    setTerminalTabs((tabs) => tabs.flatMap((item) => item.id !== tab.id ? [item] : replacement ? [replacement] : []));
    setActiveFileTabId((current) => current !== tab.id ? current : replacement?.id ?? adjacentTabId);
  };

  const discardClosingFileDrafts = useCallback(async (closing: Set<string>) => {
    const drafts = filePersistenceRef.current.tabs.flatMap((tab) => {
      if (!closing.has(tab.id) || !tab.filePath) return [];
      const draft = getFileDraft(tab.filePath);
      return [{ filePath: tab.filePath, revision: draft?.revision, text: draft?.text, dirty: isFileDraftDirty(draft) }];
    });
    const dirty = drafts.filter((draft) => draft.dirty);
    if (dirty.length) {
      const message = dirty.length === 1
        ? translate("files.discardEdit", { file: getFileName(dirty[0].filePath) })
        : translate("files.discardEdits");
      if (!(await confirm(message, {
        danger: true,
        confirmLabel: translate("files.discardChanges"),
        cancelLabel: translate("common.keepEditing"),
      }))) return false;
      // A newer unsaved edit was not part of this confirmation.
      if (drafts.some(({ filePath, revision, text }) => {
        const draft = getFileDraft(filePath);
        return isFileDraftDirty(draft) && (draft?.revision !== revision || draft?.text !== text);
      })) return false;
    }
    for (const { filePath } of drafts) endFileDraft(filePath);
    return true;
  }, [confirm, translate]);

  const handleCloseFileTab = useCallback(async (tabId: string) => {
    if (terminalTabs.some((tab) => tab.id === tabId)) {
      setTerminalTabs((tabs) => tabs.map((tab) => tab.id === tabId && !tab.closing ? { ...tab, closing: "close" } : tab));
      return;
    }
    if (!(await discardClosingFileDrafts(new Set([tabId])))) return;
    const adjacentTabId = getAdjacentTabId(panelTabs, tabId);
    if (tabId === BROWSER_TAB_ID) setBrowserPage(null);
    // The last closed tab leaves the panel open on its fixed view (adjacentTabId null).
    setFileTabs((prev) => prev.filter((t) => t.id !== tabId));
    setActiveFileTabId((cur) => {
      if (cur !== tabId) return cur;
      return adjacentTabId;
    });
  }, [discardClosingFileDrafts, panelTabs, terminalTabs]);

  // `keepId` stays open, so the panel never empties here. Terminals close through their own flow.
  const handleCloseFileTabs = useCallback(async (tabIds: string[], keepId: string) => {
    const closing = new Set(tabIds);
    if (!(await discardClosingFileDrafts(closing))) return;
    setTerminalTabs((tabs) => tabs.map((tab) => closing.has(tab.id) && !tab.closing ? { ...tab, closing: "close" } : tab));
    setFileTabs((tabs) => tabs.filter((tab) => !closing.has(tab.id)));
    if (closing.has(BROWSER_TAB_ID)) setBrowserPage(null);
    setActiveFileTabId((current) => current && closing.has(current) ? keepId : current);
  }, [discardClosingFileDrafts]);

  const handleFileMutation = useCallback((from: string, to?: string) => {
    if (to !== undefined) moveFileDrafts(from, to);
    else dropFileDrafts(from);
    const tabs = mergeFileViewerStates(filePersistenceRef.current.tabs, latestFileViewerStatesRef.current);
    const changes = fileTabChanges(tabs, from, to);
    if (!changes.size) return;
    const destinations = new Set([...changes.values()].flatMap((tab) => tab ? [tab.id] : []));
    setFileTabs((current) => {
      const seen = new Set<string>();
      return current.flatMap((tab) => {
        const next = changes.has(tab.id) ? changes.get(tab.id) : destinations.has(tab.id) ? null : tab;
        if (!next || seen.has(next.id)) return [];
        seen.add(next.id);
        return [next];
      });
    });
    setPanelTabOrder((order) => [...new Set(order.flatMap((id) => {
      const next = changes.has(id) ? changes.get(id)?.id : id;
      return next ? [next] : [];
    }))]);
    setActiveFileTabId((current) => {
      if (!current || !changes.has(current)) return current;
      return changes.get(current)?.id ?? getAdjacentTabId(panelTabs.filter((tab) => tab.id === current || changes.get(tab.id) !== null), current);
    });
  }, [panelTabs]);

  const handleMoveFileTab = useCallback((tabId: string, beforeId: string | null) => {
    setPanelTabOrder(movePanelTab(panelTabs.map((tab) => tab.id), tabId, beforeId));
  }, [panelTabs]);

  const selectPanelView = useCallback((view: PanelView) => {
    setPanelView(view);
    setActiveFileTabId(null);
  }, []);
  // One-shot request: the panel (and the sidebar's selected project) moves to `cwd`; the Files view
  // also shows `path` in the tree.
  const [explorerReveal, setExplorerReveal] = useState<{ cwd: string; path: string; nonce: number; expandTarget?: boolean } | null>(null);
  const showInPanel = useCallback((cwd: string, view: PanelView, path = cwd, expandTarget = false) => {
    setExplorerReveal((previous) => ({ cwd, path, nonce: (previous?.nonce ?? 0) + 1, expandTarget }));
    selectPanelView(view);
    setRightPanelOpen(true);
    if (isMobile) setSidebarOpen(false);
  }, [isMobile, selectPanelView]);

  // One-shot request for the viewer of `path` to scroll to and mark lines (quote chips).
  const [fileReveal, setFileReveal] = useState<{ path: string; target: FileReveal } | null>(null);
  const linkedFileRequest = useRef(0);
  const handleOpenLinkedFile = useCallback(async (filePath: string, sourceSessionId: string | null, page?: number, reveal?: FileReveal) => {
    const request = ++linkedFileRequest.current;
    const sourceSession = sourceSessionId
      ? chatTabsRef.current.find((tab) => tab.id === sourceSessionId)?.session
      : undefined;
    const panelCwd = activeCwdRef.current ?? undefined;
    const cwd = sourceSession?.cwd ?? panelCwd;
    const encoded = encodeFilePathForApi(filePath);
    const isDirectory = await fetch(`/api/files/${encoded}?type=kind`, { cache: "no-store" })
      .then(async (response) => response.ok && (await response.json()).isDirectory === true)
      .catch(() => false);
    if (request !== linkedFileRequest.current) return;
    if (isDirectory) {
      const root = [panelCwd, sourceSession?.cwd, sourceSession?.projectRoot].find((candidate) =>
        candidate && (normalizeFilePathSlashes(candidate) === normalizeFilePathSlashes(filePath)
          || getRelativeFilePath(filePath, candidate) !== filePath));
      showInPanel(root ?? filePath, "files", filePath, true);
      return;
    }
    // Keep the viewer's errors and its session-reference access for individual files.
    setFileReveal(reveal ? { path: filePath, target: reveal } : null);
    handleOpenFile(filePath, getFileName(filePath), { sourceSessionId, cwd, page });
  }, [handleOpenFile, showInPanel]);

  // A chat tab's "Show in sidebar": the only path that unfolds or scrolls the sidebar for a session.
  const [sidebarReveal, setSidebarReveal] = useState<{ sessionId: string; nonce: number } | null>(null);
  const handleRevealInSidebar = useCallback((sessionId: string) => {
    setSidebarReveal((previous) => ({ sessionId, nonce: (previous?.nonce ?? 0) + 1 }));
    setSidebarOpen(true);
  }, []);
  const handleReviewTurnChanges = useCallback((cwd: string) => {
    setChangesScope("turn");
    showInPanel(cwd, "changes");
  }, [showInPanel]);
  const handleRevealInExplorer = useCallback((tab: Tab) => {
    if (tab.cwd) showInPanel(tab.cwd, "files", tab.filePath);
  }, [showInPanel]);
  // A diff only means something inside the cwd's repository; a file the turn wrote elsewhere opens
  // plainly, still authorized through its session.
  const handleOpenDiff = useCallback((filePath: string, cwd?: string, sourceSessionId: string | null = null) => {
    const inside = Boolean(cwd) && getRelativeFilePath(filePath, cwd) !== filePath;
    // An explicit diff request wins over a pending reveal for this file.
    if (inside) setFileReveal((pending) => pending?.path === filePath ? null : pending);
    handleOpenFile(filePath, getFileName(filePath), { ...(inside ? { modeHint: "diff" as const } : {}), cwd, sourceSessionId });
  }, [handleOpenFile]);
  // Files the focused chat's last turn wrote: the Changes view's "this turn" scope.
  // Kept with that chat's cwd: the sidebar may browse another project meanwhile (chat tabs stay).
  const [turnFiles, setTurnFiles] = useState<{ cwd: string | null; files: readonly string[] }>({ cwd: null, files: [] });
  const handleTurnFilesChange = useCallback((files: readonly string[], cwd: string | null) => {
    setTurnFiles((current) => current.cwd === cwd && current.files.length === files.length && current.files.every((file, index) => file === files[index]) ? current : { cwd, files });
  }, []);

  const handleViewFullHistory = useCallback(() => {
    if (!selectedSession) return;
    const root = document.documentElement;
    const styles = getComputedStyle(root);
    const keys = [
      "bg", "bg-panel", "bg-hover", "bg-selected", "border", "text", "text-muted",
      "text-dim", "accent", "danger", "warning", "success", "user-bg", "tool-bg",
      "bg-subtle", "font-ui", "font-chat", "font-mono", "chat-content-font-size",
      "ui-radius-sm", "ui-radius-md", "ui-radius-lg",
    ];
    const skin = {
      vars: Object.fromEntries(keys.map((key) => [key, styles.getPropertyValue(`--${key}`).trim()])),
      dark: root.classList.contains("dark"),
      font: root.dataset.font,
    };
    window.open(
      `/api/sessions/${encodeURIComponent(selectedSession.id)}/export?inline=1#${encodeURIComponent(JSON.stringify(skin))}`,
      "_blank",
      "noopener,noreferrer",
    );
  }, [selectedSession]);

  useEffect(() => {
    if (selectedSession) {
      setChatTabs((prev) => {
        if (prev.some((t) => t.id === selectedSession.id)) return prev;
        return openSessionInNewTab(prev, selectedSession).tabs;
      });
      setActiveChatTabId((curr) => curr ?? selectedSession.id);
    } else if (newSessionCwd) {
      const draftKey = activeNewSessionDraftKeyRef.current ?? newSessionDraftId;
      setChatTabs((prev) => {
        const draftId = `draft:${draftKey}`;
        if (prev.some((t) => t.id === draftId)) return prev;
        return openDraftInTabs(prev, newSessionCwd, draftKey, translate("i18n.newSession")).tabs;
      });
      setActiveChatTabId((curr) => curr ?? `draft:${activeNewSessionDraftKeyRef.current ?? newSessionDraftId}`);
    }
  }, [newSessionCwd, newSessionDraftId, selectedSession, translate]);

  // 发送即转正：在预览标签里干活时，它自动变成正式标签，不再被单击替换。
  const promotePreviewSession = useCallback((sessionId: string) => {
    setChatTabs((prev) => pinSessionTab(prev, sessionId));
  }, []);

  // The tab menu's Pin session is the sidebar's pin: only family roots are sidebar rows.
  const [pinnedSessionIds, setPinnedSessionIds] = useState<ReadonlySet<string>>(() => new Set());
  const handlePinnedSessionIdsChange = useCallback((ids: readonly string[]) => setPinnedSessionIds(new Set(ids)), []);
  const getSessionPinned = useCallback((tab: ChatTabItem) => {
    const id = tab.session?.id;
    if (!id || sessionFamilies.get(id)?.root.id !== id) return null;
    return pinnedSessionIds.has(id);
  }, [pinnedSessionIds, sessionFamilies]);
  // A phone tab's long-press menu: the sidebar row's Fork and Mark as (un)read (the read state lives
  // in the sidebar, so it gets a one-shot request).
  const [readToggleRequest, setReadToggleRequest] = useState<{ sessionId: string; nonce: number } | null>(null);
  const handleTabToggleRead = useCallback((tab: ChatTabItem) => {
    const sessionId = tab.session?.id;
    if (sessionId) setReadToggleRequest((previous) => ({ sessionId, nonce: (previous?.nonce ?? 0) + 1 }));
  }, []);
  const toggleSessionPin = useCallback(async (tab: ChatTabItem, pinned: boolean) => {
    const id = tab.session?.id;
    if (!id) return;
    // Pinning marks the session important, so a preview tab stays open too.
    if (pinned) promotePreviewSession(tab.id);
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pinned }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(data.error ?? `HTTP ${response.status}`);
      }
    } catch (error) {
      void confirm(`${translate("chatTabs.pinFailed")}\n${error instanceof Error ? error.message : String(error)}`, { alert: true });
    }
    bumpSidebarRefresh();
  }, [bumpSidebarRefresh, confirm, promotePreviewSession, translate]);

  // Keyboard activation skips a pane's pointerdown focus (Tab into the other pane, Enter): a pane's
  // own Review, context ring and Agents entries focus that pane first, so the panel they open reads
  // that pane's turn files, stats and session.
  const focusPaneRef = useRef<(pane: ChatPane) => void>(() => {});
  focusPaneRef.current = (pane) => { if (isSplitActive && activeChatPane !== pane) handleFocusPane(pane); };
  const paneEntries = useMemo(() => {
    const entries = (pane: ChatPane) => ({
      reviewTurnChanges: (cwd: string) => { focusPaneRef.current(pane); handleReviewTurnChanges(cwd); },
      openSessionStats: () => { focusPaneRef.current(pane); openSessionStatsPanel(); },
    });
    return { primary: entries("primary"), secondary: entries("secondary") };
  }, [handleReviewTurnChanges, openSessionStatsPanel]);

  const renderChatWindow = (
    tabSession: SessionInfo | null,
    effectiveCwd: string | null,
    effectiveDraftKey: string | null,
    isFocusedPane: boolean,
    pane: ChatPane,
    tabKey?: string,
    isVisiblePane?: boolean,
  ) => {
    const isTabRunning = tabSession
      ? runningSessionIds.has(tabSession.id)
      : Boolean(selectedSession && runningSessionIds.has(selectedSession.id));

    return (
      <ChatWindow
        key={tabKey ?? sessionKey}
        session={tabSession}
        searchTarget={isFocusedPane && searchTarget?.sessionId === tabSession?.id ? searchTarget : null}
        onSearchTargetHandled={handleSearchTargetHandled}
        initialScrollPosition={tabSession ? sessionScrollPositionsRef.current.get(tabSession.id) ?? null : null}
        onScrollPositionChange={handleSessionScrollPositionChange}
        sessionRunning={isTabRunning}
        newSessionCwd={effectiveCwd}
        newSessionDraftKey={effectiveDraftKey}
        onDraftChange={handleDraftChange}
        onKeepTabOpen={promotePreviewSession}
        onNewSessionCwdChange={!tabSession && effectiveCwd
          ? (cwd, opened) => handleDraftCwdChange(effectiveDraftKey, cwd, opened)
          : undefined}
        onWorktreesChanged={handleWorktreesChanged}
        projectPaths={projectPaths}
        projectNameByRoot={projectNameByRoot}
        worktreeInfo={worktreeInfo}
        draftPersistenceWarning={draftTabsPersistenceFailed}
        onAgentEnd={handleAgentEnd}
        onToolEnd={handleToolEnd}
        onFilesChanged={requestExplorerRefresh}
        onReviewTurnChanges={paneEntries[pane].reviewTurnChanges}
        onOpenDiff={handleOpenDiff}
        onTurnFilesChange={isFocusedPane ? handleTurnFilesChange : undefined}
        onAttentionNeeded={handleAttentionNeeded}
        onSessionCreated={handleSessionCreated}
        onSessionForked={handleSessionForked}
        modelsRefreshKey={modelsRefreshKey}
        chatInputRef={isFocusedPane ? chatInputRef : undefined}
        isFocusedPane={isFocusedPane}
        isVisiblePane={isVisiblePane}
        onBranchDataChange={isVisiblePane && tabSession ? handleBranchDataChange : undefined}
        onSystemPromptChange={isFocusedPane ? handleSystemPromptChange : undefined}
        onSystemToolsChange={isFocusedPane ? handleSystemToolsChange : undefined}
        onSystemInfoLoaderChange={isFocusedPane ? handleSystemInfoLoaderChange : undefined}
        onOutlineViewChange={isFocusedPane ? handleOutlineViewChange : undefined}
        onSessionStatsChange={isFocusedPane ? handleSessionStatsChange : undefined}
        onSessionStatsPanelOpen={paneEntries[pane].openSessionStats}
        sessionStatsOpen={isFocusedPane && activeTopPanel === "session"}
        onContextUsageChange={isFocusedPane ? handleContextUsageChange : undefined}
        onOpenFile={handleOpenLinkedFile}
        onOpenSession={handleOpenSession}
        onOpenMcpSettings={() => setSettingsSection("mcp")}
        onAskInSideChat={handleAskInSideChat}
        quoteSelectionEnabled={quoteSelectionEnabled}
        initialPrompt={pendingQuotePrompt?.sessionId === tabSession?.id ? pendingQuotePrompt?.text : undefined}
        onInitialPromptConsumed={handlePendingQuotePromptConsumed}
        soundEnabled={soundEnabled}
        playDoneSound={playDoneSound}
        unlockAudio={unlockAudio}
        holdAudio={holdAudio}
      />
    );
  };

  const handleHistoryMenuOpenChange = useCallback((open: boolean) => {
    if (open) {
      setActiveTopPanel(null);
    } else {
      infoRequestRef.current += 1; // cancels a pending open
      setInfoPending(null);
      setHistoryExportError(null);
      setHistoryShareReady(false);
    }
    setHistoryMenuOpen(open);
  }, []);

  const handleExportMarkdown = useCallback(async () => {
    if (!selectedSession) return;
    setHistoryExportError(null);
    setHistoryShareReady(false);
    setHistoryExporting(true);
    const run = ++historyExportRunRef.current;
    const params = new URLSearchParams({ format: "md" });
    if (branchActiveLeafId) params.set("leafId", branchActiveLeafId);
    params.set("tz", String(-new Date().getTimezoneOffset()));
    params.set("lang", locale);
    const url = `/api/sessions/${encodeURIComponent(selectedSession.id)}/export?${params}`;
    const fetchFile = async () => {
      const response = await fetch(url);
      if (!response.ok) {
        const data = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(data?.error === "empty" ? translate("history.exportEmpty") : translate("history.exportFailed"), { cause: "export" });
      }
      const fileName = filenameFromContentDisposition(response.headers.get("Content-Disposition")) ?? "session.md";
      return new File([await response.blob()], fileName, { type: "text/markdown" });
    };
    try {
      const { result, file } = prefersShareSheet()
        ? await shareProducedFile(url, fetchFile)
        : { result: "unavailable" as const, file: await fetchFile() };
      if (result === "retry") {
        if (historyExportRunRef.current === run) setHistoryShareReady(true);
        return;
      }
      if (result === "unavailable") downloadBlob(file, file.name);
      setHistoryMenuOpen(false);
    } catch (error) {
      setHistoryExportError(error instanceof Error && error.cause === "export" ? error.message : translate("history.exportFailed"));
    } finally {
      setHistoryExporting(false);
    }
  }, [branchActiveLeafId, locale, selectedSession, translate]);

  const handleSidebarFork = useCallback(async (source: SessionInfo) => {
    if (forkInFlightRef.current) return;
    forkInFlightRef.current = true;
    setSessionForking(true);
    const focusSessionId = activeSessionIdRef.current;
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(source.id)}/fork`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prefix: translate("session.forkNamePrefix") }),
      });
      const result = await response.json() as { sessionId?: string; session?: SessionInfo; error?: string };
      if (!response.ok || !result.sessionId || !result.session) {
        throw new Error(result.error || translate("session.forkFailed"));
      }
      setChatTabs((tabs) => pinSessionTab(tabs, source.id));
      handleSessionForked(result.sessionId, source.id, result.session, focusSessionId);
    } catch (error) {
      void confirm(translate("sidebar.forkFailed", {
        error: error instanceof Error ? error.message : translate("session.forkFailed"),
      }), { alert: true });
    } finally {
      forkInFlightRef.current = false;
      setSessionForking(false);
    }
  }, [confirm, handleSessionForked, translate]);

  const handleTabFork = useCallback((tab: ChatTabItem) => {
    if (tab.session) void handleSidebarFork(tab.session);
  }, [handleSidebarFork]);

  // Copies the viewed branch through its leaf into a new session; the source runtime stays alive.
  const handleToggleCacheKeepalive = useCallback(async () => {
    if (!cacheKeepaliveSessionId || !cacheKeepalive) return;
    setHistoryExportError(null);
    setCacheKeepalivePending(true);
    try {
      setCacheKeepalive(await sendAgentCommand<CacheKeepaliveStatus>(cacheKeepaliveSessionId, { type: "set_cache_keepalive", enabled: !cacheKeepalive.enabled }));
    } catch (error) {
      setHistoryExportError(error instanceof Error ? error.message : String(error));
    } finally {
      setCacheKeepalivePending(false);
    }
  }, [cacheKeepalive, cacheKeepaliveSessionId, sendAgentCommand]);

  const handleForkSession = useCallback(async () => {
    if (!selectedSession || forkInFlightRef.current) return;
    forkInFlightRef.current = true;
    const sourceId = selectedSession.id;
    setHistoryExportError(null);
    setSessionForking(true);
    try {
      const result = await sendAgentCommand<{ newSessionId?: string }>(sourceId, {
        type: "fork_branch",
        ...(branchActiveLeafId ? { entryId: branchActiveLeafId } : {}),
        name: getForkSessionName(selectedSession, translate("session.forkNamePrefix")),
      });
      if (!result?.newSessionId) throw new Error(translate("session.forkFailed"));
      setChatTabs((tabs) => pinSessionTab(tabs, sourceId));
      setHistoryMenuOpen(false);
      handleSessionForked(result.newSessionId, sourceId);
    } catch (error) {
      setHistoryExportError(error instanceof Error ? error.message : translate("session.forkFailed"));
    } finally {
      forkInFlightRef.current = false;
      setSessionForking(false);
    }
  }, [branchActiveLeafId, handleSessionForked, selectedSession, translate, sendAgentCommand]);

  // Show chat area if a session is selected, or if we have a cwd to start a new session in
  const effectiveNewSessionCwd = newSessionCwd ?? (selectedSession === null && activeCwd ? activeCwd : null);
  const newSessionDraftKey = selectedSession === null && effectiveNewSessionCwd
    ? `new:${newSessionDraftId}:${effectiveNewSessionCwd}`
    : null;
  const focusedTab = isSplitActive && activeChatPane === "secondary" ? secondaryTab : primaryTab;
  const focusedDraftKey = focusedTab?.kind === "draft"
    ? focusedTab.newSessionDraftKey
    : (chatTabs.length === 0 ? newSessionDraftKey : null);
  useLayoutEffect(() => {
    activeNewSessionDraftKeyRef.current = focusedDraftKey;
  }, [focusedDraftKey]);
  useEffect(() => {
    if (!focusedDraftKey || newComposerFocusKeyRef.current !== focusedDraftKey) return;
    newComposerFocusKeyRef.current = null;
    if (isMobile || window.matchMedia("(pointer: coarse)").matches) return;
    const frame = requestAnimationFrame(() => {
      if (!isModalDialogOpen()) chatInputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [focusedDraftKey, isMobile]);
  const showChat = selectedSession !== null || effectiveNewSessionCwd !== null;
  const projectTrustCwd = selectedSession?.cwd ?? effectiveNewSessionCwd;

  // The new-session page shows no file panel: entering it folds an open panel, leaving it for another
  // session opens the panel again; sending its first prompt does not. Opening it on the page still
  // works, and then leaving keeps it; returning to that draft keeps it open too (docs/ui.md, New-session page).
  const onNewSessionPage = mainView === "chat" && selectedSession === null && effectiveNewSessionCwd !== null && !isSplitActive;
  const newPageDraftKey = onNewSessionPage ? focusedDraftKey ?? "" : null;
  useEffect(() => {
    const leftDraftKey = newPageDraftKeyRef.current;
    newPageDraftKeyRef.current = newPageDraftKey;
    if (leftDraftKey !== null) {
      if (filePersistenceRef.current.open) panelOpenDraftKeysRef.current.add(leftDraftKey);
      else panelOpenDraftKeysRef.current.delete(leftDraftKey);
    }
    if (newPageDraftKey !== null) {
      if (panelBeforeNewPageRef.current !== null || panelOpenDraftKeysRef.current.has(newPageDraftKey)) return;
      panelBeforeNewPageRef.current = false;
      // Read through the updater: a same-commit restore from sessionStorage must count as open.
      setRightPanelOpen((open) => {
        panelBeforeNewPageRef.current = open;
        return false;
      });
    } else if (panelBeforeNewPageRef.current !== null) {
      if (panelBeforeNewPageRef.current) setRightPanelOpen(true);
      panelBeforeNewPageRef.current = null;
    }
  }, [newPageDraftKey]);

  useEffect(() => {
    setProjectTrust(null);
    setProjectTrustDialogOpen(false);
    setProjectTrustError(null);
    if (!projectTrustCwd) return;

    const controller = new AbortController();
    fetch(`/api/project-trust?cwd=${encodeURIComponent(projectTrustCwd)}`, {
      signal: controller.signal,
    })
      .then(async (response) => {
        const data = await response.json() as ProjectTrustStatus & { error?: string };
        if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
        setProjectTrust(data);
      })
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        console.error("Failed to load project trust:", error);
      });
    return () => controller.abort();
  }, [projectTrustCwd]);

  const handleTrustProject = useCallback(async () => {
    if (!projectTrustCwd || projectTrustBusy) return;
    setProjectTrustBusy(true);
    setProjectTrustError(null);
    try {
      const response = await fetch("/api/project-trust", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: projectTrustCwd }),
      });
      const data = await response.json() as ProjectTrustStatus & { error?: string };
      if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
      setProjectTrust(data);
      setProjectTrustDialogOpen(false);
      setModelsRefreshKey((key) => key + 1);
      setSessionKey((key) => key + 1);
    } catch (error) {
      setProjectTrustError(error instanceof Error ? error.message : String(error));
    } finally {
      setProjectTrustBusy(false);
    }
  }, [projectTrustBusy, projectTrustCwd]);

  const activeFileTab = fileTabs.find((tab) => tab.id === activeFileTabId) ?? null;
  // Recently viewed file tabs stay mounted but hidden, so switching back skips the refetch and the
  // full re-render of a large preview. Capped because each one keeps its whole DOM in memory.
  const recentFileTabIdsRef = useRef<string[]>([]);
  const mountedFileTabIds = useMemo(() => {
    const open = new Set(fileTabs.flatMap((tab) => tab.filePath ? [tab.id] : []));
    const next = [activeFileTabId, ...recentFileTabIdsRef.current]
      .filter((id, index, ids): id is string => id != null && open.has(id) && ids.indexOf(id) === index)
      .slice(0, MOUNTED_FILE_VIEWERS);
    recentFileTabIdsRef.current = next;
    return new Set(next);
  }, [activeFileTabId, fileTabs]);
  const handleActiveFileOpen = useCallback((filePath: string, page?: number, reveal?: FileReveal) => {
    setFileReveal(reveal ? { path: filePath, target: reveal } : null);
    handleOpenFile(filePath, getFileName(filePath), {
      sourceSessionId: activeFileTab?.sourceSessionId,
      cwd: activeFileTab?.cwd,
      page,
    });
  }, [activeFileTab?.cwd, activeFileTab?.sourceSessionId, handleOpenFile]);
  const activeCwdName = activeCwd ? getFileName(activeCwd) || activeCwd : null;
  // The fixed views follow the sidebar's selected cwd, which follows the shown session (see shownKey).
  const panelCwd = activeCwd ?? selectedSession?.cwd ?? newSessionCwd ?? null;
  const showPanelView = !activeFileTab?.filePath && !terminalTabs.some((tab) => tab.id === activeFileTabId) && !(browserPage && activeFileTabId === BROWSER_TAB_ID);
  // Beside an open file the panel docks the project tree on its right, beside a diff the changes
  // list (docs/ui.md, File panel). Narrow panels start without it; the header toggle is remembered.
  const panelDockOpen = panelDockPref ?? rightPanelResizer.width >= PANEL_DOCK_MIN_WIDTH;
  // The column follows the tab's own project (tabs are window-wide), the full views the session's.
  const panelDockTarget = panelDockFor(activeFileTab, panelCwd, isMobile);
  const panelDockOn = panelDockTarget && panelDockOpen ? panelDockTarget : null;
  const panelDock: PanelView | null = panelDockOn?.view ?? null;
  // Restoring Notes in a closed panel must not load it, but folding an open editor keeps its state.
  const [notesOpened, setNotesOpened] = useState(false);
  if (!notesOpened && rightPanelOpen && showPanelView && panelView === "notes") setNotesOpened(true);
  const changesViewCwd = panelViewCwd("changes", panelDockOn, panelCwd);
  const filesViewCwd = panelViewCwd("files", panelDockOn, panelCwd);
  const filesViewShown = (showPanelView && panelView === "files") || panelDock === "files";
  const filesProjects = useMemo(() => projectPaths.map((root) => ({ root, name: projectNameByRoot.get(root) ?? getFileName(root) })), [projectNameByRoot, projectPaths]);
  const changesViewScope = changesViewCwd ? panelChangesScope(changesViewCwd, turnFiles, changesScope) : null;
  // The sidebar loads the worktrees of the session's cwd; a tree docked for another project's tab
  // reads that project's when shown (same /api/worktrees answer, no polling). Only a success is kept,
  // until worktrees change in the app or a manual refresh (`dockWorktreeEpoch`).
  const [dockWorktreeInfo, setDockWorktreeInfo] = useState<PanelWorktreeInfo & { forCwd: string; epoch: number } | null>(null);
  // A stale answer is never shown: a removed checkout must not stay clickable until the refetch lands.
  const currentDockWorktreeInfo = dockWorktreeInfo?.epoch === dockWorktreeEpoch ? dockWorktreeInfo : null;
  const filesViewWorktreeInfo = filesViewCwd ? panelWorktreeInfo(filesViewCwd, [worktreeInfo, currentDockWorktreeInfo]) : null;
  const dockWorktreeCwd = rightPanelOpen && filesViewShown && filesViewCwd && filesViewCwd !== panelCwd
    ? panelWorktreeFetchCwd(filesViewCwd, worktreeInfo, dockWorktreeInfo, dockWorktreeEpoch)
    : null;
  useEffect(() => {
    if (!dockWorktreeCwd) return;
    const controller = new AbortController();
    const epoch = dockWorktreeEpoch;
    fetch(`/api/worktrees?cwd=${encodeURIComponent(dockWorktreeCwd)}`, { signal: controller.signal })
      .then((response) => response.ok ? response.json() as Promise<{ isGit?: boolean; currentWorktreePath?: string | null; worktrees?: PanelWorktreeInfo["worktrees"] }> : Promise.reject(new Error(`HTTP ${response.status}`)))
      .then((data) => {
        if (controller.signal.aborted) return;
        setDockWorktreeInfo({
          forCwd: dockWorktreeCwd,
          epoch,
          currentWorktreePath: data.currentWorktreePath ?? null,
          worktrees: data.isGit ? data.worktrees ?? [] : [],
        });
      })
      .catch(() => { /* aborted, or failed: nothing cached, asked again when shown next */ });
    return () => controller.abort();
  }, [dockWorktreeCwd, dockWorktreeEpoch]);
  const panelDockWidenedFromRef = useRef<number | null>(null);
  const setRightPanelWidth = rightPanelResizer.setWidth;
  const togglePanelDock = useCallback(() => {
    const next = !panelDockOpen;
    setPanelDockPref(next);
    try { window.localStorage.setItem(PANEL_DOCK_KEY, String(next)); } catch { /* private mode */ }
  }, [panelDockOpen]);
  // Whenever the column appears (its toggle, or opening a file from the full-size views with it on)
  // a narrow panel widens by the column instead of squeezing the viewer; when it goes (toggle, back
  // to the full-size views) that width is given back. Closing or opening the panel is neither: the
  // panel keeps its width, and a hand-resized width is never undone.
  const panelDockShown = panelDock !== null;
  const panelDockShownRef = useRef(panelDockShown);
  useEffect(() => {
    if (panelDockShownRef.current === panelDockShown) return;
    panelDockShownRef.current = panelDockShown;
    const resize = panelDockToggleWidth(panelDockShown, rightPanelWidthRef.current ?? rightPanelResizer.width, panelDockWidenedFromRef.current, PANEL_DOCK_MIN_WIDTH, PANEL_DOCK_WIDTH);
    panelDockWidenedFromRef.current = resize.widenedFrom;
    if (resize.width !== null) setRightPanelWidth(resize.width);
  }, [panelDockShown, rightPanelResizer.width, setRightPanelWidth]);
  // Mounted when first shown (a restored Files view behind a closed panel requests nothing), then
  // kept for its expansion; hidden, it freezes what it shows (FileExplorer's shownExplorerTarget).
  const filesViewVisible = rightPanelOpen && filesViewShown;
  useEffect(() => {
    if (filesViewVisible) setFilesViewMounted(true);
  }, [filesViewVisible]);
  // Collapsed, the column leaves a labeled strip on the panel's right edge that opens it again.
  const panelDockKind: PanelView = panelDockTarget?.view ?? "files";
  const panelDockStrip = Boolean(panelDockTarget) && !panelDockOpen;
  const panelDockLabel = translate(panelDockKind === "files" ? "panel.dockTree" : "panel.dockChanges");
  const panelViewerRight = panelDock ? PANEL_DOCK_WIDTH : panelDockStrip ? PANEL_DOCK_STRIP_WIDTH : 0;
  const panelDockStyle: React.CSSProperties = {
    position: "absolute", top: 0, bottom: 0, right: 0, width: PANEL_DOCK_WIDTH,
    borderLeft: "1px solid var(--border)", background: "var(--bg)",
  };
  // Docked, » ends the view's own head line (FilesView, ChangesView); the strip carries the name.
  const renderPanelDockCollapse = () => (
      <button
        type="button"
        className="ghost-icon-button"
        onClick={togglePanelDock}
        title={translate("panel.hideDock", { name: panelDockLabel })}
        aria-label={translate("panel.hideDock", { name: panelDockLabel })}
      >
        {/* » : the column folds away to the right edge. */}
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m6 17 5-5-5-5M13 17l5-5-5-5" />
        </svg>
      </button>
  );

  useEffect(() => {
    // The server's app name (app/layout.tsx, Settings › General › Appearance).
    const appName = document.querySelector<HTMLMetaElement>('meta[name="application-name"]')?.content || "Pi Web";
    const windowTitle = activeCwdName ? `${activeCwdName} - ${appName}` : appName;
    const syncWindowTitle = () => {
      if (document.title !== windowTitle) document.title = windowTitle;
    };

    syncWindowTitle();
    const observer = new MutationObserver(syncWindowTitle);
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [activeCwdName]);

  // Phones: the closed drawer's ☰ carries a dot while a session waits or failed (docs/ui.md, Top bar).
  const menuNeedsYou = isMobile && !sidebarOpen && hasBlockedSession(sessionMarkers);
  // Desktop with the sidebar open: the toggle leads the sidebar's top row (Cursor); otherwise the
  // chat top bar's. One element, mounted in one place at a time (its ref restores focus).
  const sidebarToggleInHeader = isMobile || !sidebarOpen;
  const sidebarToggleButton = (
      <button
        ref={sidebarToggleRef}
        data-dialog-focus-fallback="true"
        className="workspace-header-action workspace-panel-toggle"
        onClick={handleSidebarToggle}
         title={sidebarOpen ? translate("sidebar.hide") : menuNeedsYou ? `${translate("sidebar.show")} · ${translate("sidebar.sessionsNeedYou")}` : translate("sidebar.show")}
         aria-label={sidebarOpen ? translate("sidebar.hide") : menuNeedsYou ? `${translate("sidebar.show")} · ${translate("sidebar.sessionsNeedYou")}` : translate("sidebar.show")}
        aria-controls="session-sidebar"
        aria-expanded={sidebarOpen}
      >
        {/* One glyph everywhere, phones included, never swapped (docs/ui.md, Tabs and top bars): the
            left panel, mirrored by the file panel toggle. */}
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.5" y="5" width="19" height="14" rx="2.5" /><line x1="9" y1="5" x2="9" y2="19" />
        </svg>
        {menuNeedsYou && <span className="mobile-menu-dot" aria-hidden="true" />}
      </button>
  );

  const sidebarContent = (
    <>
      <SessionSidebar
        sidebarToggle={sidebarToggleInHeader ? null : sidebarToggleButton}
        onOpenSettings={() => setSettingsSection(getLastSettingsSection(projectTrustCwd))}
        onPrefetchSettings={() => prefetchSettings(projectTrustCwd)}
        selectedSessionId={selectedSession?.id ?? null}
        visibleSessionIds={mainView === "chat" && !panelCoversPage && !settingsSection && !(isMobile && (sidebarOpen || rightPanelOpen))
          ? [primaryTab?.session?.id ?? selectedSession?.id, isSplitActive ? secondaryTab?.session?.id : null].filter((id): id is string => Boolean(id)) : []}
        onSelectSession={handleSelectSession}
        onOpenSessionInNewTab={handlePinSession}
        onSessionDragChange={isMobile ? undefined : handleSessionDragChange}
        onForkSession={handleSidebarFork}
        forking={sessionForking}
        onNewSession={handleNewSession}
        initialSessionId={initialSessionId}
        skipInitialProjectSelection={!requestedCwdDismissed && initialNavigation.requestedCwd !== null}
        refreshKey={refreshKey}
        onSessionDeleted={handleSessionDeleted}
        selectedCwd={panelCwd}
        onCwdChange={handleCwdChange}
        onShowFiles={(cwd) => showInPanel(cwd, "files")}
        onBackgroundTaskDone={handleBackgroundTaskDone}
        onRunningSessionIdsChange={handleRunningSessionIdsChange}
        onSessionMarkersChange={handleSessionMarkersChange}
        onSessionsChange={handleSessionsChange}
        onPinnedSessionIdsChange={handlePinnedSessionIdsChange}
        onProjectPathsChange={setProjectPaths}
        onProjectNamesChange={setProjectNameByRoot}
        pinnedCwds={pinnedCwds}
        onUpdatePinnedCwds={handleUpdatePinnedCwds}
        onHomeDirChange={setHomeDir}
        onWorktreeInfoChange={setWorktreeInfo}
        explorerReveal={explorerReveal}
        revealRequest={sidebarReveal}
        readToggleRequest={readToggleRequest}
        newSessionOpen={onNewSessionPage}
        routinesOpen={mainView === "routines"}
        onToggleRoutines={() => {
          if (mainView === "routines") closeRoutines();
          else {
            setMainView("routines");
            setRoutinesOpened(true);
          }
          if (isMobile) setSidebarOpen(false);
        }}
      />
    </>
  );

  const getBranchDataForSession = (session: SessionInfo | null) => {
    if (!session) return null;
    if (session.id === selectedSession?.id) {
      return { tree: branchTree, activeLeafId: branchActiveLeafId, onLeafChange: branchLeafChangeFnRef.current ?? undefined };
    }
    return branchDataCacheRef.current.get(session.id) ?? null;
  };

  const renderProjectTrustWarning = (mobileBanner: boolean, visible = true) => {
    if (!visible || !showChat || !projectTrust || projectTrust.trusted) return null;
    return (
      <button
        type="button"
        onClick={() => {
          setProjectTrustError(null);
          setProjectTrustDialogOpen(true);
        }}
        title={translate("trust.resourcesNotLoaded")}
        aria-label={translate("trust.resourcesNotLoaded")}
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: mobileBanner ? "flex-start" : "center",
          gap: 6,
          width: mobileBanner ? "100%" : undefined,
          minHeight: mobileBanner ? 32 : undefined,
          height: mobileBanner ? undefined : "100%",
          padding: mobileBanner ? "6px 12px" : "0 12px",
          background: mobileBanner ? "color-mix(in srgb, var(--warning) 8%, var(--bg-panel))" : "none",
          border: "none",
          borderRight: mobileBanner ? "none" : "1px solid var(--border)",
          borderBottom: mobileBanner ? "1px solid var(--border)" : "none",
          color: "var(--warning)",
          cursor: "pointer",
          flexShrink: 0,
          fontSize: 11,
          lineHeight: mobileBanner ? 1.35 : undefined,
          textAlign: "left",
        }}
        data-mobile-trust-banner={mobileBanner ? "true" : undefined}
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          style={{ flexShrink: 0 }}
        >
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
          <path d="M12 8v4" />
          <path d="M12 16h.01" />
        </svg>
        <span>{translate("trust.resourcesNotLoaded")}</span>
      </button>
    );
  };

  const renderChatToolbarActions = (mobile: boolean, options?: { sessionTools?: boolean; interactive?: boolean; session?: SessionInfo | null }) => {
    const interactive = options?.interactive ?? true;
    const sessionTools = options?.sessionTools ?? true;
    const session = options?.session === undefined ? selectedSession : options.session;
    const sessionFamily = session ? sessionFamilies.get(session.id) ?? null : null;
    const hasSubagentSessionsForSession = Boolean(sessionFamily?.subagents.length);
    const agentsSummary = summarizeSubagents(sessionFamily, runningSessionIds, seenFailedAgentIds);
    const branchData = getBranchDataForSession(session);
    const sessionHasBranchesForSession = Boolean(branchData && hasSessionBranches(branchData.tree));
    const toolsUnavailable = mobile && !showChat;
    const filesCwd = session?.cwd ?? effectiveNewSessionCwd;
    if (!mobile && !showChat) return null;
    if (!mobile && !sessionTools && !hasSubagentSessionsForSession) return null;
    return (
      <div style={{ display: "flex", alignItems: "stretch", height: "100%" }}>
        {hasSubagentSessionsForSession && (session?.relation?.kind === "subagent" || session?.relation?.kind === "side") && (
          <button
            type="button"
            onClick={() => sessionFamily && handleSwitchFamilySession(sessionFamily.root)}
            title={translate("agentSwitcher.backToMain")}
            aria-label={translate("agentSwitcher.backToMain")}
            className="workspace-header-action"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M19 12H5" /><path d="m12 19-7-7 7-7" />
            </svg>
          </button>
        )}
        {/* Beside the way back: switching and returning happen in one corner (docs/ui.md, Tabs and top bars). */}
        {session && hasSubagentSessionsForSession && (
          <AgentsTopBarButton
            count={agentsSummary.count}
            running={agentsSummary.running}
            failed={agentsSummary.unseenFailedIds.length}
            open={interactive && activeTopPanel === "agents" && agentsSessionId === session.id}
            onToggle={(anchor) => {
              agentsAnchorRef.current = anchor;
              setAgentsSessionId(session.id);
              toggleTopPanel("agents");
              markFailedAgentsSeen(agentsSummary.unseenFailedIds);
            }}
          />
        )}
        {sessionTools && sessionHasBranchesForSession && (mobile ? (
          <button
            type="button"
            onClick={() => toggleTopPanel("branches")}
            title={translate("i18n.branches")}
            aria-label={translate("i18n.branches")}
            aria-pressed={interactive && activeTopPanel === "branches"}
            data-top-panel-trigger={interactive ? "branches" : undefined}
            className="workspace-header-action"
            data-mobile-toolbar-action="branches"
            disabled={!branchData?.onLeafChange}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <line x1="6" y1="3" x2="6" y2="15" />
              <circle cx="18" cy="6" r="3" />
              <circle cx="6" cy="18" r="3" />
              <path d="M18 9a9 9 0 0 1-9 9" />
            </svg>
          </button>
        ) : (
          <BranchNavigator
            tree={branchTree}
            compact
            open={interactive && activeTopPanel === "branches"}
            onToggle={() => toggleTopPanel("branches")}
            hasSession
            disabled={!branchData?.onLeafChange}
          />
        ))}
        {/* Phones: the outline (desktop's minimap) keeps its own button beside ⋯, one tap away.
            A new session has nothing to outline. */}
        {sessionTools && mobile && session && (
          <button
            type="button"
            onClick={() => toggleTopPanel("outline")}
            title={translate("chatMinimap.userOutline")}
            aria-label={translate("chatMinimap.userOutline")}
            aria-pressed={activeTopPanel === "outline"}
            aria-expanded={activeTopPanel === "outline"}
            aria-controls="workspace-top-panel"
            data-top-panel-trigger="outline"
            className="workspace-header-action"
            data-mobile-toolbar-action="outline"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M9 4v16M15 4v16M4 9h16M4 15h16" />
            </svg>
          </button>
        )}
        {/* Without a session only phones keep ⋯, for the panel shortcuts. */}
        {sessionTools && (mobile || session) && <SessionMenu
          mobile={mobile}
          infoDisabled={toolsUnavailable}
          historyDisabled={!session}
          forkDisabled={!session || Boolean(session.transient)}
          forking={sessionForking}
          // Phones: the shown session's pin (desktop has it in the tab menu; a lone phone tab has no strip).
          sessionPinned={mobile && session && sessionFamilies.get(session.id)?.root.id === session.id ? pinnedSessionIds.has(session.id) : null}
          onToggleSessionPin={() => {
            const tab = session ? chatTabs.find((item) => item.session?.id === session.id) : undefined;
            if (tab) void toggleSessionPin(tab, !pinnedSessionIds.has(session!.id));
          }}
          menuOpen={interactive && historyMenuOpen}
          cacheKeepalive={cacheKeepalive}
          cacheKeepalivePending={cacheKeepalivePending}
          onToggleCacheKeepalive={() => { void handleToggleCacheKeepalive(); }}
          exporting={historyExporting}
          error={historyExportError}
          labels={{
            tools: translate("tools.title"),
            system: translate("system.prompt"),
            full: translate("history.full"),
            menu: translate("session.moreActions"),
            changes: translate("panel.changes"),
            files: translate("panel.files"),
            notes: translate("panel.notes"),
            terminal: translate("panel.terminal"),
            browser: translate("panel.browser"),
            exportMarkdown: translate(historyShareReady ? "history.exportMarkdownShare" : "history.exportMarkdown"),
            exportMarkdownTitle: translate("history.exportMarkdownTitle"),
            fork: translate("session.fork"),
            pin: translate("sidebar.pinSession"),
            unpin: translate("sidebar.unpinSession"),
            forkTitle: translate("session.forkTitle"),
            cacheKeepalive: translate("session.cacheKeepalive"),
            cacheKeepaliveTitle: translate("session.cacheKeepaliveTitle"),
            cacheKeepaliveNext: (time) => translate("session.cacheKeepaliveNext", { time }),
          }}
          onMenuOpenChange={handleHistoryMenuOpenChange}
          onOpenPanel={filesCwd ? (target) => {
            if (target === "terminal") handleOpenTerminal(filesCwd);
            else if (target === "browser") handleOpenBrowser();
            else if (target === "notes") { selectPanelView("notes"); setRightPanelOpen(true); }
            else showInPanel(filesCwd, target);
          } : undefined}
          infoPending={infoPending}
          onOpenTools={() => void openInfoDialog("tools")}
          onOpenSystem={() => void openInfoDialog("system")}
          onForkSession={() => {
            void handleForkSession();
          }}
          onViewFullHistory={() => {
            handleViewFullHistory();
          }}
          onExportMarkdown={() => {
            void handleExportMarkdown();
          }}
        />}
      </div>
    );
  };

  const collapsedSessionTitle = selectedSession
    ? getSessionDisplayTitle(selectedSession)
    : translate("i18n.newSession");
  // Phones: the tab strip (two or more tabs) names the session in its shown tab.
  const showMobileTitle = showChat && chatTabs.length < 2;
  const showMobileChatTabs = isMobile && showChat && chatTabs.length > 1 && mainView === "chat";

  const renderCollapsedSessionTitle = () => {
    if (sidebarOpen || !showChat) return null;
    if (chatTabs.length > 0) return null;
    return (
      <button
        type="button"
        onClick={() => toggleTopPanel("session")}
        title={collapsedSessionTitle}
        aria-label={collapsedSessionTitle}
        aria-pressed={activeTopPanel === "session"}
        aria-expanded={activeTopPanel === "session"}
        aria-controls="workspace-top-panel"
        data-top-panel-trigger="session"
        data-collapsed-session-title="true"
        style={{
          display: "flex",
          alignItems: "center",
          minWidth: 0,
          flex: 1,
          height: "100%",
          padding: "0 12px",
          border: "none",
          borderRight: "1px solid var(--border)",
          background: activeTopPanel === "session" ? "var(--bg-selected)" : "none",
          color: "var(--text)",
          cursor: "pointer",
          fontSize: 12,
          textAlign: "left",
        }}
      >
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {collapsedSessionTitle}
        </span>
      </button>
    );
  };

  const renderMainFileToggle = (mobile: boolean) => {
    return (
      <button
        ref={filePanelToggleRef}
        type="button"
        onClick={handleRightPanelToggle}
        aria-controls="file-panel"
        aria-expanded={rightPanelOpen}
        title={rightPanelOpen ? translate("files.hidePanel") : translate("files.showPanel")}
        aria-label={rightPanelOpen ? translate("files.hidePanel") : translate("files.showPanel")}
        className="workspace-header-action workspace-panel-toggle"
        data-mobile-toolbar-file={mobile ? "true" : undefined}
      >
        {/* The sidebar toggle's glyph mirrored; the glyph never changes. */}
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.5" y="5" width="19" height="14" rx="2.5" /><line x1="15" y1="5" x2="15" y2="19" />
        </svg>
      </button>
    );
  };

  const renderDesktopHeaderActions = (options?: { inert?: boolean; session?: SessionInfo | null }) => (
    <div
      data-desktop-header-actions="true"
      inert={options?.inert || undefined}
      aria-hidden={options?.inert || undefined}
      style={{
        marginLeft: "auto",
        display: "flex",
        alignItems: "stretch",
        height: "100%",
        flexShrink: 0,
        pointerEvents: options?.inert ? "none" : undefined,
      }}
    >
      {renderProjectTrustWarning(false, !options?.inert)}
      {renderChatToolbarActions(false, { sessionTools: showChat, interactive: !options?.inert, session: options?.session })}
    </div>
  );

  return (
    <>
    <style>{`
      @media (max-width: 640px) {
        .sidebar-overlay-backdrop.sidebar-mobile-pending {
          opacity: 0 !important;
          pointer-events: none !important;
        }
        .sidebar-container.sidebar-mobile-pending.sidebar-open {
          transform: translateX(calc(-100% - env(safe-area-inset-left)));
          box-shadow: none;
        }
      }
    `}</style>
    <div style={{
      display: "flex",
      width: "100%",
      height: "var(--app-viewport-height, 100dvh)",
      paddingLeft: "env(safe-area-inset-left)",
      paddingRight: "env(safe-area-inset-right)",
      overflow: "hidden",
      background: "var(--bg)",
    }}>
      {/* Mobile overlay backdrop */}
      <div
        className={`sidebar-overlay-backdrop${mobileSidebarReady ? "" : " sidebar-mobile-pending"}`}
        aria-hidden="true"
        onClick={dismissMobileSidebar}
        style={{
          position: "fixed",
          inset: 0,
          zIndex: 199,
          background: "rgba(0,0,0,0.4)",
          opacity: sidebarOpen ? 1 : 0,
          pointerEvents: sidebarOpen ? "auto" : "none",
          transition: "opacity var(--motion-base)",
        }}
      />

      {/* Left sidebar */}
      <div
        ref={sidebarResizer.panelRef}
        id="session-sidebar"
        onPointerOver={prefetchSidebarRoutines}
        onFocus={prefetchSidebarRoutines}
        role="navigation"
        aria-label="Pi Web"
        aria-hidden={isMobile && !sidebarOpen ? true : undefined}
        inert={(isMobile && !sidebarOpen) || panelCoversPage ? true : undefined}
        className={`sidebar-container${sidebarOpen ? " sidebar-open" : " sidebar-closed"}${mobileSidebarReady ? "" : " sidebar-mobile-pending"}`}
        style={{
          "--sidebar-width": `${sidebarResizer.width}px`,
          "--panel-transition": `${getPanelTransitionMs(sidebarResizer.width)}ms`,
          // Layered by color, no rule (docs/ui.md, Borders): --bg-panel against the chat's --bg.
          background: "var(--bg-panel)",
          display: "flex",
          flexDirection: "column",
          flexShrink: 0,
          paddingTop: "env(safe-area-inset-top)",
          paddingBottom: "env(safe-area-inset-bottom)",
          zIndex: 200,
        } as React.CSSProperties}
      >
        {sidebarContent}
      </div>
      {sidebarOpen && (
        <div
          {...sidebarResizer.separatorProps}
          aria-controls="session-sidebar"
          inert={panelCoversPage || undefined}
          className="panel-resize-handle sidebar-resize-handle"
          data-resize-handle="sidebar"
          title={`${translate("layout.resizeSidebar")}: ${translate("layout.resizeHint")}`}
        />
      )}

      {/* Center: chat */}
      <div inert={panelCoversPage || undefined} style={{ flex: 1, display: "flex", flexDirection: "column", overflow: "hidden", minWidth: 0 }}>
        {/* Top bar with sidebar toggle */}
        {/* Phones with the tab strip: two stacked bars, so the top bar gives up 4px and the strip sits close under it. */}
        <div ref={topBarRef} style={{ flexShrink: 0, background: "var(--bg)", ...(showMobileChatTabs && { "--workspace-header-height": "36px" }) } as React.CSSProperties}>
        {/* One surface with the chat, no rule (Cursor; docs/ui.md, Tabs and top bars). */}
        <div
          className="workspace-header"
          style={{ position: "relative", boxShadow: "none" }}
          onDoubleClick={(event) => {
            // VS Code: double-click on empty tab-bar space opens a new tab (in that pane while split).
            if (isMobile || !showChat || mainView !== "chat") return;
            const target = event.target as Element;
            if (target.closest("button, a, input, [role='tab'], [role='menu'], #workspace-top-panel")) return;
            handleNewChatTab(target.closest<HTMLElement>("[data-header-segment]")?.dataset.headerSegment === "secondary" ? "secondary" : "primary");
          }}
        >
          {mainView === "routines" ? (
            <>
              {sidebarToggleInHeader && sidebarToggleButton}
              <button
                type="button"
                className="workspace-header-action"
                onClick={closeRoutines}
                title={translate("routines.backToChat")}
                aria-label={translate("routines.backToChat")}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M19 12H5" /><path d="m12 19-7-7 7-7" />
                </svg>
              </button>
              {/* RoutinesView portals its breadcrumb here, where the chat tabs would be. */}
              <div ref={setRoutinesHeaderSlot} className="routines-header-slot" />
              {/* Phones reach Files from a chat's ⋯; the page has no panel toggle there. */}
              {!isMobile && renderMainFileToggle(false)}
            </>
          ) : (<>
          {!isSplitActive && sidebarToggleInHeader && sidebarToggleButton}
          {isMobile && (
            <div
              data-mobile-toolbar="true"
              style={{
                display: "flex",
                alignItems: "stretch",
                justifyContent: "flex-end",
                flex: 1,
                minWidth: 0,
                height: "100%",
              }}
            >
              {/* Phones: sidebar toggle, title, outline, ⋯, file panel toggle (desktop's glyphs and order);
                  conditional tools before the outline. With the tab strip below, the shown tab already
                  names the session: no title. */}
              <span className="mobile-top-bar-title" title={showMobileTitle ? collapsedSessionTitle : undefined}>{showMobileTitle ? collapsedSessionTitle : null}</span>
              {renderChatToolbarActions(true)}
              {renderMainFileToggle(true)}
            </div>
          )}
          {!isMobile && (isSplitActive ? (
            <>
              {/* Split: one header row carries both groups' strips, cut at the split line.
                  Each group keeps its tool icons; the unfocused copy is inert. Spend lives in the composer. */}
              <div
                ref={splitHeaderRef}
                data-header-segment="primary"
                style={{ display: "flex", alignItems: "stretch", width: `${chatSplitRatio * 100}%`, flexShrink: 0, minWidth: 0, height: "100%" }}
              >
                {sidebarToggleInHeader && sidebarToggleButton}
                <div
                  onPointerDownCapture={(event) => { if (isPrimaryPointerPress(event)) handleFocusPane("primary"); }}
                  style={{ flex: 1, minWidth: 0, height: "100%", overflow: "hidden", display: "flex", alignItems: "stretch" }}
                >
                  <ChatTabBar
                    tabs={primaryTabs}
                    activeTabId={activeChatTabId ?? ""}
                    splitTabId={splitChatTabId}
                    activePane={activeChatPane === "primary" ? "primary" : "secondary"}
                    runningSessionIds={runningSessionIds}
                    sessionMarkers={sessionMarkers}
                    onSelectTab={handleSelectPrimaryTab}
                    onCloseTab={handleCloseChatTab}
                    onCloseTabs={handleCloseChatTabs}
                    onPinTab={promotePreviewSession}
                    getSessionPinned={getSessionPinned}
                    onToggleSessionPin={toggleSessionPin}
                    onRevealInSidebar={handleRevealInSidebar}
                    onNewTab={() => handleNewChatTab("primary")}
                    onMoveTab={handleMoveChatTab}
                    onTabDragChange={handleTabDragChange}
                    onMergePanes={handleMergePanes}
                    canMoveToOtherPane
                    unifiedHeader={true}
                  />
                </div>
                <div onPointerDownCapture={(event) => { if (isPrimaryPointerPress(event)) handleFocusPane("primary"); }}>
                  {renderDesktopHeaderActions({
                    inert: activeChatPane !== "primary",
                    session: primaryTab?.kind === "session" ? primaryTab.session : null,
                  })}
                </div>
              </div>
              <div
                data-header-segment="secondary"
                style={{ display: "flex", alignItems: "stretch", flex: 1, minWidth: 0, height: "100%", borderLeft: "1px solid var(--border)" }}
              >
                <div
                  onPointerDownCapture={(event) => { if (isPrimaryPointerPress(event)) handleFocusPane("secondary"); }}
                  style={{ flex: 1, minWidth: 0, height: "100%", overflow: "hidden", display: "flex", alignItems: "stretch" }}
                >
                  <ChatTabBar
                    tabs={secondaryTabs}
                    activeTabId={splitChatTabId ?? ""}
                    activePane={activeChatPane === "secondary" ? "primary" : "secondary"}
                    runningSessionIds={runningSessionIds}
                    sessionMarkers={sessionMarkers}
                    onSelectTab={handleSelectSecondaryTab}
                    onCloseTab={handleCloseChatTab}
                    onCloseTabs={handleCloseChatTabs}
                    onPinTab={promotePreviewSession}
                    getSessionPinned={getSessionPinned}
                    onToggleSessionPin={toggleSessionPin}
                    onRevealInSidebar={handleRevealInSidebar}
                    onNewTab={() => handleNewChatTab("secondary")}
                    onMoveTab={handleMoveChatTab}
                    onTabDragChange={handleTabDragChange}
                    onMergePanes={handleMergePanes}
                    pane="secondary"
                    canMoveToOtherPane
                    unifiedHeader={true}
                  />
                </div>
                <div onPointerDownCapture={(event) => { if (isPrimaryPointerPress(event)) handleFocusPane("secondary"); }}>
                  {renderDesktopHeaderActions({
                    inert: activeChatPane !== "secondary",
                    session: secondaryTab?.kind === "session" ? secondaryTab.session : null,
                  })}
                </div>
                {renderMainFileToggle(false)}
              </div>
            </>
          ) : (
            <>
              {/* Single-Row Unified Tabs (when NOT split) */}
              {!isSplitActive && showChat && chatTabs.length > 0 && (
                <div style={{ flex: "0 1 auto", minWidth: 0, height: "100%", overflow: "hidden", display: "flex", alignItems: "stretch" }}>
                  <ChatTabBar
                    tabs={titledChatTabs}
                    activeTabId={activeChatTabId ?? ""}
                    activePane="primary"
                    runningSessionIds={runningSessionIds}
                    sessionMarkers={sessionMarkers}
                    onSelectTab={handleSelectChatTab}
                    onCloseTab={handleCloseChatTab}
                    onCloseTabs={handleCloseChatTabs}
                    onPinTab={promotePreviewSession}
                    getSessionPinned={getSessionPinned}
                    onToggleSessionPin={toggleSessionPin}
                    onRevealInSidebar={handleRevealInSidebar}
                    onNewTab={handleNewChatTab}
                    onMoveTab={handleMoveChatTab}
                    onTabDragChange={handleTabDragChange}
                    canMoveToOtherPane={canSplitChat && chatTabs.length > 1}
                    // No header button for Split right: the tab menu has it, a lone tab included.
                    onSplitNew={canSplitChat && chatTabs.length === 1 ? handleSplitRight : undefined}
                    unifiedHeader={true}
                  />
                </div>
              )}
              {renderCollapsedSessionTitle()}
              {renderDesktopHeaderActions()}
            </>
          ))}
          {!isMobile && !isSplitActive && renderMainFileToggle(false)}
          </>)}
          {/* Top panel dropdown — shared, only one active at a time */}
          {activeTopPanel && topPanelPos && (
            <div
              ref={topPanelRef}
              id="workspace-top-panel"
              role="region"
              aria-label={activeTopPanel === "agents"
                ? translate("agentSwitcher.title")
                : activeTopPanel === "outline"
                  ? translate("chatMinimap.userOutline")
                  : activeTopPanel === "branches"
                    ? translate("i18n.branches")
                    : translate("session.title")}
              style={{
                position: "fixed",
                top: topPanelPos.top,
                bottom: topPanelPos.bottom,
                left: topPanelPos.left,
                width: topPanelPos.width,
                maxHeight: `calc(100dvh - ${topPanelPos.top ?? topPanelPos.bottom}px - 16px)`,
                // Never clip here: the card inside owns its shadow, and an overflow box would cut it to a rectangle.
                zIndex: 520,
              }}
            >
              {activeTopPanel === "agents" && agentsFamily && agentsSessionId && (
                <AgentSessionPanel
                  rootSession={agentsFamily.root}
                  subagents={agentsFamily.subagents}
                  selectedSessionId={agentsSessionId}
                  runningSessionIds={runningSessionIds}
                  onSelectSession={handleSelectFamilySession}
                  onOpenInNewTab={handlePinSession}
                  onDeleteSideChat={(session) => void handleDeleteSideChat(session, agentsFamily.root)}
                />
              )}
              {activeTopPanel === "branches" && !isMobile && (
                <div className="popover-surface" style={{ overflow: "hidden" }}>
                  <BranchTreeList tree={branchTree} activeLeafId={branchActiveLeafId} onLeafChange={branchLeafChangeFnRef.current ? handleBranchLeafChange : undefined} hasSession={showChat} />
                </div>
              )}
              {(activeTopPanel === "session" || activeTopPanel === "outline" || (activeTopPanel === "branches" && isMobile)) && (
              // The card is a flex column that inherits the panel's max-height: exactly one child scrolls
              // (the outline list, the branch tree, or the stats body), so there is never a second scrollbar.
              <div className="popover-surface" style={{ maxHeight: "inherit", display: "flex", flexDirection: "column", overflow: "hidden" }}>
              {activeTopPanel === "branches" && (
                <BranchTreeList tree={branchTree} activeLeafId={branchActiveLeafId} onLeafChange={branchLeafChangeFnRef.current ? handleBranchLeafChange : undefined} hasSession={showChat} />
              )}
              {activeTopPanel === "outline" && (
                <MobileOutlineList view={outlineView ?? { items: [], onJumpToEntry: async () => {} }} onClose={closeTopPanel} />
              )}
              {activeTopPanel === "session" && (
                <div style={{ padding: "12px 14px", minHeight: 0, overflowY: "auto", overscrollBehavior: "contain" }}>
                  {sessionStats ? (() => {
                    const formatDuration = (ms: number) => {
                      if (ms <= 0) return "0s";
                      const totalSec = Math.floor(ms / 1000);
                      const h = Math.floor(totalSec / 3600);
                      const m = Math.floor((totalSec % 3600) / 60);
                      const s = totalSec % 60;
                      if (h > 0) return `${h}h ${m}m`;
                      if (m > 0) return `${m}m ${s}s`;
                      return `${s}s`;
                    };
                    const totalActiveMs = sessionStats.totalActiveMs ?? 0;

                    const copyTitleKey: Record<SessionCopyField, MessageKey> = {
                      file: "session.copyFile",
                      id: "session.copyId",
                      projectDir: "session.copyProjectDir",
                      gitBranch: "session.copyGitBranch",
                      gitWorktree: "session.copyGitWorktree",
                    };
                    const copyButton = (field: SessionCopyField, value: string, icon: "copy" | "file" = "copy") => {
                      const copied = copiedSessionField === field;
                      return (
                        <button
                          type="button"
                          className="session-copy-btn"
                          data-copied={copied || undefined}
                          title={copied ? translate("session.copied") : `${translate(copyTitleKey[field])}\n${value}`}
                          aria-label={translate(copyTitleKey[field])}
                          onClick={() => handleCopySessionField(field, value)}
                          style={{ color: copied ? "var(--accent)" : undefined }}
                        >
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={iconStroke(13)} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            {copied ? (
                              <polyline points="20 6 9 17 4 12" />
                            ) : icon === "file" ? (
                              <>
                                <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
                                <polyline points="14 3 14 8 19 8" />
                              </>
                            ) : (
                              <>
                                <CopyGlyph />
                              </>
                            )}
                          </svg>
                        </button>
                      );
                    };

                    // Shared section grammar: heading (+ optional key figure), then label/value rows.
                    const label = (text: string) => <div className="session-stats-label">{text}</div>;
                    const num = (value: string, extraClass = "") => (
                      <div className={`session-stats-num ${extraClass}`}>{value}</div>
                    );
                    const section = (title: string, aside: React.ReactNode, body: React.ReactNode) => (
                      <section className="session-stats-section">
                        <div className="session-stats-heading">
                          <span>{title}</span>
                          {aside}
                        </div>
                        {body}
                      </section>
                    );

                    // 1. Active Context
                    const ctx = contextUsage ?? sessionStats.contextUsage;
                    const pct = ctx?.percent ?? (ctx?.tokens !== null && ctx?.contextWindow ? (ctx.tokens / ctx.contextWindow) * 100 : null);
                    const clampedPct = pct !== null ? Math.min(100, Math.max(0, pct)) : 0;
                    const isHigh = pct !== null && pct >= 85;
                    const isWarning = pct !== null && pct >= 70 && pct < 85;
                    const barColor = isHigh ? "var(--danger)" : isWarning ? "var(--warning)" : "var(--accent)";
                    const remaining = ctx?.tokens != null && ctx.contextWindow ? Math.max(0, ctx.contextWindow - ctx.tokens) : null;

                    // Estimated composition, scaled so the parts add up to the reported total.
                    // Listed under the meter only: one-color shades on the meter were too close to read.
                    // Column-major 2×2: fixed overhead left, what grows with work right. All four stay
                    // so the grid never reflows; a session without a recorded prompt shows "—".
                    const breakdown = contextBreakdown?.sessionId === sessionStats.sessionId ? contextBreakdown.value : null;
                    const breakdownParts = breakdown ? ([
                      ["systemPrompt", "system.prompt", breakdown.systemPrompt, "system"],
                      ["tools", "session.contextTools", breakdown.tools, "tools"],
                      ["conversation", "session.contextConversation", breakdown.conversation, null],
                      ["toolResults", "session.contextToolResults", breakdown.toolResults, null],
                    ] as const) : [];
                    const estimatedTotal = breakdownParts.reduce((sum, part) => sum + part[2], 0);
                    const reported = ctx?.tokens ?? null;
                    const breakdownRows = estimatedTotal > 0 ? breakdownParts.map(([key, labelKey, estimate, dialog]) => (
                      { key, labelKey, dialog: estimate > 0 ? dialog : null, tokens: estimate > 0 ? (reported !== null ? (estimate / estimatedTotal) * reported : estimate) : null }
                    )) : [];

                    // Used / window, headroom and percent all sit in the heading row; the bar is the only other line.
                    const activeContextBlock = ctx?.contextWindow ? section(
                      translate("session.activeContext"),
                      <span className="session-stats-num" style={{ fontWeight: 400 }}>
                        <span>
                          {ctx.tokens !== null ? formatTokensK(ctx.tokens, locale) : "?"} / {formatTokensK(ctx.contextWindow, locale)}
                          {remaining !== null && <span className="session-stats-free">{` · ${translate("session.contextRemaining", { n: formatTokensK(remaining, locale) })}`}</span>}
                        </span>
                        {pct !== null && (
                          <span style={{ marginLeft: 8, color: isHigh ? "var(--danger)" : isWarning ? "color-mix(in srgb, var(--warning) 95%, transparent)" : undefined }}>
                            {pct.toFixed(1)}%
                          </span>
                        )}
                      </span>,
                      <>
                        <ContextMeter
                          percent={clampedPct}
                          fill={barColor}
                          label={translate("session.activeContext")}
                        />
                        {breakdownRows.length > 0 && (
                          <div className="session-stats-breakdown">
                            {breakdownRows.map((segment) => {
                              const content = (
                                <>
                                  <span className="session-stats-label">{translate(segment.labelKey)}</span>
                                  <span className="session-stats-num">
                                    {segment.tokens === null ? "—" : `${reported === null ? "~" : ""}${formatTokensK(Math.round(segment.tokens), locale)}`}
                                  </span>
                                </>
                              );
                              const dialog = segment.dialog;
                              return dialog ? (
                                <button
                                  key={segment.key}
                                  type="button"
                                  className="session-stats-breakdown-row"
                                  title={translate(dialog === "system" ? "system.prompt" : "tools.title")}
                                  onClick={() => void openInfoDialog(dialog)}
                                >
                                  {content}
                                </button>
                              ) : (
                                <div key={segment.key} className="session-stats-breakdown-row">{content}</div>
                              );
                            })}
                          </div>
                        )}
                        {isHigh && (
                          <div className="session-stats-note" style={{ color: "var(--danger)" }}>
                            {translate("chat.contextHighWarning")}
                          </div>
                        )}
                      </>,
                    ) : null;

                    // 2. Cumulative Traffic & Cost
                    const { tokens: tk, costs } = sessionStats;
                    const cacheTotal = tk.cacheRead + tk.cacheWrite;
                    const cacheHitRate = cacheTotal + tk.input > 0
                      ? `${(tk.cacheRead / (cacheTotal + tk.input) * 100).toFixed(1)}%`
                      : null;
                    // Per-class cost only when the provider reported it; otherwise the column stays empty.
                    const hasCostSplit = !!costs && costs.input + costs.output + costs.cacheRead + costs.cacheWrite > 0;
                    const subagentRow = subagentUsage?.sessionId === sessionStats.sessionId && subagentUsage.count > 0
                      ? subagentUsage
                      : null;
                    const showCost = sessionStats.cost > 0 || (subagentRow?.cost ?? 0) > 0;
                    const money = (v: number) => (v > 0 && v < 0.01 ? "<$0.01" : `$${v.toFixed(2)}`);
                    const trafficRows: Array<[string, number, number | undefined]> = [
                      [translate("session.input"), tk.input, costs?.input],
                      [translate("session.output"), tk.output, costs?.output],
                      [translate("session.cacheRead"), tk.cacheRead, costs?.cacheRead],
                      [translate("session.cacheWrite"), tk.cacheWrite, costs?.cacheWrite],
                    ];

                    const cumulativeBlock = section(
                      translate("session.cumulativeTokens"),
                      null,
                      <>
                        <div className="session-stats-table" style={showCost ? { gridTemplateColumns: "1fr max-content max-content" } : undefined}>
                          {trafficRows.map(([rowLabel, count, cost]) => (
                            <Fragment key={rowLabel}>
                              {label(rowLabel)}
                              {num(formatTokensK(count, locale))}
                              {showCost && num(hasCostSplit && cost !== undefined ? money(cost) : "")}
                            </Fragment>
                          ))}
                          {/* Total keeps the row pitch of every other row; the sum rule is drawn over its number cells. */}
                          {label(translate("session.total"))}
                          {num(formatTokensK(tk.total, locale), showCost ? "session-stats-sum session-stats-sum-join" : "session-stats-sum")}
                          {showCost && num(money(sessionStats.cost), "session-stats-sum")}
                          {/* One row, same columns as above: hit rate is a token figure, price a money figure. */}
                          {(cacheHitRate || (showCost && tk.total > 0)) && (
                            <>
                              {label(translate("session.avg"))}
                              {num(cacheHitRate ? translate("session.cacheHit", { rate: cacheHitRate }) : "")}
                              {showCost && num(tk.total > 0 ? `$${(sessionStats.cost / tk.total * 1e6).toFixed(2)}/M` : "")}
                            </>
                          )}
                          {subagentRow && (
                            <>
                              {label(translate("session.subagents", { count: subagentRow.count }))}
                              {num(formatTokensK(subagentRow.tokens, locale))}
                              {showCost && num(money(subagentRow.cost))}
                            </>
                          )}
                        </div>
                      </>,
                    );

                    // 3. Session
                    const timing = formatModelTiming(sessionStats.timing);
                    const displayWorkspacePath = selectedSession
                      ? homeDir && selectedSession.cwd.startsWith(homeDir)
                        ? `~${selectedSession.cwd.slice(homeDir.length)}`
                        : selectedSession.cwd
                      : null;
                    const text = (value: React.ReactNode, title?: string, ...buttons: React.ReactNode[]) => (
                      <div className="session-stats-text">
                        <span title={title} className="session-stats-ellipsis">{value}</span>
                        {buttons}
                      </div>
                    );
                    const sessionBlock = section(
                      translate("session.infoSection"),
                      totalActiveMs > 0 && (
                        <span style={{ fontWeight: 400 }}>
                          {translate("session.activeTime")} {formatDuration(totalActiveMs)}
                        </span>
                      ),
                      <div className="session-stats-table" style={{ gridTemplateColumns: "max-content minmax(0, 1fr)" }}>
                        {sessionStats.sessionName && (
                          <>{label(translate("session.name"))}{text(sessionStats.sessionName, sessionStats.sessionName)}</>
                        )}
                        {selectedSession && displayWorkspacePath && (
                          <>
                            {label(translate("session.directory"))}
                            <div className="session-stats-text">
                              {/* rtl clips the start of the path so the project name stays visible */}
                              <span title={selectedSession.cwd} className="session-stats-ellipsis" style={{ direction: "rtl", textAlign: "left" }}>
                                <span style={{ unicodeBidi: "plaintext" }}>{displayWorkspacePath}</span>
                              </span>
                              {/* Branch shares the directory row: it is a property of the checkout. */}
                              {selectedSession.branch && (
                                <span title={`${translate("session.branch")}: ${selectedSession.branch}`} className="session-stats-ellipsis" style={{ flex: "0 1 auto", maxWidth: "45%" }}>
                                  · {selectedSession.branch}
                                </span>
                              )}
                              {copyButton(selectedSession.isWorktree ? "gitWorktree" : "projectDir", selectedSession.cwd)}
                            </div>
                          </>
                        )}
                        {label(translate("session.id"))}
                        {text(
                          sessionStats.sessionId ? `${sessionStats.sessionId.slice(0, 8)}…${sessionStats.sessionId.slice(-6)}` : "?",
                          sessionStats.sessionId,
                          sessionStats.sessionId ? <Fragment key="i">{copyButton("id", sessionStats.sessionId)}</Fragment> : null,
                          sessionStats.sessionFile ? <Fragment key="f">{copyButton("file", sessionStats.sessionFile, "file")}</Fragment> : null,
                        )}
                        {label(translate("session.messages"))}
                        {/* Wraps instead of truncating: on phones the three counts exceed one line. */}
                        <div style={{ color: "var(--text-muted)" }}>
                          {sessionStats.userMessages} {translate("session.user").toLowerCase()} · {sessionStats.assistantMessages} {translate("session.assistant").toLowerCase()} · <span style={{ whiteSpace: "nowrap" }}>{sessionStats.toolCalls} {translate("session.toolCalls").toLowerCase()}</span>
                        </div>
                        {/* Calls recorded by lib/model-timing.ts; same math as DeepSeek Harness. */}
                        {timing && (
                          <>
                            {label(translate("session.performance"))}
                            <div style={{ color: "var(--text-muted)" }}>{timing.text}</div>
                          </>
                        )}
                      </div>,
                    );

                    return (
                      <div className="session-stats-grid">
                        {activeContextBlock}
                        {cumulativeBlock}
                        {sessionBlock}
                      </div>
                    );
                  })() : (
                    <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                       {translate("session.load")}
                    </div>
                  )}
                </div>
              )}
              </div>
              )}
            </div>
          )}
          {infoDialog === "system" && (
            <InfoDialog title={translate("system.prompt")} onClose={() => setInfoDialog(null)}>
              <SystemPromptPanel loading={systemInfoLoading} prompt={systemPrompt} translate={translate} />
            </InfoDialog>
          )}
          {infoDialog === "tools" && (
            <ToolDefinitionsDialog loading={systemInfoLoading} tools={systemTools} translate={translate} onClose={() => setInfoDialog(null)} />
          )}

        </div>
        {showMobileChatTabs && (
          <div
            data-mobile-chat-tabs="true"
            style={{
              // A second bar under the top bar: 2px around the 26px chips, not another 40px bar.
              "--workspace-header-height": "30px",
              // One surface with the top bar and the chat, no rule (docs/ui.md, Tabs and top bars).
              background: "var(--bg)",
              height: "var(--workspace-header-height, 40px)",
              minHeight: "var(--workspace-header-height, 40px)",
              width: "100%",
              maxWidth: "100%",
              minWidth: 0,
              overflow: "hidden",
              display: "flex",
              alignItems: "stretch",
            } as React.CSSProperties}
          >
            <ChatTabBar
              tabs={titledChatTabs}
              activeTabId={activeChatTabId ?? ""}
              activePane="primary"
              runningSessionIds={runningSessionIds}
              sessionMarkers={sessionMarkers}
              onSelectTab={handleSelectChatTab}
              onCloseTab={handleCloseChatTab}
              onPinTab={promotePreviewSession}
              getSessionPinned={getSessionPinned}
              onToggleSessionPin={toggleSessionPin}
              onForkSession={handleTabFork}
              forking={sessionForking}
              onToggleSessionRead={handleTabToggleRead}
              onNewTab={handleNewChatTab}
              isMobile={true}
            />
          </div>
        )}
        {isMobile && renderProjectTrustWarning(true)}
        </div>

        {/* Chat content */}
        <div style={{ flex: 1, overflow: "hidden", position: "relative", display: "flex", flexDirection: "column" }}>
          {/* Panes area */}
          <div
            ref={chatPanesContainerRef}
            inert={mainView === "routines" || undefined}
            style={{
              flex: 1,
              overflow: "hidden",
              position: "relative",
              display: "grid",
              minHeight: 0,
              gridTemplateColumns: isSplitActive ? `${chatSplitRatio * 100}% 0 minmax(0, 1fr)` : "minmax(0, 1fr)",
              gridTemplateRows: "minmax(0, 1fr)",
            }}
          >
            {showChat ? (
              <>
                {/* Every ChatWindow stays under the same parent across split/merge.
                    Group ownership changes grid placement, never component identity. */}
                {chatTabs.length > 0 ? chatTabs.map((tab) => {
                  const pane = isSplitActive ? chatTabPane(tab) : "primary";
                  const isCurrent = tab.id === (pane === "secondary" ? splitChatTabId : activeChatTabId);
                  const isFocused = pane === "secondary" ? activeChatPane === "secondary" : primaryPaneHasFocus;
                  const mountKey = chatTabMountKey(tab);
                  if (!isCurrent && !mountedTabKeys.current.has(mountKey)) return null;
                  return (
                    <div
                      key={mountKey}
                      data-mount-key={mountKey}
                      ref={trackMountedTab}
                      data-chat-pane={pane}
                      onPointerDownCapture={() => { if (isCurrent && isSplitActive) handleFocusPane(pane); }}
                      style={{
                        gridColumn: pane === "secondary" ? 3 : 1,
                        gridRow: 1,
                        display: isCurrent ? "flex" : "none",
                        flexDirection: "column",
                        minWidth: 0,
                        minHeight: 0,
                        overflow: "hidden",
                        position: "relative",
                        borderLeft: pane === "secondary" ? "1px solid var(--border)" : undefined,
                      }}
                    >
                      {renderChatWindow(
                        tab.kind === "session" ? tab.session : null,
                        tab.kind === "draft" ? tab.newSessionCwd : null,
                        tab.kind === "draft" ? tab.newSessionDraftKey : null,
                        isCurrent && isFocused,
                        pane,
                        mountKey,
                        isCurrent,
                      )}
                    </div>
                  );
                }) : (
                  <div style={{ gridColumn: 1, gridRow: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
                    {renderChatWindow(selectedSession, effectiveNewSessionCwd, newSessionDraftKey, primaryPaneHasFocus, "primary", undefined, true)}
                  </div>
                )}

                {splitDropSide && (
                  <div
                    className="split-drop-zone"
                    data-side={splitDropSide}
                    data-hover={splitDropHover || undefined}
                    // Split: exactly the target pane; unsplit: the half that becomes the right pane.
                    style={isSplitActive ? { width: `${(splitDropSide === "left" ? chatSplitRatio : 1 - chatSplitRatio) * 100}%` } : undefined}
                    onDragOver={(event) => {
                      event.preventDefault();
                      event.dataTransfer.dropEffect = "move";
                    }}
                    onDragEnter={() => setSplitDropHover(true)}
                    onDragLeave={() => setSplitDropHover(false)}
                    onDrop={handleSplitDrop}
                  >
                    {translate(splitDropSide === "left" ? "chatTabs.moveLeft" : isSplitActive ? "chatTabs.moveRight" : "chatTabs.splitView")}
                  </div>
                )}

                {/* Split Resizer */}
                {isSplitActive && (
                  <div
                    ref={splitHandleRef}
                    className="split-chat-resize-handle"
                    style={{ gridColumn: 2, gridRow: 1 }}
                    role="separator"
                    aria-orientation="vertical"
                    aria-valuemin={Math.round(getChatSplitRatioBounds(chatPanesWidthRef.current).min * 100)}
                    aria-valuemax={Math.round(getChatSplitRatioBounds(chatPanesWidthRef.current).max * 100)}
                    aria-valuenow={Math.round(chatSplitRatio * 100)}
                    tabIndex={0}
                    title={translate("chatTabs.resizeSplit")}
                    onPointerDown={handleSplitResizeStart}
                    onPointerMove={handleSplitResizeMove}
                    onPointerUp={handleSplitResizeEnd}
                    onPointerCancel={handleSplitResizeEnd}
                    onLostPointerCapture={handleSplitResizeEnd}
                    onKeyDown={handleSplitResizeKeyDown}
                    onDoubleClick={() => setChatSplitRatio(0.5)}
                  />
                )}
              </>
            ) : initialCwdStatus === "validating" ? (
            <div
              role="status"
              style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8, padding: 24, color: "var(--text-muted)", textAlign: "center" }}
            >
               <div style={{ fontSize: 14, color: "var(--text)" }}>{translate("workspace.opening")}</div>
              <div style={{ maxWidth: "min(720px, 100%)", overflowWrap: "anywhere", fontSize: 12 }}>
                {initialNavigation.requestedCwd}
              </div>
            </div>
          ) : initialCwdStatus === "error" ? (
            <div
              role="alert"
              style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8, padding: 24, color: "var(--text-muted)", textAlign: "center" }}
            >
              <div style={{ fontSize: 14, color: "var(--danger)" }}>{translate("workspace.unable")}</div>
              {initialNavigation.requestedCwd && !initialCwdError?.includes(initialNavigation.requestedCwd) && (
                <div style={{ maxWidth: "min(720px, 100%)", overflowWrap: "anywhere", fontSize: 12 }}>
                  {initialNavigation.requestedCwd}
                </div>
              )}
              <div style={{ maxWidth: "min(720px, 100%)", overflowWrap: "anywhere", fontSize: 12 }}>{initialCwdError}</div>
              <ConfigButton
                variant="secondary"
                style={{ marginTop: 4 }}
                onClick={() => {
                  forgetRequestedCwd(router);
                  const directCwd = activeCwd ?? (sessionCatalog.length === 0 ? projectPaths[0] : undefined);
                  if (directCwd) {
                    setRequestedCwdDismissed(true);
                    setInitialCwdError(null);
                    setInitialCwdStatus("idle");
                    setActiveCwd(directCwd);
                    handleNewSession(`recovery-${Date.now()}`, directCwd);
                    return;
                  }
                  if (sessionCatalog.length === 0) {
                    setRecoveryPickerError(null);
                    setRecoveryPickerOpen(true);
                    return;
                  }
                  openRecoveryComposerRef.current = true;
                  setRequestedCwdDismissed(true);
                  setInitialCwdError(null);
                  setInitialCwdStatus("idle");
                }}
              >
                {translate("workspace.startNewSession")}
              </ConfigButton>
            </div>
          ) : null}
          </div>
          {routinesOpened && (
            <div className="routines-layer" style={{ display: mainView === "routines" ? undefined : "none" }}>
              <RoutinesView
                active={mainView === "routines"}
                cwd={projectTrustCwd ?? activeCwd ?? null}
                projectPaths={projectPaths}
                projectNameByRoot={projectNameByRoot}
                worktreeInfo={worktreeInfo}
                sessions={sessionCatalog}
                openRequest={routineOpenRequest}
                onPageChange={showRoutinesInUrl}
                headerSlot={mainView === "routines" ? routinesHeaderSlot : null}
                onOpenSession={(sessionId) => void handleOpenSession(sessionId, false)}
              />
            </div>
          )}
        </div>
      </div>

      <div
        aria-hidden="true"
        className={`right-panel-overlay-backdrop${rightPanelOpen ? " is-open" : ""}`}
        onClick={() => closeRightPanel(true)}
      />
      {rightPanelOpen && (
        <div
          {...rightPanelResizer.separatorProps}
          aria-controls="file-panel"
          inert={panelCoversPage || undefined}
          className="panel-resize-handle right-panel-resize-handle"
          data-resize-handle="right-panel"
          title={`${translate("layout.resizeFilePanel")}: ${translate("layout.resizeHint")}`}
        />
      )}

      {/* Right panel: file viewer — always mounted, width animated via CSS */}
      <div
        ref={rightPanelResizer.panelRef}
        id="file-panel"
        aria-hidden={!rightPanelOpen}
        inert={!rightPanelOpen ? true : undefined}
        className={`right-panel-container${rightPanelOpen ? " right-panel-open" : " right-panel-closed"}${panelCoversPage ? " right-panel-maximized" : ""}`}
        style={{
          "--right-panel-width": `${rightPanelResizer.width}px`,
          "--panel-transition": `${getPanelTransitionMs(rightPanelResizer.width)}ms`,
          display: "flex",
          flexDirection: "column",
          borderLeft: isMobile ? "none" : "1px solid var(--border)",
          background: "var(--bg)",
        } as React.CSSProperties}
      >
        {/* Right panel tab bar */}
        {/* Fixed views | content tabs + (docs/ui.md, File panel); text tabs on the chat's --bg. */}
        <div className="workspace-header" style={{ background: "var(--bg)", paddingLeft: 8, boxShadow: "none" }}>
          {isMobile && (
            // Full screen on phones: back to the chat from where the eye starts.
            <button
              type="button"
              onClick={() => closeRightPanel(true)}
              className="ghost-icon-button"
              aria-controls="file-panel"
              title={translate("files.hidePanel")}
              aria-label={translate("files.hidePanel")}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m15 18-6-6 6-6" />
              </svg>
            </button>
          )}
          {/* The fixed views scroll with the content tabs as one strip, or the tabs got only a sliver beside them. */}
          <div className="panel-tabs-row" data-tab-scroller="">
          <div role="tablist" aria-label={translate("panel.views")} className="panel-view-tabs">
            {/* A tablist as the chat tabs: one Tab stop, ←/→ move to and show the other view. */}
            {(["changes", "files", "notes"] as const).map((view, index, views) => (
              <button
                key={view}
                type="button"
                role="tab"
                aria-selected={showPanelView && panelView === view}
                tabIndex={panelView === view ? 0 : -1}
                className="panel-view-tab"
                onPointerEnter={view === "notes" ? prefetchNotes : undefined}
                onFocus={view === "notes" ? prefetchNotes : undefined}
                onClick={() => selectPanelView(view)}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                  event.preventDefault();
                  const nextIndex = (index + (event.key === "ArrowRight" ? 1 : -1) + views.length) % views.length;
                  selectPanelView(views[nextIndex]);
                  (event.currentTarget.parentElement?.children[nextIndex] as HTMLElement | undefined)?.focus();
                }}
              >
                {translate(PANEL_VIEW_KEYS[view])}
              </button>
            ))}
          </div>
          <span className="panel-tab-separator" aria-hidden="true" />
          <div className="panel-content-tabs">
            <TabBar
              tabs={panelTabs}
              activeTabId={activeFileTabId ?? ""}
              onSelectTab={setActiveFileTabId}
              onPinTab={(tabId) => setFileTabs((tabs) => pinFileTab(tabs, tabId))}
              onCloseTab={handleCloseFileTab}
              onCloseTabs={handleCloseFileTabs}
              onMoveTab={handleMoveFileTab}
              onRevealInExplorer={handleRevealInExplorer}
              isMobile={isMobile}
            />
          </div>
          </div>
          <PanelAddMenu
            onOpenTerminal={panelCwd ? () => handleOpenTerminal(panelCwd) : undefined}
            onOpenBrowser={() => handleOpenBrowser()}
            onOpenFile={panelCwd ? () => {
              selectPanelView("files");
              requestAnimationFrame(() => filesExplorerRef.current?.focusSearch());
            } : undefined}
          />
          <span style={{ flex: 1 }} />
          {/* The selected terminal portals its actions here: one header row, no inner toolbar. */}
          <div ref={setTerminalActionsSlot} className="terminal-header-actions" />
          {!isMobile && (
            <button
              type="button"
              onClick={() => setPanelMaximized(!panelCoversPage)}
              className="workspace-header-action right-panel-maximize"
              aria-controls="file-panel"
              title={translate(panelCoversPage ? "files.restorePanel" : "files.maximizePanel")}
              aria-label={translate(panelCoversPage ? "files.restorePanel" : "files.maximizePanel")}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                {panelCoversPage
                  ? <path d="M8 3v5H3M16 3v5h5M8 21v-5H3M16 21v-5h5" />
                  : <path d="M3 8V3h5M21 8V3h-5M3 16v5h5M21 16v5h-5" />}
              </svg>
            </button>
          )}
          {!isMobile && (
            <button
              type="button"
              onClick={() => closeRightPanel(true)}
              className="workspace-header-action right-panel-header-close"
              aria-controls="file-panel"
              title={translate("files.hidePanel")}
              aria-label={translate("files.hidePanel")}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          )}
        </div>

        {/* The active viewer plus a few recent ones are mounted; evicted tabs save their state on unmount and restore it on activation. */}
        <div className="file-preview-pane" style={{ position: "relative", flex: 1, minHeight: 0, overflow: "hidden", paddingBottom: "env(safe-area-inset-bottom)" }}>
          {fileTabs.map((tab) => {
            if (!tab.filePath || !mountedFileTabIds.has(tab.id)) return null;
            const active = tab.id === activeFileTabId;
            return (
              // content-visibility: hidden skips layout but keeps the scroll position, unlike display: none.
              <div
                key={`${tab.id}:${tab.viewerRevision ?? 0}`}
                aria-hidden={active ? undefined : true}
                inert={active ? undefined : true}
                style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: panelViewerRight, ...(active ? null : { visibility: "hidden", contentVisibility: "hidden" }) }}
              >
                <FileViewer
                  filePath={tab.filePath}
                  cwd={tab.cwd ?? activeCwd ?? undefined}
                  sourceSessionId={tab.sourceSessionId}
                  gitRefreshKey={explorerRefreshKey}
                  initialDisplayMode={tab.initialDisplayMode}
                  initialState={tab.viewerState}
                  watchEnabled={fileWatchEnabled && active}
                  pdfPage={tab.pdfPage}
                  onStateChange={(viewerState) => handleFileViewerStateChange(
                    tab.id,
                    tab.viewerRevision ?? 0,
                    viewerState,
                  )}
                  onAttachSelection={rightPanelOpen && active ? handleFileAttach : undefined}
                  reveal={active && fileReveal?.path === tab.filePath ? fileReveal.target : undefined}
                  onRevealed={() => setFileReveal(null)}
                  onAtMention={handleAtMention}
                  onOpenFile={handleActiveFileOpen}
                  onStartEditing={() => setFileTabs((tabs) => pinFileTab(tabs, tab.id))}
                />
              </div>
            );
          })}
          {/* One Changes and one Files instance, full size as a view or docked beside a file: moving
              between the two keeps the tree's expansion and scroll. */}
          {/* Docked, a title row names the column and holds its collapse control (docs/ui.md). */}
          {changesViewCwd && ((showPanelView && panelView === "changes") || panelDock === "changes") && (
            <div
              className="panel-view-host"
              style={panelDock === "changes" ? panelDockStyle : { position: "absolute", inset: 0 }}
              {...(panelDock === "changes" ? { role: "complementary", "aria-label": panelDockLabel } : {})}
            >
              <div className="panel-view-host-body">
              <ChangesView
                cwd={changesViewCwd}
                refreshKey={explorerRefreshKey}
                active={rightPanelOpen}
                activePath={panelDock === "changes" ? activeFileTab?.filePath : undefined}
                scope={changesViewScope?.scope ?? changesScope}
                onScopeChange={setChangesScope}
                turnFiles={changesViewScope?.turnFiles ?? null}
                onOpenDiff={(filePath) => handleOpenDiff(filePath, changesViewCwd)}
                dockAction={panelDock === "changes" ? renderPanelDockCollapse() : undefined}
              />
              </div>
            </div>
          )}
          {filesViewCwd && (filesViewMounted || filesViewVisible) && (
            <div
              hidden={!filesViewShown}
              className="panel-view-host"
              style={panelDock === "files" ? panelDockStyle : { position: "absolute", inset: 0 }}
              {...(panelDock === "files" ? { role: "complementary", "aria-label": panelDockLabel } : {})}
            >
              <div className="panel-view-host-body">
              <FilesView
                cwd={filesViewCwd}
                active={filesViewVisible}
                refreshKey={explorerRefreshKey}
                onRefresh={handleExplorerRefresh}
                explorerRef={filesExplorerRef}
                onOpenFile={handleOpenFile}
                onAtMention={handleAtMention}
                onAtMentions={handleAtMentions}
                onFileMutation={handleFileMutation}
                reveal={explorerReveal}
                worktreeInfo={filesViewWorktreeInfo}
                projects={panelDock === "files" ? null : filesProjects}
                projectRoot={worktreeInfo?.forCwd === filesViewCwd ? worktreeInfo.projectRoot : filesViewCwd}
                homeCwd={panelDock === "files" ? null : shownCwd}
                onShowFolder={(path) => showInPanel(path, "files")}
                activePath={panelDock === "files" ? activeFileTab?.filePath : undefined}
                dockAction={panelDock === "files" ? renderPanelDockCollapse() : undefined}
              />
              </div>
            </div>
          )}
          {panelDockStrip && (
            <button
              type="button"
              className="panel-dock-strip"
              onClick={togglePanelDock}
              title={translate("panel.showDock", { name: panelDockLabel })}
              aria-label={translate("panel.showDock", { name: panelDockLabel })}
            >
              <span>{panelDockLabel}</span>
            </button>
          )}
          {/* Notes are global: no cwd needed (docs/notes.md). */}
          {notesOpened && showPanelView && panelView === "notes" && (
            <div className="panel-view-host" style={{ position: "absolute", inset: 0 }}>
              <div className="panel-view-host-body">
                <NotesView onInsert={handleInsertNote} />
              </div>
            </div>
          )}
          {!panelCwd && showPanelView && panelView !== "notes" && (
            <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-dim)", fontSize: 12 }}>
               {translate("files.noneOpen")}
            </div>
          )}
          {terminalTabs.map((tab) => (
            <div key={tab.id} hidden={tab.id !== activeFileTabId} style={{ width: "100%", height: "100%" }}>
              <TerminalPanel
                tab={tab}
                active={rightPanelOpen && tab.id === activeFileTabId}
                actionsSlot={tab.id === activeFileTabId ? terminalActionsSlot : null}
                onRestart={() => setTerminalTabs((tabs) => tabs.map((item) => item.id === tab.id ? { ...item, closing: "restart" } : item))}
                onClosed={() => handleTerminalClosed(tab)}
                onCloseError={() => setTerminalTabs((tabs) => tabs.map((item) => item.id === tab.id ? { ...item, closing: undefined } : item))}
              />
            </div>
          ))}
          {browserPage && (
            <div hidden={activeFileTabId !== BROWSER_TAB_ID} style={{ width: "100%", height: "100%" }}>
              <BrowserPanel
                page={browserPage}
                cwd={projectTrustCwd}
                onNavigate={handleOpenBrowser}
              />
            </div>
          )}
        </div>
      </div>
    </div>
    {settingsSection && (
      <SettingsPanel
        cwd={projectTrustCwd}
        sessionId={selectedSession?.id ?? null}
        initialSection={settingsSection}
        quoteSelectionEnabled={quoteSelectionEnabled}
        onQuoteSelectionChange={handleQuoteSelectionChange}
        soundEnabled={soundEnabled}
        onSoundToggle={onSoundToggle}
        onClose={() => {
          setSettingsSection(null);
          setModelsRefreshKey((key) => key + 1);
        }}
        onSessionReloaded={() => setSessionKey((key) => key + 1)}
        onModelsChanged={() => setModelsRefreshKey((key) => key + 1)}
      />
    )}
    {projectTrustDialogOpen && projectTrustCwd && (
      <ProjectTrustDialog
        cwd={projectTrustCwd}
        busy={projectTrustBusy}
        error={projectTrustError}
        onCancel={() => {
          if (!projectTrustBusy) setProjectTrustDialogOpen(false);
        }}
        onConfirm={() => void handleTrustProject()}
      />
    )}
    {recoveryPickerOpen && (
      <DirectoryPicker
        busy={recoveryPickerBusy}
        error={recoveryPickerError}
        onCancel={() => {
          if (!recoveryPickerBusy) {
            setRecoveryPickerOpen(false);
            setRecoveryPickerError(null);
          }
        }}
        onSelect={async (pickedPath) => {
          setRecoveryPickerBusy(true);
          setRecoveryPickerError(null);
          try {
            const response = await fetch("/api/cwd/validate", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ cwd: pickedPath }),
            });
            const data = await response.json().catch(() => ({})) as { cwd?: string; error?: string };
            if (!response.ok || !data.cwd) {
              setRecoveryPickerError(data.error ?? `HTTP ${response.status}`);
              return;
            }
            setRecoveryPickerOpen(false);
            setRequestedCwdDismissed(true);
            setInitialCwdError(null);
            setInitialCwdStatus("idle");
            setActiveCwd(data.cwd);
            handleNewSession(`recovery-${Date.now()}`, data.cwd);
          } catch (error) {
            setRecoveryPickerError(errorMessage(error));
          } finally {
            setRecoveryPickerBusy(false);
          }
        }}
      />
    )}
    </>
  );
}
