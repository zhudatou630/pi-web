export const MOBILE_MAX_WIDTH = 640;
export const SPLIT_PANEL_MIN_WIDTH = 960;

export const SIDEBAR_DEFAULT_WIDTH = 260;
export const SIDEBAR_MIN_WIDTH = 180;
export const SIDEBAR_MAX_WIDTH = 480;

export const RIGHT_PANEL_FALLBACK_WIDTH = 560;
export const RIGHT_PANEL_MIN_WIDTH = 300;
export const RIGHT_PANEL_MAX_WIDTH = 1200;

/** Fired on window when a panel divider drag ends. Width observers that skip work while
 * `isPanelResizing()` catch up on it (the release itself changes no size, so they get no callback). */
export const PANEL_RESIZE_END_EVENT = "pi:panel-resize-end";

export function isPanelResizing(): boolean {
  return typeof document !== "undefined" && (
    document.documentElement.dataset.panelResizing !== undefined
    || document.documentElement.dataset.chatWidthResizing !== undefined
  );
}

export const CHAT_SPLIT_MIN_WIDTH = 600;
export const CHAT_SPLIT_PANE_MIN_WIDTH = 280;
export const CHAT_SPLIT_HANDLE_WIDTH = 12;

const COMPACT_CHAT_MIN_WIDTH = 320;
const DESKTOP_CHAT_MIN_WIDTH = 420;

// Side panels open over different distances. Equal durations make the wider one feel faster;
// scaling linearly makes it drag. Grow with sqrt(distance), anchored at the default sidebar.
const PANEL_TRANSITION_BASE_MS = 200;
const PANEL_TRANSITION_MAX_MS = 360;

export function getPanelTransitionMs(width: number): number {
  const ms = PANEL_TRANSITION_BASE_MS * Math.sqrt(Math.max(width, 1) / SIDEBAR_DEFAULT_WIDTH);
  return Math.round(Math.min(ms, PANEL_TRANSITION_MAX_MS));
}

export function clampPanelWidth(width: number, minWidth: number, maxWidth: number): number {
  const finiteWidth = Number.isFinite(width) ? width : minWidth;
  const effectiveMax = Math.max(minWidth, maxWidth);
  return Math.round(Math.max(minWidth, Math.min(effectiveMax, finiteWidth)));
}

export function getDefaultRightPanelWidth(viewportWidth: number): number {
  return clampPanelWidth(viewportWidth * 0.42, 360, 640);
}

export function getChatSplitRatioBounds(containerWidth: number): { min: number; max: number } {
  return {
    min: Math.max(0.2, CHAT_SPLIT_PANE_MIN_WIDTH / containerWidth),
    max: Math.min(0.8, (containerWidth - CHAT_SPLIT_HANDLE_WIDTH - CHAT_SPLIT_PANE_MIN_WIDTH) / containerWidth),
  };
}

export function getSidebarMaxWidth(options: {
  viewportWidth: number;
  rightPanelOpen: boolean;
  rightPanelWidth: number;
}): number {
  const { viewportWidth, rightPanelOpen, rightPanelWidth } = options;
  if (viewportWidth <= MOBILE_MAX_WIDTH) return SIDEBAR_MAX_WIDTH;

  const compact = viewportWidth < SPLIT_PANEL_MIN_WIDTH;
  const chatWidth = compact ? COMPACT_CHAT_MIN_WIDTH : DESKTOP_CHAT_MIN_WIDTH;
  const visibleRightPanelWidth = !compact && rightPanelOpen ? rightPanelWidth : 0;
  return Math.min(SIDEBAR_MAX_WIDTH, viewportWidth - chatWidth - visibleRightPanelWidth);
}

export function getRightPanelMaxWidth(options: {
  viewportWidth: number;
  sidebarOpen: boolean;
  sidebarWidth: number;
}): number {
  const { viewportWidth, sidebarOpen, sidebarWidth } = options;
  if (viewportWidth < SPLIT_PANEL_MIN_WIDTH) return RIGHT_PANEL_MAX_WIDTH;

  const visibleSidebarWidth = sidebarOpen ? sidebarWidth : 0;
  return Math.min(
    RIGHT_PANEL_MAX_WIDTH,
    viewportWidth - DESKTOP_CHAT_MIN_WIDTH - visibleSidebarWidth,
  );
}
