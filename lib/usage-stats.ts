import { getGlobalSingleton } from "./server-singleton";
import { createReadStream, existsSync, readFileSync, statSync } from "fs";
import { readdir, stat } from "fs/promises";
import { join } from "path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { sessionPathKey } from "./paths";
import { MIN_DECODE_MS, MODEL_TIMING_TYPE, isDeferredToolStep, parseTimingCalls, type TimingCall } from "./model-timing";
import { billedTokens } from "./session-stats";
import { dayKey } from "./usage-view";

/** Legacy antigravity rows (before `usage.billed`) recorded scaled prompt tokens alongside unscaled per-class costs. */
export interface LegacyScaledPrompt {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  costInput: number;
  costCacheRead: number;
  costCacheWrite: number;
}

/** Token usage of one local day × hour × provider × model within one session file. */
export interface UsageRow {
  day: string;
  /** Local hour 0–23; absent on rows kept from the v1 cache of a since-deleted session. */
  hour?: number;
  provider: string;
  model: string;
  messages: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Cost pi recorded at write time; only a fallback when no current price is known. */
  recordedCost: number;
  /** Present only for legacy antigravity messages without `usage.billed`, to recover unscaled prompt totals. */
  legacyScaled?: LegacyScaledPrompt;
  /** pi-web `model-timing` sums (lib/model-timing.ts); absent on rows without recorded calls. */
  timing?: UsageTiming;
}

/** Additive TTFT / TPS sums: avg TTFT = ttftMs / calls, TPS = genTokens / genMs. */
export interface UsageTiming {
  calls: number;
  ttftMs: number;
  /** Decode time of the calls whose output tokens are known. */
  genMs: number;
  genTokens: number;
}

export interface SessionUsage {
  cwd: string;
  rows: UsageRow[];
}

/** USD per million tokens, the unit pi's model `cost` uses. */
export interface UsagePrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** A priced usage bucket as the Usage page receives it; the page slices these itself. */
export interface UsageRecord {
  day: string;
  hour: number | null;
  model: string;
  project: string;
  messages: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  /** Messages with neither a current price nor a recorded cost. */
  unpriced: number;
  timedCalls: number;
  ttftMs: number;
  genMs: number;
  genTokens: number;
}

export interface UsageResponse {
  records: UsageRecord[];
  /** Present while a scan is still running in the background. */
  scan: { done: number; total: number } | null;
}

const USAGE_STAT_CONCURRENCY = 32;
const USAGE_SCAN_CONCURRENCY = 8;

type TimingStep =
  | { kind: "user"; id?: string; hasParent: boolean }
  | { kind: "passthrough"; id: string; parentId: string | null }
  | { kind: "assistant"; id?: string; hasParent: boolean; parentId: string | null; at?: number; row: UsageRow; modelKey: string; deferred: boolean; output: number | undefined };

