import { stripPasteMarkers } from "./terminal-input";

/**
 * Press-and-hold Paste in the terminal on touch screens (iOS). iOS opens its edit menu only over
 * selectable text or an editable text box; xterm's output is `user-select: none` and its hidden
 * textarea is one cell at the cursor with `opacity: 0` (WebKit suppresses that box's menu). xterm
 * moves it under the pointer on `contextmenu`, which iOS never fires for a touch.
 * So each one-finger touch moves the textarea under the finger (CSS `.xterm.touch-paste` in
 * app/globals.css); typing, a paste or blur puts it back. A touch keeps the target it started
 * on, so drags and scrolling still go to the output.
 * shortcut: xtermjs/xterm.js#3727 (PR #5961) fixes this inside xterm; drop this once it ships.
 */
export const TOUCH_PASTE_CLASS = "touch-paste";
export const TOUCH_PASTE_HELD_CLASS = "touch-paste-held";
/** Apple's smallest touch target. */
export const TOUCH_PASTE_TARGET_PX = 44;

export function touchPastePosition(
  touch: { clientX: number; clientY: number },
  screen: { left: number; top: number },
): { x: number; y: number } {
  const half = TOUCH_PASTE_TARGET_PX / 2;
  return { x: Math.round(touch.clientX - screen.left - half), y: Math.round(touch.clientY - screen.top - half) };
}

export function attachTouchPaste(root: HTMLElement, screen: HTMLElement, textarea: HTMLTextAreaElement): () => void {
  root.classList.add(TOUCH_PASTE_CLASS);
  const release = () => root.classList.remove(TOUCH_PASTE_HELD_CLASS);
  const onTouchStart = (event: TouchEvent) => {
    if (event.touches.length !== 1) {
      release();
      return;
    }
    const { x, y } = touchPastePosition(event.touches[0], screen.getBoundingClientRect());
    root.style.setProperty("--touch-paste-x", `${x}px`);
    root.style.setProperty("--touch-paste-y", `${y}px`);
    root.classList.add(TOUCH_PASTE_HELD_CLASS);
  };
  // After the paste event, so the menu's own paste still finds the text box.
  const onPaste = () => setTimeout(release, 0);
  const releaseOn = ["keydown", "compositionstart", "input", "blur"] as const;
  root.addEventListener("touchstart", onTouchStart, { capture: true, passive: true });
  for (const type of releaseOn) textarea.addEventListener(type, release);
  textarea.addEventListener("paste", onPaste);
  return () => {
    root.removeEventListener("touchstart", onTouchStart, { capture: true });
    for (const type of releaseOn) textarea.removeEventListener(type, release);
    textarea.removeEventListener("paste", onPaste);
    release();
    root.classList.remove(TOUCH_PASTE_CLASS);
  };
}

/**
 * Capture-phase paste listener above xterm. A text paste is cancelled as a DOM insertion: xterm
 * sends it from the event and clears the textarea first, so the browser's insertion would leave
 * the text (a password) there until the next key. Text carrying a bracketed-paste marker, which
 * would end the paste and type the rest, is pasted without it instead of reaching xterm.
 */
export function terminalPasteListener(paste: (text: string) => void): (event: ClipboardEvent) => void {
  return (event) => {
    const text = event.clipboardData?.getData("text/plain");
    if (!text) return;
    event.preventDefault();
    const clean = stripPasteMarkers(text);
    if (clean === text) return;
    event.stopImmediatePropagation();
    paste(clean);
  };
}

/** Reading the clipboard from a button needs a secure page (https or localhost). */
export function canReadClipboard(): boolean {
  return typeof window !== "undefined" && window.isSecureContext && typeof navigator.clipboard?.readText === "function";
}
