"use client";

import type { MessageKey } from "@/lib/i18n/types";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITerminalOptions } from "@xterm/xterm";
import { useI18n } from "@/hooks/useI18n";
import { createSilenceWatchdog } from "@/lib/sse-watchdog";
import { createTerminalWriter, terminalRequest } from "@/lib/terminal-client";
import { stripPasteMarkers } from "@/lib/terminal-input";
import { attachTouchPaste, canReadClipboard, terminalPasteListener } from "@/lib/terminal-touch-paste";
import {
  applyTerminalModifiers,
  terminalExtraKeySequence,
  type TerminalExtraKey,
} from "@/lib/terminal-extra-keys";
import type { TerminalEvent } from "@/lib/terminal-manager";
import { TerminalExtraKeys, useTerminalExtraKeysVisible, useTerminalModifiers } from "./TerminalExtraKeys";
import type { TerminalTab } from "./terminal-tab-state";
import { isTerminalLight, setTerminalLight, subscribeTerminalTheme, TERMINAL_THEMES } from "./terminal-theme";

type TerminalStatus = "connecting" | "ready" | "exited" | "error";

const STATUS_KEYS: Record<TerminalStatus, MessageKey> = {
  connecting: "terminal.connecting",
  ready: "terminal.ready",
  exited: "terminal.exited",
  error: "terminal.error",
};

interface Props {
  tab: TerminalTab;
  active: boolean;
  /** Workspace header slot for this tab's actions; set only while the tab is selected. */
  actionsSlot: HTMLElement | null;
  onNew: () => void;
  onRestart: () => void;
  onClosed: () => void;
  onCloseError: () => void;
}

export const TERMINAL_OPTIONS = {
  // Neutral 2px bar (theme cursor = foreground); programs like vim still switch shapes themselves.
  cursorBlink: true,
  cursorStyle: "bar",
  cursorWidth: 2,
  cursorInactiveStyle: "bar",
  fontSize: 13,
  lineHeight: 1.25,
  scrollback: 8000,
  // On, xterm drops text an IME commits as `insertText`, how Chinese IMEs type punctuation (xtermjs/xterm.js#3679).
  screenReaderMode: false,
  // Programs can send their own colors; keep their text readable on our backgrounds.
  minimumContrastRatio: 4.5,
  disableStdin: true,
} satisfies ITerminalOptions;

function shouldAutofocusTerminal() {
  // Let a tap open the software keyboard on touch devices.
  return window.matchMedia("(pointer: fine)").matches;
}

function createTerminalOutput(terminal: Terminal, attachToExistingShell: boolean) {
  let offset: number | undefined;
  let parsingReplay = false;

  return {
    get offset() { return offset; },
    // xterm's replies are escape sequences; typed text in the same few milliseconds still goes through.
    isReplayReply(data: string) { return parsingReplay && data.startsWith("\x1b"); },
    write(event: Extract<TerminalEvent, { type: "output" }>) {
      // Only the first snapshot of a panel attaching to a running shell (restored tab, explicit
      // reconnect) redraws output another page may have answered. Once this panel has a cursor,
      // the server sends only output past it (a reset means the cursor fell outside the backlog).
      const replay = event.reset === true && offset === undefined && attachToExistingShell;
      if (event.reset) terminal.reset();
      else if (offset !== undefined && event.offset <= offset) return;
      offset = event.offset;
      if (!event.data) return;
      if (!replay) {
        terminal.write(event.data);
        return;
      }

      // xterm parses writes in order: the empty write's callback runs once queued live output
      // is parsed, right before the replay, whose own callback runs once it is parsed.
      terminal.write("", () => { parsingReplay = true; });
      terminal.write(event.data, () => { parsingReplay = false; });
    },
  };
}

/** Fits a shown panel and sends its size; a hidden one would redraw a running TUI unseen at a stale size. */
export function createTerminalSizeSync(isShown: () => boolean, fit: () => void, send: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => clearTimeout(timer);
  return {
    cancel,
    sync() {
      cancel();
      if (!isShown()) return;
      fit();
      // A panel drag changes cols every few pixels; each PTY resize makes the shell or TUI redraw.
      // Sent even if fit() changed nothing: the PTY may have missed the size while hidden.
      timer = setTimeout(() => { if (isShown()) send(); }, 150);
    },
  };
}

