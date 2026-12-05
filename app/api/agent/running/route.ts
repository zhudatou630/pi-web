import { NextResponse } from "next/server";
import { parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { readSidebarSnapshot, updateSidebarReadAt, SESSION_ID_PATTERN } from "@/lib/sidebar-state";
import { noteSessionCompletionSnapshot } from "@/lib/session-completion-snapshot";
import { getSessionIdsWithUnsettledSubagents } from "@/lib/subagent-runtime";
import { getSessionListVersion } from "@/lib/session-reader";
import { nextRunAt, RoutineStore } from "@/lib/routines";
import { resolveProject } from "@/lib/worktree";
import { projectIdentityKey } from "@/lib/project-identity";
import {
  getAwaitingInputRpcSessionIds,
  getAwaitingInputRpcSessionReasons,
  getCacheKeepaliveRpcSessions,
  getCompletionNotificationSuppressedRpcSessionIds,
  getRunningRpcSessionIds,
} from "@/lib/rpc-manager";

export const dynamic = "force-dynamic";

const NEGATIVE_CRON_CACHE_CAP_MS = 60_000;

let scheduledRoutinesCache:
  | { fingerprint: string; validFromMs: number; expiresAtMs: number; items: readonly { cwd: string; name: string }[] }
  | undefined;

/** Names of the routines that will run on their own, by project key (the sidebar's project glyph). */
async function scheduledRoutinesByProject(now: Date): Promise<Record<string, string[]>> {
  const byProject: Record<string, string[]> = {};
  let snapshot: ReturnType<RoutineStore["listScheduledInputs"]>;
  try { snapshot = new RoutineStore().listScheduledInputs(); } catch { return byProject; } // A corrupt file must not stop the poll.
  const nowMs = now.getTime();
  let scheduled = scheduledRoutinesCache
    && scheduledRoutinesCache.fingerprint === snapshot.fingerprint
    && nowMs >= scheduledRoutinesCache.validFromMs
    && nowMs < scheduledRoutinesCache.expiresAtMs
    ? scheduledRoutinesCache.items
    : undefined;
  if (!scheduled) {
    const items: { cwd: string; name: string }[] = [];
    let earliestNextMs = Infinity;
    let hasUnmatchedEnabledCron = false;
    for (const routine of snapshot.routines) {
      if (!routine.enabled) continue;
      const next = nextRunAt(routine, now);
      if (!next) {
        // `nextRuns` uses a bounded scan limit, so an enabled cron returning null is not proof of "never".
        if (routine.schedule.kind === "cron") hasUnmatchedEnabledCron = true;
        continue; // paused, manual or over
      }
      const nextMs = next.getTime();
      if (nextMs < earliestNextMs) earliestNextMs = nextMs;
      items.push({ cwd: routine.cwd, name: routine.name });
    }
    scheduled = items;
    scheduledRoutinesCache = {
      fingerprint: snapshot.fingerprint,
      validFromMs: nowMs,
      expiresAtMs: hasUnmatchedEnabledCron
        ? Math.min(earliestNextMs, nowMs + NEGATIVE_CRON_CACHE_CAP_MS)
        : earliestNextMs,
      items,
    };
  }
  const uniqueCwds = [...new Set(scheduled.map((item) => item.cwd))];
  const keyByCwd = new Map(await Promise.all(
    uniqueCwds.map(async (cwd) => [cwd, projectIdentityKey((await resolveProject(cwd)).projectRoot)] as const),
  ));
  for (const item of scheduled) {
    const key = keyByCwd.get(item.cwd)!;
    (byProject[key] ??= []).push(item.name);
  }
  return byProject;
}

// GET /api/agent/running - Lightweight snapshot for visible-tab polling.
async function snapshot(readIds: string[] = [], observedAt = 0, knownReadAtVersion?: string | null, knownCompletedAtVersion?: string | null) {
  const runningSessionIds = getRunningRpcSessionIds();
  const subagentsActiveSessionIds = getSessionIdsWithUnsettledSubagents();
  const pending = new Set([...runningSessionIds, ...subagentsActiveSessionIds]);
  const serverNow = Date.now();
  const { completedAt, completedAtVersion } = noteSessionCompletionSnapshot([...pending], serverNow);
  // A running family's final answer has not been seen yet, even if its pane is visible.
  const idleReadIds = readIds.filter((id) => !pending.has(id));
  if (idleReadIds.length) await updateSidebarReadAt(idleReadIds, observedAt, completedAt);
  const { state, readAtVersion } = readSidebarSnapshot();
  return NextResponse.json(
    {
      serverNow,
      readAtVersion,
      ...(knownReadAtVersion === readAtVersion ? {} : { readAt: state.readAt ?? {} }),
      completedAtVersion,
      ...(knownCompletedAtVersion === String(completedAtVersion) ? {} : { completedAt }),
      sessionListVersion: getSessionListVersion(),
      subagentsActiveSessionIds,
      runningSessionIds,
      awaitingInputSessionIds: getAwaitingInputRpcSessionIds(),
      awaitingInputReasons: getAwaitingInputRpcSessionReasons(),
      cacheKeepaliveSessions: getCacheKeepaliveRpcSessions(),
      routineProjects: await scheduledRoutinesByProject(new Date(serverNow)),
      completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds(),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  return snapshot([], 0, params.get("readAtVersion"), params.get("completedAtVersion"));
}

// The normal poll carries attended panes too: no extra read-sync request or catalog invalidation.
export async function POST(request: Request) {
  try {
    const body = await parseJsonWithinLimit(request, 4096) as { readSessionIds?: unknown; observedAt?: unknown; readAtVersion?: unknown; completedAtVersion?: unknown } | null;
    const ids = body?.readSessionIds;
    const observedAt = body?.observedAt;
    const knownReadAtVersion = body?.readAtVersion;
    if ((knownReadAtVersion !== undefined && (typeof knownReadAtVersion !== "string" || !/^[a-f0-9]{64}$/.test(knownReadAtVersion)))
      || (body?.completedAtVersion !== undefined && (typeof body.completedAtVersion !== "number" || !Number.isSafeInteger(body.completedAtVersion) || body.completedAtVersion < 0))
      || typeof observedAt !== "number" || !Number.isFinite(observedAt) || observedAt < 0 || observedAt > Date.now()
      || !Array.isArray(ids) || !ids.length || ids.length > 10 || ids.some((id) => typeof id !== "string" || id.length > 256 || !SESSION_ID_PATTERN.test(id))) {
      return NextResponse.json({ error: "Send 1–10 valid read session ids" }, { status: 400 });
    }
    return await snapshot([...new Set<string>(ids)], observedAt, knownReadAtVersion, body?.completedAtVersion?.toString());
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: error instanceof RequestBodyTooLargeError ? 413 : error instanceof SyntaxError ? 400 : 500 });
  }
}
