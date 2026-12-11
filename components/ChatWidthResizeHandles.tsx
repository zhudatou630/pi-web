"use client";

import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
} from "react";
import {
  CHAT_CONTENT_WIDTH_DEFAULT,
  CHAT_CONTENT_WIDTH_MIN,
  CHAT_CONTENT_WIDTH_RESIZE_MIN_AVAILABLE,
  computeDraggedChatContentWidth,
  getEffectiveMaxChatContentWidth,
  previewChatContentWidth,
  useChatAppearance,
} from "@/hooks/useChatAppearance";
import { useI18n } from "@/hooks/useI18n";
import { PANEL_RESIZE_END_EVENT } from "@/lib/panel-layout";

type ResizeEdge = "left" | "right";

interface DragState {
  pointerId: number;
  edge: ResizeEdge;
  startX: number;
  startWidth: number;
  originalWidth: number;
  availableWidth: number | null;
  latestWidth: number;
  didMove: boolean;
  target: HTMLDivElement;
  previousCursor: string;
  previousUserSelect: string;
}

interface WidthBadge {
  width: number;
  isDefault: boolean;
}

interface Props {
  containerRef: RefObject<HTMLElement | null>;
  composerRef: RefObject<HTMLElement | null>;
}

const DRAG_MOVE_THRESHOLD_PX = 2;
const TRANSIENT_BADGE_MS = 900;

function measureAvailableWidth(container: HTMLElement | null): number | null {
  if (!container || typeof window === "undefined") return null;
  const styles = window.getComputedStyle(container);
  const padLeft = Number.parseFloat(styles.paddingLeft) || 0;
  const padRight = Number.parseFloat(styles.paddingRight) || 0;
  return Math.max(0, Math.floor(container.clientWidth - padLeft - padRight));
}

function computeDragWidth(drag: DragState, clientX: number) {
  return computeDraggedChatContentWidth(drag.startWidth, clientX - drag.startX, drag.edge, drag.availableWidth);
}

function isUnchangedAtNarrowCeiling(drag: DragState, width: number): boolean {
  return drag.originalWidth > drag.startWidth && width === drag.startWidth;
}

