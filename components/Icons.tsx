import type { ComponentPropsWithoutRef } from "react";

// A 24-unit glyph uses a box one pixel larger than the text it sits with.
export function iconStroke(size: number, grid = 24): number {
  return Math.round(11 * grid / size) / 10;
}

type FrameProps = Omit<ComponentPropsWithoutRef<"svg">, "width" | "height" | "viewBox" | "strokeWidth"> & { size: number; grid?: number };

export function SvgFrame({ size, grid = 24, ...props }: FrameProps) {
  return <svg width={size} height={size} viewBox={`0 0 ${grid} ${grid}`} fill="none" stroke="currentColor" strokeWidth={iconStroke(size, grid)} strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true" {...props} />;
}

export function Icon(props: FrameProps & { size: 10 | 12 | 13 | 14 | 15 | 16 }) {
  return <SvgFrame {...props} />;
}
