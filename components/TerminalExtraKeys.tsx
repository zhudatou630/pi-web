"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type PointerEvent } from "react";
import { useI18n } from "@/hooks/useI18n";
import {
  NO_TERMINAL_MODIFIERS,
  TERMINAL_EXTRA_KEY_ROWS,
  TERMINAL_REPEATING_KEYS,
  type TerminalExtraKey,
  type TerminalModifier,
  type TerminalModifiers,
} from "@/lib/terminal-extra-keys";

// Left and right are ↓ and ↑ turned 90deg: Sarasa Term's ← and → are drawn much
// smaller than its ↑ and ↓, so four real arrows would not match.
const KEY_LABELS: Record<TerminalExtraKey | TerminalModifier, string> = {
  Escape: "ESC", "/": "/", "-": "-", Home: "HOME", ArrowUp: "↑", End: "END", PageUp: "PGUP",
  Tab: "TAB", ctrl: "CTRL", alt: "ALT", ArrowLeft: "↓", ArrowDown: "↓", ArrowRight: "↑", PageDown: "PGDN",
};

const KEY_NAMES: Partial<Record<TerminalExtraKey, string>> = {
  ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right", PageUp: "Page Up", PageDown: "Page Down",
};

const REPEAT_DELAY_MS = 400;
const REPEAT_INTERVAL_MS = 50;

// Portrait comes from the screen, never the viewport: the soft keyboard makes
// the viewport wider than tall, and the keys must stay while it is open.
function isPortrait(): boolean {
  const type = window.screen.orientation?.type;
  if (type) return type.startsWith("portrait");
  const angle = (window as { orientation?: number }).orientation;
  if (typeof angle === "number") return angle % 180 === 0;
  return window.innerHeight >= window.innerWidth;
}

function subscribeTouchPortrait(callback: () => void): () => void {
  const coarse = window.matchMedia("(pointer: coarse)");
  coarse.addEventListener("change", callback);
  window.screen.orientation?.addEventListener("change", callback);
  window.addEventListener("orientationchange", callback);
  window.addEventListener("resize", callback);
  return () => {
    coarse.removeEventListener("change", callback);
    window.screen.orientation?.removeEventListener("change", callback);
    window.removeEventListener("orientationchange", callback);
    window.removeEventListener("resize", callback);
  };
}

const getTouchPortrait = () => window.matchMedia("(pointer: coarse)").matches && isPortrait();

/** Termux-style keys only on a touch screen held in portrait. */
export function useTerminalExtraKeysVisible(): boolean {
  return useSyncExternalStore(subscribeTouchPortrait, getTouchPortrait, () => false);
}

export function useTerminalModifiers() {
  // CTRL / ALT are one-shot: the ref also serves key repeats and native input callbacks.
  const [modifiers, setModifiers] = useState<TerminalModifiers>(NO_TERMINAL_MODIFIERS);
  const modifiersRef = useRef(modifiers);
  const consumeModifiers = useCallback(() => {
    const current = modifiersRef.current;
    if (current.ctrl || current.alt) {
      modifiersRef.current = NO_TERMINAL_MODIFIERS;
      setModifiers(NO_TERMINAL_MODIFIERS);
    }
    return current;
  }, []);
  const toggleModifier = (modifier: TerminalModifier) => {
    const next = { ...modifiersRef.current, [modifier]: !modifiersRef.current[modifier] };
    modifiersRef.current = next;
    setModifiers(next);
  };
  return { modifiers, consumeModifiers, toggleModifier };
}

interface Props {
  modifiers: TerminalModifiers;
  onKey: (key: TerminalExtraKey) => void;
  onToggleModifier: (modifier: TerminalModifier) => void;
  /** Adds a two-row PASTE key. Runs on click: reading the clipboard needs that user activation (iOS). */
  onPaste?: () => void;
}

export function TerminalExtraKeys({ modifiers, onKey, onToggleModifier, onPaste }: Props) {
  const { t } = useI18n();
  const repeatTimer = useRef<number | null>(null);

  const stopRepeat = () => {
    if (repeatTimer.current !== null) window.clearTimeout(repeatTimer.current);
    repeatTimer.current = null;
  };
  useEffect(() => stopRepeat, []);

  // preventDefault on pointer/mouse down keeps focus in the terminal textarea, so the
  // soft keyboard stays up while a key is tapped.
  const activate = (key: TerminalExtraKey | TerminalModifier) => {
    if (key === "ctrl" || key === "alt") onToggleModifier(key);
    else onKey(key);
  };
  const press = (event: PointerEvent<HTMLButtonElement>, key: TerminalExtraKey | TerminalModifier) => {
    event.preventDefault();
    if (event.button !== 0) return;
    stopRepeat();
    activate(key);
    if (key === "ctrl" || key === "alt" || !TERMINAL_REPEATING_KEYS.has(key)) return;
    const repeat = () => {
      onKey(key);
      repeatTimer.current = window.setTimeout(repeat, REPEAT_INTERVAL_MS);
    };
    repeatTimer.current = window.setTimeout(repeat, REPEAT_DELAY_MS);
  };

  return (
    <div className={onPaste ? "terminal-extra-keys has-paste" : "terminal-extra-keys"} role="toolbar" aria-label={t("terminal.extraKeys")}>
      {TERMINAL_EXTRA_KEY_ROWS.flat().map((key) => {
        const modifier = key === "ctrl" || key === "alt";
        return (
          <button
            key={key}
            type="button"
            tabIndex={-1}
            className={modifier && modifiers[key] ? "is-active" : undefined}
            aria-pressed={modifier ? modifiers[key] : undefined}
            aria-label={modifier ? undefined : KEY_NAMES[key]}
            onPointerDown={(event) => press(event, key)}
            // A screen reader (or keyboard) activates with a synthesized click
            // (detail 0); a real tap already acted on pointerdown.
            onClick={(event) => { if (event.detail === 0) activate(key); }}
            onPointerUp={stopRepeat}
            onPointerCancel={stopRepeat}
            onPointerLeave={stopRepeat}
            onMouseDown={(event) => event.preventDefault()}
            onContextMenu={(event) => event.preventDefault()}
          >
            {key === "ArrowLeft" || key === "ArrowRight" ? <span className="is-rotated">{KEY_LABELS[key]}</span> : KEY_LABELS[key]}
          </button>
        );
      })}
      {onPaste && (
        <button
          type="button"
          tabIndex={-1}
          className="terminal-extra-keys-paste"
          aria-label={t("terminal.paste")}
          onPointerDown={(event) => event.preventDefault()}
          onMouseDown={(event) => event.preventDefault()}
          onContextMenu={(event) => event.preventDefault()}
          onClick={onPaste}
        >
          PASTE
        </button>
      )}
    </div>
  );
}
