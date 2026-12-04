import { mkdirSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import lockfile from "proper-lockfile";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { applyProjectOrderUpdate, applyProjectPin, isProjectKey, isProjectNames, isProjectOrderUpdate, projectDisplayName, projectNamesFit, projectOrderFits, type ProjectOrderUpdate } from "./project-groups";
import { folderGroupPathKey, isSidebarFolderGroups, MAX_SIDEBAR_FOLDER_GROUPS, normalizeFolderGroupRoot } from "./sidebar-folder-group-path";
import type { SidebarFolderGroup } from "./sidebar-folder-groups";

export interface SidebarState {
  version: 1;
  pinned: string[];
  archived: Record<string, string>;
  projectOrder?: string[];
  sidebarFolderGroups?: SidebarFolderGroup[];
  /** Project keys listed ahead of the others; their position still comes from projectOrder. */
  pinnedProjects?: string[];
  /** Project display names keyed by project key; an absent key means no name. */
  projectNames?: Record<string, string>;
  readAt?: Record<string, number>;
  /** Failed or interrupted subagent ids whose failure was seen in the Agents panel. */
  seenFailedAgents?: string[];
  [key: string]: unknown;
}

type SidebarUpdate = { pinned: boolean; archived?: never } | { archived: boolean; pinned?: never };
export const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const emptyState = (): SidebarState => ({ version: 1, pinned: [], archived: {} });
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function getSidebarStatePath(agentDir = getAgentDir()): string {
  return join(agentDir, "pi-web", "sidebar-state.json");
}

function readJson(path: string): unknown {
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try { return JSON.parse(text); }
  catch { throw new Error(`Corrupt sidebar state: ${path}; refusing to overwrite`); }
}

function loadState(path: string): SidebarState {
  const value = readJson(path);
  if (value === undefined) {
    const legacy = readJson(join(dirname(path), "pinned-sessions.json"));
    if (legacy === undefined) return emptyState();
    if (Array.isArray(legacy) && legacy.every((id) => typeof id === "string" && SESSION_ID_PATTERN.test(id))) {
      return { ...emptyState(), pinned: [...new Set(legacy)] };
    }
  } else if (isRecord(value) && value.version === 1
    && Array.isArray(value.pinned) && value.pinned.every((id) => typeof id === "string" && SESSION_ID_PATTERN.test(id))
    && (value.projectOrder === undefined || (Array.isArray(value.projectOrder)
      && value.projectOrder.every(isProjectKey) && new Set(value.projectOrder).size === value.projectOrder.length
      && projectOrderFits(value.projectOrder)))
    && (value.pinnedProjects === undefined || (Array.isArray(value.pinnedProjects)
      && value.pinnedProjects.every(isProjectKey) && new Set(value.pinnedProjects).size === value.pinnedProjects.length
      && projectOrderFits(value.pinnedProjects)))
    && (value.projectNames === undefined || isProjectNames(value.projectNames))
    && (value.sidebarFolderGroups === undefined || isSidebarFolderGroups(value.sidebarFolderGroups))
    && (value.readAt === undefined || (isRecord(value.readAt) && Object.entries(value.readAt).every(([id, at]) =>
      SESSION_ID_PATTERN.test(id) && typeof at === "number" && Number.isFinite(at) && at >= 0)))
    && (value.seenFailedAgents === undefined || (Array.isArray(value.seenFailedAgents)
      && value.seenFailedAgents.every((id) => typeof id === "string" && SESSION_ID_PATTERN.test(id))))
    && isRecord(value.archived) && Object.entries(value.archived).every(([id, time]) =>
      SESSION_ID_PATTERN.test(id) && typeof time === "string" && Number.isFinite(Date.parse(time)))) {
    return value as SidebarState;
  }
  throw new Error(`Corrupt sidebar state: ${path}; refusing to overwrite`);
}

interface SidebarSnapshot { state: SidebarState; readAtVersion: string }
let cachedSnapshot: { path: string; fingerprint: string; snapshot: SidebarSnapshot } | undefined;

function stateFingerprint(path: string): string {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : "missing";
}

/** Treat cached snapshots as read-only; writers always reload strictly under the file lock. */
export function readSidebarSnapshot(path = getSidebarStatePath()): SidebarSnapshot {
  let fingerprint = stateFingerprint(path);
  if (fingerprint === "missing") fingerprint += `:${stateFingerprint(join(dirname(path), "pinned-sessions.json"))}`;
  if (cachedSnapshot?.path === path && cachedSnapshot.fingerprint === fingerprint) return cachedSnapshot.snapshot;
  let state: SidebarState;
  try { state = loadState(path); }
  catch (error) {
    if (error instanceof Error && error.message.startsWith("Corrupt sidebar state:")) state = emptyState();
    else throw error;
  }
  const readAtVersion = createHash("sha256").update(JSON.stringify(state.readAt ?? {})).digest("hex");
  const snapshot = { state, readAtVersion };
  cachedSnapshot = { path, fingerprint, snapshot };
  return snapshot;
}

/** Corruption reads as empty, but the locked write below refuses to replace it. */
export function readSidebarState(path = getSidebarStatePath()): SidebarState {
  return readSidebarSnapshot(path).state;
}

/** Lock even a missing file; all sidebar read-modify-writes share this lock. */
async function mutateSidebarState(
  mutate: (state: SidebarState) => boolean, path: string,
): Promise<{ state: SidebarState; changed: boolean }> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let compromised: Error | undefined;
  const release = await lockfile.lock(path, {
    realpath: false,
    retries: { retries: 10, factor: 2, minTimeout: 25, maxTimeout: 500 },
    onCompromised: (error) => { compromised = error; },
  });
  try {
    const state = loadState(path);
    const changed = mutate(state);
    if (compromised) throw compromised;
    if (changed) {
      cachedSnapshot = undefined;
      writePrivateFileAtomicSync(path, JSON.stringify(state, null, 2) + "\n", 0o600, { followSymlinks: true });
    }
    return { state, changed };
  } finally {
    await release();
  }
}

