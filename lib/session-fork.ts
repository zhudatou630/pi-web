import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { hasParentDirectorySegment } from "./path-security";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { AgentSessionWrapper } from "./rpc-manager";
import { getForkSessionName, type SessionTitleSource } from "./session-display-title";
import { probeLatestEntryId, userMessagePreview } from "./session-reader";
import { SIDE_CHAT_BOUNDARY, SIDE_CHAT_HEADER_KEY, SIDE_CHAT_TYPE, sideChatParentId, type SideChatHeader } from "./side-chat";
import { readSubagentRun } from "./subagents";
import type { SessionEntry } from "./types";

export class SessionForkError extends Error {
  constructor(readonly code: "not_found" | "unsaved" | "empty" | "subagent" | "side" | "cwd-invalid" | "cwd-exists", message: string) {
    super(message);
    this.name = "SessionForkError";
  }
}

/** Undefined selects the disk leaf; null is an explicitly empty live branch. */
export function getForkLeafId(sourcePath: string, wrapper?: Pick<AgentSessionWrapper, "isAlive" | "isRunning" | "inner">): string | null | undefined {
  if (!wrapper?.isAlive()) return undefined;
  const manager = wrapper.inner.sessionManager;
  const leafId = manager.getLeafId();
  if (!wrapper.isRunning()) {
    const disk = probeLatestEntryId(sourcePath);
    // Like a forced detail read, an overlong tail must not trust a stale wrapper.
    if (disk.overlongLine || (disk.entryId && !manager.getEntry(disk.entryId))) return undefined;
  }
  return leafId;
}

// Entries outside the conversation that the browser appends without reloading its leaf.
const SETTINGS_ENTRY_TYPES = new Set(["thinking_level_change", "model_change", "custom", "label", "session_info"]);

/**
 * The browser's viewed leaf misses settings appended since it loaded (a thinking level change does
 * not reload): when only such entries follow it on the live branch, copy through the live leaf.
 */
export function forkLeafWithSettings(
  manager: Pick<SessionManager, "getBranch">,
  viewedLeafId: string,
  liveLeafId: string | null | undefined,
): string {
  if (!liveLeafId || liveLeafId === viewedLeafId) return viewedLeafId;
  const branch = manager.getBranch(liveLeafId);
  const at = branch.findIndex((entry) => entry.id === viewedLeafId);
  return at >= 0 && branch.slice(at + 1).every((entry) => SETTINGS_ENTRY_TYPES.has(entry.type)) ? liveLeafId : viewedLeafId;
}

/**
 * Synchronous disk copy on an independent manager: never repoint the source runtime.
 * `side` ends the copy on the side-chat marker (lib/side-chat.ts).
 */
export function forkSessionBranch(sourcePath: string, liveLeafId?: string | null, name?: string, side = false) {
  if (!sourcePath || !existsSync(sourcePath)) {
    throw new SessionForkError(liveLeafId !== undefined ? "unsaved" : "not_found", liveLeafId !== undefined
      ? "This session has not been saved yet. Send a message before forking it."
      : "Session not found");
  }
  const manager = SessionManager.open(sourcePath, dirname(sourcePath));
  const leafId = liveLeafId === undefined ? manager.getLeafId() : liveLeafId;
  const entries = manager.getEntries();
  if (readSubagentRun(entries as unknown as SessionEntry[], manager.getSessionId(), sourcePath)) {
    throw new SessionForkError("subagent", "A subagent session cannot be forked");
  }
  if (!leafId) throw new SessionForkError("empty", "Nothing to fork: the session has no messages");
  if (!manager.getEntry(leafId)) {
    throw new SessionForkError("unsaved", "This session has not been saved yet. Send a message before forking it.");
  }
  if (!manager.getBranch(leafId).some((entry) => entry.type === "message")) {
    throw new SessionForkError("empty", "Nothing to fork: the session has no messages");
  }
  const forkName = name?.trim() || getForkSessionName(sessionTitleSource(manager), "Fork: ");
  // Read before branching, which repoints the manager at the copy.
  const sourceSideParentId = sideChatParentId(manager.getHeader());
  const sideParentId = side ? sourceSideParentId ?? manager.getSessionId() : sourceSideParentId;
  const path = manager.createBranchedSession(leafId);
  manager.appendSessionInfo(forkName);
  if (side) manager.appendCustomMessageEntry(SIDE_CHAT_TYPE, SIDE_CHAT_BOUNDARY, false);
  if (path) writeSessionCopy(manager, path, sideParentId);
  if (!path || !existsSync(path)) throw new Error("Failed to fork the session");
  return { sessionId: manager.getSessionId(), path, name: forkName };
}

