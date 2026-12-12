import type { CSSProperties } from "react";

export interface MenuRect {
  top: number;
  right: number;
  bottom: number;
  left: number;
  width: number;
}

/** Grace period so a mouse moving diagonally from a trigger row into its flyout does not dismiss it. */
export const FLYOUT_CLOSE_DELAY_MS = 120;

export function rectOf(element: Element | null | undefined): MenuRect | null {
  const rect = element?.getBoundingClientRect();
  return rect ? { top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left, width: rect.width } : null;
}

/** For the keyboard, which has no pointer of its own: a flyout where a mouse is the primary pointer. */
export function hasFinePointer(): boolean {
  if (typeof window === "undefined") return true;
  return window.matchMedia?.("(hover: hover) and (pointer: fine)").matches ?? true;
}

/** A mouse hovers and clicks rows; a finger or pen taps (touchscreen laptops have both). */
export function isMousePointer(event: { nativeEvent: Event }): boolean {
  const type = (event.nativeEvent as PointerEvent).pointerType;
  return type ? type === "mouse" : hasFinePointer();
}

export interface ComputeFlyoutStyleOptions {
  panel: MenuRect;
  row: MenuRect;
  viewportWidth: number;
  viewportHeight: number;
  /** Fixed right/bottom offsets still use the layout viewport, even when only part is visible. */
  visible?: Pick<VisualViewport, "offsetLeft" | "offsetTop" | "width" | "height"> | null;
  /** Minimum horizontal space required before flipping to the opposite side. */
  estimatedWidth?: number;
  /** Approximate flyout height used to decide whether to align from the row's bottom instead. */
  estimatedHeight?: number;
  /** Extra top inset above the first item (e.g. a group caption inside the flyout). */
  topOffset?: number;
  gap?: number;
  margin?: number;
  minWidth?: number;
  maxHeight?: number;
  zIndex?: number;
}

/**
 * Places a submenu flyout beside its parent menu, level with the trigger row.
 * Prefers the right side, flips left when space runs out (e.g. right-aligned menus),
 * and flips upward when the bottom would clip the viewport.
 */
export function computeFlyoutStyle({
  panel,
  row,
  viewportWidth,
  viewportHeight,
  visible,
  estimatedWidth = 160,
  estimatedHeight = 140,
  topOffset = 0,
  gap = 4,
  margin = 8,
  minWidth = 140,
  maxHeight,
  zIndex = 501,
}: ComputeFlyoutStyleOptions): CSSProperties {
  const left = visible?.offsetLeft ?? 0;
  const top = visible?.offsetTop ?? 0;
  const right = left + (visible?.width ?? viewportWidth);
  const bottom = top + (visible?.height ?? viewportHeight);
  const spaceRight = right - (panel.right + gap) - margin;
  const spaceLeft = panel.left - gap - margin - left;
  const placeRight = spaceRight >= estimatedWidth || spaceRight >= spaceLeft;

  const horizontal: CSSProperties = placeRight
    ? { left: Math.max(left + margin, panel.right + gap), maxWidth: Math.max(minWidth, spaceRight) }
    : { right: Math.max(viewportWidth - right + margin, viewportWidth - panel.left + gap), maxWidth: Math.max(minWidth, spaceLeft) };

  const idealTop = row.top - 4 - topOffset;
  const vertical: CSSProperties = idealTop + estimatedHeight > bottom - margin
    ? { bottom: Math.max(viewportHeight - bottom + margin, viewportHeight - row.bottom - 4) }
    : { top: Math.max(top + margin, idealTop) };

  return {
    position: "fixed",
    ...horizontal,
    ...vertical,
    zIndex,
    minWidth,
    ...(maxHeight != null ? { maxHeight } : undefined),
  };
}
