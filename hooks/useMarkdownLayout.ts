"use client";

import type { MouseEventHandler } from "react";
import { createExternalStore, readStorage, writeStorage } from "@/lib/client-storage";
import { restoreReadingAnchor, type ChatReadingAnchor } from "@/lib/chat-reading-anchor";

/** Reading preferences for Markdown blocks, toggled from any block and shared by all (per browser). */
export type MarkdownLayoutKey = "codeWrap" | "tableFit";

const STORAGE_KEYS: Record<MarkdownLayoutKey, string> = {
  codeWrap: "pi-markdown-code-wrap",
  tableFit: "pi-markdown-table-fit",
};
// CSS keys the layout on these <html> attributes, so remounted blocks need no state.
const ATTRIBUTES: Record<MarkdownLayoutKey, string> = {
  codeWrap: "data-code-wrap",
  tableFit: "data-table-fit",
};

const values: Partial<Record<MarkdownLayoutKey, boolean>> = {};
const stores = {
  codeWrap: createExternalStore(() => read("codeWrap"), false),
  tableFit: createExternalStore(() => read("tableFit"), false),
};

function read(key: MarkdownLayoutKey): boolean {
  if (typeof window === "undefined") return false;
  if (values[key] === undefined) {
    values[key] = readStorage(STORAGE_KEYS[key]) === "1";
    document.documentElement.toggleAttribute(ATTRIBUTES[key], values[key]);
  }
  return values[key]!;
}

function toggle(key: MarkdownLayoutKey, button: HTMLButtonElement): void {
  const next = !read(key);
  // Earlier blocks reflow too. Keep the button in place within its pane (including nested Steps).
  const anchors = new Map<HTMLElement, ChatReadingAnchor>();
  let node: HTMLElement = button;
  for (let box = button.parentElement; box; box = box.parentElement) {
    const overflow = getComputedStyle(box).overflowY;
    if (overflow !== "auto" && overflow !== "scroll") continue;
    anchors.set(box, { node, offset: 0, top: node.getBoundingClientRect().top - box.getBoundingClientRect().top });
    node = box;
  }
  values[key] = next;
  document.documentElement.toggleAttribute(ATTRIBUTES[key], next);
  for (const [box, anchor] of anchors) restoreReadingAnchor(box, anchor);
  writeStorage(STORAGE_KEYS[key], next ? "1" : "0");
  stores[key].emit();
}

export function useMarkdownLayout(key: MarkdownLayoutKey): [boolean, MouseEventHandler<HTMLButtonElement>] {
  const value = stores[key].useSnapshot();
  return [value, (event) => toggle(key, event.currentTarget)];
}