function createSessionUsageAccumulator() {
  let sawHeader = false;
  let validHeader = false;
  let cwd = "";
  let start = Number.NaN;
  const rows = new Map<string, UsageRow>();
  // Timing entries follow their messages: join them by `message.timestamp` after the pass,
  // carrying antigravity deferred toolUse decode time along each branch's parent chain.
  const steps: TimingStep[] = [];
  const calls: TimingCall[] = [];
  let sawDeferred = false;

  const foldLine = (line: string): boolean => {
    if (!sawHeader) {
      sawHeader = true;
      let header: { timestamp?: string; cwd?: string };
      try {
        header = JSON.parse(line);
      } catch {
        return false;
      }
      cwd = typeof header.cwd === "string" ? header.cwd : "";
      start = Date.parse(header.timestamp ?? "");
      validHeader = Number.isFinite(start);
      return validHeader;
    }
    if (!validHeader) return false;
    if (!line) return true;

    if (line.includes(`"${MODEL_TIMING_TYPE}"`)) {
      try {
        const entry = JSON.parse(line) as { type?: string; customType?: string; id?: string; parentId?: string | null; data?: unknown };
        if (entry.type === "custom" && entry.customType === MODEL_TIMING_TYPE) calls.push(...parseTimingCalls(entry.data));
        if (sawDeferred && typeof entry.id === "string") {
          steps.push({ kind: "passthrough", id: entry.id, parentId: typeof entry.parentId === "string" ? entry.parentId : null });
        }
      } catch {
        // skip a torn line
      }
      return true;
    }
    const hasUsage = line.includes('"usage"');
    // Before any deferred antigravity toolUse step, only assistant usage lines (and model-timing entries above)
    // affect totals; user/passthrough steps only carry or clear deferred pending genMs.
    if (!hasUsage && !sawDeferred) return true;
    let entry: { type?: string; id?: string; parentId?: string | null; timestamp?: string; message?: Record<string, unknown> };
    try {
      entry = JSON.parse(line);
    } catch {
      return true;
    }
    const id = typeof entry.id === "string" ? entry.id : undefined;
    const hasParent = "parentId" in entry;
    const parentId = hasParent && typeof entry.parentId === "string" ? entry.parentId : null;
    const message = entry.message;
    if (message?.role === "user") {
      if (sawDeferred) steps.push({ kind: "user", id, hasParent });
      return true;
    }
    const usage = hasUsage ? message?.usage as Partial<UsagePrice> & {
      totalTokens?: number;
      billed?: Partial<UsagePrice>;
      carried?: boolean;
      cost?: Partial<UsagePrice> & { total?: number };
    } | undefined : undefined;
    if (message?.role !== "assistant" || !usage) {
      if (sawDeferred && id) steps.push({ kind: "passthrough", id, parentId });
      return true;
    }
    const ts = typeof message.timestamp === "number" ? message.timestamp : Date.parse(entry.timestamp ?? "");
    if (!Number.isFinite(ts) || ts < start) return true;

    const local = new Date(ts);
    const day = dayKey(local);
    const hour = local.getHours();
    const provider = String(message.provider ?? "");
    const model = String(message.model ?? "");
    const key = `${day}\0${hour}\0${provider}\0${model}`;
    const deferred = isDeferredToolStep({ provider, stopReason: message.stopReason, usage });
    if (deferred) sawDeferred = true;
    const tokens = billedTokens(usage);
    let row = rows.get(key);
    if (!row) {
      row = { day, hour, provider, model, messages: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, recordedCost: 0 };
      rows.set(key, row);
    }
    if (!deferred) {
      row.messages += 1;
      row.input += tokens.input;
      row.output += tokens.output;
      row.cacheRead += tokens.cacheRead;
      row.cacheWrite += tokens.cacheWrite;
      row.recordedCost += usage.cost?.total ?? 0;
      if (provider === "antigravity" && !usage.billed && usage.cost
        && ((usage.cost.input ?? 0) > 0 || (usage.cost.cacheRead ?? 0) > 0 || (usage.cost.cacheWrite ?? 0) > 0)) {
        const legacy = row.legacyScaled ??= { input: 0, cacheRead: 0, cacheWrite: 0, costInput: 0, costCacheRead: 0, costCacheWrite: 0 };
        legacy.input += tokens.input;
        legacy.cacheRead += tokens.cacheRead;
        legacy.cacheWrite += tokens.cacheWrite;
        legacy.costInput += usage.cost.input ?? 0;
        legacy.costCacheRead += usage.cost.cacheRead ?? 0;
        legacy.costCacheWrite += usage.cost.cacheWrite ?? 0;
      }
    }
    steps.push({
      kind: "assistant",
      id,
      hasParent,
      parentId,
      at: typeof message.timestamp === "number" ? message.timestamp : undefined,
      row,
      modelKey: `${provider}\0${model}`,
      deferred,
      output: !deferred && !usage.carried && Number.isFinite(tokens.output) && tokens.output > 0 ? tokens.output : undefined,
    });
    return true;
  };

  const finish = (): SessionUsage => {
    if (!validHeader) return { cwd, rows: [] };
    // A fork's copied calls match no counted message (those predate the header) and drop out.
    const callsByAt = new Map<number, TimingCall>();
    for (const call of calls) callsByAt.set(call.at, call);
    const pendingById = new Map<string, { modelKey: string; gen: number }>();
    let linearPending: { modelKey: string; gen: number } | undefined;
    for (const step of steps) {
      if (step.kind === "user") {
        if (!step.hasParent) linearPending = undefined;
        continue;
      }
      if (step.kind === "passthrough") {
        const inherited = step.parentId ? pendingById.get(step.parentId) : undefined;
        if (inherited) pendingById.set(step.id, inherited);
        continue;
      }
      const inherited = step.hasParent ? (step.parentId ? pendingById.get(step.parentId) : undefined) : linearPending;
      const pendingGen = inherited?.modelKey === step.modelKey ? inherited.gen : 0;
      const call = step.at !== undefined ? callsByAt.get(step.at) : undefined;
      if (step.deferred) {
        if (call) {
          const timing = step.row.timing ??= { calls: 0, ttftMs: 0, genMs: 0, genTokens: 0 };
          timing.calls += 1;
          timing.ttftMs += call.ttft;
        }
        const next = { modelKey: step.modelKey, gen: pendingGen + (call?.gen ?? 0) };
        if (step.id) pendingById.set(step.id, next);
        if (!step.hasParent) linearPending = next;
        continue;
      }
      if (call) {
        const timing = step.row.timing ??= { calls: 0, ttftMs: 0, genMs: 0, genTokens: 0 };
        timing.calls += 1;
        timing.ttftMs += call.ttft;
        const totalGen = call.gen + pendingGen;
        if (step.output !== undefined && totalGen >= MIN_DECODE_MS) {
          timing.genMs += totalGen;
          timing.genTokens += step.output;
        }
      }
      if (!step.hasParent) linearPending = undefined;
    }
    return { cwd, rows: [...rows.values()].filter((row) => row.messages > 0 || row.timing !== undefined) };
  };

  return { foldLine, finish };
}

