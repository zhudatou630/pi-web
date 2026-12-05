import { getGlobalSingleton } from "./server-singleton";
import { stat, readFile } from "fs/promises";
import { listAllSessions } from "./session-reader";
import { billedTokens } from "./session-stats";
import type { SessionEntry } from "./types";

export interface SubagentUsage {
  count: number;
  tokens: number;
  cost: number;
}

interface CachedFileUsage {
  size: number;
  mtimeMs: number;
  tokens: number;
  cost: number;
}

  // ponytail: entries of deleted files linger until restart; prune if the map ever matters.
/** Recorded usage of one session file, reparsed only when its size or mtime changes. */
async function fileUsage(path: string): Promise<CachedFileUsage> {
  const { size, mtimeMs } = await stat(path);
  const cache = getGlobalSingleton<Map<string, CachedFileUsage>>("__piSubagentUsageCache", () => new Map());
  const cached = cache.get(path);
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs) return cached;
  let tokens = 0, cost = 0;
  for (const line of (await readFile(path, "utf8")).split("\n")) {
    if (!line.includes('"usage"')) continue;
    let entry: SessionEntry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    let usage;
    if (entry.type === "message") {
      if (entry.message?.role !== "assistant" && entry.message?.role !== "toolResult") continue;
      usage = entry.message.usage;
    } else if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") {
      usage = entry.usage;
    }
    if (!usage) continue;
    const t = billedTokens(usage);
    tokens += t.input + t.output + t.cacheRead + t.cacheWrite;
    cost += usage.cost?.total ?? 0;
  }
  const usage = { size, mtimeMs, tokens, cost };
  cache.set(path, usage);
  return usage;
}

/**
 * Totals of a parent's subagent sessions, kept separate from the parent's own
 * stats. Subagents cannot spawn subagents, so one level is complete, and their
 * files hold only their own messages (inherited context is prompt text).
 */
export async function getSubagentUsage(parentSessionId: string): Promise<SubagentUsage> {
  const children = (await listAllSessions()).filter((session) => (
    session.relation?.kind === "subagent" && session.relation.parentSessionId === parentSessionId
  ));
  const usages: (CachedFileUsage | null)[] = [];
  let next = 0;
  async function worker() {
    while (next < children.length) {
      const i = next++;
      const path = children[i].path;
      if (path) usages[i] = await fileUsage(path).catch(() => null); // removed concurrently or not yet persisted
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, children.length) }, worker));
  return {
    count: children.length,
    tokens: usages.reduce((sum, usage) => sum + (usage?.tokens ?? 0), 0),
    cost: usages.reduce((sum, usage) => sum + (usage?.cost ?? 0), 0),
  };
}
