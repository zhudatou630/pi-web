import { getBrowserStorage, readStorage, writeStorage } from "./browser-storage";

/** The key that sends from the composer; the others insert a newline. */
export type SendKey = "enter" | "shiftEnter" | "ctrlEnter";

const KEY = "pi-send-key";
// The old switch, "Send with Shift+Enter": only `true` was a choice (`false` was also its default).
const LEGACY_SHIFT_ENTER_KEY = "pi-shift-enter-to-send";
let unsaved: SendKey | undefined;

/** This browser's explicit choice, or null when none was made (null on the server). */
export function getStoredSendKey(): SendKey | null {
  if (typeof window === "undefined") return null;
  if (unsaved) return unsaved;
  const storage = getBrowserStorage();
  const stored = readStorage(storage, KEY);
  if (stored === "enter" || stored === "shiftEnter" || stored === "ctrlEnter") return stored;
  return readStorage(storage, LEGACY_SHIFT_ENTER_KEY) === "true" ? "shiftEnter" : null;
}

/** A value that could not be saved still applies for this page, so Settings and the keys agree. */
export function setSendKey(value: SendKey): void {
  unsaved = writeStorage(getBrowserStorage(), KEY, value) ? undefined : value;
}

/**
 * The mode in effect: an explicit choice applies on every device; without one a
 * desktop sends on Enter and a phone on Ctrl/Cmd+Enter, since Enter is a soft
 * keyboard's only newline.
 */
export function effectiveSendKey(stored: SendKey | null, mobile: boolean): SendKey {
  return stored ?? (mobile ? "ctrlEnter" : "enter");
}
