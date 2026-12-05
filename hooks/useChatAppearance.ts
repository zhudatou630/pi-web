"use client";

import { createExternalStore, readStorage, writeStorage } from "../lib/client-storage";

export const CHAT_CONTENT_WIDTH_DEFAULT = 820;
export const CHAT_CONTENT_WIDTH_MIN = 680;
export const CHAT_CONTENT_WIDTH_MAX = 1200;
export const CHAT_CONTENT_WIDTH_STORAGE_KEY = "pi-chat-content-width";
export const CHAT_CONTENT_FONT_SIZE_DEFAULT = 14;
export const CHAT_CONTENT_FONT_SIZE_MIN = 13;
export const CHAT_CONTENT_FONT_SIZE_MAX = 18;
export const CHAT_CONTENT_FONT_SIZE_STORAGE_KEY = "pi-chat-content-font-size";

interface ChatAppearance {
  width: number;
  fontSize: number;
}

const DEFAULT_APPEARANCE: ChatAppearance = {
  width: CHAT_CONTENT_WIDTH_DEFAULT,
  fontSize: CHAT_CONTENT_FONT_SIZE_DEFAULT,
};
let appearance: ChatAppearance | null = null;
const store = createExternalStore(getSnapshot, DEFAULT_APPEARANCE);

export function clampChatContentWidth(value: unknown): number {
  const width = Number(value ?? CHAT_CONTENT_WIDTH_DEFAULT);
  if (!Number.isFinite(width)) return CHAT_CONTENT_WIDTH_DEFAULT;
  return Math.max(CHAT_CONTENT_WIDTH_MIN, Math.min(CHAT_CONTENT_WIDTH_MAX, Math.round(width)));
}

export function clampChatContentFontSize(value: unknown): number {
  const size = Number(value ?? CHAT_CONTENT_FONT_SIZE_DEFAULT);
  if (!Number.isFinite(size)) return CHAT_CONTENT_FONT_SIZE_DEFAULT;
  return Math.max(CHAT_CONTENT_FONT_SIZE_MIN, Math.min(CHAT_CONTENT_FONT_SIZE_MAX, Math.round(size)));
}

function applyAppearance({ width, fontSize }: ChatAppearance): void {
  if (typeof document === "undefined") return;
  document.documentElement.style.setProperty("--chat-content-max-width", `${width}px`);
  document.documentElement.style.setProperty("--chat-content-font-size", `${fontSize}px`);
}

function getSnapshot(): ChatAppearance {
  if (typeof window === "undefined") return DEFAULT_APPEARANCE;
  if (!appearance) {
    appearance = {
      width: clampChatContentWidth(readStorage(CHAT_CONTENT_WIDTH_STORAGE_KEY)),
      fontSize: clampChatContentFontSize(readStorage(CHAT_CONTENT_FONT_SIZE_STORAGE_KEY)),
    };
    applyAppearance(appearance);
  }
  return appearance;
}

function setPreference(key: keyof ChatAppearance, value: number): void {
  const nextValue = key === "width" ? clampChatContentWidth(value) : clampChatContentFontSize(value);
  appearance = { ...getSnapshot(), [key]: nextValue };
  applyAppearance(appearance);
  writeStorage(key === "width" ? CHAT_CONTENT_WIDTH_STORAGE_KEY : CHAT_CONTENT_FONT_SIZE_STORAGE_KEY, String(nextValue));
  store.emit();
}

const setWidth = (value: number) => setPreference("width", value);
const setFontSize = (value: number) => setPreference("fontSize", value);

export function useChatAppearance() {
  const snapshot = store.useSnapshot();
  return { ...snapshot, setWidth, setFontSize };
}
