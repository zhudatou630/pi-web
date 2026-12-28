import type { CSSProperties } from "react";
import { iconStroke } from "./Icons";

export function SubagentIcon({
  size = 13,
  className,
  style,
}: {
  size?: number;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={iconStroke(size)}
      strokeLinecap="square"
      strokeLinejoin="miter"
      aria-hidden="true"
      className={className}
      style={{ flexShrink: 0, ...style }}
    >
      <rect x="2" y="8" width="14" height="14" />
      <path d="M8 2h14v14" />
    </svg>
  );
}
