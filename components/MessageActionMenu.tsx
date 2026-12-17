"use client";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useMenuDismiss } from "@/hooks/useMenuDismiss";

export interface ActionMenuItem {
  key: string;
  label: string;
  icon: ReactNode;
  onSelect: () => void;
}

export interface ActionMenuPositionInput {
  trigger: { top: number; bottom: number; left: number; right: number };
  menu: { width: number; height: number };
  viewport: { width: number; height: number };
  gap?: number;
  margin?: number;
}

/** Place a small popup menu below its trigger when space permits, otherwise above, clamped inside the viewport. */
export function computeActionMenuPosition({
  trigger,
  menu,
  viewport,
  gap = 4,
  margin = 8,
}: ActionMenuPositionInput): { top: number; left: number } {
  const below = trigger.bottom + gap + menu.height <= viewport.height - margin;
  const top = below
    ? trigger.bottom + gap
    : Math.max(margin, trigger.top - gap - menu.height);
  const maxLeft = Math.max(margin, viewport.width - margin - menu.width);
  const left = Math.min(Math.max(margin, trigger.left), maxLeft);
  return { top, left };
}

interface MessageActionMenuProps {
  items: ActionMenuItem[];
  title: string;
  ariaLabel: string;
  className?: string;
  style?: CSSProperties;
  dataCopied?: "true";
  disabled?: boolean;
  /** Return true to consume the trigger click without opening the menu (e.g. pending share retry). */
  onBeforeOpen?: () => boolean;
  children: ReactNode;
}

export function MessageActionMenu({
  items,
  title,
  ariaLabel,
  className,
  style,
  dataCopied,
  disabled,
  onBeforeOpen,
  children,
}: MessageActionMenuProps) {
  const menuId = useId();
  const rootRef = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const focusFirstOnOpenRef = useRef(false);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const close = useCallback(() => setOpen(false), []);
  useMenuDismiss(open, rootRef, close, menuRef);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const update = () => {
      const triggerRect = buttonRef.current?.getBoundingClientRect();
      if (!triggerRect) return;
      const menuEl = menuRef.current;
      // offsetWidth/offsetHeight ignore the menu-surface-in entry transform.
      const menuSize = {
        width: menuEl?.offsetWidth || 156,
        height: menuEl?.offsetHeight || items.length * 26 + 10,
      };
      setPos(computeActionMenuPosition({
        trigger: triggerRect,
        menu: menuSize,
        viewport: { width: window.innerWidth, height: window.innerHeight },
      }));
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [open, items.length]);

  useEffect(() => {
    if (!open || !focusFirstOnOpenRef.current) return;
    focusFirstOnOpenRef.current = false;
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
  }, [open]);

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
    if (buttons.length === 0) return;
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      buttons[(current + 1) % buttons.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      buttons[(current - 1 + buttons.length) % buttons.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      buttons[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      buttons[buttons.length - 1]?.focus();
    } else if (event.key === "Tab") {
      setOpen(false);
    }
  };

  const toggle = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (!open && onBeforeOpen?.()) return;
    const nextOpen = !open;
    // Keyboard activation (Enter/Space) reports detail === 0; land focus on the first item.
    focusFirstOnOpenRef.current = nextOpen && event.detail === 0;
    setOpen(nextOpen);
  };

  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled || open) return;
    if (event.key !== "ArrowDown") return;
    if (onBeforeOpen?.()) return;
    event.preventDefault();
    focusFirstOnOpenRef.current = true;
    setOpen(true);
  };

  return (
    <span ref={rootRef} data-export-exclude="" style={{ display: "inline-flex" }}>
      <button
        ref={buttonRef}
        type="button"
        className={className}
        style={style}
        data-copied={dataCopied}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        title={title}
        aria-label={ariaLabel}
        onClick={toggle}
        onKeyDown={onTriggerKeyDown}
      >
        {children}
      </button>
      {open && typeof document !== "undefined" && createPortal(
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={ariaLabel}
          className="menu-surface message-action-menu"
          style={{
            position: "fixed",
            top: pos?.top ?? -9999,
            left: pos?.left ?? -9999,
            zIndex: 900,
            minWidth: 148,
          }}
          onKeyDown={onMenuKeyDown}
        >
          {items.map((item) => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                buttonRef.current?.focus();
                item.onSelect();
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 14, flexShrink: 0 }}>
                {item.icon}
              </span>
              <span>{item.label}</span>
            </button>
          ))}
        </div>,
        document.body,
      )}
    </span>
  );
}
