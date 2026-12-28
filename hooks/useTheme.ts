"use client";

import { useCallback } from "react";
import { createExternalStore, readStorage, writeStorage } from "@/lib/client-storage";

export type ThemePreference = "light" | "dark" | "auto";
export type ResolvedTheme = "light" | "dark";

type ThemeState = {
  preference: ThemePreference;
  theme: ResolvedTheme;
};

const STORAGE_KEY = "pi-theme";
const PREFERENCE_CYCLE: ThemePreference[] = ["light", "dark", "auto"];
const SERVER_SNAPSHOT: ThemeState = { preference: "auto", theme: "light" };

let state: ThemeState | null = null;
let systemListening = false;
const store = createExternalStore(ensureState, SERVER_SNAPSHOT, () => {
  ensureState();
  ensureSystemListener();
  syncAutoThemeFromSystem();
});

function getSystemTheme(): ResolvedTheme {
  if (typeof window === "undefined") return "light";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function readStoredPreference(): ThemePreference {
  const value = readStorage(STORAGE_KEY);
  return value === "light" || value === "dark" ? value : "auto";
}

function resolveTheme(preference: ThemePreference): ResolvedTheme {
  return preference === "auto" ? getSystemTheme() : preference;
}

// Match --bg so the PWA status bar blends into the workspace header (the chat's top bar).
const THEME_COLOR: Record<ResolvedTheme, string> = { light: "#ffffff", dark: "#1c1c1c" };

function applyThemeColor(theme: ResolvedTheme): void {
  if (typeof document === "undefined") return;
  const color = THEME_COLOR[theme];
  const metas = document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
  if (metas.length === 0) {
    const meta = document.createElement("meta");
    meta.name = "theme-color";
    meta.content = color;
    document.head.appendChild(meta);
    return;
  }
  for (const meta of metas) {
    meta.removeAttribute("media");
    meta.content = color;
  }
}

function applyDomTheme(theme: ResolvedTheme): void {
  if (typeof document === "undefined") return;
  document.documentElement.classList.toggle("dark", theme === "dark");
  applyThemeColor(theme);
}

function ensureState(): ThemeState {
  if (typeof window === "undefined") return SERVER_SNAPSHOT;
  if (state) return state;

  const preference = readStoredPreference();
  const theme = resolveTheme(preference);
  applyDomTheme(theme);
  state = { preference, theme };
  return state;
}

function setThemeState(next: ThemeState, persist: boolean): void {
  const root = document.documentElement;
  root.dataset.themeSwitching = "";
  applyDomTheme(next.theme);
  void getComputedStyle(root).color; // Settles the new colors while transitions are off.
  delete root.dataset.themeSwitching;
  if (persist) writeStorage(STORAGE_KEY, next.preference);
  state = next;
  store.emit();
}

function syncAutoThemeFromSystem(): void {
  const current = ensureState();
  if (current.preference !== "auto") return;
  const theme = getSystemTheme();
  if (theme === current.theme) return;
  setThemeState({ ...current, theme }, false);
}

function ensureSystemListener(): void {
  if (systemListening || typeof window === "undefined" || !window.matchMedia) return;

  const mql = window.matchMedia("(prefers-color-scheme: dark)");
  mql.addEventListener("change", syncAutoThemeFromSystem);
  // Some browsers delay or miss scheme events while backgrounded.
  window.addEventListener("focus", syncAutoThemeFromSystem);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") syncAutoThemeFromSystem();
  });
  systemListening = true;
}

function nextPreference(preference: ThemePreference): ThemePreference {
  const index = PREFERENCE_CYCLE.indexOf(preference);
  return PREFERENCE_CYCLE[(index + 1) % PREFERENCE_CYCLE.length];
}

export function useTheme() {
  const snapshot = store.useSnapshot();

  const setThemePreference = useCallback((nextPreference: ThemePreference) => {
    const current = ensureState();
    if (current.preference === nextPreference) return;
    setThemeState({ preference: nextPreference, theme: resolveTheme(nextPreference) }, true);
  }, []);

  const toggleTheme = useCallback(() => {
    setThemePreference(nextPreference(ensureState().preference));
  }, [setThemePreference]);

  return {
    theme: snapshot.theme,
    preference: snapshot.preference,
    setThemePreference,
    toggleTheme,
    isDark: snapshot.theme === "dark",
  };
}
