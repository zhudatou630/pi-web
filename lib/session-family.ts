import type { SessionInfo } from "./types";
import { workspaceKeyOf } from "./workspace-key";

export interface SessionFamily {
  root: SessionInfo;
  subagents: SessionInfo[];
  latestModified: string;
}

/** Subagents and side chats live in their main session's family, never as sidebar rows of their own. */
export function familyParentId(session: SessionInfo): string | undefined {
  const relation = session.relation;
  return relation?.kind === "subagent" || relation?.kind === "side" ? relation.parentSessionId : undefined;
}

function resolveFamilyRoots(sessions: readonly SessionInfo[]): Map<string, string | null> {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const roots = new Map<string, string | null>();

  for (const session of sessions) {
    if (roots.has(session.id)) continue;

    const path: string[] = [];
    const visited = new Set<string>();
    let currentId = session.id;
    let rootId: string | null = null;

    while (true) {
      if (roots.has(currentId)) {
        rootId = roots.get(currentId) ?? null;
        break;
      }
      if (visited.has(currentId)) break;

      visited.add(currentId);
      path.push(currentId);
      const current = byId.get(currentId);
      if (!current) break;
      const parentId = familyParentId(current);
      if (!parentId) {
        rootId = current.id;
        break;
      }
      currentId = parentId;
    }

    for (const id of path) roots.set(id, rootId);
  }

  return roots;
}

/** Groups visible main/fork sessions with every persisted subagent descendant. */
export function listSessionFamilies(sessions: readonly SessionInfo[]): SessionFamily[] {
  const rootsBySessionId = resolveFamilyRoots(sessions);
  const families = new Map<string, SessionFamily>();

  for (const session of sessions) {
    if (familyParentId(session)) continue;
    families.set(session.id, {
      root: session,
      subagents: [],
      latestModified: session.modified,
    });
  }

  for (const session of sessions) {
    if (!familyParentId(session)) continue;
    const rootId = rootsBySessionId.get(session.id);
    const family = rootId ? families.get(rootId) : undefined;
    if (!family) continue;
    family.subagents.push(session);
    if (session.modified > family.latestModified) family.latestModified = session.modified;
  }

  return [...families.values()].sort((a, b) => b.latestModified.localeCompare(a.latestModified));
}

/** Every member id (root, subagents, side chats) → its family: build once, look up per pane. */
export function indexSessionFamilies(sessions: readonly SessionInfo[]): Map<string, SessionFamily> {
  const index = new Map<string, SessionFamily>();
  for (const family of listSessionFamilies(sessions)) {
    index.set(family.root.id, family);
    for (const session of family.subagents) index.set(session.id, family);
  }
  return index;
}

export function getSessionFamily(
  sessions: readonly SessionInfo[],
  sessionId: string | null | undefined,
): SessionFamily | null {
  if (!sessionId) return null;
  return indexSessionFamilies(sessions).get(sessionId) ?? null;
}

/** A side chat's name as created when its question was empty: app text, not the user's. */
export function isUnnamedSideChat(name: string | undefined): boolean {
  const trimmed = name?.trim();
  return !trimmed || ["Side:", "旁问：", "Side chat"].includes(trimmed);
}

/** Creation-order numbers shared by tabs and Agents, independent of which tabs are open. */
export function unnamedSideChatNumbers(sessions: readonly SessionInfo[]): Map<string, number> {
  const numbers = new Map<string, number>();
  const counts = new Map<string, number>();
  const sides = sessions.filter((session) => session.relation?.kind === "side")
    .sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id));
  for (const session of sides) {
    const parent = familyParentId(session)!;
    const number = (counts.get(parent) ?? 0) + 1;
    counts.set(parent, number);
    if (isUnnamedSideChat(session.name)) numbers.set(session.id, number);
  }
  return numbers;
}

/** The top bar's Agents badge (docs/ui.md): subagents only, never side chats; a user's Stop (aborted) is no failure. */
export function summarizeSubagents(
  family: SessionFamily | null | undefined, runningIds: ReadonlySet<string>, seenIds: ReadonlySet<string>,
): { count: number; running: number; unseenFailedIds: string[] } {
  const subagents = family?.subagents.filter((session) => session.relation?.kind === "subagent") ?? [];
  const failed = (session: SessionInfo) => session.relation?.kind === "subagent"
    && (session.relation.status === "failed" || session.relation.status === "interrupted");
  return {
    count: subagents.length,
    running: subagents.filter((session) => runningIds.has(session.id)).length,
    unseenFailedIds: subagents
      .filter((session) => failed(session) && !runningIds.has(session.id) && !session.failureSeen && !seenIds.has(session.id))
      .map((session) => session.id),
  };
}