/**
 * Sums assistant usage of one session file. A fork or context-inheriting subagent
 * copies its parent's history into the new file; those copies predate the file's
 * own header, so counting only messages at or after the header drops them.
 */
export function summarizeSessionUsage(text: string): SessionUsage {
  const acc = createSessionUsageAccumulator();
  let start = 0;
  while (start <= text.length) {
    const nl = text.indexOf("\n", start);
    const line = nl === -1 ? text.slice(start) : text.slice(start, nl);
    if (!acc.foldLine(line)) break;
    if (nl === -1) break;
    start = nl + 1;
  }
  return acc.finish();
}

async function summarizeSessionUsageFile(filePath: string): Promise<SessionUsage> {
  const acc = createSessionUsageAccumulator();
  const stream = createReadStream(filePath, { encoding: "utf8" });
  let pending = "";
  let stopped = false;
  try {
    // Split on LF only: Node's readline also splits on U+2028/U+2029, which JSON strings permit unescaped.
    for await (const chunk of stream as AsyncIterable<string>) {
      let start = 0;
      let nl = chunk.indexOf("\n");
      while (nl !== -1) {
        const line = start === 0 && pending ? pending + chunk.slice(0, nl) : chunk.slice(start, nl);
        pending = "";
        if (!acc.foldLine(line)) {
          stopped = true;
          break;
        }
        start = nl + 1;
        nl = chunk.indexOf("\n", start);
      }
      if (stopped) break;
      if (start < chunk.length) {
        pending = start === 0 ? pending + chunk : chunk.slice(start);
      }
    }
    if (!stopped && pending) acc.foldLine(pending);
  } finally {
    stream.destroy();
  }
  return acc.finish();
}

/**
 * Prices every row at today's rates, like tokscale, and merges files into
 * day × hour × model × project buckets. `lookup` gives the current price of a
 * provider/model; without one the recorded cost stands, and a row with neither
 * is unpriced (reported, never counted as free).
 * ponytail: flat rates, ignores long-context price tiers; price per message if tiers matter.
 */