export function forkSessionIntoCwd(sourcePath: string, target: unknown, prefix: string, liveLeafId?: string | null) {
  if (!existsSync(sourcePath)) throw new SessionForkError("not_found", "Session not found");
  let cwd: string;
  try {
    if (typeof target !== "string" || !isAbsolute(target) || hasParentDirectorySegment(target)) throw new Error();
    cwd = realpathSync(target);
    if (!statSync(cwd).isDirectory()) throw new Error();
  } catch {
    throw new SessionForkError("cwd-invalid", "Choose an existing absolute directory");
  }

  const source = SessionManager.open(sourcePath);
  try {
    statSync(source.getCwd());
    throw new SessionForkError("cwd-exists", "The source folder still exists");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
  const entries = source.getEntries();
  if (readSubagentRun(entries as unknown as SessionEntry[], source.getSessionId(), sourcePath)) {
    throw new SessionForkError("subagent", "A subagent session cannot be forked");
  }
  if (sideChatParentId(source.getHeader())) throw new SessionForkError("side", "A side chat cannot be moved to another folder");
  if (!entries.some((entry) => entry.type === "message")) throw new SessionForkError("empty", "Nothing to fork: the session has no messages");

  const name = getForkSessionName(sessionTitleSource(source), prefix);
  const copy = SessionManager.forkFrom(sourcePath, cwd);
  const path = copy.getSessionFile();
  if (!path) throw new Error("Failed to fork the session");
  // Every branch is copied; continue on the one a live runtime had selected, not the last written.
  if (liveLeafId && liveLeafId !== copy.getLeafId() && copy.getEntry(liveLeafId)) copy.branch(liveLeafId);
  copy.appendSessionInfo(name);
  return { sessionId: copy.getSessionId(), path, cwd };
}

export function sessionTitleSource(manager: SessionManager): SessionTitleSource {
  const firstUser = manager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user");
  return {
    id: manager.getSessionId(), name: manager.getSessionName(), parentSessionId: manager.getHeader()?.parentSession,
    firstMessage: firstUser?.type === "message" && firstUser.message.role === "user" ? userMessagePreview(firstUser.message.content, 500) : undefined,
  };
}

export function forkSessionBefore(sourcePath: string, entryId: string, name?: string) {
  if (!sourcePath || !existsSync(sourcePath)) throw new SessionForkError("not_found", "Session not found");
  const manager = SessionManager.open(sourcePath, dirname(sourcePath));
  if (readSubagentRun(manager.getEntries() as unknown as SessionEntry[], manager.getSessionId(), sourcePath)) {
    throw new SessionForkError("subagent", "A subagent session cannot be forked");
  }
  const entry = manager.getEntry(entryId);
  if (!entry) throw new Error("Invalid entry ID for forking");
  const sideParentId = sideChatParentId(manager.getHeader());
  let path: string | undefined;
  if (entry.parentId) {
    path = manager.createBranchedSession(entry.parentId);
  } else {
    manager.newSession({ parentSession: sourcePath });
    path = manager.getSessionFile();
  }
  if (!path) throw new Error("Failed to create forked session");
  if (name?.trim()) manager.appendSessionInfo(name.trim());
  writeSessionCopy(manager, path, sideParentId);
  return { sessionId: manager.getSessionId(), path };
}

/**
 * Finishes a copy made with `manager` (a fork, clone or side chat). Any copy of a side chat
 * stays one, owned by the same main session: `sideParentId` marks the header, which the SDK
 * wrote before it was known, so the copy is written whole. Without one, only a copy the SDK
 * deferred (a shell-only branch, an empty fork) is written.
 */
export function writeSessionCopy(manager: SessionManager, path: string, sideParentId: string | undefined): void {
  if (!sideParentId && existsSync(path)) return;
  const header = manager.getHeader();
  if (!header) throw new Error("Forked session is missing a session header");
  // pi keeps the loaded header object, so the key survives its own later rewrites.
  if (sideParentId) Object.assign(header, { [SIDE_CHAT_HEADER_KEY]: { parentSessionId: sideParentId } satisfies SideChatHeader });
  mkdirSync(dirname(path), { recursive: true });
  writePrivateFileAtomicSync(path, [header, ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}