export function TerminalPanel({ tab, active, actionsSlot, onNew, onRestart, onClosed, onCloseError }: Props) {
  const { t } = useI18n();
  const { id, cwd, restored } = tab;
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const syncSizeRef = useRef<(() => void) | null>(null);
  const wasActiveRef = useRef(active);
  const activeRef = useRef(active);
  activeRef.current = active;
  const startRef = useRef<Promise<void>>(Promise.resolve());
  const writerRef = useRef<ReturnType<typeof createTerminalWriter> | null>(null);
  const callbacksRef = useRef({ onClosed, onCloseError });
  callbacksRef.current = { onClosed, onCloseError };
  const [status, setStatus] = useState<TerminalStatus>("connecting");
  const [error, setError] = useState<string | null>(null);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [reconnectKey, setReconnectKey] = useState(0);
  const { modifiers, consumeModifiers, toggleModifier } = useTerminalModifiers();
  const showExtraKeys = useTerminalExtraKeysVisible();
  const light = useSyncExternalStore(subscribeTerminalTheme, isTerminalLight, () => false);
  const theme = light ? "light" : "dark";
  const themeLabel = light ? "terminal.darkTheme" : "terminal.lightTheme";

  // Through terminal.input(), so a key takes the same onData path (and checks) as typing.
  const sendExtraKey = (key: TerminalExtraKey) => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    terminal.input(terminalExtraKeySequence(key, consumeModifiers(), terminal.modes.applicationCursorKeysMode), true);
  };

  // The touch keys' PASTE: iOS shows its own Paste confirmation first; dismissing it rejects.
  const pasteFromClipboard = () => {
    void navigator.clipboard.readText().then((text) => {
      if (text) terminalRef.current?.paste(stripPasteMarkers(text));
    }, () => {});
  };

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let disposed = false;
    let events: EventSource | null = null;
    const attachToExistingShell = Boolean(restored) || reconnectKey > 0;
    let connected = false;
    let exited = false;
    let inputFailed = false;
    setStatus("connecting");
    setError(null);
    setExitCode(null);

    const terminal = new Terminal({
      ...TERMINAL_OPTIONS,
      fontFamily: getComputedStyle(container).getPropertyValue("--font-mono").trim() || "monospace",
    });
    terminalRef.current = terminal;
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(container);
    const screen = terminal.element?.querySelector<HTMLElement>(".xterm-screen");
    const detachTouchPaste = terminal.element && screen && terminal.textarea && window.matchMedia("(any-pointer: coarse)").matches
      ? attachTouchPaste(terminal.element, screen, terminal.textarea)
      : () => {};
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") return true;
      const key = event.key.toLowerCase();
      if ((event.ctrlKey || event.metaKey) && key === "v") return false;
      if ((event.ctrlKey || event.metaKey) && key === "c" && terminal.hasSelection()) return false;
      return true;
    });

    const writer = createTerminalWriter(id, (reason) => {
      if (disposed || exited) return;
      inputFailed = true;
      terminal.options.disableStdin = true;
      setError(reason.message);
      setStatus("error");
    });
    writerRef.current = writer;
    const output = createTerminalOutput(terminal, attachToExistingShell);
    const onData = terminal.onData((data) => {
      if (output.isReplayReply(data)) return;
      if (connected && !exited && !inputFailed) writer.write(applyTerminalModifiers(data, consumeModifiers()));
    });
    const onPaste = terminalPasteListener((text) => terminal.paste(text));
    container.addEventListener("paste", onPaste, true);
    const size = createTerminalSizeSync(
      () => activeRef.current && container.offsetWidth > 0 && container.offsetHeight > 0,
      () => fit.fit(),
      () => { if (connected && !exited && !inputFailed) writer.resize(terminal.cols, terminal.rows); },
    );
    syncSizeRef.current = size.sync;
    const resizeObserver = new ResizeObserver(size.sync);
    resizeObserver.observe(container);

    const watchdog = createSilenceWatchdog(() => connect());
    const connect = () => {
      if (disposed || exited || !navigator.onLine) return;
      events?.close();
      const offset = output.offset;
      events = new EventSource(`/api/terminal/${encodeURIComponent(id)}/events${offset === undefined ? "" : `?after=${offset}`}`);
      events.addEventListener("heartbeat", () => watchdog.touch());
      watchdog.touch();
      events.onmessage = (message) => {
        watchdog.touch();
        const event = JSON.parse(message.data) as TerminalEvent;
        if (event.type === "output") {
          output.write(event);
        } else {
          exited = true;
          connected = false;
          terminal.options.disableStdin = true;
          events?.close();
          watchdog.stop();
          writer.stop();
          setError(null);
          setExitCode(event.type === "exit" ? event.exitCode : null);
          setStatus("exited");
        }
      };
      events.onopen = () => {
        connected = true;
        if (inputFailed) return;
        terminal.options.disableStdin = false;
        setStatus("ready");
        size.sync();
      };
      events.onerror = () => {
        if (disposed || exited) return;
        connected = false;
        terminal.options.disableStdin = true;
        if (!inputFailed) setStatus(events?.readyState === EventSource.CLOSED ? "error" : "connecting");
      };
    };

    startRef.current = (async () => {
      size.sync();
      if (attachToExistingShell) {
        // Restoring a tab must never silently launch a replacement shell.
        await terminalRequest(`/api/terminal/${encodeURIComponent(id)}`);
      } else {
        await terminalRequest("/api/terminal", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id, cwd, cols: terminal.cols, rows: terminal.rows }),
        });
      }
      connect();
    })().catch((reason: Error) => {
      if (disposed) return;
      setError(reason.message);
      setStatus("error");
    });

    const pageHide = () => {
      connected = false;
      terminal.options.disableStdin = true;
      events?.close();
      watchdog.stop();
      if (!exited && !inputFailed) setStatus("connecting");
    };
    const pageShow = (event: PageTransitionEvent) => { if (event.persisted) connect(); };
    window.addEventListener("pagehide", pageHide);
    window.addEventListener("pageshow", pageShow);
    window.addEventListener("offline", pageHide);
    window.addEventListener("online", connect);
    return () => {
      disposed = true;
      watchdog.stop();
      events?.close();
      writer.stop();
      resizeObserver.disconnect();
      size.cancel();
      onData.dispose();
      container.removeEventListener("paste", onPaste, true);
      window.removeEventListener("pagehide", pageHide);
      window.removeEventListener("pageshow", pageShow);
      window.removeEventListener("offline", pageHide);
      window.removeEventListener("online", connect);
      detachTouchPaste();
      terminal.dispose();
      terminalRef.current = null;
      syncSizeRef.current = null;
    };
  }, [id, cwd, restored, reconnectKey, consumeModifiers]);

  useEffect(() => {
    // Also sets the initial theme: runs right after creation, before xterm's first frame.
    if (terminalRef.current) terminalRef.current.options.theme = TERMINAL_THEMES[theme];
  }, [theme, id, cwd, restored, reconnectKey]);

  useEffect(() => {
    // Shown: catch up with size changes skipped while hidden. Hidden: drop a pending resize.
    syncSizeRef.current?.();
    // A restored tab and passive stream reconnects must leave the composer focused.
    const becameActive = active && !wasActiveRef.current;
    wasActiveRef.current = active;
    const container = containerRef.current;
    if (active && (becameActive || !restored || reconnectKey > 0)
      && container?.offsetWidth && container.offsetHeight && shouldAutofocusTerminal()) {
      terminalRef.current?.focus();
    }
  }, [active, restored, reconnectKey]);

  useEffect(() => {
    if (!tab.closing) return;
    let cancelled = false;
    if (terminalRef.current) terminalRef.current.options.disableStdin = true;
    // DELETE must follow creation, but never wait for a missing input sequence.
    writerRef.current?.stop();
    void (async () => {
      await startRef.current;
      await terminalRequest(`/api/terminal/${encodeURIComponent(id)}`, { method: "DELETE", keepalive: true });
      if (!cancelled) callbacksRef.current.onClosed();
    })().catch((reason: Error) => {
      if (cancelled) return;
      setError(reason.message);
      setStatus("error");
      callbacksRef.current.onCloseError();
    });
    return () => { cancelled = true; };
  }, [id, tab.closing]);

  return (
    <section className={`terminal-panel${showExtraKeys ? " has-extra-keys" : ""}`} data-terminal-theme={theme} aria-label={t("terminal.title")}>
      {actionsSlot && createPortal(
        <>
          {status !== "ready" && (
            <span className="terminal-header-status" role="img" title={t(STATUS_KEYS[status])} aria-label={t(STATUS_KEYS[status])}>
              <span className={`terminal-status-dot is-${status}`} />
            </span>
          )}
          <button type="button" className="workspace-header-action" onClick={() => setTerminalLight(!isTerminalLight())} title={t(themeLabel)} aria-label={t(themeLabel)}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
              {light ? (
                <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
              ) : (
                <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" /></>
              )}
            </svg>
          </button>
          {status === "error" && (
            <button type="button" className="workspace-header-action" onClick={() => setReconnectKey((key) => key + 1)} disabled={Boolean(tab.closing)} title={t("terminal.reconnect")} aria-label={t("terminal.reconnect")}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
                <path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2" />
              </svg>
            </button>
          )}
          <button type="button" className="workspace-header-action" onClick={onNew} title={t("terminal.new")} aria-label={t("terminal.new")}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
          <button type="button" className="workspace-header-action" onClick={onRestart} disabled={Boolean(tab.closing)} title={t("terminal.restart")} aria-label={t("terminal.restart")}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
              <path d="M21 12a9 9 0 1 1-3-6.7L21 8" /><path d="M21 3v5h-5" />
            </svg>
          </button>
        </>,
        actionsSlot,
      )}
      <div>
        {error && <div className="terminal-panel-error" role="alert">{error}</div>}
        {status === "exited" && <div className="terminal-panel-exit" role="status">{exitCode === null ? t("terminal.exited") : t("terminal.exitCode", { code: exitCode })}</div>}
      </div>
      <div className="terminal-xterm"><div ref={containerRef} className="terminal-xterm-host" /></div>
      {showExtraKeys && <TerminalExtraKeys modifiers={modifiers} onKey={sendExtraKey} onToggleModifier={toggleModifier} onPaste={canReadClipboard() ? pasteFromClipboard : undefined} />}
    </section>
  );
}