export function buildUsageRecords(
  sessions: readonly SessionUsage[],
  lookup: (provider: string, model: string) => UsagePrice | null,
  projectOf: (cwd: string) => string,
): UsageRecord[] {
  const prices = new Map<string, UsagePrice | null>();
  const records = new Map<string, UsageRecord>();
  for (const session of sessions) {
    const project = projectOf(session.cwd);
    for (const row of session.rows) {
      const priceKey = `${row.provider}\0${row.model}`;
      if (!prices.has(priceKey)) prices.set(priceKey, lookup(row.provider, row.model));
      const price = prices.get(priceKey);
      const hour = row.hour ?? null;
      // Routers put the vendor in the id (`deepseek/deepseek-v4.1-flash`); the same model
      // reached two ways is one row. Pricing above still used the full id.
      const model = row.model.slice(row.model.lastIndexOf("/") + 1);
      const key = `${row.day}\0${hour}\0${model}\0${project}`;
      let record = records.get(key);
      if (!record) {
        record = {
          day: row.day, hour, model, project, messages: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, unpriced: 0,
          timedCalls: 0, ttftMs: 0, genMs: 0, genTokens: 0,
        };
        records.set(key, record);
      }
      let input = row.input;
      let cacheRead = row.cacheRead;
      let cacheWrite = row.cacheWrite;
      if (price && row.legacyScaled) {
        const recover = (total: number, scaled: number, recordedClassCost: number, unitPrice: number) => {
          if (unitPrice <= 0 || recordedClassCost <= 0) return total;
          const restored = Math.round((recordedClassCost / unitPrice) * 1e6);
          return Math.max(0, total - scaled + restored);
        };
        input = recover(input, row.legacyScaled.input, row.legacyScaled.costInput, price.input);
        cacheRead = recover(cacheRead, row.legacyScaled.cacheRead, row.legacyScaled.costCacheRead, price.cacheRead);
        cacheWrite = recover(cacheWrite, row.legacyScaled.cacheWrite, row.legacyScaled.costCacheWrite, price.cacheWrite);
      }
      record.messages += row.messages;
      record.input += input;
      record.output += row.output;
      record.cacheRead += cacheRead;
      record.cacheWrite += cacheWrite;
      record.cost += price
        ? (input * price.input + row.output * price.output + cacheRead * price.cacheRead + cacheWrite * price.cacheWrite) / 1e6
        : row.recordedCost;
      if (!price && row.recordedCost === 0 && row.messages > 0) record.unpriced += row.messages;
      if (row.timing) {
        record.timedCalls += row.timing.calls;
        record.ttftMs += row.timing.ttftMs;
        record.genMs += row.timing.genMs;
        record.genTokens += row.timing.genTokens;
      }
    }
  }
  return [...records.values()];
}

// ── Persistent per-file cache ──
// Entries outlive their session files, so deleted sessions keep counting once scanned.

const CACHE_VERSION = 2;

/**
 * `cwd` is absent on entries carried over from the v1 cache, `timed` on entries summarized before
 * model timing was read; files with either missing get rescanned. No version bump for `timed`: the
 * installed service shares this file and drops a cache of a newer version, deleted sessions included.
 */
interface CacheEntry { size: number; mtimeMs: number; cwd?: string; timed?: true; billed?: true; rows: UsageRow[] }

interface ScanState {
  done: number;
  total: number;
  /** Settles once `total` is known (the cheap stat pass is over). */
  planned: Promise<void>;
  promise: Promise<void>;
}

declare global {
  var __piUsageScanState: ScanState | undefined;
}

function cachePath(): string {
  return join(getAgentDir(), "pi-web-usage-cache.json");
}

function readCacheFile(): Map<string, CacheEntry> {
  try {
    const parsed = JSON.parse(readFileSync(cachePath(), "utf8")) as { version?: number; files?: Record<string, CacheEntry> };
    if (!parsed.files) return new Map();
    if (parsed.version === CACHE_VERSION) return new Map(Object.entries(parsed.files));
    // v1 rows have no hour and no cwd: still shown until their files are rescanned.
    if (parsed.version === 1) {
      return new Map(Object.entries(parsed.files).map(([path, { size, mtimeMs, rows }]) => [path, { size, mtimeMs, rows }]));
    }
  } catch {
    // missing or corrupt: rebuilt from the session files that still exist
  }
  return new Map();
}

