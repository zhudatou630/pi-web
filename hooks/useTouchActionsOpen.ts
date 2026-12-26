"use client";

import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

const TOUCH_TAP_MAX_MOVE_PX = 10;
const TOUCH_TAP_MAX_DURATION_MS = 500;
const INTERACTIVE_TAP_SELECTOR = 'a, button, input, textarea, select, summary, [role="button"], [role="link"], .quote-chip-body';

export interface TouchTapStart {
  pointerId: number;
  x: number;
  y: number;
  timeStamp: number;
  hadSelection: boolean;
}

export function isMessageActionRevealPointer(
  pointerType: string,
  canFineHover: boolean,
  options: { button?: number; latestTurn?: boolean } = {},
): boolean {
  const { button = 0, latestTurn = false } = options;
  if (latestTurn && !canFineHover) return false;
  if (pointerType === "touch") return true;
  if (canFineHover) return false;
  return pointerType === "pen" || (pointerType === "mouse" && button === 0);
}

export function isInteractiveTapTarget(target: EventTarget | null, boundary: Element | null): boolean {
  let node = target instanceof Element
    ? target
    : target instanceof Node
      ? target.parentElement
      : null;
  while (node && node !== boundary) {
    if (node.matches(INTERACTIVE_TAP_SELECTOR)) return true;
    node = node.parentElement;
  }
  return false;
}

export function isCompletedTouchTap(
  start: TouchTapStart | null,
  end: { pointerId: number; x: number; y: number; timeStamp: number; hasSelection: boolean },
): boolean {
  if (!start || start.pointerId !== end.pointerId) return false;
  if (start.hadSelection || end.hasSelection) return false;
  if (Math.hypot(end.x - start.x, end.y - start.y) > TOUCH_TAP_MAX_MOVE_PX) return false;
  if (end.timeStamp - start.timeStamp > TOUCH_TAP_MAX_DURATION_MS) return false;
  return true;
}

function hasTextSelection(): boolean {
  if (typeof window === "undefined") return false;
  const selection = window.getSelection();
  return Boolean(selection && !selection.isCollapsed);
}

function canDeviceFineHover(): boolean {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(hover: hover) and (pointer: fine)").matches);
}

function isTargetInScope(target: EventTarget | null, root: Element | null, scopeSelector?: string): boolean {
  if (!root || !(target instanceof Node) || !root.contains(target)) return false;
  if (!scopeSelector) return true;
  const element = target instanceof Element ? target : target.parentElement;
  const matched = element?.closest(scopeSelector);
  return Boolean(matched && root.contains(matched));
}

export function useTouchActionsOpen(
  rootRef: RefObject<HTMLDivElement | null>,
  options: { enabled?: boolean; latestTurn?: boolean; hitScopeSelector?: string; keepOpenSelector?: string } = {},
) {
  const { enabled = true, latestTurn = false, hitScopeSelector, keepOpenSelector } = options;
  const [open, setOpen] = useState(false);
  const tapRef = useRef<TouchTapStart | null>(null);
  const blockGhostClickRef = useRef(false);

  useEffect(() => {
    if (!enabled) setOpen(false);
  }, [enabled]);

  useEffect(() => {
    if (!open) return;
    const onDocumentPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (isTargetInScope(target, rootRef.current, hitScopeSelector)) return;
      const element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
      if (keepOpenSelector && element?.closest(keepOpenSelector)) return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", onDocumentPointerDown, { capture: true });
    return () => document.removeEventListener("pointerdown", onDocumentPointerDown, { capture: true });
  }, [open, rootRef, hitScopeSelector, keepOpenSelector]);

  const touchRevealProps = {
    onPointerDownCapture: () => {
      blockGhostClickRef.current = false;
    },
    onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!enabled) return;
      if (!event.isPrimary) {
        tapRef.current = null;
        return;
      }
      if (!isMessageActionRevealPointer(event.pointerType, canDeviceFineHover(), { button: event.button, latestTurn })) {
        tapRef.current = null;
        return;
      }
      if (!isTargetInScope(event.target, rootRef.current, hitScopeSelector) || isInteractiveTapTarget(event.target, rootRef.current)) {
        tapRef.current = null;
        return;
      }
      tapRef.current = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        timeStamp: event.timeStamp,
        hadSelection: hasTextSelection(),
      };
    },
    onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => {
      const start = tapRef.current;
      tapRef.current = null;
      if (!enabled || !start) return;
      if (!isCompletedTouchTap(start, {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        timeStamp: event.timeStamp,
        hasSelection: hasTextSelection(),
      })) return;
      // Touch browsers can synthesize a click after pointerup onto a newly enabled action button.
      if (!open) blockGhostClickRef.current = true;
      setOpen((prev) => !prev);
    },
    onPointerCancel: () => {
      tapRef.current = null;
    },
    onClickCapture: (event: ReactMouseEvent<HTMLDivElement>) => {
      if (!blockGhostClickRef.current) return;
      blockGhostClickRef.current = false;
      if (event.detail !== 0 && isInteractiveTapTarget(event.target, rootRef.current)) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
  };

  return { actionsOpen: enabled && open, touchRevealProps };
}