/** The Agents switcher's Delete: a side chat, or a subagent whose run has settled (never one running or queued). */
export function canDeleteFamilyMember(session: SessionInfo, runningIds: ReadonlySet<string>): boolean {
  const relation = session.relation;
  if (relation?.kind === "side") return true;
  return relation?.kind === "subagent" && !runningIds.has(session.id)
    && relation.status !== "running" && relation.status !== "starting" && relation.status !== "queued";
}

export function familyHasMemberIn(family: SessionFamily, ids: ReadonlySet<string>): boolean {
  return ids.has(family.root.id) || family.subagents.some((session) => ids.has(session.id));
}

/** Only root message activity restores an archive; subagent activity alone does not. */
export function isFamilyArchived(
  family: SessionFamily, archived: Readonly<Record<string, string>>, runningIds: ReadonlySet<string>,
): boolean {
  return Object.hasOwn(archived, family.root.id)
    && !familyHasMemberIn(family, runningIds)
    && Date.parse(family.root.modified) <= Date.parse(archived[family.root.id]);
}

/**
 * The project menu's bulk archive: live families that are not pinned, running, unread or
 * errored (`unreadIds`), open or transient. `olderThanMs` is the inactivity window (7 days by
 * default); `"all"` drops only that window ("Archive all sessions").
 */
export function familiesToArchive({
  families, projectKey, archived, pinnedIds, runningIds, unreadIds, selectedSessionId, visibleSessionIds, now = Date.now(),
  olderThanMs = 7 * 24 * 60 * 60 * 1000,
}: {
  families: readonly SessionFamily[];
  projectKey: string;
  archived: Readonly<Record<string, string>>;
  pinnedIds: ReadonlySet<string>;
  runningIds: ReadonlySet<string>;
  unreadIds: ReadonlySet<string>;
  selectedSessionId: string | null;
  visibleSessionIds: ReadonlySet<string>;
  now?: number;
  olderThanMs?: number | "all";
}): SessionFamily[] {
  const protectedIds = new Set(visibleSessionIds);
  if (selectedSessionId) protectedIds.add(selectedSessionId);
  return families.filter((family) => workspaceKeyOf(family.root) === projectKey
    && !family.root.transient
    && !isFamilyArchived(family, archived, runningIds)
    && !pinnedIds.has(family.root.id)
    && !familyHasMemberIn(family, runningIds)
    && !familyHasMemberIn(family, unreadIds)
    && !familyHasMemberIn(family, protectedIds)
    && (olderThanMs === "all" || Date.parse(family.latestModified) < now - olderThanMs));
}

/**
 * The first `limit` families, the `shown` positions "show more" opened past
 * them, and any later family that is forced (running, unread or selected), in
 * sorted order. A window, not a budget: a family that turns forced inside it
 * keeps its place, so picking the last revealed row never brings in an older
 * one below it. `revealed` counts the rows only the window shows (what "show
 * less" would fold). `nextShown` is the window a "show more" click opens now:
 * `step` more hidden families past it (forced ones do not use up the click),
 * or all that are left.
 */
export function previewSessionFamilies(
  families: readonly SessionFamily[], limit: number, shown: number, forcedIds: ReadonlySet<string>, step: number,
): { visible: SessionFamily[]; revealed: number; nextShown: number } {
  const forced = families.map((family) => familyHasMemberIn(family, forcedIds));
  const end = limit + shown;
  let revealed = 0;
  const visible = families.filter((_family, index) => {
    if (index < limit || forced[index]) return true;
    if (index < end) {
      revealed++;
      return true;
    }
    return false;
  });
  let next = Math.max(limit, Math.min(end, families.length));
  for (let hidden = 0; next < families.length && hidden < step; next++) {
    if (!forced[next]) hidden++;
  }
  return { visible, revealed, nextShown: next - limit };
}

export function markSessionFamilyRead(
  family: SessionFamily, unreadIds: ReadonlySet<string>, read: boolean,
): Set<string> {
  const next = new Set(unreadIds);
  next.delete(family.root.id);
  for (const session of family.subagents) next.delete(session.id);
  if (!read) next.add(family.root.id);
  return next;
}
