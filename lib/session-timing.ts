import type { SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";

type TimingSource = Pick<SessionManager, "getEntries" | "getEntryCount" | "getEntry" | "getLeafEntry">;
interface TimingState {
  totalActiveMs: number;
  previousTimestamp?: number;
  pendingMs: number;
}

const liveTimingCache = new WeakMap<TimingSource, {
  count: number;
  tail: SessionEntry | undefined;
  leaf: SessionEntry | undefined;
  state: TimingState;
}>();

export function computeLiveSessionTotalActiveMs(source: TimingSource): number {
  if (!source.getEntryCount) return computeSessionTotalActiveMs(source.getEntries());
  const count = source.getEntryCount();
  const leaf = source.getLeafEntry();
  const cached = liveTimingCache.get(source);
  if (cached && count === cached.count && leaf === cached.leaf
    && (!cached.tail || source.getEntry(cached.tail.id) === cached.tail)) return cached.state.totalActiveMs;

  // The SDK indexes by id, not position. Walking back exactly the growth must land
  // on the old log tail itself (a rewrite replaces the objects even for reused ids).
  if (cached && count > cached.count && cached.leaf === cached.tail) {
    const added: SessionEntry[] = [];
    let entry = leaf;
    while (entry && added.length < count - cached.count && entry.type !== "compaction") {
      added.push(entry);
      entry = entry.parentId ? source.getEntry(entry.parentId) : undefined;
    }
    if (added.length === count - cached.count && entry === cached.tail) {
      const state = foldTiming(added.reverse(), cached.state);
      liveTimingCache.set(source, { count, tail: leaf, leaf, state });
      return state.totalActiveMs;
    }
  }
  const entries = source.getEntries();
  const state = foldTiming(entries);
  liveTimingCache.set(source, { count, tail: entries.at(-1), leaf, state });
  return state.totalActiveMs;
}

interface TimingEntry {
  type: string;
  timestamp: string;
  message?: { role?: string };
}

/**
 * Estimate active wall-clock time from the append-only session log.
 *
 * Raw entries preserve compacted history and every executed branch exactly
 * once. Gaps ending at user messages are treated as human idle. User-initiated
 * bash entries are also boundaries because the log records only their finish
 * time, so counting the incoming gap could include arbitrary human idle.
 * System-prompt snapshots are skipped: they are written at prompt time just
 * before the user message, so counting them would bill the preceding idle.
 * Compactions and custom messages may also be written while idle, right before
 * a prompt (routine compaction + memory, manual /compact): their gaps count only
 * once a following assistant/tool result shows they were part of a run.
 */
export function computeSessionTotalActiveMs(entries: readonly TimingEntry[]): number {
  return foldTiming(entries).totalActiveMs;
}

function foldTiming(entries: readonly TimingEntry[], previous?: TimingState): TimingState {
  let { totalActiveMs = 0, previousTimestamp, pendingMs = 0 } = previous ?? {};

  for (const entry of entries) {
    if (!isTimingEntry(entry.type)) continue;

    const timestamp = Date.parse(entry.timestamp);
    if (!Number.isFinite(timestamp)) continue;

    const role = entry.type === "message" ? entry.message?.role : undefined;
    if (role === "system") continue;
    if (role === "user" || role === "bashExecution") {
      pendingMs = 0;
      previousTimestamp = timestamp;
      continue;
    }

    const gap = previousTimestamp !== undefined && timestamp > previousTimestamp ? timestamp - previousTimestamp : 0;
    previousTimestamp = timestamp;
    if (entry.type === "message") {
      totalActiveMs += pendingMs + gap;
      pendingMs = 0;
    } else {
      pendingMs += gap;
    }
  }

  return { totalActiveMs, previousTimestamp, pendingMs };
}

function isTimingEntry(type: string): boolean {
  return type === "message"
    || type === "compaction"
    || type === "branch_summary"
    || type === "custom_message";
}