export async function updateProjectOrder(update: ProjectOrderUpdate, path = getSidebarStatePath()) {
  if (!isProjectOrderUpdate(update)) throw new Error("Invalid project order update");
  return mutateSidebarState((state) => {
    const next = applyProjectOrderUpdate(state.projectOrder ?? [], update);
    if (JSON.stringify(next) === JSON.stringify(state.projectOrder ?? [])) return false;
    state.projectOrder = next;
    return true;
  }, path);
}

/** False (nothing written) when the store has no room for another pinned project. */
export async function updateProjectPinned(projectKey: string, pinned: boolean, path = getSidebarStatePath()): Promise<boolean> {
  if (!isProjectKey(projectKey) || typeof pinned !== "boolean") throw new Error("Invalid project pin update");
  let stored = true;
  await mutateSidebarState((state) => {
    const next = applyProjectPin(state.pinnedProjects ?? [], projectKey, pinned);
    if (!projectOrderFits(next)) {
      stored = false;
      return false;
    }
    if (JSON.stringify(next) === JSON.stringify(state.pinnedProjects ?? [])) return false;
    state.pinnedProjects = next;
    return true;
  }, path);
  return stored;
}

/** Change one rule under the existing sidebar state lock without overwriting concurrent edits. */
export async function updateSidebarFolderGroup(root: string, enabled: boolean, path = getSidebarStatePath()) {
  const cleanRoot = normalizeFolderGroupRoot(root);
  const key = cleanRoot ? folderGroupPathKey(cleanRoot) : undefined;
  if (!cleanRoot || !key || typeof enabled !== "boolean") throw new Error("Invalid folder group update");
  let full = false;
  const { changed } = await mutateSidebarState((state) => {
    const groups = state.sidebarFolderGroups ?? [];
    const exists = groups.some((group) => group.key === key);
    if (exists === enabled) return false;
    if (enabled && groups.length >= MAX_SIDEBAR_FOLDER_GROUPS) {
      full = true;
      return false;
    }
    state.sidebarFolderGroups = enabled ? [...groups, { root: cleanRoot, key }] : groups.filter((group) => group.key !== key);
    return true;
  }, path);
  return { changed, full };
}

/** Sets a project's display name, or clears it when name is "". False (nothing written) when the store has no room. */
export async function updateProjectName(projectKey: string, name: string, path = getSidebarStatePath()): Promise<boolean> {
  if (!isProjectKey(projectKey) || projectDisplayName(name) !== name) throw new Error("Invalid project name update");
  let stored = true;
  await mutateSidebarState((state) => {
    const names = { ...state.projectNames };
    if (name) names[projectKey] = name;
    else delete names[projectKey];
    if (!projectNamesFit(names)) {
      stored = false;
      return false;
    }
    if (JSON.stringify(names) === JSON.stringify(state.projectNames ?? {})) return false;
    state.projectNames = names;
    return true;
  }, path);
  return stored;
}