export const ChatWidthResizeHandles = memo(function ChatWidthResizeHandles({ containerRef, composerRef }: Props) {
  const { t } = useI18n();
  const { width, setWidth } = useChatAppearance();
  const [availableWidth, setAvailableWidth] = useState<number | null>(null);
  const [activeEdge, setActiveEdge] = useState<ResizeEdge | null>(null);
  const [badge, setBadge] = useState<WidthBadge | null>(null);

  const dragRef = useRef<DragState | null>(null);
  const rafRef = useRef<number | null>(null);
  const pendingClientXRef = useRef<number | null>(null);
  const badgeTimerRef = useRef<number | null>(null);

  const clearBadgeTimer = useCallback(() => {
    if (badgeTimerRef.current !== null) {
      window.clearTimeout(badgeTimerRef.current);
      badgeTimerRef.current = null;
    }
  }, []);

  const flashBadge = useCallback((next: WidthBadge) => {
    clearBadgeTimer();
    setBadge(next);
    badgeTimerRef.current = window.setTimeout(() => {
      badgeTimerRef.current = null;
      if (!dragRef.current) setBadge(null);
    }, TRANSIENT_BADGE_MS);
  }, [clearBadgeTimer]);

  const cancelPendingFrame = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const applyPendingDragFrame = useCallback(() => {
    const drag = dragRef.current;
    const clientX = pendingClientXRef.current;
    pendingClientXRef.current = null;
    if (!drag || clientX === null) return;
    const next = computeDragWidth(drag, clientX);
    drag.latestWidth = next.width;
    previewChatContentWidth(isUnchangedAtNarrowCeiling(drag, next.width) ? drag.originalWidth : next.width);
    setBadge((prev) => (
      prev && prev.width === next.width && prev.isDefault === next.snappedToDefault
        ? prev
        : { width: next.width, isDefault: next.snappedToDefault }
    ));
  }, []);

  const restoreBodyState = useCallback((drag: DragState) => {
    document.body.style.cursor = drag.previousCursor;
    document.body.style.userSelect = drag.previousUserSelect;
    delete document.documentElement.dataset.chatWidthResizing;
    window.dispatchEvent(new Event(PANEL_RESIZE_END_EVENT));
  }, []);

  const finishDrag = useCallback((pointerId: number, commit: boolean) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== pointerId) return;

    cancelPendingFrame();
    if (commit && drag.didMove && pendingClientXRef.current !== null) {
      drag.latestWidth = computeDragWidth(drag, pendingClientXRef.current).width;
    }
    pendingClientXRef.current = null;
    dragRef.current = null;

    restoreBodyState(drag);
    setActiveEdge(null);
    setBadge(null);

    try {
      if (drag.target.hasPointerCapture(pointerId)) {
        drag.target.releasePointerCapture(pointerId);
      }
    } catch {
      // Browser may have already released capture after pointer cancellation.
    }

    if (drag.didMove) {
      if (commit && !isUnchangedAtNarrowCeiling(drag, drag.latestWidth)) setWidth(drag.latestWidth);
      else previewChatContentWidth(drag.originalWidth);
    }
  }, [cancelPendingFrame, restoreBodyState, setWidth]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const update = () => {
      const measured = measureAvailableWidth(container);
      setAvailableWidth((prev) => (prev === measured ? prev : measured));
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(container);
    return () => observer.disconnect();
  }, [containerRef]);

  useEffect(() => {
    if (!activeEdge) return;
    const commitActiveDrag = () => {
      const drag = dragRef.current;
      if (drag) finishDrag(drag.pointerId, true);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") commitActiveDrag();
    };
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const drag = dragRef.current;
      if (!drag) return;
      event.preventDefault();
      event.stopPropagation();
      finishDrag(drag.pointerId, false);
    };
    window.addEventListener("blur", commitActiveDrag);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("keydown", onWindowKeyDown, true);
    return () => {
      window.removeEventListener("blur", commitActiveDrag);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("keydown", onWindowKeyDown, true);
    };
  }, [activeEdge, finishDrag]);

  useEffect(() => {
    return () => {
      clearBadgeTimer();
      cancelPendingFrame();
      const drag = dragRef.current;
      if (!drag) return;
      dragRef.current = null;
      restoreBodyState(drag);
      if (drag.didMove) previewChatContentWidth(drag.originalWidth);
    };
  }, [cancelPendingFrame, clearBadgeTimer, restoreBodyState]);

  const startDrag = useCallback((edge: ResizeEdge, event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    // Leave pointerdown bubbling so open composer/model popovers dismiss before resize begins.
    event.preventDefault();

    const active = dragRef.current;
    if (active) finishDrag(active.pointerId, true);
    clearBadgeTimer();

    const currentAvailable = measureAvailableWidth(containerRef.current);
    const effectiveMax = getEffectiveMaxChatContentWidth(currentAvailable);
    const renderedWidth = composerRef.current?.getBoundingClientRect().width;
    const startWidth = typeof renderedWidth === "number" && Number.isFinite(renderedWidth) && renderedWidth > 0
      ? Math.min(effectiveMax, Math.max(CHAT_CONTENT_WIDTH_MIN, Math.round(renderedWidth)))
      : Math.min(effectiveMax, width);

    const target = event.currentTarget;
    try {
      target.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic or detached pointer events may reject capture.
    }

    dragRef.current = {
      pointerId: event.pointerId,
      edge,
      startX: event.clientX,
      startWidth,
      originalWidth: width,
      availableWidth: currentAvailable,
      latestWidth: startWidth,
      didMove: false,
      target,
      previousCursor: document.body.style.cursor,
      previousUserSelect: document.body.style.userSelect,
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    document.documentElement.dataset.chatWidthResizing = "";
    setActiveEdge(edge);
  }, [clearBadgeTimer, composerRef, containerRef, finishDrag, width]);

  const handlePointerMove = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (event.pointerType === "mouse" && event.buttons === 0) {
      finishDrag(event.pointerId, true);
      return;
    }
    event.preventDefault();

    const deltaX = event.clientX - drag.startX;
    if (!drag.didMove && Math.abs(deltaX) < DRAG_MOVE_THRESHOLD_PX) return;
    drag.didMove = true;
    pendingClientXRef.current = event.clientX;
    if (rafRef.current === null) {
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null;
        applyPendingDragFrame();
      });
    }
  }, [applyPendingDragFrame, finishDrag]);

  const handlePointerEnd = useCallback((event: PointerEvent<HTMLDivElement>) => {
    finishDrag(event.pointerId, true);
  }, [finishDrag]);

  const handlePointerCancel = useCallback((event: PointerEvent<HTMLDivElement>) => {
    finishDrag(event.pointerId, false);
  }, [finishDrag]);

  const handleReset = useCallback(() => {
    if (dragRef.current) return;
    setWidth(CHAT_CONTENT_WIDTH_DEFAULT);
    flashBadge({ width: CHAT_CONTENT_WIDTH_DEFAULT, isDefault: true });
  }, [flashBadge, setWidth]);

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (dragRef.current) return;
    const effectiveMax = getEffectiveMaxChatContentWidth(measureAvailableWidth(containerRef.current));
    const current = Math.min(effectiveMax, width);
    const step = event.shiftKey ? 40 : 20;
    let next: number | null = null;
    let keepStoredWider = false;

    if (event.key === "ArrowRight") {
      if (width > effectiveMax) keepStoredWider = true;
      else next = Math.min(effectiveMax, current + step);
    } else if (event.key === "ArrowLeft") {
      next = Math.max(CHAT_CONTENT_WIDTH_MIN, current - step);
    } else if (event.key === "Home") {
      next = CHAT_CONTENT_WIDTH_MIN;
    } else if (event.key === "End") {
      if (width > effectiveMax) keepStoredWider = true;
      else next = effectiveMax;
    } else if (event.key === "Enter") {
      next = CHAT_CONTENT_WIDTH_DEFAULT;
    }

    if (next === null && !keepStoredWider) return;
    event.preventDefault();
    if (keepStoredWider) {
      flashBadge({ width: effectiveMax, isDefault: effectiveMax === CHAT_CONTENT_WIDTH_DEFAULT });
      return;
    }
    setWidth(next!);
    flashBadge({ width: next!, isDefault: next === CHAT_CONTENT_WIDTH_DEFAULT });
  }, [containerRef, flashBadge, setWidth, width]);

  const canResize = activeEdge !== null || (availableWidth !== null && availableWidth >= CHAT_CONTENT_WIDTH_RESIZE_MIN_AVAILABLE);
  if (!canResize) return null;

  const effectiveMax = getEffectiveMaxChatContentWidth(availableWidth);
  const rawValue = badge?.width ?? Math.min(effectiveMax, width);
  const ariaValueNow = Math.min(effectiveMax, Math.max(CHAT_CONTENT_WIDTH_MIN, rawValue));
  const ariaValueText = ariaValueNow === CHAT_CONTENT_WIDTH_DEFAULT
    ? `${ariaValueNow} px (${t("i18n.default")})`
    : `${ariaValueNow} px`;
  const hint = `${t("layout.resizeChatWidth")}: ${t("layout.resizeHint")}`;

  return (
    <>
      <div
        aria-hidden="true"
        className={`chat-width-resize-handle chat-width-resize-handle-left${activeEdge === "left" ? " is-resizing" : activeEdge === "right" ? " is-peer-resizing" : ""}`}
        data-chat-width-handle="left"
        title={hint}
        onDoubleClick={handleReset}
        onPointerDown={(event) => startDrag("left", event)}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerCancel}
        onLostPointerCapture={handlePointerEnd}
      />
      <div
        role="separator"
        tabIndex={0}
        aria-label={t("layout.resizeChatWidth")}
        aria-orientation="vertical"
        aria-valuemin={CHAT_CONTENT_WIDTH_MIN}
        aria-valuemax={effectiveMax}
        aria-valuenow={ariaValueNow}
        aria-valuetext={ariaValueText}
        className={`chat-width-resize-handle chat-width-resize-handle-right${activeEdge === "right" ? " is-resizing" : activeEdge === "left" ? " is-peer-resizing" : ""}`}
        data-chat-width-handle="right"
        title={hint}
        onDoubleClick={handleReset}
        onKeyDown={handleKeyDown}
        onPointerDown={(event) => startDrag("right", event)}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerCancel}
        onLostPointerCapture={handlePointerEnd}
      />
      {badge && (
        <div
          aria-hidden="true"
          className={`chat-width-resize-badge${badge.isDefault ? " is-default" : ""}`}
        >
          <span>{badge.width}px</span>
          {badge.isDefault && <span className="chat-width-resize-badge-note">· {t("i18n.default")}</span>}
        </div>
      )}
    </>
  );
});