function getCache(): Map<string, CacheEntry> {
  return getGlobalSingleton<Map<string, CacheEntry>>("__piUsageCache", readCacheFile);
}

/** The dev server and the installed service share this file; keep what the other one recorded. */
function persistCache(cache: Map<string, CacheEntry>): void {
  for (const [path, entry] of readCacheFile()) {
    const current = cache.get(path);
    if (!current || (entry.billed === true && current.billed !== true && entry.size === current.size && entry.mtimeMs === current.mtimeMs)) {
      cache.set(path, entry);
    }
  }
  writePrivateFileAtomicSync(cachePath(), JSON.stringify({ version: CACHE_VERSION, files: Object.fromEntries(cache) }));
}

const isFresh = (entry: CacheEntry | undefined, size: number, mtimeMs: number) =>
  entry !== undefined && entry.cwd !== undefined && entry.timed === true
  && (entry.billed === true || !entry.rows.some((row) => row.provider === "antigravity"))
  && entry.size === size && entry.mtimeMs === mtimeMs;

/** Every session file, including runs that extensions nest below a session's directory. */
async function listSessionFiles(): Promise<string[]> {
  const root = join(getAgentDir(), "sessions");
  try {
    return (await readdir(root, { recursive: true })).filter((f) => f.endsWith(".jsonl")).map((f) => join(root, f));
  } catch {
    return [];
  }
}

async function runBoundedPool<T>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await worker(item);
    }
  });
  await Promise.all(workers);
}

async function scanUsage(state: ScanState, markPlanned: () => void): Promise<void> {
  const cache = getCache();
  const paths = await listSessionFiles();
  const stale: { path: string; key: string; size: number; mtimeMs: number }[] = [];
  await runBoundedPool(paths, USAGE_STAT_CONCURRENCY, async (path) => {
    try {
      const { size, mtimeMs } = await stat(path);
      const key = sessionPathKey(path);
      if (!isFresh(cache.get(key), size, mtimeMs)) stale.push({ path, key, size, mtimeMs });
    } catch {
      // vanished: its last cached rows (if any) stay
    }
  });
  state.total = stale.length;
  markPlanned();
  await runBoundedPool(stale, USAGE_SCAN_CONCURRENCY, async (file) => {
    try {
      cache.set(file.key, { size: file.size, mtimeMs: file.mtimeMs, timed: true, billed: true, ...await summarizeSessionUsageFile(file.path) });
    } catch {
      // vanished mid-scan
    }
    state.done += 1;
  });
  if (stale.length > 0) persistCache(cache);
}

/** Starts a scan of changed session files, or joins the one already running. */
export function startUsageScan(): ScanState {
  if (globalThis.__piUsageScanState) return globalThis.__piUsageScanState;
  let markPlanned!: () => void;
  const state: ScanState = { done: 0, total: 0, planned: new Promise((resolve) => { markPlanned = resolve; }), promise: Promise.resolve() };
  state.promise = scanUsage(state, markPlanned).finally(() => {
    markPlanned(); // a failed stat pass must not leave callers waiting
    globalThis.__piUsageScanState = undefined;
  });
  return globalThis.__piUsageScanState = state;
}

/** What the cache holds right now, including files a running scan has not reached yet. */
export function cachedSessionUsage(): SessionUsage[] {
  return [...getCache().values()].map((entry) => ({ cwd: entry.cwd ?? "", rows: entry.rows }));
}

/** Folds session files into the cache right before they are deleted. */
export function recordUsageBeforeDelete(paths: readonly string[]): void {
  const cache = getCache();
  let changed = false;
  for (const path of paths) {
    if (!existsSync(path)) continue;
    const key = sessionPathKey(path);
    const { size, mtimeMs } = statSync(path);
    if (isFresh(cache.get(key), size, mtimeMs)) continue;
    cache.set(key, { size: size, mtimeMs, timed: true, billed: true, ...summarizeSessionUsage(readFileSync(path, "utf8")) });
    changed = true;
  }
  if (changed) persistCache(cache);
}