export const SIDEBAR_READ_THROTTLE_MS = 15_000;

/** Reads use the server clock and the same lock as pins; a new completion bypasses the write throttle. */
export async function updateSidebarReadAt(ids: readonly string[], observedAt: number, completedAt: Readonly<Record<string, number>>, path = getSidebarStatePath()): Promise<SidebarState> {
  if (!Number.isFinite(observedAt) || observedAt < 0 || observedAt > Date.now()) throw new Error("Invalid read time");
  if (!ids.length || ids.length > 10 || ids.some((id) => id.length > 256 || !SESSION_ID_PATTERN.test(id))) throw new Error("Invalid read session ids");
  const now = Date.now();
  const due = (state: SidebarState, id: string) => {
    const read = state.readAt && Object.hasOwn(state.readAt, id) ? state.readAt[id] : undefined;
    const completion = Object.hasOwn(completedAt, id) ? completedAt[id] : 0;
    return read === undefined || (observedAt > read && (read < completion || now - read >= SIDEBAR_READ_THROTTLE_MS));
  };
  const current = readSidebarState(path);
  if (!ids.some((id) => due(current, id))) return current;
  return (await mutateSidebarState((state) => {
    let changed = false;
    const readAt = { ...state.readAt };
    for (const id of ids) {
      if (!due(state, id)) continue;
      readAt[id] = observedAt;
      changed = true;
    }
    if (changed) state.readAt = readAt;
    return changed;
  }, path)).state;
}

const SEEN_FAILED_AGENTS_LIMIT = 1000;

/** Shared across devices like readAt. A resumed subagent that fails again stays seen (rare). */
export async function markFailedAgentsSeen(ids: readonly string[], path = getSidebarStatePath()): Promise<boolean> {
  if (!ids.length || ids.length > 100 || ids.some((id) => id.length > 256 || !SESSION_ID_PATTERN.test(id))) throw new Error("Invalid subagent ids");
  return (await mutateSidebarState((state) => {
    const seen = state.seenFailedAgents ?? [];
    const added = [...new Set(ids)].filter((id) => !seen.includes(id));
    if (!added.length) return false;
    // Oldest first out: by then the session is long read, and deletes prune their ids anyway.
    state.seenFailedAgents = [...seen, ...added].slice(-SEEN_FAILED_AGENTS_LIMIT);
    return true;
  }, path)).changed;
}

export async function removeSidebarSessions(ids: readonly string[], path = getSidebarStatePath()): Promise<void> {
  const removed = new Set(ids);
  await mutateSidebarState((state) => {
    const pinned = state.pinned.filter((id) => !removed.has(id));
    const archived = Object.fromEntries(Object.entries(state.archived).filter(([id]) => !removed.has(id)));
    const readAt = Object.fromEntries(Object.entries(state.readAt ?? {}).filter(([id]) => !removed.has(id)));
    const seenFailedAgents = (state.seenFailedAgents ?? []).filter((id) => !removed.has(id));
    if (pinned.length === state.pinned.length && Object.keys(archived).length === Object.keys(state.archived).length
      && Object.keys(readAt).length === Object.keys(state.readAt ?? {}).length
      && seenFailedAgents.length === (state.seenFailedAgents ?? []).length) return false;
    state.pinned = pinned;
    state.archived = archived;
    if (state.readAt) state.readAt = readAt;
    if (state.seenFailedAgents) state.seenFailedAgents = seenFailedAgents;
    return true;
  }, path);
}

export async function updateSidebarState(
  ids: readonly string[], update: SidebarUpdate, path = getSidebarStatePath(),
): Promise<SidebarState> {
  if (!ids.length || ids.some((id) => !SESSION_ID_PATTERN.test(id))) throw new Error("Invalid session ids");
  if ((typeof update.pinned === "boolean") === (typeof update.archived === "boolean")) {
    throw new Error("Send exactly one of pinned or archived");
  }
  return (await mutateSidebarState((state) => {
    const archivedAt = new Date().toISOString();
    for (const id of new Set(ids)) {
      if (typeof update.pinned === "boolean") {
        state.pinned = state.pinned.filter((item) => item !== id);
        if (update.pinned) {
          state.pinned.push(id);
          delete state.archived[id];
        }
      } else if (update.archived) {
        state.pinned = state.pinned.filter((item) => item !== id);
        state.archived[id] = archivedAt;
      } else {
        delete state.archived[id];
      }
    }
    return true;
  }, path)).state;
}
